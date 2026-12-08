package server

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"dv/internal/store"
)

// TestApprovedTicketsMergeOneAtATime: only the lane's holder catches up with a
// moved trunk; the rest wait their turn untouched, rather than each catching
// up again every time another lands.
func TestApprovedTicketsMergeOneAtATime(t *testing.T) {
	r := newTrunkRepo(t)
	fakeGH(t)
	s := r.s
	first := r.ticketOn("first", "review", "first.txt", "1\n")
	later := r.ticketOn("later", "review", "later.txt", "2\n")
	urgent := r.ticketOn("urgent", "review", "urgent.txt", "3\n")
	r.land("main.txt", "moved\n", "main moves on")
	t0 := time.Now().Add(-time.Hour)
	for i, tk := range []store.Ticket{first, later, urgent} {
		s.board.Update(tk.ID, func(x *store.Ticket) error {
			x.Merging, x.PR, x.ApprovedAt = true, 7, t0.Add(time.Duration(i)*time.Minute)
			return nil
		})
	}
	// Urgent goes ahead of those waiting, not of the one holding the lane.
	s.board.Update(first.ID, func(x *store.Ticket) error { x.MergeNext = true; return nil })
	s.board.Update(urgent.ID, func(x *store.Ticket) error { x.Priority = "urgent"; return nil })

	untouched := func(tk store.Ticket) {
		t.Helper()
		got, _ := s.board.Get(tk.ID)
		if got.MergeNext || got.CatchUp != nil || !got.Merging || got.Stage != "review" || got.Problem != "" {
			t.Fatalf("%s, waiting its turn, was touched: %+v", tk.ID, got)
		}
		if _, err := os.Stat(filepath.Join(tk.Worktree, "main.txt")); err == nil {
			t.Fatalf("%s caught up before its turn", tk.ID)
		}
	}

	// The error is only the reviewer not starting, with no claude here.
	s.followPRs()
	if got, _ := s.board.Get(first.ID); !got.MergeNext || got.CatchUp == nil || !got.CatchUp.Approved {
		t.Fatalf("the first approved didn't catch up: %+v", got)
	}
	untouched(later)
	untouched(urgent)
	after := map[string]string{}
	for _, v := range s.ticketViews() {
		after[v.ID] = v.MergesAfter
	}
	if after[first.ID] != "" || after[urgent.ID] != first.ID || after[later.ID] != urgent.ID {
		t.Fatalf("the lane's order: %v", after)
	}

	// Approved meanwhile, a ticket has its pull request opened and waits.
	late := r.ticketOn("late", "review", "late.txt", "4\n")
	s.moveTicket(late.ID, "merged", "")
	if got, _ := s.board.Get(late.ID); !got.Merging || got.MergeNext || got.CatchUp != nil || got.PR != 7 || got.ApprovedAt.IsZero() {
		t.Fatalf("approved behind another: %+v", got)
	}

	// The first landed: the next in line catches up, once, with all of it.
	s.board.Update(first.ID, func(x *store.Ticket) error { x.Stage, x.CatchUp = "merged", nil; return nil })
	s.followPRs()
	if got, _ := s.board.Get(urgent.ID); !got.MergeNext || got.CatchUp == nil {
		t.Fatalf("the next in line didn't take the lane: %+v", got)
	}
	untouched(later)

	// Resolving conflicts, it keeps the lane: the rest would only catch up
	// with a trunk it's about to move again.
	s.board.Update(urgent.ID, func(x *store.Ticket) error { x.CatchUp.Conflicts = true; return nil })
	s.followPRs()
	if h := s.mergeLane(); h != urgent.ID {
		t.Fatalf("resolving conflicts lost the lane to %q", h)
	}
	untouched(later)

	// Its catch-up going to the reader lets the lane go, to the earliest
	// approved of the rest.
	s.board.Update(urgent.ID, func(x *store.Ticket) error { x.Stage, x.CatchUp = "review", nil; return nil })
	if h := s.mergeLane(); h != later.ID {
		t.Fatalf("the lane went to %q", h)
	}
	if got, _ := s.board.Get(urgent.ID); got.MergeNext {
		t.Fatal("a lapsed approval kept the lane")
	}
}

// TestBehindCatchesUpWithoutWaitingOnCI: the lane's holder fallen behind
// catches up while CI still runs, as that run's result would be thrown away;
// one up to date waits on it to merge.
func TestBehindCatchesUpWithoutWaitingOnCI(t *testing.T) {
	r := newTrunkRepo(t)
	fakeGH(t, `{"number":7,"state":"OPEN","statusCheckRollup":[{"status":"IN_PROGRESS"}]}`)
	s := r.s
	current := r.ticketOn("current", "review", "current.txt", "1\n")
	approve := func(tk store.Ticket) {
		s.board.Update(tk.ID, func(x *store.Ticket) error {
			x.Merging, x.MergeNext, x.PR, x.ApprovedAt = true, true, 7, time.Now()
			return nil
		})
	}

	// Merging would be an unexpected gh call, and a Problem.
	approve(current)
	s.followPRs()
	if got, _ := s.board.Get(current.ID); !got.Merging || got.CatchUp != nil || got.Problem != "" || got.Stage != "review" {
		t.Fatalf("up to date with CI running, it didn't wait: %+v", got)
	}
	s.board.Update(current.ID, func(x *store.Ticket) error { x.Stage, x.Merging = "merged", false; return nil })

	behind := r.ticketOn("behind", "review", "behind.txt", "2\n")
	r.land("main.txt", "moved\n", "main moves on")
	approve(behind)
	// The error is only the reviewer not starting, with no claude here.
	s.followPRs()
	got, _ := s.board.Get(behind.ID)
	if got.CatchUp == nil || !got.CatchUp.Approved {
		t.Fatalf("behind with CI running, it didn't catch up: %+v", got)
	}
	if _, err := os.Stat(filepath.Join(behind.Worktree, "main.txt")); err != nil {
		t.Fatal("the trunk wasn't brought in")
	}
}

// TestResolvedConflictsKeepTheApproval:a catch-up whose conflicts the builder
// resolved and whose review finds nothing merges on the approval it had;
// the reader sending it back mid-catch-up takes that approval back.
func TestResolvedConflictsKeepTheApproval(t *testing.T) {
	r := newTrunkRepo(t)
	fakeGH(t)
	s := r.s
	catchingUp := func(name string) store.Ticket {
		tk := r.ticketOn(name, "build", name+".txt", "a\n")
		tk, _ = s.board.Update(tk.ID, func(x *store.Ticket) error {
			x.CatchUp = &store.CatchUp{Since: x.Base, Conflicts: true, Approved: true}
			x.ApprovedAt, x.MergeNext = time.Now(), true
			x.Rounds = []store.Round{{Kind: "main", Phase: "review", Reviews: []store.Review{{Focus: "main"}}}}
			return nil
		})
		return tk
	}

	resolved := catchingUp("resolved")
	s.settle(resolved, false)
	if got, _ := s.board.Get(resolved.ID); !got.Merging || got.CatchUp != nil || got.ApprovedAt.IsZero() {
		t.Fatalf("resolved and reviewed clean, the approval didn't stand: %+v", got)
	}

	taken := catchingUp("taken")
	s.board.Update(resolved.ID, func(x *store.Ticket) error { x.Stage, x.Merging = "merged", false; return nil })
	// The error is only the planner not starting, with no claude here.
	s.moveTicket(taken.ID, "plan", "")
	got, _ := s.board.Get(taken.ID)
	if inLane(got) || got.MergeNext {
		t.Fatalf("sent back, it kept its place in the lane: %+v", got)
	}
	s.board.Update(taken.ID, func(x *store.Ticket) error { x.Stage = "build"; return nil })
	got, _ = s.board.Get(taken.ID)
	s.settle(got, false)
	if got, _ = s.board.Get(taken.ID); got.Merging {
		t.Fatal("an approval the reader took back stood")
	}
}
