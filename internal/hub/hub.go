// Package hub serves many folders from one dv, each at /<slug>/ on one port,
// so a single address (or tunnel) reaches all of them. A folder's review is
// opened the first time it is asked for and runs as a lone dv would.
package hub

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"dv/internal/gateway"
	"dv/internal/gitx"
	"dv/internal/notify"
	"dv/internal/plugin"
	"dv/internal/server"
	"dv/internal/store"
)

type Hub struct {
	url     string // where this hub listens, which reviews announce themselves under
	user    *store.Prefs
	folders *store.Folders
	notices *notify.Center

	idleAfter time.Duration
	stop      chan struct{}

	mu         sync.Mutex
	scheduling bool                 // the folders run their scheduled actions
	open       map[string]*review   // by slug
	jobs       map[string]*job      // by id
	usedAt     map[string]time.Time // when each folder's use was last written down
}

type review struct {
	srv        *server.Server
	handler    http.Handler
	unannounce func()
	// Guarded by the hub's mu: requests under way, and when the last began or ended.
	requests int
	asked    time.Time
}

func New(url string, user *store.Prefs, folders *store.Folders, notices *notify.Center) *Hub {
	h := &Hub{
		url: url, user: user, folders: folders, notices: notices, idleAfter: idleAfter, stop: make(chan struct{}),
		open: map[string]*review{}, jobs: map[string]*job{}, usedAt: map[string]time.Time{},
	}
	notices.SetHub(h)
	gateway.SetAsker(h.askHeld)
	go h.sweepIdle()
	return h
}

// askHeld puts a request the gateway holds to the open folder its session is
// one of, as that folder's prompts are put.
func (h *Hub) askHeld(ctx context.Context, held gateway.Held, answer func(names []string, quiet bool, label string)) bool {
	h.mu.Lock()
	open := slices.Collect(maps.Values(h.open))
	h.mu.Unlock()
	for _, rv := range open {
		if rv.srv.AskHeld(ctx, held, answer) {
			return true
		}
	}
	return false
}

// Close stops every review and job, and the Claude Code sessions dv runs.
func (h *Hub) Close() {
	close(h.stop)
	h.mu.Lock()
	defer h.mu.Unlock()
	for slug, rv := range h.open {
		rv.close()
		delete(h.open, slug)
	}
	for _, j := range h.jobs {
		j.cancel()
	}
}

func (rv *review) close() {
	rv.srv.Close()
	if rv.unannounce != nil {
		rv.unannounce()
	}
}

func (h *Hub) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.Handle("GET /static/", server.Static())
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		server.WritePage(w, server.Boot{Page: "hub", Prefs: map[string]map[string]json.RawMessage{"user": h.user.All()}, PrefsVersion: h.user.Version()})
	})
	getPrefs, setPrefs := server.UserPrefs(h.user)
	mux.HandleFunc("GET /api/prefs", server.Guarded(getPrefs))
	mux.HandleFunc("PATCH /api/prefs", server.Guarded(setPrefs))
	mux.HandleFunc("GET /api/restart", server.Guarded(server.HandleRestart))
	mux.HandleFunc("POST /api/restart", server.Guarded(server.HandleRestart))
	mux.HandleFunc("GET /api/logs", server.Guarded(server.HandleLogs))
	mux.HandleFunc("GET /api/update", server.Guarded(server.HandleUpdateCheck))
	mux.HandleFunc("POST /api/update", server.Guarded(server.HandleUpdateInstall))
	mux.HandleFunc("GET /api/hub/folders", server.Guarded(h.handleFolders))
	mux.HandleFunc("GET /api/hub/prs", server.Guarded(h.handlePRs))
	mux.HandleFunc("POST /api/hub/folders", server.Guarded(h.handleAdd))
	mux.HandleFunc("PATCH /api/hub/folders/{slug}", server.Guarded(h.handleUpdate))
	mux.HandleFunc("DELETE /api/hub/folders/{slug}", server.Guarded(h.handleRemove))
	mux.HandleFunc("POST /api/hub/folders/{slug}/close", server.Guarded(h.handleClose))
	mux.HandleFunc("POST /api/hub/folders/{slug}/pull", server.Guarded(h.handlePull))
	mux.HandleFunc("GET /api/hub/folders/{slug}/branches", server.Guarded(h.handleBranches))
	mux.HandleFunc("POST /api/hub/folders/{slug}/worktrees", server.Guarded(h.handleWorktree))
	mux.HandleFunc("POST /api/hub/folders/{slug}/setup", server.Guarded(h.handleSetup))
	mux.HandleFunc("POST /api/hub/folders/{slug}/delete", server.Guarded(h.handleDeleteWorktree))
	mux.HandleFunc("GET /api/hub/folders/{slug}/finish", server.Guarded(h.handleFinish))
	mux.HandleFunc("POST /api/hub/folders/{slug}/merge", server.Guarded(h.handleMerge))
	mux.HandleFunc("POST /api/hub/folders/{slug}/discard", server.Guarded(h.handleCloseTask))
	mux.HandleFunc("POST /api/hub/folders/{slug}/review", server.Guarded(h.handleReviewSpace))
	mux.HandleFunc("POST /api/hub/tasks", server.Guarded(h.handleNewTask))
	// The hub's page is folder "" to the notices, as a lone dv's is.
	own := h.notices.Folder("", "dv")
	plugin.Mount(mux, server.Guarded, func(m plugin.Manifest, title, body string) { own.Raise(server.PluginNotice(m, title, body)) })
	mux.HandleFunc("GET /api/hub/activity", server.Guarded(h.handleActivity))
	mux.HandleFunc("GET /api/hub/dirs", server.Guarded(h.handleDirs))
	mux.HandleFunc("POST /api/hub/dirs", server.Guarded(h.handleMakeDir))
	mux.HandleFunc("POST /api/hub/clones", server.Guarded(h.handleClone))
	mux.HandleFunc("DELETE /api/hub/jobs/{id}", server.Guarded(h.handleDismissJob))
	mux.HandleFunc("GET /{slug}", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/"+r.PathValue("slug")+"/", http.StatusFound)
	})
	mux.HandleFunc("/{slug}/{rest...}", h.serveReview)
	return mux
}

// serveReview hands a request to its folder's review, opening it if need be.
func (h *Hub) serveReview(w http.ResponseWriter, r *http.Request) {
	slug := r.PathValue("slug")
	api := strings.HasPrefix(r.PathValue("rest"), "api/")
	// A hook finding the record of a hub that stopped must not open the review
	// again: the prompt is the terminal's while nobody has it open.
	var rv *review
	var err error
	if api && r.PathValue("rest") == "api/claude/hook" {
		rv = h.opened(slug)
		if rv == nil {
			err = errors.New("not open")
		}
	} else {
		rv, err = h.review(slug)
	}
	if err != nil {
		if api {
			writeErr(w, http.StatusNotFound, err)
		} else {
			http.Redirect(w, r, "/?"+url.Values{"from": {slug}, "why": {err.Error()}}.Encode(), http.StatusFound)
		}
		return
	}
	defer h.asking(slug, rv)()
	http.StripPrefix("/"+slug, rv.handler).ServeHTTP(w, r)
}

func (h *Hub) opened(slug string) *review {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.open[slug]
}

// review is the folder's review, opened now if it is not yet. A folder another
// dv has open stays that dv's: two would each think the prompts theirs.
func (h *Hub) review(slug string) (*review, error) {
	if rv := h.opened(slug); rv != nil {
		return rv, nil
	}
	f, ok := h.folders.Get(slug)
	if !ok {
		f, ok = pluginHome(slug)
	}
	if !ok {
		return nil, fmt.Errorf("no folder at /%s/ in this hub", slug)
	}
	if j := h.busy(f.Path); j != nil && (j.Kind == "remove" || j.Kind == "discard") {
		return nil, fmt.Errorf("%s is being deleted", server.HomeRelative(f.Path))
	}
	// Asked before locking: an answer can take a while not to come.
	if addr := h.elsewhere(f.Path); addr != "" {
		return nil, fmt.Errorf("%s is open in another dv, at %s", server.HomeRelative(f.Path), addr)
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if rv := h.open[slug]; rv != nil {
		return rv, nil
	}
	srv, err := server.Open(f.Path, h.user, h.notices.Folder(slug, displayName(f)))
	if err != nil {
		return nil, err
	}
	if f.Task {
		srv.MarkTask()
	}
	if h.scheduling {
		srv.RunSchedules()
	}
	base := "/" + slug
	rv := &review{srv: srv, handler: srv.Handler(base), asked: time.Now()}
	if rv.unannounce, err = store.Announce(srv.Repo().Root, h.url+base); err != nil {
		fmt.Fprintln(os.Stderr, "dv: warning: Claude Code's prompts cannot find", f.Path+":", err)
	}
	h.open[slug] = rv
	return rv, nil
}

// elsewhere is the address of another dv that has root open, "" for none. A
// record under this hub's own address is this hub's, or one left by a hub here
// that stopped.
func (h *Hub) elsewhere(root string) string {
	s, ok := store.Announced(root)
	if !ok || strings.HasPrefix(s.URL, h.url+"/") {
		return ""
	}
	if !server.Answers(s.URL, root) {
		return ""
	}
	return s.URL
}

type folderView struct {
	store.Folder
	Name      string         `json:"name"` // what to call it, its own name or the one given
	Place     string         `json:"place"`
	Branch    string         `json:"branch,omitempty"`
	Missing   bool           `json:"missing,omitempty"`
	Open      *server.Status `json:"open,omitempty"`      // served here
	Elsewhere string         `json:"elsewhere,omitempty"` // another dv's address
	// With ?details=1, what takes git to read, which the page asks for as it
	// loads and every so often after rather than each time it polls.
	Git     bool         `json:"git,omitempty"`
	Remote  *gitx.Remote `json:"remote,omitempty"`
	Status  *gitx.Status `json:"status,omitempty"`
	Default string       `json:"default,omitempty"` // the trunk, when this clone has it
}

func (h *Hub) handleFolders(w http.ResponseWriter, r *http.Request) {
	details := r.URL.Query().Get("details") != ""
	list := h.folders.List()
	views := make([]folderView, len(list))
	var wg sync.WaitGroup
	for i, f := range list {
		v := &views[i]
		v.Folder, v.Name, v.Place = f, displayName(f), server.HomeRelative(f.Path)
		if fi, err := os.Stat(f.Path); err != nil || !fi.IsDir() {
			v.Missing = true
			continue
		}
		v.Branch = gitx.BranchAt(f.Path)
		rv := h.opened(f.Slug)
		if rv != nil {
			st := rv.srv.Status()
			v.Open = &st
			// Kept, for the card to go on saying it once the folder is let go.
			if f.Task && f.Name == "" {
				if t := rv.srv.FirstTitle(); t != "" && t != f.Titled {
					if nf, err := h.folders.Update(f.Slug, func(d *store.Folder) { d.Titled = t }); err == nil {
						v.Folder, v.Name = nf, displayName(nf)
					}
				}
			}
		}
		if rv != nil && !details {
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			if rv == nil {
				v.Elsewhere = h.elsewhere(f.Path)
			}
			if !details {
				return
			}
			if repo, err := gitx.Open(f.Path); err == nil && repo.IsGit() {
				v.Git, v.Remote = true, repo.Origin()
				v.Status, _ = repo.Status()
				if b := repo.DefaultBranch(); b != "" && repo.HasBranch(b) {
					v.Default = b
				}
				// A remote with no web page is a path on this machine, written as the folders are.
				if v.Remote != nil && v.Remote.Web == "" {
					v.Remote.Label = server.HomeRelative(v.Remote.Label)
				}
			}
		}()
	}
	wg.Wait()
	into := h.folders.CloneInto()
	if into != "" {
		into = server.HomeRelative(into)
	}
	writeJSON(w, http.StatusOK, map[string]any{"folders": views, "jobs": h.jobViews(), "cloneInto": into, "prefs": h.user.Version()})
}

// handleAdd puts a folder on the list: { path }. A folder inside a repository
// adds the repository, which is what dv would open there.
func (h *Hub) handleAdd(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Path string `json:"path"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	path, err := expand(body.Path)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	repo, err := gitx.Open(path)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	f, err := h.folders.Add(store.Folder{Path: repo.Root, WorktreeOf: repo.MainRoot()})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, f)
}

// handleRemove takes a folder off the list, closing its review first.
func (h *Hub) handleRemove(w http.ResponseWriter, r *http.Request) {
	slug := r.PathValue("slug")
	h.closeReview(slug)
	if err := h.folders.Remove(slug); err != nil {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// handleClose is the page's Stop sessions: it lets the folder go, and with it
// the sessions dv runs there. The next thing to ask for it opens it again.
func (h *Hub) handleClose(w http.ResponseWriter, r *http.Request) {
	h.closeReview(r.PathValue("slug"))
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (h *Hub) closeReview(slug string) {
	h.mu.Lock()
	rv := h.open[slug]
	delete(h.open, slug)
	h.mu.Unlock()
	if rv != nil {
		rv.close()
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

// handlePull fast-forwards the folder's branch, or with { main } the
// repository's trunk, to what it tracks: { branch, pulled }, pulled the
// commits it moved by. Anything short of a fast-forward is an error.
func (h *Hub) handlePull(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Main bool `json:"main"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	f, ok := h.folders.Get(r.PathValue("slug"))
	if !ok {
		writeErr(w, http.StatusNotFound, fmt.Errorf("no folder at /%s/ in this hub", r.PathValue("slug")))
		return
	}
	repo, err := gitx.Open(f.Path)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	branch, n, err := repo.Pull(body.Main)
	if err != nil {
		writeErr(w, http.StatusConflict, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"branch": branch, "pulled": n})
}

// handlePRs is each folder's pull request, by slug, for folders with one. It
// is asked apart from the details, as GitHub can take a second to answer.
func (h *Hub) handlePRs(w http.ResponseWriter, r *http.Request) {
	prs := map[string]*gitx.PR{}
	var mu sync.Mutex
	var wg sync.WaitGroup
	slots := make(chan struct{}, 4)
	for _, f := range h.folders.List() {
		wg.Add(1)
		go func() {
			defer wg.Done()
			slots <- struct{}{}
			defer func() { <-slots }()
			if repo, err := gitx.Open(f.Path); err == nil && repo.IsGit() {
				if pr := repo.PullRequest(); pr != nil {
					mu.Lock()
					prs[f.Slug] = pr
					mu.Unlock()
				}
			}
		}()
	}
	wg.Wait()
	writeJSON(w, http.StatusOK, map[string]any{"prs": prs})
}

func writeErr(w http.ResponseWriter, status int, err error) {
	writeJSON(w, status, map[string]string{"error": err.Error()})
}
