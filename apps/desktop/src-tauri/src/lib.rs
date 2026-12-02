use std::net::{SocketAddr, TcpStream};
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use image::{codecs::png::PngEncoder, ExtendedColorType, ImageEncoder};
use rand::{rngs::OsRng, RngCore};
use serde::Serialize;
use tauri::State;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BackendConfig {
    base_url: String,
    token: String,
}

impl BackendConfig {
    fn new() -> Self {
        let mut bytes = [0u8; 32];
        OsRng.fill_bytes(&mut bytes);
        let token = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
        Self { base_url: "http://127.0.0.1:8765".into(), token }
    }
}

#[tauri::command]
fn get_backend_config(config: State<'_, BackendConfig>) -> BackendConfig {
    config.inner().clone()
}

#[tauri::command]
async fn ping_backend() -> bool {
    tauri::async_runtime::spawn_blocking(|| {
        let address = SocketAddr::from(([127, 0, 0, 1], 8765));
        TcpStream::connect_timeout(&address, Duration::from_millis(300)).is_ok()
    }).await.unwrap_or(false)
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
    let mut png = Vec::new();
    PngEncoder::new(&mut png)
        .write_image(&image.bytes, width, height, ExtendedColorType::Rgba8)
        .map_err(|error| error.to_string())?;
    Ok(Some(STANDARD.encode(png)))
}

pub fn run() {
    tauri::Builder::default()
        .manage(BackendConfig::new())
        .invoke_handler(tauri::generate_handler![
            get_backend_config,
            ping_backend,
            read_clipboard_image_png
        ])
        .run(tauri::generate_context!())
        .expect("error running ComfyStudio");
}
