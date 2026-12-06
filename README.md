# Summaverick

Corporate website for **summaverick.com**. The public corporate surface presents
Summaverick as an AI products and intelligent-systems company spanning personal
intelligence, enterprise agentic systems, connected data and AI engineering. The
same Cloudflare **Worker with Static Assets** serves the Meet Summaverick
assistant, ServiceNow research, the essay library and the Summaverick Everyday
privacy and support pages, backed by **D1**, **R2** and **KV**.

One origin serves both the HTML and the API, so there is **no CORS** and no
`ALLOWED_ORIGIN` secret.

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
| Feed caching | Cache API (trending) |
| Auth | Passkeys (WebAuthn) + email magic-link; admin behind Cloudflare Access |
| Language | TypeScript |
| Package manager | pnpm |

## Layout

```
src/
  index.ts         router entry (API + assets, session, cron dispatch)
  routes/          auth, chat, contact, content, tools (trending), upsc, admin, research
  db/
    schema.ts      row types mirroring migrations
    queries.ts     the ONLY place raw SQL lives
  domain/          pure logic ported from the old api/*.js (no IO)
  lib/             session, webauthn, crypto, ratelimit, cors(=same-origin), json, backup, retention, perplexity (the one Perplexity client)
migrations/        0001_init, 0002_content, 0003_upsc, 0004_metals
scripts/           seed-content, build-library, export-backup, verify (+ _util)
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
pnpm run seed:content:local           # posts -> local D1 + R2 (interview rows are seeded but not served)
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
| `/everyday/privacy` · `/everyday/support` | Summaverick Everyday (iPhone app) privacy policy and support — linked from the app and App Store Connect |
| `/learn` · `/article/:slug` | Essay library |
| `/ask-summaverick` | Meet Summaverick — general-purpose AI chat with citations, follow-ups, three answer depths, local chat history, and trending widgets |
| `/research` | Summaverick Research for ServiceNow — chat assistant with streamed, cited answers and follow-ups (`/ask` redirects here) |

The consumer side projects (`/quiz`, `/tools`, `/flights`, `/metals`, `/upsc`,
`/advocate`, `/signin`) redirect to `/`, and `/interviews`, `/search` and the old
interview articles redirect to `/learn` (see `src/index.ts` and
`src/retired-articles.ts`). The UPSC publishing API, admin review queue and auth
API remain for the existing publisher workflow.

The Python advocacy MVP in `summaverick/` still runs offline (`bash scripts/demo.sh`).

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
Optional: `PERPLEXITY_WIRE` (`agent` or `sonar` to pin one Perplexity API; unset tries
the Agent API and falls back to Sonar). `SESSION_SECRET` also signs research answers
for follow-up questions, so set it in production.
Never commit `.dev.vars`.

For GitHub deployment, add `PERPLEXITY_API_KEY` as an environment secret under
**Settings → Environments → production** in this repository. The deploy job
selects `production`, copies the secret to the Cloudflare `summaverick` Worker,
and checks an actual assistant response after deployment. Repository-level
Actions secrets also work. The job also needs a valid `CLOUDFLARE_API_TOKEN`
and `CLOUDFLARE_ACCOUNT_ID`; see [RUNBOOK.md](RUNBOOK.md#2-secrets). Re-run
**deploy** after saving or rotating secrets.

## Meet Summaverick

`/ask-summaverick` serves the assistant migrated from the personal website. It calls
`POST /api/ask-summaverick` and `GET /api/trending` on this origin. The existing
`PERPLEXITY_API_KEY` Worker secret powers both, through `src/lib/perplexity.ts`; no
old-domain Worker or CORS configuration is required. A missing key returns 503,
an upstream failure returns 502, and rate limits return 429. Questions are limited
to 6,000 characters (including depth/format instructions), with the last 10
conversation turns carried as context. Chat history stays in this browser on
summaverick.com; history from the personal domain is not imported. `/research`
and the legacy `/ask` redirect remain available for ServiceNow-specific research.
