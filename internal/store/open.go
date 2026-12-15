package store

import (
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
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
)

const defaultBusyTimeoutMs = 5000

type Limits struct {
	ReadPoolSize int
	BusyTimeout  time.Duration
}

type ErrSchemaMismatch struct{ Expected, Found string }

func (e *ErrSchemaMismatch) Error() string {
	return fmt.Sprintf("database schema mismatch: expected %s, found %s", e.Expected, e.Found)
}

type Querier interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

type DB struct {
	reader      *sql.DB
	fingerprint string
}

type WritePool struct{ writer *sql.DB }

func openSQLitePool(ctx context.Context, dsn, dbPath, label string, conns int) (*sql.DB, error) {
	pool, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot open sqlite "+label, map[string]any{"dbPath": dbPath})
	}
	pool.SetMaxOpenConns(conns)
	pool.SetMaxIdleConns(conns)
	if err := pool.PingContext(ctx); err != nil {
		_ = pool.Close()
		return nil, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot initialize sqlite "+label, map[string]any{"dbPath": dbPath})
	}
	return pool, nil
}

func Open(dbPath string, schema Schema, limits Limits) (*DB, *WritePool, error) {
	if strings.TrimSpace(dbPath) == "" {
		return nil, nil, diag.NewFault(contract.ErrDataDirUnusable, "database path is empty", nil)
	}
	if !schema.valid || (len(schema.Fragments()) == 0 && schema.ExpectedFingerprint() == "") {
		return nil, nil, diag.NewFault(contract.ErrValidation, "schema was not constructed via store.NewSchema", nil)
	}
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o700); err != nil {
		return nil, nil, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot create database parent directory", map[string]any{"dir": filepath.Dir(dbPath)})
	}
	if st, err := os.Stat(dbPath); err == nil && st.IsDir() {
		return nil, nil, diag.NewFault(contract.ErrDataDirUnusable, "database path refers to a directory", map[string]any{"dbPath": dbPath})
	}
	busyMs := int64(defaultBusyTimeoutMs)
	if limits.BusyTimeout > 0 {
		busyMs = max(1, limits.BusyTimeout.Milliseconds())
	} else if limits.BusyTimeout < 0 {
		busyMs = 0
	}
	busyStr := strconv.FormatInt(busyMs, 10)
	ctx := context.Background()
	writer, err := openSQLitePool(ctx, dbPath+"?"+url.Values{"_txlock": {"immediate"}, "_journal_mode": {"WAL"}, "_synchronous": {"NORMAL"}, "_foreign_keys": {"ON"}, "_busy_timeout": {busyStr}}.Encode(), dbPath, "writer connection", 1)
	if err != nil {
		return nil, nil, err
	}
	wp := &WritePool{writer: writer}
	var tableCount, userVer int
	if err := writer.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).Scan(&tableCount); err != nil {
		_ = writer.Close()
		return nil, nil, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot query sqlite_master table count", map[string]any{"dbPath": dbPath})
	}
	if tableCount == 0 && len(schema.fragments) > 0 {
		if err := wp.WithImmediateTx(ctx, func(tx *sql.Tx) error {
			if _, err := tx.ExecContext(ctx, `PRAGMA user_version = 0`); err != nil {
				return err
			}
			for _, frag := range schema.fragments {
				if strings.TrimSpace(frag.DDL) != "" {
					if _, err := tx.ExecContext(ctx, frag.DDL); err != nil {
						return err
					}
				}
			}
			return nil
		}); err != nil {
			_ = writer.Close()
			return nil, nil, diag.Wrap(err, contract.ErrDataDirUnusable, "failed to apply initial schema DDL", map[string]any{"dbPath": dbPath})
		}
	}
	expected := schema.ExpectedFingerprint()
	if err := writer.QueryRowContext(ctx, `PRAGMA user_version`).Scan(&userVer); err == nil && userVer != 0 {
		_ = writer.Close()
		found := fmt.Sprintf("user_version=%d", userVer)
		return nil, nil, diag.Wrap(&ErrSchemaMismatch{Expected: expected, Found: found}, contract.ErrDataSchemaMismatch, "database user_version must be 0", map[string]any{"expected": expected, "found": found})
	}
	found, err := computeFingerprint(ctx, writer)
	if err != nil {
		_ = writer.Close()
		return nil, nil, diag.Wrap(err, contract.ErrDataDirUnusable, "failed to compute disk schema fingerprint", map[string]any{"dbPath": dbPath})
	}
	if found != expected {
		_ = writer.Close()
		return nil, nil, diag.Wrap(&ErrSchemaMismatch{Expected: expected, Found: found}, contract.ErrDataSchemaMismatch, "database schema fingerprint mismatch", map[string]any{"expected": expected, "found": found})
	}
	reader, err := openSQLitePool(ctx, dbPath+"?"+url.Values{"_query_only": {"ON"}, "_foreign_keys": {"ON"}, "_busy_timeout": {busyStr}}.Encode(), dbPath, "reader pool", max(1, limits.ReadPoolSize))
	if err != nil {
		_ = writer.Close()
		return nil, nil, err
	}
	return &DB{reader: reader, fingerprint: found}, wp, nil
}

func (db *DB) Read(ctx context.Context, fn func(ctx context.Context, q Querier) error) error {
	return fn(ctx, db.reader)
}

func (db *DB) Fingerprint() string { return db.fingerprint }

func (db *DB) Close() error {
	if db == nil || db.reader == nil {
		return nil
	}
	return db.reader.Close()
}

func (w *WritePool) WithImmediateTx(ctx context.Context, fn func(tx *sql.Tx) error) (err error) {
	tx, err := w.writer.BeginTx(ctx, nil)
	if err != nil {
		return err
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
	return tx.Commit()
}

func (w *WritePool) Close() error {
	if w == nil || w.writer == nil {
		return nil
	}
	return w.writer.Close()
}
