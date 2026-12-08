package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Antigravity's usage limits come from `agy usage --json`, the read-only
// command agy has had since 1.5.22. Google supports only agy itself and its
// ACP server for other apps: asking its internal quota API with agy's token,
// as dv once did, can get the account flagged.

// agyUsageEvery is how often agy is started to read the limits. A start
// costs about half a second and 180 MB while it runs, measured on 1.5.21.
const agyUsageEvery = 2 * time.Minute

type agyToken struct {
	Email string `json:"id_token_email"`
}

// agyTokenPath is where agy keeps its Google sign-in, when it keeps it in a
// file rather than the system keyring.
func agyTokenPath() string {
	home := os.Getenv("GEMINI_HOME")
	if home == "" {
		h, err := os.UserHomeDir()
		if err != nil {
			return ""
		}
		home = filepath.Join(h, ".gemini")
	}
	return filepath.Join(home, "antigravity-cli", "antigravity-oauth-token")
}

// AgyAccount is who agy is signed in as, "" when unknown.
func AgyAccount() string {
	var t agyToken
	if b, err := os.ReadFile(agyTokenPath()); err == nil {
		json.Unmarshal(b, &t)
	}
	return t.Email
}

var agyLimits struct {
	sync.Mutex
	usage  *Usage
	next   time.Time
	asking bool
}

// AgyUsage is how much of the Antigravity plan's limits is used, nil while
// unknown. Once agyUsageEvery old it is asked again, apart.
func AgyUsage() *Usage {
	u := &agyLimits
	u.Lock()
	defer u.Unlock()
	if agyOff() || u.asking || time.Now().Before(u.next) {
		return u.usage
	}
	if !AgyAvailable() {
		u.usage, u.next = nil, time.Now().Add(optionsFor)
		return nil
	}
	u.asking = true
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		usage, err := readAgyLimits(ctx)
		u.Lock()
		defer u.Unlock()
		u.asking = false
		u.next = time.Now().Add(agyUsageEvery)
		switch {
		case err == nil:
			u.usage = usage
		case errors.Is(err, errAgyNoUsage), errors.Is(err, errAgySignedOut):
			u.usage = nil
		}
	}()
	return u.usage
}

var (
	errAgyNoUsage   = errors.New("agy is older than 1.5.22, which first tells its usage")
	errAgySignedOut = errors.New("agy isn't signed in")
)

func readAgyLimits(ctx context.Context) (*Usage, error) {
	cmd := exec.CommandContext(ctx, agyPath(), "usage", "--json")
	cmd.Env = append(agyEnv(), "AGY_CLI_DISABLE_AUTO_UPDATE=true")
	cmd.Dir = os.TempDir()
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	ownGroup(cmd)
	cmd.Cancel = func() error { killGroup(cmd); return nil }
	if err := cmd.Run(); err != nil {
		msg := stderr.String()
		switch {
		case strings.Contains(msg, `unexpected argument "usage"`):
			return nil, errAgyNoUsage
		case strings.Contains(strings.ToLower(msg), "please sign in"):
			return nil, errAgySignedOut
		}
		return nil, fmt.Errorf("agy usage: %w", err)
	}
	var out struct {
		Status  string `json:"status"`
		Command struct {
			Data struct {
				Groups []struct {
					Name    string      `json:"name"`
					Buckets []agyBucket `json:"buckets"`
				} `json:"groups"`
			} `json:"data"`
		} `json:"command"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &out); err != nil {
		return nil, fmt.Errorf("agy usage: %w", err)
	}
	if out.Status != "SUCCESS" {
		return nil, fmt.Errorf("agy usage: %s", out.Status)
	}
	var all []agyBucket
	for _, g := range out.Command.Data.Groups {
		for _, b := range g.Buckets {
			b.group = strings.TrimSpace(g.Name)
			all = append(all, b)
		}
	}
	u := agyUsageFrom(all)
	if u == nil {
		return nil, errors.New("Antigravity gave no quota")
	}
	return u, nil
}

func cmpStr(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

type agyBucket struct {
	ID        string   `json:"id"`
	Window    string   `json:"window"`
	Remaining *float64 `json:"remaining_fraction"`
	ResetTime string   `json:"reset_time"`
	group     string
}

var agyWindows = map[string]int64{"5h": 5 * 60, "weekly": 7 * 24 * 60}

// agyUsageFrom lays the buckets out as a plan's limits: Gemini's five-hour
// and weekly ones as the plan's own, the rest - the Claude and GPT models'
// shared allowance, Gemini's metered-apart models - each under its name.
func agyUsageFrom(buckets []agyBucket) *Usage {
	u := &Usage{}
	for _, b := range buckets {
		if b.Remaining == nil || math.IsNaN(*b.Remaining) {
			continue
		}
		window := agyWindows[b.Window]
		l := &Limit{Percent: (1 - math.Max(0, math.Min(1, *b.Remaining))) * 100, Window: window}
		// An untouched bucket's window hasn't started, and resets at the Unix epoch.
		if reset, err := time.Parse(time.RFC3339, b.ResetTime); err == nil && reset.Unix() > 0 {
			l.ResetsAt = b.ResetTime
		}
		family := ""
		switch {
		case strings.HasPrefix(b.ID, "gemini-argon-"):
			family = cmpStr(b.group, "Gemini Argon")
		case strings.HasPrefix(b.ID, "gemini-carbon-"):
			family = cmpStr(b.group, "Gemini Carbon")
		case strings.HasPrefix(b.ID, "gemini-"):
		case strings.HasPrefix(b.ID, "3p-"):
			family = "Claude/GPT"
		default:
			family = cmpStr(b.group, b.ID)
		}
		switch {
		case family == "" && b.Window == "5h" && u.Session == nil:
			u.Session = l
		case family == "" && b.Window == "weekly" && u.Week == nil:
			u.Week = l
		case *b.Remaining >= 1:
			// An allowance apart that hasn't been touched is left off, as most go unused.
		default:
			span := map[string]string{"5h": " 5h", "weekly": " 7d"}[b.Window]
			l.Model = cmpStr(family, "Gemini") + span
			u.Models = append(u.Models, l)
		}
	}
	if u.Session == nil && u.Week == nil && len(u.Models) == 0 {
		return nil
	}
	return u
}
