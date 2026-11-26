# Design: Claude Code hooks in OpenCode (phase 2)

Status: draft. Builds on [design.md](design.md) (phase 1). Facts marked **[spike]** come from an API
spike on OpenCode 2.4 (2026-11-26); Claude Code behaviour is cited from its hooks reference
(<https://code.claude.com/docs/en/hooks.md>), named "the hooks reference" below.

## Goal

Run the `type: "command"` hooks of enabled plugins in OpenCode, with the behaviour plugin authors
wrote them for in Claude Code, for the events that matter in real marketplaces:

| Claude event | Count in real marketplaces | Phase 2 |
| --- | --- | --- |
| PostToolUse | 15 | yes |
| SessionStart | 12 | yes |
| PreToolUse | 8 | yes |
| UserPromptSubmit | 4 | yes |
| Stop | 6 | later: OpenCode's idle hook is experimental and needs its own loop guard |
| StopFailure, PostToolUseFailure, UserPromptExpansion, PermissionRequest, others | ≤3 each | later |

Unsupported events, handler types (`http`, `mcp_tool`, `prompt`, `agent`) and fields (`asyncRewake`,
`shell: "powershell"`, `once`) produce one warning per plugin naming them; the rest of the plugin
still loads.

## Configuration

Per plugin, in the object form: `"hooks": false` loads the plugin without its hooks (like
`"mcp": false`). Hooks are on by default for an enabled plugin: enabling a plugin is the trust
decision, as in Claude Code and as for MCP servers in phase 1.

## Resolving hooks

Sources, as in Claude Code ("How each key combines with its default location" and "Marketplace entries
and the manifest" in the Claude Code plugins reference): `<root>/hooks/hooks.json` first, then the
manifest `hooks` (a `.json` path, an inline object, or an array of both), merged per event. An entry's
`hooks` is used when the entry is the manifest (inline object only); with a `plugin.json` and `strict`
unset or `true`, the entry's matchers for an event replace the manifest's for that event; with
`strict: false` it is a conflict (already handled in phase 1). Paths must resolve inside the plugin
root.

Each handler becomes a `HookRecord` (see `src/types.ts`): owner plugin, event, matcher, `if`,
`command`, optional `args`, timeout in seconds (Claude Code's defaults: 600 for command hooks, 30 on
UserPromptSubmit; see `timeout` in the hooks reference "Common fields"), `async`, `onFailure`, plugin
root and data directory. A SessionStart matcher that can never match in OpenCode (`resume`, `clear`,
`compact`) gets a warning, since only `startup` is produced. `${CLAUDE_PLUGIN_ROOT}`, `${CLAUDE_PLUGIN_DATA}` and
`${CLAUDE_PROJECT_DIR}` are substituted in `command` and `args` when the hook runs (the project
directory is per session). `${user_config.*}` is unsupported: the handler is skipped with a warning.

The snapshot gains `hooks: HookRecord[]`. When an update changes a plugin's hooks (added, removed, or
a different value in any field of the record), a warning lists them, as for MCP servers.

## Running a hook

`src/hook-runner.ts`, independent of OpenCode:

- **Form**: with `args`, spawn `command` directly with `args` (no shell). Without `args`, run
  `/bin/sh -c <command>`, as Claude Code does on macOS and Linux ("Exec form and shell form"). Windows
  is unsupported in phase 2 (warning).
- **Environment**: the OpenCode server's environment without the `OTEL_*` variables (Claude Code
  removes them too), plus `CLAUDE_PROJECT_DIR` (the session's project root), `CLAUDE_PLUGIN_ROOT` and
  `CLAUDE_PLUGIN_DATA`. `CLAUDE_ENV_FILE` is not provided. Working directory: the session's directory.
- **Input**: one JSON object on stdin, then stdin is closed (see "Hook input" below).
- **Timeout**: the handler's `timeout`; on expiry the whole process group gets SIGTERM, then SIGKILL
  after 2 s. Reading stops 2 s after the hook's own process exits even if a background child keeps
  the pipes open.
- **Output caps**: stdout and stderr are each read up to 1 MiB; text injected into the model's
  context is cut at 10,000 characters with a note, as Claude Code does.
- **Result**: `{ exitCode, stdout, stderr, timedOut, failedToStart }`. Whether stdout is JSON output
  or plain text, and when invalid JSON is a failure, follow "Exit code 0" and "JSON output" in the
  hooks reference exactly.
- **`async: true`**: spawned detached and not awaited; it never contributes a decision.
- Hooks matched by one event run in parallel. A process-wide limit of 8 running hooks covers every
  plugin and location. A tool call, prompt or session with no matching hook spawns nothing and does
  no work beyond a lookup.

Failures (cannot start, exit code other than 0 or 2, timeout, invalid JSON) are logged with
`console.error` and do not block, unless the handler sets `"onFailure": "block"`, in which case the failure acts like exit code 2
on that event ("Block the action when a hook fails").

## Hook input

Common fields ("Common input fields"): `session_id` (OpenCode session ID), `cwd` (session directory), `permission_mode`
(`"default"`), `hook_event_name`. `transcript_path` is omitted: OpenCode has no Claude transcript. Event fields:

- PreToolUse: `tool_name`, `tool_input`, `tool_use_id` (OpenCode call ID).
- PostToolUse: the same plus `tool_response` (see the tool mapping).
- SessionStart: `source: "startup"` (OpenCode does not distinguish resume, clear or compact here),
  `model` when known.
- UserPromptSubmit: `prompt` (the user's text).

## Tool mapping

OpenCode tool names and inputs **[spike]**, mapped to Claude's names and inputs so matchers, `if`
conditions and scripts written for Claude work. Relative paths become absolute against the session
directory (Claude always passes absolute paths).

| OpenCode (input) | Claude `tool_name` (input) |
| --- | --- |
| `shell` (`command`, `workdir`, `timeout`, `background`) | `Bash` (`command`, `timeout`, `run_in_background`) |
| `read` (`path`, `offset`, `limit`) | `Read` (`file_path`, `offset`, `limit`) |
| `edit` (`path`, `oldString`, `newString`, `replaceAll`) | `Edit` (`file_path`, `old_string`, `new_string`, `replace_all`) |
| `write` (`path`, `content`) | `Write` (`file_path`, `content`) |
| `patch` (`patchText`) | one call per file in the patch: `Write` (`file_path`, `content`) for an added file, `Edit` (`file_path`, `old_string`, `new_string` from the hunks) for an updated one, `Edit` with empty strings for a deleted one |
| `grep` (`pattern`, `path`, `include`) | `Grep` (`pattern`, `path`, `glob`) |
| `glob` (`pattern`, `path`) | `Glob` (`pattern`, `path`) |
| `webfetch` (`url`, `format`) | `WebFetch` (`url`, `prompt: ""`) |
| `websearch` (`query`) | `WebSearch` (`query`) |
| `subagent` | `Agent` (`subagent_type`, `prompt`, `description` where OpenCode has them) |
| `question` | `AskUserQuestion` |
| `skill` | `Skill` (`skill`) |
| `todowrite` | `TodoWrite` |
| `execute` (the Code Mode wrapper) | not hooked: the tool calls it makes are hooked one by one **[spike: nested calls fire their own hooks, flagged `codemode`]** |
| MCP `<server>_<tool>` | `mcp__<server>__<tool>`; a server this plugin registered (`<namespace>-<server>`) becomes `mcp__plugin_<namespace>_<server>__<tool>`, as Claude Code names plugin servers |
| anything else | its OpenCode name, input unchanged |

The MCP server part is found by the longest prefix that names a known server (`ctx.mcp.list()` plus
this plugin's own), since both server and tool names may contain `_`.

`tool_response` for PostToolUse: `Bash` gets `{ stdout, stderr: "", interrupted: false }` with the
result text as `stdout`; `Read`, `Write` and `Edit` get `{ filePath, output }`; other tools get
`{ output }` with the result text. Scripts that read other
fields of Claude's tool responses will not find them (documented).

## Matching

- `matcher`: the hooks reference "Matcher patterns" rules exactly (exact names, `|` lists, regular
  expressions; empty, absent or `*` match all). Matched against the mapped Claude `tool_name`.
  For SessionStart the matcher is matched against `source`.
- `if`: permission-rule syntax, tool events only ("How `if` patterns match Bash commands" and the
  common fields table). Supported: `Tool` and `Tool(pattern)` for Bash (command glob after stripping
  leading `VAR=value` assignments; each `&&`, `||`, `;`, `|` segment tested) and for file tools (glob
  on `file_path`). A command containing `$(`, backticks or a variable expansion that the pattern
  depends on, or a pattern the evaluator cannot parse, runs the hook, as Claude Code does: an `if`
  may only narrow when a hook runs, never hide a command from it. An `if` on
  a non-tool event means the hook never runs.

## Event wiring in OpenCode

All hooks are registered once in `setup` and read the current snapshot, so enabling, disabling or
updating a plugin needs no re-registration. Each callback first checks that the session belongs to
this plugin instance's location (`ctx.session.get` → `location.directory`, cached per session)
because one server can load the plugin for several locations.

PreToolUse records are keyed by call ID, used once and dropped after 10 minutes. A call that
reaches `evaluate` without a record (no `execute.before` seen) falls back to `metadata.input` and
`resources`, mapping the action name (`edit` covers both Write and Edit, so it becomes `Edit`).
The same call ID is never run through PreToolUse hooks twice.

| Claude event | OpenCode | Effect of the hook result |
| --- | --- | --- |
| PreToolUse | `ctx.tool.hook("execute.before")` records `{tool, input, sessionID}` by call ID; `ctx.permission.hook("evaluate")` looks it up by `source.id` (falling back to `metadata.input` / `resources`), runs the hooks and sets `effect` **[spike: before runs first, same call ID; evaluate fires for every tool, MCP calls inside Code Mode included, even when the config allows]** | Block (exit 2, or `permissionDecision: "deny"`, or `decision: "block"`): `effect = "deny"`, `message` = the reason; the model sees it as a permission rejection. `"ask"`: `effect = "ask"`. `"allow"` does not change OpenCode's own decision (a compatibility difference, logged once per hook). `updatedInput` unsupported (warning). Precedence deny > ask > allow. |
| PostToolUse | `ctx.tool.hook("execute.after")` with `status: "completed"` | `additionalContext` is appended to the tool result as a text part `[hook <plugin>] …`; a `decision: "block"` reason or exit-2 stderr as `[hook <plugin> reported a problem] …`, so the model does not read it as tool output. `updatedToolOutput` unsupported. Errors (`status: "error"`) do not run PostToolUse. |
| SessionStart | `ctx.session.hook("context")`: on the first model call of a session the plugin runs the SessionStart hooks once (cached promise per session) and pushes their output as a system part on every call of that session | Plain stdout on exit 0, or `hookSpecificOutput.additionalContext`, each capped at 10,000 characters. |
| UserPromptSubmit | `ctx.session.hook("prompt")` | Plain stdout or `additionalContext` is appended to the prompt as a text part. A block throws an error with the reason: OpenCode has no typed rejection, so the message never reaches the model and the client sees the error **[spike]**. The end-to-end test checks that the session stays usable afterwards; if it does not, blocking is dropped to a warning and documented. |

## Safety

Hooks run repository code with the user's permissions on every matching event, and see prompts, file
contents and tool output. The README says so next to the MCP note, and documents `"hooks": false`
and `updateIntervalHours: 0`. The plugin's own git commands still never run repository git hooks;
hook commands, unlike the plugin's git calls, go through `/bin/sh` as in Claude Code.

## Code layout

| Module | Responsibility |
| --- | --- |
| `src/hooks.ts` | Resolve `HookRecord`s from a plugin (sources, merging, unsupported warnings) |
| `src/hook-match.ts` | Tool mapping OpenCode → Claude, `matcher` and `if` evaluation |
| `src/hook-runner.ts` | Spawn, stdin, env, timeouts, output caps, async, parse the result into an outcome per event |
| `src/hook-wiring.ts` | The OpenCode registrations above; uses the current snapshot |

## Testing

- Unit: hook resolution and merging; matcher table; `if` table; tool mapping golden cases including
  `patch` and MCP names; outcome parsing for exit 0/2/other × plain text / JSON / invalid JSON, deny >
  ask > allow, the 10,000-character cap.
- Integration (`hook-runner`): stdin round trip, env and cwd, exec and shell form, timeout kills the
  process group (grandchild included), output cap, `async` returns at once, `onFailure: "block"`.
- Wiring (fake `ctx`): PreToolUse deny sets the permission effect and message; PostToolUse appends;
  SessionStart runs once per session; UserPromptSubmit appends and blocks; sessions of another
  location are ignored; a disabled plugin's hooks stop running.
- End to end (`scripts/e2e.sh`, model steps only when `E2E_MODEL` is set; assertions check side
  effects such as a file not being created, not only the model's words): a fixture plugin whose
  PreToolUse hook denies `git commit --no-verify`, whose SessionStart hook injects a token the model
  repeats, and whose PostToolUse hook appends a marker; the model is asked to run the command and
  report; an MCP call through Code Mode runs its PreToolUse and PostToolUse hooks; a prompt blocked by
  UserPromptSubmit leaves the session usable.
- Acceptance (manual): the real agent-kit `guardrails`, `agent-notebook` and `judgment` plugins in an
  isolated OpenCode.

## Review notes

Pair-reviewed by DeepSeek V4.1 Flash (two rounds, 2026-11-26) after the API spike. Adopted: `if`
conditions never hide commands with `$()` or expansions, the full tool-name mapping and the Code Mode
wrapper rule, per-event default timeouts, a process-wide hook limit and a no-hook fast path, call-ID
records with fallback and dedupe, distinct labels for PostToolUse problems, `filePath` in file tool
responses, `OTEL_*` removal, omitted `transcript_path`, full-record hook diffs, SessionStart matcher
warnings, Claude's exact JSON-output rule, side-effect assertions in the e2e test. Not adopted:

- *Map `patch` to one `MultiEdit`.* A patch may touch several files while `MultiEdit` has one
  `file_path`, and real matchers list `Edit` and `Write` far more often than `MultiEdit`
  (guardrails and agent-notebook list all three). One `Edit` or `Write` per file matches the most
  hooks with correct paths; decisions are combined, deny first.
- *No source for entry hooks replacing manifest matchers.* The Claude Code plugins reference states it
  ("How entry fields combine with plugin.json": "For hooks, the entry's matchers for an event replace
  the manifest's matchers for that same event").
- *A global `hooksFailClosed`.* Claude Code's per-handler `onFailure: "block"` is the mechanism plugin
  authors already use for that; a second switch would change hooks their authors meant to fail open.
