# Design: Claude Code marketplaces for OpenCode

Status: draft for phase 1. Items marked **[spike]** wait on the API spike in `spike/`.

## Goal

Let OpenCode (V2) install and run plugins from Claude Code plugin marketplaces, the way Codex can:
the user lists marketplaces and turns plugins on or off **in OpenCode's own config**. Nothing is
read from or synced with Claude Code's install state (`~/.claude`), because each harness may want a
different set of plugins.

The package must stand on its own so it can later be published for the community: no assumptions
about any particular marketplace, company, or user; no dependency on other local tools besides `git`.

## Phases

| Phase | Scope |
| --- | --- |
| 1 | Marketplaces (clone, update), plugin enable/disable, **skills**, **MCP servers** |
| 2 | Hooks (`PreToolUse`, `PostToolUse`, `SessionStart`) through an adapter to OpenCode's plugin hooks |
| later | Commands, agents, LSP servers, `npm` / `archive` / `command` sources, `dependencies`, `userConfig`, a TUI view |

Phase 1 ignores the components it does not support and logs one warning per plugin naming them.

## Configuration

Everything lives in the plugin's `options` in `opencode.json(c)`:

```jsonc
{
  "plugins": [
    {
      "package": "opencode-claude-marketplace",
      "options": {
        "marketplaces": {
          "my-market": { "source": "github:owner/repo" },
          "other": { "source": "https://git.example.com/team/market.git", "ref": "main" },
          "local": { "source": "/abs/path/to/marketplace" }
        },
        "plugins": {
          "writing@my-market": true,
          "deploy@other": false
        },
        "updateIntervalHours": 24
      }
    }
  ]
}
```

- `marketplaces.<name>.source`: `github:owner/repo`, a git URL (https or ssh), or an absolute local
  directory (used in place, never cloned or pulled). Optional `ref` (branch or tag) for git sources.
- `plugins`: keys are `<plugin>@<marketplace>`. A plugin loads only when its value is `true`; absent
  means off. (Claude Code's `defaultEnabled` is ignored: listing a plugin is the install step.)
- Names: marketplace and plugin names must match `^[a-z0-9][a-z0-9._-]*$` (case-insensitive);
  others are rejected with a warning. This also keeps them safe as path segments.

## Storage

Clones live in a directory owned by this plugin, never inside the user's config or Claude's:
`<data dir>/marketplaces/<marketplace>/` and, for plugins whose source is outside the marketplace
repo, `<data dir>/sources/<marketplace>/<plugin>/`. **[spike]** which base directory OpenCode gives a
plugin; fallback `${XDG_DATA_HOME:-~/.local/share}/opencode-claude-marketplace`.

A small state file in the same directory records, per clone, the source URL, ref, last fetch time
and resolved commit.

## Startup and updates

1. `setup` reads options, validates them, and loads whatever clones already exist. Startup never
   waits on the network.
2. Missing clones are cloned in the background; clones older than `updateIntervalHours` are fetched
   and fast-forwarded in the background. After any change the plugin re-registers and calls the
   skill and MCP `reload()`.
3. git runs non-interactively (`GIT_TERMINAL_PROMPT=0`, `execFile` with an argument array, no shell),
   using the user's own git credentials. A failed clone or fetch logs a warning and keeps the
   previous state; it never crashes OpenCode.
4. A clone whose remote URL no longer matches the configured source is re-cloned (never silently
   reused).

## Resolving a plugin

From `<marketplace>/.claude-plugin/marketplace.json`, find the entry by `name`, then its root:

| `source` | Root |
| --- | --- |
| `"./relative/path"` | that directory inside the marketplace clone |
| `{ source: "github", repo, ref?, sha? }` | clone of `https://github.com/<repo>.git` |
| `{ source: "url", url, ref?, sha? }` | clone of `url` |
| `{ source: "git-subdir", url, path, ref?, sha? }` | `path` inside a clone of `url` (`url` may be `owner/repo`) |
| `npm`, `archive`, `command` | unsupported in phase 1: warning, plugin skipped |

Every resolved path must stay inside its clone (reject `..`, absolute paths and symlinks that escape).
`sha` pins win over `ref`.

The manifest is `<root>/.claude-plugin/plugin.json` when present. Entry and manifest combine the way
Claude Code documents it (see "Marketplace entries and the manifest" in the Claude Code plugins
reference):

- no `plugin.json`: the entry is the manifest;
- `plugin.json` and `strict` unset/true: entry `skills` are appended to the manifest's;
- `plugin.json` and `strict: false` with component keys in the entry: conflict, plugin skipped
  with a warning.

## Skills

Skill directories for a plugin, in order:

1. `<root>/skills/*/` (default location), except when the entry's source is the marketplace root and
   the entry lists `skills`: then only the listed ones;
2. manifest `skills` paths (they add to the default);
3. entry `skills` paths (appended as above).

A path is a skill if it contains `SKILL.md`; a path without `SKILL.md` is scanned one level down.

Registration via `ctx.skill.transform`:

- **ID**: `<plugin>:<skill-dir-name>`, matching Claude Code's namespacing by plugin name.
  **[spike]** whether `:` is allowed in IDs; fallback `<plugin>-<skill>`.
- **name / description**: from `SKILL.md` frontmatter; description is required (no description →
  not advertised, matching OpenCode's own rule).
- **content**: the `SKILL.md` body with `${CLAUDE_PLUGIN_ROOT}` replaced by the plugin root and
  `${CLAUDE_PLUGIN_DATA}` by the plugin's data dir. Claude Code substitutes these inline in skill
  content; OpenCode does not, so without this step skill instructions that call bundled scripts break.
- **path**: the real `SKILL.md` path, so the model can read the skill's `references/` and `scripts/`.
  **[spike]** whether OpenCode exposes the skill directory to the model.
- `disable-model-invocation: true` in frontmatter → `autoinvoke = false`.

## MCP servers

Sources, merged in this order (later names replace earlier ones, as in Claude Code): `<root>/.mcp.json`
(either `{ "mcpServers": { ... } }` or a bare map), then manifest `mcpServers` (a `.json` path, an
inline map, or an array of both). `.mcpb` / `.dxt` bundles are unsupported in phase 1.

Translation:

| Claude Code | OpenCode |
| --- | --- |
| `{ command, args, env, cwd? }` (stdio, no `type` or `type: "stdio"`) | `{ type: "local", command: [command, ...args], environment: env, cwd? }` |
| `{ type: "http", url, headers }` | `{ type: "remote", url, headers }` |
| `{ type: "sse" \| "ws", ... }` | unsupported: warning |

- `${CLAUDE_PLUGIN_ROOT}` and `${CLAUDE_PLUGIN_DATA}` are substituted in `command`, `args`, `env`,
  `url`, `headers`; both are also exported in the server's environment, as Claude Code does.
- `${VAR}` and `${VAR:-default}` references to the user's environment are resolved from
  `process.env` at registration time and are not written anywhere.
- Server name: `<plugin>_<server>` to avoid clashing with the user's own servers.
  **[spike]** allowed characters.
- Registration is runtime-only via `ctx.mcp.transform`; the user's `opencode.json` is never edited.

## Safety

Enabling a plugin runs code from its repository with the user's permissions (MCP commands now, hooks
later) — the same trust model as Claude Code. The README states this plainly. The plugin itself:
never runs a shell, validates names and paths, never reads `~/.claude`, sends no telemetry, and
writes only to its data directory.

## Errors and visibility

All problems are warnings in OpenCode's log with the plugin id, the marketplace and the reason;
nothing throws out of `setup`. **[spike]** the logging API. A user-facing listing (installed,
enabled, warnings) is a later-phase TUI command.

## Testing

- Unit tests (`node --test`, TypeScript run directly by Node 24): marketplace parsing, every source
  shape, entry/manifest merging including `strict`, skill discovery, `${...}` substitution, MCP
  translation, name and path validation.
- Integration tests: fixture marketplaces built as local git repos in a temp dir (no network); clone,
  update (fast-forward), re-clone on URL change, offline start with existing clones, failed clone.
- Acceptance (manual, real network): an isolated OpenCode (`XDG_*` pointing at a temp dir) with two
  real marketplaces, checked through OpenCode's own listing of skills and MCP servers.
