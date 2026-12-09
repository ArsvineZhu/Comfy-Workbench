use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

use serde_json::{Value, json};
use workbench_workflows::{
    CompileOptions, RunParamsSnapshotInput, build_run_params_snapshot, build_workflow_schema,
    compile_workflow, extract_controls, list_output_stages, output_stage, sanitize_png_bytes,
    sanitize_prompt_json, sanitize_workflow, summarize_workflow,
};

fn load_repo_workflow(filename: &str) -> Result<Value, Box<dyn std::error::Error>> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("workflows")
        .join(filename);
    Ok(serde_json::from_str(&fs::read_to_string(path)?)?)
}

#[test]
fn compile_cunnylite_ex_v1_end_to_end() -> Result<(), Box<dyn std::error::Error>> {
    let wf = load_repo_workflow("CunnyLite-EX-V1.json")?;
    let mut overrides = BTreeMap::new();
    overrides.insert("width".to_owned(), json!(896));
    overrides.insert("height".to_owned(), json!(1152));
    overrides.insert("98:source".to_owned(), json!("empty"));
    overrides.insert("98:controlnet_enabled".to_owned(), json!(false));
    overrides.insert("98:ipadapter_enabled".to_owned(), json!(false));
    overrides.insert("98:wash_enabled".to_owned(), json!(false));
    overrides.insert("98:upscale_enabled".to_owned(), json!(false));
    overrides.insert("98:face_enabled".to_owned(), json!(false));

    let opts = CompileOptions {
        positive: "1girl, sunlit garden, masterpiece".to_owned(),
        negative: "lowres, bad anatomy".to_owned(),
        overrides: overrides.clone(),
        random_seed: true,
        random_seed_value: Some(424_242),
        normalize: true,
    };

    let compiled = compile_workflow(&wf, &opts, None)?;
    assert_eq!(compiled.seed_used, Some(424_242));
    assert!(!compiled.prompt.contains_key("98"));
    assert_eq!(
        compiled.prompt["97"]["inputs"]["positive"],
        json!("1girl, sunlit garden, masterpiece")
    );
    assert_eq!(
        compiled.prompt["97"]["inputs"]["negative"],
        json!("lowres, bad anatomy")
    );
    assert_eq!(compiled.prompt["1"]["inputs"]["value"], json!(896));
    assert_eq!(compiled.prompt["2"]["inputs"]["value"], json!(1152));
    assert_eq!(compiled.prompt["115:37"]["inputs"]["seed"], json!(424_242));
    assert_eq!(compiled.prompt["115:37"]["inputs"]["denoise"], json!(1.0));
    // Disabled postprocess & scene paths should be pruned
    assert!(!compiled.prompt.contains_key("116:51"));
    assert!(!compiled.prompt.contains_key("117:45"));
    assert!(!compiled.prompt.contains_key("118:48"));

    let empty_assets = BTreeMap::new();
    let snapshot = build_run_params_snapshot(&RunParamsSnapshotInput {
        workflow_name: "CunnyLite-EX-V1.json",
        workflow: &wf,
        overrides: &overrides,
        compiled: &compiled.prompt,
        seed_used: compiled.seed_used,
        random_seed: true,
        batch_size: 1,
        prompt_id: "sub-test",
        collection_id: None,
        collection_title: None,
        scene_id: None,
        scene_title: None,
        input_assets: &empty_assets,
        object_info: None,
    })?;
    assert_eq!(snapshot["summary"]["width"], json!(896));
    assert_eq!(snapshot["seedUsed"], json!(424_242));
    assert_eq!(snapshot["overrides"]["width"], json!(896));
    Ok(())
}

#[test]
fn compile_noobai_vpred_v1_end_to_end() -> Result<(), Box<dyn std::error::Error>> {
    let wf = load_repo_workflow("NoobAI-VPred-V1.json")?;
    let mut overrides = BTreeMap::new();
    overrides.insert("98:source".to_owned(), json!("scene"));
    overrides.insert("98:img2img_denoise".to_owned(), json!(0.68));
    overrides.insert("98:controlnet_enabled".to_owned(), json!(false));
    overrides.insert("98:ipadapter_enabled".to_owned(), json!(false));
    overrides.insert("98:upscale_enabled".to_owned(), json!(true));
    overrides.insert("98:face_enabled".to_owned(), json!(false));

    let opts = CompileOptions {
        positive: "1girl, starry sky".to_owned(),
        negative: "worst quality".to_owned(),
        overrides,
        random_seed: true,
        random_seed_value: Some(987_654),
        normalize: true,
    };

    let compiled = compile_workflow(&wf, &opts, None)?;
    assert_eq!(compiled.seed_used, Some(987_654));
    assert!(!compiled.prompt.contains_key("98"));
    assert_eq!(compiled.prompt["115:37"]["inputs"]["seed"], json!(987_654));
    assert_eq!(compiled.prompt["115:37"]["inputs"]["denoise"], json!(0.68));
    assert!(compiled.prompt.contains_key("8"));

    let schema = build_workflow_schema("NoobAI-VPred-V1.json", &wf, &BTreeMap::new(), None, None)?;
    assert!(schema.is_vpred);
    assert!(schema.has_prompt_node);
    assert!(schema.has_modes_node);
    assert!(!schema.controls.is_empty());

    let controls = extract_controls(&wf, None);
    assert_eq!(controls.len(), schema.controls.len());
    assert!(
        controls
            .iter()
            .any(|c| c.binding_key.as_deref() == Some("checkpoint"))
    );
    assert!(controls.iter().any(|c| c.group == "postprocess"));
    assert!(controls.iter().any(|c| c.group == "models"));
    assert!(controls.iter().any(|c| c.group == "references"));
    assert!(controls.iter().any(|c| c.group == "sampling"));

    let summary = summarize_workflow("NoobAI-VPred-V1.json", &wf, None)?;
    assert_eq!(summary.title, "NoobAI-VPred-V1");
    assert_eq!(summary.output_stages, list_output_stages(&wf));
    assert_eq!(output_stage(Some(&wf), "77", "output"), "final");
    assert_eq!(output_stage(Some(&wf), "24", "temp"), "pose");
    assert_eq!(output_stage(Some(&wf), "999", "output"), "saved");
    assert_eq!(output_stage(Some(&wf), "999", "temp"), "preview");
    Ok(())
}

#[test]
fn sanitize_workflow_and_prompt_scrub_private_fields() -> Result<(), Box<dyn std::error::Error>> {
    let mut wf = load_repo_workflow("CunnyLite-EX-V1.json")?;
    if let Some(nodes) = wf.get_mut("nodes").and_then(Value::as_array_mut) {
        for node in nodes {
            if node.get("type").and_then(Value::as_str) == Some("PromptIDE") {
                node["widgets_values"] = json!(["secret prompt", "secret neg"]);
            }
            if node.get("id") == Some(&json!(8)) {
                node["widgets_values"] = json!(["private/user_photo.png", "image"]);
                node["properties"]["image"] = json!("private/user_photo.png");
            }
        }
    }
    wf["extra"]["prompt_ide"]["run"] = json!({"submissionId": "abc"});

    let cleaned = sanitize_workflow(&wf, true);
    let nodes = cleaned["nodes"].as_array().ok_or("nodes array")?;
    let prompt_node = nodes
        .iter()
        .find(|n| n["type"] == json!("PromptIDE"))
        .ok_or("PromptIDE node")?;
    assert_eq!(prompt_node["widgets_values"], json!(["", ""]));
    let load_node = nodes
        .iter()
        .find(|n| n["id"] == json!(8))
        .ok_or("LoadImage 8")?;
    assert_eq!(load_node["widgets_values"][0], json!("example.png"));
    assert!(load_node["properties"].get("image").is_none());
    assert!(cleaned["extra"]["prompt_ide"].get("run").is_none());

    let compiled = compile_workflow(
        &wf,
        &CompileOptions {
            positive: "sensitive positive".to_owned(),
            negative: "sensitive negative".to_owned(),
            normalize: false,
            ..CompileOptions::default()
        },
        None,
    )?;
    let scrubbed_prompt = sanitize_prompt_json(&compiled.prompt, true);
    assert_eq!(scrubbed_prompt["97"]["inputs"]["positive"], json!(""));
    assert_eq!(scrubbed_prompt["97"]["inputs"]["negative"], json!(""));
    assert_eq!(
        scrubbed_prompt["8"]["inputs"]["image"],
        json!("example.png")
    );
    Ok(())
}

fn png_chunk(chunk_type: [u8; 4], data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(12 + data.len());
    let len = u32::try_from(data.len()).unwrap_or(0);
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(&chunk_type);
    out.extend_from_slice(data);
    out.extend_from_slice(&[0_u8; 4]);
    out
}

#[test]
fn sanitize_png_bytes_strips_prompt_and_workflow_chunks() -> Result<(), Box<dyn std::error::Error>>
{
    let mut png = Vec::new();
    png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
    png.extend_from_slice(&png_chunk(*b"IHDR", &[0_u8; 13]));
    png.extend_from_slice(&png_chunk(*b"tEXt", b"prompt\0{\"secret\":true}"));
    png.extend_from_slice(&png_chunk(*b"tEXt", b"workflow\0{\"nodes\":[]}"));
    png.extend_from_slice(&png_chunk(*b"tEXt", b"Software\0Comfy Workbench"));
    png.extend_from_slice(&png_chunk(*b"IEND", &[]));

    let sanitized = sanitize_png_bytes(&png)?;
    let text = String::from_utf8_lossy(&sanitized);
    assert!(!text.contains("secret"));
    assert!(!text.contains("workflow"));
    assert!(text.contains("Software"));
    assert!(text.contains("IEND"));
    Ok(())
}
