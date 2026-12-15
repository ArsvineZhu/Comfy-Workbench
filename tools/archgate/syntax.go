package main

import (
	"cmp"
	"fmt"
	"go/ast"
	"go/constant"
	"go/token"
	"go/types"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"

	"golang.org/x/tools/go/packages"
)

func checkFileImports(rootDir, modPath string, pkg *packages.Package, from pkgClass, allow AllowConfig, file *ast.File) []Violation {
	if from.layer == "banned" {
		return nil
	}
	var violations []Violation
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
	return violations
}

func checkProdStructAndDDLNode(rootDir string, pkg *packages.Package, n ast.Node, checkedExprs map[ast.Expr]bool) []Violation {
	var violations []Violation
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
	return violations
}

func checkMagicLiteralNode(rootDir string, pkg *packages.Package, n ast.Node, ancestors []ast.Node, fileAllowed bool, visitedLits map[*ast.BasicLit]bool) ([]Violation, bool) {
	if un, ok := n.(*ast.UnaryExpr); ok && (un.Op == token.SUB || un.Op == token.ADD) {
		if lit, isLit := un.X.(*ast.BasicLit); isLit && (lit.Kind == token.INT || lit.Kind == token.FLOAT) {
			visitedLits[lit] = true
			sign := ""
			if un.Op == token.SUB {
				sign = "-"
			}
			if !isMagicLiteralExempt(pkg.TypesInfo, un, sign+lit.Value, lit.Value, ancestors, fileAllowed) {
				return []Violation{posViolation(rootDir, pkg.Fset, un.Pos(), "AG-08", fmt.Sprintf("unregistered magic numeric literal %s%s", sign, lit.Value))}, true
			}
			return nil, true
		}
	}
	if lit, ok := n.(*ast.BasicLit); ok && (lit.Kind == token.INT || lit.Kind == token.FLOAT) {
		if !visitedLits[lit] && !isMagicLiteralExempt(pkg.TypesInfo, lit, lit.Value, lit.Value, ancestors, fileAllowed) {
			return []Violation{posViolation(rootDir, pkg.Fset, lit.Pos(), "AG-08", fmt.Sprintf("unregistered magic numeric literal %s", lit.Value))}, true
		}
		return nil, true
	}
	return nil, false
}

func checkSyntaxRules(rootDir, modPath string, pkg *packages.Package, from pkgClass, allow AllowConfig, magicAllowSet map[string]bool) []Violation {
	var violations []Violation
	isProd := productionLayers[from.layer]
	checkGoroutines := isProd && !slices.Contains([]string{"work", "external", "host"}, from.layer) && (from.layer != "cmd" || from.name != "desktop")
	checkMagic := from.layer == "domain" || from.layer == "adapter"
	for _, file := range pkg.Syntax {
		violations = append(violations, checkFileImports(rootDir, modPath, pkg, from, allow, file)...)
		if isProd {
			violations = append(violations, checkAG05File(rootDir, pkg, from, file)...)
			if pkgName := file.Name.Name; bannedPkgOrDirNames[strings.ToLower(pkgName)] {
				violations = append(violations, posViolation(rootDir, pkg.Fset, file.Name.Pos(), "AG-07", fmt.Sprintf("forbidden package name %q", pkgName)))
			}
		}
		if !isProd && !checkMagic {
			continue
		}
		fileAllowed := magicAllowSet[relNodeFile(rootDir, pkg.Fset, file.Pos())]
		checkedExprs := map[ast.Expr]bool{}
		visitedLits := map[*ast.BasicLit]bool{}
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
				violations = append(violations, checkProdStructAndDDLNode(rootDir, pkg, n, checkedExprs)...)
			}
			if checkMagic {
				if magicV, handled := checkMagicLiteralNode(rootDir, pkg, n, stack[:len(stack)-1], fileAllowed, visitedLits); handled {
					violations = append(violations, magicV...)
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
	baseLower := strings.ToLower(filepath.Base(pkg.Fset.Position(file.Pos()).Filename))
	relLower := strings.ToLower(from.rel)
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
	hasLoopback := false
	hasWildcard := false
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
		depth := 1
		inSingle := false
		segStart := loc[1]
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
	inConstDecl := false
	child := target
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
	argNode := target
	callIdx := len(ancestors) - 1
	for callIdx >= 0 {
		if _, isParen := ancestors[callIdx].(*ast.ParenExpr); !isParen {
			break
		}
		argNode = ancestors[callIdx]
		callIdx--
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
