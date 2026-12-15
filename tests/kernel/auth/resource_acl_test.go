package auth_test

import (
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"encoding/json"
	"path/filepath"
	"testing"
)

func TestEmptyListTokensSerializesEmptyJSONArrayAndAuditTokenIndexExists(t *testing.T) {
	dir := t.TempDir()
	cfg, err := config.Load(dir)
	mustOK(t, err, err)
	stream, err := diag.OpenStream(dir, diag.StreamLimits{})
	mustOK(t, err, err)
	defer func() { _ = stream.Close() }()
	schema, err := store.NewSchema(work.Schema(), auth.Schema())
	mustOK(t, err, err)
	db, wp, err := store.Open(filepath.Join(dir, "auth_empty.db"), schema, store.Limits{ReadPoolSize: 2})
	mustOK(t, err, err)
	defer func() {
		_ = db.Close()
		_ = wp.Close()
	}()
	eng := work.New(db, wp, stream, cfg)
	defer func() { _ = eng.Shutdown(context.Background()) }()
	svc := auth.New(db, eng, stream, cfg)
	defer svc.Close()

	tokens, err := svc.ListTokens(context.Background())
	mustOKf(t, err, "ListTokens: %v", err)
	failIf(t, tokens == nil, "expected non-nil empty slice from ListTokens")
	raw, err := json.Marshal(tokens)
	mustOK(t, err, err)
	failIf(t, string(raw) != "[]", "expected empty token.list JSON [], got %s", string(raw))

	var indexCount int
	mustOK(t, db.Read(context.Background(), func(rctx context.Context, q store.Querier) error {
		return q.QueryRowContext(rctx, `SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_agent_audit_token_id'`).Scan(&indexCount)
	}), nil)
	failIf(t, indexCount != 1, "expected idx_agent_audit_token_id index in schema, got count=%d", indexCount)
}
