package contract

import (
	"encoding/json"
	"fmt"
	"reflect"
	"sort"
	"sync"
)

type UnionSpec struct {
	Name     string
	TagField string
	Variants map[string]reflect.Type
}

var (
	unionMu    sync.RWMutex
	unionSpecs = map[string]UnionSpec{}
)

func RegisterUnion[T any](name, tagField string, variants map[string]T) {
	unionMu.Lock()
	defer unionMu.Unlock()
	typed := make(map[string]reflect.Type, len(variants))
	for tag, sample := range variants {
		rt := reflect.TypeOf(sample)
		if rt.Kind() == reflect.Pointer {
			rt = rt.Elem()
		}
		typed[tag] = rt
	}
	unionSpecs[name] = UnionSpec{
		Name:     name,
		TagField: tagField,
		Variants: typed,
	}
}

func RegisteredUnions() []UnionSpec {
	unionMu.RLock()
	defer unionMu.RUnlock()
	names := make([]string, 0, len(unionSpecs))
	for name := range unionSpecs {
		names = append(names, name)
	}
	sort.Strings(names)
	out := make([]UnionSpec, 0, len(names))
	for _, name := range names {
		out = append(out, unionSpecs[name])
	}
	return out
}

func MarshalUnionValue(unionName, tag string, val any) ([]byte, error) {
	unionMu.RLock()
	spec, ok := unionSpecs[unionName]
	unionMu.RUnlock()
	if !ok {
		return nil, fmt.Errorf("unknown union %q", unionName)
	}
	raw, err := json.Marshal(val)
	if err != nil {
		return nil, err
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(raw, &obj); err != nil {
		return nil, err
	}
	tagBytes, err := json.Marshal(tag)
	if err != nil {
		return nil, err
	}
	obj[spec.TagField] = tagBytes
	return json.Marshal(obj)
}

func UnmarshalUnionValue[T any](unionName string, data []byte) (T, error) {
	var zero T
	unionMu.RLock()
	spec, ok := unionSpecs[unionName]
	unionMu.RUnlock()
	if !ok {
		return zero, fmt.Errorf("unknown union %q", unionName)
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(data, &obj); err != nil {
		return zero, err
	}
	rawTag, exists := obj[spec.TagField]
	if !exists {
		return zero, fmt.Errorf("union %s missing discriminator %q", unionName, spec.TagField)
	}
	var tag string
	if err := json.Unmarshal(rawTag, &tag); err != nil {
		return zero, fmt.Errorf("union %s invalid discriminator: %w", unionName, err)
	}
	rt, found := spec.Variants[tag]
	if !found {
		return zero, fmt.Errorf("union %s unknown variant %q", unionName, tag)
	}
	delete(obj, spec.TagField)
	stripped, err := json.Marshal(obj)
	if err != nil {
		return zero, err
	}
	ptr := reflect.New(rt)
	if err := json.Unmarshal(stripped, ptr.Interface()); err != nil {
		return zero, err
	}
	cast, ok := ptr.Elem().Interface().(T)
	if !ok {
		return zero, fmt.Errorf("union %s variant %q does not implement target interface", unionName, tag)
	}
	return cast, nil
}
