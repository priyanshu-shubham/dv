package server

import (
	"encoding/json"
	"net/http"
	"strings"

	"dv/internal/store"
)

// promptsPref is the repository's rewrites of its agents' prompt parts:
// { key: text }, "" for a part it leaves out.
const promptsPref = "board:prompts"

// promptPart is a part of an agent's prompt the repository may rewrite: its
// guidance. What ties an agent to the board - the documents it is given, the
// `dv ticket` commands and the words they take - stays dv's.
type promptPart struct {
	Key  string `json:"key"`
	Name string `json:"name"`
	Note string `json:"note,omitempty"`
	Text string `json:"text"`
}

var promptParts = []promptPart{
	{Key: "writing", Name: "Writing style", Note: "How the ticket, the plan and the pull request's description read. Shared by the scoper, the planner and the builder.", Text: readable},
	{Key: "findings", Name: "How findings are written", Note: "Shared by every reviewer, the plan's included.", Text: briefFinding},

	{Key: "scope.approach", Name: "What a ticket says", Text: scopeApproach},
	{Key: "scope.shape", Name: "The ticket's layout", Text: scopeShape},
	{Key: "scope.split", Name: "Splitting a ticket", Note: "dv files the parts as sub-tickets with `dv ticket split`, which stays as it is.", Text: scopeSplit},
	{Key: "scope.own", Name: "Your instructions to the scoper"},

	{Key: "plan.approach", Name: "How to plan", Text: planApproach},
	{Key: "plan.interface", Name: "The interface", Text: planInterface},
	{Key: "plan.alone", Name: "Reading on its own", Text: planAlone},
	{Key: "plan.slices", Name: "Slicing", Text: planSlices},
	{Key: "plan.design", Name: "Design and length", Text: planDesign},
	{Key: "plan.shape", Name: "The plan's layout", Note: "dv builds a plan slice by slice from its `## Slices` section, each slice a `### N. heading` with everything under it. Keep that form for slice-by-slice builds; a plan without it is built whole.", Text: planShape},
	{Key: "plan.own", Name: "Your instructions to the planner"},

	{Key: "planreview.checks", Name: "What the plan's reviewer checks", Text: planReviewChecks},
	{Key: "planreview.own", Name: "Your instructions to the plan's reviewer"},

	{Key: "build.approach", Name: "How to build", Note: "For a ticket built whole. A slice built as a ticket of its own keeps dv's words, as they tie it to its parent.", Text: buildApproach},
	{Key: "build.pr", Name: "The pull request", Text: prRule},
	{Key: "build.own", Name: "Your instructions to the builder"},

	{Key: "review.reading", Name: "How a reviewer reads the change", Note: "Not the test reviewer, which never sees the plan.", Text: reviewOrder},
	{Key: "review.correctness", Name: "The correctness review", Text: builtinReviews[0].text},
	{Key: "review.quality", Name: "The code quality review", Text: builtinReviews[1].text},
	{Key: "review.tests", Name: "The test value review", Text: builtinReviews[2].text},
	{Key: "review.report", Name: "What makes a finding", Text: reviewReport},
	{Key: "review.own", Name: "Your instructions to every reviewer"},
}

// prompts are the words a repository's agents get: dv's, but for the parts it
// has rewritten. With mark, each part comes wrapped for the Settings editor
// to find.
type prompts struct {
	own  map[string]string
	mark bool
}

func (s *Server) prompts() prompts {
	var own map[string]string
	json.Unmarshal(s.prefs.All()[promptsPref], &own)
	return prompts{own: own}
}

// A marked part runs from inlineStart or blockStart through its key to
// partEnd.
const (
	inlineStart = "\x00"
	blockStart  = "\x01"
	partEnd     = "\x02"
)

func (p prompts) text(key string) string {
	text, ok := p.own[key]
	if !ok {
		for _, d := range promptParts {
			if d.Key == key {
				text = d.Text
			}
		}
	}
	return strings.TrimSpace(text)
}

// raw is a part's text, to run on into what follows.
func (p prompts) raw(key string) string {
	if p.mark {
		return inlineStart + key + partEnd
	}
	return p.text(key)
}

// part is a part as a paragraph of its own; nothing when left out.
func (p prompts) part(key string) string {
	if p.mark {
		return blockStart + key + partEnd
	}
	if text := p.text(key); text != "" {
		return text + "\n\n"
	}
	return ""
}

// promptSegment is a run of a prompt as sent: dv's fixed words, or a part,
// which is a paragraph of its own when Block.
type promptSegment struct {
	Text  string `json:"text,omitempty"`
	Part  string `json:"part,omitempty"`
	Block bool   `json:"block,omitempty"`
}

func segments(marked string) []promptSegment {
	var out []promptSegment
	for marked != "" {
		i := strings.IndexAny(marked, inlineStart+blockStart)
		if i < 0 {
			return append(out, promptSegment{Text: marked})
		}
		if i > 0 {
			out = append(out, promptSegment{Text: marked[:i]})
		}
		e := i + strings.Index(marked[i:], partEnd)
		out = append(out, promptSegment{Part: marked[i+1 : e], Block: marked[i] == blockStart[0]})
		marked = marked[e+1:]
	}
	return out
}

type promptView struct {
	Key      string          `json:"key"`
	Name     string          `json:"name"`
	Note     string          `json:"note,omitempty"`
	Segments []promptSegment `json:"segments"`
}

// handlePrompts shows every prompt the board's agents get, in full as sent,
// for a made-up ticket, with the parts the repository may rewrite marked.
func (s *Server) handlePrompts(w http.ResponseWriter, r *http.Request) {
	p := prompts{mark: true}
	t := store.Ticket{ID: "DV-12", Title: "Export the board as CSV", Branch: "dv-12-export-csv"}
	sliced, slice := t, t
	sliced.Sliced = true
	slice.ID, slice.Slice, slice.Parent, slice.Branch = "DV-13", 2, t.ID, "dv-13-export-csv-2"
	ticket, plan := "(the approved ticket)", "(the plan)"
	found := store.Round{Findings: []store.Finding{{ID: "F1", Text: "(a finding)"}}}
	answered := store.Round{Findings: []store.Finding{{ID: "F1", Text: "(a finding)", Verdict: "taken", Reason: "(what the planner changed)"}}}
	failed := store.Round{Rechecks: 1, Findings: []store.Finding{{ID: "F1", Text: "(a finding)", Recheck: "fails", Note: "(what is still wrong)"}}}
	fixRound := store.Round{Findings: []store.Finding{{ID: "F1", By: "correctness", Text: "(a finding)"}}}
	rechecked := store.Round{Findings: []store.Finding{{ID: "F1", By: "correctness", Text: "(a finding)", Verdict: "fixed", Reason: "(what the builder did)"}}}
	caughtUp := t
	caughtUp.CatchUp = &store.CatchUp{Since: "1a2b3c4d", Conflicts: true}
	newWork := t
	newWork.Rounds = []store.Round{fixRound, {}}
	trunk := cmpOrStr(s.repo.DefaultBranch(), "main")

	views := []promptView{
		{Key: "scope", Name: "Scope", Segments: segments(scopePrompt(p, t, trunk, ""))},
		{Key: "plan", Name: "Plan", Note: "For a ticket that went through Scope. One planned straight from the Inbox asks the reader its product questions itself.", Segments: segments(planPrompt(p, t, trunk, "", ticket, "", true))},
		{Key: "plan-review", Name: "Plan review", Segments: segments(planReviewPrompt(p, t, trunk, "", ticket, plan))},
		{Key: "plan-judge", Name: "Plan review: the planner answers", Note: "Sent to the planner's session, with the findings.", Segments: segments(planJudgePrompt(found))},
		{Key: "plan-recheck", Name: "Plan review: the reviewer rechecks", Segments: segments(planRecheckPrompt(answered))},
		{Key: "plan-judge-again", Name: "Plan review: a failed answer", Segments: segments(planJudgePrompt(failed))},
		{Key: "build", Name: "Build", Segments: segments(buildPrompt(p, t, trunk))},
		{Key: "build-slice", Name: "Build a slice", Note: "A slice of a plan built slice by slice, as a ticket of its own.", Segments: segments(buildPrompt(p, slice, sliced.Branch))},
		{Key: "integrate", Name: "Bring the slices together", Segments: segments(integrationPrompt(p, sliced, 4, trunk))},
	}
	kinds := s.reviewKinds()
	for _, k := range kinds {
		var others []string
		for _, o := range kinds {
			if o.Default && o.Key != k.Key {
				others = append(others, o.Name)
			}
		}
		views = append(views, promptView{Key: "review:" + k.Key, Name: "Review: " + strings.ToLower(k.Name), Segments: segments(reviewPrompt(p, t, trunk, k, others, false))})
	}
	views = append(views,
		promptView{Key: "fix", Name: "Review: the builder answers", Segments: segments(fixPrompt(fixRound))},
		promptView{Key: "recheck", Name: "Review: the reviewer rechecks", Segments: segments(recheckPrompt(rechecked, "correctness"))},
		promptView{Key: "new-work", Name: "Review of new commits", Note: "A round after a clean one, which reads only what changed since.", Segments: segments(newWorkPrompt(p, newWork, trunk, "1a2b3c4d5e6f7a8b"))},
		promptView{Key: "catch-up", Name: "Catch-up check", Note: "Once an approved branch has merged in what landed on the trunk.", Segments: segments(catchUpPrompt(p, caughtUp, trunk))},
		promptView{Key: "guide", Name: "Walkthrough", Segments: segments(guidePrompt(trunk))},
	)
	writeJSON(w, http.StatusOK, map[string]any{"parts": promptParts, "prompts": views})
}
