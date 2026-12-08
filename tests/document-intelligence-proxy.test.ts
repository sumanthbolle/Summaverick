/*
 * The deployed site has no document upload API, and the workspace page stays
 * out of search and navigation (Document Intelligence live demo).
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { documentIntelligence } from "../src/routes/document-intelligence";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

describe("public site", () => {
  it("answers 'local demo only' when the proxy is not configured (the deployed site)", async () => {
    const res = await documentIntelligence(new Request("https://summaverick.com/api/document-intelligence/status"), {} as never);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("local_only");
  });

  it("keeps the workspace page out of search and out of the navigation", () => {
    const page = readFileSync(resolve(root, "public/document-intelligence.html"), "utf8");
    expect(page).toContain('<meta name="robots" content="noindex, nofollow" />');
    expect(page).toContain("Any document. <span class=\"grad-lime\">An intelligent template.</span>");
    const home = readFileSync(resolve(root, "public/index.html"), "utf8");
    expect(home).not.toContain("/document-intelligence");
    expect(readFileSync(resolve(root, "public/sitemap.xml"), "utf8")).not.toContain("summaverick.com/document-intelligence<");
  });
});
