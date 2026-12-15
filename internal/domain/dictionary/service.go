package dictionary

import (
	"cmp"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
)

var (
	defaultNSFWExact = []string{
		"nude", "completely_nude", "naked", "topless", "bottomless", "nipples", "erect_nipples", "puffy_nipples", "areolae", "areola",
		"pussy", "vaginal", "clitoris", "labia", "vulva", "pubic_hair", "penis", "erection", "testicles", "anus", "genitals",
		"no_panties", "no_underwear", "cum", "cumshot", "creampie", "bukkake", "orgasm", "futanari", "sex", "group_sex", "penetration",
		"fellatio", "cunnilingus", "paizuri", "handjob", "masturbation", "fingering", "ahegao", "spread_pussy", "uncensored", "censored",
		"mosaic_censoring", "hentai", "r-18", "r18", "nsfw", "rating:explicit", "rating:e", "underboob", "sideboob", "panty_peek",
		"upskirt", "cameltoe", "no_bra", "see-through", "micro_bikini", "lingerie", "bondage", "bdsm",
		"cleft_of_venus", "breasts", "small_breasts", "undressing", "underwear", "panties", "bra", "pantyhose_pull", "clothes_pull",
	}
	defaultNSFWPrefixes = []string{"naked_", "cum_", "spread_pussy", "spread_anus", "no_panties"}
)

type nsfwMatcher struct {
	exact    map[string]bool
	prefixes []string
}

// SearchOptions controls dictionary search filtering, limit, and redaction behavior.
type SearchOptions struct {
	Query      string
	Category   *int
	Limit      int
	HideNSFW   bool
	IncludeZh  bool
	RedactOnly bool
}

// Service owns the Danbooru + Chinese tag index, custom tag overlay, and prompt lint rules.
type Service struct {
	db              *store.DB
	work            *work.Engine
	cfg             *config.Handle
	dataDir         string
	repoRoot        string
	idx             *staticIndex
	nsfw            *nsfwMatcher
	customMu        sync.RWMutex
	custom          customOverlay
	lintMu          sync.RWMutex
	lintCacheLoaded bool
	lintCacheMtime  int64
	lintCacheSize   int64
	lintCacheDoc    contract.LintRulesDocument
	lintCacheExempt []*regexp.Regexp
}

// New constructs the dictionary domain service, loading or caching the Danbooru + Chinese CSV corpus.
func New(db *store.DB, w *work.Engine, cfg *config.Handle, dataDir, repoRoot string) (*Service, error) {
	resolvedRoot := resolveRepoRoot(repoRoot)
	var maxCSVBytes int64
	keywordsFile := filepath.Join("data", "vision", "nsfw_keywords.txt")
	if cfg != nil {
		maxCSVBytes = cfg.Tuning().Dict.Overlay.MaxCsvBytes
		keywordsFile = cmp.Or(cfg.Tuning().Vision.Nsfw.KeywordsFile, keywordsFile)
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
		db:       db,
		work:     w,
		cfg:      cfg,
		dataDir:  dataDir,
		repoRoot: resolvedRoot,
		idx:      idx,
		nsfw:     loadNSFWMatcher(resolvedRoot, dataDir, keywordsFile),
		custom:   customOverlay{byTag: make(map[string]contract.CustomTagEntry)},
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
	m := &nsfwMatcher{
		exact:    make(map[string]bool, len(defaultNSFWExact)*2),
		prefixes: slices.Clone(defaultNSFWPrefixes),
	}
	for _, w := range defaultNSFWExact {
		m.exact[w] = true
	}
	clean := strings.TrimSpace(keywordsRel)
	hasTraversal := slices.Contains(strings.FieldsFunc(clean, func(r rune) bool { return r == '/' || r == '\\' }), "..")
	if clean == "" || hasTraversal {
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
	if m == nil || norm == "" {
		return false
	}
	return m.exact[norm] || slices.ContainsFunc(m.prefixes, func(p string) bool { return strings.HasPrefix(norm, p) })
}
