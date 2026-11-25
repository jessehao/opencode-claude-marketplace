# Design: Claude Code marketplaces for OpenCode

Status: phase 1 design. API facts marked "spike" come from an API spike on OpenCode 2.4.1 (commit `af509cb`; removed once `scripts/e2e.sh` covered the same ground) unless a document is cited.

## Goal

Let OpenCode (V2) install and run plugins from Claude Code plugin marketplaces, the way Codex can:
the user lists marketplaces and turns plugins on or off **in OpenCode's own config**. Nothing is
read from or synced with Claude Code's install state (`~/.claude`), because each harness may want a
different set of plugins.

The package must stand on its own so it can later be published for the community: no assumptions
about any particular marketplace, company or user; no runtime dependencies; no local tools besides
`git`.

## Phases

| Phase | Scope |
| --- | --- |
| 1 | Marketplaces (clone, update), plugin enable/disable, **skills**, **MCP servers** |
| 2 | Hooks (`PreToolUse`, `PostToolUse`, `SessionStart`) through an adapter to OpenCode's plugin hooks |
| later | Commands, agents, LSP servers, `npm` / `archive` sources, `dependencies`, `userConfig`, a TUI view |

Phase 1 ignores the components it does not support and logs one warning per plugin naming them.

## Configuration

Everything lives in the plugin's `options` in `opencode.json(c)` (read as `ctx.options`):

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
          "deploy@other": { "enabled": true, "mcp": false },
          "legacy@other": false
        },
        "updateIntervalHours": 24
      }
    }
  ]
}
```

- `marketplaces.<name>.source`: `github:owner/repo`, a git URL (`https://`, `ssh://`, `git@host:path`,
  `file://`), or an absolute local directory (used in place: never cloned, fetched or written).
  Optional `ref` (branch or tag) for git sources.
- `plugins`: keys are `<plugin>@<marketplace>`, using the marketplace **entry** name. A plugin loads
  only when the value is `true` or `{ "enabled": true }`; absent means off. Claude Code's
  `defaultEnabled` is ignored: listing a plugin is the install step.
- `mcp: false` on a plugin registers its skills but not its MCP servers. MCP servers are on by
  default for an enabled plugin, as in Claude Code and Codex: enabling a plugin is the trust decision.
- `namespace` on a plugin (object form) overrides the namespace used for its skill IDs and MCP names;
  it is how a user resolves two enabled plugins that share a name across marketplaces.
- `updateIntervalHours` (default 24, minimum 1; `0` = never fetch automatically).
- Names: marketplace and plugin names must match `^[a-z0-9][a-z0-9._-]{0,63}$` (case-insensitive).
  Invalid entries are skipped with a warning. Two marketplaces with the same source are allowed and
  share one clone.

## Storage

All state lives under `<base>/opencode-claude-marketplace/`, where `<base>` is `$XDG_DATA_HOME` or
`~/.local/share`. OpenCode gives plugins no data directory (spike: `ctx` has only `options`,
`location`, `storage` for JSON and the domain clients). `ctx.reference.transform` could clone git
repos, but references are exposed to the model as context, so it is not used.

```
repos/<sha256(url|ref|sha)[0..16]>/          one shallow clone per distinct (normalized URL, ref, sha)
repos/<...>.lock/                             cross-process lock (mkdir-based)
plugin-data/<marketplace>--<plugin>/          ${CLAUDE_PLUGIN_DATA}, created on first use
state.json                                    per repo: url, ref, resolved commit, last fetch time
```

Clones are keyed by URL, not by marketplace name, so renaming a marketplace keeps its cache, a flat
marketplace whose entries all point at `./skills` uses one clone, and two marketplaces pointing at
the same repo share it.

## Git

- Runs `git` with `execFile` and an argument array, never a shell, with `GIT_TERMINAL_PROMPT=0`,
  `GIT_ASKPASS=` unset, and `-c core.hooksPath=/dev/null -c protocol.ext.allow=never`.
  Credentials are the user's own (credential helpers, ssh-agent).
- Clone: `clone --depth 1 --single-branch --no-recurse-submodules [--branch <ref>]` into a temporary
  sibling directory, then rename into place, so a crash never leaves a half clone. Submodules are not
  fetched in phase 1 (documented gap).
- `sha` pins in a source: `fetch --depth 1 origin <sha>` and check it out detached. Some servers
  refuse fetching by SHA; then fall back to a full fetch of the ref and check the SHA out locally; if
  that fails too, warn "cannot pin to <sha>" and skip what needs it. A pinned clone is never updated.
- Update: `fetch --depth 1 origin <ref or HEAD>` then `checkout --detach FETCH_HEAD`. Clones are a
  read-only cache and follow the remote, force pushes included. Every update logs the old and new
  commit. (Claude Code differs here: it re-installs a plugin when its `version` changes. Following
  commits is simpler and keeps unversioned marketplaces fresh.)
- When an update changes a plugin's MCP servers (added, removed, or a different command, URL or
  environment), a warning names the plugin and the servers, because new commands will start without
  the user doing anything.
- Locking: an in-process promise map per repo key (one OpenCode server can load the plugin for several
  locations) plus a `mkdir` lock directory across processes (the background service and a
  `--standalone` run may start together). A lock older than 10 minutes is treated as stale.
- Every failure (no git, auth, network, timeout 120 s) is a warning naming the marketplace or plugin;
  the previous clone stays in use. URLs in messages have any `user:password@` part removed.

## Startup and updates

1. `setup` validates options and builds a **snapshot** from the clones already on disk: all file
   reads happen here, before any registration.
2. It registers the snapshot with `ctx.skill.transform` and `ctx.mcp.transform`. Transform callbacks
   are synchronous, cheap and free of side effects: OpenCode replays them on every reload, so they
   only copy from the captured snapshot.
3. In the background it clones what is missing and fetches clones older than `updateIntervalHours`.
   When any clone changed it rebuilds the snapshot, swaps it in, and calls `ctx.skill.reload()` and
   `ctx.mcp.reload()`. Startup never waits on the network.

## Resolving a plugin

From `<marketplace root>/.claude-plugin/marketplace.json`, find the entry by `name`, then its root:

| `source` | Root |
| --- | --- |
| `"./relative/path"` | that directory inside the marketplace |
| `{ source: "github", repo, ref?, sha? }` | clone of `https://github.com/<repo>.git` |
| `{ source: "url", url, ref?, sha? }` | clone of `url` |
| `{ source: "git-subdir", url, path, ref?, sha? }` | `path` inside a clone of `url` (`url` may be `owner/repo`) |
| `npm`, `archive` | unsupported in phase 1: warning, plugin skipped |
| `command` | refused (it would run a command from the marketplace on every load): warning, plugin skipped |

Every path is resolved with `realpath` and must stay inside its clone or local root; `..`, absolute
paths and symlinks that escape are rejected.

The manifest is `<root>/.claude-plugin/plugin.json` when present. Entry and manifest combine as the
Claude Code plugins reference ("Marketplace entries and the manifest") specifies:

- no `plugin.json`: the entry is the manifest, whatever `strict` says;
- `plugin.json` with `strict` unset or `true`: entry `skills` are appended to the manifest's. Entry
  `mcpServers` are ignored with a warning: Claude Code appends only `commands`, `agents`, `skills`,
  `outputStyles` and `themes` from the entry in this case;
- `plugin.json` with `strict: false` and component keys in the entry: conflict, plugin skipped.

The namespace used for skill IDs and MCP names is the plugin's configured `namespace`, else the
manifest `name`, else the entry name, normalized to kebab-case (every run of characters outside
`[a-z0-9]` becomes `-`). When manifest and entry names differ, a warning says so (the config key still
uses the entry name). When two enabled plugins end up with the same namespace (for example `writing`
in two marketplaces), the later one in config order is skipped with a warning that names both and
suggests `namespace`; nothing is silently overwritten.

A plugin that the config enables but the marketplace no longer lists: warning, nothing registered,
clone kept.

## Skills

A plugin with `SKILL.md` at its root, no `skills/` directory and no `skills` key in the entry or
manifest is a single-skill plugin: its root is its one skill, with the namespace as the ID (Claude
Code plugins reference, "Standard layout"; marketplaces that publish one plugin per skill use it).
Otherwise, skill directories for a plugin, in order:

1. `<root>/skills/*/` (the default location). Exception, as in Claude Code: when the entry's source is
   the marketplace root and the entry lists `skills`, only the listed ones load.
2. Manifest `skills` paths (they add to the default).
3. Entry `skills` paths (appended as above).

A listed path that contains `SKILL.md` is one skill (including `"."`, the plugin root itself);
otherwise its direct subdirectories that contain `SKILL.md` are. Duplicates (same real path) are
registered once.

Registration (`Skill.Info`: required `id`, `name`, `path`, `content`; optional `description`,
`autoinvoke`):

- **id**: `<namespace>-<skill directory name>`, normalized to kebab-case like the namespace. Always
  prefixed, never only on conflict, so an ID does not change when other plugins are toggled.
  OpenCode's portable ID form is lowercase
  kebab-case (its own nested skills take the leaf name, not a path), and its `@id` mentions are built
  for that form; `:` and `/` work at runtime but are outside the documented form. When two enabled
  plugins provide the same real `SKILL.md`, the first plugin in config order keeps it and the others
  log an info line.
- **name / description**: from the `SKILL.md` frontmatter, parsed with `Bun.YAML` (OpenCode runs on
  Bun). No description → registered but not advertised (OpenCode's own rule).
- **content**: required, because OpenCode does not read `path` for plugin-registered skills. It is
  the `SKILL.md` body without frontmatter, with `${CLAUDE_PLUGIN_ROOT}` and `${CLAUDE_PLUGIN_DATA}`
  replaced by absolute paths (Claude Code substitutes these in skill content; OpenCode does not).
- **path**: the real path of `SKILL.md`. OpenCode gives the model its directory as the base directory
  and lists up to 10 supporting files, so `references/` and `scripts/` keep working.
- `disable-model-invocation: true` → `autoinvoke: false`.

Known limits, stated in the README: `${CLAUDE_PLUGIN_ROOT}` is substituted in `SKILL.md` only, not
in supporting files such as `references/*.md` (the model still gets the base directory); references
to Claude Code's `/plugin:skill` names inside skill text do not match the OpenCode IDs.

## MCP servers

Sources, merged in this order with later names replacing earlier ones (as in Claude Code):
`<root>/.mcp.json` (either `{ "mcpServers": { ... } }` or a bare map), then manifest `mcpServers`,
or the entry's `mcpServers` when the entry is the manifest (each a `.json` path, an inline map, or an
array of both). `.mcpb` / `.dxt`
bundles are unsupported in phase 1.

| Claude Code | OpenCode (`Mcp` config) |
| --- | --- |
| `{ command, args?, env?, cwd? }`, `type` absent or `"stdio"` | `{ type: "local", command: [command, ...args], environment: env, cwd }` |
| `{ type: "http", url, headers? }` | `{ type: "remote", url, headers }` |
| `{ type: "sse" \| "ws", ... }` | unsupported: warning, server skipped |

- `${CLAUDE_PLUGIN_ROOT}`, `${CLAUDE_PLUGIN_DATA}` and `${CLAUDE_PROJECT_DIR}` (the project root from
  `ctx.location.project` when present, else `ctx.location.directory`) are substituted in `command`, `args`, `env`, `cwd`, `url` and `headers`;
  for local servers all three are also added to `environment`, as Claude Code exports them.
- `${VAR}` and `${VAR:-default}` are resolved from `process.env` at snapshot time and never written to
  disk. A variable that is unset and has no default skips that server with a warning.
- `${user_config.KEY}` cannot be resolved (no `userConfig` in phase 1): the server is skipped with a
  warning that names the key.
- `command` is used as one executable; it is never split or passed to a shell. A `command` that
  contains whitespace gets its own warning, since it will almost certainly fail to start.
- Name: `<namespace>-<server>`, so plugin servers cannot replace the user's own. Registration is
  runtime-only; the user's `opencode.json` is never edited (spike: file hash unchanged).

## Safety

Enabling a plugin runs code from its repository with the user's permissions (MCP commands now, hooks
later), the same trust model as Claude Code. The README states this plainly. The plugin itself never
runs a shell, never runs repository hooks, validates names and paths, never reads `~/.claude`, sends no
telemetry, and writes only under its own data directory.

## Errors and visibility

Problems are logged with `console.warn("[claude-marketplace] ...")`, which lands in OpenCode's server
log; nothing throws out of `setup` or a transform. A user-facing listing (installed, enabled,
warnings) is a later-phase TUI command.

## Code layout

`@opencode/plugin` is provided by the OpenCode host at runtime (spike: the host rejects a plugin's own
copy), so it is a dev dependency used for types only. Tests run with `bun test`.

| Module | Responsibility | Depends on |
| --- | --- | --- |
| `src/config.ts` | Validate `ctx.options` into `Config`; collect warnings | — |
| `src/paths.ts` | `realpath` containment checks, data directory | — |
| `src/git.ts` | Repo cache: key from URL + ref, clone, fetch, sha pin, locks, `state.json` | `paths` |
| `src/marketplace.ts` | Read `marketplace.json`, find entries, describe each plugin's source | `paths` |
| `src/resolve.ts` | Entry + manifest merge, skill directories, MCP config sources | `paths`, `marketplace` |
| `src/skills.ts` | Frontmatter, substitution, `Skill.Info` records, IDs, dedupe | `resolve` |
| `src/mcp.ts` | Translation, variable resolution, names | `resolve` |
| `src/snapshot.ts` | Build the full snapshot from config + clones on disk (pure IO, no git) | all above except `git` |
| `src/index.ts` | `Plugin.define`: snapshot, transforms, background updates, reloads | all |

## Testing

- Unit (`bun test`, fixture directories, no git): config validation; every source shape; entry and
  manifest merging including `strict` and the marketplace-root rule; skill discovery and dedupe;
  frontmatter; `${...}` substitution; MCP translation and skipped cases; name, path and symlink
  escapes; malformed JSON.
- Integration (`bun test`, local bare repos over `file://`, no network): clone, update, sha pin,
  URL change, offline start with existing clones, failed clone keeps the old one, two concurrent
  clones of one repo, stale lock.
- End to end (`scripts/e2e.sh`): an isolated OpenCode (`XDG_*` in a temp
  dir, `opencode serve` + `OPENCODE_PASSWORD`, polling) loading this plugin with a fixture
  marketplace served over `file://`; asserts the skills and MCP servers that `opencode api skill.list`
  and `opencode mcp list` report, that `opencode.json` is unchanged, and that disabling a plugin in the
  config removes its skills and MCP servers and stops the server process (the fixture MCP server
  writes its pid).
- Acceptance (manual, real network): the same harness with two real marketplaces.

## Review notes

Pair-reviewed by a second model family (DeepSeek V4.1 Flash, two rounds, 2026-11-25). Adopted:
synchronous side-effect-free transforms, cross-process locks, URL-keyed clones, namespace collisions
as warnings plus a `namespace` override, cache key including ref and sha, SHA-fetch fallback, MCP
change warnings on update, whitespace-in-`command` warning, kebab normalization, pid-checked disable
in the e2e test. Not adopted, with reasons:

- *MCP off by default, opt-in per plugin.* Listing a plugin is already an explicit opt-in, and Claude
  Code and Codex start a plugin's MCP servers when it is enabled; `mcp: false` covers the opposite
  wish. The real gap the reviewer named, commands changing on auto-update, is covered by the MCP
  change warning and `updateIntervalHours: 0`.
- *Fast-forward-only updates.* The clones are a read-only cache; a shallow clone cannot tell a force
  push from a normal one cheaply, and refusing it would leave the user stuck on a commit the
  marketplace withdrew. Old and new commits are logged instead.
- *Never scan the default `skills/` when the entry lists skills.* Claude Code limits that rule to
  entries whose source is the marketplace root; marketplaces are written and tested against Claude
  Code, so phase 1 follows its rule exactly.
