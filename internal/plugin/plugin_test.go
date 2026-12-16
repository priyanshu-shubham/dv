package plugin

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func testStore(t *testing.T) *Store {
	t.Helper()
	s, err := openAt(filepath.Join(t.TempDir(), "p.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.db.Close() })
	return s
}

func values(t *testing.T, docs []Doc) []string {
	t.Helper()
	var out []string
	for _, d := range docs {
		out = append(out, d.Key+"="+string(d.Value))
	}
	return out
}

func TestStoreWriteMergeReplace(t *testing.T) {
	s := testStore(t)
	items := []Item{
		{"a", json.RawMessage(`{"title":"A","status":"open","n":2}`)},
		{"b/1", json.RawMessage(`{"title":"B","status":"done","n":1}`)},
	}
	if err := s.Write("inbox", items, false, false); err != nil {
		t.Fatal(err)
	}
	// The page dismissed a; a fetch merging what the source says keeps that.
	if err := s.Write("inbox", []Item{{"a", json.RawMessage(`{"status":"dismissed"}`)}}, true, false); err != nil {
		t.Fatal(err)
	}
	if err := s.Write("inbox", []Item{{"a", json.RawMessage(`{"title":"A2"}`)}}, true, true); err != nil {
		t.Fatal(err)
	}
	docs, err := s.List("inbox", Query{})
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(values(t, docs), " "); got != `a={"title":"A2","status":"dismissed","n":2}` {
		t.Fatalf("after merge and replace: %s", got)
	}
	n, _ := s.Changes()
	if n != 3 {
		t.Fatalf("changes = %d, want 3", n)
	}
}

func TestStoreQuery(t *testing.T) {
	s := testStore(t)
	s.Write("c", []Item{
		{"x", json.RawMessage(`{"s":"open","n":3,"on":true,"who":{"name":"ann"}}`)},
		{"y", json.RawMessage(`{"s":"open","n":1,"on":false,"who":{"name":"bob"}}`)},
		{"z", json.RawMessage(`{"s":"done","n":2}`)},
	}, false, false)
	for _, c := range []struct {
		q    Query
		want string
	}{
		{Query{Where: map[string]any{"s": "open"}, Order: "n"}, "y x"},
		{Query{Order: "n", Desc: true, Limit: 2}, "x z"},
		{Query{Where: map[string]any{"on": true}}, "x"},
		{Query{Where: map[string]any{"who.name": "bob"}}, "y"},
		{Query{Where: map[string]any{"on": nil}, Order: "key"}, "z"},
		{Query{Where: map[string]any{"n": float64(2)}}, "z"},
	} {
		docs, err := s.List("c", c.q)
		if err != nil {
			t.Fatal(err)
		}
		var keys []string
		for _, d := range docs {
			keys = append(keys, d.Key)
		}
		if got := strings.Join(keys, " "); got != c.want {
			t.Errorf("%+v: %q, want %q", c.q, got, c.want)
		}
	}
	if _, err := s.List("c", Query{Order: "n; DROP TABLE docs"}); err == nil {
		t.Error("an order that is no field was taken")
	}
	if _, err := s.List("c", Query{Where: map[string]any{"x') OR 1=1 --": 1}}); err == nil {
		t.Error("a where field that is no field was taken")
	}
}

func TestStoreConcurrentWriters(t *testing.T) {
	path := filepath.Join(t.TempDir(), "p.db")
	a, err := openAt(path)
	if err != nil {
		t.Fatal(err)
	}
	b, err := openAt(path)
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for i, s := range []*Store{a, b, a, b} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := range 25 {
				v, _ := json.Marshal(map[string]int{"w": i, "j": j})
				if err := s.Write("c", []Item{{Key: string(rune('a'+i)) + string(rune('a'+j)), Value: v}}, false, false); err != nil {
					t.Error(err)
				}
			}
		}()
	}
	wg.Wait()
	docs, _ := a.List("c", Query{})
	if len(docs) != 100 {
		t.Fatalf("%d documents, want 100", len(docs))
	}
}

func TestManifest(t *testing.T) {
	dir := t.TempDir()
	write := func(id, manifest string, files ...string) {
		os.MkdirAll(filepath.Join(dir, id), 0o755)
		os.WriteFile(filepath.Join(dir, id, "plugin.json"), []byte(manifest), 0o644)
		for _, f := range files {
			os.WriteFile(filepath.Join(dir, id, f), []byte("x"), 0o644)
		}
	}
	write("good", `{"name":"Good","permissions":["sessions"],"actions":[{"id":"fetch","prompt":"go","every":15}]}`, "index.html")
	write("nopage", `{"name":"No page"}`)
	write("badperm", `{"permissions":["shell"]}`, "index.html")
	write("escape", `{"entry":"../good/index.html"}`, "index.html")
	m := load(dir, "good")
	if m.Error != "" || m.Entry != "index.html" || len(m.Places) != 2 || m.Actions[0].Name != "fetch" {
		t.Errorf("good: %+v", m)
	}
	for _, id := range []string{"nopage", "badperm", "escape"} {
		if load(dir, id).Error == "" {
			t.Errorf("%s loaded without an error", id)
		}
	}
}
