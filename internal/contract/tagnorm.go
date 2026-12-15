package contract

import (
	"strconv"
	"strings"
	"unicode"
)

// ParsePromptTokens splits a raw Danbooru/SDXL prompt into top-level tokens across ASCII/fullwidth commas,
// semicolons, and newlines while respecting backslash escapes (\(, \), \,), quotes, and nested ()[]{}<> groups.
func ParsePromptTokens(raw string) []string {
	var out []string
	var cur strings.Builder
	depth := 0
	var quote rune
	escaped := false

	flush := func() {
		tok := strings.TrimSpace(cur.String())
		cur.Reset()
		if tok != "" {
			out = append(out, tok)
		}
	}

	for _, r := range raw {
		if escaped {
			cur.WriteRune(r)
			escaped = false
			continue
		}
		if r == '\\' {
			cur.WriteRune(r)
			escaped = true
			continue
		}
		if quote != 0 {
			cur.WriteRune(r)
			if r == quote {
				quote = 0
			}
			continue
		}
		if r == '"' || r == '\'' {
			quote = r
			cur.WriteRune(r)
			continue
		}
		switch r {
		case '(', '[', '{', '<':
			depth++
			cur.WriteRune(r)
		case ')', ']', '}', '>':
			if depth > 0 {
				depth--
			}
			cur.WriteRune(r)
		case ',', '，', ';', '\n', '\r':
			if depth == 0 {
				flush()
			} else {
				cur.WriteRune(r)
			}
		default:
			cur.WriteRune(r)
		}
	}
	flush()
	return out
}

// CanonicalTagKey normalizes a tag token into lowercase underscore-separated canonical form:
//   - unescapes Danbooru escaped parens/brackets/commas (\(, \), \[, \], \,)
//   - strips outer prompt attention wrappers ((tag:1.2), ((tag)), [tag], {tag}) and strips trailing :float weights
//     ONLY when enclosed inside attention brackets so bare ratio tags like "16:9", "4:3", "1:1" stay intact
//   - collapses any run of underscores and whitespace into a single '_'.
func isFastCanonicalASCII(s string) bool {
	if len(s) == 0 || s[0] == '_' || s[len(s)-1] == '_' {
		return false
	}
	prevUnd := false
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-' || c == '/' || c == '\'' {
			prevUnd = false
			continue
		}
		if c == '_' && !prevUnd {
			prevUnd = true
			continue
		}
		return false
	}
	return true
}

func CanonicalTagKey(raw string) string {
	if isFastCanonicalASCII(raw) {
		return raw
	}
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	const escLParen = "\x00L\x00"
	const escRParen = "\x00R\x00"
	const escLBrack = "\x00B\x00"
	const escRBrack = "\x00E\x00"
	s = strings.NewReplacer(
		`\(`, escLParen,
		`\)`, escRParen,
		`\[`, escLBrack,
		`\]`, escRBrack,
		`\{`, "{",
		`\}`, "}",
		`\,`, ",",
	).Replace(s)

	hadWrapper := false
	for len(s) >= 2 {
		first, last := s[0], s[len(s)-1]
		match := (first == '(' && last == ')') ||
			(first == '[' && last == ']') ||
			(first == '{' && last == '}')
		if !match || !outerPairWrapsEntireString(s, first, last) {
			break
		}
		hadWrapper = true
		s = strings.TrimSpace(s[1 : len(s)-1])
	}

	if hadWrapper {
		if idx := strings.LastIndexByte(s, ':'); idx > 0 {
			weightStr := strings.TrimSpace(s[idx+1:])
			if weightStr != "" {
				if _, err := strconv.ParseFloat(weightStr, 64); err == nil {
					s = strings.TrimSpace(s[:idx])
				}
			}
		}
	}

	s = strings.NewReplacer(
		escLParen, "(",
		escRParen, ")",
		escLBrack, "[",
		escRBrack, "]",
	).Replace(s)

	s = strings.ToLower(strings.TrimSpace(s))
	if s == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(len(s))
	needSep := false
	wroteAny := false
	for _, r := range s {
		if r == '_' || unicode.IsSpace(r) {
			if wroteAny {
				needSep = true
			}
			continue
		}
		if needSep {
			b.WriteByte('_')
			needSep = false
		}
		b.WriteRune(r)
		wroteAny = true
	}
	return b.String()
}

// CanonicalKeywordSpace returns the lowercase space-separated canonical tag/keyword form.
func CanonicalKeywordSpace(raw string) string {
	key := CanonicalTagKey(raw)
	if key == "" {
		return ""
	}
	return strings.ReplaceAll(key, "_", " ")
}

// MatchKeywordPrefix matches canonSpace against prefixSpace respecting word boundaries when prefixSpace
// originally ended with a boundary delimiter or represents a standalone word token.
// Wait: if rawPrefix ended with '_' or ' ', wordBoundaryOnly is true; even when false, require either exact match,
// word boundary (' '), or explicit trailing '*' wildcard so "cum " never matches "cumulus".
func MatchKeywordPrefix(canonSpace string, prefixSpace string, wordBoundary bool) bool {
	if canonSpace == "" || prefixSpace == "" {
		return false
	}
	if wordBoundary {
		return canonSpace == prefixSpace || strings.HasPrefix(canonSpace, prefixSpace+" ")
	}
	return strings.HasPrefix(canonSpace, prefixSpace)
}

func outerPairWrapsEntireString(s string, openB, closeB byte) bool {
	depth := 0
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case openB:
			depth++
		case closeB:
			depth--
			if depth == 0 && i < len(s)-1 {
				return false
			}
		}
	}
	return depth == 0
}
