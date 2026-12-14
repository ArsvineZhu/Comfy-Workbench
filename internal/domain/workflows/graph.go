package workflows

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"

	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
)

const (
	lgModeMuted             = 0x02
	lgModeBypassed          = 0x04
	defaultSubgraphInputID  = -0x0a
	defaultSubgraphOutputID = -0x14
	maxSubgraphDepth        = 0x10
	linkTupleMinLen         = 0x05
)

type linkEdge struct {
	ID, OriginSlot, TargetSlot int
	OriginID, TargetID         string
}

type lgInputPin struct {
	Name, Label, PinType string
	LinkID               *int
	HasWidget            bool
}

type lgOutputPin struct{ Name, Label, PinType string }

type lgNode struct {
	ID, Type, Title    string
	Mode               int
	Inputs             []lgInputPin
	Outputs            []lgOutputPin
	WidgetsValues      []any
	WidgetsValuesNamed map[string]any
}

type sgPortDef struct{ Name, Label, PinType string }

type lgSubgraph struct {
	ID, Name, InputNodeID, OutputNodeID string
	Inputs, Outputs                     []sgPortDef
	Nodes                               []lgNode
	Links                               []linkEdge
}

type promptBindingSpec struct{ Key, NodeLocatorID, InputName string }
type inputTarget struct{ NodeID, InputName string }

type parsedWorkflow struct {
	Name, WorkflowID                     string
	sourcePath                           string
	HasModes                             bool
	SubgraphCount                        int
	PromptGraph                          map[string]map[string]any
	NodeTitles, OutputStages             map[string]string
	Bindings                             map[string]promptBindingSpec
	CallTargets                          map[string][]inputTarget
	CallDefaults                         map[string]any
	CallTypes, CallLabels, CallNodeTypes map[string]string
	baseControls                         []resolvedControlMeta
	baseControlIdx                       map[string]resolvedControlMeta
	baseModeInputs, baseOutputNodes      []string
}

type resolvedWire struct {
	isLink, hasLiteral bool
	nodeID, callParam  string
	slot               int
	literal            any
}

func (w resolvedWire) toInputValue() (any, bool) {
	if w.isLink {
		return []any{w.nodeID, w.slot}, true
	}
	if w.hasLiteral {
		return deepCloneAny(w.literal), true
	}
	return nil, false
}

type flattenState struct {
	specs                                        *compiledSpecs
	subgraphs                                    map[string]lgSubgraph
	prompt                                       map[string]map[string]any
	titles, callTypes, callLabels, callNodeTypes map[string]string
	callTargets                                  map[string][]inputTarget
	callDefaults                                 map[string]any
}

func isFileWithinDir(root, candidate string) bool {
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return false
	}
	if realR, rErr := filepath.EvalSymlinks(absRoot); rErr == nil {
		absRoot = realR
	}
	absCand, err := filepath.Abs(candidate)
	if err != nil {
		return false
	}
	realCand, err := filepath.EvalSymlinks(absCand)
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(absRoot, realCand)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func loadWorkflowsFromDirCached(dir string, specs *compiledSpecs, prevCache map[string]cachedWorkflowFile) (map[string]*parsedWorkflow, []string, map[string]cachedWorkflowFile, error) {
	if strings.TrimSpace(dir) == "" {
		return map[string]*parsedWorkflow{}, []string{}, map[string]cachedWorkflowFile{}, nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return map[string]*parsedWorkflow{}, []string{}, map[string]cachedWorkflowFile{}, nil
		}
		return nil, nil, nil, diag.Wrap(err, contract.ErrDataDirUnusable, "failed reading workflows directory", map[string]any{"dir": dir})
	}
	byName, names, nextCache := make(map[string]*parsedWorkflow), []string{}, make(map[string]cachedWorkflowFile, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(strings.ToLower(entry.Name()), ".json") {
			continue
		}
		fullPath := filepath.Join(dir, entry.Name())
		if !isFileWithinDir(dir, fullPath) {
			return nil, nil, nil, diag.NewFault(contract.ErrValidation, "workflow file escapes workflows directory", map[string]any{"file": entry.Name()})
		}
		st, err := os.Stat(fullPath)
		if err != nil {
			return nil, nil, nil, diag.Wrap(err, contract.ErrDataDirUnusable, "failed statting workflow file", map[string]any{"file": entry.Name()})
		}
		statKey := workflowFileStatKey{mtimeNano: st.ModTime().UnixNano(), size: st.Size()}
		wfName := strings.TrimSuffix(entry.Name(), filepath.Ext(entry.Name()))
		var parsed *parsedWorkflow
		if hit, ok := prevCache[fullPath]; ok && hit.key == statKey && hit.parsed != nil {
			parsed = hit.parsed
		} else {
			raw, rErr := os.ReadFile(fullPath)
			if rErr != nil {
				return nil, nil, nil, diag.Wrap(rErr, contract.ErrDataDirUnusable, "failed reading workflow file", map[string]any{"file": entry.Name()})
			}
			parsed, err = parseWorkflowBytes(wfName, raw, specs)
			if err != nil {
				return nil, nil, nil, err
			}
			parsed.sourcePath = fullPath
		}
		nextCache[fullPath] = cachedWorkflowFile{key: statKey, parsed: parsed}
		byName[wfName], byName[entry.Name()], names = parsed, parsed, append(names, wfName)
	}
	sort.Strings(names)
	return byName, names, nextCache, nil
}

func parseWorkflowBytes(name string, raw []byte, specs *compiledSpecs) (*parsedWorkflow, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var root map[string]any
	if err := dec.Decode(&root); err != nil {
		return nil, diag.Wrap(err, contract.ErrValidation, "invalid workflow json", map[string]any{"workflow": name})
	}
	var wf *parsedWorkflow
	var err error
	if _, hasNodes := root["nodes"].([]any); hasNodes {
		wf, err = parseLiteGraphWorkflow(name, root, specs)
	} else {
		wf, err = parseAPIPromptWorkflow(name, root, specs)
	}
	if err != nil {
		return nil, err
	}
	metas, modeInputs, outputNodes := computeWorkflowControls(wf, specs, nil)
	wf.baseControls, wf.baseControlIdx = metas, indexControlMetas(metas)
	wf.baseModeInputs, wf.baseOutputNodes = modeInputs, outputNodes
	return wf, nil
}

func parseAPIPromptWorkflow(name string, root map[string]any, specs *compiledSpecs) (*parsedWorkflow, error) {
	graph, titles, hasModes := make(map[string]map[string]any, len(root)), make(map[string]string, len(root)), false
	for nodeID, val := range root {
		nm, _ := val.(map[string]any)
		ct := jsonString(nm["class_type"])
		if ct == "" {
			continue
		}
		hasModes = hasModes || ct == specs.modes.ModeClass
		inputs, _ := deepCloneAny(nm["inputs"]).(map[string]any)
		if inputs == nil {
			inputs = map[string]any{}
		}
		nodeCopy := map[string]any{"class_type": ct, "inputs": inputs}
		if meta, isMap := nm["_meta"].(map[string]any); isMap {
			if t := jsonString(meta["title"]); t != "" {
				titles[nodeID], nodeCopy["_meta"] = t, map[string]any{"title": t}
			}
		}
		graph[nodeID] = nodeCopy
	}
	if len(graph) == 0 {
		return nil, diag.NewFault(contract.ErrValidation, "workflow json contains no executable nodes", map[string]any{"workflow": name})
	}
	return &parsedWorkflow{Name: name, HasModes: hasModes, PromptGraph: graph, NodeTitles: titles, Bindings: map[string]promptBindingSpec{}, OutputStages: map[string]string{}, CallTargets: map[string][]inputTarget{}, CallDefaults: map[string]any{}, CallTypes: map[string]string{}, CallLabels: map[string]string{}, CallNodeTypes: map[string]string{}}, nil
}

func parseLiteGraphWorkflow(name string, root map[string]any, specs *compiledSpecs) (*parsedWorkflow, error) {
	rootNodes, err := decodeLGNodes(root["nodes"])
	if err != nil {
		return nil, diag.Wrap(err, contract.ErrValidation, "invalid LiteGraph nodes array", map[string]any{"workflow": name})
	}
	subgraphs := map[string]lgSubgraph{}
	if defs, ok := root["definitions"].(map[string]any); ok {
		for _, sgMap := range asMapSlice(defs["subgraphs"]) {
			sg, sgErr := decodeSubgraph(sgMap)
			if sgErr != nil {
				return nil, sgErr
			}
			if sg.ID != "" {
				subgraphs[sg.ID] = sg
			}
		}
	}
	bindings, outputStages := decodePromptIDEExtras(root["extra"])
	st := &flattenState{specs: specs, subgraphs: subgraphs, prompt: map[string]map[string]any{}, titles: map[string]string{}, callTargets: map[string][]inputTarget{}, callDefaults: map[string]any{}, callTypes: map[string]string{}, callLabels: map[string]string{}, callNodeTypes: map[string]string{}}
	if _, err := st.flattenScope("", rootNodes, decodeLGLinks(root["links"]), nil, "", "", 0, map[string]bool{}); err != nil {
		return nil, err
	}
	if len(st.prompt) == 0 {
		return nil, diag.NewFault(contract.ErrValidation, "LiteGraph workflow produced empty prompt graph", map[string]any{"workflow": name})
	}
	hasModes := false
	for _, n := range st.prompt {
		hasModes = hasModes || jsonString(n["class_type"]) == specs.modes.ModeClass
	}
	return &parsedWorkflow{Name: name, WorkflowID: jsonString(root["id"]), HasModes: hasModes, SubgraphCount: len(subgraphs), PromptGraph: st.prompt, NodeTitles: st.titles, Bindings: bindings, OutputStages: outputStages, CallTargets: st.callTargets, CallDefaults: st.callDefaults, CallTypes: st.callTypes, CallLabels: st.callLabels, CallNodeTypes: st.callNodeTypes}, nil
}

type scopeWireResolver struct {
	prefix, inputNodeID string
	boundaryIn          map[int]resolvedWire
	nodesByID           map[string]lgNode
	linkByID            map[int]linkEdge
	inEdgeByTarget      map[string]map[int]linkEdge
	subOutputs          map[string]map[int]resolvedWire
}

func newScopeWireResolver(prefix, inputNodeID string, nodes []lgNode, links []linkEdge, boundaryIn map[int]resolvedWire) *scopeWireResolver {
	r := &scopeWireResolver{
		prefix: prefix, inputNodeID: inputNodeID, boundaryIn: boundaryIn,
		nodesByID: make(map[string]lgNode, len(nodes)), linkByID: make(map[int]linkEdge, len(links)),
		inEdgeByTarget: make(map[string]map[int]linkEdge), subOutputs: make(map[string]map[int]resolvedWire),
	}
	for _, n := range nodes {
		r.nodesByID[n.ID] = n
	}
	for _, l := range links {
		r.linkByID[l.ID] = l
		if r.inEdgeByTarget[l.TargetID] == nil {
			r.inEdgeByTarget[l.TargetID] = map[int]linkEdge{}
		}
		r.inEdgeByTarget[l.TargetID][l.TargetSlot] = l
	}
	return r
}

func (r *scopeWireResolver) resolveInputSlot(n lgNode, slotIdx int, seen map[string]bool) (resolvedWire, bool) {
	if slotIdx < len(n.Inputs) && n.Inputs[slotIdx].LinkID != nil {
		if edge, ok := r.linkByID[*n.Inputs[slotIdx].LinkID]; ok {
			return r.resolveOrigin(edge.OriginID, edge.OriginSlot, seen), true
		}
	}
	if edge, hasEdge := r.inEdgeByTarget[n.ID][slotIdx]; hasEdge {
		return r.resolveOrigin(edge.OriginID, edge.OriginSlot, seen), true
	}
	return resolvedWire{}, false
}

func (r *scopeWireResolver) resolveOrigin(originID string, originSlot int, seen map[string]bool) resolvedWire {
	visitKey := originID + "#" + strconv.Itoa(originSlot)
	if seen[visitKey] {
		return resolvedWire{}
	}
	nextSeen := make(map[string]bool, len(seen)+1)
	for k, v := range seen {
		nextSeen[k] = v
	}
	nextSeen[visitKey] = true
	if r.inputNodeID != "" && originID == r.inputNodeID {
		return r.boundaryIn[originSlot]
	}
	srcNode, exists := r.nodesByID[originID]
	if !exists || srcNode.Mode == lgModeMuted {
		return resolvedWire{}
	}
	if srcNode.Mode == lgModeBypassed {
		if s := findBypassSlot(srcNode, originSlot); s >= 0 {
			w, _ := r.resolveInputSlot(srcNode, s, nextSeen)
			return w
		}
		return resolvedWire{}
	}
	switch srcNode.Type {
	case "Reroute":
		w, _ := r.resolveInputSlot(srcNode, 0, nextSeen)
		return w
	case "PrimitiveNode":
		if len(srcNode.WidgetsValues) > 0 {
			return resolvedWire{hasLiteral: true, literal: deepCloneAny(srcNode.WidgetsValues[0])}
		}
		return resolvedWire{}
	}
	if sgOut, isSG := r.subOutputs[originID]; isSG {
		return sgOut[originSlot]
	}
	return resolvedWire{isLink: true, nodeID: qualifyNodeID(r.prefix, originID), slot: originSlot}
}

func isNonExecutableLGNode(n lgNode) bool {
	if n.Mode == lgModeMuted || n.Mode == lgModeBypassed {
		return true
	}
	switch n.Type {
	case "Note", "MarkdownNote", "Reroute", "PrimitiveNode":
		return true
	default:
		return false
	}
}

func (st *flattenState) flattenScope(prefix string, nodes []lgNode, links []linkEdge, boundaryIn map[int]resolvedWire, inputNodeID, outputNodeID string, depth int, activeSubgraphs map[string]bool) (map[int]resolvedWire, error) {
	if depth > maxSubgraphDepth {
		return nil, diag.NewFault(contract.ErrValidation, "subgraph nesting exceeds maximum depth", nil)
	}
	resolver := newScopeWireResolver(prefix, inputNodeID, nodes, links, boundaryIn)
	for _, n := range topoSortScopeNodes(nodes, links) {
		if isNonExecutableLGNode(n) {
			continue
		}
		fullID := qualifyNodeID(prefix, n.ID)
		pinFn := func(slotIdx int) (resolvedWire, bool) {
			return resolver.resolveInputSlot(n, slotIdx, map[string]bool{})
		}
		if sg, isSubgraph := st.subgraphs[n.Type]; isSubgraph {
			if activeSubgraphs[sg.ID] || activeSubgraphs[n.Type] {
				return nil, diag.NewFault(contract.ErrValidation, "cyclic LiteGraph subgraph reference detected", map[string]any{"subgraph": n.Type})
			}
			nextActive := make(map[string]bool, len(activeSubgraphs)+2)
			for k, v := range activeSubgraphs {
				nextActive[k] = v
			}
			nextActive[sg.ID], nextActive[n.Type] = true, true
			st.callNodeTypes[fullID] = sg.Name
			childOut, err := st.flattenScope(fullID, sg.Nodes, sg.Links, st.buildSubgraphBoundary(fullID, n, sg, pinFn), sg.InputNodeID, sg.OutputNodeID, depth+1, nextActive)
			if err != nil {
				return nil, err
			}
			resolver.subOutputs[n.ID] = childOut
			continue
		}
		nodeObj := map[string]any{"class_type": n.Type, "inputs": st.extractStandardNodeInputs(fullID, n, pinFn)}
		if title := strings.TrimSpace(n.Title); title != "" {
			st.titles[fullID], nodeObj["_meta"] = title, map[string]any{"title": title}
		}
		st.prompt[fullID] = nodeObj
	}
	outWires := make(map[int]resolvedWire)
	for _, l := range links {
		if outputNodeID != "" && l.TargetID == outputNodeID {
			outWires[l.TargetSlot] = resolver.resolveOrigin(l.OriginID, l.OriginSlot, map[string]bool{})
		}
	}
	return outWires, nil
}

func findBypassSlot(srcNode lgNode, originSlot int) int {
	if originSlot >= 0 && originSlot < len(srcNode.Outputs) && srcNode.Outputs[originSlot].PinType != "" {
		for idx, pin := range srcNode.Inputs {
			if strings.EqualFold(pin.PinType, srcNode.Outputs[originSlot].PinType) {
				return idx
			}
		}
	}
	if originSlot >= 0 && originSlot < len(srcNode.Inputs) {
		return originSlot
	}
	if len(srcNode.Inputs) > 0 {
		return 0
	}
	return -1
}

func (st *flattenState) buildSubgraphBoundary(callFullID string, callNode lgNode, sg lgSubgraph, resolvePin func(int) (resolvedWire, bool)) map[int]resolvedWire {
	widgetDefaults := st.decodeSubgraphCallWidgets(callNode, sg)
	boundary := make(map[int]resolvedWire, len(sg.Inputs))
	for slotIdx, sgIn := range sg.Inputs {
		paramKey := callFullID + ":" + sgIn.Name
		st.callTypes[paramKey] = sgIn.PinType
		if sgIn.Label != "" {
			st.callLabels[paramKey] = sgIn.Label
		}
		if val, hasDef := widgetDefaults[sgIn.Name]; hasDef {
			st.callDefaults[paramKey] = deepCloneAny(val)
		}
		if wire, linked := resolvePin(slotIdx); linked && (wire.isLink || wire.hasLiteral) {
			boundary[slotIdx] = wire
		} else if val, hasDef := widgetDefaults[sgIn.Name]; hasDef {
			boundary[slotIdx] = resolvedWire{hasLiteral: true, literal: deepCloneAny(val), callParam: paramKey}
		}
	}
	return boundary
}

func (st *flattenState) decodeSubgraphCallWidgets(callNode lgNode, sg lgSubgraph) map[string]any {
	out, wvIdx := make(map[string]any, len(sg.Inputs)), 0
	for slotIdx, sgIn := range sg.Inputs {
		consumesSlot := false
		if slotIdx < len(callNode.Inputs) {
			consumesSlot = callNode.Inputs[slotIdx].HasWidget
		} else {
			for _, part := range strings.Split(sgIn.PinType, ",") {
				if st.specs.subgraphWidgetSet[strings.ToUpper(strings.TrimSpace(part))] {
					consumesSlot = true
					break
				}
			}
		}
		if consumesSlot && wvIdx < len(callNode.WidgetsValues) {
			out[sgIn.Name] = deepCloneAny(callNode.WidgetsValues[wvIdx])
			wvIdx++
		}
	}
	for k, v := range callNode.WidgetsValuesNamed {
		out[k] = deepCloneAny(v)
	}
	return out
}

func (st *flattenState) extractStandardNodeInputs(fullID string, n lgNode, resolvePin func(int) (resolvedWire, bool)) map[string]any {
	inputs := make(map[string]any)
	if slots, hasStatic := st.specs.nodes.StaticWidgetSlots[n.Type]; hasStatic {
		for idx, slotNamePtr := range slots {
			if slotNamePtr != nil && *slotNamePtr != "" && idx < len(n.WidgetsValues) && n.WidgetsValues[idx] != nil {
				inputs[*slotNamePtr] = deepCloneAny(n.WidgetsValues[idx])
			}
		}
	} else {
		wIdx := 0
		for _, pin := range n.Inputs {
			if pin.HasWidget && wIdx < len(n.WidgetsValues) {
				inputs[pin.Name] = deepCloneAny(n.WidgetsValues[wIdx])
				wIdx++
			}
		}
	}
	for k, v := range n.WidgetsValuesNamed {
		if k != "control_after_generate" && k != "upload" {
			inputs[k] = deepCloneAny(v)
		}
	}
	for slotIdx, pin := range n.Inputs {
		if wire, linked := resolvePin(slotIdx); linked {
			if val, ok := wire.toInputValue(); ok {
				inputs[pin.Name] = val
				if wire.callParam != "" {
					st.callTargets[wire.callParam] = append(st.callTargets[wire.callParam], inputTarget{NodeID: fullID, InputName: pin.Name})
				}
			}
		}
	}
	return inputs
}

func topoSortScopeNodes(nodes []lgNode, links []linkEdge) []lgNode {
	idxByID, deps := make(map[string]int, len(nodes)), make(map[string][]string, len(nodes))
	for i, n := range nodes {
		idxByID[n.ID] = i
	}
	for _, l := range links {
		if _, ok1 := idxByID[l.OriginID]; ok1 && l.OriginID != l.TargetID {
			if _, ok2 := idxByID[l.TargetID]; ok2 {
				deps[l.TargetID] = append(deps[l.TargetID], l.OriginID)
			}
		}
	}
	state, out := make(map[string]int, len(nodes)), make([]lgNode, 0, len(nodes))
	var visit func(id string)
	visit = func(id string) {
		if state[id] != 0 {
			return
		}
		state[id] = 1
		for _, dep := range deps[id] {
			visit(dep)
		}
		state[id], out = 2, append(out, nodes[idxByID[id]])
	}
	for _, n := range nodes {
		visit(n.ID)
	}
	return out
}

func qualifyNodeID(prefix, id string) string {
	if prefix == "" {
		return id
	}
	return prefix + ":" + id
}

func decodeLGNodes(raw any) ([]lgNode, error) {
	if _, ok := raw.([]any); !ok {
		return nil, diag.NewFault(contract.ErrValidation, "expected nodes array", nil)
	}
	var out []lgNode
	for _, m := range asMapSlice(raw) {
		n := lgNode{ID: jsonIDString(m["id"]), Type: jsonString(m["type"]), Title: jsonString(m["title"]), Mode: int(jsonInt64(m["mode"]))}
		for _, pm := range asMapSlice(m["inputs"]) {
			pin := lgInputPin{Name: jsonString(pm["name"]), Label: jsonString(pm["label"]), PinType: jsonString(pm["type"]), HasWidget: pm["widget"] != nil}
			if pm["link"] != nil {
				lid := int(jsonInt64(pm["link"]))
				pin.LinkID = &lid
			}
			n.Inputs = append(n.Inputs, pin)
		}
		for _, pm := range asMapSlice(m["outputs"]) {
			n.Outputs = append(n.Outputs, lgOutputPin{Name: jsonString(pm["name"]), Label: jsonString(pm["label"]), PinType: jsonString(pm["type"])})
		}
		switch wv := m["widgets_values"].(type) {
		case []any:
			n.WidgetsValues = wv
		case map[string]any:
			n.WidgetsValuesNamed = wv
		}
		if wvn, isMap := m["widgets_values_named"].(map[string]any); isMap {
			n.WidgetsValuesNamed = wvn
		}
		if n.ID != "" && n.Type != "" {
			out = append(out, n)
		}
	}
	return out, nil
}

func decodeLGLinks(raw any) []linkEdge {
	arr, _ := raw.([]any)
	var out []linkEdge
	for _, item := range arr {
		switch typed := item.(type) {
		case []any:
			if len(typed) >= linkTupleMinLen {
				out = append(out, linkEdge{ID: int(jsonInt64(typed[0])), OriginID: jsonIDString(typed[1]), OriginSlot: int(jsonInt64(typed[2])), TargetID: jsonIDString(typed[3]), TargetSlot: int(jsonInt64(typed[4]))})
			}
		case map[string]any:
			out = append(out, linkEdge{ID: int(jsonInt64(typed["id"])), OriginID: jsonIDString(typed["origin_id"]), OriginSlot: int(jsonInt64(typed["origin_slot"])), TargetID: jsonIDString(typed["target_id"]), TargetSlot: int(jsonInt64(typed["target_slot"]))})
		}
	}
	return out
}

func decodeSubgraph(m map[string]any) (lgSubgraph, error) {
	nodes, err := decodeLGNodes(m["nodes"])
	if err != nil {
		return lgSubgraph{}, err
	}
	decodePorts := func(v any) []sgPortDef {
		var ports []sgPortDef
		for _, pm := range asMapSlice(v) {
			ports = append(ports, sgPortDef{Name: jsonString(pm["name"]), Label: jsonString(pm["label"]), PinType: jsonString(pm["type"])})
		}
		return ports
	}
	sg := lgSubgraph{ID: jsonString(m["id"]), Name: jsonString(m["name"]), InputNodeID: strconv.Itoa(defaultSubgraphInputID), OutputNodeID: strconv.Itoa(defaultSubgraphOutputID), Nodes: nodes, Links: decodeLGLinks(m["links"]), Inputs: decodePorts(m["inputs"]), Outputs: decodePorts(m["outputs"])}
	if inNode, ok := m["inputNode"].(map[string]any); ok && inNode["id"] != nil {
		sg.InputNodeID = jsonIDString(inNode["id"])
	}
	if outNode, ok := m["outputNode"].(map[string]any); ok && outNode["id"] != nil {
		sg.OutputNodeID = jsonIDString(outNode["id"])
	}
	return sg, nil
}

func decodePromptIDEExtras(extraRaw any) (map[string]promptBindingSpec, map[string]string) {
	bindings, stages := map[string]promptBindingSpec{}, map[string]string{}
	extraMap, _ := extraRaw.(map[string]any)
	pide, _ := extraMap["prompt_ide"].(map[string]any)
	if rawStages, isMap := pide["outputStages"].(map[string]any); isMap {
		for k, v := range rawStages {
			if s := jsonString(v); s != "" {
				stages[k] = s
			}
		}
	}
	if rawBinds, isMap := pide["bindings"].(map[string]any); isMap {
		for key, v := range rawBinds {
			if bm, ok := v.(map[string]any); ok {
				bindings[key] = promptBindingSpec{Key: key, NodeLocatorID: jsonIDString(bm["nodeLocatorId"]), InputName: jsonString(bm["inputName"])}
			}
		}
	}
	return bindings, stages
}

func asMapSlice(v any) []map[string]any {
	arr, _ := v.([]any)
	var out []map[string]any
	for _, item := range arr {
		if m, ok := item.(map[string]any); ok {
			out = append(out, m)
		}
	}
	return out
}

func deepClonePromptMap(src map[string]map[string]any) map[string]map[string]any {
	out := make(map[string]map[string]any, len(src))
	for k, node := range src {
		if m, ok := deepCloneAny(node).(map[string]any); ok {
			out[k] = m
		}
	}
	return out
}

func deepCloneAny(v any) any {
	switch t := v.(type) {
	case json.Number:
		if !strings.ContainsAny(t.String(), ".eE") {
			if i, err := t.Int64(); err == nil {
				return i
			}
		}
		if f, err := t.Float64(); err == nil {
			return f
		}
		return t.String()
	case map[string]any:
		cp := make(map[string]any, len(t))
		for k, elem := range t {
			cp[k] = deepCloneAny(elem)
		}
		return cp
	case []any:
		cp := make([]any, len(t))
		for i, elem := range t {
			cp[i] = deepCloneAny(elem)
		}
		return cp
	default:
		return v
	}
}

func jsonString(v any) string {
	switch t := v.(type) {
	case string:
		return t
	case json.Number:
		return t.String()
	default:
		return ""
	}
}

func jsonIDString(v any) string {
	switch t := v.(type) {
	case string, json.Number:
		return fmt.Sprint(t)
	case int, int64, float64:
		return strconv.FormatInt(jsonInt64(t), 0x0a)
	default:
		return fmt.Sprint(v)
	}
}

func jsonInt64(v any) int64 {
	switch t := v.(type) {
	case int:
		return int64(t)
	case int64:
		return t
	case float64:
		return int64(t)
	case json.Number:
		if i, err := t.Int64(); err == nil {
			return i
		}
		f, _ := t.Float64()
		return int64(f)
	case string:
		i, _ := strconv.ParseInt(strings.TrimSpace(t), 0x0a, 1<<6)
		return i
	default:
		return 0
	}
}

type resolvedControlMeta struct {
	field   contract.ControlField
	targets []inputTarget
}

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
	covered, metas := make(map[string]bool), []resolvedControlMeta{}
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
		callID, inName := paramKey[:sep], paramKey[sep+1:]
		defVal, pinType, bindKey := wf.CallDefaults[paramKey], wf.CallTypes[paramKey], bindByLoc[paramKey].Key
		kind := classifyControlKind(bindKey, inName, pinType, defVal, specs)
		choices := resolveControlChoices(bindKey, inName, kind, defVal, specs, objectInfo)
		minP, maxP, stepP := resolveControlConstraints(bindKey, inName, specs)
		title := firstStr(wf.CallLabels[paramKey], resolveControlLabel(bindKey, inName, wf.CallNodeTypes[callID], specs))
		metas = append(metas, resolvedControlMeta{
			field:   contract.ControlField{Key: paramKey, BindingKey: bindKey, NodeID: callID, NodeTitle: title, InputName: inName, Group: resolveControlGroup(bindKey, inName, wf.CallNodeTypes[callID], targets, wf.PromptGraph, specs), Kind: kind, Default: deepCloneAny(defVal), Min: minP, Max: maxP, Step: stepP, Choices: choices},
			targets: targets,
		})
	}
	nodeIDs, outputNodes, modeInputs := make([]string, 0, len(wf.PromptGraph)), []string{}, []string{}
	for nid, node := range wf.PromptGraph {
		nodeIDs = append(nodeIDs, nid)
		if specs.modes.outputSet[jsonString(node["class_type"])] {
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
		node := wf.PromptGraph[nid]
		ct := jsonString(node["class_type"])
		if ct == "PromptIDE" || specs.modes.outputSet[ct] || ct == specs.modes.SwitchClass {
			continue
		}
		inMap := nodeInputs(node)
		inNames := make([]string, 0, len(inMap))
		for k := range inMap {
			inNames = append(inNames, k)
		}
		sort.Strings(inNames)
		for _, inName := range inNames {
			targetID, val := nid+":"+inName, inMap[inName]
			if _, isLink := parsePromptLink(val); covered[targetID] || isLink {
				continue
			}
			bindKey, pinType := firstStr(bindByLoc[targetID].Key, inferred[targetID]), ""
			if ct == "LoadImage" && inName == "image" {
				pinType = "IMAGE_FILE"
			}
			kind := classifyControlKind(bindKey, inName, pinType, val, specs)
			choices := resolveControlChoices(bindKey, inName, kind, val, specs, objectInfo)
			if len(choices) > 0 && kind == "string" {
				kind = "enum"
			}
			minP, maxP, stepP := resolveControlConstraints(bindKey, inName, specs)
			title := firstStr(wf.NodeTitles[nid], resolveControlLabel(bindKey, inName, ct, specs))
			tSlice, ctrlKey := []inputTarget{{NodeID: nid, InputName: inName}}, targetID
			if ct == specs.modes.ModeClass {
				ctrlKey = inName
			}
			metas = append(metas, resolvedControlMeta{
				field:   contract.ControlField{Key: ctrlKey, BindingKey: bindKey, NodeID: nid, NodeTitle: title, InputName: inName, Group: resolveControlGroup(bindKey, inName, ct, tSlice, wf.PromptGraph, specs), Kind: kind, Default: deepCloneAny(val), Min: minP, Max: maxP, Step: stepP, Choices: choices},
				targets: tSlice,
			})
		}
	}
	sort.SliceStable(metas, func(i, j int) bool {
		if ri, rj := controlSortRank(metas[i].field, specs), controlSortRank(metas[j].field, specs); ri != rj {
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
	hasCkpt, hasW, hasH, loraIdx := false, false, false, 0
	for _, nid := range sortedNodeIDs {
		node := wf.PromptGraph[nid]
		inMap := nodeInputs(node)
		switch jsonString(node["class_type"]) {
		case "CheckpointLoaderSimple":
			if !hasCkpt && inMap["ckpt_name"] != nil {
				inferred[nid+":ckpt_name"], hasCkpt = "checkpoint", true
			}
		case "EmptyLatentImage":
			if !hasW && inMap["width"] != nil {
				inferred[nid+":width"], hasW = "width", true
			}
			if !hasH && inMap["height"] != nil {
				inferred[nid+":height"], hasH = "height", true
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

func resolveControlLabel(bindKey, inputName, fallbackTitle string, specs *compiledSpecs) string {
	for _, k := range []string{bindKey, inputName} {
		if lbl := firstStr(specs.nodes.LabelsEn[k], specs.nodes.Labels[k]); k != "" && lbl != "" {
			return lbl
		}
	}
	return firstStr(fallbackTitle, inputName)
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
