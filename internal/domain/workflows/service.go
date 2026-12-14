package workflows

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"comfy-workbench/internal/adapter/llm"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
)

const (
	llmAPIKeySecretName = "llm.api_key"
	workflowsDDL        = `
CREATE TABLE workflow_presets (id TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT NOT NULL, revision TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX idx_workflow_presets_updated_at ON workflow_presets(updated_at DESC);
CREATE TABLE workflow_collections (id TEXT PRIMARY KEY, title TEXT NOT NULL, active_scene_id TEXT NOT NULL, workflow_name TEXT NOT NULL, scene_count INTEGER NOT NULL, character_lora TEXT NOT NULL, revision TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX idx_workflow_collections_updated_at ON workflow_collections(updated_at DESC);`
)

func SchemaFragment() store.Fragment {
	return store.Fragment{
		Owner:  "workflows",
		DDL:    workflowsDDL,
		Tables: map[string]store.DataClass{"workflow_presets": store.ClassUser, "workflow_collections": store.ClassUser},
	}
}

type PromptLinter interface {
	LintPrompt(ctx context.Context, positive, negative []contract.TagToken) ([]contract.LintDiagnostic, error)
	IsRedactedTag(tag string) bool
}

type SecretStore interface {
	Get(key string) (string, error)
	Set(key, value string) error
	Delete(key string) error
}

type ObjectInfoProvider interface {
	ActiveObjectInfo(ctx context.Context) (map[string]any, error)
}

type Options struct {
	DB           *store.DB
	Work         *work.Engine
	Config       *config.Handle
	LLM          *llm.Client
	Linter       PromptLinter
	Secrets      SecretStore
	ObjectInfo   ObjectInfoProvider
	WorkflowsDir string
}

type workflowFileStatKey struct {
	mtimeNano int64
	size      int64
}

type cachedWorkflowFile struct {
	key    workflowFileStatKey
	parsed *parsedWorkflow
}

type Service struct {
	db            *store.DB
	work          *work.Engine
	cfg           *config.Handle
	llmClient     *llm.Client
	linter        PromptLinter
	secrets       SecretStore
	objectInfo    ObjectInfoProvider
	workflowsDir  string
	specs         *compiledSpecs
	mu            sync.RWMutex
	fileCache     map[string]cachedWorkflowFile
	workflowsByID map[string]*parsedWorkflow
	workflowNames []string
}

func New(opts Options) (*Service, error) {
	if opts.DB == nil || opts.Work == nil {
		return nil, diag.NewFault(contract.ErrInternal, "workflows.New requires non-nil DB and Work", nil)
	}
	specs, err := loadEmbeddedSpecs()
	if err != nil {
		return nil, err
	}
	svc := &Service{
		db: opts.DB, work: opts.Work, cfg: opts.Config, llmClient: opts.LLM,
		linter: opts.Linter, secrets: opts.Secrets, objectInfo: opts.ObjectInfo,
		workflowsDir: opts.WorkflowsDir, specs: specs,
		fileCache:     make(map[string]cachedWorkflowFile),
		workflowsByID: make(map[string]*parsedWorkflow),
	}
	if err := svc.ReloadWorkflows(); err != nil {
		return nil, err
	}
	return svc, nil
}

type collectionSnapshotter struct{ svc *Service }

func (s *Service) CollectionSnapshotter() auth.Snapshotter { return &collectionSnapshotter{svc: s} }

func (cs *collectionSnapshotter) Revision(ctx context.Context, id string) (string, error) {
	stored, err := cs.svc.GetCollection(ctx, id)
	return stored.Revision, err
}

func (cs *collectionSnapshotter) Snapshot(ctx context.Context, id string) (json.RawMessage, error) {
	stored, err := cs.svc.GetCollection(ctx, id)
	if err != nil {
		return nil, err
	}
	return json.Marshal(stored.Collection)
}

func (cs *collectionSnapshotter) Restore(ctx context.Context, id string, snapshot json.RawMessage) error {
	var col contract.PromptCollection
	if err := strictUnmarshalJSON(snapshot, &col); err != nil {
		return err
	}
	col.ID = id
	_, err := cs.svc.SaveCollection(ctx, col, "")
	return err
}

func (s *Service) ReloadWorkflows() error {
	s.mu.RLock()
	prevCache := make(map[string]cachedWorkflowFile, len(s.fileCache))
	for k, v := range s.fileCache {
		prevCache[k] = v
	}
	s.mu.RUnlock()
	wfMap, wfNames, nextCache, err := loadWorkflowsFromDirCached(s.workflowsDir, s.specs, prevCache)
	if err == nil {
		s.mu.Lock()
		s.workflowsByID, s.workflowNames, s.fileCache = wfMap, wfNames, nextCache
		s.mu.Unlock()
	}
	return err
}

func (s *Service) ListWorkflows(_ context.Context) ([]contract.WorkflowSummary, error) {
	s.mu.RLock()
	names, byID := append([]string(nil), s.workflowNames...), s.workflowsByID
	s.mu.RUnlock()
	out := make([]contract.WorkflowSummary, 0, len(names))
	for _, name := range names {
		if wf := byID[name]; wf != nil {
			metas, modeInputs, outputNodes := extractWorkflowControls(wf, s.specs, nil)
			out = append(out, contract.WorkflowSummary{
				Name: wf.Name, WorkflowID: wf.WorkflowID, HasModes: wf.HasModes,
				SubgraphCount: wf.SubgraphCount, ControlCount: len(metas),
				ModeInputs: slices.Clone(modeInputs), OutputNodes: slices.Clone(outputNodes),
			})
		}
	}
	return out, nil
}

func (s *Service) WorkflowDetail(ctx context.Context, name string) (contract.WorkflowDetail, error) {
	wf, err := s.lookupWorkflow(name)
	if err != nil {
		return contract.WorkflowDetail{}, err
	}
	var objInfo map[string]any
	if s.objectInfo != nil {
		objInfo, _ = s.objectInfo.ActiveObjectInfo(ctx)
	}
	metas, modeInputs, outputNodes := extractWorkflowControls(wf, s.specs, objInfo)
	controls := make([]contract.ControlField, len(metas))
	for i, m := range metas {
		cf := m.field
		cf.Default = deepCloneAny(cf.Default)
		cf.Choices = slices.Clone(cf.Choices)
		controls[i] = cf
	}
	return contract.WorkflowDetail{Name: wf.Name, Controls: controls, ModeInputs: slices.Clone(modeInputs), OutputNodes: slices.Clone(outputNodes)}, nil
}

func (s *Service) lookupCachedWorkflow(clean string) (*parsedWorkflow, bool) {
	s.mu.RLock()
	if clean == "" && len(s.workflowNames) > 0 {
		clean = s.workflowNames[0]
	}
	wf := s.workflowsByID[clean]
	if wf == nil && clean != "" {
		wf = s.workflowsByID[strings.TrimSuffix(clean, ".json")]
	}
	if wf == nil || wf.sourcePath == "" {
		s.mu.RUnlock()
		return wf, false
	}
	cached, hasCached := s.fileCache[wf.sourcePath]
	s.mu.RUnlock()
	if !hasCached {
		return wf, false
	}
	st, err := os.Stat(wf.sourcePath)
	if err != nil || st.ModTime().UnixNano() != cached.key.mtimeNano || st.Size() != cached.key.size {
		return nil, true
	}
	return wf, false
}

func (s *Service) lookupWorkflow(name string) (*parsedWorkflow, error) {
	clean := strings.TrimSpace(name)
	wf, stale := s.lookupCachedWorkflow(clean)
	if wf != nil && !stale {
		return wf, nil
	}
	if stale || (wf == nil && strings.TrimSpace(s.workflowsDir) != "") {
		_ = s.ReloadWorkflows()
		wf, _ = s.lookupCachedWorkflow(clean)
		if wf != nil {
			return wf, nil
		}
	}
	s.mu.RLock()
	hasAny := len(s.workflowNames) > 0
	s.mu.RUnlock()
	if clean == "" && !hasAny {
		return nil, diag.NewFault(contract.ErrNotFound, "no workflows loaded", nil)
	}
	if filepath.Ext(clean) == "" && strings.TrimSpace(s.workflowsDir) != "" {
		cand := filepath.Join(s.workflowsDir, clean+".json")
		if _, err := os.Stat(cand); err == nil {
			_ = s.ReloadWorkflows()
			if wf2, _ := s.lookupCachedWorkflow(clean); wf2 != nil {
				return wf2, nil
			}
		}
	}
	return nil, diag.NewFault(contract.ErrNotFound, fmt.Sprintf("workflow %q not found", name), map[string]any{"workflow": name})
}

type LLMSettingsUpdateInput struct {
	Enabled        *bool    `json:"enabled,omitempty"`
	Endpoint       *string  `json:"endpoint,omitempty"`
	Model          *string  `json:"model,omitempty"`
	TimeoutSeconds *float64 `json:"timeoutSeconds,omitempty"`
	Temperature    *float64 `json:"temperature,omitempty"`
	APIKey         *string  `json:"apiKey,omitempty"`
	ClearAPIKey    bool     `json:"clearApiKey,omitempty"`
}

func (s *Service) GetLLMSettings() contract.LLMSettingsView {
	prefs := config.DefaultPreferences()
	if s.cfg != nil {
		prefs = s.cfg.Prefs()
	}
	hasKey := false
	if s.secrets != nil {
		if val, err := s.secrets.Get(llmAPIKeySecretName); err == nil && strings.TrimSpace(val) != "" {
			hasKey = true
		}
	}
	return contract.LLMSettingsView{Enabled: prefs.Intelligence.Enabled, Endpoint: prefs.Intelligence.BaseUrl, Model: prefs.Intelligence.Model, TimeoutSeconds: prefs.Intelligence.Timeout.Seconds(), Temperature: prefs.Intelligence.Temperature, HasAPIKey: hasKey}
}

func (s *Service) UpdateLLMSettings(ctx context.Context, isOwner bool, in LLMSettingsUpdateInput) (contract.LLMSettingsView, error) {
	if s.cfg != nil {
		type kv struct {
			key string
			val any
		}
		var updates []kv
		if in.Enabled != nil {
			updates = append(updates, kv{"intelligence.enabled", *in.Enabled})
		}
		if in.Endpoint != nil {
			updates = append(updates, kv{"intelligence.baseUrl", strings.TrimSpace(*in.Endpoint)})
		}
		if in.Model != nil {
			updates = append(updates, kv{"intelligence.model", strings.TrimSpace(*in.Model)})
		}
		if in.TimeoutSeconds != nil {
			updates = append(updates, kv{"intelligence.timeout", time.Duration(*in.TimeoutSeconds * float64(time.Second))})
		}
		if in.Temperature != nil {
			updates = append(updates, kv{"intelligence.temperature", *in.Temperature})
		}
		for _, u := range updates {
			if _, err := s.cfg.Set(ctx, isOwner, u.key, u.val); err != nil {
				return contract.LLMSettingsView{}, err
			}
		}
	}
	if s.secrets != nil {
		if in.ClearAPIKey || (in.APIKey != nil && strings.TrimSpace(*in.APIKey) == "") {
			if err := s.secrets.Delete(llmAPIKeySecretName); err != nil {
				return contract.LLMSettingsView{}, err
			}
		} else if in.APIKey != nil {
			if err := s.secrets.Set(llmAPIKeySecretName, strings.TrimSpace(*in.APIKey)); err != nil {
				return contract.LLMSettingsView{}, err
			}
		}
	}
	return s.GetLLMSettings(), nil
}

func (s *Service) TestLLMConnection(ctx context.Context, endpointOverride, apiKeyOverride, modelOverride string) (string, error) {
	if s.llmClient == nil {
		return "", diag.NewFault(contract.ErrWorkerUnavailable, "llm client is not configured", nil)
	}
	endpoint, apiKey, model, timeout, _ := s.resolveLLMRuntimeParams(endpointOverride, apiKeyOverride, modelOverride)
	if timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}
	return s.llmClient.TestConnection(ctx, endpoint, apiKey, model)
}

func (s *Service) SceneToTags(ctx context.Context, description string, candidates []string, endpointOverride, modelOverride string) (contract.SceneTagGroups, error) {
	if s.llmClient == nil {
		return contract.SceneTagGroups{}, diag.NewFault(contract.ErrWorkerUnavailable, "llm client is not configured", nil)
	}
	prefs := config.DefaultPreferences()
	if s.cfg != nil {
		prefs = s.cfg.Prefs()
	}
	if !prefs.Intelligence.Enabled && strings.TrimSpace(endpointOverride) == "" {
		return contract.SceneTagGroups{}, diag.NewFault(contract.ErrValidation, "scene expansion intelligence is disabled in settings", nil)
	}
	endpoint, apiKey, model, timeout, temp := s.resolveLLMRuntimeParams(endpointOverride, "", modelOverride)
	if timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}
	return s.llmClient.WithTemperature(temp).SceneToTags(ctx, endpoint, apiKey, model, description, candidates)
}

func (s *Service) resolveLLMRuntimeParams(endpointOverride, apiKeyOverride, modelOverride string) (string, string, string, time.Duration, float64) {
	prefs := config.DefaultPreferences()
	if s.cfg != nil {
		prefs = s.cfg.Prefs()
	}
	apiKey := strings.TrimSpace(apiKeyOverride)
	if apiKey == "" && s.secrets != nil {
		if v, err := s.secrets.Get(llmAPIKeySecretName); err == nil {
			apiKey = strings.TrimSpace(v)
		}
	}
	return firstStr(endpointOverride, prefs.Intelligence.BaseUrl), apiKey, firstStr(modelOverride, prefs.Intelligence.Model), prefs.Intelligence.Timeout, prefs.Intelligence.Temperature
}

func firstStr(vals ...string) string {
	for _, v := range vals {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}

type emptyInput struct{}
type deleteAck struct {
	Deleted bool   `json:"deleted"`
	ID      string `json:"id"`
}
type normalizePromptInput struct {
	Prompt         map[string]any `json:"prompt"`
	PartialTargets []string       `json:"partialTargets,omitempty"`
}

type workflowNameInput struct {
	Name string `json:"name"`
}
type workflowsListOutput struct {
	Workflows []contract.WorkflowSummary `json:"workflows"`
}
type presetsListOutput struct {
	Presets []contract.StoredPreset `json:"presets"`
}
type idInput struct {
	ID string `json:"id"`
}
type savePresetInput struct {
	Preset           contract.PromptBasePreset `json:"preset"`
	ExpectedRevision string                    `json:"expectedRevision,omitempty"`
}
type collectionsListOutput struct {
	Collections []contract.CollectionSummary `json:"collections"`
}
type saveCollectionInput struct {
	Collection       contract.PromptCollection `json:"collection"`
	ExpectedRevision string                    `json:"expectedRevision,omitempty"`
}
type exportCollectionsInput struct {
	IDs []string `json:"ids,omitempty"`
}
type importCollectionsInput struct {
	Bundle contract.CollectionBundle `json:"bundle"`
}
type importCollectionsOutput struct {
	Collections []contract.StoredCollection `json:"collections"`
}
type sceneCompileInput struct {
	CollectionID string `json:"collectionId"`
	SceneID      string `json:"sceneId,omitempty"`
	RedactNSFW   bool   `json:"redactNsfw,omitempty"`
}
type sceneToTagsInput struct {
	Description string   `json:"description"`
	Candidates  []string `json:"candidates,omitempty"`
	Endpoint    string   `json:"endpoint,omitempty"`
	Model       string   `json:"model,omitempty"`
}
type llmTestInput struct {
	Endpoint string `json:"endpoint,omitempty"`
	APIKey   string `json:"apiKey,omitempty"`
	Model    string `json:"model,omitempty"`
}
type llmTestOutput struct {
	OK    bool   `json:"ok"`
	Model string `json:"model"`
}

func collectionRef(id string) *contract.ResourceRef {
	if id == "" {
		return nil
	}
	return &contract.ResourceRef{Kind: contract.ResCollection, ID: id}
}

func (s *Service) RegisterOps(cat *catalog.Catalog) {
	studioR, studioW := auth.Area(contract.AreaStudio, contract.PermRead), auth.Area(contract.AreaStudio, contract.PermWrite)
	catalog.Register[emptyInput, workflowsListOutput](cat, catalog.Descriptor{Name: "workflows.list", Summary: "List managed ComfyUI workflow definitions", Req: auth.Metadata(), Risk: catalog.RiskRead},
		func(ctx context.Context, _ *catalog.CallCtx, _ emptyInput) (workflowsListOutput, error) {
			items, err := s.ListWorkflows(ctx)
			return workflowsListOutput{Workflows: items}, err
		})
	catalog.Register[normalizePromptInput, map[string]any](cat, catalog.Descriptor{Name: "workflows.normalizePrompt", Summary: "Fold workflow mode switches and prune inactive ComfyUI prompt branches", Req: studioR, Risk: catalog.RiskRead},
		func(_ context.Context, _ *catalog.CallCtx, in normalizePromptInput) (map[string]any, error) {
			return NormalizeProductionPrompt(in.Prompt, in.PartialTargets)
		})
	catalog.Register[workflowNameInput, contract.WorkflowDetail](cat, catalog.Descriptor{Name: "workflows.detail", Summary: "Inspect flattened workflow controls, mode toggles, and output nodes", Req: auth.Metadata(), Risk: catalog.RiskRead, Positional: []string{"name"}},
		func(ctx context.Context, _ *catalog.CallCtx, in workflowNameInput) (contract.WorkflowDetail, error) {
			return s.WorkflowDetail(ctx, in.Name)
		})
	catalog.Register[contract.WorkflowCompileRequest, contract.CompiledWorkflowPlan](cat, catalog.Descriptor{Name: "workflows.compile", Summary: "Compile a workflow and scene overrides into a pruned ComfyUI API prompt graph", Req: studioR, Risk: catalog.RiskRead, Resource: func(in any) *contract.ResourceRef {
		return collectionRef(in.(contract.WorkflowCompileRequest).CollectionID)
	}},
		func(ctx context.Context, _ *catalog.CallCtx, in contract.WorkflowCompileRequest) (contract.CompiledWorkflowPlan, error) {
			return s.CompileWorkflow(ctx, in)
		})
	catalog.Register[PreviewCompileInput, contract.PreviewCompileOutput](cat, catalog.Descriptor{Name: "scene.previewCompile", Summary: "Compile 3-layer prompt inheritance, token provenance, effective controls, and lint diagnostics", Req: studioR, Risk: catalog.RiskRead, Resource: func(in any) *contract.ResourceRef { return collectionRef(in.(PreviewCompileInput).CollectionID) }},
		func(ctx context.Context, x *catalog.CallCtx, in PreviewCompileInput) (contract.PreviewCompileOutput, error) {
			return s.PreviewCompile(ctx, x.Access, in)
		})
	catalog.Register[sceneCompileInput, contract.PreviewCompileOutput](cat, catalog.Descriptor{Name: "scene.compile", Summary: "Compile a persisted scene inside a collection", Req: studioR, Risk: catalog.RiskRead, Positional: []string{"collectionId", "sceneId"}, Resource: func(in any) *contract.ResourceRef { return collectionRef(in.(sceneCompileInput).CollectionID) }},
		func(ctx context.Context, x *catalog.CallCtx, in sceneCompileInput) (contract.PreviewCompileOutput, error) {
			return s.PreviewCompile(ctx, x.Access, PreviewCompileInput{CollectionID: in.CollectionID, SceneID: in.SceneID, RedactNSFW: in.RedactNSFW})
		})
	catalog.Register[emptyInput, presetsListOutput](cat, catalog.Descriptor{Name: "presets.list", Summary: "List base prompt presets", Req: studioR, Risk: catalog.RiskRead},
		func(ctx context.Context, _ *catalog.CallCtx, _ emptyInput) (presetsListOutput, error) {
			items, err := s.ListPresets(ctx)
			return presetsListOutput{Presets: items}, err
		})
	catalog.Register[idInput, contract.StoredPreset](cat, catalog.Descriptor{Name: "presets.get", Summary: "Get a base prompt preset by ID", Req: studioR, Risk: catalog.RiskRead, Positional: []string{"id"}},
		func(ctx context.Context, _ *catalog.CallCtx, in idInput) (contract.StoredPreset, error) {
			return s.GetPreset(ctx, in.ID)
		})
	catalog.Register[savePresetInput, contract.StoredPreset](cat, catalog.Descriptor{Name: "presets.save", Summary: "Create or update a base prompt preset with optimistic revision concurrency", Req: studioW, Risk: catalog.RiskNormal},
		func(ctx context.Context, _ *catalog.CallCtx, in savePresetInput) (contract.StoredPreset, error) {
			return s.SavePreset(ctx, in.Preset, in.ExpectedRevision)
		})
	catalog.Register[idInput, deleteAck](cat, catalog.Descriptor{Name: "presets.delete", Summary: "Delete a base prompt preset by ID", Req: studioW, Risk: catalog.RiskNormal, Positional: []string{"id"}},
		func(ctx context.Context, _ *catalog.CallCtx, in idInput) (deleteAck, error) {
			err := s.DeletePreset(ctx, in.ID)
			return deleteAck{Deleted: err == nil, ID: in.ID}, err
		})
	catalog.Register[emptyInput, collectionsListOutput](cat, catalog.Descriptor{Name: "collections.list", Summary: "List prompt collections", Req: studioR, Risk: catalog.RiskRead},
		func(ctx context.Context, _ *catalog.CallCtx, _ emptyInput) (collectionsListOutput, error) {
			items, err := s.ListCollections(ctx)
			return collectionsListOutput{Collections: items}, err
		})
	catalog.Register[idInput, contract.StoredCollection](cat, catalog.Descriptor{Name: "collections.get", Summary: "Get a prompt collection by ID", Req: studioR, Risk: catalog.RiskRead, Positional: []string{"id"}, Resource: func(in any) *contract.ResourceRef { return collectionRef(in.(idInput).ID) }},
		func(ctx context.Context, _ *catalog.CallCtx, in idInput) (contract.StoredCollection, error) {
			return s.GetCollection(ctx, in.ID)
		})
	catalog.Register[saveCollectionInput, contract.StoredCollection](cat, catalog.Descriptor{Name: "collections.save", Summary: "Create or update a prompt collection with optimistic revision concurrency", Req: studioW, Risk: catalog.RiskNormal, Resource: func(in any) *contract.ResourceRef { return collectionRef(in.(saveCollectionInput).Collection.ID) }},
		func(ctx context.Context, _ *catalog.CallCtx, in saveCollectionInput) (contract.StoredCollection, error) {
			return s.SaveCollection(ctx, in.Collection, in.ExpectedRevision)
		})
	catalog.Register[idInput, deleteAck](cat, catalog.Descriptor{Name: "collections.delete", Summary: "Delete a prompt collection by ID", Req: studioW, Risk: catalog.RiskNormal, Positional: []string{"id"}, Resource: func(in any) *contract.ResourceRef { return collectionRef(in.(idInput).ID) }},
		func(ctx context.Context, _ *catalog.CallCtx, in idInput) (deleteAck, error) {
			err := s.DeleteCollection(ctx, in.ID)
			return deleteAck{Deleted: err == nil, ID: in.ID}, err
		})
	catalog.Register[exportCollectionsInput, contract.CollectionBundle](cat, catalog.Descriptor{Name: "collections.export", Summary: "Export prompt collections and referenced presets as a versionless bundle", Req: studioR, Risk: catalog.RiskRead},
		func(ctx context.Context, _ *catalog.CallCtx, in exportCollectionsInput) (contract.CollectionBundle, error) {
			return s.ExportCollections(ctx, in.IDs)
		})
	catalog.Register[importCollectionsInput, importCollectionsOutput](cat, catalog.Descriptor{Name: "collections.import", Summary: "Import a versionless collection bundle", Req: studioW, Risk: catalog.RiskNormal},
		func(ctx context.Context, _ *catalog.CallCtx, in importCollectionsInput) (importCollectionsOutput, error) {
			raw, err := json.Marshal(in.Bundle)
			if err != nil {
				return importCollectionsOutput{}, err
			}
			cols, err := s.ImportCollections(ctx, raw)
			return importCollectionsOutput{Collections: cols}, err
		})
	catalog.Register[PatchSceneTagsInput, contract.StoredCollection](cat, catalog.Descriptor{
		Name: "collections.patchSceneTags", Summary: "Patch scene positive, negative, or wardrobe tags within a collection",
		Req: studioW, Risk: catalog.RiskNormal, Resource: func(in any) *contract.ResourceRef { return collectionRef(in.(PatchSceneTagsInput).CollectionID) },
		Proposable: &catalog.ProposableSpec{
			Title: func(in any) string {
				r := in.(PatchSceneTagsInput)
				return fmt.Sprintf("Patch scene %s tags in %s", r.SceneID, r.CollectionID)
			},
			Summary: func(in any) string {
				r := in.(PatchSceneTagsInput)
				return fmt.Sprintf("+%d/-%d positive, +%d/-%d negative tags on scene %s", len(r.AddPositive), len(r.RemovePositive), len(r.AddNegative), len(r.RemoveNegative), r.SceneID)
			},
		},
	}, func(ctx context.Context, _ *catalog.CallCtx, in PatchSceneTagsInput) (contract.StoredCollection, error) {
		return s.PatchSceneTags(ctx, in)
	})
	catalog.Register[sceneToTagsInput, contract.SceneTagGroups](cat, catalog.Descriptor{Name: "studio.sceneToTags", Summary: "Expand a natural-language scene description into structured Danbooru tag groups", Req: studioW, Risk: catalog.RiskNormal},
		func(ctx context.Context, _ *catalog.CallCtx, in sceneToTagsInput) (contract.SceneTagGroups, error) {
			return s.SceneToTags(ctx, in.Description, in.Candidates, in.Endpoint, in.Model)
		})
	catalog.Register[emptyInput, contract.LLMSettingsView](cat, catalog.Descriptor{Name: "llm.settings.get", Summary: "Read current OpenAI-compatible LLM scene expansion settings", Req: auth.Area(contract.AreaSettings, contract.PermRead), Risk: catalog.RiskRead},
		func(_ context.Context, _ *catalog.CallCtx, _ emptyInput) (contract.LLMSettingsView, error) {
			return s.GetLLMSettings(), nil
		})
	catalog.Register[LLMSettingsUpdateInput, contract.LLMSettingsView](cat, catalog.Descriptor{Name: "llm.settings.update", Summary: "Update OpenAI-compatible LLM settings and store API key in keyring", Req: auth.OwnerOnly(), Risk: catalog.RiskNormal},
		func(ctx context.Context, x *catalog.CallCtx, in LLMSettingsUpdateInput) (contract.LLMSettingsView, error) {
			return s.UpdateLLMSettings(ctx, x.Access.IsOwner(), in)
		})
	catalog.Register[llmTestInput, llmTestOutput](cat, catalog.Descriptor{Name: "llm.testConnection", Summary: "Verify connectivity and authentication against the OpenAI-compatible LLM endpoint", Req: auth.OwnerOnly(), Risk: catalog.RiskNormal},
		func(ctx context.Context, _ *catalog.CallCtx, in llmTestInput) (llmTestOutput, error) {
			model, err := s.TestLLMConnection(ctx, in.Endpoint, in.APIKey, in.Model)
			return llmTestOutput{OK: err == nil, Model: model}, err
		})
}
