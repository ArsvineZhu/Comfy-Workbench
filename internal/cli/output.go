package cli

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"reflect"
	"sort"
	"strings"
	"text/tabwriter"
	"text/template"

	"github.com/itchyny/gojq"

	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
)

const listJSONFieldsSentinel = "__LIST_FIELDS__"

type OutputOpts struct {
	JSONFields string
	JQ         string
	Template   string
	IsTTY      bool
}

func SchemaFieldNames(rt reflect.Type) []string {
	for rt != nil && (rt.Kind() == reflect.Pointer || rt.Kind() == reflect.Slice || rt.Kind() == reflect.Array) {
		rt = rt.Elem()
	}
	if rt == nil || rt.Kind() != reflect.Struct {
		return nil
	}
	var names []string
	for i := 0; i < rt.NumField(); i++ {
		f := rt.Field(i)
		if !f.IsExported() {
			continue
		}
		tag := f.Tag.Get("json")
		if tag == "-" {
			continue
		}
		name := f.Name
		if tag != "" {
			parts := strings.Split(tag, ",")
			if parts[0] != "" {
				name = parts[0]
			}
		}
		names = append(names, name)
	}
	return names
}

func PrintAvailableFields(w io.Writer, fields []string) error {
	sorted := append([]string(nil), fields...)
	sort.Strings(sorted)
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
		projected, err := projectJSONFields(val, opts.JSONFields, orderedFields)
		if err != nil {
			return err
		}
		val = projected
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
		_, _ = io.WriteString(w, out)
		if !strings.HasSuffix(out, "\n") {
			_, _ = io.WriteString(w, "\n")
		}
		return nil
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
		sort.Strings(keys)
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
	parts := strings.Split(trimmed, ",")
	var wanted []string
	knownSet := map[string]bool{}
	for _, k := range known {
		knownSet[k] = true
	}
	for _, p := range parts {
		f := strings.TrimSpace(p)
		if f == "" {
			continue
		}
		if len(knownSet) > 0 && !knownSet[f] {
			return nil, diag.NewFault(contract.ErrValidation, fmt.Sprintf("unknown json field %q", f), map[string]any{"field": f, "available": known})
		}
		wanted = append(wanted, f)
	}
	if len(wanted) == 0 {
		return val, nil
	}

	projectMap := func(m map[string]any) map[string]any {
		out := make(map[string]any, len(wanted))
		for _, f := range wanted {
			if v, exists := m[f]; exists {
				out[f] = v
			} else {
				out[f] = nil
			}
		}
		return out
	}

	switch typed := val.(type) {
	case map[string]any:
		return projectMap(typed), nil
	case []any:
		out := make([]any, 0, len(typed))
		for _, elem := range typed {
			if m, ok := elem.(map[string]any); ok {
				out = append(out, projectMap(m))
			} else {
				out = append(out, elem)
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
	iter := query.Run(val)
	for {
		item, ok := iter.Next()
		if !ok {
			break
		}
		if err, isErr := item.(error); isErr {
			return diag.Wrap(err, contract.ErrValidation, "jq evaluation failed", nil)
		}
		switch s := item.(type) {
		case string:
			_, _ = fmt.Fprintln(w, s)
		default:
			b, err := json.Marshal(item)
			if err != nil {
				return err
			}
			_, _ = fmt.Fprintln(w, string(b))
		}
	}
	return nil
}

func formatCell(v any) string {
	if v == nil {
		return "-"
	}
	switch x := v.(type) {
	case string:
		return strings.ReplaceAll(strings.ReplaceAll(x, "\t", " "), "\n", " ")
	case float64:
		if float64(int64(x)) == x {
			return fmt.Sprintf("%d", int64(x))
		}
		return fmt.Sprintf("%v", x)
	case bool:
		if x {
			return "true"
		}
		return "false"
	default:
		b, err := json.Marshal(x)
		if err != nil {
			return fmt.Sprint(x)
		}
		return string(b)
	}
}

func orderedKeysForObject(m map[string]any, schemaOrder []string) []string {
	if len(schemaOrder) > 0 {
		var cols []string
		for _, k := range schemaOrder {
			if _, ok := m[k]; ok {
				cols = append(cols, k)
			}
		}
		if len(cols) > 0 {
			return cols
		}
	}
	cols := make([]string, 0, len(m))
	for k := range m {
		cols = append(cols, k)
	}
	sort.Strings(cols)
	return cols
}

func renderTabular(w io.Writer, val any, schemaOrder []string, isTTY bool) error {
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
			tw := tabwriter.NewWriter(w, 0, 4, 2, ' ', 0)
			hdrs := make([]string, len(cols))
			for i, c := range cols {
				hdrs[i] = strings.ToUpper(c)
			}
			_, _ = fmt.Fprintln(tw, strings.Join(hdrs, "\t"))
			for _, elem := range typed {
				m, _ := elem.(map[string]any)
				cells := make([]string, len(cols))
				for i, c := range cols {
					cells[i] = formatCell(m[c])
				}
				_, _ = fmt.Fprintln(tw, strings.Join(cells, "\t"))
			}
			return tw.Flush()
		}
		for _, elem := range typed {
			m, _ := elem.(map[string]any)
			cells := make([]string, len(cols))
			for i, c := range cols {
				cells[i] = formatCell(m[c])
			}
			_, _ = fmt.Fprintln(w, strings.Join(cells, "\t"))
		}
		return nil

	case map[string]any:
		// If single wrapper field holds a string slice (like SystemFontsOutput{Fonts: [...]}), print lines cleanly.
		if len(typed) == 1 {
			for _, v := range typed {
				if arr, ok := v.([]any); ok {
					return renderTabular(w, arr, nil, isTTY)
				}
			}
		}
		cols := orderedKeysForObject(typed, schemaOrder)
		if isTTY {
			tw := tabwriter.NewWriter(w, 0, 4, 2, ' ', 0)
			for _, k := range cols {
				_, _ = fmt.Fprintf(tw, "%s\t%s\n", k, formatCell(typed[k]))
			}
			return tw.Flush()
		}
		for _, k := range cols {
			_, _ = fmt.Fprintf(w, "%s\t%s\n", k, formatCell(typed[k]))
		}
		return nil

	default:
		_, err := fmt.Fprintln(w, formatCell(val))
		return err
	}
}
