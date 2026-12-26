# SECURITY.md — Trackdock Security Architecture & Policy

This document covers Trackdock's security controls, production hardening checklist, data-privacy guarantees, and vulnerability reporting process.

---

## 1. Security Model & Built-in Protections

| Area | Implemented Control |
| :--- | :--- |
| **Auth by Default** | `TRACKDOCK_REQUIRE_AUTH=true` by default; first boot requires Owner account creation (`/setup`) before exposing dashboards or management APIs. |
| **Session Secret** | Signing secret loads from `TRACKDOCK_AUTH_SECRET`; if unset, a 32-byte CSPRNG secret is generated once and persisted in `system_state`. No hardcoded fallback secret exists. |
| **RBAC & Invitations** | Role hierarchy (`owner > admin > member > viewer`), atomic single-use invite acceptance with email verification, protection against last-owner downgrade/removal, and race-safe first-owner bootstrap. |
| **API Key Scopes** | Strict separation between `write` (ingestion/replays only), `read` (analytics & exports), and `root` (management mutations, GDPR deletion, MCP admin). |
| **SQL Injection Prevention** | Metadata queries use SeaORM typed models (`trackdock-meta-orm`); SQLite/PG event queries use `sqlx::QueryBuilder` bound parameters; ClickHouse uses native HTTP `{pN:Type}` query parameters; dynamic `props.*` paths are strictly validated by `validate_prop_key`. |
| **Proxy Spoofing Protection** | Client IP comes from TCP peer `ConnectInfo<SocketAddr>`. Forwarded headers (`cf-connecting-ip`, `x-forwarded-for`, `cf-ipcountry`) are ignored unless `TRACKDOCK_TRUST_PROXY=true`. |
| **Crawler reports** | Only a client with a matching server-side secret can supply a per-hit source IP for ASN lookup and verification. The reporter must use a trusted peer address or a header overwritten by a trusted proxy. Trackdock discards the IP before WAL serialization. |
| **Webhook SSRF Protection** | Outbound alert webhooks enforce HTTP(S) schemes, resolve DNS and block loopback, RFC1918 private, link-local, CGNAT, and cloud metadata IPs (`169.254.169.254`, IPv6 ULA/link-local), and disable HTTP redirects. |
| **Billing Webhook Integrity** | Stripe webhooks verify HMAC-SHA256 signatures with a `±300s` timestamp replay window and idempotent event/refund deduplication. Polar webhooks verify Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature`). |
| **Per-Client CORS** | Browser event and replay requests must satisfy both project and client `cors_origins` lists. Empty and wildcard client lists inherit the project restrictions. |
| **CSV Formula Escaping** | Exported CSV cells escape leading formula characters (`=`, `+`, `-`, `@`, `\t`, `\r`) and embedded carriage returns/newlines. |
| **Privacy & GDPR Erasure** | Cookieless anonymous tracking uses daily-salted BLAKE3 hashing; `DELETE /api/v1/projects/:id/profiles/:profile_id` purges events, sessions, profile snapshots, identity aliases, and `replay_segments` across all 3 engines. |

---

### Default clients

New projects receive a public `write` client. SDK examples use only an active `write` ID. Dashboard access uses the signed-in member’s organization role. With authentication explicitly disabled and no users registered, new projects also receive a separate local dashboard `root` client. Switching an existing default project to this mode adds that client if no active Root exists.

Existing keys retain their permissions. For a project with only legacy `root` keys, create a `write` client in **API Clients** and update the SDK configuration before retiring any old keys.

### Project ingestion controls

Owners and admins can configure **Settings → Security & privacy** (`GET`/`PUT /v1/security`). These rules apply to native and OpenPanel event ingestion, replay uploads and crawler reports. Payment webhooks use their own verification. Existing projects start with empty domain and IP lists and no rate limits.

- Domain matching uses exact HTTP(S) host names, ignoring ports. The server checks the absolute page URL first, then the payload origin, then the HTTP `Origin`. Reports without all three are accepted for SDK compatibility. These values are caller-supplied; use the list for data quality, not authentication. Browser CORS remains an independent check.
- Excluded IPv4/IPv6 addresses and CIDR blocks are matched against the request IP using the configured proxy trust policy. Excluded requests receive `202` with zero accepted items. A server SDK behind a shared address can represent many users.
- Each instance counts requests and events in fixed UTC minutes by project, client record and IP. Zero disables a limit. A batch is one request and each item counts as an event. A replay segment counts once. Exceeding any limit returns `429`. Counters reset on restart and are independent across replicas. Use an upstream gateway for global limits and protection before parsing or authentication.
- Newly ingested event, profile and group properties are filtered recursively by name before persistence. Matching ignores ASCII case, spaces, hyphens and underscores. Defaults include passwords, tokens, API keys and payment card fields. Replacing or clearing the list changes these defaults. This does not scan arbitrary values, URLs, dedicated profile fields, replay frames or historical data.
- In **API Clients**, disabled or expired credentials can be re-enabled by an administrator. Rotation immediately replaces both the public ID and secret, retaining the key policy. Update all integrations, including browser SDKs and webhooks. To stage a migration, create a second key first. The active key cannot disable, expire, revoke or rotate itself. A signed-in owner or admin can rotate the active `write` ID because the session supplies management permissions.

## 2. Production Hardening Checklist

Before exposing a Trackdock deployment to the internet:

1. **Terminate TLS** in front of Trackdock (Caddy, Nginx, Traefik, or Cloudflare Tunnel) and serve over HTTPS only.
2. **Set `TRACKDOCK_AUTH_SECRET`** explicitly (at least 32 random bytes, e.g., `openssl rand -hex 32`), especially in multi-instance L3/L4 clusters so all API nodes validate the same session tokens.
3. **Keep `TRACKDOCK_REQUIRE_AUTH=true`** (default) and set `ALLOW_REGISTRATION=false` after creating the initial Owner account if your instance is private.
4. **Configure `TRACKDOCK_TRUST_PROXY` carefully**:
   - Set `TRACKDOCK_TRUST_PROXY=true` **only** when Trackdock sits behind a trusted reverse proxy that strips/overwrites client-supplied `X-Forwarded-For` / `CF-Connecting-IP` headers.
   - Leave `TRACKDOCK_TRUST_PROXY=false` when directly reachable from the internet.
5. **Configure Billing Secrets**: Set `TRACKDOCK_STRIPE_WEBHOOK_SECRET` and/or `TRACKDOCK_POLAR_WEBHOOK_SECRET` before enabling revenue webhook endpoints.
6. **Least-Privilege API Keys**:
   - Use **`write`** keys in browsers and mobile apps, with `cors_origins` pinned to your production domains.
   - Use **`read`** keys for BI/reporting integrations.
   - Restrict **`root`** keys to trusted backend automation and MCP hosts.
7. **Network Isolation**: Never expose PostgreSQL (`5432`), ClickHouse (`8123`/`9000`), NATS (`4222`), or Valkey/Redis (`6379`) on public interfaces.

---

## 3. Data Privacy in Development & Testing

- Never commit real user emails, IPs, production tokens, customer exports, or proprietary telemetry into tests, fixtures, issues, or documentation.
- All automated tests and `trackdock seed` must generate purely synthetic data.

---

## 4. Reporting a Vulnerability

If you discover a security vulnerability in Trackdock:

1. **Do not** open a public GitHub issue with exploit details.
2. Report privately via GitHub Security Advisories (Private Vulnerability Reporting) on the repository, or contact the maintainers directly with:
   - Affected crate, endpoint, SDK, or deployment tier (L0–L4)
   - Reproduction steps or proof-of-concept using synthetic inputs
   - Assessed impact and suggested mitigation (if known)
3. We aim to acknowledge reports within **48 hours** and coordinate a fix and advisory before public disclosure.

## Upgrading existing installations

Compose now passes `TRACKDOCK_AUTH_SECRET` to the server. Older deployments using only the ignored `TRACKDOCK_JWT_SECRET` continue to use their persisted signing key. Setting or rotating the new variable invalidates existing bearer sessions. New user passwords use salted PBKDF2-HMAC-SHA256 with 600,000 iterations. Legacy password hashes are upgraded at successful login. Live subscriptions require the same authentication headers as analytics queries.
