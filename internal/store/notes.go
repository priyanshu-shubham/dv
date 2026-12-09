package store

import (
	"os"
	"path/filepath"
)

// RemoveNotes deletes the notes file dv kept before the board's Inbox took
// their place.
func RemoveNotes(root, commonDir string) {
	os.Remove(filepath.Join(root, dirName, "notes.json"))
	if commonDir != "" {
		os.Remove(filepath.Join(commonDir, "dv", "notes.json"))
	}
}
