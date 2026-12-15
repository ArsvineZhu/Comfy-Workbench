package vision

import (
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"strings"
	"time"
)

func sqlPlaceholders(n int) string {
	return strings.TrimSuffix(strings.Repeat("?,", n), ",")
}

func safetySeverityRank(lvl contract.SafetyLevel) int {
	switch lvl {
	case contract.SafetyExplicit:
		return 1 + 2
	case contract.SafetyQuestionable:
		return 2
	case contract.SafetySafe:
		return 1
	default:
		return 0
	}
}

func maxSafetyLevel(a, b contract.SafetyLevel) contract.SafetyLevel {
	if safetySeverityRank(b) > safetySeverityRank(a) {
		return b
	}
	return a
}

// EvaluateAssetsSafety resolves content safety in chunked batch queries while preserving fail-closed precedence:
// (1) manual override always wins; (2) active explicit/questionable NSFW tags (vision_tags + asset_tags) upgrade fast/safe cache hits;
// (3) valid threshold_sig cache hit; (4) SafetyUnknown (Blurred=true).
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
	chunkSize := s.sqlInChunk()
	err := s.db.Read(ctx, func(rctx context.Context, q store.Querier) error {
		for start := 0; start < len(clean); start += chunkSize {
			chunk := clean[start:min(len(clean), start+chunkSize)]
			if err := s.evalSafetyChunkQ(rctx, q, chunk, sig, vocab, out); err != nil {
				return err
			}
		}
		return nil
	})
	return out, err
}

func (s *Service) evalSafetyChunkQ(ctx context.Context, q store.Querier, chunk []string, sig string, vocab nsfwVocabulary, out map[string]contract.SafetyView) error {
	manualResolved := make(map[string]bool, len(chunk))
	args := make([]any, len(chunk))
	for i, sha := range chunk {
		args[i] = sha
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
		out[sha], manualResolved[sha] = contract.SafetyView{Level: lvl, Blurred: lvl != contract.SafetySafe, Score: sc, Source: contract.SafetySourceManual}, true
	}
	if err := ovRows.Err(); err != nil {
		_ = ovRows.Close()
		return err
	}
	_ = ovRows.Close()

	rem := make([]any, 0, len(chunk)-len(manualResolved))
	for _, sha := range chunk {
		if !manualResolved[sha] {
			rem = append(rem, sha)
		}
	}
	if len(rem) == 0 {
		return nil
	}
	ph := sqlPlaceholders(len(rem))

	cacheHit := make(map[string]bool, len(rem))
	cacheRows, err := q.QueryContext(ctx, `SELECT sha256, level, score, source FROM media_nsfw_cache WHERE threshold_sig = ? AND sha256 IN (`+ph+`)`, append([]any{sig}, rem...)...)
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
		out[sha], cacheHit[sha] = contract.SafetyView{Level: lvl, Blurred: lvl != contract.SafetySafe, Score: score, Source: contract.SafetySource(srcStr)}, true
	}
	if err := cacheRows.Err(); err != nil {
		_ = cacheRows.Close()
		return err
	}
	_ = cacheRows.Close()

	userTagLvl, autoBySHA, tagErr := loadChunkSafetyTags(ctx, q, ph, rem, vocab)
	if tagErr != nil {
		return tagErr
	}

	for _, rawSHA := range rem {
		sha := rawSHA.(string)
		tagLvl := userTagLvl[sha]
		tagScore := 0.0
		if tagLvl != "" {
			tagScore = 1.0
		}
		if m := autoBySHA[sha]; len(m) > 0 && (!cacheHit[sha] || out[sha].Source != contract.SafetySourcePixAI) {
			scores := make([]contract.AssetTagScore, 0, len(m))
			for _, ts := range m {
				scores = append(scores, ts)
			}
			aLvl, aScore := s.evaluateTagSafetyWithVocab(vocab, scores)
			if aLvl == contract.SafetyExplicit || aLvl == contract.SafetyQuestionable {
				tagLvl = maxSafetyLevel(tagLvl, aLvl)
				tagScore = max(tagScore, aScore)
			}
		}
		if tagLvl != contract.SafetyExplicit && tagLvl != contract.SafetyQuestionable {
			continue
		}
		if !cacheHit[sha] {
			out[sha] = contract.SafetyView{Level: tagLvl, Blurred: true, Score: max(tagScore, 1.0), Source: contract.SafetySourceFast}
		} else if safetySeverityRank(tagLvl) > safetySeverityRank(out[sha].Level) {
			cur := out[sha]
			cur.Level = tagLvl
			cur.Blurred = true
			cur.Score = max(cur.Score, max(tagScore, 1.0))
			out[sha] = cur
		}
	}
	return nil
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

// EnqueueBackgroundNSFWScan schedules asynchronous fast content-safety screening for sha if no override, valid cache entry, or active job exists.
func (s *Service) EnqueueBackgroundNSFWScan(ctx context.Context, sha, reason string) error {
	sha = strings.ToLower(strings.TrimSpace(sha))
	if s.work == nil || sha == "" {
		return nil
	}
	sig := s.ThresholdSignature()
	now := formatTS(time.Now().UTC())
	return s.work.Change(ctx, func(c *work.Change) error {
		var resolvedCount int
		if err := c.Tx().QueryRowContext(ctx, `SELECT (SELECT COUNT(*) FROM media_nsfw_overrides WHERE sha256 = ?) + (SELECT COUNT(*) FROM media_nsfw_cache WHERE sha256 = ? AND threshold_sig = ?)`, sha, sha, sig).Scan(&resolvedCount); err == nil && resolvedCount > 0 {
			return nil
		}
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
	_, _ = s.refreshNSFWVocabulary(true)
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
	vocab, _ := s.loadNSFWVocabulary()
	return s.evaluateTagSafetyWithVocab(vocab, tags)
}

func (s *Service) evaluateTagSafetyWithVocab(vocab nsfwVocabulary, tags []contract.AssetTagScore) (contract.SafetyLevel, float64) {
	prefs := s.cfg.Prefs().Vision.Nsfw
	nsfwTun := s.cfg.Tuning().Vision.Nsfw
	var maxExp, maxQuest, expCoMax, suggCoMax float64
	var expCoCnt, suggCoCnt int
	for _, ts := range tags {
		lowTag := contract.CanonicalKeywordSpace(ts.Tag)
		switch classifyRatingKeyword(lowTag) {
		case contract.SafetyExplicit:
			if ts.Score >= nsfwTun.RatingExplicitMin && ts.Score > maxExp {
				maxExp = ts.Score
			}
			continue
		case contract.SafetyQuestionable:
			if ts.Score >= nsfwTun.RatingQuestionableMin && ts.Score > maxQuest {
				maxQuest = ts.Score
			}
			continue
		default:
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

func loadChunkSafetyTags(
	ctx context.Context,
	q store.Querier,
	ph string,
	rem []any,
	vocab nsfwVocabulary,
) (map[string]contract.SafetyLevel, map[string]map[string]contract.AssetTagScore, error) {
	userTagLvl := make(map[string]contract.SafetyLevel)
	removedByUser := make(map[string]map[string]bool)
	autoBySHA := make(map[string]map[string]contract.AssetTagScore)
	putAuto := func(sha, cat, tag string, score float64) {
		key := contract.CanonicalKeywordSpace(tag)
		if key == "" || removedByUser[sha][key] {
			return
		}
		m := autoBySHA[sha]
		if m == nil {
			m = make(map[string]contract.AssetTagScore)
			autoBySHA[sha] = m
		}
		if prev, ok := m[key]; !ok || score > prev.Score {
			m[key] = contract.AssetTagScore{Category: cat, Tag: tag, Score: score}
		}
	}

	tagRows, tErr := q.QueryContext(ctx, `SELECT sha256, source, category, tag, score, state FROM asset_tags WHERE sha256 IN (`+ph+`)`, rem...)
	if tErr != nil && !strings.Contains(tErr.Error(), "no such table: asset_tags") {
		return nil, nil, tErr
	}
	if tErr == nil {
		type rawAuto struct {
			sha, cat, tag string
			score         float64
		}
		var pendingAuto []rawAuto
		for tagRows.Next() {
			var sha, src, cat, tag, state string
			var score float64
			if sErr := tagRows.Scan(&sha, &src, &cat, &tag, &score, &state); sErr != nil {
				_ = tagRows.Close()
				return nil, nil, sErr
			}
			switch {
			case src == "user" && state == "removed":
				if key := contract.CanonicalKeywordSpace(tag); key != "" {
					if removedByUser[sha] == nil {
						removedByUser[sha] = make(map[string]bool)
					}
					removedByUser[sha][key] = true
				}
			case src == "user" && state == "added":
				if lvl := classifyNSFWTagLevel(vocab, tag); lvl == contract.SafetyExplicit || lvl == contract.SafetyQuestionable {
					userTagLvl[sha] = maxSafetyLevel(userTagLvl[sha], lvl)
				}
			case src == "auto" && state == "auto":
				pendingAuto = append(pendingAuto, rawAuto{sha: sha, cat: cat, tag: tag, score: score})
			}
		}
		if err := tagRows.Err(); err != nil {
			_ = tagRows.Close()
			return nil, nil, err
		}
		_ = tagRows.Close()
		for _, pa := range pendingAuto {
			putAuto(pa.sha, pa.cat, pa.tag, pa.score)
		}
	}

	vtRows, vtErr := q.QueryContext(ctx, `SELECT sha256, category, tag, score FROM vision_tags WHERE sha256 IN (`+ph+`)`, rem...)
	if vtErr != nil && !strings.Contains(vtErr.Error(), "no such table: vision_tags") {
		return nil, nil, vtErr
	}
	if vtErr == nil {
		for vtRows.Next() {
			var sha, cat, tag string
			var score float64
			if sErr := vtRows.Scan(&sha, &cat, &tag, &score); sErr != nil {
				_ = vtRows.Close()
				return nil, nil, sErr
			}
			putAuto(sha, cat, tag, score)
		}
		if err := vtRows.Err(); err != nil {
			_ = vtRows.Close()
			return nil, nil, err
		}
		_ = vtRows.Close()
	}
	return userTagLvl, autoBySHA, nil
}
