# linked-notes

Plain-text notes where any word can be linked to a movable side note.

- Type freely. Bullets (`-`, `*`, `$`, `^`, anything) are just text.
- Select a word or phrase, then press `Ctrl/Cmd+L` (or click **Link selection**).
- The word is underlined and joined by a line to a new note box.
- Drag a note by its top bar. Delete it with `×` (the link is removed too).
- Click a linked word to jump to its note. `Alt`+click to edit the word itself.

## Run

```sh
go run .
# http://127.0.0.1:8080
```

Flags: `-addr 127.0.0.1:8080`, `-data data.json`.

Notes are saved to `data.json` by the Go server (stdlib only, frontend embedded in the binary). The browser also keeps a `localStorage` copy as a fallback.

## Layout

```
main.go        server: static files + GET/PUT /api/note
web/index.html page
web/style.css  styles
web/app.js     editor, links, drag, connector lines
```
