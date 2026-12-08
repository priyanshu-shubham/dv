package server

import (
	"cmp"
	"slices"
	"time"

	"dv/internal/store"
)

// Approved tickets reach the trunk through one lane. Each merge leaves every
// other approved branch behind, so racing them has each loser catch up, be
// reviewed and run CI again only to fall behind once more; in the lane each
// catches up once, after what's ahead of it has landed.

// inLane is an approval that still stands: waiting to merge, or catching up
// as it was about to. One resolving conflicts keeps its place: giving it up
// would have the next catch up with a trunk about to move again.
func inLane(t store.Ticket) bool {
	if t.Archived || t.Stage == "merged" || t.Slice > 0 {
		return false
	}
	return t.Merging || t.CatchUp != nil && t.CatchUp.Approved
}

// withdraw is the reader taking the approval back, its place in the lane with
// it.
func withdraw(t *store.Ticket) {
	t.Merging, t.ApprovedAt, t.MergeNext = false, time.Time{}, false
	if t.CatchUp != nil {
		c := *t.CatchUp
		c.Approved = false
		t.CatchUp = &c
	}
}

// mergeLine is the order approved tickets merge in: the lane's holder, then
// those waiting by priority and when they were approved.
func mergeLine(tickets []store.Ticket) []store.Ticket {
	var line []store.Ticket
	for _, t := range tickets {
		if inLane(t) && (t.MergeNext || t.Merging) {
			line = append(line, t)
		}
	}
	rank := func(t store.Ticket) int { return slices.Index(store.TicketPriorities, t.Priority) }
	slices.SortStableFunc(line, func(a, b store.Ticket) int {
		if a.MergeNext != b.MergeNext {
			if a.MergeNext {
				return -1
			}
			return 1
		}
		return cmp.Or(cmp.Compare(rank(a), rank(b)), a.ApprovedAt.Compare(b.ApprovedAt))
	})
	return line
}

// mergeLane is the ticket holding the lane, "" for none. A holder whose
// approval lapsed lets it go and the first waiting takes it. Call with
// boardMu held.
func (s *Server) mergeLane() string {
	for _, t := range s.board.List() {
		if t.MergeNext && !inLane(t) {
			s.board.Update(t.ID, func(x *store.Ticket) error { x.MergeNext = false; return nil })
		}
	}
	line := mergeLine(s.board.List())
	if len(line) == 0 {
		return ""
	}
	if !line[0].MergeNext {
		if _, err := s.board.Update(line[0].ID, func(x *store.Ticket) error { x.MergeNext = true; return nil }); err != nil {
			return ""
		}
	}
	return line[0].ID
}

// takeLane has the ticket being approved hold the lane if no one else does;
// false is its turn still to come. Call with boardMu held.
func (s *Server) takeLane(id string) (store.Ticket, bool, error) {
	t, err := s.board.Update(id, func(x *store.Ticket) error {
		if x.ApprovedAt.IsZero() {
			x.ApprovedAt = time.Now()
		}
		return nil
	})
	if err != nil {
		return t, false, err
	}
	if h := s.mergeLane(); h != "" && h != id {
		return t, false, nil
	}
	t, err = s.board.Update(id, func(x *store.Ticket) error { x.MergeNext = true; return nil })
	return t, err == nil, err
}

// mergesAfter is, by ticket, the one ahead of it in the lane.
func mergesAfter(tickets []store.Ticket) map[string]string {
	line := mergeLine(tickets)
	out := map[string]string{}
	for i := 1; i < len(line); i++ {
		out[line[i].ID] = line[i-1].ID
	}
	return out
}
