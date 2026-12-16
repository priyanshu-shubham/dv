package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"dv/internal/store"
)

func TestTodos(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	user, err := store.OpenUserPrefs()
	if err != nil {
		t.Fatal(err)
	}
	s, err := Open(t.TempDir(), user, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	ts := httptest.NewServer(s.Handler(""))
	defer ts.Close()
	call := func(method, path, body string, out any) int {
		t.Helper()
		req, _ := http.NewRequest(method, ts.URL+path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if out != nil {
			json.NewDecoder(resp.Body).Decode(out)
		}
		return resp.StatusCode
	}

	const id = "0b5c9a3e-1f2d-4c6b-8a7e-9d0c1b2a3f4e"
	path := "/api/agent/sessions/" + id + "/todos"
	if got := call("POST", path, `{"text": "  "}`, nil); got != http.StatusBadRequest {
		t.Fatalf("an empty to-do: %d", got)
	}
	call("POST", path, `{"text": "rename the flag once the release is out"}`, nil)
	var added struct{ Todo store.Todo }
	call("POST", path, `{"text": "check the migration on prod", "agent": true}`, &added)
	if added.Todo.ID != 2 || !added.Todo.Agent {
		t.Fatalf("added %+v", added.Todo)
	}

	var list struct{ Todos []store.Todo }
	call("GET", path, "", &list)
	if len(list.Todos) != 2 || list.Todos[0].Agent || list.Todos[0].Text != "rename the flag once the release is out" {
		t.Fatalf("listed %+v", list.Todos)
	}
	if got := call("DELETE", path+"/1", "", nil); got != http.StatusOK {
		t.Fatalf("done: %d", got)
	}
	if got := call("DELETE", path+"/1", "", nil); got != http.StatusNotFound {
		t.Fatalf("done twice: %d", got)
	}
	var sessions struct{ Todos map[string][]store.Todo }
	call("GET", "/api/agent/sessions", "", &sessions)
	if got := sessions.Todos[id]; len(got) != 1 || got[0].ID != 2 {
		t.Fatalf("the session list's %+v", sessions.Todos)
	}

	call("POST", path, `{"text": "a third"}`, &added)
	if added.Todo.ID != 3 {
		t.Fatalf("a third's id %d", added.Todo.ID)
	}

	call("POST", "/api/agent/sessions/"+id+"/remove", "", nil)
	if got := s.saved.Todos()[id]; len(got) != 0 {
		t.Fatalf("a removed session keeps %+v", got)
	}

	if env := s.agent.Env(id); !slices.Contains(env, "DV_SESSION="+id) {
		t.Fatalf("a session's environment %v", env)
	}
	if !strings.Contains(s.agent.Instructions(id), "dv todo add") {
		t.Fatal("a session isn't told of its to-do list")
	}
}
