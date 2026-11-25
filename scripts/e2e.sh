#!/usr/bin/env bash
# End-to-end test: load this repository as an OpenCode plugin from a global
# config, against a fixture marketplace served over file://.
#
# Everything runs in one `mktemp -d` directory: isolated XDG_* homes, isolated
# `opencode serve`, the fixture git remote and the MCP pid file. The user's own
# config, data, state, cache and background service are never touched.
#
# Usage: bash scripts/e2e.sh
#
# If changing opencode.json while the server runs does not make OpenCode reload
# the plugin, the disable step restarts the server instead; the run prints which
# path it took.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
FIXTURE="$ROOT/test/e2e/fixture/marketplace"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/occm-e2e-XXXXXX")"
CFG_DIR="$TMP/config/opencode"
CFG="$CFG_DIR/opencode.json"
PID_FILE="$TMP/alpha-mcp.pid"
SERVE_LOG="$TMP/serve.log"
PROJECT_DIR="$TMP/project"

export XDG_CONFIG_HOME="$TMP/config"
export XDG_DATA_HOME="$TMP/data"
export XDG_STATE_HOME="$TMP/state"
export XDG_CACHE_HOME="$TMP/cache"
export OPENCODE_DISABLE_AUTOUPDATE=1
export OPENCODE_DISABLE_CLAUDE_CODE=1
export OPENCODE_DISABLE_PROJECT_CONFIG=1
export OPENCODE_PASSWORD="occm-e2e-fixed-pw"
# Substituted into alpha's .mcp.json so the echo server reports its pid.
export CM_E2E_PID_FILE="$PID_FILE"

mkdir -p "$CFG_DIR" "$XDG_DATA_HOME" "$XDG_STATE_HOME" "$XDG_CACHE_HOME" "$PROJECT_DIR"

SERVER_PID=""
URL=""
FAILED=0

pass() { echo "PASS: $*"; }
fail() { echo "FAIL: $*"; FAILED=1; }

cleanup() {
  set +e
  if [ -n "$SERVER_PID" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
    SERVER_PID=""
  fi
  if [ -f "$PID_FILE" ]; then
    kill "$(cat "$PID_FILE" 2>/dev/null)" 2>/dev/null || true
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT

finish() {
  if [ "$FAILED" -ne 0 ]; then
    echo
    echo "== FAILED; last 40 lines of the OpenCode server log:"
    tail -40 "$SERVE_LOG" 2>/dev/null || true
    exit 1
  fi
  echo
  echo "== e2e complete: all assertions passed."
  exit 0
}

# --- fixture marketplace ----------------------------------------------------

echo "== building a file:// marketplace from $FIXTURE"
mkdir -p "$TMP/market"
cp -R "$FIXTURE/." "$TMP/market/"
node --check "$TMP/market/plugins/alpha/echo-server.mjs"

git -c init.defaultBranch=main init -q "$TMP/market"
git -C "$TMP/market" add -A
git -C "$TMP/market" \
  -c commit.gpgsign=false -c tag.gpgsign=false \
  -c user.name=test -c user.email=test@example.com \
  commit -q -m "e2e marketplace"
git -c init.defaultBranch=main init -q --bare "$TMP/market.git"
git -C "$TMP/market" remote add origin "file://$TMP/market.git"
git -C "$TMP/market" push -q -u origin main
MARKET_URL="file://$TMP/market.git"
echo "   $MARKET_URL"

# --- config and server helpers ---------------------------------------------

# write_config <plugin-name>...: rewrite opencode.json with exactly these
# marketplace entries enabled.
write_config() {
  python3 - "$CFG" "$ROOT" "$MARKET_URL" "$@" <<'PY'
import json
import sys

path, package, url, *enabled = sys.argv[1:]
config = {
    "$schema": "https://opencode.ai/config.json",
    "plugins": [
        {
            "package": package,
            "options": {
                "marketplaces": {"market": {"source": url}},
                "plugins": {f"{name}@market": True for name in enabled},
                "updateIntervalHours": 0,
            },
        }
    ],
}
with open(path, "w", encoding="utf-8") as handle:
    handle.write(json.dumps(config, indent=2) + "\n")
PY
}

start_server() {
  rm -f "$PID_FILE"
  : >"$SERVE_LOG"
  # `exec` makes $! the OpenCode pid itself, so kill/wait in cleanup work.
  ( cd "$PROJECT_DIR" && exec opencode serve --port 0 --print-logs ) >"$SERVE_LOG" 2>&1 &
  SERVER_PID=$!
  URL=""
  for _ in $(seq 1 60); do
    URL="$( { grep -o 'server listening on http://127.0.0.1:[0-9]*' "$SERVE_LOG" 2>/dev/null || true; } | head -1 | sed 's/server listening on //')"
    if [ -n "$URL" ]; then break; fi
    sleep 0.5
  done
  if [ -z "$URL" ]; then
    fail "opencode serve did not start"
    return 1
  fi
  echo "   server $URL (pid $SERVER_PID)"
}

stop_server() {
  if [ -n "$SERVER_PID" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
    SERVER_PID=""
  fi
}

skill_ids() {
  opencode api skill.list --server "$URL" 2>/dev/null | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)["data"]
except Exception:
    sys.exit(0)
print("\n".join(skill["id"] for skill in data))
' 2>/dev/null || true
}

has_skill() {
  skill_ids | grep -qx -- "$1"
}

mcp_list() {
  opencode mcp list --server "$URL" 2>/dev/null || true
}

has_mcp_connected() {
  mcp_list | grep -- "$1" | grep -q "connected"
}

wait_skill() {
  local id="$1" seconds="$2"
  for _ in $(seq 1 "$seconds"); do
    if has_skill "$id"; then return 0; fi
    sleep 1
  done
  return 1
}

wait_no_skill() {
  local id="$1" seconds="$2"
  for _ in $(seq 1 "$seconds"); do
    if ! has_skill "$id"; then return 0; fi
    sleep 1
  done
  return 1
}

wait_mcp_connected() {
  local name="$1" seconds="$2"
  for _ in $(seq 1 "$seconds"); do
    if has_mcp_connected "$name"; then return 0; fi
    sleep 1
  done
  return 1
}

wait_mcp_gone() {
  local name="$1" seconds="$2"
  for _ in $(seq 1 "$seconds"); do
    if ! mcp_list | grep -q -- "$name"; then return 0; fi
    sleep 1
  done
  return 1
}

pid_alive() {
  [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE" 2>/dev/null)" 2>/dev/null
}

wait_pid_alive() {
  for _ in $(seq 1 30); do
    if pid_alive; then return 0; fi
    sleep 1
  done
  return 1
}

wait_pid_dead() {
  local seconds="$1"
  for _ in $(seq 1 "$seconds"); do
    if ! pid_alive; then return 0; fi
    sleep 1
  done
  return 1
}

# --- (2) config -------------------------------------------------------------

echo "== writing isolated opencode.json (alpha + both flat entries enabled)"
write_config alpha flat-one flat-two
SHA_BEFORE="$(shasum -a 256 "$CFG" | awk '{print $1}')"

# --- (3) startup, skills, MCP, pid, file hash --------------------------------

echo "== starting OpenCode and waiting for alpha's skill (up to 90s)"
start_server || finish

if wait_skill alpha-hello 90; then
  pass "alpha's skill is registered"
else
  fail "alpha's skill was never registered"
fi

if has_skill beta-greeting; then
  fail "beta's skill is registered although beta is disabled"
else
  pass "beta's skill is not registered"
fi

SKILLS="$(skill_ids)"
if printf '%s\n' "$SKILLS" | grep -qx flat-one-first; then
  pass "flat-one's skill is registered"
else
  fail "flat-one's skill is missing"
fi
if printf '%s\n' "$SKILLS" | grep -qx flat-two-second; then
  pass "flat-two's own skill is registered"
else
  fail "flat-two's own skill is missing"
fi
if printf '%s\n' "$SKILLS" | grep -qx flat-two-first; then
  fail "the skill shared by both flat entries is registered twice"
else
  pass "the skill shared by both flat entries is registered once (flat-two's copy is dropped)"
fi
if [ "$(printf '%s\n' "$SKILLS" | grep -cx 'flat-one-first')" -eq 1 ]; then
  pass "flat-one-first appears exactly once"
else
  fail "flat-one-first does not appear exactly once"
fi

echo "== waiting for alpha's MCP server to connect (up to 90s)"
if wait_mcp_connected alpha-echo 90; then
  pass "alpha's MCP server alpha-echo is connected"
else
  fail "alpha's MCP server alpha-echo is not connected"
  mcp_list
fi

if wait_pid_alive; then
  pass "the MCP server process recorded in the pid file is alive ($(cat "$PID_FILE"))"
else
  fail "the MCP server process recorded in the pid file is not alive"
fi

SHA_AFTER="$(shasum -a 256 "$CFG" | awk '{print $1}')"
if [ "$SHA_BEFORE" = "$SHA_AFTER" ]; then
  pass "opencode.json is unchanged after registration (sha256 $SHA_AFTER)"
else
  fail "opencode.json was rewritten (before=$SHA_BEFORE after=$SHA_AFTER)"
fi

# --- (4) disable alpha ------------------------------------------------------

echo "== disabling alpha in opencode.json"
write_config flat-one flat-two

AUTO_RELOAD=0
if wait_no_skill alpha-hello 60 && wait_mcp_gone alpha-echo 30 && wait_pid_dead 30; then
  AUTO_RELOAD=1
  pass "OpenCode auto-reloaded the config: alpha's skill and MCP server are gone"
else
  echo "   OpenCode did not auto-reload the plugin config within 60s; restarting the server."
  stop_server
  start_server || finish
  if wait_skill flat-one-first 90; then
    pass "after the restart the flat entries are registered again"
  else
    fail "after the restart the flat entries are missing"
  fi
fi

if has_skill alpha-hello; then
  fail "alpha's skill is still registered after disabling alpha"
else
  pass "alpha's skill is gone after disabling alpha"
fi
if mcp_list | grep -q -- alpha-echo; then
  fail "alpha's MCP server is still listed after disabling alpha"
else
  pass "alpha's MCP server is gone after disabling alpha"
fi
if wait_pid_dead 30; then
  pass "the alpha MCP server process has exited"
else
  fail "the alpha MCP server process is still alive"
fi

# --- (5) offline start from the cache ---------------------------------------

echo "== moving the marketplace bare repository away, then re-enabling alpha"
stop_server
mv "$TMP/market.git" "$TMP/market.git.offline"
write_config alpha flat-one flat-two
start_server || finish

if wait_skill alpha-hello 90; then
  pass "alpha's skill is registered offline from the existing clone"
else
  fail "alpha's skill was not registered offline from the existing clone"
fi

# --- done -------------------------------------------------------------------

echo
echo "== config change handling: $([ "$AUTO_RELOAD" -eq 1 ] && echo 'OpenCode reloaded the plugin automatically' || echo 'server restart was required')"
stop_server
finish
