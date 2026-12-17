package server

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"dv/internal/gitx"
	"dv/internal/store"
	"dv/internal/symindex"
	"dv/internal/term"
)

// resolveQuery is the scope a request names; with own=1, a stretch of a
// branch's commits read as its own changes, leaving out what it merged in.
func resolveQuery(repo *gitx.Repo, q url.Values) (*gitx.Scope, error) {
	sc, err := repo.ResolveScope(q.Get("scope"), q.Get("rev"))
	if err == nil && q.Get("own") == "1" {
		repo.OwnChanges(sc)
	}
	return sc, err
}

// diffIn is the scope the client is viewing, in the checkout or with
// in=<ticket> in that ticket's worktree, whose uncommitted work the checkout
// can't see. Callers get it or an HTTP error already written.
func (s *Server) diffIn(w http.ResponseWriter, r *http.Request) (*gitx.Repo, *gitx.Scope, bool) {
	tree, err := s.treeIn(r)
	if err != nil {
		writeErr(w, http.StatusNotFound, err)
		return nil, nil, false
	}
	sc, err := resolveQuery(tree.repo, r.URL.Query())
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return nil, nil, false
	}
	return tree.repo, sc, true
}

// handlePing is how another dv, or a hub, tells a live one from a record left
// by one that stopped.
func (s *Server) handlePing(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"root": s.repo.Root})
}

func (s *Server) handleMeta(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"repo":          s.repo.Name(),
		"git":           s.repo.IsGit(),
		"root":          s.repo.Root,
		"place":         HomeRelative(s.repo.Root),
		"repoRoot":      cmp.Or(s.repo.MainRoot(), s.repo.Root), // the main checkout, which every worktree shares
		"head":          s.repo.Head(),
		"defaultBranch": s.repo.DefaultBranch(),
		"remote":        s.repo.Origin() != nil,
		"branches":      s.repo.Branches(),
		"recentCommits": s.repo.RecentCommits(20),
		"commentsPath":  s.store.Path(),
		"symbolStatus":  s.index.Status(),
		"task":          s.task,
		"terminal":      term.Available() == nil,
	})
}

// HomeRelative writes a path under the home directory as ~/..., as a shell
// prompt would.
func HomeRelative(path string) string {
	home, err := os.UserHomeDir()
	if err != nil {
		return path
	}
	rel, err := filepath.Rel(home, path)
	if err != nil || !filepath.IsLocal(rel) {
		return path
	}
	if rel == "." {
		return "~"
	}
	return "~/" + filepath.ToSlash(rel)
}

func (s *Server) handleDiffList(w http.ResponseWriter, r *http.Request) {
	// Taken before listing, so an edit that lands mid-request reads as newer on
	// the client's next poll rather than being folded into this one unnoticed.
	repo, sc, ok := s.diffIn(w, r)
	if !ok {
		return
	}
	version, uncommitted, _ := repo.Snapshot()
	files, err := repo.Files(sc)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	if files == nil {
		files = []gitx.FileEntry{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"scope":   sc,
		"files":   files,
		"head":    repo.Head(),
		"version": version,
		// Whatever scope is listed, so the page can say there is work to commit.
		"uncommitted": uncommitted,
	})
}

// handleDiffCommits lists the commits a comparison covers, for reading a
// stretch of them: newest first, from its base, and whether it runs on to the
// working tree with work there not yet committed.
func (s *Server) handleDiffCommits(w http.ResponseWriter, r *http.Request) {
	repo, sc, ok := s.diffIn(w, r)
	if !ok {
		return
	}
	base, commits, worktree := repo.Commits(sc, 200)
	_, uncommitted, _ := repo.Snapshot()
	if commits == nil {
		commits = []gitx.Commit{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"base": base, "commits": commits, "worktree": worktree, "uncommitted": worktree && uncommitted > 0})
}

func (s *Server) handleVersion(w http.ResponseWriter, r *http.Request) {
	v, err := s.repo.Version()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	// The review's files are fingerprinted apart from the repository: they
	// change on their own, and a page follows them without reloading the diff.
	writeJSON(w, http.StatusOK, map[string]string{
		"version":  v,
		"comments": s.store.Version(),
		"viewed":   s.viewed.Version(),
		"board":    s.board.Version(),
		"prefs":    s.prefsVersion(),
	})
}

func (s *Server) handleDiffFile(w http.ResponseWriter, r *http.Request) {
	repo, sc, ok := s.diffIn(w, r)
	if !ok {
		return
	}
	path := r.URL.Query().Get("path")
	if path == "" {
		writeErr(w, http.StatusBadRequest, fmt.Errorf("path is required"))
		return
	}
	// Re-listing is what keeps status and rename detection honest; the list is
	// already in git's cache by the time a file is opened.
	files, err := repo.Files(sc)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	for _, e := range files {
		if e.Path != path {
			continue
		}
		fd, err := repo.Diff(sc, e)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		writeJSON(w, http.StatusOK, fd)
		return
	}
	writeErr(w, http.StatusNotFound, fmt.Errorf("%s is not part of this diff", path))
}

// handleDiffFiles is handleDiffFile for many paths in one request, for find in
// page, which wants every file at once: the comparison is listed once rather
// than once a file, and the diffs are worked out a few at a time.
func (s *Server) handleDiffFiles(w http.ResponseWriter, r *http.Request) {
	repo, sc, ok := s.diffIn(w, r)
	if !ok {
		return
	}
	var req struct {
		Paths []string `json:"paths"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	files, err := repo.Files(sc)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	entries := make(map[string]gitx.FileEntry, len(files))
	for _, e := range files {
		entries[e.Path] = e
	}

	type result struct {
		FD    *gitx.FileDiff `json:"fd,omitempty"`
		Error string         `json:"error,omitempty"`
	}
	out := make(map[string]result, len(req.Paths))
	var mu sync.Mutex
	var wg sync.WaitGroup
	slots := make(chan struct{}, 8)
	for _, path := range req.Paths {
		e, found := entries[path]
		if !found {
			mu.Lock()
			out[path] = result{Error: path + " is not part of this diff"}
			mu.Unlock()
			continue
		}
		wg.Add(1)
		slots <- struct{}{}
		go func() {
			defer func() { <-slots; wg.Done() }()
			fd, err := repo.Diff(sc, e)
			res := result{FD: fd}
			if err != nil {
				res = result{Error: err.Error()}
			}
			mu.Lock()
			out[path] = res
			mu.Unlock()
		}()
	}
	wg.Wait()
	writeJSON(w, http.StatusOK, out)
}

// handleFile serves the viewer: the working tree, or with side=old|new, that
// side of the scope the request names.
func (s *Server) handleFile(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	path := q.Get("path")
	if path == "" {
		writeErr(w, http.StatusBadRequest, fmt.Errorf("path is required"))
		return
	}
	repo, sc := s.repo, (*gitx.Scope)(nil)
	if q.Get("side") != "" {
		var ok bool
		if repo, sc, ok = s.diffIn(w, r); !ok {
			return
		}
	}
	// The page shows media from /api/media; here it learns only which version.
	if media := gitx.MediaType(path); media != "" && media != gitx.SVG {
		stamp, at, err := repo.StampAt(path, sc, q.Get("side") == "old")
		if err != nil {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"path": path, "media": media, "stamp": stamp, "at": at})
		return
	}
	lines, at, err := repo.FileAt(path, sc, q.Get("side") == "old")
	if binary := errors.Is(err, gitx.ErrBinary); binary || errors.Is(err, gitx.ErrTooLarge) {
		writeJSON(w, http.StatusOK, map[string]any{"path": path, "binary": binary, "tooLarge": !binary})
		return
	}
	if err != nil {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"path":  path,
		"lines": lines,
		"lang":  gitx.LangFor(path),
		"at":    at,
	})
}

// handleMedia serves an image, video, sound or PDF off the scope's new side,
// or with side=old its old one, with ranges so a video can be seeked in. Only
// those types: anything else served from this origin could run script with the
// page's reach.
func (s *Server) handleMedia(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Query().Get("path")
	ctype := gitx.MediaType(path)
	if ctype == "" {
		writeErr(w, http.StatusUnsupportedMediaType, fmt.Errorf("%s is not an image, video or sound", path))
		return
	}
	f, modified, ok := s.openAt(w, r, path)
	if !ok {
		return
	}
	defer f.Close()
	w.Header().Set("Content-Type", ctype)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	// What a PDF viewer calls it, and a download is saved as.
	w.Header().Set("Content-Disposition", mime.FormatMediaType("inline", map[string]string{"filename": filepath.Base(path)}))
	// An SVG opened as a page of its own is a document, and could script. A
	// PDF is left out: Chrome will not draw one sandboxed, and its viewer runs
	// apart from the page anyway.
	if ctype != gitx.PDF {
		w.Header().Set("Content-Security-Policy", "sandbox")
	}
	w.Header().Set("Cache-Control", "no-cache")
	http.ServeContent(w, r, "", modified, f)
}

// handleDownload serves any file off the scope's new side, or with side=old
// its old one, to be saved: as bytes of no type, so the browser never renders
// it, which is what lets it be any file at all.
func (s *Server) handleDownload(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Query().Get("path")
	f, modified, ok := s.openAt(w, r, path)
	if !ok {
		return
	}
	defer f.Close()
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": filepath.Base(path)}))
	w.Header().Set("Content-Security-Policy", "sandbox")
	w.Header().Set("Cache-Control", "no-cache")
	http.ServeContent(w, r, "", modified, f)
}

// openAt opens path on the side of the scope the request names, or writes why not.
func (s *Server) openAt(w http.ResponseWriter, r *http.Request, path string) (io.ReadSeekCloser, time.Time, bool) {
	if !filepath.IsLocal(filepath.FromSlash(path)) {
		writeErr(w, http.StatusBadRequest, fmt.Errorf("%q is not a path inside the repository", path))
		return nil, time.Time{}, false
	}
	repo, sc, ok := s.diffIn(w, r)
	if !ok {
		return nil, time.Time{}, false
	}
	f, modified, err := repo.OpenAt(path, sc, r.URL.Query().Get("side") == "old")
	if err != nil {
		writeErr(w, http.StatusNotFound, err)
		return nil, time.Time{}, false
	}
	return f, modified, true
}

// handleView serves a file from anywhere on disk, for a reply to show, at a
// path of its own so a page loads what sits beside it by relative URL. A page
// runs as dv's own, with the page's reach - no more than the agent that wrote
// it had. Only dv's own pages may load or open one: any other site could
// otherwise run an HTML file on the machine as dv.
func (s *Server) handleView(w http.ResponseWriter, r *http.Request) {
	if site := r.Header.Get("Sec-Fetch-Site"); site != "" && site != "same-origin" && site != "none" {
		writeErr(w, http.StatusForbidden, errors.New("files are shown only to dv's own pages"))
		return
	}
	path, err := viewPath(r.PathValue("path"))
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	f, err := os.Open(path)
	if err != nil {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.IsDir() {
		writeErr(w, http.StatusNotFound, fmt.Errorf("%s is not a file", path))
		return
	}
	// What the system's table may not know; ServeContent goes by it for the rest.
	if ctype := gitx.MediaType(path); ctype != "" {
		w.Header().Set("Content-Type", ctype)
	}
	w.Header().Set("Cache-Control", "no-cache")
	http.ServeContent(w, r, path, info.ModTime(), f)
}

// viewPath is the file a view URL names: an absolute path without its leading
// slash, which a URL path cannot hold twice, or one from the home folder after ~.
func viewPath(p string) (string, error) {
	if rest, ok := strings.CutPrefix(p, "~/"); ok {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		return filepath.Join(home, filepath.FromSlash(rest)), nil
	}
	p = filepath.FromSlash(p)
	if !filepath.IsAbs(p) {
		p = string(filepath.Separator) + p
	}
	if !filepath.IsAbs(p) {
		return "", fmt.Errorf("%q is not an absolute path", p)
	}
	return filepath.Clean(p), nil
}

// handleTree lists the whole repository as the scope's new side has it, and
// apart from that what git ignores, with the contents of each ignored folder
// named in open.
func (s *Server) handleTree(w http.ResponseWriter, r *http.Request) {
	repo, sc, ok := s.diffIn(w, r)
	if !ok {
		return
	}
	files, err := repo.SideFiles(sc)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	ignored, err := repo.Ignored(sc, r.URL.Query()["open"])
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	if files == nil {
		files = []string{}
	}
	if ignored == nil {
		ignored = []string{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"files": files, "ignored": ignored})
}

// handleFiles is quick open: every file in the repository, ranked against q.
func (s *Server) handleFiles(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	ix, err := s.lookIn(r)
	if err != nil {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	paths, err := ix.Files()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	limit, _ := strconv.Atoi(q.Get("limit"))
	if limit <= 0 || limit > 200 {
		limit = 60
	}
	hits, matched := symindex.RankPaths(paths, q.Get("q"), limit)
	writeJSON(w, http.StatusOK, map[string]any{"hits": hits, "matched": matched, "total": len(paths)})
}

// handleThreads and handleViewed take the version first, as handleDiffList
// does, so a write landing mid-request reads as newer on the next poll.
func (s *Server) handleThreads(w http.ResponseWriter, r *http.Request) {
	version := s.store.Version()
	writeJSON(w, http.StatusOK, map[string]any{"threads": s.store.Threads(), "version": version})
}

func (s *Server) handleViewed(w http.ResponseWriter, r *http.Request) {
	version := s.viewed.Version()
	paths := s.viewed.Paths(r.URL.Query().Get("key"))
	writeJSON(w, http.StatusOK, map[string]any{"paths": paths, "version": version})
}

func (s *Server) handleMarkViewed(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Key    string   `json:"key"`
		Paths  []string `json:"paths"`
		Viewed bool     `json:"viewed"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if req.Key == "" {
		writeErr(w, http.StatusBadRequest, fmt.Errorf("key is required"))
		return
	}
	if err := s.viewed.Mark(req.Key, req.Paths, req.Viewed); err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// handleReset is `dv reset` from the page: every comment and viewed mark goes.
func (s *Server) handleReset(w http.ResponseWriter, r *http.Request) {
	threads, err := s.store.Reset()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	marks, err := s.viewed.Reset()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]int{"threads": threads, "marks": marks})
}

// handlePull fast-forwards the checked-out branch, or with { main } the trunk:
// { branch, pulled }. Anything short of a fast-forward is an error.
func (s *Server) handlePull(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Main bool `json:"main"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	branch, n, err := s.repo.Pull(body.Main)
	if err != nil {
		writeErr(w, http.StatusConflict, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"branch": branch, "pulled": n})
}

// switchBlocker is gitx's, or a session at work here, whose edits a switch
// would land on the wrong branch.
func (s *Server) switchBlocker() string {
	if why := s.repo.SwitchBlocker(); why != "" {
		return why
	}
	for _, se := range s.agent.Sessions() {
		if se.Busy {
			return "a session is working here"
		}
	}
	return ""
}

// FetchEvery spaces the fetches of branch menus and worktree forms opened
// again and again.
const FetchEvery = 30 * time.Second

// handleCanSwitch is whether a branch can be checked out or made now: {
// blocked, createBlocked, branches, remote, elsewhere, worktrees, fetchError },
// with the remotes' branches no local one is named for, the branches other
// worktrees have, and those worktrees. With ?fetch the remotes are fetched
// first.
func (s *Server) handleCanSwitch(w http.ResponseWriter, r *http.Request) {
	var fetchErr string
	if r.URL.Query().Has("fetch") {
		if err := s.repo.FetchStale(FetchEvery); err != nil {
			fetchErr = err.Error()
		}
	}
	type worktree struct {
		gitx.Worktree
		Place string `json:"place"`
	}
	worktrees := []worktree{}
	for _, wt := range s.repo.OtherWorktrees() {
		worktrees = append(worktrees, worktree{wt, HomeRelative(wt.Path)})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"worktrees":     worktrees,
		"tips":          s.repo.BranchTips(),
		"blocked":       s.switchBlocker(),
		"createBlocked": s.repo.CreateBlocker(),
		"branches":      s.repo.Branches(),
		"remote":        s.repo.RemoteRefs(),
		"elsewhere":     s.repo.Elsewhere(),
		"fetchError":    fetchErr,
	})
}

// maxCommits is how many of a branch's commits the scope menu lists.
const maxCommits = 50

// handleCommits is what the scope menu offers to show one at a time: { base,
// commits }, the commits this branch adds since base, or the latest on HEAD
// with base "" when it adds none.
func (s *Server) handleCommits(w http.ResponseWriter, r *http.Request) {
	base, commits := s.repo.BranchCommits(maxCommits)
	writeJSON(w, http.StatusOK, map[string]any{"base": base, "commits": append([]gitx.Commit{}, commits...)})
}

// logPage is how many commits the commit browser loads at a time.
const logPage = 100

// handleHistory is a page of a branch's history for the commit browser:
// ?branch=&skip=&q= gives { commits, more, missing }, branch "" being HEAD, q
// searching the messages, and missing the commits HEAD does not have.
func (s *Server) handleHistory(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	ref := cmp.Or(q.Get("branch"), "HEAD")
	skip, _ := strconv.Atoi(q.Get("skip"))
	commits, more, err := s.repo.LogPage(ref, max(skip, 0), logPage, strings.TrimSpace(q.Get("q")))
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	missing := []string{}
	if ref != "HEAD" {
		shas := make([]string, len(commits))
		for i, c := range commits {
			shas[i] = c.SHA
		}
		for sha := range s.repo.Missing(ref, shas) {
			missing = append(missing, sha)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"commits": append([]gitx.Commit{}, commits...), "more": more, "missing": missing})
}

// handleSwitch checks out { branch }, when nothing would be lost to it, or
// with { create } makes it at HEAD, which a working session does not stop,
// or with { track } makes it tracking that remote branch, as a switch.
func (s *Server) handleSwitch(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Branch string `json:"branch"`
		Create bool   `json:"create"`
		Track  string `json:"track"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	var err error
	if body.Create {
		err = s.repo.CreateBranch(body.Branch)
	} else if why := s.switchBlocker(); why != "" {
		err = errors.New(why)
	} else if body.Track != "" {
		err = s.repo.Track(body.Track)
	} else {
		err = s.repo.Switch(body.Branch)
	}
	if err != nil {
		writeErr(w, http.StatusConflict, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"head": s.repo.Head()})
}

// handleDiscard puts files back as the last commit has them: { paths }.
func (s *Server) handleDiscard(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Paths []string `json:"paths"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if len(body.Paths) == 0 {
		writeErr(w, http.StatusBadRequest, errors.New("no files to discard"))
		return
	}
	if !s.repo.IsGit() {
		writeErr(w, http.StatusBadRequest, errors.New("not a git repository"))
		return
	}
	if err := s.repo.Discard(body.Paths...); err != nil {
		writeErr(w, http.StatusConflict, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{})
}

// handlePR is the checked-out branch's pull request: { pr }, null for none.
func (s *Server) handlePR(w http.ResponseWriter, r *http.Request) {
	var pr *gitx.PR
	if s.repo.IsGit() {
		pr = s.repo.PullRequest()
	}
	writeJSON(w, http.StatusOK, map[string]any{"pr": pr})
}

// handlePRs lists the repository's open pull requests: { prs }.
func (s *Server) handlePRs(w http.ResponseWriter, r *http.Request) {
	if !s.repo.IsGit() {
		writeErr(w, http.StatusBadRequest, errors.New("not a git repository"))
		return
	}
	prs, err := s.repo.PullRequests()
	if err != nil {
		writeErr(w, http.StatusBadGateway, err)
		return
	}
	for _, pr := range prs {
		placePR(pr)
	}
	writeJSON(w, http.StatusOK, map[string]any{"prs": prs})
}

// placePR puts another checkout of a pull request's branch as a hub's folder
// list does, which a page matches it to.
func placePR(pr *gitx.PR) {
	if pr.Elsewhere != "" {
		pr.Elsewhere = HomeRelative(pr.Elsewhere)
	}
}

// handleReviewPR fetches { pr } - a number, URL or branch - for the "pr"
// scope to read: { pr }.
func (s *Server) handleReviewPR(w http.ResponseWriter, r *http.Request) {
	var body struct {
		PR string `json:"pr"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if !s.repo.IsGit() {
		writeErr(w, http.StatusBadRequest, errors.New("not a git repository"))
		return
	}
	pr, err := s.repo.FetchPR(body.PR)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err)
		return
	}
	placePR(pr)
	writeJSON(w, http.StatusOK, map[string]any{"pr": pr})
}

type threadReq struct {
	File      string        `json:"file"`
	Side      string        `json:"side"`
	StartLine int           `json:"startLine"`
	EndLine   int           `json:"endLine"`
	Quote     []string      `json:"quote"`
	Excerpt   string        `json:"excerpt"`
	Scope     string        `json:"scope"`
	Body      string        `json:"body"`
	Author    string        `json:"author"`
	Origin    *store.Origin `json:"origin"`
}

func (s *Server) handleCreateThread(w http.ResponseWriter, r *http.Request) {
	var req threadReq
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if strings.TrimSpace(req.Body) == "" {
		writeErr(w, http.StatusBadRequest, fmt.Errorf("comment body is empty"))
		return
	}
	if req.Side == "" {
		req.Side = "new"
	}
	if req.EndLine == 0 {
		req.EndLine = req.StartLine
	}
	t, err := s.store.AddThread(&store.Thread{
		File:      req.File,
		Side:      req.Side,
		StartLine: req.StartLine,
		EndLine:   req.EndLine,
		Quote:     req.Quote,
		Excerpt:   req.Excerpt,
		Scope:     req.Scope,
		BaseSHA:   s.repo.Head().SHA,
		Origin:    req.Origin,
	}, req.Body, commentAuthor(r, req.Author))
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, t)
}

func (s *Server) handleReply(w http.ResponseWriter, r *http.Request) {
	var req threadReq
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if strings.TrimSpace(req.Body) == "" {
		writeErr(w, http.StatusBadRequest, fmt.Errorf("comment body is empty"))
		return
	}
	t, err := s.store.AddReply(r.PathValue("id"), req.Body, commentAuthor(r, req.Author))
	if err != nil {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	writeJSON(w, http.StatusOK, t)
}

func (s *Server) handlePatchThread(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Resolved *bool `json:"resolved"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if req.Resolved == nil {
		writeErr(w, http.StatusBadRequest, fmt.Errorf("nothing to update"))
		return
	}
	t, err := s.store.SetResolved(r.PathValue("id"), *req.Resolved)
	if err != nil {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	writeJSON(w, http.StatusOK, t)
}

func (s *Server) handleDeleteThread(w http.ResponseWriter, r *http.Request) {
	if err := s.store.DeleteThread(r.PathValue("id")); err != nil {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleEditComment(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Body string `json:"body"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if strings.TrimSpace(req.Body) == "" {
		writeErr(w, http.StatusBadRequest, fmt.Errorf("comment body is empty"))
		return
	}
	t, err := s.store.EditComment(r.PathValue("id"), r.PathValue("cid"), req.Body)
	if err != nil {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	writeJSON(w, http.StatusOK, t)
}

func (s *Server) handleDeleteComment(w http.ResponseWriter, r *http.Request) {
	t, err := s.store.DeleteComment(r.PathValue("id"), r.PathValue("cid"))
	if err != nil {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	// A nil thread means that was its last comment and the thread went with it.
	writeJSON(w, http.StatusOK, map[string]any{"thread": t, "deleted": t == nil})
}

func (s *Server) handleSymbols(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	ix, err := s.lookIn(r)
	if err != nil {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	// Built the first time it is asked, which that question waits for.
	ix.Ready()

	// from is the file the reader is in. It does not narrow the search, it
	// ranks it: the nearest definition is nearly always the intended one.
	from := q.Get("from")
	if name := q.Get("name"); name != "" {
		writeJSON(w, http.StatusOK, ix.Resolve(name, from, 40, nil))
		return
	}
	limit, _ := strconv.Atoi(q.Get("limit"))
	if limit <= 0 || limit > 200 {
		limit = 60
	}
	hits := ix.Query(q.Get("q"), from, limit)
	if hits == nil {
		hits = []symindex.Hit{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"hits": hits, "status": ix.Status()})
}

// handleResolveDraft is a Cmd/Ctrl+click in an edit waiting on the reader,
// which sends the file as the edit would leave it.
func (s *Server) handleResolveDraft(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Name  string          `json:"name"`
		From  string          `json:"from"`
		Draft *symindex.Draft `json:"draft"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	s.index.Ready()
	writeJSON(w, http.StatusOK, s.index.Resolve(req.Name, req.From, 40, req.Draft))
}

func (s *Server) handleSymbolStatus(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.index.Status())
}

func (s *Server) handleSymbolRefresh(w http.ResponseWriter, r *http.Request) {
	s.index.Use()
	s.index.BuildAsync()
	writeJSON(w, http.StatusOK, s.index.Status())
}

func (s *Server) handleSearch(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	ix, err := s.lookIn(r)
	if err != nil {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	res, err := ix.Search(symindex.SearchOpts{
		Query:     q.Get("q"),
		Regex:     q.Get("regex") == "1",
		CaseSens:  q.Get("case") == "1",
		WholeWord: q.Get("word") == "1",
		Glob:      q.Get("glob"),
	})
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// commentAuthor is who wrote a comment: an agent's, through `dv api`, is never the user's.
func commentAuthor(r *http.Request, a string) string {
	if isAgent(r) && (strings.TrimSpace(a) == "" || strings.EqualFold(strings.TrimSpace(a), "you")) {
		return "agent"
	}
	return authorOr(a)
}

func authorOr(a string) string {
	if strings.TrimSpace(a) == "" {
		return "you"
	}
	return a
}
