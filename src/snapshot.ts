// buildSnapshot: from a validated config plus whatever clones are already on
// disk, compute everything to register — with no network and no git. Pure
// read-only IO (docs/design.md "Startup and updates", step 1).

import { realpathSync, statSync } from "node:fs"
import { resolveInside } from "./paths"
import { redactUrls } from "./redact"
import { findEntry, readMarketplace, type MarketplaceFile } from "./marketplace"
import { resolvePlugin } from "./resolve"
import { collectSkills } from "./skills"
import { collectMcpServers } from "./mcp"
import { collectHooks } from "./hooks"
import type { Config, GitSource, HookRecord, MarketplaceConfig, McpRecord, SkillRecord, Snapshot, SnapshotEnv, Warning } from "./types"

type MarketState =
  | { status: "missing" } // git clone not on disk yet: the caller will clone it in the background
  | { status: "failed" } // unusable: warnings already recorded
  | { status: "ok"; root: string; market: MarketplaceFile }

export function buildSnapshot(config: Config, env: SnapshotEnv): Snapshot {
  const warnings: Warning[] = []
  const skills: SkillRecord[] = []
  const mcp: Record<string, McpRecord> = {}
  const mcpOwners: Record<string, string> = {}
  const hooks: HookRecord[] = []
  const loaded: string[] = []
  const missing: GitSource[] = []

  const missingKeys = new Set<string>()
  const addMissing = (source: GitSource) => {
    const key = `${source.url}|${source.ref ?? ""}|${source.sha ?? ""}`
    if (missingKeys.has(key)) return
    missingKeys.add(key)
    missing.push(source)
  }

  // real SKILL.md path -> plugin key of the first plugin in config order that got it
  const skillOwners = new Map<string, string>()
  // skill ID -> plugin key of the first plugin in config order that got it
  // (kebab can fold `<ns1>-<leaf>` onto `<ns2>`, so even unique namespaces can collide)
  const skillIds = new Map<string, string>()
  // namespace -> plugin key (cross-plugin conflicts are skipped with a warning)
  const usedNamespaces = new Map<string, string>()

  const marketStates = new Map<string, MarketState>()

  for (const toggle of config.plugins) {
    const scope = `plugin:${toggle.key}`
    // URLs in warnings (clone addresses, source paths) never keep credentials.
    const pluginWarn = (message: string) => warnings.push({ scope: redactUrls(scope), message: redactUrls(message) })

    const marketConfig = config.marketplaces.find((m) => m.name === toggle.marketplace)
    if (marketConfig === undefined) {
      pluginWarn(`marketplace "${toggle.marketplace}" is not configured`)
      continue
    }

    let state = marketStates.get(marketConfig.name)
    if (state === undefined) {
      state = loadMarketplace(marketConfig, env, addMissing, (message) =>
        warnings.push({ scope: redactUrls(`marketplace:${marketConfig.name}`), message: redactUrls(message) }),
      )
      marketStates.set(marketConfig.name, state)
      if (state.status === "ok") warnings.push(...state.market.warnings)
    }
    // A git marketplace whose clone is not on disk yet is expected at first
    // startup: the plugin is simply skipped this round, without a warning.
    if (state.status === "missing") continue
    if (state.status === "failed") {
      pluginWarn(`marketplace "${toggle.marketplace}" could not be read; plugin skipped`)
      continue
    }

    const entry = findEntry(state.market.entries, toggle.plugin)
    if (entry === undefined) {
      pluginWarn(`plugin "${toggle.plugin}" is not listed in marketplace "${toggle.marketplace}"`)
      continue
    }

    // The plugin's root directory on disk.
    let pluginRoot: string | undefined
    const source = entry.source
    if (source.kind === "relative") {
      pluginRoot = resolveInside(state.root, source.path)
      if (pluginRoot === undefined) {
        pluginWarn(`source path "${source.path}" does not exist or escapes the marketplace root; plugin skipped`)
        continue
      }
    } else if (source.kind === "git") {
      const clone = env.lookup(source.git)
      if (clone === undefined) {
        // Not fetched yet: not a warning; the background updater will clone it.
        addMissing(source.git)
        continue
      }
      if (source.subdir !== undefined) {
        pluginRoot = resolveInside(clone, source.subdir)
        if (pluginRoot === undefined) {
          pluginWarn(`subdirectory "${source.subdir}" does not exist or escapes the clone of ${source.git.url}; plugin skipped`)
          continue
        }
      } else {
        pluginRoot = safeRealpath(clone)
        if (pluginRoot === undefined) {
          pluginWarn(`the clone of ${source.git.url} is not a usable directory; plugin skipped`)
          continue
        }
      }
    } else if (source.kind === "unsupported") {
      pluginWarn(`source type "${source.type}" is not supported in phase 1; plugin skipped`)
      continue
    } else if (source.kind === "refused") {
      pluginWarn(`command sources are refused: they would run a command from the marketplace on every load; plugin skipped`)
      continue
    } else {
      pluginWarn(`invalid source; plugin skipped`)
      continue
    }

    const resolved = resolvePlugin({
      scope,
      pluginRoot,
      marketplaceRoot: state.root,
      sourceIsMarketplaceRoot: source.kind === "relative" && pluginRoot === state.root,
      entry,
      ...(toggle.namespace !== undefined ? { namespaceOverride: toggle.namespace } : {}),
    })
    warnings.push(...resolved.warnings)
    const plugin = resolved.plugin
    if (plugin === undefined) continue

    if (plugin.unsupported.length > 0) {
      pluginWarn(`uses components phase 1 does not support (ignored): ${plugin.unsupported.join(", ")}`)
    }

    const previous = usedNamespaces.get(plugin.namespace)
    if (previous !== undefined) {
      pluginWarn(`namespace "${plugin.namespace}" is already used by ${previous}; set "namespace" on this plugin in the config to override`)
      continue
    }
    usedNamespaces.set(plugin.namespace, toggle.key)

    // Resolved end to end this round: marketplace on disk, source on disk,
    // no conflict and no error. A plugin still waiting for a clone is not loaded.
    loaded.push(toggle.key)

    const pluginData = env.pluginDataDir(toggle.marketplace, toggle.plugin)
    const skillsResult = collectSkills({
      scope,
      namespace: plugin.namespace,
      skillDirs: plugin.skillDirs,
      pluginRoot,
      pluginData,
    })
    warnings.push(...skillsResult.warnings)
    for (const skill of skillsResult.skills) {
      const owner = skillOwners.get(skill.path)
      if (owner !== undefined) {
        // The first plugin in config order keeps the skill; the rest just log.
        pluginWarn(`skill "${skill.id}" is also provided by ${owner}, which was enabled first; the earlier one is kept`)
        continue
      }
      skillOwners.set(skill.path, toggle.key)
      const idOwner = skillIds.get(skill.id)
      if (idOwner !== undefined) {
        // Different namespaces, but kebab folded the IDs together.
        pluginWarn(`skill ID "${skill.id}" is already provided by ${idOwner}, which is enabled earlier in the config; the skill at ${skill.path} is dropped`)
        continue
      }
      skillIds.set(skill.id, toggle.key)
      skills.push(skill)
    }

    if (toggle.mcp) {
      const mcpResult = collectMcpServers({
        scope,
        namespace: plugin.namespace,
        specs: plugin.mcpSpecs,
        vars: { pluginRoot, pluginData, projectDir: env.projectDir },
        processEnv: env.processEnv,
      })
      warnings.push(...mcpResult.warnings)
      // Within one plugin, later config sources replace earlier server names
      // by design (that happened in collectMcpServers). Across plugins the
      // first in config order wins; a later name that kebab folded onto it is
      // skipped with a warning instead of silently replacing it.
      for (const [name, record] of Object.entries(mcpResult.servers)) {
        if (Object.hasOwn(mcp, name)) {
          pluginWarn(`MCP server name "${name}" is already registered by ${mcpOwners[name]}; this server is skipped`)
          continue
        }
        mcp[name] = record
        mcpOwners[name] = toggle.key
      }
    }

    if (toggle.hooks) {
      const hooksResult = collectHooks({
        scope,
        owner: toggle.key,
        namespace: plugin.namespace,
        ...(plugin.defaultHookFile !== undefined ? { defaultHookFile: plugin.defaultHookFile } : {}),
        hookSpecs: plugin.hookSpecs,
        ...(plugin.entryHookReplace !== undefined ? { entryHookReplace: plugin.entryHookReplace } : {}),
        pluginRoot,
        pluginData,
      })
      warnings.push(...hooksResult.warnings)
      hooks.push(...hooksResult.hooks)
    }
  }

  return { skills, mcp, mcpOwners, loaded, hooks, warnings, missing }
}

function loadMarketplace(
  market: MarketplaceConfig,
  env: SnapshotEnv,
  addMissing: (source: GitSource) => void,
  warn: (message: string) => void,
): MarketState {
  if (market.source.kind === "local") {
    // A local marketplace is used in place; it must exist now, since nothing will ever clone it.
    let root: string
    try {
      root = realpathSync(market.source.path)
      if (!statSync(root).isDirectory()) throw new Error("not a directory")
    } catch {
      warn(`source directory "${market.source.path}" does not exist or is not a directory`)
      return { status: "failed" }
    }
    return { status: "ok", root, market: readMarketplace(market.name, root) }
  }

  const clone = env.lookup(market.source)
  if (clone === undefined) {
    addMissing(market.source)
    return { status: "missing" }
  }
  let root: string
  try {
    root = realpathSync(clone)
    if (!statSync(root).isDirectory()) throw new Error("not a directory")
  } catch {
    warn(`the reported clone of ${market.source.url} is not a usable directory`)
    return { status: "failed" }
  }
  return { status: "ok", root, market: readMarketplace(market.name, root) }
}

function safeRealpath(p: string): string | undefined {
  try {
    const real = realpathSync(p)
    if (!statSync(real).isDirectory()) return undefined
    return real
  } catch {
    return undefined
  }
}
