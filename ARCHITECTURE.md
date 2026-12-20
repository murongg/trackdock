# ARCHITECTURE.md — Trackdock System Architecture

This document summarizes Trackdock's runtime architecture, crate boundaries, dataflow, progressive L0–L4 scaling tiers, and zero-downtime migration design. For exhaustive DDL, protocol schemas, and GEO design specs, see [`docs/specs/`](./docs/specs/).

---

## 1. Design Goals

1. **Zero-Config L0 Entry**: A single Rust binary (`trackdock`) boots with zero external infrastructure (embedded React SPA + `/td.js` + SQLite WAL + in-process durable WAL queue + Moka cache + local object storage).
2. **Orthogonal Progressive Upgrades (L0 → L4)**: Plug in PostgreSQL, ClickHouse v25.3+, NATS realtime broadcast, or Valkey/Redis purely via environment variables — with zero frontend or SDK changes.
3. **Strict Hexagonal Isolation**: Analytical queries compile from a single `QuerySpec` AST across SQLite, PostgreSQL, and ClickHouse; metadata uses a single SeaORM layer (`trackdock-meta-orm`).
4. **OpenPanel Parity + Native GEO**: Full product analytics (trends, breakdowns, funnels, retention, profiles, revenue attribution, session replays, alerts, public shares, MCP) plus first-class AI crawler/citation analytics (GEO).

---

## 2. Progressive Scaling Matrix (L0 → L4)

| Tier | Trigger Env Vars | Metadata Store | Event Store | Ingest Queue & Live Bus | Query Cache | Replay Storage | Compose File |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **L0** | *(none)* | SQLite (SeaORM) | SQLite (WAL, split pools) | In-process WAL + Broadcast | Moka (in-process) | Event store | [`deploy/docker-compose.l0.yml`](./deploy/docker-compose.l0.yml) |
| **L1** | `DATABASE_URL=postgres://...` | PostgreSQL (SeaORM) | PostgreSQL (daily partitions + `COPY`) | In-process WAL + Broadcast | Moka (in-process) | Event store | [`deploy/docker-compose.l1.yml`](./deploy/docker-compose.l1.yml) |
| **L2** | `+ EVENT_STORE_URL=clickhouse://...` | SQLite or PostgreSQL | ClickHouse v25.3+ (native `JSON`) | In-process WAL + Broadcast | Moka (in-process) | Event store | [`deploy/docker-compose.l2.yml`](./deploy/docker-compose.l2.yml) |
| **L3** | `+ QUEUE_URL=nats://...` | PostgreSQL | ClickHouse v25.3+ | In-process WAL + NATS pub/sub | Moka or Valkey/Redis | Event store | [`deploy/docker-compose.l3.yml`](./deploy/docker-compose.l3.yml) |
| **L4** | `+ CACHE_URL` | PostgreSQL | ClickHouse v25.3+ | In-process WAL + NATS pub/sub | Valkey / Redis (`SCAN+DEL`) | Event store | [`deploy/docker-compose.l4.yml`](./deploy/docker-compose.l4.yml) |

> SQLite metadata can be combined with ClickHouse events. The binary runs all roles together. Split process modes and S3 replay storage are not active. Check `/healthz` for the running queue, realtime bus, cache and replay storage.

---

## 3. Workspace Crate Dependency Graph

```mermaid
flowchart TD
    Server["trackdock-server (CLI & runtime wiring)"]
    Api["trackdock-api (Axum HTTP, Auth, SSE, MCP, rust-embed SPA)"]
    Ingest["trackdock-ingest (Normalization, UA, GeoIP, AI Bot GEO)"]
    Worker["trackdock-worker (Sharded FIFO, WAL, Retries, Alert Webhooks)"]
    MetaOrm["trackdock-meta-orm (SeaORM 1.1: SQLite & PG MetadataStore)"]
    Sqlite["trackdock-store-sqlite (L0 EventStore)"]
    Pg["trackdock-store-pg (L1 EventStore)"]
    Ch["trackdock-store-ch (L2 EventStore)"]
    Conf["trackdock-store-conformance (Cross-engine test suite)"]
    Core["trackdock-core (Domain Types, QuerySpec AST, Port Traits, Config)"]

    Server --> Api
    Server --> Ingest
    Server --> Worker
    Server --> Sqlite
    Server --> Pg
    Server --> Ch
    Server --> Core

    Api --> Ingest
    Api --> Worker
    Api --> Core

    Worker --> Core
    Ingest --> Core

    Sqlite --> MetaOrm
    Pg --> MetaOrm
    MetaOrm --> Core
    Sqlite --> Core
    Pg --> Core
    Ch --> Core

    Conf --> Core
    Conf --> Sqlite
```

### Crate Responsibilities
- **`trackdock-core`**: Shared domain DTOs (`NormalizedEvent`, `Profile`, `Session`, `Project`, `Organization`, `Dashboard`, `SavedChart`, `AlertRule`, `PublicShare`, `ReplaySegment`, `RevenueSummary`), `QuerySpec` AST, `TrackdockConfig`, and async port traits (`MetadataStore`, `EventStore`, `RealtimeBroker`, `CacheStore`).
- **`trackdock-ingest`**: Validates & normalizes `/track` payloads (`track`, `identify`, `increment`, `decrement`, `alias`, `revenue`), performs privacy-preserving daily-salted BLAKE3 `device_id` derivation, User-Agent parsing, offline MaxMind GeoIP2 lookup, UTM/referrer parsing, and 18-engine AI crawler & AI-referral classification (GEO).
- **`trackdock-worker`**: Routes normalized events by `xxh3(project_id, identity_key)` to sharded FIFO workers so per-user ordering (`anonymous → identify → track`) is preserved. Persists an append-only local WAL before acknowledging ingestion, flushes batches with bounded exponential backoff, retains failed batches via `mark_failed`, broadcasts live events, and evaluates both event-driven and 30-second scheduled alerts (`metric_threshold`, `funnel_drop`, `digest`).
- **`trackdock-meta-orm`**: Unified SeaORM 1.1 implementation of `MetadataStore` over both SQLite and PostgreSQL (12 entities: organizations, memberships, invites, users, auth sessions, projects, clients, dashboards, saved charts, alerts, public shares, `system_state`), plus full lossless `MetaSnapshot` export/import.
- **`trackdock-store-sqlite` / `trackdock-store-pg` / `trackdock-store-ch`**: Engine-specific `EventStore` implementations compiling `QuerySpec` into parameterized SQLite SQL, PostgreSQL SQL (`COPY` bulk ingest + daily range partitions + regex-guarded JSONB `#>>`), or ClickHouse HTTP parameterized queries (native `JSON`, `windowFunnel`, `identity_map` joins).
- **`trackdock-store-conformance`**: Synthetic contract test suite verifying behavioral parity across engines.
- **`trackdock-api`**: Axum 0.8 HTTP server hosting ingestion endpoints (`/track`, `/e`, `/ingest`, `/replays`), analytics & platform REST APIs, SSE live streams, Stripe/Polar billing webhooks, JSON-RPC MCP server, embedded React SPA (`web/dist`), and embedded browser SDK (`/td.js`, `/op1.js`).
- **`trackdock-server`**: CLI entry point (`serve`, `seed`, `backup`, `migrate-meta`, `migrate-store`, `mcp`), graceful `SIGINT`/`SIGTERM` drain, 6-hour background maintenance scheduler (`run_maintenance`), and optional `DualEventStore` cutover wrapper.

---

## 4. End-to-End Event & Query Dataflow

```mermaid
flowchart LR
    SDK["SDKs (web/node/nextjs/rn/python/go) & /td.js"]
    IngestAPI["POST /track | /e | /ingest"]
    Norm["trackdock-ingest (Auth + CORS + GeoIP + UA + GEO AI Bot)"]
    WAL["Durable Queue (Local WAL)"]
    Shards["Sharded FIFO Workers (hash by project + profile)"]
    Store["EventStore (SQLite / Postgres / ClickHouse)"]
    Live["RealtimeBroker (Broadcast or NATS Core) -> SSE"]
    QueryAPI["Analytics API + CacheStore (Moka / Redis)"]
    UI["Embedded React SPA / MCP / Public Share"]

    SDK --> IngestAPI --> Norm --> WAL --> Shards
    Shards -->|Batch Flush| Store
    Shards -->|Live Fanout| Live --> UI
    Store --> QueryAPI --> UI
```

### Graceful Shutdown & Crash Durability
- On `SIGINT` or `SIGTERM`, `trackdock serve` stops accepting new HTTP connections, drains in-flight sharded worker batches to the `EventStore`, and checkpoints the local WAL before exiting.
- On unexpected crash, unacknowledged WAL records are automatically replayed at startup; deterministic `event_id` / `segment_id` keys keep replayed writes idempotent.

---

## 5. Multi-Tenancy, Auth & Project Types

- **Hierarchy**: `User` ↔ `Organization` (via `org_memberships`: `owner` | `admin` | `member` | `viewer`) → `Project` (`slug`, `project_type`: `web` | `app` | `backend`) → `Client` (`write` | `read` | `root` API keys with optional `cors_origins`).
- **Bootstrap**: First startup with `TRACKDOCK_REQUIRE_AUTH=true` (default) routes users to `/setup` to create the initial `owner` account and default organization.

---

## 6. Zero-Downtime Engine Upgrades & Migrations

Trackdock supports moving across tiers without losing historical data or UUIDs:

1. **Metadata Migration (`SQLite ↔ PostgreSQL`)**:
   ```bash
   trackdock migrate-meta \
     --from sqlite://./data/trackdock.db \
     --to postgres://trackdock:pass@localhost:5432/trackdock
   ```
   Exports all 12 SeaORM entities as a consistent `MetaSnapshot` preserving exact UUIDs, password hashes, API keys, slugs, and `system_state`.

2. **Live Event Store Cutover (`SQLite/PG → ClickHouse`)**:
   - **Step 1 (Dual-Write)**: Set `TRACKDOCK_DUAL_WRITE_EVENT_STORE_URL=clickhouse://...` (with `TRACKDOCK_DUAL_READ_SECONDARY=false`) so new events land in both stores while reads stay on the primary.
   - **Step 2 (Historical Backfill)**: Run:
     ```bash
     trackdock migrate-store \
       --from postgres://... \
       --to clickhouse://localhost:8123/trackdock \
       --meta postgres://... \
       --days 365
     ```
     Streams historical events, rebuilds sessions/profiles/counters/aliases, and paginates `replay_segments` idempotently.
   - **Step 3 (Verify & Cutover)**: Flip `TRACKDOCK_DUAL_READ_SECONDARY=true` to validate queries against ClickHouse, then promote `EVENT_STORE_URL=clickhouse://...` and remove dual-write variables.

3. **Online SQLite Backup (L0)**:
   ```bash
   trackdock backup ./backups/trackdock-$(date +%Y%m%d).db
   ```
   Uses SQLite `VACUUM INTO` for a consistent hot snapshot without stopping writes.

---

## 7. Deep Technical Specifications

- [`docs/specs/trackdock-architecture.md`](./docs/specs/trackdock-architecture.md) — Detailed module & concurrency architecture
- [`docs/specs/trackdock-ddl.md`](./docs/specs/trackdock-ddl.md) — SQLite, PostgreSQL & ClickHouse schemas and indexing strategy
- [`docs/specs/trackdock-protocols-and-traits.md`](./docs/specs/trackdock-protocols-and-traits.md) — Ingestion protocol, `QuerySpec`, and Rust traits
- [`docs/specs/trackdock-geo.md`](./docs/specs/trackdock-geo.md) — GEO (AI bot detection, citation attribution & scoring)

## Revenue and retry semantics

Metrics and profiles return `revenue_by_currency` in major units. `total_revenue` is a compatibility scalar and is zero when multiple currencies are present. Use a currency filter or group by currency for revenue charts. `XXX` denotes an unknown unit. The default ClickHouse read path uses `FINAL` because incremental materialized views count retried inserts before deduplication. `TRACKDOCK_CH_SELECT_FINAL=false` enables rollups for pipelines that guarantee single writes.

Deletion drains each local worker shard and forgets active sessions before erasing records. Independent server processes have separate WALs. Coordinate writers when erasing records across instances. The counter operation ledger is retained with its profile for retry deduplication.
