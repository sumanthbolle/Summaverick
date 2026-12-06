import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const file = (path: string) => readFileSync(resolve(root, path));
const text = (path: string) => file(path).toString("utf8");
const optionalText = (path: string) =>
  existsSync(resolve(root, path)) ? text(path) : "";
/** Hash of a file's bytes. */
const sha256 = (path: string) =>
  createHash("sha256").update(file(path)).digest("hex");
/** Hash of a string. */
const sha256Of = (value: string) => createHash("sha256").update(value).digest("hex");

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
  it("keeps every approved Summaverick logo file byte-for-byte unchanged (the metallic S, f502679)", () => {
    expect(sha256("public/assets/img/summaverick-logo.png")).toBe(
      "26c3771f1c2083870ae1bde046ba125eeccd7b11b44e5f1f672b59b92241d4b3",
    );
    expect(sha256("public/assets/img/summaverick-logo.webp")).toBe(
      "924dd5df81cad8b07ff314ee1ed0aa2a0c5b0d5eafc212a3edcb8a599a82e0d1",
    );
    expect(sha256("public/assets/img/summaverick-mark.png")).toBe(
      "6d14a6d71f018bea35c261c25284c9fed1f333232c63f43c1ab062dfa848e42b",
    );
    expect(sha256("public/assets/img/summaverick-mark.webp")).toBe(
      "0c2eb2f9148a4d934ef533aaefc56f4feb200179c90a251ad8083da0b84c92e2",
    );
  });
});

describe("corporate content", () => {
  it("opens with the approved, immediately readable company proposition", () => {
    const home = text("public/index.html");
    // "Meet Summaverick." is the headline (glass wordmark, alternating with "Super Intelligence"); the
    // proposition is the coloured line beneath it, read as one sentence.
    expect(home).toMatch(/<h1 id="hero-title" class="hero-headline">\s*<span class="hero-headline__lead">Meet<\/span>/);
    expect(home).toContain('<span class="glassmark__base">Summaverick</span>');
    const proposition = (home.match(/<p class="hero-proposition">([\s\S]*?)<\/p>/)?.[1] ?? "").replace(/<[^>]+>/g, "");
    expect(proposition).toBe("Intelligence for everyday life and enterprise work.");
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

  it("keeps every legacy route either served or redirected", () => {
    const worker = text("src/index.ts");
    // Live product pages are still served…
    for (const route of ["/research", "/learn", "/ask-summaverick"]) expect(worker).toContain(`"${route}":`);
    // …and retired ones redirect to their permanent home (master's REDIRECTS).
    expect(worker).toContain('"/ask": "/research"');
    for (const route of ["/quiz", "/tools", "/flights", "/metals", "/upsc", "/advocate", "/signin", "/interviews", "/search"]) {
      expect(worker).toContain(`"${route}"`);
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


  it("publishes explicit robots and canonical sitemap files", () => {
    expect(optionalText("public/robots.txt")).toContain(
      "Sitemap: https://summaverick.com/sitemap.xml",
    );
    const sitemap = optionalText("public/sitemap.xml");
    expect(sitemap).toContain("https://summaverick.com/products/everyday");
    // /ask is retired (it redirects to /research); the Everyday app's pages must stay listed.
    expect(sitemap).not.toContain("https://summaverick.com/ask<");
    expect(sitemap).toContain("https://summaverick.com/everyday/privacy");
    expect(sitemap).toContain("https://summaverick.com/everyday/support");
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
    // The run itself says no external systems are contacted; the page carries no "illustrative" labels.
    expect(text("public/enterprise.html")).not.toMatch(/illustrative/i);
  });
});

describe("migrated library source", () => {
  it("keeps the exact committed post and interview snapshots", () => {
    const posts = text("scripts/data/posts.json");
    const interviews = text("scripts/data/interviews.json");

    expect(JSON.parse(posts)).toHaveLength(52);
    expect(JSON.parse(interviews)).toHaveLength(57);
    expect(sha256Of(posts)).toBe("7c4de8c1949f041e367b8786b2fabaeec6b7368b916e2b344f37deefc92ef6c1");
    expect(sha256Of(interviews)).toBe("61d36961009076a88021849668fe99c7302afe1b911cca774e1c340ff53c28b5");
  });
});

describe("Homepage public contract", () => {

  it("points every icon slot at the current mark", () => {
    for (const page of ["public/index.html", "public/research.html", "public/learn.html", "public/404.html"]) {
      const html = text(page);
      expect(html, `${page} favicon`).toContain('href="/assets/favicon.svg"');
      expect(html, `${page} apple touch icon`).toContain('href="/assets/apple-touch-icon.png"');
      expect(html, `${page} manifest`).toContain('href="/assets/site.webmanifest"');
    }
    for (const asset of [
      "public/assets/favicon.svg",
      "public/assets/favicon.ico",
      "public/assets/apple-touch-icon.png",
      "public/assets/android-chrome-192x192.png",
      "public/assets/android-chrome-512x512.png",
      "public/assets/android-chrome-maskable-512x512.png",
      "public/assets/site.webmanifest",
      "public/assets/img/summaverick-mark.png",
      "public/assets/img/summaverick-logo.png",
      "public/assets/img/summaverick-group-logo.webp",
    ]) {
      expect(existsSync(resolve(root, asset)), asset).toBe(true);
    }
    // The tab icon is the silhouette, never the wordmark composition.
    expect(text("public/assets/favicon.svg")).not.toContain("Summaverick Group");
  });

  it("ships favicon.ico at the three sizes docs/brand.md promises", () => {
    // Pillow silently drops any requested size larger than the source image,
    // so assert the directory rather than trusting the generator.
    const ico = readFileSync(resolve(root, "public/assets/favicon.ico"));
    const count = ico.readUInt16LE(4);
    const sizes = Array.from({ length: count }, (_, i) => ico[6 + 16 * i] || 256);

    expect(sizes.sort((a, b) => a - b)).toEqual([16, 32, 48]);
  });

  it("gives the maskable icon its own padded file", () => {
    const manifest = JSON.parse(text("public/assets/site.webmanifest"));
    const maskable = manifest.icons.filter((icon: { purpose?: string }) =>
      (icon.purpose ?? "").split(" ").includes("maskable"));

    expect(maskable).toHaveLength(1);
    // A launcher may clip the rounded tile to a circle, which cuts the S's
    // tails, so the maskable entry must not reuse the plain icon.
    expect(maskable[0].src).toBe("/assets/android-chrome-maskable-512x512.png");
    for (const icon of manifest.icons) {
      expect(existsSync(resolve(root, `public${icon.src}`)), icon.src).toBe(true);
    }
  });







  it("publishes the Everyday privacy policy the app links to", () => {
    // The iPhone app's Settings → Privacy opens https://summaverick.com/everyday/privacy (App Store requirement).
    const page = text("public/everyday/privacy.html");
    expect(page).toContain('<link rel="canonical" href="https://summaverick.com/everyday/privacy" />');
    for (const topic of ["Microphone", "language pack", "excluded from iCloud", "Delete everything", "7 days", "SUMMAVERICK LLP"]) {
      expect(page, topic).toContain(topic);
    }
    expect(text("public/sitemap.xml")).toContain("https://summaverick.com/everyday/privacy");
  });

  it("publishes the Everyday support page App Store Connect links to", () => {
    // App Store Connect's Support URL: https://summaverick.com/everyday/support (required for review).
    const page = text("public/everyday/support.html");
    expect(page).toContain('<link rel="canonical" href="https://summaverick.com/everyday/support" />');
    for (const topic of ["mailto:hello@summaverick.com", "6 GB", "5.5 GB", "Delete everything", "/everyday/privacy"]) {
      expect(page, topic).toContain(topic);
    }
    expect(text("public/sitemap.xml")).toContain("https://summaverick.com/everyday/support");
  });




  it("keeps entrance motion an enhancement rather than a requirement", () => {
    const css = text("public/assets/css/site.css");
    const chrome = text("public/assets/js/chrome.js");

    // The hidden pre-animation states only apply once the script has run AND
    // the visitor has not asked for reduced motion.
    expect(css).toContain(':root[data-motion="on"] [data-reveal]');
    expect(chrome).toContain('setAttribute("data-motion", "on")');
    expect(chrome).toContain('removeAttribute("data-motion")');
  });


  it("never shows a blanket verification badge on the research result", () => {
    const js = text("public/assets/js/research.js");
    expect(js).toContain("answer quality not evaluated");
    expect(js).not.toMatch(/citation\(s\).*verified/);
    expect(text("public/research.html")).not.toMatch(/\bverified\b/i);
  });

  it("renders model text without assigning HTML", () => {
    const md = text("public/assets/js/lib/markdown.js");
    const js = text("public/assets/js/research.js");
    for (const [name, src] of [["markdown.js", md], ["research.js", js]] as const) {
      expect(src, name).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|html:/);
    }
    // Only http(s) links are ever built from model text.
    expect(md).toContain("https?:\\/\\/");
  });


  it("retires /ask in favour of /research", () => {
    const worker = text("src/index.ts");
    expect(worker).toContain('"/ask": "/research"');
    expect(existsSync(resolve(root, "public/ask.html"))).toBe(false);
  });



  it("keeps every Company footer focused on the company and ways to contact it", () => {
    const url = "https://www.linkedin.com/company/summaverick/";
    expect(JSON.parse(text("brand.config.json")).linkedinHref).toBe(url);

    const articles = readdirSync(resolve(root, "public/article"))
      .filter((name) => name.endsWith(".html"))
      .map((name) => `public/article/${name}`);
    for (const page of [
      "public/research.html",
      "public/learn.html",
      "public/everyday/privacy.html",
      "public/everyday/support.html",
      ...articles,
    ]) {
      const footer = text(page).match(/<footer\b[\s\S]*?<\/footer>/)?.[0];
      const companyLinks = footer?.match(/<p class="footer-head">Company<\/p>\s*<ul>([\s\S]*?)<\/ul>/)?.[1];
      expect(companyLinks, page).toContain(`<a href="${url}" data-brand="linkedin">LinkedIn</a>`);
      expect(companyLinks?.match(/data-brand="linkedin"/g), page).toHaveLength(1);
      expect(companyLinks, page).toMatch(/href="\/company">About Summaverick<\/a>/);
      expect(companyLinks, page).toContain('href="mailto:hello@summaverick.com"');
      expect(footer, page).toMatch(/© <span data-year>\d{4}<\/span> SUMMAVERICK LLP\.<\/p>/);
      expect(footer, page).not.toMatch(/LLPIN|ADC-1832|ceo@summaverick\.com|Meet our CEO/i);
    }

    expect(text("public/ask-summaverick.html")).toContain(
      'built by <a href="https://www.linkedin.com/in/sumanthbolle/"'
    );
  });


  it("only links to homepage sections that exist", () => {
    const home = text("public/index.html");
    const ids = new Set(
      [...home.matchAll(/id="([^"]+)"/g)].map((m) => m[1] as string)
    );

    const articleSample = "public/article/ai-agents-servicenow-beginner.html";
    for (const page of ["public/index.html", "public/research.html", "public/learn.html", articleSample, "public/everyday/privacy.html", "public/everyday/support.html"]) {
      const anchors = [...text(page).matchAll(/href="\/?#([^"]+)"/g)].map(
        (m) => m[1] as string
      );
      for (const anchor of anchors) {
        expect(ids, `${page} links to #${anchor}`).toContain(anchor);
      }
    }
  });

  it("keeps every colour in the token layer", () => {
    for (const sheet of ["public/assets/css/site.css", "public/assets/css/type.css"]) {
      const css = text(sheet);
      expect(css, `${sheet} hard-codes a hex colour`).not.toMatch(/#[0-9a-f]{3,8}\b/i);
      expect(css, `${sheet} hard-codes an rgb colour`).not.toMatch(/\brgba?\(/i);
    }
  });

  it("stays monochrome — no blue anywhere in the stylesheets", () => {
    const blues = ["#0066cc", "#0058b0", "#0071e3", "#0077ed", "#0a6fd6", "#2997ff", "#55aeff", "#0a84ff", "#409cff"];
    for (const sheet of ["public/assets/css/tokens.css", "public/assets/app.css"]) {
      const css = text(sheet);
      for (const blue of blues) {
        expect(css, `${sheet} still contains ${blue}`).not.toContain(blue);
      }
    }
  });

  it("lets the visitor override the system appearance", () => {
    const tokens = text("public/assets/css/tokens.css");

    // OS default plus an explicit choice that always wins.
    expect(tokens).toContain("@media (prefers-color-scheme: dark)");
    expect(tokens).toContain(':root[data-theme="dark"]');
    expect(tokens).toContain(':root[data-theme="light"]');

    for (const page of ["public/research.html", "public/learn.html"]) {
      const html = text(page);
      expect(html, `${page} has no appearance toggle`).toContain('id="theme-toggle"');
      expect(html, `${page} flashes before paint`).toContain("sv-theme");
    }
  });

  it("keeps blog and interview routes in the shared studio library", () => {
    const chrome = text("public/assets/app.js");

    expect(chrome).toContain("brand-mark");
    expect(chrome).not.toContain("summaverick-uncontained-sum.svg");
  });

  it("ships the essay library as static pages and retires the interview pages", () => {
    // Slug scheme mirrors scripts/build-library.mjs (which itself mirrors
    // scripts/seed-content.ts): posts use uniqueId minus trailing timestamp,
    // interviews use the slugified question, -<id> breaks clashes.
    const slugify = (s: string) =>
      String(s ?? "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 80)
        .replace(/-+$/g, "");
    const used = new Set<string>();
    const unique = (base: string, id: string) => {
      let slug = base || `item-${id}`;
      if (used.has(slug)) slug = `${slug}-${id}`;
      used.add(slug);
      return slug;
    };

    const posts = JSON.parse(text("scripts/data/posts.json")) as Array<{
      id: number | string;
      uniqueId?: string;
      title: string;
    }>;
    const qas = JSON.parse(text("scripts/data/interviews.json")) as Array<{
      id: number | string;
      question: string;
    }>;
    const essaySlugs = posts.map((p) => {
      const flat = String(p.uniqueId ?? "").replace(/\//g, "-");
      return unique(flat ? flat.replace(/-\d{10,}$/, "") : slugify(p.title), String(p.id));
    });
    const interviewSlugs = qas.map((q) => unique(slugify(q.question), String(q.id)));

    expect(posts).toHaveLength(52);
    for (const slug of essaySlugs) {
      expect(existsSync(resolve(root, `public/article/${slug}.html`)), slug).toBe(true);
    }
    expect(existsSync(resolve(root, "public/interviews.html"))).toBe(false);
    const retired = text("src/retired-articles.ts");
    for (const slug of interviewSlugs) {
      expect(existsSync(resolve(root, `public/article/${slug}.html`)), slug).toBe(false);
      expect(retired, slug).toContain(`"${slug}"`);
    }

    // The listing page carries every title and needs no API to render. Titles
    // are HTML-escaped in the markup, so compare the escaped form.
    const esc = (s: string) =>
      String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    const learn = text("public/learn.html");
    expect(learn).not.toContain("/api/content");
    for (const p of posts) expect(learn, p.title).toContain(esc(p.title));

    const sitemap = text("public/sitemap.xml");
    for (const slug of essaySlugs) {
      // Slugs with & are XML-escaped in the sitemap, as the builder writes.
      expect(sitemap, slug).toContain(`/article/${slug.replace(/&/g, "&amp;")}`);
    }
    for (const slug of interviewSlugs) expect(sitemap, slug).not.toContain(`/article/${slug}<`);
    for (const page of ["/interviews", "/quiz", "/tools", "/search", "/flights", "/metals", "/upsc", "/advocate", "/signin"]) {
      expect(sitemap, page).not.toContain(`summaverick.com${page}<`);
    }
    expect(text("public/robots.txt")).toContain("Sitemap: https://summaverick.com/sitemap.xml");
  });
});

describe("corporate logos and motion", () => {
  const corporate = ["index", "products", "everyday", "enterprise", "technology", "company", "contact", "insights", "privacy", "terms"];

  it("never stretches a logo: square files get square sizes", () => {
    // summaverick-mark (128×128) and summaverick-group-logo (1024×1024) are square; the 1200×630 share card is
    // only for social previews, never shown in a page.
    for (const page of corporate) {
      const html = text(`public/${page}.html`);
      for (const img of html.match(/<img\b[^>]*summaverick-(?:mark|group-logo)\.webp[^>]*>/g) ?? []) {
        const w = img.match(/width="(\d+)"/)?.[1];
        const h = img.match(/height="(\d+)"/)?.[1];
        expect(w, `${page}: ${img}`).toBe(h);
      }
      expect(html, page).not.toMatch(/<img\b[^>]*summaverick-logo\.(?:webp|png)/);
    }
    const css = text("public/assets/css/site.css");
    expect(css).toMatch(/\.corporate-nav \.brand-logo \{ width: 34px; height: 34px;/);
    expect(css).toMatch(/\.brand-card img \{[^}]*height: auto;/);
  });

  it("types multi-colour stories on the homepage, Everyday and Enterprise heroes", () => {
    expect(text("public/index.html")).toContain("data-hello");
    for (const page of ["index", "everyday", "enterprise"]) {
      const html = text(`public/${page}.html`);
      expect(html, page).toMatch(/class="hero-story__text text-spectrum[^"]*" data-story/);
      expect(html, page).toContain('class="hero-story" aria-hidden="true"');
    }
    const story = text("public/assets/js/story.js");
    expect(story).toContain("prefers-reduced-motion: reduce");
    for (const colour of ["cyan", "rose", "lime"]) expect(story).toContain(`c: "${colour}"`);
    expect(text("public/assets/js/corporate.js")).toContain("initStory()");
  });

  it("brings every corporate page in as it is read, and rests under reduced motion", () => {
    const js = text("public/assets/js/corporate.js");
    expect(js).toContain("function tagReveals()");
    expect(js).toMatch(/function initReveals\(\) \{\n  if \(reducedMotion\(\)/);
    const css = text("public/assets/css/site.css");
    for (const name of ["corp-float", "corp-drift", "orbit-a"]) expect(css).toContain(`@keyframes ${name}`);
  });
});

describe("corporate light and dark", () => {
  const corporate = ["index", "products", "everyday", "enterprise", "technology", "company", "contact", "insights", "privacy", "terms"];

  it("follows the system appearance, lets the nav toggle override it, and applies the choice before paint", () => {
    for (const page of corporate) {
      const html = text(`public/${page}.html`);
      expect(html, page).not.toContain('data-theme="dark">');
      expect(html, page).toContain('id="theme-toggle"');
      expect(html, page).toMatch(/localStorage\.getItem\("sv-theme"\)[\s\S]*<link rel="stylesheet"/);
    }
    const js = text("public/assets/js/corporate.js");
    expect(js).toContain('const THEME_KEY = "sv-theme"');
    expect(js).toContain("initTheme();");
  });

  it("gives the corporate inks a light set, for the toggle and for the system alike", () => {
    const tokens = text("public/assets/css/tokens.css");
    const toggle = tokens.match(/:root\[data-theme="light"\] \.corporate-page \{([\s\S]*?)\}/)?.[1];
    const system = tokens.match(/:root:not\(\[data-theme="dark"\]\) \.corporate-page \{([\s\S]*?)\}/)?.[1];
    expect(toggle).toBeTruthy();
    expect(system?.replace(/\s+/g, " ").trim()).toBe(toggle?.replace(/\s+/g, " ").trim());
    for (const token of ["--corp-ink", "--corp-bg", "--c-on-ink", "--c-ink"]) expect(toggle).toContain(token);
  });
});

describe("company page", () => {
  it("presents how Summaverick works with enterprises, not internal notes about its records", () => {
    const html = text("public/company.html");
    for (const phrase of ["Legal identity", "repository", "owner verification", "not published here"]) {
      expect(html, phrase).not.toContain(phrase);
    }
    expect(html).toContain("How we work with organisations.");
    expect(html).toContain("Ways to work together.");
    for (const step of ["Discovery", "Pilot", "Production", "Continuous improvement"]) expect(html, step).toContain(step);
  });
});

describe("corporate light appearance, after sumanthbolle.com", () => {
  it("keeps the heroes, the trust band and the closing call dark on paper, and headings solid", () => {
    const tokens = text("public/assets/css/tokens.css");
    const band = ':is(.corporate-hero, .page-hero, .product-hero, .closing-cta, .trust-section)';
    expect(tokens).toContain(`:root[data-theme="light"] .corporate-page ${band} {`);
    expect(tokens).toContain(`:root:not([data-theme="dark"]) .corporate-page ${band} {`);
    expect(tokens).toContain("--grad-head: linear-gradient(180deg, #1d1d1f 0%, #1d1d1f 100%);");
  });

  it("colours the key words of each headline with the rose and lime spectrum lines", () => {
    const tokens = text("public/assets/css/tokens.css");
    expect(tokens).toContain("--grad-rose-bright: linear-gradient(90deg, #fb7185, #f472b6, #c084fc);");
    expect(tokens).toContain("--grad-lime-bright: linear-gradient(90deg, #60a5fa, #34d399, #a3e635);");
    expect(text("public/index.html")).toMatch(/<p class="hero-proposition">[^<]*<span class="grad-rose">/);
    for (const page of ["products", "everyday", "enterprise", "technology", "company", "contact"]) {
      expect(text(`public/${page}.html`), page).toMatch(/<h1\b[^>]*>[^<]*<span class="grad-(?:rose|lime)">/);
    }
  });
});

describe("plain, finished copy", () => {
  const corporate = ["index", "products", "everyday", "enterprise", "technology", "company", "contact", "insights", "privacy", "terms"];

  it("carries no eyebrow labels, numbered prefixes or illustrative tags", () => {
    for (const page of corporate) {
      const html = text(`public/${page}.html`);
      expect(html, page).not.toContain('<p class="kicker">');
      expect(html, page).not.toContain("SUMMAVERICK / INTELLIGENT SYSTEMS");
      expect(html, page).not.toMatch(/>0[1-9](?: \/ | · |<)/);
      expect(html, page).not.toMatch(/illustrative/i);
      expect(html, page).not.toContain('class="brand-caption"');
    }
  });

  it("introduces Meet Summaverick from the homepage, the nav and the footer", () => {
    const home = text("public/index.html");
    expect(home).toContain('id="meet"');
    expect(home).toContain('href="/ask-summaverick">Ask Summaverick');
    for (const page of corporate) {
      const html = text(`public/${page}.html`);
      expect(html.match(/<a href="\/ask-summaverick">Meet Summaverick<\/a>/g)?.length, page).toBeGreaterThanOrEqual(3);
    }
  });
});

describe("one header everywhere", () => {
  const primary = ["/products", "/enterprise", "/technology", "/company", "/ask-summaverick"];
  const primaryNav = (html: string) =>
    [...(html.match(/<nav class="nav-links" aria-label="Primary">([\s\S]*?)<\/nav>/)?.[1] ?? "").matchAll(/href="([^"]+)"/g)].map((m) => m[1]);

  it("gives the corporate, library, research, Everyday and 404 pages the same header", () => {
    const articles = readdirSync(resolve(root, "public/article")).filter((n) => n.endsWith(".html")).map((n) => `public/article/${n}`);
    const pages = ["index", "products", "everyday", "enterprise", "technology", "company", "contact", "insights", "privacy", "terms", "404", "research", "learn"]
      .map((p) => `public/${p}.html`)
      .concat(["public/everyday/privacy.html", "public/everyday/support.html"], articles);
    for (const page of pages) {
      const html = text(page);
      expect(html, page).toContain('<header class="nav corporate-nav" id="nav">');
      expect(primaryNav(html), page).toEqual(primary);
      expect(html, page).toContain('id="theme-toggle"');
      expect(html, page).not.toContain('id="tabbar"');
      expect(html, page).not.toMatch(/>(?:What we build|Build with us|Resources)<\/a>\s*(?:<\/nav>|<a)/);
    }
    expect(text("scripts/build-library.mjs")).toContain('<header class="nav corporate-nav" id="nav">');
  });

  it("keeps Meet Summaverick's app bar to the site links, one appearance toggle and its chat controls", () => {
    const html = text("public/ask-summaverick.html");
    expect(html).not.toContain('<html lang="en" data-theme="dark">');
    expect(html).toContain('localStorage.getItem("sv-theme")');
    expect(html).not.toMatch(/<button class="theme-btn[^"]*" type="button" data-theme=/);
    expect(html).not.toContain("data-nav-drop");
    expect(html).not.toContain("data-site-mobile-menu");
    expect(html).not.toContain('src="/assets/ask-summaverick/summaverick-logo.png"');
    expect(html).toContain('id="themeFlip"');
    for (const href of primary) expect(html, href).toContain(`href="${href}"`);
    expect(html).toContain('id="newChatBtn"');
  });

  it("draws no bottom tab bar from app.js", () => {
    const app = text("public/assets/app.js");
    expect(app).toContain("if (tabbar) tabbar.remove();");
    expect(app).not.toContain('tabbar.className = "tabbar"');
  });
});
