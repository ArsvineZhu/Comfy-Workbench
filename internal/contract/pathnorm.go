package contract

import (
	"bytes"
	"compress/zlib"
	"encoding/binary"
	"io"
	"os"
	"path/filepath"
	"strings"
)

const maxPNGDecompressedChunkBytes = 4 << 20 // 4 MiB cap per compressed PNG text chunk

// HasParentTraversal reports whether raw contains any ".." path segment across POSIX '/' or Windows '\' separators.
func HasParentTraversal(raw string) bool {
	for _, seg := range strings.FieldsFunc(raw, func(r rune) bool { return r == '/' || r == '\\' }) {
		if seg == ".." {
			return true
		}
	}
	return false
}

// EvalExistingAncestor resolves symlinks along the deepest existing ancestor of p and re-attaches remaining tail segments.
func EvalExistingAncestor(p string) (string, error) {
	abs, err := filepath.Abs(p)
	if err != nil {
		return "", err
	}
	cur := filepath.Clean(abs)
	var tail []string
	for {
		resolved, evalErr := filepath.EvalSymlinks(cur)
		if evalErr == nil {
			for i := len(tail) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, tail[i])
			}
			return filepath.Clean(resolved), nil
		}
		if !os.IsNotExist(evalErr) {
			// If a dangling symlink itself sits at cur, Lstat succeeds while EvalSymlinks fails with IsNotExist on target;
			// inspect Lstat so a dangling symlink pointing outside root cannot bypass containment!
			return "", evalErr
		}
		if fi, lerr := os.Lstat(cur); lerr == nil && (fi.Mode()&os.ModeSymlink) != 0 {
			target, rerr := os.Readlink(cur)
			if rerr != nil {
				return "", rerr
			}
			if !filepath.IsAbs(target) {
				target = filepath.Join(filepath.Dir(cur), target)
			}
			resolvedTarget, terr := EvalExistingAncestor(target)
			if terr != nil {
				return "", terr
			}
			for i := len(tail) - 1; i >= 0; i-- {
				resolvedTarget = filepath.Join(resolvedTarget, tail[i])
			}
			return filepath.Clean(resolvedTarget), nil
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return filepath.Clean(abs), nil
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}
}

// IsWithinRoot checks whether candidate resolves inside root after symlink evaluation of existing ancestors
// (including dangling symlinks) and rejects parent traversal.
func IsWithinRoot(root, candidate string) bool {
	if strings.TrimSpace(root) == "" || strings.TrimSpace(candidate) == "" {
		return false
	}
	realRoot, err := EvalExistingAncestor(root)
	if err != nil {
		return false
	}
	realCand, err := EvalExistingAncestor(candidate)
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(realRoot, realCand)
	if err != nil {
		return false
	}
	rel = filepath.Clean(rel)
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel))
}

// ExtractPNGTextChunks extracts all uncompressed and zlib-compressed text payloads (tEXt, zTXt, iTXt) from a PNG byte slice.
func ExtractPNGTextChunks(raw []byte) []string {
	const pngSig = "\x89PNG\r\n\x1a\n"
	if len(raw) < len(pngSig) || string(raw[:len(pngSig)]) != pngSig {
		return nil
	}
	var out []string
	pos := len(pngSig)
	for pos+12 <= len(raw) {
		chunkLen := int(binary.BigEndian.Uint32(raw[pos : pos+4]))
		if chunkLen < 0 || pos+12+chunkLen > len(raw) {
			break
		}
		chunkType := string(raw[pos+4 : pos+8])
		data := raw[pos+8 : pos+8+chunkLen]
		pos += 12 + chunkLen

		switch chunkType {
		case "tEXt":
			if nul := bytes.IndexByte(data, 0); nul >= 0 && nul+1 < len(data) {
				if txt := strings.TrimSpace(string(data[nul+1:])); txt != "" {
					out = append(out, txt)
				}
			} else if txt := strings.TrimSpace(string(data)); txt != "" {
				out = append(out, txt)
			}
		case "zTXt":
			if nul := bytes.IndexByte(data, 0); nul >= 0 && nul+2 <= len(data) && data[nul+1] == 0 {
				if inflated, ok := inflateZlibBounded(data[nul+2:]); ok {
					if txt := strings.TrimSpace(inflated); txt != "" {
						out = append(out, txt)
					}
				}
			}
		case "iTXt":
			if txt := decodeITXtChunk(data); txt != "" {
				out = append(out, txt)
			}
		case "IEND":
			return out
		}
	}
	return out
}

func decodeITXtChunk(data []byte) string {
	nul := bytes.IndexByte(data, 0)
	if nul < 0 || nul+3 > len(data) {
		return ""
	}
	compFlag := data[nul+1]
	compMethod := data[nul+2]
	rest := data[nul+3:]
	// Skip language tag + NUL and translated keyword + NUL
	for range 2 {
		idx := bytes.IndexByte(rest, 0)
		if idx < 0 {
			return ""
		}
		rest = rest[idx+1:]
	}
	if compFlag == 1 {
		if compMethod != 0 {
			return ""
		}
		inflated, ok := inflateZlibBounded(rest)
		if !ok {
			return ""
		}
		return strings.TrimSpace(inflated)
	}
	return strings.TrimSpace(string(rest))
}

func inflateZlibBounded(compressed []byte) (string, bool) {
	zr, err := zlib.NewReader(bytes.NewReader(compressed))
	if err != nil {
		return "", false
	}
	defer func() { _ = zr.Close() }()
	buf, err := io.ReadAll(io.LimitReader(zr, maxPNGDecompressedChunkBytes+1))
	if err != nil || len(buf) > maxPNGDecompressedChunkBytes {
		return "", false
	}
	return string(buf), true
}
