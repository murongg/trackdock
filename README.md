<div align="center">

<a href="https://trackdock.dev">
  <img src="./web/public/favicon.svg" alt="Trackdock logo" width="76" height="76" />
</a>

# Trackdock

**High-performance, self-hostable product analytics & GEO (Generative Engine Optimization) platform built in Rust.**

Start with a **single 36 MB binary + SQLite (L0)** on a 512 MB VPS, then progressively plug in **PostgreSQL (L1)**, **ClickHouse (L2)**, **NATS (L3)**, and **Valkey / Redis (L4)** as traffic scales — with zero frontend or SDK changes.

[![Release](https://img.shields.io/github/v/release/trackdock/trackdock?style=flat-square&color=10b981&label=Release)](https://github.com/trackdock/trackdock/releases)
[![CI](https://img.shields.io/github/actions/workflow/status/trackdock/trackdock/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/trackdock/trackdock/actions/workflows/ci.yml)
[![Docker](https://img.shields.io/badge/GHCR-trackdock%2Ftrackdock-2563eb?style=flat-square&logo=docker&logoColor=white)](https://github.com/trackdock/trackdock/pkgs/container/trackdock)
[![Server License](https://img.shields.io/badge/Server-AGPL--3.0-71717a?style=flat-square)](./LICENSE)
[![SDK License](https://img.shields.io/badge/SDKs-MIT-10b981?style=flat-square)](./sdks/web/LICENSE)

[Website](https://trackdock.dev) · [Documentation](https://docs.trackdock.dev) · [Quickstart](#10-second-quickstart) · [Benchmarks](#benchmarks) · [Client SDKs](#client-sdks) · [Migration](#migrating-from-openpanel-plausible-ce-or-umami) · [Changelog](./CHANGELOG.md)

</div>

---

```bash
# Launch L0 (SQLite) in 10 seconds — auto-generates secrets & offline GeoIP/ASN databases
curl -fsSL https://trackdock.dev/install.sh | bash
```

<div align="center">

| **35.9 MB** | **114 ms** | **83,406 eps** | **L0 → L4** | **12 SDKs** |
| :---: | :---: | :---: | :---: | :---: |
| Single static binary | Cold boot to `/healthz` | Batch-20 HTTP ingest | Progressive storage tiers | MIT-licensed clients |

</div>

---

## Why Trackdock?

| Area | What's Included |
| :--- | :--- |
| **Product & Web Analytics** | Overview, Realtime Live Stream & 170+ Country World Map, Chart Studio, Multi-Step Funnels, Retention Cohorts, Profiles Timeline, Session Replays, Alerts, and tailored `web` / `app` / `backend` dashboards. |
| **GEO & AI Observability** | Built-in detection for 18 AI crawlers (with optional verified IP-range checks for OpenAI, Perplexity & Anthropic), AI-answer referrals (`ChatGPT`, `Claude`, `Perplexity`, `Gemini`, `DeepSeek`, `Kimi`, etc.), and LLM token/cost tracing. |
| **Revenue Attribution** | First-party signed webhooks for **Stripe**, **Polar**, and **Dodo Payments** (payments + refunds) with automatic back-attribution to organic search, UTM campaigns, and AI search engines. |
| **Security & Multi-Tenancy** | Organizations, RBAC (`owner`/`admin`/`member`/`viewer`), Instance Admin (`/admin`), personal account & OAuth linking (**GitHub / Google / OIDC**), project CORS/host/IP/PII/rate-limit controls, and atomic key rotation. |
| **Zero-Lock-In Ecosystem** | Built-in **MCP** server (`trackdock mcp`), drop-in **OpenPanel** (`/op1.js` + `@openpanel/web`) compatibility, idempotent importers for OpenPanel / Plausible CE / Umami, and **8 dashboard locales**. |

---

## Progressive Architecture (`L0 → L4`)

Scale from a hobby VPS to tens of millions of daily events without rewriting a single query, dashboard, or SDK call:

```mermaid
flowchart LR
  L0["L0 · Zero-Config<br/>SQLite WAL + Moka<br/>< 50K events/day"]
  L1["L1 · Relational<br/>+ PostgreSQL 17<br/>< 500K events/day"]
  L2["L2 · Analytical<br/>+ ClickHouse 25.3+<br/>500K – 30M+ events/day"]
  L3["L3 · Distributed Live<br/>+ NATS JetStream<br/>Multi-node SSE"]
  L4["L4 · High-Concurrency<br/>+ Valkey / Redis<br/>Shared Query Cache"]

  L0 -->|"./deploy/trackdock.sh upgrade l1"| L1
  L1 -->|"upgrade l2"| L2
  L2 -->|"upgrade l3"| L3
  L3 -->|"upgrade l4"| L4
```

| Tier | Configuration | Stack | Typical Scale |
| :--- | :--- | :--- | :--- |
| **L0** | Zero config (`trackdock serve`) | SQLite (WAL) + in-process WAL / Moka | `< 50K events/day` |
| **L1** | `DATABASE_URL=postgres://...` | PostgreSQL (SeaORM meta + daily partitioned events + `COPY`) | `< 500K events/day` |
| **L2** | `+ EVENT_STORE_URL=clickhouse://...` | SQLite/PG (meta) + ClickHouse v25.3+ (native `JSON`) | `500K – 30M+ events/day` |
| **L3** | `+ QUEUE_URL=nats://...` | + NATS realtime fan-out, local ingest WAL | Shared live updates |
| **L4** | `+ CACHE_URL` | + Valkey / Redis query cache | High-concurrency SaaS |

---

## 10-Second Quickstart

### One-Line Docker Installer (Recommended)

The installer downloads `deploy/trackdock.sh` + compose bundles into `./trackdock/deploy/`, generates random credentials (`chmod 600`), automatically fetches offline **GeoIP City & ASN** (`.mmdb`) databases with graceful offline fallback (pass `--no-geoip` to skip), and starts Trackdock:

```bash
# 1. Minimal L0 (SQLite) on http://localhost:3000 (pass l1/l2/l3/l4 for higher tiers)
curl -fsSL https://trackdock.dev/install.sh | bash

# 2. Fresh VPS (ports 80/443 free): bundled Caddy 2 with automatic Let's Encrypt HTTPS
curl -fsSL https://trackdock.dev/install.sh | bash -s -- l0 --domain analytics.example.com --proxy caddy

# 3. Shared VPS (ports 80/443 already used by host Nginx/Caddy): binds 127.0.0.1:3100 + generates Nginx config
curl -fsSL https://trackdock.dev/install.sh | bash -s -- l1 --port 3100 --domain analytics.example.com --proxy nginx

# 4. Download ./trackdock/deploy/* without starting containers
curl -fsSL https://trackdock.dev/install.sh | bash -s -- --download-only
```

On first boot (`TRACKDOCK_REQUIRE_AUTH=true` by default), visit your Trackdock URL to create the initial Instance Admin / Owner account and first project.

### Day-2 Operations & Zero-Data-Loss Upgrades

```bash
cd trackdock

# Configure or switch reverse proxies anytime (caddy | nginx | caddy-host | none)
./deploy/trackdock.sh proxy caddy --domain analytics.example.com --email ops@example.com
./deploy/trackdock.sh proxy nginx --domain analytics.example.com --port 3100
./deploy/trackdock.sh proxy caddy-host --domain analytics.example.com --port 3100

# Refresh offline GeoIP City & ASN databases anytime
./deploy/trackdock.sh geoip

# Preview and run progressive tier upgrades (auto backup -> migrate-meta/store -> /healthz check)
./deploy/trackdock.sh upgrade l1 --dry-run
./deploy/trackdock.sh upgrade l1
./deploy/trackdock.sh upgrade l2 --days 365
./deploy/trackdock.sh upgrade l4

# In-place version upgrade with automatic pre-upgrade backup
./deploy/trackdock.sh update --image ghcr.io/trackdock/trackdock:latest

# Routine operations
./deploy/trackdock.sh status
./deploy/trackdock.sh backup
./deploy/trackdock.sh logs
```

<details>
<summary><strong>Build & Run from Source (Rust / Cargo)</strong></summary>

```bash
# Run all workspace tests (unit + SQLite conformance + API + worker + ingest)
cargo test --workspace

# Start Trackdock in L0 SQLite mode on http://localhost:3000 with synthetic seed data
cargo run -p trackdock-server -- serve --seed

# Check live engine topology
curl http://localhost:3000/healthz
```

</details>

---

## Benchmarks

Measured on **Apple M3 Pro (12-core, 36 GB RAM)** with **100% synthetic data** (`100,000` events, `20,000` sessions, `5,000` users spanning **365 days**). Every ClickHouse-backed system (**Trackdock L2**, **OpenPanel v2.3.0**, and **Plausible CE**) ran on **ClickHouse 25.10-alpine**, while **Trackdock L1** and **Umami v3.5.1** ran on **PostgreSQL 15**. Analytical outputs were cross-verified to match identically across engines (e.g., 365-day pageviews `65,089`; 90-day 3-step funnel `1625 → 40 → 0`).

### At a Glance

| Metric | Trackdock L0 (SQLite) | Trackdock L1 (PG 15) | Trackdock L2 (PG + CH) | Plausible CE | Umami v3.5.1 | OpenPanel v2.3.0 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **App Artifact Size** ↓ | **35.86 MB** | **35.86 MB** | **35.86 MB** | 65.6 MB | 316 MB | 1,434 MB (3 images) |
| **Cold Boot Ready** ↓ | **114 ms** | **189 ms** | **257 ms** | 8.72 s | 16.15 s | 15.14 s |
| **App RAM (post-100K)** ↓ | 202.98 MB *(incl. SQLite)* | **22.86 MB** | **18.73 MB** | 405.2 MiB | 285.4 MiB | 569.7 MiB |
| **Single-Event Ingest** ↑ | **4,005 eps** | **6,284 eps** | **5,041 eps** | 2,512 eps | 252 eps | 917 eps |
| **Batch-20 Ingest** ↑ | **63,840 eps** | **82,922 eps** | **74,968 eps** | Unsupported | 752 eps | Unsupported |
| **20× Concurrent 365d (Cold)** ↓ | `125.9 ms` | `132.3 ms` | **`45.18 ms`** | `228.6 ms` | `746.9 ms` | `1,144.0 ms` |
| **ClickHouse `SELECT`s** ↓ | — | — | **23** (`12.5 ms` avg) | 76 (`52.3 ms` avg) | — | 304 (`42.2 ms` avg) |

<details>
<summary><strong>Full Benchmark Tables (L0–L4 Resource Footprint, Ingestion Latency, 365-Day Queries & ClickHouse <code>system.query_log</code>)</strong></summary>

#### Resource Footprint & Cold Boot (↓ lower is better)

| Metric | Trackdock L0 (SQLite) | Trackdock L1 (PG 15) | Trackdock L2 (PG + CH 25.10) | Trackdock L3 / L4 (+NATS / +Redis) | Plausible CE (Elixir + PG + CH 25.10) | Umami v3.5.1 (Node + PG 15) | OpenPanel v2.3.0 (Node + PG + CH 25.10 + Redis) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **App Artifact Size** | **35.86 MB** (binary) | **35.86 MB** | **35.86 MB** | **35.86 MB** | 65.6 MB | 316 MB | 1,434 MB (3 images) |
| **Cold Boot Ready** | **114 ms** | **189 ms** | **257 ms** | **191 / 153 ms** | 8.72 s | 16.15 s | 15.14 s |
| **App RAM (post-100K queries)** | 202.98 MB (incl. SQLite cache) | **22.86 MB** | **18.73 MB** | ~24.5 / 24.6 MB | 405.2 MiB | 285.4 MiB | 569.7 MiB (`api`+`worker`+`dash`) |
| **Full-Stack RAM (incl. DB/MQ)** | **202.98 MB** (zero deps) | ~58 MB | Shared CH | +19.5 / +10.8 MiB | 1,478.7 MiB (~1.44 GiB) | 476.4 MiB | 2,433.6 MiB (~2.38 GiB) |

#### HTTP Ingestion Throughput (16 concurrent threads — `eps` ↑ higher is better, `P50 / P99` ↓ lower is better)

| Workload | Trackdock L0 | Trackdock L1 | Trackdock L2 | Trackdock L3 | Trackdock L4 | Plausible CE | Umami v3.5.1 | OpenPanel v2.3.0 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Single-Event** (`16t × 1,000`) | **4,005 eps**<br>(`2.86 / 16.4ms`) | **6,284 eps**<br>(`2.28 / 9.1ms`) | **5,041 eps**<br>(`2.72 / 14.7ms`) | **5,159 eps**<br>(`2.58 / 22.3ms`) | **4,460 eps**<br>(`3.04 / 15.6ms`) | 2,512 eps<br>(`5.14 / 16.9ms`) | 252 eps<br>(`53.4 / 315ms`) | 917 eps<br>(`15.3 / 40.0ms`) |
| **Batch-20** (`16t × 2,000`) | **63,840 eps**<br>(`4.48 / 6.2ms`) | **82,922 eps**<br>(`3.27 / 5.8ms`) | **74,968 eps**<br>(`3.71 / 6.4ms`) | **83,406 eps**<br>(`3.39 / 5.6ms`) | **70,533 eps**<br>(`4.00 / 6.5ms`) | Unsupported (`400`) | 752 eps<br>(`373 / 655ms`) | Unsupported (`400`) |

#### 365-Day Analytical Read Queries (100K events / 20K sessions, Cold / Warm HTTP ms — ↓ lower is better)

> **Cold** = first request on empty cache (after `redis-cli FLUSHDB` on OpenPanel). **Warm** = median of 5 subsequent requests.

| Query (100K events / 365 days) | Trackdock L0 (SQLite) | Trackdock L1 (PG 15) | Trackdock L2 (CH 25.10) | Plausible CE (CH 25.10) | Umami v3.5.1 (PG 15) | OpenPanel v2.3.0 (CH 25.10) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **365d Overview KPI** | `123.7` / **`0.40`** | `143.3` / `1.58` | **`18.36` / `2.86`** | `418.7` / `21.17` | `64.6` / `43.01` | `113.0` / `42.06` |
| **365d Daily Trend (365 pts)** | **`5.85` / `0.56`** | `6.21` / `1.46` | `13.67` / `2.43` | `21.90` / `16.95` | `75.6` / `62.13` | `78.1` / `59.58` |
| **90d Overview** | `42.7` / **`0.41`** | `36.0` / `1.71` | **`11.06` / `1.33`** | `14.96` / `13.97` | `35.0` / `34.94` | `76.3` / `41.45` |
| **365d Country Breakdown** | **`1.44` / `0.34`** | `2.26` / `1.18` | `10.23` / `1.83` | `19.55` / `13.60` | `51.1` / `48.34` | `233.3` / `45.80` |
| **365d Top Pages Breakdown** | `40.4` / **`0.41`** | `15.3` / `1.17` | `18.00` / `1.08` | `19.74` / `15.89` | `43.1` / `45.80` | `64.0` / `46.95` |
| **90d 3-Step Funnel (168h)** | **`7.73` / `0.46`** | `10.6` / `0.83` | `7.90` / `1.82` | N/A (not in CE) | Saved-report API | `75.7` / `43.36` |
| **Weekly Retention Cohort** | `41.5` / **`0.53`** | `52.0` / `1.45` | **`22.32` / `1.85`** | N/A (not in CE) | `112.8` / `82.95` | `103.5` / `56.91` |
| **365d Custom Prop (`plan='pro'`)** | `49.6` / **`0.54`** | **`12.3` / `0.84`** | `19.39` / `1.91` | `32.41` / `42.65` | `26.7` / `23.65` (values) | `45.5` / `36.72` (list) |
| **20× Concurrent 365d Overview (Cold)** | `125.9 ms` (`P50 121ms`) | `132.3 ms` (`P50 129ms`) | **`45.18 ms`** (`P50 35.4ms`) | `228.6 ms` (`P50 146ms`) | `746.9 ms` (`P50 568ms`) | `1,144.0 ms` (`P50 1,110ms`) |
| **20× Concurrent 365d Overview (Warm)** | **`4.82 ms`** (`P50 1.87ms`) | `11.92 ms` (`P50 4.02ms`) | `10.90 ms` (`P50 4.06ms`) | `206.2 ms` (`P50 148ms`) | `588.3 ms` (`P50 468ms`) | `557.6 ms` (`P50 421ms`) |

#### Raw ClickHouse 25.10 SQL Comparison (`system.query_log` — ↓ lower is better)

Excluding HTTP and API auth overhead, ClickHouse's own `system.query_log` across the identical 100K/365d benchmark suite demonstrates the SQL efficiency of Trackdock's materialized rollups (`events_hourly_rollup`, `events_overview_hourly_rollup`, `events_daily_dim_rollup`), `windowFunnel` pushdown, and Singleflight coalescing:

| ClickHouse 25.10 Engine | Executed `SELECT`s (↓) | Avg SQL Duration (↓) | P50 Duration (↓) | Max SQL Duration (↓) | Total Rows Scanned (↓) |
| :--- | ---: | ---: | ---: | ---: | ---: |
| **Trackdock L2** | **23** | **12.52 ms** | **12 ms** | **32 ms** | **1,067,300** |
| **Plausible CE** | 76 | 52.33 ms | 60.5 ms | 134 ms | 8,101,996 |
| **OpenPanel v2.3.0** | 304 | 42.16 ms | 17 ms | 202 ms | 7,026,229 |

#### Reproduce Locally

```bash
# L0 SQLite only
cargo run --release -p trackdock-server --example bench

# Include L1 PostgreSQL and/or L2 ClickHouse
BENCH_PG_URL=postgres://user@127.0.0.1:5432/trackdock_bench \
BENCH_CH_URL=clickhouse://default@127.0.0.1:8123/trackdock_bench \
  cargo run --release -p trackdock-server --example bench
```

</details>

---

## Client SDKs

All SDKs under [`sdks/`](./sdks) are **MIT-licensed**. Open **Project Settings → SDK** in the dashboard for copy-paste snippets pre-filled with your project's public write ID. Keep client secrets strictly on the server.

| Ecosystem | Package | Install |
| :--- | :--- | :--- |
| **Zero-Bundle Script** | `/td.js` *(served by Trackdock)* | `<script src="https://analytics.example.test/td.js" data-client-id="td_pub_..." defer async></script>` |
| **Web / React / Vue / Solid** | [`@trackdock/web`](sdks/web), [`react`](sdks/react), [`vue`](sdks/vue), [`solid`](sdks/solid) | `pnpm add @trackdock/web @trackdock/react` *(or `vue` / `solid`)* |
| **Next.js (App Router + GEO)** | [`@trackdock/nextjs`](sdks/nextjs) | `pnpm add @trackdock/nextjs` |
| **Node.js / Edge** | [`@trackdock/node`](sdks/node) | `pnpm add @trackdock/node` |
| **React Native / Expo** | [`@trackdock/react-native`](sdks/react-native) | `pnpm add @trackdock/react-native` |
| **Electron / Tauri Desktop** | [`@trackdock/desktop`](sdks/desktop) | `pnpm add @trackdock/desktop` |
| **Python** | [`trackdock`](sdks/python) | `pip install trackdock` |
| **Go** | [`trackdock-go`](sdks/go) | `go get github.com/trackdock/trackdock-go` |
| **Swift (iOS 15+ / macOS 12+)** | [`trackdock-swift`](sdks/swift) | SwiftPM: `https://github.com/trackdock/trackdock-swift.git` |
| **Kotlin (Android / JDK 17)** | [`io.trackdock:trackdock`](sdks/kotlin) | Composite build: `sdks/kotlin` (`0.2.0`) |

### React Component & Typed Events with Idempotent Retries

```tsx
// 1. Automatic browser events in React (with path exclusions & query param redaction)
import { Trackdock } from '@trackdock/react';

export function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <Trackdock
        clientId="td_pub_demo"
        apiUrl="https://analytics.example.test/track"
        excludePaths={['/admin/*', '/signin']}
        redactParams={['invite']}
        trackScreenViews
        trackOutgoingLinks
        trackAttributes
      />
      {children}
    </>
  );
}
```

```ts
// 2. Typed custom events & 7-day idempotent retries via `eventId`
import { createTrackdock } from '@trackdock/web';

const td = createTrackdock<{ signup: { plan: 'free' | 'paid' } }>({
  clientId: 'td_pub_demo',
  apiUrl: 'https://analytics.example.test/track',
});

td.track('signup', { plan: 'paid' }, { eventId: 'synth_signup_001' });
```

> `excludePaths` matches exact paths or a subtree ending in `/*` (including its root). Web & Next.js SDKs automatically strip `token`, `key`, `email`, and any extra `redactParams` from tracked URLs. Reusing an `eventId` (1–128 bytes) deduplicates retries within a project, event name, and credential scope for at least 7 days.

<details>
<summary><strong>Framework Adapters, Client Method Reference & AI Generation Usage</strong></summary>

| Adapter | Root setup | Access |
| :--- | :--- | :--- |
| [`@trackdock/react`](sdks/react) | `<TrackdockProvider value={td}><App /></TrackdockProvider>` | `useTrackdock()` inside a function component |
| [`@trackdock/vue`](sdks/vue) | `app.use(TrackdockPlugin, td)` before mount | `useTrackdock()` in `setup()` |
| [`@trackdock/solid`](sdks/solid) | `<TrackdockProvider value={td}><App /></TrackdockProvider>` | `useTrackdock()` inside a child component |

| Action | Web, React Native & Desktop clients | Next.js named exports |
| :--- | :--- | :--- |
| Record a screen | `td.screenView('/Editor')` | `trackScreenView('/Editor')` |
| Sign in | `td.identify({ profileId })` | `identifyUser(profileId)` |
| Link a known device | `td.alias(profileId, deviceId)` | `aliasUser(profileId, deviceId)` |
| Set context | `td.setGlobalProperties({ plan })` | `setGlobalProperties({ plan })` |
| Record an event | `td.track('exported', { format })` | `trackEvent('exported', { format })` |
| Update counters | `td.increment('exports')`, `td.decrement('credits', 2)` | `increment('exports')`, `decrement('credits', 2)` |
| Confirm a purchase | `td.revenue(12, 'USD')` | `trackRevenue(12, 'USD')` |
| Report AI usage | `td.trackAiGeneration(usage)` | `trackAiGeneration(usage)` |
| Sign out | `td.clear()` | `clear()` |

In Next.js, augment `TrackdockEvents` from `@trackdock/nextjs` to type `trackEvent`. On React Native and desktop, call `td.appLaunch()` once per launch; use `clearIdentity()` on desktop to retain global properties. Pass measured usage once per generation (avoid storing raw prompts/responses):

```ts
const usage = {
  model: 'synth_model', provider: 'synth_provider',
  inputTokens: 120, outputTokens: 40, costUsd: 0.002, latencyMs: 350,
  properties: { feature: 'draft' },
};
```

</details>

<details>
<summary><strong>Visitor Networks (ASN) & Verified AI Crawler Source IP (Server SDKs)</strong></summary>

#### Visitor Networks
Set `TRACKDOCK_ASN_DB=/geoip/GeoLite2-ASN.mmdb` (configured automatically by `install.sh` / `./deploy/trackdock.sh geoip`). Trackdock looks up the request IP locally and stores `network_provider` and `asn` (e.g. `AS64500`) without persisting raw IPs. Forwarded IP headers apply only when `TRACKDOCK_TRUST_PROXY=true`.

#### Verified AI Crawler Source IP
Enable crawler verification independently on the server:

```dotenv
TRACKDOCK_VERIFY_CRAWLERS=true
TRACKDOCK_ASN_DB=/geoip/GeoLite2-ASN.mmdb
```

- Refreshes published IP ranges from [OpenAI](https://developers.openai.com/api/docs/bots), [Perplexity](https://docs.perplexity.ai/docs/resources/perplexity-crawlers), and [Anthropic](https://claude.com/crawling/bots.json) at startup and daily (no client IP is ever sent to external providers).
- Requires a dedicated Write client + `clientSecret` on the reporting server; raw `client_ip` is discarded before queueing.

```ts
import { createAiCrawlerReporter } from '@trackdock/nextjs';
import type { NextFetchEvent, NextRequest } from 'next/server';

const report = createAiCrawlerReporter({
  clientId: process.env.TRACKDOCK_CLIENT_ID!,
  clientSecret: process.env.TRACKDOCK_CLIENT_SECRET,
  apiUrl: 'https://analytics.example.test',
  trustedIpHeader: 'cf-connecting-ip',
});

export function middleware(request: NextRequest, event: NextFetchEvent) {
  event.waitUntil(report({
    path: request.nextUrl.pathname,
    method: request.method,
    userAgent: request.headers.get('user-agent') ?? '',
    headers: request.headers,
  }));
}
```

</details>

<details>
<summary><strong>Swift & Kotlin Native SDK Quickstarts</strong></summary>

Both native clients append `/track` to the base URL, surface transport/HTTP errors directly, and expose `appLaunch`, `screenView`, `track`, `identify`, `alias`, `increment`, `decrement`, `revenue`, `trackAiGeneration`, and `clear`.

**Swift** (iOS 15+ / macOS 12+ — SwiftPM `https://github.com/trackdock/trackdock-swift.git` or local [`sdks/swift`](sdks/swift)):

```swift
import Foundation
import Trackdock

@MainActor
func startAnalytics() async throws -> Trackdock {
    let td = Trackdock(clientId: "td_pub_demo", apiUrl: URL(string: "https://analytics.example.test")!)
    try await td.appLaunch()
    try await td.screenView("Home")
    return td
}
```

**Kotlin** (Android / JDK 17 — Gradle composite build `includeBuild("../trackdock/sdks/kotlin")` + `implementation("io.trackdock:trackdock:0.2.0")`):

```kotlin
import io.trackdock.Trackdock

val td = Trackdock("td_pub_demo", "https://analytics.example.test")

suspend fun onSignIn(profileId: String) {
    td.identify(profileId)
    td.screenView("Home")
}
```

</details>

---

## Migrating From OpenPanel, Plausible CE, or Umami

Built-in idempotent importers migrate historical metadata, events, sessions, custom properties, and profiles into any tier (`L0`, `L1`, or `L2`), while automatically enriching GEO AI-search referrals:

```bash
# OpenPanel v2.x -> Trackdock (preserves original client_id & scrypt client_secret — zero SDK key rotation!)
trackdock import openpanel \
  --pg "postgres://postgres:pw@openpanel-db:5432/openpanel" \
  --ch "http://default:@openpanel-ch:8123/openpanel" \
  --days 365

# Plausible CE -> Trackdock (sites, events_v2, sessions_v2, custom meta props)
trackdock import plausible \
  --pg "postgres://postgres:pw@plausible-db:5432/plausible_db" \
  --ch "http://default:@plausible-ch:8123/plausible_events_db" \
  --days 365

# Umami v2/v3 (PostgreSQL) -> Trackdock (websites, sessions, website_event, event_data)
trackdock import umami \
  --pg "postgres://umami:pw@umami-db:5432/umami" \
  --days 365
```

<details>
<summary><strong>Keep Your Existing OpenPanel SDK (<code>@openpanel/web</code> &amp; <code>/op1.js</code> Drop-in Compatibility)</strong></summary>

Point `apiUrl` to your Trackdock base URL (or swap the script tag to `https://events.example.test/op1.js`) without rewriting call sites:

```ts
import { OpenPanel } from '@openpanel/web'; // tested with 1.5.0 and @openpanel/sdk 1.4.0

const op = new OpenPanel({
  clientId: 'td_pub_demo',
  apiUrl: 'https://events.example.test',
  trackScreenViews: true,
});
await op.identify({ profileId: 'synth_user', properties: { plan: 'demo' } });
await op.upsertGroup({ id: 'synth_org', name: 'Demo', type: 'company' });
await op.setGroup('synth_org');
await op.track('export_completed', { format: 'csv' });
```

| OpenPanel input | Trackdock behavior |
| :--- | :--- |
| Events, profiles & counters | Maps page URLs, UTM tags, referrers, timestamps & device IDs. Single web events return `deviceId` and `sessionId`. |
| Revenue | Live OpenPanel `__revenue` uses minor units (`USD` default): `op.pendingRevenue(2000)` + `op.flushRevenue()` records `USD 20`. Use signed billing webhooks for verified payments. |
| Groups | Stores group metadata per project; events retain `props.groups` plus `props.group_id` / `group_name` / `group_type`. |
| Session Replay | Sends each rrweb chunk separately (1 MiB request cap; set `sessionReplay.maxPayloadBytes = 491520` for npm parity with `/op1-replay.js`). |
| AI | Maps generation, embedding, span & trace to `$ai_*` events with `props.trace_id` / `span_id`; omits raw prompts, outputs, tools & error messages. |

</details>

---

## Social Login, Personal Accounts & OIDC SSO

Email + password login is enabled out of the box (with full 1Password / Bitwarden / Keychain autofill support). Add any of the variables below to enable **GitHub**, **Google**, or generic **OIDC SSO** (Authentik, Authelia, Pocket ID, Keycloak, Okta) with PKCE (`S256`), CSRF protection, mutual account linking in Personal Account Settings, and zero extra auth containers:

```env
# Public base URL for OAuth callbacks (alias: DASHBOARD_URL)
TRACKDOCK_PUBLIC_URL=https://analytics.example.com

# GitHub OAuth (also accepts GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET)
TRACKDOCK_OAUTH_GITHUB_CLIENT_ID=...
TRACKDOCK_OAUTH_GITHUB_CLIENT_SECRET=...

# Google OAuth (also accepts GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET)
TRACKDOCK_OAUTH_GOOGLE_CLIENT_ID=...
TRACKDOCK_OAUTH_GOOGLE_CLIENT_SECRET=...

# Generic OIDC SSO (auto-discovers /.well-known/openid-configuration)
TRACKDOCK_OIDC_ISSUER=https://auth.example.com/application/o/trackdock
TRACKDOCK_OIDC_CLIENT_ID=...
TRACKDOCK_OIDC_CLIENT_SECRET=...
TRACKDOCK_OIDC_DISPLAY_NAME=Company SSO
```

---

## Workspace Structure & Documentation

<details>
<summary><strong>Monorepo Layout (<code>crates/</code>, <code>migrations/</code>, <code>web/</code>, <code>sdks/</code>, <code>deploy/</code>)</strong></summary>

```text
trackdock/
├── crates/
│   ├── trackdock-core/               # Domain models, QuerySpec AST, Port traits & config
│   ├── trackdock-ingest/             # /track ingestion, GeoIP/ASN/UA/AI-engine enrichment, sanitizer
│   ├── trackdock-worker/             # Sharded FIFO worker pool, local WAL, retries & alert webhooks
│   ├── trackdock-meta-orm/           # SeaORM 1.1 unified MetadataStore (SQLite & Postgres)
│   ├── trackdock-store-sqlite/       # L0 SQLite WAL EventStore (split pools + VACUUM backup)
│   ├── trackdock-store-pg/           # L1 PostgreSQL EventStore (daily partitions + COPY)
│   ├── trackdock-store-ch/           # L2 ClickHouse v25.3+ EventStore (native JSON)
│   ├── trackdock-store-conformance/  # Cross-engine synthetic conformance test suite
│   ├── trackdock-api/                # Axum 0.8 HTTP API, Auth/RBAC, Admin, Security, SSE, MCP, SPA & /td.js
│   └── trackdock-server/             # Single binary CLI (serve / seed / backup / migrate-* / import / mcp)
├── migrations/                       # SQLite, PostgreSQL & ClickHouse DDLs
├── web/                              # React 19 + TanStack Router/Query + Tailwind v4 + beUI SPA
├── sdks/                             # 12 MIT-licensed SDKs (Web, React, Vue, Solid, Next.js, Node, RN, Desktop, Python, Go, Swift, Kotlin)
├── deploy/                           # L0–L4 Docker Compose, Caddy overlay, trackdock.sh CLI & CH tuning
└── docs/specs/                       # Deep technical specs (architecture, DDL, GEO, protocols)
```

</details>

| Document | Purpose |
| :--- | :--- |
| [docs.trackdock.dev](https://docs.trackdock.dev) | Full user & self-hosting documentation (English & 中文) |
| [`CHANGELOG.md`](./CHANGELOG.md) | Release history & breaking changes |
| [`ARCHITECTURE.md`](./ARCHITECTURE.md) | L0–L4 topology, crate graph, dataflow & zero-downtime migration guide |
| [`SECURITY.md`](./SECURITY.md) | Threat model, ingestion controls, production hardening checklist & reporting |
| [`DESIGN.md`](./DESIGN.md) | Visual design system, tokens & component conventions |
| [`CONTRIBUTING.md`](./CONTRIBUTING.md) | Local dev workflow, contribution playbooks & PR checklist |
| [`AGENTS.md`](./AGENTS.md) | Engineering contract, invariants & verification commands |
| [`docs/specs/`](./docs/specs/) | Detailed Architecture, DDL, Protocol/Trait, and GEO specs |

## License

- **Server, storage engines & dashboard**: [AGPL-3.0-only](./LICENSE)
- **Client & server SDKs (`sdks/*`)**: [MIT](./sdks/web/LICENSE)
