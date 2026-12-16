package server

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	"dv/internal/store"
)

// A kept action with Every runs on its own, that many minutes after its last
// run began: one kept for the repository in its folder, one kept for every
// repository once, in the Folder it names. A run missed while no dv had the
// folder open happens once when one does.

const scheduleTick = 30 * time.Second

type scheduled struct {
	key string // "repo:" or "user:", and the action's id
	a   keptAction
}

// runsMu keeps a hub's look for due actions and its folders' runs from
// writing a folder's runs at once.
var runsMu sync.Mutex

// runsOnItsOwn is whether a can run with no one there: not into the session
// open in the page, nor in a terminal.
func runsOnItsOwn(a keptAction) bool {
	if a.Every <= 0 || a.ID == "" {
		return false
	}
	if a.Kind == "command" {
		return true
	}
	return a.Where != "current" && (a.Agent == "" || a.Agent == "codex" && a.Exec)
}

// ScheduleDue is whether one of the scheduled actions of the folder at root
// is due, for a hub to open the folder to run it.
func ScheduleDue(root string, user *store.Prefs, now time.Time) bool {
	repo, err := store.OpenRepoPrefs(root)
	if err != nil {
		return false
	}
	return len(dueIn(root, user, repo, now)) > 0
}

// dueIn is root's scheduled actions due at now. One seen the first time
// starts its clock rather than running.
func dueIn(root string, user, repo *store.Prefs, now time.Time) []scheduled {
	var list []scheduled
	add := func(scope string, raw json.RawMessage, here func(keptAction) bool) {
		var kept []keptAction
		json.Unmarshal(raw, &kept)
		for _, a := range kept {
			if runsOnItsOwn(a) && here(a) {
				list = append(list, scheduled{scope + ":" + a.ID, a})
			}
		}
	}
	if repo != nil {
		add("repo", repo.All()["actions"], func(keptAction) bool { return true })
	}
	if user != nil {
		add("user", user.All()["actions"], func(a keptAction) bool { return a.Folder != "" && filepath.Clean(a.Folder) == filepath.Clean(root) })
		list = append(list, pluginsScheduled(root, user)...)
	}
	runsMu.Lock()
	defer runsMu.Unlock()
	runs := store.ReadRuns(root)
	changed := false
	kept := map[string]bool{}
	var due []scheduled
	for _, s := range list {
		kept[s.key] = true
		last, ok := runs[s.key]
		if !ok {
			runs[s.key] = store.Run{At: now}
			changed = true
		} else if now.Sub(last.At) >= time.Duration(s.a.Every)*time.Minute {
			due = append(due, s)
		}
	}
	for key := range runs {
		if !kept[key] {
			delete(runs, key)
			changed = true
		}
	}
	if changed {
		store.WriteRuns(root, runs)
	}
	return due
}

// RunSchedules runs the folder's scheduled actions as they come due, until it
// closes. Only a dv that is where Claude Code's prompts go calls it, so a
// trial of a new build runs none.
func (s *Server) RunSchedules() {
	s.scheduling.Do(func() {
		go func() {
			tick := time.NewTicker(scheduleTick)
			defer tick.Stop()
			for {
				for _, d := range dueIn(s.repo.Root, s.user, s.prefs, time.Now()) {
					s.runScheduled(d)
				}
				select {
				case <-tick.C:
				case <-s.stopSchedule:
					return
				}
			}
		}()
	})
}

// runScheduled starts d, unless its last run is still going: a command still
// running, or a session still at work on the prompt.
func (s *Server) runScheduled(d scheduled) {
	a := d.a
	run := actionRun{ID: a.ID, Name: a.Name, Kind: a.Kind, Command: a.Command, Prompt: a.Prompt, Agent: a.Agent, Exec: a.Exec,
		Model: a.Model, Effort: a.Effort, Mode: a.Mode, Temporary: a.Temporary, Close: a.Close}
	runsMu.Lock()
	last := store.ReadRuns(s.repo.Root)[d.key]
	runsMu.Unlock()
	if s.stillRunning(a.ID, last.Session) {
		return
	}
	var session string
	var err error
	switch {
	case a.Kind == "command":
		err = s.runCommand(run)
	case a.Agent == "codex":
		run.Command = "codex exec: " + firstLine(a.Prompt)
		err = s.runCommand(run, codexArgs(run)...)
	default:
		if session, err = s.startFor(run); err == nil {
			err = s.sendAction(session, run)
		}
	}
	// Marked though it failed, so a broken one fails once an interval, not every tick.
	if err != nil {
		fmt.Fprintf(os.Stderr, "dv: the scheduled action %s didn't start: %v\n", a.Name, err)
	}
	runsMu.Lock()
	runs := store.ReadRuns(s.repo.Root)
	runs[d.key] = store.Run{At: time.Now(), Session: session}
	store.WriteRuns(s.repo.Root, runs)
	runsMu.Unlock()
}

func (s *Server) stillRunning(action, session string) bool {
	s.actionsMu.Lock()
	running := s.commands[action] != nil
	s.actionsMu.Unlock()
	if running || session == "" {
		return running
	}
	for _, x := range s.agent.Activity() {
		if x.ID == session {
			return x.Busy
		}
	}
	return false
}
