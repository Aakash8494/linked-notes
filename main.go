package main

import (
	"crypto/rand"
	"crypto/sha256"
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

var (
	idRe      = regexp.MustCompile(`^[a-f0-9]{8}$`)
	imgNameRe = regexp.MustCompile(`^[a-f0-9]{64}\.(png|jpg|gif|webp)$`)
	tagRe     = regexp.MustCompile(`<[^>]*>`)
)

const maxImageBytes = 20 << 20

type store struct {
	dir string
	mu  sync.Mutex
}

// listItem is one file in the sidebar tree. The slice order of a list is the
// display order; Parent ("" for top level) gives the nesting.
type listItem struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Parent    string `json:"parent"`
	Collapsed bool   `json:"collapsed"`
}

type indexEntry struct {
	ID        string `json:"id"`
	Parent    string `json:"parent"`
	Collapsed bool   `json:"collapsed"`
}

func (s *store) path(id string) string     { return filepath.Join(s.dir, id+".json") }
func (s *store) indexPath() string         { return filepath.Join(s.dir, "index.json") }
func (s *store) imagePath(n string) string { return filepath.Join(s.dir, "images", n) }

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

func (s *store) loadIndex() []indexEntry {
	b, err := os.ReadFile(s.indexPath())
	if err != nil {
		return nil
	}
	var idx []indexEntry
	json.Unmarshal(b, &idx)
	return idx
}

func (s *store) saveIndex(items []listItem) error {
	idx := make([]indexEntry, 0, len(items))
	for _, it := range items {
		idx = append(idx, indexEntry{ID: it.ID, Parent: it.Parent, Collapsed: it.Collapsed})
	}
	b, _ := json.Marshal(idx)
	return writeAtomic(s.indexPath(), b)
}

// fixParents drops parents that do not exist and breaks cycles, so every item
// can reach the top level.
func fixParents(items []listItem) {
	parent := map[string]string{}
	for _, it := range items {
		parent[it.ID] = it.Parent
	}
	for i := range items {
		id, p := items[i].ID, items[i].Parent
		if _, ok := parent[p]; !ok || p == id {
			items[i].Parent = ""
			parent[id] = ""
			continue
		}
		cur := p
		for steps := 0; cur != "" && steps <= len(items); steps++ {
			cur = parent[cur]
		}
		if cur != "" {
			items[i].Parent = ""
			parent[id] = ""
		}
	}
}

// list returns every file in display order. Files missing from the index (new,
// or from an older version) are appended at the top level, sorted by name.
func (s *store) list() []listItem {
	names := map[string]string{}
	var ids []string
	entries, _ := os.ReadDir(s.dir)
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		id := strings.TrimSuffix(e.Name(), ".json")
		if !idRe.MatchString(id) {
			continue
		}
		names[id] = s.readName(id)
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool {
		return strings.ToLower(names[ids[i]]) < strings.ToLower(names[ids[j]])
	})

	items := []listItem{}
	seen := map[string]bool{}
	for _, e := range s.loadIndex() {
		name, ok := names[e.ID]
		if !ok || seen[e.ID] {
			continue
		}
		seen[e.ID] = true
		items = append(items, listItem{ID: e.ID, Name: name, Parent: e.Parent, Collapsed: e.Collapsed})
	}
	for _, id := range ids {
		if !seen[id] {
			items = append(items, listItem{ID: id, Name: names[id]})
		}
	}
	fixParents(items)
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

// /api/files: GET lists files, POST creates one (optionally nested under "parent").
func (s *store) collection(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()

	switch r.Method {
	case http.MethodGet:
		writeJSON(w, s.list())
	case http.MethodPost:
		var in struct {
			Name   string `json:"name"`
			Parent string `json:"parent"`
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
		items := s.list() // the new file is last
		created := listItem{ID: id, Name: name}
		for i := range items {
			if items[i].ID == id {
				items[i].Parent = in.Parent
			}
		}
		fixParents(items)
		s.saveIndex(items)
		for _, it := range items {
			if it.ID == id {
				created = it
			}
		}
		writeJSON(w, created)
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

// /api/tree: PUT replaces the order, nesting and collapsed state of the sidebar.
func (s *store) tree(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPut {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var in []indexEntry
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&in); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	cur := s.list()
	known := map[string]listItem{}
	for _, it := range cur {
		known[it.ID] = it
	}
	items := []listItem{}
	seen := map[string]bool{}
	for _, e := range in {
		it, ok := known[e.ID]
		if !ok || seen[e.ID] {
			continue
		}
		seen[e.ID] = true
		it.Parent = e.Parent
		it.Collapsed = e.Collapsed
		items = append(items, it)
	}
	for _, it := range cur { // never drop a file the client did not mention
		if !seen[it.ID] {
			items = append(items, it)
		}
	}
	fixParents(items)
	if err := s.saveIndex(items); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, items)
}

// /api/files/{id}: GET reads, PUT writes, DELETE removes. /api/files/{id}/backlinks lists linking files.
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
		// files nested under the deleted one move up a level
		items := s.list()
		parent := ""
		for _, it := range items {
			if it.ID == id {
				parent = it.Parent
			}
		}
		kept := make([]listItem, 0, len(items))
		for _, it := range items {
			if it.ID == id {
				continue
			}
			if it.Parent == id {
				it.Parent = parent
			}
			kept = append(kept, it)
		}
		s.saveIndex(kept)
		if err := os.Remove(s.path(id)); err != nil && !os.IsNotExist(err) {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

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

// /api/images: POST stores a pasted image (content-addressed, so repeats are free)
// and returns its URL.
func (s *store) uploadImage(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	b, err := io.ReadAll(io.LimitReader(r.Body, maxImageBytes+1))
	if err != nil || len(b) == 0 || len(b) > maxImageBytes {
		http.Error(w, "bad image", http.StatusBadRequest)
		return
	}
	ext := ""
	switch http.DetectContentType(b) {
	case "image/png":
		ext = "png"
	case "image/jpeg":
		ext = "jpg"
	case "image/gif":
		ext = "gif"
	case "image/webp":
		ext = "webp"
	default:
		http.Error(w, "unsupported image type", http.StatusUnsupportedMediaType)
		return
	}
	sum := sha256.Sum256(b)
	name := hex.EncodeToString(sum[:]) + "." + ext
	if _, err := os.Stat(s.imagePath(name)); os.IsNotExist(err) {
		if err := writeAtomic(s.imagePath(name), b); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
	}
	writeJSON(w, map[string]string{"url": "/images/" + name})
}

func (s *store) serveImage(w http.ResponseWriter, r *http.Request) {
	name := strings.TrimPrefix(r.URL.Path, "/images/")
	if !imgNameRe.MatchString(name) {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	http.ServeFile(w, r, s.imagePath(name))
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

	if err := os.MkdirAll(filepath.Join(*dir, "images"), 0o755); err != nil {
		log.Fatal(err)
	}
	s := &store{dir: *dir}
	s.migrate("data.json")

	mux := http.NewServeMux()
	mux.HandleFunc("/api/files", s.collection)
	mux.HandleFunc("/api/files/", s.item)
	mux.HandleFunc("/api/tree", s.tree)
	mux.HandleFunc("/api/images", s.uploadImage)
	mux.HandleFunc("/images/", s.serveImage)

	sub, err := fs.Sub(webFS, "web")
	if err != nil {
		log.Fatal(err)
	}
	mux.Handle("/", http.FileServer(http.FS(sub)))

	log.Printf("linked-notes on http://%s (files in %s)", *addr, *dir)
	log.Fatal(http.ListenAndServe(*addr, mux))
}
