package server

import (
	"path/filepath"
	"strings"
	"testing"

	"dv/internal/store"
)

// TestARoundAfterACleanOneReadsOnlyWhatChanged: a branch that settled clean
// and has moved on since gets one reviewer on the commits after; the reader's
// own round, a branch with nothing new, or one whose history was rewritten
// is read whole.
func TestARoundAfterACleanOneReadsOnlyWhatChanged(t *testing.T) {
	r := newTrunkRepo(t)
	s := r.s
	tk := r.ticketOn("feat", "build", "feat.txt", "a\n")
	settled := r.git(tk.Worktree, "rev-parse", "HEAD")
	done := func(head string) store.Ticket {
		t.Helper()
		got, _ := s.board.Update(tk.ID, func(x *store.Ticket) error {
			x.Rounds = []store.Round{{Phase: "done", Head: head, Findings: []store.Finding{{ID: "F1", Text: "nil map", Verdict: "fixed", Reason: "made it"}}}}
			return nil
		})
		return got
	}
	if since := s.reviewedTo(done(settled)); since != "" {
		t.Fatalf("nothing new since %s, yet only that is read", since)
	}

	r.write(filepath.Join(tk.Worktree, "feat.txt"), "a\nb\n")
	r.git(tk.Worktree, "commit", "-qam", "fix CI")
	got, _, _ := s.beginRound(done(settled), false) // the reviewer doesn't start, with no claude here
	got, _ = s.board.Get(tk.ID)
	if rd := lastRound(got); rd.Kind != "new" || rd.Since != settled || len(rd.Reviews) != 1 || rd.Templates != nil {
		t.Fatalf("after a clean round: %+v", rd)
	}
	p := newWorkPrompt(prompts{}, got, "origin/main", settled)
	for _, want := range []string{settled[:12] + "..HEAD --not origin/main", "Round 1, F1: nil map", "fixed: made it", "dv ticket escalate"} {
		if !strings.Contains(p, want) {
			t.Fatalf("the prompt lacks %q:\n%s", want, p)
		}
	}

	got, _, _ = s.beginRound(done(settled), true)
	if rd := lastRound(got); rd.Kind != "" || len(rd.Reviews) < 2 {
		t.Fatalf("the reader's round: %+v", rd)
	}
	r.land("other.txt", "x\n", "elsewhere")
	if since := s.reviewedTo(done(r.git(r.other, "rev-parse", "HEAD"))); since != "" {
		t.Fatalf("settled at a commit not in the branch, yet only what's after %s is read", since)
	}
}

// TestEscalatingHandsTheRoundToAFullOne: the reviewer of what changed asks
// for the whole branch; its round ends with its reason and the full round
// takes its findings, which its lead rechecks.
func TestEscalatingHandsTheRoundToAFullOne(t *testing.T) {
	r := newTrunkRepo(t)
	s := r.s
	tk := r.ticketOn("feat", "build", "feat.txt", "a\n")
	s.board.Update(tk.ID, func(x *store.Ticket) error {
		x.Rounds = []store.Round{{Kind: "new", Phase: "review", Reviews: []store.Review{{Focus: "new"}}}}
		return nil
	})
	say(t, s, tk.ID, roleReviewer, "finding", "breaks the import")
	if _, err := s.report(tk.ID, agentReport{Role: roleReviewer, Verb: "escalate"}); err == nil {
		t.Fatal("escalated with no reason")
	}
	say(t, s, tk.ID, roleReviewer, "escalate", "it", "rewrites", "the", "store")
	got, _ := s.board.Get(tk.ID)
	if len(got.Rounds) != 2 {
		t.Fatalf("rounds: %+v", got.Rounds)
	}
	old, full := got.Rounds[0], got.Rounds[1]
	if old.Phase != "done" || old.Escalated != "it rewrites the store" || len(old.Findings) != 0 {
		t.Fatalf("the round that escalated: %+v", old)
	}
	if full.Kind != "" || len(full.Reviews) < 2 || len(full.Findings) != 1 || full.Findings[0].By != full.Reviews[0].Focus {
		t.Fatalf("the full round: %+v", full)
	}
	if _, err := s.report(tk.ID, agentReport{Role: roleReviewer, Verb: "escalate", Args: []string{"more"}}); err == nil {
		t.Fatal("a full round escalated")
	}
}

// TestACatchUpThatEscalatesStillSettlesIt: a full round standing in for the
// check of what the trunk brought in settles the catch-up, the reader's
// approval standing where it finds nothing.
func TestACatchUpThatEscalatesStillSettlesIt(t *testing.T) {
	r := newTrunkRepo(t)
	fakeGH(t)
	s := r.s
	tk := r.ticketOn("feat", "build", "feat.txt", "a\n")
	s.board.Update(tk.ID, func(x *store.Ticket) error {
		x.CatchUp = &store.CatchUp{Since: x.Base, Approved: true}
		x.Rounds = []store.Round{{Kind: "main", Phase: "review", Reviews: []store.Review{{Focus: "main"}}}}
		return nil
	})
	say(t, s, tk.ID, roleReviewer, "escalate", "main reworked the parser this builds on")
	got, _ := s.board.Get(tk.ID)
	if rd := lastRound(got); rd.Kind != "" || got.CatchUp == nil {
		t.Fatalf("escalated: %+v, catch-up %+v", rd, got.CatchUp)
	}
	s.settle(got, false)
	if got, _ = s.board.Get(tk.ID); got.CatchUp != nil || !got.Merging || lastRound(got).Head == "" {
		t.Fatalf("settled: merging %v, catch-up %+v, head %q", got.Merging, got.CatchUp, lastRound(got).Head)
	}
}
