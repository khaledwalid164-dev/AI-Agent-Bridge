# Free Public APIs & Zero-Key MCP Catalog

Curated, **zero-key, HTTPS-only** public APIs and open-source/MIT MCP server patterns inspired by [`public-apis/public-apis`](https://github.com/public-apis/public-apis) (504.8K+ stars). Every wired endpoint in `src/public-apis-toolkit.mjs` requires **no API key**, enforces an exact HTTPS host allowlist, disables automatic redirects (`redirect: 'manual'`), bounds response sizes (`256 KiB`), enforces timeouts (`8s`), and redacts errors.

---

## 1. Wired Zero-Key Daily-Life APIs (`src/public-apis-toolkit.mjs`)

16 allowlisted HTTPS hosts and 16 command/alias routes wired in `PUBLIC_API_ALLOWED_HOSTS` and `PUBLIC_API_COMMANDS`:

| Command | Category | Base Host | Auth | Rate / Notes | Example |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `/weather` | Weather | `api.open-meteo.com`, `geocoding-api.open-meteo.com` | None | Free non-commercial forecasts & geocoding | `/weather Cairo` or `/weather 30.04,31.24` |
| `/fx` | Finance / FX | `api.frankfurter.dev`, `api.frankfurter.app`, `open.er-api.com` | None | ECB & open.er-api 166-currency exchange rates (incl. EGP) | `/fx 100 USD to EGP` |
| `/nasa` (`/apod`) | Space | `api.nasa.gov` | `DEMO_KEY` | Astronomy Picture of the Day (`api_key=DEMO_KEY`) | `/nasa` |
| `/paper` | Science | `api.openalex.org` | None | Scholarly papers, DOIs, citation counts | `/paper catalyst selectivity` |
| `/define` | Dictionary | `api.dictionaryapi.dev` | None | Instant English definitions & examples | `/define entropy` |
| `/holiday` | Calendar | `date.nager.at` | None | Public holidays by ISO country code & year | `/holiday EG 2026` |
| `/country` | Geography | `restcountries.com`, `api.worldbank.org` | None | Capital, region, population, currencies (World Bank fallback) | `/country Egypt` |
| `/chem` (`/pubchem`) | Chemistry | `pubchem.ncbi.nlm.nih.gov` | None | Molecular formula, MW, IUPAC & SMILES via PUG REST | `/chem aspirin` |
| `/arxiv` | Preprints | `export.arxiv.org` | None | Atom XML preprint search (linear $O(n)$ parser, zero ReDoS) | `/arxiv quantum error correction` |
| `/hn` (`/hackernews`) | Tech News | `hacker-news.firebaseio.com` | None | Hacker News Top 5 stories (bounded subrequests) | `/hn` |
| `/wiki` (`/wikipedia`) | Encyclopedic | `en.wikipedia.org`, `ar.wikipedia.org` | None | Concise REST v1 EN/AR topic summaries | `/wiki Cairo` |
| `/time` | Clock | Pure `Intl.DateTimeFormat` | None | **0 network calls** — Cairo, UTC, Riyadh, London, New York, Tokyo | `/time` |

---

## 2. Additional Verified Zero-Key Public APIs (Expansion Candidates)

> Note: Not allowlisted in `PUBLIC_API_ALLOWED_HOSTS` until wired and tested with SSRF + mocked-fetch unit tests.

| Category | API | Base URL | Auth | Best For |
| :--- | :--- | :--- | :--- | :--- |
| Books / Literature | Open Library | `https://openlibrary.org/search.json` | None | ISBN, book metadata, reading lists |
| Biomedical | PubMed E-utilities | `https://eutils.ncbi.nlm.nih.gov` | None | Peer-reviewed medical abstracts (low RPS without key) |
| Earthquakes | USGS GeoJSON | `https://earthquake.usgs.gov/earthquakes/feed/v1.0` | None | Real-time seismic feeds |
| Air Quality | Open-Meteo Air Quality | `https://air-quality-api.open-meteo.com` | None | PM2.5, PM10, AQI forecasts |
| Programming / Packages | npm Registry / PyPI JSON | `https://registry.npmjs.org` / `https://pypi.org/pypi` | None | Package version & metadata checks |
| Geocoding | Nominatim (OSM) | `https://nominatim.openstreetmap.org` | None | Reverse geocoding (strict 1 req/s + User-Agent) |
| Crypto Spot | CoinGecko Public | `https://api.coingecko.com/api/v3` | None | Basic public price lookup (rate-limited) |

---

## 3. Free / MIT-Friendly MCP Server Patterns

For coding harnesses and agent routers that speak Model Context Protocol (MCP):

| Pattern | License | Key Needed? | Safety Note |
| :--- | :--- | :--- | :--- |
| `public-apis-toolkit` (this repo) | MIT | No | Exact host allowlist + `redirect: 'manual'` + `256 KiB` cap |
| Filesystem (scoped root) | MIT | No | Restrict strictly to an isolated worktree or sandbox directory |
| SQLite / Memory (local) | MIT | No | Enforce parameterized SQL and per-user scope (`user_id`, `chat_id`) |
| Fetch / Web Reader | MIT | No | Always wrap with `assertPublicUrl` + private-IP/redirect blocking |
| Git / Repo Inspection | MIT | No | Read-only commands by default; gate mutating actions |
| Time / Calendar Math | MIT | No | Use pure `Intl.DateTimeFormat` — zero network calls |

---

## 4. Security Rules for Adding New Public APIs

1. **HTTPS port 443 only** — validate via `assertPublicUrl(url)` from `src/security.mjs`.
2. **Exact hostname allowlist** — never accept arbitrary user-supplied URLs or hosts.
3. **No blind redirects** — pass `redirect: 'manual'` and fail closed on `3xx`.
4. **Hard timeout + byte cap** — default `8_000 ms` abort timeout and `262_144` bytes via `readBoundedJsonBody`.
5. **Redacted errors** — pass all thrown error strings through `redactSensitiveText`.
6. **Zero flaky CI tests** — mock `fetchImpl` in `node:test`; never hit live third-party APIs in unit tests.
