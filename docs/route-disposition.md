# Public route disposition

Status date: 2026-12-06. No legacy route is retired or redirected in this implementation because owner approval is required for irreversible changes.

| Current path | Destination/status | Corporate visibility | Reason |
|---|---|---|---|
| `/` | Rebuild in place | Primary | Corporate portfolio and narrative |
| `/products` | New substantive page | Primary | Product portfolio |
| `/products/everyday` | New substantive page | Products submenu | Everyday experience and truthful launch status |
| `/enterprise` | New substantive page | Primary | Enterprise systems and scoped-pilot path |
| `/technology` | New substantive page | Primary | Architecture, connectors, evaluation, trust |
| `/technology/connectors` | Use `/technology#connectors` | Technology submenu/anchor | Avoid an empty route until a fuller verified matrix exists |
| `/company` | New substantive page | Primary | Mission, vision, principles, legal identity wording |
| `/insights` | New curated gateway | Footer | Separates corporate insights from the broader learning library |
| `/contact` | New substantive page | Primary CTA | Verified email paths; no fake form |
| `/privacy` | New conservative legal page | Footer | Privacy disclosure without invented registration details |
| `/terms` | New conservative legal page | Footer | Terms without unsupported legal claims |
| `/ask`, `/ask-summaverick` | Preserve | Hidden from corporate navigation; `noindex` | Experimental ServiceNow research agent |
| `/research` | Preserve | Hidden from corporate navigation; `noindex` | Overlapping ServiceNow research interface |
| `/learn` | Preserve | Reachable from `/insights`; not primary corporate nav | Existing content library |
| `/interviews` | Preserve | Legacy/library only | Existing interview bank |
| `/article/:slug` | Preserve | Linked from library/insights | Existing inbound links and article bodies |
| `/quiz` | Preserve | Legacy/tools only | Existing functionality |
| `/search` | Preserve | Library/tools only | Existing search |
| `/tools` | Preserve | Legacy/tools only | Existing tool directory |
| `/flights` | Preserve | Legacy/tools only | Existing SkyFare functionality |
| `/metals` | Preserve | Legacy/tools only | Existing market tool |
| `/upsc` | Preserve | Legacy/tools only | Existing evidence-gated feed |
| `/advocate` | Preserve | Legacy/demo only | Existing demonstration and API |
| `/signin` | Preserve | Legacy/application only | Existing authentication |
| `/404.html` | Preserve and restyle only if needed | Automatic | Static-asset 404 behavior |
| `/admin/*`, `/api/admin/*` | Preserve | Never public navigation | Cloudflare Access plus application checks |
| `/api/*` | Preserve unchanged except smoke checks | Not navigational | Existing app/auth/content/research contracts |

## Redirect and deletion policy

- No 301/410 is added in this pass.
- No API, database, R2, auth, or application route is removed.
- Sitemap includes only canonical corporate pages and `/insights`; experiments, tools, auth, admin, search, and dynamic application pages are excluded.
- `noindex` is discovery control only, not security.

