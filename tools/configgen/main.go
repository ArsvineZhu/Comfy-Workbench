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
	segment  string
	field    string
	children []*treeNode
	childMap map[string]*treeNode
	leaf     *rawSetting
}

func newTreeNode(seg string) *treeNode {
	return &treeNode{
		segment:  seg,
		field:    upperFirst(seg),
		childMap: make(map[string]*treeNode),
	}
}

func main() {
	var (
		registryPath string
		outPath      string
		checkOnly    bool
	)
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
		return fmt.Errorf("decode registry %s: %w", registryPath, err)
	}
	if len(reg.Settings) == 0 {
		return fmt.Errorf("registry %s contains zero settings", registryPath)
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

	for i := range reg.Settings {
		for _, dep := range reg.Settings[i].DependsOn {
			if !seenKeys[dep] {
				return fmt.Errorf("setting %q dependsOn unknown key %q", reg.Settings[i].Key, dep)
			}
		}
	}

	src, err := renderGeneratedGo(reg.Settings, prefsRoot, tuningRoot)
	if err != nil {
		return err
	}

	if checkOnly {
		existing, readErr := os.ReadFile(outPath)
		if readErr != nil {
			return fmt.Errorf("read %s for --check: %w", outPath, readErr)
		}
		if !bytes.Equal(existing, src) {
			return fmt.Errorf("%s is out of sync with %s (run tools/configgen to regenerate)", outPath, registryPath)
		}
		return nil
	}

	if err := os.MkdirAll(filepath.Dir(outPath), 0o755); err != nil {
		return fmt.Errorf("mkdir %s: %w", filepath.Dir(outPath), err)
	}
	if err := os.WriteFile(outPath, src, 0o644); err != nil {
		return fmt.Errorf("write %s: %w", outPath, err)
	}
	return nil
}

func validateSetting(s *rawSetting, seen map[string]bool) error {
	if s.Key == "" {
		return fmt.Errorf("setting has empty key")
	}
	if seen[s.Key] {
		return fmt.Errorf("duplicate setting key %q", s.Key)
	}
	parts := strings.Split(s.Key, ".")
	if len(parts) < 2 {
		return fmt.Errorf("setting %q must have at least two dot-separated segments", s.Key)
	}
	for _, p := range parts {
		if p == "" {
			return fmt.Errorf("setting %q contains empty segment", s.Key)
		}
	}
	switch s.Carrier {
	case "preferences", "tuning":
	default:
		return fmt.Errorf("setting %q has invalid carrier %q", s.Key, s.Carrier)
	}
	switch s.Audience {
	case "owner", "token", "internal":
	default:
		return fmt.Errorf("setting %q has invalid audience %q", s.Key, s.Audience)
	}
	switch s.Effect {
	case "immediate", "nextOperation", "restart":
	default:
		return fmt.Errorf("setting %q has invalid effect %q", s.Key, s.Effect)
	}
	if strings.TrimSpace(s.Impact) == "" {
		return fmt.Errorf("setting %q has empty impact", s.Key)
	}
	if s.Pattern != "" {
		if _, err := regexp.Compile(s.Pattern); err != nil {
			return fmt.Errorf("setting %q has invalid regex pattern %q: %w", s.Key, s.Pattern, err)
		}
	}

	switch s.Kind {
	case "bool":
		if _, ok := s.Default.(bool); !ok {
			return fmt.Errorf("setting %q (bool) default must be bool, got %T", s.Key, s.Default)
		}
	case "int":
		v, ok := asInt64(s.Default)
		if !ok {
			return fmt.Errorf("setting %q (int) default must be integer, got %T", s.Key, s.Default)
		}
		if err := checkBounds(s, float64(v)); err != nil {
			return err
		}
	case "bytes":
		v, ok := asInt64(s.Default)
		if !ok {
			return fmt.Errorf("setting %q (bytes) default must be integer, got %T", s.Key, s.Default)
		}
		if err := checkBounds(s, float64(v)); err != nil {
			return err
		}
	case "float":
		v, ok := asFloat64(s.Default)
		if !ok {
			return fmt.Errorf("setting %q (float) default must be float, got %T", s.Key, s.Default)
		}
		if err := checkBounds(s, v); err != nil {
			return err
		}
	case "string", "path":
		str, ok := s.Default.(string)
		if !ok {
			return fmt.Errorf("setting %q (%s) default must be string, got %T", s.Key, s.Kind, s.Default)
		}
		if s.Pattern != "" {
			re := regexp.MustCompile(s.Pattern)
			if !re.MatchString(str) {
				return fmt.Errorf("setting %q default %q does not match pattern %q", s.Key, str, s.Pattern)
			}
		}
	case "enum":
		str, ok := s.Default.(string)
		if !ok {
			return fmt.Errorf("setting %q (enum) default must be string, got %T", s.Key, s.Default)
		}
		if len(s.Choices) == 0 {
			return fmt.Errorf("setting %q (enum) must declare non-empty choices", s.Key)
		}
		if !slices.Contains(s.Choices, str) {
			return fmt.Errorf("setting %q (enum) default %q is not in choices %v", s.Key, str, s.Choices)
		}
	case "duration":
		str, ok := s.Default.(string)
		if !ok {
			return fmt.Errorf("setting %q (duration) default must be duration string, got %T", s.Key, s.Default)
		}
		d, err := time.ParseDuration(str)
		if err != nil {
			return fmt.Errorf("setting %q (duration) invalid default %q: %w", s.Key, str, err)
		}
		if err := checkBounds(s, d.Seconds()); err != nil {
			return err
		}
	case "list":
		if _, ok := asStringSlice(s.Default); !ok {
			return fmt.Errorf("setting %q (list) default must be string array, got %T", s.Key, s.Default)
		}
	default:
		return fmt.Errorf("setting %q has unsupported kind %q", s.Key, s.Kind)
	}
	return nil
}

func checkBounds(s *rawSetting, val float64) error {
	if s.Min != nil && val < *s.Min {
		return fmt.Errorf("setting %q default %v < min %v", s.Key, val, *s.Min)
	}
	if s.Max != nil && val > *s.Max {
		return fmt.Errorf("setting %q default %v > max %v", s.Key, val, *s.Max)
	}
	return nil
}

func insertSetting(root *treeNode, s *rawSetting) error {
	parts := strings.Split(s.Key, ".")
	curr := root
	for i, seg := range parts {
		last := i == len(parts)-1
		child, exists := curr.childMap[seg]
		if !exists {
			child = newTreeNode(seg)
			curr.childMap[seg] = child
			curr.children = append(curr.children, child)
		}
		if last {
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
	b.WriteString("// Code generated by tools/configgen; DO NOT EDIT.\n\n")
	b.WriteString("package config\n\n")
	b.WriteString("import (\n")
	b.WriteString("\t\"time\"\n\n")
	b.WriteString("\t\"comfy-workbench/internal/contract\"\n")
	b.WriteString(")\n\n")

	emitStructTree(&b, "Preferences", prefsRoot)
	emitStructTree(&b, "Tuning", tuningRoot)

	// DefaultPreferences()
	b.WriteString("// DefaultPreferences returns a fresh Preferences snapshot populated with registry defaults.\n")
	b.WriteString("func DefaultPreferences() *Preferences {\n")
	b.WriteString("\treturn &")
	emitStructLiteral(&b, "Preferences", prefsRoot, 1)
	b.WriteString("\n}\n\n")

	// DefaultTuning()
	b.WriteString("// DefaultTuning returns a fresh Tuning snapshot populated with registry defaults.\n")
	b.WriteString("func DefaultTuning() *Tuning {\n")
	b.WriteString("\treturn &")
	emitStructLiteral(&b, "Tuning", tuningRoot, 1)
	b.WriteString("\n}\n\n")

	// RegistryDescriptors()
	b.WriteString("func floatPtr(v float64) *float64 {\n\treturn &v\n}\n\n")
	b.WriteString("// RegistryDescriptors returns a fresh slice of all compiled configuration descriptors.\n")
	b.WriteString("func RegistryDescriptors() []contract.ConfigDescriptor {\n")
	b.WriteString("\treturn []contract.ConfigDescriptor{\n")
	for _, s := range settings {
		emitDescriptorLiteral(&b, s)
	}
	b.WriteString("\t}\n}\n\n")

	// Typed struct snapshot appliers
	emitApplier(&b, "applyPreferenceValue", "Preferences", "p", prefsRoot)
	emitApplier(&b, "applyTuningValue", "Tuning", "t", tuningRoot)

	formatted, err := format.Source(b.Bytes())
	if err != nil {
		return nil, fmt.Errorf("gofmt generated code: %w\n---\n%s", err, b.String())
	}
	return formatted, nil
}

func emitStructTree(b *bytes.Buffer, typeName string, node *treeNode) {
	b.WriteString("type " + typeName + " struct {\n")
	for _, child := range node.children {
		if child.leaf != nil {
			fmt.Fprintf(b, "\t%s %s\n", child.field, goTypeForKind(child.leaf.Kind))
		} else {
			childType := typeName + child.field
			fmt.Fprintf(b, "\t%s %s\n", child.field, childType)
		}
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
			fmt.Fprintf(b, "%s\t%s: %s,\n", pad, child.field, goStructDefaultExpr(child.leaf))
		} else {
			fmt.Fprintf(b, "%s\t%s: ", pad, child.field)
			emitStructLiteral(b, typeName+child.field, child, indent+1)
			b.WriteString(",\n")
		}
	}
	b.WriteString(pad + "}")
}

func emitDescriptorLiteral(b *bytes.Buffer, s rawSetting) {
	b.WriteString("\t\t{\n")
	fmt.Fprintf(b, "\t\t\tKey: %s,\n", strconv.Quote(s.Key))
	fmt.Fprintf(b, "\t\t\tKind: %s,\n", kindConstName(s.Kind))
	fmt.Fprintf(b, "\t\t\tDefault: %s,\n", descriptorDefaultExpr(&s))
	if s.Min != nil {
		fmt.Fprintf(b, "\t\t\tMin: floatPtr(%s),\n", formatFloat(*s.Min))
	}
	if s.Max != nil {
		fmt.Fprintf(b, "\t\t\tMax: floatPtr(%s),\n", formatFloat(*s.Max))
	}
	if s.Step != nil {
		fmt.Fprintf(b, "\t\t\tStep: floatPtr(%s),\n", formatFloat(*s.Step))
	}
	if len(s.Choices) > 0 {
		fmt.Fprintf(b, "\t\t\tChoices: %s,\n", formatStringSlice(s.Choices))
	}
	if s.Pattern != "" {
		fmt.Fprintf(b, "\t\t\tPattern: %s,\n", strconv.Quote(s.Pattern))
	}
	fmt.Fprintf(b, "\t\t\tCarrier: %s,\n", carrierConstName(s.Carrier))
	fmt.Fprintf(b, "\t\t\tAudience: %s,\n", audienceConstName(s.Audience))
	fmt.Fprintf(b, "\t\t\tEffect: %s,\n", effectConstName(s.Effect))
	if s.Surface != "" {
		fmt.Fprintf(b, "\t\t\tSurface: %s,\n", strconv.Quote(s.Surface))
	}
	if len(s.DependsOn) > 0 {
		fmt.Fprintf(b, "\t\t\tDependsOn: %s,\n", formatStringSlice(s.DependsOn))
	}
	fmt.Fprintf(b, "\t\t\tImpact: %s,\n", strconv.Quote(s.Impact))
	b.WriteString("\t\t},\n")
}

type leafAssignment struct {
	key        string
	fieldChain string
	kind       string
}

func collectLeaves(node *treeNode, prefix string, out *[]leafAssignment) {
	for _, child := range node.children {
		chain := child.field
		if prefix != "" {
			chain = prefix + "." + child.field
		}
		if child.leaf != nil {
			*out = append(*out, leafAssignment{
				key:        child.leaf.Key,
				fieldChain: chain,
				kind:       child.leaf.Kind,
			})
		} else {
			collectLeaves(child, chain, out)
		}
	}
}

func emitApplier(b *bytes.Buffer, fnName, rootType, recv string, root *treeNode) {
	var leaves []leafAssignment
	collectLeaves(root, "", &leaves)

	fmt.Fprintf(b, "func %s(%s *%s, key string, val any) {\n", fnName, recv, rootType)
	b.WriteString("\tswitch key {\n")
	for _, leaf := range leaves {
		fmt.Fprintf(b, "\tcase %s:\n", strconv.Quote(leaf.key))
		switch leaf.kind {
		case "bool":
			fmt.Fprintf(b, "\t\t%s.%s = val.(bool)\n", recv, leaf.fieldChain)
		case "int":
			fmt.Fprintf(b, "\t\t%s.%s = val.(int)\n", recv, leaf.fieldChain)
		case "bytes":
			fmt.Fprintf(b, "\t\t%s.%s = val.(int64)\n", recv, leaf.fieldChain)
		case "float":
			fmt.Fprintf(b, "\t\t%s.%s = val.(float64)\n", recv, leaf.fieldChain)
		case "string", "enum", "path":
			fmt.Fprintf(b, "\t\t%s.%s = val.(string)\n", recv, leaf.fieldChain)
		case "duration":
			fmt.Fprintf(b, "\t\tvar d time.Duration\n")
			fmt.Fprintf(b, "\t\tswitch dv := val.(type) {\n")
			fmt.Fprintf(b, "\t\tcase time.Duration:\n\t\t\td = dv\n")
			fmt.Fprintf(b, "\t\tcase string:\n\t\t\td, _ = time.ParseDuration(dv)\n")
			fmt.Fprintf(b, "\t\t}\n")
			fmt.Fprintf(b, "\t\t%s.%s = d\n", recv, leaf.fieldChain)
		case "list":
			fmt.Fprintf(b, "\t\tsrc := val.([]string)\n")
			fmt.Fprintf(b, "\t\tdst := make([]string, len(src))\n")
			fmt.Fprintf(b, "\t\tcopy(dst, src)\n")
			fmt.Fprintf(b, "\t\t%s.%s = dst\n", recv, leaf.fieldChain)
		}
	}
	b.WriteString("\t}\n}\n\n")
}

func goTypeForKind(kind string) string {
	switch kind {
	case "bool":
		return "bool"
	case "int":
		return "int"
	case "bytes":
		return "int64"
	case "float":
		return "float64"
	case "string", "enum", "path":
		return "string"
	case "duration":
		return "time.Duration"
	case "list":
		return "[]string"
	default:
		panic("unsupported kind: " + kind)
	}
}

func goStructDefaultExpr(s *rawSetting) string {
	switch s.Kind {
	case "bool":
		if s.Default.(bool) {
			return "true"
		}
		return "false"
	case "int":
		v, _ := asInt64(s.Default)
		return strconv.FormatInt(v, 10)
	case "bytes":
		v, _ := asInt64(s.Default)
		return fmt.Sprintf("int64(%d)", v)
	case "float":
		v, _ := asFloat64(s.Default)
		return formatFloat(v)
	case "string", "enum", "path":
		return strconv.Quote(s.Default.(string))
	case "duration":
		d, _ := time.ParseDuration(s.Default.(string))
		return fmt.Sprintf("time.Duration(%d)", int64(d))
	case "list":
		items, _ := asStringSlice(s.Default)
		return formatStringSlice(items)
	default:
		panic("unsupported kind: " + s.Kind)
	}
}

func descriptorDefaultExpr(s *rawSetting) string {
	switch s.Kind {
	case "bool":
		if s.Default.(bool) {
			return "true"
		}
		return "false"
	case "int":
		v, _ := asInt64(s.Default)
		return strconv.FormatInt(v, 10)
	case "bytes":
		v, _ := asInt64(s.Default)
		return fmt.Sprintf("int64(%d)", v)
	case "float":
		v, _ := asFloat64(s.Default)
		return formatFloat(v)
	case "string", "enum", "path", "duration":
		return strconv.Quote(s.Default.(string))
	case "list":
		items, _ := asStringSlice(s.Default)
		return formatStringSlice(items)
	default:
		panic("unsupported kind: " + s.Kind)
	}
}

func kindConstName(kind string) string {
	switch kind {
	case "bool":
		return "contract.KindBool"
	case "int":
		return "contract.KindInt"
	case "float":
		return "contract.KindFloat"
	case "string":
		return "contract.KindString"
	case "enum":
		return "contract.KindEnum"
	case "path":
		return "contract.KindPath"
	case "duration":
		return "contract.KindDuration"
	case "bytes":
		return "contract.KindBytes"
	case "list":
		return "contract.KindList"
	default:
		panic("unknown kind: " + kind)
	}
}

func carrierConstName(carrier string) string {
	switch carrier {
	case "preferences":
		return "contract.CarrierPreferences"
	case "tuning":
		return "contract.CarrierTuning"
	default:
		panic("unknown carrier: " + carrier)
	}
}

func audienceConstName(aud string) string {
	switch aud {
	case "owner":
		return "contract.AudienceOwner"
	case "token":
		return "contract.AudienceToken"
	case "internal":
		return "contract.AudienceInternal"
	default:
		panic("unknown audience: " + aud)
	}
}

func effectConstName(eff string) string {
	switch eff {
	case "immediate":
		return "contract.EffectImmediate"
	case "nextOperation":
		return "contract.EffectNextOperation"
	case "restart":
		return "contract.EffectRestart"
	default:
		panic("unknown effect: " + eff)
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
	if len(items) == 0 {
		return "[]string{}"
	}
	quoted := make([]string, len(items))
	for i, it := range items {
		quoted[i] = strconv.Quote(it)
	}
	return "[]string{" + strings.Join(quoted, ", ") + "}"
}

func upperFirst(s string) string {
	if s == "" {
		return ""
	}
	return strings.ToUpper(s[:1]) + s[1:]
}

func asInt64(v any) (int64, bool) {
	switch n := v.(type) {
	case int64:
		return n, true
	case int:
		return int64(n), true
	default:
		return 0, false
	}
}

func asFloat64(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		return n, true
	case int64:
		return float64(n), true
	case int:
		return float64(n), true
	default:
		return 0, false
	}
}

func asStringSlice(v any) ([]string, bool) {
	switch xs := v.(type) {
	case []string:
		return xs, true
	case []any:
		out := make([]string, len(xs))
		for i, elem := range xs {
			s, ok := elem.(string)
			if !ok {
				return nil, false
			}
			out[i] = s
		}
		return out, true
	default:
		return nil, false
	}
}
