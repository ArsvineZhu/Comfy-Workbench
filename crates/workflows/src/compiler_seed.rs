use std::collections::BTreeMap;

use rand::RngExt;
use serde_json::{Map, Value};

pub fn resolve_overrides(
    overrides: &BTreeMap<String, Value>,
    bindings: &BTreeMap<String, String>,
) -> BTreeMap<String, Value> {
    let mut resolved = BTreeMap::new();
    for (key, val) in overrides {
        let target = bindings.get(key).cloned().unwrap_or_else(|| key.clone());
        resolved.insert(target, val.clone());
    }
    resolved
}

fn find_primary_seed_node_id(
    prompt: &Map<String, Value>,
    bindings: &BTreeMap<String, String>,
) -> Option<String> {
    let is_ksampler = |n: &Value| {
        n.get("class_type").and_then(Value::as_str) == Some("KSampler")
            && n.get("inputs")
                .and_then(Value::as_object)
                .is_some_and(|i| i.contains_key("seed"))
    };
    if let Some(seed_node) = bindings
        .get("seed")
        .and_then(|s| s.split(':').next())
        .filter(|s| !s.is_empty())
    {
        let prefix = format!("{seed_node}:");
        if let Some((id, _)) = prompt
            .iter()
            .find(|(id, n)| is_ksampler(n) && (*id == seed_node || id.starts_with(&prefix)))
        {
            return Some(id.clone());
        }
    }
    prompt
        .iter()
        .find(|(id, n)| is_ksampler(n) && !id.contains(':'))
        .or_else(|| prompt.iter().find(|(_, n)| is_ksampler(n)))
        .map(|(id, _)| id.clone())
}

pub fn apply_primary_seed(
    compiled: &mut Map<String, Value>,
    bindings: &BTreeMap<String, String>,
    random_seed: bool,
    random_seed_value: Option<u64>,
) -> Option<u64> {
    let seed_node_id = find_primary_seed_node_id(compiled, bindings)?;
    let seed_inputs = compiled
        .get_mut(&seed_node_id)
        .and_then(|n| n.get_mut("inputs"))
        .and_then(Value::as_object_mut)?;

    if random_seed {
        let chosen = random_seed_value.unwrap_or_else(|| {
            let mut rng = rand::rng();
            rng.random_range(1..=(1_u64 << 48) - 1)
        });
        seed_inputs.insert("seed".to_owned(), Value::from(chosen));
        Some(chosen)
    } else {
        seed_inputs.get("seed").and_then(Value::as_u64)
    }
}
