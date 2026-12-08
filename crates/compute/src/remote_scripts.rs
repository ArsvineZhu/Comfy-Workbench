use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use serde_json::{Value, json};
use workbench_platform::config::{LocalOverrides, Manifest, ModelProfileSpec, ModelSpec};

use crate::provider::ComputeError;

pub const SETUP_PY: &str = include_str!("../../../python/workbench_worker/colab/remote/setup.py");
pub const NVME_STAGER_PY: &str =
    include_str!("../../../python/workbench_worker/colab/remote/nvme_stager.py");
pub const LINK_AND_START_PY: &str =
    include_str!("../../../python/workbench_worker/colab/remote/link_and_start.py");
pub const FETCH_HF_MODELS_PY: &str =
    include_str!("../../../python/workbench_worker/colab/remote/fetch_hf_models.py");

const STAGE_SOURCES: &[&str] = &["auto", "hf", "drive"];
const BASE_DRIVE_SUBDIRS: &[&str] = &["input", "output", "workflows", "local_custom_nodes"];
const INJECT_MARKER: &str = "# __INJECT_CFG__";
const CLOUDFLARED_URL: &str =
    "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64";

#[derive(Debug, Clone)]
#[allow(clippy::struct_excessive_bools)]
pub struct RemoteDeploySpec {
    pub drive_root: String,
    pub remote_comfy_root: String,
    pub remote_nvme_models: String,
    pub pin_commits: bool,
    pub stage_profile: String,
    pub stage_source: String,
    pub ephemeral_output: bool,
    pub remote_port: u16,
    pub include_stager: bool,
    pub restart_comfyui: bool,
}

/// Injects base64-encoded JSON configuration into a remote Python template at `# __INJECT_CFG__`.
pub fn render_remote_script(template: &str, payload: &Value) -> Result<String, ComputeError> {
    if !template.contains(INJECT_MARKER) {
        return Err(ComputeError::Internal(format!(
            "Remote script template missing marker '{INJECT_MARKER}'"
        )));
    }
    let raw_json = serde_json::to_vec(payload)
        .map_err(|err| ComputeError::Internal(format!("Serialize remote payload: {err}")))?;
    let encoded = BASE64_STD.encode(raw_json);
    Ok(template.replacen(INJECT_MARKER, &format!("_CFG_B64 = \"{encoded}\""), 1))
}

fn merged_profiles(
    manifest: &Manifest,
    overrides: &LocalOverrides,
) -> BTreeMap<String, ModelProfileSpec> {
    let mut profiles = manifest.profiles.clone();
    for (name, spec) in &overrides.profiles {
        profiles.insert(name.clone(), spec.clone());
    }
    profiles
}

pub fn resolve_stage_options(
    manifest: &Manifest,
    overrides: &LocalOverrides,
    profile: Option<&str>,
    source: Option<&str>,
) -> Result<(String, String), ComputeError> {
    let profiles = merged_profiles(manifest, overrides);
    let resolved_profile = profile
        .or(overrides.colab.stage_profile.as_deref())
        .unwrap_or(&manifest.colab_defaults.stage_profile)
        .trim()
        .to_owned();
    if !profiles.contains_key(&resolved_profile) {
        let available = profiles.keys().cloned().collect::<Vec<_>>().join(", ");
        return Err(ComputeError::InvalidInput(format!(
            "Unknown stage profile '{resolved_profile}'. Available profiles: {available}"
        )));
    }

    let resolved_source = source
        .or(overrides.colab.stage_source.as_deref())
        .unwrap_or(&manifest.colab_defaults.stage_source)
        .trim()
        .to_ascii_lowercase();
    if !STAGE_SOURCES.contains(&resolved_source.as_str()) {
        return Err(ComputeError::InvalidInput(format!(
            "stage_source must be one of {}",
            STAGE_SOURCES.join(", ")
        )));
    }
    Ok((resolved_profile, resolved_source))
}

pub fn resolve_model_url(model: &ModelSpec, hf_endpoint: Option<&str>) -> String {
    let raw = model.url.trim();
    if raw.is_empty() {
        return String::new();
    }
    if model.source == "hf"
        && let Some(mirror) = hf_endpoint.map(str::trim).filter(|s| !s.is_empty())
        && let Some(rest) = raw.strip_prefix("https://huggingface.co")
    {
        return format!("{}{}", mirror.trim_end_matches('/'), rest);
    }
    raw.to_owned()
}

pub fn resolve_stage_models(
    manifest: &Manifest,
    overrides: &LocalOverrides,
    profile_name: &str,
) -> Result<Vec<Value>, ComputeError> {
    let profiles = merged_profiles(manifest, overrides);
    let profile = profiles.get(profile_name).ok_or_else(|| {
        ComputeError::InvalidInput(format!("Unknown stage profile '{profile_name}'"))
    })?;
    let group_set: BTreeSet<&str> = profile.groups.iter().map(String::as_str).collect();
    let include_set: BTreeSet<&str> = profile.include.iter().map(String::as_str).collect();
    let exclude_set: BTreeSet<&str> = profile.exclude.iter().map(String::as_str).collect();
    let hf_endpoint = overrides.models.hf_endpoint.as_deref();

    let mut rows: Vec<(u8, u64, String, Value)> = Vec::new();
    for model in &manifest.models {
        if exclude_set.contains(model.id.as_str()) {
            continue;
        }
        if !group_set.contains(model.group.as_str()) && !include_set.contains(model.id.as_str()) {
            continue;
        }
        let sub_dest = model
            .dest
            .trim_matches('/')
            .strip_prefix("models/")
            .unwrap_or(model.dest.trim_matches('/'));
        let rel = if sub_dest.is_empty() {
            model.save_as.clone()
        } else {
            format!("{sub_dest}/{}", model.save_as)
        };
        let tier = if model.group == "core" {
            0
        } else if model.group == "extra_loras" || include_set.contains(model.id.as_str()) {
            1
        } else {
            2
        };
        let url = resolve_model_url(model, hf_endpoint);
        let item = json!({
            "id": model.id,
            "rel": rel,
            "url": url,
            "source": model.source,
            "bytes": model.bytes,
            "sha256": model.sha256,
            "tier": tier,
        });
        rows.push((tier, model.bytes, model.id.clone(), item));
    }

    rows.sort_by(|a, b| (a.0, Reverse(a.1), &a.2).cmp(&(b.0, Reverse(b.1), &b.2)));
    Ok(rows.into_iter().map(|(_, _, _, v)| v).collect())
}

pub fn bundled_node_names(manifest: &Manifest) -> Vec<String> {
    if !manifest.sync.bundled_nodes.is_empty() {
        return manifest.sync.bundled_nodes.keys().cloned().collect();
    }
    if !manifest.local_custom_nodes.bundled.is_empty() {
        return manifest.local_custom_nodes.bundled.clone();
    }
    vec!["ComfyUI-Prompt-IDE".to_owned()]
}

pub fn build_setup_script(
    manifest: &Manifest,
    overrides: &LocalOverrides,
    spec: &RemoteDeploySpec,
) -> Result<String, ComputeError> {
    let (profile, source) = resolve_stage_options(
        manifest,
        overrides,
        Some(&spec.stage_profile),
        Some(&spec.stage_source),
    )?;
    let stage_models = if spec.include_stager {
        resolve_stage_models(manifest, overrides, &profile)?
    } else {
        Vec::new()
    };
    let custom_nodes: Vec<Value> = manifest
        .custom_nodes
        .iter()
        .map(|node| {
            json!({
                "name": node.name,
                "repo": node.repo,
                "commit": node.commit,
                "recursive": node.recursive,
            })
        })
        .collect();
    let payload = json!({
        "drive_root": spec.drive_root,
        "remote_comfy_root": spec.remote_comfy_root,
        "remote_nvme_models": spec.remote_nvme_models,
        "pin_commits": spec.pin_commits,
        "stage_profile": profile,
        "stage_source": source,
        "stage_models": stage_models,
        "stager_script": if spec.include_stager { NVME_STAGER_PY } else { "" },
        "comfyui_repo": manifest.comfyui.repo,
        "comfyui_commit": manifest.comfyui.commit,
        "custom_nodes": custom_nodes,
        "bundled_nodes": bundled_node_names(manifest),
        "node_pip_deps": manifest.dependencies.node_pip_deps,
    });
    render_remote_script(SETUP_PY, &payload)
}

pub fn build_link_start_script(
    manifest: &Manifest,
    overrides: &LocalOverrides,
    spec: &RemoteDeploySpec,
) -> Result<String, ComputeError> {
    let (profile, source) = resolve_stage_options(
        manifest,
        overrides,
        Some(&spec.stage_profile),
        Some(&spec.stage_source),
    )?;
    let stage_models = if spec.include_stager {
        resolve_stage_models(manifest, overrides, &profile)?
    } else {
        Vec::new()
    };
    let payload = json!({
        "drive_root": spec.drive_root,
        "remote_comfy_root": spec.remote_comfy_root,
        "remote_nvme_models": spec.remote_nvme_models,
        "stage_profile": profile,
        "stage_source": source,
        "stage_models": stage_models,
        "stager_script": if spec.include_stager { NVME_STAGER_PY } else { "" },
        "ephemeral_output": spec.ephemeral_output,
        "remote_port": spec.remote_port,
        "restart_comfyui": spec.restart_comfyui,
    });
    render_remote_script(LINK_AND_START_PY, &payload)
}

pub fn build_fetch_models_script(
    manifest: &Manifest,
    overrides: &LocalOverrides,
    drive_root: &str,
    verify_existing_sha256: bool,
) -> Result<String, ComputeError> {
    let hf_endpoint = overrides.models.hf_endpoint.as_deref();
    let hf_models: Vec<Value> = manifest
        .models
        .iter()
        .filter(|m| matches!(m.source.as_str(), "hf" | "url"))
        .map(|m| {
            json!({
                "id": m.id,
                "dest": m.dest,
                "save_as": m.save_as,
                "url": resolve_model_url(m, hf_endpoint),
                "bytes": m.bytes,
                "sha256": m.sha256,
            })
        })
        .collect();
    let mut subdirs: Vec<String> = Vec::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();
    for item in manifest
        .models
        .iter()
        .map(|m| m.dest.as_str())
        .chain(BASE_DRIVE_SUBDIRS.iter().copied())
    {
        if seen.insert(item.to_owned()) {
            subdirs.push(item.to_owned());
        }
    }
    let payload = json!({
        "drive_root": drive_root,
        "verify_existing_sha256": verify_existing_sha256,
        "hf_models": hf_models,
        "drive_subdirs": subdirs,
    });
    render_remote_script(FETCH_HF_MODELS_PY, &payload)
}

/// Renders the remote Python helper that reassembles optional chunked upload parts, validates SHA-256,
/// extracts bundled nodes and workflows into Drive and live ComfyUI, and prints `LIVE_SYNC_APPLIED`.
pub fn build_live_sync_extract_script(
    drive_root: &str,
    comfy_root: &str,
    bundled_nodes: &[String],
    workflows_only: bool,
    tar_path: &str,
    part_paths: &[String],
    expected_sha256: &str,
) -> Result<String, ComputeError> {
    let cfg = serde_json::to_string(&json!({
        "drive_root": drive_root,
        "comfy_root": comfy_root,
        "bundled_nodes": bundled_nodes,
        "workflows_only": workflows_only,
        "tar_path": tar_path,
        "part_paths": part_paths,
        "expected_sha256": expected_sha256,
    }))
    .map_err(|err| ComputeError::Internal(format!("Serialize sync extract cfg: {err}")))?;

    Ok(format!(
        r#"import hashlib, json, pathlib, shutil, tarfile, tempfile

CFG = json.loads({cfg:?})
drive_root = pathlib.Path(CFG["drive_root"])
comfy_root = pathlib.Path(CFG["comfy_root"])
bundled_nodes = CFG["bundled_nodes"]
workflows_only = bool(CFG["workflows_only"])
tar_file = pathlib.Path(CFG["tar_path"])
part_paths = [pathlib.Path(p) for p in CFG.get("part_paths", [])]
expected_sha = str(CFG.get("expected_sha256", "")).lower()

if part_paths:
    tar_file.parent.mkdir(parents=True, exist_ok=True)
    with open(tar_file, "wb") as dst_fh:
        for part in part_paths:
            dst_fh.write(part.read_bytes())
            part.unlink(missing_ok=True)

if expected_sha:
    actual = hashlib.sha256(tar_file.read_bytes()).hexdigest().lower()
    if actual != expected_sha:
        raise RuntimeError(f"Live sync archive corrupted: expected {{expected_sha}}, got {{actual}}")

if not drive_root.exists():
    raise RuntimeError(f"Google Drive not mounted at {{drive_root}}")

with tempfile.TemporaryDirectory(prefix="_comfy_sync_") as tmp:
    tmp_path = pathlib.Path(tmp)
    tmp_resolved = tmp_path.resolve()
    with tarfile.open(tar_file, "r:gz") as tf:
        for member in tf.getmembers():
            target = (tmp_resolved / member.name).resolve()
            if not target.is_relative_to(tmp_resolved):
                raise RuntimeError(f"Unsafe tar member path: {{member.name}}")
            if member.issym() or member.islnk():
                continue
            tf.extract(member, tmp_resolved)

    src_wf = tmp_path / "workflows"
    if src_wf.is_dir():
        dst_wf_drive = drive_root / "workflows"
        dst_wf_drive.mkdir(parents=True, exist_ok=True)
        for item in src_wf.glob("*.json"):
            shutil.copy2(item, dst_wf_drive / item.name)
        live_wf = comfy_root / "user/default/workflows"
        if comfy_root.is_dir() and not live_wf.is_symlink():
            live_wf.mkdir(parents=True, exist_ok=True)
            for item in src_wf.glob("*.json"):
                shutil.copy2(item, live_wf / item.name)

    if not workflows_only:
        src_nodes = tmp_path / "local_custom_nodes"
        for name in bundled_nodes:
            src_node = src_nodes / name
            if not src_node.is_dir():
                continue
            dst_drive = drive_root / "local_custom_nodes" / name
            if dst_drive.exists():
                shutil.rmtree(dst_drive)
            shutil.copytree(src_node, dst_drive)
            live_nodes_dir = comfy_root / "custom_nodes"
            if live_nodes_dir.is_dir():
                dst_live = live_nodes_dir / name
                if dst_live.exists():
                    shutil.rmtree(dst_live)
                shutil.copytree(src_node, dst_live)

tar_file.unlink(missing_ok=True)
print("LIVE_SYNC_APPLIED", flush=True)
"#
    ))
}

pub fn build_share_script(remote_port: u16) -> String {
    format!(
        r#"import os, re, subprocess, time

PORT = {remote_port}
LOG_PATH = "/tmp/cloudflared.log"
DOWNLOAD_URL = {CLOUDFLARED_URL:?}
URL_RE = re.compile(r"https://[a-z0-9-]+\.trycloudflare\.com")

def find_binary():
    for cand in ("/usr/local/bin/cloudflared", "/tmp/cloudflared", os.path.expanduser("~/cloudflared")):
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    return None

binary = find_binary()
if binary is None:
    print("[share] Installing cloudflared...", flush=True)
    dest = "/usr/local/bin/cloudflared"
    try:
        subprocess.run(["curl", "-fsSL", "-o", dest, DOWNLOAD_URL], check=True)
    except (subprocess.CalledProcessError, OSError):
        dest = "/tmp/cloudflared"
        subprocess.run(["curl", "-fsSL", "-o", dest, DOWNLOAD_URL], check=True)
    os.chmod(dest, 0o755)
    binary = dest

subprocess.run(["pkill", "-f", "cloudflared tunnel"], check=False)
time.sleep(1)

with open(LOG_PATH, "w") as log_file:
    subprocess.Popen(
        [binary, "tunnel", "--url", f"http://127.0.0.1:{{PORT}}", "--no-autoupdate"],
        stdout=log_file,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )

url = None
deadline = time.time() + 60
while time.time() < deadline:
    try:
        with open(LOG_PATH) as fh:
            match = URL_RE.search(fh.read())
        if match:
            url = match.group(0)
            break
    except FileNotFoundError:
        pass
    time.sleep(2)

if not url:
    try:
        with open(LOG_PATH) as fh:
            print(fh.read(), flush=True)
    except FileNotFoundError:
        print("[share] cloudflared produced no log", flush=True)
    raise SystemExit("[share] cloudflared did not produce a public URL in time")

print("SHARE_URL=" + url, flush=True)
"#
    )
}

pub fn extract_share_url(text: &str) -> Option<String> {
    const PREFIX: &str = "https://";
    const SUFFIX: &str = ".trycloudflare.com";
    let mut start_idx = 0;
    while let Some(rel_pos) = text[start_idx..].find(PREFIX) {
        let pos = start_idx + rel_pos;
        let rest = &text[pos + PREFIX.len()..];
        if let Some(end_rel) = rest.find(SUFFIX) {
            let slug = &rest[..end_rel];
            if !slug.is_empty()
                && slug
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            {
                return Some(format!("{PREFIX}{slug}{SUFFIX}"));
            }
        }
        start_idx = pos + PREFIX.len();
    }
    None
}
