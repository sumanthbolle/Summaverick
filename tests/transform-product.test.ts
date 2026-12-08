/** Static contract for the public Transform page and the authenticated workspace's front end. */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(__dirname, "..");
const text = (p: string) => readFileSync(resolve(root, p), "utf8");

describe("public Transform product page", () => {
  const html = text("public/transform-product.html");
  it("is a normal, indexable Summaverick page with the shared header and canonical URL", () => {
    expect(html).toContain('<header class="nav corporate-nav" id="nav">');
    expect(html).toContain('<link rel="canonical" href="https://summaverick.com/products/transform" />');
    expect(html).not.toMatch(/name="robots"[^>]*noindex/);
    const nav = [...(html.match(/<nav class="nav-links" aria-label="Primary">([\s\S]*?)<\/nav>/)?.[1] ?? "").matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    expect(nav).toEqual(["/products", "/enterprise", "/technology", "/company", "/ask-summaverick"]);
  });
  it("holds no confidential processing: no upload control, workspace hooks or workspace script", () => {
    expect(html).not.toMatch(/type="file"|data-tr-|data-app-|transform\.js|\/api\/transform/);
  });
  it("points visitors to the authenticated workspace and the demonstration", () => {
    expect(html).toContain('href="/transform"');
    expect(html).toContain('href="/transform?demo=1"');
  });
  it("is routed, served by the Worker first, in the sitemap and linked from Products", () => {
    expect(text("src/index.ts")).toContain('"/products/transform": "/transform-product"');
    expect(text("wrangler.jsonc")).toContain('"/products/transform"');
    expect(text("public/sitemap.xml")).toContain("https://summaverick.com/products/transform");
    expect(text("public/products.html")).toContain('href="/products/transform"');
  });
  it("keeps the confidential workspace at /transform, unindexed", () => {
    expect(text("src/index.ts")).toContain('"/transform": "/transform-app"');
    expect(text("public/transform-app.html")).toMatch(/name="robots" content="noindex, nofollow"/);
  });
});

describe("Transform workspace front end", () => {
  const js = text("public/assets/js/transform.js");
  const page = text("public/transform-app.html");
  it("creates applications without browser prompts and never triggers execution from the browser", () => {
    expect(js).not.toMatch(/\bprompt\(/);
    expect(js).not.toContain("/process");
  });
  it("persists the intelligence toggle through the API", () => {
    expect(js).toContain("/options");
    expect(page).toContain("data-tr-model");
  });
  it("accepts Excel workbooks and offers worksheet choice", () => {
    expect(page).toMatch(/accept="[^"]*\.xlsx/);
    expect(js).toContain("Worksheets to read");
  });
  it("offers source evidence, side-by-side review and the Word preview fallback", () => {
    expect(page).toContain("data-tr-evidence");
    expect(page).toContain("data-tr-viewer-side");
    expect(js).toContain("/preview");
  });
});
