package main

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"slices"
	"strings"
	"text/tabwriter"
	"time"

	"dv/internal/gitx"
	"dv/internal/server"
	"dv/internal/store"
)

const ticketUsage = `usage: dv ticket <verb> [args]

Any session, for the board of the repository it works in:

  file "title" [--label L] [--after ID]
                                     files a ticket into the Inbox; its request comes on stdin
  list [--stage S] [--label L] [--all] [--full] [--up-next]
                                     lists open tickets: ID, stage, title, labels, what they wait for.
                                     The Inbox leads with Up next, the reader's picks to start next,
                                     in order; --up-next lists only those
  update ID [--title T] [--request] [--label L] [--unlabel L]
            [--after ID] [--not-after ID] [--priority P]
                                     changes a ticket; --request reads its new request from stdin.
                                     Title and request change only while it is in the Inbox
  show ID                            prints a ticket: its branch and worktree, request, ticket and plan
  quiet [--wait 10m] -- command [args]
                                     runs a benchmark or other timing-sensitive command on an idle
                                     machine: every other dv agent waits at its next tool call, and
                                     it waits for their running commands and the CPU to settle, or
                                     gives up (exit status 3) without running it

--label, --after and --stage repeat, or take a comma-separated list. Stages
are inbox, scope, plan, build, review and merged; priorities urgent, high,
normal and low.

For the agents dv starts on a board ticket: reports to the board, for the
ticket and role dv started the session for.

  show [ticket|plan]                 prints the ticket, the plan, open question and review
  write ticket|plan                  saves the document read from stdin
  checklist                          a task's agent: its checklist, as - [ ] / - [x] lines on stdin
  status "a few words"               what the board shows the agent doing
  title "..."                        renames the ticket (scoper and planner)
  ready ["one line"]                 hands the stage's work on
  nothing "why"                      tells the reader the ticket needs no change, with the evidence
  rerun "why"                        the builder re-runs failed CI the branch didn't break; the
                                     reader's approval stands
  split [--after ID] "title"         files a sub-ticket; its ticket comes on stdin
  suggest "title" [--label L]        offers the reader a follow-up; its request comes on stdin.
                                     --label gives its labels in place of the ticket's
  file "title" [--label L] [--after ID]
                                     files a follow-up in the Inbox; its request comes on stdin
  guide                              the reviewer's guide to the branch for the reader, JSON on stdin
  mockup "name"                      keeps an HTML page of how the UI should look, from stdin
  pr "title"                         the builder's pull request title; its description on stdin
  ask "question"                     the builder asks the planner, the planner the scoper
  answer --source S "answer"         the planner answers the builder, the scoper the planner
  reply <ID> changed|answered "..."  answers one of the reader's comments on what you wrote
  finding "text"                     the reviewer records a finding
  escalate "why"                     the reviewer of part of the branch asks for a full review
  verdict <ID> fixed|rejected "why"  the builder answers a finding
  recheck <ID> holds|fails "note"    the reviewer checks an answer

A scoper acts on one of its sub-tickets with --for ID: show, write ticket,
answer. So does a planner whose plan is built slice by slice, on a slice:
show, answer.
`

// verbFlags are the flags each verb reads, so one given to another verb is
// refused rather than dropped.
var verbFlags = map[string][]string{
	"file":    {"label", "after"},
	"split":   {"after"},
	"suggest": {"label"},
	"answer":  {"source", "for"},
	"show":    {"for"},
	"write":   {"for"},
	"list":    {"stage", "label", "all", "full", "up-next"},
	"update":  {"title", "request", "label", "unlabel", "after", "not-after", "priority"},
}

// words is a flag that repeats and takes comma-separated lists.
type words []string

func (w *words) String() string { return strings.Join(*w, ",") }

func (w *words) Set(v string) error {
	for p := range strings.SplitSeq(v, ",") {
		if p = strings.TrimSpace(p); p != "" {
			*w = append(*w, p)
		}
	}
	return nil
}

func (w words) ids() []string {
	out := make([]string, len(w))
	for i, id := range w {
		out[i] = strings.ToUpper(id)
	}
	return out
}

type ticketFlags struct {
	after, notAfter, labels, unlabels, stages words
	title, priority                           *string
	request, all, full, upNext                *bool
}

func ticket(args []string, stdin io.Reader) error {
	fl := flag.NewFlagSet("dv ticket", flag.ContinueOnError)
	fl.Usage = func() { fmt.Fprint(fl.Output(), ticketUsage) }
	var f ticketFlags
	fl.Var(&f.after, "after", "a ticket it waits for")
	fl.Var(&f.notAfter, "not-after", "update: a ticket it no longer waits for")
	fl.Var(&f.labels, "label", "file, update: a label to give it; list: only tickets with it")
	fl.Var(&f.unlabels, "unlabel", "update: a label to take off")
	fl.Var(&f.stages, "stage", "list: only tickets at this stage")
	f.title = fl.String("title", "", "update: its new title")
	f.priority = fl.String("priority", "", "update: urgent, high, normal or low")
	f.request = fl.Bool("request", false, "update: its new request, from stdin")
	f.all = fl.Bool("all", false, "list: merged and archived tickets too")
	f.full = fl.Bool("full", false, "list: each ticket's request too")
	f.upNext = fl.Bool("up-next", false, "list: only the Inbox tickets lined up in Up next")
	source := fl.String("source", "", `answer: what approved thing the answer follows from, or "you"`)
	part := fl.String("for", "", "the scoper's sub-ticket or the planner's slice to act on, in place of its own ticket")
	if err := fl.Parse(args); err != nil {
		return helpIsNoError(err)
	}
	all := fl.Args()
	if len(all) == 0 {
		fl.Usage()
		return errors.New("name a verb")
	}
	// The command it runs has flags of its own.
	if all[0] == "quiet" {
		return quietRun(all[1:])
	}
	// Flags may come after the verb too.
	if err := fl.Parse(all[1:]); err != nil {
		return helpIsNoError(err)
	}
	verb, rest := all[0], fl.Args()
	// And after a title or ID; not after an agent's free text, which may start with a dash.
	if (verb == "file" || verb == "update" || verb == "suggest") && len(rest) > 0 {
		if err := fl.Parse(rest[1:]); err != nil {
			return helpIsNoError(err)
		}
		rest = append([]string{rest[0]}, fl.Args()...)
	}
	var stray string
	fl.Visit(func(x *flag.Flag) {
		if stray == "" && !slices.Contains(verbFlags[verb], x.Name) {
			stray = x.Name
		}
	})
	if stray != "" {
		return fmt.Errorf("dv ticket %s doesn't take --%s", verb, stray)
	}

	root, id, role := os.Getenv("DV_ROOT"), os.Getenv("DV_TICKET"), os.Getenv("DV_ROLE")
	switch verb {
	case "list":
		return listTickets(root, rest, f)
	case "update":
		// Its own ticket changes through its verbs; others' are the reader's to change.
		if id != "" {
			return errors.New("a board ticket's agent doesn't update tickets; the reader does, on the board or by asking another session")
		}
		return updateTicket(root, rest, f, stdin)
	}
	if id == "" || role == "" || root == "" {
		// Not naming what marks a ticket's agents, which an agent told it might set.
		switch {
		case verb == "file":
			return fileTicket(root, rest, f, stdin)
		case verb == "show" && *part == "" && len(rest) == 1:
			return showTicket(root, strings.ToUpper(rest[0]))
		}
		return errors.New("this session isn't a board ticket's agent: of dv ticket, it can file, list, update and show ID")
	}
	rep := map[string]any{"role": role, "verb": verb, "args": rest}
	if *part != "" {
		rep["by"], id = id, *part
	}
	switch verb {
	case "write", "split", "file", "suggest", "mockup", "pr", "guide", "checklist":
		body, err := io.ReadAll(stdin)
		if err != nil {
			return err
		}
		rep["body"] = string(body)
		rep["after"], rep["labels"] = f.after.ids(), f.labels
	case "answer":
		rep["flag"] = *source
	}
	srv, err := boardServer(root)
	if err != nil {
		return err
	}
	var out struct{ Out string }
	if err := call(srv, http.MethodPost, "/api/board/"+id+"/agent", rep, &out, 5*time.Minute); err != nil {
		return err
	}
	fmt.Print(out.Out)
	if !strings.HasSuffix(out.Out, "\n") {
		fmt.Println()
	}
	return nil
}

// fileTicket files a ticket into the Inbox for a session that isn't a board
// ticket's agent.
func fileTicket(root string, args []string, f ticketFlags, stdin io.Reader) error {
	if len(args) != 1 || strings.TrimSpace(args[0]) == "" {
		return errors.New(`give the ticket a title: dv ticket file "title", its request on stdin`)
	}
	body, err := io.ReadAll(stdin)
	if err != nil {
		return err
	}
	srv, err := boardServer(root)
	if err != nil {
		return err
	}
	in := map[string]any{"title": strings.TrimSpace(args[0]), "request": strings.TrimSpace(string(body)), "labels": f.labels, "after": f.after.ids()}
	var out struct{ ID string }
	if err := call(srv, http.MethodPost, "/api/board", in, &out, time.Minute); err != nil {
		return err
	}
	fmt.Printf("Filed %s in the Inbox, where it waits until the reader moves it on.\n", out.ID)
	return nil
}

// showTicket prints a ticket for any session to read: where its work is, then
// its ticket and plan as written so far.
func showTicket(root, id string) error {
	srv, err := boardServer(root)
	if err != nil {
		return err
	}
	var out struct {
		Ticket struct {
			boardTicket
			Branch, Worktree string
		}
		Docs    map[string]string
		Changes string
	}
	if err := call(srv, http.MethodGet, "/api/board/"+id, nil, &out, time.Minute); err != nil {
		return err
	}
	t := out.Ticket
	fmt.Printf("%s %s\nstage: %s\n", t.ID, t.Title, t.Stage)
	if len(t.Labels) > 0 {
		fmt.Printf("labels: %s\n", strings.Join(t.Labels, ", "))
	}
	if t.Branch != "" {
		fmt.Printf("branch: %s\n", t.Branch)
	}
	if out.Changes != "" {
		fmt.Printf("changes: git diff %s\n", out.Changes)
	}
	if t.Worktree != "" {
		fmt.Printf("worktree: %s (its uncommitted work is only there)\n", t.Worktree)
	}
	doc := func(name, text string) {
		if text = strings.TrimSpace(text); text != "" {
			fmt.Printf("\n## %s\n\n%s\n", name, text)
		}
	}
	doc("Request", t.Request)
	doc("Ticket", out.Docs["ticket"])
	doc("Plan", out.Docs["plan"])
	return nil
}

type boardTicket struct {
	ID, Title, Stage, Request, Priority, Parent string
	Labels, After, Blocked                      []string
	Archived, Ready, Asking, Split, Proposed    bool
}

// boardView is the board as the page reads it; UpNext is the Inbox tickets
// the reader lined up, in order.
type boardView struct {
	Tickets []boardTicket
	UpNext  []string
}

func readBoard(srv store.Server) (boardView, error) {
	var out boardView
	err := call(srv, http.MethodGet, "/api/board", nil, &out, time.Minute)
	return out, err
}

func boardTickets(srv store.Server) ([]boardTicket, error) {
	b, err := readBoard(srv)
	return b.Tickets, err
}

func listTickets(root string, args []string, f ticketFlags) error {
	if len(args) > 0 {
		return fmt.Errorf("dv ticket list takes only flags, not %q", args[0])
	}
	for _, s := range f.stages {
		if !slices.Contains(store.Stages, s) {
			return fmt.Errorf("stage %q is not one of %s", s, strings.Join(store.Stages, ", "))
		}
	}
	srv, err := boardServer(root)
	if err != nil {
		return err
	}
	board, err := readBoard(srv)
	if err != nil {
		return err
	}
	tickets := board.Tickets
	proposals := map[string]int{}
	for _, t := range tickets {
		if t.Proposed {
			proposals[t.Parent]++
		}
	}
	// Up next counts from 1, as the page numbers it.
	upNext := map[string]int{}
	for i, id := range board.UpNext {
		upNext[id] = i + 1
	}
	tickets = slices.DeleteFunc(tickets, func(t boardTicket) bool {
		if len(f.stages) > 0 && !slices.Contains(f.stages, t.Stage) {
			return true
		}
		if *f.upNext && upNext[t.ID] == 0 {
			return true
		}
		// Merged ones are left out unless asked for by stage; a proposed part
		// is still its parent's scope.
		if !*f.all && (t.Archived || t.Proposed || t.Stage == "merged" && len(f.stages) == 0) {
			return true
		}
		return slices.ContainsFunc(f.labels, func(l string) bool {
			return !slices.ContainsFunc(t.Labels, func(h string) bool { return strings.EqualFold(h, l) })
		})
	})
	// The Inbox leads with Up next, in the reader's order.
	rank := func(t boardTicket) int {
		if n := upNext[t.ID]; n > 0 {
			return n
		}
		return len(upNext) + 1
	}
	slices.SortStableFunc(tickets, func(a, b boardTicket) int {
		return cmp.Or(slices.Index(store.Stages, a.Stage)-slices.Index(store.Stages, b.Stage), rank(a)-rank(b))
	})
	if len(tickets) == 0 {
		fmt.Println("No tickets match.")
		return nil
	}
	tw := tabwriter.NewWriter(os.Stdout, 0, 0, 2, ' ', 0)
	for _, t := range tickets {
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\n", t.ID, t.Stage, t.Title, strings.Join(t.Labels, ", "), ticketNotes(t, proposals[t.ID], upNext[t.ID]))
		if *f.full && t.Request != "" {
			tw.Flush()
			fmt.Println("    " + strings.ReplaceAll(t.Request, "\n", "\n    "))
			fmt.Println()
		}
	}
	return tw.Flush()
}

func ticketNotes(t boardTicket, proposals, upNext int) string {
	var n []string
	if upNext > 0 {
		n = append(n, fmt.Sprintf("up next %d", upNext))
	}
	if t.Priority != "" {
		n = append(n, t.Priority)
	}
	switch {
	case t.Proposed:
		n = append(n, "proposed part of "+t.Parent)
	case t.Split && t.Stage != "merged":
		n = append(n, "waits for its parts")
	case proposals == 1:
		n = append(n, "split into 1 proposed part")
	case proposals > 1:
		n = append(n, fmt.Sprintf("split into %d proposed parts", proposals))
	}
	// Blocked, not After: a merged one no longer holds it.
	if len(t.Blocked) > 0 {
		n = append(n, "waits for "+strings.Join(t.Blocked, ", "))
	}
	if t.Asking {
		n = append(n, "asking the reader")
	} else if t.Ready {
		n = append(n, "ready for the reader")
	}
	if t.Archived {
		n = append(n, "archived")
	}
	return strings.Join(n, "; ")
}

func updateTicket(root string, args []string, f ticketFlags, stdin io.Reader) error {
	if len(args) != 1 {
		return errors.New("name one ticket: dv ticket update ID [flags]")
	}
	id := strings.ToUpper(args[0])
	srv, err := boardServer(root)
	if err != nil {
		return err
	}
	tickets, err := boardTickets(srv)
	if err != nil {
		return err
	}
	i := slices.IndexFunc(tickets, func(t boardTicket) bool { return t.ID == id })
	if i < 0 {
		return fmt.Errorf("no ticket %s on the board", id)
	}
	t, patch := tickets[i], map[string]any{}
	if *f.title != "" || *f.request {
		// Past the Inbox the scoper's ticket says what the change is, not the request.
		if t.Stage != "inbox" {
			return fmt.Errorf("%s is past the Inbox, so its title and request are its agents' now; tell them on the board", id)
		}
		if *f.title != "" {
			patch["title"] = *f.title
		}
		if *f.request {
			body, err := io.ReadAll(stdin)
			if err != nil {
				return err
			}
			if strings.TrimSpace(string(body)) == "" {
				return errors.New("--request reads the new request from stdin, and it was empty")
			}
			patch["request"] = string(body)
		}
	}
	if len(f.labels)+len(f.unlabels) > 0 {
		labels := slices.DeleteFunc(slices.Clone(t.Labels), func(l string) bool {
			return slices.ContainsFunc(f.unlabels, func(u string) bool { return strings.EqualFold(u, l) })
		})
		patch["labels"] = append(labels, f.labels...)
	}
	if len(f.after)+len(f.notAfter) > 0 {
		drop := f.notAfter.ids()
		after := slices.DeleteFunc(slices.Clone(t.After), func(a string) bool { return slices.Contains(drop, a) })
		patch["after"] = append(after, f.after.ids()...)
	}
	if *f.priority != "" {
		patch["priority"] = strings.TrimPrefix(strings.ToLower(*f.priority), "normal")
	}
	if len(patch) == 0 {
		return errors.New("nothing to change: give --title, --request, --label, --unlabel, --after, --not-after or --priority")
	}
	if err := call(srv, http.MethodPatch, "/api/board/"+id, patch, nil, time.Minute); err != nil {
		return err
	}
	fmt.Printf("Updated %s.\n", id)
	return nil
}

// call sends dv a request as `dv ticket`, decoding its answer into out.
func call(srv store.Server, method, path string, in, out any, timeout time.Duration) error {
	var body io.Reader
	if in != nil {
		b, _ := json.Marshal(in)
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, strings.TrimRight(srv.URL, "/")+path, body)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	store.MarkLocal(req)
	res, err := (&http.Client{Timeout: timeout}).Do(req)
	if err != nil {
		return fmt.Errorf("could not reach dv: %w", err)
	}
	defer res.Body.Close()
	b, err := io.ReadAll(res.Body)
	if err != nil {
		return err
	}
	var e struct{ Error string }
	if json.Unmarshal(b, &e) != nil {
		return fmt.Errorf("dv answered %s", res.Status)
	}
	if e.Error != "" {
		return errors.New(e.Error)
	}
	if out == nil {
		return nil
	}
	return json.Unmarshal(b, out)
}

// boardServer is the dv serving root, a board ticket's agent's, or else a
// running dv with any checkout of the repository in the working folder open:
// they share one board, so a worktree's dv serves the main checkout's.
func boardServer(root string) (store.Server, error) {
	if root != "" {
		if s, ok := store.Announced(root); ok {
			return s, nil
		}
		return store.Server{}, fmt.Errorf("no dv is serving %s", root)
	}
	cwd, err := os.Getwd()
	if err != nil {
		return store.Server{}, err
	}
	repo, err := gitx.Open(cwd)
	if err != nil || !repo.IsGit() {
		return store.Server{}, errors.New("dv ticket works on a repository's board, and this folder isn't in one")
	}
	main := cmp.Or(repo.MainRoot(), repo.Root)
	roots := []string{main, repo.Root}
	for _, w := range repo.OtherWorktrees() {
		roots = append(roots, w.Path)
	}
	for _, r := range roots {
		if s, ok := store.Announced(r); ok && server.Answers(s.URL, r) {
			return s, nil
		}
	}
	return store.Server{}, fmt.Errorf("no dv has %s or any of its worktrees open; open one in dv to reach its board", main)
}
