package store

import (
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

const boardName = "board.json"

var ErrNoTicket = errors.New("no such ticket")

type TicketError string

func (e TicketError) Error() string { return string(e) }

// Stages are a ticket's columns, in order.
var Stages = []string{"inbox", "scope", "plan", "build", "review", "merged"}

// TicketPriorities are the ones a ticket can have, "" being normal.
var TicketPriorities = []string{"urgent", "high", "", "low"}

// Ticket is one piece of work on a repository's board. What its agents write -
// the full ticket and the plan - are Markdown files in its folder, not fields.
type Ticket struct {
	ID      string   `json:"id"`
	Title   string   `json:"title"`
	Request string   `json:"request,omitempty"` // the words it was created with
	Labels  []string `json:"labels,omitempty"`
	// Priority is the reader's: urgent, high or low, "" for normal. It orders
	// the board; the agents don't see it.
	Priority string `json:"priority,omitempty"`
	// Images are the file names of the pictures it was given, in its folder.
	Images []string `json:"images,omitempty"`
	// Archived is put out of the board's way, at whatever stage, until restored.
	Archived bool `json:"archived,omitempty"`
	// Task is work the reader does by hand, which no stage's agent takes up:
	// to do in the Inbox, Doing once started, done in Merged. Its document is
	// the "ticket" one, the reader's and its agents' to write.
	Task  bool `json:"task,omitempty"`
	Doing bool `json:"doing,omitempty"`
	// Due is the day it is due, as YYYY-MM-DD; DueTold, the Due the reader
	// was last reminded of.
	Due     string `json:"due,omitempty"`
	DueTold string `json:"dueTold,omitempty"`
	// Checklist is a task's steps, ticked off as they are done.
	Checklist []CheckItem `json:"checklist,omitempty"`
	Stage     string      `json:"stage"`
	Started   string      `json:"started"`           // the first stage it entered after the inbox
	Reached   string      `json:"reached,omitempty"` // the furthest stage, once it has been sent back
	// Ready is the stage's agent saying its work is there to approve; any move
	// clears it.
	Ready bool `json:"ready,omitempty"`
	// Split is its scope approved as sub-tickets, which carry the work.
	Split  bool   `json:"split,omitempty"`
	Status string `json:"status,omitempty"`
	Parent string `json:"parent,omitempty"`
	// After is the tickets this one waits on, by ID; one merged stops counting.
	After []string `json:"after,omitempty"`
	// From is the ticket this one was filed from as a follow-up: related work
	// that neither waits for the other.
	From string `json:"from,omitempty"`
	// Sessions holds the agent session of each role: scope, planner, builder,
	// reviewer.
	Sessions map[string]string `json:"sessions,omitempty"`
	// Chats are agents the reader opened on the ticket to talk it over, apart
	// from its stages.
	Chats []string `json:"chats,omitempty"`
	// Model and Effort are by role, "" for the agent's default: picked for a
	// role still to start, and what a started one runs on.
	Model    map[string]string `json:"model,omitempty"`
	Effort   map[string]string `json:"effort,omitempty"`
	Branch   string            `json:"branch,omitempty"`
	Worktree string            `json:"worktree,omitempty"`
	// Base is the trunk commit its agents last read the code at; what landed
	// after it is news to the next one.
	Base  string `json:"base,omitempty"`
	PR    int    `json:"pr,omitempty"`
	CI    string `json:"ci,omitempty"` // passing | failing | pending, "" for no checks
	PRURL string `json:"prURL,omitempty"`
	// PRTitle is the pull request's title as the builder wrote it; its
	// description is the ticket's "pr" document.
	PRTitle string `json:"prTitle,omitempty"`
	// PushedAt is when dv last pushed the branch, whose checks take a while to
	// be listed after it.
	PushedAt time.Time `json:"pushedAt,omitzero"`
	// Merging is the reader's approval: dv merges once CI passes.
	Merging bool `json:"merging,omitempty"`
	// ApprovedAt orders the merge lane. It survives dv's own setbacks - a
	// catch-up, a CI fix - so the ticket returns to its place; the reader
	// sending it back gives that up.
	ApprovedAt time.Time `json:"approvedAt,omitzero"`
	// MergeNext is holding the merge lane: the one approved ticket allowed to
	// catch up with the trunk and merge.
	MergeNext bool `json:"mergeNext,omitempty"`
	// Sliced is a ticket built as its plan's slices, a ticket each, merged
	// into its branch one by one; it opens its pull request after the last.
	// Slice is a slice ticket's number in its parent's plan, from 1.
	Sliced bool `json:"sliced,omitempty"`
	Slice  int  `json:"slice,omitempty"`
	// AutoMerge is the reader's word that it merges once its agent review is
	// clean and CI passes; sending it back takes it back.
	AutoMerge bool `json:"autoMerge,omitempty"`
	// FixingCI is an approved ticket's builder fixing CI that failed; the
	// approval stands if the review of the fix finds nothing. CIFixes counts
	// the attempts since the reader approved.
	FixingCI bool `json:"fixingCI,omitempty"`
	CIFixes  int  `json:"ciFixes,omitempty"`
	// RerunAt is when failed CI was last re-run as it stood: GitHub reports
	// the old failure for a moment after.
	RerunAt time.Time `json:"rerunAt,omitzero"`
	// Nothing is an agent finding the ticket needs no change, for the reader
	// to close it on or not; kept once closed, as why it merged without one.
	Nothing *Nothing `json:"nothing,omitempty"`
	// CatchUp is the branch being brought up with a trunk that moved on, as
	// it was about to merge; nil once that's checked.
	CatchUp *CatchUp `json:"catchUp,omitempty"`
	// Comments are the reader's on its documents, with their answers.
	Comments []DocComment `json:"comments,omitempty"`
	// ReviewedAt is the branch's commit the reader last reviewed it at, when
	// they sent it back from their review; what's after it is new to them.
	ReviewedAt string `json:"reviewedAt,omitempty"`
	// HandedAt is the branch's commit as it last came to the reader's review;
	// a builder's commits after it, there, are unreviewed.
	HandedAt string `json:"handedAt,omitempty"`
	// CodeThreads are the review threads on its code sent to the builder,
	// which it answers in the thread.
	CodeThreads []SentThread `json:"codeThreads,omitempty"`
	// Problem is what dv last failed to do for the ticket, until it next
	// succeeds or the ticket moves.
	Problem string `json:"problem,omitempty"`
	// Question is the builder's to the planner; ScopeQuestion the planner's to
	// the scoper, a product decision, which may come while answering it.
	Question      *Question  `json:"question,omitempty"`
	ScopeQuestion *Question  `json:"scopeQuestion,omitempty"`
	Answered      []Question `json:"answered,omitempty"`
	Rounds        []Round    `json:"rounds,omitempty"`
	// GuideRound is the round whose reviewer wrote the "guide" document, the
	// reader's way through the branch; one from an earlier round is stale.
	GuideRound int `json:"guideRound,omitempty"`
	// GuideAsked is the reader's request for a walkthrough, which a round
	// otherwise settles without, until the reviewer saves one.
	GuideAsked bool `json:"guideAsked,omitempty"`
	// Suggestions are follow-ups an agent offers, for the reader to file or
	// dismiss.
	Suggestions []Suggestion `json:"suggestions,omitempty"`
	// Dismissed are suggestions the reader turned down, kept so agents don't
	// offer them again.
	Dismissed []Suggestion `json:"dismissed,omitempty"`
	// PlanReview is another model's review of the plan, which the planner
	// answers before the reader sees the plan. NoPlanReview skips it.
	PlanReview   *Round `json:"planReview,omitempty"`
	NoPlanReview bool   `json:"noPlanReview,omitempty"`
	// EarlierPlanReviews are the plan's reviews before the current one,
	// oldest first.
	EarlierPlanReviews []Round `json:"earlierPlanReviews,omitempty"`
	// Templates are the reviews the next round runs.
	Templates []string  `json:"templates,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
	// StageAt is when it entered the stage it is in; StartedAt when it first
	// left the Inbox. Kept by the board as the stage changes, whoever moves it.
	StageAt   time.Time `json:"stageAt,omitzero"`
	StartedAt time.Time `json:"startedAt,omitzero"`
	// ReadyAt is when it last became Ready: how long it has waited on the reader.
	ReadyAt time.Time `json:"readyAt,omitzero"`
}

// Question is what the builder found the plan doesn't settle.
type Question struct {
	Text   string    `json:"text"`
	Asker  string    `json:"asker,omitempty"` // builder, the default, or planner
	Answer string    `json:"answer,omitempty"`
	By     string    `json:"by,omitempty"`     // planner, scope or you
	Source string    `json:"source,omitempty"` // what the answer rests on
	At     time.Time `json:"at"`
}

// Round is one pass of agent review.
type Round struct {
	// Kind is "main" for the check of what the trunk brought in as the
	// branch caught up with it, "new" for a review of only what changed since
	// Since, "" for a review of the whole branch.
	Kind  string `json:"kind,omitempty"`
	Since string `json:"since,omitempty"`
	// Head is the branch's commit the round settled at, clean: what a later
	// "new" round needn't read again.
	Head string `json:"head,omitempty"`
	// Escalated is its reviewer's reason for ending a "new" or "main" round
	// in favour of a full one.
	Escalated string   `json:"escalated,omitempty"`
	Templates []string `json:"templates"`
	// Note is what the reader asked of the round's reviewers, starting it.
	Note  string `json:"note,omitempty"`
	Model string `json:"model,omitempty"`
	Session   string   `json:"session,omitempty"` // the lead reviewer's, fresh each round; it writes the guide
	// Reviews are the round's reviewers, one per focus, working side by side;
	// the first is the lead. A round from before had one, for every focus.
	Reviews  []Review  `json:"reviews,omitempty"`
	Findings []Finding `json:"findings"`
	// Phase is who the round waits on: review, fix, recheck, guide (the
	// reviewer bringing the reader's guide up to date after a catch-up), done.
	// A plan's review goes review, judge, recheck, done.
	Phase string    `json:"phase"`
	At    time.Time `json:"at"`
	// Rechecks counts a plan review's rechecks of the planner's answers.
	Rechecks int `json:"rechecks,omitempty"`
}

// DocComment is one of the reader's comments on the ticket, the plan or the
// pull request's description, kept with what its author answered. It is the
// reader's record; later stages work from the document the answers changed.
type DocComment struct {
	ID       string        `json:"id"` // C1, C2, … on the ticket
	Doc      string        `json:"doc"`
	Quote    string        `json:"quote,omitempty"`
	Thread   []CommentPost `json:"thread"` // the reader's comment first, then answers and replies
	Resolved bool          `json:"resolved,omitempty"`
}

// CommentPost is one turn of a comment's thread.
type CommentPost struct {
	By   string    `json:"by"`             // "you", or the role answering
	Kind string    `json:"kind,omitempty"` // an answer's: changed or answered
	Text string    `json:"text"`
	At   time.Time `json:"at"`
}

// Waiting is whether the comment waits on its document's author: the reader
// had the last word and hasn't resolved it.
func (c DocComment) Waiting() bool {
	return !c.Resolved && len(c.Thread) > 0 && c.Thread[len(c.Thread)-1].By == "you"
}

// SentThread is a review thread sent to the builder, and how many comments it
// held then: one the reader adds after is theirs to send again.
type SentThread struct {
	ID   string `json:"id"`
	Sent int    `json:"sent"`
}

// Nothing is why there's nothing to do, and the role that found it.
type Nothing struct {
	By  string    `json:"by"`
	Why string    `json:"why"`
	At  time.Time `json:"at"`
}

// CatchUp is a branch catching up with its trunk before it merges.
type CatchUp struct {
	Since     string `json:"since"`               // where the branch had left the trunk
	Conflicts bool   `json:"conflicts,omitempty"` // the builder resolved them
	// Approved is the reader's approval it was on its way to merging with,
	// which stands if catching up changes nothing they haven't seen.
	Approved bool `json:"approved,omitempty"`
}

// Suggestion is a follow-up ticket an agent drafted: title, and its request.
type Suggestion struct {
	ID      string    `json:"id"`
	Title   string    `json:"title"`
	Request string    `json:"request"`
	Labels  []string  `json:"labels,omitempty"`
	By      string    `json:"by"` // the role that offered it
	At      time.Time `json:"at"`
}

// Review is one reviewer of a round, on one focus. Done is it having finished
// the round's current phase: its review, or its recheck.
type Review struct {
	Focus   string `json:"focus"`
	Session string `json:"session,omitempty"`
	Done    bool   `json:"done,omitempty"`
	// Fixed is set when its review runs on a model of its own, not the round's.
	Fixed  bool   `json:"fixed,omitempty"`
	Model  string `json:"model,omitempty"`
	Effort string `json:"effort,omitempty"`
}

type Finding struct {
	ID      string `json:"id"`
	By      string `json:"by,omitempty"` // the focus of the reviewer that raised it
	Text    string `json:"text"`
	Verdict string `json:"verdict,omitempty"` // fixed | rejected
	Reason  string `json:"reason,omitempty"`
	Recheck string `json:"recheck,omitempty"` // holds | fails
	Note    string `json:"note,omitempty"`    // the reviewer's word on its recheck
	Fails   int    `json:"fails,omitempty"`   // the rechecks it has failed
}

type boardDoc struct {
	Format  int       `json:"format"`
	Prefix  string    `json:"prefix"`
	Next    int       `json:"next"`
	Tickets []*Ticket `json:"tickets"`
}

// SetAsidePlanReview keeps the current plan review among the earlier ones, for
// a new one to take its place.
func (t *Ticket) SetAsidePlanReview() {
	if t.PlanReview != nil {
		t.EarlierPlanReviews = append(t.EarlierPlanReviews, *t.PlanReview)
		t.PlanReview = nil
	}
}

// Board owns a repository's tickets. Like the notes it lives in the common
// dir, so every worktree of the repository sees one board.
type Board struct {
	mu     sync.Mutex
	file   jsonFile
	doc    boardDoc
	prefix string
}

// OpenBoard loads the board of the repository at root; prefix starts its
// ticket IDs until the board has one of its own. It creates nothing.
func OpenBoard(root, commonDir, prefix string) (*Board, error) {
	dir := filepath.Join(root, dirName, "board")
	if commonDir != "" {
		dir = filepath.Join(commonDir, "dv", "board")
	}
	b := &Board{file: jsonFile{path: filepath.Join(dir, boardName)}, doc: emptyBoard(), prefix: TicketPrefix(prefix)}
	if err := b.sync(); err != nil {
		return nil, err
	}
	return b, nil
}

func emptyBoard() boardDoc { return boardDoc{Format: format, Next: 1, Tickets: []*Ticket{}} }

var notLetter = regexp.MustCompile(`[^A-Za-z0-9]+`)

// TicketPrefix makes a repository's name into the start of its ticket IDs.
func TicketPrefix(name string) string {
	p := strings.ToUpper(notLetter.ReplaceAllString(name, ""))
	if len(p) > 6 {
		p = p[:6]
	}
	return cmpOr(p, "T")
}

func cmpOr(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

func (b *Board) sync() error {
	doc := emptyBoard()
	changed, err := b.file.load(&doc)
	if err != nil || !changed {
		return err
	}
	if doc.Tickets == nil {
		doc.Tickets = []*Ticket{}
	}
	// Agent review was a stage of its own; it is part of Build now.
	for _, t := range doc.Tickets {
		for _, s := range []*string{&t.Stage, &t.Started, &t.Reached} {
			if *s == "agent-review" {
				*s = "build"
			}
		}
	}
	b.doc = doc
	return nil
}

// Dir holds the board file and a folder of documents per ticket.
func (b *Board) Dir() string { return filepath.Dir(b.file.path) }

// DocPath is where a ticket's document is kept: "ticket" or "plan".
func (b *Board) DocPath(id, doc string) string {
	return filepath.Join(b.Dir(), id, doc+".md")
}

// SaveDoc writes a ticket's document, keeping the text it replaces as a
// version, so what was there before a revision can still be read.
func (b *Board) SaveDoc(id, doc, text string) error {
	text = strings.TrimSpace(text) + "\n"
	path := b.DocPath(id, doc)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	old, err := os.ReadFile(path)
	if err == nil && string(old) != text {
		dir := filepath.Join(b.Dir(), id, "versions", doc)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return err
		}
		n := len(b.versionFiles(id, doc)) + 1
		if err := os.WriteFile(filepath.Join(dir, fmt.Sprintf("%04d.md", n)), old, 0o644); err != nil {
			return err
		}
	}
	return os.WriteFile(path, []byte(text), 0o644)
}

func (b *Board) versionFiles(id, doc string) []string {
	files, _ := filepath.Glob(filepath.Join(b.Dir(), id, "versions", doc, "*.md"))
	slices.Sort(files)
	return files
}

// DocVersion is one text a ticket's document had, and when it was replaced.
type DocVersion struct {
	Text     string    `json:"text"`
	Replaced time.Time `json:"replaced"`
}

// DocVersions are the texts a ticket's document had before its current one,
// oldest first.
func (b *Board) DocVersions(id, doc string) []DocVersion {
	out := []DocVersion{}
	for _, f := range b.versionFiles(id, doc) {
		data, err := os.ReadFile(f)
		fi, serr := os.Stat(f)
		if err != nil || serr != nil {
			continue
		}
		out = append(out, DocVersion{Text: string(data), Replaced: fi.ModTime().UTC()})
	}
	return out
}

// Doc reads a ticket's document, "" when none was written.
func (b *Board) Doc(id, doc string) (string, error) {
	data, err := os.ReadFile(b.DocPath(id, doc))
	if os.IsNotExist(err) {
		return "", nil
	}
	return string(data), err
}

var imageExt = map[string]string{"image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp"}

// ImageType is the media type of a ticket's image by its name, "" for none.
func ImageType(name string) string {
	for t, ext := range imageExt {
		if strings.HasSuffix(name, ext) {
			return t
		}
	}
	return ""
}

// ImagePath is where a ticket's image is kept; name is one of its Images.
// MockupPath is where a ticket's mock-up page of that name is kept.
func (b *Board) MockupPath(id, name string) string {
	slug := strings.Trim(notLetter.ReplaceAllString(strings.ToLower(strings.TrimSuffix(name, ".html")), "-"), "-")
	if slug == "" {
		slug = "mockup"
	}
	return filepath.Join(b.Dir(), id, "mockups", slug+".html")
}

// SaveMockup keeps an HTML page showing how the ticket's UI should look and
// behave, in place of one of the same name, and returns where.
func (b *Board) SaveMockup(id, name, page string) (string, error) {
	if _, err := b.Get(id); err != nil {
		return "", err
	}
	path := b.MockupPath(id, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return "", err
	}
	return path, os.WriteFile(path, []byte(page), 0o644)
}

// Mockups are the paths of a ticket's mock-up pages, in name order.
func (b *Board) Mockups(id string) []string {
	files, _ := filepath.Glob(filepath.Join(b.Dir(), id, "mockups", "*.html"))
	slices.Sort(files)
	if files == nil {
		return []string{}
	}
	return files
}

func (b *Board) ImagePath(id, name string) string {
	return filepath.Join(b.Dir(), id, "images", filepath.Base(name))
}

// AddImage keeps a picture with a ticket and returns its name.
func (b *Board) AddImage(id, mediaType string, data []byte) (string, error) {
	ext, ok := imageExt[mediaType]
	if !ok {
		return "", TicketError("a ticket takes PNG, JPEG, GIF and WebP images, not " + mediaType)
	}
	name := newID("img") + ext
	path := b.ImagePath(id, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return "", err
	}
	if err := os.WriteFile(path, data, 0o644); err != nil {
		return "", err
	}
	if _, err := b.Update(id, func(t *Ticket) error { t.Images = append(t.Images, name); return nil }); err != nil {
		os.Remove(path)
		return "", err
	}
	return name, nil
}

// RemoveImage takes a picture off a ticket.
func (b *Board) RemoveImage(id, name string) error {
	if _, err := b.Update(id, func(t *Ticket) error {
		i := slices.Index(t.Images, name)
		if i < 0 {
			return TicketError(id + " has no image " + name)
		}
		t.Images = slices.Delete(t.Images, i, i+1)
		return nil
	}); err != nil {
		return err
	}
	return os.Remove(b.ImagePath(id, name))
}

// Version moves whenever the board file does, whoever changed it. The
// documents have their own stamps.
func (b *Board) Version() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.sync()
	return b.file.stamp
}

func (b *Board) List() []Ticket {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.sync()
	out := make([]Ticket, len(b.doc.Tickets))
	for i, t := range b.doc.Tickets {
		out[i] = t.clone()
	}
	return out
}

func (b *Board) Get(id string) (Ticket, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := b.sync(); err != nil {
		return Ticket{}, err
	}
	t := b.find(id)
	if t == nil {
		return Ticket{}, fmt.Errorf("%w: %s", ErrNoTicket, id)
	}
	return t.clone(), nil
}

// Add files a ticket and gives it the board's next ID. It starts in the inbox
// unless a stage is given.
func (b *Board) Add(t Ticket) (Ticket, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := b.sync(); err != nil {
		return Ticket{}, err
	}
	t.Title = strings.TrimSpace(t.Title)
	t.Request = strings.TrimSpace(t.Request)
	if t.Stage == "" {
		t.Stage = "inbox"
	}
	if t.Started == "" {
		t.Started = t.Stage
	}
	for _, id := range []string{t.Parent, t.From} {
		if id != "" && b.find(id) == nil {
			return Ticket{}, fmt.Errorf("%w: %s", ErrNoTicket, id)
		}
	}
	if err := b.check(&t); err != nil {
		return Ticket{}, err
	}
	if b.doc.Prefix == "" {
		b.doc.Prefix = b.prefix
	}
	t.ID = fmt.Sprintf("%s-%d", b.doc.Prefix, b.doc.Next)
	b.doc.Next++
	now := time.Now().UTC().Truncate(time.Second)
	t.CreatedAt, t.UpdatedAt, t.StageAt = now, now, now
	if t.Stage != "inbox" {
		t.StartedAt = now
	}
	b.doc.Tickets = append(b.doc.Tickets, &t)
	return t.clone(), b.file.save(b.doc)
}

// Update changes a ticket by change, which sees the ticket as it is on disk
// now; an error from it leaves the ticket as it was.
func (b *Board) Update(id string, change func(*Ticket) error) (Ticket, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := b.sync(); err != nil {
		return Ticket{}, err
	}
	i := slices.IndexFunc(b.doc.Tickets, func(t *Ticket) bool { return t.ID == id })
	if i < 0 {
		return Ticket{}, fmt.Errorf("%w: %s", ErrNoTicket, id)
	}
	t := b.doc.Tickets[i].clone()
	if err := change(&t); err != nil {
		return Ticket{}, err
	}
	t.Title = strings.TrimSpace(t.Title)
	if err := b.check(&t); err != nil {
		return Ticket{}, err
	}
	t.UpdatedAt = time.Now().UTC().Truncate(time.Second)
	was := b.doc.Tickets[i]
	if t.Stage != was.Stage {
		t.StageAt = t.UpdatedAt
		if was.Stage == "inbox" && t.StartedAt.IsZero() {
			t.StartedAt = t.UpdatedAt
		}
	}
	if t.Ready && !was.Ready {
		t.ReadyAt = t.UpdatedAt
	}
	b.doc.Tickets[i] = &t
	return t.clone(), b.file.save(b.doc)
}

// StartOver puts a ticket back in the Inbox as it was filed. The reader's own
// - title, request, labels, priority, images, what it waits for and came
// from, and their picks for its agents and reviews - stay; everything its
// agents made goes, its documents with it.
func (b *Board) StartOver(id string) (Ticket, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := b.sync(); err != nil {
		return Ticket{}, err
	}
	i := slices.IndexFunc(b.doc.Tickets, func(t *Ticket) bool { return t.ID == id })
	if i < 0 {
		return Ticket{}, fmt.Errorf("%w: %s", ErrNoTicket, id)
	}
	was := b.doc.Tickets[i].clone()
	now := time.Now().UTC().Truncate(time.Second)
	t := Ticket{
		ID: was.ID, Title: was.Title, Request: was.Request, Labels: was.Labels, Priority: was.Priority, Images: was.Images,
		After: was.After, From: was.From, Model: was.Model, Effort: was.Effort, Templates: was.Templates,
		NoPlanReview: was.NoPlanReview, AutoMerge: was.AutoMerge, Task: was.Task, Due: was.Due,
		Stage: "inbox", Started: "inbox", CreatedAt: was.CreatedAt, UpdatedAt: now, StageAt: now,
	}
	if err := b.check(&t); err != nil {
		return Ticket{}, err
	}
	b.doc.Tickets[i] = &t
	if err := b.file.save(b.doc); err != nil {
		return Ticket{}, err
	}
	entries, _ := os.ReadDir(filepath.Join(b.Dir(), id))
	for _, e := range entries {
		if e.Name() != "images" {
			if err := os.RemoveAll(filepath.Join(b.Dir(), id, e.Name())); err != nil {
				return t.clone(), err
			}
		}
	}
	return t.clone(), nil
}

// Delete removes a ticket and its documents. Its sub-tickets stay, without a
// parent.
func (b *Board) Delete(id string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := b.sync(); err != nil {
		return err
	}
	i := slices.IndexFunc(b.doc.Tickets, func(t *Ticket) bool { return t.ID == id })
	if i < 0 {
		return fmt.Errorf("%w: %s", ErrNoTicket, id)
	}
	b.doc.Tickets = slices.Delete(b.doc.Tickets, i, i+1)
	for _, t := range b.doc.Tickets {
		if t.Parent == id {
			t.Parent = ""
		}
		if t.From == id {
			t.From = ""
		}
		t.After = slices.DeleteFunc(t.After, func(a string) bool { return a == id })
	}
	if err := b.file.save(b.doc); err != nil {
		return err
	}
	return os.RemoveAll(filepath.Join(b.Dir(), id))
}

func (b *Board) find(id string) *Ticket {
	for _, t := range b.doc.Tickets {
		if t.ID == id {
			return t
		}
	}
	return nil
}

type CheckItem struct {
	Text string `json:"text"`
	Done bool   `json:"done,omitempty"`
}

func validDay(s string) bool {
	_, err := time.Parse(time.DateOnly, s)
	return err == nil
}

// check refuses a ticket that can't be saved, and points its waits at the
// tickets that bring their changes to the trunk.
func (b *Board) check(t *Ticket) error {
	switch {
	case t.Title == "":
		return TicketError("a ticket needs a title")
	case !slices.Contains(Stages, t.Stage):
		return TicketError(fmt.Sprintf("stage %q is not one of %s", t.Stage, strings.Join(Stages, ", ")))
	case !slices.Contains(Stages, t.Started):
		return TicketError(fmt.Sprintf("stage %q is not one of %s", t.Started, strings.Join(Stages, ", ")))
	case !slices.Contains(TicketPriorities, t.Priority):
		return TicketError(fmt.Sprintf("priority %q is not one of urgent, high, low, or none for normal", t.Priority))
	case t.Task && t.Stage != "inbox" && t.Stage != "merged":
		return TicketError("a task is done by hand: it is to do or doing in the Inbox, or done")
	case t.Due != "" && !validDay(t.Due):
		return TicketError(fmt.Sprintf("due %q is not a day as YYYY-MM-DD", t.Due))
	case len(t.Checklist) > 0 && !t.Task:
		return TicketError("only a task has a checklist")
	}
	t.Checklist = slices.DeleteFunc(t.Checklist, func(c CheckItem) bool { return strings.TrimSpace(c.Text) == "" })
	for i := range t.Checklist {
		t.Checklist[i].Text = strings.TrimSpace(t.Checklist[i].Text)
	}
	if t.Stage != "inbox" {
		t.Doing = false
	}
	var after []string
	for _, a := range t.After {
		x := b.find(a)
		if x == nil {
			return fmt.Errorf("%w: %s", ErrNoTicket, a)
		}
		// A slice reaches the trunk with its parent; only its sibling slices,
		// built on the parent's branch, have it sooner.
		for x.Slice > 0 && x.Parent != t.Parent && b.find(x.Parent) != nil {
			x = b.find(x.Parent)
		}
		if x.ID == t.ID {
			return TicketError("a ticket can't wait on itself")
		}
		if !slices.Contains(after, x.ID) {
			after = append(after, x.ID)
		}
	}
	t.After = after
	t.Labels = b.spellLabels(t.ID, nil, t.Labels)
	for i := range t.Suggestions {
		t.Suggestions[i].Labels = b.spellLabels(t.ID, t.Labels, t.Suggestions[i].Labels)
	}
	return nil
}

// spellLabels cleans labels and gives each the spelling in own, else the one
// another ticket already has it in, the oldest's winning, so "ui" and "UI" stay
// one label. Ticket self is skipped so the only ticket with a label can still
// respell it.
func (b *Board) spellLabels(self string, own, labels []string) []string {
	labels = cleanLabels(labels)
	for i, l := range labels {
		same := func(x string) bool { return strings.EqualFold(x, l) }
		if j := slices.IndexFunc(own, same); j >= 0 {
			labels[i] = own[j]
			continue
		}
		for _, o := range b.doc.Tickets {
			if o.ID == self {
				continue
			}
			if j := slices.IndexFunc(o.Labels, same); j >= 0 {
				labels[i] = o.Labels[j]
				break
			}
		}
	}
	return labels
}

// cleanLabels trims labels and drops blanks and repeats, ignoring case.
func cleanLabels(labels []string) []string {
	var out []string
	for _, l := range labels {
		l = strings.Join(strings.Fields(l), " ")
		if l != "" && !slices.ContainsFunc(out, func(o string) bool { return strings.EqualFold(o, l) }) {
			out = append(out, l)
		}
	}
	return out
}

// StageIndex is a stage's place in Stages, -1 for none.
func StageIndex(stage string) int { return slices.Index(Stages, stage) }

func (t *Ticket) clone() Ticket {
	c := *t
	c.Labels = slices.Clone(t.Labels)
	c.Images = slices.Clone(t.Images)
	c.After = slices.Clone(t.After)
	c.Templates = slices.Clone(t.Templates)
	c.Answered = slices.Clone(t.Answered)
	c.Suggestions = slices.Clone(t.Suggestions)
	c.Dismissed = slices.Clone(t.Dismissed)
	c.Chats = slices.Clone(t.Chats)
	c.Checklist = slices.Clone(t.Checklist)
	if t.Sessions != nil {
		c.Sessions = make(map[string]string, len(t.Sessions))
		for k, v := range t.Sessions {
			c.Sessions[k] = v
		}
	}
	c.Model = maps.Clone(t.Model)
	c.Effort = maps.Clone(t.Effort)
	if t.Question != nil {
		q := *t.Question
		c.Question = &q
	}
	if t.ScopeQuestion != nil {
		q := *t.ScopeQuestion
		c.ScopeQuestion = &q
	}
	if t.PlanReview != nil {
		r := *t.PlanReview
		r.Templates = slices.Clone(r.Templates)
		r.Findings = slices.Clone(r.Findings)
		c.PlanReview = &r
	}
	c.EarlierPlanReviews = nil
	for _, r := range t.EarlierPlanReviews {
		r.Templates = slices.Clone(r.Templates)
		r.Findings = slices.Clone(r.Findings)
		c.EarlierPlanReviews = append(c.EarlierPlanReviews, r)
	}
	c.Rounds = make([]Round, len(t.Rounds))
	for i, r := range t.Rounds {
		r.Templates = slices.Clone(r.Templates)
		r.Findings = slices.Clone(r.Findings)
		c.Rounds[i] = r
	}
	if len(c.Rounds) == 0 {
		c.Rounds = nil
	}
	return c
}
