package config

import (
	"bytes"
	"cmp"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"

	toml "github.com/pelletier/go-toml/v2"
)

const (
	preferencesFileName = "preferences.toml"
	tuningFileName      = "tuning.json"
)

type fileFormat uint8

const (
	formatTOML fileFormat = 1
	formatJSON fileFormat = 2
)

type directFileCommitter struct{}

func (directFileCommitter) CommitFile(_ context.Context, path string, data []byte, _ ...contract.StagedEvent) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return diag.Wrap(err, contract.ErrDataDirUnusable, "cannot create config directory", map[string]any{"dir": dir})
	}
	tmp, err := os.CreateTemp(dir, ".cfg-*.tmp")
	if err != nil {
		return diag.Wrap(err, contract.ErrDataDirUnusable, "cannot create temporary config file", map[string]any{"path": path})
	}
	tmpPath := tmp.Name()
	_, wErr := tmp.Write(data)
	if err := cmp.Or(wErr, tmp.Chmod(0o600), tmp.Sync(), tmp.Close()); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if df, err := os.Open(dir); err == nil {
		_ = df.Sync()
		_ = df.Close()
	}
	return nil
}

func loadCarrierOverlay(filePath string, carrier contract.ConfigCarrier, format fileFormat, byKey map[string]compiledSetting, validPrefixes, otherPrefixes map[string]bool) (map[string]any, error) {
	raw, err := os.ReadFile(filePath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, diag.Wrap(err, contract.ErrDataDirUnusable, fmt.Sprintf("cannot read config file %s", filePath), map[string]any{"file": filePath})
	}
	bad := func(msg string) (map[string]any, error) { return nil, validationFault(filePath, "", msg) }
	var root map[string]any
	if format == formatTOML {
		if len(bytes.TrimSpace(raw)) == 0 {
			return nil, nil
		}
		if err := toml.Unmarshal(raw, &root); err != nil {
			return bad(fmt.Sprintf("invalid TOML syntax in %s: %v", filePath, err))
		}
	} else {
		trimmed := bytes.TrimSpace(raw)
		if len(trimmed) == 0 {
			return bad(fmt.Sprintf("empty JSON file %s", filePath))
		}
		dec := json.NewDecoder(bytes.NewReader(trimmed))
		dec.UseNumber()
		var decoded, trailing any
		if err := dec.Decode(&decoded); err != nil {
			return bad(fmt.Sprintf("invalid JSON syntax in %s: %v", filePath, err))
		}
		if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
			return bad(fmt.Sprintf("trailing JSON tokens in %s", filePath))
		}
		var ok bool
		if root, ok = decoded.(map[string]any); !ok {
			return bad(fmt.Sprintf("top-level JSON value in %s must be an object", filePath))
		}
	}
	flat := make(map[string]any)
	return flat, flattenAndValidateMap(filePath, "", root, carrier, true, byKey, validPrefixes, otherPrefixes, flat)
}

func deepestOtherSection(base string, node map[string]any, otherPrefixes map[string]bool) string {
	if len(node) == 1 {
		for k, v := range node {
			if sub, ok := v.(map[string]any); ok {
				if next := joinKey(base, k); otherPrefixes[next] {
					return deepestOtherSection(next, sub, otherPrefixes)
				}
			}
		}
	}
	return base
}

func flattenAndValidateMap(filePath, prefix string, node map[string]any, carrier contract.ConfigCarrier, strictInt bool, byKey map[string]compiledSetting, validPrefixes, otherPrefixes map[string]bool, out map[string]any) error {
	for seg, rawVal := range node {
		keyPath := joinKey(prefix, seg)
		if seg == "" || strings.Contains(seg, ".") {
			return validationFault(filePath, keyPath, fmt.Sprintf("invalid key segment %q in %s", keyPath, filePath))
		}
		if subMap, isMap := rawVal.(map[string]any); isMap {
			if _, isLeaf := byKey[keyPath]; isLeaf {
				return validationFault(filePath, keyPath, fmt.Sprintf("expected scalar value for %q in %s, got table/object", keyPath, filePath))
			}
			if !validPrefixes[keyPath] {
				if otherPrefixes[keyPath] {
					sec := deepestOtherSection(keyPath, subMap, otherPrefixes)
					return validationFault(filePath, sec, fmt.Sprintf("configuration section %q belongs to another carrier and cannot appear in %s", sec, filePath))
				}
				return validationFault(filePath, keyPath, fmt.Sprintf("unknown configuration section %q in %s", keyPath, filePath))
			}
			if err := flattenAndValidateMap(filePath, keyPath, subMap, carrier, strictInt, byKey, validPrefixes, otherPrefixes, out); err != nil {
				return err
			}
			continue
		}
		entry, exists := byKey[keyPath]
		if !exists {
			if validPrefixes[keyPath] {
				return validationFault(filePath, keyPath, fmt.Sprintf("expected table/object for section %q in %s", keyPath, filePath))
			}
			return validationFault(filePath, keyPath, fmt.Sprintf("unknown configuration key %q in %s", keyPath, filePath))
		}
		if entry.desc.Carrier != carrier {
			return validationFault(filePath, keyPath, fmt.Sprintf("key %q belongs to carrier %q and cannot appear in %s", keyPath, entry.desc.Carrier, filePath))
		}
		coerced, err := validateAndNormalizeValue(filePath, entry, rawVal, strictInt)
		if err != nil {
			return err
		}
		out[keyPath] = coerced
	}
	return nil
}

func marshalCarrierFile(carrier contract.ConfigCarrier, ordered []compiledSetting, persisted map[string]any) ([]byte, error) {
	nested := make(map[string]any)
	count := 0
	for _, entry := range ordered {
		val, ok := persisted[entry.desc.Key]
		if entry.desc.Carrier != carrier || !ok || valuesEqual(entry.desc.Kind, val, entry.desc.Default) {
			continue
		}
		if entry.desc.Kind == contract.KindList {
			src, _ := val.([]string)
			val = slices.Clone(src)
		}
		parts := strings.Split(entry.desc.Key, ".")
		curr := nested
		for i, seg := range parts {
			if i == len(parts)-1 {
				curr[seg] = val
			} else {
				next, ok := curr[seg].(map[string]any)
				if !ok {
					next = make(map[string]any)
					curr[seg] = next
				}
				curr = next
			}
		}
		count++
	}
	if carrier == contract.CarrierPreferences {
		if count == 0 {
			return []byte(""), nil
		}
		return toml.Marshal(nested)
	}
	if count == 0 {
		return []byte("{}\n"), nil
	}
	raw, err := json.MarshalIndent(nested, "", "  ")
	return append(raw, '\n'), err
}

func joinKey(prefix, seg string) string {
	if prefix == "" {
		return seg
	}
	return prefix + "." + seg
}

func validationFault(filePath, keyPath, msg string) error {
	params := make(map[string]any, 2)
	if filePath != "" {
		params["file"] = filePath
	}
	if keyPath != "" {
		params["key"] = keyPath
	}
	return diag.NewFault(contract.ErrValidation, msg, params)
}
