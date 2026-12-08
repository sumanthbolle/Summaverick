/*
 * transform.js — Summaverick Transform (/transform): one application per transaction.
 * Shares sign-in, firm workspace, template library/builder and team with the
 * Document Intelligence app; applications replace jobs.
 *
 * (Originally docint-app.js — Summaverick Document Intelligence (hosted).
 *
 * Sign in by email link, pick the firm's workspace, build templates (the same
 * workspace as the demo, saved to the firm's library), run jobs: values,
 * client questionnaire, draft documents, approval, signature, completion.
 * All text is written with textContent. Nothing is stored in the browser
 * beyond the session cookie.
 */
import { buildForm, el, groupName } from "./docint-form.js";

const $ = (s, r = document) => r.querySelector(s);
const API = "/api/docint";
const app = { me: null, org: null, role: null, view: "jobs", job: null, form: null, dirty: false, poc: false, demoSource: null };

async function call(path, opts = {}) {
  const res = await fetch(API + path, { credentials: "same-origin", ...opts });
  const type = res.headers.get("content-type") || "";
  const body = type.includes("application/json") ? await res.json() : null;
  if (!res.ok) {
    const e = new Error(body?.message || `Request failed (${res.status}).`);
    e.status = res.status;
    e.code = body?.error;
    throw e;
  }
  return body;
}
const jsonBody = (o) => ({ headers: { "content-type": "application/json" }, body: JSON.stringify(o) });
const orgPath = (p = "") => `/orgs/${encodeURIComponent(app.org)}${p}`;
const fmtDate = (ms) => (ms ? new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "—");
const STATUS = { draft: "Draft", awaiting_client: "With client", in_review: "In review", approved: "Approved", signing: "Signing", completed: "Completed", cancelled: "Cancelled" };
const PIPE = ["draft", "awaiting_client", "in_review", "approved", "signing", "completed"];

function say(text, kind = "") {
  const n = $("[data-app-notice]");
  n.textContent = text || "";
  n.dataset.kind = kind;
  if (text) n.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

function show(section) {
  for (const s of document.querySelectorAll("[data-app-view]")) s.hidden = s.dataset.appView !== section;
  for (const t of document.querySelectorAll("[data-app-tab]")) t.setAttribute("aria-current", String(t.dataset.appTab === section));
  app.view = section;
}

// ------------------------------------------------------------ sign in

function signIn() {
  $("[data-app-shell]").hidden = true;
  $("[data-app-onboard]").hidden = true;
  $("[data-app-signin]").hidden = false;
  const form = $("[data-signin-form]");
  form.onsubmit = async (e) => {
    e.preventDefault();
    const email = form.email.value.trim();
    const params = new URLSearchParams(location.search);
    const next = params.get("invite") ? `/document-intelligence/app?invite=${params.get("invite")}` : "/transform";
    try {
      const res = await fetch("/api/auth/magic", { method: "POST", credentials: "same-origin", ...jsonBody({ email, next }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        $("[data-signin-done]").hidden = false;
        $("[data-signin-done]").textContent = body.message || "Could not sign in. Try again.";
        return;
      }
      // Local development: the server returns the link instead of emailing it.
      if (body.devLink) {
        location.href = body.devLink;
        return;
      }
      $("[data-signin-done]").hidden = false;
      $("[data-signin-done]").textContent = `Check ${email} for a sign-in link. It expires in 15 minutes.`;
    } catch {
      $("[data-signin-done]").hidden = false;
      $("[data-signin-done]").textContent = "Could not send the link. Try again.";
    }
  };
}

// ------------------------------------------------------------ workspace (firm)

async function load() {
  // POC demo (DOCINT_POC=1): no sign-in. Attach the shared demo firm and skip auth.
  try {
    const d = await fetch("/api/transform/demo", { method: "POST", credentials: "same-origin", headers: { origin: location.origin } });
    if (d.ok) {
      const body = await d.json();
      app.poc = true;
      app.demoSource = body.source;
    }
  } catch { /* demo off */ }
  try {
    app.me = await call("/me");
  } catch (e) {
    if (e.status === 401) return signIn();
    return say(e.message, "error");
  }
  const invite = new URLSearchParams(location.search).get("invite");
  if (invite) {
    try {
      const r = await call("/invites/accept", { method: "POST", ...jsonBody({ token: invite }) });
      history.replaceState(null, "", "/transform");
      app.me = await call("/me");
      app.org = r.orgId;
    } catch (e) {
      say(e.message, "error");
    }
  }
  $("[data-app-signin]").hidden = true;
  $("[data-user-email]").textContent = app.me.user.email;
  if (!app.me.orgs.length) return onboard();
  const hash = new URLSearchParams(location.hash.slice(1));
  app.org = app.org || hash.get("org") || app.me.orgs[0].id;
  if (!app.me.orgs.some((o) => o.id === app.org)) app.org = app.me.orgs[0].id;
  app.role = app.me.orgs.find((o) => o.id === app.org).role;
  $("[data-app-onboard]").hidden = true;
  $("[data-app-shell]").hidden = false;
  const sw = $("[data-org-switch]");
  sw.replaceChildren(...app.me.orgs.map((o) => el("option", { value: o.id, text: o.name, selected: o.id === app.org })));
  sw.onchange = () => {
    app.org = sw.value;
    app.role = app.me.orgs.find((o) => o.id === app.org).role;
    openApps();
  };
  for (const t of document.querySelectorAll("[data-app-tab]")) t.hidden = t.dataset.appTab === "activity" && app.role === "member";
  window.docintWorkspace?.configure({ api: `${API}${orgPath()}`, collection: "drafts", hosted: true, onApproved, draftName: () => $("[data-draft-name]").value.trim() });
  if (hash.get("app")) return openApp(hash.get("app"));
  openApps();
}

function onboard() {
  $("[data-app-shell]").hidden = true;
  $("[data-app-onboard]").hidden = false;
  const f = $("[data-onboard-form]");
  f.onsubmit = async (e) => {
    e.preventDefault();
    try {
      const r = await call("/orgs", { method: "POST", ...jsonBody({ name: f.firm.value }) });
      app.org = r.org.id;
      await load();
    } catch (err) {
      say(err.message, "error");
    }
  };
}

// ------------------------------------------------------------ templates

async function openTemplates() {
  show("templates");
  const [{ templates }, { drafts }] = await Promise.all([call(orgPath("/templates")), call(orgPath("/drafts"))]);
  const lib = $("[data-templates]");
  lib.replaceChildren(
    ...(templates.length
      ? templates.map((t) =>
          el(
            "li",
            { class: "docint-card" },
            el("div", {}, el("h3", { text: t.name }), el("p", { class: "docint-muted", text: `Version ${t.version} · ${t.fieldCount} fields · ${t.documents.map((d) => d.fileName).join(", ")} · approved ${fmtDate(t.approvedAt)}` })),
            el(
              "div",
              { class: "docint-card-actions" },
              
              el("button", { type: "button", class: "btn btn-ghost", text: "Revise", onclick: () => revise(t) }),
              el("a", { class: "text-link", href: `${API}${orgPath(`/templates/${t.id}/bundle`)}`, text: "Download bundle" }),
              app.role !== "member" ? el("button", { type: "button", class: "text-link", text: "Archive", onclick: () => archive(t) }) : null,
            ),
          ),
        )
      : [el("li", { class: "docint-empty", text: "No templates yet. Upload a document your firm reuses to build the first one." })]),
  );
  const dl = $("[data-drafts]");
  dl.replaceChildren(
    ...drafts.map((d) =>
      el(
        "li",
        { class: "docint-row" },
        el("span", { text: d.name }),
        el("span", { class: "docint-muted", text: `Updated ${fmtDate(d.updated_at)} · deleted automatically after ${fmtDate(d.expires_at)}` }),
        el("button", { type: "button", class: "text-link", text: "Continue", onclick: () => openBuilder(d.id, d.name) }),
        el("button", { type: "button", class: "text-link", text: "Delete", onclick: async () => { await call(orgPath(`/drafts/${d.id}`), { method: "DELETE" }); openTemplates(); } }),
      ),
    ),
  );
  $("[data-drafts-wrap]").hidden = !drafts.length;
}

async function openBuilder(draftId, name) {
  show("builder");
  $("[data-draft-name]").value = name || "";
  if (draftId) await window.docintWorkspace.open(draftId);
  else window.docintWorkspace.reset();
}

async function revise(t) {
  const v = await call(orgPath(`/templates/${t.id}/revise`), { method: "POST" });
  openBuilder(v.sessionId, t.name);
}

async function archive(t) {
  if (!confirm(`Archive “${t.name}”? Existing jobs keep working; it can no longer start new jobs.`)) return;
  await call(orgPath(`/templates/${t.id}`), { method: "DELETE" });
  openTemplates();
}

function onApproved(r) {
  say(`Template saved to your library (version ${r.version}).`);
  openTemplates();
}

// ------------------------------------------------------------ applications (Summaverick Transform)

const TR = "/api/transform";
const trPath = (p = "") => `${TR}/orgs/${encodeURIComponent(app.org)}${p}`;
async function tcall(path, opts = {}) {
  const res = await fetch(trPath(path), { credentials: "same-origin", ...opts });
  const body = (res.headers.get("content-type") || "").includes("json") ? await res.json() : null;
  if (!res.ok) {
    const e = new Error(body?.message || `Request failed (${res.status}).`);
    e.status = res.status;
    e.code = body?.error;
    throw e;
  }
  return body;
}
const STATE_LABEL = { CREATED: "Adding sources", PROCESSING: "Reading", REVIEW: "Review information", TEMPLATE_SELECTION: "Choose documents", GENERATING: "Generating", GENERATED: "Drafts ready", APPROVED: "Approved", CLOSED_COMPLETE: "Closed", FAILED: "Needs attention", CANCELLED: "Cancelled" };
const STEPS = [["Sources", ["CREATED", "PROCESSING"]], ["Review", ["REVIEW"]], ["Documents", ["TEMPLATE_SELECTION", "GENERATING"]], ["Approval", ["GENERATED"]], ["Complete", ["APPROVED", "CLOSED_COMPLETE"]]];
const tr = { v: null, polling: false, lastState: null, autoPicked: false };

function burstConfetti() {
  if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const cv = document.createElement("canvas");
  cv.className = "rec-confetti";
  document.body.appendChild(cv);
  const ctx = cv.getContext("2d");
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const resize = () => { cv.width = innerWidth * dpr; cv.height = innerHeight * dpr; };
  resize();
  const read = (v, f) => (getComputedStyle(document.documentElement).getPropertyValue(v).trim() || f);
  const colors = [read("--light-cyan", "#39d4e0"), read("--light-magenta", "#ff6fd8"), read("--light-lime", "#9be36b"), read("--c-text", "#111")];
  const cx = innerWidth / 2, cy = innerHeight * 0.32;
  const parts = Array.from({ length: 120 }, () => {
    const ang = Math.random() * Math.PI * 2, sp = 5 + Math.random() * 11;
    return { x: cx * dpr, y: cy * dpr, vx: Math.cos(ang) * sp * dpr, vy: (Math.sin(ang) * sp - 6) * dpr, g: 0.32 * dpr, s: (4 + Math.random() * 5) * dpr, rot: Math.random() * 6.28, vr: (Math.random() - 0.5) * 0.4, c: colors[(Math.random() * colors.length) | 0], life: 1 };
  });
  const t0 = performance.now();
  (function frame(t) {
    const dt = Math.min(32, t - (frame.last || t)); frame.last = t;
    const age = t - t0;
    ctx.clearRect(0, 0, cv.width, cv.height);
    for (const p of parts) {
      p.vy += p.g; p.x += p.vx; p.y += p.vy; p.vx *= 0.99; p.rot += p.vr; p.life = Math.max(0, 1 - age / 1400);
      ctx.save(); ctx.globalAlpha = p.life; ctx.translate(p.x, p.y); ctx.rotate(p.rot); ctx.fillStyle = p.c;
      ctx.fillRect(-p.s / 2, -p.s / 2, p.s, p.s * 0.6); ctx.restore();
    }
    if (age < 1500) requestAnimationFrame(frame); else cv.remove();
  })(t0);
}


async function startDemo() {
  try {
    const v = await tcall("/applications", { method: "POST", ...jsonBody({ title: "Share transfer — Priya Raman to Northwind", useModel: false }) });
    const id = v.application.id;
    const file = new File([app.demoSource.text], app.demoSource.fileName, { type: "application/json" });
    await tcall(`/applications/${id}/attachments`, { method: "POST", headers: { "x-file-name": app.demoSource.fileName }, body: file });
    await tcall(`/applications/${id}/commit`, { method: "POST" });
    renderApp(await tcall(`/applications/${id}/process`, { method: "POST" }));
    show("application");
  } catch (e) {
    say(e.message, "error");
  }
}

// POC: start an empty application with the model on, ready for the visitor's own file.
async function startOwn() {
  try {
    tr.autoPicked = false;
    const v = await tcall("/applications", { method: "POST", ...jsonBody({ title: "Your document", useModel: true }) });
    renderApp(v);
    show("application");
  } catch (e) {
    say(e.message, "error");
  }
}

async function openApps() {
  show("applications");
  history.replaceState(null, "", `#org=${app.org}`);
  const { applications } = await tcall("/applications");
  const head = $("[data-apps-head]");
  if (head) head.replaceChildren(
    app.poc && app.demoSource ? el("button", { type: "button", class: "btn btn-primary", text: "Start demo application", onclick: startDemo }) : null,
    app.poc ? el("button", { type: "button", class: "btn btn-ghost", text: "Try your own document", onclick: startOwn }) : null,
  );
  $("[data-apps]").replaceChildren(
    ...(applications.length
      ? applications.map((a) =>
          el(
            "li",
            { class: "docint-row docint-row--job" },
            el("button", { type: "button", class: "docint-row-main", onclick: () => openApp(a.id) }, el("span", { class: "docint-file-name", text: a.title }), el("span", { class: "docint-muted", text: `Application ${a.number ?? "—"} · ${a.attachments} source${a.attachments === 1 ? "" : "s"} · created ${fmtDate(a.created_at)} · updated ${fmtDate(a.updated_at)}` })),
            el("span", { class: "docint-status", "data-status": a.state.toLowerCase(), text: STATE_LABEL[a.state] ?? a.state }),
          ),
        )
      : [el("li", { class: "docint-empty", text: "No matters yet. Start one from a share-transfer instruction, a completed form, or a data export." })]),
  );
}

async function newApp() {
  const title = prompt("Title for this application (optional)", "") ?? null;
  if (title === null) return;
  const v = await tcall("/applications", { method: "POST", ...jsonBody({ title, useModel: true }) });
  renderApp(v);
  show("application");
}

async function openApp(id) {
  tr.autoPicked = false;
  history.replaceState(null, "", `#org=${app.org}&app=${id}`);
  try {
    const v = await tcall(`/applications/${id}`);
    renderApp(v);
    show("application");
    // Resume real work after a refresh.
    if (["PROCESSING", "GENERATING"].includes(v.application.state)) processLoop();
  } catch (e) {
    say(e.message, "error");
    openApps();
  }
}

async function processLoop() {
  if (tr.polling) return;
  tr.polling = true;
  try {
    for (let i = 0; i < 60; i++) {
      const id = tr.v.application.id;
      const v = await tcall(`/applications/${id}/process`, { method: "POST" });
      renderApp(v);
      if (!["PROCESSING", "GENERATING"].includes(v.application.state)) break;
      await new Promise((r) => setTimeout(r, 800));
    }
  } catch (e) {
    say(e.message, "error");
  } finally {
    tr.polling = false;
  }
}

async function act(path, opts, okText) {
  try {
    const v = await tcall(`/applications/${tr.v.application.id}${path}`, opts);
    renderApp(v);
    if (okText) say(okText);
    if (["PROCESSING", "GENERATING"].includes(v.application.state)) processLoop();
    return v;
  } catch (e) {
    say(e.message, "error");
    if (e.code === "stale") openApp(tr.v.application.id);
  }
}

function actionFor(a) {
  const dp = tr.v.dataProblems || [];
  const ready = tr.v.templates && tr.v.templates.length && tr.v.templates.every((t) => t.readiness && t.readiness.ready);
  switch (a.state) {
    case "CREATED":
      return { label: "Read sources", disabled: !tr.v.attachments.length, run: () => act("/commit", { method: "POST" }) };
    case "REVIEW":
      return { label: "Continue", disabled: dp.length > 0, run: () => act("/confirm-data", { method: "POST", ...jsonBody({ revision: a.dataRevision }) }) };
    case "TEMPLATE_SELECTION":
      return { label: "Generate documents", disabled: !ready, run: () => act("/generate", { method: "POST" }) };
    case "GENERATED":
      return { label: "Approve", run: () => act("/approve", { method: "POST", ...jsonBody({ dataRevision: a.dataRevision, artifactIds: tr.v.outputs.filter((o) => o.kind === "draft").map((o) => o.id) }) }) };
    default:
      return null;
  }
}

const SECTION_FOR = { CREATED: "sources", PROCESSING: "sources", REVIEW: "review", TEMPLATE_SELECTION: "templates", GENERATING: "templates", GENERATED: "outputs", APPROVED: "outputs", CLOSED_COMPLETE: "outputs", CANCELLED: "sources" };

function renderApp(v) {
  tr.v = v;
  const a = v.application;
  if (!location.hash.includes(`app=${a.id}`)) history.replaceState(null, "", `#org=${app.org}&app=${a.id}`);
  $("[data-a-id]").textContent = a.number ? `Application ${a.number}` : a.id.replace(/^app_/, "APP-").slice(0, 14).toUpperCase();
  $("[data-a-title]").textContent = a.title;
  const meta = [STATE_LABEL[a.state] ?? a.state];
  if (a.dataRevision > 1) meta.push(`revision ${a.dataRevision}`);
  meta.push(a.state === "CLOSED_COMPLETE" ? `kept until ${fmtDate(a.expiresAt)}` : `we remove the files on ${fmtDate(a.expiresAt)}`);
  $("[data-a-meta]").textContent = meta.join(" · ");

  const at = STEPS.findIndex(([, st]) => st.includes(a.state));
  $("[data-a-stages]").replaceChildren(
    ...STEPS.map(([label], i) => el("li", { class: "rec-stage", "data-state": a.state === "FAILED" && i === Math.max(at, 0) ? "failed" : i < at ? "done" : i === at ? "active" : "todo" }, el("span", { class: "rec-dot" }), el("span", { class: "rec-stage-label", text: label }))),
  );

  const working = a.state === "PROCESSING" || a.state === "GENERATING";
  const action = actionFor(a);
  const btn = $("[data-a-action]");
  if (working) {
    btn.hidden = false;
    btn.disabled = true;
    btn.onclick = null;
    btn.textContent = a.state === "PROCESSING" ? "Reading sources…" : "Generating…";
    btn.dataset.working = "true";
  } else {
    btn.dataset.working = "false";
    btn.hidden = !action;
    if (action) { btn.textContent = action.label; btn.disabled = !!action.disabled; btn.onclick = action.run; }
  }
  $("[data-a-working]").hidden = true;
  $("[data-a-retry]").hidden = a.state !== "FAILED";
  // Celebrate the first time the documents are approved.
  if (a.state === "APPROVED" && tr.lastState && tr.lastState !== "APPROVED") burstConfetti();
  tr.lastState = a.state;

  const section = a.state === "FAILED" ? (["generate", "finalise"].includes(a.failedStage) ? "templates" : "sources") : SECTION_FOR[a.state] || "sources";
  for (const node of document.querySelectorAll(".rec-step")) node.hidden = node.dataset.tr !== section;
  if (section === "sources") renderSources(v);
  else if (section === "review") renderData(v, true);
  else if (section === "templates") renderTemplates(v);
  else if (section === "outputs") renderOutputs(v);
  animateCounts();

  $("[data-tr-cancel]").hidden = ["CLOSED_COMPLETE", "CANCELLED"].includes(a.state);
}

// Numbers tick up from zero on render, so counts feel alive. Honors reduced-motion.
function animateCounts() {
  const reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  for (const el of document.querySelectorAll(".count[data-to]")) {
    const to = Number(el.dataset.to);
    if (!isFinite(to)) continue;
    if (reduce || to <= 0) { el.textContent = String(to); continue; }
    const dur = 650, t0 = performance.now();
    const tick = (t) => {
      const p = Math.min(1, (t - t0) / dur);
      el.textContent = String(Math.round(to * (0.5 - Math.cos(Math.PI * p) / 2)));
      if (p < 1) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
}
const count = (n) => el("span", { class: "count", "data-to": String(n), text: "0" });

function renderSources(v) {
  const created = v.application.state === "CREATED";
  $("[data-tr-drop]").hidden = !created;
  $("[data-tr-model]").closest("label").hidden = !created;
  $("[data-tr-sources]").replaceChildren(
    ...v.attachments.map((srcf) =>
      el(
        "li",
        { class: "docint-row" },
        el("span", { class: "docint-file-name", text: srcf.file_name }),
        el("span", { class: "docint-muted", text: `${srcf.format.toUpperCase()} · ${Math.max(1, Math.round(srcf.bytes / 1024))} KB${srcf.result ? (srcf.result.status === "ok" ? ` · ${srcf.result.fields} values` : ` · failed: ${srcf.result.error}`) : ""}` }),
        created ? el("button", { type: "button", class: "text-link", text: "Remove", onclick: () => act(`/attachments/${srcf.id}`, { method: "DELETE" }) }) : null,
      ),
    ),
  );
}

function renderData(v, editable) {
  const ds = v.data;
  if (!ds) return;
  const rev = v.application.dataRevision;
  const op = (ops) => act("/data", { method: "PATCH", ...jsonBody({ revision: rev, ops }) });
  const box = $("[data-tr-data]");
  box.replaceChildren();
  const srcLine = (f) =>
    el("span", { class: "tr-src", text: !f.observations.length ? "added by you" : f.observations.length > 1 ? `${f.observations.length} sources` : f.observations[0].fileName });

  // Conflicts first: the only thing that blocks progress.
  for (const f of ds.fields.filter((x) => x.status === "conflict")) {
    box.append(
      el(
        "div",
        { class: "tr-conflict-card" },
        el("p", { class: "tr-conflict-h", text: f.label }),
        el("div", { class: "tr-choices" }, f.observations.map((o, i) => el("button", { type: "button", class: "tr-choice", disabled: !editable, onclick: () => op([{ op: "choose", fieldId: f.id, observationIndex: i }]) }, el("span", { class: "tr-choice-v", text: o.text }), el("span", { class: "tr-choice-s", text: o.fileName })))),
      ),
    );
  }

  const grid = el("div", { class: "tr-grid" });
  for (const f of ds.fields) {
    if (f.status === "conflict") continue;
    const ignored = f.status === "ignored";
    const cell = el("div", { class: "tr-cell", "data-status": f.status });
    const top = el("div", { class: "tr-cell-top" }, el("span", { class: "tr-k", text: f.label }), editable ? el("button", { type: "button", class: "tr-x", title: ignored ? "Include" : "Ignore", text: ignored ? "+" : "×", onclick: () => op([ignored ? { op: "set", fieldId: f.id, value: f.value } : { op: "ignore", fieldId: f.id }]) }) : null);
    let body;
    if (f.type === "list") body = el("div", { class: "tr-list-badge", text: `${(f.value ?? []).length} rows · ${(f.columns ?? []).join(", ")}` });
    else body = el("input", { class: "tr-v", value: f.value ?? "", placeholder: "—", disabled: !editable || ignored, "aria-label": f.label, onchange: (e) => op([{ op: "set", fieldId: f.id, value: e.target.value.trim() ? e.target.value : null }]) });
    cell.append(top, body, srcLine(f));
    grid.append(cell);
  }
  box.append(grid);
}

async function renderTemplates(v) {
  const a = v.application;
  const editable = ["TEMPLATE_SELECTION", "GENERATED", "APPROVED", "FAILED"].includes(a.state);
  const { templates } = await call(orgPath("/templates"));
  const chosen = new Set(v.templates.map((t) => t.id));
  // POC demo: offer the whole document set — pre-select every template once.
  if (app.poc && !chosen.size && !tr.autoPicked && a.state === "TEMPLATE_SELECTION") {
    tr.autoPicked = true;
    const { templates: all } = await call(orgPath("/templates"));
    if (all.length) { act("/templates", { method: "PUT", ...jsonBody({ templateIds: all.map((t) => t.id) }) }); return; }
  }
  $("[data-tr-pick]").replaceChildren(
    ...(templates.length
      ? templates.map((t) =>
          el(
            "label",
            { class: "tr-pick" },
            el("input", { type: "checkbox", value: t.id, checked: chosen.has(t.id), disabled: !editable, onchange: () => act("/templates", { method: "PUT", ...jsonBody({ templateIds: [...document.querySelectorAll("[data-tr-pick] input:checked")].map((i) => i.value) }) }) }),
            el("span", { text: t.name }),
          ),
        )
      : [el("p", { class: "docint-note", text: "No templates yet — build one under Templates." })]),
  );
  const ds = v.data;
  if (!ds) return;
  const srcOptions = (selected, list) => [el("option", { value: "", text: "—" }), ...ds.fields.filter((f) => f.status !== "ignored" && (list ? f.type === "list" : f.type !== "list")).map((f) => el("option", { value: f.key, text: `${f.label}${typeof f.value === "string" ? ` = ${f.value.slice(0, 40)}` : f.value === null ? " (missing)" : ""}`, selected: selected === f.key }))];
  $("[data-tr-maps]").replaceChildren(
    ...v.templates.map((t) => {
      const map = t.map;
      const save = (fieldMaps, saveForReuse) => act(`/mappings/${t.id}`, { method: "PUT", ...jsonBody({ fieldMaps, save: saveForReuse }) });
      const r = t.readiness;
      const need = [...(r?.missing ?? []).map((x) => `${x} (no value)`), ...(r?.pending ?? []).map((x) => `${x} (approve)`), ...(r?.errors ?? [])];
      const rows = map.fieldMaps.map((m, i) => {
        const target = t.fields.find((f) => f.key === m.target) ?? t.lists.find((l) => l.key === m.target);
        const isList = !!t.lists.find((l) => l.key === m.target);
        const set = (patch) => save(map.fieldMaps.map((x, j) => (j === i ? { ...x, ...patch } : x)), false);
        return el(
          "tr",
          { "data-status": m.status },
          el("td", {}, el("strong", { text: target?.label ?? m.target }), target?.required ? el("span", { class: "docint-req", text: " required" }) : null),
          el("td", {}, el("select", { class: "docint-input", disabled: !editable, onchange: (e) => set({ sources: e.target.value ? [e.target.value] : [], status: "suggested", provenance: "manual" }) }, srcOptions(m.sources[0], isList))),
          el("td", {}, isList ? el("span", { class: "docint-muted", text: Object.entries(m.columns ?? {}).map(([k, c]) => `${k} ← ${c}`).join(", ") }) : el("select", { class: "docint-input", disabled: !editable, onchange: (e) => set({ operation: e.target.value }) }, ["copy", "trim", "upper", "lower", "title", "date_format", "parse_integer", "parse_decimal", "currency_format"].map((o) => el("option", { value: o, text: o.replace("_", " "), selected: m.operation === o })))),
          el("td", {}, el("span", { class: "docint-status", "data-status": m.status === "approved" ? "confirmed" : "needs_review", text: m.status }), editable && m.status !== "approved" && m.sources.length ? el("button", { type: "button", class: "text-link", text: "Approve", onclick: () => set({ status: "approved" }) }) : null),
        );
      });
      const details = el(
        "details",
        { class: "tr-map-details", ...(r?.ready ? {} : { open: true }) },
        el("summary", { text: "Adjust mappings" }),
        el("div", { class: "tr-table-wrap" }, el("table", { class: "tr-table" }, el("thead", {}, el("tr", {}, ["Field", "From", "Transform", ""].map((h) => el("th", { text: h })))), el("tbody", {}, rows))),
        editable ? el("div", { class: "docint-actions" }, el("button", { type: "button", class: "btn btn-ghost", text: "Approve all", onclick: () => save(map.fieldMaps.map((x) => (x.sources.length ? { ...x, status: "approved" } : x)), false) }), el("button", { type: "button", class: "text-link", text: "Save for reuse", onclick: () => save(map.fieldMaps, true) })) : null,
      );
      return el(
        "div",
        { class: "docint-card tr-map", "data-ready": String(!!r?.ready) },
        el("div", { class: "tr-map-head" }, el("h4", { text: t.name }), el("span", { class: "tr-map-badge", "data-ready": String(!!r?.ready), text: r?.ready ? "Ready" : `${need.length} to fix` })),
        r?.ready ? el("p", { class: "docint-muted" }, count(map.fieldMaps.length), " fields filled in from your sources.") : el("p", { class: "docint-muted", text: `Still need: ${need.join(", ")}` }),
        details,
      );
    }),
  );
}

function renderOutputs(v) {
  const a = v.application;
  const final = a.state === "APPROVED" || a.state === "CLOSED_COMPLETE";
  const shown = final ? v.outputs.filter((o) => o.kind === "final") : v.outputs.filter((o) => o.kind === "draft");
  const rep = $("[data-tr-report]");
  if (final && v.approval) {
    const nVals = v.data ? v.data.fields.filter((f) => f.status !== "ignored").length : 0;
    rep.replaceChildren(
      el("div", { class: "rec-report" }, el("p", { class: "rec-report-h" }, count(shown.length), ` document${shown.length === 1 ? "" : "s"} ready`), el("p", { class: "docint-muted" }, count(nVals), ` values · ${v.attachments.length} source${v.attachments.length === 1 ? "" : "s"} · approved ${new Date(v.approval.at).toLocaleString()}`)),
    );
  } else if (a.state === "GENERATED") {
    rep.replaceChildren(el("p", { class: "docint-muted", text: "Have a look at the drafts, then approve. If you change anything after, they're drafted again." }));
  } else rep.replaceChildren();
  const base = (n) => n.replace(/\.(pdf|docx)$/i, "");
  const pdfByBase = {};
  for (const o of shown) if (o.name.endsWith(".pdf")) pdfByBase[base(o.name)] = o;
  $("[data-tr-outputs]").replaceChildren(
    ...shown.map((o) => {
      // Preview uses the PDF rendition: a .pdf views itself; a .docx views its sibling.
      const viewO = o.name.endsWith(".pdf") ? o : pdfByBase[base(o.name)];
      const actions = [];
      if (viewO) actions.push(el("button", { class: "btn btn-ghost", type: "button", text: "View", onclick: () => openViewer(a.id, viewO, o.name) }));
      actions.push(el("a", { class: "btn btn-ghost", href: trPath(`/applications/${a.id}/artifacts/${o.id}`), text: "Download" }));
      return el(
        "li",
        { class: "docint-row rec-file" },
        el("span", { class: "rec-file-icon", "aria-hidden": "true", text: o.name.endsWith(".pdf") ? "PDF" : "DOC" }),
        el("span", { class: "docint-file-name", text: o.name }),
        el("span", { class: "docint-muted", text: `${Math.max(1, Math.round(o.bytes / 1024))} KB${final ? " · verified" : ""}` }),
        el("span", { class: "rec-file-actions" }, ...actions),
      );
    }),
  );
  $("[data-tr-zip]").hidden = !final || shown.length < 2;
  $("[data-tr-zip]").href = trPath(`/applications/${a.id}/package`);
  $("[data-tr-close]").hidden = a.state !== "APPROVED";
}

// In-app document preview: render the PDF rendition in an overlay before download.
let viewerUrl = null;
async function openViewer(appId, o, label) {
  const box = $("[data-tr-viewer]");
  const frame = $("[data-tr-viewer-frame]");
  $("[data-tr-viewer-title]").textContent = label;
  $("[data-tr-viewer-dl]").href = trPath(`/applications/${appId}/artifacts/${o.id}`);
  frame.removeAttribute("src");
  box.hidden = false;
  box.dataset.loading = "true";
  try {
    const res = await fetch(trPath(`/applications/${appId}/artifacts/${o.id}`), { credentials: "same-origin" });
    if (!res.ok) throw new Error(String(res.status));
    if (viewerUrl) URL.revokeObjectURL(viewerUrl);
    viewerUrl = URL.createObjectURL(new Blob([await res.arrayBuffer()], { type: "application/pdf" }));
    frame.src = viewerUrl;
  } catch {
    frame.src = "about:blank";
  } finally {
    box.dataset.loading = "false";
  }
}
function closeViewer() {
  const box = $("[data-tr-viewer]");
  if (!box || box.hidden) return;
  box.hidden = true;
  $("[data-tr-viewer-frame]").removeAttribute("src");
  if (viewerUrl) { URL.revokeObjectURL(viewerUrl); viewerUrl = null; }
}
$("[data-tr-viewer-close]")?.addEventListener("click", closeViewer);
$("[data-tr-viewer]")?.addEventListener("click", (e) => { if (e.target.closest("[data-tr-viewer]") && !e.target.closest(".tr-viewer-box")) closeViewer(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeViewer(); });
async function addSources(files) {
  for (const f of files) {
    try {
      const v = await tcall(`/applications/${tr.v.application.id}/attachments`, { method: "POST", headers: { "x-file-name": encodeURIComponent(f.name) }, body: f });
      renderApp(v);
    } catch (e) {
      say(`${f.name}: ${e.message}`, "error");
    }
  }
}

function wireApplications() {
  $("[data-app-tab=applications]").onclick = openApps;
  $("[data-new-app]").onclick = newApp;
  $("[data-app-back]").onclick = openApps;
  const drop = $("[data-tr-drop]");
  const input = $("[data-tr-input]");
  drop.onclick = () => input.click();
  drop.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); input.click(); } };
  input.onchange = () => { addSources([...input.files]); input.value = ""; };
  drop.ondragover = (e) => { e.preventDefault(); drop.dataset.over = "true"; };
  drop.ondragleave = () => { drop.dataset.over = "false"; };
  drop.ondrop = (e) => { e.preventDefault(); drop.dataset.over = "false"; addSources([...e.dataTransfer.files]); };
  $("[data-a-retry]").onclick = () => act("/retry", { method: "POST" });
  $("[data-tr-add]").onsubmit = (e) => { e.preventDefault(); const f = e.target; act("/data", { method: "PATCH", ...jsonBody({ revision: tr.v.application.dataRevision, ops: [{ op: "add", label: f.label.value, value: f.value.value.trim() || null }] }) }); f.reset(); };
  $("[data-tr-ack]").onchange = (e) => { $("[data-tr-close-btn]").disabled = !e.target.checked; };
  $("[data-tr-close-btn]").onclick = () => act("/close", { method: "POST", ...jsonBody({ acknowledged: $("[data-tr-ack]").checked }) }, "Application closed.");
  $("[data-tr-cancel]").onclick = () => { if (confirm("Cancel this application? Its files are deleted after one day.")) act("/cancel", { method: "POST" }).then(() => openApps()); };
  $("[data-tr-to-templates]").onclick = openTemplates;
  $("[data-tr-model]").onchange = () => {};
}

// ------------------------------------------------------------ team and activity

async function openTeam() {
  show("team");
  const r = await call(orgPath("/members"));
  $("[data-team-org]").textContent = r.org.name;
  $("[data-team-retention]").textContent = `Completed jobs are deleted ${r.org.jobRetentionDays} days after completion; unfinished jobs and drafts after 30 days.`;
  $("[data-members]").replaceChildren(
    ...r.members.map((m) =>
      el("li", { class: "docint-row" }, el("span", { text: m.email }), el("span", { class: "docint-muted", text: m.role }), app.role !== "member" && m.role !== "owner" && m.id !== app.me.user.id ? el("button", { type: "button", class: "text-link", text: "Remove", onclick: async () => { await call(orgPath(`/members/${m.id}`), { method: "DELETE" }); openTeam(); } }) : null),
    ),
    ...r.invites.map((i) => el("li", { class: "docint-row" }, el("span", { text: i.email }), el("span", { class: "docint-muted", text: `invited (${i.role}) · expires ${fmtDate(i.expires_at)}` }))),
  );
  $("[data-invite-form]").hidden = app.role === "member";
}

async function openActivity() {
  show("activity");
  const r = await call(orgPath("/audit"));
  $("[data-audit]").replaceChildren(...r.events.map((e) => el("li", { class: "docint-row" }, el("span", { class: "docint-muted", text: new Date(e.at).toLocaleString() }), el("span", { text: `${e.email ?? e.actor} · ${e.action.replace(/[._]/g, " ")}` }))));
}

// ------------------------------------------------------------ wiring

function init() {
  wireApplications();
  $("[data-app-tab=templates]").onclick = openTemplates;
  $("[data-app-tab=team]").onclick = openTeam;
  $("[data-app-tab=activity]").onclick = openActivity;
  $("[data-new-template]").onclick = () => openBuilder(null, "");
  $("[data-builder-back]").onclick = openTemplates;
  $("[data-invite-form]").onsubmit = async (e) => {
    e.preventDefault();
    try {
      await call(orgPath("/invites"), { method: "POST", ...jsonBody({ email: e.target.email.value, role: e.target.role.value }) });
      e.target.reset();
      say("Invitation sent.");
      openTeam();
    } catch (err) {
      say(err.message, "error");
    }
  };
  if (app.poc) {
    const so = $("[data-signout]");
    if (so) so.hidden = true;
    const ue = $("[data-user-email]");
    if (ue) ue.textContent = "POC demo";
  }
  $("[data-signout]").onclick = async () => {
    await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });
    location.href = "/transform";
  };
  window.addEventListener("beforeunload", (e) => {
    if (app.dirty) e.preventDefault();
  });
  load();
}

// The workspace script reads this before it starts.
window.DOCINT_CONFIG = { api: `${API}/orgs/_`, collection: "drafts", hosted: true };
await import("./docint.js");
init();
