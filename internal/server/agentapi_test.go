package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"dv/internal/notify"
	"dv/internal/store"
)

func TestAgentGate(t *testing.T) {
	h := AgentGate(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusTeapot) }))
	for _, c := range []struct {
		method, path string
		agent        bool
		want         int
	}{
		{"GET", "/api/settings", true, http.StatusTeapot},
		{"GET", "/myrepo/api/settings", true, http.StatusTeapot},
		{"POST", "/api/agent/sessions/abc/messages", true, http.StatusTeapot},
		{"PATCH", "/api/prefs", true, http.StatusForbidden},
		{"POST", "/api/claude/requests/1", true, http.StatusForbidden},
		{"GET", "/api/secrets", true, http.StatusForbidden},
		{"POST", "/myrepo/api/discard", true, http.StatusForbidden},
		{"POST", "/api/agent/sessions//messages", true, http.StatusForbidden},
		{"DELETE", "/api/threads/x", true, http.StatusForbidden},
		{"GET", "/", true, http.StatusForbidden},
		{"PATCH", "/api/prefs", false, http.StatusTeapot},
		{"PUT", "/api/plugins/triage/data/inbox/github:o%2Fr%237", true, http.StatusTeapot},
		{"PUT", "/myrepo/api/plugins/triage/data/inbox/a%2Fb", true, http.StatusTeapot},
		{"PUT", "/api/plugins/triage/data/inbox/a/b", true, http.StatusForbidden},
	} {
		r := httptest.NewRequest(c.method, c.path, nil)
		if c.agent {
			r.Header.Set(AgentHeader, "1")
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != c.want {
			t.Errorf("%s %s (agent %v): %d, want %d", c.method, c.path, c.agent, w.Code, c.want)
		}
	}
}

func TestAgentSettings(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	user, err := store.OpenUserPrefs()
	if err != nil {
		t.Fatal(err)
	}
	user.Set("settings", json.RawMessage(`{"providers":[{"name":"p","key":"sk-secret"}]}`), nil)
	center := notify.New(func() time.Duration { return time.Hour })
	defer center.Close()
	s, err := Open(t.TempDir(), user, center.Folder("", "folder"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	h := AgentGate(s.Handler(""))
	call := func(method, path, body string) (int, string) {
		t.Helper()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Host = "localhost"
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set(AgentHeader, "1")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w.Code, w.Body.String()
	}
	setting := func(key string) string {
		t.Helper()
		_, body := call("GET", "/api/settings", "")
		var all map[string]json.RawMessage
		json.Unmarshal([]byte(body), &all)
		return string(all[key])
	}

	if _, body := call("GET", "/api/settings", ""); strings.Contains(body, "sk-secret") || strings.Contains(body, "providers") {
		t.Fatalf("settings show what agents may not change: %s", body)
	}
	if code, _ := call("PATCH", "/api/settings", `{"key":"providers","value":[]}`); code != http.StatusBadRequest {
		t.Fatalf("providers: %d", code)
	}
	if code, body := call("PATCH", "/api/settings", `{"key":"theme","value":"pink"}`); code != http.StatusBadRequest || !strings.Contains(body, "ember") {
		t.Fatalf("a theme dv hasn't: %d %s", code, body)
	}

	// The first change keeps the Glass look the page showed, as the page's own does.
	if code, body := call("PATCH", "/api/settings", `{"key":"accent","value":"#ff00aa"}`); code != http.StatusOK {
		t.Fatalf("accent: %d %s", code, body)
	}
	if got := setting("glass"); got != "true" || setting("accent") != `"#ff00aa"` {
		t.Fatalf("glass %s, accent %s", got, setting("accent"))
	}
	var theme string
	json.Unmarshal(user.All()["theme"], &theme)
	if theme != "obsidian" || !strings.Contains(string(user.All()["settings"]), "sk-secret") {
		t.Fatalf("theme %q; settings %s", theme, user.All()["settings"])
	}
	call("PATCH", "/api/settings", `{"key":"accent","value":null}`)
	if got := setting("accent"); got != "null" {
		t.Fatalf("accent after null: %s", got)
	}

	// An action's mode stays the user's: an agent can keep one, not pick it.
	user.Set("actions", json.RawMessage(`[{"id":"a1","name":"Ship","prompt":"ship it","mode":"auto"}]`), nil)
	if code, body := call("PATCH", "/api/settings", `{"key":"actions","value":[{"id":"a1","name":"Ship it","prompt":"ship it","mode":"auto"},{"name":"Test","kind":"command","command":"go test ./..."}]}`); code != http.StatusOK {
		t.Fatalf("actions: %d %s", code, body)
	}
	var actions []map[string]any
	json.Unmarshal([]byte(setting("actions")), &actions)
	if len(actions) != 2 || actions[0]["name"] != "Ship it" || actions[1]["id"] == nil || actions[1]["id"] == "" {
		t.Fatalf("actions: %v", actions)
	}
	if code, body := call("PATCH", "/api/settings", `{"key":"actions","value":[{"name":"Go","prompt":"go","mode":"acceptEdits"}]}`); code != http.StatusBadRequest || !strings.Contains(body, "acceptEdits") {
		t.Fatalf("a new action in acceptEdits: %d %s", code, body)
	}
	if code, body := call("PATCH", "/api/settings", `{"key":"actions","value":[{"name":"Nightly","kind":"command","command":"make","every":1440}]}`); code != http.StatusBadRequest || !strings.Contains(body, "folder") {
		t.Fatalf("an every-repo action on its own with no folder: %d %s", code, body)
	}
	if code, body := call("PATCH", "/api/settings", `{"key":"repoActions","value":[{"name":"Nightly","kind":"command","command":"make","every":1440}]}`); code != http.StatusOK {
		t.Fatalf("a repo action on its own: %d %s", code, body)
	}
	if code, _ := call("POST", "/api/actions/run", `{"name":"Go","prompt":"go","mode":"auto"}`); code != http.StatusForbidden {
		t.Fatalf("a new session in auto: %d", code)
	}

	if code, body := call("POST", "/api/threads", `{"file":"a.go","startLine":1,"body":"looks off"}`); code != http.StatusOK || !strings.Contains(body, `"author":"agent"`) {
		t.Fatalf("thread: %d %s", code, body)
	}
}
