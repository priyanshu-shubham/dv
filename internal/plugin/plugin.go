// Package plugin loads the user's plugins: pages dv draws in a sandboxed
// frame, each with a store of its own, reaching the rest of dv only through
// what the user granted them when turning them on.
package plugin

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"

	"dv/internal/store"
)

// Manifest is a plugin's plugin.json, beside its page.
type Manifest struct {
	ID          string    `json:"id"` // its folder's name
	Name        string    `json:"name"`
	Description string    `json:"description,omitempty"`
	Version     string    `json:"version,omitempty"`
	Entry       string    `json:"entry,omitempty"`
	Icon        string    `json:"icon,omitempty"`
	Places      []string  `json:"places,omitempty"`
	Permissions []string  `json:"permissions,omitempty"`
	Actions     []Action  `json:"actions,omitempty"`
	Settings    []Setting `json:"settings,omitempty"`
	Scripts     []Script  `json:"scripts,omitempty"`
	// Dir is its folder, where its page and scripts are.
	Dir string `json:"dir,omitempty"`
	// Files is the folder its agents put files in for its page to show, as
	// /plugin-files/<id>/<name>: pictures they made, say.
	Files string `json:"files,omitempty"`
	// Error is why it could not be loaded; the rest may then be missing.
	Error string `json:"error,omitempty"`
}

// FilesDir is where plugin id's agents put files for its page.
func FilesDir(id string) (string, error) {
	dir, err := store.DataDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "plugins", id, "files"), nil
}

// Action is a prompt the plugin runs in a new session, or a command it runs
// in the folder: when its page asks, or every so many minutes once the user
// picks a folder for it.
type Action struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Prompt    string `json:"prompt,omitempty"`
	Command   string `json:"command,omitempty"`
	Every     int    `json:"every,omitempty"`
	Model     string `json:"model,omitempty"`
	Effort    string `json:"effort,omitempty"`
	Mode      string `json:"mode,omitempty"`
	Temporary bool   `json:"temporary,omitempty"`
	Close     bool   `json:"close,omitempty"`
	// Input is an action the page runs on something of its own, such as an
	// item to send: never on a schedule, nor from Settings. A prompt with
	// {{input}} in it is one.
	Input bool `json:"input,omitempty"`
}

// Script is a program in the plugin's folder that its agents may run, told
// to them in every action's prompt.
type Script struct {
	Run  string `json:"run"` // how to run it, from the plugin's folder: "scripts/jira.py search <jql>"
	Does string `json:"does"`
}

// Setting is a value the user gives the plugin in Settings → Plugins.
type Setting struct {
	Key     string   `json:"key"`
	Label   string   `json:"label"`
	Type    string   `json:"type,omitempty"`
	Note    string   `json:"note,omitempty"`
	Options []string `json:"options,omitempty"`
	Default any      `json:"default,omitempty"`
}

// Permissions are what a plugin's page may ask of dv beyond its own store,
// notices and actions.
var Permissions = map[string]string{
	"sessions": "Start sessions in your folders, send them messages and read their list",
	"tickets":  "File tickets on your folders' boards and read them",
	"review":   "Open a pull request for review, in its repository or a worktree of its own",
}

var (
	Places      = []string{"hub", "folder"}
	settingType = []string{"", "text", "textarea", "toggle", "select", "folder", "number"}
	validID     = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,47}$`)
)

// Dir is where plugins are installed, one folder each.
func Dir() (string, error) {
	dir, err := store.ConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "plugins"), nil
}

// List is every plugin installed, by name; one that cannot be read is listed
// with its Error.
func List() []Manifest {
	dir, err := Dir()
	if err != nil {
		return nil
	}
	entries, _ := os.ReadDir(dir)
	var list []Manifest
	for _, e := range entries {
		if !validID.MatchString(e.Name()) {
			continue
		}
		if fi, err := os.Stat(filepath.Join(dir, e.Name())); err != nil || !fi.IsDir() {
			continue
		}
		list = append(list, load(dir, e.Name()))
	}
	sort.Slice(list, func(i, j int) bool { return strings.ToLower(list[i].Name) < strings.ToLower(list[j].Name) })
	return list
}

// Get is the plugin installed as id.
func Get(id string) (Manifest, error) {
	dir, err := Dir()
	if err != nil {
		return Manifest{}, err
	}
	if !validID.MatchString(id) {
		return Manifest{}, fmt.Errorf("no plugin %q", id)
	}
	if fi, err := os.Stat(filepath.Join(dir, id)); err != nil || !fi.IsDir() {
		return Manifest{}, fmt.Errorf("no plugin %q", id)
	}
	m := load(dir, id)
	if m.Error != "" {
		return m, errors.New(m.Error)
	}
	return m, nil
}

func load(dir, id string) Manifest {
	m := Manifest{ID: id, Name: id}
	b, err := os.ReadFile(filepath.Join(dir, id, "plugin.json"))
	if err != nil {
		m.Error = "it has no plugin.json"
		return m
	}
	if err := json.Unmarshal(b, &m); err != nil {
		m = Manifest{ID: id, Name: id, Error: "plugin.json: " + err.Error()}
		return m
	}
	m.ID = id
	m.Files, _ = FilesDir(id)
	m.Dir = filepath.Join(dir, id)
	if err := m.check(filepath.Join(dir, id)); err != nil {
		m.Error = err.Error()
	}
	return m
}

func (m *Manifest) check(root string) error {
	m.Name = strings.TrimSpace(m.Name)
	if m.Name == "" {
		m.Name = m.ID
	}
	if m.Entry == "" {
		m.Entry = "index.html"
	}
	if len(m.Places) == 0 {
		m.Places = Places
	}
	for _, p := range m.Places {
		if !slices.Contains(Places, p) {
			return fmt.Errorf("places: %q is not hub or folder", p)
		}
	}
	for _, f := range []string{m.Entry, m.Icon} {
		if f == "" {
			continue
		}
		if _, err := File(root, f); err != nil {
			return err
		}
	}
	for _, p := range m.Permissions {
		if _, ok := Permissions[p]; !ok {
			return fmt.Errorf("permissions: %q is not one of sessions, tickets or review", p)
		}
	}
	ids := map[string]bool{}
	for i, a := range m.Actions {
		switch {
		case !validID.MatchString(a.ID):
			return fmt.Errorf("actions[%d]: id %q is not lowercase letters, digits and dashes", i, a.ID)
		case ids[a.ID]:
			return fmt.Errorf("actions: %q twice", a.ID)
		case (strings.TrimSpace(a.Prompt) == "") == (strings.TrimSpace(a.Command) == ""):
			return fmt.Errorf("actions: %q has a prompt or a command, one of them", a.ID)
		case a.Every < 0:
			return fmt.Errorf("actions: %q runs every %d minutes", a.ID, a.Every)
		}
		ids[a.ID] = true
		if m.Actions[i].Name == "" {
			m.Actions[i].Name = a.ID
		}
		if strings.Contains(a.Prompt, "{{input}}") {
			m.Actions[i].Input = true
		}
	}
	for i, s := range m.Scripts {
		if strings.TrimSpace(s.Run) == "" {
			return fmt.Errorf("scripts[%d] has no run", i)
		}
	}
	keys := map[string]bool{}
	for _, s := range m.Settings {
		switch {
		case s.Key == "" || keys[s.Key]:
			return fmt.Errorf("settings: a key missing or used twice (%q)", s.Key)
		case !slices.Contains(settingType, s.Type):
			return fmt.Errorf("settings: %q has type %q, not one of text, textarea, toggle, select, folder or number", s.Key, s.Type)
		}
		keys[s.Key] = true
	}
	return nil
}

// File is the path of name inside a plugin's folder at root, refusing one
// that would lead out of it.
func File(root, name string) (string, error) {
	clean := filepath.Clean(filepath.FromSlash(name))
	if name == "" || filepath.IsAbs(clean) || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("%q is not a file in the plugin's folder", name)
	}
	path := filepath.Join(root, clean)
	// A link may point anywhere; what it points at has to be inside too.
	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", fmt.Errorf("%s: %w", name, err)
	}
	rootReal, err := filepath.EvalSymlinks(root)
	if err != nil {
		return "", err
	}
	if rel, err := filepath.Rel(rootReal, real); err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("%q leads out of the plugin's folder", name)
	}
	return real, nil
}

// State is what the user chose for a plugin, kept under the "plugins" setting.
type State struct {
	On       bool                   `json:"on"`
	Granted  []string               `json:"granted,omitempty"`
	Settings map[string]any         `json:"settings,omitempty"`
	Actions  map[string]ActionState `json:"actions,omitempty"`
	// Where its actions run, unless one says otherwise: a folder's path, or
	// Home for its own; and in what permission mode.
	Folder string `json:"folder,omitempty"`
	Mode   string `json:"mode,omitempty"`
	// Places, when set, are where it shows in place of its manifest's.
	Places []string `json:"places,omitempty"`
}

// ActionState is the user's say on one action: its own folder or mode over
// the plugin's, and how often it runs on its own.
type ActionState struct {
	Folder string `json:"folder,omitempty"`
	Every  *int   `json:"every,omitempty"` // nil keeps the manifest's
	Mode   string `json:"mode,omitempty"`
}

// Home is the folder a plugin's actions run in when they need no repository:
// one of its own that dv keeps, which the hub serves at /~<id>/ though it is
// not on the folder list.
const Home = "*"

// HomeDir is plugin id's own folder.
func HomeDir(id string) (string, error) {
	dir, err := store.DataDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "plugins", id, "home"), nil
}

// HomeSlug is where the hub serves plugin id's own folder; it can be no
// folder's slug, those having no ~.
func HomeSlug(id string) string { return "~" + id }

// HomeOf is the plugin whose own folder slug is, "" for none.
func HomeOf(slug string) string {
	id, ok := strings.CutPrefix(slug, "~")
	if !ok || !validID.MatchString(id) {
		return ""
	}
	return id
}

// Where is the folder action a of plugin id runs in, as the user set it: a
// path, "" for none picked.
func (st State) Where(id string, a Action) string {
	f := st.Actions[a.ID].Folder
	if f == "" {
		f = st.Folder
	}
	if f == Home {
		f, _ = HomeDir(id)
	}
	return f
}

// Env is what a plugin's command runs with: which plugin, its folder, and
// where its files for the page go.
func (m Manifest) Env() []string {
	return []string{"DV_PLUGIN=" + m.ID, "DV_PLUGIN_DIR=" + m.Dir, "DV_PLUGIN_FILES=" + m.Files}
}

// States reads the "plugins" setting.
func States(raw json.RawMessage) map[string]State {
	states := map[string]State{}
	json.Unmarshal(raw, &states)
	return states
}
