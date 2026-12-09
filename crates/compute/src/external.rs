use std::time::Duration;

use workbench_contracts::{InstanceDescriptor, InstanceKind};
use workbench_platform::network::NetworkHub;

use crate::provider::{
    BoxFuture, ComputeError, ComputeProvider, probe_loopback_model_counts,
    probe_loopback_system_stats,
};

const PROBE_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExternalComfyEndpoint {
    pub id: String,
    pub name: String,
    pub url: String,
}

#[derive(Clone)]
pub struct ExternalComfyProvider {
    endpoints: Vec<ExternalComfyEndpoint>,
    network: NetworkHub,
}

impl ExternalComfyProvider {
    pub fn new(endpoints: Vec<ExternalComfyEndpoint>, network: NetworkHub) -> Self {
        Self { endpoints, network }
    }
}

impl ComputeProvider for ExternalComfyProvider {
    fn kind(&self) -> InstanceKind {
        InstanceKind::External
    }

    fn discover_instances(&self) -> BoxFuture<'_, Result<Vec<InstanceDescriptor>, ComputeError>> {
        Box::pin(async move {
            let mut out = Vec::with_capacity(self.endpoints.len());
            for ep in &self.endpoints {
                let probed =
                    probe_loopback_system_stats(&self.network, &ep.url, PROBE_TIMEOUT).await;
                let (online, hardware, checkpoint_count, lora_count) = match probed {
                    Some(hw) => {
                        let (ckpts, loras) =
                            probe_loopback_model_counts(&self.network, &ep.url, PROBE_TIMEOUT)
                                .await;
                        (true, hw, ckpts, loras)
                    }
                    None => (false, Vec::new(), None, None),
                };
                out.push(InstanceDescriptor {
                    id: ep.id.clone(),
                    kind: InstanceKind::External,
                    name: ep.name.clone(),
                    url: ep.url.trim_end_matches('/').to_owned(),
                    online,
                    managed: false,
                    session_name: None,
                    hardware,
                    checkpoint_count,
                    lora_count,
                });
            }
            Ok(out)
        })
    }

    fn health_probe(&self, url: &str) -> BoxFuture<'_, Result<InstanceDescriptor, ComputeError>> {
        let target = url.trim_end_matches('/').to_owned();
        Box::pin(async move {
            let matched = self
                .endpoints
                .iter()
                .find(|ep| ep.url.trim_end_matches('/') == target);
            let probed = probe_loopback_system_stats(&self.network, &target, PROBE_TIMEOUT).await;
            let (online, hardware, checkpoint_count, lora_count) = match probed {
                Some(hw) => {
                    let (ckpts, loras) =
                        probe_loopback_model_counts(&self.network, &target, PROBE_TIMEOUT).await;
                    (true, hw, ckpts, loras)
                }
                None => (false, Vec::new(), None, None),
            };
            Ok(InstanceDescriptor {
                id: matched.map_or_else(|| format!("external:{target}"), |ep| ep.id.clone()),
                kind: InstanceKind::External,
                name: matched.map_or_else(|| target.clone(), |ep| ep.name.clone()),
                url: target,
                online,
                managed: false,
                session_name: None,
                hardware,
                checkpoint_count,
                lora_count,
            })
        })
    }
}
