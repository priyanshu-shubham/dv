package server

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"dv/internal/notify"
	"dv/internal/plugin"
	"dv/internal/store"
)

func TestPluginsScheduled(t *testing.T) {
	cfg := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", cfg)
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	dir := filepath.Join(cfg, "dv", "plugins", "inbox")
	os.MkdirAll(dir, 0o755)
	os.WriteFile(filepath.Join(dir, "index.html"), []byte("x"), 0o644)
	os.WriteFile(filepath.Join(dir, "plugin.json"), []byte(`{"name": "Inbox",
		"settings": [{"key": "team", "default": "core"}],
		"actions": [
			{"id": "fetch", "name": "Fetch", "every": 15, "mode": "auto", "prompt": "Fetch for {{settings.team}} into {{settings.who}}."},
			{"id": "send", "prompt": "Send {{input}}"}
		]}`), 0o644)
	user, err := store.OpenUserPrefs()
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()

	set := func(v string) { user.Set("plugins", json.RawMessage(v), nil) }
	keys := func() string {
		var out []string
		for _, s := range pluginsScheduled(root, user) {
			out = append(out, s.key)
		}
		return strings.Join(out, " ")
	}

	set(`{"inbox": {"on": true}}`)
	if got := keys(); got != "" {
		t.Errorf("with no folder picked: %q, want none", got)
	}
	set(`{"inbox": {"on": false, "actions": {"fetch": {"folder": "` + root + `"}}}}`)
	if got := keys(); got != "" {
		t.Errorf("turned off: %q, want none", got)
	}
	set(`{"inbox": {"on": true, "actions": {"fetch": {"folder": "` + root + `"}, "send": {"folder": "` + root + `"}}}}`)
	if got := keys(); got != "plugin:inbox:fetch" {
		t.Errorf("fetch with a folder, send with no interval: %q", got)
	}
	set(`{"inbox": {"on": true, "actions": {"fetch": {"folder": "` + root + `", "every": 0}}}}`)
	if got := keys(); got != "" {
		t.Errorf("set to when asked: %q, want none", got)
	}

	// One folder for the plugin is every action's; send, run on an item, never runs on its own.
	set(`{"inbox": {"on": true, "folder": "` + root + `", "actions": {"send": {"every": 5}}}}`)
	if got := keys(); got != "plugin:inbox:fetch" {
		t.Errorf("the plugin's folder: %q", got)
	}
	home, _ := plugin.HomeDir("inbox")
	set(`{"inbox": {"on": true, "folder": "*"}}`)
	if got := keys(); got != "" {
		t.Errorf("run in its own folder, yet scheduled in another: %q", got)
	}
	if s := pluginsScheduled(home, user); len(s) != 1 || s[0].key != "plugin:inbox:fetch" {
		t.Errorf("in its own folder: %+v", s)
	}

	set(`{"inbox": {"on": true, "settings": {"who": "me"}, "actions": {"fetch": {"folder": "` + root + `"}}}}`)
	s := pluginsScheduled(root, user)[0].a
	if !strings.Contains(s.Prompt, "Fetch for core into me.") || !strings.Contains(s.Prompt, "/api/plugins/inbox/data/") {
		t.Errorf("prompt: %q", s.Prompt)
	}
	if s.Mode != "" {
		t.Errorf("the manifest's mode %q was taken; only the user picks one past plan", s.Mode)
	}
}

// A plugin action's session reaches its own dv with dv api from any
// directory, and other sessions are left as they were.
func TestPluginSessionEnv(t *testing.T) {
	cfg := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", cfg)
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	dir := filepath.Join(cfg, "dv", "plugins", "inbox")
	os.MkdirAll(dir, 0o755)
	os.WriteFile(filepath.Join(dir, "index.html"), []byte("x"), 0o644)
	os.WriteFile(filepath.Join(dir, "plugin.json"), []byte(`{"name": "Inbox"}`), 0o644)
	user, _ := store.OpenUserPrefs()
	center := notify.New(func() time.Duration { return time.Hour })
	defer center.Close()
	s, err := Open(t.TempDir(), user, center.Folder("", "folder"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.pluginSessions = map[string]string{"p": "plugin:inbox:fetch"}
	env := strings.Join(s.sessionEnv("p"), "\n")
	for _, want := range []string{"DV_ROOT=" + s.repo.Root, "DV_PLUGIN=inbox", "DV_PLUGIN_DIR=" + dir, "PATH="} {
		if !strings.Contains(env, want) {
			t.Errorf("a plugin's session has no %s in:\n%s", want, env)
		}
	}
	if env := s.sessionEnv("other"); env != nil {
		t.Errorf("another session got %v", env)
	}
}

func TestPluginPromptInput(t *testing.T) {
	m := plugin.Manifest{ID: "p", Name: "P", Actions: []plugin.Action{{ID: "a", Prompt: "Do it."}, {ID: "b", Prompt: "Send {{input}} now"}}}
	got := pluginPrompt(m, m.Actions[0], plugin.State{On: true}, json.RawMessage(`{"k":1}`))
	if !strings.HasSuffix(got, "Do it.\n\nInput:\n```json\n{\n  \"k\": 1\n}\n```") {
		t.Errorf("input appended: %q", got)
	}
	got = pluginPrompt(m, m.Actions[1], plugin.State{On: true}, json.RawMessage(`"x"`))
	if !strings.HasSuffix(got, `Send "x" now`) {
		t.Errorf("input in place: %q", got)
	}
}
