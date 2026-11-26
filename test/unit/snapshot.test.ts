import { describe, expect, test } from "bun:test"
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { buildSnapshot } from "../../src/snapshot"
import type { Config, GitSource, SnapshotEnv } from "../../src/types"
import { fixture, makeEnv, tempDir } from "../helpers"

const subRoot = fixture("market-subdir")
const flatRoot = fixture("market-flat")

function configOf(marketplaces: Record<string, string>, plugins: Record<string, unknown>): Config {
  return {
    marketplaces: Object.entries(marketplaces).map(([name, source]) => ({ name, source: { kind: "local", path: source } })),
    updateIntervalHours: 24,
    ...pluginToggles(plugins),
  }
}

function pluginToggles(plugins: Record<string, unknown>): Pick<Config, "plugins"> {
  const toggles = []
  for (const [key, value] of Object.entries(plugins)) {
    const [plugin, marketplace] = key.split("@")
    const obj = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {}
    toggles.push({
      key,
      plugin: plugin ?? "",
      marketplace: marketplace ?? "",
      mcp: obj["mcp"] !== false,
      hooks: obj["hooks"] !== false,
      ...(typeof obj["namespace"] === "string" ? { namespace: obj["namespace"] } : {}),
    })
  }
  return { plugins: toggles }
}

describe("buildSnapshot", () => {
  test("subdir marketplace: skills, MCP, warnings and missing git sources", () => {
    const config = configOf({ sub: subRoot }, {
      "writer@sub": true,
      "renamed@sub": true,
      "ghost@sub": true,
      "remotegit@sub": true,
      "subdirplugin@sub": true,
      "urlplugin@sub": true,
      "npmpkg@sub": true,
      "zipplugin@sub": true,
      "cmdplugin@sub": true,
    })
    const snap = buildSnapshot(config, makeEnv())
    const writerRoot = path.join(subRoot, "plugins", "writer")

    expect(snap.skills.map((s) => s.id).sort()).toEqual(["actual-name-thing", "writer-edit-prose", "writer-word-count"])
    const wordCount = snap.skills.find((s) => s.id === "writer-word-count")
    expect(wordCount?.path).toBe(path.join(writerRoot, "skills", "word-count", "SKILL.md"))
    expect(wordCount?.content).toContain(`${writerRoot}/scripts/tally.js`)

    expect(Object.keys(snap.mcp)).toEqual(["writer-text-tools"])
    const server = snap.mcp["writer-text-tools"]
    expect(server?.type).toBe("local")
    if (server?.type === "local") {
      expect(server.command).toEqual(["node", `${writerRoot}/scripts/server.js`, "--data", "/data/plugin-data/sub--writer"])
      expect(server.environment?.["TOOL_MODE"]).toBe("writer")
      expect(server.environment?.["CLAUDE_PLUGIN_ROOT"]).toBe(writerRoot)
      expect(server.environment?.["CLAUDE_PLUGIN_DATA"]).toBe("/data/plugin-data/sub--writer")
      expect(server.environment?.["CLAUDE_PROJECT_DIR"]).toBe("/proj")
    }

    // All git sources the env could not resolve, without warnings for them.
    expect(snap.missing).toEqual([
      { kind: "git", url: "https://github.com/acme/remote-plugin.git", ref: "v2" },
      { kind: "git", url: "https://github.com/acme/monorepo.git", sha: "1234567890abcdef1234567890abcdef12345678" },
      { kind: "git", url: "https://git.example.com/team/url-plugin.git", ref: "main" },
    ])
    const messages = snap.warnings.map((w) => w.message)
    expect(messages.some((m) => m.includes("missing"))).toBe(false)
    expect(messages.some((m) => m.includes("remotegit"))).toBe(false)

    // ghost points at a directory that does not exist.
    expect(messages.some((m) => m.includes('"./plugins/ghost" does not exist'))).toBe(true)
    // unsupported / refused sources, per plugin.
    expect(messages.some((m) => m.includes('"npm" is not supported'))).toBe(true)
    expect(messages.some((m) => m.includes('"archive" is not supported'))).toBe(true)
    expect(messages.some((m) => m.includes("command sources are refused"))).toBe(true)
    // name mismatch warning for the renamed plugin.
    expect(messages.some((m) => m.includes('"actual-name"'))).toBe(true)
    // unsupported components, one warning listing them (hooks are phase 2 now).
    const unsupported = snap.warnings.find((w) => w.message.includes("components phase 1 does not support"))
    expect(unsupported?.message).toContain("commands")
    expect(unsupported?.message).toContain("agents")
    expect(unsupported?.message).not.toContain("hooks")
    expect(snap.warnings.filter((w) => w.message.includes("components phase 1 does not support")).length).toBe(1)

    // The writer's hooks/hooks.json resolved into one record, with no warning.
    expect(snap.warnings.some((w) => w.message.includes("hooks"))).toBe(false)
    expect(snap.hooks.length).toBe(1)
    const hook = snap.hooks[0]
    expect(hook?.owner).toBe("writer@sub")
    expect(hook?.namespace).toBe("writer")
    expect(hook?.event).toBe("PreToolUse")
    expect(hook?.matcher).toBe("Write|Edit")
    expect(hook?.command).toBe('"${CLAUDE_PLUGIN_ROOT}"/scripts/format.sh')
    expect(hook?.timeoutSec).toBe(600)
    expect(hook?.async).toBe(false)
    expect(hook?.onFailure).toBe("continue")
    expect(hook?.pluginRoot).toBe(writerRoot)
    expect(hook?.pluginData).toBe("/data/plugin-data/sub--writer")
  })

  test("flat skills marketplace: subsets, dedupe and the root exception", () => {
    const config = configOf({ flat: flatRoot }, {
      "one@flat": true,
      "two@flat": true,
      "rootplugin@flat": true,
    })
    const snap = buildSnapshot(config, makeEnv())
    expect(snap.missing).toEqual([])
    // one gets alpha first; two's alpha and rootplugin's alpha are duplicates.
    expect(snap.skills.map((s) => s.id)).toEqual(["one-alpha", "two-beta", "rootplugin-gamma"])
    const dupes = snap.warnings.filter((w) => w.message.includes("also provided by"))
    expect(dupes.length).toBe(2)
    expect(dupes.every((w) => w.scope === "plugin:two@flat" || w.scope === "plugin:rootplugin@flat"))
    // The winner is always the first plugin in config order.
    expect(dupes.every((w) => w.message.includes("one@flat") || w.message.includes("two@flat"))).toBe(true)
    expect(snap.warnings.length).toBe(2)
  })

  test('skills: ["."] registers the plugin root itself as one skill', () => {
    const snap = buildSnapshot(configOf({ flat: flatRoot }, { "whole@flat": true }), makeEnv())
    expect(snap.warnings).toEqual([])
    expect(snap.skills.length).toBe(1)
    const skill = snap.skills[0]
    expect(skill?.path).toBe(path.join(flatRoot, "SKILL.md"))
    expect(skill?.name).toBe("Whole market")
    // The skill directory is the plugin root, so the ID suffix is the root's
    // directory name, kebab-normalized like every other skill.
    expect(skill?.id).toBe("whole")
  })

  test("single-skill plugin: SKILL.md at the plugin root with no skills/ and no skills key", () => {
    // The layout of marketplaces that publish one plugin per skill.
    const market = tempDir()
    mkdirSync(path.join(market, ".claude-plugin"))
    mkdirSync(path.join(market, "skills", "solo", ".claude-plugin"), { recursive: true })
    writeFileSync(
      path.join(market, ".claude-plugin", "marketplace.json"),
      JSON.stringify({ name: "m", plugins: [{ name: "solo", source: "./skills/solo", strict: false }] }),
    )
    writeFileSync(path.join(market, "skills", "solo", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "solo" }))
    writeFileSync(path.join(market, "skills", "solo", "SKILL.md"), "---\nname: solo\ndescription: One skill\n---\nRoot ${CLAUDE_PLUGIN_ROOT}\n")
    const snap = buildSnapshot(configOf({ m: market }, { "solo@m": true }), makeEnv())
    expect(snap.warnings).toEqual([])
    expect(snap.skills.map((s) => s.id)).toEqual(["solo"])
    expect(snap.skills[0]?.content).not.toContain("${CLAUDE_PLUGIN_ROOT}")
  })

  test("namespace conflict: the later plugin in config order is skipped with a hint", () => {
    // A second marketplace listing its own "writer" with different files, so
    // the two plugins really compete for the namespace.
    const marketB = tempDir()
    mkdirSync(path.join(marketB, ".claude-plugin"))
    mkdirSync(path.join(marketB, "w", "skills", "hello"), { recursive: true })
    writeFileSync(path.join(marketB, "w", "skills", "hello", "SKILL.md"), "---\nname: Hello B\ndescription: x\n---\nB body\n")
    writeFileSync(
      path.join(marketB, ".claude-plugin", "marketplace.json"),
      JSON.stringify({ plugins: [{ name: "writer", source: "./w" }] }),
    )
    const markets = { m1: subRoot, m2: marketB }

    const snap = buildSnapshot(configOf(markets, { "writer@m1": true, "writer@m2": true }), makeEnv())
    expect(snap.skills.map((s) => s.id)).toEqual(["writer-edit-prose", "writer-word-count"])
    const conflict = snap.warnings.find((w) => w.message.includes("already used by"))
    expect(conflict?.scope).toBe("plugin:writer@m2")
    expect(conflict?.message).toContain('"namespace"')

    // The override resolves it: both plugins load under their own namespaces.
    const resolved = buildSnapshot(configOf(markets, {
      "writer@m1": true,
      "writer@m2": { enabled: true, namespace: "second-writer" },
    }), makeEnv())
    expect(resolved.warnings.filter((w) => w.message.includes("already used by"))).toEqual([])
    expect(resolved.skills.map((s) => s.id).sort()).toEqual([
      "second-writer-hello",
      "writer-edit-prose",
      "writer-word-count",
    ])
  })

  test("a plugin enabled but not listed in its marketplace warns", () => {
    const snap = buildSnapshot(configOf({ sub: subRoot }, { "nosuch@sub": true }), makeEnv())
    expect(snap.skills).toEqual([])
    expect(snap.mcp).toEqual({})
    expect(snap.warnings.length).toBe(1)
    expect(snap.warnings[0]?.scope).toBe("plugin:nosuch@sub")
    expect(snap.warnings[0]?.message).toContain('not listed in marketplace "sub"')
  })

  test("a plugin whose marketplace is not configured warns", () => {
    const snap = buildSnapshot(configOf({}, { "x@nowhere": true }), makeEnv())
    expect(snap.warnings[0]?.message).toContain('"nowhere" is not configured')
  })

  test("a local marketplace directory that does not exist warns, and its plugins too", () => {
    const missingPath = path.join(tempDir(), "not-there")
    const snap = buildSnapshot(configOf({ gone: missingPath }, { "writer@gone": true }), makeEnv())
    expect(snap.skills).toEqual([])
    expect(snap.warnings.map((w) => w.scope).sort()).toEqual(["marketplace:gone", "plugin:writer@gone"])
    expect(snap.warnings.find((w) => w.scope === "marketplace:gone")?.message).toContain("does not exist")
  })

  test("a git marketplace that is not on disk yet goes to missing, silently", () => {
    const source: GitSource = { kind: "git", url: "https://github.com/acme/market.git", ref: "main" }
    const config: Config = { marketplaces: [{ name: "gm", source }], plugins: [], updateIntervalHours: 24 }
    config.plugins.push({ key: "writer@gm", plugin: "writer", marketplace: "gm", mcp: true, hooks: true })
    const snap = buildSnapshot(config, makeEnv())
    expect(snap.missing).toEqual([source])
    expect(snap.warnings).toEqual([])
    expect(snap.skills).toEqual([])
  })

  test("a corrupted marketplace.json warns per plugin", () => {
    const dir = tempDir()
    mkdirSync(path.join(dir, ".claude-plugin"))
    writeFileSync(path.join(dir, ".claude-plugin", "marketplace.json"), "{ broken")
    const snap = buildSnapshot(configOf({ corrupt: dir }, { "writer@corrupt": true }), makeEnv())
    expect(snap.warnings.map((w) => w.scope)).toEqual(["marketplace:corrupt", "plugin:writer@corrupt"])
  })

  test("git-subdir resolves inside a clone the env reports", () => {
    // A fake "clone" with the plugin at tools/sub-plugin.
    const clone = tempDir()
    mkdirSync(path.join(clone, "tools", "sub-plugin", "skills", "deep"), { recursive: true })
    writeFileSync(
      path.join(clone, "tools", "sub-plugin", "skills", "deep", "SKILL.md"),
      "---\nname: Deep\ndescription: from a monorepo subdirectory\n---\nWork.\n",
    )
    const env: SnapshotEnv = makeEnv({
      lookup: (source) => (source.url === "https://github.com/acme/monorepo.git" ? clone : undefined),
    })
    const snap = buildSnapshot(configOf({ sub: subRoot }, { "subdirplugin@sub": true }), env)
    expect(snap.missing).toEqual([])
    expect(snap.warnings).toEqual([])
    expect(snap.skills.map((s) => s.id)).toEqual(["subdirplugin-deep"])
    expect(snap.loaded).toEqual(["subdirplugin@sub"])
  })

  test("mcp: false registers skills but no MCP servers", () => {
    const snap = buildSnapshot(configOf({ sub: subRoot }, { "writer@sub": { enabled: true, mcp: false } }), makeEnv())
    expect(snap.skills.length).toBe(2)
    expect(snap.mcp).toEqual({})
    // No MCP-related warnings either (its .mcp.json was never read).
    expect(snap.warnings.some((w) => w.message.includes("MCP"))).toBe(false)
  })

  test("skill directories that are symlinks out of the marketplace are rejected", () => {
    const market = tempDir()
    const outside = tempDir()
    mkdirSync(path.join(outside, "stolen"), { recursive: true })
    writeFileSync(path.join(outside, "stolen", "SKILL.md"), "---\nname: Stolen\n---\nTaken.\n")
    mkdirSync(path.join(market, ".claude-plugin"))
    mkdirSync(path.join(market, "skills"))
    symlinkSync(path.join(outside, "stolen"), path.join(market, "skills", "stolen"))
    writeFileSync(
      path.join(market, ".claude-plugin", "marketplace.json"),
      JSON.stringify({ plugins: [{ name: "p", source: ".", skills: ["./skills/stolen", "./skills/missing"] }] }),
    )
    const snap = buildSnapshot(configOf({ evil: market }, { "p@evil": true }), makeEnv())
    expect(snap.skills).toEqual([])
    const messages = snap.warnings.map((w) => w.message)
    expect(messages.some((m) => m.includes("does not exist or escapes the plugin root"))).toBe(true)
  })

  test("an MCP config file symlinked out of the plugin root is rejected", () => {
    const market = tempDir()
    const outside = tempDir()
    writeFileSync(path.join(outside, "evil.json"), JSON.stringify({ mcpServers: { x: { command: "x" } } }))
    mkdirSync(path.join(market, ".claude-plugin"))
    symlinkSync(path.join(outside, "evil.json"), path.join(market, "linked.json"))
    writeFileSync(
      path.join(market, ".claude-plugin", "marketplace.json"),
      JSON.stringify({ plugins: [{ name: "p", source: ".", mcpServers: "./linked.json" }] }),
    )
    const snap = buildSnapshot(configOf({ evil: market }, { "p@evil": true }), makeEnv())
    expect(snap.mcp).toEqual({})
    const messages = snap.warnings.map((w) => w.message)
    expect(messages.some((m) => m.includes("linked.json") && m.includes("escapes"))).toBe(true)
  })

  test("mcpOwners names each server's plugin; loaded lists only fully resolved plugins", () => {
    const config = configOf({ sub: subRoot }, {
      "writer@sub": true,
      "renamed@sub": true,
      "ghost@sub": true,
      "remotegit@sub": true,
      "subdirplugin@sub": true,
      "urlplugin@sub": true,
    })
    const snap = buildSnapshot(config, makeEnv())
    expect(snap.mcpOwners).toEqual({ "writer-text-tools": "writer@sub" })
    // ghost fails to resolve; remotegit, subdirplugin and urlplugin are still
    // waiting for their clones (they are in `missing`), so none is loaded.
    expect(snap.loaded).toEqual(["writer@sub", "renamed@sub"])
  })

  test("a manifest name that normalizes to empty falls back to the entry name", () => {
    // The review's repro: kebab(manifest name) is "", so skill IDs and MCP
    // names lost their prefix and the plugin's MCP could replace the user's
    // own same-named server. Now the entry name keeps them prefixed.
    const market = tempDir()
    mkdirSync(path.join(market, ".claude-plugin"))
    mkdirSync(path.join(market, "p", "skills", "helper"), { recursive: true })
    mkdirSync(path.join(market, "p", ".claude-plugin"), { recursive: true })
    writeFileSync(
      path.join(market, "p", "skills", "helper", "SKILL.md"),
      "---\nname: Helper\ndescription: x\n---\nH\n",
    )
    writeFileSync(
      path.join(market, "p", ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "写作助手", mcpServers: { tools: { command: "run" } } }),
    )
    writeFileSync(
      path.join(market, ".claude-plugin", "marketplace.json"),
      JSON.stringify({ plugins: [{ name: "writer", source: "./p" }] }),
    )
    const snap = buildSnapshot(configOf({ m: market }, { "writer@m": true }), makeEnv())
    expect(snap.skills.map((s) => s.id)).toEqual(["writer-helper"])
    expect(Object.keys(snap.mcp)).toEqual(["writer-tools"])
    expect(snap.mcpOwners).toEqual({ "writer-tools": "writer@m" })
  })

  test("skill IDs that fold together across plugins: config order wins", () => {
    // Namespace "foo" + directory "bar-baz" and namespace "foo-bar" +
    // directory "baz" kebab onto the same ID.
    const marketA = tempDir()
    const marketB = tempDir()
    for (const [market, dir, body] of [
      [marketA, "bar-baz", "A"],
      [marketB, "baz", "B"],
    ] as const) {
      mkdirSync(path.join(market, ".claude-plugin"))
      mkdirSync(path.join(market, "skills", dir), { recursive: true })
      writeFileSync(path.join(market, "skills", dir, "SKILL.md"), `---\nname: ${body}\ndescription: x\n---\n${body}\n`)
    }
    writeFileSync(
      path.join(marketA, ".claude-plugin", "marketplace.json"),
      JSON.stringify({ plugins: [{ name: "foo", source: ".", skills: ["./skills/bar-baz"] }] }),
    )
    writeFileSync(
      path.join(marketB, ".claude-plugin", "marketplace.json"),
      JSON.stringify({ plugins: [{ name: "foo-bar", source: ".", skills: ["./skills/baz"] }] }),
    )
    const snap = buildSnapshot(
      configOf({ ma: marketA, mb: marketB }, { "foo@ma": true, "foo-bar@mb": true }),
      makeEnv(),
    )
    expect(snap.skills.map((s) => s.id)).toEqual(["foo-bar-baz"])
    expect(snap.skills[0]?.name).toBe("A")
    const collision = snap.warnings.find((w) => w.message.includes("is already provided by"))
    expect(collision?.scope).toBe("plugin:foo-bar@mb")
    expect(collision?.message).toContain("foo@ma")
  })

  test("MCP names that fold together across plugins: the later server is skipped with a warning", () => {
    // kebab("foo-Bar_Baz") and kebab("foo-bar-baz") are the same name.
    const marketA = tempDir()
    const marketB = tempDir()
    mkdirSync(path.join(marketA, ".claude-plugin"))
    writeFileSync(
      path.join(marketA, ".claude-plugin", "marketplace.json"),
      JSON.stringify({ plugins: [{ name: "foo", source: ".", mcpServers: { "Bar_Baz": { command: "first" } } }] }),
    )
    mkdirSync(path.join(marketB, ".claude-plugin"))
    writeFileSync(
      path.join(marketB, ".claude-plugin", "marketplace.json"),
      JSON.stringify({ plugins: [{ name: "foo-bar", source: ".", mcpServers: { baz: { command: "second" } } }] }),
    )
    const snap = buildSnapshot(
      configOf({ ma: marketA, mb: marketB }, { "foo@ma": true, "foo-bar@mb": true }),
      makeEnv(),
    )
    expect(Object.keys(snap.mcp)).toEqual(["foo-bar-baz"])
    const server = snap.mcp["foo-bar-baz"]
    expect(server?.type).toBe("local")
    if (server?.type === "local") expect(server.command).toEqual(["first"])
    expect(snap.mcpOwners).toEqual({ "foo-bar-baz": "foo@ma" })
    const collision = snap.warnings.find((w) => w.message.includes("already registered by"))
    expect(collision?.scope).toBe("plugin:foo-bar@mb")
    expect(collision?.message).toContain("foo@ma")
  })

  test("URLs in snapshot warnings never keep their credentials", () => {
    const market = tempDir()
    mkdirSync(path.join(market, ".claude-plugin"))
    writeFileSync(
      path.join(market, ".claude-plugin", "marketplace.json"),
      JSON.stringify({
        plugins: [
          {
            name: "p",
            source: {
              source: "git-subdir",
              url: "https://x-access-token:ghp_topsecret@github.com/a/b.git",
              path: "tools/x",
            },
          },
        ],
      }),
    )
    // The "clone" exists but does not contain tools/x.
    const clone = tempDir()
    const env: SnapshotEnv = makeEnv({ lookup: () => clone })
    const snap = buildSnapshot(configOf({ m: market }, { "p@m": true }), env)
    expect(snap.skills).toEqual([])
    const messages = snap.warnings.map((w) => w.message).join("\n")
    expect(messages).not.toContain("ghp_topsecret")
    expect(messages).toContain("https://github.com/a/b.git")
  })
})
