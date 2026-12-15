package config

import (
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type Committer interface {
	CommitFile(ctx context.Context, path string, data []byte, events ...contract.StagedEvent) error
}

type compiledSetting struct {
	desc    contract.ConfigDescriptor
	pattern *regexp.Regexp
}

type Handle struct {
	dataDir         string
	ordered         []compiledSetting
	byKey           map[string]compiledSetting
	prefsPtr        atomic.Pointer[Preferences]
	tuningPtr       atomic.Pointer[Tuning]
	mu              sync.RWMutex
	committer       Committer
	boot, persisted map[string]any
}

func Load(dataDir string) (*Handle, error) {
	if strings.TrimSpace(dataDir) == "" {
		return nil, diag.NewFault(contract.ErrDataDirUnusable, "data directory path is empty", nil)
	}
	if st, err := os.Stat(dataDir); err == nil && !st.IsDir() {
		return nil, diag.NewFault(contract.ErrDataDirUnusable, "data directory path is not a directory", map[string]any{"dataDir": dataDir})
	}
	descriptors := RegistryDescriptors()
	ordered := make([]compiledSetting, len(descriptors))
	byKey := make(map[string]compiledSetting, len(descriptors))
	prefPrefixes := make(map[string]bool)
	tuningPrefixes := make(map[string]bool)
	values := make(map[string]any, len(descriptors))
	for i, d := range descriptors {
		var re *regexp.Regexp
		if d.Pattern != "" {
			var err error
			if re, err = regexp.Compile(d.Pattern); err != nil {
				return nil, diag.Wrap(err, contract.ErrInternal, "invalid compiled descriptor regex", map[string]any{"key": d.Key})
			}
		}
		cs := compiledSetting{desc: cloneDescriptor(d), pattern: re}
		ordered[i], byKey[d.Key], values[d.Key] = cs, cs, cloneValue(cs.desc.Default)
		parts := strings.Split(d.Key, ".")
		for j := 1; j < len(parts); j++ {
			if pfx := strings.Join(parts[:j], "."); d.Carrier == contract.CarrierPreferences {
				prefPrefixes[pfx] = true
			} else {
				tuningPrefixes[pfx] = true
			}
		}
	}
	for _, spec := range []struct {
		name               string
		carrier            contract.ConfigCarrier
		fmt                fileFormat
		validPfx, otherPfx map[string]bool
	}{
		{preferencesFileName, contract.CarrierPreferences, formatTOML, prefPrefixes, tuningPrefixes},
		{tuningFileName, contract.CarrierTuning, formatJSON, tuningPrefixes, prefPrefixes},
	} {
		overlay, err := loadCarrierOverlay(filepath.Join(dataDir, spec.name), spec.carrier, spec.fmt, byKey, spec.validPfx, spec.otherPfx)
		if err != nil {
			return nil, err
		}
		for k, v := range overlay {
			values[k] = v
		}
	}
	boot := make(map[string]any, len(values))
	persisted := make(map[string]any, len(values))
	for k, v := range values {
		boot[k], persisted[k] = cloneValue(v), cloneValue(v)
	}
	h := &Handle{dataDir: dataDir, ordered: ordered, byKey: byKey, committer: directFileCommitter{}, boot: boot, persisted: persisted}
	h.storeSnapshots(persisted)
	return h, nil
}

func (h *Handle) storeSnapshots(values map[string]any) {
	p := DefaultPreferences()
	t := DefaultTuning()
	for _, cs := range h.ordered {
		if v, ok := values[cs.desc.Key]; ok {
			if cs.desc.Carrier == contract.CarrierPreferences {
				applyPreferenceValue(p, cs.desc.Key, v)
			} else {
				applyTuningValue(t, cs.desc.Key, v)
			}
		}
	}
	h.prefsPtr.Store(p)
	h.tuningPtr.Store(t)
}

func (h *Handle) BindCommitter(c Committer) {
	if c != nil {
		h.mu.Lock()
		h.committer = c
		h.mu.Unlock()
	}
}

func (h *Handle) Prefs() *Preferences { return h.prefsPtr.Load() }

func (h *Handle) Tuning() *Tuning { return h.tuningPtr.Load() }

func (h *Handle) Descriptors() []contract.ConfigDescriptor {
	out := make([]contract.ConfigDescriptor, len(h.ordered))
	for i, cs := range h.ordered {
		out[i] = cloneDescriptor(cs.desc)
	}
	return out
}

func (h *Handle) List() []contract.ConfigEntryView {
	h.mu.RLock()
	defer h.mu.RUnlock()
	out := make([]contract.ConfigEntryView, len(h.ordered))
	for i, cs := range h.ordered {
		out[i] = h.entryViewLocked(cs)
	}
	return out
}

func (h *Handle) Get(key string) (contract.ConfigEntryView, error) {
	cs, ok := h.byKey[key]
	if !ok {
		return contract.ConfigEntryView{}, validationFault("", key, fmt.Sprintf("unknown configuration key %q", key))
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	return h.entryViewLocked(cs), nil
}

func (h *Handle) lookupWritable(isOwner bool, key string) (compiledSetting, error) {
	cs, ok := h.byKey[key]
	if !ok {
		return compiledSetting{}, validationFault("", key, fmt.Sprintf("unknown configuration key %q", key))
	}
	if !isOwner && (cs.desc.Carrier == contract.CarrierTuning || cs.desc.Audience == contract.AudienceInternal || cs.desc.Audience == contract.AudienceOwner) {
		return compiledSetting{}, diag.NewFault(contract.ErrForbidden, fmt.Sprintf("owner privileges required to modify %q", cs.desc.Key), map[string]any{"key": cs.desc.Key})
	}
	return cs, nil
}

func (h *Handle) Set(ctx context.Context, isOwner bool, key string, rawVal any) (contract.SetConfigOutcome, error) {
	cs, err := h.lookupWritable(isOwner, key)
	if err != nil {
		return contract.SetConfigOutcome{}, err
	}
	coerced, err := validateAndNormalizeValue("", cs, rawVal, false)
	if err != nil {
		return contract.SetConfigOutcome{}, err
	}
	return h.applyMutation(ctx, cs, coerced)
}

func (h *Handle) Reset(ctx context.Context, isOwner bool, key string) (contract.SetConfigOutcome, error) {
	cs, err := h.lookupWritable(isOwner, key)
	if err != nil {
		return contract.SetConfigOutcome{}, err
	}
	return h.applyMutation(ctx, cs, cloneValue(cs.desc.Default))
}

func (h *Handle) PendingRestart() []string {
	h.mu.RLock()
	defer h.mu.RUnlock()
	out := make([]string, 0)
	for _, cs := range h.ordered {
		if cs.desc.Effect == contract.EffectRestart && !valuesEqual(cs.desc.Kind, h.persisted[cs.desc.Key], h.boot[cs.desc.Key]) {
			out = append(out, cs.desc.Key)
		}
	}
	slices.Sort(out)
	return out
}

func (h *Handle) applyMutation(ctx context.Context, cs compiledSetting, newVal any) (contract.SetConfigOutcome, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	key := cs.desc.Key
	nextPersisted := make(map[string]any, len(h.persisted))
	for k, v := range h.persisted {
		nextPersisted[k] = cloneValue(v)
	}
	nextPersisted[key] = cloneValue(newVal)
	pending := cs.desc.Effect == contract.EffectRestart && !valuesEqual(cs.desc.Kind, newVal, h.boot[key])
	data, err := marshalCarrierFile(cs.desc.Carrier, h.ordered, nextPersisted)
	if err != nil {
		return contract.SetConfigOutcome{}, diag.Wrap(err, contract.ErrInternal, "failed to serialize config carrier", map[string]any{"key": key})
	}
	carrierPath := filepath.Join(h.dataDir, preferencesFileName)
	sens := contract.SensMetadata
	if cs.desc.Carrier == contract.CarrierTuning {
		carrierPath = filepath.Join(h.dataDir, tuningFileName)
	}
	if cs.desc.Carrier == contract.CarrierTuning || cs.desc.Audience != contract.AudienceToken {
		sens = contract.SensOwnerOnly
	}
	if err := h.committer.CommitFile(ctx, carrierPath, data, contract.StagedEvent{Event: contract.EventConfigChanged{Key: key, Effect: cs.desc.Effect, PendingRestart: pending}, Domains: []string{"config"}, Sensitivity: sens}); err != nil {
		return contract.SetConfigOutcome{}, err
	}
	h.persisted = nextPersisted
	if cs.desc.Effect != contract.EffectRestart {
		h.boot[key] = cloneValue(newVal)
		active := make(map[string]any, len(h.ordered))
		for _, item := range h.ordered {
			if k := item.desc.Key; item.desc.Effect == contract.EffectRestart {
				active[k] = h.boot[k]
			} else {
				active[k] = h.persisted[k]
			}
		}
		h.storeSnapshots(active)
	}
	return contract.SetConfigOutcome{Key: key, Value: cloneValue(newVal), Effect: cs.desc.Effect, PendingRestart: pending}, nil
}

func (h *Handle) entryViewLocked(cs compiledSetting) contract.ConfigEntryView {
	val := h.persisted[cs.desc.Key]
	return contract.ConfigEntryView{
		Descriptor: cloneDescriptor(cs.desc), Value: cloneValue(val),
		IsDefault:      valuesEqual(cs.desc.Kind, val, cs.desc.Default),
		PendingRestart: cs.desc.Effect == contract.EffectRestart && !valuesEqual(cs.desc.Kind, val, h.boot[cs.desc.Key]),
	}
}

//nolint:gocyclo // flat config kind validator
func validateAndNormalizeValue(filePath string, cs compiledSetting, rawVal any, strictInt bool) (any, error) {
	desc, key, loc := cs.desc, cs.desc.Key, cs.desc.Key
	if filePath != "" {
		loc = fmt.Sprintf("%s (%s)", key, filePath)
	}
	bad := func(f string, a ...any) (any, error) {
		return nil, validationFault(filePath, key, fmt.Sprintf(f, a...))
	}
	checkRange := func(val float64) error {
		if desc.Min != nil && val < *desc.Min {
			return validationFault(filePath, key, fmt.Sprintf("value %v for %s is below minimum %v", val, loc, *desc.Min))
		}
		if desc.Max != nil && val > *desc.Max {
			return validationFault(filePath, key, fmt.Sprintf("value %v for %s exceeds maximum %v", val, loc, *desc.Max))
		}
		return nil
	}
	if rawVal == nil {
		return bad("nil value for %s", loc)
	}
	switch desc.Kind {
	case contract.KindBool:
		if b, ok := rawVal.(bool); ok {
			return b, nil
		}
		return bad("expected bool for %s, got %T", loc, rawVal)
	case contract.KindInt, contract.KindBytes:
		n, ok := parseIntegerValue(rawVal, strictInt)
		if !ok || (desc.Kind == contract.KindInt && (n < int64(math.MinInt) || n > int64(math.MaxInt))) {
			return bad("expected integer for %s, got %T", loc, rawVal)
		}
		if desc.Kind == contract.KindInt {
			return int(n), checkRange(float64(n))
		}
		return n, checkRange(float64(n))
	case contract.KindFloat:
		if f, ok := parseFloatValue(rawVal); ok {
			return f, checkRange(f)
		}
		return bad("expected float for %s, got %T", loc, rawVal)
	case contract.KindString, contract.KindPath, contract.KindEnum:
		s, ok := rawVal.(string)
		if !ok {
			return bad("expected string for %s, got %T", loc, rawVal)
		}
		if desc.Kind == contract.KindPath && strings.TrimSpace(s) == "" {
			return bad("path cannot be empty for %s", loc)
		}
		if desc.Kind == contract.KindEnum && !slices.Contains(desc.Choices, s) {
			return bad("invalid choice %q for %s (allowed: %v)", s, loc, desc.Choices)
		}
		if cs.pattern != nil && !cs.pattern.MatchString(s) {
			return bad("value %q for %s does not match pattern %q", s, loc, desc.Pattern)
		}
		return s, nil
	case contract.KindDuration:
		var dur time.Duration
		var str string
		switch v := rawVal.(type) {
		case string:
			parsed, err := time.ParseDuration(v)
			if err != nil {
				return bad("invalid duration %q for %s: %v", v, loc, err)
			}
			dur, str = parsed, v
		case time.Duration:
			if strictInt {
				return bad("expected duration string for %s", loc)
			}
			dur, str = v, formatCleanDuration(v)
		default:
			return bad("expected duration string for %s, got %T", loc, rawVal)
		}
		if defDur, err := time.ParseDuration(desc.Default.(string)); err == nil && dur == defDur {
			str = desc.Default.(string)
		}
		return str, checkRange(dur.Seconds())
	case contract.KindList:
		items, ok := parseStringList(rawVal)
		if !ok {
			return bad("expected string list for %s, got %T", loc, rawVal)
		}
		if len(desc.Choices) > 0 {
			for _, item := range items {
				if !slices.Contains(desc.Choices, item) {
					return bad("invalid choice %q in %s (allowed: %v)", item, loc, desc.Choices)
				}
			}
		}
		if cs.pattern != nil {
			for _, item := range items {
				if !cs.pattern.MatchString(item) {
					return bad("list item %q in %s does not match pattern %q", item, loc, desc.Pattern)
				}
			}
		}
		return items, nil
	default:
		return bad("unsupported config kind %q for %s", desc.Kind, loc)
	}
}

func parseIntegerValue(raw any, strictInt bool) (int64, bool) {
	switch v := raw.(type) {
	case json.Number:
		if s := v.String(); !strings.ContainsAny(s, ".eE") {
			n, err := strconv.ParseInt(s, 10, 64)
			return n, err == nil
		}
		return 0, false
	case float64:
		if strictInt || math.IsNaN(v) || math.IsInf(v, 0) || math.Trunc(v) != v || v < float64(math.MinInt64) || v >= float64(math.MaxInt64) {
			return 0, false
		}
		return int64(v), true
	}
	rv := reflect.ValueOf(raw)
	switch rv.Kind() {
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return rv.Int(), true
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		if rv.Uint() <= math.MaxInt64 {
			return int64(rv.Uint()), true
		}
	default:
	}
	return 0, false
}

func parseFloatValue(raw any) (float64, bool) {
	var f float64
	switch v := raw.(type) {
	case float64:
		f = v
	case float32:
		f = float64(v)
	case json.Number:
		parsed, err := v.Float64()
		if err != nil {
			return 0, false
		}
		f = parsed
	default:
		n, ok := parseIntegerValue(raw, true)
		if !ok {
			return 0, false
		}
		f = float64(n)
	}
	return f, !math.IsNaN(f) && !math.IsInf(f, 0)
}

func parseStringList(raw any) ([]string, bool) {
	if v, ok := raw.([]string); ok {
		return slices.Clone(v), true
	}
	v, ok := raw.([]any)
	if !ok {
		return nil, false
	}
	out := make([]string, len(v))
	for i, elem := range v {
		if out[i], ok = elem.(string); !ok {
			return nil, false
		}
	}
	return out, true
}

func formatCleanDuration(d time.Duration) string {
	for _, u := range []struct {
		unit   time.Duration
		suffix string
	}{{time.Hour, "h"}, {time.Minute, "m"}, {time.Second, "s"}, {time.Millisecond, "ms"}} {
		if d != 0 && d%u.unit == 0 {
			return fmt.Sprintf("%d%s", d/u.unit, u.suffix)
		}
	}
	if d == 0 {
		return "0s"
	}
	return d.String()
}

func valuesEqual(kind contract.ConfigKind, a, b any) bool {
	switch kind {
	case contract.KindBool, contract.KindString, contract.KindEnum, contract.KindPath:
		return a != nil && a == b
	case contract.KindInt, contract.KindBytes:
		ai, ok1 := parseIntegerValue(a, false)
		bi, ok2 := parseIntegerValue(b, false)
		return ok1 && ok2 && ai == bi
	case contract.KindFloat:
		af, ok1 := parseFloatValue(a)
		bf, ok2 := parseFloatValue(b)
		return ok1 && ok2 && af == bf
	case contract.KindDuration:
		ad, ok1 := toDuration(a)
		bd, ok2 := toDuration(b)
		return ok1 && ok2 && ad == bd
	case contract.KindList:
		al, ok1 := parseStringList(a)
		bl, ok2 := parseStringList(b)
		return ok1 && ok2 && slices.Equal(al, bl)
	default:
		return false
	}
}

func toDuration(v any) (time.Duration, bool) {
	if x, ok := v.(time.Duration); ok {
		return x, true
	}
	if x, ok := v.(string); ok {
		d, err := time.ParseDuration(x)
		return d, err == nil
	}
	return 0, false
}

func cloneValue(v any) any {
	if xs, ok := v.([]string); ok {
		return slices.Clone(xs)
	}
	return v
}

func cloneFloatPtr(p *float64) *float64 {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

func cloneDescriptor(d contract.ConfigDescriptor) contract.ConfigDescriptor {
	d.Default = cloneValue(d.Default)
	d.Min, d.Max, d.Step = cloneFloatPtr(d.Min), cloneFloatPtr(d.Max), cloneFloatPtr(d.Step)
	d.Choices, d.DependsOn = slices.Clone(d.Choices), slices.Clone(d.DependsOn)
	return d
}
