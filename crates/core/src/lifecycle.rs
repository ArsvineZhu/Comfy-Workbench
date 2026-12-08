use std::path::PathBuf;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use tokio_util::sync::CancellationToken;
use tracing::{info, warn};
use workbench_assets::AssetService;
use workbench_compute::{load_last_colab_tunnel, resolve_colab_exe};
use workbench_contracts::Principal;
use workbench_generation::GenerationService;
use workbench_platform::config::expand_tilde;
use workbench_training::TrainingService;
use workbench_vision::{NsfwScanQueue, VisionService, VisionWorkerOps};
use workbench_workflows::WorkflowDocumentStore;

use crate::builders::{
    build_compute_stack, build_model_service, build_platform_infra, build_vision_pool,
    load_single_dictionary, resolve_bootstrap_env, resolve_comfy_python_exe,
    resolve_worker_python_exe,
};
use crate::settings::SettingsService;
use crate::{AppServices, CoreBootstrapConfig, CoreError};

const SHUTDOWN_LOCAL_GRACE: Duration = Duration::from_secs(3);
const STARTUP_TUNNEL_TIMEOUT: Duration = Duration::from_secs(10);

impl AppServices {
    /// Boot and assemble the entire platform + domain dependency graph from `CoreBootstrapConfig`.
    #[allow(clippy::needless_pass_by_value)]
    pub fn boot(config: CoreBootstrapConfig) -> Result<Arc<Self>, CoreError> {
        let env = resolve_bootstrap_env(&config)?;
        let ephemeral_secrets = config.ephemeral_secrets
            || std::env::var("COMFY_WORKBENCH_EPHEMERAL_SECRETS").is_ok_and(|v| {
                matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes")
            });
        let infra = build_platform_infra(&env, config.in_memory_db, ephemeral_secrets)?;

        let dictionary = Arc::new(RwLock::new(load_single_dictionary(
            env.repo_root.as_deref(),
            &env.data_dir,
        )?));

        let assets = AssetService::new(
            &env.data_dir,
            infra.store.clone(),
            infra.auth.clone(),
            infra.events.clone(),
            infra.signer.clone(),
        );
        let models = build_model_service(&env, &infra);
        let workflows = WorkflowDocumentStore::new(infra.store.clone());
        let generation = GenerationService::new(
            infra.store.clone(),
            infra.auth.clone(),
            assets.clone(),
            infra.jobs.clone(),
            infra.events.clone(),
            infra.signer.clone(),
            infra.network.clone(),
        );

        let comfy_python =
            resolve_comfy_python_exe(&config, &env.local_overrides, env.repo_root.as_deref());
        let worker_python =
            resolve_worker_python_exe(&config, &env.local_overrides, env.repo_root.as_deref());
        let (compute, colab_provider, tunnel_manager) =
            build_compute_stack(&env, &infra, &comfy_python, &worker_python);

        let vision_pool = Arc::new(build_vision_pool(&worker_python, env.repo_root.as_deref()));
        let vision = VisionService::new(
            &env.data_dir,
            infra.store.clone(),
            infra.auth.clone(),
            assets.clone(),
            models.clone(),
            Arc::clone(&dictionary),
            Arc::clone(&vision_pool) as Arc<dyn VisionWorkerOps>,
        )
        .with_colab(compute.colab_ops());
        let nsfw_queue = NsfwScanQueue::new(vision.clone(), infra.jobs.clone());

        let training = TrainingService::new(
            infra.store.clone(),
            infra.auth.clone(),
            assets.clone(),
            infra.signer.clone(),
        );
        let settings = SettingsService::new(infra.store.clone(), infra.events.clone())?;

        Ok(Arc::new(Self {
            data_dir: env.data_dir,
            repo_root: env.repo_root,
            manifest: env.manifest,
            local_overrides: env.local_overrides,
            store: infra.store,
            secrets: infra.secrets,
            network: infra.network,
            transfer: infra.transfer,
            process: infra.process,
            events: infra.events,
            jobs: infra.jobs,
            auth: infra.auth,
            signer: infra.signer,
            dictionary,
            assets,
            models,
            workflows,
            generation,
            compute,
            vision,
            nsfw_queue,
            training,
            settings,
            vision_pool,
            colab_provider,
            tunnel_manager,
        }))
    }

    /// Reconcile orphaned jobs, pending ComfyUI runs, and optional saved Colab tunnels on boot.
    pub async fn startup(&self) {
        match self.jobs.reconcile_orphans_on_boot() {
            Ok(ids) if !ids.is_empty() => {
                info!(count = ids.len(), "reconciled orphaned jobs on boot");
            }
            Ok(_) => {}
            Err(err) => warn!("failed to reconcile orphaned jobs on boot: {err}"),
        }

        match self.generation.reconcile_on_startup().await {
            Ok(ids) if !ids.is_empty() => {
                info!(count = ids.len(), "reconciled pending ComfyUI runs on boot");
            }
            Ok(_) => {}
            Err(err) => warn!("failed to reconcile pending ComfyUI runs on boot: {err}"),
        }

        if let Ok(Some(_saved)) = load_last_colab_tunnel(&self.store) {
            let key_raw = self
                .local_overrides
                .colab
                .ssh_key_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(self.manifest.colab_defaults.ssh_key_path.trim());
            let key_path = if key_raw.is_empty() {
                self.data_dir.join("colab_ssh_key")
            } else {
                expand_tilde(key_raw)
            };
            if key_path.is_file() {
                let colab_exe = resolve_colab_exe(self.repo_root.as_deref(), "colab");
                let cancel = CancellationToken::new();
                let res = tokio::time::timeout(
                    STARTUP_TUNNEL_TIMEOUT,
                    self.compute.recover_last_tunnel(
                        &Principal::Owner,
                        key_path,
                        colab_exe,
                        cancel.clone(),
                    ),
                )
                .await;
                match res {
                    Ok(Ok(Some(status))) => {
                        info!(url = ?status.url, "recovered saved Colab tunnel on boot");
                    }
                    Ok(Ok(None)) => {}
                    Ok(Err(err)) => warn!("saved Colab tunnel recovery skipped: {err}"),
                    Err(_) => {
                        cancel.cancel();
                        warn!("saved Colab tunnel recovery timed out");
                    }
                }
            }
        }
    }

    /// Cleanly stop Workbench-managed local ComfyUI, SSH tunnels, and Python workers.
    /// External user-started ComfyUI instances are left strictly untouched.
    pub async fn shutdown(&self) {
        if let Err(err) = self
            .compute
            .stop_local(&Principal::Owner, SHUTDOWN_LOCAL_GRACE)
            .await
        {
            warn!("error stopping managed local ComfyUI on shutdown: {err}");
        }
        if let Err(err) = self.tunnel_manager.stop_tunnel().await {
            warn!("error stopping SSH tunnel on shutdown: {err}");
        }
        if let Err(err) = self.colab_provider.shutdown_worker().await {
            warn!("error stopping Colab worker on shutdown: {err}");
        }
        if let Err(err) = self.vision_pool.shutdown().await {
            warn!("error stopping Vision worker pool on shutdown: {err}");
        }
    }

    /// Reload `DictionaryIndex` from disk snapshot + `<data_dir>/tags/` custom overlays.
    pub fn reload_dictionary(&self) -> Result<(), CoreError> {
        let index = load_single_dictionary(self.repo_root.as_deref(), &self.data_dir)?;
        let mut guard = self
            .dictionary
            .write()
            .map_err(|_| CoreError::Internal("dictionary lock poisoned".to_owned()))?;
        *guard = index;
        Ok(())
    }

    /// Return `(revision, entry_count)` of the loaded dictionary index.
    pub fn dictionary_stats(&self) -> (String, usize) {
        self.dictionary.read().map_or_else(
            |_| ("unknown".to_owned(), 0),
            |guard| (guard.revision().to_owned(), guard.len()),
        )
    }

    /// Return the `<repo_root>/workflows` directory when available on disk.
    pub fn workflows_dir(&self) -> Option<PathBuf> {
        let dir = self.repo_root.as_ref()?.join("workflows");
        dir.is_dir().then_some(dir)
    }
}
