package training

import (
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

func (s *Service) Snapshotter() auth.Snapshotter {
	return &projectSnapshotter{svc: s}
}

type projectSnapshot struct {
	Preset          string         `json:"preset"`
	BaseModel       string         `json:"baseModel"`
	PredictionType  string         `json:"predictionType"`
	TriggerWord     string         `json:"triggerWord"`
	Revision        string         `json:"revision"`
	ConfigJSON      string         `json:"configJson"`
	CalibrationJSON string         `json:"calibrationJson"`
	RemoteStateJSON string         `json:"remoteStateJson"`
	CreatedAt       string         `json:"createdAt"`
	UpdatedAt       string         `json:"updatedAt"`
	Items           []snapshotItem `json:"items"`
}

type snapshotItem struct {
	SHA256          string `json:"sha256"`
	GroupFolder     string `json:"groupFolder"`
	CaptionOverride string `json:"captionOverride"`
	Excluded        int    `json:"excluded"`
	MaskRectsJSON   string `json:"maskRectsJson"`
	UpdatedAt       string `json:"updatedAt"`
}

type projectSnapshotter struct {
	svc *Service
}

func (p *projectSnapshotter) Revision(ctx context.Context, id string) (string, error) {
	var rev string
	err := p.svc.db.Read(ctx, func(rctx context.Context, q store.Querier) error {
		err := q.QueryRowContext(rctx, `SELECT revision FROM lora_projects WHERE name = ?`, id).Scan(&rev)
		if errors.Is(err, sql.ErrNoRows) {
			return diag.NewFault(contract.ErrNotFound, fmt.Sprintf("lora project %s not found", id), map[string]any{"projectName": id})
		}
		return err
	})
	return rev, err
}

func (p *projectSnapshotter) Snapshot(ctx context.Context, id string) (json.RawMessage, error) {
	var snap projectSnapshot
	err := p.svc.db.Read(ctx, func(rctx context.Context, q store.Querier) error {
		if err := q.QueryRowContext(rctx, `SELECT preset, base_model, prediction_type, trigger_word, revision, config_json, calibration_override_json, remote_state_json, created_at, updated_at FROM lora_projects WHERE name = ?`, id).Scan(
			&snap.Preset,
			&snap.BaseModel,
			&snap.PredictionType,
			&snap.TriggerWord,
			&snap.Revision,
			&snap.ConfigJSON,
			&snap.CalibrationJSON,
			&snap.RemoteStateJSON,
			&snap.CreatedAt,
			&snap.UpdatedAt,
		); err != nil {
			return err
		}
		rows, err := q.QueryContext(rctx, `SELECT sha256, group_folder, caption_override, excluded, mask_rects_json, updated_at FROM lora_project_items WHERE project_name = ? ORDER BY sha256 ASC`, id)
		if err != nil {
			return err
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var it snapshotItem
			if err := rows.Scan(&it.SHA256, &it.GroupFolder, &it.CaptionOverride, &it.Excluded, &it.MaskRectsJSON, &it.UpdatedAt); err != nil {
				return err
			}
			snap.Items = append(snap.Items, it)
		}
		return rows.Err()
	})
	if err != nil {
		return nil, err
	}
	return json.Marshal(snap)
}

func (p *projectSnapshotter) Restore(ctx context.Context, id string, raw json.RawMessage) error {
	var snap projectSnapshot
	if err := json.Unmarshal(raw, &snap); err != nil {
		return err
	}
	now := formatTS(time.Now().UTC())
	rev := nextRevision(id + now)
	return p.svc.work.Change(ctx, func(c *work.Change) error {
		if _, err := c.Tx().ExecContext(ctx, `UPDATE lora_projects SET preset = ?, base_model = ?, prediction_type = ?, trigger_word = ?, revision = ?, config_json = ?, calibration_override_json = ?, remote_state_json = ?, updated_at = ? WHERE name = ?`,
			snap.Preset, snap.BaseModel, snap.PredictionType, snap.TriggerWord, rev, snap.ConfigJSON, snap.CalibrationJSON, snap.RemoteStateJSON, now, id); err != nil {
			return err
		}
		if _, err := c.Tx().ExecContext(ctx, `DELETE FROM lora_project_items WHERE project_name = ?`, id); err != nil {
			return err
		}
		for _, it := range snap.Items {
			if _, err := c.Tx().ExecContext(ctx, `INSERT INTO lora_project_items (project_name, sha256, group_folder, caption_override, excluded, mask_rects_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
				id, it.SHA256, it.GroupFolder, it.CaptionOverride, it.Excluded, it.MaskRectsJSON, it.UpdatedAt); err != nil {
				return err
			}
		}
		return touchProjectTx(ctx, c, id, rev, now)
	})
}
