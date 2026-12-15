package workflows

import (
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/contract"
	"context"
	"encoding/json"
	"fmt"
)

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
	studioR := auth.Area(contract.AreaStudio, contract.PermRead)
	studioW := auth.Area(contract.AreaStudio, contract.PermWrite)
	catalog.Register[emptyInput, workflowsListOutput](
		cat,
		catalog.Descriptor{
			Name:    "workflows.list",
			Summary: "List managed ComfyUI workflow definitions",
			Req:     auth.Metadata(),
			Risk:    catalog.RiskRead,
		},
		func(ctx context.Context, _ *catalog.CallCtx, _ emptyInput) (workflowsListOutput, error) {
			items, err := s.ListWorkflows(ctx)
			return workflowsListOutput{Workflows: items}, err
		},
	)
	catalog.Register[normalizePromptInput, map[string]any](
		cat,
		catalog.Descriptor{
			Name:    "workflows.normalizePrompt",
			Summary: "Fold workflow mode switches and prune inactive ComfyUI prompt branches",
			Req:     studioR,
			Risk:    catalog.RiskRead,
		},
		func(_ context.Context, _ *catalog.CallCtx, in normalizePromptInput) (map[string]any, error) {
			return NormalizeProductionPrompt(in.Prompt, in.PartialTargets)
		},
	)
	catalog.Register[workflowNameInput, contract.WorkflowDetail](
		cat,
		catalog.Descriptor{
			Name:       "workflows.detail",
			Summary:    "Inspect flattened workflow controls, mode toggles, and output nodes",
			Req:        auth.Metadata(),
			Risk:       catalog.RiskRead,
			Positional: []string{"name"},
		},
		func(ctx context.Context, _ *catalog.CallCtx, in workflowNameInput) (contract.WorkflowDetail, error) {
			return s.WorkflowDetail(ctx, in.Name)
		},
	)
	catalog.Register[contract.WorkflowCompileRequest, contract.CompiledWorkflowPlan](
		cat,
		catalog.Descriptor{
			Name:    "workflows.compile",
			Summary: "Compile a workflow and scene overrides into a pruned ComfyUI API prompt graph",
			Req:     studioR,
			Risk:    catalog.RiskRead,
			Resource: func(in any) *contract.ResourceRef {
				return collectionRef(in.(contract.WorkflowCompileRequest).CollectionID)
			},
		},
		func(ctx context.Context, _ *catalog.CallCtx, in contract.WorkflowCompileRequest) (contract.CompiledWorkflowPlan, error) {
			return s.CompileWorkflow(ctx, in)
		},
	)
	catalog.Register[PreviewCompileInput, contract.PreviewCompileOutput](
		cat,
		catalog.Descriptor{
			Name:     "scene.previewCompile",
			Summary:  "Compile 3-layer prompt inheritance, token provenance, effective controls, and lint diagnostics",
			Req:      studioR,
			Risk:     catalog.RiskRead,
			Resource: func(in any) *contract.ResourceRef { return collectionRef(in.(PreviewCompileInput).CollectionID) },
		},
		func(ctx context.Context, x *catalog.CallCtx, in PreviewCompileInput) (contract.PreviewCompileOutput, error) {
			return s.PreviewCompile(ctx, x.Access, in)
		},
	)
	catalog.Register[sceneCompileInput, contract.PreviewCompileOutput](
		cat,
		catalog.Descriptor{
			Name:       "scene.compile",
			Summary:    "Compile a persisted scene inside a collection",
			Req:        studioR,
			Risk:       catalog.RiskRead,
			Positional: []string{"collectionId", "sceneId"},
			Resource:   func(in any) *contract.ResourceRef { return collectionRef(in.(sceneCompileInput).CollectionID) },
		},
		func(ctx context.Context, x *catalog.CallCtx, in sceneCompileInput) (contract.PreviewCompileOutput, error) {
			return s.PreviewCompile(ctx, x.Access, PreviewCompileInput{
				CollectionID: in.CollectionID,
				SceneID:      in.SceneID,
				RedactNSFW:   in.RedactNSFW,
			})
		},
	)
	catalog.Register[emptyInput, presetsListOutput](
		cat,
		catalog.Descriptor{
			Name:    "presets.list",
			Summary: "List base prompt presets",
			Req:     studioR,
			Risk:    catalog.RiskRead,
		},
		func(ctx context.Context, _ *catalog.CallCtx, _ emptyInput) (presetsListOutput, error) {
			items, err := s.ListPresets(ctx)
			return presetsListOutput{Presets: items}, err
		},
	)
	catalog.Register[idInput, contract.StoredPreset](
		cat,
		catalog.Descriptor{
			Name:       "presets.get",
			Summary:    "Get a base prompt preset by ID",
			Req:        studioR,
			Risk:       catalog.RiskRead,
			Positional: []string{"id"},
		},
		func(ctx context.Context, _ *catalog.CallCtx, in idInput) (contract.StoredPreset, error) {
			return s.GetPreset(ctx, in.ID)
		},
	)
	catalog.Register[savePresetInput, contract.StoredPreset](
		cat,
		catalog.Descriptor{
			Name:    "presets.save",
			Summary: "Create or update a base prompt preset with optimistic revision concurrency",
			Req:     studioW,
			Risk:    catalog.RiskNormal,
		},
		func(ctx context.Context, _ *catalog.CallCtx, in savePresetInput) (contract.StoredPreset, error) {
			return s.SavePreset(ctx, in.Preset, in.ExpectedRevision)
		},
	)
	catalog.Register[idInput, deleteAck](
		cat,
		catalog.Descriptor{
			Name:       "presets.delete",
			Summary:    "Delete a base prompt preset by ID",
			Req:        studioW,
			Risk:       catalog.RiskNormal,
			Positional: []string{"id"},
		},
		func(ctx context.Context, _ *catalog.CallCtx, in idInput) (deleteAck, error) {
			err := s.DeletePreset(ctx, in.ID)
			return deleteAck{Deleted: err == nil, ID: in.ID}, err
		},
	)
	catalog.Register[emptyInput, collectionsListOutput](
		cat,
		catalog.Descriptor{
			Name:    "collections.list",
			Summary: "List prompt collections",
			Req:     studioR,
			Risk:    catalog.RiskRead,
		},
		func(ctx context.Context, _ *catalog.CallCtx, _ emptyInput) (collectionsListOutput, error) {
			items, err := s.ListCollections(ctx)
			return collectionsListOutput{Collections: items}, err
		},
	)
	catalog.Register[idInput, contract.StoredCollection](
		cat,
		catalog.Descriptor{
			Name:       "collections.get",
			Summary:    "Get a prompt collection by ID",
			Req:        studioR,
			Risk:       catalog.RiskRead,
			Positional: []string{"id"},
			Resource:   func(in any) *contract.ResourceRef { return collectionRef(in.(idInput).ID) },
		},
		func(ctx context.Context, _ *catalog.CallCtx, in idInput) (contract.StoredCollection, error) {
			return s.GetCollection(ctx, in.ID)
		},
	)
	catalog.Register[saveCollectionInput, contract.StoredCollection](
		cat,
		catalog.Descriptor{
			Name:     "collections.save",
			Summary:  "Create or update a prompt collection with optimistic revision concurrency",
			Req:      studioW,
			Risk:     catalog.RiskNormal,
			Resource: func(in any) *contract.ResourceRef { return collectionRef(in.(saveCollectionInput).Collection.ID) },
		},
		func(ctx context.Context, _ *catalog.CallCtx, in saveCollectionInput) (contract.StoredCollection, error) {
			return s.SaveCollection(ctx, in.Collection, in.ExpectedRevision)
		},
	)
	catalog.Register[idInput, deleteAck](
		cat,
		catalog.Descriptor{
			Name:       "collections.delete",
			Summary:    "Delete a prompt collection by ID",
			Req:        studioW,
			Risk:       catalog.RiskNormal,
			Positional: []string{"id"},
			Resource:   func(in any) *contract.ResourceRef { return collectionRef(in.(idInput).ID) },
		},
		func(ctx context.Context, _ *catalog.CallCtx, in idInput) (deleteAck, error) {
			err := s.DeleteCollection(ctx, in.ID)
			return deleteAck{Deleted: err == nil, ID: in.ID}, err
		},
	)
	catalog.Register[exportCollectionsInput, contract.CollectionBundle](
		cat,
		catalog.Descriptor{
			Name:    "collections.export",
			Summary: "Export prompt collections and referenced presets as a versionless bundle",
			Req:     studioR,
			Risk:    catalog.RiskRead,
		},
		func(ctx context.Context, _ *catalog.CallCtx, in exportCollectionsInput) (contract.CollectionBundle, error) {
			return s.ExportCollections(ctx, in.IDs)
		},
	)
	catalog.Register[importCollectionsInput, importCollectionsOutput](
		cat,
		catalog.Descriptor{
			Name:    "collections.import",
			Summary: "Import a versionless collection bundle",
			Req:     studioW,
			Risk:    catalog.RiskNormal,
		},
		func(ctx context.Context, _ *catalog.CallCtx, in importCollectionsInput) (importCollectionsOutput, error) {
			raw, err := json.Marshal(in.Bundle)
			if err != nil {
				return importCollectionsOutput{}, err
			}
			cols, err := s.ImportCollections(ctx, raw)
			return importCollectionsOutput{Collections: cols}, err
		},
	)
	catalog.Register[PatchSceneTagsInput, contract.StoredCollection](
		cat,
		catalog.Descriptor{
			Name:     "collections.patchSceneTags",
			Summary:  "Patch scene positive, negative, or wardrobe tags within a collection",
			Req:      studioW,
			Risk:     catalog.RiskNormal,
			Resource: func(in any) *contract.ResourceRef { return collectionRef(in.(PatchSceneTagsInput).CollectionID) },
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
		},
		func(ctx context.Context, _ *catalog.CallCtx, in PatchSceneTagsInput) (contract.StoredCollection, error) {
			return s.PatchSceneTags(ctx, in)
		},
	)
	catalog.Register[sceneToTagsInput, contract.SceneTagGroups](
		cat,
		catalog.Descriptor{
			Name:    "studio.sceneToTags",
			Summary: "Expand a natural-language scene description into structured Danbooru tag groups",
			Req:     studioW,
			Risk:    catalog.RiskNormal,
		},
		func(ctx context.Context, _ *catalog.CallCtx, in sceneToTagsInput) (contract.SceneTagGroups, error) {
			return s.SceneToTags(ctx, in.Description, in.Candidates, in.Endpoint, in.Model)
		},
	)
	catalog.Register[emptyInput, contract.LLMSettingsView](
		cat,
		catalog.Descriptor{
			Name:    "llm.settings.get",
			Summary: "Read current OpenAI-compatible LLM scene expansion settings",
			Req:     auth.Area(contract.AreaSettings, contract.PermRead),
			Risk:    catalog.RiskRead,
		},
		func(_ context.Context, _ *catalog.CallCtx, _ emptyInput) (contract.LLMSettingsView, error) {
			return s.GetLLMSettings(), nil
		},
	)
	catalog.Register[LLMSettingsUpdateInput, contract.LLMSettingsView](
		cat,
		catalog.Descriptor{
			Name:    "llm.settings.update",
			Summary: "Update OpenAI-compatible LLM settings and store API key in keyring",
			Req:     auth.OwnerOnly(),
			Risk:    catalog.RiskNormal,
		},
		func(ctx context.Context, x *catalog.CallCtx, in LLMSettingsUpdateInput) (contract.LLMSettingsView, error) {
			return s.UpdateLLMSettings(ctx, x.Access.IsOwner(), in)
		},
	)
	catalog.Register[llmTestInput, llmTestOutput](
		cat,
		catalog.Descriptor{
			Name:    "llm.testConnection",
			Summary: "Verify connectivity and authentication against the OpenAI-compatible LLM endpoint",
			Req:     auth.OwnerOnly(),
			Risk:    catalog.RiskNormal,
		},
		func(ctx context.Context, _ *catalog.CallCtx, in llmTestInput) (llmTestOutput, error) {
			model, err := s.TestLLMConnection(ctx, in.Endpoint, in.APIKey, in.Model)
			return llmTestOutput{OK: err == nil, Model: model}, err
		},
	)
}
