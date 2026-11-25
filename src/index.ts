// Plugin entry point (docs/design.md "Startup and updates"): build a snapshot
// from the clones already on disk, register it through the skill and MCP
// transforms, then sync git in the background and reload when something
// changed. Nothing here waits for the network during startup and nothing
// throws into OpenCode.

import { Plugin } from "@opencode/plugin"
import { mkdirSync } from "node:fs"
import path from "node:path"
import { parseConfig } from "./config.ts"
import { createRepoCache } from "./git.ts"
import { dataRoot } from "./paths.ts"
import { buildSnapshot } from "./snapshot.ts"
import type {
  Config,
  GitSource,
  McpRecord,
  SkillRecord,
  Snapshot,
  SnapshotEnv,
  Warning,
} from "./types.ts"

const LOG_PREFIX = "[claude-marketplace]"
const HOUR_MS = 3_600_000
/** How many times the background sync follows `snapshot.missing` (external plugin sources). */
const MAX_SYNC_ROUNDS = 3

// --- warnings ---------------------------------------------------------------

/** Warning lines already printed in this process, so a reload loop logs once. */
const printedWarnings = new Set<string>()

/** Test hook: forget which warning lines were printed. */
export function resetWarningDedupeForTests(): void {
  printedWarnings.clear()
}

function warn(warning: Warning): void {
  const line = `${LOG_PREFIX} ${warning.scope}: ${warning.message}`
  if (printedWarnings.has(line)) return
  printedWarnings.add(line)
  console.warn(line)
}

function warnAll(warnings: readonly Warning[]): void {
  for (const warning of warnings) warn(warning)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// --- shared caches ----------------------------------------------------------

// One OpenCode process may call setup once per location. `createRepoCache`'s
// in-process coalescing is per instance, so share one instance per data root.
const repoCaches = new Map<string, ReturnType<typeof createRepoCache>>()

function repoCacheFor(root: string): ReturnType<typeof createRepoCache> {
  let cache = repoCaches.get(root)
  if (cache === undefined) {
    cache = createRepoCache({ root })
    repoCaches.set(root, cache)
  }
  return cache
}

// --- snapshot plumbing ------------------------------------------------------

/** Stable JSON for comparing two snapshots regardless of object key order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

function sameContent(a: Snapshot, b: Snapshot): boolean {
  return canonical(a.skills) === canonical(b.skills) && canonical(a.mcp) === canonical(b.mcp)
}

function emptySnapshot(): Snapshot {
  return { skills: [], mcp: {}, mcpOwners: {}, loaded: [], warnings: [], missing: [] }
}

function missingKey(sources: readonly GitSource[]): string {
  return sources
    .map((source) => `${source.url}|${source.ref ?? ""}|${source.sha ?? ""}`)
    .sort()
    .join("\n")
}

/** Human-readable list of MCP names that were added, removed or changed. */
function mcpChanges(previous: Snapshot, next: Snapshot): string[] {
  const parts: string[] = []
  const previousNames = new Set(Object.keys(previous.mcp))
  const nextNames = new Set(Object.keys(next.mcp))
  const added = [...nextNames].filter((name) => !previousNames.has(name)).sort()
  const removed = [...previousNames].filter((name) => !nextNames.has(name)).sort()
  const changed = [...nextNames]
    .filter((name) => previousNames.has(name) && canonical(next.mcp[name]) !== canonical(previous.mcp[name]))
    .sort()
  if (added.length > 0) parts.push(`added ${added.join(", ")}`)
  if (removed.length > 0) parts.push(`removed ${removed.join(", ")}`)
  if (changed.length > 0) parts.push(`changed ${changed.join(", ")}`)
  return parts
}

// The skill/MCP editor surface used here. `@opencode/plugin` brands the ID and
// path strings; runtime values are plain strings (proven by the spike), so this
// structural view keeps the casts in one place.
interface SkillEditorLike {
  add(skill: SkillRecord): void
}

interface McpEditorLike {
  set(name: string, config: McpRecord): void
}

// --- plugin -----------------------------------------------------------------

export default Plugin.define({
  id: "claude-marketplace",
  async setup(ctx) {
    let stopped = false
    let timer: ReturnType<typeof setInterval> | undefined
    let running: Promise<void> | undefined

    const cleanup = () => {
      stopped = true
      if (timer !== undefined) {
        clearInterval(timer)
        timer = undefined
      }
    }

    try {
      const parsed = parseConfig(ctx.options)
      warnAll(parsed.warnings)
      const config = parsed.config

      const root = dataRoot(process.env)
      const cache = repoCacheFor(root)
      const pluginDataDir = (marketplace: string, plugin: string) =>
        path.join(root, "plugin-data", `${marketplace}--${plugin}`)

      const env: SnapshotEnv = {
        lookup: (source: GitSource) => cache.lookup(source),
        pluginDataDir,
        projectDir: ctx.location.project?.directory ?? ctx.location.directory,
        processEnv: process.env,
      }

      // ${CLAUDE_PLUGIN_DATA} must exist before a plugin's skill/MCP content
      // substitutes it, as in Claude Code.
      for (const toggle of config.plugins) {
        const dir = pluginDataDir(toggle.marketplace, toggle.plugin)
        try {
          mkdirSync(dir, { recursive: true })
        } catch (error) {
          warn({
            scope: `plugin:${toggle.key}`,
            message: `cannot create the plugin data directory ${dir}: ${errorMessage(error)}`,
          })
        }
      }

      let current = safeBuildSnapshot(config, env)
      warnAll(current.warnings)

      // Transform callbacks replay on every reload onto a fresh value (OpenCode
      // plugin docs, "Registrations"): they must be synchronous, free of IO, and
      // only copy from `current`. A skill or server dropped from `current` is
      // simply not added again; never call remove(), which would also delete a
      // same-named entry that came from another source.
      const safeTransform = async (register: () => Promise<unknown>, label: string): Promise<void> => {
        try {
          await register()
        } catch (error) {
          warn({ scope: "runtime", message: `${label} registration failed: ${errorMessage(error)}` })
        }
      }

      await safeTransform(
        () =>
          ctx.skill.transform((editor) => {
            const target = editor as unknown as SkillEditorLike
            for (const skill of current.skills) target.add(skill)
          }),
        "skill",
      )

      await safeTransform(
        () =>
          ctx.mcp.transform((editor) => {
            const target = editor as unknown as McpEditorLike
            for (const [name, server] of Object.entries(current.mcp)) target.set(name, server)
          }),
        "mcp",
      )

      const reload = async (): Promise<void> => {
        if (stopped) return
        try {
          await ctx.skill.reload()
        } catch (error) {
          warn({ scope: "runtime", message: `skill reload failed: ${errorMessage(error)}` })
        }
        if (stopped) return
        try {
          await ctx.mcp.reload()
        } catch (error) {
          warn({ scope: "runtime", message: `mcp reload failed: ${errorMessage(error)}` })
        }
      }

      /** Publish a new snapshot, warning about MCP changes outside the first fill. */
      const publish = async (next: Snapshot): Promise<void> => {
        if (stopped) return
        const changed = !sameContent(current, next)
        // On first startup the snapshot is empty (or partial) because clones
        // are still missing; servers appearing after that first clone are
        // expected and are not a change warning.
        if (changed && current.missing.length === 0) {
          const changes = mcpChanges(current, next)
          if (changes.length > 0) {
            warn({
              scope: "mcp",
              message: `MCP servers changed after an update: ${changes.join("; ")}. New commands start automatically; set "updateIntervalHours": 0 to stop automatic updates.`,
            })
          }
        }
        current = next
        if (!changed) return
        if (stopped) return
        await reload()
      }

      const syncAll = async (): Promise<void> => {
        const maxAgeHours = config.updateIntervalHours
        const markets = config.marketplaces
          .map((marketplace) => marketplace.source)
          .filter((source): source is GitSource => source.kind === "git")
        const results = await Promise.all(markets.map((source) => cache.sync(source, { maxAgeHours })))
        for (const result of results) if (result.warning !== undefined) warn(result.warning)
        if (stopped) return

        let snapshot = safeBuildSnapshot(config, env)
        let previousMissing = missingKey(snapshot.missing)

        // External plugin sources (github/url/git-subdir) only become visible
        // after the marketplace itself is cloned, so follow `missing` a few
        // rounds until it stops changing.
        for (let round = 0; round < MAX_SYNC_ROUNDS; round++) {
          if (snapshot.missing.length === 0) break
          const missing = snapshot.missing
          const synced = await Promise.all(missing.map((source) => cache.sync(source, { maxAgeHours })))
          for (const result of synced) if (result.warning !== undefined) warn(result.warning)
          if (stopped) return

          snapshot = safeBuildSnapshot(config, env)
          const nextMissing = missingKey(snapshot.missing)
          if (nextMissing === previousMissing) break
          previousMissing = nextMissing
        }

        warnAll(snapshot.warnings)
        if (stopped) return
        await publish(snapshot)
      }

      const startBackground = (): void => {
        if (stopped || running !== undefined) return
        const task = (async () => {
          try {
            await syncAll()
          } catch (error) {
            warn({ scope: "runtime", message: `background update failed: ${errorMessage(error)}` })
          }
        })()
        running = task
        void task.finally(() => {
          if (running === task) running = undefined
        })
      }

      // Background work starts after registration and is intentionally not
      // awaited: startup must never wait for git or the network.
      startBackground()

      if (config.updateIntervalHours > 0) {
        timer = setInterval(() => startBackground(), HOUR_MS)
        // Do not keep the process alive just for the update timer.
        timer.unref?.()
      }
    } catch (error) {
      warn({ scope: "runtime", message: `setup failed: ${errorMessage(error)}` })
    }

    return cleanup
  },
})

/** buildSnapshot is pure IO and should not throw, but setup must survive it. */
function safeBuildSnapshot(config: Config, env: SnapshotEnv): Snapshot {
  try {
    return buildSnapshot(config, env)
  } catch (error) {
    warn({ scope: "runtime", message: `cannot build the plugin snapshot: ${errorMessage(error)}` })
    return emptySnapshot()
  }
}
