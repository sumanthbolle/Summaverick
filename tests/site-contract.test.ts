import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const file = (path: string) => readFileSync(resolve(root, path));
const text = (path: string) => file(path).toString("utf8");
const optionalText = (path: string) =>
  existsSync(resolve(root, path)) ? text(path) : "";
const sha256 = (path: string) =>
  createHash("sha256").update(file(path)).digest("hex");

const corporatePages = [
  ["/products", "public/products.html"],
  ["/products/everyday", "public/everyday.html"],
  ["/enterprise", "public/enterprise.html"],
  ["/technology", "public/technology.html"],
  ["/company", "public/company.html"],
  ["/contact", "public/contact.html"],
  ["/insights", "public/insights.html"],
  ["/privacy", "public/privacy.html"],
  ["/terms", "public/terms.html"],
] as const;

describe("brand lock", () => {
  it("keeps every approved Summaverick logo file byte-for-byte unchanged", () => {
    expect(sha256("public/assets/img/summaverick-logo.png")).toBe(
      "011c8fc173df283f480a2cbfa9800ad351b53074e33e3fb999e6ce117175657c",
    );
    expect(sha256("public/assets/img/summaverick-logo.webp")).toBe(
      "a495dadde71deb7476541f43e7806906cfa026bd79c80b95a77f8c841500db8c",
    );
    expect(sha256("public/assets/img/summaverick-mark.png")).toBe(
      "74ac92a4b90b9b99eb6cfb8f79329ae78398d21188ebab79f275e17522620455",
    );
    expect(sha256("public/assets/img/summaverick-mark.webp")).toBe(
      "11c73c4271784569afa5ca1ebcb91aee5ca02116594eaa4378af58481e437c4a",
    );
  });
});

describe("corporate content", () => {
  it("opens with the approved, immediately readable company proposition", () => {
    const home = text("public/index.html");
    expect(home).toContain("SUMMAVERICK / INTELLIGENT SYSTEMS");
    expect(home).toContain(
      "Intelligence for everyday life and enterprise work.",
    );
    expect(home).toContain(
      "We build AI products and connected systems that help people understand information, make better decisions and get meaningful work done.",
    );
    expect(home.match(/<h1\b/g) ?? []).toHaveLength(1);
    expect(home).toContain('href="/products"');
    expect(home).toContain('href="/enterprise"');
  });

  it("keeps experimental research out of the corporate header", () => {
    const home = text("public/index.html");
    const header = home.match(/<header\b[\s\S]*?<\/header>/)?.[0] ?? "";
    expect(header).toContain("Products");
    expect(header).toContain("Enterprise");
    expect(header).toContain("Technology");
    expect(header).toContain("Company");
    expect(header).not.toMatch(/href="\/(?:ask|research)"/);
  });
});

describe("corporate routes", () => {
  it.each(corporatePages)("serves %s from %s", (route, page) => {
    expect(existsSync(resolve(root, page)), `${page} should exist`).toBe(true);
    expect(text("src/index.ts")).toContain(`"${route}":`);
  });

  it("preserves every legacy application route", () => {
    const worker = text("src/index.ts");
    for (const route of [
      "/ask",
      "/quiz",
      "/research",
      "/learn",
      "/interviews",
      "/search",
      "/flights",
      "/metals",
      "/upsc",
      "/advocate",
      "/signin",
      "/tools",
    ]) {
      expect(worker).toContain(`"${route}":`);
    }
  });

  it("keeps the preserved Ask surface linked to current corporate routes", () => {
    const ask = text("public/ask.html");
    expect(ask).not.toContain('href="/#');
    expect(ask).not.toContain("same agent as the preview on the company site");
    for (const route of ["/products", "/enterprise", "/technology", "/company", "/contact"]) {
      expect(ask).toContain(`href="${route}"`);
    }
  });
});

describe("visual system", () => {
  it("exposes the approved semantic aliases and safe motion fallbacks", () => {
    const tokens = text("public/assets/css/tokens.css");
    const site = text("public/assets/css/site.css");
    for (const token of [
      "--brand-primary",
      "--brand-secondary",
      "--brand-gradient",
      "--canvas",
      "--surface",
      "--text",
      "--muted",
      "--border",
      "--focus",
      "--light-cyan",
      "--light-magenta",
      "--spectral-gradient",
      "--motion-fast",
      "--motion-reveal",
    ]) {
      expect(tokens).toContain(token);
    }
    expect(site).toContain("@media (prefers-reduced-motion: reduce)");
    expect(site).toContain("@media (max-width: 720px)");
    expect(site).toContain(".corporate-hero");
    expect(site).toContain(".architecture-flow");
    expect(site).toMatch(/\.btn[\s\S]*?min-height:\s*44px/);
    expect(site).toContain(":focus-visible");
    expect(site).toContain(".motion-ready [data-reveal]");
    expect(site).toMatch(
      /@media \(max-width: 720px\)[\s\S]*?\.architecture-flow[\s\S]*?grid-template-columns:\s*1fr/,
    );
  });

  it("keeps mobile corporate navigation usable without JavaScript", () => {
    const pages = ["public/index.html", ...corporatePages.map(([, page]) => page)];
    for (const page of pages) {
      expect(text(page), page).toContain(
        '<noscript><link rel="stylesheet" href="/assets/css/no-script.css" /></noscript>',
      );
    }
    const fallback = optionalText("public/assets/css/no-script.css");
    expect(fallback).toMatch(
      /@media \(max-width: 860px\)[\s\S]*?\.corporate-nav \.nav-links\s*\{[\s\S]*?display:\s*flex/,
    );
    expect(fallback).toMatch(/\.corporate-nav \.nav-cta[\s\S]*?display:\s*inline-flex/);
    expect(fallback).toContain(".corporate-page main");
  });

  it("uses approved public status language and records the complete brand hash", () => {
    expect(text("public/everyday.html")).not.toContain(">To verify<");
    expect(text("docs/brand-audit.md")).toContain(
      "11c73c4271784569afa5ca1ebcb91aee5ca02116594eaa4378af58481e437c4a",
    );
  });
});

describe("metadata and discovery controls", () => {
  it("publishes unique canonical and social metadata for each corporate page", () => {
    const pages = [["/", "public/index.html"], ...corporatePages] as const;
    const titles = new Set<string>();
    const descriptions = new Set<string>();
    for (const [route, page] of pages) {
      const html = text(page);
      const title = html.match(/<title>([^<]+)<\/title>/)?.[1];
      const description = html.match(
        /<meta\s+name="description"\s+content="([^"]+)"/,
      )?.[1];
      const canonical = html.match(
        /<link\s+rel="canonical"\s+href="([^"]+)"/,
      )?.[1];
      expect(title, `${page} title`).toBeTruthy();
      expect(description, `${page} description`).toBeTruthy();
      expect(canonical, `${page} canonical`).toBe(
        `https://summaverick.com${route === "/" ? "/" : route}`,
      );
      expect(html, `${page} Open Graph title`).toContain('property="og:title"');
      expect(html, `${page} Open Graph description`).toContain(
        'property="og:description"',
      );
      expect(html, `${page} Open Graph URL`).toContain('property="og:url"');
      expect(html, `${page} Twitter card`).toContain('name="twitter:card"');
      titles.add(title!);
      descriptions.add(description!);
    }
    expect(titles.size).toBe(pages.length);
    expect(descriptions.size).toBe(pages.length);
  });

  it("publishes one conservative Organization schema on the homepage", () => {
    const home = text("public/index.html");
    const scripts = [
      ...home.matchAll(
        /<script\s+type="application\/ld\+json">([\s\S]*?)<\/script>/g,
      ),
    ];
    expect(scripts).toHaveLength(1);
    const schema = JSON.parse(scripts[0]?.[1] ?? "{}");
    expect(schema).toMatchObject({
      "@context": "https://schema.org",
      "@type": "Organization",
      name: "Summaverick",
      url: "https://summaverick.com/",
      email: "hello@summaverick.com",
    });
    expect(schema).not.toHaveProperty("review");
    expect(schema).not.toHaveProperty("aggregateRating");
    expect(home).not.toContain('"@type":"SoftwareApplication"');
    for (const [, page] of corporatePages) {
      expect(text(page)).not.toContain('type="application/ld+json"');
    }
  });

  it("keeps experimental agents out of search indexing", () => {
    for (const page of ["public/ask.html", "public/research.html"]) {
      expect(text(page)).toMatch(
        /<meta\s+name="robots"\s+content="noindex,\s*nofollow"/,
      );
    }
  });

  it("publishes explicit robots and canonical sitemap files", () => {
    expect(optionalText("public/robots.txt")).toContain(
      "Sitemap: https://summaverick.com/sitemap.xml",
    );
    const sitemap = optionalText("public/sitemap.xml");
    expect(sitemap).toContain("https://summaverick.com/products/everyday");
    expect(sitemap).not.toContain("https://summaverick.com/ask");
    expect(sitemap).not.toContain("https://summaverick.com/research");
  });
});

describe("motion safety", () => {
  it("ships local progressive-enhancement modules without a CDN dependency", () => {
    expect(existsSync(resolve(root, "public/assets/js/corporate.js"))).toBe(true);
    expect(existsSync(resolve(root, "public/assets/js/hero-scene.js"))).toBe(true);
    expect(
      existsSync(resolve(root, "public/assets/vendor/three.module.min.js")),
    ).toBe(true);
    expect(text("public/index.html")).not.toMatch(
      /(?:cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com)/,
    );
  });

  it("keeps the approved static hero available before decorative WebGL", () => {
    const home = text("public/index.html");
    expect(home.indexOf("summaverick-logo.webp")).toBeLessThan(
      home.indexOf('id="brand-canvas"'),
    );
    expect(home).toMatch(/<canvas[^>]+id="brand-canvas"[^>]+aria-hidden="true"/);
    expect(home).toContain('data-motion-toggle');
  });

  it("bypasses or pauses motion for user, device, and lifecycle signals", () => {
    const corporate = optionalText("public/assets/js/corporate.js");
    const scene = optionalText("public/assets/js/hero-scene.js");
    expect(corporate).toContain("prefers-reduced-motion");
    expect(corporate).toContain("saveData");
    expect(corporate).toContain("IntersectionObserver");
    expect(scene).toContain("visibilitychange");
    expect(scene).toContain("webglcontextlost");
    expect(scene).toMatch(/Math\.min\([^\n]+1\.5/);
    expect(scene).toContain("cancelAnimationFrame");
    expect(scene).toContain("renderer.dispose()");
    expect(scene).toContain("ACESFilmicToneMapping");
    expect(scene).toContain("SRGBColorSpace");
  });
});

describe("interaction safety", () => {
  it("runs an explicit, truthful and repeatable illustrative workflow", () => {
    const corporate = optionalText("public/assets/js/corporate.js");
    for (const signal of [
      "data-agent-run",
      "data-agent-status",
      "is-active",
      "is-complete",
      "No external systems are contacted",
    ]) {
      expect(corporate).toContain(signal);
    }
    expect(text("public/enterprise.html")).toContain(
      "This sample scenario is illustrative and uses no live system or customer data.",
    );
  });
});
