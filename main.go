package main

import (
	"crypto/rand"
	"embed"
	"encoding/hex"
	"encoding/json"
	"flag"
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
	id := strings.TrimPrefix(r.URL.Path, "/api/files/")
	if !idRe.MatchString(id) {
		http.NotFound(w, r)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()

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
		if err := writeAtomic(s.path(id), b); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	case http.MethodDelete:
		if err := os.Remove(s.path(id)); err != nil && !os.IsNotExist(err) {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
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
