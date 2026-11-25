import { describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { findEntry, readMarketplace } from "../../src/marketplace"
import { fixture, tempDir } from "../helpers"

describe("readMarketplace", () => {
  test("classifies every source shape of the subdir fixture", () => {
    const root = fixture("market-subdir")
    const { ok, entries, warnings } = readMarketplace("sub", root)
    expect(ok).toBe(true)
    expect(warnings).toEqual([])
    expect(entries.length).toBe(9)

    const byName = Object.fromEntries(entries.map((e) => [e.name, e.source]))
    expect(byName["writer"]).toEqual({ kind: "relative", path: "./plugins/writer" })
    expect(byName["remotegit"]).toEqual({
      kind: "git",
      git: { kind: "git", url: "https://github.com/acme/remote-plugin.git", ref: "v2" },
    })
    expect(byName["subdirplugin"]).toEqual({
      kind: "git",
      git: { kind: "git", url: "https://github.com/acme/monorepo.git", sha: "1234567890abcdef1234567890abcdef12345678" },
      subdir: "tools/sub-plugin",
    })
    expect(byName["urlplugin"]).toEqual({
      kind: "git",
      git: { kind: "git", url: "https://git.example.com/team/url-plugin.git", ref: "main" },
    })
    expect(byName["npmpkg"]).toEqual({ kind: "unsupported", type: "npm" })
    expect(byName["zipplugin"]).toEqual({ kind: "unsupported", type: "archive" })
    expect(byName["cmdplugin"]).toEqual({ kind: "refused", type: "command" })
  })

  test("flat fixture entries are relative with strict:false skills", () => {
    const { entries, warnings } = readMarketplace("flat", fixture("market-flat"))
    expect(warnings).toEqual([])
    expect(entries.map((e) => e.name)).toEqual(["one", "two", "rootplugin", "whole"])
    expect(entries[0]?.source).toEqual({ kind: "relative", path: "./skills" })
    expect(entries[2]?.source).toEqual({ kind: "relative", path: "." })
  })

  test("missing marketplace.json fails with a warning", () => {
    const dir = tempDir()
    const { ok, entries, warnings } = readMarketplace("m", dir)
    expect(ok).toBe(false)
    expect(entries).toEqual([])
    expect(warnings.length).toBe(1)
    expect(warnings[0]?.scope).toBe("marketplace:m")
    expect(warnings[0]?.message).toContain("marketplace.json")
  })

  test("corrupt JSON fails with a warning", () => {
    const dir = tempDir()
    mkdirSync(path.join(dir, ".claude-plugin"))
    writeFileSync(path.join(dir, ".claude-plugin", "marketplace.json"), "{ not json")
    const { ok, warnings } = readMarketplace("m", dir)
    expect(ok).toBe(false)
    expect(warnings.length).toBe(1)
  })

  test("non-object JSON fails", () => {
    const dir = tempDir()
    mkdirSync(path.join(dir, ".claude-plugin"))
    writeFileSync(path.join(dir, ".claude-plugin", "marketplace.json"), "[]")
    const { ok } = readMarketplace("m", dir)
    expect(ok).toBe(false)
  })

  test("a missing plugins array warns and yields no entries", () => {
    const dir = tempDir()
    mkdirSync(path.join(dir, ".claude-plugin"))
    writeFileSync(path.join(dir, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: "m", owner: { name: "x" } }))
    const { ok, entries, warnings } = readMarketplace("m", dir)
    expect(ok).toBe(true)
    expect(entries).toEqual([])
    expect(warnings.map((w) => w.message)).toContain('marketplace.json has no "plugins" array')
  })

  test("bad entries warn: not an object, no name, invalid sources", () => {
    const dir = tempDir()
    mkdirSync(path.join(dir, ".claude-plugin"))
    writeFileSync(
      path.join(dir, ".claude-plugin", "marketplace.json"),
      JSON.stringify({
        plugins: [
          42,
          { source: "./x" },
          { name: "nodash", source: "plugins/x" },
          { name: "dots", source: "./../escape" },
          { name: "weird", source: { source: "teleport" } },
          { name: "noRepo", source: { source: "github" } },
        ],
      }),
    )
    const { entries, warnings } = readMarketplace("m", dir)
    expect(entries.length).toBe(4) // the invalid ones keep their slot so they can be reported per plugin
    expect(entries.every((e) => e.source.kind === "invalid")).toBe(true)
    expect(warnings.length).toBe(6)
  })

  test("git-subdir accepts owner/repo shorthand and rejects bad subdirs", () => {
    const dir = tempDir()
    mkdirSync(path.join(dir, ".claude-plugin"))
    writeFileSync(
      path.join(dir, ".claude-plugin", "marketplace.json"),
      JSON.stringify({
        plugins: [
          { name: "ok", source: { source: "git-subdir", url: "acme/monorepo", path: "tools/x" } },
          { name: "abs", source: { source: "git-subdir", url: "acme/monorepo", path: "/abs" } },
          { name: "up", source: { source: "git-subdir", url: "acme/monorepo", path: "../up" } },
        ],
      }),
    )
    const { entries, warnings } = readMarketplace("m", dir)
    expect(entries[0]?.source).toEqual({
      kind: "git",
      git: { kind: "git", url: "https://github.com/acme/monorepo.git" },
      subdir: "tools/x",
    })
    expect(entries[1]?.source.kind).toBe("invalid")
    expect(entries[2]?.source.kind).toBe("invalid")
    expect(warnings.length).toBe(2)
  })

  test("bare names resolve under metadata.pluginRoot", () => {
    const dir = tempDir()
    mkdirSync(path.join(dir, ".claude-plugin"))
    writeFileSync(
      path.join(dir, ".claude-plugin", "marketplace.json"),
      JSON.stringify({
        metadata: { pluginRoot: "./plugins" },
        plugins: [{ name: "bare", source: "formatter" }],
      }),
    )
    const { entries, warnings } = readMarketplace("m", dir)
    expect(warnings).toEqual([])
    expect(entries[0]?.source).toEqual({ kind: "relative", path: "./plugins/formatter" })
  })
})

describe("findEntry", () => {
  test("finds by entry name", () => {
    const { entries } = readMarketplace("sub", fixture("market-subdir"))
    expect(findEntry(entries, "writer")?.name).toBe("writer")
    expect(findEntry(entries, "nope")).toBeUndefined()
  })
})
