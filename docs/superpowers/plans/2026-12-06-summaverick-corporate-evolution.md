# Summaverick Corporate Website Evolution Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reposition Summaverick as a broad AI products and intelligent-systems company through a cinematic, accessible corporate site that preserves the existing brand exactly and keeps all legacy applications operational.

**Architecture:** Keep the Cloudflare Worker, static-asset routing, API handlers, local Geist typography, and existing logo files. Add a semantic multi-page corporate surface using static HTML, shared CSS tokens/components, vanilla JavaScript, SVG diagrams, and one lazily initialized Three.js hero canvas behind the unchanged bitmap logo; retain legacy tools at their existing URLs but remove them from corporate navigation and mark experiments noindex.

**Tech Stack:** Cloudflare Workers Static Assets, TypeScript, Vitest, static HTML, CSS custom properties, vanilla ES modules, local GSAP/Lenis assets where justified, Three.js as an optional local progressive enhancement, Playwright CLI, Lighthouse.

**Spec:** `/Users/sumanth.bolle/Downloads/Summaverick_Website_Cursor_Handover_v2.md`

## Global Constraints

- Preserve the exact existing Summaverick logo, wordmark, colours, typography, visual identity, asset files, proportions, and fills.
- Position Summaverick across Personal Intelligence, Enterprise Intelligence, Connected Intelligence, and AI Engineering; do not lead with ServiceNow.
- Use the exact homepage section order and core copy from the handover.
- Keep `/research`, `/ask`, learning, interview, quiz, tools, and their APIs operational until the owner approves retirement; remove them from corporate navigation and mark experiments noindex where appropriate.
- Use only truthful statuses: Available, Preview, In development, Exploratory, or Illustrative; do not imply connector partnerships or shipped capabilities.
- Render the H1, summary, CTAs, unchanged logo, navigation, and all essential content without JavaScript; use motion only as progressive enhancement.
- Use one homepage WebGL canvas at most; mobile, reduced-motion, Save-Data, WebGL failure, and no-JS paths must remain complete and readable.
- Target WCAG 2.2 AA, 44px touch targets, visible keyboard focus, one H1, semantic heading order, and no duplicate accessible wordmarks.
- Target p75 LCP <=2.5s, INP <=200ms, CLS <=0.1; report lab data separately from unavailable real-user data.
- Do not deploy production; delivery stops at a verified local build and evidence package.

## Review Focus

- A visitor at 320px or 200% zoom can reach every corporate page, open/close the menu by keyboard, and never encounter horizontal overflow.
- Reduced-motion and Save-Data users see all content immediately with no pinning, continuous canvas, hidden CTA, or blank reveal target.
- WebGL initialization failure or context loss restores the static approved logo and leaves content/navigation usable.
- Legacy routes and API endpoints remain mapped and functional even though research/tutorial links leave the corporate navigation.
- Status labels never present Everyday, connectors, sample actions, or enterprise workflows as generally available when evidence is absent.

---

### Task 1: Lock brand, content, and route contracts

**Files:**
- Create: `tests/site-contract.test.ts`
- Create: `docs/brand-audit.md`
- Create: `docs/reference-audit.md`
- Create: `docs/route-disposition.md`
- Create: `docs/content-status-matrix.md`
- Modify: `tsconfig.json`

**Interfaces:**
- Consumes: `public/index.html`, `public/assets/css/tokens.css`, `public/assets/css/site.css`, `src/index.ts`, current logo assets, and the approved handover.
- Produces: file-level regression assertions and the evidence records every later task must preserve.

- [ ] **Step 1: Write failing static contracts for the approved corporate surface**

Add Vitest assertions for exact hero copy, exactly one homepage H1, required routes/pages, unchanged logo SHA-256 hashes, semantic brand token names, reduced-motion CSS, no research links in the corporate header, `noindex` on experiment pages, sitemap/robots files, and local-only motion assets.

- [ ] **Step 2: Run the contract test and verify red**

Run: `./node_modules/.bin/vitest run tests/site-contract.test.ts`

Expected: FAIL because the homepage, corporate routes, semantic tokens, and metadata artifacts are absent; existing logo hash assertions pass.

- [ ] **Step 3: Record audits without changing approved assets**

Document native dimensions, exact hashes, current token values, current route inventory, preservation/visibility decisions, source/deployed reference comparison, and conservative product/connector statuses.

- [ ] **Step 4: Keep the contract red for implementation tasks**

Run: `./node_modules/.bin/vitest run tests/site-contract.test.ts`

Expected: FAIL only on product changes assigned to Tasks 2-5; audit assertions pass.

### Task 2: Add the corporate route shell and substantive page content

**Files:**
- Modify: `src/index.ts`
- Modify: `public/index.html`
- Create: `public/products.html`
- Create: `public/everyday.html`
- Create: `public/enterprise.html`
- Create: `public/technology.html`
- Create: `public/company.html`
- Create: `public/contact.html`
- Create: `public/insights.html`
- Create: `public/privacy.html`
- Create: `public/terms.html`
- Modify: `public/ask.html`
- Modify: `public/research.html`
- Test: `tests/site-contract.test.ts`

**Interfaces:**
- Consumes: existing logo/font/favicon assets and the current Worker static-asset binding.
- Produces: `/products`, `/products/everyday`, `/enterprise`, `/technology`, `/company`, `/contact`, `/insights`, `/privacy`, and `/terms` as static, semantic, no-JS-readable pages.

- [ ] **Step 1: Add route assertions for every new page and every preserved legacy route**

Assert that each path maps to the intended static file and that legacy routes remain present.

- [ ] **Step 2: Run route assertions and verify red**

Run: `./node_modules/.bin/vitest run tests/site-contract.test.ts -t "routes"`

Expected: FAIL on the new corporate routes only.

- [ ] **Step 3: Implement route mappings and exact corporate information architecture**

Build the desktop/mobile header hierarchy `Products / Enterprise / Technology / Company / Get in touch`, the exact homepage sequence, and substantive dedicated pages. Use verified email links for enterprise enquiries and product updates instead of a fake submission form. Keep research/tools content operational but separate.

- [ ] **Step 4: Run route and content assertions**

Run: `./node_modules/.bin/vitest run tests/site-contract.test.ts -t "routes|content"`

Expected: PASS.

### Task 3: Implement the locked visual system and responsive components

**Files:**
- Modify: `public/assets/css/tokens.css`
- Modify: `public/assets/css/type.css`
- Modify: `public/assets/css/site.css`
- Modify: all corporate HTML pages from Task 2
- Test: `tests/site-contract.test.ts`

**Interfaces:**
- Consumes: existing monochrome neutral theme, Geist font files, approved glass-arrow bitmap logo, and semantic page markup.
- Produces: semantic aliases (`--brand-primary`, `--brand-secondary`, `--brand-gradient`, `--canvas`, `--surface`, `--text`, `--muted`, `--border`, `--focus`, `--light-cyan`, `--light-magenta`, `--spectral-gradient`, `--motion-fast`, `--motion-reveal`) plus reusable corporate layout, card, status, diagram, button, header, footer, and device-frame styles.

- [ ] **Step 1: Add failing assertions for semantic tokens, responsive breakpoints, focus, reduced motion, and static fallbacks**

Run: `./node_modules/.bin/vitest run tests/site-contract.test.ts -t "visual system"`

Expected: FAIL because the semantic aliases and corporate component selectors do not exist.

- [ ] **Step 2: Implement the visual system without changing brand assets**

Use the approved deep ink canvas, original logo artwork, existing Geist scale, cyan/magenta reflections sampled from the logo/reference, asymmetric editorial panels, controlled glass surfaces, and a vertical mobile architecture diagram. Avoid recolouring or tracing the mark.

- [ ] **Step 3: Validate viewport and accessibility layout rules**

Check 320, 390, 768, 1024, 1440, and 1920px; ensure no horizontal overflow, minimum 44px controls, high-contrast copy, readable line lengths, and final states under reduced motion.

- [ ] **Step 4: Run visual-system contracts**

Run: `./node_modules/.bin/vitest run tests/site-contract.test.ts -t "visual system"`

Expected: PASS.

### Task 4: Add progressive cinematic motion and meaningful interactions

**Files:**
- Create: `public/assets/js/corporate.js`
- Create: `public/assets/js/hero-scene.js`
- Create: `public/assets/vendor/three.module.min.js`
- Modify: `public/assets/js/boot.js`
- Modify: `public/assets/js/chrome.js`
- Modify: `public/index.html`
- Modify: `public/enterprise.html`
- Test: `tests/site-contract.test.ts`

**Interfaces:**
- Consumes: static hero content/logo and `initChrome()`.
- Produces: `initCorporateExperience()`, lazy `initHeroScene()`, accessible mobile menu, one user-triggered enterprise scenario, section reveals, hero pause/resume lifecycle, context-loss fallback, and reduced-motion/Save-Data bypass.

- [ ] **Step 1: Add failing motion-safety assertions**

Assert the static logo precedes the canvas, canvas is decorative, the module checks reduced motion/Save-Data/WebGL, pauses offscreen/hidden, handles context loss, caps DPR, and never hides essential content.

- [ ] **Step 2: Run motion assertions and verify red**

Run: `./node_modules/.bin/vitest run tests/site-contract.test.ts -t "motion"`

Expected: FAIL because the corporate motion module and local Three.js asset are absent.

- [ ] **Step 3: Implement the cinematic hero and scroll story**

Render a glass core, fine rings, restrained dust/ribbons, ACES lighting, and cyan/magenta/white reflections behind and around the unchanged bitmap logo. Use short entrance choreography and normal document scroll; no mandatory mobile pin and no hidden core copy. Dispose listeners, renderer, geometry, materials, and animation frames on teardown/context loss.

- [ ] **Step 4: Implement the enterprise scenario and connector flow**

Use a user-triggered `question -> evidence -> proposed action -> human approval -> sandbox execution -> audit trail` timeline clearly labelled as simulated/sample data. Keep the connector architecture readable as HTML/SVG with a text equivalent.

- [ ] **Step 5: Run motion and interaction contracts**

Run: `./node_modules/.bin/vitest run tests/site-contract.test.ts -t "motion|interaction"`

Expected: PASS.

### Task 5: Add metadata, discovery controls, and production static assets

**Files:**
- Create: `public/robots.txt`
- Create: `public/sitemap.xml`
- Modify: every corporate HTML `<head>`
- Modify: `public/ask.html`
- Modify: `public/research.html`
- Modify: `scripts/verify.mjs`
- Modify: `README.md`
- Test: `tests/site-contract.test.ts`

**Interfaces:**
- Consumes: public route list and verified corporate copy.
- Produces: unique titles/descriptions/canonicals, Organization JSON-LD limited to verified facts, sitemap of canonical corporate routes, noindex for experiments, and updated smoke checks.

- [ ] **Step 1: Add failing SEO/discovery assertions**

Assert canonical URLs, unique metadata, single Organization schema, sitemap exclusions for experiments/private routes, and `noindex, nofollow` for `/ask` and `/research`.

- [ ] **Step 2: Run SEO assertions and verify red**

Run: `./node_modules/.bin/vitest run tests/site-contract.test.ts -t "metadata"`

Expected: FAIL on the new metadata/discovery files.

- [ ] **Step 3: Implement truthful metadata and update smoke verification**

Do not add SoftwareApplication claims, reviews, registration numbers, leadership details, or partnership schema without evidence. Update the homepage smoke check to the approved corporate headline and add checks for core corporate routes.

- [ ] **Step 4: Run the complete unit/static suite**

Run: `./node_modules/.bin/vitest run`

Expected: all existing and new tests PASS.

### Task 6: Visual QA, recordings, performance evidence, and delivery report

**Files:**
- Create: `artifacts/website-handover/after/*.png`
- Create: `artifacts/website-handover/recordings/*.webm`
- Create: `artifacts/website-handover/performance/*.json`
- Create: `artifacts/website-handover/README.md`
- Create: `docs/implementation-report.md`

**Interfaces:**
- Consumes: running local Worker and the completed corporate surface.
- Produces: before/after evidence at 390/768/1024/1440px, desktop/mobile videos, keyboard/reduced-motion evidence, Lighthouse reports, test outputs, changed-file summary, known limitations, and rollback instructions.

- [ ] **Step 1: Run typecheck, tests, dry-run build, and core smoke verification**

Run: `./node_modules/.bin/tsc --noEmit && ./node_modules/.bin/vitest run && ./node_modules/.bin/wrangler deploy --dry-run && node scripts/verify.mjs --core http://127.0.0.1:8787`

Expected: all commands exit 0; catalog checks that require seeded D1 are reported separately.

- [ ] **Step 2: Capture responsive after screenshots and compare brand pixels/hashes**

Capture full-page and viewport screenshots at 390, 768, 1024, and 1440px. Confirm original logo hashes are unchanged and no asset path was substituted.

- [ ] **Step 3: Record desktop and mobile flows**

Record landing, scroll reveals, Everyday section, enterprise scenario, connector flow, menu/keyboard focus, and a reduced-motion run. Store WebM files locally.

- [ ] **Step 4: Run performance and accessibility audits**

Run Lighthouse mobile and desktop against the local production-like Worker. Record performance, accessibility, best-practices, SEO, LCP, CLS, and total blocking time; distinguish lab findings from unavailable field/RUM data.

- [ ] **Step 5: Review screenshots and remove nonessential decoration**

Inspect every required viewport, correct overflow/contrast/focus/spacing issues, re-run affected checks, and document any exception rather than claiming an unmeasured pass.

- [ ] **Step 6: Complete the implementation report without deploying**

Include route disposition, content status matrix, test outputs, evidence links, unresolved owner decisions, and rollback instructions. Production remains unchanged pending owner approval.
