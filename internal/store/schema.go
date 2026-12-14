package store

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"unicode"

	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
)

// DataClass categorizes each relational table by retention and ownership lifecycle.
type DataClass uint8

const (
	ClassUser    DataClass = 1
	ClassWorking DataClass = 2
	ClassDerived DataClass = 3
)

// Fragment binds a domain or kernel owner's SQL DDL to its declared table data classes.
type Fragment struct {
	Owner  string
	DDL    string
	Tables map[string]DataClass
}

// Schema holds a validated set of DDL fragments and their precomputed deterministic fingerprint.
type Schema struct {
	fragments   []Fragment
	fingerprint string
	valid       bool
}

// NewSchema validates all DDL fragments, forbids legacy/migration constructs, and computes ExpectedFingerprint.
func NewSchema(fragments ...Fragment) (Schema, error) {
	globalTables := make(map[string]string) // lower(table) -> owner
	cloned := make([]Fragment, 0, len(fragments))

	for idx, frag := range fragments {
		owner := strings.TrimSpace(frag.Owner)
		if owner == "" {
			owner = fmt.Sprintf("fragment[%d]", idx)
		}

		registeredLower := make(map[string]string, len(frag.Tables))
		tablesCopy := make(map[string]DataClass, len(frag.Tables))
		for tbl, cls := range frag.Tables {
			trimmed := strings.TrimSpace(tbl)
			if trimmed == "" {
				return Schema{}, diag.NewFault(contract.ErrValidation, "empty table name in schema fragment", map[string]any{
					"owner": owner,
				})
			}
			if cls != ClassUser && cls != ClassWorking && cls != ClassDerived {
				return Schema{}, diag.NewFault(contract.ErrValidation, "invalid DataClass for table", map[string]any{
					"owner": owner,
					"table": trimmed,
				})
			}
			low := strings.ToLower(trimmed)
			if prevOwner, dup := globalTables[low]; dup {
				return Schema{}, diag.NewFault(contract.ErrValidation, "duplicate table registered across schema fragments", map[string]any{
					"table":         trimmed,
					"owner":         owner,
					"previousOwner": prevOwner,
				})
			}
			globalTables[low] = owner
			registeredLower[low] = trimmed
			tablesCopy[trimmed] = cls
		}

		ddlTables, err := validateAndExtractDDLTables(owner, frag.DDL)
		if err != nil {
			return Schema{}, err
		}

		seenInDDL := make(map[string]bool, len(ddlTables))
		for _, ddlTbl := range ddlTables {
			low := strings.ToLower(ddlTbl)
			if seenInDDL[low] {
				return Schema{}, diag.NewFault(contract.ErrValidation, "duplicate CREATE TABLE within fragment DDL", map[string]any{
					"owner": owner,
					"table": ddlTbl,
				})
			}
			seenInDDL[low] = true
			if _, ok := registeredLower[low]; !ok {
				return Schema{}, diag.NewFault(contract.ErrValidation, "CREATE TABLE in DDL is not registered in Fragment.Tables", map[string]any{
					"owner": owner,
					"table": ddlTbl,
				})
			}
		}
		for low, orig := range registeredLower {
			if !seenInDDL[low] {
				return Schema{}, diag.NewFault(contract.ErrValidation, "table registered in Fragment.Tables is missing CREATE TABLE in DDL", map[string]any{
					"owner": owner,
					"table": orig,
				})
			}
		}

		cloned = append(cloned, Fragment{
			Owner:  owner,
			DDL:    frag.DDL,
			Tables: tablesCopy,
		})
	}

	ctx := context.Background()
	memDB, err := sql.Open("sqlite", ":memory:?_foreign_keys=ON")
	if err != nil {
		return Schema{}, diag.Wrap(err, contract.ErrInternal, "failed to open ephemeral sqlite connection", nil)
	}
	memDB.SetMaxOpenConns(1)
	memDB.SetMaxIdleConns(1)
	defer func() {
		_ = memDB.Close()
	}()

	for _, frag := range cloned {
		if strings.TrimSpace(frag.DDL) == "" {
			continue
		}
		if _, execErr := memDB.ExecContext(ctx, frag.DDL); execErr != nil {
			return Schema{}, diag.Wrap(execErr, contract.ErrValidation, "invalid SQL DDL in schema fragment", map[string]any{
				"owner": frag.Owner,
			})
		}
	}

	if err := inspectCreatedTablesAndColumns(ctx, memDB, globalTables); err != nil {
		return Schema{}, err
	}

	fp, err := computeFingerprint(ctx, memDB)
	if err != nil {
		return Schema{}, diag.Wrap(err, contract.ErrInternal, "failed to compute schema fingerprint", nil)
	}

	return Schema{
		fragments:   cloned,
		fingerprint: fp,
		valid:       true,
	}, nil
}

// ExpectedFingerprint returns the deterministic SHA-256 hex digest of the normalized schema.
func (s Schema) ExpectedFingerprint() string {
	return s.fingerprint
}

// Fragments returns a defensive copy of the schema's DDL fragments.
func (s Schema) Fragments() []Fragment {
	out := make([]Fragment, len(s.fragments))
	for i, f := range s.fragments {
		tables := make(map[string]DataClass, len(f.Tables))
		for k, v := range f.Tables {
			tables[k] = v
		}
		out[i] = Fragment{
			Owner:  f.Owner,
			DDL:    f.DDL,
			Tables: tables,
		}
	}
	return out
}

func inspectCreatedTablesAndColumns(ctx context.Context, db *sql.DB, expectedTables map[string]string) error {
	rows, err := db.QueryContext(ctx, `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
	if err != nil {
		return diag.Wrap(err, contract.ErrInternal, "failed to inspect ephemeral tables", nil)
	}
	var actualTables []string
	for rows.Next() {
		var name string
		if scanErr := rows.Scan(&name); scanErr != nil {
			_ = rows.Close()
			return diag.Wrap(scanErr, contract.ErrInternal, "failed to scan table name", nil)
		}
		actualTables = append(actualTables, name)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return diag.Wrap(err, contract.ErrInternal, "error iterating ephemeral tables", nil)
	}
	_ = rows.Close()

	if len(actualTables) != len(expectedTables) {
		return diag.NewFault(contract.ErrValidation, "ephemeral table count does not match registered fragment tables", nil)
	}

	for _, tbl := range actualTables {
		owner, ok := expectedTables[strings.ToLower(tbl)]
		if !ok {
			return diag.NewFault(contract.ErrValidation, "unregistered table created by DDL", map[string]any{
				"table": tbl,
			})
		}
		escaped := strings.ReplaceAll(tbl, `"`, `""`)
		colRows, colErr := db.QueryContext(ctx, fmt.Sprintf(`PRAGMA table_info("%s")`, escaped))
		if colErr != nil {
			return diag.Wrap(colErr, contract.ErrInternal, "failed to inspect table columns", map[string]any{
				"table": tbl,
			})
		}
		for colRows.Next() {
			var (
				cid       int
				colName   string
				colType   string
				notNull   int
				dfltValue sql.NullString
				pk        int
			)
			if scanErr := colRows.Scan(&cid, &colName, &colType, &notNull, &dfltValue, &pk); scanErr != nil {
				_ = colRows.Close()
				return diag.Wrap(scanErr, contract.ErrInternal, "failed to scan column info", nil)
			}
			if isForbiddenColumnName(colName) {
				_ = colRows.Close()
				return diag.NewFault(contract.ErrValidation, "forbidden version or legacy column in table DDL", map[string]any{
					"owner":  owner,
					"table":  tbl,
					"column": colName,
				})
			}
		}
		if err := colRows.Err(); err != nil {
			_ = colRows.Close()
			return diag.Wrap(err, contract.ErrInternal, "error reading column info", nil)
		}
		_ = colRows.Close()
	}
	return nil
}

func isForbiddenColumnName(name string) bool {
	low := strings.ToLower(strings.TrimSpace(name))
	switch low {
	case "version", "schemaversion", "schema_version", "apiversion", "api_version", "legacy", "compat", "shim":
		return true
	}
	return strings.HasSuffix(low, "_version") || strings.HasSuffix(low, "version")
}

func validateAndExtractDDLTables(owner, ddl string) ([]string, error) {
	tokens := tokenizeSQL(ddl)
	var tables []string

	for i := 0; i < len(tokens); i++ {
		up := strings.ToUpper(tokens[i])

		if up == "IF" && i+2 < len(tokens) &&
			strings.EqualFold(tokens[i+1], "NOT") &&
			strings.EqualFold(tokens[i+2], "EXISTS") {
			return nil, diag.NewFault(contract.ErrValidation, "IF NOT EXISTS is forbidden in schema DDL", map[string]any{
				"owner": owner,
			})
		}

		if up == "ALTER" && i+1 < len(tokens) && strings.EqualFold(tokens[i+1], "TABLE") {
			return nil, diag.NewFault(contract.ErrValidation, "ALTER TABLE is forbidden in schema DDL", map[string]any{
				"owner": owner,
			})
		}

		if up == "CREATE" {
			j := i + 1
			if j < len(tokens) && (strings.EqualFold(tokens[j], "TEMP") || strings.EqualFold(tokens[j], "TEMPORARY")) {
				j++
			}
			if j < len(tokens) && strings.EqualFold(tokens[j], "TABLE") {
				j++
				if j+2 < len(tokens) &&
					strings.EqualFold(tokens[j], "IF") &&
					strings.EqualFold(tokens[j+1], "NOT") &&
					strings.EqualFold(tokens[j+2], "EXISTS") {
					return nil, diag.NewFault(contract.ErrValidation, "IF NOT EXISTS is forbidden in schema DDL", map[string]any{
						"owner": owner,
					})
				}
				if j < len(tokens) {
					tblName := tokens[j]
					if j+2 < len(tokens) && tokens[j+1] == "." {
						tblName = tokens[j+2]
					}
					tables = append(tables, tblName)
				}
			}
		}
	}
	return tables, nil
}

func tokenizeSQL(raw string) []string {
	var tokens []string
	n := len(raw)
	for i := 0; i < n; {
		if i+1 < n && raw[i] == '-' && raw[i+1] == '-' {
			i += 2
			for i < n && raw[i] != '\n' {
				i++
			}
			continue
		}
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
			continue
		}
		if raw[i] == '\'' {
			i++
			for i < n {
				if raw[i] == '\'' {
					i++
					if i < n && raw[i] == '\'' {
						i++
						continue
					}
					break
				}
				i++
			}
			continue
		}
		if raw[i] == '"' || raw[i] == '`' || raw[i] == '[' {
			endQuote := raw[i]
			if endQuote == '[' {
				endQuote = ']'
			}
			i++
			start := i
			for i < n && raw[i] != endQuote {
				i++
			}
			if i > start {
				tokens = append(tokens, raw[start:i])
			}
			if i < n {
				i++
			}
			continue
		}
		ch := rune(raw[i])
		if unicode.IsSpace(ch) {
			i++
			continue
		}
		if ch == '(' || ch == ')' || ch == ',' || ch == ';' || ch == '.' {
			tokens = append(tokens, string(raw[i]))
			i++
			continue
		}
		start := i
		for i < n {
			r := rune(raw[i])
			if unicode.IsSpace(r) || r == '(' || r == ')' || r == ',' || r == ';' || r == '.' ||
				raw[i] == '\'' || raw[i] == '"' || raw[i] == '`' || raw[i] == '[' {
				break
			}
			if i+1 < n && ((raw[i] == '-' && raw[i+1] == '-') || (raw[i] == '/' && raw[i+1] == '*')) {
				break
			}
			i++
		}
		if i > start {
			tokens = append(tokens, raw[start:i])
		}
	}
	return tokens
}
