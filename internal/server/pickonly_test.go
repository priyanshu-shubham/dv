package server

import (
	"net/http/httptest"
	"strings"
	"testing"

	"dv/internal/store"
)

// TestAPickForOneTicketLeavesTheNextAlone: a model picked as a ticket starts
// is its own; one picked anywhere else is the role's for the tickets to come.
func TestAPickForOneTicketLeavesTheNextAlone(t *testing.T) {
	s := boardServer(t)
	one, _ := s.board.Add(store.Ticket{Title: "One"})
	patch := func(body string) {
		t.Helper()
		rec := httptest.NewRecorder()
		req := httptest.NewRequest("PATCH", "/api/board/"+one.ID, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Host = "127.0.0.1"
		s.Handler("").ServeHTTP(rec, req)
		if rec.Code != 200 {
			t.Fatalf("%s: %d %s", body, rec.Code, rec.Body)
		}
	}

	patch(`{"pick":{"role":"builder","model":"haiku","only":true}}`)
	if got, _ := s.board.Get(one.ID); got.Model["builder"] != "haiku" {
		t.Fatalf("the ticket's own pick: %v", got.Model)
	}
	if p, ok := s.boardPicks()["builder"]; ok {
		t.Fatalf("a pick for one ticket became the builder's for the next: %+v", p)
	}

	patch(`{"pick":{"role":"builder","model":"sonnet"}}`)
	if p := s.boardPicks()["builder"]; p.Model == nil || *p.Model != "sonnet" {
		t.Fatalf("a pick made in the ticket isn't kept for the next: %+v", p)
	}
}
