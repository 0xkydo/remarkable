#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

struct EngineProcess(Mutex<Option<Child>>);

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .and_then(|listener| listener.local_addr())
        .map(|address| address.port())
        .unwrap_or(7767)
}

fn newest_in(dir: &Path) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = std::fs::read_dir(dir)
        .ok()?
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path().join("bin").join("node"))
        .filter(|path| path.exists())
        .collect();
    candidates.sort();
    candidates.pop()
}

/// GUI-launched apps inherit a minimal PATH, so a globally installed Node is not
/// always reachable by name. Try the explicit override, then the usual install
/// locations, then the version-manager layouts used on this fleet.
/// The Node the shell spawns. The bundled runtime wins, so a packaged app runs
/// with a minimal PATH and no user Node install; the rest is a development
/// convenience for `tauri dev` and for builds made without the bundled runtime.
fn find_node(app: &tauri::App) -> Option<PathBuf> {
    if let Ok(resources) = app.path().resource_dir() {
        let bundled = resources.join("engine").join("node");
        if bundled.exists() {
            return Some(bundled);
        }
    }
    if let Ok(explicit) = std::env::var("REMARKABLE_NODE") {
        if !explicit.is_empty() {
            let path = PathBuf::from(explicit);
            if path.exists() {
                return Some(path);
            }
        }
    }
    for candidate in [
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
        "/usr/bin/node",
    ] {
        let path = PathBuf::from(candidate);
        if path.exists() {
            return Some(path);
        }
    }
    let home = PathBuf::from(std::env::var("HOME").unwrap_or_default());
    for relative in [
        ".capy/work/toolchain/node/bin/node",
        ".volta/bin/node",
        ".local/bin/node",
        ".nvm/current/bin/node",
    ] {
        let path = home.join(relative);
        if path.exists() {
            return Some(path);
        }
    }
    if let Some(path) = newest_in(&home.join(".nvm/versions/node")) {
        return Some(path);
    }
    if let Ok(resources) = std::env::var("REMARKABLE_RESOURCES") {
        let path = PathBuf::from(resources).join("engine").join("node");
        if path.exists() {
            return Some(path);
        }
    }
    // never fall back to a bare name on a minimal PATH: the caller reports it
    None
}

fn engine_entry(app: &tauri::App) -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("REMARKABLE_ENGINE_ENTRY") {
        let path = PathBuf::from(explicit);
        if path.exists() {
            return Some(path);
        }
    }
    if let Ok(resources) = app.path().resource_dir() {
        let bundled = resources.join("engine").join("engine.mjs");
        if bundled.exists() {
            return Some(bundled);
        }
    }
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("resources")
        .join("engine")
        .join("engine.mjs");
    if dev.exists() {
        return Some(dev);
    }
    None
}

fn spawn_engine(app: &tauri::App, port: u16) -> Result<Child, Box<dyn std::error::Error>> {
    let entry = engine_entry(app).ok_or("engine bundle not found; run scripts/build-desktop-assets.mjs")?;
    let data_dir = app.path().app_data_dir()?.join("data");
    std::fs::create_dir_all(&data_dir)?;

    let log_dir = app.path().app_log_dir().unwrap_or_else(|_| data_dir.clone());
    std::fs::create_dir_all(&log_dir)?;
    let log_path = log_dir.join("engine.log");

    let node = find_node(app).unwrap_or_else(|| PathBuf::from("node"));
    let entry_label = entry.display().to_string();
    let mut command = Command::new(&node);
    command
        .arg(entry)
        .arg("serve")
        .arg("--port")
        .arg(port.to_string())
        .arg("--home")
        .arg(&data_dir)
        .arg("--parent-pid")
        .arg(std::process::id().to_string())
        .env("REMARKABLE_FIXTURE_DEVICE_DELAY_MS", "900");

    if let Ok(file) = std::fs::File::create(&log_path) {
        if let Ok(clone) = file.try_clone() {
            command.stdout(clone);
        }
        command.stderr(file);
    }
    match command.spawn() {
        Ok(child) => Ok(child),
        Err(error) => {
            let message = format!(
                "could not spawn {} {}: {error}\n",
                node.display(),
                entry_label
            );
            let _ = std::fs::write(&log_path, &message);
            Err(message.into())
        }
    }
}

fn wait_for_health(port: u16, timeout: Duration) -> bool {
    let started = Instant::now();
    while started.elapsed() < timeout {
        if let Ok(mut stream) = TcpStream::connect(("127.0.0.1", port)) {
            let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
            let request = format!("GET /api/health HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\n\r\n");
            if stream.write_all(request.as_bytes()).is_ok() {
                let mut buffer = String::new();
                if stream.read_to_string(&mut buffer).is_ok() && buffer.contains("200 OK") {
                    return true;
                }
            }
        }
        std::thread::sleep(Duration::from_millis(120));
    }
    false
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let port = free_port();
            match spawn_engine(app, port) {
                Ok(child) => {
                    app.manage(EngineProcess(Mutex::new(Some(child))));
                    wait_for_health(port, Duration::from_secs(20));
                }
                Err(error) => {
                    eprintln!("REMARKABLE: could not start the local engine: {error}");
                    app.manage(EngineProcess(Mutex::new(None)));
                }
            }

            let initialization = format!(
                "window.__REMARKABLE_ENGINE__ = {{ url: 'http://127.0.0.1:{port}' }};"
            );

            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("REMARKABLE")
                .inner_size(1440.0, 940.0)
                .min_inner_size(1080.0, 700.0)
                .initialization_script(&initialization)
                .build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("REMARKABLE failed to start")
        .run(|app_handle, event| {
            if let RunEvent::Exit = event {
                if let Some(state) = app_handle.try_state::<EngineProcess>() {
                    if let Ok(mut guard) = state.0.lock() {
                        if let Some(mut child) = guard.take() {
                            let _ = child.kill();
                            let _ = child.wait();
                        }
                    }
                }
            }
        });
}
