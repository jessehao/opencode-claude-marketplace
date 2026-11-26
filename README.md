# opencode-claude-marketplace

An [OpenCode](https://opencode.ai) plugin that installs plugins from **Claude Code plugin
marketplaces**. You list marketplaces and turn plugins on or off in OpenCode's own config; the
plugin clones the marketplaces and loads each enabled plugin's skills, MCP servers and hooks.

It does not read or sync Claude Code's own install state. Each tool keeps its own set of plugins.

## Requirements

- OpenCode 2.4 or later (V2 plugins)
- `git` on `PATH`, with credentials for any private marketplace (credential helper or ssh-agent)

## Install

Add the plugin to `plugins` in `opencode.json` (global: `~/.config/opencode/opencode.json`) with its
options. `github:jessehao/opencode-claude-marketplace#main` follows the `main` branch: OpenCode checks
it for updates on startup and every 24 hours. Pin a tag or commit instead to stay on one version.

```jsonc
{
  "plugins": [
    {
      "package": "github:jessehao/opencode-claude-marketplace#main",
      "options": {
        "marketplaces": {
          "acme": { "source": "github:acme/claude-plugins" }
        },
        "plugins": {
          "writing@acme": true
        }
      }
    }
  ]
}
```

To work on the plugin itself, point `package` at a local checkout instead. OpenCode reloads plugins
when the config changes, so edits take effect without a restart.

## Options

| Option | Meaning |
| --- | --- |
| `marketplaces.<name>.source` | `github:owner/repo`, a git URL (`https://`, `ssh://`, `git@host:path`, `file://`), or an absolute local directory, used in place and never modified |
| `marketplaces.<name>.ref` | Branch or tag to follow (git sources only). Default: the remote's default branch |
| `plugins["<plugin>@<marketplace>"]` | `true` to enable, `false` or absent to leave off |
| `plugins[...].mcp` | Object form `{ "enabled": true, "mcp": false }`: load the plugin without its MCP servers |
| `plugins[...].hooks` | Object form `{ "enabled": true, "hooks": false }`: load the plugin without its hooks |
| `plugins[...].namespace` | Object form: override the prefix of the plugin's skill IDs and MCP names, for example when two marketplaces both have a `writing` plugin |
| `updateIntervalHours` | How often clones are refreshed in the background. Default `24`; `0` never refreshes an existing clone |

Names use the plugin's entry in the marketplace's `marketplace.json`, the same names Claude Code
installs with.

## What gets loaded

**Skills.** Every skill of an enabled plugin is registered with the ID `<plugin>-<skill>`, or just
`<plugin>` for a plugin that is a single skill. `${CLAUDE_PLUGIN_ROOT}` and `${CLAUDE_PLUGIN_DATA}` in
`SKILL.md` are replaced with real paths, and the model can read the skill's supporting files.

**MCP servers.** Servers from the plugin's `.mcp.json` and manifest are registered as
`<plugin>-<server>`: stdio servers as local servers, `http` servers as remote ones.
`${CLAUDE_PLUGIN_ROOT}`, `${CLAUDE_PLUGIN_DATA}`, `${CLAUDE_PROJECT_DIR}`, `${VAR}` and
`${VAR:-default}` are resolved.

**Hooks.** `command` hooks from the plugin's `hooks/hooks.json` and manifest run on these events,
with the input, environment, exit codes and JSON output Claude Code defines, so scripts written for
Claude Code work unchanged:

| Event | In OpenCode |
| --- | --- |
| `PreToolUse` | Runs before every matching tool call. A block (exit code 2 or a `deny` decision) stops the call and the model sees the reason; `ask` asks you |
| `PostToolUse` | Runs after a matching call succeeds; extra context and problems it reports are added to the tool result |
| `SessionStart` | Runs once per session, before the first model call; its output stays in the model's context |
| `UserPromptSubmit` | Runs on each message you send; its output is added to the message. A block keeps the message from the model; OpenCode shows only a generic error, and the reason is in the server log |

OpenCode's tools are presented to hooks under Claude Code's names and input fields (`shell` as
`Bash`, `read` as `Read` with `file_path`, MCP tools as `mcp__<server>__<tool>`, and so on), so
`matcher` and `if` conditions match as they do in Claude Code.

Registrations exist only at runtime; your `opencode.json` is never edited.

**Plugin sources.** Plugins inside the marketplace repository, and plugins whose marketplace entry
points at another repository (`github`, `url`, `git-subdir`, including pinned `ref` and `sha`).

**Not yet supported** (logged and skipped): other hook events (`Stop`, `PostToolUseFailure`,
`PermissionRequest`, ...) and non-command hooks (`http`, `prompt`, `agent`, `mcp_tool`), commands, agents, LSP servers, output styles,
`userConfig`, plugin `dependencies`, `npm` and `archive` sources, MCP `sse`/`ws` servers and `.mcpb`
bundles, git submodules. `command` sources are refused because they would run a command from the
marketplace on every load.

## Updates and offline use

Startup never waits for the network: the plugin registers what is already cloned, then clones or
refreshes in the background and reloads when something changed. Without network access it keeps
using the existing clones. Clones and plugin data live in
`$XDG_DATA_HOME/opencode-claude-marketplace` (default `~/.local/share/opencode-claude-marketplace`).

## Trust

Enabling a plugin runs code from its repository with your permissions: its MCP server commands start
as soon as it loads, its hooks run on every matching event and see your messages, files and tool
output, and a later update can change both. This is the same trust model as Claude Code. Enable
plugins only from marketplaces you trust; set `"mcp": false` or `"hooks": false` on a plugin, or
`updateIntervalHours` to `0`, if you want to review changes first. When an update changes MCP servers
or hooks, the plugin logs which ones.

Hook commands run through `/bin/sh`, as in Claude Code. The plugin's own `git` commands run without
a shell and never run repository git hooks, and the plugin writes only under its data directory.

## Troubleshooting

Every problem is printed as a warning starting with `[claude-marketplace]` on the OpenCode server's
standard error. OpenCode's background service does not keep these lines in its log file, so to see
them run a server in the foreground with `opencode serve --print-logs`. Typical ones: a plugin name
not listed in its marketplace, a clone that failed (credentials, network), an unsupported component.

`opencode api skill.list` and `opencode mcp list` show what was registered.

## Known limits

- Variables are substituted in `SKILL.md` only, not in a skill's supporting files.
- Skill text that refers to Claude Code's `/plugin:skill` names does not match the OpenCode IDs.
- Hooks: a hook's `allow` decision does not skip OpenCode's own permission check; `updatedInput`
  and `updatedToolOutput` are ignored; `SessionStart` always reports `source: "startup"`; there is
  no `transcript_path`; tool responses carry the tool's text output rather than Claude Code's
  per-tool fields. Each ignored request is logged once. macOS and Linux only.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
