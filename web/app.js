(() => {
  const canvas = document.getElementById("canvas");
  const editor = document.getElementById("editor");
  const svg = document.getElementById("lines");
  const boxesEl = document.getElementById("boxes");
  const linkBtn = document.getElementById("link-btn");
  const statusEl = document.getElementById("status");
  const NS = "http://www.w3.org/2000/svg";
  const LS_KEY = "linked-notes";

  // boxes: id -> { x, y, text }  (x/y relative to the canvas)
  let boxes = {};
  let saveTimer = null;

  const uid = () => "n" + Math.random().toString(36).slice(2, 9);

  /* ---------- persistence ---------- */

  function snapshot() {
    return { html: editor.innerHTML, boxes };
  }

  function scheduleSave() {
    clearTimeout(saveTimer);
    statusEl.textContent = "Unsaved";
    saveTimer = setTimeout(save, 400);
  }

  async function save() {
    const data = JSON.stringify(snapshot());
    try { localStorage.setItem(LS_KEY, data); } catch (_) {}
    try {
      const res = await fetch("/api/note", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: data,
      });
      if (!res.ok) throw new Error(res.statusText);
      statusEl.textContent = "Saved";
    } catch (_) {
      statusEl.textContent = "Saved in this browser only";
    }
  }

  async function load() {
    let data = null;
    try {
      const res = await fetch("/api/note");
      if (res.ok) data = await res.json();
    } catch (_) {}
    if (!data) {
      try { data = JSON.parse(localStorage.getItem(LS_KEY)); } catch (_) {}
    }
    if (!data) return;
    editor.innerHTML = data.html || "";
    boxes = data.boxes || {};
    for (const id of Object.keys(boxes)) renderBox(id);
    // drop boxes whose anchor is gone, and anchors whose box is gone
    for (const id of Object.keys(boxes)) if (!anchor(id)) removeBox(id, true);
    editor.querySelectorAll(".link").forEach((a) => {
      if (!boxes[a.dataset.id]) unwrap(a);
    });
    redraw();
  }

  /* ---------- anchors ---------- */

  const anchor = (id) => editor.querySelector(`.link[data-id="${id}"]`);

  function unwrap(el) {
    const parent = el.parentNode;
    while (el.firstChild) parent.insertBefore(el.firstChild, el);
    parent.removeChild(el);
    parent.normalize();
  }

  function selectionRange() {
    const sel = window.getSelection();
    if (!sel.rangeCount || sel.isCollapsed) return null;
    const r = sel.getRangeAt(0);
    if (!editor.contains(r.commonAncestorContainer)) return null;
    if (!r.toString().trim()) return null;
    return r;
  }

  function createLink() {
    const range = selectionRange();
    if (!range) return;
    // linking inside an existing link would nest anchors
    const node = range.commonAncestorContainer;
    const host = node.nodeType === 1 ? node : node.parentElement;
    if (host.closest(".link")) return;

    const id = uid();
    const span = document.createElement("span");
    span.className = "link";
    span.dataset.id = id;
    span.appendChild(range.extractContents());
    range.insertNode(span);
    window.getSelection().removeAllRanges();

    const c = canvas.getBoundingClientRect();
    const r = span.getBoundingClientRect();
    const editorRight = editor.getBoundingClientRect().right - c.left;
    boxes[id] = {
      x: Math.max(editorRight + 80, r.right - c.left + 40),
      y: r.bottom - c.top + 40,
      text: "",
    };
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
    el.style.left = b.x + "px";
    el.style.top = b.y + "px";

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
    body.textContent = b.text || "";

    el.append(bar, body);
    boxesEl.appendChild(el);
    updateLabel(id);

    body.addEventListener("input", () => {
      boxes[id].text = body.innerText;
      redraw();
      scheduleSave();
    });
    body.addEventListener("focus", () => setActive(id));
    body.addEventListener("paste", pastePlain);
    del.addEventListener("click", () => removeBox(id));
    bar.addEventListener("pointerdown", (e) => startDrag(e, id, el, bar));
  }

  function updateLabel(id) {
    const a = anchor(id);
    const label = boxesEl.querySelector(`.box[data-id="${id}"] .box-bar span`);
    if (label) label.textContent = a ? a.textContent : "";
  }

  function removeBox(id, silent) {
    const el = boxesEl.querySelector(`.box[data-id="${id}"]`);
    if (el) el.remove();
    const a = anchor(id);
    if (a) unwrap(a);
    delete boxes[id];
    redraw();
    if (!silent) scheduleSave();
  }

  function focusBox(id) {
    const body = boxesEl.querySelector(`.box[data-id="${id}"] .box-body`);
    if (body) body.focus();
  }

  function setActive(id) {
    document.querySelectorAll(".box.active, .link.active").forEach((n) => n.classList.remove("active"));
    const b = boxesEl.querySelector(`.box[data-id="${id}"]`);
    const a = anchor(id);
    if (b) b.classList.add("active");
    if (a) a.classList.add("active");
  }

  function startDrag(e, id, el, bar) {
    if (e.target.closest(".box-del")) return;
    e.preventDefault();
    bar.setPointerCapture(e.pointerId);
    const startX = e.clientX, startY = e.clientY;
    const ox = boxes[id].x, oy = boxes[id].y;
    setActive(id);

    const move = (ev) => {
      boxes[id].x = Math.max(0, ox + ev.clientX - startX);
      boxes[id].y = Math.max(0, oy + ev.clientY - startY);
      el.style.left = boxes[id].x + "px";
      el.style.top = boxes[id].y + "px";
      redraw();
    };
    const up = () => {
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

  function redraw() {
    svg.replaceChildren();
    const c = canvas.getBoundingClientRect();
    for (const id of Object.keys(boxes)) {
      const a = anchor(id);
      const el = boxesEl.querySelector(`.box[data-id="${id}"]`);
      if (!a || !el) continue;
      updateLabel(id);

      const rects = a.getClientRects();
      if (!rects.length) continue;
      const last = rects[rects.length - 1];
      const ax = last.right - c.left - 1;
      const bx = boxes[id].x;
      const by = boxes[id].y + 11; // middle of the drag bar
      const goingUp = by < last.top - c.top;
      const ay = (goingUp ? last.top : last.bottom) - c.top;
      const boxRight = boxes[id].x + el.offsetWidth;
      const targetX = ax <= bx ? bx : boxRight;

      const path = document.createElementNS(NS, "path");
      path.setAttribute("d", `M ${ax} ${ay} V ${by} H ${targetX}`);
      svg.appendChild(path);
    }
  }

  /* ---------- editing helpers ---------- */

  function pastePlain(e) {
    e.preventDefault();
    const text = (e.clipboardData || window.clipboardData).getData("text/plain");
    document.execCommand("insertText", false, text);
  }

  /* ---------- events ---------- */

  editor.addEventListener("paste", pastePlain);
  editor.addEventListener("input", () => {
    // a link whose text was fully deleted leaves an empty span: remove it and its box
    editor.querySelectorAll(".link").forEach((a) => {
      if (!a.textContent) removeBox(a.dataset.id, true);
    });
    redraw();
    scheduleSave();
  });

  editor.addEventListener("click", (e) => {
    const a = e.target.closest(".link");
    if (!a) return;
    // click on a linked word jumps to its note; hold Alt to edit the word instead
    if (e.altKey) return;
    setActive(a.dataset.id);
    focusBox(a.dataset.id);
  });

  document.addEventListener("selectionchange", () => {
    linkBtn.hidden = !selectionRange();
  });
  linkBtn.addEventListener("mousedown", (e) => e.preventDefault());
  linkBtn.addEventListener("click", createLink);

  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "l") {
      e.preventDefault();
      createLink();
    }
  });

  window.addEventListener("resize", redraw);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(redraw);

  load();
})();
