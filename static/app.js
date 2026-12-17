"use strict";

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };

const BASE = "default";
const QUICK_FIELDS = ["label_type", "rotate", "font", "size_mode", "font_size_pt", "overflow", "width_pct", "letter_spacing_pt", "line_spacing", "tape", "align", "border",
  "invert", "padding_mm", "min_length_mm", "repeat", "repeat_gap_spaces"];
const EDIT_FIELDS = ["label", "copies", "src", "dst", "kind", "preset", "length", "media"];
const UNDO_LIMIT = 50;
const CSS_PX_PER_PREVIEW_PX = 96 / 360;  // preview PNGs are 360 px per inch on both axes

const state = {
  mode: "cables",
  cables: [],          // {id, include, label, src, dst, kind, length, media, copies, preset, warnings, printed}
  kindColors: {},      // "HDMI" -> "rgb(...)"
  fileName: "",
  options: null,       // from /api/options
  presets: null,       // {version, base, presets: [{id, name, match, overrides}]}
  editing: BASE,       // preset shown in the settings form
  selectedId: null,    // the row being previewed
  focusId: null,       // the row that holds the table's tab stop
  marked: new Set(),   // rows marked for the bulk bar
  anchorId: null,      // start of a shift-click range
  view: "label",       // preview: label | job | actual
  onlyWarnings: false,
  group: false,
  sort: { key: null, dir: "ascending" },
  editingRow: null,    // {id, before} while a row is being edited
  undo: [],
  plan: null,          // plan for everything selected
  scopePlan: null,     // plan for what the Print button will print
  scopeCables: 0,      // cables the Print button will print (for "cut into N strips")
  previewTurns: 0,     // quarter turns of the preview (Rotate 90°), counting up
  nextId: 1,
  lastFile: null,     // last opened schematic, re-read when a Lucid CSV page is picked
  quick: { text: "", preset: BASE, settings: {}, copies: 1 },
  quickInfo: null,
};

const TYPE_HINTS = {
  general: "Text as-is; a dash still starts a new line. Repeats go along the label.",
  cable_wrap: "Breaks after the dash and keeps it. Repeats stack, each followed by a blank line.",
};

const FIELD_NAMES = {
  label_type: "Label type", rotate: "Rotate", tape: "Tape", print_text: "Text", info_line: "Type & length line",
  font: "Font", size_mode: "Size", font_size_pt: "Size", overflow: "If cut off", width_pct: "Character width", letter_spacing_pt: "Letter spacing", line_spacing: "Line spacing",
  info_scale: "Info line size", border: "Border", invert: "White on black", padding_mm: "End padding",
  min_length_mm: "Fixed length", repeat: "Times printed", repeat_gap_spaces: "Spaces between", align: "Align", copies: "Copies",
};

// ---------- storage (best effort: the browser may refuse) ----------
const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); }
    catch { return fallback; }
  },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ } },
  remove(key) { try { localStorage.removeItem(key); } catch { /* ignore */ } },
};

// ---------- API ----------
async function api(path, body, { raw = false, method = "POST" } = {}) {
  const res = await fetch(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) {
    let detail = res.statusText;
    try { detail = (await res.json()).detail || detail; } catch { /* not JSON */ }
    let msg = detail;
    let reason = "";
    if (detail && typeof detail === "object" && !Array.isArray(detail)) ({ message: msg, reason = "" } = detail);
    else if (Array.isArray(detail)) msg = detail.map((d) => `${(d.loc || []).slice(1).join(".")}: ${d.msg}`).join("; ");
    throw Object.assign(new Error(msg || `Request failed (${res.status})`), { status: res.status, reason });
  }
  return raw ? res : res.json();
}

// ---------- announcements, toasts, dialogs ----------
const srLive = el("p", { className: "visually-hidden", role: "status" });
function announce(text) {
  if (typeof document.ariaNotify === "function") document.ariaNotify(text);
  else { srLive.textContent = ""; setTimeout(() => { srLive.textContent = text; }, 50); }
}

const pendingToasts = [];
function toast(message, { kind = "info", title = "", action = null, timeout } = {}) {
  if ($("#ask").open) { pendingToasts.push([message, { kind, title, action, timeout }]); return; }
  const region = $("#toasts");
  const close = el("button", { type: "button", className: "close", textContent: "×" });
  close.setAttribute("aria-label", "Dismiss");
  const actions = el("div", { className: "toast-actions" });
  if (action) actions.append(el("button", { type: "button", className: "key", textContent: action.label, onclick: () => { action.fn(); dismiss(); } }));
  actions.append(close);
  const label = title || { error: "Error", success: "Done", info: "Note" }[kind];
  const t = el("div", { className: `toast ${kind}` }, el("div", { className: "toast-body" }, el("span", { className: "toast-kind", textContent: label }), message), actions);
  let timer = null;
  const dismiss = () => {
    clearTimeout(timer);
    const hadFocus = t.contains(document.activeElement);
    const next = t.nextElementSibling || t.previousElementSibling;
    t.remove();
    if (!region.children.length) { try { region.hidePopover(); } catch { /* already hidden */ } }
    if (hadFocus) (next?.querySelector("button") || $("#print-btn")).focus();
  };
  close.addEventListener("click", dismiss);
  region.append(t);
  if (!region.matches(":popover-open")) { try { region.showPopover(); } catch { /* not supported */ } }
  announce(`${label}: ${message}${action ? ". Actions available" : ""}`);
  // errors stay until dismissed; others fade unless the user is reading them with the keyboard
  const ms = timeout ?? (kind === "error" ? 0 : 7000);
  if (ms) {
    const arm = () => { timer = setTimeout(() => (t.contains(document.activeElement) ? arm() : dismiss()), ms); };
    arm();
  }
  while (region.children.length > 4) region.firstElementChild.remove();
  return dismiss;
}

/** Ask a question in an in-page dialog. Resolves to true/false, or the typed text (null if cancelled). */
function ask({ title, body = "", ok = "OK", cancel = "Cancel", danger = false, input = null }) {
  const d = $("#ask");
  $("#ask-title").textContent = title;
  $("#ask-body").textContent = body;
  $("#ask-ok").textContent = ok;
  $("#ask-cancel").textContent = cancel;
  $("#ask-ok").classList.toggle("danger", danger);
  $("#ask-field").hidden = !input;
  const field = $("#ask-input");
  if (input) { $("#ask-input-label").textContent = input.label; field.value = input.value || ""; }
  d.returnValue = "";
  return new Promise((resolve) => {
    d.addEventListener("close", () => {
      const yes = d.returnValue === "ok";
      d.returnValue = "";
      resolve(input ? (yes ? field.value.trim() : null) : yes);
      for (const args of pendingToasts.splice(0)) toast(...args);
    }, { once: true });
    d.showModal();
    if (input) { field.focus(); field.select(); }
  });
}
// Enter in the dialog's text box means OK (the form's first button is Cancel)
// (the script is deferred, so the page is already parsed)
$("#ask-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); $("#ask").close("ok"); }
});

// ---------- presets ----------
const presetById = (id) => state.presets.presets.find((p) => p.id === id);
const presetName = (id) => (id === BASE ? "Default" : presetById(id)?.name || "Default");
const norm = (s) => (s || "").replace(/\s+/g, "").toUpperCase();
const isJobLevel = (name) => state.options.job_level.includes(name);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function autoPreset(c) {
  let ends = [c.src, c.dst].filter(Boolean);
  if (!ends.length) ends = [c.label];
  ends = ends.map(norm);
  for (const p of state.presets.presets) {
    if (p.match.some((m) => m.trim() && ends.some((e) => e.startsWith(norm(m))))) return p.id;
  }
  return BASE;
}
const effectivePreset = (c) => (c.preset && (c.preset === BASE || presetById(c.preset)) ? c.preset : autoPreset(c));
const effectiveSettings = (id) => ({ ...state.presets.base, ...(presetById(id)?.overrides || {}) });
const effectiveCopies = (c) => c.copies ?? effectiveSettings(effectivePreset(c)).copies ?? 1;

let saveTimer = null;
function savePresets() {
  renderQuickPresetOptions();
  clearTimeout(saveTimer);
  $("#preset-saved").textContent = "Saving…";
  saveTimer = setTimeout(async () => {
    try {
      // Keep the local copy: replacing it with the reply could undo edits made while this was in flight.
      await api("/api/presets", state.presets, { method: "PUT" });
      $("#preset-saved").textContent = "Saved";
    } catch (err) {
      $("#preset-saved").textContent = "Not saved";
      toast(`Couldn't save presets: ${err.message}`, { kind: "error" });
    }
  }, 500);
}

function renderPresetTabs() {
  const counts = {};
  for (const c of state.cables) { const p = effectivePreset(c); counts[p] = (counts[p] || 0) + 1; }
  const ids = [BASE, ...state.presets.presets.map((p) => p.id)];
  $("#preset-tabs").replaceChildren(...ids.map((id) => {
    const b = el("button", { type: "button", className: "key" }, presetName(id));
    if (state.cables.length) b.append(el("span", { className: "n", textContent: counts[id] || 0 }));
    b.dataset.preset = id;
    b.setAttribute("aria-pressed", String(id === state.editing));
    b.title = `${counts[id] || 0} cables use ${presetName(id)}`;
    return b;
  }), el("button", { type: "button", className: "key key-flat", id: "add-preset", textContent: "+ New" }));
}

function renderPresetMeta() {
  const editingBase = state.editing === BASE;
  $("#preset-meta").hidden = editingBase;
  $("#preset-default-help").hidden = !editingBase;
  $("#reset-settings").textContent = editingBase ? "Reset Default to factory settings" : "Clear all changes from Default";
  if (editingBase) return;
  const p = presetById(state.editing);
  if (document.activeElement !== $("#preset-name")) $("#preset-name").value = p.name;
  if (document.activeElement !== $("#preset-match")) $("#preset-match").value = p.match.join(", ");
  const keys = Object.keys(p.overrides);
  $("#override-list").replaceChildren(...(keys.length ? keys.map((k) => {
    const x = el("button", { type: "button", textContent: "×" });
    x.dataset.clear = k;
    x.setAttribute("aria-label", `Use Default's ${FIELD_NAMES[k] || k}`);
    return el("li", {}, `${FIELD_NAMES[k] || k}: ${describe(k, p.overrides[k])}`, x);
  }) : [el("li", { className: "none", textContent: "None yet. Change any setting below." })]));
}

function describe(key, v) {
  const named = { size_mode: "size_modes", overflow: "overflow", tape: "tapes", label_type: "label_types", rotate: "rotations", print_text: "print_text" }[key];
  if (typeof v === "boolean") return v ? "on" : "off";
  if (named) return state.options[named].find((t) => t.key === v)?.name || v;
  if (key === "font_size_pt") return v ? `${v} pt` : "fit tape";
  if (key === "width_pct") return `${v}%`;
  if (key === "font") {
    const m = (state.options.font_menu || []).find((f) => f.file === v);
    return m ? `${m.family} ${m.style}` : String(v).replace(/\.(ttf|otf|pfb|pfa)$/i, "");
  }
  if (key.endsWith("_mm")) return `${v} mm`;
  if (key.endsWith("_pt")) return `${v} pt`;
  return String(v);
}

function markOverrides() {
  const p = state.mode === "cables" ? presetById(state.editing) : null;
  for (const box of $$(".field, .check, .radio-row", settingsForm())) {
    const input = $("[name]", box);
    box.classList.toggle("overridden", !!(p && input && input.name in p.overrides));
  }
}

function selectEditing(id) {
  state.editing = id;
  writeSettings(effectiveSettings(id));
  renderPresetTabs();
  renderPresetMeta();
  markOverrides();
  // preview a cable that actually uses this preset
  const cur = cableById(state.selectedId);
  if (!cur || effectivePreset(cur) !== id) {
    const first = state.cables.find((c) => c.include && effectivePreset(c) === id);
    if (first) { state.selectedId = first.id; updateRowStates(); }
  }
  scheduleRefresh();
}

// ---------- settings form (shared by both modes) ----------
const settingsForm = () => $("#settings");

function readSettings() {
  const s = {};
  for (const f of settingsForm().elements) {
    if (!f.name) continue;
    if (f.type === "radio") { if (f.checked) s[f.name] = f.value; }
    else if (f.type === "checkbox") s[f.name] = f.checked;
    else if (f.type === "number") s[f.name] = f.value === "" ? null : Number(f.value);
    else s[f.name] = f.value;
  }
  return s;
}

function writeSettings(s) {
  for (const f of settingsForm().elements) {
    if (!f.name || !(f.name in s)) continue;
    const v = state.mode === "quick" && f.name === "size_mode" && s[f.name] === "fit_all" ? "fit_each" : s[f.name];
    if (f.type === "radio") f.checked = f.value === String(v);
    else if (f.type === "checkbox") f.checked = !!v;
    else f.value = v;
  }
  applyVisibility();
}

// Hide what doesn't apply right now, instead of showing it greyed out.
function applyVisibility() {
  const s = readSettings();
  const quick = state.mode === "quick";
  const show = (key, on) => { for (const box of $$(`[data-show="${key}"]`, settingsForm())) box.hidden = !on; };
  show("fixed_size", s.size_mode === "fixed");
  show("info_line", !quick && s.info_line);
  show("gap", s.label_type !== "cable_wrap" && Number(s.repeat) > 1);
  const jobHidden = !quick && state.editing !== BASE;
  for (const box of $$(".job-level", settingsForm())) box.hidden = jobHidden;
  $("#job-note").hidden = !jobHidden;
  const fitAll = $('#size_mode option[value="fit_all"]');
  if (fitAll) { fitAll.hidden = quick; fitAll.disabled = quick; }
  $("#type-hint").textContent = TYPE_HINTS[s.label_type] || "";
}

const same = (a, b) => (typeof a === "number" || typeof b === "number" ? Number(a) === Number(b) : a === b);
const pick = (obj, keys) => Object.fromEntries(keys.filter((k) => k in obj && obj[k] !== null).map((k) => [k, obj[k]]));

function onSettingsChanged(e) {
  const name = e.target.name;
  if (!name) return;
  const s = readSettings();
  applyVisibility();
  if (s[name] === null) return; // half-typed number; wait for a value
  if (state.mode === "quick") {
    state.quick.settings = pick(s, QUICK_FIELDS);
    scheduleQuick();
    return;
  }
  if (state.editing === BASE) {
    state.presets.base = { ...state.presets.base, ...Object.fromEntries(Object.entries(s).filter(([, v]) => v !== null)) };
  } else {
    const p = presetById(state.editing);
    if (isJobLevel(name)) return;
    if (same(s[name], state.presets.base[name])) delete p.overrides[name];
    else p.overrides[name] = s[name];
    renderPresetMeta();
    markOverrides();
  }
  if (name === "copies") renderTable();
  savePresets();
  scheduleRefresh();
}

// Settings tabs: arrow keys move between tabs, and the selection follows focus.
function selectTab(tab, focus = false) {
  for (const t of $$('[role="tab"]', $("#settings-tabs"))) {
    const on = t === tab;
    t.setAttribute("aria-selected", String(on));
    t.tabIndex = on ? 0 : -1;
    const panel = document.getElementById(t.dataset.panel);
    if (on) panel.removeAttribute("hidden"); else panel.setAttribute("hidden", "until-found");
  }
  if (focus) tab.focus();
  store.set("tab", tab.id);
}
const visibleTabs = () => $$('[role="tab"]', $("#settings-tabs")).filter((t) => t.checkVisibility());

// ---------- cables ----------
const cableById = (id) => state.cables.find((c) => c.id === id);
const rowEl = (id) => $(`#cable-rows tr.data[data-id="${id}"]`);

function addCable(c) {
  const cable = {
    id: state.nextId++, include: c.include ?? true,
    label: c.label || "", src: c.src || "", dst: c.dst || "",
    kind: c.kind || "", length: c.length || "", media: c.media || "",
    copies: c.copies ?? null, preset: c.preset || "", warnings: c.warnings || [], printed: !!c.printed,
  };
  state.cables.push(cable);
  return cable;
}

function splitLabel(label) {
  const i = label.indexOf("-");
  return i < 0 ? [label.trim(), ""] : [label.slice(0, i).trim(), label.slice(i + 1).trim()];
}

function toApi(c) {
  const { label, src, dst, kind, length, media, copies } = c;
  return { label, src, dst, kind, length, media, copies, preset: effectivePreset(c) };
}

function selectedCables(scope = "all") {
  return state.cables
    .filter((c) => c.include && c.label.trim())
    .filter((c) => scope === "all" || (scope === "unprinted" ? !c.printed : effectivePreset(c) === scope))
    .map(toApi);
}

function matchesFilter(c, q) {
  if (state.onlyWarnings && !c.warnings.length) return false;
  if (!q) return true;
  const hay = `${c.label} ${c.kind} ${c.length} ${c.media} ${presetName(effectivePreset(c))}`.toUpperCase();
  return q.toUpperCase().split(/\s+/).every((t) => hay.includes(t));
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
function sortValue(c, key) {
  if (key === "copies") return effectiveCopies(c);
  if (key === "preset") return presetName(effectivePreset(c));
  if (key === "check") return (c.warnings.length ? 2 : 0) + (c.printed ? 1 : 0);
  return c[key] || "";
}

function visibleCables() {
  const q = $("#filter").value.trim();
  let list = state.cables.filter((c) => matchesFilter(c, q));
  const { key, dir } = state.sort;
  if (key) {
    const f = dir === "ascending" ? 1 : -1;
    list = list.map((c) => [c, sortValue(c, key)]).sort(([, a], [, b]) =>
      f * (typeof a === "number" ? a - b : collator.compare(a, b))).map(([c]) => c);
  }
  return list;
}

// ---------- the table ----------
function presetCell(td, c) {
  const id = effectivePreset(c);
  const manual = c.preset && (c.preset === BASE || presetById(c.preset));
  td.replaceChildren(el("span", { className: manual ? "preset-manual" : "preset-auto", textContent: manual ? presetName(id) : `auto: ${presetName(id)}` }));
}

function checkCell(td, c) {
  const parts = [];
  if (c.printed) parts.push(el("span", {}, el("span", { className: "tag tag-printed", textContent: "Printed" })));
  if (c.warnings.length) parts.push(el("span", {}, el("span", { className: "tag tag-review", textContent: "Review" }), c.warnings.join(" · ")));
  td.replaceChildren(el("div", { className: "check-cell" }, ...parts));
}

function buildRow(c) {
  const tr = $("#row-template").content.firstElementChild.cloneNode(true);
  tr.dataset.id = c.id;
  const name = c.label || "new cable";
  const inc = $(".inc", tr);
  inc.checked = c.include;
  inc.setAttribute("aria-label", `Print ${name}`);
  const cell = (f) => $(`td[data-field="${f}"]`, tr);
  for (const f of ["label", "src", "dst", "length", "media"]) cell(f).textContent = c[f];
  if (!c.label) cell("label").append(el("span", { className: "placeholder", textContent: "(empty: press Enter to edit)" }));
  const copies = cell("copies");
  if (c.copies != null) copies.textContent = c.copies;
  else copies.append(el("span", { className: "placeholder", textContent: effectiveCopies(c), title: "From the preset" }));
  $(".kind-text", cell("kind")).textContent = c.kind;
  paintSwatch($(".swatch", tr), c.kind);
  presetCell(cell("preset"), c);
  checkCell(cell("check"), c);
  cell("label").append(el("span", { className: "visually-hidden mark-note" }));
  return tr;
}

function renderTable() {
  if (state.editingRow) commitEdit(false);
  const tbody = $("#cable-rows");
  const hadFocus = tbody.contains(document.activeElement);
  const focused = document.activeElement?.closest?.("#cable-rows tr.data");
  if (focused && !focused.classList.contains("editing")) state.focusId = Number(focused.dataset.id);
  const list = visibleCables();
  const rows = [];
  if (state.group) {
    const order = [BASE, ...state.presets.presets.map((p) => p.id)];
    for (const pid of order) {
      const members = list.filter((c) => effectivePreset(c) === pid);
      if (!members.length) continue;
      const th = el("th", { colSpan: 10, scope: "colgroup" }, presetName(pid), el("span", { textContent: plural(members.length, "cable") }));
      rows.push(el("tr", { className: "group" }, th), ...members.map(buildRow));
    }
  } else {
    rows.push(...list.map(buildRow));
  }
  tbody.replaceChildren(...rows);
  if (!list.some((c) => c.id === state.focusId)) state.focusId = list[0]?.id ?? null;
  updateRowStates();
  if (hadFocus && state.focusId != null) rowEl(state.focusId)?.focus({ preventScroll: false });
  renderCount();
  $("#table-wrap").hidden = state.cables.length === 0;
  $("#table-keys").hidden = state.cables.length === 0;
  $("#empty").hidden = state.cables.length !== 0;
  renderPresetTabs();
  updateKindsList();
  renderBulkbar();
}

// selection, marks and the tab stop, without rebuilding the rows
function updateRowStates() {
  for (const tr of $$("#cable-rows tr.data")) {
    const id = Number(tr.dataset.id);
    const c = cableById(id);
    tr.classList.toggle("selected", id === state.selectedId);
    tr.classList.toggle("marked", state.marked.has(id));
    tr.classList.toggle("excluded", !c?.include);
    tr.tabIndex = id === state.focusId ? 0 : -1;
    const note = $(".mark-note", tr);
    if (note) note.textContent = state.marked.has(id) ? " (marked)" : "";
  }
}

function renderCount() {
  const total = state.cables.length;
  const inc = state.cables.filter((c) => c.include).length;
  const shown = $$("#cable-rows tr.data").length;
  $("#cable-count").textContent = total ? `${inc} of ${total} to print${shown !== total ? `, ${shown} shown` : ""}` : "";
  const review = state.cables.filter((c) => c.warnings.length).length;
  const btn = $("#review-count");
  btn.hidden = !review;
  btn.textContent = `${review} to review`;
}

function paintSwatch(sw, kind) {
  const color = state.kindColors[kind];
  sw.style.background = color || "transparent";
  sw.style.borderColor = color || "#8a8a84";
}

function updateKindsList() {
  const kinds = new Set([...Object.keys(state.kindColors), ...state.cables.map((c) => c.kind).filter(Boolean)]);
  $("#kinds").replaceChildren(...[...kinds].sort().map((k) => el("option", { value: k })));
}

function focusRow(id, { select = true } = {}) {
  const tr = rowEl(id);
  if (!tr) return;
  state.focusId = id;
  if (select && state.selectedId !== id) { state.selectedId = id; if (state.view !== "job") scheduleRefresh(); }
  updateRowStates();
  tr.focus();
}

function markRange(fromId, toId) {
  const ids = $$("#cable-rows tr.data").map((tr) => Number(tr.dataset.id));
  let a = ids.indexOf(fromId);
  let b = ids.indexOf(toId);
  if (a < 0) a = b;
  if (a > b) [a, b] = [b, a];
  for (const id of ids.slice(a, b + 1)) state.marked.add(id);
}

function renderBulkbar() {
  for (const id of state.marked) if (!cableById(id)) state.marked.delete(id);
  const n = state.marked.size;
  $("#bulkbar").hidden = !n;
  if (!n) return;
  $("#bulk-count").textContent = `${n} marked`;
  const sel = $("#bulk-preset");
  const prev = sel.value;
  sel.replaceChildren(el("option", { value: "keep", textContent: "Keep as is" }), el("option", { value: "", textContent: "Auto" }),
    ...[[BASE, "Default"], ...state.presets.presets.map((p) => [p.id, p.name])].map(([v, t]) => el("option", { value: v, textContent: t })));
  sel.value = [...sel.options].some((o) => o.value === prev) ? prev : "keep";
}

// ---------- undo ----------
function pushUndo(label, snapshot = null) {
  state.undo.push({ label, cables: snapshot || structuredClone(state.cables), kindColors: { ...state.kindColors }, fileName: state.fileName });
  if (state.undo.length > UNDO_LIMIT) state.undo.shift();
  $("#undo").disabled = false;
}

function undo() {
  const snap = state.undo.pop();
  $("#undo").disabled = !state.undo.length;
  if (!snap) return;
  state.cables = snap.cables;
  state.kindColors = snap.kindColors;
  state.fileName = snap.fileName;
  $("#file-name").textContent = state.fileName || "or drop one anywhere";
  renderTable();
  saveJob();
  scheduleRefresh();
  toast(`Undid: ${snap.label}.`, { timeout: 4000 });
}

// ---------- the job, kept in this browser ----------
let jobTimer = null;
function saveJob() {
  clearTimeout(jobTimer);
  jobTimer = setTimeout(flushJob, 300);
}
function flushJob() {
  clearTimeout(jobTimer);
  if (!state.cables.length) { store.remove("job"); return; }
  store.set("job", { v: 1, cables: state.cables, kindColors: state.kindColors, fileName: state.fileName });
}
function restoreJob() {
  const job = store.get("job", null);
  if (!job || job.v !== 1 || !Array.isArray(job.cables)) return;
  state.kindColors = job.kindColors || {};
  state.fileName = job.fileName || "";
  for (const c of job.cables) addCable(c);
  if (state.fileName) $("#file-name").textContent = state.fileName;
}

// ---------- editing a row ----------
function editorFor(field, c) {
  if (field === "preset") {
    const sel = el("select");
    const opts = [["", `Auto: ${presetName(autoPreset(c))}`], [BASE, "Default"], ...state.presets.presets.map((p) => [p.id, p.name])];
    sel.replaceChildren(...opts.map(([v, t]) => el("option", { value: v, textContent: t })));
    sel.value = c.preset && (c.preset === BASE || presetById(c.preset)) ? c.preset : "";
    return sel;
  }
  const input = el("input", { type: field === "copies" ? "number" : "text", autocomplete: "off", spellcheck: false });
  if (field === "copies") Object.assign(input, { min: 1, max: 20, step: 1, inputMode: "numeric", value: c.copies ?? "", placeholder: String(effectiveSettings(effectivePreset(c)).copies ?? 1) });
  else input.value = c[field];
  if (["label", "src", "dst"].includes(field)) input.setAttribute("autocapitalize", "characters");
  if (field === "kind") input.setAttribute("list", "kinds");
  return input;
}

function startEdit(id, field = "label") {
  if (state.editingRow) commitEdit(false);
  const c = cableById(id);
  const tr = rowEl(id);
  if (!c || !tr) return;
  state.editingRow = { id, before: structuredClone(c) };
  state.selectedId = id;
  state.focusId = id;
  updateRowStates();
  tr.classList.add("editing");
  const name = c.label || "new cable";
  const labels = { label: "Label text", copies: "Copies", src: "From", dst: "To", kind: "Type", preset: "Preset", length: "Length", media: "Media" };
  for (const f of EDIT_FIELDS) {
    const td = $(`td[data-field="${f}"]`, tr);
    const input = editorFor(f, c);
    input.name = f;
    input.setAttribute("aria-label", `${labels[f]} for ${name}`);
    td.replaceChildren(input);
  }
  const target = $(`[name="${field}"]`, tr) || $('[name="label"]', tr);
  // From/To are hidden unless shown: edit the label instead
  (target.checkVisibility() ? target : $('[name="label"]', tr)).focus();
  if (target.select) target.select?.();
}

function onEditInput(e) {
  if (!state.editingRow) return;
  const tr = e.target.closest("tr.data");
  const c = cableById(Number(tr?.dataset.id));
  if (!c || c.id !== state.editingRow.id) return;
  const { name, value } = e.target;
  if (name === "copies") c.copies = value === "" ? null : Math.min(20, Math.max(1, Number(value)));
  else if (name === "label") {
    c.label = value;
    [c.src, c.dst] = splitLabel(value);
    $('[name="src"]', tr).value = c.src;
    $('[name="dst"]', tr).value = c.dst;
  } else if (name === "src" || name === "dst") {
    c[name] = value;
    c.label = c.dst ? `${c.src}-${c.dst}` : c.src;
    $('[name="label"]', tr).value = c.label;
  } else if (name in c) c[name] = value;
  if (name !== "preset" && name !== "copies") {
    const sel = $('[name="preset"]', tr);
    if (sel) sel.options[0].textContent = `Auto: ${presetName(autoPreset(c))}`;
  }
  saveJob();
  scheduleRefresh();
}

function commitEdit(refocus = true) {
  const ed = state.editingRow;
  if (!ed) return;
  state.editingRow = null;
  const c = cableById(ed.id);
  if (c && JSON.stringify(c) !== JSON.stringify(ed.before)) {
    pushUndo(`edit ${ed.before.label || "a cable"}`, state.cables.map((x) => (x.id === ed.id ? ed.before : structuredClone(x))));
    saveJob();
  }
  renderTable();
  if (refocus) focusRow(ed.id, { select: false });
  scheduleRefresh();
}

function cancelEdit() {
  const ed = state.editingRow;
  if (!ed) return;
  state.editingRow = null;
  const c = cableById(ed.id);
  if (c) Object.assign(c, ed.before);
  saveJob();
  renderTable();
  focusRow(ed.id, { select: false });
  scheduleRefresh();
}

// ---------- changing several cables ----------
function targets() {
  return state.marked.size ? [...state.marked].map(cableById).filter(Boolean) : [cableById(state.focusId)].filter(Boolean);
}

function setInclude(cables, value, label) {
  if (!cables.length) return;
  pushUndo(label);
  for (const c of cables) c.include = value;
  updateRowStates();
  for (const c of cables) { const box = rowEl(c.id)?.querySelector(".inc"); if (box) box.checked = value; }
  renderCount();
  saveJob();
  scheduleRefresh();
}

function removeCables(cables) {
  if (!cables.length) return;
  pushUndo(cables.length === 1 ? `remove ${cables[0].label || "a cable"}` : `remove ${cables.length} cables`);
  const gone = new Set(cables.map((c) => c.id));
  // move to the row after the last one removed, or the one before if that was the end
  const ids = $$("#cable-rows tr.data").map((tr) => Number(tr.dataset.id));
  const last = Math.max(...ids.map((id, i) => (gone.has(id) ? i : -1)));
  const after = ids.slice(last + 1).find((id) => !gone.has(id)) ?? ids.slice(0, Math.max(last, 0)).reverse().find((id) => !gone.has(id));
  state.cables = state.cables.filter((c) => !gone.has(c.id));
  for (const id of gone) state.marked.delete(id);
  if (gone.has(state.selectedId)) state.selectedId = after ?? null;
  state.focusId = after ?? null;
  renderTable();
  if (after != null) focusRow(after);
  saveJob();
  scheduleRefresh();
  toast(`Removed ${plural(cables.length, "cable")}.`, { action: { label: "Undo", fn: undo } });
}

// ---------- preview & plan ----------
let refreshTimer = null;
let refreshSeq = 0;
function scheduleRefresh() {
  if (state.mode !== "cables") return;
  clearTimeout(refreshTimer);
  $("#preview-strip").classList.add("updating");
  refreshTimer = setTimeout(refresh, 250);
}

function previewTarget() {
  return cableById(state.selectedId) || state.cables.find((c) => c.include && c.label.trim());
}

async function refresh() {
  const seq = ++refreshSeq;
  const cables = selectedCables();
  const scope = $("#print-scope").value || "all";
  const scoped = scope === "all" ? cables : selectedCables(scope);
  const strip = $("#preview-strip");
  const caption = $("#preview-caption");
  const view = state.view;
  strip.setAttribute("aria-busy", "true");

  let previewCables = [];
  if (view === "job") {
    previewCables = cables;
    caption.textContent = cables.length ? `Whole job: ${plural(cables.length, "cable")}, in print order` : "Nothing selected to print";
  } else {
    const c = previewTarget();
    if (c && c.label.trim()) {
      previewCables = [toApi(c)];
      caption.textContent = `${view === "actual" ? "1:1 (approx.) · " : ""}${c.label} · ${presetName(effectivePreset(c))}`;
    } else if (state.editing !== BASE) {
      caption.textContent = `Sample · no cables use ${presetName(state.editing)} yet`;
      previewCables = [{ label: "SAMPLE.PORT-DEVICE.PORT", src: "SAMPLE.PORT", dst: "DEVICE.PORT", kind: "", length: "", media: "", copies: null, preset: state.editing }];
    } else {
      caption.textContent = state.cables.length ? "Click a row to preview its label" : "Open a PDF to start";
    }
  }

  try {
    const body = (cs) => ({ cables: cs, presets: state.presets, fit_cables: cables });
    const empty = { labels: 0, tape_mm: 0, groups: [], mixed_tapes: false };
    const [prev, plan, scopePlan] = await Promise.all([
      previewCables.length ? api("/api/preview", body(previewCables)) : { labels: [] },
      cables.length ? api("/api/plan", body(cables)) : empty,
      scope !== "all" && scoped.length ? api("/api/plan", body(scoped)) : null,
    ]);
    if (seq !== refreshSeq) return; // a newer refresh is on its way
    strip.className = `preview-strip ${view}`;
    strip.classList.toggle("fit", isFitting(view));
    $("#preview-card").classList.toggle("job-view", view === "job");
    strip.replaceChildren(...prev.labels.map((l) => previewFigure(l)));
    if (view === "job") markCuts(strip, prev.labels);
    state.scopeCables = scoped.length;
    state.plan = plan;
    state.scopePlan = scope === "all" ? plan : (scopePlan || empty);
    renderPlan();
  } catch (err) {
    if (seq === refreshSeq) {
      strip.classList.remove("updating");
      caption.textContent = "Preview failed";
      $("#print-result").textContent = err.message;
      $("#print-result").classList.add("bad");
    }
  } finally {
    if (seq === refreshSeq) strip.removeAttribute("aria-busy");
  }
}

// Whole-job view: show where the tape gets fully cut (the job's end is always cut).
function markCuts(strip, labels) {
  const cut = state.presets.base.cut;
  [...strip.children].forEach((fig, i) => {
    const next = labels[i + 1];
    fig.classList.toggle("cut-after", !!next && (cut === "full" || (cut === "cable" && next.cable !== labels[i].cable)));
  });
}

/** "· cut into 12 strips" when the job is cut after each cable, else "". */
function stripsNote() {
  return state.presets.base.cut === "cable" && state.scopeCables > 1 ? `cut into ${state.scopeCables} strips` : "";
}

function previewFigure(l) {
  const fig = el("figure", { className: "preview-item" });
  const img = new Image();
  img.src = `data:image/png;base64,${l.png}`;
  const end = l.end ? ` (${l.end === "src" ? "from" : "to"} end)` : "";
  const what = l.cable || "the quick label";
  const count = l.count ?? 1;
  img.alt = `Label preview for ${what}${end}`;
  img.decoding = "async";
  // the image sits in a box that takes the label's turned shape; layoutPreview sizes both
  const zoom = el("button", { type: "button", className: "zoomable" }, el("span", { className: "turn" }, img));
  zoom.setAttribute("aria-label", `See ${what}${end} up close`);
  zoom.dataset.title = l.cable || $("#q-text").value.replace(/\n/g, " / ");
  // the label's details and notes live in the close-up; under the preview there's only the count
  zoom.dataset.info = [l.end ? (l.end === "src" ? "From end" : "To end") : "", l.preset_name, l.tape, l.length_mm ? `${l.length_mm} mm` : "",
    plural(count, "label"), ...(l.notes || []), ...(l.warnings || []).map((w) => `Cut off: ${w}`)].filter(Boolean).join(" · ");
  const n = el("p", { className: "count", textContent: `×${count}` });
  n.setAttribute("aria-label", `prints ${plural(count, "time")}`);
  fig.append(zoom, n);
  return fig;
}

function renderPlan() {
  if (state.mode !== "cables") return;
  const plan = state.plan;
  const scopeSel = $("#print-scope");
  const prev = scopeSel.value || "all";
  const groups = plan?.groups || [];
  const unprinted = state.cables.filter((c) => c.include && c.label.trim() && !c.printed).length;
  const anyPrinted = state.cables.some((c) => c.include && c.printed);
  const opts = [["all", `Everything selected (${plan?.labels || 0})`]];
  if (anyPrinted) opts.push(["unprinted", `Not printed yet (${plural(unprinted, "cable")})`]);
  if (groups.length > 1) opts.push(...groups.map((g) => [g.preset, `Only ${g.name} (${g.labels}, ${g.tape_name})`]));
  scopeSel.replaceChildren(...opts.map(([v, t]) => el("option", { value: v, textContent: t })));
  scopeSel.value = opts.some(([v]) => v === prev) ? prev : "all";
  if (scopeSel.value !== prev) { scheduleRefresh(); return; }

  const sp = state.scopePlan || plan;
  const n = sp?.labels || 0;
  const summary = $("#plan-summary");
  if (!n) {
    summary.replaceChildren("Nothing selected to print");
  } else {
    const tapes = [...new Set((sp.groups || []).map((g) => g.tape_name))].join(" + ");
    const cut = (sp.groups || []).reduce((k, g) => k + g.warnings, 0);
    summary.replaceChildren(`${plural(n, "label")} · ${tapes} · ${(sp.tape_mm / 1000).toFixed(2)} m`);
    if (stripsNote()) summary.append(` · ${stripsNote()}`);
    if (cut) summary.append(" · ", el("span", { className: "problem", textContent: `${cut} cut off` }));
    if (sp.mixed_tapes) summary.append(" · ", el("span", { className: "problem", textContent: "mixed tapes: print one preset at a time" }));
  }
  $("#print-btn").textContent = n ? `Print ${n}` : "Print";
}

// ---------- opening a PDF or Lucid CSV ----------
// page: one page (tab) of a Lucid CSV, or "" for all of them. Picking a page re-reads the same file.
async function uploadPdf(file, page = "") {
  if (!file) return;
  setMode("cables");
  const sameFile = file === state.lastFile;
  if (!sameFile && state.cables.length) {
    const yes = await ask({ title: "Replace the cable list?", body: `The ${plural(state.cables.length, "cable")} in the list now will be replaced by the ones in ${file.name}. You can undo this.`, ok: "Replace" });
    if (!yes) return;
  }
  state.lastFile = file;
  $("#file-name").textContent = `Reading ${file.name}…`;
  const fd = new FormData();
  fd.append("file", file);
  try {
    const res = await fetch(`/api/extract${page ? `?page=${encodeURIComponent(page)}` : ""}`, { method: "POST", body: fd });
    const data = await res.json();
    if (!res.ok) throw new Error(typeof data.detail === "string" ? data.detail : res.statusText);
    if (state.cables.length) pushUndo(`open ${file.name}`);
    state.cables = [];
    state.marked.clear();
    state.selectedId = null;
    state.focusId = null;
    state.kindColors = {};
    state.fileName = file.name;
    const addColor = (rgb, name) => {
      const [r, g, b] = rgb.replace(/[()]/g, "").split(",").map((v) => Math.round(Number(v) * 255));
      state.kindColors[name] = `rgb(${r} ${g} ${b})`;
    };
    for (const p of data.pages) for (const [rgb, name] of Object.entries(p.legend || {})) addColor(rgb, name);
    if (!Object.keys(state.kindColors).length) {
      for (const [rgb, name] of Object.entries(state.options.default_palette)) addColor(rgb, name);
    }
    data.cables.forEach(addCable);
    $("#file-name").textContent = file.name;
    renderTable();
    saveJob();
    const warn = data.cables.filter((c) => c.warnings.length).length;
    const lucid = data.source === "lucid_csv";
    showPagePicker(lucid ? data.pages : [], page);
    const legend = lucid
      ? `Lucid CSV${page ? `, page "${page}"` : data.pages.length > 1 ? `, all ${data.pages.length} pages` : ""}; cable types guessed from port names`
      : data.pages.some((p) => !p.used_default_palette) ? "read the drawing's color key" : "no color key found, used default colors";
    const byPreset = state.presets.presets
      .map((p) => [p.name, state.cables.filter((c) => effectivePreset(c) === p.id).length])
      .filter(([, n]) => n).map(([n, k]) => `${k} use ${n}`);
    toast(`Found ${plural(data.cables.length, "cable")} (${legend}). ${byPreset.length ? `${byPreset.join(", ")}. ` : ""}${warn ? `${warn} need a quick review.` : "Nothing flagged."}`,
      { kind: "success", title: file.name, action: warn ? { label: "Show them", fn: () => setOnlyWarnings(true) } : null });
    scheduleRefresh();
  } catch (err) {
    $("#file-name").textContent = state.fileName || "or drop one anywhere";
    toast(`Couldn't read ${file.name}: ${err.message}`, { kind: "error" });
  }
}

// A Lucid document with several pages (tabs) often repeats the same cables on each one; let the
// user read one page instead of all of them merged.
function showPagePicker(pages, current) {
  const pick = $("#page-pick");
  pick.hidden = pages.length < 2;
  if (pick.hidden) return;
  const opt = (value, text) => el("option", { value, textContent: text });
  $("#page-select").replaceChildren(opt("", "All pages"), ...pages.map((p) => opt(p.title, `${p.title} (${p.cables})`)));
  $("#page-select").value = current || "";
}

// ---------- CSV ----------
function download(blob, name) {
  const a = el("a", { href: URL.createObjectURL(blob), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function exportCsv() {
  const cols = ["include", "label", "src", "dst", "kind", "length", "media", "preset", "copies", "printed", "warnings"];
  const esc = (v) => {
    let s = Array.isArray(v) ? v.join("; ") : v == null ? "" : String(v);
    // A cell starting with = + - @ (or a tab/return) opens as a formula in Excel and Sheets:
    // a leading apostrophe makes it plain text.
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const rows = state.cables.map((c) => ({ ...c, preset: presetName(effectivePreset(c)) }));
  const lines = [cols.join(","), ...rows.map((c) => cols.map((k) => esc(c[k])).join(","))];
  download(new Blob([lines.join("\n")], { type: "text/csv" }), "cables.csv");
}

// ---------- printing ----------
const confirmAt = () => ({ labels: 20, metres: 1, ...store.get("confirmAt", {}) });

function showResult(msg, bad = false) {
  const r = $("#print-result");
  r.textContent = msg;
  r.classList.toggle("bad", bad);
}

function needTarget() {
  const target = $("#target").value.trim();
  if (target) { store.set("target", target); return target; }
  showResult("Enter the printer's IP address (or usb) first.", true);
  toast("Enter the printer's IP address (or usb) in the top bar first.", { kind: "error" });
  $("#target").focus();
  return "";
}

async function sendJob(path, body, what) {
  try {
    return await api(path, body);
  } catch (err) {
    if (err.reason === "tape_width") {
      const yes = await ask({ title: "Different tape loaded", body: `${err.message}\n\nPrint anyway? The text was laid out for the other width.`, ok: "Print anyway" });
      if (yes) return api(path, { ...body, check_printer: false });
      showResult(`Not printed: ${err.message}`, true);
      return null;
    }
    throw new Error(`${what}: ${err.message}`);
  }
}

async function doPrint(dryRun) {
  if (state.mode === "quick") return printQuick(dryRun);
  if (state.editingRow) commitEdit(false);
  const scope = $("#print-scope").value || "all";
  const cables = selectedCables(scope);
  if (!cables.length) { toast("Nothing selected to print. Tick Print on at least one cable.", { kind: "error" }); return; }
  const target = dryRun ? $("#target").value.trim() : needTarget();
  if (!dryRun && !target) return;
  const sp = state.scopePlan || state.plan;
  if (!dryRun && sp?.labels) {
    const lim = confirmAt();
    const m = sp.tape_mm / 1000;
    if (sp.labels > lim.labels || m > lim.metres) {
      const tapes = [...new Set(sp.groups.map((g) => g.tape_name))].join(" + ");
      const strips = stripsNote() ? `, ${stripsNote()}` : "";
      const yes = await ask({ title: `Print ${plural(sp.labels, "label")}?`, body: `About ${m.toFixed(2)} m of ${tapes}${strips}, to ${target}.`, ok: `Print ${sp.labels}` });
      if (!yes) return;
    }
  }
  const btn = $("#print-btn");
  btn.disabled = true;
  showResult(dryRun ? "Building the print job…" : `Sending to ${target}…`);
  try {
    const body = { cables, presets: state.presets, target, dry_run: dryRun, fit_cables: selectedCables() };
    if (dryRun) {
      const res = await api("/api/print", body, { raw: true });
      const blob = await res.blob();
      download(blob, "labels.bin");
      showResult(`Saved labels.bin (${blob.size.toLocaleString()} bytes). Send it later with: nc <printer-ip> 9100 < labels.bin`);
      return;
    }
    const r = await sendJob("/api/print", body, "Not printed");
    if (!r) return;
    const ids = new Set(state.cables.filter((c) => c.include && c.label.trim() && (scope === "all" || (scope === "unprinted" ? !c.printed : effectivePreset(c) === scope))).map((c) => c.id));
    for (const c of state.cables) if (ids.has(c.id)) c.printed = true;
    const msg = `Sent ${plural(r.labels, "label")} to ${target}, about ${(r.tape_mm / 1000).toFixed(2)} m.${r.printer_note ? ` ${r.printer_note}` : ""}`;
    showResult(msg);
    toast(msg, { kind: "success" });
    renderTable();
    saveJob();
    scheduleRefresh();
  } catch (err) {
    showResult(err.message, true);
    toast(err.message, { kind: "error" });
  } finally {
    btn.disabled = false;
  }
}

// ---------- quick label ----------
function quickSettings() {
  return { ...effectiveSettings($("#q-preset").value || BASE), ...state.quick.settings };
}

function renderQuickPresetOptions() {
  const sel = $("#q-preset");
  const cur = state.quick.preset || BASE;
  const opts = [[BASE, "Default"], ...state.presets.presets.map((p) => [p.id, p.name])];
  sel.replaceChildren(...opts.map(([v, t]) => el("option", { value: v, textContent: t })));
  sel.value = opts.some(([v]) => v === cur) ? cur : BASE;
}

function saveQuickState() {
  state.quick.text = $("#q-text").value;
  state.quick.preset = $("#q-preset").value;
  state.quick.copies = Math.max(1, Number($("#q-copies").value) || 1);
  store.set("quick", state.quick);
}

let quickTimer = null;
let quickSeq = 0;
function scheduleQuick() {
  saveQuickState();
  clearTimeout(quickTimer);
  $("#q-preview").classList.add("updating");
  quickTimer = setTimeout(refreshQuick, 200);
}

async function refreshQuick() {
  const seq = ++quickSeq;
  const text = $("#q-text").value;
  const box = $("#q-preview");
  const copies = state.quick.copies;
  if (!text.trim()) {
    box.replaceChildren();
    box.classList.remove("updating");
    $("#q-caption").textContent = "Type something to see it";
    state.quickInfo = null;
    renderQuickBar();
    return;
  }
  try {
    const r = await api("/api/quick/preview", { text, settings: quickSettings(), presets: state.presets });
    if (seq !== quickSeq) return;
    box.replaceChildren(previewFigure({ ...r, cable: undefined, count: state.quick.copies }));
    $("img", box).alt = `Preview of the quick label: ${text.replace(/\n/g, " / ")}`;
    $("#q-caption").textContent = `${r.tape} · ${r.length_mm} mm per label`;
    state.quickInfo = { ...r, copies };
  } catch (err) {
    if (seq !== quickSeq) return;
    box.replaceChildren();
    $("#q-caption").textContent = "Preview failed";
    showResult(err.message, true);
    state.quickInfo = null;
  } finally {
    if (seq === quickSeq) box.classList.remove("updating");
  }
  renderQuickBar();
}

function renderQuickBar() {
  if (state.mode !== "quick") return;
  const q = state.quickInfo;
  const summary = $("#plan-summary");
  if (!q) { summary.replaceChildren("Type a label to print"); $("#print-btn").textContent = "Print"; return; }
  summary.replaceChildren(`${plural(q.copies, "label")} · ${q.tape} · ${((q.length_mm * q.copies) / 1000).toFixed(2)} m`);
  if (q.warnings.length) summary.append(" · ", el("span", { className: "problem", textContent: "cut off" }));
  $("#print-btn").textContent = `Print ${q.copies}`;
}

async function printQuick(dryRun) {
  const text = $("#q-text").value;
  if (!text.trim()) { toast("Type the label text first.", { kind: "error" }); $("#q-text").focus(); return; }
  const target = dryRun ? $("#target").value.trim() : needTarget();
  if (!dryRun && !target) return;
  const copies = state.quick.copies;
  const btn = $("#print-btn");
  btn.disabled = true;
  showResult(dryRun ? "Building the print job…" : `Sending to ${target}…`);
  try {
    const body = { text, settings: quickSettings(), copies, presets: state.presets, target, dry_run: dryRun };
    if (dryRun) {
      const res = await api("/api/quick/print", body, { raw: true });
      const blob = await res.blob();
      download(blob, "quick-label.bin");
      showResult(`Saved quick-label.bin (${blob.size.toLocaleString()} bytes).`);
      return;
    }
    const r = await sendJob("/api/quick/print", body, "Not printed");
    if (!r) return;
    const msg = `Sent ${plural(r.labels, "label")} to ${target}.${r.printer_note ? ` ${r.printer_note}` : ""}`;
    showResult(msg);
    toast(msg, { kind: "success" });
  } catch (err) {
    showResult(err.message, true);
    toast(err.message, { kind: "error" });
  } finally {
    btn.disabled = false;
  }
}

// ---------- the big preview on the left ----------
// Docked on the left (Label view) and in Quick label, each label is scaled to the space it has,
// so the whole label shows without scrolling. CSS gives that space; this sizes the image in it.
const wideLayout = matchMedia("(min-width: 961px)");
const isDocked = () => !!$("#preview-card").closest("#preview-dock-slot");
const isFitting = (view = state.view) => view === "label" && isDocked();

// Size every preview image for its view, turned by Rotate 90°: the .turn box takes the turned
// shape so the layout around it is right, and the image is turned inside it.
//   fit: as big as fits the label's area (docked on the left, and Quick label), up to 4×
//   job: the tape's width shown 4.5rem tall, like the strip that comes out
//   actual: about 1:1 on screen
//   label: the preview's own size, narrowed to fit the column and at most 22rem tall
function layoutPreview(strip) {
  const mode = strip.classList.contains("fit") && wideLayout.matches ? "fit"
    : strip.classList.contains("job") ? "job" : strip.classList.contains("actual") ? "actual" : "label";
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const turns = state.previewTurns;
  const sideways = turns % 2 === 1;
  for (const b of $$(".zoomable", strip)) {
    const img = $("img", b);
    const box = $(".turn", b);
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (!w || !h) continue;
    const [bw, bh] = sideways ? [h, w] : [w, h];
    let k;
    if (mode === "fit") {
      const { clientWidth: W, clientHeight: H } = b;
      if (!W || !H) continue;
      k = Math.min(W / bw, H / bh, 4);
    } else if (mode === "job") k = (4.5 * rem) / h;
    else if (mode === "actual") k = CSS_PX_PER_PREVIEW_PX;
    else k = Math.min(1, (b.parentElement.clientWidth || bw) / bw, (22 * rem) / bh);
    box.style.width = `${bw * k}px`;
    box.style.height = `${bh * k}px`;
    img.style.width = `${w * k}px`;
    img.style.height = `${h * k}px`;
    img.style.rotate = `${turns * 90}deg`;
  }
}
const fitBigPreview = layoutPreview;

function turnPreview() {
  state.previewTurns += 1; // keeps counting up so each turn goes clockwise
  store.set("previewTurns", state.previewTurns % 4);
  for (const strip of [$("#preview-strip"), $("#q-preview")]) {
    strip.classList.add("turning");
    layoutPreview(strip);
    setTimeout(() => strip.classList.remove("turning"), 350);
  }
  announce(`Preview turned to ${(state.previewTurns % 4) * 90} degrees`);
}

function wireFit() {
  const strips = [$("#preview-strip"), $("#q-preview")];
  const ro = new ResizeObserver((entries) => { for (const e of entries) fitBigPreview(e.target); });
  for (const s of strips) {
    ro.observe(s);
    // images arrive as data: URLs and decode a moment after they're added
    s.addEventListener("load", () => fitBigPreview(s), true);
  }
  wideLayout.addEventListener("change", () => strips.forEach(fitBigPreview));
  for (const b of $$(".preview-turn")) b.addEventListener("click", turnPreview);
}

// ---------- the zoomed label ----------
// Click a preview label: it grows into the middle of the window over a darkened page (a view
// transition from the preview image to the dialog's image), tilts a little toward the pointer,
// and can be turned a quarter at a time.
const zoom = { source: null, turns: 0 };
const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const canMorph = () => typeof document.startViewTransition === "function" && !reducedMotion();

function fitZoom() {
  const img = $("#zoom-img");
  const box = $("#zoom-tilt");
  const stage = $("#zoom-stage").getBoundingClientRect();
  const w = img.naturalWidth || 1;
  const h = img.naturalHeight || 1;
  const sideways = zoom.turns % 2 === 1;
  const [bw, bh] = sideways ? [h, w] : [w, h];
  // leave room around it: a tilted label pokes out past its box
  const k = Math.min((stage.width * 0.8) / bw, (stage.height * 0.8) / bh, 5);
  img.style.width = `${w * k}px`;
  img.style.height = `${h * k}px`;
  img.style.rotate = `${zoom.turns * 90}deg`;
  box.style.width = `${bw * k}px`;
  box.style.height = `${bh * k}px`;
}

// The tilt is set up once and kept: vanilla-tilt 1.8.1's destroy() doesn't cancel the reset it
// schedules when the pointer leaves, so tearing it down on close can throw a frame later.
function startTilt() {
  const box = $("#zoom-tilt");
  const wanted = !reducedMotion() && matchMedia("(hover: hover)").matches && !!window.VanillaTilt;
  if (wanted && !box.vanillaTilt) {
    window.VanillaTilt.init(box, { max: 6, perspective: 2400, speed: 500, scale: 1, glare: false, gyroscope: false, reset: true });
  } else if (!wanted && box.vanillaTilt) {
    box.vanillaTilt.destroy(); // only when reduced motion was turned on since; the pointer isn't on it now
  }
}

// lay the label flat again (before the close animation takes its snapshot)
function stopTilt() {
  const box = $("#zoom-tilt");
  const tilt = box.vanillaTilt;
  if (tilt?.updateCall) cancelAnimationFrame(tilt.updateCall);
  box.style.transition = "";
  box.style.transform = "";
}

async function openZoom(button) {
  const d = $("#zoom");
  const src = $("img", button);
  const img = $("#zoom-img");
  zoom.source = button;
  zoom.turns = state.previewTurns; // open the way the preview is turned
  img.src = src.src;
  img.alt = src.alt;
  $("#zoom-title").textContent = button.dataset.title || "Label";
  $("#zoom-info").textContent = button.dataset.info || "";
  $("#zoom-status").textContent = "";
  try { await img.decode(); } catch { /* shown anyway */ }
  const show = () => { d.showModal(); fitZoom(); };
  if (!canMorph()) { show(); startTilt(); return; }
  src.style.viewTransitionName = "zoom-label";
  const t = document.startViewTransition(() => {
    src.style.viewTransitionName = "";
    img.style.viewTransitionName = "zoom-label";
    show();
  });
  t.finished.finally(() => { img.style.viewTransitionName = ""; startTilt(); });
}

function closeZoom() {
  const d = $("#zoom");
  if (!d.open) return;
  stopTilt();
  const img = $("#zoom-img");
  const src = zoom.source?.isConnected ? $("img", zoom.source) : null;
  if (!src || !canMorph()) { d.close(); return; }
  img.style.viewTransitionName = "zoom-label";
  const t = document.startViewTransition(() => {
    img.style.viewTransitionName = "";
    d.close();
    src.style.viewTransitionName = "zoom-label";
  });
  t.finished.finally(() => { src.style.viewTransitionName = ""; });
}

function wireZoom() {
  const d = $("#zoom");
  for (const strip of [$("#preview-strip"), $("#q-preview")]) {
    strip.addEventListener("click", (e) => { const b = e.target.closest(".zoomable"); if (b) openZoom(b); });
  }
  $("#zoom-close").addEventListener("click", closeZoom);
  $("#zoom-rotate").addEventListener("click", () => {
    zoom.turns += 1; // keeps counting up so the turn always goes clockwise
    fitZoom();
    $("#zoom-status").textContent = `Turned to ${(zoom.turns % 4) * 90} degrees`;
  });
  // clicking the darkened area around the label closes it, like the backdrop of a smaller dialog
  d.addEventListener("click", (e) => { if (e.target === d || e.target === $("#zoom-stage")) closeZoom(); });
  // Escape: animate the way back instead of closing at once
  d.addEventListener("cancel", (e) => { e.preventDefault(); closeZoom(); });
  d.addEventListener("close", () => {
    stopTilt();
    const b = zoom.source;
    if (b?.isConnected && !$("#ask").open) b.focus({ focusVisible: false });
  });
  addEventListener("resize", () => { if (d.open) fitZoom(); });
}

// ---------- modes and the moving parts ----------
function setMode(mode) {
  if (state.editingRow) commitEdit(false);
  state.mode = mode;
  document.body.dataset.mode = mode;
  for (const b of $$(".modes button")) b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
  $("#cables-mode").hidden = mode !== "cables";
  $("#quick-mode").hidden = mode !== "quick";
  store.set("mode", mode);
  const panel = $("#settings-panel");
  (mode === "quick" ? $("#q-side") : $("#settings-home")).append(panel);
  if (mode === "quick") writeSettings(quickSettings());
  else writeSettings(effectiveSettings(state.editing));
  markOverrides();
  const sel = $('[role="tab"][aria-selected="true"]', $("#settings-tabs"));
  if (!sel?.checkVisibility()) selectTab($("#tab-layout"));
  showResult("");
  if (mode === "quick") { renderQuickBar(); refreshQuick(); } else { renderPlan(); scheduleRefresh(); }
}

function dockPreview(where) {
  const card = $("#preview-card");
  const left = where === "left";
  if (left) $("#preview-dock-slot").append(card);
  else $("#side").prepend(card);
  const btn = $("#preview-dock");
  btn.setAttribute("aria-pressed", String(left));
  $(".lbl", btn).textContent = left ? "Back to the side" : "Big, on the left";
  store.set("previewDock", left ? "left" : "side");
  const strip = $("#preview-strip");
  strip.classList.toggle("fit", isFitting());
  fitBigPreview(strip);
  updateDockDirection();
}

// Which way will the preview move if the button is pressed? Drives the ripple's direction.
function updateDockDirection() {
  const btn = $("#preview-dock");
  const left = btn.getAttribute("aria-pressed") === "true";
  const from = $("#preview-card").getBoundingClientRect();
  const to = (left ? $("#side") : $("#left-col")).getBoundingClientRect();
  const dx = (to.left + to.width / 2) - (from.left + from.width / 2);
  const dy = (to.top + to.height / 2) - (from.top + from.height / 2);
  btn.dataset.direction = Math.abs(dx) >= Math.abs(dy) ? (dx < 0 ? "left" : "right") : (dy < 0 ? "up" : "down");
}

function setOnlyWarnings(on) {
  state.onlyWarnings = on;
  $("#only-warnings").setAttribute("aria-pressed", String(on));
  setMode("cables");
  renderTable();
}

function sortBy(th) {
  const key = th.dataset.sort;
  const dir = state.sort.key === key && state.sort.dir === "ascending" ? "descending" : "ascending";
  state.sort = { key, dir };
  for (const h of $$("#cable-table thead th")) h.removeAttribute("aria-sort");
  th.setAttribute("aria-sort", dir);
  renderTable();
  $("#sort-status").textContent = `Sorted by ${th.textContent.trim()}, ${dir}`;
}

// ---------- the More menu ----------
function initMenu() {
  const trigger = $("#more-trigger");
  const menu = $("#more-menu");
  const items = () => $$('[role="menuitem"]', menu).filter((b) => b.checkVisibility());
  let viaKeyboard = false;
  if (!("commandForElement" in HTMLButtonElement.prototype)) {
    trigger.addEventListener("click", () => menu.togglePopover({ source: trigger }));
  }
  trigger.addEventListener("pointerdown", () => { viaKeyboard = false; });
  trigger.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") viaKeyboard = true;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      viaKeyboard = true;
      if (menu.matches(":popover-open")) items()[e.key === "ArrowDown" ? 0 : items().length - 1]?.focus();
      else trigger.click();
    }
  });
  menu.addEventListener("toggle", (e) => {
    const open = e.newState === "open";
    trigger.setAttribute("aria-expanded", String(open));
    if (open && viaKeyboard) items()[0]?.focus();
  });
  menu.addEventListener("keydown", (e) => {
    const list = items();
    const i = list.indexOf(document.activeElement);
    const go = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: list.length - 1 }[e.key];
    if (go !== undefined) { e.preventDefault(); list[(go + list.length) % list.length].focus(); }
    if (e.key === "Tab") menu.hidePopover();
  });
  menu.addEventListener("pointermove", (e) => { const b = e.target.closest('[role="menuitem"]'); if (b && b !== document.activeElement) b.focus({ focusVisible: false }); });
  menu.addEventListener("click", (e) => {
    const b = e.target.closest('[role="menuitem"]');
    if (!b) return;
    menu.hidePopover();
    trigger.focus({ focusVisible: false });
    if (b.id === "download-bin") doPrint(true);
    if (b.id === "export-csv") exportCsv();
  });
}

// ---------- start ----------
async function init() {
  const [opts, presets] = await Promise.all([
    fetch("/api/options").then((r) => r.json()),
    fetch("/api/presets").then((r) => r.json()),
  ]);
  state.options = opts;
  state.presets = presets;
  document.body.append(srLive);

  const option = (v, t, extra = {}) => el("option", { value: v, textContent: t, ...extra });
  const fill = (sel, list) => $(sel).replaceChildren(...list);
  fill("#tape", opts.tapes.map((t) => option(t.key, t.name)));
  fill("#font", fontOptions(opts));
  fill("#label_type", opts.label_types.map((t) => option(t.key, t.available ? t.name : `${t.name} (not yet)`, { disabled: !t.available })));
  fill("#size_mode", opts.size_modes.map((t) => option(t.key, t.name)));
  fill("#overflow", opts.overflow.map((t) => option(t.key, t.name)));
  fill("#rotate", opts.rotations.map((t) => option(t.key, t.name)));
  fill("#print_text", opts.print_text.map((t) => option(t.key, t.name)));
  $("#target").value = store.get("target", "");
  const lim = confirmAt();
  $("#confirm-labels").value = lim.labels;
  $("#confirm-metres").value = lim.metres;

  state.quick = { ...state.quick, ...store.get("quick", {}) };
  if (!state.quick.settings) state.quick.settings = {};
  renderQuickPresetOptions();
  $("#q-text").value = state.quick.text || "";
  $("#q-copies").value = state.quick.copies || 1;

  restoreJob();
  state.previewTurns = Number(store.get("previewTurns", 0)) % 4 || 0;
  const tab = document.getElementById(store.get("tab", "tab-layout"));
  selectTab(tab?.getAttribute("role") === "tab" ? tab : $("#tab-layout"));
  selectEditing(BASE);
  renderTable();
  if (state.cables.length) toast(`Picked up where you left off: ${plural(state.cables.length, "cable")}${state.fileName ? ` from ${state.fileName}` : ""}.`, { timeout: 5000 });

  wireUpload();
  wirePresets();
  wireTable();
  wireSettings();
  wirePrinting();
  wireQuick();
  initMenu();
  wireShortcuts();
  wireZoom();
  wireFit();

  const dock = store.get("previewDock", "side");
  dockPreview(dock === "left" || dock === "cables" ? "left" : "side");
  for (const b of $$(".modes button")) b.addEventListener("click", () => setMode(b.dataset.mode));
  setMode(store.get("mode", "cables") === "quick" ? "quick" : "cables");
  addEventListener("pagehide", flushJob);
}

// Font menu: two groups (monospaced, then the rest), each font named "Family Weight".
function fontOptions(opts) {
  const menu = opts.font_menu || opts.fonts.map((f) => ({ file: f, family: f.replace(/\.(ttf|otf|pfb|pfa)$/i, ""), style: "", mono: false }));
  return [["Monospaced", true], ["Proportional", false]].map(([label, mono]) =>
    el("optgroup", { label }, ...menu.filter((m) => !!m.mono === mono).map((m) => el("option", { value: m.file, textContent: `${m.family} ${m.style}`.trim() }))))
    .filter((g) => g.children.length);
}

function wireUpload() {
  $("#open-pdf").addEventListener("click", () => $("#pdf").click());
  $("#pdf").addEventListener("change", (e) => { uploadPdf(e.target.files[0]); e.target.value = ""; });
  $("#page-select").addEventListener("change", (e) => uploadPdf(state.lastFile, e.target.value));
  const hasFile = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
  document.addEventListener("dragover", (e) => { if (hasFile(e)) { e.preventDefault(); document.body.classList.add("dragging"); } });
  document.addEventListener("dragleave", (e) => { if (!e.relatedTarget) document.body.classList.remove("dragging"); });
  document.addEventListener("drop", (e) => {
    document.body.classList.remove("dragging");
    if (!hasFile(e)) return;
    e.preventDefault();
    uploadPdf(e.dataTransfer.files[0]);
  });
}

function wirePresets() {
  $("#preset-tabs").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.id !== "add-preset") { selectEditing(b.dataset.preset); return; }
    let n = state.presets.presets.length + 1;
    while (presetById(`preset-${n}`)) n++;
    state.presets.presets.push({ id: `preset-${n}`, name: `Preset ${n}`, match: [], overrides: {} });
    savePresets();
    selectEditing(`preset-${n}`);
    $("#preset-name").select();
    renderTable();
  });
  let presetTableTimer = null;
  const presetChanged = () => { savePresets(); scheduleRefresh(); clearTimeout(presetTableTimer); presetTableTimer = setTimeout(renderTable, 300); };
  $("#preset-name").addEventListener("input", (e) => { presetById(state.editing).name = e.target.value; presetChanged(); });
  $("#preset-match").addEventListener("input", (e) => {
    presetById(state.editing).match = e.target.value.split(",").map((m) => m.trim()).filter(Boolean);
    presetChanged();
  });
  $("#override-list").addEventListener("click", (e) => {
    const key = e.target.closest("button[data-clear]")?.dataset.clear;
    if (!key) return;
    delete presetById(state.editing).overrides[key];
    writeSettings(effectiveSettings(state.editing));
    renderPresetMeta();
    markOverrides();
    savePresets();
    scheduleRefresh();
  });
  $("#delete-preset").addEventListener("click", async () => {
    const p = presetById(state.editing);
    const yes = await ask({ title: `Delete ${p.name}?`, body: "Cables using it go back to Default or another matching preset.", ok: "Delete", danger: true });
    if (!yes) return;
    state.presets.presets = state.presets.presets.filter((x) => x !== p);
    for (const c of state.cables) if (c.preset === p.id) c.preset = "";
    savePresets();
    selectEditing(BASE);
    renderTable();
    saveJob();
  });
}

function wireTable() {
  const tbody = $("#cable-rows");
  tbody.addEventListener("input", onEditInput);
  tbody.addEventListener("change", (e) => { if (e.target.name === "preset") onEditInput(e); });
  tbody.addEventListener("focusout", (e) => {
    const tr = e.target.closest("tr.editing");
    if (!tr) return;
    setTimeout(() => { if (state.editingRow && !tr.contains(document.activeElement)) commitEdit(false); }, 0);
  });

  tbody.addEventListener("click", (e) => {
    const tr = e.target.closest("tr.data");
    if (!tr || tr.classList.contains("editing")) return;
    const id = Number(tr.dataset.id);
    if (e.target.matches(".inc")) {
      const c = cableById(id);
      setInclude([c], e.target.checked, `${e.target.checked ? "print" : "skip"} ${c.label || "a cable"}`);
      focusRow(id);
      return;
    }
    if (e.shiftKey) { markRange(state.anchorId ?? state.focusId ?? id, id); }
    else if (e.metaKey || e.ctrlKey) { if (state.marked.has(id)) state.marked.delete(id); else state.marked.add(id); state.anchorId = id; }
    else { if (state.marked.size) state.marked.clear(); state.anchorId = id; }
    focusRow(id);
    renderBulkbar();
  });
  tbody.addEventListener("dblclick", (e) => {
    const tr = e.target.closest("tr.data");
    if (!tr || tr.classList.contains("editing") || e.target.matches(".inc")) return;
    startEdit(Number(tr.dataset.id), e.target.closest("td")?.dataset.field);
  });
  tbody.addEventListener("focusin", (e) => {
    const tr = e.target.closest("tr.data");
    if (tr && e.target === tr && Number(tr.dataset.id) !== state.focusId) focusRow(Number(tr.dataset.id));
  });

  tbody.addEventListener("keydown", (e) => {
    const tr = e.target.closest("tr.data");
    if (!tr) return;
    const id = Number(tr.dataset.id);
    if (tr.classList.contains("editing")) {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cancelEdit(); }
      else if (e.key === "Enter" && e.target.tagName !== "SELECT") { e.preventDefault(); commitEdit(true); }
      return;
    }
    if (e.target !== tr) return;
    const ids = $$("#cable-rows tr.data").map((r) => Number(r.dataset.id));
    const i = ids.indexOf(id);
    const move = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: ids.length - 1, PageDown: i + 10, PageUp: i - 10 }[e.key];
    if (move !== undefined) {
      e.preventDefault();
      const to = ids[Math.max(0, Math.min(ids.length - 1, move))];
      if (e.shiftKey) { state.marked.add(id); markRange(state.anchorId ?? id, to); renderBulkbar(); }
      else state.anchorId = to;
      focusRow(to);
    } else if (e.key === " ") {
      e.preventDefault();
      const cs = state.marked.has(id) ? targets() : [cableById(id)];
      const value = !cableById(id).include;
      setInclude(cs, value, `${value ? "print" : "skip"} ${cs.length === 1 ? cs[0].label || "a cable" : plural(cs.length, "cable")}`);
    } else if (e.key === "Enter" || e.key === "F2") {
      e.preventDefault();
      startEdit(id);
    } else if (e.key === "x" || e.key === "X") {
      if (state.marked.has(id)) state.marked.delete(id); else state.marked.add(id);
      state.anchorId = id;
      updateRowStates();
      renderBulkbar();
    } else if (e.key === "Escape" && state.marked.size) {
      state.marked.clear();
      updateRowStates();
      renderBulkbar();
    } else if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      removeCables(state.marked.has(id) ? targets() : [cableById(id)]);
    }
  });

  $("#cable-table thead").addEventListener("click", (e) => {
    const th = e.target.closest("th[data-sort]");
    if (th && e.target.closest("button")) sortBy(th);
  });

  $("#filter").addEventListener("input", renderTable);
  $("#only-warnings").addEventListener("click", () => setOnlyWarnings(!state.onlyWarnings));
  $("#review-count").addEventListener("click", () => setOnlyWarnings(true));
  $("#group-presets").addEventListener("click", (e) => {
    state.group = !state.group;
    e.currentTarget.setAttribute("aria-pressed", String(state.group));
    renderTable();
  });
  $("#show-ends").addEventListener("click", (e) => {
    const on = e.currentTarget.getAttribute("aria-pressed") !== "true";
    e.currentTarget.setAttribute("aria-pressed", String(on));
    $("#cable-table").classList.toggle("hide-ends", !on);
    store.set("showEnds", on);
  });
  if (store.get("showEnds", false)) $("#show-ends").click();

  const addBlank = () => {
    pushUndo("add a cable");
    const c = addCable({ label: "" });
    $("#filter").value = "";
    state.onlyWarnings = false;
    $("#only-warnings").setAttribute("aria-pressed", "false");
    state.focusId = c.id;
    renderTable();
    startEdit(c.id);
  };
  $("#add-row").addEventListener("click", addBlank);
  $("#start-blank").addEventListener("click", addBlank);
  $("#undo").addEventListener("click", undo);
  $("#clear-job").addEventListener("click", async () => {
    if (!state.cables.length) return;
    const yes = await ask({ title: "Clear the job?", body: `Removes all ${plural(state.cables.length, "cable")} from the list and from this browser. You can undo this.`, ok: "Clear", danger: true });
    if (!yes) return;
    pushUndo("clear the job");
    state.cables = [];
    state.marked.clear();
    state.selectedId = state.focusId = null;
    state.fileName = "";
    state.lastFile = null;
    showPagePicker([]);
    $("#file-name").textContent = "or drop one anywhere";
    renderTable();
    flushJob();
    scheduleRefresh();
  });

  // bulk bar
  $("#bulk-apply").addEventListener("click", () => {
    const cs = targets();
    const preset = $("#bulk-preset").value;
    const copies = $("#bulk-copies").value;
    if (preset === "keep" && copies === "") { toast("Pick a preset or type a number of copies first."); return; }
    pushUndo(`change ${plural(cs.length, "cable")}`);
    for (const c of cs) {
      if (preset !== "keep") c.preset = preset;
      if (copies !== "") c.copies = Math.min(20, Math.max(1, Number(copies)));
    }
    $("#bulk-copies").value = "";
    renderTable();
    saveJob();
    scheduleRefresh();
    toast(`Changed ${plural(cs.length, "cable")}.`, { action: { label: "Undo", fn: undo } });
  });
  $("#bulk-skip").addEventListener("click", () => setInclude(targets(), false, `skip ${plural(targets().length, "cable")}`));
  $("#bulk-include").addEventListener("click", () => setInclude(targets(), true, `print ${plural(targets().length, "cable")}`));
  $("#bulk-remove").addEventListener("click", () => removeCables(targets()));
  $("#bulk-clear").addEventListener("click", () => { state.marked.clear(); updateRowStates(); renderBulkbar(); });

  // Edge fades on the cable table: CSS drives them with scroll-driven animations where supported;
  // otherwise mark which edges have more content and let the .more-* classes show the fades.
  if (!CSS.supports("animation-timeline", "scroll()")) {
    const wrap = $("#table-wrap");
    const update = () => {
      const { scrollLeft: x, scrollTop: y, scrollWidth: w, scrollHeight: h, clientWidth: cw, clientHeight: ch } = wrap;
      wrap.classList.toggle("more-l", x > 1);
      wrap.classList.toggle("more-r", x + cw < w - 1);
      wrap.classList.toggle("more-b", y + ch < h - 1);
    };
    wrap.addEventListener("scroll", update, { passive: true });
    new ResizeObserver(update).observe(wrap);
    new MutationObserver(update).observe(wrap, { childList: true, subtree: true });
  }
}

function wireSettings() {
  const form = settingsForm();
  form.addEventListener("input", onSettingsChanged);
  form.addEventListener("change", onSettingsChanged);
  form.addEventListener("submit", (e) => e.preventDefault());
  const tabs = $("#settings-tabs");
  tabs.addEventListener("click", (e) => { const t = e.target.closest('[role="tab"]'); if (t) selectTab(t); });
  tabs.addEventListener("keydown", (e) => {
    const list = visibleTabs();
    const i = list.indexOf(document.activeElement);
    const go = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: list.length - 1 }[e.key];
    if (go === undefined) return;
    e.preventDefault();
    selectTab(list[(go + list.length) % list.length], true);
  });
  // find-in-page can open a hidden panel: select its tab to match
  for (const p of $$('[role="tabpanel"]', form)) p.addEventListener("beforematch", () => selectTab($(`[data-panel="${p.id}"]`)));

  $("#reset-settings").addEventListener("click", async () => {
    if (state.editing === BASE) {
      const yes = await ask({ title: "Reset Default?", body: "Default goes back to the factory settings. Other presets keep their changes.", ok: "Reset", danger: true });
      if (!yes) return;
      const keep = Object.fromEntries(state.options.job_level.map((k) => [k, state.presets.base[k]]));
      state.presets.base = { ...state.options.defaults, ...keep };
    } else {
      presetById(state.editing).overrides = {};
    }
    selectEditing(state.editing);
    savePresets();
    renderTable();
  });
  const saveLimits = () => store.set("confirmAt", {
    labels: Math.max(1, Number($("#confirm-labels").value) || 20),
    metres: Math.max(0.1, Number($("#confirm-metres").value) || 1),
  });
  $("#confirm-labels").addEventListener("change", saveLimits);
  $("#confirm-metres").addEventListener("change", saveLimits);

  // preview views and placement
  for (const b of $$("#preview-card .seg button")) {
    b.addEventListener("click", () => {
      state.view = b.dataset.view;
      for (const x of $$("#preview-card .seg button")) x.setAttribute("aria-pressed", String(x === b));
      scheduleRefresh();
    });
  }
  const dockBtn = $("#preview-dock");
  dockBtn.replaceChildren(el("span", { className: "lbl" }), el("span", { className: "ring2", ariaHidden: "true" }));
  $(".ring2", dockBtn).setAttribute("aria-hidden", "true");
  dockBtn.addEventListener("click", () => dockPreview(dockBtn.getAttribute("aria-pressed") === "true" ? "side" : "left"));
  for (const ev of ["pointerenter", "focus"]) dockBtn.addEventListener(ev, updateDockDirection);
}

function wirePrinting() {
  $("#print-scope").addEventListener("change", scheduleRefresh);
  $("#print-btn").addEventListener("click", () => doPrint(false));
  const light = $("#printer-light");
  const result = $("#target-result");
  $("#target").addEventListener("input", () => { light.dataset.state = "unknown"; result.textContent = "Not tested"; });
  $("#target").addEventListener("change", (e) => store.set("target", e.target.value.trim()));
  $("#check-target").addEventListener("click", async () => {
    const btn = $("#check-target");
    const target = $("#target").value.trim();
    if (!target) { light.dataset.state = "bad"; result.textContent = "Enter the printer's IP address first"; $("#target").focus(); return; }
    btn.disabled = true;
    light.dataset.state = "busy";
    result.textContent = `Checking ${target}…`;
    try {
      const r = await api("/api/check", { target });
      light.dataset.state = r.ok ? "ok" : "bad";
      result.textContent = r.message;
      if (r.ok) store.set("target", target);
      if (!r.ok) toast(r.message, { kind: "error", title: "Printer" });
    } catch (err) {
      light.dataset.state = "bad";
      result.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });
}

function wireQuick() {
  $("#q-text").addEventListener("input", scheduleQuick);
  $("#q-copies").addEventListener("input", scheduleQuick);
  $("#q-preset").addEventListener("change", () => {
    state.quick.preset = $("#q-preset").value;
    state.quick.settings = pick(effectiveSettings(state.quick.preset), QUICK_FIELDS);
    writeSettings(quickSettings());
    scheduleQuick();
  });
  $("#q-reset").addEventListener("click", () => $("#q-preset").dispatchEvent(new Event("change")));
  $("#q-save").addEventListener("click", async () => {
    const name = await ask({ title: "Save as a preset", body: "Saves these settings so cables can use them too.", ok: "Save", input: { label: "Preset name", value: "Quick label" } });
    if (!name) return;
    const eff = quickSettings();
    const overrides = {};
    for (const [k, v] of Object.entries(eff)) {
      if (!isJobLevel(k) && k in state.presets.base && !same(v, state.presets.base[k])) overrides[k] = v;
    }
    let n = state.presets.presets.length + 1;
    while (presetById(`preset-${n}`)) n++;
    const id = `preset-${n}`;
    state.presets.presets.push({ id, name, match: [], overrides });
    state.quick.preset = id;
    savePresets();
    renderPresetTabs();
    $("#q-preset").value = id;
    saveQuickState();
    toast(`Saved the "${name}" preset. Pick it for cables in the table, or give it match prefixes.`, { kind: "success" });
  });
}

function wireShortcuts() {
  document.addEventListener("keydown", (e) => {
    if ($("#ask").open || $("#zoom").open) return;
    const mod = e.metaKey || e.ctrlKey;
    const typing = e.target.closest("input, textarea, select, [contenteditable]");
    if (mod && !e.altKey && e.key.toLowerCase() === "p") { e.preventDefault(); doPrint(false); }
    else if (mod && !e.altKey && e.key.toLowerCase() === "o") { e.preventDefault(); $("#pdf").click(); }
    else if (mod && !e.shiftKey && e.key.toLowerCase() === "z" && !typing && state.mode === "cables") { e.preventDefault(); undo(); }
    else if (e.key === "/" && !mod && !typing && state.mode === "cables") { e.preventDefault(); $("#filter").focus(); $("#filter").select(); }
  });
}

init().catch((err) => toast(`Couldn't start: ${err.message}`, { kind: "error" }));
