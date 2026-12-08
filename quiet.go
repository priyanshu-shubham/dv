package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/shirou/gopsutil/v4/process"

	"dv/internal/quiet"
)

// idleCPU is the CPU use, in percent, below which the machine counts as
// idle, and settledFor how many readings in a row, two seconds each, it must
// stay there.
const (
	idleCPU    = 15
	settledFor = 3
)

// quietRun is `dv ticket quiet [--wait D] -- command`: the command run once
// the machine is idle, every other dv agent held at its next tool call until
// it ends. A machine that doesn't settle within the wait runs nothing.
func quietRun(args []string) error {
	wait := 10 * time.Minute
	if len(args) >= 2 && (args[0] == "--wait" || args[0] == "-wait") {
		d, err := time.ParseDuration(args[1])
		if err != nil || d <= 0 {
			return fmt.Errorf("--wait takes a duration such as 10m, not %q", args[1])
		}
		wait, args = d, args[2:]
	}
	if len(args) > 0 && args[0] == "--" {
		args = args[1:]
	}
	if len(args) == 0 {
		return errors.New("give the command to measure: dv ticket quiet -- <command> [args]")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	waiting, cancel := context.WithTimeout(ctx, wait)
	defer cancel()

	started := time.Now()
	l := quiet.Lock{PID: os.Getpid(), Ancestors: ancestors(), Who: quietWho(), Since: started.UTC()}
	release, err := quiet.Take(waiting, l, func(ahead quiet.Lock) {
		fmt.Fprintf(os.Stderr, "dv: waiting for %s's quiet run to finish\n", ahead.Who)
	})
	if err != nil {
		if ctx.Err() == nil && errors.Is(err, context.DeadlineExceeded) {
			ahead, _ := quiet.Current()
			return fmt.Errorf("%s's quiet run held the machine for all of %s; nothing was run", ahead.Who, wait)
		}
		return err
	}
	defer release()

	var busy, holding, calm int
	var cpu float64
	said := started
	for calm < settledFor {
		if waiting.Err() != nil {
			return gaveUp(ctx, wait, busy, cpu)
		}
		busy, holding = quiet.Settled(l)
		cpu = quiet.CPU()
		if busy == 0 && cpu < idleCPU {
			calm++
		} else {
			calm = 0
		}
		if time.Since(said) >= 30*time.Second {
			said = time.Now()
			fmt.Fprintf(os.Stderr, "dv: holding %d agents; %d tool calls of theirs still running, CPU at %.0f%%\n", holding, busy, cpu)
		}
	}
	fmt.Fprintf(os.Stderr, "dv: quiet after %s (CPU at %.0f%%, %d agents held); running %s\n", time.Since(started).Round(time.Second), cpu, holding, strings.Join(args, " "))

	ran := time.Now()
	cmd := exec.CommandContext(ctx, args[0], args[1:]...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	err = cmd.Run()
	fmt.Fprintf(os.Stderr, "dv: ran for %s on a quiet machine; the other agents go on\n", time.Since(ran).Round(time.Millisecond))
	if exit := (*exec.ExitError)(nil); errors.As(err, &exit) {
		return exitCode(exit.ExitCode())
	}
	return err
}

// gaveUp says why the machine didn't settle, and that nothing was run.
func gaveUp(ctx context.Context, wait time.Duration, busy int, cpu float64) error {
	if ctx.Err() != nil {
		return errors.New("stopped before the machine was quiet; nothing was run")
	}
	var why []string
	if busy > 0 {
		why = append(why, fmt.Sprintf("other agents still had %d tool calls running", busy))
	}
	if cpu >= idleCPU {
		w := fmt.Sprintf("CPU was at %.0f%%", cpu)
		if top := quiet.Busiest(3); len(top) > 0 {
			w += ", mostly " + strings.Join(top, ", ")
		}
		why = append(why, w)
	}
	fmt.Fprintf(os.Stderr, "dv: the machine didn't go quiet in %s: %s. Nothing was run; the measurement needs an idle machine, so tell the reader rather than measuring without it.\n", wait, strings.Join(why, "; "))
	return exitCode(3)
}

// quietWho is how other quiet runs name this one while they wait for it.
func quietWho() string {
	if t, role := os.Getenv("DV_TICKET"), os.Getenv("DV_ROLE"); t != "" {
		return t + "'s " + role
	}
	wd, _ := os.Getwd()
	return "an agent in " + filepath.Base(wd)
}

// ancestors are the processes this one runs under: its agent is one, and
// isn't held.
func ancestors() []int {
	var out []int
	p, err := process.NewProcess(int32(os.Getpid()))
	for i := 0; err == nil && i < 32; i++ {
		var pid int32
		if pid, err = p.Ppid(); err != nil || pid <= 1 {
			break
		}
		out = append(out, int(pid))
		p, err = process.NewProcess(pid)
	}
	return out
}
