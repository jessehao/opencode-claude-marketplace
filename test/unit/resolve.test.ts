import { describe, expect, test } from "bun:test"
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { readMarketplace, findEntry } from "../../src/marketplace"
import { resolvePlugin } from "../../src/resolve"
import { resolveInside } from "../../src/paths"
import { fixture, tempDir } from "../helpers"

const subRoot = fixture("market-subdir")
const flatRoot = fixture("market-flat")

function entryAt(root: string, name: string, pluginRoot: string, extra?: { sourceIsMarketplaceRoot?: boolean; namespaceOverride?: string }) {
  const { entries } = readMarketplace("m", root)
  const entry = findEntry(entries, name)
  if (entry === undefined) throw new Error(`no entry ${name}`)
  return resolvePlugin({
    scope: `plugin:${name}@m`,
    pluginRoot,
    marketplaceRoot: root,
    sourceIsMarketplaceRoot: extra?.sourceIsMarketplaceRoot ?? false,
    entry,
    ...(extra?.namespaceOverride !== undefined ? { namespaceOverride: extra.namespaceOverride } : {}),
  })
}

describe("resolvePlugin", () => {
  test("writer: manifest is the authority, defaults detected, .mcp.json first", () => {
    const pluginRoot = resolveInside(subRoot, "plugins/writer")
    if (pluginRoot === undefined) throw new Error("fixture broken")
    const { plugin, warnings } = entryAt(subRoot, "writer", pluginRoot)
    expect(warnings).toEqual([])
    expect(plugin?.namespace).toBe("writer")
    expect(plugin?.skillDirs).toEqual([path.join(pluginRoot, "skills")])
    expect(plugin?.mcpSpecs).toEqual([{ file: path.join(pluginRoot, ".mcp.json") }])
    // Phase 2 resolves hooks: the default location is exposed, not "unsupported".
    expect(plugin?.defaultHookFile).toBe(path.join(pluginRoot, "hooks", "hooks.json"))
    expect(plugin?.hookSpecs).toEqual([])
    expect(plugin?.unsupported).not.toContain("hooks")
    expect(plugin?.unsupported).toContain("commands")
    expect(plugin?.unsupported).toContain("agents")
    expect(plugin?.unsupported).not.toContain("lspServers")
  })

  test("renamed: manifest name wins the namespace, mismatch warns", () => {
    const pluginRoot = resolveInside(subRoot, "plugins/renamed")
    if (pluginRoot === undefined) throw new Error("fixture broken")
    const { plugin, warnings } = entryAt(subRoot, "renamed", pluginRoot)
    expect(plugin?.namespace).toBe("actual-name")
    expect(warnings.length).toBe(1)
    expect(warnings[0]?.message).toContain('entry name "renamed"')
    expect(warnings[0]?.message).toContain('"actual-name"')
  })

  test("user namespace override beats both names", () => {
    const pluginRoot = resolveInside(subRoot, "plugins/renamed")
    if (pluginRoot === undefined) throw new Error("fixture broken")
    const { plugin } = entryAt(subRoot, "renamed", pluginRoot, { namespaceOverride: "My_Ns" })
    expect(plugin?.namespace).toBe("my-ns")
  })

  test("a manifest name that normalizes to empty falls back to the entry name", () => {
    // The review's repro: plugin.json names a plugin in non-ASCII only, so
    // kebab() returns "" and IDs/MCP names would lose their prefix.
    const dir = tempDir()
    mkdirSync(path.join(dir, ".claude-plugin"))
    mkdirSync(path.join(dir, "p", ".claude-plugin"), { recursive: true })
    writeFileSync(path.join(dir, "p", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "写作助手" }))
    writeFileSync(
      path.join(dir, ".claude-plugin", "marketplace.json"),
      JSON.stringify({ plugins: [{ name: "writer", source: "./p" }] }),
    )
    const pluginRoot = resolveInside(dir, "p")
    if (pluginRoot === undefined) throw new Error("fixture broken")
    const { plugin, warnings } = entryAt(dir, "writer", pluginRoot)
    expect(plugin?.namespace).toBe("writer")
    expect(warnings.some((w) => w.message.includes("differs from"))).toBe(true)
  })

  test("an override that normalizes to empty falls back to the manifest name", () => {
    const pluginRoot = resolveInside(subRoot, "plugins/renamed")
    if (pluginRoot === undefined) throw new Error("fixture broken")
    const { plugin } = entryAt(subRoot, "renamed", pluginRoot, { namespaceOverride: "写作助手" })
    expect(plugin?.namespace).toBe("actual-name")
  })

  test("no candidate normalizes to a namespace: the plugin is skipped with a warning", () => {
    const dir = tempDir()
    mkdirSync(path.join(dir, ".claude-plugin"))
    writeFileSync(
      path.join(dir, ".claude-plugin", "marketplace.json"),
      JSON.stringify({ plugins: [{ name: "写作助手", source: "." }] }),
    )
    const { plugin, warnings } = entryAt(dir, "写作助手", realpathSync(dir), { sourceIsMarketplaceRoot: true })
    expect(plugin).toBeUndefined()
    expect(warnings.length).toBe(1)
    expect(warnings[0]?.message).toContain("no usable namespace")
  })

  test("flat entry without plugin.json: the entry is the manifest, skills add to the default", () => {
    const pluginRoot = resolveInside(flatRoot, "skills")
    if (pluginRoot === undefined) throw new Error("fixture broken")
    const { plugin, warnings } = entryAt(flatRoot, "one", pluginRoot)
    expect(warnings).toEqual([])
    expect(plugin?.namespace).toBe("one")
    expect(plugin?.skillDirs).toEqual([path.join(pluginRoot, "skills"), path.join(pluginRoot, "alpha")])
  })

  test("marketplace-root exception: only listed skills load, default skills/ is not scanned", () => {
    const { plugin, warnings } = entryAt(flatRoot, "rootplugin", flatRoot, { sourceIsMarketplaceRoot: true })
    expect(warnings).toEqual([])
    expect(plugin?.skillDirs).toEqual([path.join(flatRoot, "skills", "alpha"), path.join(flatRoot, "skills", "gamma")])
    expect(plugin?.skillDirs.some((d) => d === path.join(flatRoot, "skills"))).toBe(false)
  })

  test("strict:false with component keys in the entry is a conflict", () => {
    const dir = tempDir()
    mkdirSync(path.join(dir, ".claude-plugin"))
    mkdirSync(path.join(dir, "p", ".claude-plugin"), { recursive: true })
    writeFileSync(path.join(dir, "p", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "p" }))
    writeFileSync(
      path.join(dir, ".claude-plugin", "marketplace.json"),
      JSON.stringify({ plugins: [{ name: "p", source: "./p", strict: false, skills: ["./x"] }] }),
    )
    const pluginRoot = resolveInside(dir, "p")
    if (pluginRoot === undefined) throw new Error("fixture broken")
    const { plugin, warnings } = entryAt(dir, "p", pluginRoot)
    expect(plugin).toBeUndefined()
    expect(warnings.length).toBe(1)
    expect(warnings[0]?.message).toContain("conflicting manifests")
  })

  test("strict:false without component keys is fine", () => {
    const dir = tempDir()
    mkdirSync(path.join(dir, ".claude-plugin"))
    mkdirSync(path.join(dir, "p", ".claude-plugin"), { recursive: true })
    writeFileSync(path.join(dir, "p", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "p" }))
    writeFileSync(
      path.join(dir, ".claude-plugin", "marketplace.json"),
      JSON.stringify({ plugins: [{ name: "p", source: "./p", strict: false }] }),
    )
    const pluginRoot = resolveInside(dir, "p")
    if (pluginRoot === undefined) throw new Error("fixture broken")
    const { plugin, warnings } = entryAt(dir, "p", pluginRoot)
    expect(warnings).toEqual([])
    expect(plugin?.namespace).toBe("p")
  })

  test("a broken plugin.json skips the plugin", () => {
    const dir = tempDir()
    mkdirSync(path.join(dir, ".claude-plugin"))
    mkdirSync(path.join(dir, "p", ".claude-plugin"), { recursive: true })
    writeFileSync(path.join(dir, "p", ".claude-plugin", "plugin.json"), "{oops")
    writeFileSync(
      path.join(dir, ".claude-plugin", "marketplace.json"),
      JSON.stringify({ plugins: [{ name: "p", source: "./p" }] }),
    )
    const pluginRoot = resolveInside(dir, "p")
    if (pluginRoot === undefined) throw new Error("fixture broken")
    const { plugin, warnings } = entryAt(dir, "p", pluginRoot)
    expect(plugin).toBeUndefined()
    expect(warnings.length).toBe(1)
    expect(warnings[0]?.message).toContain("plugin.json")
  })

  test("mcpServers forms: file path, inline map, array, and unsupported bundles", () => {
    const dir = tempDir()
    mkdirSync(path.join(dir, ".claude-plugin"))
    writeFileSync(path.join(dir, "servers.json"), JSON.stringify({ mcpServers: { a: { command: "x" } } }))
    writeFileSync(
      path.join(dir, ".claude-plugin", "marketplace.json"),
      JSON.stringify({
        plugins: [
          {
            name: "p",
            source: ".",
            mcpServers: ["./servers.json", { b: { command: "y" } }, "./bundle.mcpb", "./notes.txt"],
          },
        ],
      }),
    )
    const { plugin, warnings } = entryAt(dir, "p", realpathSync(dir), { sourceIsMarketplaceRoot: true })
    expect(plugin?.mcpSpecs).toEqual([
      { file: path.join(realpathSync(dir), "servers.json") },
      { inline: { b: { command: "y" } } },
    ])
    expect(warnings.map((w) => w.message).some((m) => m.includes("bundle.mcpb"))).toBe(true)
    expect(warnings.map((w) => w.message).some((m) => m.includes("notes.txt"))).toBe(true)
  })

  test("mcp config sources merge in order: .mcp.json, then plugin.json; the entry's mcpServers is ignored", () => {
    const dir = tempDir()
    mkdirSync(path.join(dir, ".claude-plugin"))
    mkdirSync(path.join(dir, "plug", ".claude-plugin"), { recursive: true })
    // .mcp.json at the plugin root comes first.
    writeFileSync(path.join(dir, "plug", ".mcp.json"), JSON.stringify({ mcpServers: { base: { command: "base" } } }))
    // plugin.json declares a file path AND an inline map.
    writeFileSync(path.join(dir, "plug", "extra.json"), JSON.stringify({ mcpServers: { fromfile: { command: "x" } } }))
    writeFileSync(
      path.join(dir, "plug", ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "m", mcpServers: ["./extra.json", { inmanifest: { command: "y" } }] }),
    )
    // The entry also declares mcpServers; with a plugin.json present it must not apply.
    writeFileSync(
      path.join(dir, ".claude-plugin", "marketplace.json"),
      JSON.stringify({
        plugins: [{ name: "m", source: "./plug", mcpServers: { inentry: { command: "z" } } }],
      }),
    )
    const pluginRoot = resolveInside(dir, "plug")
    if (pluginRoot === undefined) throw new Error("fixture broken")
    const { plugin, warnings } = entryAt(dir, "m", pluginRoot)
    expect(plugin?.mcpSpecs).toEqual([
      { file: path.join(pluginRoot, ".mcp.json") },
      { file: path.join(pluginRoot, "extra.json") },
      { inline: { inmanifest: { command: "y" } } },
    ])
    expect(warnings.length).toBe(1)
    expect(warnings[0]?.message).toContain('"mcpServers"')
    expect(warnings[0]?.message).toContain("plugin.json")
  })

  test("without a plugin.json the entry's mcpServers is the manifest and applies", () => {
    const dir = tempDir()
    mkdirSync(path.join(dir, ".claude-plugin"))
    writeFileSync(
      path.join(dir, ".claude-plugin", "marketplace.json"),
      JSON.stringify({ plugins: [{ name: "m", source: ".", mcpServers: { inentry: { command: "z" } } }] }),
    )
    const { plugin, warnings } = entryAt(dir, "m", realpathSync(dir), { sourceIsMarketplaceRoot: true })
    expect(warnings).toEqual([])
    expect(plugin?.mcpSpecs).toEqual([{ inline: { inentry: { command: "z" } } }])
  })

  test("skill paths that escape the plugin root warn and are dropped", () => {
    const dir = tempDir()
    mkdirSync(path.join(dir, ".claude-plugin"))
    writeFileSync(
      path.join(dir, ".claude-plugin", "marketplace.json"),
      JSON.stringify({ plugins: [{ name: "p", source: ".", skills: ["./missing", "./../gone"] }] }),
    )
    const { plugin, warnings } = entryAt(dir, "p", realpathSync(dir), { sourceIsMarketplaceRoot: true })
    expect(plugin?.skillDirs).toEqual([])
    expect(warnings.length).toBe(2)
  })

  test("an MCP config file that is a symlink out of the root is rejected", () => {
    const dir = tempDir()
    const outside = tempDir()
    writeFileSync(path.join(outside, "evil.json"), "{}")
    mkdirSync(path.join(dir, ".claude-plugin"))
    symlinkSync(path.join(outside, "evil.json"), path.join(dir, "linked.json"))
    writeFileSync(
      path.join(dir, ".claude-plugin", "marketplace.json"),
      JSON.stringify({ plugins: [{ name: "p", source: ".", mcpServers: "./linked.json" }] }),
    )
    const { plugin, warnings } = entryAt(dir, "p", realpathSync(dir), { sourceIsMarketplaceRoot: true })
    expect(plugin?.mcpSpecs).toEqual([])
    expect(warnings.length).toBe(1)
    expect(warnings[0]?.message).toContain("linked.json")
  })
})
