package server

import (
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"dv/internal/gitx"
)

// Any file downloads, one too large to show included, and never as a type the
// browser would render.
func TestDownload(t *testing.T) {
	dir := t.TempDir()
	body := strings.Repeat("<script>x</script>\n", 1<<16)
	if err := os.MkdirAll(filepath.Join(dir, "data"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "data", "big page.html"), []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	repo, err := gitx.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{repo: repo}

	w := httptest.NewRecorder()
	s.handleDownload(w, httptest.NewRequest("GET", "/api/download?path=data/big+page.html", nil))
	if w.Code != 200 || w.Body.String() != body {
		t.Fatalf("%d, %d bytes", w.Code, w.Body.Len())
	}
	if ct := w.Header().Get("Content-Type"); ct != "application/octet-stream" {
		t.Errorf("type %s", ct)
	}
	if cd := w.Header().Get("Content-Disposition"); cd != `attachment; filename="big page.html"` {
		t.Errorf("disposition %s", cd)
	}

	for path, want := range map[string]int{"../outside": 400, "data/gone": 404, "data": 404} {
		w := httptest.NewRecorder()
		s.handleDownload(w, httptest.NewRequest("GET", "/api/download?path="+path, nil))
		if w.Code != want {
			t.Errorf("%s: %d, want %d", path, w.Code, want)
		}
	}
}
