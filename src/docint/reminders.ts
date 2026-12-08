/** Due-date reminders: one email to the preparer and reviewer when a job is due within 2 days. */
import type { Env } from "../types";
import { nowMs } from "../lib/json";
import { sendEmail } from "./email";

export async function sendDueReminders(env: Env): Promise<number> {
  const now = nowMs();
  const soon = now + 2 * 86_400_000;
  const r = await env.DB.prepare(
    `SELECT j.id, j.org_id, j.title, j.due_at, j.created_by, j.reviewer_id FROM di_jobs j
     WHERE j.due_at IS NOT NULL AND j.due_at <= ? AND j.reminded_at IS NULL AND j.status NOT IN ('completed', 'cancelled') LIMIT 200`,
  )
    .bind(soon)
    .all<{ id: string; org_id: string; title: string; due_at: number; created_by: string; reviewer_id: string | null }>();
  let sent = 0;
  for (const j of r.results ?? []) {
    const ids = [j.created_by, j.reviewer_id].filter(Boolean) as string[];
    const users = await env.DB.prepare(`SELECT email FROM users WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all<{ email: string }>();
    const due = new Date(j.due_at).toLocaleDateString("en-SG", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Singapore" });
    const overdue = j.due_at < now;
    for (const u of users.results ?? []) {
      if (!u.email) continue;
      await sendEmail(env, u.email, `${overdue ? "Overdue" : "Due soon"}: ${j.title}`, [`"${j.title}" ${overdue ? "was due" : "is due"} on ${due}.`], { href: `${env.PUBLIC_ORIGIN}/document-intelligence/app#job=${j.id}&org=${j.org_id}`, label: "Open the job" });
      sent++;
    }
    await env.DB.prepare(`UPDATE di_jobs SET reminded_at = ? WHERE id = ?`).bind(now, j.id).run();
  }
  return sent;
}
