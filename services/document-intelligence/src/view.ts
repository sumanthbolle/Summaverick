/*
 * view.ts — what a client sees of a workspace session: the IR subset for the
 * preview, fields with evidence, review items and readiness. Shared by the
 * local demo server and the hosted API.
 */
import { SESSION_LIMITS, type Session } from "./workspace.ts";
import { LIMITS, isSlot } from "./docx.ts";

export /** What the client sees of a session: the IR subset, fields with evidence, review items and readiness. */
function view(s: Session, provider: object, extra: Record<string, unknown> = {}) {
  const docs = [...s.documents.values()].map((d) => ({
    id: d.id,
    fileName: d.fileName,
    role: d.role,
    format: d.format,
    sample: d.sample,
    sha256: d.ir.sha256,
    analysis: d.analysis,
    generationBlockers: d.ir.generationBlockers,
    warnings: d.ir.warnings,
    blocks: d.ir.blocks.map((b) => ({ id: b.id, kind: b.kind, part: b.part, text: b.text, table: b.table, label: b.label, heading: b.heading })),
  }));
  const fieldKeyToId = new Map(s.fields.map((f) => [f.key, f.id]));
  const fields = s.fields.map((f) => {
    const ev = s.fieldEvidence(f);
    return {
      id: f.id,
      key: f.key,
      label: f.label,
      type: f.type,
      group: f.group,
      required: f.required,
      status: f.status,
      provenance: f.provenance,
      note: f.note,
      options: f.options,
      coverPrinted: !!f.coverPrinted,
      conflict: ev.conflict,
      occurrences: f.occurrences.map((o, i) => ({
        index: i,
        documentId: o.documentId,
        ...(isSlot(o.anchor) ? { blankSlotId: o.anchor.blankSlotId } : { blockId: o.anchor.blockId, start: o.anchor.start, end: o.anchor.end, text: o.anchor.expectedText }),
      })),
    };
  });
  return {
    sessionId: s.id,
    state: s.state,
    version: s.version,
    provider,
    documents: docs,
    fields,
    conflicts: s.conflicts.map((c) => ({ ...c, documentName: s.documents.get(c.documentId)?.fileName ?? "" })),
    repeats: s.repeats.map((g) => ({ id: g.id, key: g.key, label: g.label, documentId: g.documentId, rowBlockIds: g.rowBlockIds, dropBlockIds: g.dropBlockIds, fieldIds: g.fieldIds })),
    reviewItems: s.reviewItems.map((r) => ({ ...r, fieldId: r.fieldKey ? fieldKeyToId.get(r.fieldKey) ?? null : null, mergeIntoId: r.mergeIntoKey ? fieldKeyToId.get(r.mergeIntoKey) ?? null : null })),
    approvalProblems: s.state === "empty" ? [] : s.approvalProblems(),
    approved: s.approved
      ? { generatable: [...s.documents.values()].some((d) => d.role === "template" && d.format === "docx"), version: s.approved.version, schemaVersion: s.approved.schemaVersion, approvedAt: s.approved.approvedAt, residualWarnings: s.approved.residualWarnings, templateBundleId: s.approved.templateBundle.id, lists: s.approved.repeats.map((g) => ({ key: g.key, label: g.label, fieldKeys: g.fieldKeys })), fields: s.approved.fields.map((f) => ({ key: f.key, label: f.label, type: f.type, group: f.group, required: f.required, options: f.options, example: f.occurrences.map((o) => (isSlot(o.anchor) ? "" : o.anchor.expectedText)).find(Boolean) ?? "" })) }
      : null,
    outputs: [...s.outputs.values()].map((o) => ({ id: o.id, name: o.name, bytes: o.bytes.length })),
    manifest: s.manifest,
    limits: { maxFiles: SESSION_LIMITS.maxFiles, maxFileMiB: LIMITS.maxFileBytes / 1048576, idleMinutes: SESSION_LIMITS.idleMs / 60000 },
    ...extra,
  };
}

