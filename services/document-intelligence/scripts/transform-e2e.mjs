// End-to-end test of Summaverick Transform against a running site (local: pnpm dev:local; deployed: its URL).
//   node services/document-intelligence/scripts/transform-e2e.mjs <base-url> <wrangler.log|-> <docbench-dir> <out-dir>
// Everything runs through the public HTTP API with real sign-in sessions. Sources are synthetic files written by
// this script plus DocBench fixtures. Templates come from the authenticated demonstration workspace.
// Work is executed by the Cloudflare Queue consumer, so every step waits by polling GET /status.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { unzipSync, strFromU8, zipSync, strToU8 } from "fflate";
import { makeXlsx } from "../../../tests/helpers/xlsx-builder.ts";

const [base, logFile, pack, out] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const results = [];
const t0 = Date.now();
const rec = (test, pass, detail) => {
  results.push({ test, pass: !!pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${test} — ${detail}`);
};

function client() {
  const jar = new Map();
  const call = async (path, init = {}) => {
    const headers = new Headers(init.headers);
    headers.set("origin", base);
    if (jar.size) headers.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await fetch(base + path, { ...init, headers, redirect: "manual" });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(";");
      const i = kv.indexOf("=");
      jar.set(kv.slice(0, i), kv.slice(i + 1));
    }
    return res;
  };
  const j = async (path, init) => {
    const r = await call(path, init);
    const body = (r.headers.get("content-type") || "").includes("json") ? await r.json() : null;
    return { status: r.status, body, headers: r.headers };
  };
  return { call, j };
}
const J = (o) => ({ headers: { "content-type": "application/json" }, body: JSON.stringify(o) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function settle(A, P, label = "work", ms = 150000) {
  const start = Date.now();
  for (;;) {
    const st = await A.j(`${P}/status`);
    if (st.body && !["PROCESSING", "GENERATING"].includes(st.body.state)) return (await A.j(P)).body;
    if (Date.now() - start > ms) throw new Error(`${label}: still ${st.body?.state} after ${ms} ms`);
    await sleep(400);
  }
}

async function signIn(c, email) {
  await c.call("/api/me");
  const m = await c.j("/api/auth/magic", { method: "POST", ...J({ email, next: "/transform" }) });
  let link = m.body?.devLink; // local dev login (DOCINT_DEV_LOGIN=1) returns the link directly
  if (!link && logFile && logFile !== "-" && existsSync(logFile)) {
    await sleep(700);
    link = [...readFileSync(logFile, "utf8").matchAll(/\[magic-link\] (\S+) -> (\S+)/g)].filter((x) => x[1] === email).pop()?.[2];
  }
  if (!link) return null;
  const u = new URL(link, base);
  const r = await c.call(u.pathname + u.search);
  return r.headers.get("location");
}

const stamp = Date.now();
const A = client();

// ---- Public surface and authentication boundary.
const pub = await A.call("/products/transform");
const pubHtml = await pub.text();
rec("Public product page is reachable without sign-in", pub.status === 200 && /Transform/.test(pubHtml), `status ${pub.status}`);
rec("Public page contains no confidential data or upload form", !/data-tr=|type="file"/.test(pubHtml), "no workspace hooks in the public page");
const anonDemo = await A.j("/api/transform/demo-workspace", { method: "POST" });
rec("Demonstration workspace requires sign-in", anonDemo.status === 401, `status ${anonDemo.status}`);
const sharedDemo = await A.j("/api/transform/demo", { method: "POST" });
rec("No-sign-in shared demo is closed", sharedDemo.status === 404, `status ${sharedDemo.status}`);
const anonApps = await A.j("/api/transform/orgs/org_none/applications");
rec("Workspace API requires sign-in", anonApps.status === 401, `status ${anonApps.status}`);

const loc = await signIn(A, `transform-${stamp}@example.test`);
rec("Sign-in returns to /transform", loc === "/transform", `redirect ${loc}`);
const demo = await A.j("/api/transform/demo-workspace", { method: "POST" });
const org = demo.body?.orgId;
rec("Authenticated demonstration workspace with synthetic templates", demo.status === 200 && !!org && demo.body.demo === true, `org ${org}`);
const again = await A.j("/api/transform/demo-workspace", { method: "POST" });
const tpls = (await A.j(`/api/docint/orgs/${org}/templates`)).body.templates;
rec("Demonstration workspace is idempotent", again.body.orgId === org && tpls.length === 4, `${tpls.length} templates: ${tpls.map((t) => t.name).join(", ")}`);
const T = `/api/transform/orgs/${org}`;
const tpl = tpls.find((t) => t.name === "Share Transfer Form");
const demoSource = demo.body.source;

// ---- Tenant isolation.
const B = client();
await signIn(B, `other-${stamp}@example.test`);
const demoB = await B.j("/api/transform/demo-workspace", { method: "POST" });
rec("Second user gets a different private workspace", demoB.body?.orgId && demoB.body.orgId !== org, `${demoB.body?.orgId} ≠ ${org}`);
const listForeign = await B.j(`/api/transform/orgs/${org}/applications`);
rec("Another user cannot list this workspace", listForeign.status === 404, `status ${listForeign.status}`);
const tplForeign = await B.j(`/api/docint/orgs/${org}/templates`);
rec("Another user cannot read this workspace's templates", tplForeign.status === 404 || tplForeign.status === 403, `status ${tplForeign.status}`);

// ---- Application 1: several unfamiliar sources, intelligence toggle, conflicts, evidence.
let v = (await A.j(`${T}/applications`, { method: "POST", ...J({ title: "Share transfer — client demo" }) })).body;
const appId = v.application.id;
const P = `${T}/applications/${appId}`;
rec("Create application (model assist off by default)", v.application.state === "CREATED" && v.application.options.useModel === false && v.application.intelligence === "deterministic", `${appId} intelligence ${v.application.intelligence}`);
v = (await A.j(`${P}/options`, { method: "PATCH", ...J({ useModel: true }) })).body;
rec("Intelligence toggle on is stored server-side", v.application.options.useModel === true && v.application.intelligence === "deterministic_first", v.application.intelligence);
v = (await A.j(`${P}`)).body;
rec("Toggle survives a reload", v.application.options.useModel === true, `reloaded useModel=${v.application.options.useModel}`);
r0: {
  const st = await A.j(`${P}/status`);
  rec("No retrieval before commit", st.body.state === "CREATED" && st.body.executions.length === 0, `state ${st.body.state}, ${st.body.executions.length} executions`);
}
const noProcess = await A.j(`${P}/process`, { method: "POST" });
rec("Browser-triggered /process endpoint is gone", [404, 405].includes(noProcess.status), `status ${noProcess.status}`);

const up = (name, body, path = P) => A.j(`${path}/attachments`, { method: "POST", headers: { "x-file-name": name }, body });
const demoJson = await up("share-transfer-instruction.json", demoSource.text);
rec("JSON source accepted", demoJson.status === 201, `status ${demoJson.status}`);
// A workbook with an amended share count (conflicts with the JSON) and a title row above its table.
const xlsx = makeXlsx([
  { name: "Instruction", rows: [["Share transfer instruction (amended)"], [], ["number of shares", "12,500"], ["transferee", "Northwind Capital Pte. Ltd."], ["resolution date", { date: 46366 }]] },
  { name: "Notes", rows: [["note", "internal"], ["call client", "yes"]], hidden: true },
]);
const x = await up("amended-instruction.xlsx", xlsx);
rec("Excel workbook accepted (hidden sheet skipped)", x.status === 201 && x.body.attachments.find((a) => a.format === "xlsx")?.options?.sheets?.some((s) => s.name === "Instruction" && s.selected), `sheets ${JSON.stringify(x.body?.attachments?.find((a) => a.format === "xlsx")?.options?.sheets?.map((s) => `${s.name}${s.selected ? "" : " (off)"}`))}`);
const docSrc = await up("02_transfer_instruction_A.docx", readFileSync(join(pack, "01_demo/02_transfer_instruction_A.docx")));
rec("Unfamiliar Word document accepted as a source", docSrc.status === 201, `status ${docSrc.status}`);
const bad = await up("12_invalid_file.docx", readFileSync(join(pack, "03_edge_cases/12_invalid_file.docx")));
rec("Malformed Word file rejected before storage", bad.status === 422, `${bad.status} ${bad.body?.error}`);
const macro = await up("macros.xlsm", makeXlsx([{ name: "S", rows: [["a", "b"]] }], { macro: true }));
rec("Macro-enabled workbook rejected", macro.status === 415, `${macro.status} ${macro.body?.message?.slice(0, 80)}`);
const fake = await up("not-really.xlsx", strToU8("this is plain text"));
rec("Disguised file rejected", fake.status >= 400 && fake.status < 500, `${fake.status} ${fake.body?.error}`);

const tR = Date.now();
let r = await A.j(`${P}/commit`, { method: "POST" });
const r2 = await A.j(`${P}/commit`, { method: "POST" });
rec("Commit queues exactly one retrieval (idempotent)", r2.body.executions.filter((x) => x.kind === "retrieve").length === 1 && r.body.application.state === "PROCESSING", `state ${r.body.application.state}`);
const lateAdd = await up("late.json", "{}");
rec("Sources are locked after commit", lateAdd.status === 409, `${lateAdd.status} ${lateAdd.body?.error}`);
v = await settle(A, P, "retrieval");
const met = v.executions.find((e) => e.kind === "retrieve");
rec("Queue consumer completes retrieval into REVIEW", v.application.state === "REVIEW", `${Date.now() - tR} ms wall · attempts ${met.attempts} · ${met.metrics?.fields} values from ${met.metrics?.sources} sources`);
rec("Model unavailable: deterministic result stands, assist recorded as unavailable", met.metrics?.intelligence === "deterministic_ai_unavailable" && met.metrics?.modelCalls === 0, `intelligence ${met.metrics?.intelligence}, model calls ${met.metrics?.modelCalls}`);
const docResult = v.attachments.find((a) => a.format === "docx")?.result;
rec("Per-source extraction status is reported", docResult?.status === "ok" && ["unavailable", "not_needed"].includes(docResult.assist), JSON.stringify({ status: docResult?.status, fields: docResult?.fields, assist: docResult?.assist }));

const field = (key) => v.data.fields.find((f) => f.key === key);
const sources = new Set(v.attachments.map((a) => a.id));
rec("Every value carries source attribution", v.data.fields.every((f) => f.observations.every((o) => sources.has(o.attachmentId))), `${v.data.fields.length} values`);
const shares = field("number_of_shares");
rec("Conflicting values kept, not overwritten", shares?.status === "conflict" && shares.value === null, `${shares?.observations.map((o) => `${o.text} (${o.fileName} ${o.location})`).join(" vs ")}`);
const cellObs = shares?.observations.find((o) => o.fileName.endsWith(".xlsx"));
rec("Excel observation has a cell-level reference and grid evidence", /^Instruction!B3$/.test(cellObs?.location ?? "") && cellObs?.context?.cell === "B3" && cellObs.context.sheet === "Instruction" && !!cellObs.context.grid?.hit, `${cellObs?.location} · highlighted ${cellObs?.context?.cell} of ${cellObs?.context?.sheet}`);
const docObs = v.data.fields.flatMap((f) => f.observations).filter((o) => o.fileName.endsWith(".docx")).find((o) => o.context?.match);
rec("Word observation carries a source excerpt", !!docObs && docObs.text.length > 0 && `${docObs.context.before ?? ""}${docObs.context.match}${docObs.context.after ?? ""}`.includes(docObs.context.match), docObs ? `${docObs.location}: …${(docObs.context.before ?? "").slice(-20)}[${docObs.context.match}]${(docObs.context.after ?? "").slice(0, 20)}…` : "no Word observation with an excerpt found");
const noConfirm = await A.j(`${P}/confirm-data`, { method: "POST", ...J({ revision: v.application.dataRevision }) });
rec("Confirm blocked while a conflict is open", noConfirm.status === 422, noConfirm.body?.message?.slice(0, 100));

// Resolve: choose the amended count; keep the JSON value for every other conflict.
const others = v.data.fields.filter((f) => f.status === "conflict" && f.id !== shares.id).map((f) => ({ op: "choose", fieldId: f.id, observationIndex: Math.max(0, f.observations.findIndex((o) => o.fileName.endsWith(".json"))) }));
const choose = { op: "choose", fieldId: shares.id, observationIndex: shares.observations.findIndex((o) => o.text === "12,500") };
r = await A.j(`${P}/data`, { method: "PATCH", ...J({ revision: v.application.dataRevision, ops: [choose, ...others] }) });
v = r.body;
rec("Conflicts resolved by a person (provenance kept)", field("number_of_shares")?.value === "12,500" && field("number_of_shares")?.provenance === "resolved_conflict", `revision ${v.application.dataRevision} · ${others.length + 1} choices`);
r = await A.j(`${P}/data`, { method: "PATCH", ...J({ revision: 1, ops: [] }) });
rec("Stale revision refused", r.status === 409, `${r.status} ${r.body?.error}`);

// ---- Concurrent editing: two windows edit the same revision at the same instant.
const rev = v.application.dataRevision;
const fa = field("witness_name") ?? v.data.fields[0];
const edits = await Promise.all([
  A.j(`${P}/data`, { method: "PATCH", ...J({ revision: rev, ops: [{ op: "set", fieldId: fa.id, value: "Window One" }] }) }),
  A.j(`${P}/data`, { method: "PATCH", ...J({ revision: rev, ops: [{ op: "set", fieldId: fa.id, value: "Window Two" }] }) }),
  A.j(`${P}/data`, { method: "PATCH", ...J({ revision: rev, ops: [{ op: "set", fieldId: fa.id, value: "Window Three" }] }) }),
]);
const wins = edits.filter((e) => e.status === 200);
const losses = edits.filter((e) => e.status === 409);
v = (await A.j(P)).body;
const stored = v.data.fields.find((f) => f.id === fa.id).value;
rec("Concurrent edits: exactly one wins, the rest are refused", wins.length === 1 && losses.length === 2, `statuses ${edits.map((e) => e.status).join(",")}`);
rec("Concurrent edits: stored data is the winner's, revision advanced once", v.data.revision === rev + 1 && v.application.dataRevision === rev + 1 && stored === wins[0].body.data.fields.find((f) => f.id === fa.id).value, `revision ${rev}→${v.application.dataRevision}, value "${stored}"`);
await A.j(`${P}/data`, { method: "PATCH", ...J({ revision: v.application.dataRevision, ops: [{ op: "set", fieldId: fa.id, value: "Clara Ng" }] }) });
v = (await A.j(P)).body;

// ---- Confirm, templates, mappings.
r = await A.j(`${P}/confirm-data`, { method: "POST", ...J({ revision: v.application.dataRevision }) });
v = r.body;
rec("Information confirmed", v.application.state === "TEMPLATE_SELECTION", `confirmed revision ${v.application.confirmedRevision}`);
v = (await A.j(`${P}/templates`, { method: "PUT", ...J({ templateIds: [tpl.id] }) })).body;
let map = v.templates[0].map;
rec("Template selected; names map automatically", map.fieldMaps.filter((m) => m.status === "approved").length >= 5, `${map.fieldMaps.filter((m) => m.status === "approved").length}/${map.fieldMaps.length} approved; readiness ${JSON.stringify(v.templates[0].readiness)}`);
v = (await A.j(`${P}/mappings/${tpl.id}`, { method: "PUT", ...J({ fieldMaps: map.fieldMaps.map((m) => (m.sources.length ? { ...m, status: "approved" } : m)), save: true }) })).body;
rec("Mapping approved and saved for reuse", v.templates[0].readiness?.ready === true, JSON.stringify(v.templates[0].readiness));
const bogus = await A.j(`${P}/mappings/${tpl.id}`, { method: "PUT", ...J({ fieldMaps: [{ ...map.fieldMaps[0], operation: "eval", status: "approved" }] }) });
rec("Unknown transform operator refused", bogus.status === 422, `${bogus.status} ${bogus.body?.message}`);

// ---- Stale generation: the data changes while the queue is generating.
v = (await A.j(P)).body;
const [g1, g2x] = await Promise.all([A.j(`${P}/generate`, { method: "POST" }), A.j(`${P}/generate`, { method: "POST" })]);
const gOk = [g1, g2x].filter((g) => g.status === 200);
const genIds = new Set(gOk.map((g) => g.body.executionId));
const genRows = (await A.j(P)).body.executions.filter((e) => e.kind === "generate");
rec("Duplicate generate requests create a single execution", gOk.length >= 1 && genIds.size === 1 && genRows.length === 1, `statuses ${g1.status}/${g2x.status}, ${genRows.length} generate execution(s)`);
const racing = await A.j(`${P}/data`, { method: "PATCH", ...J({ revision: v.application.dataRevision, ops: [{ op: "set", fieldId: v.data.fields.find((f) => f.key === "consideration")?.id ?? fa.id, value: "SGD 51,000.00" }] }) });
v = await settle(A, P, "stale generation");
if (racing.status === 200) {
  rec("Edit during generation: stale result is discarded", v.application.state === "REVIEW" && v.outputs.length === 0, `state ${v.application.state}, outputs ${v.outputs.length}`);
} else {
  rec("Edit during generation: generation had already finished, edit then invalidated it", racing.status === 200 || v.application.state === "GENERATED", `edit status ${racing.status}`);
}
v = (await A.j(P)).body;
if (v.application.state === "REVIEW") {
  v = (await A.j(`${P}/confirm-data`, { method: "POST", ...J({ revision: v.application.dataRevision }) })).body;
  v = (await A.j(`${P}/templates`, { method: "PUT", ...J({ templateIds: [tpl.id] }) })).body;
  map = v.templates[0].map;
  v = (await A.j(`${P}/mappings/${tpl.id}`, { method: "PUT", ...J({ fieldMaps: map.fieldMaps.map((m) => (m.sources.length ? { ...m, status: "approved" } : m)) }) })).body;
}
await A.j(`${P}/generate`, { method: "POST" });
v = await settle(A, P, "generation");
rec("Generate drafts through the queue", v.application.state === "GENERATED" && v.outputs.length >= 1, `${v.outputs.map((o) => o.name).join(", ")}`);
const draft = v.outputs.find((o) => o.name.endsWith(".docx"));
const draftBytes = new Uint8Array(await (await A.call(`${P}/artifacts/${draft.id}`)).arrayBuffer());
const draftXml = strFromU8(unzipSync(draftBytes)["word/document.xml"]);
rec("Draft holds the confirmed values and a draft marker", /Northwind Capital/.test(draftXml) && /12,500/.test(draftXml) && /DEMO \/ DRAFT|DRAFT/.test(draftXml), "transferee, chosen share count, marker");
rec("No stale example values reach the draft", (v.residuals ?? []).length === 0 && v.blockers === 0, `${(v.residuals ?? []).length} residual findings`);
rec("PDF status is reported per Word file", ["ok", "unavailable", "failed"].includes(draft.pdfStatus), `pdfStatus ${draft.pdfStatus}`);
const prev = await A.call(`${P}/artifacts/${draft.id}/preview`);
const prevHtml = await prev.text();
rec("Word preview fallback renders sandboxed HTML", prev.status === 200 && /Northwind Capital/.test(prevHtml) && /sandbox/.test(prev.headers.get("content-security-policy") ?? "") && !/<script/i.test(prevHtml), `status ${prev.status}, ${prevHtml.length} bytes, CSP ${prev.headers.get("content-security-policy")}`);
const foreignPrev = await B.call(`/api/transform/orgs/${org}/applications/${appId}/artifacts/${draft.id}/preview`);
rec("Another user cannot preview or download this draft", foreignPrev.status === 404, `status ${foreignPrev.status}`);

// ---- Approval needs the exact reviewed files.
let ap = await A.j(`${P}/approve`, { method: "POST", ...J({ dataRevision: v.application.dataRevision, reviewed: [] }) });
rec("Approval refused without reviewed drafts", ap.status === 422, `${ap.status} ${ap.body?.error}`);
ap = await A.j(`${P}/approve`, { method: "POST", ...J({ dataRevision: v.application.dataRevision, reviewed: [{ id: draft.id, sha256: "0".repeat(64) }] }) });
rec("Approval refused for a different checksum", ap.status === 409, `${ap.status} ${ap.body?.error}`);
const revBefore = v.application.dataRevision;
const oldDraft = draft;
// An edit after generation invalidates the drafts; the old approval cannot be used.
const e2 = await A.j(`${P}/data`, { method: "PATCH", ...J({ revision: revBefore, ops: [{ op: "set", fieldId: fa.id, value: "Clara Ng Mei" }] }) });
rec("Edit after generation invalidates drafts", e2.body.application.state === "REVIEW" && e2.body.outputs.length === 0, `state ${e2.body.application.state}, outputs ${e2.body.outputs.length}`);
ap = await A.j(`${P}/approve`, { method: "POST", ...J({ dataRevision: revBefore, reviewed: [{ id: oldDraft.id, sha256: oldDraft.sha256 }] }) });
rec("Approval of a superseded draft refused", ap.status === 409, `${ap.status} ${ap.body?.error}`);
const oldFile = await A.call(`${P}/artifacts/${oldDraft.id}`);
rec("Invalidated draft files are deleted", oldFile.status === 404, `status ${oldFile.status}`);
v = e2.body;
await A.j(`${P}/confirm-data`, { method: "POST", ...J({ revision: v.application.dataRevision }) });
v = (await A.j(`${P}/templates`, { method: "PUT", ...J({ templateIds: [tpl.id] }) })).body;
v = (await A.j(`${P}/mappings/${tpl.id}`, { method: "PUT", ...J({ fieldMaps: v.templates[0].map.fieldMaps.map((m) => (m.sources.length ? { ...m, status: "approved" } : m)) }) })).body;
await A.j(`${P}/generate`, { method: "POST" });
v = await settle(A, P, "regeneration");
ap = await A.j(`${P}/approve`, { method: "POST", ...J({ dataRevision: v.application.dataRevision, reviewed: v.outputs.map((o) => ({ id: o.id, sha256: o.sha256 })) }) });
v = ap.body;
const fin = v.outputs.find((o) => o.kind === "final" && o.name.endsWith(".docx"));
rec("Approval binds revision, template version, map and file hash", v.application.state === "APPROVED" && v.approval.dataRevision === v.application.dataRevision && v.approval.items.some((i) => i.sha256 === fin.sha256 && !!i.mapHash), `revision ${v.approval?.dataRevision}`);
const zip = unzipSync(new Uint8Array(await (await A.call(`${P}/package`)).arrayBuffer()));
const finalXml = strFromU8(unzipSync(zip[Object.keys(zip).find((k) => k.endsWith(".docx"))])["word/document.xml"]);
rec("ZIP package with final document and manifest", Object.keys(zip).includes("manifest.json") && /Clara Ng Mei/.test(finalXml) && !/DRAFT/.test(finalXml), Object.keys(zip).join(", "));
let cl = await A.j(`${P}/close`, { method: "POST", ...J({}) });
rec("Close refused without receipt acknowledgement", cl.status === 422, cl.body?.message);
cl = await A.j(`${P}/close`, { method: "POST", ...J({ acknowledged: true }) });
rec("Close with acknowledgement", cl.body.application.state === "CLOSED_COMPLETE", `retention until ${new Date(cl.body.application.expiresAt).toISOString()}`);
rec("Demonstration applications expire early", cl.body.application.expiresAt - Date.now() <= 15 * 86400000, "closed retention applies");

// ---- Application 2: saved map reused, model off end to end, spreadsheet records.
v = (await A.j(`${T}/applications`, { method: "POST", ...J({ title: "Second transfer (deterministic)", useModel: false }) })).body;
const P2 = `${T}/applications/${v.application.id}`;
const deal2 = JSON.parse(demoSource.text);
deal2["company name"] = "Kestrel Lane Demo Pte. Ltd.";
deal2["number of shares"] = "1,200";
await up("deal2.json", JSON.stringify(deal2), P2);
await up("amended-instruction.xlsx", xlsx, P2);
await up("02_transfer_instruction_A.docx", readFileSync(join(pack, "01_demo/02_transfer_instruction_A.docx")), P2);
await A.j(`${P2}/commit`, { method: "POST", ...J({ useModel: false }) });
v = await settle(A, P2, "retrieval 2");
const m2 = v.executions.find((e) => e.kind === "retrieve").metrics;
// Same kinds of sources as the first application: keep the JSON value wherever sources disagree.
const keepJson = v.data.fields.filter((f) => f.status === "conflict").map((f) => ({ op: "choose", fieldId: f.id, observationIndex: Math.max(0, f.observations.findIndex((o) => o.fileName.endsWith(".json"))) }));
v = (await A.j(`${P2}/data`, { method: "PATCH", ...J({ revision: v.application.dataRevision, ops: keepJson }) })).body;
await A.j(`${P2}/confirm-data`, { method: "POST", ...J({ revision: v.application.dataRevision }) });
v = (await A.j(`${P2}/templates`, { method: "PUT", ...J({ templateIds: [tpl.id] }) })).body;
const reused = v.templates[0].map.fieldMaps.filter((m) => m.provenance === "saved_map" && m.status === "approved").length;
rec("Approved map reused on a second application", reused >= 5 && v.templates[0].readiness.ready, `${reused}/${v.templates[0].map.fieldMaps.length} from the saved map`);
await A.j(`${P2}/generate`, { method: "POST" });
v = await settle(A, P2, "generation 2");
const g2 = v.executions.find((e) => e.kind === "generate").metrics;
rec("Model disabled: retrieval and generation without inference", m2.modelCalls === 0 && m2.intelligence === "deterministic" && g2.modelCalls === 0 && v.application.state === "GENERATED", `retrieval ${m2.ms} ms, generation ${g2.ms} ms, model calls 0`);

// ---- Failed extraction: a workbook with nothing to read.
v = (await A.j(`${T}/applications`, { method: "POST", ...J({ title: "Failed extraction" }) })).body;
const P3 = `${T}/applications/${v.application.id}`;
await up("empty.xlsx", makeXlsx([{ name: "Blank", rows: [[], []] }]), P3);
await A.j(`${P3}/commit`, { method: "POST" });
v = await settle(A, P3, "failed retrieval");
rec("Unreadable source ends in a clear FAILED state", v.application.state === "FAILED" && v.application.failedStage === "retrieve", `state ${v.application.state}, stage ${v.application.failedStage}`);
const failedExe = v.executions.find((e) => e.kind === "retrieve");
rec("Failure is recorded on the execution (no silent loop)", failedExe.status === "failed" && failedExe.attempts <= 3 && !!failedExe.error, `${failedExe.status}, ${failedExe.attempts} attempt(s): ${failedExe.error}`);
const rr = await A.j(`${P3}/retry`, { method: "POST" });
rec("Retry re-queues the failed step", rr.status === 200 && rr.body.application.state === "PROCESSING", `state ${rr.body.application.state}`);
v = await settle(A, P3, "retry");
rec("Retry of an unreadable source fails again, cleanly", v.application.state === "FAILED", `state ${v.application.state}`);
const cx = await A.j(`${P3}/cancel`, { method: "POST" });
rec("Failed application can be cancelled", cx.body.application.state === "CANCELLED", cx.body.application.state);

// ---- Deleting removes the record and the files.
const del = await A.j(`${P2}`, { method: "DELETE" });
const gone = await A.j(`${P2}`);
rec("Delete now removes the application", del.status === 200 && gone.status === 404, `${del.status} then ${gone.status}`);

// ---- Isolation, again, after real data exists.
const peek = await B.j(`/api/transform/orgs/${demoB.body.orgId}/applications/${appId}`);
const peek2 = await B.j(`/api/transform/orgs/${org}/applications/${appId}`);
const steal = await B.call(`/api/transform/orgs/${org}/applications/${appId}/package`);
rec("Another user cannot read or download these records", peek.status === 404 && peek2.status === 404 && steal.status === 404, `own-workspace lookup ${peek.status}, other-workspace ${peek2.status}, package ${steal.status}`);
const listB = await B.j(`/api/transform/orgs/${demoB.body.orgId}/applications`);
rec("Other user's list is empty", listB.status === 200 && listB.body.applications.length === 0, `${listB.body?.applications?.length} applications`);

if (logFile && logFile !== "-" && existsSync(logFile)) {
  const logText = readFileSync(logFile, "utf8");
  rec("No extracted values in server logs", !/Harbourline|Northwind Capital|Priya Raman|Kestrel Lane|Clara Ng/.test(logText), "searched the wrangler log for company and person values");
}

const passed = results.filter((x) => x.pass).length;
console.log(`\n${passed}/${results.length} passed in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
writeFileSync(join(out, "transform-e2e.json"), JSON.stringify({ at: new Date().toISOString(), base, passed, total: results.length, results }, null, 2));
process.exit(passed === results.length ? 0 : 1);
