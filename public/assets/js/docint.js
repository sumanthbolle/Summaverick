/*
 * docint.js — the Document Intelligence workspace (/document-intelligence).
 *
 * Talks only to /api/document-intelligence on this origin (the Worker forwards
 * to the presenter's local service). Document text is always written with
 * textContent, never as HTML. Nothing is kept in localStorage or sent anywhere
 * else; Clear session deletes everything on the server and resets the page.
 */
import { buildForm, el, groupName, isPlaceholder } from "./docint-form.js";

// The demo page talks to the local proxy; the hosted app sets window.DOCINT_CONFIG before loading this file.
const CFG = Object.assign({ api: "/api/document-intelligence", collection: "sessions", hosted: false, onApproved: null }, window.DOCINT_CONFIG || {});
let API = CFG.api;
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const TYPES = [
  ["text", "Text"],
  ["multiline", "Paragraph"],
  ["date", "Date"],
  ["integer", "Whole number"],
  ["decimal", "Decimal"],
  ["currency", "Amount"],
  ["boolean", "Yes / no"],
  ["select", "Choice"],
];
const STATUS_LABEL = { needs_review: "Needs review", confirmed: "Confirmed", not_applicable: "Not applicable", fixed: "Fixed wording" };
const STAGES = [
  ["parsing", "Parsing"],
  ["candidate_discovery", "Finding candidate fields"],
  ["semantic_mapping", "Checking evidence"],
  ["review_ready", "Ready for review"],
];

const state = {
  view: null,
  sessionId: null,
  activeDoc: null,
  focusField: null,
  undo: [],
  values: {},
  step: "import",
  busy: false,
  selection: null,
};


async function call(path, opts = {}) {
  const res = await fetch(API + path, { credentials: "same-origin", ...opts });
  const type = res.headers.get("content-type") || "";
  const body = type.includes("application/json") ? await res.json() : null;
  if (!res.ok) {
    const err = new Error(body?.message || `Request failed (${res.status}).`);
    err.code = body?.error;
    err.status = res.status;
    throw err;
  }
  return body;
}

const sess = (p = "") => `/${CFG.collection}/${encodeURIComponent(state.sessionId)}${p}`;

function notice(sel, text, kind = "") {
  const n = $(sel);
  if (!n) return;
  n.textContent = text || "";
  n.dataset.kind = kind;
}

// ------------------------------------------------------------ steps

function setStep(step) {
  state.step = step;
  for (const p of $$("[data-step]")) p.hidden = p.dataset.step !== step;
  const order = ["import", "map", "populate", "export"];
  for (const t of $$("[data-step-tab]")) {
    const i = order.indexOf(t.dataset.stepTab);
    t.toggleAttribute("aria-current", t.dataset.stepTab === step);
    t.dataset.done = String(i < order.indexOf(step));
  }
}

// ------------------------------------------------------------ session

async function ensureSession() {
  if (state.sessionId) return;
  const v = CFG.hosted
    ? await call("/drafts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: CFG.draftName?.() || "Untitled template" }) })
    : await call("/sessions", { method: "POST" });
  state.sessionId = v.sessionId;
  apply(v);
}

// Status shows only when something is wrong; a working model needs no line on the page.
function providerLine(p) {
  if (!p) return "Analysis is unavailable right now.";
  if (!p.online || !p.installed) return "Model offline. Fields can still be mapped by hand.";
  return "";
}

function setProvider(text, online) {
  const prov = $("[data-provider]");
  if (!prov) return; // the hosted app has no status line
  prov.textContent = text;
  prov.hidden = !text;
  prov.dataset.online = String(online);
}

function apply(v) {
  state.view = v;
  setProvider(providerLine(v.provider), !!(v.provider?.online && v.provider?.installed));
  renderFiles();
  renderMap();
  // The hosted builder has no populate/export steps (jobs do that).
  if (!CFG.hosted) {
    renderPopulate();
    renderExport();
  }
}

// ------------------------------------------------------------ step 1

function renderFiles() {
  const list = $("[data-files]");
  list.replaceChildren();
  const docs = state.view?.documents ?? [];
  for (const d of docs) {
    const role = el(
      "select",
      { "aria-label": `Role of ${d.fileName}`, disabled: docs.length < 2 || state.busy, onchange: (e) => mapping([{ op: "set_role", documentId: d.id, role: e.target.value }]) },
      el("option", { value: "template", text: "Template source", selected: d.role === "template" }),
      el("option", { value: "example", text: "Completed example (compare)", selected: d.role === "example" }),
      el("option", { value: "supporting", text: "Supporting evidence (check)", selected: d.role === "supporting" }),
    );
    list.append(
      el(
        "li",
        {},
        el("span", { class: "docint-file-name", text: d.fileName }),
        d.sample ? el("span", { class: "docint-badge", text: "Sample · fictional" }) : null,
        el("span", { class: "docint-muted", text: d.format === "pdf" ? `PDF · ${d.blocks.length} lines · analysis only` : `Word · ${d.blocks.length} passages` }),
        role,
        d.generationBlockers.length && d.format !== "pdf" ? el("span", { class: "docint-warn", text: "Analysis only" }) : null,
        el("button", { class: "text-link", type: "button", text: "Remove", onclick: () => removeDoc(d.id) }),
      ),
    );
  }
  $("[data-analyse]").disabled = !docs.length || state.busy;
  const hint = $("[data-compare-hint]");
  if (hint) hint.hidden = docs.length < 2;
}

async function upload(files) {
  try {
    await ensureSession();
    for (const f of files) {
      notice("[data-notice]", `Checking ${f.name}…`);
      const r = await call(sess("/documents?role=template"), {
        method: "POST",
        headers: { "x-file-name": encodeURIComponent(f.name), "content-type": "application/octet-stream" },
        body: f,
      });
      apply(r.view);
    }
    notice("[data-notice]", "Ready to analyse.");
  } catch (e) {
    notice("[data-notice]", e.message, "error");
    if (e.status === 503) showOffline();
  }
}

async function removeDoc(id) {
  try {
    apply(await call(sess(`/documents/${encodeURIComponent(id)}`), { method: "DELETE" }));
  } catch (e) {
    notice("[data-notice]", e.message, "error");
  }
}

async function loadSamples() {
  try {
    await ensureSession();
    apply(await call(sess("/samples"), { method: "POST" }));
    notice("[data-notice]", "Sample documents loaded. They are fictional and go through the same analysis as an upload.");
  } catch (e) {
    notice("[data-notice]", e.message, "error");
    if (e.status === 503) showOffline();
  }
}

function showOffline() {
  $("[data-offline]").hidden = false;
  for (const p of $$("[data-step]")) p.hidden = true;
}

// ------------------------------------------------------------ analysis

async function analyse() {
  state.busy = true;
  renderFiles();
  setStep("map");
  const stageBox = $("[data-stage]");
  try {
    // Hosted: the request returns when analysis is done; show elapsed time meanwhile.
    const started = Date.now();
    const tick = setInterval(() => renderStage(stageBox, { stage: "candidate_discovery", detail: "Reading the documents and finding the fields that change", done: false, elapsedMs: Date.now() - started }), 500);
    const r = await call(sess("/analyse"), { method: "POST" }).finally(() => clearInterval(tick));
    const { jobId } = r;
    if (r.view) {
      renderStage(stageBox, { ...r.job, done: true, elapsedMs: Date.now() - started });
      apply(r.view);
      return;
    }
    for (;;) {
      const job = await call(sess(`/jobs/${jobId}`));
      renderStage(stageBox, job);
      if (job.done) break;
      await new Promise((r) => setTimeout(r, 900));
    }
    apply(await call(sess("/analysis")));
  } catch (e) {
    stageBox.replaceChildren(el("p", { class: "docint-error", text: e.message }));
    if (e.status === 503 && e.code === "local_only") showOffline();
  } finally {
    state.busy = false;
    renderFiles();
  }
}

function renderStage(box, job) {
  const reached = STAGES.findIndex(([k]) => k === job.stage);
  const items = STAGES.map(([k, label], i) =>
    el("li", { "data-state": job.stage === "error" ? "error" : i < reached || (job.done && i <= reached) ? "done" : i === reached ? "active" : "todo" }, label),
  );
  box.replaceChildren(
    el("ol", { class: "docint-stages" }, items),
    el("p", { class: "docint-muted", text: job.error ? job.error : `${job.detail} · ${(job.elapsedMs / 1000).toFixed(1)} s` }),
  );
}

// ------------------------------------------------------------ step 2: preview

function occurrencesIn(docId) {
  const out = [];
  for (const f of state.view?.fields ?? []) {
    for (const o of f.occurrences) if (o.documentId === docId) out.push({ field: f, occ: o });
  }
  return out;
}

function renderBlock(b, marks) {
  const node = renderBlockInner(b, marks);
  // Example rows of a list are removed from generated documents: show that in the preview.
  if ((state.view?.repeats ?? []).some((g) => g.dropBlockIds.includes(b.id))) {
    node.dataset.dropped = "true";
    node.title = "Example row: removed from generated documents (the list row repeats instead)";
  }
  return node;
}

function renderBlockInner(b, marks) {
  if (b.kind === "blank_slot") {
    const m = marks.find((x) => x.occ.blankSlotId === b.id);
    const slot = el("span", { class: "docint-slot", "data-block": b.id, "data-status": m?.field.status ?? "unmapped", text: m ? m.field.label : `Blank: ${b.label || "value"}` });
    if (m) slot.addEventListener("click", () => focusField(m.field.id));
    return slot;
  }
  const node = el(b.heading ? "h3" : "p", { class: "docint-block", "data-block": b.id });
  const spans = marks.filter((x) => x.occ.blockId === b.id).sort((a, c) => a.occ.start - c.occ.start);
  let pos = 0;
  for (const s of spans) {
    if (s.occ.start < pos) continue; // overlapping suggestion: shown in the field list
    if (s.occ.start > pos) node.append(document.createTextNode(b.text.slice(pos, s.occ.start)));
    const mark = el("mark", { "data-field": s.field.id, "data-status": s.field.status, title: s.field.label, text: b.text.slice(s.occ.start, s.occ.end) });
    mark.addEventListener("click", () => focusField(s.field.id));
    if (state.focusField === s.field.id) mark.dataset.focus = "true";
    node.append(mark);
    pos = s.occ.end;
  }
  if (pos < b.text.length) node.append(document.createTextNode(b.text.slice(pos)));
  if (!b.text) node.append(document.createTextNode(" "));
  return node;
}

function renderPreview() {
  const box = $("[data-preview]");
  box.replaceChildren();
  const doc = state.view?.documents.find((d) => d.id === state.activeDoc);
  if (!doc) return;
  $("[data-preview-title]").textContent = doc.fileName;
  const marks = occurrencesIn(doc.id);
  let table = null;
  let tableKey = null;
  let row = null;
  let rowKey = null;
  let cell = null;
  let cellKey = null;
  const parts = new Map();
  for (const b of doc.blocks) {
    const part = b.part.replace(/^word\//, "").replace(/\.xml$/, "");
    if (!parts.has(part)) {
      const label = /^page-\d+$/.test(part) ? `Page ${part.slice(5)}` : part.replace(/\d+$/, "").replace(/^\w/, (c) => c.toUpperCase());
      const sec = el("section", { class: "docint-part", "data-part": part }, part === "document" ? null : el("p", { class: "docint-part-label", text: label }));
      parts.set(part, sec);
      box.append(sec);
      table = null;
    }
    const sec = parts.get(part);
    if (b.table) {
      const tk = `${part}:${b.table.t}`;
      if (tk !== tableKey) {
        table = el("table", { class: "docint-table" });
        sec.append(table);
        tableKey = tk;
        rowKey = null;
      }
      const rk = `${tk}:${b.table.r}`;
      if (rk !== rowKey) {
        row = el("tr");
        table.append(row);
        rowKey = rk;
        cellKey = null;
      }
      const ck = `${rk}:${b.table.c}`;
      if (ck !== cellKey) {
        cell = el("td");
        row.append(cell);
        cellKey = ck;
      }
      cell.append(renderBlock(b, marks));
    } else {
      tableKey = null;
      sec.append(renderBlock(b, marks));
    }
  }
}

/** Text offsets of the current selection inside one block (null when it spans blocks). */
function selectionInBlock() {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  const startBlock = range.startContainer.parentElement?.closest("[data-block]");
  const endBlock = range.endContainer.parentElement?.closest("[data-block]");
  if (!startBlock || startBlock !== endBlock || !$("[data-preview]").contains(startBlock)) return null;
  const offset = (container, off) => {
    const r = document.createRange();
    r.selectNodeContents(startBlock);
    r.setEnd(container, off);
    return r.toString().length;
  };
  const start = offset(range.startContainer, range.startOffset);
  const end = offset(range.endContainer, range.endOffset);
  const text = startBlock.textContent.slice(start, end);
  if (!text.trim()) return null;
  // Trim surrounding spaces from the selection.
  const lead = text.length - text.trimStart().length;
  const trail = text.length - text.trimEnd().length;
  return { blockId: startBlock.dataset.block, start: start + lead, end: end - trail, text: text.trim() };
}

function onSelect() {
  const box = $("[data-selection]");
  const s = selectionInBlock();
  state.selection = s;
  if (!s) {
    box.hidden = true;
    return;
  }
  $("[data-selection-text]").textContent = `“${s.text.slice(0, 60)}${s.text.length > 60 ? "…" : ""}”`;
  const to = $("[data-add-to]");
  to.replaceChildren(el("option", { value: "", text: "Add to field…" }), ...(state.view?.fields ?? []).map((f) => el("option", { value: f.id, text: f.label })));
  box.hidden = false;
}

// ------------------------------------------------------------ step 2: fields

async function mapping(ops, undoOps) {
  try {
    const v = await call(sess("/mapping"), {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ version: state.view.version, ops }),
    });
    if (undoOps) {
      state.undo.push(undoOps);
      if (state.undo.length > 30) state.undo.shift();
    }
    apply(v);
  } catch (e) {
    notice("[data-stage]", e.message, "error");
    if (e.code === "stale") apply(await call(sess("/analysis")));
  }
}

function update(f, patch) {
  const undo = {};
  for (const k of Object.keys(patch)) undo[k] = f[k];
  return mapping([{ op: "update", fieldId: f.id, ...patch }], [{ op: "update", fieldId: f.id, ...undo }]);
}

function focusField(id) {
  state.focusField = id;
  renderMap();
  const card = $(`[data-field-card="${CSS.escape(id)}"]`);
  card?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  const f = state.view.fields.find((x) => x.id === id);
  const occ = f?.occurrences[0];
  if (occ && occ.documentId !== state.activeDoc) {
    state.activeDoc = occ.documentId;
    renderMap();
  }
  $(`[data-preview] mark[data-field="${CSS.escape(id)}"], [data-preview] .docint-slot[data-block="${CSS.escape(occ?.blankSlotId ?? "")}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
}

function fieldCard(f) {
  const docs = state.view.documents;
  const docName = (id) => docs.find((d) => d.id === id)?.fileName ?? "document";
  const type = el("select", { "aria-label": "Type", onchange: (e) => update(f, { type: e.target.value }) }, TYPES.map(([v, l]) => el("option", { value: v, text: l, selected: v === f.type })));
  const label = el("input", { class: "docint-input", value: f.label, "aria-label": "Field name", onchange: (e) => update(f, { label: e.target.value }) });
  const key = el("input", { class: "docint-input docint-mono", value: f.key, "aria-label": "Field key", onchange: (e) => update(f, { key: e.target.value }) });
  const group = el("input", { class: "docint-input", value: f.group, "aria-label": "Group", onchange: (e) => update(f, { group: e.target.value }) });
  const required = el("label", { class: "docint-check" }, el("input", { type: "checkbox", checked: f.required, onchange: (e) => update(f, { required: e.target.checked }) }), "Required");
  const options =
    f.type === "select"
      ? el("input", { class: "docint-input", value: f.options.join(", "), placeholder: "Options, separated by commas", "aria-label": "Options", onchange: (e) => update(f, { options: e.target.value.split(",").map((s) => s.trim()).filter(Boolean) }) })
      : null;
  const statusBtn = (s, text) =>
    el("button", { type: "button", class: "docint-chip", "aria-pressed": String(f.status === s), onclick: () => update(f, { status: s }) }, text);
  const occ = el(
    "ul",
    { class: "docint-occ" },
    f.occurrences.map((o) =>
      el(
        "li",
        {},
        el("button", { type: "button", class: "docint-evidence", onclick: () => { state.activeDoc = o.documentId; focusField(f.id); } }, o.blankSlotId ? `Blank slot · ${docName(o.documentId)}` : `“${o.text}” · ${docName(o.documentId)}`),
        f.occurrences.length > 1 ? el("button", { type: "button", class: "text-link", text: "Split", onclick: () => mapping([{ op: "split", fieldId: f.id, index: o.index }]) }) : null,
        el("button", { type: "button", class: "text-link", text: "Remove", onclick: () => mapping([{ op: "remove_occurrence", fieldId: f.id, index: o.index }]) }),
      ),
    ),
  );
  const others = state.view.fields.filter((x) => x.id !== f.id);
  const merge = others.length
    ? el(
        "select",
        { "aria-label": "Same field as", onchange: (e) => e.target.value && mapping([{ op: "merge", fieldId: f.id, intoFieldId: e.target.value }]) },
        el("option", { value: "", text: "Same field as…" }),
        others.map((x) => el("option", { value: x.id, text: x.label })),
      )
    : null;
  return el(
    "li",
    { class: "docint-field", "data-field-card": f.id, "data-status": f.status, "data-focus": String(state.focusField === f.id), onclick: (e) => { if (e.target === e.currentTarget) focusField(f.id); } },
    el("div", { class: "docint-field-top" }, label, el("span", { class: "docint-status", "data-status": f.status, text: STATUS_LABEL[f.status] })),
    el("div", { class: "docint-field-meta" }, el("span", { class: "docint-muted", text: f.provenance === "model" ? "Suggested by the model" : f.provenance === "pattern" ? "Placeholder in the document" : "Added by you" }), f.conflict ? el("span", { class: "docint-warn", text: "Different example values" }) : null),
    f.note ? el("p", { class: "docint-note", text: f.note }) : null,
    el("div", { class: "docint-field-grid" }, el("label", {}, "Key", key), el("label", {}, "Type", type), el("label", {}, "Group", group), required),
    options,
    occ,
    ...fieldExtras(f),
    el("div", { class: "docint-field-actions" }, statusBtn("confirmed", "Confirm"), statusBtn("fixed", "Fixed wording"), statusBtn("not_applicable", "Not applicable"), statusBtn("needs_review", "Review later"), merge),
  );
}

// Lists: a table row that repeats once per entry (directors, transferors).
function renderLists() {
  const box = $("[data-lists]");
  if (!box) return;
  const lists = state.view?.repeats ?? [];
  box.replaceChildren();
  if (!lists.length) return;
  const label = (id) => state.view.fields.find((f) => f.id === id)?.label;
  box.append(
    el("h3", { class: "docint-h", text: `Lists (${lists.length})` }),
    el(
      "ul",
      { class: "docint-lists" },
      lists.map((g) =>
        el(
          "li",
          {},
          el("input", { class: "docint-input", value: g.label, "aria-label": "List name", onchange: (e) => mapping([{ op: "update_repeat", repeatId: g.id, label: e.target.value }]) }),
          el("p", { class: "docint-muted", text: `One table row per entry: ${g.fieldIds.map(label).filter(Boolean).join(", ")}.${g.dropBlockIds.length ? " Example rows from the original are removed." : ""}` }),
          el("button", { type: "button", class: "text-link", text: "Stop repeating", onclick: () => mapping([{ op: "remove_repeat", repeatId: g.id }]) }),
        ),
      ),
    ),
  );
}

// Printed text a PDF field would cover: only placeholders are covered unless the reviewer says so.
const PDF_PLACEHOLDER = /^(\s*|[_.·…\-–—\s]{2,}|[xX]{2,12}|(?:DD|dd)[ ./-]?(?:MM|mm)[ ./-]?(?:YYYY|yyyy|YY|yy)|\[[^\]]{1,60}\]|\{\{[^}]{1,60}\}\}|<<[^>]{1,60}>>|«[^»]{1,60}»)$/;

function fieldExtras(f) {
  const docs = state.view.documents;
  const out = [];
  const inList = (state.view.repeats ?? []).find((g) => g.fieldIds.includes(f.id));
  const tableOcc = f.occurrences.find((o) => {
    const d = docs.find((x) => x.id === o.documentId);
    const b = d?.format === "docx" ? d.blocks.find((x) => x.id === (o.blockId ?? o.blankSlotId)) : null;
    return !!b?.table;
  });
  if (inList) out.push(el("p", { class: "docint-muted", text: `Column of the list “${inList.label}”.` }));
  else if (tableOcc && f.occurrences.length === 1)
    out.push(el("button", { type: "button", class: "text-link", text: "Repeat its table row as a list", onclick: () => mapping([{ op: "make_repeat", documentId: tableOcc.documentId, blockId: tableOcc.blockId ?? tableOcc.blankSlotId }]) }));
  const printed = f.occurrences.some((o) => docs.find((d) => d.id === o.documentId)?.format === "pdf" && o.text !== undefined && !PDF_PLACEHOLDER.test(o.text));
  if (printed)
    out.push(
      el(
        "label",
        { class: "docint-check docint-cover" },
        el("input", { type: "checkbox", checked: !!f.coverPrinted, onchange: (e) => update(f, { coverPrinted: e.target.checked }) }),
        "This printed text is only a placeholder: write over it in the PDF. (The covered words stay hidden inside the file, so never use this for real client details.)",
      ),
    );
  return out;
}

function renderReview() {
  const box = $("[data-review]");
  box.replaceChildren();
  // Conflicts between a template and supporting evidence must be decided before approval.
  const open = (state.view?.conflicts ?? []).filter((c) => !c.resolution);
  if (open.length)
    box.append(
      el("h3", { class: "docint-h", text: `Conflicts to resolve (${open.length})` }),
      el(
        "ul",
        {},
        open.map((c) =>
          el(
            "li",
            { "data-kind": "conflict" },
            el("p", { text: `${c.label}: “${c.templateValue}” in the template, “${c.supportingValue}” in ${c.documentName}.` }),
            el("button", { type: "button", class: "text-link", text: "Template is right", onclick: () => mapping([{ op: "resolve_conflict", conflictId: c.id, choice: "template" }]) }),
            el("button", { type: "button", class: "text-link", text: "Evidence is right", onclick: () => mapping([{ op: "resolve_conflict", conflictId: c.id, choice: "supporting" }]) }),
            el("button", { type: "button", class: "text-link", text: "Not the same thing", onclick: () => mapping([{ op: "resolve_conflict", conflictId: c.id, choice: "dismissed" }]) }),
          ),
        ),
      ),
    );
  // A suggestion disappears once a field covers its place.
  const covered = (r) => r.anchor && state.view.fields.some((f) => f.occurrences.some((o) => o.documentId === r.documentId && o.blockId === r.anchor.blockId && o.start < r.anchor.end && r.anchor.start < o.end));
  const items = (state.view?.reviewItems ?? []).filter((r) => !covered(r) && (r.kind !== "possible_occurrence" || (r.fieldId && state.view.fields.some((f) => f.id === r.fieldId))));
  if (!items.length) return;
  const docName = (id) => state.view.documents.find((d) => d.id === id)?.fileName ?? "";
  box.append(
    el("h3", { class: "docint-h", text: `Suggestions to review (${items.length})` }),
    el(
      "ul",
      {},
      items.slice(0, 20).map((r) =>
        el(
          "li",
          { "data-kind": r.kind },
          el("p", { text: r.reason }),
          el("span", { class: "docint-muted", text: docName(r.documentId) }),
          r.kind === "possible_merge" && r.fieldId && r.mergeIntoId
            ? el("button", { type: "button", class: "text-link", text: "Merge", onclick: () => mapping([{ op: "merge", fieldId: r.fieldId, intoFieldId: r.mergeIntoId }]) })
            : r.kind === "candidate" && r.anchor
            ? el("button", { type: "button", class: "text-link", text: "Add as field", onclick: () => mapping([{ op: "add_field", documentId: r.documentId, blockId: r.anchor.blockId, start: r.anchor.start, end: r.anchor.end, label: r.suggestedLabel, type: r.suggestedType }]) })
            : r.kind === "possible_occurrence" && r.anchor
            ? el("button", { type: "button", class: "text-link", text: "Add to field", onclick: () => mapping([{ op: "add_occurrence", fieldId: r.fieldId, documentId: r.documentId, blockId: r.anchor.blockId, start: r.anchor.start, end: r.anchor.end }]) })
            : el("button", { type: "button", class: "text-link", text: "Show", onclick: () => { state.activeDoc = r.documentId; renderMap(); $(`[data-preview] [data-block="${CSS.escape(r.blockId)}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" }); } }),
        ),
      ),
    ),
  );
}

function renderMap() {
  const v = state.view;
  if (!v) return;
  if (!state.activeDoc || !v.documents.some((d) => d.id === state.activeDoc)) state.activeDoc = v.documents[0]?.id ?? null;
  const list = $("[data-doclist]");
  list.replaceChildren(
    ...v.documents.map((d) =>
      el(
        "li",
        {},
        el(
          "button",
          { type: "button", "aria-current": String(d.id === state.activeDoc), onclick: () => { state.activeDoc = d.id; renderMap(); } },
          el("span", { class: "docint-file-name", text: d.fileName }),
          el("span", { class: "docint-muted", text: d.analysis.status === "done" ? `${d.analysis.documentType || "Document"} · analysed` : d.analysis.status === "error" ? d.analysis.error : d.analysis.status === "running" ? "Analysing…" : "Not analysed" }),
          d.generationBlockers.length ? el("span", { class: "docint-warn", text: d.generationBlockers[0] }) : null,
          d.warnings.length ? el("span", { class: "docint-muted", text: d.warnings.join(" ") }) : null,
        ),
      ),
    ),
  );
  renderPreview();
  const fl = $("[data-fieldlist]");
  const fields = [...v.fields].sort((a, b) => (a.group || "").localeCompare(b.group || ""));
  fl.replaceChildren(...fields.map(fieldCard));
  renderLists();
  const counts = { confirmed: 0, needs_review: 0 };
  for (const f of v.fields) counts[f.status] = (counts[f.status] ?? 0) + 1;
  $("[data-field-count]").textContent = v.fields.length ? `${v.fields.length} · ${counts.confirmed} confirmed · ${counts.needs_review} to review` : "";
  renderReview();
  $("[data-undo]").disabled = !state.undo.length;
  const problems = $("[data-problems]");
  problems.replaceChildren(...(v.approvalProblems ?? []).map((p) => el("li", { text: p })));
  $("[data-approve]").disabled = !!(v.approvalProblems ?? []).length || !v.fields.length;
  $("[data-approve]").textContent = CFG.hosted ? "Approve and save to library" : v.approved ? "Template approved" : "Approve template";
}

// ------------------------------------------------------------ step 3

function checkForm() {
  $("[data-generate]").disabled = !state.form?.complete();
}

function renderPopulate() {
  const a = state.view?.approved;
  const form = $("[data-form]");
  if (!a) {
    form.replaceChildren();
    state.form = null;
    return;
  }
  if (!a.generatable) {
    form.replaceChildren(el("p", { class: "docint-note", text: "None of these places can be filled: PDF places that hold printed example text are listed in the field report instead. Download the template bundle on the next step." }));
    $("[data-generate]").disabled = true;
    $("[data-use-examples]").hidden = true;
    return;
  }
  $("[data-use-examples]").hidden = false;
  state.form = buildForm(form, {
    fields: a.fields,
    lists: a.lists ?? [],
    values: state.values,
    showExamples: true,
    onChange: (v) => {
      state.values = v;
      if (state.view?.outputs?.some((o) => o.name !== "template-bundle.zip")) notice("[data-generate-notice]", "Values changed: generate again to update the files.");
      checkForm();
    },
  });
  state.values = state.form.values;
  checkForm();
}

function useExamples() {
  const a = state.view?.approved;
  if (!a) return;
  // A placeholder in the original ([Client Name], ____, xx) is not an example value.
  let blanks = 0;
  const inList = new Set((a.lists ?? []).flatMap((g) => g.fieldKeys));
  for (const f of a.fields) {
    if (inList.has(f.key)) continue;
    if (String(state.values[f.key] ?? "").trim()) continue;
    if (f.type === "date" || !f.example || isPlaceholder(f.example)) { blanks++; continue; }
    state.values[f.key] = f.example;
  }
  renderPopulate();
  notice("[data-generate-notice]", `Filled with the example values from the original document${blanks ? `; ${blanks} field${blanks === 1 ? " was a blank or date" : "s were blanks or dates"} in the original and still need${blanks === 1 ? "s" : ""} a value` : ""}. Replace them before generating a real document.`);
}

async function generate() {
  const a = state.view.approved;
  $("[data-generate]").disabled = true;
  notice("[data-generate-notice]", "Generating and checking the document…");
  try {
    const r = await call(sess("/generate"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ approvedVersion: a.version, values: state.values }) });
    apply(r.view);
    notice("[data-generate-notice]", `Generated and verified in ${(r.renderMs / 1000).toFixed(1)} s.`);
    setStep("export");
  } catch (e) {
    notice("[data-generate-notice]", e.message, "error");
  } finally {
    checkForm();
  }
}

// ------------------------------------------------------------ step 4

function renderExport() {
  const v = state.view;
  const outs = $("[data-outputs]");
  const man = $("[data-manifest]");
  outs.replaceChildren();
  man.replaceChildren();
  if (!v?.outputs?.length) return;
  for (const o of v.outputs) {
    const isBundle = o.id === v.approved?.templateBundleId;
    outs.append(
      el(
        "li",
        {},
        el("span", { class: "docint-file-name", text: o.name }),
        el("span", { class: "docint-muted", text: isBundle ? "Reusable template: Word templates, field schema, approved mappings and the field report" : o.name.endsWith(".zip") ? "All generated documents" : "Editable Word document, marked DEMO / DRAFT — FOR REVIEW" }),
        el("a", { class: "btn btn-primary", href: `${API}${sess(`/outputs/${encodeURIComponent(o.id)}`)}`, download: o.name }, "Download"),
      ),
    );
  }
  const m = v.manifest;
  if (m) {
    const rows = [
      ["Generated", new Date(m.generatedAt).toLocaleString()],
      ["Schema version", m.schemaVersion],
      ["Mapping version", String(m.mappingVersion)],
      ["Fields filled", String(m.validatedFields)],
      ["Optional fields left blank", String(m.unresolvedOptionalFields)],
    ];
    for (const [name, r] of Object.entries(m.validation)) {
      rows.push([name, `${r.staticPassagesChecked} unchanged passages verified · ${r.editedPassages} edited · ${r.staticMismatches} differences · draft marker ${r.draftMarker ? "present" : "missing"}`]);
    }
    for (const i of m.inputs) rows.push([`Source ${i.fileName}`, `SHA-256 ${i.sha256.slice(0, 16)}…`]);
    man.append(el("h3", { class: "docint-h", text: "Output manifest" }), el("dl", {}, rows.flatMap(([k, val]) => [el("dt", { text: k }), el("dd", { text: val })])));
    man.append(el("ul", { class: "docint-limits" }, m.limitations.map((l) => el("li", { text: l }))));
  }
  for (const w of v.approved?.residualWarnings ?? []) man.append(el("p", { class: "docint-warn", text: w }));
}

async function clearSession() {
  if (state.sessionId) {
    try {
      await call(sess(), { method: "DELETE" });
    } catch {}
  }
  state.sessionId = null;
  state.view = null;
  state.values = {};
  state.undo = [];
  state.activeDoc = null;
  for (const sel of ["[data-files]", "[data-preview]", "[data-fieldlist]", "[data-review]", "[data-form]", "[data-outputs]", "[data-manifest]", "[data-stage]", "[data-problems]", "[data-doclist]"]) $(sel).replaceChildren();
  notice("[data-notice]", "Session cleared. The documents and values were deleted from the demo computer.");
  setStep("import");
  $("[data-analyse]").disabled = true;
}

// ------------------------------------------------------------ wiring

function init() {
  const drop = $("[data-drop]");
  const input = $("[data-file-input]");
  drop.addEventListener("click", () => input.click());
  drop.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); input.click(); } });
  input.addEventListener("change", () => { upload([...input.files]); input.value = ""; });
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.dataset.over = "true"; });
  drop.addEventListener("dragleave", () => { drop.dataset.over = "false"; });
  drop.addEventListener("drop", (e) => { e.preventDefault(); drop.dataset.over = "false"; upload([...e.dataTransfer.files]); });
  $("[data-samples]")?.addEventListener("click", loadSamples);
  $("[data-analyse]")?.addEventListener("click", analyse);
  document.addEventListener("selectionchange", () => { if (state.step === "map") onSelect(); });
  $("[data-add-field]")?.addEventListener("click", () => {
    const s = state.selection;
    if (!s) return;
    mapping([{ op: "add_field", documentId: state.activeDoc, blockId: s.blockId, start: s.start, end: s.end, label: s.text.slice(0, 40) }]);
    $("[data-selection]").hidden = true;
  });
  $("[data-add-to]")?.addEventListener("change", (e) => {
    const s = state.selection;
    if (!s || !e.target.value) return;
    mapping([{ op: "add_occurrence", fieldId: e.target.value, documentId: state.activeDoc, blockId: s.blockId, start: s.start, end: s.end }]);
    $("[data-selection]").hidden = true;
  });
  $("[data-undo]")?.addEventListener("click", () => {
    const ops = state.undo.pop();
    if (ops) mapping(ops);
  });
  $("[data-confirm-all]")?.addEventListener("click", () => {
    const pending = state.view.fields.filter((f) => f.status === "needs_review");
    if (pending.length) mapping(pending.map((f) => ({ op: "update", fieldId: f.id, status: "confirmed" })), pending.map((f) => ({ op: "update", fieldId: f.id, status: "needs_review" })));
  });
  $("[data-approve]")?.addEventListener("click", async () => {
    try {
      const r = await call(sess("/approve-template"), { method: "POST" });
      apply(r.view ?? r);
      if (CFG.onApproved) return CFG.onApproved(r);
      state.values = {};
      renderPopulate();
      setStep(state.view.approved?.generatable === false ? "export" : "populate");
    } catch (e) {
      notice("[data-stage]", e.message, "error");
    }
  });
  $("[data-use-examples]")?.addEventListener("click", useExamples);
  $("[data-generate]")?.addEventListener("click", generate);
  $("[data-back-to-map]")?.addEventListener("click", () => setStep("map"));
  $("[data-back-to-populate]")?.addEventListener("click", () => setStep("populate"));
  $("[data-clear]")?.addEventListener("click", clearSession);
  for (const t of $$("[data-step-tab]")) {
    t.addEventListener("click", () => {
      const s = t.dataset.stepTab;
      if (s === "import" || (s === "map" && state.view?.fields?.length) || (s === "populate" && state.view?.approved) || (s === "export" && state.view?.outputs?.length)) setStep(s);
    });
  }
  setStep("import");
  if (CFG.hosted) {
    $("[data-samples]")?.remove();
    return;
  }
  call("/status")
    .then((r) => {
      setProvider(providerLine(r.provider), !!(r.provider.online && r.provider.installed));
    })
    .catch((e) => {
      setProvider("Analysis is unavailable right now.", false);
      if (e.status === 503) showOffline();
    });
}

// The hosted app drives the workspace: open a draft, or start a new one.
window.docintWorkspace = {
  configure(cfg) {
    Object.assign(CFG, cfg);
    API = CFG.api;
  },
  async open(draftId) {
    state.sessionId = draftId;
    state.undo = [];
    state.values = {};
    state.activeDoc = null;
    const v = await call(sess());
    apply(v);
    setStep(v.fields?.length ? "map" : "import");
    $("[data-analyse]").disabled = !v.documents?.length;
  },
  reset() {
    state.sessionId = null;
    state.view = null;
    state.undo = [];
    for (const sel of ["[data-files]", "[data-preview]", "[data-fieldlist]", "[data-review]", "[data-lists]", "[data-stage]", "[data-problems]", "[data-doclist]"]) $(sel)?.replaceChildren();
    setStep("import");
    $("[data-analyse]").disabled = true;
  },
};

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init, { once: true });
else init();
