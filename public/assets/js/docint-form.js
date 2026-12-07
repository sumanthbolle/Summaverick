/*
 * docint-form.js — the value form for an approved template, shared by the demo
 * workspace, the hosted app and the client questionnaire. Typed inputs, lists
 * (repeating rows) with add/remove, Singapore identifier hints. All text is set
 * with textContent; nothing is stored in the browser.
 */
export function el(tag, attrs = {}, ...kids) {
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

// [Client Name], {{x}}, «x», <<x>>, ____, xx and DD MM YYYY mark a blank, not an example value.
const PLACEHOLDER_RE = /^(\[.*\]|\{\{.*\}\}|«.*»|<<.*>>|_+|[xX]{2,12}|(?:DD|dd)[ ./-]?(?:MM|mm)[ ./-]?(?:YYYY|yyyy|YY|yy))$/;
export const isPlaceholder = (v) => PLACEHOLDER_RE.test(String(v).trim());

export const groupName = (g) => {
  const t = String(g || "Details").replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").trim().toLowerCase();
  return t ? t[0].toUpperCase() + t.slice(1) : "Details";
};

// Singapore identifier checks (ACRA UEN, NRIC/FIN with check letter). Advisory: never blocking.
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
export function sgCheck(kind, raw) {
  const v = String(raw || "").trim().toUpperCase();
  if (!v || isPlaceholder(v)) return "";
  if (kind === "uen") return /^\d{8}[A-Z]$|^(18|19|20)\d{7}[A-Z]$|^[TSR]\d{2}[A-Z]{2}\d{4}[A-Z]$/.test(v) ? "" : "Does not look like a Singapore UEN (e.g. 201912345K or 53312345D).";
  if (kind === "nric") return nricValid(v) ? "" : /^[STFGM]\d{7}[A-Z]$/.test(v) ? "NRIC/FIN check letter does not match." : "Does not look like an NRIC/FIN (e.g. S1234567D).";
  return "";
}

const PLACEHOLDERS = { currency: "e.g. SGD 1,200.00", integer: "e.g. 1,000", decimal: "e.g. 12.5" };
let uid = 0;

function input(f, value, onInput) {
  const id = `dif_${++uid}`;
  const common = { id, "data-key": f.key, "data-type": f.type, placeholder: PLACEHOLDERS[f.type], required: f.required, class: "docint-input" };
  let n;
  if (f.type === "multiline") n = el("textarea", { ...common, rows: 3 });
  else if (f.type === "date") n = el("input", { ...common, type: "date" });
  else if (f.type === "integer") n = el("input", { ...common, inputmode: "numeric", pattern: "-?[0-9,]+" });
  else if (f.type === "decimal") n = el("input", { ...common, inputmode: "decimal" });
  else if (f.type === "boolean") n = el("select", common, el("option", { value: "", text: "—" }), el("option", { value: "Yes", text: "Yes" }), el("option", { value: "No", text: "No" }));
  else if (f.type === "select") n = el("select", common, el("option", { value: "", text: "—" }), (f.options || []).map((o) => el("option", { value: o, text: o })));
  else n = el("input", { ...common, type: "text" });
  n.value = value ?? "";
  const kind = sgKind(f);
  const hint = kind ? el("p", { class: "docint-check", role: "status", text: sgCheck(kind, n.value) }) : null;
  const handler = () => {
    if (hint) hint.textContent = sgCheck(kind, n.value);
    onInput(n.value);
  };
  n.addEventListener("input", handler);
  n.addEventListener("change", handler);
  return { id, node: n, hint };
}

/**
 * Renders the form into `container`.
 * fields: [{ key, label, type, group, required, options, example?, list? }]
 * lists:  [{ key, label, fieldKeys }]   values: { key: string | [ {col: value} ] }
 * onChange(values) after every edit. Returns { values, complete() }.
 */
export function buildForm(container, { fields, lists = [], values = {}, showExamples = false, onChange = () => {} }) {
  const state = structuredClone(values);
  const listOf = new Map(lists.flatMap((g) => g.fieldKeys.map((k) => [k, g])));
  for (const g of lists) {
    let v = state[g.key];
    if (typeof v === "string") {
      try {
        v = JSON.parse(v);
      } catch {
        v = [];
      }
    }
    state[g.key] = Array.isArray(v) && v.length ? v : [{}];
  }
  const changed = () => onChange(state);
  const exampleLine = (f) => (showExamples && f.example ? el("p", { class: "docint-muted", text: isPlaceholder(f.example) ? "A blank in the original" : `Example in the original: ${f.example}` }) : null);

  const scalar = (f) => {
    const { id, node, hint } = input(f, state[f.key], (v) => {
      state[f.key] = v;
      changed();
    });
    return el("div", { class: "docint-form-field" }, el("label", { for: id }, f.label, f.required ? el("span", { class: "docint-req", text: " required" }) : null), node, hint, exampleLine(f));
  };

  const listBlock = (g) => {
    const cols = fields.filter((f) => g.fieldKeys.includes(f.key));
    const box = el("div", { class: "docint-list" });
    const draw = () => {
      box.replaceChildren(
        ...state[g.key].map((item, i) =>
          el(
            "div",
            { class: "docint-list-item" },
            el("p", { class: "docint-list-n", text: `${groupName(g.label)} ${i + 1}` }),
            el(
              "div",
              { class: "docint-list-cols" },
              cols.map((f) => {
                const { id, node, hint } = input(f, item[f.key], (v) => {
                  item[f.key] = v;
                  changed();
                });
                return el("div", { class: "docint-form-field" }, el("label", { for: id }, f.label, f.required ? el("span", { class: "docint-req", text: " required" }) : null), node, hint);
              }),
            ),
            state[g.key].length > 1
              ? el("button", { type: "button", class: "text-link", text: "Remove", onclick: () => { state[g.key].splice(i, 1); draw(); changed(); } })
              : null,
          ),
        ),
        el("button", { type: "button", class: "btn btn-ghost docint-list-add", text: `Add ${groupName(g.label).toLowerCase().replace(/s$/, "")}`, onclick: () => { state[g.key].push({}); draw(); changed(); } }),
      );
    };
    draw();
    return el("fieldset", { class: "docint-group docint-group--list" }, el("legend", { text: groupName(g.label) }), box);
  };

  const groups = new Map();
  for (const f of fields) {
    if (listOf.has(f.key)) continue;
    if (!groups.has(f.group)) groups.set(f.group, []);
    groups.get(f.group).push(f);
  }
  container.replaceChildren(
    ...[...groups].map(([g, fs]) => el("fieldset", { class: "docint-group" }, el("legend", { text: groupName(g) }), fs.map(scalar))),
    ...lists.map(listBlock),
  );
  const complete = () =>
    fields.every((f) => {
      const g = listOf.get(f.key);
      if (!f.required) return true;
      if (g) return state[g.key].every((item) => String(item[f.key] ?? "").trim());
      return String(state[f.key] ?? "").trim();
    });
  return { values: state, complete };
}
