package models

import (
	"cmp"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/work"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

var modelFileExts = []string{".safetensors", ".ckpt", ".pt", ".pth", ".onnx", ".bin"}

func hasParentTraversal(raw string) bool {
	for _, seg := range strings.FieldsFunc(filepath.ToSlash(raw), func(r rune) bool { return r == '/' }) {
		if seg == ".." {
			return true
		}
	}
	return false
}

func evalExistingAncestor(absTarget string) (string, error) {
	cur := absTarget
	var tail []string
	for {
		if _, err := os.Lstat(cur); err == nil {
			resolved, rErr := filepath.EvalSymlinks(cur)
			if rErr != nil {
				return "", rErr
			}
			for i := len(tail) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, tail[i])
			}
			return resolved, nil
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return absTarget, nil
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}
}

func isWithinManagedRoot(root, candidate string) bool {
	if strings.TrimSpace(root) == "" {
		return false
	}
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return false
	}
	if realR, rErr := evalExistingAncestor(absRoot); rErr == nil {
		absRoot = realR
	}
	absCand, err := filepath.Abs(candidate)
	if err != nil {
		return false
	}
	realCand, err := evalExistingAncestor(absCand)
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(absRoot, realCand)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func (s *Service) validateManagedModelPath(candidate string) (string, error) {
	clean := strings.TrimSpace(candidate)
	if clean == "" || hasParentTraversal(clean) {
		return "", diag.NewFault(contract.ErrValidation, "invalid model filesystem path", map[string]any{"path": candidate})
	}
	absCand, err := filepath.Abs(clean)
	if err != nil {
		return "", diag.Wrap(err, contract.ErrValidation, "invalid model filesystem path", map[string]any{"path": candidate})
	}
	if !isWithinManagedRoot(s.comfyRoot, absCand) && !isWithinManagedRoot(s.visionDir, absCand) {
		return "", diag.NewFault(contract.ErrValidation, "model path escapes managed model directories", map[string]any{"path": candidate})
	}
	return absCand, nil
}

func (s *Service) resolveSafeModelDestPath(dest, saveAs string) (string, error) {
	cleanSave := strings.TrimSpace(saveAs)
	if cleanSave == "" || cleanSave == "." || cleanSave == ".." || strings.ContainsAny(cleanSave, `/\:`) || filepath.Base(cleanSave) != cleanSave {
		return "", diag.NewFault(contract.ErrValidation, "model saveAs must be a single safe filename", map[string]any{"saveAs": saveAs})
	}
	cleanDest := strings.TrimPrefix(strings.TrimSpace(filepath.ToSlash(dest)), "/")
	if cleanDest == "" || cleanDest == "." || hasParentTraversal(cleanDest) || strings.ContainsRune(cleanDest, ':') || filepath.IsAbs(dest) {
		return "", diag.NewFault(contract.ErrValidation, "model dest must be a clean relative directory path", map[string]any{"dest": dest})
	}
	joined := filepath.Join(s.comfyRoot, filepath.FromSlash(cleanDest), cleanSave)
	return s.validateManagedModelPath(joined)
}

func (s *Service) resolveModelDestPath(dest, saveAs string) string {
	return filepath.Join(s.comfyRoot, filepath.FromSlash(strings.TrimPrefix(filepath.ToSlash(dest), "/")), saveAs)
}

// ScanInventory scans local ComfyUI and vision model directories and reconciles model_entries.
func (s *Service) ScanInventory(ctx context.Context) ([]contract.ModelEntry, error) {
	entries, err := s.ListModels(ctx, "", "", false)
	if err != nil {
		return nil, err
	}
	knownPaths := make(map[string]bool, len(entries))
	type statusPatch struct {
		id        string
		localPath string
		installed int
		verified  int
		size      int64
	}
	var patches []statusPatch
	for _, e := range entries {
		cand := cmp.Or(e.LocalPath, s.resolveModelDestPath(e.Spec.Dest, e.Spec.SaveAs))
		knownPaths[filepath.Clean(cand)] = true
		if st, statErr := os.Stat(cand); statErr == nil && !st.IsDir() && isWithinManagedRoot(s.comfyRoot, cand) {
			patches = append(patches, statusPatch{
				id:        e.Spec.ID,
				installed: 1,
				verified:  boolToInt(e.Spec.Verified && (e.Spec.Bytes <= 0 || st.Size() == e.Spec.Bytes)),
				localPath: cand,
				size:      st.Size(),
			})
		} else if e.Spec.Installed || e.Spec.Verified {
			patches = append(patches, statusPatch{id: e.Spec.ID, size: e.Spec.Bytes})
		}
	}
	var discovered []contract.ModelEntry
	modelsRoot := filepath.Join(s.comfyRoot, "models")
	if st, statErr := os.Stat(modelsRoot); statErr == nil && st.IsDir() {
		_ = filepath.WalkDir(modelsRoot, func(path string, d fs.DirEntry, walkErr error) error {
			if dm, ok := s.discoverLocalModelEntry(modelsRoot, path, d, walkErr, knownPaths); ok {
				discovered = append(discovered, dm)
			}
			return nil
		})
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if err := s.work.Change(ctx, func(c *work.Change) error {
		for _, p := range patches {
			if _, uErr := c.Tx().ExecContext(
				ctx,
				`UPDATE model_entries SET installed = ?, verified = ?, local_path = ?, bytes = CASE WHEN bytes = 0 THEN ? ELSE bytes END, updated_at = ? WHERE id = ?`,
				p.installed, p.verified, p.localPath, p.size, now, p.id,
			); uErr != nil {
				return uErr
			}
		}
		for _, dm := range discovered {
			if _, iErr := c.Tx().ExecContext(
				ctx,
				`INSERT INTO model_entries (`+selectModelCols+`)
				 VALUES (?, ?, ?, ?, ?, ?, '', '', ?, '', 1, 0, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET
				   installed = 1,
				   bytes = excluded.bytes,
				   local_path = excluded.local_path,
				   updated_at = excluded.updated_at`,
				dm.Spec.ID, dm.Spec.Dest, dm.Spec.SaveAs, dm.Spec.Source, dm.Spec.Group, string(dm.Spec.Tier), dm.Spec.Bytes, dm.LocalPath, now,
			); iErr != nil {
				return iErr
			}
		}
		emitModelEvent(c, "inventory", contract.EventResourceChanged{
			Resource: contract.ResourceRef{Kind: resKindModel, ID: "inventory"},
			Action:   "updated",
		})
		return nil
	}); err != nil {
		return nil, err
	}
	return s.ListModels(ctx, "", "", false)
}

func (s *Service) discoverLocalModelEntry(modelsRoot, path string, d fs.DirEntry, walkErr error, knownPaths map[string]bool) (contract.ModelEntry, bool) {
	cleanP := filepath.Clean(path)
	if walkErr != nil || d.IsDir() || knownPaths[cleanP] || !slices.Contains(modelFileExts, strings.ToLower(filepath.Ext(d.Name()))) || !isWithinManagedRoot(modelsRoot, cleanP) {
		return contract.ModelEntry{}, false
	}
	info, iErr := os.Stat(cleanP)
	relFromComfy, rErr := filepath.Rel(s.comfyRoot, filepath.Dir(cleanP))
	if iErr != nil || info.IsDir() || rErr != nil {
		return contract.ModelEntry{}, false
	}
	destSlash := filepath.ToSlash(relFromComfy)
	return contract.ModelEntry{
		Spec: contract.ModelSpec{
			ID:        "local:" + strings.TrimPrefix(destSlash, "models/") + "/" + d.Name(),
			Dest:      destSlash,
			SaveAs:    d.Name(),
			Source:    "local",
			Group:     "local",
			Tier:      contract.TierOptionalExtra,
			Bytes:     info.Size(),
			Installed: true,
		},
		LocalPath: cleanP,
	}, true
}

// VerifyModel computes the SHA-256 digest of a model's local file and updates its verified state.
func (s *Service) VerifyModel(ctx context.Context, id string) (contract.ModelEntry, error) {
	entry, err := s.GetModel(ctx, id)
	if err != nil {
		return contract.ModelEntry{}, err
	}
	rawPath := entry.LocalPath
	if rawPath == "" {
		if rawPath, err = s.resolveSafeModelDestPath(entry.Spec.Dest, entry.Spec.SaveAs); err != nil {
			return contract.ModelEntry{}, err
		}
	}
	localPath, err := s.validateManagedModelPath(rawPath)
	if err != nil {
		return contract.ModelEntry{}, err
	}
	f, err := os.Open(localPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return contract.ModelEntry{}, diag.Wrap(err, contract.ErrNotFound, "local model file not found", map[string]any{"id": id, "path": localPath})
		}
		return contract.ModelEntry{}, err
	}
	hasher := sha256.New()
	size, copyErr := io.Copy(hasher, f)
	_ = f.Close()
	if copyErr != nil {
		return contract.ModelEntry{}, copyErr
	}
	actualSHA := hex.EncodeToString(hasher.Sum(nil))
	expectedSHA := strings.ToLower(strings.TrimSpace(entry.Spec.SHA256))
	verified := expectedSHA == "" || actualSHA == expectedSHA
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if err := s.work.Change(ctx, func(c *work.Change) error {
		if _, uErr := c.Tx().ExecContext(
			ctx,
			`UPDATE model_entries SET installed = 1, verified = ?, bytes = ?, sha256 = ?, local_path = ?, updated_at = ? WHERE id = ?`,
			boolToInt(verified), size, cmp.Or(expectedSHA, actualSHA), localPath, now, entry.Spec.ID,
		); uErr != nil {
			return uErr
		}
		emitModelEvent(c, entry.Spec.ID, contract.EventResourceChanged{
			Resource: contract.ResourceRef{Kind: resKindModel, ID: entry.Spec.ID},
			Action:   "updated",
		})
		return nil
	}); err != nil {
		return contract.ModelEntry{}, err
	}
	if !verified {
		return contract.ModelEntry{}, diag.NewFault(contract.ErrValidation, "model sha256 verification failed", map[string]any{"id": id, "expected": expectedSHA, "actual": actualSHA})
	}
	return s.GetModel(ctx, entry.Spec.ID)
}
