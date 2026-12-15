package archgate_test

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

var (
	buildOnce   sync.Once
	archgateBin string
	errBuildBin error
)

func getArchgateBinary(t *testing.T) string {
	t.Helper()
	buildOnce.Do(func() {
		repoRoot := locateRepoRoot(t)
		tmpDir, err := os.MkdirTemp("", "archgate-test-bin-*")
		if err != nil {
			errBuildBin = err
			return
		}
		binName := "archgate"
		if runtime.GOOS == "windows" {
			binName += ".exe"
		}
		archgateBin = filepath.Join(tmpDir, binName)
		cmd := exec.Command("go", "build", "-o", archgateBin, "./tools/archgate")
		cmd.Dir = repoRoot
		out, buildErr := cmd.CombinedOutput()
		if buildErr != nil {
			errBuildBin = &buildError{msg: string(out), err: buildErr}
		}
	})
	failIf(t, errBuildBin != nil, "build tools/archgate failed: %v", errBuildBin)
	return archgateBin
}

type buildError struct {
	msg string
	err error
}

func (e *buildError) Error() string {
	return e.err.Error() + ": " + e.msg
}

func locateRepoRoot(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	mustOKf(t, err, "Getwd: %v", err)
	curr := wd
	for {
		if _, statErr := os.Stat(filepath.Join(curr, "go.mod")); statErr == nil {
			return curr
		}
		parent := filepath.Dir(curr)
		failIf(t, parent == curr, "could not locate go.mod above %s", wd)
		curr = parent
	}
}

func runArchgate(t *testing.T, rootDir string) (int, string) {
	t.Helper()
	bin := getArchgateBinary(t)
	cmd := exec.Command(bin, "--root", rootDir)
	cmd.Dir = rootDir
	cmd.Env = append(os.Environ(), "GOPROXY=off")
	out, err := cmd.CombinedOutput()
	if err == nil {
		return 0, string(out)
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		return exitErr.ExitCode(), string(out)
	}
	t.Fatalf("unexpected exec error: %v (%s)", err, string(out))
	return -1, ""
}

func writeFixtureWorkspace(t *testing.T, extraFiles map[string]string) string {
	t.Helper()
	root := t.TempDir()
	base := map[string]string{
		"go.mod": "module example.com/cwfixture\n\ngo 1.26.0\n",
		"tools/archgate/allow.toml": `
magic_constant_files = ["internal/adapter/comfy/protocol.go"]

[domain_adapters]
studio = ["comfy"]
`,
		"internal/contract/types.go": `package contract
type ErrorCode string
`,
		"internal/diag/diag.go": `package diag
import "example.com/cwfixture/internal/contract"
type Stream struct{}
func (s *Stream) Info(name string) {}
func (s *Stream) LogFailure(op string, code contract.ErrorCode) {}
`,
		"internal/store/store.go": `package store
type DB struct{}
type WritePool struct{}
func Open() (*DB, *WritePool) { return &DB{}, &WritePool{} }
`,
		"internal/config/config.go": `package config
type Handle struct{}
`,
		"internal/external/pipe.go": `package external
import "net"
func ListenPipe(sock string) (net.Listener, error) {
	return net.Listen("unix", sock)
}
`,
		"internal/external/tunnel.go": `package external
import "net"
func ListenLoopbackTunnel() (net.Listener, error) {
	go func() {}()
	return net.Listen("tcp", "127.0.0.1:0")
}
`,
		"internal/work/work.go": `package work
import "example.com/cwfixture/internal/store"
type Runner struct { wp *store.WritePool }
func (r *Runner) Start() { go func() {}() }
`,
		"internal/auth/auth.go": `package auth
type Access struct{ Allowed bool }
func (a Access) CanRead() bool { return a.Allowed }
type ImageLevel string
type WriteMode uint8
const (
	WriteDirect   WriteMode = 1
	WriteProposal WriteMode = 2
)
type Snapshotter interface{ Snapshot() string }
type Requirement struct{}
func Public() Requirement    { return Requirement{} }
func Metadata() Requirement  { return Requirement{} }
func Area(a string) Requirement { return Requirement{} }
func OwnerOnly() Requirement { return Requirement{} }

// Restricted kernel-only symbols:
type Caller struct{ ID string }
type Token struct{ Plain string }
type Service struct{}
func CurrentCaller() Caller { return Caller{} }
`,
		"internal/catalog/catalog.go": `package catalog
type Registry struct{}
`,
		"internal/adapter/comfy/client.go": `package comfy
import "example.com/cwfixture/internal/external"
type Client struct{}
func Dial() { _, _ = external.ListenPipe("/tmp/x") }
`,
		"internal/adapter/comfy/protocol.go": `package comfy
const ProtocolFrameMagic = 4242
const BitFlag = 1 << 7
const HexHeader = 0xCAFE
`,
		"internal/adapter/colab/client.go": `package colab
type Runtime struct{}
`,
		"internal/domain/studio/service.go": `package studio
import (
	"example.com/cwfixture/internal/adapter/comfy"
	"example.com/cwfixture/internal/auth"
	"example.com/cwfixture/internal/store"
)
type Item struct {
	ID       string ` + "`json:\"id\"`" + `
	Revision string ` + "`json:\"revision\"`" + `
}
const StudioDDL = ` + "`CREATE TABLE studio_items (id TEXT PRIMARY KEY, revision TEXT NOT NULL);`" + `
func Run(db *store.DB, acc auth.Access, _ *comfy.Client) auth.Requirement {
	xs := []int{-1, 0, 1, 2, 100}
	_ = xs[3]
	_ = acc.CanRead()
	_ = auth.WriteDirect
	return auth.Public()
}
`,
		"internal/domain/lora/service.go": `package lora
type Project struct {
	ID string ` + "`json:\"id\"`" + `
}
`,
		"internal/host/host.go": `package host
import (
	"example.com/cwfixture/internal/domain/lora"
	"example.com/cwfixture/internal/domain/studio"
	"example.com/cwfixture/internal/store"
)
type Host struct {
	WP     *store.WritePool
	Studio studio.Item
	Lora   lora.Project
}
func Boot() { go func() {}() }
`,
		"cmd/desktop/main.go": `package main
import "example.com/cwfixture/internal/host"
func main() {
	go host.Boot()
}
`,
	}
	for rel, content := range extraFiles {
		base[rel] = content
	}
	for rel, content := range base {
		full := filepath.Join(root, filepath.FromSlash(rel))
		mustDoArg(t, os.MkdirAll(filepath.Dir(full), 0o755), "mkdir %s: %v", full)
		mustDoArg(t, os.WriteFile(full, []byte(content), 0o644), "write %s: %v", full)
	}
	return root
}

func TestLiveRepositoryPassesArchgate(t *testing.T) {
	repoRoot := locateRepoRoot(t)
	code, out := runArchgate(t, repoRoot)
	failIf(t, code != 0, "archgate failed on live repository (exit=%d):\n%s", code, out)
	func() {
		root := writeFixtureWorkspace(t, map[string]string{"internal/domain/lora/parse.go": "package lora\nimport \"strconv\"\nfunc ParseStep(s string) (int64, error) { return strconv.ParseInt(s, 10, 64) }\n"})
		code, out := runArchgate(t, root)
		failIf(t, code != 0, "clean synthetic fixture failed archgate (exit=%d):\n%s", code, out)
	}()
	func() {
		cases := []struct {
			name     string
			wantRule string
			files    map[string]string
		}{
			{
				name:     "AG-01 reverse DAG import diag -> store",
				wantRule: "[AG-01]",
				files: map[string]string{
					"internal/diag/bad.go": `package diag
import "example.com/cwfixture/internal/store"
var _ *store.DB
`,
				},
			},
			{
				name:     "AG-01 sibling domain import studio -> lora",
				wantRule: "[AG-01]",
				files: map[string]string{
					"internal/domain/studio/sibling.go": `package studio
import "example.com/cwfixture/internal/domain/lora"
var _ lora.Project
`,
				},
			},
			{
				name:     "AG-01 adapter importing store",
				wantRule: "[AG-01]",
				files: map[string]string{
					"internal/adapter/comfy/bad_store.go": `package comfy
import "example.com/cwfixture/internal/store"
var _ *store.DB
`,
				},
			},
			{
				name:     "AG-01 domain importing non-dedicated adapter",
				wantRule: "[AG-01]",
				files: map[string]string{
					"internal/domain/studio/wrong_adapter.go": `package studio
import "example.com/cwfixture/internal/adapter/colab"
var _ colab.Runtime
`,
				},
			},
			{
				name:     "AG-02 domain referencing auth.Caller",
				wantRule: "[AG-02]",
				files: map[string]string{
					"internal/domain/lora/bad_caller.go": `package lora
import "example.com/cwfixture/internal/auth"
type Bad struct { C auth.Caller }
`,
				},
			},
			{
				name:     "AG-02 domain referencing auth.Token and auth.Service",
				wantRule: "[AG-02]",
				files: map[string]string{
					"internal/domain/lora/bad_service.go": `package lora
import "example.com/cwfixture/internal/auth"
func Leak(_ *auth.Service, _ auth.Token) {
	_ = auth.CurrentCaller()
}
`,
				},
			},
			{
				name:     "AG-03 WritePool referenced inside domain",
				wantRule: "[AG-03]",
				files: map[string]string{
					"internal/domain/lora/bad_wp.go": `package lora
import "example.com/cwfixture/internal/store"
func StealWriter() {
	_, wp := store.Open()
	_ = wp
}
`,
				},
			},
			{
				name:     "AG-04 goroutine spawned inside domain",
				wantRule: "[AG-04]",
				files: map[string]string{
					"internal/domain/lora/bad_go.go": `package lora
func SpawnIllegal() {
	go func() {}()
}
`,
				},
			},
			{
				name:     "AG-05 net.Listen outside internal/external pipe or tunnel",
				wantRule: "[AG-05]",
				files: map[string]string{
					"internal/external/http_client.go": `package external
import "net"
func BadHTTPListen() { _, _ = net.Listen("tcp", "127.0.0.1:0") }
`,
				},
			},
			{
				name:     "AG-05 tunnel TCP listener binding 0.0.0.0",
				wantRule: "[AG-05]",
				files: map[string]string{
					"internal/external/tunnel.go": `package external
import "net"
func ExposedTunnel() (net.Listener, error) {
	return net.Listen("tcp", "0.0.0.0:9000")
}
`,
				},
			},
			{
				name:     "AG-06 fmt.Println in domain",
				wantRule: "[AG-06]",
				files: map[string]string{
					"internal/domain/lora/bad_print.go": `package lora
import "fmt"
func DebugPrint() { fmt.Println("oops") }
`,
				},
			},
			{
				name:     "AG-06 slog.Error and Stream.LogFailure in adapter",
				wantRule: "[AG-06]",
				files: map[string]string{
					"internal/adapter/comfy/bad_log.go": `package comfy
import (
	"log/slog"
	"example.com/cwfixture/internal/contract"
	"example.com/cwfixture/internal/diag"
)
func FailLog(s *diag.Stream) {
	slog.Error("bad")
	s.LogFailure("op", contract.ErrorCode("ERR"))
}
`,
				},
			},
			{
				name:     "AG-07 struct field SchemaVersion and JSON api_version tag",
				wantRule: "[AG-07]",
				files: map[string]string{
					"internal/domain/lora/bad_version.go": `package lora
type VersionedPayload struct {
	SchemaVersion int    ` + "`json:\"rev\"`" + `
	Spec          string ` + "`json:\"api_version\"`" + `
}
`,
				},
			},
			{
				name:     "AG-07 SQL DDL column schema_version",
				wantRule: "[AG-07]",
				files: map[string]string{
					"internal/domain/lora/bad_ddl.go": `package lora
const BadDDL = "CREATE TABLE lora_runs (id TEXT PRIMARY KEY, schema_version INTEGER NOT NULL);"
`,
				},
			},
			{
				name:     "AG-07 forbidden *_helpers.go filename",
				wantRule: "[AG-07]",
				files: map[string]string{
					"internal/domain/lora/tag_helpers.go": `package lora
func Trim() {}
`,
				},
			},
			{
				name:     "AG-07 forbidden internal/common package",
				wantRule: "[AG-07]",
				files: map[string]string{
					"internal/common/stuff.go": `package common
type Bag struct{}
`,
				},
			},
			{
				name:     "AG-08 unregistered magic number in domain",
				wantRule: "[AG-08]",
				files: map[string]string{
					"internal/domain/lora/bad_magic.go": `package lora
const UnregisteredRetries = 7
func ComputeThreshold() float64 {
	return 0.42
}
`,
				},
			},
			{name: "AG-03 sql.DB.BeginTx inside domain", wantRule: "[AG-03]", files: map[string]string{"internal/domain/lora/bad_tx.go": "package lora\nimport (\"context\"; \"database/sql\")\nfunc OpenTx(d *sql.DB) { _, _ = d.BeginTx(context.Background(), nil) }\n"}},
			{
				name:     "AG-09 *_test.go inside internal/",
				wantRule: "[AG-09]",
				files: map[string]string{
					"internal/diag/inline_test.go": `package diag
import "testing"
func TestIllegalPlacement(t *testing.T) {}
`,
				},
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				root := writeFixtureWorkspace(t, tc.files)
				code, out := runArchgate(t, root)
				failIf(t, code == 0, "expected archgate to fail with %s, but exited 0", tc.wantRule)
				failIf(t, !strings.Contains(out, tc.wantRule), "archgate output missing %s:\n%s", tc.wantRule, out)
			})
		}
	}()
}

func mustOKf(t testing.TB, err error, format string, args ...any) {
	t.Helper()
	if err != nil {
		t.Fatalf(format, args...)
	}
}

func mustDoArg(t testing.TB, err error, format string, arg any) {
	t.Helper()
	if err != nil {
		t.Fatalf(format, arg, err)
	}
}

func failIf(t testing.TB, cond bool, format string, args ...any) {
	t.Helper()
	if cond {
		t.Fatalf(format, args...)
	}
}
