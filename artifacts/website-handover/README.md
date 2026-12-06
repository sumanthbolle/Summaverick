# Summaverick website handover evidence

This evidence set records the pre-implementation baseline and the locally verified corporate experience. It was captured on 6 December 2026 against `http://127.0.0.1:8787`. No production deployment was performed.

## Visual comparison

The `before/` directory contains the original local site at four requested viewport sizes, the live Summaverick homepage at 390 and 1440 pixels, and the SumanthBolle.com visual reference at 390 and 1440 pixels. The original capture tool included its scrollbar allowance in two local baseline images, so `local-current-390.png` is 405 pixels wide and `local-current-1024.png` is 1044 pixels wide; their filenames retain the requested viewport names. The final evidence below uses exact output widths.

The `after/` directory contains full-page captures of the implemented homepage at the same four implementation widths, plus explicit evidence for keyboard focus and reduced-motion rendering:

- `home-390-full.png`
- `home-768-full.png`
- `home-1024-full.png`
- `home-1440-full.png`
- `keyboard-menu-focus-390.png`
- `no-javascript-navigation-390.png`
- `reduced-motion-1024.png`

## Screen recordings

- `recordings/desktop-corporate-flow.webm` — 14.88 seconds; landing, scroll story, Everyday, agent scenario, architecture, and motion control.
- `recordings/mobile-corporate-flow.webm` — 7.80 seconds; keyboard-operated menu, product story, enterprise content, and mobile architecture.
- `recordings/reduced-motion-flow.webm` — 4.40 seconds; static-logo and non-animated reduced-motion journey.

## Performance results

Lighthouse was run locally against the final implementation. These are reproducible lab measurements, not production field data or real-user monitoring.

| Profile | Performance | Accessibility | Best practices | SEO | FCP | LCP | TBT | CLS | Speed Index |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Mobile | 100 | 100 | 100 | 100 | 1,058 ms | 1,583 ms | 0 ms | 0 | 1,058 ms |
| Desktop | 100 | 100 | 100 | 100 | 246 ms | 366 ms | 0 ms | 0 | 312 ms |

Raw reports are in `performance/lighthouse-mobile.json` and `performance/lighthouse-desktop.json`.

## Browser and resilience checks

`performance/browser-qa.json` records the automated browser run:

- No horizontal overflow and exactly one H1 at 390, 768, 1024, and 1440 pixels.
- No horizontal overflow and exactly one H1 on all ten corporate routes at 320 pixels.
- WebGL is deliberately skipped at 390 pixels and active at 768 pixels and above.
- Save-Data prevents the Three.js module from loading while retaining the static brand and content.
- Forced WebGL context loss hides the canvas and preserves the static brand and content.
- JavaScript-disabled rendering preserves the H1, primary product CTA, static brand, four visible primary navigation links, and the contact action; the first content also clears the taller fallback header.
- Reduced-motion rendering suppresses the canvas and leaves no reveal content hidden.

## Build verification

The final verification run completed with:

- TypeScript typecheck: passed.
- Vitest: 42 of 42 tests passed.
- Wrangler production dry-run: passed; 85 assets, 922.97 KiB raw / 186.25 KiB gzip.
- Core route smoke verification: passed for the homepage, corporate routes, discovery files, health endpoint, and existing Advocate experience.
- Locked brand bitmap hashes: unchanged.

Deployment remains intentionally pending owner review and approval.
