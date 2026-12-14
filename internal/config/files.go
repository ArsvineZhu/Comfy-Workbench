package config

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	toml "github.com/pelletier/go-toml/v2"

	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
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
		return diag.Wrap(err, contract.ErrDataDirUnusable, "cannot create config directory", map[string]any{
			"dir": dir,
		})
	}
	tmp, err := os.CreateTemp(dir, ".cfg-*.tmp")
	if err != nil {
		return diag.Wrap(err, contract.ErrDataDirUnusable, "cannot create temporary config file", map[string]any{
			"path": path,
		})
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func loadCarrierOverlay(
	filePath string,
	carrier contract.ConfigCarrier,
	format fileFormat,
	byKey map[string]compiledSetting,
	validPrefixes map[string]bool,
	otherPrefixes map[string]bool,
) (map[string]any, error) {
	raw, err := os.ReadFile(filePath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, diag.Wrap(err, contract.ErrDataDirUnusable, fmt.Sprintf("cannot read config file %s", filePath), map[string]any{
			"file": filePath,
		})
	}

	var root map[string]any
	switch format {
	case formatTOML:
		if len(bytes.TrimSpace(raw)) == 0 {
			return nil, nil
		}
		if err := toml.Unmarshal(raw, &root); err != nil {
			return nil, validationFault(filePath, "", fmt.Sprintf("invalid TOML syntax in %s: %v", filePath, err))
		}
	case formatJSON:
		trimmed := bytes.TrimSpace(raw)
		if len(trimmed) == 0 {
			return nil, validationFault(filePath, "", fmt.Sprintf("empty JSON file %s", filePath))
		}
		dec := json.NewDecoder(bytes.NewReader(trimmed))
		dec.UseNumber()
		var decoded any
		if err := dec.Decode(&decoded); err != nil {
			return nil, validationFault(filePath, "", fmt.Sprintf("invalid JSON syntax in %s: %v", filePath, err))
		}
		var trailing any
		if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
			return nil, validationFault(filePath, "", fmt.Sprintf("trailing JSON tokens in %s", filePath))
		}
		obj, ok := decoded.(map[string]any)
		if !ok {
			return nil, validationFault(filePath, "", fmt.Sprintf("top-level JSON value in %s must be an object", filePath))
		}
		root = obj
	}

	flat := make(map[string]any)
	strictInt := true
	if err := flattenAndValidateMap(filePath, "", root, carrier, strictInt, byKey, validPrefixes, otherPrefixes, flat); err != nil {
		return nil, err
	}
	return flat, nil
}

func deepestOtherSection(base string, node map[string]any, otherPrefixes map[string]bool) string {
	if len(node) == 1 {
		for k, v := range node {
			if sub, ok := v.(map[string]any); ok {
				next := joinKey(base, k)
				if otherPrefixes[next] {
					return deepestOtherSection(next, sub, otherPrefixes)
				}
			}
		}
	}
	return base
}

func flattenAndValidateMap(
	filePath string,
	prefix string,
	node map[string]any,
	carrier contract.ConfigCarrier,
	strictInt bool,
	byKey map[string]compiledSetting,
	validPrefixes map[string]bool,
	otherPrefixes map[string]bool,
	out map[string]any,
) error {
	for seg, rawVal := range node {
		if seg == "" || strings.Contains(seg, ".") {
			keyPath := joinKey(prefix, seg)
			return validationFault(filePath, keyPath, fmt.Sprintf("invalid key segment %q in %s", keyPath, filePath))
		}
		keyPath := joinKey(prefix, seg)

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

func marshalCarrierFile(
	carrier contract.ConfigCarrier,
	ordered []compiledSetting,
	persisted map[string]any,
) ([]byte, error) {
	nested := make(map[string]any)
	count := 0
	for _, entry := range ordered {
		if entry.desc.Carrier != carrier {
			continue
		}
		val, ok := persisted[entry.desc.Key]
		if !ok || valuesEqual(entry.desc.Kind, val, entry.desc.Default) {
			continue
		}
		insertNestedKey(nested, entry.desc.Key, serializeDiskValue(entry.desc.Kind, val))
		count++
	}

	switch carrier {
	case contract.CarrierPreferences:
		if count == 0 {
			return []byte(""), nil
		}
		return toml.Marshal(nested)
	case contract.CarrierTuning:
		if count == 0 {
			return []byte("{}\n"), nil
		}
		raw, err := json.MarshalIndent(nested, "", "  ")
		if err != nil {
			return nil, err
		}
		return append(raw, '\n'), nil
	default:
		return nil, fmt.Errorf("unsupported carrier %q", carrier)
	}
}

func insertNestedKey(root map[string]any, dottedKey string, val any) {
	parts := strings.Split(dottedKey, ".")
	curr := root
	for i, seg := range parts {
		if i == len(parts)-1 {
			curr[seg] = val
			return
		}
		next, ok := curr[seg].(map[string]any)
		if !ok {
			next = make(map[string]any)
			curr[seg] = next
		}
		curr = next
	}
}

func serializeDiskValue(kind contract.ConfigKind, val any) any {
	if kind == contract.KindList {
		src, _ := val.([]string)
		cp := make([]string, len(src))
		copy(cp, src)
		return cp
	}
	return val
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
