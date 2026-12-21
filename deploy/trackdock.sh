#!/usr/bin/env bash
# Trackdock Deployment & Progressive Upgrade Script (L0 -> L1 -> L2 -> L3 -> L4)
# Supports:
#   - Fresh install at any tier (l0..l4)
#   - Guided zero-data-loss tier upgrades (e.g. l0 -> l1, l1 -> l2, l0 -> l4)
#   - In-place Trackdock version upgrades (image pull or local --build) with automatic pre-upgrade backup
#   - Online backup, live topology status, logs, and safe shutdown

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${TRACKDOCK_ENV_FILE:-${SCRIPT_DIR}/.env}"
BACKUP_DIR="${SCRIPT_DIR}/backups"
PROXY_DIR="${SCRIPT_DIR}/proxy"
GEOIP_DIR="${SCRIPT_DIR}/geoip"
COMPOSE_PROJECT="${TRACKDOCK_COMPOSE_PROJECT:-trackdock}"

# ---- Formatting helpers ----
if [[ -t 1 ]]; then
  C_RESET=$'\033[0m'
  C_BOLD=$'\033[1m'
  C_CYAN=$'\033[36m'
  C_GREEN=$'\033[32m'
  C_YELLOW=$'\033[33m'
  C_RED=$'\033[31m'
else
  C_RESET="" C_BOLD="" C_CYAN="" C_GREEN="" C_YELLOW="" C_RED=""
fi

info()  { printf "%s[INFO]%s %s\n"  "$C_CYAN"   "$C_RESET" "$*"; }
ok()    { printf "%s[OK]%s   %s\n"  "$C_GREEN"  "$C_RESET" "$*"; }
warn()  { printf "%s[WARN]%s %s\n"  "$C_YELLOW" "$C_RESET" "$*"; }
err()   { printf "%s[ERR]%s  %s\n"  "$C_RED"    "$C_RESET" "$*" >&2; }
die()   { err "$*"; exit 1; }

usage() {
  cat <<'EOF'
Trackdock Deployment & Progressive Upgrade CLI

Usage:
  ./deploy/trackdock.sh install [l0|l1|l2|l3|l4] [options]
  ./deploy/trackdock.sh proxy <caddy|nginx|caddy-host|none> --domain <host> [options]
  ./deploy/trackdock.sh geoip [--city-url <url>] [--asn-url <url>]
  ./deploy/trackdock.sh upgrade <l1|l2|l3|l4> [options]
  ./deploy/trackdock.sh update [options]
  ./deploy/trackdock.sh import <openpanel|plausible|umami> [import-args...]
  ./deploy/trackdock.sh backup
  ./deploy/trackdock.sh status
  ./deploy/trackdock.sh logs [service]
  ./deploy/trackdock.sh down

Commands:
  install [tier]   Deploy Trackdock at the requested tier (default: l0).
                   Creates deploy/.env with random secrets on first run and downloads offline
                   GeoIP City & ASN (.mmdb) databases automatically (pass --no-geoip to skip).
                   Pass --domain <host> [--proxy caddy|nginx|caddy-host] to configure HTTPS proxy.
  proxy <mode>     Configure reverse proxy & HTTPS for an existing or fresh deployment:
                     caddy       Run bundled Caddy container on ports 80/443 (auto HTTPS).
                     nginx       Generate host Nginx config in deploy/proxy/ (for shared servers).
                     caddy-host  Generate host Caddyfile snippet in deploy/proxy/ (for shared servers).
                     none        Disable reverse proxy and expose Trackdock directly on --port.
  geoip            Download offline GeoIP City & ASN (.mmdb) databases into deploy/geoip/
                   and configure TRACKDOCK_GEOIP_DB / TRACKDOCK_ASN_DB automatically.
  upgrade <tier>   Upgrade from current tier to a higher tier (e.g. l0 -> l1 -> l2 -> l3 -> l4).
                   Automatically runs: backup -> start target DB/infra -> graceful drain ->
                   migrate-meta / migrate-store -> switch compose tier -> /healthz check.
  update           Upgrade Trackdock app version on the current tier (pull new image or --build)
                   with automatic pre-upgrade backup and schema migration verification.
  import <src>     Import historical data from OpenPanel, Plausible CE, or Umami into the running stack.
  backup           Create a point-in-time backup (SQLite VACUUM INTO for L0; pg_dump for L1+, plus ClickHouse for L2+).
  status           Show running containers and live /healthz topology.
  logs [service]   Tail logs for trackdock (or a specific service such as postgres/clickhouse/caddy).
  down             Stop containers while preserving all persistent data volumes.

Options:
  --image <ref>    Override TRACKDOCK_IMAGE (e.g. ghcr.io/trackdock/trackdock:v0.3.0)
  --build          Build the Trackdock Docker image locally from ../Dockerfile
  --port <port>    Host HTTP port (default: 3000)
  --domain <host>  Public domain (e.g. analytics.example.com); enables TRACKDOCK_TRUST_PROXY & PUBLIC_URL
  --proxy <mode>   Reverse proxy mode: caddy (bundled container), nginx (host config), caddy-host, or none
  --email <addr>   Optional ACME email for Caddy Let's Encrypt certificates
  --no-geoip       Skip automatic offline GeoIP City & ASN database download during install
  --days <N>       Historical days to backfill during migrate-store (default: 3650)
  --dry-run        Print the exact upgrade/migration steps without executing them
  -y, --yes        Skip interactive confirmation prompts
  -h, --help       Show this help message

Examples:
  # 1. Start minimal L0 (SQLite) on a fresh VPS with automatic Caddy HTTPS
  ./deploy/trackdock.sh install l0 --domain analytics.example.com --proxy caddy

  # 2. Deploy L1 on a shared server (80/443 already used by host Nginx) on port 3100
  ./deploy/trackdock.sh install l1 --port 3100 --domain analytics.example.com --proxy nginx

  # 3. Generate/update Nginx or Caddy proxy config anytime on an existing deployment
  ./deploy/trackdock.sh proxy nginx --domain analytics.example.com --port 3100

  # 4. Preview L0 -> L1 (PostgreSQL) migration plan without making changes
  ./deploy/trackdock.sh upgrade l1 --dry-run

  # 5. Upgrade L0 -> L1 / L1 -> L2 / L4
  ./deploy/trackdock.sh upgrade l1
  ./deploy/trackdock.sh upgrade l2 --days 365
  ./deploy/trackdock.sh upgrade l4

  # 6. Upgrade Trackdock version in-place on the current tier
  ./deploy/trackdock.sh update --image ghcr.io/trackdock/trackdock:v0.3.0
EOF
}

upper() { printf "%s" "$1" | tr '[:lower:]' '[:upper:]'; }

# ---- Tier helpers ----
tier_rank() {
  case "$1" in
    l0) echo 0 ;;
    l1) echo 1 ;;
    l2) echo 2 ;;
    l3) echo 3 ;;
    l4) echo 4 ;;
    *)  die "Invalid tier '$1'. Expected one of: l0, l1, l2, l3, l4." ;;
  esac
}

tier_desc() {
  case "$1" in
    l0) echo "L0 (SQLite embedded, zero external deps)" ;;
    l1) echo "L1 (PostgreSQL 17 metadata + partitioned events)" ;;
    l2) echo "L2 (PostgreSQL 17 metadata + ClickHouse 25.10 OLAP)" ;;
    l3) echo "L3 (PostgreSQL 17 + ClickHouse 25.10 + NATS JetStream)" ;;
    l4) echo "L4 (PostgreSQL 17 + ClickHouse 25.10 + NATS JetStream + Valkey)" ;;
  esac
}

compose_file_for() {
  local f="${SCRIPT_DIR}/docker-compose.${1}.yml"
  [[ -f "$f" ]] || die "Compose file not found: ${f}"
  echo "$f"
}

infra_services_for() {
  case "$1" in
    l0) echo "" ;;
    l1) echo "postgres" ;;
    l2) echo "postgres clickhouse" ;;
    l3) echo "postgres clickhouse nats" ;;
    l4) echo "postgres clickhouse nats valkey" ;;
  esac
}

# ---- Prerequisite & secret helpers ----
require_prereqs() {
  command -v docker >/dev/null 2>&1 || die "docker is required but not installed."
  docker compose version >/dev/null 2>&1 || die "docker compose v2 plugin is required."
  command -v curl >/dev/null 2>&1 || die "curl is required for /healthz verification."
}

gen_secret() {
  local bytes="${1:-24}"
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex "$bytes"
  elif [[ -r /dev/urandom ]]; then
    od -An -tx1 -N "$bytes" /dev/urandom | tr -d ' \n'
  else
    die "Neither openssl nor /dev/urandom is available to generate secrets."
  fi
}

# Safely read a KEY=VALUE from ENV_FILE without executing arbitrary shell code
env_get() {
  local key="$1"
  [[ -f "$ENV_FILE" ]] || return 1
  local line
  line="$(grep -E "^${key}=" "$ENV_FILE" | tail -n 1 || true)"
  [[ -n "$line" ]] || return 1
  local val="${line#*=}"
  # Strip optional surrounding single or double quotes
  val="${val%\"}"
  val="${val#\"}"
  val="${val%\'}"
  val="${val#\'}"
  printf "%s" "$val"
}

# Atomically update or append KEY=VALUE in ENV_FILE while preserving permissions
env_set() {
  local key="$1"
  local val="$2"
  local tmp="${ENV_FILE}.tmp.$$"
  if [[ -f "$ENV_FILE" ]]; then
    grep -v -E "^${key}=" "$ENV_FILE" > "$tmp" || true
  else
    : > "$tmp"
  fi
  printf "%s=%s\n" "$key" "$val" >> "$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$ENV_FILE"
}

ensure_env_file() {
  local init_tier="${1:-l0}"
  local init_image="${2:-}"
  local init_port="${3:-}"

  if [[ ! -f "$ENV_FILE" ]]; then
    info "Generating ${ENV_FILE} with random credentials (chmod 600)..."
    local pg_pw ch_pw auth_sec
    pg_pw="$(gen_secret 24)"
    ch_pw="$(gen_secret 24)"
    auth_sec="$(gen_secret 32)"
    umask 077
    cat > "$ENV_FILE" <<EOF
# Managed by deploy/trackdock.sh — keep this file secret and do not commit it.
TRACKDOCK_TIER=${init_tier}
TRACKDOCK_IMAGE=${init_image:-ghcr.io/trackdock/trackdock:latest}
TRACKDOCK_PORT=${init_port:-3000}
TRACKDOCK_REQUIRE_AUTH=true
ALLOW_REGISTRATION=true
ALLOW_INVITATION=true
TRACKDOCK_AUTH_SECRET=${auth_sec}
POSTGRES_PASSWORD=${pg_pw}
CLICKHOUSE_PASSWORD=${ch_pw}
EOF
    chmod 600 "$ENV_FILE"
    ok "Created ${ENV_FILE}"
  else
    # Ensure required keys exist for upgrades (never overwrite existing passwords)
    env_get TRACKDOCK_TIER >/dev/null || env_set TRACKDOCK_TIER "$init_tier"
    env_get TRACKDOCK_IMAGE >/dev/null || env_set TRACKDOCK_IMAGE "${init_image:-ghcr.io/trackdock/trackdock:latest}"
    env_get TRACKDOCK_PORT >/dev/null || env_set TRACKDOCK_PORT "${init_port:-3000}"
    env_get POSTGRES_PASSWORD >/dev/null || env_set POSTGRES_PASSWORD "$(gen_secret 24)"
    env_get CLICKHOUSE_PASSWORD >/dev/null || env_set CLICKHOUSE_PASSWORD "$(gen_secret 24)"
    if [[ -n "$init_image" ]]; then
      env_set TRACKDOCK_IMAGE "$init_image"
    fi
    if [[ -n "$init_port" ]]; then
      env_set TRACKDOCK_PORT "$init_port"
    fi
  fi
}

dc() {
  local tier="$1"
  shift
  local file
  file="$(compose_file_for "$tier")"
  mkdir -p "$GEOIP_DIR"
  local compose_args=(-p "$COMPOSE_PROJECT" --env-file "$ENV_FILE" -f "$file")
  local proxy_mode
  proxy_mode="$(env_get TRACKDOCK_PROXY || echo none)"
  if [[ "$proxy_mode" == "caddy" ]]; then
    local caddy_file="${SCRIPT_DIR}/docker-compose.caddy.yml"
    [[ -f "$caddy_file" ]] || die "Caddy overlay not found: ${caddy_file}"
    compose_args+=(-f "$caddy_file")
  fi
  docker compose "${compose_args[@]}" "$@"
}

# ---- Reverse proxy config generators (Caddy & Nginx) ----
normalize_domain() {
  local raw="$1"
  raw="${raw#https://}"
  raw="${raw#http://}"
  raw="${raw%%/*}"
  raw="${raw%:*}"
  [[ "$raw" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]] \
    || die "Invalid domain '${1}'. Expected a bare hostname like analytics.example.com."
  printf "%s" "$raw"
}

write_caddyfile() {
  local domain="$1"
  local upstream="$2"
  local dest="$3"
  local email="${4:-}"
  if [[ -n "$email" ]]; then
    [[ "$email" =~ ^[^[:space:]]+@[^[:space:]]+\.[^[:space:]]+$ ]] \
      || die "Invalid email '${email}'. Expected an address like ops@example.com."
  fi
  mkdir -p "$PROXY_DIR"
  {
    if [[ -n "$email" ]]; then
      printf "{\n\temail %s\n}\n\n" "$email"
    fi
    cat <<EOF
${domain} {
	encode zstd gzip

	# Flush immediately so /v1/live/stream SSE updates arrive without buffering
	reverse_proxy ${upstream} {
		flush_interval -1
	}
}
EOF
  } > "$dest"
}

write_nginx_conf() {
  local domain="$1"
  local port="$2"
  local dest="$3"
  mkdir -p "$PROXY_DIR"
  cat > "$dest" <<EOF
# Managed by deploy/trackdock.sh — drop into /etc/nginx/sites-available/ or /etc/nginx/conf.d/
# Then run: sudo nginx -t && sudo systemctl reload nginx
# For Let's Encrypt TLS: sudo certbot --nginx -d ${domain}

server {
    listen 80;
    listen [::]:80;
    server_name ${domain};

    client_max_body_size 2m;

    # Disable proxy buffering on SSE live stream for instant Realtime updates
    location = /v1/live/stream {
        proxy_pass http://127.0.0.1:${port};
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$remote_addr;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
    }

    location / {
        proxy_pass http://127.0.0.1:${port};
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$remote_addr;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }
}
EOF
}

configure_proxy() {
  local mode="$1"
  local raw_domain="${2:-}"
  local email="${3:-}"
  local port
  port="$(env_get TRACKDOCK_PORT || echo 3000)"

  case "$mode" in
    none)
      env_set TRACKDOCK_PROXY "none"
      env_set TRACKDOCK_BIND_HOST "0.0.0.0"
      env_set TRACKDOCK_TRUST_PROXY "false"
      env_set TRACKDOCK_PUBLIC_URL ""
      ok "Reverse proxy disabled (Trackdock binds directly on 0.0.0.0:${port})."
      return 0
      ;;
    caddy|nginx|caddy-host)
      [[ -n "$raw_domain" ]] || die "--proxy ${mode} requires --domain <hostname> (e.g. --domain analytics.example.com)."
      local domain
      domain="$(normalize_domain "$raw_domain")"
      env_set TRACKDOCK_PROXY "$mode"
      env_set TRACKDOCK_DOMAIN "$domain"
      env_set TRACKDOCK_PUBLIC_URL "https://${domain}"
      # Lock host port to loopback whenever a reverse proxy sits in front so clients cannot spoof IP headers
      env_set TRACKDOCK_BIND_HOST "127.0.0.1"
      env_set TRACKDOCK_TRUST_PROXY "true"
      if [[ -n "$email" ]]; then
        env_set TRACKDOCK_ACME_EMAIL "$email"
      fi

      if [[ "$mode" == "caddy" ]]; then
        write_caddyfile "$domain" "trackdock:3000" "${PROXY_DIR}/Caddyfile" "$email"
        ok "Configured bundled Caddy HTTPS proxy -> ${PROXY_DIR}/Caddyfile (ports 80/443 -> trackdock:3000)"
      elif [[ "$mode" == "caddy-host" ]]; then
        write_caddyfile "$domain" "127.0.0.1:${port}" "${PROXY_DIR}/Caddyfile.host" "$email"
        ok "Generated host Caddy snippet -> ${PROXY_DIR}/Caddyfile.host"
        info "Append to your host Caddyfile and reload:"
        printf "  cat %s | sudo tee -a /etc/caddy/Caddyfile && sudo systemctl reload caddy\n" "${PROXY_DIR}/Caddyfile.host"
      elif [[ "$mode" == "nginx" ]]; then
        write_nginx_conf "$domain" "$port" "${PROXY_DIR}/nginx-${domain}.conf"
        ok "Generated host Nginx config -> ${PROXY_DIR}/nginx-${domain}.conf"
        info "Install into Nginx and issue TLS certificate:"
        printf "  sudo cp %s /etc/nginx/conf.d/trackdock.conf && sudo nginx -t && sudo systemctl reload nginx\n" "${PROXY_DIR}/nginx-${domain}.conf"
        printf "  sudo certbot --nginx -d %s\n" "$domain"
      fi
      ;;
    *)
      die "Unknown proxy mode '${mode}'. Expected one of: caddy, nginx, caddy-host, none."
      ;;
  esac
}

confirm_or_abort() {
  local prompt="$1"
  local auto_yes="$2"
  if [[ "$auto_yes" == "true" ]]; then
    return 0
  fi
  printf "%s [y/N]: " "$prompt"
  local ans
  read -r ans || true
  case "$ans" in
    y|Y|yes|YES) return 0 ;;
    *) die "Aborted by user." ;;
  esac
}

wait_healthz() {
  local port="$1"
  local timeout_s="${2:-60}"
  local url="http://127.0.0.1:${port}/healthz"
  info "Waiting for Trackdock at ${url} (timeout ${timeout_s}s)..."
  local elapsed=0
  local body=""
  while (( elapsed < timeout_s )); do
    if body="$(curl -fsS --max-time 2 "$url" 2>/dev/null)"; then
      ok "Trackdock is healthy: ${body}"
      return 0
    fi
    sleep 1
    elapsed=$((elapsed + 1))
  done
  err "Timed out waiting for ${url}. Recent logs:"
  dc "$(env_get TRACKDOCK_TIER)" logs --tail 40 trackdock >&2 || true
  exit 1
}

perform_backup() {
  local tier="$1"
  local label="${2:-manual}"
  local ts
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  umask 077
  mkdir -p "$BACKUP_DIR"

  if [[ "$tier" == "l0" ]]; then
    local container_bak="/data/backups/${label}-l0-${ts}.db"
    local host_bak="${BACKUP_DIR}/${label}-l0-${ts}.db"
    info "Creating consistent SQLite online backup (VACUUM INTO ${container_bak})..."
    if dc l0 ps --status running --services | grep -qx "trackdock"; then
      dc l0 exec -T trackdock sh -c "mkdir -p /data/backups && trackdock backup '${container_bak}'"
      local cid
      cid="$(dc l0 ps -q trackdock)"
      docker cp "${cid}:${container_bak}" "$host_bak"
      ok "SQLite backup saved to ${host_bak}"
    else
      warn "L0 trackdock container is not running; running one-shot backup container..."
      dc l0 run --rm -T --entrypoint sh trackdock -c "test -f /data/trackdock.db && mkdir -p /data/backups && trackdock backup '$container_bak' >&2 && cat '$container_bak'" > "$host_bak"
      [[ -s "$host_bak" ]] || die "SQLite snapshot is empty."
      ok "SQLite backup saved to $host_bak"
    fi
  else
    local host_bak="${BACKUP_DIR}/${label}-${tier}-${ts}.sql.gz"
    info "Creating PostgreSQL metadata/events backup (${host_bak})..."
    if dc "$tier" ps --status running --services | grep -qx "postgres"; then
      dc "$tier" exec -T postgres pg_dump -U trackdock -d trackdock | gzip -c > "$host_bak"
      gzip -t "$host_bak"
      ok "PostgreSQL backup saved to $host_bak"
    else
      die "PostgreSQL is unavailable. Backup aborted."
    fi
    if [[ "$tier" != "l1" ]]; then
      command -v unzip >/dev/null || die "unzip is required to verify ClickHouse backups."
      dc "$tier" ps --status running --services | grep -qx clickhouse || die "ClickHouse is unavailable. Backup aborted."
      local archive="$label-$tier-$ts.zip"
      local query="BACKUP DATABASE trackdock TO Disk('backups', '$archive')"
      dc "$tier" exec -T clickhouse sh -c \
        'exec clickhouse-client --user trackdock --password "$CLICKHOUSE_PASSWORD" --query "$1"' sh "$query"
      dc "$tier" cp "clickhouse:/var/lib/clickhouse/backups/$archive" "$BACKUP_DIR/$archive"
      chmod 600 "$BACKUP_DIR/$archive"
      unzip -tq "$BACKUP_DIR/$archive" || die "ClickHouse backup failed integrity verification."
      ok "ClickHouse backup saved to $BACKUP_DIR/$archive"
    fi
  fi
}

prepare_image() {
  local tier="$1"
  local do_build="$2"
  local custom_image="$3"

  if [[ "$do_build" == "true" ]]; then
    info "Building local Trackdock image from Dockerfile..."
    dc "$tier" build trackdock
  elif [[ -n "$custom_image" ]]; then
    if docker image inspect "$custom_image" >/dev/null 2>&1; then
      info "Using locally available image ${custom_image}."
    else
      info "Pulling image ${custom_image}..."
      dc "$tier" pull trackdock
    fi
  fi
}

# ---- Subcommands ----
cmd_install() {
  local tier="l0"
  local do_build="false"
  local custom_image=""
  local custom_port=""
  local domain=""
  local proxy_mode=""
  local acme_email=""
  local enable_geoip="true"
  local city_url="${TRACKDOCK_GEOIP_CITY_URL:-https://github.com/P3TERX/GeoLite.mmdb/raw/download/GeoLite2-City.mmdb}"
  local asn_url="${TRACKDOCK_GEOIP_ASN_URL:-https://github.com/P3TERX/GeoLite.mmdb/raw/download/GeoLite2-ASN.mmdb}"

  if [[ $# -gt 0 && "$1" != --* && "$1" != -* ]]; then
    tier="$1"
    shift
  fi
  tier_rank "$tier" >/dev/null

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --build)          do_build="true"; shift ;;
      --image)          custom_image="${2:?--image requires a value}"; shift 2 ;;
      --port)           custom_port="${2:?--port requires a value}"; shift 2 ;;
      --domain)         domain="${2:?--domain requires a hostname}"; shift 2 ;;
      --proxy)          proxy_mode="${2:?--proxy requires caddy, nginx, caddy-host, or none}"; shift 2 ;;
      --email)          acme_email="${2:?--email requires an address}"; shift 2 ;;
      --no-geoip)       enable_geoip="false"; shift ;;
      --geoip-city-url) city_url="${2:?--geoip-city-url requires a URL}"; shift 2 ;;
      --geoip-asn-url)  asn_url="${2:?--geoip-asn-url requires a URL}"; shift 2 ;;
      -y|--yes)         shift ;;
      -h|--help)        usage; exit 0 ;;
      *) die "Unknown option for install: $1" ;;
    esac
  done

  if [[ -n "$domain" && -z "$proxy_mode" ]]; then
    proxy_mode="caddy"
  fi

  require_prereqs
  ensure_env_file "$tier" "$custom_image" "$custom_port"
  env_set TRACKDOCK_TIER "$tier"

  if [[ -n "$proxy_mode" ]]; then
    configure_proxy "$proxy_mode" "$domain" "$acme_email"
  fi

  if [[ "$enable_geoip" == "true" ]]; then
    # Best-effort during install so offline/air-gapped hosts still boot cleanly.
    setup_geoip_databases "$city_url" "$asn_url" "false" "true"
  fi

  info "Deploying Trackdock ${C_BOLD}$(tier_desc "$tier")${C_RESET}..."
  prepare_image "$tier" "$do_build" "$custom_image"
  dc "$tier" up -d

  local port
  port="$(env_get TRACKDOCK_PORT || echo 3000)"
  wait_healthz "$port" 90
  if [[ "$proxy_mode" == "caddy" ]]; then
    ok "Trackdock $(upper "$tier") is ready at https://$(env_get TRACKDOCK_DOMAIN) (and http://127.0.0.1:${port})"
  else
    ok "Trackdock $(upper "$tier") is ready at http://127.0.0.1:${port}"
  fi
}

cmd_proxy() {
  [[ $# -gt 0 ]] || die "proxy requires a mode: caddy, nginx, caddy-host, or none."
  local mode="$1"
  shift
  local domain=""
  local custom_port=""
  local acme_email=""
  local dry_run="false"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --domain)  domain="${2:?--domain requires a hostname}"; shift 2 ;;
      --port)    custom_port="${2:?--port requires a value}"; shift 2 ;;
      --email)   acme_email="${2:?--email requires an address}"; shift 2 ;;
      --dry-run) dry_run="true"; shift ;;
      -h|--help) usage; exit 0 ;;
      *) die "Unknown option for proxy: $1" ;;
    esac
  done

  ensure_env_file "l0" "" "$custom_port"
  if [[ -z "$domain" ]]; then
    domain="$(env_get TRACKDOCK_DOMAIN || true)"
  fi

  configure_proxy "$mode" "$domain" "$acme_email"

  if [[ "$dry_run" == "true" ]]; then
    ok "Dry-run: config files and ${ENV_FILE} updated without restarting containers."
    return 0
  fi

  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    local tier
    tier="$(env_get TRACKDOCK_TIER || echo l0)"
    if [[ "$mode" == "caddy" ]]; then
      info "Applying bundled Caddy HTTPS overlay on $(upper "$tier")..."
      dc "$tier" up -d
      # Reload Caddy in case it was already running before domain/email changed
      dc "$tier" exec -T caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1 || true
      ok "Bundled Caddy proxy is running for https://$(env_get TRACKDOCK_DOMAIN)"
    elif docker compose -p "$COMPOSE_PROJECT" --env-file "$ENV_FILE" -f "$(compose_file_for "$tier")" ps --status running --services 2>/dev/null | grep -qx "trackdock"; then
      info "Reloading stack so updated proxy env & bind address take effect..."
      dc "$tier" up -d --remove-orphans
    fi
  fi
}

cmd_upgrade() {
  [[ $# -gt 0 ]] || die "upgrade requires a target tier: l1, l2, l3, or l4."
  local target="$1"
  shift
  local target_rank
  target_rank="$(tier_rank "$target")"

  local days="3650"
  local do_build="false"
  local custom_image=""
  local dry_run="false"
  local auto_yes="false"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --days)    days="${2:?--days requires a number}"; shift 2 ;;
      --build)   do_build="true"; shift ;;
      --image)   custom_image="${2:?--image requires a value}"; shift 2 ;;
      --dry-run) dry_run="true"; shift ;;
      -y|--yes)  auto_yes="true"; shift ;;
      -h|--help) usage; exit 0 ;;
      *) die "Unknown option for upgrade: $1" ;;
    esac
  done

  [[ "$days" =~ ^[1-9][0-9]{0,3}$ ]] && (( days <= 3650 )) || die "--days must be between 1 and 3650."
  require_prereqs
  [[ -f "$ENV_FILE" ]] || die "${ENV_FILE} not found. Run './deploy/trackdock.sh install <tier>' first."
  if [[ "$dry_run" != true ]]; then ensure_env_file "l0" "$custom_image" ""; fi

  local current
  current="$(env_get TRACKDOCK_TIER || echo l0)"
  local current_rank
  current_rank="$(tier_rank "$current")"

  if (( target_rank <= current_rank )); then
    die "Target tier '${target}' must be strictly higher than current tier '${current}'. (Use 'update' for same-tier version upgrades.)"
  fi

  local pg_pw ch_pw port pg_url ch_url sqlite_url
  pg_pw="$(env_get POSTGRES_PASSWORD || true)"
  ch_pw="$(env_get CLICKHOUSE_PASSWORD || true)"
  port="$(env_get TRACKDOCK_PORT || echo 3000)"
  sqlite_url="sqlite:///data/trackdock.db"
  pg_url="postgres://trackdock:${pg_pw}@postgres:5432/trackdock"
  ch_url="clickhouse://trackdock:${ch_pw}@clickhouse:8123/trackdock"

  local need_meta_mig="false"
  local store_from=""
  local store_to=""
  local store_meta=""

  if (( current_rank == 0 )); then
    need_meta_mig="true"
    store_from="$sqlite_url"
    store_meta="$pg_url"
    if (( target_rank == 1 )); then
      store_to="$pg_url"
    else
      store_to="$ch_url"
    fi
  elif (( current_rank == 1 && target_rank >= 2 )); then
    store_from="$pg_url"
    store_to="$ch_url"
    store_meta="$pg_url"
  fi

  printf "\n%s=== Trackdock Progressive Upgrade Plan ===%s\n" "$C_BOLD" "$C_RESET"
  printf "  Current Tier : %s\n" "$(tier_desc "$current")"
  printf "  Target Tier  : %s\n" "$(tier_desc "$target")"
  printf "  Infra To Start: %s\n" "$(infra_services_for "$target")"
  printf "  Metadata Mig : %s\n" "$([[ "$need_meta_mig" == "true" ]] && echo "SQLite -> PostgreSQL (migrate-meta)" || echo "None (stays in PostgreSQL)")"
  if [[ -n "$store_to" ]]; then
    printf "  Events Mig   : %s -> %s (migrate-store, last %s days)\n" \
      "$([[ "$current_rank" == 0 ]] && echo SQLite || echo PostgreSQL)" \
      "$([[ "$target_rank" == 1 ]] && echo PostgreSQL || echo ClickHouse)" \
      "$days"
  else
    printf "  Events Mig   : None (stays in ClickHouse; attaches NATS/Valkey)\n"
  fi
  printf "  Dry Run      : %s\n\n" "$dry_run"

  if [[ "$dry_run" == "true" ]]; then
    ok "Dry-run complete. No changes were made."
    exit 0
  fi

  confirm_or_abort "Proceed with upgrading $(upper "$current") -> $(upper "$target")?" "$auto_yes"

  # 1. Pre-upgrade backup
  perform_backup "$current" "pre-upgrade-${current}-to-${target}"

  # 2. Prepare image if requested
  prepare_image "$target" "$do_build" "$custom_image"

  # 3. Start target infrastructure services and wait until healthy
  local infra
  infra="$(infra_services_for "$target")"
  if [[ -n "$infra" ]]; then
    info "Starting target infrastructure services (${infra}) and waiting for healthchecks..."
    # shellcheck disable=SC2086
    dc "$target" up -d --wait $infra
    ok "Infrastructure services are healthy."
  fi

  # 4. Stop running trackdock app cleanly so in-process WAL flushes before data cutover
  if dc "$current" ps --status running --services | grep -qx "trackdock"; then
    info "Gracefully stopping running Trackdock ($(upper "$current")) to flush WAL before cutover..."
    dc "$current" stop -t 20 trackdock
  fi

  # 5. Execute data migrations inside the target compose network (sharing trackdock_data volume)
  if [[ "$need_meta_mig" == "true" ]]; then
    info "Migrating metadata: SQLite -> PostgreSQL..."
    dc "$target" run --rm --no-deps trackdock \
      migrate-meta --from "$sqlite_url" --to "$pg_url"
    ok "Metadata migration completed."
  fi

  if [[ -n "$store_to" ]]; then
    info "Backfilling historical events, sessions, profiles, and replays (--days ${days})..."
    dc "$target" run --rm --no-deps trackdock \
      migrate-store --from "$store_from" --to "$store_to" --meta "$store_meta" --days "$days"
    ok "Historical event store backfill completed."
  fi

  # 6. Persist new tier and start Trackdock on the target topology
  env_set TRACKDOCK_TIER "$target"
  info "Starting Trackdock on ${C_BOLD}$(upper "$target")${C_RESET}..."
  dc "$target" up -d

  wait_healthz "$port" 90
  ok "Successfully upgraded Trackdock: $(upper "$current") -> $(upper "$target")!"
}

cmd_update() {
  local do_build="false"
  local custom_image=""
  local auto_yes="false"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --build)   do_build="true"; shift ;;
      --image)   custom_image="${2:?--image requires a value}"; shift 2 ;;
      -y|--yes)  auto_yes="true"; shift ;;
      -h|--help) usage; exit 0 ;;
      *) die "Unknown option for update: $1" ;;
    esac
  done

  require_prereqs
  [[ -f "$ENV_FILE" ]] || die "${ENV_FILE} not found. Run './deploy/trackdock.sh install <tier>' first."

  local tier port
  tier="$(env_get TRACKDOCK_TIER || echo l0)"
  tier_rank "$tier" >/dev/null
  port="$(env_get TRACKDOCK_PORT || echo 3000)"

  if [[ -n "$custom_image" ]]; then
    env_set TRACKDOCK_IMAGE "$custom_image"
  fi
  local effective_img
  effective_img="$(env_get TRACKDOCK_IMAGE || echo ghcr.io/trackdock/trackdock:latest)"

  info "Updating Trackdock app on $(upper "$tier") (image: ${effective_img}, local build: ${do_build})..."
  confirm_or_abort "Create backup and update Trackdock on $(upper "$tier")?" "$auto_yes"

  perform_backup "$tier" "pre-update-${tier}"

  if [[ "$do_build" == "true" ]]; then
    dc "$tier" build trackdock
  else
    dc "$tier" pull trackdock
  fi

  dc "$tier" up -d --no-deps trackdock
  wait_healthz "$port" 90
  ok "Trackdock updated cleanly on $(upper "$tier")!"
}

cmd_import() {
  require_prereqs
  [[ -f "$ENV_FILE" ]] || die "${ENV_FILE} not found. Run './deploy/trackdock.sh install <tier>' first."
  [[ $# -gt 0 ]] || die "import requires a source: openpanel, plausible, or umami (e.g. ./deploy/trackdock.sh import openpanel --help)"
  local tier
  tier="$(env_get TRACKDOCK_TIER || echo l0)"
  tier_rank "$tier" >/dev/null
  if dc "$tier" ps --status running --services | grep -qx "trackdock"; then
    dc "$tier" exec -T trackdock trackdock import "$@"
  else
    dc "$tier" run --rm trackdock import "$@"
  fi
}

cmd_backup() {
  require_prereqs
  [[ -f "$ENV_FILE" ]] || die "${ENV_FILE} not found."
  local tier
  tier="$(env_get TRACKDOCK_TIER || echo l0)"
  tier_rank "$tier" >/dev/null
  perform_backup "$tier" "manual"
}

setup_geoip_databases() {
  local city_url="$1"
  local asn_url="$2"
  local force="${3:-false}"
  local best_effort="${4:-false}"
  local city_file="${GEOIP_DIR}/GeoLite2-City.mmdb"
  local asn_file="${GEOIP_DIR}/GeoLite2-ASN.mmdb"

  mkdir -p "$GEOIP_DIR"

  if ! command -v curl >/dev/null 2>&1; then
    if [[ "$best_effort" == "true" ]]; then
      warn "curl not found; skipping automatic GeoIP & ASN database download (run './deploy/trackdock.sh geoip' later)."
      return 0
    fi
    die "curl is required to download GeoIP databases."
  fi

  local failed="false"
  if [[ "$force" == "true" || ! -s "$city_file" ]]; then
    info "Downloading GeoLite2-City.mmdb into ${GEOIP_DIR}..."
    if curl -fsSL --connect-timeout 15 --max-time 120 "$city_url" -o "${city_file}.tmp" && [[ -s "${city_file}.tmp" ]]; then
      mv "${city_file}.tmp" "$city_file"
    else
      rm -f "${city_file}.tmp"
      failed="true"
      if [[ "$best_effort" == "true" ]]; then
        warn "Failed to download GeoLite2-City.mmdb; continuing without city GeoIP (run './deploy/trackdock.sh geoip' later)."
      else
        die "Failed to download GeoLite2-City.mmdb from ${city_url}"
      fi
    fi
  fi

  if [[ "$force" == "true" || ! -s "$asn_file" ]]; then
    info "Downloading GeoLite2-ASN.mmdb into ${GEOIP_DIR}..."
    if curl -fsSL --connect-timeout 15 --max-time 120 "$asn_url" -o "${asn_file}.tmp" && [[ -s "${asn_file}.tmp" ]]; then
      mv "${asn_file}.tmp" "$asn_file"
    else
      rm -f "${asn_file}.tmp"
      failed="true"
      if [[ "$best_effort" == "true" ]]; then
        warn "Failed to download GeoLite2-ASN.mmdb; continuing without ASN lookup (run './deploy/trackdock.sh geoip' later)."
      else
        die "Failed to download GeoLite2-ASN.mmdb from ${asn_url}"
      fi
    fi
  fi

  # Only persist env paths for databases that actually exist so Trackdock never logs missing-file warnings.
  if [[ -s "$city_file" ]]; then
    env_set TRACKDOCK_GEOIP_DB "/geoip/GeoLite2-City.mmdb"
  fi
  if [[ -s "$asn_file" ]]; then
    env_set TRACKDOCK_ASN_DB "/geoip/GeoLite2-ASN.mmdb"
  fi

  if [[ "$failed" == "false" ]]; then
    ok "GeoIP City & ASN databases are ready in ${GEOIP_DIR}"
  fi
}

cmd_geoip() {
  local city_url="${TRACKDOCK_GEOIP_CITY_URL:-https://github.com/P3TERX/GeoLite.mmdb/raw/download/GeoLite2-City.mmdb}"
  local asn_url="${TRACKDOCK_GEOIP_ASN_URL:-https://github.com/P3TERX/GeoLite.mmdb/raw/download/GeoLite2-ASN.mmdb}"
  local dry_run="false"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --city-url) city_url="${2:?--city-url requires a URL}"; shift 2 ;;
      --asn-url)  asn_url="${2:?--asn-url requires a URL}"; shift 2 ;;
      --dry-run)  dry_run="true"; shift ;;
      -h|--help)  usage; exit 0 ;;
      *) die "Unknown option for geoip: $1" ;;
    esac
  done

  ensure_env_file "l0" "" ""
  mkdir -p "$GEOIP_DIR"
  if [[ "$dry_run" == "true" ]]; then
    info "Dry-run: would download City MMDB from ${city_url} and ASN MMDB from ${asn_url} into ${GEOIP_DIR}"
    return 0
  fi

  setup_geoip_databases "$city_url" "$asn_url" "true" "false"

  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    local tier
    tier="$(env_get TRACKDOCK_TIER || echo l0)"
    if docker compose -p "$COMPOSE_PROJECT" --env-file "$ENV_FILE" -f "$(compose_file_for "$tier")" ps --status running --services 2>/dev/null | grep -qx "trackdock"; then
      info "Restarting Trackdock on $(upper "$tier") to load GeoIP & ASN databases..."
      dc "$tier" up -d trackdock
      wait_healthz "$(env_get TRACKDOCK_PORT || echo 3000)" 60
    fi
  fi
}

cmd_status() {
  require_prereqs
  [[ -f "$ENV_FILE" ]] || die "${ENV_FILE} not found. Trackdock is not installed yet."
  local tier port
  tier="$(env_get TRACKDOCK_TIER || echo l0)"
  port="$(env_get TRACKDOCK_PORT || echo 3000)"
  info "Configured tier: $(tier_desc "$tier")"
  dc "$tier" ps
  printf "\n"
  if curl -fsS --max-time 3 "http://127.0.0.1:${port}/healthz" >/dev/null 2>&1; then
    ok "Healthz: $(curl -fsS --max-time 3 "http://127.0.0.1:${port}/healthz")"
  else
    warn "Trackdock HTTP endpoint http://127.0.0.1:${port}/healthz is not reachable."
  fi
}

cmd_logs() {
  require_prereqs
  [[ -f "$ENV_FILE" ]] || die "${ENV_FILE} not found."
  local tier
  tier="$(env_get TRACKDOCK_TIER || echo l0)"
  local svc="${1:-trackdock}"
  dc "$tier" logs -f --tail 100 "$svc"
}

cmd_down() {
  require_prereqs
  [[ -f "$ENV_FILE" ]] || die "${ENV_FILE} not found."
  local tier
  tier="$(env_get TRACKDOCK_TIER || echo l0)"
  info "Stopping Trackdock $(upper "$tier") containers (persistent volumes are kept intact)..."
  dc "$tier" down
  ok "Stopped."
}

# ---- Entrypoint ----
main() {
  if [[ $# -eq 0 ]]; then
    usage
    exit 0
  fi

  local cmd="$1"
  shift
  case "$cmd" in
    install) cmd_install "$@" ;;
    proxy)   cmd_proxy "$@" ;;
    geoip)   cmd_geoip "$@" ;;
    upgrade) cmd_upgrade "$@" ;;
    update)  cmd_update "$@" ;;
    import)  cmd_import "$@" ;;
    backup)  cmd_backup "$@" ;;
    status)  cmd_status "$@" ;;
    logs)    cmd_logs "$@" ;;
    down)    cmd_down "$@" ;;
    -h|--help|help) usage ;;
    *) die "Unknown command: '${cmd}'. Run './deploy/trackdock.sh --help' for usage." ;;
  esac
}

main "$@"
