package diag

import (
	"fmt"
	"reflect"
	"regexp"
)

const redactedPlaceholder = "[REDACTED]"

var secretPatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)bearer\s+\S+`),
	regexp.MustCompile(`cw_ag_[A-Za-z0-9_-]+`),
	regexp.MustCompile(`sk-[A-Za-z0-9_-]{12,}`),
	regexp.MustCompile(`hf_[A-Za-z0-9]{12,}`),
	regexp.MustCompile(`ghp_[A-Za-z0-9]{12,}`),
}

// RedactString masks recognized bearer credentials and API tokens with [REDACTED].
func RedactString(raw string) string {
	if raw == "" {
		return ""
	}
	out := raw
	for _, pat := range secretPatterns {
		out = pat.ReplaceAllString(out, redactedPlaceholder)
	}
	return out
}

func redactMap(in map[string]any) map[string]any {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]any, len(in))
	for k, v := range in {
		out[RedactString(k)] = redactValue(v)
	}
	return out
}

func redactValue(v any) any {
	if v == nil {
		return nil
	}
	switch val := v.(type) {
	case string:
		return RedactString(val)
	case []byte:
		return RedactString(string(val))
	case error:
		return RedactString(val.Error())
	case fmt.Stringer:
		return RedactString(val.String())
	case map[string]any:
		if val == nil {
			return nil
		}
		out := make(map[string]any, len(val))
		for k, elem := range val {
			out[RedactString(k)] = redactValue(elem)
		}
		return out
	case map[string]string:
		if val == nil {
			return nil
		}
		out := make(map[string]string, len(val))
		for k, elem := range val {
			out[RedactString(k)] = RedactString(elem)
		}
		return out
	case []string:
		out := make([]string, len(val))
		for i, elem := range val {
			out[i] = RedactString(elem)
		}
		return out
	case []any:
		out := make([]any, len(val))
		for i, elem := range val {
			out[i] = redactValue(elem)
		}
		return out
	case bool, int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64, float32, float64:
		return val
	}

	rv := reflect.ValueOf(v)
	switch rv.Kind() {
	case reflect.Pointer:
		if rv.IsNil() {
			return nil
		}
		return redactValue(rv.Elem().Interface())
	case reflect.Slice, reflect.Array:
		n := rv.Len()
		out := make([]any, n)
		for i := range n {
			out[i] = redactValue(rv.Index(i).Interface())
		}
		return out
	case reflect.Map:
		if rv.IsNil() {
			return nil
		}
		out := make(map[string]any, rv.Len())
		iter := rv.MapRange()
		for iter.Next() {
			keyStr := RedactString(fmt.Sprint(iter.Key().Interface()))
			out[keyStr] = redactValue(iter.Value().Interface())
		}
		return out
	case reflect.String:
		return RedactString(rv.String())
	default:
		return v
	}
}
