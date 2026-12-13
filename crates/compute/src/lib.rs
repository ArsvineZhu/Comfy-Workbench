//! Compute providers (Local ComfyUI, Google Colab, External), OpenSSH tunnels, and node sync.

pub mod bundled_sync;
pub mod colab;
mod colab_jobs;
pub mod colab_ops;
pub mod colab_requests;
pub mod external;
pub mod local;
pub mod preflight;
pub mod provider;
pub mod remote_scripts;
pub mod service;
pub mod ssh_tunnel;
pub mod stage_catalog;
pub mod state;

pub use bundled_sync::{
    BundledSyncReport, glob_matches, install_bundled_nodes, select_bundled_node_files,
};
pub use colab::{ColabProvider, ColabWorkerConfig, job_prompt_callback};
pub use colab_ops::{ColabRuntimeContext, resolve_colab_exe};
pub use colab_requests::{ColabFetchModelsRequest, ColabSyncRequest, ColabUpRequest};
pub use external::{ExternalComfyEndpoint, ExternalComfyProvider};
pub use local::{LocalComfyConfig, LocalProvider};
pub use provider::{
    BoxFuture, ColabCallOptions, ColabRemoteOps, ComputeError, ComputeProvider, LogCallback,
    PromptCallback, parse_hardware_from_stats, probe_loopback_system_stats,
};
pub use service::ComputeService;
pub use ssh_tunnel::{
    SshTunnelManager, SshTunnelSpec, build_proxy_command, build_ssh_args, escape_openssh_percent,
    is_local_port_open, is_ssh_slot_occupied, quote_windows_cmdline, ssh_null_device,
    to_posix_slashes,
};
pub use state::{
    RUNTIME_KEY_ACTIVE_URL, RUNTIME_KEY_LAST_COLAB_TUNNEL, clear_last_colab_tunnel,
    load_last_colab_tunnel, save_last_colab_tunnel,
};
