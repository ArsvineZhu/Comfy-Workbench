package cli

import (
	"comfy-workbench/internal/host"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/spf13/cobra"
)

func unmarshalRaw(raw json.RawMessage, dst any) error { return json.Unmarshal(raw, dst) }

func attachHostCommand(root *cobra.Command, env *cliEnv) {
	var background bool
	var tunnelPort int
	var tunnelProxy string
	hostCmd := &cobra.Command{
		Use: "host", Short: "Run the Comfy Workbench headless host and IPC server", SilenceUsage: true, SilenceErrors: true,
		RunE: func(cmd *cobra.Command, _ []string) error {
			sigCtx, stopSig := signal.NotifyContext(cmd.Context(), syscall.SIGINT, syscall.SIGTERM)
			defer stopSig()
			h, err := host.Start(sigCtx, host.Options{DataDir: env.dataDirFlag, LocalConfigPath: env.localConfigFlag, EphemeralSecrets: env.ephemeralSecrets})
			if err != nil {
				return err
			}
			var tunCloser io.Closer
			if parts := strings.Fields(tunnelProxy); len(parts) > 0 {
				var terr error
				_, tunCloser, terr = h.StartStdioTunnel(sigCtx, tunnelPort, parts[0], parts[1:])
				if terr != nil {
					_ = h.Shutdown(context.Background())
					return terr
				}
			}
			var promptDone <-chan struct{}
			if !background && env.stdin != nil {
				promptDone = h.StartTerminalApprover(sigCtx, env.stdin, env.stdout)
			}
			_, _ = fmt.Fprintf(env.stdout, "Comfy Workbench host ready (dataDir=%s, pipe=%s)\n", h.DataDir(), h.PipePath())
			<-sigCtx.Done()
			if tunCloser != nil {
				_ = tunCloser.Close()
			}
			shutCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			err = h.Shutdown(shutCtx)
			if promptDone != nil {
				<-promptDone
			}
			return err
		},
	}
	hostCmd.Flags().BoolVar(&background, "background", false, "Run without interactive terminal approval prompts")
	hostCmd.Flags().IntVar(&tunnelPort, "tunnel-port", 0, "Optional local 127.0.0.1 TCP port for stdio proxy forwarding")
	hostCmd.Flags().StringVar(&tunnelProxy, "tunnel-cmd", "", "Optional stdio proxy command to bridge with --tunnel-port")
	root.AddCommand(hostCmd)
}
