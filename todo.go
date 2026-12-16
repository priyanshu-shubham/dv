package main

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"dv/internal/store"
)

const todoUsage = `usage: dv todo <verb> [args]

The to-do list of the dv session this runs in, which the user sends back to
it an entry at a time:

  add "text"     adds an entry; with no text, it is read from stdin
  list           lists the entries: ID and text
  done ID        takes an entry off, done or no longer needed
`

func todo(args []string, stdin io.Reader) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		fmt.Fprint(os.Stderr, todoUsage)
		if len(args) == 0 {
			return errors.New("dv todo takes add, list or done")
		}
		return nil
	}
	id, root := os.Getenv("DV_SESSION"), os.Getenv("DV_SESSION_ROOT")
	if id == "" || root == "" {
		return errors.New("dv todo works in a session dv runs, and this isn't one")
	}
	srv, ok := store.Announced(root)
	if !ok {
		return fmt.Errorf("no dv is serving %s", root)
	}
	path := "/api/agent/sessions/" + id + "/todos"
	verb, rest := args[0], args[1:]
	switch verb {
	case "add":
		text := strings.Join(rest, " ")
		if len(rest) == 0 {
			b, err := io.ReadAll(stdin)
			if err != nil {
				return err
			}
			text = string(b)
		}
		var out struct{ Todo store.Todo }
		if err := call(srv, http.MethodPost, path, map[string]any{"text": text, "agent": true}, &out, time.Minute); err != nil {
			return err
		}
		fmt.Printf("added %d\n", out.Todo.ID)
	case "list":
		var out struct{ Todos []store.Todo }
		if err := call(srv, http.MethodGet, path, nil, &out, time.Minute); err != nil {
			return err
		}
		if len(out.Todos) == 0 {
			fmt.Println("nothing to do")
		}
		for _, t := range out.Todos {
			fmt.Printf("%d\t%s\n", t.ID, strings.ReplaceAll(t.Text, "\n", "\n\t"))
		}
	case "done":
		if len(rest) != 1 {
			return errors.New("dv todo done takes an entry's ID")
		}
		n, err := strconv.Atoi(rest[0])
		if err != nil {
			return fmt.Errorf("%q isn't an entry's ID", rest[0])
		}
		if err := call(srv, http.MethodDelete, path+"/"+strconv.Itoa(n), nil, nil, time.Minute); err != nil {
			return err
		}
		fmt.Println("done")
	default:
		fmt.Fprint(os.Stderr, todoUsage)
		return fmt.Errorf("dv todo has no %q", verb)
	}
	return nil
}
