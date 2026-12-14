package store_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
)

func TestNewSchemaValidationAndDeterministicFingerprint(t *testing.T) {
	invalidCases := []struct {
		name      string
		fragments []store.Fragment
	}{
		{
			name: "unregistered table in DDL",
			fragments: []store.Fragment{{
				Owner:  "studio",
				DDL:    `CREATE TABLE collections (id TEXT PRIMARY KEY); CREATE TABLE orphan (id TEXT PRIMARY KEY);`,
				Tables: map[string]store.DataClass{"collections": store.ClassUser},
			}},
		},
		{
			name: "registered table missing from DDL",
			fragments: []store.Fragment{{
				Owner: "studio",
				DDL:   `CREATE TABLE collections (id TEXT PRIMARY KEY);`,
				Tables: map[string]store.DataClass{
					"collections": store.ClassUser,
					"phantom":     store.ClassWorking,
				},
			}},
		},
		{
			name: "duplicate table across fragments",
			fragments: []store.Fragment{
				{
					Owner:  "studio",
					DDL:    `CREATE TABLE shared_tbl (id TEXT PRIMARY KEY);`,
					Tables: map[string]store.DataClass{"shared_tbl": store.ClassUser},
				},
				{
					Owner:  "lora",
					DDL:    `CREATE TABLE SHARED_TBL (id TEXT PRIMARY KEY);`,
					Tables: map[string]store.DataClass{"SHARED_TBL": store.ClassUser},
				},
			},
		},
		{
			name: "IF NOT EXISTS on table rejected",
			fragments: []store.Fragment{{
				Owner:  "studio",
				DDL:    `CREATE TABLE IF NOT EXISTS collections (id TEXT PRIMARY KEY);`,
				Tables: map[string]store.DataClass{"collections": store.ClassUser},
			}},
		},
		{
			name: "IF NOT EXISTS on index rejected",
			fragments: []store.Fragment{{
				Owner:  "studio",
				DDL:    `CREATE TABLE collections (id TEXT PRIMARY KEY, name TEXT); CREATE INDEX IF NOT EXISTS idx_col_name ON collections(name);`,
				Tables: map[string]store.DataClass{"collections": store.ClassUser},
			}},
		},
		{
			name: "ALTER TABLE rejected",
			fragments: []store.Fragment{{
				Owner:  "studio",
				DDL:    `CREATE TABLE collections (id TEXT PRIMARY KEY); ALTER TABLE collections ADD COLUMN title TEXT;`,
				Tables: map[string]store.DataClass{"collections": store.ClassUser},
			}},
		},
		{
			name: "version column rejected",
			fragments: []store.Fragment{{
				Owner:  "studio",
				DDL:    `CREATE TABLE collections (id TEXT PRIMARY KEY, version INTEGER NOT NULL);`,
				Tables: map[string]store.DataClass{"collections": store.ClassUser},
			}},
		},
		{
			name: "schema_version column rejected",
			fragments: []store.Fragment{{
				Owner:  "studio",
				DDL:    `CREATE TABLE collections (id TEXT PRIMARY KEY, schema_version TEXT NOT NULL);`,
				Tables: map[string]store.DataClass{"collections": store.ClassUser},
			}},
		},
		{
			name: "invalid data class rejected",
			fragments: []store.Fragment{{
				Owner:  "studio",
				DDL:    `CREATE TABLE collections (id TEXT PRIMARY KEY);`,
				Tables: map[string]store.DataClass{"collections": store.DataClass(99)},
			}},
		},
		{
			name: "syntax error in SQL rejected",
			fragments: []store.Fragment{{
				Owner:  "studio",
				DDL:    `CREATE TABLE collections (id TEXT PRIMARY KEY,, broken);`,
				Tables: map[string]store.DataClass{"collections": store.ClassUser},
			}},
		},
	}

	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := store.NewSchema(tc.fragments...)
			if err == nil {
				t.Fatalf("expected validation error for %s, got nil", tc.name)
			}
			if got := diag.CodeOf(err); got != contract.ErrValidation {
				t.Fatalf("CodeOf(err) = %q, want %q (err=%v)", got, contract.ErrValidation, err)
			}
		})
	}

	fA1 := store.Fragment{
		Owner: "studio",
		DDL: `
			-- Studio user collections
			CREATE TABLE collections (
				id TEXT PRIMARY KEY,
				title TEXT NOT NULL
			);
			CREATE INDEX idx_collections_title ON collections (title);
		`,
		Tables: map[string]store.DataClass{"collections": store.ClassUser},
	}
	fB1 := store.Fragment{
		Owner: "work",
		DDL: `
			CREATE TABLE jobs (
				id TEXT PRIMARY KEY,
				status TEXT NOT NULL
			);
		`,
		Tables: map[string]store.DataClass{"jobs": store.ClassWorking},
	}

	s1, err := store.NewSchema(fA1, fB1)
	if err != nil {
		t.Fatalf("NewSchema(fA1, fB1): %v", err)
	}
	if len(s1.ExpectedFingerprint()) != 64 {
		t.Fatalf("unexpected fingerprint %q", s1.ExpectedFingerprint())
	}
	if len(s1.Fragments()) != 2 {
		t.Fatalf("len(Fragments()) = %d, want 2", len(s1.Fragments()))
	}

	// Reordered fragments and altered whitespace/casing must yield identical ExpectedFingerprint.
	fA2 := store.Fragment{
		Owner:  "studio",
		DDL:    "create   table   COLLECTIONS(id text primary key,   title text not null);\ncreate index IDX_COLLECTIONS_TITLE on collections(title);",
		Tables: map[string]store.DataClass{"collections": store.ClassUser},
	}
	fB2 := store.Fragment{
		Owner:  "work",
		DDL:    "/* jobs */ create table jobs( id text primary key , status text not null );",
		Tables: map[string]store.DataClass{"jobs": store.ClassDerived},
	}
	s2, err := store.NewSchema(fB2, fA2)
	if err != nil {
		t.Fatalf("NewSchema(fB2, fA2): %v", err)
	}
	if s1.ExpectedFingerprint() != s2.ExpectedFingerprint() {
		t.Fatalf("fingerprint not deterministic across formatting/order: %s vs %s", s1.ExpectedFingerprint(), s2.ExpectedFingerprint())
	}

	// Structural DDL difference must produce different ExpectedFingerprint.
	s3, err := store.NewSchema(fA1, store.Fragment{
		Owner:  "work",
		DDL:    `CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL, label TEXT NOT NULL);`,
		Tables: map[string]store.DataClass{"jobs": store.ClassWorking},
	})
	if err != nil {
		t.Fatalf("NewSchema(s3): %v", err)
	}
	if s1.ExpectedFingerprint() == s3.ExpectedFingerprint() {
		t.Fatalf("expected distinct fingerprint when column added")
	}
}

func TestOpenReadWriteIsolationRollbackAndMismatch(t *testing.T) {
	schemaV1, err := store.NewSchema(
		store.Fragment{
			Owner: "assets",
			DDL: `
				CREATE TABLE folders (
					id TEXT PRIMARY KEY,
					name TEXT NOT NULL
				);
				CREATE TABLE items (
					id TEXT PRIMARY KEY,
					folder_id TEXT NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
					sha256 TEXT NOT NULL
				);
				CREATE INDEX idx_items_folder ON items(folder_id);
			`,
			Tables: map[string]store.DataClass{
				"folders": store.ClassUser,
				"items":   store.ClassDerived,
			},
		},
	)
	if err != nil {
		t.Fatalf("NewSchema: %v", err)
	}

	dbPath := filepath.Join(t.TempDir(), "workbench.sqlite")
	limits := store.Limits{
		ReadPoolSize: 4,
		BusyTimeout:  3 * time.Second,
	}

	db, wp, err := store.Open(dbPath, schemaV1, limits)
	if err != nil {
		t.Fatalf("Open initial: %v", err)
	}

	if db.Fingerprint() != schemaV1.ExpectedFingerprint() {
		t.Fatalf("db.Fingerprint() = %s, want %s", db.Fingerprint(), schemaV1.ExpectedFingerprint())
	}

	ctx := context.Background()

	// Commit valid parent + child rows inside immediate transaction.
	if err := wp.WithImmediateTx(ctx, func(tx *sql.Tx) error {
		if _, execErr := tx.ExecContext(ctx, `INSERT INTO folders (id, name) VALUES ('f1', 'Favorites')`); execErr != nil {
			return execErr
		}
		_, execErr := tx.ExecContext(ctx, `INSERT INTO items (id, folder_id, sha256) VALUES ('i1', 'f1', 'abc')`)
		return execErr
	}); err != nil {
		t.Fatalf("WithImmediateTx commit: %v", err)
	}

	// Foreign key violation must fail and roll back prior statements in the same transaction.
	err = wp.WithImmediateTx(ctx, func(tx *sql.Tx) error {
		if _, execErr := tx.ExecContext(ctx, `INSERT INTO folders (id, name) VALUES ('f_rolled_back', 'Temp')`); execErr != nil {
			return execErr
		}
		_, execErr := tx.ExecContext(ctx, `INSERT INTO items (id, folder_id, sha256) VALUES ('bad_item', 'nonexistent_folder', 'def')`)
		return execErr
	})
	if err == nil {
		t.Fatalf("expected foreign_keys=ON constraint error")
	}

	// Panic inside WithImmediateTx must roll back and re-panic cleanly.
	func() {
		defer func() {
			if r := recover(); r == nil {
				t.Fatalf("expected panic to propagate out of WithImmediateTx")
			}
		}()
		_ = wp.WithImmediateTx(ctx, func(tx *sql.Tx) error {
			if _, execErr := tx.ExecContext(ctx, `INSERT INTO folders (id, name) VALUES ('f_panicked', 'Panic')`); execErr != nil {
				return execErr
			}
			panic("simulated invariant failure")
		})
	}()

	// Verify reader sees only f1 and enforces query_only=ON against write attempts via RETURNING.
	if err := db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		var count int
		if scanErr := q.QueryRowContext(ctx, `SELECT COUNT(*) FROM folders`).Scan(&count); scanErr != nil {
			return scanErr
		}
		if count != 1 {
			t.Fatalf("folder count = %d, want 1 (rolled back rows leaked)", count)
		}

		var leakedID string
		writeErr := q.QueryRowContext(ctx, `INSERT INTO folders (id, name) VALUES ('ro_hack', 'Hack') RETURNING id`).Scan(&leakedID)
		if writeErr == nil {
			t.Fatalf("expected query_only=ON to reject INSERT ... RETURNING on reader pool")
		}
		return nil
	}); err != nil {
		t.Fatalf("db.Read verification: %v", err)
	}

	// Concurrent reads + serialized writes under -race.
	var wg sync.WaitGroup
	for w := range 4 {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for j := range 5 {
				folderID := filepath.Join("f", string(rune('a'+id)), string(rune('0'+j)))
				if txErr := wp.WithImmediateTx(ctx, func(tx *sql.Tx) error {
					_, execErr := tx.ExecContext(ctx, `INSERT INTO folders (id, name) VALUES (?, ?)`, folderID, "Concurrent")
					return execErr
				}); txErr != nil {
					t.Errorf("concurrent write failed: %v", txErr)
				}
			}
		}(w)
	}
	for range 6 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 10 {
				if rErr := db.Read(ctx, func(ctx context.Context, q store.Querier) error {
					rows, qErr := q.QueryContext(ctx, `SELECT id, name FROM folders`)
					if qErr != nil {
						return qErr
					}
					defer func() {
						_ = rows.Close()
					}()
					for rows.Next() {
						var id, name string
						if sErr := rows.Scan(&id, &name); sErr != nil {
							return sErr
						}
					}
					return rows.Err()
				}); rErr != nil {
					t.Errorf("concurrent read failed: %v", rErr)
				}
			}
		}()
	}
	wg.Wait()

	if err := db.Close(); err != nil {
		t.Fatalf("db.Close: %v", err)
	}
	if err := wp.Close(); err != nil {
		t.Fatalf("wp.Close: %v", err)
	}

	// Reopening existing database with identical schema succeeds and preserves data.
	db2, wp2, err := store.Open(dbPath, schemaV1, limits)
	if err != nil {
		t.Fatalf("reopen matching schema: %v", err)
	}
	if err := db2.Read(ctx, func(ctx context.Context, q store.Querier) error {
		var total int
		if sErr := q.QueryRowContext(ctx, `SELECT COUNT(*) FROM folders`).Scan(&total); sErr != nil {
			return sErr
		}
		if total != 21 {
			t.Fatalf("persisted folder count = %d, want 21", total)
		}
		return nil
	}); err != nil {
		t.Fatalf("read after reopen: %v", err)
	}
	_ = db2.Close()
	_ = wp2.Close()

	// Reopening existing database with a modified compiled schema MUST fail with ErrSchemaMismatch + ErrDataSchemaMismatch.
	driftedSchema, err := store.NewSchema(
		store.Fragment{
			Owner: "assets",
			DDL: `
				CREATE TABLE folders (
					id TEXT PRIMARY KEY,
					name TEXT NOT NULL,
					pinned INTEGER NOT NULL DEFAULT 0
				);
			`,
			Tables: map[string]store.DataClass{"folders": store.ClassUser},
		},
	)
	if err != nil {
		t.Fatalf("NewSchema drifted: %v", err)
	}

	badDB, badWP, mismatchErr := store.Open(dbPath, driftedSchema, limits)
	if mismatchErr == nil || badDB != nil || badWP != nil {
		t.Fatalf("expected Open mismatch failure, got db=%v wp=%v err=%v", badDB, badWP, mismatchErr)
	}
	if gotCode := diag.CodeOf(mismatchErr); gotCode != contract.ErrDataSchemaMismatch {
		t.Fatalf("CodeOf(mismatchErr) = %q, want %q", gotCode, contract.ErrDataSchemaMismatch)
	}
	var mismatch *store.ErrSchemaMismatch
	if !errors.As(mismatchErr, &mismatch) {
		t.Fatalf("errors.As(*ErrSchemaMismatch) = false for %v", mismatchErr)
	}
	if mismatch.Expected != driftedSchema.ExpectedFingerprint() || mismatch.Found != schemaV1.ExpectedFingerprint() {
		t.Fatalf("unexpected mismatch struct: %+v", mismatch)
	}
}

func TestBlobsContentAddressedStoreAndCommitBytes(t *testing.T) {
	dataDir := t.TempDir()
	blobs, err := store.NewBlobs(dataDir)
	if err != nil {
		t.Fatalf("NewBlobs: %v", err)
	}

	payloadA := []byte("comfy-workbench-png-binary-payload-alpha")
	sumA := sha256.Sum256(payloadA)
	wantSHAA := hex.EncodeToString(sumA[:])

	gotSHA, size, err := blobs.Put(bytes.NewReader(payloadA))
	if err != nil {
		t.Fatalf("Put(A): %v", err)
	}
	if gotSHA != wantSHAA || size != int64(len(payloadA)) {
		t.Fatalf("Put(A) = (%s, %d), want (%s, %d)", gotSHA, size, wantSHAA, len(payloadA))
	}
	if !blobs.Exists(wantSHAA) {
		t.Fatalf("Exists(%s) = false, want true", wantSHAA)
	}

	// Duplicate Put via PutFile must succeed idempotently and leave zero .part files in staging.
	srcFile := filepath.Join(t.TempDir(), "sample.bin")
	if err := store.CommitBytes(srcFile, payloadA); err != nil {
		t.Fatalf("CommitBytes(srcFile): %v", err)
	}
	dupSHA, dupSize, err := blobs.PutFile(srcFile)
	if err != nil {
		t.Fatalf("PutFile duplicate: %v", err)
	}
	if dupSHA != wantSHAA || dupSize != int64(len(payloadA)) {
		t.Fatalf("PutFile duplicate = (%s, %d)", dupSHA, dupSize)
	}

	stagingEntries, err := os.ReadDir(filepath.Join(dataDir, "assets", "staging"))
	if err != nil {
		t.Fatalf("readdir staging: %v", err)
	}
	if len(stagingEntries) != 0 {
		t.Fatalf("staging directory leaked %d file(s)", len(stagingEntries))
	}

	payloadB := []byte("second-distinct-blob-beta")
	shaB, _, err := blobs.Put(bytes.NewReader(payloadB))
	if err != nil {
		t.Fatalf("Put(B): %v", err)
	}

	rc, err := blobs.Open(wantSHAA)
	if err != nil {
		t.Fatalf("Open(A): %v", err)
	}
	readBack, err := io.ReadAll(rc)
	_ = rc.Close()
	if err != nil {
		t.Fatalf("ReadAll(A): %v", err)
	}
	if !bytes.Equal(readBack, payloadA) {
		t.Fatalf("readBack mismatch")
	}

	listed, err := blobs.ListSHAs()
	if err != nil {
		t.Fatalf("ListSHAs: %v", err)
	}
	if len(listed) != 2 || listed[0] > listed[1] {
		t.Fatalf("unexpected ListSHAs: %v", listed)
	}

	// Path traversal and malformed SHA validation.
	for _, badSHA := range []string{
		"",
		"../../etc/passwd",
		"../" + strings.Repeat("a", 61),
		strings.ToUpper(wantSHAA),
		wantSHAA[:63],
		wantSHAA + "0",
		strings.Repeat("g", 64),
	} {
		if _, pErr := blobs.Path(badSHA); pErr == nil || diag.CodeOf(pErr) != contract.ErrValidation {
			t.Fatalf("Path(%q) err = %v, want ErrValidation", badSHA, pErr)
		}
		if blobs.Exists(badSHA) {
			t.Fatalf("Exists(%q) = true, want false", badSHA)
		}
		if _, oErr := blobs.Open(badSHA); oErr == nil || diag.CodeOf(oErr) != contract.ErrValidation {
			t.Fatalf("Open(%q) err = %v, want ErrValidation", badSHA, oErr)
		}
		if dErr := blobs.Delete(badSHA); dErr == nil || diag.CodeOf(dErr) != contract.ErrValidation {
			t.Fatalf("Delete(%q) err = %v, want ErrValidation", badSHA, dErr)
		}
	}

	// Missing valid SHA returns ErrNotFound on Open.
	missingSHA := strings.Repeat("f", 64)
	if _, err := blobs.Open(missingSHA); err == nil || diag.CodeOf(err) != contract.ErrNotFound {
		t.Fatalf("Open(missing) err = %v, want ErrNotFound", err)
	}

	// Delete removes blob and is idempotent on repeat calls.
	if err := blobs.Delete(shaB); err != nil {
		t.Fatalf("Delete(B): %v", err)
	}
	if err := blobs.Delete(shaB); err != nil {
		t.Fatalf("second Delete(B): %v", err)
	}
	if blobs.Exists(shaB) {
		t.Fatalf("Exists(B) after Delete = true")
	}
}
