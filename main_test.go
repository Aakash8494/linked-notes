package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func doc(html string, boxes map[string]string) []byte {
	bx := map[string]map[string]any{}
	for id, h := range boxes {
		bx[id] = map[string]any{"off": 0, "html": h, "y": 12.5, "col": 1}
	}
	b, _ := json.Marshal(map[string]any{"name": "T", "html": html, "boxes": bx})
	return b
}

func newTestStore(t *testing.T) (*store, string) {
	dir := t.TempDir()
	os.MkdirAll(filepath.Join(dir, "images"), 0o755)
	s := &store{dir: dir}
	id := "aaaa0001"
	os.WriteFile(s.path(id), doc("", nil), 0o644)
	return s, id
}

// put mimics a PUT: version rules first, then overwrite.
func put(s *store, id string, d []byte) {
	if prev, err := os.ReadFile(s.path(id)); err == nil {
		s.autoVersion(id, prev, docText(d))
	}
	os.WriteFile(s.path(id), d, 0o644)
}

func kinds(s *store, id string) string {
	var k []string
	for _, v := range s.versions(id) {
		k = append(k, v.Kind)
	}
	return strings.Join(k, ",")
}

func TestDocTextIgnoresMarkupAndPositions(t *testing.T) {
	a := docText(doc(`<div>Hello <span class="link" data-id="n1">world</span></div>`, map[string]string{"n1": "note"}))
	b := docText(doc(`<div class="fold-hidden" data-folded="1">Hello <span class="link" data-id="n1" style="color:red">world</span></div>`, map[string]string{"n1": "note"}))
	if a != b {
		t.Fatalf("markup changed the text fingerprint:\n%q\n%q", a, b)
	}
	if !strings.Contains(a, "note") || !strings.Contains(a, "Hello world") {
		t.Fatalf("unexpected text %q", a)
	}
}

func TestDiffMid(t *testing.T) {
	rem, add := diffMid("hello big world", "hello world")
	if rem != "big " || add != "" {
		t.Fatalf("got %q %q", rem, add)
	}
	rem, add = diffMid("abc", "axc")
	if rem != "b" || add != "x" {
		t.Fatalf("got %q %q", rem, add)
	}
}

func TestPositionsAndSmallEditsMakeNoVersion(t *testing.T) {
	s, id := newTestStore(t)
	base := strings.Repeat("a", 100)
	put(s, id, doc("<div>"+base+"</div>", map[string]string{"n1": "x"}))
	// move the note, fold, change widths: text is identical
	moved := doc("<div>"+base+"</div>", map[string]string{"n1": "x"})
	put(s, id, moved)
	put(s, id, moved)
	// typing a few words
	put(s, id, doc("<div>"+base+" more words</div>", map[string]string{"n1": "x"}))
	put(s, id, doc("<div>"+base+" more words and more</div>", map[string]string{"n1": "x"}))
	if got := kinds(s, id); got != "" {
		t.Fatalf("expected no versions, got %q", got)
	}
}

func TestBigDeleteSavesTheStateBefore(t *testing.T) {
	s, id := newTestStore(t)
	text := strings.Repeat("important sentence. ", 40) // 800 chars
	put(s, id, doc("<div>"+text+"</div>", nil))
	put(s, id, doc("<div>short</div>", nil)) // deletes ~800 chars
	vs := s.versions(id)
	if len(vs) != 1 || vs[0].Kind != "delete" {
		t.Fatalf("expected one delete version, got %q", kinds(s, id))
	}
	raw, _ := os.ReadFile(filepath.Join(s.histDir(id), vs[0].Name))
	if !strings.Contains(docText(raw), "important sentence.") {
		t.Fatal("the version does not contain the deleted text")
	}
	// the lost text shows in the list as removed
	list := s.versionList(id)
	if len(list) != 1 || list[0].Removed < 700 || !strings.HasPrefix(list[0].Preview, "important") {
		t.Fatalf("bad list: %+v", list)
	}
	// deleting again from the same (already saved) text must not add a duplicate
	put(s, id, doc("<div>short again</div>", nil))
	if len(s.versions(id)) != 1 {
		t.Fatalf("duplicate version: %q", kinds(s, id))
	}
}

func TestGrowthMakesVersionEvery300Chars(t *testing.T) {
	s, id := newTestStore(t)
	text := ""
	for i := 0; i < 20; i++ { // 20 saves of +50 chars = 1000 chars
		text += strings.Repeat("w", 49) + " "
		put(s, id, doc("<div>"+text+"</div>", nil))
	}
	n := len(s.versions(id))
	if n < 2 || n > 4 {
		t.Fatalf("expected a few versions for 1000 typed chars, got %d", n)
	}
}

func TestPruneRetention(t *testing.T) {
	s, id := newTestStore(t)
	dir := s.histDir(id)
	os.MkdirAll(dir, 0o755)
	now := time.Now().UTC()
	mk := func(age time.Duration, kind string) {
		name := now.Add(-age).Format("20060102-150405.000") + "-" + kind + ".json"
		os.WriteFile(filepath.Join(dir, name), doc("<div>x</div>", nil), 0o644)
	}
	mk(1*time.Hour, "auto")
	mk(2*time.Hour, "auto")              // both kept: under 48h
	mk(72*time.Hour, "auto")             // day A
	mk(72*time.Hour+time.Minute, "auto") // same day (or neighbour), thinned
	mk(10*24*time.Hour, "auto")          // kept (one per day)
	mk(40*24*time.Hour, "auto")          // too old: dropped
	mk(40*24*time.Hour, "manual")        // kept: manual lasts 90 days
	mk(100*24*time.Hour, "delete")       // dropped
	s.prune(id)
	var autos, others int
	for _, v := range s.versions(id) {
		if v.Kind == "auto" {
			autos++
		} else {
			others++
		}
	}
	if others != 1 {
		t.Fatalf("manual/delete: want 1 kept, got %d", others)
	}
	if autos < 4 || autos > 5 {
		t.Fatalf("auto kept: want 4 or 5 (two recent, one or two from the 3-day-old day, one from 10 days), got %d", autos)
	}
}

func TestRestoreKeepsCurrentAsVersion(t *testing.T) {
	s, id := newTestStore(t)
	old := doc("<div>"+strings.Repeat("old text ", 60)+"</div>", nil)
	put(s, id, old)
	put(s, id, doc("<div>new</div>", nil)) // creates a delete version of the old text
	v := s.versions(id)[0]
	// simulate restore logic the handler uses
	raw, _ := os.ReadFile(filepath.Join(s.histDir(id), v.Name))
	cur, _ := os.ReadFile(s.path(id))
	newest := s.newestVersion(id)
	if docText(cur) == newest.text {
		t.Fatal("test setup: current should differ from newest version")
	}
	s.saveVersion(id, cur, "restore")
	os.WriteFile(s.path(id), raw, 0o644)
	if !strings.Contains(docText(mustRead(t, s.path(id))), "old text") {
		t.Fatal("restore did not bring the text back")
	}
	if !strings.Contains(kinds(s, id), "restore") {
		t.Fatalf("current state was not kept: %q", kinds(s, id))
	}
}

func mustRead(t *testing.T, p string) []byte {
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func putTree(t *testing.T, s *store, body string) []listItem {
	req := httptest.NewRequest(http.MethodPut, "/api/tree", strings.NewReader(body))
	rec := httptest.NewRecorder()
	s.tree(rec, req)
	if rec.Code != 200 {
		t.Fatalf("tree PUT: %d %s", rec.Code, rec.Body.String())
	}
	var items []listItem
	json.Unmarshal(rec.Body.Bytes(), &items)
	return items
}

func TestDividersInTheTree(t *testing.T) {
	s, a := newTestStore(t)
	b := "bbbb0002"
	os.WriteFile(s.path(b), doc("", nil), 0o644)
	// two files and a divider between them (client-made id), plus a bad one
	items := putTree(t, s, `[{"id":"`+a+`","parent":""},{"id":"dddd0001","parent":"","type":"divider","style":"space"},{"id":"`+b+`","parent":""},{"id":"nothex!!","type":"divider"}]`)
	if len(items) != 3 || items[1].Type != "divider" || items[1].Style != "space" || items[2].ID != b {
		t.Fatalf("unexpected tree: %+v", items)
	}
	// the divider survives a reload from disk
	again := s.list()
	if len(again) != 3 || again[1].Type != "divider" {
		t.Fatalf("divider lost on reload: %+v", again)
	}
	// a divider cannot be a parent: files put under it go to the top level
	items = putTree(t, s, `[{"id":"`+a+`","parent":"dddd0001"},{"id":"dddd0001","parent":"","type":"divider"},{"id":"`+b+`","parent":""}]`)
	if items[0].Parent != "" || items[1].Style != "line" {
		t.Fatalf("divider became a parent or lost its default style: %+v", items)
	}
	// leaving the divider out deletes it; files are never dropped
	items = putTree(t, s, `[{"id":"`+b+`","parent":""}]`)
	if len(items) != 2 {
		t.Fatalf("want 2 files and no divider, got %+v", items)
	}
	for _, it := range items {
		if it.Type == "divider" {
			t.Fatalf("divider still there: %+v", items)
		}
	}
}

func TestDividersAreNotBacklinkSources(t *testing.T) {
	s, a := newTestStore(t)
	putTree(t, s, `[{"id":"`+a+`","parent":""},{"id":"dddd0001","parent":"","type":"divider"}]`)
	if got := s.backlinks(a); len(got) != 0 {
		t.Fatalf("unexpected backlinks %+v", got)
	}
}

func sheetDoc(cells map[string]string, extra map[string]any) []byte {
	sheet := map[string]any{"rows": 30, "cols": 10, "cells": cells, "links": []any{}, "colMult": map[string]any{}}
	for k, v := range extra {
		sheet[k] = v
	}
	b, _ := json.Marshal(map[string]any{"name": "S", "type": "sheet", "sheet": sheet})
	return b
}

func TestSheetTextAndVersions(t *testing.T) {
	a := docText(sheetDoc(map[string]string{"1:1": "hello <span class=\"slink\" data-l=\"x\">world</span>", "0:0": "top left", "2:27": "far"}, nil))
	if !strings.Contains(a, "A1\ttop left") || !strings.Contains(a, "B2\thello world") || !strings.Contains(a, "AB3\tfar") {
		t.Fatalf("unexpected sheet text: %q", a)
	}
	// links, widths and extra rows change nothing about the text
	b := docText(sheetDoc(map[string]string{"1:1": "hello world", "0:0": "top left", "2:27": "far"}, map[string]any{"rows": 50, "colMult": map[string]any{"0": 3}, "links": []any{map[string]any{"id": "x"}}}))
	if a != b {
		t.Fatalf("layout/link-only change altered the text:\n%q\n%q", a, b)
	}
	// big deletion in a sheet is protected like in notes
	s, id := newTestStore(t)
	big := map[string]string{}
	for i := 0; i < 40; i++ {
		big[strconv.Itoa(i)+":0"] = strings.Repeat("data ", 10)
	}
	os.WriteFile(s.path(id), sheetDoc(big, nil), 0o644)
	prev, _ := os.ReadFile(s.path(id))
	empty := sheetDoc(map[string]string{"0:0": "x"}, nil)
	s.autoVersion(id, prev, docText(empty))
	if len(s.versions(id)) != 1 {
		t.Fatalf("expected a delete version for the sheet, got %q", kinds(s, id))
	}
}

func TestSheetKindInList(t *testing.T) {
	s, a := newTestStore(t)
	b := "bbbb0002"
	os.WriteFile(s.path(b), sheetDoc(nil, nil), 0o644)
	items := s.list()
	var kindA, kindB string
	for _, it := range items {
		if it.ID == a {
			kindA = it.Kind
		}
		if it.ID == b {
			kindB = it.Kind
		}
	}
	if kindA != "" || kindB != "sheet" {
		t.Fatalf("kinds wrong: %q %q", kindA, kindB)
	}
}

func TestRootBoxesInTextAndBacklinks(t *testing.T) {
	raw, _ := json.Marshal(map[string]any{
		"name": "N", "html": "",
		"roots": []map[string]string{{"id": "aaaaaaaa", "html": "<div>first box</div>"}, {"id": "bbbbbbbb", "html": "<div>see [[Target]] here</div>"}},
		"boxes": map[string]any{"n1": map[string]any{"html": "<div>a note</div>", "off": 0}},
	})
	text := docText(raw)
	i, j, k := strings.Index(text, "first box"), strings.Index(text, "see [[Target]] here"), strings.Index(text, "a note")
	if i < 0 || j < i || k < j {
		t.Fatalf("roots should come in order, then notes: %q", text)
	}
	s, a := newTestStore(t)
	b := "bbbb0002"
	os.WriteFile(s.path(a), raw, 0o644)
	os.WriteFile(s.path(b), doc("<div>x</div>", nil), 0o644)
	// rename b to "Target" so the [[Target]] link inside a root box of file a points at it
	d, _ := json.Marshal(map[string]any{"name": "Target", "html": "<div>x</div>", "boxes": map[string]any{}})
	os.WriteFile(s.path(b), d, 0o644)
	got := s.backlinks(b)
	if len(got) != 1 || got[0].ID != a {
		t.Fatalf("backlink from a root box not found: %+v", got)
	}
}

func TestTranscriptFiles(t *testing.T) {
	s, _ := newTestStore(t)
	req := httptest.NewRequest(http.MethodPost, "/api/files", strings.NewReader(`{"name":"Lecture 1","kind":"transcript"}`))
	rec := httptest.NewRecorder()
	s.collection(rec, req)
	var created listItem
	json.Unmarshal(rec.Body.Bytes(), &created)
	if rec.Code != 200 || created.Kind != "transcript" || created.Name != "Lecture 1" {
		t.Fatalf("create failed: %d %s", rec.Code, rec.Body.String())
	}
	raw, _ := os.ReadFile(s.path(created.ID))
	var doc map[string]any
	json.Unmarshal(raw, &doc)
	if doc["type"] != "transcript" {
		t.Fatalf("file does not say it is a transcript file: %s", raw)
	}
	// a saved transcript file keeps its kind in the list and its text counts for versions
	saved, _ := json.Marshal(map[string]any{"name": "Lecture 1", "type": "transcript", "html": "",
		"roots": []map[string]any{{"id": "aaaaaaaa", "html": "<div>The mitochondria is the powerhouse</div>", "gap": 0}}, "boxes": map[string]any{}})
	os.WriteFile(s.path(created.ID), saved, 0o644)
	var kind string
	for _, it := range s.list() {
		if it.ID == created.ID {
			kind = it.Kind
		}
	}
	if kind != "transcript" || !strings.Contains(docText(saved), "powerhouse") {
		t.Fatalf("kind %q, text %q", kind, docText(saved))
	}
}
