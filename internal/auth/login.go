package auth

import (
	"context"
	"crypto/rand"
	"fmt"
	"sort"
	"strings"
	"time"

	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
)

// 32-character unambiguous alphabet strictly excluding 0, O, 1, I.
const userCodeAlphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"

type loginEntry struct {
	req       contract.PendingLoginRequest
	state     contract.LoginPollState
	tokenID   string
	plaintext string
}

func generateUserCode() (string, error) {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	var chars [9]byte
	for i := 0; i < 4; i++ {
		chars[i] = userCodeAlphabet[int(b[i])&31]
	}
	chars[4] = '-'
	for i := 0; i < 4; i++ {
		chars[5+i] = userCodeAlphabet[int(b[4+i])&31]
	}
	return string(chars[:]), nil
}

func normalizeUserCode(s string) string {
	return strings.ToUpper(strings.TrimSpace(s))
}

func (s *Service) loginTTL() time.Duration {
	if s.cfg != nil && s.cfg.Tuning().Auth.Login.RequestTtl > 0 {
		return s.cfg.Tuning().Auth.Login.RequestTtl
	}
	return 10 * time.Minute
}

func (s *Service) StartLogin(ctx context.Context, clientName string, requested contract.GrantSpec) (contract.LoginStartOutput, error) {
	return s.startDeviceFlow(ctx, clientName, "", normalizeGrant(requested))
}

func (s *Service) StartRefresh(ctx context.Context, caller Caller, clientName string, addGrant contract.GrantSpec) (contract.LoginStartOutput, error) {
	if caller.Kind() != "token" || caller.Token() == nil {
		return contract.LoginStartOutput{}, diag.NewFault(contract.ErrUnauthorized, "token caller required to refresh permissions", nil)
	}
	cur := caller.Token()
	merged := mergeGrants(contract.GrantSpec{
		OwnerLevel:  cur.OwnerLevel,
		Scope:       cur.Scope,
		Permissions: cur.Permissions,
		Images:      cur.Images,
		Resources:   cur.Resources,
	}, addGrant)
	if clientName == "" {
		clientName = cur.Name
	}
	return s.startDeviceFlow(ctx, clientName, cur.ID, merged)
}

func mergeGrants(base, add contract.GrantSpec) contract.GrantSpec {
	out := normalizeGrant(base)
	if add.OwnerLevel {
		out.OwnerLevel = true
		return normalizeGrant(out)
	}
	switch {
	case add.Scope == contract.ScopeAll || base.Scope == contract.ScopeAll:
		out.Scope = contract.ScopeAll
	case add.Scope == contract.ScopeSelected || base.Scope == contract.ScopeSelected:
		out.Scope = contract.ScopeSelected
	case add.Scope != "":
		out.Scope = add.Scope
	}
	if add.Images.Rank() > out.Images.Rank() {
		out.Images = add.Images
	}
	for _, area := range contract.AllPermissionAreas {
		if add.Permissions != nil {
			if lvl := add.Permissions[area]; lvl.Rank() > out.Permissions[area].Rank() {
				out.Permissions[area] = lvl
			}
		}
	}
	out.Resources = dedupResources(append(append([]contract.ResourceRef(nil), base.Resources...), add.Resources...))
	return normalizeGrant(out)
}

func (s *Service) startDeviceFlow(ctx context.Context, clientName, refreshTokenID string, grant contract.GrantSpec) (contract.LoginStartOutput, error) {
	clientName = strings.TrimSpace(clientName)
	if clientName == "" {
		clientName = "workbench-cli"
	}
	code, err := generateUserCode()
	if err != nil {
		return contract.LoginStartOutput{}, err
	}
	now := time.Now().UTC()
	exp := now.Add(s.loginTTL())
	reqID := newID("lgn")

	pending := contract.PendingLoginRequest{
		RequestID:      reqID,
		UserCode:       code,
		ClientName:     clientName,
		RefreshTokenID: refreshTokenID,
		Requested:      grant,
		CreatedAt:      now,
		ExpiresAt:      exp,
	}

	s.loginMu.Lock()
	s.pruneOldLoginsLocked(now)
	s.logins[reqID] = &loginEntry{
		req:   pending,
		state: contract.LoginPending,
	}
	s.loginMu.Unlock()

	if s.work != nil {
		s.work.Publish(ctx, contract.StagedEvent{
			Event:       contract.EventLoginRequested{Request: pending},
			Domains:     []string{"auth"},
			Sensitivity: contract.SensOwnerOnly,
		})
	}

	return contract.LoginStartOutput{
		RequestID: reqID,
		UserCode:  code,
		ExpiresAt: exp,
	}, nil
}

func (s *Service) pruneOldLoginsLocked(now time.Time) {
	for id, entry := range s.logins {
		if entry.state == contract.LoginPending && !now.Before(entry.req.ExpiresAt) {
			entry.state = contract.LoginExpired
		}
		if now.Sub(entry.req.ExpiresAt) > 30*time.Minute {
			delete(s.logins, id)
		}
	}
}

func (s *Service) findLoginLocked(idOrCode string) (*loginEntry, bool) {
	if e, ok := s.logins[idOrCode]; ok {
		return e, true
	}
	norm := normalizeUserCode(idOrCode)
	for _, e := range s.logins {
		if e.req.UserCode == norm {
			return e, true
		}
	}
	return nil, false
}

func (s *Service) PollLogin(_ context.Context, requestID string) (contract.LoginPollOutput, error) {
	now := time.Now().UTC()
	s.loginMu.Lock()
	defer s.loginMu.Unlock()

	entry, ok := s.logins[requestID]
	if !ok {
		return contract.LoginPollOutput{}, diag.NewFault(contract.ErrNotFound, "login request not found", map[string]any{"requestId": requestID})
	}
	if entry.state == contract.LoginPending && !now.Before(entry.req.ExpiresAt) {
		entry.state = contract.LoginExpired
	}
	out := contract.LoginPollOutput{
		State:   entry.state,
		TokenID: entry.tokenID,
	}
	if entry.state == contract.LoginApproved && entry.plaintext != "" {
		out.Plaintext = entry.plaintext
		entry.plaintext = ""
	}
	return out, nil
}

func (s *Service) ListPendingLogins(_ context.Context) ([]contract.PendingLoginRequest, error) {
	now := time.Now().UTC()
	s.loginMu.Lock()
	defer s.loginMu.Unlock()

	s.pruneOldLoginsLocked(now)
	out := []contract.PendingLoginRequest{}
	for _, entry := range s.logins {
		if entry.state == contract.LoginPending {
			out = append(out, entry.req)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].CreatedAt.Before(out[j].CreatedAt)
	})
	return out, nil
}

func (s *Service) ApproveLogin(ctx context.Context, requestIDOrCode string, overrideGrant *contract.GrantSpec, expiresIn *time.Duration) (contract.TokenView, error) {
	now := time.Now().UTC()
	s.loginMu.Lock()
	entry, ok := s.findLoginLocked(requestIDOrCode)
	if !ok {
		s.loginMu.Unlock()
		return contract.TokenView{}, diag.NewFault(contract.ErrNotFound, fmt.Sprintf("login request %q not found", requestIDOrCode), nil)
	}
	if entry.state == contract.LoginPending && !now.Before(entry.req.ExpiresAt) {
		entry.state = contract.LoginExpired
	}
	if entry.state != contract.LoginPending {
		st := entry.state
		s.loginMu.Unlock()
		return contract.TokenView{}, diag.NewFault(contract.ErrConflict, fmt.Sprintf("login request is %s", st), map[string]any{"state": string(st)})
	}
	reqCopy := entry.req
	s.loginMu.Unlock()

	finalGrant := reqCopy.Requested
	if overrideGrant != nil {
		finalGrant = normalizeGrant(*overrideGrant)
	}

	minted, err := s.CreateToken(ctx, CreateTokenReq{
		Name:      reqCopy.ClientName,
		Note:      "Approved via device login " + reqCopy.UserCode,
		Grant:     finalGrant,
		ExpiresIn: expiresIn,
	})
	if err != nil {
		return contract.TokenView{}, err
	}

	if reqCopy.RefreshTokenID != "" {
		_, _ = s.RevokeToken(ctx, reqCopy.RefreshTokenID)
	}

	s.loginMu.Lock()
	if cur, exists := s.logins[reqCopy.RequestID]; exists && cur.state == contract.LoginPending {
		cur.state = contract.LoginApproved
		cur.tokenID = minted.Token.ID
		cur.plaintext = minted.Plaintext
	}
	s.loginMu.Unlock()

	return minted.Token, nil
}

func (s *Service) DenyLogin(_ context.Context, requestIDOrCode string) error {
	now := time.Now().UTC()
	s.loginMu.Lock()
	defer s.loginMu.Unlock()

	entry, ok := s.findLoginLocked(requestIDOrCode)
	if !ok {
		return diag.NewFault(contract.ErrNotFound, fmt.Sprintf("login request %q not found", requestIDOrCode), nil)
	}
	if entry.state == contract.LoginPending && !now.Before(entry.req.ExpiresAt) {
		entry.state = contract.LoginExpired
	}
	if entry.state != contract.LoginPending {
		return diag.NewFault(contract.ErrConflict, fmt.Sprintf("login request is already %s", entry.state), map[string]any{"state": string(entry.state)})
	}
	entry.state = contract.LoginDenied
	entry.plaintext = ""
	return nil
}
