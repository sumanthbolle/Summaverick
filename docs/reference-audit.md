# Motion and visual reference audit

Audit date: 2026-12-06 (before implementation)

## Sources inspected

- Live Summaverick homepage: `https://summaverick.com/`
- Live personal reference: `https://sumanthbolle.com/`
- Reference repository: `https://github.com/sumanthbolle/sumanthbolle.github.io`, `main` at `2d97cfca922ea6246682e37d6a8c42abb70a68c5` (latest commit during audit: `2026-12-06T04:06:58Z`).
- Local Summaverick branch: `main` at `df76724` before this implementation.

## Source/deployment comparison

The three files named in the handover still match the cited Git blob IDs exactly:

| Reference file | Current blob |
|---|---|
| `index.html` | `f64c0364db5d6fad9aee56d73bd49f7ec87d0a39` |
| `assets/css/summaverick-intro.css` | `e926fbc45956701939d7cf010f18894dc4511397` |
| `assets/js/summaverick-intro.js` | `133c5bd95a32b7f71ade61ad21abb2245a6b8433` |

The deployed personal homepage exposes the same Summaverick intro markup and GSAP/ScrollTrigger hooks as the current source. Its fetched HTML byte hash differs from the repository file because deployment/runtime markup is not byte-identical, but the inspected scene structure and referenced assets are present.

## Visual observations

### Deployed Summaverick

- Light editorial canvas with a small black header.
- Hero leads with “Meet Summaverick” and repeated decorative wordmarks.
- The narrative is dominated by RAG assistants, one-week delivery language, and ServiceNow examples.
- Large sections depend on scroll-driven appearance; a static full-page capture contains substantial blank areas.
- The contact area is visually secondary; Everyday is an announcement rather than the portfolio anchor.

### Local Summaverick before implementation

- Dark ServiceNow-first studio masthead and monochrome corporate layout.
- Header uses the approved logo image, but at a very small size.
- Headline and capability list frame the business around ServiceNow products/implementations.
- Full-page baseline captures show a severe progressive-enhancement weakness: reveal targets remain blank when the capture does not generate the expected scroll lifecycle.

### SumanthBolle.com reference

- Dark cinematic void with calm central typography and one glass core.
- Cyan/magenta/white lighting, ACES tone mapping, physical glass material, fine rings, ribbons, and restrained dust.
- Scroll-driven story changes copy/camera state; project sections use long pins and RGB gradient typography.
- Strong techniques to adapt: physical glass lighting, vignette/grain, small spectral text accents, SVG path glow, CSS fallback orb, and explicit reduced-motion final states.
- Techniques not to port: the invented glass arrow geometry, 220-280% intro pin, 600% project pins, portfolio content, CDN scripts, continuous decorative motion, and mobile pointer parallax.

## Adaptation decisions

1. Keep the approved logo as an unchanged image plane above a decorative glass/light canvas.
2. Use one short homepage hero scene; no WebGL on internal routes and no mandatory mobile pin.
3. Prefer normal document scroll plus IntersectionObserver/WAAPI section transitions; content is visible before enhancement.
4. Recast the orbital/system language as an accessible HTML/SVG architecture flow.
5. Use spectral typography only on a few words with a solid-colour fallback.
6. Pause rendering when offscreen or hidden; disable it for reduced motion, Save-Data, small screens, initialization failure, or context loss.

## Baseline evidence

Before screenshots at 390, 768, 1024, and 1440px are in `artifacts/website-handover/before/`. Live desktop/mobile captures for both public websites are included there as visual references.

