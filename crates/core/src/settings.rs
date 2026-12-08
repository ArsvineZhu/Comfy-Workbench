use std::collections::BTreeMap;
use std::sync::Arc;

use chrono::Utc;
use serde::Deserialize;
use workbench_auth::AuthError;
use workbench_contracts::{
    DomainEvent, Principal, Sensitivity, SettingsChoiceSpec, SettingsMap, SettingsSchema,
};
use workbench_platform::events::EventBus;
use workbench_platform::store::{StoreError, StudioStore, params};

use crate::CoreError;

const EMBEDDED_SETTINGS_JSON: &str = include_str!("../../../config/settings.json");

#[derive(Debug, Deserialize)]
struct RawSettingEntry {
    default: String,
    #[serde(default)]
    choices: Option<BTreeMap<String, bool>>,
}

#[derive(Clone)]
pub struct SettingsService {
    store: StudioStore,
    events: EventBus,
    schema: Arc<SettingsSchema>,
    flat_specs: Arc<BTreeMap<String, SettingsChoiceSpec>>,
}

impl SettingsService {
    pub fn new(store: StudioStore, events: EventBus) -> Result<Self, CoreError> {
        let (schema, flat_specs) = parse_embedded_schema(EMBEDDED_SETTINGS_JSON)?;
        Ok(Self {
            store,
            events,
            schema: Arc::new(schema),
            flat_specs: Arc::new(flat_specs),
        })
    }

    pub fn schema(&self) -> SettingsSchema {
        (*self.schema).clone()
    }

    pub fn get_all(&self) -> Result<SettingsMap, CoreError> {
        let mut values: BTreeMap<String, String> = self
            .flat_specs
            .iter()
            .map(|(k, spec)| (k.clone(), spec.default.clone()))
            .collect();

        let stored: Vec<(String, String)> = self.store.with_read(|conn| {
            let mut stmt = conn
                .prepare("SELECT key, value FROM settings")
                .map_err(StoreError::from)?;
            let rows = stmt
                .query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(StoreError::from)?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(StoreError::from)?);
            }
            Ok::<_, CoreError>(out)
        })?;

        for (key, value) in stored {
            if let Some(spec) = self.flat_specs.get(&key)
                && is_valid_choice(spec, &value)
            {
                values.insert(key, value);
            }
        }
        Ok(SettingsMap::from(values))
    }

    pub fn update(
        &self,
        principal: &Principal,
        patch: &SettingsMap,
    ) -> Result<SettingsMap, CoreError> {
        if !principal.is_owner() {
            return Err(CoreError::Auth(AuthError::Forbidden(
                "Only the owner can modify workspace settings".to_owned(),
            )));
        }

        for (key, value) in patch.iter() {
            let Some(spec) = self.flat_specs.get(key) else {
                return Err(CoreError::Validation(format!(
                    "unknown setting key '{key}'"
                )));
            };
            if !is_valid_choice(spec, value) {
                let allowed = spec
                    .choices
                    .as_deref()
                    .map(|c| c.join(", "))
                    .unwrap_or_default();
                return Err(CoreError::Validation(format!(
                    "invalid value '{value}' for setting '{key}' (allowed: {allowed})"
                )));
            }
        }

        if patch.is_empty() {
            return self.get_all();
        }

        let now = Utc::now();
        let now_str = now.to_rfc3339();
        let updated_keys: Vec<String> = patch.keys().cloned().collect();

        self.store.with_write(|tx| {
            for (key, value) in patch.iter() {
                tx.execute(
                    "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3) \
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                    params![key, value, &now_str],
                )
                .map_err(StoreError::from)?;
            }
            Ok::<_, CoreError>(())
        })?;

        self.events.publish(
            None,
            Sensitivity::Public,
            DomainEvent::SettingsChanged {
                keys: updated_keys,
                updated_at: now,
            },
        );

        self.get_all()
    }
}

fn is_valid_choice(spec: &SettingsChoiceSpec, value: &str) -> bool {
    match &spec.choices {
        Some(choices) => choices.iter().any(|allowed| allowed == value),
        None => true,
    }
}

fn parse_embedded_schema(
    raw_json: &str,
) -> Result<(SettingsSchema, BTreeMap<String, SettingsChoiceSpec>), CoreError> {
    let parsed: BTreeMap<String, BTreeMap<String, RawSettingEntry>> =
        serde_json::from_str(raw_json)
            .map_err(|err| CoreError::Internal(format!("invalid embedded settings.json: {err}")))?;

    let mut categories = BTreeMap::new();
    let mut flat = BTreeMap::new();

    for (cat_name, entries) in parsed {
        let mut cat_map = BTreeMap::new();
        for (key, raw) in entries {
            let choices = raw.choices.map(|choice_map| {
                choice_map
                    .into_iter()
                    .filter_map(|(name, enabled)| enabled.then_some(name))
                    .collect::<Vec<_>>()
            });
            let spec = SettingsChoiceSpec {
                default: raw.default,
                choices,
            };
            flat.insert(key.clone(), spec.clone());
            cat_map.insert(key, spec);
        }
        categories.insert(cat_name, cat_map);
    }

    Ok((SettingsSchema { categories }, flat))
}
