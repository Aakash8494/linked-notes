# linked-notes

Plain-text notes where any word can be linked to a movable side note.

## Quick start

```sh
git clone <this repo> linked-notes
cd linked-notes
go run .            # starts the app and opens it in your browser
go run . -app       # same, in its own bare window (Chrome, Edge, Brave or Chromium)
```

Or just double-click `run.command` (macOS), `run.bat` (Windows) or run `./run.sh` (Linux/macOS terminal): they start the app in its own window. You need [Go](https://go.dev/dl/) 1.21 or newer and nothing else: there are no dependencies and no build step.

- **Already running?** Starting it a second time just opens the copy that is already running instead of starting another. If port 8080 is taken by something else it uses the next free one.
- **Where are my notes?** In the `notes/` folder next to the program (in the repo folder when you use `go run .`). It is git-ignored, so notes never end up in the repo. Back it up or sync it however you like.
- **Flags:** `-addr 127.0.0.1:8080`, `-data notes`, `-open=false` (do not open a browser), `-app` (bare app window).
- **No Go installed?** `make dist` builds standalone programs for macOS (Apple Silicon and Intel), Linux and Windows into `dist/`. Pushing a tag such as `git tag v1.0 && git push origin v1.0` makes GitHub build them and attach them to a release (`.github/workflows/release.yml`). On macOS, a program downloaded from the internet needs `xattr -d com.apple.quarantine <file>` once, because it is not signed.
- `make test` runs `go vet` and the Go tests.

- The left panel is a tree. `+` at the top creates a file; hover a file for `+` (new file inside it), `─` (add a divider below it), the pencil (rename) and × (delete; files inside move up a level). A divider is a thin line between files; click it to turn it into an empty gap and back, drag it like a file, delete it with ×. Drag a file to reorder it: drop on the top or bottom edge of another file to place it before or after, or on the middle to nest it inside. Drop on the empty area to move it to the end of the top level. The arrow collapses a branch.
- Paste an image (for example a Greenshot clipboard capture) with Ctrl/Cmd+V in the editor or a note. It is uploaded to `notes/images/` and shown inline. Double-click it to open full size.
- Select several lines and press Tab or Shift+Tab to indent or outdent all of them. Lines indented deeper than the line above are its children: a small arrow appears in the margin next to such a line, and clicking it (or pressing `Alt+Z` on the line or any of its children) folds the children away. A folded line shows `…`, and notes linked from hidden text are hidden with it. Enter on a folded line unfolds it first. Works in the editor and in notes.
- Type freely. Lines starting with `-`, `*`, `$` or `^` and a space are bullets, and `1.` or `1)` and a space start a numbered list: Enter continues the list (numbers count up), Enter on an empty item ends it. Enter on any indented line keeps that indentation, Tab / Shift+Tab indent / outdent (on any line: Tab inserts four spaces at the caret, Shift+Tab removes up to four from the start of the line; Esc leaves the text box so Tab can move focus on).
- Type `[[file name]]` (in the editor or a note) to link to another file. Click it to open the file, or create it if it doesn't exist yet. Alt+click edits the link text. The panel's **Linked from** list shows which files link to the open one. Links match by name, so renaming a file doesn't rewrite `[[...]]` links to it.
- Select a word or phrase, then press `Alt+L` or `Ctrl/Cmd+L` (or click **Link selection**).
- `Alt+H` highlights the selection, `Alt+R` makes it red. Press again to undo. Alt is Option on Mac.
- The canvas scrolls freely in every direction. Drag empty space (or use the middle mouse button) to pan.
- The word is underlined and joined by a line to a new note level with the start of the linked text, in the next column to the right (the root boxes are column 0 and twice as wide as the others; notes linked from a note go one column further).
- Notes are editable too: select text inside a note and link it to another note. Links can go as deep as you like.
- Drag a note by its top bar. Notes only move up and down inside their column. A note follows its text when you add or remove lines, and notes in a column never overlap: one that would land on another is pushed below it. You can't drag a note up over the note above it. Delete it with `×` (the link is removed too, along with any notes linked from inside it). `Ctrl/Cmd+Z` right after a delete brings it back.
- Click a linked word, in the editor or in a note, to jump to its note. `Alt`+click to edit the word itself.

## Data

Each file is saved as `notes/<id>.json` by the Go server (stdlib only, frontend embedded in the binary). The order and nesting of the file tree, with its dividers, is in `notes/index.json`; pasted images are in `notes/images/`. A `data.json` from an earlier version is imported as "Untitled" on first run.

Version history is described below.

## Project files

```
main.go        server: static files, /api/files (list, create, read, write, delete), /api/tree (order and nesting), /api/images (+ /images/)
web/index.html page
web/style.css  styles
web/app.js     editor, links, drag, connector lines
main_test.go   Go tests (versions, tree, dividers)
Makefile       run / app / build / test / dist
run.sh, run.command, run.bat   one-click start
```

## Versions and history

A version is a full copy of a file, kept in `notes/.history/<id>/`. Versions are made only when the **text** changes (root text and notes; moving notes, folding and column widths never count):

- about 300 characters of new text have built up since the newest version, or 15 minutes have passed with any text change;
- a save is about to remove 150 or more characters that no version has yet (the state just before the deletion is kept);
- you press Cmd/Ctrl+S (saves now; makes a version only if the text differs from the newest one, otherwise says "nothing new to version");
- before a restore, and when a file is deleted.

Retention: automatic versions are all kept for 48 hours, then one per day for 30 days; "before a deletion", "saved by you", "before a restore" and deleted-file versions are kept 90 days; at most 500 per file.

The ↺ button at the top of the file panel opens the History panel: each version shows its time, why it was made, how many characters changed after it, and a preview of the text that was lost. Click one to read it, copy its text, or restore it (what is open now is saved as a version first).

## Layout

- Each column is 1x, 2x or 3x wide. Hover the strip at the top of a column and pick a width. The root text defaults to 2x, notes to 1x. The choice is saved with the file.
- **Root boxes:** the first column is not one long text any more. It is a stack of separate boxes, each its own editable box with a light outline, like the child notes. Hover a box: the strip on top spaces it out (drag it down for more space above that box, in steps of 8px; drag back up to take it away, double-click resets it; the order never changes and the boxes below move with it), the grip `⋮⋮` on its left reorders it (drag it, the others open a gap as you move; or press `Alt+Up` / `Alt+Down` while typing in it), and the × deletes it (Ctrl/Cmd+Z brings it back; deleting a box also deletes the notes linked from it). Press Enter three times at the end of a box (two blank lines) to start a new box below, or hover the gap between boxes (or above the first / below the last) and click the `+`. Deleting the last box leaves one empty box. Borders are a neutral grey; the lines that link a word to its note are a darker blue so the two are easy to tell apart.
- Wrapped lines hang under the start of their text (the indent, and after the marker on list lines).
- Enter always keeps the indent of the line you are on, however many times you press it (blank lines stay indented too). The one exception is the third Enter at the very end of a root box, which starts a new box. Shift+Tab is how you go back out, one level at a time. Enter on an empty bullet or number removes the marker but keeps the indent.
- Alt+H and Alt+R toggle: pressing again on highlighted or red text removes it.

## Editing extras

- **Numbered sub-lists:** Tab on a numbered line indents it and changes the style for the new depth: `1.` then `i.` then `a.` and round again. It continues the numbers of the previous item at that depth, or starts again at 1 / i / a. Shift+Tab goes back out and renumbers. Enter continues with the next number. Works on several selected lines too.
- **Emoji bullets:** `Alt+1` to `Alt+9` put an emoji after the list marker (or at the start of a plain line): ⭐ ❤️ ✅ ❓ ❗ 💡 🔥 ⚠️ 📌. The same shortcut again removes it, another one replaces it, `Alt+0` removes it. Enter continues the list with the same bullet and emoji. Change the table `EMOJI_KEYS` in `web/app.js` to use other emoji.
- **Cut a line:** `Cmd/Ctrl+X` with nothing selected cuts the whole line (like VS Code). The clipboard gets the line plus a newline, so pasting puts it on a line of its own; a folded line takes its hidden children with it. Ctrl+Z brings it back.
- **Paste from Word or a web page** keeps bold, italic and underline (fonts, sizes and colours are dropped); list items become `- ` lines. Paragraphs and empty paragraphs stay separate lines. Text with no formatting is pasted as plain text, one line per paragraph (Word's \r\n line breaks included). `Cmd/Ctrl+B`, `I` and `U` toggle bold, italic and underline, so you can also remove them again.
- **YouTube:** paste a YouTube link (alone, as the whole clipboard) and it becomes a video card with the thumbnail. Click it to play it inside the note. Nothing is loaded from YouTube until you click, and only the card is saved, not the player. It needs an internet connection.
- **Autosave:** your text is saved 0.4 s after you stop typing, at most 3 s after your first unsaved change even if you never pause, immediately when you switch tabs or windows, and with a keep-alive request when the page closes. If a save fails it retries every 5 s. The status in the bottom left shows Unsaved / Saved. Versions (for getting back deleted text) are separate, see above.

## Sheets (grid of cells)

The `⊞` button at the top of the file panel makes a new sheet: a grid of text cells (30 rows by 10 columns to start; `+ Row` and `+ Column` add more at the end). Sheets sit in the file tree like notes and show a `⊞` before their name.

- **Link text to text, across cells:** select some text in a cell and press `Alt+L` (it gets a highlight while it waits), then select text in any other cell and press `Alt+L` again. The two texts are underlined and joined by a curved line. Instead of selecting text for the second end you can just click into a different cell and press `Alt+L` to link to the whole cell.
- **Follow a link:** click a linked text to jump to the other end (the target flashes). Alt+click edits the text instead. Hover a linked text to light up its line.
- **Remove a link:** put the cursor in a linked text and press `Alt+L`; or delete the linked text. The other end's text stays.
- **Esc** cancels a link you have started.
- **Moving around:** the arrow keys move the caret inside a cell's text and, from its edges, into the neighbouring cell (Left at the very start, Right at the very end, Up on the first line, Down on the last line). Coming into a cell from the keyboard puts the caret at the end of its text, so you can keep typing; a mouse click keeps the caret where you clicked. `Esc` leaves the cell.
- **Inside a cell** it works like a note: Enter makes a new line (keeping the indent and continuing bullets and numbers), Tab indents, Shift+Tab takes the indent out, and `Cmd/Ctrl+Enter` finishes the cell and goes down (adding a row at the bottom).
- **Pasting from Excel, Sheets or a table** (tab- and newline-separated text) fills cells starting at the cell you pasted into.
- **Column width:** hover a column letter for 1x / 2x / 3x.
- Cell text supports the same bold / italic / underline (`Cmd/Ctrl+B/I/U`), highlight (`Alt+H`) and red (`Alt+R`) as notes. Sheets are versioned like notes (the History panel shows cells as `B3`).
- Rows and columns can only be added at the end, so cell addresses, and the links that point at them, never move.

## Files from before root boxes

Older files kept the root text in one piece. When you open one, it is split into root boxes at every run of two or more blank lines (a single blank line stays inside the box), the file is saved in the new form, and every link keeps working. The version before is in the History panel if you want to look back.

## Transcript notes (take notes on a lecture)

The `☰` button at the top of the file panel makes a transcript file. It is for reading a long text, such as a lecture transcript, and writing your summaries and links next to it.

- **Two panes that scroll on their own.** The text is on the left (paste the transcript into the box there, or several boxes if you like). The notes are on the right. The text can be as long as you want without moving your notes.
- **Making notes:** select words in the text and press `Alt+L`, as in any notes file. A note appears at the top of the right pane (or in its place in the list) and you are in it, ready to write the summary. Notes can have their own links to more notes in further columns, exactly as before.
- **Order of the notes:** the first column of notes is a list in the order of the words in the text, so reading down the notes follows the lecture. It is not level with the words, because the text is long. Drag the strip on top of a note to add space above it (the notes below move with it). Notes under other notes line up with their parent, as in a normal notes file.
- **Source line:** every note starts with a small line `↩ the words it came from`. Click it and the left pane scrolls to those words, which flash. For a note under another note it scrolls the right pane to the parent.
- **The other way:** click a linked word in the text and its note scrolls into view on the right and you can type in it.
- **Lines:** the blue lines still join each word to its note. When the word (or the note) is scrolled out of view the line is dashed and stops at the edge of its pane, so you can see which way it goes. They redraw as you scroll either pane.
- **Width:** hover the top of a column for 1x / 2x / 3x. The left pane is as wide as the text column.
- Everything else is the same as in notes files: autosave, Cmd+S and History, `[[file links]]`, images, YouTube cards, bold / italic / underline, lists, folding, Word paste, and the cut-line shortcut. Pasting a long transcript from Word keeps its paragraphs.
