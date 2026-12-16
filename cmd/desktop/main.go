package main

import (
	"comfy-workbench/internal/host"
	"context"
	"flag"
	"io"
	"os"
	"os/signal"
	"syscall"
)

func runDesktop(args []string) int {
	var cfg host.DesktopConfig
	fs := flag.NewFlagSet("comfy-workbench-desktop", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.StringVar(&cfg.DataDir, "data-dir", "", "workbench data directory")
	fs.StringVar(&cfg.LocalConfigPath, "local-config", "", "local.toml override path")
	fs.StringVar(&cfg.RepoRoot, "repo-root", "", "repository or portable root path")
	fs.StringVar(&cfg.DistDir, "dist-dir", os.Getenv("WORKBENCH_DIST_DIR"), "frontend dist directory")
	fs.StringVar(&cfg.WebviewUserDataPath, "webview-user-data-dir", os.Getenv("WORKBENCH_WEBVIEW_USER_DATA_DIR"), "WebView2 user data directory override")
	fs.StringVar(&cfg.WebviewArgs, "webview-args", os.Getenv("WORKBENCH_WEBVIEW_ARGS"), "space-separated WebView2 browser arguments")
	fs.BoolVar(&cfg.Background, "background", false, "start hidden in system tray")
	fs.BoolVar(&cfg.SelfCheck, "self-check", false, "verify bridge and exit")
	if err := fs.Parse(args); err != nil {
		_, _ = os.Stderr.WriteString("desktop flag error: " + err.Error() + "\n")
		return 2
	}
	rootCtx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	bridge := NewDesktopBridge(rootCtx, cfg)
	defer bridge.core.Close()
	if err := runPlatformShell(rootCtx, cfg, bridge); err != nil {
		_, _ = os.Stderr.WriteString("desktop runtime error: " + err.Error() + "\n")
		return 1
	}
	return 0
}

func main() { os.Exit(runDesktop(os.Args[1:])) }
