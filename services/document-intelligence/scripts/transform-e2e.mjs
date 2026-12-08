// End-to-end test of Summaverick Transform against a running local site (pnpm dev:local).
//   node services/document-intelligence/scripts/transform-e2e.mjs http://localhost:8799 <wrangler.log> <pack-dir> <out-dir>
// Sources are fictional files written by this script plus DocBench fixtures (never 04_expected).
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { unzipSync, strFromU8 } from "fflate";

const [base, logFile, pack, out] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const results = [];
const t0 = Date.now();
const rec = (test, pass, detail) => {
  results.push({ test, pass, detail });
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
    return { status: r.status, body };
  };
  return { call, j };
}
const J = (o) => ({ headers: { "content-type": "application/json" }, body: JSON.stringify(o) });

async function signIn(c, email) {
  await c.call("/api/me");
  await c.call("/api/auth/magic", { method: "POST", ...J({ email, next: "/transform" }) });
  await new Promise((r) => setTimeout(r, 700));
  const link = [...readFileSync(logFile, "utf8").matchAll(/\[magic-link\] (\S+) -> (\S+)/g)].filter((m) => m[1] === email).pop()?.[2];
  const u = new URL(link);
  const r = await c.call(u.pathname + u.search);
  return r.headers.get("location");
}

const stamp = Date.now();
const A = client();
const loc = await signIn(A, `transform-${stamp}@example.test`);
rec("Sign-in returns to /transform", loc === "/transform", `redirect ${loc}`);
const org = (await A.j("/api/docint/orgs", { method: "POST", ...J({ name: "Harbourline Corporate Services (test)" }) })).body.org.id;
const D = `/api/docint/orgs/${org}`;
const T = `/api/transform/orgs/${org}`;

// ---- Templates (built once with the existing builder): blank resolution + transfer instruction.
async function buildTemplate(file, name) {
  let v = (await A.j(`${D}/drafts`, { method: "POST", ...J({ name }) })).body;
  const id = v.sessionId;
  await A.call(`${D}/drafts/${id}/documents`, { method: "POST", headers: { "x-file-name": file.split("/").pop() }, body: readFileSync(join(pack, file)) });
  const tA = Date.now();
  v = (await A.j(`${D}/drafts/${id}/analyse`, { method: "POST" })).body.view;
  const analyseMs = Date.now() - tA;
  // Reviewer: fixed reference dates stay fixed wording; everything else confirmed.
  const ops = v.fields.map((f) => ({ op: "update", fieldId: f.id, status: f.occurrences.some((o) => /01 January 2020/.test(o.text ?? "")) ? "fixed" : "confirmed" }));
  v = (await A.j(`${D}/drafts/${id}/mapping`, { method: "PATCH", ...J({ version: v.version, ops }) })).body;
  const ap = (await A.j(`${D}/drafts/${id}/approve-template`, { method: "POST" })).body;
  return { id: ap.templateId, version: ap.version, fields: v.fields.filter((f) => f.status === "confirmed").map((f) => f.key), analyseMs };
}
const tplRes = await buildTemplate("01_demo/01_resolution_blank.docx", "Directors' resolution — share transfer");
rec("Template from blank resolution", !!tplRes.id, `${tplRes.fields.length} fields (${tplRes.fields.join(", ")}) · builder analysis ${tplRes.analyseMs} ms`);

// ---- Application 1: structured + unfamiliar sources, conflict, review, mapping, generation.
const deal = { "company.name": "Amber & Finch Demo Pte. Ltd.", "company.registration": "DEMO-CO-319", "transfer.from": "Leah Example", "transfer.to": "Quartz Harbour Demo Ltd.", "transfer.quantity": "2500", "transfer.consideration": "6,250.00", "transfer.currency": "SGD", "resolution.date": "08 December 2026", "director.1": "Jon Example", "director.2": "Ada Example" };
const csv1 = `transfer.quantity,transfer.to\n2500,Quartz Harbour Demo Ltd.\n`;
const csv2 = `transfer.quantity,transfer.to\n2600,Quartz Harbour Demo Ltd.\n`;
let v = (await A.j(`${T}/applications`, { method: "POST", ...J({ title: "Share transfer — Leah Example to Quartz Harbour", useModel: true }) })).body;
const appId = v.application.id;
const P = `${T}/applications/${appId}`;
rec("Create application", v.application.state === "CREATED", `${appId} state ${v.application.state}`);

let r = await A.j(`${P}/process`, { method: "POST" });
rec("No retrieval before commit", r.body.ran === 0 && r.body.application.state === "CREATED", `ran ${r.body.ran}`);

const up = async (name, body) => A.j(`${P}/attachments`, { method: "POST", headers: { "x-file-name": name }, body });
await up("deal.json", JSON.stringify(deal));
await up("deal-shares.csv", csv1);
await up("deal-shares-amended.csv", csv2);
await up("01_resolution_example_A.docx", readFileSync(join(pack, "01_demo/01_resolution_example_A.docx")));
const bad = await up("12_invalid_file.docx", readFileSync(join(pack, "03_edge_cases/12_invalid_file.docx")));
rec("Malformed attachment rejected before storage", bad.status === 422, `${bad.status} ${bad.body?.error}: ${bad.body?.message}`);
const macro = await up("x.docm", readFileSync(join(pack, "01_demo/01_resolution_blank.docx")));
rec("Disguised extension rejected", macro.status >= 400, `${macro.status} ${macro.body?.message}`);

r = await A.j(`${P}/commit`, { method: "POST" });
const r2 = await A.j(`${P}/commit`, { method: "POST" });
const exes = r2.body.executions.filter((x) => x.kind === "retrieve");
rec("Commit queues exactly one retrieval (idempotent)", exes.length === 1 && r.body.application.state === "PROCESSING", `${exes.length} retrieval job(s), state ${r.body.application.state}`);

const tR = Date.now();
r = await A.j(`${P}/process`, { method: "POST" });
const retrieveMs = Date.now() - tR;
v = r.body;
const met = v.executions.find((x) => x.kind === "retrieve").metrics;
rec("Retrieval completes into REVIEW", v.application.state === "REVIEW", `${retrieveMs} ms wall · ${met.sources} sources · ${met.fields} values · model calls ${met.modelCalls} (${met.model ?? "none"})`);
const field = (key) => v.data.fields.find((f) => f.key === key);
const sourceAttr = v.data.fields.every((f) => f.observations.every((o) => v.attachments.some((a) => a.id === o.attachmentId)));
rec("Every value carries source attribution", sourceAttr && !!field("company_name"), `company_name ← ${field("company_name")?.observations.map((o) => `${o.fileName} ${o.location}`).join("; ")}`);
const q = field("transfer_quantity");
rec("Conflicting observations kept, not overwritten", q?.status === "conflict" && q.value === null, `${q?.observations.map((o) => `${o.text} (${o.fileName})`).join(" vs ")}`);
// The example document's names arrive as observations (they conflict with the deal's values).
const roleFields = v.data.fields.filter((f) => f.observations.some((o) => o.text === "Mira Example"));
rec("Same name in two roles stays two fields (unfamiliar Word source)", roleFields.length >= 2, roleFields.map((f) => f.label).join(", "));
r = await A.j(`${P}/confirm-data`, { method: "POST", ...J({ revision: v.application.dataRevision }) });
rec("Confirm blocked while a conflict is open", r.status === 422, r.body?.message?.slice(0, 120));

// Reviewer: choose the amended quantity; ignore the example document's values (it was evidence of the format only).
const exampleAtt = v.attachments.find((a) => a.file_name.startsWith("01_resolution")).id;
const ignore = v.data.fields.filter((f) => f.observations.every((o) => o.attachmentId === exampleAtt)).map((f) => ({ op: "ignore", fieldId: f.id }));
// Other conflicts come from the example document (a different transaction): keep this deal's own value.
const others = v.data.fields.filter((f) => f.status === "conflict" && f.id !== q.id).map((f) => ({ op: "choose", fieldId: f.id, observationIndex: f.observations.findIndex((o) => o.fileName === "deal.json") })).filter((o) => o.observationIndex >= 0);
rec("Unrelated example document raises conflicts instead of overwriting", others.length > 0, `${others.length} further conflict(s) resolved in favour of deal.json`);
r = await A.j(`${P}/data`, { method: "PATCH", ...J({ revision: v.application.dataRevision, ops: [{ op: "choose", fieldId: q.id, observationIndex: q.observations.findIndex((o) => o.text === "2600") }, ...others, ...ignore] }) });
v = r.body;
rec("Conflict resolved by a person (manual provenance)", field("transfer_quantity").value === "2600" && field("transfer_quantity").provenance === "resolved_conflict", `revision ${v.application.dataRevision}`);
r = await A.j(`${P}/data`, { method: "PATCH", ...J({ revision: 1, ops: [] }) });
rec("Stale revision refused", r.status === 409, `${r.status} ${r.body?.error}`);
r = await A.j(`${P}/confirm-data`, { method: "POST", ...J({ revision: v.application.dataRevision }) });
v = r.body;
rec("Information confirmed", v.application.state === "TEMPLATE_SELECTION", `confirmed revision ${v.application.confirmedRevision}`);

r = await A.j(`${P}/templates`, { method: "PUT", ...J({ templateIds: [tplRes.id] }) });
v = r.body;
const map = v.templates[0].map;
rec("Template selected; exact keys map automatically", map.fieldMaps.filter((m) => m.status === "approved").length >= 8, `${map.fieldMaps.filter((m) => m.status === "approved").length}/${map.fieldMaps.length} approved; readiness ${JSON.stringify(v.templates[0].readiness)}`);
// Approve every mapping and save the map for reuse.
r = await A.j(`${P}/mappings/${tplRes.id}`, { method: "PUT", ...J({ fieldMaps: map.fieldMaps.map((m) => (m.sources.length ? { ...m, status: "approved" } : m)), save: true }) });
v = r.body;
rec("Mapping approved and saved for reuse", v.templates[0].readiness?.ready === true, JSON.stringify(v.templates[0].readiness));
const bogus = await A.j(`${P}/mappings/${tplRes.id}`, { method: "PUT", ...J({ fieldMaps: [{ ...map.fieldMaps[0], operation: "eval", status: "approved" }] }) });
rec("Unknown transform operator refused", bogus.status === 422, `${bogus.status} ${bogus.body?.message}`);

const tG = Date.now();
r = await A.j(`${P}/generate`, { method: "POST" });
const dup = await A.j(`${P}/generate`, { method: "POST" });
v = (await A.j(`${P}/process`, { method: "POST" })).body;
const genMs = Date.now() - tG;
rec("Generate drafts", v.application.state === "GENERATED" && v.outputs.length === 1, `${genMs} ms · ${v.outputs.map((o) => o.name).join(", ")}`);
rec("Duplicate generate request makes no second artifact", dup.status === 409 && v.outputs.length === 1, `${dup.status} ${dup.body?.error}`);
const draft = v.outputs[0];
const draftBytes = new Uint8Array(await (await A.call(`${P}/artifacts/${draft.id}`)).arrayBuffer());
const draftXml = strFromU8(unzipSync(draftBytes)["word/document.xml"]);
rec("Draft holds the confirmed values and fixed wording", /Amber &amp; Finch Demo Pte\. Ltd\./.test(draftXml) && /2600/.test(draftXml) && /01 January 2020/.test(draftXml) && /DEMO \/ DRAFT/.test(draftXml), "company, chosen quantity, fixed clause, draft marker");

// Revision after generation: drafts invalidated; old approval cannot be used.
const revBefore = v.application.dataRevision;
r = await A.j(`${P}/data`, { method: "PATCH", ...J({ revision: revBefore, ops: [{ op: "set", fieldId: field("transfer_consideration").id, value: "6,500.00" }] }) });
v = r.body;
rec("Edit after generation invalidates drafts", v.application.state === "REVIEW" && v.outputs.length === 0, `state ${v.application.state}, outputs ${v.outputs.length}`);
r = await A.j(`${P}/approve`, { method: "POST", ...J({ dataRevision: revBefore, artifactIds: [draft.id] }) });
rec("Approval of a superseded draft refused", r.status === 409, `${r.status} ${r.body?.error}`);
await A.j(`${P}/confirm-data`, { method: "POST", ...J({ revision: v.application.dataRevision }) });
await A.j(`${P}/generate`, { method: "POST" });
v = (await A.j(`${P}/process`, { method: "POST" })).body;
r = await A.j(`${P}/approve`, { method: "POST", ...J({ dataRevision: v.application.dataRevision, artifactIds: v.outputs.map((o) => o.id) }) });
v = r.body;
const fin = v.outputs.find((o) => o.kind === "final");
rec("Approval binds revision, template version, map and hash", v.application.state === "APPROVED" && v.approval.dataRevision === v.application.dataRevision && v.approval.items[0].sha256 === fin.sha256 && !!v.approval.items[0].mapHash, `revision ${v.approval.dataRevision} · ${v.approval.items[0].templateId}@v${v.approval.items[0].version} · map ${v.approval.items[0].mapHash}`);
const zipRes = await A.call(`${P}/package`);
const zip = unzipSync(new Uint8Array(await zipRes.arrayBuffer()));
writeFileSync(join(out, `${appId}.zip`), Buffer.from(await (await A.call(`${P}/package`)).arrayBuffer()));
const finalXml = strFromU8(unzipSync(zip[Object.keys(zip).find((k) => k.endsWith(".docx"))])["word/document.xml"]);
rec("ZIP package with final document and manifest", Object.keys(zip).includes("manifest.json") && /6,500\.00|6500/.test(finalXml) && !/DEMO \/ DRAFT/.test(finalXml), Object.keys(zip).join(", "));
r = await A.j(`${P}/close`, { method: "POST", ...J({}) });
rec("Close refused without receipt acknowledgement", r.status === 422, r.body?.message);
r = await A.j(`${P}/close`, { method: "POST", ...J({ acknowledged: true }) });
rec("Close with acknowledgement", r.body.application.state === "CLOSED_COMPLETE", `retention until ${new Date(r.body.application.expiresAt).toISOString()}`);

// ---- Application 2: different data, saved map reused, model disabled end to end.
const deal2 = { ...deal, "company.name": "Kestrel Lane Demo Pte. Ltd.", "transfer.quantity": "1200", "transfer.consideration": "3,000.00", "director.1": "Mo Example", "director.2": "Ivy Example" };
v = (await A.j(`${T}/applications`, { method: "POST", ...J({ title: "Second transfer (model off)", useModel: false }) })).body;
const P2 = `${T}/applications/${v.application.id}`;
await A.j(`${P2}/attachments`, { method: "POST", headers: { "x-file-name": "deal2.json" }, body: JSON.stringify(deal2) });
await A.j(`${P2}/commit`, { method: "POST" });
v = (await A.j(`${P2}/process`, { method: "POST" })).body;
const m2 = v.executions[0].metrics;
await A.j(`${P2}/confirm-data`, { method: "POST", ...J({ revision: v.application.dataRevision }) });
v = (await A.j(`${P2}/templates`, { method: "PUT", ...J({ templateIds: [tplRes.id] }) })).body;
const reused = v.templates[0].map.fieldMaps.filter((m) => m.provenance === "saved_map" && m.status === "approved").length;
rec("Approved map reused on a second application", reused === v.templates[0].map.fieldMaps.length && v.templates[0].readiness.ready, `${reused}/${v.templates[0].map.fieldMaps.length} from the saved map; drift ${JSON.stringify(v.drift?.[tplRes.id] ?? [])}`);
await A.j(`${P2}/generate`, { method: "POST" });
const tG2 = Date.now();
v = (await A.j(`${P2}/process`, { method: "POST" })).body;
const g2 = v.executions.find((x) => x.kind === "generate").metrics;
rec("Model disabled: retrieval and generation without inference", m2.modelCalls === 0 && g2.modelCalls === 0 && v.application.state === "GENERATED", `retrieval ${m2.ms} ms, generation ${g2.ms} ms (${Date.now() - tG2} ms wall), model calls 0`);

// ---- Privacy: another firm cannot see or download.
const B = client();
await signIn(B, `other-${stamp}@example.test`);
const orgB = (await B.j("/api/docint/orgs", { method: "POST", ...J({ name: "Other Firm (test)" }) })).body.org.id;
const peek = await B.j(`/api/transform/orgs/${orgB}/applications/${appId}`);
const steal = await B.call(`/api/transform/orgs/${org}/applications/${appId}/package`);
rec("Another firm cannot read or download", peek.status === 404 && steal.status === 404, `own-org lookup ${peek.status}, other-org path ${steal.status}`);
const logText = readFileSync(logFile, "utf8");
rec("No extracted values in server logs", !/Amber & Finch|Leah Example|DEMO-CO-319|Kestrel Lane/.test(logText), "searched the wrangler log for company, person and registration values");

const passed = results.filter((x) => x.pass).length;
console.log(`\n${passed}/${results.length} passed in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
writeFileSync(join(out, "transform-e2e.json"), JSON.stringify({ at: new Date().toISOString(), base, results }, null, 2));
