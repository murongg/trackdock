# Trackdock

**Trackdock** is a high-performance, self-hostable product analytics and GEO (Generative Engine Optimization) platform built in **Rust**.

Start with a **single zero-dependency binary + SQLite (L0)** on a 512MB VPS, then progressively plug in **PostgreSQL (L1)**, **ClickHouse v25.3+ (L2)**, **NATS realtime broadcast (L3)**, and **Valkey / Redis (L4)** as your traffic scales — with zero frontend or SDK changes.

## Progressive Architecture (L0 → L4)

| Tier | Configuration | Stack | Typical Scale |
| :--- | :--- | :--- | :--- |
| **L0** | Zero config (`trackdock serve`) | SQLite (WAL) + in-process WAL / Moka | < 50K events/day |
| **L1** | `DATABASE_URL=postgres://...` | PostgreSQL (SeaORM meta + daily partitioned events + `COPY`) | < 500K events/day |
| **L2** | `+ EVENT_STORE_URL=clickhouse://...` | SQLite/PG (meta) + ClickHouse v25.3+ (native `JSON`) | 500K – 30M+ events/day |
| **L3** | `+ QUEUE_URL=nats://...` | + NATS realtime fan-out, local ingest WAL | Shared live updates |
| **L4** | `+ CACHE_URL` | + Valkey/Redis query cache | High-concurrency SaaS |

## Core Capabilities

- **Product & Web Analytics**: Overview, Realtime Live Stream & 170+ Country World Map, Custom Insights / Chart Studio, Multi-step Funnels, Retention Cohorts, Revenue Attribution (Stripe, Polar & Dodo Payments), Profiles Timeline, Session Replays, and Alerts.
- **GEO (Generative Engine Optimization)**: Built-in detection for 18 AI crawlers and AI-answer referrals (ChatGPT, Claude, Perplexity, Gemini, etc.), citation tracking, and AI visibility scoring.
- **Multi-Tenancy & Platform**: Organizations, RBAC (`owner`/`admin`/`member`/`viewer`), canonical slug URLs (`/$orgSlug/$projectSlug`), `web` / `app` / `backend` project types, Public Dashboard Shares, built-in **MCP** server (`trackdock mcp`), and 8 dashboard locales.
- **Multi-Platform SDKs (MIT)** include [Web, React, Vue, Solid, Next.js, React Native, desktop, Swift and Kotlin](#client-sdks), plus `@trackdock/node`, `trackdock` (Python) and `trackdock-go` (Go). The server also serves `/td.js`.

## Benchmarks (Trackdock L0–L4 vs OpenPanel, Plausible CE & Umami)

Measured on **Apple M3 Pro (12-core, 36 GB RAM)** with **100% synthetic data** (`100,000` events, `20,000` sessions, `5,000` users spanning **365 days**). Every ClickHouse-backed system (**Trackdock L2**, **OpenPanel v2.3.0**, and **Plausible CE**) ran on **ClickHouse 25.10-alpine**, while **Trackdock L1** and **Umami v3.5.1** ran on **PostgreSQL 15**. Analytical outputs were cross-verified to match exactly across engines (e.g., 365-day pageviews `65,089` across Trackdock L0/L1/L2, Plausible CE, and Umami; 90-day 3-step funnel `1625 → 40 → 0` across Trackdock and OpenPanel).

### Resource Footprint & Cold Boot (↓ lower is better)

| Metric | Trackdock L0 (SQLite) | Trackdock L1 (PG 15) | Trackdock L2 (PG + CH 25.10) | Trackdock L3 / L4 (+NATS / +Redis) | Plausible CE (Elixir + PG + CH 25.10) | Umami v3.5.1 (Node + PG 15) | OpenPanel v2.3.0 (Node + PG + CH 25.10 + Redis) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **App Artifact Size** | **35.86 MB** (binary) | **35.86 MB** | **35.86 MB** | **35.86 MB** | 65.6 MB | 316 MB | 1,434 MB (3 images) |
| **Cold Boot Ready** | **114 ms** | **189 ms** | **257 ms** | **191 / 153 ms** | 8.72 s | 16.15 s | 15.14 s |
| **App RAM (post-100K queries)** | 202.98 MB (incl. SQLite cache) | **22.86 MB** | **18.73 MB** | ~24.5 / 24.6 MB | 405.2 MiB | 285.4 MiB | 569.7 MiB (`api`+`worker`+`dash`) |
| **Full-Stack RAM (incl. DB/MQ)** | **202.98 MB** (zero deps) | ~58 MB | Shared CH | +19.5 / +10.8 MiB | 1,478.7 MiB (~1.44 GiB) | 476.4 MiB | 2,433.6 MiB (~2.38 GiB) |

### HTTP Ingestion Throughput (`POST /track` / `/api/event` / `/api/send`, 16 concurrent threads — `eps` ↑ higher is better, latency ↓ lower is better)

| Workload | Trackdock L0 | Trackdock L1 | Trackdock L2 | Trackdock L3 | Trackdock L4 | Plausible CE | Umami v3.5.1 | OpenPanel v2.3.0 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Single-Event** (`16t × 1,000`) | **4,005 eps**<br>(`2.86 / 16.4ms`) | **6,284 eps**<br>(`2.28 / 9.1ms`) | **5,041 eps**<br>(`2.72 / 14.7ms`) | **5,159 eps**<br>(`2.58 / 22.3ms`) | **4,460 eps**<br>(`3.04 / 15.6ms`) | 2,512 eps<br>(`5.14 / 16.9ms`) | 252 eps<br>(`53.4 / 315ms`) | 917 eps<br>(`15.3 / 40.0ms`) |
| **Batch-20** (`16t × 2,000`) | **63,840 eps**<br>(`4.48 / 6.2ms`) | **82,922 eps**<br>(`3.27 / 5.8ms`) | **74,968 eps**<br>(`3.71 / 6.4ms`) | **83,406 eps**<br>(`3.39 / 5.6ms`) | **70,533 eps**<br>(`4.00 / 6.5ms`) | Unsupported (`400`) | 752 eps<br>(`373 / 655ms`) | Unsupported (`400`) |

> Throughput in **`eps`** (events/sec, **↑ higher is better**); latency figures in parentheses show `P50 / P99` per HTTP request (**↓ lower is better**).

### 365-Day Analytical Read Queries (100K events / 20K sessions, Cold / Warm HTTP ms — ↓ lower is better)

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

### Raw ClickHouse 25.10 SQL Comparison (`system.query_log` — ↓ lower is better)

Excluding HTTP and API auth overhead, ClickHouse's own `system.query_log` across the identical 100K/365d benchmark suite demonstrates the underlying SQL efficiency of Trackdock's materialized rollups (`events_hourly_rollup`, `events_overview_hourly_rollup`, `events_daily_dim_rollup`), `windowFunnel` pushdown, and Singleflight coalescing:

| ClickHouse 25.10 Engine | Executed `SELECT`s (↓) | Avg SQL Duration (↓) | P50 Duration (↓) | Max SQL Duration (↓) | Total Rows Scanned (↓) |
| :--- | ---: | ---: | ---: | ---: | ---: |
| **Trackdock L2** | **23** | **12.52 ms** | **12 ms** | **32 ms** | **1,067,300** |
| **Plausible CE** | 76 | 52.33 ms | 60.5 ms | 134 ms | 8,101,996 |
| **OpenPanel v2.3.0** | 304 | 42.16 ms | 17 ms | 202 ms | 7,026,229 |

Reproduce the local 3-engine synthetic storage benchmark (100K events / 365 days):

```bash
# L0 SQLite only
cargo run --release -p trackdock-server --example bench

# Include L1 PostgreSQL and/or L2 ClickHouse
BENCH_PG_URL=postgres://user@127.0.0.1:5432/trackdock_bench \
BENCH_CH_URL=clickhouse://default@127.0.0.1:8123/trackdock_bench \
  cargo run --release -p trackdock-server --example bench
```

## Workspace Structure

```text
trackdock/
├── crates/
│   ├── trackdock-core/               # Domain models, QuerySpec AST, Port traits & config
│   ├── trackdock-ingest/             # /track ingestion, GeoIP/UA/AI-engine enrichment, sanitizer
│   ├── trackdock-worker/             # Sharded FIFO worker pool, local WAL, retries & alert webhooks
│   ├── trackdock-meta-orm/           # SeaORM 1.1 unified MetadataStore (SQLite & Postgres)
│   ├── trackdock-store-sqlite/       # L0 SQLite WAL EventStore (split pools + VACUUM backup)
│   ├── trackdock-store-pg/           # L1 PostgreSQL EventStore (daily partitions + COPY)
│   ├── trackdock-store-ch/           # L2 ClickHouse v25.3+ EventStore (native JSON)
│   ├── trackdock-store-conformance/  # Cross-engine synthetic conformance test suite
│   ├── trackdock-api/                # Axum 0.8 HTTP API, Auth/RBAC, SSE, MCP, embedded SPA & /td.js
│   └── trackdock-server/             # Single binary CLI (serve / seed / backup / migrate-* / mcp)
├── migrations/                       # SQLite, PostgreSQL & ClickHouse DDLs
├── web/                              # React 19 + TanStack Router/Query + Tailwind v4 + beUI SPA
├── sdks/                             # MIT SDKs for web frameworks, native apps and servers
├── deploy/                           # L0–L4 Docker Compose, trackdock.sh upgrade CLI & CH tuning
└── docs/specs/                       # Deep technical specs (architecture, DDL, GEO, protocols)
```

## Quickstart (L0 Zero-Config)

```bash
# Run all workspace tests (unit + SQLite conformance + API + worker + ingest)
cargo test --workspace

# Start Trackdock in L0 SQLite mode on http://localhost:3000 (with optional --seed)
cargo run -p trackdock-server -- serve --seed

# Check live engine topology
curl http://localhost:3000/healthz
```

On first boot (`TRACKDOCK_REQUIRE_AUTH=true` by default), visit `http://localhost:3000` to create the initial Owner account and workspace.

## Client SDKs

Open **Project Settings → SDK** for installation commands and snippets with your project’s public write ID. Keep client secrets on the server.

### React, Vue and Solid

Install `@trackdock/web` alongside your framework adapter:

```sh
pnpm add @trackdock/web @trackdock/react   # or @trackdock/vue / @trackdock/solid
```

Other published SDKs:

```sh
pnpm add @trackdock/nextjs                 # Next.js App Router + GEO middleware
pnpm add @trackdock/node                   # Node.js / Edge server SDK
pnpm add @trackdock/react-native           # React Native / Expo
pnpm add @trackdock/desktop                # Electron / Tauri desktop apps
pip install trackdock                      # Python (PyPI)
go get github.com/trackdock/trackdock-go   # Go module
# SwiftPM: https://github.com/trackdock/trackdock-swift.git
```

Import `createTrackdock`, `useTrackdock` and the provider or plugin from the adapter. Initialize one client in the browser entry point. In SSR apps, avoid sharing user state across requests. The caller owns the client and should call `td.destroy()` when permanently unmounting the app.

| Adapter | Root setup | Access |
| --- | --- | --- |
| [@trackdock/react](sdks/react) | `<TrackdockProvider value={td}><App /></TrackdockProvider>` | `useTrackdock()` inside a function component |
| [@trackdock/vue](sdks/vue) | `app.use(TrackdockPlugin, td)` before mount | `useTrackdock()` in `setup()` |
| [@trackdock/solid](sdks/solid) | `<TrackdockProvider value={td}><App /></TrackdockProvider>` | `useTrackdock()` inside a child component |

### TypeScript client methods

| Action | Web, React Native and desktop clients | Next.js named exports |
| --- | --- | --- |
| Record a screen | `td.screenView('/Editor')` | `trackScreenView('/Editor')` |
| Sign in | `td.identify({ profileId })` | `identifyUser(profileId)` |
| Link a known device | `td.alias(profileId, deviceId)` | `aliasUser(profileId, deviceId)` |
| Set context | `td.setGlobalProperties({ plan })` | `setGlobalProperties({ plan })` |
| Record an event | `td.track('exported', { format })` | `trackEvent('exported', { format })` |
| Update counters | `td.increment('exports')`, `td.decrement('credits', 2)` | `increment('exports')`, `decrement('credits', 2)` |
| Confirm a purchase | `td.revenue(12, 'USD')` | `trackRevenue(12, 'USD')` |
| Report AI usage | `td.trackAiGeneration(usage)` | `trackAiGeneration(usage)` |
| Sign out | `td.clear()` | `clear()` |

In Next.js, render the script built with `buildTrackdockScriptProps` once in your layout. Call the helpers from client event handlers. Calls queue until `/td.js` loads and do nothing during server rendering. With automatic screen tracking enabled, reserve manual screen views for navigation the script cannot observe.

For automatic browser events from React, mount `Trackdock` from `@trackdock/react` once in the application layout.

```tsx
<Trackdock
  clientId="td_pub_demo"
  apiUrl="https://analytics.example.test/track"
  excludePaths={['/admin/*', '/signin']}
  redactParams={['invite']}
  trackScreenViews
  trackOutgoingLinks
  trackAttributes
/>
```

`excludePaths` matches exact paths or a subtree ending in `/*`, including its root. The Web and Next.js SDKs remove `token`, `key`, `email`, and any additional `redactParams` from tracked URL query strings. For event attributes, continue to pass only the data you intend to collect.

For manually tracked events, reuse the same `eventId` when retrying a business action. Each ID may be up to 128 bytes. Trackdock deduplicates within a project and event name for at least seven days from first receipt. Public submissions and submissions with a verified client secret use separate scopes. Send each confirmed payment from a single source, preferably your backend with its client secret. Use the last options argument with the Web and Next.js helpers or set `eventId` on the existing Node options object. The Trackdock ingest API reports duplicate submissions in `duplicates`.

```ts
const td = createTrackdock<{ signup: { plan: 'free' | 'paid' } }>({ clientId: 'td_pub_demo' });
td.track('signup', { plan: 'free' }, { eventId: 'synth_signup_001' });
```

In Next.js, augment the `TrackdockEvents` interface from `@trackdock/nextjs` to type calls to `trackEvent`.

On React Native and desktop, call `td.appLaunch()` once per launch. Desktop `alias(profileId)` defaults to the installation ID. Use distinct profile and device IDs. Desktop `clear()` resets the active profile and global properties while keeping the installation ID and queued events. Use `clearIdentity()` to retain global properties.

Pass measured usage once per generation. Avoid including prompts or responses in custom properties.

```ts
const usage = {
  model: 'synth_model', provider: 'synth_provider',
  inputTokens: 120, outputTokens: 40, costUsd: 0.002, latencyMs: 350,
  properties: { feature: 'draft' },
};
```

### Visitor networks

Set `TRACKDOCK_ASN_DB=./data/GeoLite2-ASN.mmdb` on the server and restart it. For web, mobile and desktop events, Trackdock looks up the request IP locally and stores `network_provider` (the network organization) and `asn` (for example `AS64500`). Forwarded IP headers only apply with `TRACKDOCK_TRUST_PROXY=true` behind a trusted proxy. No client SDK changes or crawler verification are required. The lookup adds no raw IP to the event. Historical events, server events, webhooks and unknown networks have empty fields.

In Overview, switch between provider and ASN or select a row to filter. Each percentage uses all distinct visitors in the filtered period, including unknown networks. A visitor using multiple networks can appear in multiple rows. Realtime, event details and profile timelines show the network for each visit. Both fields are also available in chart dimensions and exports.

### Crawler source IP (server SDKs)

Each crawler hit can carry one original IPv4 or IPv6 address. Use `clientIp` in Next.js and Node.js, `ClientIP` in Go, or `client_ip` in Python. Missing addresses, malformed values and proxy chains are omitted without dropping the hit.

Use an HTTPS endpoint. When enabled, the SDK sends the raw address as `client_ip` in the request body to `/v1/ingest/crawlers`. Create a dedicated Write client and keep its secret on the reporting server. Trackdock only processes the IP when the client secret matches. Reports using a public ID alone still count as unverified. The original IP is discarded before queuing the hit.

Enable either option independently on the Trackdock server and restart it.

```dotenv
TRACKDOCK_VERIFY_CRAWLERS=true
TRACKDOCK_ASN_DB=./data/GeoLite2-ASN.mmdb
```

- Verification is off by default. When enabled, Trackdock fetches ranges from [OpenAI](https://developers.openai.com/api/docs/bots), [Perplexity](https://docs.perplexity.ai/docs/resources/perplexity-crawlers) and [Anthropic](https://claude.com/crawling/bots.json) at startup and daily. It retries failures hourly. No client IP is sent to these providers.
- A matching User-Agent and published range give a verified result. An address outside the listed ranges indicates possible spoofing. Missing, unsupported or conflicting evidence stays unverified, as do older records and feeds last refreshed over 48 hours ago. Verification depends on the reporting server supplying the correct IP.
- Supply a local [GeoLite2 ASN](https://dev.maxmind.com/geoip/docs/databases/asn/) database for optional network labels. Network ownership alone does not verify a bot.
- `POST /v1/geo/crawlers/summary` retains `by_bot` totals and adds `by_source` rows grouped by bot, intent, verification and network.

For Next.js, enable header lookup only if the origin accepts requests exclusively through a trusted proxy that **overwrites** the selected header. Otherwise omit `trustedIpHeader` and supply a trusted `clientIp` directly when available. Explicit addresses take precedence.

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

### Swift and Kotlin

Both clients accept the server base URL and append `/track`. Each async call sends one request and surfaces transport and HTTP errors. Handle failures in your app. These clients have no offline queue or automatic retry. Keep one client per app session. Pass a stable, app-scoped `deviceId` for continuity across restarts. The default UUID lasts for the client lifetime. `clear()` removes the local profile ID and keeps the device ID.

**Swift** supports iOS 15+ and macOS 12+. Add [sdks/swift](sdks/swift) as a local Swift package in Xcode and link the `Trackdock` product.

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

**Kotlin** targets Android with JDK 17. Include [sdks/kotlin](sdks/kotlin) as a Gradle composite build, add the Android `INTERNET` permission and call the client from a coroutine. Network I/O runs on `Dispatchers.IO`.

```kotlin
// settings.gradle.kts
includeBuild("../trackdock/sdks/kotlin")

// app/build.gradle.kts
dependencies { implementation("io.trackdock:trackdock:0.1.0") }
```

```kotlin
import io.trackdock.Trackdock

val td = Trackdock("td_pub_demo", "https://analytics.example.test")

suspend fun onSignIn(profileId: String) {
    td.identify(profileId)
    td.screenView("Home")
}
```

Both packages expose `appLaunch`, `screenView`, `track`, `identify`, `alias`, `increment`, `decrement`, `revenue`, `trackAiGeneration` and `clear`. Use JSON-compatible event properties. The native `alias(profileId)` call links the current device to a distinct profile ID.

## Docker Deployment & Progressive Upgrades (`L0 → L1 → L2 → L3 → L4`)

Install in one line (downloads `deploy/trackdock.sh` + compose files into `./trackdock/deploy/`, generates random secrets, fetches offline GeoIP City & ASN `.mmdb` databases automatically with graceful offline fallback, and starts Trackdock — pass `--no-geoip` to skip):

```bash
# One-line install (default L0 SQLite; pass l1/l2/l3/l4 for higher tiers)
curl -fsSL https://trackdock.dev/install.sh | bash

# Fresh VPS with automatic Caddy HTTPS (ports 80/443 free)
curl -fsSL https://trackdock.dev/install.sh | bash -s -- l0 --domain analytics.example.com --proxy caddy

# Shared VPS (ports 80/443 already used by host Nginx/Caddy) — binds 127.0.0.1:3100 + generates Nginx config
curl -fsSL https://trackdock.dev/install.sh | bash -s -- l1 --port 3100 --domain analytics.example.com --proxy nginx

# Or download ./trackdock/deploy/* without starting containers
curl -fsSL https://trackdock.dev/install.sh | bash -s -- --download-only
```

Then use [`deploy/trackdock.sh`](./deploy/trackdock.sh) to configure/switch reverse proxies (`caddy`, `nginx`, `caddy-host`, `none`), refresh offline GeoIP/ASN databases (`geoip`), upgrade between tiers with automatic backup + metadata/event migration, or update Trackdock in-place:

```bash
cd trackdock

# Configure HTTPS reverse proxy anytime (auto-sets TRACKDOCK_TRUST_PROXY, TRACKDOCK_PUBLIC_URL, 127.0.0.1 bind)
./deploy/trackdock.sh proxy caddy --domain analytics.example.com --email ops@example.com
./deploy/trackdock.sh proxy nginx --domain analytics.example.com --port 3100
./deploy/trackdock.sh proxy caddy-host --domain analytics.example.com --port 3100

# Refresh offline GeoIP City & ASN databases anytime (auto-run during fresh install)
./deploy/trackdock.sh geoip

# 1. Preview an upgrade plan safely without making changes
./deploy/trackdock.sh upgrade l1 --dry-run

# 2. Upgrade L0 -> L1 (backup -> start PG 17 -> drain WAL -> migrate-meta + migrate-store -> verify /healthz)
./deploy/trackdock.sh upgrade l1

# 3. Upgrade L1 -> L2 (adds ClickHouse 25.10 + backfills historical events) or jump directly to L4 (+NATS +Valkey)
./deploy/trackdock.sh upgrade l2 --days 365
./deploy/trackdock.sh upgrade l4

# 4. Upgrade Trackdock app version in-place on the current tier (with pre-upgrade backup)
./deploy/trackdock.sh update --image ghcr.io/trackdock/trackdock:v0.3.0

# Day-2 operations
./deploy/trackdock.sh status
./deploy/trackdock.sh backup
./deploy/trackdock.sh logs
```

## Migrating From OpenPanel, Plausible CE, or Umami

Trackdock includes built-in idempotent importers that migrate historical metadata, events, sessions, custom properties, and profiles into any Trackdock tier (`L0` SQLite, `L1` PostgreSQL, or `L2` ClickHouse), while automatically enriching GEO AI-search referrals (`chatgpt`, `perplexity`, `claude`, `gemini`, etc.).

```bash
# 1. OpenPanel v2.x -> Trackdock (preserves original client_id & scrypt client_secret — zero SDK key rotation!)
trackdock import openpanel \
  --pg "postgres://postgres:pw@openpanel-db:5432/openpanel" \
  --ch "http://default:@openpanel-ch:8123/openpanel" \
  --days 365

# 2. Plausible CE -> Trackdock (sites, events_v2, sessions_v2, custom meta props)
trackdock import plausible \
  --pg "postgres://postgres:pw@plausible-db:5432/plausible_db" \
  --ch "http://default:@plausible-ch:8123/plausible_events_db" \
  --days 365

# 3. Umami v2/v3 (PostgreSQL) -> Trackdock (websites, sessions, website_event, event_data)
trackdock import umami \
  --pg "postgres://umami:pw@umami-db:5432/umami" \
  --days 365
```

### Keep the OpenPanel SDK

Use the imported write client ID or copy a public write ID from **Project Settings → SDK → Web → OpenPanel**. Set `apiUrl` to the Trackdock **base URL**. The [OpenPanel Web SDK](https://openpanel.dev/docs/sdks/web) appends `/track`. Check the project's allowed origins before switching traffic. Preview historical imports with `--dry-run` and avoid sending the same events to both destinations during cutover.

```ts
import { OpenPanel } from '@openpanel/web' // tested with 1.5.0 and @openpanel/sdk 1.4.0

// Initialize once in the browser after consent.
const op = new OpenPanel({
  clientId: 'td_pub_demo',
  apiUrl: 'https://events.example.test',
  trackScreenViews: true,
})
await op.identify({ profileId: 'synth_user', properties: { plan: 'demo' } })
await op.upsertGroup({ id: 'synth_org', name: 'Demo', type: 'company' })
await op.setGroup('synth_org')
await op.track('export_completed', { format: 'csv' })
```

For the [script tag](https://openpanel.dev/docs/sdks/script), keep the existing `window.op` queue with `init` first. Load `https://events.example.test/op1.js` and remove or update any old `apiUrl`. By default the script uses its own host for ingestion and loads `/op1-replay.js` locally when recording is enabled. The SDK's `disabled` option queues events until `ready()` and `waitForProfile` queues them until identification. Delay initialization itself if collection must only begin after consent.

| OpenPanel input | Trackdock behavior |
| --- | --- |
| Events, profiles and counters | Maps page URLs, UTM tags, referrers, timestamps and device IDs. Single web events return `deviceId` and `sessionId`. Server events do not start browsing sessions. |
| [Revenue](https://openpanel.dev/docs/revenue-tracking) | Live OpenPanel `__revenue` uses minor units with USD as the default. `op.pendingRevenue(2000)` followed by `op.flushRevenue()` records USD 20. Native Trackdock revenue uses major units. A public write ID can report revenue, so use signed billing webhooks for verified payments. |
| [Groups](https://openpanel.dev/docs/api/track) | Stores group metadata per project. Events retain the supplied IDs in `props.groups`. Use `props.group_id`, `props.group_name` and `props.group_type` for the first group. HTTP callers must supply groups on each event. |
| Replay | Send each rrweb chunk or group upsert separately. The request limit is 1 MiB including JSON escaping. For npm, set `sessionReplay.maxPayloadBytes` to `491520` to match the hosted script. The recorder drops individual frames larger than this limit. |
| AI | Maps generation, embedding, span and trace to `$ai_*` events. Use `props.trace_id` and `props.span_id` to correlate them. Supply costs explicitly. Top-level prompts, outputs, tools and error messages are omitted. Keep sensitive text out of custom properties. |

This compatibility layer covers ingestion. Trackdock uses its own queries and dashboards. Rebuild the dashboard before building the server to include both OpenPanel scripts.

## Social Login & OIDC SSO

Email + password login is enabled by default. Configure any combination of the following environment variables to automatically display **GitHub**, **Google**, or generic **OIDC SSO** (Authentik, Authelia, Pocket ID, Keycloak, Okta, etc.) buttons on `/login` — with PKCE (`S256`), double-submit `state` CSRF protection, verified-email enforcement, and zero extra Node/Auth runtime processes:

```env
# Public base URL used to build OAuth callback URLs (alias: DASHBOARD_URL)
TRACKDOCK_PUBLIC_URL=https://analytics.example.com

# GitHub OAuth (callback: ${TRACKDOCK_PUBLIC_URL}/v1/auth/oauth/github/callback)
# OpenPanel aliases GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET are also supported
TRACKDOCK_OAUTH_GITHUB_CLIENT_ID=...
TRACKDOCK_OAUTH_GITHUB_CLIENT_SECRET=...

# Google OAuth (callback: ${TRACKDOCK_PUBLIC_URL}/v1/auth/oauth/google/callback)
# OpenPanel aliases GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are also supported
TRACKDOCK_OAUTH_GOOGLE_CLIENT_ID=...
TRACKDOCK_OAUTH_GOOGLE_CLIENT_SECRET=...

# Generic OIDC SSO (auto-discovers /.well-known/openid-configuration)
# Callback: ${TRACKDOCK_PUBLIC_URL}/v1/auth/oauth/oidc/callback
TRACKDOCK_OIDC_ISSUER=https://auth.example.com/application/o/trackdock
TRACKDOCK_OIDC_CLIENT_ID=...
TRACKDOCK_OIDC_CLIENT_SECRET=...
TRACKDOCK_OIDC_DISPLAY_NAME=Company SSO
```

## Documentation & Specifications

- [`AGENTS.md`](./AGENTS.md) — Engineering contract, workspace map, SQL/security invariants & verification commands
- [`DESIGN.md`](./DESIGN.md) — Visual design system, tokens, beUI component rules & layout conventions
- [`ARCHITECTURE.md`](./ARCHITECTURE.md) — L0–L4 topology, crate graph, dataflow & zero-downtime migration guide
- [`SECURITY.md`](./SECURITY.md) — Threat model, production hardening checklist & vulnerability reporting
- [`CONTRIBUTING.md`](./CONTRIBUTING.md) — Local dev workflow, contribution playbooks & PR checklist
- [`docs/specs/`](./docs/specs/) — Detailed Architecture, DDL, Protocol/Trait, and GEO specs

## License

- **Server, storage engines & dashboard**: [AGPL-3.0-only](./LICENSE)
- **Client & server SDKs (`sdks/*`)**: [MIT](./sdks/web/LICENSE)
