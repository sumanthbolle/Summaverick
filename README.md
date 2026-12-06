# Summaverick

Corporate website and preserved product-tools platform for **summaverick.com**.
The public corporate surface presents Summaverick as an AI products and
intelligent-systems company spanning personal intelligence, enterprise agentic
systems, connected data and AI engineering. The same Cloudflare **Worker with
Static Assets** continues to serve the existing quiz, library, tools and
research routes, backed by **D1**, **R2** and **KV**.

One origin serves both the HTML and the API, so there is **no CORS** and no
`ALLOWED_ORIGIN` secret. Correct quiz answers are graded server-side and never
shipped to the browser.

> The corporate website and the personal brand are separate surfaces. The
> cinematic interaction language is adapted from `sumanthbolle.com`, while the
> Summaverick logo, colours and Geist typography remain unchanged.

## Stack

| Concern | Choice |
|---|---|
| Hosting | Worker + Static Assets (not Pages) |
| Database | D1 (primary region APAC) |
| Blobs | R2 (`summaverick-content`) |
| Hot config | KV (`CONFIG`) |
| Feed caching | Cache API (trending/servicenow/metals) |
| Auth | Passkeys (WebAuthn) + email magic-link; admin behind Cloudflare Access |
| Language | TypeScript |
| Package manager | pnpm |

## Layout

```
src/
  index.ts         router entry (API + assets, session, cron dispatch)
  routes/          auth, quiz, content, tools, upsc, admin, research
  db/
    schema.ts      row types mirroring migrations
    queries.ts     the ONLY place raw SQL lives
  domain/          pure logic ported from the old api/*.js (no IO)
  lib/             session, webauthn, crypto, ratelimit, cors(=same-origin), json, backup, retention
migrations/        0001_init, 0002_content, 0003_upsc, 0004_metals
scripts/           seed-quiz, seed-content, export-backup, verify (+ _util)
public/            static assets served by the Worker (full site UI)

tests/             vitest unit tests
```

**Hard rule:** no raw SQL outside `src/db/queries.ts`. **Timestamps** are Unix
epoch **milliseconds** as INTEGER, everywhere.

## Local development

```bash
pnpm install
cp .dev.vars.example .dev.vars        # fill in secrets as needed
pnpm run migrate:local                # apply migrations to local D1
pnpm run seed:quiz:local              # 1318 questions -> local D1
pnpm run seed:content:local           # posts+interviews -> local D1 + R2
pnpm run dev                          # wrangler dev (http://localhost:8787)
pnpm run typecheck && pnpm run test
```

> On networks with an outbound proxy, run wrangler with `NO_PROXY=localhost,127.0.0.1`
> so its internal loopback fetches aren't intercepted.

## Site

Pretty URLs (also served as `*.html`):

| Path | Product |
|---|---|
| `/` | Corporate home — AI products and intelligent systems |
| `/products` · `/products/everyday` | Product portfolio and Everyday direction |
| `/enterprise` | Governed enterprise intelligence systems |
| `/technology` · `/technology/connectors` | Architecture and illustrative connectors |
| `/company` · `/contact` · `/insights` | Company, enquiries and published thinking |
| `/privacy` · `/terms` | Corporate legal information |
| `/ask` | Research agent (full page) |
| `/quiz` | ServiceNow quiz |
| `/learn` · `/interviews` · `/article/:slug` | Library |
| `/research` | ServiceNow research agent |
| `/flights` | SkyFare |
| `/metals` | Gold & silver |
| `/upsc` | Evidence-gated UPSC feed |
| `/advocate` | Customer-advocacy live demo (Worker SSE) |
| `/signin` | Passkeys + magic link |
| `/search` | Full-text search |

The Python advocacy MVP in `summaverick/` still runs offline (`bash scripts/demo.sh`). The live site streams the same loop from `POST/GET /api/advocate/demo`.

`/ask` and `/research` remain operational but are intentionally absent from the
corporate navigation and marked `noindex, nofollow` pending an owner decision on
their long-term route disposition.

## First-time cloud setup

See **RUNBOOK.md** — it lists the human prerequisites (zone, D1/KV/R2 creation,
secrets, Cloudflare Access) and the exact commands, then the remote Definition-of-Done
checks for every task.

## Secrets (via `wrangler secret put`)

`PERPLEXITY_API_KEY`, `UPSC_PUBLISH_TOKEN`, `SESSION_SECRET`,
`AMADEUS_CLIENT_ID`, `AMADEUS_CLIENT_SECRET`, `RESEND_API_KEY`.
Never commit `.dev.vars`.
