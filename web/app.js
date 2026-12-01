(() => {
  const canvas = document.getElementById("canvas");
  const svg = document.getElementById("lines");
  const boxesEl = document.getElementById("boxes");
  // Notes files draw every box on the canvas. A transcript file splits the canvas into two panes that
  // scroll on their own: the root boxes (the transcript) on the left, the notes on the right. In a
  // notes file the two layers are transparent wrappers (display: contents), so nothing changes.
  const leftPane = document.getElementById("tr-left");
  const rightPane = document.getElementById("tr-right");
  const leftContent = document.getElementById("tr-left-content");
  const rightContent = document.getElementById("tr-right-content");
  let transcript = false; // the open file is a transcript file
  const layerFor = (b) => (b.root ? leftContent : rightContent);
  function clearBoxes() {
    leftContent.replaceChildren();
    rightContent.replaceChildren();
  }
  function setTranscript(on) {
    transcript = on;
    document.body.classList.toggle("transcript-mode", on);
    if (!on) {
      leftPane.style.flexBasis = "";
      leftContent.style.minHeight = rightContent.style.minHeight = rightContent.style.minWidth = "";
    } else {
      canvas.style.minWidth = canvas.style.minHeight = "";
    }
  }
  const linkBtn = document.getElementById("link-btn");
  const statusEl = document.getElementById("status");
  const NS = "http://www.w3.org/2000/svg";

  // boxes: id -> { x, y, html }  (x/y relative to the canvas)
  let boxes = {};
  let rootOrder = []; // ids of the root boxes (column 0), top to bottom; they are entries of `boxes` with root: true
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

  let dirty = false;        // there are edits that are not on the server yet
  let maxWaitTimer = null;

  // Autosave: 0.4 s after you stop typing, at most 3 s after the first unsaved edit even if you
  // never pause, immediately when you switch tabs or windows, and a keep-alive save on close.
  function scheduleSave() {
    dirty = true;
    clearTimeout(saveTimer);
    statusEl.textContent = "Unsaved";
    saveTimer = setTimeout(save, 400);
    if (!maxWaitTimer) maxWaitTimer = setTimeout(save, 3000);
  }

  // What gets saved. A video that is playing is saved as its card again (the player is not kept).
  function payload() {
    if (sheet) return { name: current.name, type: "sheet", sheet };
    const strip = (h) => h.replace(/<iframe[\s\S]*?<\/iframe>/gi, "");
    const bx = {};
    for (const [id, b] of Object.entries(boxes)) if (!b.root) bx[id] = { ...b, html: strip(b.html || "") };
    const roots = rootOrder.filter((id) => boxes[id]).map((id) => ({ id, html: strip(boxes[id].html || ""), gap: boxes[id].gap || 0 }));
    const out = { name: current.name, html: "", roots, boxes: bx, cols };
    if (transcript) out.type = "transcript";
    return out;
  }

  // manual = Cmd/Ctrl+S: also asks the server for a version of this exact text (it makes none
  // when the newest version already has the same text).
  async function save(manual = false) {
    clearTimeout(saveTimer);
    clearTimeout(maxWaitTimer);
    maxWaitTimer = null;
    if (!current) return null;
    dirty = false;
    try {
      const res = await api(`/api/files/${current.id}${manual === true ? "?manual=1" : ""}`, withBody("PUT", payload()));
      statusEl.textContent = manual === true
        ? res && res.version === "created" ? "Version saved" : "Saved \u00B7 nothing new to version"
        : dirty ? "Unsaved" : "Saved";
      return res;
    } catch (_) {
      dirty = true;
      statusEl.textContent = "Save failed, retrying";
      saveTimer = setTimeout(save, 5000);
      return null;
    }
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && dirty) save();
  });
  window.addEventListener("blur", () => { if (dirty) save(); });
  window.addEventListener("pagehide", () => {
    if (dirty && current) {
      fetch(`/api/files/${current.id}`, { ...withBody("PUT", payload()), keepalive: true }).catch(() => {});
    }
  });
  window.addEventListener("beforeunload", (e) => {
    if (dirty) {
      e.preventDefault();
      e.returnValue = "";
    }
  });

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
    if (data.type === "sheet") {
      setTranscript(false);
      boxes = {};
      rootOrder = [];
      cols = {};
      clearBoxes();
      showSheet(data.sheet || {});
      window.scrollTo(0, 0);
      renderFiles();
      loadBacklinks();
      statusEl.textContent = "";
      return;
    }
    hideSheet();
    setTranscript(data.type === "transcript");
    cols = data.cols || {};
    boxes = {};
    rootOrder = [];
    // files from before root boxes kept the root text in one piece (`html`): split it into boxes at
    // runs of two or more blank lines. The linked-word ids stay the same, so every link keeps working.
    const migrated = !data.roots;
    for (const r of data.roots || (data.html ? splitRootHtml(data.html) : [])) {
      boxes[r.id] = { root: true, col: 0, off: 0, html: r.html, gap: r.gap || 0 };
      rootOrder.push(r.id);
    }
    for (const [bid, b] of Object.entries(data.boxes || {})) boxes[bid] = b;
    if (!rootOrder.length) {
      const rid = newId(); // an empty file still gets one box to type in
      boxes[rid] = { root: true, col: 0, off: 0, html: "" };
      rootOrder.push(rid);
    }
    clearBoxes();
    for (const rid of rootOrder) renderBox(rid);
    for (const bid of Object.keys(boxes)) if (!boxes[bid].root) renderBox(bid);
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
    if (realigned || (migrated && data.html)) scheduleSave();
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
    name.textContent = (f.kind === "sheet" ? "\u229E " : f.kind === "transcript" ? "\u2630 " : "") + f.name;
    name.title = f.name + (f.kind === "sheet" ? " (sheet)" : f.kind === "transcript" ? " (transcript notes)" : "");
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

  async function newSheet() {
    const name = (prompt("Sheet name", "Sheet") || "").trim();
    if (name) await createFile(name, "", "sheet");
  }

  async function newTranscript() {
    const name = (prompt("Name of the transcript notes", "Lecture") || "").trim();
    if (name) await createFile(name, "", "transcript");
  }

  async function addChild(f) {
    const name = (prompt(`New file inside "${f.name}"`, "Untitled") || "").trim();
    if (name) await createFile(name, f.id);
  }

  async function createFile(name, parent = "", kind = "") {
    try {
      const f = await api("/api/files", withBody("POST", { name, parent, kind }));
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
  document.getElementById("new-sheet").addEventListener("click", newSheet);
  document.getElementById("new-transcript").addEventListener("click", newTranscript);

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
    el.className = "box" + (b.root ? " root" : "");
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
    del.title = b.root ? "Delete this box" : "Delete note";
    del.setAttribute("aria-label", del.title);
    del.textContent = "×";
    bar.append(label, del);

    const body = document.createElement("div");
    body.className = "box-body";
    body.setAttribute("contenteditable", "true");
    body.spellcheck = false;
    // older saves stored plain text in `text`
    body.innerHTML = b.html != null ? b.html : esc(b.text || "");

    // in a transcript file every note shows where it came from; clicking it scrolls the text there
    const src = document.createElement("div");
    src.className = "box-src";
    src.title = "Show this in the text it came from";
    src.hidden = true;
    src.addEventListener("click", () => revealAnchor(id));
    if (b.root) el.append(bar, body);
    else el.append(bar, src, body);
    layerFor(b).appendChild(el);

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
    if (b.root) {
      // the strip spaces the box out (the order never changes); the grip on the left reorders
      bar.title = "Drag down for more space above this box; double-click resets it. Drag the grip on the left to reorder.";
      bar.addEventListener("pointerdown", (e) => startGapDrag(e, id, bar));
      bar.addEventListener("dblclick", () => {
        if (boxes[id] && boxes[id].gap) {
          boxes[id].gap = 0;
          redraw();
          scheduleSave();
        }
      });
      const grip = document.createElement("div");
      grip.className = "box-grip";
      grip.textContent = "\u22EE\u22EE";
      grip.title = "Drag to reorder (or Alt+Up / Alt+Down)";
      grip.addEventListener("pointerdown", (e) => startRootDrag(e, id, el, grip));
      el.appendChild(grip);
    } else {
      // in a transcript file the first column of notes is stacked in transcript order: the strip spaces it
      bar.addEventListener("pointerdown", (e) => (transcript && boxes[id] && boxes[id].col === 1 ? startGapDrag(e, id, bar) : startDrag(e, id, el, bar)));
    }
  }

  /* ---------- undo for deleted notes ---------- */

  // Snapshots taken just before a note is deleted with the × button.
  // Ctrl/Cmd+Z restores them as long as nothing else was edited since.
  const undoStack = [];
  let deletionIsLatest = false;

  function pushUndo() {
    undoStack.push({
      order: rootOrder.slice(),
      boxes: JSON.parse(JSON.stringify(boxes)),
    });
    if (undoStack.length > 50) undoStack.shift();
    deletionIsLatest = true;
  }

  function undoDelete() {
    const snap = undoStack.pop();
    if (!snap) return;
    boxes = snap.boxes;
    rootOrder = snap.order;
    clearBoxes();
    for (const id of rootOrder) renderBox(id);
    for (const id of Object.keys(boxes)) if (!boxes[id].root) renderBox(id);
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
    if (boxes[id] && boxes[id].root) {
      const below = rootOrder[rootOrder.indexOf(id) + 1];
      if (below && boxes[below]) boxes[below].gap = (boxes[below].gap || 0) + (boxes[id].gap || 0); // keep the layout from jumping
    }
    rootOrder = rootOrder.filter((x) => x !== id);
    delete boxes[id];
    if (!rootOrder.length) newRoot(0, ""); // there is always at least one root box
    if (!silent) {
      redraw();
      scheduleSave();
    }
  }

  // Create a root box at position `index` (no redraw); addRootBox also focuses it and saves.
  function newRoot(index, html) {
    const id = newId();
    boxes[id] = { root: true, col: 0, off: 0, html };
    rootOrder.splice(index, 0, id);
    renderBox(id);
    syncRootDom();
    return id;
  }

  // keep the root boxes in the page in the same order as on screen, so Tab goes top to bottom
  function syncRootDom() {
    const els = rootOrder.map(boxEl).filter(Boolean);
    if (els.every((el, i) => el === leftContent.querySelectorAll(".box.root")[i])) return;
    const focused = document.activeElement;
    let anchorEl = leftContent.firstChild;
    els.forEach((el) => {
      if (el !== anchorEl) leftContent.insertBefore(el, anchorEl);
      else anchorEl = anchorEl.nextSibling;
    });
    if (focused && focused !== document.activeElement && focused.isConnected) focused.focus();
  }

  function addRootBox(index, html = "") {
    const id = newRoot(index, html);
    redraw();
    focusBox(id);
    scheduleSave();
    return id;
  }

  // Break old single-piece root text into root boxes (blocks separated by two or more blank lines).
  function splitRootHtml(html) {
    const tmp = document.createElement("div");
    tmp.innerHTML = html;
    ensureFirstLineDiv(tmp, true);
    return blocksOf(lineInfo(tmp)).map((blk) => ({ id: newId(), html: blk.map((l) => l.el.outerHTML).join("") }));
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

  // Drag the strip of a root box: it only changes the space above that box (in steps of 8px, never
  // less than none). The order never changes and boxes never overlap: the ones below move with it.
  function startGapDrag(e, id, bar) {
    if (e.target.closest(".box-del")) return;
    e.preventDefault();
    bar.setPointerCapture(e.pointerId);
    const startY = e.clientY;
    const startGap = boxes[id].gap || 0;
    setActive(id);
    const move = (ev) => {
      boxes[id].gap = Math.max(0, Math.round((startGap + ev.clientY - startY) / 8) * 8);
      redraw();
    };
    const up = () => {
      bar.removeEventListener("pointermove", move);
      bar.removeEventListener("pointerup", up);
      bar.removeEventListener("pointercancel", up);
      deletionIsLatest = false;
      scheduleSave();
    };
    bar.addEventListener("pointermove", move);
    bar.addEventListener("pointerup", up);
    bar.addEventListener("pointercancel", up);
  }

  // Alt+Up / Alt+Down: move the box you are typing in one place up or down.
  function moveRootBy(id, delta) {
    const i = rootOrder.indexOf(id);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= rootOrder.length) return;
    const sel = window.getSelection();
    const r = sel.rangeCount ? sel.getRangeAt(0) : null;
    const saved = r && [r.startContainer, r.startOffset, r.endContainer, r.endOffset];
    rootOrder.splice(i, 1);
    rootOrder.splice(j, 0, id);
    syncRootDom();
    redraw();
    const body = boxEl(id).querySelector(".box-body");
    body.focus();
    if (saved && body.contains(saved[0])) sel.setBaseAndExtent(saved[0], saved[1], saved[2], saved[3]);
    scheduleSave();
  }

  // Drag the grip of a root box: reorder. The others make room live; it lands where its middle is.
  function startRootDrag(e, id, el, bar) {
    if (e.target.closest(".box-del")) return;
    e.preventDefault();
    bar.setPointerCapture(e.pointerId);
    const startY = e.clientY;
    const startTop = el.offsetTop;
    const h = el.offsetHeight;
    rootDrag = { id, top: startTop, h, index: rootOrder.indexOf(id) };
    el.classList.add("dragging");
    setActive(id);

    const move = (ev) => {
      rootDrag.top = Math.max(0, startTop + ev.clientY - startY);
      const center = rootDrag.top + h / 2;
      let y = rootTopOffset();
      let idx = 0;
      for (const oid of rootOrder) {
        if (oid === id || !boxEl(oid)) continue;
        const oh = boxEl(oid).offsetHeight;
        if (y + oh / 2 < center) idx++;
        y += oh + ROOT_GAP;
      }
      rootDrag.index = idx;
      redraw();
    };
    const up = () => {
      bar.removeEventListener("pointermove", move);
      bar.removeEventListener("pointerup", up);
      bar.removeEventListener("pointercancel", up);
      const order = rootOrder.filter((x) => x !== id);
      order.splice(rootDrag.index, 0, id);
      rootOrder = order;
      rootDrag = null;
      syncRootDom();
      el.classList.remove("dragging");
      deletionIsLatest = false;
      redraw();
      scheduleSave();
    };
    bar.addEventListener("pointermove", move);
    bar.addEventListener("pointerup", up);
    bar.addEventListener("pointercancel", up);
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
  const ROOT_GAP = 44; // space between two root boxes (the hover strip of the lower box and the "+" use it)
  let rootDrag = null; // { id, top, h, index } while a root box is being dragged
  const rootTopOffset = () => (transcript ? 44 : parseFloat(getComputedStyle(canvas).paddingTop) || 40);
  const rootLeftOffset = () => (transcript ? 56 : parseFloat(getComputedStyle(canvas).paddingLeft) || 48);
  const NOTE_PAD = 36;  // transcript files: space left of the first column of notes (connector lines run here)
  const NOTE_GAP = 22;  // transcript files: space between two notes of the first column
  function colLeft(col) {
    if (transcript && col >= 1) {
      let x = NOTE_PAD;
      for (let k = 1; k < col; k++) x += colWidth(k) + GAP;
      return x;
    }
    let x = rootLeftOffset();
    if (col === 0) return x;
    x += colWidth(0) + GAP;
    for (let k = 1; k < col; k++) x += colWidth(k) + GAP;
    return x;
  }

  function depthOf(id, seen = new Set()) {
    if (boxes[id] && boxes[id].root) return 0;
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
    const c = canvas.getBoundingClientRect();
    // column 0: the root boxes, stacked in order (a dragged one follows the pointer, the rest open a gap)
    const order = rootDrag ? rootOrder.filter((id) => id !== rootDrag.id) : rootOrder;
    let ry = rootTopOffset();
    order.forEach((id, i) => {
      const el = boxEl(id);
      if (!el) return;
      if (rootDrag && i === rootDrag.index) ry += rootDrag.h + ROOT_GAP;
      ry += boxes[id].gap || 0; // extra space you dragged in above this box
      Object.assign(boxes[id], { col: 0, y: ry });
      el.style.display = "";
      el.style.width = colWidth(0) + "px";
      el.style.left = colLeft(0) + "px";
      el.style.top = ry + "px";
      ry += el.offsetHeight + ROOT_GAP;
    });
    if (rootDrag && boxEl(rootDrag.id)) {
      const el = boxEl(rootDrag.id);
      boxes[rootDrag.id].y = rootDrag.top;
      el.style.width = colWidth(0) + "px";
      el.style.left = colLeft(0) + "px";
      el.style.top = rootDrag.top + "px";
    }
    if (transcript) leftPane.style.flexBasis = rootLeftOffset() + colWidth(0) + 56 + "px";
    const byCol = {};
    for (const id of Object.keys(boxes)) {
      const el = boxEl(id);
      if (!el || boxes[id].root) continue;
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
      // transcript files: the first column of notes is a list in the order of the words in the text,
      // not level with them (the text is long and scrolls on its own); `gap` is the space you added above
      if (transcript && col === 1) {
        ids.sort((x, y) => {
          const ax = anchor(x);
          const ay = anchor(y);
          if (ax && ay) return ax.compareDocumentPosition(ay) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
          return ax ? -1 : ay ? 1 : (boxes[x].y || 0) - (boxes[y].y || 0);
        });
        let ny = rootTopOffset();
        for (const id of ids) {
          const b = boxes[id];
          ny += b.gap || 0;
          Object.assign(b, { y: ny, ideal: ny, floor: ny });
          boxEl(id).style.top = ny + "px";
          ny += boxEl(id).offsetHeight + NOTE_GAP;
        }
        continue;
      }
      const cr = (transcript ? rightContent : canvas).getBoundingClientRect(); // where this column's coordinates start
      for (const id of ids) {
        const b = boxes[id];
        const a = anchor(id);
        const r = a && a.getClientRects()[0];
        if (r) {
          // top of the text's line box (not of the glyph box), so the first lines are level
          const lh = parseFloat(getComputedStyle(a).lineHeight) || r.height;
          b.ideal = r.top - cr.top - (lh - r.height) / 2;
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
    if (transcript) {
      let lh = 0;
      let rh = 0;
      let rw = 0;
      for (const id of Object.keys(boxes)) {
        const el = boxEl(id);
        if (!el || el.style.display === "none") continue;
        if (boxes[id].root) lh = Math.max(lh, boxes[id].y + el.offsetHeight);
        else {
          rh = Math.max(rh, boxes[id].y + el.offsetHeight);
          rw = Math.max(rw, el.offsetLeft + el.offsetWidth);
        }
      }
      leftContent.style.minHeight = lh + 240 + "px";
      rightContent.style.minHeight = rh + 240 + "px";
      rightContent.style.minWidth = rw + 80 + "px";
      return;
    }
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

  // Connector: from the end of the linked text (the end of its last line) straight out along the
  // underline to the gap before the note's column, then vertically to the note's first line, then
  // into the note. For a one-line link that is level with its note the line is perfectly straight.
  function redraw() {
    if (sheet) {
      drawSheetLinks();
      return;
    }
    for (const host of allHosts()) {
      ensureFirstLineDiv(host);
      applyFolds(host);
      applyHang(host);
      host.classList.toggle("is-empty", host.textContent.trim() === "" && !host.querySelector("img"));
    }
    layout();
    fitCanvas();
    redrawOverlays();
  }

  // Everything drawn over the boxes (lines, fold arrows, "+" strips, column widths). It depends on where
  // things are on screen, so it is also redone when either pane of a transcript file scrolls.
  function redrawOverlays() {
    if (sheet) return;
    drawConnectors();
    renderFolds();
    renderColControls();
    renderAddStrips();
  }

  let overlayQueued = false;
  function scheduleOverlays() {
    if (overlayQueued) return;
    overlayQueued = true;
    requestAnimationFrame(() => {
      overlayQueued = false;
      redrawOverlays();
    });
  }
  leftPane.addEventListener("scroll", scheduleOverlays, { passive: true });
  rightPane.addEventListener("scroll", scheduleOverlays, { passive: true });

  // a point of the canvas, kept inside the visible part of a pane (and whether it had to move)
  function clampToPane(yCanvas, pane, c) {
    const pr = pane.getBoundingClientRect();
    const lo = pr.top - c.top + 2;
    const hi = pr.bottom - c.top - 2;
    return yCanvas < lo ? [lo, true] : yCanvas > hi ? [hi, true] : [yCanvas, false];
  }

  function drawConnectors() {
    svg.replaceChildren();
    const c = canvas.getBoundingClientRect();
    for (const id of Object.keys(boxes)) {
      const a = anchor(id);
      const el = boxEl(id);
      if (el) el.classList.toggle("orphan", !a && !boxes[id].root);
      const src = el && el.querySelector(".box-src");
      if (src) {
        const t = a ? a.textContent.replace(/\s+/g, " ").trim() : "";
        const text = "\u21A9 " + (t.length > 90 ? t.slice(0, 90) + "\u2026" : t);
        if (src.textContent !== text) src.textContent = text;
        src.hidden = !transcript || !a;
      }
      if (!a || !el) continue;
      const label = el.querySelector(".box-bar span");
      if (label.textContent !== a.textContent) label.textContent = a.textContent;

      if (el.style.display === "none") continue;
      const rects = a.getClientRects();
      if (!rects.length) continue;
      const first = rects[0];
      const last = rects[rects.length - 1];
      const br = el.getBoundingClientRect();
      const bx = transcript ? br.left - c.left : el.offsetLeft;
      let ax = last.right - c.left;                   // from the end of the linked text
      let ay = last.bottom - c.top - 2;               // along the underline of its last line
      let ty;                                         // into the note's first line
      if (transcript) {
        const lineOffset = (first.bottom - first.top + LINE_H) / 2 - 2;
        ty = br.top - c.top + (src && !src.hidden ? src.offsetHeight / 2 : lineOffset);
      } else {
        ty = el.offsetTop + (first.bottom - c.top - 2 - boxes[id].ideal);
      }
      let far = false;
      if (transcript) {
        // a word scrolled out of its pane (or a note out of its pane): the line stops at the pane's edge
        const pa = a.closest(".tr-pane");
        const pn = el.closest(".tr-pane");
        let f1;
        let f2;
        if (pa) [ay, f1] = clampToPane(ay, pa, c);
        if (pn) [ty, f2] = clampToPane(ty, pn, c);
        far = !!(f1 || f2);
      }
      const vx = Math.max(ax, bx - (transcript ? NOTE_PAD / 2 : GAP / 2));

      const path = document.createElementNS(NS, "path");
      path.setAttribute("d", `M ${ax} ${ay} H ${vx} V ${ty} H ${bx}`);
      path.dataset.id = id;
      if (far) path.classList.add("off");
      if (hotIds.has(id)) path.classList.add("hot");
      svg.appendChild(path);
    }
  }

  // Scroll the pane that holds `el` so that `el` is in view (about a third from the top).
  function bringIntoView(el) {
    const pane = el.closest(".tr-pane");
    if (!pane || !transcript) {
      if (el.scrollIntoView) el.scrollIntoView({ block: "center", behavior: "smooth" });
      return;
    }
    const pr = pane.getBoundingClientRect();
    const er = el.getClientRects()[0] || el.getBoundingClientRect();
    const top = Math.max(0, pane.scrollTop + (er.top - pr.top) - pr.height / 3);
    let left = pane.scrollLeft;
    if (er.right > pr.right - 12) left += er.right - pr.right + 40;
    else if (er.left < pr.left + 12) left = Math.max(0, left - (pr.left - er.left) - 40);
    if (pane.scrollTo) pane.scrollTo({ top, left, behavior: "smooth" });
    else {
      pane.scrollTop = top;
      pane.scrollLeft = left;
    }
  }

  // Click the "source" of a note (or its link): the text it came from scrolls into view and flashes.
  function revealAnchor(id) {
    const a = anchor(id);
    if (!a) return;
    bringIntoView(a);
    a.classList.add("flash");
    setTimeout(() => a.classList.remove("flash"), 1300);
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
      const hasImg = l.nodes.some((n) => n.nodeType === 1 && (n.tagName === "IMG" || n.querySelector("img, .yt")));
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

  const allHosts = () => Array.from(boxesEl.querySelectorAll(".box-body"));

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
    const cs = getComputedStyle(boxesEl.querySelector(".box-body") || canvas);
    measurer.style.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    measurer.textContent = str.replace(/\t/g, INDENT);
    const w = measurer.getBoundingClientRect().width;
    widthCache.set(str, w);
    return w;
  }

  function applyHang(host) {
    for (const l of lineInfo(host)) {
      if (!l.el) continue;
      const px = Math.round(textWidth(prefixOf(l.el.textContent)) * 10) / 10;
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

  // Boxes in the root text: lines stay in one box until a run of two or more blank lines (that is,
  // three Enters). A single blank line, or a change of indentation, does not start a new box.
  // (Folding still works by indentation inside a box: a line with deeper lines under it folds them.)
  function blocksOf(lines) {
    const blocks = [];
    let cur = [];
    let blanks = 0;
    const done = () => {
      while (cur.length && cur[cur.length - 1].blank) cur.pop();
      if (cur.length) blocks.push(cur);
      cur = [];
    };
    for (const l of lines) {
      if (l.blank) {
        blanks++;
        if (cur.length) cur.push(l);
        continue;
      }
      if (blanks >= 2) done();
      blanks = 0;
      cur.push(l);
    }
    done();
    return blocks;
  }

  // A "+" appears between root boxes (and before the first, after the last) when you hover the gap.
  const addboxEl = document.getElementById("addbox");
  function renderAddStrips() {
    addboxEl.replaceChildren();
    if (rootDrag) return;
    if (transcript) {
      const c = canvas.getBoundingClientRect();
      const pr = leftPane.getBoundingClientRect();
      const firstEl = boxEl(rootOrder[0]);
      if (!firstEl) return;
      const fr = firstEl.getBoundingClientRect();
      const put = (index, yView) => {
        if (yView < pr.top + 6 || yView > pr.bottom - 10) return; // out of sight
        const strip = document.createElement("div");
        strip.className = "add-strip";
        strip.style.left = fr.left - c.left + "px";
        strip.style.width = fr.width + "px";
        strip.style.top = yView - c.top - 7 + "px";
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = "+";
        b.title = "Add a box here";
        b.setAttribute("aria-label", "Add a box here");
        b.addEventListener("click", () => addRootBox(index));
        strip.appendChild(b);
        addboxEl.appendChild(strip);
      };
      put(0, fr.top - ROOT_GAP / 2);
      rootOrder.forEach((id, i) => {
        const el = boxEl(id);
        if (el) put(i + 1, el.getBoundingClientRect().bottom + ROOT_GAP / 2);
      });
      return;
    }
    const left = colLeft(0);
    const width = colWidth(0);
    const make = (index, y) => {
      const strip = document.createElement("div");
      strip.className = "add-strip";
      strip.style.left = left + "px";
      strip.style.width = width + "px";
      strip.style.top = Math.max(0, y - 7) + "px";
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = "+";
      b.title = "Add a box here";
      b.setAttribute("aria-label", "Add a box here");
      b.addEventListener("click", () => addRootBox(index));
      strip.appendChild(b);
      addboxEl.appendChild(strip);
    };
    make(0, Math.max(10, rootTopOffset() - ROOT_GAP / 2));
    rootOrder.forEach((id, i) => {
      const el = boxEl(id);
      if (el) make(i + 1, el.offsetTop + el.offsetHeight + ROOT_GAP / 2);
    });
  }

  // A strip at the top of each column; hover it to choose 1x or 2x width for that column.
  function renderColControls() {
    colctlEl.replaceChildren();
    const used = new Set([0]);
    for (const id of Object.keys(boxes)) {
      const el = boxEl(id);
      if (el && el.style.display !== "none") used.add(boxes[id].col || 1);
    }
    const cc = canvas.getBoundingClientRect();
    for (const col of [...used].sort((x, y) => x - y)) {
      const strip = document.createElement("div");
      strip.className = "col-ctl";
      strip.style.left = colLeft(col) + "px";
      strip.style.width = colWidth(col) + "px";
      if (transcript) {
        // at the top of the pane, over the column (wherever the pane is scrolled to)
        const first = Object.keys(boxes).map(boxEl).find((el) => el && el.style.display !== "none" && (boxes[el.dataset.id].col || 1) === col);
        const pane = col === 0 ? leftPane : rightPane;
        const pr = pane.getBoundingClientRect();
        if (!first) continue;
        const fr = first.getBoundingClientRect();
        if (fr.left > pr.right - 60 || fr.right < pr.left + 40) continue;
        strip.style.left = fr.left - cc.left + "px";
        strip.style.width = fr.width + "px";
        strip.style.top = pr.top - cc.top + 6 + "px";
      }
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
        if (transcript) {
          const pr = host.closest(".tr-pane").getBoundingClientRect(); // lines scrolled out of the pane get no arrow
          if (top + c.top < pr.top + 2 || top + c.top > pr.bottom - 14) return;
        }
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

  function legacyCopy(text) {
    const sel = window.getSelection();
    const keep = sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;opacity:0;top:0;left:0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    if (keep) {
      sel.removeAllRanges();
      sel.addRange(keep);
    }
  }

  function writeClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).catch(() => legacyCopy(text));
    else legacyCopy(text);
  }

  // Cmd/Ctrl+X with nothing selected cuts the whole line, like VS Code. The clipboard gets the line
  // plus a newline, so pasting puts it on a line of its own. A folded line takes its hidden children.
  function cutLine(host) {
    const sel = window.getSelection();
    if (!sel.rangeCount || !sel.isCollapsed) return false;
    const ln = lineAtCaret(host);
    if (!ln || ln.block === host) return false;
    const lines = lineInfo(host);
    const k = lines.findIndex((l) => l.el === ln.block);
    if (k < 0) return false;
    let last = k;
    if (lines[k].folded && lines[k].parent) {
      for (let j = k + 1; j < lines.length; j++) {
        if (!lines[j].blank && lines[j].indent <= lines[k].indent) break;
        last = j;
      }
      while (last > k && lines[last].blank) last--;
    }
    const text = lines.slice(k, last + 1).map((l) => l.el.textContent).join("\n") + "\n";
    const r = document.createRange();
    const lastEl = lines[last].el;
    if (last + 1 < lines.length) {
      r.setStart(lines[k].el, 0);
      r.setEnd(lines[last + 1].el, 0); // up to the start of the next line: the line break goes too
    } else if (k > 0) {
      const prev = lines[k - 1].el;
      r.setStart(prev, prev.childNodes.length);
      r.setEnd(lastEl, lastEl.childNodes.length);
    } else {
      r.selectNodeContents(lines[k].el);
    }
    sel.removeAllRanges();
    sel.addRange(r);
    document.execCommand("delete"); // through the browser, so Ctrl+Z brings the line back
    writeClipboard(text);
    return true;
  }

  // Tab / Shift+Tab with a selection: indent or outdent every selected line.
  function indentSelection(host, range, outdent) {
    const all = lineInfo(host);
    let lines = all.filter((l) => !l.blank && l.nodes.some((n) => range.intersectsNode(n)));
    // a selection that ends at the very start of a line does not include that line
    lines = lines.filter((l) => {
      const r = document.createRange();
      r.setStartBefore(l.nodes[0]);
      r.setEnd(range.endContainer, range.endOffset);
      return r.toString() !== "";
    });
    for (const l of lines) {
      if (retargetNumber(all, all.indexOf(l), outdent ? -1 : 1)) continue; // numbered line: indent + renumber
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

  const INDENT = "    "; // what Tab inserts or indents by

  // ----- list markers -----
  // A list line starts with a bullet (- * $ ^) or a number, then a space, optionally followed by an
  // emoji. Numbered lists change style with depth: 1. 2. 3. then i. ii. iii. then a. b. c. and round again.
  // Edit EMOJI_KEYS to change the emoji shortcuts (Alt+1 ... Alt+9; Alt+0 removes the emoji).
  const EMOJI_KEYS = { Digit1: "\u2B50", Digit2: "\u2764\uFE0F", Digit3: "\u2705", Digit4: "\u2753", Digit5: "\u2757", Digit6: "\uD83D\uDCA1", Digit7: "\uD83D\uDD25", Digit8: "\u26A0\uFE0F", Digit9: "\uD83D\uDCCC" };
  const EMOJI_RE = Object.values(EMOJI_KEYS).join("|");
  const EMOJI_AFTER = new RegExp("^(" + EMOJI_RE + ")([ \\t]+)");
  const EMOJI_LINE = new RegExp("^([ \\t]*)(" + EMOJI_RE + ")([ \\t]+)");
  const NUM_STYLES = ["num", "roman", "alpha"];

  const indentDepth = (str) => Math.ceil(indentOf(str) / 4); // 4 spaces = one level

  function toRoman(n) {
    const t = [[10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]];
    let out = "";
    for (const [v, r] of t) while (n >= v) { out += r; n -= v; }
    return out;
  }
  function fromRoman(str) {
    const vals = { i: 1, v: 5, x: 10 };
    let n = 0;
    for (let i = 0; i < str.length; i++) {
      const v = vals[str[i]];
      if (!v) return 0;
      n += v < (vals[str[i + 1]] || 0) ? -v : v;
    }
    return n > 0 && n < 40 && toRoman(n) === str ? n : 0; // only proper numerals: "mix." is not a marker
  }
  const letterOf = (n) => String.fromCharCode(96 + ((n - 1) % 26) + 1);
  const tokenOf = (kind, n) => (kind === "roman" ? toRoman(n) : kind === "alpha" ? letterOf(n) : String(n));

  // Read the list marker at the start of a line (or null). `full` is everything up to the text.
  function parseMarker(text) {
    let info = null;
    let m;
    if ((m = /^([ \t]*)([-*$^])([ \t]+)/.exec(text))) {
      info = { kind: "bullet", indent: m[1], mark: m[2], sep: m[3], base: m[0] };
    } else if ((m = /^([ \t]*)(\d{1,3})([.)])([ \t]+)/.exec(text))) {
      info = { kind: "num", indent: m[1], value: +m[2], punct: m[3], sep: m[4], base: m[0] };
    } else if ((m = /^([ \t]+)([a-z]{1,6})([.)])([ \t]+)/.exec(text))) {
      const style = NUM_STYLES[indentDepth(m[1]) % 3];
      if (style === "roman" && fromRoman(m[2])) info = { kind: "roman", indent: m[1], value: fromRoman(m[2]), punct: m[3], sep: m[4], base: m[0] };
      if (style === "alpha" && m[2].length === 1) info = { kind: "alpha", indent: m[1], value: m[2].charCodeAt(0) - 96, punct: m[3], sep: m[4], base: m[0] };
    }
    if (info) {
      const e = EMOJI_AFTER.exec(text.slice(info.base.length));
      info.emoji = e ? e[1] : "";
      info.emojiSep = e ? e[2] : "";
      info.full = info.base + (e ? e[0] : "");
      return info;
    }
    if ((m = EMOJI_LINE.exec(text))) return { kind: "emoji", indent: m[1], emoji: m[2], emojiSep: m[3], base: m[0], full: m[0] };
    return null;
  }
  const isListMarker = (m) => !!m && m.kind !== "emoji";

  // what the next line of a list starts with: the same bullet, or the next number
  function nextMarker(m) {
    const tail = m.emoji ? m.emoji + m.emojiSep : "";
    return m.kind === "bullet" ? m.indent + m.mark + m.sep + tail : m.indent + tokenOf(m.kind, m.value + 1) + m.punct + m.sep + tail;
  }

  // the text of a line that wrapped lines hang under: indent, marker and emoji
  function prefixOf(text) {
    const m = parseMarker(text);
    return m ? m.full : /^[ \t]*/.exec(text)[0];
  }

  // Tab / Shift+Tab on a numbered line also changes its numbering style for the new depth, and
  // continues the numbers of the previous line at that depth (or starts again at 1 / i / a).
  function retargetNumber(lines, k, dir, native = false) {
    const l = lines[k];
    if (!l || !l.el) return false;
    const text = l.el.textContent;
    const m = parseMarker(text);
    if (!m || m.kind === "bullet" || m.kind === "emoji") return false;
    let newIndent = m.indent;
    if (dir > 0) newIndent += INDENT;
    else newIndent = newIndent.replace(/^( {1,4}|\t)/, "");
    const kind = indentOf(newIndent) === 0 ? "num" : NUM_STYLES[indentDepth(newIndent) % 3];
    let value = 1;
    for (let j = k - 1; j >= 0; j--) {
      if (lines[j].blank) continue;
      const pt = lines[j].el ? lines[j].el.textContent : "";
      const w = indentOf(/^[ \t]*/.exec(pt)[0]);
      if (w < indentOf(newIndent)) break; // reached the parent line
      if (w > indentOf(newIndent)) continue; // inside an earlier item's sub-list
      const pm = parseMarker(pt);
      if (pm && pm.kind === kind) value = pm.value + 1;
      break;
    }
    const tail = m.emoji ? m.emoji + m.emojiSep : "";
    const next = newIndent + tokenOf(kind, value) + m.punct + m.sep + tail;
    const sel = window.getSelection();
    if (native && sel.rangeCount && sel.isCollapsed) {
      // A plain caret: select the old marker and let the browser type the new one over it (so Ctrl+Z
      // works, like in OneNote), then put the caret back: after the marker for an empty item,
      // otherwise at the same place in the text.
      const caret = sel.getRangeAt(0);
      const pre = document.createRange();
      pre.setStart(l.el, 0);
      pre.setEnd(caret.startContainer, caret.startOffset);
      const caretOff = pre.toString().length;
      const [sn, so] = domPointAt(l.el, 0);
      const [en, eo] = domPointAt(l.el, m.full.length);
      const r0 = document.createRange();
      r0.setStart(sn, so);
      r0.setEnd(en, eo);
      sel.removeAllRanges();
      sel.addRange(r0);
      document.execCommand("insertText", false, next);
      const target = caretOff >= m.full.length ? caretOff + next.length - m.full.length : next.length;
      const [cn, co] = domPointAt(l.el, target);
      sel.collapse(cn, co);
      return true;
    }
    // several selected lines: replace the text in place and keep the selection ends where they were
    const first = firstTextIn(l.el);
    if (!first || first.data.length < m.full.length || !first.data.startsWith(m.full)) return false;
    const r = sel.rangeCount ? sel.getRangeAt(0) : null;
    const saved = r && [r.startContainer, r.startOffset, r.endContainer, r.endOffset];
    first.replaceData(0, m.full.length, next);
    if (saved) {
      const mapOffset = (node, off) => {
        if (node !== first) return off;
        if (off >= m.full.length) return off + next.length - m.full.length;
        return Math.min(off, next.length);
      };
      const fix = (node, off) => [node, node === first && off === m.full.length ? next.length : mapOffset(node, off)];
      const [sc, so] = fix(saved[0], saved[1]);
      const [ec, eo] = fix(saved[2], saved[3]);
      sel.setBaseAndExtent(sc, so, ec, eo);
    }
    return true;
  }

  // character offset inside a line <div> -> a DOM point
  function domPointAt(el, offset) {
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let last = null;
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      if (offset <= n.length) return [n, offset];
      offset -= n.length;
      last = n;
    }
    return last ? [last, last.length] : [el, 0];
  }

  // Alt+1..9 puts an emoji after the list marker (or at the start of a plain line); pressing the same
  // shortcut again removes it; another one replaces it; Alt+0 removes it.
  function setLineEmoji(emoji) {
    const host = editableHost();
    if (!host) return;
    const ln = lineAtCaret(host);
    if (!ln || !ln.block || ln.block === host) return;
    const text = ln.block.textContent;
    const m = parseMarker(text);
    const start = m ? m.base.length : /^[ \t]*/.exec(text)[0].length;
    const oldEnd = m && m.emoji ? m.full.length : start;
    const next = emoji && !(m && m.emoji === emoji) ? emoji + " " : "";
    const sel = window.getSelection();
    const caret = ln.before.length;
    const [sn, so] = domPointAt(ln.block, start);
    const [en, eo] = domPointAt(ln.block, oldEnd);
    const r = document.createRange();
    r.setStart(sn, so);
    r.setEnd(en, eo);
    sel.removeAllRanges();
    sel.addRange(r);
    if (text.trim() === "") document.execCommand("insertText", false, next);
    else if (next || oldEnd > start) document.execCommand("insertText", false, next);
    const shift = next.length - (oldEnd - start);
    const target = caret < start ? caret : caret < oldEnd ? start + next.length : caret + shift;
    const [cn, co] = domPointAt(ln.block, Math.max(0, target));
    sel.collapse(cn, co);
  }

  function editableHost() {
    const a = document.activeElement;
    return a && a.closest ? a.closest(".box-body, .cell") : null;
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
      // Third Enter at the end of a root box (two blank lines under the text): the two blank lines
      // are removed and a new root box starts below.
      const owner = host.closest(".box");
      if (owner && boxes[owner.dataset.id] && boxes[owner.dataset.id].root && ln.before.trim() === "" && ln.after.trim() === "") {
        const all = lineInfo(host);
        const k = all.findIndex((l) => l.el === ln.block);
        if (k >= 2 && k === all.length - 1 && all[k].el && all[k - 1].el && all[k - 1].blank && all.slice(0, k - 1).some((l) => !l.blank)) {
          e.preventDefault();
          all[k].el.remove();
          all[k - 1].el.remove();
          const rid = owner.dataset.id;
          boxes[rid].html = host.innerHTML;
          addRootBox(rootOrder.indexOf(rid) + 1);
          return true;
        }
      }
      // a new line under a folded line would capture its hidden children: unfold first
      if (ln.block !== host && ln.block.dataset.folded) {
        delete ln.block.dataset.folded;
        host.dispatchEvent(new Event("input", { bubbles: true })); // refresh what is hidden
      }
      const m = parseMarker(ln.before);
      if (!isListMarker(m)) {
        // not a list line: a new line keeps the indentation of the one above
        const indent = /^[ \t]+/.exec(ln.before);
        if (!indent) return false;
        // An indented line keeps its indent on every Enter, however many blank lines you make.
        // Shift+Tab is how you go back out. (Only a caret in the middle of the indent is left alone.)
        if (ln.before.trim() === "" && ln.after.trim() !== "") return false;
        e.preventDefault();
        document.execCommand("insertParagraph");
        document.execCommand("insertText", false, indent[0]);
        return true;
      }
      e.preventDefault();
      if (ln.before.slice(m.full.length).trim() === "" && ln.after.trim() === "") {
        // empty bullet or number: Enter ends the list but keeps the indentation
        const caret = window.getSelection().getRangeAt(0);
        const r = document.createRange();
        const [sn, so] = domPointAt(ln.block, m.indent.length);
        r.setStart(sn, so);
        r.setEnd(caret.startContainer, caret.startOffset);
        r.deleteContents();
        host.dispatchEvent(new Event("input", { bubbles: true }));
      } else {
        document.execCommand("insertParagraph");
        document.execCommand("insertText", false, nextMarker(m));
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
      const lines = lineInfo(host);
      const k = ln ? lines.findIndex((l) => l.el === ln.block) : -1;
      if (e.shiftKey) {
        if (k >= 0 && retargetNumber(lines, k, -1, true)) {
          // numbered line: moved out and renumbered
        } else {
          const first = ln && firstText(ln.block);
          if (!first) return true;
          const m = /^( {1,4}|\t)/.exec(first.data);
          if (m) first.deleteData(0, m[0].length);
        }
      } else if (ln && isListMarker(parseMarker(ln.before + ln.after))) {
        if (!(k >= 0 && retargetNumber(lines, k, 1, true))) {
          ln.block.insertBefore(document.createTextNode(INDENT), ln.block.firstChild); // indent the bullet
        }
      } else {
        document.execCommand("insertText", false, INDENT); // plain text: insert at the caret
        return true;
      }
      host.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    }
    return false;
  }

  /* ---------- sheets ---------- */

  // A sheet is a grid of text cells. Select text in one cell, press Alt+L, then select text in another
  // cell (or just click into a cell to link to the whole cell) and press Alt+L again: the two are linked
  // and joined by a line. Clicking a linked text jumps to the other end. Alt+L on a link removes it.
  // Rows and columns can only be added at the end, so cell addresses (and so links) never shift.
  const sheetEl = document.getElementById("sheet");
  const gridEl = document.getElementById("sheet-grid");
  const sheetWrap = document.getElementById("sheet-wrap");
  const sheetSvg = document.getElementById("sheet-lines");
  const SHEET_COL = 160; // width of a 1x column
  let sheet = null;      // { rows, cols, cells: {"r:c": html}, links: [{id, a:{cell}, b:{cell, whole}}], colMult: {c: 1|2|3} }
  let pendingLink = null; // { id, cell } while a link waits for its second end

  const activeCell = () => {
    const a = document.activeElement;
    return a && a.closest ? a.closest(".cell") : null;
  };
  const cellKeyOf = (el) => el.dataset.r + ":" + el.dataset.c;
  const cellAt = (r, c) => gridEl.querySelector(`.cell[data-r="${r}"][data-c="${c}"]`);
  const colName = (c) => {
    let out = "";
    for (c++; c > 0; c = Math.floor((c - 1) / 26)) out = String.fromCharCode(65 + ((c - 1) % 26)) + out;
    return out;
  };
  const colMult = (c) => sheet.colMult[c] || 1;

  function showSheet(data) {
    sheet = {
      rows: data.rows || 30,
      cols: data.cols || 10,
      cells: data.cells || {},
      links: data.links || [],
      colMult: data.colMult || {},
    };
    pendingLink = null;
    document.body.classList.add("sheet-mode");
    sheetEl.hidden = false;
    canvas.style.minWidth = canvas.style.minHeight = "";
    buildGrid();
    pruneLinks();
    drawSheetLinks();
  }

  function hideSheet() {
    sheet = null;
    pendingLink = null;
    document.body.classList.remove("sheet-mode");
    sheetEl.hidden = true;
    gridEl.replaceChildren();
    sheetSvg.replaceChildren();
  }

  function applyColumns() {
    gridEl.style.gridTemplateColumns = "44px " + Array.from({ length: sheet.cols }, (_, c) => colMult(c) * SHEET_COL + "px").join(" ");
    gridEl.querySelectorAll(".colh").forEach((h) => {
      const c = +h.dataset.c;
      h.querySelectorAll("button").forEach((b) => b.classList.toggle("on", +b.dataset.m === colMult(c)));
    });
  }

  function buildGrid() {
    gridEl.replaceChildren();
    const corner = document.createElement("div");
    corner.className = "hdr corner";
    gridEl.appendChild(corner);
    for (let c = 0; c < sheet.cols; c++) {
      const h = document.createElement("div");
      h.className = "hdr colh";
      h.dataset.c = c;
      const label = document.createElement("span");
      label.textContent = colName(c);
      const pill = document.createElement("div");
      pill.className = "col-pill";
      for (const m of [1, 2, 3]) {
        const b = document.createElement("button");
        b.type = "button";
        b.dataset.m = m;
        b.textContent = m + "x";
        b.title = "Column width " + m + "x";
        b.addEventListener("click", () => {
          if (m === 1) delete sheet.colMult[c];
          else sheet.colMult[c] = m;
          applyColumns();
          drawSheetLinks();
          scheduleSave();
        });
        pill.appendChild(b);
      }
      h.append(label, pill);
      gridEl.appendChild(h);
    }
    for (let r = 0; r < sheet.rows; r++) {
      const rh = document.createElement("div");
      rh.className = "hdr rowh";
      rh.textContent = r + 1;
      gridEl.appendChild(rh);
      for (let c = 0; c < sheet.cols; c++) {
        const cell = document.createElement("div");
        cell.className = "cell";
        cell.setAttribute("contenteditable", "true");
        cell.spellcheck = false;
        cell.dataset.r = r;
        cell.dataset.c = c;
        cell.innerHTML = sheet.cells[r + ":" + c] || "";
        gridEl.appendChild(cell);
      }
    }
    applyColumns();
  }

  const tidyCell = (h) => h.replace(/(<br\s*\/?>|\s)+$/i, "");

  function syncCell(cell) {
    const key = cellKeyOf(cell);
    const html = tidyCell(cell.innerHTML);
    if (html) sheet.cells[key] = html;
    else delete sheet.cells[key];
  }

  function syncAllCells() {
    gridEl.querySelectorAll(".cell").forEach(syncCell);
  }

  const spanOf = (id, end) => gridEl.querySelector(`.slink[data-l="${id}"][data-end="${end}"]`);

  // Drop links that lost an end (text deleted, cell cleared) and spans without a link.
  function pruneLinks() {
    let changed = false;
    // a browser may split a span in two: keep the first of each end
    const seen = new Set();
    gridEl.querySelectorAll(".slink").forEach((sp) => {
      const k = sp.dataset.l + sp.dataset.end;
      if (!sp.textContent || seen.has(k)) {
        unwrap(sp);
        changed = true;
      } else seen.add(k);
    });
    const alive = [];
    for (const L of sheet.links) {
      const aOk = !!spanOf(L.id, "a");
      const bOk = L.b.whole ? !!cellAt(...L.b.cell.split(":")) : !!spanOf(L.id, "b");
      if (aOk && bOk) alive.push(L);
      else changed = true;
    }
    const ids = new Set(alive.map((L) => L.id));
    if (pendingLink) ids.add(pendingLink.id);
    gridEl.querySelectorAll(".slink").forEach((sp) => {
      if (!ids.has(sp.dataset.l)) {
        unwrap(sp);
        changed = true;
      }
    });
    if (pendingLink && !spanOf(pendingLink.id, "a")) pendingLink = null;
    sheet.links = alive;
    if (changed) syncAllCells();
    return changed;
  }

  const hotLinks = new Set();

  function drawSheetLinks() {
    if (!sheet) return;
    sheetSvg.replaceChildren();
    gridEl.querySelectorAll(".cell.linked-cell").forEach((c) => c.classList.remove("linked-cell"));
    const base = sheetWrap.getBoundingClientRect();
    for (const L of sheet.links) {
      const a = spanOf(L.id, "a");
      if (!a) continue;
      const ra = a.getClientRects();
      if (!ra.length) continue;
      const end = ra[ra.length - 1];
      const ax = end.right - base.left;
      const ay = end.bottom - base.top - 2;
      let bx, by;
      if (L.b.whole) {
        const cell = cellAt(...L.b.cell.split(":"));
        if (!cell) continue;
        cell.classList.add("linked-cell");
        const r = cell.getBoundingClientRect();
        bx = r.left - base.left;
        by = r.top - base.top + r.height / 2;
      } else {
        const b = spanOf(L.id, "b");
        const rb = b ? b.getClientRects() : [];
        if (!rb.length) continue;
        bx = rb[0].left - base.left;
        by = rb[0].bottom - base.top - 2;
      }
      const dx = Math.min(120, Math.max(30, Math.abs(bx - ax) / 2));
      const path = document.createElementNS(NS, "path");
      path.setAttribute("d", `M ${ax} ${ay} C ${ax + dx} ${ay}, ${bx - dx} ${by}, ${bx} ${by}`);
      path.dataset.id = L.id;
      if (hotLinks.has(L.id)) path.classList.add("hot");
      sheetSvg.appendChild(path);
    }
  }

  function setSheetHot(id, on) {
    if (on) hotLinks.add(id); else hotLinks.delete(id);
    const p = sheetSvg.querySelector(`path[data-id="${id}"]`);
    if (p) p.classList.toggle("hot", on);
  }

  function wrapSelectionIn(cell, range, id, end, extraClass) {
    const span = document.createElement("span");
    span.className = "slink" + (extraClass ? " " + extraClass : "");
    span.dataset.l = id;
    span.dataset.end = end;
    span.appendChild(range.extractContents());
    range.insertNode(span);
    return span;
  }

  function cancelPendingLink(message) {
    if (!pendingLink) return;
    const sp = spanOf(pendingLink.id, "a");
    if (sp) unwrap(sp);
    pendingLink = null;
    syncAllCells();
    statusEl.textContent = message || "";
  }

  function removeLink(id) {
    sheet.links = sheet.links.filter((L) => L.id !== id);
    gridEl.querySelectorAll(`.slink[data-l="${id}"]`).forEach(unwrap);
    syncAllCells();
    drawSheetLinks();
    statusEl.textContent = "Link removed";
    scheduleSave();
  }

  // Alt+L in a cell: start a link, finish it, or (inside an existing link) remove it.
  function sheetLink() {
    const cell = activeCell();
    const sel = window.getSelection();
    if (!cell || !sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    const node = range.commonAncestorContainer;
    const inside = (node.nodeType === 1 ? node : node.parentElement).closest(".slink");

    if (!pendingLink) {
      if (inside) {
        removeLink(inside.dataset.l);
        return;
      }
      if (sel.isCollapsed || !range.toString().trim()) {
        statusEl.textContent = "Select the text to link from, then press Alt+L";
        return;
      }
      const id = newId();
      wrapSelectionIn(cell, range, id, "a", "pending");
      sel.removeAllRanges();
      pendingLink = { id, cell: cellKeyOf(cell) };
      syncCell(cell);
      statusEl.textContent = "Now select the text to link to (or click a cell for the whole cell) and press Alt+L. Esc cancels.";
      return;
    }

    // second end
    const pend = spanOf(pendingLink.id, "a");
    if (inside) {
      if (inside === pend) cancelPendingLink("Link cancelled");
      else statusEl.textContent = "That text is already linked: pick other text";
      return;
    }
    const id = pendingLink.id;
    const key = cellKeyOf(cell);
    let b;
    if (!sel.isCollapsed && range.toString().trim()) {
      if (pend && range.intersectsNode(pend)) {
        statusEl.textContent = "Pick text other than the one you started from";
        return;
      }
      wrapSelectionIn(cell, range, id, "b");
      sel.removeAllRanges();
      b = { cell: key, whole: false };
    } else {
      if (key === pendingLink.cell) {
        statusEl.textContent = "Click a different cell, or select other text, then press Alt+L";
        return;
      }
      b = { cell: key, whole: true };
    }
    sheet.links.push({ id, a: { cell: pendingLink.cell }, b });
    if (pend) pend.classList.remove("pending");
    pendingLink = null;
    syncAllCells();
    drawSheetLinks();
    statusEl.textContent = "Linked";
    scheduleSave();
  }

  function jumpToPartner(sp) {
    const L = sheet.links.find((x) => x.id === sp.dataset.l);
    if (!L) return;
    let target;
    let cell;
    if (sp.dataset.end === "a") {
      target = L.b.whole ? null : spanOf(L.id, "b");
      cell = target ? target.closest(".cell") : cellAt(...L.b.cell.split(":"));
    } else {
      target = spanOf(L.id, "a");
      cell = target && target.closest(".cell");
    }
    if (!cell) return;
    cell.focus({ preventScroll: true });
    (target || cell).scrollIntoView({ block: "center", inline: "center", behavior: "smooth" });
    (target || cell).classList.add("flash");
    setTimeout(() => (target || cell).classList.remove("flash"), 1300);
  }

  function focusCell(r, c, end = true) {
    const cell = cellAt(r, c);
    if (!cell) return;
    cell.focus();
    const range = document.createRange();
    range.selectNodeContents(cell);
    range.collapse(!end);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function addRow() {
    sheet.rows++;
    buildGrid();
    drawSheetLinks();
    scheduleSave();
  }
  function addColumn() {
    sheet.cols++;
    buildGrid();
    drawSheetLinks();
    scheduleSave();
  }

  // pasting tab- or newline-separated text (from Excel, Sheets, a table) fills cells from here
  function pasteIntoSheet(cell, text) {
    const rows = text.replace(/\r/g, "").replace(/\n$/, "").split("\n").map((l) => l.split("\t"));
    const r0 = +cell.dataset.r;
    const c0 = +cell.dataset.c;
    sheet.rows = Math.max(sheet.rows, r0 + rows.length);
    sheet.cols = Math.max(sheet.cols, c0 + Math.max(...rows.map((x) => x.length)));
    rows.forEach((cols, i) => cols.forEach((t, j) => {
      const key = r0 + i + ":" + (c0 + j);
      if (t) sheet.cells[key] = escapeHtml(t);
      else delete sheet.cells[key];
    }));
    buildGrid();
    pruneLinks();
    drawSheetLinks();
    focusCell(r0 + rows.length - 1, c0);
    scheduleSave();
  }

  gridEl.addEventListener("input", (e) => {
    const cell = e.target.closest(".cell");
    if (!cell) return;
    ensureFirstLineDiv(cell); // every line a <div>, so Enter / Tab / lists work in cells like in notes
    syncCell(cell);
    if (pruneLinks()) syncCell(cell);
    drawSheetLinks();
    scheduleSave();
  });

  // Where the caret is inside a cell: on its first / last line (also visually, when a long line wraps)
  // and at the very start / end of the text. Arrow keys leave the cell only from those edges.
  function cellEdge(cell) {
    const sel = window.getSelection();
    if (!sel.rangeCount || !sel.isCollapsed || !cell.contains(sel.anchorNode)) return null;
    const ln = lineAtCaret(cell);
    if (!ln) return null;
    const lines = lineInfo(cell);
    const k = ln.block === cell ? 0 : lines.findIndex((l) => l.el === ln.block);
    const probe = sel.getRangeAt(0).cloneRange();
    probe.collapse(true);
    const rects = probe.getClientRects ? probe.getClientRects() : [];
    const cr = rects.length ? rects[0] : probe.getBoundingClientRect();
    const lineBox = ln.block.getBoundingClientRect();
    const known = cr && (cr.height || cr.width);
    return {
      first: k <= 0,
      last: k === lines.length - 1,
      start: ln.before.length === 0,
      end: ln.after.length === 0,
      topLine: !known || cr.top - lineBox.top < LINE_H * 0.9,
      bottomLine: !known || lineBox.bottom - cr.bottom < LINE_H * 0.9,
    };
  }

  gridEl.addEventListener("keydown", (e) => {
    const cell = e.target.closest(".cell");
    if (!cell || e.isComposing) return;
    const r = +cell.dataset.r;
    const c = +cell.dataset.c;
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault(); // Cmd/Ctrl+Enter: done with this cell, go down
      if (r + 1 >= sheet.rows) addRow();
      focusCell(r + 1, c);
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "Escape") {
      if (pendingLink) cancelPendingLink("Link cancelled");
      else cell.blur();
      e.preventDefault();
      return;
    }
    // Arrow keys move the caret inside the text and, from its edges, into the neighbouring cell.
    // (Enter makes a new line in the cell, Tab indents: both are handled like in notes.)
    if (!e.shiftKey && e.key.startsWith("Arrow")) {
      const edge = cellEdge(cell);
      if (!edge) return;
      let to = null;
      if (e.key === "ArrowLeft" && edge.first && edge.start) to = [r, c - 1];
      else if (e.key === "ArrowRight" && edge.last && edge.end) to = [r, c + 1];
      else if (e.key === "ArrowUp" && edge.first && edge.topLine) to = [r - 1, c];
      else if (e.key === "ArrowDown" && edge.last && edge.bottomLine) to = [r + 1, c];
      if (to && cellAt(to[0], to[1])) {
        e.preventDefault();
        focusCell(to[0], to[1]);
      }
    }
  });

  // Coming into a cell from the keyboard (or from the program) puts the caret at the end of its text,
  // so typing continues there. A mouse click keeps the caret where you clicked.
  let lastPointerAt = 0;
  gridEl.addEventListener("pointerdown", () => { lastPointerAt = Date.now(); }, true);
  gridEl.addEventListener("focusin", (e) => {
    const cell = e.target.closest(".cell");
    if (!cell || Date.now() - lastPointerAt < 500) return;
    ensureFirstLineDiv(cell);
    const range = document.createRange();
    range.selectNodeContents(cell);
    range.collapse(false);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  });

  gridEl.addEventListener("paste", (e) => {
    const cell = e.target.closest(".cell");
    if (!cell) return;
    e.preventDefault();
    const cd = e.clipboardData || window.clipboardData;
    const text = cd.getData("text/plain");
    if (/[\t\n]/.test(text.replace(/\n$/, ""))) {
      pasteIntoSheet(cell, text);
      return;
    }
    const rich = cd.getData("text/html");
    const clean = rich ? cleanPastedHtml(rich) : null;
    if (clean && !clean.includes("<div>")) document.execCommand("insertHTML", false, clean);
    else document.execCommand("insertText", false, text);
  });

  gridEl.addEventListener("click", (e) => {
    const sp = e.target.closest(".slink");
    if (sp && !e.altKey && !sp.classList.contains("pending")) jumpToPartner(sp);
  });
  gridEl.addEventListener("mouseover", (e) => {
    const sp = e.target.closest(".slink");
    if (sp) setSheetHot(sp.dataset.l, true);
  });
  gridEl.addEventListener("mouseout", (e) => {
    const sp = e.target.closest(".slink");
    if (sp) setSheetHot(sp.dataset.l, false);
  });
  document.getElementById("sheet-add-row").addEventListener("click", addRow);
  document.getElementById("sheet-add-col").addEventListener("click", addColumn);

  /* ---------- events ---------- */

  // ----- pasting -----

  const escapeHtml = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  // Rich text from Word (or any page) is reduced to what the notes keep: bold, italic, underline and
  // line breaks. Fonts, sizes, colours and styles are dropped. Returns null when there is no formatting
  // worth keeping, so plain text is pasted as before.
  function cleanPastedHtml(html) {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const lines = [];
    let cur = "";
    const flush = () => { lines.push(cur.replace(/^(?:&nbsp;| )+|(?: )+$/g, "")); cur = ""; };
    const SKIP = new Set(["script", "style", "head", "title", "meta", "link", "xml", "o:p", "noscript"]);
    const BLOCK = new Set(["p", "div", "li", "ul", "ol", "tr", "table", "blockquote", "pre", "h1", "h2", "h3", "h4", "h5", "h6"]);
    const wrap = (t, f) => {
      if (f.b) t = "<b>" + t + "</b>";
      if (f.i) t = "<i>" + t + "</i>";
      if (f.u) t = "<u>" + t + "</u>";
      return t;
    };
    const walk = (node, fmt) => {
      if (node.nodeType === 3) {
        const t = node.data.replace(/[\s\u00a0]+/g, " ");
        if (t.trim() || cur) cur += wrap(escapeHtml(cur ? t : t.replace(/^ /, "")), fmt);
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = node.tagName.toLowerCase();
      if (SKIP.has(tag)) return;
      const f = { ...fmt };
      const st = node.style || {};
      const weight = st.fontWeight || "";
      if (tag === "b" || tag === "strong" || weight === "bold" || /^[6-9]00$/.test(weight)) f.b = true;
      if (weight === "normal" || /^[1-4]00$/.test(weight)) f.b = false;
      if (tag === "i" || tag === "em" || st.fontStyle === "italic") f.i = true;
      if (st.fontStyle === "normal") f.i = false;
      if (tag === "u" || /underline/.test(st.textDecoration || st.textDecorationLine || "")) f.u = true;
      if (tag === "br") { flush(); return; }
      const block = BLOCK.has(tag);
      if (block && cur) flush();
      if (tag === "li") cur += "- ";
      const before = lines.length;
      for (const c of node.childNodes) walk(c, f);
      if (tag === "td" || tag === "th") cur += "    ";
      if (block && cur) flush();
      else if ((tag === "p" || /^h[1-6]$/.test(tag)) && !cur && lines.length === before) lines.push(""); // an empty paragraph is a blank line
    };
    walk(doc.body, {});
    if (cur) flush();
    while (lines.length && !lines[0]) lines.shift();
    while (lines.length && !lines[lines.length - 1]) lines.pop();
    const out = lines.join("\n");
    if (!/<(b|i|u)>/.test(out)) return null;
    return lines.map((l, i) => (i === 0 ? l : "<div>" + (l || "<br>") + "</div>")).join("");
  }

  // Plain text with line breaks (Word and others send \r\n) becomes one line per paragraph. Returns
  // null for a single line, which is simply inserted as text.
  function plainToHtml(text) {
    const lines = text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
    if (lines.length < 2) return null;
    return lines.map((l, i) => (i === 0 ? escapeHtml(l) : "<div>" + (l ? escapeHtml(l) : "<br>") + "</div>")).join("");
  }

  // A pasted YouTube link (alone) becomes a video card: a thumbnail you click to play. Nothing is
  // loaded from YouTube until you click, and only the card is saved, never the player.
  function youtubeOf(text) {
    const m = /^(?:https?:\/\/)?(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?(?:[^#\s]*&)?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([\w-]{11})(?:[?&#]\S*)?$/.exec(text.trim());
    if (!m) return null;
    const t = /[?&](?:t|start)=(\d+)/.exec(text);
    return { id: m[1], t: t ? t[1] : "" };
  }

  function videoCardHtml(v) {
    const thumb = `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`;
    return `<div class="yt-line"><div class="yt" contenteditable="false" data-yt="${v.id}"${v.t ? ` data-t="${v.t}"` : ""} style="background-image:url(${thumb})"><span class="yt-play">\u25B6</span></div></div><div><br></div>`;
  }

  function playVideo(card) {
    if (card.querySelector("iframe")) return;
    const f = document.createElement("iframe");
    f.src = `https://www.youtube-nocookie.com/embed/${card.dataset.yt}?autoplay=1&rel=0${card.dataset.t ? "&start=" + card.dataset.t : ""}`;
    f.allow = "autoplay; encrypted-media; picture-in-picture; fullscreen";
    f.allowFullscreen = true;
    f.referrerPolicy = "strict-origin-when-cross-origin";
    f.title = "YouTube video";
    card.appendChild(f);
  }

  // Paste: an image on the clipboard (e.g. a Greenshot capture) is uploaded and inserted at the caret;
  // a lone YouTube link becomes a video card; Word / web text keeps bold, italic and underline;
  // anything else is pasted as plain text.
  function pastePlain(e) {
    const cd = e.clipboardData || window.clipboardData;
    const item = Array.from(cd.items || []).find((i) => i.kind === "file" && i.type.startsWith("image/"));
    e.preventDefault();
    const text = cd.getData("text/plain");
    if (item && !text) {
      pasteImage(item.getAsFile());
      return;
    }
    const video = youtubeOf(text);
    if (video) {
      document.execCommand("insertHTML", false, videoCardHtml(video));
      return;
    }
    const rich = cd.getData("text/html");
    const clean = rich ? cleanPastedHtml(rich) : null;
    const multi = clean ? null : plainToHtml(text);
    if (clean) document.execCommand("insertHTML", false, clean);
    else if (multi) document.execCommand("insertHTML", false, multi);
    else document.execCommand("insertText", false, text);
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

  // Click a linked word (in the editor or in a note) to jump to its note. Alt+click edits the word.
  canvas.addEventListener("click", (e) => {
    const card = e.target.closest(".yt");
    if (card) {
      playVideo(card);
      return;
    }
    const w = e.target.closest(".wiki");
    if (w && !e.altKey) {
      openWiki(w.textContent.replace(/^\[\[|\]\]$/g, "").trim());
      return;
    }
    const a = e.target.closest(".link");
    if (!a || e.altKey) return;
    setActive(a.dataset.id);
    focusBox(a.dataset.id);
    if (transcript && boxEl(a.dataset.id)) bringIntoView(boxEl(a.dataset.id));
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
    if (sheet && activeCell() && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === "KeyL") {
      e.preventDefault();
      sheetLink();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === "KeyS") {
      e.preventDefault(); // not the browser's "save page"
      save(true);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && ["KeyB", "KeyI", "KeyU"].includes(e.code) && (editableHost() || activeCell())) {
      e.preventDefault(); // bold / italic / underline toggle on the selection
      document.execCommand("styleWithCSS", false, false);
      document.execCommand({ KeyB: "bold", KeyI: "italic", KeyU: "underline" }[e.code]);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === "KeyX" && editableHost() && cutLine(editableHost())) {
      e.preventDefault();
      return;
    }
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      const host = editableHost();
      const owner = host && host.closest(".box");
      if (owner && boxes[owner.dataset.id] && boxes[owner.dataset.id].root) {
        e.preventDefault();
        moveRootBy(owner.dataset.id, e.key === "ArrowUp" ? -1 : 1);
        return;
      }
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
    else if (EMOJI_KEYS[e.code]) { e.preventDefault(); setLineEmoji(EMOJI_KEYS[e.code]); }
    else if (e.code === "Digit0") { e.preventDefault(); setLineEmoji(""); }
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
    for (; el && !el.matches("#editor, .box-body, .cell"); el = el.parentElement) {
      const bg = rgbOf(getComputedStyle(el).backgroundColor);
      if (bg) return sameColor(bg, rgbOf(f.on));
    }
    return false;
  }

  function toggleFormat(f) {
    const a = document.activeElement;
    if (!a || !a.closest || !a.closest("#editor, .box-body, .cell")) return;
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
