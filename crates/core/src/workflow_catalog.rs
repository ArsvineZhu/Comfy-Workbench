use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use serde_json::Value;
use workbench_contracts::{ApiError, ErrorCode, Principal, WorkflowSummary};
use workbench_platform::files::validate_safe_slug;
use workbench_workflows::{
    WorkflowSchema, build_workflow_schema_with_profiles, sanitize_workflow, summarize_workflow,
};

use crate::AppServices;
use crate::job_access::require_meta_read;

impl AppServices {
    /// Discovers canonical workflow JSON files under `<repo_root>/workflows` without
    /// ever exposing host filesystem paths to callers.
    pub fn discover_workflow_files(&self) -> BTreeMap<String, PathBuf> {
        let mut found = BTreeMap::new();
        let Some(repo_root) = self.repo_root.as_ref() else {
            return found;
        };
        for rel in &self.manifest.sync.workflows {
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

    pub fn load_workflow_json(&self, name: &str) -> Result<(String, Value), ApiError> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err(ApiError::new(
                ErrorCode::BadRequest,
                "workflow name must not be empty",
            ));
        }
        let stem = trimmed.strip_suffix(".json").unwrap_or(trimmed);
        let _ = validate_safe_slug(stem).map_err(|err| err.to_api_error())?;
        let canonical = if std::path::Path::new(trimmed)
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
            .ok_or_else(|| ApiError::new(ErrorCode::NotFound, format!("workflow '{trimmed}'")))?;
        let raw = fs::read_to_string(path).map_err(|err| {
            ApiError::new(
                ErrorCode::InternalError,
                format!("failed to read workflow '{canonical}': {err}"),
            )
        })?;
        let parsed: Value = serde_json::from_str(&raw).map_err(|err| {
            ApiError::new(
                ErrorCode::InternalError,
                format!("invalid workflow JSON '{canonical}': {err}"),
            )
        })?;
        Ok((canonical, parsed))
    }

    /// Single-pass workflow discovery & summarization shared across HTTP and MCP
    /// (fixes O(N^2) directory rescans in MCP `workflows_list`).
    pub fn list_workflow_summaries(
        &self,
        principal: &Principal,
    ) -> Result<Vec<WorkflowSummary>, ApiError> {
        require_meta_read(principal)?;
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

    /// Builds a workflow schema with consistent `sanitize_workflow` redaction for non-Owner
    /// principals across both HTTP and MCP.
    pub async fn workflow_schema(
        &self,
        principal: &Principal,
        name: &str,
        instance_url: Option<&str>,
        include_live_info: bool,
    ) -> Result<WorkflowSchema, ApiError> {
        require_meta_read(principal)?;
        let (canonical, raw_wf) = self.load_workflow_json(name)?;
        let workflow = if principal.is_owner() {
            raw_wf
        } else {
            sanitize_workflow(&raw_wf, true)
        };
        let empty_state = BTreeMap::new();
        if !include_live_info {
            return build_workflow_schema_with_profiles(
                &canonical,
                &workflow,
                &empty_state,
                None,
                None,
                None,
            )
            .map_err(|e| e.to_api_error());
        }
        let profiles = self.discover_calibration_profiles();
        let target = self
            .resolve_agent_scoped_target(principal, instance_url)
            .await?;
        let object_info = self
            .generation
            .comfy_client()
            .object_info_with_timeout(&target.url, Duration::from_secs(2))
            .await
            .ok();
        build_workflow_schema_with_profiles(
            &canonical,
            &workflow,
            &empty_state,
            None,
            object_info.as_ref(),
            Some(&profiles),
        )
        .map_err(|e| e.to_api_error())
    }
}
