package training

import (
	"bytes"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/work"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"image"
	"image/jpeg"
	"image/png"
	"os"
	"strings"
	"time"
)

type rawProjectItem struct {
	sha256          string
	groupFolder     string
	captionOverride string
	maskRectsJSON   string
	excluded        bool
}

func (s *Service) resolveImagePath(ctx context.Context, sha string) (string, error) {
	sha = strings.ToLower(strings.TrimSpace(sha))
	if s.deps.Assets != nil {
		if p, err := s.deps.Assets.ResolveBlobPath(ctx, sha); err == nil && p != "" {
			if st, statErr := os.Stat(p); statErr == nil && !st.IsDir() {
				return p, nil
			}
		}
	}
	if s.blobs != nil {
		p, err := s.blobs.Path(sha)
		if err != nil {
			return "", err
		}
		if st, statErr := os.Stat(p); statErr == nil && !st.IsDir() {
			return p, nil
		}
		return "", diag.NewFault(contract.ErrNotFound, "dataset asset blob not found", map[string]any{"sha256": sha})
	}
	return "", diag.NewFault(contract.ErrNotFound, "blob store unavailable", map[string]any{"sha256": sha})
}

func readImageDimensions(imgPath string) (int, int) {
	raw, err := os.ReadFile(imgPath)
	if err != nil {
		return 0, 0
	}
	if isPNGHeader(raw) {
		if cfg, err := png.DecodeConfig(bytes.NewReader(raw)); err == nil {
			return cfg.Width, cfg.Height
		}
	}
	if len(raw) >= 2 && raw[0] == 0xff && raw[1] == 0xd8 {
		if cfg, err := jpeg.DecodeConfig(bytes.NewReader(raw)); err == nil {
			return cfg.Width, cfg.Height
		}
	}
	if cfg, _, err := image.DecodeConfig(bytes.NewReader(raw)); err == nil {
		return cfg.Width, cfg.Height
	}
	return 0, 0
}

func (s *Service) BatchUpsertItems(ctx context.Context, access auth.Access, in contract.LoraBatchUpsertItemsInput) (contract.LoraProjectDetail, error) {
	name := strings.TrimSpace(in.ProjectName)
	if _, err := s.GetProject(ctx, access, name); err != nil {
		return contract.LoraProjectDetail{}, err
	}
	now := formatTS(time.Now().UTC())
	rev := nextRevision(name + now)
	if err := s.work.Change(ctx, func(c *work.Change) error {
		for _, seed := range in.Items {
			sha := strings.ToLower(strings.TrimSpace(seed.SHA256))
			if sha == "" {
				return diag.NewFault(contract.ErrValidation, "item sha256 cannot be empty", nil)
			}
			folder := strings.TrimSpace(seed.GroupFolder)
			if folder == "" {
				folder = "default"
			}
			if folder == "." || folder == ".." || strings.Contains(folder, "..") || strings.ContainsAny(folder, `/\:`) {
				return diag.NewFault(contract.ErrValidation, "groupFolder cannot contain path separators or traversal tokens", map[string]any{"groupFolder": folder})
			}
			masks := seed.MaskRects
			if masks == nil {
				masks = []contract.WatermarkRect{}
			}
			maskBytes, err := json.Marshal(masks)
			if err != nil {
				return err
			}
			excl := 0
			if seed.Excluded {
				excl = 1
			}
			if _, err := c.Tx().ExecContext(ctx, `INSERT INTO lora_project_items (project_name, sha256, group_folder, caption_override, excluded, mask_rects_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(project_name, sha256) DO UPDATE SET group_folder = excluded.group_folder, caption_override = excluded.caption_override, excluded = excluded.excluded, mask_rects_json = excluded.mask_rects_json, updated_at = excluded.updated_at`,
				name, sha, folder, strings.TrimSpace(seed.CaptionOverride), excl, string(maskBytes), now); err != nil {
				return err
			}
		}
		return touchProjectTx(ctx, c, name, rev, now)
	}); err != nil {
		return contract.LoraProjectDetail{}, err
	}
	return s.GetProject(ctx, access, name)
}

func (s *Service) UpdateItem(ctx context.Context, access auth.Access, in contract.LoraUpdateItemInput) (contract.LoraProjectDetail, error) {
	name := strings.TrimSpace(in.ProjectName)
	sha := strings.ToLower(strings.TrimSpace(in.SHA256))
	if name == "" || sha == "" {
		return contract.LoraProjectDetail{}, diag.NewFault(contract.ErrValidation, "projectName and sha256 are required", nil)
	}
	now := formatTS(time.Now().UTC())
	rev := nextRevision(name + sha + now)
	if err := s.work.Change(ctx, func(c *work.Change) error {
		var folder string
		var caption string
		var masksRaw string
		var exclInt int
		err := c.Tx().QueryRowContext(ctx, `SELECT group_folder, caption_override, excluded, mask_rects_json FROM lora_project_items WHERE project_name = ? AND sha256 = ?`,
			name, sha).Scan(&folder, &caption, &exclInt, &masksRaw)
		if errors.Is(err, sql.ErrNoRows) {
			return diag.NewFault(contract.ErrNotFound, "project item not found", map[string]any{"projectName": name, "sha256": sha})
		}
		if err != nil {
			return err
		}
		if in.GroupFolder != nil {
			folder = strings.TrimSpace(*in.GroupFolder)
			if folder == "" {
				folder = "default"
			}
			if folder == "." || folder == ".." || strings.Contains(folder, "..") || strings.ContainsAny(folder, `/\:`) {
				return diag.NewFault(contract.ErrValidation, "groupFolder cannot contain path separators or traversal tokens", map[string]any{"groupFolder": folder})
			}
		}
		if in.CaptionOverride != nil {
			caption = strings.TrimSpace(*in.CaptionOverride)
		}
		if in.Excluded != nil {
			exclInt = 0
			if *in.Excluded {
				exclInt = 1
			}
		}
		if in.ReplaceMasks || in.MaskRects != nil {
			masks := in.MaskRects
			if masks == nil {
				masks = []contract.WatermarkRect{}
			}
			b, mErr := json.Marshal(masks)
			if mErr != nil {
				return mErr
			}
			masksRaw = string(b)
		}
		if _, err := c.Tx().ExecContext(ctx, `UPDATE lora_project_items SET group_folder = ?, caption_override = ?, excluded = ?, mask_rects_json = ?, updated_at = ? WHERE project_name = ? AND sha256 = ?`,
			folder, caption, exclInt, masksRaw, now, name, sha); err != nil {
			return err
		}
		return touchProjectTx(ctx, c, name, rev, now)
	}); err != nil {
		return contract.LoraProjectDetail{}, err
	}
	return s.GetProject(ctx, access, name)
}

func (s *Service) BatchTagItems(ctx context.Context, access auth.Access, in contract.LoraBatchTagInput) (contract.LoraProjectDetail, error) {
	detail, err := s.GetProject(ctx, access, in.ProjectName)
	if err != nil {
		return contract.LoraProjectDetail{}, err
	}
	targetSet := map[string]bool{}
	removeSet := map[string]bool{}
	for _, sVal := range in.SHA256s {
		if clean := strings.ToLower(strings.TrimSpace(sVal)); clean != "" {
			targetSet[clean] = true
		}
	}
	for _, rm := range in.RemoveTags {
		if norm := normalizeTagToken(rm); norm != "" {
			removeSet[norm] = true
		}
	}
	repFrom := normalizeTagToken(in.ReplaceFrom)
	repTo := strings.TrimSpace(in.ReplaceTo)
	now := formatTS(time.Now().UTC())
	rev := nextRevision(detail.Summary.Name + now)
	if err := s.work.Change(ctx, func(c *work.Change) error {
		for _, item := range detail.Items {
			if len(targetSet) > 0 && !targetSet[item.SHA256] {
				continue
			}
			seen := map[string]bool{}
			var next []string
			for _, tok := range itemCaptionTokens(item) {
				norm := normalizeTagToken(tok)
				if norm == "" || removeSet[norm] {
					continue
				}
				if repFrom != "" && norm == repFrom {
					if repTo == "" {
						continue
					}
					tok = repTo
					norm = normalizeTagToken(repTo)
				}
				if !seen[norm] {
					seen[norm] = true
					next = append(next, strings.TrimSpace(tok))
				}
			}
			for _, add := range in.AddTags {
				if norm := normalizeTagToken(add); norm != "" && !seen[norm] {
					seen[norm] = true
					next = append(next, strings.TrimSpace(add))
				}
			}
			if _, err := c.Tx().ExecContext(ctx, `UPDATE lora_project_items SET caption_override = ?, updated_at = ? WHERE project_name = ? AND sha256 = ?`,
				strings.Join(next, ", "), now, detail.Summary.Name, item.SHA256); err != nil {
				return err
			}
		}
		return touchProjectTx(ctx, c, detail.Summary.Name, rev, now)
	}); err != nil {
		return contract.LoraProjectDetail{}, err
	}
	return s.GetProject(ctx, access, detail.Summary.Name)
}

func (s *Service) DeleteItems(ctx context.Context, access auth.Access, in contract.LoraDeleteItemsInput) (contract.LoraProjectDetail, error) {
	name := strings.TrimSpace(in.ProjectName)
	if _, err := s.GetProject(ctx, access, name); err != nil {
		return contract.LoraProjectDetail{}, err
	}
	now := formatTS(time.Now().UTC())
	rev := nextRevision(name + now)
	if err := s.work.Change(ctx, func(c *work.Change) error {
		for _, rawSHA := range in.SHA256s {
			if sha := strings.ToLower(strings.TrimSpace(rawSHA)); sha != "" {
				if _, err := c.Tx().ExecContext(ctx, `DELETE FROM lora_project_items WHERE project_name = ? AND sha256 = ?`, name, sha); err != nil {
					return err
				}
			}
		}
		return touchProjectTx(ctx, c, name, rev, now)
	}); err != nil {
		return contract.LoraProjectDetail{}, err
	}
	return s.GetProject(ctx, access, name)
}

func (s *Service) activeProjectSHAs(ctx context.Context, access auth.Access, projectName string) ([]string, error) {
	detail, err := s.GetProject(ctx, access, projectName)
	if err != nil {
		return nil, err
	}
	if s.deps.Vision == nil {
		return nil, diag.NewFault(contract.ErrWorkerUnavailable, "vision port unavailable", nil)
	}
	var shas []string
	for _, it := range detail.Items {
		if !it.Excluded {
			shas = append(shas, it.SHA256)
		}
	}
	return shas, nil
}

func (s *Service) AutoTagProject(ctx context.Context, access auth.Access, projectName string) (contract.LoraProjectDetail, error) {
	shas, err := s.activeProjectSHAs(ctx, access, projectName)
	if err != nil {
		return contract.LoraProjectDetail{}, err
	}
	if err := s.deps.Vision.AnalyzeBatch(ctx, shas, true); err != nil {
		return contract.LoraProjectDetail{}, err
	}
	return s.GetProject(ctx, access, projectName)
}

func (s *Service) ScanProjectWatermarks(ctx context.Context, access auth.Access, projectName string) (contract.LoraProjectDetail, error) {
	shas, err := s.activeProjectSHAs(ctx, access, projectName)
	if err != nil {
		return contract.LoraProjectDetail{}, err
	}
	if err := s.deps.Vision.DetectWatermarksBatch(ctx, shas, true); err != nil {
		return contract.LoraProjectDetail{}, err
	}
	return s.GetProject(ctx, access, projectName)
}
