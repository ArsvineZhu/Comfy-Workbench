package generation

import (
	"bytes"
	"comfy-workbench/internal/adapter/comfyui"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"
)

const (
	idRandBytes   = 0x08
	generationDDL = `
CREATE TABLE runs (
	submission_id TEXT PRIMARY KEY,
	job_id TEXT NOT NULL,
	batch_id TEXT NOT NULL,
	instance_kind TEXT NOT NULL,
	instance_name TEXT NOT NULL,
	instance_url TEXT NOT NULL,
	prompt_id TEXT NOT NULL,
	workflow_id TEXT NOT NULL,
	state TEXT NOT NULL,
	title TEXT NOT NULL,
	positive TEXT NOT NULL,
	negative TEXT NOT NULL,
	params_json TEXT NOT NULL,
	error_json TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE INDEX idx_runs_created_at ON runs(created_at DESC);

CREATE TABLE run_inputs (
	run_id TEXT NOT NULL REFERENCES runs(submission_id) ON DELETE CASCADE,
	position INTEGER NOT NULL,
	binding_key TEXT NOT NULL,
	node_id TEXT NOT NULL,
	input_name TEXT NOT NULL,
	filename TEXT NOT NULL,
	uploaded_name TEXT NOT NULL,
	asset_sha256 TEXT NOT NULL,
	PRIMARY KEY (run_id, position)
);

CREATE TABLE run_outputs (
	run_id TEXT NOT NULL REFERENCES runs(submission_id) ON DELETE CASCADE,
	position INTEGER NOT NULL,
	node_id TEXT NOT NULL,
	image_type TEXT NOT NULL,
	filename TEXT NOT NULL,
	subfolder TEXT NOT NULL,
	stage TEXT NOT NULL,
	asset_sha256 TEXT NOT NULL,
	instance_url TEXT NOT NULL,
	PRIMARY KEY (run_id, position)
);

CREATE TABLE batches (
	id TEXT PRIMARY KEY,
	job_id TEXT NOT NULL,
	kind TEXT NOT NULL CHECK (kind IN ('single', 'collection')),
	collection_id TEXT NOT NULL,
	title TEXT NOT NULL,
	state TEXT NOT NULL,
	instance_kind TEXT NOT NULL,
	instance_name TEXT NOT NULL,
	instance_url TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE INDEX idx_batches_created_at ON batches(created_at DESC);

CREATE TABLE batch_items (
	id TEXT PRIMARY KEY,
	batch_id TEXT NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
	position INTEGER NOT NULL,
	run_id TEXT NOT NULL,
	scene_id TEXT NOT NULL,
	title TEXT NOT NULL,
	workflow_name TEXT NOT NULL,
	request_json TEXT NOT NULL,
	seed INTEGER,
	status TEXT NOT NULL,
	error_code TEXT NOT NULL,
	attempts INTEGER NOT NULL
);
CREATE INDEX idx_batch_items_batch_pos ON batch_items(batch_id, position ASC);
`
)

func SchemaFragment() store.Fragment {
	return store.Fragment{
		Owner: "generation",
		DDL:   generationDDL,
		Tables: map[string]store.DataClass{
			"runs":        store.ClassUser,
			"run_inputs":  store.ClassUser,
			"run_outputs": store.ClassUser,
			"batches":     store.ClassUser,
			"batch_items": store.ClassWorking,
		},
	}
}

type WorkflowCompiler interface {
	CompileWorkflow(ctx context.Context, req contract.WorkflowCompileRequest) (contract.CompiledWorkflowPlan, error)
	LoadCollectionForBatch(ctx context.Context, collectionID string) (contract.PromptCollection, *contract.PromptBasePreset, error)
}

type TargetResolver interface {
	ActiveTarget(ctx context.Context) (contract.ComputeTarget, error)
}

type AssetIngester interface {
	IngestAsset(ctx context.Context, data []byte, filename, originKind string) (string, error)
	ReadAsset(ctx context.Context, sha256Hex string) ([]byte, error)
}

type Options struct {
	DB       *store.DB
	Blobs    *store.Blobs
	Work     *work.Engine
	Config   *config.Handle
	Comfy    *comfyui.Client
	Compiler WorkflowCompiler
	Targets  TargetResolver
	Assets   AssetIngester
}

type activeRunHandle struct {
	jobID    contract.JobID
	baseURL  string
	promptID string
}

type activeBatchHandle struct {
	jobID          contract.JobID
	currentChildID contract.JobID
	currentRunID   string
}

type Service struct {
	db            *store.DB
	blobs         *store.Blobs
	work          *work.Engine
	cfg           *config.Handle
	comfy         *comfyui.Client
	compiler      WorkflowCompiler
	targets       TargetResolver
	assets        AssetIngester
	mu            sync.Mutex
	activeRuns    map[string]activeRunHandle
	activeBatches map[string]activeBatchHandle
	previewMu     sync.RWMutex
	previews      map[string]ephemeralPreviewEntry
	previewOrder  []string
}

func New(opts Options) (*Service, error) {
	if opts.DB == nil || opts.Work == nil || opts.Comfy == nil || opts.Compiler == nil {
		return nil, diag.NewFault(contract.ErrInternal, "generation.New requires DB, Work, Comfy, and Compiler", nil)
	}
	s := &Service{
		db:            opts.DB,
		blobs:         opts.Blobs,
		work:          opts.Work,
		cfg:           opts.Config,
		comfy:         opts.Comfy,
		compiler:      opts.Compiler,
		targets:       opts.Targets,
		assets:        opts.Assets,
		activeRuns:    map[string]activeRunHandle{},
		activeBatches: map[string]activeBatchHandle{},
		previews:      map[string]ephemeralPreviewEntry{},
	}
	opts.Work.RegisterJob(work.JobKind{Name: contract.JobGenerationRun, Domain: contract.DomainLocalGPU, Run: s.executeRunJob})
	opts.Work.RegisterJob(work.JobKind{Name: contract.JobGenerationRunRemote, Domain: contract.DomainRemoteSession, Run: s.executeRunJob})
	opts.Work.RegisterJob(work.JobKind{Name: contract.JobGenerationBatch, Domain: contract.DomainLocalCPU, Run: s.executeBatchJob})
	return s, nil
}

type listInput struct {
	Limit int `json:"limit,omitempty"`
}

type runIDInput struct {
	SubmissionID string `json:"submissionId"`
}

type batchIDInput struct {
	ID string `json:"id"`
}

type runsListOutput struct {
	Runs []contract.RunView `json:"runs"`
}

type batchesListOutput struct {
	Batches []contract.BatchView `json:"batches"`
}

type deleteRunOutput struct {
	Deleted      bool   `json:"deleted"`
	SubmissionID string `json:"submissionId"`
}

func runRefFromInput(in any) *contract.ResourceRef {
	if req := in.(runIDInput); req.SubmissionID != "" {
		return &contract.ResourceRef{Kind: contract.ResRun, ID: req.SubmissionID}
	}
	return nil
}

func batchRefFromInput(in any) *contract.ResourceRef {
	if req := in.(batchIDInput); req.ID != "" {
		return &contract.ResourceRef{Kind: contract.ResRun, ID: req.ID}
	}
	return nil
}

func (s *Service) RegisterOps(cat *catalog.Catalog) {
	cat.RegisterMediaReader(contract.MediaPreview, s.ReadPreviewStream)
	runsR := auth.Area(contract.AreaRuns, contract.PermRead)
	runsW := auth.Area(contract.AreaRuns, contract.PermWrite)
	catalog.Register[contract.RunSubmitRequest, contract.RunView](
		cat,
		catalog.Descriptor{
			Name:    "runs.submit",
			Summary: "Submit a single 4-phase ComfyUI generation run",
			Req:     runsW,
			Risk:    catalog.RiskNormal,
		},
		func(ctx context.Context, x *catalog.CallCtx, in contract.RunSubmitRequest) (contract.RunView, error) {
			return s.SubmitRun(ctx, x.Access.CallerID(), in)
		},
	)
	catalog.Register[contract.BatchSubmitRequest, contract.BatchView](
		cat,
		catalog.Descriptor{
			Name:    "runs.submitBatch",
			Summary: "Submit a single-scene seed/control sweep or multi-scene collection batch",
			Req:     runsW,
			Risk:    catalog.RiskNormal,
		},
		func(ctx context.Context, x *catalog.CallCtx, in contract.BatchSubmitRequest) (contract.BatchView, error) {
			return s.SubmitBatch(ctx, x.Access, in)
		},
	)
	catalog.Register[runIDInput, contract.RunView](
		cat,
		catalog.Descriptor{
			Name:       "runs.cancel",
			Summary:    "Cancel a queued or running ComfyUI generation run and send /interrupt",
			Req:        runsW,
			Risk:       catalog.RiskNormal,
			Positional: []string{"submissionId"},
			Resource:   runRefFromInput,
		},
		func(ctx context.Context, _ *catalog.CallCtx, in runIDInput) (contract.RunView, error) {
			return s.CancelRun(ctx, in.SubmissionID)
		},
	)
	catalog.Register[batchIDInput, contract.BatchView](
		cat,
		catalog.Descriptor{
			Name:       "runs.cancelBatch",
			Summary:    "Cancel an active or queued batch sweep",
			Req:        runsW,
			Risk:       catalog.RiskNormal,
			Positional: []string{"id"},
			Resource:   batchRefFromInput,
		},
		func(ctx context.Context, _ *catalog.CallCtx, in batchIDInput) (contract.BatchView, error) {
			return s.CancelBatch(ctx, in.ID)
		},
	)
	catalog.Register[listInput, runsListOutput](
		cat,
		catalog.Descriptor{
			Name:    "runs.list",
			Summary: "List generation runs ordered newest-first",
			Req:     runsR,
			Risk:    catalog.RiskRead,
		},
		func(ctx context.Context, _ *catalog.CallCtx, in listInput) (runsListOutput, error) {
			items, err := s.ListRuns(ctx, in.Limit)
			return runsListOutput{Runs: items}, err
		},
	)
	catalog.Register[runIDInput, contract.RunView](
		cat,
		catalog.Descriptor{
			Name:       "runs.get",
			Summary:    "Get full details and outputs for a generation run",
			Req:        runsR,
			Risk:       catalog.RiskRead,
			Positional: []string{"submissionId"},
			Resource:   runRefFromInput,
		},
		func(ctx context.Context, _ *catalog.CallCtx, in runIDInput) (contract.RunView, error) {
			return s.GetRun(ctx, in.SubmissionID)
		},
	)
	catalog.Register[runIDInput, []contract.RunInputItem](
		cat,
		catalog.Descriptor{
			Name:       "runs.inputs",
			Summary:    "List compiled and uploaded input assets for a generation run",
			Req:        runsR,
			Risk:       catalog.RiskRead,
			Positional: []string{"submissionId"},
			Resource:   runRefFromInput,
		},
		func(ctx context.Context, _ *catalog.CallCtx, in runIDInput) ([]contract.RunInputItem, error) {
			return s.GetRunInputs(ctx, in.SubmissionID)
		},
	)
	catalog.Register[runIDInput, deleteRunOutput](
		cat,
		catalog.Descriptor{
			Name:       "runs.delete",
			Summary:    "Delete a completed or cancelled generation run record",
			Req:        runsW,
			Risk:       catalog.RiskNormal,
			Positional: []string{"submissionId"},
			Resource:   runRefFromInput,
		},
		func(ctx context.Context, _ *catalog.CallCtx, in runIDInput) (deleteRunOutput, error) {
			err := s.DeleteRun(ctx, in.SubmissionID)
			return deleteRunOutput{Deleted: err == nil, SubmissionID: in.SubmissionID}, err
		},
	)
	catalog.Register[listInput, batchesListOutput](
		cat,
		catalog.Descriptor{
			Name:    "batches.list",
			Summary: "List generation batches ordered newest-first",
			Req:     runsR,
			Risk:    catalog.RiskRead,
		},
		func(ctx context.Context, _ *catalog.CallCtx, in listInput) (batchesListOutput, error) {
			items, err := s.ListBatches(ctx, in.Limit)
			return batchesListOutput{Batches: items}, err
		},
	)
	catalog.Register[batchIDInput, contract.BatchView](
		cat,
		catalog.Descriptor{
			Name:       "batches.get",
			Summary:    "Get full details and item statuses for a generation batch",
			Req:        runsR,
			Risk:       catalog.RiskRead,
			Positional: []string{"id"},
			Resource:   batchRefFromInput,
		},
		func(ctx context.Context, _ *catalog.CallCtx, in batchIDInput) (contract.BatchView, error) {
			return s.GetBatch(ctx, in.ID)
		},
	)
}

func (s *Service) resolveTarget(ctx context.Context) (contract.ComputeTarget, error) {
	if s.targets != nil {
		tgt, err := s.targets.ActiveTarget(ctx)
		if err != nil {
			return contract.ComputeTarget{}, err
		}
		if strings.TrimSpace(tgt.BaseURL) != "" {
			tgt.Kind = firstNonEmpty(tgt.Kind, "local")
			tgt.Name = firstNonEmpty(tgt.Name, tgt.Kind)
			return tgt, nil
		}
	}
	prefs := config.DefaultPreferences()
	if s.cfg != nil {
		prefs = s.cfg.Prefs()
	}
	return contract.ComputeTarget{
		ID:      "local",
		Kind:    "local",
		Name:    "Local ComfyUI",
		BaseURL: fmt.Sprintf("http://%s:%d", firstNonEmpty(prefs.Compute.Local.Host, "127.0.0.1"), prefs.Compute.Local.Port),
		Online:  true,
	}, nil
}

func jobKindForTarget(targetKind string) string {
	switch strings.ToLower(strings.TrimSpace(targetKind)) {
	case "colab", "external", "remote", "cloud":
		return contract.JobGenerationRunRemote
	default:
		return contract.JobGenerationRun
	}
}

func (s *Service) readAssetBytes(ctx context.Context, sha256Hex string) ([]byte, error) {
	if s.assets != nil {
		return s.assets.ReadAsset(ctx, sha256Hex)
	}
	if s.blobs != nil {
		rc, err := s.blobs.Open(sha256Hex)
		if err != nil {
			return nil, err
		}
		defer func() { _ = rc.Close() }()
		return io.ReadAll(rc)
	}
	return nil, diag.NewFault(contract.ErrNotFound, "asset storage unavailable for input upload", map[string]any{"sha256": sha256Hex})
}

func (s *Service) ingestAssetBytes(ctx context.Context, data []byte, filename, originKind string) (string, error) {
	if s.assets != nil {
		return s.assets.IngestAsset(ctx, data, filename, originKind)
	}
	if s.blobs != nil {
		sha, _, err := s.blobs.Put(bytes.NewReader(data))
		return sha, err
	}
	return "", diag.NewFault(contract.ErrInternal, "no AssetIngester or store.Blobs configured", nil)
}

func mintID(prefix string) string {
	var b [idRandBytes]byte
	_, _ = rand.Read(b[:])
	return prefix + "_" + hex.EncodeToString(b[:])
}

func formatTS(t time.Time) string {
	return t.UTC().Format(time.RFC3339Nano)
}

func parseTS(s string) time.Time {
	t, _ := time.Parse(time.RFC3339Nano, s)
	return t
}
