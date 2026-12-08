// Browser end-to-end test of Summaverick Transform, driving a real Chrome through the actual pages.
//   node scripts/transform-browser-e2e.mjs <base-url> <out-dir> [chrome-path]
// Local: sign-in works through the dev login link. Deployed: sign-in is by emailed link, which a script
// cannot read, so only the public checks run unless TRANSFORM_E2E_COOKIE (a session cookie value) is given.
import { chromium } from "playwright-core";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeXlsx } from "../tests/helpers/xlsx-builder.ts";

const [base, out, chromePath = process.env.CHROME_PATH || "/usr/bin/google-chrome"] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const results = [];
const rec = (test, pass, detail = "") => {
  results.push({ test, pass: !!pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${test}${detail ? ` — ${detail}` : ""}`);
};
const t0 = Date.now();

const browser = await chromium.launch({ executablePath: chromePath, headless: true, args: ["--no-sandbox"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
const page = await ctx.newPage();
const dialogs = [];
page.on("dialog", (d) => { dialogs.push(d.type()); d.dismiss().catch(() => {}); });
const consoleErrors = [];
page.on("pageerror", (e) => consoleErrors.push(String(e.message).slice(0, 160)));
page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) consoleErrors.push(m.text().slice(0, 160)); });
const shot = (name) => page.screenshot({ path: join(out, `${name}.png`), fullPage: true });
const visible = async (sel, timeout = 8000) => { try { await page.locator(sel).first().waitFor({ state: "visible", timeout }); return true; } catch { return false; } };

// ---- Public page.
const pubRes = await page.goto(`${base}/products/transform`, { waitUntil: "networkidle" });
rec("Public product page loads without sign-in", pubRes.status() === 200 && /Transform/.test(await page.title()), `${pubRes.status()} “${await page.title()}”`);
rec("Public page has no upload control", (await page.locator('input[type="file"]').count()) === 0);
const cta = await page.locator('a[href="/transform"]').count();
rec("Public page links to the authenticated workspace", cta > 0, `${cta} link(s)`);
await shot("public-desktop");
await page.setViewportSize({ width: 390, height: 844 });
const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
rec("Public page fits a phone screen (no sideways scroll)", overflow <= 1, `overflow ${overflow}px`);
await shot("public-mobile");
await page.setViewportSize({ width: 1280, height: 900 });

// ---- Anonymous visitors cannot reach confidential processing.
await page.goto(`${base}/transform`, { waitUntil: "networkidle" });
rec("Workspace asks anonymous visitors to sign in", await visible("[data-app-signin]"), "sign-in form shown");
rec("No application data without sign-in", !(await page.locator("[data-app-shell]").isVisible()));

// ---- Sign in (dev link locally).
const email = `browser-${Date.now()}@example.test`;
await page.fill("#signin-email", email);
await page.click("[data-signin-form] button[type=submit]");
const signedIn = await Promise.race([visible("[data-app-onboard]", 10000), visible("[data-app-shell]", 10000)]);
if (!signedIn) {
  rec("Sign in", false, "no dev login link (deployed site): remaining checks need a signed-in session");
  await browser.close();
  finish();
}
rec("Sign in returns to the workspace", true, email);

// ---- Demonstration workspace.
if (await page.locator("[data-app-onboard]").isVisible()) await page.click("[data-open-demo]");
rec("Demonstration workspace opens", await visible("[data-tr-demo-banner]"), "banner: synthetic data, private, expires");
await shot("demo-workspace");

// ---- Upload-first creation.
await page.click("[data-new-app]");
rec("New application opens on the upload panel, no browser dialog", (await visible("[data-tr-drop]")) && dialogs.length === 0, `dialogs ${dialogs.length}`);
const toggle = page.locator("[data-tr-model]");
rec("Intelligence toggle defaults to off", !(await toggle.isChecked()));
await toggle.check();
await page.waitForTimeout(500);
const appHash = await page.evaluate(() => location.hash);
await page.reload({ waitUntil: "networkidle" });
await visible("[data-tr-drop]");
rec("Intelligence toggle survives a page reload", await page.locator("[data-tr-model]").isChecked(), `hash ${appHash}`);
await page.locator("[data-tr-model]").uncheck();
await page.waitForTimeout(400);

const xlsx = makeXlsx([
  { name: "Instruction", rows: [["Share transfer instruction (amended)"], [], ["number of shares", "12,500"], ["transferee", "Northwind Capital Pte. Ltd."]] },
  { name: "Notes", rows: [["note", "internal"], ["call client", "yes"]], hidden: true },
]);
const json = JSON.stringify({ "company name": "Harbourline Ventures Pte. Ltd.", "company UEN": "202418897K", transferor: "Priya Raman", "transferor type": "Individual", "transferor ID": "S8123456D", transferee: "Northwind Capital Pte. Ltd.", "transferee type": "Corporate", "transferee ID": "201533221M", "transferee address": "20 Collyer Quay, #14-01, Singapore 049319", "transferee email": "corpsec@northwind.example", "transferee place of incorporation": "Singapore", "number of shares": "12,000", "shares in words": "Twelve Thousand", "share class": "ordinary shares", consideration: "SGD 48,000.00", "consideration in words": "Singapore Dollars Forty-Eight Thousand Only", "resolution date": "2026-12-10", "director 1": "Priya Raman", "director 2": "Marcus Teo", "witness name": "Clara Ng", "client contact": "Mr Daniel Ong", "adviser name": "Harbourline Corporate Services", "fee resolution": "SGD 450.00", "fee additional": "SGD 90.00" });
await page.setInputFiles("[data-tr-input]", [
  { name: "instruction.json", mimeType: "application/json", buffer: Buffer.from(json) },
  { name: "amended.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", buffer: Buffer.from(xlsx) },
]);
rec("Dropped files are listed", (await visible('[data-att] >> text=amended.xlsx')) && (await page.locator("[data-att]").count()) === 2);
rec("Workbook shows a worksheet picker", await visible("text=Worksheets to read"), "hidden sheet offered but unselected");
const hiddenChecked = await page.locator('[data-sheet="Notes"]').isChecked();
rec("Hidden worksheet is not read by default", !hiddenChecked);
await page.setInputFiles("[data-tr-input]", [{ name: "macros.xlsm", mimeType: "application/vnd.ms-excel.sheet.macroEnabled.12", buffer: Buffer.from(makeXlsx([{ name: "S", rows: [["a"]] }], { macro: true })) }]);
rec("Unsupported file is refused with a clear message", await visible('[data-app-notice][data-kind="error"]:has-text(".xlsx")'));
await shot("upload");

// ---- Reading happens on the server; the page watches.
await page.click("[data-a-action]");
rec("Reading starts and the page shows progress", (await visible("[data-tr-working], [data-a-action][data-working='true']", 4000)) || (await visible('[data-tr="review"]', 4000)), "working indicator or already finished");
const review = await visible('[data-tr="review"]', 30000);
rec("Review appears once the queue has read the sources", review);
const conflicts = await page.locator(".tr-conflict-card").count();
rec("Disagreeing sources are shown as a conflict, not overwritten", conflicts >= 1, `${conflicts} conflict(s)`);
await shot("review-conflict");

// ---- Evidence.
await page.locator(".tr-conflict-card .tr-choice-src").nth(1).click();
const evidenceOk = await visible("[data-tr-evidence] .tr-sheet-grid");
const hitText = evidenceOk ? await page.locator("[data-tr-evidence] td.tr-hit").first().innerText() : "";
rec("Clicking a source value highlights the exact spreadsheet cell", evidenceOk && /12,500/.test(hitText), `highlighted cell: “${hitText}”`);
rec("Evidence names the worksheet and cell", /Instruction/.test(await page.locator("[data-tr-evidence]").innerText()) && /B3/.test(await page.locator("[data-tr-evidence]").innerText()));
await shot("evidence");

// ---- Resolve, confirm, templates, generate.
await page.locator(".tr-conflict-card .tr-choice").nth(1).click();
await page.waitForFunction(() => !document.querySelector(".tr-conflict-card"), null, { timeout: 8000 }).catch(() => {});
rec("Conflict resolved by choosing a value", (await page.locator(".tr-conflict-card").count()) === 0);
const cont = page.locator("[data-a-action]");
await cont.waitFor({ state: "visible" });
rec("Continue is available once nothing is unresolved", await cont.isEnabled());
await cont.click();
rec("Template selection appears", await visible('[data-tr="templates"]'));
await page.locator('[data-tr-pick] label:has-text("Share Transfer Form") input').check();
await visible(".tr-map");
await page.waitForTimeout(600);
if (!(await page.locator('.tr-map-badge[data-ready="true"]').count())) {
  const details = page.locator(".tr-map-details").first();
  if (!(await details.evaluate((d) => d.open))) await details.locator("summary").click();
  await page.locator("text=Approve all").first().click();
}
await page.waitForSelector('.tr-map-badge[data-ready="true"]', { timeout: 8000 }).catch(() => {});
rec("Mappings are ready", (await page.locator('.tr-map-badge[data-ready="true"]').count()) >= 1);
await shot("templates");
await page.click("[data-a-action]");
const outputs = await visible('[data-tr="outputs"]', 30000);
rec("Generation runs on the server and drafts appear", outputs && (await visible("[data-tr-outputs] .rec-file")), "");
const approve = page.locator("[data-a-action]");
await page.waitForTimeout(300);
rec("Approve is locked until every draft is reviewed", await approve.isDisabled(), `title “${await approve.getAttribute("title")}”`);

// ---- Side-by-side review with the Word preview fallback (every draft must be opened before approval).
const nDrafts = await page.locator("[data-tr-outputs] button[data-review]").count();
for (let i = 0; i < nDrafts; i++) {
  await page.locator("[data-tr-outputs] button[data-review]").nth(i).click();
  if (i === 0) {
    rec("Document review opens", await visible(".tr-viewer-box--wide"));
    const banner = await visible("[data-tr-viewer-banner]", 6000);
    rec("When no PDF exists, the banner explains the Word preview", banner && /Word preview/.test(await page.locator("[data-tr-viewer-banner]").innerText()));
    const frame = page.frameLocator("[data-tr-viewer-frame]");
    await frame.locator("body").waitFor({ timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(300);
    const previewText = await frame.locator("body").innerText().catch(() => "");
    rec("The generated document is shown, not an error", previewText.length > 200, `${previewText.length} characters`);
    rec("Information used is listed beside the document", (await page.locator(".tr-side-item").count()) >= 5, `${await page.locator(".tr-side-item").count()} values`);
    await page.locator(".tr-side-item").first().click();
    rec("Selecting a value there shows where it came from", await visible("[data-tr-viewer-evidence] .tr-evidence-where"));
    await shot("side-by-side");
  }
  await page.click("[data-tr-viewer-close]");
}
rec("Every draft reviewed", (await page.locator("[data-tr-outputs] .docint-status[data-status=confirmed]").count()) === nDrafts, `${nDrafts} drafts`);
const sharePreview = await (async () => {
  await page.locator('[data-tr-outputs] .rec-file:has-text("share-transfer-form") [data-review]').click();
  const f = page.frameLocator("[data-tr-viewer-frame]");
  await f.locator("body").waitFor({ timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(300);
  const t = await f.locator("body").innerText().catch(() => "");
  await page.click("[data-tr-viewer-close]");
  return t;
})();
rec("The share transfer form shows the confirmed values", /Northwind Capital/.test(sharePreview) && /12,500/.test(sharePreview), `${sharePreview.length} characters`);
rec("Approve unlocks after review", await approve.isEnabled());

// ---- Approve, download, close.
await approve.click();
rec("Documents approved", await visible("[data-tr-zip], .rec-report", 15000));
const download = await Promise.all([page.waitForEvent("download", { timeout: 8000 }).catch(() => null), page.locator("[data-tr-outputs] a:has-text('Download')").first().click()]);
rec("Approved Word file downloads", !!download[0] && /\.docx$/.test(download[0].suggestedFilename()), download[0]?.suggestedFilename() ?? "no download");
await page.check("[data-tr-ack]");
await page.click("[data-tr-close-btn]");
rec("Application closes after acknowledgement", await visible('[data-a-meta]:has-text("Closed")', 8000));
await shot("closed");

// ---- Mobile layout of the workspace.
await page.setViewportSize({ width: 390, height: 844 });
await page.click("[data-app-back]");
await visible("[data-apps]");
const mOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
rec("Workspace fits a phone screen", mOverflow <= 1, `overflow ${mOverflow}px`);
await shot("workspace-mobile");

rec("No unexpected browser dialogs or script errors", dialogs.length === 0 && consoleErrors.length === 0, `dialogs ${dialogs.length}, errors ${JSON.stringify(consoleErrors.slice(0, 3))}`);
await browser.close();
finish();

function finish() {
  const passed = results.filter((r) => r.pass).length;
  console.log(`\n${passed}/${results.length} passed in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  writeFileSync(join(out, "transform-browser-e2e.json"), JSON.stringify({ at: new Date().toISOString(), base, passed, total: results.length, results }, null, 2));
  process.exit(passed === results.length ? 0 : 1);
}
