(() => {
  const canvas = document.getElementById("canvas");
  const editor = document.getElementById("editor");
  const svg = document.getElementById("lines");
  const boxesEl = document.getElementById("boxes");
  const linkBtn = document.getElementById("link-btn");
  const statusEl = document.getElementById("status");
  const NS = "http://www.w3.org/2000/svg";

  // boxes: id -> { x, y, html }  (x/y relative to the canvas)
  let boxes = {};
  let saveTimer = null;

  const uid = () => "n" + Math.random().toString(36).slice(2, 9);
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const boxEl = (id) => boxesEl.querySelector(`.box[data-id="${id}"]`);
  const anchor = (id) => canvas.querySelector(`.link[data-id="${id}"]`);

  /* ---------- files & persistence ---------- */

  const sidebar = document.getElementById("sidebar");
  const filesEl = document.getElementById("files");
  const backEl = document.getElementById("backlinks");
  const CUR_KEY = "linked-notes:current";
  let files = [];     // flat, in display order: { id, name, parent, collapsed }
  let current = null; // the entry of `files` that is open
  let dragId = null;  // file being dragged in the sidebar

  const api = async (url, opts) => {
    const res = await fetch(url, opts);
    if (!res.ok) throw new Error(res.statusText);
    return res.status === 204 ? null : res.json();
  };
  const withBody = (method, body) => ({
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  const byId = (id) => files.find((f) => f.id === id);
  const childrenOf = (pid) => files.filter((f) => f.parent === pid);
  // true if `id` is `ancestorId` itself or nested anywhere under it
  function isInside(id, ancestorId) {
    let cur = byId(id);
    for (let n = 0; cur && n <= files.length; n++) {
      if (cur.id === ancestorId) return true;
      cur = byId(cur.parent);
    }
    return false;
  }

  function scheduleSave() {
    clearTimeout(saveTimer);
    statusEl.textContent = "Unsaved";
    saveTimer = setTimeout(save, 400);
  }

  async function save() {
    clearTimeout(saveTimer);
    if (!current) return;
    try {
      await api(`/api/files/${current.id}`, withBody("PUT", { name: current.name, html: editor.innerHTML, boxes }));
      statusEl.textContent = "Saved";
    } catch (_) {
      statusEl.textContent = "Save failed";
    }
  }

  // Persist the sidebar's order, nesting and collapsed state.
  async function saveTree() {
    try {
      await api("/api/tree", withBody("PUT", files.map((f) => ({ id: f.id, parent: f.parent, collapsed: !!f.collapsed }))));
    } catch (_) {
      statusEl.textContent = "Could not save file order";
    }
  }

  async function openFile(id) {
    if (current) await save();
    let data;
    try {
      data = await api(`/api/files/${id}`);
    } catch (_) {
      statusEl.textContent = "Could not open file";
      return;
    }
    current = byId(id) || { id, name: data.name || "Untitled", parent: "", collapsed: false };
    try { localStorage.setItem(CUR_KEY, id); } catch (_) {}

    // make sure the open file is visible in the tree
    let expanded = false;
    for (let p = byId(current.parent), n = 0; p && n <= files.length; p = byId(p.parent), n++) {
      if (p.collapsed) {
        p.collapsed = false;
        expanded = true;
      }
    }
    if (expanded) saveTree();

    undoStack.length = 0;
    deletionIsLatest = false;
    editor.innerHTML = data.html || "";
    boxes = data.boxes || {};
    boxesEl.replaceChildren();
    for (const bid of Object.keys(boxes)) renderBox(bid);
    canvas.querySelectorAll(".link").forEach((a) => {
      if (!boxes[a.dataset.id]) unwrap(a);
    });
    // saves from before notes followed their text used absolute positions: re-align them once
    let realigned = false;
    for (const bid of Object.keys(boxes)) {
      if (boxes[bid].off === undefined) {
        boxes[bid].off = 0;
        realigned = true;
      }
    }
    redraw();
    if (realigned) scheduleSave();
    window.scrollTo(0, 0);
    renderFiles();
    loadBacklinks();
    statusEl.textContent = "";
  }

  /* ----- sidebar tree ----- */

  function btn(cls, text, title, onClick) {
    const b = document.createElement("button");
    b.className = cls;
    b.type = "button";
    b.title = title;
    b.setAttribute("aria-label", title);
    b.textContent = text;
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      onClick();
    });
    return b;
  }

  function renderFiles() {
    filesEl.replaceChildren();
    const walk = (pid, depth) => {
      if (depth > 40) return;
      for (const f of childrenOf(pid)) {
        filesEl.appendChild(fileItem(f, depth));
        if (!f.collapsed) walk(f.id, depth + 1);
      }
    };
    walk("", 0);
  }

  const DROP_CLASSES = ["drop-before", "drop-after", "drop-inside"];

  // before / inside / after, from where the pointer is over the row
  function dropZone(e, li) {
    const r = li.getBoundingClientRect();
    const y = (e.clientY - r.top) / r.height;
    return y < 0.28 ? "before" : y > 0.72 ? "after" : "inside";
  }

  function fileItem(f, depth) {
    const li = document.createElement("li");
    li.className = "file" + (current && f.id === current.id ? " active" : "");
    li.style.paddingLeft = depth * 14 + "px";
    li.draggable = true;

    if (childrenOf(f.id).length) {
      li.appendChild(btn("file-caret", f.collapsed ? "\u25B8" : "\u25BE", f.collapsed ? "Expand" : "Collapse", () => {
        f.collapsed = !f.collapsed;
        renderFiles();
        saveTree();
      }));
    } else {
      const spacer = document.createElement("span");
      spacer.className = "file-caret";
      li.appendChild(spacer);
    }

    const name = document.createElement("button");
    name.className = "file-name";
    name.type = "button";
    name.textContent = f.name;
    name.title = f.name;
    name.addEventListener("click", () => {
      if (!current || f.id !== current.id) openFile(f.id);
    });

    li.append(
      name,
      btn("file-act", "+", "New file inside " + f.name, () => addChild(f)),
      btn("file-act", "\u270E", "Rename " + f.name, () => renameFile(f)),
      btn("file-act", "\u00D7", "Delete " + f.name, () => deleteFile(f))
    );

    li.addEventListener("dragstart", (e) => {
      dragId = f.id;
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", f.id);
      li.classList.add("dragging");
    });
    li.addEventListener("dragend", () => {
      dragId = null;
      filesEl.querySelectorAll(".dragging, .drop-before, .drop-after, .drop-inside").forEach((n) =>
        n.classList.remove("dragging", ...DROP_CLASSES)
      );
    });
    li.addEventListener("dragover", (e) => {
      if (!dragId || isInside(f.id, dragId)) return;
      e.preventDefault();
      li.classList.remove(...DROP_CLASSES);
      li.classList.add("drop-" + dropZone(e, li));
    });
    li.addEventListener("dragleave", () => li.classList.remove(...DROP_CLASSES));
    li.addEventListener("drop", (e) => {
      if (!dragId || isInside(f.id, dragId)) return;
      e.preventDefault();
      const id = dragId;
      dragId = null;
      moveFile(id, f.id, dropZone(e, li));
    });
    return li;
  }

  // Drop on the empty area of the panel to move a file to the end of the top level.
  filesEl.addEventListener("dragover", (e) => {
    if (dragId && e.target === filesEl) e.preventDefault();
  });
  filesEl.addEventListener("drop", (e) => {
    if (!dragId || e.target !== filesEl) return;
    e.preventDefault();
    const moving = byId(dragId);
    dragId = null;
    if (!moving) return;
    files = files.filter((f) => f !== moving);
    moving.parent = "";
    files.push(moving);
    renderFiles();
    saveTree();
  });

  async function moveFile(id, targetId, zone) {
    const moving = byId(id);
    const target = byId(targetId);
    if (!moving || !target || isInside(targetId, id)) return;
    files = files.filter((f) => f !== moving);
    if (zone === "inside") {
      moving.parent = target.id;
      target.collapsed = false;
      files.push(moving); // last child
    } else {
      moving.parent = target.parent;
      files.splice(files.indexOf(target) + (zone === "after" ? 1 : 0), 0, moving);
    }
    renderFiles();
    await saveTree();
  }

  /* ----- file actions ----- */

  async function newFile() {
    const name = (prompt("File name", "Untitled") || "").trim();
    if (name) await createFile(name);
  }

  async function addChild(f) {
    const name = (prompt(`New file inside "${f.name}"`, "Untitled") || "").trim();
    if (name) await createFile(name, f.id);
  }

  async function createFile(name, parent = "") {
    try {
      const f = await api("/api/files", withBody("POST", { name, parent }));
      f.parent = f.parent || "";
      files.push(f);
      const p = byId(f.parent);
      if (p && p.collapsed) {
        p.collapsed = false;
        await saveTree();
      }
      await openFile(f.id);
    } catch (_) {
      statusEl.textContent = "Could not create file";
    }
  }

  // Follow a [[name]] link: open the file, or offer to create it.
  async function openWiki(name) {
    if (!name) return;
    const f = files.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (f) {
      if (!current || f.id !== current.id) await openFile(f.id);
    } else if (confirm(`No file named "${name}". Create it?`)) {
      await createFile(name);
    }
  }

  // Files that contain a [[link]] to the open file.
  async function loadBacklinks() {
    if (!current) return;
    const id = current.id;
    let list = [];
    try { list = await api(`/api/files/${id}/backlinks`); } catch (_) {}
    if (!current || current.id !== id) return;
    backEl.replaceChildren();
    if (!list.length) {
      const hint = document.createElement("li");
      hint.className = "hint";
      hint.textContent = "Type [[" + current.name + "]] in another file to link here.";
      backEl.appendChild(hint);
      return;
    }
    for (const f of list) {
      const li = document.createElement("li");
      li.className = "file";
      const b = document.createElement("button");
      b.className = "file-name";
      b.type = "button";
      b.textContent = f.name;
      b.title = f.name;
      b.addEventListener("click", () => openFile(f.id));
      li.appendChild(b);
      backEl.appendChild(li);
    }
  }

  async function renameFile(f) {
    const name = (prompt("Rename file", f.name) || "").trim();
    if (!name || name === f.name) return;
    try {
      if (current && f.id === current.id) {
        f.name = name;
        await save();
      } else {
        const data = await api(`/api/files/${f.id}`);
        data.name = name;
        await api(`/api/files/${f.id}`, withBody("PUT", data));
        f.name = name;
      }
      renderFiles();
      loadBacklinks();
    } catch (_) {
      statusEl.textContent = "Could not rename file";
    }
  }

  async function deleteFile(f) {
    const kids = childrenOf(f.id);
    const msg = `Delete "${f.name}"?` + (kids.length ? " Files inside it move up one level." : "") + " This cannot be undone.";
    if (!confirm(msg)) return;
    try {
      await api(`/api/files/${f.id}`, { method: "DELETE" });
    } catch (_) {
      statusEl.textContent = "Could not delete file";
      return;
    }
    kids.forEach((k) => { k.parent = f.parent; });
    files = files.filter((x) => x.id !== f.id);
    if (current && current.id === f.id) {
      clearTimeout(saveTimer);
      current = null;
      if (!files.length) files.push(await api("/api/files", withBody("POST", { name: "Untitled", parent: "" })));
      await openFile(files[0].id);
    } else {
      renderFiles();
    }
  }

  async function init() {
    try {
      files = await api("/api/files");
      if (!files.length) files.push(await api("/api/files", withBody("POST", { name: "Untitled", parent: "" })));
    } catch (_) {
      statusEl.textContent = "Server not reachable";
      return;
    }
    files.forEach((f) => { f.parent = f.parent || ""; });
    let id = null;
    try { id = localStorage.getItem(CUR_KEY); } catch (_) {}
    if (!files.some((f) => f.id === id)) id = files[0].id;
    await openFile(id);
  }

  document.getElementById("new-file").addEventListener("click", newFile);

  /* ---------- anchors ---------- */

  function unwrap(el) {
    const parent = el.parentNode;
    if (!parent) return;
    while (el.firstChild) parent.insertBefore(el.firstChild, el);
    parent.removeChild(el);
    parent.normalize();
  }

  // The editable area (main editor or a note body) that holds the selection.
  function selectionHost() {
    const sel = window.getSelection();
    if (!sel.rangeCount || sel.isCollapsed) return null;
    const r = sel.getRangeAt(0);
    const node = r.commonAncestorContainer;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el) return null;
    const host = el.closest("#editor, .box-body");
    if (!host || !r.toString().trim()) return null;
    return { range: r, host, el };
  }

  function createLink() {
    const s = selectionHost();
    if (!s || s.el.closest(".link")) return; // no nesting of one link in another
    const { range } = s;

    deletionIsLatest = false;
    const id = uid();
    const span = document.createElement("span");
    span.className = "link";
    span.dataset.id = id;
    span.appendChild(range.extractContents());
    range.insertNode(span);
    window.getSelection().removeAllRanges();

    const parentBox = span.closest(".box");
    boxes[id] = { col: 1, off: 0, html: "" };
    if (parentBox) boxes[parentBox.dataset.id].html = s.host.innerHTML;
    renderBox(id);
    redraw();
    focusBox(id);
    scheduleSave();
  }

  /* ---------- boxes ---------- */

  function renderBox(id) {
    const b = boxes[id];
    const el = document.createElement("div");
    el.className = "box";
    el.dataset.id = id;
    el.addEventListener("mouseenter", () => setHot(id, true));
    el.addEventListener("focusin", () => setHot(id, true));
    el.addEventListener("mouseleave", () => { if (!el.matches(":focus-within")) setHot(id, false); });
    el.addEventListener("focusout", () => { if (!el.matches(":hover")) setHot(id, false); });
    el.style.top = (b.y || 0) + "px";

    const bar = document.createElement("div");
    bar.className = "box-bar";
    const label = document.createElement("span");
    const del = document.createElement("button");
    del.className = "box-del";
    del.type = "button";
    del.title = "Delete note";
    del.setAttribute("aria-label", "Delete note");
    del.textContent = "×";
    bar.append(label, del);

    const body = document.createElement("div");
    body.className = "box-body";
    body.contentEditable = "true";
    body.spellcheck = false;
    // older saves stored plain text in `text`
    body.innerHTML = b.html != null ? b.html : esc(b.text || "");

    el.append(bar, body);
    boxesEl.appendChild(el);

    body.addEventListener("input", () => {
      cleanEmpty();
      if (boxes[id]) boxes[id].html = body.innerHTML;
      redraw();
      scheduleSave();
    });
    body.addEventListener("focus", () => setActive(id));
    body.addEventListener("paste", pastePlain);
    del.addEventListener("click", () => {
      pushUndo();
      removeBox(id);
    });
    bar.addEventListener("pointerdown", (e) => startDrag(e, id, el, bar));
  }

  /* ---------- undo for deleted notes ---------- */

  // Snapshots taken just before a note is deleted with the × button.
  // Ctrl/Cmd+Z restores them as long as nothing else was edited since.
  const undoStack = [];
  let deletionIsLatest = false;

  function pushUndo() {
    undoStack.push({
      html: editor.innerHTML,
      boxes: JSON.parse(JSON.stringify(boxes)),
    });
    if (undoStack.length > 50) undoStack.shift();
    deletionIsLatest = true;
  }

  function undoDelete() {
    const snap = undoStack.pop();
    if (!snap) return;
    editor.innerHTML = snap.html;
    boxes = snap.boxes;
    boxesEl.replaceChildren();
    for (const id of Object.keys(boxes)) renderBox(id);
    redraw();
    scheduleSave();
    if (!undoStack.length) deletionIsLatest = false;
  }

  // Removing a note also removes every note linked from inside it.
  function removeBox(id, silent) {
    const el = boxEl(id);
    if (el) el.querySelectorAll(".link").forEach((a) => removeBox(a.dataset.id, true));
    if (el) el.remove();
    const a = anchor(id);
    if (a) {
      const host = a.closest("#editor, .box-body");
      unwrap(a);
      const owner = host && host.closest(".box");
      if (owner && boxes[owner.dataset.id]) boxes[owner.dataset.id].html = host.innerHTML;
    }
    delete boxes[id];
    if (!silent) {
      redraw();
      scheduleSave();
    }
  }

  // Repairs link spans after an edit. Pressing Enter at the end of a link makes the
  // browser clone the span (same id, empty), so keep only the first non-empty span per
  // id and unwrap the rest. A note is never deleted here, even if its link text is gone.
  function cleanEmpty() {
    const seen = new Set();
    canvas.querySelectorAll(".link").forEach((a) => {
      const id = a.dataset.id;
      if (!a.textContent || seen.has(id)) {
        unwrap(a);
        return;
      }
      seen.add(id);
    });
    // a [[file link]] that was edited into something else stops being a link
    canvas.querySelectorAll(".wiki").forEach((w) => {
      if (!/^\[\[[^\[\]]+\]\]$/.test(w.textContent)) unwrap(w);
    });
  }

  function focusBox(id) {
    const body = boxEl(id) && boxEl(id).querySelector(".box-body");
    if (body) body.focus();
  }

  function setActive(id) {
    canvas.querySelectorAll(".box.active, .link.active").forEach((n) => n.classList.remove("active"));
    const b = boxEl(id);
    const a = anchor(id);
    if (b) b.classList.add("active");
    if (a) a.classList.add("active");
  }

  function startDrag(e, id, el, bar) {
    if (e.target.closest(".box-del")) return;
    e.preventDefault();
    bar.setPointerCapture(e.pointerId);
    const startY = e.clientY;
    const startOff = boxes[id].off || 0;
    setActive(id);

    const move = (ev) => {
      // vertical only (the column is fixed), and never up over the note above
      const minOff = (boxes[id].floor || 0) - (boxes[id].ideal || 0);
      boxes[id].off = Math.max(startOff + ev.clientY - startY, minOff);
      redraw();
    };
    const up = () => {
      deletionIsLatest = false;
      bar.removeEventListener("pointermove", move);
      bar.removeEventListener("pointerup", up);
      bar.removeEventListener("pointercancel", up);
      scheduleSave();
    };
    bar.addEventListener("pointermove", move);
    bar.addEventListener("pointerup", up);
    bar.addEventListener("pointercancel", up);
  }

  /* ---------- connectors ---------- */

  /* ---------- columns ---------- */

  // The root text is column 0 and is twice as wide as every other column. A note lives in
  // column N when it hangs N links deep: notes linked from the root text are in column 1,
  // notes linked from those notes are in column 2, and so on. Notes only move vertically.
  const COL = 280; // width of a note column
  const GAP = 56;  // space between columns, where connector lines run

  const colLeft = (col) => editor.offsetLeft + editor.offsetWidth + GAP + (col - 1) * (COL + GAP);

  function depthOf(id, seen = new Set()) {
    if (seen.has(id)) return 1;
    seen.add(id);
    const a = anchor(id);
    const parentBox = a && a.closest(".box");
    return parentBox ? depthOf(parentBox.dataset.id, seen) + 1 : 1;
  }

  const STACK_GAP = 8; // minimum space between two notes in a column

  // Where every note goes, recomputed on every change. A note's "ideal" spot is the top of the
  // line where its linked text starts; its saved `off` is how far you dragged it from there.
  // Within a column notes keep the order of their words and are pushed down so they never
  // overlap. Columns are settled left to right, because a note's word may sit inside a note
  // of the previous column.
  function layout() {
    editor.style.width = 2 * COL + "px";
    const c = canvas.getBoundingClientRect();
    const byCol = {};
    for (const id of Object.keys(boxes)) {
      const el = boxEl(id);
      if (!el) continue;
      const b = boxes[id];
      b.col = anchor(id) ? depthOf(id) : b.col || 1; // a note without a link keeps its column
      el.style.width = COL + "px";
      el.style.left = colLeft(b.col) + "px";
      (byCol[b.col] = byCol[b.col] || []).push(id);
    }
    for (const col of Object.keys(byCol).map(Number).sort((x, y) => x - y)) {
      const ids = byCol[col];
      for (const id of ids) {
        const b = boxes[id];
        const a = anchor(id);
        const r = a && a.getClientRects()[0];
        if (r) {
          // top of the text's line box (not of the glyph box), so the first lines are level
          const lh = parseFloat(getComputedStyle(a).lineHeight) || r.height;
          b.ideal = r.top - c.top - (lh - r.height) / 2;
          b.left = r.left;
        } else {
          b.ideal = (b.y || 0) - (b.off || 0);
          b.left = 0;
        }
      }
      ids.sort((x, y) => boxes[x].ideal - boxes[y].ideal || boxes[x].left - boxes[y].left);
      let floor = 0;
      for (const id of ids) {
        const b = boxes[id];
        b.floor = floor;
        b.y = Math.max(b.ideal + (b.off || 0), floor);
        boxEl(id).style.top = b.y + "px";
        floor = b.y + boxEl(id).offsetHeight + STACK_GAP;
      }
    }
  }

  // Keep scrollable room past the furthest note so the canvas can be scrolled freely.
  function fitCanvas() {
    let w = 0, h = 0;
    for (const id of Object.keys(boxes)) {
      const el = boxEl(id);
      if (!el) continue;
      w = Math.max(w, el.offsetLeft + el.offsetWidth);
      h = Math.max(h, boxes[id].y + el.offsetHeight);
    }
    canvas.style.minWidth = Math.max(window.innerWidth - sidebar.offsetWidth, w + 600) + "px";
    canvas.style.minHeight = Math.max(window.innerHeight, h + 600) + "px";
  }

  // Connectors are faint; the one for the note you hover or edit lights up.
  const hotIds = new Set();
  function setHot(id, on) {
    if (on) hotIds.add(id); else hotIds.delete(id);
    const p = svg.querySelector(`path[data-id="${id}"]`);
    if (p) p.classList.toggle("hot", on);
  }

  // Connector: from the end of the first line of the linked text straight out along its underline
  // to the gap before the note's column, then vertically to the note's first line, then into the
  // note. When the note is level with the text the line is perfectly straight.
  function redraw() {
    layout();
    fitCanvas();
    svg.replaceChildren();
    const c = canvas.getBoundingClientRect();
    for (const id of Object.keys(boxes)) {
      const a = anchor(id);
      const el = boxEl(id);
      if (el) el.classList.toggle("orphan", !a);
      if (!a || !el) continue;
      const label = el.querySelector(".box-bar span");
      if (label.textContent !== a.textContent) label.textContent = a.textContent;

      const rects = a.getClientRects();
      if (!rects.length) continue;
      const first = rects[0];
      const bx = el.offsetLeft;
      const ax = first.right - c.left;
      const ay = first.bottom - c.top - 2;            // on the underline of the first line
      const ty = el.offsetTop + (ay - boxes[id].ideal); // same spot in the note's first line
      const vx = Math.max(ax, bx - GAP / 2);

      const path = document.createElementNS(NS, "path");
      path.setAttribute("d", `M ${ax} ${ay} H ${vx} V ${ty} H ${bx}`);
      path.dataset.id = id;
      if (hotIds.has(id)) path.classList.add("hot");
      svg.appendChild(path);
    }
  }

  /* ---------- links between files ---------- */

  const WIKI = /\[\[([^\[\]\n]+)\]\]$/;

  // Typing the closing "]]" of [[name]] turns it into a clickable file link.
  function convertWiki() {
    const sel = window.getSelection();
    if (!sel.rangeCount || !sel.isCollapsed) return;
    const node = sel.anchorNode;
    if (!node || node.nodeType !== 3) return;
    const host = node.parentElement.closest("#editor, .box-body");
    if (!host || node.parentElement.closest(".wiki")) return;
    const end = sel.anchorOffset;
    const m = WIKI.exec(node.data.slice(0, end));
    if (!m || !m[1].trim()) return;

    const r = document.createRange();
    r.setStart(node, end - m[0].length);
    r.setEnd(node, end);
    const span = document.createElement("span");
    span.className = "wiki";
    span.textContent = m[0];
    r.deleteContents();
    r.insertNode(span);

    // keep the caret outside the link so typing continues as normal text
    let next = span.nextSibling;
    let off = 0;
    if (!next || next.nodeType !== 3) {
      next = document.createTextNode("\u200b");
      span.after(next);
      off = 1;
    }
    sel.collapse(next, off);
    host.dispatchEvent(new Event("input", { bubbles: true }));
  }

  /* ---------- bullet lists ---------- */

  // a list line starts with a bullet (- * $ ^) or a number (1. or 1)) followed by a space
  const BULLET = /^[ \t]*(?:[-*$^]|\d{1,3}[.)]) +/;
  const NUMBERED = /^([ \t]*)(\d{1,3})([.)] +)$/;
  // the marker to start the next line with: same bullet, or the next number
  const nextMarker = (marker) => {
    const n = NUMBERED.exec(marker);
    return n ? n[1] + (parseInt(n[2], 10) + 1) + n[3] : marker;
  };
  const INDENT = "    "; // what Tab inserts or indents by

  function editableHost() {
    const a = document.activeElement;
    return a && a.closest ? a.closest("#editor, .box-body") : null;
  }

  // The logical line holding the caret: its <div>, or the loose text before the first <div>.
  function lineAtCaret(host) {
    const sel = window.getSelection();
    if (!sel.rangeCount || !sel.isCollapsed) return null;
    const caret = sel.getRangeAt(0);
    let el = caret.startContainer.nodeType === 1 ? caret.startContainer : caret.startContainer.parentElement;
    while (el && el !== host && el.tagName !== "DIV") el = el.parentElement;
    if (!el || !host.contains(el)) return null;
    let endIdx = el.childNodes.length;
    if (el === host) {
      const i = Array.from(host.childNodes).findIndex((n) => n.nodeName === "DIV");
      if (i >= 0) endIdx = i;
    }
    const pre = document.createRange();
    pre.setStart(el, 0);
    pre.setEnd(caret.startContainer, caret.startOffset);
    const post = document.createRange();
    post.setStart(caret.startContainer, caret.startOffset);
    post.setEnd(el, Math.max(endIdx, 0));
    return { block: el, pre, before: pre.toString(), after: post.toString() };
  }

  function firstText(block) {
    const w = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      if (n.parentElement.closest("div") === block) return n;
    }
    return null;
  }

  // Enter continues a bullet or numbered line (and keeps indentation on any line), Enter on an empty
  // list line ends the list, Tab / Shift+Tab indent / outdent.
  function handleListKeys(e) {
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return false;
    const host = editableHost();
    if (!host) return false;

    if (e.key === "Enter" && !e.shiftKey) {
      const ln = lineAtCaret(host);
      if (!ln || ln.before.includes("\n")) return false;
      const m = BULLET.exec(ln.before);
      if (!m) {
        // not a list line: a new line keeps the indentation of the one above
        const indent = /^[ \t]+/.exec(ln.before);
        if (!indent || ln.before.trim() === "") return false;
        e.preventDefault();
        document.execCommand("insertParagraph");
        document.execCommand("insertText", false, indent[0]);
        return true;
      }
      e.preventDefault();
      if (ln.before.slice(m[0].length).trim() === "" && ln.after.trim() === "") {
        ln.pre.deleteContents(); // empty bullet or number: Enter ends the list
        host.dispatchEvent(new Event("input", { bubbles: true }));
      } else {
        document.execCommand("insertParagraph");
        document.execCommand("insertText", false, nextMarker(m[0]));
      }
      return true;
    }

    if (e.key === "Tab") {
      // Tab always stays in the text (it must not jump to the browser toolbar)
      e.preventDefault();
      const ln = lineAtCaret(host);
      if (e.shiftKey) {
        const first = ln && firstText(ln.block);
        if (!first) return true;
        const m = /^( {1,4}|\t)/.exec(first.data);
        if (m) first.deleteData(0, m[0].length);
      } else if (ln && BULLET.test(ln.before + ln.after)) {
        ln.block.insertBefore(document.createTextNode(INDENT), ln.block.firstChild); // indent the bullet
      } else {
        document.execCommand("insertText", false, INDENT); // plain text: insert at the caret
        return true;
      }
      host.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    }
    return false;
  }

  /* ---------- events ---------- */

  // Paste: an image on the clipboard (e.g. a Greenshot capture) is uploaded and inserted
  // at the caret; anything else is pasted as plain text.
  function pastePlain(e) {
    const cd = e.clipboardData || window.clipboardData;
    const item = Array.from(cd.items || []).find((i) => i.kind === "file" && i.type.startsWith("image/"));
    e.preventDefault();
    if (item && !cd.getData("text/plain")) {
      pasteImage(item.getAsFile());
      return;
    }
    document.execCommand("insertText", false, cd.getData("text/plain"));
  }

  async function pasteImage(blob) {
    if (!blob) return;
    const sel = window.getSelection();
    const range = sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
    if (!range) return;
    const n = range.commonAncestorContainer;
    const host = (n.nodeType === 1 ? n : n.parentElement).closest("#editor, .box-body");
    if (!host) return;

    statusEl.textContent = "Uploading image...";
    try {
      const res = await fetch("/api/images", {
        method: "POST",
        headers: { "Content-Type": blob.type },
        body: blob,
      });
      if (!res.ok) throw new Error(res.statusText);
      const { url } = await res.json();
      host.focus();
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand("insertHTML", false, `<img src="${url}" alt="">`);
      statusEl.textContent = "";
    } catch (_) {
      statusEl.textContent = "Image upload failed";
    }
  }

  // Images change the layout once they load: keep connector lines in step.
  canvas.addEventListener("load", () => redraw(), true);
  canvas.addEventListener("dblclick", (e) => {
    if (e.target.tagName === "IMG") window.open(e.target.src, "_blank", "noopener");
  });

  editor.addEventListener("paste", pastePlain);
  editor.addEventListener("input", () => {
    cleanEmpty();
    redraw();
    scheduleSave();
  });

  // Click a linked word (in the editor or in a note) to jump to its note. Alt+click edits the word.
  canvas.addEventListener("click", (e) => {
    const w = e.target.closest(".wiki");
    if (w && !e.altKey) {
      openWiki(w.textContent.replace(/^\[\[|\]\]$/g, "").trim());
      return;
    }
    const a = e.target.closest(".link");
    if (!a || e.altKey) return;
    setActive(a.dataset.id);
    focusBox(a.dataset.id);
  });

  document.addEventListener("selectionchange", () => {
    const s = selectionHost();
    linkBtn.hidden = !s || !!s.el.closest(".link");
  });
  linkBtn.addEventListener("mousedown", (e) => e.preventDefault());
  linkBtn.addEventListener("click", createLink);

  // Shortcuts (Alt is Option on Mac):
  //   Alt+L or Ctrl/Cmd+L  link selection
  //   Alt+H                highlight selection
  //   Alt+R                red text
  // Any typing or formatting after a deletion hands Ctrl/Cmd+Z back to the browser.
  document.addEventListener("input", (e) => {
    deletionIsLatest = false;
    if (e.inputType === "insertText" && e.data === "]") convertWiki();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && editableHost()) {
      document.activeElement.blur(); // Tab is captured by the text, Esc hands focus back
      return;
    }
    if (handleListKeys(e)) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === "KeyZ" && deletionIsLatest && undoStack.length) {
      e.preventDefault();
      undoDelete();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.code === "KeyL") {
      e.preventDefault();
      createLink();
      return;
    }
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.code === "KeyL") { e.preventDefault(); createLink(); }
    else if (e.code === "KeyH") { e.preventDefault(); toggleFormat(HIGHLIGHT); }
    else if (e.code === "KeyR") { e.preventDefault(); toggleFormat(RED); }
  });

  // Drag empty canvas (or use the middle mouse button) to pan.
  canvas.addEventListener("pointerdown", (e) => {
    if (!(e.button === 1 || (e.button === 0 && e.target === canvas))) return;
    e.preventDefault();
    let lx = e.clientX, ly = e.clientY;
    canvas.classList.add("panning");
    const move = (ev) => {
      window.scrollBy(lx - ev.clientX, ly - ev.clientY);
      lx = ev.clientX;
      ly = ev.clientY;
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      canvas.classList.remove("panning");
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  });

  // Text formatting: toggles on the current selection, in the editor or in any note.
  const HIGHLIGHT = { cmd: "hiliteColor", on: "#6b5a00", rgb: "rgb(107,90,0)", off: "transparent" };
  const RED = { cmd: "foreColor", on: "#ff5a5a", rgb: "rgb(255,90,90)", off: "#e8e8e8" };

  function toggleFormat(f) {
    const a = document.activeElement;
    if (!a || !a.closest || !a.closest("#editor, .box-body")) return;
    document.execCommand("styleWithCSS", false, true);
    const cur = (document.queryCommandValue(f.cmd) || "").replace(/\s/g, "");
    document.execCommand(f.cmd, false, cur === f.rgb ? f.off : f.on);
  }

  window.addEventListener("resize", redraw);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(redraw);

  init();
})();
