package training

import (
	"archive/tar"
	"bytes"
	"cmp"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"compress/gzip"
	"context"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"strings"
)

// Prepare materializes the sd-scripts dataset directory, cleaned .txt captions, RGBA alpha-masked PNGs, and TOML configs.
func (s *Service) Prepare(ctx context.Context, access auth.Access, in contract.LoraPrepareInput) (contract.LoraPreparedDatasetView, error) {
	view, _, err := s.prepareWithPlan(ctx, access, in)
	return view, err
}

func (s *Service) prepareWithPlan(ctx context.Context, access auth.Access, in contract.LoraPrepareInput) (contract.LoraPreparedDatasetView, contract.TrainingPlanView, error) {
	detail, err := s.GetProject(ctx, access, in.ProjectName)
	if err != nil {
		return contract.LoraPreparedDatasetView{}, contract.TrainingPlanView{}, err
	}
	defaultTrainingRoot := filepath.Join(s.dataDir, "training")
	outDir := strings.TrimSpace(in.OutputDir)
	if outDir == "" {
		outDir = filepath.Join(defaultTrainingRoot, detail.Summary.Name)
	} else {
		if contract.HasParentTraversal(outDir) {
			return contract.LoraPreparedDatasetView{}, contract.TrainingPlanView{}, diag.NewFault(contract.ErrValidation, "outputDir must not contain parent traversal segments", map[string]any{"outputDir": in.OutputDir})
		}
		outDir = filepath.Clean(outDir)
		if !access.IsOwner() && access.CallerID() != "" && !contract.IsWithinRoot(defaultTrainingRoot, outDir) {
			return contract.LoraPreparedDatasetView{}, contract.TrainingPlanView{}, diag.NewFault(contract.ErrValidation, "non-owner callers may only prepare datasets within the managed training directory", map[string]any{"outputDir": in.OutputDir})
		}
	}
	subsetDir := filepath.Join(outDir, "02_dataset", "1_subject")
	if err := os.MkdirAll(subsetDir, 0o700); err != nil {
		return contract.LoraPreparedDatasetView{}, contract.TrainingPlanView{}, diag.Wrap(err, contract.ErrDataDirUnusable, "failed to create training dataset subset directory", nil)
	}
	blacklist := s.buildBlacklistSet(detail.Config)
	trigger := strings.TrimSpace(detail.Summary.TriggerWord)
	activeImages := 0
	maskedImages := 0
	for idx, item := range detail.Items {
		if item.Excluded {
			continue
		}
		srcPath, pErr := s.resolveImagePath(ctx, item.SHA256)
		if pErr != nil {
			return contract.LoraPreparedDatasetView{}, contract.TrainingPlanView{}, pErr
		}
		img, dErr := decodeTrainingImage(srcPath)
		if dErr != nil {
			return contract.LoraPreparedDatasetView{}, contract.TrainingPlanView{}, diag.Wrap(dErr, contract.ErrValidation, "cannot decode dataset image during prepare", map[string]any{"sha256": item.SHA256})
		}
		shortSHA := item.SHA256
		if len(shortSHA) > 0x0c {
			shortSHA = shortSHA[:0x0c]
		}
		stem := fmt.Sprintf("%04d_%s", idx+1, shortSHA)
		var pngBytes []byte
		if len(item.MaskRects) > 0 {
			if pngBytes, err = encodeLosslessPNG(buildAlphaMaskedNRGBA(img, item.MaskRects)); err != nil {
				return contract.LoraPreparedDatasetView{}, contract.TrainingPlanView{}, err
			}
			maskedImages++
		} else {
			rawBytes, rErr := os.ReadFile(srcPath)
			if rErr != nil {
				return contract.LoraPreparedDatasetView{}, contract.TrainingPlanView{}, rErr
			}
			if isPNGHeader(rawBytes) {
				pngBytes = rawBytes
			} else if pngBytes, err = encodeLosslessPNG(buildAlphaMaskedNRGBA(img, nil)); err != nil {
				return contract.LoraPreparedDatasetView{}, contract.TrainingPlanView{}, err
			}
		}
		if err := store.CommitBytes(filepath.Join(subsetDir, stem+".png"), pngBytes); err != nil {
			return contract.LoraPreparedDatasetView{}, contract.TrainingPlanView{}, err
		}
		caption := cleanItemCaption(itemCaptionTokens(item), trigger, blacklist)
		if err := store.CommitBytes(filepath.Join(subsetDir, stem+".txt"), []byte(caption)); err != nil {
			return contract.LoraPreparedDatasetView{}, contract.TrainingPlanView{}, err
		}
		activeImages++
	}
	if activeImages == 0 {
		return contract.LoraPreparedDatasetView{}, contract.TrainingPlanView{}, diag.NewFault(contract.ErrValidation, "project has zero active images to prepare", map[string]any{"projectName": detail.Summary.Name})
	}
	hasMasks := maskedImages > 0
	plan, err := s.computePlan(detail, activeImages, hasMasks, in.VramMiB)
	if err != nil {
		return contract.LoraPreparedDatasetView{}, contract.TrainingPlanView{}, err
	}
	datasetTOMLPath := filepath.Join(outDir, "dataset.toml")
	trainTOMLPath := filepath.Join(outDir, "train_config.toml")
	dsBytes, err := s.RenderDatasetTOML(plan, subsetDir, hasMasks)
	if err != nil {
		return contract.LoraPreparedDatasetView{}, contract.TrainingPlanView{}, err
	}
	if err := store.CommitBytes(datasetTOMLPath, dsBytes); err != nil {
		return contract.LoraPreparedDatasetView{}, contract.TrainingPlanView{}, err
	}
	trBytes, err := s.RenderTrainConfigTOML(plan, datasetTOMLPath, filepath.Join(outDir, "04_output", "checkpoints"))
	if err != nil {
		return contract.LoraPreparedDatasetView{}, contract.TrainingPlanView{}, err
	}
	if err := store.CommitBytes(trainTOMLPath, trBytes); err != nil {
		return contract.LoraPreparedDatasetView{}, contract.TrainingPlanView{}, err
	}
	return contract.LoraPreparedDatasetView{
		ProjectName: detail.Summary.Name, OutputDir: outDir, SubsetDir: subsetDir,
		DatasetConfigPath: datasetTOMLPath, TrainConfigPath: trainTOMLPath,
		ActiveImages: activeImages, MaskedImages: maskedImages,
		AlphaMaskEnabled: hasMasks, MaskedLossEnabled: plan.MaskedLoss,
	}, plan, nil
}

func buildAlphaMaskedNRGBA(src image.Image, rects []contract.WatermarkRect) *image.NRGBA {
	b := src.Bounds()
	w := b.Dx()
	h := b.Dy()
	dst := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			r16, g16, b16, _ := src.At(b.Min.X+x, b.Min.Y+y).RGBA()
			dst.SetNRGBA(x, y, color.NRGBA{R: uint8(r16 >> 8), G: uint8(g16 >> 8), B: uint8(b16 >> 8), A: 0xff})
		}
	}
	for _, rect := range rects {
		x0 := max(0, min(w, int(math.Floor(rect.X*float64(w)))))
		y0 := max(0, min(h, int(math.Floor(rect.Y*float64(h)))))
		x1 := max(0, min(w, int(math.Ceil((rect.X+rect.W)*float64(w)))))
		y1 := max(0, min(h, int(math.Ceil((rect.Y+rect.H)*float64(h)))))
		for y := y0; y < y1; y++ {
			for x := x0; x < x1; x++ {
				px := dst.NRGBAAt(x, y)
				px.A = 0x00
				dst.SetNRGBA(x, y, px)
			}
		}
	}
	return dst
}

func encodeLosslessPNG(img image.Image) ([]byte, error) {
	var buf bytes.Buffer
	enc := png.Encoder{CompressionLevel: png.DefaultCompression}
	if err := enc.Encode(&buf, img); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func isPNGHeader(raw []byte) bool {
	return len(raw) >= (1<<3) && raw[0] == 0x89 && raw[1] == 0x50 && raw[2] == 0x4e && raw[1+2] == 0x47
}

func cleanItemCaption(tokens []string, trigger string, blacklist map[string]bool) string {
	seen := map[string]bool{}
	out := []string{}
	for _, trigTok := range contract.ParsePromptTokens(trigger) {
		if norm := normalizeTagToken(trigTok); norm != "" && !seen[norm] {
			seen[norm], out = true, append(out, trigTok)
		}
	}
	for _, rawTok := range tokens {
		trimmed := strings.TrimSpace(rawTok)
		if norm := normalizeTagToken(trimmed); norm != "" && !seen[norm] && !blacklist[norm] {
			seen[norm], out = true, append(out, trimmed)
		}
	}
	return strings.Join(out, ", ")
}

func archiveDirectoryTarGz(srcDir, dstTarGz string) error {
	if err := os.MkdirAll(filepath.Dir(dstTarGz), 0o700); err != nil {
		return err
	}
	tmpFile, err := os.CreateTemp(filepath.Dir(dstTarGz), ".bundle-*.tar.gz.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmpFile.Name()
	absDst, _ := filepath.Abs(dstTarGz)
	absTmp, _ := filepath.Abs(tmpPath)
	cleanupTmp := func() {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
	}

	gz := gzip.NewWriter(tmpFile)
	tw := tar.NewWriter(gz)
	walkErr := filepath.WalkDir(srcDir, func(path string, d fs.DirEntry, wErr error) error {
		if wErr != nil {
			return wErr
		}
		if d.Type()&fs.ModeSymlink != 0 {
			return nil
		}
		if absPath, aErr := filepath.Abs(path); aErr == nil && ((absDst != "" && absPath == absDst) || (absTmp != "" && absPath == absTmp)) {
			return nil
		}
		rel, err := filepath.Rel(srcDir, path)
		if err != nil || rel == "." {
			return err
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		hdr, err := tar.FileInfoHeader(info, "")
		if err != nil {
			return err
		}
		hdr.Name = filepath.ToSlash(rel)
		if err := tw.WriteHeader(hdr); err != nil || d.IsDir() {
			return err
		}
		f, err := os.Open(path)
		if err != nil {
			return err
		}
		_, copyErr := io.Copy(tw, f)
		_ = f.Close()
		return copyErr
	})
	if err := cmp.Or(walkErr, tw.Close(), gz.Close(), tmpFile.Sync(), tmpFile.Close()); err != nil {
		cleanupTmp()
		return err
	}
	_ = os.Chmod(tmpPath, 0o600)
	if err := os.Rename(tmpPath, dstTarGz); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}
