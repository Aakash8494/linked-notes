# linked-notes: project context

Single-user note app. Plain text with words/phrases linked to movable side notes, drawn with blue connector lines (mind-map style). Go server + vanilla JS frontend, no build step, no dependencies.

## Layout
- `main.go` stdlib-only server. Embeds `web/`. API: `GET/POST /api/files` (POST takes `{name, parent}`), `GET/PUT/DELETE /api/files/{id}`, `GET /api/files/{id}/backlinks`, `GET /api/files/{id}/versions` (+ `/versions/{name}` text), `POST /api/files/{id}/restore`, `PUT /api/files/{id}?manual=1` (Cmd/Ctrl+S), `PUT /api/tree` (order, nesting, collapsed), `POST /api/images` (content-addressed uploads to `notes/images/`, served at `/images/<sha256>.<ext>`). Sidebar order and nesting live in `notes/index.json`; array order is display order, `parent` gives nesting; deleting a file moves its children up a level. One JSON file per note file in `notes/<id>.json` (`{name, html, boxes}`), previous versions copied to `notes/.history/<id>/` before each overwrite.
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
- Enter on empty indented lines: 1st and 2nd keep the indent, the 3rd falls back to the browser default (no indent). Alt+H / Alt+R decide on/off from the computed style of the selected text (`toggleFormat`).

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
- Not built yet (needs design): links between concepts on different pages; a spreadsheet-style file template.
