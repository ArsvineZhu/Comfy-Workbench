package workflows

import (
	"bytes"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"
)

const idRandBytes = 0x08

type PatchSceneTagsInput struct {
	CollectionID   string                 `json:"collectionId"`
	SceneID        string                 `json:"sceneId"`
	ExpectedRev    string                 `json:"expectedRevision,omitempty"`
	SectionTitle   string                 `json:"sectionTitle,omitempty"`
	AddPositive    []string               `json:"addPositive,omitempty"`
	RemovePositive []string               `json:"removePositive,omitempty"`
	AddNegative    []string               `json:"addNegative,omitempty"`
	RemoveNegative []string               `json:"removeNegative,omitempty"`
	WardrobeMode   *contract.WardrobeMode `json:"wardrobeMode,omitempty"`
	WardrobeTokens []string               `json:"wardrobeTokens,omitempty"`
}

func (s *Service) readDocRow(ctx context.Context, table, label, rawID string, dst any) (string, time.Time, time.Time, error) {
	cleanID := strings.TrimSpace(rawID)
	if cleanID == "" {
		return "", time.Time{}, time.Time{}, diag.NewFault(contract.ErrValidation, label+" id is required", nil)
	}
	var rev, payloadStr, createdStr, updatedStr string
	err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		qErr := q.QueryRowContext(ctx, `SELECT revision, payload_json, created_at, updated_at FROM `+table+` WHERE id = ?`, cleanID).Scan(&rev, &payloadStr, &createdStr, &updatedStr)
		if errors.Is(qErr, sql.ErrNoRows) {
			return diag.NewFault(contract.ErrNotFound, fmt.Sprintf("%s %s not found", label, cleanID), map[string]any{"id": cleanID})
		}
		return qErr
	})
	if err != nil {
		return "", time.Time{}, time.Time{}, err
	}
	return rev, parseTS(createdStr), parseTS(updatedStr), strictUnmarshalJSON([]byte(payloadStr), dst)
}

func (s *Service) ListPresets(ctx context.Context) ([]contract.StoredPreset, error) {
	out := []contract.StoredPreset{}
	err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		rows, err := q.QueryContext(ctx, `SELECT revision, payload_json, created_at, updated_at FROM workflow_presets ORDER BY updated_at DESC, id ASC`)
		if err != nil {
			return err
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var rev, payloadStr, cStr, uStr string
			if err := rows.Scan(&rev, &payloadStr, &cStr, &uStr); err != nil {
				return err
			}
			var p contract.PromptBasePreset
			if err := strictUnmarshalJSON([]byte(payloadStr), &p); err != nil {
				return err
			}
			out = append(out, contract.StoredPreset{Preset: normalizePreset(p), Revision: rev, CreatedAt: parseTS(cStr), UpdatedAt: parseTS(uStr)})
		}
		return rows.Err()
	})
	return out, err
}

func (s *Service) GetPreset(ctx context.Context, id string) (contract.StoredPreset, error) {
	var p contract.PromptBasePreset
	rev, cAt, uAt, err := s.readDocRow(ctx, "workflow_presets", "preset", id, &p)
	return contract.StoredPreset{Preset: normalizePreset(p), Revision: rev, CreatedAt: cAt, UpdatedAt: uAt}, err
}

func (s *Service) SavePreset(ctx context.Context, preset contract.PromptBasePreset, expectedRevision string) (contract.StoredPreset, error) {
	norm := normalizePreset(preset)
	if norm.Title == "" {
		return contract.StoredPreset{}, diag.NewFault(contract.ErrValidation, "preset title is required", nil)
	}
	raw, err := json.Marshal(norm)
	if err != nil {
		return contract.StoredPreset{}, diag.Wrap(err, contract.ErrValidation, "failed to serialize preset", nil)
	}
	rev, cAt, uAt, err := s.upsertDocRow(ctx, "workflow_presets", "preset", norm.ID, "preset:"+norm.ID, expectedRevision,
		func(tx *sql.Tx, r, now string) error {
			_, e := tx.ExecContext(ctx, `INSERT INTO workflow_presets (id, title, kind, revision, payload_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`, norm.ID, norm.Title, norm.Kind, r, string(raw), now, now)
			return e
		},
		func(tx *sql.Tx, r, now string) error {
			_, e := tx.ExecContext(ctx, `UPDATE workflow_presets SET title = ?, kind = ?, revision = ?, payload_json = ?, updated_at = ? WHERE id = ?`, norm.Title, norm.Kind, r, string(raw), now, norm.ID)
			return e
		})
	return contract.StoredPreset{Preset: norm, Revision: rev, CreatedAt: cAt, UpdatedAt: uAt}, err
}

func (s *Service) DeletePreset(ctx context.Context, id string) error {
	return s.deleteEntityByID(ctx, "workflow_presets", "preset", id, "preset:")
}

func (s *Service) ListCollections(ctx context.Context) ([]contract.CollectionSummary, error) {
	out := []contract.CollectionSummary{}
	err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		rows, err := q.QueryContext(ctx, `SELECT id, title, workflow_name, scene_count, character_lora, revision, updated_at FROM workflow_collections ORDER BY updated_at DESC, id ASC`)
		if err != nil {
			return err
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var item contract.CollectionSummary
			var uStr string
			if err := rows.Scan(&item.ID, &item.Title, &item.WorkflowName, &item.SceneCount, &item.CharacterLora, &item.Revision, &uStr); err != nil {
				return err
			}
			item.UpdatedAt = parseTS(uStr)
			out = append(out, item)
		}
		return rows.Err()
	})
	return out, err
}

func (s *Service) GetCollection(ctx context.Context, id string) (contract.StoredCollection, error) {
	var col contract.PromptCollection
	rev, cAt, uAt, err := s.readDocRow(ctx, "workflow_collections", "collection", id, &col)
	return contract.StoredCollection{Collection: normalizeCollection(col), Revision: rev, CreatedAt: cAt, UpdatedAt: uAt}, err
}

func (s *Service) LoadCollectionForBatch(ctx context.Context, collectionID string) (contract.PromptCollection, *contract.PromptBasePreset, error) {
	stored, err := s.GetCollection(ctx, collectionID)
	if err != nil {
		return contract.PromptCollection{}, nil, err
	}
	var presetPtr *contract.PromptBasePreset
	if sp, pErr := s.GetPreset(ctx, stored.Collection.BasePresetID); stored.Collection.BasePresetID != "" && pErr == nil {
		cp := sp.Preset
		presetPtr = &cp
	}
	return stored.Collection, presetPtr, nil
}

func (s *Service) SaveCollection(ctx context.Context, col contract.PromptCollection, expectedRevision string) (contract.StoredCollection, error) {
	norm := normalizeCollection(col)
	if norm.Title == "" {
		return contract.StoredCollection{}, diag.NewFault(contract.ErrValidation, "collection title is required", nil)
	}
	raw, err := json.Marshal(norm)
	if err != nil {
		return contract.StoredCollection{}, diag.Wrap(err, contract.ErrValidation, "failed to serialize collection", nil)
	}
	charLora := ""
	if norm.ModelBinding.CharacterLora != nil {
		charLora = norm.ModelBinding.CharacterLora.Name
	}
	rev, cAt, uAt, err := s.upsertDocRow(ctx, "workflow_collections", "collection", norm.ID, norm.ID, expectedRevision,
		func(tx *sql.Tx, r, now string) error {
			_, e := tx.ExecContext(ctx, `INSERT INTO workflow_collections (id, title, active_scene_id, workflow_name, scene_count, character_lora, revision, payload_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				norm.ID, norm.Title, norm.ActiveSceneID, norm.WorkflowName, len(norm.Scenes), charLora, r, string(raw), now, now)
			return e
		},
		func(tx *sql.Tx, r, now string) error {
			_, e := tx.ExecContext(ctx, `UPDATE workflow_collections SET title = ?, active_scene_id = ?, workflow_name = ?, scene_count = ?, character_lora = ?, revision = ?, payload_json = ?, updated_at = ? WHERE id = ?`,
				norm.Title, norm.ActiveSceneID, norm.WorkflowName, len(norm.Scenes), charLora, r, string(raw), now, norm.ID)
			return e
		})
	return contract.StoredCollection{Collection: norm, Revision: rev, CreatedAt: cAt, UpdatedAt: uAt}, err
}

func (s *Service) upsertDocRow(ctx context.Context, table, label, id, resID, expectedRev string, insFn, updFn func(*sql.Tx, string, string) error) (string, time.Time, time.Time, error) {
	now := time.Now().UTC()
	nextRev := mintRevision()
	nowStr := formatTS(now)
	createdAt := now
	res := contract.ResourceRef{Kind: contract.ResCollection, ID: resID}
	err := s.work.Change(ctx, func(c *work.Change) error {
		var curRev, createdStr string
		qErr := c.Tx().QueryRowContext(ctx, `SELECT revision, created_at FROM `+table+` WHERE id = ?`, id).Scan(&curRev, &createdStr)
		if errors.Is(qErr, sql.ErrNoRows) {
			if strings.TrimSpace(expectedRev) != "" {
				return diag.NewFault(contract.ErrConflict, label+" does not exist for expected revision", map[string]any{"id": id})
			}
			if err := insFn(c.Tx(), nextRev, nowStr); err != nil {
				return err
			}
			c.Emit(contract.EventResourceChanged{Resource: res, Action: "created"}, []string{"studio", "workflows"}, &res, contract.SensMetadata)
			return nil
		}
		if qErr != nil {
			return qErr
		}
		if exp := strings.TrimSpace(expectedRev); exp != "" && exp != curRev {
			return diag.NewFault(contract.ErrConflict, label+" revision conflict", map[string]any{"id": id, "expectedRevision": exp, "currentRevision": curRev})
		}
		if err := updFn(c.Tx(), nextRev, nowStr); err != nil {
			return err
		}
		createdAt = parseTS(createdStr)
		c.Emit(contract.EventResourceChanged{Resource: res, Action: "updated"}, []string{"studio", "workflows"}, &res, contract.SensMetadata)
		return nil
	})
	return nextRev, createdAt, now, err
}

func (s *Service) DeleteCollection(ctx context.Context, id string) error {
	return s.deleteEntityByID(ctx, "workflow_collections", "collection", id, "")
}

func (s *Service) deleteEntityByID(ctx context.Context, table, label, rawID, refPrefix string) error {
	cleanID := strings.TrimSpace(rawID)
	if cleanID == "" {
		return diag.NewFault(contract.ErrValidation, label+" id is required", nil)
	}
	return s.work.Change(ctx, func(c *work.Change) error {
		resExec, err := c.Tx().ExecContext(ctx, `DELETE FROM `+table+` WHERE id = ?`, cleanID)
		if err != nil {
			return err
		}
		if n, _ := resExec.RowsAffected(); n == 0 {
			return diag.NewFault(contract.ErrNotFound, fmt.Sprintf("%s %s not found", label, cleanID), map[string]any{"id": cleanID})
		}
		res := contract.ResourceRef{Kind: contract.ResCollection, ID: refPrefix + cleanID}
		c.Emit(contract.EventResourceDeleted{Resource: res}, []string{"studio", "workflows"}, &res, contract.SensMetadata)
		return nil
	})
}

func (s *Service) ExportCollections(ctx context.Context, collectionIDs []string) (contract.CollectionBundle, error) {
	if len(collectionIDs) == 0 {
		summaries, err := s.ListCollections(ctx)
		if err != nil {
			return contract.CollectionBundle{}, err
		}
		for _, sum := range summaries {
			collectionIDs = append(collectionIDs, sum.ID)
		}
	}
	collections := make([]contract.PromptCollection, 0, len(collectionIDs))
	presetIDs := make(map[string]bool)
	for _, id := range collectionIDs {
		stored, err := s.GetCollection(ctx, id)
		if err != nil {
			return contract.CollectionBundle{}, err
		}
		collections = append(collections, stored.Collection)
		if stored.Collection.BasePresetID != "" {
			presetIDs[stored.Collection.BasePresetID] = true
		}
	}
	var presets []contract.PromptBasePreset
	for pid := range presetIDs {
		if sp, err := s.GetPreset(ctx, pid); err == nil {
			presets = append(presets, sp.Preset)
		}
	}
	return contract.CollectionBundle{Collections: collections, Presets: presets}, nil
}

func (s *Service) ImportCollections(ctx context.Context, rawBundle json.RawMessage) ([]contract.StoredCollection, error) {
	var bundle contract.CollectionBundle
	if err := strictUnmarshalJSON(rawBundle, &bundle); err != nil {
		return nil, err
	}
	if len(bundle.Collections) == 0 && len(bundle.Presets) == 0 {
		return nil, diag.NewFault(contract.ErrValidation, "import bundle contains no collections or presets", nil)
	}
	for _, p := range bundle.Presets {
		if _, err := s.SavePreset(ctx, p, ""); err != nil {
			return nil, err
		}
	}
	saved := make([]contract.StoredCollection, 0, len(bundle.Collections))
	for _, col := range bundle.Collections {
		sc, err := s.SaveCollection(ctx, col, "")
		if err != nil {
			return nil, err
		}
		saved = append(saved, sc)
	}
	return saved, nil
}

func (s *Service) PatchSceneTags(ctx context.Context, in PatchSceneTagsInput) (contract.StoredCollection, error) {
	stored, err := s.GetCollection(ctx, in.CollectionID)
	if err != nil {
		return contract.StoredCollection{}, err
	}
	if exp := strings.TrimSpace(in.ExpectedRev); exp != "" && exp != stored.Revision {
		return contract.StoredCollection{}, diag.NewFault(contract.ErrConflict, "collection revision conflict", map[string]any{"id": in.CollectionID, "expectedRevision": exp, "currentRevision": stored.Revision})
	}
	col := stored.Collection
	targetScene := firstStr(in.SceneID, col.ActiveSceneID)
	sceneIdx := -1
	for i := range col.Scenes {
		if col.Scenes[i].ID == targetScene {
			sceneIdx = i
			break
		}
	}
	if sceneIdx < 0 {
		return contract.StoredCollection{}, diag.NewFault(contract.ErrNotFound, "target scene not found in collection", map[string]any{"collectionId": in.CollectionID, "sceneId": targetScene})
	}
	scene := col.Scenes[sceneIdx]
	if len(in.RemovePositive) > 0 {
		rmSet := toNormKeySet(in.RemovePositive)
		for sIdx := range scene.Sections {
			scene.Sections[sIdx].Tokens = filterOutTokens(scene.Sections[sIdx].Tokens, rmSet)
		}
	}
	if len(in.AddPositive) > 0 {
		secIdx := findOrCreateSection(&scene, firstStr(in.SectionTitle, "Main"), strings.TrimSpace(in.SectionTitle) == "")
		existing := make(map[string]bool)
		for _, sec := range scene.Sections {
			for _, tok := range sec.Tokens {
				existing[contract.CanonicalTagKey(tok.Raw)] = true
			}
		}
		scene.Sections[secIdx].Tokens = appendUniqueTokens(scene.Sections[secIdx].Tokens, in.AddPositive, existing)
	}
	if len(in.RemoveNegative) > 0 {
		scene.Negative = filterOutTokens(scene.Negative, toNormKeySet(in.RemoveNegative))
	}
	if len(in.AddNegative) > 0 {
		existingNeg := make(map[string]bool, len(scene.Negative))
		for _, tok := range scene.Negative {
			existingNeg[contract.CanonicalTagKey(tok.Raw)] = true
		}
		scene.Negative = appendUniqueTokens(scene.Negative, in.AddNegative, existingNeg)
	}
	if in.WardrobeMode != nil {
		scene.Override.WardrobeMode = *in.WardrobeMode
	}
	if in.WardrobeTokens != nil {
		scene.Override.WardrobeTokens = appendUniqueTokens(nil, in.WardrobeTokens, map[string]bool{})
	}
	col.Scenes[sceneIdx] = scene
	return s.SaveCollection(ctx, col, stored.Revision)
}

func toNormKeySet(tags []string) map[string]bool {
	m := make(map[string]bool, len(tags))
	for _, r := range tags {
		m[contract.CanonicalTagKey(r)] = true
	}
	return m
}

func filterOutTokens(tokens []contract.TagToken, rmSet map[string]bool) []contract.TagToken {
	kept := make([]contract.TagToken, 0, len(tokens))
	for _, tok := range tokens {
		if !rmSet[contract.CanonicalTagKey(tok.Raw)] {
			kept = append(kept, tok)
		}
	}
	return kept
}

func appendUniqueTokens(dst []contract.TagToken, rawTags []string, existing map[string]bool) []contract.TagToken {
	if dst == nil {
		dst = []contract.TagToken{}
	}
	for _, rawTag := range rawTags {
		trimmed := strings.TrimSpace(rawTag)
		if key := contract.CanonicalTagKey(trimmed); trimmed != "" && !existing[key] {
			existing[key] = true
			dst = append(dst, contract.TagToken{ID: mintEntityID("tok"), Raw: trimmed, Enabled: true})
		}
	}
	return dst
}

func findOrCreateSection(scene *contract.PromptScene, secTitle string, allowFirst bool) int {
	for i := range scene.Sections {
		if strings.EqualFold(scene.Sections[i].Title, secTitle) {
			return i
		}
	}
	if allowFirst && len(scene.Sections) > 0 {
		return 0
	}
	scene.Sections = append(scene.Sections, contract.TagSection{ID: mintEntityID("sec"), Title: secTitle, Tokens: []contract.TagToken{}})
	return len(scene.Sections) - 1
}

func strictUnmarshalJSON(raw []byte, dst any) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return diag.NewFault(contract.ErrValidation, "empty json payload", nil)
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return diag.Wrap(err, contract.ErrValidation, fmt.Sprintf("strict json validation failed: %v", err), nil)
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return diag.NewFault(contract.ErrValidation, "unexpected trailing content after json document", nil)
	}
	return nil
}

func normalizePreset(p contract.PromptBasePreset) contract.PromptBasePreset {
	p.ID, p.Title, p.Kind = firstStr(p.ID, mintEntityID("prs")), strings.TrimSpace(p.Title), firstStr(p.Kind, "prompt-ide.preset")
	p.StyleTokens, p.NegativeTokens = ensureTokenIDs(p.StyleTokens), ensureTokenIDs(p.NegativeTokens)
	return p
}

func normalizeCollection(c contract.PromptCollection) contract.PromptCollection {
	c.ID, c.Title, c.Kind = firstStr(c.ID, mintEntityID("col")), strings.TrimSpace(c.Title), firstStr(c.Kind, "prompt-ide.collection")
	c.Shared.Triggers, c.Shared.Style = ensureTokenIDs(c.Shared.Triggers), ensureTokenIDs(c.Shared.Style)
	c.Shared.Character, c.Shared.Wardrobe, c.Shared.Negative = ensureTokenIDs(c.Shared.Character), ensureTokenIDs(c.Shared.Wardrobe), ensureTokenIDs(c.Shared.Negative)
	if len(c.Scenes) == 0 {
		c.Scenes = []contract.PromptScene{{ID: mintEntityID("scn"), Title: "Scene 1"}}
	}
	for i := range c.Scenes {
		sc := &c.Scenes[i]
		sc.ID, sc.Title = firstStr(sc.ID, mintEntityID("scn")), firstStr(sc.Title, fmt.Sprintf("Scene %d", i+1))
		if sc.Override.WardrobeMode == "" {
			sc.Override.WardrobeMode = contract.WardrobeInherit
		}
		sc.Override.WardrobeTokens, sc.Negative = ensureTokenIDs(sc.Override.WardrobeTokens), ensureTokenIDs(sc.Negative)
		if sc.Override.SuppressedTokenIDs == nil {
			sc.Override.SuppressedTokenIDs = []string{}
		}
		if sc.Sections == nil {
			sc.Sections = []contract.TagSection{}
		}
		for j := range sc.Sections {
			sc.Sections[j].ID, sc.Sections[j].Tokens = firstStr(sc.Sections[j].ID, mintEntityID("sec")), ensureTokenIDs(sc.Sections[j].Tokens)
		}
	}
	c.ActiveSceneID = firstStr(c.ActiveSceneID, c.Scenes[0].ID)
	return c
}

func ensureTokenIDs(in []contract.TagToken) []contract.TagToken {
	out := make([]contract.TagToken, len(in))
	for i, t := range in {
		t.ID, t.Raw = firstStr(t.ID, mintEntityID("tok")), strings.TrimSpace(t.Raw)
		out[i] = t
	}
	return out
}

func mintRevision() string { return mintEntityID("rev") }

func mintEntityID(prefix string) string {
	var b [idRandBytes]byte
	_, _ = rand.Read(b[:])
	return prefix + "_" + hex.EncodeToString(b[:])
}

func formatTS(t time.Time) string { return t.UTC().Format(time.RFC3339Nano) }

func parseTS(s string) time.Time {
	t, _ := time.Parse(time.RFC3339Nano, s)
	return t
}
