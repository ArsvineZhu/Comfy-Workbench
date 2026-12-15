package workflows

import (
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"context"
	"crypto/rand"
	"encoding/binary"
	"math"
	"path/filepath"
	"strconv"
	"strings"
)

const redactedMaskPlaceholder = "•••"

// PreviewCompileInput holds unsaved or persisted Preset/Collection/Scene layers for single-side Go prompt compilation.
type PreviewCompileInput struct {
	CollectionID string                     `json:"collectionId,omitempty"`
	SceneID      string                     `json:"sceneId,omitempty"`
	WorkflowName string                     `json:"workflowName,omitempty"`
	Collection   *contract.PromptCollection `json:"collection,omitempty"`
	Scene        *contract.PromptScene      `json:"scene,omitempty"`
	Preset       *contract.PromptBasePreset `json:"preset,omitempty"`
	RedactNSFW   bool                       `json:"redactNsfw,omitempty"`
}

// PreviewCompile executes 3-layer prompt inheritance (Preset -> Collection -> Scene), wardrobeMode overrides,
// token suppression, sensitive tag redaction, control provenance resolution, and dictionary prompt linting.
func (s *Service) PreviewCompile(ctx context.Context, access auth.Access, in PreviewCompileInput) (contract.PreviewCompileOutput, error) {
	col, scene, preset, err := s.resolveCompileLayers(ctx, in.CollectionID, in.SceneID, in.Collection, in.Scene, in.Preset)
	if err != nil {
		return contract.PreviewCompileOutput{}, err
	}
	var colWF string
	if col != nil {
		colWF = col.WorkflowName
	}
	redactActive := in.RedactNSFW || (!access.IsOwner() && access.Images().Rank() < contract.ImgAllImages.Rank())
	return s.compileThreeLayerPrompt(ctx, col, scene, preset, firstStr(in.WorkflowName, colWF), nil, nil, redactActive)
}

// CompileWorkflow compiles a scene or standalone workflow request into a sanitized ComfyUI API prompt graph.
func (s *Service) CompileWorkflow(ctx context.Context, req contract.WorkflowCompileRequest) (contract.CompiledWorkflowPlan, error) {
	col, scene, preset, err := s.resolveCompileLayers(ctx, req.CollectionID, req.SceneID, req.Collection, req.Scene, req.Preset)
	if err != nil {
		return contract.CompiledWorkflowPlan{}, err
	}
	var colWF, scTitle, colTitle string
	if col != nil {
		colWF = col.WorkflowName
		colTitle = col.Title
	}
	if scene != nil {
		scTitle = scene.Title
	}
	wf, err := s.lookupWorkflow(firstStr(req.WorkflowName, colWF))
	if err != nil {
		return contract.CompiledWorkflowPlan{}, err
	}
	positive := strings.TrimSpace(req.Positive)
	negative := strings.TrimSpace(req.Negative)
	diagnostics := []contract.LintDiagnostic{}
	var effControls map[string]any
	var provenance map[string]string
	if col != nil || scene != nil || preset != nil {
		preview, compErr := s.compileThreeLayerPrompt(ctx, col, scene, preset, wf.Name, req.Overrides, req.InputAssets, false)
		if compErr != nil {
			return contract.CompiledWorkflowPlan{}, compErr
		}
		positive = firstStr(positive, preview.Positive)
		negative = firstStr(negative, preview.Negative)
		diagnostics = preview.Diagnostics
		effControls = preview.EffectiveControls
		provenance = preview.ControlProvenance
	} else {
		effControls, provenance = s.resolveEffectiveControls(wf, nil, nil, nil, req.Overrides, req.InputAssets)
		if s.linter != nil && (positive != "" || negative != "") {
			if diags, lintErr := s.linter.LintPrompt(ctx, rawStringToTokens(positive), rawStringToTokens(negative)); lintErr == nil && len(diags) > 0 {
				diagnostics = diags
			}
		}
	}
	graph, usedSeed, uploads, err := s.instantiatePromptGraph(wf, positive, negative, effControls, mergeInputAssets(col, scene, req.InputAssets), req.Seed, req.ObjectInfo)
	if err != nil {
		return contract.CompiledWorkflowPlan{}, err
	}
	stagesCopy := make(map[string]string, len(wf.OutputStages))
	for k, v := range wf.OutputStages {
		stagesCopy[k] = v
	}
	return contract.CompiledWorkflowPlan{
		WorkflowName: wf.Name, WorkflowID: wf.WorkflowID, Title: firstStr(req.Title, scTitle, colTitle, wf.Name),
		Positive: positive, Negative: negative, Seed: usedSeed, PromptGraph: graph,
		EffectiveControls: effControls, ControlProvenance: provenance,
		Uploads: uploads, OutputStages: stagesCopy, Diagnostics: diagnostics,
	}, nil
}

func (s *Service) resolveCompileLayers(ctx context.Context, collectionID, sceneID string, inCol *contract.PromptCollection, inScene *contract.PromptScene, inPreset *contract.PromptBasePreset) (*contract.PromptCollection, *contract.PromptScene, *contract.PromptBasePreset, error) {
	col := inCol
	if col == nil && strings.TrimSpace(collectionID) != "" {
		stored, err := s.GetCollection(ctx, collectionID)
		if err != nil {
			return nil, nil, nil, err
		}
		cp := stored.Collection
		col = &cp
	}
	scene := inScene
	if scene == nil && col != nil {
		targetID := firstStr(sceneID, col.ActiveSceneID)
		for i := range col.Scenes {
			if col.Scenes[i].ID == targetID && targetID != "" {
				cp := col.Scenes[i]
				scene = &cp
				break
			}
		}
		if scene == nil && strings.TrimSpace(sceneID) != "" {
			return nil, nil, nil, diag.NewFault(contract.ErrNotFound, "scene not found in collection", map[string]any{"collectionId": col.ID, "sceneId": sceneID})
		}
		if scene == nil && len(col.Scenes) > 0 {
			cp := col.Scenes[0]
			scene = &cp
		}
	}
	preset := inPreset
	if preset == nil && col != nil && strings.TrimSpace(col.BasePresetID) != "" {
		if sp, err := s.GetPreset(ctx, col.BasePresetID); err == nil {
			cp := sp.Preset
			preset = &cp
		}
	}
	return col, scene, preset, nil
}

func (s *Service) compileThreeLayerPrompt(ctx context.Context, col *contract.PromptCollection, scene *contract.PromptScene, preset *contract.PromptBasePreset, workflowName string, extraOverrides map[string]any, extraAssets map[string]string, redactSensitive bool) (contract.PreviewCompileOutput, error) {
	suppressedSet := make(map[string]bool)
	wardrobeMode := contract.WardrobeInherit
	var sceneWardrobe []contract.TagToken
	if scene != nil {
		for _, id := range scene.Override.SuppressedTokenIDs {
			if t := strings.TrimSpace(id); t != "" {
				suppressedSet[t] = true
			}
		}
		if scene.Override.WardrobeMode != "" {
			wardrobeMode = scene.Override.WardrobeMode
		}
		sceneWardrobe = scene.Override.WardrobeTokens
	}
	posEntries := []contract.ResolvedTokenEntry{}
	negEntries := []contract.ResolvedTokenEntry{}
	activePos := []contract.TagToken{}
	activeNeg := []contract.TagToken{}
	addList := func(tokens []contract.TagToken, layer, srcLabel, polarity, secID, sharedKey string, suppressible bool) {
		for _, tok := range tokens {
			if tok.Raw = strings.TrimSpace(tok.Raw); tok.Raw == "" {
				continue
			}
			isSup := suppressible && tok.ID != "" && suppressedSet[tok.ID]
			if !tok.Redacted && redactSensitive && s.linter != nil && s.linter.IsRedactedTag(normalizePromptTagKey(tok.Raw)) {
				tok.Redacted = true
			}
			entry := contract.ResolvedTokenEntry{Token: tok, Layer: layer, SourceLabel: srcLabel, Suppressed: isSup, Polarity: polarity, SectionID: secID, SharedKey: sharedKey}
			if polarity == "positive" {
				posEntries = append(posEntries, entry)
				if tok.Enabled && !isSup {
					activePos = append(activePos, tok)
				}
			} else {
				negEntries = append(negEntries, entry)
				if tok.Enabled && !isSup {
					activeNeg = append(activeNeg, tok)
				}
			}
		}
	}
	if preset != nil {
		lbl := firstStr(preset.Title, "preset")
		addList(preset.StyleTokens, "preset", lbl, "positive", "", "", true)
		addList(preset.NegativeTokens, "preset", lbl, "negative", "", "", true)
	}
	if col != nil {
		addList(col.Shared.Triggers, "shared", "shared.triggers", "positive", "", "triggers", true)
		addList(col.Shared.Style, "shared", "shared.style", "positive", "", "style", true)
		addList(col.Shared.Character, "shared", "shared.character", "positive", "", "character", true)
		if wardrobeMode != contract.WardrobeReplace {
			addList(col.Shared.Wardrobe, "shared", "shared.wardrobe", "positive", "", "wardrobe", true)
		}
		if wardrobeMode == contract.WardrobeReplace || wardrobeMode == contract.WardrobePatch {
			addList(sceneWardrobe, "scene", "scene.wardrobe", "positive", "", "wardrobe", false)
		}
		addList(col.Shared.Negative, "shared", "shared.negative", "negative", "", "negative", true)
	} else if wardrobeMode == contract.WardrobeReplace || wardrobeMode == contract.WardrobePatch {
		addList(sceneWardrobe, "scene", "scene.wardrobe", "positive", "", "wardrobe", false)
	}
	if scene != nil {
		for _, sec := range scene.Sections {
			addList(sec.Tokens, "scene", firstStr(sec.Title, sec.ID), "positive", sec.ID, "", false)
		}
		addList(scene.Negative, "scene", "scene.negative", "negative", "", "", false)
	}
	var wf *parsedWorkflow
	if workflowName != "" {
		wf, _ = s.lookupWorkflow(workflowName)
	}
	effControls, provenance := s.resolveEffectiveControls(wf, preset, col, scene, extraOverrides, extraAssets)
	diagnostics := []contract.LintDiagnostic{}
	if s.linter != nil {
		diags, err := s.linter.LintPrompt(ctx, activePos, activeNeg)
		if err != nil {
			return contract.PreviewCompileOutput{}, err
		}
		if len(diags) > 0 {
			diagnostics = diags
		}
	}
	return contract.PreviewCompileOutput{
		Positive: formatPromptTokens(activePos, false), Negative: formatPromptTokens(activeNeg, false),
		DisplayPositive: formatPromptTokens(activePos, true), DisplayNegative: formatPromptTokens(activeNeg, true),
		PositiveTokens: posEntries, NegativeTokens: negEntries,
		EffectiveControls: effControls, ControlProvenance: provenance, Diagnostics: diagnostics,
	}, nil
}

func indexControlMetas(metas []resolvedControlMeta) map[string]resolvedControlMeta {
	idx := make(map[string]resolvedControlMeta, len(metas)*2)
	for _, m := range metas {
		if _, exists := idx[m.field.InputName]; !exists || m.field.Group != "postprocess" {
			idx[m.field.InputName] = m
		}
		if m.field.BindingKey != "" {
			idx[m.field.BindingKey] = m
		}
		idx[m.field.Key] = m
	}
	return idx
}

func (s *Service) resolveEffectiveControls(wf *parsedWorkflow, preset *contract.PromptBasePreset, col *contract.PromptCollection, scene *contract.PromptScene, extraOverrides map[string]any, extraAssets map[string]string) (map[string]any, map[string]string) {
	eff := make(map[string]any)
	prov := make(map[string]string)
	var metaIdx map[string]resolvedControlMeta
	if wf != nil {
		metas, _, _ := extractWorkflowControls(wf, s.specs, nil)
		metaIdx = wf.baseControlIdx
		if metaIdx == nil {
			metaIdx = indexControlMetas(metas)
		}
		for _, m := range metas {
			eff[m.field.Key], prov[m.field.Key] = deepCloneAny(m.field.Default), "default"
		}
	}
	resolveKey := func(raw string) string {
		if m, ok := metaIdx[raw]; ok {
			return m.field.Key
		}
		return raw
	}
	applyKV := func(raw string, val any, layer string) {
		k := resolveKey(raw)
		eff[k], prov[k] = deepCloneAny(val), layer
	}
	applyLora := func(keyName, strKey string, ref *contract.ModelSlot, layer string) {
		if ref != nil && strings.TrimSpace(ref.Name) != "" {
			applyKV(keyName, ref.Name, layer)
			applyKV(strKey, ref.Strength, layer)
		}
	}
	if preset != nil {
		applyLora("styleLora", "styleStrength", preset.StyleLora, "preset")
	}
	if col != nil {
		if strings.TrimSpace(col.ModelBinding.Checkpoint) != "" {
			applyKV("checkpoint", col.ModelBinding.Checkpoint, "collection")
		}
		applyLora("styleLora", "styleStrength", col.ModelBinding.StyleLora, "collection")
		applyLora("characterLora", "characterStrength", col.ModelBinding.CharacterLora, "collection")
		for k, v := range applyShorthandModeToggles(col.WorkflowDefault.Overrides) {
			applyKV(k, v, "collection")
		}
		for k, sha := range col.WorkflowDefault.InputAssets {
			if strings.TrimSpace(sha) != "" && eff[resolveKey(k)] == nil {
				applyKV(k, assetFilenameForSHA(sha), "collection")
			}
		}
	}
	applyLayer := func(ov map[string]any, assets map[string]string) {
		for k, v := range applyShorthandModeToggles(ov) {
			applyKV(k, v, "scene")
		}
		for k, sha := range assets {
			if strings.TrimSpace(sha) != "" && (ov == nil || ov[k] == nil) {
				applyKV(k, assetFilenameForSHA(sha), "scene")
			}
		}
	}
	if scene != nil {
		applyLayer(scene.Workflow.Overrides, scene.Workflow.InputAssets)
	}
	applyLayer(extraOverrides, extraAssets)
	return eff, prov
}

func (s *Service) instantiatePromptGraph(wf *parsedWorkflow, positive, negative string, effControls map[string]any, inputAssets map[string]string, explicitSeed *int64, objectInfo map[string]any) (map[string]any, int64, []contract.CompiledInputUpload, error) {
	graph := deepClonePromptMap(wf.PromptGraph)
	metas, _, _ := extractWorkflowControls(wf, s.specs, objectInfo)
	metaIdx := wf.baseControlIdx
	if len(objectInfo) > 0 || metaIdx == nil {
		metaIdx = indexControlMetas(metas)
	}
	for key, val := range effControls {
		if meta, ok := metaIdx[key]; ok {
			coerced := coerceControlValue(meta.field.Kind, val)
			for _, t := range meta.targets {
				if node, exists := graph[t.NodeID]; exists {
					nodeInputs(node)[t.InputName] = deepCloneAny(coerced)
				}
			}
		} else if sep := strings.LastIndexByte(key, ':'); sep > 0 {
			if node, exists := graph[key[:sep]]; exists {
				nodeInputs(node)[key[sep+1:]] = deepCloneAny(val)
			}
		}
	}
	usedSeed := resolveAndApplySeed(graph, metas, effControls, explicitSeed)
	var uploads []contract.CompiledInputUpload
	for rawKey, sha := range inputAssets {
		cleanSHA := strings.TrimSpace(sha)
		meta, ok := metaIdx[rawKey]
		if cleanSHA == "" || !ok {
			continue
		}
		fname := assetFilenameForSHA(cleanSHA)
		if curStr, isStr := effControls[meta.field.Key].(string); isStr && strings.TrimSpace(curStr) != "" && curStr != "example.png" {
			if base := filepath.Base(curStr); base != "" && base != "." {
				fname = base
			}
		}
		effControls[meta.field.Key] = fname
		bindName := firstStr(meta.field.BindingKey, meta.field.Key)
		for _, t := range meta.targets {
			if node, exists := graph[t.NodeID]; exists {
				nodeInputs(node)[t.InputName] = fname
				uploads = append(uploads, contract.CompiledInputUpload{BindingKey: bindName, NodeID: t.NodeID, InputName: t.InputName, AssetSHA256: cleanSHA, Filename: fname})
			}
		}
	}
	injectPromptsIntoGraph(graph, positive, negative)
	normalized, computedModes, err := normalizePromptWithSpecs(&s.specs.modes, graph, nil)
	if err != nil {
		return nil, 0, nil, err
	}
	sanitized := sanitizeCompiledGraph(&s.specs.modes, normalized, computedModes, wf.OutputStages)
	var activeUploads []contract.CompiledInputUpload
	for _, up := range uploads {
		if _, alive := sanitized[up.NodeID]; alive {
			activeUploads = append(activeUploads, up)
		}
	}
	return nodeMapToAny(sanitized), usedSeed, activeUploads, nil
}

func resolveAndApplySeed(graph map[string]map[string]any, metas []resolvedControlMeta, effControls map[string]any, explicitSeed *int64) int64 {
	var primary *resolvedControlMeta
	for i := range metas {
		if f := metas[i].field; f.InputName == "seed" || f.InputName == "noise_seed" {
			if f.Group == "sampling" {
				primary = &metas[i]
				break
			}
			if primary == nil {
				primary = &metas[i]
			}
		}
	}
	var seed int64
	hasSeed := false
	if explicitSeed != nil {
		seed = *explicitSeed
		hasSeed = true
	} else if primary != nil {
		seed = jsonInt64(effControls[primary.field.Key])
		hasSeed = true
	}
	if !hasSeed || seed < 0 {
		var b [0x08]byte
		_, _ = rand.Read(b[:])
		v := binary.LittleEndian.Uint64(b[:]) & ((uint64(1) << 53) - 1)
		if v == 0 {
			v = 1
		}
		seed = int64(v)
	}
	if primary != nil {
		effControls[primary.field.Key] = seed
		for _, t := range primary.targets {
			if node, exists := graph[t.NodeID]; exists {
				nodeInputs(node)[t.InputName] = seed
			}
		}
	}
	return seed
}

func injectPromptsIntoGraph(graph map[string]map[string]any, positive, negative string) {
	injected := false
	for _, node := range graph {
		if jsonString(node["class_type"]) == "PromptIDE" {
			inMap := nodeInputs(node)
			inMap["positive"], inMap["negative"] = positive, negative
			injected = true
		}
	}
	if injected {
		return
	}
	posTargets := map[string]bool{}
	negTargets := map[string]bool{}
	for _, node := range graph {
		if ct := jsonString(node["class_type"]); ct == "KSampler" || ct == "KSamplerAdvanced" {
			inMap := nodeInputs(node)
			if edge, ok := parsePromptLink(inMap["positive"]); ok {
				traceCLIPTextEncode(graph, edge.NodeID, posTargets, map[string]bool{})
			}
			if edge, ok := parsePromptLink(inMap["negative"]); ok {
				traceCLIPTextEncode(graph, edge.NodeID, negTargets, map[string]bool{})
			}
		}
	}
	for nid := range posTargets {
		nodeInputs(graph[nid])["text"] = positive
	}
	for nid := range negTargets {
		if !posTargets[nid] {
			nodeInputs(graph[nid])["text"] = negative
		}
	}
}

func traceCLIPTextEncode(graph map[string]map[string]any, nodeID string, out, seen map[string]bool) {
	if node, exists := graph[nodeID]; exists && !seen[nodeID] {
		seen[nodeID] = true
		if jsonString(node["class_type"]) == "CLIPTextEncode" {
			out[nodeID] = true
			return
		}
		for _, val := range nodeInputs(node) {
			if edge, ok := parsePromptLink(val); ok {
				traceCLIPTextEncode(graph, edge.NodeID, out, seen)
			}
		}
	}
}

func coerceControlValue(kind string, val any) any {
	switch kind {
	case "int":
		switch t := val.(type) {
		case int:
			return int64(t)
		case float64:
			return int64(math.Round(t))
		}
	case "float":
		switch t := val.(type) {
		case int:
			return float64(t)
		case int64:
			return float64(t)
		}
	}
	return val
}

func mergeInputAssets(col *contract.PromptCollection, scene *contract.PromptScene, extra map[string]string) map[string]string {
	out := make(map[string]string)
	var colMap, sceneMap map[string]string
	if col != nil {
		colMap = col.WorkflowDefault.InputAssets
	}
	if scene != nil {
		sceneMap = scene.Workflow.InputAssets
	}
	for _, m := range []map[string]string{colMap, sceneMap, extra} {
		for k, v := range m {
			if strings.TrimSpace(v) != "" {
				out[k] = strings.TrimSpace(v)
			} else {
				delete(out, k)
			}
		}
	}
	return out
}

func assetFilenameForSHA(sha string) string {
	clean := strings.TrimSpace(sha)
	if len(clean) > 0x10 {
		clean = clean[:0x10]
	}
	return "wb_" + clean + ".png"
}

func formatPromptTokens(tokens []contract.TagToken, maskRedacted bool) string {
	var sb strings.Builder
	prevWasKeyword := false
	hasWritten := false
	for _, tok := range tokens {
		text := strings.TrimSpace(tok.Raw)
		if text == "" {
			continue
		}
		if maskRedacted && tok.Redacted {
			text = redactedMaskPlaceholder
		}
		isKeyword := !tok.Redacted && (text == "BREAK" || text == "AND")
		if hasWritten {
			if isKeyword || prevWasKeyword {
				sb.WriteByte(' ')
			} else {
				sb.WriteString(", ")
			}
		}
		sb.WriteString(text)
		hasWritten = true
		prevWasKeyword = isKeyword
	}
	return sb.String()
}

func normalizePromptTagKey(raw string) string {
	s := strings.TrimSpace(raw)
	for len(s) >= 2 && ((s[0] == '(' && s[len(s)-1] == ')') || (s[0] == '[' && s[len(s)-1] == ']')) {
		inner := strings.TrimSpace(s[1 : len(s)-1])
		if s[0] == '(' {
			if colon := strings.LastIndexByte(inner, ':'); colon > 0 {
				if _, err := strconv.ParseFloat(strings.TrimSpace(inner[colon+1:]), 1<<6); err == nil {
					inner = strings.TrimSpace(inner[:colon])
				}
			}
		}
		s = inner
	}
	return strings.Join(strings.Fields(strings.ToLower(strings.ReplaceAll(s, "_", " "))), " ")
}

func rawStringToTokens(raw string) []contract.TagToken {
	parts := splitTopLevelPromptTags(raw)
	out := make([]contract.TagToken, 0, len(parts))
	for i, p := range parts {
		out = append(out, contract.TagToken{ID: "tok_" + jsonIDString(i+1), Raw: p, Enabled: true})
	}
	return out
}

func splitTopLevelPromptTags(raw string) []string {
	var out []string
	depth := 0
	start := 0
	for i := 0; i < len(raw); i++ {
		switch raw[i] {
		case '(', '<', '[':
			depth++
		case ')', '>', ']':
			if depth > 0 {
				depth--
			}
		case ',':
			if depth == 0 {
				if seg := strings.TrimSpace(raw[start:i]); seg != "" {
					out = append(out, seg)
				}
				start = i + 1
			}
		}
	}
	if seg := strings.TrimSpace(raw[start:]); seg != "" {
		out = append(out, seg)
	}
	return out
}
