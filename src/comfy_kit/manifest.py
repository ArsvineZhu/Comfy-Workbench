"""Unified manifest & local override configuration loader for comfy-kit."""

from __future__ import annotations

import os
import pathlib
import sys
import tomllib
from contextlib import suppress
from functools import lru_cache

from comfy_kit.types import (
    LOCAL_BACKENDS,
    STAGE_SOURCES,
    BundledNodeSyncSpec,
    ColabConfig,
    CustomNodeSpec,
    KitConfig,
    LocalConfig,
    ModelProfileSpec,
    ModelSpec,
    RepoConfig,
    RuntimeConfig,
    SyncConfig,
    VerifyConfig,
    as_bool,
    as_int,
    as_port,
    as_str,
    as_str_list,
    as_table,
    as_table_list,
)


def find_repo_root(start: pathlib.Path | None = None) -> pathlib.Path:
    env_home = os.environ.get("COMFY_KIT_HOME", "").strip()
    if env_home:
        candidate = pathlib.Path(os.path.expanduser(env_home)).resolve()
        if (candidate / "manifest.toml").is_file():
            return candidate

    cur = (start or pathlib.Path.cwd()).resolve()
    for directory in (cur, *cur.parents):
        if (directory / "manifest.toml").is_file():
            return directory

    editable_root = pathlib.Path(__file__).resolve().parents[2]
    if (editable_root / "manifest.toml").is_file():
        return editable_root

    raise FileNotFoundError(
        "Could not locate `manifest.toml`. Run inside the comfy-kit repository or set COMFY_KIT_HOME."
    )


def _resolve_path(raw: str, base: pathlib.Path) -> pathlib.Path:
    p = pathlib.Path(os.path.expanduser(raw))
    return (p if p.is_absolute() else (base / p)).resolve()


@lru_cache(maxsize=8)
def _read_toml(path: pathlib.Path, _stamp: tuple[int, int, int]) -> dict[str, object]:
    with path.open("rb") as fh:
        return as_table(tomllib.load(fh), str(path))


def _toml(path: pathlib.Path) -> dict[str, object]:
    stat = path.stat()
    return _read_toml(path, (stat.st_mtime_ns, stat.st_size, stat.st_ino))


def load_local_overrides(
    repo_root: pathlib.Path | None,
    local_path: str | pathlib.Path | None = None,
) -> tuple[dict[str, object], pathlib.Path | None]:
    explicit = local_path or os.environ.get("COMFY_KIT_LOCAL", "").strip()
    if explicit:
        candidate = pathlib.Path(explicit).expanduser().absolute()
    elif repo_root is not None:
        candidate = repo_root / "local.toml"
    else:
        return {}, None
    try:
        return _toml(candidate), candidate
    except FileNotFoundError:
        if explicit:
            raise FileNotFoundError(f"Local configuration not found at {candidate}") from None
        return {}, None


def _local_runtime_paths(base: pathlib.Path, settings: dict[str, object]) -> tuple[pathlib.Path, pathlib.Path]:
    runtime_dir = _resolve_path(as_str(settings["runtime_dir"], "local.runtime_dir"), base)
    comfy_root = _resolve_path(
        as_str(settings.get("comfy_root", str(runtime_dir / "ComfyUI")), "local.comfy_root"), base
    )
    return runtime_dir, comfy_root


def local_runtime_endpoint(
    repo_root: pathlib.Path | None,
    overrides: dict[str, object],
    source: pathlib.Path | None,
) -> tuple[pathlib.Path | None, int | None]:
    """Resolve the launch port and ComfyUI directory without building the model manifest."""
    local = as_table(overrides.get("local", {}), "local")
    defaults: dict[str, object] = {}
    if repo_root is not None:
        with suppress(FileNotFoundError):
            defaults = as_table(_toml(repo_root / "manifest.toml").get("local_defaults", {}), "local_defaults")
    current = defaults | local
    base = repo_root or (source.parent if source else pathlib.Path.cwd())
    port = as_port(current["port"], "local.port") if "port" in current else None
    if "runtime_dir" in current:
        _, comfy_root = _local_runtime_paths(base, current)
    elif "comfy_root" in current:
        comfy_root = _resolve_path(as_str(current["comfy_root"], "local.comfy_root"), base)
    else:
        comfy_root = None
    return comfy_root, port


def _build_local_config(
    repo_root: pathlib.Path,
    local_raw: dict[str, object],
    defaults: dict[str, object],
) -> LocalConfig:
    loc_sec = defaults | as_table(local_raw.get("local", {}), "local")
    models_sec = as_table(local_raw.get("models", {}), "models")
    gh_sec = as_table(local_raw.get("github", {}), "github")

    mode = as_str(loc_sec["mode"], "local.mode").strip().lower()
    if mode not in {"managed", "existing"}:
        raise ValueError(f"Invalid [local].mode '{mode}'; must be 'managed' or 'existing'.")

    runtime_dir, comfy_root = _local_runtime_paths(repo_root, loc_sec)
    venv_dir = _resolve_path(as_str(loc_sec.get("venv_dir", str(runtime_dir / ".venv")), "local.venv_dir"), repo_root)
    venv_python = pathlib.Path("Scripts/python.exe" if os.name == "nt" else "bin/python")
    raw_py = as_str(loc_sec.get("python_exe", ""), "local.python_exe").strip()
    if raw_py:
        # Keep venv interpreter symlinks intact so Python finds the environment's pyvenv.cfg.
        python_exe = pathlib.Path(os.path.abspath(repo_root / pathlib.Path(raw_py).expanduser()))
    elif mode == "managed":
        python_exe = venv_dir / venv_python
    else:
        candidates = [comfy_root / name / venv_python for name in (".venv", "venv")]
        if os.name == "nt":
            candidates.insert(0, comfy_root.parent / "python_embeded/python.exe")
        if "venv_dir" in loc_sec:
            candidates.insert(0, venv_dir / venv_python)
        python_exe = next((candidate for candidate in candidates if candidate.is_file()), pathlib.Path(sys.executable))

    models_root = _resolve_path(
        as_str(loc_sec.get("models_root", str(comfy_root / "models")), "local.models_root"), repo_root
    )
    backend = as_str(loc_sec["backend"], "local.backend").strip().lower()
    if backend not in LOCAL_BACKENDS:
        raise ValueError(f"local.backend must be one of {', '.join(LOCAL_BACKENDS)}.")
    listen = as_str(loc_sec["listen"], "local.listen").strip()
    if not listen:
        raise ValueError("local.listen must contain a bind address.")

    return LocalConfig(
        mode=mode,
        runtime_dir=runtime_dir,
        comfy_root=comfy_root,
        models_root=models_root,
        venv_dir=venv_dir,
        python_exe=python_exe,
        backend=backend,
        listen=listen,
        port=as_port(loc_sec["port"], "local.port"),
        hf_endpoint=as_str(models_sec.get("hf_endpoint", ""), "models.hf_endpoint").strip(),
        github_token=as_str(gh_sec.get("token", ""), "github.token").strip(),
        hf_token=as_str(models_sec.get("hf_token", ""), "models.hf_token").strip(),
    )


def _parse_profiles(
    base_raw: object,
    override_raw: object,
    models: list[ModelSpec],
) -> dict[str, ModelProfileSpec]:
    known_ids = {m.id for m in models}
    known_groups = {m.group for m in models}
    merged: dict[str, ModelProfileSpec] = {}
    for src_name, block in (("manifest.profiles", base_raw), ("local.profiles", override_raw)):
        for name, item in as_table(block, src_name).items():
            sec = as_table(item, f"{src_name}.{name}")
            groups = tuple(as_str_list(sec.get("groups", []), f"{src_name}.{name}.groups"))
            include = tuple(as_str_list(sec.get("include", []), f"{src_name}.{name}.include"))
            exclude = tuple(as_str_list(sec.get("exclude", []), f"{src_name}.{name}.exclude"))
            for grp in groups:
                if grp not in known_groups:
                    raise ValueError(f"Profile '{name}' references unknown group '{grp}'.")
            for mid in (*include, *exclude):
                if mid not in known_ids:
                    raise ValueError(f"Profile '{name}' references unknown model id '{mid}'.")
            merged[name] = ModelProfileSpec(name=name, groups=groups, include=include, exclude=exclude)
    return merged


def _build_colab_config(
    repo_root: pathlib.Path,
    runtime_dir: pathlib.Path,
    c_def: dict[str, object],
    c_ov: dict[str, object],
    profiles: dict[str, ModelProfileSpec],
) -> ColabConfig:
    def _pick(key: str, default: object = None) -> object:
        return c_ov[key] if key in c_ov else c_def.get(key, default)

    staging_raw = as_str(_pick("staging_root", str(runtime_dir / "staging")), "colab.staging_root")
    connect_timeout = as_int(_pick("ssh_connect_timeout"), "colab.ssh_connect_timeout")
    startup_timeout = as_int(_pick("ssh_startup_timeout"), "colab.ssh_startup_timeout")
    if not 0 < connect_timeout < startup_timeout:
        raise ValueError("Colab SSH timeouts must satisfy 0 < ssh_connect_timeout < ssh_startup_timeout.")
    stage_profile = as_str(_pick("stage_profile", "none"), "colab.stage_profile").strip()
    if stage_profile not in profiles:
        avail = ", ".join(sorted(profiles))
        raise ValueError(f"Unknown colab.stage_profile '{stage_profile}'; available: {avail}")
    stage_source = as_str(_pick("stage_source", "auto"), "colab.stage_source").strip().lower()
    if stage_source not in STAGE_SOURCES:
        raise ValueError(f"colab.stage_source must be one of {', '.join(STAGE_SOURCES)}.")
    return ColabConfig(
        gpu=as_str(_pick("gpu"), "colab.gpu"),
        session=as_str(_pick("session"), "colab.session"),
        local_port=as_port(_pick("local_port"), "colab.local_port"),
        remote_port=as_port(_pick("remote_port"), "colab.remote_port"),
        drive_root=as_str(_pick("drive_root"), "colab.drive_root"),
        remote_comfy_root=as_str(_pick("remote_comfy_root"), "colab.remote_comfy_root"),
        remote_nvme_models=as_str(_pick("remote_nvme_models"), "colab.remote_nvme_models"),
        ssh_key_path=_resolve_path(as_str(_pick("ssh_key_path"), "colab.ssh_key_path"), repo_root),
        ssh_connect_timeout=connect_timeout,
        ssh_startup_timeout=startup_timeout,
        staging_root=_resolve_path(staging_raw, repo_root),
        stage_profile=stage_profile,
        stage_source=stage_source,
        ephemeral_output=as_bool(_pick("ephemeral_output"), "colab.ephemeral_output"),
        pin_commits=as_bool(_pick("pin_commits"), "colab.pin_commits"),
    )


def load_kit_config(
    manifest_path: str | pathlib.Path | None = None,
    local_path: str | pathlib.Path | None = None,
) -> KitConfig:
    if manifest_path:
        m_path = pathlib.Path(os.path.expanduser(str(manifest_path))).resolve()
        repo_root = m_path.parent
    else:
        repo_root = find_repo_root()
        m_path = repo_root / "manifest.toml"

    raw = _toml(m_path)
    local_raw, l_path_actual = load_local_overrides(repo_root, local_path)

    repo_sec = as_table(raw["repo"], "repo")
    repo_cfg = RepoConfig(
        github=as_str(repo_sec["github"], "repo.github"),
        release_tag=as_str(repo_sec["release_tag"], "repo.release_tag"),
    )

    rt_sec = as_table(raw["runtime"], "runtime")
    cuda_drivers = as_table(rt_sec["cuda_minimum_drivers"], "runtime.cuda_minimum_drivers")
    rt_cfg = RuntimeConfig(
        python_version=as_str(rt_sec["python_version"], "runtime.python_version"),
        cuda_minimum_drivers={
            backend: {platform: as_str(value, f"{backend}.{platform}") for platform, value in as_table(drivers).items()}
            for backend, drivers in cuda_drivers.items()
        },
        torch_packages=as_str_list(rt_sec["torch_packages"], "runtime.torch_packages"),
    )

    comfy_sec = as_table(raw["comfyui"], "comfyui")
    nodes = [
        CustomNodeSpec(
            name=as_str(item["name"], "custom_nodes.name"),
            repo=as_str(item["repo"], "custom_nodes.repo"),
            commit=as_str(item["commit"], "custom_nodes.commit"),
            recursive=as_bool(item.get("recursive", False), "custom_nodes.recursive"),
        )
        for item in as_table_list(raw["custom_nodes"], "custom_nodes")
    ]
    bundled_sec = as_table(raw.get("local_custom_nodes", {}), "local_custom_nodes")
    bundled_nodes = as_str_list(bundled_sec.get("bundled", []), "local_custom_nodes.bundled")
    deps_sec = as_table(raw["dependencies"], "dependencies")

    sync_sec = as_table(raw["sync"], "sync")
    raw_bundled_sync = as_table(sync_sec.get("bundled_nodes", {}), "sync.bundled_nodes")
    bundled_sync: dict[str, BundledNodeSyncSpec] = {}
    for name in bundled_nodes:
        node_sync_raw = as_table(raw_bundled_sync.get(name, {}), f"sync.bundled_nodes.{name}")
        files_list = as_str_list(node_sync_raw.get("files", ["__init__.py"]), f"sync.bundled_nodes.{name}.files")
        dirs_list = as_str_list(node_sync_raw.get("dirs", []), f"sync.bundled_nodes.{name}.dirs")
        excludes_list = as_str_list(node_sync_raw.get("exclude_globs", []), f"sync.bundled_nodes.{name}.exclude_globs")
        bundled_sync[name] = BundledNodeSyncSpec(
            files=tuple(files_list),
            dirs=tuple(dirs_list),
            exclude_globs=tuple(excludes_list),
        )
    sync_cfg = SyncConfig(
        bundled_nodes=bundled_sync,
        workflows=as_str_list(sync_sec["workflows"], "sync.workflows"),
    )

    verify_sec = as_table(raw["verify"], "verify")
    req_models_raw = as_table(verify_sec["required_models"], "verify.required_models")
    verify_cfg = VerifyConfig(
        required_nodes=as_str_list(verify_sec["required_nodes"], "verify.required_nodes"),
        workflows=as_str_list(verify_sec["workflows"], "verify.workflows"),
        required_models={k: as_str_list(v, f"verify.required_models.{k}") for k, v in req_models_raw.items()},
    )

    models = [
        ModelSpec(
            id=as_str(m["id"], "models.id"),
            dest=as_str(m["dest"], "models.dest"),
            save_as=as_str(m["save_as"], "models.save_as"),
            source=as_str(m["source"], "models.source"),
            group=as_str(m.get("group", "core"), "models.group"),
            bytes=as_int(m["bytes"], "models.bytes"),
            sha256=as_str(m["sha256"], "models.sha256").lower(),
            url=as_str(m.get("url", ""), "models.url"),
            release_asset=as_str(m.get("release_asset", ""), "models.release_asset"),
        )
        for m in as_table_list(raw["models"], "models")
    ]

    profiles = _parse_profiles(raw.get("profiles", {}), local_raw.get("profiles", {}), models)
    local_cfg = _build_local_config(repo_root, local_raw, as_table(raw["local_defaults"], "local_defaults"))
    colab_cfg = _build_colab_config(
        repo_root,
        local_cfg.runtime_dir,
        as_table(raw["colab_defaults"], "colab_defaults"),
        as_table(local_raw.get("colab", {}), "colab"),
        profiles,
    )

    return KitConfig(
        repo_root=repo_root,
        manifest_path=m_path,
        local_config_path=l_path_actual,
        repo=repo_cfg,
        runtime=rt_cfg,
        comfyui_repo=as_str(comfy_sec["repo"], "comfyui.repo"),
        comfyui_commit=as_str(comfy_sec["commit"], "comfyui.commit"),
        comfyui_version=as_str(comfy_sec["version"], "comfyui.version"),
        custom_nodes=nodes,
        bundled_nodes=bundled_nodes,
        node_pip_deps=as_str_list(deps_sec["node_pip_deps"], "dependencies.node_pip_deps"),
        sync=sync_cfg,
        verify=verify_cfg,
        models=models,
        profiles=profiles,
        local=local_cfg,
        colab=colab_cfg,
    )
