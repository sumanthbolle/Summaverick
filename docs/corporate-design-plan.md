# Corporate design plan

## Locked token direction

- **Canvas — Deep ink:** `#0a0a0d`, preserving the current dark theme and the logo artwork's ground.
- **Surface — Smoked glass:** `#131319` with the existing translucent white borders.
- **Text — Studio white:** `#f4f4f7`; **muted:** `#b6b6c2` / `#8b8b98`.
- **Brand light — Cyan:** `#33d6ff`; **rim light — magenta:** `#ff4fd8`; used around, never in place of, the unchanged logo.
- **Typography:** existing local Geist Variable for editorial/UI text and Geist Mono Variable for status, data, and labels.

## Layout

Home is a dark studio sequence with left-aligned editorial copy and calm negative space. The logo remains the visual anchor; sections alternate between asymmetric two-column stories and one continuous governed-system diagram.

```text
desktop
┌──────────────────────────────────────────────────────────────┐
│ logo       Products  Enterprise  Technology  Company   CTA  │
├──────────────────────────────────────────────────────────────┤
│ eyebrow + H1 + body + actions        unchanged logo / glass │
├─────────────────────────────┬────────────────────────────────┤
│ for individuals             │ for enterprises                │
├──────────────────────────────────────────────────────────────┤
│ Everyday copy         conceptual capture → organise → recall │
├──────────────────────────────────────────────────────────────┤
│ enterprise copy       user-triggered governed action trace   │
├──────────────────────────────────────────────────────────────┤
│ sources → connectors → context → orchestration → review      │
├──────────────────────────────────────────────────────────────┤
│ trust principles     company purpose        final action      │
└──────────────────────────────────────────────────────────────┘

mobile
┌──────────────────────────┐
│ logo              menu   │
├──────────────────────────┤
│ eyebrow                  │
│ H1                       │
│ body                     │
│ actions                  │
│ unchanged logo           │
├──────────────────────────┤
│ individuals              │
├──────────────────────────┤
│ enterprises              │
├──────────────────────────┤
│ single-column stories    │
├──────────────────────────┤
│ vertical architecture    │
└──────────────────────────┘
```

## Principles

1. **Brand is the object.** The existing logo is never reconstructed; the cinematic layer behaves like studio lighting around a physical artwork.
2. **One connected story.** Product, enterprise, data, and engineering read as a system rather than a grid of unrelated SaaS cards.
3. **Visible before motion.** No content is hidden by default. Motion adds depth and sequence only after the page is useful.
4. **Truth is part of the aesthetic.** Status labels, sample-data notices, permission checks, and human approvals are visible design elements.
5. **Restraint earns luxury.** Spectral gradients appear on selected words and paths; controls, body copy, and most surfaces stay monochrome.

## Generic-pattern review

The UI reference search suggested purple/pink AI colours, Inter, and a standard hero-features-CTA page. Those choices would create the generic SaaS result the brief rejects and would replace the existing identity. The revised plan keeps Geist and the established neutral tokens, derives atmosphere from the real logo itself, uses an asymmetric individual/enterprise split, and gives the architecture flow—not a card wall—the primary recurring visual role.
