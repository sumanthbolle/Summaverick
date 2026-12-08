/**
 * Links sent outside the firm: client questionnaires and signing.
 *
 * - The firm creates a link for a job; only the SHA-256 of the token is stored.
 * - A questionnaire shows only the fields the firm chose, never example values
 *   from the template (they may belong to another client), and saves only those keys.
 * - Signing shows the approved final documents and records a simple electronic
 *   signature: typed name (must match the invited signer), explicit consent,
 *   timestamp, hashed IP and browser, and the SHA-256 of the exact documents.
 *   A signature certificate PDF is added to the job's final files.
 */
import type { Env, RouteDef, RouteMaker } from "../types";
import { error, json, newId, nowMs, ok, readJson } from "../lib/json";
import { fingerprint, randomToken, sha256Hex } from "../lib/crypto";
import { rateLimit, clientKey } from "../lib/ratelimit";
import { getUserById } from "../db/queries";
import { audit, blobs, getJob, getOrg, getTemplate, jobValues, putJobValues, roleIn, type JobRow, type TemplateSchema } from "./store";
import { paths } from "./vault";
import { sendEmail } from "./email";
import { outputsOf, jobView } from "./api";

const P = "/api/docint";
const DAY = 86_400_000;
export const CONSENT_TEXT =
  "I have reviewed the documents listed above. By typing my full name and selecting Sign, I sign them electronically and agree that this electronic signature has the same effect as my handwritten signature.";

interface LinkRow {
  token_hash: string;
  job_id: string;
  org_id: string;
  kind: "questionnaire" | "signing";
  email: string | null;
  name: string | null;
  field_keys_json: string | null;
  created_at: number;
  expires_at: number;
  used_at: number | null;
}

async function link(env: Env, token: string, kind: LinkRow["kind"]): Promise<LinkRow | null> {
  if (!/^[\w-]{20,100}$/.test(token)) return null;
  const row = await env.DB.prepare(`SELECT * FROM di_links WHERE token_hash = ? AND kind = ?`).bind(await sha256Hex(token), kind).first<LinkRow>();
  if (!row || row.expires_at < nowMs()) return null;
  return row;
}

async function bytesSha256(b: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))].map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function packageSha256(docs: { name: string; sha256: string }[]): Promise<string> {
  return sha256Hex(docs.map((d) => `${d.name}:${d.sha256}`).sort().join("\n"));
}

const gone = () => error(404, "link_invalid", "This link is invalid or has expired. Ask the sender for a new one.");

async function notifyFirm(env: Env, job: JobRow, subject: string, line: string) {
  const ids = [job.created_by, job.reviewer_id].filter(Boolean) as string[];
  for (const id of new Set(ids)) {
    const u = await getUserById(env.DB, id);
    if (u?.email) await sendEmail(env, u.email, subject, [line], { href: `${env.PUBLIC_ORIGIN}/document-intelligence/app#org=${job.org_id}&job=${job.id}`, label: "Open the job" });
  }
}

/** One certificate page per signature event, appended as a separate PDF. */
async function certificate(job: JobRow, firm: string, sigs: { signer_name: string; signer_email: string; signed_at: number; ip_hash: string; document_sha256: string }[], docs: { name: string; sha256: string }[]): Promise<Uint8Array> {
  const { PDFDocument, StandardFonts, rgb } = await import("pdf-lib");
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const page = pdf.addPage([595, 842]);
  const safe = (s: string) => s.replace(/[^\x20-\x7E]/g, "?");
  let y = 790;
  const line = (t: string, f = font, size = 10) => {
    for (let rest = safe(t); rest; ) {
      let cut = rest.length;
      while (f.widthOfTextAtSize(rest.slice(0, cut), size) > 500) cut = rest.lastIndexOf(" ", cut - 1) > 0 ? rest.lastIndexOf(" ", cut - 1) : cut - 1;
      page.drawText(rest.slice(0, cut), { x: 48, y, size, font: f, color: rgb(0, 0, 0) });
      rest = rest.slice(cut).trimStart();
      y -= size + 5;
    }
  };
  line("Electronic signature certificate", bold, 16);
  y -= 6;
  line(`Firm: ${firm}`);
  line(`Matter: ${job.title}`);
  line(`Job reference: ${job.id}`);
  y -= 8;
  line("Documents signed (SHA-256)", bold, 11);
  for (const d of docs) line(`${d.name}  ${d.sha256}`, font, 8);
  y -= 8;
  line("Signatures", bold, 11);
  for (const s of sigs) {
    line(`${s.signer_name} <${s.signer_email}>`, bold, 10);
    line(`Signed ${new Date(s.signed_at).toISOString()} (UTC). Network fingerprint ${s.ip_hash.slice(0, 16)}. Package hash ${s.document_sha256}.`, font, 9);
    y -= 4;
  }
  y -= 8;
  line("Consent shown to each signer:", bold, 10);
  line(CONSENT_TEXT, font, 9);
  y -= 8;
  line("This is a simple electronic signature with an audit trail. It is not a certificate-based digital signature. Check that this form of signature is accepted for the purpose before relying on it.", font, 8);
  pdf.setProducer("Summaverick Document Intelligence");
  return pdf.save();
}

export function publicRoutes(route: RouteMaker): RouteDef[] {
  return [
    // ---- the firm creates links ----
    route("POST", `${P}/orgs/:org/jobs/:job/links`, async (req, ctx) => {
      if (!ctx.session.userId) return error(401, "unauthorized", "Sign in to continue.");
      const org = ctx.params.org ?? "";
      const role = await roleIn(ctx.env, org, ctx.session.userId);
      if (!role) return error(404, "not_found", "No such workspace.");
      const job = await getJob(ctx.env, org, ctx.params.job ?? "").catch(() => null);
      if (!job) return error(404, "not_found", "No such job.");
      const body = await readJson<{ kind?: string; email?: string; name?: string; fieldKeys?: string[]; expiresDays?: number }>(req);
      const kind = body?.kind === "signing" ? "signing" : "questionnaire";
      const email = String(body?.email ?? "").trim().toLowerCase();
      const name = String(body?.name ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 120);
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return error(400, "bad_request", "Enter the recipient's email address.");
      const rl = await rateLimit(ctx.env, `docint-links:${org}`, 200, 86400);
      if (!rl.allowed) return error(429, "rate_limited", "Too many links today.");
      const t = await getTemplate(ctx.env, org, job.template_id, job.template_version);
      const schema = JSON.parse(t.schema_json) as TemplateSchema;
      let keys: string[] | null = null;
      if (kind === "questionnaire") {
        if (!["draft", "awaiting_client", "in_review"].includes(job.status)) return error(409, "locked", "Reopen the job to collect more information.");
        const all = [...schema.fields.filter((f) => !(schema.repeats ?? []).some((g) => g.fieldKeys.includes(f.key))).map((f) => f.key), ...(schema.repeats ?? []).map((g) => g.key)];
        keys = Array.isArray(body?.fieldKeys) && body.fieldKeys.length ? body.fieldKeys.filter((k) => all.includes(k)) : all;
        if (!keys.length) return error(400, "bad_request", "Choose at least one field for the client.");
      } else {
        if (!["approved", "signing"].includes(job.status)) return error(409, "not_approved", "Approve the documents before sending them for signature.");
        if (name.length < 2) return error(400, "bad_request", "Enter the signer's full name.");
      }
      const token = randomToken(32);
      const days = Math.min(30, Math.max(1, Number(body?.expiresDays) || 14));
      await ctx.env.DB.prepare(`INSERT INTO di_links (token_hash, job_id, org_id, kind, email, name, field_keys_json, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(await sha256Hex(token), job.id, org, kind, email, name || null, keys ? JSON.stringify(keys) : null, nowMs(), nowMs() + days * DAY)
        .run();
      await ctx.env.DB.prepare(`UPDATE di_jobs SET status = ?, updated_at = ? WHERE id = ?`).bind(kind === "signing" ? "signing" : "awaiting_client", nowMs(), job.id).run();
      const firm = (await getOrg(ctx.env, org))?.name ?? "Your adviser";
      const url = `${ctx.env.PUBLIC_ORIGIN}/document-intelligence/${kind === "signing" ? "sign" : "q"}/${token}`;
      if (kind === "signing") await sendEmail(ctx.env, email, `${firm}: documents to sign — ${job.title}`, [`${firm} has sent you documents to review and sign electronically.`, `The link expires in ${days} days.`], { href: url, label: "Review and sign" });
      else await sendEmail(ctx.env, email, `${firm}: information needed — ${job.title}`, [`${firm} needs a few details from you to prepare your documents.`, `The link expires in ${days} days.`], { href: url, label: "Provide the details" });
      await audit(ctx.env, org, ctx.session.userId, kind === "signing" ? "job.signing_link_sent" : "job.questionnaire_sent", job.id);
      return ok({ sent: true, ...(ctx.env.ENVIRONMENT !== "production" || !ctx.env.RESEND_API_KEY ? { devLink: url } : {}), ...(await jobView(ctx.env, org, job.id, role, ctx.session.userId)) });
    }),

    // ---- client questionnaire (no account) ----
    route("GET", `${P}/public/q/:token`, async (req, ctx) => {
      const rl = await rateLimit(ctx.env, `docint-q:${clientKey(req, ctx.session.deviceId)}`, 120, 3600);
      if (!rl.allowed) return error(429, "rate_limited", "Too many requests. Try again later.");
      const l = await link(ctx.env, ctx.params.token ?? "", "questionnaire");
      if (!l) return gone();
      const job = await getJob(ctx.env, l.org_id, l.job_id).catch(() => null);
      if (!job) return gone();
      const t = await getTemplate(ctx.env, l.org_id, job.template_id, job.template_version);
      const schema = JSON.parse(t.schema_json) as TemplateSchema;
      const keys = new Set(JSON.parse(l.field_keys_json ?? "[]") as string[]);
      const values = await jobValues(ctx.env, job);
      const lists = (schema.repeats ?? []).filter((g) => keys.has(g.key));
      const listCols = new Set(lists.flatMap((g) => g.fieldKeys));
      // No example values: they come from the template's source document.
      const fields = schema.fields.filter((f) => keys.has(f.key) || listCols.has(f.key)).map((f) => ({ key: f.key, label: f.label, type: f.type, group: f.group, required: f.required, options: f.options, list: lists.find((g) => g.fieldKeys.includes(f.key))?.key ?? null }));
      const mine = Object.fromEntries(Object.entries(values).filter(([k]) => keys.has(k)));
      return ok({ firm: (await getOrg(ctx.env, l.org_id))?.name ?? "", title: job.title, submittedAt: l.used_at, fields, lists: lists.map((g) => ({ key: g.key, label: g.label, fieldKeys: g.fieldKeys })), values: mine });
    }),

    route("POST", `${P}/public/q/:token`, async (req, ctx) => {
      const rl = await rateLimit(ctx.env, `docint-qpost:${clientKey(req, ctx.session.deviceId)}`, 60, 3600);
      if (!rl.allowed) return error(429, "rate_limited", "Too many requests. Try again later.");
      const l = await link(ctx.env, ctx.params.token ?? "", "questionnaire");
      if (!l) return gone();
      const job = await getJob(ctx.env, l.org_id, l.job_id).catch(() => null);
      if (!job || !["draft", "awaiting_client", "in_review"].includes(job.status)) return error(409, "closed", "This questionnaire is closed. Contact the sender.");
      const body = await readJson<{ values?: Record<string, unknown>; submit?: boolean }>(req);
      const keys = new Set(JSON.parse(l.field_keys_json ?? "[]") as string[]);
      const t = await getTemplate(ctx.env, l.org_id, job.template_id, job.template_version);
      const lists = new Set(((JSON.parse(t.schema_json) as TemplateSchema).repeats ?? []).map((g) => g.key));
      const values = await jobValues(ctx.env, job);
      for (const [k, v] of Object.entries(body?.values ?? {})) {
        if (!keys.has(k)) continue;
        values[k] = lists.has(k) ? JSON.stringify(Array.isArray(v) ? v.slice(0, 200) : []).slice(0, 200_000) : String(v ?? "").slice(0, 4000);
      }
      await putJobValues(ctx.env, job, values);
      if (body?.submit) {
        await ctx.env.DB.prepare(`UPDATE di_links SET used_at = ? WHERE token_hash = ?`).bind(nowMs(), l.token_hash).run();
        await ctx.env.DB.prepare(`UPDATE di_jobs SET status = 'draft', updated_at = ? WHERE id = ?`).bind(nowMs(), job.id).run();
        await audit(ctx.env, l.org_id, `client:${l.email ?? "unknown"}`, "job.questionnaire_submitted", job.id);
        await notifyFirm(ctx.env, job, `Client details received — ${job.title}`, `${l.email ?? "The client"} submitted the questionnaire for "${job.title}".`);
      }
      return ok({ saved: true, submitted: !!body?.submit });
    }),

    // ---- signing (no account) ----
    route("GET", `${P}/public/sign/:token`, async (req, ctx) => {
      const rl = await rateLimit(ctx.env, `docint-s:${clientKey(req, ctx.session.deviceId)}`, 120, 3600);
      if (!rl.allowed) return error(429, "rate_limited", "Too many requests. Try again later.");
      const l = await link(ctx.env, ctx.params.token ?? "", "signing");
      if (!l) return gone();
      const job = await getJob(ctx.env, l.org_id, l.job_id).catch(() => null);
      if (!job || !["signing", "approved", "completed"].includes(job.status)) return gone();
      const docs = outputsOf(job).filter((o) => o.final && !o.name.startsWith("signature-certificate") && o.name !== "manifest.json");
      return ok({ firm: (await getOrg(ctx.env, l.org_id))?.name ?? "", title: job.title, signer: { name: l.name, email: l.email }, signedAt: l.used_at, documents: docs.map((d) => ({ id: d.id, name: d.name, bytes: d.bytes, sha256: d.sha256 })), packageSha256: await packageSha256(docs), consent: CONSENT_TEXT });
    }),

    route("GET", `${P}/public/sign/:token/files/:out`, async (_req, ctx) => {
      const l = await link(ctx.env, ctx.params.token ?? "", "signing");
      if (!l) return gone();
      const job = await getJob(ctx.env, l.org_id, l.job_id).catch(() => null);
      const out = job ? outputsOf(job).find((o) => o.id === ctx.params.out && o.final) : null;
      if (!job || !out) return error(404, "not_found", "No such file.");
      const bytes = await blobs(ctx.env).get(l.org_id, paths.jobOutput(l.org_id, job.id, out.id));
      if (!bytes) return error(404, "not_found", "No such file.");
      const ascii = out.name.replace(/[^\w .()-]/g, "_");
      return new Response(bytes, { headers: { "content-type": out.mime, "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(out.name)}`, "cache-control": "no-store", "x-content-type-options": "nosniff" } });
    }),

    route("POST", `${P}/public/sign/:token`, async (req, ctx) => {
      const rl = await rateLimit(ctx.env, `docint-spost:${clientKey(req, ctx.session.deviceId)}`, 20, 3600);
      if (!rl.allowed) return error(429, "rate_limited", "Too many attempts. Try again later.");
      const l = await link(ctx.env, ctx.params.token ?? "", "signing");
      if (!l) return gone();
      if (l.used_at) return error(409, "already_signed", "You have already signed these documents.");
      const job = await getJob(ctx.env, l.org_id, l.job_id).catch(() => null);
      if (!job || job.status !== "signing") return error(409, "closed", "These documents are no longer open for signature. Contact the sender.");
      const body = await readJson<{ typedName?: string; consent?: boolean; documentsSha256?: string }>(req);
      const norm = (s: string) => s.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
      if (!body?.consent) return error(400, "consent_required", "Tick the consent box to sign.");
      if (!l.name || norm(String(body.typedName ?? "")) !== norm(l.name)) return error(400, "name_mismatch", `Type your full name exactly as: ${l.name}`);
      const docs = outputsOf(job).filter((o) => o.final && !o.name.startsWith("signature-certificate") && o.name !== "manifest.json");
      const packageHash = await packageSha256(docs);
      // The signer must have seen the same documents that are signed now.
      if (body.documentsSha256 && body.documentsSha256 !== packageHash) return error(409, "changed", "The documents changed while you were reviewing them. Reload the page.");
      const now = nowMs();
      const ip = req.headers.get("cf-connecting-ip") ?? "unknown";
      await ctx.env.DB.batch([
        ctx.env.DB.prepare(`INSERT INTO di_signatures (id, job_id, signer_name, signer_email, signed_at, ip_hash, ua_hash, document_sha256, consent_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(
          newId("sig"),
          job.id,
          l.name,
          l.email ?? "",
          now,
          await fingerprint(ip, ctx.env.SESSION_SECRET ?? "sv"),
          await fingerprint(req.headers.get("user-agent") ?? "", ctx.env.SESSION_SECRET ?? "sv"),
          packageHash,
          CONSENT_TEXT,
        ),
        ctx.env.DB.prepare(`UPDATE di_links SET used_at = ? WHERE token_hash = ?`).bind(now, l.token_hash),
      ]);
      // Refresh the signature certificate in the job's final files.
      const sigs = await ctx.env.DB.prepare(`SELECT signer_name, signer_email, signed_at, ip_hash, document_sha256 FROM di_signatures WHERE job_id = ? ORDER BY signed_at`).bind(job.id).all<{ signer_name: string; signer_email: string; signed_at: number; ip_hash: string; document_sha256: string }>();
      const cert = await certificate(job, (await getOrg(ctx.env, l.org_id))?.name ?? "", sigs.results ?? [], docs);
      const keep = outputsOf(job).filter((o) => !o.name.startsWith("signature-certificate"));
      for (const o of outputsOf(job)) if (o.name.startsWith("signature-certificate")) await ctx.env.BODIES.delete(paths.jobOutput(l.org_id, job.id, o.id));
      const cid = newId("out");
      await blobs(ctx.env).put(l.org_id, paths.jobOutput(l.org_id, job.id, cid), cert);
      keep.push({ id: cid, name: "signature-certificate.pdf", mime: "application/pdf", sha256: await bytesSha256(cert), bytes: cert.length, final: true });
      await ctx.env.DB.prepare(`UPDATE di_jobs SET outputs_json = ?, updated_at = ? WHERE id = ?`).bind(JSON.stringify(keep), now, job.id).run();
      await audit(ctx.env, l.org_id, `signer:${l.email ?? ""}`, "job.signed", job.id);
      await notifyFirm(ctx.env, job, `Signed — ${job.title}`, `${l.name} signed the documents for "${job.title}".`);
      return ok({ signed: true, signedAt: now, packageSha256: packageHash });
    }),
  ];
}
