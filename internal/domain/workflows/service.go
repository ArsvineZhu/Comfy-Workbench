package workflows

import (
	"comfy-workbench/internal/adapter/llm"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	llmAPIKeySecretName = "llm.api_key"
	workflowsDDL        = `
CREATE TABLE workflow_presets (
	id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	kind TEXT NOT NULL,
	revision TEXT NOT NULL,
	payload_json TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE INDEX idx_workflow_presets_updated_at ON workflow_presets(updated_at DESC);

CREATE TABLE workflow_collections (
	id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	active_scene_id TEXT NOT NULL,
	workflow_name TEXT NOT NULL,
	scene_count INTEGER NOT NULL,
	character_lora TEXT NOT NULL,
	revision TEXT NOT NULL,
	payload_json TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE INDEX idx_workflow_collections_updated_at ON workflow_collections(updated_at DESC);
`
)

func SchemaFragment() store.Fragment {
	return store.Fragment{
		Owner: "workflows",
		DDL:   workflowsDDL,
		Tables: map[string]store.DataClass{
			"workflow_presets":     store.ClassUser,
			"workflow_collections": store.ClassUser,
		},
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
		db:            opts.DB,
		work:          opts.Work,
		cfg:           opts.Config,
		llmClient:     opts.LLM,
		linter:        opts.Linter,
		secrets:       opts.Secrets,
		objectInfo:    opts.ObjectInfo,
		workflowsDir:  opts.WorkflowsDir,
		specs:         specs,
		fileCache:     make(map[string]cachedWorkflowFile),
		workflowsByID: make(map[string]*parsedWorkflow),
	}
	if err := svc.ReloadWorkflows(); err != nil {
		return nil, err
	}
	return svc, nil
}

type collectionSnapshotter struct {
	svc *Service
}

func (s *Service) CollectionSnapshotter() auth.Snapshotter {
	return &collectionSnapshotter{svc: s}
}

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
		s.workflowsByID = wfMap
		s.workflowNames = wfNames
		s.fileCache = nextCache
		s.mu.Unlock()
	}
	return err
}

func (s *Service) ListWorkflows(_ context.Context) ([]contract.WorkflowSummary, error) {
	s.mu.RLock()
	names := append([]string(nil), s.workflowNames...)
	byID := s.workflowsByID
	s.mu.RUnlock()
	out := make([]contract.WorkflowSummary, 0, len(names))
	for _, name := range names {
		if wf := byID[name]; wf != nil {
			metas, modeInputs, outputNodes := extractWorkflowControls(wf, s.specs, nil)
			out = append(out, contract.WorkflowSummary{
				Name:          wf.Name,
				WorkflowID:    wf.WorkflowID,
				HasModes:      wf.HasModes,
				SubgraphCount: wf.SubgraphCount,
				ControlCount:  len(metas),
				ModeInputs:    slices.Clone(modeInputs),
				OutputNodes:   slices.Clone(outputNodes),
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
	return contract.WorkflowDetail{
		Name:        wf.Name,
		Controls:    controls,
		ModeInputs:  slices.Clone(modeInputs),
		OutputNodes: slices.Clone(outputNodes),
	}, nil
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
	return contract.LLMSettingsView{
		Enabled:        prefs.Intelligence.Enabled,
		Endpoint:       prefs.Intelligence.BaseUrl,
		Model:          prefs.Intelligence.Model,
		TimeoutSeconds: prefs.Intelligence.Timeout.Seconds(),
		Temperature:    prefs.Intelligence.Temperature,
		HasAPIKey:      hasKey,
	}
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
