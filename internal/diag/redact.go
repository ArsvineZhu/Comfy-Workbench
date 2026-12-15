package diag

import (
	"encoding/json"
	"fmt"
	"reflect"
	"regexp"
	"strings"
	"time"
)

const redactedPlaceholder = "[REDACTED]"

var (
	timeType, rawMessageType = reflect.TypeOf(time.Time{}), reflect.TypeOf(json.RawMessage(nil))
	secretPatterns           = []*regexp.Regexp{
		regexp.MustCompile(`(?i)bearer\s+\S+`), regexp.MustCompile(`cw_ag_[A-Za-z0-9_-]+`),
		regexp.MustCompile(`sk-[A-Za-z0-9_-]{12,}`), regexp.MustCompile(`hf_[A-Za-z0-9]{12,}`), regexp.MustCompile(`ghp_[A-Za-z0-9]{12,}`),
	}
)

func RedactString(raw string) string {
	for _, pat := range secretPatterns {
		if raw == "" {
			break
		}
		raw = pat.ReplaceAllString(raw, redactedPlaceholder)
	}
	return raw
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
	case time.Time:
		return val
	case json.RawMessage:
		if len(val) == 0 {
			return nil
		}
		var decoded any
		if json.Unmarshal(val, &decoded) == nil {
			return redactValue(decoded)
		}
		return RedactString(string(val))
	case []byte:
		return RedactString(string(val))
	case error:
		return RedactString(val.Error())
	case fmt.Stringer:
		return RedactString(val.String())
	case map[string]any:
		return redactMap(val)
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
		if rv.Type() == rawMessageType {
			return redactValue(json.RawMessage(rv.Bytes()))
		}
		out := make([]any, rv.Len())
		for i := range rv.Len() {
			out[i] = redactValue(rv.Index(i).Interface())
		}
		return out
	case reflect.Map:
		if rv.IsNil() {
			return nil
		}
		out := make(map[string]any, rv.Len())
		for iter := rv.MapRange(); iter.Next(); {
			out[RedactString(fmt.Sprint(iter.Key().Interface()))] = redactValue(iter.Value().Interface())
		}
		return out
	case reflect.Struct:
		if rv.Type() == timeType {
			return v
		}
		rt := rv.Type()
		out := make(map[string]any, rt.NumField())
		for i := range rt.NumField() {
			sf := rt.Field(i)
			if tag := sf.Tag.Get("json"); !sf.IsExported() || tag == "-" {
				continue
			} else if head, _, _ := strings.Cut(tag, ","); head != "" {
				out[RedactString(head)] = redactValue(rv.Field(i).Interface())
			} else {
				out[RedactString(sf.Name)] = redactValue(rv.Field(i).Interface())
			}
		}
		return out
	case reflect.String:
		return RedactString(rv.String())
	default:
		return v
	}
}
