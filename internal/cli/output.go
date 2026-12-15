package cli

import (
	"bytes"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"encoding/json"
	"fmt"
	"io"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"text/tabwriter"
	"text/template"

	"github.com/itchyny/gojq"
)

const listJSONFieldsSentinel = "__LIST_FIELDS__"

type OutputOpts struct {
	JSONFields, JQ, Template string
	IsTTY                    bool
}

func SchemaFieldNames(rt reflect.Type) []string {
	for rt != nil && (rt.Kind() == reflect.Pointer || rt.Kind() == reflect.Slice || rt.Kind() == reflect.Array) {
		rt = rt.Elem()
	}
	if rt == nil || rt.Kind() != reflect.Struct {
		return nil
	}
	var names []string
	for i := range rt.NumField() {
		f := rt.Field(i)
		if tag := f.Tag.Get("json"); !f.IsExported() || tag == "-" {
			continue
		} else if head, _, _ := strings.Cut(tag, ","); head != "" {
			names = append(names, head)
		} else {
			names = append(names, f.Name)
		}
	}
	return names
}

func PrintAvailableFields(w io.Writer, fields []string) error {
	sorted := slices.Clone(fields)
	slices.Sort(sorted)
	_, _ = fmt.Fprintln(w, "Specify one or more comma-separated fields for `--json`:")
	for _, f := range sorted {
		_, _ = fmt.Fprintf(w, "  %s\n", f)
	}
	return nil
}

func FormatOutput(w io.Writer, raw json.RawMessage, outType reflect.Type, opts OutputOpts) error {
	orderedFields := SchemaFieldNames(outType)
	if opts.JSONFields == listJSONFieldsSentinel {
		if len(orderedFields) == 0 {
			var probe any
			_ = json.Unmarshal(raw, &probe)
			orderedFields = extractDynamicKeys(probe)
		}
		return PrintAvailableFields(w, orderedFields)
	}
	var val any
	if err := json.Unmarshal(raw, &val); err != nil {
		return err
	}
	if opts.JSONFields != "" {
		var err error
		if val, err = projectJSONFields(val, opts.JSONFields, orderedFields); err != nil {
			return err
		}
	}
	if opts.JQ != "" {
		return runJQ(w, val, opts.JQ)
	}
	if opts.Template != "" {
		tmpl, err := template.New("cli").Parse(opts.Template)
		if err != nil {
			return diag.Wrap(err, contract.ErrValidation, "invalid --template syntax", nil)
		}
		var buf bytes.Buffer
		if err := tmpl.Execute(&buf, val); err != nil {
			return diag.Wrap(err, contract.ErrValidation, "template execution failed", nil)
		}
		out := buf.String()
		if !strings.HasSuffix(out, "\n") {
			out += "\n"
		}
		_, err = io.WriteString(w, out)
		return err
	}
	if opts.JSONFields != "" {
		enc, err := json.MarshalIndent(val, "", "  ")
		if err != nil {
			return err
		}
		_, err = fmt.Fprintln(w, string(enc))
		return err
	}
	return renderTabular(w, val, orderedFields, opts.IsTTY)
}

func extractDynamicKeys(v any) []string {
	switch x := v.(type) {
	case map[string]any:
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		return keys
	case []any:
		if len(x) > 0 {
			return extractDynamicKeys(x[0])
		}
	}
	return nil
}

func projectJSONFields(val any, spec string, known []string) (any, error) {
	trimmed := strings.TrimSpace(spec)
	if trimmed == "*" || strings.EqualFold(trimmed, "all") {
		return val, nil
	}
	var wanted []string
	for _, p := range strings.Split(trimmed, ",") {
		if f := strings.TrimSpace(p); f != "" {
			if len(known) > 0 && !slices.Contains(known, f) {
				return nil, diag.NewFault(contract.ErrValidation, fmt.Sprintf("unknown json field %q", f), map[string]any{"field": f, "available": known})
			}
			wanted = append(wanted, f)
		}
	}
	if len(wanted) == 0 {
		return val, nil
	}
	projectMap := func(m map[string]any) map[string]any {
		out := make(map[string]any, len(wanted))
		for _, f := range wanted {
			out[f] = m[f]
		}
		return out
	}
	switch typed := val.(type) {
	case map[string]any:
		return projectMap(typed), nil
	case []any:
		out := make([]any, len(typed))
		for i, elem := range typed {
			if m, ok := elem.(map[string]any); ok {
				out[i] = projectMap(m)
			} else {
				out[i] = elem
			}
		}
		return out, nil
	default:
		return val, nil
	}
}

func runJQ(w io.Writer, val any, expr string) error {
	query, err := gojq.Parse(expr)
	if err != nil {
		return diag.Wrap(err, contract.ErrValidation, "invalid --jq expression", nil)
	}
	for iter := query.Run(val); ; {
		item, ok := iter.Next()
		if !ok {
			return nil
		}
		if err, isErr := item.(error); isErr {
			return diag.Wrap(err, contract.ErrValidation, "jq evaluation failed", nil)
		}
		if s, ok := item.(string); ok {
			_, _ = fmt.Fprintln(w, s)
			continue
		}
		b, err := json.Marshal(item)
		if err != nil {
			return err
		}
		_, _ = fmt.Fprintln(w, string(b))
	}
}

func formatCell(v any) string {
	if v == nil {
		return "-"
	}
	switch x := v.(type) {
	case string:
		return strings.NewReplacer("\t", " ", "\n", " ").Replace(x)
	case float64:
		if float64(int64(x)) == x {
			return strconv.FormatInt(int64(x), 10)
		}
		return fmt.Sprintf("%v", x)
	case bool:
		return strconv.FormatBool(x)
	default:
		if b, err := json.Marshal(x); err == nil {
			return string(b)
		}
		return fmt.Sprint(x)
	}
}

func orderedKeysForObject(m map[string]any, schemaOrder []string) []string {
	var cols []string
	for _, k := range schemaOrder {
		if _, ok := m[k]; ok {
			cols = append(cols, k)
		}
	}
	if len(cols) > 0 {
		return cols
	}
	for k := range m {
		cols = append(cols, k)
	}
	slices.Sort(cols)
	return cols
}

func renderTabular(w io.Writer, val any, schemaOrder []string, isTTY bool) error {
	dst := w
	flush := func() error { return nil }
	if isTTY {
		tw := tabwriter.NewWriter(w, 0, 4, 2, ' ', 0)
		dst = tw
		flush = tw.Flush
	}
	switch typed := val.(type) {
	case []any:
		if len(typed) == 0 {
			return nil
		}
		firstObj, isObjList := typed[0].(map[string]any)
		if !isObjList {
			for _, item := range typed {
				_, _ = fmt.Fprintln(w, formatCell(item))
			}
			return nil
		}
		cols := schemaOrder
		if len(cols) == 0 {
			cols = orderedKeysForObject(firstObj, nil)
		}
		if isTTY {
			hdrs := make([]string, len(cols))
			for i, c := range cols {
				hdrs[i] = strings.ToUpper(c)
			}
			_, _ = fmt.Fprintln(dst, strings.Join(hdrs, "\t"))
		}
		for _, elem := range typed {
			m, _ := elem.(map[string]any)
			cells := make([]string, len(cols))
			for i, c := range cols {
				cells[i] = formatCell(m[c])
			}
			_, _ = fmt.Fprintln(dst, strings.Join(cells, "\t"))
		}
		return flush()
	case map[string]any:
		if len(typed) == 1 {
			for _, v := range typed {
				if arr, ok := v.([]any); ok {
					return renderTabular(w, arr, nil, isTTY)
				}
			}
		}
		for _, k := range orderedKeysForObject(typed, schemaOrder) {
			_, _ = fmt.Fprintf(dst, "%s\t%s\n", k, formatCell(typed[k]))
		}
		return flush()
	default:
		_, err := fmt.Fprintln(w, formatCell(val))
		return err
	}
}
