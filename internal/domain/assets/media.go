package assets

import (
	"bytes"
	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"context"
	"database/sql"
	"errors"
	"image"
	"image/color"
	_ "image/jpeg" // register JPEG decoder for thumbnail generation
	"image/png"
	"io"
	"os"
	"path/filepath"
	"strings" // Register standard JPEG format decoder for image.Decode and image.DecodeConfig.
)

const mediaOriginal contract.MediaVariant = "original"

func isValidSHA256Hex(sha string) bool {
	if len(sha) != (1 << 6) {
		return false
	}
	for i := range len(sha) {
		ch := sha[i]
		if (ch < '0' || ch > '9') && (ch < 'a' || ch > 'f') {
			return false
		}
	}
	return true
}

func hasParentTraversal(raw string) bool {
	for _, seg := range strings.FieldsFunc(filepath.ToSlash(raw), func(r rune) bool { return r == '/' }) {
		if seg == ".." {
			return true
		}
	}
	return false
}

func isWithinResolvedRoot(root, candidate string) bool {
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return false
	}
	if realR, rErr := filepath.EvalSymlinks(absRoot); rErr == nil {
		absRoot = realR
	}
	absCand, err := filepath.Abs(candidate)
	if err != nil {
		return false
	}
	realCand, err := filepath.EvalSymlinks(absCand)
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(absRoot, realCand)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// BlobPath resolves the physical content-addressed path of an asset blob.
func (s *Service) BlobPath(sha string) (string, error) {
	if s.blobs == nil {
		return "", diag.NewFault(contract.ErrDataDirUnusable, "blob store not configured", nil)
	}
	clean := strings.ToLower(strings.TrimSpace(sha))
	if !isValidSHA256Hex(clean) {
		return "", diag.NewFault(contract.ErrValidation, "invalid asset sha256", map[string]any{"sha256": sha})
	}
	return s.blobs.Path(clean)
}

func (s *Service) thumbCachePath(sha string) string {
	return filepath.Join(s.dataDir, "cache", "thumbs", sha+".png")
}

func (s *Service) maskPath(sha string) string {
	return filepath.Join(s.dataDir, "assets", "masks", sha+".png")
}

func (s *Service) readMediaStream(ctx context.Context, variant contract.MediaVariant, sha string) (*catalog.MediaStream, error) {
	sha = strings.ToLower(strings.TrimSpace(sha))
	if !isValidSHA256Hex(sha) {
		return nil, diag.NewFault(contract.ErrNotFound, "asset not found", map[string]any{"sha256": sha})
	}
	var mimeType string
	if err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		sErr := q.QueryRowContext(ctx, `SELECT mime_type FROM assets WHERE sha256 = ?`, sha).Scan(&mimeType)
		if errors.Is(sErr, sql.ErrNoRows) {
			return diag.NewFault(contract.ErrNotFound, "asset not found", map[string]any{"sha256": sha})
		}
		return sErr
	}); err != nil {
		return nil, err
	}
	if s.blobs == nil || !s.blobs.Exists(sha) {
		return nil, diag.NewFault(contract.ErrNotFound, "asset blob missing on disk", map[string]any{"sha256": sha})
	}
	sens := contract.SensSensitiveImage
	if s.safety != nil {
		blocked, sv, sErr := s.safety.MediaPolicyBlocked(ctx, sha)
		if sErr != nil {
			return nil, diag.Wrap(sErr, contract.ErrForbidden, "content safety policy check failed", map[string]any{"sha256": sha})
		}
		if blocked {
			return nil, diag.NewFault(contract.ErrForbidden, "media stream blocked by content safety policy", map[string]any{"sha256": sha, "level": string(sv.Level)})
		}
		if sv.Level == contract.SafetySafe && !sv.Blurred {
			sens = contract.SensSafeImage
		}
	}
	resRef := contract.ResourceRef{Kind: contract.ResAsset, ID: sha}
	wrap := func(rc io.ReadCloser, mt string, err error) (*catalog.MediaStream, error) {
		if err != nil {
			return nil, err
		}
		return &catalog.MediaStream{
			Reader:      rc,
			MimeType:    mt,
			Area:        contract.AreaAssets,
			Resource:    &resRef,
			Sensitivity: sens,
		}, nil
	}
	switch variant {
	case contract.MediaBlob, mediaOriginal:
		rc, err := s.blobs.Open(sha)
		return wrap(rc, mimeType, err)
	case contract.MediaThumb:
		if strings.EqualFold(mimeType, "image/webp") {
			rc, err := s.blobs.Open(sha)
			return wrap(rc, mimeType, err)
		}
		cachePath := s.thumbCachePath(sha)
		if f, err := os.Open(cachePath); err == nil {
			return wrap(f, "image/png", nil)
		}
		rc, err := s.blobs.Open(sha)
		if err != nil {
			return nil, err
		}
		srcBytes, rErr := io.ReadAll(rc)
		_ = rc.Close()
		if rErr != nil {
			return nil, rErr
		}
		thumbDim := 0x180
		if s.cfg != nil && s.cfg.Tuning().Assets.ThumbnailDim > 0 {
			thumbDim = s.cfg.Tuning().Assets.ThumbnailDim
		}
		pngBytes, tErr := generatePNGThumbnail(srcBytes, thumbDim)
		if tErr != nil {
			return wrap(io.NopCloser(bytes.NewReader(srcBytes)), mimeType, nil)
		}
		if s.dataDir != "" {
			if cErr := store.CommitBytes(cachePath, pngBytes); cErr != nil {
				return nil, cErr
			}
		}
		return wrap(io.NopCloser(bytes.NewReader(pngBytes)), "image/png", nil)
	case contract.MediaMask:
		f, err := os.Open(s.maskPath(sha))
		if errors.Is(err, os.ErrNotExist) {
			return nil, diag.Wrap(err, contract.ErrNotFound, "asset mask not found", map[string]any{"sha256": sha})
		}
		return wrap(f, "image/png", err)
	default:
		return nil, diag.NewFault(contract.ErrValidation, "unsupported media variant", map[string]any{"variant": string(variant)})
	}
}

func generatePNGThumbnail(srcBytes []byte, maxSide int) ([]byte, error) {
	if maxSide <= 0 {
		maxSide = 0x180
	}
	srcImg, _, err := image.Decode(bytes.NewReader(srcBytes))
	if err != nil {
		return nil, diag.Wrap(err, contract.ErrValidation, "cannot decode image for thumbnail", nil)
	}
	b := srcImg.Bounds()
	if b.Dx() <= 0 || b.Dy() <= 0 {
		return nil, diag.NewFault(contract.ErrValidation, "decoded image has empty dimensions", nil)
	}
	dw, dh := fitDimensions(b.Dx(), b.Dy(), maxSide)
	outImg := resizeBoxNRGBA(srcImg, dw, dh)
	var out bytes.Buffer
	if encErr := png.Encode(&out, outImg); encErr != nil {
		return nil, encErr
	}
	return out.Bytes(), nil
}

func fitDimensions(w, h, maxSide int) (int, int) {
	if w <= maxSide && h <= maxSide {
		return max(1, w), max(1, h)
	}
	if w >= h {
		return maxSide, max(1, (h*maxSide+w/2)/w)
	}
	return max(1, (w*maxSide+h/2)/h), maxSide
}

func resizeBoxNRGBA(src image.Image, dstW, dstH int) *image.NRGBA {
	sb := src.Bounds()
	sw := sb.Dx()
	sh := sb.Dy()
	dst := image.NewNRGBA(image.Rect(0, 0, dstW, dstH))
	for dy := range dstH {
		sy0 := sb.Min.Y + (dy*sh)/dstH
		sy1 := max(sy0+1, min(sb.Max.Y, sb.Min.Y+((dy+1)*sh+dstH-1)/dstH))
		for dx := range dstW {
			sx0 := sb.Min.X + (dx*sw)/dstW
			sx1 := max(sx0+1, min(sb.Max.X, sb.Min.X+((dx+1)*sw+dstW-1)/dstW))
			var rSum uint64
			var gSum uint64
			var bSum uint64
			var aSum uint64
			var samples uint64
			for sy := sy0; sy < sy1; sy++ {
				for sx := sx0; sx < sx1; sx++ {
					r, g, b, a := src.At(sx, sy).RGBA()
					rSum += uint64(r >> 0x08)
					gSum += uint64(g >> 0x08)
					bSum += uint64(b >> 0x08)
					aSum += uint64(a >> 0x08)
					samples++
				}
			}
			samples = max(1, samples)
			dst.SetNRGBA(dx, dy, color.NRGBA{
				R: uint8(rSum / samples),
				G: uint8(gSum / samples),
				B: uint8(bSum / samples),
				A: uint8(aSum / samples),
			})
		}
	}
	return dst
}
