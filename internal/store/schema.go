package store

import (
	"cmp"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"context"
	"database/sql"
	"fmt"
	"maps"
	"strings"
	"unicode"
)

type DataClass uint8

const (
	ClassUser    DataClass = 1
	ClassWorking DataClass = 2
	ClassDerived DataClass = 3
)

type Fragment struct {
	Owner, DDL string
	Tables     map[string]DataClass
}

type Schema struct {
	fragments   []Fragment
	fingerprint string
	valid       bool
}

func NewSchema(fragments ...Fragment) (Schema, error) {
	globalTables := make(map[string]string)
	cloned := make([]Fragment, 0, len(fragments))
	for idx, frag := range fragments {
		owner := cmp.Or(strings.TrimSpace(frag.Owner), fmt.Sprintf("fragment[%d]", idx))
		registeredLower := make(map[string]string, len(frag.Tables))
		tablesCopy := make(map[string]DataClass, len(frag.Tables))
		for tbl, cls := range frag.Tables {
			trimmed := strings.TrimSpace(tbl)
			if trimmed == "" {
				return Schema{}, diag.NewFault(contract.ErrValidation, "empty table name in schema fragment", map[string]any{"owner": owner})
			}
			if cls != ClassUser && cls != ClassWorking && cls != ClassDerived {
				return Schema{}, diag.NewFault(contract.ErrValidation, "invalid DataClass for table", map[string]any{"owner": owner, "table": trimmed})
			}
			low := strings.ToLower(trimmed)
			if prev, dup := globalTables[low]; dup {
				return Schema{}, diag.NewFault(contract.ErrValidation, "duplicate table registered across schema fragments", map[string]any{"table": trimmed, "owner": owner, "previousOwner": prev})
			}
			globalTables[low], registeredLower[low], tablesCopy[trimmed] = owner, trimmed, cls
		}
		ddlTables, err := validateAndExtractDDLTables(owner, frag.DDL)
		if err != nil {
			return Schema{}, err
		}
		seenInDDL := make(map[string]bool, len(ddlTables))
		for _, ddlTbl := range ddlTables {
			low := strings.ToLower(ddlTbl)
			if seenInDDL[low] {
				return Schema{}, diag.NewFault(contract.ErrValidation, "duplicate CREATE TABLE within fragment DDL", map[string]any{"owner": owner, "table": ddlTbl})
			}
			seenInDDL[low] = true
			if _, ok := registeredLower[low]; !ok {
				return Schema{}, diag.NewFault(contract.ErrValidation, "CREATE TABLE in DDL is not registered in Fragment.Tables", map[string]any{"owner": owner, "table": ddlTbl})
			}
		}
		for low, orig := range registeredLower {
			if !seenInDDL[low] {
				return Schema{}, diag.NewFault(contract.ErrValidation, "table registered in Fragment.Tables is missing CREATE TABLE in DDL", map[string]any{"owner": owner, "table": orig})
			}
		}
		cloned = append(cloned, Fragment{Owner: owner, DDL: frag.DDL, Tables: tablesCopy})
	}
	ctx := context.Background()
	memDB, err := sql.Open("sqlite", ":memory:?_foreign_keys=ON")
	if err != nil {
		return Schema{}, diag.Wrap(err, contract.ErrInternal, "failed to open ephemeral sqlite connection", nil)
	}
	memDB.SetMaxOpenConns(1)
	memDB.SetMaxIdleConns(1)
	defer func() { _ = memDB.Close() }()
	for _, frag := range cloned {
		if strings.TrimSpace(frag.DDL) != "" {
			if _, err := memDB.ExecContext(ctx, frag.DDL); err != nil {
				return Schema{}, diag.Wrap(err, contract.ErrValidation, "invalid SQL DDL in schema fragment", map[string]any{"owner": frag.Owner})
			}
		}
	}
	if err := inspectCreatedTablesAndColumns(ctx, memDB, globalTables); err != nil {
		return Schema{}, err
	}
	fp, err := computeFingerprint(ctx, memDB)
	if err != nil {
		return Schema{}, diag.Wrap(err, contract.ErrInternal, "failed to compute schema fingerprint", nil)
	}
	return Schema{fragments: cloned, fingerprint: fp, valid: true}, nil
}

func (s Schema) ExpectedFingerprint() string { return s.fingerprint }

func (s Schema) Fragments() []Fragment {
	out := make([]Fragment, len(s.fragments))
	for i, f := range s.fragments {
		out[i] = Fragment{Owner: f.Owner, DDL: f.DDL, Tables: maps.Clone(f.Tables)}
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
		if err := rows.Scan(&name); err != nil {
			_ = rows.Close()
			return diag.Wrap(err, contract.ErrInternal, "failed to scan table name", nil)
		}
		actualTables = append(actualTables, name)
	}
	if err := cmp.Or(rows.Err(), rows.Close()); err != nil {
		_ = rows.Close()
		return diag.Wrap(err, contract.ErrInternal, "error iterating ephemeral tables", nil)
	}
	if len(actualTables) != len(expectedTables) {
		return diag.NewFault(contract.ErrValidation, "ephemeral table count does not match registered fragment tables", nil)
	}
	for _, tbl := range actualTables {
		owner, ok := expectedTables[strings.ToLower(tbl)]
		if !ok {
			return diag.NewFault(contract.ErrValidation, "unregistered table created by DDL", map[string]any{"table": tbl})
		}
		colRows, err := db.QueryContext(ctx, fmt.Sprintf(`PRAGMA table_info("%s")`, strings.ReplaceAll(tbl, `"`, `""`)))
		if err != nil {
			return diag.Wrap(err, contract.ErrInternal, "failed to inspect table columns", map[string]any{"table": tbl})
		}
		for colRows.Next() {
			var cid, notNull, pk int
			var colName, colType string
			var dflt sql.NullString
			if err := colRows.Scan(&cid, &colName, &colType, &notNull, &dflt, &pk); err != nil {
				_ = colRows.Close()
				return diag.Wrap(err, contract.ErrInternal, "failed to scan column info", nil)
			}
			if isForbiddenColumnName(colName) {
				_ = colRows.Close()
				return diag.NewFault(contract.ErrValidation, "forbidden version or legacy column in table DDL", map[string]any{"owner": owner, "table": tbl, "column": colName})
			}
		}
		if err := cmp.Or(colRows.Err(), colRows.Close()); err != nil {
			_ = colRows.Close()
			return diag.Wrap(err, contract.ErrInternal, "error reading column info", nil)
		}
	}
	return nil
}

func isForbiddenColumnName(name string) bool {
	switch low := strings.ToLower(strings.TrimSpace(name)); low {
	case "version", "schemaversion", "schema_version", "apiversion", "api_version", "legacy", "compat", "shim":
		return true
	default:
		return strings.HasSuffix(low, "_version") || strings.HasSuffix(low, "version")
	}
}

func validateAndExtractDDLTables(owner, ddl string) ([]string, error) {
	tokens := tokenizeSQL(ddl)
	var tables []string
	for i := range len(tokens) {
		up := strings.ToUpper(tokens[i])
		if up == "IF" && i+2 < len(tokens) && strings.EqualFold(tokens[i+1], "NOT") && strings.EqualFold(tokens[i+2], "EXISTS") {
			return nil, diag.NewFault(contract.ErrValidation, "IF NOT EXISTS is forbidden in schema DDL", map[string]any{"owner": owner})
		}
		if up == "ALTER" && i+1 < len(tokens) && strings.EqualFold(tokens[i+1], "TABLE") {
			return nil, diag.NewFault(contract.ErrValidation, "ALTER TABLE is forbidden in schema DDL", map[string]any{"owner": owner})
		}
		if up == "CREATE" {
			j := i + 1
			if j < len(tokens) && (strings.EqualFold(tokens[j], "TEMP") || strings.EqualFold(tokens[j], "TEMPORARY")) {
				j++
			}
			if j < len(tokens) && strings.EqualFold(tokens[j], "TABLE") {
				j++
				if j+2 < len(tokens) && strings.EqualFold(tokens[j], "IF") && strings.EqualFold(tokens[j+1], "NOT") && strings.EqualFold(tokens[j+2], "EXISTS") {
					return nil, diag.NewFault(contract.ErrValidation, "IF NOT EXISTS is forbidden in schema DDL", map[string]any{"owner": owner})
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

func isSQLCommentStart(raw string, i int) bool {
	return i+1 < len(raw) && ((raw[i] == '-' && raw[i+1] == '-') || (raw[i] == '/' && raw[i+1] == '*'))
}

func tokenizeSQL(raw string) []string {
	var tokens []string
	for i, n := 0, len(raw); i < n; {
		if next, ok := skipSQLComment(raw, i); ok {
			i = next
		} else if raw[i] == '\'' {
			i = scanSingleQuoted(raw, i)
		} else if raw[i] == '"' || raw[i] == '`' || raw[i] == '[' {
			ident, next := scanIdentQuoted(raw, i)
			if ident != "" {
				tokens = append(tokens, ident)
			}
			i = next
		} else if ch := rune(raw[i]); unicode.IsSpace(ch) {
			i++
		} else if strings.ContainsRune("(),;.", ch) {
			tokens = append(tokens, string(raw[i]))
			i++
		} else {
			start := i
			for i < n && !unicode.IsSpace(rune(raw[i])) && !strings.ContainsRune("(),;.'\"`[", rune(raw[i])) && !isSQLCommentStart(raw, i) {
				i++
			}
			tokens = append(tokens, raw[start:i])
		}
	}
	return tokens
}
