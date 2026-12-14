package store

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"strings"
	"unicode"
)

type masterObject struct {
	objType string
	name    string
	normSQL string
}

func computeFingerprint(ctx context.Context, q Querier) (string, error) {
	const query = `SELECT type, name, sql FROM sqlite_master WHERE type IN ('table','index') AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL`
	rows, err := q.QueryContext(ctx, query)
	if err != nil {
		return "", err
	}
	defer func() {
		_ = rows.Close()
	}()

	var objs []masterObject
	for rows.Next() {
		var objType, name, rawSQL string
		if scanErr := rows.Scan(&objType, &name, &rawSQL); scanErr != nil {
			return "", scanErr
		}
		objs = append(objs, masterObject{
			objType: strings.ToLower(strings.TrimSpace(objType)),
			name:    strings.ToLower(strings.TrimSpace(name)),
			normSQL: normalizeSQL(rawSQL),
		})
	}
	if err := rows.Err(); err != nil {
		return "", err
	}

	slices.SortFunc(objs, func(a, b masterObject) int {
		if c := strings.Compare(a.objType, b.objType); c != 0 {
			return c
		}
		return strings.Compare(a.name, b.name)
	})

	parts := make([]string, len(objs))
	for i, obj := range objs {
		parts[i] = obj.normSQL
	}
	joined := strings.Join(parts, "\n;\n")
	sum := sha256.Sum256([]byte(joined))
	return hex.EncodeToString(sum[:]), nil
}

// normalizeSQL strips SQL comments, collapses whitespace runs outside single-quoted literals
// to single spaces, normalizes spacing around SQL delimiters, and lowercases unquoted SQL text.
func normalizeSQL(raw string) string {
	var b strings.Builder
	b.Grow(len(raw))

	n := len(raw)
	pendingSpace := false
	wroteAny := false
	lastWasPunct := false

	emitPunct := func(ch byte) {
		pendingSpace = false
		b.WriteByte(ch)
		wroteAny = true
		lastWasPunct = true
	}

	for i := 0; i < n; {
		// Line comment: -- ... \n
		if i+1 < n && raw[i] == '-' && raw[i+1] == '-' {
			i += 2
			for i < n && raw[i] != '\n' {
				i++
			}
			if wroteAny && !lastWasPunct {
				pendingSpace = true
			}
			continue
		}
		// Block comment: /* ... */
		if i+1 < n && raw[i] == '/' && raw[i+1] == '*' {
			i += 2
			for i+1 < n && (raw[i] != '*' || raw[i+1] != '/') {
				i++
			}
			if i+1 < n {
				i += 2
			} else {
				i = n
			}
			if wroteAny && !lastWasPunct {
				pendingSpace = true
			}
			continue
		}
		// Single-quoted string literal: '...' with '' escape
		if raw[i] == '\'' {
			if pendingSpace && wroteAny {
				b.WriteByte(' ')
				pendingSpace = false
			}
			b.WriteByte('\'')
			i++
			for i < n {
				ch := raw[i]
				b.WriteByte(ch)
				i++
				if ch == '\'' {
					if i < n && raw[i] == '\'' {
						b.WriteByte('\'')
						i++
						continue
					}
					break
				}
			}
			wroteAny = true
			lastWasPunct = false
			continue
		}
		// Quoted identifiers: "...", `...`, [...] -> unwrap and lowercase identifier
		if raw[i] == '"' || raw[i] == '`' || raw[i] == '[' {
			endQuote := raw[i]
			if endQuote == '[' {
				endQuote = ']'
			}
			if pendingSpace && wroteAny {
				b.WriteByte(' ')
				pendingSpace = false
			}
			i++
			for i < n && raw[i] != endQuote {
				ch := raw[i]
				if ch >= 'A' && ch <= 'Z' {
					ch += 'a' - 'A'
				}
				b.WriteByte(ch)
				i++
			}
			if i < n {
				i++
			}
			wroteAny = true
			lastWasPunct = false
			continue
		}

		ch := raw[i]
		if unicode.IsSpace(rune(ch)) {
			if wroteAny && !lastWasPunct {
				pendingSpace = true
			}
			i++
			continue
		}

		if ch == '(' || ch == ')' || ch == ',' {
			emitPunct(ch)
			i++
			continue
		}

		if pendingSpace && wroteAny {
			b.WriteByte(' ')
			pendingSpace = false
		}
		if ch >= 'A' && ch <= 'Z' {
			ch += 'a' - 'A'
		}
		b.WriteByte(ch)
		wroteAny = true
		lastWasPunct = false
		i++
	}

	out := strings.TrimSpace(b.String())
	out = strings.TrimRight(out, "; ")
	return out
}
