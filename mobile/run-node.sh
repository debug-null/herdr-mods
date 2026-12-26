#!/usr/bin/env bash
# Locate a Node >= 22 binary even under stripped macOS GUI PATHs (nvm, fnm, volta, asdf, mise, Homebrew).
set -euo pipefail

MIN_MAJOR=22
BEST_BIN=""
BEST_MAJOR=0
FOUND_DESC=""

check_node() {
  local bin="$1"
  [ -n "$bin" ] && [ -x "$bin" ] || return 0
  local ver major
  ver="$("$bin" -v 2>/dev/null || true)"
  [[ "$ver" =~ ^v([0-9]+)\. ]] || return 0
  major="${BASH_REMATCH[1]}"
  if [ -z "$FOUND_DESC" ] || [ "$major" -gt "$BEST_MAJOR" ]; then
    FOUND_DESC="$ver ($bin)"
  fi
  if [ "$major" -ge "$MIN_MAJOR" ] && [ "$major" -gt "$BEST_MAJOR" ]; then
    BEST_MAJOR="$major"
    BEST_BIN="$bin"
  fi
}

if [ -n "${HERDR_MOBILE_NODE:-}" ]; then
  if [ ! -x "$HERDR_MOBILE_NODE" ]; then
    echo "herdr-mobile: HERDR_MOBILE_NODE 不可执行: $HERDR_MOBILE_NODE" >&2
    exit 1
  fi
  check_node "$HERDR_MOBILE_NODE"
  if [ -z "$BEST_BIN" ]; then
    echo "herdr-mobile: 需要 Node >= ${MIN_MAJOR}（HERDR_MOBILE_NODE 版本为 ${FOUND_DESC:-未知}）" >&2
    exit 1
  fi
else
  # Version managers (newest first via glob + sort -V fallback)
  shopt -s nullglob
  for pat in \
    "$HOME/.nvm/versions/node/v"*/bin/node \
    "$HOME/.local/share/fnm/node-versions/v"*/installation/bin/node \
    "$HOME/Library/Application Support/fnm/node-versions/v"*/installation/bin/node; do
    check_node "$pat"
  done
  shopt -u nullglob

  for cand in \
    "$HOME/.volta/bin/node" \
    "$HOME/.asdf/shims/node" \
    "$HOME/.local/share/mise/shims/node" \
    "/opt/homebrew/bin/node" \
    "/usr/local/bin/node"; do
    check_node "$cand"
  done

  if PATH_NODE="$(command -v node 2>/dev/null || true)" && [ -n "$PATH_NODE" ]; then
    check_node "$PATH_NODE"
  fi
fi

if [ -z "$BEST_BIN" ]; then
  if [ -n "$FOUND_DESC" ]; then
    echo "herdr-mobile: 需要 Node >= ${MIN_MAJOR}（当前仅找到 ${FOUND_DESC}），请执行 nvm install 22 或 brew install node" >&2
  else
    echo "herdr-mobile: 未找到 Node >= ${MIN_MAJOR}，请执行 nvm install 22 或 brew install node" >&2
  fi
  exit 1
fi

export NODE_USE_ENV_PROXY=1
exec "$BEST_BIN" "$@"
