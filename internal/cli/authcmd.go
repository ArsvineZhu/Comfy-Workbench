package cli

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/external"
)

func parsePermissionSpecs(specs []string) (map[contract.PermissionArea]contract.PermissionLevel, error) {
	perms := map[contract.PermissionArea]contract.PermissionLevel{}
	validAreas := map[contract.PermissionArea]bool{}
	for _, a := range contract.AllPermissionAreas {
		validAreas[a] = true
	}
	for _, sp := range specs {
		parts := strings.SplitN(strings.TrimSpace(sp), ":", 2)
		if len(parts) != 2 {
			return nil, diag.NewFault(contract.ErrValidation, fmt.Sprintf("invalid permission spec %q (expected <area>:<none|read|write>)", sp), nil)
		}
		area := contract.PermissionArea(parts[0])
		lvl := contract.PermissionLevel(parts[1])
		if !validAreas[area] {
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
		authGrp = &cobra.Command{
			Use:   "auth",
			Short: "Authenticate and manage CLI agent credentials",
		}
		root.AddCommand(authGrp)
	}

	// workbench auth login
	var (
		loginOwner       bool
		loginPerms       []string
		loginScope       string
		loginImages      string
		loginClientName  string
		loginPollTimeout time.Duration
	)
	loginCmd := &cobra.Command{
		Use:           "login",
		Short:         "Authenticate via device-code approval flow",
		SilenceUsage:  true,
		SilenceErrors: true,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return runDeviceFlow(cmd.Context(), env, false, loginClientName, loginOwner, loginScope, loginImages, loginPerms, loginPollTimeout)
		},
	}
	loginCmd.Flags().BoolVar(&loginOwner, "owner", false, "Request full owner-level privileges")
	loginCmd.Flags().StringSliceVar(&loginPerms, "permission", nil, "Request area permission (<area>:<read|write>)")
	loginCmd.Flags().StringVar(&loginScope, "scope", string(contract.ScopeSelected), "Resource scope (metadataOnly|selected|all)")
	loginCmd.Flags().StringVar(&loginImages, "images", string(contract.ImgMetadataOnly), "Image visibility level (none|metadataOnly|safeImages|allImages)")
	loginCmd.Flags().StringVar(&loginClientName, "name", "workbench-cli", "Client display name")
	loginCmd.Flags().DurationVar(&loginPollTimeout, "timeout", 2*time.Minute, "Maximum time to wait for approval")
	authGrp.AddCommand(loginCmd)

	// workbench auth refresh
	var (
		refOwner       bool
		refPerms       []string
		refScope       string
		refImages      string
		refClientName  string
		refPollTimeout time.Duration
	)
	refreshCmd := &cobra.Command{
		Use:           "refresh",
		Short:         "Request elevated permissions for the current token",
		SilenceUsage:  true,
		SilenceErrors: true,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return runDeviceFlow(cmd.Context(), env, true, refClientName, refOwner, refScope, refImages, refPerms, refPollTimeout)
		},
	}
	refreshCmd.Flags().BoolVar(&refOwner, "owner", false, "Elevate to owner-level privileges")
	refreshCmd.Flags().StringSliceVar(&refPerms, "permission", nil, "Additional area permission (<area>:<read|write>)")
	refreshCmd.Flags().StringVar(&refScope, "scope", "", "Elevated resource scope")
	refreshCmd.Flags().StringVar(&refImages, "images", "", "Elevated image visibility level")
	refreshCmd.Flags().StringVar(&refClientName, "name", "", "Client display name")
	refreshCmd.Flags().DurationVar(&refPollTimeout, "timeout", 2*time.Minute, "Maximum time to wait for approval")
	authGrp.AddCommand(refreshCmd)

	// workbench auth status
	statusCmd := &cobra.Command{
		Use:           "status",
		Short:         "Show current authentication status and effective grant",
		SilenceUsage:  true,
		SilenceErrors: true,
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
	}
	authGrp.AddCommand(statusCmd)

	// workbench auth logout
	logoutCmd := &cobra.Command{
		Use:           "logout",
		Short:         "Clear the stored CLI token for this data directory",
		SilenceUsage:  true,
		SilenceErrors: true,
		RunE: func(_ *cobra.Command, _ []string) error {
			dataDir, err := env.resolveDataDir()
			if err != nil {
				return err
			}
			kr := external.NewKeyring(dataDir, env.ephemeralSecrets)
			if err := kr.Delete(keyringTokenKey); err != nil {
				return err
			}
			_, _ = fmt.Fprintln(env.stdout, "Logged out.")
			return nil
		},
	}
	authGrp.AddCommand(logoutCmd)

	// workbench auth token
	var setPlaintext string
	tokenCmd := &cobra.Command{
		Use:           "token",
		Short:         "Print or configure the stored CLI agent token",
		SilenceUsage:  true,
		SilenceErrors: true,
		RunE: func(_ *cobra.Command, _ []string) error {
			dataDir, err := env.resolveDataDir()
			if err != nil {
				return err
			}
			kr := external.NewKeyring(dataDir, env.ephemeralSecrets)
			if strings.TrimSpace(setPlaintext) != "" {
				if err := kr.Set(keyringTokenKey, strings.TrimSpace(setPlaintext)); err != nil {
					return err
				}
				_, _ = fmt.Fprintln(env.stdout, "Token saved.")
				return nil
			}
			tok := resolveStoredToken(dataDir, env.tokenFlag, env.ephemeralSecrets)
			if tok == "" {
				return diag.WithSuggestion(
					diag.NewFault(contract.ErrUnauthorized, "no token stored for this data directory", nil),
					"", `run "workbench auth login"`, false,
				)
			}
			_, _ = fmt.Fprintln(env.stdout, tok)
			return nil
		},
	}
	tokenCmd.Flags().StringVar(&setPlaintext, "set", "", "Store an explicit agent token in keyring")
	authGrp.AddCommand(tokenCmd)
}

func runDeviceFlow(
	ctx context.Context,
	env *cliEnv,
	isRefresh bool,
	clientName string,
	owner bool,
	scope string,
	images string,
	permSpecs []string,
	timeout time.Duration,
) error {
	perms, err := parsePermissionSpecs(permSpecs)
	if err != nil {
		return err
	}
	dataDir, err := env.resolveDataDir()
	if err != nil {
		return err
	}

	// For a fresh login (not refresh), connect anonymously so a stale/revoked stored token never blocks re-login.
	tokForConn := ""
	if isRefresh {
		tokForConn = env.tokenFlag
	}
	client, err := Connect(ctx, dataDir, tokForConn, env.ephemeralSecrets, 10*time.Second)
	if err != nil {
		return err
	}
	defer func() { _ = client.Close() }()

	startRaw, err := client.Call(ctx, "auth.login.start", catalog.LoginStartInput{
		ClientName: clientName,
		Refresh:    isRefresh,
		Requested: contract.GrantSpec{
			OwnerLevel:  owner,
			Scope:       contract.ResourceScope(scope),
			Permissions: perms,
			Images:      contract.ImageLevel(images),
		},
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
	var cancel context.CancelFunc
	if timeout > 0 {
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
			pollRaw, err := client.Call(pollCtx, "auth.login.poll", catalog.LoginPollInput{
				RequestID: started.RequestID,
			})
			if err != nil {
				return err
			}
			var polled contract.LoginPollOutput
			if err := unmarshalRaw(pollRaw, &polled); err != nil {
				return err
			}
			switch polled.State {
			case contract.LoginPending:
				continue
			case contract.LoginApproved:
				if polled.Plaintext == "" {
					return diag.NewFault(contract.ErrConflict, "login token was already consumed", nil)
				}
				kr := external.NewKeyring(dataDir, env.ephemeralSecrets)
				if err := kr.Set(keyringTokenKey, polled.Plaintext); err != nil {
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
