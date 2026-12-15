package main

import (
	"bytes"
	"flag"
	"fmt"
	"go/format"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	toml "github.com/pelletier/go-toml/v2"
)

type registryFile struct {
	Settings []rawSetting `toml:"setting"`
}

type rawSetting struct {
	Key       string   `toml:"key"`
	Kind      string   `toml:"kind"`
	Default   any      `toml:"default"`
	Min       *float64 `toml:"min"`
	Max       *float64 `toml:"max"`
	Step      *float64 `toml:"step"`
	Choices   []string `toml:"choices"`
	Pattern   string   `toml:"pattern"`
	Carrier   string   `toml:"carrier"`
	Audience  string   `toml:"audience"`
	Effect    string   `toml:"effect"`
	Surface   string   `toml:"surface"`
	DependsOn []string `toml:"dependsOn"`
	Impact    string   `toml:"impact"`
}

type treeNode struct {
	field    string
	children []*treeNode
	childMap map[string]*treeNode
	leaf     *rawSetting
}

func newTreeNode(seg string) *treeNode {
	if seg != "" {
		seg = strings.ToUpper(seg[:1]) + seg[1:]
	}
	return &treeNode{field: seg, childMap: map[string]*treeNode{}}
}

var (
	goTypes        = map[string]string{"bool": "bool", "int": "int", "bytes": "int64", "float": "float64", "string": "string", "enum": "string", "path": "string", "duration": "time.Duration", "list": "[]string"}
	kindConsts     = map[string]string{"bool": "contract.KindBool", "int": "contract.KindInt", "float": "contract.KindFloat", "string": "contract.KindString", "enum": "contract.KindEnum", "path": "contract.KindPath", "duration": "contract.KindDuration", "bytes": "contract.KindBytes", "list": "contract.KindList"}
	carrierConsts  = map[string]string{"preferences": "contract.CarrierPreferences", "tuning": "contract.CarrierTuning"}
	audienceConsts = map[string]string{"owner": "contract.AudienceOwner", "token": "contract.AudienceToken", "internal": "contract.AudienceInternal"}
	effectConsts   = map[string]string{"immediate": "contract.EffectImmediate", "nextOperation": "contract.EffectNextOperation", "restart": "contract.EffectRestart"}
)

func main() {
	var registryPath, outPath string
	var checkOnly bool
	flag.StringVar(&registryPath, "registry", "config/registry.toml", "path to config/registry.toml")
	flag.StringVar(&outPath, "out", "internal/config/generated.go", "output Go source path")
	flag.BoolVar(&checkOnly, "check", false, "verify output matches generated code byte-for-byte")
	flag.Parse()
	if err := run(registryPath, outPath, checkOnly); err != nil {
		fmt.Fprintf(os.Stderr, "configgen: %v\n", err)
		os.Exit(1)
	}
}

func run(registryPath, outPath string, checkOnly bool) error {
	rawBytes, err := os.ReadFile(registryPath)
	if err != nil {
		return fmt.Errorf("read registry %s: %w", registryPath, err)
	}
	var reg registryFile
	dec := toml.NewDecoder(bytes.NewReader(rawBytes))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&reg); err != nil {
		return fmt.Errorf("invalid registry %s: %w", registryPath, err)
	}
	if len(reg.Settings) == 0 {
		return fmt.Errorf("empty registry %s", registryPath)
	}
	seenKeys := make(map[string]bool, len(reg.Settings))
	prefsRoot := newTreeNode("")
	tuningRoot := newTreeNode("")
	for i := range reg.Settings {
		s := &reg.Settings[i]
		if err := validateSetting(s, seenKeys); err != nil {
			return err
		}
		seenKeys[s.Key] = true
		root := prefsRoot
		if s.Carrier == "tuning" {
			root = tuningRoot
		}
		if err := insertSetting(root, s); err != nil {
			return err
		}
	}
	for _, s := range reg.Settings {
		for _, dep := range s.DependsOn {
			if !seenKeys[dep] {
				return fmt.Errorf("setting %q dependsOn unknown key %q", s.Key, dep)
			}
		}
	}
	src, err := renderGeneratedGo(reg.Settings, prefsRoot, tuningRoot)
	if err != nil {
		return err
	}
	if checkOnly {
		if existing, readErr := os.ReadFile(outPath); readErr != nil || !bytes.Equal(existing, src) {
			return fmt.Errorf("%s is out of sync with %s", outPath, registryPath)
		}
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(outPath), 0o755); err != nil {
		return err
	}
	return os.WriteFile(outPath, src, 0o644)
}

func validateSetting(s *rawSetting, seen map[string]bool) error {
	parts := strings.Split(s.Key, ".")
	if s.Key == "" || seen[s.Key] || len(parts) < 2 || slices.Contains(parts, "") || carrierConsts[s.Carrier] == "" || audienceConsts[s.Audience] == "" || effectConsts[s.Effect] == "" || strings.TrimSpace(s.Impact) == "" {
		return fmt.Errorf("invalid setting metadata for %q", s.Key)
	}
	var re *regexp.Regexp
	if s.Pattern != "" {
		var err error
		if re, err = regexp.Compile(s.Pattern); err != nil {
			return fmt.Errorf("setting %q invalid pattern: %w", s.Key, err)
		}
	}
	inBounds := func(val float64) bool { return (s.Min == nil || val >= *s.Min) && (s.Max == nil || val <= *s.Max) }
	ok := false
	switch s.Kind {
	case "bool":
		_, ok = s.Default.(bool)
	case "int", "bytes":
		v, isInt := asInt64(s.Default)
		ok = isInt && inBounds(float64(v))
	case "float":
		v, isF := asFloat64(s.Default)
		ok = isF && inBounds(v)
	case "string", "path":
		str, isS := s.Default.(string)
		ok = isS && (re == nil || re.MatchString(str))
	case "enum":
		str, isS := s.Default.(string)
		ok = isS && len(s.Choices) > 0 && slices.Contains(s.Choices, str)
	case "duration":
		if str, isS := s.Default.(string); isS {
			if d, err := time.ParseDuration(str); err == nil {
				ok = inBounds(d.Seconds())
			}
		}
	case "list":
		items, isList := asStringSlice(s.Default)
		ok = isList
		if ok && len(s.Choices) > 0 {
			for _, item := range items {
				if !slices.Contains(s.Choices, item) {
					ok = false
					break
				}
			}
		}
	}
	if !ok {
		return fmt.Errorf("setting %q (%s) has invalid default %v", s.Key, s.Kind, s.Default)
	}
	return nil
}

func insertSetting(root *treeNode, s *rawSetting) error {
	parts := strings.Split(s.Key, ".")
	curr := root
	for i, seg := range parts {
		child, exists := curr.childMap[seg]
		if !exists {
			child = newTreeNode(seg)
			curr.childMap[seg], curr.children = child, append(curr.children, child)
		}
		if i == len(parts)-1 {
			if len(child.children) > 0 || child.leaf != nil {
				return fmt.Errorf("key path conflict at %q", s.Key)
			}
			child.leaf = s
		} else if child.leaf != nil {
			return fmt.Errorf("key %q collides with leaf setting %q", s.Key, child.leaf.Key)
		}
		curr = child
	}
	return nil
}

func renderGeneratedGo(settings []rawSetting, prefsRoot, tuningRoot *treeNode) ([]byte, error) {
	var b bytes.Buffer
	b.WriteString("// Code generated by tools/configgen; DO NOT EDIT.\n\npackage config\n\nimport (\n\t\"time\"\n\n\t\"comfy-workbench/internal/contract\"\n)\n\n")
	emitStructTree(&b, "Preferences", prefsRoot)
	emitStructTree(&b, "Tuning", tuningRoot)
	b.WriteString("// DefaultPreferences returns a fresh Preferences snapshot populated with registry defaults.\nfunc DefaultPreferences() *Preferences {\n\treturn &")
	emitStructLiteral(&b, "Preferences", prefsRoot, 1)
	b.WriteString("\n}\n\n// DefaultTuning returns a fresh Tuning snapshot populated with registry defaults.\nfunc DefaultTuning() *Tuning {\n\treturn &")
	emitStructLiteral(&b, "Tuning", tuningRoot, 1)
	b.WriteString("\n}\n\nfunc floatPtr(v float64) *float64 {\n\treturn &v\n}\n\n// RegistryDescriptors returns a fresh slice of all compiled configuration descriptors.\nfunc RegistryDescriptors() []contract.ConfigDescriptor {\n\treturn []contract.ConfigDescriptor{\n")
	for _, s := range settings {
		emitDescriptorLiteral(&b, s)
	}
	b.WriteString("\t}\n}\n\n")
	emitApplier(&b, "applyPreferenceValue", "Preferences", "p", prefsRoot)
	emitApplier(&b, "applyTuningValue", "Tuning", "t", tuningRoot)
	return format.Source(b.Bytes())
}

func emitStructTree(b *bytes.Buffer, typeName string, node *treeNode) {
	b.WriteString("type " + typeName + " struct {\n")
	for _, child := range node.children {
		t := typeName + child.field
		if child.leaf != nil {
			t = goTypes[child.leaf.Kind]
		}
		fmt.Fprintf(b, "\t%s %s\n", child.field, t)
	}
	b.WriteString("}\n\n")
	for _, child := range node.children {
		if child.leaf == nil {
			emitStructTree(b, typeName+child.field, child)
		}
	}
}

func emitStructLiteral(b *bytes.Buffer, typeName string, node *treeNode, indent int) {
	pad := strings.Repeat("\t", indent)
	b.WriteString(typeName + "{\n")
	for _, child := range node.children {
		if child.leaf != nil {
			fmt.Fprintf(b, "%s\t%s: %s,\n", pad, child.field, defaultExpr(child.leaf, true))
		} else {
			fmt.Fprintf(b, "%s\t%s: ", pad, child.field)
			emitStructLiteral(b, typeName+child.field, child, indent+1)
			b.WriteString(",\n")
		}
	}
	b.WriteString(pad + "}")
}

func emitDescriptorLiteral(b *bytes.Buffer, s rawSetting) {
	optF := func(p *float64, name string) {
		if p != nil {
			fmt.Fprintf(b, "\t\t\t%s: floatPtr(%s),\n", name, formatFloat(*p))
		}
	}
	fmt.Fprintf(b, "\t\t{\n\t\t\tKey: %s,\n\t\t\tKind: %s,\n\t\t\tDefault: %s,\n", strconv.Quote(s.Key), kindConsts[s.Kind], defaultExpr(&s, false))
	optF(s.Min, "Min")
	optF(s.Max, "Max")
	optF(s.Step, "Step")
	if len(s.Choices) > 0 {
		fmt.Fprintf(b, "\t\t\tChoices: %s,\n", formatStringSlice(s.Choices))
	}
	if s.Pattern != "" {
		fmt.Fprintf(b, "\t\t\tPattern: %s,\n", strconv.Quote(s.Pattern))
	}
	fmt.Fprintf(b, "\t\t\tCarrier: %s,\n\t\t\tAudience: %s,\n\t\t\tEffect: %s,\n", carrierConsts[s.Carrier], audienceConsts[s.Audience], effectConsts[s.Effect])
	if s.Surface != "" {
		fmt.Fprintf(b, "\t\t\tSurface: %s,\n", strconv.Quote(s.Surface))
	}
	if len(s.DependsOn) > 0 {
		fmt.Fprintf(b, "\t\t\tDependsOn: %s,\n", formatStringSlice(s.DependsOn))
	}
	fmt.Fprintf(b, "\t\t\tImpact: %s,\n\t\t},\n", strconv.Quote(s.Impact))
}

func emitApplier(b *bytes.Buffer, fnName, rootType, recv string, root *treeNode) {
	fmt.Fprintf(b, "func %s(%s *%s, key string, val any) {\n\tswitch key {\n", fnName, recv, rootType)
	var walk func(n *treeNode, pfx string)
	walk = func(n *treeNode, pfx string) {
		for _, child := range n.children {
			chain := child.field
			if pfx != "" {
				chain = pfx + "." + child.field
			}
			if child.leaf == nil {
				walk(child, chain)
			} else if fmt.Fprintf(b, "\tcase %s:\n", strconv.Quote(child.leaf.Key)); child.leaf.Kind == "duration" {
				fmt.Fprintf(b, "\t\tvar d time.Duration\n\t\tswitch dv := val.(type) {\n\t\tcase time.Duration:\n\t\t\td = dv\n\t\tcase string:\n\t\t\td, _ = time.ParseDuration(dv)\n\t\t}\n\t\t%s.%s = d\n", recv, chain)
			} else if child.leaf.Kind == "list" {
				fmt.Fprintf(b, "\t\tsrc := val.([]string)\n\t\tdst := make([]string, len(src))\n\t\tcopy(dst, src)\n\t\t%s.%s = dst\n", recv, chain)
			} else {
				fmt.Fprintf(b, "\t\t%s.%s = val.(%s)\n", recv, chain, goTypes[child.leaf.Kind])
			}
		}
	}
	walk(root, "")
	b.WriteString("\t}\n}\n\n")
}

func defaultExpr(s *rawSetting, typedDuration bool) string {
	switch s.Kind {
	case "bool":
		return strconv.FormatBool(s.Default.(bool))
	case "int":
		v, _ := asInt64(s.Default)
		return strconv.FormatInt(v, 10)
	case "bytes":
		v, _ := asInt64(s.Default)
		return fmt.Sprintf("int64(%d)", v)
	case "float":
		v, _ := asFloat64(s.Default)
		return formatFloat(v)
	case "duration":
		if typedDuration {
			d, _ := time.ParseDuration(s.Default.(string))
			return fmt.Sprintf("time.Duration(%d)", int64(d))
		}
		return strconv.Quote(s.Default.(string))
	case "list":
		items, _ := asStringSlice(s.Default)
		return formatStringSlice(items)
	default:
		return strconv.Quote(s.Default.(string))
	}
}

func formatFloat(v float64) string {
	s := strconv.FormatFloat(v, 'f', -1, 64)
	if !strings.ContainsAny(s, ".eE") {
		s += ".0"
	}
	return s
}

func formatStringSlice(items []string) string {
	quoted := make([]string, len(items))
	for i, it := range items {
		quoted[i] = strconv.Quote(it)
	}
	return "[]string{" + strings.Join(quoted, ", ") + "}"
}

func asInt64(v any) (int64, bool) {
	if n, ok := v.(int64); ok {
		return n, true
	}
	n, ok := v.(int)
	return int64(n), ok
}

func asFloat64(v any) (float64, bool) {
	if f, ok := v.(float64); ok {
		return f, true
	}
	n, ok := asInt64(v)
	return float64(n), ok
}

func asStringSlice(v any) ([]string, bool) {
	if xs, ok := v.([]string); ok {
		return xs, true
	}
	raw, ok := v.([]any)
	if !ok {
		return nil, false
	}
	out := make([]string, len(raw))
	for i, elem := range raw {
		if out[i], ok = elem.(string); !ok {
			return nil, false
		}
	}
	return out, true
}
