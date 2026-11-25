#!/usr/bin/env bash
# Spike: prove an OpenCode V2 server plugin can register skills and MCP servers
# at runtime, read its `options`, and that nothing is written back to opencode.json.
#
# Everything runs against an isolated XDG home under spike/oc-home and an
# isolated `opencode serve` instance; the user's own OpenCode config, data,
# and background service are never touched.
#
# Usage:
#   bash spike/run.sh                 # full run incl. one model round-trip
#                                     # (only if OPENCODE_API_KEY is set)
#   SPIKE_SKIP_MODEL=1 bash spike/run.sh   # skip the model round-trip

set -euo pipefail

SPIKE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OC_HOME="$SPIKE/oc-home"
OUT="$SPIKE/output"
PORT="${SPIKE_PORT:-0}" # 0 = let OpenCode pick a free port
PW="spike-fixed-pw"

# --- isolated environment ----------------------------------------------------
export XDG_CONFIG_HOME="$OC_HOME/config"
export XDG_DATA_HOME="$OC_HOME/data"
export XDG_STATE_HOME="$OC_HOME/state"
export XDG_CACHE_HOME="$OC_HOME/cache"
export OPENCODE_DISABLE_AUTOUPDATE=1
export OPENCODE_DISABLE_CLAUDE_CODE=1
export OPENCODE_DISABLE_PROJECT_CONFIG=1
export OPENCODE_PASSWORD="$PW" # shared secret between serve and the CLI

mkdir -p "$XDG_CONFIG_HOME/opencode" "$XDG_DATA_HOME" "$XDG_STATE_HOME" "$XDG_CACHE_HOME" "$OUT"

# Fresh run: drop state from previous invocations (config is rewritten below).
rm -rf "$XDG_DATA_HOME"/opencode "$XDG_STATE_HOME"/opencode "$XDG_CACHE_HOME"/opencode
rm -f "$OUT/plugin-proof.json" "$OUT/serve.log"

CFG="$XDG_CONFIG_HOME/opencode/opencode.json"
cat >"$CFG" <<EOF
{
  "\$schema": "https://opencode.ai/config.json",
  "model": "opencode-go/glm-5.3",
  "plugins": [
    {
      "package": "$SPIKE/plugin",
      "options": { "greeting": "hello from opencode.json", "numbers": [1, 2, 3] }
    }
  ]
}
EOF
cp "$CFG" "$OUT/opencode.json.before"
SHA_BEFORE="$(shasum "$CFG" | cut -d' ' -f1)"

SERVER_PID=""
cleanup() {
  if [ -n "$SERVER_PID" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

echo "== opencode version: $(opencode --version)"
echo "== syntax check of the hand-written MCP server:"
node --check "$SPIKE/fixtures/mcp/echo-server.mjs" && echo "   ok"

# --- start the isolated server ------------------------------------------------
echo "== starting isolated opencode serve (XDG homes under spike/oc-home) ..."
opencode serve --port "$PORT" --print-logs >"$OUT/serve.log" 2>&1 &
SERVER_PID=$!

URL=""
for _ in $(seq 1 30); do
  URL="$( { grep -o 'server listening on http://127.0.0.1:[0-9]*' "$OUT/serve.log" 2>/dev/null || true; } | head -1 | sed 's/server listening on //')"
  if [ -n "$URL" ]; then break; fi
  sleep 0.5
done
if [ -z "$URL" ]; then
  echo "FATAL: isolated server did not start; log tail:"
  tail -20 "$OUT/serve.log"
  exit 1
fi
echo "   listening on $URL (pid $SERVER_PID)"

# `serve` boots a location lazily on the first request, and plugins activate
# asynchronously after that. Poll mcp.list until the plugin-registered server
# appears; a single early query returns an empty list (see report).
echo "== waiting for plugin activation (polling mcp.list for spike-echo) ..."
ACTIVATED=""
for _ in $(seq 1 60); do
  if opencode mcp list --server "$URL" 2>/dev/null | grep -q "spike-echo"; then
    ACTIVATED=1
    break
  fi
  sleep 1
done
if [ -z "$ACTIVATED" ]; then
  echo "FATAL: spike-echo never appeared; log tail:"
  tail -30 "$OUT/serve.log"
  exit 1
fi
echo "   plugin active."

# --- (1) options read by the plugin -------------------------------------------
echo
echo "== [1] plugin's view of ctx.options / ctx.location / child_process (written by setup()):"
cat "$OUT/plugin-proof.json"

# --- (2) skills ---------------------------------------------------------------
echo
echo "== [2] skills registered at runtime (opencode api skill.list):"
opencode api skill.list --server "$URL" | python3 "$SPIKE/lib/filter_skills.py"

# --- (3) MCP servers and their tools -------------------------------------------
echo
echo "== [3] MCP servers registered at runtime (opencode mcp list):"
opencode mcp list --server "$URL"
echo "   plugins loaded:"
opencode plugin list --server "$URL" | sed 's/^/     /'
echo "   tools per server (from server log):"
grep -o 'mcp connected.*tools=[0-9]*' "$OUT/serve.log" | sed 's/^/     /'

# --- (4) config not written back ------------------------------------------------
echo
echo "== [4] opencode.json after the run (must equal the file this script wrote):"
SHA_AFTER="$(shasum "$CFG" | cut -d' ' -f1)"
if [ "$SHA_BEFORE" = "$SHA_AFTER" ] && diff -q "$OUT/opencode.json.before" "$CFG" >/dev/null; then
  echo "   UNCHANGED (sha256 $SHA_AFTER) - registrations are runtime-only."
else
  echo "   CHANGED! before=$SHA_BEFORE after=$SHA_AFTER"
  diff "$OUT/opencode.json.before" "$CFG" || true
fi

# --- (5) optional model round-trip ----------------------------------------------
if [ "${SPIKE_SKIP_MODEL:-0}" = "1" ]; then
  echo
  echo "== [5] model round-trip skipped (SPIKE_SKIP_MODEL=1)."
elif [ -z "${OPENCODE_API_KEY:-}" ]; then
  echo
  echo "== [5] model round-trip skipped (no OPENCODE_API_KEY in env)."
else
  echo
  echo "== [5] model round-trip: load @spike-hello, read references/note.md, call the echo tool."
  SID="$(opencode api session.create --server "$URL" -d '{}' | python3 -c 'import json,sys; print(json.load(sys.stdin)["data"]["id"])')"
  opencode api session.prompt --server "$URL" --param sessionID="$SID" \
    -d '{"text":"Load the skill @spike-hello and follow its instructions. Then call the echo MCP tool with the secret word you found. Finally reply with just the secret word."}' >/dev/null
  echo "   waiting for the model round-trip to finish ..."
  if opencode api experimental.session.wait --server "$URL" --param sessionID="$SID" -d '{}' >/dev/null 2>&1; then
    :
  else
    # Fallback: poll until an assistant text part has non-empty text.
    for _ in $(seq 1 60); do
      DONE="$(opencode api session.context --server "$URL" --param sessionID="$SID" \
        | python3 "$SPIKE/lib/session_status.py" || echo pending)"
      if [ "$DONE" = "done" ]; then break; fi
      sleep 2
    done
  fi
  opencode api session.context --server "$URL" --param sessionID="$SID" \
    | python3 "$SPIKE/lib/filter_session.py"
fi

echo
echo "== spike run complete. Stopping isolated server (pid $SERVER_PID)."
