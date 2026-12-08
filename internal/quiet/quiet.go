// Package quiet runs a measurement on an otherwise idle machine. Its lock is
// machine-wide, a file every dv on the computer reads: while one is held,
// each dv holds its agents at their next tool call and reports the calls
// still running, and the measurement waits for those to end and for the CPU
// to settle before it starts.
package quiet

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/shirou/gopsutil/v4/cpu"
	"github.com/shirou/gopsutil/v4/process"

	"dv/internal/store"
)

// Lock is a quiet run under way. Ancestors are the processes it runs under,
// its own agent's among them, which isn't held.
type Lock struct {
	PID       int       `json:"pid"`
	Ancestors []int     `json:"ancestors"`
	Who       string    `json:"who"`
	Since     time.Time `json:"since"`
}

// status is one dv process's report while a lock is held: the tool calls
// its agents still have running, and how many it holds.
type status struct {
	Since time.Time `json:"since"`
	Busy  int       `json:"busy"`
	Held  int       `json:"held"`
}

func dir() (string, error) {
	d, err := store.DataDir()
	if err != nil {
		return "", err
	}
	d = filepath.Join(d, "quiet")
	return d, os.MkdirAll(filepath.Join(d, "procs"), 0o755)
}

func alive(pid int) bool {
	ok, err := process.PidExists(int32(pid))
	return err == nil && ok
}

// Current is the quiet run under way, if any.
func Current() (Lock, bool) {
	d, err := dir()
	if err != nil {
		return Lock{}, false
	}
	var l Lock
	b, err := os.ReadFile(filepath.Join(d, "lock.json"))
	if err != nil || json.Unmarshal(b, &l) != nil || !alive(l.PID) {
		return Lock{}, false
	}
	return l, true
}

// Take makes l the quiet run, waiting while another is, until ctx ends.
// waiting is told of the one ahead, once each.
func Take(ctx context.Context, l Lock, waiting func(Lock)) (release func(), err error) {
	d, err := dir()
	if err != nil {
		return nil, err
	}
	path := filepath.Join(d, "lock.json")
	body, _ := json.Marshal(l)
	told := time.Time{}
	for {
		f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
		if err == nil {
			_, err = f.Write(body)
			if cerr := f.Close(); err == nil {
				err = cerr
			}
			if err != nil {
				os.Remove(path)
				return nil, err
			}
			return func() {
				if cur, ok := Current(); ok && cur.PID == l.PID && cur.Since.Equal(l.Since) {
					os.Remove(path)
				}
			}, nil
		}
		if !errors.Is(err, os.ErrExist) {
			return nil, err
		}
		ahead, ok := Current()
		if !ok {
			// One that died without taking its lock down; another taking it
			// over at the same moment loses the race to create it.
			os.Remove(path)
			continue
		}
		if !ahead.Since.Equal(told) {
			told = ahead.Since
			waiting(ahead)
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(time.Second):
		}
	}
}

// Settled is how many tool calls every dv's agents still have running since
// l was taken, a dv yet to see l counting as one, and how many agents are
// held at their next.
func Settled(l Lock) (busy, holding int) {
	d, err := dir()
	if err != nil {
		return 0, 0
	}
	files, _ := filepath.Glob(filepath.Join(d, "procs", "*.json"))
	for _, f := range files {
		pid, err := strconv.Atoi(strings.TrimSuffix(filepath.Base(f), ".json"))
		if err != nil || !alive(pid) {
			os.Remove(f)
			continue
		}
		var s status
		b, err := os.ReadFile(f)
		if err != nil || json.Unmarshal(b, &s) != nil || !s.Since.Equal(l.Since) {
			busy++
			continue
		}
		busy += s.Busy
		holding += s.Held
	}
	return busy, holding
}

// CPU is how busy the processors are over a couple of seconds, in percent.
func CPU() float64 {
	p, err := cpu.Percent(2*time.Second, false)
	if err != nil || len(p) == 0 {
		return 0
	}
	return p[0]
}

// Busiest names the processes using the most CPU over a second, besides
// this one, for saying what kept the machine from settling.
func Busiest(n int) []string {
	procs, err := process.Processes()
	if err != nil {
		return nil
	}
	type use struct {
		name string
		at   float64
	}
	before := map[int32]float64{}
	for _, p := range procs {
		if t, err := p.Times(); err == nil {
			before[p.Pid] = t.User + t.System
		}
	}
	time.Sleep(time.Second)
	var uses []use
	for _, p := range procs {
		t, err := p.Times()
		was, ok := before[p.Pid]
		if err != nil || !ok || int(p.Pid) == os.Getpid() {
			continue
		}
		name, _ := p.Name()
		uses = append(uses, use{fmt.Sprintf("%s (pid %d)", name, p.Pid), t.User + t.System - was})
	}
	sort.Slice(uses, func(i, j int) bool { return uses[i].at > uses[j].at })
	var out []string
	for _, u := range uses[:min(n, len(uses))] {
		if u.at >= 0.05 {
			out = append(out, fmt.Sprintf("%s at %.0f%%", u.name, u.at*100))
		}
	}
	return out
}

// What follows is a dv's side: its agents' tool calls, by the agent's
// process.

var (
	mu       sync.Mutex
	running  = map[int]map[string]bool{} // tool calls under way, by agent pid
	held     = map[int]int{}
	watching sync.Once
)

// exempt is whether agent is the quiet run's own, which goes on.
func exempt(l Lock, agent int) bool { return slices.Contains(l.Ancestors, agent) }

// Hold waits, while another agent's quiet run is under way, before agent
// starts a tool call; it returns at once otherwise, or when ctx ends.
func Hold(ctx context.Context, agent int) {
	watching.Do(func() { go watch() })
	for {
		l, ok := Current()
		if !ok || exempt(l, agent) {
			return
		}
		mu.Lock()
		held[agent]++
		mu.Unlock()
		select {
		case <-ctx.Done():
		case <-time.After(500 * time.Millisecond):
		}
		mu.Lock()
		if held[agent]--; held[agent] == 0 {
			delete(held, agent)
		}
		mu.Unlock()
		if ctx.Err() != nil {
			return
		}
	}
}

// Begin notes agent's tool call id starting, and End it ending.
func Begin(agent int, id string) {
	watching.Do(func() { go watch() })
	mu.Lock()
	defer mu.Unlock()
	if running[agent] == nil {
		running[agent] = map[string]bool{}
	}
	running[agent][id] = true
}

func End(agent int, id string) {
	mu.Lock()
	defer mu.Unlock()
	delete(running[agent], id)
}

// EndAll forgets agent's calls, as its turn ends or it stops: a call ended
// by an interrupt is told of by no hook.
func EndAll(agent int) {
	mu.Lock()
	defer mu.Unlock()
	delete(running, agent)
}

// watch keeps this dv's status up to date while a quiet run is under way.
func watch() {
	d, err := dir()
	if err != nil {
		return
	}
	path := filepath.Join(d, "procs", strconv.Itoa(os.Getpid())+".json")
	for range time.Tick(500 * time.Millisecond) {
		l, ok := Current()
		if !ok {
			os.Remove(path)
			continue
		}
		s := status{Since: l.Since}
		mu.Lock()
		for agent, calls := range running {
			if !exempt(l, agent) {
				s.Busy += len(calls)
			}
		}
		s.Held = len(held)
		mu.Unlock()
		b, _ := json.Marshal(s)
		tmp := path + ".tmp"
		if os.WriteFile(tmp, b, 0o644) == nil {
			os.Rename(tmp, path)
		}
	}
}
