use std::env;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use image::{codecs::png::PngEncoder, ExtendedColorType, ImageEncoder};
use rand::{rngs::OsRng, RngCore};
use serde::Serialize;
use tauri::{Manager, State};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BackendConfig {
    base_url: String,
    token: String,
    #[serde(skip)]
    port: u16,
}

struct BackendProcess(Mutex<Option<Child>>);

fn repo_root() -> Option<PathBuf> {
    let starts = [env::current_exe().ok(), env::current_dir().ok()];
    starts.into_iter().flatten().flat_map(|path| path.ancestors().map(Path::to_path_buf).collect::<Vec<_>>())
        .find(|path| path.join("pyproject.toml").is_file() && path.join("src/comfy_studio").is_dir())
}

fn backend_config() -> BackendConfig {
    let listener = TcpListener::bind("127.0.0.1:8765")
        .or_else(|_| TcpListener::bind("127.0.0.1:0"));
    let port = listener.and_then(|socket| socket.local_addr()).map(|address| address.port()).unwrap_or(8765);
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    BackendConfig {
        base_url: format!("http://127.0.0.1:{port}"),
        token: bytes.iter().map(|byte| format!("{byte:02x}")).collect(),
        port,
    }
}

fn spawn_backend(config: &BackendConfig) -> Option<Child> {
    let root = repo_root();
    let configured = env::var_os("COMFY_STUDIO_PYTHON").filter(|value| !value.is_empty());
    let local_python = root.as_ref().and_then(|root| {
        [".venv/Scripts/python.exe", ".venv/bin/python"].iter()
            .map(|path| root.join(path)).find(|path| path.is_file())
    });
    let python = configured.map(PathBuf::from).or(local_python);
    let mut command = if let Some(python) = python {
        let mut command = Command::new(python);
        command.args(["-m", "comfy_studio.cli", "serve"]);
        command
    } else {
        let mut command = Command::new("uv");
        command.args(["run", "comfy-studio", "serve"]);
        command
    };
    command.args(["--host", "127.0.0.1", "--port", &config.port.to_string(), "--token-env", "COMFY_STUDIO_TOKEN"])
        .env("COMFY_STUDIO_TOKEN", &config.token)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    let has_data_override = env::var_os("COMFY_STUDIO_DATA_DIR").filter(|value| !value.is_empty()).is_some();
    if let Some(root) = root {
        if !has_data_override {
            command.env("COMFY_STUDIO_DATA_DIR", root.join("studio_data"));
        }
        command.current_dir(&root);
        let mut paths = vec![root.join("src")];
        if let Some(existing) = env::var_os("PYTHONPATH") { paths.extend(env::split_paths(&existing)); }
        if let Ok(path) = env::join_paths(paths) { command.env("PYTHONPATH", path); }
    } else if !has_data_override {
        if let Ok(exe) = env::current_exe() {
            if let Some(parent) = exe.parent() {
                command.env("COMFY_STUDIO_DATA_DIR", parent.join("studio_data"));
            }
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    command.spawn().ok()
}

#[tauri::command]
fn get_backend_config(config: State<'_, BackendConfig>) -> BackendConfig { config.inner().clone() }

#[tauri::command]
fn ping_backend(config: State<'_, BackendConfig>) -> bool {
    let port = config.port;
    (|| {
        let address = SocketAddr::from(([127, 0, 0, 1], port));
        let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_millis(500)) else { return false };
        let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
        if stream.write_all(b"GET /health HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n").is_err() { return false; }
        let mut response = [0; 64];
        stream.read(&mut response).map(|n| String::from_utf8_lossy(&response[..n]).starts_with("HTTP/1.") && response[..n].windows(4).any(|part| part == b" 200")).unwrap_or(false)
    })()
}

fn encode_png(bytes: &[u8], width: u32, height: u32) -> Result<String, String> {
    let mut png = Vec::new();
    PngEncoder::new(&mut png).write_image(bytes, width, height, ExtendedColorType::Rgba8)
        .map_err(|error| error.to_string())?;
    Ok(STANDARD.encode(png))
}

#[tauri::command]
fn read_clipboard_image_png() -> Result<Option<String>, String> {
    let mut clipboard = arboard::Clipboard::new().map_err(|error| error.to_string())?;
    let image = match clipboard.get_image() {
        Ok(image) => image,
        Err(arboard::Error::ContentNotAvailable) => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    let width = u32::try_from(image.width).map_err(|error| error.to_string())?;
    let height = u32::try_from(image.height).map_err(|error| error.to_string())?;
    encode_png(&image.bytes, width, height).map(Some)
}

#[tauri::command]
fn write_clipboard_text(text: String) -> Result<(), String> {
    arboard::Clipboard::new().and_then(|mut clipboard| clipboard.set_text(text)).map_err(|error| error.to_string())
}

#[tauri::command]
fn capture_screen_png() -> Result<Option<String>, String> {
    let monitors = xcap::Monitor::all().map_err(|error| error.to_string())?;
    let monitor = monitors.iter().find(|monitor| monitor.is_primary().unwrap_or(false)).or_else(|| monitors.first());
    let Some(monitor) = monitor else { return Ok(None) };
    let image = monitor.capture_image().map_err(|error| error.to_string())?;
    encode_png(image.as_raw(), image.width(), image.height()).map(Some)
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    if !url.starts_with("http://") && !url.starts_with("https://") { return Err("仅支持 HTTP 或 HTTPS 地址".into()); }
    open::that(url).map_err(|error| error.to_string())
}

#[tauri::command]
fn open_local_path(path: String) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("路径不能为空".into());
    }
    let target = PathBuf::from(trimmed);
    if !target.exists() {
        return Err(format!("路径不存在：{trimmed}"));
    }
    let dir = if target.is_file() {
        target
            .parent()
            .ok_or_else(|| format!("无法确定父目录：{trimmed}"))?
            .to_path_buf()
    } else {
        target
    };
    if !dir.is_dir() {
        return Err(format!("目标不是文件夹：{trimmed}"));
    }
    let canonical = dir.canonicalize().map_err(|error| error.to_string())?;
    if !canonical.is_dir() {
        return Err(format!("目标不是文件夹：{trimmed}"));
    }
    open::that(&canonical).map_err(|error| error.to_string())
}

pub fn run() {
    let config = backend_config();
    let child = spawn_backend(&config);
    let app = tauri::Builder::default()
        .manage(config).manage(BackendProcess(Mutex::new(child)))
        .invoke_handler(tauri::generate_handler![get_backend_config, ping_backend, read_clipboard_image_png, write_clipboard_text, capture_screen_png, open_external_url, open_local_path])
        .build(tauri::generate_context!()).expect("error building ComfyStudio");
    app.run(|handle, event| {
        if let tauri::RunEvent::Exit = event {
            if let Ok(mut child) = handle.state::<BackendProcess>().0.lock() {
                if let Some(mut process) = child.take() {
                    #[cfg(windows)]
                    {
                        use std::os::windows::process::CommandExt;
                        let _ = Command::new("taskkill")
                            .args(["/PID", &process.id().to_string(), "/T", "/F"])
                            .creation_flags(0x08000000)
                            .stdin(Stdio::null())
                            .stdout(Stdio::null())
                            .stderr(Stdio::null())
                            .status();
                    }
                    let _ = process.kill();
                    let _ = process.wait();
                }
            }
        }
    });
}
