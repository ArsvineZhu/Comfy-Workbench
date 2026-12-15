package cli

import (
	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/external"
	"context"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"time"

	"github.com/spf13/cobra"
)

func parsePermissionSpecs(specs []string) (map[contract.PermissionArea]contract.PermissionLevel, error) {
	perms := map[contract.PermissionArea]contract.PermissionLevel{}
	for _, sp := range specs {
		areaStr, lvlStr, ok := strings.Cut(strings.TrimSpace(sp), ":")
		if !ok {
			return nil, diag.NewFault(contract.ErrValidation, fmt.Sprintf("invalid permission spec %q (expected <area>:<none|read|write>)", sp), nil)
		}
		area := contract.PermissionArea(areaStr)
		lvl := contract.PermissionLevel(lvlStr)
		if !slices.Contains(contract.AllPermissionAreas, area) {
			return nil, diag.NewFault(contract.ErrValidation, fmt.Sprintf("unknown permission area %q", area), nil)
		}
		if lvl != contract.PermNone && lvl != contract.PermRead && lvl != contract.PermWrite {
			return nil, diag.NewFault(contract.ErrValidation, fmt.Sprintf("unknown permission level %q", lvl), nil)
		}
		perms[area] = lvl
	}
	return perms, nil
}

func attachAuthCommands(root *cobra.Command, env *cliEnv) {
	var authGrp *cobra.Command
	for _, sub := range root.Commands() {
		if sub.Name() == "auth" {
			authGrp = sub
			break
		}
	}
	if authGrp == nil {
		authGrp = &cobra.Command{Use: "auth", Short: "Authenticate and manage CLI agent credentials"}
		root.AddCommand(authGrp)
	}
	addFlowCmd := func(use, short, defScope, defImages, defName string, isRefresh bool) {
		var owner bool
		var perms []string
		var scope, images, clientName string
		var pollTimeout time.Duration
		cmd := &cobra.Command{
			Use: use, Short: short, SilenceUsage: true, SilenceErrors: true,
			RunE: func(cmd *cobra.Command, _ []string) error {
				return runDeviceFlow(cmd.Context(), env, isRefresh, clientName, owner, scope, images, perms, pollTimeout)
			},
		}
		cmd.Flags().BoolVar(&owner, "owner", false, "Request owner-level privileges")
		cmd.Flags().StringSliceVar(&perms, "permission", nil, "Request area permission (<area>:<read|write>)")
		cmd.Flags().StringVar(&scope, "scope", defScope, "Resource scope (metadataOnly|selected|all)")
		cmd.Flags().StringVar(&images, "images", defImages, "Image visibility level (none|metadataOnly|safeImages|allImages)")
		cmd.Flags().StringVar(&clientName, "name", defName, "Client display name")
		cmd.Flags().DurationVar(&pollTimeout, "timeout", 2*time.Minute, "Maximum time to wait for approval")
		authGrp.AddCommand(cmd)
	}
	addFlowCmd("login", "Authenticate via device-code approval flow", string(contract.ScopeSelected), string(contract.ImgMetadataOnly), "workbench-cli", false)
	addFlowCmd("refresh", "Request elevated permissions for the current token", "", "", "", true)
	authGrp.AddCommand(&cobra.Command{
		Use: "status", Short: "Show current authentication status and effective grant", SilenceUsage: true, SilenceErrors: true,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if env.outOpts.JSONFields == listJSONFieldsSentinel {
				return FormatOutput(env.stdout, nil, reflect.TypeFor[contract.CallerView](), env.outOpts)
			}
			client, err := env.connect(cmd.Context())
			if err != nil {
				return err
			}
			defer func() { _ = client.Close() }()
			out, err := client.Call(cmd.Context(), "auth.whoami", catalog.EmptyInput{})
			if err != nil {
				return err
			}
			return FormatOutput(env.stdout, out, reflect.TypeFor[contract.CallerView](), env.outOpts)
		},
	}, &cobra.Command{
		Use: "logout", Short: "Clear the stored CLI token for this data directory", SilenceUsage: true, SilenceErrors: true,
		RunE: func(_ *cobra.Command, _ []string) error {
			dataDir, err := env.resolveDataDir()
			if err != nil {
				return err
			}
			if err := external.NewKeyring(dataDir, env.ephemeralSecrets).Delete(keyringTokenKey); err != nil {
				return err
			}
			_, _ = fmt.Fprintln(env.stdout, "Logged out.")
			return nil
		},
	})
	var setPlaintext string
	tokenCmd := &cobra.Command{
		Use: "token", Short: "Print or configure the stored CLI agent token", SilenceUsage: true, SilenceErrors: true,
		RunE: func(_ *cobra.Command, _ []string) error {
			dataDir, err := env.resolveDataDir()
			if err != nil {
				return err
			}
			if trimmed := strings.TrimSpace(setPlaintext); trimmed != "" {
				if err := external.NewKeyring(dataDir, env.ephemeralSecrets).Set(keyringTokenKey, trimmed); err != nil {
					return err
				}
				_, _ = fmt.Fprintln(env.stdout, "Token saved.")
				return nil
			}
			tok := resolveStoredToken(dataDir, env.tokenFlag, env.ephemeralSecrets)
			if tok == "" {
				return diag.WithSuggestion(diag.NewFault(contract.ErrUnauthorized, "no token stored for this data directory", nil), "", `run "workbench auth login"`, false)
			}
			_, _ = fmt.Fprintln(env.stdout, tok)
			return nil
		},
	}
	tokenCmd.Flags().StringVar(&setPlaintext, "set", "", "Store an explicit agent token in keyring")
	authGrp.AddCommand(tokenCmd)
}

func runDeviceFlow(ctx context.Context, env *cliEnv, isRefresh bool, clientName string, owner bool, scope, images string, permSpecs []string, timeout time.Duration) error {
	perms, err := parsePermissionSpecs(permSpecs)
	if err != nil {
		return err
	}
	dataDir, err := env.resolveDataDir()
	if err != nil {
		return err
	}
	launchTimeout := resolveHostLaunchTimeout(dataDir)
	var client *PipeClient
	if isRefresh {
		client, err = Connect(ctx, dataDir, env.tokenFlag, env.ephemeralSecrets, launchTimeout)
	} else {
		client, err = connectWithToken(ctx, dataDir, "", launchTimeout)
	}
	if err != nil {
		return err
	}
	defer func() { _ = client.Close() }()
	startRaw, err := client.Call(ctx, "auth.login.start", catalog.LoginStartInput{
		ClientName: clientName, Refresh: isRefresh,
		Requested: contract.GrantSpec{OwnerLevel: owner, Scope: contract.ResourceScope(scope), Permissions: perms, Images: contract.ImageLevel(images)},
	})
	if err != nil {
		return err
	}
	var started contract.LoginStartOutput
	if err := unmarshalRaw(startRaw, &started); err != nil {
		return err
	}
	_, _ = fmt.Fprintf(env.stderr, "Device verification code: %s\nWaiting for owner approval...\n", started.UserCode)
	pollCtx := ctx
	if timeout > 0 {
		var cancel context.CancelFunc
		pollCtx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-pollCtx.Done():
			if errors.Is(pollCtx.Err(), context.DeadlineExceeded) {
				return diag.NewFault(contract.ErrTimeout, "timed out waiting for device login approval", nil)
			}
			return pollCtx.Err()
		case <-ticker.C:
			pollRaw, err := client.Call(pollCtx, "auth.login.poll", catalog.LoginPollInput{RequestID: started.RequestID})
			if err != nil {
				return err
			}
			var polled contract.LoginPollOutput
			if err := unmarshalRaw(pollRaw, &polled); err != nil {
				return err
			}
			switch polled.State {
			case contract.LoginPending:
			case contract.LoginApproved:
				if polled.Plaintext == "" {
					return diag.NewFault(contract.ErrConflict, "login token was already consumed", nil)
				}
				if err := external.NewKeyring(dataDir, env.ephemeralSecrets).Set(keyringTokenKey, polled.Plaintext); err != nil {
					return err
				}
				_, _ = fmt.Fprintf(env.stdout, "Authenticated (%s)\n", polled.TokenID)
				return nil
			case contract.LoginDenied:
				return diag.NewFault(contract.ErrForbidden, "login request was denied by owner", nil)
			case contract.LoginExpired:
				return diag.NewFault(contract.ErrUnauthorized, "login request expired", nil)
			}
		}
	}
}
