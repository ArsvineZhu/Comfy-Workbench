// repo-kit: allow length reason="cohesive dictionary domain service"
package dictionary

import (
	"bytes"
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/csv"
	"encoding/gob"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
)

const dictionaryDDL = `
CREATE TABLE dictionary_custom_tags (
    tag TEXT PRIMARY KEY, category INTEGER NOT NULL, count INTEGER NOT NULL,
    zh TEXT NOT NULL, aliases_json TEXT NOT NULL, whitelisted INTEGER NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX idx_dictionary_custom_tags_count ON dictionary_custom_tags (count DESC);`

const resKindDictionary contract.ResourceKind = "dictionary"
const (
	zstdSingleSegFCS32 = 0xa0
	zstdMaxRawBlock    = 1 << 16
	maxEditDistance    = 2
	defaultSuggestLim  = 0x05
)

var (
	zstdFrameMagic   = [0x04]byte{0x28, 0xb5, 0x2f, 0xfd}
	defaultNSFWExact = []string{
		"nude", "completely_nude", "naked", "topless", "bottomless", "nipples", "erect_nipples", "puffy_nipples", "areolae", "areola",
		"pussy", "vaginal", "clitoris", "labia", "vulva", "pubic_hair", "penis", "erection", "testicles", "anus", "genitals",
		"no_panties", "no_underwear", "cum", "cumshot", "creampie", "bukkake", "orgasm", "futanari", "sex", "group_sex", "penetration",
		"fellatio", "cunnilingus", "paizuri", "handjob", "masturbation", "fingering", "ahegao", "spread_pussy", "uncensored", "censored",
		"mosaic_censoring", "hentai", "r-18", "r18", "nsfw", "rating:explicit", "rating:e", "underboob", "sideboob", "panty_peek",
		"upskirt", "cameltoe", "no_bra", "see-through", "micro_bikini", "lingerie", "bondage", "bdsm",
	}
	defaultNSFWPrefixes = []string{"naked_", "cum_", "spread_pussy", "spread_anus", "no_panties"}
)

// Schema returns the relational DDL fragment owned by the dictionary domain.
func Schema() store.Fragment {
	return store.Fragment{Owner: "dictionary", DDL: dictionaryDDL, Tables: map[string]store.DataClass{"dictionary_custom_tags": store.ClassUser}}
}

type indexedTag struct {
	Tag             string
	Category, Count int
	Zh              string
	Aliases         []string
	zhLow           string
	aliasesLow      []string
}
type cachedSnapshot struct {
	Digest  [sha256.Size]byte
	Records []indexedTag
}
type staticIndex struct {
	records                                  []indexedTag
	byTag                                    map[string]int
	byAlias, prefix2, spellDeletes, trigrams map[string][]int
	prefix1                                  map[byte][]int
	gram3                                    map[uint32][]int32
	gram2                                    map[uint16][]int32
	zhRunes                                  map[rune][]int32
}
type customOverlay struct {
	list    []contract.CustomTagEntry
	indexed []indexedTag
	byTag   map[string]contract.CustomTagEntry
}
type nsfwMatcher struct {
	exact    map[string]bool
	prefixes []string
}

// SearchOptions controls dictionary search filtering, limit, and redaction behavior.
type SearchOptions struct {
	Query                           string
	Category                        *int
	Limit                           int
	HideNSFW, IncludeZh, RedactOnly bool
}

// Service owns the Danbooru + Chinese tag index, custom tag overlay, and prompt lint rules.
type Service struct {
	db                *store.DB
	work              *work.Engine
	cfg               *config.Handle
	dataDir, repoRoot string
	idx               *staticIndex
	nsfw              *nsfwMatcher
	customMu          sync.RWMutex
	custom            customOverlay
	lintMu            sync.RWMutex
	lintCacheLoaded   bool
	lintCacheMtime    int64
	lintCacheSize     int64
	lintCacheDoc      contract.LintRulesDocument
	lintCacheExempt   []*regexp.Regexp
}

// New constructs the dictionary domain service, loading or caching the Danbooru + Chinese CSV corpus.
func New(db *store.DB, w *work.Engine, cfg *config.Handle, dataDir, repoRoot string) (*Service, error) {
	resolvedRoot := resolveRepoRoot(repoRoot)
	var maxCSVBytes int64
	keywordsFile := filepath.Join("data", "vision", "nsfw_keywords.txt")
	if cfg != nil {
		maxCSVBytes = cfg.Tuning().Dict.Overlay.MaxCsvBytes
		keywordsFile = cmp.Or(cfg.Prefs().Vision.Nsfw.KeywordsFile, keywordsFile)
	}
	cachePath := ""
	if dataDir != "" {
		cachePath = filepath.Join(dataDir, "cache", "dictionary.wbdict.zst")
	}
	idx, err := loadStaticIndex(resolvedRoot, cachePath, maxCSVBytes)
	if err != nil {
		return nil, err
	}
	svc := &Service{
		db: db, work: w, cfg: cfg, dataDir: dataDir, repoRoot: resolvedRoot,
		idx: idx, nsfw: loadNSFWMatcher(resolvedRoot, dataDir, keywordsFile),
		custom: customOverlay{byTag: make(map[string]contract.CustomTagEntry)},
	}
	if dataDir != "" {
		if err := svc.ensureLintRulesSeeded(); err != nil {
			return nil, err
		}
	}
	if db != nil {
		_ = svc.reloadCustomTagsFromDB(context.Background())
	}
	return svc, nil
}

// Schema returns the relational DDL fragment owned by this service.
func (s *Service) Schema() store.Fragment { return Schema() }

// IsRedactedTag reports whether tag is classified as NSFW according to the active NSFW keyword vocabulary.
func (s *Service) IsRedactedTag(tag string) bool {
	return s != nil && s.nsfw != nil && s.nsfw.matches(tag)
}
func (s *Service) showTranslations() bool {
	return s.cfg == nil || s.cfg.Prefs().Appearance.ShowTagTranslations
}
func (s *Service) prefsHideNSFW() bool {
	return s.cfg != nil && s.cfg.Prefs().Vision.Nsfw.ExplicitThreshold <= 0.0
}
func resolveRepoRoot(explicit string) string {
	if explicit != "" {
		return explicit
	}
	cur, _ := os.Getwd()
	for range 0x06 {
		if st, err := os.Stat(filepath.Join(cur, "data", "tags")); cur != "" && err == nil && st.IsDir() {
			return cur
		}
		if parent := filepath.Dir(cur); parent != cur {
			cur = parent
		} else {
			break
		}
	}
	return "."
}

func isWithinAllowedRoot(candidate, root string) bool {
	if strings.TrimSpace(root) == "" {
		return false
	}
	absRoot, rErr := filepath.Abs(root)
	absCand, cErr := filepath.Abs(candidate)
	if rErr != nil || cErr != nil {
		return false
	}
	evalRoot, err := filepath.EvalSymlinks(absRoot)
	if err != nil {
		evalRoot = filepath.Clean(absRoot)
	}
	evalCand, err := filepath.EvalSymlinks(absCand)
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(evalRoot, evalCand)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func loadNSFWMatcher(repoRoot, dataDir, keywordsRel string) *nsfwMatcher {
	m := &nsfwMatcher{exact: make(map[string]bool, len(defaultNSFWExact)*2), prefixes: slices.Clone(defaultNSFWPrefixes)}
	for _, w := range defaultNSFWExact {
		m.exact[w] = true
	}
	clean := strings.TrimSpace(keywordsRel)
	if clean == "" || slices.Contains(strings.FieldsFunc(clean, func(r rune) bool { return r == '/' || r == '\\' }), "..") {
		return m
	}
	var candidates []string
	if filepath.IsAbs(clean) {
		if isWithinAllowedRoot(clean, dataDir) || isWithinAllowedRoot(clean, repoRoot) {
			candidates = append(candidates, clean)
		}
	} else {
		if dataDir != "" {
			if p := filepath.Join(dataDir, clean); isWithinAllowedRoot(p, dataDir) {
				candidates = append(candidates, p)
			}
		}
		if repoRoot != "" {
			if p := filepath.Join(repoRoot, clean); isWithinAllowedRoot(p, repoRoot) {
				candidates = append(candidates, p)
			}
		}
	}
	var raw []byte
	var err error
	for _, p := range candidates {
		if raw, err = os.ReadFile(p); err == nil {
			break
		}
	}
	if len(raw) == 0 {
		return m
	}
	for _, rawLine := range strings.Split(string(raw), "\n") {
		line := strings.TrimRight(rawLine, "\r")
		colon := strings.IndexByte(line, ':')
		if trimmed := strings.TrimSpace(line); trimmed == "" || strings.HasPrefix(trimmed, "#") || colon <= 0 {
			continue
		}
		level := strings.ToLower(strings.TrimSpace(line[:colon]))
		norm := strings.TrimSuffix(strings.ToLower(strings.ReplaceAll(strings.TrimLeft(line[colon+1:], " \t"), " ", "_")), "*")
		switch {
		case norm == "":
		case level == "explicit" || level == "suggestive":
			m.exact[strings.TrimRight(norm, "_")] = true
		case level == "prefix" && !slices.Contains(m.prefixes, norm):
			m.prefixes = append(m.prefixes, norm)
		}
	}
	return m
}
func (m *nsfwMatcher) matches(tag string) bool {
	norm := canonicalTagKey(tag)
	return m != nil && norm != "" && (m.exact[norm] || slices.ContainsFunc(m.prefixes, func(p string) bool { return strings.HasPrefix(norm, p) }))
}
func loadStaticIndex(repoRoot, cachePath string, maxCSVBytes int64) (*staticIndex, error) {
	tagsDir := filepath.Join(repoRoot, "data", "tags")
	danbooruPath, zhPath := filepath.Join(tagsDir, "danbooru.csv"), filepath.Join(tagsDir, "Tags-zh-full-pack.csv")
	hasher, rawByPath, anyFound := sha256.New(), make(map[string][]byte, 2), false
	for _, p := range []string{danbooruPath, zhPath} {
		st, err := os.Stat(p)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return nil, err
		}
		if maxCSVBytes > 0 && st.Size() > maxCSVBytes {
			return nil, diag.NewFault(contract.ErrValidation, "dictionary csv exceeds dict.overlay.maxCsvBytes", map[string]any{"file": filepath.Base(p)})
		}
		data, err := os.ReadFile(p)
		if err != nil {
			return nil, err
		}
		anyFound, rawByPath[p] = true, data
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
	slices.SortFunc(records, func(a, b indexedTag) int { return cmp.Or(b.Count-a.Count, strings.Compare(a.Tag, b.Tag)) })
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
		end, last := min(len(payload), offset+zstdMaxRawBlock), uint32(0)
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
	if len(frame) < 0x09 || !bytes.Equal(frame[:0x04], zstdFrameMagic[:]) || frame[4] != zstdSingleSegFCS32 {
		return nil, errors.New("invalid zstd frame header")
	}
	expectedLen := int(binary.LittleEndian.Uint32(frame[5:9]))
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
		out, pos = append(out, frame[pos:pos+sz]...), pos+sz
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
		tag := canonicalTagKey(row[0])
		cat, catErr := strconv.Atoi(strings.TrimSpace(row[1]))
		cnt, cntErr := strconv.Atoi(strings.TrimSpace(row[2]))
		if tag == "" || catErr != nil || cntErr != nil {
			continue
		}
		var aliases []string
		if len(row) >= 0x04 && strings.TrimSpace(row[3]) != "" {
			for _, p := range strings.Split(row[3], ",") {
				if al := strings.ReplaceAll(strings.ToLower(strings.TrimSpace(p)), " ", "_"); al != "" && al != tag && !slices.Contains(aliases, al) {
					aliases = append(aliases, al)
				}
			}
		}
		if ex, ok := dst[tag]; ok {
			if cnt > ex.Count {
				ex.Count, ex.Category = cnt, cat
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
			tag, zh := canonicalTagKey(line[:comma]), strings.TrimSpace(strings.Trim(line[comma+1:], `"`))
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
func hydrateIndexedTag(rec *indexedTag) {
	if rec.Zh != "" {
		rec.zhLow = strings.ToLower(rec.Zh)
	}
	if len(rec.Aliases) > 0 {
		rec.aliasesLow = make([]string, len(rec.Aliases))
		for j, al := range rec.Aliases {
			rec.aliasesLow[j] = strings.ToLower(al)
		}
	}
}

func indexByteGrams(s string, idx32 int32, gram2 map[uint16][]int32, gram3 map[uint32][]int32) {
	for j := 0; j+2 <= len(s); j++ {
		k2 := (uint16(s[j]) << 0x08) | uint16(s[j+1])
		if cur := gram2[k2]; len(cur) == 0 || cur[len(cur)-1] != idx32 {
			gram2[k2] = append(cur, idx32)
		}
		if j+0x03 <= len(s) {
			k3 := (uint32(s[j]) << 0x10) | (uint32(s[j+1]) << 0x08) | uint32(s[j+2])
			if cur := gram3[k3]; len(cur) == 0 || cur[len(cur)-1] != idx32 {
				gram3[k3] = append(cur, idx32)
			}
		}
	}
}

func buildMemoryStructures(records []indexedTag) *staticIndex {
	idx := &staticIndex{
		records: records, byTag: make(map[string]int, len(records)), byAlias: make(map[string][]int, len(records)),
		prefix1: make(map[byte][]int, 0x40), prefix2: make(map[string][]int, 1<<10),
		spellDeletes: make(map[string][]int, 1<<16), trigrams: make(map[string][]int, 1<<15),
		gram3: make(map[uint32][]int32, 1<<15), gram2: make(map[uint16][]int32, 1<<11),
		zhRunes: make(map[rune][]int32, 1<<12),
	}
	spellCap := min(len(records), 1<<14)
	for i := range records {
		rec, idx32 := &records[i], int32(i)
		hydrateIndexedTag(rec)
		idx.byTag[rec.Tag] = i
		if len(rec.Tag) >= 1 {
			idx.prefix1[rec.Tag[0]] = append(idx.prefix1[rec.Tag[0]], i)
		}
		if len(rec.Tag) >= 2 {
			idx.prefix2[rec.Tag[:2]] = append(idx.prefix2[rec.Tag[:2]], i)
		}
		indexByteGrams(rec.Tag, idx32, idx.gram2, idx.gram3)
		for j, al := range rec.Aliases {
			idx.byAlias[al] = append(idx.byAlias[al], i)
			indexByteGrams(rec.aliasesLow[j], idx32, idx.gram2, idx.gram3)
		}
		for _, r := range rec.zhLow {
			if cur := idx.zhRunes[r]; len(cur) == 0 || cur[len(cur)-1] != idx32 {
				idx.zhRunes[r] = append(cur, idx32)
			}
		}
		if i < spellCap && len(rec.Tag) >= 0x03 && len(rec.Tag) <= 0x20 {
			for _, d1 := range generateSingleDeletes(rec.Tag) {
				if cur := idx.spellDeletes[d1]; len(cur) < 0x20 && (len(cur) == 0 || cur[len(cur)-1] != i) {
					idx.spellDeletes[d1] = append(cur, i)
				}
			}
			for _, tg := range extractTrigrams(rec.Tag) {
				if len(idx.trigrams[tg]) < (1 << 8) {
					idx.trigrams[tg] = append(idx.trigrams[tg], i)
				}
			}
		}
	}
	return idx
}

func intersectSorted32(a, b []int32) []int32 {
	out := make([]int32, 0, min(len(a), len(b)))
	for ia, ib := 0, 0; ia < len(a) && ib < len(b); {
		switch {
		case a[ia] == b[ib]:
			out = append(out, a[ia])
			ia++
			ib++
		case a[ia] < b[ib]:
			ia++
		default:
			ib++
		}
	}
	return out
}

func (idx *staticIndex) lookupBytePostings(q string) ([]int32, bool) {
	if len(q) >= 0x03 {
		var best1, best2 []int32
		var key1 uint32
		has1 := false
		for j := 0; j+0x03 <= len(q); j++ {
			k := (uint32(q[j]) << 0x10) | (uint32(q[j+1]) << 0x08) | uint32(q[j+2])
			post := idx.gram3[k]
			if len(post) == 0 {
				return nil, true
			}
			if !has1 {
				best1, key1, has1 = post, k, true
			} else if k != key1 {
				if len(post) < len(best1) {
					best2, best1, key1 = best1, post, k
				} else if best2 == nil || len(post) < len(best2) {
					best2 = post
				}
			}
		}
		if best2 != nil {
			return intersectSorted32(best1, best2), true
		}
		return best1, true
	}
	if len(q) == 2 {
		return idx.gram2[(uint16(q[0])<<0x08)|uint16(q[1])], true
	}
	return nil, false
}

func (idx *staticIndex) lookupZhPostings(qLow string) []int32 {
	if qLow == "" {
		return nil
	}
	var best1, best2 []int32
	var rune1 rune
	has1 := false
	for _, r := range qLow {
		post := idx.zhRunes[r]
		if len(post) == 0 {
			return nil
		}
		if !has1 {
			best1, rune1, has1 = post, r, true
		} else if r != rune1 {
			if len(post) < len(best1) {
				best2, best1, rune1 = best1, post, r
			} else if best2 == nil || len(post) < len(best2) {
				best2 = post
			}
		}
	}
	if best2 != nil {
		return intersectSorted32(best1, best2)
	}
	return best1
}
func canonicalTagKey(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	s = strings.ReplaceAll(strings.ReplaceAll(s, `\(`, "\x01"), `\)`, "\x02")
	for len(s) >= 2 {
		f, l := s[0], s[len(s)-1]
		if (f != '(' || l != ')') && (f != '[' || l != ']') && (f != '{' || l != '}') {
			break
		}
		s = strings.TrimSpace(s[1 : len(s)-1])
	}
	if colon := strings.LastIndexByte(s, ':'); colon > 0 {
		if suf := strings.TrimSpace(s[colon+1:]); suf != "" {
			if _, err := strconv.ParseFloat(suf, 1<<6); err == nil {
				s = strings.TrimSpace(s[:colon])
			}
		}
	}
	return strings.Join(strings.Fields(strings.ToLower(strings.TrimSpace(strings.ReplaceAll(strings.ReplaceAll(s, "\x01", "("), "\x02", ")")))), "_")
}
func generateSingleDeletes(s string) []string {
	if len(s) <= 1 {
		return nil
	}
	out := make([]string, 0, len(s))
	for i := range len(s) {
		if d := s[:i] + s[i+1:]; !slices.Contains(out, d) {
			out = append(out, d)
		}
	}
	return out
}
func extractTrigrams(s string) []string {
	padded := "^" + s + "$"
	out := make([]string, 0, len(padded))
	for i := 0; i+0x03 <= len(padded); i++ {
		if tg := padded[i : i+0x03]; !slices.Contains(out, tg) {
			out = append(out, tg)
		}
	}
	return out
}
func (s *Service) toTagEntry(rec indexedTag, custom, includeZh, maskRedacted bool) contract.TagEntry {
	redacted, zh, aliases := s.IsRedactedTag(rec.Tag), "", slices.Clone(rec.Aliases)
	if includeZh {
		zh = rec.Zh
	}
	if redacted && maskRedacted {
		zh, aliases = "", nil
	}
	return contract.TagEntry{Tag: rec.Tag, Category: rec.Category, Count: rec.Count, Zh: zh, Aliases: aliases, Redacted: redacted, Custom: custom}
}

type scoredCandidate struct {
	entry       contract.TagEntry
	tier, count int
}

// SearchTags executes ranked search across custom tags and the Danbooru + Chinese dictionary index.
func (s *Service) SearchTags(_ context.Context, opts SearchOptions) []contract.TagEntry {
	limit, singleCharCap := opts.Limit, 1<<12
	if s.cfg != nil {
		tun := s.cfg.Tuning().Dict.Search
		limit, singleCharCap = cmp.Or(limit, tun.DefaultLimit), cmp.Or(tun.SingleCharScan, singleCharCap)
	}
	limit = cmp.Or(limit, 0x28)
	rawQuery := strings.TrimSpace(opts.Query)
	qNorm, qRawLower := canonicalTagKey(rawQuery), strings.ToLower(rawQuery)
	seen := make(map[string]bool, limit*2)
	var hits []scoredCandidate
	tryAdd := func(rec indexedTag, custom bool) {
		if seen[rec.Tag] || (opts.Category != nil && rec.Category != *opts.Category) || (opts.HideNSFW && s.IsRedactedTag(rec.Tag)) {
			return
		}
		tier := matchTier(rec, qNorm, qRawLower)
		if (qNorm != "" || qRawLower != "") && tier == 0 {
			return
		}
		seen[rec.Tag] = true
		hits = append(hits, scoredCandidate{entry: s.toTagEntry(rec, custom, opts.IncludeZh, opts.RedactOnly), tier: tier, count: rec.Count})
	}
	for _, rec := range s.customOverlay().indexed {
		tryAdd(rec, true)
	}
	if qNorm == "" && qRawLower == "" {
		for i := range min(len(s.idx.records), limit*2) {
			tryAdd(s.idx.records[i], false)
		}
		return finalizeRankedHits(hits, limit)
	}
	if exactIdx, ok := s.idx.byTag[qNorm]; ok {
		tryAdd(s.idx.records[exactIdx], false)
	}
	for _, alIdx := range s.idx.byAlias[qNorm] {
		tryAdd(s.idx.records[alIdx], false)
	}
	if postNorm, ok := s.idx.lookupBytePostings(qNorm); ok {
		for _, idx32 := range postNorm {
			tryAdd(s.idx.records[idx32], false)
		}
		if qRawLower != qNorm {
			if postRaw, okRaw := s.idx.lookupBytePostings(qRawLower); okRaw {
				for _, idx32 := range postRaw {
					tryAdd(s.idx.records[idx32], false)
				}
			}
		}
		for _, idx32 := range s.idx.lookupZhPostings(qRawLower) {
			tryAdd(s.idx.records[idx32], false)
		}
		return finalizeRankedHits(hits, limit)
	}
	if len(qNorm) == 1 {
		for _, pIdx := range s.idx.prefix1[qNorm[0]][:min(len(s.idx.prefix1[qNorm[0]]), singleCharCap)] {
			tryAdd(s.idx.records[pIdx], false)
		}
	}
	if postRaw, okRaw := s.idx.lookupBytePostings(qRawLower); okRaw {
		for _, idx32 := range postRaw {
			tryAdd(s.idx.records[idx32], false)
		}
	}
	for _, idx32 := range s.idx.lookupZhPostings(qRawLower) {
		tryAdd(s.idx.records[idx32], false)
	}
	for i := range min(len(s.idx.records), singleCharCap) {
		tryAdd(s.idx.records[i], false)
	}
	return finalizeRankedHits(hits, limit)
}
func matchTier(rec indexedTag, qNorm, qRawLower string) int {
	if qNorm != "" {
		if rec.Tag == qNorm {
			return 1 << 26
		}
		if strings.HasPrefix(rec.Tag, qNorm) {
			return 1 << 24
		}
	}
	bestAlias := 0
	for i, al := range rec.Aliases {
		alLow := al
		if i < len(rec.aliasesLow) {
			alLow = rec.aliasesLow[i]
		}
		if (qNorm != "" && al == qNorm) || (qRawLower != "" && alLow == qRawLower) {
			return 1 << 22
		}
		if qNorm != "" && strings.HasPrefix(al, qNorm) {
			bestAlias = max(bestAlias, 1<<20)
		} else if (qNorm != "" && strings.Contains(al, qNorm)) || (qRawLower != "" && strings.Contains(alLow, qRawLower)) {
			bestAlias = max(bestAlias, 1<<18)
		}
	}
	if bestAlias == (1 << 20) {
		return bestAlias
	}
	if (qNorm != "" && strings.Contains(rec.Tag, qNorm)) || bestAlias == (1<<18) {
		return 1 << 18
	}
	if rec.Zh != "" && qRawLower != "" {
		zhLow := rec.zhLow
		if zhLow == "" {
			zhLow = strings.ToLower(rec.Zh)
		}
		switch {
		case zhLow == qRawLower:
			return 1 << 17
		case strings.HasPrefix(zhLow, qRawLower):
			return 1 << 16
		case strings.Contains(zhLow, qRawLower):
			return 1 << 15
		}
	}
	return 0
}
func finalizeRankedHits(hits []scoredCandidate, limit int) []contract.TagEntry {
	slices.SortFunc(hits, func(a, b scoredCandidate) int {
		customCmp := 0
		if a.entry.Custom != b.entry.Custom {
			customCmp = 1
			if a.entry.Custom {
				customCmp = -1
			}
		}
		return cmp.Or(b.tier-a.tier, customCmp, b.count-a.count, strings.Compare(a.entry.Tag, b.entry.Tag))
	})
	hits = hits[:min(len(hits), limit)]
	out := make([]contract.TagEntry, len(hits))
	for i := range hits {
		out[i] = hits[i].entry
	}
	return out
}

// LookupTags resolves a batch of tags by exact canonical name or exact alias, applying custom tag overlays.
func (s *Service) LookupTags(ctx context.Context, tags []string) (map[string]contract.TagEntry, error) {
	return s.lookupTagsWithPolicy(ctx, tags, s.showTranslations(), false)
}
func (s *Service) lookupTagsWithPolicy(_ context.Context, tags []string, includeZh, maskRedacted bool) (map[string]contract.TagEntry, error) {
	out, customMap := make(map[string]contract.TagEntry, len(tags)), s.customOverlay().byTag
	for _, raw := range tags {
		norm := canonicalTagKey(raw)
		if norm == "" {
			continue
		}
		if ct, ok := customMap[norm]; ok {
			out[norm] = s.toTagEntry(indexedTag{Tag: ct.Tag, Category: ct.Category, Count: ct.Count, Zh: ct.Zh, Aliases: ct.Aliases}, true, includeZh, maskRedacted)
		} else if idx, ok := s.idx.byTag[norm]; ok {
			out[norm] = s.toTagEntry(s.idx.records[idx], false, includeZh, maskRedacted)
		} else if aliasHits := s.idx.byAlias[norm]; len(aliasHits) > 0 {
			out[norm] = s.toTagEntry(s.idx.records[aliasHits[0]], false, includeZh, maskRedacted)
		}
	}
	return out, nil
}

// SuggestTags returns spelling suggestions within Damerau-Levenshtein distance <= 2.
func (s *Service) SuggestTags(_ context.Context, inputs []string, limit int, hideNSFW bool) []contract.SpellSuggestion {
	limit = cmp.Or(limit, defaultSuggestLim)
	out := make([]contract.SpellSuggestion, 0, len(inputs))
	for _, raw := range inputs {
		if norm := canonicalTagKey(raw); norm != "" {
			out = append(out, contract.SpellSuggestion{Input: raw, Suggestions: s.suggestForSingle(norm, limit, hideNSFW)})
		}
	}
	return out
}
func (s *Service) suggestForSingle(norm string, limit int, hideNSFW bool) []string {
	if len(norm) < 2 {
		return []string{}
	}
	candidateSet := make(map[int]bool, 0x40)
	addWord := func(w string) {
		if idx, ok := s.idx.byTag[w]; ok {
			candidateSet[idx] = true
		}
		for _, idx := range s.idx.spellDeletes[w] {
			if idx >= 0 && idx < len(s.idx.records) {
				candidateSet[idx] = true
			}
		}
	}
	addWord(norm)
	for _, d1 := range generateSingleDeletes(norm) {
		addWord(d1)
		for _, d2 := range generateSingleDeletes(d1) {
			addWord(d2)
		}
	}
	tgCounts, tgs := make(map[int]int, 0x80), extractTrigrams(norm)
	minShared := max(1, len(tgs)-0x03)
	for _, tg := range tgs {
		for _, idx := range s.idx.trigrams[tg] {
			if tgCounts[idx]++; tgCounts[idx] >= minShared {
				candidateSet[idx] = true
			}
		}
	}
	type rankedSpell struct {
		tag         string
		dist, count int
	}
	var matches []rankedSpell
	seen := make(map[string]bool)
	checkWord := func(tag string, count int) {
		if diff := len(tag) - len(norm); tag != norm && !seen[tag] && diff >= -maxEditDistance && diff <= maxEditDistance && (!hideNSFW || !s.IsRedactedTag(tag)) {
			if dist := damerauLevenshteinBounded(norm, tag, maxEditDistance); dist <= maxEditDistance {
				seen[tag], matches = true, append(matches, rankedSpell{tag: tag, dist: dist, count: count})
			}
		}
	}
	for _, ct := range s.customOverlay().list {
		checkWord(ct.Tag, ct.Count+(1<<20))
	}
	for idx := range candidateSet {
		checkWord(s.idx.records[idx].Tag, s.idx.records[idx].Count)
	}
	slices.SortFunc(matches, func(a, b rankedSpell) int {
		return cmp.Or(a.dist-b.dist, b.count-a.count, strings.Compare(a.tag, b.tag))
	})
	matches = matches[:min(len(matches), limit)]
	res := make([]string, len(matches))
	for i, m := range matches {
		res[i] = m.tag
	}
	return res
}
func damerauLevenshteinBounded(a, b string, maxDist int) int {
	la, lb := len(a), len(b)
	if la-lb > maxDist || lb-la > maxDist {
		return maxDist + 1
	}
	if a == b {
		return 0
	}
	prevPrev, prev, curr := make([]int, lb+1), make([]int, lb+1), make([]int, lb+1)
	for j := 0; j <= lb; j++ {
		prev[j] = j
	}
	for i := 1; i <= la; i++ {
		curr[0] = i
		rowMin := curr[0]
		for j := 1; j <= lb; j++ {
			cost := 1
			if a[i-1] == b[j-1] {
				cost = 0
			}
			best := min(prev[j]+1, min(curr[j-1]+1, prev[j-1]+cost))
			if i > 1 && j > 1 && a[i-1] == b[j-2] && a[i-2] == b[j-1] {
				best = min(best, prevPrev[j-2]+1)
			}
			curr[j], rowMin = best, min(rowMin, best)
		}
		if rowMin > maxDist {
			return maxDist + 1
		}
		copy(prevPrev, prev)
		copy(prev, curr)
	}
	return prev[lb]
}
func (s *Service) customOverlay() customOverlay {
	s.customMu.RLock()
	defer s.customMu.RUnlock()
	return s.custom
}
func (s *Service) reloadCustomTagsFromDB(ctx context.Context) error {
	if s.db == nil {
		return nil
	}
	var loaded []contract.CustomTagEntry
	if err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		rows, qErr := q.QueryContext(ctx, `SELECT tag, category, count, zh, aliases_json, whitelisted, updated_at FROM dictionary_custom_tags ORDER BY count DESC, tag ASC`)
		if qErr != nil {
			return qErr
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var entry contract.CustomTagEntry
			var aliasesJSON, updatedRaw string
			var whitelisted int
			if err := rows.Scan(&entry.Tag, &entry.Category, &entry.Count, &entry.Zh, &aliasesJSON, &whitelisted, &updatedRaw); err != nil {
				return err
			}
			if aliasesJSON != "" {
				_ = json.Unmarshal([]byte(aliasesJSON), &entry.Aliases)
			}
			entry.Whitelisted = whitelisted != 0
			entry.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedRaw)
			loaded = append(loaded, entry)
		}
		return rows.Err()
	}); err != nil {
		return err
	}
	byTag := make(map[string]contract.CustomTagEntry, len(loaded))
	indexed := make([]indexedTag, len(loaded))
	for i, ct := range loaded {
		byTag[ct.Tag] = ct
		rec := indexedTag{Tag: ct.Tag, Category: ct.Category, Count: ct.Count, Zh: ct.Zh, Aliases: ct.Aliases}
		hydrateIndexedTag(&rec)
		indexed[i] = rec
	}
	s.customMu.Lock()
	s.custom = customOverlay{list: loaded, indexed: indexed, byTag: byTag}
	s.customMu.Unlock()
	return nil
}

// ListCustomTags lists persisted custom tags and whitelisted entries matching an optional filter.
func (s *Service) ListCustomTags(ctx context.Context, query string, limit int) ([]contract.CustomTagEntry, error) {
	if err := s.reloadCustomTagsFromDB(ctx); err != nil {
		return nil, err
	}
	q, out := strings.ToLower(strings.TrimSpace(query)), []contract.CustomTagEntry{}
	for _, item := range s.customOverlay().list {
		if q == "" || strings.Contains(item.Tag, q) || strings.Contains(strings.ToLower(item.Zh), q) || slices.ContainsFunc(item.Aliases, func(al string) bool { return strings.Contains(al, q) }) {
			out = append(out, item)
			if limit > 0 && len(out) >= limit {
				break
			}
		}
	}
	return out, nil
}
func (s *Service) requireCustomTagTarget(rawTag string) (string, contract.ResourceRef, error) {
	tag := canonicalTagKey(rawTag)
	if tag == "" {
		return "", contract.ResourceRef{}, diag.NewFault(contract.ErrValidation, "tag cannot be empty", nil)
	}
	if s.work == nil {
		return "", contract.ResourceRef{}, diag.NewFault(contract.ErrInternal, "work engine unavailable", nil)
	}
	return tag, contract.ResourceRef{Kind: resKindDictionary, ID: tag}, nil
}

// UpsertCustomTag inserts or updates a custom tag overlay row in SQLite via work.Engine.Change.
func (s *Service) UpsertCustomTag(ctx context.Context, in contract.CustomTagEntry) (contract.CustomTagEntry, error) {
	tag, resRef, err := s.requireCustomTagTarget(in.Tag)
	if err != nil {
		return contract.CustomTagEntry{}, err
	}
	in.Category, in.Count = max(0, in.Category), max(0, in.Count)
	var cleanAliases []string
	for _, al := range in.Aliases {
		if normAl := canonicalTagKey(al); normAl != "" && normAl != tag && !slices.Contains(cleanAliases, normAl) {
			cleanAliases = append(cleanAliases, normAl)
		}
	}
	aliasesBytes, err := json.Marshal(cleanAliases)
	if err != nil {
		return contract.CustomTagEntry{}, err
	}
	now, wlInt, zh := time.Now().UTC(), 0, strings.TrimSpace(in.Zh)
	if in.Whitelisted {
		wlInt = 1
	}
	if err := s.work.Change(ctx, func(c *work.Change) error {
		var existed int
		_ = c.Tx().QueryRowContext(ctx, `SELECT COUNT(*) FROM dictionary_custom_tags WHERE tag = ?`, tag).Scan(&existed)
		if _, execErr := c.Tx().ExecContext(ctx, `INSERT INTO dictionary_custom_tags (tag, category, count, zh, aliases_json, whitelisted, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(tag) DO UPDATE SET category = excluded.category, count = excluded.count, zh = excluded.zh, aliases_json = excluded.aliases_json, whitelisted = excluded.whitelisted, updated_at = excluded.updated_at`,
			tag, in.Category, in.Count, zh, string(aliasesBytes), wlInt, now.Format(time.RFC3339Nano)); execErr != nil {
			return execErr
		}
		action := "created"
		if existed > 0 {
			action = "updated"
		}
		c.Emit(contract.EventResourceChanged{Resource: resRef, Action: action}, []string{"dictionary", string(contract.AreaStudio)}, &resRef, contract.SensMetadata)
		return nil
	}); err != nil {
		return contract.CustomTagEntry{}, err
	}
	return contract.CustomTagEntry{Tag: tag, Category: in.Category, Count: in.Count, Zh: zh, Aliases: cleanAliases, Whitelisted: in.Whitelisted, UpdatedAt: now}, s.reloadCustomTagsFromDB(ctx)
}

// WhitelistTag marks a custom artist/trigger tag as whitelisted so prompt lint treats it as known.
func (s *Service) WhitelistTag(ctx context.Context, rawTag string, category int, zh string) (contract.CustomTagEntry, error) {
	if existing, ok := s.customOverlay().byTag[canonicalTagKey(rawTag)]; ok {
		existing.Whitelisted, existing.Zh = true, cmp.Or(strings.TrimSpace(zh), existing.Zh)
		if category > 0 {
			existing.Category = category
		}
		return s.UpsertCustomTag(ctx, existing)
	}
	return s.UpsertCustomTag(ctx, contract.CustomTagEntry{Tag: rawTag, Category: category, Count: 1, Zh: zh, Whitelisted: true})
}

// DeleteCustomTag removes a custom tag overlay row from SQLite via work.Engine.Change.
func (s *Service) DeleteCustomTag(ctx context.Context, rawTag string) error {
	tag, resRef, err := s.requireCustomTagTarget(rawTag)
	if err != nil {
		return err
	}
	if err := s.work.Change(ctx, func(c *work.Change) error {
		res, execErr := c.Tx().ExecContext(ctx, `DELETE FROM dictionary_custom_tags WHERE tag = ?`, tag)
		if execErr != nil {
			return execErr
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return diag.NewFault(contract.ErrNotFound, "custom tag not found", map[string]any{"tag": tag})
		}
		c.Emit(contract.EventResourceChanged{Resource: resRef, Action: "updated"}, []string{"dictionary", string(contract.AreaStudio)}, &resRef, contract.SensMetadata)
		return nil
	}); err != nil {
		return err
	}
	return s.reloadCustomTagsFromDB(ctx)
}

var bracketPairs = map[byte]byte{'(': ')', '[': ']', '{': '}'}

func defaultLintRulesDocument() contract.LintRulesDocument {
	return contract.LintRulesDocument{
		ExemptPatterns: []string{`^lora:`, `^embedding:`, `^<[^>]+>$`, `^(?i:break|and)$`},
		Rules: []contract.LintRule{
			{ID: "time-of-day", Kind: "mutuallyExclusive", Label: "Time of day conflict", Severity: contract.SeverityWarning, Tags: []string{"day", "night", "sunset", "sunrise", "twilight"}, Enabled: true},
			{ID: "girl-count", Kind: "mutuallyExclusive", Label: "Conflicting female character count", Severity: contract.SeverityWarning, Tags: []string{"1girl", "2girls", "3girls", "4girls", "5girls", "6+girls", "multiple_girls", "no_humans"}, Enabled: true},
			{ID: "boy-count", Kind: "mutuallyExclusive", Label: "Conflicting male character count", Severity: contract.SeverityWarning, Tags: []string{"1boy", "2boys", "3boys", "4boys", "5boys", "6+boys", "multiple_boys", "no_humans"}, Enabled: true},
			{ID: "hair-length", Kind: "mutuallyExclusive", Label: "Mutually exclusive hair length", Severity: contract.SeverityWarning, Tags: []string{"very_short_hair", "short_hair", "medium_hair", "long_hair", "very_long_hair", "bald"}, Enabled: true},
			{ID: "background-style", Kind: "mutuallyExclusive", Label: "Mutually exclusive background complexity", Severity: contract.SeverityInfo, Tags: []string{"simple_background", "detailed_background", "transparent_background"}, Enabled: true},
			{ID: "solo-vs-group", Kind: "contradiction", Label: "Solo contradicts multi-character tags", Severity: contract.SeverityError, Left: []string{"solo"}, Right: []string{"2girls", "3girls", "multiple_girls", "2boys", "3boys", "multiple_boys", "group", "crowd", "couple"}, Enabled: true},
			{ID: "no-humans-vs-person", Kind: "contradiction", Label: "No humans contradicts character count tags", Severity: contract.SeverityError, Left: []string{"no_humans"}, Right: []string{"1girl", "1boy", "solo", "2girls", "2boys", "multiple_girls", "multiple_boys"}, Enabled: true},
			{ID: "monochrome-vs-colorful", Kind: "contradiction", Label: "Monochrome contradicts colorful palette tags", Severity: contract.SeverityWarning, Left: []string{"monochrome", "greyscale"}, Right: []string{"colorful", "rainbow"}, Enabled: true},
		},
	}
}
func (s *Service) lintRulesPath() string { return filepath.Join(s.dataDir, "lint_rules.json") }

func (s *Service) ensureLintRulesSeeded() error {
	p := s.lintRulesPath()
	if _, err := os.Stat(p); err == nil {
		_, rErr := s.readLintRulesFromDisk()
		return rErr
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	encoded, err := json.MarshalIndent(defaultLintRulesDocument(), "", "  ")
	if err != nil {
		return err
	}
	return store.CommitBytes(p, encoded)
}
func (s *Service) readLintRulesFromDisk() (contract.LintRulesDocument, error) {
	raw, err := os.ReadFile(s.lintRulesPath())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return defaultLintRulesDocument(), nil
		}
		return contract.LintRulesDocument{}, err
	}
	dec := json.NewDecoder(bytes.NewReader(bytes.TrimSpace(raw)))
	dec.DisallowUnknownFields()
	var doc contract.LintRulesDocument
	if err := dec.Decode(&doc); err != nil {
		return contract.LintRulesDocument{}, diag.Wrap(err, contract.ErrValidation, "invalid lint_rules.json payload", nil)
	}
	var extra any
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		return contract.LintRulesDocument{}, diag.NewFault(contract.ErrValidation, "trailing content in lint_rules.json", nil)
	}
	if doc.ExemptPatterns == nil {
		doc.ExemptPatterns = []string{}
	}
	if doc.Rules == nil {
		doc.Rules = []contract.LintRule{}
	}
	return doc, nil
}

func (s *Service) loadCachedLintRules() (contract.LintRulesDocument, []*regexp.Regexp, error) {
	p := s.lintRulesPath()
	var mtime, size int64 = -1, -1
	if st, err := os.Stat(p); err == nil {
		mtime, size = st.ModTime().UnixNano(), st.Size()
	}
	s.lintMu.RLock()
	if s.lintCacheLoaded && s.lintCacheMtime == mtime && s.lintCacheSize == size {
		doc, ex := s.lintCacheDoc, s.lintCacheExempt
		s.lintMu.RUnlock()
		return doc, ex, nil
	}
	s.lintMu.RUnlock()
	s.lintMu.Lock()
	defer s.lintMu.Unlock()
	if st, err := os.Stat(p); err == nil {
		mtime, size = st.ModTime().UnixNano(), st.Size()
	} else {
		mtime, size = -1, -1
	}
	if s.lintCacheLoaded && s.lintCacheMtime == mtime && s.lintCacheSize == size {
		return s.lintCacheDoc, s.lintCacheExempt, nil
	}
	doc, err := s.readLintRulesFromDisk()
	if err != nil {
		return contract.LintRulesDocument{}, nil, err
	}
	var ex []*regexp.Regexp
	for _, pat := range doc.ExemptPatterns {
		if re, cErr := regexp.Compile(pat); cErr == nil {
			ex = append(ex, re)
		}
	}
	s.lintCacheLoaded, s.lintCacheMtime, s.lintCacheSize, s.lintCacheDoc, s.lintCacheExempt = true, mtime, size, doc, ex
	return doc, ex, nil
}

// GetLintRules returns the active prompt lint rules document.
func (s *Service) GetLintRules(_ context.Context) (contract.LintRulesDocument, error) {
	doc, _, err := s.loadCachedLintRules()
	return doc, err
}

// UpdateLintRules validates and atomically persists user lint rules via work.Engine.CommitFile.
func (s *Service) UpdateLintRules(ctx context.Context, doc contract.LintRulesDocument) (contract.LintRulesDocument, error) {
	for _, pat := range doc.ExemptPatterns {
		if _, err := regexp.Compile(pat); err != nil {
			return contract.LintRulesDocument{}, diag.Wrap(err, contract.ErrValidation, "invalid exempt regex pattern", map[string]any{"pattern": pat})
		}
	}
	seenIDs, normalized := make(map[string]bool, len(doc.Rules)), make([]contract.LintRule, 0, len(doc.Rules))
	for _, r := range doc.Rules {
		r.ID = strings.TrimSpace(r.ID)
		if r.ID == "" || seenIDs[r.ID] {
			return contract.LintRulesDocument{}, diag.NewFault(contract.ErrValidation, "invalid or duplicate lint rule id", map[string]any{"id": r.ID})
		}
		seenIDs[r.ID], r.Severity = true, cmp.Or(r.Severity, contract.SeverityWarning)
		switch r.Kind {
		case "mutuallyExclusive":
			if r.Tags = normalizeRuleTags(r.Tags); len(r.Tags) < 2 {
				return contract.LintRulesDocument{}, diag.NewFault(contract.ErrValidation, "mutuallyExclusive rule requires >= 2 tags", map[string]any{"id": r.ID})
			}
		case "contradiction":
			if r.Left, r.Right = normalizeRuleTags(r.Left), normalizeRuleTags(r.Right); len(r.Left) == 0 || len(r.Right) == 0 {
				return contract.LintRulesDocument{}, diag.NewFault(contract.ErrValidation, "contradiction rule requires left and right tags", map[string]any{"id": r.ID})
			}
		default:
			return contract.LintRulesDocument{}, diag.NewFault(contract.ErrValidation, "unsupported lint rule kind", map[string]any{"id": r.ID, "kind": r.Kind})
		}
		normalized = append(normalized, r)
	}
	if doc.ExemptPatterns == nil {
		doc.ExemptPatterns = []string{}
	}
	doc.Rules = normalized
	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return contract.LintRulesDocument{}, err
	}
	s.lintMu.Lock()
	defer s.lintMu.Unlock()
	s.lintCacheLoaded = false
	resRef := contract.ResourceRef{Kind: resKindDictionary, ID: "lint_rules"}
	if s.work != nil {
		return doc, s.work.CommitFile(ctx, s.lintRulesPath(), encoded, contract.StagedEvent{
			Event:   contract.EventResourceChanged{Resource: resRef, Action: "updated"},
			Domains: []string{"dictionary", string(contract.AreaStudio)}, Resource: &resRef, Sensitivity: contract.SensMetadata,
		})
	}
	return doc, store.CommitBytes(s.lintRulesPath(), encoded)
}
func normalizeRuleTags(tags []string) []string {
	var out []string
	for _, t := range tags {
		if norm := canonicalTagKey(t); norm != "" && !slices.Contains(out, norm) {
			out = append(out, norm)
		}
	}
	return out
}

// ParseRawPromptTokens splits comma-separated prompt text into TagToken items while respecting nested delimiters.
func ParseRawPromptTokens(prompt, idPrefix string) []contract.TagToken {
	if strings.TrimSpace(prompt) == "" {
		return nil
	}
	var parts []string
	var cur strings.Builder
	depth, escaped := 0, false
	for i := 0; i < len(prompt); i++ {
		ch := prompt[i]
		if !escaped && ch == ',' && depth == 0 {
			parts = append(parts, cur.String())
			cur.Reset()
			continue
		}
		cur.WriteByte(ch)
		switch {
		case escaped:
			escaped = false
		case ch == '\\':
			escaped = true
		case ch == '(' || ch == '[' || ch == '{' || ch == '<':
			depth++
		case ch == ')' || ch == ']' || ch == '}' || ch == '>':
			depth = max(0, depth-1)
		}
	}
	if cur.Len() > 0 {
		parts = append(parts, cur.String())
	}
	var tokens []contract.TagToken
	for i, part := range parts {
		if trimmed := strings.TrimSpace(part); trimmed != "" {
			tokens = append(tokens, contract.TagToken{ID: fmt.Sprintf("%s_%d", idPrefix, i+1), Raw: trimmed, Enabled: true})
		}
	}
	return tokens
}

// LintPrompt evaluates syntax, duplicate, cross-polarity, conflict/contradiction rules, and unknown tags with spell suggestions.
func (s *Service) LintPrompt(ctx context.Context, positive, negative []contract.TagToken) ([]contract.LintDiagnostic, error) {
	return s.lintPromptWithPolicy(ctx, positive, negative, false)
}

type activeLintTok struct{ id, raw, norm string }

func collectActiveLintSide(side string, list []contract.TagToken, nextID func(string) string) ([]activeLintTok, map[string][]string, []contract.LintDiagnostic) {
	var active []activeLintTok
	var diags []contract.LintDiagnostic
	byNorm := make(map[string][]string, len(list))
	for idx, tok := range list {
		raw := strings.TrimSpace(tok.Raw)
		if !tok.Enabled || raw == "" {
			continue
		}
		tokID := cmp.Or(tok.ID, fmt.Sprintf("%s_%d", side, idx+1))
		if synCode := checkTokenSyntax(raw); synCode != "" {
			diags = append(diags, contract.LintDiagnostic{ID: nextID("diag_syntax"), Kind: "syntax", Severity: contract.SeverityError, Code: synCode, Tags: []string{raw}, TokenIDs: []string{tokID}})
			continue
		}
		if norm := canonicalTagKey(raw); norm != "" && !strings.EqualFold(norm, "break") && !strings.EqualFold(norm, "and") {
			active, byNorm[norm] = append(active, activeLintTok{id: tokID, raw: raw, norm: norm}), append(byNorm[norm], tokID)
		}
	}
	return active, byNorm, diags
}

func collectDuplicateAndPolarityDiags(posActive, negActive []activeLintTok, posByNorm, negByNorm map[string][]string, nextID func(string) string) []contract.LintDiagnostic {
	var diags []contract.LintDiagnostic
	emitDups := func(code string, active []activeLintTok, byNorm map[string][]string) {
		seen := make(map[string]bool)
		for _, item := range active {
			if ids := byNorm[item.norm]; len(ids) > 1 && !seen[item.norm] {
				seen[item.norm] = true
				diags = append(diags, contract.LintDiagnostic{ID: nextID("diag_dup"), Kind: "duplicate", Severity: contract.SeverityWarning, Code: code, Tags: []string{item.norm}, TokenIDs: slices.Clone(ids)})
			}
		}
	}
	emitDups("DUPLICATE_POSITIVE_TAG", posActive, posByNorm)
	emitDups("DUPLICATE_NEGATIVE_TAG", negActive, negByNorm)
	seenCross := make(map[string]bool)
	for _, item := range posActive {
		if negIDs, ok := negByNorm[item.norm]; ok && !seenCross[item.norm] {
			seenCross[item.norm] = true
			diags = append(diags, contract.LintDiagnostic{ID: nextID("diag_cross"), Kind: "crossPolarity", Severity: contract.SeverityWarning, Code: "CROSS_POLARITY_TAG", Tags: []string{item.norm}, TokenIDs: append(slices.Clone(posByNorm[item.norm]), negIDs...)})
		}
	}
	return diags
}

func collectConflictRuleDiags(rules []contract.LintRule, posByNorm map[string][]string, nextID func(string) string) []contract.LintDiagnostic {
	var diags []contract.LintDiagnostic
	matchPosSet := func(candidates []string) ([]string, []string) {
		var tags, ids []string
		for _, rt := range candidates {
			if norm := canonicalTagKey(rt); len(posByNorm[norm]) > 0 && !slices.Contains(tags, norm) {
				tags, ids = append(tags, norm), append(ids, posByNorm[norm]...)
			}
		}
		return tags, ids
	}
	for _, rule := range rules {
		if !rule.Enabled {
			continue
		}
		switch rule.Kind {
		case "mutuallyExclusive":
			if tags, ids := matchPosSet(rule.Tags); len(tags) >= 2 {
				diags = append(diags, contract.LintDiagnostic{ID: nextID("diag_rule"), Kind: "conflict", Severity: rule.Severity, Code: "MUTUALLY_EXCLUSIVE", RuleID: rule.ID, Tags: tags, TokenIDs: ids})
			}
		case "contradiction":
			leftM, leftIDs := matchPosSet(rule.Left)
			rightM, rightIDs := matchPosSet(rule.Right)
			if len(leftM) > 0 && len(rightM) > 0 {
				tags := slices.Clone(leftM)
				for _, rt := range rightM {
					if !slices.Contains(tags, rt) {
						tags = append(tags, rt)
					}
				}
				diags = append(diags, contract.LintDiagnostic{ID: nextID("diag_rule"), Kind: "conflict", Severity: rule.Severity, Code: "CONTRADICTION", RuleID: rule.ID, Tags: tags, TokenIDs: append(leftIDs, rightIDs...)})
			}
		}
	}
	return diags
}

func (s *Service) collectUnknownTagDiags(sides [][]activeLintTok, customMap map[string]contract.CustomTagEntry, exempt []*regexp.Regexp, hideNSFW bool, nextID func(string) string) []contract.LintDiagnostic {
	var diags []contract.LintDiagnostic
	for _, active := range sides {
		checked := make(map[string]bool)
		for _, item := range active {
			if checked[item.norm] {
				continue
			}
			checked[item.norm] = true
			_, inCustom := customMap[item.norm]
			_, inDict := s.idx.byTag[item.norm]
			if inCustom || inDict || len(s.idx.byAlias[item.norm]) > 0 || slices.ContainsFunc(exempt, func(re *regexp.Regexp) bool { return re.MatchString(item.raw) || re.MatchString(item.norm) }) {
				continue
			}
			diags = append(diags, contract.LintDiagnostic{
				ID: nextID("diag_unknown"), Kind: "unknownTag", Severity: contract.SeverityInfo, Code: "UNKNOWN_TAG",
				Tags: []string{item.norm}, TokenIDs: []string{item.id}, Suggestions: s.suggestForSingle(item.norm, defaultSuggestLim, hideNSFW),
			})
		}
	}
	return diags
}

func (s *Service) lintPromptWithPolicy(_ context.Context, positive, negative []contract.TagToken, hideNSFW bool) ([]contract.LintDiagnostic, error) {
	doc, compiledExempt, err := s.loadCachedLintRules()
	if err != nil {
		return nil, err
	}
	seq := 0
	nextID := func(prefix string) string { seq++; return fmt.Sprintf("%s_%d", prefix, seq) }
	posActive, posByNorm, posSyn := collectActiveLintSide("pos", positive, nextID)
	negActive, negByNorm, negSyn := collectActiveLintSide("neg", negative, nextID)
	diags := append(append([]contract.LintDiagnostic{}, posSyn...), negSyn...)
	diags = append(diags, collectDuplicateAndPolarityDiags(posActive, negActive, posByNorm, negByNorm, nextID)...)
	diags = append(diags, collectConflictRuleDiags(doc.Rules, posByNorm, nextID)...)
	diags = append(diags, s.collectUnknownTagDiags([][]activeLintTok{posActive, negActive}, s.customOverlay().byTag, compiledExempt, hideNSFW, nextID)...)
	return diags, nil
}
func checkTokenSyntax(raw string) string {
	var stack []byte
	escaped := false
	for i := 0; i < len(raw); i++ {
		ch := raw[i]
		if escaped {
			escaped = false
		} else if ch == '\\' {
			escaped = true
		} else if closeCh, isOpen := bracketPairs[ch]; isOpen {
			stack = append(stack, closeCh)
		} else if ch == ')' || ch == ']' || ch == '}' {
			if len(stack) == 0 || stack[len(stack)-1] != ch {
				return "UNBALANCED_BRACKETS"
			}
			stack = stack[:len(stack)-1]
		}
	}
	if escaped || len(stack) > 0 {
		return "UNBALANCED_BRACKETS"
	}
	if inner := strings.TrimSpace(raw); len(inner) >= 2 && inner[0] == '(' && inner[len(inner)-1] == ')' {
		body := strings.TrimSpace(inner[1 : len(inner)-1])
		if body == "" {
			return "EMPTY_WEIGHT_GROUP"
		}
		if colon := strings.LastIndexByte(body, ':'); colon >= 0 {
			tagPart, weightPart := strings.TrimSpace(body[:colon]), strings.TrimSpace(body[colon+1:])
			if tagPart == "" || weightPart == "" {
				return "INVALID_WEIGHT_SYNTAX"
			}
			if !strings.EqualFold(tagPart, "rating") {
				if _, err := strconv.ParseFloat(weightPart, 1<<6); err != nil {
					return "INVALID_WEIGHT_SYNTAX"
				}
			}
		}
	}
	return ""
}

type (
	SearchInput struct {
		Query    string `json:"query"`
		Category *int   `json:"category,omitempty"`
		Limit    int    `json:"limit,omitempty"`
		HideNSFW bool   `json:"hideNsfw,omitempty"`
	}
	SearchOutput struct {
		Items []contract.TagEntry `json:"items"`
	}
	LookupInput struct {
		Tags []string `json:"tags"`
	}
	LookupOutput struct {
		Entries map[string]contract.TagEntry `json:"entries"`
	}
	SuggestInput struct {
		Tags  []string `json:"tags"`
		Limit int      `json:"limit,omitempty"`
	}
	SuggestOutput struct {
		Items []contract.SpellSuggestion `json:"items"`
	}
	CustomTagsListInput struct {
		Query string `json:"query,omitempty"`
		Limit int    `json:"limit,omitempty"`
	}
	CustomTagsListOutput struct {
		Items []contract.CustomTagEntry `json:"items"`
	}
	CustomTagDeleteInput struct {
		Tag string `json:"tag"`
	}
	WhitelistTagInput struct {
		Tag      string `json:"tag"`
		Category int    `json:"category,omitempty"`
		Zh       string `json:"zh,omitempty"`
	}
	LintOutput struct {
		Diagnostics []contract.LintDiagnostic `json:"diagnostics"`
	}
	CustomTagUpsertInput struct {
		Tag         string   `json:"tag"`
		Category    int      `json:"category,omitempty"`
		Count       int      `json:"count,omitempty"`
		Zh          string   `json:"zh,omitempty"`
		Aliases     []string `json:"aliases,omitempty"`
		Whitelisted bool     `json:"whitelisted,omitempty"`
	}
	LintInput struct {
		Positive       []contract.TagToken `json:"positive,omitempty"`
		Negative       []contract.TagToken `json:"negative,omitempty"`
		PositivePrompt string              `json:"positivePrompt,omitempty"`
		NegativePrompt string              `json:"negativePrompt,omitempty"`
	}
)

// Register binds all dictionary capabilities onto the host Catalog with explicit Access and Risk levels.
func (s *Service) Register(cat *catalog.Catalog) error {
	callerHidesNSFW := func(x *catalog.CallCtx) bool {
		return (x != nil && x.Access.Images().Rank() < contract.ImgAllImages.Rank()) || s.prefsHideNSFW()
	}
	catalog.Register(cat, catalog.Descriptor{Name: "dictionary.search", Summary: "Search bilingual Danbooru and custom tags", Req: auth.Metadata(), Risk: catalog.RiskRead, Positional: []string{"query"}},
		func(ctx context.Context, x *catalog.CallCtx, in SearchInput) (SearchOutput, error) {
			restricted := x != nil && x.Access.Images().Rank() < contract.ImgAllImages.Rank()
			return SearchOutput{Items: s.SearchTags(ctx, SearchOptions{Query: in.Query, Category: in.Category, Limit: in.Limit, HideNSFW: in.HideNSFW || restricted || s.prefsHideNSFW(), IncludeZh: s.showTranslations(), RedactOnly: restricted})}, nil
		})
	catalog.Register(cat, catalog.Descriptor{Name: "dictionary.lookup", Summary: "Batch resolve exact tags and aliases", Req: auth.Metadata(), Risk: catalog.RiskRead},
		func(ctx context.Context, x *catalog.CallCtx, in LookupInput) (LookupOutput, error) {
			entries, err := s.lookupTagsWithPolicy(ctx, in.Tags, s.showTranslations(), callerHidesNSFW(x))
			return LookupOutput{Entries: entries}, err
		})
	catalog.Register(cat, catalog.Descriptor{Name: "dictionary.suggest", Summary: "Suggest closest canonical tags within edit distance 2", Req: auth.Metadata(), Risk: catalog.RiskRead},
		func(ctx context.Context, x *catalog.CallCtx, in SuggestInput) (SuggestOutput, error) {
			return SuggestOutput{Items: s.SuggestTags(ctx, in.Tags, in.Limit, callerHidesNSFW(x))}, nil
		})
	catalog.Register(cat, catalog.Descriptor{Name: "dictionary.customTags.list", Summary: "List custom tags and whitelisted entries", Req: auth.Metadata(), Risk: catalog.RiskRead},
		func(ctx context.Context, _ *catalog.CallCtx, in CustomTagsListInput) (CustomTagsListOutput, error) {
			items, err := s.ListCustomTags(ctx, in.Query, in.Limit)
			return CustomTagsListOutput{Items: items}, err
		})
	catalog.Register(cat, catalog.Descriptor{Name: "dictionary.customTags.upsert", Summary: "Create or update a custom tag entry", Req: auth.Area(contract.AreaStudio, contract.PermWrite), Risk: catalog.RiskNormal, Positional: []string{"tag"}},
		func(ctx context.Context, _ *catalog.CallCtx, in CustomTagUpsertInput) (contract.CustomTagEntry, error) {
			return s.UpsertCustomTag(ctx, contract.CustomTagEntry{Tag: in.Tag, Category: in.Category, Count: in.Count, Zh: in.Zh, Aliases: in.Aliases, Whitelisted: in.Whitelisted})
		})
	catalog.Register(cat, catalog.Descriptor{Name: "dictionary.customTags.delete", Summary: "Delete a custom tag entry", Req: auth.Area(contract.AreaStudio, contract.PermWrite), Risk: catalog.RiskNormal, Positional: []string{"tag"}},
		func(ctx context.Context, _ *catalog.CallCtx, in CustomTagDeleteInput) (catalog.AckOutput, error) {
			return catalog.AckOutput{OK: true}, s.DeleteCustomTag(ctx, in.Tag)
		})
	catalog.Register(cat, catalog.Descriptor{Name: "dictionary.whitelistTag", Summary: "Whitelist a custom trigger word or artist tag", Req: auth.Area(contract.AreaStudio, contract.PermWrite), Risk: catalog.RiskNormal, Positional: []string{"tag"}},
		func(ctx context.Context, _ *catalog.CallCtx, in WhitelistTagInput) (contract.CustomTagEntry, error) {
			return s.WhitelistTag(ctx, in.Tag, in.Category, in.Zh)
		})
	catalog.Register(cat, catalog.Descriptor{Name: "dictionary.lint", Summary: "Run prompt syntax, conflict, and unknown-tag lint diagnostics", Req: auth.Metadata(), Risk: catalog.RiskRead},
		func(ctx context.Context, x *catalog.CallCtx, in LintInput) (LintOutput, error) {
			pos, neg := in.Positive, in.Negative
			if len(pos) == 0 && in.PositivePrompt != "" {
				pos = ParseRawPromptTokens(in.PositivePrompt, "pos")
			}
			if len(neg) == 0 && in.NegativePrompt != "" {
				neg = ParseRawPromptTokens(in.NegativePrompt, "neg")
			}
			diags, err := s.lintPromptWithPolicy(ctx, pos, neg, callerHidesNSFW(x))
			return LintOutput{Diagnostics: diags}, err
		})
	catalog.Register(cat, catalog.Descriptor{Name: "dictionary.lintRules.get", Summary: "Read active prompt lint rules", Req: auth.Area(contract.AreaStudio, contract.PermRead), Risk: catalog.RiskRead},
		func(ctx context.Context, _ *catalog.CallCtx, _ catalog.EmptyInput) (contract.LintRulesDocument, error) {
			return s.GetLintRules(ctx)
		})
	catalog.Register(cat, catalog.Descriptor{Name: "dictionary.lintRules.update", Summary: "Validate and save prompt lint rules", Req: auth.Area(contract.AreaStudio, contract.PermWrite), Risk: catalog.RiskNormal},
		func(ctx context.Context, _ *catalog.CallCtx, in contract.LintRulesDocument) (contract.LintRulesDocument, error) {
			return s.UpdateLintRules(ctx, in)
		})
	return nil
}
