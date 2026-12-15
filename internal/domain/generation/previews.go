package generation

import (
	"bytes"
	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"context"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
)

const maxEphemeralPreviews = 1 << 4

type ephemeralPreviewEntry struct {
	runID    string
	token    string
	mimeType string
	data     []byte
}

// StorePreview stores an ephemeral in-memory live sampling preview frame bounded to 16 active runs without touching SQLite or blobs.
func (s *Service) StorePreview(runID string, seq int, mimeType string, data []byte) string {
	cleanRunID := strings.TrimSpace(runID)
	if cleanRunID == "" || len(data) == 0 {
		return ""
	}
	if seq <= 0 {
		seq = 1
	}
	mt := strings.TrimSpace(mimeType)
	if mt == "" {
		mt = http.DetectContentType(data)
	}
	token := fmt.Sprintf("preview-%s-%d", cleanRunID, seq)
	buf := append([]byte(nil), data...)

	s.previewMu.Lock()
	defer s.previewMu.Unlock()
	if idx := slices.Index(s.previewOrder, cleanRunID); idx >= 0 {
		s.previewOrder = slices.Delete(s.previewOrder, idx, idx+1)
	}
	s.previewOrder = append(s.previewOrder, cleanRunID)
	s.previews[cleanRunID] = ephemeralPreviewEntry{
		runID:    cleanRunID,
		token:    token,
		mimeType: mt,
		data:     buf,
	}
	for len(s.previewOrder) > maxEphemeralPreviews {
		oldest := s.previewOrder[0]
		s.previewOrder = s.previewOrder[1:]
		delete(s.previews, oldest)
	}
	return token
}

// ClearPreview evicts any ephemeral preview frame associated with runID once the run terminates.
func (s *Service) ClearPreview(runID string) {
	cleanRunID := strings.TrimSpace(runID)
	if cleanRunID == "" {
		return
	}
	s.previewMu.Lock()
	delete(s.previews, cleanRunID)
	if idx := slices.Index(s.previewOrder, cleanRunID); idx >= 0 {
		s.previewOrder = slices.Delete(s.previewOrder, idx, idx+1)
	}
	s.previewMu.Unlock()
}

// ReadPreviewStream serves an active ephemeral live preview frame with fail-closed unverified image sensitivity.
func (s *Service) ReadPreviewStream(_ context.Context, _ contract.MediaVariant, rawToken string) (*catalog.MediaStream, error) {
	clean := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(rawToken), "preview:"))
	if clean == "" || strings.Contains(clean, "..") || strings.ContainsAny(clean, `/\`) {
		return nil, diag.NewFault(contract.ErrNotFound, "ephemeral preview not found", map[string]any{"token": rawToken})
	}
	s.previewMu.RLock()
	var matched *ephemeralPreviewEntry
	for i := len(s.previewOrder) - 1; i >= 0; i-- {
		runID := s.previewOrder[i]
		entry, ok := s.previews[runID]
		if !ok {
			continue
		}
		if clean == entry.token || clean == entry.runID || strings.HasPrefix(clean, "preview-"+entry.runID+"-") || strings.HasPrefix(clean, entry.runID+"-") {
			cp := entry
			matched = &cp
			break
		}
	}
	s.previewMu.RUnlock()

	if matched == nil || len(matched.data) == 0 {
		return nil, diag.NewFault(contract.ErrNotFound, "ephemeral preview not found", map[string]any{"token": rawToken})
	}
	resRef := contract.ResourceRef{Kind: contract.ResRun, ID: matched.runID}
	return &catalog.MediaStream{
		Reader:      io.NopCloser(bytes.NewReader(matched.data)),
		MimeType:    matched.mimeType,
		Area:        contract.AreaRuns,
		Resource:    &resRef,
		Sensitivity: contract.SensSensitiveImage,
	}, nil
}
