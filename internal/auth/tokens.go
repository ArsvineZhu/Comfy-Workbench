package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
)

const TokenPrefix = "cw_ag_"

type ProposalExecutor func(ctx context.Context, op string, rawInput json.RawMessage) error

type Service struct {
	db     *store.DB
	work   *work.Engine
	stream *diag.Stream
	cfg    *config.Handle

	loginMu sync.Mutex
	logins  map[string]*loginEntry

	snapMu       sync.RWMutex
	snapshotters map[contract.ResourceKind]Snapshotter
	mergeExec    ProposalExecutor

	watchCancel context.CancelFunc
}

func New(db *store.DB, workEngine *work.Engine, stream *diag.Stream, cfg *config.Handle) *Service {
	watchCtx, watchCancel := context.WithCancel(context.Background())
	s := &Service{
		db:           db,
		work:         workEngine,
		stream:       stream,
		cfg:          cfg,
		logins:       map[string]*loginEntry{},
		snapshotters: map[contract.ResourceKind]Snapshotter{},
		watchCancel:  watchCancel,
	}
	if workEngine != nil {
		workEngine.Watch(watchCtx, s.handleEvent)
	}
	return s
}

func (s *Service) BindProposalExecutor(fn ProposalExecutor) {
	s.snapMu.Lock()
	defer s.snapMu.Unlock()
	s.mergeExec = fn
}

func (s *Service) Close() {
	s.watchCancel()
}

func (s *Service) handleEvent(ev contract.TaggedEvent) {
	if del, ok := ev.Event.(contract.EventResourceDeleted); ok && s.work != nil {
		_ = s.work.Change(context.Background(), func(c *work.Change) error {
			_, err := c.Tx().ExecContext(context.Background(), `
				DELETE FROM agent_token_resources
				WHERE resource_kind = ? AND resource_id = ?`,
				string(del.Resource.Kind), del.Resource.ID)
			return err
		})
	}
}

type Caller struct {
	kind  string // "owner" | "token" | "anonymous"
	token *contract.TokenView
}

func OwnerCaller() Caller {
	return Caller{kind: "owner"}
}

func AnonymousCaller() Caller {
	return Caller{kind: "anonymous"}
}

func (c Caller) Kind() string {
	if c.kind == "" {
		return "anonymous"
	}
	return c.kind
}

func (c Caller) Token() *contract.TokenView {
	return c.token
}

func (c Caller) View() contract.CallerView {
	switch c.kind {
	case "owner":
		perms := make(map[contract.PermissionArea]contract.PermissionLevel, len(contract.AllPermissionAreas))
		for _, a := range contract.AllPermissionAreas {
			perms[a] = contract.PermWrite
		}
		return contract.CallerView{
			Kind:        "owner",
			OwnerLevel:  true,
			Scope:       contract.ScopeAll,
			Permissions: perms,
			Images:      contract.ImgAllImages,
		}
	case "token":
		if c.token == nil {
			return contract.CallerView{Kind: "anonymous"}
		}
		exp := c.token.ExpiresAt
		return contract.CallerView{
			Kind:        "token",
			TokenID:     c.token.ID,
			Name:        c.token.Name,
			OwnerLevel:  c.token.OwnerLevel,
			Scope:       c.token.Scope,
			Permissions: c.token.Permissions,
			Images:      c.token.Images,
			ExpiresAt:   &exp,
		}
	default:
		return contract.CallerView{
			Kind:       "anonymous",
			OwnerLevel: false,
		}
	}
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

func formatTS(t time.Time) string {
	return t.UTC().Format(time.RFC3339Nano)
}

func parseTS(s string) time.Time {
	t, _ := time.Parse(time.RFC3339Nano, s)
	return t
}

func normalizeGrant(g contract.GrantSpec) contract.GrantSpec {
	out := g
	if out.OwnerLevel {
		out.Scope = contract.ScopeAll
		out.Images = contract.ImgAllImages
		out.Permissions = make(map[contract.PermissionArea]contract.PermissionLevel, len(contract.AllPermissionAreas))
		for _, a := range contract.AllPermissionAreas {
			out.Permissions[a] = contract.PermWrite
		}
		return out
	}
	if out.Scope == "" {
		out.Scope = contract.ScopeSelected
	}
	if out.Images == "" {
		out.Images = contract.ImgMetadataOnly
	}
	perms := make(map[contract.PermissionArea]contract.PermissionLevel, len(contract.AllPermissionAreas))
	for _, a := range contract.AllPermissionAreas {
		lvl := contract.PermNone
		if g.Permissions != nil {
			if v, ok := g.Permissions[a]; ok && (v == contract.PermRead || v == contract.PermWrite) {
				lvl = v
			}
		}
		perms[a] = lvl
	}
	out.Permissions = perms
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
	dur := defExp
	if requested != nil {
		if *requested <= 0 {
			return time.Time{}, diag.NewFault(contract.ErrValidation, "token expiry duration must be positive", nil)
		}
		if *requested > maxExp {
			return time.Time{}, diag.NewFault(contract.ErrValidation, fmt.Sprintf("token expiry %s exceeds max allowed %s", *requested, maxExp), nil)
		}
		dur = *requested
	}
	if dur > maxExp {
		dur = maxExp
	}
	return time.Now().UTC().Add(dur), nil
}

type CreateTokenReq struct {
	Name      string
	Note      string
	Grant     contract.GrantSpec
	ExpiresIn *time.Duration
}

type EditTokenReq struct {
	ID         string
	Name       *string
	Note       *string
	OwnerLevel *bool
	Scope      *contract.ResourceScope
	Perms      map[contract.PermissionArea]contract.PermissionLevel
	Images     *contract.ImageLevel
	ExpiresIn  *time.Duration
}

func (s *Service) CreateToken(ctx context.Context, req CreateTokenReq) (contract.MintedTokenView, error) {
	name := strings.TrimSpace(req.Name)
	if name == "" {
		name = "agent-token"
	}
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

	ownerInt := 0
	if grant.OwnerLevel {
		ownerInt = 1
	}

	dedupRes := dedupResources(grant.Resources)

	err = s.work.Change(ctx, func(c *work.Change) error {
		_, err := c.Tx().ExecContext(ctx, `
			INSERT INTO agent_tokens (
				id, name, note, token_hash, owner_level, scope,
				permissions_json, images, created_at, expires_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			id, name, req.Note, hash, ownerInt, string(grant.Scope),
			string(permBytes), string(grant.Images), formatTS(now), formatTS(expAt),
		)
		if err != nil {
			return err
		}
		for _, r := range dedupRes {
			if _, err := c.Tx().ExecContext(ctx, `
				INSERT OR IGNORE INTO agent_token_resources (token_id, resource_kind, resource_id)
				VALUES (?, ?, ?)`, id, string(r.Kind), r.ID); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return contract.MintedTokenView{}, err
	}

	tv := contract.TokenView{
		ID:          id,
		Name:        name,
		Note:        req.Note,
		OwnerLevel:  grant.OwnerLevel,
		Scope:       grant.Scope,
		Permissions: grant.Permissions,
		Images:      grant.Images,
		Resources:   dedupRes,
		CreatedAt:   now,
		ExpiresAt:   expAt,
	}
	return contract.MintedTokenView{
		Token:     tv,
		Plaintext: pt,
	}, nil
}

func dedupResources(in []contract.ResourceRef) []contract.ResourceRef {
	seen := map[contract.ResourceRef]bool{}
	out := make([]contract.ResourceRef, 0, len(in))
	for _, r := range in {
		if r.Kind == "" || r.ID == "" || seen[r] {
			continue
		}
		seen[r] = true
		out = append(out, r)
	}
	return out
}

func scanTokenRow(scanner interface{ Scan(dest ...any) error }) (contract.TokenView, error) {
	var (
		tv                     contract.TokenView
		ownerInt               int
		scopeStr, permJSON     string
		imgStr                 string
		createdStr, expiresStr string
		lastUsedStr, revStr    sql.NullString
	)
	err := scanner.Scan(
		&tv.ID, &tv.Name, &tv.Note, &ownerInt, &scopeStr,
		&permJSON, &imgStr, &createdStr, &expiresStr, &lastUsedStr, &revStr,
	)
	if err != nil {
		return contract.TokenView{}, err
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
	if lastUsedStr.Valid && lastUsedStr.String != "" {
		ts := parseTS(lastUsedStr.String)
		tv.LastUsedAt = &ts
	}
	if revStr.Valid && revStr.String != "" {
		ts := parseTS(revStr.String)
		tv.RevokedAt = &ts
	}
	tv.Resources = []contract.ResourceRef{}
	return tv, nil
}

const selectTokenCols = `
	id, name, note, owner_level, scope,
	permissions_json, images, created_at, expires_at, last_used_at, revoked_at
`

func loadTokenResources(ctx context.Context, q store.Querier, tokenID string) ([]contract.ResourceRef, error) {
	rows, err := q.QueryContext(ctx, `
		SELECT resource_kind, resource_id
		FROM agent_token_resources
		WHERE token_id = ?
		ORDER BY resource_kind ASC, resource_id ASC`, tokenID)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := []contract.ResourceRef{}
	for rows.Next() {
		var k, id string
		if err := rows.Scan(&k, &id); err != nil {
			return nil, err
		}
		out = append(out, contract.ResourceRef{Kind: contract.ResourceKind(k), ID: id})
	}
	return out, rows.Err()
}

func (s *Service) AuthenticateToken(ctx context.Context, plaintext string) (Caller, error) {
	plaintext = strings.TrimSpace(plaintext)
	if !strings.HasPrefix(plaintext, TokenPrefix) {
		return AnonymousCaller(), diag.WithSuggestion(
			diag.NewFault(contract.ErrUnauthorized, "invalid agent token format", nil),
			"", `run "workbench auth login" to mint a valid token`, false,
		)
	}
	hash := hashToken(plaintext)
	var tv contract.TokenView
	err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		row := q.QueryRowContext(ctx, `SELECT `+selectTokenCols+` FROM agent_tokens WHERE token_hash = ?`, hash)
		parsed, err := scanTokenRow(row)
		if errors.Is(err, sql.ErrNoRows) {
			return diag.WithSuggestion(
				diag.NewFault(contract.ErrUnauthorized, "unknown agent token", nil),
				"", `run "workbench auth login" to authenticate`, false,
			)
		}
		if err != nil {
			return err
		}
		res, err := loadTokenResources(ctx, q, parsed.ID)
		if err != nil {
			return err
		}
		parsed.Resources = res
		tv = parsed
		return nil
	})
	if err != nil {
		return AnonymousCaller(), err
	}
	if tv.RevokedAt != nil {
		return AnonymousCaller(), diag.WithSuggestion(
			diag.NewFault(contract.ErrUnauthorized, "agent token has been revoked", nil),
			"", `run "workbench auth login" to obtain a new token`, false,
		)
	}
	if !time.Now().UTC().Before(tv.ExpiresAt) {
		return AnonymousCaller(), diag.WithSuggestion(
			diag.NewFault(contract.ErrUnauthorized, "agent token has expired", nil),
			"", `run "workbench auth login" to renew authentication`, false,
		)
	}
	return Caller{kind: "token", token: &tv}, nil
}

func (s *Service) ViewToken(ctx context.Context, tokenID string) (contract.TokenView, error) {
	var tv contract.TokenView
	err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		row := q.QueryRowContext(ctx, `SELECT `+selectTokenCols+` FROM agent_tokens WHERE id = ?`, tokenID)
		parsed, err := scanTokenRow(row)
		if errors.Is(err, sql.ErrNoRows) {
			return diag.NewFault(contract.ErrNotFound, fmt.Sprintf("token %s not found", tokenID), map[string]any{"id": tokenID})
		}
		if err != nil {
			return err
		}
		res, err := loadTokenResources(ctx, q, parsed.ID)
		if err != nil {
			return err
		}
		parsed.Resources = res
		tv = parsed
		return nil
	})
	return tv, err
}

func (s *Service) ListTokens(ctx context.Context) ([]contract.TokenView, error) {
	var out []contract.TokenView
	err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		rows, err := q.QueryContext(ctx, `SELECT `+selectTokenCols+` FROM agent_tokens ORDER BY created_at DESC`)
		if err != nil {
			return err
		}
		var base []contract.TokenView
		for rows.Next() {
			tv, scanErr := scanTokenRow(rows)
			if scanErr != nil {
				_ = rows.Close()
				return scanErr
			}
			base = append(base, tv)
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return err
		}
		if err := rows.Close(); err != nil {
			return err
		}
		for i := range base {
			res, err := loadTokenResources(ctx, q, base[i].ID)
			if err != nil {
				return err
			}
			base[i].Resources = res
		}
		out = base
		return nil
	})
	if out == nil {
		out = []contract.TokenView{}
	}
	return out, err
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
	if req.Perms != nil {
		for k, v := range req.Perms {
			cur.Permissions[k] = v
		}
	}
	if req.Images != nil && *req.Images != "" {
		cur.Images = *req.Images
	}
	if req.ExpiresIn != nil {
		expAt, err := s.resolveExpiry(req.ExpiresIn)
		if err != nil {
			return contract.TokenView{}, err
		}
		cur.ExpiresAt = expAt
	}

	grant := normalizeGrant(contract.GrantSpec{
		OwnerLevel:  cur.OwnerLevel,
		Scope:       cur.Scope,
		Permissions: cur.Permissions,
		Images:      cur.Images,
	})
	cur.OwnerLevel = grant.OwnerLevel
	cur.Scope = grant.Scope
	cur.Permissions = grant.Permissions
	cur.Images = grant.Images

	permBytes, err := json.Marshal(cur.Permissions)
	if err != nil {
		return contract.TokenView{}, err
	}
	ownerInt := 0
	if cur.OwnerLevel {
		ownerInt = 1
	}

	err = s.work.Change(ctx, func(c *work.Change) error {
		_, err := c.Tx().ExecContext(ctx, `
			UPDATE agent_tokens
			SET name = ?, note = ?, owner_level = ?, scope = ?, permissions_json = ?, images = ?, expires_at = ?
			WHERE id = ?`,
			cur.Name, cur.Note, ownerInt, string(cur.Scope), string(permBytes), string(cur.Images), formatTS(cur.ExpiresAt), cur.ID,
		)
		return err
	})
	if err != nil {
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
	err = s.work.Change(ctx, func(c *work.Change) error {
		_, err := c.Tx().ExecContext(ctx, `
			UPDATE agent_tokens SET token_hash = ?, expires_at = ? WHERE id = ?`,
			hash, formatTS(expAt), tokenID)
		return err
	})
	if err != nil {
		return contract.MintedTokenView{}, err
	}
	updated, err := s.ViewToken(ctx, tokenID)
	if err != nil {
		return contract.MintedTokenView{}, err
	}
	return contract.MintedTokenView{
		Token:     updated,
		Plaintext: pt,
	}, nil
}

func (s *Service) RevokeToken(ctx context.Context, tokenID string) (contract.TokenView, error) {
	cur, err := s.ViewToken(ctx, tokenID)
	if err != nil {
		return contract.TokenView{}, err
	}
	if cur.RevokedAt != nil {
		return cur, nil
	}
	now := time.Now().UTC()
	err = s.work.Change(ctx, func(c *work.Change) error {
		_, err := c.Tx().ExecContext(ctx, `UPDATE agent_tokens SET revoked_at = ? WHERE id = ?`, formatTS(now), tokenID)
		return err
	})
	if err != nil {
		return contract.TokenView{}, err
	}
	return s.ViewToken(ctx, tokenID)
}

func (s *Service) AddResource(ctx context.Context, tokenID string, ref contract.ResourceRef) (contract.TokenView, error) {
	if ref.Kind == "" || ref.ID == "" {
		return contract.TokenView{}, diag.NewFault(contract.ErrValidation, "resource kind and id are required", nil)
	}
	if _, err := s.ViewToken(ctx, tokenID); err != nil {
		return contract.TokenView{}, err
	}
	err := s.work.Change(ctx, func(c *work.Change) error {
		_, err := c.Tx().ExecContext(ctx, `
			INSERT OR IGNORE INTO agent_token_resources (token_id, resource_kind, resource_id)
			VALUES (?, ?, ?)`, tokenID, string(ref.Kind), ref.ID)
		return err
	})
	if err != nil {
		return contract.TokenView{}, err
	}
	return s.ViewToken(ctx, tokenID)
}

func (s *Service) RemoveResource(ctx context.Context, tokenID string, ref contract.ResourceRef) (contract.TokenView, error) {
	if _, err := s.ViewToken(ctx, tokenID); err != nil {
		return contract.TokenView{}, err
	}
	err := s.work.Change(ctx, func(c *work.Change) error {
		_, err := c.Tx().ExecContext(ctx, `
			DELETE FROM agent_token_resources
			WHERE token_id = ? AND resource_kind = ? AND resource_id = ?`,
			tokenID, string(ref.Kind), ref.ID)
		return err
	})
	if err != nil {
		return contract.TokenView{}, err
	}
	return s.ViewToken(ctx, tokenID)
}
