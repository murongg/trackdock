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
  ./deploy/trackdock.sh upgrade <l1|l2|l3|l4> [options]
  ./deploy/trackdock.sh update [options]
  ./deploy/trackdock.sh import <openpanel|plausible|umami> [import-args...]
  ./deploy/trackdock.sh backup
  ./deploy/trackdock.sh status
  ./deploy/trackdock.sh logs [service]
  ./deploy/trackdock.sh down

Commands:
  install [tier]   Deploy Trackdock at the requested tier (default: l0).
                   Creates deploy/.env with random secrets on first run.
  upgrade <tier>   Upgrade from current tier to a higher tier (e.g. l0 -> l1 -> l2 -> l3 -> l4).
                   Automatically runs: backup -> start target DB/infra -> graceful drain ->
                   migrate-meta / migrate-store -> switch compose tier -> /healthz check.
  update           Upgrade Trackdock app version on the current tier (pull new image or --build)
                   with automatic pre-upgrade backup and schema migration verification.
  import <src>     Import historical data from OpenPanel, Plausible CE, or Umami into the running stack.
  backup           Create a point-in-time backup (SQLite VACUUM INTO for L0; pg_dump for L1+, plus ClickHouse for L2+).
  status           Show running containers and live /healthz topology.
  logs [service]   Tail logs for trackdock (or a specific service such as postgres/clickhouse).
  down             Stop containers while preserving all persistent data volumes.

Options:
  --image <ref>    Override TRACKDOCK_IMAGE (e.g. ghcr.io/trackdock/trackdock:v0.2.0)
  --build          Build the Trackdock Docker image locally from ../Dockerfile
  --port <port>    Host HTTP port (default: 3000)
  --days <N>       Historical days to backfill during migrate-store (default: 3650)
  --dry-run        Print the exact upgrade/migration steps without executing them
  -y, --yes        Skip interactive confirmation prompts
  -h, --help       Show this help message

Examples:
  # 1. Start minimal L0 (SQLite) built locally from source
  ./deploy/trackdock.sh install l0 --build

  # 2. Preview L0 -> L1 (PostgreSQL) migration plan without making changes
  ./deploy/trackdock.sh upgrade l1 --dry-run

  # 3. Upgrade L0 -> L1 (migrates SQLite metadata + 3650d events into PostgreSQL)
  ./deploy/trackdock.sh upgrade l1

  # 4. Upgrade L1 -> L2 (adds ClickHouse 25.10 and backfills historical events)
  ./deploy/trackdock.sh upgrade l2 --days 365

  # 5. Upgrade L2 -> L3 (adds NATS JetStream) or L2 -> L4 (adds NATS + Valkey)
  ./deploy/trackdock.sh upgrade l4

  # 6. Upgrade Trackdock version in-place on the current tier
  ./deploy/trackdock.sh update --image ghcr.io/trackdock/trackdock:v0.2.0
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
  docker compose -p "$COMPOSE_PROJECT" --env-file "$ENV_FILE" -f "$file" "$@"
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

  if [[ $# -gt 0 && "$1" != --* && "$1" != -* ]]; then
    tier="$1"
    shift
  fi
  tier_rank "$tier" >/dev/null

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --build) do_build="true"; shift ;;
      --image) custom_image="${2:?--image requires a value}"; shift 2 ;;
      --port)  custom_port="${2:?--port requires a value}"; shift 2 ;;
      -y|--yes) shift ;;
      -h|--help) usage; exit 0 ;;
      *) die "Unknown option for install: $1" ;;
    esac
  done

  require_prereqs
  ensure_env_file "$tier" "$custom_image" "$custom_port"
  env_set TRACKDOCK_TIER "$tier"

  info "Deploying Trackdock ${C_BOLD}$(tier_desc "$tier")${C_RESET}..."
  prepare_image "$tier" "$do_build" "$custom_image"
  dc "$tier" up -d

  local port
  port="$(env_get TRACKDOCK_PORT || echo 3000)"
  wait_healthz "$port" 90
  ok "Trackdock $(upper "$tier") is ready at http://127.0.0.1:${port}"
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
