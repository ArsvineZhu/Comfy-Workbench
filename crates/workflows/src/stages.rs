use serde_json::Value;
use workbench_contracts::OutputStageInfo;

#[must_use]
pub fn output_stage(workflow: Option<&Value>, node_id: &str, image_type: &str) -> String {
    let stage = workflow
        .and_then(|wf| wf.get("extra"))
        .and_then(|extra| extra.get("prompt_ide"))
        .and_then(|ide| ide.get("outputStages"))
        .and_then(|stages| stages.get(node_id))
        .and_then(Value::as_str);

    match (stage, image_type) {
        (Some(s @ ("pose" | "wash" | "refined")), "temp")
        | (Some(s @ ("base" | "final")), "output") => s.to_owned(),
        (_, "output") => "saved".to_owned(),
        _ => "preview".to_owned(),
    }
}

#[must_use]
pub fn list_output_stages(workflow: &Value) -> Vec<OutputStageInfo> {
    let Some(stages) = workflow
        .get("extra")
        .and_then(|extra| extra.get("prompt_ide"))
        .and_then(|ide| ide.get("outputStages"))
        .and_then(Value::as_object)
    else {
        return Vec::new();
    };
    let mut items: Vec<OutputStageInfo> = stages
        .iter()
        .filter_map(|(node_id, val)| {
            val.as_str().map(|stage| OutputStageInfo {
                node_id: node_id.clone(),
                stage: stage.to_owned(),
            })
        })
        .collect();
    items.sort_by(|a, b| a.node_id.cmp(&b.node_id));
    items
}
