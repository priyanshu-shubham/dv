package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"text/tabwriter"
	"time"

	"dv/internal/server"
	"dv/internal/store"
)

const apiUsage = `usage: dv api routes
       dv api [-C folder] <METHOD> <path> [JSON | -]

Calls the dv that has this folder open, as an agent may: routes lists what
it answers and the settings it can change; the rest of dv's routes are the
page's, and turn an agent away. A body of - is read from stdin. -C calls the
dv of another folder: one a dv has open, or one on the hub's list.
`

func api(args []string, stdin io.Reader) error {
	folder := ""
	if len(args) >= 2 && args[0] == "-C" {
		folder, args = args[1], args[2:]
	}
	if len(args) == 1 && args[0] == "routes" {
		printRoutes(os.Stdout)
		return nil
	}
	if len(args) < 2 || len(args) > 3 || strings.HasPrefix(args[0], "-") {
		fmt.Fprint(os.Stderr, apiUsage)
		if len(args) == 1 && (args[0] == "-h" || args[0] == "--help" || args[0] == "help") {
			return nil
		}
		return errors.New("dv api takes routes, or a method and a path")
	}
	method, path := strings.ToUpper(args[0]), args[1]
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	var body []byte
	if len(args) == 3 {
		body = []byte(args[2])
		if args[2] == "-" {
			var err error
			if body, err = io.ReadAll(stdin); err != nil {
				return err
			}
		}
		if !json.Valid(body) {
			return errors.New("the body isn't JSON")
		}
	}
	srv, err := apiServer()
	if folder != "" {
		srv, err = folderServer(folder, srv, err)
	}
	if err != nil {
		return err
	}
	req, err := http.NewRequest(method, strings.TrimRight(srv.URL, "/")+path, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(server.AgentHeader, "1")
	store.MarkLocal(req)
	res, err := (&http.Client{Timeout: 5 * time.Minute}).Do(req)
	if err != nil {
		return fmt.Errorf("could not reach dv: %w", err)
	}
	defer res.Body.Close()
	out, err := io.ReadAll(res.Body)
	if err != nil {
		return err
	}
	if res.StatusCode >= 300 {
		var e struct{ Error string }
		if json.Unmarshal(out, &e) == nil && e.Error != "" {
			return errors.New(e.Error)
		}
		return fmt.Errorf("dv answered %s", res.Status)
	}
	var pretty bytes.Buffer
	if json.Indent(&pretty, out, "", "  ") == nil {
		out = pretty.Bytes()
	}
	os.Stdout.Write(out)
	if !bytes.HasSuffix(out, []byte("\n")) {
		fmt.Println()
	}
	return nil
}

func printRoutes(w io.Writer) {
	fmt.Fprintln(w, "Routes (dv api METHOD PATH [JSON]):")
	tw := tabwriter.NewWriter(w, 0, 0, 2, ' ', 0)
	for _, r := range server.AgentRoutes {
		fmt.Fprintf(tw, "  %s\t%s\t%s\n", r.Method, r.Path, r.Does)
	}
	tw.Flush()
	fmt.Fprintln(w, "\nSettings (PATCH /api/settings {\"key\", \"value\"}):")
	for _, s := range server.AgentSettings {
		fmt.Fprintf(w, "  %s: %s\n      %s\n", s.Key, s.Values, s.Does)
	}
}

// folderServer is the dv of folder: the one that has it open, or else the
// hub own is a folder of, which opens it when asked.
func folderServer(folder string, own store.Server, ownErr error) (store.Server, error) {
	abs, err := filepath.Abs(folder)
	if err != nil {
		return store.Server{}, err
	}
	if s, ok := store.FindServer(abs); ok {
		return s, nil
	}
	notOpen := fmt.Errorf("no dv has %s open, and it is not on the hub's list", abs)
	u, err := url.Parse(own.URL)
	if ownErr != nil || err != nil || strings.Trim(u.Path, "/") == "" {
		return store.Server{}, notOpen
	}
	u.Path = ""
	req, err := http.NewRequest(http.MethodGet, u.String()+"/api/hub/folders", nil)
	if err != nil {
		return store.Server{}, err
	}
	store.MarkLocal(req)
	res, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
	if err != nil {
		return store.Server{}, fmt.Errorf("could not reach the hub: %w", err)
	}
	defer res.Body.Close()
	var list struct {
		Folders []struct{ Slug, Path string }
	}
	if err := json.NewDecoder(res.Body).Decode(&list); err != nil {
		return store.Server{}, notOpen
	}
	real := func(p string) string {
		if r, err := filepath.EvalSymlinks(p); err == nil {
			return r
		}
		return filepath.Clean(p)
	}
	for _, f := range list.Folders {
		if real(f.Path) == real(abs) {
			return store.Server{URL: u.String() + "/" + f.Slug}, nil
		}
	}
	return store.Server{}, notOpen
}

// apiServer is the dv with this folder open: a board agent's, by DV_ROOT, or
// the one announced here or for one of the repository's worktrees.
func apiServer() (store.Server, error) {
	if root := os.Getenv("DV_ROOT"); root != "" {
		return boardServer(root)
	}
	if cwd, err := os.Getwd(); err == nil {
		if s, ok := store.FindServer(cwd); ok {
			return s, nil
		}
	}
	if s, err := boardServer(""); err == nil {
		return s, nil
	}
	return store.Server{}, errors.New("no dv has this folder open")
}
