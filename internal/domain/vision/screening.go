package vision

import (
	"bytes"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"context"
	"encoding/binary"
	"encoding/csv"
	"errors"
	"image"
	"image/jpeg"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"strings"
)

func (s *Service) fastScreenFile(imgPath string) (contract.SafetyLevel, float64, error) {
	raw, err := os.ReadFile(imgPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return contract.SafetyUnknown, 0, diag.Wrap(err, contract.ErrNotFound, "image file not found", map[string]any{"path": imgPath})
		}
		return contract.SafetyUnknown, 0, err
	}
	fastPrefs := s.cfg.Tuning().Vision.Nsfw.Fast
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
	w := b.Dx()
	h := b.Dy()
	if w <= 0 || h <= 0 {
		return contract.SafetySafe, 0.0, nil
	}
	sampleSide := max(1, fastPrefs.SampleSide)
	stepX := max(1, w/sampleSide)
	stepY := max(1, h/sampleSide)
	tx0 := b.Min.X + (w >> 2)
	tx1 := b.Max.X - (w >> 2)
	ty0 := b.Min.Y + (h >> 2)
	ty1 := b.Max.Y - (h >> 3)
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
	baseDir := filepath.Dir(csvPath)
	rowIdx := 0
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
		target := strings.TrimSpace(rec[0])
		labelRaw := strings.ToLower(strings.TrimSpace(rec[1]))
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
