package assets

import (
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/work"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"time"
)

// Snapshotter returns an auth.Snapshotter capturing and restoring user tag state for ResAsset proposals.
func (s *Service) Snapshotter() auth.Snapshotter {
	return &assetTagSnapshotter{svc: s}
}

type assetTagSnapshotter struct {
	svc *Service
}

type assetSnapshotPayload struct {
	SHA256   string                  `json:"sha256"`
	UserTags []contract.AssetUserTag `json:"userTags"`
}

func (a *assetTagSnapshotter) Revision(ctx context.Context, id string) (string, error) {
	det, err := a.svc.GetAsset(ctx, id)
	if err != nil {
		return "", err
	}
	h := sha256.New()
	_, _ = h.Write([]byte(det.Summary.SHA256 + "|" + det.Summary.UpdatedAt.Format(time.RFC3339Nano)))
	for _, ut := range det.UserTags {
		_, _ = h.Write([]byte("|" + ut.Tag + ":" + ut.State))
	}
	return hex.EncodeToString(h.Sum(nil))[:0x10], nil
}

func (a *assetTagSnapshotter) Snapshot(ctx context.Context, id string) (json.RawMessage, error) {
	tv, err := a.svc.GetTags(ctx, id)
	if err != nil {
		return nil, err
	}
	return json.Marshal(assetSnapshotPayload{SHA256: tv.SHA256, UserTags: tv.UserTags})
}

func (a *assetTagSnapshotter) Restore(ctx context.Context, id string, snapshot json.RawMessage) error {
	var snap assetSnapshotPayload
	if err := json.Unmarshal(snapshot, &snap); err != nil {
		return err
	}
	sha := strings.ToLower(strings.TrimSpace(id))
	now := time.Now().UTC().Format(time.RFC3339Nano)
	return a.svc.work.Change(ctx, func(c *work.Change) error {
		if _, err := c.Tx().ExecContext(ctx, `DELETE FROM asset_tags WHERE sha256 = ? AND source = 'user'`, sha); err != nil {
			return err
		}
		for _, ut := range snap.UserTags {
			score := 0.0
			if ut.State == "added" {
				score = 1.0
			}
			if _, err := c.Tx().ExecContext(
				ctx,
				`INSERT INTO asset_tags (sha256, source, category, tag, score, state) VALUES (?, 'user', 'user', ?, ?, ?)`,
				sha, ut.Tag, score, ut.State,
			); err != nil {
				return err
			}
		}
		return touchAndEmitAssetUpdated(ctx, c, sha, now)
	})
}
