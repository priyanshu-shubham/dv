package store

import (
	"maps"
	"path/filepath"
	"slices"
	"sync"
	"time"
)

const agentName = "agent.json"

// Sessions are the Claude Code sessions opened in dv's Agent view. A session
// running in a terminal has its prompts put to the page only while it is open
// here, so the set outlives the tab and is the same in every one. It also holds
// the rewinds not yet made real: a transcript only branches when the next
// message is written, and until then dv is all that knows where it goes.
type Sessions struct {
	mu   sync.Mutex
	file jsonFile
	doc  sessionsDoc
}

type sessionsDoc struct {
	Format    int                 `json:"format"`
	Open      []string            `json:"open"`                // most recently opened first
	Temporary []string            `json:"temporary,omitempty"` // left out of the list once closed
	Kept      []string            `json:"kept,omitempty"`      // never stopped for being idle, and started with dv
	Settled   []string            `json:"settled,omitempty"`   // put away by the user until next opened
	Asks      []string            `json:"asks,omitempty"`      // the review's Ask panel's, never listed
	Rewinds   map[string]Rewind   `json:"rewinds,omitempty"`
	Switches  map[string][]Switch `json:"switches,omitempty"`
	// AskEdits are sessions whose auto mode puts each edit to the user, which
	// the transcript records as plain auto.
	AskEdits []string `json:"askEdits,omitempty"`
	// ToldEdits are sessions whose agent was last told so, which holds until
	// it is told otherwise.
	ToldEdits []string `json:"toldEdits,omitempty"`
	// Agents names the agent of a session that is not Claude Code's: "codex".
	Agents map[string]string `json:"agents,omitempty"`
	// Via names the chat app a session's last message came through, when it
	// was not dv's page: "Telegram".
	Via map[string]string `json:"via,omitempty"`
	// Picks are the model and effort picked for a Claude Code session, which
	// its transcript does not keep for a resume to start on.
	Picks map[string]Pick `json:"picks,omitempty"`
	// Shared are sessions dv talks to though another process has them open,
	// by that process's pid: one that opens it later has it to itself again.
	Shared map[string]int `json:"shared,omitempty"`
	// Titles are the ones dv made for sessions their agent never named, kept
	// here rather than in the transcript, which is the agent's.
	Titles map[string]Title `json:"titles,omitempty"`
	Todos  map[string][]Todo `json:"todos,omitempty"`
}

// Todo is something left for later in a session, sent back to it as a
// message when the user picks it.
type Todo struct {
	ID    int       `json:"id"`
	Text  string    `json:"text"`
	Agent bool      `json:"agent,omitempty"` // added by the session's agent, not the user
	Added time.Time `json:"added"`
}

// Title is a name dv made for a session from its conversation.
type Title struct {
	Text string `json:"text"`
	// Prompts is how many the conversation had had then, for knowing when it
	// has moved on enough to be named again - which is done once, Redone.
	Prompts int  `json:"prompts"`
	Redone  bool `json:"redone,omitempty"`
}

// Pick is a session's model and effort, "" for the user's settings'.
type Pick struct {
	Model  string `json:"model,omitempty"`
	Effort string `json:"effort,omitempty"`
}

// Switch is a change of permission mode made in dv, or of model. Claude Code
// records a mode only with the next message, and of a model only which one
// answered, so dv keeps where in the conversation it was.
type Switch struct {
	After string       `json:"after"`        // the transcript's last entry then
	To    string       `json:"to,omitempty"` // the mode
	Model *ModelSwitch `json:"model,omitempty"`
}

// ModelSwitch is a change of model: picked in dv, or made by Claude Code on its
// own, as when a model's safeguards decline a message and another answers it.
type ModelSwitch struct {
	From string `json:"from,omitempty"`
	To   string `json:"to,omitempty"`
	// Why is Claude Code's notice of it, as its terminal shows it; "" for one
	// picked in dv.
	Why string `json:"why,omitempty"`
}

// maxSwitches is how many a session keeps, the latest.
const maxSwitches = 100

// Rewind is a session taken back to an earlier message.
type Rewind struct {
	At   string `json:"at"`             // the message the conversation now ends at
	Last string `json:"last,omitempty"` // the transcript's last entry when it was rewound
	// Sent is set once a message has gone after the rewind, so a later start
	// continues from what that message made rather than rewinding again.
	Sent bool `json:"sent,omitempty"`
}

// OpenSessions loads the set for a repository. Like Open, it creates nothing.
func OpenSessions(repoRoot string) (*Sessions, error) {
	s := &Sessions{file: jsonFile{path: filepath.Join(repoRoot, dirName, agentName)}, doc: sessionsDoc{Format: format}}
	if err := s.sync(); err != nil {
		return nil, err
	}
	return s, nil
}

// sync picks up a change made outside this process. Callers hold s.mu.
func (s *Sessions) sync() error {
	doc := sessionsDoc{Format: format}
	changed, err := s.file.load(&doc)
	if err == nil && changed {
		s.doc = doc
	}
	return err
}

// IDs lists the open sessions, most recently opened first.
func (s *Sessions) IDs() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sync()
	return slices.Clone(s.doc.Open)
}

// Has reports whether a session is open.
func (s *Sessions) Has(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sync()
	return slices.Contains(s.doc.Open, id)
}

// TemporaryIDs lists the sessions marked temporary.
func (s *Sessions) TemporaryIDs() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sync()
	return slices.Clone(s.doc.Temporary)
}

// SetTemporary marks a session temporary or not.
func (s *Sessions) SetTemporary(id string, on bool) error {
	return s.mark(&s.doc.Temporary, id, on)
}

// KeptIDs lists the sessions kept running.
func (s *Sessions) KeptIDs() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sync()
	return slices.Clone(s.doc.Kept)
}

// SetKept marks a session kept running or not.
func (s *Sessions) SetKept(id string, on bool) error {
	return s.mark(&s.doc.Kept, id, on)
}

// SettledIDs lists the sessions the user settled.
func (s *Sessions) SettledIDs() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sync()
	return slices.Clone(s.doc.Settled)
}

// SetSettled marks a session settled or not.
func (s *Sessions) SetSettled(id string, on bool) error {
	return s.mark(&s.doc.Settled, id, on)
}

// AskIDs lists the sessions the Ask panel started.
func (s *Sessions) AskIDs() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sync()
	return slices.Clone(s.doc.Asks)
}

// SetAsk marks a session as the Ask panel's, or makes it an ordinary one.
func (s *Sessions) SetAsk(id string, on bool) error {
	return s.mark(&s.doc.Asks, id, on)
}

// AsksEdits says whether a session's auto mode asks before each edit.
func (s *Sessions) AsksEdits(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sync()
	return slices.Contains(s.doc.AskEdits, id)
}

// SetAsksEdits marks a session's auto mode as asking before edits, or not.
func (s *Sessions) SetAsksEdits(id string, on bool) error {
	return s.mark(&s.doc.AskEdits, id, on)
}

// ToldEdits says whether a session's agent was last told edits are put to the user.
func (s *Sessions) ToldEdits(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sync()
	return slices.Contains(s.doc.ToldEdits, id)
}

// SetToldEdits records what a session's agent was last told of edits.
func (s *Sessions) SetToldEdits(id string, on bool) error {
	return s.mark(&s.doc.ToldEdits, id, on)
}

// mark puts id in the list or takes it out. The list is the doc's, read
// again once the file is synced.
func (s *Sessions) mark(list *[]string, id string, on bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.sync(); err != nil {
		return err
	}
	i := slices.Index(*list, id)
	switch {
	case on && i < 0:
		*list = append(*list, id)
	case !on && i >= 0:
		*list = slices.Delete(*list, i, i+1)
	default:
		return nil
	}
	return s.file.save(s.doc)
}

// Rewound returns a session's rewind, if it has one.
func (s *Sessions) Rewound(id string) (Rewind, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sync()
	r, ok := s.doc.Rewinds[id]
	return r, ok
}

// SetRewound records a session's rewind, or with nil forgets it.
func (s *Sessions) SetRewound(id string, r *Rewind) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.sync(); err != nil {
		return err
	}
	if r == nil {
		if _, ok := s.doc.Rewinds[id]; !ok {
			return nil
		}
		delete(s.doc.Rewinds, id)
	} else {
		if s.doc.Rewinds == nil {
			s.doc.Rewinds = map[string]Rewind{}
		}
		s.doc.Rewinds[id] = *r
	}
	return s.file.save(s.doc)
}

// Switches lists a session's changes of mode, oldest first.
func (s *Sessions) Switches(id string) []Switch {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sync()
	return slices.Clone(s.doc.Switches[id])
}

// AddSwitch records a change of mode or model. A model's that repeats the
// last one's, as Claude Code can say twice, takes its place.
func (s *Sessions) AddSwitch(id string, sw Switch) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.sync(); err != nil {
		return err
	}
	list := s.doc.Switches[id]
	if n := len(list); n > 0 && sw.Model != nil && list[n-1].Model != nil && list[n-1].After == sw.After &&
		list[n-1].Model.From == sw.Model.From && list[n-1].Model.To == sw.Model.To {
		list = list[:n-1]
	}
	list = append(slices.Clone(list), sw)
	if len(list) > maxSwitches {
		list = list[len(list)-maxSwitches:]
	}
	if s.doc.Switches == nil {
		s.doc.Switches = map[string][]Switch{}
	}
	s.doc.Switches[id] = list
	return s.file.save(s.doc)
}

// Agent is the agent a session was recorded as, "" for Claude Code.
func (s *Sessions) Agent(id string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sync()
	return s.doc.Agents[id]
}

// SetAgent records a session's agent.
func (s *Sessions) SetAgent(id, agent string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.sync(); err != nil {
		return err
	}
	if s.doc.Agents[id] == agent {
		return nil
	}
	if s.doc.Agents == nil {
		s.doc.Agents = map[string]string{}
	}
	s.doc.Agents[id] = agent
	return s.file.save(s.doc)
}

// Via is the chat app a session's last message came through, "" for dv's page.
func (s *Sessions) Via(id string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sync()
	return s.doc.Via[id]
}

func (s *Sessions) SetVia(id, via string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.sync(); err != nil {
		return err
	}
	if s.doc.Via[id] == via {
		return nil
	}
	if via == "" {
		delete(s.doc.Via, id)
	} else {
		if s.doc.Via == nil {
			s.doc.Via = map[string]string{}
		}
		s.doc.Via[id] = via
	}
	return s.file.save(s.doc)
}

// SharedWith is the pid of the process dv shares a session with, 0 for none.
func (s *Sessions) SharedWith(id string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sync()
	return s.doc.Shared[id]
}

// SetShared shares a session with process pid, or stops sharing it at 0.
func (s *Sessions) SetShared(id string, pid int) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.sync(); err != nil {
		return err
	}
	if s.doc.Shared[id] == pid {
		return nil
	}
	if pid == 0 {
		delete(s.doc.Shared, id)
	} else {
		if s.doc.Shared == nil {
			s.doc.Shared = map[string]int{}
		}
		s.doc.Shared[id] = pid
	}
	return s.file.save(s.doc)
}

// Picked is the model and effort a session was last given.
func (s *Sessions) Picked(id string) Pick {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sync()
	return s.doc.Picks[id]
}

func (s *Sessions) SetPicked(id string, p Pick) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.sync(); err != nil {
		return err
	}
	if s.doc.Picks[id] == p {
		return nil
	}
	if p == (Pick{}) {
		delete(s.doc.Picks, id)
	} else {
		if s.doc.Picks == nil {
			s.doc.Picks = map[string]Pick{}
		}
		s.doc.Picks[id] = p
	}
	return s.file.save(s.doc)
}

// Titles are the titles dv made, by session.
func (s *Sessions) Titles() map[string]Title {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sync()
	return maps.Clone(s.doc.Titles)
}

func (s *Sessions) SetTitle(id string, t Title) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.sync(); err != nil {
		return err
	}
	if s.doc.Titles == nil {
		s.doc.Titles = map[string]Title{}
	}
	s.doc.Titles[id] = t
	return s.file.save(s.doc)
}

// Todos are every session's, by session.
func (s *Sessions) Todos() map[string][]Todo {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sync()
	return maps.Clone(s.doc.Todos)
}

func (s *Sessions) AddTodo(id, text string, agent bool) (Todo, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.sync(); err != nil {
		return Todo{}, err
	}
	list := s.doc.Todos[id]
	t := Todo{ID: 1, Text: text, Agent: agent, Added: time.Now().UTC()}
	for _, x := range list {
		t.ID = max(t.ID, x.ID+1)
	}
	if s.doc.Todos == nil {
		s.doc.Todos = map[string][]Todo{}
	}
	s.doc.Todos[id] = append(slices.Clone(list), t)
	return t, s.file.save(s.doc)
}

func (s *Sessions) ClearTodos(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.sync(); err != nil {
		return err
	}
	if _, ok := s.doc.Todos[id]; !ok {
		return nil
	}
	delete(s.doc.Todos, id)
	return s.file.save(s.doc)
}

// TakeTodo removes one of a session's, returning it.
func (s *Sessions) TakeTodo(id string, todo int) (Todo, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.sync(); err != nil {
		return Todo{}, false, err
	}
	list := s.doc.Todos[id]
	i := slices.IndexFunc(list, func(t Todo) bool { return t.ID == todo })
	if i < 0 {
		return Todo{}, false, nil
	}
	t := list[i]
	if list = slices.Delete(slices.Clone(list), i, i+1); len(list) == 0 {
		delete(s.doc.Todos, id)
	} else {
		s.doc.Todos[id] = list
	}
	return t, true, s.file.save(s.doc)
}

// Set opens or closes a session, reporting whether that changed anything.
func (s *Sessions) Set(id string, open bool) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.sync(); err != nil {
		return false, err
	}
	i := slices.Index(s.doc.Open, id)
	switch {
	case open && i < 0:
		s.doc.Open = slices.Insert(s.doc.Open, 0, id)
		// Opened again, it is being worked on: no longer put away.
		s.doc.Settled = slices.DeleteFunc(s.doc.Settled, func(x string) bool { return x == id })
	case !open && i >= 0:
		s.doc.Open = slices.Delete(s.doc.Open, i, i+1)
	default:
		return false, nil
	}
	return true, s.file.save(s.doc)
}
