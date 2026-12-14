package vision

import (
	"bytes"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/binary"
	"encoding/csv"
	"encoding/hex"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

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
func canonicalKeyword(raw string) string {
	return strings.Join(strings.Fields(strings.ReplaceAll(strings.ToLower(strings.TrimSpace(raw)), "_", " ")), " ")
}

// IsNSFWTag reports whether tag is classified as explicit or suggestive by the active NSFW vocabulary or rating prefix.
func (s *Service) IsNSFWTag(tag string) bool {
	canon := canonicalKeyword(tag)
	switch canon {
	case "":
		return false
	case "rating:explicit", "explicit", "rating:e", "rating:questionable", "questionable", "rating:q", "rating:sensitive", "nsfw", "r-18", "r18":
		return true
	}
	vocab, _ := s.loadNSFWVocabulary()
	return vocab.classify(canon) != ""
}

func (s *Service) loadNSFWVocabulary() (nsfwVocabulary, string) {
	raw := s.readRepoOrDataFile(s.cfg.Prefs().Vision.Nsfw.KeywordsFile)
	sum := sha256.Sum256(raw)
	vocab := nsfwVocabulary{explicit: map[string]bool{}, suggestive: map[string]bool{}}
	for _, line := range strings.Split(string(raw), "\n") {
		trimmed := strings.TrimSpace(line)
		idx := strings.IndexByte(trimmed, ':')
		if trimmed == "" || strings.HasPrefix(trimmed, "#") || idx <= 0 {
			continue
		}
		kind, rest := strings.ToLower(strings.TrimSpace(trimmed[:idx])), trimmed[idx+1:]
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
	return vocab, hex.EncodeToString(sum[:])
}
func (s *Service) ThresholdSignature() string {
	nsfwPrefs := s.cfg.Prefs().Vision.Nsfw
	fast := nsfwPrefs.Fast
	_, kwSHA := s.loadNSFWVocabulary()
	sum := sha256.Sum256([]byte(fmt.Sprintf(
		"%.6f|%.6f|%.6f|%.6f|%.6f|%.6f|%.6f|%.6f|%.6f|%d|%s",
		nsfwPrefs.ExplicitThreshold,
		nsfwPrefs.ExplicitCooccurMin,
		nsfwPrefs.SuggestiveCooccurMin,
		nsfwPrefs.RatingExplicitMin,
		nsfwPrefs.RatingQuestionableMin,
		fast.ExplicitScore,
		fast.TorsoRatioMin,
		fast.SuggestiveScore,
		fast.SkinRatioMin,
		fast.SampleSide,
		kwSHA,
	)))
	return hex.EncodeToString(sum[:])
}
func (s *Service) ResolveSafety(ctx context.Context, sha string) (contract.SafetyView, error) {
	sha = strings.ToLower(strings.TrimSpace(sha))
	if sha == "" {
		return contract.SafetyView{}, diag.NewFault(contract.ErrValidation, "sha256 is empty", nil)
	}
	sig := s.ThresholdSignature()
	var view contract.SafetyView
	err := s.db.Read(ctx, func(rctx context.Context, q store.Querier) error {
		var manualLevel string
		err := q.QueryRowContext(rctx, `SELECT level FROM media_nsfw_overrides WHERE sha256 = ?`, sha).Scan(&manualLevel)
		if err == nil {
			lvl := contract.SafetyLevel(manualLevel)
			sc := 0.0
			if lvl != contract.SafetySafe {
				sc = 1.0
			}
			view = contract.SafetyView{Level: lvl, Blurred: lvl != contract.SafetySafe, Score: sc, Source: contract.SafetySourceManual}
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		var cachedLevel, cachedSource string
		var cachedScore float64
		err = q.QueryRowContext(rctx, `SELECT level, score, source FROM media_nsfw_cache WHERE sha256 = ? AND threshold_sig = ?`,
			sha, sig).Scan(&cachedLevel, &cachedScore, &cachedSource)
		if err == nil {
			lvl := contract.SafetyLevel(cachedLevel)
			view = contract.SafetyView{Level: lvl, Blurred: lvl != contract.SafetySafe, Score: cachedScore, Source: contract.SafetySource(cachedSource)}
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		view = contract.SafetyView{Level: contract.SafetyUnknown, Blurred: true, Source: contract.SafetySourceNone}
		return nil
	})
	return view, err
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
		blocked, blurred = true, true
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
	enqueued := safety.Level == contract.SafetyUnknown && s.enqueueBackgroundNSFWScan(ctx, sha, "policy_gate") == nil
	return contract.MediaPolicyDecision{SHA256: sha, Policy: effPolicy, Safety: safety, Blocked: blocked, Blurred: blurred, Enqueued: enqueued}, nil
}
func (s *Service) enqueueBackgroundNSFWScan(ctx context.Context, sha, reason string) error {
	if s.work == nil {
		return nil
	}
	now := formatTS(time.Now().UTC())
	return s.work.Change(ctx, func(c *work.Change) error {
		var status string
		if err := c.Tx().QueryRowContext(ctx, `SELECT status FROM vision_queue WHERE sha256 = ?`, sha).Scan(&status); err == nil && (status == "queued" || status == "running") {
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
	now, resRef := formatTS(time.Now().UTC()), &contract.ResourceRef{Kind: contract.ResAsset, ID: sha}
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
	sig, now, resRef := s.ThresholdSignature(), formatTS(time.Now().UTC()), &contract.ResourceRef{Kind: contract.ResAsset, ID: sha}
	if err := s.work.Change(ctx, func(c *work.Change) error {
		if _, err := c.Tx().ExecContext(ctx, `INSERT INTO media_nsfw_cache (sha256, threshold_sig, level, score, source, evaluated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(sha256, threshold_sig) DO UPDATE SET level = excluded.level, score = excluded.score, source = excluded.source, evaluated_at = excluded.evaluated_at WHERE media_nsfw_cache.source != 'pixai' OR excluded.source = 'pixai'`,
			sha, sig, string(lvl), score, string(source), now); err != nil {
			return err
		}
		_, _ = c.Tx().ExecContext(ctx, `UPDATE vision_queue SET status = 'succeeded', updated_at = ? WHERE sha256 = ?`, now, sha)
		c.Emit(contract.EventResourceChanged{Resource: *resRef, Action: "updated"}, []string{"vision", "assets"}, resRef, contract.SensMetadata)
		return nil
	}); err != nil {
		return contract.SafetyView{}, err
	}
	return s.ResolveSafety(ctx, sha)
}
func (s *Service) evaluateTagSafety(tags []contract.AssetTagScore) (contract.SafetyLevel, float64) {
	prefs := s.cfg.Prefs().Vision.Nsfw
	vocab, _ := s.loadNSFWVocabulary()
	var maxExp, maxQuest, expCoMax, suggCoMax float64
	var expCoCnt, suggCoCnt int
	for _, ts := range tags {
		lowTag := canonicalKeyword(ts.Tag)
		switch lowTag {
		case "rating:explicit", "explicit":
			if ts.Score >= prefs.RatingExplicitMin && ts.Score > maxExp {
				maxExp = ts.Score
			}
			continue
		case "rating:questionable", "questionable", "rating:sensitive":
			if ts.Score >= prefs.RatingQuestionableMin && ts.Score > maxQuest {
				maxQuest = ts.Score
			}
			continue
		}
		switch vocab.classify(lowTag) {
		case "explicit":
			if ts.Score >= prefs.ExplicitThreshold && ts.Score > maxExp {
				maxExp = ts.Score
			}
			if ts.Score >= prefs.ExplicitCooccurMin {
				expCoCnt++
				expCoMax = max(expCoMax, ts.Score)
			}
		case "suggestive":
			if ts.Score >= prefs.SuggestiveCooccurMin {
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
func (s *Service) fastScreenFile(imgPath string) (contract.SafetyLevel, float64, error) {
	raw, err := os.ReadFile(imgPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return contract.SafetyUnknown, 0, diag.Wrap(err, contract.ErrNotFound, "image file not found", map[string]any{"path": imgPath})
		}
		return contract.SafetyUnknown, 0, err
	}
	fastPrefs := s.cfg.Prefs().Vision.Nsfw.Fast
	vocab, _ := s.loadNSFWVocabulary()
	for _, metaText := range extractPNGTextChunks(raw) {
		if lvl, sc := matchMetadataKeywords(metaText, vocab, fastPrefs.ExplicitScore, fastPrefs.SuggestiveScore); lvl != contract.SafetySafe {
			return lvl, sc, nil
		}
	}
	img, ok := tryDecodeImageBytes(raw)
	if !ok {
		return contract.SafetySafe, 0.0, nil
	}
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	if w <= 0 || h <= 0 {
		return contract.SafetySafe, 0.0, nil
	}
	sampleSide := max(1, fastPrefs.SampleSide)
	stepX, stepY := max(1, w/sampleSide), max(1, h/sampleSide)
	tx0, tx1, ty0, ty1 := b.Min.X+(w>>2), b.Max.X-(w>>2), b.Min.Y+(h>>2), b.Max.Y-(h>>3)
	var totalPx, skinPx, torsoTotal, torsoSkin int
	for y := b.Min.Y; y < b.Max.Y; y += stepY {
		for x := b.Min.X; x < b.Max.X; x += stepX {
			r16, g16, b16, a16 := img.At(x, y).RGBA()
			if a16 < (1 << 15) {
				continue
			}
			totalPx++
			inTorso := x >= tx0 && x < tx1 && y >= ty0 && y < ty1
			if inTorso {
				torsoTotal++
			}
			if isSkinRGB(uint8(r16>>8), uint8(g16>>8), uint8(b16>>8)) {
				skinPx++
				if inTorso {
					torsoSkin++
				}
			}
		}
	}
	if totalPx == 0 {
		return contract.SafetySafe, 0.0, nil
	}
	skinRatio := float64(skinPx) / float64(totalPx)
	torsoRatio := 0.0
	if torsoTotal > 0 {
		torsoRatio = float64(torsoSkin) / float64(torsoTotal)
	}
	if skinRatio >= fastPrefs.SkinRatioMin && torsoRatio >= fastPrefs.TorsoRatioMin {
		return contract.SafetyExplicit, fastPrefs.ExplicitScore, nil
	}
	if skinRatio >= fastPrefs.SkinRatioMin {
		return contract.SafetyQuestionable, fastPrefs.SuggestiveScore, nil
	}
	return contract.SafetySafe, 0.0, nil
}
func isSkinRGB(r, g, b uint8) bool {
	if r <= 0x5f || g <= 0x28 || b <= 0x14 || r <= g || r <= b || int(r)-int(g) <= 0x0f {
		return false
	}
	return int(max(r, max(g, b)))-int(min(r, min(g, b))) > 0x0f
}
func tryDecodeImageBytes(raw []byte) (image.Image, bool) {
	if len(raw) >= (1<<3) && raw[0] == 0x89 && raw[1] == 0x50 && raw[2] == 0x4e && raw[3] == 0x47 {
		img, err := png.Decode(bytes.NewReader(raw))
		return img, err == nil
	}
	if len(raw) >= 2 && raw[0] == 0xff && raw[1] == 0xd8 {
		img, err := jpeg.Decode(bytes.NewReader(raw))
		return img, err == nil
	}
	img, _, err := image.Decode(bytes.NewReader(raw))
	return img, err == nil
}
func extractPNGTextChunks(raw []byte) []string {
	pngSig := []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}
	if len(raw) < len(pngSig) || !bytes.Equal(raw[:len(pngSig)], pngSig) {
		return nil
	}
	var texts []string
	for pos := len(pngSig); pos+(1<<3) <= len(raw); {
		chunkLen := int(binary.BigEndian.Uint32(raw[pos : pos+(1<<2)]))
		chunkType := string(raw[pos+(1<<2) : pos+(1<<3)])
		dataStart := pos + (1 << 3)
		dataEnd := dataStart + chunkLen
		if chunkLen < 0 || dataEnd+(1<<2) > len(raw) {
			break
		}
		if chunkType == "tEXt" || chunkType == "iTXt" {
			texts = append(texts, strings.ReplaceAll(string(raw[dataStart:dataEnd]), "\x00", " "))
		}
		if chunkType == "IEND" {
			break
		}
		pos = dataEnd + (1 << 2)
	}
	return texts
}
func matchMetadataKeywords(text string, vocab nsfwVocabulary, explicitScore, suggestiveScore float64) (contract.SafetyLevel, float64) {
	replacer := strings.NewReplacer("\"", ",", "'", ",", "(", ",", ")", ",", "[", ",", "]", ",", "{", ",", "}", ",", "\n", ",", "\r", ",", ";", ",", ":", ",")
	hasSuggestive := false
	for _, part := range strings.Split(replacer.Replace(text), ",") {
		switch vocab.classify(part) {
		case "explicit":
			return contract.SafetyExplicit, explicitScore
		case "suggestive":
			hasSuggestive = true
		}
	}
	if hasSuggestive {
		return contract.SafetyQuestionable, suggestiveScore
	}
	return contract.SafetySafe, 0.0
}
func (s *Service) EvaluateNSFW(ctx context.Context, _ auth.Access, csvPath string) (contract.NsfwEvaluationReport, error) {
	if strings.TrimSpace(csvPath) == "" {
		return contract.NsfwEvaluationReport{}, diag.NewFault(contract.ErrValidation, "csvPath is required", nil)
	}
	if hasParentTraversal(csvPath) {
		return contract.NsfwEvaluationReport{}, diag.NewFault(contract.ErrValidation, "csvPath must not contain parent traversal segments", map[string]any{"csvPath": csvPath})
	}
	f, err := os.Open(csvPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return contract.NsfwEvaluationReport{}, diag.Wrap(err, contract.ErrNotFound, "evaluation csv not found", map[string]any{"csvPath": csvPath})
		}
		return contract.NsfwEvaluationReport{}, err
	}
	defer func() { _ = f.Close() }()
	reader := csv.NewReader(f)
	reader.FieldsPerRecord = -1
	report := contract.NsfwEvaluationReport{ExplicitThresh: s.cfg.Prefs().Vision.Nsfw.ExplicitThreshold}
	baseDir, rowIdx := filepath.Dir(csvPath), 0
	for {
		rec, readErr := reader.Read()
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			return contract.NsfwEvaluationReport{}, diag.Wrap(readErr, contract.ErrValidation, "invalid evaluation csv syntax", nil)
		}
		if len(rec) < 2 {
			continue
		}
		target, labelRaw := strings.TrimSpace(rec[0]), strings.ToLower(strings.TrimSpace(rec[1]))
		if rowIdx == 0 && (labelRaw == "label" || labelRaw == "expected" || labelRaw == "nsfw") {
			rowIdx++
			continue
		}
		rowIdx++
		if target == "" {
			continue
		}
		expectedPos := labelRaw == "1" || labelRaw == "true" || labelRaw == "explicit" || labelRaw == "questionable" || labelRaw == "nsfw"
		predictedLvl, ok := s.predictForEvaluation(ctx, baseDir, target)
		if !ok {
			report.MissingImages++
			continue
		}
		report.TotalSamples++
		predPos := predictedLvl == contract.SafetyExplicit || predictedLvl == contract.SafetyQuestionable
		switch {
		case expectedPos && predPos:
			report.TruePositives++
		case !expectedPos && predPos:
			report.FalsePositives++
		case !expectedPos && !predPos:
			report.TrueNegatives++
		default:
			report.FalseNegatives++
		}
	}
	if d := report.TruePositives + report.FalsePositives; d > 0 {
		report.Precision = float64(report.TruePositives) / float64(d)
	}
	if d := report.TruePositives + report.FalseNegatives; d > 0 {
		report.Recall = float64(report.TruePositives) / float64(d)
	}
	return report, nil
}
func (s *Service) predictForEvaluation(ctx context.Context, baseDir, target string) (contract.SafetyLevel, bool) {
	if tags, _ := s.readStoredAutoTags(ctx, strings.ToLower(target)); len(tags) > 0 {
		lvl, _ := s.evaluateTagSafety(tags)
		return lvl, true
	}
	if imgPath, err := s.resolveImagePath(ctx, strings.ToLower(target)); err == nil {
		if lvl, _, fErr := s.fastScreenFile(imgPath); fErr == nil {
			return lvl, true
		}
	}
	if hasParentTraversal(target) || filepath.IsAbs(target) {
		return contract.SafetyUnknown, false
	}
	candPath := filepath.Join(baseDir, target)
	if !isPathWithinRoot(baseDir, candPath) {
		return contract.SafetyUnknown, false
	}
	if st, err := os.Stat(candPath); err == nil && !st.IsDir() {
		if lvl, _, fErr := s.fastScreenFile(candPath); fErr == nil {
			return lvl, true
		}
	}
	return contract.SafetyUnknown, false
}
