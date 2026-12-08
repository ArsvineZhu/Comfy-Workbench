use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::error::WorkflowError;
use crate::spec::{ModeInputKind, ModeOutputExpr, WorkflowModesSpec, workflow_modes_spec};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::struct_excessive_bools)]
pub struct ModeValues {
    pub use_scene: bool,
    pub use_estimated_pose: bool,
    pub use_controlnet: bool,
    pub use_ipadapter: bool,
    pub use_lower_erase: bool,
    pub use_mask_erase: bool,
    pub use_wash: bool,
    pub use_upscale: bool,
    pub use_face: bool,
    pub main_denoise: f64,
}

impl ModeValues {
    #[must_use]
    pub fn outputs(&self) -> Vec<Value> {
        vec![
            Value::Bool(self.use_scene),
            Value::Bool(self.use_estimated_pose),
            Value::Bool(self.use_controlnet),
            Value::Bool(self.use_ipadapter),
            Value::Bool(self.use_lower_erase),
            Value::Bool(self.use_mask_erase),
            Value::Bool(self.use_wash),
            Value::Bool(self.use_upscale),
            Value::Bool(self.use_face),
            Value::from(self.main_denoise),
        ]
    }
}

#[derive(Debug, Clone)]
enum ParsedInput {
    Str(String),
    Bool(bool),
    Float(f64),
}

fn parse_finite_number(value: Option<&Value>, field: &str) -> Result<f64, WorkflowError> {
    let Some(val) = value else {
        return Err(WorkflowError::mode_invalid(
            field,
            "must be a finite number",
        ));
    };
    if val.is_boolean() {
        return Err(WorkflowError::mode_invalid(
            field,
            "must be a finite number",
        ));
    }
    let Some(num) = val.as_f64() else {
        return Err(WorkflowError::mode_invalid(
            field,
            "must be a finite number",
        ));
    };
    if !num.is_finite() {
        return Err(WorkflowError::mode_invalid(
            field,
            "must be a finite number",
        ));
    }
    Ok(num)
}

fn validate_inputs(
    inputs: &Map<String, Value>,
    spec: &WorkflowModesSpec,
) -> Result<BTreeMap<String, ParsedInput>, WorkflowError> {
    let mut parsed = BTreeMap::new();
    for item in &spec.inputs {
        let raw = inputs.get(&item.name);
        let value = match item.kind {
            ModeInputKind::Enum => {
                let Some(text) = raw.and_then(Value::as_str) else {
                    return Err(WorkflowError::mode_invalid(
                        &item.name,
                        format!("must be one of: {}", item.allowed.join(", ")),
                    ));
                };
                if !item.allowed.iter().any(|allowed| allowed == text) {
                    return Err(WorkflowError::mode_invalid(
                        &item.name,
                        format!("must be one of: {}", item.allowed.join(", ")),
                    ));
                }
                ParsedInput::Str(text.to_owned())
            }
            ModeInputKind::Bool => {
                let Some(flag) = raw.and_then(Value::as_bool) else {
                    return Err(WorkflowError::mode_invalid(&item.name, "must be a boolean"));
                };
                ParsedInput::Bool(flag)
            }
            ModeInputKind::Ratio => {
                let num = parse_finite_number(raw, &item.name)?;
                if !(0.0..=1.0).contains(&num) {
                    return Err(WorkflowError::mode_invalid(
                        &item.name,
                        "must be between 0.0 and 1.0",
                    ));
                }
                ParsedInput::Float(num)
            }
            ModeInputKind::Number => ParsedInput::Float(parse_finite_number(raw, &item.name)?),
        };
        parsed.insert(item.name.clone(), value);
    }
    Ok(parsed)
}

fn eval_outputs(
    parsed: &BTreeMap<String, ParsedInput>,
    spec: &WorkflowModesSpec,
) -> Result<BTreeMap<String, Value>, WorkflowError> {
    let mut by_name: BTreeMap<String, Value> = BTreeMap::new();
    for out in &spec.outputs {
        let evaluated = match &out.expr {
            ModeOutputExpr::Eq { input, value } => match parsed.get(input) {
                Some(ParsedInput::Str(actual)) => Value::Bool(actual == value),
                _ => return Err(WorkflowError::mode_invalid(input, "missing enum input")),
            },
            ModeOutputExpr::AndNonzero { flag, number } => {
                let flag_val = match parsed.get(flag) {
                    Some(ParsedInput::Bool(b)) => *b,
                    _ => return Err(WorkflowError::mode_invalid(flag, "missing bool input")),
                };
                let num_val = match parsed.get(number) {
                    Some(ParsedInput::Float(n)) => *n,
                    _ => return Err(WorkflowError::mode_invalid(number, "missing number input")),
                };
                Value::Bool(flag_val && num_val != 0.0)
            }
            ModeOutputExpr::Gt { input, value } => match parsed.get(input) {
                Some(ParsedInput::Float(n)) => Value::Bool(*n > *value),
                _ => return Err(WorkflowError::mode_invalid(input, "missing number input")),
            },
            ModeOutputExpr::Input { input } => match parsed.get(input) {
                Some(ParsedInput::Bool(b)) => Value::Bool(*b),
                Some(ParsedInput::Float(n)) => Value::from(*n),
                Some(ParsedInput::Str(s)) => Value::String(s.clone()),
                None => return Err(WorkflowError::mode_invalid(input, "missing input")),
            },
            ModeOutputExpr::IfOutputElse {
                condition,
                then_input,
                else_value,
            } => {
                let cond = by_name
                    .get(condition)
                    .and_then(Value::as_bool)
                    .ok_or_else(|| {
                        WorkflowError::mode_invalid(condition, "missing boolean output condition")
                    })?;
                if cond {
                    match parsed.get(then_input) {
                        Some(ParsedInput::Float(n)) => Value::from(*n),
                        _ => {
                            return Err(WorkflowError::mode_invalid(
                                then_input,
                                "missing float input",
                            ));
                        }
                    }
                } else {
                    Value::from(*else_value)
                }
            }
        };
        by_name.insert(out.name.clone(), evaluated);
    }
    Ok(by_name)
}

pub fn compute_modes(inputs: &Map<String, Value>) -> Result<ModeValues, WorkflowError> {
    let spec = workflow_modes_spec()?;
    let parsed = validate_inputs(inputs, spec)?;
    let outputs = eval_outputs(&parsed, spec)?;

    let get_bool = |name: &str| -> Result<bool, WorkflowError> {
        outputs
            .get(name)
            .and_then(Value::as_bool)
            .ok_or_else(|| WorkflowError::mode_invalid(name, "expected bool output"))
    };
    let get_f64 = |name: &str| -> Result<f64, WorkflowError> {
        outputs
            .get(name)
            .and_then(Value::as_f64)
            .ok_or_else(|| WorkflowError::mode_invalid(name, "expected float output"))
    };

    Ok(ModeValues {
        use_scene: get_bool("use_scene")?,
        use_estimated_pose: get_bool("use_estimated_pose")?,
        use_controlnet: get_bool("use_controlnet")?,
        use_ipadapter: get_bool("use_ipadapter")?,
        use_lower_erase: get_bool("use_lower_erase")?,
        use_mask_erase: get_bool("use_mask_erase")?,
        use_wash: get_bool("use_wash")?,
        use_upscale: get_bool("use_upscale")?,
        use_face: get_bool("use_face")?,
        main_denoise: get_f64("main_denoise")?,
    })
}
