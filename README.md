# linked-notes

Plain-text notes where any word can be linked to a movable side note.

- The left panel is a tree. `+` at the top creates a file; hover a file for `+` (new file inside it), the pencil (rename) and × (delete; files inside move up a level). Drag a file to reorder it: drop on the top or bottom edge of another file to place it before or after, or on the middle to nest it inside. Drop on the empty area to move it to the end of the top level. The arrow collapses a branch.
- Paste an image (for example a Greenshot clipboard capture) with Ctrl/Cmd+V in the editor or a note. It is uploaded to `notes/images/` and shown inline. Double-click it to open full size.
- Type freely. Lines starting with `-`, `*`, `$` or `^` and a space are bullets, and `1.` or `1)` and a space start a numbered list: Enter continues the list (numbers count up), Enter on an empty item ends it. Enter on any indented line keeps that indentation, Tab / Shift+Tab indent / outdent (on any line: Tab inserts four spaces at the caret, Shift+Tab removes up to four from the start of the line; Esc leaves the text box so Tab can move focus on).
- Type `[[file name]]` (in the editor or a note) to link to another file. Click it to open the file, or create it if it doesn't exist yet. Alt+click edits the link text. The panel's **Linked from** list shows which files link to the open one. Links match by name, so renaming a file doesn't rewrite `[[...]]` links to it.
- Select a word or phrase, then press `Alt+L` or `Ctrl/Cmd+L` (or click **Link selection**).
- `Alt+H` highlights the selection, `Alt+R` makes it red. Press again to undo. Alt is Option on Mac.
- The canvas scrolls freely in every direction. Drag empty space (or use the middle mouse button) to pan.
- The word is underlined and joined by a line to a new note level with the start of the linked text, in the next column to the right (the root text is column 0 and twice as wide as the others; notes linked from a note go one column further).
- Notes are editable too: select text inside a note and link it to another note. Links can go as deep as you like.
- Drag a note by its top bar. Notes only move up and down inside their column. A note follows its text when you add or remove lines, and notes in a column never overlap: one that would land on another is pushed below it. You can't drag a note up over the note above it. Delete it with `×` (the link is removed too, along with any notes linked from inside it). `Ctrl/Cmd+Z` right after a delete brings it back.
- Click a linked word, in the editor or in a note, to jump to its note. `Alt`+click to edit the word itself.

## Run

```sh
go run .
# http://127.0.0.1:8080
```

Flags: `-addr 127.0.0.1:8080`, `-data notes` (directory, one JSON file per note file).

Each file is saved as `notes/<id>.json` by the Go server (stdlib only, frontend embedded in the binary). A `data.json` from an earlier version is imported as "Untitled" on first run.

Before a save overwrites a file, the previous version is copied to `notes/.history/<id>/` (at most one copy every 20 seconds, immediately on a big shrink or a delete; newest 100 kept). To restore, copy a history file over `notes/<id>.json`.

## Layout

```
main.go        server: static files, /api/files (list, create, read, write, delete), /api/tree (order and nesting), /api/images (+ /images/)
web/index.html page
web/style.css  styles
web/app.js     editor, links, drag, connector lines
```
