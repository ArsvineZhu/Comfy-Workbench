use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

use serde_json::{Value, json};
use workbench_workflows::{
    CompileOptions, RunParamsSnapshotInput, apply_batch_size_override, build_run_params_snapshot,
    compile_workflow, find_primary_batch_key,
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
fn batch_size_2_override_and_full_run_params_snapshot_on_real_workflows()
-> Result<(), Box<dyn std::error::Error>> {
    for wf_name in ["CunnyLite-EX-V1.json", "NoobAI-VPred-V1.json"] {
        let wf = load_repo_workflow(wf_name)?;
        let primary_batch_key = find_primary_batch_key(&wf, None)
            .ok_or_else(|| format!("expected batch_size control on {wf_name}"))?;
        assert!(
            primary_batch_key.ends_with("batch_size"),
            "unexpected batch key on {wf_name}: {primary_batch_key}"
        );

        let mut overrides = BTreeMap::new();
        overrides.insert("98:source".to_owned(), json!("empty"));
        overrides.insert("98:controlnet_enabled".to_owned(), json!(false));
        overrides.insert("98:ipadapter_enabled".to_owned(), json!(false));
        overrides.insert("98:wash_enabled".to_owned(), json!(false));
        overrides.insert("98:upscale_enabled".to_owned(), json!(false));
        overrides.insert("98:face_enabled".to_owned(), json!(false));

        let eff_batch = apply_batch_size_override(&wf, &mut overrides, Some(2), None);
        assert_eq!(eff_batch, 2);
        assert_eq!(overrides.get(&primary_batch_key), Some(&json!(2)));

        let compiled = compile_workflow(
            &wf,
            &CompileOptions {
                positive: "1girl, test batch".to_owned(),
                negative: "lowres".to_owned(),
                overrides: overrides.clone(),
                random_seed: true,
                random_seed_value: Some(123_456),
                normalize: true,
            },
            None,
        )?;

        let latent_node = compiled
            .prompt
            .values()
            .find(|node| node.get("class_type").and_then(Value::as_str) == Some("EmptyLatentImage"))
            .ok_or_else(|| format!("missing EmptyLatentImage in compiled {wf_name}"))?;
        assert_eq!(latent_node["inputs"]["batch_size"], json!(2));

        let snapshot = build_run_params_snapshot(&RunParamsSnapshotInput {
            workflow_name: wf_name,
            workflow: &wf,
            overrides: &overrides,
            compiled: &compiled.prompt,
            seed_used: compiled.seed_used,
            random_seed: false,
            batch_size: eff_batch,
            prompt_id: "prompt-batch-2",
            collection_id: Some("col-1"),
            collection_title: Some("Demo Collection"),
            scene_id: Some("sc-1"),
            scene_title: Some("Scene 1"),
            input_assets: &BTreeMap::new(),
            object_info: None,
        })?;

        assert_eq!(snapshot["workflowName"], json!(wf_name));
        assert_eq!(snapshot["promptId"], json!("prompt-batch-2"));
        assert_eq!(snapshot["batchSize"], json!(2));
        assert_eq!(snapshot["collectionTitle"], json!("Demo Collection"));
        assert_eq!(snapshot["sceneTitle"], json!("Scene 1"));
        assert_eq!(snapshot["seedUsed"], json!(123_456));
        assert!(snapshot["summary"]["checkpoint"].as_str().is_some());
        assert!(snapshot["summary"]["width"].as_i64().is_some());
        assert!(snapshot["summary"]["height"].as_i64().is_some());
        assert!(snapshot["summary"]["steps"].as_i64().is_some());
        assert!(snapshot["summary"]["cfg"].as_f64().is_some());
        assert!(snapshot["summary"]["sampler"].as_str().is_some());
        assert!(snapshot["summary"]["scheduler"].as_str().is_some());
        assert!(
            snapshot["controls"]
                .as_array()
                .is_some_and(|arr| !arr.is_empty())
        );
    }
    Ok(())
}
