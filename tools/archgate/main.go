package main

import (
	"bytes"
	"cmp"
	_ "embed"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	toml "github.com/pelletier/go-toml/v2"
)

//go:embed allow.toml
var embeddedAllowTOML []byte

func main() {
	var rootDir, allowPath string
	flag.StringVar(&rootDir, "root", ".", "workspace root directory containing go.mod")
	flag.StringVar(&allowPath, "allow", "", "optional explicit path to allow.toml")
	flag.Parse()
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		fatalConfig("resolve root %q: %v", rootDir, err)
	}
	modPath, err := readModulePath(filepath.Join(absRoot, "go.mod"))
	if err != nil {
		fatalConfig("%v", err)
	}
	allowCfg, err := loadAllowConfig(absRoot, allowPath)
	if err != nil {
		fatalConfig("%v", err)
	}
	violations, err := checkWorkspace(absRoot, modPath, allowCfg)
	if err != nil {
		fatalConfig("%v", err)
	}
	if len(violations) > 0 {
		for _, v := range violations {
			fmt.Fprintln(os.Stderr, v.String())
		}
		fmt.Fprintf(os.Stderr, "archgate: FAILED with %d violation(s)\n", len(violations))
		os.Exit(1)
	}
}

func fatalConfig(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "archgate: "+format+"\n", args...)
	os.Exit(2)
}

func readModulePath(goModPath string) (string, error) {
	raw, err := os.ReadFile(goModPath)
	if err != nil {
		return "", fmt.Errorf("read %s: %w", goModPath, err)
	}
	for _, line := range strings.Split(string(raw), "\n") {
		t, _, _ := strings.Cut(line, "//")
		if after, ok := strings.CutPrefix(strings.TrimSpace(t), "module "); ok {
			if mod := strings.Trim(strings.TrimSpace(after), `"`); mod != "" {
				return mod, nil
			}
		}
	}
	return "", fmt.Errorf("no module directive found in %s", goModPath)
}

func loadAllowConfig(rootDir, explicitPath string) (AllowConfig, error) {
	raw := embeddedAllowTOML
	target := cmp.Or(explicitPath, filepath.Join(rootDir, "tools", "archgate", "allow.toml"))
	if b, err := os.ReadFile(target); err == nil {
		raw = b
	} else if explicitPath != "" || !errors.Is(err, os.ErrNotExist) {
		return AllowConfig{}, fmt.Errorf("read allowlist %s: %w", target, err)
	}
	var cfg AllowConfig
	if len(bytes.TrimSpace(raw)) == 0 {
		return cfg, nil
	}
	dec := toml.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&cfg); err != nil {
		return AllowConfig{}, fmt.Errorf("parse allow.toml: %w", err)
	}
	return cfg, nil
}
