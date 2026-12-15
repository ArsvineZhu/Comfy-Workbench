package store_test

import (
	"bytes"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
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
)

func TestNewSchemaValidationAndDeterministicFingerprint(t *testing.T) {
	invalidCases := []struct {
		name      string
		fragments []store.Fragment
	}{
		{name: "unregistered table in DDL", fragments: []store.Fragment{{Owner: "studio", DDL: `CREATE TABLE collections (id TEXT PRIMARY KEY); CREATE TABLE orphan (id TEXT PRIMARY KEY);`, Tables: map[string]store.DataClass{"collections": store.ClassUser}}}},
		{name: "registered table missing from DDL", fragments: []store.Fragment{{Owner: "studio", DDL: `CREATE TABLE collections (id TEXT PRIMARY KEY);`, Tables: map[string]store.DataClass{"collections": store.ClassUser, "phantom": store.ClassWorking}}}},
		{name: "duplicate table across fragments", fragments: []store.Fragment{{Owner: "studio", DDL: `CREATE TABLE shared_tbl (id TEXT PRIMARY KEY);`, Tables: map[string]store.DataClass{"shared_tbl": store.ClassUser}}, {Owner: "lora", DDL: `CREATE TABLE SHARED_TBL (id TEXT PRIMARY KEY);`, Tables: map[string]store.DataClass{"SHARED_TBL": store.ClassUser}}}},
		{name: "IF NOT EXISTS on table rejected", fragments: []store.Fragment{{Owner: "studio", DDL: `CREATE TABLE IF NOT EXISTS collections (id TEXT PRIMARY KEY);`, Tables: map[string]store.DataClass{"collections": store.ClassUser}}}},
		{name: "IF NOT EXISTS on index rejected", fragments: []store.Fragment{{Owner: "studio", DDL: `CREATE TABLE collections (id TEXT PRIMARY KEY, name TEXT); CREATE INDEX IF NOT EXISTS idx_col_name ON collections(name);`, Tables: map[string]store.DataClass{"collections": store.ClassUser}}}},
		{name: "ALTER TABLE rejected", fragments: []store.Fragment{{Owner: "studio", DDL: `CREATE TABLE collections (id TEXT PRIMARY KEY); ALTER TABLE collections ADD COLUMN title TEXT;`, Tables: map[string]store.DataClass{"collections": store.ClassUser}}}},
		{name: "version column rejected", fragments: []store.Fragment{{Owner: "studio", DDL: `CREATE TABLE collections (id TEXT PRIMARY KEY, version INTEGER NOT NULL);`, Tables: map[string]store.DataClass{"collections": store.ClassUser}}}},
		{name: "schema_version column rejected", fragments: []store.Fragment{{Owner: "studio", DDL: `CREATE TABLE collections (id TEXT PRIMARY KEY, schema_version TEXT NOT NULL);`, Tables: map[string]store.DataClass{"collections": store.ClassUser}}}},
		{name: "invalid data class rejected", fragments: []store.Fragment{{Owner: "studio", DDL: `CREATE TABLE collections (id TEXT PRIMARY KEY);`, Tables: map[string]store.DataClass{"collections": store.DataClass(99)}}}},
		{name: "syntax error in SQL rejected", fragments: []store.Fragment{{Owner: "studio", DDL: `CREATE TABLE collections (id TEXT PRIMARY KEY,, broken);`, Tables: map[string]store.DataClass{"collections": store.ClassUser}}}},
	}
	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := store.NewSchema(tc.fragments...)
			failIf(t, err == nil, "expected validation error for %s, got nil", tc.name)
			if got := diag.CodeOf(err); got != contract.ErrValidation {
				t.Fatalf("CodeOf(err) = %q, want %q (err=%v)", got, contract.ErrValidation, err)
			}
		})
	}
	fA1 := store.Fragment{
		Owner: "studio",
		DDL: `
			-- Studio user collections
			CREATE TABLE collections (id TEXT PRIMARY KEY, title TEXT NOT NULL);
			CREATE INDEX idx_collections_title ON collections (title);
		`,
		Tables: map[string]store.DataClass{"collections": store.ClassUser},
	}
	fB1 := store.Fragment{
		Owner: "work",
		DDL: `
			CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL);
		`,
		Tables: map[string]store.DataClass{"jobs": store.ClassWorking},
	}
	s1, err := store.NewSchema(fA1, fB1)
	mustOKf(t, err, "NewSchema(fA1, fB1): %v", err)
	failIf(t, len(s1.ExpectedFingerprint()) != 64, "unexpected fingerprint %q", s1.ExpectedFingerprint())
	failIf(t, len(s1.Fragments()) != 2, "len(Fragments()) = %d, want 2", len(s1.Fragments()))
	fA2 := store.Fragment{Owner: "studio", DDL: "create   table   COLLECTIONS(id text primary key,   title text not null);\ncreate index IDX_COLLECTIONS_TITLE on collections(title);", Tables: map[string]store.DataClass{"collections": store.ClassUser}}
	fB2 := store.Fragment{
		Owner:  "work",
		DDL:    "/* jobs */ create table jobs( id text primary key , status text not null );",
		Tables: map[string]store.DataClass{"jobs": store.ClassDerived},
	}
	s2, err := store.NewSchema(fB2, fA2)
	mustOKf(t, err, "NewSchema(fB2, fA2): %v", err)
	failIf(t, s1.ExpectedFingerprint() != s2.ExpectedFingerprint(), "fingerprint not deterministic across formatting/order: %s vs %s", s1.ExpectedFingerprint(), s2.ExpectedFingerprint())
	s3, err := store.NewSchema(fA1, store.Fragment{Owner: "work", DDL: `CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL, label TEXT NOT NULL);`, Tables: map[string]store.DataClass{"jobs": store.ClassWorking}})
	mustOKf(t, err, "NewSchema(s3): %v", err)
	failIf(t, s1.ExpectedFingerprint() == s3.ExpectedFingerprint(), "expected distinct fingerprint when column added")
}

func TestOpenReadWriteIsolationRollbackAndMismatch(t *testing.T) {
	schemaV1, err := store.NewSchema(
		store.Fragment{
			Owner: "assets",
			DDL: `
				CREATE TABLE folders (id TEXT PRIMARY KEY, name TEXT NOT NULL);
				CREATE TABLE items (id TEXT PRIMARY KEY, folder_id TEXT NOT NULL REFERENCES folders(id) ON DELETE CASCADE, sha256 TEXT NOT NULL);
				CREATE INDEX idx_items_folder ON items(folder_id);
			`,
			Tables: map[string]store.DataClass{"folders": store.ClassUser, "items": store.ClassDerived},
		},
	)
	mustOKf(t, err, "NewSchema: %v", err)
	dbPath := filepath.Join(t.TempDir(), "workbench.sqlite")
	limits := store.Limits{ReadPoolSize: 4, BusyTimeout: 3 * time.Second}
	db, wp, err := store.Open(dbPath, schemaV1, limits)
	mustOKf(t, err, "Open initial: %v", err)
	failIf(t, db.Fingerprint() != schemaV1.ExpectedFingerprint(), "db.Fingerprint() = %s, want %s", db.Fingerprint(), schemaV1.ExpectedFingerprint())
	ctx := context.Background()
	if err := wp.WithImmediateTx(ctx, func(tx *sql.Tx) error {
		if _, execErr := tx.ExecContext(ctx, `INSERT INTO folders (id, name) VALUES ('f1', 'Favorites')`); execErr != nil {
			return execErr
		}
		_, execErr := tx.ExecContext(ctx, `INSERT INTO items (id, folder_id, sha256) VALUES ('i1', 'f1', 'abc')`)
		return execErr
	}); err != nil {
		t.Fatalf("WithImmediateTx commit: %v", err)
	}
	err = wp.WithImmediateTx(ctx, func(tx *sql.Tx) error {
		if _, execErr := tx.ExecContext(ctx, `INSERT INTO folders (id, name) VALUES ('f_rolled_back', 'Temp')`); execErr != nil {
			return execErr
		}
		_, execErr := tx.ExecContext(ctx, `INSERT INTO items (id, folder_id, sha256) VALUES ('bad_item', 'nonexistent_folder', 'def')`)
		return execErr
	})
	failIf(t, err == nil, "expected foreign_keys=ON constraint error")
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
	if err := db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		var count int
		if scanErr := q.QueryRowContext(ctx, `SELECT COUNT(*) FROM folders`).Scan(&count); scanErr != nil {
			return scanErr
		}
		failIf(t, count != 1, "folder count = %d, want 1 (rolled back rows leaked)", count)
		var leakedID string
		writeErr := q.QueryRowContext(ctx, `INSERT INTO folders (id, name) VALUES ('ro_hack', 'Hack') RETURNING id`).Scan(&leakedID)
		failIf(t, writeErr == nil, "expected query_only=ON to reject INSERT ... RETURNING on reader pool")
		return nil
	}); err != nil {
		t.Fatalf("db.Read verification: %v", err)
	}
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
	mustDoFmt(t, db.Close(), "db.Close: %v")
	mustDoFmt(t, wp.Close(), "wp.Close: %v")
	db2, wp2, err := store.Open(dbPath, schemaV1, limits)
	mustOKf(t, err, "reopen matching schema: %v", err)
	if err := db2.Read(ctx, func(ctx context.Context, q store.Querier) error {
		var total int
		if sErr := q.QueryRowContext(ctx, `SELECT COUNT(*) FROM folders`).Scan(&total); sErr != nil {
			return sErr
		}
		failIf(t, total != 21, "persisted folder count = %d, want 21", total)
		return nil
	}); err != nil {
		t.Fatalf("read after reopen: %v", err)
	}
	_ = db2.Close()
	_ = wp2.Close()
	driftedSchema, err := store.NewSchema(
		store.Fragment{
			Owner: "assets",
			DDL: `
				CREATE TABLE folders (id TEXT PRIMARY KEY, name TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0);
			`,
			Tables: map[string]store.DataClass{"folders": store.ClassUser},
		},
	)
	mustOKf(t, err, "NewSchema drifted: %v", err)
	badDB, badWP, mismatchErr := store.Open(dbPath, driftedSchema, limits)
	failIf(t, mismatchErr == nil || badDB != nil || badWP != nil, "expected Open mismatch failure, got db=%v wp=%v err=%v", badDB, badWP, mismatchErr)
	if gotCode := diag.CodeOf(mismatchErr); gotCode != contract.ErrDataSchemaMismatch {
		t.Fatalf("CodeOf(mismatchErr) = %q, want %q", gotCode, contract.ErrDataSchemaMismatch)
	}
	var mismatch *store.ErrSchemaMismatch
	failIf(t, !errors.As(mismatchErr, &mismatch), "errors.As(*ErrSchemaMismatch) = false for %v", mismatchErr)
	failIf(t, mismatch.Expected != driftedSchema.ExpectedFingerprint() || mismatch.Found != schemaV1.ExpectedFingerprint(), "unexpected mismatch struct: %+v", mismatch)
}

func TestBlobsContentAddressedStoreAndCommitBytes(t *testing.T) {
	dataDir := t.TempDir()
	blobs, err := store.NewBlobs(dataDir)
	mustOKf(t, err, "NewBlobs: %v", err)
	payloadA := []byte("comfy-workbench-png-binary-payload-alpha")
	sumA := sha256.Sum256(payloadA)
	wantSHAA := hex.EncodeToString(sumA[:])
	gotSHA, size, err := blobs.Put(bytes.NewReader(payloadA))
	mustOKf(t, err, "Put(A): %v", err)
	failIf(t, gotSHA != wantSHAA || size != int64(len(payloadA)), "Put(A) = (%s, %d), want (%s, %d)", gotSHA, size, wantSHAA, len(payloadA))
	failIf(t, !blobs.Exists(wantSHAA), "Exists(%s) = false, want true", wantSHAA)
	srcFile := filepath.Join(t.TempDir(), "sample.bin")
	mustDoFmt(t, store.CommitBytes(srcFile, payloadA), "CommitBytes(srcFile): %v")
	dupSHA, dupSize, err := blobs.PutFile(srcFile)
	mustOKf(t, err, "PutFile duplicate: %v", err)
	failIf(t, dupSHA != wantSHAA || dupSize != int64(len(payloadA)), "PutFile duplicate = (%s, %d)", dupSHA, dupSize)
	stagingEntries, err := os.ReadDir(filepath.Join(dataDir, "assets", "staging"))
	mustOKf(t, err, "readdir staging: %v", err)
	failIf(t, len(stagingEntries) != 0, "staging directory leaked %d file(s)", len(stagingEntries))
	payloadB := []byte("second-distinct-blob-beta")
	shaB, _, err := blobs.Put(bytes.NewReader(payloadB))
	mustOKf(t, err, "Put(B): %v", err)
	rc, err := blobs.Open(wantSHAA)
	mustOKf(t, err, "Open(A): %v", err)
	readBack, err := io.ReadAll(rc)
	_ = rc.Close()
	mustOKf(t, err, "ReadAll(A): %v", err)
	failIf(t, !bytes.Equal(readBack, payloadA), "readBack mismatch")
	listed, err := blobs.ListSHAs()
	mustOKf(t, err, "ListSHAs: %v", err)
	failIf(t, len(listed) != 2 || listed[0] > listed[1], "unexpected ListSHAs: %v", listed)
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
		failIf(t, blobs.Exists(badSHA), "Exists(%q) = true, want false", badSHA)
		if _, oErr := blobs.Open(badSHA); oErr == nil || diag.CodeOf(oErr) != contract.ErrValidation {
			t.Fatalf("Open(%q) err = %v, want ErrValidation", badSHA, oErr)
		}
		if dErr := blobs.Delete(badSHA); dErr == nil || diag.CodeOf(dErr) != contract.ErrValidation {
			t.Fatalf("Delete(%q) err = %v, want ErrValidation", badSHA, dErr)
		}
	}
	missingSHA := strings.Repeat("f", 64)
	if _, err := blobs.Open(missingSHA); err == nil || diag.CodeOf(err) != contract.ErrNotFound {
		t.Fatalf("Open(missing) err = %v, want ErrNotFound", err)
	}
	mustDoFmt(t, blobs.Delete(shaB), "Delete(B): %v")
	mustDoFmt(t, blobs.Delete(shaB), "second Delete(B): %v")
	failIf(t, blobs.Exists(shaB), "Exists(B) after Delete = true")
}

func mustOKf(t testing.TB, err error, format string, args ...any) {
	t.Helper()
	if err != nil {
		t.Fatalf(format, args...)
	}
}

func mustDoFmt(t testing.TB, err error, format string) {
	t.Helper()
	if err != nil {
		t.Fatalf(format, err)
	}
}

func failIf(t testing.TB, cond bool, format string, args ...any) {
	t.Helper()
	if cond {
		t.Fatalf(format, args...)
	}
}
