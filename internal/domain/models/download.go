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
	"fmt"
	"hash"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// EnqueueDownload validates and enqueues a background model download job on work.Engine.
func (s *Service) EnqueueDownload(ctx context.Context, callerID string, payload contract.ModelDownloadPayload) (contract.JobView, error) {
	payload.ID = strings.TrimSpace(payload.ID)
	if payload.ID == "" {
		return contract.JobView{}, diag.NewFault(contract.ErrValidation, "model id is required", nil)
	}
	if _, _, err := s.resolveDownloadTarget(ctx, payload); err != nil {
		return contract.JobView{}, err
	}
	if s.work == nil {
		return contract.JobView{}, diag.NewFault(contract.ErrInternal, "work engine unavailable", nil)
	}
	if activeJobs, lErr := s.work.List(ctx, nil, 0); lErr == nil {
		targetLabel := "models.download:" + payload.ID
		for _, j := range activeJobs {
			if j.Kind == contract.JobModelDownload &&
				(j.Status == contract.JobQueued || j.Status == contract.JobRunning) &&
				j.Label == targetLabel {
				return j, nil
			}
		}
	}
	resRef := contract.ResourceRef{Kind: contract.ResModel, ID: payload.ID}
	jobID, err := s.work.Enqueue(ctx, nil, work.EnqueueReq{
		Kind:     contract.JobModelDownload,
		Label:    "models.download:" + payload.ID,
		CallerID: cmp.Or(callerID, "owner"),
		Payload:  payload,
		Resource: &resRef,
	})
	if err != nil {
		return contract.JobView{}, err
	}
	return s.work.View(ctx, jobID)
}

func openDownloadPartFile(partPath string, resumed bool) (*os.File, hash.Hash, error) {
	hasher := sha256.New()
	if !resumed {
		f, err := os.OpenFile(partPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
		return f, hasher, err
	}
	f, err := os.OpenFile(partPath, os.O_RDWR, 0o600)
	if err != nil {
		return nil, nil, err
	}
	if _, err := io.Copy(hasher, f); err != nil {
		_ = f.Close()
		return nil, nil, err
	}
	if _, err := f.Seek(0, io.SeekEnd); err != nil {
		_ = f.Close()
		return nil, nil, err
	}
	return f, hasher, nil
}

func (s *Service) streamDownloadBody(ctx context.Context, job *work.Job, dst io.Writer, hasher hash.Hash, body io.Reader, spec contract.ModelSpec, resumeOffset, totalBytes int64) (int64, error) {
	progressBytes := int64(1 << 20)
	progressInterval := time.Duration(1<<0x1c) * time.Nanosecond
	if s.cfg != nil {
		tun := s.cfg.Tuning().External.Transfer
		progressBytes = cmp.Or(tun.ProgressBytes, progressBytes)
		progressInterval = cmp.Or(tun.ProgressInterval, progressInterval)
	}
	written := resumeOffset
	lastReportBytes := resumeOffset
	lastReportTime := time.Now()
	reportProgress := func(force bool) {
		now := time.Now()
		if !force && (written-lastReportBytes) < progressBytes && now.Sub(lastReportTime) < progressInterval {
			return
		}
		lastReportBytes = written
		lastReportTime = now
		totalStep := max(int(totalBytes>>0x0a), 0)
		curStep := int(written >> 0x0a)
		if totalBytes > 0 && totalBytes < (1<<20) {
			totalStep = int(totalBytes)
			curStep = int(written)
		}
		job.Progress(contract.JobProgress{
			Kind:    "transfer",
			Phase:   "download",
			Step:    curStep,
			Total:   totalStep,
			Message: fmt.Sprintf("downloading %s (%d bytes)", spec.SaveAs, written),
		})
	}
	reportProgress(true)
	buf := make([]byte, 1<<16)
	for {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return written, ctxErr
		}
		n, rErr := body.Read(buf)
		if n > 0 {
			if _, wErr := dst.Write(buf[:n]); wErr != nil {
				return written, wErr
			}
			_, _ = hasher.Write(buf[:n])
			written += int64(n)
			reportProgress(false)
		}
		if errors.Is(rErr, io.EOF) {
			reportProgress(true)
			return written, nil
		}
		if rErr != nil {
			return written, diag.Wrap(rErr, contract.ErrUpstream, "stream interrupted during model download", map[string]any{"id": spec.ID})
		}
	}
}

func (s *Service) runDownloadJob(ctx context.Context, job *work.Job) (any, error) {
	if s.httpClient == nil {
		return nil, diag.NewFault(contract.ErrInternal, "external http client not configured", nil)
	}
	var payload contract.ModelDownloadPayload
	if err := job.Payload(&payload); err != nil {
		return nil, diag.Wrap(err, contract.ErrValidation, "invalid model download payload", nil)
	}
	targetSpec, dstPath, err := s.resolveDownloadTarget(ctx, payload)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(targetSpec.URL) == "" {
		return nil, diag.NewFault(contract.ErrValidation, "model has no download url", map[string]any{"id": targetSpec.ID})
	}
	if err := os.MkdirAll(filepath.Dir(dstPath), 0o700); err != nil {
		return nil, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot create destination directory", map[string]any{"dir": filepath.Dir(dstPath)})
	}
	if dstPath, err = s.validateManagedModelPath(dstPath); err != nil {
		return nil, err
	}
	partPath := dstPath + ".part"
	var resumeOffset int64
	if payload.Force {
		_ = os.Remove(partPath)
	} else if st, statErr := os.Stat(partPath); statErr == nil && !st.IsDir() && st.Size() > 0 {
		resumeOffset = st.Size()
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetSpec.URL, nil)
	if err != nil {
		return nil, diag.Wrap(err, contract.ErrValidation, "invalid download url", map[string]any{"url": targetSpec.URL})
	}
	s.attachDownloadAuthHeader(req)
	if resumeOffset > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", resumeOffset))
	}
	resp, err := s.httpClient.Do(req)
	if err != nil {
		return nil, diag.Wrap(err, contract.ErrUpstream, "model http download failed", map[string]any{"id": targetSpec.ID})
	}
	defer func() { _ = resp.Body.Close() }()
	resumed := false
	switch resp.StatusCode {
	case http.StatusPartialContent:
		resumed = resumeOffset > 0
	case http.StatusOK:
		resumeOffset = 0
	default:
		return nil, diag.NewFault(contract.ErrUpstream, fmt.Sprintf("unexpected download http status %d", resp.StatusCode), map[string]any{"id": targetSpec.ID, "status": resp.StatusCode})
	}
	partFile, hasher, err := openDownloadPartFile(partPath, resumed)
	if err != nil {
		return nil, err
	}
	totalBytes := targetSpec.Bytes
	if resp.ContentLength > 0 {
		totalBytes = resumeOffset + resp.ContentLength
	}
	written, err := s.streamDownloadBody(ctx, job, partFile, hasher, resp.Body, targetSpec, resumeOffset, totalBytes)
	if err != nil {
		_ = partFile.Close()
		return nil, err
	}
	if err := cmp.Or(partFile.Sync(), partFile.Close()); err != nil {
		return nil, err
	}
	actualSHA := hex.EncodeToString(hasher.Sum(nil))
	expectedSHA := strings.ToLower(strings.TrimSpace(targetSpec.SHA256))
	if expectedSHA != "" && actualSHA != expectedSHA {
		_ = os.Remove(partPath)
		return nil, diag.NewFault(contract.ErrValidation, "downloaded model sha256 mismatch", map[string]any{"id": targetSpec.ID, "expected": expectedSHA, "actual": actualSHA})
	}
	if err := os.Rename(partPath, dstPath); err != nil {
		return nil, err
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if err := s.work.Change(ctx, func(c *work.Change) error {
		if _, execErr := c.Tx().ExecContext(
			ctx,
			`INSERT INTO model_entries (`+selectModelCols+`)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
			   url = CASE WHEN excluded.url != '' THEN excluded.url ELSE model_entries.url END,
			   bytes = excluded.bytes,
			   sha256 = excluded.sha256,
			   installed = 1,
			   verified = 1,
			   local_path = excluded.local_path,
			   updated_at = excluded.updated_at`,
			targetSpec.ID, targetSpec.Dest, targetSpec.SaveAs, targetSpec.Source, targetSpec.Group, string(targetSpec.Tier),
			targetSpec.URL, targetSpec.ReleaseAsset, written, actualSHA, dstPath, now,
		); execErr != nil {
			return execErr
		}
		emitModelEvent(c, targetSpec.ID, contract.EventResourceChanged{
			Resource: contract.ResourceRef{Kind: contract.ResModel, ID: targetSpec.ID},
			Action:   "updated",
		})
		return nil
	}); err != nil {
		return nil, err
	}
	return contract.ModelDownloadResult{
		ID:        targetSpec.ID,
		LocalPath: dstPath,
		SHA256:    actualSHA,
		Bytes:     written,
		Resumed:   resumed,
	}, nil
}

func (s *Service) resolveDownloadTarget(ctx context.Context, p contract.ModelDownloadPayload) (contract.ModelSpec, string, error) {
	apply := func(sp contract.ModelSpec) contract.ModelSpec {
		sp.URL = cmp.Or(p.URL, sp.URL)
		sp.SaveAs = cmp.Or(p.SaveAs, sp.SaveAs)
		sp.SHA256 = cmp.Or(p.ExpectedSHA, sp.SHA256)
		sp.Bytes = cmp.Or(p.ExpectedSize, sp.Bytes)
		if p.Dest != "" {
			sp.Dest = filepath.ToSlash(p.Dest)
		}
		return sp
	}
	for _, vs := range s.manifest.visionSpecs {
		if vs.Key == p.ID {
			if p.Dest != "" || p.SaveAs != "" {
				return contract.ModelSpec{}, "", diag.NewFault(contract.ErrValidation, "vision model destination cannot be overridden", map[string]any{"id": p.ID})
			}
			sp := apply(contract.ModelSpec{
				ID:     vs.Key,
				Dest:   "vision",
				SaveAs: filepath.Base(vs.RelPath),
				Source: "vision",
				Group:  "vision",
				Tier:   contract.TierRequired,
				URL:    vs.URL,
				Bytes:  vs.SizeBytes,
				SHA256: vs.SHA256,
			})
			dst, vErr := s.validateManagedModelPath(filepath.Join(s.visionDir, filepath.FromSlash(vs.RelPath)))
			return sp, dst, vErr
		}
	}
	entry, err := s.GetModel(ctx, p.ID)
	if err != nil {
		if diag.CodeOf(err) != contract.ErrNotFound || p.URL == "" || p.Dest == "" || p.SaveAs == "" {
			return contract.ModelSpec{}, "", err
		}
		sp := apply(contract.ModelSpec{ID: p.ID, Source: "custom", Group: "extra", Tier: contract.TierOptionalExtra})
		dst, dErr := s.resolveSafeModelDestPath(sp.Dest, sp.SaveAs)
		return sp, dst, dErr
	}
	sp := apply(entry.Spec)
	if entry.LocalPath != "" && p.Dest == "" && p.SaveAs == "" {
		dst, vErr := s.validateManagedModelPath(entry.LocalPath)
		return sp, dst, vErr
	}
	dst, dErr := s.resolveSafeModelDestPath(sp.Dest, sp.SaveAs)
	return sp, dst, dErr
}

func (s *Service) attachDownloadAuthHeader(req *http.Request) {
	if s.secrets == nil || req == nil || req.URL == nil {
		return
	}
	host := strings.ToLower(req.URL.Hostname())
	var keys []string
	if host == "huggingface.co" || strings.HasSuffix(host, ".huggingface.co") || host == "hf.co" || strings.HasSuffix(host, ".hf.co") {
		keys = []string{"huggingface.token", "hf_token", "HF_TOKEN"}
	} else if host == "github.com" || strings.HasSuffix(host, ".github.com") {
		keys = []string{"github.token"}
	}
	for _, key := range keys {
		if tok, err := s.secrets.GetSecret(key); err == nil && strings.TrimSpace(tok) != "" {
			req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(tok))
			return
		}
	}
}
