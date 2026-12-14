package server

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"dv/internal/notify"
	"dv/internal/store"
)

func TestScheduledActions(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	user, err := store.OpenUserPrefs()
	if err != nil {
		t.Fatal(err)
	}
	center := notify.New(func() time.Duration { return time.Hour })
	defer center.Close()
	s, err := Open(t.TempDir(), user, center.Folder("", "folder"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	root := s.repo.Root
	other := t.TempDir()

	s.prefs.Set("actions", json.RawMessage(`[
		{"id":"tick","name":"Tick","kind":"command","command":"echo tick >> ticks; sleep 0.3","every":5},
		{"id":"once","name":"Once","kind":"command","command":"true"},
		{"id":"here","name":"Here","prompt":"hi","where":"current","every":5}]`), nil)
	user.Set("actions", json.RawMessage(`[
		{"id":"g1","name":"Global","kind":"command","command":"echo g >> ticks","every":60,"folder":`+quote(root)+`},
		{"id":"g2","name":"Elsewhere","kind":"command","command":"true","every":60,"folder":`+quote(other)+`}]`), nil)

	keys := func(due []scheduled) string {
		var out []string
		for _, d := range due {
			out = append(out, d.key)
		}
		return strings.Join(out, " ")
	}
	start := time.Now()
	if due := dueIn(root, user, s.prefs, start); len(due) != 0 {
		t.Fatalf("seen first, it starts its clock: %s", keys(due))
	}
	if due := dueIn(root, user, s.prefs, start.Add(4*time.Minute)); len(due) != 0 {
		t.Fatalf("before its interval: %s", keys(due))
	}
	due := dueIn(root, user, s.prefs, start.Add(61*time.Minute))
	if got := keys(due); got != "repo:tick user:g1" {
		t.Fatalf("due: %q", got)
	}
	if dueIn(other, user, nil, start); store.ReadRuns(other)["user:g2"].At.IsZero() {
		t.Fatal("one kept for every repo keeps its clock in its own folder")
	}

	s.runScheduled(due[0])
	s.runScheduled(due[0]) // still running: waits for the next tick
	for range 100 {
		if !s.commandsRunning() {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	b, _ := os.ReadFile(filepath.Join(root, "ticks"))
	if string(b) != "tick\n" {
		t.Fatalf("ticks: %q", b)
	}
	if last := store.ReadRuns(root)["repo:tick"].At; time.Since(last) > time.Minute {
		t.Fatalf("the run isn't marked: %v", last)
	}

	s.prefs.Set("actions", json.RawMessage(`[]`), nil)
	dueIn(root, user, s.prefs, time.Now())
	if _, ok := store.ReadRuns(root)["repo:tick"]; ok {
		t.Fatal("an action no longer kept keeps its runs")
	}
}

func quote(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}
