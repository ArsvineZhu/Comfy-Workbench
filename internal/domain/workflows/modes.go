package workflows

import (
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"embed"
	"encoding/json"
	"fmt"
	"math"
	"slices"
	"sort"
	"strings"
	"sync"
)

//go:embed spec/*.json
var embeddedSpecsFS embed.FS

type controlConstraintSpec struct{ Min, Max, Step *float64 }

type nodeSpecsDoc struct {
	SeedInputs                  []string                         `json:"seedInputs"`
	SubgraphWidgetTypes         []string                         `json:"subgraphWidgetTypes"`
	ComboObjectInfoMap          map[string][]string              `json:"comboObjectInfoMap"`
	StaticWidgetSlots           map[string][]*string             `json:"staticWidgetSlots"`
	StaticOptionHints           map[string][]string              `json:"staticOptionHints"`
	Labels                      map[string]string                `json:"labels"`
	LabelsEn                    map[string]string                `json:"labelsEn"`
	GroupRules                  map[string]string                `json:"groupRules"`
	NodeClassGroups             map[string]string                `json:"nodeClassGroups"`
	PostprocessSubgraphClasses  []string                         `json:"postprocessSubgraphClasses"`
	PostprocessSubgraphBindings []string                         `json:"postprocessSubgraphBindings"`
	ImageToggleInputs           map[string]string                `json:"imageToggleInputs"`
	PrimaryKeys                 []string                         `json:"primaryKeys"`
	Constraints                 map[string]controlConstraintSpec `json:"constraints"`
	ImageBindings               []string                         `json:"imageBindings"`
}

type modeInputRule struct {
	Name    string   `json:"name"`
	Kind    string   `json:"kind"`
	Allowed []string `json:"allowed,omitempty"`
}

type modeExprSpec struct {
	Op, Input, Flag, Number, Condition, ThenInput string
	Value                                         any
	ElseValue                                     *float64
}

type modeOutputRule struct {
	Slot       int `json:"slot"`
	Name, Kind string
	Expr       modeExprSpec `json:"expr"`
}

type postFoldRuleSpec struct {
	ClassType, WhenInputFalse, DropLinkedInput string
	SetInputs                                  map[string]any `json:"setInputs"`
}

type workflowModesSpec struct {
	ModeClass, SwitchClass, PrimitiveFloatClass string
	SharedNumberInputs, DefaultOutputClasses    []string
	Inputs                                      []modeInputRule
	Outputs                                     []modeOutputRule
	PostFoldRules                               []postFoldRuleSpec
	boolSlots                                   map[int]bool
	outputSet                                   map[string]bool
	inputsByName                                map[string]modeInputRule
}

type compiledSpecs struct {
	nodes                                            nodeSpecsDoc
	modes                                            workflowModesSpec
	subgraphWidgetSet, seedInputSet, imageBindingSet map[string]bool
	postprocessClassSet, postprocessBindingSet       map[string]bool
	primaryKeyRank                                   map[string]int
}

var loadEmbeddedSpecs = sync.OnceValues(parseEmbeddedSpecs)

func parseEmbeddedSpecs() (*compiledSpecs, error) {
	rawNodes, err := embeddedSpecsFS.ReadFile("spec/node_specs.json")
	if err != nil {
		return nil, diag.Wrap(err, contract.ErrInternal, "failed reading embedded node_specs.json", nil)
	}
	var ns nodeSpecsDoc
	if err := json.Unmarshal(rawNodes, &ns); err != nil {
		return nil, diag.Wrap(err, contract.ErrInternal, "invalid embedded node_specs.json", nil)
	}
	rawModes, err := embeddedSpecsFS.ReadFile("spec/workflow_modes.json")
	if err != nil {
		return nil, diag.Wrap(err, contract.ErrInternal, "failed reading embedded workflow_modes.json", nil)
	}
	var ms workflowModesSpec
	if err := json.Unmarshal(rawModes, &ms); err != nil || ms.ModeClass == "" || ms.SwitchClass == "" || len(ms.Outputs) == 0 {
		return nil, diag.Wrap(err, contract.ErrInternal, "invalid embedded workflow_modes.json", nil)
	}
	sort.Slice(ms.Outputs, func(i, j int) bool { return ms.Outputs[i].Slot < ms.Outputs[j].Slot })
	ms.boolSlots, ms.outputSet, ms.inputsByName = make(map[int]bool, len(ms.Outputs)), toBoolSet(ms.DefaultOutputClasses, false), make(map[string]modeInputRule, len(ms.Inputs))
	for _, o := range ms.Outputs {
		if o.Kind == "bool" {
			ms.boolSlots[o.Slot] = true
		}
	}
	for _, in := range ms.Inputs {
		ms.inputsByName[in.Name] = in
	}
	primaryRank := make(map[string]int, len(ns.PrimaryKeys))
	for idx, k := range ns.PrimaryKeys {
		primaryRank[k] = idx
	}
	return &compiledSpecs{
		nodes: ns, modes: ms,
		subgraphWidgetSet:     toBoolSet(ns.SubgraphWidgetTypes, true),
		seedInputSet:          toBoolSet(ns.SeedInputs, false),
		primaryKeyRank:        primaryRank,
		imageBindingSet:       toBoolSet(ns.ImageBindings, false),
		postprocessClassSet:   toBoolSet(ns.PostprocessSubgraphClasses, false),
		postprocessBindingSet: toBoolSet(ns.PostprocessSubgraphBindings, false),
	}, nil
}

func toBoolSet(items []string, upper bool) map[string]bool {
	m := make(map[string]bool, len(items))
	for _, s := range items {
		t := strings.TrimSpace(s)
		if upper {
			t = strings.ToUpper(t)
		}
		if t != "" {
			m[t] = true
		}
	}
	return m
}

func isWorkflowOutputClass(spec *workflowModesSpec, classType string, objectInfo map[string]any) bool {
	if classType == "" {
		return false
	}
	if spec != nil && spec.outputSet[classType] {
		return true
	}
	if len(objectInfo) > 0 {
		if clsObj, ok := objectInfo[classType].(map[string]any); ok {
			if outFlag, isBool := clsObj["output_node"].(bool); isBool && outFlag {
				return true
			}
		}
	}
	return false
}

type promptLinkRef struct {
	NodeID string
	Slot   int
}

// NormalizeProductionPrompt folds PromptIDEWorkflowModes outputs into ComfySwitchNode branches and post-fold targets,
// prunes inactive branches, and returns a normalized ComfyUI API prompt graph with 100% parity against workflow_modes.py.
func NormalizeProductionPrompt(prompt map[string]any, partialTargets []string) (map[string]any, error) {
	specs, err := loadEmbeddedSpecs()
	if err != nil {
		return nil, err
	}
	typed := make(map[string]map[string]any, len(prompt))
	for k, v := range prompt {
		nm, ok := v.(map[string]any)
		if !ok {
			return nil, diag.NewFault(contract.ErrValidation, "prompt entry must be an object", map[string]any{"nodeId": k})
		}
		typed[k] = deepCloneAny(nm).(map[string]any)
	}
	normalized, _, err := normalizePromptWithSpecs(&specs.modes, typed, partialTargets, nil)
	if err != nil {
		return nil, err
	}
	return nodeMapToAny(normalized), nil
}

func findSingleModeNode(spec *workflowModesSpec, prompt map[string]map[string]any) (string, bool, error) {
	var modeIDs []string
	for nodeID, node := range prompt {
		if jsonString(node["class_type"]) == spec.ModeClass {
			modeIDs = append(modeIDs, nodeID)
		}
	}
	if len(modeIDs) == 0 {
		return "", false, nil
	}
	if len(modeIDs) != 1 {
		return "", false, diag.NewFault(contract.ErrValidation, "WORKFLOW_MODES_AMBIGUOUS: multiple workflow mode nodes found", nil)
	}
	return modeIDs[0], true, nil
}

func resolveModeSwitches(spec *workflowModesSpec, prompt map[string]map[string]any, modeID string) ([]any, map[string]any, map[string]bool, map[string]bool, error) {
	modeInputs, _ := deepCloneAny(nodeInputs(prompt[modeID])).(map[string]any)
	controlled := make(map[string]int)
	resolvedSwitches := make(map[string]bool)
	for nodeID, node := range prompt {
		if jsonString(node["class_type"]) == spec.SwitchClass {
			sw := nodeInputs(node)["switch"]
			if edge, ok := parsePromptLink(sw); ok && edge.NodeID == modeID {
				controlled[nodeID] = edge.Slot
			} else if b, isBool := sw.(bool); isBool {
				resolvedSwitches[nodeID] = b
			}
		}
	}
	candidateRoots := map[string]bool{modeID: true}
	for _, field := range spec.SharedNumberInputs {
		if edge, ok := parsePromptLink(modeInputs[field]); ok {
			prim, exists := prompt[edge.NodeID]
			if edge.Slot != 0 || !exists || jsonString(prim["class_type"]) != spec.PrimitiveFloatClass {
				return nil, nil, nil, nil, modeInvalidFault(field, "expected literal or PrimitiveFloat slot 0 output")
			}
			modeInputs[field], candidateRoots[edge.NodeID] = nodeInputs(prim)["value"], true
		}
	}
	outputs, computedByName, err := evaluateModeOutputs(spec, modeInputs)
	if err != nil {
		return nil, nil, nil, nil, err
	}
	for nodeID, slot := range controlled {
		if !spec.boolSlots[slot] {
			return nil, nil, nil, nil, modeInvalidFault(nodeID+".switch", "switch requires boolean mode output slot")
		}
		resolvedSwitches[nodeID], _ = outputs[slot].(bool)
	}
	for nodeID, active := range resolvedSwitches {
		inMap := nodeInputs(prompt[nodeID])
		selected := "on_false"
		if active {
			selected = "on_true"
		}
		selEdge, ok := parsePromptLink(inMap[selected])
		if !ok || prompt[selEdge.NodeID] == nil {
			return nil, nil, nil, nil, diag.NewFault(contract.ErrValidation, fmt.Sprintf("WORKFLOW_MODE_INPUT_MISSING: %s.%s invalid", nodeID, selected), map[string]any{"field": nodeID + "." + selected})
		}
		for _, branch := range []string{"on_true", "on_false"} {
			if edge, isEdge := parsePromptLink(inMap[branch]); isEdge {
				candidateRoots[edge.NodeID] = true
			}
		}
	}
	return outputs, computedByName, resolvedSwitches, candidateRoots, nil
}

func foldModeOutputsAndRules(spec *workflowModesSpec, prompt map[string]map[string]any, modeID string, outputs []any, candidateRoots map[string]bool) (map[string]map[string]any, error) {
	normalized := deepClonePromptMap(prompt)
	for nodeID, node := range normalized {
		nodeIn, ok := node["inputs"].(map[string]any)
		if !ok {
			continue
		}
		for inName, val := range nodeIn {
			if edge, isEdge := parsePromptLink(val); isEdge && edge.NodeID == modeID {
				if edge.Slot < 0 || edge.Slot >= len(outputs) {
					return nil, modeInvalidFault(nodeID+"."+inName, "mode output slot out of range")
				}
				nodeIn[inName] = outputs[edge.Slot]
			}
		}
		ct := jsonString(node["class_type"])
		for _, rule := range spec.PostFoldRules {
			if flagVal, isBool := nodeIn[rule.WhenInputFalse].(bool); ct == rule.ClassType && isBool && !flagVal {
				dropped := nodeIn[rule.DropLinkedInput]
				delete(nodeIn, rule.DropLinkedInput)
				if refEdge, isEdge := parsePromptLink(dropped); isEdge && prompt[refEdge.NodeID] != nil {
					candidateRoots[refEdge.NodeID] = true
				}
				for setKey, setVal := range rule.SetInputs {
					nodeIn[setKey] = deepCloneAny(setVal)
				}
			}
		}
	}
	return normalized, nil
}

func pruneModeCandidates(spec *workflowModesSpec, prompt, normalized map[string]map[string]any, modeID string, resolvedSwitches, candidateRoots map[string]bool, partialTargets []string, objectInfo map[string]any) map[string]map[string]any {
	candidates := collectPromptAncestors(prompt, candidateRoots)
	for nodeID, active := range resolvedSwitches {
		if nodeIn, ok := normalized[nodeID]["inputs"].(map[string]any); ok {
			if active {
				delete(nodeIn, "on_false")
			} else {
				delete(nodeIn, "on_true")
			}
		}
	}
	delete(normalized, modeID)
	preserve := make(map[string]bool)
	for nodeID, node := range normalized {
		if !candidates[nodeID] || (partialTargets == nil && isWorkflowOutputClass(spec, jsonString(node["class_type"]), objectInfo)) {
			preserve[nodeID] = true
		}
	}
	for _, t := range partialTargets {
		if normalized[t] != nil {
			preserve[t] = true
		}
	}
	needed := collectPromptAncestors(normalized, preserve)
	out := make(map[string]map[string]any, len(normalized))
	for nodeID, node := range normalized {
		if !candidates[nodeID] || needed[nodeID] {
			out[nodeID] = node
		}
	}
	return out
}

func normalizePromptWithSpecs(spec *workflowModesSpec, prompt map[string]map[string]any, partialTargets []string, objectInfo map[string]any) (map[string]map[string]any, map[string]any, error) {
	modeID, found, err := findSingleModeNode(spec, prompt)
	if err != nil || !found {
		if !found && err == nil {
			return deepClonePromptMap(prompt), nil, nil
		}
		return nil, nil, err
	}
	outputs, computedByName, resolvedSwitches, candidateRoots, err := resolveModeSwitches(spec, prompt, modeID)
	if err != nil {
		return nil, nil, err
	}
	normalized, err := foldModeOutputsAndRules(spec, prompt, modeID, outputs, candidateRoots)
	if err != nil {
		return nil, nil, err
	}
	return pruneModeCandidates(spec, prompt, normalized, modeID, resolvedSwitches, candidateRoots, partialTargets, objectInfo), computedByName, nil
}

func sanitizeCompiledGraph(spec *workflowModesSpec, graph map[string]map[string]any, computedModes map[string]any, outputStages map[string]string, objectInfo map[string]any) map[string]map[string]any {
	cleaned := graph
	hasSaveImage := false
	for _, node := range cleaned {
		hasSaveImage = hasSaveImage || jsonString(node["class_type"]) == "SaveImage"
	}
	if hasSaveImage && len(computedModes) > 0 && len(outputStages) > 0 {
		stageGates := map[string]string{"pose": "use_controlnet", "wash": "use_wash", "refined": "use_upscale"}
		for nodeID, stage := range outputStages {
			if node := cleaned[nodeID]; node != nil && jsonString(node["class_type"]) == "PreviewImage" {
				if active, ok := computedModes[stageGates[stage]].(bool); ok && !active {
					delete(cleaned, nodeID)
				}
			}
		}
	}
	roots := make(map[string]bool)
	for nodeID, node := range cleaned {
		if isWorkflowOutputClass(spec, jsonString(node["class_type"]), objectInfo) {
			roots[nodeID] = true
		}
	}
	if len(roots) == 0 {
		return cleaned
	}
	reachable := collectPromptAncestors(cleaned, roots)
	pruned := make(map[string]map[string]any, len(reachable))
	for nodeID, node := range cleaned {
		if reachable[nodeID] {
			pruned[nodeID] = node
		}
	}
	return pruned
}

func applyShorthandModeToggles(overrides map[string]any) map[string]any {
	out := make(map[string]any, len(overrides))
	for k, v := range overrides {
		out[k] = v
	}
	if v, ok := out["enable_img2img"].(bool); ok {
		if _, hasExplicit := out["source"]; !hasExplicit {
			if v {
				out["source"] = "scene"
			} else {
				out["source"] = "empty"
			}
		}
		delete(out, "enable_img2img")
	}
	for alias, canonical := range map[string]string{
		"enable_inpaint": "mask_erase_enabled", "enable_hires": "upscale_enabled", "enable_upscale": "upscale_enabled",
		"enable_controlnet": "controlnet_enabled", "enable_ipadapter": "ipadapter_enabled", "enable_wash": "wash_enabled", "enable_face": "face_enabled",
	} {
		if v, exists := out[alias]; exists {
			if _, hasCanonical := out[canonical]; !hasCanonical {
				out[canonical] = v
			}
			delete(out, alias)
		}
	}
	return out
}

func evaluateModeOutputs(spec *workflowModesSpec, inputs map[string]any) ([]any, map[string]any, error) {
	parsed := make(map[string]any, len(spec.Inputs))
	for _, rule := range spec.Inputs {
		raw, exists := inputs[rule.Name]
		if !exists {
			return nil, nil, modeInvalidFault(rule.Name, "missing mode input")
		}
		switch rule.Kind {
		case "enum":
			s, isStr := raw.(string)
			if !isStr || !slices.Contains(rule.Allowed, s) {
				return nil, nil, modeInvalidFault(rule.Name, "invalid enum choice")
			}
			parsed[rule.Name] = s
		case "bool":
			b, isBool := raw.(bool)
			if !isBool {
				return nil, nil, modeInvalidFault(rule.Name, "expected boolean value")
			}
			parsed[rule.Name] = b
		case "ratio", "number":
			f, ok := strictModeFloat(raw)
			if !ok || (rule.Kind == "ratio" && (f < 0.0 || f > 1.0)) {
				return nil, nil, modeInvalidFault(rule.Name, "invalid numeric value")
			}
			parsed[rule.Name] = f
		default:
			return nil, nil, diag.NewFault(contract.ErrInternal, "unknown workflow_modes input kind "+rule.Kind, nil)
		}
	}
	computed := make(map[string]any, len(spec.Outputs))
	outputs := make([]any, len(spec.Outputs))
	for _, outRule := range spec.Outputs {
		val, err := evalModeExpr(outRule.Expr, parsed, computed)
		if err != nil {
			return nil, nil, err
		}
		if outRule.Slot < 0 || outRule.Slot >= len(outputs) {
			return nil, nil, diag.NewFault(contract.ErrInternal, "invalid mode output slot ordering", nil)
		}
		computed[outRule.Name], outputs[outRule.Slot] = val, val
	}
	return outputs, computed, nil
}

func evalModeExpr(expr modeExprSpec, parsed, computed map[string]any) (any, error) {
	switch expr.Op {
	case "eq":
		lhs, _ := parsed[expr.Input].(string)
		rhs, _ := expr.Value.(string)
		return lhs == rhs, nil
	case "and_nonzero":
		flag, _ := parsed[expr.Flag].(bool)
		num, _ := parsed[expr.Number].(float64)
		return flag && num != 0.0, nil
	case "gt":
		num, ok1 := parsed[expr.Input].(float64)
		thresh, ok2 := strictModeFloat(expr.Value)
		if !ok1 || !ok2 {
			return nil, diag.NewFault(contract.ErrInternal, "invalid gt expression in workflow_modes.json", nil)
		}
		return num > thresh, nil
	case "input":
		return parsed[expr.Input], nil
	case "if_output_else":
		if expr.ElseValue == nil {
			return nil, diag.NewFault(contract.ErrInternal, "missing elseValue in workflow_modes.json", nil)
		}
		if cond, _ := computed[expr.Condition].(bool); !cond {
			return *expr.ElseValue, nil
		}
		thenVal, ok := parsed[expr.ThenInput].(float64)
		if !ok {
			return nil, diag.NewFault(contract.ErrInternal, "invalid thenInput in workflow_modes.json", nil)
		}
		return thenVal, nil
	default:
		return nil, diag.NewFault(contract.ErrInternal, "unknown workflow_modes op "+expr.Op, nil)
	}
}

func strictModeFloat(raw any) (float64, bool) {
	if _, isBool := raw.(bool); isBool {
		return 0, false
	}
	var f float64
	switch v := raw.(type) {
	case float64:
		f = v
	case float32:
		f = float64(v)
	case int:
		f = float64(v)
	case int64:
		f = float64(v)
	default:
		return 0, false
	}
	return f, !math.IsNaN(f) && !math.IsInf(f, 0)
}

func parsePromptLink(val any) (promptLinkRef, bool) {
	arr, ok := val.([]any)
	if !ok || len(arr) != 2 {
		return promptLinkRef{}, false
	}
	nodeID, isStr := arr[0].(string)
	_, isBool := arr[1].(bool)
	if !isStr || strings.TrimSpace(nodeID) == "" || isBool {
		return promptLinkRef{}, false
	}
	switch s := arr[1].(type) {
	case int:
		return promptLinkRef{NodeID: nodeID, Slot: s}, true
	case int64:
		return promptLinkRef{NodeID: nodeID, Slot: int(s)}, true
	case float64:
		if math.Trunc(s) == s {
			return promptLinkRef{NodeID: nodeID, Slot: int(s)}, true
		}
	}
	return promptLinkRef{}, false
}

func collectPromptAncestors(prompt map[string]map[string]any, roots map[string]bool) map[string]bool {
	visited := make(map[string]bool, len(roots))
	stack := make([]string, 0, len(roots))
	for id := range roots {
		stack = append(stack, id)
	}
	for len(stack) > 0 {
		curr := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		if node := prompt[curr]; node != nil && !visited[curr] {
			visited[curr] = true
			for _, val := range nodeInputs(node) {
				if edge, ok := parsePromptLink(val); ok {
					stack = append(stack, edge.NodeID)
				}
			}
		}
	}
	return visited
}

func nodeInputs(node map[string]any) map[string]any {
	if m, ok := node["inputs"].(map[string]any); ok {
		return m
	}
	return map[string]any{}
}

func nodeMapToAny(in map[string]map[string]any) map[string]any {
	out := make(map[string]any, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func modeInvalidFault(field, detail string) error {
	return diag.NewFault(contract.ErrValidation, fmt.Sprintf("WORKFLOW_MODE_PARAMETER_INVALID: %s: %s", field, detail), map[string]any{"field": field})
}
