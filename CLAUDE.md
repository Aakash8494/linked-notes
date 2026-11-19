# linked-notes: project context

Single-user note app. Plain text with words/phrases linked to movable side notes, drawn with blue connector lines (mind-map style). Go server + vanilla JS frontend, no build step, no dependencies.

## Layout
- `main.go` stdlib-only server. Embeds `web/`. API: `GET/POST /api/files` (POST takes `{name, parent}`), `GET/PUT/DELETE /api/files/{id}`, `GET /api/files/{id}/backlinks`, `PUT /api/tree` (order, nesting, collapsed), `POST /api/images` (content-addressed uploads to `notes/images/`, served at `/images/<sha256>.<ext>`). Sidebar order and nesting live in `notes/index.json`; array order is display order, `parent` gives nesting; deleting a file moves its children up a level. One JSON file per note file in `notes/<id>.json` (`{name, html, boxes}`), previous versions copied to `notes/.history/<id>/` before each overwrite.
- `web/index.html`, `web/style.css`, `web/app.js` (single IIFE).

## Data model
- `html`: the editor's `innerHTML` (contenteditable div, plain-text paste).
- `boxes`: `{ id: { col, y, html } }`. Notes are contenteditable too and can contain links (any depth). Layout is columns: the root text is column 0 and is 2*COL wide; a note is in column N when it hangs N links deep (derived from the DOM in `layout()`), COL wide, with a GAP between columns. Notes drag vertically only. A new note is placed on the same line as its word, pushed down if that spot is taken. Older saves with `x` get snapped to their word's line once on open.
- A link is `<span class="link" data-id="ID">`; the note with the same id is its box. `[[name]]` file links are `<span class="wiki">[[name]]</span>`, matched to files by name (case-insensitive).

## Behaviour already built (keep it)
- Link selection: Alt+L or Ctrl/Cmd+L. Highlight: Alt+H. Red text: Alt+R (toggle). Shortcuts use `e.code`, so they work on Mac Option.
- Connector: from the end of the linked word along its underline to the gap before the note's column, vertically to the note's first line, then into the note. Lighter blue.
- Notes look like plain text; a drag strip and × appear on hover. Ctrl/Cmd+Z right after deleting a note restores it (undo stack in `app.js`, only valid until the next edit).
- Free scroll: canvas keeps 600px of runway past the furthest note; drag empty space or middle mouse to pan.
- Left panel: file tree (nest with the per-file +, drag to reorder / nest, collapse), rename, delete, plus "Linked from" backlinks.
- Paste an image from the clipboard (Greenshot etc.): uploaded to the server, inserted as `<img>`; layout redraws on image load.
- Bullets (`-`, `*`, `$`, `^` + space): Enter continues, Enter on empty bullet ends list, Tab / Shift+Tab indent.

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
