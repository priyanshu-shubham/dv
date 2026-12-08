package quiet

import (
	"context"
	"os"
	"testing"
	"time"
)

// TestAQuietRunHoldsOtherAgents: while a run holds the lock, another agent's
// next tool call waits for it, its own agent's doesn't, and the run sees the
// calls others still have running until they end.
func TestAQuietRunHoldsOtherAgents(t *testing.T) {
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	const own, other = 1001, 1002
	Begin(other, "call-1")
	l := Lock{PID: os.Getpid(), Ancestors: []int{own}, Who: "T-1's builder", Since: time.Now().UTC()}
	release, err := Take(context.Background(), l, func(Lock) {})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Take(ctxFor(time.Second), Lock{PID: os.Getpid(), Since: time.Now().UTC()}, func(Lock) {}); err == nil {
		t.Fatal("a second run took the machine while the first held it")
	}

	settled := func(want int) {
		t.Helper()
		for end := time.Now().Add(3 * time.Second); time.Now().Before(end); time.Sleep(100 * time.Millisecond) {
			if busy, _ := Settled(l); busy == want {
				return
			}
		}
		busy, _ := Settled(l)
		t.Fatalf("%d tool calls running, not %d", busy, want)
	}
	settled(1)
	End(other, "call-1")
	settled(0)

	Hold(ctxFor(time.Second), own)
	held := make(chan struct{})
	go func() {
		Hold(context.Background(), other)
		close(held)
	}()
	select {
	case <-held:
		t.Fatal("another agent's call went ahead during the quiet run")
	case <-time.After(time.Second):
	}
	release()
	select {
	case <-held:
	case <-time.After(3 * time.Second):
		t.Fatal("the held call didn't go on once the run ended")
	}
}

func ctxFor(d time.Duration) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), d)
	_ = cancel
	return ctx
}
