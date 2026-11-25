use serde::Deserialize;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

const ADDRESS: &str = "127.0.0.1:4317";
// Must match src/protocol.ts: notebook operations require explicit project scope.
const PROTOCOL_VERSION: u32 = 2;
const STARTUP_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeConfig {
    workspace_root: PathBuf,
    node_path: PathBuf,
    data_directory: Option<PathBuf>,
    lean_project_root: Option<PathBuf>,
}

impl RuntimeConfig {
    pub fn load() -> io::Result<Self> {
        Self::load_for_executable(&std::env::current_exe()?, include_str!("../runtime.json"))
    }

    fn load_for_executable(executable: &Path, embedded: &str) -> io::Result<Self> {
        let resources = executable
            .parent()
            .and_then(Path::parent)
            .map(|contents| contents.join("Resources"));
        if let Some(resources) = resources {
            match fs::read_to_string(resources.join("runtime.json")) {
                Ok(source) => {
                    let mut runtime = Self::from_json(&source, Some(&resources))?;
                    if runtime.data_directory.is_none() {
                        runtime.data_directory = Some(macos_user_data_directory(
                            std::env::var_os("HOME").map(PathBuf::from),
                        )?);
                    }
                    return Ok(runtime);
                },
                Err(error) if error.kind() == io::ErrorKind::NotFound => {},
                Err(error) => return Err(error),
            }
        }
        Self::from_json(embedded, None)
    }

    fn from_json(source: &str, resources: Option<&Path>) -> io::Result<Self> {
        let mut runtime: Self = serde_json::from_str(source).map_err(io::Error::other)?;
        if !runtime.workspace_root.is_absolute() {
            let resources = resources.ok_or_else(|| {
                io::Error::other("The embedded workspaceRoot must be an absolute path.")
            })?;
            runtime.workspace_root = resources.join(&runtime.workspace_root);
        }
        runtime.workspace_root = normalized_absolute_path(&runtime.workspace_root)?;
        if !runtime.node_path.is_absolute() {
            let resources = resources.ok_or_else(|| {
                io::Error::other("The embedded nodePath must be an absolute path.")
            })?;
            runtime.node_path = resources.join(&runtime.node_path);
        }
        runtime.node_path = normalized_absolute_path(&runtime.node_path)?;
        runtime.data_directory = runtime
            .data_directory
            .as_deref()
            .map(normalized_absolute_path)
            .transpose()?;
        runtime.lean_project_root = runtime
            .lean_project_root
            .as_deref()
            .map(normalized_absolute_path)
            .transpose()?;
        Ok(runtime)
    }
}

fn macos_user_data_directory(home: Option<PathBuf>) -> io::Result<PathBuf> {
    let home = home.ok_or_else(|| {
        io::Error::other("HOME is required to locate the packaged app's data directory.")
    })?;
    normalized_absolute_path(&home.join("Library/Application Support/Lemma"))
}

fn normalized_absolute_path(path: &Path) -> io::Result<PathBuf> {
    if !path.is_absolute() {
        return Err(io::Error::other(format!(
            "Runtime paths must be absolute: {}",
            path.display()
        )));
    }
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {},
            Component::ParentDir => {
                if !normalized.pop() {
                    return Err(io::Error::other("A runtime path goes above its root."));
                }
            },
            component => normalized.push(component.as_os_str()),
        }
    }
    Ok(normalized)
}

fn selected_runtime_path(
    environment: Option<PathBuf>,
    configured: Option<&Path>,
) -> io::Result<Option<PathBuf>> {
    environment
        .or_else(|| configured.map(Path::to_path_buf))
        .map(|path| {
            let absolute = if path.is_absolute() {
                path
            } else {
                std::env::current_dir()?.join(path)
            };
            normalized_absolute_path(&absolute)
        })
        .transpose()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Health {
    application: String,
    protocol_version: u32,
    workspace_root: PathBuf,
    data_directory: Option<PathBuf>,
    pid: u32,
}

fn matches_health(value: &Health, root: &Path, data_directory: Option<&Path>) -> bool {
    value.application == "lemma"
        && value.protocol_version == PROTOCOL_VERSION
        && match (data_directory, value.data_directory.as_deref()) {
            (Some(expected), Some(actual)) => {
                normalized_absolute_path(actual).is_ok_and(|actual| actual == expected)
            },
            _ => value.workspace_root == root,
        }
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

fn health(root: &Path, data_directory: Option<&Path>) -> io::Result<bool> {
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
            "Port 4317 is occupied by an incompatible service. Quit the running Lemma app or stop lemma serve, then reopen Lemma to start the updated service.",
        ));
    }
    let marker: Health = serde_json::from_str(body).map_err(|_| {
        io::Error::other("Port 4317 is occupied by a service that does not identify as Lemma.")
    })?;
    if !matches_health(&marker, root, data_directory) {
        return Err(io::Error::other(
            "Port 4317 belongs to a different Lemma workspace or protocol. Quit the running Lemma app or stop lemma serve, then reopen Lemma to start the updated service.",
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
        let data_directory = selected_runtime_path(
            std::env::var_os("LEMMA_DATA_DIR").map(PathBuf::from),
            runtime.data_directory.as_deref(),
        )?;
        let lean_project_root = selected_runtime_path(
            std::env::var_os("LEMMA_LEAN_PROJECT").map(PathBuf::from),
            runtime.lean_project_root.as_deref(),
        )?;
        if health(&runtime.workspace_root, data_directory.as_deref())? {
            return Ok(Self {
                child: None,
                stdin: None,
            });
        }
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
        let mut command = Command::new(&runtime.node_path);
        command
            .args(["--disable-warning=ExperimentalWarning"])
            .arg(server_entrypoint(&runtime.workspace_root))
            .current_dir(&runtime.workspace_root)
            .env("LEMMA_DESKTOP", "1")
            .env("LEMMA_PORT", "4317")
            .stdin(Stdio::piped())
            .stdout(Stdio::from(log.try_clone()?))
            .stderr(Stdio::from(log));
        if let Some(data) = data_directory.as_deref() {
            command.env("LEMMA_DATA_DIR", data);
        }
        if let Some(project) = lean_project_root.as_deref() {
            command.env("LEMMA_LEAN_PROJECT", project);
        }
        let mut child = command.spawn()?;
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
            match health(&runtime.workspace_root, data_directory.as_deref()) {
                Ok(true) => return Ok(backend),
                Ok(false) => {},
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::ConnectionReset | io::ErrorKind::WouldBlock
                    ) => {},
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
                },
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
    fn runtime_loads_portable_bundle_configuration_before_embedded_defaults() -> io::Result<()> {
        let directory = std::env::temp_dir().join(format!(
            "lemma-runtime-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_err(io::Error::other)?
                .as_nanos()
        ));
        let contents = directory.join("Lemma.app/Contents");
        let resources = contents.join("Resources");
        let executable = contents.join("MacOS/Lemma");
        fs::create_dir_all(&resources)?;
        let embedded = r#"{"workspaceRoot":"/old/checkout","nodePath":"/old/node"}"#;
        let fallback = RuntimeConfig::load_for_executable(&executable, embedded)?;
        assert_eq!(fallback.workspace_root, Path::new("/old/checkout"));
        fs::write(
            resources.join("runtime.json"),
            r#"{"workspaceRoot":"app","nodePath":"/installed/node","dataDirectory":"/user/data","leanProjectRoot":"/user/lean"}"#,
        )?;
        let installed = RuntimeConfig::load_for_executable(&executable, embedded)?;
        assert_eq!(installed.workspace_root, resources.join("app"));
        assert_eq!(installed.node_path, Path::new("/installed/node"));
        assert_eq!(
            installed.data_directory.as_deref(),
            Some(Path::new("/user/data"))
        );
        assert_eq!(
            installed.lean_project_root.as_deref(),
            Some(Path::new("/user/lean"))
        );
        fs::write(
            resources.join("runtime.json"),
            r#"{"workspaceRoot":"app","nodePath":"node"}"#,
        )?;
        let portable = RuntimeConfig::load_for_executable(&executable, embedded)?;
        assert_eq!(portable.workspace_root, resources.join("app"));
        assert_eq!(portable.node_path, resources.join("node"));
        let default_data = macos_user_data_directory(std::env::var_os("HOME").map(PathBuf::from))?;
        assert_eq!(portable.data_directory.as_ref(), Some(&default_data));
        assert_eq!(portable.lean_project_root, None);
        let relocated_contents = directory.join("Applications/Lemma.app/Contents");
        fs::create_dir_all(relocated_contents.parent().unwrap())?;
        fs::rename(&contents, &relocated_contents)?;
        let relocated =
            RuntimeConfig::load_for_executable(&relocated_contents.join("MacOS/Lemma"), embedded)?;
        assert_eq!(
            relocated.workspace_root,
            relocated_contents.join("Resources/app")
        );
        assert_eq!(
            relocated.node_path,
            relocated_contents.join("Resources/node")
        );
        assert_eq!(relocated.data_directory.as_ref(), Some(&default_data));
        let resources = relocated_contents.join("Resources");
        fs::write(resources.join("runtime.json"), "invalid JSON")?;
        assert!(
            RuntimeConfig::load_for_executable(&relocated_contents.join("MacOS/Lemma"), embedded)
                .is_err()
        );
        fs::remove_dir_all(directory)?;
        Ok(())
    }

    #[test]
    fn packaged_data_directory_uses_the_current_user_and_requires_an_absolute_home()
    -> io::Result<()> {
        assert_eq!(
            macos_user_data_directory(Some(PathBuf::from("/Users/mathematician")))?,
            Path::new("/Users/mathematician/Library/Application Support/Lemma")
        );
        assert!(macos_user_data_directory(None).is_err());
        assert!(macos_user_data_directory(Some(PathBuf::from("relative-home"))).is_err());
        Ok(())
    }

    #[test]
    fn runtime_requires_absolute_paths_and_normalizes_bundle_locations() -> io::Result<()> {
        for source in [
            r#"{"workspaceRoot":"app","nodePath":"/node"}"#,
            r#"{"workspaceRoot":"/app","nodePath":"node"}"#,
        ] {
            assert!(RuntimeConfig::from_json(source, None).is_err());
        }
        for source in [
            r#"{"workspaceRoot":"/app","nodePath":"/node","dataDirectory":"data"}"#,
            r#"{"workspaceRoot":"/app","nodePath":"/node","leanProjectRoot":"lean"}"#,
            r#"{"workspaceRoot":"/app","nodePath":"../../node"}"#,
        ] {
            assert!(RuntimeConfig::from_json(source, Some(Path::new("/Resources"))).is_err());
        }
        let runtime = RuntimeConfig::from_json(
            r#"{"workspaceRoot":"app/../app","nodePath":"/tools/../node"}"#,
            Some(Path::new("/Resources")),
        )?;
        assert_eq!(runtime.workspace_root, Path::new("/Resources/app"));
        assert_eq!(runtime.node_path, Path::new("/node"));
        let portable = RuntimeConfig::from_json(
            r#"{"workspaceRoot":"app","nodePath":"bin/../node"}"#,
            Some(Path::new("/Resources")),
        )?;
        assert_eq!(portable.node_path, Path::new("/Resources/node"));
        Ok(())
    }

    #[test]
    fn runtime_environment_overrides_installed_defaults_without_global_mutation() -> io::Result<()>
    {
        let configured = Path::new("/installed/data");
        assert_eq!(
            selected_runtime_path(Some(PathBuf::from("/override/data")), Some(configured))?,
            Some(PathBuf::from("/override/data"))
        );
        assert_eq!(
            selected_runtime_path(None, Some(configured))?,
            Some(configured.into())
        );
        assert_eq!(selected_runtime_path(None, None)?, None);
        assert_eq!(
            selected_runtime_path(Some(PathBuf::from("research")), None)?,
            Some(normalized_absolute_path(
                &std::env::current_dir()?.join("research")
            )?)
        );
        Ok(())
    }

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
            protocol_version: PROTOCOL_VERSION,
            workspace_root: root.into(),
            data_directory: None,
            pid: 42,
        };
        assert!(matches_health(&marker, root, None));
        marker.protocol_version = 1;
        assert!(!matches_health(&marker, root, None));
        marker.protocol_version = PROTOCOL_VERSION;
        marker.workspace_root = "/other".into();
        assert!(!matches_health(&marker, root, None));
        marker.workspace_root = root.into();
        marker.application = "other".into();
        assert!(!matches_health(&marker, root, None));
    }

    #[test]
    fn health_matches_shared_data_across_app_copies_and_rejects_different_data() {
        let root = Path::new("/npm/lemma");
        let data = Path::new("/user/lemma-data");
        let mut marker = Health {
            application: "lemma".into(),
            protocol_version: PROTOCOL_VERSION,
            workspace_root: "/Applications/Lemma.app/Contents/Resources/app".into(),
            data_directory: Some(data.into()),
            pid: 42,
        };
        assert!(matches_health(&marker, root, Some(data)));
        marker.workspace_root = root.into();
        marker.data_directory = Some("/different/data".into());
        assert!(!matches_health(&marker, root, Some(data)));
        marker.data_directory = None;
        assert!(matches_health(&marker, root, Some(data)));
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
