use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use workbench_contracts::Principal;

use crate::documents::{PromptBasePreset, PromptCollection, TagToken, WardrobeMode};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InheritanceLayer {
    Preset,
    Shared,
    Scene,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TokenPolarity {
    Positive,
    Negative,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedTokenEntry {
    pub token: TagToken,
    pub layer: InheritanceLayer,
    pub source_label: String,
    pub suppressed: bool,
    pub polarity: TokenPolarity,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub section_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shared_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledScenePrompt {
    pub positive: String,
    pub negative: String,
    pub display_positive: String,
    pub display_negative: String,
    pub positive_tokens: Vec<ResolvedTokenEntry>,
    pub negative_tokens: Vec<ResolvedTokenEntry>,
    pub suppressed_count: usize,
}

fn strip_weight_from_raw(raw: &str) -> &str {
    let trimmed = raw.trim();
    if !trimmed.starts_with('(') || !trimmed.ends_with(')') {
        return trimmed;
    }
    let bytes = trimmed.as_bytes();
    let mut depth: i32 = 0;
    let mut last_top_colon: Option<usize> = None;
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => {
                i += 2;
                continue;
            }
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth == 0 && i < bytes.len() - 1 {
                    return trimmed;
                }
            }
            b':' if depth == 1 => {
                last_top_colon = Some(i);
            }
            _ => {}
        }
        i += 1;
    }
    if depth != 0 {
        return trimmed;
    }
    let Some(colon_idx) = last_top_colon else {
        return trimmed;
    };
    if colon_idx <= 1 {
        return trimmed;
    }
    let weight_str = trimmed[colon_idx + 1..trimmed.len() - 1].trim();
    if weight_str.parse::<f64>().is_ok_and(f64::is_finite) {
        trimmed[1..colon_idx].trim()
    } else {
        trimmed
    }
}

#[must_use]
pub fn normalize_token_key(raw: &str) -> String {
    let stripped = strip_weight_from_raw(raw);
    let unescaped = stripped
        .trim()
        .to_lowercase()
        .replace("\\(", "(")
        .replace("\\)", ")");
    let mut out = String::with_capacity(unescaped.len());
    let mut prev_sep = false;
    for ch in unescaped.chars() {
        if ch.is_whitespace() || ch == '_' {
            if !prev_sep && !out.is_empty() {
                out.push('_');
                prev_sep = true;
            }
        } else {
            out.push(ch);
            prev_sep = false;
        }
    }
    while out.ends_with('_') {
        out.pop();
    }
    out
}

struct PushOptions<'a> {
    layer: InheritanceLayer,
    source_label: &'a str,
    polarity: TokenPolarity,
    suppressed_ids: &'a BTreeSet<&'a str>,
    shared_key: Option<&'a str>,
    section_id: Option<&'a str>,
    strip_redacted: bool,
}

fn push_tokens(target: &mut Vec<ResolvedTokenEntry>, tokens: &[TagToken], opts: &PushOptions<'_>) {
    for token in tokens {
        if opts.strip_redacted && token.is_redacted() {
            continue;
        }
        target.push(ResolvedTokenEntry {
            token: token.clone(),
            layer: opts.layer,
            source_label: opts.source_label.to_owned(),
            suppressed: opts.suppressed_ids.contains(token.id.as_str()),
            polarity: opts.polarity,
            section_id: opts.section_id.map(ToOwned::to_owned),
            shared_key: opts.shared_key.map(ToOwned::to_owned),
        });
    }
}

fn join_tokens(entries: &[ResolvedTokenEntry], masked: bool) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();
    for entry in entries {
        let raw = entry.token.raw.trim();
        if !entry.token.enabled || entry.suppressed || raw.is_empty() {
            continue;
        }
        if raw == "BREAK" || raw == "AND" {
            parts.push(raw.to_owned());
            continue;
        }
        let dedupe_key = normalize_token_key(raw);
        if !dedupe_key.is_empty() && !seen.insert(dedupe_key) {
            continue;
        }
        if masked && entry.token.is_redacted() {
            parts.push("•••".to_owned());
        } else {
            parts.push(raw.to_owned());
        }
    }

    let mut chunks: Vec<String> = Vec::new();
    for part in parts {
        if part == "BREAK" || part == "AND" {
            if !chunks.is_empty() {
                chunks.push(part);
            }
        } else {
            chunks.push(part);
        }
    }

    let mut output = String::new();
    for (idx, cur) in chunks.iter().enumerate() {
        if idx == 0 {
            output.push_str(cur);
        } else {
            let prev = &chunks[idx - 1];
            if cur == "BREAK" || cur == "AND" || prev == "BREAK" || prev == "AND" {
                output.push(' ');
                output.push_str(cur);
            } else {
                output.push_str(", ");
                output.push_str(cur);
            }
        }
    }
    output
}

fn collect_inherited_layers(
    collection: &PromptCollection,
    preset: Option<&PromptBasePreset>,
    wardrobe_mode: WardrobeMode,
    suppressed_ids: &BTreeSet<&str>,
    strip_redacted: bool,
) -> (Vec<ResolvedTokenEntry>, Vec<ResolvedTokenEntry>) {
    let mut inherited_pos = Vec::new();
    let mut inherited_neg = Vec::new();

    if let Some(p) = preset {
        let label = format!("Preset: {}", p.title);
        push_tokens(
            &mut inherited_pos,
            &p.style_tokens,
            &PushOptions {
                layer: InheritanceLayer::Preset,
                source_label: &label,
                polarity: TokenPolarity::Positive,
                suppressed_ids,
                shared_key: None,
                section_id: None,
                strip_redacted,
            },
        );
        push_tokens(
            &mut inherited_neg,
            &p.negative_tokens,
            &PushOptions {
                layer: InheritanceLayer::Preset,
                source_label: &label,
                polarity: TokenPolarity::Negative,
                suppressed_ids,
                shared_key: None,
                section_id: None,
                strip_redacted,
            },
        );
    }

    for (key, list) in [
        ("triggers", &collection.shared.triggers),
        ("style", &collection.shared.style),
        ("character", &collection.shared.character),
    ] {
        push_tokens(
            &mut inherited_pos,
            list,
            &PushOptions {
                layer: InheritanceLayer::Shared,
                source_label: key,
                polarity: TokenPolarity::Positive,
                suppressed_ids,
                shared_key: Some(key),
                section_id: None,
                strip_redacted,
            },
        );
    }

    if wardrobe_mode != WardrobeMode::Replace {
        push_tokens(
            &mut inherited_pos,
            &collection.shared.wardrobe,
            &PushOptions {
                layer: InheritanceLayer::Shared,
                source_label: "wardrobe",
                polarity: TokenPolarity::Positive,
                suppressed_ids,
                shared_key: Some("wardrobe"),
                section_id: None,
                strip_redacted,
            },
        );
    }

    push_tokens(
        &mut inherited_neg,
        &collection.shared.negative,
        &PushOptions {
            layer: InheritanceLayer::Shared,
            source_label: "negative",
            polarity: TokenPolarity::Negative,
            suppressed_ids,
            shared_key: Some("negative"),
            section_id: None,
            strip_redacted,
        },
    );

    (inherited_pos, inherited_neg)
}

fn collect_scene_layer(
    scene: &crate::documents::PromptScene,
    wardrobe_mode: WardrobeMode,
    suppressed_ids: &BTreeSet<&str>,
    strip_redacted: bool,
) -> (Vec<ResolvedTokenEntry>, Vec<ResolvedTokenEntry>) {
    let mut scene_pos = Vec::new();
    let mut scene_neg = Vec::new();

    if matches!(wardrobe_mode, WardrobeMode::Patch | WardrobeMode::Replace) {
        let label = if wardrobe_mode == WardrobeMode::Replace {
            "scene.wardrobe.replace"
        } else {
            "scene.wardrobe.patch"
        };
        push_tokens(
            &mut scene_pos,
            &scene.r#override.wardrobe_tokens,
            &PushOptions {
                layer: InheritanceLayer::Scene,
                source_label: label,
                polarity: TokenPolarity::Positive,
                suppressed_ids,
                shared_key: None,
                section_id: None,
                strip_redacted,
            },
        );
    }
    for section in &scene.sections {
        if !section.enabled {
            continue;
        }
        push_tokens(
            &mut scene_pos,
            &section.tokens,
            &PushOptions {
                layer: InheritanceLayer::Scene,
                source_label: &section.title,
                polarity: TokenPolarity::Positive,
                suppressed_ids,
                shared_key: None,
                section_id: Some(&section.id),
                strip_redacted,
            },
        );
    }
    push_tokens(
        &mut scene_neg,
        &scene.negative,
        &PushOptions {
            layer: InheritanceLayer::Scene,
            source_label: "scene.negative",
            polarity: TokenPolarity::Negative,
            suppressed_ids,
            shared_key: None,
            section_id: None,
            strip_redacted,
        },
    );
    (scene_pos, scene_neg)
}

#[must_use]
pub fn compile_collection_scene(
    collection: &PromptCollection,
    preset: Option<&PromptBasePreset>,
    scene_id: Option<&str>,
    principal: &Principal,
) -> CompiledScenePrompt {
    let strip_redacted = !principal.is_owner();
    let scene = scene_id
        .and_then(|sid| collection.scenes.iter().find(|s| s.id == sid))
        .or_else(|| collection.active_scene());
    let suppressed_ids: BTreeSet<&str> = scene
        .map(|s| {
            s.r#override
                .suppressed_token_ids
                .iter()
                .map(String::as_str)
                .collect()
        })
        .unwrap_or_default();
    let wardrobe_mode = scene.map_or(WardrobeMode::Inherit, |s| s.r#override.wardrobe_mode);

    let (inherited_pos, inherited_neg) = collect_inherited_layers(
        collection,
        preset,
        wardrobe_mode,
        &suppressed_ids,
        strip_redacted,
    );
    let (scene_pos, scene_neg) = scene.map_or_else(
        || (Vec::new(), Vec::new()),
        |sc| collect_scene_layer(sc, wardrobe_mode, &suppressed_ids, strip_redacted),
    );

    let suppressed_count = inherited_pos.iter().filter(|e| e.suppressed).count()
        + inherited_neg.iter().filter(|e| e.suppressed).count();

    let mut positive_tokens = inherited_pos;
    positive_tokens.extend(scene_pos);
    let mut negative_tokens = inherited_neg;
    negative_tokens.extend(scene_neg);

    let positive = join_tokens(&positive_tokens, false);
    let negative = join_tokens(&negative_tokens, false);
    let display_positive = join_tokens(&positive_tokens, true);
    let display_negative = join_tokens(&negative_tokens, true);

    CompiledScenePrompt {
        positive,
        negative,
        display_positive,
        display_negative,
        positive_tokens,
        negative_tokens,
        suppressed_count,
    }
}

fn strip_redacted_tokens(tokens: &mut Vec<TagToken>, removed: &mut BTreeSet<String>) {
    tokens.retain(|tok| {
        if tok.is_redacted() {
            removed.insert(tok.id.clone());
            false
        } else {
            true
        }
    });
}

#[must_use]
pub fn redact_collection_for_agent(collection: &PromptCollection) -> PromptCollection {
    let mut out = collection.clone();
    let mut removed_ids = BTreeSet::new();

    strip_redacted_tokens(&mut out.shared.triggers, &mut removed_ids);
    strip_redacted_tokens(&mut out.shared.style, &mut removed_ids);
    strip_redacted_tokens(&mut out.shared.character, &mut removed_ids);
    strip_redacted_tokens(&mut out.shared.wardrobe, &mut removed_ids);
    strip_redacted_tokens(&mut out.shared.negative, &mut removed_ids);

    for scene in &mut out.scenes {
        for section in &mut scene.sections {
            strip_redacted_tokens(&mut section.tokens, &mut removed_ids);
        }
        strip_redacted_tokens(&mut scene.r#override.wardrobe_tokens, &mut removed_ids);
        strip_redacted_tokens(&mut scene.negative, &mut removed_ids);
        scene
            .r#override
            .suppressed_token_ids
            .retain(|id| !removed_ids.contains(id));
    }

    out
}

#[must_use]
pub fn redact_preset_for_agent(preset: &PromptBasePreset) -> PromptBasePreset {
    let mut out = preset.clone();
    out.style_tokens.retain(|tok| !tok.is_redacted());
    out.negative_tokens.retain(|tok| !tok.is_redacted());
    out
}
