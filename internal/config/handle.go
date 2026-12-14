package config

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
)

// Committer atomically persists configuration carrier files and publishes staged domain events.
type Committer interface {
	CommitFile(ctx context.Context, path string, data []byte, events ...contract.StagedEvent) error
}

type compiledSetting struct {
	desc    contract.ConfigDescriptor
	pattern *regexp.Regexp
}

// Handle manages lock-free typed configuration snapshots, validation, persistence, and restart tracking.
type Handle struct {
	dataDir   string
	ordered   []compiledSetting
	byKey     map[string]compiledSetting
	prefsPtr  atomic.Pointer[Preferences]
	tuningPtr atomic.Pointer[Tuning]

	mu        sync.RWMutex
	committer Committer
	boot      map[string]any
	persisted map[string]any
}

// Load initializes configuration from compiled defaults and overlays <dataDir>/preferences.toml and <dataDir>/tuning.json.
func Load(dataDir string) (*Handle, error) {
	if strings.TrimSpace(dataDir) == "" {
		return nil, diag.NewFault(contract.ErrDataDirUnusable, "data directory path is empty", nil)
	}
	if st, err := os.Stat(dataDir); err == nil && !st.IsDir() {
		return nil, diag.NewFault(contract.ErrDataDirUnusable, "data directory path is not a directory", map[string]any{
			"dataDir": dataDir,
		})
	}

	descriptors := RegistryDescriptors()
	ordered := make([]compiledSetting, len(descriptors))
	byKey := make(map[string]compiledSetting, len(descriptors))
	prefPrefixes := make(map[string]bool)
	tuningPrefixes := make(map[string]bool)

	for i, d := range descriptors {
		var re *regexp.Regexp
		if d.Pattern != "" {
			compiled, err := regexp.Compile(d.Pattern)
			if err != nil {
				return nil, diag.Wrap(err, contract.ErrInternal, "invalid compiled descriptor regex", map[string]any{
					"key": d.Key,
				})
			}
			re = compiled
		}
		cs := compiledSetting{desc: cloneDescriptor(d), pattern: re}
		ordered[i] = cs
		byKey[d.Key] = cs

		parts := strings.Split(d.Key, ".")
		for j := 1; j < len(parts); j++ {
			pfx := strings.Join(parts[:j], ".")
			if d.Carrier == contract.CarrierPreferences {
				prefPrefixes[pfx] = true
			} else {
				tuningPrefixes[pfx] = true
			}
		}
	}

	values := make(map[string]any, len(ordered))
	for _, cs := range ordered {
		values[cs.desc.Key] = cloneValue(cs.desc.Default)
	}

	prefsPath := filepath.Join(dataDir, preferencesFileName)
	prefOverlay, err := loadCarrierOverlay(prefsPath, contract.CarrierPreferences, formatTOML, byKey, prefPrefixes, tuningPrefixes)
	if err != nil {
		return nil, err
	}
	for k, v := range prefOverlay {
		values[k] = v
	}

	tuningPath := filepath.Join(dataDir, tuningFileName)
	tuningOverlay, err := loadCarrierOverlay(tuningPath, contract.CarrierTuning, formatJSON, byKey, tuningPrefixes, prefPrefixes)
	if err != nil {
		return nil, err
	}
	for k, v := range tuningOverlay {
		values[k] = v
	}

	boot := make(map[string]any, len(values))
	persisted := make(map[string]any, len(values))
	for k, v := range values {
		boot[k] = cloneValue(v)
		persisted[k] = cloneValue(v)
	}

	h := &Handle{
		dataDir:   dataDir,
		ordered:   ordered,
		byKey:     byKey,
		committer: directFileCommitter{},
		boot:      boot,
		persisted: persisted,
	}
	h.prefsPtr.Store(buildPreferencesSnapshot(ordered, persisted))
	h.tuningPtr.Store(buildTuningSnapshot(ordered, persisted))
	return h, nil
}

// BindCommitter attaches the host file committer responsible for atomic disk writes and event emission.
func (h *Handle) BindCommitter(c Committer) {
	if c == nil {
		return
	}
	h.mu.Lock()
	h.committer = c
	h.mu.Unlock()
}

// Prefs returns an immutable, lock-free snapshot of active Preferences.
func (h *Handle) Prefs() *Preferences {
	return h.prefsPtr.Load()
}

// Tuning returns an immutable, lock-free snapshot of active Tuning settings.
func (h *Handle) Tuning() *Tuning {
	return h.tuningPtr.Load()
}

// Descriptors returns a defensive copy of all registered configuration descriptors.
func (h *Handle) Descriptors() []contract.ConfigDescriptor {
	out := make([]contract.ConfigDescriptor, len(h.ordered))
	for i, cs := range h.ordered {
		out[i] = cloneDescriptor(cs.desc)
	}
	return out
}

// List returns views of all configuration entries in registry order.
func (h *Handle) List() []contract.ConfigEntryView {
	h.mu.RLock()
	defer h.mu.RUnlock()

	out := make([]contract.ConfigEntryView, len(h.ordered))
	for i, cs := range h.ordered {
		out[i] = h.entryViewLocked(cs)
	}
	return out
}

// Get returns the current configuration view for key.
func (h *Handle) Get(key string) (contract.ConfigEntryView, error) {
	cs, ok := h.byKey[key]
	if !ok {
		return contract.ConfigEntryView{}, validationFault("", key, fmt.Sprintf("unknown configuration key %q", key))
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	return h.entryViewLocked(cs), nil
}

// Set validates rawVal against key's descriptor, enforces caller permissions, persists non-default overrides,
// and updates the active snapshot unless EffectRestart applies.
func (h *Handle) Set(ctx context.Context, isOwner bool, key string, rawVal any) (contract.SetConfigOutcome, error) {
	cs, ok := h.byKey[key]
	if !ok {
		return contract.SetConfigOutcome{}, validationFault("", key, fmt.Sprintf("unknown configuration key %q", key))
	}
	if err := checkWriteAccess(isOwner, cs.desc); err != nil {
		return contract.SetConfigOutcome{}, err
	}

	coerced, err := validateAndNormalizeValue("", cs, rawVal, false)
	if err != nil {
		return contract.SetConfigOutcome{}, err
	}

	return h.applyMutation(ctx, cs, coerced)
}

// Reset restores key to its compiled default value, enforcing permissions and persistence semantics.
func (h *Handle) Reset(ctx context.Context, isOwner bool, key string) (contract.SetConfigOutcome, error) {
	cs, ok := h.byKey[key]
	if !ok {
		return contract.SetConfigOutcome{}, validationFault("", key, fmt.Sprintf("unknown configuration key %q", key))
	}
	if err := checkWriteAccess(isOwner, cs.desc); err != nil {
		return contract.SetConfigOutcome{}, err
	}

	return h.applyMutation(ctx, cs, cloneValue(cs.desc.Default))
}

// PendingRestart returns the sorted list of EffectRestart keys whose persisted values diverge from boot values.
func (h *Handle) PendingRestart() []string {
	h.mu.RLock()
	defer h.mu.RUnlock()

	out := make([]string, 0)
	for _, cs := range h.ordered {
		if cs.desc.Effect != contract.EffectRestart {
			continue
		}
		if !valuesEqual(cs.desc.Kind, h.persisted[cs.desc.Key], h.boot[cs.desc.Key]) {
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

	pending := cs.desc.Effect == contract.EffectRestart &&
		!valuesEqual(cs.desc.Kind, newVal, h.boot[key])

	data, err := marshalCarrierFile(cs.desc.Carrier, h.ordered, nextPersisted)
	if err != nil {
		return contract.SetConfigOutcome{}, diag.Wrap(err, contract.ErrInternal, "failed to serialize config carrier", map[string]any{
			"key": key,
		})
	}

	carrierPath := h.carrierFilePath(cs.desc.Carrier)
	sensitivity := contract.SensMetadata
	if cs.desc.Carrier == contract.CarrierTuning || cs.desc.Audience != contract.AudienceToken {
		sensitivity = contract.SensOwnerOnly
	}
	ev := contract.StagedEvent{
		Event: contract.EventConfigChanged{
			Key:            key,
			Effect:         cs.desc.Effect,
			PendingRestart: pending,
		},
		Domains:     []string{"config"},
		Sensitivity: sensitivity,
	}

	if err := h.committer.CommitFile(ctx, carrierPath, data, ev); err != nil {
		return contract.SetConfigOutcome{}, err
	}

	h.persisted = nextPersisted
	if cs.desc.Effect != contract.EffectRestart {
		// Keep non-restart boot baseline aligned with active snapshot.
		h.boot[key] = cloneValue(newVal)
		if cs.desc.Carrier == contract.CarrierPreferences {
			h.prefsPtr.Store(buildPreferencesSnapshot(h.ordered, h.activeValuesLocked()))
		} else {
			h.tuningPtr.Store(buildTuningSnapshot(h.ordered, h.activeValuesLocked()))
		}
	}

	return contract.SetConfigOutcome{
		Key:            key,
		Value:          cloneValue(newVal),
		Effect:         cs.desc.Effect,
		PendingRestart: pending,
	}, nil
}

func (h *Handle) activeValuesLocked() map[string]any {
	active := make(map[string]any, len(h.ordered))
	for _, cs := range h.ordered {
		k := cs.desc.Key
		if cs.desc.Effect == contract.EffectRestart {
			active[k] = h.boot[k]
		} else {
			active[k] = h.persisted[k]
		}
	}
	return active
}

func (h *Handle) entryViewLocked(cs compiledSetting) contract.ConfigEntryView {
	key := cs.desc.Key
	val := h.persisted[key]
	pending := cs.desc.Effect == contract.EffectRestart &&
		!valuesEqual(cs.desc.Kind, val, h.boot[key])
	return contract.ConfigEntryView{
		Descriptor:     cloneDescriptor(cs.desc),
		Value:          cloneValue(val),
		IsDefault:      valuesEqual(cs.desc.Kind, val, cs.desc.Default),
		PendingRestart: pending,
	}
}

func (h *Handle) carrierFilePath(c contract.ConfigCarrier) string {
	if c == contract.CarrierTuning {
		return filepath.Join(h.dataDir, tuningFileName)
	}
	return filepath.Join(h.dataDir, preferencesFileName)
}

func checkWriteAccess(isOwner bool, desc contract.ConfigDescriptor) error {
	if isOwner {
		return nil
	}
	if desc.Carrier == contract.CarrierTuning ||
		desc.Audience == contract.AudienceInternal ||
		desc.Audience == contract.AudienceOwner {
		return diag.NewFault(contract.ErrForbidden, fmt.Sprintf("owner privileges required to modify %q", desc.Key), map[string]any{
			"key": desc.Key,
		})
	}
	return nil
}

func buildPreferencesSnapshot(ordered []compiledSetting, values map[string]any) *Preferences {
	p := DefaultPreferences()
	for _, cs := range ordered {
		if cs.desc.Carrier == contract.CarrierPreferences {
			if v, ok := values[cs.desc.Key]; ok {
				applyPreferenceValue(p, cs.desc.Key, v)
			}
		}
	}
	return p
}

func buildTuningSnapshot(ordered []compiledSetting, values map[string]any) *Tuning {
	t := DefaultTuning()
	for _, cs := range ordered {
		if cs.desc.Carrier == contract.CarrierTuning {
			if v, ok := values[cs.desc.Key]; ok {
				applyTuningValue(t, cs.desc.Key, v)
			}
		}
	}
	return t
}

func validateAndNormalizeValue(filePath string, cs compiledSetting, rawVal any, strictInt bool) (any, error) {
	desc := cs.desc
	key := desc.Key
	loc := key
	if filePath != "" {
		loc = fmt.Sprintf("%s (%s)", key, filePath)
	}
	if rawVal == nil {
		return nil, validationFault(filePath, key, fmt.Sprintf("nil value for %s", loc))
	}

	switch desc.Kind {
	case contract.KindBool:
		b, ok := rawVal.(bool)
		if !ok {
			return nil, validationFault(filePath, key, fmt.Sprintf("expected bool for %s, got %T", loc, rawVal))
		}
		return b, nil

	case contract.KindInt:
		n, ok := parseIntegerValue(rawVal, strictInt)
		if !ok || n < int64(math.MinInt) || n > int64(math.MaxInt) {
			return nil, validationFault(filePath, key, fmt.Sprintf("expected int for %s, got %T", loc, rawVal))
		}
		if err := validateNumericRange(filePath, desc, float64(n)); err != nil {
			return nil, err
		}
		return int(n), nil

	case contract.KindBytes:
		n, ok := parseIntegerValue(rawVal, strictInt)
		if !ok {
			return nil, validationFault(filePath, key, fmt.Sprintf("expected integer bytes for %s, got %T", loc, rawVal))
		}
		if err := validateNumericRange(filePath, desc, float64(n)); err != nil {
			return nil, err
		}
		return n, nil

	case contract.KindFloat:
		f, ok := parseFloatValue(rawVal)
		if !ok {
			return nil, validationFault(filePath, key, fmt.Sprintf("expected float for %s, got %T", loc, rawVal))
		}
		if err := validateNumericRange(filePath, desc, f); err != nil {
			return nil, err
		}
		return f, nil

	case contract.KindString, contract.KindPath:
		s, ok := rawVal.(string)
		if !ok {
			return nil, validationFault(filePath, key, fmt.Sprintf("expected string for %s, got %T", loc, rawVal))
		}
		if desc.Kind == contract.KindPath && strings.TrimSpace(s) == "" {
			return nil, validationFault(filePath, key, fmt.Sprintf("path cannot be empty for %s", loc))
		}
		if cs.pattern != nil && !cs.pattern.MatchString(s) {
			return nil, validationFault(filePath, key, fmt.Sprintf("value %q for %s does not match pattern %q", s, loc, desc.Pattern))
		}
		return s, nil

	case contract.KindEnum:
		s, ok := rawVal.(string)
		if !ok {
			return nil, validationFault(filePath, key, fmt.Sprintf("expected enum string for %s, got %T", loc, rawVal))
		}
		if !slices.Contains(desc.Choices, s) {
			return nil, validationFault(filePath, key, fmt.Sprintf("invalid choice %q for %s (allowed: %v)", s, loc, desc.Choices))
		}
		if cs.pattern != nil && !cs.pattern.MatchString(s) {
			return nil, validationFault(filePath, key, fmt.Sprintf("value %q for %s does not match pattern %q", s, loc, desc.Pattern))
		}
		return s, nil

	case contract.KindDuration:
		var (
			dur time.Duration
			str string
		)
		switch v := rawVal.(type) {
		case string:
			parsed, err := time.ParseDuration(v)
			if err != nil {
				return nil, validationFault(filePath, key, fmt.Sprintf("invalid duration %q for %s: %v", v, loc, err))
			}
			dur = parsed
			str = v
		case time.Duration:
			if strictInt {
				return nil, validationFault(filePath, key, fmt.Sprintf("expected duration string for %s", loc))
			}
			dur = v
			str = formatCleanDuration(v)
		default:
			return nil, validationFault(filePath, key, fmt.Sprintf("expected duration string for %s, got %T", loc, rawVal))
		}
		if err := validateNumericRange(filePath, desc, dur.Seconds()); err != nil {
			return nil, err
		}
		if defDur, err := time.ParseDuration(desc.Default.(string)); err == nil && dur == defDur {
			return desc.Default.(string), nil
		}
		return str, nil

	case contract.KindList:
		items, ok := parseStringList(rawVal)
		if !ok {
			return nil, validationFault(filePath, key, fmt.Sprintf("expected string list for %s, got %T", loc, rawVal))
		}
		if cs.pattern != nil {
			for _, item := range items {
				if !cs.pattern.MatchString(item) {
					return nil, validationFault(filePath, key, fmt.Sprintf("list item %q in %s does not match pattern %q", item, loc, desc.Pattern))
				}
			}
		}
		return items, nil

	default:
		return nil, validationFault(filePath, key, fmt.Sprintf("unsupported config kind %q for %s", desc.Kind, loc))
	}
}

func validateNumericRange(filePath string, desc contract.ConfigDescriptor, val float64) error {
	loc := desc.Key
	if filePath != "" {
		loc = fmt.Sprintf("%s (%s)", desc.Key, filePath)
	}
	if desc.Min != nil && val < *desc.Min {
		return validationFault(filePath, desc.Key, fmt.Sprintf("value %v for %s is below minimum %v", val, loc, *desc.Min))
	}
	if desc.Max != nil && val > *desc.Max {
		return validationFault(filePath, desc.Key, fmt.Sprintf("value %v for %s exceeds maximum %v", val, loc, *desc.Max))
	}
	return nil
}

func parseIntegerValue(raw any, strictInt bool) (int64, bool) {
	switch v := raw.(type) {
	case int:
		return int64(v), true
	case int64:
		return v, true
	case int32:
		return int64(v), true
	case int16:
		return int64(v), true
	case int8:
		return int64(v), true
	case uint:
		if uint64(v) > math.MaxInt64 {
			return 0, false
		}
		return int64(v), true
	case uint64:
		if v > math.MaxInt64 {
			return 0, false
		}
		return int64(v), true
	case uint32:
		return int64(v), true
	case json.Number:
		s := v.String()
		if strings.ContainsAny(s, ".eE") {
			return 0, false
		}
		n, err := strconv.ParseInt(s, 10, 64)
		return n, err == nil
	case float64:
		if strictInt {
			return 0, false
		}
		if math.IsNaN(v) || math.IsInf(v, 0) || math.Trunc(v) != v {
			return 0, false
		}
		if v < float64(math.MinInt64) || v >= float64(math.MaxInt64) {
			return 0, false
		}
		return int64(v), true
	default:
		return 0, false
	}
}

func parseFloatValue(raw any) (float64, bool) {
	var f float64
	switch v := raw.(type) {
	case float64:
		f = v
	case float32:
		f = float64(v)
	case int:
		f = float64(v)
	case int64:
		f = float64(v)
	case int32:
		f = float64(v)
	case json.Number:
		parsed, err := v.Float64()
		if err != nil {
			return 0, false
		}
		f = parsed
	default:
		return 0, false
	}
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return 0, false
	}
	return f, true
}

func parseStringList(raw any) ([]string, bool) {
	switch v := raw.(type) {
	case []string:
		out := make([]string, len(v))
		copy(out, v)
		return out, true
	case []any:
		out := make([]string, len(v))
		for i, elem := range v {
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

func formatCleanDuration(d time.Duration) string {
	if d == 0 {
		return "0s"
	}
	if d%time.Hour == 0 {
		return fmt.Sprintf("%dh", d/time.Hour)
	}
	if d%time.Minute == 0 {
		return fmt.Sprintf("%dm", d/time.Minute)
	}
	if d%time.Second == 0 {
		return fmt.Sprintf("%ds", d/time.Second)
	}
	if d%time.Millisecond == 0 {
		return fmt.Sprintf("%dms", d/time.Millisecond)
	}
	return d.String()
}

func valuesEqual(kind contract.ConfigKind, a, b any) bool {
	switch kind {
	case contract.KindBool:
		ab, ok1 := a.(bool)
		bb, ok2 := b.(bool)
		return ok1 && ok2 && ab == bb
	case contract.KindInt:
		ai, ok1 := parseIntegerValue(a, false)
		bi, ok2 := parseIntegerValue(b, false)
		return ok1 && ok2 && ai == bi
	case contract.KindBytes:
		ai, ok1 := parseIntegerValue(a, false)
		bi, ok2 := parseIntegerValue(b, false)
		return ok1 && ok2 && ai == bi
	case contract.KindFloat:
		af, ok1 := parseFloatValue(a)
		bf, ok2 := parseFloatValue(b)
		return ok1 && ok2 && af == bf
	case contract.KindString, contract.KindEnum, contract.KindPath:
		as, ok1 := a.(string)
		bs, ok2 := b.(string)
		return ok1 && ok2 && as == bs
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
	switch x := v.(type) {
	case time.Duration:
		return x, true
	case string:
		d, err := time.ParseDuration(x)
		return d, err == nil
	default:
		return 0, false
	}
}

func cloneValue(v any) any {
	if xs, ok := v.([]string); ok {
		cp := make([]string, len(xs))
		copy(cp, xs)
		return cp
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
	out := d
	out.Default = cloneValue(d.Default)
	out.Min = cloneFloatPtr(d.Min)
	out.Max = cloneFloatPtr(d.Max)
	out.Step = cloneFloatPtr(d.Step)
	if d.Choices != nil {
		out.Choices = make([]string, len(d.Choices))
		copy(out.Choices, d.Choices)
	}
	if d.DependsOn != nil {
		out.DependsOn = make([]string, len(d.DependsOn))
		copy(out.DependsOn, d.DependsOn)
	}
	return out
}
