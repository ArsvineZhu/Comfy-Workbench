package auth

import (
	"cmp"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"context"
	"crypto/rand"
	"fmt"
	"slices"
	"strings"
	"time"
)

const userCodeAlphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"

type loginEntry struct {
	req                contract.PendingLoginRequest
	state              contract.LoginPollState
	tokenID, plaintext string
}

func generateUserCode() (string, error) {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	var chars [9]byte
	for i := range 4 {
		chars[i], chars[5+i] = userCodeAlphabet[int(b[i])&31], userCodeAlphabet[int(b[4+i])&31]
	}
	chars[4] = '-'
	return string(chars[:]), nil
}

func (s *Service) StartLogin(ctx context.Context, clientName string, requested contract.GrantSpec) (contract.LoginStartOutput, error) {
	return s.startDeviceFlow(ctx, clientName, "", normalizeGrant(requested))
}

func (s *Service) StartRefresh(ctx context.Context, caller Caller, clientName string, addGrant contract.GrantSpec) (contract.LoginStartOutput, error) {
	if caller.Kind() != "token" || caller.Token() == nil {
		return contract.LoginStartOutput{}, diag.NewFault(contract.ErrUnauthorized, "token caller required to refresh permissions", nil)
	}
	cur, ok := s.loadLiveCallerToken(ctx, caller)
	if !ok || cur.RevokedAt != nil || !time.Now().UTC().Before(cur.ExpiresAt) {
		return contract.LoginStartOutput{}, diag.NewFault(contract.ErrUnauthorized, "token is revoked or expired", nil)
	}
	merged := mergeGrants(contract.GrantSpec{OwnerLevel: cur.OwnerLevel, Scope: cur.Scope, Permissions: cur.Permissions, Images: cur.Images, Resources: cur.Resources}, addGrant)
	return s.startDeviceFlow(ctx, cmp.Or(clientName, cur.Name), cur.ID, merged)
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
		if add.Permissions != nil && add.Permissions[area].Rank() > out.Permissions[area].Rank() {
			out.Permissions[area] = add.Permissions[area]
		}
	}
	out.Resources = dedupResources(append(slices.Clone(base.Resources), add.Resources...))
	return normalizeGrant(out)
}

func (s *Service) startDeviceFlow(ctx context.Context, clientName, refreshTokenID string, grant contract.GrantSpec) (contract.LoginStartOutput, error) {
	code, err := generateUserCode()
	if err != nil {
		return contract.LoginStartOutput{}, err
	}
	ttl := 10 * time.Minute
	if s.cfg != nil && s.cfg.Tuning().Auth.Login.RequestTtl > 0 {
		ttl = s.cfg.Tuning().Auth.Login.RequestTtl
	}
	now := time.Now().UTC()
	reqID := newID("lgn")
	exp := now.Add(ttl)
	pending := contract.PendingLoginRequest{RequestID: reqID, UserCode: code, ClientName: cmp.Or(strings.TrimSpace(clientName), "workbench-cli"), RefreshTokenID: refreshTokenID, Requested: grant, CreatedAt: now, ExpiresAt: exp}
	s.loginMu.Lock()
	s.pruneOldLoginsLocked(now)
	s.logins[reqID] = &loginEntry{req: pending, state: contract.LoginPending}
	s.loginMu.Unlock()
	if s.work != nil {
		s.work.Publish(ctx, contract.StagedEvent{Event: contract.EventLoginRequested{Request: pending}, Domains: []string{"auth"}, Sensitivity: contract.SensOwnerOnly})
	}
	return contract.LoginStartOutput{RequestID: reqID, UserCode: code, ExpiresAt: exp}, nil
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

func (s *Service) requirePendingLocked(idOrCode string) (*loginEntry, error) {
	entry, ok := s.logins[idOrCode]
	if !ok {
		norm := strings.ToUpper(strings.TrimSpace(idOrCode))
		for _, e := range s.logins {
			if e.req.UserCode == norm {
				entry = e
				ok = true
				break
			}
		}
	}
	if !ok {
		return nil, diag.NewFault(contract.ErrNotFound, fmt.Sprintf("login request %q not found", idOrCode), nil)
	}
	if entry.state == contract.LoginPending && !time.Now().UTC().Before(entry.req.ExpiresAt) {
		entry.state = contract.LoginExpired
	}
	if entry.state != contract.LoginPending {
		return nil, diag.NewFault(contract.ErrConflict, fmt.Sprintf("login request is %s", entry.state), map[string]any{"state": string(entry.state)})
	}
	return entry, nil
}

func (s *Service) PollLogin(_ context.Context, requestID string) (contract.LoginPollOutput, error) {
	s.loginMu.Lock()
	defer s.loginMu.Unlock()
	entry, ok := s.logins[requestID]
	if !ok {
		return contract.LoginPollOutput{}, diag.NewFault(contract.ErrNotFound, "login request not found", map[string]any{"requestId": requestID})
	}
	if entry.state == contract.LoginPending && !time.Now().UTC().Before(entry.req.ExpiresAt) {
		entry.state = contract.LoginExpired
	}
	out := contract.LoginPollOutput{State: entry.state, TokenID: entry.tokenID}
	if entry.state == contract.LoginApproved && entry.plaintext != "" {
		out.Plaintext = entry.plaintext
		entry.plaintext = ""
	}
	return out, nil
}

func (s *Service) ListPendingLogins(_ context.Context) ([]contract.PendingLoginRequest, error) {
	s.loginMu.Lock()
	defer s.loginMu.Unlock()
	s.pruneOldLoginsLocked(time.Now().UTC())
	out := make([]contract.PendingLoginRequest, 0)
	for _, entry := range s.logins {
		if entry.state == contract.LoginPending {
			out = append(out, entry.req)
		}
	}
	slices.SortFunc(out, func(a, b contract.PendingLoginRequest) int { return a.CreatedAt.Compare(b.CreatedAt) })
	return out, nil
}

func (s *Service) ApproveLogin(ctx context.Context, requestIDOrCode string, overrideGrant *contract.GrantSpec, expiresIn *time.Duration) (contract.TokenView, error) {
	s.loginMu.Lock()
	entry, err := s.requirePendingLocked(requestIDOrCode)
	if err != nil {
		s.loginMu.Unlock()
		return contract.TokenView{}, err
	}
	reqCopy := entry.req
	s.loginMu.Unlock()
	finalGrant := reqCopy.Requested
	if overrideGrant != nil {
		finalGrant = normalizeGrant(*overrideGrant)
	}
	minted, err := s.CreateToken(ctx, CreateTokenReq{Name: reqCopy.ClientName, Note: "Approved via device login " + reqCopy.UserCode, Grant: finalGrant, ExpiresIn: expiresIn})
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
	s.loginMu.Lock()
	defer s.loginMu.Unlock()
	entry, err := s.requirePendingLocked(requestIDOrCode)
	if err == nil {
		entry.state = contract.LoginDenied
		entry.plaintext = ""
	}
	return err
}
