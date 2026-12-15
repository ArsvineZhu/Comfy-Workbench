package training

import (
	"cmp"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"context"
	"fmt"
	"image"
	"math"
	"math/bits"
	"os"
	"slices"
	"strings"
)

const (
	dhashRows = 1 << 3
	dhashCols = 1 + (1 << 3)
)

func ComputeDHash(img image.Image) uint64 {
	b := img.Bounds()
	w := b.Dx()
	h := b.Dy()
	if w <= 0 || h <= 0 {
		return 0
	}
	var grid [dhashRows][dhashCols]uint64
	for row := range dhashRows {
		y0 := b.Min.Y + (row*h)/dhashRows
		y1 := max(y0+1, b.Min.Y+((row+1)*h)/dhashRows)
		for col := range dhashCols {
			x0 := b.Min.X + (col*w)/dhashCols
			x1 := max(x0+1, b.Min.X+((col+1)*w)/dhashCols)
			var sum, cnt uint64
			stepY := max(1, (y1-y0)>>2)
			stepX := max(1, (x1-x0)>>2)
			for y := y0; y < y1; y += stepY {
				for x := x0; x < x1; x += stepX {
					r16, g16, b16, _ := img.At(x, y).RGBA()
					sum += (0x4d*uint64(r16>>8) + 0x96*uint64(g16>>8) + 0x1d*uint64(b16>>8)) >> 8
					cnt++
				}
			}
			if cnt > 0 {
				grid[row][col] = sum / cnt
			}
		}
	}
	var hash uint64
	for row := range dhashRows {
		for col := range dhashRows {
			if grid[row][col] > grid[row][col+1] {
				hash |= 1 << uint((row<<3)|col)
			}
		}
	}
	return hash
}

func HammingDistance64(a, b uint64) int { return bits.OnesCount64(a ^ b) }

func AssignSDXLBucket(width, height, targetArea, minSide, maxSide, step int) (int, int) {
	if width <= 0 || height <= 0 {
		return minSide, minSide
	}
	if step <= 0 {
		step = 1 << 6
	}
	if minSide <= 0 {
		minSide = 1 << 9
	}
	maxSide = max(minSide, maxSide)
	if targetArea <= 0 {
		targetArea = 1 << 20
	}
	targetAspect := float64(width) / float64(height)
	bestW := minSide
	bestH := minSide
	bestDiff := math.MaxFloat64
	for bw := minSide; bw <= maxSide; bw += step {
		rawH := int(math.Floor(float64(targetArea)/float64(bw)/float64(step))) * step
		bh := min(maxSide, max(minSide, rawH))
		if bw*bh > targetArea+(step*bw) {
			continue
		}
		if diff := math.Abs(math.Log((float64(bw) / float64(bh)) / targetAspect)); diff < bestDiff {
			bestDiff = diff
			bestW = bw
			bestH = bh
		}
	}
	return bestW, bestH
}

func decodeTrainingImage(path string) (image.Image, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	img, _, err := image.Decode(f)
	return img, err
}

type hashedSample struct {
	sha  string
	hash uint64
}

func auditFinding(code string, sev contract.LintSeverity, sha string, params map[string]any) contract.AuditFinding {
	return contract.AuditFinding{Code: code, Severity: sev, SHA256: sha, Params: params}
}

// Audit evaluates dataset health: dHash near-duplicates, SDXL resolution buckets, corrupt/low-res/oversized checks,
// tag blacklists, trigger presence, and auto-tag confidence distributions.
func (s *Service) Audit(ctx context.Context, access auth.Access, projectName string) (contract.DatasetAuditReport, error) {
	detail, err := s.GetProject(ctx, access, projectName)
	if err != nil {
		return contract.DatasetAuditReport{}, err
	}
	auditPrefs := s.cfg.Prefs().Lora.Audit
	auditTuning := s.cfg.Tuning().Lora.Audit
	bucketPrefs := s.cfg.Tuning().Lora.Bucket
	blacklist := s.buildBlacklistSet(detail.Config)

	var autoScoresBySHA map[string][]contract.AssetTagScore
	if s.deps.Vision != nil {
		var activeSHAs []string
		for _, item := range detail.Items {
			if !item.Excluded {
				activeSHAs = append(activeSHAs, item.SHA256)
			}
		}
		if len(activeSHAs) > 0 {
			_, autoScoresBySHA, _, _, _ = s.deps.Vision.ReadBatchTrainingMetadata(ctx, activeSHAs)
		}
	}

	report := contract.DatasetAuditReport{ProjectName: detail.Summary.Name, BucketCounts: map[string]int{}, Findings: []contract.AuditFinding{}}
	tagFreq := map[string]int{}
	folderCounts := map[string]int{}
	var hashes []hashedSample
	triggerNorm := normalizeTagToken(detail.Summary.TriggerWord)
	for _, item := range detail.Items {
		if item.Excluded {
			report.ExcludedItems++
			continue
		}
		report.ActiveItems++
		if len(item.MaskRects) > 0 {
			report.MaskedItems++
		}
		folder := item.GroupFolder
		if folder == "" {
			folder = "default"
		}
		folderCounts[folder]++
		imgPath, pathErr := s.resolveImagePath(ctx, item.SHA256)
		if pathErr != nil {
			report.Findings = append(report.Findings, auditFinding("IMAGE_MISSING", contract.SeverityError, item.SHA256, nil))
			continue
		}
		img, decErr := decodeTrainingImage(imgPath)
		if decErr != nil {
			report.Findings = append(report.Findings, auditFinding("IMAGE_CORRUPT", contract.SeverityError, item.SHA256, nil))
			continue
		}
		w := img.Bounds().Dx()
		h := img.Bounds().Dy()
		if shortSide := min(w, h); shortSide < auditPrefs.MinShortSideWarn {
			report.Findings = append(report.Findings, auditFinding("LOW_RESOLUTION", contract.SeverityError, item.SHA256, map[string]any{"width": w, "height": h, "minShortSide": auditPrefs.MinShortSideWarn}))
		} else if shortSide < auditPrefs.RecommendedShortSide {
			report.Findings = append(report.Findings, auditFinding("SUBOPTIMAL_RESOLUTION", contract.SeverityWarning, item.SHA256, map[string]any{"width": w, "height": h, "recommendedShortSide": auditPrefs.RecommendedShortSide}))
		}
		if auditPrefs.MaxLongSide > 0 && max(w, h) > auditPrefs.MaxLongSide {
			report.Findings = append(report.Findings, auditFinding("RESOLUTION_TOO_LARGE", contract.SeverityWarning, item.SHA256, map[string]any{"width": w, "height": h, "maxLongSide": auditPrefs.MaxLongSide}))
		}
		bw, bh := AssignSDXLBucket(w, h, bucketPrefs.Area, bucketPrefs.MinSide, bucketPrefs.MaxSide, bucketPrefs.Step)
		report.BucketCounts[fmt.Sprintf("%dx%d", bw, bh)]++
		dh := ComputeDHash(img)
		for _, prev := range hashes {
			if dist := HammingDistance64(prev.hash, dh); dist <= auditTuning.DhashMaxDistance {
				report.Findings = append(report.Findings, auditFinding("NEAR_DUPLICATE", contract.SeverityWarning, item.SHA256,
					map[string]any{"otherSha256": prev.sha, "distance": dist, "maxDistance": auditTuning.DhashMaxDistance}))
				break
			}
		}
		hashes = append(hashes, hashedSample{sha: item.SHA256, hash: dh})
		var blacklistedHits []string
		hasTrigger := triggerNorm == ""
		cleanedCount := 0
		activeNorms := make(map[string]bool)
		for _, tok := range itemCaptionTokens(item) {
			norm := normalizeTagToken(tok)
			if norm == "" {
				continue
			}
			if norm == triggerNorm {
				hasTrigger = true
			}
			if blacklist[norm] {
				blacklistedHits = append(blacklistedHits, tok)
				continue
			}
			activeNorms[norm] = true
			cleanedCount++
			tagFreq[norm]++
		}
		if len(blacklistedHits) > 0 {
			report.Findings = append(report.Findings, auditFinding("BLACKLISTED_TAGS_PRESENT", contract.SeverityWarning, item.SHA256, map[string]any{"tags": blacklistedHits}))
		}
		if !hasTrigger {
			report.Findings = append(report.Findings, auditFinding("MISSING_TRIGGER_WORD", contract.SeverityWarning, item.SHA256, map[string]any{"triggerWord": detail.Summary.TriggerWord}))
		}
		if cleanedCount < auditPrefs.CleanedTagMin {
			report.Findings = append(report.Findings, auditFinding("TOO_FEW_TAGS", contract.SeverityWarning, item.SHA256, map[string]any{"count": cleanedCount, "min": auditPrefs.CleanedTagMin}))
		} else if cleanedCount > auditPrefs.CleanedTagMax {
			report.Findings = append(report.Findings, auditFinding("TOO_MANY_TAGS", contract.SeverityInfo, item.SHA256, map[string]any{"count": cleanedCount, "max": auditPrefs.CleanedTagMax}))
		}
		report.Findings = append(report.Findings, evaluateAutoTagScoreFindings(
			item,
			autoScoresBySHA[item.SHA256],
			blacklist,
			activeNorms,
			auditPrefs.TagScoreStrong,
			auditPrefs.TagScoreWeak,
		)...)
	}
	if report.ActiveItems > 1 && len(folderCounts) > 1 {
		for folder, cnt := range folderCounts {
			if pct := float64(cnt*100) / float64(report.ActiveItems); pct > auditPrefs.CharQuotaWarnPct {
				report.Findings = append(report.Findings, auditFinding("GROUP_QUOTA_SKEW", contract.SeverityInfo, "", map[string]any{"groupFolder": folder, "percent": pct}))
			}
		}
	}
	topTags := make([]contract.AssetTagScore, 0, len(tagFreq))
	if report.ActiveItems > 0 {
		for tag, cnt := range tagFreq {
			topTags = append(topTags, contract.AssetTagScore{Category: "general", Tag: tag, Score: float64(cnt) / float64(report.ActiveItems)})
		}
	}
	slices.SortFunc(topTags, func(a, b contract.AssetTagScore) int {
		if a.Score != b.Score {
			return cmp.Compare(b.Score, a.Score)
		}
		return strings.Compare(a.Tag, b.Tag)
	})
	if auditTuning.TopTagLimit > 0 && len(topTags) > auditTuning.TopTagLimit {
		topTags = topTags[:auditTuning.TopTagLimit]
	}
	report.TopTags = topTags
	return report, nil
}

func (s *Service) Calibrate(ctx context.Context, access auth.Access, projectName string) (contract.ColorCalibrationReport, error) {
	detail, err := s.GetProject(ctx, access, projectName)
	if err != nil {
		return contract.ColorCalibrationReport{}, err
	}
	calPrefs := s.cfg.Prefs().Lora.Calibration
	calTuning := s.cfg.Tuning().Lora.Calibration
	nightSet := s.loadWordSet(calTuning.NightTagsFile)
	sunsetSet := s.loadWordSet(calTuning.SunsetTagsFile)
	lightingSet := s.loadWordSet("data/training/lighting_tags.txt")
	regimes := map[string]int{"daylight": 0, "sunset": 0, "night": 0, "studio": 0}
	var sumL, sumA, sumB float64
	var analyzed int
	for _, item := range detail.Items {
		if item.Excluded {
			continue
		}
		imgPath, pErr := s.resolveImagePath(ctx, item.SHA256)
		if pErr != nil {
			continue
		}
		img, dErr := decodeTrainingImage(imgPath)
		if dErr != nil {
			continue
		}
		stats := ComputeImageLab(img)
		sumL += stats.L
		sumA += stats.A
		sumB += stats.B
		analyzed++
		regimes[ClassifyLightingRegime(stats, itemCaptionTokens(item), nightSet, sunsetSet, lightingSet)]++
	}
	report := contract.ColorCalibrationReport{ProjectName: detail.Summary.Name, RegimeCounts: regimes, Override: detail.CalibrationOverride, Findings: []contract.AuditFinding{}}
	if analyzed > 0 {
		inv := 1.0 / float64(analyzed)
		report.MeanL = sumL * inv
		report.MeanA = sumA * inv
		report.MeanB = sumB * inv
		if math.Abs(report.MeanL-calPrefs.TargetLMean) > calPrefs.LTolerance {
			report.Findings = append(report.Findings, auditFinding("LUMINANCE_DRIFT", contract.SeverityWarning, "",
				map[string]any{"meanL": report.MeanL, "targetL": calPrefs.TargetLMean, "toleranceL": calPrefs.LTolerance}))
		}
		if castMag := math.Hypot(report.MeanA, report.MeanB); castMag > calPrefs.AbCastWarn {
			report.Findings = append(report.Findings, auditFinding("CHROMATIC_CAST", contract.SeverityWarning, "",
				map[string]any{"meanA": report.MeanA, "meanB": report.MeanB, "castNorm": castMag}))
		}
	}
	return report, nil
}

func itemCaptionTokens(item contract.LoraProjectItemView) []string {
	if strings.TrimSpace(item.CaptionOverride) == "" {
		return item.EffectiveTags
	}
	return contract.ParsePromptTokens(item.CaptionOverride)
}

func evaluateAutoTagScoreFindings(
	item contract.LoraProjectItemView,
	scores []contract.AssetTagScore,
	blacklist map[string]bool,
	activeNorms map[string]bool,
	strongThreshold float64,
	weakThreshold float64,
) []contract.AuditFinding {
	if len(scores) == 0 || strings.TrimSpace(item.CaptionOverride) != "" {
		return nil
	}
	strongCount := 0
	var weakTags []string
	for _, sc := range scores {
		if strings.EqualFold(sc.Category, "rating") {
			continue
		}
		norm := normalizeTagToken(sc.Tag)
		if norm == "" || blacklist[norm] || !activeNorms[norm] {
			continue
		}
		if strongThreshold > 0 && sc.Score >= strongThreshold {
			strongCount++
		}
		if weakThreshold > 0 && sc.Score < weakThreshold {
			weakTags = append(weakTags, sc.Tag)
		}
	}
	var findings []contract.AuditFinding
	if len(weakTags) > 0 {
		findings = append(findings, auditFinding("WEAK_CONFIDENCE_TAGS", contract.SeverityInfo, item.SHA256, map[string]any{"tags": weakTags, "weakThreshold": weakThreshold}))
	}
	if strongThreshold > 0 && strongCount == 0 && len(activeNorms) > 0 {
		findings = append(findings, auditFinding("NO_STRONG_CONFIDENCE_TAGS", contract.SeverityWarning, item.SHA256, map[string]any{"strongThreshold": strongThreshold}))
	}
	return findings
}
