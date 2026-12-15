package dictionary

import (
	"bytes"
	"cmp"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"crypto/sha256"
	"encoding/binary"
	"encoding/csv"
	"encoding/gob"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

const (
	zstdSingleSegFCS32 = 0xa0
	zstdMaxRawBlock    = 1 << 16
)

var zstdFrameMagic = [0x04]byte{0x28, 0xb5, 0x2f, 0xfd}

type cachedSnapshot struct {
	Digest  [sha256.Size]byte
	Records []indexedTag
}

func loadStaticIndex(repoRoot, cachePath string, maxCSVBytes int64) (*staticIndex, error) {
	tagsDir := filepath.Join(repoRoot, "data", "tags")
	danbooruPath := filepath.Join(tagsDir, "danbooru.csv")
	zhPath := filepath.Join(tagsDir, "Tags-zh-full-pack.csv")

	hasher := sha256.New()
	rawByPath := make(map[string][]byte, 2)
	anyFound := false

	for _, p := range []string{danbooruPath, zhPath} {
		st, err := os.Stat(p)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return nil, err
		}
		if !contract.IsWithinRoot(repoRoot, p) {
			return nil, diag.NewFault(contract.ErrValidation, "dictionary csv path escapes repository root", map[string]any{"file": filepath.Base(p)})
		}
		if maxCSVBytes > 0 && st.Size() > maxCSVBytes {
			return nil, diag.NewFault(contract.ErrValidation, "dictionary csv exceeds dict.overlay.maxCsvBytes", map[string]any{"file": filepath.Base(p)})
		}
		data, err := os.ReadFile(p)
		if err != nil {
			return nil, err
		}
		anyFound = true
		rawByPath[p] = data
		_, _ = hasher.Write([]byte(filepath.Base(p) + "\x00"))
		_, _ = hasher.Write(data)
	}

	var digest [sha256.Size]byte
	copy(digest[:], hasher.Sum(nil))
	if anyFound && cachePath != "" {
		if frame, err := os.ReadFile(cachePath); err == nil {
			if payload, dErr := decodeZstdRawFrame(frame); dErr == nil {
				var snap cachedSnapshot
				if gob.NewDecoder(bytes.NewReader(payload)).Decode(&snap) == nil && snap.Digest == digest {
					return buildMemoryStructures(snap.Records), nil
				}
			}
		}
	}

	byTagMap := make(map[string]*indexedTag, 1<<18)
	if raw, ok := rawByPath[danbooruPath]; ok {
		parseDanbooruCSV(raw, byTagMap)
	}
	if raw, ok := rawByPath[zhPath]; ok {
		parseZhPackCSV(raw, byTagMap)
	}

	records := make([]indexedTag, 0, len(byTagMap))
	for _, item := range byTagMap {
		records = append(records, *item)
	}
	slices.SortFunc(records, func(a, b indexedTag) int {
		return cmp.Or(b.Count-a.Count, strings.Compare(a.Tag, b.Tag))
	})

	if anyFound && len(records) > 0 && cachePath != "" {
		var buf bytes.Buffer
		if gob.NewEncoder(&buf).Encode(cachedSnapshot{Digest: digest, Records: records}) == nil {
			_ = store.CommitBytes(cachePath, encodeZstdRawFrame(buf.Bytes()))
		}
	}
	return buildMemoryStructures(records), nil
}

func encodeZstdRawFrame(payload []byte) []byte {
	var out bytes.Buffer
	out.Grow(len(payload) + 0x20)
	out.Write(zstdFrameMagic[:])
	out.WriteByte(zstdSingleSegFCS32)
	var fcs [0x04]byte
	binary.LittleEndian.PutUint32(fcs[:], uint32(len(payload)))
	out.Write(fcs[:])
	if len(payload) == 0 {
		out.Write([]byte{0x01, 0x00, 0x00})
		return out.Bytes()
	}
	for offset := 0; offset < len(payload); {
		end := min(len(payload), offset+zstdMaxRawBlock)
		last := uint32(0)
		if end == len(payload) {
			last = 1
		}
		hdr := (uint32(end-offset) << 0x03) | last
		out.Write([]byte{byte(hdr), byte(hdr >> 0x08), byte(hdr >> 0x10)})
		out.Write(payload[offset:end])
		offset = end
	}
	return out.Bytes()
}

func decodeZstdRawFrame(frame []byte) ([]byte, error) {
	if len(frame) < 0x09 || !bytes.Equal(frame[:0x04], zstdFrameMagic[:]) || frame[0x04] != zstdSingleSegFCS32 {
		return nil, errors.New("invalid zstd frame header")
	}
	expectedLen := int(binary.LittleEndian.Uint32(frame[0x05:0x09]))
	if expectedLen < 0 || expectedLen > (1<<28) {
		return nil, errors.New("invalid zstd content length")
	}
	out := make([]byte, 0, expectedLen)
	for pos := 0x09; ; {
		if pos+0x03 > len(frame) {
			return nil, errors.New("truncated zstd block")
		}
		hdr := uint32(frame[pos]) | (uint32(frame[pos+1]) << 0x08) | (uint32(frame[pos+2]) << 0x10)
		pos += 0x03
		sz := int(hdr >> 0x03)
		if ((hdr>>0x01)&0x03) != 0 || pos+sz > len(frame) {
			return nil, errors.New("invalid zstd block")
		}
		out = append(out, frame[pos:pos+sz]...)
		pos += sz
		if (hdr & 0x01) != 0 {
			break
		}
	}
	if len(out) != expectedLen {
		return nil, errors.New("zstd size mismatch")
	}
	return out, nil
}

func stripUTF8BOM(b []byte) []byte {
	if len(b) >= 0x03 && b[0] == 0xef && b[1] == 0xbb && b[2] == 0xbf {
		return b[0x03:]
	}
	return b
}

func parseDanbooruCSV(raw []byte, dst map[string]*indexedTag) {
	r := csv.NewReader(bytes.NewReader(stripUTF8BOM(raw)))
	r.FieldsPerRecord = -1
	for lineNo := 1; ; lineNo++ {
		row, err := r.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil || len(row) < 0x03 || (lineNo == 1 && strings.EqualFold(strings.TrimSpace(row[0]), "tag")) {
			continue
		}
		tag := contract.CanonicalTagKey(row[0])
		cat, catErr := strconv.Atoi(strings.TrimSpace(row[1]))
		cnt, cntErr := strconv.Atoi(strings.TrimSpace(row[2]))
		if tag == "" || catErr != nil || cntErr != nil {
			continue
		}
		var aliases []string
		if len(row) >= 0x04 && strings.TrimSpace(row[0x03]) != "" {
			for _, p := range strings.Split(row[0x03], ",") {
				al := contract.CanonicalTagKey(p)
				if al != "" && al != tag && !slices.Contains(aliases, al) {
					aliases = append(aliases, al)
				}
			}
		}
		if ex, ok := dst[tag]; ok {
			if cnt > ex.Count {
				ex.Count = cnt
				ex.Category = cat
			}
			for _, al := range aliases {
				if !slices.Contains(ex.Aliases, al) {
					ex.Aliases = append(ex.Aliases, al)
				}
			}
		} else {
			dst[tag] = &indexedTag{Tag: tag, Category: cat, Count: cnt, Aliases: aliases}
		}
	}
}

func parseZhPackCSV(raw []byte, dst map[string]*indexedTag) {
	for _, lineBytes := range bytes.Split(stripUTF8BOM(raw), []byte{'\n'}) {
		line := strings.TrimSpace(strings.TrimRight(string(lineBytes), "\r"))
		if comma := strings.IndexByte(line, ','); comma > 0 {
			tag := contract.CanonicalTagKey(line[:comma])
			zh := strings.TrimSpace(strings.Trim(line[comma+1:], `"`))
			if tag != "" && zh != "" && (tag != "tag" || !strings.EqualFold(zh, "zh")) {
				if ex, ok := dst[tag]; ok {
					ex.Zh = cmp.Or(ex.Zh, zh)
				} else {
					dst[tag] = &indexedTag{Tag: tag, Zh: zh}
				}
			}
		}
	}
}
