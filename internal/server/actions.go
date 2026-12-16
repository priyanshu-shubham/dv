package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"

	"dv/internal/agent"
)

// An action is what the reader keeps in dv to run in a click: a prompt, sent
// to the session they are in or to a new one set up as the action says, or a
// command. The page keeps the actions, among its settings, and sends the one
// run.
type actionRun struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Kind    string `json:"kind"` // "command" runs Command; otherwise Prompt is sent
	Command string `json:"command"`
	Prompt  string `json:"prompt"`
	Session string `json:"session"` // the session to send it to; "" starts one
	// A new session's.
	Agent     string `json:"agent"` // "codex" runs Prompt with the Codex CLI, in a terminal; "" is Claude Code
	Exec      bool   `json:"exec"`  // Codex's with `codex exec` instead, as a command action runs
	Model     string `json:"model"`
	Effort    string `json:"effort"`
	Mode      string `json:"mode"`
	Temporary bool   `json:"temporary"`
	Close     bool   `json:"close"` // once its turn is done, unless it failed
	// Input is a plugin command's, from its page: on its stdin, and in
	// $DV_PLUGIN_INPUT when small enough for the environment.
	Input []byte `json:"-"`
}

// ranAction is what is kept of an action until its session's turn is done,
// for the notice of it and what comes after.
type ranAction struct {
	name  string
	close bool
}

// handleRunAction starts an action's command, or sends its prompt: { session },
// the one it went to.
func (s *Server) handleRunAction(w http.ResponseWriter, r *http.Request) {
	var a actionRun
	if err := json.NewDecoder(r.Body).Decode(&a); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if a.Kind == "command" {
		if a.Command = strings.TrimSpace(a.Command); a.Command == "" {
			writeErr(w, http.StatusBadRequest, errors.New("the action has no command"))
		} else if err := s.runCommand(a); err != nil {
			writeErr(w, http.StatusConflict, err)
		} else {
			writeJSON(w, http.StatusOK, map[string]string{})
		}
		return
	}
	if a.Prompt = strings.TrimSpace(a.Prompt); a.Prompt == "" {
		writeErr(w, http.StatusBadRequest, errors.New("the action has no prompt"))
		return
	}
	if isAgent(r) && a.Session == "" && !agentMode(a.Agent, a.Mode) {
		writeErr(w, http.StatusForbidden, fmt.Errorf(modeRefused, a.Mode))
		return
	}
	if a.Agent == "codex" && a.Session == "" {
		if !codexInstalled() {
			writeErr(w, http.StatusBadRequest, errors.New("Codex is not installed here"))
			return
		}
		if !a.Exec {
			t, err := s.runCodexTerminal(a)
			if err != nil {
				writeErr(w, http.StatusInternalServerError, err)
				return
			}
			writeJSON(w, http.StatusOK, map[string]string{"terminal": t.ID()})
			return
		}
		a.Command = "codex exec: " + firstLine(a.Prompt)
		if err := s.runCommand(a, codexArgs(a)...); err != nil {
			writeErr(w, http.StatusConflict, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{})
		return
	}
	id := a.Session
	if id != "" && !sessionID.MatchString(id) {
		writeErr(w, http.StatusBadRequest, fmt.Errorf("%q is not a session id", id))
		return
	}
	if id == "" {
		var err error
		if id, err = s.startFor(a); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
	}
	if err := s.sendAction(id, a); err != nil {
		writeErr(w, http.StatusConflict, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"session": id})
}

// sendAction sends a's prompt to the session, remembering it was a's for the
// notice of its turn, and to close the session after if a started it.
func (s *Server) sendAction(session string, a actionRun) error {
	s.actionsMu.Lock()
	if s.actions == nil {
		s.actions = map[string]ranAction{}
	}
	s.actions[session] = ranAction{name: a.Name, close: a.Close && a.Session == ""}
	if strings.HasPrefix(a.ID, "plugin:") {
		if s.pluginSessions == nil {
			s.pluginSessions = map[string]string{}
		}
		s.pluginSessions[session] = a.ID
	}
	s.actionsMu.Unlock()
	if _, err := s.sendVia(session, "", a.Prompt, nil, ""); err != nil {
		s.takeAction(session)
		return err
	}
	return nil
}

// startFor makes the session an action runs in, as it says: a model, effort
// or mode that is not on offer is left to the agent's own.
func (s *Server) startFor(a actionRun) (string, error) {
	switch {
	case !agent.Available():
		return "", errors.New("Claude Code is not installed here")
	case a.Agent != "":
		return "", fmt.Errorf("dv starts Claude Code sessions, not %q ones", a.Agent)
	}
	id, err := s.agent.Create()
	if err != nil {
		return "", err
	}
	var mode *string
	model, effort := s.picks(id, a.Model, a.Effort)
	if slices.ContainsFunc(agentModes, func(c choice) bool { return c.ID == a.Mode }) {
		mode = &a.Mode
	}
	if model != nil || mode != nil || effort != nil {
		if err := s.agent.Configure(id, model, mode, effort); err != nil {
			return "", err
		}
	}
	if a.Temporary {
		if err := s.agent.SetTemporary(id, true); err != nil {
			return "", err
		}
	}
	return id, nil
}

// picks is the model and effort a new session takes of those asked for, nil
// for one not on offer. What Claude Code offers is only known once it has
// been asked, which a server just started has not; until then the picks,
// made from that list in the page, are trusted.
func (s *Server) picks(session, model, effort string) (*string, *string) {
	models := s.modelsFor(session)
	known := len(models) > 0
	i := slices.IndexFunc(models, func(m agent.Model) bool { return m.ID == model })
	var m, e *string
	if model != "" && (i >= 0 || !known) {
		m = &model
	}
	if effort != "" && (i >= 0 && slices.Contains(models[i].Efforts, effort) || !known) {
		e = &effort
	}
	return m, e
}

// takeAction is the action a session's turn was for, which it forgets.
func (s *Server) takeAction(session string) (ranAction, bool) {
	s.actionsMu.Lock()
	defer s.actionsMu.Unlock()
	a, ok := s.actions[session]
	delete(s.actions, session)
	return a, ok
}
