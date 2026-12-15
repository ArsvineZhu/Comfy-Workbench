package dictionary

import (
	"bytes"
	"cmp"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"context"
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
)

var bracketPairs = map[byte]byte{'(': ')', '[': ']', '{': '}'}

type activeLintTok struct {
	id   string
	raw  string
	norm string
}

func defaultLintRulesDocument() contract.LintRulesDocument {
	return contract.LintRulesDocument{
		ExemptPatterns: []string{`^lora:`, `^embedding:`, `^<[^>]+>$`, `^(?i:break|and)$`},
		Rules: []contract.LintRule{
			{
				ID:       "time-of-day",
				Kind:     "mutuallyExclusive",
				Label:    "Time of day conflict",
				Severity: contract.SeverityWarning,
				Tags:     []string{"day", "night", "sunset", "sunrise", "twilight"},
				Enabled:  true,
			},
			{
				ID:       "girl-count",
				Kind:     "mutuallyExclusive",
				Label:    "Conflicting female character count",
				Severity: contract.SeverityWarning,
				Tags:     []string{"1girl", "2girls", "3girls", "4girls", "5girls", "6+girls", "multiple_girls", "no_humans"},
				Enabled:  true,
			},
			{
				ID:       "boy-count",
				Kind:     "mutuallyExclusive",
				Label:    "Conflicting male character count",
				Severity: contract.SeverityWarning,
				Tags:     []string{"1boy", "2boys", "3boys", "4boys", "5boys", "6+boys", "multiple_boys", "no_humans"},
				Enabled:  true,
			},
			{
				ID:       "hair-length",
				Kind:     "mutuallyExclusive",
				Label:    "Mutually exclusive hair length",
				Severity: contract.SeverityWarning,
				Tags:     []string{"very_short_hair", "short_hair", "medium_hair", "long_hair", "very_long_hair", "bald"},
				Enabled:  true,
			},
			{
				ID:       "background-style",
				Kind:     "mutuallyExclusive",
				Label:    "Mutually exclusive background complexity",
				Severity: contract.SeverityInfo,
				Tags:     []string{"simple_background", "detailed_background", "transparent_background"},
				Enabled:  true,
			},
			{
				ID:       "solo-vs-group",
				Kind:     "contradiction",
				Label:    "Solo contradicts multi-character tags",
				Severity: contract.SeverityError,
				Left:     []string{"solo"},
				Right:    []string{"2girls", "3girls", "multiple_girls", "2boys", "3boys", "multiple_boys", "group", "crowd", "couple"},
				Enabled:  true,
			},
			{
				ID:       "no-humans-vs-person",
				Kind:     "contradiction",
				Label:    "No humans contradicts character count tags",
				Severity: contract.SeverityError,
				Left:     []string{"no_humans"},
				Right:    []string{"1girl", "1boy", "solo", "2girls", "2boys", "multiple_girls", "multiple_boys"},
				Enabled:  true,
			},
			{
				ID:       "monochrome-vs-colorful",
				Kind:     "contradiction",
				Label:    "Monochrome contradicts colorful palette tags",
				Severity: contract.SeverityWarning,
				Left:     []string{"monochrome", "greyscale"},
				Right:    []string{"colorful", "rainbow"},
				Enabled:  true,
			},
		},
	}
}

func (s *Service) lintRulesPath() string {
	return filepath.Join(s.dataDir, "lint_rules.json")
}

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
	var mtime int64 = -1
	var size int64 = -1
	if st, err := os.Stat(p); err == nil {
		mtime = st.ModTime().UnixNano()
		size = st.Size()
	}
	s.lintMu.RLock()
	if s.lintCacheLoaded && s.lintCacheMtime == mtime && s.lintCacheSize == size {
		doc := s.lintCacheDoc
		ex := s.lintCacheExempt
		s.lintMu.RUnlock()
		return doc, ex, nil
	}
	s.lintMu.RUnlock()

	s.lintMu.Lock()
	defer s.lintMu.Unlock()
	if st, err := os.Stat(p); err == nil {
		mtime = st.ModTime().UnixNano()
		size = st.Size()
	} else {
		mtime = -1
		size = -1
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
	s.lintCacheLoaded = true
	s.lintCacheMtime = mtime
	s.lintCacheSize = size
	s.lintCacheDoc = doc
	s.lintCacheExempt = ex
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
	seenIDs := make(map[string]bool, len(doc.Rules))
	normalized := make([]contract.LintRule, 0, len(doc.Rules))
	for _, r := range doc.Rules {
		r.ID = strings.TrimSpace(r.ID)
		if r.ID == "" || seenIDs[r.ID] {
			return contract.LintRulesDocument{}, diag.NewFault(contract.ErrValidation, "invalid or duplicate lint rule id", map[string]any{"id": r.ID})
		}
		seenIDs[r.ID] = true
		r.Severity = cmp.Or(r.Severity, contract.SeverityWarning)
		switch r.Kind {
		case "mutuallyExclusive":
			r.Tags = normalizeRuleTags(r.Tags)
			if len(r.Tags) < 2 {
				return contract.LintRulesDocument{}, diag.NewFault(contract.ErrValidation, "mutuallyExclusive rule requires >= 2 tags", map[string]any{"id": r.ID})
			}
		case "contradiction":
			r.Left = normalizeRuleTags(r.Left)
			r.Right = normalizeRuleTags(r.Right)
			if len(r.Left) == 0 || len(r.Right) == 0 {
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
			Event:       contract.EventResourceChanged{Resource: resRef, Action: "updated"},
			Domains:     []string{"dictionary", string(contract.AreaStudio)},
			Resource:    &resRef,
			Sensitivity: contract.SensMetadata,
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
	depth := 0
	escaped := false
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
			tokens = append(tokens, contract.TagToken{
				ID:      fmt.Sprintf("%s_%d", idPrefix, i+1),
				Raw:     trimmed,
				Enabled: true,
			})
		}
	}
	return tokens
}

// LintPrompt evaluates syntax, duplicate, cross-polarity, conflict/contradiction rules, and unknown tags with spell suggestions.
func (s *Service) LintPrompt(ctx context.Context, positive, negative []contract.TagToken) ([]contract.LintDiagnostic, error) {
	return s.lintPromptWithPolicy(ctx, positive, negative, false)
}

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
			diags = append(diags, contract.LintDiagnostic{
				ID:       nextID("diag_syntax"),
				Kind:     "syntax",
				Severity: contract.SeverityError,
				Code:     synCode,
				Tags:     []string{raw},
				TokenIDs: []string{tokID},
			})
			continue
		}
		if norm := canonicalTagKey(raw); norm != "" && !strings.EqualFold(norm, "break") && !strings.EqualFold(norm, "and") {
			active = append(active, activeLintTok{id: tokID, raw: raw, norm: norm})
			byNorm[norm] = append(byNorm[norm], tokID)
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
				diags = append(diags, contract.LintDiagnostic{
					ID:       nextID("diag_dup"),
					Kind:     "duplicate",
					Severity: contract.SeverityWarning,
					Code:     code,
					Tags:     []string{item.norm},
					TokenIDs: slices.Clone(ids),
				})
			}
		}
	}
	emitDups("DUPLICATE_POSITIVE_TAG", posActive, posByNorm)
	emitDups("DUPLICATE_NEGATIVE_TAG", negActive, negByNorm)
	seenCross := make(map[string]bool)
	for _, item := range posActive {
		if negIDs, ok := negByNorm[item.norm]; ok && !seenCross[item.norm] {
			seenCross[item.norm] = true
			diags = append(diags, contract.LintDiagnostic{
				ID:       nextID("diag_cross"),
				Kind:     "crossPolarity",
				Severity: contract.SeverityWarning,
				Code:     "CROSS_POLARITY_TAG",
				Tags:     []string{item.norm},
				TokenIDs: append(slices.Clone(posByNorm[item.norm]), negIDs...),
			})
		}
	}
	return diags
}

func collectConflictRuleDiags(rules []contract.LintRule, posByNorm map[string][]string, nextID func(string) string) []contract.LintDiagnostic {
	var diags []contract.LintDiagnostic
	matchPosSet := func(candidates []string) ([]string, []string) {
		var tags []string
		var ids []string
		for _, rt := range candidates {
			if norm := canonicalTagKey(rt); len(posByNorm[norm]) > 0 && !slices.Contains(tags, norm) {
				tags = append(tags, norm)
				ids = append(ids, posByNorm[norm]...)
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
				diags = append(diags, contract.LintDiagnostic{
					ID:       nextID("diag_rule"),
					Kind:     "conflict",
					Severity: rule.Severity,
					Code:     "MUTUALLY_EXCLUSIVE",
					RuleID:   rule.ID,
					Tags:     tags,
					TokenIDs: ids,
				})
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
				diags = append(diags, contract.LintDiagnostic{
					ID:       nextID("diag_rule"),
					Kind:     "conflict",
					Severity: rule.Severity,
					Code:     "CONTRADICTION",
					RuleID:   rule.ID,
					Tags:     tags,
					TokenIDs: append(leftIDs, rightIDs...),
				})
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
			isExempt := slices.ContainsFunc(exempt, func(re *regexp.Regexp) bool {
				return re.MatchString(item.raw) || re.MatchString(item.norm)
			})
			if inCustom || inDict || len(s.idx.byAlias[item.norm]) > 0 || isExempt {
				continue
			}
			diags = append(diags, contract.LintDiagnostic{
				ID:          nextID("diag_unknown"),
				Kind:        "unknownTag",
				Severity:    contract.SeverityInfo,
				Code:        "UNKNOWN_TAG",
				Tags:        []string{item.norm},
				TokenIDs:    []string{item.id},
				Suggestions: s.suggestForSingle(item.norm, defaultSuggestLim, hideNSFW),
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
	nextID := func(prefix string) string {
		seq++
		return fmt.Sprintf("%s_%d", prefix, seq)
	}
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
			tagPart := strings.TrimSpace(body[:colon])
			weightPart := strings.TrimSpace(body[colon+1:])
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
