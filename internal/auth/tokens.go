package auth

import (
	"cmp"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"strings"
	"sync"
	"time"
)

const TokenPrefix = "cw_ag_"

type ProposalExecutor func(ctx context.Context, op string, rawInput json.RawMessage) error

type Service struct {
	db                  *store.DB
	work                *work.Engine
	stream              *diag.Stream
	cfg                 *config.Handle
	loginMu, proposalMu sync.Mutex
	logins              map[string]*loginEntry
	snapMu              sync.RWMutex
	snapshotters        map[contract.ResourceKind]Snapshotter
	mergeExec           ProposalExecutor
	watchCancel         context.CancelFunc
}

func New(db *store.DB, workEngine *work.Engine, stream *diag.Stream, cfg *config.Handle) *Service {
	watchCtx, watchCancel := context.WithCancel(context.Background())
	s := &Service{db: db, work: workEngine, stream: stream, cfg: cfg, logins: map[string]*loginEntry{}, snapshotters: map[contract.ResourceKind]Snapshotter{}, watchCancel: watchCancel}
	if workEngine != nil {
		workEngine.Watch(watchCtx, s.handleEvent)
	}
	return s
}

func (s *Service) BindProposalExecutor(fn ProposalExecutor) {
	s.snapMu.Lock()
	s.mergeExec = fn
	s.snapMu.Unlock()
}

func (s *Service) Close() { s.watchCancel() }

func (s *Service) handleEvent(ev contract.TaggedEvent) {
	if del, ok := ev.Event.(contract.EventResourceDeleted); ok && s.work != nil {
		_ = s.work.Change(context.Background(), func(c *work.Change) error {
			_, err := c.Tx().ExecContext(context.Background(), `DELETE FROM agent_token_resources WHERE resource_kind = ? AND resource_id = ?`, string(del.Resource.Kind), del.Resource.ID)
			return err
		})
	}
}

type Caller struct {
	kind, tokenHash string
	token           *contract.TokenView
}

func OwnerCaller() Caller { return Caller{kind: "owner"} }

func AnonymousCaller() Caller { return Caller{kind: "anonymous"} }

func (c Caller) Kind() string { return cmp.Or(c.kind, "anonymous") }

func (c Caller) Token() *contract.TokenView { return c.token }

func (c Caller) View() contract.CallerView {
	switch c.kind {
	case "owner":
		perms := make(map[contract.PermissionArea]contract.PermissionLevel, len(contract.AllPermissionAreas))
		for _, a := range contract.AllPermissionAreas {
			perms[a] = contract.PermWrite
		}
		return contract.CallerView{Kind: "owner", OwnerLevel: true, Scope: contract.ScopeAll, Permissions: perms, Images: contract.ImgAllImages}
	case "token":
		if c.token != nil {
			exp := c.token.ExpiresAt
			return contract.CallerView{Kind: "token", TokenID: c.token.ID, Name: c.token.Name, OwnerLevel: c.token.OwnerLevel, Scope: c.token.Scope, Permissions: maps.Clone(c.token.Permissions), Images: c.token.Images, ExpiresAt: &exp}
		}
	}
	return contract.CallerView{Kind: "anonymous"}
}

func hashToken(plaintext string) string {
	sum := sha256.Sum256([]byte(plaintext))
	return hex.EncodeToString(sum[:])
}

func generatePlaintextToken() (string, string, error) {
	var b [32]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", "", err
	}
	pt := TokenPrefix + base64.RawURLEncoding.EncodeToString(b[:])
	return pt, hashToken(pt), nil
}

func newID(prefix string) string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return prefix + "_" + hex.EncodeToString(b[:])
}

func formatTS(t time.Time) string { return t.UTC().Format(time.RFC3339Nano) }

func parseTS(s string) time.Time {
	t, _ := time.Parse(time.RFC3339Nano, s)
	return t
}

func normalizeGrant(g contract.GrantSpec) contract.GrantSpec {
	out := g
	out.Permissions = make(map[contract.PermissionArea]contract.PermissionLevel, len(contract.AllPermissionAreas))
	if out.OwnerLevel {
		out.Scope = contract.ScopeAll
		out.Images = contract.ImgAllImages
		for _, a := range contract.AllPermissionAreas {
			out.Permissions[a] = contract.PermWrite
		}
		return out
	}
	out.Scope, out.Images = cmp.Or(out.Scope, contract.ScopeSelected), cmp.Or(out.Images, contract.ImgMetadataOnly)
	for _, a := range contract.AllPermissionAreas {
		out.Permissions[a] = contract.PermNone
		if g.Permissions != nil && (g.Permissions[a] == contract.PermRead || g.Permissions[a] == contract.PermWrite) {
			out.Permissions[a] = g.Permissions[a]
		}
	}
	return out
}

func (s *Service) resolveExpiry(requested *time.Duration) (time.Time, error) {
	defExp := 30 * 24 * time.Hour
	maxExp := 365 * 24 * time.Hour
	if s.cfg != nil {
		prefs := s.cfg.Prefs()
		if prefs.Auth.Token.DefaultExpiry > 0 {
			defExp = prefs.Auth.Token.DefaultExpiry
		}
		if prefs.Auth.Token.MaxExpiry > 0 {
			maxExp = prefs.Auth.Token.MaxExpiry
		}
	}
	dur := min(defExp, maxExp)
	if requested != nil {
		if *requested <= 0 || *requested > maxExp {
			return time.Time{}, diag.NewFault(contract.ErrValidation, fmt.Sprintf("invalid token expiry %s (max %s)", *requested, maxExp), nil)
		}
		dur = *requested
	}
	return time.Now().UTC().Add(dur), nil
}

type CreateTokenReq struct {
	Name, Note string
	Grant      contract.GrantSpec
	ExpiresIn  *time.Duration
}

type EditTokenReq struct {
	ID         string
	Name, Note *string
	OwnerLevel *bool
	Scope      *contract.ResourceScope
	Perms      map[contract.PermissionArea]contract.PermissionLevel
	Images     *contract.ImageLevel
	ExpiresIn  *time.Duration
}

func boolToInt(v bool) int {
	if v {
		return 1
	}
	return 0
}

func (s *Service) CreateToken(ctx context.Context, req CreateTokenReq) (contract.MintedTokenView, error) {
	name := cmp.Or(strings.TrimSpace(req.Name), "agent-token")
	expAt, err := s.resolveExpiry(req.ExpiresIn)
	if err != nil {
		return contract.MintedTokenView{}, err
	}
	pt, hash, err := generatePlaintextToken()
	if err != nil {
		return contract.MintedTokenView{}, err
	}
	grant := normalizeGrant(req.Grant)
	permBytes, err := json.Marshal(grant.Permissions)
	if err != nil {
		return contract.MintedTokenView{}, err
	}
	id := newID("tok")
	now := time.Now().UTC()
	dedupRes := dedupResources(grant.Resources)
	if err := s.work.Change(ctx, func(c *work.Change) error {
		if _, err := c.Tx().ExecContext(ctx, `INSERT INTO agent_tokens (id, name, note, token_hash, owner_level, scope, permissions_json, images, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			id, name, req.Note, hash, boolToInt(grant.OwnerLevel), string(grant.Scope), string(permBytes), string(grant.Images), formatTS(now), formatTS(expAt)); err != nil {
			return err
		}
		for _, r := range dedupRes {
			if _, err := c.Tx().ExecContext(ctx, `INSERT OR IGNORE INTO agent_token_resources (token_id, resource_kind, resource_id) VALUES (?, ?, ?)`, id, string(r.Kind), r.ID); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		return contract.MintedTokenView{}, err
	}
	return contract.MintedTokenView{
		Token:     contract.TokenView{ID: id, Name: name, Note: req.Note, OwnerLevel: grant.OwnerLevel, Scope: grant.Scope, Permissions: grant.Permissions, Images: grant.Images, Resources: dedupRes, CreatedAt: now, ExpiresAt: expAt},
		Plaintext: pt,
	}, nil
}

func dedupResources(in []contract.ResourceRef) []contract.ResourceRef {
	seen := map[contract.ResourceRef]bool{}
	out := make([]contract.ResourceRef, 0, len(in))
	for _, r := range in {
		if r.Kind != "" && r.ID != "" && !seen[r] {
			seen[r], out = true, append(out, r)
		}
	}
	return out
}

const selectTokenCols = `id, name, note, token_hash, owner_level, scope, permissions_json, images, created_at, expires_at, last_used_at, revoked_at`

func scanTokenRow(scanner interface{ Scan(dest ...any) error }) (contract.TokenView, string, error) {
	var (
		tv                                                            contract.TokenView
		tokenHash, scopeStr, permJSON, imgStr, createdStr, expiresStr string
		ownerInt                                                      int
		lastUsedStr, revStr                                           sql.NullString
	)
	if err := scanner.Scan(&tv.ID, &tv.Name, &tv.Note, &tokenHash, &ownerInt, &scopeStr, &permJSON, &imgStr, &createdStr, &expiresStr, &lastUsedStr, &revStr); err != nil {
		return contract.TokenView{}, "", err
	}
	tv.OwnerLevel = ownerInt != 0
	tv.Scope = contract.ResourceScope(scopeStr)
	tv.Images = contract.ImageLevel(imgStr)
	tv.Permissions = map[contract.PermissionArea]contract.PermissionLevel{}
	_ = json.Unmarshal([]byte(permJSON), &tv.Permissions)
	for _, a := range contract.AllPermissionAreas {
		if _, ok := tv.Permissions[a]; !ok {
			tv.Permissions[a] = contract.PermNone
		}
	}
	tv.CreatedAt = parseTS(createdStr)
	tv.ExpiresAt = parseTS(expiresStr)
	tv.Resources = []contract.ResourceRef{}
	if lastUsedStr.Valid && lastUsedStr.String != "" {
		ts := parseTS(lastUsedStr.String)
		tv.LastUsedAt = &ts
	}
	if revStr.Valid && revStr.String != "" {
		ts := parseTS(revStr.String)
		tv.RevokedAt = &ts
	}
	return tv, tokenHash, nil
}

func loadTokenResources(ctx context.Context, q store.Querier, tokenID string) ([]contract.ResourceRef, error) {
	rows, err := q.QueryContext(ctx, `SELECT resource_kind, resource_id FROM agent_token_resources WHERE token_id = ? ORDER BY resource_kind ASC, resource_id ASC`, tokenID)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := make([]contract.ResourceRef, 0)
	for rows.Next() {
		var k, id string
		if err := rows.Scan(&k, &id); err != nil {
			return nil, err
		}
		out = append(out, contract.ResourceRef{Kind: contract.ResourceKind(k), ID: id})
	}
	return out, rows.Err()
}

func (s *Service) readTokenBy(ctx context.Context, whereCol, val string) (contract.TokenView, string, error) {
	var tv contract.TokenView
	var hash string
	err := s.db.Read(ctx, func(rctx context.Context, q store.Querier) error {
		parsed, h, err := scanTokenRow(q.QueryRowContext(rctx, `SELECT `+selectTokenCols+` FROM agent_tokens WHERE `+whereCol+` = ?`, val))
		if err != nil {
			return err
		}
		parsed.Resources, err = loadTokenResources(rctx, q, parsed.ID)
		tv = parsed
		hash = h
		return err
	})
	return tv, hash, err
}

func (s *Service) loadLiveCallerToken(ctx context.Context, caller Caller) (contract.TokenView, bool) {
	snap := caller.Token()
	if snap == nil {
		return contract.TokenView{}, false
	}
	if s.db == nil {
		return *snap, true
	}
	tv, dbHash, err := s.readTokenBy(ctx, "id", snap.ID)
	return tv, err == nil && (caller.tokenHash == "" || dbHash == caller.tokenHash)
}

func (s *Service) AuthenticateToken(ctx context.Context, plaintext string) (Caller, error) {
	if plaintext = strings.TrimSpace(plaintext); !strings.HasPrefix(plaintext, TokenPrefix) {
		return AnonymousCaller(), unauthErr("invalid agent token format", `run "workbench auth login" to mint a valid token`)
	}
	hash := hashToken(plaintext)
	tv, _, err := s.readTokenBy(ctx, "token_hash", hash)
	if errors.Is(err, sql.ErrNoRows) {
		return AnonymousCaller(), unauthErr("unknown agent token", `run "workbench auth login" to authenticate`)
	}
	if err != nil {
		return AnonymousCaller(), err
	}
	if tv.RevokedAt != nil {
		_ = s.recordTokenAudit(ctx, tv.ID, "auth", "auth.authenticate", nil, contract.DecisionDeny, false)
		return AnonymousCaller(), unauthErr("agent token has been revoked", `run "workbench auth login" to obtain a new token`)
	}
	if !time.Now().UTC().Before(tv.ExpiresAt) {
		_ = s.recordTokenAudit(ctx, tv.ID, "auth", "auth.authenticate", nil, contract.DecisionDeny, false)
		return AnonymousCaller(), unauthErr("agent token has expired", `run "workbench auth login" to renew authentication`)
	}
	return Caller{kind: "token", token: &tv, tokenHash: hash}, nil
}

func (s *Service) ViewToken(ctx context.Context, tokenID string) (contract.TokenView, error) {
	tv, _, err := s.readTokenBy(ctx, "id", tokenID)
	if errors.Is(err, sql.ErrNoRows) {
		return contract.TokenView{}, diag.NewFault(contract.ErrNotFound, fmt.Sprintf("token %s not found", tokenID), map[string]any{"id": tokenID})
	}
	return tv, err
}

func (s *Service) ListTokens(ctx context.Context) ([]contract.TokenView, error) {
	out := make([]contract.TokenView, 0)
	return out, s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		rows, err := q.QueryContext(ctx, `SELECT `+selectTokenCols+` FROM agent_tokens ORDER BY created_at DESC`)
		if err != nil {
			return err
		}
		base := make([]contract.TokenView, 0)
		for rows.Next() {
			tv, _, err := scanTokenRow(rows)
			if err != nil {
				_ = rows.Close()
				return err
			}
			base = append(base, tv)
		}
		if err := cmp.Or(rows.Err(), rows.Close()); err != nil {
			_ = rows.Close()
			return err
		}
		for i := range base {
			if base[i].Resources, err = loadTokenResources(ctx, q, base[i].ID); err != nil {
				return err
			}
		}
		out = base
		return nil
	})
}

func (s *Service) EditToken(ctx context.Context, req EditTokenReq) (contract.TokenView, error) {
	cur, err := s.ViewToken(ctx, req.ID)
	if err != nil {
		return contract.TokenView{}, err
	}
	if cur.RevokedAt != nil {
		return contract.TokenView{}, diag.NewFault(contract.ErrConflict, "cannot edit a revoked token", map[string]any{"id": req.ID})
	}
	if req.Name != nil && strings.TrimSpace(*req.Name) != "" {
		cur.Name = strings.TrimSpace(*req.Name)
	}
	if req.Note != nil {
		cur.Note = *req.Note
	}
	if req.OwnerLevel != nil {
		cur.OwnerLevel = *req.OwnerLevel
	}
	if req.Scope != nil && *req.Scope != "" {
		cur.Scope = *req.Scope
	}
	maps.Copy(cur.Permissions, req.Perms)
	if req.Images != nil && *req.Images != "" {
		cur.Images = *req.Images
	}
	if req.ExpiresIn != nil {
		if cur.ExpiresAt, err = s.resolveExpiry(req.ExpiresIn); err != nil {
			return contract.TokenView{}, err
		}
	}
	grant := normalizeGrant(contract.GrantSpec{OwnerLevel: cur.OwnerLevel, Scope: cur.Scope, Permissions: cur.Permissions, Images: cur.Images})
	permBytes, err := json.Marshal(grant.Permissions)
	if err != nil {
		return contract.TokenView{}, err
	}
	if err := s.work.Change(ctx, func(c *work.Change) error {
		_, err := c.Tx().ExecContext(ctx, `UPDATE agent_tokens SET name = ?, note = ?, owner_level = ?, scope = ?, permissions_json = ?, images = ?, expires_at = ? WHERE id = ?`,
			cur.Name, cur.Note, boolToInt(grant.OwnerLevel), string(grant.Scope), string(permBytes), string(grant.Images), formatTS(cur.ExpiresAt), cur.ID)
		return err
	}); err != nil {
		return contract.TokenView{}, err
	}
	return s.ViewToken(ctx, req.ID)
}

func (s *Service) RegenerateToken(ctx context.Context, tokenID string, expiresIn *time.Duration) (contract.MintedTokenView, error) {
	cur, err := s.ViewToken(ctx, tokenID)
	if err != nil {
		return contract.MintedTokenView{}, err
	}
	if cur.RevokedAt != nil {
		return contract.MintedTokenView{}, diag.NewFault(contract.ErrConflict, "cannot regenerate a revoked token", map[string]any{"id": tokenID})
	}
	expAt, err := s.resolveExpiry(expiresIn)
	if err != nil {
		return contract.MintedTokenView{}, err
	}
	pt, hash, err := generatePlaintextToken()
	if err != nil {
		return contract.MintedTokenView{}, err
	}
	if err := s.work.Change(ctx, func(c *work.Change) error {
		_, err := c.Tx().ExecContext(ctx, `UPDATE agent_tokens SET token_hash = ?, expires_at = ? WHERE id = ?`, hash, formatTS(expAt), tokenID)
		return err
	}); err != nil {
		return contract.MintedTokenView{}, err
	}
	updated, err := s.ViewToken(ctx, tokenID)
	return contract.MintedTokenView{Token: updated, Plaintext: pt}, err
}

func (s *Service) RevokeToken(ctx context.Context, tokenID string) (contract.TokenView, error) {
	cur, err := s.ViewToken(ctx, tokenID)
	if err != nil || cur.RevokedAt != nil {
		return cur, err
	}
	now := time.Now().UTC()
	if err := s.work.Change(ctx, func(c *work.Change) error {
		_, err := c.Tx().ExecContext(ctx, `UPDATE agent_tokens SET revoked_at = ? WHERE id = ?`, formatTS(now), tokenID)
		return err
	}); err != nil {
		return contract.TokenView{}, err
	}
	return s.ViewToken(ctx, tokenID)
}

func (s *Service) mutateResource(ctx context.Context, tokenID string, ref contract.ResourceRef, query string) (contract.TokenView, error) {
	if _, err := s.ViewToken(ctx, tokenID); err != nil {
		return contract.TokenView{}, err
	}
	if err := s.work.Change(ctx, func(c *work.Change) error {
		_, err := c.Tx().ExecContext(ctx, query, tokenID, string(ref.Kind), ref.ID)
		return err
	}); err != nil {
		return contract.TokenView{}, err
	}
	return s.ViewToken(ctx, tokenID)
}

func (s *Service) AddResource(ctx context.Context, tokenID string, ref contract.ResourceRef) (contract.TokenView, error) {
	if ref.Kind == "" || ref.ID == "" {
		return contract.TokenView{}, diag.NewFault(contract.ErrValidation, "resource kind and id are required", nil)
	}
	return s.mutateResource(ctx, tokenID, ref, `INSERT OR IGNORE INTO agent_token_resources (token_id, resource_kind, resource_id) VALUES (?, ?, ?)`)
}

func (s *Service) RemoveResource(ctx context.Context, tokenID string, ref contract.ResourceRef) (contract.TokenView, error) {
	return s.mutateResource(ctx, tokenID, ref, `DELETE FROM agent_token_resources WHERE token_id = ? AND resource_kind = ? AND resource_id = ?`)
}
