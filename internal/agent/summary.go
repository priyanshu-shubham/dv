package agent

import (
	"bufio"
	"bytes"
	"cmp"
	"encoding/json"
	"io"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"
)

// Session is one row of the Agent view's list.
type Session struct {
	ID      string    `json:"id"`
	Title   string    `json:"title"`
	Agent   string    `json:"agent,omitempty"` // "agy"; "" is Claude Code
	Prompt  string    `json:"prompt"`          // the first thing asked, which names a session with no title
	Cwd     string    `json:"cwd"`
	Branch  string    `json:"branch,omitempty"`
	Updated time.Time `json:"updated"`
	// Where it runs now: "dv", "terminal", or "" when nothing has it open.
	Running string `json:"running,omitempty"`
	Busy    bool   `json:"busy,omitempty"`
	Waiting bool   `json:"waiting,omitempty"` // on background work only, busy or not
	Status  string `json:"status,omitempty"`  // "compacting", when dv runs it and it is
	Open    bool   `json:"open"`
	// Shared is talked to from dv though another process has it open.
	Shared bool `json:"shared,omitempty"`
	// Temporary leaves the list once nothing has it open.
	Temporary bool `json:"temporary,omitempty"`
	// Kept is never stopped for being idle, and starts with dv.
	Kept bool `json:"kept,omitempty"`
	// Settled was put away by the user, and stays so until opened again.
	Settled bool `json:"settled,omitempty"`
	// Unasked sends what looks like a secret without holding it for the user.
	Unasked bool `json:"unasked,omitempty"`
	// The last thing said in it, by "you" or "claude".
	Last   string `json:"last,omitempty"`
	LastBy string `json:"lastBy,omitempty"`
	// How full its context is, as of the last reply the end of the file has.
	Context *Context `json:"context,omitempty"`

	// When the reader last wrote to it, if the end of the transcript has it.
	Sent time.Time `json:"sent,omitzero"`

	used  int
	model string
	// The titles the end of the transcript has, someone's and the AI's, and
	// the last thing asked.
	custom, ai, asked string
	// How many prompts it has had, 0 until that is known, and whether the
	// agent has answered one.
	prompts int
	replied bool
	started time.Time // when the first thing was asked
}

// lastWords is how much of the last thing said a row keeps.
const lastWords = 240

// shownFile is a file shown in a reply, which a row reads as its title.
var shownFile = regexp.MustCompile(`!\[([^\]\n]*)\]\([^)\s]*(?:\s+"[^"\n]*")?\)`)

// A transcript can run to tens of megabytes, and listing reads every one, so
// only its two ends are read: the start has where it ran and the first prompt,
// the end the latest title and prompt. Titles further back are earlier's.
const summaryEnds = 128 << 10

// headLine bounds a line the start is read whole for: pictures pasted into the
// first prompt are in its line, at megabytes apiece.
const headLine = 64 << 20

// wholeLine reads a line and how long it was, or nil for one past limit.
func wholeLine(rd *bufio.Reader, limit int) ([]byte, int, error) {
	var line []byte
	n := 0
	for {
		part, err := rd.ReadSlice('\n')
		n += len(part)
		if n <= limit {
			line = append(line, part...)
		}
		if err != bufio.ErrBufferFull {
			if n > limit {
				line = nil
			}
			return line, n, err
		}
	}
}

// summarize reads a transcript's list row, or reports that it is not a
// conversation - one with nothing said in it yet, say.
func summarize(path string) (Session, bool) {
	f, err := os.Open(path)
	if err != nil {
		return Session{}, false
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return Session{}, false
	}
	s := Session{Updated: fi.ModTime()}

	first := ""
	rd := bufio.NewReaderSize(f, 64<<10)
	for read := 0; read < summaryEnds && (s.Cwd == "" || first == ""); {
		line, n, err := wholeLine(rd, headLine)
		read += n
		eachLine(line, func(r *rawEntry) bool {
			if s.Cwd == "" && r.Cwd != "" {
				s.Cwd, s.Branch = r.Cwd, r.GitBranch
			}
			if first == "" {
				if first = promptOf(r); first != "" {
					s.started, _ = time.Parse(time.RFC3339, r.Timestamp)
				}
			}
			return false
		})
		if err != nil {
			break
		}
	}

	tail := make([]byte, min(fi.Size(), summaryEnds))
	if _, err := f.ReadAt(tail, fi.Size()-int64(len(tail))); err != nil {
		return Session{}, false
	}
	if fi.Size() > summaryEnds {
		tail = tail[bytes.IndexByte(tail, '\n')+1:]
	}
	said := func(text, by string) {
		// What went with a message from dv is not what was said.
		text, _, _ = strings.Cut(text, "<dv-context>")
		text = shownFile.ReplaceAllString(text, "$1")
		if text = strings.Join(strings.Fields(text), " "); text != "" {
			s.Last, s.LastBy = cut(text, lastWords), by
		}
	}
	eachLine(tail, func(r *rawEntry) bool {
		if r.CustomTitle != "" {
			s.custom = r.CustomTitle
		}
		if r.AITitle != "" {
			s.ai = r.AITitle
		}
		if r.LastPrompt != "" {
			s.asked = r.LastPrompt
		}
		if r.GitBranch != "" {
			s.Branch = r.GitBranch
		}
		switch {
		case r.Sidechain:
		case r.Type == "assistant" && !r.APIError:
			s.replied = true
			if u := r.Message.Usage; u.Input+u.CacheCreate+u.CacheRead+u.Output > 0 {
				s.used, s.model = u.Input+u.CacheCreate+u.CacheRead+u.Output, r.Message.Model
			}
			var blocks []block
			json.Unmarshal(r.Message.Content, &blocks)
			for _, b := range blocks {
				if b.Type == "text" {
					said(b.Text, "claude")
				}
			}
		case r.Type == "system" && r.Subtype == "compact_boundary":
			s.used = r.Compaction.After
		default:
			if text := promptOf(r); text != "" {
				said(text, "you")
				if at, err := time.Parse(time.RFC3339, r.Timestamp); err == nil {
					s.Sent = at
				}
			}
		}
		return true
	})
	// A title someone gave the session holds; the AI's is redone as it goes on.
	s.Title = cmp.Or(s.custom, s.ai)
	if s.Cwd == "" || first == "" && s.asked == "" && s.Title == "" {
		return Session{}, false
	}
	// Claude Code keeps the prompt with what dv sent along with it, which names nothing.
	s.Prompt, s.asked = withoutContext(cmp.Or(first, s.asked)), withoutContext(s.asked)
	return s, true
}

func withoutContext(prompt string) string {
	prompt, _, _ = strings.Cut(prompt, "<dv-context>")
	return strings.TrimSpace(prompt)
}

// earlier is what a transcript has said of its titles before the end that
// summarize reads, which a long turn's output can push them out of. It is read
// through once and then on as the file grows.
type earlier struct {
	to         int64 // read to here, the start of a line
	custom, ai string
	// prompts is how many it has had, near enough: Claude Code writes the last
	// prompt again with each title it keeps, but only a new prompt changes it.
	prompts    int
	lastPrompt string
}

// Only lines with these in them are decoded, which most of a file has not.
var titleMarks = [][]byte{[]byte(`-title"`), []byte(`"last-prompt"`)}

// readOn reads a transcript on to its last whole line.
func (e *earlier) readOn(path string) {
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()
	if fi, err := f.Stat(); err != nil || fi.Size() < e.to {
		*e = earlier{} // written anew
	}
	if _, err := f.Seek(e.to, io.SeekStart); err != nil {
		return
	}
	rd := bufio.NewReaderSize(f, 64<<10)
	at, long := e.to, false
	for {
		line, err := rd.ReadSlice('\n')
		at += int64(len(line))
		if err == bufio.ErrBufferFull {
			long = true
			continue
		}
		if err != nil {
			return // a line still being written is read next time
		}
		var r rawEntry
		if !long && slices.ContainsFunc(titleMarks, func(b []byte) bool { return bytes.Contains(line, b) }) && json.Unmarshal(line, &r) == nil {
			switch {
			case r.Type == "custom-title" && r.CustomTitle != "":
				e.custom = r.CustomTitle
			case r.Type == "ai-title" && r.AITitle != "":
				e.ai = r.AITitle
			case r.Type == "last-prompt" && r.LastPrompt != "" && r.LastPrompt != e.lastPrompt:
				e.prompts, e.lastPrompt = e.prompts+1, r.LastPrompt
			}
		}
		e.to, long = at, false
	}
}

// lastReply is what Claude said last in a transcript, whole and as written:
// its text since its last tool call, "" if the reader has spoken since.
func lastReply(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return ""
	}
	tail := make([]byte, min(fi.Size(), summaryEnds))
	if _, err := f.ReadAt(tail, fi.Size()-int64(len(tail))); err != nil {
		return ""
	}
	var said []string
	eachLine(tail, func(r *rawEntry) bool {
		switch {
		case r.Sidechain:
		case r.Type == "assistant" && !r.APIError:
			var blocks []block
			json.Unmarshal(r.Message.Content, &blocks)
			for _, b := range blocks {
				switch b.Type {
				case "text":
					said = append(said, strings.TrimSpace(b.Text))
				case "tool_use":
					said = nil
				}
			}
		case promptOf(r) != "":
			said = nil
		}
		return true
	})
	return strings.Join(said, "\n\n")
}

// eachLine decodes the lines that can matter to a summary, until fn says stop.
func eachLine(b []byte, fn func(*rawEntry) bool) {
	for len(b) > 0 {
		line := b
		if i := bytes.IndexByte(b, '\n'); i >= 0 {
			line, b = b[:i], b[i+1:]
		} else {
			b = nil
		}
		var r rawEntry
		if json.Unmarshal(line, &r) != nil {
			continue
		}
		if !fn(&r) {
			return
		}
	}
}

// promptOf is what a line says someone asked, or "".
func promptOf(r *rawEntry) string {
	var text string
	var blocks []block
	switch {
	case r.Type == "user" && !r.Meta && !r.Compact && r.Origin.Kind != "task-notification":
		text, _, blocks = contentOf(r.Message.Content)
	case r.Type == "attachment" && r.Attachment.Type == "queued_command":
		text, _, _ = contentOf(r.Attachment.Prompt)
	}
	if slices.ContainsFunc(blocks, func(b block) bool { return b.Type == "tool_result" }) {
		return ""
	}
	if strings.HasPrefix(text, "<bash-input>") {
		return "!" + strings.TrimSpace(firstGroup(bashInput, text))
	}
	if strings.HasPrefix(text, "<") || strings.HasPrefix(text, "[Request interrupted") {
		return ""
	}
	return strings.TrimSpace(text)
}
