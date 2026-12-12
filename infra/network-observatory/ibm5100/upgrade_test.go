package main

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func TestOnlyRetireExactLegacySet(t *testing.T) {
	old, cur := os.Getenv("ANO_PREVIOUS_COMPONENTS"), os.Getenv("ANO_COMPONENT_SAMPLE")
	if old == "" || cur == "" {
		t.Skip("requires both locally built component archives")
	}
	active := t.TempDir()
	prev, err := os.ReadFile(old)
	if err != nil {
		t.Fatal(err)
	}
	next, err := os.ReadFile(cur)
	if err != nil {
		t.Fatal(err)
	}
	was, err := componentFiles(prev, fmt.Sprintf("%x", sha256.Sum256(prev)))
	if err != nil {
		t.Fatal(err)
	}
	now, err := componentFiles(next, fmt.Sprintf("%x", sha256.Sum256(next)))
	if err != nil {
		t.Fatal(err)
	}
	if err = extractComponents(active, was); err != nil {
		t.Fatal(err)
	}
	activeFiles := map[string]bool{}
	for _, f := range now {
		activeFiles[f.Name] = true
	}
	var retired []string
	for _, f := range was {
		if !activeFiles[f.Name] {
			retired = append(retired, f.Name)
		}
	}
	if !oldLibraries(active, retired) {
		t.Fatal("old files not recognized")
	}
	if oldLibraries(active, retired[1:]) || oldLibraries(active, append(retired, "user.dll")) {
		t.Fatal("unexpected manifest accepted")
	}
	if err = os.WriteFile(filepath.Join(active, retired[0]), []byte("modified"), 0600); err != nil {
		t.Fatal(err)
	}
	if oldLibraries(active, retired) {
		t.Fatal("modified DLL accepted")
	}
}
