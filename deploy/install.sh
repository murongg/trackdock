#!/usr/bin/env bash
# Trackdock One-Line Installer
# Usage:
#   curl -fsSL https://trackdock.dev/install.sh | bash
#   curl -fsSL https://trackdock.dev/install.sh | bash -s -- l2
#   curl -fsSL https://trackdock.dev/install.sh | bash -s -- l1 --port 8080
#   curl -fsSL https://trackdock.dev/install.sh | bash -s -- l0 --domain analytics.example.com --proxy caddy
#   curl -fsSL https://trackdock.dev/install.sh | bash -s -- l1 --port 3100 --domain analytics.example.com --proxy nginx
#   curl -fsSL https://trackdock.dev/install.sh | bash -s -- --download-only

set -euo pipefail

REPO="${TRACKDOCK_REPO:-trackdock/trackdock}"
REF="${TRACKDOCK_REF:-main}"
INSTALL_DIR="${TRACKDOCK_DIR:-./trackdock}"
RAW_BASE="https://raw.githubusercontent.com/${REPO}/${REF}/deploy"

if [[ -t 1 ]]; then
  C_RESET=$'\033[0m'
  C_CYAN=$'\033[36m'
  C_GREEN=$'\033[32m'
  C_RED=$'\033[31m'
else
  C_RESET="" C_CYAN="" C_GREEN="" C_RED=""
fi

info() { printf "%s[INFO]%s %s\n" "$C_CYAN" "$C_RESET" "$*"; }
ok()   { printf "%s[OK]%s   %s\n" "$C_GREEN" "$C_RESET" "$*"; }
die()  { printf "%s[ERR]%s  %s\n" "$C_RED" "$C_RESET" "$*" >&2; exit 1; }

command -v curl >/dev/null 2>&1 || die "curl is required to download Trackdock deployment files."

DOWNLOAD_ONLY=false
TIER="l0"
EXTRA_ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    l0|l1|l2|l3|l4)
      TIER="$1"
      shift
      ;;
    --download-only)
      DOWNLOAD_ONLY=true
      shift
      ;;
    --dir)
      [[ $# -ge 2 ]] || die "--dir requires a path argument"
      INSTALL_DIR="$2"
      shift 2
      ;;
    -h|--help)
      cat <<'EOF'
Trackdock One-Line Installer

Usage:
  curl -fsSL https://trackdock.dev/install.sh | bash
  curl -fsSL https://trackdock.dev/install.sh | bash -s -- [l0|l1|l2|l3|l4] [options]

Options:
  --dir <path>       Target directory (default: ./trackdock)
  --download-only    Download deploy/ files without starting Docker containers
  --port <port>      Host HTTP port passed to trackdock.sh (default: 3000)
  --domain <host>    Public domain (enables TRACKDOCK_TRUST_PROXY & HTTPS reverse proxy)
  --proxy <mode>     Reverse proxy mode: caddy (auto HTTPS), nginx, caddy-host, or none
  --email <addr>     Optional ACME email for Caddy Let's Encrypt certificates
  --no-geoip         Skip automatic offline GeoIP City & ASN database download
  --image <ref>      Docker image ref passed to trackdock.sh
  --dry-run          Preview actions without executing
  -y, --yes          Skip confirmation prompts
EOF
      exit 0
      ;;
    *)
      EXTRA_ARGS+=("$1")
      shift
      ;;
  esac
done

DEPLOY_DIR="${INSTALL_DIR}/deploy"
mkdir -p "${DEPLOY_DIR}/clickhouse"

FILES=(
  "trackdock.sh"
  "docker-compose.l0.yml"
  "docker-compose.l1.yml"
  "docker-compose.l2.yml"
  "docker-compose.l3.yml"
  "docker-compose.l4.yml"
  "docker-compose.caddy.yml"
  "clickhouse/trackdock_tuning.xml"
)

info "Downloading Trackdock deployment files (${REPO}@${REF}) into ${DEPLOY_DIR} ..."
for rel in "${FILES[@]}"; do
  curl -fsSL "${RAW_BASE}/${rel}" -o "${DEPLOY_DIR}/${rel}" \
    || die "Failed to download ${RAW_BASE}/${rel}"
done
chmod +x "${DEPLOY_DIR}/trackdock.sh"
ok "Downloaded deployment bundle to ${DEPLOY_DIR}"

if [[ "$DOWNLOAD_ONLY" == "true" ]]; then
  printf "\nNext steps:\n"
  printf "  cd %s\n" "${INSTALL_DIR}"
  printf "  ./deploy/trackdock.sh install %s\n\n" "${TIER}"
  exit 0
fi

command -v docker >/dev/null 2>&1 || die "Docker is required. Install Docker first, then run: ${DEPLOY_DIR}/trackdock.sh install ${TIER}"

info "Starting Trackdock (${TIER}) ..."
# Pass extra flags safely even under bash 3.2 set -u when EXTRA_ARGS is empty
if [[ ${#EXTRA_ARGS[@]} -gt 0 ]]; then
  exec "${DEPLOY_DIR}/trackdock.sh" install "${TIER}" "${EXTRA_ARGS[@]}"
else
  exec "${DEPLOY_DIR}/trackdock.sh" install "${TIER}"
fi
