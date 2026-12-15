package dictionary

import (
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sync"
	"sync/atomic"
)

// NSFWClassifier classifies whether a tag is NSFW without importing sibling domain packages.
type NSFWClassifier interface {
	IsNSFWTag(tag string) bool
}

type nsfwClassifierRef struct {
	classifier NSFWClassifier
}

var fallbackNSFWExact = []string{
	"nude", "completely_nude", "naked", "topless", "bottomless", "nipples",
	"pussy", "penis", "cum", "sex", "hentai", "r-18", "r18", "nsfw",
	"rating:explicit", "rating:e", "rating:questionable", "rating:q",
	"lingerie", "cleft_of_venus", "breasts", "small_breasts", "undressing", "underwear", "panties", "bra",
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
	nsfw            atomic.Pointer[nsfwClassifierRef]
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
func New(db *store.DB, w *work.Engine, cfg *config.Handle, dataDir, repoRoot string, classifiers ...NSFWClassifier) (*Service, error) {
	resolvedRoot := resolveRepoRoot(repoRoot)
	var maxCSVBytes int64
	if cfg != nil {
		maxCSVBytes = cfg.Tuning().Dict.Overlay.MaxCsvBytes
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
		custom:   customOverlay{byTag: make(map[string]contract.CustomTagEntry)},
	}
	for _, c := range classifiers {
		if c != nil {
			svc.SetNSFWClassifier(c)
			break
		}
	}
	if dataDir != "" {
		if err := svc.ensureLintRulesSeeded(); err != nil {
			return nil, err
		}
	}
	if db != nil || dataDir != "" {
		_ = svc.reloadCustomTagsFromDB(context.Background())
	}
	return svc, nil
}

// SetNSFWClassifier atomically binds or replaces the shared NSFW tag classifier port.
func (s *Service) SetNSFWClassifier(c NSFWClassifier) {
	if s == nil {
		return
	}
	if c == nil {
		s.nsfw.Store(nil)
		return
	}
	s.nsfw.Store(&nsfwClassifierRef{classifier: c})
}

// IsRedactedTag reports whether tag is classified as NSFW according to the active NSFW classifier.
func (s *Service) IsRedactedTag(tag string) bool {
	if s == nil {
		return false
	}
	if ref := s.nsfw.Load(); ref != nil && ref.classifier != nil {
		return ref.classifier.IsNSFWTag(tag)
	}
	norm := contract.CanonicalTagKey(tag)
	return norm != "" && slices.Contains(fallbackNSFWExact, norm)
}

func (s *Service) maxOverlayCSVBytes() int64 {
	if s != nil && s.cfg != nil {
		return s.cfg.Tuning().Dict.Overlay.MaxCsvBytes
	}
	return 0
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
