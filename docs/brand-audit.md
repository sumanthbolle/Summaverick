# Summaverick brand audit

Audit date: 2026-12-06 (before implementation)

## Authoritative visual assets

The repository assets below are the only approved Summaverick brand artwork for this implementation. They will be referenced directly and must not be redrawn, recoloured, cropped into a new mark, or have their proportions/fills altered.

| Asset | Native size | SHA-256 |
|---|---:|---|
| `public/assets/img/summaverick-logo.png` | 1200 x 673 | `011c8fc173df283f480a2cbfa9800ad351b53074e33e3fb999e6ce117175657c` |
| `public/assets/img/summaverick-logo.webp` | 1200 x 673 | `a495dadde71deb7476541f43e7806906cfa026bd79c80b95a77f8c841500db8c` |
| `public/assets/img/summaverick-mark.png` | 360 x 202 | `74ac92a4b90b9b99eb6cfb8f79329ae78398d21188ebab79f275e17522620455` |
| `public/assets/img/summaverick-mark.webp` | 360 x 202 | `11c73c4271784569afa5ca1ebcb91aee5ca02116594eaa4378af58481e437c4a` |
| `public/assets/favicon.svg` | vector, 32 x 32 viewBox | `7188da448954fec757695e46e7a6ccd8e67620376d395fb036ac1fdc01f79932` |
| `public/assets/apple-touch-icon.png` | 180 x 180 | `a4fb669afe2f749e06474a9fda86038c9b5e04f16d88ef870d7211c2d32d2d5d` |
| `public/assets/android-chrome-192x192.png` | 192 x 192 | `05627666f0f7768e9c9b7e3b8864bf80883f7a789f5c931236546223e1d25c63` |
| `public/assets/android-chrome-512x512.png` | 512 x 512 | `0ac10cbb4082267ab52c2dcf5cd9c7ec55de762bac6e9982d6f7dab242a53d65` |

Note: the `summaverick-mark` bitmap includes the complete wordmark within the glass-arrow artwork; it is not a geometry-only symbol. The hero therefore uses this unchanged image as the focal brand layer, with lighting behind/around it.

## Existing typography

- Primary/UI: `Geist Variable`, locally served from `public/assets/fonts/geist-latin.woff2`.
- Technical/data: `Geist Mono Variable`, locally served from `public/assets/fonts/geist-mono-latin.woff2`.
- Existing fluid type scale: `--step--1` through `--step-5`; body resolves to about 16-18px.
- This implementation retains the same font files, roles, and overall scale.

## Existing material and colour identity

The current source of truth is `public/assets/css/tokens.css`:

- Light canvas/surface/text: `#fbfbfd`, `#ffffff`, `#16161c`.
- Dark canvas/surface/text: `#0a0a0d`, `#131319`, `#f4f4f7`.
- Ink masthead/footer: `#0d0d11`, `#17171c`, `#f4f4f7`.
- Accent remains monochrome (`#1b1b20` on light and `#f4f4f7` on dark).
- Existing brand artwork itself contains blue/cyan, red/magenta, violet, silver/white, and deep ink glass effects. Atmospheric cyan/magenta tokens may illuminate surrounding surfaces but do not replace the artwork.

## Locked use rules

1. Use the original logo/wordmark image in the header, hero, and footer; do not invent an `S`, sigma, arrow, or other replacement.
2. Preserve bitmap aspect ratio and avoid CSS filters, hue rotation, blend modes that recolour it, or masks that change the silhouette.
3. Use spectral colour as reflected light, a small amount of gradient typography, and one architecture flow—not on every card or button.
4. Keep Geist and the existing light/dark neutral system. New semantic tokens alias or extend the current values rather than creating a parallel brand system.
5. The canvas is decorative and always sits behind a static approved image; screen readers receive one concise brand label only.
6. Baseline screenshots are stored under `artifacts/website-handover/before/` for comparison.
