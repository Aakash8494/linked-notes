# linked-notes

Plain-text notes where any word can be linked to a movable side note.

- The left panel lists your files. `+` creates one; hover a file to rename (pencil) or delete (×) it.
- Type freely. Bullets (`-`, `*`, `$`, `^`, anything) are just text.
- Select a word or phrase, then press `Alt+L` or `Ctrl/Cmd+L` (or click **Link selection**).
- `Alt+H` highlights the selection, `Alt+R` makes it red. Press again to undo. Alt is Option on Mac.
- The canvas scrolls freely in every direction. Drag empty space (or use the middle mouse button) to pan.
- The word is underlined and joined by a line to a new note box.
- Notes are editable too: select text inside a note and link it to another note. Links can go as deep as you like.
- Drag a note by its top bar. Delete it with `×` (the link is removed too, along with any notes linked from inside it). `Ctrl/Cmd+Z` right after a delete brings it back.
- Click a linked word, in the editor or in a note, to jump to its note. `Alt`+click to edit the word itself.

## Run

```sh
go run .
# http://127.0.0.1:8080
```

Flags: `-addr 127.0.0.1:8080`, `-data notes` (directory, one JSON file per note file).

Each file is saved as `notes/<id>.json` by the Go server (stdlib only, frontend embedded in the binary). A `data.json` from an earlier version is imported as "Untitled" on first run.

## Layout

```
main.go        server: static files + /api/files (list, create, read, write, delete)
web/index.html page
web/style.css  styles
web/app.js     editor, links, drag, connector lines
```
