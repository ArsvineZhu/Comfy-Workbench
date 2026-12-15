package workflows

import (
	"comfy-workbench/internal/contract"
	"fmt"
	"slices"
	"sort"
	"strings"
)

func extractWorkflowControls(wf *parsedWorkflow, specs *compiledSpecs, objectInfo map[string]any) ([]resolvedControlMeta, []string, []string) {
	if len(objectInfo) == 0 && wf.baseControls != nil {
		return wf.baseControls, wf.baseModeInputs, wf.baseOutputNodes
	}
	return computeWorkflowControls(wf, specs, objectInfo)
}

func computeWorkflowControls(wf *parsedWorkflow, specs *compiledSpecs, objectInfo map[string]any) ([]resolvedControlMeta, []string, []string) {
	bindByLoc := make(map[string]promptBindingSpec, len(wf.Bindings))
	for _, b := range wf.Bindings {
		bindByLoc[b.NodeLocatorID+":"+b.InputName] = b
	}
	covered := make(map[string]bool)
	metas := []resolvedControlMeta{}
	callKeys := make([]string, 0, len(wf.CallTargets))
	for k := range wf.CallTargets {
		callKeys = append(callKeys, k)
	}
	sort.Strings(callKeys)
	for _, paramKey := range callKeys {
		targets := wf.CallTargets[paramKey]
		for _, t := range targets {
			covered[t.NodeID+":"+t.InputName] = true
		}
		sep := strings.LastIndexByte(paramKey, ':')
		if sep <= 0 {
			continue
		}
		callID := paramKey[:sep]
		inName := paramKey[sep+1:]
		defVal := wf.CallDefaults[paramKey]
		pinType := wf.CallTypes[paramKey]
		bindKey := bindByLoc[paramKey].Key
		kind := classifyControlKind(bindKey, inName, pinType, defVal, specs)
		choices := resolveControlChoices(bindKey, inName, kind, defVal, specs, objectInfo)
		if len(choices) > 0 && kind == "string" {
			kind = "enum"
		}
		minP, maxP, stepP := resolveControlConstraints(bindKey, inName, specs)
		group := resolveControlGroup(bindKey, inName, wf.CallNodeTypes[callID], targets, wf.PromptGraph, specs)
		isPost := isPostprocessControl(callID, group, targets, wf.PromptGraph, bindByLoc, specs)
		sgTitle := wf.CallNodeTypes[callID]
		labelZh, labelEn := resolveControlLocalizedLabels(bindKey, inName, sgTitle, wf.CallLabels[paramKey], isPost, specs)
		metas = append(metas, resolvedControlMeta{
			field: contract.ControlField{
				Key:        paramKey,
				BindingKey: bindKey,
				NodeID:     callID,
				NodeTitle:  firstStr(sgTitle, wf.CallLabels[paramKey], labelZh),
				InputName:  inName,
				Label:      labelZh,
				LabelEn:    labelEn,
				Group:      group,
				Kind:       kind,
				Advanced:   !isPrimaryControl(bindKey, inName, isPost, specs),
				Default:    deepCloneAny(defVal),
				Min:        minP,
				Max:        maxP,
				Step:       stepP,
				Choices:    choices,
			},
			targets: targets,
		})
	}
	nodeIDs := make([]string, 0, len(wf.PromptGraph))
	outputNodes := []string{}
	modeInputs := []string{}
	for nid, node := range wf.PromptGraph {
		nodeIDs = append(nodeIDs, nid)
		if isWorkflowOutputClass(&specs.modes, jsonString(node["class_type"]), objectInfo) {
			outputNodes = append(outputNodes, nid)
		}
	}
	sort.Strings(nodeIDs)
	sort.Strings(outputNodes)
	if wf.HasModes {
		for _, r := range specs.modes.Inputs {
			modeInputs = append(modeInputs, r.Name)
		}
	}
	inferred := inferDirectAPIBindings(wf, nodeIDs)
	for _, nid := range nodeIDs {
		if wf.SubgraphCount > 0 && strings.Contains(nid, ":") {
			continue
		}
		node := wf.PromptGraph[nid]
		ct := jsonString(node["class_type"])
		if ct == "PromptIDE" || isWorkflowOutputClass(&specs.modes, ct, objectInfo) || ct == specs.modes.SwitchClass {
			continue
		}
		inMap := nodeInputs(node)
		inNames := make([]string, 0, len(inMap))
		for k := range inMap {
			inNames = append(inNames, k)
		}
		sort.Strings(inNames)
		for _, inName := range inNames {
			targetID := nid + ":" + inName
			val := inMap[inName]
			if _, isLink := parsePromptLink(val); covered[targetID] || isLink {
				continue
			}
			bindKey := firstStr(bindByLoc[targetID].Key, inferred[targetID])
			pinType := ""
			if ct == "LoadImage" && inName == "image" {
				pinType = "IMAGE_FILE"
			}
			kind := classifyControlKind(bindKey, inName, pinType, val, specs)
			choices := resolveControlChoices(bindKey, inName, kind, val, specs, objectInfo)
			if len(choices) > 0 && kind == "string" {
				kind = "enum"
			}
			minP, maxP, stepP := resolveControlConstraints(bindKey, inName, specs)
			tSlice := []inputTarget{{NodeID: nid, InputName: inName}}
			ctrlKey := targetID
			if ct == specs.modes.ModeClass {
				ctrlKey = inName
			}
			group := resolveControlGroup(bindKey, inName, ct, tSlice, wf.PromptGraph, specs)
			isPost := isPostprocessControl(nid, group, tSlice, wf.PromptGraph, bindByLoc, specs)
			nodeTitle := firstStr(wf.NodeTitles[nid], ct)
			labelZh, labelEn := resolveControlLocalizedLabels(bindKey, inName, nodeTitle, "", isPost, specs)
			metas = append(metas, resolvedControlMeta{
				field: contract.ControlField{
					Key:        ctrlKey,
					BindingKey: bindKey,
					NodeID:     nid,
					NodeTitle:  firstStr(wf.NodeTitles[nid], labelZh),
					InputName:  inName,
					Label:      labelZh,
					LabelEn:    labelEn,
					Group:      group,
					Kind:       kind,
					Advanced:   !isPrimaryControl(bindKey, inName, isPost, specs),
					Default:    deepCloneAny(val),
					Min:        minP,
					Max:        maxP,
					Step:       stepP,
					Choices:    choices,
				},
				targets: tSlice,
			})
		}
	}
	wireImageToggleLinks(metas, wf.PromptGraph, specs)
	sort.SliceStable(metas, func(i, j int) bool {
		ri := controlSortRank(metas[i].field, specs)
		rj := controlSortRank(metas[j].field, specs)
		if ri != rj {
			return ri < rj
		}
		return metas[i].field.Key < metas[j].field.Key
	})
	return metas, modeInputs, outputNodes
}

func inferDirectAPIBindings(wf *parsedWorkflow, sortedNodeIDs []string) map[string]string {
	if len(wf.Bindings) > 0 {
		return nil
	}
	inferred := make(map[string]string)
	hasCkpt := false
	hasW := false
	hasH := false
	loraIdx := 0
	for _, nid := range sortedNodeIDs {
		node := wf.PromptGraph[nid]
		inMap := nodeInputs(node)
		switch jsonString(node["class_type"]) {
		case "CheckpointLoaderSimple":
			if !hasCkpt && inMap["ckpt_name"] != nil {
				inferred[nid+":ckpt_name"] = "checkpoint"
				hasCkpt = true
			}
		case "EmptyLatentImage":
			if !hasW && inMap["width"] != nil {
				inferred[nid+":width"] = "width"
				hasW = true
			}
			if !hasH && inMap["height"] != nil {
				inferred[nid+":height"] = "height"
				hasH = true
			}
		case "LoraLoader", "LoraLoaderModelOnly", "PromptIDELoraBlockWeight":
			if inMap["lora_name"] != nil {
				switch loraIdx {
				case 0:
					inferred[nid+":lora_name"] = "styleLora"
					if inMap["strength_model"] != nil {
						inferred[nid+":strength_model"] = "styleStrength"
					}
				case 1:
					inferred[nid+":lora_name"] = "characterLora"
					if inMap["strength_model"] != nil {
						inferred[nid+":strength_model"] = "characterStrength"
					}
				}
				loraIdx++
			}
		case "LoadImage":
			if inMap["image"] != nil && inferred[nid+":image"] == "" {
				inferred[nid+":image"] = "scene"
			}
		}
	}
	return inferred
}

func classifyControlKind(bindKey, inputName, pinType string, defVal any, specs *compiledSpecs) string {
	if specs.imageBindingSet[bindKey] || pinType == "IMAGE_FILE" {
		return "image"
	}
	if strings.EqualFold(pinType, "COMBO") {
		return "enum"
	}
	if rule, isModeIn := specs.modes.inputsByName[inputName]; isModeIn {
		if rule.Kind == "enum" || rule.Kind == "bool" {
			return rule.Kind
		}
		return "float"
	}
	if _, ok := specs.nodes.StaticOptionHints[inputName]; ok {
		return "enum"
	}
	if _, ok := specs.nodes.ComboObjectInfoMap[bindKey]; ok && bindKey != "" {
		return "enum"
	}
	if _, ok := specs.nodes.ComboObjectInfoMap[inputName]; ok && inputName != "image" {
		return "enum"
	}
	switch strings.ToUpper(strings.TrimSpace(pinType)) {
	case "BOOLEAN":
		return "bool"
	case "INT":
		return "int"
	case "FLOAT":
		return "float"
	}
	switch defVal.(type) {
	case bool:
		return "bool"
	case int, int64:
		return "int"
	case float64:
		if specs.seedInputSet[inputName] || inputName == "steps" || inputName == "width" || inputName == "height" || inputName == "batch_size" {
			return "int"
		}
		return "float"
	case string:
		if inputName == "image" {
			return "image"
		}
	}
	return "string"
}

func resolveControlChoices(bindKey, inputName, kind string, defVal any, specs *compiledSpecs, objectInfo map[string]any) []string {
	if kind != "enum" {
		return nil
	}
	var choices []string
	if rule, ok := specs.modes.inputsByName[inputName]; ok && len(rule.Allowed) > 0 {
		choices = append(choices, rule.Allowed...)
	}
	if len(choices) == 0 && len(objectInfo) > 0 {
		for _, k := range []string{bindKey, inputName} {
			if pair := specs.nodes.ComboObjectInfoMap[k]; k != "" && len(pair) == 2 {
				if extracted := extractObjectInfoCombo(objectInfo, pair[0], pair[1]); len(extracted) > 0 {
					choices = append(choices, extracted...)
					break
				}
			}
		}
	}
	if len(choices) == 0 {
		if hints := specs.nodes.StaticOptionHints[bindKey]; len(hints) > 0 {
			choices = append(choices, hints...)
		} else if hints := specs.nodes.StaticOptionHints[inputName]; len(hints) > 0 {
			choices = append(choices, hints...)
		}
	}
	if defStr, ok := defVal.(string); ok && strings.TrimSpace(defStr) != "" && !slices.Contains(choices, defStr) {
		choices = append([]string{defStr}, choices...)
	}
	return choices
}

func extractObjectInfoCombo(objectInfo map[string]any, className, fieldName string) []string {
	clsObj, _ := objectInfo[className].(map[string]any)
	inputObj, _ := clsObj["input"].(map[string]any)
	for _, section := range []string{"required", "optional"} {
		secMap, _ := inputObj[section].(map[string]any)
		if specTuple, _ := secMap[fieldName].([]any); len(specTuple) > 0 {
			if rawList, isCombo := specTuple[0].([]any); isCombo {
				var out []string
				for _, elem := range rawList {
					if s := fmt.Sprint(elem); s != "" {
						out = append(out, s)
					}
				}
				return out
			}
		}
	}
	return nil
}

func resolveControlConstraints(bindKey, inputName string, specs *compiledSpecs) (*float64, *float64, *float64) {
	clone := func(p *float64) *float64 {
		if p == nil {
			return nil
		}
		v := *p
		return &v
	}
	for _, k := range []string{bindKey, inputName} {
		if c, ok := specs.nodes.Constraints[k]; k != "" && ok {
			return clone(c.Min), clone(c.Max), clone(c.Step)
		}
	}
	return nil, nil, nil
}

func isPostprocessControl(nodeID, group string, targets []inputTarget, graph map[string]map[string]any, bindByLoc map[string]promptBindingSpec, specs *compiledSpecs) bool {
	if group == "postprocess" {
		return true
	}
	for _, t := range targets {
		if specs.postprocessClassSet[jsonString(graph[t.NodeID]["class_type"])] {
			return true
		}
	}
	prefix := nodeID + ":"
	for loc, spec := range bindByLoc {
		if strings.HasPrefix(loc, prefix) && specs.postprocessBindingSet[spec.Key] {
			return true
		}
	}
	return false
}

func isPrimaryControl(bindKey, inputName string, isPostprocess bool, specs *compiledSpecs) bool {
	lookup := firstStr(bindKey, inputName)
	_, inPrimary := specs.primaryKeyRank[lookup]
	return (!isPostprocess && inPrimary) || inputName == "upscale_by"
}

func resolveControlLocalizedLabels(bindKey, inputName, nodeTitle, callLabel string, isPostprocess bool, specs *compiledSpecs) (string, string) {
	lookupKeys := []string{bindKey, inputName}
	var baseZh, baseEn string
	for _, k := range lookupKeys {
		if k == "" {
			continue
		}
		if baseZh == "" {
			baseZh = specs.nodes.Labels[k]
		}
		if baseEn == "" {
			baseEn = specs.nodes.LabelsEn[k]
		}
	}
	formatSide := func(base, fallback string) string {
		if base != "" {
			if isPostprocess && inputName != "upscale_by" && nodeTitle != "" && !strings.Contains(base, nodeTitle) {
				return nodeTitle + " / " + base
			}
			return base
		}
		if callLabel != "" && nodeTitle != "" && !strings.Contains(callLabel, nodeTitle) {
			return nodeTitle + " / " + callLabel
		}
		return firstStr(callLabel, nodeTitle, fallback)
	}
	return formatSide(baseZh, inputName), formatSide(baseEn, inputName)
}

func wireImageToggleLinks(metas []resolvedControlMeta, graph map[string]map[string]any, specs *compiledSpecs) {
	if len(specs.nodes.ImageToggleInputs) == 0 {
		return
	}
	toggleByInput := make(map[string]string)
	for _, m := range metas {
		if m.field.Kind != "bool" {
			continue
		}
		isMode := jsonString(graph[m.field.NodeID]["class_type"]) == specs.modes.ModeClass
		if isMode || toggleByInput[m.field.InputName] == "" {
			toggleByInput[m.field.InputName] = m.field.Key
		}
	}
	for i := range metas {
		if metas[i].field.Kind == "image" && metas[i].field.BindingKey != "" {
			if toggleIn := specs.nodes.ImageToggleInputs[metas[i].field.BindingKey]; toggleIn != "" {
				metas[i].field.EnabledBy = toggleByInput[toggleIn]
			}
		}
	}
}

func resolveControlGroup(bindKey, inputName, nodeClass string, targets []inputTarget, graph map[string]map[string]any, specs *compiledSpecs) string {
	if bindKey == "" && len(targets) > 0 {
		allPost := true
		for _, t := range targets {
			allPost = allPost && specs.nodes.NodeClassGroups[jsonString(graph[t.NodeID]["class_type"])] == "postprocess"
		}
		if allPost {
			return "postprocess"
		}
	}
	if g := firstStr(specs.nodes.GroupRules[bindKey], specs.nodes.GroupRules[inputName], specs.nodes.NodeClassGroups[nodeClass]); g != "" {
		return g
	}
	for _, t := range targets {
		if g := specs.nodes.NodeClassGroups[jsonString(graph[t.NodeID]["class_type"])]; g != "" {
			return g
		}
	}
	return "sampling"
}

func controlSortRank(f contract.ControlField, specs *compiledSpecs) int {
	const secondaryBase = 1 << 10
	if r, ok := specs.primaryKeyRank[f.BindingKey]; f.BindingKey != "" && ok {
		return r
	}
	if r, ok := specs.primaryKeyRank[f.InputName]; ok && f.Group != "postprocess" {
		return r
	}
	switch f.Group {
	case "models":
		return secondaryBase
	case "sampling":
		return secondaryBase + (1 << 4)
	case "references":
		return secondaryBase + (1 << 5)
	default:
		return secondaryBase + (1 << 6)
	}
}
