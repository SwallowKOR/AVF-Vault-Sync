package main

import (
	"embed"
	"net/http"
)

//go:embed webassets
var webAssets embed.FS

func webHandler(syncService http.Handler) http.Handler {
	mux := http.NewServeMux()
	mux.Handle("/rpc", syncService)
	mux.Handle("/console/session", syncService)
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/manage/", http.StatusTemporaryRedirect)
	})
	mux.HandleFunc("GET /manage/{$}", func(w http.ResponseWriter, r *http.Request) {
		page, err := webAssets.ReadFile("webassets/index.html")
		if err != nil {
			http.Error(w, "Build the offline management page with node web/build.mjs before compiling this server.", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy", "frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'")
		if r.Method != http.MethodHead {
			_, _ = w.Write(page)
		}
	})
	return mux
}
