/* NooNoo front end. Plain JS, no build step. */
(() => {
"use strict";

// ---------------------------------------------------------------- utilities
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const params = new URLSearchParams(location.search);
const SHELL = params.get("shell") || "browser";      // app (NooNoo's own window) | browser
const AUTHOR = "Alex Stuart";
const FRAME = params.get("frame") || "xp";           // xp | native
const WIN = /Windows/.test(navigator.userAgent);     // NooNoo.exe, or a browser on Windows
const COMPUTER = WIN ? "PC" : "Mac";
// Shortcuts are written the Mac way; on Windows they read Ctrl+X, Ctrl+Shift+X...
const keyLabel = (k) => WIN ? k.replace(/⇧⌘/g, "Ctrl+Shift+").replace(/⌘/g, "Ctrl+").replace(/⇧/g, "Shift+").replace(/⌫/g, "Backspace") : k;
// Folder paths: / on a Mac; \ (or /) on Windows, where names also ignore upper and lower case
const PATH_SEP = WIN ? "\\" : "/";
function dirOf(p) {
  const i = Math.max(p.lastIndexOf("/"), WIN ? p.lastIndexOf("\\") : -1);
  if (i < 0) return p;
  if (i === 0) return p[0];
  const d = p.slice(0, i);
  return WIN && /^[A-Za-z]:$/.test(d) ? d + "\\" : d;   // C:\clip.mp4 -> C:\
}
function samePath(a, b) {
  const norm = (x) => {
    x = x.trim();
    if (!WIN) return x.replace(/\/+$/, "") || "/";
    x = x.replace(/\//g, "\\").replace(/\\+$/, "");
    return (/^[A-Za-z]:$/.test(x) ? x + "\\" : x).toLowerCase();
  };
  return norm(a) === norm(b);
}

async function api(path, body) {
  const opts = { headers: { "X-Token": window.TOKEN } };
  if (body !== undefined) {
    opts.method = "POST";
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  const r = await fetch(path, opts);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}

const fmt = {
  size(b) {
    if (b == null || isNaN(b)) return "";
    const u = ["B", "KB", "MB", "GB", "TB"];
    let i = 0;
    while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
    return (i < 2 ? Math.round(b) : b.toFixed(b < 10 ? 2 : 1)) + " " + u[i];
  },
  dur(s) {
    if (s == null || isNaN(s)) return "";
    s = Math.round(s);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(x).padStart(2, "0");
  },
  speed(b) { return b ? fmt.size(b) + "/s" : ""; },
  views(n) {
    if (n == null) return "";
    if (n >= 1e9) return (n / 1e9).toFixed(1) + "B";
    if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + "K";
    return String(n);
  },
  date(d) {  // yyyymmdd -> yyyy-mm-dd
    return d && d.length === 8 ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}` : "";
  },
};

const store = {
  get(k, d) { try { const v = localStorage.getItem("nn." + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("nn." + k, JSON.stringify(v)); } catch {} },
};

function copyText(t) {
  const ta = document.createElement("textarea");
  ta.value = t; document.body.appendChild(ta); ta.select();
  try { document.execCommand("copy"); } catch {}
  ta.remove();
  navigator.clipboard?.writeText(t).catch(() => {});
}

// ---------------------------------------------------------------- global state
const S = {
  settings: null,
  defaults: null,
  page: "search",
  searches: [],
  active: null,
  jobs: [],
  jobVersion: -1,
  jobSel: new Set(),
  flash: null,
};

// ---------------------------------------------------------------- ListView (XP list control)
const NAME_MIN_WIDTH = 120;
const colPrefs = () => { try { return JSON.parse(S.settings?.columns || "{}") || {}; } catch { return {}; } };

class ListView {
  constructor(wrap, name, cols, o = {}) {
    Object.assign(this, { wrap, name, allCols: cols, o });
    this.items = [];
    this.sel = o.sel || new Set();
    this.anchor = null;
    this.sort = store.get(`sort.${name}`, o.sort || null);
    this.widths = store.get(`widths.${name}`, {});
    this.empty = o.empty || "";
    wrap.tabIndex = 0;
    wrap.addEventListener("mousedown", (e) => this._down(e));
    wrap.addEventListener("dblclick", (e) => {
      const tr = e.target.closest("tr[data-id]");
      if (tr && o.onDbl) o.onDbl(this.byId(tr.dataset.id));
    });
    wrap.addEventListener("contextmenu", (e) => {
      if (e.target.closest("thead")) { e.preventDefault(); return this._colMenu(e); }
      const tr = e.target.closest("tr[data-id]");
      if (!tr) return;
      e.preventDefault();
      if (!this.sel.has(tr.dataset.id)) this.select([tr.dataset.id]);
      o.onContext && o.onContext(e, this.selected());
    });
    wrap.addEventListener("keydown", (e) => this._key(e));
    wrap.addEventListener("focus", () => wrap.classList.add("focused"));
    if (o.tooltip) {
      wrap.addEventListener("mouseover", (e) => {
        const tr = e.target.closest("tr[data-id]");
        if (tr) Tip.schedule(e, () => o.tooltip(this.byId(tr.dataset.id)));
      });
      wrap.addEventListener("mouseleave", () => Tip.hide());
      wrap.addEventListener("mousemove", (e) => Tip.move(e));
    }
  }
  // visible columns, in the user's order (column chooser + header drag), minus hidden ones
  get cols() {
    const p = colPrefs()[this.name] || {};
    const hidden = new Set(p.hidden || this.allCols.filter((c) => c.hidden).map((c) => c.key));
    const byKey = Object.fromEntries(this.allCols.map((c) => [c.key, c]));
    const order = (p.order || []).filter((k) => byKey[k]);
    const keys = [...order];
    this.allCols.forEach((c, i) => {
      if (keys.includes(c.key)) return;
      const prev = this.allCols.slice(0, i).reverse().find((x) => keys.includes(x.key));
      keys.splice(prev ? keys.indexOf(prev.key) + 1 : 0, 0, c.key);
    });
    return keys.map((k) => byKey[k]).filter((c) => c.fixed || (c.visible ? c.visible() : !hidden.has(c.key)));
  }
  savePrefs(patch) {
    const all = colPrefs();
    all[this.name] = { ...(all[this.name] || {}), ...patch };
    if (patch === null) delete all[this.name];
    return saveSettings({ columns: JSON.stringify(all) }).then(() => this.render());
  }
  _colMenu(e) {
    const shown = new Set(this.cols.map((c) => c.key));
    const p = colPrefs()[this.name] || {};
    const items = this.allCols.filter((c) => !c.fixed).map((c) => ({
      label: c.title || c.label || c.key, checked: shown.has(c.key),
      run: () => c.toggle ? c.toggle(!shown.has(c.key)) : this.savePrefs({
        hidden: shown.has(c.key) ? [...this.allCols.filter((x) => !shown.has(x.key)).map((x) => x.key), c.key]
                                 : this.allCols.filter((x) => !shown.has(x.key) && x.key !== c.key).map((x) => x.key) }),
    }));
    Menu.show(e.clientX, e.clientY, [...items, ...(this.o.colMenuExtra ? ["-", ...this.o.colMenuExtra()] : []), "-",
      { label: "Reset Columns", run: () => { this.widths = {}; store.set(`widths.${this.name}`, {}); this.savePrefs(null); }, disabled: !p.order && !p.hidden && !Object.keys(this.widths).length }]);
  }
  byId(id) { return this.items.find((i) => this.o.id(i) === id); }
  selected() { return this.view.filter((i) => this.sel.has(this.o.id(i))); }
  setItems(items, sel) {
    this.items = items;
    if (sel) this.sel = sel;
    const ids = new Set(items.map(this.o.id));
    for (const id of [...this.sel]) if (!ids.has(id)) this.sel.delete(id);
    this.render();
  }
  select(ids, add = false) {
    if (!add) this.sel.clear();
    ids.forEach((id) => this.sel.add(id));
    this._paintSel();
    this.o.onSel && this.o.onSel(this.selected());
  }
  _sorted() {
    const v = this.items.slice();
    if (this.sort) {
      const col = this.cols.find((c) => c.key === this.sort.key);
      if (col) {
        const get = col.sortVal || ((i) => i[col.key]);
        const dir = this.sort.desc ? -1 : 1;
        v.sort((a, b) => {
          let x = get(a), y = get(b);
          if (x == null || x === "") return 1;
          if (y == null || y === "") return -1;
          if (typeof x === "string") return x.localeCompare(y, undefined, { numeric: true, sensitivity: "base" }) * dir;
          return (x - y) * dir;
        });
      }
    }
    return v;
  }
  render() {
    const top = this.wrap.scrollTop;
    this.view = this._sorted();
    const cols = this.cols;
    const head = cols.map((c) => {
      const sorted = this.sort && this.sort.key === c.key;
      return `<th data-key="${c.key}" class="${c.cls || ""} ${sorted ? "sorted" + (this.sort.desc ? " desc" : "") : ""}" title="${esc(c.title || c.label)}">${c.label}<span class="rz"></span></th>`;
    }).join("");
    const colgroup = cols.map((c) => {
      const w = this.widths[c.key] ?? c.w;
      return `<col style="${w ? `width:${w}px` : ""}">`;
    }).join("");
    // The Name column takes what's left over, which is nothing in a narrow window, so the list scrolls sideways instead.
    const minWidth = cols.reduce((sum, c) => sum + (this.widths[c.key] ?? c.w ?? NAME_MIN_WIDTH), 0);
    let body = "";
    if (this.o.before) body += this.o.before() || "";
    for (const it of this.view) {
      const id = this.o.id(it);
      const cls = (this.sel.has(id) ? "sel " : "") + (this.o.rowClass ? this.o.rowClass(it) : "");
      body += `<tr data-id="${esc(id)}" class="${cls}">` +
        cols.map((c) => `<td class="${c.cls || ""}">${c.render ? c.render(it) : esc(it[c.key])}</td>`).join("") + "</tr>";
    }
    this.wrap.querySelector("table")?.remove();
    const thumbCls = cols.some((c) => c.thumb) ? "thumbs-" + (S.settings?.thumbs === "large" ? "large" : "small") : "";
    const emptyEl = this.wrap.querySelector(".empty-state");
    if (emptyEl) emptyEl.classList.toggle("hidden", !!this.view.length || !!(this.o.before && this.o.before()));
    this.wrap.insertAdjacentHTML("beforeend",
      `<table class="lv ${thumbCls}" style="min-width:${minWidth}px"><colgroup>${colgroup}</colgroup><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`);
    if (!this.view.length && !emptyEl && this.empty && !(this.o.before && this.o.before())) {
      this.wrap.querySelector("tbody").innerHTML = `<tr class="row-msg"><td colspan="${cols.length}">${this.empty}</td></tr>`;
    }
    this.wrap.scrollTop = top;
  }
  _paintSel() {
    $$("tbody tr[data-id]", this.wrap).forEach((tr) => tr.classList.toggle("sel", this.sel.has(tr.dataset.id)));
  }
  _down(e) {
    const rz = e.target.closest(".rz");
    if (rz) return this._resize(e, rz.parentElement);
    const th = e.target.closest("th");
    if (th) { if (e.button === 0) this._headerDrag(e, th); return; }
    const tr = e.target.closest("tr[data-id]");
    if (!tr) { if (e.button === 0) this.select([]); return; }
    if (e.button === 2 && this.sel.has(tr.dataset.id)) return;
    const id = tr.dataset.id;
    if (e.shiftKey && this.anchor) {
      const ids = this.view.map(this.o.id);
      const a = ids.indexOf(this.anchor), b = ids.indexOf(id);
      if (a >= 0 && b >= 0) return this.select(ids.slice(Math.min(a, b), Math.max(a, b) + 1), e.metaKey);
    }
    if (e.metaKey || e.ctrlKey) {
      this.sel.has(id) ? this.sel.delete(id) : this.sel.add(id);
      this.anchor = id;
      this._paintSel();
      this.o.onSel && this.o.onSel(this.selected());
      return;
    }
    this.anchor = id;
    this.select([id]);
  }
  _key(e) {
    const ids = this.view.map(this.o.id);
    if ((e.metaKey || e.ctrlKey) && e.key === "a") { e.preventDefault(); this.select(ids); return; }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const cur = ids.indexOf(this.anchor);
      const nxt = Math.max(0, Math.min(ids.length - 1, cur + (e.key === "ArrowDown" ? 1 : -1)));
      if (ids[nxt]) {
        this.anchor = ids[nxt];
        this.select([ids[nxt]], false);
        $(`tr[data-id="${CSS.escape(ids[nxt])}"]`, this.wrap)?.scrollIntoView({ block: "nearest" });
      }
      return;
    }
    if (e.key === "Enter" && this.o.onEnter) { e.preventDefault(); this.o.onEnter(this.selected()); }
    if ((e.key === "Delete" || e.key === "Backspace") && this.o.onDelete) { e.preventDefault(); this.o.onDelete(this.selected()); }
  }
  // click = sort; drag sideways = move the column
  _headerDrag(e, th) {
    e.preventDefault();
    const key = th.dataset.key, x0 = e.clientX;
    const ths = [...th.parentElement.children];
    let moved = false, target = null;
    const mv = (ev) => {
      if (!moved && Math.abs(ev.clientX - x0) < 6) return;
      moved = true;
      th.classList.add("col-dragging");
      ths.forEach((h) => h.classList.remove("drop-before", "drop-after"));
      target = ths.find((h) => { const r = h.getBoundingClientRect(); return ev.clientX >= r.left && ev.clientX < r.right; });
      if (target && target !== th) {
        const r = target.getBoundingClientRect();
        target.classList.add(ev.clientX < r.left + r.width / 2 ? "drop-before" : "drop-after");
      }
    };
    const up = () => {
      document.removeEventListener("mousemove", mv);
      document.removeEventListener("mouseup", up);
      if (!moved) {
        this.sort = this.sort && this.sort.key === key ? (this.sort.desc ? null : { key, desc: true }) : { key, desc: false };
        store.set(`sort.${this.name}`, this.sort);
        return this.render();
      }
      const after = target && target.classList.contains("drop-after");
      if (!target || target === th) return this.render();
      const order = this.cols.map((c) => c.key).filter((k) => k !== key);
      order.splice(order.indexOf(target.dataset.key) + (after ? 1 : 0), 0, key);
      const rest = this.allCols.map((c) => c.key).filter((k) => !order.includes(k));
      this.savePrefs({ order: [...order, ...rest] });
    };
    document.addEventListener("mousemove", mv);
    document.addEventListener("mouseup", up);
  }
  _resize(e, th) {
    e.preventDefault();
    const key = th.dataset.key, x0 = e.clientX, w0 = th.getBoundingClientRect().width;
    const col = this.wrap.querySelectorAll("col")[[...th.parentElement.children].indexOf(th)];
    const table = th.closest("table"), min0 = parseFloat(table.style.minWidth) || 0;
    const mv = (ev) => {
      const w = Math.max(24, w0 + ev.clientX - x0);
      col.style.width = w + "px";
      table.style.minWidth = min0 + w - w0 + "px";
    };
    const up = (ev) => {
      document.removeEventListener("mousemove", mv);
      document.removeEventListener("mouseup", up);
      this.widths[key] = Math.max(24, Math.round(w0 + ev.clientX - x0));
      store.set(`widths.${this.name}`, this.widths);
    };
    document.addEventListener("mousemove", mv);
    document.addEventListener("mouseup", up);
  }
}

// ---------------------------------------------------------------- tooltip
const Tip = {
  el: null, timer: null,
  schedule(e, fn) {
    clearTimeout(this.timer);
    this.hide();
    this.timer = setTimeout(() => {
      const html = fn();
      if (!html) return;
      this.el.innerHTML = html;
      this.el.style.display = "block";
      this.move(e);
    }, 550);
  },
  move(e) {
    if (this.el.style.display !== "block") { this._last = e; return; }
    const r = this.el.getBoundingClientRect();
    let x = e.clientX + 14, y = e.clientY + 18;
    if (x + r.width > innerWidth - 4) x = innerWidth - r.width - 4;
    if (y + r.height > innerHeight - 4) y = e.clientY - r.height - 8;
    this.el.style.left = x + "px";
    this.el.style.top = y + "px";
  },
  hide() { clearTimeout(this.timer); if (this.el) this.el.style.display = "none"; },
};
function mediaTip(it) {
  if (!it) return "";
  const meta = [it.uploader, it.site, fmt.dur(it.duration), it.views != null ? fmt.views(it.views) + " views" : ""].filter(Boolean).join(" · ");
  return `<div class="tt">${it.thumbnail ? `<img src="${esc(it.thumbnail)}" referrerpolicy="no-referrer">` : ""}<div>
    <div class="tt-t">${esc(it.title)}</div><div class="tt-m">${esc(meta)}</div>
    ${it.playlist ? `<div class="tt-m">Playlist: ${esc(it.playlist)}</div>` : ""}</div></div>`;
}

// ---------------------------------------------------------------- menus
const Menu = {
  open: null,
  show(x, y, items, owner) {
    this.close();
    const el = document.createElement("div");
    el.className = "dropdown";
    el.innerHTML = items.map((it, i) => it === "-" ? `<div class="sep"></div>` :
      `<div class="mi ${it.disabled ? "disabled" : ""} ${it.checked ? "checked" : ""} ${it.radio ? "radio" : ""}" data-i="${i}">${esc(it.label)}${it.key ? `<span class="key">${esc(keyLabel(it.key))}</span>` : ""}</div>`).join("");
    $("#menus").appendChild(el);
    const r = el.getBoundingClientRect();
    el.style.left = Math.min(x, innerWidth - r.width - 4) + "px";
    el.style.top = Math.min(y, innerHeight - r.height - 4) + "px";
    el.addEventListener("mousedown", (e) => e.stopPropagation());
    el.addEventListener("click", (e) => {
      const mi = e.target.closest(".mi");
      if (!mi || mi.classList.contains("disabled")) return;
      const it = items[+mi.dataset.i];
      this.close();
      it.run && it.run();
    });
    this.open = { el, owner };
    owner && owner.classList.add("open");
  },
  close() {
    if (!this.open) return;
    this.open.el.remove();
    this.open.owner && this.open.owner.classList.remove("open");
    this.open = null;
  },
};
document.addEventListener("mousedown", (e) => { if (!e.target.closest(".menu")) Menu.close(); });

const MENUS = {
  file: () => [
    { label: "Paste Link & Search", key: "⌘V", run: pasteAndSearch },
    { label: "New Search", key: "⌘N", run: newSearch },
    "-",
    { label: "Open Download Folder", key: "⌘O", run: () => api("/api/open", { what: "folder" }) },
    { label: "Options...", key: "⌘,", run: () => openOptions() },
    "-",
    { label: "Exit", key: WIN ? "Alt+F4" : "⌘Q", run: () => winAction("close"), disabled: !NATIVE },
  ],
  view: () => [
    { label: "Filter Panel", checked: !document.body.classList.contains("no-filters"), run: () => { document.body.classList.toggle("no-filters"); $("#page-search .sidebar").classList.toggle("hidden"); } },
    { label: "Download Details Pane", checked: !$("#job-details").classList.contains("hidden"), run: () => { $("#job-details").classList.toggle("hidden"); $("#job-splitter").classList.toggle("hidden"); } },
    "-",
    ...[["blue", "Luna Blue"], ["olive", "Olive Green"], ["silver", "Silver"]].map(([v, l]) => ({
      label: l, radio: S.settings.theme === v, run: () => saveSettings({ theme: v }),
    })),
  ],
  nav: () => [
    { label: "Search", key: "⌘1", run: () => showPage("search") },
    { label: "Monitor", key: "⌘2", run: () => showPage("monitor") },
    { label: "Edit", key: "⌘3", run: () => showPage("edit") },
    "-",
    { label: "Close Search Tab", key: "⇧⌘W", run: () => S.active && closeSearch(S.active.id), disabled: !S.active },
  ],
  tools: () => [
    { label: "Options...", key: "⌘,", run: () => openOptions() },
    { label: "Update Download Engine", run: () => openOptions("engine") },
    "-",
    { label: "Pause All Downloads", run: () => api("/api/jobs/bulk", { action: "pause_all" }).then(poll) },
    { label: "Resume All Downloads", run: () => api("/api/jobs/bulk", { action: "resume_all" }).then(poll) },
    { label: "Clear Inactive Downloads", run: () => api("/api/jobs/bulk", { action: "clear" }).then(poll) },
  ],
  help: () => [
    { label: "Supported Sites", run: () => openUrl("https://github.com/yt-dlp/yt-dlp/blob/master/supportedsites.md") },
    { label: "Downloading from Instagram, Facebook & X...", run: cookiesHelp },
    { label: "Keyboard Shortcuts", run: shortcutsHelp },
    "-",
    { label: "Check for Updates...", run: () => checkUpdates(true) },
    { label: "About NooNoo", run: about },
  ],
};
$$("#menubar .menu").forEach((m) => {
  m.addEventListener("mousedown", (e) => {
    e.stopPropagation();
    if (Menu.open && Menu.open.owner === m) return Menu.close();
    const r = m.getBoundingClientRect();
    Menu.show(r.left, r.bottom, MENUS[m.dataset.menu](), m);
  });
  m.addEventListener("mouseenter", () => {
    if (Menu.open && Menu.open.owner && Menu.open.owner !== m) {
      const r = m.getBoundingClientRect();
      Menu.show(r.left, r.bottom, MENUS[m.dataset.menu](), m);
    }
  });
});

// ---------------------------------------------------------------- dialogs
function dialog({ title, body, buttons = [], cls = "", width, onClose, modal = true }) {
  const back = document.createElement("div");
  back.className = modal ? "modal-back" : "";
  back.innerHTML = `<div class="xp-window ${cls}" ${width ? `style="width:${width}px"` : ""}>
      <div class="xw-title"><span>${esc(title)}</span><button class="tb-btn tb-close" title="Close"></button></div>
      <div class="xw-body"></div><div class="xw-foot"></div></div>`;
  const win = back.querySelector(".xp-window");
  const bodyEl = back.querySelector(".xw-body");
  typeof body === "string" ? (bodyEl.innerHTML = body) : bodyEl.appendChild(body);
  const foot = back.querySelector(".xw-foot");
  let closed = false;
  const close = (v) => { if (closed) return; closed = true; back.remove(); onClose && onClose(v); };
  buttons.forEach((b) => {
    const btn = document.createElement("button");
    btn.className = "xp-btn" + (b.default ? " default" : "") + (b.left ? " left" : "");
    btn.textContent = b.label;
    btn.onclick = () => { const r = b.run ? b.run(close) : undefined; if (r !== false && !b.keepOpen) close(b.value); };
    foot.appendChild(btn);
  });
  if (!buttons.length) foot.remove();
  back.querySelector(".tb-close").onclick = () => close(null);
  // drag by title bar
  const tb = back.querySelector(".xw-title");
  tb.addEventListener("mousedown", (e) => {
    if (e.target.closest(".tb-btn")) return;
    const r = win.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
    win.style.position = "fixed";
    const mv = (ev) => { win.style.left = ev.clientX - dx + "px"; win.style.top = Math.max(0, ev.clientY - dy) + "px"; win.style.right = "auto"; win.style.bottom = "auto"; };
    const up = () => { document.removeEventListener("mousemove", mv); document.removeEventListener("mouseup", up); };
    mv(e);
    document.addEventListener("mousemove", mv);
    document.addEventListener("mouseup", up);
  });
  $("#dialogs").appendChild(back);
  paintIcons(back);
  back._close = close;
  return { el: back, win, body: bodyEl, close };
}
function msgbox(title, text, { icon: ic = "info32", buttons = [{ label: "OK", default: true, value: true }] } = {}) {
  return new Promise((res) => {
    dialog({ title, cls: "msgbox", buttons, onClose: res,
      body: `<div data-icon="${ic}"></div><div class="msg">${text}</div>` });
  });
}
const confirmBox = (title, text, ok = "OK") =>
  msgbox(title, text, { icon: "warn32", buttons: [{ label: ok, default: true, value: true }, { label: "Cancel", value: false }] });

function about() {
  api("/api/tools").then((t) => {
    const v = t.status;
    const ver = S.stats?.update?.current;
    msgbox("About NooNoo", `<b style="font-size:13px">NooNoo</b>${ver ? " " + esc(ver) : ""} — your own media downloader.
Designed and built by <b>${esc(AUTHOR)}</b>.

No limits, no ads. Powered by:
  yt-dlp ${esc(v["yt-dlp"] || "?")}   ·   ffmpeg ${esc(v.ffmpeg || "?")}   ·   deno ${esc(v.deno || "?")}

© ${new Date().getFullYear()} ${esc(AUTHOR)}`, { icon: "logoBig" });
  });
}
function cookiesHelp() {
  msgbox("Instagram, Facebook, X & private videos", `Many sites only show media to logged-in users.

NooNoo can borrow your login from a browser you already use:
<b>Tools › Options › Accounts</b> → pick that browser.

${WIN ? `• Firefox works best.
• Chrome, Edge and Brave lock their logins away from other programs, so borrowing from them often doesn't work on Windows. Logging in to the site in Firefox and borrowing from that does.` : `• Chrome/Brave/Edge: macOS will ask for Keychain access — <a href="#" data-keychain>what that prompt means</a>.
• Safari: give the terminal / NooNoo “Full Disk Access” in System Settings › Privacy.
• Firefox works without prompts.`}

Only use this for content you're allowed to download.`, { icon: "info32" });
  if (!WIN) $$("#dialogs [data-keychain]").pop().onclick = (e) => { e.preventDefault(); keychainHelp(KEYCHAIN_NAMES[S.settings.cookies_browser] ? S.settings.cookies_browser : "chrome"); };
}
// Chromium browsers lock their cookies with a key kept in the login Keychain under "<name> Safe Storage".
const KEYCHAIN_NAMES = { chrome: "Chrome", brave: "Brave", edge: "Microsoft Edge", chromium: "Chromium", opera: "Opera", vivaldi: "Vivaldi" };
function keychainHelp(browser) {
  const name = KEYCHAIN_NAMES[browser];
  if (!name) return;
  const item = esc(name + " Safe Storage");
  msgbox("About the Keychain prompt", `When NooNoo first uses your ${esc(name)} login, macOS shows its own window:

  <i>“security wants to use your confidential information stored in “${item}” in your keychain.”</i>

That's expected, and it's safer than it sounds:
• <b>security</b> is Apple's built-in Keychain tool. yt-dlp uses it to ask macOS for one item, nothing else.
• <b>${item}</b> is the key ${esc(name)} locks its cookies with. It isn't your saved passwords, card details or Mac password.
• The password box belongs to macOS, not NooNoo. It wants your Keychain password (usually your Mac password). macOS checks it; NooNoo never sees it.

Which button?
• <b>Allow</b> — lets it through this once. Most private; macOS asks again next time.
• <b>Always Allow</b> — no more questions, but any app that uses Apple's security tool could then read this key without asking.
• <b>Deny</b> — fine too. NooNoo just stays logged out.

Changed your mind? Keychain Access › login › “${item}” › Access Control.`, { icon: "info32" });
}
function shortcutsHelp() {
  const rows = [["⌘V", "Paste link(s) and search"], ["⌘F / ⌘N", "Focus search box / new search"],
    ["Enter", "Download selected (audio with ⇧Enter)"], ["⌫ / Delete", "Junk results · remove downloads"],
    ["⌘A", "Select all"], ["⌘1 ⌘2 ⌘3", "Search / Monitor / Edit"],
    [WIN ? "Ctrl+W / Alt+F4" : "⌘W", "Close window (quits NooNoo)"], ["⇧⌘W", "Close search tab"], ["⌘,", "Options"],
    "", "Edit tab", ["Space", "Play / pause"], ["J  K  L", "Play backwards / stop / play forwards"],
    ["", "(J or L again: 2×, 4×, 8×)"], ["K + J / K + L", "One frame back / forward"],
    ["← →", "One frame (⇧: 10 frames)"], ["I  O", "Mark In / Mark Out (also E / R)"],
    ["Q  W", "Go to In / Go to Out (also Home / End)"], ["G", "Clear marks (whole clip)"],
    ["\\", "Play In to Out"], ["-  =", "Zoom the timeline out / in"], ["Enter", "Export"]]
    .map((r) => Array.isArray(r) ? [keyLabel(r[0]), keyLabel(r[1])] : r);
  const w = Math.max(...rows.filter(Array.isArray).map((r) => r[0].length)) + 2;
  msgbox("Keyboard Shortcuts", esc(rows.map((r) => Array.isArray(r) ? r[0].padEnd(w) + r[1] : r).join("\n")), { icon: "info32" });
}

// ---------------------------------------------------------------- NooNoo.app / NooNoo.exe bridge
// In the app, window chrome, folder pickers and the clipboard are handled natively (Swift on a Mac,
// C# on Windows); dragging the title bar and the size grip are handled there too, so they track the
// cursor exactly. A Mac app sees the mouse itself; on Windows the page says when a drag starts.
const NATIVE = SHELL === "app" && (window.webkit?.messageHandlers?.noonoo || window.chrome?.webview);
const nativeWait = {};
let nativeSeq = 0;
window.__nativeReply = (id, value) => { nativeWait[id]?.(value); delete nativeWait[id]; };
function native(action, data = {}) {
  if (!NATIVE) return Promise.resolve(null);
  return new Promise((res) => { const id = ++nativeSeq; nativeWait[id] = res; NATIVE.postMessage({ id, action, ...data }); });
}
function blink(host) {
  const svg = host && host.querySelector("svg:has(.nn-eyes)");
  if (!svg || svg.classList.contains("blink")) return;
  svg.classList.add("blink");
  svg.addEventListener("animationend", () => svg.classList.remove("blink"), { once: true });
}
// the app's title bar strip belongs to macOS, so the app tells us when the pointer reaches the icon
window.noonooBlink = (sel) => blink($(sel));
// app menu bar items (NooNoo › About, Preferences...) call in here
window.noonooMenu = (cmd) => ({ about, options: () => openOptions(), paste: pasteAndSearch, updates: () => checkUpdates(true),
  search: () => showPage("search"), monitor: () => showPage("monitor"), edit: () => showPage("edit") }[cmd] || (() => {}))();
function winAction(action) { return native(action); }
$$("[data-win]").forEach((b) => b.addEventListener("click", () => winAction(b.dataset.win)));
if (NATIVE && WIN && FRAME === "xp") {
  $("#titlebar").addEventListener("mousedown", (e) => {
    if (e.button !== 0 || e.target.closest(".tb-buttons")) return;
    e.preventDefault();
    native(e.detail === 2 ? "maximize" : "dragWindow");
  });
  $("#sizegrip").addEventListener("mousedown", (e) => { if (e.button === 0) { e.preventDefault(); native("dragGrip"); } });
}
async function pickFolder(start) {
  if (NATIVE) return native("chooseFolder", { start });
  return (await api("/api/choose-folder", { start })).path;
}

// ---------------------------------------------------------------- pages
function showPage(p) {
  S.page = p;
  $$(".maintab").forEach((t) => t.classList.toggle("active", t.dataset.page === p));
  $$(".page").forEach((pg) => pg.classList.toggle("active", pg.id === "page-" + p));
  if (p === "monitor") { renderJobs(); $("#jobs-wrap").focus(); }
  if (p === "search") renderSearch();
  if (p === "edit") {
    fillExport();
    refreshBin(true);
    if (!ED.view) {
      $("#bin-wrap").focus();
      if (!ED.cur) viewerMsg(`<b>Pick a clip on the left to trim it or export it again.</b><br>Every finished download is here. Add File... brings in anything else from your ${COMPUTER}.`);
    }
  }
}
$$(".maintab").forEach((t) => t.addEventListener("click", () => showPage(t.dataset.page)));

function openUrl(u) { return api("/api/open", { what: "url", path: u }).catch((e) => flash(e.message)); }

function flash(msg, ms = 4000) {
  S.flash = { msg, until: Date.now() + ms };
  renderStatus();
}

// ================================================================= SEARCH
let searchSeq = 0;
const VIDEO_Q = [["best", "Best available"], ["2160", "2160p (4K)"], ["1440", "1440p"], ["1080", "1080p"], ["720", "720p"], ["480", "480p"], ["360", "360p"]];
const AUDIO_F = [["mp3", "MP3"], ["m4a", "M4A (AAC)"], ["opus", "Opus"], ["flac", "FLAC"], ["wav", "WAV"], ["wav_avid", "WAV 48k/24-bit (Avid)"], ["best", "Original"]];
const FORMAT_GROUPS = [["Everyday", (k) => k === "h264" || k === "hevc"],
                       ["ProRes — Premiere, Resolve, Final Cut", (k) => k.startsWith("prores")],
                       ["Avid HD — 1920×1080", (k) => k.startsWith("dnxhd")],
                       ["Avid 4K & other sizes", (k) => k.startsWith("dnxhr")]];
const FPS = [["source", "Match source"], ["23.976", "23.976 fps"], ["24", "24 fps"], ["25", "25 fps"], ["29.97", "29.97 fps"],
             ["30", "30 fps"], ["50", "50 fps"], ["59.94", "59.94 fps"], ["60", "60 fps"]];

// <select> options for video formats: everyday ones, then editing (Avid / Premiere / Resolve) ones
function vformatOptions(cur) {
  const o = (k) => `<option value="${k}" ${k === cur ? "selected" : ""}>${esc(S.videoFormats[k])}</option>`;
  return FORMAT_GROUPS.map(([label, test]) =>
    `<optgroup label="${esc(label)}">${Object.keys(S.videoFormats).filter(test).map(o).join("")}</optgroup>`).join("");
}
const shortPath = (p) => (p || "").replace(S.home, "~");
const lastFolders = (p, n) => p.split(/[\\/]/).slice(-n).join(PATH_SEP);
// Popularity: 0-4 stars from the view count (1K, 10K, 100K, 1M+); blank when the site doesn't say
function stars(it) {
  if (it.views == null) return "";
  const n = Math.max(0, Math.min(4, Math.round(Math.log10(Math.max(1, it.views)) - 2)));
  let s = "";
  for (let i = 0; i < 4; i++) s += icon("star", i < n);
  return `<span class="stars" title="${fmt.views(it.views)} views">${s}</span>`;
}

const thumbImg = (url) => url ? `<img class="th" src="${esc(url)}" loading="lazy" referrerpolicy="no-referrer">` : "";
// Thumbnails that fail to load. A listener, since the Content-Security-Policy blocks inline handlers.
document.addEventListener("error", (e) => {
  if (e.target instanceof HTMLImageElement && e.target.classList.contains("th")) e.target.style.visibility = "hidden";
}, true);
const thumbCol = (get, extra = {}) => ({
  key: "thumb", label: "", title: "Thumbnail", thumb: true, cls: "c-thumb", render: (i) => thumbImg(get(i)),
  get w() { return S.settings?.thumbs === "large" ? 108 : 64; }, ...extra,
});
const thumbSizeMenu = () => [["small", "Small Thumbnails"], ["large", "Large Thumbnails"]].map(([v, l]) => ({
  label: l, radio: S.settings.thumbs === v, run: () => saveSettings({ thumbs: v }).then(() => { results.render(); jobsView.render(); }),
}));

const resultCols = [
  thumbCol((i) => i.thumb_small || i.thumbnail, {
    visible: () => S.settings?.thumbs !== "off",
    toggle: (on) => saveSettings({ thumbs: on ? "small" : "off" }).then(() => results.render()) }),
  { key: "title", label: "Name", w: null, fixed: true },
  { key: "duration", label: "Length", w: 54, cls: "num", render: (i) => fmt.dur(i.duration) },
  { key: "uploader", label: "Uploader", w: 120 },
  { key: "album", label: "Album", w: 120, render: (i) => i.album ? esc(i.album) : (i._details === "pending" ? `<span class="muted">…</span>` : "") },
  { key: "date", label: "Date", w: 78, render: (i) => i.date ? fmt.date(i.date) : (i._details === "pending" ? `<span class="muted">…</span>` : ""), sortVal: (i) => i.date || "" },
  { key: "views", label: "Views", w: 56, cls: "num", render: (i) => fmt.views(i.views) },
  { key: "rating", label: "Popularity", w: 70, render: stars, sortVal: (i) => i.views ?? -1, title: "Popularity (stars from view count)" },
  { key: "ext", label: "Type", w: 50, render: (i) => esc(i.kind === "audio" ? "audio" : (i.quality || "video")), sortVal: (i) => parseInt(i.quality) || 0 },
  { key: "size", label: "Size", w: 66, cls: "num", render: (i) => fmt.size(i.size) },
  { key: "kind", label: "", w: 24, cls: "c-icon", render: (i) => icon(i.kind === "audio" ? "fileAudio" : "fileVideo"), title: "File Icon" },
  { key: "site", label: "Source", w: 84 },
];

const results = new ListView($("#results-wrap"), "results", resultCols, {
  id: (i) => i._id,
  onDbl: (i) => i && download([i], S.settings.default_kind),
  onEnter: (sel) => download(sel, S.settings.default_kind),
  onDelete: (sel) => junk(sel),
  onSel: () => updateSearchButtons(),
  rowClass: (i) => (i._queued ? "queued" : ""),
  tooltip: mediaTip,
  colMenuExtra: () => S.settings.thumbs === "off" ? [] : thumbSizeMenu(),
  before: () => {
    const s = S.active;
    if (!s) return "";
    if (s.status === "error") return `<tr><td colspan="${resultCols.length}" class="err-banner">${esc(s.error)}</td></tr>`;
    if (s.errors && s.errors.length) return `<tr><td colspan="${resultCols.length}" class="err-banner">Not in this list, so these won't download:\n${esc(s.errors.join("\n"))}</td></tr>`;
    if (s.status === "searching" && !s.items.length) return `<tr class="row-msg"><td colspan="${resultCols.length}">Searching... (the first lookup on a site can take a few seconds)</td></tr>`;
    if (s.login && s.login.length) return `<tr><td colspan="${resultCols.length}" class="info-banner">Signed in with your ${esc(s.loginBrowser)} login for ${esc(s.login.join(", "))} — the site wouldn't show this logged out.</td></tr>`;
    return "";
  },
  onContext: (e, sel) => Menu.show(e.clientX, e.clientY, [
    { label: "Download Video", run: () => download(sel, "video") },
    { label: "Download Audio Only", run: () => download(sel, "audio") },
    { label: "Download to Folder...", run: async () => { const f = await pickFolder(S.settings.output_dir); f && download(sel, "video", "", f); } },
    { label: "Download Audio to Folder...", run: async () => { const f = await pickFolder(S.settings.output_dir); f && download(sel, "audio", "", f); } },
    { label: "Download Part...", run: focusPart },
    "-",
    ...VIDEO_Q.slice(1).map(([v, l]) => ({ label: "Download at " + l, run: () => download(sel, "video", v) })),
    "-",
    { label: "Open Page in Browser", run: () => sel.forEach((i) => openUrl(i.url)), disabled: sel.length > 5 },
    { label: "Copy Link" + (sel.length > 1 ? "s" : ""), run: () => copyText(sel.map((i) => i.url).join("\n")) },
    { label: "Search Uploader", run: () => runSearch(sel[0].uploader), disabled: !sel[0].uploader },
    "-",
    { label: "Junk", key: "⌫", run: () => junk(sel) },
  ]),
});
$("#results-wrap").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.shiftKey) { e.preventDefault(); e.stopImmediatePropagation(); download(results.selected(), "audio"); }
}, true);

function visibleItems(s) {
  const f = s.filters;
  return s.items.filter((i) => !s.junked.has(i._id) &&
    (f.media === "all" || i.kind === f.media) &&
    (!f.site || i.site === f.site) &&
    (!f.uploader || i.uploader === f.uploader));
}

function newSearch() {
  showPage("search");
  const q = $("#q");
  q.value = "";
  q.focus();
}

function runSearch(query, source) {
  query = (query ?? $("#q").value).trim();
  if (!query) { $("#q").focus(); return; }
  source = source || "youtube";
  $("#q").value = query;
  showPage("search");
  const lines = query.split(/\s+/);
  const isUrls = lines.every((l) => /^(https?:\/\/|www\.)|^[\w-]+(\.[\w-]+)+\/\S*$/i.test(l));
  if (isUrls && lines.length === 1 && S.settings.instant_download) {
    download([{ url: query, title: query, _id: "x" }], S.settings.default_kind);
    return;
  }
  const s = {
    id: "s" + (++searchSeq), query, source, status: "searching", items: [], errors: [], error: "",
    label: isUrls ? shortUrl(lines[0]) + (lines.length > 1 ? ` +${lines.length - 1}` : "") : query,
    filters: { media: "all", site: null, uploader: null }, sel: new Set(), junked: new Set(),
  };
  S.searches.push(s);
  S.active = s;
  renderSearch();
  api("/api/search", { id: s.id, query, source })
    .then((r) => {
      s.items = r.items.map((it, i) => ({ ...it, _id: s.id + "-" + i }));
      s.errors = r.errors || [];
      s.login = r.login || [];
      s.loginBrowser = r.login_browser;
      s.status = "done";
      if (isUrls && s.items.length === 1) s.label = s.items[0].title;
      if (isUrls && s.items.length > 1 && s.items[0].playlist) s.label = s.items[0].playlist;
      if (s.items.length === 1) s.sel.add(s.items[0]._id);  // single link: ready to hit Download
      if (s.errors.length) {   // a banner is easy to miss under a long playlist
        const n = s.errors.length;
        msgbox("Not everything was found", `${n === 1 ? "This one" : `These ${n}`} won't download. NooNoo found the rest.
<div class="missing-list">${esc(s.errors.join("\n"))}</div>`, { icon: "warn32" });
        if (!document.hasFocus()) api("/api/notify/missing", { count: n, label: s.label }).catch(() => {});
      }
      fetchDetails(s);
    })
    .catch((e) => { s.status = "error"; s.error = e.message; })
    .finally(() => { if (S.searches.includes(s)) renderSearch(); });
}
// Keyword searches come back without upload dates (and often sizes); look them up a few at a time
// and fill the rows in as answers arrive.
async function fetchDetails(s) {
  if (!S.settings.fetch_details) return;
  const todo = s.items.filter((i) => (!i.date || !i.size || !i.album) && /^https?:/.test(i.url));
  if (!todo.length) return;
  todo.forEach((i) => (i._details = "pending"));
  const chunks = [];
  for (const kind of ["video", "audio"]) {
    const group = todo.filter((i) => i.kind === kind);
    for (let k = 0; k < group.length; k += 3) chunks.push(group.slice(k, k + 3));
  }
  let redraw = null;
  const paint = () => { if (!redraw) redraw = setTimeout(() => { redraw = null; if (S.active === s) results.render(); }, 250); };
  const worker = async () => {
    while (chunks.length && S.searches.includes(s)) {
      const chunk = chunks.shift();
      try {
        const r = await api("/api/search/details", { id: s.id, urls: chunk.map((i) => i.url), kind: chunk[0].kind });
        chunk.forEach((i) => {
          const d = r.details[i.url];
          if (!d) return;
          i.size = i.size || d.size;
          i.album = i.album || d.album;
          if (i.site === "Spotify") {   // Spotify's own date and tags win; YouTube Music fills in the album
            if (i.tags && !i.tags.album && d.album) i.tags.album = d.album;
            return;
          }
          i.date = i.date || d.date;
          i.quality = i.quality || d.quality;
          i.views = i.views ?? d.views;
        });
      } catch {}
      chunk.forEach((i) => (i._details = "done"));
      paint();
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  paint();
}
function shortUrl(u) {
  try { const x = new URL(u.startsWith("http") ? u : "https://" + u); return x.hostname.replace(/^www\./, "") + x.pathname.slice(0, 18); }
  catch { return u.slice(0, 30); }
}
function stopSearch() {
  const s = S.active;
  if (s && s.status === "searching") api("/api/search/cancel", { id: s.id });
}
function closeSearch(id) {
  const i = S.searches.findIndex((s) => s.id === id);
  if (i < 0) return;
  const [s] = S.searches.splice(i, 1);
  if (s.status === "searching") api("/api/search/cancel", { id: s.id });
  if (S.active === s) S.active = S.searches[i] || S.searches[i - 1] || null;
  renderSearch();
}

function renderSearch() {
  const s = S.active;
  // tabs
  $("#result-tabs").innerHTML = S.searches.map((x) => {
    const n = x.status === "searching" ? `<span class="spinner"></span>` : "";
    const cnt = x.status === "done" ? ` (${visibleItems(x).length})` : x.status === "error" ? " (!)" : "";
    return `<div class="rtab ${x === s ? "active" : ""}" data-id="${x.id}" title="${esc(x.query)}">
      <span class="rt-x" data-close="${x.id}">${icon("xRed")}</span>${n}
      <span class="rt-label ${x === s ? "hl" : ""}">${esc(x.label)}</span><span class="muted">${cnt}</span></div>`;
  }).join("");
  // filters
  renderFilters();
  $("#search-empty").classList.toggle("hidden", !!s);
  if (!s) { results.setItems([], new Set()); $("#results-wrap table")?.remove(); updateSearchButtons(); return; }
  results.setItems(visibleItems(s), s.sel);
  updateSearchButtons();
}
$("#result-tabs").addEventListener("mousedown", (e) => {
  const x = e.target.closest("[data-close]");
  if (x) { closeSearch(x.dataset.close); return; }
  const t = e.target.closest(".rtab");
  if (t) { S.active = S.searches.find((s) => s.id === t.dataset.id); renderSearch(); }
});

function renderFilters() {
  const s = S.active;
  const box = $("#filters");
  if (!s || !s.items.length) { box.innerHTML = ""; return; }
  const base = s.items.filter((i) => !s.junked.has(i._id));
  const count = (key, pred = () => true) => {
    const m = new Map();
    base.filter(pred).forEach((i) => { const v = i[key] || ""; if (v) m.set(v, (m.get(v) || 0) + 1); });
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  };
  const f = s.filters;
  const nA = base.filter((i) => i.kind === "audio").length;
  const li = (attr, val, label, n, sel, ic) =>
    `<li class="${sel ? "sel" : ""}" data-f="${attr}" data-v="${esc(val)}">${ic ? icon(ic) : ""}<span class="lbl">${esc(label)}</span><span class="cnt">${n != null ? n : ""}</span></li>`;
  const media = `<div class="filter-box"><div class="fb-head">Media</div><ul class="fb-list">
      ${li("media", "all", "All", `(${base.length})`, f.media === "all", "all16")}
      ${li("media", "audio", "Audio", nA, f.media === "audio", "fileAudio")}
      ${li("media", "video", "Video", base.length - nA, f.media === "video", "fileVideo")}</ul></div>`;
  const sites = count("site", (i) => f.media === "all" || i.kind === f.media);
  const ups = count("uploader", (i) => (f.media === "all" || i.kind === f.media) && (!f.site || i.site === f.site));
  const list = (title, attr, entries, cur, ic) => entries.length < 1 ? "" :
    `<div class="filter-box"><div class="fb-head">${title}</div><ul class="fb-list">
      ${li(attr, "", "All", `(${entries.length})`, !cur)}
      ${entries.slice(0, 100).map(([v, n]) => li(attr, v, v, n, cur === v, ic)).join("")}</ul></div>`;
  box.innerHTML = media + list("Source", "site", sites, f.site, "globe16") + list("Uploader", "uploader", ups, f.uploader, "user16");
}
$("#filters").addEventListener("click", (e) => {
  const li = e.target.closest("li[data-f]");
  if (!li || !S.active) return;
  const f = S.active.filters;
  f[li.dataset.f] = li.dataset.f === "media" ? li.dataset.v : (li.dataset.v || null);
  if (li.dataset.f === "site") f.uploader = null;
  renderSearch();
});
$("#back-to-search").addEventListener("click", () => {
  if (S.active) S.active.filters = { media: "all", site: null, uploader: null };
  renderSearch();
  $("#q").focus();
  $("#q").select();
});

function updateSearchButtons() {
  const sel = results.selected ? (results.view ? results.selected() : []) : [];
  const has = sel.length > 0;
  $("#act-download").disabled = !has;
  $("#act-audio").disabled = !has;
  $("#act-browse").disabled = !has || sel.length > 5;
  $("#act-junk").disabled = !has;
  $("#act-stop").disabled = !(S.active && S.active.status === "searching");
  updateNameBox(sel);
}

// File name box: names whatever is selected. One result starts from its title, ready to edit; several
// are left to their own titles unless a name is typed, which then gets numbered. A new selection starts afresh.
const nameBox = { key: null, title: "" };
function updateNameBox(sel) {
  const key = sel.map((i) => i._id).sort().join();
  if (key === nameBox.key) return;
  nameBox.key = key;
  nameBox.title = sel.length === 1 ? sel[0].title || "" : "";
  const box = $("#quick-name");
  box.disabled = !sel.length;
  box.value = nameBox.title;
  box.placeholder = !sel.length ? "Select a result to name it" : sel.length > 1 ? `Their own titles, or a name to number 1-${sel.length}` : "";
}
// The name for each of these items, or "" for the usual name. Only for the selection the box is showing.
function chosenNames(items) {
  const typed = $("#quick-name").value.trim();
  const sel = results.view ? results.selected() : [];
  const same = items.length === sel.length && items.every((i) => sel.includes(i));
  if (!same || !typed || typed === nameBox.title) return items.map(() => "");
  if (items.length === 1) return [typed];
  const width = Math.max(2, String(items.length).length);
  return items.map((_, n) => `${typed} ${String(n + 1).padStart(width, "0")}`);
}
$("#quick-name").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); e.target.blur(); }
  if (e.key === "Escape") { e.target.value = nameBox.title; e.target.blur(); }
});
$("#quick-name").addEventListener("blur", (e) => { if (!e.target.value.trim()) e.target.value = nameBox.title; });

function junk(sel) {
  const s = S.active;
  if (!s || !sel.length) return;
  sel.forEach((i) => { s.junked.add(i._id); s.sel.delete(i._id); });
  renderSearch();
}

async function download(items, kind, quality, folder, clip) {
  items = items.filter(Boolean);
  if (!items.length) return;
  const fromPanel = clip === undefined;
  if (fromPanel) {   // Search › Part, bottom right
    clip = panelPart(items);
    if (clip === false) return;
  }
  const q = kind === "video" ? (quality || S.settings.video_quality) : "";
  try {
    if (!folder && !(await commitSaveFolder())) {
      msgbox("Save to", esc($("#quick-folder").title), { icon: "warn32" });
      return;
    }
    const dest = folder || S.settings.output_dir;
    const names = chosenNames(items);
    const r = await api("/api/download", {
      items: items.map(({ url, title, site, uploader, thumbnail, duration, playlist, tags }, n) => ({ url, title, site, uploader, thumbnail, duration, playlist, tags, filename: names[n] })),
      kind, quality: q === "best" ? "" : q, folder: dest,
      vformat: S.settings.video_format, aformat: S.settings.audio_format,
      fps: S.settings.edit_fps, clip,
    });
    items.forEach((i) => (i._queued = true));
    if (fromPanel && clip) clearPart();   // like the name: a part is for one download
    if (S.page === "search") results.render();
    nameBox.key = null;     // a name is for one download: don't reuse it if Download is pressed again
    updateSearchButtons();
    const wav = /^wav/.test(S.settings.audio_format);
    const fpsNote = S.settings.edit_fps !== "source" && (kind === "video" || wav) ? ` at ${S.settings.edit_fps} fps` : "";
    const as = (kind === "video" ? S.videoFormats[S.settings.video_format] : (AUDIO_F.find((a) => a[0] === S.settings.audio_format) || [, "audio"])[1]) + fpsNote;
    const part = clip ? ` (${fmtSecs(clip.start)}–${fmtSecs(clip.end)}${clip.fine ? ", to fine-trim in the Edit tab" : ""})` : "";
    flash(`Queued ${r.ids.length} ${clip ? "part" : "download"}${r.ids.length === 1 ? "" : "s"}${part} as ${as} → ${shortPath(dest)}`, 6000);
    poll();
  } catch (e) {
    msgbox("Download", esc(e.message), { icon: "warn32" });
  }
}

$("#go").addEventListener("click", () => runSearch());
$("#q").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); runSearch(); }
});
$("#act-download").addEventListener("click", () => download(results.selected(), "video"));
$("#act-audio").addEventListener("click", () => download(results.selected(), "audio"));
$("#act-browse").addEventListener("click", () => results.selected().forEach((i) => openUrl(i.url)));
$("#act-stop").addEventListener("click", stopSearch);
$("#act-junk").addEventListener("click", () => junk(results.selected()));

function fillQuick() {
  $("#quick-video").innerHTML = VIDEO_Q.map(([v, l]) => `<option value="${v}">${l}</option>`).join("");
  $("#quick-audio").innerHTML = AUDIO_F.map(([v, l]) => `<option value="${v}">${l}</option>`).join("");
  $("#quick-vformat").innerHTML = vformatOptions(S.settings.video_format);
  $("#quick-fps").innerHTML = FPS.map(([v, l]) => `<option value="${v}">${l}</option>`).join("");
  $("#quick-fps").value = S.settings.edit_fps;
  $("#quick-fps").title = "Video is conformed to this rate (frames repeated or dropped, not retimed). WAV audio is stamped with it for Avid — MP3/M4A can't carry a frame rate.";
  $("#quick-video").value = S.settings.video_quality;
  $("#quick-audio").value = S.settings.audio_format;
  const box = $("#quick-folder");
  if (document.activeElement !== box && !box.classList.contains("bad")) {   // never overwrite what's being typed
    box.value = S.settings.output_dir;
    box.title = "New downloads go to " + S.settings.output_dir;
    showPathEnd(box);
  }
}
// a long path is told apart by its last folders, so show those when it isn't being edited
function showPathEnd(box) {
  setTimeout(() => { if (document.activeElement !== box) box.scrollLeft = box.scrollWidth; });
}
$("#quick-video").addEventListener("change", (e) => saveSettings({ video_quality: e.target.value }));
$("#quick-audio").addEventListener("change", (e) => saveSettings({ audio_format: e.target.value }));
$("#quick-vformat").addEventListener("change", (e) => saveSettings({ video_format: e.target.value }));
$("#quick-fps").addEventListener("change", (e) => saveSettings({ edit_fps: e.target.value }));

// Save to: whatever's in the box is checked, then becomes where downloads go. False if it isn't usable,
// with the reason in the box's tooltip.
async function commitSaveFolder() {
  const box = $("#quick-folder"), typed = box.value.trim();
  if (!typed || typed === S.settings.output_dir) {
    box.classList.remove("bad");
    box.value = S.settings.output_dir;
    return true;
  }
  const r = await api("/api/check-folder", { path: typed });
  box.classList.toggle("bad", !!r.error);
  if (r.error) {
    box.title = r.error;
    flash(r.error, 8000);
    return false;
  }
  box.value = r.path;
  box.title = "New downloads go to " + r.path;
  await saveSettings({ output_dir: r.path });
  flash(`Saving to ${shortPath(r.path)}${r.exists ? "" : " (NooNoo will create this folder)"}`, 6000);
  return true;
}
$("#quick-folder").addEventListener("change", () => commitSaveFolder().catch((e) => flash(e.message)));
$("#quick-folder").addEventListener("blur", (e) => showPathEnd(e.target));
window.addEventListener("resize", () => showPathEnd($("#quick-folder")));
$("#quick-folder").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); e.target.blur(); }
  if (e.key === "Escape") {
    e.target.value = S.settings.output_dir;
    e.target.classList.remove("bad");
    e.target.blur();
  }
});
$("#browse-folder").addEventListener("click", async () => {
  const box = $("#quick-folder");
  const path = await pickFolder(box.classList.contains("bad") ? S.settings.output_dir : box.value.trim() || S.settings.output_dir);
  if (!path) return;
  box.value = path;
  await commitSaveFolder().catch((e) => flash(e.message));
});

async function pasteAndSearch() {
  try {
    const t = NATIVE ? await native("clipboard") : await navigator.clipboard.readText();
    if (t && t.trim()) return runSearch(t.trim());
  } catch {}
  newSearch();
  document.execCommand("paste");
}

// ================================================================= PARTS OF VIDEOS
// Before downloading: a rough range, typed. After: the trim window, which plays a small copy of the
// downloaded part (plus a couple of seconds either side) so the first and last frames can be picked exactly.
function parseTime(v, fps = 30) {
  v = String(v ?? "").trim().replace(/;/g, ":");
  if (!v) return null;
  if (!/^\d+(\.\d+)?$|^\d+(:\d{1,2}(\.\d+)?){1,3}$/.test(v)) return NaN;
  const p = v.split(":");
  const ff = p.length === 4 ? +p.pop() : 0;        // HH:MM:SS:FF timecode
  return p.reduce((t, x) => t * 60 + parseFloat(x), 0) + ff / fps;
}
function fmtSecs(t, ms) {      // 0:30, 1:02:03 (ms: 0:30.250)
  const neg = t < 0;
  t = Math.abs(t);
  const whole = ms ? Math.floor(t + 1e-6) : Math.round(t);
  const h = Math.floor(whole / 3600), m = Math.floor((whole % 3600) / 60), x = whole % 60;
  const frac = ms ? "." + String(Math.round((t - whole) * 1000)).padStart(3, "0") : "";
  return (neg ? "-" : "") + (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(x).padStart(2, "0") + frac;
}
function fmtTC(frames, fps) {  // HH:MM:SS:FF, non-drop, at the nominal rate
  const nom = Math.round(fps), neg = frames < 0;
  frames = Math.abs(frames);
  const ff = frames % nom, whole = Math.floor(frames / nom);
  const two = (n) => String(n).padStart(2, "0");
  return (neg ? "-" : "") + [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60, ff].map(two).join(":");
}
const rate = (r) => { const [n, d] = String(r || "").split("/").map(Number); return n && (d || 1) ? n / (d || 1) : 0; };

// Search › Part: a rough range typed before downloading. Empty = the whole thing.
function panelPart(items) {
  const fv = $("#quick-from").value.trim(), tv = $("#quick-to").value.trim();
  if (!fv && !tv) return null;
  const bad = (m) => { msgbox("Part", esc(m), { icon: "warn32" }); return false; };
  const a = fv ? parseTime(fv) : 0, b0 = tv ? parseTime(tv) : null;
  if (isNaN(a) || (b0 !== null && isNaN(b0))) return bad("NooNoo couldn't read the Part times. Try 30.5, 0:30, 1:02:03 or 00:00:30:12.");
  const lens = items.map((i) => i.duration).filter(Boolean);
  const len = lens.length === items.length && lens.length ? Math.min(...lens) : null;
  let b = b0;
  if (b === null) {
    if (!len) return bad("Type where the part ends too: NooNoo doesn't know how long this is.");
    b = len;
  }
  if (b <= a) return bad("The part has to end after it starts.");
  if (len && a >= len) return bad(`${items.length > 1 ? "The shortest one" : "This one"} is only ${fmt.dur(len)} long.`);
  return { start: a, end: len ? Math.min(b, len) : b, fine: $("#quick-fine").checked };
}
function markPart() {
  const on = !!($("#quick-from").value.trim() || $("#quick-to").value.trim());
  $(".part-range").classList.toggle("on", on);
}
function clearPart() {
  $("#quick-from").value = $("#quick-to").value = "";
  markPart();
}
function focusPart() {
  showPage("search");
  $("#quick-from").focus();
  $("#quick-from").select();
  flash("Type where the part starts and ends (Part, bottom right), then press Download or Download Audio.", 8000);
}
$("#quick-fine").checked = store.get("partFine", true);
$("#quick-fine").addEventListener("change", (e) => store.set("partFine", e.target.checked));
["#quick-from", "#quick-to"].forEach((s) => {
  $(s).addEventListener("input", markPart);
  $(s).addEventListener("keydown", (e) => {
    if (e.key === "Escape") { clearPart(); e.target.blur(); }
    if (e.key === "Enter") { e.preventDefault(); const sel = results.selected(); if (sel.length) download(sel, "video"); }
  });
});

function partText(j) {   // what a part's job keeps: the frames picked, else the range typed
  if (j.trim_end != null && j.clip_fps) {
    const fps = rate(j.clip_fps), base = Math.round(j.clip_offset * fps);
    const a = Math.round(j.trim_start * fps), b = Math.round(j.trim_end * fps) - 1;
    return `${fmtTC(base + a, fps)} to ${fmtTC(base + b, fps)} (${b - a + 1} frames)`;
  }
  if (j.trim_end != null) return `${fmtSecs(j.clip_offset + j.trim_start, true)} to ${fmtSecs(j.clip_offset + j.trim_end, true)}`;
  return `${fmtSecs(j.clip_start, true)} to ${fmtSecs(j.clip_end, true)}${j.fine_trim ? ", to be fine-trimmed" : ""}`;
}

// ================================================================= EDIT
// Every finished download, and any file added by hand, can be trimmed and exported again here. The viewer
// plays a small copy in which frame n is at exactly n / fps, so the frames picked are the frames exported.
// Exports are always made from the original file.
const ED = { items: [], cur: null, view: null, listAt: 0, seq: 0, selT: null };
const HEIGHTS = [[0, "Same as source"], [2160, "2160p (4K)"], [1440, "1440p"], [1080, "1080p"], [720, "720p"], [540, "540p"],
                 [480, "480p"], [360, "360p"], [240, "240p"]];
const FIT_OK = new Set(["v:h264", "v:hevc", "a:mp3", "a:m4a", "a:opus"]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FROM_LABEL = { part: "Part, ready to trim", download: "Download", export: "Export", file: "Added file" };

const binCols = [
  { key: "kind", label: "", w: 24, cls: "c-icon", render: (it) => icon(it.kind === "audio" ? "fileAudio" : "fileVideo"), title: "File Icon" },
  { key: "name", label: "Name", w: null, fixed: true, render: (it) =>
      `${it.from === "part" ? `<span class="status-pill st-trim"><span class="status-dot"></span></span>` : ""}<span class="${it.missing ? "muted" : ""}">${esc(it.name)}</span>` },
  { key: "duration", label: "Length", w: 52, cls: "num", render: (it) => esc(fmt.dur(it.duration)) },
];
const binView = new ListView($("#bin-wrap"), "bin", binCols, {
  id: (it) => it.key,
  empty: "Finished downloads show up here. Add File... brings in anything else.",
  onSel: (sel) => {
    clearTimeout(ED.selT);
    ED.selT = setTimeout(() => sel.length === 1 && openClip(sel[0]), 180);   // arrowing past a clip doesn't open it
    updateEditButtons();
  },
  onDbl: (it) => it && openClip(it),
  onDelete: (sel) => removeClips(sel),
  tooltip: (it) => it && `<div class="tt"><div><div class="tt-t">${esc(it.name)}</div><div class="tt-m">${esc(FROM_LABEL[it.from] || "")}${it.duration ? " · " + esc(fmt.dur(it.duration)) : ""}</div>${it.path ? `<div class="tt-m">${esc(shortPath(it.path))}</div>` : ""}${it.missing ? `<div class="tt-m">Not there any more (moved or deleted?)</div>` : ""}</div></div>`,
  onContext: (e, sel) => Menu.show(e.clientX, e.clientY, [
    { label: "Open", run: () => openClip(sel[0]), disabled: sel.length !== 1 },
    { label: "Explore", run: () => reveal(sel[0].path), disabled: !(sel.length === 1 && sel[0].path && !sel[0].missing) },
    "-",
    { label: "Add File...", run: addClipFile },
    { label: "Remove From List", key: "⌫", run: () => removeClips(sel), disabled: sel.every((it) => it.from === "part") },
  ]),
});
const reveal = (p) => api("/api/open", { what: "reveal", path: p }).catch((x) => flash(x.message));

async function refreshBin(force) {
  if (!force && Date.now() - ED.listAt < 1200) return;
  ED.listAt = Date.now();
  let d;
  try { d = await api("/api/edit/list"); } catch { return; }
  ED.items = d.items;
  binView.setItems(ED.items);
  const now = ED.cur && ED.items.find((i) => i.key === ED.cur.key);
  if (ED.cur && !now) {   // exported (a part), or taken off the list
    const was = ED.cur;
    closeViewer();
    viewerMsg(was.from === "part" ? `<b>Exporting ${esc(was.name)}.</b><br>Monitor shows how it's going; the finished file appears in this list.`
      : "Pick a clip on the left.");
  } else if (now && ED.cur.stamp && now.stamp && now.stamp !== ED.cur.stamp && ED.view && !ED.view.src.part) {
    ED.cur = null;        // the file was saved over: open it again, as it is now
    openClip(now);
  }
  updateEditButtons();
}
async function addClipFile() {
  let path = NATIVE ? await native("chooseFile", { start: S.settings.output_dir })
    : (await api("/api/choose-file", { start: S.settings.output_dir }).catch((e) => (flash(e.message), {}))).path;
  if (!path) return;
  try {
    const r = await api("/api/edit/add", { path });
    await refreshBin(true);
    const it = ED.items.find((i) => i.key === r.key);
    if (it) { binView.select([it.key]); openClip(it); }
  } catch (e) {
    msgbox("Add File", esc(e.message), { icon: "warn32" });
  }
}
$("#bin-add").addEventListener("click", addClipFile);
async function removeClips(sel) {
  sel = sel.filter((it) => it.from !== "part");
  if (!sel.length) return;
  for (const it of sel) {
    if (ED.cur && ED.cur.key === it.key) { closeViewer(); viewerMsg("Pick a clip on the left."); }
    await api("/api/edit/remove", { sid: it.sid }).catch((e) => flash(e.message));
  }
  flash(`Took ${sel.length === 1 ? esc(sel[0].name) : sel.length + " clips"} off the list. The file${sel.length === 1 ? " stays" : "s stay"} where ${sel.length === 1 ? "it is" : "they are"}.`);
  refreshBin(true);
}

// Open in the Edit tab: from Monitor (a part waiting to be trimmed, or any finished download).
async function openInEdit(j) {
  showPage("edit");
  await refreshBin(true);
  const it = ED.items.find((i) => (j.status === "trim" ? i.job === j.id && i.from === "part" : i.path === j.filepath))
    || ED.items.find((i) => i.job === j.id);
  if (!it) return flash("That file isn't there any more (moved or deleted?)");
  binView.select([it.key]);
  openClip(it);
}

function viewerMsg(html, extra) {
  const v = $("#ed-viewer");
  v.innerHTML = `<div class="empty-state ed-empty"><div data-icon="edit24"></div><p>${html}</p>${extra || ""}</div>`;
  paintIcons(v);
}
function closeViewer() {
  if (ED.view) ED.view.destroy();
  ED.view = null;
  ED.cur = null;
  ED.seq++;
  $("#ed-title").textContent = "Edit";
  $("#ed-sub").textContent = "";
  updateEditButtons();
}
async function openClip(it) {
  if (!it || (ED.cur && ED.cur.key === it.key)) return;
  closeViewer();
  const seq = ED.seq;
  ED.cur = it;
  $("#ed-title").textContent = it.name;
  $("#ed-sub").textContent = "— " + (FROM_LABEL[it.from] || "");
  if (it.from === "part") {
    const j = S.jobs.find((x) => x.id === it.job);
    if (j) mountViewer(partSource(j));
    return;
  }
  if (it.missing) return viewerMsg(`<b>${esc(it.name)}</b> isn't there any more (moved or deleted?).`);
  let st;
  try { st = await api("/api/edit/open", { sid: it.sid }); } catch (e) { return seq === ED.seq && viewerMsg(esc(e.message)); }
  while (st.state !== "ready") {
    if (seq !== ED.seq) return;
    if (st.state === "error") {
      viewerMsg(`<b>NooNoo can't edit this file.</b><br>${esc(st.error)}`, `<button class="xp-btn" id="ed-again">Try Again</button>`);
      $("#ed-again").onclick = () => { ED.cur = null; openClip(it); };
      return;
    }
    const pct = Math.floor(st.progress || 0);
    const box = $("#ed-viewer .ed-prep");
    if (box) { $("i", box).style.width = pct + "%"; $(".pct", box).textContent = pct + "%"; }
    else viewerMsg(`<b>Getting ${esc(it.name)} ready to edit...</b><br>NooNoo measures every frame once and makes a small copy to play. Long or 4K videos take a little while.`,
      `<div class="xp-progress ed-prep"><i style="width:${pct}%"></i><span class="pct">${pct}%</span></div>`);
    await sleep(500);
    try { st = await api("/api/edit/state?sid=" + it.sid); } catch {}
  }
  if (seq !== ED.seq) return;
  it.duration = st.len;
  mountViewer(fileSource(it, st));
}

// What the viewer needs, for a part waiting to be trimmed or for a measured file
function partSource(j) {
  const isVideo = !!j.clip_fps, fps = isVideo ? rate(j.clip_fps) : 0, N = j.clip_frames || 0;
  const len = isVideo ? N / fps : (j.clip_len || 0), last = isVideo ? N - 1 : len;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const inP = isVideo ? clamp(Math.round((j.clip_start - j.clip_offset) * fps), 0, last) : clamp(j.clip_start - j.clip_offset, 0, len);
  const outP = isVideo ? clamp(Math.round((j.clip_end - j.clip_offset) * fps) - 1, inP, last) : clamp(j.clip_end - j.clip_offset, inP, len);
  return { part: j, title: j.title, isVideo, fps, N, len, base: j.clip_offset, inP, outP,
           url: (what) => `/api/clip?id=${j.id}&what=${what}&t=${encodeURIComponent(window.TOKEN)}`, wave: true,
           kind: j.kind, width: 0, height: 0 };
}
function fileSource(it, st) {
  const isVideo = st.kind === "video", fps = isVideo ? rate(st.fps) : 0, N = st.frames || 0;
  const len = isVideo ? N / fps : (st.len || 0);
  return { it, sid: st.sid, title: it.name, isVideo, fps, N, len, base: st.tc0 || 0, inP: 0, outP: isVideo ? N - 1 : len,
           url: (what) => `/api/edit/media?sid=${st.sid}&what=${what}&t=${encodeURIComponent(window.TOKEN)}`, wave: !!st.wave,
           kind: st.kind, width: st.width, height: st.height, hasAudio: st.has_audio, path: st.path };
}

function mountViewer(src) {
  const v = $("#ed-viewer");
  const { isVideo, fps, N, len } = src;
  const step = isVideo ? 1 : 0.01;                                  // a frame, or 10 ms of sound
  const last = isVideo ? Math.max(0, N - 1) : len;
  const total = isVideo ? Math.max(1, N) : Math.max(0.001, len);    // timeline length in positions
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
  const baseF = isVideo ? Math.round(src.base * fps) : 0;          // timecode of the clip's first frame
  const showPos = (p) => isVideo ? fmtTC(baseF + p, fps) : fmtSecs(src.base + p, true);
  let inP = src.inP, outP = src.outP, cur = inP, stopAt = null;
  let zoom = 1, v0 = 0;                // visible stretch of the timeline: v0 .. v0 + total / zoom
  let shuttle = 0, shuttleT = null;    // J/L: negative = backwards; shuttleT = reverse-play timer
  let kDown = false, seeking = false, holdView = false;

  v.innerHTML = `
    <div class="trim-form ed-form${isVideo ? "" : " audio"}">
      ${isVideo ? `<div class="ed-screen"><video class="tw-video" preload="auto" playsinline></video></div>` : `<audio class="tw-audio" preload="auto"></audio>`}
      <div class="tw-timeline">${src.wave ? `<img class="tw-wave" alt="">` : ""}<div class="tw-range"></div><div class="tw-head"></div></div>
      <div class="tw-ruler"><span class="r0"></span><span class="r1"></span><span class="r2"></span></div>
      <div class="tw-bar">
        <button class="xp-btn tw-b" data-a="toIn" title="Go to In (Q or Home)">|◀</button>
        <button class="xp-btn tw-b" data-a="back10" title="Back ${isVideo ? "10 frames" : "0.1 s"} (Shift+←)">◀◀</button>
        <button class="xp-btn tw-b" data-a="back" title="Back ${isVideo ? "1 frame" : "10 ms"} (←)">◀</button>
        <button class="xp-btn tw-b tw-play" data-a="play" title="Play / Pause (Space). J plays backwards, K stops, L plays forwards: press again to go faster">▶</button>
        <button class="xp-btn tw-b" data-a="fwd" title="Forward ${isVideo ? "1 frame" : "10 ms"} (→)">▶</button>
        <button class="xp-btn tw-b" data-a="fwd10" title="Forward ${isVideo ? "10 frames" : "0.1 s"} (Shift+→)">▶▶</button>
        <button class="xp-btn tw-b" data-a="toOut" title="Go to Out (W or End)">▶|</button>
        <span class="tw-speed"></span>
        <input class="tw-now" spellcheck="false" title="Type a ${isVideo ? "timecode" : "time"} and press Enter to go there">
        <button class="xp-btn tw-z" data-a="zoomOut" title="Zoom out (-)">−</button>
        <button class="xp-btn tw-z" data-a="zoomIn" title="Zoom in (=)">+</button>
        <button class="xp-btn" data-a="markIn" title="Mark In (I)">Mark In</button>
        <button class="xp-btn" data-a="markOut" title="Mark Out (O)">Mark Out</button>
      </div>
      <div class="tw-marks">
        <div class="tw-mark">${isVideo ? `<canvas class="tw-still" data-m="in" width="160" height="90"></canvas>` : ""}<div><b>In</b> <span class="tw-in"></span></div></div>
        <div class="tw-mark">${isVideo ? `<canvas class="tw-still" data-m="out" width="160" height="90"></canvas>` : ""}<div><b>Out</b> <span class="tw-out"></span></div></div>
        <div class="tw-mark tw-dur"><div><b>Length</b> <span class="tw-len"></span></div>
          <div class="ed-est"></div>
          <div class="pf-hint">${isVideo ? `The Out frame is included. ${esc(String(Math.round(fps * 1000) / 1000))} fps${src.width ? `, ${src.width}×${src.height}` : ""}.` : "Times are where the sound starts and stops."}
Space plays. J K L: back, stop, forward (again: faster). ←/→ step, Shift steps 10. I/O mark, G clears.</div></div>
      </div>
    </div>`;
  const form = $(".ed-form", v);
  const media = $(isVideo ? "video" : "audio", v);
  const tl = $(".tw-timeline", v), wave = $(".tw-wave", v), now = $(".tw-now", v);
  if (wave) { wave.onerror = () => wave.remove(); wave.src = src.url("wave"); }
  media.src = src.url(isVideo ? "video" : "audio");
  media.onerror = () => viewerMsg(src.part ? "NooNoo couldn't play the downloaded part. Press Retry on it in Monitor to download it again."
    : "NooNoo couldn't play its copy of this file. Remove it from the list and add it again.");

  const timeOf = (p) => isVideo ? (p + 0.1) / fps : p;   // a tenth of a frame in, so the right frame shows
  const posOf = (t) => isVideo ? clamp(Math.round(t * fps - 0.1), 0, last) : clamp(t, 0, len);
  const span = () => total / zoom;
  const pct = (p) => 100 * (p - v0) / span();
  function fitView() {   // keep the playhead in sight while zoomed
    if (zoom === 1) { v0 = 0; return; }
    if (holdView) return;
    const w = span();
    if (cur < v0 || cur > v0 + w * 0.95) v0 = clamp(cur - w * 0.1, 0, total - w);
  }
  function paint() {
    fitView();
    if (document.activeElement !== now) now.value = showPos(cur);
    $(".tw-in", v).textContent = showPos(inP);
    $(".tw-out", v).textContent = showPos(outP);
    const n = isVideo ? outP - inP + 1 : outP - inP;
    $(".tw-len", v).textContent = isVideo ? `${fmtTC(n, fps)} (${n} frames)` : fmtSecs(n, true);
    const r = $(".tw-range", v);
    r.style.left = pct(inP) + "%";
    r.style.width = Math.max(0.2, pct(outP + (isVideo ? 1 : 0)) - pct(inP)) + "%";
    $(".tw-head", v).style.left = pct(cur + (isVideo ? 0.5 : 0)) + "%";
    if (wave) { wave.style.width = 100 * zoom + "%"; wave.style.left = -100 * zoom * v0 / total + "%"; }
    const rp = (p) => isVideo ? fmtTC(baseF + Math.round(p), fps) : fmtSecs(src.base + p, true);
    $(".r0", v).textContent = rp(v0);
    $(".r1", v).textContent = zoom > 1 ? `${rp(v0 + span() / 2)} · zoom ${zoom}×` : rp(v0 + span() / 2);
    $(".r2", v).textContent = rp(Math.min(total, v0 + span()) - (isVideo ? 1 : 0));
    $(".tw-play", v).textContent = media.paused && !shuttleT ? "▶" : "❚❚";
    $(".tw-speed", v).textContent = shuttle ? (shuttle < 0 ? "◀ " : "▶ ") + Math.abs(shuttle) + "×" : "";
    updateEstimate();
  }
  const still = (which) => {
    if (!isVideo || !media.videoWidth) return;
    const c = $(`canvas[data-m="${which}"]`, v);
    c.getContext("2d").drawImage(media, 0, 0, c.width, c.height);
  };
  // Seek, then wait for that frame to be on screen (so a still can be taken of it).
  function seek(p) {
    cur = isVideo ? clamp(Math.round(p), 0, last) : clamp(p, 0, len);
    paint();
    return new Promise((res) => {
      let done = false;
      const fin = () => { if (!done) { done = true; seeking = false; res(); } };
      seeking = true;
      media.addEventListener("seeked", () => {
        if (isVideo && media.requestVideoFrameCallback) {
          media.requestVideoFrameCallback(() => requestAnimationFrame(fin));
          setTimeout(fin, 400);   // a paused video that was already showing this frame may not call back
        } else fin();
      }, { once: true });
      media.currentTime = timeOf(cur);
    });
  }
  // While playing, follow the frame actually on screen.
  let alive = true;
  if (isVideo && media.requestVideoFrameCallback) {
    const follow = (t, md) => {
      if (!alive) return;
      if (!media.paused) {
        cur = posOf(md.mediaTime);
        if (stopAt != null && cur >= stopAt) { stopPlay(); stopAt = null; seek(outP); }
        paint();
      }
      media.requestVideoFrameCallback(follow);
    };
    media.requestVideoFrameCallback(follow);
  } else {
    const tick = () => {
      if (!alive) return;
      if (!media.paused) {
        cur = posOf(media.currentTime);
        if (stopAt != null && cur >= stopAt) { stopPlay(); stopAt = null; seek(outP); }
        paint();
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
  media.addEventListener("pause", () => { if (shuttleT) return; if (isVideo) seek(cur); else paint(); });
  media.addEventListener("play", paint);
  media.addEventListener("ended", () => { shuttle = 0; paint(); });

  // J / K / L. Forwards plays faster; backwards (which a video element can't do) steps through frames
  // on a timer, as fast as the small copy can show them.
  function stopPlay() {
    shuttle = 0;
    if (shuttleT) { clearInterval(shuttleT); shuttleT = null; media.muted = false; }
    if (!media.paused) media.pause();
    else if (isVideo) seek(cur);
    media.playbackRate = 1;
    paint();
  }
  function forward(speed) {
    if (shuttleT) { clearInterval(shuttleT); shuttleT = null; media.muted = false; }
    shuttle = speed;
    stopAt = null;
    media.playbackRate = speed;
    if (cur >= last) seek(0).then(() => media.play()); else media.play();
    paint();
  }
  function backward(speed) {
    if (!media.paused) media.pause();
    if (shuttleT) clearInterval(shuttleT);
    shuttle = -speed;
    media.muted = true;
    let t0 = performance.now(), p0 = cur;
    shuttleT = setInterval(() => {
      if (seeking) return;
      const p = p0 - (performance.now() - t0) / 1000 * speed * (isVideo ? fps : 1);
      if (p <= 0) { seek(0); stopPlay(); return; }
      if ((isVideo ? Math.round(p) : p) !== cur) seek(p);
    }, 15);
    paint();
  }
  const faster = (s) => Math.min(8, s * 2);

  const act = {
    play: () => { if (!media.paused || shuttleT) stopPlay(); else forward(1); },
    J: () => backward(shuttle < 0 ? faster(-shuttle) : 1),
    K: () => stopPlay(),
    L: () => forward(shuttle > 0 ? faster(shuttle) : 1),
    back: () => { stopPlay(); seek(cur - step); },
    fwd: () => { stopPlay(); seek(cur + step); },
    back10: () => { stopPlay(); seek(cur - step * 10); },
    fwd10: () => { stopPlay(); seek(cur + step * 10); },
    toIn: () => { stopPlay(); seek(inP); },
    toOut: () => { stopPlay(); seek(outP); },
    toStart: () => { stopPlay(); seek(0); },
    toEnd: () => { stopPlay(); seek(last); },
    // marking In after Out (or Out before In) clears the other mark, as in Avid
    markIn: () => { inP = cur; still("in"); if (outP < inP) { outP = last; refreshStills(); } paint(); },
    markOut: () => { outP = cur; still("out"); if (inP > outP) { inP = 0; refreshStills(); } paint(); },
    clear: () => { inP = 0; outP = last; refreshStills(); paint(); },
    playRange: () => { stopPlay(); seek(inP).then(() => { forward(1); stopAt = outP; }); },
    zoomIn: () => setZoom(zoom * 2),
    zoomOut: () => setZoom(zoom / 2),
  };
  function setZoom(z, at) {
    const maxZ = Math.max(1, Math.pow(2, Math.ceil(Math.log2(total / (isVideo ? 60 : 1)))));   // down to ~60 frames / 1 s
    z = clamp(Math.round(z), 1, maxZ);
    const anchor = at ?? cur, f = (anchor - v0) / span();
    zoom = z;
    v0 = zoom === 1 ? 0 : clamp(anchor - f * span(), 0, total - span());
    paint();
  }
  async function refreshStills() {
    if (!isVideo) return;
    const keep = cur;
    await seek(outP); still("out");
    await seek(inP); still("in");
    if (keep !== inP) await seek(keep);
  }
  $$("[data-a]", v).forEach((b) => (b.onclick = () => { act[b.dataset.a](); form.focus(); }));
  now.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") { now.value = showPos(cur); now.blur(); }
    if (e.key !== "Enter") return;
    e.preventDefault();
    const t = parseTime(now.value, fps || 30);
    if (t == null || isNaN(t)) { flash("Type a time like 1:02 or a timecode like 00:01:02:12"); return; }
    stopPlay();
    seek(isVideo ? Math.round(t * fps) - baseF : t - src.base);
    now.blur();
  });
  now.addEventListener("blur", () => (now.value = showPos(cur)));
  form.tabIndex = 0;
  function onKey(e) {
    if (S.page !== "edit" || $("#dialogs").children.length) return;
    const el = e.target instanceof Element ? e.target : document.body;
    if (el.matches("input, select, textarea")) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const inList = !!el.closest("#bin-wrap");
    if (inList && ["ArrowUp", "ArrowDown", "Enter", "Delete", "Backspace", "Home", "End"].includes(e.key)) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key, sh = e.shiftKey;
    if (k === "k") kDown = true;
    let a = null;
    if (kDown && (k === "j" || k === "l")) a = k === "j" ? "back" : "fwd";   // hold K, tap J / L: one frame
    else a = { " ": "play", j: "J", k: "K", l: "L", ArrowLeft: sh ? "back10" : "back", ArrowRight: sh ? "fwd10" : "fwd",
               i: "markIn", e: "markIn", o: "markOut", r: "markOut", q: "toIn", w: "toOut", Home: "toIn", End: "toOut",
               g: "clear", "\\": "playRange", "-": "zoomOut", "=": "zoomIn", "+": "zoomIn" }[k] || null;
    if (k === "Enter") { e.preventDefault(); return exportNow(); }
    if (a) {
      e.preventDefault();
      e.stopPropagation();
      if (el.matches("button")) el.blur();   // so Space doesn't also press the button
      if (!(k === "k" && e.repeat)) act[a]();
    }
  }
  const onKeyUp = (e) => { if (e.key.toLowerCase() === "k") kDown = false; };
  document.addEventListener("keydown", onKey);
  document.addEventListener("keyup", onKeyUp);
  // scrub on the timeline; the wheel zooms (and scrolls sideways when zoomed)
  const posAt = (ev) => { const r = tl.getBoundingClientRect(); return v0 + clamp((ev.clientX - r.left) / r.width, 0, 1) * span(); };
  tl.addEventListener("mousedown", (e) => {
    stopPlay();
    const to = (ev) => seek(isVideo ? Math.floor(posAt(ev)) : posAt(ev));
    to(e);
    const up = () => { document.removeEventListener("mousemove", to); document.removeEventListener("mouseup", up); form.focus(); };
    document.addEventListener("mousemove", to);
    document.addEventListener("mouseup", up);
  });
  tl.addEventListener("wheel", (e) => {
    e.preventDefault();
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.shiftKey) {
      if (zoom > 1) { v0 = clamp(v0 + (e.deltaX || e.deltaY) / tl.clientWidth * span(), 0, total - span()); paintNoFit(); }
    } else if (Math.abs(e.deltaY) > 2) setZoom(e.deltaY < 0 ? zoom * 2 : zoom / 2, posAt(e));
  }, { passive: false });
  function paintNoFit() { holdView = true; paint(); holdView = false; }
  // once it can play: take stills of In and Out, then wait at In
  media.addEventListener("loadeddata", async () => { await refreshStills(); paint(); }, { once: true });
  paint();
  setTimeout(() => form.focus(), 80);

  ED.view = {
    src,
    marks: () => ({ inP, outP, whole: inP === 0 && outP === last }),
    range: () => isVideo ? { start: inP / fps, end: (outP + 1) / fps } : { start: inP, end: outP },
    seconds: () => isVideo ? (outP - inP + 1) / fps : outP - inP,
    label: () => {   // the timecode the export covers, as the engine names it
      const tc = (sec) => { const p = (x) => String(x).padStart(2, "0"); if (isVideo) { const f = Math.round(sec * fps), nom = Math.round(fps), w = Math.floor(f / nom); return [Math.floor(w / 3600), Math.floor(w / 60) % 60, w % 60, f % nom].map(p).join("."); } const ms = Math.round(sec * 1000), w = Math.floor(ms / 1000); return [Math.floor(w / 3600), Math.floor(w / 60) % 60, w % 60].map(p).join(".") + "." + String(ms % 1000).padStart(3, "0"); };
      return isVideo ? ` [${tc(src.base + inP / fps)}-${tc(src.base + outP / fps)}]` : ` [${tc(src.base + inP)}-${tc(src.base + outP)}]`;
    },
    playRange: () => act.playRange(),
    clear: () => act.clear(),
    destroy: () => {
      alive = false;
      if (shuttleT) clearInterval(shuttleT);
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("keyup", onKeyUp);
      media.pause(); media.removeAttribute("src"); media.load();
    },
  };
  fillExport();
  updateEditButtons();
}

// ---- the export panel (bottom right of Edit)
function exportChoice() {
  const [k, f] = ($("#ex-format").value || "v:h264").split(":");
  return { kind: k === "a" ? "audio" : "video", vformat: k === "v" ? f : "", aformat: k === "a" ? f : "", key: $("#ex-format").value };
}
function fillExport() {
  const vw = ED.view, src = vw && vw.src;
  const saved = store.get("exportAs", "v:" + (S.settings.video_format || "h264"));
  const fmtSel = $("#ex-format");
  const vids = FORMAT_GROUPS.map(([label, test]) => `<optgroup label="${esc(label)}">${Object.keys(S.videoFormats).filter(test)
    .map((k) => `<option value="v:${k}">${esc(S.videoFormats[k])}</option>`).join("")}</optgroup>`).join("");
  const auds = `<optgroup label="Sound only">${AUDIO_F.map(([v, l]) => `<option value="a:${v}">${esc(l)}</option>`).join("")}</optgroup>`;
  let want = fmtSel.value || saved;
  if (src && src.part) want = src.part.kind === "audio" ? "a:" + src.part.aformat : "v:" + src.part.vformat;   // as it was downloaded
  if (src && !src.isVideo && want.startsWith("v:")) want = "a:" + S.settings.audio_format;
  fmtSel.innerHTML = (src && !src.isVideo ? "" : vids) + auds;
  fmtSel.value = want;
  if (!fmtSel.value) fmtSel.selectedIndex = 0;
  if (!$("#ex-height").options.length) {
    $("#ex-height").innerHTML = HEIGHTS.map(([v, l]) => `<option value="${v}">${l}</option>`).join("");
    $("#ex-height").value = store.get("exportHeight", 0);
    $("#ex-fps").innerHTML = FPS.map(([v, l]) => `<option value="${v}">${l}</option>`).join("");
    $("#ex-fps").value = store.get("exportFps", "source");
    $("#ex-fit").checked = store.get("exportFit", false);
    $("#ex-mb").value = store.get("exportMB", "25");
  }
  // A file exports into its own folder under its own name, which saves over it; another folder or name
  // makes a new file. A part (not a file yet) goes to the last export folder used.
  const box = $("#ex-folder");
  const forKey = src ? (src.part ? "part:" + src.part.id : "file:" + src.sid) : "";
  if (forKey !== ED.exportFor) {
    ED.exportFor = forKey;
    box.classList.remove("bad");
    $("#ex-name").value = "";
    box.value = (src && !src.part && src.path ? dirOf(src.path) : "") || store.get("exportFolder", "") || S.settings.output_dir;
    showPathEnd(box);
  } else if (document.activeElement !== box && !box.classList.contains("bad") && !box.value.trim()) {
    box.value = store.get("exportFolder", "") || S.settings.output_dir;
    showPathEnd(box);
  }
  syncExport();
}
// Will this export save over the file it's made from? Only in its own folder, under its own name, as the
// same kind of file. (The engine decides; this is what the panel says.) "same" if it would, "other" if
// only the kind of file keeps the original (the new extension then), else "".
function replacesOriginal() {
  const vw = ED.view;
  if (!vw || vw.src.part || !vw.src.path) return "";
  const folder = $("#ex-folder").value.trim();
  const typed = $("#ex-name").value.trim().replace(/\.(mp4|m4v|mov|mkv|webm|avi|mxf|mp3|m4a|aac|opus|ogg|flac|wav|aiff?)$/i, "");
  if (!samePath(folder, dirOf(vw.src.path)) || (typed && typed !== vw.src.title)) return "";
  const ext = (S.exportExts || {})[exportChoice().key], own = (vw.src.path.match(/\.([^./]+)$/) || [, ""])[1].toLowerCase();
  return !ext || ext === own ? "same" : ext;
}
function updateReplaceHint() {
  const vw = ED.view, rep = replacesOriginal() === "same";
  $("#ex-name").classList.toggle("replaces", rep);
  $("#ex-name").title = rep ? "Exporting saves over the original. Type another name, or pick another folder, to keep it."
    : "What to call the export. NooNoo adds the file extension.";
  $("#ed-export").title = !vw ? "Export the frames between In and Out (Enter)" : vw.src.part ? "Cut the part at In and Out, in the format chosen (Enter)"
    : rep ? "Export the frames from In to Out over the original file (Enter)" : "Export the frames from In to Out as a new file (Enter)";
}
function syncExport() {
  const c = exportChoice(), vw = ED.view;
  const dnx = c.vformat.startsWith("dnxhd");
  $("#ex-height").disabled = c.kind !== "video" || dnx;
  $("#ex-height").title = dnx ? "DNxHD is always 1920×1080" : "Picture size: the short side, so vertical video stays vertical";
  $("#ex-fps").disabled = !(c.kind === "video" || /^wav/.test(c.aformat));
  const fitOk = FIT_OK.has(c.key);
  $("#ex-fit").disabled = !fitOk;
  $("#ex-mb").disabled = !fitOk || !$("#ex-fit").checked;
  $(".fit-size").title = fitOk ? "Aim for a file size, for email, Discord, WhatsApp... NooNoo picks the quality that fills it."
    : "Only H.264, H.265, MP3, M4A and Opus can be made to fit a size. The others have a fixed quality.";
  updateEstimate();
}
function fitMB() {
  if ($("#ex-fit").disabled || !$("#ex-fit").checked) return 0;
  const v = parseFloat(String($("#ex-mb").value).replace(",", "."));
  return v > 0 ? Math.round(v * 100) / 100 : 0;
}
// With a size to fit: how much picture that buys, and whether it'll look good
function updateEstimate() {
  const vw0 = ED.view;
  const rep = vw0 ? replacesOriginal() : "";
  $("#ex-name").placeholder = vw0 ? (vw0.src.part ? "Automatic: the video's title"
    : vw0.src.title + (rep === "same" ? " — replaces the original" : rep ? ` — a new .${rep} file; the original stays` : "")) : "";
  updateReplaceHint();
  const el = $("#ed-viewer .ed-est");
  if (!el || !ED.view) return;
  const vw = ED.view, c = exportChoice(), mb = fitMB(), sec = vw.seconds();
  if (!mb || !sec) { el.textContent = ""; el.className = "ed-est"; return; }
  const total = mb * 8000 * 0.96 / sec;
  if (c.kind === "audio") {
    const k = Math.floor(total);
    el.textContent = k < 32 ? `Too small: make it at least ${Math.ceil(32 * sec / 7680 * 10) / 10} MB` : `≈ ${Math.min(k, 320)} kb/s sound${k < 96 ? " — sounds thin" : ""}`;
    el.className = "ed-est" + (k < 32 ? " bad" : k < 96 ? " warn" : "");
    return;
  }
  const a = !vw.src.isVideo || vw.src.hasAudio === false ? 0 : total > 3000 ? 160 : total > 1000 ? 128 : total > 400 ? 96 : total > 150 ? 64 : 32;
  const kv = total - a;
  const h0 = +$("#ex-height").value, sw = vw.src.width || 1920, sh = vw.src.height || 1080;
  const short = Math.min(sw, sh) || 1080, k = (h0 || short) / short;
  const fpsOut = $("#ex-fps").value === "source" ? (vw.src.fps || 30) : rate({ "23.976": "24000/1001", "29.97": "30000/1001", "59.94": "60000/1001" }[$("#ex-fps").value] || $("#ex-fps").value);
  const bpp = (h) => kv * 1000 / ((sw * h / short) * (sh * h / short) * fpsOut);
  const q = bpp(h0 || short);
  if (kv < 50) { el.textContent = `Too small for ${fmt.dur(sec)}: make it at least ${Math.ceil((50 + a) * sec / 7680)} MB, or the part shorter`; el.className = "ed-est bad"; return; }
  let tip = "";
  if (q < 0.04) {
    const better = HEIGHTS.map((x) => x[0]).filter((h) => h && h < (h0 || short)).find((h) => bpp(h) >= 0.06);
    tip = better ? ` — will look blocky; try ${better}p` : " — will look blocky; try a smaller size or a shorter part";
  }
  el.textContent = `≈ ${Math.round(kv).toLocaleString()} kb/s picture${a ? ` + ${a} kb/s sound` : ""}${tip}`;
  el.className = "ed-est" + (q < 0.04 ? " warn" : "");
  void k;
}
$("#ex-format").addEventListener("change", (e) => { store.set("exportAs", e.target.value); syncExport(); });
$("#ex-height").addEventListener("change", (e) => { store.set("exportHeight", +e.target.value); syncExport(); });
$("#ex-fps").addEventListener("change", (e) => { store.set("exportFps", e.target.value); syncExport(); });
$("#ex-fit").addEventListener("change", (e) => { store.set("exportFit", e.target.checked); syncExport(); if (e.target.checked) $("#ex-mb").focus(); });
$("#ex-mb").addEventListener("input", (e) => { store.set("exportMB", e.target.value); syncExport(); });
$("#ex-mb").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); exportNow(); } });
$("#ex-name").addEventListener("input", updateEstimate);
$("#ex-name").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); exportNow(); } if (e.key === "Escape") { e.target.value = ""; e.target.blur(); } });
async function commitExportFolder() {
  const box = $("#ex-folder"), typed = box.value.trim();
  const r = await api("/api/check-folder", { path: typed || S.settings.output_dir });
  box.classList.toggle("bad", !!r.error);
  if (r.error) { box.title = r.error; flash(r.error, 8000); return null; }
  box.value = r.path;
  box.title = "Exports go to " + r.path;
  if (!ED.view || ED.view.src.part) store.set("exportFolder", r.path === S.settings.output_dir ? "" : r.path);
  updateEstimate();
  return r.path;
}
$("#ex-folder").addEventListener("change", () => commitExportFolder().catch((e) => flash(e.message)));
$("#ex-folder").addEventListener("input", updateEstimate);
$("#ex-folder").addEventListener("blur", (e) => showPathEnd(e.target));
$("#ex-folder").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); e.target.blur(); } });
$("#ex-browse").addEventListener("click", async () => {
  const box = $("#ex-folder");
  const path = await pickFolder(box.value.trim() || S.settings.output_dir);
  if (!path) return;
  box.value = path;
  await commitExportFolder().catch((e) => flash(e.message));
});

async function exportNow() {
  const vw = ED.view;
  if (!vw) return;
  const c = exportChoice(), m = vw.marks();
  if (c.kind === "video" && !vw.src.isVideo) return msgbox("Export", "This is sound only. Pick one of the Sound only formats.", { icon: "warn32" });
  if ($("#ex-fit").checked && !$("#ex-fit").disabled && !fitMB()) return msgbox("Export", "Type the file size to fit into, in MB (such as 25 or 9.5).", { icon: "warn32" });
  const folder = await commitExportFolder().catch((e) => (flash(e.message), null));
  if (!folder) return;
  const r = vw.range();
  const spec = { kind: c.kind, vformat: c.vformat, aformat: c.aformat, height: +$("#ex-height").value || 0,
                 fps: $("#ex-fps").value, target_mb: fitMB(), filename: $("#ex-name").value.trim() };
  const body = vw.src.part ? { job: vw.src.part.id, start: r.start, end: r.end, spec, folder }
    : { sid: vw.src.sid, start: m.whole ? null : r.start, end: m.whole ? null : r.end, spec, folder };
  let res;
  try {
    res = await api("/api/edit/export", body);
  } catch (e) {
    return msgbox("Export", esc(e.message), { icon: "warn32" });
  }
  const as = c.kind === "video" ? S.videoFormats[c.vformat] : (AUDIO_F.find((a) => a[0] === c.aformat) || [, "audio"])[1];
  const where = res && res.replaces ? `, over the original ${vw.src.title}` : ` → ${shortPath(folder)}`;
  flash(`Exporting ${m.whole && !vw.src.part ? "all of " + vw.src.title : vw.label().trim()} as ${as}${spec.target_mb ? `, to fit ${spec.target_mb} MB` : ""}${where}. Monitor shows how it's going.`, 8000);
  $("#ex-name").value = "";
  updateEstimate();
  poll();
  if (vw.src.part) refreshBin(true);
}
$("#ed-export").addEventListener("click", exportNow);
$("#ed-playrange").addEventListener("click", () => ED.view && ED.view.playRange());
$("#ed-whole").addEventListener("click", () => ED.view && ED.view.clear());
$("#ed-reveal").addEventListener("click", () => { const it = ED.cur; it && it.path && reveal(it.path); });
function updateEditButtons() {
  const on = !!ED.view;
  $("#ed-export").disabled = !on;
  $("#ed-playrange").disabled = !on;
  $("#ed-whole").disabled = !on;
  $("#ed-reveal").disabled = !(ED.cur && ED.cur.path && !ED.cur.missing);
  updateReplaceHint();
}

// ================================================================= MONITOR
const STATUS_LABEL = {
  queued: "Queued", starting: "Connecting", downloading: "Downloading", processing: "Processing", converting: "Converting",
  paused: "Paused", done: "Complete", error: "Failed", cancelled: "Cancelled", skipped: "Skipped",
  trim: "Ready to trim",
};
const ACTIVE = new Set(["starting", "downloading", "processing", "converting"]);
function formatLabel(j) {
  if (j.kind === "audio") return (AUDIO_F.find((a) => a[0] === j.aformat) || [, j.aformat || "audio"])[1];
  return (S.videoFormats[j.vformat] || j.vformat || "").replace(/ \(\.(mov|mxf)\)$/, " .$1");
}

const jobCols = [
  { key: "kind", label: "", w: 24, cls: "c-icon", render: (j) => icon(j.kind === "audio" ? "fileAudio" : "fileVideo"), title: "File Icon" },
  thumbCol((j) => j.thumbnail, { hidden: true }),
  { key: "title", label: "Name", w: null, fixed: true },
  { key: "total", label: "Size", w: 104, cls: "num", render: (j) =>
      j.status === "done" ? fmt.size(j.total) : j.total ? `${fmt.size(j.downloaded)} / ${fmt.size(j.total)}` : fmt.size(j.downloaded || null) },
  { key: "status", label: "Status", w: 160, render: (j) =>
      `<span class="status-pill st-${j.status}"><span class="status-dot"></span>${esc(j.stage && ACTIVE.has(j.status) ? j.stage : STATUS_LABEL[j.status] || j.status)}</span>`,
    sortVal: (j) => j.status },
  { key: "progress", label: "Progress", w: 112, render: (j) => {
      const indet = j.status === "starting" || j.status === "processing";
      const cls = j.status === "error" ? "err" : j.status === "paused" ? "paused" : indet ? "indet" : "";
      const pct = j.status === "done" ? 100 : j.progress || 0;
      return `<div class="xp-progress ${cls}"><i style="width:${pct}%"></i><span class="pct">${indet ? "" : Math.floor(pct) + "%"}</span></div>`;
    } },
  { key: "speed", label: "Speed", w: 80, cls: "num", render: (j) => fmt.speed(j.speed) },
  { key: "eta", label: "Time", w: 56, cls: "num", render: (j) => (j.eta != null && ACTIVE.has(j.status) ? fmt.dur(j.eta) : "") },
  { key: "quality", label: "Quality", w: 66, render: (j) => esc(j.kind === "audio" ? "audio" : j.quality || "best"), sortVal: (j) => parseInt(j.quality) || 0 },
  { key: "vformat", label: "Format", w: 118, render: (j) => esc(formatLabel(j)) },
  { key: "fps", label: "FPS", w: 52, hidden: true, render: (j) => esc(j.fps && j.fps !== "source" && (j.kind === "video" || /^wav/.test(j.aformat)) ? j.fps : "") },
  { key: "folder", label: "Saved In", w: 110, render: (j) => `<span title="${esc(j.folder)}">${esc(lastFolders(shortPath(j.folder), 2))}</span>` },
  { key: "site", label: "Source", w: 84 },
];

const jobsView = new ListView($("#jobs-wrap"), "jobs", jobCols, {
  id: (j) => j.id,
  sel: S.jobSel,
  empty: "No downloads yet. Find something on the Search tab and hit Download.",
  colMenuExtra: () => thumbSizeMenu(),
  onSel: () => { updateJobButtons(); renderDetails(true); },
  onDbl: (j) => j && (j.status === "done" ? openFile(j.filepath) : j.status === "trim" ? openInEdit(j)
    : jobAction([j], j.status === "paused" || j.status === "error" ? "resume" : "pause")),
  onEnter: (sel) => sel[0] && sel[0].status === "done" && openFile(sel[0].filepath),
  onDelete: (sel) => removeJobs(sel),
  tooltip: mediaTip,
  onContext: (e, sel) => {
    const one = sel[0];
    Menu.show(e.clientX, e.clientY, [
      ...(sel.length === 1 && one.status === "trim" ? [{ label: "Trim in Edit Tab", run: () => openInEdit(one) }, "-"] : []),
      ...(sel.length === 1 && one.status === "done" && one.filepath ? [{ label: "Open in Edit Tab", run: () => openInEdit(one) }] : []),
      { label: "Launch", run: () => openFile(one.filepath), disabled: !(sel.length === 1 && one.status === "done") },
      { label: "Explore", run: () => api("/api/open", { what: "reveal", path: one.filepath }).catch((x) => flash(x.message)), disabled: !(sel.length === 1 && one.status === "done" && one.filepath) },
      { label: "Open Destination Folder", run: () => api("/api/open", { what: "folder", path: one.folder }).catch((x) => flash(x.message)), disabled: sel.length !== 1 || !one.folder },
      "-",
      { label: "Resume", run: () => jobAction(sel, "resume"), disabled: !sel.some((j) => ["paused", "error", "cancelled"].includes(j.status)) },
      { label: "Pause", run: () => jobAction(sel, "pause"), disabled: !sel.some((j) => ACTIVE.has(j.status) || j.status === "queued") },
      { label: "Kill", run: () => jobAction(sel, "cancel"), disabled: !sel.some((j) => ACTIVE.has(j.status) || ["queued", "paused", "trim"].includes(j.status)) },
      { label: "Retry (force re-download)", run: () => jobAction(sel, "retry"), disabled: sel.some((j) => ACTIVE.has(j.status)) },
      "-",
      { label: "Move Up", run: () => jobAction(sel, "up"), disabled: sel.length !== 1 },
      { label: "Move Down", run: () => jobAction(sel, "down"), disabled: sel.length !== 1 },
      "-",
      { label: "Open Page in Browser", run: () => openUrl(one.url), disabled: sel.length !== 1 || !one.url },
      { label: "Copy Link", run: () => copyText(sel.map((j) => j.url).join("\n")) },
      { label: "Remove From List", key: "⌫", run: () => removeJobs(sel) },
    ]);
  },
});

function jobAction(sel, action) {
  return api("/api/job/action", { ids: sel.map((j) => j.id), action }).then(poll);
}
async function removeJobs(sel) {
  if (!sel.length) return;
  const live = sel.filter((j) => ACTIVE.has(j.status) || j.status === "queued");
  if (live.length && !(await confirmBox("Remove downloads", `${live.length} of these ${live.length === 1 ? "is" : "are"} still running and will be stopped. Continue?`, "Remove"))) return;
  jobAction(sel, "remove");
}
function openFile(p) { return api("/api/open", { what: "file", path: p }).catch((e) => flash(e.message)); }

function renderJobs() {
  if (S.page !== "monitor") return;
  jobsView.setItems(S.jobs);
  updateJobButtons();
  renderDetails(false);
  const done = S.jobs.filter((j) => j.status === "done").length;
  const fail = S.jobs.filter((j) => j.status === "error").length;
  $("#dl-summary").textContent = S.jobs.length ? `— ${S.jobs.length} total, ${done} complete${fail ? `, ${fail} failed` : ""}` : "";
}

function updateJobButtons() {
  const sel = jobsView.view ? jobsView.selected() : [];
  const any = (f) => sel.some(f);
  $("#job-resume").disabled = !any((j) => ["paused", "error", "cancelled"].includes(j.status));
  $("#job-pause").disabled = !any((j) => ACTIVE.has(j.status) || j.status === "queued");
  $("#job-cancel").disabled = !any((j) => ACTIVE.has(j.status) || ["queued", "paused"].includes(j.status));
  $("#job-retry").disabled = !sel.length || any((j) => ACTIVE.has(j.status));
  $("#job-play").disabled = !(sel.length === 1 && sel[0].status === "done");
  $("#job-reveal").disabled = !(sel.length === 1 && sel[0].status === "done" && sel[0].filepath);
  $("#job-clear").disabled = !S.jobs.some((j) => ["done", "error", "cancelled", "skipped"].includes(j.status));
}
$("#job-resume").addEventListener("click", () => jobAction(jobsView.selected(), "resume"));
$("#job-pause").addEventListener("click", () => jobAction(jobsView.selected(), "pause"));
$("#job-cancel").addEventListener("click", () => jobAction(jobsView.selected(), "cancel"));
$("#job-retry").addEventListener("click", () => jobAction(jobsView.selected(), "retry"));
$("#job-play").addEventListener("click", () => openFile(jobsView.selected()[0].filepath));
$("#job-reveal").addEventListener("click", () => api("/api/open", { what: "reveal", path: jobsView.selected()[0].filepath }).catch((e) => flash(e.message)));
$("#job-clear").addEventListener("click", () => api("/api/jobs/bulk", { action: "clear" }).then(poll));

let detailId = null, detailLog = null, showLog = store.get("showLog", false);
async function renderDetails(selChanged) {
  const sel = jobsView.view ? jobsView.selected() : [];
  const box = $("#job-details");
  if (sel.length !== 1) {
    detailId = null;
    box.innerHTML = `<div class="muted pad">${sel.length ? sel.length + " downloads selected." : "Select a download to see details."}</div>`;
    return;
  }
  const j = sel[0];
  if (selChanged || detailId !== j.id) { detailId = j.id; detailLog = null; }
  if (showLog) {
    api("/api/job?id=" + j.id).then((d) => {
      if (detailId !== j.id || !d.log) return;
      detailLog = d.log;
      const pre = $("pre.d-log", box);
      if (pre) {
        const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 4;
        pre.textContent = d.log.join("\n");
        if (atBottom) pre.scrollTop = pre.scrollHeight;
      }
    }).catch(() => {});
  }
  const keepScroll = $("pre.d-log", box)?.scrollTop;
  box.innerHTML = `
    <div class="d-thumb">${j.thumbnail ? `<img src="${esc(j.thumbnail)}" referrerpolicy="no-referrer">` : icon("logoBig")}</div>
    <div class="d-body">
      <div class="d-title">${esc(j.title)}</div>
      <div class="d-row"><b>Status</b><span>${esc(STATUS_LABEL[j.status])}${j.stage && ACTIVE.has(j.status) ? " — " + esc(j.stage) : ""}</span></div>
      ${j.clip_start != null ? `<div class="d-row"><b>Part</b><span>${esc(partText(j))}</span></div>` : ""}
      ${j.uploader ? `<div class="d-row"><b>Uploader</b><span>${esc(j.uploader)}</span></div>` : ""}
      <div class="d-row"><b>Format</b><span>${esc((j.quality ? j.quality + " · " : "") + formatLabel(j) + (j.fps && j.fps !== "source" && (j.kind === "video" || /^wav/.test(j.aformat)) ? " · " + j.fps + " fps" : ""))}</span></div>
      ${j.status !== "done" && j.folder ? `<div class="d-row"><b>Saving to</b><span><a class="lnk" data-folder="${esc(j.folder)}">${esc(shortPath(j.folder))}</a></span></div>` : ""}
      <div class="d-row"><b>Login</b><span>${j.used_login ? `Used your ${esc(j.used_login)} login — the site required it` : "Not used (downloaded logged out)"}</span></div>
      <div class="d-row"><b>Link</b><span><a class="lnk" data-open="${esc(j.url)}">${esc(j.url)}</a></span></div>
      ${j.filepath && j.status === "done" ? `<div class="d-row"><b>Saved to</b><span><a class="lnk" data-reveal="${esc(j.filepath)}">${esc(j.filepath)}</a></span></div>` : ""}
      ${j.error ? `<div class="d-err">${esc(j.error)}</div>` : ""}
      <div><a class="lnk" id="toggle-log">${showLog ? "Hide" : "Show"} engine log</a></div>
      ${showLog ? `<pre class="d-log">${esc((detailLog || ["Loading..."]).join("\n"))}</pre>` : ""}
    </div>`;
  if (keepScroll != null && $("pre.d-log", box)) $("pre.d-log", box).scrollTop = keepScroll;
}
$("#job-details").addEventListener("click", (e) => {
  const a = e.target.closest("a");
  if (!a) return;
  if (a.id === "toggle-log") { showLog = !showLog; store.set("showLog", showLog); renderDetails(true); }
  else if (a.dataset.open) openUrl(a.dataset.open);
  else if (a.dataset.reveal) api("/api/open", { what: "reveal", path: a.dataset.reveal }).catch((x) => flash(x.message));
  else if (a.dataset.folder) api("/api/open", { what: "folder", path: a.dataset.folder }).catch((x) => flash(x.message));
});
(() => {  // drag splitter between job list and details
  const sp = $("#job-splitter"), det = $("#job-details");
  det.style.flexBasis = store.get("detailsH", 150) + "px";
  sp.addEventListener("mousedown", (e) => {
    e.preventDefault();
    const y0 = e.clientY, h0 = det.getBoundingClientRect().height;
    const mv = (ev) => { det.style.flexBasis = Math.max(60, Math.min(innerHeight - 260, h0 - (ev.clientY - y0))) + "px"; };
    const up = () => { document.removeEventListener("mousemove", mv); document.removeEventListener("mouseup", up); store.set("detailsH", parseInt(det.style.flexBasis)); };
    document.addEventListener("mousemove", mv);
    document.addEventListener("mouseup", up);
  });
})();

// ================================================================= STATUS / POLLING
let pollTimer = null, polling = false;
async function poll() {
  if (polling) return;
  polling = true;
  try {
    const st = await api("/api/state");
    if (st.version !== S.jobVersion) {
      S.jobVersion = st.version;
      S.jobs = st.jobs;
      renderJobs();
      trimReady();
      if (S.page === "edit") refreshBin(true);
    } else if (S.page === "edit") refreshBin();
    S.stats = st;
    updateChanged(st.update);
    renderStatus();
  } catch (e) {
    S.stats = null;
    renderStatus("Lost connection to NooNoo engine — is it still running?");
  } finally {
    polling = false;
  }
}
// A part that has just finished downloading: offer its trim window. (Ones already waiting when NooNoo
// opened are listed in the status bar instead of all popping up at once.)
let trimSeen = null;
function trimReady() {
  const now = S.jobs.filter((j) => j.status === "trim");
  if (trimSeen === null) { trimSeen = new Set(now.map((j) => j.id)); return; }
  const fresh = now.filter((j) => !trimSeen.has(j.id));
  trimSeen = new Set(now.map((j) => j.id));
  if (fresh.length) balloon(fresh.length === 1 ? "Ready to trim" : `${fresh.length} parts ready to trim`,
    `${fresh[0].title}${fresh.length > 1 ? " and more" : ""}: click here to pick the exact first and last frames in the Edit tab.`,
    () => openInEdit(fresh[0]));
}
function schedulePoll() {
  clearTimeout(pollTimer);
  const busy = S.stats && (S.stats.active || S.stats.queued);
  pollTimer = setTimeout(() => poll().finally(schedulePoll), busy ? 500 : 1500);
}

// ================================================================= UPDATES
// The engine checks GitHub on launch and every few hours; when it finds a newer NooNoo an XP-style
// balloon pops up over the status bar. One click on Update Now downloads, verifies, restarts.
let updateBalloonShown = false, updateDialog = null;
function updateChanged(u) {
  if (!u) return;
  if (u.status === "available" && u.latest !== u.skipped && !updateBalloonShown && !updateDialog) {
    updateBalloonShown = true;
    balloon(`NooNoo ${u.latest} is available`, "Click here to see what's new and update.", () => showUpdate(u));
  }
  if (updateDialog) updateDialog.refresh(u);
}
function balloon(title, text, onClick) {
  $("#balloon")?.remove();
  const b = document.createElement("div");
  b.id = "balloon";
  b.className = "xp-balloon";
  b.innerHTML = `<div class="bl-head">${icon("info32")}<b>${esc(title)}</b><button class="bl-x" title="Close">×</button></div><div class="bl-text">${esc(text)}</div>`;
  b.querySelector(".bl-x").onclick = (e) => { e.stopPropagation(); b.remove(); };
  b.onclick = () => { b.remove(); onClick(); };
  document.body.appendChild(b);
  setTimeout(() => b.remove(), 30000);
}
async function checkUpdates(manual) {
  const box = manual ? dialog({ title: "NooNoo Update", cls: "msgbox", body: `<div data-icon="info32"></div><div class="msg">Checking for updates...</div>` }) : null;
  let u;
  try { u = await api("/api/update/check", {}); } catch (e) { u = { status: "error", error: e.message }; }
  if (box) box.close();
  if (u.status === "available") return showUpdate(u);
  if (!manual) return;
  if (u.status === "uptodate") msgbox("NooNoo Update", `You're up to date — NooNoo ${esc(u.current)} is the newest version.`, { icon: "info32" });
  else msgbox("NooNoo Update", esc(u.error || "Couldn't check for updates."), { icon: "warn32" });
}
function showUpdate(u) {
  if (updateDialog) return;
  const active = (S.stats?.active || 0) + (S.stats?.queued || 0);
  const body = document.createElement("div");
  body.className = "update-box";
  body.innerHTML = `<div class="up-head">${icon("logoBig")}<div><b class="up-title">NooNoo ${esc(u.latest)} is available</b>
      <div class="muted">You have ${esc(u.current || "an older version")}.${u.size ? " Download size " + fmt.size(u.size) + "." : ""}</div></div></div>
    <div class="up-label">What's new:</div><pre class="up-notes">${esc(u.notes || "No release notes.")}</pre>
    <div class="up-status muted">${u.can_install ? (active ? `${active} download${active === 1 ? "" : "s"} will pause while NooNoo restarts, then carry on.` : "NooNoo will restart to finish updating.")
                                     : WIN ? "Download the new version from the release page, quit NooNoo and unzip it over this copy. Your downloads and settings stay."
                                     : "Updating needs the NooNoo app; in a browser, download it from the release page."}</div>
    <div class="xp-progress hidden"><i style="width:0%"></i><span class="pct"></span></div>`;
  const d = dialog({
    title: "NooNoo Update", body, width: 520, onClose: () => { updateDialog = null; },
    buttons: u.can_install ? [
      { label: "Skip This Version", left: true, run: () => api("/api/update/skip", { version: u.latest }) },
      { label: "Update Now", default: true, keepOpen: true, run: () => startUpdate() },
      { label: "Remind Me Later" },
    ] : [{ label: "Open Download Page", default: true, run: () => openUrl(u.page) }, { label: "Later" }],
  });
  const status = $(".up-status", d.el), bar = $(".xp-progress", d.el);
  let installing = false;
  async function startUpdate() {
    $$(".xw-foot .xp-btn", d.el).forEach((b) => (b.disabled = true));
    bar.classList.remove("hidden");
    status.textContent = "Downloading...";
    await api("/api/update/download", {}).catch(() => {});
  }
  updateDialog = {
    refresh(s) {
      if (s.status === "downloading") {
        $("i", bar).style.width = s.progress + "%";
        $(".pct", bar).textContent = Math.floor(s.progress) + "%";
      } else if (s.status === "ready" && !installing) {
        installing = true;
        $("i", bar).style.width = "100%";
        status.textContent = "Verified. Restarting NooNoo...";
        api("/api/update/install", {}).then((r) => {
          if (!r.ok) { status.textContent = r.error; $$(".xw-foot .xp-btn", d.el).forEach((b) => (b.disabled = false)); }
        }).catch(() => {});   // the app quits mid-request when all is well
      } else if (s.status === "available" && s.error && !bar.classList.contains("hidden")) {
        status.textContent = s.error;
        bar.classList.add("hidden");
        $$(".xw-foot .xp-btn", d.el).forEach((b) => (b.disabled = false));
      }
    },
  };
}

function renderStatus(err) {
  const st = S.stats || { active: 0, queued: 0, speed: 0 };
  $("#sb-count").textContent = st.active;
  const badge = st.active + st.queued;
  $("#monitor-badge").textContent = badge ? badge : "";
  $("#edit-badge").textContent = st.trim ? st.trim : "";
  $("#edit-badge").title = st.trim ? `${st.trim} part${st.trim === 1 ? "" : "s"} ready to trim` : "";
  const sig = $(".sb-signal");
  sig.classList.toggle("on", !err && !!S.toolsOk);
  sig.classList.toggle("busy", !!st.active);
  let text;
  if (err) text = err;
  else if (S.flash && S.flash.until > Date.now()) text = S.flash.msg;
  else if (st.active) text = `Downloading ${st.active} file${st.active === 1 ? "" : "s"} at ${fmt.speed(st.speed) || "..."}${st.queued ? ` — ${st.queued} queued` : ""}`;
  else if (st.queued) text = `${st.queued} download${st.queued === 1 ? "" : "s"} queued`;
  else if (st.trim) text = `${st.trim} part${st.trim === 1 ? " is" : "s are"} ready to trim in the Edit tab`;
  else if (!S.toolsOk) text = "Setting up download engine...";
  else text = "Ready. Paste a link or search for anything.";
  $("#sb-text").textContent = text;
  document.title = st.active ? `NooNoo — ${st.active} downloading` : "NooNoo";
}
$("#sb-text").addEventListener("click", () => showPage(S.stats && !S.stats.active && !S.stats.queued && S.stats.trim ? "edit" : "monitor"));

// ================================================================= SETTINGS
async function loadSettings() {
  const d = await api("/api/settings");
  S.settings = d.settings;
  S.defaults = d.defaults;
  S.videoFormats = d.video_formats;
  S.exportExts = d.export_exts || {};
  S.editFormats = d.edit_formats;
  S.cookieSites = d.cookie_sites;
  S.home = d.home;
  applySettings();
}
async function saveSettings(patch) {
  const d = await api("/api/settings", { settings: { ...S.settings, ...patch } });
  S.settings = d.settings;
  applySettings();
}
function applySettings() {
  document.body.dataset.theme = S.settings.theme;
  fillQuick();
}

// Chrome, Edge and Brave lock their logins on Windows so that only they can read them (see engine.LOCKED_ON_WINDOWS)
const lockedOnWin = (name) => (WIN ? name + " — locked on Windows, can't be borrowed" : name);
const OPTION_PAGES = [
  { id: "saving", label: "Saving", icon: "folder16", fields: [
    { key: "organize", label: "Sort into subfolders by", type: "select", options: [["none", "Nothing"], ["site", "Site (YouTube, TikTok...)"], ["uploader", "Uploader / channel"], ["playlist", "Playlist"], ["date", "Download date (2026-10-26)"]] },
    { key: "filename_template", label: "File name pattern", type: "text", list: [
        ["%(title).180B [%(id)s].%(ext)s", "Title [id]"], ["%(title).200B.%(ext)s", "Title"],
        ["%(uploader)s - %(title).180B.%(ext)s", "Uploader - Title"],
        ["%(upload_date>%Y-%m-%d)s %(title).180B.%(ext)s", "Date Title"],
        ["%(playlist_index|)s%(playlist_index& - |)s%(title).180B.%(ext)s", "## - Title"]],
      help: "Uses yt-dlp output templates." },
    { key: "filename_id", label: "Add the site's video ID to file names — “Title [dQw4w9WgXcQ].mp4”", type: "check" },
    { key: "restrict_filenames", label: "Plain ASCII file names (no spaces, emoji or accents — safest for Avid)", type: "check" },
    { key: "skip_existing", label: "Skip media already downloaded to the same folder in the same format", type: "check" },
  ] },
  { id: "video", label: "Video", icon: "fileVideo", fields: [
    { key: "video_quality", label: "Highest resolution", type: "select", options: VIDEO_Q,
      help: "NooNoo always takes the biggest picture available up to this size, then converts it to the format below if needed." },
    { key: "video_format", label: "Save video as", type: "vformat" },
    { type: "html", html: `<div class="help"><b>MP4 · H.264</b> plays everywhere; 4K VP9/AV1 sources are converted ${WIN ? "on your PC" : "on your Mac's media engine"}.<br>
        <b>DNxHD LB / SQ / HQ</b> is Avid's HD codec: always 1920×1080 at a broadcast frame rate, using Avid's own bitrates
        (e.g. DNxHD 36 / 115 / 175 at 23.976). Smaller or larger pictures are scaled to fit, with black bars for vertical or square video.<br>
        <b>DNxHR LB / SQ / HQ</b> keeps the original size — use it for 4K or vertical projects.<br>
        Both are .mov, 4:2:2, constant frame rate, 24-bit 48 kHz PCM audio, ready to link or import into Media Composer.</div>` },
    { key: "edit_fps", label: "Frame rate", type: "select", options: FPS,
      help: "Conforms video to your project rate (frames are repeated or dropped, not retimed). WAV audio is saved as Broadcast WAV stamped with this rate, which Avid reads on import; MP3 and M4A have nowhere to store one. Also on the Search tab, next to Quality." },
    { key: "keep_original", label: "Also keep the original download after converting", type: "check" },
    { key: "embed_chapters", label: "Embed chapter markers (not for editing formats)", type: "check" },
    { key: "subtitles", label: "Download and embed subtitles (not for editing formats)", type: "check" },
    { key: "sub_langs", label: "Subtitle languages", type: "text", help: "Comma separated, regex allowed: <code>en.*,es</code> · <code>all</code>" },
  ] },
  { id: "audio", label: "Audio", icon: "fileAudio", fields: [
    { key: "audio_format", label: "Format", type: "select", options: AUDIO_F, help: "“Original” keeps the site's own stream without re-encoding (fastest, best quality)." },
    { key: "audio_quality", label: "Quality", type: "select", options: [["0", "Best (VBR ~245 kbps)"], ["320K", "320 kbps"], ["256K", "256 kbps"], ["192K", "192 kbps"], ["128K", "128 kbps"], ["5", "Small (VBR ~130 kbps)"]] },
    { key: "embed_thumbnail", label: "Embed cover art / thumbnail", type: "check" },
    { key: "embed_metadata", label: "Write title, artist and date tags", type: "check" },
  ] },
  { id: "speed", label: "Speed", icon: "monitor16", fields: [
    { key: "max_concurrent", label: "Simultaneous downloads", type: "number", min: 1, max: 12 },
    { key: "fragments", label: "Connections per download", type: "number", min: 1, max: 32,
      help: "Parallel fragment downloads for streaming sites (YouTube, Twitch, X...). 4–16 is usually fastest." },
    { key: "rate_limit", label: "Speed limit", type: "text", placeholder: "unlimited — e.g. 5M or 800K" },
    { key: "retries", label: "Retries on network errors", type: "number", min: 0, max: 100 },
  ] },
  { id: "behaviour", label: "Behaviour", icon: "all16", fields: [
    { key: "default_kind", label: "Double-click / Enter downloads", type: "select", options: [["video", "Video"], ["audio", "Audio only"]] },
    { key: "instant_download", label: "Pasting a single link downloads it immediately (skip results list)", type: "check" },
    { key: "notify_done", label: "Show a notification when a download finishes or fails", type: "check" },
    { key: "auto_update_check", label: "Check for new versions of NooNoo automatically", type: "check",
      help: "One anonymous request to GitHub on launch and every few hours. Help › Check for Updates works either way." },
    { key: "auto_update_engine", label: "Keep the download engine (yt-dlp) up to date automatically", type: "check",
      help: "Checks GitHub on launch and twice a day, and installs a new release only after checking its signature." },
    { key: "search_results", label: "Keyword search results", type: "number", min: 5, max: 200 },
    { key: "fetch_details", label: "Look up upload date, resolution and size for each search result (one extra request per result)", type: "check" },
    { key: "playlist_items_limit", label: "Max items to list from playlists / channels", type: "number", min: 10, max: 5000 },
    { key: "sponsorblock", label: "Cut sponsor segments out of YouTube videos (SponsorBlock)", type: "check" },
  ] },
  { id: "accounts", label: "Accounts", icon: "user16", fields: [
    { key: "cookies_browser", label: "Borrow logins from", type: "select", options: [["", "Nobody — always logged out"], ["chrome", lockedOnWin("Chrome")], ...(WIN ? [] : [["safari", "Safari"]]), ["firefox", "Firefox"], ["brave", lockedOnWin("Brave")], ["edge", lockedOnWin("Edge")], ["chromium", "Chromium"], ["opera", "Opera"], ["vivaldi", "Vivaldi"]] },
    { key: "cookies_profile", label: "Browser profile", type: "text", placeholder: "default — or e.g. Profile 2",
      help: "Tip: make a separate browser profile signed into a spare account just for downloading, and name it here." },
    { key: "cookies_sites", label: "Only for these sites", type: "sites" },
    { key: "cookies_custom", label: "Other sites", type: "text", placeholder: "e.g. nebula.tv, dropout.tv" },
    { key: "cookies_mode", label: "When", type: "select", options: [["fallback", "Only when a site refuses me logged out"], ["always", "Every time I use those sites"]] },
    { type: "html", html: `<div class="privacy"><b>What NooNoo does with your login</b><ul>
        <li>It never copies or saves your cookies. yt-dlp reads them from the browser at the moment of a download and forgets them when it finishes.</li>
        <li>They're only offered to the sites ticked above, and each site only receives its own cookies.</li>
        <li>In “only when refused” mode every download is tried logged out first, so sites only learn who you are when they insist.</li>
        <li>Every download and search that used your login says so (Monitor › details, and a green note on search results).</li>
        ${WIN ? `<li>On Windows, Chrome, Edge and Brave keep their logins locked so that only they can read them, so NooNoo can't borrow them. Sign in to your sites in Firefox and pick Firefox here.</li>`
          : `<li>Chrome, Brave, Edge and friends: macOS asks for your Keychain password in its own window. NooNoo never sees it. <a href="#" data-keychain>What that prompt means</a></li>`}
        <li>NooNoo has no accounts, analytics or telemetry. It only talks to the sites you download from, and to GitHub to check for updates (Options › Behaviour) and fetch the engine.</li>
      </ul></div>` },
  ] },
  { id: "network", label: "Network", icon: "globe16", fields: [
    { key: "proxy", label: "Proxy", type: "text", placeholder: "e.g. socks5://127.0.0.1:1080 or http://host:port" },
  ] },
  { id: "columns", label: "Columns", icon: "all16", fields: [
    { key: "thumbs", label: "Thumbnails in search results", type: "select", options: [["off", "Off"], ["small", "Small"], ["large", "Large"]] },
    { type: "columns" },
  ] },
  { id: "appearance", label: "Appearance", icon: "app16", fields: [
    { key: "theme", label: "Colour scheme", type: "theme" },
    { key: "xp_frame", label: "Use the XP title bar (restart NooNoo to apply)", type: "check" },
  ] },
  { id: "engine", label: "Download Engine", icon: "download32", fields: [{ type: "engine" }] },
  { id: "advanced", label: "Advanced", icon: "fileOther", fields: [
    { key: "extra_args", label: "Extra yt-dlp arguments", type: "text", placeholder: "--no-mtime --write-description",
      help: "Appended to every download. See <a class='lnk' data-url='https://github.com/yt-dlp/yt-dlp#usage-and-options'>yt-dlp options</a>. Options that can run programs or change files aren't allowed." },
  ] },
];

function openOptions(startPage) {
  const draft = { ...S.settings };
  let page = startPage || store.get("optPage", "saving");
  let engineTimer = null;
  const wrap = document.createElement("div");
  wrap.className = "opts";
  wrap.innerHTML = `<div class="opts-nav">${OPTION_PAGES.map((p) => `<div data-p="${p.id}">${icon(p.icon === "download32" ? "fileOther" : p.icon)}${esc(p.label)}</div>`).join("")}</div><div class="opts-pane"></div>`;
  const pane = $(".opts-pane", wrap);

  function field(f) {
    const v = draft[f.key];
    const id = "opt-" + f.key;
    const help = f.help ? `<div class="help">${f.help}</div>` : "";
    if (f.type === "check") return `<label class="cb"><input type="checkbox" id="${id}" data-k="${f.key}" ${v ? "checked" : ""}>${esc(f.label)}</label>${help}`;
    if (f.type === "select") return `<div class="row"><label for="${id}">${esc(f.label)}</label><select id="${id}" data-k="${f.key}">${f.options.map(([o, l]) => `<option value="${esc(o)}" ${String(v) === o ? "selected" : ""}>${esc(l)}</option>`).join("")}</select></div>${help}`;
    if (f.type === "number") return `<div class="row"><label for="${id}">${esc(f.label)}</label><input type="number" id="${id}" data-k="${f.key}" value="${esc(v)}" min="${f.min}" max="${f.max}" style="width:70px"></div>${help}`;
    if (f.type === "text") return `<div class="row"><label for="${id}">${esc(f.label)}</label><input id="${id}" data-k="${f.key}" value="${esc(v)}" placeholder="${esc(f.placeholder || "")}" spellcheck="false">
        ${f.list ? `<select data-preset="${f.key}" style="width:22px;padding:0 0 0 18px" title="Presets"><option></option>${f.list.map(([o, l]) => `<option value="${esc(o)}">${esc(l)}</option>`).join("")}</select>` : ""}</div>${help}`;
    if (f.type === "theme") {
      const sw = { blue: ["Luna Blue", "linear-gradient(#3593ff,#0054e3 30%,#0055eb 70%,#003092)"], olive: ["Olive Green", "linear-gradient(#e5ecca,#97ac6c 20%,#8ba169 70%,#6f8848)"], silver: ["Silver", "linear-gradient(#fff,#d2d2de 30%,#c2c2d2 70%,#9c9cb4)"] };
      return `<div class="theme-swatches">${Object.entries(sw).map(([k, [l, g]]) =>
        `<label class="${v === k ? "sel" : ""}"><span class="sw" style="background:${g}"></span><span><input type="radio" name="theme" data-k="theme" value="${k}" ${v === k ? "checked" : ""}>${l}</span></label>`).join("")}</div>`;
    }
    if (f.type === "vformat") return `<div class="row"><label for="${id}">${esc(f.label)}</label><select id="${id}" data-k="${f.key}">${vformatOptions(v)}</select></div>`;
    if (f.type === "html") return f.html;
    if (f.type === "columns") {
      const prefs = (() => { try { return JSON.parse(draft.columns || "{}") || {}; } catch { return {}; } })();
      return `<div class="help">Tick the columns each list shows. You can also right-click any column header, drag headers to reorder them, and drag their edges to resize.</div>` +
        [[results, "Search results"], [jobsView, "Downloads (Monitor)"]].map(([lv, title]) => {
          const hidden = new Set((prefs[lv.name] || {}).hidden || lv.allCols.filter((c) => c.hidden).map((c) => c.key));
          return `<fieldset><legend>${title}</legend><div class="site-grid">${lv.allCols.filter((c) => !c.fixed && !c.toggle).map((c) =>
            `<label class="cb"><input type="checkbox" data-col="${lv.name}:${c.key}" ${hidden.has(c.key) ? "" : "checked"}>${esc(c.title || c.label)}</label>`).join("")}</div></fieldset>`;
        }).join("") + `<button class="xp-btn" data-cols-reset>Reset All Columns</button>`;
    }
    if (f.type === "sites") {
      const on = new Set(String(v).split(",").filter(Boolean));
      return `<div><label>${esc(f.label)}</label><div class="site-grid">${Object.entries(S.cookieSites).map(([k, l]) =>
        `<label class="cb"><input type="checkbox" data-site="${k}" ${on.has(k) ? "checked" : ""}>${esc(l)}</label>`).join("")}</div></div>`;
    }
    if (f.type === "engine") return `<div class="help">NooNoo uses <b>yt-dlp</b> to talk to 1,800+ sites, <b>ffmpeg</b> to merge and convert, and <b>deno</b> to solve YouTube's player challenges. Sites change often — if downloads from a site start failing, update first.</div>
        <table class="tools-table" id="tools-table"><tr><td>Loading...</td></tr></table>
        <div class="row"><button class="xp-btn" id="tools-update">Update All Now</button><span class="muted" id="tools-busy"></span></div>
        <div class="tools-log" id="tools-log"></div>`;
    return "";
  }

  function show(p) {
    page = p;
    store.set("optPage", p);
    clearInterval(engineTimer);
    $$(".opts-nav div", wrap).forEach((d) => d.classList.toggle("sel", d.dataset.p === p));
    const def = OPTION_PAGES.find((x) => x.id === p);
    pane.innerHTML = `<h3>${esc(def.label)}</h3>` + def.fields.map(field).join("");
    if (p === "engine") { refreshEngine(); engineTimer = setInterval(refreshEngine, 1000); }
  }
  async function refreshEngine() {
    try {
      const t = await api("/api/tools");
      const tbl = $("#tools-table", pane);
      if (!tbl) return;
      tbl.innerHTML = Object.entries(t.status).map(([k, v]) => `<tr><td><b>${k}</b></td><td>${v ? esc(v) : `<span style="color:#b00">not installed</span>`}</td></tr>`).join("") +
        `<tr><td class="muted">Location</td><td class="muted">${esc(t.bin)}</td></tr>`;
      $("#tools-busy", pane).textContent = t.busy ? "Working..." : "";
      $("#tools-update", pane).disabled = t.busy;
      const log = $("#tools-log", pane);
      log.textContent = t.log.join("\n");
      log.scrollTop = log.scrollHeight;
    } catch {}
  }

  wrap.addEventListener("click", async (e) => {
    const nav = e.target.closest(".opts-nav [data-p]");
    if (nav) return show(nav.dataset.p);
    if (e.target.closest("[data-keychain]")) { e.preventDefault(); return keychainHelp(KEYCHAIN_NAMES[draft.cookies_browser] ? draft.cookies_browser : "chrome"); }
    if (e.target.closest("[data-cols-reset]")) {
      draft.columns = "";
      [results, jobsView].forEach((lv) => { lv.widths = {}; store.set(`widths.${lv.name}`, {}); });
      return show(page);
    }
    if (e.target.id === "tools-update") { await api("/api/tools/install", { update: true }); refreshEngine(); }
    const u = e.target.closest("[data-url]");
    if (u) openUrl(u.dataset.url);
  });
  wrap.addEventListener("change", (e) => {
    const t = e.target;
    if (t.dataset.preset) {
      if (t.value) { draft[t.dataset.preset] = t.value; $("#opt-" + t.dataset.preset, pane).value = t.value; }
      t.value = "";
      return;
    }
    if (t.dataset.col) {
      const [table, key] = t.dataset.col.split(":");
      const prefs = (() => { try { return JSON.parse(draft.columns || "{}") || {}; } catch { return {}; } })();
      const lv = [results, jobsView].find((x) => x.name === table);
      const hidden = new Set((prefs[table] || {}).hidden || lv.allCols.filter((c) => c.hidden).map((c) => c.key));
      t.checked ? hidden.delete(key) : hidden.add(key);
      prefs[table] = { ...(prefs[table] || {}), hidden: [...hidden] };
      draft.columns = JSON.stringify(prefs);
      return;
    }
    if (t.dataset.site) {
      draft.cookies_sites = $$("[data-site]", pane).filter((c) => c.checked).map((c) => c.dataset.site).join(",");
      return;
    }
    const k = t.dataset.k;
    if (!k) return;
    draft[k] = t.type === "checkbox" ? t.checked : t.type === "number" ? Number(t.value) : t.value;
    if (k === "cookies_browser") keychainHelp(t.value);
    if (k === "theme") {
      document.body.dataset.theme = t.value;
      $$(".theme-swatches label", pane).forEach((l) => l.classList.toggle("sel", $("input", l).checked));
    }
  });
  wrap.addEventListener("input", (e) => {
    const t = e.target;
    if (t.dataset.k && t.type !== "checkbox" && t.type !== "radio") draft[t.dataset.k] = t.type === "number" ? Number(t.value) : t.value;
  });

  const apply = () => saveSettings(draft).catch((e) => msgbox("Options", esc(e.message), { icon: "warn32" }));
  dialog({
    title: "Options", body: wrap,
    onClose: () => { clearInterval(engineTimer); applySettings(); },
    buttons: [
      { label: "Restore Defaults", left: true, keepOpen: true, run: async () => {
          if (await confirmBox("Options", "Reset every option to its default?")) {
            Object.assign(draft, S.defaults, { output_dir: S.settings.output_dir });
            show(page); document.body.dataset.theme = draft.theme;
          }
        } },
      { label: "OK", default: true, run: () => { apply(); } },
      { label: "Cancel" },
      { label: "Apply", keepOpen: true, run: apply },
    ],
  });
  show(page);
}

// ================================================================= first-run engine setup
async function checkTools() {
  let t;
  try { t = await api("/api/tools"); } catch { return; }
  S.toolsOk = !t.missing.length;
  if (S.toolsOk) return renderStatus();   // a background update is no reason to show the setup window
  const d = dialog({
    title: "Setting up NooNoo", width: 460,
    body: `<div style="display:flex;gap:12px"><div data-icon="logoBig"></div><div style="flex:1">
      <b style="font-size:12px">Installing the download engine</b>
      <p class="muted" style="margin:6px 0 8px">One-time download of yt-dlp, ffmpeg and deno (~120 MB) into NooNoo's own folder. Nothing is installed system-wide.</p>
      <div class="xp-progress indet" id="setup-bar"><i></i></div>
      <div class="tools-log" id="setup-log" style="margin-top:8px;height:110px"></div></div></div>`,
    buttons: [{ label: "Retry", keepOpen: true, run: () => api("/api/tools/install", {}) }, { label: "Hide" }],
  });
  const timer = setInterval(async () => {
    try {
      const x = await api("/api/tools");
      if (!$("#setup-log", d.el)) return clearInterval(timer);
      $("#setup-log", d.el).textContent = x.log.join("\n");
      const bar = $("#setup-bar", d.el);
      bar.classList.toggle("indet", x.busy);
      bar.classList.toggle("err", !x.busy && !!x.missing.length);
      if (!x.busy && !x.missing.length) {
        clearInterval(timer);
        S.toolsOk = true;
        renderStatus();
        d.close();
        flash("Download engine ready.");
      } else if (!x.busy && x.missing.length) {
        $("#setup-log", d.el).textContent += `\n\nStill missing: ${x.missing.join(", ")}. Check your connection and press Retry.`;
      }
    } catch {}
  }, 1000);
}

// ================================================================= keyboard, paste, drag & drop
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { Menu.close(); Tip.hide(); const top = $$("#dialogs > *").pop(); if (top && top._close) top._close(null); return; }
  if (!e.metaKey && !e.ctrlKey) return;
  const k = e.key.toLowerCase();
  if (k === "1" || k === "2" || k === "3") { e.preventDefault(); showPage(["search", "monitor", "edit"][+k - 1]); }
  else if (k === ",") { e.preventDefault(); openOptions(); }
  else if (k === "f") { e.preventDefault(); showPage("search"); $("#q").focus(); $("#q").select(); }
  else if (k === "n") { e.preventDefault(); newSearch(); }
  else if (k === "w" && e.shiftKey) { e.preventDefault(); if (S.page === "search" && S.active) closeSearch(S.active.id); }
  else if (WIN && NATIVE && e.ctrlKey && (k === "w" || k === "q")) { e.preventDefault(); winAction("close"); }
  else if (k === "o") { e.preventDefault(); api("/api/open", { what: "folder" }); }
});
document.addEventListener("paste", (e) => {
  if (e.target.matches("input, textarea")) return;
  const t = (e.clipboardData || window.clipboardData).getData("text");
  if (t && t.trim()) { e.preventDefault(); runSearch(t.trim()); }
});
let dragDepth = 0;
document.addEventListener("dragenter", (e) => { if (e.dataTransfer.types.some((t) => t.startsWith("text"))) { dragDepth++; document.body.classList.add("dragging"); } });
document.addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove("dragging"); } });
document.addEventListener("dragover", (e) => e.preventDefault());
document.addEventListener("drop", (e) => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove("dragging");
  const t = e.dataTransfer.getData("text/uri-list") || e.dataTransfer.getData("text/plain");
  if (t) runSearch(t.split(/\r?\n/).filter((l) => l && !l.startsWith("#")).join(" "));
});
document.addEventListener("contextmenu", (e) => { if (!e.target.matches("input, textarea")) e.preventDefault(); });

// ================================================================= boot
async function boot() {
  Tip.el = $("#tooltip");
  document.body.classList.toggle("browser-mode", SHELL !== "app");
  document.body.classList.toggle("framed", SHELL === "app" && FRAME === "xp");
  document.body.classList.toggle("native-frame", SHELL === "app" && FRAME !== "xp");
  // NooNoo blinks once when you point at her
  document.addEventListener("mouseover", (e) => {
    const host = e.target.closest(".logo, #search-empty, .tb-icon, .msgbox");
    if (host && !(e.relatedTarget && host.contains(e.relatedTarget))) blink(host);
  });
  paintIcons();
  await loadSettings();
  renderSearch();
  await poll();
  schedulePoll();
  checkTools();
  $("#q").focus();
}
boot().catch((e) => msgbox("NooNoo", "Couldn't start: " + esc(e.message), { icon: "warn32" }));
})();
