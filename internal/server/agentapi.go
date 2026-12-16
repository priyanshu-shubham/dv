package server

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math/big"
	"net/http"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

// AgentHeader marks a request from `dv api`. Only AgentRoutes answer it.
// Anything running as the user can still call any route without it: this
// keeps a cooperating agent on the routes meant for it, and is not a boundary.
const AgentHeader = "X-Dv-Agent"

type AgentRoute struct {
	Method, Path, Does string
}

// AgentRoutes are what an agent may ask of the dv serving its folder. Every
// other route is the page's: it is neither listed nor answered.
var AgentRoutes = []AgentRoute{
	{"GET", "/api/settings", "The settings below, each with its value; null is its default."},
	{"PATCH", "/api/settings", `Changes one: {"key": "theme", "value": "ember"}. A null value puts it back to its default.`},
	{"GET", "/api/agent/sessions", "The sessions, {sessions: [{id, title, ...}]}, and the models, efforts and modes an action or a new session can name: {models: [{id, label, efforts}], modes}."},
	{"GET", "/api/agent/commands", "The slash commands and skills a session takes: {commands: [{name, description}]}."},
	{"POST", "/api/actions/run", `Runs a prompt or a command now, as an action does. A prompt: {"name", "prompt", "session"}, sent to that session, or with "session": "" to a new one started on {"model", "effort", "mode", "temporary", "close"}; answers {session}. A command, run in the folder: {"id", "name", "kind": "command", "command"}.`},
	{"GET", "/api/actions/running", "The command actions running, and those whose output is kept: {running: [{id, ...}], ran: [id]}."},
	{"GET", "/api/actions/{id}/output", "A command action's latest output: {name, command, running, output, cut}."},
	{"POST", "/api/actions/{id}/stop", "Stops a command action, and what it started."},
	{"POST", "/api/agent/sessions/{id}/messages", `Sends a session a message: {"text"}. One working on a turn takes it once that turn is done.`},
	{"POST", "/api/agent/sessions/{id}/title", `Renames a session: {"title"}.`},
	{"GET", "/api/agent/sessions/{id}/reply", "What a session said last, {busy, reply}; ?wait=N waits up to N seconds (at most 280) for its turn to end. With POST /api/actions/run, how to hand work to a session on any model listed above and read back its answer."},
	{"POST", "/api/agent/sessions/{id}/interrupt", "Stops the turn a session is on."},
	{"GET", "/api/threads", "The review's comment threads on the diff: {threads: [{id, file, side, startLine, endLine, resolved, comments: [{author, body}]}]}."},
	{"POST", "/api/threads", `Comments on code for the user to read in the diff: {"file", "startLine", "endLine", "side", "body"}. side is "new" for the file as it is, "old" for before the change, or "file" with startLine 0 for the whole file.`},
	{"POST", "/api/threads/{id}/replies", `Replies in a thread: {"body"}.`},
	{"PATCH", "/api/threads/{id}", `Resolves a thread, or opens it again: {"resolved": true}.`},
	{"GET", "/api/plugins", "The plugins installed, {dir, plugins: [{id, name, actions, settings, ...}]}: pages dv shows, each with a store of JSON documents."},
	{"GET", "/api/plugins/guide", "How to write a plugin and use its store, in Markdown."},
	{"GET", "/api/plugins/{id}/data/{collection}", `A plugin's documents, {items: [{key, value, updated}]}; ?where={"status":"open"}&order=field&desc=1&limit=50 narrows them.`},
	{"POST", "/api/plugins/{id}/data/{collection}", `Writes many at once: {"items": [{"key", "value"}], "merge": true keeps fields not given, "replace": true deletes the rest}.`},
	{"DELETE", "/api/plugins/{id}/data/{collection}", "Empties a collection."},
	{"GET", "/api/plugins/{id}/data/{collection}/{key}", "One document. In a path, a key's / # ? % and spaces are written %2F %23 %3F %25 %20."},
	{"PUT", "/api/plugins/{id}/data/{collection}/{key}", "Sets one document; the body is its value."},
	{"PATCH", "/api/plugins/{id}/data/{collection}/{key}", "Merges the body into one document, as a JSON merge patch: null removes a field."},
	{"DELETE", "/api/plugins/{id}/data/{collection}/{key}", "Deletes one document."},
	{"POST", "/api/plugins/{id}/notify", `Tells the user something for a plugin, as a notice that reaches their phone or chat as dv's do, and opens the plugin's page: {"title", "body"}, the body Markdown.`},
}

// handleAgentReply is a session's last reply, { busy, reply }, waiting with
// ?wait=N up to N seconds for its turn to end. A session just sent its first
// message may not be at work yet, so one with nothing said yet is waited on.
func (s *Server) handleAgentReply(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !sessionID.MatchString(id) {
		writeErr(w, http.StatusBadRequest, fmt.Errorf("%q is not a session id", id))
		return
	}
	wait, _ := strconv.Atoi(r.URL.Query().Get("wait"))
	start := time.Now()
	deadline := start.Add(time.Duration(min(max(wait, 0), 280)) * time.Second)
	for {
		busy := false
		for _, x := range s.agent.Activity() {
			if x.ID == id {
				busy = x.Busy
			}
		}
		reply := s.agent.Reply(id)
		settling := reply == "" && time.Since(start) < 20*time.Second
		if !(busy || settling) || !time.Now().Before(deadline) {
			writeJSON(w, http.StatusOK, map[string]any{"busy": busy, "reply": redacted(reply)})
			return
		}
		select {
		case <-time.After(time.Second):
		case <-r.Context().Done():
			return
		}
	}
}

// AgentGate turns away a call from `dv api` to a route not in AgentRoutes.
func AgentGate(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Escaped, so a %2F inside a segment, as in a plugin store's key, stays in it.
		if isAgent(r) && !agentMay(r.Method, folderPath(r.URL.EscapedPath())) {
			writeErr(w, http.StatusForbidden, errors.New("not one of dv's routes for agents; `dv api routes` lists them"))
			return
		}
		h.ServeHTTP(w, r)
	})
}

func isAgent(r *http.Request) bool { return r.Header.Get(AgentHeader) != "" }

// folderPath is a path as the folder's dv has it: in a hub, without the
// folder's slug ahead of it.
func folderPath(p string) string {
	if strings.HasPrefix(p, "/api/") {
		return p
	}
	if i := strings.IndexByte(strings.TrimPrefix(p, "/"), '/'); i >= 0 {
		return p[i+1:]
	}
	return p
}

func agentMay(method, path string) bool {
	got := strings.Split(path, "/")
	return slices.ContainsFunc(AgentRoutes, func(a AgentRoute) bool {
		want := strings.Split(a.Path, "/")
		if a.Method != method || len(want) != len(got) {
			return false
		}
		for i, w := range want {
			if strings.HasPrefix(w, "{") && got[i] != "" {
				continue
			}
			if w != got[i] {
				return false
			}
		}
		return true
	})
}

// An agent may start a session, or keep an action, only in a mode that asks
// at least as much as the user's own default. The others are the user's to pick.
func agentMode(agent, mode string) bool {
	if agent == "codex" {
		return mode == ""
	}
	return mode == "" || mode == "default" || mode == "plan"
}

const modeRefused = "an agent can pick only the usual mode, default or plan; %q is the user's to pick, in dv's page"

// AgentSetting is a setting an agent may read and change.
type AgentSetting struct {
	Key, Values, Does string
	// Where it is kept: the pref, or with none the key among the user's
	// "settings"; repo for the repository's prefs rather than the user's.
	pref  string
	repo  bool
	check func(old, v json.RawMessage) (json.RawMessage, error)
}

var themes = []string{"dark", "graphite", "obsidian", "ember", "light"}

var AgentSettings = []AgentSetting{
	{Key: "actions", pref: "actions", Values: actionShape, check: checkActions(false),
		Does: "The actions kept for every repository, run in a click from ⚡ or Alt+A. A prompt action sends its prompt to the session open (where: current) or to a new one set up as it says; a command action runs its command in the folder. every runs one on its own, every that many minutes, once, in folder: an absolute path open in dv."},
	{Key: "repoActions", pref: "actions", repo: true, Values: actionShape, check: checkActions(true),
		Does: "The actions kept for this repository only, listed ahead of the others. every runs one on its own in this folder, every that many minutes."},
	{Key: "snippets", Values: `[{"name", "text"}]`, check: checkSnippets,
		Does: "Text a ; in the message box puts in, picked by name."},
	{Key: "ask", pref: "ask", Values: `{"model", "effort", "mode", "prompts": [text]}`, check: checkAsk,
		Does: "What the Ask panel starts a conversation on, and the starter prompts it offers."},
	{Key: "hiddenModels", pref: "hiddenModels", Values: "[model id]", check: textList,
		Does: "Models left out of the model picker."},
	{Key: "modelOrder", pref: "modelOrder", Values: "[model id]", check: textList,
		Does: "The model picker's order; models not named follow."},
	pick("theme", "The colour theme.", themes...).in("theme"),
	{Key: "accent", Values: `"#rrggbb"`, check: matching(regexp.MustCompile(`^#[0-9a-fA-F]{6}$`), "a colour as #rrggbb"),
		Does: "The accent colour, also the tab icon's; null for the theme's own."},
	pick("uiFont", "The interface's font.", "system", "inter", "geist", "plex"),
	pick("codeFont", "The code's font.", "jetbrains", "geist", "fira", "commit", "system"),
	number("codeSize", "The code's size, in pixels.", 11, 15),
	pick("codeColors", "The code's colours.", "dusk", "github", "one", "solarized", "tomorrow", "monokai"),
	pick("density", "How much room things take.", "compact", "default", "roomy"),
	pick("corners", "How rounded corners are.", "sharp", "default", "round"),
	pick("changes", "How changed lines show in a diff.", "shaded", "light", "gutter"),
	pick("glow", "The glow around what is picked.", "off", "soft", "strong"),
	flag("glass", "Panels as frosted glass over the ground."),
	number("glassBlur", "The glass's blur, in pixels.", 0, 40),
	number("glassOpacity", "The glass's opacity, in percent.", 25, 90),
	flag("motion", "Animations; false turns them off."),
	pick("sidebar", "The side the sidebar is on.", "left", "right"),
	{Key: "tabName", Values: "text, up to 20 letters, digits, spaces, . _ -", check: matching(regexp.MustCompile(`^[\p{L}\p{N}._-][\p{L}\p{N} ._-]{0,19}$`), "up to 20 letters, digits, spaces, . _ or -"),
		Does: "The name in the browser's tab and the top bar, in place of dv."},
	pick("tabIcon", "The tab's icon: a ring or a disc in the accent; null for dv's own.", "ring", "filled"),
}

const actionShape = `[{"id", "name", "kind": "prompt" or "command", "prompt", "command", "where": "new" or "current", "model", "effort", "mode", "temporary", "close", "every": minutes, "folder"}]`

func (a AgentSetting) in(pref string) AgentSetting {
	a.pref = pref
	return a
}

func pick(key, does string, values ...string) AgentSetting {
	quoted := make([]string, len(values))
	for i, v := range values {
		quoted[i] = strconv.Quote(v)
	}
	return AgentSetting{Key: key, Does: does, Values: strings.Join(quoted, ", "), check: func(_, v json.RawMessage) (json.RawMessage, error) {
		var s string
		if json.Unmarshal(v, &s) != nil || !slices.Contains(values, s) {
			return nil, fmt.Errorf("it is one of %s", strings.Join(quoted, ", "))
		}
		return v, nil
	}}
}

func flag(key, does string) AgentSetting {
	return AgentSetting{Key: key, Does: does, Values: "true, false", check: func(_, v json.RawMessage) (json.RawMessage, error) {
		var b bool
		if json.Unmarshal(v, &b) != nil {
			return nil, errors.New("it is true or false")
		}
		return v, nil
	}}
}

func number(key, does string, lo, hi int) AgentSetting {
	return AgentSetting{Key: key, Does: does, Values: fmt.Sprintf("%d to %d", lo, hi), check: func(_, v json.RawMessage) (json.RawMessage, error) {
		var n int
		if json.Unmarshal(v, &n) != nil || n < lo || n > hi {
			return nil, fmt.Errorf("it is a whole number from %d to %d", lo, hi)
		}
		return v, nil
	}}
}

func matching(re *regexp.Regexp, what string) func(_, v json.RawMessage) (json.RawMessage, error) {
	return func(_, v json.RawMessage) (json.RawMessage, error) {
		var s string
		if json.Unmarshal(v, &s) != nil || !re.MatchString(s) {
			return nil, fmt.Errorf("it is %s", what)
		}
		return v, nil
	}
}

func textList(_, v json.RawMessage) (json.RawMessage, error) {
	var l []string
	if json.Unmarshal(v, &l) != nil {
		return nil, errors.New("it is a list of text")
	}
	return v, nil
}

// keptAction is an action as the page keeps it.
type keptAction struct {
	ID, Name, Kind, Prompt, Command, Where, Agent, Mode, Model, Effort string
	Exec, Temporary, Close                                             bool
	Every                                                              int    // minutes between runs on its own; 0 for none
	Folder                                                             string // where one kept for every repository runs on its own
}

// checkActions takes the list as the page keeps it, each action's other
// fields as they are, giving an id to a new one.
func checkActions(repo bool) func(old, v json.RawMessage) (json.RawMessage, error) {
	return func(old, v json.RawMessage) (json.RawMessage, error) { return checkActionList(repo, old, v) }
}

func checkActionList(repo bool, old, v json.RawMessage) (json.RawMessage, error) {
	var was []keptAction
	json.Unmarshal(old, &was)
	modes := map[string]string{}
	for _, a := range was {
		modes[a.ID] = a.Mode
	}
	var raw []map[string]any
	var list []keptAction
	if json.Unmarshal(v, &raw) != nil || json.Unmarshal(v, &list) != nil {
		return nil, errors.New("it is a list of actions: " + actionShape)
	}
	ids := map[string]bool{}
	for i, a := range list {
		switch {
		case strings.TrimSpace(a.Name) == "":
			return nil, fmt.Errorf("action %d has no name", i+1)
		case a.Kind != "" && a.Kind != "prompt" && a.Kind != "command":
			return nil, fmt.Errorf("%s: kind is prompt or command", a.Name)
		case a.Kind == "command" && strings.TrimSpace(a.Command) == "":
			return nil, fmt.Errorf("%s: a command action needs its command", a.Name)
		case a.Kind != "command" && strings.TrimSpace(a.Prompt) == "":
			return nil, fmt.Errorf("%s: a prompt action needs its prompt", a.Name)
		case a.Where != "" && a.Where != "new" && a.Where != "current":
			return nil, fmt.Errorf("%s: where is new or current", a.Name)
		case a.Agent != "" && a.Agent != "codex":
			return nil, fmt.Errorf("%s: agent is empty for Claude, or codex", a.Name)
		case !agentMode(a.Agent, a.Mode) && modes[a.ID] != a.Mode:
			return nil, fmt.Errorf("%s: "+modeRefused, a.Name, a.Mode)
		case a.Every < 0:
			return nil, fmt.Errorf("%s: every is minutes between runs, or 0 for none", a.Name)
		case a.Every > 0 && a.Kind != "command" && (a.Where == "current" || a.Agent == "codex" && !a.Exec):
			return nil, fmt.Errorf("%s: only a command, or a prompt to a new Claude session or codex exec, runs on its own", a.Name)
		case a.Every > 0 && !repo && !filepath.IsAbs(a.Folder):
			return nil, fmt.Errorf("%s: one kept for every repository runs on its own in folder, an absolute path", a.Name)
		}
		if a.ID == "" {
			a.ID = actionID()
			raw[i]["id"] = a.ID
		}
		if ids[a.ID] {
			return nil, fmt.Errorf("two actions have the id %q", a.ID)
		}
		ids[a.ID] = true
	}
	return json.Marshal(raw)
}

// actionID is made as the page makes one.
func actionID() string {
	id := strconv.FormatInt(time.Now().UnixMilli(), 36)
	for range 4 {
		n, _ := rand.Int(rand.Reader, big.NewInt(36))
		id += strconv.FormatInt(n.Int64(), 36)
	}
	return id
}

func checkSnippets(_, v json.RawMessage) (json.RawMessage, error) {
	var list []struct{ Name, Text string }
	if json.Unmarshal(v, &list) != nil {
		return nil, errors.New(`it is a list of {"name", "text"}`)
	}
	names := map[string]bool{}
	for i, s := range list {
		if s.Name == "" || strings.TrimSpace(s.Text) == "" {
			return nil, fmt.Errorf("snippet %d needs a name and text", i+1)
		}
		if names[s.Name] {
			return nil, fmt.Errorf("two snippets are named %q", s.Name)
		}
		names[s.Name] = true
	}
	return v, nil
}

func checkAsk(old, v json.RawMessage) (json.RawMessage, error) {
	var was, ask struct {
		Mode    string
		Prompts []string
	}
	json.Unmarshal(old, &was)
	if json.Unmarshal(v, &ask) != nil {
		return nil, errors.New(`it is {"model", "effort", "mode", "prompts": [text]}`)
	}
	if !agentMode("", ask.Mode) && ask.Mode != was.Mode {
		return nil, fmt.Errorf(modeRefused, ask.Mode)
	}
	return v, nil
}

func agentSetting(key string) (AgentSetting, bool) {
	i := slices.IndexFunc(AgentSettings, func(a AgentSetting) bool { return a.Key == key })
	if i < 0 {
		return AgentSetting{}, false
	}
	return AgentSettings[i], true
}

func (s *Server) settingValue(a AgentSetting) json.RawMessage {
	if a.repo {
		return s.prefs.All()[a.pref]
	}
	if a.pref != "" {
		return s.user.All()[a.pref]
	}
	var kept map[string]json.RawMessage
	json.Unmarshal(s.user.All()["settings"], &kept)
	return kept[a.Key]
}

func (s *Server) handleReadSettings(w http.ResponseWriter, r *http.Request) {
	out := map[string]json.RawMessage{}
	for _, a := range AgentSettings {
		out[a.Key] = s.settingValue(a)
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleWriteSetting(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Key   string          `json:"key"`
		Value json.RawMessage `json:"value"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	a, ok := agentSetting(req.Key)
	if !ok {
		writeErr(w, http.StatusBadRequest, fmt.Errorf("%q is not a setting an agent can change; `dv api routes` lists those", req.Key))
		return
	}
	v := req.Value
	if len(v) == 0 {
		v = json.RawMessage("null")
	}
	if string(v) != "null" {
		var err error
		if v, err = a.check(s.settingValue(a), v); err != nil {
			writeErr(w, http.StatusBadRequest, fmt.Errorf("%s: %w", a.Key, err))
			return
		}
	}
	if err := s.writeSetting(a, v); err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) writeSetting(a AgentSetting, v json.RawMessage) error {
	if a.repo {
		return s.prefs.Set(a.pref, v, s.stillAsked)
	}
	if a.pref != "" && a.pref != "theme" {
		return s.user.Set(a.pref, v, nil)
	}
	all := s.user.All()
	var kept map[string]json.RawMessage
	json.Unmarshal(all["settings"], &kept)
	if kept == nil {
		kept = map[string]json.RawMessage{}
	}
	before := maps.Clone(kept)
	theme := pinLook(all, kept)
	if a.pref == "theme" {
		theme = string(v)
	} else if string(v) == "null" {
		delete(kept, a.Key)
	} else {
		kept[a.Key] = v
	}
	if !maps.EqualFunc(before, kept, func(x, y json.RawMessage) bool { return string(x) == string(y) }) {
		b, _ := json.Marshal(kept)
		if err := s.user.Set("settings", b, nil); err != nil {
			return err
		}
	}
	if theme == "" {
		return nil
	}
	return s.user.Set("theme", json.RawMessage(theme), nil)
}

// pinLook keeps the look the page shows before one is picked, Glass, as
// useLook's keep does on a first change, so a change to anything else does not
// drop the page to Near-black. It is the theme to keep, as JSON, "" when
// there is one.
func pinLook(all map[string]json.RawMessage, kept map[string]json.RawMessage) string {
	var theme string
	json.Unmarshal(all["theme"], &theme)
	settings, _ := json.Marshal(kept)
	if !unpicked(theme, settings) {
		return ""
	}
	for k, v := range map[string]string{"corners": `"round"`, "glass": "true", "glow": `"soft"`, "changes": `"light"`, "uiFont": `"inter"`, "codeFont": `"commit"`} {
		if _, ok := kept[k]; !ok {
			kept[k] = json.RawMessage(v)
		}
	}
	return `"obsidian"`
}
