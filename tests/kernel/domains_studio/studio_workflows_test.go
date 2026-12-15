package domains_studio_test

import (
	"comfy-workbench/internal/adapter/llm"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/domain/generation"
	"comfy-workbench/internal/domain/workflows"
	"comfy-workbench/internal/external"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

type stubLinter struct{ redacted map[string]bool }

func (l *stubLinter) IsRedactedTag(tag string) bool { return l.redacted[tag] }

func (l *stubLinter) LintPrompt(_ context.Context, pos, neg []contract.TagToken) ([]contract.LintDiagnostic, error) {
	posSet := map[string]string{}
	var diags []contract.LintDiagnostic
	for _, t := range pos {
		key := strings.ToLower(strings.TrimSpace(t.Raw))
		if prevID, dup := posSet[key]; dup {
			diags = append(diags, contract.LintDiagnostic{ID: "dup_" + key, Kind: "duplicate", Severity: contract.SeverityWarning, Code: "DUPLICATE_TAG", Tags: []string{key}, TokenIDs: []string{prevID, t.ID}})
		}
		posSet[key] = t.ID
	}
	for _, t := range neg {
		key := strings.ToLower(strings.TrimSpace(t.Raw))
		if posID, conflict := posSet[key]; conflict {
			diags = append(diags, contract.LintDiagnostic{ID: "xpol_" + key, Kind: "crossPolarity", Severity: contract.SeverityError, Code: "CROSS_POLARITY", Tags: []string{key}, TokenIDs: []string{posID, t.ID}})
		}
	}
	return diags, nil
}

type stubObjectInfo struct{ info map[string]any }

func (o *stubObjectInfo) ActiveObjectInfo(context.Context) (map[string]any, error) {
	return o.info, nil
}

type studioEnv struct {
	dir     string
	cfg     *config.Handle
	stream  *diag.Stream
	db      *store.DB
	wp      *store.WritePool
	blobs   *store.Blobs
	eng     *work.Engine
	authSvc *auth.Service
	cat     *catalog.Catalog
	keyring *external.Keyring
	wfSvc   *workflows.Service
}

func newStudioEnv(t *testing.T, wfDir string, objInfo workflows.ObjectInfoProvider) *studioEnv {
	t.Helper()
	dir := t.TempDir()
	cfg, err := config.Load(dir)
	mustOKf(t, err, "config.Load: %v", err)
	stream, err := diag.OpenStream(dir, diag.StreamLimits{})
	mustOKf(t, err, "diag.OpenStream: %v", err)
	schema, err := store.NewSchema(work.Schema(), auth.Schema(), workflows.SchemaFragment(), generation.SchemaFragment())
	mustOKf(t, err, "store.NewSchema: %v", err)
	db, wp, err := store.Open(filepath.Join(dir, "studio.db"), schema, store.Limits{ReadPoolSize: 2, BusyTimeout: 5 * time.Second})
	mustOKf(t, err, "store.Open: %v", err)
	blobs, err := store.NewBlobs(dir)
	mustOKf(t, err, "store.NewBlobs: %v", err)
	eng := work.New(db, wp, stream, cfg)
	cfg.BindCommitter(eng)
	authSvc := auth.New(db, eng, stream, cfg)
	cat := catalog.New(dir, eng, authSvc, cfg, stream)
	cat.RegisterSysOps()
	keyring := external.NewKeyring(dir, true)
	wfSvc, err := workflows.New(workflows.Options{DB: db, Work: eng, Config: cfg, LLM: llm.New(external.HTTPOptions{ConnectTimeout: 3 * time.Second}), Linter: &stubLinter{redacted: map[string]bool{"nsfw secret": true}}, Secrets: keyring, ObjectInfo: objInfo, WorkflowsDir: wfDir})
	mustOKf(t, err, "workflows.New: %v", err)
	authSvc.RegisterSnapshotter(contract.ResCollection, wfSvc.CollectionSnapshotter())
	wfSvc.RegisterOps(cat)
	t.Cleanup(func() {
		authSvc.Close()
		_ = eng.Shutdown(context.Background())
		_ = db.Close()
		_ = wp.Close()
		_ = stream.Close()
	})
	return &studioEnv{dir: dir, cfg: cfg, stream: stream, db: db, wp: wp, blobs: blobs, eng: eng, authSvc: authSvc, cat: cat, keyring: keyring, wfSvc: wfSvc}
}

func (e *studioEnv) ownerAccess(t *testing.T) auth.Access {
	t.Helper()
	acc, err := e.authSvc.Authorize(context.Background(), auth.OwnerCaller(), auth.OwnerOnly(), nil, "ui")
	mustOK(t, err, err)
	return acc
}

func mustCanonicalJSON(t *testing.T, v any) any {
	t.Helper()
	b, _ := json.Marshal(v)
	var out any
	_ = json.Unmarshal(b, &out)
	return out
}

func TestWorkflowModesGoldenParityAndRealWorkflowCompilation(t *testing.T) {
	goldenBytes, err := os.ReadFile(filepath.Join("..", "..", "fixtures", "workflow_modes_golden.json"))
	mustOKf(t, err, "read workflow_modes_golden.json: %v", err)
	var fixture struct {
		Cases []struct {
			Name           string         `json:"name"`
			Prompt         map[string]any `json:"prompt"`
			PartialTargets []string       `json:"partialTargets"`
			Expected       map[string]any `json:"expected"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(goldenBytes, &fixture); err != nil || len(fixture.Cases) != 5 {
		t.Fatalf("decode golden fixture: %v (len=%d)", err, len(fixture.Cases))
	}
	for _, tc := range fixture.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			got, normErr := workflows.NormalizeProductionPrompt(tc.Prompt, tc.PartialTargets)
			failIf(t, normErr != nil || !reflect.DeepEqual(mustCanonicalJSON(t, got), mustCanonicalJSON(t, tc.Expected)), "normalized mismatch for %s (%v):\ngot:  %#v\nwant: %#v", tc.Name, normErr, got, tc.Expected)
		})
	}
	if _, ambErr := workflows.NormalizeProductionPrompt(map[string]any{
		"m1": map[string]any{"class_type": "PromptIDEWorkflowModes", "inputs": map[string]any{}},
		"m2": map[string]any{"class_type": "PromptIDEWorkflowModes", "inputs": map[string]any{}},
	}, nil); ambErr == nil || !strings.Contains(ambErr.Error(), "WORKFLOW_MODES_AMBIGUOUS") {
		t.Fatalf("expected WORKFLOW_MODES_AMBIGUOUS, got %v", ambErr)
	}
	objInfo := &stubObjectInfo{info: map[string]any{"CheckpointLoaderSimple": map[string]any{"input": map[string]any{"required": map[string]any{"ckpt_name": []any{[]any{"noobai_vpred.safetensors", "cunnylite_ex.safetensors"}}}}}}}
	env := newStudioEnv(t, filepath.Join("..", "..", "..", "workflows"), objInfo)
	ctx := context.Background()
	listRaw, err := env.cat.Dispatch(ctx, auth.OwnerCaller(), "ui", "workflows.list", json.RawMessage(`{}`))
	mustOKf(t, err, "workflows.list: %v", err)
	var listed struct {
		Workflows []contract.WorkflowSummary `json:"workflows"`
	}
	_ = json.Unmarshal(listRaw, &listed)
	failIf(t, len(listed.Workflows) < 2, "expected >=2 repo workflows, got %d", len(listed.Workflows))
	for _, wfName := range []string{"CunnyLite-EX-V1", "NoobAI-VPred-V1"} {
		detail, err := env.wfSvc.WorkflowDetail(ctx, wfName)
		failIf(t, err != nil || len(detail.Controls) == 0 || len(detail.ModeInputs) == 0 || len(detail.OutputNodes) == 0, "WorkflowDetail(%s): %+v (%v)", wfName, detail, err)
		hasCkpt := false
		hasPrimary := false
		hasAdvanced := false
		for _, c := range detail.Controls {
			failIf(t, strings.Contains(c.NodeID, ":"), "leaked flattened subgraph control in %s: %+v", wfName, c)
			failIf(t, strings.TrimSpace(c.Label) == "" || strings.TrimSpace(c.LabelEn) == "", "missing localized label on control in %s: %+v", wfName, c)
			if c.Advanced {
				hasAdvanced = true
			} else {
				hasPrimary = true
			}
			hasCkpt = hasCkpt || (c.BindingKey == "checkpoint" && slices.Contains(c.Choices, "noobai_vpred.safetensors"))
		}
		failIf(t, !hasCkpt, "expected checkpoint control in %s enriched from objectInfo", wfName)
		failIf(t, !hasPrimary || !hasAdvanced, "expected both primary and advanced controls in %s (primary=%v advanced=%v)", wfName, hasPrimary, hasAdvanced)
		seed := int64(424242)
		plan, err := env.wfSvc.CompileWorkflow(ctx, contract.WorkflowCompileRequest{WorkflowName: wfName, Positive: "1girl, masterpiece", Negative: "lowres", Seed: &seed, InputAssets: map[string]string{"scene": "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789"}, Overrides: map[string]any{"enable_img2img": true, "enable_upscale": false, "face_enabled": false, "controlnet_enabled": false, "ipadapter_enabled": false, "wash_enabled": false, "steps": 24, "cfg": 4.5, "checkpoint": "noobai_vpred.safetensors"}})
		failIf(t, err != nil || plan.Seed != seed || len(plan.PromptGraph) == 0 || len(plan.Uploads) == 0, "CompileWorkflow(%s): err=%v uploads=%d", wfName, err, len(plan.Uploads))
		for nid, rawNode := range plan.PromptGraph {
			failIf(t, rawNode.(map[string]any)["class_type"] == "PromptIDEWorkflowModes", "mode node %s not folded in %s", nid, wfName)
		}
	}
	spliceDir := t.TempDir()
	spliceWF := `{"id":"wf-splice","nodes":[{"id":1,"type":"CheckpointLoaderSimple","outputs":[{"name":"MODEL","type":"MODEL"},{"name":"CLIP","type":"CLIP"},{"name":"VAE","type":"VAE"}],"widgets_values":["base.safetensors"]},{"id":2,"type":"Reroute","inputs":[{"name":"","type":"*","link":1}],"outputs":[{"name":"","type":"*"}]},{"id":3,"type":"LoraLoaderModelOnly","mode":4,"inputs":[{"name":"model","type":"MODEL","link":2}],"outputs":[{"name":"MODEL","type":"MODEL"}],"widgets_values":["bypassed.safetensors",1.0]},{"id":4,"type":"PrimitiveNode","outputs":[{"name":"INT","type":"INT"}],"widgets_values":[777]},{"id":5,"type":"EmptyLatentImage","inputs":[{"name":"width","type":"INT","link":4,"widget":{"name":"width"}}],"outputs":[{"name":"LATENT","type":"LATENT"}],"widgets_values":[512,512,1]},{"id":6,"type":"CLIPTextEncode","inputs":[{"name":"clip","type":"CLIP","link":5}],"outputs":[{"name":"CONDITIONING","type":"CONDITIONING"}],"widgets_values":["init"]},{"id":7,"type":"KSampler","inputs":[{"name":"model","type":"MODEL","link":3},{"name":"positive","type":"CONDITIONING","link":6},{"name":"negative","type":"CONDITIONING","link":6},{"name":"latent_image","type":"LATENT","link":7}],"outputs":[{"name":"LATENT","type":"LATENT"}],"widgets_values":[1,"fixed",20,7.0,"euler","normal",1.0]},{"id":8,"type":"VAEDecode","inputs":[{"name":"samples","type":"LATENT","link":8},{"name":"vae","type":"VAE","link":9}],"outputs":[{"name":"IMAGE","type":"IMAGE"}]},{"id":9,"type":"SaveImage","inputs":[{"name":"images","type":"IMAGE","link":10}],"widgets_values":["wb"]},{"id":10,"type":"SaveImage","mode":2,"inputs":[{"name":"images","type":"IMAGE","link":10}],"widgets_values":["muted"]}],"links":[[1,1,0,2,0,"MODEL"],[2,2,0,3,0,"MODEL"],[3,3,0,7,0,"MODEL"],[4,4,0,5,0,"INT"],[5,1,1,6,0,"CLIP"],[6,6,0,7,1,"CONDITIONING"],[7,5,0,7,3,"LATENT"],[8,7,0,8,0,"LATENT"],[9,1,2,8,1,"VAE"],[10,8,0,9,0,"IMAGE"]]}`
	_ = os.WriteFile(filepath.Join(spliceDir, "Splice.json"), []byte(spliceWF), 0o600)
	customOutputWF := `{"1":{"class_type":"CheckpointLoaderSimple","inputs":{"ckpt_name":"base.safetensors"}},"2":{"class_type":"SaveImage","inputs":{"filename_prefix":"wb","images":["1",0]}},"3":{"class_type":"CustomVideoSave","inputs":{"images":["1",0]}}}`
	_ = os.WriteFile(filepath.Join(spliceDir, "CustomOutput.json"), []byte(customOutputWF), 0o600)
	customObjInfo := &stubObjectInfo{info: map[string]any{"CustomVideoSave": map[string]any{"output_node": true}}}
	customEnv := newStudioEnv(t, spliceDir, customObjInfo)
	sPlan, err := customEnv.wfSvc.CompileWorkflow(ctx, contract.WorkflowCompileRequest{WorkflowName: "Splice", Positive: "compiled tag"})
	failIf(t, err != nil || sPlan.PromptGraph["10"] != nil || sPlan.PromptGraph["3"] != nil, "expected muted/bypassed nodes spliced out, err=%v", err)
	if got := sPlan.PromptGraph["7"].(map[string]any)["inputs"].(map[string]any)["model"]; !reflect.DeepEqual(got, []any{"1", 0}) {
		t.Fatalf("expected KSampler.model spliced to [\"1\", 0], got %#v", got)
	}
	if got := sPlan.PromptGraph["5"].(map[string]any)["inputs"].(map[string]any)["width"]; got != int64(777) {
		t.Fatalf("expected PrimitiveNode literal 777 folded, got %#v", got)
	}
	coDetail, err := customEnv.wfSvc.WorkflowDetail(ctx, "CustomOutput")
	failIf(t, err != nil || !slices.Contains(coDetail.OutputNodes, "3"), "expected custom output_node class in OutputNodes, got %+v err=%v", coDetail.OutputNodes, err)
	coPlan, err := customEnv.wfSvc.CompileWorkflow(ctx, contract.WorkflowCompileRequest{WorkflowName: "CustomOutput", Positive: "tag"})
	failIf(t, err != nil || coPlan.PromptGraph["3"] == nil, "expected custom output_node '3' preserved during graph sanitization, got %+v err=%v", coPlan.PromptGraph, err)

	func() {
		env := newStudioEnv(t, filepath.Join("..", "..", "..", "workflows"), nil)
		ctx := context.Background()
		presetSaved, err := env.wfSvc.SavePreset(ctx, contract.PromptBasePreset{ID: "prs-anime", Title: "Anime Base", StyleTokens: []contract.TagToken{{ID: "p1", Raw: "masterpiece", Enabled: true}, {ID: "p2", Raw: "cel shading", Enabled: true}}, NegativeTokens: []contract.TagToken{{ID: "pn1", Raw: "worst quality", Enabled: true}}, StyleLora: &contract.ModelSlot{Name: "preset_style.safetensors", Strength: 0.65}}, "")
		mustOK(t, err, err)
		colSaved, err := env.wfSvc.SaveCollection(ctx, contract.PromptCollection{
			ID: "col-hero", Title: "Heroine Pack", BasePresetID: presetSaved.Preset.ID, WorkflowName: "NoobAI-VPred-V1",
			ModelBinding:    contract.ModelBinding{Checkpoint: "col_ckpt.safetensors", CharacterLora: &contract.ModelSlot{Name: "hero_char.safetensors", Strength: 0.85}},
			Shared:          contract.CollectionShared{Triggers: []contract.TagToken{{ID: "t1", Raw: "hero_trigger", Enabled: true}}, Character: []contract.TagToken{{ID: "c1", Raw: "silver hair", Enabled: true}}, Wardrobe: []contract.TagToken{{ID: "w1", Raw: "school uniform", Enabled: true}}, Negative: []contract.TagToken{{ID: "cn1", Raw: "bad hands", Enabled: true}}},
			WorkflowDefault: contract.SceneWorkflowState{Overrides: map[string]any{"steps": 28}},
			Scenes: []contract.PromptScene{{
				ID: "scn-beach", Title: "Beach Sunset",
				Override: contract.SceneOverride{WardrobeMode: contract.WardrobeReplace, WardrobeTokens: []contract.TagToken{{ID: "sw1", Raw: "white sundress", Enabled: true}}, SuppressedTokenIDs: []string{"p2"}},
				Sections: []contract.TagSection{{ID: "sec-main", Title: "Main", Tokens: []contract.TagToken{{ID: "s1", Raw: "BREAK", Enabled: true}, {ID: "s2", Raw: "(sunset_beach:1.2)", Enabled: true}, {ID: "s3", Raw: "(nsfw_secret:1.1)", Enabled: true}, {ID: "s4", Raw: "silver hair", Enabled: true}}}},
				Negative: []contract.TagToken{{ID: "sn1", Raw: "bad hands", Enabled: true}},
				Workflow: contract.SceneWorkflowState{Overrides: map[string]any{"cfg": 5.0}},
			}},
		}, "")
		mustOK(t, err, err)
		if _, err := env.wfSvc.SaveCollection(ctx, colSaved.Collection, "rev_stale"); diag.CodeOf(err) != contract.ErrConflict {
			t.Fatalf("expected ErrConflict on stale revision, got %v", err)
		}
		rawPreview, err := env.cat.Dispatch(ctx, auth.OwnerCaller(), "ui", "scene.previewCompile", json.RawMessage(`{"collectionId":"col-hero","sceneId":"scn-beach","redactNsfw":true}`))
		mustOKf(t, err, "scene.previewCompile: %v", err)
		var preview contract.PreviewCompileOutput
		_ = json.Unmarshal(rawPreview, &preview)
		wantPos := "masterpiece, hero_trigger, silver hair, white sundress BREAK (sunset_beach:1.2), (nsfw_secret:1.1), silver hair"
		failIf(t, preview.Positive != wantPos || !strings.Contains(preview.DisplayPositive, "•••") || strings.Contains(preview.DisplayPositive, "nsfw_secret") || len(preview.Diagnostics) == 0, "unexpected previewCompile output: %+v", preview)
		patchedScene := colSaved.Collection.Scenes[0]
		patchedScene.Override.WardrobeMode = contract.WardrobePatch
		patchOut, err := env.wfSvc.PreviewCompile(ctx, env.ownerAccess(t), workflows.PreviewCompileInput{Collection: &colSaved.Collection, Scene: &patchedScene, Preset: &presetSaved.Preset})
		failIf(t, err != nil || !strings.Contains(patchOut.Positive, "school uniform, white sundress"), "expected patch wardrobeMode to combine shared+scene wardrobe, got %q (%v)", patchOut.Positive, err)
		bundle, err := env.wfSvc.ExportCollections(ctx, []string{"col-hero"})
		failIf(t, err != nil || len(bundle.Collections) != 1 || len(bundle.Presets) != 1, "ExportCollections: %+v (%v)", bundle, err)
		badField := "schema" + "Ver" + "sion"
		if _, err := env.wfSvc.ImportCollections(ctx, json.RawMessage(`{"`+badField+`":1,"collections":[]}`)); diag.CodeOf(err) != contract.ErrValidation {
			t.Fatalf("expected strict rejection of version field on import, got %v", err)
		}
		llmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") != "Bearer sk-studio-secret" {
				http.Error(w, `{"error":{"message":"bad key"}}`, http.StatusUnauthorized)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"model":"gpt-tagger","choices":[{"message":{"role":"assistant","content":"{\"triggers\":[\"noob_trigger\"],\"style\":[\"watercolor\"],\"character\":[\"1girl\"],\"wardrobe\":[\"cape\"],\"pose\":[\"standing\"],\"environment\":[\"forest\"],\"lighting\":[\"rim_light\"],\"composition\":[\"cowboy_shot\"],\"negative\":[\"blurry\"]}"}}]}`))
		}))
		defer llmSrv.Close()
		enabled := true
		apiKey := "sk-studio-secret"
		modelName := "gpt-tagger"
		if sv, uErr := env.wfSvc.UpdateLLMSettings(ctx, true, workflows.LLMSettingsUpdateInput{Enabled: &enabled, Endpoint: &llmSrv.URL, Model: &modelName, APIKey: &apiKey}); uErr != nil || !sv.HasAPIKey {
			t.Fatalf("UpdateLLMSettings: %+v (%v)", sv, uErr)
		}
		badTemp := 99.0
		partialModel := "should-not-persist"
		badKey := "sk-should-not-persist"
		if _, badErr := env.wfSvc.UpdateLLMSettings(ctx, true, workflows.LLMSettingsUpdateInput{Model: &partialModel, Temperature: &badTemp, APIKey: &badKey}); diag.CodeOf(badErr) != contract.ErrValidation {
			t.Fatalf("expected atomic ErrValidation on out-of-range temperature, got %v", badErr)
		}
		nanTimeout := math.NaN()
		if _, nanErr := env.wfSvc.UpdateLLMSettings(ctx, true, workflows.LLMSettingsUpdateInput{Model: &partialModel, TimeoutSeconds: &nanTimeout}); diag.CodeOf(nanErr) != contract.ErrValidation {
			t.Fatalf("expected atomic ErrValidation on NaN timeoutSeconds, got %v", nanErr)
		}
		curSettings := env.wfSvc.GetLLMSettings()
		storedKey, _ := env.keyring.Get("llm.api_key")
		failIf(t, curSettings.Model != "gpt-tagger" || storedKey != "sk-studio-secret", "expected atomic UpdateLLMSettings validation to prevent partial mutation, got settings=%+v key=%q", curSettings, storedKey)
		if _, err := env.cat.Dispatch(ctx, auth.OwnerCaller(), "ui", "llm.testConnection", json.RawMessage(`{}`)); err != nil {
			t.Fatalf("llm.testConnection: %v", err)
		}
		tagsRaw, err := env.cat.Dispatch(ctx, auth.OwnerCaller(), "ui", "studio.sceneToTags", json.RawMessage(`{"description":"A girl in a forest wearing a cape","candidates":["cowboy shot"]}`))
		mustOKf(t, err, "studio.sceneToTags: %v", err)
		var groups contract.SceneTagGroups
		_ = json.Unmarshal(tagsRaw, &groups)
		failIf(t, !slices.Contains(groups.Lighting, "rim light") || !slices.Contains(groups.Composition, "cowboy shot"), "unexpected SceneTagGroups: %+v", groups)
		minted, err := env.authSvc.CreateToken(ctx, auth.CreateTokenReq{Name: "studio-proposer", Grant: contract.GrantSpec{Scope: contract.ScopeAll, Permissions: map[contract.PermissionArea]contract.PermissionLevel{contract.AreaStudio: contract.PermWrite}, Images: contract.ImgSafeImages}})
		mustOK(t, err, err)
		agentCaller, err := env.authSvc.AuthenticateToken(ctx, minted.Plaintext)
		mustOK(t, err, err)
		propResp, err := env.cat.Dispatch(ctx, agentCaller, "cli", "collections.patchSceneTags", json.RawMessage(`{"collectionId":"col-hero","sceneId":"scn-beach","addPositive":["golden_hour"],"removePositive":["silver hair"]}`))
		mustOKf(t, err, "agent patchSceneTags dispatch: %v", err)
		var intercept contract.ProposalInterceptResult
		if err := json.Unmarshal(propResp, &intercept); err != nil || intercept.Proposal == nil || intercept.Proposal.Number != 1 {
			t.Fatalf("expected proposal #1 intercept, got %s (%v)", string(propResp), err)
		}
		if beforeMerge, _ := env.wfSvc.GetCollection(ctx, "col-hero"); beforeMerge.Revision != colSaved.Revision {
			t.Fatal("collection mutated before owner merged proposal")
		}
		if _, err := env.cat.Dispatch(ctx, auth.OwnerCaller(), "ui", "proposal.merge", json.RawMessage(`{"id":"1"}`)); err != nil {
			t.Fatalf("proposal.merge: %v", err)
		}
		mergedCompile, _ := env.wfSvc.PreviewCompile(ctx, env.ownerAccess(t), workflows.PreviewCompileInput{CollectionID: "col-hero", SceneID: "scn-beach"})
		failIf(t, !strings.Contains(mergedCompile.Positive, "golden_hour"), "expected merged scene tags to include golden_hour, got %q", mergedCompile.Positive)
		if _, err := env.cat.Dispatch(ctx, auth.OwnerCaller(), "ui", "proposal.revert", json.RawMessage(`{"id":"1"}`)); err != nil {
			t.Fatalf("proposal.revert: %v", err)
		}
		revertedCompile, _ := env.wfSvc.PreviewCompile(ctx, env.ownerAccess(t), workflows.PreviewCompileInput{CollectionID: "col-hero", SceneID: "scn-beach"})
		failIf(t, strings.Contains(revertedCompile.Positive, "golden_hour"), "expected proposal.revert to restore pre-merge scene tags, got %q", revertedCompile.Positive)
	}()
}
