package agent

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"maps"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"dv/internal/gateway"
	"dv/internal/permit"
	"dv/internal/store"
)

// Manager is the Agent view's side of the server: the sessions it lists, the
// ones dv runs, and the transcripts open pages are following.
type Manager struct {
	root   string
	broker *permit.Broker
	saved  *store.Sessions // which are open, and rewinds still to be made real
	// Suggests says whether Claude sessions guess the next message after a
	// turn, a setting a session takes up the next time it starts. Set once,
	// before the first session starts.
	Suggests func() bool
	// Instructions is what dv adds to a session's own as it starts. Set once,
	// as Suggests is.
	Instructions func(id string) string
	// CloseIdle is how long an open session may go without a message before
	// it moves to Recent; 0 is never. Set once, as Suggests is.
	CloseIdle func() time.Duration
	// Unasked are globs of the files AutoAskEdits leaves their edits to auto
	// mode for, read at each edit. Set once, as Suggests is.
	Unasked func() []string
	// AutoTitles says whether dv has a small model name the sessions their
	// agent has not. Set once, as Suggests is.
	AutoTitles func() bool
	// Env is what a session's process gets added to its environment, read at
	// each start, so a resumed session has it too. Set once, as Suggests is.
	Env func(id string) []string

	mu       sync.Mutex
	procs    map[string]*proc
	follows  map[string]*follow
	rows     map[string]cachedRow // by transcript path
	scans    map[string]*earlier  // by transcript path
	behind   map[string]bool      // transcripts for readBehind to read on
	reading  bool
	titled   map[string]time.Time // when a title was last asked for, by session
	untitled map[string]bool      // sessions the last asking made no title for
	shells   map[string]*shellRun // commands run with !, by session
	live     map[string]running
	liveAt   time.Time
	opts     Options
	optsAt   time.Time
	probing  bool
	// When Claude Code's settings files last changed, as last looked.
	settingsAt, settingsLooked time.Time

	usage      *Usage
	usageAt    time.Time
	usageAsked bool
}

type cachedRow struct {
	size int64
	mod  time.Time
	row  Session
	ok   bool
}

func New(root string, broker *permit.Broker, saved *store.Sessions) *Manager {
	m := &Manager{
		root: root, broker: broker, saved: saved,
		procs: map[string]*proc{}, follows: map[string]*follow{}, rows: map[string]cachedRow{},
		shells: map[string]*shellRun{}, scans: map[string]*earlier{}, behind: map[string]bool{}, titled: map[string]time.Time{}, untitled: map[string]bool{},
	}
	// A session started here but not yet sent to has no transcript, so all
	// that says it exists is its place among the open ones.
	if ids := saved.IDs(); len(ids) > 0 {
		files := transcriptFiles(root)
		for _, id := range ids {
			if saved.Agent(id) == "codex" {
				// From when dv ran Codex's own sessions, which it no longer does.
				saved.Set(id, false)
			} else if _, ok := files[id]; !ok {
				m.procs[id] = m.newProc(id, root, false)
			}
		}
	}
	broker.SetOwned(m.runs)
	go m.reap()
	return m
}

// Available reports whether there is a Claude Code to run.
func Available() bool {
	_, err := exec.LookPath("claude")
	return err == nil
}

// Visible reports whether a session's permission prompts belong in the page:
// it is open in the Agent view, or dv runs it.
func (m *Manager) Visible(session string) bool {
	return m.runs(session) || m.saved.Has(session)
}

func (m *Manager) runs(session string) bool {
	m.mu.Lock()
	p := m.procs[session]
	m.mu.Unlock()
	if p == nil {
		return false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.cmd != nil
}

// Sessions lists the conversations started in the repository: those open in
// dv first, then the rest newest first.
func (m *Manager) Sessions() []Session {
	files := transcriptFiles(m.root)
	live := m.running()
	opts := m.Options()
	opened := map[string]int{} // 1 for the latest
	for i, id := range m.saved.IDs() {
		opened[id] = i + 1
	}
	temporary, kept, settled := m.saved.TemporaryIDs(), m.saved.KeptIDs(), m.saved.SettledIDs()
	m.mu.Lock()
	procs := make(map[string]*proc, len(m.procs))
	for id, p := range m.procs {
		procs[id] = p
	}
	m.mu.Unlock()

	out := []Session{}
	for id, path := range files {
		row, ok := m.row(path)
		if !ok || !within(row.Cwd, m.root) {
			continue
		}
		row.ID, row.Open = id, opened[id] > 0
		if isAgyTranscript(path) {
			row.Agent = "agy"
		}
		row.Running, row.Busy = where(procs[id], live[id])
		_, row.Waiting = backgroundOf(procs[id])
		row.Shared = m.shared(id, live[id])
		row.Temporary, row.Kept, row.Settled = slices.Contains(temporary, id), slices.Contains(kept, id), slices.Contains(settled, id)
		if gw := gateway.Active(); gw != nil && row.Agent == "" {
			row.Unasked = !gw.Asking(id)
		}
		if row.Temporary && !row.Open && row.Running == "" {
			delete(procs, id)
			continue
		}
		row.Status = statusOf(procs[id])
		// Rewound, the file ends on the branch left behind until the next message.
		if r, ok := m.saved.Rewound(id); ok && !r.Sent {
			row.Last, row.LastBy = "", ""
		}
		if c := windowFor(row.model, opts); row.used > 0 && c.Max > 0 {
			if p := procs[id]; p != nil {
				p.mu.Lock()
				if p.cmd != nil && p.context != nil {
					c = *p.context
				}
				p.mu.Unlock()
			}
			c.Used = row.used
			row.Context = &c
		}
		out = append(out, row)
		delete(procs, id)
	}
	// Started here, with nothing said yet.
	for id, p := range procs {
		p.mu.Lock()
		row := Session{ID: id, Title: p.title, Cwd: p.cwd, Updated: p.lastUsed, Open: opened[id] > 0, Temporary: slices.Contains(temporary, id), Kept: slices.Contains(kept, id)}
		if p.agyKind {
			row.Agent = "agy"
		}
		p.mu.Unlock()
		row.Running, row.Busy = where(p, running{})
		row.Status = statusOf(p)
		out = append(out, row)
	}
	// Open sessions keep the order they were opened in, or two at work would
	// trade places each time one wrote.
	slices.SortFunc(out, func(a, b Session) int {
		if ra, rb := opened[a.ID], opened[b.ID]; ra > 0 || rb > 0 {
			return cmp.Compare(cmp.Or(ra, math.MaxInt), cmp.Or(rb, math.MaxInt))
		}
		// By id where they were written at the same moment: the files come in
		// no order, so two alike would trade places on every listing.
		return cmp.Or(b.Updated.Compare(a.Updated), cmp.Compare(a.ID, b.ID))
	})
	asks := m.saved.AskIDs()
	out = slices.DeleteFunc(out, func(s Session) bool { return slices.Contains(asks, s.ID) })
	made := m.saved.Titles()
	for i := range out {
		m.named(&out[i], made[out[i].ID])
	}
	return out
}

// Activity is what a session open in dv is doing, for word of it to reach the
// reader wherever in the page, or out of it, they are.
type Activity struct {
	ID        string    `json:"id"`
	Title     string    `json:"title,omitempty"`
	Agent     string    `json:"agent,omitempty"`
	Running   string    `json:"running,omitempty"`
	Busy      bool      `json:"busy,omitempty"`
	Waiting   bool      `json:"waiting,omitempty"` // see Session.Waiting
	Status    string    `json:"status,omitempty"`
	Shared    bool      `json:"shared,omitempty"`
	Temporary bool      `json:"temporary,omitempty"`
	Last      string    `json:"last,omitempty"` // Claude's, when it spoke last
	Updated   time.Time `json:"updated"`
	Sent      time.Time `json:"sent,omitzero"` // when the reader last wrote to it, if known
}

// Activity lists the sessions open in dv or run by it, newest first as the
// session list has them.
func (m *Manager) Activity() []Activity {
	live := m.running()
	m.mu.Lock()
	procs := maps.Clone(m.procs)
	m.mu.Unlock()
	ids := m.saved.IDs()
	for id := range procs {
		if m.runs(id) && !slices.Contains(ids, id) {
			ids = append(ids, id)
		}
	}
	slices.Sort(ids)
	files := transcriptFiles(m.root)
	made := m.saved.Titles()
	out := []Activity{}
	for _, id := range ids {
		a := Activity{ID: id}
		a.Running, a.Busy = where(procs[id], live[id])
		_, a.Waiting = backgroundOf(procs[id])
		if a.Busy {
			a.Status = statusOf(procs[id])
		}
		a.Shared = m.shared(id, live[id])
		if path := files[id]; path != "" {
			if row, ok := m.row(path); ok {
				a.Title, a.Agent, a.Updated, a.Sent = cmp.Or(row.Title, made[id].Text, row.Prompt), row.Agent, row.Updated, row.Sent
				if row.LastBy != "you" {
					a.Last = row.Last
				}
			}
		}
		if p := procs[id]; p != nil && (a.Title == "" || a.Updated.IsZero()) {
			p.mu.Lock()
			a.Title = cmp.Or(a.Title, p.title)
			if a.Updated.IsZero() {
				a.Updated = p.lastUsed
			}
			p.mu.Unlock()
		}
		out = append(out, a)
	}
	temporary := m.saved.TemporaryIDs()
	for i := range out {
		out[i].Temporary = slices.Contains(temporary, out[i].ID)
	}
	slices.SortStableFunc(out, func(a, b Activity) int {
		return cmp.Or(b.Updated.Compare(a.Updated), cmp.Compare(a.ID, b.ID))
	})
	// An ask is followed in its panel alone: no notices, no chat, no count at work.
	asks := m.saved.AskIDs()
	return slices.DeleteFunc(out, func(a Activity) bool { return slices.Contains(asks, a.ID) })
}

// Title is what the session list calls a session, "" for one nothing has been
// said in.
func (m *Manager) Title(id string) string {
	path := transcriptFiles(m.root)[id]
	if path == "" {
		return ""
	}
	row, _ := m.row(path)
	return cmp.Or(row.Title, m.saved.Titles()[id].Text, row.Prompt)
}

// FirstTitle is what the folder's first session is called, which names a
// task until the user names it: its AI title - Claude Code's, or the one dv
// has made - and only where none can come, its own name or the start of its
// first message. "" while one is still to come. A temporary session, or an
// ask, doesn't count.
func (m *Manager) FirstTitle() string {
	asks := m.saved.AskIDs()
	var first *Session
	list := m.Sessions()
	for i, s := range list {
		if s.Temporary || slices.Contains(asks, s.ID) {
			continue
		}
		if first == nil || s.started.Before(first.started) {
			first = &list[i]
		}
	}
	if first == nil {
		return ""
	}
	ai := cmp.Or(first.ai, m.saved.Titles()[first.ID].Text)
	if first.custom == "" {
		ai = cmp.Or(first.Title, ai)
	}
	if ai != "" {
		return ai
	}
	m.mu.Lock()
	failed := m.untitled[first.ID]
	m.mu.Unlock()
	if m.AutoTitles != nil && m.AutoTitles() && !failed {
		return ""
	}
	if first.custom != "" {
		return first.custom
	}
	words := strings.Fields(first.Prompt)
	name := ""
	for i, w := range words {
		if len(name)+1+len(w) > 60 && i > 0 {
			return name + "…"
		}
		name = strings.TrimSpace(name + " " + w)
	}
	return name
}

// Reply is what the agent said last in a session, whole and as written - the
// Markdown of it - where Activity has the start of it on one line.
func (m *Manager) Reply(id string) string {
	path := transcriptFiles(m.root)[id]
	if path == "" {
		return ""
	}
	return lastReply(path)
}

// backgroundOf is the work a process dv runs has going past its turns, and
// whether that is all it is doing.
func backgroundOf(p *proc) ([]Background, bool) {
	if p == nil {
		return nil, false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.cmd == nil {
		return nil, false
	}
	return slices.Clone(p.background), p.waiting()
}

// where says who has a session open: dv, a terminal, or nobody.
func where(p *proc, r running) (string, bool) {
	if p != nil {
		p.mu.Lock()
		defer p.mu.Unlock()
		if p.cmd != nil {
			return "dv", p.busy
		}
	}
	if r.SessionID != "" {
		return "terminal", r.Status == "busy"
	}
	return "", false
}

// statusOf is what a process dv runs last said it is doing, when that is more
// than working: "compacting". A terminal does not say.
func statusOf(p *proc) string {
	if p == nil {
		return ""
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.cmd == nil || p.status != "compacting" {
		return ""
	}
	return p.status
}

func (m *Manager) row(path string) (Session, bool) {
	fi, err := os.Stat(path)
	if err != nil {
		return Session{}, false
	}
	m.mu.Lock()
	c, hit := m.rows[path]
	m.mu.Unlock()
	row, ok := c.row, c.ok
	if !hit || c.size != fi.Size() || !c.mod.Equal(fi.ModTime()) {
		row, ok = summarize(path)
		// A long turn can push the last message sent out of the end summarize
		// reads; looked at every second, the file was seen with it.
		if hit && row.Sent.IsZero() && fi.Size() > c.size {
			row.Sent = c.row.Sent
		}
		m.mu.Lock()
		m.rows[path] = cachedRow{fi.Size(), fi.ModTime(), row, ok}
		m.mu.Unlock()
	}
	e, all := m.earlier(path, fi.Size())
	row.Title = cmp.Or(row.custom, e.custom, row.ai, e.ai)
	if all {
		row.prompts = max(e.prompts, 1)
	}
	return row, ok
}

// earlier is what is known of a transcript's titles further back than the end
// summarize reads, and whether that is all there is. A file not read through
// to there yet is read on away from the listing, for the next one.
func (m *Manager) earlier(path string, size int64) (earlier, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	e := m.scans[path]
	if e == nil || e.to < size {
		m.behind[path] = true
		if !m.reading {
			m.reading = true
			go m.readBehind()
		}
	}
	if e == nil {
		return earlier{}, false
	}
	return *e, e.to+summaryEnds >= size
}

func (m *Manager) readBehind() {
	for {
		m.mu.Lock()
		path := ""
		for path = range m.behind {
			break
		}
		if path == "" {
			m.reading = false
			m.mu.Unlock()
			return
		}
		delete(m.behind, path)
		var e earlier
		if was := m.scans[path]; was != nil {
			e = *was
		}
		m.mu.Unlock()
		e.readOn(path)
		m.mu.Lock()
		m.scans[path] = &e
		m.mu.Unlock()
	}
}

// running is runningSessions less often: every page listing and following
// asks, and the answer is a directory of files to read.
func (m *Manager) running() map[string]running {
	m.mu.Lock()
	defer m.mu.Unlock()
	if time.Since(m.liveAt) > time.Second {
		// dv's own processes list themselves too; those are dv's, not a
		// terminal's, and leaving them out first keeps a terminal sharing one.
		own := map[int]bool{}
		for _, p := range m.procs {
			if pid := p.pid.Load(); pid != 0 {
				own[int(pid)] = true
			}
		}
		m.live, m.liveAt = runningSessions(own), time.Now()
	}
	return m.live
}

// elsewhere is whether another process has a session open that dv may not
// talk to as well.
func (m *Manager) elsewhere(id string) bool {
	r, ok := m.running()[id]
	return ok && m.saved.SharedWith(id) != r.PID
}

// shared is whether dv talks to a session another process has open too.
func (m *Manager) shared(id string, r running) bool {
	return r.SessionID != "" && m.saved.SharedWith(id) == r.PID
}

// Share lets dv talk to a session another process has open, until that
// process ends or the session is closed here. Neither process sees what the
// other says: the one that writes after the other branches the conversation,
// and the page shows the branch written last.
func (m *Manager) Share(id string) error {
	r, ok := m.running()[id]
	if !ok {
		return nil
	}
	if _, err := m.saved.Set(id, true); err != nil {
		return err
	}
	if err := m.saved.SetShared(id, r.PID); err != nil {
		return err
	}
	m.signal(id, false)
	m.broker.Notify()
	return nil
}

// Create starts a new session in the repository. Nothing runs until the first
// message is sent.
func (m *Manager) Create() (string, error) { return m.create(m.root, false) }

// CreateAsk is Create for the Ask panel: marked before anything is told of
// it, so it is never listed, and never open, being the panel's alone.
func (m *Manager) CreateAsk() (string, error) { return m.create(m.root, true) }

// CreateIn is Create for a session that works in a folder under the
// repository, such as a worktree kept inside it.
func (m *Manager) CreateIn(cwd string) (string, error) {
	if !within(cwd, m.root) {
		return "", fmt.Errorf("%s is not inside %s", cwd, m.root)
	}
	return m.create(cwd, false)
}

func (m *Manager) create(cwd string, ask bool) (string, error) {
	id := newUUID()
	m.mu.Lock()
	m.procs[id] = m.newProc(id, cwd, false)
	m.mu.Unlock()
	if ask {
		if err := m.saved.SetAsk(id, true); err != nil {
			return "", err
		}
	} else if _, err := m.saved.Set(id, true); err != nil {
		return "", err
	}
	m.broker.Notify()
	return id, nil
}

// SetAsk marks a session as the Ask panel's, left out of the list and of
// what is told of sessions at work; off, it is an ordinary session again.
func (m *Manager) SetAsk(id string, on bool) error {
	if err := m.saved.SetAsk(id, on); err != nil {
		return err
	}
	m.broker.Notify()
	return nil
}

// SetTemporary marks a session to leave the list once it is closed. Its
// transcript stays, for the terminal's --resume. Marking one opens it: a past
// session, closed already, would leave the list while it is being looked at.
func (m *Manager) SetTemporary(id string, on bool) error {
	if on {
		if _, err := m.saved.Set(id, true); err != nil {
			return err
		}
	}
	if err := m.saved.SetTemporary(id, on); err != nil {
		return err
	}
	m.broker.Notify()
	return nil
}

// Remove takes a session out of the list in one step, closing it if open: it
// is marked temporary without being opened first, as SetTemporary would.
// Its transcript stays, and unmarking it brings it back.
func (m *Manager) Remove(id string) error {
	if err := m.saved.SetTemporary(id, true); err != nil {
		return err
	}
	return m.SetOpen(id, false)
}

// SetSettled puts a session away, closing it, or brings it back to the list's
// recent ones. Opening it again unsettles it too.
func (m *Manager) SetSettled(id string, on bool) error {
	if err := m.saved.SetSettled(id, on); err != nil {
		return err
	}
	if on {
		return m.SetOpen(id, false)
	}
	m.broker.Notify()
	return nil
}

// SetKept keeps a session running: it is not stopped for being idle, and
// starts with dv. Keeping one opens and starts it.
func (m *Manager) SetKept(id string, on bool) error {
	if on {
		if _, err := m.saved.Set(id, true); err != nil {
			return err
		}
	}
	if err := m.saved.SetKept(id, on); err != nil {
		return err
	}
	if on {
		return m.Start(id)
	}
	m.broker.Notify()
	return nil
}

// StartKept starts the sessions kept running, as dv starts. One a terminal
// has open is the terminal's, and is left to it.
func (m *Manager) StartKept() {
	for _, id := range m.saved.KeptIDs() {
		m.Start(id)
	}
}

// SetOpen opens a session in the Agent view or closes it. Closing one dv runs
// stops it, and it is kept running no longer; the session stays on disk.
func (m *Manager) SetOpen(id string, open bool) error {
	if _, err := m.saved.Set(id, open); err != nil {
		return err
	}
	if !open {
		if err := m.saved.SetKept(id, false); err != nil {
			return err
		}
		if err := m.saved.SetShared(id, 0); err != nil {
			return err
		}
	}
	if !open {
		m.mu.Lock()
		p := m.procs[id]
		delete(m.procs, id)
		m.mu.Unlock()
		if p != nil {
			p.stop()
		}
	}
	m.broker.Notify()
	return nil
}

// Start runs a session ahead of a message, as looking at one does: stopped
// while idle, it has no process for other sessions to send to.
func (m *Manager) Start(id string) error {
	p, err := m.procFor(id)
	if err != nil {
		return err
	}
	name := p.nameToStart()
	p.mu.Lock()
	err = p.startLocked(name)
	// Idle from the look, so it is not stopped again straight away.
	p.lastUsed = time.Now()
	p.mu.Unlock()
	m.broker.Notify()
	return err
}

func (m *Manager) instructions(id string) string {
	if m.Instructions == nil {
		return ""
	}
	return m.Instructions(id)
}

func (m *Manager) newProc(id, cwd string, resume bool) *proc {
	p := &proc{id: id, cwd: cwd, broker: m.broker, resume: resume, lastUsed: time.Now()}
	// A resume starts on the user's settings, not what the session last ran with.
	pick := m.saved.Picked(id)
	p.model, p.effort = pick.Model, pick.Effort
	p.agyKind = m.saved.Agent(id) == "agy" || IsAgyModel(p.model)
	if r, ok := m.saved.Rewound(id); ok && !r.Sent {
		p.resumeAt = r.At
	}
	p.changed = func() { m.signal(id, false) }
	p.wrote = func() { m.signal(id, true) }
	p.named = func() string { return agentName(transcriptFiles(m.root)[id]) }
	p.suggests = func() bool { return m.Suggests != nil && m.Suggests() }
	p.instructions = func() string { return m.instructions(id) }
	p.env = func() []string {
		if m.Env == nil {
			return nil
		}
		return m.Env(id)
	}
	p.unasked = func(path string) bool { return m.Unasked != nil && unasked(m.Unasked(), m.root, path) }
	p.picked = func(model, effort string) {
		p.mu.Lock()
		p.model, p.effort = model, effort
		p.mu.Unlock()
		m.saved.SetPicked(id, store.Pick{Model: model, Effort: effort})
	}
	p.fellBack = func(at string, sw store.ModelSwitch) { m.markModel(id, at, sw) }
	// Still in AutoAskEdits, Claude is told of it again with the next message.
	// Out of it, what is still to be told is that it is over.
	p.compacted = func() {
		p.mu.Lock()
		asking := p.mode == AutoAskEdits
		p.mu.Unlock()
		if asking {
			m.saved.SetToldEdits(id, false)
		}
	}
	p.ended = func() {
		// A turn spends from the plan; the next look should show it.
		m.mu.Lock()
		m.usageAt = time.Time{}
		m.mu.Unlock()
	}
	p.sent = func() {
		// The page keeps showing the rewound conversation until the file
		// moves on; a start after this must not rewind it again.
		if r, ok := m.saved.Rewound(id); ok && !r.Sent {
			if r.Last == "" {
				m.saved.SetRewound(id, nil)
			} else {
				r.Sent = true
				m.saved.SetRewound(id, &r)
			}
		}
	}
	return p
}

// procFor is the process for a session, made ready to start: a session only
// on disk is resumed, and one a terminal has open is refused.
func (m *Manager) procFor(id string) (*proc, error) {
	m.mu.Lock()
	p := m.procs[id]
	m.mu.Unlock()
	// One dv ran before may have been taken up in a terminal since it stopped.
	if p != nil && p.pid.Load() == 0 && m.elsewhere(id) {
		return nil, errors.New("this session is open in a terminal; dv follows it, but only the terminal can talk to it")
	}
	if p != nil {
		return p, nil
	}
	path := transcriptFiles(m.root)[id]
	row, ok := m.row(path)
	if !ok || !within(row.Cwd, m.root) {
		return nil, fmt.Errorf("no session %s in this repository", id)
	}
	if m.elsewhere(id) {
		return nil, errors.New("this session is open in a terminal; dv follows it, but only the terminal can talk to it")
	}
	mode := m.modeOf(id)
	m.mu.Lock()
	defer m.mu.Unlock()
	if p = m.procs[id]; p == nil {
		// Resumed where it was started: Claude Code finds a transcript by the
		// working directory's folder.
		p = m.newProc(id, row.Cwd, true)
		p.mode = mode
		p.agyKind = p.agyKind || isAgyTranscript(path)
		m.procs[id] = p
	}
	return p, nil
}

// modeOf is the mode a session is left in, as its page shows it: the
// transcript's last, or a switch since. With no page following it, the
// transcript is read here, as a page would, or a resume would start in
// whatever the user's settings start sessions in.
func (m *Manager) modeOf(id string) string {
	m.mu.Lock()
	f := m.follows[id]
	m.mu.Unlock()
	if f == nil {
		f = &follow{id: id, key: id}
		f.t = f.transcript(m.root)
		m.read(f)
	}
	f.mu.Lock()
	last := f.t.Last()
	f.mu.Unlock()
	leaf, switches := m.leaf(id, last), m.saved.Switches(id)
	f.mu.Lock()
	defer f.mu.Unlock()
	return m.ownMode(id, f.t.Mode(leaf, switches))
}

// Send gives a session a message, starting it if it is not running, and
// returns the uuid the message is written under: message, or a new one.
func (m *Manager) Send(id, message, text string, images []Image) (string, error) {
	m.awaitShell(id)
	return m.send(id, message, text, images)
}

func (m *Manager) send(id, message, text string, images []Image) (string, error) {
	// Claude Code would go on in a new session, and nothing more would come to this one.
	if f := strings.Fields(text); len(f) > 0 && f[0] == "/clear" {
		return "", errors.New("/clear would move Claude Code to a session dv is not showing. + starts a new one.")
	}
	// Open, for its prompts to reach the page; the Ask panel's is never open,
	// but dv runs it, which is as good while it has anything to ask.
	open := func() error {
		if slices.Contains(m.saved.AskIDs(), id) {
			return nil
		}
		_, err := m.saved.Set(id, true)
		return err
	}
	p, err := m.procFor(id)
	if err != nil {
		return "", err
	}
	if err := open(); err != nil {
		return "", err
	}
	return p.send(cmp.Or(message, newUUID()), text, images)
}

// Progress is how far a session has got with a message sent to it: queued
// behind the step the agent is on, or taken up while it is still busy.
func (m *Manager) Progress(id, message string) (queued, busy bool) {
	m.mu.Lock()
	p := m.procs[id]
	m.mu.Unlock()
	if p == nil {
		return false, false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return slices.ContainsFunc(p.queued, func(q Queued) bool { return q.UUID == message }), p.busy
}

// Picked is the model and effort asked for a session, "" for the agent's own.
func (m *Manager) Picked(id string) (model, effort string) {
	m.mu.Lock()
	p := m.procs[id]
	m.mu.Unlock()
	if p == nil {
		return "", ""
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.model, p.effort
}

// Unqueue takes back a message still waiting for the step Claude is on, as Up
// does in the terminal. It reports false once a turn has taken the message up.
func (m *Manager) Unqueue(id, message string) (bool, error) {
	m.mu.Lock()
	p := m.procs[id]
	m.mu.Unlock()
	if p == nil {
		return false, nil
	}
	if p.agyKind {
		return false, nil // agy takes a message in as it is sent
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	body, err := p.request(ctx, map[string]any{"subtype": "cancel_async_message", "message_uuid": message})
	if err != nil {
		return false, err
	}
	var r struct {
		Cancelled bool `json:"cancelled"`
	}
	json.Unmarshal(body, &r)
	if r.Cancelled {
		p.unqueue(message)
	}
	return r.Cancelled, nil
}

// Interrupt stops what the session is doing, as Esc does in the terminal.
func (m *Manager) Interrupt(id string) error {
	// Esc first stops a command run with !, which the agent has not been sent.
	if m.stopShell(id) {
		return nil
	}
	m.mu.Lock()
	p := m.procs[id]
	m.mu.Unlock()
	if p == nil {
		return nil
	}
	p.mu.Lock()
	a := p.agy
	p.mu.Unlock()
	if a != nil {
		return a.cancel()
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, err := p.request(ctx, map[string]any{"subtype": "interrupt"})
	return err
}

// StopTask stops what a call left running in the background, a command or an
// agent, by its task: the call's result's Detail.Background. It takes the
// process dv runs; one in a terminal is out of reach.
func (m *Manager) StopTask(id, task string) error {
	m.mu.Lock()
	p := m.procs[id]
	m.mu.Unlock()
	if p == nil {
		return errors.New("Claude Code is not running here")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := p.request(ctx, map[string]any{"subtype": "stop_task", "task_id": task}); err != nil {
		return err
	}
	// Claude Code says so in the transcript only once the agent takes the
	// notice up, which may be a turn away.
	m.mu.Lock()
	f := m.follows[id]
	m.mu.Unlock()
	resumed := ""
	if f != nil {
		f.mu.Lock()
		resumed = f.t.Resumed(task)
		f.version++
		f.mu.Unlock()
	}
	p.mu.Lock()
	if p.tasksStopped == nil {
		p.tasksStopped = map[string]string{}
	}
	p.tasksStopped[task] = resumed
	p.mu.Unlock()
	m.signal(id, false)
	return nil
}

// Configure sets the model, permission mode or effort, for the process running
// now and the next one started.
func (m *Manager) Configure(id string, model, mode, effort *string) error {
	p, err := m.procFor(id)
	if err != nil {
		return err
	}
	if mode != nil {
		if err := m.saved.SetAsksEdits(id, *mode == AutoAskEdits); err != nil {
			return err
		}
	}
	if model != nil {
		if err := m.switchAgent(id, p, IsAgyModel(*model)); err != nil {
			return err
		}
	}
	opts := m.Options()
	p.mu.Lock()
	if p.agyKind {
		opts.Models = AgyModels()
	}
	if model != nil {
		p.model = *model
		// An effort the new model does not take would fail its next start.
		if i := slices.IndexFunc(opts.Models, func(o Model) bool { return o.ID == *model }); i >= 0 && !slices.Contains(opts.Models[i].Efforts, p.effort) {
			p.effort = ""
		}
	}
	switched := mode != nil && *mode != p.mode
	if mode != nil {
		p.mode = *mode
	}
	if effort != nil {
		p.effort = *effort
	}
	live := p.cmd != nil
	a := p.agy
	pick := store.Pick{Model: p.model, Effort: p.effort}
	p.mu.Unlock()
	if err := m.saved.SetPicked(id, pick); err != nil {
		return err
	}
	if switched {
		m.markSwitch(id, *mode)
	}
	if model != nil {
		m.markModel(id, "", store.ModelSwitch{To: *model})
	}
	if a != nil {
		// Applied once the session is open, if it is still opening.
		go func() {
			<-a.ready
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			if err := a.apply(ctx, model, effort, mode); err != nil {
				a.log.note(err.Error())
			}
		}()
	} else if live {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if model != nil {
			// Claude Code's "default" is its recommendation, not the model the
			// user's settings start on, which is what "" means here.
			if _, err := p.request(ctx, map[string]any{"subtype": "set_model", "model": cmp.Or(*model, m.Options().Model, "default")}); err != nil {
				return err
			}
		}
		if mode != nil {
			if _, err := p.request(ctx, map[string]any{"subtype": "set_permission_mode", "mode": claudeMode(*mode)}); err != nil {
				return err
			}
		}
		if effort != nil {
			settings := map[string]any{"effortLevel": *effort}
			if _, err := p.request(ctx, map[string]any{"subtype": "apply_flag_settings", "settings": settings}); err != nil {
				return err
			}
		}
		// A model has its own effort, so either change can move it.
		go p.refresh()
	}
	p.changed()
	return nil
}

// switchAgent puts a session on agy or Claude Code, as its model needs. Only
// one with nothing said yet can move: neither agent can take up the other's
// conversation.
func (m *Manager) switchAgent(id string, p *proc, agy bool) error {
	p.mu.Lock()
	same := p.agyKind == agy
	p.mu.Unlock()
	if same {
		return nil
	}
	if transcriptFiles(m.root)[id] != "" {
		if agy {
			return errors.New("a Claude Code session can't go on with Antigravity: start a new session for an Antigravity model")
		}
		return errors.New("an Antigravity session can't go on with Claude Code: start a new session for this model")
	}
	p.stop()
	p.mu.Lock()
	p.agyKind = agy
	p.mu.Unlock()
	agent := ""
	if agy {
		agent = "agy"
	}
	return m.saved.SetAgent(id, agent)
}

// ownMode is dv's name for a mode Claude Code recorded: its auto, where the
// session was put in AutoAskEdits, is that.
func (m *Manager) ownMode(id, recorded string) string {
	if recorded == "auto" && m.saved.AsksEdits(id) {
		return AutoAskEdits
	}
	return recorded
}

// AsksEdits says whether a session is in AutoAskEdits, for its messages to
// say so.
func (m *Manager) AsksEdits(id string) bool {
	p, err := m.procFor(id)
	if err != nil {
		return false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.mode == AutoAskEdits
}

// markSwitch keeps where in the conversation the mode was changed, which the
// transcript says nothing of until the next message. Before the first there is
// nowhere to mark: the session starts in the mode.
func (m *Manager) markSwitch(id, to string) {
	m.mark(id, "", store.Switch{To: to})
}

// markModel keeps a change of model where it was made: after the message
// at names, as a refused one, or where the conversation has got to.
func (m *Manager) markModel(id, at string, sw store.ModelSwitch) {
	m.mark(id, at, store.Switch{Model: &sw})
}

func (m *Manager) mark(id, at string, sw store.Switch) {
	m.mu.Lock()
	f := m.follows[id]
	m.mu.Unlock()
	if f == nil {
		return
	}
	if at == "" {
		f.mu.Lock()
		last := f.t.Last()
		f.mu.Unlock()
		if last == "" {
			return
		}
		at = cmp.Or(m.leaf(id, last), last)
	}
	sw.After = at
	if m.saved.AddSwitch(id, sw) != nil {
		return
	}
	f.mu.Lock()
	f.version++
	f.mu.Unlock()
}

// Rename titles a session, as /rename does in the terminal. A terminal that
// has the session open keeps its own title, so it is left to rename it.
func (m *Manager) Rename(id, title string) error {
	title = strings.Join(strings.Fields(title), " ")
	if title == "" {
		return errors.New("a session needs a name")
	}
	if m.elsewhere(id) {
		return errors.New("this session is open in a terminal; rename it there with /rename")
	}
	m.mu.Lock()
	p := m.procs[id]
	m.mu.Unlock()
	if p != nil {
		p.mu.Lock()
		live := p.cmd != nil
		p.title = title
		p.mu.Unlock()
		if live {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			_, err := p.request(ctx, map[string]any{"subtype": "rename_session", "title": title, "source": "host", "session_id": id})
			return err
		}
	}
	path := transcriptFiles(m.root)[id]
	if path == "" {
		if p != nil {
			return nil // it is named as it starts
		}
		return fmt.Errorf("no session %s in this repository", id)
	}
	return writeTitle(path, id, title)
}

// writeTitle names a session nothing is running, as Claude Code's /rename
// does: its title, and the name other sessions send to.
func writeTitle(path, id, title string) error {
	var lines []byte
	for _, v := range []map[string]string{
		{"type": "custom-title", "customTitle": title, "sessionId": id},
		{"type": "agent-name", "agentName": title, "sessionId": id},
	} {
		b, _ := json.Marshal(v)
		lines = append(append(lines, b...), '\n')
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = f.Write(lines)
	return err
}

// agentName is the name a transcript last gave its session, "" for none.
func agentName(path string) string {
	f, err := os.Open(path)
	if path == "" || err != nil {
		return ""
	}
	defer f.Close()
	name := ""
	rd := bufio.NewReaderSize(f, 1<<16)
	for {
		line, err := rd.ReadBytes('\n')
		if bytes.Contains(line, []byte(`"type":"agent-name"`)) {
			var r struct {
				Name string `json:"agentName"`
			}
			if json.Unmarshal(line, &r) == nil && r.Name != "" {
				name = r.Name
			}
		}
		if err != nil {
			return name
		}
	}
}

// Rewind takes a session back to just before one of its prompts, as the
// terminal's double Esc does: the conversation, the code Claude changed since,
// or both. before is the assistant message the prompt followed. Rewinding past
// the first prompt leaves nothing to keep, so that starts a new session, whose
// id is returned.
func (m *Manager) Rewind(id, prompt, before string, conversation, code bool) (string, error) {
	p, err := m.procFor(id)
	if err != nil {
		return "", err
	}
	if p.agyKind {
		return "", errors.New("Antigravity can't go back in its conversation, and keeps no copies of the files it changes")
	}
	if code {
		name := p.nameToStart()
		p.mu.Lock()
		err := p.startLocked(name)
		p.mu.Unlock()
		if err != nil {
			return "", err
		}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		body, err := p.request(ctx, map[string]any{"subtype": "rewind_files", "user_message_id": prompt})
		if err != nil {
			return "", err
		}
		var r struct {
			CanRewind bool   `json:"canRewind"`
			Error     string `json:"error"`
		}
		json.Unmarshal(body, &r)
		if !r.CanRewind {
			return "", fmt.Errorf("Claude Code cannot restore the code from there: %s", cmp.Or(r.Error, "it kept no copy of the files"))
		}
	}
	if !conversation {
		return id, nil
	}
	if before == "" {
		return m.Create()
	}
	p.stop()
	p.mu.Lock()
	p.resume, p.resumeAt = true, before
	p.mu.Unlock()
	r := &store.Rewind{At: before}
	m.mu.Lock()
	f := m.follows[id]
	m.mu.Unlock()
	if f != nil {
		f.mu.Lock()
		r.Last = f.t.Last()
		f.version++
		f.mu.Unlock()
	}
	if err := m.saved.SetRewound(id, r); err != nil {
		return "", err
	}
	m.signal(id, false)
	return id, nil
}

// Prompts are what was said in a session back to its start - messages and
// commands - to pick one to rewind to; a page shows only from the latest
// compaction. Rewound to before one, Claude Code goes on from the conversation
// as it was then, whole.
func (m *Manager) Prompts(id string) []Item {
	prompts := []Item{}
	for _, it := range m.items(id) {
		if (it.Kind == "prompt" || it.Kind == "command") && it.UUID != "" {
			prompts = append(prompts, it)
		}
	}
	return prompts
}

// Failed is whether the session's last turn ended on an error or an
// interruption rather than on what the agent did.
func (m *Manager) Failed(id string) bool { return failed(m.items(id)) }

func failed(items []Item) bool {
	for _, it := range slices.Backward(items) {
		switch it.Kind {
		case "note":
			if it.Error || it.Text == "Interrupted" {
				return true
			}
		case "text", "tool", "prompt", "command", "shell":
			return false
		}
	}
	return false
}

// items is the whole of the conversation the session is on.
func (m *Manager) items(id string) []Item {
	m.mu.Lock()
	f := m.follows[id]
	m.mu.Unlock()
	if f != nil {
		m.readWhole(f)
		f.mu.Lock()
		last := f.t.Last()
		f.mu.Unlock()
		leaf := m.leaf(id, last)
		f.mu.Lock()
		defer f.mu.Unlock()
		return f.t.Items(leaf)
	}
	path := transcriptFiles(m.root)[id]
	if path == "" {
		return nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	t := newTranscript(m.root)
	t.Feed(data)
	return t.Items(m.leaf(id, t.Last()))
}

// Edit is the diff a tool call in a session made.
func (m *Manager) Edit(id, tool string) (*EditDiff, error) {
	line, err := m.resultLine(id, tool)
	return editOf(line, err, m.root)
}

// Output is the whole result of one of a session's tool calls.
func (m *Manager) Output(id, tool string) (*Output, error) {
	line, err := m.resultLine(id, tool)
	if err != nil {
		return nil, err
	}
	return outputFrom(line, m.root, tool)
}

// Image is the picture one of a session's Read calls was shown.
func (m *Manager) Image(id, tool string) (*Image, error) {
	line, err := m.resultLine(id, tool)
	if err != nil {
		return nil, err
	}
	return imageFrom(line)
}

// PromptImage is the nth picture sent with one of a session's messages.
func (m *Manager) PromptImage(id, message string, n int) (*Image, error) {
	path, err := m.transcript(id)
	if err != nil {
		return nil, err
	}
	return promptImage(path, message, n)
}

// resultLine is the line a call's result is recorded on: in the session's
// transcript or, for a call one of its agents made, in that agent's.
func (m *Manager) resultLine(id, tool string) ([]byte, error) {
	path, err := m.transcript(id)
	if err != nil {
		return nil, err
	}
	line, err := resultLine(path, tool)
	if errors.Is(err, errNoResult) {
		for _, sub := range subagentFiles(path, id) {
			if l, e := resultLine(sub, tool); e == nil {
				return l, nil
			}
		}
	}
	return line, err
}

// TaskOutput is the file a call left running in the background writes its
// output to, as its result says; Claude Code keeps these under a tasks folder.
func (m *Manager) TaskOutput(id, tool string) (string, error) {
	line, err := m.resultLine(id, tool)
	if err != nil {
		return "", err
	}
	var r resultEntry
	if json.Unmarshal(line, &r) != nil || r.Result.Background == "" {
		return "", errNoTask
	}
	for _, b := range r.Message.Content {
		if b.ToolUseID != tool {
			continue
		}
		path := firstGroup(taskOutput, resultText(b))
		if filepath.Base(path) == r.Result.Background+".output" && filepath.Base(filepath.Dir(path)) == "tasks" {
			return path, nil
		}
	}
	return "", errNoTask
}

var (
	errNoTask  = errors.New("this call left nothing running in the background")
	taskOutput = regexp.MustCompile(`Output is being written to: (\S+\.output)`)
)

func (m *Manager) transcript(id string) (string, error) {
	if path := transcriptFiles(m.root)[id]; path != "" {
		return path, nil
	}
	return "", fmt.Errorf("no session %s in this repository", id)
}

// Close stops every session dv runs, as dv exits.
func (m *Manager) Close() {
	m.mu.Lock()
	procs := slices.Collect(maps.Values(m.procs))
	m.mu.Unlock()
	var wg sync.WaitGroup
	for _, p := range procs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			p.stop()
		}()
	}
	wg.Wait()
}

// idleFor is how long a session dv runs may sit unused before it is stopped.
// It resumes on the next message, so all that goes is a process.
const idleFor = 30 * time.Minute

// closeEvery is how often the open sessions are looked over for CloseIdle.
const closeEvery = 10

func (m *Manager) reap() {
	for tick := 1; ; tick++ {
		time.Sleep(time.Minute)
		if tick%closeEvery == 0 {
			m.closeIdle(time.Now())
		}
		kept := m.saved.KeptIDs()
		// Each process looked at apart from m.mu, which one starting would hold up.
		m.mu.Lock()
		var unwatched []*proc
		for id, p := range m.procs {
			if m.follows[id] == nil && !slices.Contains(kept, id) {
				unwatched = append(unwatched, p)
			}
		}
		m.mu.Unlock()
		var idle []*proc
		for _, p := range unwatched {
			p.mu.Lock()
			if p.cmd != nil && !p.busy && len(p.asks) == 0 && len(p.background) == 0 && time.Since(p.lastUsed) > idleFor {
				idle = append(idle, p)
			}
			p.mu.Unlock()
		}
		for _, p := range idle {
			p.stop()
		}
	}
}

// closeIdle moves to Recent each open session with no message for longer
// than CloseIdle says, as closing it would, so a list kept on a phone, where
// nothing is closed by hand, holds what is current. One kept running, at
// work, or running at all - in dv or a terminal - stays.
func (m *Manager) closeIdle(now time.Time) {
	after := time.Duration(0)
	if m.CloseIdle != nil {
		after = m.CloseIdle()
	}
	if after <= 0 {
		return
	}
	for _, s := range m.Sessions() {
		if s.Open && !s.Kept && !s.Busy && s.Running == "" && !s.Updated.IsZero() && now.Sub(s.Updated) > after {
			m.SetOpen(s.ID, false)
		}
	}
}

// Live is what a session is doing, beyond what its transcript says.
type Live struct {
	Found   bool   `json:"found"`             // the transcript exists yet
	Agent   string `json:"agent,omitempty"`   // "agy"; "" is Claude Code
	Running string `json:"running,omitempty"` // dv | terminal
	Busy    bool   `json:"busy,omitempty"`
	// Waiting: its turn is over, and Background is all that goes on. Claude
	// Code still says busy while it waits on an agent, but not on a command.
	Waiting    bool         `json:"waiting,omitempty"`
	Background []Background `json:"background,omitempty"`
	Shared     bool         `json:"shared,omitempty"` // see Session.Shared
	Model      string       `json:"model"`            // asked for; "" is the user's default
	Using      string       `json:"using,omitempty"`
	// The model the transcript was last answered on, which a resumed session
	// goes on with unless another is asked for.
	LastModel   string   `json:"lastModel,omitempty"`
	LastEffort  string   `json:"lastEffort,omitempty"`
	Mode        string   `json:"mode,omitempty"`
	Effort      string   `json:"effort,omitempty"` // asked for
	EffortUsing string   `json:"effortUsing,omitempty"`
	Context     *Context `json:"context,omitempty"`
	Queued      []Queued `json:"queued,omitempty"` // sent while busy, not yet taken up
	Status      string   `json:"status,omitempty"`
	Error       string   `json:"error,omitempty"`
	Cost        float64  `json:"cost,omitempty"`
	Blocks      []Block  `json:"blocks,omitempty"`
	// Since is when the turn going on began, where that is known.
	Since string `json:"since,omitempty"`
	Shell *Shell `json:"shell,omitempty"` // a command run with ! that has not reached the agent
	// Suggestion is the next message Claude Code guessed after the last turn.
	Suggestion string `json:"suggestion,omitempty"`
}

// Update is what a page following a session is sent: the items that are new
// or changed since its last update - all of them, when Reset - and the live
// state.
type Update struct {
	Reset bool `json:"reset,omitempty"`
	// Keep is how many of the items the page has to keep, the rest gone,
	// before patching in Items; unset, it keeps them all.
	Keep  *int   `json:"keep,omitempty"`
	Items []Item `json:"items,omitempty"`
	// Before are items to go ahead of all the page has: a long conversation
	// sent whole comes end first, for what was said last to show at once.
	Before  []Item   `json:"before,omitempty"`
	More    bool     `json:"more,omitempty"` // the rest of this update is coming
	Earlier *Earlier `json:"earlier,omitempty"`
	Live    Live     `json:"live"`
}

// Earlier is the conversation above where a page shows a session from.
type Earlier struct {
	Messages int `json:"messages,omitempty"` // said in the part Next shows, when known
	// The from that shows it back to the compaction before: its key, "all", or
	// before:<key> while what came before has not been read.
	Next string `json:"next"`
}

// Sub is one page following a session.
type Sub struct {
	Changed chan struct{}
	version int
	keys    []string
	hashes  map[string]uint64
	// Where the conversation is shown from: a compaction's key, or "all";
	// until the first update, "" for the latest compaction then.
	from    string
	earlier *Earlier
}

type follow struct {
	id   string
	call string // for an agent's transcript, the session's call that started it
	key  string // in Manager.follows: the session's id, and the call's
	poke chan struct{}
	quit chan struct{}
	subs map[*Sub]bool

	mu      sync.Mutex
	path    string
	t       *Transcript
	version int // moves when the conversation might read differently
	status  string
	whole   bool // read from the start, not from the latest compaction
}

// readWhole reads what a transcript read from its latest compaction left out.
// It is read again apart, the pages following it going on with what they have
// until it is in.
func (m *Manager) readWhole(f *follow) {
	f.mu.Lock()
	path, partial := f.path, f.t.Start > 0
	f.whole = true
	f.mu.Unlock()
	if !partial {
		return
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return
	}
	t := f.transcript(m.root)
	t.Feed(data)
	f.mu.Lock()
	f.t = t
	f.version++
	f.mu.Unlock()
	m.read(f) // written since
	m.signal(f.key, false)
}

func (f *follow) transcript(root string) *Transcript {
	t := newTranscript(root)
	t.sidechain = f.call != ""
	return t
}

// Follow starts following a session for a page. Its Changed channel says when
// to ask for an Update; the func stops following.
//
// from is where the page shows the conversation from: a compaction's key, "all",
// or "" for the latest compaction. What came before a compaction is most of a
// long session, and what Claude no longer has in front of it.
func (m *Manager) Follow(id, from string) (*Sub, func()) {
	// Anywhere but the latest compaction needs what came before it read.
	s, stop := m.startFollow(id, "", from != "")
	s.from = from
	return s, stop
}

// FollowAgent follows the transcript of an agent a session started, by the
// call that started it, for AgentUpdate. It is shown whole.
func (m *Manager) FollowAgent(id, call string) (*Sub, func()) {
	return m.startFollow(id, call, true)
}

func (m *Manager) startFollow(id, call string, whole bool) (*Sub, func()) {
	s := &Sub{Changed: make(chan struct{}, 1), version: -1}
	key := strings.TrimSuffix(id+" "+call, " ")
	m.mu.Lock()
	f := m.follows[key]
	existing := f != nil
	if !existing {
		f = &follow{id: id, call: call, key: key, poke: make(chan struct{}, 1), quit: make(chan struct{}), subs: map[*Sub]bool{}, whole: whole}
		f.t = f.transcript(m.root)
		m.follows[key] = f
		go m.run(f)
	} else {
		s.Changed <- struct{}{}
	}
	f.subs[s] = true
	m.mu.Unlock()
	if existing && whole {
		m.readWhole(f)
	}
	return s, func() {
		m.mu.Lock()
		defer m.mu.Unlock()
		delete(f.subs, s)
		if len(f.subs) == 0 && m.follows[key] == f {
			delete(m.follows, key)
			close(f.quit)
		}
	}
}

// signal tells the pages following a session that it changed; wrote means the
// transcript did, so it is read now rather than at the next tick.
func (m *Manager) signal(id string, wrote bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	f := m.follows[id]
	if f == nil {
		return
	}
	if wrote {
		select {
		case f.poke <- struct{}{}:
		default:
		}
		return
	}
	for s := range f.subs {
		select {
		case s.Changed <- struct{}{}:
		default:
		}
	}
}

func (m *Manager) run(f *follow) {
	// Read before the first update, or a page opens on an empty conversation.
	m.read(f)
	m.signal(f.key, false)
	tick := time.NewTicker(300 * time.Millisecond)
	defer tick.Stop()
	for n := 0; ; n++ {
		select {
		case <-f.quit:
			return
		case <-tick.C:
		case <-f.poke:
		}
		read := m.read(f)
		// A terminal's busy and idle, which only its process record has.
		status := ""
		if n%5 == 0 && f.call == "" {
			r := m.running()[f.id]
			status = r.Status + r.Kind
		}
		f.mu.Lock()
		moved := n%5 == 0 && status != f.status
		if moved {
			f.status = status
		}
		f.mu.Unlock()
		if read || moved {
			m.signal(f.key, false)
		}
	}
}

// read takes in whatever the transcript gained, reporting whether it did.
func (m *Manager) read(f *follow) bool {
	f.mu.Lock()
	path := f.path
	f.mu.Unlock()
	if path == "" {
		path = transcriptFiles(m.root)[f.id]
		// An agent's appears a moment after the call that starts it.
		if path != "" && f.call != "" {
			path = subagentFiles(path, f.id)[f.call]
		}
		if path == "" {
			return false
		}
	}
	fi, err := os.Stat(path)
	if err != nil {
		return false
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.path = path
	if fi.Size() < f.t.Offset {
		f.t = f.transcript(m.root) // rewritten from the start
	}
	if fi.Size() == f.t.Offset {
		return false
	}
	file, err := os.Open(path)
	if err != nil {
		return false
	}
	defer file.Close()
	data, err := io.ReadAll(io.NewSectionReader(file, f.t.Offset, fi.Size()-f.t.Offset))
	if err != nil {
		return false
	}
	if f.t.Offset == 0 && !f.whole {
		if start, mode := tail(data); start > 0 {
			f.t.Start, f.t.Offset, f.t.mode = int64(start), int64(start), mode
			data = data[start:]
		}
	}
	if f.t.Feed(data) {
		f.version++
	}
	return true
}

// AgentUpdate is what has changed in an agent's transcript since the page
// following it with FollowAgent last asked. Whether the agent is still at work
// is its call's to say, in the session.
func (m *Manager) AgentUpdate(id, call string, s *Sub) Update {
	m.mu.Lock()
	f := m.follows[id+" "+call]
	m.mu.Unlock()
	var u Update
	if f == nil {
		return u
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	u.Live.Found = f.path != ""
	if s.version != f.version {
		s.version = f.version
		u.Reset, u.Keep, u.Items = s.diff(f.t.Items(""))
	}
	_, u.Live.LastModel = f.t.Context("")
	u.Live.LastEffort = f.t.Effort("")
	return u
}

// ran is when the process a session runs in started, zero when none does.
func ran(p *proc) time.Time {
	if p == nil {
		return time.Time{}
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.cmd == nil {
		return time.Time{}
	}
	return p.ran
}

// stoppedHere marks the background work stopped from the page that the
// transcript has not yet said ended, and no SendMessage has woken since.
func stoppedHere(items []Item, p *proc, t *Transcript) {
	if p == nil {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	for i, it := range items {
		if it.Task != nil || it.Result == nil || it.Result.Detail == nil {
			continue
		}
		task := it.Result.Detail.Background
		if resumed, ok := p.tasksStopped[task]; ok && resumed == t.Resumed(task) {
			items[i].Task = &Task{Status: "stopped"}
		}
	}
}

// ended marks work left running in the background by a process that has since
// gone: it stopped with that process, and nothing will ever say how it went,
// so the page would keep it on "running in the background" for good.
func ended(items []Item, ran time.Time) {
	if ran.IsZero() {
		return
	}
	for i, it := range items {
		if it.Task != nil || it.Result == nil || it.Result.Detail == nil || it.Result.Detail.Background == "" {
			continue
		}
		if at, err := time.Parse(time.RFC3339, it.At); err == nil && at.Before(ran) {
			items[i].Task = &Task{Status: "stopped"}
		}
	}
}

// Update is what has changed in a session since the page following it last
// asked.
func (m *Manager) Update(id string, s *Sub) Update {
	u := m.update(id, s)
	u.Live.Shell = m.shellOf(id)
	return u
}

func (m *Manager) update(id string, s *Sub) Update {
	m.mu.Lock()
	f := m.follows[id]
	p := m.procs[id]
	m.mu.Unlock()
	var u Update
	if f == nil {
		return u
	}
	f.mu.Lock()
	last := f.t.Last()
	f.mu.Unlock()
	leaf := m.leaf(id, last)
	switches := m.saved.Switches(id)
	// Rewound to before where the file was read from.
	f.mu.Lock()
	before := leaf != "" && f.t.Start > 0 && !f.t.Has(leaf)
	f.mu.Unlock()
	if before {
		m.readWhole(f)
	}
	r := m.running()[id]
	opts := m.Options()

	f.mu.Lock()
	u.Live.Found = f.path != ""
	if isAgyTranscript(f.path) {
		u.Live.Agent = "agy"
	}
	if s.version != f.version {
		s.version = f.version
		items := s.shown(f.t.Items(leaf, switches...), f.t.Start > 0)
		ended(items, ran(p))
		stoppedHere(items, p, f.t)
		u.Reset, u.Keep, u.Items = s.diff(items)
	}
	u.Earlier = s.earlier
	used, model := f.t.Context(leaf)
	u.Live.LastModel = model
	if c := windowFor(model, opts); used > 0 && c.Max > 0 {
		c.Used = used
		u.Live.Context = &c
	}
	if p == nil {
		// Not started since dv was: what it will start on, which a picker
		// would otherwise show as the model's own default.
		pick := m.saved.Picked(id)
		u.Live.Model, u.Live.Effort = pick.Model, pick.Effort
	}
	if p != nil {
		p.mu.Lock()
		if p.agyKind {
			u.Live.Agent = "agy"
		}
		u.Live.Model, u.Live.Using, u.Live.Mode, u.Live.Queued = p.model, p.using, p.mode, slices.Clone(p.queued)
		u.Live.Effort, u.Live.EffortUsing = p.effort, p.effortUsing
		if p.cmd != nil && p.context != nil {
			// Its window is exact; the transcript keeps up with what is used
			// within a turn, where the process is only asked after one.
			c := *p.context
			if used > 0 {
				c.Used = used
			}
			u.Live.Context = &c
		}
		u.Live.Status, u.Live.Error, u.Live.Suggestion = p.status, p.err, p.suggestion
		if cost, ok := gateway.SessionCost(p.cost, p.usage); ok {
			u.Live.Cost = cost
		}
		if p.busy && !p.since.IsZero() {
			u.Live.Since = p.since.UTC().Format(time.RFC3339Nano)
		}
		// Blocks reach the file in order, so one written means those before it
		// are too, even from before where a long transcript is read from.
		for i, b := range slices.Backward(p.blocks) {
			if f.t.Written(b.msg) > b.index {
				p.blocks = slices.Delete(p.blocks, 0, i+1)
				break
			}
		}
		for _, b := range p.blocks {
			if f.t.Written(b.msg) <= b.index {
				u.Live.Blocks = append(u.Live.Blocks, *b)
			}
		}
		p.mu.Unlock()
	}
	// Until Claude Code runs it and says, the mode the transcript last recorded,
	// or one switched to since.
	if u.Live.Mode == "" {
		u.Live.Mode = m.ownMode(id, f.t.Mode(leaf, switches))
	}
	f.mu.Unlock()
	u.Live.Running, u.Live.Busy = where(p, r)
	u.Live.Background, u.Live.Waiting = backgroundOf(p)
	u.Live.Shared = m.shared(id, r)
	return u
}

// leaf is where a rewound conversation ends, until the transcript's last
// entry moves on from what it was at the rewind; "" is wherever the file ends.
func (m *Manager) leaf(id, last string) string {
	r, ok := m.saved.Rewound(id)
	switch {
	case !ok || last == "":
		return ""
	case r.Last == "":
		r.Last = last
		m.saved.SetRewound(id, &r)
	case r.Last != last:
		m.saved.SetRewound(id, nil)
		return ""
	}
	return r.At
}

// shown is the conversation from where the page shows it, noting what is above.
// The place is settled on the first time: a compaction made while the page
// looks on does not take away what it is showing. partial is a transcript read
// from its latest compaction, where how much came before is not known.
func (s *Sub) shown(items []Item, partial bool) []Item {
	// Rewound to before it, the compaction it was shown from is gone.
	if s.from == "" || s.from != "all" && !strings.HasPrefix(s.from, "before:") && cutAt(items, s.from) < 0 {
		s.from = lastCompaction(items)
	}
	if key, ok := strings.CutPrefix(s.from, "before:"); ok {
		s.from = lastCompaction(items[:max(cutAt(items, key), 0)])
	}
	i := max(cutAt(items, s.from), 0)
	s.earlier = nil
	switch {
	case partial:
		s.earlier = &Earlier{Next: "before:" + s.from}
	case i > 0:
		s.earlier = &Earlier{Next: lastCompaction(items[:i])}
		for _, it := range items[max(cutAt(items, s.earlier.Next), 0):i] {
			if it.Kind == "prompt" {
				s.earlier.Messages++
			}
		}
	}
	return items[i:]
}

func lastCompaction(items []Item) string {
	for _, it := range slices.Backward(items) {
		if it.Kind == "compact" {
			return it.Key
		}
	}
	return "all"
}

// cutAt is where a conversation shown from a compaction starts - there, or at
// the /compact that made it - or -1 when it holds no such compaction.
func cutAt(items []Item, key string) int {
	i := slices.IndexFunc(items, func(it Item) bool { return it.Key == key })
	if i > 0 && items[i-1].Kind == "command" && strings.HasPrefix(items[i-1].Text, "/compact") {
		i--
	}
	return i
}

// diff is items less what the page already has, or everything when it has
// nothing. keep, when what the page has is no longer the start of the
// conversation - another branch shown, as two processes writing to a session
// make - is how much of its start still is, for the page to keep before
// taking the items: those changed in that part, and all after it.
func (s *Sub) diff(items []Item) (reset bool, keep *int, changed []Item) {
	keys := make([]string, len(items))
	hashes := make(map[string]uint64, len(items))
	for i, it := range items {
		keys[i] = it.Key
		h := fnv.New64a()
		json.NewEncoder(h).Encode(it)
		hashes[it.Key] = h.Sum64()
	}
	oldKeys, old := s.keys, s.hashes
	s.keys, s.hashes = keys, hashes
	if old == nil {
		return true, nil, items
	}
	same := 0
	for same < len(oldKeys) && same < len(keys) && oldKeys[same] == keys[same] {
		same++
	}
	if same < len(oldKeys) {
		if same == 0 {
			return true, nil, items
		}
		keep = &same
	}
	for i, it := range items {
		if i >= same || old[it.Key] != hashes[it.Key] {
			changed = append(changed, it)
		}
	}
	return false, keep, changed
}

// Seen is what a page following a session was last sent of the conversation,
// for it to go on from after its stream drops rather than be sent it all again.
type Seen struct {
	keys   []string
	hashes map[string]uint64
	from   string
}

// Seen is what s has sent as of its last update. Each update makes new keys
// and hashes, so one taken stays as it was.
func (s *Sub) Seen() Seen { return Seen{s.keys, s.hashes, s.from} }

// Len is how many items it holds.
func (s Seen) Len() int { return len(s.keys) }

// Resume has a new s go on from what a page was sent before: its first update
// carries only what changed since, from the same place in the conversation.
func (s *Sub) Resume(seen Seen) {
	s.keys, s.hashes = seen.keys, seen.hashes
	if seen.from != "" {
		s.from = seen.from
	}
}

func newUUID() string {
	var b [16]byte
	rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}
