<div align="center">

<a href="https://trackdock.dev">
  <img src="./web/public/favicon.svg" alt="Trackdock logo" width="72" height="72" />
</a>

# Trackdock

**Self-hostable product analytics & GEO (Generative Engine Optimization) platform built in Rust.**

Start with a single 36 MB binary + SQLite (`L0`), then plug in PostgreSQL (`L1`), ClickHouse (`L2`), NATS (`L3`), and Valkey/Redis (`L4`) as traffic grows — with zero dashboard or SDK changes.

[![Release](https://img.shields.io/github/v/release/trackdock/trackdock?style=flat-square&color=10b981&label=Release)](https://github.com/trackdock/trackdock/releases)
[![CI](https://img.shields.io/github/actions/workflow/status/trackdock/trackdock/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/trackdock/trackdock/actions/workflows/ci.yml)
[![Docker](https://img.shields.io/badge/GHCR-trackdock%2Ftrackdock-2563eb?style=flat-square&logo=docker&logoColor=white)](https://github.com/trackdock/trackdock/pkgs/container/trackdock)
[![Server License](https://img.shields.io/badge/Server-AGPL--3.0-71717a?style=flat-square)](./LICENSE)
[![SDK License](https://img.shields.io/badge/SDKs-MIT-10b981?style=flat-square)](./sdks/web/LICENSE)

[Website](https://trackdock.dev) · [Docs](https://docs.trackdock.dev) · [Quickstart](#quickstart) · [Benchmarks](#benchmarks) · [SDKs](#sdks) · [Changelog](./CHANGELOG.md)

</div>

---

## Quickstart

```bash
# Start L0 (SQLite) on http://localhost:3000 — auto-generates secrets & offline GeoIP/ASN DBs
curl -fsSL https://trackdock.dev/install.sh | bash

# Fresh VPS with automatic Caddy HTTPS (or pass l1/l2/l3/l4, --proxy nginx, --no-geoip)
curl -fsSL https://trackdock.dev/install.sh | bash -s -- l0 --domain analytics.example.com --proxy caddy
```

Need Nginx / shared-host reverse proxy, progressive tier upgrades (`upgrade l1..l4`), OAuth/OIDC SSO, or `.env` options? See the **[Quickstart](https://docs.trackdock.dev/en/quickstart)**, **[Reverse Proxy](https://docs.trackdock.dev/en/self-hosting/reverse-proxy)**, and **[Configuration](https://docs.trackdock.dev/en/self-hosting/configuration)** guides.

## Highlights

- **Product & Web Analytics** — [Overview](https://docs.trackdock.dev/en/analytics/overview), Realtime live stream & world map, Chart Studio, funnels, retention cohorts, profiles, [session replays](https://docs.trackdock.dev/en/analytics/session-replay), alerts, and tailored `web` / `app` / `backend` dashboards.
- **GEO & AI Observability** — [Verified AI crawler](https://docs.trackdock.dev/en/ai/verified-crawlers) detection (18 bots + OpenAI/Perplexity/Anthropic IP verification), AI-search referral attribution (`ChatGPT`, `Claude`, `Perplexity`, `Gemini`, `DeepSeek`, `Kimi`), and [LLM token/cost tracing](https://docs.trackdock.dev/en/ai/llm-observability).
- **Revenue Attribution** — Signed webhooks for **Stripe**, **Polar**, and **Dodo Payments** with automatic channel & AI-search attribution. ([Docs](https://docs.trackdock.dev/en/analytics/revenue))
- **Security & Multi-Tenancy** — Organizations, RBAC, Instance Admin (`/admin`), GitHub/Google/OIDC SSO with account linking, project CORS/domain/IP/PII/rate-limit controls, key rotation, [MCP server](https://docs.trackdock.dev/en/ai/mcp), and 8 locales.
- **Zero-Friction Migration** — Built-in importers for **OpenPanel** (zero SDK key rotation + `/op1.js` drop-in), **Plausible CE**, and **Umami**. ([Migration Guide](https://docs.trackdock.dev/en/migration/openpanel))

## Progressive Architecture (`L0 → L4`)

| Tier | Trigger | Stack | Typical Scale |
| :--- | :--- | :--- | :--- |
| **L0** | Zero config | SQLite (WAL) + in-process WAL / Moka | `< 50K events/day` |
| **L1** | `DATABASE_URL` | PostgreSQL (partitioned events + `COPY`) | `< 500K events/day` |
| **L2** | `+ EVENT_STORE_URL` | + ClickHouse v25.3+ (materialized rollups) | `500K – 30M+ events/day` |
| **L3** | `+ QUEUE_URL` | + NATS JetStream realtime fan-out | Multi-node live SSE |
| **L4** | `+ CACHE_URL` | + Valkey / Redis shared query cache | High-concurrency SaaS |

Upgrade anytime with `./deploy/trackdock.sh upgrade <l1|l2|l3|l4>` — see **[Progressive Scale](https://docs.trackdock.dev/en/self-hosting/progressive-scale)**.

## Benchmarks

Synthetic 365-day dataset (`100K` events / `20K` sessions / `5K` users) on Apple M3 Pro (ClickHouse `25.10`, PostgreSQL `15`), with analytical outputs verified identical across engines:

| Metric | Trackdock L0 | Trackdock L1 | Trackdock L2 | Plausible CE | Umami v3.5 | OpenPanel v2.3 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Binary / Image Size** ↓ | **35.86 MB** | **35.86 MB** | **35.86 MB** | 65.6 MB | 316 MB | 1,434 MB |
| **Cold Boot Ready** ↓ | **114 ms** | **189 ms** | **257 ms** | 8.72 s | 16.15 s | 15.14 s |
| **App RAM (post-100K)** ↓ | 202.98 MB* | **22.86 MB** | **18.73 MB** | 405.2 MiB | 285.4 MiB | 569.7 MiB |
| **Single-Event Ingest** ↑ | **4,005 eps** | **6,284 eps** | **5,041 eps** | 2,512 eps | 252 eps | 917 eps |
| **Batch-20 Ingest** ↑ | **63,840 eps** | **82,922 eps** | **74,968 eps** | N/A | 752 eps | N/A |
| **20× Concurrent 365d (Cold)** ↓ | `125.9 ms` | `132.3 ms` | **`45.18 ms`** | `228.6 ms` | `746.9 ms` | `1,144.0 ms` |
| **ClickHouse `SELECT`s** ↓ | — | — | **23** (`12.5 ms`) | 76 (`52.3 ms`) | — | 304 (`42.2 ms`) |

<sub>*L0 RAM includes the embedded SQLite cache with zero external database processes. Reproduce locally via `cargo run --release -p trackdock-server --example bench`.</sub>

## SDKs

All 12 SDKs in [`sdks/`](./sdks) are **MIT-licensed** — browse full setup guides & API references at **[docs.trackdock.dev/en/sdks](https://docs.trackdock.dev/en/sdks)**:

- **Web & Frameworks**: [Script `/td.js`](https://docs.trackdock.dev/en/sdks/script) · [`@trackdock/web`](https://docs.trackdock.dev/en/sdks/web) · [`@trackdock/react`](https://docs.trackdock.dev/en/sdks/react) · [`@trackdock/vue`](https://docs.trackdock.dev/en/sdks/vue) · [`@trackdock/solid`](https://docs.trackdock.dev/en/sdks/solid) · [`@trackdock/nextjs`](https://docs.trackdock.dev/en/sdks/nextjs)
- **Server**: [`@trackdock/node`](https://docs.trackdock.dev/en/sdks/node) · [`trackdock` (Python)](https://docs.trackdock.dev/en/sdks/python) · [`trackdock-go` (Go)](https://docs.trackdock.dev/en/sdks/go)
- **Mobile & Desktop**: [`@trackdock/react-native`](https://docs.trackdock.dev/en/sdks/react-native) · [`@trackdock/desktop`](https://docs.trackdock.dev/en/sdks/desktop) · [Swift](https://docs.trackdock.dev/en/sdks/swift) · [Kotlin](https://docs.trackdock.dev/en/sdks/kotlin)

```ts
import { createTrackdock } from '@trackdock/web';

const td = createTrackdock({ clientId: 'td_pub_demo', apiUrl: 'https://analytics.example.test/track' });
td.track('signup', { plan: 'pro' }, { eventId: 'order_001' });
```

## Local Development & Docs

```bash
cargo test --workspace                    # Run all unit, conformance & HTTP API tests
cargo run -p trackdock-server -- serve --seed  # Boot L0 SQLite on http://localhost:3000 with demo data
```

- **Documentation**: [docs.trackdock.dev](https://docs.trackdock.dev) (English & 中文)
- **Engineering Docs**: [`ARCHITECTURE.md`](./ARCHITECTURE.md) · [`SECURITY.md`](./SECURITY.md) · [`CONTRIBUTING.md`](./CONTRIBUTING.md) · [`CHANGELOG.md`](./CHANGELOG.md)

## License

- **Server, storage engines & dashboard**: [AGPL-3.0-only](./LICENSE)
- **Client & server SDKs (`sdks/*`)**: [MIT](./sdks/web/LICENSE)
