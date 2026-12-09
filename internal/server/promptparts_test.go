package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"dv/internal/store"
)

func TestRewrittenPartsReplaceDvsWords(t *testing.T) {
	tk := store.Ticket{ID: "DV-1", Title: "t", Branch: "dv-1"}
	p := prompts{own: map[string]string{
		"plan.slices": "Slice by layer: storage, then API, then UI.",
		"plan.design": "",
		"plan.own":    "Every plan here names its migration.",
	}}
	got := planPrompt(p, tk, "main", "", "the ticket", "", true)
	for _, want := range []string{"Slice by layer: storage, then API, then UI.\n\n", "Every plan here names its migration.\n\n", "`dv ticket write plan`", "dv ticket ask"} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q", want)
		}
	}
	if strings.Contains(got, "The first slice is the main path") || strings.Contains(got, "Choose the design that is right") {
		t.Errorf("dv's words for a rewritten or blanked part are still there:\n%s", got)
	}
	if def := planPrompt(prompts{}, tk, "main", "", "the ticket", "", true); !strings.Contains(def, "The first slice is the main path") || strings.Contains(def, "\n\n\n") {
		t.Errorf("dv's own plan prompt:\n%s", def)
	}
}

func TestBuiltinReviewFocusCanBeRewritten(t *testing.T) {
	p := prompts{own: map[string]string{"review.correctness": "Correctness: only data loss.", "review.own": "Read DESIGN.md first."}}
	got := reviewPrompt(p, store.Ticket{ID: "DV-1", Branch: "dv-1"}, "main", builtinReviews[0], nil, true)
	if !strings.Contains(got, "Review for:\n- Correctness: only data loss.\n") || !strings.Contains(got, "Read DESIGN.md first.") {
		t.Fatalf("got:\n%s", got)
	}
}

// The page shows each prompt as sent: its runs, parts filled in with their
// text, add up to what the agent gets, and every part it may rewrite shows.
func TestPromptsPageShowsWhatIsSent(t *testing.T) {
	onlyGit(t)
	s := boardServer(t)
	rec := httptest.NewRecorder()
	s.handlePrompts(rec, httptest.NewRequest(http.MethodGet, "/api/board/prompts", nil))
	var page struct {
		Parts   []promptPart `json:"parts"`
		Prompts []promptView `json:"prompts"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &page); err != nil {
		t.Fatal(err)
	}
	text := map[string]string{}
	for _, d := range page.Parts {
		text[d.Key] = d.Text
	}
	seen := map[string]bool{}
	for _, v := range page.Prompts {
		for _, g := range v.Segments {
			if g.Part == "" {
				continue
			}
			if _, ok := text[g.Part]; !ok {
				t.Errorf("%s shows part %q, which isn't one", v.Key, g.Part)
			}
			seen[g.Part] = true
		}
	}
	for _, d := range page.Parts {
		if !seen[d.Key] {
			t.Errorf("part %s shows in no prompt", d.Key)
		}
	}

	tk := store.Ticket{ID: "DV-12", Title: "Export the board as CSV", Branch: "dv-12-export-csv"}
	trunk := cmpOrStr(s.repo.DefaultBranch(), "main")
	sent := map[string]string{
		"plan":               planPrompt(prompts{}, tk, trunk, "", "(the approved ticket)", "", true),
		"review:correctness": reviewPrompt(prompts{}, tk, trunk, builtinReviews[0], []string{"Code quality", "Test value"}, false),
	}
	for key, want := range sent {
		if got := filledIn(page.Prompts, key, text); got != want {
			t.Errorf("the page's %s prompt isn't what is sent:\n%s\n---\n%s", key, got, want)
		}
	}
}

func filledIn(views []promptView, key string, text map[string]string) string {
	i := slices.IndexFunc(views, func(v promptView) bool { return v.Key == key })
	var b strings.Builder
	for _, g := range views[i].Segments {
		x := strings.TrimSpace(text[g.Part])
		switch {
		case g.Part == "":
			b.WriteString(g.Text)
		case g.Block && x != "":
			b.WriteString(x + "\n\n")
		default:
			b.WriteString(x)
		}
	}
	return b.String()
}
