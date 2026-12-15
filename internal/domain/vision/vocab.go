package vision

import (
	"bytes"
	"comfy-workbench/internal/contract"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"strings"
	"time"
)

const (
	defaultSQLInChunk = 0x100
	vocabStatTTL      = 0x1f4 * time.Millisecond
)

const baselineNSFWKeywords = `
explicit:nude
explicit:completely nude
explicit:naked
explicit:topless
explicit:bottomless
explicit:nipples
explicit:erect nipples
explicit:puffy nipples
explicit:inverted nipples
explicit:areolae
explicit:areola
explicit:areola slip
explicit:nipple slip
explicit:nipslip
explicit:exposed breasts
explicit:breasts out
explicit:breast slip
explicit:pussy
explicit:vaginal
explicit:clitoris
explicit:labia
explicit:vulva
explicit:mons pubis
explicit:pubic hair
explicit:female pubic hair
explicit:male pubic hair
explicit:penis
explicit:erection
explicit:erect penis
explicit:testicles
explicit:scrotum
explicit:glans
explicit:anus
explicit:butthole
explicit:genitals
explicit:perineum
explicit:genital peek
explicit:pussy peek
explicit:no panties
explicit:no underwear
explicit:pussy juice
explicit:precum
explicit:cum
explicit:cumshot
explicit:creampie
explicit:internal cumshot
explicit:bukkake
explicit:facial
explicit:cumdrip
explicit:gokkun
explicit:ejaculation
explicit:orgasm
explicit:female orgasm
explicit:squirting
explicit:lactation
explicit:lactating
explicit:futanari
explicit:sex
explicit:group sex
explicit:threesome
explicit:orgy
explicit:gangbang
explicit:penetration
explicit:double penetration
explicit:vaginal sex
explicit:anal
explicit:anal sex
explicit:oral
explicit:fellatio
explicit:cunnilingus
explicit:irrumatio
explicit:deepthroat
explicit:paizuri
explicit:titjob
explicit:handjob
explicit:footjob
explicit:thighjob
explicit:thigh sex
explicit:intercrural
explicit:buttjob
explicit:masturbation
explicit:female masturbation
explicit:male masturbation
explicit:fingering
explicit:clitoral stimulation
explicit:imminent penetration
explicit:imminent sex
explicit:after sex
explicit:missionary
explicit:doggy style
explicit:cowgirl position
explicit:reverse cowgirl position
explicit:mating press
explicit:sex from behind
explicit:ahegao
explicit:fucked silly
explicit:spread pussy
explicit:spread ass
explicit:spread anus
explicit:vibrator
explicit:dildo
explicit:sex toy
explicit:anal beads
explicit:butt plug
explicit:uncensored
explicit:censored
explicit:mosaic censoring
explicit:bar censor
explicit:censor bar
explicit:convenient censoring
explicit:hentai
explicit:r-18
explicit:r18
explicit:nsfw
explicit:cleft of venus
explicit:spread labia
prefix:naked 
prefix:cum 
prefix:spread pussy
prefix:spread anus
prefix:no panties
suggestive:underboob
suggestive:sideboob
suggestive:panty peek
suggestive:upskirt
suggestive:cameltoe
suggestive:no bra
suggestive:see-through
suggestive:micro bikini
suggestive:lingerie
suggestive:bondage
suggestive:bdsm
suggestive:torn clothes
suggestive:ass visible through thighs
suggestive:nipple cutout
suggestive:breast press
suggestive:straddling
suggestive:groping
suggestive:breast grab
suggestive:ass grab
suggestive:clothes lift
suggestive:panties aside
suggestive:skirt lift
suggestive:spread legs
suggestive:open clothes
suggestive:unbuttoned
suggestive:partially unbuttoned
suggestive:naked apron
suggestive:naked ribbon
suggestive:naked towel
suggestive:naked shirt
suggestive:naked coat
suggestive:naked sweater
suggestive:bikini aside
suggestive:breasts
suggestive:small breasts
suggestive:medium breasts
suggestive:large breasts
suggestive:huge breasts
suggestive:gigantic breasts
suggestive:cleavage
suggestive:underwear
suggestive:panties
suggestive:bra
suggestive:undressing
suggestive:partially undressed
suggestive:pantyhose pull
suggestive:panties pull
suggestive:clothes pull
suggestive:skirt pull
suggestive:shorts pull
suggestive:ass
suggestive:buttocks
suggestive:butt crack
suggestive:pantyshot
suggestive:no pants
suggestive:no shirt
suggestive:wet clothes
suggestive:erotic
suggestive:ecchi
`

type nsfwPrefixRule struct {
	text         string
	wordBoundary bool
}

type nsfwVocabulary struct {
	explicit   map[string]bool
	suggestive map[string]bool
	prefixes   []nsfwPrefixRule
}

type nsfwVocabSnapshot struct {
	key          string
	resolvedPath string
	mtime        int64
	size         int64
	checkedNano  int64
	hash         string
	vocab        nsfwVocabulary
}

func (v nsfwVocabulary) empty() bool {
	return len(v.explicit) == 0 && len(v.suggestive) == 0 && len(v.prefixes) == 0
}

func (v nsfwVocabulary) classify(tag string) string {
	canon := contract.CanonicalKeywordSpace(tag)
	switch {
	case canon == "":
		return ""
	case v.explicit[canon]:
		return "explicit"
	case v.suggestive[canon]:
		return "suggestive"
	}
	for _, p := range v.prefixes {
		if contract.MatchKeywordPrefix(canon, p.text, p.wordBoundary) {
			return "explicit"
		}
	}
	return ""
}

func classifyRatingKeyword(canon string) contract.SafetyLevel {
	switch canon {
	case "rating:explicit", "explicit", "rating:e", "nsfw", "r-18", "r18":
		return contract.SafetyExplicit
	case "rating:questionable", "questionable", "rating:q", "rating:sensitive":
		return contract.SafetyQuestionable
	default:
		return contract.SafetyUnknown
	}
}

func classifyNSFWTagLevel(v nsfwVocabulary, tag string) contract.SafetyLevel {
	canon := contract.CanonicalKeywordSpace(tag)
	if canon == "" {
		return contract.SafetyUnknown
	}
	if ratingLvl := classifyRatingKeyword(canon); ratingLvl != contract.SafetyUnknown {
		return ratingLvl
	}
	switch v.classify(canon) {
	case "explicit":
		return contract.SafetyExplicit
	case "suggestive":
		return contract.SafetyQuestionable
	default:
		return contract.SafetyUnknown
	}
}

func parseNSFWVocabularyBytes(raw []byte) nsfwVocabulary {
	vocab := nsfwVocabulary{
		explicit:   map[string]bool{},
		suggestive: map[string]bool{},
	}
	for _, rawLine := range strings.Split(string(raw), "\n") {
		line := strings.TrimRight(rawLine, "\r")
		trimmed := strings.TrimSpace(line)
		idx := strings.IndexByte(line, ':')
		if trimmed == "" || strings.HasPrefix(trimmed, "#") || idx <= 0 {
			continue
		}
		kind := strings.ToLower(strings.TrimSpace(line[:idx]))
		restRaw := line[idx+1:]
		switch kind {
		case "explicit":
			if k := contract.CanonicalKeywordSpace(restRaw); k != "" {
				vocab.explicit[k] = true
			}
		case "suggestive":
			if k := contract.CanonicalKeywordSpace(restRaw); k != "" {
				vocab.suggestive[k] = true
			}
		case "prefix":
			cleaned := strings.TrimSuffix(restRaw, "*")
			wordBoundary := strings.HasSuffix(cleaned, " ") || strings.HasSuffix(cleaned, "_")
			if pText := contract.CanonicalKeywordSpace(cleaned); pText != "" {
				vocab.prefixes = append(vocab.prefixes, nsfwPrefixRule{
					text:         pText,
					wordBoundary: wordBoundary,
				})
			}
		}
	}
	return vocab
}

// IsNSFWTag reports whether tag is classified as explicit or suggestive by the active NSFW vocabulary or rating prefix.
func (s *Service) IsNSFWTag(tag string) bool {
	vocab, _ := s.loadNSFWVocabulary()
	return classifyNSFWTagLevel(vocab, tag) != contract.SafetyUnknown
}

func (s *Service) keywordsConfigPath() string {
	if s.cfg != nil {
		return s.cfg.Tuning().Vision.Nsfw.KeywordsFile
	}
	return "data/vision/nsfw_keywords.txt"
}

func (s *Service) sqlInChunk() int {
	if s.cfg != nil {
		if n := s.cfg.Tuning().Store.SqlInChunk; n > 0 {
			return n
		}
	}
	return defaultSQLInChunk
}

func (s *Service) loadNSFWVocabulary() (nsfwVocabulary, string) {
	return s.refreshNSFWVocabulary(false)
}

func (s *Service) refreshNSFWVocabulary(forceStat bool) (nsfwVocabulary, string) {
	kwFile := s.keywordsConfigPath()
	nowNano := time.Now().UnixNano()
	if !forceStat {
		if snap := s.vocabSnap.Load(); snap != nil && snap.key == kwFile && nowNano-snap.checkedNano < int64(vocabStatTTL) {
			return snap.vocab, snap.hash
		}
	}
	s.vocabMu.Lock()
	defer s.vocabMu.Unlock()
	nowNano = time.Now().UnixNano()
	prev := s.vocabSnap.Load()
	if !forceStat && prev != nil && prev.key == kwFile && nowNano-prev.checkedNano < int64(vocabStatTTL) {
		return prev.vocab, prev.hash
	}
	resolvedPath, st := s.resolveRepoOrDataFile(kwFile)
	var mtime, size int64
	if st != nil {
		mtime = st.ModTime().UnixNano()
		size = st.Size()
	}
	if prev != nil && prev.key == kwFile && prev.resolvedPath == resolvedPath && prev.mtime == mtime && prev.size == size {
		refreshed := *prev
		refreshed.checkedNano = nowNano
		s.vocabSnap.Store(&refreshed)
		return refreshed.vocab, refreshed.hash
	}
	var raw []byte
	var readErr error
	if resolvedPath != "" {
		raw, readErr = os.ReadFile(resolvedPath)
	}
	if resolvedPath == "" || readErr != nil || len(bytes.TrimSpace(raw)) == 0 {
		raw = []byte(baselineNSFWKeywords)
	}
	vocab := parseNSFWVocabularyBytes(raw)
	if vocab.empty() {
		raw = []byte(baselineNSFWKeywords)
		vocab = parseNSFWVocabularyBytes(raw)
	}
	sum := sha256.Sum256(raw)
	hashHex := hex.EncodeToString(sum[:])
	next := &nsfwVocabSnapshot{
		key:          kwFile,
		resolvedPath: resolvedPath,
		mtime:        mtime,
		size:         size,
		checkedNano:  nowNano,
		hash:         hashHex,
		vocab:        vocab,
	}
	s.vocabSnap.Store(next)
	return vocab, hashHex
}

func (s *Service) ThresholdSignature() string {
	_, kwSHA := s.refreshNSFWVocabulary(true)
	return s.thresholdSignatureWithHash(kwSHA)
}

func (s *Service) thresholdSignatureWithHash(kwSHA string) string {
	nsfwPrefs := s.cfg.Prefs().Vision.Nsfw
	nsfwTuning := s.cfg.Tuning().Vision.Nsfw
	fast := nsfwTuning.Fast
	sum := sha256.Sum256([]byte(fmt.Sprintf(
		"%.6f|%.6f|%.6f|%.6f|%.6f|%.6f|%.6f|%.6f|%.6f|%d|%s",
		nsfwPrefs.ExplicitThreshold, nsfwTuning.ExplicitCooccurMin, nsfwTuning.SuggestiveCooccurMin,
		nsfwTuning.RatingExplicitMin, nsfwTuning.RatingQuestionableMin, fast.ExplicitScore,
		fast.TorsoRatioMin, fast.SuggestiveScore, fast.SkinRatioMin, fast.SampleSide, kwSHA,
	)))
	return hex.EncodeToString(sum[:])
}
