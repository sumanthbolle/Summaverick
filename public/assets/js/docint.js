/*
 * docint.js — the Document Intelligence workspace (/document-intelligence).
 *
 * Talks only to /api/document-intelligence on this origin (the Worker forwards
 * to the presenter's local service). Document text is always written with
 * textContent, never as HTML. Nothing is kept in localStorage or sent anywhere
 * else; Clear session deletes everything on the server and resets the page.
 */
const API = "/api/document-intelligence";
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

function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") n.className = v;
    else if (k === "text") n.textContent = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat()) if (k !== null && k !== undefined) n.append(k);
  return n;
}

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

const sess = (p = "") => `/sessions/${encodeURIComponent(state.sessionId)}${p}`;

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
  const v = await call("/sessions", { method: "POST" });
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
  prov.textContent = text;
  prov.hidden = !text;
  prov.dataset.online = String(online);
}

function apply(v) {
  state.view = v;
  setProvider(providerLine(v.provider), !!(v.provider?.online && v.provider?.installed));
  renderFiles();
  renderMap();
  renderPopulate();
  renderExport();
}

// ------------------------------------------------------------ step 1

function renderFiles() {
  const list = $("[data-files]");
  list.replaceChildren();
  const docs = state.view?.documents ?? [];
  for (const d of docs) {
    const role = el(
      "select",
      { "aria-label": `Role of ${d.fileName}`, disabled: true },
      el("option", { value: "template", text: "Template source", selected: d.role === "template" }),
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
    const { jobId } = await call(sess("/analyse"), { method: "POST" });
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
    el("div", { class: "docint-field-actions" }, statusBtn("confirmed", "Confirm"), statusBtn("fixed", "Fixed wording"), statusBtn("not_applicable", "Not applicable"), statusBtn("needs_review", "Review later"), merge),
  );
}

function renderReview() {
  const box = $("[data-review]");
  box.replaceChildren();
  const items = (state.view?.reviewItems ?? []).filter((r) => r.kind !== "possible_occurrence" || (r.fieldId && state.view.fields.some((f) => f.id === r.fieldId)));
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
          r.kind === "possible_occurrence" && r.anchor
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
  const counts = { confirmed: 0, needs_review: 0 };
  for (const f of v.fields) counts[f.status] = (counts[f.status] ?? 0) + 1;
  $("[data-field-count]").textContent = v.fields.length ? `${v.fields.length} · ${counts.confirmed} confirmed · ${counts.needs_review} to review` : "";
  renderReview();
  $("[data-undo]").disabled = !state.undo.length;
  const problems = $("[data-problems]");
  problems.replaceChildren(...(v.approvalProblems ?? []).map((p) => el("li", { text: p })));
  $("[data-approve]").disabled = !!(v.approvalProblems ?? []).length || !v.fields.length;
  $("[data-approve]").textContent = v.approved ? "Template approved" : "Approve template";
}

// ------------------------------------------------------------ step 3

// Singapore identifier checks (ACRA UEN, NRIC/FIN with check letter). Advisory: shown under the field, never blocking.
function sgKind(f) {
  const t = `${f.key} ${f.label}`.toLowerCase();
  if (/\buen\b|_uen\b|\buen_|registration.?n(o|umber)/.test(t)) return "uen";
  if (/nric|\bfin\b|_fin\b|\bfin_/.test(t)) return "nric";
  return null;
}
function nricValid(v) {
  const m = /^([STFGM])(\d{7})([A-Z])$/.exec(v);
  if (!m) return false;
  const w = [2, 7, 6, 5, 4, 3, 2];
  let sum = [...m[2]].reduce((acc, d, i) => acc + Number(d) * w[i], 0);
  if (m[1] === "T" || m[1] === "G") sum += 4;
  if (m[1] === "M") sum += 3;
  const table = m[1] === "S" || m[1] === "T" ? "JZIHGFEDCBA" : m[1] === "M" ? "KLJNPQRTUWX" : "XWUTRQPNMLK";
  return table[m[1] === "M" ? 10 - (sum % 11) : sum % 11] === m[3];
}
function sgCheck(kind, raw) {
  const v = String(raw || "").trim().toUpperCase();
  if (!v || isPlaceholder(v)) return "";
  if (kind === "uen") return /^\d{8}[A-Z]$|^(18|19|20)\d{7}[A-Z]$|^[TSR]\d{2}[A-Z]{2}\d{4}[A-Z]$/.test(v) ? "" : "Does not look like a Singapore UEN (e.g. 201912345K or 53312345D).";
  if (kind === "nric") return nricValid(v) ? "" : /^[STFGM]\d{7}[A-Z]$/.test(v) ? "NRIC/FIN check letter does not match." : "Does not look like an NRIC/FIN (e.g. S1234567D).";
  return "";
}

function inputFor(f) {
  const id = `v_${f.key}`;
  const placeholder = { currency: "e.g. SGD 1,200.00", integer: "e.g. 1,000", decimal: "e.g. 12.5" }[f.type];
  const common = { id, name: f.key, "data-key": f.key, "data-type": f.type, placeholder, required: f.required, oninput: onValue, onchange: onValue };
  let input;
  if (f.type === "multiline") input = el("textarea", { ...common, rows: 3, class: "docint-input" });
  else if (f.type === "date") input = el("input", { ...common, type: "date", class: "docint-input" });
  else if (f.type === "integer") input = el("input", { ...common, inputmode: "numeric", pattern: "-?[0-9,]+", class: "docint-input" });
  else if (f.type === "decimal") input = el("input", { ...common, inputmode: "decimal", class: "docint-input" });
  else if (f.type === "boolean") input = el("select", { ...common, class: "docint-input" }, el("option", { value: "", text: "—" }), el("option", { value: "Yes", text: "Yes" }), el("option", { value: "No", text: "No" }));
  else if (f.type === "select") input = el("select", { ...common, class: "docint-input" }, el("option", { value: "", text: "—" }), f.options.map((o) => el("option", { value: o, text: o })));
  else input = el("input", { ...common, type: "text", class: "docint-input" });
  input.value = state.values[f.key] ?? "";
  const kind = sgKind(f);
  const hint = kind ? el("p", { class: "docint-check", "data-check": f.key, role: "status", text: sgCheck(kind, input.value) }) : null;
  if (kind) input.dataset.sg = kind;
  return el(
    "div",
    { class: "docint-form-field" },
    el("label", { for: id }, f.label, f.required ? el("span", { class: "docint-req", text: " required" }) : null),
    input,
    hint,
    f.example ? el("p", { class: "docint-muted", text: isPlaceholder(f.example) ? "A blank in the original" : `Example in the original: ${f.example}` }) : null,
  );
}

function onValue(e) {
  state.values[e.target.dataset.key] = e.target.value;
  if (e.target.dataset.sg) {
    const hint = $(`[data-check="${CSS.escape(e.target.dataset.key)}"]`);
    if (hint) hint.textContent = sgCheck(e.target.dataset.sg, e.target.value);
  }
  // A change makes any earlier output stale.
  if (state.view?.outputs?.some((o) => o.name !== "template-bundle.zip")) notice("[data-generate-notice]", "Values changed: generate again to update the files.");
  checkForm();
}

function checkForm() {
  const a = state.view?.approved;
  const ok = !!a && a.fields.every((f) => !f.required || (state.values[f.key] ?? "").trim());
  $("[data-generate]").disabled = !ok;
}

function renderPopulate() {
  const a = state.view?.approved;
  const form = $("[data-form]");
  if (!a) {
    form.replaceChildren();
    return;
  }
  if (!a.generatable) {
    // PDFs only: analysis is the result. The template bundle carries the schema and the field report.
    form.replaceChildren(el("p", { class: "docint-note", text: "These documents are PDFs, which are analysis-only in this demo: there is no Word file to fill. Download the template bundle on the next step for the field schema and the report of where each field was found." }));
    $("[data-generate]").disabled = true;
    $("[data-use-examples]").hidden = true;
    return;
  }
  $("[data-use-examples]").hidden = false;
  const groups = new Map();
  for (const f of a.fields) {
    if (!groups.has(f.group)) groups.set(f.group, []);
    groups.get(f.group).push(f);
  }
  form.replaceChildren(...[...groups].map(([g, fs]) => el("fieldset", { class: "docint-group" }, el("legend", { text: groupName(g) }), fs.map(inputFor))));
  checkForm();
}

// [Client Name], {{x}}, «x», <<x>>, ____ and xx mark a blank, not an example value.
const PLACEHOLDER_RE = /^(\[.*\]|\{\{.*\}\}|«.*»|<<.*>>|_+|[xX]{2,4})$/;
const isPlaceholder = (v) => PLACEHOLDER_RE.test(String(v).trim());
// Model group names arrive as "resolution_details" or "header": show them as words.
const groupName = (g) => {
  const t = String(g || "Details").replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").trim().toLowerCase();
  return t ? t[0].toUpperCase() + t.slice(1) : "Details";
};

function useExamples() {
  const a = state.view?.approved;
  if (!a) return;
  // A placeholder in the original ([Client Name], ____, xx) is not an example value.
  let blanks = 0;
  for (const f of a.fields) {
    if ((state.values[f.key] ?? "").trim()) continue;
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
  $("[data-samples]").addEventListener("click", loadSamples);
  $("[data-analyse]").addEventListener("click", analyse);
  document.addEventListener("selectionchange", () => { if (state.step === "map") onSelect(); });
  $("[data-add-field]").addEventListener("click", () => {
    const s = state.selection;
    if (!s) return;
    mapping([{ op: "add_field", documentId: state.activeDoc, blockId: s.blockId, start: s.start, end: s.end, label: s.text.slice(0, 40) }]);
    $("[data-selection]").hidden = true;
  });
  $("[data-add-to]").addEventListener("change", (e) => {
    const s = state.selection;
    if (!s || !e.target.value) return;
    mapping([{ op: "add_occurrence", fieldId: e.target.value, documentId: state.activeDoc, blockId: s.blockId, start: s.start, end: s.end }]);
    $("[data-selection]").hidden = true;
  });
  $("[data-undo]").addEventListener("click", () => {
    const ops = state.undo.pop();
    if (ops) mapping(ops);
  });
  $("[data-confirm-all]").addEventListener("click", () => {
    const pending = state.view.fields.filter((f) => f.status === "needs_review");
    if (pending.length) mapping(pending.map((f) => ({ op: "update", fieldId: f.id, status: "confirmed" })), pending.map((f) => ({ op: "update", fieldId: f.id, status: "needs_review" })));
  });
  $("[data-approve]").addEventListener("click", async () => {
    try {
      apply(await call(sess("/approve-template"), { method: "POST" }));
      state.values = {};
      renderPopulate();
      setStep(state.view.approved?.generatable === false ? "export" : "populate");
    } catch (e) {
      notice("[data-stage]", e.message, "error");
    }
  });
  $("[data-use-examples]").addEventListener("click", useExamples);
  $("[data-generate]").addEventListener("click", generate);
  $("[data-back-to-map]").addEventListener("click", () => setStep("map"));
  $("[data-back-to-populate]").addEventListener("click", () => setStep("populate"));
  $("[data-clear]").addEventListener("click", clearSession);
  for (const t of $$("[data-step-tab]")) {
    t.addEventListener("click", () => {
      const s = t.dataset.stepTab;
      if (s === "import" || (s === "map" && state.view?.fields?.length) || (s === "populate" && state.view?.approved) || (s === "export" && state.view?.outputs?.length)) setStep(s);
    });
  }
  setStep("import");
  call("/status")
    .then((r) => {
      setProvider(providerLine(r.provider), !!(r.provider.online && r.provider.installed));
    })
    .catch((e) => {
      setProvider("Analysis is unavailable right now.", false);
      if (e.status === 503) showOffline();
    });
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init, { once: true });
else init();
