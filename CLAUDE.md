# linked-notes: project context

Single-user note app. Plain text with words/phrases linked to movable side notes, drawn with blue connector lines (mind-map style). Go server + vanilla JS frontend, no build step, no dependencies.

## Layout
- `main.go` stdlib-only server. Embeds `web/`. API: `GET/POST /api/files` (POST takes `{name, parent}`), `GET/PUT/DELETE /api/files/{id}`, `GET /api/files/{id}/backlinks`, `PUT /api/tree` (order, nesting, collapsed), `POST /api/images` (content-addressed uploads to `notes/images/`, served at `/images/<sha256>.<ext>`). Sidebar order and nesting live in `notes/index.json`; array order is display order, `parent` gives nesting; deleting a file moves its children up a level. One JSON file per note file in `notes/<id>.json` (`{name, html, boxes}`), previous versions copied to `notes/.history/<id>/` before each overwrite.
- `web/index.html`, `web/style.css`, `web/app.js` (single IIFE).

## Data model
- `html`: the editor's `innerHTML` (contenteditable div, plain-text paste).
- `boxes`: `{ id: { col, off, html } }` (`y` is derived). Notes are contenteditable too and can contain links (any depth). Layout is columns: the root text is column 0 and is 2*COL wide; a note is in column N when it hangs N links deep (derived from the DOM in `layout()`), COL wide, with a GAP between columns. Notes drag vertically only. A note's position is derived in `layout()`: ideal = top of the line box where its linked text starts (first line for multi-line links), plus `off` (how far the user dragged it, never above the note above). Per column, notes keep their words' order and are pushed down so they never overlap; columns are settled left to right. Notes follow their text when lines are added or removed. Older saves with absolute `y` are re-aligned once on open (`off` = 0).
- A link is `<span class="link" data-id="ID">`; the note with the same id is its box. `[[name]]` file links are `<span class="wiki">[[name]]</span>`, matched to files by name (case-insensitive).

## Behaviour already built (keep it)
- Link selection: Alt+L or Ctrl/Cmd+L. Highlight: Alt+H. Red text: Alt+R (toggle). Shortcuts use `e.code`, so they work on Mac Option.
- Connector: from the end of the first line of the linked text along its underline to the gap before the note's column, vertically to the note's first line, then into the note (straight when level). Faint by design (`--connector`, low opacity); the connector of the hovered or focused note brightens (`.hot`).
- Notes look like plain text; a drag strip and × appear on hover. Ctrl/Cmd+Z right after deleting a note restores it (undo stack in `app.js`, only valid until the next edit).
- Free scroll: canvas keeps 600px of runway past the furthest note; drag empty space or middle mouse to pan.
- Left panel: file tree (nest with the per-file +, drag to reorder / nest, collapse), rename, delete, plus "Linked from" backlinks.
- Paste an image from the clipboard (Greenshot etc.): uploaded to the server, inserted as `<img>`; layout redraws on image load.
- Lists (`-`, `*`, `$`, `^` or `1.` / `1)` + space): Enter continues (numbers increment, not renumbered later items), Enter on an empty item ends the list; Enter on any indented line keeps its indentation; Tab / Shift+Tab always stay in the text: bullets indent by INDENT (4 spaces), other lines get INDENT inserted at the caret, Shift+Tab removes up to 4 leading spaces; Esc blurs the text box.

## Hard rules learned the painful way
- Never delete a note automatically. Browsers clone the link span when Enter is pressed at the end of a link (same `data-id`, empty). `cleanEmpty()` must only unwrap duplicate/empty spans; a note whose link text is gone stays as a dimmed `.orphan`.
- Deletion of a note only happens from the × button (after `pushUndo()`).
- `execCommand` is used for formatting and bullet Enter; it is deprecated but still the only way to keep native undo for typing.

## Style the owner wants
- Pure black background, compact type (14px root, notes same style as root). Clean output, no filler in answers.

## Not verified
- The Go server compiles, passes `go vet`, and its API was exercised with curl (nesting, cycles, delete, image upload). The frontend has only had jsdom checks of key handling, not a real-browser test (drag and drop, paste, scrolling are unverified).

## Run
`go run .` then open http://127.0.0.1:8080 (flags `-addr`, `-data notes`).
