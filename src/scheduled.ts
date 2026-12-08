/**
 * Cron dispatch. Wrangler triggers (see wrangler.jsonc) fire these by cron
 * string. Each branch is implemented in its owning task:
 *   "0 17 * * *" — nightly D1 export -> R2 backups/ (T4)
 *   "0 18 * * *" — UPSC retention sweep: archive >180d notes to R2, delete (T10)
 *   every 5 minutes — Transform execution recovery (expired leases, lost queue messages)
 */
import type { Env } from "./types";

export async function runScheduled(cron: string, env: Env): Promise<void> {
  switch (cron) {
    case "0 17 * * *":
      await import("./lib/backup").then((m) => m.runBackup(env));
      break;
    case "0 18 * * *":
      await import("./lib/retention").then((m) => m.runUpscRetention(env));
      // Document Intelligence: delete expired drafts and jobs (D1 rows + encrypted R2 objects), send due reminders.
      await import("./docint/store").then((m) => m.sweepDocint(env));
      await import("./docint/reminders").then((m) => m.sendDueReminders(env));
      await import("./transform/api").then((m) => m.sweepTransform(env));
      break;
    case "*/5 * * * *":
      // Transform: re-queue executions whose lease expired or whose queue message was lost.
      await import("./transform/api").then((m) => m.recoverTransform(env));
      break;
    default:
      console.warn("no scheduled handler for cron", cron);
  }
}
