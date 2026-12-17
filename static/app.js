"use strict";

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const BASE = "default";
const COLS = 10;

const state = {
  cables: [],          // {id, include, label, src, dst, kind, length, media, copies, preset, warnings}
  kindColors: {},      // "HDMI" -> "rgb(...)"
  options: null,       // from /api/options
  presets: null,       // {version, base, presets: [{id, name, match, overrides}]}
  editing: BASE,       // preset shown in the settings form
  selectedId: null,
  previewAll: false,
  onlyWarnings: false,
  lastPlan: null,
  nextId: 1,
  lastFile: null,     // last opened schematic, re-read when a Lucid CSV page is picked
};

const TYPE_HINTS = {
  general: "The text as-is (a dash still starts a new line, and is kept). \"Times to print\" repeats it along the label with spaces between.",
  cable_wrap: "Breaks after the dash, keeping it (SW1.HDMIOUT2- over MONITOR.HDMI). \"Times to print\" stacks the whole label that many times, then a blank line follows.",
};

const FIELD_NAMES = {
  label_type: "Label type", rotate: "Rotate", tape: "Tape", print_text: "Text", info_line: "Type & length line",
  font: "Font", size_mode: "Size", font_size_pt: "Fixed size", overflow: "If cut off", width_pct: "Character width", letter_spacing_pt: "Letter spacing", line_spacing: "Line spacing",
  info_scale: "Info line size", border: "Border", invert: "White on black", padding_mm: "End padding",
  min_length_mm: "Fixed length", repeat: "Times printed", repeat_gap_spaces: "Spaces between", align: "Align", copies: "Copies",
};

// ---------- storage (best effort, for the printer address only) ----------
const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); }
    catch { return fallback; }
  },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ } },
};

// ---------- status ----------
function setStatus(msg, isError = false) {
  const el = $("#status");
  el.textContent = msg;
  el.classList.toggle("error", isError);
}

async function api(path, body, { raw = false, method = "POST" } = {}) {
  const res = await fetch(path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let detail = res.statusText;
    try { detail = (await res.json()).detail || detail; } catch { /* not JSON */ }
    throw new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
  }
  return raw ? res : res.json();
}

// ---------- presets ----------
const presetById = (id) => state.presets.presets.find((p) => p.id === id);
const presetName = (id) => (id === BASE ? "Default" : presetById(id)?.name || "Default");
const norm = (s) => (s || "").replace(/\s+/g, "").toUpperCase();
const isJobLevel = (name) => state.options.job_level.includes(name);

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

function effectiveSettings(id) {
  const p = presetById(id);
  return { ...state.presets.base, ...(p ? p.overrides : {}) };
}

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
      setStatus(`Couldn't save presets: ${err.message}`, true);
    }
  }, 500);
}

function renderPresetTabs() {
  const tabs = $("#preset-tabs");
  const ids = [BASE, ...state.presets.presets.map((p) => p.id)];
  tabs.replaceChildren(...ids.map((id) => {
    const b = document.createElement("button");
    b.type = "button";
    b.dataset.preset = id;
    b.textContent = presetName(id);
    b.setAttribute("aria-pressed", String(id === state.editing));
    return b;
  }), Object.assign(document.createElement("button"), { type: "button", className: "add", id: "add-preset", textContent: "+ New preset" }));
}

function renderPresetMeta() {
  const editingBase = state.editing === BASE;
  $("#preset-meta").hidden = editingBase;
  $("#preset-default-help").hidden = !editingBase;
  $("#reset-settings").textContent = editingBase ? "Reset Default to factory settings" : "Clear all changes from Default";
  settingsForm().classList.toggle("editing-preset", !editingBase);
  $(".presets").closest("aside").classList.toggle("editing-preset", !editingBase);
  for (const el of settingsForm().elements) {
    if (!el.name) continue;
    const jobOnly = isJobLevel(el.name);
    el.disabled = !editingBase && jobOnly;
    el.closest(".field, .check, .radio-row")?.classList.toggle("job-only", jobOnly);
  }
  if (editingBase) return;
  const p = presetById(state.editing);
  if (document.activeElement !== $("#preset-name")) $("#preset-name").value = p.name;
  if (document.activeElement !== $("#preset-match")) $("#preset-match").value = p.match.join(", ");
  const list = $("#override-list");
  const keys = Object.keys(p.overrides);
  if (!keys.length) {
    list.replaceChildren(Object.assign(document.createElement("li"), { className: "none", textContent: "None yet. Change any setting below." }));
  } else {
    list.replaceChildren(...keys.map((k) => {
      const li = document.createElement("li");
      li.append(`${FIELD_NAMES[k] || k}: ${describe(k, p.overrides[k])}`);
      const x = document.createElement("button");
      x.type = "button";
      x.dataset.clear = k;
      x.textContent = "×";
      x.setAttribute("aria-label", `Use Default's ${FIELD_NAMES[k] || k}`);
      li.append(x);
      return li;
    }));
  }
}

function describe(key, v) {
  if (typeof v === "boolean") return v ? "on" : "off";
  if (key === "font_size_pt") return v ? `${v} pt` : "fit tape";
  if (key === "width_pct") return `${v}%`;
  if (key === "size_mode") return state.options.size_modes.find((t) => t.key === v)?.name || v;
  if (key === "overflow") return state.options.overflow.find((t) => t.key === v)?.name || v;
  if (key === "tape") return state.options.tapes.find((t) => t.key === v)?.name || v;
  if (key === "label_type") return state.options.label_types.find((t) => t.key === v)?.name || v;
  if (key === "rotate") return state.options.rotations.find((t) => t.key === v)?.name || v;
  if (key === "print_text") return state.options.print_text.find((t) => t.key === v)?.name || v;
  if (key === "font") {
    const m = (state.options?.font_menu || []).find((f) => f.file === v);
    return m ? `${m.family} ${m.style}` : v.replace(/\.(ttf|otf|pfb|pfa)$/i, "");
  }
  if (key.endsWith("_mm")) return `${v} mm`;
  if (key.endsWith("_pt")) return `${v} pt`;
  return String(v);
}

function markOverrides() {
  const p = presetById(state.editing);
  for (const box of $$(".field, .check, .radio-row", settingsForm())) {
    const el = $("[name]", box);
    box.classList.toggle("overridden", !!(p && el && el.name in p.overrides));
  }
}

function selectEditing(id) {
  state.editing = id;
  writeSettings(effectiveSettings(id));
  renderPresetTabs();
  renderPresetMeta();
  markOverrides();
  // preview a cable that actually uses this preset
  const cur = state.cables.find((c) => c.id === state.selectedId);
  if (!cur || effectivePreset(cur) !== id) {
    const first = state.cables.find((c) => c.include && effectivePreset(c) === id);
    if (first) { state.selectedId = first.id; markSelected(); }
  }
  scheduleRefresh();
}

// ---------- settings form ----------
const settingsForm = () => $("#settings");

function readSettings() {
  const s = {};
  for (const el of settingsForm().elements) {
    if (!el.name) continue;
    if (el.type === "radio") { if (el.checked) s[el.name] = el.value; }
    else if (el.type === "checkbox") s[el.name] = el.checked;
    else if (el.type === "number") s[el.name] = el.value === "" ? null : Number(el.value);
    else s[el.name] = el.value;
  }
  return s;
}

// Font menu: two groups (monospaced, then the rest), each font named "Family Weight".
function fontOptions(opts) {
  const menu = opts.font_menu || opts.fonts.map((f) => ({ file: f, family: f.replace(/\.(ttf|otf|pfb|pfa)$/i, ""), style: "", mono: false }));
  const groups = [["Monospaced", true], ["Proportional", false]].map(([label, mono]) => {
    const g = Object.assign(document.createElement("optgroup"), { label });
    g.append(...menu.filter((m) => !!m.mono === mono).map((m) =>
      Object.assign(document.createElement("option"), { value: m.file, textContent: `${m.family} ${m.style}`.trim() })));
    return g;
  });
  return groups.filter((g) => g.children.length);
}

function syncSizeBox(form) {
  const mode = $("[name=size_mode]", form);
  const size = $("[name=font_size_pt]", form);
  if (mode && size) size.disabled = mode.value !== "fixed" || (form === settingsForm() && mode.disabled);
}

function writeSettings(s) {
  for (const el of settingsForm().elements) {
    if (!el.name || !(el.name in s)) continue;
    if (el.type === "radio") el.checked = el.value === String(s[el.name]);
    else if (el.type === "checkbox") el.checked = !!s[el.name];
    else el.value = s[el.name];
  }
  $("#type-hint").textContent = TYPE_HINTS[s.label_type] || "";
  syncSizeBox(settingsForm());
}

const same = (a, b) => (typeof a === "number" || typeof b === "number" ? Number(a) === Number(b) : a === b);

function onSettingsChanged(e) {
  const name = e.target.name;
  if (!name) return;
  const s = readSettings();
  if (s[name] === null) return; // half-typed number; wait for a value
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
  $("#type-hint").textContent = TYPE_HINTS[s.label_type] || "";
  syncSizeBox(settingsForm());
  if (name === "copies") renderTable();
  savePresets();
  scheduleRefresh();
}

// ---------- cables ----------
function addCable(c) {
  state.cables.push({
    id: state.nextId++, include: true,
    label: c.label || "", src: c.src || "", dst: c.dst || "",
    kind: c.kind || "", length: c.length || "", media: c.media || "",
    copies: c.copies ?? null, preset: c.preset || "", warnings: c.warnings || [],
  });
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
    .filter((c) => c.include && c.label.trim() && (scope === "all" || effectivePreset(c) === scope))
    .map(toApi);
}

function matchesFilter(c, q) {
  if (state.onlyWarnings && !c.warnings.length) return false;
  if (!q) return true;
  const hay = `${c.label} ${c.kind} ${c.length} ${c.media} ${presetName(effectivePreset(c))}`.toUpperCase();
  return q.toUpperCase().split(/\s+/).every((t) => hay.includes(t));
}

function fillPresetSelect(sel, c) {
  const auto = autoPreset(c);
  const opts = [["", `Auto: ${presetName(auto)}`], [BASE, "Default"], ...state.presets.presets.map((p) => [p.id, p.name])];
  sel.replaceChildren(...opts.map(([v, t]) => Object.assign(document.createElement("option"), { value: v, textContent: t })));
  sel.value = c.preset && (c.preset === BASE || presetById(c.preset)) ? c.preset : "";
  sel.classList.toggle("manual", sel.value !== "");
}

function renderTable() {
  const tbody = $("#cable-rows");
  const tpl = $("#row-template");
  const q = $("#filter").value.trim();
  const defaultCopies = String(state.presets.base.copies ?? 2);
  tbody.replaceChildren();
  const visible = state.cables.filter((c) => matchesFilter(c, q));
  for (const c of visible) {
    const tr = tpl.content.firstElementChild.cloneNode(true);
    tr.classList.add("data");
    tr.dataset.id = c.id;
    tr.classList.toggle("selected", c.id === state.selectedId);
    tr.classList.toggle("excluded", !c.include);
    const name = c.label || "new cable";
    const inc = $("input[name=include]", tr);
    inc.checked = c.include;
    inc.setAttribute("aria-label", `Print ${name}`);
    for (const field of ["label", "src", "dst", "kind", "length", "media"]) {
      const input = $(`input[name=${field}]`, tr);
      input.value = c[field];
      input.setAttribute("aria-label", `${field === "src" ? "From" : field === "dst" ? "To" : field} for ${name}`);
    }
    const sel = $("select[name=preset]", tr);
    fillPresetSelect(sel, c);
    sel.setAttribute("aria-label", `Preset for ${name}`);
    const copies = $("input[name=copies]", tr);
    copies.value = c.copies ?? "";
    copies.placeholder = String(effectiveSettings(effectivePreset(c)).copies ?? defaultCopies);
    copies.min = "1";
    copies.setAttribute("aria-label", `Copies for ${name}`);
    $(".remove", tr).setAttribute("aria-label", `Remove ${name}`);
    paintSwatch(tr, c.kind);
    tbody.append(tr);
    if (c.warnings.length) {
      const w = document.createElement("tr");
      w.className = "warn";
      w.dataset.for = c.id;
      const td = document.createElement("td");
      td.colSpan = COLS;
      td.textContent = c.warnings.join(" · ");
      w.append(td);
      tbody.append(w);
    }
  }
  renderCount();
  $("#table-wrap").hidden = state.cables.length === 0;
  $("#empty").hidden = state.cables.length !== 0;
  updateKindsList();
}

function renderCount() {
  const total = state.cables.length;
  const inc = state.cables.filter((c) => c.include).length;
  const shown = $$("#cable-rows tr.data").length;
  $("#cable-count").textContent = total ? `${inc} of ${total} selected${shown !== total ? `, ${shown} shown` : ""}` : "";
}

function refreshPresetColumn() {
  for (const tr of $$("#cable-rows tr.data")) {
    const c = state.cables.find((x) => x.id === Number(tr.dataset.id));
    if (c) fillPresetSelect($("select[name=preset]", tr), c);
  }
}

function paintSwatch(tr, kind) {
  const sw = $(".swatch", tr);
  const color = state.kindColors[kind];
  sw.style.background = color || "transparent";
  sw.style.borderColor = color || "#bbb";
}

function updateKindsList() {
  const kinds = new Set([...Object.keys(state.kindColors), ...state.cables.map((c) => c.kind).filter(Boolean)]);
  $("#kinds").replaceChildren(...[...kinds].sort().map((k) => Object.assign(document.createElement("option"), { value: k })));
}

function cableFromEvent(e) {
  const tr = e.target.closest("tr.data");
  return tr ? [tr, state.cables.find((c) => c.id === Number(tr.dataset.id))] : [null, null];
}

function markSelected() {
  for (const tr of $$("#cable-rows tr.data")) tr.classList.toggle("selected", Number(tr.dataset.id) === state.selectedId);
}

// ---------- preview & plan ----------
let refreshTimer = null;
let refreshSeq = 0;
function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, 250);
}

async function refresh() {
  const seq = ++refreshSeq;
  const cables = selectedCables();
  const strip = $("#preview-strip");
  const caption = $("#preview-caption");

  let previewCables = [];
  $("#preview-card").classList.toggle("showing-all", state.previewAll);
  if (state.previewAll) {
    previewCables = cables;
    caption.textContent = cables.length ? `All ${cables.length} selected cables (one of each label).` : "No cables selected.";
  } else {
    const c = state.cables.find((x) => x.id === state.selectedId) || state.cables.find((x) => x.include);
    if (c && c.label.trim()) {
      previewCables = [toApi(c)];
      caption.textContent = `${state.selectedId ? "Selected cable" : "First cable"}, using the ${presetName(effectivePreset(c))} preset.`;
    } else if (state.editing !== BASE) {
      caption.textContent = `No cables use ${presetName(state.editing)} yet. Showing a sample.`;
      previewCables = [{ label: "SAMPLE.PORT-DEVICE.PORT", src: "SAMPLE.PORT", dst: "DEVICE.PORT", kind: "", length: "", media: "", copies: null, preset: state.editing }];
    } else {
      caption.textContent = "Click a row to preview its label.";
    }
  }

  try {
    const body = (cs) => ({ cables: cs, presets: state.presets, fit_cables: cables });
    const [prev, plan] = await Promise.all([
      previewCables.length ? api("/api/preview", body(previewCables)) : { labels: [] },
      cables.length ? api("/api/plan", body(cables)) : { labels: 0, tape_mm: 0, groups: [], mixed_tapes: false },
    ]);
    if (seq !== refreshSeq) return; // a newer refresh is on its way
    strip.replaceChildren(...prev.labels.map(previewFigure));
    state.lastPlan = plan;
    renderPlan();
    if ($("#status").classList.contains("error")) setStatus("");
  } catch (err) {
    if (seq === refreshSeq) setStatus(err.message, true);
  }
}

function previewFigure(l) {
  const fig = document.createElement("figure");
  fig.className = "preview-item";
  fig.style.margin = "0";
  const img = new Image();
  img.src = `data:image/png;base64,${l.png}`;
  const end = l.end ? ` (${l.end === "src" ? "from" : "to"} end)` : "";
  img.alt = `Label preview for ${l.cable}${end}`;
  img.decoding = "async";
  img.addEventListener("load", () => img.style.setProperty("--ar", img.naturalWidth / img.naturalHeight), { once: true });
  const cap = document.createElement("figcaption");
  cap.textContent = `${l.cable}${l.end ? ` · ${l.end === "src" ? "from end" : "to end"}` : ""} · ${l.preset_name} · ${l.tape} · ${l.length_mm} mm`;
  fig.append(img, cap);
  for (const n of l.notes || []) fig.append(Object.assign(document.createElement("p"), { className: "preview-note", textContent: n }));
  for (const w of l.warnings) fig.append(Object.assign(document.createElement("p"), { className: "preview-warn", textContent: w }));
  return fig;
}

function renderPlan() {
  const plan = state.lastPlan;
  const scopeSel = $("#print-scope");
  const prev = scopeSel.value || "all";
  const groups = plan?.groups || [];
  const opts = [["all", `Everything selected (${plan?.labels || 0} labels)`],
    ...groups.map((g) => [g.preset, `Only ${g.name} (${g.labels} labels, ${g.tape_name})`])];
  scopeSel.replaceChildren(...opts.map(([v, t]) => Object.assign(document.createElement("option"), { value: v, textContent: t })));
  scopeSel.value = opts.some(([v]) => v === prev) ? prev : "all";
  const scope = scopeSel.value;

  const ul = $("#plan");
  const items = [];
  const shown = scope === "all" ? groups : groups.filter((g) => g.preset === scope);
  for (const g of shown) {
    let t = `${g.name}: ${g.labels} label${g.labels === 1 ? "" : "s"} on ${g.tape_name}, ${(g.tape_mm / 1000).toFixed(2)} m`;
    if (g.warnings) t += `. ${g.warnings} with text cut off`;
    items.push(Object.assign(document.createElement("li"), { textContent: t, className: g.warnings ? "problem" : "" }));
  }
  if (!groups.length) items.push(Object.assign(document.createElement("li"), { textContent: "Nothing selected to print." }));
  if (scope === "all" && plan?.mixed_tapes) {
    items.push(Object.assign(document.createElement("li"), { className: "problem", textContent: "These presets use different tapes. Print one preset at a time and swap the cassette in between." }));
  }
  const count = shown.reduce((n, g) => n + g.labels, 0);
  if (shown.length > 1) {
    const mm = shown.reduce((n, g) => n + g.tape_mm, 0);
    items.push(Object.assign(document.createElement("li"), { className: "total", textContent: `Total: ${count} labels, about ${(mm / 1000).toFixed(2)} m of tape` }));
  }
  ul.replaceChildren(...items);
  $("#print-btn").textContent = count ? `Print ${count} label${count === 1 ? "" : "s"}` : "Print labels";
}

// ---------- upload ----------
// page: one page (tab) of a Lucid CSV, or "" for all of them. Picking a page re-reads the same file.
async function uploadPdf(file, page = "") {
  if (!file) return;
  setMode("cables");
  const sameFile = file === state.lastFile;
  if (!sameFile && state.cables.length && !confirm(`Replace the current ${state.cables.length} cables with ones from ${file.name}?`)) return;
  state.lastFile = file;
  setStatus(`Reading ${file.name}…`);
  $("#file-name").textContent = file.name;
  const fd = new FormData();
  fd.append("file", file);
  try {
    const res = await fetch(`/api/extract${page ? `?page=${encodeURIComponent(page)}` : ""}`, { method: "POST", body: fd });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || res.statusText);
    state.cables = [];
    state.selectedId = null;
    state.kindColors = {};
    const addColor = (rgb, name) => {
      const [r, g, b] = rgb.replace(/[()]/g, "").split(",").map((v) => Math.round(Number(v) * 255));
      state.kindColors[name] = `rgb(${r} ${g} ${b})`;
    };
    for (const p of data.pages) for (const [rgb, name] of Object.entries(p.legend || {})) addColor(rgb, name);
    if (!Object.keys(state.kindColors).length) {
      for (const [rgb, name] of Object.entries(state.options.default_palette)) addColor(rgb, name);
    }
    data.cables.forEach(addCable);
    renderTable();
    const warn = data.cables.filter((c) => c.warnings.length).length;
    const lucid = data.source === "lucid_csv";
    showPagePicker(lucid ? data.pages : [], page);
    const legend = lucid
      ? `Lucid CSV${page ? `, page "${page}"` : data.pages.length > 1 ? `, all ${data.pages.length} pages` : ""}; cable types guessed from port names`
      : data.pages.some((p) => !p.used_default_palette) ? "read the drawing's cable color key" : "no color key found, used default colors";
    const byPreset = state.presets.presets
      .map((p) => [p.name, state.cables.filter((c) => effectivePreset(c) === p.id).length])
      .filter(([, n]) => n).map(([n, k]) => `${k} use ${n}`);
    setStatus(`Found ${data.cables.length} cables in ${file.name} (${legend}). ${byPreset.length ? `${byPreset.join(", ")}. ` : ""}${warn ? `${warn} need a quick review.` : "Nothing flagged."}`);
    scheduleRefresh();
  } catch (err) {
    setStatus(`Couldn't read ${file.name}: ${err.message}`, true);
  }
}

// A Lucid document with several pages (tabs) often repeats the same cables on each one; let the
// user read one page instead of all of them merged.
function showPagePicker(pages, current) {
  const pick = $("#page-pick");
  pick.hidden = pages.length < 2;
  if (pick.hidden) return;
  const opt = (value, text) => Object.assign(document.createElement("option"), { value, textContent: text });
  $("#page-select").replaceChildren(opt("", "All pages"), ...pages.map((p) => opt(p.title, `${p.title} (${p.cables})`)));
  $("#page-select").value = current || "";
}

// ---------- CSV ----------
function exportCsv() {
  const cols = ["include", "label", "src", "dst", "kind", "length", "media", "preset", "copies", "warnings"];
  const esc = (v) => {
    const s = Array.isArray(v) ? v.join("; ") : v == null ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const rows = state.cables.map((c) => ({ ...c, preset: presetName(effectivePreset(c)) }));
  const lines = [cols.join(","), ...rows.map((c) => cols.map((k) => esc(c[k])).join(","))];
  const blob = new Blob([lines.join("\n")], { type: "text/csv" });
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: "cables.csv" });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------- printing ----------
async function doPrint(dryRun) {
  const scope = $("#print-scope").value || "all";
  const cables = selectedCables(scope);
  if (!cables.length) { setStatus("Select at least one cable to print.", true); return; }
  const target = $("#target").value.trim();
  if (!dryRun && !target) {
    setStatus("Enter the printer's IP address (or usb) first.", true);
    $("#target").focus();
    return;
  }
  store.set("target", target);
  const btn = dryRun ? $("#download-bin") : $("#print-btn");
  btn.disabled = true;
  setStatus(dryRun ? "Building print job…" : `Sending to ${target}…`);
  try {
    const body = { cables, presets: state.presets, target, dry_run: dryRun, fit_cables: selectedCables() };
    if (dryRun) {
      const res = await api("/api/print", body, { raw: true });
      const blob = await res.blob();
      const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: "labels.bin" });
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      setStatus(`Saved labels.bin (${blob.size.toLocaleString()} bytes). Send it later with: nc <printer-ip> 9100 < labels.bin`);
    } else {
      const r = await api("/api/print", body);
      setStatus(`Sent ${r.labels} labels to ${target} (${r.bytes.toLocaleString()} bytes, about ${(r.tape_mm / 1000).toFixed(2)} m of tape).`);
    }
  } catch (err) {
    setStatus(err.message, true);
  } finally {
    btn.disabled = false;
  }
}

// ---------- wiring ----------
async function init() {
  const [opts, presets] = await Promise.all([
    fetch("/api/options").then((r) => r.json()),
    fetch("/api/presets").then((r) => r.json()),
  ]);
  state.options = opts;
  state.presets = presets;
  $("#tape").replaceChildren(...opts.tapes.map((t) => Object.assign(document.createElement("option"), { value: t.key, textContent: `${t.name} (${t.pins} dots)` })));
  $("#font").replaceChildren(...fontOptions(opts));
  $("#label_type").replaceChildren(...opts.label_types.map((t) => Object.assign(document.createElement("option"), {
    value: t.key, textContent: t.available ? t.name : `${t.name} (not yet)`, disabled: !t.available,
  })));
  const mkOpts = (list, filter = () => true) => list.filter(filter).map((t) => Object.assign(document.createElement("option"), { value: t.key, textContent: t.name }));
  $("#size_mode").replaceChildren(...mkOpts(opts.size_modes));
  // a quick label is a single label, so "same size for all" means the same as "largest that fits"
  $("#q-size-mode").replaceChildren(...mkOpts(opts.size_modes, (t) => t.key !== "fit_all"));
  $("#overflow").replaceChildren(...mkOpts(opts.overflow));
  $("#q-overflow").replaceChildren(...mkOpts(opts.overflow));
  const rotOpts = () => opts.rotations.map((t) => Object.assign(document.createElement("option"), { value: t.key, textContent: t.name }));
  $("#rotate").replaceChildren(...rotOpts());
  $("#q-rotate").replaceChildren(...rotOpts());
  $("#q-type").replaceChildren(...opts.label_types.filter((t) => t.available).map((t) => Object.assign(document.createElement("option"), { value: t.key, textContent: t.name })));
  $("#print_text").replaceChildren(...opts.print_text.map((t) => Object.assign(document.createElement("option"), { value: t.key, textContent: t.name })));
  $("#target").value = store.get("target", "");
  selectEditing(BASE);

  // upload: picker + drag and drop
  $("#pdf").addEventListener("change", (e) => uploadPdf(e.target.files[0]));
  $("#page-select").addEventListener("change", (e) => uploadPdf(state.lastFile, e.target.value));
  const dz = $("#dropzone");
  for (const ev of ["dragenter", "dragover"]) dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add("over"); });
  for (const ev of ["dragleave", "drop"]) dz.addEventListener(ev, () => dz.classList.remove("over"));
  dz.addEventListener("drop", (e) => { e.preventDefault(); uploadPdf(e.dataTransfer.files[0]); });
  document.addEventListener("dragover", (e) => e.preventDefault());
  document.addEventListener("drop", (e) => { if (!dz.contains(e.target)) { e.preventDefault(); uploadPdf(e.dataTransfer.files[0]); } });

  // presets
  $("#preset-tabs").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.id === "add-preset") {
      let n = state.presets.presets.length + 1;
      while (presetById(`preset-${n}`)) n++;
      state.presets.presets.push({ id: `preset-${n}`, name: `Preset ${n}`, match: [], overrides: {} });
      savePresets();
      selectEditing(`preset-${n}`);
      $("#preset-name").select();
      refreshPresetColumn();
    } else {
      selectEditing(b.dataset.preset);
    }
  });
  $("#preset-name").addEventListener("input", (e) => {
    const p = presetById(state.editing);
    p.name = e.target.value;
    $(`#preset-tabs button[data-preset="${CSS.escape(p.id)}"]`).textContent = p.name || p.id;
    refreshPresetColumn();
    savePresets();
    scheduleRefresh();
  });
  $("#preset-match").addEventListener("input", (e) => {
    presetById(state.editing).match = e.target.value.split(",").map((m) => m.trim()).filter(Boolean);
    refreshPresetColumn();
    savePresets();
    scheduleRefresh();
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
  $("#delete-preset").addEventListener("click", () => {
    const p = presetById(state.editing);
    if (!confirm(`Delete the ${p.name} preset? Cables using it go back to Default or another matching preset.`)) return;
    state.presets.presets = state.presets.presets.filter((x) => x !== p);
    for (const c of state.cables) if (c.preset === p.id) c.preset = "";
    savePresets();
    selectEditing(BASE);
    renderTable();
  });

  // table editing
  const tbody = $("#cable-rows");
  tbody.addEventListener("input", (e) => {
    const [tr, c] = cableFromEvent(e);
    if (!c) return;
    const { name, value } = e.target;
    if (name === "include") {
      c.include = e.target.checked;
      tr.classList.toggle("excluded", !c.include);
      renderCount();
    } else if (name === "preset") {
      c.preset = value;
      fillPresetSelect(e.target, c);
      $("input[name=copies]", tr).placeholder = String(effectiveSettings(effectivePreset(c)).copies ?? 2);
    } else if (name === "copies") {
      c.copies = value === "" ? null : Math.max(1, Number(value));
    } else if (name === "label") {
      c.label = value;
      [c.src, c.dst] = splitLabel(value);
      $("input[name=src]", tr).value = c.src;
      $("input[name=dst]", tr).value = c.dst;
      fillPresetSelect($("select[name=preset]", tr), c);
    } else if (name === "src" || name === "dst") {
      c[name] = value;
      c.label = c.dst ? `${c.src}-${c.dst}` : c.src;
      $("input[name=label]", tr).value = c.label;
      fillPresetSelect($("select[name=preset]", tr), c);
    } else {
      c[name] = value;
      if (name === "kind") paintSwatch(tr, value);
    }
    state.selectedId = c.id;
    markSelected();
    scheduleRefresh();
  });
  const selectRow = (e) => {
    const [, c] = cableFromEvent(e);
    if (c && c.id !== state.selectedId) { state.selectedId = c.id; markSelected(); if (!state.previewAll) scheduleRefresh(); }
  };
  tbody.addEventListener("focusin", selectRow);
  tbody.addEventListener("click", (e) => {
    if (e.target.closest(".remove")) {
      const [, c] = cableFromEvent(e);
      state.cables = state.cables.filter((x) => x !== c);
      if (state.selectedId === c.id) state.selectedId = null;
      renderTable();
      scheduleRefresh();
      return;
    }
    selectRow(e);
  });

  $("#filter").addEventListener("input", renderTable);
  $("#select-all").addEventListener("click", () => setIncluded(true));
  $("#select-none").addEventListener("click", () => setIncluded(false));
  $("#only-warnings").addEventListener("click", (e) => {
    state.onlyWarnings = !state.onlyWarnings;
    e.currentTarget.setAttribute("aria-pressed", String(state.onlyWarnings));
    renderTable();
  });
  const addBlank = () => {
    addCable({ label: "" });
    state.selectedId = state.cables.at(-1).id;
    $("#filter").value = "";
    renderTable();
    $(`tr[data-id="${state.selectedId}"] input[name=label]`).focus();
  };
  $("#add-row").addEventListener("click", addBlank);
  $("#start-blank").addEventListener("click", addBlank);
  $("#export-csv").addEventListener("click", exportCsv);

  // settings
  settingsForm().addEventListener("input", onSettingsChanged);
  settingsForm().addEventListener("change", onSettingsChanged);
  settingsForm().addEventListener("submit", (e) => e.preventDefault());
  $("#reset-settings").addEventListener("click", () => {
    if (state.editing === BASE) {
      if (!confirm("Reset Default to the factory settings? Other presets keep their changes.")) return;
      const keep = Object.fromEntries(state.options.job_level.map((k) => [k, state.presets.base[k]]));
      state.presets.base = { ...state.options.defaults, ...keep };
    } else {
      presetById(state.editing).overrides = {};
    }
    selectEditing(state.editing);
    savePresets();
    renderTable();
  });
  $("#preview-dock").addEventListener("click", () => {
    dockPreview($("#preview-dock").getAttribute("aria-pressed") === "true" ? "panel" : "cables");
  });
  dockPreview(store.get("previewDock", "panel"));
  for (const ev of ["pointerenter", "focus"]) $("#preview-dock").addEventListener(ev, updateDockDirection);
  $("#preview-all").addEventListener("click", (e) => {
    state.previewAll = !state.previewAll;
    e.currentTarget.setAttribute("aria-pressed", String(state.previewAll));
    scheduleRefresh();
  });

  // printing
  $("#print-scope").addEventListener("change", renderPlan);
  $("#print-form").addEventListener("submit", (e) => { e.preventDefault(); doPrint(false); });
  $("#download-bin").addEventListener("click", () => doPrint(true));
  // Test: show the result right under the address (the status bar may be far away), with ✓ / ✕.
  const showTarget = (msg, state = "") => {
    const el = $("#target-result");
    el.textContent = msg;
    el.className = `target-result ${state}`;
  };
  $("#target").addEventListener("input", () => showTarget(""));
  $("#check-target").addEventListener("click", async () => {
    const btn = $("#check-target");
    const target = $("#target").value.trim();
    if (!target) { showTarget("Enter the printer's IP address first.", "bad"); $("#target").focus(); return; }
    btn.disabled = true;
    btn.textContent = "Testing…";
    showTarget(`Checking ${target}…`);
    try {
      const r = await api("/api/check", { target });
      showTarget(r.message, r.ok ? "ok" : "bad");
      if (r.ok) store.set("target", target);
    } catch (err) {
      showTarget(err.message, "bad");
    } finally {
      btn.disabled = false;
      btn.textContent = "Test";
    }
  });

  renderTable();
  initQuick();
}


// ---------- quick label ----------
const quickForm = () => $("#quick-form");
const QUICK_FIELDS = ["label_type", "rotate", "font", "size_mode", "font_size_pt", "overflow", "width_pct", "letter_spacing_pt", "line_spacing", "tape", "align", "border",
  "invert", "padding_mm", "min_length_mm", "repeat", "repeat_gap_spaces"];

function readQuick() {
  const s = {};
  for (const el of quickForm().elements) {
    if (!QUICK_FIELDS.includes(el.name)) continue;
    if (el.type === "radio") { if (el.checked) s[el.name] = el.value; }
    else if (el.type === "checkbox") s[el.name] = el.checked;
    else if (el.type === "number") { if (el.value !== "") s[el.name] = Number(el.value); }
    else s[el.name] = el.value;
  }
  return s;
}

function writeQuick(s) {
  for (const el of quickForm().elements) {
    if (!QUICK_FIELDS.includes(el.name) || !(el.name in s)) continue;
    if (el.type === "radio") el.checked = el.value === String(s[el.name]);
    else if (el.type === "checkbox") el.checked = !!s[el.name];
    else el.value = s[el.name] === "fit_all" ? "fit_each" : s[el.name];
  }
  syncSizeBox(quickForm());
}

function quickSettings() {
  return { ...effectiveSettings($("#q-preset").value || BASE), ...readQuick() };
}

function renderQuickPresetOptions() {
  const sel = $("#q-preset");
  if (!sel) return;
  const cur = sel.value || store.get("quick", {}).preset || BASE;
  const opts = [[BASE, "Default"], ...state.presets.presets.map((p) => [p.id, p.name])];
  sel.replaceChildren(...opts.map(([v, t]) => Object.assign(document.createElement("option"), { value: v, textContent: t })));
  sel.value = opts.some(([v]) => v === cur) ? cur : BASE;
}

function saveQuickState() {
  store.set("quick", { text: $("#q-text").value, preset: $("#q-preset").value, settings: readQuick(), copies: $("#q-copies").value });
}

let quickTimer = null;
let quickSeq = 0;
function scheduleQuick() {
  syncSizeBox(quickForm());
  saveQuickState();
  clearTimeout(quickTimer);
  quickTimer = setTimeout(refreshQuick, 200);
}

async function refreshQuick() {
  const seq = ++quickSeq;
  const text = $("#q-text").value;
  const box = $("#q-preview");
  if (!text.trim()) {
    box.replaceChildren();
    $("#q-caption").textContent = "Type something to see it.";
    return;
  }
  try {
    const r = await api("/api/quick/preview", { text, settings: quickSettings(), presets: state.presets });
    if (seq !== quickSeq) return;
    const fig = document.createElement("figure");
    fig.className = "preview-item";
    fig.style.margin = "0";
    const img = new Image();
    img.src = `data:image/png;base64,${r.png}`;
    img.alt = `Preview of the quick label: ${text.replace(/\n/g, " / ")}`;
    fig.append(img);
    for (const n of r.notes || []) fig.append(Object.assign(document.createElement("p"), { className: "preview-note", textContent: n }));
    for (const w of r.warnings) fig.append(Object.assign(document.createElement("p"), { className: "preview-warn", textContent: w }));
    box.replaceChildren(fig);
    const copies = Math.max(1, Number($("#q-copies").value) || 1);
    $("#q-caption").textContent = `${r.tape} · ${r.length_mm} mm per label${copies > 1 ? `, ${copies} copies` : ""}.`;
    $("#q-print-btn").textContent = copies > 1 ? `Print ${copies} labels` : "Print label";
  } catch (err) {
    if (seq === quickSeq) {
      box.replaceChildren();
      $("#q-caption").textContent = err.message;
    }
  }
}

async function printQuick(dryRun) {
  const text = $("#q-text").value;
  if (!text.trim()) { setStatus("Type the label text first.", true); $("#q-text").focus(); return; }
  const target = $("#q-target").value.trim();
  if (!dryRun && !target) { setStatus("Enter the printer's IP address (or usb) first.", true); $("#q-target").focus(); return; }
  store.set("target", target);
  $("#target").value = target;
  const copies = Math.max(1, Number($("#q-copies").value) || 1);
  const btn = dryRun ? $("#q-download") : $("#q-print-btn");
  btn.disabled = true;
  setStatus(dryRun ? "Building print job…" : `Sending to ${target}…`);
  try {
    const body = { text, settings: quickSettings(), copies, presets: state.presets, target, dry_run: dryRun };
    if (dryRun) {
      const res = await api("/api/quick/print", body, { raw: true });
      const blob = await res.blob();
      const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: "quick-label.bin" });
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      setStatus(`Saved quick-label.bin (${blob.size.toLocaleString()} bytes).`);
    } else {
      const r = await api("/api/quick/print", body);
      setStatus(`Sent ${r.labels} label${r.labels === 1 ? "" : "s"} to ${target}.`);
    }
  } catch (err) {
    setStatus(err.message, true);
  } finally {
    btn.disabled = false;
  }
}

function setMode(mode) {
  for (const b of $$(".modes button")) b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
  $("#cables-mode").hidden = mode !== "cables";
  $("#quick-mode").hidden = mode !== "quick";
  store.set("mode", mode);
  if (mode === "quick") {
    $("#q-target").value = $("#target").value;
    refreshQuick();
  } else {
    scheduleRefresh();
  }
}

function initQuick() {
  const opts = state.options;
  $("#q-font").replaceChildren(...fontOptions(opts));
  $("#q-tape").replaceChildren(...opts.tapes.map((t) => Object.assign(document.createElement("option"), { value: t.key, textContent: t.name })));
  renderQuickPresetOptions();
  const saved = store.get("quick", {});
  writeQuick({ ...effectiveSettings($("#q-preset").value), ...(saved.settings || {}) });
  $("#q-text").value = saved.text || "";
  $("#q-copies").value = saved.copies || 1;
  $("#q-target").value = $("#target").value;

  quickForm().addEventListener("input", (e) => { if (e.target.id !== "q-preset") scheduleQuick(); });
  quickForm().addEventListener("change", (e) => { if (e.target.id !== "q-preset") scheduleQuick(); });
  quickForm().addEventListener("submit", (e) => e.preventDefault());
  $("#q-preset").addEventListener("change", () => { writeQuick(effectiveSettings($("#q-preset").value)); scheduleQuick(); });
  $("#q-reset").addEventListener("click", () => { writeQuick(effectiveSettings($("#q-preset").value)); scheduleQuick(); });
  $("#q-copies").addEventListener("input", scheduleQuick);
  $("#q-target").addEventListener("change", (e) => { $("#target").value = e.target.value.trim(); store.set("target", e.target.value.trim()); });
  $("#q-print-form").addEventListener("submit", (e) => { e.preventDefault(); printQuick(false); });
  $("#q-download").addEventListener("click", () => printQuick(true));
  $("#q-save").addEventListener("click", () => {
    const name = (prompt("Name for the new preset:", "Quick label") || "").trim();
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
    savePresets();
    renderPresetTabs();
    renderQuickPresetOptions();
    $("#q-preset").value = id;
    refreshPresetColumn();
    saveQuickState();
    setStatus(`Saved the "${name}" preset. Pick it in the cable table, or give it match prefixes under Presets.`);
  });

  for (const b of $$(".modes button")) b.addEventListener("click", () => setMode(b.dataset.mode));
  setMode(store.get("mode", "cables"));
}

// ---------- preview placement ----------
function dockPreview(where) {
  const card = $("#preview-card");
  const inCables = where === "cables";
  if (inCables) $("#preview-dock-slot").append(card);
  else $("aside.panel").prepend(card);
  $(".cables").classList.toggle("has-preview", inCables);
  const btn = $("#preview-dock");
  btn.setAttribute("aria-pressed", String(inCables));
  btn.textContent = inCables ? "Move back to sidebar" : "Move to cable list";
  store.set("previewDock", inCables ? "cables" : "panel");
  updateDockDirection();
}

// Which way will the preview move if the button is pressed? Drives the ripple's direction.
function updateDockDirection() {
  const btn = $("#preview-dock");
  const inCables = btn.getAttribute("aria-pressed") === "true";
  const from = $("#preview-card").getBoundingClientRect();
  const to = (inCables ? $("aside.panel") : $("#cables-mode .cables")).getBoundingClientRect();
  const dx = (to.left + to.width / 2) - (from.left + from.width / 2);
  const dy = (to.top + to.height / 2) - (from.top + from.height / 2);
  btn.dataset.direction = Math.abs(dx) >= Math.abs(dy) ? (dx < 0 ? "left" : "right") : (dy < 0 ? "up" : "down");
}

function setIncluded(value) {
  const q = $("#filter").value.trim();
  for (const c of state.cables) if (matchesFilter(c, q)) c.include = value;
  renderTable();
  scheduleRefresh();
}

init().catch((err) => setStatus(`Couldn't start: ${err.message}`, true));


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
