use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::sync::Mutex as AsyncMutex;
use workbench_contracts::{InstanceDescriptor, InstanceKind};
use workbench_platform::network::NetworkHub;
use workbench_platform::process::{
    ProcessOwnership, ProcessSupervisor, SpawnConfig, SupervisedChild,
};

use crate::colab_requests::{default_local_comfy_host, default_local_comfy_port};
use crate::provider::{
    BoxFuture, ComputeError, ComputeProvider, probe_loopback_model_counts,
    probe_loopback_system_stats,
};

const PROBE_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone)]
pub struct LocalComfyConfig {
    pub host: String,
    pub port: u16,
    pub name: String,
    pub launch_config: Option<SpawnConfig>,
}

impl Default for LocalComfyConfig {
    fn default() -> Self {
        Self {
            host: default_local_comfy_host(),
            port: default_local_comfy_port(),
            name: "Local ComfyUI".to_owned(),
            launch_config: None,
        }
    }
}

impl LocalComfyConfig {
    pub fn url(&self) -> String {
        format!("http://{}:{}", self.host, self.port)
    }
}

#[derive(Clone)]
pub struct LocalProvider {
    config: LocalComfyConfig,
    network: NetworkHub,
    supervisor: ProcessSupervisor,
    managed_child: Arc<AsyncMutex<Option<SupervisedChild>>>,
}

impl LocalProvider {
    pub fn new(config: LocalComfyConfig, network: NetworkHub) -> Self {
        Self {
            config,
            network,
            supervisor: ProcessSupervisor::new(),
            managed_child: Arc::new(AsyncMutex::new(None)),
        }
    }

    pub fn url(&self) -> String {
        self.config.url()
    }

    pub async fn is_managed_running(&self) -> bool {
        let mut guard = self.managed_child.lock().await;
        if let Some(child) = guard.as_mut() {
            match child.inner_mut().try_wait() {
                Ok(None) => return true,
                Ok(Some(_)) | Err(_) => {
                    *guard = None;
                }
            }
        }
        false
    }

    pub async fn ownership(&self) -> ProcessOwnership {
        if self.is_managed_running().await {
            ProcessOwnership::Managed
        } else {
            ProcessOwnership::External
        }
    }

    /// Starts managed local ComfyUI unless a user-started instance is already online at the
    /// configured loopback port (detected as `ProcessOwnership::External`, untouched on shutdown).
    pub async fn start_local(
        &self,
        startup_timeout: Duration,
    ) -> Result<InstanceDescriptor, ComputeError> {
        let url = self.url();
        if let Some(hardware) =
            probe_loopback_system_stats(&self.network, &url, PROBE_TIMEOUT).await
        {
            let managed = self.is_managed_running().await;
            let (checkpoint_count, lora_count) =
                probe_loopback_model_counts(&self.network, &url, PROBE_TIMEOUT).await;
            return Ok(self.build_descriptor(
                true,
                managed,
                hardware,
                checkpoint_count,
                lora_count,
            ));
        }

        let Some(mut spawn_cfg) = self.config.launch_config.clone() else {
            return Err(ComputeError::InvalidInput(
                "local ComfyUI launch command is not configured".to_owned(),
            ));
        };
        spawn_cfg.ownership = ProcessOwnership::Managed;

        let child = self.supervisor.spawn_background(&spawn_cfg)?;
        {
            let mut guard = self.managed_child.lock().await;
            *guard = Some(child);
        }

        let deadline = Instant::now() + startup_timeout;
        while Instant::now() < deadline {
            if let Some(hardware) =
                probe_loopback_system_stats(&self.network, &url, Duration::from_millis(500)).await
            {
                let (checkpoint_count, lora_count) =
                    probe_loopback_model_counts(&self.network, &url, PROBE_TIMEOUT).await;
                return Ok(self.build_descriptor(
                    true,
                    true,
                    hardware,
                    checkpoint_count,
                    lora_count,
                ));
            }
            if !self.is_managed_running().await {
                return Err(ComputeError::Internal(
                    "managed local ComfyUI process exited before becoming ready".to_owned(),
                ));
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }

        let _ = self.stop_local(Duration::from_secs(2)).await;
        Err(ComputeError::Internal(format!(
            "timed out waiting for local ComfyUI at {url}"
        )))
    }

    /// Stops ONLY a Workbench-managed ComfyUI process (`ProcessOwnership::Managed`).
    /// Leaves user-started external local ComfyUI processes completely untouched.
    pub async fn stop_local(&self, grace: Duration) -> Result<bool, ComputeError> {
        let maybe_child = {
            let mut guard = self.managed_child.lock().await;
            guard.take()
        };
        let Some(mut child) = maybe_child else {
            return Ok(false);
        };
        if child.ownership() == ProcessOwnership::External {
            return Ok(false);
        }
        child.terminate(grace).await?;
        Ok(true)
    }

    fn build_descriptor(
        &self,
        online: bool,
        managed: bool,
        hardware: Vec<workbench_contracts::InstanceHardware>,
        checkpoint_count: Option<u32>,
        lora_count: Option<u32>,
    ) -> InstanceDescriptor {
        InstanceDescriptor {
            id: format!("local:{}", self.config.port),
            kind: InstanceKind::Local,
            name: self.config.name.clone(),
            url: self.url(),
            online,
            managed,
            session_name: None,
            hardware,
            checkpoint_count,
            lora_count,
        }
    }
}

impl ComputeProvider for LocalProvider {
    fn kind(&self) -> InstanceKind {
        InstanceKind::Local
    }

    fn discover_instances(&self) -> BoxFuture<'_, Result<Vec<InstanceDescriptor>, ComputeError>> {
        Box::pin(async move {
            let desc = self.health_probe(&self.url()).await?;
            Ok(vec![desc])
        })
    }

    fn health_probe(&self, url: &str) -> BoxFuture<'_, Result<InstanceDescriptor, ComputeError>> {
        let target_url = url.trim_end_matches('/').to_owned();
        Box::pin(async move {
            let managed = self.is_managed_running().await;
            let probed =
                probe_loopback_system_stats(&self.network, &target_url, PROBE_TIMEOUT).await;
            let (online, hardware, checkpoint_count, lora_count) = match probed {
                Some(hw) => {
                    let (ckpts, loras) =
                        probe_loopback_model_counts(&self.network, &target_url, PROBE_TIMEOUT)
                            .await;
                    (true, hw, ckpts, loras)
                }
                None => (false, Vec::new(), None, None),
            };
            Ok(InstanceDescriptor {
                id: format!("local:{}", self.config.port),
                kind: InstanceKind::Local,
                name: self.config.name.clone(),
                url: target_url,
                online,
                managed,
                session_name: None,
                hardware,
                checkpoint_count,
                lora_count,
            })
        })
    }
}
