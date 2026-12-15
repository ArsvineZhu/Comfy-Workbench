package main

import (
	"cmp"
	"fmt"
	"go/ast"
	"go/token"
	"go/types"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"golang.org/x/tools/go/packages"
)

type Violation struct {
	Rule, File, Message string
	Line, Col           int
}

func (v Violation) String() string {
	if v.Line > 0 {
		return fmt.Sprintf("[%s] %s:%d:%d: %s", v.Rule, v.File, v.Line, v.Col, v.Message)
	}
	if v.File != "" {
		return fmt.Sprintf("[%s] %s: %s", v.Rule, v.File, v.Message)
	}
	return fmt.Sprintf("[%s] %s", v.Rule, v.Message)
}

type AllowConfig struct {
	MagicConstantFiles []string            `toml:"magic_constant_files"`
	DomainAdapters     map[string][]string `toml:"domain_adapters"`
}

type pkgClass struct{ layer, name, rel string }

var (
	allowedDomainAuthSymbols = toSet("Access", "ImageLevel", "WriteMode", "WriteDirect", "WriteProposal", "Snapshotter", "Requirement", "Public", "Metadata", "Area", "OwnerOnly")
	bannedFileSuffixes       = []string{"_ops.go", "_helpers.go", "_utils.go", "_common.go", "_misc.go", "_manager.go"}
	bannedExactFileNames     = toSet("util.go", "utils.go", "common.go", "helper.go", "helpers.go", "misc.go")
	bannedPkgOrDirNames      = toSet("util", "utils", "common", "legacy", "compat", "shim", "helpers", "misc")
	netListenSymbols         = toSet("Listen", "ListenConfig", "ListenTCP", "ListenUnix", "ListenPacket", "ListenUDP", "ListenIP")
	sqlTableConstraints      = toSet("CONSTRAINT", "PRIMARY", "FOREIGN", "UNIQUE", "CHECK")
	bannedIdents             = toSet("version", "versions", "v1", "v2", "legacy", "compat", "shim")
	productionLayers         = toSet("contract", "diag", "store", "config", "external", "work", "auth", "catalog", "adapter", "domain", "host", "cli", "cmd", "banned")
	strconvArgRules          = map[string][2]int{"ParseInt": {1, 2}, "ParseUint": {1, 2}, "ParseFloat": {-1, 1}, "FormatInt": {1, -1}, "FormatUint": {1, -1}, "FormatFloat": {-1, 3}, "AppendInt": {2, -1}, "AppendUint": {2, -1}, "AppendFloat": {-1, 4}}
	reCamel1                 = regexp.MustCompile(`([a-z0-9])([A-Z])`)
	reCamel2                 = regexp.MustCompile(`([A-Z]+)([A-Z][a-z])`)
	reSQLComment             = regexp.MustCompile(`(?s)--[^\n]*|/\*.*?\*/`)
	reCreateTable            = regexp.MustCompile(`(?i)\bCREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\b[^(]*\(`)
	reFirstSQLCol            = regexp.MustCompile(`^\s*(?:"([^"]+)"|` + "`([^`]+)`" + `|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_$]*))`)
	layerImports             = map[string][]string{
		"contract": {"contract"}, "diag": {"contract", "diag"}, "store": {"contract", "diag", "store"}, "config": {"contract", "diag", "config"}, "external": {"contract", "diag", "external"},
		"work": {"contract", "diag", "store", "config", "external", "work"}, "auth": {"contract", "diag", "store", "config", "external", "work", "auth"},
		"catalog": {"contract", "diag", "store", "config", "external", "work", "auth", "catalog"}, "adapter": {"contract", "diag", "config", "external"},
		"domain": {"contract", "diag", "store", "config", "work", "catalog", "auth"},
		"host":   {"contract", "diag", "store", "config", "external", "work", "auth", "catalog", "adapter", "domain", "host"},
		"cli":    {"contract", "diag", "store", "config", "external", "work", "auth", "catalog", "host", "cli"},
		"cmd":    {"contract", "diag", "store", "config", "external", "work", "auth", "catalog", "adapter", "domain", "host", "cli"},
	}
)

func toSet(items ...string) map[string]bool {
	m := make(map[string]bool, len(items))
	for _, it := range items {
		m[it] = true
	}
	return m
}

func checkWorkspace(rootDir, modPath string, allow AllowConfig) ([]Violation, error) {
	violations, err := checkFilesystemRules(rootDir)
	if err != nil {
		return nil, err
	}
	pkgs, err := packages.Load(&packages.Config{
		Mode: packages.NeedName | packages.NeedFiles | packages.NeedCompiledGoFiles | packages.NeedImports | packages.NeedTypes | packages.NeedSyntax | packages.NeedTypesInfo, Dir: rootDir,
	}, "./...")
	if err != nil {
		return nil, fmt.Errorf("load packages: %w", err)
	}
	magicAllowSet := make(map[string]bool, len(allow.MagicConstantFiles))
	for _, p := range allow.MagicConstantFiles {
		magicAllowSet[filepath.ToSlash(strings.TrimSpace(p))] = true
	}
	for _, pkg := range pkgs {
		for _, pkgErr := range pkg.Errors {
			return nil, fmt.Errorf("package %s compile error: %w", pkg.PkgPath, pkgErr)
		}
		if !strings.HasPrefix(pkg.PkgPath, modPath+"/") && pkg.PkgPath != modPath {
			continue
		}
		fromClass, ok := classifyPackage(pkg.PkgPath, modPath)
		if !ok {
			violations = append(violations, Violation{Rule: "AG-01", File: relPackageFile(rootDir, pkg), Message: fmt.Sprintf("package %q is outside allowed architectural layout", pkg.PkgPath)})
			continue
		}
		violations = append(violations, checkTypeInfoRules(rootDir, modPath, pkg, fromClass)...)
		violations = append(violations, checkSyntaxRules(rootDir, modPath, pkg, fromClass, allow, magicAllowSet)...)
	}
	slices.SortFunc(violations, func(a, b Violation) int {
		return cmp.Or(strings.Compare(a.Rule, b.Rule), strings.Compare(a.File, b.File), cmp.Compare(a.Line, b.Line), cmp.Compare(a.Col, b.Col), strings.Compare(a.Message, b.Message))
	})
	return slices.Compact(violations), nil
}

func checkFilesystemRules(rootDir string) ([]Violation, error) {
	var violations []Violation
	for _, top := range []string{"cmd", "internal", "tools"} {
		targetDir := filepath.Join(rootDir, top)
		if _, err := os.Stat(targetDir); err != nil {
			continue
		}
		isProd := top == "internal" || top == "cmd"
		if err := filepath.WalkDir(targetDir, func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			rel, relErr := filepath.Rel(rootDir, path)
			if relErr != nil {
				rel = path
			}
			relSlash := filepath.ToSlash(rel)
			nameLower := strings.ToLower(d.Name())
			if d.IsDir() {
				if isProd && bannedPkgOrDirNames[nameLower] {
					violations = append(violations, Violation{Rule: "AG-07", File: relSlash, Message: fmt.Sprintf("forbidden package directory name %q", d.Name())})
				}
				return nil
			}
			if strings.HasSuffix(nameLower, "_test.go") {
				violations = append(violations, Violation{Rule: "AG-09", File: relSlash, Line: 1, Col: 1, Message: fmt.Sprintf("test file %q is forbidden inside %s/ (all tests must reside under tests/)", d.Name(), top)})
				return nil
			}
			if isProd && strings.HasSuffix(nameLower, ".sql") {
				if rawSQL, rErr := os.ReadFile(path); rErr == nil {
					for _, badCol := range findBannedDDLColumns(string(rawSQL)) {
						violations = append(violations, Violation{Rule: "AG-07", File: relSlash, Line: 1, Col: 1, Message: fmt.Sprintf("SQL DDL column %q indicates versioning or legacy compatibility", badCol)})
					}
				}
			}
			if isProd && strings.HasSuffix(nameLower, ".go") {
				if bannedExactFileNames[nameLower] {
					violations = append(violations, Violation{Rule: "AG-07", File: relSlash, Line: 1, Col: 1, Message: fmt.Sprintf("forbidden generic filename %q", d.Name())})
				}
				for _, suf := range bannedFileSuffixes {
					if strings.HasSuffix(nameLower, suf) {
						violations = append(violations, Violation{Rule: "AG-07", File: relSlash, Line: 1, Col: 1, Message: fmt.Sprintf("forbidden filename suffix %q on %q", suf, d.Name())})
						break
					}
				}
			}
			return nil
		}); err != nil {
			return nil, err
		}
	}
	return violations, nil
}

func classifyPackage(pkgPath, modPath string) (pkgClass, bool) {
	if pkgPath == modPath {
		return pkgClass{layer: "root"}, false
	}
	rel := strings.TrimPrefix(pkgPath, modPath+"/")
	parts := strings.Split(rel, "/")
	switch parts[0] {
	case "tests":
		return pkgClass{layer: "tests", rel: rel}, true
	case "tools":
		name := ""
		if len(parts) >= 2 {
			name = parts[1]
		}
		return pkgClass{layer: "tools", name: name, rel: rel}, true
	case "cmd":
		if len(parts) >= 2 {
			return pkgClass{layer: "cmd", name: parts[1], rel: rel}, true
		}
	case "internal":
		if len(parts) >= 2 {
			if slices.Contains([]string{"contract", "diag", "store", "config", "external", "work", "auth", "catalog", "host", "cli"}, parts[1]) {
				return pkgClass{layer: parts[1], rel: rel}, true
			}
			if (parts[1] == "adapter" || parts[1] == "domain") && len(parts) >= 3 {
				return pkgClass{layer: parts[1], name: parts[2], rel: rel}, true
			}
			if bannedPkgOrDirNames[strings.ToLower(parts[1])] {
				return pkgClass{layer: "banned", name: parts[1], rel: rel}, true
			}
		}
	}
	return pkgClass{}, false
}

func isImportAllowed(from, to pkgClass, allow AllowConfig) (bool, string) {
	switch {
	case from.layer == "tests":
		return true, ""
	case to.layer == "tests":
		return false, fmt.Sprintf("%s may not import test package %s", from.rel, to.rel)
	case to.layer == "banned":
		return false, fmt.Sprintf("%s imports forbidden package %s", from.rel, to.rel)
	case from.layer == "tools":
		if (to.layer == "tools" && to.name == from.name) || to.layer == "contract" || (from.name == "contractgen" && slices.Contains([]string{"diag", "catalog", "host", "domain"}, to.layer)) {
			return true, ""
		}
		return false, fmt.Sprintf("tool %s may not import %s", from.rel, to.rel)
	case to.layer == "tools":
		return false, fmt.Sprintf("production package %s may not import tool package %s", from.rel, to.rel)
	case (from.layer == "adapter" || from.layer == "domain" || from.layer == "cmd") && to.layer == from.layer:
		if to.name == from.name {
			return true, ""
		}
		return false, fmt.Sprintf("sibling-%s import forbidden: %s -> %s", from.layer, from.rel, to.rel)
	case from.layer == "domain" && to.layer == "adapter":
		if dedicated, restricted := allow.DomainAdapters[from.name]; restricted && !slices.Contains(dedicated, to.name) {
			return false, fmt.Sprintf("domain %s is not permitted to import non-dedicated adapter %s", from.rel, to.rel)
		}
		return true, ""
	case slices.Contains(layerImports[from.layer], to.layer):
		return true, ""
	default:
		return false, fmt.Sprintf("layering DAG violation: %s (%s) may not import %s (%s)", from.rel, from.layer, to.rel, to.layer)
	}
}

func checkSingleUseRule(rootDir, authPath, storePath, diagPath string, pkg *packages.Package, ident *ast.Ident, obj types.Object, isDomain, isDomOrAdap, checkWP bool) []Violation {
	var out []Violation
	pkgPath := obj.Pkg().Path()
	name := obj.Name()
	if isDomain && pkgPath == authPath && obj.Parent() == obj.Pkg().Scope() && !allowedDomainAuthSymbols[name] {
		out = append(out, posViolation(rootDir, pkg.Fset, ident.Pos(), "AG-02", fmt.Sprintf("domain package %s may not reference internal/auth.%s", pkg.PkgPath, name)))
	}
	if checkWP {
		if pkgPath == storePath && name == "WritePool" {
			out = append(out, posViolation(rootDir, pkg.Fset, ident.Pos(), "AG-03", fmt.Sprintf("*store.WritePool is forbidden in %s", pkg.PkgPath)))
		}
		if fn, ok := obj.(*types.Func); ok && pkgPath == "database/sql" && (fn.Name() == "Begin" || fn.Name() == "BeginTx") {
			out = append(out, posViolation(rootDir, pkg.Fset, ident.Pos(), "AG-03", fmt.Sprintf("opening *sql.Tx via %s is forbidden in %s", fn.Name(), pkg.PkgPath)))
		}
	}
	if isDomOrAdap {
		switch {
		case pkgPath == "fmt" && strings.HasPrefix(name, "Print"):
			out = append(out, posViolation(rootDir, pkg.Fset, ident.Pos(), "AG-06", fmt.Sprintf("fmt.%s is forbidden in %s", name, pkg.PkgPath)))
		case pkgPath == "log":
			out = append(out, posViolation(rootDir, pkg.Fset, ident.Pos(), "AG-06", fmt.Sprintf("stdlib log.%s is forbidden in %s", name, pkg.PkgPath)))
		case pkgPath == "log/slog" && (strings.HasPrefix(name, "Error") || strings.HasPrefix(name, "Warn") || name == "LevelError" || name == "LevelWarn"):
			out = append(out, posViolation(rootDir, pkg.Fset, ident.Pos(), "AG-06", fmt.Sprintf("slog.%s is forbidden in %s", name, pkg.PkgPath)))
		case pkgPath == diagPath && name == "LogFailure":
			out = append(out, posViolation(rootDir, pkg.Fset, ident.Pos(), "AG-06", fmt.Sprintf("(*diag.Stream).LogFailure is forbidden in %s", pkg.PkgPath)))
		}
	}
	return out
}

func checkTypeInfoRules(rootDir, modPath string, pkg *packages.Package, from pkgClass) []Violation {
	var violations []Violation
	authPath := modPath + "/internal/auth"
	storePath := modPath + "/internal/store"
	diagPath := modPath + "/internal/diag"
	isDomain := from.layer == "domain"
	isDomOrAdap := from.layer == "domain" || from.layer == "adapter"
	checkWP := !slices.Contains([]string{"tests", "store", "work", "host"}, from.layer)
	if !isDomain && !isDomOrAdap && !checkWP {
		return nil
	}
	for ident, obj := range pkg.TypesInfo.Uses {
		if obj != nil && obj.Pkg() != nil {
			violations = append(violations, checkSingleUseRule(rootDir, authPath, storePath, diagPath, pkg, ident, obj, isDomain, isDomOrAdap, checkWP)...)
		}
	}
	if isDomain {
		for expr, tv := range pkg.TypesInfo.Types {
			for _, tn := range extractNamedTypesFromPkg(tv.Type, authPath) {
				if !allowedDomainAuthSymbols[tn] {
					violations = append(violations, posViolation(rootDir, pkg.Fset, expr.Pos(), "AG-02", fmt.Sprintf("domain package %s may not hold value of type internal/auth.%s", pkg.PkgPath, tn)))
				}
			}
		}
	}
	if checkWP {
		for ident, obj := range pkg.TypesInfo.Defs {
			if obj != nil && obj.Type() != nil && slices.Contains(extractNamedTypesFromPkg(obj.Type(), storePath), "WritePool") {
				violations = append(violations, posViolation(rootDir, pkg.Fset, ident.Pos(), "AG-03", fmt.Sprintf("*store.WritePool binding %q is forbidden in %s", ident.Name, pkg.PkgPath)))
			}
		}
	}
	return violations
}

func extractNamedTypesFromPkg(t types.Type, targetPkgPath string) []string {
	var found []string
	visited := map[types.Type]bool{}
	var walk func(curr types.Type)
	walk = func(curr types.Type) {
		if curr == nil || visited[curr] {
			return
		}
		visited[curr] = true
		switch tt := curr.(type) {
		case *types.Alias:
			if obj := tt.Obj(); obj != nil && obj.Pkg() != nil && obj.Pkg().Path() == targetPkgPath {
				found = append(found, obj.Name())
			}
			walk(types.Unalias(tt))
		case *types.Named:
			if obj := tt.Obj(); obj != nil && obj.Pkg() != nil && obj.Pkg().Path() == targetPkgPath {
				found = append(found, obj.Name())
			}
		case interface{ Elem() types.Type }:
			if m, isMap := curr.(*types.Map); isMap {
				walk(m.Key())
			}
			walk(tt.Elem())
		case *types.Tuple:
			for i := range tt.Len() {
				walk(tt.At(i).Type())
			}
		case *types.Signature:
			walk(tt.Params())
			walk(tt.Results())
		}
	}
	walk(t)
	return found
}

func posViolation(rootDir string, fset *token.FileSet, pos token.Pos, rule, msg string) Violation {
	p := fset.Position(pos)
	return Violation{Rule: rule, File: relNodeFile(rootDir, fset, pos), Line: p.Line, Col: p.Column, Message: msg}
}

func relNodeFile(rootDir string, fset *token.FileSet, pos token.Pos) string {
	p := fset.Position(pos)
	if r, err := filepath.Rel(rootDir, p.Filename); err == nil {
		return filepath.ToSlash(r)
	}
	return filepath.ToSlash(p.Filename)
}

func relPackageFile(rootDir string, pkg *packages.Package) string {
	if len(pkg.GoFiles) == 0 {
		return pkg.PkgPath
	}
	if r, err := filepath.Rel(rootDir, pkg.GoFiles[0]); err == nil {
		return filepath.ToSlash(r)
	}
	return filepath.ToSlash(pkg.GoFiles[0])
}
