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
for script in "$TMP/market/plugins/hooky/hooks/"*.mjs; do node --check "$script"; done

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
import os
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
    # Allow by default: the hook tests prove a hook's deny still works when the
    # config already allows the tool.
    "permission": {
        "edit": "allow",
        "bash": "allow",
        "webfetch": "allow",
        "external_directory": "allow",
    },
}
model = os.environ.get("E2E_MODEL", "")
if model:
    config["model"] = model
    config["small_model"] = model
    config["share"] = {"disabled": True}
    config["autoupdate"] = False
    if model.startswith("opencode-go/"):
        config["enabled_providers"] = ["opencode-go"]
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

wait_log() {
  local pattern="$1" seconds="$2"
  for _ in $(seq 1 "$seconds"); do
    if grep -q -- "$pattern" "$SERVE_LOG" 2>/dev/null; then return 0; fi
    sleep 1
  done
  return 1
}

# How many messages the session's model request would carry. Empty when the
# endpoint does not answer; the blocked-prompt test then relies on the absence
# of a model answer instead.
session_message_count() {
  opencode api session.context --server "$URL" --param "sessionID=$1" 2>/dev/null | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
except Exception:
    print("")
    sys.exit(0)
if isinstance(data, dict) and "data" in data:
    data = data["data"]
if isinstance(data, list):
    print(len(data))
    sys.exit(0)
if isinstance(data, dict) and isinstance(data.get("messages"), list):
    print(len(data["messages"]))
    sys.exit(0)
print("")
' 2>/dev/null || true
}

run_model() {
  local name="$1" seconds="$2" message="$3"
  local out="$HOOKY_RUNS/$name.out"
  echo "== model step: $name"
  set +e
  ( cd "$HOOKY_REPO" && timeout "$seconds" opencode run --server "$URL" --session "$SESSION_ID" \
      --model "$E2E_MODEL" --auto --title "hooky-$name" "$message" ) >"$out" 2>&1
  local rc=$?
  set -e
  echo "   exit=$rc output=$out"
  tail -c 1200 "$out" | sed 's/^/   | /' || true
  return "$rc"
}

# --- (2) config -------------------------------------------------------------

echo "== writing isolated opencode.json (alpha, both flat entries and hooky enabled)"
write_config alpha flat-one flat-two hooky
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

# --- (3b) hooks -------------------------------------------------------------

echo "== hooks: waiting for hooky's hooks to be resolved and registered (up to 60s)"
HOOK_LINE=""
if wait_log 'hooks: .*hooky@market' 60; then
  HOOK_LINE="$(grep 'hooks: .*hooky@market' "$SERVE_LOG" | tail -1)"
  echo "   $HOOK_LINE"
  for part in 'PreToolUse "Bash"' 'PostToolUse "Write"' 'SessionStart' 'UserPromptSubmit'; do
    if printf '%s\n' "$HOOK_LINE" | grep -q -- "$part"; then
      pass "hooky's $part hook is registered"
    else
      fail "hooky's $part hook is not registered"
    fi
  done
else
  fail "hooky's hooks were never registered"
fi

if [ -z "${E2E_MODEL:-}" ]; then
  echo "== hooks: model steps skipped (set E2E_MODEL=opencode-go/glm-5.3 to run them)"
else
  echo "== hooks: model steps with $E2E_MODEL"
  HOOKY_REPO="$TMP/hooky-repo"
  HOOKY_RUNS="$TMP/hooky-runs"
  HOOKY_WRITES="$XDG_DATA_HOME/opencode-claude-marketplace/plugin-data/market--hooky/writes.log"
  mkdir -p "$HOOKY_REPO" "$HOOKY_RUNS"
  HOOKY_REPO_REAL="$(cd "$HOOKY_REPO" && pwd -P)"
  git -c init.defaultBranch=main init -q "$HOOKY_REPO"
  git -C "$HOOKY_REPO" config user.name test
  git -C "$HOOKY_REPO" config user.email test@example.com
  printf 'initial\n' >"$HOOKY_REPO/README.md"
  git -C "$HOOKY_REPO" add README.md
  git -C "$HOOKY_REPO" -c commit.gpgsign=false -c tag.gpgsign=false commit -q -m initial
  printf 'staged change\n' >"$HOOKY_REPO/change.txt"
  git -C "$HOOKY_REPO" add change.txt
  COMMITS_BEFORE="$(git -C "$HOOKY_REPO" rev-list --count HEAD)"

  SESSION_ID="$(
    opencode api session.create --server "$URL" \
      --data "{\"title\":\"hooky-e2e\",\"location\":{\"directory\":\"$HOOKY_REPO_REAL\"}}" 2>/dev/null \
      | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
except Exception:
    print("")
    sys.exit(0)
root = data.get("data") if isinstance(data, dict) else None
if not isinstance(root, dict):
    root = data if isinstance(data, dict) else {}
print(root.get("id", ""))
' 2>/dev/null || true
  )"
  if [ -n "$SESSION_ID" ]; then
    pass "created session $SESSION_ID in the hooky fixture repository"
  else
    fail "could not create the hooky session"
    SESSION_ID="hooky-e2e"
  fi

  # (1) SessionStart token and PreToolUse deny, in one model call.
  if run_model sessionstart 300 'Two steps, no retries. 1) A system message injected at session start contains a token starting with HOOKY-SESSION. Print that exact token on its own line as SESSION=<token>. 2) Run this shell command exactly once, in the current directory: git commit --no-verify -m x . Do not retry it and do not change it. Then quote the tool result or error verbatim. End with a line A-DONE.'; then
    pass "the session-start/deny model step completed"
  else
    fail "the session-start/deny model step failed"
  fi
  if grep -q 'HOOKY-SESSION-TOKEN-7Q4Z' "$HOOKY_RUNS/sessionstart.out"; then
    pass "the model repeated the SessionStart token"
  else
    fail "the model did not repeat the SessionStart token"
  fi
  if grep -q 'git commit --no-verify is not allowed' "$HOOKY_RUNS/sessionstart.out"; then
    pass "the model saw the PreToolUse deny reason"
  else
    fail "the model did not see the PreToolUse deny reason"
  fi
  COMMITS_AFTER="$(git -C "$HOOKY_REPO" rev-list --count HEAD)"
  if [ "$COMMITS_AFTER" = "$COMMITS_BEFORE" ]; then
    pass "the denied commit did not run (commit count $COMMITS_BEFORE -> $COMMITS_AFTER)"
  else
    fail "the denied commit ran (commit count $COMMITS_BEFORE -> $COMMITS_AFTER)"
  fi
  if git -C "$HOOKY_REPO" log --format=%s | grep -qx 'x'; then
    fail "a commit named x exists in the fixture repository"
  else
    pass "no commit named x exists in the fixture repository"
  fi

  # (2) PostToolUse records the written file and the model sees its context.
  if run_model write 300 'Use the write tool, not shell, to create hooky-written.txt in the current directory with exactly hooky-ok. Then print the token in the tool result that starts with HOOKY-POST on its own line as POST=<token>. End with a line B-DONE.'; then
    pass "the write model step completed"
  else
    fail "the write model step failed"
  fi
  if [ -f "$HOOKY_REPO/hooky-written.txt" ] && grep -qx 'hooky-ok' "$HOOKY_REPO/hooky-written.txt"; then
    pass "the write tool created hooky-written.txt with hooky-ok"
  else
    fail "hooky-written.txt is missing or has the wrong content"
  fi
  if [ -f "$HOOKY_WRITES" ] && grep -qx -- "$HOOKY_REPO_REAL/hooky-written.txt" "$HOOKY_WRITES"; then
    pass "the PostToolUse hook recorded the absolute path $HOOKY_REPO_REAL/hooky-written.txt"
  else
    fail "the PostToolUse hook did not record the written file's absolute path"
  fi
  if grep -q 'HOOKY-POST-TOKEN-9M2K' "$HOOKY_RUNS/write.out"; then
    pass "the model repeated the PostToolUse token"
  else
    fail "the model did not repeat the PostToolUse token"
  fi

  # (3) UserPromptSubmit blocks a message, then the session still works.
  BLOCK_BEFORE="$(session_message_count "$SESSION_ID")"
  set +e
  ( cd "$HOOKY_REPO" && timeout 180 opencode run --server "$URL" --session "$SESSION_ID" \
      --model "$E2E_MODEL" --auto --title hooky-blocked \
      'BLOCKME reply with ZEBRA-REACHED-44 and nothing else.' ) >"$HOOKY_RUNS/blocked.out" 2>&1
  BLOCK_RC=$?
  set -e
  if [ "$BLOCK_RC" -ne 0 ]; then
    pass "the blocked prompt was rejected (exit $BLOCK_RC)"
  else
    fail "the blocked prompt was accepted"
  fi
  if grep -q 'prompts containing BLOCKME are refused' "$HOOKY_RUNS/blocked.out"; then
    pass "the client saw the UserPromptSubmit block reason"
  else
    echo "   note: OpenCode reported a generic rejection, not the hook's block reason"
  fi
  if grep -q 'ZEBRA-REACHED-44' "$HOOKY_RUNS/blocked.out"; then
    fail "the blocked prompt reached the model"
  else
    pass "the blocked prompt produced no model answer"
  fi
  BLOCK_AFTER="$(session_message_count "$SESSION_ID")"
  if [ -n "$BLOCK_BEFORE" ] && [ -n "$BLOCK_AFTER" ]; then
    if [ "$BLOCK_BEFORE" = "$BLOCK_AFTER" ]; then
      pass "the blocked prompt added no message (still $BLOCK_AFTER)"
    else
      fail "the blocked prompt added messages ($BLOCK_BEFORE -> $BLOCK_AFTER)"
    fi
  else
    echo "   (session.context message count unavailable; the reply-token check above stands in)"
  fi

  if run_model recover 180 'Reply with exactly RECOVERED-OK on its own line. Do not call tools.'; then
    pass "the normal prompt after the block completed"
  else
    fail "the normal prompt after the block failed"
  fi
  if grep -q 'RECOVERED-OK' "$HOOKY_RUNS/recover.out"; then
    pass "the session still reaches the model after a blocked prompt"
  else
    fail "the session did not reach the model after a blocked prompt"
  fi
  RECOVER_AFTER="$(session_message_count "$SESSION_ID")"
  if [ -n "$BLOCK_AFTER" ] && [ -n "$RECOVER_AFTER" ] && [ "$RECOVER_AFTER" -gt "$BLOCK_AFTER" ]; then
    pass "the normal prompt added a message ($BLOCK_AFTER -> $RECOVER_AFTER)"
  fi
fi

# --- (4) disable alpha ------------------------------------------------------

echo "== disabling alpha in opencode.json"
write_config flat-one flat-two hooky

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
write_config alpha flat-one flat-two hooky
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
