# AGENTS.md — Trackdock Engineering & Agent Contract

This file defines the canonical engineering rules, repository map, verification commands, and architectural invariants for **Trackdock** (both human contributors and coding agents).

Read the companion specs when working in their domains:
- UI / Visual / Component System: [`DESIGN.md`](./DESIGN.md)
- System Architecture & Dataflow: [`ARCHITECTURE.md`](./ARCHITECTURE.md)
- Security & Threat Model: [`SECURITY.md`](./SECURITY.md)
- Local Dev & PR Workflow: [`CONTRIBUTING.md`](./CONTRIBUTING.md)
- Deep Technical Specs: [`docs/specs/`](./docs/specs/)

---

## 1. Project Identity & Licensing Boundaries

**Trackdock** is a self-hostable, single-binary **Rust** product analytics and GEO (Generative Engine Optimization) platform with progressive L0–L4 scaling (`SQLite → PostgreSQL → ClickHouse → NATS JetStream → Valkey/Redis + S3`).

- **Server, storage engines, migrations, and dashboard (`crates/`, `migrations/`, `web/`, `deploy/`)**: **`AGPL-3.0-only`** ([`LICENSE`](./LICENSE)).
- **Client & server SDKs (`sdks/*`)**: **`MIT`** (keep SDKs strictly decoupled from server crates so downstream users can bundle them under permissive terms).

---

## 2. Repository Map

```text
trackdock/
├── crates/
│   ├── trackdock-core/              # Domain models, QuerySpec AST, Port traits, TrackdockConfig
│   ├── trackdock-ingest/            # /track normalization, UA/GeoIP/AI-bot enrichment, sanitizer
│   ├── trackdock-worker/            # Sharded FIFO worker pool, local WAL, retries, alert webhooks
│   ├── trackdock-meta-orm/          # SeaORM 1.1 unified MetadataStore (SQLite & Postgres, 12 entities)
│   ├── trackdock-store-sqlite/      # L0 SQLite WAL EventStore (split read/write pools, VACUUM INTO)
│   ├── trackdock-store-pg/          # L1 PostgreSQL EventStore (daily partitions, COPY bulk insert)
│   ├── trackdock-store-ch/          # L2 ClickHouse v25.3+ EventStore (native JSON, windowFunnel)
│   ├── trackdock-store-conformance/ # Shared synthetic cross-engine conformance suite
│   ├── trackdock-api/               # Axum 0.8 HTTP API, Auth/RBAC, SSE, MCP, embedded SPA & /td.js
│   └── trackdock-server/            # Single binary CLI (serve / seed / backup / migrate-* / mcp)
├── migrations/
│   ├── sqlite/                      # 0001..0006 SQLite DDLs
│   ├── postgres/                    # 0001..0006 PostgreSQL DDLs
│   └── clickhouse/                  # 0001_core_tables.sql
├── web/                             # React 19 + TanStack Router + TanStack Query + Tailwind v4 + beUI
├── sdks/
│   ├── web/                         # @trackdock/web (TypeScript browser SDK + /td.js bundle)
│   ├── node/                        # @trackdock/node (Node.js / Edge server SDK)
│   ├── nextjs/                      # @trackdock/nextjs (App Router / Pages Router integration)
│   ├── react-native/                # @trackdock/react-native (Mobile SDK)
│   ├── python/                      # trackdock (Python server SDK)
│   └── go/                          # trackdock-go (Go server SDK)
├── deploy/                          # docker-compose.l0..l3.yml + ClickHouse tuning configs
└── docs/specs/                      # Architecture, DDL, GEO, and Protocol/Trait specifications
```

---

## 3. Canonical Build, Run & Verification Commands

Before claiming any behavior-changing task complete, run the relevant commands fresh and verify passing output:

```bash
# 1. Frontend typecheck & production bundle (embedded into trackdock-api via rust-embed)
pnpm --dir web build

# 2. Rust workspace tests (unit + SQLite conformance + API + worker + ingest)
cargo test --workspace

# 3. Release/dev binary build check (must compile cleanly with 0 warnings)
cargo build -p trackdock-server

# 4. SDK verification (run when touching sdks/* or ingestion protocol)
pnpm --dir sdks/web build && node --test sdks/web/test/*.mjs
pnpm --dir sdks/node build && node --test sdks/node/test/*.mjs
./web/node_modules/.bin/tsc -p sdks/nextjs/tsconfig.json && node --test sdks/nextjs/test/*.mjs
./web/node_modules/.bin/tsc -p sdks/react-native/tsconfig.json && node --test sdks/react-native/test/*.mjs
(cd sdks/python && python3 -B -m unittest discover -s tests -v)
(cd sdks/go && go test -v ./...)
# Note: on macOS with Go 1.21.x, use: (cd sdks/go && go test -ldflags=-linkmode=external -v ./...)
```

The server embeds `web/dist` via `rust-embed` and `crates/trackdock-api/assets/td.js` via `include_str!`. Rebuild the dashboard before compiling the server. The browser SDK build is separate and does not update the embedded script. Verify `/td.js` independently.

---

## 4. Architectural & Modularity Invariants

1. **Hexagonal Port Boundaries (`trackdock-core`)**
   - `trackdock-api` and `trackdock-worker` must depend ONLY on traits in `trackdock-core` (`MetadataStore`, `EventStore`, `IngestQueue`, `RealtimeBroker`, `CacheStore`, `ObjectStorage`).
   - Never import SQLite, PostgreSQL, or ClickHouse client types inside `trackdock-api`.
2. **Unified `QuerySpec` AST**
   - All analytical queries (`Overview`, `Trend`, `Breakdown`, `Funnel`, `Retention`, `ProfileList`, `ProfileTimeline`, `EventList`, `GeoOverview`, `Revenue`) are expressed as typed Rust structs in `trackdock-core`.
   - Each storage crate compiles `QuerySpec` into its native dialect. Never assemble engine-specific SQL in HTTP handlers.
3. **Cross-Engine Parity (`trackdock-store-conformance`)**
   - Any new analytical metric, filter operator, aggregation (`MetricAgg`), or GDPR behavior **must** be implemented identically across all 3 engines (`trackdock-store-sqlite`, `trackdock-store-pg`, `trackdock-store-ch`) and covered by `trackdock-store-conformance`.
4. **Metadata Single Source of Truth (`trackdock-meta-orm`)**
   - All metadata CRUD (organizations, memberships, invites, users, sessions, projects, clients, dashboards, charts, alerts, shares, `system_state`) goes through `SeaOrmMetaStore` in `trackdock-meta-orm`.
   - Whenever adding a table or column to metadata, update **all three**: `migrations/sqlite/`, `migrations/postgres/`, and `crates/trackdock-meta-orm/src/entities.rs` (plus `MetaSnapshot` in `migrate-meta` so lossless SQLite ↔ PG migration stays intact).
5. **Progressive Zero-Config Guarantee**
   - `trackdock serve` with zero environment variables must always boot cleanly in L0 SQLite mode (`in_process_wal` + `moka` + `local_fs`). Optional tiers (PG, ClickHouse, NATS, Redis/Valkey, S3) activate solely via environment variables without breaking L0.

---

## 5. Database & SQL Injection Safety Rules

- **Metadata**: Use SeaORM typed `Entity`/`Column`/`ActiveModel` queries in `trackdock-meta-orm`.
- **SQLite & PostgreSQL Event Stores**: Use `sqlx::QueryBuilder` with bound parameters (`push_bind`) exclusively. Never `format!` user input into SQL values.
- **ClickHouse Event Store**: Use native HTTP parameterized queries (`ChParams` → `{pN:String}` / `{pN:Float64}` / `{pN:Int64}` query string params). Never interpolate untrusted strings into SQL literals.
- **Dynamic Property Keys (`props.*`)**: Every dynamic JSON property path must pass strict allowlist validation (`validate_prop_key`) before being compiled into `json_extract`, `#>>`, or `JSONExtract*`.
- **Migrations**: Keep `migrations/sqlite/` and `migrations/postgres/` strictly numbered and idempotent.

---

## 6. Security Invariants (Do Not Regress)

1. **Authentication & Session Secret**:
   - `TRACKDOCK_REQUIRE_AUTH` defaults to `true` (first-boot Owner setup required).
   - Signing secret resolves from `TRACKDOCK_AUTH_SECRET`, or is auto-generated via CSPRNG and persisted in `system_state`. Never fall back to a hardcoded constant.
2. **API Key Scope Separation**:
   - `ClientMode::Write` (public/browser key) is restricted to ingestion (`/track`, `/e`, `/ingest`, `/replays`).
   - `ClientMode::Read` can read analytics & export endpoints.
   - `ClientMode::Root` is required for management mutations, GDPR purge, and MCP administration via API key.
3. **RBAC & Invitations**:
   - Invite acceptance must atomically validate single-use status, expiry, and matching email.
   - Never allow downgrading or removing the last `owner` of an organization.
   - Guard first-user bootstrap against concurrent registration races.
4. **Proxy Trust & IP Extraction**:
   - Always extract peer IP via `ConnectInfo<SocketAddr>`. Only trust `cf-connecting-ip`, `x-forwarded-for`, or `cf-ipcountry` when `TRACKDOCK_TRUST_PROXY=true`.
5. **Alert Webhook SSRF Protection**:
   - Outbound webhook URLs must reject non-HTTP(S) schemes, perform DNS resolution checks rejecting loopback/private/link-local/metadata IP ranges, and disable automatic HTTP redirects.
6. **Billing Webhooks**:
   - Stripe webhooks require HMAC-SHA256 verification with a `±300s` timestamp replay window and idempotent event/refund deduplication.
   - Polar webhooks require Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature`) verification.
7. **CORS & Export Hygiene**:
   - Enforce per-client `cors_origins` when configured.
   - Escape CSV formula prefixes (`=`, `+`, `-`, `@`, `\t`, `\r`) and newlines on export.
8. **GDPR Completeness**:
   - Deleting a profile must purge events, sessions, profile snapshots, identity aliases, **and** `replay_segments` across all 3 engines.

---

## 7. Frontend & UI Rules (Summary — see `DESIGN.md`)

- **beUI-First Policy**: Use official beUI primitives in `web/src/components/motion/` (`Input`, `BeSelect`, `Tabs`, `Card`, `Table`, `Timeline`, `Button`, `DeleteButton`, `CopyButton`, `Switch`, `Checkbox`, `AnimatedSidebar`, `CenterMorphModal`, `DropdownMenu`, `Alert`, `AnimatedBadge`). **Do not introduce raw `<input>`, `<select>`, or `<textarea>` elements** in pages or feature components.
- **Routing**: Canonical project routes use TanStack Router slugs: `/$orgSlug/$projectSlug/<section>`. Never regress to bare numeric/UUID paths as primary navigation.
- **State Sync**: Use TanStack Query (`@tanstack/react-query`) and keep auth/org refreshes fresh (`staleTime: 0` on auth mutations).
- **Internationalization**: Add new user-visible strings to all 8 locale files in `web/src/locales/` (`en`, `zh-CN`, `zh-TW`, `ja`, `ko`, `de`, `es`, `fr`) rather than hardcoding English-only labels.
- **Project-Type Awareness**: Respect `project_type` (`web` | `app` | `backend`) in labels, visible widgets, and SDK code snippets.

---

## 8. Testing & Data Hygiene Policy

- **TDD for Behavior Changes**: Write or update a failing unit/conformance test before implementing bug fixes or new behavior.
- **Synthetic Data Only (Hard Rule)**: Unit tests, conformance suites, `trackdock seed`, and documentation examples **must use synthetic/mock data exclusively** (e.g., `example.test`, `synth_user_001`, `td_pub_demo`). Never commit or assert against real personal, customer, production, or identifiable data.
- **Testing Boundaries**: Pure documentation, copy edits, locale wording, and non-behavioral config cleanup do not require artificial unit tests.

---

## 9. Agent Working Discipline

- Prefer the simplest cohesive change over speculative abstractions or workaround flags.
- Inspect fragile invariants after fixing a bug and add concise *why*-comments only where the invariant is non-obvious.
- Keep `docs/plans/` and scratch notes uncommitted unless explicitly requested.
- Never run destructive git commands or expose secrets in logs/examples.

---

## 10. Versioning

The product and SDKs have independent release cycles. Use `MAJOR.MINOR.PATCH` in manifests and bump versions only when preparing a release.

- **PATCH** for backward-compatible fixes, **MINOR** for backward-compatible features, and **MAJOR** for breaking changes. During `0.x`, bump **MINOR** for breaking changes and document the migration in the release notes. Reserve `1.0.0` for the first stable release.
- Choose the highest required bump across all changes since the previous tag in that release cycle. Reset lower components to zero and never reuse a published version.
- **Product** (`vX.Y.Z`) — Keep `[workspace.package].version` in `Cargo.toml`, the workspace crates in `Cargo.lock`, and `web/package.json` in sync.
- **SDKs** (`sdk-vX.Y.Z`) — Update all `sdks/*/package.json` versions, `sdks/python/pyproject.toml`, and `sdks/kotlin/build.gradle.kts` together. Ensure the React, Vue, and Solid peer dependency ranges include the new `@trackdock/web` version. The SDK workflow creates `sdks/go/vX.Y.Z` automatically.
- Before pushing a tag, verify its numeric version matches every manifest in that release and run the relevant checks in §3. Pushing either release tag triggers publication.
