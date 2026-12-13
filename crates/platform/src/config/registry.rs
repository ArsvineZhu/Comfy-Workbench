use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;
use std::time::Duration;

use thiserror::Error;
use workbench_contracts::{
    ConfigAudience, ConfigDescriptor, ConfigMutability, ConfigValueKind, Principal, SettingsSchema,
};

use crate::config::{LocalOverrides, Manifest};
use crate::error::DiagnosticError;

const EMBEDDED_SETTINGS_JSON: &str = include_str!("../../../../config/settings.json");
static EMBEDDED_REGISTRY_CACHE: OnceLock<Result<ConfigRegistry, String>> = OnceLock::new();
pub type SettingOverrides<'a> = Option<&'a BTreeMap<String, String>>;

#[derive(Debug, Error)]
pub enum ConfigRegistryError {
    #[error("failed to parse settings schema JSON: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid setting descriptor '{0}': {1}")]
    InvalidDescriptor(String, String),
}

impl From<&ConfigRegistryError> for DiagnosticError {
    fn from(err: &ConfigRegistryError) -> Self {
        Self::internal("platform::config::registry", err.to_string())
    }
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum ConfigWriteError {
    #[error("only the owner may modify workspace settings")]
    Forbidden,
    #[error("unknown setting key '{0}'")]
    UnknownKey(String),
    #[error("setting '{0}' is internal and cannot be modified via settings API")]
    InternalReadOnly(String),
    #[error("setting '{0}' has mutability '{1}' and cannot be hot-reloaded")]
    NotHotReloadable(String, &'static str),
    #[error("invalid value '{value}' for setting '{key}': {reason}")]
    InvalidValue {
        key: String,
        value: String,
        reason: String,
    },
}

impl From<&ConfigWriteError> for DiagnosticError {
    fn from(err: &ConfigWriteError) -> Self {
        match err {
            ConfigWriteError::Forbidden | ConfigWriteError::InternalReadOnly(_) => {
                Self::forbidden(err.to_string())
            }
            ConfigWriteError::UnknownKey(_) | ConfigWriteError::InvalidValue { .. } => {
                Self::validation(err.to_string())
            }
            ConfigWriteError::NotHotReloadable(_, _) => Self::conflict(err.to_string()),
        }
        .with_context("platform::config::registry")
    }
}

#[derive(Debug, Clone)]
pub struct ConfigRegistry {
    schema: SettingsSchema,
    descriptors: BTreeMap<String, ConfigDescriptor>,
}

impl ConfigRegistry {
    pub fn global() -> Result<Self, ConfigRegistryError> {
        Self::embedded()
    }

    pub fn embedded() -> Result<Self, ConfigRegistryError> {
        let cached = EMBEDDED_REGISTRY_CACHE
            .get_or_init(|| Self::from_json_str(EMBEDDED_SETTINGS_JSON).map_err(|e| e.to_string()));
        cached.as_ref().map_or_else(
            |_| Self::from_json_str(EMBEDDED_SETTINGS_JSON),
            |r| Ok(r.clone()),
        )
    }

    pub fn duration_secs(key: &str, fallback: u64) -> Duration {
        Self::global().map_or(Duration::from_secs(fallback), |r| {
            r.resolve_duration_secs(key, None, fallback)
        })
    }

    pub fn duration_ms(key: &str, fallback: u64) -> Duration {
        Self::global().map_or(Duration::from_millis(fallback), |r| {
            r.resolve_duration_ms(key, None, fallback)
        })
    }

    pub fn from_json_str(raw: &str) -> Result<Self, ConfigRegistryError> {
        let categories: BTreeMap<String, BTreeMap<String, ConfigDescriptor>> =
            serde_json::from_str(raw)?;
        let (mut descriptors, mut seen) = (BTreeMap::new(), BTreeSet::new());
        let bad = |k: &str, m: String| ConfigRegistryError::InvalidDescriptor(k.to_owned(), m);
        for (cat, entries) in &categories {
            for (key, desc) in entries {
                if desc.key != *key {
                    return Err(bad(
                        key,
                        format!("descriptor.key '{}' != map key", desc.key),
                    ));
                }
                if desc.category != *cat {
                    return Err(bad(
                        key,
                        format!("descriptor.category '{}' != '{cat}'", desc.category),
                    ));
                }
                if !seen.insert(key.clone()) {
                    return Err(bad(key, "duplicate setting key".into()));
                }
                validate_value(desc, &desc.default)
                    .map_err(|r| bad(key, format!("default '{}' invalid: {r}", desc.default)))?;
                descriptors.insert(key.clone(), desc.clone());
            }
        }
        for (key, desc) in &descriptors {
            if let Some(dep) = desc
                .dependencies
                .iter()
                .find(|d| !descriptors.contains_key(*d))
            {
                return Err(bad(key, format!("unknown dependency '{dep}'")));
            }
        }
        Ok(Self {
            schema: SettingsSchema { categories },
            descriptors,
        })
    }

    #[must_use]
    pub fn full_schema(&self) -> SettingsSchema {
        self.schema.clone()
    }

    #[must_use]
    pub fn schema_for(&self, principal: &Principal) -> SettingsSchema {
        let categories = self
            .schema
            .categories
            .iter()
            .filter_map(|(cat, entries)| {
                let f: BTreeMap<_, _> = entries
                    .iter()
                    .filter(|(_, d)| is_visible_to(d.audience, principal))
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect();
                (!f.is_empty()).then(|| (cat.clone(), f))
            })
            .collect();
        SettingsSchema { categories }
    }

    #[must_use]
    pub fn descriptors(&self) -> &BTreeMap<String, ConfigDescriptor> {
        &self.descriptors
    }

    pub fn validate_write(
        &self,
        principal: &Principal,
        key: &str,
        value: &str,
    ) -> Result<String, ConfigWriteError> {
        if !principal.is_owner() {
            return Err(ConfigWriteError::Forbidden);
        }
        let desc = self
            .descriptors
            .get(key)
            .ok_or_else(|| ConfigWriteError::UnknownKey(key.to_owned()))?;
        if desc.audience == ConfigAudience::Internal {
            return Err(ConfigWriteError::InternalReadOnly(key.to_owned()));
        }
        match desc.mutability {
            ConfigMutability::HotReload => {}
            ConfigMutability::RestartRequired => {
                return Err(ConfigWriteError::NotHotReloadable(
                    key.to_owned(),
                    "restartRequired",
                ));
            }
            ConfigMutability::BootOnly => {
                return Err(ConfigWriteError::NotHotReloadable(
                    key.to_owned(),
                    "bootOnly",
                ));
            }
        }
        validate_value(desc, value).map_err(|reason| ConfigWriteError::InvalidValue {
            key: key.to_owned(),
            value: value.to_owned(),
            reason,
        })?;
        let trim = matches!(desc.kind, ConfigValueKind::Int | ConfigValueKind::Float)
            || desc.pattern.as_deref() == Some(r"^(|https?://.+)$");
        Ok(if trim {
            value.trim().to_owned()
        } else {
            value.to_owned()
        })
    }

    #[must_use]
    pub fn default_str(&self, key: &str) -> Option<&str> {
        self.descriptors.get(key).map(|d| d.default.as_str())
    }

    #[must_use]
    pub fn resolve_str<'a>(&'a self, key: &str, ov: SettingOverrides<'a>) -> Option<&'a str> {
        let desc = self.descriptors.get(key)?;
        Some(
            ov.and_then(|m| m.get(key))
                .filter(|raw| validate_value(desc, raw).is_ok())
                .map_or(desc.default.as_str(), String::as_str),
        )
    }

    #[must_use]
    pub fn resolve_int(&self, key: &str, ov: SettingOverrides<'_>) -> Option<i64> {
        self.resolve_str(key, ov)?.trim().parse().ok()
    }

    #[must_use]
    pub fn resolve_float(&self, key: &str, ov: SettingOverrides<'_>) -> Option<f64> {
        self.resolve_str(key, ov)?
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|v| v.is_finite())
    }

    #[must_use]
    pub fn resolve_bool(&self, key: &str, ov: SettingOverrides<'_>) -> Option<bool> {
        match self.resolve_str(key, ov)? {
            "true" => Some(true),
            "false" => Some(false),
            _ => None,
        }
    }

    fn pos_u64(&self, key: &str, ov: SettingOverrides<'_>, fb: u64) -> u64 {
        self.resolve_int(key, ov)
            .and_then(|v| u64::try_from(v).ok())
            .filter(|v| *v > 0)
            .unwrap_or(fb)
    }

    #[must_use]
    pub fn resolve_duration_secs(&self, key: &str, ov: SettingOverrides<'_>, fb: u64) -> Duration {
        Duration::from_secs(self.pos_u64(key, ov, fb))
    }

    #[must_use]
    pub fn resolve_duration_ms(&self, key: &str, ov: SettingOverrides<'_>, fb: u64) -> Duration {
        Duration::from_millis(self.pos_u64(key, ov, fb))
    }

    /// Resolve local ComfyUI endpoint: `local.toml` > `manifest.local_defaults` > `settings.json`.
    #[must_use]
    pub fn resolve_local_comfy_endpoint(
        &self,
        manifest: &Manifest,
        local: &LocalOverrides,
        prefs: SettingOverrides<'_>,
    ) -> (String, u16) {
        let def_host = self
            .resolve_str("localComfyHost", prefs)
            .unwrap_or("127.0.0.1");
        let def_port = self
            .resolve_int("localComfyPort", prefs)
            .and_then(|p| u16::try_from(p).ok())
            .unwrap_or(8188);
        let raw = local
            .local
            .listen
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| Some(manifest.local_defaults.listen.trim()).filter(|s| !s.is_empty()))
            .unwrap_or(def_host);
        let host = if raw == "0.0.0.0" { def_host } else { raw }.to_owned();
        let port = local
            .local
            .port
            .unwrap_or(if manifest.local_defaults.port > 0 {
                manifest.local_defaults.port
            } else {
                def_port
            });
        (host, port)
    }
}

#[must_use]
pub const fn is_visible_to(audience: ConfigAudience, principal: &Principal) -> bool {
    match principal {
        Principal::Owner => !matches!(audience, ConfigAudience::Internal),
        Principal::Agent { .. } => matches!(audience, ConfigAudience::Agent),
    }
}

fn req(ok: bool, msg: &str) -> Result<(), String> {
    ok.then_some(()).ok_or_else(|| msg.to_owned())
}

pub fn validate_value(desc: &ConfigDescriptor, value: &str) -> Result<(), String> {
    let bounds = |v: f64| {
        if let Some(lo) = desc.min
            && v < lo
        {
            return Err(format!("must be >= {lo}"));
        }
        if let Some(hi) = desc.max
            && v > hi
        {
            return Err(format!("must be <= {hi}"));
        }
        Ok(())
    };
    match desc.kind {
        ConfigValueKind::Enum => {
            let cs = desc
                .choices
                .as_ref()
                .ok_or_else(|| "enum setting missing choices".to_owned())?;
            req(
                cs.iter().any(|c| c == value),
                &format!("expected one of [{}]", cs.join(", ")),
            )
        }
        ConfigValueKind::Bool => req(
            matches!(value, "true" | "false"),
            "expected 'true' or 'false'",
        ),
        ConfigValueKind::Int => bounds(
            value
                .trim()
                .parse::<i64>()
                .map_err(|_| "expected an integer".to_owned())? as f64,
        ),
        ConfigValueKind::Float => bounds(
            value
                .trim()
                .parse::<f64>()
                .ok()
                .filter(|v| v.is_finite())
                .ok_or_else(|| "expected a finite number".to_owned())?,
        ),
        ConfigValueKind::String | ConfigValueKind::Path => {
            if value.contains('\0') {
                return Err("value must not contain NUL bytes".to_owned());
            }
            desc.pattern
                .as_deref()
                .map_or(Ok(()), |p| validate_pattern(p, value))
        }
    }
}

fn validate_pattern(pattern: &str, value: &str) -> Result<(), String> {
    match pattern {
        r"^[A-Za-z0-9_.-]*$" => req(
            value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-')),
            "expected [A-Za-z0-9_.-]",
        ),
        r"^[^\s/]+$" => req(
            !value.is_empty() && !value.chars().any(|c| c.is_whitespace() || c == '/'),
            "expected host without spaces or /",
        ),
        r"^(|https?://.+)$" => {
            let t = value.trim();
            let host = t
                .strip_prefix("https://")
                .or_else(|| t.strip_prefix("http://"));
            req(
                t.is_empty()
                    || host.is_some_and(|h| {
                        !h.is_empty() && !h.starts_with('/') && !h.chars().any(char::is_whitespace)
                    }),
                "expected empty or http(s):// URL",
            )
        }
        _ => Err(format!("unsupported validation pattern '{pattern}'")),
    }
}
