package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"unicode/utf8"

	"dv/internal/store"
)

const maxTodo = 4000

// todoNote is left out of board agents' instructions: their follow-ups go to
// the board, as suggestions.
const todoNote = "This session has a to-do list in dv, which the user sends back to you an entry at a time, as a message, when they choose to. When you or the user put something off for later - a follow-up, something outside this task, a check that has to wait - add it with `dv todo add \"text\"`, written as what to do, since it comes back to you later as the message asking for it, with what you will need to pick it up again. Then say in your reply that you added it. It is not a plan of your own steps within the task at hand. `dv todo list` shows the list, and `dv todo done ID` takes off one that is done or no longer needed."

func (s *Server) handleTodos(w http.ResponseWriter, r *http.Request) {
	id, ok := session(w, r)
	if !ok {
		return
	}
	list := s.saved.Todos()[id]
	if list == nil {
		list = []store.Todo{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"todos": list})
}

func (s *Server) handleTodoAdd(w http.ResponseWriter, r *http.Request) {
	id, ok := session(w, r)
	if !ok {
		return
	}
	var req struct {
		Text  string `json:"text"`
		Agent bool   `json:"agent"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	text := strings.TrimSpace(req.Text)
	switch {
	case text == "":
		writeErr(w, http.StatusBadRequest, errors.New("the to-do is empty"))
		return
	case utf8.RuneCountInString(text) > maxTodo:
		writeErr(w, http.StatusBadRequest, errors.New("a to-do is at most 4000 characters; keep the detail in a file and name it"))
		return
	}
	t, err := s.saved.AddTodo(id, text, req.Agent)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"todo": t})
}

func (s *Server) handleTodoDone(w http.ResponseWriter, r *http.Request) {
	id, todo, ok := sessionTodo(w, r)
	if !ok {
		return
	}
	_, found, err := s.saved.TakeTodo(id, todo)
	switch {
	case err != nil:
		writeErr(w, http.StatusInternalServerError, err)
	case !found:
		writeErr(w, http.StatusNotFound, errors.New("no such to-do"))
	default:
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	}
}

// handleTodoSend sends a to-do to its session as a message, taking it off the
// list once the session has it.
func (s *Server) handleTodoSend(w http.ResponseWriter, r *http.Request) {
	id, todo, ok := sessionTodo(w, r)
	if !ok {
		return
	}
	var t *store.Todo
	for _, x := range s.saved.Todos()[id] {
		if x.ID == todo {
			t = &x
		}
	}
	if t == nil {
		writeErr(w, http.StatusNotFound, errors.New("no such to-do"))
		return
	}
	by := "the user"
	if t.Agent {
		by = "you"
	}
	note := "This message is an entry from this session's to-do list, added earlier by " + by + ", which the user has now picked to do."
	uuid, err := s.sendVia(id, "", withContext(t.Text, note), nil, "")
	if err != nil {
		writeErr(w, http.StatusConflict, err)
		return
	}
	s.saved.TakeTodo(id, todo)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "uuid": uuid})
}

func sessionTodo(w http.ResponseWriter, r *http.Request) (string, int, bool) {
	id, ok := session(w, r)
	if !ok {
		return "", 0, false
	}
	todo, err := strconv.Atoi(r.PathValue("todo"))
	if err != nil {
		writeErr(w, http.StatusBadRequest, errors.New("a to-do's id is a number"))
		return "", 0, false
	}
	return id, todo, true
}
