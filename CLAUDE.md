# linked-notes: project context

Single-user note app. Plain text with words/phrases linked to movable side notes, drawn with blue connector lines (mind-map style). Go server + vanilla JS frontend, no build step, no dependencies.

## Layout
- `main.go` stdlib-only server. Embeds `web/`. API: `GET/POST /api/files` (POST takes `{name, parent}`), `GET/PUT/DELETE /api/files/{id}`, `GET /api/files/{id}/backlinks`, `GET /api/files/{id}/versions` (+ `/versions/{name}` text), `POST /api/files/{id}/restore`, `PUT /api/files/{id}?manual=1` (Cmd/Ctrl+S), `PUT /api/tree` (order, nesting, collapsed), `POST /api/images` (content-addressed uploads to `notes/images/`, served at `/images/<sha256>.<ext>`). Sidebar order and nesting live in `notes/index.json`; array order is display order, `parent` gives nesting; deleting a file moves its children up a level. One JSON file per note file in `notes/<id>.json` (`{name, html, boxes}`), previous versions copied to `notes/.history/<id>/` before each overwrite.
- `web/index.html`, `web/style.css`, `web/app.js` (single IIFE).

## Data model
- `roots`: `[{id, html}]` the root boxes in order (column 0); `html` is only read from files saved before root boxes and then split by `splitRootHtml` / `blocksOf` (>=2 blank lines) on open.
- `boxes`: `{ id: { col, off, html } }` (`y` is derived). Notes are contenteditable too and can contain links (any depth). Layout is columns: the root text is column 0 and is 2*COL wide; a note is in column N when it hangs N links deep (derived from the DOM in `layout()`), COL wide, with a GAP between columns. Notes drag vertically only. A note's position is derived in `layout()`: ideal = top of the line box where its linked text starts (first line for multi-line links), plus `off` (how far the user dragged it, never above the note above). Per column, notes keep their words' order and are pushed down so they never overlap; columns are settled left to right. Notes follow their text when lines are added or removed. Older saves with absolute `y` are re-aligned once on open (`off` = 0).
- A link is `<span class="link" data-id="ID">`; the note with the same id is its box. `[[name]]` file links are `<span class="wiki">[[name]]</span>`, matched to files by name (case-insensitive).

## Behaviour already built (keep it)
- Link selection: Alt+L or Ctrl/Cmd+L. Highlight: Alt+H. Red text: Alt+R (toggle). Shortcuts use `e.code`, so they work on Mac Option.
- Connector: from the end of the first line of the linked text along its underline to the gap before the note's column, vertically to the note's first line, then into the note (straight when level). Faint by design (`--connector`, low opacity); the connector of the hovered or focused note brightens (`.hot`).
- Notes look like plain text; a drag strip and × appear on hover. Ctrl/Cmd+Z right after deleting a note restores it (undo stack in `app.js`, only valid until the next edit).
- Free scroll: canvas keeps 600px of runway past the furthest note; drag empty space or middle mouse to pan.
- Left panel: file tree (nest with the per-file +, drag to reorder / nest, collapse), rename, delete, plus "Linked from" backlinks.
- Paste an image from the clipboard (Greenshot etc.): uploaded to the server, inserted as `<img>`; layout redraws on image load.
- Folding by indentation: lines deeper than the line above are its children; `data-folded` on a line's `<div>` hides them (`.fold-hidden`, computed in `lineInfo()` / `applyFolds()` on every redraw). The loose first line is wrapped in a `<div>` when first folded. Arrow buttons are overlay elements (`#folds`) in the margin; Alt+Z toggles from the caret. Notes anchored in hidden text are hidden by `layout()`. Selection + Tab / Shift+Tab indents every selected line (`indentSelection`, not undoable with Ctrl+Z).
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

## Versions (server, main.go)
- A version = full copy of the file in `notes/.history/<id>/<UTC time>-<kind>.json` (kinds: auto, delete, manual, restore, trash). Created only when the *text* changes (`docText`: root + notes, markup/positions/folds/widths ignored): >=300 unsaved chars (`autoChars`), or >=15 min since the newest with any text change, or a save removing >=150 chars not already in the newest version (`deleteChars`, stores the state before). Cmd/Ctrl+S stores the new state as `manual` unless its text equals the newest version. `prune`: all auto versions 48h, then 1/day to 30 days; other kinds 90 days; cap 500. Tests in `main_test.go`.
- History panel (client): lists versions with "then -X / +Y chars" and a preview of the removed text; Restore saves the open state first, then reloads without saving the stale screen (`openFile(id, true)`).

## Layout rules added later
- `cols` ({col: 1|2}) saved with the file: column width multipliers (root default 2, notes 1). Strips at the top of each column (`#colctl`) switch them.
- Every text box keeps all lines as `<div>`s (`ensureFirstLineDiv` wraps the loose first line, skipped during IME composition). Wrapped lines hang via per-line padding-left + negative text-indent measured from the indent/marker (`applyHang`).
- Root boxes: `blocksOf(lineInfo(editor))` groups lines until a run of >=2 blank lines (three Enters); indentation does not split boxes (it only drives folding); borders are overlay divs in `#blocks`. Notes get a CSS outline. Shift+click on a fold arrow folds/unfolds the whole subtree (`toggleFold(..., deep)`).
- Enter on indented lines always keeps the indent (no fallback after N Enters); Shift+Tab goes back out. Enter on an empty list item removes only the marker/emoji and keeps the indent. Alt+H / Alt+R decide on/off from the computed style of the selected text (`toggleFormat`).

## Running and distribution
- `main.go` is the whole server and also the launcher: opens the browser (`-open=false` to skip, `-app` for a Chrome/Edge/Brave/Chromium `--app=` window), falls back to the next free port unless `-addr` was given, and if a linked-notes server already answers `/api/ping` on the default address it only opens that one (two servers on one `notes/` folder would clobber each other).
- Default data dir: `notes/` next to a built binary, or `./notes` under `go run` (detected by "go-build" in the executable path).
- `run.sh` / `run.command` / `run.bat` start it with `-app`; `Makefile` has run, app, build, test, dist (cross-compiles 5 targets into `dist/`); `.github/workflows/release.yml` builds them on a `v*` tag (never run yet).

## File tree dividers
- A divider is an item in `notes/index.json` / `PUT /api/tree` with `type: "divider"` and `style: "line"|"space"` (id = 8 hex chars made by the client). It has no file. Dividers are created by naming them in the tree PUT and deleted by leaving them out; they cannot be parents (`fixParents`), dropping on a divider's middle means "after".
- Column widths are 1x / 2x / 3x (`cols`).

## Later additions (client)
- Markers: `parseMarker` reads bullets, numbers, roman (depth 1) and letter (depth 2) markers plus an optional emoji; `nextMarker` builds the continuation; `retargetNumber` converts the marker style/number on Tab / Shift+Tab (also used by `indentSelection`). `EMOJI_KEYS` = Alt+digit shortcuts (`setLineEmoji`). Wrapped-line hang uses `prefixOf`.
- Connectors start at the end of the LAST line of the linked text and enter the note's first line. Colors: `--border` (neutral grey) vs `--connector` (blue).
- Paste (`pastePlain`): image -> upload; lone YouTube URL -> `.yt` card (`youtubeOf`, `videoCardHtml`, `playVideo`; `payload()` strips iframes before saving); Word/web HTML -> `cleanPastedHtml` (keeps b/i/u only) else plain text. Cmd/Ctrl+B/I/U use `execCommand`.
- Autosave: `scheduleSave` (0.4 s debounce + 3 s max wait), `payload()`, flush on visibilitychange/blur, keepalive PUT on pagehide, beforeunload prompt only if dirty, retry after failure.
- Server `markupText` turns a video card into "[video]" so it counts as text for versions.
- On hold (discuss later): links between concepts on different pages (the idea: paired passage links across files).

## Sheets
- A sheet file is JSON `{name, type:"sheet", sheet:{rows, cols, cells:{"r:c": html}, links:[{id, a:{cell}, b:{cell, whole}}], colMult:{c:1|2|3}}}`; created with `POST /api/files {kind:"sheet"}`; the file list returns `kind:"sheet"`. `openFile` branches on `data.type` (`showSheet` / `hideSheet`, `body.sheet-mode` hides the notes canvas; `redraw()` only redraws links in sheet mode; `payload()` returns the sheet).
- Links are text-to-text: `<span class="slink" data-l="ID" data-end="a|b">` in the cells plus a record in `sheet.links`; `b.whole` links to a whole cell. `sheetLink()` (Alt+L) starts / finishes / removes (inside an existing link); `pruneLinks()` drops records and spans that lost an end; lines are Bezier paths in `#sheet-lines`. Grid keys: Tab, Enter (down, adds a row), Shift+Enter newline; TSV paste fills cells. Rows/cols are append-only so addresses (and links) never shift.
- Server `docText` includes sheet cells as "B3<TAB>text" lines, so versions, deletion protection and History work for sheets; `readMeta` supplies `kind`.

## Small behaviours worth knowing
- `retargetNumber` puts the caret back after the new marker (replaceData would send it to offset 0 when it sat at the end of the old marker, e.g. an empty "2. " item).
- `cutLine`: Cmd/Ctrl+X with a collapsed selection removes the whole line through `execCommand("delete")` (undoable) and writes line+"\n" to the clipboard (`navigator.clipboard.writeText`, textarea fallback); folded lines include their hidden children.
- Paste of multi-line plain text goes through `plainToHtml` (first line inline, others `<div>` lines) so newlines are never lost; `cleanPastedHtml` keeps empty paragraphs as blank lines.

## Root boxes (replaces the single #editor)
- There is no `#editor` element. A root box is an entry in `boxes` with `root: true` and `col: 0`, rendered by `renderBox` like a note (strip, ×, `.box-body`), ordered by `rootOrder` and stacked by `layout()` (`ROOT_GAP`, canvas padding is the top/left origin). Notes anchored inside a root box are column 1 (`depthOf`: root = 0).
- `payload()` saves `roots` (in order) + notes only; `html` is "". Server `docText` and backlinks read `roots` too.
- Reorder: `startRootDrag` (live gap via `rootDrag`, lands where the middle is; `syncRootDom` keeps DOM order = visual order for Tab). New boxes: `newRoot` / `addRootBox`; third Enter at the end of a root box (two trailing blank lines) -> new box (in `handleListKeys`); `+` strips in `#addbox` (`renderAddStrips`). Delete: `removeBox` (cascades to notes linked from it, undoable, keeps one empty root).
- The old `#blocks` overlay and `renderBlocks` are gone; `blocksOf` is only used for migration.

## Latest changes (root spacing, sheet keys, markers)
- Root boxes have `gap` (extra space above, px, steps of 8): `layout()` adds it before each box; the strip drag is `startGapDrag` (order never changes), the left grip `.box-grip` is `startRootDrag` (reorder), Alt+Up/Down is `moveRootBy`; deleting a root passes its gap to the box below; `roots[].gap` is saved.
- Sheet cells are text hosts like notes: `editableHost()` returns `.cell`, so Enter / Tab / lists / emoji / cut-line work there through `handleListKeys`; the grid keydown only does arrows (`cellEdge`: leave the cell from its edges), Esc, Ctrl/Cmd+Enter; a focusin that does not follow a pointerdown puts the caret at the end; the cell input handler wraps the first line in a `<div>` (`ensureFirstLineDiv`).
- `retargetNumber(..., native=true)` (single caret Tab / Shift+Tab) selects the old marker and lets `execCommand("insertText")` type the new one (undoable), then restores the caret by character offset (`domPointAt`); the selection-range path (`indentSelection`) still edits the text node in place.

## Transcript template
- File JSON: a notes file with `type: "transcript"` (created by `POST /api/files {kind:"transcript"}`; list `kind:"transcript"`; icon ☰). `payload()` must keep `type` (otherwise a save turns it back into a notes file). `setTranscript(on)` toggles `body.transcript-mode`.
- DOM: `#boxes` holds `#tr-left > #tr-left-content` (root boxes) and `#tr-right > #tr-right-content` (notes) in both modes; in notes files the panes are `display: contents` (nothing changes), in transcript mode they are two flex panes with their own scrollbars (`body.transcript-mode`, page does not scroll). `layerFor(b)` picks the layer; `clearBoxes()` empties both. Overlays (`#lines`, `#folds`, `#colctl`, `#addbox`) stay on the canvas above the panes (z-index 4) and are positioned from client rects, so `redrawOverlays()` runs again on pane scroll (`scheduleOverlays`).
- Layout in transcript mode: root boxes stack in the left content (`rootTopOffset` 44, `rootLeftOffset` 56); column-1 notes are stacked in document order of their anchors (`compareDocumentPosition`), `gap` = space added above (strip drag = `startGapDrag`), not level with the words; columns >= 2 align with their parent's anchor as in notes files (coordinates from `rightContent`'s rect). `colLeft(col>=1)` starts at `NOTE_PAD` in the right content.
- Source line: each note has `.box-src` (hidden unless transcript mode) showing `↩ anchor text`; click = `revealAnchor(id)` -> `bringIntoView` scrolls the pane that holds the anchor and flashes it. Clicking an anchor in the text calls `bringIntoView` on its note.
- Connectors in transcript mode use rects and `clampToPane`: ends scrolled out of a pane are clamped to its edge and the path gets class `off` (dashed).
