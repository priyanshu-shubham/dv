package hub

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"time"

	"dv/internal/gitx"
	"dv/internal/server"
	"dv/internal/store"
)

// handleReviewSpace finds or makes a folder to review a pull request of the
// repository slug is in: { pr } - a number, URL or branch. Its worktree, if
// it is checked out in one; else a new worktree of its branch, or for a
// fork's of a pr-<n> branch at its head. Answers { slug, pr } once the folder
// is listed, its setup hook perhaps still running.
func (h *Hub) handleReviewSpace(w http.ResponseWriter, r *http.Request) {
	var body struct {
		PR string `json:"pr"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	main, err := h.repoOf(r.PathValue("slug"))
	if err != nil {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	repo, err := gitx.Open(main.Path)
	if err != nil || !repo.IsGit() {
		writeErr(w, http.StatusBadRequest, fmt.Errorf("%s is not a git repository", server.HomeRelative(main.Path)))
		return
	}
	pr, err := repo.FetchPR(body.PR)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err)
		return
	}
	answer := func(slug string) {
		writeJSON(w, http.StatusOK, map[string]any{"slug": slug, "pr": pr})
	}
	switch {
	case pr.Here:
		answer(main.Slug)
		return
	case pr.Elsewhere != "":
		f, ok := h.folders.ByPath(pr.Elsewhere)
		if !ok {
			if f, err = h.folders.Add(store.Folder{Path: pr.Elsewhere, WorktreeOf: main.Path}); err != nil {
				writeErr(w, http.StatusInternalServerError, err)
				return
			}
		}
		answer(f.Slug)
		return
	}
	req, fresh := worktreeReq{Branch: pr.Head}, false
	if pr.Fork() || pr.Head == "" {
		req, fresh = worktreeReq{Branch: "pr-" + strconv.Itoa(pr.Number), Base: pr.HeadRef()}, true
	}
	j, status, err := h.makeWorktree(main.Slug, req, fresh)
	if err != nil {
		writeErr(w, status, err)
		return
	}
	for deadline := time.Now().Add(3 * time.Minute); time.Now().Before(deadline); {
		h.mu.Lock()
		slug, failed := j.Slug, j.Error
		h.mu.Unlock()
		if slug != "" {
			answer(slug)
			return
		}
		select {
		case <-j.ended:
			h.mu.Lock()
			slug = j.Slug
			h.mu.Unlock()
			if slug != "" {
				answer(slug)
			} else if j.err != nil {
				writeErr(w, http.StatusInternalServerError, fmt.Errorf("could not make the worktree: %w", j.err))
			} else {
				writeErr(w, http.StatusInternalServerError, fmt.Errorf("could not make the worktree: %s", failed))
			}
			return
		case <-time.After(200 * time.Millisecond):
		case <-r.Context().Done():
			return
		}
	}
	writeErr(w, http.StatusGatewayTimeout, fmt.Errorf("the worktree for #%d is still being made; it shows on the hub once it is", pr.Number))
}
