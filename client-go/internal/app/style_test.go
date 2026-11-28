package app

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"strconv"
	"strings"
	"testing"
)

// The painters are the one place a font size or a padding is chosen, and a
// literal there is how the client grew five sizes inside three DIPs and a third
// of its spacing off the grid. These two tests read the source rather than a
// rendered frame: they are about what the next edit is allowed to write, and
// docs/ui-rules.md is the prose version.

// TestTypeScaleComesFromTheTheme fails on a font size written as a number.
func TestTypeScaleComesFromTheTheme(t *testing.T) {
	for _, file := range painterFiles(t) {
		ast.Inspect(file.node, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok || sel.Sel.Name != "FontSize" {
				return true
			}
			for _, arg := range call.Args {
				lit, ok := arg.(*ast.BasicLit)
				if !ok || (lit.Kind != token.INT && lit.Kind != token.FLOAT) {
					continue
				}
				t.Errorf("%s: FontSize(%s) — use a theme.Text* step", file.at(lit.Pos()), lit.Value)
			}
			return true
		})
	}
}

// TestSpacingIsOnTheGrid fails on a padding or gap that is not a multiple of
// four. Every off-grid value the painters had was two above a multiple (2, 6,
// 10, 14, 18, 22), so the sweep was a single +2; a new one would mean somebody
// picked a distance that no neighbouring element shares.
func TestSpacingIsOnTheGrid(t *testing.T) {
	for _, file := range painterFiles(t) {
		ast.Inspect(file.node, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok || (sel.Sel.Name != "Padding" && sel.Sel.Name != "Gap") {
				return true
			}
			for _, arg := range call.Args {
				lit, ok := arg.(*ast.BasicLit)
				if !ok || lit.Kind != token.INT {
					continue
				}
				value, err := strconv.Atoi(lit.Value)
				if err != nil || value%4 == 0 {
					continue
				}
				t.Errorf("%s: %s(%s) — spacing is a multiple of four", file.at(lit.Pos()), sel.Sel.Name, lit.Value)
			}
			return true
		})
	}
}

type painterFile struct {
	node *ast.File
	set  *token.FileSet
}

func (f painterFile) at(pos token.Pos) string { return f.set.Position(pos).String() }

func painterFiles(t *testing.T) []painterFile {
	t.Helper()
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("read package dir: %v", err)
	}
	set := token.NewFileSet()
	var files []painterFile
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		parsed, err := parser.ParseFile(set, name, nil, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", name, err)
		}
		files = append(files, painterFile{node: parsed, set: set})
	}
	if len(files) == 0 {
		t.Fatal("no painter sources found")
	}
	return files
}
