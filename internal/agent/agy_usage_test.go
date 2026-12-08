package agent

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

// fakeAgyUsage puts a script in agy's place that logs its arguments and
// environment, prints stdout and stderr, and exits with code.
func fakeAgyUsage(t *testing.T, stdout, stderr string, code int) (asked string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the fake agy is a shell script")
	}
	dir := t.TempDir()
	asked = filepath.Join(dir, "asked")
	for name, s := range map[string]string{"out": stdout, "err": stderr} {
		os.WriteFile(filepath.Join(dir, name), []byte(s), 0o600)
	}
	script := filepath.Join(dir, "agy")
	os.WriteFile(script, []byte("#!/bin/sh\necho \"$* $AGY_CLI_DISABLE_AUTO_UPDATE\" > "+asked+"\ncat "+filepath.Join(dir, "out")+"\ncat "+filepath.Join(dir, "err")+" >&2\nexit "+string(rune('0'+code))+"\n"), 0o755)
	agyBinary = script
	t.Cleanup(func() { agyBinary = "" })
	return asked
}

func TestAgyLimitsAreReadFromAgyUsage(t *testing.T) {
	fiveOn := time.Now().UTC().Add(2 * time.Hour).Format(time.RFC3339)
	out, _ := json.Marshal(map[string]any{"status": "SUCCESS", "command": map[string]any{"name": "usage", "data": map[string]any{"groups": []any{
		map[string]any{"name": "Gemini", "buckets": []any{
			map[string]any{"id": "gemini-5h", "window": "5h", "remaining_fraction": 0.75, "reset_time": fiveOn},
			map[string]any{"id": "gemini-weekly", "window": "weekly", "remaining_fraction": 1.0, "reset_time": "1970-01-01T00:00:00Z"},
		}},
		map[string]any{"name": "Claude and GPT", "buckets": []any{
			map[string]any{"id": "3p-5h", "window": "5h", "remaining_fraction": 0.5, "reset_time": fiveOn},
			map[string]any{"id": "3p-weekly", "window": "weekly", "remaining_fraction": 1.0, "reset_time": "1970-01-01T00:00:00Z"},
		}},
	}}}})
	asked := fakeAgyUsage(t, string(out), "", 0)

	u, err := readAgyLimits(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(asked); string(b) != "usage --json true\n" {
		t.Fatalf("asked: %q", b)
	}
	if u.Session == nil || u.Session.Percent != 25 || u.Session.ResetsAt != fiveOn || u.Session.Window != 300 {
		t.Fatalf("five hours: %+v", u.Session)
	}
	if u.Week == nil || u.Week.Percent != 0 || u.Week.ResetsAt != "" {
		t.Fatalf("an untouched week has no reset: %+v", u.Week)
	}
	if len(u.Models) != 1 || u.Models[0].Model != "Claude/GPT 5h" || u.Models[0].Percent != 50 {
		t.Fatalf("the shared allowance: %+v", u.Models)
	}
}

func TestAgyLimitsSayWhyAgyCannotTell(t *testing.T) {
	fakeAgyUsage(t, "", "Error: unexpected argument \"usage\".\n", 2)
	if _, err := readAgyLimits(context.Background()); !errors.Is(err, errAgyNoUsage) {
		t.Fatalf("an agy before 1.5.22: %v", err)
	}
	fakeAgyUsage(t, "", "Error: Please sign in to view account usage.\n", 1)
	if _, err := readAgyLimits(context.Background()); !errors.Is(err, errAgySignedOut) {
		t.Fatalf("signed out: %v", err)
	}
}

func TestAgyAccountIsReadFromItsSignIn(t *testing.T) {
	home := t.TempDir()
	t.Setenv("GEMINI_HOME", home)
	os.MkdirAll(filepath.Join(home, "antigravity-cli"), 0o700)
	os.WriteFile(filepath.Join(home, "antigravity-cli", "antigravity-oauth-token"), []byte(`{"token":{"access_token":"t"},"id_token_email":"me@example.com"}`), 0o600)
	if AgyAccount() != "me@example.com" {
		t.Fatal(AgyAccount())
	}
}
