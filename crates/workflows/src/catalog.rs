use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;
use workbench_auth::AuthService;
use workbench_contracts::{Principal, WorkflowSummary};
use workbench_platform::files::validate_safe_slug;

use crate::error::WorkflowError;
use crate::sanitizer::sanitize_workflow;
use crate::schema::{WorkflowSchema, build_workflow_schema_with_profiles, summarize_workflow};

#[derive(Debug, Clone)]
pub struct WorkflowCatalog {
    data_dir: PathBuf,
    repo_root: Option<PathBuf>,
    manifest_workflows: Vec<String>,
}

impl WorkflowCatalog {
    #[must_use]
    pub fn new(
        data_dir: impl Into<PathBuf>,
        repo_root: Option<PathBuf>,
        manifest_workflows: Vec<String>,
    ) -> Self {
        Self {
            data_dir: data_dir.into(),
            repo_root,
            manifest_workflows,
        }
    }

    #[must_use]
    pub fn workflows_dir(&self) -> Option<PathBuf> {
        let dir = self.repo_root.as_ref()?.join("workflows");
        dir.is_dir().then_some(dir)
    }

    /// Discovers canonical workflow JSON files under `<repo_root>/workflows` without
    /// ever exposing host filesystem paths to callers.
    #[must_use]
    pub fn discover_workflow_files(&self) -> BTreeMap<String, PathBuf> {
        let mut found = BTreeMap::new();
        let Some(repo_root) = self.repo_root.as_ref() else {
            return found;
        };
        for rel in &self.manifest_workflows {
            let path = repo_root.join(rel);
            if path.is_file()
                && let Some(name) = path.file_name().and_then(|s| s.to_str())
            {
                found.insert(name.to_owned(), path);
            }
        }
        if let Some(dir) = self.workflows_dir()
            && let Ok(entries) = fs::read_dir(dir)
        {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_file()
                    && path.extension().is_some_and(|e| e == "json")
                    && let Some(name) = path.file_name().and_then(|s| s.to_str())
                {
                    found.entry(name.to_owned()).or_insert(path);
                }
            }
        }
        found
    }

    pub fn load_workflow_json(&self, name: &str) -> Result<(String, Value), WorkflowError> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err(WorkflowError::Validation(
                "workflow name must not be empty".to_owned(),
            ));
        }
        let stem = trimmed.strip_suffix(".json").unwrap_or(trimmed);
        let _ = validate_safe_slug(stem)
            .map_err(|err| WorkflowError::Validation(format!("invalid workflow name: {err}")))?;
        let canonical = if Path::new(trimmed)
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("json"))
        {
            trimmed.to_owned()
        } else {
            format!("{trimmed}.json")
        };
        let files = self.discover_workflow_files();
        let path = files
            .get(&canonical)
            .or_else(|| files.get(trimmed))
            .ok_or_else(|| WorkflowError::NotFound(format!("workflow '{trimmed}'")))?;
        let raw = fs::read_to_string(path)?;
        let parsed: Value = serde_json::from_str(&raw)?;
        Ok((canonical, parsed))
    }

    /// Single-pass workflow discovery & summarization shared across HTTP and MCP.
    pub fn list_summaries(
        &self,
        principal: &Principal,
    ) -> Result<Vec<WorkflowSummary>, WorkflowError> {
        AuthService::require_meta_read(principal)?;
        let files = self.discover_workflow_files();
        let mut out = Vec::with_capacity(files.len());
        for (name, path) in files {
            let Ok(raw) = fs::read_to_string(&path) else {
                continue;
            };
            let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            if let Ok(summary) = summarize_workflow(&name, &parsed, None) {
                out.push(summary);
            }
        }
        Ok(out)
    }

    #[must_use]
    pub fn calibration_export_dirs(&self) -> Vec<PathBuf> {
        let mut dirs = vec![self.data_dir.join("color_profiles")];
        if let Some(root) = self.repo_root.as_ref() {
            let prompt_ide_dir = root
                .join("custom_nodes")
                .join("ComfyUI-Prompt-IDE")
                .join("prompt_ide");
            if prompt_ide_dir.is_dir() {
                dirs.push(prompt_ide_dir.join("color_profiles"));
            }
        }
        dirs
    }

    #[must_use]
    pub fn discover_calibration_profiles(&self) -> Vec<String> {
        let mut names = BTreeSet::new();
        for dir in self.calibration_export_dirs() {
            if let Ok(entries) = fs::read_dir(dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path.is_file()
                        && path.extension().is_some_and(|e| e == "json")
                        && let Some(stem) = path.file_stem().and_then(|s| s.to_str())
                    {
                        let trimmed = stem.trim();
                        if !trimmed.is_empty() {
                            names.insert(trimmed.to_owned());
                        }
                    }
                }
            }
        }
        names.into_iter().collect()
    }

    /// Build a workflow schema with consistent `sanitize_workflow` redaction for non-Owner principals.
    pub fn build_schema(
        &self,
        principal: &Principal,
        name: &str,
        object_info: Option<&Value>,
        include_profiles: bool,
    ) -> Result<WorkflowSchema, WorkflowError> {
        AuthService::require_meta_read(principal)?;
        let (canonical, raw_wf) = self.load_workflow_json(name)?;
        let workflow = if principal.is_owner() {
            raw_wf
        } else {
            sanitize_workflow(&raw_wf, true)
        };
        let empty_state = BTreeMap::new();
        let profiles = if include_profiles {
            Some(self.discover_calibration_profiles())
        } else {
            None
        };
        build_workflow_schema_with_profiles(
            &canonical,
            &workflow,
            &empty_state,
            None,
            object_info,
            profiles.as_deref(),
        )
    }
}
