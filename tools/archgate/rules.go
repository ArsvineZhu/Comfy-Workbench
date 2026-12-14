package main

import (
	"fmt"
	"go/ast"
	"go/constant"
	"go/token"
	"go/types"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"unicode"

	"golang.org/x/tools/go/packages"
)

// Violation represents a single architectural rule failure with exact source location.
type Violation struct {
	Rule    string
	File    string
	Line    int
	Col     int
	Message string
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

// AllowConfig holds parsed settings from tools/archgate/allow.toml.
type AllowConfig struct {
	MagicConstantFiles []string            `toml:"magic_constant_files"`
	DomainAdapters     map[string][]string `toml:"domain_adapters"`
}

type pkgClass struct {
	layer string
	name  string
	rel   string
}

var allowedDomainAuthSymbols = map[string]bool{
	"Access":        true,
	"ImageLevel":    true,
	"WriteMode":     true,
	"WriteDirect":   true,
	"WriteProposal": true,
	"Snapshotter":   true,
	"Requirement":   true,
	"Public":        true,
	"Metadata":      true,
	"Area":          true,
	"OwnerOnly":     true,
}

var bannedFileSuffixes = []string{
	"_ops.go",
	"_helpers.go",
	"_utils.go",
	"_common.go",
	"_misc.go",
	"_manager.go",
}

var bannedExactFileNames = map[string]bool{
	"util.go":    true,
	"utils.go":   true,
	"common.go":  true,
	"helper.go":  true,
	"helpers.go": true,
	"misc.go":    true,
}

var bannedPkgOrDirNames = map[string]bool{
	"util":    true,
	"utils":   true,
	"common":  true,
	"legacy":  true,
	"compat":  true,
	"shim":    true,
	"helpers": true,
	"misc":    true,
}

var netListenSymbols = map[string]bool{
	"Listen":       true,
	"ListenConfig": true,
	"ListenTCP":    true,
	"ListenUnix":   true,
	"ListenPacket": true,
	"ListenUDP":    true,
	"ListenIP":     true,
}

func checkWorkspace(rootDir, modPath string, allow AllowConfig) ([]Violation, error) {
	var violations []Violation

	// Filesystem passes for AG-09 and AG-07 (catches unimported files too).
	fsViolations, err := checkFilesystemRules(rootDir)
	if err != nil {
		return nil, err
	}
	violations = append(violations, fsViolations...)

	cfg := &packages.Config{
		Mode: packages.NeedName |
			packages.NeedFiles |
			packages.NeedCompiledGoFiles |
			packages.NeedImports |
			packages.NeedTypes |
			packages.NeedSyntax |
			packages.NeedTypesInfo,
		Dir:   rootDir,
		Tests: false,
	}

	pkgs, err := packages.Load(cfg, "./...")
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
			violations = append(violations, Violation{
				Rule:    "AG-01",
				File:    relPackageFile(rootDir, pkg),
				Message: fmt.Sprintf("package %q is outside allowed architectural layout", pkg.PkgPath),
			})
			continue
		}

		violations = append(violations, checkAG01Imports(rootDir, modPath, pkg, fromClass, allow)...)

		if fromClass.layer == "domain" {
			violations = append(violations, checkAG02DomainAuth(rootDir, modPath, pkg)...)
		}

		if fromClass.layer != "tests" &&
			fromClass.layer != "store" &&
			fromClass.layer != "work" &&
			fromClass.layer != "host" {
			violations = append(violations, checkAG03WritePool(rootDir, modPath, pkg)...)
		}

		if isProductionLayer(fromClass.layer) {
			violations = append(violations, checkAG04Goroutines(rootDir, pkg, fromClass)...)
			violations = append(violations, checkAG05NetListen(rootDir, pkg, fromClass)...)
			violations = append(violations, checkAG07AST(rootDir, pkg)...)
		}

		if fromClass.layer == "domain" || fromClass.layer == "adapter" {
			violations = append(violations, checkAG06Logging(rootDir, modPath, pkg)...)
			violations = append(violations, checkAG08MagicNumbers(rootDir, pkg, magicAllowSet)...)
		}
	}

	slices.SortFunc(violations, func(a, b Violation) int {
		if c := strings.Compare(a.Rule, b.Rule); c != 0 {
			return c
		}
		if c := strings.Compare(a.File, b.File); c != 0 {
			return c
		}
		if a.Line != b.Line {
			return a.Line - b.Line
		}
		if a.Col != b.Col {
			return a.Col - b.Col
		}
		return strings.Compare(a.Message, b.Message)
	})

	return dedupViolations(violations), nil
}

func dedupViolations(in []Violation) []Violation {
	if len(in) <= 1 {
		return in
	}
	out := make([]Violation, 0, len(in))
	for i, v := range in {
		if i > 0 && v == in[i-1] {
			continue
		}
		out = append(out, v)
	}
	return out
}

func checkFilesystemRules(rootDir string) ([]Violation, error) {
	var violations []Violation

	// AG-09: Zero *_test.go files inside cmd/, internal/, or tools/.
	for _, top := range []string{"cmd", "internal", "tools"} {
		targetDir := filepath.Join(rootDir, top)
		if _, err := os.Stat(targetDir); err != nil {
			continue
		}
		walkErr := filepath.WalkDir(targetDir, func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			rel, relErr := filepath.Rel(rootDir, path)
			if relErr != nil {
				rel = path
			}
			relSlash := filepath.ToSlash(rel)

			if d.IsDir() {
				if (top == "internal" || top == "cmd") && bannedPkgOrDirNames[strings.ToLower(d.Name())] {
					violations = append(violations, Violation{
						Rule:    "AG-07",
						File:    relSlash,
						Message: fmt.Sprintf("forbidden package directory name %q", d.Name()),
					})
				}
				return nil
			}

			nameLower := strings.ToLower(d.Name())
			if strings.HasSuffix(nameLower, "_test.go") {
				violations = append(violations, Violation{
					Rule:    "AG-09",
					File:    relSlash,
					Line:    1,
					Col:     1,
					Message: fmt.Sprintf("test file %q is forbidden inside %s/ (all tests must reside under tests/)", d.Name(), top),
				})
				return nil
			}

			if (top == "internal" || top == "cmd") && strings.HasSuffix(nameLower, ".go") {
				if bannedExactFileNames[nameLower] {
					violations = append(violations, Violation{
						Rule:    "AG-07",
						File:    relSlash,
						Line:    1,
						Col:     1,
						Message: fmt.Sprintf("forbidden generic filename %q", d.Name()),
					})
				}
				for _, suf := range bannedFileSuffixes {
					if strings.HasSuffix(nameLower, suf) {
						violations = append(violations, Violation{
							Rule:    "AG-07",
							File:    relSlash,
							Line:    1,
							Col:     1,
							Message: fmt.Sprintf("forbidden filename suffix %q on %q", suf, d.Name()),
						})
						break
					}
				}
			}
			return nil
		})
		if walkErr != nil {
			return nil, walkErr
		}
	}
	return violations, nil
}

func classifyPackage(pkgPath, modPath string) (pkgClass, bool) {
	if pkgPath == modPath {
		return pkgClass{layer: "root", rel: ""}, false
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
		if len(parts) < 2 {
			return pkgClass{}, false
		}
		return pkgClass{layer: "cmd", name: parts[1], rel: rel}, true
	case "internal":
		if len(parts) < 2 {
			return pkgClass{}, false
		}
		switch parts[1] {
		case "contract", "diag", "store", "config", "external", "work", "auth", "catalog", "host", "cli":
			return pkgClass{layer: parts[1], rel: rel}, true
		case "adapter":
			if len(parts) < 3 {
				return pkgClass{}, false
			}
			return pkgClass{layer: "adapter", name: parts[2], rel: rel}, true
		case "domain":
			if len(parts) < 3 {
				return pkgClass{}, false
			}
			return pkgClass{layer: "domain", name: parts[2], rel: rel}, true
		default:
			if bannedPkgOrDirNames[strings.ToLower(parts[1])] {
				return pkgClass{layer: "banned", name: parts[1], rel: rel}, true
			}
			return pkgClass{}, false
		}
	default:
		return pkgClass{}, false
	}
}

func isProductionLayer(layer string) bool {
	switch layer {
	case "contract", "diag", "store", "config", "external", "work", "auth", "catalog", "adapter", "domain", "host", "cli", "cmd", "banned":
		return true
	default:
		return false
	}
}

func checkAG01Imports(rootDir, modPath string, pkg *packages.Package, from pkgClass, allow AllowConfig) []Violation {
	var violations []Violation
	if from.layer == "banned" {
		return violations
	}

	for _, file := range pkg.Syntax {
		for _, imp := range file.Imports {
			impPath, err := strconv.Unquote(imp.Path.Value)
			if err != nil {
				continue
			}
			if impPath != modPath && !strings.HasPrefix(impPath, modPath+"/") {
				continue
			}
			toClass, ok := classifyPackage(impPath, modPath)
			if !ok {
				violations = append(violations, posViolation(rootDir, pkg.Fset, imp.Pos(), "AG-01",
					fmt.Sprintf("import of unrecognized internal package %q", impPath)))
				continue
			}
			if allowed, reason := isImportAllowed(from, toClass, allow); !allowed {
				violations = append(violations, posViolation(rootDir, pkg.Fset, imp.Pos(), "AG-01", reason))
			}
		}
	}
	return violations
}

func isImportAllowed(from, to pkgClass, allow AllowConfig) (bool, string) {
	if from.layer == "tests" {
		return true, ""
	}
	if to.layer == "tests" {
		return false, fmt.Sprintf("%s may not import test package %s", from.rel, to.rel)
	}
	if to.layer == "banned" {
		return false, fmt.Sprintf("%s imports forbidden package %s", from.rel, to.rel)
	}
	if from.layer == "tools" {
		if to.layer == "tools" && to.name == from.name {
			return true, ""
		}
		if to.layer == "contract" {
			return true, ""
		}
		if from.name == "contractgen" {
			switch to.layer {
			case "diag", "catalog", "host", "domain":
				return true, ""
			}
		}
		return false, fmt.Sprintf("tool %s may not import %s", from.rel, to.rel)
	}
	if to.layer == "tools" {
		return false, fmt.Sprintf("production package %s may not import tool package %s", from.rel, to.rel)
	}

	switch from.layer {
	case "contract":
		if to.layer == "contract" {
			return true, ""
		}
	case "diag":
		if to.layer == "contract" || to.layer == "diag" {
			return true, ""
		}
	case "store":
		if to.layer == "contract" || to.layer == "diag" || to.layer == "store" {
			return true, ""
		}
	case "config":
		if to.layer == "contract" || to.layer == "diag" || to.layer == "config" {
			return true, ""
		}
	case "external":
		if to.layer == "contract" || to.layer == "diag" || to.layer == "external" {
			return true, ""
		}
	case "work":
		switch to.layer {
		case "contract", "diag", "store", "config", "external", "work":
			return true, ""
		}
	case "auth":
		switch to.layer {
		case "contract", "diag", "store", "config", "external", "work", "auth":
			return true, ""
		}
	case "catalog":
		switch to.layer {
		case "contract", "diag", "store", "config", "external", "work", "auth", "catalog":
			return true, ""
		}
	case "adapter":
		if to.layer == "adapter" {
			if to.name == from.name {
				return true, ""
			}
			return false, fmt.Sprintf("sibling-adapter import forbidden: %s -> %s", from.rel, to.rel)
		}
		switch to.layer {
		case "contract", "diag", "config", "external":
			return true, ""
		}
	case "domain":
		if to.layer == "domain" {
			if to.name == from.name {
				return true, ""
			}
			return false, fmt.Sprintf("sibling-domain import forbidden: %s -> %s", from.rel, to.rel)
		}
		if to.layer == "adapter" {
			if dedicated, restricted := allow.DomainAdapters[from.name]; restricted && len(dedicated) > 0 {
				if !slices.Contains(dedicated, to.name) {
					return false, fmt.Sprintf("domain %s is not permitted to import non-dedicated adapter %s", from.rel, to.rel)
				}
			}
			return true, ""
		}
		switch to.layer {
		case "contract", "diag", "store", "config", "work", "catalog", "auth":
			return true, ""
		}
	case "host":
		switch to.layer {
		case "contract", "diag", "store", "config", "external", "work", "auth", "catalog", "adapter", "domain", "host":
			return true, ""
		}
	case "cli":
		switch to.layer {
		case "contract", "diag", "store", "config", "external", "work", "auth", "catalog", "host", "cli":
			return true, ""
		}
	case "cmd":
		if to.layer == "cmd" {
			if to.name == from.name {
				return true, ""
			}
			return false, fmt.Sprintf("cross-command import forbidden: %s -> %s", from.rel, to.rel)
		}
		switch to.layer {
		case "contract", "diag", "store", "config", "external", "work", "auth", "catalog", "adapter", "domain", "host", "cli":
			return true, ""
		}
	}

	return false, fmt.Sprintf("layering DAG violation: %s (%s) may not import %s (%s)", from.rel, from.layer, to.rel, to.layer)
}

func checkAG02DomainAuth(rootDir, modPath string, pkg *packages.Package) []Violation {
	var violations []Violation
	authPath := modPath + "/internal/auth"

	for ident, obj := range pkg.TypesInfo.Uses {
		if obj == nil || obj.Pkg() == nil || obj.Pkg().Path() != authPath {
			continue
		}
		// Check top-level symbols exported from internal/auth.
		if obj.Parent() == obj.Pkg().Scope() {
			if !allowedDomainAuthSymbols[obj.Name()] {
				violations = append(violations, posViolation(rootDir, pkg.Fset, ident.Pos(), "AG-02",
					fmt.Sprintf("domain package %s may not reference internal/auth.%s", pkg.PkgPath, obj.Name())))
			}
		}
	}

	// Also catch inferred expressions/variables carrying forbidden named types from internal/auth.
	for expr, tv := range pkg.TypesInfo.Types {
		for _, tn := range extractNamedTypesFromPkg(tv.Type, authPath) {
			if !allowedDomainAuthSymbols[tn] {
				violations = append(violations, posViolation(rootDir, pkg.Fset, expr.Pos(), "AG-02",
					fmt.Sprintf("domain package %s may not hold value of type internal/auth.%s", pkg.PkgPath, tn)))
			}
		}
	}

	return violations
}

func checkAG03WritePool(rootDir, modPath string, pkg *packages.Package) []Violation {
	var violations []Violation
	storePath := modPath + "/internal/store"

	for ident, obj := range pkg.TypesInfo.Uses {
		if obj != nil && obj.Pkg() != nil && obj.Pkg().Path() == storePath && obj.Name() == "WritePool" {
			violations = append(violations, posViolation(rootDir, pkg.Fset, ident.Pos(), "AG-03",
				fmt.Sprintf("*store.WritePool is forbidden in %s (only allowed in internal/store, internal/work, internal/host)", pkg.PkgPath)))
		}
	}

	for ident, obj := range pkg.TypesInfo.Defs {
		if obj == nil || obj.Type() == nil {
			continue
		}
		if slices.Contains(extractNamedTypesFromPkg(obj.Type(), storePath), "WritePool") {
			violations = append(violations, posViolation(rootDir, pkg.Fset, ident.Pos(), "AG-03",
				fmt.Sprintf("*store.WritePool binding %q is forbidden in %s", ident.Name, pkg.PkgPath)))
		}
	}

	return violations
}

func checkAG04Goroutines(rootDir string, pkg *packages.Package, from pkgClass) []Violation {
	if from.layer == "work" || from.layer == "external" || from.layer == "host" ||
		(from.layer == "cmd" && from.name == "desktop") {
		return nil
	}

	var violations []Violation
	for _, file := range pkg.Syntax {
		ast.Inspect(file, func(n ast.Node) bool {
			if goStmt, ok := n.(*ast.GoStmt); ok {
				violations = append(violations, posViolation(rootDir, pkg.Fset, goStmt.Go, "AG-04",
					fmt.Sprintf("goroutine spawn ('go ...') is forbidden in %s (only allowed in internal/work, internal/external, internal/host, cmd/desktop)", from.rel)))
			}
			return true
		})
	}
	return violations
}

func checkAG05NetListen(rootDir string, pkg *packages.Package, from pkgClass) []Violation {
	var violations []Violation

	for _, file := range pkg.Syntax {
		pos := pkg.Fset.Position(file.Pos())
		baseLower := strings.ToLower(filepath.Base(pos.Filename))
		relLower := strings.ToLower(from.rel)
		isPipeFile := from.layer == "external" && (strings.Contains(baseLower, "pipe") || strings.Contains(relLower, "/pipe"))
		isTunnelFile := from.layer == "external" && (strings.Contains(baseLower, "tunnel") || strings.Contains(relLower, "/tunnel"))

		ast.Inspect(file, func(n ast.Node) bool {
			switch node := n.(type) {
			case *ast.Ident:
				obj, ok := pkg.TypesInfo.Uses[node]
				if !ok || obj == nil || obj.Pkg() == nil || obj.Pkg().Path() != "net" {
					return true
				}
				if obj.Parent() == obj.Pkg().Scope() && netListenSymbols[obj.Name()] {
					if !isPipeFile && !isTunnelFile {
						violations = append(violations, posViolation(rootDir, pkg.Fset, node.Pos(), "AG-05",
							fmt.Sprintf("net.%s is only allowed in internal/external pipe/tunnel files", obj.Name())))
					}
				}
			case *ast.CallExpr:
				if !isTunnelFile {
					return true
				}
				fnObj := calledFuncObject(pkg.TypesInfo, node)
				if fnObj == nil || fnObj.Pkg() == nil || fnObj.Pkg().Path() != "net" {
					return true
				}
				if addrArg, ok := extractListenAddrArg(fnObj, node); ok {
					if !verifyTunnelLoopbackAddr(pkg.TypesInfo, file, node, addrArg) {
						violations = append(violations, posViolation(rootDir, pkg.Fset, node.Pos(), "AG-05",
							"tunnel TCP listener in internal/external must bind 127.0.0.1"))
					}
				}
			}
			return true
		})
	}
	return violations
}

func extractListenAddrArg(fnObj *types.Func, call *ast.CallExpr) (ast.Expr, bool) {
	sig, ok := fnObj.Type().(*types.Signature)
	if !ok {
		return nil, false
	}
	if sig.Recv() == nil {
		switch fnObj.Name() {
		case "Listen", "ListenPacket":
			if len(call.Args) >= 2 {
				return call.Args[1], true
			}
		case "ListenTCP":
			if len(call.Args) >= 2 {
				return call.Args[1], true
			}
		}
		return nil, false
	}
	// (*net.ListenConfig).Listen(ctx, network, address)
	if strings.Contains(sig.Recv().Type().String(), "net.ListenConfig") &&
		(fnObj.Name() == "Listen" || fnObj.Name() == "ListenPacket") && len(call.Args) >= 3 {
		return call.Args[2], true
	}
	return nil, false
}

func verifyTunnelLoopbackAddr(info *types.Info, file *ast.File, call *ast.CallExpr, addrArg ast.Expr) bool {
	if tv, ok := info.Types[addrArg]; ok && tv.Value != nil && tv.Value.Kind() == constant.String {
		s := constant.StringVal(tv.Value)
		return strings.HasPrefix(s, "127.0.0.1:")
	}

	// Dynamic address expression: ensure enclosing function explicitly checks/binds 127.0.0.1
	// and never references wildcard bindings (0.0.0.0 or [::]).
	scopeNode := ast.Node(call)
	for _, decl := range file.Decls {
		if fn, ok := decl.(*ast.FuncDecl); ok && fn.Body != nil &&
			fn.Pos() <= call.Pos() && call.End() <= fn.End() {
			scopeNode = fn.Body
			break
		}
	}

	hasLoopback := false
	hasWildcard := false
	ast.Inspect(scopeNode, func(n ast.Node) bool {
		switch lit := n.(type) {
		case *ast.BasicLit:
			if lit.Kind == token.STRING {
				s, err := strconv.Unquote(lit.Value)
				if err == nil {
					if s == "127.0.0.1" || strings.HasPrefix(s, "127.0.0.1:") {
						hasLoopback = true
					}
					if strings.Contains(s, "0.0.0.0") || strings.Contains(s, "[::]") || strings.HasPrefix(s, ":") {
						hasWildcard = true
					}
				}
			}
		case *ast.CallExpr:
			fn := calledFuncObject(info, lit)
			if fn != nil && fn.Pkg() != nil && fn.Pkg().Path() == "net" && fn.Name() == "IPv4" && len(lit.Args) == 4 {
				if isIntConst(info, lit.Args[0], 127) &&
					isIntConst(info, lit.Args[1], 0) &&
					isIntConst(info, lit.Args[2], 0) &&
					isIntConst(info, lit.Args[3], 1) {
					hasLoopback = true
				}
			}
		}
		return true
	})
	return hasLoopback && !hasWildcard
}

func isIntConst(info *types.Info, expr ast.Expr, target int64) bool {
	tv, ok := info.Types[expr]
	if !ok || tv.Value == nil || tv.Value.Kind() != constant.Int {
		return false
	}
	v, exact := constant.Int64Val(tv.Value)
	return exact && v == target
}

func calledFuncObject(info *types.Info, call *ast.CallExpr) *types.Func {
	switch fn := call.Fun.(type) {
	case *ast.Ident:
		if obj, ok := info.Uses[fn].(*types.Func); ok {
			return obj
		}
	case *ast.SelectorExpr:
		if obj, ok := info.Uses[fn.Sel].(*types.Func); ok {
			return obj
		}
	}
	return nil
}

func checkAG06Logging(rootDir, modPath string, pkg *packages.Package) []Violation {
	var violations []Violation
	diagPath := modPath + "/internal/diag"

	for ident, obj := range pkg.TypesInfo.Uses {
		if obj == nil || obj.Pkg() == nil {
			continue
		}
		pkgPath := obj.Pkg().Path()
		name := obj.Name()

		switch pkgPath {
		case "fmt":
			if strings.HasPrefix(name, "Print") {
				violations = append(violations, posViolation(rootDir, pkg.Fset, ident.Pos(), "AG-06",
					fmt.Sprintf("fmt.%s is forbidden in %s", name, pkg.PkgPath)))
			}
		case "log":
			violations = append(violations, posViolation(rootDir, pkg.Fset, ident.Pos(), "AG-06",
				fmt.Sprintf("stdlib log.%s is forbidden in %s", name, pkg.PkgPath)))
		case "log/slog":
			if strings.HasPrefix(name, "Error") || strings.HasPrefix(name, "Warn") {
				violations = append(violations, posViolation(rootDir, pkg.Fset, ident.Pos(), "AG-06",
					fmt.Sprintf("slog.%s is forbidden in %s (return typed Faults instead of logging failures inside domain/adapter)", name, pkg.PkgPath)))
			}
		case diagPath:
			if name == "LogFailure" {
				violations = append(violations, posViolation(rootDir, pkg.Fset, ident.Pos(), "AG-06",
					fmt.Sprintf("(*diag.Stream).LogFailure is forbidden in %s (only boundary callers log failures)", pkg.PkgPath)))
			}
		}
	}
	return violations
}

func checkAG07AST(rootDir string, pkg *packages.Package) []Violation {
	var violations []Violation

	for _, file := range pkg.Syntax {
		pkgName := file.Name.Name
		if bannedPkgOrDirNames[strings.ToLower(pkgName)] {
			violations = append(violations, posViolation(rootDir, pkg.Fset, file.Name.Pos(), "AG-07",
				fmt.Sprintf("forbidden package name %q", pkgName)))
		}

		ast.Inspect(file, func(n ast.Node) bool {
			switch node := n.(type) {
			case *ast.StructType:
				if node.Fields == nil {
					return true
				}
				for _, field := range node.Fields.List {
					for _, nameIdent := range field.Names {
						if isBannedVersionOrLegacyIdentifier(nameIdent.Name) {
							violations = append(violations, posViolation(rootDir, pkg.Fset, nameIdent.Pos(), "AG-07",
								fmt.Sprintf("struct field %q indicates versioning or legacy compatibility", nameIdent.Name)))
						}
					}
					if field.Tag != nil {
						rawTag, err := strconv.Unquote(field.Tag.Value)
						if err == nil {
							jsonVal := reflect.StructTag(rawTag).Get("json")
							jsonName := strings.Split(jsonVal, ",")[0]
							if jsonName != "" && jsonName != "-" && isBannedVersionOrLegacyIdentifier(jsonName) {
								violations = append(violations, posViolation(rootDir, pkg.Fset, field.Tag.Pos(), "AG-07",
									fmt.Sprintf("JSON struct tag %q indicates versioning or legacy compatibility", jsonName)))
							}
						}
					}
				}
			case *ast.BasicLit:
				if node.Kind == token.STRING {
					sqlText, err := strconv.Unquote(node.Value)
					if err == nil && looksLikeCreateTableSQL(sqlText) {
						for _, badCol := range findBannedDDLColumns(sqlText) {
							violations = append(violations, posViolation(rootDir, pkg.Fset, node.Pos(), "AG-07",
								fmt.Sprintf("SQL DDL column %q indicates versioning or legacy compatibility", badCol)))
						}
					}
				}
			}
			return true
		})
	}
	return violations
}

func isBannedVersionOrLegacyIdentifier(ident string) bool {
	tokens := splitIdentifierTokens(ident)
	for _, tok := range tokens {
		switch tok {
		case "version", "versions", "legacy", "compat", "shim":
			return true
		}
	}
	return false
}

func splitIdentifierTokens(s string) []string {
	var tokens []string
	var cur strings.Builder
	runes := []rune(s)
	flush := func() {
		if cur.Len() > 0 {
			tokens = append(tokens, strings.ToLower(cur.String()))
			cur.Reset()
		}
	}
	for i, r := range runes {
		if r == '_' || r == '-' || unicode.IsSpace(r) {
			flush()
			continue
		}
		if i > 0 && unicode.IsUpper(r) {
			prev := runes[i-1]
			nextLower := i+1 < len(runes) && unicode.IsLower(runes[i+1])
			if unicode.IsLower(prev) || unicode.IsDigit(prev) || (unicode.IsUpper(prev) && nextLower) {
				flush()
			}
		}
		cur.WriteRune(r)
	}
	flush()
	return tokens
}

func looksLikeCreateTableSQL(s string) bool {
	up := strings.ToUpper(s)
	return strings.Contains(up, "CREATE") && strings.Contains(up, "TABLE") && strings.Contains(up, "(")
}

var sqlTableConstraintKeywords = map[string]bool{
	"CONSTRAINT": true,
	"PRIMARY":    true,
	"FOREIGN":    true,
	"UNIQUE":     true,
	"CHECK":      true,
}

func findBannedDDLColumns(sqlText string) []string {
	var bad []string
	up := strings.ToUpper(sqlText)
	idx := 0
	for idx < len(up) {
		ct := strings.Index(up[idx:], "CREATE")
		if ct < 0 {
			break
		}
		pos := idx + ct + len("CREATE")
		rest := strings.TrimLeftFunc(up[pos:], unicode.IsSpace)
		offset := len(up[pos:]) - len(rest)
		pos += offset
		if strings.HasPrefix(up[pos:], "TEMP ") || strings.HasPrefix(up[pos:], "TEMPORARY ") {
			ws := strings.IndexFunc(up[pos:], unicode.IsSpace)
			if ws > 0 {
				pos += ws
				rest2 := strings.TrimLeftFunc(up[pos:], unicode.IsSpace)
				pos += len(up[pos:]) - len(rest2)
			}
		}
		if !strings.HasPrefix(up[pos:], "TABLE") {
			idx = pos
			continue
		}
		openIdx := strings.IndexByte(sqlText[pos:], '(')
		if openIdx < 0 {
			break
		}
		bodyStart := pos + openIdx + 1
		depth := 1
		bodyEnd := bodyStart
		inSingle := false
		for bodyEnd < len(sqlText) && depth > 0 {
			ch := sqlText[bodyEnd]
			if ch == '\'' {
				inSingle = !inSingle
			} else if !inSingle {
				switch ch {
				case '(':
					depth++
				case ')':
					depth--
				}
			}
			bodyEnd++
		}
		if depth == 0 && bodyEnd > bodyStart {
			body := sqlText[bodyStart : bodyEnd-1]
			for _, item := range splitTopLevelComma(body) {
				col := firstSQLIdentifier(item)
				if col == "" || sqlTableConstraintKeywords[strings.ToUpper(col)] {
					continue
				}
				if isBannedVersionOrLegacyIdentifier(col) {
					bad = append(bad, col)
				}
			}
		}
		idx = bodyEnd
	}
	return bad
}

func splitTopLevelComma(body string) []string {
	var parts []string
	depth := 0
	inSingle := false
	start := 0
	for i := 0; i < len(body); i++ {
		ch := body[i]
		if ch == '\'' {
			inSingle = !inSingle
			continue
		}
		if inSingle {
			continue
		}
		switch ch {
		case '(':
			depth++
		case ')':
			if depth > 0 {
				depth--
			}
		case ',':
			if depth == 0 {
				parts = append(parts, body[start:i])
				start = i + 1
			}
		}
	}
	if start < len(body) {
		parts = append(parts, body[start:])
	}
	return parts
}

func firstSQLIdentifier(item string) string {
	s := strings.TrimSpace(item)
	for strings.HasPrefix(s, "--") {
		nl := strings.IndexByte(s, '\n')
		if nl < 0 {
			return ""
		}
		s = strings.TrimSpace(s[nl+1:])
	}
	if s == "" {
		return ""
	}
	if s[0] == '"' || s[0] == '`' || s[0] == '[' {
		end := s[0]
		if end == '[' {
			end = ']'
		}
		closeIdx := strings.IndexByte(s[1:], end)
		if closeIdx >= 0 {
			return s[1 : 1+closeIdx]
		}
	}
	end := 0
	for end < len(s) {
		r := rune(s[end])
		if unicode.IsSpace(r) || r == '(' || r == ')' || r == ',' {
			break
		}
		end++
	}
	return s[:end]
}

func checkAG08MagicNumbers(rootDir string, pkg *packages.Package, allowedFiles map[string]bool) []Violation {
	var violations []Violation

	for _, file := range pkg.Syntax {
		relFile := relNodeFile(rootDir, pkg.Fset, file.Pos())
		fileAllowed := allowedFiles[relFile]

		var stack []ast.Node
		visitedLits := make(map[*ast.BasicLit]bool)

		var walk func(n ast.Node)
		walk = func(n ast.Node) {
			if n == nil {
				return
			}
			stack = append(stack, n)
			defer func() {
				stack = stack[:len(stack)-1]
			}()

			// Handle signed numeric literals (+/- BasicLit) as a single unit.
			if un, ok := n.(*ast.UnaryExpr); ok && (un.Op == token.SUB || un.Op == token.ADD) {
				if lit, isLit := un.X.(*ast.BasicLit); isLit && (lit.Kind == token.INT || lit.Kind == token.FLOAT) {
					visitedLits[lit] = true
					sign := ""
					if un.Op == token.SUB {
						sign = "-"
					}
					if !isMagicLiteralExempt(sign+lit.Value, lit.Value, stack[:len(stack)-1], fileAllowed) {
						violations = append(violations, posViolation(rootDir, pkg.Fset, un.Pos(), "AG-08",
							fmt.Sprintf("unregistered magic numeric literal %s%s (move tunable parameter to config/registry.toml or register protocol constant file in tools/archgate/allow.toml)", sign, lit.Value)))
					}
					return
				}
			}

			if lit, ok := n.(*ast.BasicLit); ok && (lit.Kind == token.INT || lit.Kind == token.FLOAT) {
				if visitedLits[lit] {
					return
				}
				if !isMagicLiteralExempt(lit.Value, lit.Value, stack[:len(stack)-1], fileAllowed) {
					violations = append(violations, posViolation(rootDir, pkg.Fset, lit.Pos(), "AG-08",
						fmt.Sprintf("unregistered magic numeric literal %s (move tunable parameter to config/registry.toml or register protocol constant file in tools/archgate/allow.toml)", lit.Value)))
				}
				return
			}

			ast.Inspect(n, func(child ast.Node) bool {
				if child == n {
					return true
				}
				walk(child)
				return false
			})
		}
		walk(file)
	}
	return violations
}

func isMagicLiteralExempt(signedRaw, unsignedRaw string, ancestors []ast.Node, fileInAllowTOML bool) bool {
	// Hex (0x...), octal (0o...), and binary (0b...) protocol framing / bitmask / file mode literals.
	cleanUnsigned := strings.ReplaceAll(unsignedRaw, "_", "")
	if strings.HasPrefix(cleanUnsigned, "0x") || strings.HasPrefix(cleanUnsigned, "0X") ||
		strings.HasPrefix(cleanUnsigned, "0o") || strings.HasPrefix(cleanUnsigned, "0O") ||
		strings.HasPrefix(cleanUnsigned, "0b") || strings.HasPrefix(cleanUnsigned, "0B") {
		return true
	}

	// Exempt small canonical values: -1, 0, 1, 2, 100.
	cleanSigned := strings.ReplaceAll(signedRaw, "_", "")
	if iVal, err := strconv.ParseInt(cleanSigned, 10, 64); err == nil {
		switch iVal {
		case -1, 0, 1, 2, 100:
			return true
		}
	} else if fVal, fErr := strconv.ParseFloat(cleanSigned, 64); fErr == nil {
		switch fVal {
		case -1.0, 0.0, 1.0, 2.0, 100.0:
			return true
		}
	}

	inConstDecl := false
	inBitshift := false
	for i := len(ancestors) - 1; i >= 0; i-- {
		switch anc := ancestors[i].(type) {
		case *ast.GenDecl:
			if anc.Tok == token.CONST {
				inConstDecl = true
			}
		case *ast.BinaryExpr:
			if anc.Op == token.SHL || anc.Op == token.SHR {
				inBitshift = true
			}
		case *ast.IndexExpr:
			// Slice/array indexing expression x[idx]
			if i+1 < len(ancestors) && anc.Index == ancestors[i+1] {
				return true
			}
			// Direct BasicLit child of IndexExpr
			if lit, ok := anc.Index.(*ast.BasicLit); ok && lit.Value == unsignedRaw && signedRaw == unsignedRaw {
				return true
			}
			if un, ok := anc.Index.(*ast.UnaryExpr); ok {
				if lit, isLit := un.X.(*ast.BasicLit); isLit && lit.Value == unsignedRaw {
					return true
				}
			}
		case *ast.SliceExpr:
			return true
		}
	}

	if inBitshift {
		return true
	}
	if inConstDecl && fileInAllowTOML {
		return true
	}
	return false
}

func extractNamedTypesFromPkg(t types.Type, targetPkgPath string) []string {
	var found []string
	visited := make(map[types.Type]bool)

	var walk func(curr types.Type)
	walk = func(curr types.Type) {
		if curr == nil || visited[curr] {
			return
		}
		visited[curr] = true

		switch tt := curr.(type) {
		case *types.Alias:
			obj := tt.Obj()
			if obj != nil && obj.Pkg() != nil && obj.Pkg().Path() == targetPkgPath {
				found = append(found, obj.Name())
			}
			walk(types.Unalias(tt))
		case *types.Named:
			obj := tt.Obj()
			if obj != nil && obj.Pkg() != nil && obj.Pkg().Path() == targetPkgPath {
				found = append(found, obj.Name())
			}
		case *types.Pointer:
			walk(tt.Elem())
		case *types.Slice:
			walk(tt.Elem())
		case *types.Array:
			walk(tt.Elem())
		case *types.Chan:
			walk(tt.Elem())
		case *types.Map:
			walk(tt.Key())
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
	rel := p.Filename
	if r, err := filepath.Rel(rootDir, p.Filename); err == nil {
		rel = r
	}
	return Violation{
		Rule:    rule,
		File:    filepath.ToSlash(rel),
		Line:    p.Line,
		Col:     p.Column,
		Message: msg,
	}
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
