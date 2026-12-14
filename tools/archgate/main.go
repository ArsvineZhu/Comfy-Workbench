package main

import (
	"bytes"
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
	var (
		rootDir   string
		allowPath string
	)
	flag.StringVar(&rootDir, "root", ".", "workspace root directory containing go.mod")
	flag.StringVar(&allowPath, "allow", "", "optional explicit path to allow.toml")
	flag.Parse()

	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "archgate: resolve root %q: %v\n", rootDir, err)
		os.Exit(2)
	}

	modPath, err := readModulePath(filepath.Join(absRoot, "go.mod"))
	if err != nil {
		fmt.Fprintf(os.Stderr, "archgate: %v\n", err)
		os.Exit(2)
	}

	allowCfg, err := loadAllowConfig(absRoot, allowPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "archgate: %v\n", err)
		os.Exit(2)
	}

	violations, err := checkWorkspace(absRoot, modPath, allowCfg)
	if err != nil {
		fmt.Fprintf(os.Stderr, "archgate: %v\n", err)
		os.Exit(2)
	}

	if len(violations) > 0 {
		for _, v := range violations {
			fmt.Fprintln(os.Stderr, v.String())
		}
		fmt.Fprintf(os.Stderr, "archgate: FAILED with %d violation(s)\n", len(violations))
		os.Exit(1)
	}
}

func readModulePath(goModPath string) (string, error) {
	raw, err := os.ReadFile(goModPath)
	if err != nil {
		return "", fmt.Errorf("read %s: %w", goModPath, err)
	}
	for _, line := range strings.Split(string(raw), "\n") {
		trimmed := strings.TrimSpace(line)
		if idx := strings.Index(trimmed, "//"); idx >= 0 {
			trimmed = strings.TrimSpace(trimmed[:idx])
		}
		if strings.HasPrefix(trimmed, "module ") {
			mod := strings.TrimSpace(strings.TrimPrefix(trimmed, "module "))
			mod = strings.Trim(mod, `"`)
			if mod != "" {
				return mod, nil
			}
		}
	}
	return "", fmt.Errorf("no module directive found in %s", goModPath)
}

func loadAllowConfig(rootDir, explicitPath string) (AllowConfig, error) {
	var raw []byte
	if explicitPath != "" {
		b, err := os.ReadFile(explicitPath)
		if err != nil {
			return AllowConfig{}, fmt.Errorf("read allowlist %s: %w", explicitPath, err)
		}
		raw = b
	} else {
		candidate := filepath.Join(rootDir, "tools", "archgate", "allow.toml")
		b, err := os.ReadFile(candidate)
		if err != nil {
			if !errors.Is(err, os.ErrNotExist) {
				return AllowConfig{}, fmt.Errorf("read allowlist %s: %w", candidate, err)
			}
			raw = embeddedAllowTOML
		} else {
			raw = b
		}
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
