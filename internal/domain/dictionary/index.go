package dictionary

import (
	"cmp"
	"comfy-workbench/internal/contract"
	"context"
	"slices"
	"strconv"
	"strings"
)

const (
	maxEditDistance   = 2
	defaultSuggestLim = 0x05
)

type indexedTag struct {
	Tag        string
	Category   int
	Count      int
	Zh         string
	Aliases    []string
	zhLow      string
	aliasesLow []string
}

type staticIndex struct {
	records      []indexedTag
	byTag        map[string]int
	byAlias      map[string][]int
	prefix1      map[byte][]int
	prefix2      map[string][]int
	spellDeletes map[string][]int
	trigrams     map[string][]int
	gram3        map[uint32][]int32
	gram2        map[uint16][]int32
	zhRunes      map[rune][]int32
}

type scoredCandidate struct {
	entry contract.TagEntry
	tier  int
	count int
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
		records:      records,
		byTag:        make(map[string]int, len(records)),
		byAlias:      make(map[string][]int, len(records)),
		prefix1:      make(map[byte][]int, 0x40),
		prefix2:      make(map[string][]int, 1<<10),
		spellDeletes: make(map[string][]int, 1<<16),
		trigrams:     make(map[string][]int, 1<<15),
		gram3:        make(map[uint32][]int32, 1<<15),
		gram2:        make(map[uint16][]int32, 1<<11),
		zhRunes:      make(map[rune][]int32, 1<<12),
	}
	spellCap := min(len(records), 1<<14)
	for i := range records {
		rec := &records[i]
		idx32 := int32(i)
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
	ia := 0
	ib := 0
	for ia < len(a) && ib < len(b) {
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
				best1 = post
				key1 = k
				has1 = true
			} else if k != key1 {
				if len(post) < len(best1) {
					best2 = best1
					best1 = post
					key1 = k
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
			best1 = post
			rune1 = r
			has1 = true
		} else if r != rune1 {
			if len(post) < len(best1) {
				best2 = best1
				best1 = post
				rune1 = r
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
		f := s[0]
		l := s[len(s)-1]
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
	restored := strings.ReplaceAll(strings.ReplaceAll(s, "\x01", "("), "\x02", ")")
	return strings.Join(strings.Fields(strings.ToLower(strings.TrimSpace(restored))), "_")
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
	redacted := s.IsRedactedTag(rec.Tag)
	zh := ""
	aliases := slices.Clone(rec.Aliases)
	if includeZh {
		zh = rec.Zh
	}
	if redacted && maskRedacted {
		zh = ""
		aliases = nil
	}
	return contract.TagEntry{
		Tag:      rec.Tag,
		Category: rec.Category,
		Count:    rec.Count,
		Zh:       zh,
		Aliases:  aliases,
		Redacted: redacted,
		Custom:   custom,
	}
}

// SearchTags executes ranked search across custom tags and the Danbooru + Chinese dictionary index.
func (s *Service) SearchTags(_ context.Context, opts SearchOptions) []contract.TagEntry {
	limit := opts.Limit
	singleCharCap := 1 << 12
	if s.cfg != nil {
		tun := s.cfg.Tuning().Dict.Search
		limit = cmp.Or(limit, tun.DefaultLimit)
		singleCharCap = cmp.Or(tun.SingleCharScan, singleCharCap)
	}
	limit = cmp.Or(limit, 0x28)
	rawQuery := strings.TrimSpace(opts.Query)
	qNorm := canonicalTagKey(rawQuery)
	qRawLower := strings.ToLower(rawQuery)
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
		hits = append(hits, scoredCandidate{
			entry: s.toTagEntry(rec, custom, opts.IncludeZh, opts.RedactOnly),
			tier:  tier,
			count: rec.Count,
		})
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
	out := make(map[string]contract.TagEntry, len(tags))
	customMap := s.customOverlay().byTag
	for _, raw := range tags {
		norm := canonicalTagKey(raw)
		if norm == "" {
			continue
		}
		if ct, ok := customMap[norm]; ok {
			rec := indexedTag{Tag: ct.Tag, Category: ct.Category, Count: ct.Count, Zh: ct.Zh, Aliases: ct.Aliases}
			out[norm] = s.toTagEntry(rec, true, includeZh, maskRedacted)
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
			out = append(out, contract.SpellSuggestion{
				Input:       raw,
				Suggestions: s.suggestForSingle(norm, limit, hideNSFW),
			})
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
	tgCounts := make(map[int]int, 0x80)
	tgs := extractTrigrams(norm)
	minShared := max(1, len(tgs)-0x03)
	for _, tg := range tgs {
		for _, idx := range s.idx.trigrams[tg] {
			tgCounts[idx]++
			if tgCounts[idx] >= minShared {
				candidateSet[idx] = true
			}
		}
	}
	type rankedSpell struct {
		tag   string
		dist  int
		count int
	}
	var matches []rankedSpell
	seen := make(map[string]bool)
	checkWord := func(tag string, count int) {
		diff := len(tag) - len(norm)
		if tag != norm && !seen[tag] && diff >= -maxEditDistance && diff <= maxEditDistance && (!hideNSFW || !s.IsRedactedTag(tag)) {
			if dist := damerauLevenshteinBounded(norm, tag, maxEditDistance); dist <= maxEditDistance {
				seen[tag] = true
				matches = append(matches, rankedSpell{tag: tag, dist: dist, count: count})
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
	la := len(a)
	lb := len(b)
	if la-lb > maxDist || lb-la > maxDist {
		return maxDist + 1
	}
	if a == b {
		return 0
	}
	prevPrev := make([]int, lb+1)
	prev := make([]int, lb+1)
	curr := make([]int, lb+1)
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
			curr[j] = best
			rowMin = min(rowMin, best)
		}
		if rowMin > maxDist {
			return maxDist + 1
		}
		copy(prevPrev, prev)
		copy(prev, curr)
	}
	return prev[lb]
}
