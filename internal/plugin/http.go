package plugin

import (
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"time"
)

//go:embed kit guide.md
var kitFS embed.FS

// Guide is how to write a plugin, for whoever writes one: a person, or an
// agent through `dv api GET /api/plugins/guide`.
func Guide() []byte {
	b, _ := kitFS.ReadFile("guide.md")
	return b
}

// Sandbox is what a plugin's page may do as a page. Without allow-same-origin
// it has an origin of its own, so dv's API, which answers its own origin's
// requests only, is out of its reach but for what the page hosting it relays.
const Sandbox = "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads"

// Notifier tells the user something from a plugin, as dv tells of a session:
// on the page, and on to the phone, desktop or chat the user set up.
type Notifier func(m Manifest, title, body string)

// Mount adds the plugins' routes: their list, files, stores and notices, and
// the kit their pages load.
func Mount(mux *http.ServeMux, guard func(http.HandlerFunc) http.HandlerFunc, notify Notifier) {
	mux.HandleFunc("POST /api/plugins/{id}/notify", guard(func(w http.ResponseWriter, r *http.Request) {
		m, err := Get(r.PathValue("id"))
		if err != nil {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		var body struct{ Title, Body string }
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Title == "" {
			writeErr(w, http.StatusBadRequest, errors.New(`the body is {"title", "body"}, a title at least`))
			return
		}
		notify(m, body.Title, body.Body)
		w.WriteHeader(http.StatusNoContent)
	}))
	mux.HandleFunc("GET /api/plugins", guard(handleList))
	mux.HandleFunc("GET /api/plugins/guide", guard(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
		w.Write(Guide())
	}))
	mux.HandleFunc("GET /api/plugins/{id}/changes", guard(handleChanges))
	mux.HandleFunc("GET /api/plugins/{id}/data/{collection}", guard(handleListDocs))
	mux.HandleFunc("POST /api/plugins/{id}/data/{collection}", guard(handleWrite))
	mux.HandleFunc("DELETE /api/plugins/{id}/data/{collection}", guard(handleDelete))
	mux.HandleFunc("GET /api/plugins/{id}/data/{collection}/{key}", guard(handleGet))
	mux.HandleFunc("PUT /api/plugins/{id}/data/{collection}/{key}", guard(handlePut(false)))
	mux.HandleFunc("PATCH /api/plugins/{id}/data/{collection}/{key}", guard(handlePut(true)))
	mux.HandleFunc("DELETE /api/plugins/{id}/data/{collection}/{key}", guard(handleDelete))
	mux.HandleFunc("GET /plugins/{id}/{file...}", handleFile)
	mux.HandleFunc("GET /plugin-files/{id}/{file...}", handleMadeFile)
	mux.HandleFunc("GET /plugin-kit/{file}", handleKit)
}

func handleList(w http.ResponseWriter, r *http.Request) {
	dir, _ := Dir()
	list := List()
	if list == nil {
		list = []Manifest{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"dir": dir, "plugins": list, "permissions": Permissions})
}

// storeOf is the store of the plugin the request names, which has to be
// installed: an agent's typo should not leave a database behind.
func storeOf(w http.ResponseWriter, r *http.Request) *Store {
	id := r.PathValue("id")
	if _, err := Get(id); err != nil {
		writeErr(w, http.StatusNotFound, err)
		return nil
	}
	s, err := Open(id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return nil
	}
	return s
}

// handleChanges answers once the store has had a write past ?after=, or with
// the same count after a while, for the page to ask again.
func handleChanges(w http.ResponseWriter, r *http.Request) {
	s := storeOf(w, r)
	if s == nil {
		return
	}
	after, _ := strconv.ParseInt(r.URL.Query().Get("after"), 10, 64)
	deadline := time.After(25 * time.Second)
	tick := time.NewTicker(400 * time.Millisecond)
	defer tick.Stop()
	for {
		n, err := s.Changes()
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		if n != after {
			writeJSON(w, http.StatusOK, map[string]int64{"changes": n})
			return
		}
		select {
		case <-tick.C:
		case <-deadline:
			writeJSON(w, http.StatusOK, map[string]int64{"changes": n})
			return
		case <-r.Context().Done():
			return
		}
	}
}

func handleListDocs(w http.ResponseWriter, r *http.Request) {
	s := storeOf(w, r)
	if s == nil {
		return
	}
	v := r.URL.Query()
	q := Query{Order: v.Get("order"), Desc: v.Get("desc") == "1" || v.Get("desc") == "true"}
	if where := v.Get("where"); where != "" {
		if err := json.Unmarshal([]byte(where), &q.Where); err != nil {
			writeErr(w, http.StatusBadRequest, fmt.Errorf("where is a JSON object of fields to match: %w", err))
			return
		}
	}
	if l := v.Get("limit"); l != "" {
		n, err := strconv.Atoi(l)
		if err != nil || n < 0 {
			writeErr(w, http.StatusBadRequest, fmt.Errorf("limit %q is not a count", l))
			return
		}
		q.Limit = n
	}
	docs, err := s.List(r.PathValue("collection"), q)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	n, _ := s.Changes()
	writeJSON(w, http.StatusOK, map[string]any{"items": docs, "changes": n})
}

func handleGet(w http.ResponseWriter, r *http.Request) {
	s := storeOf(w, r)
	if s == nil {
		return
	}
	d, ok, err := s.Get(r.PathValue("collection"), r.PathValue("key"))
	switch {
	case err != nil:
		writeErr(w, http.StatusBadRequest, err)
	case !ok && r.URL.Query().Has("missing"):
		// A page asking whether there is one: no 404 in its console.
		writeJSON(w, http.StatusOK, nil)
	case !ok:
		writeErr(w, http.StatusNotFound, fmt.Errorf("nothing under %q", r.PathValue("key")))
	default:
		writeJSON(w, http.StatusOK, d)
	}
}

func handlePut(merge bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		s := storeOf(w, r)
		if s == nil {
			return
		}
		var v json.RawMessage
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<20)).Decode(&v); err != nil {
			writeErr(w, http.StatusBadRequest, fmt.Errorf("the body is the value, as JSON: %w", err))
			return
		}
		c, key := r.PathValue("collection"), r.PathValue("key")
		if err := s.Write(c, []Item{{Key: key, Value: v}}, merge, false); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		d, _, err := s.Get(c, key)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		writeJSON(w, http.StatusOK, d)
	}
}

func handleWrite(w http.ResponseWriter, r *http.Request) {
	s := storeOf(w, r)
	if s == nil {
		return
	}
	var body struct {
		Items   []Item `json:"items"`
		Merge   bool   `json:"merge"`
		Replace bool   `json:"replace"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32<<20)).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, fmt.Errorf(`the body is {"items": [{"key", "value"}], "merge", "replace"}: %w`, err))
		return
	}
	if err := s.Write(r.PathValue("collection"), body.Items, body.Merge, body.Replace); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]int{"written": len(body.Items)})
}

func handleDelete(w http.ResponseWriter, r *http.Request) {
	s := storeOf(w, r)
	if s == nil {
		return
	}
	if err := s.Delete(r.PathValue("collection"), r.PathValue("key")); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// handleFile serves a plugin's own files, sandboxed by header too, so one
// opened as a page of its own is as cut off as in its frame.
func handleFile(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	dir, err := Dir()
	if err != nil || !validID.MatchString(id) {
		http.NotFound(w, r)
		return
	}
	serveSandboxed(w, r, filepath.Join(dir, id))
}

// handleMadeFile serves what the plugin's agents put in its files folder.
func handleMadeFile(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if _, err := Get(id); err != nil {
		http.NotFound(w, r)
		return
	}
	dir, err := FilesDir(id)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	serveSandboxed(w, r, dir)
}

func serveSandboxed(w http.ResponseWriter, r *http.Request, root string) {
	path, err := File(root, r.PathValue("file"))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	f, err := os.Open(path)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || fi.IsDir() {
		http.NotFound(w, r)
		return
	}
	h := w.Header()
	h.Set("Content-Security-Policy", "sandbox "+Sandbox)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cache-Control", "no-cache")
	http.ServeContent(w, r, fi.Name(), fi.ModTime(), f)
}

// handleKit serves dv.js and dv.css to a plugin's frame, whose own origin
// makes every load of them cross-origin.
func handleKit(w http.ResponseWriter, r *http.Request) {
	sub, _ := fs.Sub(kitFS, "kit")
	b, err := fs.ReadFile(sub, r.PathValue("file"))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	h := w.Header()
	h.Set("Access-Control-Allow-Origin", "*")
	h.Set("Cache-Control", "no-cache")
	switch filepath.Ext(r.PathValue("file")) {
	case ".js":
		h.Set("Content-Type", "text/javascript; charset=utf-8")
	case ".css":
		h.Set("Content-Type", "text/css; charset=utf-8")
	}
	w.Write(b)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, status int, err error) {
	if err == nil {
		err = errors.New(http.StatusText(status))
	}
	writeJSON(w, status, map[string]string{"error": err.Error()})
}
