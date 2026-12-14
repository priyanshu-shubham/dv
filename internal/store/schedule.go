package store

import (
	"path/filepath"
	"time"
)

const runsName = "schedule.json"

// Run is when a scheduled action last started in a folder, and the session a
// prompt's run started, so the next waits while that one works.
type Run struct {
	At      time.Time `json:"at"`
	Session string    `json:"session,omitempty"`
}

// ReadRuns is root's scheduled actions' last runs, by key.
func ReadRuns(root string) map[string]Run {
	runs := map[string]Run{}
	f := jsonFile{path: filepath.Join(root, dirName, runsName)}
	f.load(&runs)
	return runs
}

func WriteRuns(root string, runs map[string]Run) error {
	f := jsonFile{path: filepath.Join(root, dirName, runsName)}
	if len(runs) == 0 {
		return f.remove()
	}
	return f.save(runs)
}
