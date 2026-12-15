package vision

import (
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"strings"
	"time"
)

const safetyBatchChunk = 0x100

type nsfwVocabulary struct {
	explicit   map[string]bool
	suggestive map[string]bool
	prefixes   []string
}

func (v nsfwVocabulary) classify(tag string) string {
	canon := canonicalKeyword(tag)
	switch {
	case canon == "":
		return ""
	case v.explicit[canon]:
		return "explicit"
	case v.suggestive[canon]:
		return "suggestive"
	}
	for _, pfx := range v.prefixes {
		if strings.HasPrefix(canon, pfx) {
			return "explicit"
		}
	}
	return ""
}

func classifyNSFWTagLevel(v nsfwVocabulary, tag string) contract.SafetyLevel {
	canon := canonicalKeyword(tag)
	switch canon {
	case "":
		return contract.SafetyUnknown
	case "rating:explicit", "explicit", "rating:e", "nsfw", "r-18", "r18":
		return contract.SafetyExplicit
	case "rating:questionable", "questionable", "rating:q", "rating:sensitive":
		return contract.SafetyQuestionable
	}
	switch v.classify(canon) {
	case "explicit":
		return contract.SafetyExplicit
	case "suggestive":
		return contract.SafetyQuestionable
	default:
		return contract.SafetyUnknown
	}
}

func canonicalKeyword(raw string) string {
	return strings.Join(strings.Fields(strings.ReplaceAll(strings.ToLower(strings.TrimSpace(raw)), "_", " ")), " ")
}

// IsNSFWTag reports whether tag is classified as explicit or suggestive by the active NSFW vocabulary or rating prefix.
func (s *Service) IsNSFWTag(tag string) bool {
	vocab, _ := s.loadNSFWVocabulary()
	return classifyNSFWTagLevel(vocab, tag) != contract.SafetyUnknown
}

func (s *Service) loadNSFWVocabulary() (nsfwVocabulary, string) {
	kwFile := s.cfg.Tuning().Vision.Nsfw.KeywordsFile
	s.vocabMu.Lock()
	defer s.vocabMu.Unlock()
	if s.vocabLoaded && s.vocabKey == kwFile && s.vocabPath != "" {
		if st, err := os.Stat(s.vocabPath); err == nil && st.ModTime().UnixNano() == s.vocabMtime && st.Size() == s.vocabSize {
			return s.vocabCached, s.vocabHash
		}
	}
	resolvedPath, st := s.resolveRepoOrDataFile(kwFile)
	var mtime, size int64
	if st != nil {
		mtime = st.ModTime().UnixNano()
		size = st.Size()
	}
	if s.vocabLoaded && s.vocabKey == kwFile && s.vocabPath == resolvedPath && s.vocabMtime == mtime && s.vocabSize == size {
		return s.vocabCached, s.vocabHash
	}
	var raw []byte
	if resolvedPath != "" {
		raw, _ = os.ReadFile(resolvedPath)
	}
	sum := sha256.Sum256(raw)
	vocab := nsfwVocabulary{explicit: map[string]bool{}, suggestive: map[string]bool{}}
	for _, line := range strings.Split(string(raw), "\n") {
		trimmed := strings.TrimSpace(line)
		idx := strings.IndexByte(trimmed, ':')
		if trimmed == "" || strings.HasPrefix(trimmed, "#") || idx <= 0 {
			continue
		}
		kind := strings.ToLower(strings.TrimSpace(trimmed[:idx]))
		rest := trimmed[idx+1:]
		switch kind {
		case "explicit":
			if k := canonicalKeyword(rest); k != "" {
				vocab.explicit[k] = true
			}
		case "suggestive":
			if k := canonicalKeyword(rest); k != "" {
				vocab.suggestive[k] = true
			}
		case "prefix":
			if norm := strings.ToLower(strings.ReplaceAll(strings.TrimLeft(rest, " \t"), "_", " ")); norm != "" {
				vocab.prefixes = append(vocab.prefixes, norm)
			}
		}
	}
	hashHex := hex.EncodeToString(sum[:])
	s.vocabLoaded = true
	s.vocabKey = kwFile
	s.vocabPath = resolvedPath
	s.vocabMtime = mtime
	s.vocabSize = size
	s.vocabHash = hashHex
	s.vocabCached = vocab
	return vocab, hashHex
}

func (s *Service) ThresholdSignature() string {
	_, kwSHA := s.loadNSFWVocabulary()
	return s.thresholdSignatureWithHash(kwSHA)
}

func (s *Service) thresholdSignatureWithHash(kwSHA string) string {
	nsfwPrefs := s.cfg.Prefs().Vision.Nsfw
	nsfwTuning := s.cfg.Tuning().Vision.Nsfw
	fast := nsfwTuning.Fast
	sum := sha256.Sum256([]byte(fmt.Sprintf(
		"%.6f|%.6f|%.6f|%.6f|%.6f|%.6f|%.6f|%.6f|%.6f|%d|%s",
		nsfwPrefs.ExplicitThreshold, nsfwTuning.ExplicitCooccurMin, nsfwTuning.SuggestiveCooccurMin,
		nsfwTuning.RatingExplicitMin, nsfwTuning.RatingQuestionableMin, fast.ExplicitScore,
		fast.TorsoRatioMin, fast.SuggestiveScore, fast.SkinRatioMin, fast.SampleSide, kwSHA,
	)))
	return hex.EncodeToString(sum[:])
}

func sqlPlaceholders(n int) string {
	return strings.TrimSuffix(strings.Repeat("?,", n), ",")
}

// EvaluateAssetsSafety resolves content safety in chunked batch queries while preserving fail-closed precedence:
// manual override > valid threshold_sig cache > active NSFW asset_tags > SafetyUnknown (Blurred=true).
func (s *Service) EvaluateAssetsSafety(ctx context.Context, shas []string) (map[string]contract.SafetyView, error) {
	out := make(map[string]contract.SafetyView, len(shas))
	clean := make([]string, 0, len(shas))
	for _, raw := range shas {
		if sha := strings.ToLower(strings.TrimSpace(raw)); sha != "" {
			if _, seen := out[sha]; !seen {
				out[sha] = contract.SafetyView{Level: contract.SafetyUnknown, Blurred: true, Source: contract.SafetySourceNone}
				clean = append(clean, sha)
			}
		}
	}
	if len(clean) == 0 {
		return out, nil
	}
	vocab, kwSHA := s.loadNSFWVocabulary()
	sig := s.thresholdSignatureWithHash(kwSHA)
	err := s.db.Read(ctx, func(rctx context.Context, q store.Querier) error {
		for start := 0; start < len(clean); start += safetyBatchChunk {
			chunk := clean[start:min(len(clean), start+safetyBatchChunk)]
			if err := evalSafetyChunkQ(rctx, q, chunk, sig, vocab, out); err != nil {
				return err
			}
		}
		return nil
	})
	return out, err
}

func evalSafetyChunkQ(ctx context.Context, q store.Querier, chunk []string, sig string, vocab nsfwVocabulary, out map[string]contract.SafetyView) error {
	resolved := make(map[string]bool, len(chunk))
	args := make([]any, len(chunk))
	for i, s := range chunk {
		args[i] = s
	}
	ovRows, err := q.QueryContext(ctx, `SELECT sha256, level FROM media_nsfw_overrides WHERE sha256 IN (`+sqlPlaceholders(len(chunk))+`)`, args...)
	if err != nil {
		return err
	}
	for ovRows.Next() {
		var sha, lvlStr string
		if sErr := ovRows.Scan(&sha, &lvlStr); sErr != nil {
			_ = ovRows.Close()
			return sErr
		}
		lvl := contract.SafetyLevel(lvlStr)
		sc := 0.0
		if lvl != contract.SafetySafe {
			sc = 1.0
		}
		out[sha], resolved[sha] = contract.SafetyView{Level: lvl, Blurred: lvl != contract.SafetySafe, Score: sc, Source: contract.SafetySourceManual}, true
	}
	if err := ovRows.Err(); err != nil {
		_ = ovRows.Close()
		return err
	}
	_ = ovRows.Close()

	rem1 := make([]any, 0, len(chunk)-len(resolved))
	for _, s := range chunk {
		if !resolved[s] {
			rem1 = append(rem1, s)
		}
	}
	if len(rem1) == 0 {
		return nil
	}
	cacheRows, err := q.QueryContext(ctx, `SELECT sha256, level, score, source FROM media_nsfw_cache WHERE threshold_sig = ? AND sha256 IN (`+sqlPlaceholders(len(rem1))+`)`, append([]any{sig}, rem1...)...)
	if err != nil {
		return err
	}
	for cacheRows.Next() {
		var sha, lvlStr, srcStr string
		var score float64
		if sErr := cacheRows.Scan(&sha, &lvlStr, &score, &srcStr); sErr != nil {
			_ = cacheRows.Close()
			return sErr
		}
		lvl := contract.SafetyLevel(lvlStr)
		out[sha], resolved[sha] = contract.SafetyView{Level: lvl, Blurred: lvl != contract.SafetySafe, Score: score, Source: contract.SafetySource(srcStr)}, true
	}
	if err := cacheRows.Err(); err != nil {
		_ = cacheRows.Close()
		return err
	}
	_ = cacheRows.Close()

	rem2 := make([]any, 0, len(chunk)-len(resolved))
	for _, s := range chunk {
		if !resolved[s] {
			rem2 = append(rem2, s)
		}
	}
	if len(rem2) == 0 {
		return nil
	}
	tagRows, err := q.QueryContext(ctx, `SELECT t.sha256, t.tag FROM asset_tags t WHERE t.sha256 IN (`+sqlPlaceholders(len(rem2))+`) AND t.state IN ('auto', 'added') AND NOT EXISTS (SELECT 1 FROM asset_tags r WHERE r.sha256 = t.sha256 AND r.source = 'user' AND r.tag = t.tag AND r.state = 'removed')`, rem2...)
	if err != nil {
		if strings.Contains(err.Error(), "no such table: asset_tags") {
			return nil
		}
		return err
	}
	defer func() { _ = tagRows.Close() }()
	for tagRows.Next() {
		var sha, tag string
		if sErr := tagRows.Scan(&sha, &tag); sErr != nil {
			return sErr
		}
		switch classifyNSFWTagLevel(vocab, tag) {
		case contract.SafetyExplicit:
			out[sha] = contract.SafetyView{Level: contract.SafetyExplicit, Blurred: true, Score: 1.0, Source: contract.SafetySourceFast}
		case contract.SafetyQuestionable:
			if out[sha].Level != contract.SafetyExplicit {
				out[sha] = contract.SafetyView{Level: contract.SafetyQuestionable, Blurred: true, Score: 1.0, Source: contract.SafetySourceFast}
			}
		default:
		}
	}
	return tagRows.Err()
}

func (s *Service) ResolveSafety(ctx context.Context, sha string) (contract.SafetyView, error) {
	sha = strings.ToLower(strings.TrimSpace(sha))
	if sha == "" {
		return contract.SafetyView{}, diag.NewFault(contract.ErrValidation, "sha256 is empty", nil)
	}
	res, err := s.EvaluateAssetsSafety(ctx, []string{sha})
	return res[sha], err
}

func (s *Service) MediaPolicyBlocked(ctx context.Context, access auth.Access, sha string, policy contract.MediaPolicyMode) (contract.MediaPolicyDecision, error) {
	safety, err := s.ResolveSafety(ctx, sha)
	if err != nil {
		return contract.MediaPolicyDecision{}, err
	}
	effPolicy := policy
	if effPolicy == "" {
		effPolicy = contract.MediaPolicyBlur
	}
	if !access.IsOwner() {
		switch access.Images() {
		case contract.ImgNone, contract.ImgMetadataOnly:
			effPolicy = contract.MediaPolicyHide
		case contract.ImgSafeImages:
			if effPolicy == contract.MediaPolicyShow {
				effPolicy = contract.MediaPolicyHide
			}
		case contract.ImgAllImages:
		}
	}
	var blocked, blurred bool
	if !access.IsOwner() && (access.Images() == contract.ImgNone || access.Images() == contract.ImgMetadataOnly) {
		blocked = true
		blurred = true
	} else {
		isSafe := safety.Level == contract.SafetySafe
		switch effPolicy {
		case contract.MediaPolicyHide:
			blocked, blurred = !isSafe, !isSafe
		case contract.MediaPolicyBlur:
			blurred = !isSafe
		case contract.MediaPolicyShow:
		default:
			return contract.MediaPolicyDecision{}, diag.NewFault(contract.ErrValidation, "invalid media policy mode", map[string]any{"policy": string(effPolicy)})
		}
	}
	safety.Blurred = blurred
	enqueued := safety.Level == contract.SafetyUnknown && s.EnqueueBackgroundNSFWScan(context.WithoutCancel(ctx), sha, "policy_gate") == nil
	return contract.MediaPolicyDecision{SHA256: sha, Policy: effPolicy, Safety: safety, Blocked: blocked, Blurred: blurred, Enqueued: enqueued}, nil
}

// EnqueueBackgroundNSFWScan schedules asynchronous fast content-safety screening for sha if no scan job is already active.
func (s *Service) EnqueueBackgroundNSFWScan(ctx context.Context, sha, reason string) error {
	sha = strings.ToLower(strings.TrimSpace(sha))
	if s.work == nil || sha == "" {
		return nil
	}
	now := formatTS(time.Now().UTC())
	return s.work.Change(ctx, func(c *work.Change) error {
		var activeCount int
		if err := c.Tx().QueryRowContext(ctx, `SELECT COUNT(*) FROM jobs WHERE kind = ? AND resource_id = ? AND status IN ('queued', 'running')`, jobKindVisionScan, sha).Scan(&activeCount); err == nil && activeCount > 0 {
			return nil
		}
		if _, err := c.Tx().ExecContext(ctx, `INSERT INTO vision_queue (sha256, reason, status, queued_at, updated_at) VALUES (?, ?, 'queued', ?, ?) ON CONFLICT(sha256) DO UPDATE SET reason = excluded.reason, status = 'queued', updated_at = excluded.updated_at`,
			sha, reason, now, now); err != nil {
			return err
		}
		_, err := s.work.Enqueue(ctx, c, work.EnqueueReq{
			Kind: jobKindVisionScan, Label: "vision.nsfw.scan", CallerID: "system",
			Payload: bgScanPayload{SHA256: sha}, Resource: &contract.ResourceRef{Kind: contract.ResAsset, ID: sha},
		})
		return err
	})
}

func (s *Service) SetNSFWOverride(ctx context.Context, _ auth.Access, in contract.VisionNsfwOverrideInput) (contract.SafetyView, error) {
	sha := strings.ToLower(strings.TrimSpace(in.SHA256))
	if sha == "" {
		return contract.SafetyView{}, diag.NewFault(contract.ErrValidation, "sha256 is required", nil)
	}
	lvl := contract.SafetyLevel(strings.ToLower(strings.TrimSpace(string(in.Level))))
	if lvl != "" && lvl != contract.SafetySafe && lvl != contract.SafetyQuestionable && lvl != contract.SafetyExplicit {
		return contract.SafetyView{}, diag.NewFault(contract.ErrValidation, "invalid override level", map[string]any{"level": string(in.Level)})
	}
	now := formatTS(time.Now().UTC())
	resRef := &contract.ResourceRef{Kind: contract.ResAsset, ID: sha}
	if err := s.work.Change(ctx, func(c *work.Change) error {
		var execErr error
		if lvl == "" {
			_, execErr = c.Tx().ExecContext(ctx, `DELETE FROM media_nsfw_overrides WHERE sha256 = ?`, sha)
		} else {
			_, execErr = c.Tx().ExecContext(ctx, `INSERT INTO media_nsfw_overrides (sha256, level, note, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(sha256) DO UPDATE SET level = excluded.level, note = excluded.note, updated_at = excluded.updated_at`,
				sha, string(lvl), strings.TrimSpace(in.Note), now)
		}
		if execErr != nil {
			return execErr
		}
		c.Emit(contract.EventResourceChanged{Resource: *resRef, Action: "updated"}, []string{"vision", "assets"}, resRef, contract.SensMetadata)
		return nil
	}); err != nil {
		return contract.SafetyView{}, err
	}
	return s.ResolveSafety(ctx, sha)
}

func (s *Service) ScanNSFW(ctx context.Context, access auth.Access, in contract.VisionNsfwScanInput) (contract.VisionNsfwScanOutput, error) {
	results := make(map[string]contract.SafetyView, len(in.SHA256s))
	for _, rawSHA := range in.SHA256s {
		sha := strings.ToLower(strings.TrimSpace(rawSHA))
		if sha == "" {
			continue
		}
		view, err := s.scanSingleNSFW(ctx, access, sha, in.PreferGPU, in.UsePixAI)
		if err != nil {
			return contract.VisionNsfwScanOutput{}, err
		}
		results[sha] = view
	}
	return contract.VisionNsfwScanOutput{Results: results}, nil
}

func (s *Service) scanSingleNSFW(ctx context.Context, access auth.Access, sha string, preferGPU, usePixAI bool) (contract.SafetyView, error) {
	imgPath, err := s.resolveImagePath(ctx, sha)
	if err != nil {
		return contract.SafetyView{}, err
	}
	var (
		lvl    contract.SafetyLevel
		score  float64
		source contract.SafetySource
	)
	if usePixAI {
		if tags, tagErr := s.ensurePixAITags(ctx, access, sha, imgPath, preferGPU); tagErr == nil {
			lvl, score = s.evaluateTagSafety(tags)
			source = contract.SafetySourcePixAI
		}
	}
	if source == "" {
		if lvl, score, err = s.fastScreenFile(imgPath); err != nil {
			return contract.SafetyView{}, err
		}
		source = contract.SafetySourceFast
	}
	sig := s.ThresholdSignature()
	now := formatTS(time.Now().UTC())
	resRef := &contract.ResourceRef{Kind: contract.ResAsset, ID: sha}
	if err := s.work.Change(ctx, func(c *work.Change) error {
		if _, err := c.Tx().ExecContext(ctx, `INSERT INTO media_nsfw_cache (sha256, threshold_sig, level, score, source, evaluated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(sha256, threshold_sig) DO UPDATE SET level = excluded.level, score = excluded.score, source = excluded.source, evaluated_at = excluded.evaluated_at WHERE media_nsfw_cache.source != 'pixai' OR excluded.source = 'pixai'`,
			sha, sig, string(lvl), score, string(source), now); err != nil {
			return err
		}
		_, _ = c.Tx().ExecContext(ctx, `UPDATE vision_queue SET status = 'succeeded', updated_at = ? WHERE sha256 = ?`, now, sha)
		c.Emit(contract.EventResourceChanged{Resource: *resRef, Action: "updated"}, []string{"vision", "assets", "runs", "studio", "lora"}, resRef, contract.SensMetadata)
		return nil
	}); err != nil {
		return contract.SafetyView{}, err
	}
	return s.ResolveSafety(ctx, sha)
}

func (s *Service) evaluateTagSafety(tags []contract.AssetTagScore) (contract.SafetyLevel, float64) {
	prefs := s.cfg.Prefs().Vision.Nsfw
	nsfwTun := s.cfg.Tuning().Vision.Nsfw
	vocab, _ := s.loadNSFWVocabulary()
	var maxExp, maxQuest, expCoMax, suggCoMax float64
	var expCoCnt, suggCoCnt int
	for _, ts := range tags {
		lowTag := canonicalKeyword(ts.Tag)
		switch lowTag {
		case "rating:explicit", "explicit":
			if ts.Score >= nsfwTun.RatingExplicitMin && ts.Score > maxExp {
				maxExp = ts.Score
			}
			continue
		case "rating:questionable", "questionable", "rating:sensitive":
			if ts.Score >= nsfwTun.RatingQuestionableMin && ts.Score > maxQuest {
				maxQuest = ts.Score
			}
			continue
		}
		switch vocab.classify(lowTag) {
		case "explicit":
			if ts.Score >= prefs.ExplicitThreshold && ts.Score > maxExp {
				maxExp = ts.Score
			}
			if ts.Score >= nsfwTun.ExplicitCooccurMin {
				expCoCnt++
				expCoMax = max(expCoMax, ts.Score)
			}
		case "suggestive":
			if ts.Score >= nsfwTun.SuggestiveCooccurMin {
				suggCoCnt++
				suggCoMax = max(suggCoMax, ts.Score)
			}
		}
	}
	switch {
	case maxExp > 0:
		return contract.SafetyExplicit, maxExp
	case expCoCnt >= 2:
		return contract.SafetyExplicit, expCoMax
	case maxQuest > 0:
		return contract.SafetyQuestionable, maxQuest
	case suggCoCnt >= 2:
		return contract.SafetyQuestionable, suggCoMax
	default:
		return contract.SafetySafe, 0.0
	}
}
