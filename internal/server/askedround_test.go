package server

import (
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"dv/internal/store"
)

// TestTheReaderPicksARoundsReviewers: a round the reader starts runs only the
// reviews they ticked, keeps their note, and leaves the ticket's picks for its
// later rounds as they were.
func TestTheReaderPicksARoundsReviewers(t *testing.T) {
	r := newTrunkRepo(t)
	s := r.s
	tk := r.ticketOn("feat", "build", "feat.txt", "a\n")
	s.board.Update(tk.ID, func(x *store.Ticket) error { x.Templates = []string{"quality", "tests"}; return nil })
	run := func(body string) int {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body))
		req.SetPathValue("id", tk.ID)
		w := httptest.NewRecorder()
		s.handleRunRound(w, req) // the reviewers don't start, with no claude here
		return w.Code
	}

	if code := run(`{"focuses":["correctness","nope"]}`); code != http.StatusBadRequest {
		t.Fatalf("a review that doesn't exist: %d", code)
	}
	if got, _ := s.board.Get(tk.ID); len(got.Rounds) != 0 {
		t.Fatalf("a refused round was started: %+v", got.Rounds)
	}

	run(`{"focuses":["correctness"],"note":"  Check the retry path first.  "}`)
	got, _ := s.board.Get(tk.ID)
	rd := lastRound(got)
	var focuses []string
	for _, v := range rd.Reviews {
		focuses = append(focuses, v.Focus)
	}
	if !slices.Equal(focuses, []string{"correctness"}) || rd.Note != "Check the retry path first." {
		t.Fatalf("the reader's round ran %v with note %q", focuses, rd.Note)
	}
	if !slices.Equal(got.Templates, []string{"quality", "tests"}) {
		t.Fatalf("the ticket's own picks became %v", got.Templates)
	}

	s.board.Update(tk.ID, func(x *store.Ticket) error { x.Rounds[len(x.Rounds)-1].Phase = "done"; return nil })
	run(`{}`)
	got, _ = s.board.Get(tk.ID)
	focuses = nil
	for _, v := range lastRound(got).Reviews {
		focuses = append(focuses, v.Focus)
	}
	if !slices.Equal(focuses, []string{"quality", "tests"}) || lastRound(got).Note != "" {
		t.Fatalf("a round started with no picks ran %v, note %q", focuses, lastRound(got).Note)
	}
}
