package store

import (
	"context"
	"database/sql"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	// Register pure-Go SQLite database/sql driver.
	_ "modernc.org/sqlite"

	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
)

const defaultBusyTimeoutMs = 5000

// Limits configures SQLite connection pool sizing and lock wait timeout.
type Limits struct {
	ReadPoolSize int
	BusyTimeout  time.Duration
}

// ErrSchemaMismatch reports a discrepancy between the expected compiled schema fingerprint and the on-disk DB.
type ErrSchemaMismatch struct {
	Expected string
	Found    string
}

func (e *ErrSchemaMismatch) Error() string {
	return fmt.Sprintf("database schema mismatch: expected %s, found %s", e.Expected, e.Found)
}

// Querier restricts read callbacks strictly to query execution without write methods.
type Querier interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

// DB exposes concurrent read-only access to the SQLite database.
type DB struct {
	reader      *sql.DB
	fingerprint string
}

// WritePool owns the single-connection immediate-transaction writer handle.
type WritePool struct {
	writer *sql.DB
}

// Open initializes or verifies the SQLite database at dbPath and returns isolated read and write handles.
func Open(dbPath string, schema Schema, limits Limits) (*DB, *WritePool, error) {
	if strings.TrimSpace(dbPath) == "" {
		return nil, nil, diag.NewFault(contract.ErrDataDirUnusable, "database path is empty", nil)
	}
	if !schema.valid || (len(schema.Fragments()) == 0 && schema.ExpectedFingerprint() == "") {
		return nil, nil, diag.NewFault(contract.ErrValidation, "schema was not constructed via store.NewSchema", nil)
	}

	parentDir := filepath.Dir(dbPath)
	if err := os.MkdirAll(parentDir, 0o700); err != nil {
		return nil, nil, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot create database parent directory", map[string]any{
			"dir": parentDir,
		})
	}
	if st, statErr := os.Stat(dbPath); statErr == nil && st.IsDir() {
		return nil, nil, diag.NewFault(contract.ErrDataDirUnusable, "database path refers to a directory", map[string]any{
			"dbPath": dbPath,
		})
	}

	busyMs := int64(defaultBusyTimeoutMs)
	if limits.BusyTimeout > 0 {
		busyMs = max(1, limits.BusyTimeout.Milliseconds())
	} else if limits.BusyTimeout < 0 {
		busyMs = 0
	}

	writerDSN := buildSQLiteDSN(dbPath, url.Values{
		"_txlock":       {"immediate"},
		"_journal_mode": {"WAL"},
		"_synchronous":  {"NORMAL"},
		"_foreign_keys": {"ON"},
		"_busy_timeout": {strconv.FormatInt(busyMs, 10)},
	})

	writer, err := sql.Open("sqlite", writerDSN)
	if err != nil {
		return nil, nil, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot open sqlite writer connection", map[string]any{
			"dbPath": dbPath,
		})
	}
	writer.SetMaxOpenConns(1)
	writer.SetMaxIdleConns(1)

	ctx := context.Background()
	if err := writer.PingContext(ctx); err != nil {
		_ = writer.Close()
		return nil, nil, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot initialize sqlite writer connection", map[string]any{
			"dbPath": dbPath,
		})
	}

	wp := &WritePool{writer: writer}

	var tableCount int
	if err := writer.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).Scan(&tableCount); err != nil {
		_ = writer.Close()
		return nil, nil, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot query sqlite_master table count", map[string]any{
			"dbPath": dbPath,
		})
	}

	if tableCount == 0 && len(schema.fragments) > 0 {
		if err := wp.WithImmediateTx(ctx, func(tx *sql.Tx) error {
			for _, frag := range schema.fragments {
				if strings.TrimSpace(frag.DDL) == "" {
					continue
				}
				if _, execErr := tx.ExecContext(ctx, frag.DDL); execErr != nil {
					return execErr
				}
			}
			return nil
		}); err != nil {
			_ = writer.Close()
			return nil, nil, diag.Wrap(err, contract.ErrDataDirUnusable, "failed to apply initial schema DDL", map[string]any{
				"dbPath": dbPath,
			})
		}
	}

	found, err := computeFingerprint(ctx, writer)
	if err != nil {
		_ = writer.Close()
		return nil, nil, diag.Wrap(err, contract.ErrDataDirUnusable, "failed to compute disk schema fingerprint", map[string]any{
			"dbPath": dbPath,
		})
	}
	expected := schema.ExpectedFingerprint()
	if found != expected {
		_ = writer.Close()
		mismatch := &ErrSchemaMismatch{
			Expected: expected,
			Found:    found,
		}
		return nil, nil, diag.Wrap(mismatch, contract.ErrDataSchemaMismatch, "database schema fingerprint mismatch", map[string]any{
			"expected": expected,
			"found":    found,
		})
	}

	readConns := max(1, limits.ReadPoolSize)
	readerDSN := buildSQLiteDSN(dbPath, url.Values{
		"_query_only":   {"ON"},
		"_foreign_keys": {"ON"},
		"_busy_timeout": {strconv.FormatInt(busyMs, 10)},
	})

	reader, err := sql.Open("sqlite", readerDSN)
	if err != nil {
		_ = writer.Close()
		return nil, nil, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot open sqlite reader pool", map[string]any{
			"dbPath": dbPath,
		})
	}
	reader.SetMaxOpenConns(readConns)
	reader.SetMaxIdleConns(readConns)

	if err := reader.PingContext(ctx); err != nil {
		_ = reader.Close()
		_ = writer.Close()
		return nil, nil, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot ping sqlite reader pool", map[string]any{
			"dbPath": dbPath,
		})
	}

	return &DB{
		reader:      reader,
		fingerprint: found,
	}, wp, nil
}

func buildSQLiteDSN(dbPath string, params url.Values) string {
	return dbPath + "?" + params.Encode()
}

// Read executes fn against the concurrent read-only SQLite pool.
func (db *DB) Read(ctx context.Context, fn func(ctx context.Context, q Querier) error) error {
	return fn(ctx, db.reader)
}

// Fingerprint returns the verified SHA-256 hex schema fingerprint of the open database.
func (db *DB) Fingerprint() string {
	return db.fingerprint
}

// Close closes the read-only connection pool.
func (db *DB) Close() error {
	if db == nil || db.reader == nil {
		return nil
	}
	return db.reader.Close()
}

// WithImmediateTx runs fn inside an exclusive BEGIN IMMEDIATE transaction, rolling back on error or panic.
func (w *WritePool) WithImmediateTx(ctx context.Context, fn func(tx *sql.Tx) error) (err error) {
	tx, beginErr := w.writer.BeginTx(ctx, nil)
	if beginErr != nil {
		return beginErr
	}
	defer func() {
		if p := recover(); p != nil {
			_ = tx.Rollback()
			panic(p)
		}
		if err != nil {
			_ = tx.Rollback()
		}
	}()
	if err = fn(tx); err != nil {
		return err
	}
	err = tx.Commit()
	return err
}

// Close closes the single-writer SQLite connection.
func (w *WritePool) Close() error {
	if w == nil || w.writer == nil {
		return nil
	}
	return w.writer.Close()
}
