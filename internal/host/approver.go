package host

import (
	"bufio"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"context"
	"fmt"
	"io"
	"strings"
)

func (h *Host) StartTerminalApprover(ctx context.Context, stdin io.Reader, stdout io.Writer) <-chan struct{} {
	done := make(chan struct{})
	evCh, err := h.Catalog().Subscribe(ctx, auth.OwnerCaller(), "ui", 1)
	if err != nil {
		close(done)
		return done
	}
	linesCh := make(chan string, 16)
	eofCh := make(chan struct{})
	go func() {
		for sc := bufio.NewScanner(stdin); sc.Scan(); {
			select {
			case linesCh <- sc.Text():
			case <-ctx.Done():
				return
			}
		}
		close(eofCh)
	}()
	go func() {
		defer close(done)
		stdinClosed := false
		for {
			select {
			case <-ctx.Done():
				return
			case ev, ok := <-evCh:
				if !ok {
					return
				}
				lr, isLogin := ev.Event.(contract.EventLoginRequested)
				if !isLogin || stdinClosed {
					continue
				}
				req, scopeDesc := lr.Request, string(lr.Request.Requested.Scope)
				if req.Requested.OwnerLevel {
					scopeDesc = "OWNER"
				}
				_, _ = fmt.Fprintf(stdout, "Login request [%s] from %q (access=%s). Approve? [y/N]: ", req.UserCode, req.ClientName, scopeDesc)
				select {
				case <-ctx.Done():
					return
				case <-eofCh:
					stdinClosed = true
				case answer := <-linesCh:
					if ans := strings.ToLower(strings.TrimSpace(answer)); ans == "y" || ans == "yes" {
						if _, err := h.Auth().ApproveLogin(ctx, req.RequestID, nil, nil); err == nil {
							_, _ = fmt.Fprintf(stdout, "Approved [%s].\n", req.UserCode)
						}
					} else {
						_ = h.Auth().DenyLogin(ctx, req.RequestID)
						_, _ = fmt.Fprintf(stdout, "Denied [%s].\n", req.UserCode)
					}
				}
			}
		}
	}()
	return done
}
