package main

import (
	"crypto/rand"
	"embed"
	"encoding/hex"
	"encoding/json"
	"flag"
	"html"
	"io"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

//go:embed web
var webFS embed.FS

var idRe = regexp.MustCompile(`^[a-f0-9]{8}$`)

type store struct {
	dir string
	mu  sync.Mutex
}

type listItem struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

func (s *store) path(id string) string { return filepath.Join(s.dir, id+".json") }

func writeAtomic(path string, b []byte) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(v)
}

func newID() string {
	b := make([]byte, 4)
	rand.Read(b)
	return hex.EncodeToString(b)
}

func (s *store) readName(id string) string {
	b, err := os.ReadFile(s.path(id))
	if err != nil {
		return ""
	}
	var meta struct {
		Name string `json:"name"`
	}
	json.Unmarshal(b, &meta)
	if meta.Name == "" {
		return "Untitled"
	}
	return meta.Name
}

func (s *store) list() []listItem {
	items := []listItem{}
	entries, _ := os.ReadDir(s.dir)
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		id := strings.TrimSuffix(e.Name(), ".json")
		if !idRe.MatchString(id) {
			continue
		}
		items = append(items, listItem{ID: id, Name: s.readName(id)})
	}
	sort.Slice(items, func(i, j int) bool {
		return strings.ToLower(items[i].Name) < strings.ToLower(items[j].Name)
	})
	return items
}

// snapshot copies the current file into notes/.history/<id>/ before it is overwritten
// or deleted. At most one copy per 20 seconds, unless force is set (big shrink, delete).
// The newest 100 copies are kept.
func (s *store) snapshot(id string, force bool) {
	old, err := os.ReadFile(s.path(id))
	if err != nil {
		return
	}
	dir := filepath.Join(s.dir, ".history", id)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return
	}
	entries, _ := os.ReadDir(dir)
	if n := len(entries); n > 0 && !force {
		if info, err := entries[n-1].Info(); err == nil && time.Since(info.ModTime()) < 20*time.Second {
			return
		}
	}
	name := time.Now().UTC().Format("20060102-150405.000") + ".json"
	if writeAtomic(filepath.Join(dir, name), old) != nil {
		return
	}
	entries, _ = os.ReadDir(dir)
	for len(entries) > 100 {
		os.Remove(filepath.Join(dir, entries[0].Name()))
		entries = entries[1:]
	}
}

// /api/files: GET lists files, POST creates one.
func (s *store) collection(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()

	switch r.Method {
	case http.MethodGet:
		writeJSON(w, s.list())
	case http.MethodPost:
		var in struct {
			Name string `json:"name"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&in); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		name := strings.TrimSpace(in.Name)
		if name == "" {
			name = "Untitled"
		}
		id := newID()
		b, _ := json.Marshal(map[string]any{"name": name, "html": "", "boxes": map[string]any{}})
		if err := writeAtomic(s.path(id), b); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		writeJSON(w, listItem{ID: id, Name: name})
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

// /api/files/{id}: GET reads, PUT writes, DELETE removes.
func (s *store) item(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/api/files/")
	parts := strings.SplitN(rest, "/", 2)
	id := parts[0]
	if !idRe.MatchString(id) {
		http.NotFound(w, r)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	if len(parts) == 2 {
		if parts[1] == "backlinks" && r.Method == http.MethodGet {
			writeJSON(w, s.backlinks(id))
			return
		}
		http.NotFound(w, r)
		return
	}

	switch r.Method {
	case http.MethodGet:
		b, err := os.ReadFile(s.path(id))
		if os.IsNotExist(err) {
			http.NotFound(w, r)
			return
		}
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Write(b)
	case http.MethodPut:
		b, err := io.ReadAll(io.LimitReader(r.Body, 8<<20))
		if err != nil || !json.Valid(b) {
			http.Error(w, "invalid body", http.StatusBadRequest)
			return
		}
		prev, _ := os.ReadFile(s.path(id))
		shrank := len(prev) > 200 && len(b)*10 < len(prev)*7
		s.snapshot(id, shrank)
		if err := writeAtomic(s.path(id), b); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	case http.MethodDelete:
		s.snapshot(id, true)
		if err := os.Remove(s.path(id)); err != nil && !os.IsNotExist(err) {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

var tagRe = regexp.MustCompile(`<[^>]*>`)

// hasLink reports whether markup contains the wiki link `needle` (already lower-cased, e.g. "[[plan]]").
func hasLink(markup, needle string) bool {
	text := html.UnescapeString(tagRe.ReplaceAllString(markup, ""))
	text = strings.ToLower(strings.ReplaceAll(text, "\u200b", ""))
	return strings.Contains(text, needle)
}

// backlinks lists the other files that contain a [[name]] link to file id.
func (s *store) backlinks(id string) []listItem {
	out := []listItem{}
	name := strings.ToLower(strings.TrimSpace(s.readName(id)))
	if name == "" {
		return out
	}
	needle := "[[" + name + "]]"
	for _, it := range s.list() {
		if it.ID == id {
			continue
		}
		b, err := os.ReadFile(s.path(it.ID))
		if err != nil {
			continue
		}
		var doc struct {
			HTML  string `json:"html"`
			Boxes map[string]struct {
				HTML string `json:"html"`
			} `json:"boxes"`
		}
		if json.Unmarshal(b, &doc) != nil {
			continue
		}
		found := hasLink(doc.HTML, needle)
		for _, box := range doc.Boxes {
			if found {
				break
			}
			found = hasLink(box.HTML, needle)
		}
		if found {
			out = append(out, it)
		}
	}
	return out
}

// migrate imports the single-note data.json from earlier versions as "Untitled".
func (s *store) migrate(legacy string) {
	if len(s.list()) > 0 {
		return
	}
	b, err := os.ReadFile(legacy)
	if err != nil {
		return
	}
	var doc map[string]json.RawMessage
	if json.Unmarshal(b, &doc) != nil {
		return
	}
	doc["name"], _ = json.Marshal("Untitled")
	out, _ := json.Marshal(doc)
	if writeAtomic(s.path(newID()), out) == nil {
		log.Printf("imported %s", legacy)
	}
}

func main() {
	addr := flag.String("addr", "127.0.0.1:8080", "listen address")
	dir := flag.String("data", "notes", "directory for note files")
	flag.Parse()

	if err := os.MkdirAll(*dir, 0o755); err != nil {
		log.Fatal(err)
	}
	s := &store{dir: *dir}
	s.migrate("data.json")

	mux := http.NewServeMux()
	mux.HandleFunc("/api/files", s.collection)
	mux.HandleFunc("/api/files/", s.item)

	sub, err := fs.Sub(webFS, "web")
	if err != nil {
		log.Fatal(err)
	}
	mux.Handle("/", http.FileServer(http.FS(sub)))

	log.Printf("linked-notes on http://%s (files in %s)", *addr, *dir)
	log.Fatal(http.ListenAndServe(*addr, mux))
}
