/*
 * workspace.ts — one session's documents, reviewed field mapping, approval,
 * generation and outputs. Everything lives in memory for the session and is
 * dropped on Clear session or TTL expiry; nothing is written to disk or logs.
 */
import { randomBytes, createHash } from "node:crypto";
import { zipSync, strToU8 } from "fflate";
import {
  analyseDocx,
  allPartTexts,
  checkAnchor,
  isSlot,
  renderDocx,
  validateOutput,
  DocError,
  type Anchor,
  type DocumentIR,
  type Edit,
  type RepeatSpec,
  type ValidationReport,
  toContentControls,
} from "./docx.ts";
import { discover, keyValueSuggestions, nativeSuggestions, FIELD_TYPES, safeKey, type DiscoveryMode, type FieldType, type Occurrence, type ReviewItem } from "./discovery.ts";
import type { ModelConfig } from "./model.ts";
import { compareDocuments } from "./compare.ts";
import { analyseImage, isImage, analysePdf, fillPdf, isPdf, pdfAnchorFillable, type PdfEdit } from "./pdf.ts";

export const SESSION_LIMITS = { maxFiles: 5, idleMs: 30 * 60 * 1000, maxAgeMs: 2 * 60 * 60 * 1000 };

export type FieldStatus = "needs_review" | "confirmed" | "not_applicable" | "fixed";

export interface Field {
  id: string;
  key: string;
  label: string;
  type: FieldType;
  group: string;
  required: boolean;
  status: FieldStatus;
  provenance: "model" | "pattern" | "manual" | "comparison" | "native";
  note: string | null;
  options: string[];
  occurrences: Occurrence[];
  /** PDF only: the reviewer confirmed the printed text at this field's places is a placeholder that may be covered. */
  coverPrinted?: boolean;
}

/** A table row generated once per list item (directors, transferors, shareholders). */
export interface RepeatGroup {
  id: string;
  key: string;
  label: string;
  documentId: string;
  /** The template row's passages (cells) in order. */
  rowBlockIds: string[];
  /** Example rows in the original that are removed from the output. */
  dropBlockIds: string[];
  /** Field ids whose occurrences sit in the template row. */
  fieldIds: string[];
}

/**
 * template: a document to fill. example: a completed copy of the same template, used only to learn
 * what changes. supporting: evidence about this transaction; checked for conflicting values, never filled.
 */
export type DocRole = "template" | "example" | "supporting";

/** A value in supporting evidence that disagrees with a template field's example. */
export interface Conflict {
  id: string;
  fieldId: string;
  label: string;
  templateValue: string;
  supportingValue: string;
  documentId: string;
  blockId: string;
  resolution: null | "template" | "supporting" | "dismissed";
}

export interface DocEntry {
  id: string;
  fileName: string;
  role: DocRole;
  /** docx: full flow. pdf: analysis only (fields, schema, field report; no generation). */
  format: "docx" | "pdf" | "image";
  sample: boolean;
  bytes: Uint8Array;
  ir: DocumentIR;
  analysis: { status: "pending" | "running" | "done" | "error"; documentType?: string; summary?: string; error?: string; stats?: Record<string, number> };
}

export interface Job {
  id: string;
  stage: "parsing" | "candidate_discovery" | "semantic_mapping" | "review_ready" | "error" | "partial";
  detail: string;
  done: boolean;
  error?: string;
  startedAt: number;
  finishedAt?: number;
  controller: AbortController;
  timings: Record<string, number>;
}

export interface Output {
  id: string;
  name: string;
  mime: string;
  bytes: Uint8Array;
}

export type SessionState = "empty" | "uploaded" | "analysing" | "review" | "approved" | "generating" | "generated" | "error" | "partial";

export interface Approved {
  version: number;
  schemaVersion: string;
  fields: Field[];
  repeats: ApprovedRepeat[];
  templateBundle: Output;
  residualWarnings: string[];
  approvedAt: string;
}

/** An approved list: its row, the example rows removed, and the keys of its column fields. */
export interface ApprovedRepeat {
  key: string;
  label: string;
  documentId: string;
  rowBlockIds: string[];
  dropBlockIds: string[];
  fieldKeys: string[];
}

export class Session {
  id = `s_${randomBytes(18).toString("base64url")}`;
  token = randomBytes(24).toString("base64url");
  createdAt = Date.now();
  lastSeen = Date.now();
  documents = new Map<string, DocEntry>();
  fields: Field[] = [];
  reviewItems: ReviewItem[] = [];
  repeats: RepeatGroup[] = [];
  conflicts: Conflict[] = [];
  /** Discovery configuration for analyse(): see discovery.ts. */
  mode: DiscoveryMode = "hybrid";
  version = 0;
  state: SessionState = "empty";
  jobs = new Map<string, Job>();
  approved: Approved | null = null;
  outputs = new Map<string, Output>();
  manifest: object | null = null;
  deleted = false;

  touch() {
    this.lastSeen = Date.now();
  }
  expired(now = Date.now()): boolean {
    return now - this.lastSeen > SESSION_LIMITS.idleMs || now - this.createdAt > SESSION_LIMITS.maxAgeMs;
  }

  /** Any mapping change revokes approval and drops generated files. */
  private invalidate() {
    this.approved = null;
    this.outputs.clear();
    this.manifest = null;
    if (this.state === "approved" || this.state === "generated") this.state = "review";
  }

  async addDocument(fileName: string, bytes: Uint8Array, role: DocRole, sample = false): Promise<DocEntry> {
    if (this.documents.size >= SESSION_LIMITS.maxFiles) throw new DocError("too_many_files", `At most ${SESSION_LIMITS.maxFiles} files per session.`);
    const id = `d${this.documents.size + 1}_${randomBytes(4).toString("hex")}`;
    const safeName = fileName.replace(/[^\w .()-]/g, "_").slice(0, 120) || "document.docx";
    // The format comes from the bytes, not the name; each reader validates its container and throws DocError.
    const format = isPdf(bytes) ? "pdf" : isImage(bytes) ? "image" : "docx";
    const ir = format === "pdf" ? await analysePdf(bytes, safeName, id) : format === "image" ? await analyseImage(bytes, safeName, id) : analyseDocx(bytes, safeName, id);
    if (this.deleted) throw new DocError("not_found", "This session has ended.");
    const entry: DocEntry = { id, fileName: safeName, role, format, sample, bytes, ir, analysis: { status: "pending" } };
    this.documents.set(id, entry);
    this.state = "uploaded";
    this.invalidate();
    return entry;
  }

  removeDocument(id: string) {
    if (!this.documents.delete(id)) throw new DocError("not_found", "No such document.");
    for (const f of this.fields) f.occurrences = f.occurrences.filter((o) => o.documentId !== id);
    this.fields = this.fields.filter((f) => f.occurrences.length || f.provenance === "manual");
    this.reviewItems = this.reviewItems.filter((r) => r.documentId !== id);
    this.version++;
    this.invalidate();
    if (!this.documents.size) this.state = "empty";
  }

  /** Real analysis: discovery runs per template document with the configured model. */
  async analyse(cfg: ModelConfig, job: Job): Promise<void> {
    this.state = "analysing";
    this.invalidate();
    const templates = [...this.documents.values()].filter((d) => d.role === "template");
    let failures = 0;
    for (const d of templates) {
      if (job.controller.signal.aborted || this.deleted) return;
      job.stage = "parsing";
      job.detail = `Parsed ${d.fileName}: ${d.ir.blocks.length} blocks`;
      d.analysis = { status: "running" };
      const t0 = Date.now();
      try {
        const r = await discover(d.ir, this.mode === "deterministic" ? null : cfg, (stage, detail) => {
          job.stage = stage;
          job.detail = `${d.fileName}: ${detail}`;
        }, job.controller.signal, this.mode);
        if (this.deleted) return;
        job.timings[`model_${d.id}`] = r.stats.modelMs;
        job.timings[`total_${d.id}`] = Date.now() - t0;
        // Replace this document's earlier suggestions; keep fields the user created or linked.
        for (const f of this.fields) f.occurrences = f.occurrences.filter((o) => o.documentId !== d.id || f.provenance === "manual");
        this.fields = this.fields.filter((f) => f.occurrences.length);
        this.reviewItems = this.reviewItems.filter((x) => x.documentId !== d.id).concat(r.reviewItems);
        for (const s of r.fields) {
          this.fields.push({
            id: `f_${randomBytes(5).toString("hex")}`,
            key: this.uniqueKey(s.key),
            label: s.label,
            type: s.type,
            group: s.group,
            required: s.required,
            status: "needs_review",
            provenance: s.provenance,
            note: s.note,
            options: [],
            occurrences: s.occurrences,
          });
        }
        // Learn from completed examples of the same document (Word, no AI): spans that differ are fields.
        const examples = [...this.documents.values()].filter((x) => x.role === "example" && x.format === d.format);
        let compared = 0;
        if (examples.length) {
          const cmp = compareDocuments(d.ir, examples.map((x) => x.ir));
          const near = (a: Anchor, b: Anchor) => !isSlot(a) && !isSlot(b) && a.blockId === b.blockId && a.start < b.end && b.start < a.end;
          for (const c of cmp.fields) {
            const hits = this.fields.filter((f) => f.occurrences.some((o) => o.documentId === d.id && c.occurrences.some((co) => near(o.anchor, co.anchor))));
            if (hits.length) {
              for (const h of hits) h.note = [h.note, `Confirmed by the examples: ${c.observedValues.slice(0, 3).map((v) => `“${v.slice(0, 30)}”`).join(" / ")}.`].filter(Boolean).join(" ");
              continue;
            }
            compared++;
            this.fields.push({ id: `f_${randomBytes(5).toString("hex")}`, key: this.uniqueKey(c.key), label: c.label, type: c.type, group: c.group, required: true, status: "needs_review", provenance: "comparison", note: c.note, options: [], occurrences: c.occurrences.map((o) => ({ ...o, documentId: d.id })) });
          }
          this.reviewItems.push(...cmp.review.map((r) => ({ ...r, documentId: d.id })));
        }
        d.analysis = { status: "done", documentType: r.documentType, summary: r.summary, stats: { ...r.stats, comparedExamples: examples.length, comparisonFields: compared } };
      } catch (e) {
        failures++;
        d.analysis = { status: "error", error: e instanceof Error && "code" in e ? e.message : "Analysis failed." };
        if ((e as Error).name === "AbortError") return;
      }
    }
    this.crossDocumentReview();
    this.version++;
    job.done = true;
    job.finishedAt = Date.now();
    if (failures && failures === templates.length) {
      job.stage = "error";
      job.error = templates[0]?.analysis.error ?? "Analysis failed.";
      this.state = "error";
    } else if (failures) {
      job.stage = "partial";
      this.state = "partial";
    } else {
      job.stage = "review_ready";
      this.state = "review";
    }
  }

  private uniqueKey(key: string, exceptId?: string): string {
    let k = key;
    let n = 2;
    while (this.fields.some((f) => f.key === k && f.id !== exceptId)) k = `${key}_${n++}`.slice(0, 64);
    return k;
  }

  private field(id: string): Field {
    const f = this.fields.find((x) => x.id === id);
    if (!f) throw new DocError("not_found", "No such field.");
    return f;
  }

  private anchorFromSelection(documentId: string, blockId: string, start: number, end: number): Anchor {
    const d = this.documents.get(documentId);
    if (!d) throw new DocError("not_found", "No such document.");
    const b = d.ir.blocks.find((x) => x.id === blockId);
    if (!b) throw new DocError("not_found", "No such block.");
    if (b.kind === "blank_slot") return { blankSlotId: b.id };
    const anchor = { blockId, start, end, expectedText: b.text.slice(start, end) };
    const problem = checkAnchor(d.ir, anchor);
    if (problem) throw new DocError("bad_selection", `That selection cannot be a field (${problem}).`);
    return anchor;
  }

  private assertNoOverlap(documentId: string, anchor: Anchor, exceptFieldId?: string) {
    for (const f of this.fields) {
      if (f.id === exceptFieldId || f.status === "not_applicable") continue;
      for (const o of f.occurrences) {
        if (o.documentId !== documentId) continue;
        const a = o.anchor;
        const clash = isSlot(a) || isSlot(anchor) ? isSlot(a) && isSlot(anchor) && a.blankSlotId === anchor.blankSlotId : a.blockId === anchor.blockId && a.start < anchor.end && anchor.start < a.end;
        if (clash) throw new DocError("overlap", `That text is already part of "${f.label}".`);
      }
    }
  }

  /** Review edits; rejects stale versions. Every edit revokes approval. */
  applyOps(version: number, ops: Op[]): void {
    if (version !== this.version) throw new DocError("stale", "The mapping changed in another step. Reload and try again.");
    for (const op of ops.slice(0, 50)) {
      switch (op.op) {
        case "update": {
          const f = this.field(op.fieldId);
          if (op.label !== undefined) f.label = String(op.label).slice(0, 80) || f.label;
          if (op.key !== undefined) f.key = this.uniqueKey(safeKey(String(op.key), f.key), f.id);
          if (op.type !== undefined) {
            if (!(FIELD_TYPES as readonly string[]).includes(op.type)) throw new DocError("bad_type", "Unknown field type.");
            f.type = op.type as FieldType;
          }
          if (op.group !== undefined) f.group = String(op.group).slice(0, 40) || "Details";
          if (op.required !== undefined) f.required = !!op.required;
          if (op.status !== undefined) {
            if (!["needs_review", "confirmed", "not_applicable", "fixed"].includes(op.status)) throw new DocError("bad_status", "Unknown status.");
            f.status = op.status as FieldStatus;
          }
          if (op.options !== undefined) f.options = op.options.map((o) => String(o).slice(0, 80)).filter(Boolean).slice(0, 30);
          if (op.coverPrinted !== undefined) f.coverPrinted = !!op.coverPrinted;
          break;
        }
        case "add_field": {
          const anchor = this.anchorFromSelection(op.documentId, op.blockId, op.start, op.end);
          this.assertNoOverlap(op.documentId, anchor);
          const label = String(op.label || ("expectedText" in anchor ? anchor.expectedText : "Field")).slice(0, 80);
          this.fields.push({
            id: `f_${randomBytes(5).toString("hex")}`,
            key: this.uniqueKey(safeKey(op.label || label, "field")),
            label,
            type: (FIELD_TYPES as readonly string[]).includes(op.type ?? "") ? (op.type as FieldType) : "text",
            group: "Details",
            required: true,
            status: "needs_review",
            provenance: "manual",
            note: null,
            options: [],
            occurrences: [{ documentId: op.documentId, anchor }],
          });
          break;
        }
        case "add_occurrence": {
          const f = this.field(op.fieldId);
          const anchor = this.anchorFromSelection(op.documentId, op.blockId, op.start, op.end);
          this.assertNoOverlap(op.documentId, anchor);
          f.occurrences.push({ documentId: op.documentId, anchor });
          break;
        }
        case "remove_occurrence": {
          const f = this.field(op.fieldId);
          f.occurrences.splice(op.index, 1);
          if (!f.occurrences.length) this.fields = this.fields.filter((x) => x.id !== f.id);
          break;
        }
        case "split": {
          const f = this.field(op.fieldId);
          const [occ] = f.occurrences.splice(op.index, 1);
          if (!occ) throw new DocError("not_found", "No such occurrence.");
          this.fields.push({ ...f, id: `f_${randomBytes(5).toString("hex")}`, key: this.uniqueKey(`${f.key}_2`), label: `${f.label} (2)`, status: "needs_review", occurrences: [occ] });
          if (!f.occurrences.length) this.fields = this.fields.filter((x) => x.id !== f.id);
          break;
        }
        case "merge": {
          // Explicit reuse of one canonical field (for example the company name across two documents).
          const from = this.field(op.fieldId);
          const into = this.field(op.intoFieldId);
          if (from.id === into.id) break;
          for (const o of from.occurrences) {
            if (!into.occurrences.some((x) => x.documentId === o.documentId && JSON.stringify(x.anchor) === JSON.stringify(o.anchor))) into.occurrences.push(o);
          }
          into.status = "needs_review";
          this.fields = this.fields.filter((x) => x.id !== from.id);
          break;
        }
        case "delete_field": {
          this.fields = this.fields.filter((x) => x.id !== op.fieldId);
          for (const g of this.repeats) g.fieldIds = g.fieldIds.filter((id) => id !== op.fieldId);
          break;
        }
        case "set_role": {
          // "supporting" = a completed example used only for comparison; it is never filled.
          const d = this.documents.get(op.documentId);
          if (!d) throw new DocError("not_found", "No such document.");
          if (!["template", "example", "supporting"].includes(op.role)) throw new DocError("bad_role", "Unknown role.");
          if (op.role !== "template" && ![...this.documents.values()].some((x) => x.id !== d.id && x.role === "template")) throw new DocError("bad_role", "Keep at least one document as the template source.");
          d.role = op.role;
          if (d.role !== "template") {
            for (const f of this.fields) f.occurrences = f.occurrences.filter((o) => o.documentId !== d.id);
            this.fields = this.fields.filter((f) => f.occurrences.length);
            this.reviewItems = this.reviewItems.filter((r) => r.documentId !== d.id);
          }
          d.analysis = d.role === "example" ? { status: "done", documentType: "Completed example" } : d.role === "supporting" ? { status: "done", documentType: "Supporting evidence" } : { status: "pending" };
          break;
        }
        case "resolve_conflict": {
          const c = this.conflicts.find((x) => x.id === op.conflictId);
          if (!c) throw new DocError("not_found", "No such conflict.");
          if (!["template", "supporting", "dismissed"].includes(op.choice)) throw new DocError("bad_choice", "Unknown choice.");
          c.resolution = op.choice;
          break;
        }
        case "make_repeat": {
          this.makeRepeat(op.documentId, op.blockId, op.label);
          break;
        }
        case "update_repeat": {
          const g = this.repeats.find((x) => x.id === op.repeatId);
          if (!g) throw new DocError("not_found", "No such list.");
          if (op.label !== undefined) {
            g.label = String(op.label).slice(0, 60) || g.label;
            g.key = this.uniqueRepeatKey(safeKey(g.label, g.key), g.id);
          }
          break;
        }
        case "remove_repeat": {
          this.repeats = this.repeats.filter((x) => x.id !== op.repeatId);
          break;
        }
        default:
          throw new DocError("bad_op", "Unknown change.");
      }
    }
    this.version++;
    this.invalidate();
    if (this.state !== "analysing") this.state = "review";
  }

  private uniqueRepeatKey(key: string, exceptId?: string): string {
    const taken = new Set([...this.fields.map((f) => f.key), ...this.repeats.filter((r) => r.id !== exceptId).map((r) => r.key)]);
    let k = key;
    for (let i = 2; taken.has(k); i++) k = `${key}_${i}`;
    return k;
  }

  /**
   * Turns the table row holding `blockId` into a list. Following rows of the same table
   * with the same number of cells whose filled cells were all mapped as fields are treated
   * as examples: their fields are removed and the rows are dropped from generated documents.
   */
  private makeRepeat(documentId: string, blockId: string, label?: string) {
    const d = this.documents.get(documentId);
    if (!d || d.format !== "docx") throw new DocError("not_found", "Lists work in Word documents only.");
    const b = d.ir.blocks.find((x) => x.id === blockId);
    if (!b?.table) throw new DocError("not_in_table", "Pick a cell inside a table row.");
    const t = b.table.t;
    const rowOf = (r: number) => d.ir.blocks.filter((x) => x.table && x.table.t === t && x.table.r === r && x.part === b.part);
    const row = rowOf(b.table.r);
    if (this.repeats.some((g) => g.documentId === documentId && g.rowBlockIds.some((id) => row.some((x) => x.id === id)))) throw new DocError("already_list", "This row is already a list.");
    const inBlocks = (ids: Set<string>) => (f: Field) => f.occurrences.some((o) => o.documentId === documentId && ids.has(isSlot(o.anchor) ? o.anchor.blankSlotId : o.anchor.blockId));
    const rowIds = new Set(row.map((x) => x.id));
    const rowFields = this.fields.filter(inBlocks(rowIds));
    if (!rowFields.length) throw new DocError("no_fields", "Map at least one field in this row first.");
    if (rowFields.some((f) => f.occurrences.some((o) => o.documentId !== documentId || !rowIds.has(isSlot(o.anchor) ? o.anchor.blankSlotId : o.anchor.blockId)))) {
      throw new DocError("field_outside_row", "A field in this row also appears elsewhere. Split it first so the list field lives only in the row.");
    }
    const drop: string[] = [];
    const cellCount = new Set(row.map((x) => x.table!.c)).size;
    for (let r = b.table.r + 1; ; r++) {
      const next = rowOf(r);
      if (!next.length || new Set(next.map((x) => x.table!.c)).size !== cellCount) break;
      const ids = new Set(next.map((x) => x.id));
      const nextFields = this.fields.filter(inBlocks(ids));
      const filled = next.filter((x) => x.text.trim() && x.kind !== "blank_slot");
      const covered = filled.every((x) => nextFields.some((f) => f.occurrences.some((o) => !isSlot(o.anchor) && o.anchor.blockId === x.id)));
      if (!nextFields.length || !covered) break;
      drop.push(...next.map((x) => x.id));
      this.fields = this.fields.filter((f) => !nextFields.includes(f));
    }
    for (const f of rowFields) {
      f.label = f.label.replace(/\s*(\(?\d+\)?|#\d+)$/, "") || f.label;
      f.key = this.uniqueKey(f.key.replace(/_\d+$/, ""), f.id);
      f.status = "needs_review";
    }
    const name = String(label || rowFields[0]?.group || "List").slice(0, 60);
    this.repeats.push({ id: `r_${randomBytes(4).toString("hex")}`, key: this.uniqueRepeatKey(safeKey(name, "list")), label: name, documentId, rowBlockIds: row.map((x) => x.id), dropBlockIds: drop, fieldIds: rowFields.map((f) => f.id) });
  }

  /** Observed values per occurrence, and whether they disagree (shown for review). */
  fieldEvidence(f: Field): { values: { documentId: string; value: string }[]; conflict: boolean } {
    const values = f.occurrences.map((o) => {
      const d = this.documents.get(o.documentId);
      if (isSlot(o.anchor)) return { documentId: o.documentId, value: "" };
      return { documentId: o.documentId, value: d ? o.anchor.expectedText : "" };
    });
    const distinct = new Set(values.map((v) => v.value).filter(Boolean));
    return { values, conflict: distinct.size > 1 };
  }

  /** Readiness problems that block approval (shown verbatim in the UI). */
  /**
   * After analysis: (1) values in supporting evidence that disagree with a field's example become
   * conflicts that must be resolved; (2) fields in different template documents with the same
   * example value are offered for merging (never merged automatically: the same name can play two roles).
   */
  private crossDocumentReview() {
    const norm = (v: string) => v.toLowerCase().replace(/[\s,]/g, "").replace(/\.00$/, "");
    // Singular stems, so "Shares" and "Share quantity" compare.
    const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !["the", "and", "for", "date", "name", "value", "number"].includes(w)).map((w) => w.replace(/(ies)$/, "y").replace(/s$/, "")));
    const example = (f: Field) => f.occurrences.map((o) => (isSlot(o.anchor) ? "" : o.anchor.expectedText.trim())).find(Boolean) ?? "";
    this.conflicts = this.conflicts.filter((c) => c.resolution !== null);
    for (const sup of [...this.documents.values()].filter((d) => d.role === "supporting")) {
      const pairs = [...nativeSuggestions(sup.ir), ...keyValueSuggestions(sup.ir, [])];
      for (const f of this.fields) {
        const ex = example(f);
        if (!ex) continue;
        if (pairs.some((p) => norm(p.observedValues[0] ?? "") === norm(ex))) continue; // agrees
        // Same thing named: every word of one label is in the other, apart from generic qualifiers
        // ("Ordinary shares" ~ "Shares"; "Transferor type" is not "Transferor").
        const generic = new Set(["ordinary", "total", "proposed", "subject", "amount", "of", "quantity", "count", "transferred", "issued"]);
        const fw = words(f.label);
        const same = (pl: string) => {
          const pw = words(pl);
          const extraF = [...fw].filter((w) => !pw.has(w) && !generic.has(w));
          const extraP = [...pw].filter((w) => !fw.has(w) && !generic.has(w));
          return pw.size > 0 && extraF.length === 0 && extraP.length === 0;
        };
        const match = pairs.find((p) => same(p.label) && p.type === f.type);
        if (!match) continue;
        const v = match.observedValues[0] ?? "";
        if (!v || norm(v) === norm(ex)) continue;
        const anchor = match.occurrences[0]!.anchor;
        if (this.conflicts.some((c) => c.fieldId === f.id && c.documentId === sup.id)) continue;
        this.conflicts.push({ id: `c_${randomBytes(4).toString("hex")}`, fieldId: f.id, label: f.label, templateValue: ex, supportingValue: v, documentId: sup.id, blockId: isSlot(anchor) ? anchor.blankSlotId : anchor.blockId, resolution: null });
      }
    }
    const templates = [...this.documents.values()].filter((d) => d.role === "template");
    if (templates.length > 1) {
      for (const a of this.fields) {
        for (const b of this.fields) {
          if (a.id >= b.id) continue;
          const da = new Set(a.occurrences.map((o) => o.documentId));
          if (b.occurrences.every((o) => da.has(o.documentId))) continue;
          const ea = example(a);
          if (!ea || norm(ea) !== norm(example(b))) continue;
          const o = b.occurrences[0]!;
          this.reviewItems.push({ documentId: o.documentId, blockId: isSlot(o.anchor) ? o.anchor.blankSlotId : o.anchor.blockId, kind: "possible_merge", reason: `"${ea.slice(0, 40)}" is "${a.label}" in one document and "${b.label}" in another. Merge them only if they are the same role.`, fieldKey: b.key, mergeIntoKey: a.key });
        }
      }
    }
  }

  approvalProblems(): string[] {
    const problems: string[] = [];
    const open = this.conflicts.filter((c) => c.resolution === null);
    if (open.length) problems.push(`${open.length} conflicting value${open.length === 1 ? "" : "s"} between documents must be resolved (for example ${open[0]!.label}: ${open[0]!.templateValue} vs ${open[0]!.supportingValue}).`);
    const templates = [...this.documents.values()].filter((d) => d.role === "template");
    if (!templates.length) problems.push("Add at least one template source document.");
    for (const d of templates) {
      if (d.analysis.status !== "done") problems.push(`${d.fileName} has not been analysed.`);
      // A PDF is analysis-only by design: it adds fields to the schema and the field report, never blocks.
      if (d.format === "docx") for (const b of d.ir.generationBlockers) problems.push(`${d.fileName}: ${b}`);
    }
    const active = this.fields.filter((f) => f.status === "confirmed");
    if (!active.length) problems.push("Confirm at least one field.");
    const pending = this.fields.filter((f) => f.status === "needs_review");
    if (pending.length) problems.push(`${pending.length} field${pending.length === 1 ? " still needs" : "s still need"} review (confirm, mark fixed or not applicable).`);
    const keys = new Set<string>();
    for (const f of active) {
      if (keys.has(f.key)) problems.push(`Two confirmed fields share the key "${f.key}".`);
      keys.add(f.key);
      if (f.type === "select" && !f.options.length) problems.push(`"${f.label}" is a choice list without options.`);
      for (const o of f.occurrences) {
        const d = this.documents.get(o.documentId);
        if (!d) continue;
        const p = checkAnchor(d.ir, o.anchor);
        if (p) problems.push(`"${f.label}": an anchor no longer matches (${p}).`);
      }
    }
    for (let i = 0; i < active.length; i++) {
      for (let j = i + 1; j < active.length; j++) {
        for (const a of active[i]!.occurrences) {
          for (const b of active[j]!.occurrences) {
            if (a.documentId !== b.documentId) continue;
            const clash = isSlot(a.anchor) || isSlot(b.anchor) ? isSlot(a.anchor) && isSlot(b.anchor) && a.anchor.blankSlotId === b.anchor.blankSlotId : a.anchor.blockId === b.anchor.blockId && a.anchor.start < b.anchor.end && b.anchor.start < a.anchor.end;
            if (clash) problems.push(`"${active[i]!.label}" and "${active[j]!.label}" overlap.`);
          }
        }
      }
    }
    return [...new Set(problems)];
  }

  /** Compiles the reusable template bundle and freezes the approved mapping version. */
  approve(): Approved {
    const problems = this.approvalProblems();
    if (problems.length) throw new DocError("not_ready", problems.join(" "));
    const fields: Field[] = structuredClone(this.fields.filter((f) => f.status === "confirmed"));
    const repeats: ApprovedRepeat[] = this.repeats
      .map((g) => ({ key: g.key, label: g.label, documentId: g.documentId, rowBlockIds: g.rowBlockIds, dropBlockIds: g.dropBlockIds, fieldKeys: fields.filter((f) => g.fieldIds.includes(f.id)).map((f) => f.key) }))
      .filter((g) => g.fieldKeys.length);
    const templates = [...this.documents.values()].filter((d) => d.role === "template" && d.format === "docx");
    const analysed = [...this.documents.values()].filter((d) => d.role === "template");
    const files: Record<string, Uint8Array> = {};
    const residual: string[] = [];
    for (const d of templates) {
      const edits: Edit[] = [];
      const listKeys = new Set(repeats.flatMap((g) => g.fieldKeys));
      for (const f of fields) if (!listKeys.has(f.key)) for (const o of f.occurrences) if (o.documentId === d.id) edits.push({ anchor: o.anchor, value: `{{${f.key}}}` });
      // A list keeps one token row ({{list.field}}); its example rows are removed.
      const reps: RepeatSpec[] = repeats.filter((g) => g.documentId === d.id).map((g) => ({
        rowBlockIds: g.rowBlockIds,
        dropBlockIds: g.dropBlockIds,
        items: [fields.filter((f) => g.fieldKeys.includes(f.key)).flatMap((f) => f.occurrences.filter((o) => o.documentId === d.id).map((o) => ({ anchor: o.anchor, value: `{{${g.key}.${f.key}}}` })))],
      }));
      const r = renderDocx(d.bytes, d.fileName, d.ir, edits, { draftMarker: false, stripMetadata: true, repeats: reps });
      files[`templates/${d.fileName.replace(/\.docx$/i, "")}.template.docx`] = r.bytes;
      // The same template with native Word content controls (tag = field key), for use in Word itself.
      const labels = Object.fromEntries([...fields.map((f) => [f.key, f.label]), ...repeats.flatMap((g) => g.fieldKeys.map((k) => [`${g.key}.${k}`, `${g.label}: ${fields.find((f) => f.key === k)?.label ?? k}`]))]);
      files[`templates/${d.fileName.replace(/\.docx$/i, "")}.word-controls.docx`] = toContentControls(r.bytes, labels).bytes;
      // Residual scan: example values the template still contains somewhere else.
      const texts = allPartTexts(r.bytes);
      for (const f of fields) {
        for (const o of f.occurrences) {
          if (o.documentId !== d.id || isSlot(o.anchor) || o.anchor.expectedText.trim().length < 3) continue;
          const v = o.anchor.expectedText.trim();
          const where = texts.filter((t) => t.text.includes(v)).map((t) => t.part);
          if (where.length) residual.push(`${d.fileName}: the example value of "${f.label}" still appears in ${where.join(", ")} (outside the mapped places). Review before sharing the template.`);
        }
      }
    }
    const schemaVersion = `${new Date().toISOString().slice(0, 10)}.v${this.version}`;
    const schema = {
      schemaVersion,
      fields: fields.map((f) => ({ key: f.key, label: f.label, type: f.type, group: f.group, required: f.required, ...(f.options.length ? { options: f.options } : {}) })),
      lists: repeats.map((g) => ({ key: g.key, label: g.label, fields: g.fieldKeys })),
    };
    const mapping = {
      schemaVersion,
      mappingVersion: this.version,
      documents: analysed.map((d) => ({ documentId: d.id, fileName: d.fileName, format: d.format, sha256: d.ir.sha256 })),
      fields: fields.map((f) => ({
        key: f.key,
        occurrences: f.occurrences.map((o) => (isSlot(o.anchor) ? { documentId: o.documentId, blankSlotId: o.anchor.blankSlotId } : { documentId: o.documentId, blockId: o.anchor.blockId, start: o.anchor.start, end: o.anchor.end })),
      })),
    };
    files["schema.json"] = strToU8(JSON.stringify(schema, null, 2));
    // Where each field was found, per document (PDF fields carry page and line).
    files["field-report.json"] = strToU8(
      JSON.stringify(
        {
          schemaVersion,
          documents: analysed.map((d) => ({ fileName: d.fileName, format: d.format, sha256: d.ir.sha256, support: d.format === "pdf" ? "analysis only" : "template and generation" })),
          fields: fields.map((f) => ({
            key: f.key,
            label: f.label,
            type: f.type,
            required: f.required,
            foundIn: f.occurrences.map((o) => {
              const d = this.documents.get(o.documentId);
              const where = isSlot(o.anchor) ? o.anchor.blankSlotId : o.anchor.blockId;
              return { fileName: d?.fileName, location: d?.format === "pdf" ? where.replace(/^page(\d+):l(\d+)$/, "page $1, line $2") : where, example: isSlot(o.anchor) ? null : o.anchor.expectedText };
            }),
          })),
        },
        null,
        2,
      ),
    );
    files["mapping.json"] = strToU8(JSON.stringify(mapping, null, 2));
    files["README.txt"] = strToU8(
      "Summaverick Document Intelligence — template bundle (demo).\n\nEach templates/*.template.docx holds {{key}} tokens where approved fields were mapped; schema.json lists the fields and types; mapping.json records the approved anchors against the source file hashes.\nExample values were replaced only at the approved places. Automated scanning does not anonymise a template: review it before sharing.\n",
    );
    const bundle: Output = { id: `o_${randomBytes(6).toString("hex")}`, name: "template-bundle.zip", mime: "application/zip", bytes: zipSync(files, { level: 6 }) };
    this.approved = { version: this.version, schemaVersion, fields, repeats, templateBundle: bundle, residualWarnings: residual, approvedAt: new Date().toISOString() };
    this.outputs.clear();
    this.outputs.set(bundle.id, bundle);
    this.state = "approved";
    return this.approved;
  }

  /** Deterministic generation from the approved mapping and the entered values. */
  async generate(approvedVersion: number, values: Record<string, unknown>): Promise<{ outputs: Output[]; manifest: object; reports: Record<string, ValidationReport> }> {
    if (!this.approved || this.approved.version !== approvedVersion) throw new DocError("stale", "The template changed since approval. Approve it again.");
    this.state = "generating";
    let result;
    try {
      result = await generateDocuments(this.approved, [...this.documents.values()], values, { draftMarker: true });
    } catch (e) {
      this.state = "approved";
      throw e;
    }
    for (const id of [...this.outputs.keys()]) if (id !== this.approved.templateBundle.id) this.outputs.delete(id);
    for (const o of result.outputs) this.outputs.set(o.id, o);
    this.manifest = result.manifest;
    this.state = "generated";
    return result;
  }

  /** Serializable state (no document bytes, no outputs): the caller stores bytes and IRs separately. */
  snapshot(): SessionSnapshot {
    const { templateBundle: _b, ...approved } = this.approved ?? ({} as Approved);
    return {
      id: this.id,
      createdAt: this.createdAt,
      version: this.version,
      state: this.state,
      fields: this.fields,
      reviewItems: this.reviewItems,
      repeats: this.repeats,
      conflicts: this.conflicts,
      approved: this.approved ? (approved as Omit<Approved, "templateBundle">) : null,
      documents: [...this.documents.values()].map((d) => ({ id: d.id, fileName: d.fileName, role: d.role, format: d.format, sample: d.sample, analysis: d.analysis })),
    };
  }

  /** Rebuild a session from a snapshot plus each document's bytes and IR. */
  static restore(snap: SessionSnapshot, docs: Map<string, { bytes: Uint8Array; ir: DocumentIR }>): Session {
    const s = new Session();
    s.id = snap.id;
    s.createdAt = snap.createdAt;
    s.version = snap.version;
    s.state = snap.state;
    s.fields = snap.fields;
    s.reviewItems = snap.reviewItems;
    s.repeats = snap.repeats ?? [];
    s.conflicts = snap.conflicts ?? [];
    for (const m of snap.documents) {
      const d = docs.get(m.id);
      if (!d) continue;
      s.documents.set(m.id, { ...m, bytes: d.bytes, ir: d.ir });
    }
    if (snap.approved) s.approved = { ...snap.approved, templateBundle: { id: "bundle", name: "template-bundle.zip", mime: "application/zip", bytes: new Uint8Array() } };
    return s;
  }

  wipe() {
    this.deleted = true;
    for (const j of this.jobs.values()) j.controller.abort();
    this.jobs.clear();
    for (const d of this.documents.values()) d.bytes.fill(0);
    this.documents.clear();
    for (const o of this.outputs.values()) o.bytes.fill(0);
    this.outputs.clear();
    this.fields = [];
    this.reviewItems = [];
    this.approved = null;
    this.manifest = null;
    this.state = "empty";
  }
}

export interface SessionSnapshot {
  id: string;
  createdAt: number;
  version: number;
  state: SessionState;
  fields: Field[];
  reviewItems: ReviewItem[];
  repeats?: RepeatGroup[];
  conflicts?: Conflict[];
  approved: Omit<Approved, "templateBundle"> | null;
  documents: Omit<DocEntry, "bytes" | "ir">[];
}

/** The first example value of a field (to copy its date/number style). */
export function exampleFor(f: Field): string | null {
  for (const o of f.occurrences) if (!isSlot(o.anchor) && o.anchor.expectedText.trim()) return o.anchor.expectedText.trim();
  return null;
}

/**
 * Deterministic generation from approved fields and entered values, independent of
 * any session: used by the demo session and by saved templates in the hosted product.
 * Every output is re-read and compared with its source; nothing is returned on failure.
 */
export async function generateDocuments(
  approved: { fields: Field[]; schemaVersion: string; version: number; repeats?: ApprovedRepeat[] },
  documents: Pick<DocEntry, "id" | "fileName" | "role" | "format" | "bytes" | "ir">[],
  values: Record<string, unknown>,
  opts: { draftMarker: boolean },
): Promise<{ outputs: Output[]; manifest: object; reports: Record<string, ValidationReport> }> {
  const docs = documents.filter((d) => d.role === "template" && d.format === "docx");
  const pdfDocs = documents.filter((d) => d.role === "template" && d.format === "pdf");
  // A PDF place is filled only when it is a form field or a placeholder; printed example text is reported instead.
  const fillable = (d: (typeof pdfDocs)[number], o: Occurrence, f: Field) => pdfAnchorFillable(d.ir, isSlot(o.anchor) ? o.anchor.blankSlotId : o.anchor.blockId, isSlot(o.anchor) ? null : o.anchor.expectedText, !!f.coverPrinted);
  const pdfFillIds = new Set(pdfDocs.filter((d) => approved.fields.some((f) => f.occurrences.some((o) => o.documentId === d.id && fillable(d, o, f)))).map((d) => d.id));
  const docxIds = new Set([...docs.map((d) => d.id), ...pdfFillIds]);
  if (!docxIds.size) throw new DocError("analysis_only", "None of these documents has a place that can be filled (PDF places that hold printed example text are report-only). Download the field report in the template bundle instead.");
  // Only fields that appear in a Word document are filled (PDF-only fields belong to the report).
  const repeats = (approved.repeats ?? []).filter((g) => docxIds.has(g.documentId));
  const listKeys = new Set(repeats.flatMap((g) => g.fieldKeys));
  const fields = approved.fields.filter((f) => !listKeys.has(f.key) && f.occurrences.some((o) => docxIds.has(o.documentId)));
  const clean: Record<string, string> = {};
  const errors: string[] = [];
  let unresolvedOptional = 0;
  // Lists: values[listKey] is an array of { fieldKey: value } (or its JSON text).
  const listItems = new Map<string, Record<string, string>[]>();
  for (const g of repeats) {
    let raw = values[g.key];
    if (typeof raw === "string") {
      try {
        raw = JSON.parse(raw);
      } catch {
        raw = [];
      }
    }
    const items = (Array.isArray(raw) ? raw : []).slice(0, 200) as Record<string, unknown>[];
    const cols = approved.fields.filter((f) => g.fieldKeys.includes(f.key));
    const out: Record<string, string>[] = [];
    items.forEach((item, i) => {
      const row: Record<string, string> = {};
      for (const f of cols) {
        const v = item?.[f.key] === undefined || item?.[f.key] === null ? "" : String(item[f.key]).slice(0, 4000);
        if (!v.trim()) {
          if (f.required) errors.push(`${g.label} ${i + 1}: ${f.label} is required.`);
          row[f.key] = "";
          continue;
        }
        const formatted = formatValue(f, v, exampleFor(f));
        if (formatted === null) errors.push(`${g.label} ${i + 1}: ${f.label} is not a valid ${f.type}.`);
        else row[f.key] = formatted;
      }
      out.push(row);
    });
    if (!out.length) errors.push(`${g.label}: add at least one entry.`);
    listItems.set(g.key, out);
  }
  for (const f of fields) {
    const raw = values[f.key];
    const v = raw === undefined || raw === null ? "" : String(raw).slice(0, 4000);
    if (!v.trim()) {
      if (f.required) errors.push(`${f.label} is required.`);
      else unresolvedOptional++;
      clean[f.key] = "";
      continue;
    }
    const formatted = formatValue(f, v, exampleFor(f));
    if (formatted === null) errors.push(`${f.label} is not a valid ${f.type}.`);
    else clean[f.key] = formatted;
  }
  if (errors.length) throw new DocError("invalid_values", errors.join(" "));
  const outputs: Output[] = [];
  const reports: Record<string, ValidationReport> = {};
  for (const d of docs) {
    const edits: Edit[] = [];
    // Every approved place is rewritten, blank optional ones too: an example value is never left behind.
    for (const f of fields) for (const o of f.occurrences) if (o.documentId === d.id) edits.push({ anchor: o.anchor, value: clean[f.key] ?? "" });
    const reps: RepeatSpec[] = repeats
      .filter((g) => g.documentId === d.id)
      .map((g) => {
        const cols = approved.fields.filter((f) => g.fieldKeys.includes(f.key));
        return {
          rowBlockIds: g.rowBlockIds,
          dropBlockIds: g.dropBlockIds,
          items: (listItems.get(g.key) ?? []).map((row) => cols.flatMap((f) => f.occurrences.filter((o) => o.documentId === d.id).map((o) => ({ anchor: o.anchor, value: row[f.key] ?? "" })))),
        };
      });
    const r = renderDocx(d.bytes, d.fileName, d.ir, edits, { draftMarker: opts.draftMarker, repeats: reps });
    const report = validateOutput(d.ir, r.bytes, d.fileName, r.expected, opts.draftMarker, r.sequence);
    reports[d.id] = report;
    if (!report.ok) {
      throw new DocError("validation_failed", `${d.fileName}: the generated file did not pass validation (${report.staticMismatches.length} unchanged passages differ, ${report.editMismatches.length} fields misplaced). Nothing was produced.`);
    }
    const suffix = opts.draftMarker ? " — draft" : "";
    outputs.push({ id: `o_${randomBytes(6).toString("hex")}`, name: `${d.fileName.replace(/\.docx$/i, "")}${suffix}.docx`, mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", bytes: r.bytes });
  }
  const pdfNotes: string[] = [];
  for (const d of pdfDocs) {
    const edits: PdfEdit[] = [];
    let skipped = 0;
    for (const f of fields) {
      for (const o of f.occurrences) {
        if (o.documentId !== d.id) continue;
        if (!fillable(d, o, f)) {
          skipped++;
          continue;
        }
        edits.push(isSlot(o.anchor) ? { blockId: o.anchor.blankSlotId, value: clean[f.key] ?? "" } : { blockId: o.anchor.blockId, start: o.anchor.start, end: o.anchor.end, value: clean[f.key] ?? "", cover: !!f.coverPrinted });
      }
    }
    if (skipped) pdfNotes.push(`${d.fileName}: ${skipped} place${skipped === 1 ? "" : "s"} hold printed example text and ${skipped === 1 ? "was" : "were"} not filled (see the field report).`);
    if (!edits.length) continue;
    const bytes = await fillPdf(d.bytes, d.ir, edits, { draftMarker: opts.draftMarker });
    const suffix = opts.draftMarker ? " — draft" : "";
    outputs.push({ id: `o_${randomBytes(6).toString("hex")}`, name: `${d.fileName.replace(/\.pdf$/i, "")}${suffix}.pdf`, mime: "application/pdf", bytes });
  }
  if (outputs.length > 1) {
    const files: Record<string, Uint8Array> = {};
    for (const o of outputs) files[o.name] = o.bytes;
    outputs.push({ id: `o_${randomBytes(6).toString("hex")}`, name: "document-package.zip", mime: "application/zip", bytes: zipSync(files, { level: 6 }) });
  }
  const manifest = {
    generatedAt: new Date().toISOString(),
    schemaVersion: approved.schemaVersion,
    mappingVersion: approved.version,
    inputs: docs.map((d) => ({ fileName: d.fileName, sha256: d.ir.sha256 })),
    outputs: outputs.map((o) => ({ name: o.name, sha256: createHash("sha256").update(o.bytes).digest("hex"), bytes: o.bytes.length })),
    validatedFields: fields.length,
    unresolvedOptionalFields: unresolvedOptional,
    validation: Object.fromEntries(Object.entries(reports).map(([id, r]) => [docs.find((d) => d.id === id)?.fileName ?? id, { staticPassagesChecked: r.checkedBlocks - r.editedBlocks, editedPassages: r.editedBlocks, staticMismatches: r.staticMismatches.length, draftMarker: r.draftMarker }])),
    limitations: [
      ...pdfNotes,
      ...(opts.draftMarker ? ["Draft for professional review. Layout can differ where new values are longer or shorter than the originals."] : []),
      "Only the approved places were changed; wording elsewhere was verified unchanged.",
    ],
  };
  return { outputs, manifest, reports };
}

export type Op =
  | { op: "update"; fieldId: string; label?: string; key?: string; type?: string; group?: string; required?: boolean; status?: string; options?: string[]; coverPrinted?: boolean }
  | { op: "add_field"; documentId: string; blockId: string; start: number; end: number; label?: string; type?: string }
  | { op: "add_occurrence"; fieldId: string; documentId: string; blockId: string; start: number; end: number }
  | { op: "remove_occurrence"; fieldId: string; index: number }
  | { op: "split"; fieldId: string; index: number }
  | { op: "merge"; fieldId: string; intoFieldId: string }
  | { op: "delete_field"; fieldId: string }
  | { op: "make_repeat"; documentId: string; blockId: string; label?: string }
  | { op: "set_role"; documentId: string; role: DocRole }
  | { op: "resolve_conflict"; conflictId: string; choice: "template" | "supporting" | "dismissed" }
  | { op: "update_repeat"; repeatId: string; label?: string }
  | { op: "remove_repeat"; repeatId: string };

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function ordinal(n: number): string {
  const s = n % 100 >= 11 && n % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${n}${s}`;
}

/** Formats an entered value in the style of the document's own example where recognisable. */
export function formatValue(f: { type: FieldType; options: string[] }, v: string, example: string | null): string | null {
  const value = v.trim();
  switch (f.type) {
    case "date": {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
      if (!m) return value; // typed in the document's own words
      const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
      if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
      const month = MONTHS[mo - 1]!;
      const ex = example ?? "";
      if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(ex)) return `${String(d).padStart(2, "0")}/${String(mo).padStart(2, "0")}/${y}`;
      if (/^\d{4}-\d{2}-\d{2}$/.test(ex)) return value;
      if (/^[A-Z][a-z]+ \d{1,2}, \d{4}$/.test(ex)) return `${month} ${d}, ${y}`;
      if (/\d(st|nd|rd|th) day of/i.test(ex)) return `${ordinal(d)} day of ${month} ${y}`;
      if (/^\d{1,2}(st|nd|rd|th) [A-Z][a-z]+ \d{4}$/.test(ex)) return `${ordinal(d)} ${month} ${y}`;
      return `${d} ${month} ${y}`;
    }
    case "integer": {
      const digits = value.replace(/[,\s]/g, "");
      if (!/^-?\d+$/.test(digits)) return null;
      return example && /\d,\d{3}/.test(example) ? Number(digits).toLocaleString("en-US") : digits;
    }
    case "decimal": {
      // Percentages keep their sign; "55" for an example of "60%" becomes "55%".
      const n = value.replace(/[,\s%]/g, "");
      if (!/^-?\d+(\.\d+)?$/.test(n)) return null;
      return example && /%$/.test(example.trim()) && !/%$/.test(value) ? `${value}%` : value;
    }
    case "currency":
      return /\d/.test(value) ? value : null;
    case "boolean":
      return /^(yes|true|1)$/i.test(value) ? "Yes" : /^(no|false|0)$/i.test(value) ? "No" : null;
    case "select":
      return f.options.includes(value) ? value : null;
    default:
      return value;
  }
}
