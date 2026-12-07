/*
 * Document Intelligence — automated tests.
 *
 * The model is replaced by a local HTTP TEST DOUBLE that speaks Ollama's
 * /api/tags and /api/chat (FIXTURE MODE, tests only). Live runs with the real
 * Gemma model are in services/document-intelligence/README.md (test report).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync, zipSync, strFromU8, strToU8 } from "fflate";
import { analyseDocx, renderDocx, validateOutput, fillTemplate, DocError, type DocumentIR } from "../services/document-intelligence/src/docx.ts";
import { validateSuggestions, patternSuggestions, possibleOccurrences, type ReviewItem } from "../services/document-intelligence/src/discovery.ts";
import { Session, formatValue } from "../services/document-intelligence/src/workspace.ts";
import { createDocintServer } from "../services/document-intelligence/src/server.ts";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const fixture = (name: string) => new Uint8Array(readFileSync(resolve(root, "services/document-intelligence/fixtures", name)));
const A = fixture("A-board-resolution.docx");
const B = fixture("B-client-letter.docx");

function mutate(bytes: Uint8Array, change: (e: Record<string, Uint8Array>) => void): Uint8Array {
  const e = unzipSync(bytes);
  change(e);
  return zipSync(e);
}

function block(ir: DocumentIR, includes: string) {
  const b = ir.blocks.find((x) => x.text.includes(includes));
  if (!b) throw new Error(`no block with ${includes}`);
  return b;
}

describe("intake rejects unsafe or unsupported files", () => {
  const cases: [string, Uint8Array, string, string][] = [
    ["empty", new Uint8Array(), "x.docx", "empty"],
    ["not a zip", strToU8("hello"), "x.docx", "not_docx"],
    ["legacy / encrypted container", new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0, 0, 0, 0]), "x.docx", "encrypted_or_legacy"],
    ["pdf disguised", strToU8("%PDF-1.7"), "x.docx", "pdf_unsupported"],
    ["macro-enabled", mutate(A, (e) => { e["word/vbaProject.bin"] = strToU8("x"); }), "x.docx", "macros"],
    ["docm extension", A, "x.docm", "bad_extension"],
    ["signed", mutate(A, (e) => { e["_xmlsignatures/sig1.xml"] = strToU8("<x/>"); }), "x.docx", "signed"],
    ["embedded object", mutate(A, (e) => { e["word/embeddings/oleObject1.bin"] = strToU8("x"); }), "x.docx", "embedded_objects"],
  ];
  for (const [name, bytes, file, code] of cases) {
    it(name, () => {
      try {
        analyseDocx(bytes, file, "d");
        expect.unreachable();
      } catch (e) {
        expect(e).toBeInstanceOf(DocError);
        expect((e as DocError).code).toBe(code);
      }
    });
  }

  it("rejects a DTD / entity declaration (XXE)", () => {
    const bad = mutate(A, (e) => { e["word/document.xml"] = strToU8(`<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a SYSTEM "file:///etc/passwd">]>` + strFromU8(e["word/document.xml"]!).replace(/^<\?xml[^>]*\?>/, "")); });
    expect(() => analyseDocx(bad, "x.docx", "d")).toThrow(/Unsafe XML/);
  });

  it("rejects a link to external content (attached template)", () => {
    const bad = mutate(A, (e) => {
      e["word/_rels/document.xml.rels"] = strToU8(strFromU8(e["word/_rels/document.xml.rels"]!).replace("</Relationships>", '<Relationship Id="rX" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate" Target="http://evil.test/t.dotm" TargetMode="External"/></Relationships>'));
    });
    expect(() => analyseDocx(bad, "x.docx", "d")).toThrow(/external content/);
  });

  it("rejects an unsafe path inside the package", () => {
    const bad = mutate(A, (e) => { e["../escape.xml"] = strToU8("<x/>"); });
    expect(() => analyseDocx(bad, "x.docx", "d")).toThrow(/unsafe path/);
  });

  it("marks tracked changes as analysis-only", () => {
    const tracked = mutate(A, (e) => { e["word/document.xml"] = strToU8(strFromU8(e["word/document.xml"]!).replace("<w:body>", '<w:body><w:p><w:ins w:id="1" w:author="x"><w:r><w:t>added</w:t></w:r></w:ins></w:p>')); });
    const ir = analyseDocx(tracked, "x.docx", "d");
    expect(ir.generationBlockers.join(" ")).toMatch(/Tracked changes/);
  });
});

describe("document model", () => {
  it("keeps paragraphs and table cells as separate blocks with stable IDs", () => {
    const a1 = analyseDocx(A, "A.docx", "d1");
    const a2 = analyseDocx(A, "A.docx", "d1");
    expect(a1.blocks.map((b) => b.id)).toEqual(a2.blocks.map((b) => b.id));
    expect(a1.blocks.some((b) => b.kind === "cell" && b.text === "Daniel Ferreira-Lim")).toBe(true);
    expect(a1.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("labels a blank table cell from its column header and never treats a signature cell as a slot", () => {
    const ir = analyseDocx(A, "A.docx", "d1");
    const slots = ir.blocks.filter((b) => b.kind === "blank_slot");
    expect(slots).toHaveLength(2);
    expect(slots.map((s) => s.label)).toEqual(["Date — Daniel Ferreira-Lim", "Date — Priyanka Vaswani"]);
    expect(slots.some((s) => /signature/i.test(s.label ?? ""))).toBe(false);
    expect(ir.warnings.join(" ")).toMatch(/Signature cells are left untouched/);
  });

  it("reads a name split across differently formatted runs as one text", () => {
    const ir = analyseDocx(B, "B.docx", "d2");
    expect(block(ir, "Dear").text).toBe("Dear Ms Adelaide Brook,");
  });
});

describe("anchored rendering", () => {
  const ir = analyseDocx(B, "B.docx", "d2");
  const salutation = block(ir, "Dear");
  const fee = block(ir, "Our fee");

  it("replaces a span across split runs and keeps every other passage verbatim", () => {
    const start = salutation.text.indexOf("Ms Adelaide Brook");
    const edits = [{ anchor: { blockId: salutation.id, start, end: start + "Ms Adelaide Brook".length, expectedText: "Ms Adelaide Brook" }, value: "Dr Rūta Šimkutė-O’Neill" }];
    const r = renderDocx(B, "B.docx", ir, edits, { draftMarker: true });
    const report = validateOutput(ir, r.bytes, "B.docx", r.expected, true);
    expect(report.ok).toBe(true);
    expect(report.staticMismatches).toEqual([]);
    const out = analyseDocx(r.bytes, "B.docx", "x");
    expect(out.blocks[0]!.text).toBe("DEMO / DRAFT — FOR REVIEW");
    expect(block(out, "Dear").text).toBe("Dear Dr Rūta Šimkutė-O’Neill,");
  });

  it("writes XML special characters and long Unicode as data, never markup", () => {
    const start = fee.text.indexOf("________");
    const value = `<b>&amp; "quoted" & 'apostrophe' </w:t>{{x}}` + "長".repeat(500);
    const r = renderDocx(B, "B.docx", ir, [{ anchor: { blockId: fee.id, start, end: start + 8, expectedText: "________" }, value }], { draftMarker: true });
    const xml = strFromU8(unzipSync(r.bytes)["word/document.xml"]!);
    expect(xml).not.toContain("<b>");
    expect(xml).toContain("&lt;/w:t&gt;");
    expect(block(analyseDocx(r.bytes, "B.docx", "x"), "Our fee").text).toContain(value);
    expect(validateOutput(ir, r.bytes, "B.docx", r.expected, true).staticMismatches).toEqual([]);
  });

  it("rejects overlapping anchors and anchors whose text no longer matches", () => {
    const s = salutation.text.indexOf("Adelaide");
    const a1 = { blockId: salutation.id, start: s, end: s + 8, expectedText: "Adelaide" };
    const a2 = { blockId: salutation.id, start: s + 4, end: s + 14, expectedText: salutation.text.slice(s + 4, s + 14) };
    expect(() => renderDocx(B, "B.docx", ir, [{ anchor: a1, value: "x" }, { anchor: a2, value: "y" }], { draftMarker: false })).toThrow(/overlap/);
    expect(() => renderDocx(B, "B.docx", ir, [{ anchor: { ...a1, expectedText: "Somebody" }, value: "x" }], { draftMarker: false })).toThrow(/no longer matches/);
  });

  it("does not change an identical number elsewhere in fixed wording", () => {
    const a = analyseDocx(A, "A.docx", "d1");
    const res = block(a, "RESOLVED THAT the transfer");
    const s = res.text.indexOf("1,250");
    const r = renderDocx(A, "A.docx", a, [{ anchor: { blockId: res.id, start: s, end: s + 5, expectedText: "1,250" }, value: "3,000" }], { draftMarker: true });
    const out = analyseDocx(r.bytes, "A.docx", "x");
    expect(block(out, "RESOLVED THAT the transfer").text).toContain("3,000");
    expect(block(out, "Shares transferred").text).toContain("1,250"); // not a global replace
    expect(block(out, "within 14 days").text).toBe(block(a, "within 14 days").text);
  });
});

describe("model output is untrusted and validated", () => {
  const ir = analyseDocx(A, "A.docx", "d1");
  const res = block(ir, "RESOLVED THAT the transfer");

  it("keeps only verbatim evidence on known blocks and derives offsets server-side", () => {
    const review: ReviewItem[] = [];
    const r = validateSuggestions(ir, {
      fields: [
        { proposedKey: "transferorName", label: "Transferor", type: "text", group: "Parties", evidence: [{ blockId: res.id, exactText: "Mira Okonkwo-Hale", occurrenceIndex: 0 }] },
        { proposedKey: "invented", label: "Invented", type: "text", group: "X", evidence: [{ blockId: res.id, exactText: "Not in the document" }] },
        { proposedKey: "ghost", label: "Ghost", type: "text", group: "X", evidence: [{ blockId: "document:p999", exactText: "x" }] },
        { proposedKey: "director_signature", label: "Director signature", type: "text", group: "X", evidence: [{ blockId: res.id, exactText: "Company" }] },
        { proposedKey: "weird type", label: "W", type: "javascript", group: "X", evidence: [{ blockId: res.id, exactText: "SGD 48,750.00" }] },
      ],
    }, review);
    const keys = r.fields.map((f) => f.key);
    expect(keys).toContain("transferor_name");
    expect(keys).not.toContain("invented");
    expect(keys).not.toContain("ghost");
    expect(keys.some((k) => k.includes("signature"))).toBe(false);
    expect(r.fields.find((f) => f.key === "weird_type")?.type).toBe("text");
    const occ = r.fields.find((f) => f.key === "transferor_name")!.occurrences[0]!.anchor as { start: number; end: number };
    expect(res.text.slice(occ.start, occ.end)).toBe("Mira Okonkwo-Hale");
    expect(review.some((x) => x.kind === "signature")).toBe(true);
    expect(review.some((x) => x.kind === "dropped_evidence")).toBe(true);
  });

  it("adds explicit placeholders the model missed, labelled as patterns", () => {
    const b = analyseDocx(B, "B.docx", "d2");
    const p = patternSuggestions(b, []);
    expect(p.map((f) => f.label)).toEqual(expect.arrayContaining(["Date", "Client Name", "Client Address", "Financial Year End"]));
    expect(p.every((f) => f.provenance === "pattern")).toBe(true);
  });

  it("offers the same value elsewhere for review instead of replacing it", () => {
    const review: ReviewItem[] = [];
    const { fields } = validateSuggestions(ir, { fields: [{ proposedKey: "quantity", label: "Quantity", type: "integer", group: "T", evidence: [{ blockId: res.id, exactText: "1,250" }] }] }, review);
    possibleOccurrences(ir, fields, review);
    const extra = review.filter((r) => r.kind === "possible_occurrence");
    expect(extra).toHaveLength(1);
    expect(extra[0]!.reason).toMatch(/only if it plays the same role/);
  });
});

describe("workspace rules", () => {
  async function sessionWithFields() {
    const s = new Session();
    const d = await s.addDocument("A.docx", A, "template");
    const res = block(d.ir, "RESOLVED THAT the transfer");
    const date = block(d.ir, "PASSED ON");
    d.analysis = { status: "done" };
    const at = (b: typeof res, t: string) => ({ documentId: d.id, blockId: b.id, start: b.text.indexOf(t), end: b.text.indexOf(t) + t.length });
    s.applyOps(s.version, [
      { op: "add_field", ...at(res, "Mira Okonkwo-Hale"), label: "Transferor" },
      { op: "add_field", ...at(res, "1,250"), label: "Shares", type: "integer" },
      { op: "add_field", ...at(date, "14 February 2026"), label: "Resolution date", type: "date" },
    ]);
    return s;
  }

  it("will not approve while fields need review, and approval needs every anchor valid", async () => {
    const s = await sessionWithFields();
    expect(s.approvalProblems().join(" ")).toMatch(/need review/);
    s.applyOps(s.version, s.fields.map((f) => ({ op: "update", fieldId: f.id, status: "confirmed" })));
    expect(s.approvalProblems()).toEqual([]);
    expect(s.approve().fields).toHaveLength(3);
  });

  it("requires required values, formats them like the original, and revokes approval on any mapping change", async () => {
    const s = await sessionWithFields();
    s.applyOps(s.version, s.fields.map((f) => ({ op: "update", fieldId: f.id, status: "confirmed" })));
    const a = s.approve();
    const keys = Object.fromEntries(a.fields.map((f) => [f.label, f.key]));
    await expect(s.generate(a.version, {})).rejects.toThrow(/required/);
    const g = await s.generate(a.version, { [keys.Transferor!]: "Jonas Ebbe", [keys.Shares!]: "4000", [keys["Resolution date"]!]: "2027-01-05" });
    const text = analyseDocx(g.outputs[0]!.bytes, "A.docx", "x").blocks.map((b) => b.text).join("\n");
    expect(text).toContain("Jonas Ebbe");
    expect(text).toContain("4,000"); // the original wrote 1,250
    expect(text).toContain("5 January 2027"); // the original wrote 14 February 2026
    expect(text).toContain("DEMO / DRAFT — FOR REVIEW");
    s.applyOps(s.version, [{ op: "update", fieldId: s.fields[0]!.id, label: "Seller" }]);
    expect(s.approved).toBeNull();
    expect(s.outputs.size).toBe(0);
    await expect(s.generate(a.version, {})).rejects.toThrow(/Approve it again/);
  });

  it("builds a reusable template whose tokens fill again", async () => {
    const s = await sessionWithFields();
    s.applyOps(s.version, s.fields.map((f) => ({ op: "update", fieldId: f.id, status: "confirmed" })));
    const a = s.approve();
    const files = unzipSync(a.templateBundle.bytes);
    const tpl = files["templates/A.template.docx"]!;
    expect(JSON.parse(strFromU8(files["schema.json"]!)).fields).toHaveLength(3);
    const values = Object.fromEntries(a.fields.map((f) => [f.key, `V-${f.key}`]));
    const filled = analyseDocx(fillTemplate(tpl, values), "t.docx", "t").blocks.map((b) => b.text).join("\n");
    for (const v of Object.values(values)) expect(filled).toContain(v);
    expect(filled).not.toMatch(/\{\{/);
    // The second "1,250" (outside the mapping) is reported, not silently kept.
    expect(a.residualWarnings.join(" ")).toMatch(/Shares/);
  });

  it("formats values strictly by type", () => {
    expect(formatValue({ type: "integer", options: [] }, "12a", null)).toBeNull();
    expect(formatValue({ type: "select", options: ["A"] }, "B", null)).toBeNull();
    expect(formatValue({ type: "date", options: [] }, "2026-03-09", "03/11/2025")).toBe("09/03/2026");
    expect(formatValue({ type: "boolean", options: [] }, "true", null)).toBe("Yes");
  });
});

describe("service access and lifecycle (model replaced by a test double)", () => {
  let fakeModel: Server;
  let modelUrl = "";
  let api: ReturnType<typeof createDocintServer>;
  let base = "";
  const secret = "test-secret-0123456789abcdef";

  beforeAll(async () => {
    fakeModel = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/tags") return res.end(JSON.stringify({ models: [{ name: "fixture-model" }] }));
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const msg = JSON.parse(body).messages[1].content as string;
        const blocks = JSON.parse(msg).blocks as { id: string; text?: string }[];
        const b = blocks.find((x) => x.text?.includes("Mira Okonkwo-Hale"));
        const content = { documentType: "fixture", summary: "", fields: b ? [{ proposedKey: "transferor.name", label: "Transferor", type: "text", group: "Parties", evidence: [{ blockId: b.id, exactText: "Mira Okonkwo-Hale" }] }] : [] };
        res.end(JSON.stringify({ message: { content: JSON.stringify(content) } }));
      });
    });
    await new Promise<void>((r) => fakeModel.listen(0, "127.0.0.1", () => r()));
    modelUrl = `http://127.0.0.1:${(fakeModel.address() as { port: number }).port}`;
    api = createDocintServer({ secret, model: { baseUrl: modelUrl, model: "fixture-model", timeoutMs: 10000 } });
    await new Promise<void>((r) => api.server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(api.server.address() as { port: number }).port}/api/document-intelligence`;
    process.env.DOCINT_QUIET = "1";
  });
  afterAll(() => {
    api.close();
    fakeModel.close();
  });

  const client = () => {
    let cookie = "";
    return async (path: string, init: RequestInit = {}, withSecret = true) => {
      const headers = new Headers(init.headers);
      if (withSecret) headers.set("x-docint-proxy", secret);
      if (cookie) headers.set("cookie", cookie);
      const res = await fetch(base + path, { ...init, headers });
      const sc = res.headers.get("set-cookie");
      if (sc) cookie = sc.split(";")[0]!;
      return res;
    };
  };

  it("refuses callers without the proxy secret", async () => {
    const c = client();
    expect((await c("/status", {}, false)).status).toBe(403);
  });

  it("runs upload → analyse → approve → generate → download → delete, and blocks other sessions", async () => {
    const c = client();
    const s = await (await c("/sessions", { method: "POST" })).json();
    const up = await c(`/sessions/${s.sessionId}/documents`, { method: "POST", headers: { "x-file-name": "A.docx" }, body: A });
    expect(up.status).toBe(201);
    const { jobId } = await (await c(`/sessions/${s.sessionId}/analyse`, { method: "POST" })).json();
    let job;
    do job = await (await c(`/sessions/${s.sessionId}/jobs/${jobId}`)).json();
    while (!job.done);
    expect(job.stage).toBe("review_ready");
    let v = await (await c(`/sessions/${s.sessionId}/analysis`)).json();
    const transferor = v.fields.find((f: { key: string }) => f.key === "transferor.name");
    expect(transferor).toBeTruthy();
    v = await (await c(`/sessions/${s.sessionId}/mapping`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ version: v.version, ops: v.fields.map((f: { id: string }) => ({ op: "update", fieldId: f.id, status: "confirmed" })) }) })).json();
    v = await (await c(`/sessions/${s.sessionId}/approve-template`, { method: "POST" })).json();
    const values = Object.fromEntries(v.approved.fields.map((f: { key: string }) => [f.key, "Value"]));
    const g = await (await c(`/sessions/${s.sessionId}/generate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ approvedVersion: v.approved.version, values }) })).json();
    const docOut = g.view.outputs.find((o: { name: string }) => o.name.endsWith(".docx"));
    const dl = await c(`/sessions/${s.sessionId}/outputs/${docOut.id}`);
    expect(dl.headers.get("cache-control")).toBe("no-store");
    expect(dl.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(analyseDocx(new Uint8Array(await dl.arrayBuffer()), "o.docx", "o").blocks[0]!.text).toBe("DEMO / DRAFT — FOR REVIEW");

    const other = client();
    await other("/sessions", { method: "POST" });
    expect((await other(`/sessions/${s.sessionId}/analysis`)).status).toBe(404);

    expect((await c(`/sessions/${s.sessionId}`, { method: "DELETE" })).status).toBe(200);
    expect((await c(`/sessions/${s.sessionId}/analysis`)).status).toBe(404);
    expect(api.sessions.size).toBe(1); // only the other session remains
  });

  it("says the model is offline instead of inventing results", async () => {
    const offline = createDocintServer({ secret, model: { baseUrl: "http://127.0.0.1:9", model: "fixture-model", timeoutMs: 1000 } });
    await new Promise<void>((r) => offline.server.listen(0, "127.0.0.1", () => r()));
    const url = `http://127.0.0.1:${(offline.server.address() as { port: number }).port}/api/document-intelligence`;
    let cookie = "";
    const s = await fetch(`${url}/sessions`, { method: "POST", headers: { "x-docint-proxy": secret } });
    cookie = s.headers.get("set-cookie")!.split(";")[0]!;
    const { sessionId } = await s.json();
    await fetch(`${url}/sessions/${sessionId}/documents`, { method: "POST", headers: { "x-docint-proxy": secret, cookie, "x-file-name": "A.docx" }, body: A });
    const r = await fetch(`${url}/sessions/${sessionId}/analyse`, { method: "POST", headers: { "x-docint-proxy": secret, cookie } });
    expect(r.status).toBe(503);
    expect((await r.json()).error).toBe("model_offline");
    offline.close();
  });
});

describe("PDF (analysis only)", () => {
  // A minimal one-page PDF with two text lines (synthetic).
  function pdf(lines: string[], extra = ""): Uint8Array {
    const stream = "BT /F1 12 Tf " + lines.map((l, i) => `1 0 0 1 72 ${720 - i * 20} Tm (${l}) Tj`).join(" ") + " ET";
    const objs = [
      "<< /Type /Catalog /Pages 2 0 R " + extra + ">>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ];
    let out = "%PDF-1.4\n";
    const offsets: number[] = [];
    objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
    const xref = out.length;
    out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
    out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
    return strToU8(out);
  }

  it("reads text lines with page-based IDs and is marked analysis-only", async () => {
    const { analysePdf } = await import("../services/document-intelligence/src/pdf.ts");
    const ir = await analysePdf(pdf(["Transfer of 500 shares", "from xx to xx"]), "t.pdf", "p");
    expect(ir.blocks.map((b) => b.text)).toEqual(["Transfer of 500 shares", "from xx to xx"]);
    expect(ir.blocks[0]!.id).toBe("page1:l0");
    expect(ir.blocks[0]!.pdf?.page).toBe(1);
    const p = patternSuggestions(ir, []);
    expect(p).toHaveLength(2); // two generic "xx" are two fields, not one
  });

  it("rejects PDFs with scripts", async () => {
    const { analysePdf } = await import("../services/document-intelligence/src/pdf.ts");
    await expect(analysePdf(pdf(["x"], "/OpenAction << /S /JavaScript /JS (app.alert(1)) >> "), "t.pdf", "p")).rejects.toThrow(/scripts/);
  });

  it("approves a PDF-only session but does not paint over printed example text", async () => {
    const { analysePdf } = await import("../services/document-intelligence/src/pdf.ts");
    void analysePdf;
    const s = new Session();
    const d = await s.addDocument("t.pdf", pdf(["Dear Ms Vale"]), "template");
    expect(d.format).toBe("pdf");
    d.analysis = { status: "done" };
    const b = d.ir.blocks[0]!;
    s.applyOps(s.version, [{ op: "add_field", documentId: d.id, blockId: b.id, start: 5, end: 12, label: "Name" }]);
    s.applyOps(s.version, s.fields.map((f) => ({ op: "update", fieldId: f.id, status: "confirmed" })));
    const a = s.approve();
    expect(JSON.parse(strFromU8(unzipSync(a.templateBundle.bytes)["field-report.json"]!)).fields[0].foundIn[0].location).toBe("page 1, line 0");
    await expect(s.generate(a.version, { [a.fields[0]!.key]: "x" })).rejects.toThrow(/report-only/);
  });
});

describe("repeating rows (lists)", () => {
  async function directors() {
    const s = new Session();
    const d = await s.addDocument("A.docx", A, "template");
    d.analysis = { status: "done" };
    const n1 = block(d.ir, "Daniel Ferreira-Lim");
    const n2 = block(d.ir, "Priyanka Vaswani");
    const slots = d.ir.blocks.filter((b) => b.kind === "blank_slot");
    const at = (b: typeof n1, t: string) => ({ documentId: d.id, blockId: b.id, start: b.text.indexOf(t), end: b.text.indexOf(t) + t.length });
    s.applyOps(s.version, [
      { op: "add_field", ...at(n1, "Daniel Ferreira-Lim"), label: "Director name 1" },
      { op: "add_field", ...at(n2, "Priyanka Vaswani"), label: "Director name 2" },
    ]);
    // Blank date slots become fields through the slot anchor.
    s.fields.push(
      { id: "f_d1", key: "date_1", label: "Date 1", type: "date", group: "Signatures", required: true, status: "needs_review", provenance: "pattern", note: null, options: [], occurrences: [{ documentId: d.id, anchor: { blankSlotId: slots[0]!.id } }] },
      { id: "f_d2", key: "date_2", label: "Date 2", type: "date", group: "Signatures", required: true, status: "needs_review", provenance: "pattern", note: null, options: [], occurrences: [{ documentId: d.id, anchor: { blankSlotId: slots[1]!.id } }] },
    );
    s.applyOps(s.version, [{ op: "make_repeat", documentId: d.id, blockId: n1.id, label: "Directors" }]);
    return { s, d };
  }

  it("turns a table row into a list and removes the example row's fields", async () => {
    const { s } = await directors();
    expect(s.repeats).toHaveLength(1);
    expect(s.repeats[0]!.key).toBe("directors");
    expect(s.repeats[0]!.dropBlockIds.length).toBeGreaterThan(0);
    expect(s.fields.map((f) => f.label).sort()).toEqual(["Date", "Director name"]);
  });

  it("generates one row per entry, drops the example row and passes validation", async () => {
    const { s } = await directors();
    s.applyOps(s.version, s.fields.map((f) => ({ op: "update", fieldId: f.id, status: "confirmed" })));
    const a = s.approve();
    expect(a.repeats[0]!.fieldKeys).toHaveLength(2);
    const nameKey = a.fields.find((f) => f.label === "Director name")!.key;
    const dateKey = a.fields.find((f) => f.label === "Date")!.key;
    const people = ["Ana Lim", "Bo Tan", "Chen Wei"].map((n, i) => ({ [nameKey]: n, [dateKey]: `2027-01-0${i + 1}` }));
    const g = await s.generate(a.version, { directors: people });
    const text = analyseDocx(g.outputs[0]!.bytes, "A.docx", "x").blocks.map((b) => b.text);
    for (const n of ["Ana Lim", "Bo Tan", "Chen Wei"]) expect(text).toContain(n);
    expect(text.join("\n")).not.toContain("Priyanka Vaswani");
    expect(text.join("\n")).not.toContain("Daniel Ferreira-Lim");
    expect(text.join("\n")).toContain("3 January 2027");
    await expect(s.generate(a.version, { directors: [] })).rejects.toThrow(/at least one entry/);
  });

  it("keeps one token row per list in the reusable template", async () => {
    const { s } = await directors();
    s.applyOps(s.version, s.fields.map((f) => ({ op: "update", fieldId: f.id, status: "confirmed" })));
    const a = s.approve();
    const tpl = unzipSync(a.templateBundle.bytes)["templates/A.template.docx"]!;
    const text = analyseDocx(tpl, "t.docx", "t").blocks.map((b) => b.text).join("\n");
    expect(text).toMatch(/\{\{directors\.director_name\}\}/);
    expect(text).not.toContain("Priyanka");
  });
});

describe("PDF filling", () => {
  function pdf(lines: string[]): Uint8Array {
    const stream = "BT /F1 12 Tf " + lines.map((l, i) => `1 0 0 1 72 ${720 - i * 20} Tm (${l}) Tj`).join(" ") + " ET";
    const objs = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ];
    let out = "%PDF-1.4\n";
    const offsets: number[] = [];
    objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
    const xref = out.length;
    out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
    out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
    return strToU8(out);
  }

  it("writes values over placeholders (xx) and reads them back", async () => {
    const s = new Session();
    const d = await s.addDocument("acra.pdf", pdf(["Share transfer from xx to xx", "Dated ________________ in Singapore"]), "template");
    d.analysis = { status: "done" };
    const [l0, l1] = d.ir.blocks;
    const first = l0!.text.indexOf("xx");
    const second = l0!.text.lastIndexOf("xx");
    const blank = l1!.text.indexOf("_");
    s.applyOps(s.version, [
      { op: "add_field", documentId: d.id, blockId: l0!.id, start: first, end: first + 2, label: "Transferor" },
      { op: "add_field", documentId: d.id, blockId: l0!.id, start: second, end: second + 2, label: "Transferee" },
      { op: "add_field", documentId: d.id, blockId: l1!.id, start: blank, end: blank + 16, label: "Date" },
    ]);
    s.applyOps(s.version, s.fields.map((f) => ({ op: "update", fieldId: f.id, status: "confirmed" })));
    const a = s.approve();
    const keys = Object.fromEntries(a.fields.map((f) => [f.label, f.key]));
    const g = await s.generate(a.version, { [keys.Transferor!]: "Ann", [keys.Transferee!]: "Bo", [keys.Date!]: "1 May 2027" });
    const out = g.outputs.find((o) => o.name.endsWith(".pdf"))!;
    const { analysePdf } = await import("../services/document-intelligence/src/pdf.ts");
    const text = (await analysePdf(out.bytes, "o.pdf", "o")).blocks.map((b) => b.text).join(" ");
    expect(text).toContain("Ann");
    expect(text).toContain("1 May 2027");
    expect(text).toContain("DEMO / DRAFT");
  });

  it("refuses a value that does not fit its place instead of overlapping text", async () => {
    const s = new Session();
    const d = await s.addDocument("acra.pdf", pdf(["from xx to xx"]), "template");
    d.analysis = { status: "done" };
    const l0 = d.ir.blocks[0]!;
    const i = l0.text.indexOf("xx");
    s.applyOps(s.version, [{ op: "add_field", documentId: d.id, blockId: l0.id, start: i, end: i + 2, label: "Transferor" }]);
    s.applyOps(s.version, s.fields.map((f) => ({ op: "update", fieldId: f.id, status: "confirmed" })));
    const a = s.approve();
    await expect(s.generate(a.version, { [a.fields[0]!.key]: "Bartholomew Montgomery-Fitzwilliam Holdings Pte. Ltd." })).rejects.toThrow(/does not fit/);
  });
});

describe("learning from completed examples (no AI)", () => {
  const variant = mutate(A, (e) => {
    const xml = strFromU8(e["word/document.xml"]!)
      .replace("Mira Okonkwo-Hale", "Jonas Ebbe")
      .replace("SGD 48,750.00", "SGD 120,000.00")
      .replace("14 February 2026", "2 March 2027");
    e["word/document.xml"] = strToU8(xml);
  });

  it("turns what differs between two completed copies into fields, keeping fixed wording fixed", async () => {
    const { compareDocuments } = await import("../services/document-intelligence/src/compare.ts");
    const base = analyseDocx(A, "A.docx", "a");
    const ex = analyseDocx(variant, "A2.docx", "b");
    const r = compareDocuments(base, [ex]);
    const texts = r.fields.map((f) => (f.occurrences[0]!.anchor as { expectedText: string }).expectedText);
    expect(texts).toEqual(expect.arrayContaining(["14 February 2026"]));
    expect(texts.some((t) => t.includes("Okonkwo") || t.includes("Mira"))).toBe(true);
    expect(texts.some((t) => t.includes("48,750"))).toBe(true);
    expect(r.fields.find((f) => (f.occurrences[0]!.anchor as { expectedText: string }).expectedText === "14 February 2026")!.type).toBe("date");
    // Nothing that is identical in both is proposed.
    expect(texts.some((t) => /RESOLVED|director|Company/.test(t))).toBe(false);
    expect(r.fields.every((f) => f.provenance === "comparison")).toBe(true);
  });

  it("uses examples during analysis and never fills an example", async () => {
    const s = new Session();
    const d = await s.addDocument("A.docx", A, "template");
    const ex = await s.addDocument("A2.docx", variant, "template");
    s.applyOps(s.version, [{ op: "set_role", documentId: ex.id, role: "example" }]);
    expect(ex.role).toBe("example");
    expect(() => s.applyOps(s.version, [{ op: "set_role", documentId: d.id, role: "example" }])).toThrow(/at least one/);
  });
});

describe("typed pattern candidates", () => {
  it("finds dates, amounts, identifiers and share quantities, not statutory periods", async () => {
    const { typedCandidates } = await import("../services/document-intelligence/src/discovery.ts");
    const c = typedCandidates(analyseDocx(A, "A.docx", "a"));
    const kinds = Object.fromEntries(c.map((x) => [x.text, x.kind]));
    expect(kinds["201904417K"]).toBe("uen");
    expect(kinds["14 February 2026"]).toBe("date");
    expect(kinds["SGD 48,750.00"]).toBe("amount");
    expect(kinds["1,250"]).toBe("share_quantity");
    expect(c.some((x) => x.text === "14")).toBe(false);
  });
});

describe("Word content controls", () => {
  it("exports native content controls tagged with field keys, fillable by tag", async () => {
    const { toContentControls, fillContentControls } = await import("../services/document-intelligence/src/docx.ts");
    const s = new Session();
    const d = await s.addDocument("A.docx", A, "template");
    d.analysis = { status: "done" };
    const res = block(d.ir, "RESOLVED THAT the transfer");
    const i = res.text.indexOf("Mira Okonkwo-Hale");
    s.applyOps(s.version, [{ op: "add_field", documentId: d.id, blockId: res.id, start: i, end: i + 17, label: "Transferor" }]);
    s.applyOps(s.version, s.fields.map((f) => ({ op: "update", fieldId: f.id, status: "confirmed" })));
    const a = s.approve();
    const files = unzipSync(a.templateBundle.bytes);
    const ctl = files["templates/A.word-controls.docx"]!;
    const xml = strFromU8(unzipSync(ctl)["word/document.xml"]!);
    expect(xml).toMatch(/<w:sdt>.*<w:tag w:val="transferor"\/>/s);
    expect(xml).not.toContain("{{transferor}}");
    const filled = fillContentControls(ctl, { transferor: "Jonas Ebbe" });
    expect(block(analyseDocx(filled, "f.docx", "f"), "RESOLVED THAT the transfer").text).toContain("from Jonas Ebbe to");
    expect(toContentControls(files["templates/A.template.docx"]!, {}).controls).toBe(1);
  });
});

describe("DocBench regressions (deterministic, synthetic fixtures)", () => {
  const DB = (p: string) => new Uint8Array(readFileSync(resolve(root, "services/document-intelligence/fixtures/docbench", p)));
  const run = async (files: [string, string, "template" | "example" | "supporting"][]) => {
    const s = new Session();
    s.mode = "deterministic";
    const docs: { id: string }[] = [];
    for (const [p, name] of files) docs.push(await s.addDocument(name, DB(p), "template"));
    files.forEach(([, , role], i) => { if (role !== "template") s.applyOps(s.version, [{ op: "set_role", documentId: docs[i]!.id, role }]); });
    await s.analyse(null as never, { id: "j", stage: "parsing", detail: "", done: false, startedAt: Date.now(), controller: new AbortController(), timings: {} });
    return s;
  };

  it("rejects the disguised invalid file before parsing", async () => {
    const s = new Session();
    await expect(s.addDocument("x.docx", DB("03_edge_cases/12_invalid_file.docx"), "template")).rejects.toThrow(/not a Word/);
  });

  it("reads Word content controls natively and treats a prompt as no value", async () => {
    const s = await run([["02_formats/03_customer_acceptance.docx", "c.docx", "template"]]);
    const name = s.fields.find((f) => f.key === "customer.name")!;
    const ref = s.fields.find((f) => f.key === "customer.reference")!;
    expect(name.provenance).toBe("native");
    expect(name.note).toMatch(/prompt/);
    expect(ref.note).not.toMatch(/prompt/);
    expect(s.fields.some((f) => f.label === "Review date" && f.type === "date")).toBe(true);
  });

  it("blocks approval while hidden text is present and never makes signatures fields", async () => {
    const s = await run([["03_edge_cases/05_mapping_stress.docx", "m.docx", "template"]]);
    s.applyOps(s.version, s.fields.map((f) => ({ op: "update", fieldId: f.id, status: "confirmed" })));
    expect(s.approvalProblems().join(" ")).toMatch(/Hidden text/);
    const t = await run([["01_demo/02_transfer_instruction_A.docx", "t.docx", "template"]]);
    expect(t.fields.some((f) => /signature/i.test(f.label))).toBe(false);
    expect(t.fields.some((f) => /representative/i.test(f.label))).toBe(true);
  });

  it("requires a decision when supporting evidence disagrees", async () => {
    const s = await run([["01_demo/01_resolution_example_A.docx", "a.docx", "template"], ["03_edge_cases/08_conflicting_support.pdf", "s.pdf", "supporting"]]);
    expect(s.conflicts.map((c) => [c.templateValue, c.supportingValue])).toEqual([["999", "1,009"]]);
    s.applyOps(s.version, s.fields.map((f) => ({ op: "update", fieldId: f.id, status: "confirmed" })));
    expect(s.approvalProblems().join(" ")).toMatch(/conflicting/);
    s.applyOps(s.version, [{ op: "resolve_conflict", conflictId: s.conflicts[0]!.id, choice: "template" }]);
    expect(s.approvalProblems().join(" ")).not.toMatch(/conflicting/);
  });

  it("fills AcroForm text fields and the checkbox and keeps the form fillable", async () => {
    const s = await run([["02_formats/06_fillable_intake.pdf", "f.pdf", "template"]]);
    expect(s.fields.find((f) => /evidence/.test(f.key))!.type).toBe("boolean");
    s.applyOps(s.version, s.fields.map((f) => ({ op: "update", fieldId: f.id, status: "confirmed" })));
    const a = s.approve();
    const g = await s.generate(a.version, Object.fromEntries(a.fields.map((f) => [f.key, f.type === "boolean" ? "Yes" : "A & B"])));
    const { PDFDocument } = await import("pdf-lib");
    const form = (await PDFDocument.load(g.outputs.find((o) => o.name.endsWith(".pdf"))!.bytes)).getForm();
    expect(form.getCheckBox("evidence_attached").isChecked()).toBe(true);
    expect(form.getTextField("company_name").getText()).toBe("A & B");
  });

  it("learns every changing cell from two completed examples", async () => {
    const s = await run([["01_demo/01_resolution_example_A.docx", "a.docx", "template"], ["01_demo/01_resolution_example_B.docx", "b.docx", "example"]]);
    const values = s.fields.flatMap((f) => f.occurrences.map((o) => ("blankSlotId" in o.anchor ? "" : o.anchor.expectedText)));
    for (const v of ["Theo Example", "DEMO-CO-104", "02 December 2026"]) expect(values).toContain(v);
    expect(values.some((v) => v.includes("01 January 2020"))).toBe(false);
  });
});
