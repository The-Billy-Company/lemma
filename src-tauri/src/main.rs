mod service;

use service::{Backend, RuntimeConfig};
use std::process::ExitCode;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent, menu::Menu};

fn run() -> Result<i32, Box<dyn std::error::Error>> {
    let runtime: RuntimeConfig = serde_json::from_str(include_str!("../runtime.json"))?;
    let mut backend = Backend::connect(&runtime)?;
    let app = tauri::Builder::default()
        .menu(Menu::default)
        .setup(|app| {
            WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::External("http://127.0.0.1:4317".parse()?),
            )
            .title("Lemma")
            .inner_size(1240.0, 820.0)
            .min_inner_size(760.0, 560.0)
            .on_navigation(|url| {
                url.scheme() == "http"
                    && url.host_str() == Some("127.0.0.1")
                    && url.port() == Some(4317)
            })
            .build()?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" && matches!(event, WindowEvent::Destroyed) {
                window.app_handle().exit(0);
            }
        })
        .build(tauri::generate_context!())?;
    let exit_code = app.run_return(|_, _| {});
    backend.shutdown();
    Ok(exit_code)
}

fn main() -> ExitCode {
    match run() {
        Ok(0) => ExitCode::SUCCESS,
        Ok(_) => ExitCode::FAILURE,
        Err(error) => {
            eprintln!("Lemma could not start: {error}");
            ExitCode::FAILURE
        }
    }
}
