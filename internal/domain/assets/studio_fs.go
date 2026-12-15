package assets

import (
	"bytes"
	"cmp"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"compress/zlib"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"image"
	"image/png"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

var (
	imageFileExts = []string{".png", ".jpg", ".jpeg", ".webp"}
	pngMagic      = [0x08]byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}
)

type parsedImageMeta struct {
	width      int
	height     int
	mimeType   string
	promptMeta map[string]any
}

func walkFilesByExt(root string, exts []string) []string {
	var found []string
	if st, err := os.Stat(root); err == nil && st.IsDir() {
		_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, wErr error) error {
			if wErr == nil && !d.IsDir() && slices.Contains(exts, strings.ToLower(filepath.Ext(d.Name()))) && contract.IsWithinRoot(root, p) {
				found = append(found, p)
			}
			return nil
		})
	}
	return found
}

func (s *Service) resolveStudioFolder(folder string) (string, string, error) {
	switch f := strings.ToLower(strings.TrimSpace(folder)); f {
	case "input", "output":
		return f, filepath.Join(s.comfyRoot, f), nil
	default:
		return "", "", diag.NewFault(contract.ErrValidation, "studio media folder must be 'input' or 'output'", map[string]any{"folder": folder})
	}
}

func inspectStudioFile(folder, root, fullPath string, withMeta bool) (contract.StudioMediaItem, error) {
	st, err := os.Stat(fullPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return contract.StudioMediaItem{}, diag.Wrap(err, contract.ErrNotFound, "studio media file not found", map[string]any{"path": fullPath})
		}
		return contract.StudioMediaItem{}, err
	}
	rel, err := filepath.Rel(root, fullPath)
	if err != nil || strings.HasPrefix(rel, "..") || !contract.IsWithinRoot(root, fullPath) {
		return contract.StudioMediaItem{}, diag.NewFault(contract.ErrValidation, "path escapes studio media folder", nil)
	}
	raw, err := os.ReadFile(fullPath)
	if err != nil {
		return contract.StudioMediaItem{}, err
	}
	meta, err := inspectImageBytes(raw)
	if err != nil {
		return contract.StudioMediaItem{}, err
	}
	sum := sha256.Sum256(raw)
	item := contract.StudioMediaItem{
		Folder:     folder,
		RelPath:    filepath.ToSlash(rel),
		Name:       filepath.Base(fullPath),
		MimeType:   meta.mimeType,
		SizeBytes:  st.Size(),
		Width:      meta.width,
		Height:     meta.height,
		SHA256:     hex.EncodeToString(sum[:]),
		ModifiedAt: st.ModTime().UTC(),
	}
	if withMeta {
		item.PromptMeta = meta.promptMeta
	}
	return item, nil
}

// ListStudioMedia lists image files inside ComfyUI's input and/or output directories.
func (s *Service) ListStudioMedia(_ context.Context, folder string) ([]contract.StudioMediaItem, error) {
	folders := []string{"input", "output"}
	if strings.TrimSpace(folder) != "" {
		f, _, err := s.resolveStudioFolder(folder)
		if err != nil {
			return nil, err
		}
		folders = []string{f}
	}
	items := []contract.StudioMediaItem{}
	for _, f := range folders {
		root := filepath.Join(s.comfyRoot, f)
		for _, path := range walkFilesByExt(root, imageFileExts) {
			if item, iErr := inspectStudioFile(f, root, path, false); iErr == nil {
				items = append(items, item)
			}
		}
	}
	slices.SortFunc(items, func(a, b contract.StudioMediaItem) int {
		return cmp.Or(b.ModifiedAt.Compare(a.ModifiedAt), strings.Compare(a.RelPath, b.RelPath))
	})
	return items, nil
}

// SyncStudioMedia scans ComfyUI input/output media directories and optionally ingests images into content-addressed storage.
func (s *Service) SyncStudioMedia(ctx context.Context, folder string, ingest bool) ([]contract.StudioMediaItem, error) {
	items, err := s.ListStudioMedia(ctx, folder)
	if err != nil || !ingest {
		return items, err
	}
	for i := range items {
		full := filepath.Join(s.comfyRoot, items[i].Folder, filepath.FromSlash(items[i].RelPath))
		if detail, iErr := s.IngestFile(ctx, full, "studio_"+items[i].Folder); iErr == nil {
			items[i].SHA256 = detail.Summary.SHA256
			items[i].PromptMeta = detail.PromptMeta
		}
	}
	return items, nil
}

// StudioMediaMetadata extracts dimensions, SHA-256, and PNG prompt/workflow metadata for a specific ComfyUI media file.
func (s *Service) StudioMediaMetadata(_ context.Context, folder, relPath string) (contract.StudioMediaItem, error) {
	f, root, err := s.resolveStudioFolder(folder)
	if err != nil {
		return contract.StudioMediaItem{}, err
	}
	if contract.HasParentTraversal(relPath) {
		return contract.StudioMediaItem{}, diag.NewFault(contract.ErrValidation, "invalid studio media relative path", map[string]any{"relPath": relPath})
	}
	cleanRel := filepath.Clean(filepath.FromSlash(strings.TrimSpace(relPath)))
	if cleanRel == "." || cleanRel == "" || strings.HasPrefix(cleanRel, "..") || filepath.IsAbs(cleanRel) {
		return contract.StudioMediaItem{}, diag.NewFault(contract.ErrValidation, "invalid studio media relative path", map[string]any{"relPath": relPath})
	}
	return inspectStudioFile(f, root, filepath.Join(root, cleanRel), true)
}

// StudioMediaModels lists available checkpoints and LoRAs under ComfyUI's models directory.
func (s *Service) StudioMediaModels(_ context.Context) (contract.StudioMediaModels, error) {
	listWeights := func(sub string) []string {
		root := filepath.Join(s.comfyRoot, "models", sub)
		names := []string{}
		for _, p := range walkFilesByExt(root, []string{".safetensors", ".ckpt", ".pt"}) {
			if rel, rErr := filepath.Rel(root, p); rErr == nil {
				names = append(names, filepath.ToSlash(rel))
			}
		}
		slices.Sort(names)
		return names
	}
	return contract.StudioMediaModels{
		Checkpoints: listWeights("checkpoints"),
		Loras:       listWeights("loras"),
	}, nil
}

func inspectImageBytes(data []byte) (parsedImageMeta, error) {
	if len(data) < 0x0c {
		return parsedImageMeta{}, diag.NewFault(contract.ErrValidation, "image payload too short", nil)
	}
	if bytes.Equal(data[:0x08], pngMagic[:]) {
		cfg, err := png.DecodeConfig(bytes.NewReader(data))
		if err != nil {
			return parsedImageMeta{}, diag.Wrap(err, contract.ErrValidation, "invalid png header", nil)
		}
		return parsedImageMeta{
			width:      cfg.Width,
			height:     cfg.Height,
			mimeType:   "image/png",
			promptMeta: extractPNGTextChunks(data),
		}, nil
	}
	if data[0] == 0xff && data[1] == 0xd8 {
		cfg, _, err := image.DecodeConfig(bytes.NewReader(data))
		if err != nil {
			return parsedImageMeta{}, diag.Wrap(err, contract.ErrValidation, "invalid jpeg header", nil)
		}
		return parsedImageMeta{width: cfg.Width, height: cfg.Height, mimeType: "image/jpeg"}, nil
	}
	if string(data[:0x04]) == "RIFF" && string(data[0x08:0x0c]) == "WEBP" {
		w, h, err := parseWebPDimensions(data)
		return parsedImageMeta{width: w, height: h, mimeType: "image/webp"}, err
	}
	return parsedImageMeta{}, diag.NewFault(contract.ErrValidation, "unsupported image format (expected png, jpeg, or webp)", nil)
}

func parseWebPDimensions(data []byte) (int, int, error) {
	if len(data) < 0x1e {
		return 0, 0, diag.NewFault(contract.ErrValidation, "truncated webp header", nil)
	}
	chunkTag := string(data[0x0c:0x10])
	payload := data[0x14:]
	switch chunkTag {
	case "VP8X":
		if len(payload) < 0x0a {
			return 0, 0, diag.NewFault(contract.ErrValidation, "truncated webp VP8X chunk", nil)
		}
		w := 1 + (int(payload[0x04]) | (int(payload[0x05]) << 0x08) | (int(payload[0x06]) << 0x10))
		h := 1 + (int(payload[0x07]) | (int(payload[0x08]) << 0x08) | (int(payload[0x09]) << 0x10))
		return w, h, nil
	case "VP8L":
		if len(payload) < 0x05 || payload[0] != 0x2f {
			return 0, 0, diag.NewFault(contract.ErrValidation, "invalid webp VP8L signature", nil)
		}
		bits := binary.LittleEndian.Uint32(payload[1:0x05])
		return int(bits&0x3fff) + 1, int((bits>>0x0e)&0x3fff) + 1, nil
	case "VP8 ":
		if len(payload) < 0x0a || payload[0x03] != 0x9d || payload[0x04] != 0x01 || payload[0x05] != 0x2a {
			return 0, 0, diag.NewFault(contract.ErrValidation, "invalid webp VP8 frame header", nil)
		}
		w := int(binary.LittleEndian.Uint16(payload[0x06:0x08]) & 0x3fff)
		h := int(binary.LittleEndian.Uint16(payload[0x08:0x0a]) & 0x3fff)
		return w, h, nil
	default:
		return 0, 0, diag.NewFault(contract.ErrValidation, "unrecognized webp chunk "+chunkTag, nil)
	}
}

func extractPNGTextChunks(data []byte) map[string]any {
	if len(data) < 0x08 || !bytes.Equal(data[:0x08], pngMagic[:]) {
		return nil
	}
	out := make(map[string]any)
	for pos := 0x08; pos+0x0c <= len(data); {
		length := int(binary.BigEndian.Uint32(data[pos : pos+0x04]))
		if length < 0 || pos+0x0c+length > len(data) {
			break
		}
		cType := string(data[pos+0x04 : pos+0x08])
		chunk := data[pos+0x08 : pos+0x08+length]
		pos += 0x0c + length
		if cType == "IEND" {
			break
		}
		var key string
		var val string
		var ok bool
		switch cType {
		case "tEXt":
			if nul := bytes.IndexByte(chunk, 0); nul > 0 {
				key = strings.TrimSpace(string(chunk[:nul]))
				val = string(chunk[nul+1:])
				ok = true
			}
		case "zTXt":
			if nul := bytes.IndexByte(chunk, 0); nul > 0 && nul+2 <= len(chunk) && chunk[nul+1] == 0 {
				txt, err := inflateBoundedZlib(chunk[nul+2:])
				key = strings.TrimSpace(string(chunk[:nul]))
				val = txt
				ok = err == nil
			}
		case "iTXt":
			key, val, ok = decodeITXTChunk(chunk)
		}
		if ok && key != "" {
			storePromptMetaEntry(out, key, val)
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func decodeITXTChunk(chunk []byte) (string, string, bool) {
	nul := bytes.IndexByte(chunk, 0)
	if nul <= 0 || nul+0x03 > len(chunk) {
		return "", "", false
	}
	key := strings.TrimSpace(string(chunk[:nul]))
	compFlag := chunk[nul+1]
	compMethod := chunk[nul+2]
	rest := chunk[nul+0x03:]
	for range 2 {
		end := bytes.IndexByte(rest, 0)
		if end < 0 {
			return "", "", false
		}
		rest = rest[end+1:]
	}
	if compFlag == 1 {
		if compMethod != 0 {
			return "", "", false
		}
		inflated, err := inflateBoundedZlib(rest)
		return key, inflated, err == nil
	}
	return key, string(rest), true
}

func inflateBoundedZlib(compressed []byte) (string, error) {
	zr, err := zlib.NewReader(bytes.NewReader(compressed))
	if err != nil {
		return "", err
	}
	defer func() { _ = zr.Close() }()
	raw, err := io.ReadAll(io.LimitReader(zr, 1<<23))
	return string(raw), err
}

func storePromptMetaEntry(dst map[string]any, rawKey, rawVal string) {
	key := strings.TrimSpace(rawKey)
	lowerKey := strings.ToLower(key)
	cleanVal := diag.RedactString(strings.TrimSpace(rawVal))
	if cleanVal == "" {
		return
	}
	switch lowerKey {
	case "prompt", "workflow":
		var parsed any
		if json.Unmarshal([]byte(cleanVal), &parsed) == nil && parsed != nil {
			dst[lowerKey] = parsed
			return
		}
		dst[lowerKey] = cleanVal
	case "parameters":
		dst["parameters"] = cleanVal
		if parsed := parseA1111Parameters(cleanVal); len(parsed) > 0 {
			dst["parsedParameters"] = parsed
		}
	default:
		dst[key] = cleanVal
	}
}

func parseA1111Parameters(text string) map[string]string {
	out := make(map[string]string)
	var posLines []string
	var negLines []string
	inNeg := false
	for _, line := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		trimmed := strings.TrimSpace(line)
		switch {
		case strings.HasPrefix(trimmed, "Negative prompt:"):
			inNeg = true
			if rem := strings.TrimSpace(strings.TrimPrefix(trimmed, "Negative prompt:")); rem != "" {
				negLines = append(negLines, rem)
			}
		case strings.HasPrefix(trimmed, "Steps:"):
			for _, kv := range strings.Split(trimmed, ",") {
				if colon := strings.IndexByte(kv, ':'); colon > 0 {
					k := strings.TrimSpace(kv[:colon])
					v := strings.TrimSpace(kv[colon+1:])
					if k != "" && v != "" {
						out[k] = v
					}
				}
			}
		case inNeg:
			negLines = append(negLines, trimmed)
		case trimmed != "":
			posLines = append(posLines, trimmed)
		}
	}
	if len(posLines) > 0 {
		out["positive"] = strings.Join(posLines, "\n")
	}
	if len(negLines) > 0 {
		out["negative"] = strings.Join(negLines, "\n")
	}
	return out
}
