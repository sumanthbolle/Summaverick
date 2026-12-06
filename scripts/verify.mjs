/**
 * Post-deploy smoke checks (T11). Run against a base URL:
 *
 *   node scripts/verify.mjs https://summaverick.com
 *   node scripts/verify.mjs --core https://summaverick.com   # Worker + pages only
 *   node scripts/verify.mjs            # defaults to $VERIFY_BASE or localhost:8787
 *
 * `--core` is what GitHub Actions requires after wrangler deploy: the product
 * HTML and APIs that do not need a seeded D1. Full catalog checks stay the
 * default for local/post-seed verification.
 */
const argv = process.argv.slice(2).filter((a) => a !== "--");
const CORE = argv.includes("--core");
const BASE =
  argv.find((a) => !a.startsWith("--")) ||
  process.env.VERIFY_BASE ||
  "http://127.0.0.1:8787";

async function getJson(path) {
  const res = await fetch(BASE + path, { headers: { accept: "application/json" } });
  let body = null;
  try {
    body = await res.json();
  } catch {
    /* leave null */
  }
  return { status: res.status, body };
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const corporatePages = [
  ["/products", "Products — Summaverick"],
  ["/products/everyday", "Everyday — Personal intelligence by Summaverick"],
  ["/enterprise", "Enterprise intelligence — Summaverick"],
  ["/technology", "Technology — Summaverick"],
  ["/company", "Company — Summaverick"],
  ["/contact", "Contact — Summaverick"],
  ["/insights", "Insights — Summaverick"],
  ["/privacy", "Privacy — Summaverick"],
  ["/terms", "Terms — Summaverick"],
];

const coreChecks = [
  {
    name: "Meet Summaverick page and same-origin chat",
    run: async () => {
      const res = await fetch(BASE + "/ask-summaverick?q=hello");
      assert(res.status === 200, `assistant status ${res.status}`);
      assert(new URL(res.url).pathname === "/ask-summaverick", "assistant redirected away");
      const html = await res.text();
      assert(html.includes("<title>Meet Summaverick"), "assistant title missing");
      assert(html.includes("'/api/ask-summaverick'"), "assistant does not use this origin");
      const invalid = await fetch(BASE + "/api/ask-summaverick", {
        method: "POST", headers: { "content-type": "application/json" }, body: "{}",
      });
      assert(invalid.status === 400, `invalid chat should be 400, got ${invalid.status}`);
    },
  },
  {
    name: "home page is the corporate AI site",
    run: async () => {
      const res = await fetch(BASE + "/");
      assert(res.status === 200, `home status ${res.status}`);
      const text = await res.text();
      assert(text.includes("<html"), "home not HTML");
      assert(/summaverick/i.test(text), "home missing brand");
      assert(
        !/coming online/i.test(text),
        "home is still the placeholder stub, not the product site"
      );
      assert(
        text.replace(/<span class="grad-(?:rose|lime)">|<\/span>/g, "").includes("Intelligence for everyday life and enterprise work."),
        "home missing approved corporate headline"
      );
      assert(text.includes('href="/products"'), "home missing products path");
      assert(text.includes('href="/enterprise"'), "home missing enterprise path");
    },
  },
  {
    name: "corporate routes have unique HTML documents",
    run: async () => {
      for (const [path, title] of corporatePages) {
        const res = await fetch(BASE + path);
        assert(res.status === 200, `${path} status ${res.status}`);
        const text = await res.text();
        assert(text.includes(`<title>${title}</title>`), `${path} title mismatch`);
        assert((text.match(/<h1\b/g) ?? []).length === 1, `${path} should have one h1`);
        assert(text.includes(`https://summaverick.com${path}`), `${path} canonical missing`);
      }
    },
  },
  {
    name: "discovery files expose only canonical corporate routes",
    run: async () => {
      const [robotsRes, sitemapRes] = await Promise.all([
        fetch(BASE + "/robots.txt"),
        fetch(BASE + "/sitemap.xml"),
      ]);
      assert(robotsRes.status === 200, `robots status ${robotsRes.status}`);
      assert(sitemapRes.status === 200, `sitemap status ${sitemapRes.status}`);
      const robots = await robotsRes.text();
      const sitemap = await sitemapRes.text();
      assert(robots.includes("https://summaverick.com/sitemap.xml"), "robots sitemap missing");
      // /ask is retired (it redirects to /research); /research and /ask-summaverick are live products and listed.
      assert(!sitemap.includes("summaverick.com/ask<"), "sitemap includes the retired /ask");
      assert(sitemap.includes("summaverick.com/everyday/privacy"), "sitemap missing the Everyday privacy policy");
    },
  },
  {
    name: "health ok",
    run: async () => {
      const { status, body } = await getJson("/api/health");
      assert(status === 200, `health status ${status}`);
      assert(body?.ok === true, "health ok !== true");
    },
  },
  {
    name: "retired side projects redirect instead of serving",
    run: async () => {
      for (const [path, to] of [["/quiz", "/"], ["/upsc", "/"], ["/flights", "/"], ["/interviews", "/learn"]]) {
        const res = await fetch(BASE + path, { redirect: "manual" });
        assert(res.status === 301, `${path} status ${res.status}`);
        assert(new URL(res.headers.get("location") ?? "", BASE).pathname === to, `${path} redirects to ${res.headers.get("location")}`);
      }
    },
  },
];

const catalogChecks = [
  {
    name: "health db ok",
    run: async () => {
      const { status, body } = await getJson("/api/health");
      assert(status === 200, `health status ${status}`);
      assert(body?.db === "ok", `db not ok: ${body?.db}`);
    },
  },
  {
    name: "content feed returns posts",
    run: async () => {
      const { status, body } = await getJson("/api/content");
      assert(status === 200, `content status ${status}`);
      assert((body?.items ?? []).length > 0, "no post items");
    },
  },
];

const checks = CORE ? coreChecks : [...coreChecks, ...catalogChecks];

async function main() {
  console.log(`verify against ${BASE}${CORE ? " (core)" : ""}`);
  let failed = 0;
  for (const c of checks) {
    try {
      await c.run();
      console.log(`  ✓ ${c.name}`);
    } catch (e) {
      failed++;
      console.error(`  ✗ ${c.name}: ${e.message}`);
    }
  }
  if (failed > 0) {
    console.error(`${failed} check(s) failed`);
    process.exit(1);
  }
  console.log("all smoke checks passed");
}

main();
