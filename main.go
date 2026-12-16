// dv opens a local diff reviewer for the git repository you run it in, or a
// file browser for a folder outside git. It serves a browser UI on loopback,
// and any comments you leave are written to .dv/comments.json inside that
// repository — never committed, because dv adds the directory to
// .git/info/exclude on first run.
package main

import (
	"bufio"
	"cmp"
	"context"
	"errors"
	"flag"
	"fmt"
	"hash/fnv"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"dv/internal/agent"
	"dv/internal/gateway"
	"dv/internal/gitx"
	"dv/internal/hub"
	"dv/internal/logs"
	"dv/internal/notify"
	"dv/internal/notify/gchat"
	"dv/internal/notify/telegram"
	"dv/internal/notify/webpush"
	"dv/internal/permit"
	"dv/internal/server"
	"dv/internal/store"
	"dv/internal/update"
)

func main() {
	// Not for the sessions dv starts, nor the next restart.
	os.Unsetenv(restartEnv)
	os.Unsetenv(update.TrialEnv)
	os.Unsetenv(authEnv)
	if authKey != "" {
		update.Carry = []string{authEnv + "=" + authKey}
	}
	if trial {
		time.AfterFunc(time.Minute, func() { os.Exit(1) }) // should what started it not stop it
	}
	err := run()
	logs.Release()
	// Only now, with run's deferred cleanup done: sessions stopped, pages closed
	// and the prompts' routing to this dv taken down.
	if again := (errRestart{}); errors.As(err, &again) {
		fmt.Printf("  restarting dv\n\n")
		err = restart(again.addr)
	}
	if code := exitCode(0); errors.As(err, &code) {
		os.Exit(int(code))
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "dv:", err)
		os.Exit(1)
	}
}

// exitCode is a command's own exit status, passed on as dv's: it has said
// what went wrong itself.
type exitCode int

func (c exitCode) Error() string { return fmt.Sprintf("exit status %d", int(c)) }

// restartEnv carries a restarting dv's address to the one it starts, which
// takes the same address, since its pages are open on it, and opens no browser.
const restartEnv = "DV_RESTART_ADDR"

var restartAddr = os.Getenv(restartEnv)

// authEnv gives -auth's key out of the process list, which anyone on the
// computer can read. The sessions dv starts do not get it; the dv it restarts
// as, or tries, does.
const authEnv = "DV_AUTH"

var authKey = os.Getenv(authEnv)

// trial is a dv started by a running one to see that it starts and serves
// before that one hands over (update.Try). It listens on a port of its own and
// touches nothing another dv shares: where Claude Code's prompts are routed,
// the hooks, a browser.
var trial = os.Getenv(update.TrialEnv) != ""

const trialAddr = "127.0.0.1:0"

// errRestart is how serve says dv is to run again; addr is where it listened.
type errRestart struct{ addr string }

func (errRestart) Error() string { return "restart" }

func run() error {
	var (
		port        = flag.Int("port", 0, "port to listen on (0 picks one from the repository's path)")
		host        = flag.String("host", "127.0.0.1", "address to bind")
		dir         = flag.String("C", ".", "repository directory")
		noOpen      = flag.Bool("no-open", false, "do not open a browser")
		auth        = flag.String("auth", "", authUsage)
		showVersion = flag.Bool("version", false, "print version and exit")
	)
	flag.Usage = func() {
		fmt.Fprintf(flag.CommandLine.Output(), "usage: dv [flags]\n       dv hub [-port n] [-host addr] [-no-open] [-auth key]\n       dv reset [-y]\n       dv comment <file>[:line[-end]] [message]\n       dv ticket <verb> [args]\n       dv api routes | <METHOD> <path> [JSON]\n       dv todo add|list|done\n\n"+
			"Review the current repository's diff in a browser (outside git, read the\n"+
			"folder's files). hub serves many folders from one port, with a page to\n"+
			"add, clone and open them. reset deletes the\n"+
			"review's comments and viewed marks, to start it over. comment adds one\n"+
			"to the review, for an agent to report what it found (dv comment -h).\n"+
			"ticket files and reads the board's tickets (dv ticket -h). api is how an\n"+
			"agent changes dv's settings and asks it things (dv api routes). todo\n"+
			"keeps a session's to-do list (dv todo -h).\n\nflags:\n")
		flag.PrintDefaults()
	}
	flag.Parse()
	server.Version = version
	agent.ClientVersion = version

	if *showVersion {
		fmt.Println("dv " + version)
		return nil
	}
	switch cmd := flag.Arg(0); cmd {
	case "":
	case "hub":
		return runHub(flag.Args()[1:])
	case "reset":
		return reset(*dir, flag.Args()[1:])
	case "comment":
		return comment(*dir, flag.Args()[1:], os.Stdin)
	case "ticket":
		return ticket(flag.Args()[1:], os.Stdin)
	case "api":
		return api(flag.Args()[1:], os.Stdin)
	case "todo":
		return todo(flag.Args()[1:], os.Stdin)
	case "claude":
		return claude(flag.Args()[1:])
	case "codex":
		return codex(flag.Args()[1:])
	default:
		return fmt.Errorf("unknown command %q (dv -h lists them)", cmd)
	}
	// What a dv serving pages prints, its pages can show; a command's answer
	// goes straight out.
	logs.Capture()

	if !server.AssetsBuilt() {
		return errNoBundle
	}
	repo, err := gitx.Open(*dir)
	if err != nil {
		return err
	}
	// Open in another dv, a hub's included, it is opened there rather than
	// twice: each would take Claude Code's prompts to be its own.
	if s, ok := store.Announced(repo.Root); ok && !trial && server.Answers(s.URL, repo.Root) {
		fmt.Printf("\n  \033[1m%s\033[0m is already open in dv\n  \033[1;32m%s\033[0m\n\n", repo.Name(), s.URL)
		if !*noOpen {
			openBrowser(s.URL)
		}
		return nil
	}
	user, err := store.OpenUserPrefs()
	if err != nil {
		return err
	}
	if !trial {
		healHooks()
	}

	notices := notify.New(server.NotifyAfter(user))
	defer notices.Close()
	notices.SetDefaults(server.ChatDefaults(user))
	srv, err := server.Open(repo.Root, user, notices.Folder("", repo.Name()))
	if err != nil {
		return err
	}
	defer srv.Close()
	gateway.SetAsker(srv.AskHeld)
	ln, err := listen(*host, *port, repo.Root)
	if err != nil {
		return err
	}
	url := fmt.Sprintf("http://%s", ln.Addr().String())

	doing := "reviewing"
	if !repo.IsGit() {
		doing = "reading (not a git repository, so no diff)"
	}
	fmt.Printf("\n  \033[1m%s\033[0m — %s %s\n", repo.Name(), doing, repo.Root)
	fmt.Printf("  \033[1;32m%s\033[0m\n", url)
	fmt.Printf("  comments → %s\n\n  ctrl-c to stop\n\n", srv.CommentsPath())

	if !*noOpen {
		openBrowser(url)
	}

	if trial {
		fmt.Println(update.TrialMark + ln.Addr().String())
	} else if unannounce, err := store.Announce(repo.Root, url); err != nil {
		fmt.Fprintln(os.Stderr, "dv: warning: Claude Code's prompts cannot find this dv:", err)
	} else {
		defer unannounce()
	}
	if !trial {
		go srv.StartKept()
		srv.RunSchedules()
		go gitx.ClearMediaCache()
	}
	apps, stop := sendOn(notices, url)
	defer stop()
	return serve(ln, withNotices(srv.Handler(""), user, notices, apps, func() []string { return []string{repo.Root} }), cmp.Or(*auth, authKey))
}

const authUsage = "ask browsers for this key, as the password of HTTP basic auth (any user name); $" + authEnv + " gives it too, unseen by other users"

// chatApps are the chat apps a dv talks through: Telegram, and Google Chat
// through a relay; and the reader's devices, through their browsers' push
// services.
type chatApps struct {
	tg   *telegram.Telegram
	gc   *gchat.GChat
	push *webpush.Push
}

// sendOn starts the chat apps for a dv serving at url, and returns what stops
// them, letting go of each for another dv to take. A trial leaves them to the
// dv trying it.
func sendOn(notices *notify.Center, url string) (chatApps, func()) {
	dir, err := store.ConfigDir()
	keyDir, keyErr := store.DataDir()
	if trial || err != nil || keyErr != nil {
		return chatApps{}, func() {}
	}
	apps := chatApps{telegram.New(notices, url, dir, keyDir), gchat.New(notices, url, dir, keyDir), webpush.New(url, dir, keyDir)}
	notices.Add(apps.tg)
	notices.Add(apps.gc)
	notices.Add(apps.push)
	ctx, cancel := context.WithCancel(context.Background())
	var running sync.WaitGroup
	for _, run := range []func(context.Context){apps.tg.Run, apps.gc.Run, apps.push.Run} {
		running.Add(1)
		go func() {
			defer running.Done()
			run(ctx)
		}()
	}
	return apps, func() {
		cancel()
		done := make(chan struct{})
		go func() {
			running.Wait()
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(3 * time.Second):
		}
	}
}

// withNotices serves the notices, which are the whole process's - a hub's
// folders and all - at its root, ahead of the pages and API of h; and what
// installs dv as an app, which is the process too.
func withNotices(h http.Handler, user *store.Prefs, notices *notify.Center, apps chatApps, dirs func() []string) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/machine", server.Guarded(server.HandleMachine(dirs)))
	mux.HandleFunc("GET /manifest.webmanifest", server.Manifest(user))
	mux.HandleFunc("GET /icon/{name}", server.HandleIcon)
	mux.HandleFunc("GET /sw.js", server.HandleWorker)
	mux.HandleFunc("GET /api/notify", server.Guarded(notices.HandleStream))
	mux.HandleFunc("POST /api/notify/presence", server.Guarded(notices.HandlePresence))
	gateway.Watch(dirs, server.MaskEnvFiles(user), server.AskLooseSecrets(user))
	gateway.RouteGemini(server.GeminiRoute(user))
	gateway.UseProviders(server.Providers(user))
	gateway.SwitchOpenAI(server.OpenAIOff(user))
	agent.AgyOff = server.AgyOff(user)
	mux.HandleFunc("GET /api/secrets", server.Guarded(server.HandleSecrets))
	mux.HandleFunc("POST /api/secrets", server.Guarded(server.HandleAddSecret))
	mux.HandleFunc("DELETE /api/secrets/{name}", server.Guarded(server.HandleRemoveSecret))
	mux.HandleFunc("GET /api/secrets/{name}/value", server.Guarded(server.HandleSecretValue))
	mux.HandleFunc("POST /api/secrets/scan", server.Guarded(server.HandleScanSecrets))
	mux.HandleFunc("POST /api/secrets/allow", server.Guarded(server.HandleAllowSecrets))
	mux.HandleFunc("GET /api/secrets/held", server.Guarded(server.HandleHeldSecrets))
	mux.HandleFunc("POST /api/secrets/held/{id}", server.Guarded(server.HandleAnswerHeld))
	mux.HandleFunc("GET /api/secrets/held/{id}/{i}", server.Guarded(server.HandleHeldValue))
	mux.HandleFunc("GET /api/secrets/exemptions", server.Guarded(server.HandleExemptions))
	mux.HandleFunc("DELETE /api/secrets/allowed/{key}", server.Guarded(server.HandleForgetAllowed))
	mux.HandleFunc("DELETE /api/secrets/unasked/{id}", server.Guarded(server.HandleAskAgain))
	mux.HandleFunc("GET /api/gemini", server.Guarded(server.HandleGemini))
	mux.HandleFunc("GET /api/providers", server.Guarded(server.HandleProviders))
	mux.HandleFunc("GET /api/accounts", server.Guarded(server.HandleAccounts))
	mux.HandleFunc("GET /api/agy", server.Guarded(server.HandleAgy))
	if tg := apps.tg; tg != nil {
		mux.HandleFunc("GET /api/notify/telegram", server.Guarded(tg.HandleStatus))
		mux.HandleFunc("POST /api/notify/telegram", server.Guarded(tg.HandleSetUp))
		mux.HandleFunc("DELETE /api/notify/telegram", server.Guarded(tg.HandleRemove))
		mux.HandleFunc("POST /api/notify/telegram/test", server.Guarded(tg.HandleTest))
		mux.HandleFunc("POST /api/notify/telegram/picture", server.Guarded(tg.HandlePicture))
	}
	if gc := apps.gc; gc != nil {
		mux.HandleFunc("GET /api/notify/gchat", server.Guarded(gc.HandleStatus))
		mux.HandleFunc("POST /api/notify/gchat", server.Guarded(gc.HandleSetUp))
		mux.HandleFunc("DELETE /api/notify/gchat", server.Guarded(gc.HandleRemove))
		mux.HandleFunc("POST /api/notify/gchat/test", server.Guarded(gc.HandleTest))
	}
	if push := apps.push; push != nil {
		mux.HandleFunc("GET /api/notify/push", server.Guarded(push.HandleStatus))
		mux.HandleFunc("POST /api/notify/push", server.Guarded(push.HandleSubscribe))
		mux.HandleFunc("DELETE /api/notify/push", server.Guarded(push.HandleUnsubscribe))
		mux.HandleFunc("POST /api/notify/push/test", server.Guarded(push.HandleTest))
	}
	mux.Handle("/", h)
	return server.AgentGate(mux)
}

// hubPort is the hub's address, just under the ports lone dvs take.
const hubPort = 41000

// runHub serves the folders on the user's hub list from one port.
func runHub(args []string) error {
	fl := flag.NewFlagSet("dv hub", flag.ExitOnError)
	port := fl.Int("port", hubPort, "port to listen on")
	host := fl.String("host", "127.0.0.1", "address to bind (0.0.0.0 to reach it from other devices)")
	noOpen := fl.Bool("no-open", false, "do not open a browser")
	auth := fl.String("auth", "", authUsage)
	fl.Parse(args)
	logs.Capture()

	if !server.AssetsBuilt() {
		return errNoBundle
	}
	user, err := store.OpenUserPrefs()
	if err != nil {
		return err
	}
	folders, err := store.OpenFolders()
	if err != nil {
		return err
	}
	addr := net.JoinHostPort(*host, strconv.Itoa(*port))
	if trial {
		addr = trialAddr
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		if url := "http://" + addr; !trial && hubAnswers(url) {
			fmt.Printf("\n  dv hub is already running\n  \033[1;32m%s\033[0m\n\n", url)
			if !*noOpen {
				openBrowser(url)
			}
			return nil
		}
		return fmt.Errorf("%w (-port picks another)", err)
	}
	url := "http://" + ln.Addr().String()
	if !trial {
		healHooks()
	}

	notices := notify.New(server.NotifyAfter(user))
	defer notices.Close()
	notices.SetDefaults(server.ChatDefaults(user))
	h := hub.New(url, user, folders, notices)
	defer h.Close()
	fmt.Printf("\n  \033[1mdv hub\033[0m — %s\n", count(len(folders.List()), "folder"))
	fmt.Printf("  \033[1;32m%s\033[0m\n\n  ctrl-c to stop\n\n", url)
	if !*noOpen {
		openBrowser(url)
	}
	// Asked for nothing but its page, a trial opens no folder, so announces
	// none: where Claude Code's prompts go stays with the hub running.
	if trial {
		fmt.Println(update.TrialMark + ln.Addr().String())
	} else {
		go h.StartKept()
		h.RunSchedules()
		go gitx.ClearMediaCache()
	}
	apps, stop := sendOn(notices, url)
	defer stop()
	paths := func() []string {
		var out []string
		for _, f := range folders.List() {
			out = append(out, f.Path)
		}
		return out
	}
	return serve(ln, withNotices(h.Handler(), user, notices, apps, paths), cmp.Or(*auth, authKey))
}

func hubAnswers(url string) bool {
	c := http.Client{Timeout: time.Second}
	req, err := http.NewRequest(http.MethodGet, url+"/api/hub/folders", nil)
	if err != nil {
		return false
	}
	store.MarkLocal(req)
	resp, err := c.Do(req)
	if err != nil {
		return false
	}
	resp.Body.Close()
	return resp.StatusCode == http.StatusOK
}

var errNoBundle = errors.New("this binary has no UI bundle in it - run `make build` (needs Node) and try again")

// serve runs until interrupted. Stopping has to return through the caller's
// deferred unannounce, or the next hook goes looking for a dv that is not there.
// Given a key, it asks browsers for it.
func serve(ln net.Listener, handler http.Handler, key string) error {
	if key != "" {
		local, err := store.LocalToken()
		if err != nil {
			fmt.Fprintln(os.Stderr, "dv: warning: Claude Code's hooks cannot get past the key, as dv could not make them a token of their own:", err)
		}
		handler = server.RequireKey(handler, key, local)
		fmt.Printf("  asking browsers for its key\n\n")
	}
	handler = server.Compress(server.SameOrigin(handler))
	if gw := startGateway(ln); gw != nil {
		handler = withGateway(gw, handler)
	}
	httpSrv := &http.Server{
		Handler: handler,
		// No write timeout: a session's events stream for as long as the page is
		// open, and a permission prompt waits on the reader. Read timeouts still
		// bound a stuck client.
		ReadHeaderTimeout: 15 * time.Second,
		ReadTimeout:       60 * time.Second,
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	var again atomic.Bool
	go func() {
		select {
		case <-ctx.Done():
		case <-server.Restart:
			again.Store(true)
		}
		httpSrv.Close()
	}()
	if err := httpSrv.Serve(ln); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	if again.Load() {
		return errRestart{ln.Addr().String()}
	}
	return nil
}

// startGateway has the Claude Code this dv starts reach the model through it.
// Without one they go straight to Anthropic, with no secrets masked.
func startGateway(ln net.Listener) *gateway.Gateway {
	if trial {
		return nil
	}
	dir, err := store.ConfigDir()
	keyDir, keyErr := store.DataDir()
	if err = cmp.Or(err, keyErr); err != nil {
		fmt.Fprintln(os.Stderr, "dv: warning: no model gateway, so no secrets masked or Codex models:", err)
		return nil
	}
	gw, err := gateway.New(dir, keyDir)
	if err != nil {
		fmt.Fprintln(os.Stderr, "dv: warning: no model gateway, so no secrets masked or Codex models:", err)
		return nil
	}
	gw.Serve(ln.Addr())
	return gw
}

// withGateway serves the gateway outside the page's key and compression: its
// path carries a token of its own, and a reply streams as it comes.
func withGateway(gw *gateway.Gateway, h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, gateway.Prefix) {
			gw.ServeHTTP(w, r)
			return
		}
		h.ServeHTTP(w, r)
	})
}

// version is stamped in by release builds (see .goreleaser.yaml).
var version = "dev"

// reset deletes the review's comments and viewed marks. A dv already running
// on the repository picks it up without a restart, and so do its open pages.
func reset(dir string, args []string) error {
	fl := flag.NewFlagSet("dv reset", flag.ExitOnError)
	yes := fl.Bool("y", false, "delete without asking")
	fl.StringVar(&dir, "C", dir, "repository directory")
	fl.Parse(args)

	repo, err := gitx.Open(dir)
	if err != nil {
		return err
	}
	st, err := store.Open(repo.Root, repo.Name())
	if err != nil {
		return err
	}
	vw, err := store.OpenViewed(repo.Root)
	if err != nil {
		return err
	}
	threads, marks := len(st.Threads()), vw.Count()
	if threads+marks == 0 {
		fmt.Println("dv: nothing to reset in " + repo.Name())
		return nil
	}
	if !*yes {
		what := describe(threads, marks)
		if fi, err := os.Stdin.Stat(); err != nil || fi.Mode()&os.ModeCharDevice == 0 {
			return fmt.Errorf("reset would delete %s; pass -y to go ahead", what)
		}
		fmt.Printf("Delete %s in %s? [y/N] ", what, repo.Name())
		answer, _ := bufio.NewReader(os.Stdin).ReadString('\n')
		if a := strings.ToLower(strings.TrimSpace(answer)); a != "y" && a != "yes" {
			fmt.Println("dv: nothing deleted")
			return nil
		}
	}
	// Counted again: a running dv may have added to either while we asked.
	if threads, err = st.Reset(); err != nil {
		return err
	}
	if marks, err = vw.Reset(); err != nil {
		return err
	}
	fmt.Println("dv: deleted " + describe(threads, marks))
	return nil
}

// claude is what Claude Code's hooks run. The page puts them in its settings
// and takes them out.
func claude(args []string) error {
	if strings.Join(args, " ") != "hook" {
		return fmt.Errorf("dv claude hook is for Claude Code to run; dv's hooks are added from its page")
	}
	permit.RunHook(os.Stdin, os.Stdout)
	return nil
}

func codex(args []string) error {
	if len(args) != 2 || args[0] != "notify" {
		return fmt.Errorf("dv codex notify is for Codex to run, in a terminal a Codex action opened")
	}
	permit.RunCodexNotify(args[1])
	return nil
}

// healHooks keeps Claude Code's hooks working after dv moves: they are pointed
// at this dv once the one they ran is gone.
func healHooks() {
	path, err := permit.SettingsPath()
	if err != nil {
		return
	}
	exe, err := permit.Exe()
	if err != nil {
		return
	}
	switch old, err := permit.Heal(path, exe); {
	case old == "":
	case err != nil:
		fmt.Fprintf(os.Stderr, "dv: warning: Claude Code's hooks run %s, which is gone, and could not be pointed here: %v\n", old, err)
	default:
		fmt.Printf("dv: Claude Code's hooks ran %s, which is gone; they run %s now\n", old, exe)
	}
}

func describe(threads, marks int) string {
	switch {
	case marks == 0:
		return count(threads, "comment thread")
	case threads == 0:
		return count(marks, "viewed mark")
	}
	return count(threads, "comment thread") + " and " + count(marks, "viewed mark")
}

func count(n int, noun string) string {
	if n == 1 {
		return "1 " + noun
	}
	return fmt.Sprintf("%d %ss", n, noun)
}

// Each repository gets its own port in [basePort, basePort+portSpan), hashed
// from its root. The URL is the browser's storage origin, so a shared port would
// carry one repository's remembered scope, filters and viewed files into
// another, and leave an old tab silently showing whichever repository took the
// port next. A stable one also keeps bookmarks and open tabs working across runs.
const (
	basePort = 41100
	portSpan = 900
)

// portTries bounds the search past a busy home port before giving up.
const portTries = 200

func homePort(root string) int {
	h := fnv.New32a()
	h.Write([]byte(root))
	return basePort + int(h.Sum32()%portSpan)
}

func listen(host string, port int, root string) (net.Listener, error) {
	if trial {
		return net.Listen("tcp", trialAddr)
	}
	if restartAddr != "" {
		return net.Listen("tcp", restartAddr)
	}
	if port != 0 {
		return net.Listen("tcp", net.JoinHostPort(host, strconv.Itoa(port)))
	}
	home := homePort(root)
	var firstErr error
	for i := range portTries {
		p := basePort + (home-basePort+i)%portSpan
		ln, err := net.Listen("tcp", net.JoinHostPort(host, strconv.Itoa(p)))
		if err == nil {
			return ln, nil
		}
		if firstErr == nil {
			firstErr = err
		}
	}
	return nil, fmt.Errorf("no free port in %d tries from %d: %w", portTries, home, firstErr)
}

// openBrowser makes a best effort and stays silent on failure — the URL is
// already printed, which is the fallback.
func openBrowser(url string) {
	if restartAddr != "" || trial {
		return
	}
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", url)
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	default:
		// WSL included: wslview understands Windows' default browser, and
		// xdg-open covers ordinary Linux desktops.
		if path, err := exec.LookPath("wslview"); err == nil {
			cmd = exec.Command(path, url)
		} else {
			cmd = exec.Command("xdg-open", url)
		}
	}
	if cmd != nil {
		cmd.Stdout, cmd.Stderr = nil, nil
		// Waited for, or each one a hub opens stays on as a zombie.
		if cmd.Start() == nil {
			go cmd.Wait()
		}
	}
}
