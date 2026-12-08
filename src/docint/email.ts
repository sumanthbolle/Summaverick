/** Transactional email for Document Intelligence (invites, client links, reminders). */
import type { Env } from "../types";

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export async function sendEmail(env: Env, to: string, subject: string, lines: string[], link?: { href: string; label: string }): Promise<void> {
  const html =
    lines.map((l) => `<p>${esc(l)}</p>`).join("") +
    (link ? `<p><a href="${esc(link.href)}" style="display:inline-block;padding:10px 18px;border-radius:999px;background:#111;color:#fff;text-decoration:none">${esc(link.label)}</a></p><p style="color:#666;font-size:13px">${esc(link.href)}</p>` : "");
  if (!env.RESEND_API_KEY) {
    // Local development without an email provider: show only the link, never document content.
    console.log(`[docint-email] to=${to} subject="${subject}"${link ? ` link=${link.href}` : ""}`);
    return;
  }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ from: env.DOCINT_MAIL_FROM || env.MAGIC_LINK_FROM, to, subject, html }),
  });
  if (!res.ok) throw new Error(`email provider returned ${res.status}`);
}
