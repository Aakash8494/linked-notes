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
  let cols = {}; // column width choices: { "0": 2, "1": 1, ... } (1x or 2x)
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
  const isDivider = (f) => f.type === "divider";
  const firstFile = () => files.find((f) => !isDivider(f));
  const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, "0")).join("");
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

  // manual = Cmd/Ctrl+S: also asks the server for a version of this exact text (it makes none
  // when the newest version already has the same text).
  async function save(manual = false) {
    clearTimeout(saveTimer);
    if (!current) return null;
    try {
      const res = await api(
        `/api/files/${current.id}${manual ? "?manual=1" : ""}`,
        withBody("PUT", { name: current.name, html: editor.innerHTML, boxes, cols })
      );
      statusEl.textContent = manual
        ? res && res.version === "created" ? "Version saved" : "Saved \u00B7 nothing new to version"
        : "Saved";
      return res;
    } catch (_) {
      statusEl.textContent = "Save failed";
      return null;
    }
  }

  // Persist the sidebar's order, nesting and collapsed state.
  async function saveTree() {
    try {
      await api("/api/tree", withBody("PUT", files.map((f) => ({ id: f.id, parent: f.parent, collapsed: !!f.collapsed, type: f.type, style: f.style }))));
    } catch (_) {
      statusEl.textContent = "Could not save file order";
    }
  }

  async function openFile(id, skipSave = false) {
    if (current && !skipSave) await save();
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
    cols = data.cols || {};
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
        filesEl.appendChild(isDivider(f) ? dividerItem(f, depth) : fileItem(f, depth));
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
      btn("file-act", "\u2500", "Add a divider below " + f.name, () => addDividerAfter(f)),
      btn("file-act", "\u270E", "Rename " + f.name, () => renameFile(f)),
      btn("file-act", "\u00D7", "Delete " + f.name, () => deleteFile(f))
    );

    attachDnD(li, f);
    return li;
  }

  // a divider cannot contain anything: dropping on its middle means "after it"
  function zoneFor(e, li, f) {
    const zone = dropZone(e, li);
    return zone === "inside" && isDivider(f) ? "after" : zone;
  }

  function attachDnD(li, f) {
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
    li.classList.add("drop-" + zoneFor(e, li, f));
  });
  li.addEventListener("dragleave", () => li.classList.remove(...DROP_CLASSES));
  li.addEventListener("drop", (e) => {
    if (!dragId || isInside(f.id, dragId)) return;
    e.preventDefault();
    const id = dragId;
    dragId = null;
    moveFile(id, f.id, zoneFor(e, li, f));
  });
  }

  // A divider row: a thin line, or an empty gap. Click to switch between the two.
  function dividerItem(f, depth) {
    const li = document.createElement("li");
    li.className = "divider " + (f.style === "space" ? "space" : "line");
    li.style.paddingLeft = depth * 14 + "px";
    li.draggable = true;
    li.title = "Divider: click to switch between a line and a gap, drag to move";
    const line = document.createElement("span");
    line.className = "divider-line";
    li.append(line, btn("file-act", "\u00D7", "Delete divider", () => deleteDivider(f)));
    li.addEventListener("click", () => {
      f.style = f.style === "space" ? "line" : "space";
      renderFiles();
      saveTree();
    });
    attachDnD(li, f);
    return li;
  }

  // Insert a divider right after file f (and after everything nested inside it).
  async function addDividerAfter(f) {
    files.splice(files.indexOf(f) + 1, 0, { id: newId(), name: "", parent: f.parent, collapsed: false, type: "divider", style: "line" });
    renderFiles();
    await saveTree();
  }

  async function deleteDivider(f) {
    files = files.filter((x) => x !== f);
    renderFiles();
    await saveTree();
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
    if (zone === "inside" && isDivider(target)) zone = "after";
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
    const f = files.find((x) => !isDivider(x) && x.name.toLowerCase() === name.toLowerCase());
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
      if (!firstFile()) files.push(await api("/api/files", withBody("POST", { name: "Untitled", parent: "" })));
      await openFile(firstFile().id);
    } else {
      renderFiles();
    }
  }

  async function init() {
    try {
      files = await api("/api/files");
      if (!firstFile()) files.push(await api("/api/files", withBody("POST", { name: "Untitled", parent: "" })));
    } catch (_) {
      statusEl.textContent = "Server not reachable";
      return;
    }
    files.forEach((f) => { f.parent = f.parent || ""; });
    let id = null;
    try { id = localStorage.getItem(CUR_KEY); } catch (_) {}
    if (!files.some((f) => !isDivider(f) && f.id === id)) id = firstFile().id;
    await openFile(id);
  }

  document.getElementById("new-file").addEventListener("click", newFile);

  /* ---------- history ---------- */

  const historyEl = document.getElementById("history");
  const historyList = document.getElementById("history-list");
  const historyText = document.getElementById("history-text");
  const restoreBtn = document.getElementById("history-restore");
  const copyBtn = document.getElementById("history-copy");
  let selectedVersion = null;

  const KIND_LABEL = {
    auto: "auto",
    delete: "before a deletion",
    manual: "saved by you",
    restore: "before a restore",
    trash: "deleted file",
  };

  async function openHistory() {
    if (!current) return;
    await save(); // so the list is judged against what is on screen
    historyEl.hidden = false;
    document.getElementById("history-title").textContent = "History \u00B7 " + current.name;
    historyText.textContent = "Select a version to read it.";
    restoreBtn.disabled = copyBtn.disabled = true;
    selectedVersion = null;
    historyList.replaceChildren();
    let list = [];
    try { list = await api(`/api/files/${current.id}/versions`); } catch (_) {}
    if (!list.length) {
      const li = document.createElement("li");
      li.className = "hint";
      li.textContent = "No versions yet. One is saved when about 300 characters of new text build up, right before a big deletion, and when you press Cmd/Ctrl+S.";
      historyList.appendChild(li);
      return;
    }
    for (const v of list) {
      const li = document.createElement("li");
      const b = document.createElement("button");
      b.type = "button";
      b.className = "version";
      const when = new Date(v.time).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
      const delta = v.removed || v.added ? ` \u00B7 then \u2212${v.removed} / +${v.added} chars` : "";
      const head = document.createElement("div");
      head.className = "version-head";
      head.textContent = `${when} \u00B7 ${KIND_LABEL[v.kind] || v.kind}${delta}`;
      const pre = document.createElement("div");
      pre.className = "version-preview";
      pre.textContent = v.preview;
      b.append(head, pre);
      b.addEventListener("click", () => selectVersion(v, b));
      li.appendChild(b);
      historyList.appendChild(li);
    }
  }

  async function selectVersion(v, el) {
    historyList.querySelectorAll(".version.on").forEach((n) => n.classList.remove("on"));
    el.classList.add("on");
    selectedVersion = v;
    historyText.textContent = "Loading...";
    try {
      const data = await api(`/api/files/${current.id}/versions/${v.name}`);
      historyText.textContent = data.text || "(empty)";
      restoreBtn.disabled = copyBtn.disabled = false;
    } catch (_) {
      historyText.textContent = "Could not load this version.";
    }
  }

  async function restoreSelected() {
    if (!selectedVersion || !current) return;
    if (!confirm("Restore this version? What is open now is saved as a version first.")) return;
    clearTimeout(saveTimer);
    await save();
    try {
      await api(`/api/files/${current.id}/restore`, withBody("POST", { name: selectedVersion.name }));
    } catch (_) {
      statusEl.textContent = "Could not restore";
      return;
    }
    closeHistory();
    await openFile(current.id, true); // reload from disk without saving the old screen over it
    statusEl.textContent = "Restored";
  }

  function closeHistory() { historyEl.hidden = true; }

  async function copySelected() {
    try {
      await navigator.clipboard.writeText(historyText.textContent);
      statusEl.textContent = "Copied";
    } catch (_) {
      const r = document.createRange();
      r.selectNodeContents(historyText);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
      statusEl.textContent = "Select-all done, press Cmd/Ctrl+C";
    }
  }

  document.getElementById("history-btn").addEventListener("click", openHistory);
  document.getElementById("history-close").addEventListener("click", closeHistory);
  restoreBtn.addEventListener("click", restoreSelected);
  copyBtn.addEventListener("click", copySelected);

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
      redraw(); // may wrap the first line in a <div>, so read the markup afterwards
      if (boxes[id]) boxes[id].html = body.innerHTML;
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

  // Each column is 1x or 2x COL wide. Default: the root text (column 0) 2x, notes 1x. The
  // choice is saved with the file (`cols`) and changed from the strip at the top of a column.
  const colWidth = (col) => (cols[col] || (col === 0 ? 2 : 1)) * COL;
  function colLeft(col) {
    let x = editor.offsetLeft + colWidth(0) + GAP;
    for (let k = 1; k < col; k++) x += colWidth(k) + GAP;
    return x;
  }

  function depthOf(id, seen = new Set()) {
    if (seen.has(id)) return 1;
    seen.add(id);
    const a = anchor(id);
    const parentBox = a && a.closest(".box");
    return parentBox ? depthOf(parentBox.dataset.id, seen) + 1 : 1;
  }

  const STACK_GAP = 16; // minimum space between two notes in a column (their outlines need room)

  // Where every note goes, recomputed on every change. A note's "ideal" spot is the top of the
  // line where its linked text starts; its saved `off` is how far you dragged it from there.
  // Within a column notes keep the order of their words and are pushed down so they never
  // overlap. Columns are settled left to right, because a note's word may sit inside a note
  // of the previous column.
  function layout() {
    editor.style.width = colWidth(0) + "px";
    const c = canvas.getBoundingClientRect();
    const byCol = {};
    for (const id of Object.keys(boxes)) {
      const el = boxEl(id);
      if (!el) continue;
      const b = boxes[id];
      b.col = anchor(id) ? depthOf(id) : b.col || 1; // a note without a link keeps its column
      el.style.width = colWidth(b.col) + "px";
      el.style.left = colLeft(b.col) + "px";
      (byCol[b.col] = byCol[b.col] || []).push(id);
    }
    for (const col of Object.keys(byCol).map(Number).sort((x, y) => x - y)) {
      const ids = [];
      for (const id of byCol[col]) {
        const a = anchor(id);
        const pb = a && a.closest(".box");
        const hide = !!a && (!!a.closest(".fold-hidden") || (!!pb && pb.style.display === "none"));
        boxEl(id).style.display = hide ? "none" : "";
        if (!hide) ids.push(id);
      }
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
    for (const host of allHosts()) {
      ensureFirstLineDiv(host);
      applyFolds(host);
      applyHang(host);
      host.classList.toggle("is-empty", host.textContent.trim() === "" && !host.querySelector("img"));
    }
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

      if (el.style.display === "none") continue;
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
    renderFolds();
    renderBlocks();
    renderColControls();
  }

  /* ---------- lines, indentation and folding ---------- */

  // A "line" is a <div> child of the text box, or the loose text before the first <div>.
  // Lines indented deeper than the line above are its children; a line with children can be
  // folded (`data-folded` on its <div>) and its children are then hidden (class fold-hidden).
  const foldsEl = document.getElementById("folds");
  const LINE_H = 21.7; // 14px font * 1.55 line-height

  function indentOf(text) {
    let n = 0;
    for (const ch of text) {
      if (ch === " ") n++;
      else if (ch === "\t") n += 4;
      else break;
    }
    return n;
  }

  function lineInfo(host) {
    const lines = [];
    const kids = Array.from(host.childNodes);
    let i = 0;
    const loose = [];
    while (i < kids.length && kids[i].nodeName !== "DIV") loose.push(kids[i++]);
    if (loose.length) lines.push({ el: null, nodes: loose });
    for (; i < kids.length; i++) {
      if (kids[i].nodeName === "DIV") lines.push({ el: kids[i], nodes: [kids[i]] });
    }
    for (const l of lines) {
      const text = l.nodes.map((n) => n.textContent).join("");
      const hasImg = l.nodes.some((n) => n.nodeType === 1 && (n.tagName === "IMG" || n.querySelector("img")));
      l.indent = indentOf(text);
      l.blank = text.trim() === "" && !hasImg;
      l.folded = !!(l.el && l.el.dataset.folded);
      l.hidden = false;
      l.parent = false;
    }
    // a line is a parent when the next non-blank line is indented deeper
    for (let k = 0; k < lines.length; k++) {
      if (lines[k].blank) continue;
      for (let j = k + 1; j < lines.length; j++) {
        if (lines[j].blank) continue;
        lines[k].parent = lines[j].indent > lines[k].indent;
        break;
      }
    }
    // hidden: everything under a folded parent (blank lines only if more children follow them)
    let fold = null;
    let pending = [];
    for (const l of lines) {
      if (fold) {
        if (l.blank) {
          pending.push(l);
          continue;
        }
        if (l.indent > fold.indent) {
          pending.forEach((b) => { b.hidden = true; });
          pending = [];
          l.hidden = true;
          continue;
        }
        fold = null;
        pending = [];
      }
      if (l.folded && l.parent) fold = l;
    }
    return lines;
  }

  function applyFolds(host) {
    for (const l of lineInfo(host)) {
      if (!l.el) continue;
      l.el.classList.toggle("fold-hidden", l.hidden);
      l.el.classList.toggle("is-folded", l.folded && l.parent);
    }
  }

  const allHosts = () => [editor, ...boxesEl.querySelectorAll(".box-body")];

  const blocksEl = document.getElementById("blocks");
  const colctlEl = document.getElementById("colctl");
  let composing = false; // IME composition in progress: do not touch the DOM
  document.addEventListener("compositionstart", () => { composing = true; });
  document.addEventListener("compositionend", () => { composing = false; });

  // Every line should be a <div>. Chrome leaves the first line as loose text; wrap it, keeping the caret.
  function ensureFirstLineDiv(host, force = false) {
    if (composing && !force) return null;
    const loose = [];
    for (const n of host.childNodes) {
      if (n.nodeName === "DIV") break;
      loose.push(n);
    }
    if (!loose.length) return null;
    const sel = window.getSelection();
    const r = sel.rangeCount ? sel.getRangeAt(0) : null;
    const saved = r && [r.startContainer, r.startOffset, r.endContainer, r.endOffset];
    const div = document.createElement("div");
    host.insertBefore(div, loose[0]);
    loose.forEach((n) => div.appendChild(n));
    if (saved) {
      const fix = (node, off) => (node === host && off <= loose.length ? [div, off] : [node, off]);
      const [sc, so] = fix(saved[0], saved[1]);
      const [ec, eo] = fix(saved[2], saved[3]);
      sel.setBaseAndExtent(sc, so, ec, eo);
    }
    return div;
  }

  // Wrapped lines hang under the start of their text: the indent, and for list lines also the
  // marker, so a long "1. text" or indented line keeps its left edge when it wraps.
  const PREFIX = /^[ \t]*(?:(?:[-*$^]|\d{1,3}[.)])[ \t]+)?/;
  const widthCache = new Map();
  let measurer = null;
  function textWidth(str) {
    if (!str) return 0;
    const hit = widthCache.get(str);
    if (hit !== undefined) return hit;
    if (!measurer) {
      measurer = document.createElement("span");
      measurer.setAttribute("aria-hidden", "true");
      measurer.style.cssText = "position:absolute;left:-9999px;top:0;visibility:hidden;white-space:pre;";
      canvas.appendChild(measurer);
    }
    const cs = getComputedStyle(editor);
    measurer.style.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    measurer.textContent = str.replace(/\t/g, INDENT);
    const w = measurer.getBoundingClientRect().width;
    widthCache.set(str, w);
    return w;
  }

  function applyHang(host) {
    for (const l of lineInfo(host)) {
      if (!l.el) continue;
      const px = Math.round(textWidth(PREFIX.exec(l.el.textContent)[0]) * 10) / 10;
      const pad = px ? px + "px" : "";
      if (l.el.style.paddingLeft !== pad) {
        l.el.style.paddingLeft = pad;
        l.el.style.textIndent = px ? -px + "px" : "";
      }
    }
  }

  function lineRect(l) {
    if (l.el) return l.el.getBoundingClientRect();
    const r = document.createRange();
    r.setStartBefore(l.nodes[0]);
    r.setEndAfter(l.nodes[l.nodes.length - 1]);
    return r.getBoundingClientRect();
  }

  // Python-style blocks: a title line owns every line indented deeper below it; plain lines
  // with no indented lines under them form one block per paragraph (until a blank line).
  function blocksOf(lines) {
    const blocks = [];
    let i = 0;
    while (i < lines.length) {
      const l = lines[i];
      if (l.blank) {
        i++;
        continue;
      }
      let last = i;
      if (l.parent) {
        for (let k = i + 1; k < lines.length; k++) {
          if (lines[k].blank) continue;
          if (lines[k].indent > l.indent) last = k;
          else break;
        }
      } else {
        while (last + 1 < lines.length && !lines[last + 1].blank && !lines[last + 1].parent && lines[last + 1].indent === l.indent) last++;
      }
      blocks.push(lines.slice(i, last + 1));
      i = last + 1;
    }
    return blocks;
  }

  // A light border around every block of the root text (notes get their own outline in CSS).
  // The text stays one editable document; the borders are drawn over it from the line positions.
  function renderBlocks() {
    blocksEl.replaceChildren();
    const c = canvas.getBoundingClientRect();
    const hr = editor.getBoundingClientRect();
    for (const blk of blocksOf(lineInfo(editor))) {
      let top = Infinity;
      let bottom = -Infinity;
      for (const l of blk) {
        if (l.hidden) continue;
        const r = lineRect(l);
        top = Math.min(top, r.top);
        bottom = Math.max(bottom, r.bottom);
      }
      if (top === Infinity) continue;
      const b = document.createElement("div");
      b.className = "block-box";
      b.style.left = hr.left - c.left - 10 + "px";
      b.style.width = hr.width + 20 + "px";
      b.style.top = top - c.top - 4 + "px";
      b.style.height = bottom - top + 8 + "px";
      blocksEl.appendChild(b);
    }
  }

  // A strip at the top of each column; hover it to choose 1x or 2x width for that column.
  function renderColControls() {
    colctlEl.replaceChildren();
    const used = new Set([0]);
    for (const id of Object.keys(boxes)) {
      const el = boxEl(id);
      if (el && el.style.display !== "none") used.add(boxes[id].col || 1);
    }
    for (const col of [...used].sort((x, y) => x - y)) {
      const strip = document.createElement("div");
      strip.className = "col-ctl";
      strip.style.left = (col === 0 ? editor.offsetLeft : colLeft(col)) + "px";
      strip.style.width = colWidth(col) + "px";
      const pill = document.createElement("div");
      pill.className = "col-pill";
      const cur = cols[col] || (col === 0 ? 2 : 1);
      for (const m of [1, 2, 3]) {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = m + "x";
        b.title = "Column width " + m + "x";
        if (m === cur) b.className = "on";
        b.addEventListener("click", () => setColWidth(col, m));
        pill.appendChild(b);
      }
      strip.appendChild(pill);
      colctlEl.appendChild(strip);
    }
  }

  function setColWidth(col, m) {
    if (m === (col === 0 ? 2 : 1)) delete cols[col];
    else cols[col] = m;
    redraw();
    scheduleSave();
  }

  // Fold buttons sit in the margin left of each text box, next to every line that has children.
  function renderFolds() {
    foldsEl.replaceChildren();
    const c = canvas.getBoundingClientRect();
    for (const host of allHosts()) {
      const box = host.closest(".box");
      if (box && box.style.display === "none") continue;
      const hostLeft = host.getBoundingClientRect().left - c.left;
      lineInfo(host).forEach((l, k) => {
        if (!l.parent || l.hidden) return;
        const rect = lineRect(l);
        const top = l.el ? rect.top - c.top : rect.top - c.top - (LINE_H - rect.height) / 2;
        const b = document.createElement("button");
        b.type = "button";
        b.className = "fold-btn" + (l.folded ? " collapsed" : "");
        b.textContent = l.folded ? "\u25B8" : "\u25BE";
        b.title = l.folded ? "Expand" : "Collapse";
        b.setAttribute("aria-label", b.title);
        b.style.left = hostLeft - (box ? 20 : 28) + "px";
        b.style.top = top + "px";
        b.addEventListener("mousedown", (e) => e.preventDefault()); // keep the caret where it is
        b.title += " (Shift+click: include everything inside)";
        b.addEventListener("click", (ev) => toggleFold(host, k, ev.shiftKey));
        foldsEl.appendChild(b);
      });
    }
  }

  // Fold or unfold line k. With `deep`, every parent line inside it gets the same state.
  function toggleFold(host, k, deep = false) {
    let lines = lineInfo(host);
    let l = lines[k];
    if (!l || !l.parent) return;
    if (!l.el) {
      // the loose first line gets a <div> so it can carry the fold flag
      ensureFirstLineDiv(host, true);
      lines = lineInfo(host);
      l = lines[k];
      if (!l || !l.el) return;
    }
    const fold = !l.folded;
    const mark = (line) => {
      if (fold) line.el.dataset.folded = "1";
      else delete line.el.dataset.folded;
    };
    mark(l);
    if (deep) {
      for (let j = k + 1; j < lines.length; j++) {
        if (lines[j].blank) continue;
        if (lines[j].indent <= l.indent) break;
        if (lines[j].parent && lines[j].el) mark(lines[j]);
      }
    }
    host.dispatchEvent(new Event("input", { bubbles: true }));
  }

  // Alt+Z: fold or unfold the line the caret is on, or the parent of the line it is on.
  function foldAtCaret() {
    const host = editableHost();
    const sel = window.getSelection();
    if (!host || !sel.rangeCount) return;
    const node = sel.anchorNode;
    const lines = lineInfo(host);
    let k = lines.findIndex((l) => l.nodes.some((n) => n.contains(node)));
    if (k < 0) return;
    if (!lines[k].parent) {
      let j = k - 1;
      while (j >= 0 && (lines[j].blank || lines[j].indent >= lines[k].indent)) j--;
      if (j < 0) return;
      k = j;
    }
    toggleFold(host, k);
    // if the caret ended up inside what is now hidden, move it to the end of the folded line
    const after = lineInfo(host)[k];
    const at = sel.anchorNode && (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement);
    if (after && after.el && after.folded && at && at.closest(".fold-hidden")) {
      const r = document.createRange();
      r.selectNodeContents(after.el);
      r.collapse(false);
      sel.removeAllRanges();
      sel.addRange(r);
    }
  }

  function firstTextIn(node) {
    if (node.nodeType === 3) return node;
    const w = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    return w.nextNode();
  }

  // Tab / Shift+Tab with a selection: indent or outdent every selected line.
  function indentSelection(host, range, outdent) {
    let lines = lineInfo(host).filter((l) => !l.blank && l.nodes.some((n) => range.intersectsNode(n)));
    // a selection that ends at the very start of a line does not include that line
    lines = lines.filter((l) => {
      const r = document.createRange();
      r.setStartBefore(l.nodes[0]);
      r.setEnd(range.endContainer, range.endOffset);
      return r.toString() !== "";
    });
    for (const l of lines) {
      if (outdent) {
        let first = null;
        for (const n of l.nodes) {
          first = firstTextIn(n);
          if (first) break;
        }
        const m = first && /^( {1,4}|\t)/.exec(first.data);
        if (m) first.deleteData(0, m[0].length);
      } else {
        const t = document.createTextNode(INDENT);
        if (l.el) l.el.insertBefore(t, l.el.firstChild);
        else host.insertBefore(t, l.nodes[0]);
      }
    }
    host.dispatchEvent(new Event("input", { bubbles: true }));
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
      // a new line under a folded line would capture its hidden children: unfold first
      if (ln.block !== host && ln.block.dataset.folded) {
        delete ln.block.dataset.folded;
        host.dispatchEvent(new Event("input", { bubbles: true })); // refresh what is hidden
      }
      const m = BULLET.exec(ln.before);
      if (!m) {
        // not a list line: a new line keeps the indentation of the one above
        const indent = /^[ \t]+/.exec(ln.before);
        if (!indent) return false;
        if (ln.before.trim() === "") {
          // Enter on an empty indented line keeps the indent once more; if the line above is
          // empty too (this is the third Enter) it falls back to a new line with no indent
          if (ln.after.trim() !== "") return false;
          const lines = lineInfo(host);
          const k = lines.findIndex((l) => l.el === ln.block);
          if (k <= 0 || lines[k - 1].blank) return false;
        }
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
      const sel = window.getSelection();
      if (sel.rangeCount && !sel.isCollapsed) {
        indentSelection(host, sel.getRangeAt(0), e.shiftKey);
        return true;
      }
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
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === "KeyS") {
      e.preventDefault(); // not the browser's "save page"
      save(true);
      return;
    }
    if (e.key === "Escape" && !historyEl.hidden) {
      closeHistory();
      return;
    }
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
    else if (e.code === "KeyZ") { e.preventDefault(); foldAtCaret(); }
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

  function rgbOf(str) {
    if (!str) return null;
    let m = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?/.exec(str);
    if (m) return m[4] !== undefined && parseFloat(m[4]) === 0 ? null : [+m[1], +m[2], +m[3]];
    m = /^#([0-9a-f]{6})$/i.exec(str.trim());
    return m ? [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)) : null;
  }
  const sameColor = (a, b) => !!a && !!b && a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

  // the text nodes that are really selected (not just touched at their edge)
  function selectedTextNodes(range) {
    const out = [];
    const c = range.commonAncestorContainer;
    const w = document.createTreeWalker(c.nodeType === 1 ? c : c.parentNode, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      if (!range.intersectsNode(n)) continue;
      const from = n === range.startContainer ? range.startOffset : 0;
      const to = n === range.endContainer ? range.endOffset : n.length;
      if (to > from && n.data.slice(from, to).trim()) out.push(n);
    }
    return out;
  }

  // Is this text visibly formatted? A highlight is a background, so look for the nearest
  // non-transparent one above it; a color is inherited, so the parent's computed color is enough.
  function hasFormat(node, f) {
    let el = node.parentElement;
    if (f.cmd === "foreColor") return sameColor(rgbOf(getComputedStyle(el).color), rgbOf(f.on));
    for (; el && !el.matches("#editor, .box-body"); el = el.parentElement) {
      const bg = rgbOf(getComputedStyle(el).backgroundColor);
      if (bg) return sameColor(bg, rgbOf(f.on));
    }
    return false;
  }

  function toggleFormat(f) {
    const a = document.activeElement;
    if (!a || !a.closest || !a.closest("#editor, .box-body")) return;
    document.execCommand("styleWithCSS", false, true);
    const sel = window.getSelection();
    let allOn;
    if (sel.rangeCount && !sel.isCollapsed) {
      const nodes = selectedTextNodes(sel.getRangeAt(0));
      allOn = nodes.length > 0 && nodes.every((n) => hasFormat(n, f)); // mixed selections get it applied
    } else {
      allOn = sameColor(rgbOf(document.queryCommandValue(f.cmd)), rgbOf(f.on));
    }
    document.execCommand(f.cmd, false, allOn ? f.off : f.on);
  }

  window.addEventListener("resize", redraw);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { widthCache.clear(); redraw(); });

  init();
})();
