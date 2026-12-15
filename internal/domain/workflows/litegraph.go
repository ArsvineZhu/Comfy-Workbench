package workflows

import (
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"strconv"
	"strings"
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
	ID         int
	OriginID   string
	OriginSlot int
	TargetID   string
	TargetSlot int
}

type lgInputPin struct {
	Name      string
	Label     string
	PinType   string
	LinkID    *int
	HasWidget bool
}

type lgOutputPin struct {
	Name    string
	Label   string
	PinType string
}

type lgNode struct {
	ID                 string
	Type               string
	Title              string
	Mode               int
	Inputs             []lgInputPin
	Outputs            []lgOutputPin
	WidgetsValues      []any
	WidgetsValuesNamed map[string]any
}

type sgPortDef struct {
	Name    string
	Label   string
	PinType string
}

type lgSubgraph struct {
	ID           string
	Name         string
	InputNodeID  string
	OutputNodeID string
	Inputs       []sgPortDef
	Outputs      []sgPortDef
	Nodes        []lgNode
	Links        []linkEdge
}

type promptBindingSpec struct {
	Key           string
	NodeLocatorID string
	InputName     string
}

type inputTarget struct {
	NodeID    string
	InputName string
}

type resolvedWire struct {
	isLink     bool
	hasLiteral bool
	nodeID     string
	callParam  string
	slot       int
	literal    any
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
	specs         *compiledSpecs
	subgraphs     map[string]lgSubgraph
	prompt        map[string]map[string]any
	titles        map[string]string
	callTargets   map[string][]inputTarget
	callDefaults  map[string]any
	callTypes     map[string]string
	callLabels    map[string]string
	callNodeTypes map[string]string
}

type scopeWireResolver struct {
	prefix         string
	inputNodeID    string
	boundaryIn     map[int]resolvedWire
	nodesByID      map[string]lgNode
	linkByID       map[int]linkEdge
	inEdgeByTarget map[string]map[int]linkEdge
	subOutputs     map[string]map[int]resolvedWire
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
	st := &flattenState{
		specs:         specs,
		subgraphs:     subgraphs,
		prompt:        map[string]map[string]any{},
		titles:        map[string]string{},
		callTargets:   map[string][]inputTarget{},
		callDefaults:  map[string]any{},
		callTypes:     map[string]string{},
		callLabels:    map[string]string{},
		callNodeTypes: map[string]string{},
	}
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
	return &parsedWorkflow{
		Name:          name,
		WorkflowID:    jsonString(root["id"]),
		HasModes:      hasModes,
		SubgraphCount: len(subgraphs),
		PromptGraph:   st.prompt,
		NodeTitles:    st.titles,
		Bindings:      bindings,
		OutputStages:  outputStages,
		CallTargets:   st.callTargets,
		CallDefaults:  st.callDefaults,
		CallTypes:     st.callTypes,
		CallLabels:    st.callLabels,
		CallNodeTypes: st.callNodeTypes,
	}, nil
}

func newScopeWireResolver(prefix, inputNodeID string, nodes []lgNode, links []linkEdge, boundaryIn map[int]resolvedWire) *scopeWireResolver {
	r := &scopeWireResolver{
		prefix:         prefix,
		inputNodeID:    inputNodeID,
		boundaryIn:     boundaryIn,
		nodesByID:      make(map[string]lgNode, len(nodes)),
		linkByID:       make(map[int]linkEdge, len(links)),
		inEdgeByTarget: make(map[string]map[int]linkEdge),
		subOutputs:     make(map[string]map[int]resolvedWire),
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
	return resolvedWire{
		isLink: true,
		nodeID: qualifyNodeID(r.prefix, originID),
		slot:   originSlot,
	}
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
			nextActive[sg.ID] = true
			nextActive[n.Type] = true
			st.callNodeTypes[fullID] = sg.Name
			childOut, err := st.flattenScope(fullID, sg.Nodes, sg.Links, st.buildSubgraphBoundary(fullID, n, sg, pinFn), sg.InputNodeID, sg.OutputNodeID, depth+1, nextActive)
			if err != nil {
				return nil, err
			}
			resolver.subOutputs[n.ID] = childOut
			continue
		}
		nodeObj := map[string]any{
			"class_type": n.Type,
			"inputs":     st.extractStandardNodeInputs(fullID, n, pinFn),
		}
		if title := strings.TrimSpace(n.Title); title != "" {
			st.titles[fullID] = title
			nodeObj["_meta"] = map[string]any{"title": title}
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
			boundary[slotIdx] = resolvedWire{
				hasLiteral: true,
				literal:    deepCloneAny(val),
				callParam:  paramKey,
			}
		}
	}
	return boundary
}

func (st *flattenState) decodeSubgraphCallWidgets(callNode lgNode, sg lgSubgraph) map[string]any {
	out := make(map[string]any, len(sg.Inputs))
	wvIdx := 0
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
					st.callTargets[wire.callParam] = append(st.callTargets[wire.callParam], inputTarget{
						NodeID:    fullID,
						InputName: pin.Name,
					})
				}
			}
		}
	}
	return inputs
}

func topoSortScopeNodes(nodes []lgNode, links []linkEdge) []lgNode {
	idxByID := make(map[string]int, len(nodes))
	deps := make(map[string][]string, len(nodes))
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
	state := make(map[string]int, len(nodes))
	out := make([]lgNode, 0, len(nodes))
	var visit func(id string)
	visit = func(id string) {
		if state[id] != 0 {
			return
		}
		state[id] = 1
		for _, dep := range deps[id] {
			visit(dep)
		}
		state[id] = 2
		out = append(out, nodes[idxByID[id]])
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
		n := lgNode{
			ID:    jsonIDString(m["id"]),
			Type:  jsonString(m["type"]),
			Title: jsonString(m["title"]),
			Mode:  int(jsonInt64(m["mode"])),
		}
		for _, pm := range asMapSlice(m["inputs"]) {
			pin := lgInputPin{
				Name:      jsonString(pm["name"]),
				Label:     jsonString(pm["label"]),
				PinType:   jsonString(pm["type"]),
				HasWidget: pm["widget"] != nil,
			}
			if pm["link"] != nil {
				lid := int(jsonInt64(pm["link"]))
				pin.LinkID = &lid
			}
			n.Inputs = append(n.Inputs, pin)
		}
		for _, pm := range asMapSlice(m["outputs"]) {
			n.Outputs = append(n.Outputs, lgOutputPin{
				Name:    jsonString(pm["name"]),
				Label:   jsonString(pm["label"]),
				PinType: jsonString(pm["type"]),
			})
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
				out = append(out, linkEdge{
					ID:         int(jsonInt64(typed[0])),
					OriginID:   jsonIDString(typed[1]),
					OriginSlot: int(jsonInt64(typed[2])),
					TargetID:   jsonIDString(typed[3]),
					TargetSlot: int(jsonInt64(typed[4])),
				})
			}
		case map[string]any:
			out = append(out, linkEdge{
				ID:         int(jsonInt64(typed["id"])),
				OriginID:   jsonIDString(typed["origin_id"]),
				OriginSlot: int(jsonInt64(typed["origin_slot"])),
				TargetID:   jsonIDString(typed["target_id"]),
				TargetSlot: int(jsonInt64(typed["target_slot"])),
			})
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
			ports = append(ports, sgPortDef{
				Name:    jsonString(pm["name"]),
				Label:   jsonString(pm["label"]),
				PinType: jsonString(pm["type"]),
			})
		}
		return ports
	}
	sg := lgSubgraph{
		ID:           jsonString(m["id"]),
		Name:         jsonString(m["name"]),
		InputNodeID:  strconv.Itoa(defaultSubgraphInputID),
		OutputNodeID: strconv.Itoa(defaultSubgraphOutputID),
		Nodes:        nodes,
		Links:        decodeLGLinks(m["links"]),
		Inputs:       decodePorts(m["inputs"]),
		Outputs:      decodePorts(m["outputs"]),
	}
	if inNode, ok := m["inputNode"].(map[string]any); ok && inNode["id"] != nil {
		sg.InputNodeID = jsonIDString(inNode["id"])
	}
	if outNode, ok := m["outputNode"].(map[string]any); ok && outNode["id"] != nil {
		sg.OutputNodeID = jsonIDString(outNode["id"])
	}
	return sg, nil
}

func decodePromptIDEExtras(extraRaw any) (map[string]promptBindingSpec, map[string]string) {
	bindings := map[string]promptBindingSpec{}
	stages := map[string]string{}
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
				bindings[key] = promptBindingSpec{
					Key:           key,
					NodeLocatorID: jsonIDString(bm["nodeLocatorId"]),
					InputName:     jsonString(bm["inputName"]),
				}
			}
		}
	}
	return bindings, stages
}
