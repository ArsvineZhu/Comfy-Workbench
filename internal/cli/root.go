package cli

import (
	"context"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/spf13/cobra"
	"golang.org/x/term"

	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/external"
)

type RunOptions struct {
	IsTTY *bool
}

type cliEnv struct {
	stdin            io.Reader
	stdout           io.Writer
	stderr           io.Writer
	dataDirFlag      string
	localConfigFlag  string
	tokenFlag        string
	ephemeralSecrets bool
	jsonErrors       bool
	outOpts          OutputOpts
}

func (e *cliEnv) resolveDataDir() (string, error) {
	return external.ResolveDataDir(e.dataDirFlag, e.localConfigFlag)
}

func (e *cliEnv) connect(ctx context.Context) (*PipeClient, error) {
	dataDir, err := e.resolveDataDir()
	if err != nil {
		return nil, err
	}
	return Connect(ctx, dataDir, e.tokenFlag, e.ephemeralSecrets, 10*time.Second)
}

func normalizeJSONFlagArgs(args []string) []string {
	out := make([]string, 0, len(args))
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			out = append(out, args[i:]...)
			break
		}
		if arg == "--json" {
			if i+1 >= len(args) || strings.HasPrefix(args[i+1], "-") {
				out = append(out, "--json="+listJSONFieldsSentinel)
				continue
			}
		}
		out = append(out, arg)
	}
	return out
}

func detectTTY(w io.Writer, override *bool) bool {
	if override != nil {
		return *override
	}
	if f, ok := w.(*os.File); ok {
		return term.IsTerminal(int(f.Fd()))
	}
	return false
}

func Execute(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer, opts ...RunOptions) int {
	var ro RunOptions
	if len(opts) > 0 {
		ro = opts[0]
	}

	env := &cliEnv{
		stdin:            stdin,
		stdout:           stdout,
		stderr:           stderr,
		ephemeralSecrets: os.Getenv("WORKBENCH_EPHEMERAL_SECRETS") == "1",
		jsonErrors:       os.Getenv("WORKBENCH_JSON_ERRORS") == "1",
		outOpts: OutputOpts{
			IsTTY: detectTTY(stdout, ro.IsTTY),
		},
	}

	var showVersion bool
	root := &cobra.Command{
		Use:           "workbench",
		Short:         "Comfy Workbench local host and agent CLI",
		SilenceUsage:  true,
		SilenceErrors: true,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if showVersion {
				_, _ = fmt.Fprintln(stdout, contract.Build)
				return nil
			}
			return cmd.Help()
		},
	}
	root.SetIn(stdin)
	root.SetOut(stdout)
	root.SetErr(stderr)

	pf := root.PersistentFlags()
	pf.StringVar(&env.dataDirFlag, "data-dir", "", "Override Comfy Workbench data directory")
	pf.StringVar(&env.localConfigFlag, "local-config", "", "Path to local.toml configuration file")
	pf.StringVar(&env.tokenFlag, "token", "", "Explicit agent token (cw_ag_...)")
	pf.BoolVar(&env.ephemeralSecrets, "ephemeral-secrets", env.ephemeralSecrets, "Store secrets in 0600 file instead of OS keyring")
	pf.StringVar(&env.outOpts.JSONFields, "json", "", "Output JSON with comma-separated fields (omit fields to list available fields)")
	pf.StringVar(&env.outOpts.JQ, "jq", "", "Filter JSON output using a jq expression")
	pf.StringVar(&env.outOpts.Template, "template", "", "Format output using a Go template")
	pf.BoolVar(&env.jsonErrors, "json-errors", env.jsonErrors, "Emit structured single-line JSON error diagnostics on stderr")
	root.Flags().BoolVarP(&showVersion, "version", "v", false, "Print build identifier")

	schemaCat := catalog.New("", nil, nil, nil, nil)
	schemaCat.RegisterSysOps()
	synthesizeCatalogCommands(root, schemaCat.Descriptors(), env)
	attachAuthCommands(root, env)
	attachHostCommand(root, env)

	root.SetArgs(normalizeJSONFlagArgs(args))
	err := root.ExecuteContext(ctx)
	if err != nil {
		return RenderError(stderr, err, env.jsonErrors)
	}
	return ExitOK
}
