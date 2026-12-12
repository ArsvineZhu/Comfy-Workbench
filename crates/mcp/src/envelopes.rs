use serde::Serialize;
use workbench_contracts::{
    AgentProposal, CollectionSummary, InstanceDescriptor, JobLogEntry, JobSnapshot, LintDiagnostic,
    LoraProjectSummary, RunSummary, SignedAssetSummary, WorkflowSummary,
};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HealthEnvelope {
    pub status: &'static str,
    pub version: &'static str,
    pub dictionary_entries: usize,
    pub dictionary_revision: String,
    pub workflow_count: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LintDiagnosticsEnvelope {
    pub count: usize,
    pub diagnostics: Vec<LintDiagnostic>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkflowsEnvelope {
    pub workflows: Vec<WorkflowSummary>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CollectionsEnvelope {
    pub collections: Vec<CollectionSummary>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProposalsEnvelope {
    pub proposals: Vec<AgentProposal>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunsEnvelope {
    pub runs: Vec<RunSummary>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LoraProjectsEnvelope {
    pub projects: Vec<LoraProjectSummary>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ComputeInstancesEnvelope {
    pub instances: Vec<InstanceDescriptor>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct JobsEnvelope {
    pub jobs: Vec<JobSnapshot>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct JobLogsEnvelope {
    pub logs: Vec<JobLogEntry>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssetsEnvelope {
    pub assets: Vec<SignedAssetSummary>,
}
