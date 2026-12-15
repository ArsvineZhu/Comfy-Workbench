package store

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"strings"
	"unicode"
)

type masterObject struct{ objType, name, normSQL string }

func computeFingerprint(ctx context.Context, q Querier) (string, error) {
	rows, err := q.QueryContext(ctx, `SELECT type, name, sql FROM sqlite_master WHERE type IN ('table','index') AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL`)
	if err != nil {
		return "", err
	}
	defer func() { _ = rows.Close() }()
	var objs []masterObject
	for rows.Next() {
		var objType, name, rawSQL string
		if err := rows.Scan(&objType, &name, &rawSQL); err != nil {
			return "", err
		}
		objs = append(objs, masterObject{objType: strings.ToLower(strings.TrimSpace(objType)), name: strings.ToLower(strings.TrimSpace(name)), normSQL: normalizeSQL(rawSQL)})
	}
	if err := rows.Err(); err != nil {
		return "", err
	}
	slices.SortFunc(objs, func(a, b masterObject) int {
		return cmp.Or(strings.Compare(a.objType, b.objType), strings.Compare(a.name, b.name))
	})
	parts := make([]string, len(objs))
	for i, obj := range objs {
		parts[i] = obj.normSQL
	}
	sum := sha256.Sum256([]byte(strings.Join(parts, "\n;\n")))
	return hex.EncodeToString(sum[:]), nil
}

func skipSQLComment(raw string, i int) (int, bool) {
	n := len(raw)
	if i+1 < n && raw[i] == '-' && raw[i+1] == '-' {
		if nl := strings.IndexByte(raw[i+2:], '\n'); nl >= 0 {
			return i + 2 + nl, true
		}
		return n, true
	}
	if i+1 < n && raw[i] == '/' && raw[i+1] == '*' {
		if end := strings.Index(raw[i+2:], "*/"); end >= 0 {
			return i + 2 + end + 2, true
		}
		return n, true
	}
	return i, false
}

func scanSingleQuoted(raw string, i int) int {
	n := len(raw)
	for i++; i < n; i++ {
		if raw[i] == '\'' {
			if i+1 < n && raw[i+1] == '\'' {
				i++
				continue
			}
			return i + 1
		}
	}
	return n
}

func scanIdentQuoted(raw string, i int) (string, int) {
	endQuote := raw[i]
	if endQuote == '[' {
		endQuote = ']'
	}
	start := i + 1
	n := len(raw)
	j := start
	for j < n && raw[j] != endQuote {
		j++
	}
	next := j
	if next < n {
		next++
	}
	return raw[start:j], next
}

func normalizeSQL(raw string) string {
	var b strings.Builder
	b.Grow(len(raw))
	n := len(raw)
	pendingSpace := false
	wroteAny := false
	lastWasPunct := false
	flushSpace := func() {
		if pendingSpace && wroteAny {
			b.WriteByte(' ')
			pendingSpace = false
		}
	}
	for i := 0; i < n; {
		if next, ok := skipSQLComment(raw, i); ok {
			i = next
			pendingSpace = pendingSpace || (wroteAny && !lastWasPunct)
			continue
		}
		if raw[i] == '\'' {
			flushSpace()
			end := scanSingleQuoted(raw, i)
			b.WriteString(raw[i:end])
			i = end
			wroteAny = true
			lastWasPunct = false
			continue
		}
		if raw[i] == '"' || raw[i] == '`' || raw[i] == '[' {
			flushSpace()
			ident, next := scanIdentQuoted(raw, i)
			b.WriteString(strings.ToLower(ident))
			i = next
			wroteAny = true
			lastWasPunct = false
			continue
		}
		ch := raw[i]
		if unicode.IsSpace(rune(ch)) {
			pendingSpace = pendingSpace || (wroteAny && !lastWasPunct)
			i++
			continue
		}
		if ch == '(' || ch == ')' || ch == ',' {
			pendingSpace = false
			b.WriteByte(ch)
			wroteAny = true
			lastWasPunct = true
			i++
			continue
		}
		flushSpace()
		if ch >= 'A' && ch <= 'Z' {
			ch += 'a' - 'A'
		}
		b.WriteByte(ch)
		wroteAny = true
		lastWasPunct = false
		i++
	}
	return strings.TrimRight(strings.TrimSpace(b.String()), "; ")
}
