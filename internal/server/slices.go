package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"dv/internal/gitx"
	"dv/internal/store"
)

// planSlice is one slice of a plan: its number, heading and whole section.
type planSlice struct {
	N     int
	Title string
	Body  string
}

var sliceHead = regexp.MustCompile(`^###\s+(\d+)\.\s+(.+?)\s*$`)

// parseSlices reads the slices out of a plan's "## Slices" section: each
// "### N. heading" with everything under it, folded layers included.
func parseSlices(plan string) []planSlice {
	var out []planSlice
	in := false
	for _, line := range strings.Split(plan, "\n") {
		if strings.HasPrefix(line, "## ") {
			in = strings.EqualFold(strings.TrimSpace(line[3:]), "Slices")
			continue
		}
		if !in {
			continue
		}
		if m := sliceHead.FindStringSubmatch(line); m != nil {
			n, _ := strconv.Atoi(m[1])
			out = append(out, planSlice{N: n, Title: m[2]})
		}
		if len(out) > 0 {
			s := &out[len(out)-1]
			s.Body += line + "\n"
		}
	}
	for i := range out {
		out[i].Body = strings.TrimSpace(out[i].Body) + "\n"
	}
	return out
}

// sliceParent says whether t is a slice of a sliced ticket, and that ticket.
func (s *Server) sliceParent(t store.Ticket) (store.Ticket, bool) {
	if t.Slice == 0 || t.Parent == "" {
		return store.Ticket{}, false
	}
	p, err := s.board.Get(t.Parent)
	return p, err == nil && p.Sliced
}

// baseOf is what a ticket's branch is made from and compared with: its
// parent's branch for a slice, else the trunk.
func (s *Server) baseOf(t store.Ticket) string {
	if p, ok := s.sliceParent(t); ok && p.Branch != "" {
		return p.Branch
	}
	return s.baseRef(false)
}

// handleSlicePlan is the reader approving the plan to be built slice by
// slice: a ticket for each, built one after another into this ticket's
// branch, which then becomes one pull request.
func (s *Server) handleSlicePlan(w http.ResponseWriter, r *http.Request) {
	if !s.drivesBoard() {
		writeErr(w, http.StatusConflict, errNotDriver)
		return
	}
	var req struct {
		Anyway bool `json:"anyway"`
	}
	json.NewDecoder(r.Body).Decode(&req)
	if err := s.checkWaits(r.PathValue("id"), "build", req.Anyway); err != nil {
		writeErr(w, http.StatusConflict, err)
		return
	}
	s.boardMu.Lock()
	defer s.boardMu.Unlock()
	t, err := s.sliceUp(r.PathValue("id"))
	if err != nil {
		writeErr(w, ticketStatus(err), err)
		return
	}
	writeJSON(w, http.StatusOK, t)
}

func (s *Server) sliceUp(id string) (store.Ticket, error) {
	t, err := s.board.Get(id)
	if err != nil {
		return t, err
	}
	if t.Stage != "plan" || t.Archived {
		return t, store.TicketError("a plan is built slice by slice as it is approved, in Plan")
	}
	plan, _ := s.board.Doc(t.ID, "plan")
	slices := parseSlices(plan)
	if len(slices) < 2 {
		return t, store.TicketError("the plan has fewer than two slices; approve it to build in one go")
	}
	if t, err = s.ensureWorktree(t); err != nil {
		return t, err
	}
	// The slices build on the trunk as it is now.
	if t, _, _, err = s.refresh(t); err != nil {
		return t, err
	}
	t, err = s.board.Update(t.ID, func(x *store.Ticket) error {
		x.Stage, x.Sliced, x.Ready, x.Problem = "build", true, false, ""
		x.Status = fmt.Sprintf("Built in %d slices, a ticket each", len(slices))
		return nil
	})
	if err != nil {
		return t, err
	}
	prev := ""
	for _, sl := range slices {
		c := store.Ticket{
			Title: sl.Title, Request: fmt.Sprintf("Slice %d of %d of %s, %q.", sl.N, len(slices), t.ID, t.Title),
			Parent: t.ID, Slice: sl.N, Labels: t.Labels, Priority: t.Priority, Risk: t.Risk, RiskWhy: t.RiskWhy,
			Stage: "build", Started: "build",
		}
		if prev != "" {
			c.After = []string{prev}
		}
		if c, err = s.board.Add(c); err != nil {
			return t, err
		}
		s.board.SaveDoc(c.ID, "ticket", sl.Body)
		s.board.SaveDoc(c.ID, "plan", plan)
		prev = c.ID
	}
	return t, nil
}

// sliceRevisionRule is how a planner revises a plan whose slices are
// tickets already.
const sliceRevisionRule = "Its slices are tickets already: keep each one's number and order, and change what it says. Mark what you change as revised during build, in every slice it affects, later ones included. `dv ticket write plan` saves it, carries it into each slice not yet merged and tells a builder at work on one that its slice changed."

// slicesOf is t's slice tickets, in their order.
func (s *Server) slicesOf(t store.Ticket) []store.Ticket {
	var out []store.Ticket
	for _, c := range s.board.List() {
		if c.Parent == t.ID && c.Slice > 0 && !c.Archived {
			out = append(out, c)
		}
	}
	slices.SortFunc(out, func(a, b store.Ticket) int { return a.Slice - b.Slice })
	return out
}

// reviseSlices saves t's revised plan and carries it into its slices not yet
// merged: the whole plan as each one's plan, its own section as its ticket.
// A merged slice keeps the plan it was built to.
func (s *Server) reviseSlices(t store.Ticket, plan string) (string, error) {
	kids := s.slicesOf(t)
	sections := map[int]planSlice{}
	for _, sl := range parseSlices(plan) {
		sections[sl.N] = sl
	}
	same := len(sections) == len(kids)
	for _, k := range kids {
		_, has := sections[k.Slice]
		same = same && has
	}
	if !same {
		return "", store.TicketError(fmt.Sprintf("keep the plan's %d slices, numbered as they are: each is a ticket already. Change what they say; a slice to add or drop is the reader's call", len(kids)))
	}
	if err := s.board.SaveDoc(t.ID, "plan", plan); err != nil {
		return "", err
	}
	var carried, changed, told []string
	for _, k := range kids {
		if k.Stage == "merged" {
			continue
		}
		sec := sections[k.Slice]
		if old, _ := s.board.Doc(k.ID, "plan"); old != plan {
			if err := s.board.SaveDoc(k.ID, "plan", plan); err != nil {
				return "", err
			}
		}
		carried = append(carried, k.ID)
		if old, _ := s.board.Doc(k.ID, "ticket"); old == sec.Body {
			continue
		}
		if err := s.board.SaveDoc(k.ID, "ticket", sec.Body); err != nil {
			return "", err
		}
		if _, err := s.board.Update(k.ID, func(x *store.Ticket) error { x.Title = sec.Title; return nil }); err != nil {
			return "", err
		}
		changed = append(changed, k.ID)
		// One with an open question hears of it with the answer.
		if k.Stage == "build" && k.Sessions[roleBuilder] != "" && k.Question == nil {
			if err := s.tell(k, roleBuilder, t.ID+"'s planner revised the plan, your slice included. `dv ticket show` prints it as it is now: build to that, and say in your commits where you change course for it."); err == nil {
				told = append(told, k.ID)
			}
		}
	}
	s.board.Update(t.ID, func(x *store.Ticket) error {
		x.Status = fmt.Sprintf("Built in %d slices, a ticket each", len(kids))
		return nil
	})
	out := "Saved the plan."
	if len(carried) > 0 {
		out += " Carried into " + strings.Join(carried, ", ") + "."
	}
	if len(changed) > 0 {
		out += " The slice itself changed in " + strings.Join(changed, ", ") + "."
	}
	if len(told) > 0 {
		out += " Told the builder of " + strings.Join(told, ", ") + "."
	}
	return out, nil
}

// askParentPlanner sends a slice builder's question to the planner of the
// plan the slice comes from. The slice waits in Build.
func (s *Server) askParentPlanner(t store.Ticket, q string) (string, error) {
	p, ok := s.sliceParent(t)
	switch {
	case q == "":
		return "", store.TicketError("say what the plan doesn't settle")
	case !ok || p.Sessions[rolePlanner] == "":
		return "", store.TicketError("this slice's plan has no planner to ask: ask the reader with AskUserQuestion")
	case t.Question != nil:
		return "", store.TicketError("your last question to the planner is still open")
	}
	t, err := s.board.Update(t.ID, func(x *store.Ticket) error {
		x.Question = &store.Question{Text: q, At: time.Now().UTC().Truncate(time.Second)}
		x.Ready, x.Status = false, "With "+p.ID+"'s planner"
		return nil
	})
	if err != nil {
		return "", err
	}
	return "Sent to " + p.ID + "'s planner. Stop here; its answer comes as your next message.", s.tell(p, rolePlanner, sliceQuestionPrompt(t, q))
}

// mergeSlice is the reader approving a slice: merged into its parent's
// branch, where the next slice starts from.
func (s *Server) mergeSlice(t, p store.Ticket) (store.Ticket, error) {
	if t.Branch == "" {
		return t, store.TicketError("there is nothing built to merge yet")
	}
	p, err := s.ensureWorktree(p)
	if err != nil {
		return t, err
	}
	clean, err := gitx.MergeIn(p.Worktree, t.Branch)
	if err != nil {
		return t, fmt.Errorf("could not merge into %s's branch: %w", p.ID, err)
	}
	if !clean {
		return t, store.TicketError(fmt.Sprintf("this slice conflicts with %s's branch, which moved after it started; send it back to its builder to bring that in", p.ID))
	}
	t, err = s.board.Update(t.ID, func(x *store.Ticket) error {
		x.Stage, x.Merging, x.Problem, x.Status = "merged", false, "", ""
		return nil
	})
	if err == nil {
		s.retire(t)
	}
	return t, err
}

// startSlices starts each slice once the one before it is merged, and, once
// all are, the sliced ticket's own builder, who brings them together.
func (s *Server) startSlices(views []ticketView) {
	byID := map[string]ticketView{}
	for _, v := range views {
		byID[v.ID] = v
	}
	for _, v := range views {
		if v.Archived || v.Stage != "build" || v.Sessions[roleBuilder] != "" || v.Problem != "" {
			continue
		}
		if p, ok := byID[v.Parent]; ok && p.Sliced && v.Slice > 0 && len(v.Blocked) == 0 {
			s.enter(v.Ticket, "inbox", "")
			continue
		}
		if !v.Sliced || len(v.Children) == 0 {
			continue
		}
		done := true
		for _, c := range v.Children {
			if k, ok := byID[c]; ok && !k.Archived && k.Slice > 0 && k.Stage != "merged" {
				done = false
			}
		}
		if done {
			t, err := s.board.Update(v.ID, func(x *store.Ticket) error { x.Status = "Bringing the slices together"; return nil })
			if err == nil {
				_, err = s.startRole(t, roleBuilder, t.Worktree, integrationPrompt(t, len(v.Children), s.baseRef(false)))
			}
			if err != nil {
				s.board.Update(v.ID, func(x *store.Ticket) error { x.Problem = err.Error(); return nil })
			}
		}
	}
}
