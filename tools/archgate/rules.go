package main

import (
	"cmp"
	"fmt"
	"go/ast"
	"go/constant"
	"go/token"
	"go/types"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strconv"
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
			relSlash, nameLower := filepath.ToSlash(rel), strings.ToLower(d.Name())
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
func checkTypeInfoRules(rootDir, modPath string, pkg *packages.Package, from pkgClass) []Violation {
	var violations []Violation
	authPath, storePath, diagPath := modPath+"/internal/auth", modPath+"/internal/store", modPath+"/internal/diag"
	isDomain, isDomOrAdap := from.layer == "domain", from.layer == "domain" || from.layer == "adapter"
	checkWP := !slices.Contains([]string{"tests", "store", "work", "host"}, from.layer)
	if !isDomain && !isDomOrAdap && !checkWP {
		return nil
	}
	for ident, obj := range pkg.TypesInfo.Uses {
		if obj == nil || obj.Pkg() == nil {
			continue
		}
		pkgPath, name := obj.Pkg().Path(), obj.Name()
		if isDomain && pkgPath == authPath && obj.Parent() == obj.Pkg().Scope() && !allowedDomainAuthSymbols[name] {
			violations = append(violations, posViolation(rootDir, pkg.Fset, ident.Pos(), "AG-02", fmt.Sprintf("domain package %s may not reference internal/auth.%s", pkg.PkgPath, name)))
		}
		if checkWP {
			if pkgPath == storePath && name == "WritePool" {
				violations = append(violations, posViolation(rootDir, pkg.Fset, ident.Pos(), "AG-03", fmt.Sprintf("*store.WritePool is forbidden in %s", pkg.PkgPath)))
			}
			if fn, ok := obj.(*types.Func); ok && pkgPath == "database/sql" && (fn.Name() == "Begin" || fn.Name() == "BeginTx") {
				violations = append(violations, posViolation(rootDir, pkg.Fset, ident.Pos(), "AG-03", fmt.Sprintf("opening *sql.Tx via %s is forbidden in %s", fn.Name(), pkg.PkgPath)))
			}
		}
		if isDomOrAdap {
			switch {
			case pkgPath == "fmt" && strings.HasPrefix(name, "Print"):
				violations = append(violations, posViolation(rootDir, pkg.Fset, ident.Pos(), "AG-06", fmt.Sprintf("fmt.%s is forbidden in %s", name, pkg.PkgPath)))
			case pkgPath == "log":
				violations = append(violations, posViolation(rootDir, pkg.Fset, ident.Pos(), "AG-06", fmt.Sprintf("stdlib log.%s is forbidden in %s", name, pkg.PkgPath)))
			case pkgPath == "log/slog" && (strings.HasPrefix(name, "Error") || strings.HasPrefix(name, "Warn") || name == "LevelError" || name == "LevelWarn"):
				violations = append(violations, posViolation(rootDir, pkg.Fset, ident.Pos(), "AG-06", fmt.Sprintf("slog.%s is forbidden in %s", name, pkg.PkgPath)))
			case pkgPath == diagPath && name == "LogFailure":
				violations = append(violations, posViolation(rootDir, pkg.Fset, ident.Pos(), "AG-06", fmt.Sprintf("(*diag.Stream).LogFailure is forbidden in %s", pkg.PkgPath)))
			}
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
func checkSyntaxRules(rootDir, modPath string, pkg *packages.Package, from pkgClass, allow AllowConfig, magicAllowSet map[string]bool) []Violation {
	var violations []Violation
	isProd := productionLayers[from.layer]
	checkGoroutines := isProd && !slices.Contains([]string{"work", "external", "host"}, from.layer) && (from.layer != "cmd" || from.name != "desktop")
	checkMagic := from.layer == "domain" || from.layer == "adapter"
	for _, file := range pkg.Syntax {
		if from.layer != "banned" {
			for _, imp := range file.Imports {
				impPath, err := strconv.Unquote(imp.Path.Value)
				if err != nil || (impPath != modPath && !strings.HasPrefix(impPath, modPath+"/")) {
					continue
				}
				if toClass, ok := classifyPackage(impPath, modPath); !ok {
					violations = append(violations, posViolation(rootDir, pkg.Fset, imp.Pos(), "AG-01", fmt.Sprintf("import of unrecognized internal package %q", impPath)))
				} else if allowed, reason := isImportAllowed(from, toClass, allow); !allowed {
					violations = append(violations, posViolation(rootDir, pkg.Fset, imp.Pos(), "AG-01", reason))
				}
			}
		}
		if isProd {
			violations = append(violations, checkAG05File(rootDir, pkg, from, file)...)
			if pkgName := file.Name.Name; bannedPkgOrDirNames[strings.ToLower(pkgName)] {
				violations = append(violations, posViolation(rootDir, pkg.Fset, file.Name.Pos(), "AG-07", fmt.Sprintf("forbidden package name %q", pkgName)))
			}
		}
		if !isProd && !checkMagic {
			continue
		}
		fileAllowed, checkedExprs, visitedLits := magicAllowSet[relNodeFile(rootDir, pkg.Fset, file.Pos())], map[ast.Expr]bool{}, map[*ast.BasicLit]bool{}
		var stack []ast.Node
		var walk func(n ast.Node)
		walk = func(n ast.Node) {
			if n == nil {
				return
			}
			stack = append(stack, n)
			defer func() { stack = stack[:len(stack)-1] }()
			if checkGoroutines {
				if goStmt, ok := n.(*ast.GoStmt); ok {
					violations = append(violations, posViolation(rootDir, pkg.Fset, goStmt.Go, "AG-04", fmt.Sprintf("goroutine spawn ('go ...') is forbidden in %s", from.rel)))
				}
			}
			if isProd {
				if st, ok := n.(*ast.StructType); ok && st.Fields != nil {
					for _, field := range st.Fields.List {
						if len(field.Names) == 0 {
							if emb := embeddedTypeName(field.Type); emb != "" && isBannedIdent(emb) {
								violations = append(violations, posViolation(rootDir, pkg.Fset, field.Type.Pos(), "AG-07", fmt.Sprintf("embedded struct field %q indicates versioning or legacy compatibility", emb)))
							}
						}
						for _, nameIdent := range field.Names {
							if isBannedIdent(nameIdent.Name) {
								violations = append(violations, posViolation(rootDir, pkg.Fset, nameIdent.Pos(), "AG-07", fmt.Sprintf("struct field %q indicates versioning or legacy compatibility", nameIdent.Name)))
							}
						}
						if field.Tag != nil {
							if rawTag, err := strconv.Unquote(field.Tag.Value); err == nil {
								if jsonName := strings.Split(reflect.StructTag(rawTag).Get("json"), ",")[0]; jsonName != "" && jsonName != "-" && isBannedIdent(jsonName) {
									violations = append(violations, posViolation(rootDir, pkg.Fset, field.Tag.Pos(), "AG-07", fmt.Sprintf("JSON struct tag %q indicates versioning or legacy compatibility", jsonName)))
								}
							}
						}
					}
				}
				if expr, ok := n.(ast.Expr); ok && !checkedExprs[expr] {
					if tv, hasTV := pkg.TypesInfo.Types[expr]; hasTV && tv.Value != nil && tv.Value.Kind() == constant.String {
						if bin, isBin := expr.(*ast.BinaryExpr); isBin {
							checkedExprs[bin.X], checkedExprs[bin.Y] = true, true
						}
						for _, badCol := range findBannedDDLColumns(constant.StringVal(tv.Value)) {
							violations = append(violations, posViolation(rootDir, pkg.Fset, expr.Pos(), "AG-07", fmt.Sprintf("SQL DDL column %q indicates versioning or legacy compatibility", badCol)))
						}
					}
				}
			}
			if checkMagic {
				if un, ok := n.(*ast.UnaryExpr); ok && (un.Op == token.SUB || un.Op == token.ADD) {
					if lit, isLit := un.X.(*ast.BasicLit); isLit && (lit.Kind == token.INT || lit.Kind == token.FLOAT) {
						visitedLits[lit] = true
						sign := ""
						if un.Op == token.SUB {
							sign = "-"
						}
						if !isMagicLiteralExempt(pkg.TypesInfo, un, sign+lit.Value, lit.Value, stack[:len(stack)-1], fileAllowed) {
							violations = append(violations, posViolation(rootDir, pkg.Fset, un.Pos(), "AG-08", fmt.Sprintf("unregistered magic numeric literal %s%s", sign, lit.Value)))
						}
						return
					}
				}
				if lit, ok := n.(*ast.BasicLit); ok && (lit.Kind == token.INT || lit.Kind == token.FLOAT) {
					if !visitedLits[lit] && !isMagicLiteralExempt(pkg.TypesInfo, lit, lit.Value, lit.Value, stack[:len(stack)-1], fileAllowed) {
						violations = append(violations, posViolation(rootDir, pkg.Fset, lit.Pos(), "AG-08", fmt.Sprintf("unregistered magic numeric literal %s", lit.Value)))
					}
					return
				}
			}
			ast.Inspect(n, func(child ast.Node) bool {
				if child != n {
					walk(child)
					return false
				}
				return true
			})
		}
		walk(file)
	}
	return violations
}
func checkAG05File(rootDir string, pkg *packages.Package, from pkgClass, file *ast.File) []Violation {
	var violations []Violation
	baseLower, relLower := strings.ToLower(filepath.Base(pkg.Fset.Position(file.Pos()).Filename)), strings.ToLower(from.rel)
	isPipe := from.layer == "external" && (strings.Contains(baseLower, "pipe") || strings.Contains(relLower, "/pipe"))
	isTunnel := from.layer == "external" && (strings.Contains(baseLower, "tunnel") || strings.Contains(relLower, "/tunnel"))
	directCallIdents := map[*ast.Ident]bool{}
	ast.Inspect(file, func(n ast.Node) bool {
		if call, ok := n.(*ast.CallExpr); ok {
			if id, fnObj := calledFuncIdentAndObj(pkg.TypesInfo, call); fnObj != nil && fnObj.Pkg() != nil && fnObj.Pkg().Path() == "net" {
				if id != nil {
					directCallIdents[id] = true
				}
				if isTunnel {
					if addrArg, hasAddr := extractListenAddrArg(fnObj, call); hasAddr && !verifyTunnelLoopbackAddr(pkg.TypesInfo, file, call, addrArg) {
						violations = append(violations, posViolation(rootDir, pkg.Fset, call.Pos(), "AG-05", "tunnel TCP listener in internal/external must bind 127.0.0.1"))
					}
				}
			}
		}
		return true
	})
	ast.Inspect(file, func(n ast.Node) bool {
		if id, ok := n.(*ast.Ident); ok {
			obj := pkg.TypesInfo.Uses[id]
			if obj == nil || obj.Pkg() == nil || obj.Pkg().Path() != "net" || !netListenSymbols[obj.Name()] {
				return true
			}
			if !isPipe && !isTunnel && obj.Parent() == obj.Pkg().Scope() {
				violations = append(violations, posViolation(rootDir, pkg.Fset, id.Pos(), "AG-05", fmt.Sprintf("net.%s is only allowed in internal/external pipe/tunnel files", obj.Name())))
			} else if isTunnel && obj.Name() != "ListenConfig" {
				if _, isFn := obj.(*types.Func); isFn && !directCallIdents[id] {
					violations = append(violations, posViolation(rootDir, pkg.Fset, id.Pos(), "AG-05", fmt.Sprintf("net.%s function value aliasing is forbidden in tunnel files", obj.Name())))
				}
			}
		}
		return true
	})
	return violations
}
func extractListenAddrArg(fnObj *types.Func, call *ast.CallExpr) (ast.Expr, bool) {
	sig, ok := fnObj.Type().(*types.Signature)
	if !ok {
		return nil, false
	}
	if sig.Recv() == nil && slices.Contains([]string{"Listen", "ListenPacket", "ListenTCP", "ListenUDP", "ListenIP", "ListenUnix"}, fnObj.Name()) && len(call.Args) >= 2 {
		return call.Args[1], true
	}
	if sig.Recv() != nil && strings.Contains(sig.Recv().Type().String(), "net.ListenConfig") && (fnObj.Name() == "Listen" || fnObj.Name() == "ListenPacket") && len(call.Args) >= 3 {
		return call.Args[2], true
	}
	return nil, false
}
func verifyTunnelLoopbackAddr(info *types.Info, file *ast.File, call *ast.CallExpr, addrArg ast.Expr) bool {
	if tv, ok := info.Types[addrArg]; ok && tv.Value != nil && tv.Value.Kind() == constant.String {
		return strings.HasPrefix(constant.StringVal(tv.Value), "127.0.0.1:")
	}
	scopeNode := ast.Node(call)
	for _, decl := range file.Decls {
		if fn, ok := decl.(*ast.FuncDecl); ok && fn.Body != nil && fn.Pos() <= call.Pos() && call.End() <= fn.End() {
			scopeNode = fn.Body
			break
		}
	}
	hasLoopback, hasWildcard := false, false
	isInt := func(e ast.Expr, want int64) bool {
		tv, ok := info.Types[e]
		if !ok || tv.Value == nil || tv.Value.Kind() != constant.Int {
			return false
		}
		v, exact := constant.Int64Val(tv.Value)
		return exact && v == want
	}
	ast.Inspect(scopeNode, func(n ast.Node) bool {
		switch lit := n.(type) {
		case *ast.BasicLit:
			if lit.Kind == token.STRING {
				if s, err := strconv.Unquote(lit.Value); err == nil {
					hasLoopback = hasLoopback || s == "127.0.0.1" || strings.HasPrefix(s, "127.0.0.1:")
					hasWildcard = hasWildcard || strings.Contains(s, "0.0.0.0") || strings.Contains(s, "[::]") || strings.HasPrefix(s, ":")
				}
			}
		case *ast.CallExpr:
			if _, fn := calledFuncIdentAndObj(info, lit); fn != nil && fn.Pkg() != nil && fn.Pkg().Path() == "net" && fn.Name() == "IPv4" && len(lit.Args) == 4 &&
				isInt(lit.Args[0], 127) && isInt(lit.Args[1], 0) && isInt(lit.Args[2], 0) && isInt(lit.Args[3], 1) {
				hasLoopback = true
			}
		}
		return true
	})
	return hasLoopback && !hasWildcard
}
func calledFuncIdentAndObj(info *types.Info, call *ast.CallExpr) (*ast.Ident, *types.Func) {
	switch fn := ast.Unparen(call.Fun).(type) {
	case *ast.Ident:
		if obj, ok := info.Uses[fn].(*types.Func); ok {
			return fn, obj
		}
	case *ast.SelectorExpr:
		if obj, ok := info.Uses[fn.Sel].(*types.Func); ok {
			return fn.Sel, obj
		}
	}
	return nil, nil
}
func embeddedTypeName(expr ast.Expr) string {
	expr = ast.Unparen(expr)
	if star, ok := expr.(*ast.StarExpr); ok {
		expr = ast.Unparen(star.X)
	}
	switch t := expr.(type) {
	case *ast.Ident:
		return t.Name
	case *ast.SelectorExpr:
		return t.Sel.Name
	}
	return ""
}
func isBannedIdent(ident string) bool {
	norm := reCamel1.ReplaceAllString(reCamel2.ReplaceAllString(ident, "${1}_${2}"), "${1}_${2}")
	for _, tok := range strings.FieldsFunc(strings.ToLower(norm), func(r rune) bool { return r == '_' || r == '-' || r == ' ' }) {
		if bannedIdents[tok] {
			return true
		}
	}
	return false
}
func findBannedDDLColumns(sqlText string) []string {
	clean := reSQLComment.ReplaceAllString(sqlText, " ")
	var bad []string
	for _, loc := range reCreateTable.FindAllStringIndex(clean, -1) {
		depth, inSingle, segStart := 1, false, loc[1]
		checkSeg := func(seg string) {
			if m := reFirstSQLCol.FindStringSubmatch(seg); len(m) == 5 {
				col := cmp.Or(m[1], m[2], m[3], m[4])
				if col != "" && !sqlTableConstraints[strings.ToUpper(col)] && isBannedIdent(col) {
					bad = append(bad, col)
				}
			}
		}
		for i := loc[1]; i < len(clean) && depth > 0; i++ {
			switch ch := clean[i]; {
			case ch == '\'':
				inSingle = !inSingle
			case inSingle:
			case ch == '(':
				depth++
			case ch == ')':
				if depth--; depth == 0 {
					checkSeg(clean[segStart:i])
				}
			case ch == ',' && depth == 1:
				checkSeg(clean[segStart:i])
				segStart = i + 1
			}
		}
	}
	return bad
}
func isMagicLiteralExempt(info *types.Info, target ast.Node, signedRaw, unsignedRaw string, ancestors []ast.Node, fileInAllowTOML bool) bool {
	lowUnsigned := strings.ToLower(strings.ReplaceAll(unsignedRaw, "_", ""))
	if strings.HasPrefix(lowUnsigned, "0x") || strings.HasPrefix(lowUnsigned, "0o") || strings.HasPrefix(lowUnsigned, "0b") {
		return true
	}
	cleanSigned := strings.ReplaceAll(signedRaw, "_", "")
	if iVal, err := strconv.ParseInt(cleanSigned, 10, 64); err == nil {
		if iVal == -1 || iVal == 0 || iVal == 1 || iVal == 2 || iVal == 100 || isStrconvRadixOrBitSizeArg(info, target, iVal, ancestors) {
			return true
		}
	} else if fVal, fErr := strconv.ParseFloat(cleanSigned, 64); fErr == nil && (fVal == -1 || fVal == 0 || fVal == 1 || fVal == 2 || fVal == 100) {
		return true
	}
	inConstDecl, child := false, target
	for i := len(ancestors) - 1; i >= 0; i-- {
		switch anc := ancestors[i].(type) {
		case *ast.GenDecl:
			inConstDecl = inConstDecl || anc.Tok == token.CONST
		case *ast.BinaryExpr:
			if (anc.Op == token.SHL || anc.Op == token.SHR) && (child == anc.X || child == anc.Y) {
				return true
			}
		case *ast.IndexExpr:
			if child == anc.Index {
				return true
			}
		case *ast.SliceExpr:
			if child != anc.X {
				return true
			}
		}
		if _, isParen := ancestors[i].(*ast.ParenExpr); !isParen {
			child = ancestors[i]
		}
	}
	return inConstDecl && fileInAllowTOML
}
func isStrconvRadixOrBitSizeArg(info *types.Info, target ast.Node, val int64, ancestors []ast.Node) bool {
	if info == nil {
		return false
	}
	argNode, callIdx := target, len(ancestors)-1
	for callIdx >= 0 {
		if _, isParen := ancestors[callIdx].(*ast.ParenExpr); !isParen {
			break
		}
		argNode, callIdx = ancestors[callIdx], callIdx-1
	}
	if callIdx < 0 {
		return false
	}
	call, ok := ancestors[callIdx].(*ast.CallExpr)
	if !ok {
		return false
	}
	_, fnObj := calledFuncIdentAndObj(info, call)
	if fnObj == nil || fnObj.Pkg() == nil || fnObj.Pkg().Path() != "strconv" {
		return false
	}
	rule, ok := strconvArgRules[fnObj.Name()]
	if !ok {
		return false
	}
	argPos := slices.IndexFunc(call.Args, func(a ast.Expr) bool { return a == argNode })
	return (argPos == rule[0] && (val == 2 || val == 8 || val == 10 || val == 16)) || (argPos == rule[1] && (val == 8 || val == 16 || val == 32 || val == 64))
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
