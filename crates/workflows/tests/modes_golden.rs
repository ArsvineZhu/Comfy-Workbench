use std::fs;
use std::path::PathBuf;

use serde_json::{Map, Value, json};
use workbench_workflows::{
    WorkflowError, compute_modes, evaluate_workflow_modes, evaluate_workflow_modes_with_targets,
};

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
}

#[test]
fn workflow_modes_spec_matches_prompt_ide_copy_verbatim() -> Result<(), Box<dyn std::error::Error>>
{
    let root = repo_root();
    let rust_spec = fs::read_to_string(root.join("crates/workflows/spec/workflow_modes.json"))?;
    let py_spec = fs::read_to_string(
        root.join("custom_nodes/ComfyUI-Prompt-IDE/prompt_ide/workflow_modes.json"),
    )?;
    assert_eq!(rust_spec, py_spec);
    Ok(())
}

#[test]
fn shared_golden_corpus_matches_expected_pruned_graphs() -> Result<(), Box<dyn std::error::Error>> {
    let golden_path = repo_root().join("tests/fixtures/workflow_modes_golden.json");
    let raw: Value = serde_json::from_str(&fs::read_to_string(golden_path)?)?;
    let cases = raw
        .get("cases")
        .and_then(Value::as_array)
        .ok_or("golden fixture missing cases array")?;
    assert!(!cases.is_empty());

    for case in cases {
        let name = case
            .get("name")
            .and_then(Value::as_str)
            .ok_or("case missing name")?;
        let prompt = case
            .get("prompt")
            .and_then(Value::as_object)
            .ok_or("case missing prompt")?
            .clone();
        let expected = case
            .get("expected")
            .and_then(Value::as_object)
            .ok_or("case missing expected")?
            .clone();

        let actual = evaluate_workflow_modes(prompt, None)?;
        assert_eq!(actual, expected, "golden parity mismatch for case '{name}'");
    }
    Ok(())
}

#[test]
fn mode_validation_and_missing_branch_errors_are_typed() -> Result<(), Box<dyn std::error::Error>> {
    let bad_ratio = json!({
        "source": "scene",
        "pose_source": "estimated",
        "controlnet_enabled": true,
        "ipadapter_enabled": true,
        "mask_erase_enabled": true,
        "wash_enabled": true,
        "upscale_enabled": true,
        "face_enabled": true,
        "img2img_denoise": 0.75,
        "controlnet_strength": 0.8,
        "ipadapter_strength": 0.4,
        "lower_erase_ratio": 1.25
    });
    let bad_map = bad_ratio.as_object().ok_or("expected object")?;
    let err = compute_modes(bad_map).err().ok_or("expected error")?;
    assert!(matches!(
        err,
        WorkflowError::ModeError { ref field, .. } if field == "lower_erase_ratio"
    ));

    let missing_branch: Map<String, Value> = serde_json::from_value(json!({
        "m": {
            "class_type": "PromptIDEWorkflowModes",
            "inputs": {
                "source": "scene",
                "pose_source": "estimated",
                "controlnet_enabled": false,
                "ipadapter_enabled": false,
                "mask_erase_enabled": false,
                "wash_enabled": false,
                "upscale_enabled": false,
                "face_enabled": false,
                "img2img_denoise": 0.7,
                "controlnet_strength": 0.8,
                "ipadapter_strength": 0.4,
                "lower_erase_ratio": 0.0
            }
        },
        "sw": {
            "class_type": "ComfySwitchNode",
            "inputs": {
                "switch": ["m", 0],
                "on_false": ["empty", 0]
            }
        },
        "empty": { "class_type": "EmptyLatentImage", "inputs": {} },
        "out": { "class_type": "PreviewImage", "inputs": { "images": ["sw", 0] } }
    }))?;
    let err = evaluate_workflow_modes(missing_branch, None)
        .err()
        .ok_or("expected missing branch error")?;
    assert!(matches!(
        err,
        WorkflowError::ModeError { ref code, ref field, .. }
            if code == "WORKFLOW_MODE_INPUT_MISSING" && field == "sw.on_true"
    ));
    Ok(())
}

#[test]
fn partial_execution_targets_preserve_unknown_nodes() -> Result<(), Box<dyn std::error::Error>> {
    let prompt: Map<String, Value> = serde_json::from_value(json!({
        "m": {
            "class_type": "PromptIDEWorkflowModes",
            "inputs": {
                "source": "empty",
                "pose_source": "drawn",
                "controlnet_enabled": false,
                "ipadapter_enabled": false,
                "mask_erase_enabled": false,
                "wash_enabled": false,
                "upscale_enabled": false,
                "face_enabled": false,
                "img2img_denoise": 0.7,
                "controlnet_strength": 0.0,
                "ipadapter_strength": 0.0,
                "lower_erase_ratio": 0.0
            }
        },
        "pose": { "class_type": "LoadImage", "inputs": { "image": "pose.png" } },
        "unknown": { "class_type": "ThirdPartyCustomNode", "inputs": { "image": ["pose", 0] } },
        "empty": { "class_type": "EmptyLatentImage", "inputs": {} },
        "out": { "class_type": "PreviewImage", "inputs": { "images": ["empty", 0] } }
    }))?;
    let object_info = json!({
        "PromptIDEWorkflowModes": { "output_node": false },
        "LoadImage": { "output_node": false },
        "EmptyLatentImage": { "output_node": false },
        "PreviewImage": { "output_node": true }
    });
    let targets = vec!["out".to_owned()];
    let pruned = evaluate_workflow_modes_with_targets(prompt, Some(&object_info), Some(&targets))?;
    assert!(pruned.contains_key("unknown"));
    assert!(pruned.contains_key("pose"));
    assert!(pruned.contains_key("out"));
    assert!(!pruned.contains_key("m"));
    Ok(())
}
