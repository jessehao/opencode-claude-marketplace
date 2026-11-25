// Reads `<marketplace root>/.claude-plugin/marketplace.json` and classifies
// each entry's source (docs/design.md "Resolving a plugin" table). Never
// throws: unreadable or malformed files produce warnings and an empty entry
// list. Per-plugin "cannot load" warnings for unsupported/refused/invalid
// sources are emitted later, by the snapshot, only for plugins the config
// actually enables; here only structural problems warn.

import { readFileSync } from "node:fs"
import path from "node:path"
import { clipValue, isPlainObject, isValidRef, isValidSha } from "./paths"
import { redactUrls } from "./redact"
import { normalizeGitUrl } from "./config"
import type { GitSource, Warning } from "./types"

export type EntrySource =
  | { kind: "relative"; path: string }
  | { kind: "git"; git: GitSource; subdir?: string }
  | { kind: "unsupported"; type: string } // npm, archive: phase 1 cannot fetch these
  | { kind: "refused"; type: string } // command: would run a command from the marketplace
  | { kind: "invalid" }

export interface MarketEntry {
  /** The entry `name` in marketplace.json: what config plugin keys refer to. */
  name: string
  source: EntrySource
  /** The whole entry object; resolve.ts merges its manifest fields. */
  raw: Record<string, unknown>
}

export interface MarketplaceFile {
  /** false when the file could not be read or parsed at all. */
  ok: boolean
  entries: MarketEntry[]
  warnings: Warning[]
}

/** Read and parse a marketplace.json. Warnings use the `marketplace:<name>` scope. */
export function readMarketplace(marketplaceName: string, root: string): MarketplaceFile {
  const warnings: Warning[] = []
  // Entry names and raw source objects are echoed in warnings; a URL with
  // credentials must never reach the log, so everything goes through redactUrls.
  const warn = (message: string) => warnings.push({ scope: redactUrls(`marketplace:${marketplaceName}`), message: redactUrls(message) })
  const entries: MarketEntry[] = []

  const file = path.join(root, ".claude-plugin", "marketplace.json")
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"))
  } catch (error) {
    warn(`cannot read .claude-plugin/marketplace.json (${errorMessage(error)})`)
    return { ok: false, entries, warnings }
  }
  if (!isPlainObject(parsed)) {
    warn(".claude-plugin/marketplace.json is not a JSON object")
    return { ok: false, entries, warnings }
  }

  const plugins = parsed["plugins"]
  if (!Array.isArray(plugins)) {
    warn('marketplace.json has no "plugins" array')
    return { ok: true, entries, warnings }
  }

  const metadata = parsed["metadata"]
  const pluginRootRaw = isPlainObject(metadata) ? metadata["pluginRoot"] : undefined
  const pluginRoot = typeof pluginRootRaw === "string" && pluginRootRaw.length > 0 ? pluginRootRaw : undefined

  plugins.forEach((raw, index) => {
    if (!isPlainObject(raw)) {
      warn(`plugins[${index}] is not an object; skipped`)
      return
    }
    const name = raw["name"]
    if (typeof name !== "string" || name.length === 0) {
      warn(`plugins[${index}] has no "name"; skipped`)
      return
    }
    const source = classifyEntrySource(raw["source"], pluginRoot)
    if (source.kind === "git" && !checkGitIdentifiers(name, source.git, warn)) {
      // The entry keeps its slot (as an invalid source) so a plugin the config
      // enables still gets its per-plugin "cannot load" warning.
      entries.push({ name, source: { kind: "invalid" }, raw })
      return
    }
    if (source.kind === "invalid") {
      warn(`plugin "${name}" has an invalid source (${JSON.stringify(raw["source"])}); it can never load`)
    }
    entries.push({ name, source, raw })
  })
  return { ok: true, entries, warnings }
}

export function findEntry(entries: MarketEntry[], name: string): MarketEntry | undefined {
  return entries.find((entry) => entry.name === name)
}

function classifyEntrySource(src: unknown, pluginRoot: string | undefined): EntrySource {
  if (typeof src === "string") {
    const p = src.trim()
    if (p.includes("\\")) return { kind: "invalid" }
    if (p.split("/").some((seg) => seg === "..")) return { kind: "invalid" }
    if (p === "." || p === "./") return { kind: "relative", path: "." }
    if (p.startsWith("./")) return { kind: "relative", path: p }
    // A bare name resolves under metadata.pluginRoot (Claude Code rule); without
    // pluginRoot it is invalid because relative sources must start with "./".
    if (pluginRoot !== undefined && p.length > 0 && !p.includes("/")) {
      return { kind: "relative", path: `${pluginRoot.replace(/\/+$/, "")}/${p}` }
    }
    return { kind: "invalid" }
  }
  if (isPlainObject(src)) {
    const type = src["source"]
    if (type === "github") {
      const repo = src["repo"]
      if (typeof repo !== "string") return { kind: "invalid" }
      const url = normalizeGitUrl(`github:${repo}`)
      if (url === undefined) return { kind: "invalid" }
      return { kind: "git", git: gitSource(url, src) }
    }
    if (type === "url") {
      const urlRaw = src["url"]
      if (typeof urlRaw !== "string") return { kind: "invalid" }
      const url = normalizeGitUrl(urlRaw)
      if (url === undefined) return { kind: "invalid" }
      return { kind: "git", git: gitSource(url, src) }
    }
    if (type === "git-subdir") {
      const urlRaw = src["url"]
      const sub = src["path"]
      if (typeof urlRaw !== "string" || typeof sub !== "string" || sub.length === 0) return { kind: "invalid" }
      // git-subdir accepts the owner/repo GitHub shorthand.
      const url = normalizeGitUrl(urlRaw, { allowShorthand: true })
      if (url === undefined) return { kind: "invalid" }
      if (path.isAbsolute(sub) || sub.split("/").some((seg) => seg === "..") || sub.includes("\\")) {
        return { kind: "invalid" }
      }
      return { kind: "git", git: gitSource(url, src), subdir: sub }
    }
    if (type === "npm" || type === "archive") return { kind: "unsupported", type }
    if (type === "command") return { kind: "refused", type }
    return { kind: "invalid" }
  }
  return { kind: "invalid" }
}

function gitSource(url: string, obj: Record<string, unknown>): GitSource {
  const git: GitSource = { kind: "git", url }
  const ref = obj["ref"]
  const sha = obj["sha"]
  if (typeof ref === "string" && ref.length > 0) git.ref = ref
  if (typeof sha === "string" && sha.length > 0) git.sha = sha
  return git
}

/**
 * A marketplace's `sha`/`ref` reach git as arguments (a fetch target, a
 * `--branch` value), so a hostile value such as `--upload-pack=<command>` must
 * be refused here, before anything is cloned. Warns (clipped to 40 chars) and
 * returns false; the entry is then unusable.
 */
function checkGitIdentifiers(pluginName: string, git: GitSource, warn: (m: string) => void): boolean {
  if (git.sha !== undefined && !isValidSha(git.sha)) {
    warn(`plugin "${pluginName}": invalid "sha" "${clipValue(git.sha)}" (expected 7-64 hex characters); the plugin can never load`)
    return false
  }
  if (git.ref !== undefined && !isValidRef(git.ref)) {
    warn(`plugin "${pluginName}": invalid "ref" "${clipValue(git.ref)}" (letters, digits, ".", "_", "-" and "/" only; must not start with "-", contain "..", or start or end with "/"); the plugin can never load`)
    return false
  }
  return true
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
