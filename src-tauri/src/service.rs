use serde::Deserialize;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

const ADDRESS: &str = "127.0.0.1:4317";
const STARTUP_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeConfig {
    workspace_root: PathBuf,
    node_path: PathBuf,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Health {
    application: String,
    protocol_version: u32,
    workspace_root: PathBuf,
    pid: u32,
}

fn matches_health(value: &Health, root: &Path) -> bool {
    value.application == "lemma"
        && value.protocol_version == 1
        && value.workspace_root == root
        && value.pid > 0
}

fn server_entrypoint(root: &Path) -> PathBuf {
    let compiled = root.join("dist/src/server.js");
    if compiled.is_file() {
        compiled
    } else {
        root.join("src/server.ts")
    }
}

fn native_state_directory(root: &Path, data_directory: Option<&Path>) -> PathBuf {
    data_directory.unwrap_or(root).join(".native")
}

fn health(root: &Path) -> io::Result<bool> {
    let address: SocketAddr = ADDRESS.parse().map_err(io::Error::other)?;
    let mut stream = match TcpStream::connect_timeout(&address, Duration::from_millis(200)) {
        Ok(stream) => stream,
        Err(error) if error.kind() == io::ErrorKind::ConnectionRefused => return Ok(false),
        Err(error) => return Err(error),
    };
    stream.set_read_timeout(Some(Duration::from_millis(300)))?;
    stream.set_write_timeout(Some(Duration::from_millis(300)))?;
    stream.write_all(
        b"GET /api/health HTTP/1.0\r\nHost: 127.0.0.1:4317\r\nConnection: close\r\n\r\n",
    )?;
    let mut response = Vec::new();
    stream.take(16_385).read_to_end(&mut response)?;
    if response.len() > 16_384 {
        return Err(io::Error::other(
            "The local service returned an oversized health response.",
        ));
    }
    let response = std::str::from_utf8(&response).map_err(io::Error::other)?;
    let (headers, body) = response
        .split_once("\r\n\r\n")
        .ok_or_else(|| io::Error::other("The local port is not a Lemma service."))?;
    if headers.starts_with("HTTP/1.1 503 ") || headers.starts_with("HTTP/1.0 503 ") {
        return Err(io::Error::new(
            io::ErrorKind::WouldBlock,
            "The workspace service is starting.",
        ));
    }
    if !headers.starts_with("HTTP/1.1 200 ") && !headers.starts_with("HTTP/1.0 200 ") {
        return Err(io::Error::other(
            "Port 4317 is occupied by an incompatible service. Stop that service before opening Lemma.",
        ));
    }
    let marker: Health = serde_json::from_str(body).map_err(|_| {
        io::Error::other("Port 4317 is occupied by a service that does not identify as Lemma.")
    })?;
    if !matches_health(&marker, root) {
        return Err(io::Error::other(
            "Port 4317 belongs to a different Lemma workspace or protocol.",
        ));
    }
    Ok(true)
}

pub struct Backend {
    child: Option<Child>,
    stdin: Option<ChildStdin>,
}

impl Backend {
    pub fn connect(runtime: &RuntimeConfig) -> io::Result<Self> {
        if !runtime.workspace_root.is_absolute() || !runtime.node_path.is_absolute() {
            return Err(io::Error::other(
                "Run lemma desktop to prepare absolute runtime paths.",
            ));
        }
        if health(&runtime.workspace_root)? {
            return Ok(Self {
                child: None,
                stdin: None,
            });
        }
        let data_directory = std::env::var_os("LEMMA_DATA_DIR").map(PathBuf::from);
        let state_dir = native_state_directory(&runtime.workspace_root, data_directory.as_deref());
        fs::create_dir_all(&state_dir)?;
        let log_path = state_dir.join("desktop.log");
        if fs::metadata(&log_path).is_ok_and(|metadata| metadata.len() > 1_048_576) {
            let _ = fs::rename(&log_path, state_dir.join("desktop.previous.log"));
        }
        let log = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)?;
        let mut child = Command::new(&runtime.node_path)
            .args(["--disable-warning=ExperimentalWarning"])
            .arg(server_entrypoint(&runtime.workspace_root))
            .current_dir(&runtime.workspace_root)
            .env("LEMMA_DESKTOP", "1")
            .env("LEMMA_PORT", "4317")
            .stdin(Stdio::piped())
            .stdout(Stdio::from(log.try_clone()?))
            .stderr(Stdio::from(log))
            .spawn()?;
        let stdin = child.stdin.take();
        let mut backend = Self {
            child: Some(child),
            stdin,
        };
        let deadline = Instant::now() + STARTUP_TIMEOUT;
        loop {
            let child = backend
                .child
                .as_mut()
                .ok_or_else(|| io::Error::other("Lost backend ownership."))?;
            if let Some(status) = child.try_wait()? {
                return Err(io::Error::other(format!(
                    "The workspace service exited ({status}). See {}.",
                    log_path.display()
                )));
            }
            match health(&runtime.workspace_root) {
                Ok(true) => return Ok(backend),
                Ok(false) => {}
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::ConnectionReset | io::ErrorKind::WouldBlock
                    ) => {}
                Err(error) => return Err(error),
            }
            if Instant::now() >= deadline {
                backend.shutdown();
                return Err(io::Error::other(format!(
                    "The workspace service did not become ready in 10 seconds. See {}.",
                    log_path.display()
                )));
            }
            thread::sleep(Duration::from_millis(50));
        }
    }

    pub fn shutdown(&mut self) {
        self.stdin.take();
        let Some(mut child) = self.child.take() else {
            return;
        };
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            match child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(25)),
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return;
                }
            }
        }
    }
}

impl Drop for Backend {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_state_directory_uses_configured_data_with_legacy_workspace_fallback() {
        let root = Path::new("/workspace/lemma");
        let data = Path::new("/user/lemma-data");
        assert_eq!(
            native_state_directory(root, Some(data)),
            data.join(".native")
        );
        assert_eq!(native_state_directory(root, None), root.join(".native"));
    }

    #[test]
    fn server_entrypoint_prefers_compiled_distribution_with_source_fallback() -> io::Result<()> {
        let directory = std::env::temp_dir().join(format!(
            "lemma-native-server-path-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_err(io::Error::other)?
                .as_nanos()
        ));
        let compiled = directory.join("dist/src/server.js");
        fs::create_dir_all(compiled.parent().unwrap())?;
        assert_eq!(
            server_entrypoint(&directory),
            directory.join("src/server.ts")
        );
        fs::write(&compiled, "// Compiled backend")?;
        assert_eq!(server_entrypoint(&directory), compiled);
        fs::remove_dir_all(directory)?;
        Ok(())
    }

    #[test]
    fn health_requires_matching_identity_workspace_and_protocol() {
        let root = Path::new("/workspace/lemma");
        let mut marker = Health {
            application: "lemma".into(),
            protocol_version: 1,
            workspace_root: root.into(),
            pid: 42,
        };
        assert!(matches_health(&marker, root));
        marker.protocol_version = 2;
        assert!(!matches_health(&marker, root));
        marker.protocol_version = 1;
        marker.workspace_root = "/other".into();
        assert!(!matches_health(&marker, root));
        marker.workspace_root = root.into();
        marker.application = "other".into();
        assert!(!matches_health(&marker, root));
    }

    #[test]
    fn runtime_rejects_unknown_configuration() {
        assert!(
            serde_json::from_str::<RuntimeConfig>(
                r#"{"workspaceRoot":"/a","nodePath":"/node","shell":"anything"}"#
            )
            .is_err()
        );
    }

    #[test]
    fn closing_the_lifetime_pipe_allows_the_owned_child_to_finish() -> io::Result<()> {
        let directory = std::env::temp_dir().join(format!("lemma-native-{}", std::process::id()));
        fs::create_dir_all(&directory)?;
        let finished = directory.join("finished");
        let mut child = Command::new("/bin/sh")
            .args(["-c", "cat >/dev/null; printf closed >\"$1\"", "lemma-test"])
            .arg(&finished)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        let stdin = child.stdin.take();
        let mut backend = Backend {
            child: Some(child),
            stdin,
        };
        backend.shutdown();
        let result = fs::read_to_string(&finished)?;
        fs::remove_dir_all(&directory)?;
        assert_eq!(result, "closed");
        Ok(())
    }
}
