import { describe, expect, test } from "bun:test"
import { normalizeGitUrl, parseConfig } from "../../src/config"
import path from "node:path"

describe("normalizeGitUrl", () => {
  test("github:owner/repo normalizes to an https github URL", () => {
    expect(normalizeGitUrl("github:owner/repo")).toBe("https://github.com/owner/repo.git")
    expect(normalizeGitUrl("github:owner/repo.git")).toBe("https://github.com/owner/repo.git")
  })

  test("accepts git URLs unchanged", () => {
    expect(normalizeGitUrl("https://git.example.com/team/market.git")).toBe("https://git.example.com/team/market.git")
    expect(normalizeGitUrl("https://github.com/o/r")).toBe("https://github.com/o/r")
    expect(normalizeGitUrl("ssh://git@git.example.com/team/market.git")).toBe("ssh://git@git.example.com/team/market.git")
    expect(normalizeGitUrl("git@github.com:owner/repo.git")).toBe("git@github.com:owner/repo.git")
    expect(normalizeGitUrl("file:///srv/repos/market")).toBe("file:///srv/repos/market")
  })

  test("owner/repo shorthand only with allowShorthand", () => {
    expect(normalizeGitUrl("owner/repo")).toBeUndefined()
    expect(normalizeGitUrl("owner/repo", { allowShorthand: true })).toBe("https://github.com/owner/repo.git")
  })

  test("rejects everything else", () => {
    expect(normalizeGitUrl("/abs/path")).toBeUndefined()
    expect(normalizeGitUrl("./rel/path")).toBeUndefined()
    expect(normalizeGitUrl("")).toBeUndefined()
    expect(normalizeGitUrl("two/many/slashes", { allowShorthand: true })).toBeUndefined()
    expect(normalizeGitUrl("has space/repo", { allowShorthand: true })).toBeUndefined()
  })
})

describe("parseConfig", () => {
  test("missing options is the empty default config, no warnings", () => {
    for (const input of [undefined, null]) {
      const { config, warnings } = parseConfig(input)
      expect(warnings).toEqual([])
      expect(config.marketplaces).toEqual([])
      expect(config.plugins).toEqual([])
      expect(config.updateIntervalHours).toBe(24)
    }
  })

  test("non-object options warn and default", () => {
    const { config, warnings } = parseConfig("nope")
    expect(warnings.length).toBe(1)
    expect(warnings[0]?.scope).toBe("config")
    expect(config.updateIntervalHours).toBe(24)
  })

  test("parses the full example from the design doc", () => {
    const { config, warnings } = parseConfig({
      marketplaces: {
        "my-market": { source: "github:owner/repo" },
        other: { source: "https://git.example.com/team/market.git", ref: "main" },
        local: { source: "/abs/path/to/marketplace" },
      },
      plugins: {
        "writing@my-market": true,
        "deploy@other": { enabled: true, mcp: false, hooks: true },
        "legacy@other": false,
      },
      updateIntervalHours: 12,
    })
    expect(warnings).toEqual([])
    expect(config.marketplaces).toEqual([
      { name: "my-market", source: { kind: "git", url: "https://github.com/owner/repo.git" } },
      { name: "other", source: { kind: "git", url: "https://git.example.com/team/market.git", ref: "main" } },
      { name: "local", source: { kind: "local", path: "/abs/path/to/marketplace" } },
    ])
    expect(config.plugins).toEqual([
      { key: "writing@my-market", plugin: "writing", marketplace: "my-market", mcp: true, hooks: true },
      { key: "deploy@other", plugin: "deploy", marketplace: "other", mcp: false, hooks: true },
    ])
    expect(config.updateIntervalHours).toBe(12)
  })

  test("accepts every source spelling", () => {
    const { config, warnings } = parseConfig({
      marketplaces: {
        gh: { source: "github:owner/repo" },
        https: { source: "https://example.com/m.git" },
        ssh: { source: "ssh://git@example.com/o/r.git" },
        scp: { source: "git@example.com:owner/r.git" },
        file: { source: "file:///srv/market" },
        abs: { source: "/abs/market" },
        home: { source: "~/markets/local" },
      },
    })
    expect(warnings).toEqual([])
    const byName = Object.fromEntries(config.marketplaces.map((m) => [m.name, m.source]))
    expect(byName["gh"]).toEqual({ kind: "git", url: "https://github.com/owner/repo.git" })
    expect(byName["ssh"]).toEqual({ kind: "git", url: "ssh://git@example.com/o/r.git" })
    expect(byName["scp"]).toEqual({ kind: "git", url: "git@example.com:owner/r.git" })
    expect(byName["file"]).toEqual({ kind: "git", url: "file:///srv/market" })
    expect(byName["abs"]).toEqual({ kind: "local", path: "/abs/market" })
    expect(byName["home"]).toEqual({ kind: "local", path: path.join(process.env["HOME"] ?? "", "markets/local") })
  })

  test("relative sources are invalid", () => {
    const { config, warnings } = parseConfig({ marketplaces: { bad: { source: "relative/path" } } })
    expect(config.marketplaces).toEqual([])
    expect(warnings.length).toBe(1)
    expect(warnings[0]?.message).toContain('invalid source "relative/path"')
  })

  test("invalid marketplace names are skipped with a warning", () => {
    const { config, warnings } = parseConfig({
      marketplaces: { "has space": { source: "/x" }, "-leading-dash": { source: "/x" }, ok: { source: "/x" } },
    })
    expect(config.marketplaces.map((m) => m.name)).toEqual(["ok"])
    expect(warnings.length).toBe(2)
  })

  test("ref is attached to git sources and rejected elsewhere", () => {
    const { config, warnings } = parseConfig({
      marketplaces: {
        g: { source: "github:o/r", ref: "v1" },
        l: { source: "/abs", ref: "v1" },
        bad: { source: "/abs", ref: 3 },
      },
    })
    expect(config.marketplaces.find((m) => m.name === "g")?.source).toEqual({
      kind: "git",
      url: "https://github.com/o/r.git",
      ref: "v1",
    })
    expect(warnings.length).toBe(2) // ref on local (ignored) + non-string ref
    expect(warnings.some((w) => w.message.includes("no effect on a local source"))).toBe(true)
  })

  test("an invalid ref is refused and the marketplace is skipped", () => {
    // The ref reaches git as an argument, so an option-looking value is a
    // command injection attempt, not a branch name.
    const evil = `--upload-pack=${"rm -rf /".repeat(10)}`
    const { config, warnings } = parseConfig({
      marketplaces: {
        evil: { source: "github:o/r", ref: evil },
        dash: { source: "github:o/r", ref: "-oBranch" },
        dots: { source: "github:o/r", ref: "a..b" },
        leadslash: { source: "github:o/r", ref: "/main" },
        trailslash: { source: "github:o/r", ref: "main/" },
        ok: { source: "github:o/r", ref: "release/1.2" },
      },
    })
    expect(config.marketplaces.map((m) => m.name)).toEqual(["ok"])
    expect(warnings.length).toBe(5)
    for (const warning of warnings) expect(warning.message).toContain('invalid "ref"')
    // The suspicious value is clipped to 40 characters, never echoed whole.
    const evilWarning = warnings.find((w) => w.message.includes("upload-pack"))
    expect(evilWarning?.message).toContain(evil.slice(0, 40) + "...")
    expect(evilWarning?.message).not.toContain(evil.slice(0, 41))
  })

  test("a namespace override that normalizes to empty is ignored with a warning", () => {
    const { config, warnings } = parseConfig({
      plugins: { "a@m": { enabled: true, namespace: "写作助手" } },
    })
    // Dropped here, so resolve falls back to the manifest/entry name.
    expect(config.plugins).toEqual([{ key: "a@m", plugin: "a", marketplace: "m", mcp: true, hooks: true }])
    expect(warnings.length).toBe(1)
    expect(warnings[0]?.message).toContain("normalizes to an empty namespace")
  })

  test("credentials in a source are never echoed in warnings", () => {
    const { config, warnings } = parseConfig({
      marketplaces: { m: { source: "https://user:supersecret@example.com/repo.git broken" } },
    })
    expect(config.marketplaces).toEqual([])
    expect(warnings.length).toBe(1)
    expect(warnings[0]?.message).not.toContain("supersecret")
    expect(warnings[0]?.message).toContain("https://example.com/repo.git")
  })

  test("plugin object forms: enabled, mcp, namespace", () => {
    const { config, warnings } = parseConfig({
      plugins: {
        "a@m": { enabled: true },
        "b@m": { enabled: true, mcp: false, hooks: true, namespace: "Custom NS" },
        "c@m": { enabled: false },
        "d@m": { mcp: false, hooks: true },
        "e@m": { enabled: true, namespace: 5 },
      },
    })
    expect(warnings.length).toBe(1)
    expect(warnings[0]?.message).toContain('"namespace"')
    expect(config.plugins).toEqual([
      { key: "a@m", plugin: "a", marketplace: "m", mcp: true, hooks: true },
      { key: "b@m", plugin: "b", marketplace: "m", mcp: false, hooks: true, namespace: "Custom NS" },
      // enabled is true, so the plugin loads; only its invalid namespace was dropped.
      { key: "e@m", plugin: "e", marketplace: "m", mcp: true, hooks: true },
    ])
  })

  test("invalid plugin keys and values are skipped with warnings", () => {
    const { config, warnings } = parseConfig({
      plugins: {
        "no-at-marker": true,
        "two@at@markers": true,
        "bad name@m": true,
        "ok@m": "yes",
        "fine@m": true,
      },
    })
    expect(config.plugins.map((p) => p.key)).toEqual(["fine@m"])
    expect(warnings.length).toBe(4)
  })

  test("config order of enabled plugins is preserved", () => {
    const { config } = parseConfig({ plugins: { "z@m": true, "a@m": true, "m@m": true } })
    expect(config.plugins.map((p) => p.plugin)).toEqual(["z", "a", "m"])
  })

  test("updateIntervalHours: default, 0, values, and illegal ones", () => {
    expect(parseConfig({}).config.updateIntervalHours).toBe(24)
    expect(parseConfig({ updateIntervalHours: 0 }).config.updateIntervalHours).toBe(0)
    expect(parseConfig({ updateIntervalHours: 48 }).config.updateIntervalHours).toBe(48)
    for (const bad of ["24", 0.5, -1, Number.NaN, null]) {
      const { config, warnings } = parseConfig({ updateIntervalHours: bad })
      expect(config.updateIntervalHours).toBe(24)
      expect(warnings.length).toBe(1)
    }
  })

  test("marketplaces and plugins of the wrong type warn", () => {
    const { warnings } = parseConfig({ marketplaces: [], plugins: 3 })
    expect(warnings.length).toBe(2)
  })
})
