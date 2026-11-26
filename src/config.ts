// Validates the plugin's `options` (docs/design.md "Configuration") into a
// Config. Never throws: every problem is a warning and the entry is skipped.

import os from "node:os"
import path from "node:path"
import { clipValue, isValidRef, kebab } from "./paths"
import { redactUrls } from "./redact"
import type { Config, GitSource, LocalSource, MarketplaceConfig, PluginToggle, Warning } from "./types"

/** Marketplace and plugin names: `^[a-z0-9][a-z0-9._-]{0,63}$`, case-insensitive. */
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i

/** scp-like git URL: `user@host:path`, the common spelling being `git@github.com:owner/repo.git`. */
const SCP_RE = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:\S+$/

/**
 * Normalize a git source string to a cloneable URL, or undefined when it is
 * not a git source at all.
 *
 * Recognized: `github:owner/repo`, `https://`/`http://`/`ssh://`/`git://`/
 * `file://` URLs, scp-like `user@host:path`, and — with `allowShorthand` —
 * the `owner/repo` GitHub shorthand (used by `git-subdir` sources).
 */
export function normalizeGitUrl(input: string, opts?: { allowShorthand?: boolean }): string | undefined {
  const url = input.trim()
  if (url.length === 0 || /\s/.test(url)) return undefined
  if (/^github:\S+$/i.test(url)) return githubRepoUrl(url.slice("github:".length))
  if (/^(https?|ssh|git|file):\/\/\S+/i.test(url)) return url
  if (SCP_RE.test(url)) return url
  if (opts?.allowShorthand) return githubRepoUrl(url)
  return undefined
}

/** `owner/repo` (an optional `.git` suffix is tolerated) to `https://github.com/<owner>/<repo>.git`. */
function githubRepoUrl(repo: string): string | undefined {
  const m = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/.exec(repo.trim())
  if (!m) return undefined
  return `https://github.com/${m[1]}/${m[2]}.git`
}

/**
 * Parse the plugin options. `marketplaces` and `plugins` maps keep their
 * written order; only enabled plugins are listed. Missing or null options is
 * the normal "plugin configured but unused" case and warns nothing.
 */
export function parseConfig(options: unknown): { config: Config; warnings: Warning[] } {
  const warnings: Warning[] = []
  // Credentials must never reach a log line: every warning that may quote a
  // source (a URL with `user:password@`) goes through redactUrls.
  const warn = (message: string) => warnings.push({ scope: "config", message: redactUrls(message) })
  const config: Config = { marketplaces: [], plugins: [], updateIntervalHours: 24 }

  if (options === undefined || options === null) return { config, warnings }
  if (!isRecord(options)) {
    warn(`options must be an object, got ${typeof options}`)
    return { config, warnings }
  }

  parseMarketplaces(options["marketplaces"], config, warn)
  parsePlugins(options["plugins"], config, warn)
  parseUpdateInterval(options["updateIntervalHours"], config, warn)
  return { config, warnings }
}

function parseMarketplaces(raw: unknown, config: Config, warn: (m: string) => void): void {
  if (raw === undefined) return
  if (!isRecord(raw)) {
    warn('"marketplaces" must be an object of name -> { source, ref? }')
    return
  }
  for (const [name, value] of Object.entries(raw)) {
    const market = parseMarketplace(name, value, warn)
    if (market) config.marketplaces.push(market)
  }
}

function parseMarketplace(name: string, value: unknown, warn: (m: string) => void): MarketplaceConfig | undefined {
  if (!NAME_RE.test(name)) {
    warn(`invalid marketplace name "${name}"; marketplace skipped`)
    return undefined
  }
  let sourceRaw: unknown
  let ref: unknown
  if (typeof value === "string") {
    sourceRaw = value
  } else if (isRecord(value)) {
    sourceRaw = value["source"]
    ref = value["ref"]
  } else {
    warn(`marketplace "${name}": value must be { source, ref? } or a source string; marketplace skipped`)
    return undefined
  }
  if (typeof sourceRaw !== "string" || sourceRaw.trim().length === 0) {
    warn(`marketplace "${name}": "source" must be a non-empty string; marketplace skipped`)
    return undefined
  }
  const source = classifySource(sourceRaw)
  if (!source) {
    warn(`marketplace "${name}": invalid source "${sourceRaw}" (expected github:owner/repo, a git URL, or an absolute/~/ local directory); marketplace skipped`)
    return undefined
  }
  if (ref !== undefined) {
    if (typeof ref !== "string" || ref.length === 0) {
      warn(`marketplace "${name}": "ref" must be a non-empty string; ignored`)
    } else if (source.kind === "git") {
      // The ref reaches git as an argument (`--branch <ref>`), so an
      // option-looking value (`--upload-pack=...`) is refused outright.
      if (!isValidRef(ref)) {
        warn(`marketplace "${name}": invalid "ref" "${clipValue(ref)}" (letters, digits, ".", "_", "-" and "/" only; must not start with "-", contain "..", or start or end with "/"); marketplace skipped`)
        return undefined
      }
      ;(source as GitSource).ref = ref
    } else {
      warn(`marketplace "${name}": "ref" has no effect on a local source; ignored`)
    }
  }
  return { name, source }
}

/** `github:owner/repo` / git URL -> GitSource; absolute or `~/` directory -> LocalSource; relative paths are invalid. */
function classifySource(input: string): GitSource | LocalSource | undefined {
  const s = input.trim()
  const git = normalizeGitUrl(s)
  if (git) return { kind: "git", url: git }
  if (s === "~" || s.startsWith("~/")) {
    const home = typeof process.env["HOME"] === "string" && process.env["HOME"].length > 0 ? process.env["HOME"] : os.homedir()
    return { kind: "local", path: path.join(home, s.slice(1)) }
  }
  if (s.startsWith("~")) return undefined
  if (path.isAbsolute(s)) return { kind: "local", path: s }
  return undefined
}

function parsePlugins(raw: unknown, config: Config, warn: (m: string) => void): void {
  if (raw === undefined) return
  if (!isRecord(raw)) {
    warn('"plugins" must be an object of "<plugin>@<marketplace>" -> true | false | { enabled?, mcp?, namespace? }')
    return
  }
  for (const [key, value] of Object.entries(raw)) {
    const at = key.split("@")
    const pluginName = at[0]
    const marketName = at[1]
    if (
      at.length !== 2 ||
      pluginName === undefined ||
      marketName === undefined ||
      pluginName === "" ||
      marketName === "" ||
      !NAME_RE.test(pluginName) ||
      !NAME_RE.test(marketName)
    ) {
      warn(`invalid plugin key "${key}" (expected "<plugin>@<marketplace>" with valid names); skipped`)
      continue
    }
    const plugin = pluginName
    const marketplace = marketName
    if (value === false || value === undefined) continue
    if (value === true) {
      config.plugins.push({ key, plugin, marketplace, mcp: true, hooks: true })
      continue
    }
    if (isRecord(value)) {
      if (value["enabled"] !== true) continue // absent/false means off, no warning
      if (value["mcp"] !== undefined && typeof value["mcp"] !== "boolean") {
        warn(`plugin "${key}": "mcp" must be a boolean; treating it as true`)
      }
      if (value["hooks"] !== undefined && typeof value["hooks"] !== "boolean") {
        warn(`plugin "${key}": "hooks" must be a boolean; treating it as true`)
      }
      let namespace: string | undefined
      if (value["namespace"] !== undefined) {
        if (typeof value["namespace"] !== "string" || value["namespace"].length === 0) {
          warn(`plugin "${key}": "namespace" must be a non-empty string; ignored`)
        } else if (kebab(value["namespace"]).length === 0) {
          // An all-non-ASCII namespace would leave skill IDs and MCP names
          // unprefixed; drop it here so the manifest/entry name is used.
          warn(`plugin "${key}": "namespace" "${clipValue(value["namespace"])}" normalizes to an empty namespace; ignored`)
        } else {
          namespace = value["namespace"]
        }
      }
      config.plugins.push({
        key,
        plugin,
        marketplace,
        mcp: value["mcp"] !== false,
        hooks: value["hooks"] !== false,
        ...(namespace !== undefined ? { namespace } : {}),
      })
      continue
    }
    warn(`invalid value for plugin "${key}" (expected true, false, or { enabled, mcp?, namespace? }); skipped`)
  }
}

function parseUpdateInterval(raw: unknown, config: Config, warn: (m: string) => void): void {
  if (raw === undefined) return
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    warn(`"updateIntervalHours" must be a number; using the default of 24`)
    return
  }
  if (raw === 0) {
    config.updateIntervalHours = 0
    return
  }
  if (raw >= 1) {
    config.updateIntervalHours = raw
    return
  }
  warn(`"updateIntervalHours" must be 0 (never update) or >= 1; got ${raw}; using the default of 24`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
