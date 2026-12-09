use std::collections::BTreeSet;
use std::path::Path;
use std::sync::OnceLock;

use axum::Json;
use axum::Router;
use axum::extract::State;
use axum::http::header::{HeaderValue, SET_COOKIE};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use workbench_contracts::{
    AuthSessionLogoutResponse, AuthSessionRequest, AuthSessionResponse, HealthResponse, Principal,
    SettingsMap, SettingsSchema, SystemFontsResponse, SystemInfoResponse,
};

use crate::error::{ApiResponseError, ApiResult};
use crate::middleware::{
    ApiState, AuthPrincipal, SESSION_COOKIE_NAME, constant_time_eq_str, require_meta_read,
};

static INSTALLED_FONTS_CACHE: OnceLock<Vec<String>> = OnceLock::new();

pub fn public_router() -> Router<ApiState> {
    Router::new().route("/health", get(health)).route(
        "/api/auth/session",
        post(create_session).delete(delete_session),
    )
}

pub fn protected_router() -> Router<ApiState> {
    Router::new()
        .route("/api/system/info", get(system_info))
        .route("/api/system/fonts", get(system_fonts))
        .route("/api/settings/schema", get(settings_schema))
        .route("/api/settings", get(get_settings).put(put_settings))
}

async fn health(State(state): State<ApiState>) -> Json<HealthResponse> {
    Json(HealthResponse {
        ok: true,
        version: state.version,
        api_version: state.api_version,
        pid: std::process::id(),
    })
}

async fn create_session(
    State(state): State<ApiState>,
    Json(payload): Json<AuthSessionRequest>,
) -> ApiResult<Response> {
    let candidate = payload.token.trim();
    if candidate.is_empty() || !constant_time_eq_str(candidate, &state.owner_token) {
        return Err(ApiResponseError::unauthorized("Invalid owner token"));
    }

    let cookie = format!("{SESSION_COOKIE_NAME}={candidate}; HttpOnly; SameSite=Strict; Path=/");
    let mut resp = Json(AuthSessionResponse {
        authenticated: true,
        principal: Principal::Owner,
    })
    .into_response();
    if let Ok(val) = HeaderValue::from_str(&cookie) {
        resp.headers_mut().insert(SET_COOKIE, val);
    }
    Ok(resp)
}

async fn delete_session() -> Response {
    let mut resp = Json(AuthSessionLogoutResponse {
        ok: true,
        authenticated: false,
    })
    .into_response();
    let cookie = format!("{SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0");
    if let Ok(val) = HeaderValue::from_str(&cookie) {
        resp.headers_mut().insert(SET_COOKIE, val);
    }
    resp
}

async fn system_info(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> Json<SystemInfoResponse> {
    let (dictionary_revision, entry_count) = state.services.dictionary_stats();
    let (data_dir, repo_root) = if principal.is_owner() {
        (
            Some(state.services.data_dir.to_string_lossy().into_owned()),
            state
                .services
                .repo_root
                .as_ref()
                .map(|p| p.to_string_lossy().into_owned()),
        )
    } else {
        (None, None)
    };

    Json(SystemInfoResponse {
        version: state.version,
        api_version: state.api_version,
        principal,
        dictionary_revision,
        dictionary_entry_count: u32::try_from(entry_count).unwrap_or(u32::MAX),
        data_dir,
        repo_root,
    })
}

async fn system_fonts(
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<SystemFontsResponse>> {
    require_meta_read(&principal)?;
    let fonts = INSTALLED_FONTS_CACHE
        .get_or_init(enumerate_installed_fonts)
        .clone();
    Ok(Json(SystemFontsResponse { fonts }))
}

async fn settings_schema(
    State(state): State<ApiState>,
    AuthPrincipal(_principal): AuthPrincipal,
) -> Json<SettingsSchema> {
    Json(state.services.settings.schema())
}

async fn get_settings(
    State(state): State<ApiState>,
    AuthPrincipal(_principal): AuthPrincipal,
) -> ApiResult<Json<SettingsMap>> {
    Ok(Json(state.services.settings.get_all()?))
}

async fn put_settings(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(patch): Json<SettingsMap>,
) -> ApiResult<Json<SettingsMap>> {
    Ok(Json(state.services.settings.update(&principal, &patch)?))
}

fn enumerate_installed_fonts() -> Vec<String> {
    let mut families = BTreeSet::new();
    #[cfg(windows)]
    {
        collect_windows_registry_fonts(&mut families);
        if families.is_empty()
            && let Some(windir) = std::env::var_os("WINDIR")
        {
            collect_font_dir_stems(&Path::new(&windir).join("Fonts"), &mut families);
        }
    }
    #[cfg(not(windows))]
    {
        for dir in [
            "/System/Library/Fonts",
            "/Library/Fonts",
            "/usr/share/fonts",
            "/usr/local/share/fonts",
        ] {
            collect_font_dir_stems(Path::new(dir), &mut families);
        }
        if let Some(home) = std::env::var_os("HOME") {
            let home_path = Path::new(&home);
            collect_font_dir_stems(&home_path.join("Library/Fonts"), &mut families);
            collect_font_dir_stems(&home_path.join(".local/share/fonts"), &mut families);
        }
    }
    families.into_iter().collect()
}

#[cfg(windows)]
fn collect_windows_registry_fonts(out: &mut BTreeSet<String>) {
    use std::os::windows::process::CommandExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    for key in [
        r"HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts",
        r"HKCU\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts",
    ] {
        let Ok(output) = std::process::Command::new("reg")
            .args(["query", key])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        else {
            continue;
        };
        if !output.status.success() {
            continue;
        }
        let text = String::from_utf8_lossy(&output.stdout);
        for line in text.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with("HKEY_") {
                continue;
            }
            let Some((raw_name, _)) = trimmed.split_once("REG_SZ") else {
                continue;
            };
            let cleaned = strip_font_format_suffix(raw_name.trim());
            for part in cleaned.split('&') {
                let family = strip_font_style_suffix(part.trim());
                if !family.is_empty() {
                    out.insert(family.to_owned());
                }
            }
        }
    }
}

#[cfg(windows)]
fn strip_font_format_suffix(raw: &str) -> &str {
    for suffix in ["(TrueType)", "(OpenType)", "(All res)", "(VGA res)"] {
        if let Some(stripped) = raw.strip_suffix(suffix) {
            return stripped.trim();
        }
    }
    raw.trim()
}

#[cfg(windows)]
fn strip_font_style_suffix(raw: &str) -> &str {
    let mut current = raw.trim();
    for suffix in [
        "Bold Italic",
        "Bold Oblique",
        "SemiBold Italic",
        "Light Italic",
        "Regular",
        "Bold",
        "Italic",
        "Light",
        "Medium",
        "Semibold",
        "SemiBold",
        "Semilight",
        "Semilight Italic",
        "Black",
        "ExtraLight",
        "Thin",
    ] {
        if let Some(stripped) = current.strip_suffix(suffix) {
            let candidate = stripped.trim();
            if !candidate.is_empty() {
                current = candidate;
            }
        }
    }
    current
}

fn collect_font_dir_stems(dir: &Path, out: &mut BTreeSet<String>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_font_dir_stems(&path, out);
            continue;
        }
        let is_font = path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|ext| {
                matches!(
                    ext.to_ascii_lowercase().as_str(),
                    "ttf" | "otf" | "ttc" | "woff2"
                )
            });
        if is_font
            && let Some(stem) = path.file_stem().and_then(|s| s.to_str())
            && !stem.trim().is_empty()
        {
            out.insert(stem.trim().to_owned());
        }
    }
}
