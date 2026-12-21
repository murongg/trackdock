# CONTRIBUTING.md — Contributing to Trackdock

Thank you for contributing to **Trackdock**! Before opening a pull request, read [`AGENTS.md`](./AGENTS.md) for engineering invariants and [`DESIGN.md`](./DESIGN.md) for frontend/UI conventions.

---

## 1. Prerequisites

- **Rust**: `1.85+` (MSRV declared in [`Cargo.toml`](./Cargo.toml))
- **Node.js & pnpm**: Node `20+` and `pnpm 9+` for the dashboard and TypeScript SDKs
- **Optional (for SDKs & L1–L4 testing)**:
  - Python `3.10+` (`sdks/python`)
  - Go `1.21+` (`sdks/go`)
  - Swift 5.9+ on macOS (`sdks/swift`)
  - JDK 17 and Gradle 8.13 (`sdks/kotlin`)
  - Docker + Docker Compose (`deploy/docker-compose.l1..l3.yml`)

---

## 2. Local Development Workflow

### Quick L0 Backend + Seeded Synthetic Data
```bash
# Boots L0 SQLite on http://localhost:3000 and seeds synthetic analytics & GEO events
cargo run -p trackdock-server -- serve --seed
```

### Frontend Hot-Reload Dev Server
```bash
pnpm --dir web install
pnpm --dir web dev
```
Vite proxies API calls to `http://localhost:3000`. Before building a standalone Rust binary with updated UI assets, run `pnpm --dir web build` so `rust-embed` picks up `web/dist`.

### Running L1 / L2 / L3 Stacks Locally
```bash
# L1: Trackdock + PostgreSQL
docker compose -f deploy/docker-compose.l1.yml up -d

# L2: Trackdock + PostgreSQL + ClickHouse v25.3+
docker compose -f deploy/docker-compose.l2.yml up -d

# L3: Split ingest/worker/api + PostgreSQL + ClickHouse + NATS JetStream + Valkey
docker compose -f deploy/docker-compose.l3.yml up -d
```

---

## 3. Common Contribution Playbooks

### Adding a New Analytical Query or Metric
1. Add typed request/response structures to `QuerySpec` in `crates/trackdock-core/`.
2. Implement the query identically across **all three** event engines:
   - `crates/trackdock-store-sqlite/` (`sqlx::QueryBuilder`)
   - `crates/trackdock-store-pg/` (`sqlx::QueryBuilder`)
   - `crates/trackdock-store-ch/` (`ChParams` native HTTP parameters)
3. Add a synthetic test case to `crates/trackdock-store-conformance/` so parity is enforced continuously.
4. Wire the HTTP route in `crates/trackdock-api/` and TypeScript client in `web/src/lib/api.ts`.

### Changing Metadata Schema
1. Add matching numbered SQL migrations in **both** `migrations/sqlite/` and `migrations/postgres/`.
2. Update SeaORM entities and CRUD methods in `crates/trackdock-meta-orm/src/entities.rs` & `lib.rs`.
3. Update `MetaSnapshot` export/import so `trackdock migrate-meta` remains lossless.

### Adding or Updating Frontend UI
1. Follow [`DESIGN.md`](./DESIGN.md): use official beUI primitives in `web/src/components/motion/` and `OpWidget` / `BeSelect` from `web/src/components/openpanel-layout.tsx` (zero raw `<input>`/`<select>`/`<textarea>`).
2. Add all new copy keys to every locale file in `web/src/locales/` (`en`, `zh-CN`, `zh-TW`, `ja`, `ko`, `de`, `es`, `fr`).
3. Verify both Dark and Light themes and `web` / `app` / `backend` project types.

### Updating SDKs (`sdks/*`)
- SDKs under `sdks/*` are dual-licensed under **MIT** so users can ship them in proprietary apps. Do not copy AGPL server code into `sdks/`.
The server embeds `web/dist` via `rust-embed` and `crates/trackdock-api/assets/td.js` via `include_str!`. Rebuild the dashboard before compiling the server. The browser SDK build is separate and does not update the embedded script. Verify `/td.js` independently.

---

## 4. Pre-PR Verification Checklist

Run the commands that cover your changes and include passing results in your PR description:

```bash
# Frontend build & strict TypeScript check
pnpm --dir web build
node --test web/test/openpanel.test.mjs

# Rust workspace tests & warning-free binary build
cargo test --workspace
cargo build -p trackdock-server

# SDK checks (when touching sdks/* or /track protocol)
pnpm --dir sdks/web build && node --test sdks/web/test/*.mjs
# Framework adapters link to the built @trackdock/web package.
for sdk in react vue solid desktop; do
  (cd "sdks/$sdk" && pnpm install && pnpm build && pnpm test) || exit 1
done
swift test --package-path sdks/swift
gradle -p sdks/kotlin test
pnpm --dir sdks/node build && node --test sdks/node/test/*.mjs
./web/node_modules/.bin/tsc -p sdks/nextjs/tsconfig.json && node --test sdks/nextjs/test/*.mjs
./web/node_modules/.bin/tsc -p sdks/react-native/tsconfig.json && node --test sdks/react-native/test/*.mjs
(cd sdks/python && python3 -B -m unittest discover -s tests -v)
(cd sdks/go && go test -v ./...)
# macOS Go 1.21.x workaround if dyld reports missing LC_UUID:
# (cd sdks/go && go test -ldflags=-linkmode=external -v ./...)
```

---

## 5. Commit & PR Guidelines

- Use clear, scoped Conventional Commits (e.g., `feat(store-ch): add p95 breakdown aggregation`, `fix(api): enforce root key on project deletion`, `docs: add DESIGN.md and SECURITY.md`).
- Keep PRs focused on one logical change; avoid bundling unrelated formatting sweeps.
- **Synthetic Data Only**: Never include real user emails, tokens, domains, or production payloads in tests or screenshots.
- **License Agreement**: By contributing to `crates/`, `migrations/`, `web/`, or `deploy/`, you agree to license your contributions under **AGPL-3.0-only**. By contributing to `sdks/*`, you agree to license your contributions under **MIT**.

### Generating `CHANGELOG.md` and Release Notes

`CHANGELOG.md` and GitHub Release notes are generated from Conventional Commits by [`git-cliff`](https://git-cliff.org/) configured via [`cliff.toml`](./cliff.toml):

- **Automatic on release**: Pushing a `v*.*.*` tag automatically generates GitHub Release notes in `.github/workflows/release.yml` and opens a PR to refresh `CHANGELOG.md` via `.github/workflows/changelog.yml` (also runnable manually via `workflow_dispatch`).
- **Local preview / regeneration**:

```bash
# Regenerate root CHANGELOG.md (works with local git-cliff or via npx)
git-cliff -o CHANGELOG.md
# or without installing git-cliff globally:
npx --yes git-cliff -o CHANGELOG.md

# Preview unreleased changes as an upcoming version before tagging
npx --yes git-cliff --unreleased --tag v0.4.0

# Preview notes for the latest v*.*.* tag (same output used in GitHub Releases)
npx --yes git-cliff --latest --strip all
```

## Verifying a deployment backup

For L2–L4, apply the ClickHouse configuration in `deploy/clickhouse/trackdock_tuning.xml` before running the first backup. Keep both the PostgreSQL dump and the ClickHouse ZIP from the same run. The script checks gzip and ZIP integrity and requires `unzip` on the host. Schedule retention for the server-side copies in the backup disk as well as the exported files. Pause writes for a coordinated recovery point.

Test restoration in isolated, empty databases. Restore the PostgreSQL dump with `psql -v ON_ERROR_STOP=1`. Copy the ZIP to the test server’s backup disk and run `RESTORE DATABASE trackdock FROM Disk('backups', 'synthetic-l2.zip')` with the actual archive name. Compare project IDs, event counts, replay session counts and latest timestamps against the source snapshot before cutover. See the [ClickHouse backup and restore guide](https://clickhouse.com/docs/operations/backup).

## Cross-engine integration tests

Use isolated, disposable databases containing only synthetic test data. With `TRACKDOCK_TEST_PG_URL` and `TRACKDOCK_TEST_CH_URL` set, run `cargo test --workspace --locked -- --include-ignored`. These suites apply migrations, insert records, run retention and deletion, and exercise owner concurrency. The default workspace run does not require external databases.
