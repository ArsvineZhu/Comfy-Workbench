package dictionary

import (
	"bytes"
	"cmp"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

type customOverlay struct {
	list    []contract.CustomTagEntry
	indexed []indexedTag
	byTag   map[string]contract.CustomTagEntry
}

func (s *Service) customOverlay() customOverlay {
	s.customMu.RLock()
	defer s.customMu.RUnlock()
	return s.custom
}

func (s *Service) loadDiskCustomCSVOverlay() ([]contract.CustomTagEntry, error) {
	if s.dataDir == "" {
		return nil, nil
	}
	csvPath := filepath.Join(s.dataDir, "custom_tags.csv")
	if !contract.IsWithinRoot(s.dataDir, csvPath) {
		return nil, diag.NewFault(contract.ErrValidation, "custom overlay csv path escapes dataDir", nil)
	}
	st, err := os.Stat(csvPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	if maxBytes := s.maxOverlayCSVBytes(); maxBytes > 0 && st.Size() > maxBytes {
		return nil, diag.NewFault(contract.ErrValidation, "custom overlay csv exceeds dict.overlay.maxCsvBytes", map[string]any{"file": "custom_tags.csv", "sizeBytes": st.Size(), "maxCsvBytes": maxBytes})
	}
	raw, err := os.ReadFile(csvPath)
	if err != nil {
		return nil, err
	}
	return parseCustomOverlayCSV(raw)
}

func parseCustomOverlayCSV(raw []byte) ([]contract.CustomTagEntry, error) {
	r := csv.NewReader(bytes.NewReader(stripUTF8BOM(raw)))
	r.FieldsPerRecord = -1
	var items []contract.CustomTagEntry
	for lineNo := 1; ; lineNo++ {
		row, err := r.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, diag.Wrap(err, contract.ErrValidation, "invalid custom overlay csv row", map[string]any{"line": lineNo})
		}
		if len(row) == 0 || (lineNo == 1 && strings.EqualFold(strings.TrimSpace(row[0]), "tag")) {
			continue
		}
		tag := contract.CanonicalTagKey(row[0])
		if tag == "" {
			continue
		}
		entry := contract.CustomTagEntry{Tag: tag, Count: 1}
		if len(row) >= 2 {
			if cat, cErr := strconv.Atoi(strings.TrimSpace(row[1])); cErr == nil && cat >= 0 {
				entry.Category = cat
			}
		}
		if len(row) >= 0x03 {
			if cnt, nErr := strconv.Atoi(strings.TrimSpace(row[2])); nErr == nil && cnt >= 0 {
				entry.Count = cnt
			}
		}
		if len(row) >= 0x04 {
			for _, al := range strings.Split(row[0x03], ",") {
				if normAl := contract.CanonicalTagKey(al); normAl != "" && normAl != tag && !slices.Contains(entry.Aliases, normAl) {
					entry.Aliases = append(entry.Aliases, normAl)
				}
			}
		}
		if len(row) >= 0x05 {
			entry.Zh = strings.TrimSpace(row[0x04])
		}
		items = append(items, entry)
	}
	return items, nil
}

func (s *Service) reloadCustomTagsFromDB(ctx context.Context) error {
	csvItems, err := s.loadDiskCustomCSVOverlay()
	if err != nil {
		return err
	}
	var dbItems []contract.CustomTagEntry
	if s.db != nil {
		if err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
			rows, qErr := q.QueryContext(ctx, `SELECT tag, category, count, zh, aliases_json, whitelisted, updated_at FROM dictionary_custom_tags ORDER BY count DESC, tag ASC`)
			if qErr != nil {
				return qErr
			}
			defer func() { _ = rows.Close() }()
			for rows.Next() {
				var entry contract.CustomTagEntry
				var aliasesJSON string
				var updatedRaw string
				var whitelisted int
				if err := rows.Scan(&entry.Tag, &entry.Category, &entry.Count, &entry.Zh, &aliasesJSON, &whitelisted, &updatedRaw); err != nil {
					return err
				}
				if aliasesJSON != "" {
					_ = json.Unmarshal([]byte(aliasesJSON), &entry.Aliases)
				}
				entry.Whitelisted = whitelisted != 0
				entry.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedRaw)
				dbItems = append(dbItems, entry)
			}
			return rows.Err()
		}); err != nil {
			return err
		}
	}
	byTag := make(map[string]contract.CustomTagEntry, len(csvItems)+len(dbItems))
	loaded := make([]contract.CustomTagEntry, 0, len(csvItems)+len(dbItems))
	for _, ct := range dbItems {
		byTag[ct.Tag] = ct
		loaded = append(loaded, ct)
	}
	for _, ct := range csvItems {
		if _, exists := byTag[ct.Tag]; !exists {
			byTag[ct.Tag] = ct
			loaded = append(loaded, ct)
		}
	}
	indexed := make([]indexedTag, len(loaded))
	for i, ct := range loaded {
		rec := indexedTag{Tag: ct.Tag, Category: ct.Category, Count: ct.Count, Zh: ct.Zh, Aliases: ct.Aliases}
		hydrateIndexedTag(&rec)
		indexed[i] = rec
	}
	s.customMu.Lock()
	s.custom = customOverlay{list: loaded, indexed: indexed, byTag: byTag}
	s.customMu.Unlock()
	return nil
}

// ListCustomTags lists persisted custom tags and whitelisted entries matching an optional filter.
func (s *Service) ListCustomTags(ctx context.Context, query string, limit int) ([]contract.CustomTagEntry, error) {
	if err := s.reloadCustomTagsFromDB(ctx); err != nil {
		return nil, err
	}
	q := strings.ToLower(strings.TrimSpace(query))
	out := []contract.CustomTagEntry{}
	for _, item := range s.customOverlay().list {
		matchesAlias := slices.ContainsFunc(item.Aliases, func(al string) bool { return strings.Contains(al, q) })
		if q == "" || strings.Contains(item.Tag, q) || strings.Contains(strings.ToLower(item.Zh), q) || matchesAlias {
			out = append(out, item)
			if limit > 0 && len(out) >= limit {
				break
			}
		}
	}
	return out, nil
}

func (s *Service) requireCustomTagTarget(rawTag string) (string, contract.ResourceRef, error) {
	tag := contract.CanonicalTagKey(rawTag)
	if tag == "" {
		return "", contract.ResourceRef{}, diag.NewFault(contract.ErrValidation, "tag cannot be empty", nil)
	}
	if s.work == nil {
		return "", contract.ResourceRef{}, diag.NewFault(contract.ErrInternal, "work engine unavailable", nil)
	}
	return tag, contract.ResourceRef{Kind: contract.ResDictionary, ID: tag}, nil
}

// UpsertCustomTag inserts or updates a custom tag overlay row in SQLite via work.Engine.Change.
func (s *Service) UpsertCustomTag(ctx context.Context, in contract.CustomTagEntry) (contract.CustomTagEntry, error) {
	tag, resRef, err := s.requireCustomTagTarget(in.Tag)
	if err != nil {
		return contract.CustomTagEntry{}, err
	}
	in.Category = max(0, in.Category)
	in.Count = max(0, in.Count)
	var cleanAliases []string
	for _, al := range in.Aliases {
		if normAl := contract.CanonicalTagKey(al); normAl != "" && normAl != tag && !slices.Contains(cleanAliases, normAl) {
			cleanAliases = append(cleanAliases, normAl)
		}
	}
	aliasesBytes, err := json.Marshal(cleanAliases)
	if err != nil {
		return contract.CustomTagEntry{}, err
	}
	zh := strings.TrimSpace(in.Zh)
	if maxBytes := s.maxOverlayCSVBytes(); maxBytes > 0 && int64(len(tag)+len(zh)+len(aliasesBytes)) > maxBytes {
		return contract.CustomTagEntry{}, diag.NewFault(contract.ErrValidation, "custom tag entry exceeds dict.overlay.maxCsvBytes", map[string]any{"tag": tag, "maxCsvBytes": maxBytes})
	}
	now := time.Now().UTC()
	wlInt := 0
	if in.Whitelisted {
		wlInt = 1
	}
	if err := s.work.Change(ctx, func(c *work.Change) error {
		var existed int
		_ = c.Tx().QueryRowContext(ctx, `SELECT COUNT(*) FROM dictionary_custom_tags WHERE tag = ?`, tag).Scan(&existed)
		if _, execErr := c.Tx().ExecContext(
			ctx,
			`INSERT INTO dictionary_custom_tags (tag, category, count, zh, aliases_json, whitelisted, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(tag) DO UPDATE SET
			   category = excluded.category,
			   count = excluded.count,
			   zh = excluded.zh,
			   aliases_json = excluded.aliases_json,
			   whitelisted = excluded.whitelisted,
			   updated_at = excluded.updated_at`,
			tag, in.Category, in.Count, zh, string(aliasesBytes), wlInt, now.Format(time.RFC3339Nano),
		); execErr != nil {
			return execErr
		}
		action := "created"
		if existed > 0 {
			action = "updated"
		}
		c.Emit(
			contract.EventResourceChanged{Resource: resRef, Action: action},
			[]string{"dictionary", string(contract.AreaStudio)},
			&resRef,
			contract.SensMetadata,
		)
		return nil
	}); err != nil {
		return contract.CustomTagEntry{}, err
	}
	entry := contract.CustomTagEntry{
		Tag:         tag,
		Category:    in.Category,
		Count:       in.Count,
		Zh:          zh,
		Aliases:     cleanAliases,
		Whitelisted: in.Whitelisted,
		UpdatedAt:   now,
	}
	return entry, s.reloadCustomTagsFromDB(ctx)
}

// WhitelistTag marks a custom artist/trigger tag as whitelisted so prompt lint treats it as known.
func (s *Service) WhitelistTag(ctx context.Context, rawTag string, category int, zh string) (contract.CustomTagEntry, error) {
	if existing, ok := s.customOverlay().byTag[contract.CanonicalTagKey(rawTag)]; ok {
		existing.Whitelisted = true
		existing.Zh = cmp.Or(strings.TrimSpace(zh), existing.Zh)
		if category > 0 {
			existing.Category = category
		}
		return s.UpsertCustomTag(ctx, existing)
	}
	return s.UpsertCustomTag(ctx, contract.CustomTagEntry{
		Tag:         rawTag,
		Category:    category,
		Count:       1,
		Zh:          zh,
		Whitelisted: true,
	})
}

// DeleteCustomTag removes a custom tag overlay row from SQLite via work.Engine.Change.
func (s *Service) DeleteCustomTag(ctx context.Context, rawTag string) error {
	tag, resRef, err := s.requireCustomTagTarget(rawTag)
	if err != nil {
		return err
	}
	if err := s.work.Change(ctx, func(c *work.Change) error {
		res, execErr := c.Tx().ExecContext(ctx, `DELETE FROM dictionary_custom_tags WHERE tag = ?`, tag)
		if execErr != nil {
			return execErr
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return diag.NewFault(contract.ErrNotFound, "custom tag not found", map[string]any{"tag": tag})
		}
		c.Emit(
			contract.EventResourceChanged{Resource: resRef, Action: "updated"},
			[]string{"dictionary", string(contract.AreaStudio)},
			&resRef,
			contract.SensMetadata,
		)
		return nil
	}); err != nil {
		return err
	}
	return s.reloadCustomTagsFromDB(ctx)
}
