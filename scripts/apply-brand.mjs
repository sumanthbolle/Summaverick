/**
 * Propagates brand.config.json into every static HTML page. Idempotent — safe
 * to run after any brand change. Run via `pnpm brand:apply` (or `pnpm brand`,
 * which rebuilds the images first).
 *
 * Across public/**.html it:
 *   1. Renders the nav/footer "S" as an <img> badge of the current mark asset.
 *   2. Points every contact call-to-action at config.contactHref (mailto),
 *      tagging it data-brand="contact" so the next email change is one line.
 *      A link's own query string (e.g. a pre-filled ?subject=) is kept.
 *   3. Points every "Meet our CEO" link (data-brand="ceo") at config.ceoHref.
 *   4. Adds or updates the LinkedIn link in Company footers and in the
 *      homepage's organization metadata.
 *
 * Page prose, layout and copy are left untouched.
 */
import { readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const cfg = JSON.parse(readFileSync(resolve(root, "brand.config.json"), "utf8"));
const publicDir = resolve(root, "public");

const mailto = cfg.contactHref;
const ceoMailto = cfg.ceoHref;
const linkedin = cfg.linkedinHref;
const markSrc = cfg.assets.markPng;
const navSize = cfg.marks.navSize;
const footerSize = cfg.marks.footerSize;

const navImg = `<img class="brand-mark" src="${markSrc}" width="${navSize}" height="${navSize}" alt="" />`;
const footerImg = `<img class="brand-mark" src="${markSrc}" width="${footerSize}" height="${footerSize}" alt="" />`;

// Any existing brand mark (inline SVG from an earlier design, or a previously
// applied <img>) — matched by the 26/28 nav size and the 30/32 footer size.
// The attribute runs are lazy so a self-closing <img ... /> ends at its own "/>".
// Greedy, the pattern reached the ">" first and read on to the next </svg>,
// deleting whatever markup lay between a logo and the next icon.
const NAV_MARK = /<(?:svg|img) class="brand-mark"[^>]*?width="2[68]"[^>]*?(?:\/>|>[\s\S]*?<\/svg>)/g;
const FOOTER_MARK = /<(?:svg|img) class="brand-mark"[^>]*?width="3[02]"[^>]*?(?:\/>|>[\s\S]*?<\/svg>)/g;

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (name.endsWith(".html")) out.push(p);
  }
  return out;
}

let filesChanged = 0;
let marks = 0;
let contacts = 0;
let ceoLinks = 0;
let linkedinLinks = 0;

for (const file of walk(publicDir)) {
  let html = readFileSync(file, "utf8");
  const before = html;

  // 1) Nav + footer mark → <img> badge of the current asset.
  html = html.replace(NAV_MARK, () => (marks++, navImg));
  html = html.replace(FOOTER_MARK, () => (marks++, footerImg));

  // 2) Contact CTAs → mailto, tagged for future one-line changes.
  html = html.replace(/href="\/?#contact"/g, `href="${mailto}" data-brand="contact"`);
  html = html.replace(
    /href="mailto:[^"?]*(\?[^"]*)?" data-brand="contact"/g,
    (_match, query = "") => `href="${mailto}${query}" data-brand="contact"`
  );
  contacts += (html.match(/data-brand="contact"/g) || []).length;

  // 3) The CEO's address, kept apart from the general contact link.
  html = html.replace(
    /href="mailto:[^"]*" data-brand="ceo"/g,
    `href="${ceoMailto}" data-brand="ceo"`
  );
  ceoLinks += (html.match(/data-brand="ceo"/g) || []).length;

  // 4) The company profile is separate from the author's LinkedIn attribution.
  html = html.replace(
    /(<li><a href="\/?#about">Company information<\/a><\/li>)(?:\s*<li><a href="[^"]*" data-brand="linkedin">LinkedIn<\/a><\/li>)?(\s*<\/ul>)/g,
    (_match, companyInfo, listEnd) => {
      linkedinLinks++;
      const newline = listEnd.match(/^\n[ \t]*/);
      const separator = newline ? `${newline[0]}  ` : "";
      return `${companyInfo}${separator}<li><a href="${linkedin}" data-brand="linkedin">LinkedIn</a></li>${listEnd}`;
    }
  );
  if (file === join(publicDir, "index.html")) {
    html = html.replace(
      /("sameAs": \[)"https:\/\/www\.linkedin\.com\/company\/[^"]*"/,
      (_match, start) => `${start}${JSON.stringify(linkedin)}`
    );
  }

  if (html !== before) {
    writeFileSync(file, html);
    filesChanged++;
  }
}

console.log(
  `apply-brand: ${filesChanged} files changed · ${marks} marks → <img> · ${contacts} contact links at ${mailto} · ${ceoLinks} CEO links at ${ceoMailto} · ${linkedinLinks} LinkedIn links at ${linkedin}`
);
