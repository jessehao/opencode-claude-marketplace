# Contributing

How the plugin is built, and why: [docs/contributing/design.md](docs/contributing/design.md). It
covers the architecture, the Claude Code rules the plugin follows, the module layout and the test
strategy.

## Setup

Needs [Bun](https://bun.sh) 1.4+, Node.js (for `npx tsc`), `git`, and OpenCode 2.4+ for the
end-to-end test.

```bash
npm install
```

## Checks

```bash
bun test
```

```bash
npx tsc -p tsconfig.json
```

```bash
bash scripts/e2e.sh
```

- `bun test` runs the unit tests (`test/unit`), the git integration tests (`test/git`, local
  `file://` repositories only) and the entry tests (`test/entry`). None of them use the network.
- `scripts/e2e.sh` starts an isolated OpenCode (all `XDG_*` directories in a temp dir), loads this
  checkout as a plugin against a `file://` fixture marketplace, and asserts what OpenCode reports. It
  needs to listen on a local port.

## Rules

- **No runtime dependencies.** Only Node and Bun built-ins. `@opencode/plugin` stays a dev
  dependency: OpenCode injects its own copy at runtime and rejects a plugin's bundled one.
- **Never throw into OpenCode.** Problems become `Warning`s and are logged.
- **Transforms stay pure.** `ctx.skill.transform` and `ctx.mcp.transform` callbacks replay on every
  reload; they only copy from the current snapshot and never call `remove()`.
- **Follow Claude Code.** When Claude Code's documented behaviour and a simpler rule disagree, follow
  Claude Code: marketplaces are written and tested against it.
- **Tests isolate git.** Tests that run `git` set `GIT_CONFIG_GLOBAL=/dev/null` and
  `GIT_CONFIG_NOSYSTEM=1`, and fixture commits pass `-c commit.gpgsign=false`, so a developer's own
  git config (signing, URL rewrites) cannot change the result.
