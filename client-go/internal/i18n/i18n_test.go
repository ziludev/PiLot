package i18n

import (
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

// maxKeys is a ratchet: the dictionary may only shrink unless a UI addition
// deliberately adds strings. TestDictionariesMatch rejects gaps between zh/en
// and this ceiling; TestNoDeadKeys rejects keys no client-go source references.
const maxKeys = 332

func TestDictionariesMatch(t *testing.T) {
	keys := Keys()
	if len(keys) == 0 {
		t.Fatal("no keys at all")
	}
	if len(keys) > maxKeys {
		t.Fatalf("got %d keys, ceiling is %d", len(keys), maxKeys)
	}
	if len(zh) != len(en) {
		t.Fatalf("zh has %d keys, en has %d", len(zh), len(en))
	}
	for _, k := range keys {
		if _, ok := en[k]; !ok {
			t.Errorf("key %q is only in zh", k)
		}
		if _, ok := zh[k]; !ok {
			t.Errorf("key %q is only in en", k)
		}
		if strings.TrimSpace(zh[k]) == "" {
			t.Errorf("key %q is empty in zh", k)
		}
		if strings.TrimSpace(en[k]) == "" {
			t.Errorf("key %q is empty in en", k)
		}
	}
}

func TestTranslation(t *testing.T) {
	useLang(t, EN)
	if got := T("send"); got != "Send" {
		t.Fatalf("en send = %q", got)
	}
	useLang(t, ZH)
	if got := T("send"); got != "发送" {
		t.Fatalf("zh send = %q", got)
	}
	if got := TF("steps", map[string]any{"n": 2}); got != "2 步" {
		t.Fatalf("zh steps = %q", got)
	}
	if got := T("no.such.key"); got != "no.such.key" {
		t.Fatalf("missing key rendered as %q", got)
	}
}

// useLang switches the package language for one test and restores it after.
func useLang(t *testing.T, l Lang) {
	t.Helper()
	prev := Current()
	Set(l)
	t.Cleanup(func() { Set(prev) })
}

// The window is written in Chinese; English is an opt-in for a reader who asks
// for it, never a side effect of the Mac's locale.
func TestDetectLang(t *testing.T) {
	t.Setenv("PILOT_LANG", "")
	if got := detectLang(); got != ZH {
		t.Fatalf("default = %q, want zh", got)
	}
	t.Setenv("PILOT_LANG", "en")
	if got := detectLang(); got != EN {
		t.Fatalf("PILOT_LANG=en = %q, want en", got)
	}
	t.Setenv("PILOT_LANG", "fr")
	if got := detectLang(); got != ZH {
		t.Fatalf("PILOT_LANG=fr = %q, want zh", got)
	}
}

// dynamicKeys are drawn through variables rather than literal i18n.T("key"):
// memory.go memTabKeys, tasks.go taskGroups, rows.go chatSections, and
// transcript.go stepsSummary select these from a table.
var dynamicKeys = map[string]string{
	"memGlobal":     "memory.go memTabKeys",
	"memWork":       "memory.go memTabKeys",
	"memChat":       "memory.go memTabKeys",
	"groupWorking":  "tasks.go taskGroups",
	"groupWaiting":  "tasks.go taskGroups",
	"groupSleeping": "tasks.go taskGroups",
	"sectionActive": "rows.go chatSections",
	"sectionGroup":  "rows.go chatSections",
	"sectionTopic":  "rows.go chatSections",
	"sectionDirect": "rows.go chatSections",
	"steps":         "transcript.go stepsSummary",
	"stepsOne":      "transcript.go stepsSummary",
}

// TestNoDeadKeys scans client-go production sources for literal i18n key
// references, adds the short dynamic table above, and fails on orphan keys.
func TestNoDeadKeys(t *testing.T) {
	root := filepath.Join("..", "..")
	keyUse := regexp.MustCompile(`\bi18n\.(?:T|TF|Alt|IsKey)\(\s*"([^"]+)"`)
	used := map[string]bool{}
	for key := range dynamicKeys {
		used[key] = true
	}
	err := filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() {
			if path == filepath.Join(root, "internal", "i18n") {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		body, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		for _, match := range keyUse.FindAllSubmatch(body, -1) {
			used[string(match[1])] = true
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	var dead []string
	for _, key := range Keys() {
		if !used[key] {
			dead = append(dead, key)
		}
	}
	sort.Strings(dead)
	if len(dead) > 0 {
		t.Errorf("i18n keys not referenced anywhere in client-go source: %s", strings.Join(dead, ", "))
	}
}
