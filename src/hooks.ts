// Hook resolution (docs/contributing/hooks-design.md "Resolving hooks"):
// the sources a plugin declares become HookRecords, with one warning per
// plugin for the events, handler types and fields phase 2 does not run.
// Never throws; a bad source warns and is skipped.

import { readFileSync } from "node:fs"
import { clipValue, isPlainObject } from "./paths"
import { redactUrls } from "./redact"
import { matchesMatcher } from "./hook-match"
import type { HookSpec } from "./resolve"
import type { HookEvent, HookRecord, Warning } from "./types"

export interface HooksInput {
  /** Warning scope for the owning plugin, e.g. `plugin:writer@my-market`. */
  scope: string
  /** The plugin's config key, `<plugin>@<marketplace>`: every record's owner. */
  owner: string
  /** The plugin's namespace (as for skill IDs and MCP names). */
  namespace: string
  /** Real path of `<root>/hooks/hooks.json` when the default location exists. */
  defaultHookFile?: string
  /** Manifest hook config sources, in merge order (files use the "hooks" wrapper). */
  hookSpecs: HookSpec[]
  /**
   * The marketplace entry's inline hooks when the plugin has its own plugin.json:
   * its matchers for an event replace the manifest's for that event.
   */
  entryHookReplace?: Record<string, unknown>
  /** Real path of the plugin root, for `${CLAUDE_PLUGIN_ROOT}` at run time. */
  pluginRoot: string
  /** Plugin data directory, for `${CLAUDE_PLUGIN_DATA}` at run time. */
  pluginData: string
}

export interface HooksResult {
  hooks: HookRecord[]
  warnings: Warning[]
}

/** The events phase 2 runs. Everything else gets one warning naming them. */
const SUPPORTED_EVENTS: readonly HookEvent[] = ["PreToolUse", "PostToolUse", "SessionStart", "UserPromptSubmit"]

/** Claude Code's defaults: 600 for command hooks, 30 on UserPromptSubmit. */
const DEFAULT_TIMEOUT: Record<HookEvent, number> = {
  PreToolUse: 600,
  PostToolUse: 600,
  SessionStart: 600,
  UserPromptSubmit: 30,
}

export function collectHooks(input: HooksInput): HooksResult {
  const warnings: Warning[] = []
  // Hook commands and matcher strings come from marketplace files; URLs (which
  // may carry credentials) never reach the log unredacted.
  const warn = (message: string) => warnings.push({ scope: redactUrls(input.scope), message: redactUrls(message) })

  // Unsupported things, one warning per plugin listing them (like phase 1's
  // "components phase 1 does not support" warning).
  const unsupportedEvents = new Set<string>()
  const unsupportedTypes = new Set<string>()
  const unsupportedFields = new Set<string>()
  const deadSessionStartMatchers = new Set<string>()

  // Groups per event, split by origin so the entry can replace the manifest's.
  const defaultGroups = new Map<HookEvent, unknown[]>()
  const manifestGroups = new Map<HookEvent, unknown[]>()
  const overrideGroups = new Map<HookEvent, unknown[]>()
  // First-seen event order, so records follow file order.
  const eventOrder: HookEvent[] = []

  if (input.defaultHookFile !== undefined) {
    readGroups(input.defaultHookFile, defaultGroups, eventOrder, unsupportedEvents, warn)
  }
  for (const spec of input.hookSpecs) {
    if ("file" in spec) {
      readGroups(spec.file, manifestGroups, eventOrder, unsupportedEvents, warn)
    } else {
      collectEventMap(spec.inline, "hooks config", manifestGroups, eventOrder, unsupportedEvents, warn)
    }
  }
  if (input.entryHookReplace !== undefined) {
    collectEventMap(input.entryHookReplace, "hooks config", overrideGroups, eventOrder, unsupportedEvents, warn)
  }

  const hooks: HookRecord[] = []
  for (const event of eventOrder) {
    // The entry's matchers for an event replace the manifest's for that event;
    // events only the manifest declares keep theirs (Claude Code rule).
    const overridden = input.entryHookReplace !== undefined && overrideGroups.has(event)
    const origin = overridden ? (overrideGroups.get(event) ?? []) : (manifestGroups.get(event) ?? [])
    const groups = [...(defaultGroups.get(event) ?? []), ...origin]
    for (const group of groups) {
      for (const record of collectGroup(event, group, input, unsupportedTypes, unsupportedFields, deadSessionStartMatchers, warn)) {
        hooks.push(record)
      }
    }
  }

  if (unsupportedEvents.size > 0) {
    warn(`hooks declare events phase 2 does not run (ignored): ${[...unsupportedEvents].join(", ")}`)
  }
  if (unsupportedTypes.size > 0) {
    warn(`hooks declare handler types phase 2 does not run (ignored): ${[...unsupportedTypes].join(", ")}`)
  }
  if (unsupportedFields.size > 0) {
    warn(`hooks use fields phase 2 ignores: ${[...unsupportedFields].join(", ")}`)
  }
  if (deadSessionStartMatchers.size > 0) {
    warn(`SessionStart matchers that can never run in OpenCode (only "startup" happens): ${[...deadSessionStartMatchers].join(", ")}`)
  }

  return { hooks, warnings }
}

/**
 * Describe how a plugin's hooks changed between two snapshots, for one warning
 * at the plugin entry (as the MCP change warning does). Records are compared
 * per owner, whole: a key (event, matcher, `if`, command, args) that appears on
 * one side only is added or removed; a shared key whose record differs in any
 * other field is changed.
 */
export function diffHooks(prev: HookRecord[], next: HookRecord[]): string[] {
  const lines: string[] = []
  const owners = new Set<string>([...prev.map((h) => h.owner), ...next.map((h) => h.owner)])
  for (const owner of owners) {
    const prevRecords = prev.filter((h) => h.owner === owner)
    const nextRecords = next.filter((h) => h.owner === owner)
    const prevKeys = new Set(prevRecords.map(hookKey))
    const nextKeys = new Set(nextRecords.map(hookKey))
    for (const record of prevRecords) {
      if (!nextKeys.has(hookKey(record))) lines.push(`hooks removed for ${owner}: ${describeRecord(record)}`)
    }
    for (const record of nextRecords) {
      if (!prevKeys.has(hookKey(record))) lines.push(`hooks added for ${owner}: ${describeRecord(record)}`)
    }
    for (const record of nextRecords) {
      const before = prevRecords.find((h) => hookKey(h) === hookKey(record))
      if (before === undefined) continue
      const changes: string[] = []
      if (before.timeoutSec !== record.timeoutSec) changes.push(`timeoutSec ${before.timeoutSec} -> ${record.timeoutSec}`)
      if (before.async !== record.async) changes.push(`async ${before.async} -> ${record.async}`)
      if (before.onFailure !== record.onFailure) changes.push(`onFailure "${before.onFailure}" -> "${record.onFailure}"`)
      if (before.pluginRoot !== record.pluginRoot) changes.push(`pluginRoot changed`)
      if (before.pluginData !== record.pluginData) changes.push(`pluginData changed`)
      if (before.namespace !== record.namespace) changes.push(`namespace "${before.namespace}" -> "${record.namespace}"`)
      if (changes.length > 0) lines.push(`hooks changed for ${owner}: ${describeRecord(record)} (${changes.join(", ")})`)
    }
  }
  return lines
}

function hookKey(record: HookRecord): string {
  return JSON.stringify([record.event, record.matcher ?? "", record.if ?? "", record.command, record.args ?? null])
}

function describeRecord(record: HookRecord): string {
  const matcher = record.matcher !== undefined ? ` matcher "${clipValue(record.matcher)}"` : ""
  const rule = record.if !== undefined ? ` if "${clipValue(record.if)}"` : ""
  return `${record.event}${matcher}${rule} command "${clipValue(record.command)}"`
}

// --- source parsing ----------------------------------------------------------

/**
 * One hooks file: the event map wrapped in a top-level "hooks" key (the shape
 * hooks/hooks.json uses; a file holding the bare event map does not load, as in
 * Claude Code). Bad JSON or a bad shape warns and skips the whole source.
 */
function readGroups(
  file: string,
  groups: Map<HookEvent, unknown[]>,
  eventOrder: HookEvent[],
  unsupportedEvents: Set<string>,
  warn: (message: string) => void,
): void {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"))
  } catch (error) {
    warn(`cannot read hooks config ${file} (${errorMessage(error)}); skipped`)
    return
  }
  if (!isPlainObject(parsed)) {
    warn(`hooks config ${file} is not a JSON object; skipped`)
    return
  }
  const eventMap = parsed["hooks"]
  if (!isPlainObject(eventMap)) {
    warn(`hooks file ${file} must wrap its event map in a top-level "hooks" object; skipped`)
    return
  }
  collectEventMap(eventMap, `hooks file ${file}`, groups, eventOrder, unsupportedEvents, warn)
}

/**
 * One event map (an inline hooks object is the map itself). Groups append per
 * event, in merge order; supported events without an array value warn and are
 * skipped; other event names go to the unsupported-events warning.
 */
function collectEventMap(
  eventMap: Record<string, unknown>,
  label: string,
  groups: Map<HookEvent, unknown[]>,
  eventOrder: HookEvent[],
  unsupportedEvents: Set<string>,
  warn: (message: string) => void,
): void {
  for (const [event, value] of Object.entries(eventMap)) {
    if (!SUPPORTED_EVENTS.includes(event as HookEvent)) {
      unsupportedEvents.add(event)
      continue
    }
    const supported = event as HookEvent
    if (!Array.isArray(value)) {
      warn(`${label}: "${supported}" must be an array of matcher groups; ignored`)
      continue
    }
    if (!groups.has(supported)) groups.set(supported, [])
    // One entry per event, whichever source saw it first (records follow file order).
    if (!eventOrder.includes(supported)) eventOrder.push(supported)
    groups.get(supported)?.push(...value)
  }
}

// --- group and handler parsing ----------------------------------------------

function collectGroup(
  event: HookEvent,
  group: unknown,
  input: HooksInput,
  unsupportedTypes: Set<string>,
  unsupportedFields: Set<string>,
  deadSessionStartMatchers: Set<string>,
  warn: (message: string) => void,
): HookRecord[] {
  if (!isPlainObject(group)) {
    warn(`${event} matcher group must be an object; skipped`)
    return []
  }
  let matcher: string | undefined
  const rawMatcher = group["matcher"]
  if (rawMatcher !== undefined) {
    if (typeof rawMatcher === "string") matcher = rawMatcher
    else warn(`${event} matcher group: "matcher" must be a string; treating it as absent`)
  }
  if (event === "SessionStart" && matcher !== undefined && !matchesMatcher(matcher, "startup")) {
    // OpenCode only produces source "startup"; resume/clear/compact never happen.
    deadSessionStartMatchers.add(matcher)
  }
  const rawHandlers = group["hooks"]
  if (!Array.isArray(rawHandlers)) {
    warn(`${event} matcher group: "hooks" must be an array; group skipped`)
    return []
  }
  const records: HookRecord[] = []
  for (const handler of rawHandlers) {
    const record = collectHandler(event, matcher, handler, input, unsupportedTypes, unsupportedFields, warn)
    if (record !== undefined) records.push(record)
  }
  return records
}

function collectHandler(
  event: HookEvent,
  matcher: string | undefined,
  handler: unknown,
  input: HooksInput,
  unsupportedTypes: Set<string>,
  unsupportedFields: Set<string>,
  warn: (message: string) => void,
): HookRecord | undefined {
  const where = `${event}${matcher !== undefined ? ` matcher "${clipValue(matcher)}"` : ""}`
  if (!isPlainObject(handler)) {
    warn(`${where}: hook handler must be an object; skipped`)
    return undefined
  }
  const type = handler["type"]
  if (type === "http" || type === "mcp_tool" || type === "prompt" || type === "agent") {
    unsupportedTypes.add(type)
    return undefined
  }
  if (type !== "command") {
    unsupportedTypes.add(typeof type === "string" ? `"${type}"` : "missing")
    return undefined
  }

  // Fields phase 2 does not honour: collected for one warning per plugin.
  if (handler["asyncRewake"] === true) unsupportedFields.add("asyncRewake")
  if (handler["once"] === true) unsupportedFields.add("once")
  const shell = handler["shell"]
  if (typeof shell === "string" && shell !== "bash") unsupportedFields.add(`shell: ${JSON.stringify(shell)}`)

  const command = handler["command"]
  if (typeof command !== "string" || command.length === 0) {
    warn(`${where}: command hook has no "command"; handler skipped`)
    return undefined
  }
  if (command.includes("${user_config.")) {
    warn(`${where}: "command" references \${user_config.*}, which phase 2 cannot resolve; handler skipped`)
    return undefined
  }

  let args: string[] | undefined
  const rawArgs = handler["args"]
  if (rawArgs !== undefined) {
    if (!Array.isArray(rawArgs) || !rawArgs.every((a) => typeof a === "string")) {
      warn(`${where}: "args" must be an array of strings; handler skipped`)
      return undefined
    }
    if ((rawArgs as unknown[]).some((a) => (a as string).includes("${user_config."))) {
      warn(`${where}: "args" reference \${user_config.*}, which phase 2 cannot resolve; handler skipped`)
      return undefined
    }
    args = rawArgs as string[]
  }

  let timeoutSec = DEFAULT_TIMEOUT[event]
  const rawTimeout = handler["timeout"]
  if (rawTimeout !== undefined) {
    if (typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout >= 0) timeoutSec = rawTimeout
    else warn(`${where}: "timeout" must be a non-negative number; using the default of ${timeoutSec}`)
  }

  let async = false
  const rawAsync = handler["async"]
  if (rawAsync !== undefined) {
    if (typeof rawAsync === "boolean") async = rawAsync
    else warn(`${where}: "async" must be a boolean; treating it as false`)
  }

  let onFailure: "continue" | "block" = "continue"
  const rawOnFailure = handler["onFailure"]
  if (rawOnFailure !== undefined) {
    if (rawOnFailure === "block") onFailure = "block"
    else if (rawOnFailure !== "continue") {
      warn(`${where}: "onFailure" must be "continue" or "block"; treating it as "continue"`)
    }
  }

  let rule: string | undefined
  const rawIf = handler["if"]
  if (rawIf !== undefined) {
    if (typeof rawIf === "string") rule = rawIf
    else warn(`${where}: "if" must be a string; treating it as absent`)
  }

  return {
    owner: input.owner,
    namespace: input.namespace,
    event,
    ...(matcher !== undefined ? { matcher } : {}),
    ...(rule !== undefined ? { if: rule } : {}),
    command,
    ...(args !== undefined ? { args } : {}),
    timeoutSec,
    async,
    onFailure,
    pluginRoot: input.pluginRoot,
    pluginData: input.pluginData,
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
