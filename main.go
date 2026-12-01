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
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

//go:embed web
var webFS embed.FS

var (
	idRe      = regexp.MustCompile(`^[a-f0-9]{8}$`)
	imgNameRe = regexp.MustCompile(`^[a-f0-9]{64}\.(png|jpg|gif|webp)$`)
	tagRe     = regexp.MustCompile(`<[^>]*>`)
)

const maxImageBytes = 20 << 20

// Version history: a version is a full copy of a file. Versions are made only when the
// text changes (never for positions, folds or widths), judged by how many characters moved.
const (
	autoChars   = 300              // text drifted this far from the newest version: save one
	deleteChars = 150              // a single save removes this much text: save the state before it
	autoEvery   = 15 * time.Minute // any text change after this long: save one
	fullKeep    = 48 * time.Hour   // automatic versions are all kept this long, then one per day
	autoKeep    = 30 * 24 * time.Hour
	markKeep    = 90 * 24 * time.Hour // delete / manual / restore / trash versions
	maxVersions = 500
)

type store struct {
	dir string
	mu  sync.Mutex
}

// listItem is one file in the sidebar tree. The slice order of a list is the
// display order; Parent ("" for top level) gives the nesting.
//
// A divider (Type "divider", Style "line" or "space") is a separator row with no file behind it.
type listItem struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Parent    string `json:"parent"`
	Collapsed bool   `json:"collapsed"`
	Type      string `json:"type,omitempty"`
	Style     string `json:"style,omitempty"`
	Kind      string `json:"kind,omitempty"` // "sheet" (grid of cells) or "transcript" (scrolling text + notes); empty for notes
}

type indexEntry struct {
	ID        string `json:"id"`
	Parent    string `json:"parent"`
	Collapsed bool   `json:"collapsed"`
	Type      string `json:"type,omitempty"`
	Style     string `json:"style,omitempty"`
}

func dividerStyle(s string) string {
	if s == "space" {
		return "space"
	}
	return "line"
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

func (s *store) readMeta(id string) (name, kind string) {
	b, err := os.ReadFile(s.path(id))
	if err != nil {
		return "", ""
	}
	var meta struct {
		Name string `json:"name"`
		Type string `json:"type"`
	}
	json.Unmarshal(b, &meta)
	if meta.Name == "" {
		meta.Name = "Untitled"
	}
	if meta.Type != "sheet" && meta.Type != "transcript" {
		meta.Type = ""
	}
	return meta.Name, meta.Type
}

func (s *store) readName(id string) string {
	name, _ := s.readMeta(id)
	return name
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
		idx = append(idx, indexEntry{ID: it.ID, Parent: it.Parent, Collapsed: it.Collapsed, Type: it.Type, Style: it.Style})
	}
	b, _ := json.Marshal(idx)
	return writeAtomic(s.indexPath(), b)
}

// fixParents drops parents that do not exist and breaks cycles, so every item
// can reach the top level.
func fixParents(items []listItem) {
	parent := map[string]string{}
	divider := map[string]bool{}
	for _, it := range items {
		parent[it.ID] = it.Parent
		if it.Type == "divider" {
			divider[it.ID] = true
		}
	}
	for i := range items {
		id, p := items[i].ID, items[i].Parent
		if _, ok := parent[p]; !ok || p == id || divider[p] {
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
	kinds := map[string]string{}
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
		names[id], kinds[id] = s.readMeta(id)
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool {
		return strings.ToLower(names[ids[i]]) < strings.ToLower(names[ids[j]])
	})

	items := []listItem{}
	seen := map[string]bool{}
	for _, e := range s.loadIndex() {
		if seen[e.ID] {
			continue
		}
		if e.Type == "divider" {
			if idRe.MatchString(e.ID) {
				seen[e.ID] = true
				items = append(items, listItem{ID: e.ID, Parent: e.Parent, Type: "divider", Style: dividerStyle(e.Style)})
			}
			continue
		}
		name, ok := names[e.ID]
		if !ok {
			continue
		}
		seen[e.ID] = true
		items = append(items, listItem{ID: e.ID, Name: name, Parent: e.Parent, Collapsed: e.Collapsed, Kind: kinds[e.ID]})
	}
	for _, id := range ids {
		if !seen[id] {
			items = append(items, listItem{ID: id, Name: names[id], Kind: kinds[id]})
		}
	}
	fixParents(items)
	return items
}

var (
	breakRe = regexp.MustCompile(`(?i)</div>|<br\s*/?>`)
	imgRe   = regexp.MustCompile(`(?i)<img\b[^>]*>`)
	ytRe    = regexp.MustCompile(`(?i)<div\b[^>]*\bdata-yt="[\w-]{11}"[^>]*>`)
	verRe   = regexp.MustCompile(`^(\d{8}-\d{6}\.\d{3})(?:-(auto|delete|manual|restore|trash))?\.json$`)
	nlRe    = regexp.MustCompile(`\n{3,}`)
)

func markupText(m string) string {
	m = ytRe.ReplaceAllString(m, "[video]")
	m = imgRe.ReplaceAllString(m, "[image]")
	m = breakRe.ReplaceAllString(m, "\n")
	m = tagRe.ReplaceAllString(m, "")
	m = html.UnescapeString(m)
	return strings.ReplaceAll(m, "\u200b", "")
}

// docText is the plain text of a file (root text, then every note), ignoring all markup,
// positions, folds and widths. Two saves with the same docText have "no text change".
func docText(raw []byte) string {
	var doc struct {
		HTML  string `json:"html"`
		Roots []struct {
			HTML string `json:"html"`
		} `json:"roots"`
		Boxes map[string]struct {
			HTML string `json:"html"`
		} `json:"boxes"`
		Sheet struct {
			Cells map[string]string `json:"cells"`
		} `json:"sheet"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return ""
	}
	text := markupText(doc.HTML)
	for _, r := range doc.Roots { // the root boxes, top to bottom
		if text != "" {
			text += "\n\n"
		}
		text += markupText(r.HTML)
	}
	ids := make([]string, 0, len(doc.Boxes))
	for id := range doc.Boxes {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		text += "\n\n--- note ---\n" + markupText(doc.Boxes[id].HTML)
	}
	return text + sheetText(doc.Sheet.Cells)
}

var cellKeyRe = regexp.MustCompile(`^(\d+):(\d+)$`)

func colLetters(c int) string {
	out := ""
	for c++; c > 0; c = (c - 1) / 26 {
		out = string(rune('A'+(c-1)%26)) + out
	}
	return out
}

// sheetText lists the non-empty cells of a spreadsheet file as "B3<TAB>text", row by row.
func sheetText(cells map[string]string) string {
	type cell struct {
		r, c int
		text string
	}
	var list []cell
	for k, h := range cells {
		m := cellKeyRe.FindStringSubmatch(k)
		if m == nil {
			continue
		}
		t := strings.TrimSpace(markupText(h))
		if t == "" {
			continue
		}
		r, _ := strconv.Atoi(m[1])
		c, _ := strconv.Atoi(m[2])
		list = append(list, cell{r, c, t})
	}
	if len(list) == 0 {
		return ""
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].r != list[j].r {
			return list[i].r < list[j].r
		}
		return list[i].c < list[j].c
	})
	var b strings.Builder
	b.WriteString("\n\n--- sheet ---\n")
	for _, x := range list {
		b.WriteString(colLetters(x.c) + strconv.Itoa(x.r+1) + "\t" + x.text + "\n")
	}
	return b.String()
}

// diffMid trims the common start and end of a and b and returns what is left of each:
// the text removed from a and the text added in b.
func diffMid(a, b string) (string, string) {
	ra, rb := []rune(a), []rune(b)
	p := 0
	for p < len(ra) && p < len(rb) && ra[p] == rb[p] {
		p++
	}
	q := 0
	for q < len(ra)-p && q < len(rb)-p && ra[len(ra)-1-q] == rb[len(rb)-1-q] {
		q++
	}
	return string(ra[p : len(ra)-q]), string(rb[p : len(rb)-q])
}

func runeLen(s string) int { return utf8.RuneCountInString(s) }

type version struct {
	Name string
	Time time.Time
	Kind string
}

type newestVersion struct {
	ok   bool
	time time.Time
	text string
}

func (s *store) histDir(id string) string { return filepath.Join(s.dir, ".history", id) }

// versions lists a file's saved versions, newest first. Files from older releases, which have
// no kind in their name, count as automatic.
func (s *store) versions(id string) []version {
	entries, _ := os.ReadDir(s.histDir(id))
	var out []version
	for _, e := range entries {
		m := verRe.FindStringSubmatch(e.Name())
		if m == nil {
			continue
		}
		t, err := time.Parse("20060102-150405.000", m[1])
		if err != nil {
			continue
		}
		kind := m[2]
		if kind == "" {
			kind = "auto"
		}
		out = append(out, version{Name: e.Name(), Time: t, Kind: kind})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Time.After(out[j].Time) })
	return out
}

func (s *store) newestVersion(id string) newestVersion {
	vs := s.versions(id)
	if len(vs) == 0 {
		return newestVersion{}
	}
	b, err := os.ReadFile(filepath.Join(s.histDir(id), vs[0].Name))
	if err != nil {
		return newestVersion{}
	}
	return newestVersion{ok: true, time: vs[0].Time, text: docText(b)}
}

func (s *store) saveVersion(id string, doc []byte, kind string) {
	dir := s.histDir(id)
	if os.MkdirAll(dir, 0o755) != nil {
		return
	}
	t := time.Now().UTC()
	for i := 0; i < 50; i++ {
		name := t.Format("20060102-150405.000") + "-" + kind + ".json"
		path := filepath.Join(dir, name)
		if _, err := os.Stat(path); os.IsNotExist(err) {
			if writeAtomic(path, doc) == nil {
				s.prune(id)
			}
			return
		}
		t = t.Add(time.Millisecond)
	}
}

// prune applies the retention rule: automatic versions are all kept for 48 hours, then one per
// day for 30 days; delete / manual / restore / trash versions are kept for 90 days; at most
// maxVersions overall (oldest automatic ones go first).
func (s *store) prune(id string) {
	now := time.Now().UTC()
	seenDay := map[string]bool{}
	var autos []version
	kept := 0
	for _, v := range s.versions(id) { // newest first
		age := now.Sub(v.Time)
		drop := false
		if v.Kind == "auto" {
			switch {
			case age < fullKeep:
			case age > autoKeep:
				drop = true
			default:
				day := v.Time.Format("20060102")
				if seenDay[day] {
					drop = true
				}
				seenDay[day] = true
			}
		} else if age > markKeep {
			drop = true
		}
		if drop {
			os.Remove(filepath.Join(s.histDir(id), v.Name))
			continue
		}
		kept++
		if v.Kind == "auto" {
			autos = append(autos, v)
		}
	}
	for i := len(autos) - 1; kept > maxVersions && i >= 0; i-- {
		os.Remove(filepath.Join(s.histDir(id), autos[i].Name))
		kept--
	}
}

// autoVersion runs before a save overwrites a file. prev is the file as it is on disk now.
// It stores prev as a version when the save is about to remove a lot of text that no version
// has yet, or when enough new text (or enough time) has built up since the newest version. A save that changes only
// positions, folds or widths never creates a version.
func (s *store) autoVersion(id string, prev []byte, newText string) {
	prevText := docText(prev)
	if strings.TrimSpace(prevText) == "" || prevText == newText {
		return
	}
	newest := s.newestVersion(id)
	if newest.ok && newest.text == prevText {
		return // this exact text is already saved
	}
	kind := ""
	removed, _ := diffMid(prevText, newText)
	if runeLen(removed) >= deleteChars && !strings.Contains(newest.text, removed) {
		kind = "delete" // text only the live file has is about to go: keep it
	} else {
		_, unsaved := diffMid(newest.text, prevText) // text the live file has that no version has
		if runeLen(unsaved) >= autoChars || (newest.ok && time.Since(newest.time) >= autoEvery) {
			kind = "auto"
		}
	}
	if kind != "" {
		s.saveVersion(id, prev, kind)
	}
}

type versionInfo struct {
	Name    string `json:"name"`
	Time    string `json:"time"`
	Kind    string `json:"kind"`
	Added   int    `json:"added"`
	Removed int    `json:"removed"`
	Preview string `json:"preview"`
}

func preview(removed, added string) string {
	src, prefix := strings.TrimSpace(removed), ""
	if src == "" {
		src, prefix = strings.TrimSpace(added), "+ "
	}
	src = strings.Join(strings.Fields(src), " ")
	if r := []rune(src); len(r) > 140 {
		src = string(r[:140]) + "…"
	}
	return prefix + src
}

// versionList describes each version by what changed after it (compared with the version that
// came next, or the live file for the newest): that is where lost text shows up.
func (s *store) versionList(id string) []versionInfo {
	live, _ := os.ReadFile(s.path(id))
	newer := docText(live)
	out := []versionInfo{}
	for _, v := range s.versions(id) {
		raw, err := os.ReadFile(filepath.Join(s.histDir(id), v.Name))
		if err != nil {
			continue
		}
		text := docText(raw)
		removed, added := diffMid(text, newer)
		out = append(out, versionInfo{
			Name: v.Name, Time: v.Time.Format(time.RFC3339), Kind: v.Kind,
			Added: runeLen(added), Removed: runeLen(removed), Preview: preview(removed, added),
		})
		newer = text
	}
	return out
}

// restore puts a version back as the live file, after saving what is open now as a version.
func (s *store) restore(w http.ResponseWriter, r *http.Request, id string) {
	var in struct {
		Name string `json:"name"`
	}
	if json.NewDecoder(io.LimitReader(r.Body, 1<<12)).Decode(&in) != nil || !verRe.MatchString(in.Name) {
		http.Error(w, "bad version", http.StatusBadRequest)
		return
	}
	raw, err := os.ReadFile(filepath.Join(s.histDir(id), in.Name))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	var doc map[string]json.RawMessage
	if json.Unmarshal(raw, &doc) != nil {
		http.Error(w, "unreadable version", http.StatusInternalServerError)
		return
	}
	if cur, err := os.ReadFile(s.path(id)); err == nil {
		curText := docText(cur)
		newest := s.newestVersion(id)
		if strings.TrimSpace(curText) != "" && (!newest.ok || newest.text != curText) {
			s.saveVersion(id, cur, "restore")
		}
	}
	doc["name"], _ = json.Marshal(s.readName(id)) // keep the file's current name
	out, _ := json.Marshal(doc)
	if err := writeAtomic(s.path(id), out); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.WriteHeader(http.StatusNoContent)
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
			Kind   string `json:"kind"`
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
		fresh := map[string]any{"name": name, "html": "", "boxes": map[string]any{}}
		if in.Kind == "sheet" {
			fresh = map[string]any{"name": name, "type": "sheet", "sheet": map[string]any{
				"rows": 30, "cols": 10, "cells": map[string]any{}, "links": []any{}, "colMult": map[string]any{},
			}}
		}
		if in.Kind == "transcript" {
			fresh = map[string]any{"name": name, "type": "transcript", "html": "", "roots": []any{}, "boxes": map[string]any{}, "cols": map[string]any{}}
		}
		b, _ := json.Marshal(fresh)
		if err := writeAtomic(s.path(id), b); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		items := s.list() // the new file is last
		created := listItem{ID: id, Name: name, Kind: in.Kind}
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
		if it.Type != "divider" {
			known[it.ID] = it
		}
	}
	items := []listItem{}
	seen := map[string]bool{}
	for _, e := range in {
		if seen[e.ID] {
			continue
		}
		if e.Type == "divider" { // dividers exist only in the tree: add by naming, delete by omitting
			if idRe.MatchString(e.ID) {
				seen[e.ID] = true
				items = append(items, listItem{ID: e.ID, Parent: e.Parent, Type: "divider", Style: dividerStyle(e.Style)})
			}
			continue
		}
		it, ok := known[e.ID]
		if !ok {
			continue
		}
		seen[e.ID] = true
		it.Parent = e.Parent
		it.Collapsed = e.Collapsed
		items = append(items, it)
	}
	for _, it := range cur { // never drop a file the client did not mention
		if it.Type != "divider" && !seen[it.ID] {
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
	parts := strings.Split(rest, "/")
	id := parts[0]
	if !idRe.MatchString(id) {
		http.NotFound(w, r)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	if len(parts) > 1 {
		switch {
		case len(parts) == 2 && parts[1] == "backlinks" && r.Method == http.MethodGet:
			writeJSON(w, s.backlinks(id))
		case len(parts) == 2 && parts[1] == "versions" && r.Method == http.MethodGet:
			writeJSON(w, s.versionList(id))
		case len(parts) == 3 && parts[1] == "versions" && r.Method == http.MethodGet && verRe.MatchString(parts[2]):
			raw, err := os.ReadFile(filepath.Join(s.histDir(id), parts[2]))
			if err != nil {
				http.NotFound(w, r)
				return
			}
			writeJSON(w, map[string]string{"text": strings.TrimSpace(nlRe.ReplaceAllString(docText(raw), "\n\n"))})
		case len(parts) == 2 && parts[1] == "restore" && r.Method == http.MethodPost:
			s.restore(w, r, id)
		default:
			http.NotFound(w, r)
		}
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
		newText := docText(b)
		if prev, err := os.ReadFile(s.path(id)); err == nil {
			s.autoVersion(id, prev, newText)
		}
		if err := writeAtomic(s.path(id), b); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		if r.URL.Query().Get("manual") == "1" {
			// Cmd/Ctrl+S: save a version of this exact text, unless it is already the newest one
			result := "unchanged"
			if newest := s.newestVersion(id); strings.TrimSpace(newText) != "" && (!newest.ok || newest.text != newText) {
				s.saveVersion(id, b, "manual")
				result = "created"
			}
			writeJSON(w, map[string]string{"version": result})
			return
		}
		w.WriteHeader(http.StatusNoContent)
	case http.MethodDelete:
		if prev, err := os.ReadFile(s.path(id)); err == nil {
			s.saveVersion(id, prev, "trash")
		}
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
		if it.ID == id || it.Type == "divider" {
			continue
		}
		b, err := os.ReadFile(s.path(it.ID))
		if err != nil {
			continue
		}
		var doc struct {
			HTML  string `json:"html"`
			Roots []struct {
				HTML string `json:"html"`
			} `json:"roots"`
			Boxes map[string]struct {
				HTML string `json:"html"`
			} `json:"boxes"`
		}
		if json.Unmarshal(b, &doc) != nil {
			continue
		}
		found := hasLink(doc.HTML, needle)
		for _, r := range doc.Roots {
			if found {
				break
			}
			found = hasLink(r.HTML, needle)
		}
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

// defaultDataDir: notes live in "notes" next to a built program, or in "notes" in the current
// folder when started with `go run .` (whose temporary binary is not a good place for data).
func defaultDataDir() string {
	if exe, err := os.Executable(); err == nil {
		dir := filepath.Dir(exe)
		if !strings.Contains(dir, "go-build") { // `go run` builds into a go-build temp folder
			return filepath.Join(dir, "notes")
		}
	}
	return "notes"
}

const appName = "linked-notes"

// alreadyRunning reports whether a linked-notes server answers on addr.
func alreadyRunning(addr string) bool {
	c := http.Client{Timeout: 700 * time.Millisecond}
	resp, err := c.Get("http://" + addr + "/api/ping")
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 64))
	return strings.TrimSpace(string(b)) == appName
}

// listen binds addr; unless the address was given explicitly it falls back to the next free ports.
func listen(addr string, explicit bool) (net.Listener, error) {
	ln, err := net.Listen("tcp", addr)
	if err == nil || explicit {
		return ln, err
	}
	host, portStr, _ := net.SplitHostPort(addr)
	port, _ := strconv.Atoi(portStr)
	for p := port + 1; p < port+20; p++ {
		if l, e := net.Listen("tcp", net.JoinHostPort(host, strconv.Itoa(p))); e == nil {
			return l, nil
		}
	}
	return nil, err
}

// openBrowser opens url in the default browser, or with app set in a bare app window
// (Chrome, Edge, Brave or Chromium in --app mode) when one is installed.
func openBrowser(url string, app bool) {
	if app && openAppWindow(url) {
		return
	}
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", url)
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	default:
		cmd = exec.Command("xdg-open", url)
	}
	if err := cmd.Start(); err != nil {
		log.Printf("open %s in your browser", url)
	}
}

func openAppWindow(url string) bool {
	arg := "--app=" + url
	switch runtime.GOOS {
	case "darwin":
		for _, name := range []string{"Google Chrome", "Microsoft Edge", "Brave Browser", "Chromium"} {
			if _, err := os.Stat("/Applications/" + name + ".app"); err == nil {
				return exec.Command("open", "-na", name, "--args", arg).Start() == nil
			}
		}
	case "windows":
		for _, base := range []string{os.Getenv("ProgramFiles"), os.Getenv("ProgramFiles(x86)"), os.Getenv("LocalAppData")} {
			if base == "" {
				continue
			}
			for _, rel := range []string{`Google\Chrome\Application\chrome.exe`, `Microsoft\Edge\Application\msedge.exe`, `BraveSoftware\Brave-Browser\Application\brave.exe`} {
				exe := filepath.Join(base, rel)
				if _, err := os.Stat(exe); err == nil {
					return exec.Command(exe, arg).Start() == nil
				}
			}
		}
	default:
		for _, name := range []string{"google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"} {
			if path, err := exec.LookPath(name); err == nil {
				return exec.Command(path, arg).Start() == nil
			}
		}
	}
	return false
}

func main() {
	addr := flag.String("addr", "127.0.0.1:8080", "listen address (if busy and not set, the next free port is used)")
	dir := flag.String("data", defaultDataDir(), "directory for note files")
	open := flag.Bool("open", true, "open the app in your browser when it starts")
	app := flag.Bool("app", false, "open it in a bare app window (Chrome, Edge, Brave or Chromium) instead of a browser tab")
	flag.Parse()
	explicit := map[string]bool{}
	flag.Visit(func(f *flag.Flag) { explicit[f.Name] = true })

	// a second copy would write the same files: just open the one that is already running
	if !explicit["addr"] && alreadyRunning(*addr) {
		log.Printf("%s is already running at http://%s", appName, *addr)
		if *open {
			openBrowser("http://"+*addr, *app)
		}
		return
	}

	if err := os.MkdirAll(filepath.Join(*dir, "images"), 0o755); err != nil {
		log.Fatal(err)
	}
	s := &store{dir: *dir}
	s.migrate("data.json")

	mux := http.NewServeMux()
	mux.HandleFunc("/api/ping", func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, appName) })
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

	ln, err := listen(*addr, explicit["addr"])
	if err != nil {
		log.Fatal(err)
	}
	url := "http://" + ln.Addr().String()
	abs, _ := filepath.Abs(*dir)
	log.Printf("%s running at %s (notes in %s)", appName, url, abs)
	if *open {
		go openBrowser(url, *app)
	}
	log.Fatal(http.Serve(ln, mux))
}
