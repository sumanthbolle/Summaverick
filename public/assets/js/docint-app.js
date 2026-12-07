/*
 * docint-app.js — Summaverick Document Intelligence (hosted).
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
const app = { me: null, org: null, role: null, view: "jobs", job: null, form: null, dirty: false };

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
    const next = params.get("invite") ? `/document-intelligence/app?invite=${params.get("invite")}` : "/document-intelligence/app";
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
      history.replaceState(null, "", "/document-intelligence/app");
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
    openJobs();
  };
  for (const t of document.querySelectorAll("[data-app-tab]")) t.hidden = t.dataset.appTab === "activity" && app.role === "member";
  window.docintWorkspace?.configure({ api: `${API}${orgPath()}`, collection: "drafts", hosted: true, onApproved, draftName: () => $("[data-draft-name]").value.trim() });
  if (hash.get("job")) return openJob(hash.get("job"));
  openJobs();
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
              el("button", { type: "button", class: "btn btn-primary", text: "Start a job", onclick: () => newJob(t) }),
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

// ------------------------------------------------------------ jobs

async function openJobs() {
  show("jobs");
  history.replaceState(null, "", `#org=${app.org}`);
  const [{ jobs }, { templates }] = await Promise.all([call(orgPath("/jobs")), call(orgPath("/templates"))]);
  const sel = $("[data-newjob-template]");
  sel.replaceChildren(...templates.map((t) => el("option", { value: t.id, text: `${t.name} (v${t.version})` })));
  $("[data-newjob]").hidden = !templates.length;
  $("[data-newjob-empty]").hidden = !!templates.length;
  const list = $("[data-jobs]");
  list.replaceChildren(
    ...(jobs.length
      ? jobs.map((j) =>
          el(
            "li",
            { class: "docint-row docint-row--job" },
            el("button", { type: "button", class: "docint-row-main", onclick: () => openJob(j.id) }, el("span", { class: "docint-file-name", text: j.title }), el("span", { class: "docint-muted", text: `${j.template_name ?? "Template"} · updated ${fmtDate(j.updated_at)}${j.due_at ? ` · due ${fmtDate(j.due_at)}` : ""}` })),
            el("span", { class: "docint-status", "data-status": j.status, text: STATUS[j.status] }),
          ),
        )
      : [el("li", { class: "docint-empty", text: "No jobs yet." })]),
  );
}

function newJob(t) {
  openJobs().then(() => {
    $("[data-newjob-template]").value = t.id;
    $("[data-newjob-title]").focus();
  });
}

async function createJob(e) {
  e.preventDefault();
  const f = e.target;
  try {
    const r = await call(orgPath("/jobs"), { method: "POST", ...jsonBody({ templateId: f.template.value, title: f.title.value, dueAt: f.due.value || null }) });
    f.reset();
    openJob(r.jobId);
  } catch (err) {
    say(err.message, "error");
  }
}

async function openJob(id) {
  history.replaceState(null, "", `#org=${app.org}&job=${id}`);
  try {
    // Render before showing: typing into a form that is about to be rebuilt would be lost.
    const v = await call(orgPath(`/jobs/${id}`));
    renderJob(v);
    show("job");
  } catch (e) {
    say(e.message, "error");
    openJobs();
  }
}

function renderJob(v) {
  app.job = v;
  app.dirty = false;
  const j = v.job;
  const locked = !["draft", "awaiting_client", "in_review"].includes(j.status);
  $("[data-job-title]").textContent = j.title;
  $("[data-job-meta]").textContent = `${j.template.name} v${j.template.version}${j.dueAt ? ` · due ${fmtDate(j.dueAt)}` : ""} · files deleted automatically after ${fmtDate(j.expiresAt)}`;
  const at = PIPE.indexOf(j.status);
  $("[data-job-pipe]").replaceChildren(...PIPE.map((s, i) => el("li", { "data-state": i < at ? "done" : i === at ? "active" : "todo", text: STATUS[s] })));

  // Values
  const formBox = $("[data-job-form]");
  app.form = buildForm(formBox, { fields: v.fields, lists: v.lists, values: v.values, onChange: () => { app.dirty = true; $("[data-job-save]").disabled = false; } });
  for (const i of formBox.querySelectorAll("input, textarea, select, button")) i.disabled = locked;
  $("[data-job-save]").disabled = true;
  $("[data-job-save]").hidden = locked;
  $("[data-job-generate]").hidden = locked;
  $("[data-job-ask]").hidden = locked;

  // Files
  const outs = v.outputs.filter((o) => (["approved", "signing", "completed"].includes(j.status) ? o.final : !o.final));
  $("[data-job-files]").replaceChildren(
    ...(outs.length
      ? outs.map((o) => el("li", { class: "docint-row" }, el("span", { class: "docint-file-name", text: o.name }), el("span", { class: "docint-muted", text: `${Math.max(1, Math.round(o.bytes / 1024))} KB` }), el("a", { class: "btn btn-ghost", href: `${API}${orgPath(`/jobs/${j.id}/outputs/${o.id}`)}`, text: "Download" })))
      : [el("li", { class: "docint-empty", text: "Generate the documents to review them here." })]),
  );
  $("[data-job-approve]").hidden = !j.canApprove;
  $("[data-job-approve-note]").textContent = j.status === "in_review" && !j.canApprove ? "Waiting for approval by an admin or the assigned reviewer (someone other than the preparer)." : "";
  $("[data-job-reopen]").hidden = !["approved", "signing"].includes(j.status);
  $("[data-job-sign]").hidden = !["approved", "signing"].includes(j.status);
  $("[data-job-complete]").hidden = !["approved", "signing"].includes(j.status);

  // Links and signatures
  $("[data-job-links]").replaceChildren(
    ...v.links.map((l) => el("li", { class: "docint-row" }, el("span", { text: l.kind === "signing" ? `Signature: ${l.name} <${l.email}>` : `Questionnaire: ${l.email}` }), el("span", { class: "docint-muted", text: l.used_at ? `${l.kind === "signing" ? "Signed" : "Submitted"} ${fmtDate(l.used_at)}` : `Sent ${fmtDate(l.created_at)} · expires ${fmtDate(l.expires_at)}` }))),
  );
  $("[data-job-links-wrap]").hidden = !v.links.length;

  // Questionnaire field picker
  const pick = $("[data-ask-fields]");
  const inList = new Set(v.lists.flatMap((g) => g.fieldKeys));
  pick.replaceChildren(
    ...v.fields.filter((f) => !inList.has(f.key)).map((f) => el("label", { class: "docint-check" }, el("input", { type: "checkbox", value: f.key, checked: !String(v.values[f.key] ?? "").trim() }), f.label)),
    ...v.lists.map((g) => el("label", { class: "docint-check" }, el("input", { type: "checkbox", value: g.key }), `${groupName(g.label)} (list)`)),
  );
}

async function saveValues() {
  const r = await call(orgPath(`/jobs/${app.job.job.id}/values`), { method: "PUT", ...jsonBody({ values: app.form.values }) });
  renderJob(r);
  return r;
}

async function jobAction(path, body, okText) {
  try {
    if (app.dirty) await saveValues();
    const r = await call(orgPath(`/jobs/${app.job.job.id}${path}`), { method: "POST", ...(body ? jsonBody(body) : {}) });
    renderJob(r.job ? r : await call(orgPath(`/jobs/${app.job.job.id}`)));
    if (okText) say(typeof okText === "function" ? okText(r) : okText);
    return r;
  } catch (e) {
    say(e.message, "error");
  }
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
  $("[data-app-tab=jobs]").onclick = openJobs;
  $("[data-app-tab=templates]").onclick = openTemplates;
  $("[data-app-tab=team]").onclick = openTeam;
  $("[data-app-tab=activity]").onclick = openActivity;
  $("[data-new-template]").onclick = () => openBuilder(null, "");
  $("[data-builder-back]").onclick = openTemplates;
  $("[data-newjob]").onsubmit = createJob;
  $("[data-job-back]").onclick = openJobs;
  $("[data-job-save]").onclick = () => saveValues().then(() => say("Saved.")).catch((e) => say(e.message, "error"));
  $("[data-job-generate]").onclick = () => jobAction("/generate", null, "Draft documents generated and verified. Review them, then ask for approval.");
  $("[data-job-approve]").onclick = () => jobAction("/approve", null, "Approved. Final documents are ready.");
  $("[data-job-reopen]").onclick = () => jobAction("/reopen", null, "Reopened. Final files and signatures were removed.");
  $("[data-job-complete]").onclick = () => jobAction("/complete", null, "Completed. The files are deleted automatically at the end of the retention period.");
  $("[data-job-delete]").onclick = async () => {
    if (!confirm("Delete this job and all its files now?")) return;
    await call(orgPath(`/jobs/${app.job.job.id}`), { method: "DELETE" });
    openJobs();
  };
  $("[data-ask-form]").onsubmit = (e) => {
    e.preventDefault();
    const keys = [...e.target.querySelectorAll("[data-ask-fields] input:checked")].map((i) => i.value);
    jobAction("/links", { kind: "questionnaire", email: e.target.email.value, fieldKeys: keys }, (r) => (r.devLink ? `Questionnaire sent. (Development link: ${r.devLink})` : "Questionnaire sent."));
  };
  $("[data-sign-form]").onsubmit = (e) => {
    e.preventDefault();
    jobAction("/links", { kind: "signing", email: e.target.email.value, name: e.target.signer.value }, (r) => (r.devLink ? `Sent for signature. (Development link: ${r.devLink})` : "Sent for signature."));
  };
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
    location.href = "/document-intelligence/app";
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
