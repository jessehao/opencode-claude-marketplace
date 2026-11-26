// Entry + plugin.json merge (docs/design.md "Resolving a plugin" and the
// Claude Code plugins reference "Marketplace entries and the manifest").
// Produces the plugin's namespace, skill directories, MCP config sources and
// the list of components phase 1 does not support. Filesystem reads only.

import { existsSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { clipValue, isPlainObject, kebab, resolveInside } from "./paths"
import { redactUrls } from "./redact"
import type { MarketEntry } from "./marketplace"
import type { Warning } from "./types"

/** One MCP server-map source, in merge order. Files are already resolved and containment-checked. */
export type McpSpec = { file: string } | { inline: Record<string, unknown> }

/**
 * One hooks config source, in merge order (the plugins reference "hooks" key:
 * a `.json` file path or an inline event map). Files are already resolved and
 * containment-checked.
 */
export type HookSpec = { file: string } | { inline: Record<string, unknown> }

export interface ResolvedPlugin {
  /** Kebab-cased namespace for skill IDs and MCP server names. */
  namespace: string
  /** Directories to scan for skills, in order. */
  skillDirs: string[]
  /** MCP config sources in merge order (later server names replace earlier). */
  mcpSpecs: McpSpec[]
  /** Hooks config sources declared by the manifest (or the entry when it is the manifest), in merge order. */
  hookSpecs: HookSpec[]
  /** Real path of `<root>/hooks/hooks.json` when the default location exists. */
  defaultHookFile?: string
  /**
   * The marketplace entry's inline hooks when the plugin has its own plugin.json:
   * its matchers for an event replace the manifest's for that event (Claude Code
   * plugins reference, "How entry fields combine with plugin.json").
   */
  entryHookReplace?: Record<string, unknown>
  /** Components present in this plugin that phase 1 ignores. */
  unsupported: string[]
}

export interface ResolveInput {
  /** Warning scope for this plugin, e.g. `plugin:writer@my-market`. */
  scope: string
  /** Real path of the plugin root. */
  pluginRoot: string
  /** Real path of the marketplace root (for diagnostics only). */
  marketplaceRoot: string
  /** The entry's source resolved to the marketplace root itself ("." / "./"). */
  sourceIsMarketplaceRoot: boolean
  entry: MarketEntry
  /** User override from the config's plugin object form. */
  namespaceOverride?: string
}

export interface ResolveResult {
  /** undefined when the plugin must be skipped (conflict, broken plugin.json). */
  plugin?: ResolvedPlugin
  warnings: Warning[]
}

/** Component keys that make a `strict: false` entry conflict with a plugin.json. */
const STRICT_CONFLICT_KEYS = ["commands", "agents", "skills", "hooks", "outputStyles", "themes"]

/** Manifest/entry keys of components phase 1 does not load, with the label used in warnings. */
const UNSUPPORTED_KEYS: Array<[string, string]> = [
  ["commands", "commands"],
  ["agents", "agents"],
  ["lspServers", "lspServers"],
  ["outputStyles", "outputStyles"],
  ["workflows", "workflows"],
  ["themes", "themes"],
  ["monitors", "monitors"],
  ["channels", "channels"],
  ["userConfig", "userConfig"],
  ["dependencies", "dependencies"],
]

export function resolvePlugin(input: ResolveInput): ResolveResult {
  const warnings: Warning[] = []
  // Manifest/entry names are arbitrary strings echoed in warnings; URLs (which
  // may carry credentials) never reach the log unredacted.
  const warn = (message: string) => warnings.push({ scope: redactUrls(input.scope), message: redactUrls(message) })
  const entry = input.entry.raw

  // The manifest: <root>/.claude-plugin/plugin.json. A broken manifest means a
  // broken plugin, so the plugin is skipped (as in Claude Code, which fails to load it).
  const manifestPath = path.join(input.pluginRoot, ".claude-plugin", "plugin.json")
  let manifest: Record<string, unknown> | undefined
  if (existsSync(manifestPath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"))
      if (!isPlainObject(parsed)) throw new Error("not a JSON object")
      manifest = parsed
    } catch (error) {
      warn(`plugin.json is not valid JSON (${errorMessage(error)}); plugin skipped`)
      return { plugin: undefined, warnings }
    }
  }

  // strict: false + component keys in the entry while plugin.json exists: conflict.
  if (manifest !== undefined && entry["strict"] === false) {
    const conflicting = STRICT_CONFLICT_KEYS.filter((key) => entry[key] !== undefined)
    if (conflicting.length > 0) {
      warn(`plugin.json exists and the entry sets strict: false with component keys (${conflicting.join(", ")}); conflicting manifests, plugin skipped`)
      return { plugin: undefined, warnings }
    }
  }

  // Namespace: the user's override, else the manifest name, else the entry
  // name (Claude Code namespaces components under the manifest name; config
  // keys use the entry name) — the first that survives kebab normalization.
  // A name that is all non-ASCII ("写作助手") normalizes to "", which would
  // strip the prefix from every skill ID and MCP name, so it is never used.
  const manifestName = typeof manifest?.["name"] === "string" ? (manifest["name"] as string) : undefined
  const entryName = input.entry.name
  if (manifestName !== undefined && manifestName !== entryName) {
    warn(`entry name "${entryName}" differs from plugin.json name "${manifestName}"; using "${manifestName}" as the namespace (config keys still use the entry name)`)
  }
  const candidates: Array<[string, string]> = []
  if (input.namespaceOverride !== undefined) candidates.push(['the configured "namespace"', input.namespaceOverride])
  if (manifestName !== undefined) candidates.push(["the plugin.json name", manifestName])
  candidates.push(["the entry name", entryName])
  let namespace: string | undefined
  for (const [, value] of candidates) {
    const normalized = kebab(value)
    if (normalized.length > 0) {
      namespace = normalized
      break
    }
  }
  if (namespace === undefined) {
    warn(`no usable namespace: ${candidates.map(([label]) => label).join(", ")} all normalize to an empty string; plugin skipped`)
    return { plugin: undefined, warnings }
  }

  // Skill directories, in order. Exception (as in Claude Code): when the entry's
  // source is the marketplace root and it lists skills, only those load.
  const skillDirs: string[] = []
  const entrySkills = entry["skills"]
  const manifestSkills = manifest?.["skills"]
  if (input.sourceIsMarketplaceRoot && hasPaths(entrySkills)) {
    addSkillPaths(entrySkills, "entry", skillDirs, input, warn)
    addSkillPaths(manifestSkills, "plugin.json", skillDirs, input, warn)
  } else if (
    // Single-skill plugin (Claude Code plugins reference, "Standard layout"): SKILL.md
    // at the plugin root, no skills/ directory and no skills key anywhere.
    entrySkills === undefined &&
    manifestSkills === undefined &&
    !isDirectory(path.join(input.pluginRoot, "skills")) &&
    existsSync(path.join(input.pluginRoot, "SKILL.md"))
  ) {
    skillDirs.push(input.pluginRoot)
  } else {
    skillDirs.push(path.join(input.pluginRoot, "skills"))
    addSkillPaths(manifestSkills, "plugin.json", skillDirs, input, warn)
    // Entry skills apply when the entry is the manifest (no plugin.json) or
    // when strict merges them in; the strict:false conflict was handled above.
    addSkillPaths(entrySkills, "entry", skillDirs, input, warn)
  }

  // MCP config sources in merge order: .mcp.json, then plugin.json. When the
  // plugin has its own plugin.json, the entry's mcpServers do not apply (as in
  // Claude Code: only commands/agents/skills/outputStyles/themes merge in);
  // without a plugin.json the entry is the manifest and its mcpServers count.
  const mcpSpecs: McpSpec[] = []
  if (existsSync(path.join(input.pluginRoot, ".mcp.json"))) {
    const real = resolveInside(input.pluginRoot, ".mcp.json")
    if (real === undefined) warn(".mcp.json could not be resolved inside the plugin root; skipped")
    else mcpSpecs.push({ file: real })
  }
  addMcpSpecs(manifest?.["mcpServers"], "plugin.json mcpServers", mcpSpecs, input, warn)
  if (manifest !== undefined) {
    if (entry["mcpServers"] !== undefined) {
      warn('the marketplace entry declares "mcpServers", which is ignored because the plugin has its own plugin.json; declare them in plugin.json')
    }
  } else {
    addMcpSpecs(entry["mcpServers"], "marketplace entry mcpServers", mcpSpecs, input, warn)
  }

  // Hooks (phase 2). Sources as in Claude Code ("How each key combines with its
  // default location", "Marketplace entries and the manifest"): the default
  // hooks/hooks.json merges with what the manifest declares; an entry's hooks
  // load only in the inline object form — when the entry is the manifest they
  // are one more source, and with a plugin.json they replace the manifest's
  // matchers per event. Paths resolve inside the plugin root.
  const hookSpecs: HookSpec[] = []
  let defaultHookFile: string | undefined
  if (existsSync(path.join(input.pluginRoot, "hooks", "hooks.json"))) {
    const real = resolveInside(input.pluginRoot, "hooks/hooks.json")
    if (real === undefined) warn("hooks/hooks.json could not be resolved inside the plugin root; skipped")
    else defaultHookFile = real
  }
  addHookSpecs(manifest?.["hooks"], "plugin.json hooks", hookSpecs, input, warn)
  let entryHookReplace: Record<string, unknown> | undefined
  if (manifest !== undefined) {
    const entryHooks = entry["hooks"]
    if (entryHooks !== undefined) {
      if (isPlainObject(entryHooks)) entryHookReplace = entryHooks
      else warn('the marketplace entry declares "hooks" outside the inline object form, which marketplace entries do not support; ignored')
    }
  } else if (entry["hooks"] !== undefined) {
    // No plugin.json: the entry is the manifest, so its inline hooks count as
    // a manifest source (Claude Code: "Entry hooks loads only in the inline
    // object form"; a path or array there is "not yet supported").
    const entryHooks = entry["hooks"]
    if (isPlainObject(entryHooks)) hookSpecs.push({ inline: entryHooks })
    else warn('the marketplace entry declares "hooks" outside the inline object form, which marketplace entries do not support; ignored')
  }

  return {
    plugin: {
      namespace,
      skillDirs,
      mcpSpecs,
      hookSpecs,
      ...(defaultHookFile !== undefined ? { defaultHookFile } : {}),
      ...(entryHookReplace !== undefined ? { entryHookReplace } : {}),
      unsupported: detectUnsupported(input.pluginRoot, manifest, entry),
    },
    warnings,
  }
}

function hasPaths(value: unknown): boolean {
  return typeof value === "string" || Array.isArray(value)
}

/** A `skills` value is a path or an array of paths; each resolves inside the plugin root. */
function addSkillPaths(
  value: unknown,
  label: string,
  dirs: string[],
  input: ResolveInput,
  warn: (m: string) => void,
): void {
  if (value === undefined) return
  const items = skillPathList(value)
  if (items === undefined) {
    warn(`${label} "skills" must be a path or an array of paths; ignored`)
    return
  }
  for (const item of items) {
    const real = resolveInside(input.pluginRoot, item)
    if (real === undefined) {
      warn(`${label} skill path "${item}" does not exist or escapes the plugin root; skipped`)
      continue
    }
    dirs.push(real)
  }
}

function skillPathList(value: unknown): string[] | undefined {
  if (typeof value === "string") return [value]
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) return value as string[]
  return undefined
}

/**
 * An `mcpServers` value is a .json file path, an inline map, or an array mixing
 * both (Claude Code rule). `.mcpb`/`.dxt` bundles are unsupported in phase 1.
 */
function addMcpSpecs(
  value: unknown,
  label: string,
  specs: McpSpec[],
  input: ResolveInput,
  warn: (m: string) => void,
): void {
  if (value === undefined) return
  const items = Array.isArray(value) ? value : [value]
  for (const item of items) {
    if (typeof item === "string") {
      if (item.endsWith(".mcpb") || item.endsWith(".dxt")) {
        warn(`${label}: MCP bundle "${item}" is not supported in phase 1; skipped`)
        continue
      }
      if (!item.endsWith(".json")) {
        warn(`${label}: "${item}" is not a .json file; skipped`)
        continue
      }
      const real = resolveInside(input.pluginRoot, item)
      if (real === undefined) {
        warn(`${label}: path "${item}" does not exist or escapes the plugin root; skipped`)
        continue
      }
      specs.push({ file: real })
      continue
    }
    if (isPlainObject(item)) {
      specs.push({ inline: item })
      continue
    }
    warn(`${label}: entries must be .json paths or inline server maps; one entry skipped`)
  }
}

/**
 * A manifest `hooks` value is a .json file path, an inline event map, or an
 * array mixing both (Claude Code rule). Files wrap the event map in a
 * top-level "hooks" key; inline objects are the event map itself.
 */
function addHookSpecs(
  value: unknown,
  label: string,
  specs: HookSpec[],
  input: ResolveInput,
  warn: (m: string) => void,
): void {
  if (value === undefined) return
  const items = Array.isArray(value) ? value : [value]
  for (const item of items) {
    if (typeof item === "string") {
      if (!item.endsWith(".json")) {
        warn(`${label}: "${item}" is not a .json file; skipped`)
        continue
      }
      const real = resolveInside(input.pluginRoot, item)
      if (real === undefined) {
        warn(`${label}: path "${item}" does not exist or escapes the plugin root; skipped`)
        continue
      }
      specs.push({ file: real })
      continue
    }
    if (isPlainObject(item)) {
      specs.push({ inline: item })
      continue
    }
    warn(`${label}: entries must be .json paths or inline hook configs; one entry skipped`)
  }
}

/** Unsupported components: declared in plugin.json or the entry, or present at their default location. */
function detectUnsupported(
  pluginRoot: string,
  manifest: Record<string, unknown> | undefined,
  entry: Record<string, unknown>,
): string[] {
  const found = new Set<string>()
  for (const source of [manifest, entry]) {
    if (source === undefined) continue
    for (const [key, label] of UNSUPPORTED_KEYS) {
      if (source[key] !== undefined) found.add(label)
    }
    const experimental = source["experimental"]
    if (isPlainObject(experimental)) {
      for (const key of ["themes", "monitors", "evals"]) {
        if (experimental[key] !== undefined) found.add(key)
      }
    }
  }
  if (isDirectory(path.join(pluginRoot, "commands"))) found.add("commands")
  if (isDirectory(path.join(pluginRoot, "agents"))) found.add("agents")
  if (existsSync(path.join(pluginRoot, ".lsp.json"))) found.add("lspServers")
  if (isDirectory(path.join(pluginRoot, "output-styles"))) found.add("outputStyles")
  if (isDirectory(path.join(pluginRoot, "workflows"))) found.add("workflows")
  if (isDirectory(path.join(pluginRoot, "themes"))) found.add("themes")
  if (existsSync(path.join(pluginRoot, "monitors", "monitors.json"))) found.add("monitors")
  // Report in the canonical order, so warnings are stable.
  return UNSUPPORTED_KEYS.filter(([, label]) => found.has(label)).map(([, label]) => label)
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
