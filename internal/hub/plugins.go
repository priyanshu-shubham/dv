package hub

import (
	"os"
	"time"

	"dv/internal/plugin"
	"dv/internal/server"
	"dv/internal/store"
)

// pluginHome is the folder of a plugin's own at slug, for actions that need
// no repository. It is served as any folder is but left off the list.
func pluginHome(slug string) (store.Folder, bool) {
	id := plugin.HomeOf(slug)
	if id == "" {
		return store.Folder{}, false
	}
	m, err := plugin.Get(id)
	if err != nil {
		return store.Folder{}, false
	}
	dir, err := plugin.HomeDir(id)
	if err != nil || os.MkdirAll(dir, 0o755) != nil {
		return store.Folder{}, false
	}
	return store.Folder{Slug: slug, Path: dir, Name: m.Name}, true
}

// openDuePluginHomes opens the own folder of each plugin turned on whose
// action there is due, for it to run, as a listed folder is opened.
func (h *Hub) openDuePluginHomes() {
	states := plugin.States(h.user.All()["plugins"])
	for _, m := range plugin.List() {
		st := states[m.ID]
		slug := plugin.HomeSlug(m.ID)
		dir, err := plugin.HomeDir(m.ID)
		if !st.On || m.Error != "" || err != nil || h.opened(slug) != nil {
			continue
		}
		home := false
		for _, a := range m.Actions {
			home = home || st.Where(m.ID, a) == dir
		}
		// Made before the first look, which is what starts an action's clock.
		if home && os.MkdirAll(dir, 0o755) == nil && server.ScheduleDue(dir, h.user, time.Now()) {
			h.review(slug)
		}
	}
}
