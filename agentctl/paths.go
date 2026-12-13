package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

// Where this install keeps things, and who may write them.
//
// The TypeScript side (`src/paths.ts`) is the runtime's answer; this file is the same list for
// doctor, which has to work when the agent does not start. Only the variables the runtime actually
// honours are read here — reporting a directory nothing writes to would be worse than not reporting.

type pathRow struct {
	name   string
	path   string
	kind   string // dir | file | socket
	moveBy string // the env var that moves it, "" when fixed
}

func (p project) dataDir() string { return filepath.Dir(p.dbPath()) }

func (p project) workspaceDir() string {
	if dir := os.Getenv("AGENT_WORKSPACE"); dir != "" {
		if filepath.IsAbs(dir) {
			return dir
		}
		return filepath.Join(p.root, dir)
	}
	return filepath.Join(p.root, "workspace")
}

func (p project) pathRows() []pathRow {
	data := p.dataDir()
	return []pathRow{
		{name: "db", path: p.dbPath(), kind: "file", moveBy: "AGENT_DB"},
		{name: "data", path: data, kind: "dir"},
		{name: "workspace", path: p.workspaceDir(), kind: "dir", moveBy: "AGENT_WORKSPACE"},
		{name: "logs", path: filepath.Join(p.root, "logs"), kind: "dir"},
		{name: "backups", path: p.backupDir(), kind: "dir", moveBy: "BACKUP_DIR"},
		{name: "cache", path: filepath.Join(data, "cache"), kind: "dir"},
	}
}

// pathProblems is deliberately quiet about missing paths: every one of these is created on first
// boot, and a fresh install that prints five warnings teaches the reader to ignore the section.
func pathProblems(info os.FileInfo, row pathRow) []string {
	var problems []string
	if stat, ok := info.Sys().(*syscall.Stat_t); ok && int(stat.Uid) != os.Getuid() {
		problems = append(problems, fmt.Sprintf("owned by uid %d", stat.Uid))
	}
	if row.kind == "socket" {
		return problems
	}
	if row.kind == "file" {
		if !info.Mode().IsRegular() {
			problems = append(problems, "not a file")
		}
		return problems
	}
	if !info.IsDir() {
		return append(problems, "not a directory")
	}
	if info.Mode().Perm()&0o002 != 0 {
		problems = append(problems, "world-writable")
	}
	return problems
}

func doctorPaths(p project) {
	fmt.Println("paths")
	for _, row := range p.pathRows() {
		info, err := os.Stat(row.path)
		if err != nil {
			fmt.Printf("  · %-10s %s (not created yet)\n", row.name, row.path)
			continue
		}
		problems := pathProblems(info, row)
		if len(problems) > 0 {
			warnLine("%-10s %s — %s", row.name, row.path, joinComma(problems))
			continue
		}
		moved := ""
		if row.moveBy != "" {
			moved = " (" + row.moveBy + ")"
		}
		okLine("%-10s %s%s", row.name, row.path, moved)
	}
}

func joinComma(values []string) string {
	out := ""
	for index, value := range values {
		if index > 0 {
			out += ", "
		}
		out += value
	}
	return out
}

type extensionManifest struct {
	At         string `json:"at"`
	Extensions []struct {
		Name string `json:"name"`
		File string `json:"file"`
	} `json:"extensions"`
}

// doctorExtensions answers "is the process that is running the code I just edited?" — the manifest is
// written at boot, so any src file newer than it means the agent predates the edit.
func doctorExtensions(p project) {
	fmt.Println("extensions")
	file := filepath.Join(p.dataDir(), "extensions.json")
	data, err := os.ReadFile(file)
	if err != nil {
		warnLine("no extensions.json yet (written on the next agent start): %s", file)
		return
	}
	var manifest extensionManifest
	if err := json.Unmarshal(data, &manifest); err != nil {
		badLine("extensions.json is not readable: %v", err)
		return
	}
	at, err := time.Parse(time.RFC3339, manifest.At)
	if err != nil {
		okLine("%d extensions (manifest without a usable timestamp)", len(manifest.Extensions))
		return
	}
	okLine("%d extensions, installed at %s", len(manifest.Extensions), at.Format("2006-01-02 15:04:05"))
	newer, newest := 0, time.Time{}
	entries, err := os.ReadDir(filepath.Join(p.root, "src"))
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.IsDir() || filepath.Ext(entry.Name()) != ".ts" {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		if info.ModTime().After(at) {
			newer++
		}
		if info.ModTime().After(newest) {
			newest = info.ModTime()
		}
	}
	if newer > 0 {
		warnLine("%d 个 src/*.ts 比清单新（最新 %s）——重启后才会生效", newer, newest.Format("01-02 15:04"))
	}
}
