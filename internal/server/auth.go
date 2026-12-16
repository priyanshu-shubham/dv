package server

import (
	"crypto/sha256"
	"crypto/subtle"
	"net/http"
	"strings"

	"dv/internal/store"
)

// RequireKey lets through only requests that carry key as the password of
// HTTP basic auth, which a browser asks the reader for once, any user name
// going; or the local token, from dv itself.
func RequireKey(h http.Handler, key, local string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, password, _ := r.BasicAuth()
		if same(password, key) || local != "" && same(r.Header.Get(store.LocalHeader), local) || publicAsset(r) {
			h.ServeHTTP(w, r)
			return
		}
		w.Header().Set("WWW-Authenticate", `Basic realm="dv", charset="UTF-8"`)
		http.Error(w, "dv asks for its key", http.StatusUnauthorized)
	})
}

// publicAsset is a font of dv's bundle or the plugin kit. A plugin's frame,
// of an origin of its own, fetches fonts without the key, as browsers send
// none with a cross-origin font; they are dv's own code, the same for everyone.
func publicAsset(r *http.Request) bool {
	if r.Method != http.MethodGet && r.Method != http.MethodHead || r.URL.Path == "" {
		return false
	}
	p := r.URL.Path
	if i := strings.Index(p[1:], "/"); i >= 0 && !strings.HasPrefix(p, "/static/") && !strings.HasPrefix(p, "/plugin-kit/") {
		p = p[i+1:] // a hub folder's /<slug>/static/...
	}
	return strings.HasPrefix(p, "/plugin-kit/") || strings.HasPrefix(p, "/static/") && strings.HasSuffix(p, ".woff2")
}

// SameOrigin turns away a browser's request for the API made from a page of
// another site, or from a sandboxed frame - a plugin's - whose origin is its
// own: those reach dv only through the page hosting them. Requests from no
// browser carry neither header and pass.
func SameOrigin(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		api := strings.HasPrefix(r.URL.Path, "/api/") || strings.Contains(r.URL.Path, "/api/")
		if api && (r.Header.Get("Sec-Fetch-Site") == "cross-site" || r.Header.Get("Origin") == "null") {
			http.Error(w, "dv's API answers its own pages", http.StatusForbidden)
			return
		}
		h.ServeHTTP(w, r)
	})
}

// same compares in a time that says nothing of either, their lengths included.
func same(a, b string) bool {
	x, y := sha256.Sum256([]byte(a)), sha256.Sum256([]byte(b))
	return subtle.ConstantTimeCompare(x[:], y[:]) == 1
}
