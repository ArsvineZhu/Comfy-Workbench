package workflows

import (
	"bytes"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

type parsedWorkflow struct {
	Name            string
	WorkflowID      string
	sourcePath      string
	HasModes        bool
	SubgraphCount   int
	PromptGraph     map[string]map[string]any
	NodeTitles      map[string]string
	OutputStages    map[string]string
	Bindings        map[string]promptBindingSpec
	CallTargets     map[string][]inputTarget
	CallDefaults    map[string]any
	CallTypes       map[string]string
	CallLabels      map[string]string
	CallNodeTypes   map[string]string
	baseControls    []resolvedControlMeta
	baseControlIdx  map[string]resolvedControlMeta
	baseModeInputs  []string
	baseOutputNodes []string
}

type resolvedControlMeta struct {
	field   contract.ControlField
	targets []inputTarget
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
	byName := make(map[string]*parsedWorkflow)
	names := []string{}
	nextCache := make(map[string]cachedWorkflowFile, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(strings.ToLower(entry.Name()), ".json") {
			continue
		}
		fullPath := filepath.Join(dir, entry.Name())
		if !contract.IsWithinRoot(dir, fullPath) {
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
		byName[wfName] = parsed
		byName[entry.Name()] = parsed
		names = append(names, wfName)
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
	wf.baseControls = metas
	wf.baseControlIdx = indexControlMetas(metas)
	wf.baseModeInputs = modeInputs
	wf.baseOutputNodes = outputNodes
	return wf, nil
}

func parseAPIPromptWorkflow(name string, root map[string]any, specs *compiledSpecs) (*parsedWorkflow, error) {
	graph := make(map[string]map[string]any, len(root))
	titles := make(map[string]string, len(root))
	hasModes := false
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
				titles[nodeID] = t
				nodeCopy["_meta"] = map[string]any{"title": t}
			}
		}
		graph[nodeID] = nodeCopy
	}
	if len(graph) == 0 {
		return nil, diag.NewFault(contract.ErrValidation, "workflow json contains no executable nodes", map[string]any{"workflow": name})
	}
	return &parsedWorkflow{
		Name:          name,
		HasModes:      hasModes,
		PromptGraph:   graph,
		NodeTitles:    titles,
		Bindings:      map[string]promptBindingSpec{},
		OutputStages:  map[string]string{},
		CallTargets:   map[string][]inputTarget{},
		CallDefaults:  map[string]any{},
		CallTypes:     map[string]string{},
		CallLabels:    map[string]string{},
		CallNodeTypes: map[string]string{},
	}, nil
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
