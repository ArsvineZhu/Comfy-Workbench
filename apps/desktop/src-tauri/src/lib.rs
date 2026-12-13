mod sidecar;
#[cfg(windows)]
mod window_transitions;

use std::path::{Path, PathBuf};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use image::{ExtendedColorType, ImageEncoder, RgbaImage, codecs::png::PngEncoder};
use tauri::{Manager, WebviewWindow, async_runtime};

use sidecar::{BackendConfig, Sidecar};

#[tauri::command]
async fn get_backend_config(app: tauri::AppHandle) -> Result<BackendConfig, String> {
    let sidecar = Arc::clone(app.state::<Arc<Sidecar>>().inner());
    tauri::async_runtime::spawn_blocking(move || sidecar.config())
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn restart_backend(app: tauri::AppHandle) -> Result<BackendConfig, String> {
    let sidecar = Arc::clone(app.state::<Arc<Sidecar>>().inner());
    tauri::async_runtime::spawn_blocking(move || sidecar.restart())
        .await
        .map_err(|error| error.to_string())
}

fn encode_png(bytes: &[u8], width: u32, height: u32) -> Result<String, String> {
    let mut png = Vec::new();
    PngEncoder::new(&mut png)
        .write_image(bytes, width, height, ExtendedColorType::Rgba8)
        .map_err(|error| error.to_string())?;
    Ok(STANDARD.encode(png))
}

#[tauri::command]
async fn read_clipboard_image_png() -> Result<Option<String>, String> {
    async_runtime::spawn_blocking(|| {
        let mut clipboard = arboard::Clipboard::new().map_err(|error| error.to_string())?;
        let image = match clipboard.get_image() {
            Ok(image) => image,
            Err(arboard::Error::ContentNotAvailable) => return Ok(None),
            Err(error) => return Err(error.to_string()),
        };
        let width = u32::try_from(image.width).map_err(|error| error.to_string())?;
        let height = u32::try_from(image.height).map_err(|error| error.to_string())?;
        encode_png(&image.bytes, width, height).map(Some)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
fn write_clipboard_text(text: &str) -> Result<(), String> {
    arboard::Clipboard::new()
        .and_then(|mut clipboard| clipboard.set_text(text))
        .map_err(|error| error.to_string())
}

fn capture_primary_monitor() -> Result<Option<RgbaImage>, String> {
    let monitors = xcap::Monitor::all().map_err(|error| error.to_string())?;
    let monitor = monitors
        .iter()
        .find(|monitor| monitor.is_primary().unwrap_or(false))
        .or_else(|| monitors.first());
    let Some(monitor) = monitor else {
        return Ok(None);
    };
    monitor
        .capture_image()
        .map(Some)
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn capture_screen_png(window: WebviewWindow) -> Result<Option<String>, String> {
    static CAPTURE: async_runtime::Mutex<()> = async_runtime::Mutex::const_new(());
    let _capture = CAPTURE
        .try_lock()
        .map_err(|_| "E_CAPTURE_IN_PROGRESS: screen capture already in progress".to_owned())?;
    let was_visible = window.is_visible().map_err(|error| error.to_string())?;
    let had_focus = was_visible && window.is_focused().unwrap_or(false);
    #[cfg(windows)]
    let transitions = was_visible
        .then(|| window_transitions::Suspended::new(&window))
        .transpose()?;
    if was_visible {
        window.hide().map_err(|error| error.to_string())?;
    }

    let frame = async_runtime::spawn_blocking({
        let window = window.clone();
        move || {
            if was_visible {
                if window.is_visible().map_err(|error| error.to_string())? {
                    return Err(
                        "E_CAPTURE_HIDE_FAILED: window remained visible before capture".to_owned(),
                    );
                }
                #[cfg(windows)]
                window_transitions::wait_for_frame()?;
                #[cfg(not(windows))]
                std::thread::sleep(std::time::Duration::from_millis(120));
            }
            capture_primary_monitor()
        }
    })
    .await;

    #[cfg(windows)]
    drop(transitions);
    if was_visible {
        window.show().map_err(|error| error.to_string())?;
        if had_focus {
            let _ = window.set_focus();
        }
    }
    let Some(image) = frame.map_err(|error| error.to_string())?? else {
        return Ok(None);
    };
    async_runtime::spawn_blocking(move || encode_png(image.as_raw(), image.width(), image.height()))
        .await
        .map_err(|error| error.to_string())?
        .map(Some)
}

#[tauri::command]
fn open_external_url(url: &str) -> Result<(), String> {
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("E_URL_SCHEME: only http:// or https:// URLs are supported".into());
    }
    open::that(url).map_err(|error| error.to_string())
}

fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let raw = path.to_string_lossy();
        if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    path.to_path_buf()
}

#[tauri::command]
fn open_local_path(path: &str) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("E_PATH_EMPTY: path must not be empty".into());
    }
    let target = PathBuf::from(trimmed);
    if !target.exists() {
        return Err(format!("E_PATH_NOT_FOUND: path does not exist: {trimmed}"));
    }
    let dir = if target.is_file() {
        target
            .parent()
            .ok_or_else(|| format!("E_PATH_PARENT: cannot determine parent directory: {trimmed}"))?
            .to_path_buf()
    } else {
        target
    };
    if !dir.is_dir() {
        return Err(format!(
            "E_PATH_NOT_DIR: target is not a directory: {trimmed}"
        ));
    }
    let canonical = dir.canonicalize().map_err(|error| error.to_string())?;
    open::that(strip_verbatim_prefix(&canonical)).map_err(|error| error.to_string())
}

pub fn run() {
    let window_shown = AtomicBool::new(false);
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .manage(Sidecar::start())
        .on_page_load(move |webview, payload| {
            if webview.label() == "main"
                && payload.event() == tauri::webview::PageLoadEvent::Finished
                && !window_shown.swap(true, Ordering::SeqCst)
                && let Err(error) = webview.window().show()
            {
                eprintln!("Failed to show the main window: {error}");
                window_shown.store(false, Ordering::SeqCst);
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_backend_config,
            restart_backend,
            read_clipboard_image_png,
            write_clipboard_text,
            capture_screen_png,
            open_external_url,
            open_local_path
        ])
        .build(tauri::generate_context!());

    match app {
        Ok(app) => {
            app.run(|handle, event| {
                if let tauri::RunEvent::Exit = event {
                    handle.state::<Arc<Sidecar>>().stop();
                }
            });
        }
        Err(error) => {
            eprintln!("Failed to build Comfy Workbench: {error}");
        }
    }
}
