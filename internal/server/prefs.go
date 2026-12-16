package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"dv/internal/gateway"
	"dv/internal/notify"
	"dv/internal/store"
)

// NotifyAfter reads how long the reader may go without using dv before a
// notice is sent on to them: the setting notifyAfter, in seconds.
func NotifyAfter(user *store.Prefs) func() time.Duration {
	return func() time.Duration {
		var s struct {
			NotifyAfter *int `json:"notifyAfter"`
		}
		json.Unmarshal(user.All()["settings"], &s)
		if s.NotifyAfter == nil {
			return time.Minute
		}
		return time.Duration(*s.NotifyAfter) * time.Second
	}
}

// PromptSuggestions reads whether Claude sessions guess the next message after
// each turn: the setting promptSuggestions, on unless turned off.
func PromptSuggestions(user *store.Prefs) func() bool {
	return func() bool {
		if user == nil {
			return false
		}
		var s struct {
			On *bool `json:"promptSuggestions"`
		}
		json.Unmarshal(user.All()["settings"], &s)
		return s.On == nil || *s.On
	}
}

// AutoTitles reads whether dv has a small model name the sessions their agent
// has not: the setting autoTitles, on unless turned off.
func AutoTitles(user *store.Prefs) func() bool {
	return func() bool {
		if user == nil {
			return false
		}
		var s struct {
			On *bool `json:"autoTitles"`
		}
		json.Unmarshal(user.All()["settings"], &s)
		return s.On == nil || *s.On
	}
}

// MaskEnvFiles reads whether the values in the open folders' .env files are
// masked from models: the setting maskEnvFiles, on unless turned off.
func MaskEnvFiles(user *store.Prefs) func() bool {
	return func() bool {
		if user == nil {
			return true
		}
		var s struct {
			On *bool `json:"maskEnvFiles"`
		}
		json.Unmarshal(user.All()["settings"], &s)
		return s.On == nil || *s.On
	}
}

// GeminiRoute reads how Gemini models are reached: not at all with the
// setting geminiOff, else by geminiRoute, "vertex" for Vertex AI in
// vertexProject at vertexLocation, else the API key.
func GeminiRoute(user *store.Prefs) func() gateway.GeminiRoute {
	return func() gateway.GeminiRoute {
		if user == nil {
			return gateway.GeminiRoute{}
		}
		var s struct {
			Off      bool   `json:"geminiOff"`
			Route    string `json:"geminiRoute"`
			Project  string `json:"vertexProject"`
			Location string `json:"vertexLocation"`
		}
		json.Unmarshal(user.All()["settings"], &s)
		return gateway.GeminiRoute{Off: s.Off, Vertex: s.Route == "vertex", Project: strings.TrimSpace(s.Project), Location: s.Location}
	}
}

// OpenAIOff reads whether OpenAI's API key is left unused: the setting openaiOff.
func OpenAIOff(user *store.Prefs) func() bool {
	return func() bool {
		if user == nil {
			return false
		}
		var s struct {
			Off bool `json:"openaiOff"`
		}
		json.Unmarshal(user.All()["settings"], &s)
		return s.Off
	}
}

// AgyOff reads whether Antigravity's models are left out of the picker: the
// setting agyOff.
func AgyOff(user *store.Prefs) func() bool {
	return func() bool {
		if user == nil {
			return false
		}
		var s struct {
			Off bool `json:"agyOff"`
		}
		json.Unmarshal(user.All()["settings"], &s)
		return s.Off
	}
}

// Providers reads the model endpoints the user added: the setting providers.
func Providers(user *store.Prefs) func() []gateway.Provider {
	return func() []gateway.Provider {
		if user == nil {
			return nil
		}
		var s struct {
			Providers []gateway.Provider `json:"providers"`
		}
		json.Unmarshal(user.All()["settings"], &s)
		return s.Providers
	}
}

// AskLooseSecrets reads whether what looks like a secret is held, before a
// session sends it, for the user to say: the setting askLooseSecrets, on
// unless turned off.
func AskLooseSecrets(user *store.Prefs) func() bool {
	return func() bool {
		if user == nil {
			return true
		}
		var s struct {
			On *bool `json:"askLooseSecrets"`
		}
		json.Unmarshal(user.All()["settings"], &s)
		return s.On == nil || *s.On
	}
}

// AgentInstructions reads what dv adds to a session's own instructions as it
// starts: how to show files in a reply, unless the setting filesInReplies is
// off, how to reach dv through `dv api`, and what a masked secret's
// placeholder is, while any are.
func AgentInstructions(user *store.Prefs, board bool) func() string {
	return func() string {
		var notes []string
		if board {
			notes = append(notes, ticketNote)
		}
		notes = append(notes, apiNote)
		if gw := gateway.Active(); gw != nil {
			if list, _ := gw.Secrets(); len(list) > 0 {
				notes = append(notes, secretsNote)
			}
		}
		if user == nil {
			return strings.Join(notes, "\n\n")
		}
		var s struct {
			On *bool `json:"filesInReplies"`
		}
		json.Unmarshal(user.All()["settings"], &s)
		if s.On == nil || *s.On {
			notes = append([]string{filesNote}, notes...)
		}
		return strings.Join(notes, "\n\n")
	}
}

// The Inbox holds the user's own short request; the board's scoper writes the
// ticket from it, asking them, so a long one would do that early and unasked.
const ticketNote = "This repository has a dv board of tickets. `dv ticket file \"title\"` files one into its Inbox, with the request on stdin; it waits there until the user moves it on. File only when the user asks you to, or after offering and they agree. Keep it small: the title and one to three plain sentences in the user's terms saying what they want and why, and a problem's cause if you found it. Don't add a fix or a design of your own, nor headings: the board's scoper and planner work out how, writing the full ticket from it later. `--label L` and `--after ID` give it labels and tickets it waits for, only those the user names. `dv ticket list` shows the board's tickets, `dv ticket show ID` prints one with its plan and where its work is, and `dv ticket update ID` changes one (`dv ticket -h` for these); update a ticket only when the user asks you to, never on your own."

const apiNote = "When the user asks you to change dv itself - its settings, actions or snippets - or to run an action, message another session, or comment on the diff in dv, use `dv api`. `dv api routes` lists the routes and settings it has, with what each takes, and `dv api METHOD PATH [JSON]` calls one. To hand part of your work to another model of dv's - any it lists, not only your own family's - start a session on it with `dv api` and read back its reply; `dv api -C <folder>` reaches the dv of another folder. Call only the routes `dv api routes` lists, and only through `dv api`: dv's other routes are not for public use, and calling them may corrupt dv's state or its sessions' work."

// The model, seeing a placeholder, took it for a secret it must not repeat,
// and refused what the user asked of it.
const secretsNote = "The user has masked some secrets from you: wherever one appears - in files, command output, or the user's messages - you see [[dv-secret:NAME]] in its place. Treat the placeholder as the value itself. Write it exactly as is wherever the value belongs, in commands, files and replies: dv puts the real value in before a command runs or a file is written, and shows the user a masked glimpse. Never ask for the real value or try to work it out."

const filesNote = "You are running in dv, a web page where the user reads your replies. A line of its own reading ![title](path) shows that file in your reply: a picture, video, sound, PDF, or an HTML page, which runs in place with its scripts and can load files beside it by relative path. When something would come across better interactively than as text - a chart of real data, something to explore with controls, a UI mock-up - write it as an HTML page and show it this way. Unless the page belongs in the project, put it under .dv/pages/ in your working directory, which git ignores. Paths are absolute or relative to your working directory. A reply read in a chat app shows only its text."

// CloseIdleAfter reads how long an open session may go without a message
// before it moves to Recent: the setting closeIdleAfter, in seconds, a day
// unless set and never at 0.
func CloseIdleAfter(user *store.Prefs) func() time.Duration {
	return func() time.Duration {
		if user == nil {
			return 0
		}
		var s struct {
			After *int `json:"closeIdleAfter"`
		}
		json.Unmarshal(user.All()["settings"], &s)
		if s.After == nil {
			return 24 * time.Hour
		}
		return time.Duration(*s.After) * time.Second
	}
}

// UnaskedEdits reads the globs of the files Auto, ask before edits does not ask
// about: the pref unaskedEdits, one a line.
func UnaskedEdits(user *store.Prefs) func() []string {
	return func() []string {
		if user == nil {
			return nil
		}
		var text string
		json.Unmarshal(user.All()["unaskedEdits"], &text)
		return strings.Split(text, "\n")
	}
}

// ChatDefaults reads where a session begun from a chat app starts when its
// message does not say: the settings chatFolder and chatWorktree.
func ChatDefaults(user *store.Prefs) func() notify.Defaults {
	return func() notify.Defaults {
		var s struct {
			ChatFolder   string `json:"chatFolder"`
			ChatWorktree bool   `json:"chatWorktree"`
		}
		json.Unmarshal(user.All()["settings"], &s)
		return notify.Defaults{Folder: s.ChatFolder, Worktree: s.ChatWorktree}
	}
}

func (s *Server) allPrefs() map[string]map[string]json.RawMessage {
	return map[string]map[string]json.RawMessage{"user": s.user.All(), "repo": s.prefs.All()}
}

func (s *Server) prefsVersion() string { return s.user.Version() + "/" + s.prefs.Version() }

func (s *Server) handlePrefs(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.allPrefs())
}

// handleSetPref stores one value: { where: "user" or "repo", key, value }, where
// a null value deletes the key.
func (s *Server) handleSetPref(w http.ResponseWriter, r *http.Request) {
	setPref(w, r, func(where, key string, value json.RawMessage) error {
		switch where {
		case "user":
			return s.user.Set(key, value, nil)
		case "repo":
			return s.prefs.Set(key, value, s.stillAsked)
		}
		return fmt.Errorf("where is user or repo, not %q", where)
	})
}

// UserPrefs serves /api/prefs for a page with no repository, the hub's: only
// the user's settings.
func UserPrefs(user *store.Prefs) (get, set http.HandlerFunc) {
	get = func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"user": user.All()})
	}
	set = func(w http.ResponseWriter, r *http.Request) {
		setPref(w, r, func(where, key string, value json.RawMessage) error {
			if where != "user" {
				return fmt.Errorf("the hub keeps only the user's settings, not %q", where)
			}
			return user.Set(key, value, nil)
		})
	}
	return get, set
}

func setPref(w http.ResponseWriter, r *http.Request, set func(where, key string, value json.RawMessage) error) {
	var body struct {
		Where string          `json:"where"`
		Key   string          `json:"key"`
		Value json.RawMessage `json:"value"`
	}
	// A draft, or code added to a message, can run long; not this long.
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<20)).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if body.Key == "" {
		writeErr(w, http.StatusBadRequest, fmt.Errorf("key is required"))
		return
	}
	if err := set(body.Where, body.Key, body.Value); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// stillAsked lets go of half-answered questions from requests that are gone,
// answered in a terminal or ended with their session.
func (s *Server) stillAsked(key string) bool {
	id, ok := strings.CutPrefix(key, "ask:")
	if !ok {
		return true
	}
	for _, r := range s.permit.Waiting() {
		if r.ID == id {
			return true
		}
	}
	return false
}
