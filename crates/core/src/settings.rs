use std::collections::BTreeMap;

use chrono::Utc;
use workbench_contracts::{DomainEvent, Principal, Sensitivity, SettingsMap, SettingsSchema};
use workbench_platform::config::ConfigRegistry;
use workbench_platform::events::EventBus;
use workbench_platform::store::StudioStore;

use crate::CoreError;

/// Metadata-first workbench settings backed by `ConfigRegistry` (`config/settings.json`) and SQLite.
#[derive(Clone)]
pub struct SettingsService {
    store: StudioStore,
    events: EventBus,
    registry: ConfigRegistry,
}

impl SettingsService {
    pub fn new(store: StudioStore, events: EventBus) -> Result<Self, CoreError> {
        Ok(Self {
            store,
            events,
            registry: ConfigRegistry::embedded()?,
        })
    }

    #[must_use]
    pub fn registry(&self) -> &ConfigRegistry {
        &self.registry
    }

    #[must_use]
    pub fn schema(&self) -> SettingsSchema {
        self.registry.schema_for(&Principal::Owner)
    }

    #[must_use]
    pub fn schema_for(&self, principal: &Principal) -> SettingsSchema {
        self.registry.schema_for(principal)
    }

    #[must_use]
    pub fn full_schema(&self) -> SettingsSchema {
        self.registry.full_schema()
    }

    pub fn get_all(&self) -> Result<SettingsMap, CoreError> {
        self.get_all_for(&Principal::Owner)
    }

    pub fn get_all_for(&self, principal: &Principal) -> Result<SettingsMap, CoreError> {
        let stored = self.store.load_settings_map()?;
        let schema = self.registry.schema_for(principal);
        let mut out = BTreeMap::new();
        for entries in schema.categories.values() {
            for (key, desc) in entries {
                out.insert(
                    key.clone(),
                    stored
                        .get(key)
                        .cloned()
                        .unwrap_or_else(|| desc.default.clone()),
                );
            }
        }
        Ok(SettingsMap(out))
    }

    pub fn load_stored_map(&self) -> Result<SettingsMap, CoreError> {
        Ok(SettingsMap(self.store.load_settings_map()?))
    }

    pub fn update(
        &self,
        principal: &Principal,
        patch: &SettingsMap,
    ) -> Result<SettingsMap, CoreError> {
        if patch.is_empty() {
            return self.get_all_for(principal);
        }
        let mut normalized: Vec<(String, String)> = Vec::with_capacity(patch.len());
        for (key, val) in patch.iter() {
            let clean = self.registry.validate_write(principal, key, val)?;
            normalized.push((key.clone(), clean));
        }
        let now = Utc::now();
        let pairs: Vec<(&str, &str)> = normalized
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        self.store.upsert_settings(&pairs, &now.to_rfc3339())?;
        let keys = normalized.into_iter().map(|(k, _)| k).collect();
        self.events.publish(
            None,
            Sensitivity::Public,
            DomainEvent::SettingsChanged {
                keys,
                updated_at: now,
            },
        );
        self.get_all_for(principal)
    }
}
