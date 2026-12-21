#!/usr/bin/env bash
set -euo pipefail

# Syncs monorepo SDK subdirectories into their standalone read-only distribution mirrors:
#   sdks/swift -> github.com/trackdock/trackdock-swift  (required by SwiftPM)
#   sdks/go    -> github.com/trackdock/trackdock-go     (clean Go module root)
#
# Usage:
#   ./scripts/sync-sdk-mirrors.sh [--tag v0.1.0] [--target all|swift|go] [--dry-run]
#
# Authentication:
#   - In CI: set SDK_MIRROR_TOKEN (PAT with contents:write on mirror repos).
#   - Locally: uses git SSH (git@github.com:trackdock/<repo>.git) when SDK_MIRROR_TOKEN is unset.

TAG=""
TARGET="all"
DRY_RUN="false"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --tag)
      TAG="$2"
      shift 2
      ;;
    --target)
      TARGET="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN="true"
      shift
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCE_SHA="$(git -C "${ROOT_DIR}" rev-parse --short HEAD)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

sync_one() {
  local subdir="$1"
  local repo_name="$2"
  local label="$3"
  local src="${ROOT_DIR}/${subdir}"

  if [[ ! -d "${src}" ]]; then
    echo "Missing source directory: ${src}" >&2
    exit 1
  fi

  local remote_url
  if [[ -n "${SDK_MIRROR_TOKEN:-}" ]]; then
    remote_url="https://x-access-token:${SDK_MIRROR_TOKEN}@github.com/trackdock/${repo_name}.git"
  else
    remote_url="git@github.com:trackdock/${repo_name}.git"
  fi

  echo "=== Syncing ${subdir} -> trackdock/${repo_name} (${label}) ==="
  local work="${TMP_DIR}/${repo_name}"
  mkdir -p "${work}"
  git -C "${work}" init -b main >/dev/null
  git -C "${work}" config user.name "${GIT_AUTHOR_NAME:-Trackdock Release Bot}"
  git -C "${work}" config user.email "${GIT_AUTHOR_EMAIL:-41898282+github-actions[bot]@users.noreply.github.com}"

  # Preserve existing mirror history when the remote already has a main branch.
  if git ls-remote --exit-code --heads "${remote_url}" main >/dev/null 2>&1; then
    git -C "${work}" remote add origin "${remote_url}"
    git -C "${work}" fetch --depth=1 origin main >/dev/null
    git -C "${work}" reset --hard FETCH_HEAD >/dev/null
    find "${work}" -mindepth 1 -maxdepth 1 ! -name '.git' -exec rm -rf {} +
  else
    git -C "${work}" remote add origin "${remote_url}"
  fi

  # Copy only tracked SDK source files (excluding build artifacts like .build/ or coverage).
  (
    cd "${src}"
    git ls-files -z | xargs -0 -I{} sh -c 'mkdir -p "$2/$(dirname "$1")" && cp -p "$1" "$2/$1"' _ {} "${work}"
  )

  git -C "${work}" add -A
  if ! git -C "${work}" diff --cached --quiet; then
    git -C "${work}" commit -m "chore(sync): sync ${subdir} from trackdock/trackdock@${SOURCE_SHA}" >/dev/null
  else
    echo "No file changes for trackdock/${repo_name}."
  fi

  if [[ "${DRY_RUN}" == "true" ]]; then
    echo "[dry-run] Would push main to trackdock/${repo_name}${TAG:+ and tag ${TAG}}"
    return
  fi

  git -C "${work}" push origin main

  if [[ -n "${TAG}" ]]; then
    if git ls-remote --exit-code --tags "${remote_url}" "refs/tags/${TAG}" >/dev/null 2>&1; then
      echo "Tag ${TAG} already exists on trackdock/${repo_name}; skipping."
    else
      git -C "${work}" tag -a "${TAG}" -m "Release ${label} ${TAG}"
      git -C "${work}" push origin "${TAG}"
    fi
  fi
}

case "${TARGET}" in
  all)
    sync_one "sdks/swift" "trackdock-swift" "Trackdock Swift SDK"
    sync_one "sdks/go" "trackdock-go" "Trackdock Go SDK"
    ;;
  swift)
    sync_one "sdks/swift" "trackdock-swift" "Trackdock Swift SDK"
    ;;
  go)
    sync_one "sdks/go" "trackdock-go" "Trackdock Go SDK"
    ;;
  *)
    echo "Invalid --target '${TARGET}' (expected all, swift, or go)" >&2
    exit 1
    ;;
esac
