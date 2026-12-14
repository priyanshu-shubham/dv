package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"dv/internal/agent"
	"dv/internal/notify"
	"dv/internal/store"
)

// boardServer is a dv on a fresh repository whose tickets' sessions don't
// exist: telling one fails, after the ticket has moved, so what moves can be
// checked without running an agent.
func boardServer(t *testing.T) *Server {
	t.Helper()
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	t.Setenv("CLAUDE_CONFIG_DIR", t.TempDir())
	dir := t.TempDir()
	if out, err := exec.Command("git", "init", "-q", "-b", "main", dir).CombinedOutput(); err != nil {
		t.Fatalf("git init: %v %s", err, out)
	}
	user, err := store.OpenUserPrefs()
	if err != nil {
		t.Fatal(err)
	}
	s, err := Open(dir, user, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	return s
}

const (
	builderID  = "00000000-0000-0000-0000-00000000000b"
	plannerID  = "00000000-0000-0000-0000-00000000000p"
	reviewerID = "00000000-0000-0000-0000-00000000000r"
)

func say(t *testing.T, s *Server, id, role, verb string, args ...string) {
	t.Helper()
	// The error is only the absent session not being told.
	s.report(id, agentReport{Role: role, Verb: verb, Args: args})
}

func sayFlag(t *testing.T, s *Server, id, role, verb, flag string, args ...string) {
	t.Helper()
	s.report(id, agentReport{Role: role, Verb: verb, Args: args, Flag: flag})
}

// TestAPlanBuiltSliceBySlice: approved slice by slice, each slice is a ticket
// built from the parent's branch after the one before it, merged back into
// that branch; after the last, the parent's own builder brings them together.
func TestAPlanBuiltSliceBySlice(t *testing.T) {
	r := newTrunkRepo(t)
	s := r.s
	parent := r.ticketOn("services", "plan", "", "")
	s.board.Update(parent.ID, func(x *store.Ticket) error { x.Sessions = map[string]string{rolePlanner: plannerID}; return nil })
	s.board.SaveDoc(parent.ID, "plan", "## What you get\nServices.\n\n## Slices\n### 1. Deploy an image\nTables.\n\nWorks after this: deploys.\n\n### 2. Restart on crash\nBackoff.\n\n### 3. Roll back\nTen.\n\n## Proven\n- tests\n")
	if _, err := s.sliceUp(parent.ID); err != nil {
		t.Fatal(err)
	}
	parent, _ = s.board.Get(parent.ID)
	var slices []store.Ticket
	for _, x := range s.board.List() {
		if x.Parent == parent.ID {
			slices = append(slices, x)
		}
	}
	if !parent.Sliced || parent.Stage != "build" || len(slices) != 3 || slices[1].After[0] != slices[0].ID || slices[2].Slice != 3 {
		t.Fatalf("sliced: %+v\n%+v", parent, slices)
	}
	if doc, _ := s.board.Doc(slices[1].ID, "ticket"); !strings.HasPrefix(doc, "### 2. Restart on crash") || strings.Contains(doc, "Roll back") {
		t.Fatalf("slice 2's ticket: %q", doc)
	}

	// The first starts (its builder can't, with no claude here), from the parent's branch.
	s.startSlices(s.ticketViews())
	first, _ := s.board.Get(slices[0].ID)
	if first.Worktree == "" || r.git(first.Worktree, "merge-base", "HEAD", parent.Branch) != r.git(parent.Worktree, "rev-parse", "HEAD") {
		t.Fatalf("the first slice's worktree: %+v", first)
	}
	if s.baseOf(first) != parent.Branch {
		t.Fatal("a slice isn't compared with its parent's branch")
	}
	if second, _ := s.board.Get(slices[1].ID); second.Worktree != "" {
		t.Fatal("the second slice started before the first was merged")
	}

	// Built, reviewed and approved: merged into the parent's branch, not main.
	r.write(filepath.Join(first.Worktree, "deploy.txt"), "deploy\n")
	r.git(first.Worktree, "add", ".")
	r.git(first.Worktree, "commit", "-q", "-m", "Deploy an image")
	s.board.Update(first.ID, func(x *store.Ticket) error { x.Stage, x.Problem = "review", ""; return nil })
	if _, err := s.moveTicket(first.ID, "merged", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(parent.Worktree, "deploy.txt")); err != nil {
		t.Fatal("the slice wasn't merged into its parent's branch")
	}
	if r.git(r.s.repo.Root, "ls-remote", "origin", parent.Branch) != "" {
		t.Fatal("a slice was pushed")
	}

	s.startSlices(s.ticketViews())
	second, _ := s.board.Get(slices[1].ID)
	if _, err := os.Stat(filepath.Join(second.Worktree, "deploy.txt")); err != nil {
		t.Fatal("the second slice didn't start from the first")
	}

	// The last merged, the parent's own builder starts.
	for _, sl := range slices[1:] {
		s.board.Update(sl.ID, func(x *store.Ticket) error { x.Stage = "merged"; return nil })
	}
	s.startSlices(s.ticketViews())
	if parent, _ = s.board.Get(parent.ID); parent.Sessions[roleBuilder] == "" {
		t.Fatalf("all slices merged, nobody brings them together: %+v", parent)
	}
}

// TestSlicingUndoneBackInPlan: sent back to Plan, a sliced ticket loses the
// slices not yet merged, a started one's worktree and branch too; a merged one
// stays, its work in the branch, and isn't taken for a part after.
func TestSlicingUndoneBackInPlan(t *testing.T) {
	r := newTrunkRepo(t)
	s := r.s
	parent := r.ticketOn("services", "plan", "", "")
	s.board.Update(parent.ID, func(x *store.Ticket) error { x.Sessions = map[string]string{rolePlanner: plannerID}; return nil })
	s.board.SaveDoc(parent.ID, "plan", "## Slices\n### 1. Deploy\nA.\n\n### 2. Restart\nB.\n\n### 3. Roll back\nC.\n")
	if _, err := s.sliceUp(parent.ID); err != nil {
		t.Fatal(err)
	}
	kids := s.slicesOf(parent)
	s.board.Update(kids[0].ID, func(x *store.Ticket) error { x.Stage = "merged"; return nil })
	s.startSlices(s.ticketViews())
	second, _ := s.board.Get(kids[1].ID)
	if second.Worktree == "" {
		t.Fatal("the second slice didn't start")
	}

	s.moveTicket(parent.ID, "plan", "") // telling the absent planner fails; the move stands
	parent, _ = s.board.Get(parent.ID)
	left := s.slicesOf(parent)
	if parent.Stage != "plan" || parent.Sliced || len(left) != 1 || left[0].ID != kids[0].ID {
		t.Fatalf("unsliced: %+v\nslices left: %+v", parent, left)
	}
	if _, err := os.Stat(second.Worktree); err == nil {
		t.Fatal("the started slice's worktree is left")
	}
	if r.git(r.s.repo.Root, "branch", "--list", second.Branch) != "" {
		t.Fatal("the started slice's branch is left")
	}
	if s.hasChildren(parent.ID) {
		t.Fatal("the merged slice counts as a part")
	}
}

// TestSplitUndoneInScope: an approved split is undone while no part is merged,
// merging or has a pull request open; its parts go, with what they hold.
func TestSplitUndoneInScope(t *testing.T) {
	r := newTrunkRepo(t)
	s := r.s
	parent, _ := s.board.Add(store.Ticket{Title: "Workspaces", Stage: "scope", Split: true, Sessions: map[string]string{roleScope: "scoper"}})
	one, _ := s.board.Add(store.Ticket{Title: "Volumes", Parent: parent.ID, Stage: "build", Sliced: true})
	slice, _ := s.board.Add(store.Ticket{Title: "Attach", Parent: one.ID, Slice: 1, Stage: "build"})
	two, _ := s.board.Add(store.Ticket{Title: "Quotas", Parent: parent.ID, Stage: "plan", After: []string{one.ID}})

	for _, c := range []func(x *store.Ticket){
		func(x *store.Ticket) { x.Stage = "merged" },
		func(x *store.Ticket) { x.Merging = true },
		func(x *store.Ticket) { x.PR = 7 },
	} {
		s.board.Update(two.ID, func(x *store.Ticket) error { c(x); return nil })
		if _, err := s.moveTicket(parent.ID, "scope", ""); err == nil {
			t.Fatal("undid a split with a part merged, merging or in a pull request")
		}
		s.board.Update(two.ID, func(x *store.Ticket) error { x.Stage, x.Merging, x.PR = "plan", false, 0; return nil })
	}

	s.moveTicket(parent.ID, "scope", "")
	if parent, _ = s.board.Get(parent.ID); parent.Split || parent.Stage != "scope" {
		t.Fatalf("still split: %+v", parent)
	}
	for _, id := range []string{one.ID, slice.ID, two.ID} {
		if _, err := s.board.Get(id); err == nil {
			t.Fatalf("%s is left", id)
		}
	}
}

// TestASliceAsksItsPlansPlanner: a slice's builder asks the planner of the
// plan it comes from, whose revised plan reaches the slices not yet merged,
// keeping their numbers, and whose answer goes back to that builder.
func TestASliceAsksItsPlansPlanner(t *testing.T) {
	s := boardServer(t)
	plan := func(two, three string) string {
		return "## Slices\n### 1. Deploy\nTables.\n\n### 2. Restart\n" + two + "\n\n### 3. " + three + "\nTen.\n"
	}
	parent, _ := s.board.Add(store.Ticket{Title: "Services"})
	parent, _ = s.board.Update(parent.ID, func(x *store.Ticket) error {
		x.Stage, x.Sliced, x.Sessions = "build", true, map[string]string{rolePlanner: plannerID}
		return nil
	})
	s.board.SaveDoc(parent.ID, "plan", plan("On the loop.", "Roll back"))
	var kids []store.Ticket
	for n, stage := range []string{"merged", "build", "build"} {
		k, _ := s.board.Add(store.Ticket{Title: "slice", Parent: parent.ID, Slice: n + 1, Stage: stage})
		sec := parseSlices(plan("On the loop.", "Roll back"))[n]
		s.board.SaveDoc(k.ID, "ticket", sec.Body)
		s.board.SaveDoc(k.ID, "plan", plan("On the loop.", "Roll back"))
		kids = append(kids, k)
	}
	s.board.Update(kids[1].ID, func(x *store.Ticket) error { x.Sessions = map[string]string{roleBuilder: builderID}; return nil })

	say(t, s, kids[1].ID, roleBuilder, "ask", "There is no loop any more")
	if k, _ := s.board.Get(kids[1].ID); k.Question == nil || k.Stage != "build" || !strings.Contains(k.Status, parent.ID) {
		t.Fatalf("the slice's question: %+v", k)
	}

	if _, err := s.report(parent.ID, agentReport{Role: rolePlanner, Verb: "write", Args: []string{"plan"}, Body: "## Slices\n### 1. Deploy\nTables.\n\n### 2. Restart\nOn reports.\n"}); err == nil {
		t.Fatal("a plan dropping a slice that is a ticket was saved")
	}
	revised := plan("On reports.", "Roll back to any")
	if _, err := s.report(parent.ID, agentReport{Role: rolePlanner, Verb: "write", Args: []string{"plan"}, Body: revised}); err != nil {
		t.Fatal(err)
	}
	if doc, _ := s.board.Doc(kids[0].ID, "plan"); doc == revised {
		t.Error("a merged slice's plan changed")
	}
	if doc, _ := s.board.Doc(kids[1].ID, "ticket"); !strings.Contains(doc, "On reports.") {
		t.Errorf("the asking slice's ticket: %q", doc)
	}
	if doc, _ := s.board.Doc(kids[2].ID, "plan"); doc != revised {
		t.Error("a slice still to build kept the old plan")
	}
	if k, _ := s.board.Get(kids[2].ID); k.Title != "Roll back to any" {
		t.Errorf("a renamed slice: %q", k.Title)
	}

	if _, err := s.report(kids[2].ID, agentReport{Role: rolePlanner, Verb: "answer", Args: []string{"x"}, Flag: "you", By: "CAS-999"}); err == nil {
		t.Error("a planner answered for another plan's slice")
	}
	if _, err := s.report(kids[1].ID, agentReport{Role: rolePlanner, Verb: "answer", Args: []string{"Decide on reports"}, Flag: "you", By: parent.ID}); err != nil && !strings.Contains(err.Error(), "session") {
		t.Fatal(err)
	}
	if k, _ := s.board.Get(kids[1].ID); k.Question != nil || len(k.Answered) != 1 || k.Stage != "build" || k.Status != "" {
		t.Fatalf("the answered slice: %+v", k)
	}

	if !docOpen(parent, "plan") || docOpen(parent, "ticket") {
		t.Error("the reader can't comment on a sliced plan while its slices build")
	}
	parent.Sessions[roleBuilder] = builderID
	if docOpen(parent, "plan") {
		t.Error("the plan takes comments once the slices are being brought together")
	}
}

// TestARoundsReviewersWorkSideBySide: each focus has its own reviewer; the
// round moves on only once all are done, each rechecks only its own findings,
// and the lead writes the guide.
func TestARoundsReviewersWorkSideBySide(t *testing.T) {
	s := boardServer(t)
	const quality, tests = "00000000-0000-0000-0000-0000000000q1", "00000000-0000-0000-0000-0000000000t1"
	tk, _ := s.board.Add(store.Ticket{Title: "Services"})
	tk, _ = s.board.Update(tk.ID, func(x *store.Ticket) error {
		x.Stage, x.Worktree, x.Branch = "build", t.TempDir(), "services"
		x.Sessions = map[string]string{roleBuilder: builderID, roleReviewer: reviewerID, "reviewer:quality": quality, "reviewer:tests": tests}
		x.Rounds = []store.Round{{Phase: "review", Session: reviewerID, Reviews: []store.Review{
			{Focus: "correctness", Session: reviewerID}, {Focus: "quality", Session: quality}, {Focus: "tests", Session: tests},
		}}}
		return nil
	})
	phase := func() string { got, _ := s.board.Get(tk.ID); return lastRound(got).Phase }

	say(t, s, tk.ID, "reviewer:quality", "finding", "duplicated parsing")
	s.board.SaveDoc(tk.ID, "plan", "Parse once, in the loader.")
	show := func(role string, args ...string) string {
		out, _ := s.showTicket(tk.ID, role, args)
		return out
	}
	if strings.Contains(show(roleReviewer), "duplicated parsing") || !strings.Contains(show("reviewer:quality"), "duplicated parsing") {
		t.Fatal("mid-round, a reviewer sees another's findings, or not its own")
	}
	if strings.Contains(show("reviewer:tests"), "Parse once") || strings.Contains(show("reviewer:tests", "plan"), "Parse once") || !strings.Contains(show(roleReviewer), "Parse once") {
		t.Fatal("the plan should be hidden from the test reviewer alone")
	}
	say(t, s, tk.ID, roleReviewer, "ready")
	say(t, s, tk.ID, "reviewer:tests", "ready")
	if phase() != "review" {
		t.Fatal("the round moved on before every reviewer was done")
	}
	say(t, s, tk.ID, "reviewer:quality", "ready")
	got, _ := s.board.Get(tk.ID)
	if r := lastRound(got); r.Phase != "fix" || r.Findings[0].By != "quality" {
		t.Fatalf("all done, with a finding: %+v", r)
	}

	say(t, s, tk.ID, roleBuilder, "verdict", "F1", "fixed", "shared it")
	say(t, s, tk.ID, roleBuilder, "ready")
	got, _ = s.board.Get(tk.ID)
	if r := lastRound(got); r.Phase != "recheck" || !r.Reviews[0].Done || r.Reviews[1].Done || !r.Reviews[2].Done {
		t.Fatalf("only the quality reviewer has a recheck to do: %+v", r.Reviews)
	}
	if _, err := s.report(tk.ID, agentReport{Role: roleReviewer, Verb: "recheck", Args: []string{"F1", "holds"}}); err == nil {
		t.Fatal("the lead rechecked another reviewer's finding")
	}
	say(t, s, tk.ID, "reviewer:quality", "recheck", "F1", "holds", "ok")
	say(t, s, tk.ID, "reviewer:quality", "ready")
	if got, _ := s.board.Get(tk.ID); phase() != "done" || got.Stage != "review" {
		t.Fatalf("every finding holding, the round is at %s in %s", phase(), got.Stage)
	}
}

// TestACatchUpKeepsTheReadersWalkthrough: a check of what the trunk brought in
// has the walkthrough the reader asked for brought up to date; without one,
// the round goes straight to the reader.
func TestACatchUpKeepsTheReadersWalkthrough(t *testing.T) {
	s := boardServer(t)
	for _, had := range []bool{true, false} {
		tk, _ := s.board.Add(store.Ticket{Title: "Services"})
		tk, _ = s.board.Update(tk.ID, func(x *store.Ticket) error {
			x.Stage, x.Worktree, x.Branch = "build", t.TempDir(), "services"
			x.Sessions = map[string]string{roleReviewer: reviewerID}
			x.Rounds = []store.Round{{Phase: "done"}, {Kind: "main", Phase: "review", Session: reviewerID}}
			if had {
				x.GuideRound = 1
			}
			return nil
		})
		s.board.SaveDoc(tk.ID, "guide", `{"steps":[]}`)
		say(t, s, tk.ID, roleReviewer, "ready")
		got, _ := s.board.Get(tk.ID)
		if want := map[bool]string{true: "guide", false: "done"}[had]; lastRound(got).Phase != want {
			t.Fatalf("caught up, with a walkthrough %v: the round is at %s", had, lastRound(got).Phase)
		}
	}
}

// TestAFixFailingTwiceIsTheReaders: a finding whose fix fails its recheck a
// second time ends the round; the ticket comes to the reader to decide.
// TestMergedTicketsArchiveThemselves: a merged ticket goes to Archived once it
// is the repository's days old, unless its follow-ups are undecided; 0 days
// keeps them all.
func TestMergedTicketsArchiveThemselves(t *testing.T) {
	s := boardServer(t)
	add := func(title string, suggest bool) string {
		tk, _ := s.board.Add(store.Ticket{Title: title, Stage: "merged"})
		s.board.Update(tk.ID, func(x *store.Ticket) error {
			if suggest {
				x.Suggestions = []store.Suggestion{{ID: "S1", Title: "later"}}
			}
			return nil
		})
		return tk.ID
	}
	old, undecided := add("old", false), add("undecided", true)
	archived := func(id string) bool { tk, _ := s.board.Get(id); return tk.Archived }

	s.archiveMerged(time.Now().Add(13 * 24 * time.Hour))
	if archived(old) {
		t.Fatal("archived before its days were up")
	}
	s.prefs.Set(archiveAfterPref, json.RawMessage("0"), nil)
	s.archiveMerged(time.Now().Add(100 * 24 * time.Hour))
	if archived(old) {
		t.Fatal("archived with archiving off")
	}
	s.prefs.Set(archiveAfterPref, json.RawMessage("14"), nil)
	s.archiveMerged(time.Now().Add(15 * 24 * time.Hour))
	if !archived(old) || archived(undecided) {
		t.Fatalf("after 15 days: old %v, undecided %v", archived(old), archived(undecided))
	}
}

// TestATicketStartsOver: started over, a ticket is back in the Inbox with only
// the reader's own left, its parts and their slices gone, and what waited for
// or came from a part now does so of it. A part, or a merged ticket, can't.
func TestATicketStartsOver(t *testing.T) {
	s := boardServer(t)
	tk, _ := s.board.Add(store.Ticket{Title: "Services", Request: "run them", Labels: []string{"Service"}, Priority: "high"})
	s.board.Update(tk.ID, func(x *store.Ticket) error {
		x.Stage, x.Started, x.Ready, x.Split, x.Status = "scope", "scope", true, true, "Split into parts"
		x.Sessions = map[string]string{"scope": plannerID}
		x.Answered = []store.Question{{Text: "which?", Answer: "this"}}
		return nil
	})
	s.board.SaveDoc(tk.ID, "ticket", "## Problem\n")
	img, _ := s.board.AddImage(tk.ID, "image/png", []byte("png"))
	part, _ := s.board.Add(store.Ticket{Title: "part", Parent: tk.ID, Stage: "plan"})
	slice, _ := s.board.Add(store.Ticket{Title: "slice", Parent: part.ID, Slice: 1, Stage: "build"})
	waits, _ := s.board.Add(store.Ticket{Title: "waits", After: []string{part.ID}})
	follow, _ := s.board.Add(store.Ticket{Title: "follows", From: slice.ID})

	if _, err := s.startOver(part.ID); err == nil {
		t.Fatal("a part started over on its own")
	}
	s.board.Update(slice.ID, func(x *store.Ticket) error { x.Worktree = t.TempDir(); return nil })
	if _, err := s.startOver(tk.ID); err == nil {
		t.Fatal("started over though a worktree couldn't be removed")
	}
	if _, err := s.board.Get(part.ID); err != nil {
		t.Fatal("a failed start over deleted a part")
	}
	if w, _ := s.board.Get(waits.ID); !slices.Equal(w.After, []string{part.ID}) {
		t.Fatalf("a failed start over moved what waits on: %v", w.After)
	}
	s.board.Update(slice.ID, func(x *store.Ticket) error { x.Worktree = ""; return nil })
	got, err := s.startOver(tk.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.Stage != "inbox" || got.Started != "inbox" || got.Ready || got.Split || got.Status != "" || got.Sessions != nil || got.Answered != nil {
		t.Fatalf("progress left: %+v", got)
	}
	if got.Title != "Services" || got.Request != "run them" || got.Priority != "high" || len(got.Labels) != 1 || len(got.Images) != 1 {
		t.Fatalf("the reader's own lost: %+v", got)
	}
	if doc, _ := s.board.Doc(tk.ID, "ticket"); doc != "" {
		t.Fatal("its ticket document is still there")
	}
	if _, err := os.Stat(s.board.ImagePath(tk.ID, img)); err != nil {
		t.Fatalf("its image went: %v", err)
	}
	for _, id := range []string{part.ID, slice.ID} {
		if _, err := s.board.Get(id); err == nil {
			t.Fatalf("%s is still on the board", id)
		}
	}
	if w, _ := s.board.Get(waits.ID); !slices.Equal(w.After, []string{tk.ID}) {
		t.Fatalf("what waited for the part waits for %v", w.After)
	}
	if f, _ := s.board.Get(follow.ID); f.From != tk.ID {
		t.Fatalf("what came from the slice came from %q", f.From)
	}

	s.board.Update(tk.ID, func(x *store.Ticket) error { x.Stage = "merged"; return nil })
	if _, err := s.startOver(tk.ID); err == nil {
		t.Fatal("a merged ticket started over")
	}
}

// TestATaskIsDoneByHand: a task stays out of the agents' stages, is started
// and finished by the reader, releases what waits for it once done, has a
// document the reader and its agent write, and is reminded of once when due.
func TestATaskIsDoneByHand(t *testing.T) {
	s := boardServer(t)
	center := notify.New(func() time.Duration { return time.Hour })
	s.notices = center.Folder("", "folder")
	tk, err := s.board.Add(store.Ticket{Title: "Apply for the grant", Task: true, Due: "2026-12-20"})
	if err != nil {
		t.Fatal(err)
	}
	waits, _ := s.board.Add(store.Ticket{Title: "Spend it", After: []string{tk.ID}})
	if _, err := s.board.Add(store.Ticket{Title: "Bad", Task: true, Due: "next week"}); err == nil {
		t.Fatal("a due that isn't a day")
	}
	if _, err := s.moveTicket(tk.ID, "scope", ""); err == nil {
		t.Fatal("a task went to Scope")
	}
	patch := func(body string) int {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest("PATCH", "/api/board/"+tk.ID, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Host = "127.0.0.1"
		s.Handler("").ServeHTTP(rec, req)
		return rec.Code
	}
	if code := patch(`{"doing":true,"doc":"# Draft\n"}`); code != 200 {
		t.Fatalf("starting it: %d", code)
	}
	if got, _ := s.board.Get(tk.ID); !got.Doing {
		t.Fatal("not doing")
	}
	if doc, _ := s.board.Doc(tk.ID, "ticket"); doc != "# Draft\n" {
		t.Fatalf("its document: %q", doc)
	}
	s.board.Update(tk.ID, func(x *store.Ticket) error { x.Chats = []string{plannerID}; return nil })
	if _, err := s.report(tk.ID, agentReport{Role: roleChat, Verb: "write", Args: []string{"ticket"}, Body: "# Draft\n\nMore.\n"}); err != nil {
		t.Fatal(err)
	}
	if code := patch(`{"checklist":[{"text":"Budget"},{"text":"  "},{"text":"Letters","done":true}]}`); code != 200 {
		t.Fatalf("its checklist: %d", code)
	}
	if got, _ := s.board.Get(tk.ID); len(got.Checklist) != 2 || !got.Checklist[1].Done {
		t.Fatalf("checklist kept: %+v", got.Checklist)
	}
	if _, err := s.report(tk.ID, agentReport{Role: roleChat, Verb: "checklist", Body: "Steps:\n- [x] Budget\n- [ ] Letters\n* [X] Description\n"}); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.board.Get(tk.ID); len(got.Checklist) != 3 || !got.Checklist[0].Done || got.Checklist[1].Done || got.Checklist[2].Text != "Description" {
		t.Fatalf("the agent's checklist: %+v", got.Checklist)
	}
	if _, err := s.board.Update(waits.ID, func(x *store.Ticket) error { x.Checklist = []store.CheckItem{{Text: "x"}}; return nil }); err == nil {
		t.Fatal("a ticket that isn't a task took a checklist")
	}
	if out, _ := s.showTicket(tk.ID, roleChat, nil); !strings.Contains(out, "More.") || !strings.Contains(out, "Due: 2026-12-20") || !strings.Contains(out, "- [ ] Letters") {
		t.Fatalf("shown: %s", out)
	}

	now := time.Date(2026, 12, 18, 9, 0, 0, 0, time.Local)
	s.remindDue(now)
	s.remindDue(now.AddDate(0, 0, 1))
	s.remindDue(now.AddDate(0, 0, 1))
	if n := len(center.Notices()); n != 1 || center.Notices()[0].Ticket != tk.ID {
		t.Fatalf("reminders: %+v", center.Notices())
	}

	if _, err := s.moveTicket(tk.ID, "merged", ""); err != nil {
		t.Fatal(err)
	}
	byID := map[string]*store.Ticket{}
	for _, x := range s.board.List() {
		byID[x.ID] = &x
	}
	if got, _ := s.board.Get(tk.ID); got.Doing || got.Stage != "merged" {
		t.Fatalf("done: %+v", got)
	}
	if w, _ := s.board.Get(waits.ID); len(waitsOn(w, byID)) != 0 {
		t.Fatal("what waited for the task still waits")
	}
}

// TestAnAgentOpenedOnATicket knows its ticket and can read it, but can't move
// it on; it goes when the ticket starts over.
func TestAnAgentOpenedOnATicket(t *testing.T) {
	s := boardServer(t)
	tk, _ := s.board.Add(store.Ticket{Title: "Services"})
	s.board.Update(tk.ID, func(x *store.Ticket) error { x.Stage, x.Started = "scope", "scope"; return nil })
	s.user.Set("newModel", json.RawMessage(`{"":{"model":"opus","effort":"high","mode":"auto"}}`), nil)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/api/board/"+tk.ID+"/chats", strings.NewReader("{}"))
	req.Header.Set("Content-Type", "application/json")
	req.Host = "127.0.0.1"
	s.Handler("").ServeHTTP(rec, req)
	var opened struct{ ID string }
	if json.Unmarshal(rec.Body.Bytes(), &opened); rec.Code != 200 || opened.ID == "" {
		t.Fatalf("opening one: %d %s", rec.Code, rec.Body)
	}
	if got, _ := s.board.Get(tk.ID); !slices.Equal(got.Chats, []string{opened.ID}) {
		t.Fatalf("its agents: %v", got.Chats)
	}
	if !strings.Contains(s.chatNote(opened.ID), tk.ID) || s.chatNote(builderID) != "" {
		t.Fatal("what it is told of its ticket")
	}
	if env := strings.Join(s.boardEnv(opened.ID), " "); !strings.Contains(env, "DV_ROLE="+roleChat) || !strings.Contains(env, "DV_TICKET="+tk.ID) {
		t.Fatalf("its env: %s", env)
	}
	if m, e := s.agent.Picked(opened.ID); m != "opus" || e != "high" {
		t.Fatalf("it starts on %q %q, not the last pick", m, e)
	}
	other, _ := s.board.Add(store.Ticket{Title: "Workers"})
	for _, args := range [][]string{nil, {tk.ID}, {strings.ToLower(tk.ID)}} {
		if out, err := s.report(tk.ID, agentReport{Role: roleChat, Verb: "show", Args: args}); err != nil || !strings.Contains(out, "Services") {
			t.Fatalf("show %v: %v %q", args, err, out)
		}
	}
	if out, _ := s.report(tk.ID, agentReport{Role: roleChat, Verb: "show", Args: []string{other.ID}}); !strings.Contains(out, "Workers") {
		t.Fatalf("show of another ticket: %q", out)
	}
	if _, err := s.report(tk.ID, agentReport{Role: roleChat, Verb: "show", Args: []string{"plans"}}); err == nil {
		t.Fatal("show of a part it doesn't have printed nothing, without an error")
	}
	if _, err := s.report(tk.ID, agentReport{Role: roleChat, Verb: "status", Args: []string{"x"}}); err == nil {
		t.Fatal("it moved the ticket's status")
	}
	remove := func(sid string) int {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest("DELETE", "/api/board/"+tk.ID+"/chats/"+sid, nil)
		req.Host = "127.0.0.1"
		s.Handler("").ServeHTTP(rec, req)
		return rec.Code
	}
	if code := remove(builderID); code == 200 {
		t.Fatal("removed an agent the ticket doesn't have")
	}
	if code := remove(opened.ID); code != 200 {
		t.Fatalf("removing it: %d", code)
	}
	if got, _ := s.board.Get(tk.ID); len(got.Chats) != 0 || s.chatNote(opened.ID) != "" {
		t.Fatalf("removed, it is still the ticket's: %v", got.Chats)
	}
	s.board.Update(tk.ID, func(x *store.Ticket) error { x.Chats = []string{opened.ID}; return nil })
	if got, _ := s.startOver(tk.ID); got.Chats != nil {
		t.Fatalf("started over, it kept %v", got.Chats)
	}
}

func TestAFixFailingTwiceIsTheReaders(t *testing.T) {
	s := boardServer(t)
	tk, _ := s.board.Add(store.Ticket{Title: "Services"})
	tk, _ = s.board.Update(tk.ID, func(x *store.Ticket) error {
		x.Stage, x.Worktree, x.Branch = "build", t.TempDir(), "services"
		x.Sessions = map[string]string{roleBuilder: builderID, roleReviewer: reviewerID}
		x.Rounds = []store.Round{{Phase: "review", Session: reviewerID, Reviews: []store.Review{{Focus: "correctness", Session: reviewerID}}}}
		return nil
	})
	say(t, s, tk.ID, roleReviewer, "finding", "the lock is taken twice")
	say(t, s, tk.ID, roleReviewer, "ready")
	for try := 1; try <= 2; try++ {
		say(t, s, tk.ID, roleBuilder, "verdict", "F1", "fixed", "take it once")
		say(t, s, tk.ID, roleBuilder, "ready")
		say(t, s, tk.ID, roleReviewer, "recheck", "F1", "fails", "still taken twice on retry")
		say(t, s, tk.ID, roleReviewer, "ready")
		got, _ := s.board.Get(tk.ID)
		if try == 1 && (got.Stage != "build" || lastRound(got).Phase != "fix") {
			t.Fatalf("one failed recheck goes back to the builder: %+v", lastRound(got))
		}
		if try == 2 && (got.Stage != "review" || lastRound(got).Phase != "done" || !strings.Contains(got.Problem, "F1")) {
			t.Fatalf("two failed rechecks of one finding: %+v", got)
		}
	}
	if !strings.Contains(fixPrompt(store.Round{}), "dv ticket ask") {
		t.Error("the builder isn't told to ask about a finding that is the plan's")
	}
}

// TestRepositoryReviewsJoinTheBuiltInOnes: a review added in Settings is
// offered and, on by default, runs on a ticket that picked none; one deleted
// since a ticket picked it is dropped from that ticket's next round.
func TestRepositoryReviewsJoinTheBuiltInOnes(t *testing.T) {
	s := boardServer(t)
	s.prefs.Set(reviewsPref, json.RawMessage(`[
		{"key":"a11y","name":"Accessibility","prompt":"labels, focus order, contrast","on":true},
		{"key":"perf","name":"Performance","prompt":"hot paths","on":false},
		{"key":"quality","name":"Shadows a built-in","prompt":"x","on":true},
		{"key":"Bad Key","name":"Bad","prompt":"x","on":true}
	]`), nil)
	var keys []string
	for _, k := range s.reviewKinds() {
		keys = append(keys, k.Key)
	}
	if want := []string{"correctness", "quality", "tests", "a11y", "perf"}; !slices.Equal(keys, want) {
		t.Fatalf("offered %v, want %v", keys, want)
	}
	tk, _ := s.board.Add(store.Ticket{Title: "Forms"})
	tk, _ = s.board.Update(tk.ID, func(x *store.Ticket) error {
		x.Stage, x.Worktree, x.Branch = "build", t.TempDir(), "forms"
		return nil
	})
	focuses := func() []string {
		t.Helper()
		got, _ := s.board.Get(tk.ID)
		var f []string
		for _, v := range lastRound(got).Reviews {
			f = append(f, v.Focus)
		}
		return f
	}
	tk, _ = s.startRound(tk, "", store.Round{})
	if got := focuses(); !slices.Equal(got, []string{"correctness", "quality", "tests", "a11y"}) {
		t.Fatalf("a ticket that picked none ran %v", got)
	}
	tk, _ = s.board.Update(tk.ID, func(x *store.Ticket) error { x.Templates = []string{"perf", "gone"}; return nil })
	tk, _ = s.startRound(tk, "", store.Round{})
	if got := focuses(); !slices.Equal(got, []string{"perf"}) {
		t.Fatalf("a ticket that picked perf and a deleted review ran %v", got)
	}
	if p := reviewPrompt(prompts{}, tk, "main", s.reviewKinds()[3], nil, true); !strings.Contains(p, "Accessibility: labels, focus order, contrast") {
		t.Fatalf("the reviewer isn't told its review: %s", p)
	}

	// A review on a model of its own; the lead, who writes the walkthrough,
	// is one on the round's.
	s.prefs.Set(reviewModelsPref, json.RawMessage(`{"correctness":{"model":"haiku","effort":"low"}}`), nil)
	tk, _ = s.board.Update(tk.ID, func(x *store.Ticket) error { x.Templates = nil; return nil })
	tk, _ = s.startRound(tk, "", store.Round{})
	got, _ := s.board.Get(tk.ID)
	rs := lastRound(got).Reviews
	if rs[0].Focus != "quality" || rs[0].Fixed {
		t.Fatalf("the lead is %+v", rs[0])
	}
	i := slices.IndexFunc(rs, func(v store.Review) bool { return v.Focus == "correctness" })
	if i < 0 || !rs[i].Fixed || rs[i].Model != "haiku" || rs[i].Effort != "low" {
		t.Fatalf("the fixed review: %+v", rs)
	}
}

// TestATicketSetToMergeOnItsOwn merges once its review is clean; sent back, it
// waits for the reader again, and a slice can't be set to.
func TestATicketSetToMergeOnItsOwn(t *testing.T) {
	r := newTrunkRepo(t)
	fakeGH(t)
	tk := r.ticketOn("rename", "build", "rename.txt", "renamed\n")
	guide := `{"steps":[{"part":"internals","title":"x","file":"rename.txt","start":1,"end":1,"say":"x"}]}`
	patch := func(id, body string) int {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest("PATCH", "/api/board/"+id, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Host = "127.0.0.1"
		r.s.Handler("").ServeHTTP(rec, req)
		return rec.Code
	}
	if code := patch(tk.ID, `{"autoMerge":true}`); code != 200 {
		t.Fatalf("setting it: %d", code)
	}
	got, _ := r.s.board.Update(tk.ID, func(x *store.Ticket) error {
		x.Rounds = []store.Round{{Phase: "guide", Reviews: []store.Review{{Focus: "correctness"}}}}
		return nil
	})
	if _, err := r.s.saveGuide(got, guide); err != nil {
		t.Fatal(err)
	}
	if got, _ = r.s.board.Get(tk.ID); !got.Merging || got.Stage != "review" || got.PR != 7 {
		t.Fatalf("a ticket set to merge on its own, after a clean review: %+v", got)
	}

	r.s.moveTicket(tk.ID, "build", "not yet") // telling the absent builder fails; the move stands
	if got, _ = r.s.board.Get(tk.ID); got.AutoMerge || got.Merging {
		t.Fatalf("sent back, it still merges on its own: %+v", got)
	}

	slice, _ := r.s.board.Add(store.Ticket{Title: "Part", Parent: tk.ID, Slice: 1})
	if code := patch(slice.ID, `{"autoMerge":true}`); code == 200 {
		t.Fatal("a slice was set to merge on its own")
	}
}

// TestFailedCIOnAnApprovedBranchGoesToItsBuilder: the builder fixes it, twice
// at most; a clean review of the fix lets the approval stand.
func TestFailedCIOnAnApprovedBranchGoesToItsBuilder(t *testing.T) {
	r := newTrunkRepo(t)
	fakeGH(t, `{"number":7,"state":"OPEN","statusCheckRollup":[{"status":"COMPLETED","conclusion":"FAILURE"}]}`)
	s := r.s
	tk := r.ticketOn("feature", "review", "feature.txt", "new\n")
	approved := func() {
		s.board.Update(tk.ID, func(x *store.Ticket) error { x.Stage, x.Merging, x.PR = "review", true, 7; return nil })
	}
	approved()

	// Telling the absent builder fails here; the ticket moves all the same.
	s.followPRs()
	got, _ := s.board.Get(tk.ID)
	if got.Stage != "build" || got.Merging || !got.FixingCI || got.CIFixes != 1 {
		t.Fatalf("CI failed on an approved branch: %+v", got)
	}

	// The fix reviewed with nothing found: the approval stands.
	s.board.Update(tk.ID, func(x *store.Ticket) error {
		x.Rounds = []store.Round{{Phase: "guide", Reviews: []store.Review{{Focus: "correctness"}}}}
		return nil
	})
	got, _ = s.board.Get(tk.ID)
	if _, err := s.saveGuide(got, `{"steps":[{"part":"internals","title":"x","file":"feature.txt","start":1,"end":1,"say":"x"}]}`); err != nil {
		t.Fatal(err)
	}
	if got, _ = s.board.Get(tk.ID); !got.Merging || got.FixingCI {
		t.Fatalf("a clean review of the CI fix: %+v", got)
	}

	// The second failure goes to the builder too; the third is the reader's.
	s.followPRs()
	approved()
	s.followPRs()
	if got, _ = s.board.Get(tk.ID); got.Stage != "review" || got.Merging || got.Problem == "" || got.CIFixes != 2 {
		t.Fatalf("CI failing again after two fixes: %+v", got)
	}
}

// TestFailedCINotTheBranchsIsRerun: the builder re-runs it with the approval
// standing, the failure it replaced isn't taken for a new one, and the reader
// re-runs it as they approve.
func TestFailedCINotTheBranchsIsRerun(t *testing.T) {
	r := newTrunkRepo(t)
	reruns := fakeGH(t, `{"number":7,"state":"OPEN","statusCheckRollup":[{"status":"COMPLETED","conclusion":"FAILURE","detailsUrl":"https://github.com/o/r/actions/runs/41/job/1"}]}`)
	s := r.s
	tk := r.ticketOn("feature", "review", "feature.txt", "new\n")
	head := s.headOf(tk)
	s.board.Update(tk.ID, func(x *store.Ticket) error {
		x.Merging, x.PR, x.HandedAt = true, 7, head
		x.Sessions = map[string]string{roleBuilder: builderID}
		return nil
	})
	s.followPRs()
	if got, _ := s.board.Get(tk.ID); !got.FixingCI {
		t.Fatalf("CI failed on an approved branch: %+v", got)
	}

	if _, err := s.report(tk.ID, agentReport{Role: roleBuilder, Verb: "rerun"}); err == nil {
		t.Fatal("re-ran with no reason given")
	}
	if _, err := s.report(tk.ID, agentReport{Role: roleBuilder, Verb: "rerun", Args: []string{"the runner was preempted"}}); err != nil {
		t.Fatal(err)
	}
	got, _ := s.board.Get(tk.ID)
	if got.Stage != "review" || !got.Merging || got.FixingCI || got.CIFixes != 1 {
		t.Fatalf("after the builder's re-run: %+v", got)
	}
	if b, _ := os.ReadFile(reruns); string(b) != "41 --failed\n" {
		t.Fatalf("re-ran %q", b)
	}
	s.followPRs()
	if got, _ := s.board.Get(tk.ID); !got.Merging || got.FixingCI || got.CIFixes != 1 {
		t.Fatalf("the failure a re-run replaced was taken for a new one: %+v", got)
	}

	// Its approval lapsed, the reader re-runs it as they approve.
	s.board.Update(tk.ID, func(x *store.Ticket) error { x.Merging, x.RerunAt = false, time.Time{}; return nil })
	rec := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/api/board/"+tk.ID+"/rerun", strings.NewReader(`{"approve":true}`))
	req.Header.Set("Content-Type", "application/json")
	req.Host = "127.0.0.1"
	s.Handler("").ServeHTTP(rec, req)
	if got, _ := s.board.Get(tk.ID); rec.Code != 200 || !got.Merging || got.CIFixes != 0 {
		t.Fatalf("the reader's re-run: %d %s %+v", rec.Code, rec.Body, got)
	}
	if b, _ := os.ReadFile(reruns); strings.Count(string(b), "41") != 2 {
		t.Fatalf("re-ran %q", b)
	}
}

// TestUpNextIsTheInboxOnes: a ticket keeps its Up next place out of the
// Inbox, but only those still in it are up next.
func TestUpNextIsTheInboxOnes(t *testing.T) {
	s := boardServer(t)
	a, _ := s.board.Add(store.Ticket{Title: "a"})
	b, _ := s.board.Add(store.Ticket{Title: "b"})
	c, _ := s.board.Add(store.Ticket{Title: "c"})
	s.board.Update(b.ID, func(x *store.Ticket) error { x.Stage = "plan"; return nil })
	ids, _ := json.Marshal([]string{c.ID, b.ID, "GONE-1", a.ID})
	if err := s.prefs.Set(upNextPref, ids, nil); err != nil {
		t.Fatal(err)
	}
	if got := s.upNext(); !slices.Equal(got, []string{c.ID, a.ID}) {
		t.Fatalf("up next %v", got)
	}
}

func TestReviewRoundGoesBackAndForthUntilEveryFindingHolds(t *testing.T) {
	s := boardServer(t)
	tk, _ := s.board.Add(store.Ticket{Title: "Pin the exit code"})
	s.board.Update(tk.ID, func(x *store.Ticket) error {
		x.Stage, x.Worktree, x.Branch = "build", t.TempDir(), "b"
		x.Sessions = map[string]string{roleBuilder: builderID, roleReviewer: reviewerID}
		x.Rounds = []store.Round{{Templates: []string{"correctness", "quality", "tests"}, Phase: "review", Session: reviewerID}}
		return nil
	})
	round := func() store.Round {
		got, _ := s.board.Get(tk.ID)
		return got.Rounds[len(got.Rounds)-1]
	}

	if _, err := s.report(tk.ID, agentReport{Role: roleBuilder, Verb: "verdict", Args: []string{"F1", "fixed"}}); err == nil {
		t.Fatal("the builder gave a verdict while the reviewer was reviewing")
	}
	say(t, s, tk.ID, roleReviewer, "finding", "a cancelled task reports failed")
	say(t, s, tk.ID, roleReviewer, "finding", "the name hides a fallback")
	say(t, s, tk.ID, roleReviewer, "ready")
	if r := round(); r.Phase != "fix" || len(r.Findings) != 2 {
		t.Fatalf("after the review: %+v", r)
	}

	say(t, s, tk.ID, roleBuilder, "verdict", "F1", "fixed", "reports cancelled now")
	if _, err := s.report(tk.ID, agentReport{Role: roleBuilder, Verb: "ready"}); err == nil {
		t.Fatal("the builder handed back with F2 unanswered")
	}
	if _, err := s.report(tk.ID, agentReport{Role: roleBuilder, Verb: "verdict", Args: []string{"F2", "rejected"}}); err == nil {
		t.Fatal("a rejection went without its reason")
	}
	say(t, s, tk.ID, roleBuilder, "verdict", "f2", "rejected", "the name says both")
	say(t, s, tk.ID, roleBuilder, "ready")
	if r := round(); r.Phase != "recheck" {
		t.Fatalf("after the fixes: %+v", r)
	}

	say(t, s, tk.ID, roleReviewer, "recheck", "F1", "fails", "still failed on exit 2")
	say(t, s, tk.ID, roleReviewer, "recheck", "F2", "holds", "fair")
	say(t, s, tk.ID, roleReviewer, "ready")
	r := round()
	if r.Phase != "fix" || r.Findings[0].Verdict != "" || r.Findings[1].Verdict != "rejected" {
		t.Fatalf("a failed recheck didn't go back to the builder alone: %+v", r)
	}

	say(t, s, tk.ID, roleBuilder, "verdict", "F1", "fixed", "exit 2 too")
	say(t, s, tk.ID, roleBuilder, "ready")
	say(t, s, tk.ID, roleReviewer, "recheck", "F1", "holds", "ok")
	say(t, s, tk.ID, roleReviewer, "ready")
	got, _ := s.board.Get(tk.ID)
	if got.Stage != "review" || round().Phase != "done" || got.GuideRound != 0 {
		t.Fatalf("a round with every finding holding didn't go to the reader, without a walkthrough: %s %+v", got.Stage, round())
	}
}

// TestReviewerGuideCoversTheBranchBeforeTheReaderHasIt: a walkthrough is
// written only when the reader asks, and must cover the whole branch.
func TestReviewerGuideCoversTheBranchBeforeTheReaderHasIt(t *testing.T) {
	s := boardServer(t)
	git := func(args ...string) {
		t.Helper()
		if out, err := exec.Command("git", append([]string{"-C", s.repo.Root, "-c", "user.name=t", "-c", "user.email=t@t"}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	write := func(name, text string) { os.WriteFile(filepath.Join(s.repo.Root, name), []byte(text), 0o644) }
	write("a.go", "package a\n")
	write("caller.go", "package a\n")
	git("add", ".")
	git("commit", "-qm", "base")
	git("checkout", "-qb", "feat")
	write("a.go", "package a\n\nfunc A() {}\n")
	write("a_test.go", "package a\n")
	git("add", ".")
	git("commit", "-qm", "change")

	tk, _ := s.board.Add(store.Ticket{Title: "A"})
	s.board.Update(tk.ID, func(x *store.Ticket) error {
		x.Stage, x.Worktree, x.Branch = "review", s.repo.Root, "feat"
		x.Sessions = map[string]string{roleReviewer: reviewerID}
		x.Rounds = []store.Round{{Phase: "done", Session: reviewerID}}
		return nil
	})
	guide := func(body string) error {
		_, err := s.report(tk.ID, agentReport{Role: roleReviewer, Verb: "guide", Body: body})
		return err
	}
	user := `{"part":"users","title":"A is exported","file":"a.go","start":3,"say":"Callers can now call A."}`
	caller := `{"part":"internals","title":"Its caller","file":"caller.go","start":1,"say":"Still builds.","context":true}`
	test := `{"part":"tests","title":"No test yet","file":"a_test.go","start":1,"say":"Empty.","proves":"nothing","misses":"A"}`
	if err := guide(`{"steps":[` + user + `,` + caller + `,` + test + `]}`); err == nil {
		t.Fatal("a walkthrough the reader didn't ask for was saved")
	}
	s.board.Update(tk.ID, func(x *store.Ticket) error { x.GuideAsked = true; return nil })
	if err := guide(`{"steps":[` + user + `,` + caller + `]}`); err == nil || !strings.Contains(err.Error(), "a_test.go") {
		t.Fatalf("a walkthrough leaving out a changed file: %v", err)
	}
	if err := guide(`{"steps":[` + user + `,` + caller + `,` + test + `],"skim":[{"file":"nope.go","why":"?"}]}`); err == nil || !strings.Contains(err.Error(), "nope.go") {
		t.Fatalf("a walkthrough naming a file there isn't: %v", err)
	}
	if err := guide(`{"steps":[` + test + `,` + user + `]}`); err == nil || !strings.Contains(err.Error(), "in order") {
		t.Fatalf("a walkthrough with its parts out of order: %v", err)
	}
	if err := guide(`{"steps":[` + user + `,` + caller + `,` + test + `]}`); err != nil {
		t.Fatal(err)
	}
	got, _ := s.board.Get(tk.ID)
	if got.Stage != "review" || got.GuideRound != 1 || got.GuideAsked || got.Rounds[0].Phase != "done" {
		t.Fatalf("after the guide: %+v", got)
	}
}

func TestSuggestedFollowUpIsTheReadersToFile(t *testing.T) {
	s := boardServer(t)
	tk, _ := s.board.Add(store.Ticket{Title: "Upload speed", Labels: []string{"CAS"}})
	say(t, s, tk.ID, roleReviewer, "suggest", "Cancelled recording loses rows")
	if got, _ := s.board.Get(tk.ID); len(got.Suggestions) != 0 {
		t.Fatal("a suggestion with no request was kept")
	}
	s.report(tk.ID, agentReport{Role: roleReviewer, Verb: "suggest", Args: []string{"Cancelled recording loses rows"}, Body: "## Problem\nrows go"})
	s.report(tk.ID, agentReport{Role: roleBuilder, Verb: "suggest", Args: []string{"Rename the flag"}, Body: "it reads oddly"})
	act := func(sid string, file bool) {
		r := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(fmt.Sprintf(`{"file":%v}`, file)))
		r.SetPathValue("id", tk.ID)
		r.SetPathValue("sid", sid)
		w := httptest.NewRecorder()
		s.handleSuggestion(w, r)
		if w.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", sid, w.Code, w.Body)
		}
	}
	edit := func(body string) int {
		r := httptest.NewRequest(http.MethodPatch, "/", strings.NewReader(body))
		r.SetPathValue("id", tk.ID)
		r.SetPathValue("sid", "S1")
		w := httptest.NewRecorder()
		s.handleEditSuggestion(w, r)
		return w.Code
	}
	if code := edit(`{"title":"  ","request":"x"}`); code != http.StatusBadRequest {
		t.Fatalf("a follow-up reworded with no title: %d", code)
	}
	if code := edit(`{"title":"Cancelled upload loses recorded sizes","request":"Rows recorded before a cancel are lost."}`); code != http.StatusOK {
		t.Fatalf("rewording: %d", code)
	}
	act("S1", true)
	act("S2", false)
	if got, _ := s.board.Get(tk.ID); len(got.Suggestions) != 0 {
		t.Fatalf("left: %+v", got.Suggestions)
	}
	var filed []store.Ticket
	for _, x := range s.board.List() {
		if x.From == tk.ID {
			filed = append(filed, x)
		}
	}
	if len(filed) != 1 || filed[0].Title != "Cancelled upload loses recorded sizes" || filed[0].Request != "Rows recorded before a cancel are lost." || filed[0].Stage != "inbox" || filed[0].Labels[0] != "CAS" {
		t.Fatalf("filed: %+v", filed)
	}
}

// TestASuggestionsLabels: a suggestion carries its ticket's labels, or those
// the agent gives in their place, which must be the board's own; filed, the
// follow-up has them, as the reader last set them.
func TestASuggestionsLabels(t *testing.T) {
	s := boardServer(t)
	tk, _ := s.board.Add(store.Ticket{Title: "Services", Labels: []string{"Service"}})
	s.board.Add(store.Ticket{Title: "Flaky tests", Labels: []string{"Frontend"}})
	suggest := func(title string, labels ...string) error {
		_, err := s.report(tk.ID, agentReport{Role: roleReviewer, Verb: "suggest", Args: []string{title}, Body: "x", Labels: labels})
		return err
	}
	if err := suggest("New area", "Kernel"); err == nil || !strings.Contains(err.Error(), "Frontend, Service") {
		t.Fatalf("a label the board hasn't was taken, or the board's weren't named: %v", err)
	}
	suggest("Same area")
	suggest("Tests time out", "frontend")
	got, _ := s.board.Get(tk.ID)
	if len(got.Suggestions) != 2 || !slices.Equal(got.Suggestions[0].Labels, []string{"Service"}) || !slices.Equal(got.Suggestions[1].Labels, []string{"Frontend"}) {
		t.Fatalf("suggestions' labels: %+v", got.Suggestions)
	}
	if out, _ := s.showTicket(tk.ID, "", nil); !strings.Contains(out, "the board's are Frontend, Service") {
		t.Fatalf("the agent isn't shown the board's labels: %q", out)
	}

	r := httptest.NewRequest(http.MethodPatch, "/", strings.NewReader(`{"labels":["Frontend","CI"]}`))
	r.SetPathValue("id", tk.ID)
	r.SetPathValue("sid", "S2")
	s.handleEditSuggestion(httptest.NewRecorder(), r)
	r = httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"file":true}`))
	r.SetPathValue("id", tk.ID)
	r.SetPathValue("sid", "S2")
	s.handleSuggestion(httptest.NewRecorder(), r)
	for _, x := range s.board.List() {
		if x.Title == "Tests time out" && !slices.Equal(x.Labels, []string{"Frontend", "CI"}) {
			t.Fatalf("the filed follow-up's labels: %v", x.Labels)
		}
	}
}

// TestAFollowUpIsntOfferedTwice: a ticket's agents, and those of its other
// slices, see what was offered already, filed or dismissed, and an offer by
// the same title is refused.
func TestAFollowUpIsntOfferedTwice(t *testing.T) {
	s := boardServer(t)
	parent, _ := s.board.Add(store.Ticket{Title: "Services", Stage: "build", Sliced: true})
	one, _ := s.board.Add(store.Ticket{Title: "Deploy", Stage: "build", Parent: parent.ID, Slice: 1})
	two, _ := s.board.Add(store.Ticket{Title: "Restart", Stage: "build", Parent: parent.ID, Slice: 2})
	suggest := func(id, title string) error {
		_, err := s.report(id, agentReport{Role: roleReviewer, Verb: "suggest", Args: []string{title}, Body: "x"})
		return err
	}
	suggest(one.ID, "Frontend tests time out")
	suggest(one.ID, "Logs carry no attempt number")
	r := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"file":false}`))
	r.SetPathValue("id", one.ID)
	r.SetPathValue("sid", "S1")
	s.handleSuggestion(httptest.NewRecorder(), r)

	if err := suggest(two.ID, "frontend tests time out"); err == nil || !strings.Contains(err.Error(), "dismissed") {
		t.Fatalf("a dismissed follow-up was offered again from a sibling: %v", err)
	}
	out, _ := s.showTicket(two.ID, "", nil)
	if !strings.Contains(out, "Follow-ups already offered") || !strings.Contains(out, `"Logs carry no attempt number" (waiting on the reader)`) {
		t.Fatalf("a sibling slice's agent isn't shown what was offered: %q", out)
	}
	if err := suggest(one.ID, "Another"); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.board.Get(one.ID); got.Suggestions[len(got.Suggestions)-1].ID != "S3" {
		t.Fatalf("a suggestion's ID was reused: %+v", got.Suggestions)
	}
}

func TestBuilderQuestionGoesToThePlannerAndBack(t *testing.T) {
	s := boardServer(t)
	tk, _ := s.board.Add(store.Ticket{Title: "Retry dropped dispatches"})
	s.board.Update(tk.ID, func(x *store.Ticket) error {
		x.Stage, x.Started = "build", "scope"
		x.Sessions = map[string]string{roleBuilder: builderID, rolePlanner: plannerID}
		return nil
	})

	if _, err := s.report(tk.ID, agentReport{Role: rolePlanner, Verb: "answer", Args: []string{"yes"}, Flag: "you"}); err == nil {
		t.Fatal("the planner answered a question nobody asked")
	}
	say(t, s, tk.ID, roleBuilder, "ask", "what happens to the first copy?")
	got, _ := s.board.Get(tk.ID)
	if got.Stage != "plan" || got.Reached != "build" || got.Question == nil {
		t.Fatalf("the question didn't send the ticket back to Plan: %+v", got)
	}
	if _, err := s.report(tk.ID, agentReport{Role: rolePlanner, Verb: "answer", Args: []string{"ask the worker"}}); err == nil {
		t.Fatal("an answer went without its source")
	}

	sayFlag(t, s, tk.ID, rolePlanner, "answer", "decision 2", "ask the worker on reconnect")
	got, _ = s.board.Get(tk.ID)
	if got.Stage != "build" || got.Question != nil || len(got.Answered) != 1 {
		t.Fatalf("the answer didn't hand the ticket back to the builder: %+v", got)
	}
	if a := got.Answered[0]; a.By != "planner" || a.Source != "decision 2" || a.Text != "what happens to the first copy?" {
		t.Fatalf("answered %+v", a)
	}
}

func TestAnyStageFilesAFollowUpInTheInbox(t *testing.T) {
	s := boardServer(t)
	tk, _ := s.board.Add(store.Ticket{Title: "Speed up uploads", Labels: []string{"CAS"}})
	s.board.Update(tk.ID, func(x *store.Ticket) error {
		x.Stage, x.Started = "plan", "scope"
		x.Sessions = map[string]string{rolePlanner: plannerID}
		return nil
	})

	if _, err := s.report(tk.ID, agentReport{Role: rolePlanner, Verb: "split", Args: []string{"part"}}); err == nil || !strings.Contains(err.Error(), "dv ticket file") {
		t.Fatalf("the planner's split wasn't pointed to a follow-up: %v", err)
	}
	if _, err := s.report(tk.ID, agentReport{Role: rolePlanner, Verb: "file", Args: []string{"Bound", "metadata", "memory"}, Body: "## Problem\nheld manifests grow\n"}); err != nil {
		t.Fatal(err)
	}
	var f store.Ticket
	for _, x := range s.board.List() {
		if x.From == tk.ID {
			f = x
		}
	}
	if f.Stage != "inbox" || f.Title != "Bound metadata memory" || f.Request != "## Problem\nheld manifests grow" || f.Parent != "" || len(f.After) != 0 || len(f.Labels) != 1 {
		t.Fatalf("the follow-up: %+v", f)
	}
	if got, _ := s.board.Get(tk.ID); got.Stage != "plan" || got.Split {
		t.Fatalf("filing a follow-up changed its source: %+v", got)
	}
	if _, err := s.report(tk.ID, agentReport{Role: rolePlanner, Verb: "file", Args: []string{"Labelled"}, Labels: []string{"perf", "cas"}, After: []string{f.ID}}); err != nil {
		t.Fatal(err)
	}
	if l := s.board.List(); l[len(l)-1].Title != "Labelled" || !slices.Equal(l[len(l)-1].Labels, []string{"CAS", "perf"}) || !slices.Equal(l[len(l)-1].After, []string{f.ID}) {
		t.Fatalf("labels and waits weren't kept: %+v", l[len(l)-1])
	}
	if _, err := s.report(tk.ID, agentReport{Role: rolePlanner, Verb: "file", Args: []string{"Nowhere"}, After: []string{"NOPE-1"}}); err == nil {
		t.Fatal("a follow-up waited for a ticket that isn't there")
	}
	s.board.Delete(tk.ID)
	if got, _ := s.board.Get(f.ID); got.From != "" {
		t.Fatalf("the follow-up still came from a deleted ticket: %+v", got)
	}
}

func TestScoperKeepsAMockupWithTheTicket(t *testing.T) {
	s := boardServer(t)
	tk, _ := s.board.Add(store.Ticket{Title: "Settings page", Stage: "scope"})
	page := "<!doctype html><html><body>Settings</body></html>"

	if _, err := s.report(tk.ID, agentReport{Role: roleBuilder, Verb: "mockup", Args: []string{"x"}, Body: page}); err == nil {
		t.Fatal("the builder kept a mock-up")
	}
	if _, err := s.report(tk.ID, agentReport{Role: roleScope, Verb: "mockup", Args: []string{"x"}, Body: "just words"}); err == nil {
		t.Fatal("a mock-up that isn't a page was kept")
	}
	for range 2 {
		if _, err := s.report(tk.ID, agentReport{Role: roleScope, Verb: "mockup", Args: []string{"Empty", "state"}, Body: page}); err != nil {
			t.Fatal(err)
		}
	}
	got := s.board.Mockups(tk.ID)
	if len(got) != 1 || filepath.Base(got[0]) != "empty-state.html" {
		t.Fatalf("mock-ups %v", got)
	}
	if b, _ := os.ReadFile(got[0]); string(b) != page {
		t.Fatalf("kept %q", b)
	}
}

func TestPlannersProductQuestionGoesToTheScoperAndBack(t *testing.T) {
	s := boardServer(t)
	tk, _ := s.board.Add(store.Ticket{Title: "Upload speed"})
	s.board.Update(tk.ID, func(x *store.Ticket) error {
		x.Stage, x.Started, x.Reached = "build", "scope", "build"
		x.Sessions = map[string]string{roleScope: "s", rolePlanner: plannerID, roleBuilder: builderID}
		return nil
	})
	get := func() store.Ticket { got, _ := s.board.Get(tk.ID); return got }

	say(t, s, tk.ID, roleBuilder, "ask", "may the flag be renamed?")
	say(t, s, tk.ID, rolePlanner, "ask", "is a CLI flag wanted at all?")
	if got := get(); got.Stage != "scope" || got.ScopeQuestion == nil || got.Question == nil || got.Reached != "build" {
		t.Fatalf("the planner's question while answering the builder's: %+v", got)
	}
	if _, err := s.report(tk.ID, agentReport{Role: rolePlanner, Verb: "ask", Args: []string{"another"}}); err == nil {
		t.Fatal("the planner asked from Scope")
	}
	sayFlag(t, s, tk.ID, roleScope, "answer", "you", "yes, --upload-workers")
	got := get()
	if got.Stage != "plan" || got.ScopeQuestion != nil || got.Question == nil {
		t.Fatalf("the answer didn't bring the ticket back to the planner, with the builder's question still open: %+v", got)
	}
	if a := got.Answered[0]; a.Asker != rolePlanner || a.By != "you" || a.Answer != "yes, --upload-workers" {
		t.Fatalf("answered %+v", a)
	}
	sayFlag(t, s, tk.ID, rolePlanner, "answer", "you", "rename it")
	if got := get(); got.Stage != "build" {
		t.Fatalf("the builder's answer didn't resume the build: %s", got.Stage)
	}

	unscoped, _ := s.board.Add(store.Ticket{Title: "Begun at Plan", Stage: "plan", Started: "plan"})
	if _, err := s.report(unscoped.ID, agentReport{Role: rolePlanner, Verb: "ask", Args: []string{"which?"}}); err == nil || !strings.Contains(err.Error(), "AskUserQuestion") {
		t.Fatalf("an unscoped ticket's planner wasn't told to ask the reader: %v", err)
	}
}

func TestSubTicketShowsItsParentsBackground(t *testing.T) {
	s := boardServer(t)
	parent, _ := s.board.Add(store.Ticket{Title: "Long-running services", Stage: "scope"})
	s.board.SaveDoc(parent.ID, "ticket", "## Problem\nNothing brings a process back when it exits.")
	api, _ := s.board.Add(store.Ticket{Title: "Services in the API", Parent: parent.ID, Stage: "plan", Started: "plan"})
	s.board.SaveDoc(api.ID, "ticket", "## Goal\nThe parent's behaviour, through the API.")
	s.board.Add(store.Ticket{Title: "Services in the web UI", Parent: parent.ID, After: []string{api.ID}, Stage: "plan", Started: "plan"})

	out, err := s.showTicket(api.ID, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"Nothing brings a process back", "The parent's behaviour", "Services in the web UI"} {
		if !strings.Contains(out, want) {
			t.Errorf("show lacks %q:\n%s", want, out)
		}
	}
	if strings.Index(out, "Nothing brings") > strings.Index(out, "The parent's behaviour") {
		t.Error("the background comes after the part it is background to")
	}
}

func TestCodeCommentsFromYourReviewGoBackToBuild(t *testing.T) {
	onlyGit(t)
	s := boardServer(t)
	tk, _ := s.board.Add(store.Ticket{Title: "Greet in other languages"})
	s.board.Update(tk.ID, func(x *store.Ticket) error {
		x.Stage, x.Started, x.Worktree = "review", "plan", s.repo.Root
		x.Sessions = map[string]string{roleBuilder: builderID}
		return nil
	})
	post := func(body string) int {
		r := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body))
		r.SetPathValue("id", tk.ID)
		w := httptest.NewRecorder()
		s.handleCodeComments(w, r)
		return w.Code
	}
	if code := post(`{"comments":[]}`); code != http.StatusBadRequest {
		t.Fatalf("no comments: %d", code)
	}
	post(`{"comments":[{"file":"main.go","start":12,"end":12,"side":"new","quote":"\"fr\": \"bonjour\",","text":"Say why"}]}`)
	if got, _ := s.board.Get(tk.ID); got.Stage != "build" {
		t.Fatalf("comments from your review left the ticket in %s", got.Stage)
	}
}

func TestPartsProductQuestionGoesToItsParentsScoper(t *testing.T) {
	s := boardServer(t)
	parent, _ := s.board.Add(store.Ticket{Title: "Long-running services", Stage: "scope"})
	s.board.Update(parent.ID, func(x *store.Ticket) error {
		x.Split, x.Sessions = true, map[string]string{roleScope: "s"}
		return nil
	})
	part, _ := s.board.Add(store.Ticket{Title: "Services in the API", Parent: parent.ID, Stage: "plan", Started: "plan"})
	s.board.Update(part.ID, func(x *store.Ticket) error { x.Sessions = map[string]string{rolePlanner: plannerID}; return nil })
	get := func() store.Ticket { got, _ := s.board.Get(part.ID); return got }

	say(t, s, part.ID, rolePlanner, "ask", "does start rebuild a failed build?")
	if got := get(); got.Stage != "plan" || got.ScopeQuestion == nil {
		t.Fatalf("the part's question: %+v", got)
	}
	if _, err := s.report(part.ID, agentReport{Role: rolePlanner, By: parent.ID, Verb: "write", Args: []string{"plan"}, Body: "x"}); err == nil {
		t.Fatal("a role other than the scoper wrote for a part")
	}
	if _, err := s.report(part.ID, agentReport{Role: roleScope, By: parent.ID, Verb: "write", Args: []string{"ticket"}, Body: "## Decisions\n- Start rebuilds a failed build."}); err != nil {
		t.Fatal(err)
	}
	// The error is only the absent planner not being told.
	s.report(part.ID, agentReport{Role: roleScope, By: parent.ID, Verb: "answer", Args: []string{"yes"}, Flag: "you"})
	if got := get(); got.ScopeQuestion != nil || len(got.Answered) != 1 || got.Status != "" {
		t.Fatalf("the parent's scoper's answer: %+v", got)
	}
	if doc, _ := s.board.Doc(part.ID, "ticket"); !strings.Contains(doc, "Start rebuilds") {
		t.Fatalf("the part's ticket: %q", doc)
	}
}

func TestBuilderWritesThePullRequestAndNothingIsPublishedOnHandOver(t *testing.T) {
	s := boardServer(t)
	tk, _ := s.board.Add(store.Ticket{Title: "Greet in other languages", Stage: "build", Started: "plan"})
	s.board.Update(tk.ID, func(x *store.Ticket) error { x.Sessions = map[string]string{roleBuilder: builderID}; return nil })

	if _, err := s.report(tk.ID, agentReport{Role: rolePlanner, Verb: "pr", Args: []string{"x"}, Body: "y"}); err == nil {
		t.Fatal("the planner wrote the pull request")
	}
	if _, err := s.report(tk.ID, agentReport{Role: roleBuilder, Verb: "pr", Args: []string{"Greet", "in", "es,", "fr", "and", "de"}, Body: "## Summary\n\n- `greet` takes a language.\n"}); err != nil {
		t.Fatal(err)
	}
	got, _ := s.board.Get(tk.ID)
	if doc, _ := s.board.Doc(tk.ID, "pr"); got.PRTitle != "Greet in es, fr and de" || !strings.Contains(doc, "takes a language") {
		t.Fatalf("title %q, description %q", got.PRTitle, doc)
	}
	say(t, s, tk.ID, roleBuilder, "ready", "built")
	if got, _ := s.board.Get(tk.ID); got.PR != 0 || got.Stage != "build" || !reviewing(got) {
		t.Fatalf("the hand-over: %+v", got)
	}
}

func TestBoardTellsOnlyOfWhatNeedsTheReader(t *testing.T) {
	s := boardServer(t)
	tk, _ := s.board.Add(store.Ticket{Title: "Upload speed"})
	set := func(f func(x *store.Ticket)) store.Ticket {
		got, _ := s.board.Update(tk.ID, func(x *store.Ticket) error { f(x); return nil })
		return got
	}
	b := boardSession{Ticket: tk.ID, Role: roleBuilder}

	set(func(x *store.Ticket) {
		x.Stage, x.Sessions = "build", map[string]string{roleBuilder: builderID, roleReviewer: reviewerID}
	})
	if n, stalled := s.stallNotice(b, builderID); !stalled || !n.Board || !strings.Contains(n.Body, "builder stopped without handing") {
		t.Fatalf("a builder stopping mid-build: %v %+v", stalled, n)
	}
	set(func(x *store.Ticket) { x.Rounds = []store.Round{{Phase: "review", Session: reviewerID}} })
	if _, stalled := s.stallNotice(b, builderID); stalled {
		t.Fatal("the builder's turn ending once the reviewer has the ticket was told of")
	}
	set(func(x *store.Ticket) { x.Stage, x.Rounds = "review", nil })
	if _, stalled := s.stallNotice(b, builderID); stalled {
		t.Fatal("the builder answering the reader in Your review was told of")
	}

	view := func(x store.Ticket) ticketView { return ticketView{Ticket: x} }
	for why, x := range map[string]store.Ticket{
		"Ready for your review":        {Stage: "review"},
		"The plan is ready to approve": {Stage: "plan", Ready: true},
		"could not push":               {Stage: "build", Problem: "could not push"},
		"":                             {Stage: "build"},
	} {
		if got := needsReader(view(x)); got != why {
			t.Errorf("%+v: %q, not %q", x, got, why)
		}
	}
	if got := needsReader(ticketView{Ticket: store.Ticket{Stage: "plan", Ready: true}, Working: true}); got != "" {
		t.Errorf("a plan being revised on the reader's message: %q", got)
	}
}

// onlyGit leaves git alone on the PATH, so a session dv starts can't run an
// agent.
func onlyGit(t *testing.T) {
	git, err := exec.LookPath("git")
	if err != nil {
		t.Skip("no git")
	}
	bin := t.TempDir()
	if err := os.Symlink(git, filepath.Join(bin, "git")); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)
}

func TestPlanGoesThroughItsReviewBeforeTheReader(t *testing.T) {
	onlyGit(t)
	s := boardServer(t)
	tk, _ := s.board.Add(store.Ticket{Title: "Speed up uploads"})
	worktree := filepath.Join(s.repo.Root, ".dv", "worktrees", tk.ID)
	os.MkdirAll(worktree, 0o755)
	s.board.Update(tk.ID, func(x *store.Ticket) error {
		x.Stage, x.Worktree = "plan", worktree
		x.Sessions = map[string]string{rolePlanner: plannerID}
		return nil
	})
	get := func() store.Ticket {
		got, _ := s.board.Get(tk.ID)
		return got
	}

	say(t, s, tk.ID, rolePlanner, "ready", "plan written")
	got := get()
	if got.Ready || got.PlanReview == nil || got.PlanReview.Phase != "review" || got.Sessions[rolePlanReviewer] == "" {
		t.Fatalf("the plan went to the reader unreviewed: %+v", got)
	}
	if got.PlanReview.Model != "fable" || ownerOf(got) != rolePlanReviewer {
		t.Fatalf("reviewed by %q, owned by %s", got.PlanReview.Model, ownerOf(got))
	}
	if _, err := s.report(tk.ID, agentReport{Role: rolePlanner, Verb: "ready"}); err == nil {
		t.Fatal("the planner handed on past its reviewer")
	}

	say(t, s, tk.ID, rolePlanReviewer, "finding", "hashing is 60% of the profile and no decision touches it")
	say(t, s, tk.ID, rolePlanReviewer, "ready")
	if got := get(); got.PlanReview.Phase != "judge" || got.Ready {
		t.Fatalf("the findings didn't go to the planner: %+v", got.PlanReview)
	}
	if _, err := s.report(tk.ID, agentReport{Role: rolePlanner, Verb: "verdict", Args: []string{"F1", "fixed"}}); err == nil {
		t.Fatal("a plan finding took the code review's verdict")
	}
	if _, err := s.report(tk.ID, agentReport{Role: rolePlanner, Verb: "ready"}); err == nil {
		t.Fatal("the planner handed on with F1 unanswered")
	}
	say(t, s, tk.ID, rolePlanner, "verdict", "F1", "taken", "decision 4 parallelises hashing")
	say(t, s, tk.ID, rolePlanner, "ready", "plan revised")
	got = get()
	if got.Ready || got.PlanReview.Phase != "recheck" || ownerOf(got) != rolePlanReviewer {
		t.Fatalf("the planner's answers weren't rechecked: %+v", got.PlanReview)
	}
	if _, err := s.report(tk.ID, agentReport{Role: rolePlanner, Verb: "ready"}); err == nil {
		t.Fatal("the planner handed on past its reviewer's recheck")
	}
	if _, err := s.report(tk.ID, agentReport{Role: rolePlanReviewer, Verb: "ready"}); err == nil {
		t.Fatal("the recheck ended with F1 unchecked")
	}
	say(t, s, tk.ID, rolePlanReviewer, "recheck", "F1", "holds", "slice 2 hashes in parallel")
	say(t, s, tk.ID, rolePlanReviewer, "ready")
	got = get()
	if !got.Ready || got.PlanReview.Phase != "done" || got.PlanReview.Findings[0].Verdict != "taken" {
		t.Fatalf("the reviewed plan didn't reach the reader: %+v", got)
	}

	// The reader's comments come back to the planner, but not to a second review.
	s.board.Update(tk.ID, func(x *store.Ticket) error { x.Ready = false; return nil })
	say(t, s, tk.ID, rolePlanner, "ready", "revised again")
	if got := get(); !got.Ready || got.PlanReview.Phase != "done" {
		t.Fatalf("a revision for the reader went back to review: %+v", got.PlanReview)
	}
}

// A failed answer and what the revision broke go back to the planner once;
// after the last recheck, what is still open is the reader's.
func TestPlanRecheckGoesBackOnceThenToTheReader(t *testing.T) {
	onlyGit(t)
	s := boardServer(t)
	tk, _ := s.board.Add(store.Ticket{Title: "Speed up uploads"})
	worktree := filepath.Join(s.repo.Root, ".dv", "worktrees", tk.ID)
	os.MkdirAll(worktree, 0o755)
	s.board.Update(tk.ID, func(x *store.Ticket) error {
		x.Stage, x.Worktree = "plan", worktree
		x.Sessions = map[string]string{rolePlanner: plannerID}
		return nil
	})
	get := func() store.Ticket {
		got, _ := s.board.Get(tk.ID)
		return got
	}
	say(t, s, tk.ID, rolePlanner, "ready", "plan written")
	say(t, s, tk.ID, rolePlanReviewer, "finding", "hashing is untouched")
	say(t, s, tk.ID, rolePlanReviewer, "ready")
	say(t, s, tk.ID, rolePlanner, "verdict", "F1", "rejected", "hashing is fast enough")
	say(t, s, tk.ID, rolePlanner, "ready")

	if _, err := s.report(tk.ID, agentReport{Role: rolePlanReviewer, Verb: "recheck", Args: []string{"F2", "holds"}}); err == nil {
		t.Fatal("rechecked a finding that doesn't exist")
	}
	say(t, s, tk.ID, rolePlanReviewer, "recheck", "F1", "fails", "the profile says 60%")
	say(t, s, tk.ID, rolePlanReviewer, "finding", "slice 3 now relies on a cache slice 4 adds")
	if _, err := s.report(tk.ID, agentReport{Role: rolePlanReviewer, Verb: "recheck", Args: []string{"F2", "holds"}}); err == nil {
		t.Fatal("rechecked F2 before the planner answered it")
	}
	say(t, s, tk.ID, rolePlanReviewer, "ready")
	got := get()
	if got.Ready || got.PlanReview.Phase != "judge" || got.PlanReview.Findings[0].Verdict != "" {
		t.Fatalf("the failed answer didn't go back to the planner: %+v", got.PlanReview)
	}
	if p := planJudgePrompt(*got.PlanReview); !strings.Contains(p, "didn't hold: the profile says 60%") || !strings.Contains(p, "F2: slice 3") || !strings.Contains(p, "one last time") {
		t.Fatalf("the planner's second look:\n%s", p)
	}

	say(t, s, tk.ID, rolePlanner, "verdict", "F1", "rejected", "still fast enough")
	say(t, s, tk.ID, rolePlanner, "verdict", "F2", "taken", "moved the cache to slice 2")
	say(t, s, tk.ID, rolePlanner, "ready")
	got = get()
	if got.PlanReview.Phase != "recheck" || got.PlanReview.Rechecks != 2 {
		t.Fatalf("not rechecked again: %+v", got.PlanReview)
	}
	if p := planRecheckPrompt(*got.PlanReview); !strings.Contains(p, "F1:") || !strings.Contains(p, "F2:") || !strings.Contains(p, "last recheck") {
		t.Fatalf("the last recheck:\n%s", p)
	}
	if _, err := s.report(tk.ID, agentReport{Role: rolePlanReviewer, Verb: "finding", Args: []string{"one more"}}); err == nil {
		t.Fatal("the last recheck took a new finding")
	}
	say(t, s, tk.ID, rolePlanReviewer, "recheck", "F1", "fails", "still 60%")
	say(t, s, tk.ID, rolePlanReviewer, "recheck", "F2", "holds")
	say(t, s, tk.ID, rolePlanReviewer, "ready")
	got = get()
	if !got.Ready || got.PlanReview.Phase != "done" || !strings.Contains(got.Status, "F1") || got.PlanReview.Findings[0].Fails != 2 {
		t.Fatalf("the disagreement didn't go to the reader: %q %+v", got.Status, got.PlanReview)
	}
}

func TestPlanReviewerIsAnotherFamilyAsTheListNamesIt(t *testing.T) {
	// As Claude Code lists them: the default is Opus, under no ID of its own.
	models := []agent.Model{{ID: "", Model: "claude-opus-5-5"}, {ID: "claude-fable-5-2[1m]", Model: "claude-fable-5-2"}, {ID: "sonnet", Model: "claude-sonnet-5-5"}}
	for planner, want := range map[string]string{"": "claude-fable-5-2[1m]", "sonnet": "claude-fable-5-2[1m]", "claude-fable-5-2[1m]": ""} {
		if got := otherModelIn(models, planner); got != want {
			t.Errorf("for a planner on %q the reviewer is %q, not %q", planner, got, want)
		}
	}
	if got := otherModelIn(nil, ""); got != "fable" {
		t.Errorf("before the list is known the reviewer is %q", got)
	}
}

func TestRolePickIsTheTicketsThenTheLastAndReviewersReadAnotherFamily(t *testing.T) {
	models := []agent.Model{{ID: "", Model: "claude-opus-5-5"}, {ID: "fable", Model: "claude-fable-5-2"}, {ID: "codex/gpt"}}
	str := func(s string) *string { return &s }
	last := map[string]boardPick{
		rolePlanner:  {Model: str("fable"), Effort: str("max")},
		roleReviewer: {Model: str("fable")},
	}
	tk := store.Ticket{}
	if m, e := pickFor(tk, rolePlanner, models, last); m != "fable" || e != "max" {
		t.Errorf("the planner starts on %q %q, not the last pick", m, e)
	}
	if m, e := pickFor(tk, roleBuilder, models, last); m != "" || e != "" {
		t.Errorf("a role never picked starts on %q %q, not the defaults", m, e)
	}
	if m, _ := pickFor(tk, roleReviewer, models, last); m != "fable" {
		t.Errorf("the reviewer of an Opus builder is %q, not its last pick", m)
	}
	tk.Model = map[string]string{roleBuilder: "fable"}
	if m, _ := pickFor(tk, roleReviewer, models, last); m != "" {
		t.Errorf("the reviewer of a Fable builder is %q, its own family", m)
	}
	tk.Model[roleReviewer] = "fable"
	if m, _ := pickFor(tk, roleReviewer, models, last); m != "fable" {
		t.Errorf("a reviewer picked on the ticket is %q, not as picked", m)
	}
	tk.Model[rolePlanner], tk.Effort = "codex/gpt", map[string]string{rolePlanner: ""}
	if m, e := pickFor(tk, rolePlanner, models, last); m != "codex/gpt" || e != "" {
		t.Errorf("the ticket's own pick lost to the last one: %q %q", m, e)
	}
}

func TestReaderCanHaveAnUnreviewedPlanReviewed(t *testing.T) {
	onlyGit(t)
	s := boardServer(t)
	tk, _ := s.board.Add(store.Ticket{Title: "Planned before plan review"})
	worktree := filepath.Join(s.repo.Root, ".dv", "worktrees", tk.ID)
	os.MkdirAll(worktree, 0o755)
	s.board.Update(tk.ID, func(x *store.Ticket) error {
		x.Stage, x.Worktree, x.Ready, x.NoPlanReview = "plan", worktree, true, true
		x.Sessions = map[string]string{rolePlanner: plannerID}
		return nil
	})
	s.board.SaveDoc(tk.ID, "plan", "## Decisions\n1. Do it.")
	ts := httptest.NewServer(s.Handler(""))
	defer ts.Close()
	post := func() int {
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/board/"+tk.ID+"/plan-review", strings.NewReader("{}"))
		req.Header.Set("Content-Type", "application/json")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		return res.StatusCode
	}
	post()
	got, _ := s.board.Get(tk.ID)
	if got.Ready || got.NoPlanReview || got.PlanReview == nil || got.PlanReview.Phase != "review" {
		t.Fatalf("asking for a review didn't start one: %+v", got)
	}
	if code := post(); code == http.StatusOK {
		t.Fatal("a second review started while the first ran")
	}

	// Asked for again once done, the first is kept beside the second.
	s.board.Update(tk.ID, func(x *store.Ticket) error {
		x.PlanReview.Phase = "done"
		x.PlanReview.Findings = []store.Finding{{ID: "F1", Text: "missing test", Verdict: "taken", Reason: "added"}}
		return nil
	})
	// Starting the reviewer fails here, with no agent to run, after the
	// review is recorded.
	post()
	got, _ = s.board.Get(tk.ID)
	if len(got.EarlierPlanReviews) != 1 || got.EarlierPlanReviews[0].Findings[0].ID != "F1" || got.PlanReview.Phase != "review" || len(got.PlanReview.Findings) != 0 {
		t.Fatalf("the first review wasn't kept beside the second: %+v %+v", got.EarlierPlanReviews, got.PlanReview)
	}
}

func TestPlanReviewCanBeSkipped(t *testing.T) {
	s := boardServer(t)
	tk, _ := s.board.Add(store.Ticket{Title: "Rename a flag"})
	s.board.Update(tk.ID, func(x *store.Ticket) error {
		x.Stage, x.NoPlanReview = "plan", true
		x.Sessions = map[string]string{rolePlanner: plannerID}
		return nil
	})
	say(t, s, tk.ID, rolePlanner, "ready", "small plan")
	if got, _ := s.board.Get(tk.ID); !got.Ready || got.PlanReview != nil {
		t.Fatalf("a ticket without plan review got one: %+v", got)
	}
}

func TestBoardEnvNamesTheSessionsTicketAndRole(t *testing.T) {
	s := boardServer(t)
	tk, _ := s.board.Add(store.Ticket{Title: "One"})
	s.board.Update(tk.ID, func(x *store.Ticket) error {
		x.Sessions = map[string]string{roleScope: builderID}
		return nil
	})
	env := s.boardEnv(builderID)
	want := map[string]bool{"DV_TICKET=" + tk.ID: true, "DV_ROLE=scope": true, "DV_ROOT=" + s.repo.Root: true}
	for _, e := range env {
		delete(want, e)
	}
	if len(want) > 0 {
		t.Fatalf("env %v is missing %v", env, want)
	}
	if s.boardEnv(plannerID) != nil {
		t.Fatal("a session of no ticket got a ticket's env")
	}
}

func TestGoToFileAndSearchLookInATicketsWorktree(t *testing.T) {
	s := boardServer(t)
	tk, _ := s.board.Add(store.Ticket{Title: "Bench uploads"})
	wt := filepath.Join(s.repo.Root, ".dv", "worktrees", tk.ID)
	for _, args := range [][]string{
		{"-C", s.repo.Root, "commit", "-q", "--allow-empty", "-m", "start"},
		{"-C", s.repo.Root, "worktree", "add", "-q", "-b", "bench", wt},
	} {
		if out, err := exec.Command("git", append([]string{"-c", "user.name=t", "-c", "user.email=t@t"}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	os.WriteFile(filepath.Join(wt, "bench_test.go"), []byte("package x\n\nfunc benchOnBranch() {}\n"), 0o644)
	if out, err := exec.Command("git", "-C", wt, "add", ".").CombinedOutput(); err != nil {
		t.Fatalf("git add: %v %s", err, out)
	}

	get := func(path string) string {
		rec := httptest.NewRecorder()
		s.Handler("").ServeHTTP(rec, httptest.NewRequest("GET", path, nil))
		return fmt.Sprint(rec.Code, " ", rec.Body.String())
	}
	if got := get("/api/files?q=bench"); strings.Contains(got, "bench_test.go") {
		t.Fatalf("the checkout listed the branch's file: %s", got)
	}
	if got := get("/api/files?q=bench&in=" + tk.ID); !strings.Contains(got, `"path":"bench_test.go"`) {
		t.Fatalf("the worktree's file wasn't listed as its own: %s", got)
	}
	if got := get("/api/search?q=benchOnBranch&in=" + tk.ID); !strings.Contains(got, `"file":"bench_test.go"`) {
		t.Fatalf("the worktree wasn't searched: %s", got)
	}
	// Its uncommitted work, which the checkout can't see.
	if got := get("/api/diff?scope=working&in=" + tk.ID); !strings.Contains(got, `"path":"bench_test.go"`) {
		t.Fatalf("the worktree's uncommitted file wasn't listed: %s", got)
	}
	if got := get("/api/diff?scope=working"); strings.Contains(got, "bench_test.go") {
		t.Fatalf("the checkout listed the worktree's work: %s", got)
	}
	// The Code view's file tree and files, open on the ticket's branch.
	if got := get("/api/tree?scope=working&in=" + tk.ID); !strings.Contains(got, `"bench_test.go"`) {
		t.Fatalf("the worktree's tree wasn't listed: %s", got)
	}
	if got := get("/api/file?path=bench_test.go&scope=working&side=new&in=" + tk.ID); !strings.Contains(got, "benchOnBranch") {
		t.Fatalf("the worktree's uncommitted file wasn't read: %s", got)
	}
	if got := get("/api/files?q=x&in=NOPE-1"); !strings.HasPrefix(got, "404") {
		t.Fatalf("an unknown ticket: %s", got)
	}
}

func TestAFollowUpWaitsInTheInboxUntilItsOriginMerges(t *testing.T) {
	s := boardServer(t)
	origin, _ := s.board.Add(store.Ticket{Title: "Speed up uploads"})
	s.board.Update(origin.ID, func(x *store.Ticket) error { x.Stage, x.Branch = "build", "speed-up-uploads"; return nil })
	say(t, s, origin.ID, roleBuilder, "file", "Bound upload memory")
	var follow store.Ticket
	for _, x := range s.board.List() {
		if x.From == origin.ID {
			follow = x
		}
	}
	blocked := func() []string {
		for _, v := range s.ticketViews() {
			if v.ID == follow.ID {
				return v.Blocked
			}
		}
		return nil
	}
	if got := blocked(); len(got) != 1 || got[0] != origin.ID {
		t.Fatalf("the follow-up doesn't wait for %s: %v", origin.ID, got)
	}
	if err := s.checkWaits(follow.ID, "scope", false); err == nil || !strings.Contains(err.Error(), "isn't merged") {
		t.Fatalf("it left the Inbox ahead of its origin: %v", err)
	}
	if err := s.checkWaits(follow.ID, "scope", true); err != nil {
		t.Fatalf("the reader couldn't start it anyway: %v", err)
	}
	if !strings.Contains(s.originNote(follow), "isn't merged") {
		t.Fatal("an early start isn't told its worktree lacks the origin's changes")
	}

	s.board.Update(origin.ID, func(x *store.Ticket) error { x.Archived = true; return nil })
	if got := blocked(); len(got) != 0 {
		t.Fatalf("an archived origin still holds it: %v", got)
	}
	s.board.Update(origin.ID, func(x *store.Ticket) error { x.Archived, x.Stage = false, "merged"; return nil })
	if got := blocked(); len(got) != 0 || s.checkWaits(follow.ID, "scope", false) != nil {
		t.Fatalf("a merged origin still holds it: %v", got)
	}
}

func TestAPartTakesItsParentsLabels(t *testing.T) {
	s := boardServer(t)
	parent, _ := s.board.Add(store.Ticket{Title: "Long-running services", Labels: []string{"Service", "CLI"}, Stage: "scope"})
	if _, err := s.report(parent.ID, agentReport{Role: roleScope, Verb: "split", Args: []string{"Services in the API"}, Body: "The API side."}); err != nil {
		t.Fatal(err)
	}
	for _, x := range s.board.List() {
		if x.Parent == parent.ID {
			if !slices.Equal(x.Labels, []string{"Service", "CLI"}) {
				t.Fatalf("the part's labels: %q", x.Labels)
			}
			return
		}
	}
	t.Fatal("no part was made")
}

// TestAMergedSliceIsntOnTheTrunk: a slice merged into its parent's branch
// releases its next sibling, but not a ticket that follows it up or waits for
// it, until the parent merges. Past the Inbox, approving a ticket whose wait
// isn't merged asks first, and its agent is told what it lacks.
func TestAMergedSliceIsntOnTheTrunk(t *testing.T) {
	s := boardServer(t)
	parent, _ := s.board.Add(store.Ticket{Title: "Services", Stage: "build", Sliced: true, Branch: "services"})
	first, _ := s.board.Add(store.Ticket{Title: "Deploy", Stage: "merged", Parent: parent.ID, Slice: 1})
	second, _ := s.board.Add(store.Ticket{Title: "Restart", Stage: "build", Parent: parent.ID, Slice: 2, After: []string{first.ID}})
	follow, _ := s.board.Add(store.Ticket{Title: "Say why", From: first.ID})
	waiting, _ := s.board.Add(store.Ticket{Title: "Waits", Stage: "plan", Ready: true, After: []string{first.ID}})
	if w := s.waitsFor(second); len(w) != 0 {
		t.Fatalf("the next slice still waits for %v", w)
	}
	if w := s.waitsFor(follow); len(w) != 1 || w[0] != parent.ID {
		t.Fatalf("a follow-up of a merged slice waits for %v, not its parent", w)
	}
	if waiting.After[0] != parent.ID || second.After[0] != first.ID {
		t.Fatalf("waits on a slice are kept as %v, and a sibling's as %v", waiting.After, second.After)
	}
	if err := s.checkWaits(waiting.ID, "build", false); err == nil {
		t.Fatal("a plan waiting on an unmerged ticket was approved without asking")
	}
	if err := s.checkWaits(waiting.ID, "scope", false); err != nil {
		t.Fatalf("sending it back asked: %v", err)
	}
	if note := s.originNote(waiting); !strings.Contains(note, "waits for "+parent.ID) || !strings.Contains(note, "...services`") {
		t.Fatalf("its builder would be told %q", note)
	}
	if note := s.originNote(follow); !strings.Contains(note, "follows up "+first.ID+", a slice of "+parent.ID) {
		t.Fatalf("a follow-up of a slice would be told %q", note)
	}
	for _, v := range s.ticketViews() {
		if v.ID == waiting.ID && needsReader(v) != "" {
			t.Fatal("a plan ready but waiting raised a notice")
		}
	}

	s.board.Update(parent.ID, func(x *store.Ticket) error { x.Stage = "merged"; return nil })
	if w := s.waitsFor(follow); len(w) != 0 || s.checkWaits(waiting.ID, "build", false) != nil {
		t.Fatalf("the parent merged, the follow-up still waits for %v", w)
	}
}

// TestAProposedPartStaysWithItsParent: the scoper's parts are proposals
// until the reader approves the split. Off the board meanwhile, they can't be
// started on their own, stay proposed when the parent goes back to the Inbox,
// and go with the parent when it is deleted.
func TestAProposedPartStaysWithItsParent(t *testing.T) {
	s := boardServer(t)
	parent, _ := s.board.Add(store.Ticket{Title: "Autoscale", Stage: "scope"})
	if _, err := s.report(parent.ID, agentReport{Role: roleScope, Verb: "split", Args: []string{"Connect a cloud"}, Body: "x"}); err != nil {
		t.Fatal(err)
	}
	var part store.Ticket
	for _, x := range s.board.List() {
		if x.Parent == parent.ID {
			part = x
		}
	}
	isProposed := func() bool {
		for _, v := range s.ticketViews() {
			if v.ID == part.ID {
				return v.Proposed
			}
		}
		t.Fatal("the part is gone")
		return false
	}
	if !isProposed() {
		t.Fatal("a part of an unapproved split isn't proposed")
	}
	if _, err := s.moveTicket(part.ID, "build", ""); err == nil || !strings.Contains(err.Error(), "proposed part") {
		t.Fatalf("a proposed part was moved on its own: %v", err)
	}
	if out, _ := s.showTicket(parent.ID, "", nil); !strings.Contains(out, part.ID+": Connect a cloud (proposed") {
		t.Fatalf("the parent's scoper isn't shown its parts: %q", out)
	}
	s.moveTicket(parent.ID, "inbox", "")
	if !isProposed() {
		t.Fatal("back in the Inbox, its part was no longer proposed")
	}

	s.board.Update(parent.ID, func(x *store.Ticket) error { x.Stage = "scope"; return nil })
	s.moveTicket(parent.ID, "plan", "")
	if p, _ := s.board.Get(parent.ID); !p.Split || isProposed() {
		t.Fatalf("approving the split left its part proposed: split %v", p.Split)
	}

	other, _ := s.board.Add(store.Ticket{Title: "Other", Stage: "scope"})
	s.report(other.ID, agentReport{Role: roleScope, Verb: "split", Args: []string{"Its part"}, Body: "x"})
	req := httptest.NewRequest(http.MethodDelete, "/", nil)
	req.SetPathValue("id", other.ID)
	s.handleDeleteTicket(httptest.NewRecorder(), req)
	for _, x := range s.board.List() {
		if x.Title == "Its part" {
			t.Fatal("a deleted ticket's proposed part stayed")
		}
	}
}

func TestSessionsInARepositoryAreToldToFileSmallTickets(t *testing.T) {
	if got := AgentInstructions(nil, true)(); !strings.Contains(got, "dv ticket file") || !strings.Contains(got, "Keep it small") {
		t.Fatalf("a repository's sessions are told %q", got)
	}
	if got := AgentInstructions(nil, false)(); strings.Contains(got, "dv ticket") {
		t.Fatalf("a plain folder's sessions are told of the board: %q", got)
	}
}

// TestApprovingCatchesUpWithAMovedTrunk: a branch approved after its trunk
// moved on is caught up before it merges. A clean merge dv makes, and a
// reviewer checks what came in; with nothing found the approval stands.
// Conflicts go to the builder.
// trunkRepo makes the board's repository one with an origin whose main
// holds shared.txt. land commits a change to main as someone else would;
// ticketOn cuts a ticket's branch from it, with a commit when file is given.
type trunkRepo struct {
	t      *testing.T
	s      *Server
	other  string
	cloned bool
}

// fakeGH puts a gh first on the PATH that opens pull request 7, shows it as
// view (JSON, as `gh pr view` prints it), notes the runs it re-runs in the
// file it returns, and refuses anything else. Shell builtins only: onlyGit's
// PATH has git alone.
func fakeGH(t *testing.T, view ...string) string {
	t.Helper()
	dir := t.TempDir()
	shown := `{"number":7,"state":"OPEN"}`
	if len(view) > 0 {
		shown = view[0]
	}
	reruns := filepath.Join(dir, "reruns")
	script := "#!/bin/sh\ncase \"$1 $2\" in\n\"pr create\") while read -r _; do :; done; echo https://github.com/o/r/pull/7 ;;\n\"pr view\") echo '" + shown + "' ;;\n\"run rerun\") echo \"$3 $4\" >> '" + reruns + "' ;;\n*) echo \"unexpected gh $*\" >&2; exit 1 ;;\nesac\n"
	if err := os.WriteFile(filepath.Join(dir, "gh"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return reruns
}

func newTrunkRepo(t *testing.T) *trunkRepo {
	onlyGit(t)
	for k, v := range map[string]string{"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"} {
		t.Setenv(k, v)
	}
	r := &trunkRepo{t: t, s: boardServer(t), other: t.TempDir()}
	root, origin := r.s.repo.Root, t.TempDir()
	r.git(origin, "init", "-q", "--bare", "-b", "main")
	r.write(filepath.Join(root, "shared.txt"), "one\ntwo\nthree\n")
	r.git(root, "add", ".")
	r.git(root, "commit", "-q", "-m", "start")
	r.git(root, "remote", "add", "origin", origin)
	r.git(root, "push", "-q", "origin", "main")
	r.git(root, "fetch", "-q", "origin")
	r.git(root, "remote", "set-head", "origin", "main")
	r.git(r.other, "clone", "-q", origin, ".")
	return r
}

func (r *trunkRepo) git(dir string, args ...string) string {
	r.t.Helper()
	out, err := exec.Command("git", append([]string{"-C", dir}, args...)...).CombinedOutput()
	if err != nil {
		r.t.Fatalf("git %v: %v %s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func (r *trunkRepo) write(path, text string) {
	r.t.Helper()
	os.MkdirAll(filepath.Dir(path), 0o755)
	if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
		r.t.Fatal(err)
	}
}

func (r *trunkRepo) land(file, text, msg string) {
	r.t.Helper()
	r.write(filepath.Join(r.other, file), text)
	r.git(r.other, "add", ".")
	r.git(r.other, "commit", "-q", "-m", msg)
	r.git(r.other, "push", "-q", "origin", "main")
	// Seen at once, not after the fetch's quiet spell.
	r.git(r.s.repo.Root, "fetch", "-q", "origin")
}

func (r *trunkRepo) ticketOn(name, stage, file, text string) store.Ticket {
	r.t.Helper()
	root := r.s.repo.Root
	tk, _ := r.s.board.Add(store.Ticket{Title: name})
	wt := filepath.Join(root, ".dv", "worktrees", tk.ID)
	r.git(root, "worktree", "add", "-q", "-b", name, wt, "origin/main")
	base := r.git(wt, "rev-parse", "HEAD")
	if file != "" {
		r.write(filepath.Join(wt, file), text)
		r.git(wt, "add", ".")
		r.git(wt, "commit", "-q", "-m", name)
	}
	tk, _ = r.s.board.Update(tk.ID, func(x *store.Ticket) error {
		x.Stage, x.Worktree, x.Branch, x.Base = stage, wt, name, base
		x.Sessions = map[string]string{roleBuilder: builderID}
		return nil
	})
	return tk
}

func TestApprovingCatchesUpWithAMovedTrunk(t *testing.T) {
	r := newTrunkRepo(t)
	fakeGH(t)
	s := r.s
	clean := r.ticketOn("feature", "review", "feature.txt", "new\n")
	clashing := r.ticketOn("clash", "review", "shared.txt", "one\nTWO here\nthree\n")
	r.land("shared.txt", "one\ntwo, changed on main\nthree\n", "main moves on")

	// The error is only the reviewer not starting, with no claude here.
	s.moveTicket(clean.ID, "merged", "")
	got, _ := s.board.Get(clean.ID)
	if got.Stage != "build" || got.Merging || got.CatchUp == nil || got.CatchUp.Conflicts || !got.CatchUp.Approved {
		t.Fatalf("approved behind the trunk: %+v", got)
	}
	if r := lastRound(got); r == nil || r.Kind != "main" {
		t.Fatalf("no check of what the trunk brought in: %+v", got.Rounds)
	}
	if b, _ := os.ReadFile(filepath.Join(clean.Worktree, "shared.txt")); !strings.Contains(string(b), "changed on main") {
		t.Fatalf("the trunk wasn't merged in: %q", b)
	}

	// The check finds nothing, and the reviewer updates the walkthrough.
	s.board.SaveDoc(clean.ID, "guide", `{"steps":[{"part":"users","title":"x","file":"feature.txt","start":1,"end":1,"say":"x"}]}`)
	s.board.Update(clean.ID, func(x *store.Ticket) error { x.Rounds[len(x.Rounds)-1].Phase = "guide"; return nil })
	got, _ = s.board.Get(clean.ID)
	if _, err := s.saveGuide(got, `{"steps":[{"part":"users","title":"x","file":"feature.txt","start":1,"end":1,"say":"x"}]}`); err != nil {
		t.Fatal(err)
	}
	if got, _ = s.board.Get(clean.ID); got.Stage != "review" || !got.Merging || got.CatchUp != nil {
		t.Fatalf("caught up cleanly, the approval didn't stand: %+v", got)
	}
	// Approved before it had a pull request, standing opens it.
	if got.PR != 7 {
		t.Fatalf("the approval stood with no pull request opened: %+v", got)
	}

	// Its turn in the merge lane comes once the other has landed.
	s.board.Update(clean.ID, func(x *store.Ticket) error { x.Stage, x.Merging = "merged", false; return nil })
	// The error is only the absent builder not being told.
	s.moveTicket(clashing.ID, "merged", "")
	got, _ = s.board.Get(clashing.ID)
	if got.Stage != "build" || got.CatchUp == nil || !got.CatchUp.Conflicts || len(got.Rounds) != 0 {
		t.Fatalf("conflicting with the trunk: %+v", got)
	}
	if out, _ := exec.Command("git", "-C", clashing.Worktree, "status", "--porcelain").CombinedOutput(); len(strings.TrimSpace(string(out))) != 0 {
		t.Fatalf("the worktree was left mid-merge: %s", out)
	}
}

// TestAnApprovedTicketLeftWithoutAPullRequestGetsOne: one already stuck
// approved with no pull request - a catch-up stood in for opening it - has it
// opened by the board's watch, as approving asked.
func TestAnApprovedTicketLeftWithoutAPullRequestGetsOne(t *testing.T) {
	r := newTrunkRepo(t)
	fakeGH(t)
	s := r.s
	tk := r.ticketOn("stuck", "review", "fix.txt", "fixed\n")
	s.board.Update(tk.ID, func(x *store.Ticket) error { x.Merging = true; return nil })

	s.followPRs()
	got, _ := s.board.Get(tk.ID)
	if got.PR != 7 || !got.Merging || got.Problem != "" {
		t.Fatalf("an approved ticket with no pull request: %+v", got)
	}
	if out := r.git(r.other, "ls-remote", "origin", "stuck"); out == "" {
		t.Fatal("its branch wasn't pushed")
	}
}

// TestEachStageStartsOnTheLatestTrunk: an agent starting on a ticket has its
// worktree brought up to the trunk and is told what landed since the code was
// last read; a part hears of what landed since its parent was scoped.
func TestEachStageStartsOnTheLatestTrunk(t *testing.T) {
	r := newTrunkRepo(t)
	s := r.s

	planned := r.ticketOn("plan-me", "plan", "", "")
	if _, news := s.startNews(planned, rolePlanner); news != "" {
		t.Fatalf("told of a trunk that didn't move: %q", news)
	}
	r.land("migrations/007.sql", "create table a;\n", "Add migration 007")
	got, news := s.startNews(planned, rolePlanner)
	if !strings.Contains(news, "Add migration 007") || !strings.Contains(news, "raise it") {
		t.Fatalf("the planner is told %q", news)
	}
	if _, err := os.Stat(filepath.Join(planned.Worktree, "migrations", "007.sql")); err != nil {
		t.Fatal("the worktree wasn't brought up to the trunk")
	}
	if _, again := s.startNews(got, roleBuilder); again != "" {
		t.Fatalf("the builder after it is told again: %q", again)
	}

	parent := r.ticketOn("parent", "scope", "", "")
	if _, err := s.report(parent.ID, agentReport{Role: roleScope, Verb: "split", Args: []string{"Second part"}, Body: "x"}); err != nil {
		t.Fatal(err)
	}
	var part store.Ticket
	for _, x := range s.board.List() {
		if x.Parent == parent.ID {
			part = x
		}
	}
	r.land("first.txt", "first part\n", "First part lands")
	part, err := s.ensureWorktree(part)
	if err != nil {
		t.Fatal(err)
	}
	if _, news := s.startNews(part, rolePlanner); !strings.Contains(news, "First part lands") {
		t.Fatalf("the part's planner is told %q", news)
	}
}

// TestAReviewRoundStartsOnTheLatestTrunk: the trunk is merged into a branch
// before each round of review; conflicts go to the builder, and no round
// starts until it has resolved them.
func TestAReviewRoundStartsOnTheLatestTrunk(t *testing.T) {
	r := newTrunkRepo(t)
	s := r.s
	clean := r.ticketOn("feature", "build", "feature.txt", "new\n")
	clashing := r.ticketOn("clash", "build", "shared.txt", "one\nTWO here\nthree\n")
	r.land("shared.txt", "one\ntwo, changed on main\nthree\n", "main moves on")

	// The error is only the reviewer not starting, with no claude here.
	got, conflicts, _ := s.beginRound(clean, false)
	if conflicts || len(got.Rounds) != 1 {
		t.Fatalf("a clean merge before review: conflicts %v, rounds %+v", conflicts, got.Rounds)
	}
	if b, _ := os.ReadFile(filepath.Join(clean.Worktree, "shared.txt")); !strings.Contains(string(b), "changed on main") {
		t.Fatalf("the trunk wasn't merged in: %q", b)
	}

	s.board.SaveDoc(clashing.ID, "pr", "Clash\n\nx")
	reply, err := s.ready(clashing, roleBuilder, "done")
	if err != nil || !strings.Contains(reply, "git merge origin/main") {
		t.Fatalf("the builder is told %q, %v", reply, err)
	}
	got, _ = s.board.Get(clashing.ID)
	if got.Stage != "build" || len(got.Rounds) != 0 {
		t.Fatalf("conflicting before review: %+v", got)
	}
	if out := r.git(clashing.Worktree, "status", "--porcelain"); out != "" {
		t.Fatalf("the worktree was left mid-merge: %s", out)
	}

	// Resolved, the round's reviewer hears what landed meanwhile.
	r.git(clashing.Worktree, "merge", "-q", "-s", "ours", "origin/main")
	_, news, conflicts, err := s.refresh(got)
	if err != nil || conflicts || !strings.Contains(news, "main moves on") {
		t.Fatalf("after resolving, the round is told %q (%v, %v)", news, conflicts, err)
	}
}

// TestAnsweringTheReaderWithoutNewCodeNeedsNoReviewer: sent back with only
// questions, a builder that commits nothing hands straight back to the reader;
// new commits get a reviewer. Skipping a round under way ends it.
func TestAnsweringTheReaderWithoutNewCodeNeedsNoReviewer(t *testing.T) {
	r := newTrunkRepo(t)
	s := r.s
	tk := r.ticketOn("feature", "review", "feature.txt", "new\n")
	s.board.SaveDoc(tk.ID, "pr", "Feature\n\nx")

	// The errors are only the absent builder not being told.
	s.moveTicket(tk.ID, "build", "why a txt file?")
	tk, _ = s.board.Get(tk.ID)
	if _, err := s.ready(tk, roleBuilder, "answered"); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.board.Get(tk.ID); got.Stage != "review" || len(got.Rounds) != 0 {
		t.Fatalf("answered with no new code: %+v", got)
	}

	s.moveTicket(tk.ID, "build", "rename it")
	r.git(tk.Worktree, "mv", "feature.txt", "feature.md")
	r.git(tk.Worktree, "commit", "-q", "-m", "rename")
	tk, _ = s.board.Get(tk.ID)
	s.ready(tk, roleBuilder, "renamed") // the reviewer doesn't start, with no claude here
	got, _ := s.board.Get(tk.ID)
	if got.Stage != "build" || len(got.Rounds) != 1 {
		t.Fatalf("new code went unreviewed: %+v", got)
	}

	s.moveTicket(tk.ID, "review", "")
	if got, _ = s.board.Get(tk.ID); got.Stage != "review" || got.Rounds[0].Phase != "done" {
		t.Fatalf("skipped to review mid-round: %+v", got.Rounds)
	}

	// Talked over with the reader in their review: nothing new stays there,
	// a commit goes to a reviewer and voids an approval given before it.
	if _, err := s.ready(got, roleBuilder, "talked"); err != nil {
		t.Fatal(err)
	}
	if got, _ = s.board.Get(tk.ID); got.Stage != "review" || len(got.Rounds) != 1 {
		t.Fatalf("nothing new, from their review: %+v", got)
	}
	s.board.Update(tk.ID, func(x *store.Ticket) error { x.Merging = true; return nil })
	r.write(filepath.Join(tk.Worktree, "feature.md"), "changed\n")
	r.git(tk.Worktree, "commit", "-q", "-am", "as discussed")
	got, _ = s.board.Get(tk.ID)
	s.ready(got, roleBuilder, "changed as discussed")
	if got, _ = s.board.Get(tk.ID); got.Stage != "build" || got.Merging || len(got.Rounds) != 2 || got.ReviewedAt != got.HandedAt {
		t.Fatalf("changed in their review: %+v", got)
	}
}

// TestAPlanIsWrittenInSlicesTheBuilderCommitsOneByOne: the planner writes
// the build order as a few slices, its reviewer checks the order
// and the writing, and the builder commits each slice on its own.
func TestAPlanIsWrittenInSlicesTheBuilderCommitsOneByOne(t *testing.T) {
	tk := store.Ticket{ID: "CAS-1", Title: "Services", Branch: "cas-1"}
	for _, scoped := range []bool{false, true} {
		p := planPrompt(prompts{}, tk, "origin/main", "", "the ticket", "", scoped)
		for _, want := range []string{"## Components", "## How they fit", "## Contracts", "## Traps", "## Decisions", "## Slices", "<details><summary>Evidence</summary>", "Usually 2 to 6", "read on its own", "one line saying what it will do is the whole plan"} {
			if !strings.Contains(p, want) {
				t.Errorf("the plan prompt (scoped %v) lacks %q", scoped, want)
			}
		}
		if strings.Contains(p, "## Shapes") || strings.Contains(p, "For the builder") {
			t.Error("the plan prompt still asks for the old sections")
		}
	}
	if p := planPrompt(prompts{}, tk, "origin/main", "", "t", "", true); !strings.Contains(p, "dv ticket ask") || strings.Contains(p, "Ask the reader about them with AskUserQuestion") {
		t.Error("a scoped ticket's undecided product choices should go to its scoper")
	}
	if p := planReviewPrompt(prompts{}, tk, "origin/main", "", "t", "the plan"); !strings.Contains(p, "Where the plan has slices, they are right") || !strings.Contains(p, "propose it whole") || !strings.Contains(p, "written as the reader needs it") || strings.Contains(p, "no simpler design meets") {
		t.Error("the plan reviewer doesn't check the slices, propose another slicing, prefer the right design and check the writing")
	}
	if p := buildPrompt(prompts{}, tk, "origin/main"); !strings.Contains(p, "one commit per slice") {
		t.Error("the builder isn't told to commit slice by slice")
	}
	// Nothing the later agents follow is folded away from the reader.
	if p := scopePrompt(prompts{}, tk, "origin/main", ""); !strings.Contains(p, "## What changes") || !strings.Contains(p, "## Acceptance criteria") || strings.Contains(p, "<details>") || strings.Contains(p, "Decided with the reader") || strings.Contains(p, "150-400 words") {
		t.Error("the scoper isn't asked for a short ticket with nothing folded")
	}
	if p := planReviewPrompt(prompts{}, tk, "origin/main", "", "t", "the plan"); !strings.Contains(p, "No edge case is missed") || !strings.Contains(p, "ready for production") {
		t.Error("the plan reviewer doesn't check edge cases and readiness for production")
	}
	if p := reviewPrompt(prompts{}, store.Ticket{ID: "CAS-1", Branch: "cas-1", Sliced: true}, "origin/main", builtinReviews[0], nil, true); !strings.Contains(p, "falls between two slices") {
		t.Error("the whole-branch review of a sliced ticket doesn't look between the slices")
	}
	// A slice's reviewers judge it against its slice, not the whole plan.
	slice := store.Ticket{ID: "CAS-2", Title: "Deploy", Branch: "cas-2", Parent: "CAS-1", Slice: 1}
	if p := reviewPrompt(prompts{}, slice, "cas-1", builtinReviews[0], nil, true); !strings.Contains(p, "review it against its slice") {
		t.Error("a slice's reviewer isn't told it is a slice")
	}
}

// TestNoChecksJustAfterAPushIsNotNoCI: GitHub lists a push's checks a while
// after it, so a pull request with none listed then waits; longer for a branch
// with workflows of its own.
func TestNoChecksJustAfterAPushIsNotNoCI(t *testing.T) {
	plain, withCI := t.TempDir(), t.TempDir()
	os.MkdirAll(filepath.Join(withCI, ".github", "workflows"), 0o755)
	ago := func(d time.Duration) time.Time { return time.Now().Add(-d) }
	for _, c := range []struct {
		wt   string
		at   time.Time
		want bool
	}{
		{plain, time.Time{}, false},
		{plain, ago(10 * time.Second), true},
		{plain, ago(3 * time.Minute), false},
		{withCI, ago(3 * time.Minute), true},
		{withCI, ago(11 * time.Minute), false},
	} {
		if got := checksDue(store.Ticket{Worktree: c.wt, PushedAt: c.at}); got != c.want {
			t.Errorf("pushed %v ago, workflows %v: due %v", time.Since(c.at).Round(time.Second), c.wt == withCI, got)
		}
	}
}

// TestApprovingNeverMergesWhatTheReaderHasntSeen: a builder that commits
// after the ticket reached the reader, without handing it on, has that
// reviewed when the reader approves; work not committed can't be approved.
func TestApprovingNeverMergesWhatTheReaderHasntSeen(t *testing.T) {
	r := newTrunkRepo(t)
	s := r.s
	tk := r.ticketOn("feature", "build", "feature.txt", "new\n")
	s.moveTicket(tk.ID, "review", "")
	tk, _ = s.board.Get(tk.ID)
	handed := tk.HandedAt
	if handed == "" {
		t.Fatal("reaching the reader didn't record the branch's commit")
	}

	r.write(filepath.Join(tk.Worktree, "feature.txt"), "half done\n")
	if _, err := s.moveTicket(tk.ID, "merged", ""); err == nil || !strings.Contains(err.Error(), "hasn't committed") {
		t.Fatalf("approved over uncommitted work: %v", err)
	}
	r.git(tk.Worktree, "commit", "-q", "-am", "changed in conversation")

	// The reviewer doesn't start, with no claude here.
	s.moveTicket(tk.ID, "merged", "")
	got, _ := s.board.Get(tk.ID)
	if got.Stage != "build" || got.Merging || len(got.Rounds) != 1 || got.ReviewedAt != handed {
		t.Fatalf("approved over commits the reader hadn't seen: %+v", got)
	}
}

// TestATicketWithNothingToDoClosesOnTheReadersWord: an agent finding the work
// already done says so; the reader closes it as merged, which releases what
// waits for it, or tells the agent what's left.
func TestATicketWithNothingToDoClosesOnTheReadersWord(t *testing.T) {
	s := boardServer(t)
	tk, _ := s.board.Add(store.Ticket{Title: "New secret opens as Edit"})
	tk, _ = s.board.Update(tk.ID, func(x *store.Ticket) error {
		x.Stage = "scope"
		x.Sessions = map[string]string{roleScope: plannerID}
		return nil
	})
	waiting, _ := s.board.Add(store.Ticket{Title: "After it", After: []string{tk.ID}})

	if _, err := s.report(tk.ID, agentReport{Role: rolePlanner, Verb: "nothing", Args: []string{"done"}}); err == nil {
		t.Fatal("a planner said nothing to do of a ticket still in Scope")
	}
	if _, err := s.report(tk.ID, agentReport{Role: roleScope, Verb: "nothing"}); err == nil {
		t.Fatal("nothing to do, with no reason")
	}
	if _, err := s.report(tk.ID, agentReport{Role: roleScope, Verb: "nothing", Args: []string{"#133 fixed both dialogs; its test passes"}}); err != nil {
		t.Fatal(err)
	}
	decide := func(body string) int {
		r := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body))
		r.SetPathValue("id", tk.ID)
		w := httptest.NewRecorder()
		s.handleNothing(w, r)
		return w.Code
	}

	// Telling the agent fails here, with no session running; the finding is cleared all the same.
	decide(`{"close":false,"note":"the Secrets page still does it"}`)
	if got, _ := s.board.Get(tk.ID); got.Nothing != nil || got.Stage != "scope" {
		t.Fatalf("disputed: %+v", got)
	}

	s.report(tk.ID, agentReport{Role: roleScope, Verb: "nothing", Args: []string{"#133 fixed both dialogs"}})
	if code := decide(`{"close":true}`); code != http.StatusOK {
		t.Fatalf("closing: %d", code)
	}
	got, _ := s.board.Get(tk.ID)
	if got.Stage != "merged" || got.Nothing == nil || got.Nothing.Why != "#133 fixed both dialogs" {
		t.Fatalf("closed: %+v", got)
	}
	for _, v := range s.ticketViews() {
		if v.ID == waiting.ID && len(v.Blocked) != 0 {
			t.Fatalf("what waits for it is still held: %v", v.Blocked)
		}
	}
}

// TestTheReadersCommentsEachGetAnAnswer: a comment sent on a document waits on
// its author, who answers it by ID before handing on; one on the code is
// answered in its review thread. The reader resolves, or replies again.
func TestTheReadersCommentsEachGetAnAnswer(t *testing.T) {
	s := boardServer(t)
	tk, _ := s.board.Add(store.Ticket{Title: "Speed up uploads"})
	tk, _ = s.board.Update(tk.ID, func(x *store.Ticket) error {
		x.Stage = "plan"
		x.Sessions = map[string]string{rolePlanner: plannerID, roleBuilder: builderID}
		x.Comments = []store.DocComment{{ID: "C1", Doc: "plan", Quote: "use a pool", Thread: []store.CommentPost{{By: "you", Text: "why not a queue?"}}}}
		return nil
	})

	if _, err := s.ready(tk, rolePlanner, ""); err == nil || !strings.Contains(err.Error(), "C1") {
		t.Fatalf("handed on with a comment unanswered: %v", err)
	}
	if _, err := s.replyToComment(tk, roleBuilder, []string{"C1", "answered", "x"}); err == nil {
		t.Fatal("the builder answered a comment on the plan")
	}
	if _, err := s.replyToComment(tk, rolePlanner, []string{"C1", "answered", "A queue reorders; the plan says why."}); err != nil {
		t.Fatal(err)
	}
	tk, _ = s.board.Get(tk.ID)
	if c := tk.Comments[0]; c.Waiting() || len(c.Thread) != 2 || c.Thread[1].Kind != "answered" {
		t.Fatalf("the answer: %+v", c)
	}
	if s.unanswered(tk, rolePlanner) != "" {
		t.Fatal("still waiting once answered")
	}
	if !strings.Contains(replyRule(tk, "plan"), "write that into the plan") {
		t.Fatal("an answer that decides something isn't sent into the plan")
	}

	// The reader resolves it, then takes it up again.
	post := func(path, body string) int {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest("POST", path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Host = "127.0.0.1" // as dv's guard has it
		s.Handler("").ServeHTTP(rec, req)
		return rec.Code
	}
	if code := post("/api/board/"+tk.ID+"/comments/C1", `{"resolved":true}`); code != 200 {
		t.Fatalf("resolving: %d", code)
	}
	if tk, _ = s.board.Get(tk.ID); !tk.Comments[0].Resolved {
		t.Fatal("not resolved")
	}
	// Past Plan, the planner can't act on a reply.
	s.board.Update(tk.ID, func(x *store.Ticket) error { x.Stage = "build"; return nil })
	if code := post("/api/board/"+tk.ID+"/comments/C1", `{"text":"and memory?"}`); code == 200 {
		t.Fatal("a reply went to the planner after Plan")
	}

	// A comment on the code is answered in its thread.
	th, err := s.store.AddThread(&store.Thread{File: "a.go", Side: "new", StartLine: 3, EndLine: 3}, "this leaks", "you")
	if err != nil {
		t.Fatal(err)
	}
	tk, _ = s.board.Update(tk.ID, func(x *store.Ticket) error { x.CodeThreads = []store.SentThread{{ID: th.ID, Sent: 1}}; return nil })
	if got := s.unanswered(tk, roleBuilder); got != th.ID {
		t.Fatalf("the code comment isn't waiting on the builder: %q", got)
	}
	if _, err := s.replyToComment(tk, roleBuilder, []string{th.ID, "changed", "Closed it in the defer."}); err != nil {
		t.Fatal(err)
	}
	for _, x := range s.store.Threads() {
		if x.ID == th.ID && (len(x.Comments) != 2 || x.Comments[1].Author != roleBuilder || x.Resolved) {
			t.Fatalf("the builder's answer in the thread: %+v", x)
		}
	}
	if s.unanswered(tk, roleBuilder) != "" {
		t.Fatal("still waiting on the builder once answered")
	}
}

func TestATicketWaitsForOthersButNeverInALoop(t *testing.T) {
	s := boardServer(t)
	a, _ := s.board.Add(store.Ticket{Title: "Schema"})
	b, _ := s.board.Add(store.Ticket{Title: "API"})
	c, _ := s.board.Add(store.Ticket{Title: "UI"})
	patch := func(id, body string) (int, string) {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest("PATCH", "/api/board/"+id, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Host = "127.0.0.1"
		s.Handler("").ServeHTTP(rec, req)
		return rec.Code, rec.Body.String()
	}
	if code, out := patch(c.ID, `{"after":["`+b.ID+`","`+a.ID+`"]}`); code != 200 {
		t.Fatalf("waiting for two: %d %s", code, out)
	}
	if got, _ := s.board.Get(c.ID); len(got.After) != 2 {
		t.Fatalf("waits for %v", got.After)
	}
	patch(b.ID, `{"after":["`+a.ID+`"]}`)
	// A waiting for C would loop: C waits for B, which waits for A.
	if code, out := patch(a.ID, `{"after":["`+c.ID+`"]}`); code != 400 || !strings.Contains(out, a.ID+" can't wait for "+c.ID) {
		t.Fatalf("a loop: %d %s", code, out)
	}
	if code, _ := patch(a.ID, `{"after":["`+a.ID+`"]}`); code == 200 {
		t.Fatal("a ticket waited for itself")
	}
	if code, _ := patch(c.ID, `{"after":["`+b.ID+`"]}`); code != 200 {
		t.Fatal("couldn't stop waiting for one")
	}
	if got, _ := s.board.Get(c.ID); len(got.After) != 1 || got.After[0] != b.ID {
		t.Fatalf("after taking one off: %v", got.After)
	}
}
