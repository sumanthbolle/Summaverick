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
const app = { me: null, org: null, role: null, view: "jobs", job: null, form: null, dirty: false, demo: false, demoSource: null };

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
    const next = params.get("invite") ? `/document-intelligence/app?invite=${params.get("invite")}` : params.get("demo") ? "/transform?demo=1" : "/transform";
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
  const wantDemo = new URLSearchParams(location.search).get("demo") === "1";
  if (wantDemo && !app.me.orgs.some((o) => o.demo)) return openDemoWorkspace();
  if (wantDemo) app.org = app.me.orgs.find((o) => o.demo).id;
  app.role = app.me.orgs.find((o) => o.id === app.org).role;
  await refreshDemo();
  $("[data-app-onboard]").hidden = true;
  $("[data-app-shell]").hidden = false;
  const sw = $("[data-org-switch]");
  sw.replaceChildren(...app.me.orgs.map((o) => el("option", { value: o.id, text: o.name, selected: o.id === app.org })));
  sw.onchange = () => {
    app.org = sw.value;
    app.role = app.me.orgs.find((o) => o.id === app.org).role;
    refreshDemo().then(openApps);
  };
  for (const t of document.querySelectorAll("[data-app-tab]")) t.hidden = t.dataset.appTab === "activity" && app.role === "member";
  window.docintWorkspace?.configure({ api: `${API}${orgPath()}`, collection: "drafts", hosted: true, onApproved, draftName: () => $("[data-draft-name]").value.trim() });
  if (hash.get("app")) return openApp(hash.get("app"));
  openApps();
}

/** Opens (creating once) the caller's private demonstration workspace: synthetic templates and a sample instruction. */
async function openDemoWorkspace() {
  try {
    const res = await fetch(`${TR}/demo-workspace`, { method: "POST", credentials: "same-origin" });
    const body = await res.json();
    if (!res.ok) throw new Error(body?.message || "Could not open the demonstration workspace.");
    history.replaceState(null, "", "/transform");
    app.org = body.orgId;
    app.me = await call("/me");
    await load();
  } catch (e) {
    say(e.message, "error");
  }
}

/** Marks the current workspace as a demonstration one (banner, sample instruction). */
async function refreshDemo() {
  const cur = app.me.orgs.find((o) => o.id === app.org);
  app.demo = !!cur?.demo;
  app.demoSource = null;
  if (app.demo) {
    try {
      const res = await fetch(`${TR}/demo-workspace`, { method: "POST", credentials: "same-origin" });
      if (res.ok) app.demoSource = (await res.json()).source;
    } catch { /* offline */ }
  }
}

function onboard() {
  $("[data-app-shell]").hidden = true;
  $("[data-app-onboard]").hidden = false;
  const demoBtn = $("[data-open-demo]");
  if (demoBtn) demoBtn.onclick = openDemoWorkspace;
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
const tr = { v: null, polling: false, watchId: 0, lastState: null, autoPicked: false, reviewed: new Set(), evidence: null };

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


/** Demonstration workspace: begin from the bundled synthetic instruction. */
async function startSample() {
  try {
    const v = await tcall("/applications", { method: "POST", ...jsonBody({ title: "Share transfer — sample instruction" }) });
    tr.reviewed = new Set();
    const file = new File([app.demoSource.text], app.demoSource.fileName, { type: "application/json" });
    await tcall(`/applications/${v.application.id}/attachments`, { method: "POST", headers: { "x-file-name": app.demoSource.fileName }, body: file });
    renderApp(await tcall(`/applications/${v.application.id}`));
    show("application");
  } catch (e) {
    say(e.message, "error");
  }
}

async function openApps() {
  stopPolling();
  show("applications");
  history.replaceState(null, "", `#org=${app.org}`);
  const { applications } = await tcall("/applications");
  const banner = $("[data-tr-demo-banner]");
  if (banner) banner.hidden = !app.demo;
  $("[data-apps-head]")?.replaceChildren();
  $("[data-apps]").replaceChildren(
    ...(applications.length
      ? applications.map((a) =>
          el(
            "li",
            { class: "docint-row docint-row--job" },
            el("button", { type: "button", class: "docint-row-main", onclick: () => openApp(a.id) }, el("span", { class: "docint-file-name", text: a.title }), el("span", { class: "docint-muted", text: `Application ${a.number ?? "—"} · ${a.attachments} source${a.attachments === 1 ? "" : "s"} · updated ${fmtDate(a.updated_at)}` })),
            el("span", { class: "docint-status", "data-status": a.state.toLowerCase(), text: STATE_LABEL[a.state] ?? a.state }),
          ),
        )
      : [el("li", { class: "docint-empty", text: "No applications yet. Start one by dropping a share-transfer instruction, a completed form, or a data export." })]),
  );
}

/** New application: the record is created at once and opens on the upload panel (no dialogs). */
async function newApp() {
  try {
    tr.autoPicked = false;
    tr.reviewed = new Set();
    const v = await tcall("/applications", { method: "POST", ...jsonBody({}) });
    renderApp(v);
    show("application");
    $("[data-tr-drop]")?.focus();
  } catch (e) {
    say(e.message, "error");
  }
}

async function openApp(id) {
  tr.autoPicked = false;
  tr.reviewed = new Set();
  history.replaceState(null, "", `#org=${app.org}&app=${id}`);
  try {
    const v = await tcall(`/applications/${id}`);
    renderApp(v);
    show("application");
    // The server keeps working while the page is closed: resume watching it.
    if (["PROCESSING", "GENERATING"].includes(v.application.state)) watch();
  } catch (e) {
    say(e.message, "error");
    openApps();
  }
}

// Work runs on the server (queue). The page only watches: GET status, and a full reload when the state changes.
function stopPolling() {
  tr.watchId = (tr.watchId || 0) + 1;
  tr.polling = false;
}
async function watch() {
  if (tr.polling) return;
  tr.polling = true;
  const my = (tr.watchId = (tr.watchId || 0) + 1);
  let delay = 700;
  try {
    for (let i = 0; i < 400 && tr.watchId === my; i++) {
      const id = tr.v.application.id;
      const st = await tcall(`/applications/${id}/status`);
      if (tr.watchId !== my) return;
      showWorking(st);
      if (!["PROCESSING", "GENERATING"].includes(st.state)) {
        renderApp(await tcall(`/applications/${id}`));
        return;
      }
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(3000, Math.round(delay * 1.25));
    }
  } catch (e) {
    say(e.message, "error");
  } finally {
    if (tr.watchId === my) tr.polling = false;
  }
}
function showWorking(st) {
  const box = $("[data-tr-working]");
  if (!box) return;
  const ex = (st.executions || [])[0];
  const retry = ex && ex.status === "queued" && ex.attempts > 0;
  box.hidden = false;
  $("[data-tr-working-text]").textContent = retry ? `Something went wrong; trying again (attempt ${ex.attempts + 1}).` : st.state === "GENERATING" ? "Generating your documents. You can leave this page; it carries on." : "Reading your sources. You can leave this page; it carries on.";
}

async function act(path, opts, okText) {
  try {
    const v = await tcall(`/applications/${tr.v.application.id}${path}`, opts);
    renderApp(v);
    if (okText) say(okText);
    if (["PROCESSING", "GENERATING"].includes(v.application.state)) watch();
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
      return { label: "Read sources", disabled: !tr.v.attachments.length, run: () => act("/commit", { method: "POST", ...jsonBody({ useModel: a.options.useModel }) }) };
    case "REVIEW":
      return { label: "Continue", disabled: dp.length > 0, run: () => act("/confirm-data", { method: "POST", ...jsonBody({ revision: a.dataRevision }) }) };
    case "TEMPLATE_SELECTION":
      return { label: "Generate documents", disabled: !ready, run: () => act("/generate", { method: "POST" }) };
    case "GENERATED": {
      const drafts = tr.v.outputs.filter((o) => o.kind === "draft");
      const docs = drafts.filter((o) => o.name.endsWith(".docx") || !drafts.some((d) => d.name.replace(/\.docx$/i, "") === o.name.replace(/\.pdf$/i, "") && d !== o));
      const unseen = docs.filter((o) => !tr.reviewed?.has(o.id));
      const open = (tr.v.blockers ?? 0) > 0;
      return {
        label: "Approve",
        disabled: open || unseen.length > 0,
        why: open ? "Resolve the highlighted values first." : unseen.length ? `Review ${unseen.length === 1 ? "the draft" : `all ${docs.length} drafts`} first.` : "",
        run: () => act("/approve", { method: "POST", ...jsonBody({ dataRevision: a.dataRevision, reviewed: drafts.map((o) => ({ id: o.id, sha256: o.sha256 })) }) }),
      };
    }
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
  const titleIn = $("[data-a-title-input]");
  titleIn.hidden = a.state !== "CREATED";
  $("[data-a-title]").hidden = a.state === "CREATED";
  if (a.state === "CREATED" && document.activeElement !== titleIn) titleIn.value = /^Application \d{4}-\d{2}-\d{2}$/.test(a.title) ? "" : a.title;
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
    if (action) { btn.textContent = action.label; btn.disabled = !!action.disabled; btn.onclick = action.run; btn.title = action.disabled && action.why ? action.why : ""; }
  }
  $("[data-a-working]").hidden = true;
  if (!working) $("[data-tr-working]")?.setAttribute("hidden", "");
  if (working) { showWorking({ state: a.state, executions: v.executions ? [...v.executions].reverse() : [] }); watch(); }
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

const ASSIST_TEXT = { off: "read by fixed rules", not_needed: "read by fixed rules (AI not needed)", used: "rules found little, so AI helped", unavailable: "rules found little; AI was unavailable, rule-based result kept", failed: "rules found little; AI failed, rule-based result kept" };

function renderSources(v) {
  const a = v.application;
  const created = a.state === "CREATED";
  $("[data-tr-upload]").hidden = !created;
  const model = $("[data-tr-model]");
  model.checked = !!a.options.useModel;
  model.disabled = !created;
  $("[data-tr-sample]").hidden = !(created && app.demo && app.demoSource && !v.attachments.length);
  $("[data-tr-sources]").replaceChildren(
    ...v.attachments.map((srcf) => {
      const res = srcf.result;
      const detail = [srcf.format.toUpperCase(), `${Math.max(1, Math.round(srcf.bytes / 1024))} KB`];
      if (res) detail.push(res.status === "ok" ? `${res.fields} values` : `could not be read: ${res.error}`);
      if (res?.assist) detail.push(ASSIST_TEXT[res.assist] ?? res.assist);
      const sheets = srcf.options?.sheets;
      const picker = srcf.format === "xlsx" && sheets?.length
        ? el(
            "fieldset",
            { class: "tr-sheets", disabled: !created },
            el("legend", { text: "Worksheets to read" }),
            ...sheets.map((sh) =>
              el(
                "label",
                { class: "tr-sheet" },
                el("input", { type: "checkbox", checked: sh.selected, "data-sheet": sh.name, onchange: () => {
                  const names = [...document.querySelectorAll(`[data-att="${srcf.id}"] [data-sheet]:checked`)].map((i) => i.dataset.sheet);
                  if (!names.length) { say("Choose at least one worksheet.", "error"); renderSources(tr.v); return; }
                  act(`/attachments/${srcf.id}`, { method: "PATCH", ...jsonBody({ sheets: names }) });
                } }),
                el("span", { text: `${sh.name}${sh.hidden ? " (hidden)" : ""}` }),
                el("span", { class: "docint-muted", text: ` ${sh.layout === "empty" ? "nothing to read" : sh.layout === "records" ? `table, ${sh.rows} rows` : sh.layout === "pairs" ? "label and value pairs" : "one record"}` }),
                created && (sh.layout === "records" || sh.layout === "pairs") ? el("select", { class: "tr-layout", "aria-label": `How to read ${sh.name}`, onchange: (e) => act(`/attachments/${srcf.id}`, { method: "PATCH", ...jsonBody({ sheets: sheets.filter((x) => x.selected).map((x) => x.name), layouts: { ...(srcf.options.layouts ?? {}), [sh.name]: e.target.value } }) }) }, el("option", { value: "records", selected: sh.layout === "records", text: "Table" }), el("option", { value: "pairs", selected: sh.layout === "pairs", text: "Label and value" })) : null,
              ),
            ),
          )
        : null;
      return el(
        "li",
        { class: "docint-row tr-source", "data-att": srcf.id },
        el("span", { class: "docint-file-name", text: srcf.file_name }),
        el("span", { class: "docint-muted", text: detail.join(" · ") }),
        created ? el("button", { type: "button", class: "text-link", text: "Remove", onclick: () => act(`/attachments/${srcf.id}`, { method: "DELETE" }) }) : null,
        picker,
      );
    }),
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
    !f.observations.length
      ? el("span", { class: "tr-src", text: "added by you" })
      : el("button", { type: "button", class: "tr-src tr-src-btn", title: "Show where this came from", onclick: () => showEvidence(f, 0) }, f.observations.length > 1 ? `${f.observations.length} sources` : `${f.observations[0].fileName} · ${f.observations[0].location}`);

  // Conflicts first: the only thing that blocks progress.
  for (const f of ds.fields.filter((x) => x.status === "conflict")) {
    box.append(
      el(
        "div",
        { class: "tr-conflict-card" },
        el("p", { class: "tr-conflict-h", text: f.label }),
        el("div", { class: "tr-choices" }, f.observations.map((o, i) => el("div", { class: "tr-choice-wrap" }, el("button", { type: "button", class: "tr-choice", disabled: !editable, onclick: () => op([{ op: "choose", fieldId: f.id, observationIndex: i }]) }, el("span", { class: "tr-choice-v", text: o.text }), el("span", { class: "tr-choice-s", text: `${o.fileName} · ${o.location}` })), el("button", { type: "button", class: "text-link tr-choice-src", text: "View source", onclick: () => showEvidence(f, i) })))),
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

// ---- Source evidence: the exact place a value was read from, shown beside the review.
function evidenceBody(o) {
  const c = o.context;
  if (!c) return el("p", { class: "docint-muted", text: "No excerpt was kept for this value (it came from structured data)." });
  if (c.grid) {
    const g = c.grid;
    const hit = g.hit;
    return el(
      "div",
      { class: "tr-grid-wrap" },
      el("p", { class: "docint-muted", text: `${c.sheet ? `Worksheet “${c.sheet}”` : "Spreadsheet"}${c.cell ? ` · cell ${c.cell}` : ""}` }),
      el(
        "table",
        { class: "tr-sheet-grid", "aria-label": "Worksheet excerpt" },
        el("thead", {}, el("tr", {}, el("th", { text: "" }), ...g.cols.map((cl) => el("th", { text: cl })))),
        el("tbody", {}, g.rows.map((r, ri) => el("tr", {}, el("th", { text: String(r.n) }), ...r.cells.map((cell, ci) => el("td", { class: hit && hit.row === ri && hit.col === ci ? "tr-hit" : null, "aria-current": hit && hit.row === ri && hit.col === ci ? "true" : null, text: cell }))))),
      ),
    );
  }
  const where = [c.page ? `page ${c.page}` : null, c.table ? `table ${c.table.t + 1}, row ${c.table.r + 1}, column ${c.table.c + 1}` : null, c.ocrConfidence != null ? `scanned text, ${Math.round(c.ocrConfidence * 100)}% confidence` : null].filter(Boolean).join(" · ");
  return el(
    "div",
    { class: "tr-passage" },
    where ? el("p", { class: "docint-muted", text: where }) : null,
    c.prev ? el("p", { class: "tr-context", text: c.prev }) : null,
    el("p", { class: "tr-hitline" }, c.before ?? "", el("mark", { text: c.match ?? o.text }), c.after ?? ""),
    c.next ? el("p", { class: "tr-context", text: c.next }) : null,
  );
}

function showEvidence(f, index, host = $("[data-tr-evidence]")) {
  if (!host) return;
  tr.evidence = { id: f.id, index };
  const obs = f.observations;
  const o = obs[index] ?? obs[0];
  host.replaceChildren(
    el("h3", { class: "tr-evidence-h", text: f.label }),
    el("p", { class: "tr-evidence-v" }, "Value: ", el("strong", { text: f.type === "list" ? `${(f.value ?? []).length} rows` : f.value ?? "(none chosen)" })),
    obs.length > 1
      ? el("div", { class: "tr-evidence-tabs", role: "tablist" }, obs.map((x, i) => el("button", { type: "button", role: "tab", class: "tr-evidence-tab", "aria-selected": String(i === index), text: `${x.fileName}`, onclick: () => showEvidence(f, i, host) })))
      : null,
    el("p", { class: "docint-muted tr-evidence-where" }, el("span", { text: `${o.fileName} · ${o.location}` }), " ", el("span", { text: `· read ${o.method === "structured" ? "from structured data" : o.method === "model" ? "with AI" : "by rules"} · “${o.text}”` })),
    evidenceBody(o),
  );
  host.dataset.open = "true";
}

async function renderTemplates(v) {
  const a = v.application;
  const editable = ["TEMPLATE_SELECTION", "GENERATED", "APPROVED", "FAILED"].includes(a.state);
  const { templates } = await call(orgPath("/templates"));
  const chosen = new Set(v.templates.map((t) => t.id));
  // Demonstration workspace: offer the whole document set, pre-selecting every template once.
  if (app.demo && !chosen.size && !tr.autoPicked && a.state === "TEMPLATE_SELECTION") {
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

function renderResiduals(v) {
  const box = $("[data-tr-residuals]");
  const list = v.application.state === "GENERATED" ? v.residuals ?? [] : [];
  box.hidden = !list.length;
  if (!list.length) { box.replaceChildren(); return; }
  const open = list.filter((r) => !r.acknowledged);
  box.replaceChildren(
    el("h3", { class: "tr-residuals-h", text: open.length ? `${open.length} value${open.length === 1 ? "" : "s"} from the example document may still be in the text` : "Example values kept on purpose" }),
    el("p", { class: "docint-muted", text: "These values were in the document the template was built from, and they are still in the generated text. That is usually a mistake: a previous customer's name or amount in a sentence the template doesn't fill. Keep one only if it really belongs in every document. Otherwise fix the template and generate again." }),
    el(
      "ul",
      { class: "tr-residual-list" },
      ...list.map((r) =>
        el(
          "li",
          { class: "tr-residual", "data-ack": String(r.acknowledged) },
          el("div", { class: "tr-residual-main" }, el("strong", { class: "tr-residual-v", text: r.value }), el("span", { class: "docint-muted", text: ` appears ${r.count}× in ${r.fileName} (it was the example for “${r.fieldLabel}”)` })),
          r.context ? el("p", { class: "tr-context", text: `…${r.context}…` }) : null,
          r.acknowledged
            ? el("span", { class: "docint-status", "data-status": "confirmed", text: "Kept" })
            : el("button", { type: "button", class: "btn btn-ghost", text: "Keep this value", onclick: () => act("/residuals/keep", { method: "POST", ...jsonBody({ dataRevision: v.application.dataRevision, ids: [r.id] }) }) }),
        ),
      ),
    ),
    open.length ? el("div", { class: "docint-actions" }, el("button", { type: "button", class: "text-link", text: "Fix the template", onclick: openTemplates })) : null,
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
      el("div", { class: "rec-report" }, el("p", { class: "rec-report-h" }, count(shown.length), ` document${shown.length === 1 ? "" : "s"} ready`), el("p", { class: "docint-muted" }, count(nVals), ` values · ${v.attachments.length} source${v.attachments.length === 1 ? "" : "s"} · approved ${new Date(v.approval.at).toLocaleDateString()}${v.approval.residualsKept ? ` · ${v.approval.residualsKept} example value${v.approval.residualsKept === 1 ? "" : "s"} kept on purpose` : ""}`)),
    );
  } else if (a.state === "GENERATED") {
    rep.replaceChildren(el("p", { class: "docint-muted", text: "Open each draft and check it against the information it was built from. Approve unlocks once every draft has been reviewed. If you change anything afterwards, the drafts are made again." }));
  } else rep.replaceChildren();
  renderResiduals(v);
  const base = (n) => n.replace(/\.(pdf|docx)$/i, "");
  const pdfByBase = {};
  for (const o of shown) if (o.name.endsWith(".pdf")) pdfByBase[base(o.name)] = o;
  const reviewable = (o) => !final && (o.name.endsWith(".docx") || !shown.some((d) => d !== o && base(d.name) === base(o.name)));
  let pendingReview = 0;
  $("[data-tr-outputs]").replaceChildren(
    ...shown.filter((o) => !(o.name.endsWith(".pdf") && shown.some((d) => d.name.endsWith(".docx") && base(d.name) === base(o.name)))).map((o) => {
      const pdf = o.name.endsWith(".pdf") ? o : pdfByBase[base(o.name)];
      const isDocx = o.name.endsWith(".docx");
      const seen = tr.reviewed.has(o.id);
      if (reviewable(o) && !seen) pendingReview++;
      const actions = [];
      // A Word file is reviewed through its PDF; when none exists, through a Word preview of the same file.
      if (pdf || isDocx) actions.push(el("button", { class: "btn btn-ghost", type: "button", "data-review": o.id, text: final ? "View" : seen ? "Review again" : "Review", onclick: () => openViewer(a.id, o, pdf ?? null) }));
      actions.push(el("a", { class: "btn btn-ghost", href: trPath(`/applications/${a.id}/artifacts/${o.id}`), text: "Download" }));
      if (pdf && pdf !== o) actions.push(el("a", { class: "text-link", href: trPath(`/applications/${a.id}/artifacts/${pdf.id}`), text: "PDF" }));
      const note = isDocx && o.pdfStatus && o.pdfStatus !== "ok" ? " · PDF copy unavailable, Word preview used" : "";
      return el(
        "li",
        { class: "docint-row rec-file" },
        el("span", { class: "rec-file-icon", "aria-hidden": "true", text: o.name.endsWith(".pdf") ? "PDF" : "DOC" }),
        el("span", { class: "docint-file-name", text: o.name }),
        el("span", { class: "docint-muted", text: `${Math.max(1, Math.round(o.bytes / 1024))} KB${final ? " · verified" : ""}${note}${o.residualCount && !final ? ` · ${o.residualCount} example value${o.residualCount === 1 ? "" : "s"} flagged` : ""}` }),
        !final && reviewable(o) ? el("span", { class: "docint-status", "data-status": seen ? "confirmed" : "needs_review", text: seen ? "Reviewed" : "Not reviewed" }) : null,
        el("span", { class: "rec-file-actions" }, ...actions),
      );
    }),
  );
  const note = $("[data-tr-reviewed-note]");
  note.hidden = final || a.state !== "GENERATED";
  note.textContent = pendingReview ? `${pendingReview} draft${pendingReview === 1 ? "" : "s"} still to review before you can approve.` : "All drafts reviewed.";
  $("[data-tr-zip]").hidden = !final || shown.length < 2;
  $("[data-tr-zip]").href = trPath(`/applications/${a.id}/package`);
  $("[data-tr-close]").hidden = a.state !== "APPROVED";
}

// ---- Document review: the generated document beside the information it was built from.
let viewerUrl = null;
const revokeViewerUrl = () => { if (viewerUrl) { URL.revokeObjectURL(viewerUrl); viewerUrl = null; } };

function renderViewerSide() {
  const side = $("[data-tr-viewer-side]");
  const ds = tr.v?.data;
  if (!ds) { side.replaceChildren(); return; }
  const used = ds.fields.filter((f) => f.status !== "ignored" && f.type !== "list" && f.value);
  side.replaceChildren(
    el("h3", { class: "tr-side-h", text: "Information used" }),
    el("p", { class: "docint-muted", text: "Select a value to see where it came from." }),
    el("ul", { class: "tr-side-list" }, used.map((f) => el("li", {}, el("button", { type: "button", class: "tr-side-item", onclick: () => showEvidence(f, 0, $("[data-tr-viewer-evidence]")) }, el("span", { class: "tr-side-k", text: f.label }), el("span", { class: "tr-side-v", text: f.value }))))),
    el("div", { class: "tr-evidence tr-evidence--inline", "data-tr-viewer-evidence": "" }),
  );
}

async function openViewer(appId, doc, pdf) {
  const box = $("[data-tr-viewer]");
  const frame = $("[data-tr-viewer-frame]");
  const banner = $("[data-tr-viewer-banner]");
  $("[data-tr-viewer-title]").textContent = doc.name;
  $("[data-tr-viewer-dl]").href = trPath(`/applications/${appId}/artifacts/${doc.id}`);
  frame.removeAttribute("src");
  frame.removeAttribute("srcdoc");
  banner.hidden = true;
  box.hidden = false;
  box.dataset.loading = "true";
  renderViewerSide();
  revokeViewerUrl();
  let shown = false;
  if (pdf || doc.name.endsWith(".pdf")) {
    const target = pdf ?? doc;
    try {
      const res = await fetch(trPath(`/applications/${appId}/artifacts/${target.id}`), { credentials: "same-origin" });
      if (!res.ok) throw new Error(String(res.status));
      viewerUrl = URL.createObjectURL(new Blob([await res.arrayBuffer()], { type: "application/pdf" }));
      frame.removeAttribute("sandbox");
      frame.src = viewerUrl;
      shown = true;
    } catch { /* fall through to the Word preview */ }
  }
  if (!shown && doc.name.endsWith(".docx")) {
    // No PDF rendition (converter unavailable or it failed): show the Word file's own text and tables, sandboxed.
    // Fetched with the session and shown in a sandboxed frame (no scripts, no same-origin access).
    try {
      const res = await fetch(trPath(`/applications/${appId}/artifacts/${doc.id}/preview`), { credentials: "same-origin" });
      if (!res.ok) throw new Error(String(res.status));
      const html = await res.text();
      frame.setAttribute("sandbox", "");
      frame.removeAttribute("src");
      frame.srcdoc = html;
      banner.hidden = false;
      banner.textContent = "A PDF copy isn't available for this document, so this is a Word preview of the same file: its text and tables, without exact page layout. Download the Word file to see the final layout.";
      shown = true;
    } catch { /* fall through to the message below */ }
  }
  if (!shown) {
    frame.src = "about:blank";
    banner.hidden = false;
    banner.textContent = "This document could not be previewed. Download it to review it.";
  }
  box.dataset.loading = "false";
  // Opening a draft for review counts as reviewing it (the checksum is sent with the approval).
  if (doc.kind === "draft") {
    tr.reviewed.add(doc.id);
    if (pdf) tr.reviewed.add(pdf.id);
    if (tr.v) renderOutputs(tr.v);
    updateActionButton();
  }
}
function updateActionButton() {
  const a = tr.v?.application;
  if (!a) return;
  const action = actionFor(a);
  const btn = $("[data-a-action]");
  if (action && !btn.hidden && btn.dataset.working !== "true") { btn.disabled = !!action.disabled; btn.title = action.disabled && action.why ? action.why : ""; btn.onclick = action.run; }
}
function closeViewer() {
  const box = $("[data-tr-viewer]");
  if (!box || box.hidden) return;
  box.hidden = true;
  $("[data-tr-viewer-frame]").removeAttribute("src");
  $("[data-tr-viewer-frame]").removeAttribute("srcdoc");
  revokeViewerUrl();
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
  // Leaving an application that never got a file removes the empty record.
  $("[data-app-back]").onclick = async () => {
    const v = tr.v;
    if (v && v.application.state === "CREATED" && !v.attachments.length) {
      try { await tcall(`/applications/${v.application.id}`, { method: "DELETE" }); } catch { /* keep it */ }
    }
    openApps();
  };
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
  // Intelligence preference: stored on the application before anything is read.
  $("[data-tr-model]").onchange = async (e) => {
    const box = e.target;
    try {
      const v = await tcall(`/applications/${tr.v.application.id}/options`, { method: "PATCH", ...jsonBody({ useModel: box.checked }) });
      tr.v = { ...tr.v, application: v.application };
      renderApp({ ...tr.v, ...v, data: tr.v.data });
    } catch (err) {
      box.checked = !box.checked;
      say(err.message, "error");
    }
  };
  $("[data-a-title-input]").onchange = async (e) => {
    try { await tcall(`/applications/${tr.v.application.id}/options`, { method: "PATCH", ...jsonBody({ title: e.target.value }) }); } catch (err) { say(err.message, "error"); }
  };
  $("[data-tr-use-sample]").onclick = async () => {
    const f = new File([app.demoSource.text], app.demoSource.fileName, { type: "application/json" });
    await addSources([f]);
  };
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
