package server

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"dv/internal/agent"
	"dv/internal/gateway"
	"dv/internal/notify"
	"dv/internal/permit"
)

// A turn counts as over once idle has held this long: a terminal's record can
// read idle for a moment between steps.
const settleFor = 1500 * time.Millisecond

// bodyChars bounds what a notice quotes: a reply, a plan or a tool's input can
// run long.
const bodyChars = 4000

// raiseNotices tells the reader, through the center, of the requests waiting
// on them and of turns that end, until ctx does.
func (s *Server) raiseNotices(ctx context.Context) {
	changed, stop := s.permit.Watch()
	defer stop()
	// A terminal's busy and idle are only in its process record, so they are
	// looked at on a tick.
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	asked := map[string]bool{}
	var busy map[string]bool       // by session, as last seen; nil before the first look
	idle := map[string]time.Time{} // sessions gone idle from busy, since when
	done := map[string]string{}    // by session, its turn's notice
	for {
		waiting := s.Waiting()
		still := map[string]bool{}
		for _, r := range waiting {
			still[r.ID] = true
			if !asked[r.ID] {
				asked[r.ID] = true
				s.notices.Raise(s.askNotice(r))
			}
		}
		for id := range asked {
			if !still[id] {
				delete(asked, id)
				s.notices.Settle(id, "No longer waiting")
			}
		}

		// A folder first looked at only has its sessions noted: nothing ended yet.
		was := busy
		busy = map[string]bool{}
		sessions := map[string]agent.Activity{}
		for _, a := range s.agent.Activity() {
			busy[a.ID], sessions[a.ID] = a.Busy, a
			if a.Busy {
				delete(idle, a.ID)
				if id := done[a.ID]; id != "" {
					s.notices.Settle(id, "")
					delete(done, a.ID)
				}
			} else if was[a.ID] {
				idle[a.ID] = time.Now()
			}
		}
		for id, since := range idle {
			a, ok := sessions[id]
			if ok && time.Since(since) < settleFor {
				continue
			}
			delete(idle, id)
			// Waiting on the reader is not the end of a turn.
			if !ok || asking(waiting, id) {
				continue
			}
			if old := done[id]; old != "" {
				s.notices.Settle(old, "")
			}
			// A board agent's turn ending is the board going on as it should,
			// but for one that stopped short.
			if b, ok := s.boardSessions()[id]; ok && b.Role != roleChat {
				if n, stalled := s.stallNotice(b, id); stalled {
					done[id] = n.ID
					s.notices.Raise(n)
				}
				continue
			}
			n := s.doneNotice(a)
			act, ran := s.takeAction(id)
			failed := ran && s.agent.Failed(id)
			if ran && failed {
				n.Title = act.name + " did not finish"
			} else if ran {
				n.Title = act.name + " is done"
			}
			done[id] = n.ID
			s.notices.Raise(n)
			// One that failed stays, for the reader to see to.
			if act.close && !failed {
				s.agent.SetOpen(id, false)
			}
		}

		select {
		case <-changed:
		case <-tick.C:
		case <-ctx.Done():
			return
		}
	}
}

func asking(waiting []Asked, session string) bool {
	for _, r := range waiting {
		if r.Session == session {
			return true
		}
	}
	return false
}

func noticeID() string {
	var b [12]byte
	rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func (s *Server) doneNotice(a agent.Activity) notify.Notice {
	n := notify.Notice{
		ID: noticeID(), Kind: notify.Done, Session: a.ID,
		Title: "Claude finished", Where: redacted(a.Title), Body: redacted(a.Last),
	}
	if reply := s.agent.Reply(a.ID); reply != "" {
		n.Body, n.Format = clip(redacted(reply)), notify.Markdown
	}
	return n
}

func (s *Server) askNotice(r Asked) notify.Notice {
	n := notify.Notice{
		ID: r.ID, Kind: notify.Ask, Session: r.Session, Request: r.ID,
		Title: cmp.Or(r.By, "Claude") + " wants to " + r.Headline, Where: r.Title,
	}
	n.Body, n.Format = askBody(r.Request)
	n.Body = redacted(n.Body)
	n.Body = clip(n.Body)
	n.Choices, n.Answer = s.choices(r.Request)
	// A board agent's question is the board needing the reader, where it is answered.
	if b, ok := s.boardSessions()[r.Session]; ok {
		n.Board, n.Ticket, n.Title = true, b.Ticket, "The board needs your attention"
		n.Where = fmt.Sprintf("%s · the %s asks", b.Ticket, roleName[b.Role])
	}
	return n
}

func clip(s string) string {
	if len(s) <= bodyChars {
		return s
	}
	return strings.ToValidUTF8(s[:bodyChars], "") + "…"
}

// askBody is what a request is about, in a line or a block: the command, the
// file, the plan, the question.
func askBody(r *permit.Request) (string, string) {
	var in struct {
		Command   string `json:"command"`
		FilePath  string `json:"file_path"`
		Notebook  string `json:"notebook_path"`
		URL       string `json:"url"`
		Query     string `json:"query"`
		Plan      string `json:"plan"`
		Questions []struct {
			Question string `json:"question"`
		} `json:"questions"`
	}
	json.Unmarshal(r.Input, &in)
	switch r.Tool {
	case "Bash", "PowerShell":
		return in.Command, notify.Code
	case "Edit", "Write", "NotebookEdit":
		if len(r.Previews) == 0 {
			return in.FilePath + in.Notebook, ""
		}
		lines := make([]string, len(r.Previews))
		for i, p := range r.Previews {
			lines[i] = p.Path
			if p.Diff != nil {
				lines[i] += fmt.Sprintf("  +%d −%d", p.Diff.Additions, p.Diff.Deletions)
			}
		}
		return strings.Join(lines, "\n"), ""
	case "WebFetch":
		return in.URL, ""
	case "WebSearch":
		return in.Query, ""
	case "ExitPlanMode":
		return in.Plan, notify.Markdown
	case "AskUserQuestion":
		qs := make([]string, len(in.Questions))
		for i, q := range in.Questions {
			qs[i] = q.Question
		}
		return strings.Join(qs, "\n"), ""
	case permit.SecretsTool:
		var held struct {
			Found []gateway.Finding `json:"found"`
		}
		json.Unmarshal(r.Input, &held)
		lines := make([]string, len(held.Found))
		for i, f := range held.Found {
			lines[i] = f.Name + "  " + f.Preview
			if f.Detail != "" {
				lines[i] += "  · " + f.Detail
			}
		}
		return strings.Join(lines, "\n"), ""
	case permit.ElicitTool:
		var e permit.Elicitation
		json.Unmarshal(r.Input, &e)
		return strings.TrimSpace(e.Message + "\n" + e.URL), ""
	}
	return string(r.Input), notify.Code
}

// choices are the answers a request can take away from the page: its options,
// or a lone question's, picked from. A question taking several answers, or
// one of several questions, is answered in dv.
func (s *Server) choices(r *permit.Request) ([]string, func(int) error) {
	if r.Tool == permit.ElicitTool {
		var e permit.Elicitation
		json.Unmarshal(r.Input, &e)
		content, ok := e.Defaults()
		if !ok {
			return nil, nil
		}
		if e.Mode == "url" {
			content = nil
		}
		return []string{"Accept", "Decline"}, func(i int) error {
			return s.answer(r.ID, permit.Answer{Allow: i == 0, Content: content})
		}
	}
	if r.Tool != "AskUserQuestion" {
		labels := make([]string, len(r.Options))
		for i, o := range r.Options {
			labels[i] = o.Label
		}
		return labels, func(i int) error {
			o := r.Options[i]
			return s.answer(r.ID, permit.Answer{Allow: o.Allow, Suggestion: o.Suggestion})
		}
	}
	var in struct {
		Questions []struct {
			Question    string `json:"question"`
			MultiSelect bool   `json:"multiSelect"`
			Options     []struct {
				Label   string `json:"label"`
				Preview string `json:"preview"`
			} `json:"options"`
		} `json:"questions"`
	}
	if json.Unmarshal(r.Input, &in) != nil || len(in.Questions) != 1 || in.Questions[0].MultiSelect {
		return nil, nil
	}
	q := in.Questions[0]
	labels := make([]string, len(q.Options))
	for i, o := range q.Options {
		labels[i] = o.Label
	}
	return labels, func(i int) error {
		a := permit.Answer{Allow: true, Answers: map[string]string{q.Question: labels[i]}}
		// The drawing of the option picked goes with it, as the page sends it.
		if p := q.Options[i].Preview; p != "" {
			b, _ := json.Marshal(map[string]string{"preview": p})
			a.Annotations = map[string]json.RawMessage{q.Question: b}
		}
		return s.answer(r.ID, a)
	}
}

func (s *Server) answer(id string, a permit.Answer) error {
	if !s.permit.Answer(id, a) {
		return notify.ErrGone
	}
	return nil
}
