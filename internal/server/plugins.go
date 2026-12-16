package server

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"dv/internal/notify"
	"dv/internal/plugin"
	"dv/internal/store"
)

// pluginRun is a plugin's action as a kept action runs, its prompt filled in.
func pluginRun(m plugin.Manifest, a plugin.Action, st plugin.State, input json.RawMessage) keptAction {
	as := st.Actions[a.ID]
	mode := cmp.Or(as.Mode, st.Mode)
	if mode == "" && agentMode("", a.Mode) {
		mode = a.Mode
	}
	every := a.Every
	if as.Every != nil {
		every = *as.Every
	}
	if a.Input {
		every = 0
	}
	k := keptAction{
		ID: "plugin:" + m.ID + ":" + a.ID, Name: m.Name + ": " + a.Name,
		Model: a.Model, Effort: a.Effort, Mode: mode, Temporary: a.Temporary, Close: a.Close,
		Every: every, Folder: st.Where(m.ID, a),
	}
	if a.Command != "" {
		k.Kind, k.Command = "command", a.Command
	} else {
		k.Prompt = pluginPrompt(m, a, st, input)
	}
	return k
}

// PluginNotice is a notice from plugin m, which opens its page.
func PluginNotice(m plugin.Manifest, title, body string) notify.Notice {
	return notify.Notice{ID: noticeID(), Kind: notify.Done, Plugin: m.ID, Title: title, Where: m.Name, Body: body, Format: notify.Markdown}
}

// sessionEnv is what a session's process gets: a board agent's, or a plugin
// action's.
func (s *Server) sessionEnv(session string) []string {
	if env := s.boardEnv(session); env != nil {
		return env
	}
	s.actionsMu.Lock()
	action := s.pluginSessions[session]
	s.actionsMu.Unlock()
	if action == "" {
		return nil
	}
	return append(s.ownEnv(), pluginEnv(action)...)
}

// ownEnv points `dv api` and `dv` at this dv, from any directory a script or
// agent goes to: they would otherwise look for the dv serving where they are.
func (s *Server) ownEnv() []string {
	env := []string{"DV_ROOT=" + s.repo.Root}
	if exe, err := os.Executable(); err == nil {
		env = append(env, "PATH="+filepath.Dir(exe)+string(os.PathListSeparator)+os.Getenv("PATH"))
	}
	return env
}

// pluginEnv is what a plugin's command runs with, given its action's id.
func pluginEnv(action string) []string {
	rest, ok := strings.CutPrefix(action, "plugin:")
	id, _, _ := strings.Cut(rest, ":")
	if !ok {
		return nil
	}
	m, err := plugin.Get(id)
	if err != nil {
		return nil
	}
	return m.Env()
}

var settingRef = regexp.MustCompile(`\{\{settings\.([A-Za-z0-9_-]+)\}\}`)

// pluginPrompt is a's prompt with the input and the plugin's settings put in,
// after a word on where the agent keeps what the plugin shows.
func pluginPrompt(m plugin.Manifest, a plugin.Action, st plugin.State, input json.RawMessage) string {
	p := settingRef.ReplaceAllStringFunc(a.Prompt, func(ref string) string {
		key := settingRef.FindStringSubmatch(ref)[1]
		v, ok := st.Settings[key]
		if !ok {
			for _, s := range m.Settings {
				if s.Key == key {
					v = s.Default
				}
			}
		}
		if s, ok := v.(string); ok {
			return s
		}
		if v == nil {
			return ""
		}
		b, _ := json.Marshal(v)
		return string(b)
	})
	if len(input) > 0 && string(input) != "null" {
		var shown strings.Builder
		if b, err := json.MarshalIndent(json.RawMessage(input), "", "  "); err == nil {
			shown.Write(b)
		} else {
			shown.Write(input)
		}
		if strings.Contains(p, "{{input}}") {
			p = strings.ReplaceAll(p, "{{input}}", shown.String())
		} else {
			p += "\n\nInput:\n```json\n" + shown.String() + "\n```"
		}
	}
	note := fmt.Sprintf("This is the %q action of the dv plugin %q. Its page shows what is in its store, which you read and write with `dv api` under /api/plugins/%s/data/ (`dv api routes` lists the routes; `dv api GET /api/plugins/guide` explains the store). Files for the page to show, such as pictures or an HTML page you make, go in %s (make it if it isn't there); the page loads one as /plugin-files/%s/<name>, and Markdown in the store shows a picture there as ![what it shows](<name>).", a.Name, m.Name, m.ID, m.Files, m.ID)
	if len(m.Scripts) > 0 {
		note += fmt.Sprintf(" The plugin's own scripts, which you may run, from its folder %s:", m.Dir)
		for _, s := range m.Scripts {
			note += fmt.Sprintf("\n- `%s`: %s", s.Run, s.Does)
		}
	}
	return note + "\n\n" + p
}

// pluginsScheduled are the actions of the plugins turned on that the user
// set to run on their own in the folder at root.
func pluginsScheduled(root string, user *store.Prefs) []scheduled {
	states := plugin.States(user.All()["plugins"])
	var list []scheduled
	for _, m := range plugin.List() {
		st := states[m.ID]
		if !st.On || m.Error != "" {
			continue
		}
		for _, a := range m.Actions {
			k := pluginRun(m, a, st, nil)
			if k.Folder != "" && filepath.Clean(k.Folder) == filepath.Clean(root) && runsOnItsOwn(k) {
				list = append(list, scheduled{k.ID, k})
			}
		}
	}
	return list
}

// handleRunPluginAction runs one of a plugin's actions in a new session here:
// { input }, given to its prompt; answers { session }.
func (s *Server) handleRunPluginAction(w http.ResponseWriter, r *http.Request) {
	m, err := plugin.Get(r.PathValue("id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	st := plugin.States(s.user.All()["plugins"])[m.ID]
	if !st.On {
		writeErr(w, http.StatusForbidden, fmt.Errorf("the plugin %s is not turned on", m.Name))
		return
	}
	var a *plugin.Action
	for i := range m.Actions {
		if m.Actions[i].ID == r.PathValue("action") {
			a = &m.Actions[i]
		}
	}
	if a == nil {
		writeErr(w, http.StatusNotFound, fmt.Errorf("%s has no action %q", m.Name, r.PathValue("action")))
		return
	}
	var body struct {
		Input json.RawMessage `json:"input"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil && !errors.Is(err, io.EOF) {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	k := pluginRun(m, *a, st, body.Input)
	run := actionRun{ID: k.ID, Name: k.Name, Kind: k.Kind, Command: k.Command, Prompt: k.Prompt, Model: k.Model, Effort: k.Effort, Mode: k.Mode, Temporary: k.Temporary, Close: k.Close}
	if k.Kind == "command" {
		if len(body.Input) > 0 && string(body.Input) != "null" {
			run.Input = body.Input
		}
		// One run per item, so a second click on another doesn't wait on the first.
		if a.Input {
			run.ID += ":" + strconv.FormatInt(time.Now().UnixNano(), 36)
		}
		if err := s.runCommand(run); err != nil {
			writeErr(w, http.StatusConflict, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"command": run.ID})
		return
	}
	id, err := s.startFor(run)
	if err == nil {
		err = s.sendAction(id, run)
	}
	if err != nil {
		writeErr(w, http.StatusConflict, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"session": id})
}
