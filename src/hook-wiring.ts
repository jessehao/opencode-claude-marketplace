// Connects resolved Claude Code hooks to OpenCode's hook surface
// (docs/contributing/hooks-design.md "Event wiring in OpenCode").
//
// All four callbacks are registered once. They read the snapshot through
// `getSnapshot`, so enabling, disabling or updating a plugin needs no
// re-registration. Every callback first checks that the session belongs to the
// location this plugin instance was loaded for, because one OpenCode server can
// load the plugin once per location. Nothing here throws into OpenCode: hook
// failures and ignored requests are logged and the call continues, except a
// UserPromptSubmit block, which rejects the prompt by design.

import path from "node:path"
import { diffHooks } from "./hooks.ts"
import { fromPermissionFallback, matchesIf, matchesMatcher, toClaudeCall, type McpServerNames } from "./hook-match.ts"
import { combineOutcomes, runHooks } from "./hook-runner.ts"
import { kebab } from "./paths.ts"
import type { ClaudeToolCall, HookOutcome, HookRecord, Snapshot } from "./types.ts"

const LOG_PREFIX = "[claude-marketplace]"
/** A PreToolUse record is dropped this long after `execute.before`. */
export const PRE_RECORD_TTL_MS = 10 * 60 * 1_000

// --- the pieces of OpenCode's context this module needs ----------------------

export interface HookWiringContext {
  readonly location: { readonly directory: string }
  readonly session: {
    get(input: { sessionID: string }): Promise<{ location?: { directory?: string } } | undefined>
    hook(
      name: "context" | "prompt",
      callback: (event: any) => void | Promise<void>,
    ): Promise<unknown>
  }
  readonly tool: {
    hook(
      name: "execute.before" | "execute.after",
      callback: (event: any) => void | Promise<void>,
    ): Promise<unknown>
  }
  readonly permission: {
    hook(name: "evaluate", callback: (event: any) => void | Promise<void>): Promise<unknown>
  }
  readonly mcp: {
    list(): Promise<{ data?: ReadonlyArray<{ name?: string }> } | undefined>
  }
}

interface RegistrationLike {
  dispose?: () => Promise<void> | void
}

interface BeforeEvent {
  tool: string
  input: unknown
  sessionID: string
  id: string
  codemode?: boolean
}

interface AfterEvent {
  tool: string
  input: unknown
  sessionID: string
  id: string
  codemode?: boolean
  status: "completed" | "error"
  result?: ToolResultLike
  error?: unknown
}

interface EvaluateEvent {
  sessionID: string
  action: string
  resources: ReadonlyArray<string>
  metadata?: Record<string, unknown>
  source?: { type?: string; id?: string }
  effect?: string
  message?: string
}

interface ContextEvent {
  sessionID: string
  system: Array<{ type: "text"; text: string } & Record<string, unknown>>
  model?: { id?: string; providerID?: string } | string
}

interface PromptEvent {
  sessionID: string
  prompt: { text: string } & Record<string, unknown>
}

interface ToolResultLike {
  content?: string | ReadonlyArray<{ type?: string; text?: string } & Record<string, unknown>>
  output?: unknown
  [key: string]: unknown
}

interface BeforeRecord {
  tool: string
  input: unknown
  sessionID: string
  at: number
}

/** What one hook run adds to a PostToolUse result, with its plugin label. */
interface PostAddition {
  owner: string
  kind: "context" | "problem"
  text: string
}

// --- registration ------------------------------------------------------------

/**
 * Register the four OpenCode hooks. Returns a cleanup that disposes the
 * registrations. A missing hook API is skipped; registration errors are logged,
 * never thrown.
 */
export async function registerHooks(
  ctx: HookWiringContext,
  getSnapshot: () => Snapshot,
  projectDir: string,
): Promise<() => Promise<void>> {
  const registrations: RegistrationLike[] = []
  const logged = new Set<string>()

  const logError = (line: string): void => logOnce(logged, console.error, line)
  const logWarn = (line: string): void => logOnce(logged, console.warn, line)

  // --- session location -----------------------------------------------------

  // Each session is checked once. A session of another location (the same
  // server loads this plugin for every location) is ignored from then on.
  const sessionDirectories = new Map<string, Promise<string | undefined>>()

  const sessionDirectory = (sessionID: string): Promise<string | undefined> => {
    let pending = sessionDirectories.get(sessionID)
    if (pending !== undefined) return pending
    pending = (async () => {
      try {
        if (typeof ctx.session?.get !== "function") return undefined
        const info = await ctx.session.get({ sessionID })
        const directory = info?.location?.directory
        if (typeof directory !== "string" || directory.length === 0) return undefined
        if (!sameDirectory(directory, ctx.location.directory)) return undefined
        return directory
      } catch {
        // Not cached: a transient failure must not switch hooks off for the
        // rest of the session. This call skips the hooks; the next one retries.
        sessionDirectories.delete(sessionID)
        return undefined
      }
    })()
    sessionDirectories.set(sessionID, pending)
    return pending
  }

  // --- snapshot lookups -----------------------------------------------------

  const recordsOf = (event: HookRecord["event"]): HookRecord[] =>
    getSnapshot().hooks.filter((hook) => hook.event === event)

  const preRecords = (): HookRecord[] => recordsOf("PreToolUse")
  const postRecords = (): HookRecord[] => recordsOf("PostToolUse")

  const matchingPre = (records: HookRecord[], call: ClaudeToolCall): HookRecord[] =>
    records.filter((hook) => matchesMatcher(hook.matcher, call.tool_name) && matchesIf(hook.if, call))

  const matchingPost = matchingPre

  // --- MCP server names -----------------------------------------------------

  // User servers come from OpenCode; servers this plugin registered are named
  // `plugin_<namespace>_<server>` on Claude's side. The list is fetched once
  // per plugin instance and merged with the current snapshot on every call.
  let listedServers: Promise<string[]> | undefined
  const userServerNames = (): Promise<string[]> => {
    if (listedServers === undefined) {
      listedServers = (async () => {
        try {
          if (typeof ctx.mcp?.list !== "function") return []
          const listing = await ctx.mcp.list()
          return (listing?.data ?? [])
            .map((server) => server.name)
            .filter((name): name is string => typeof name === "string" && name.length > 0)
        } catch {
          // Try again on the next call instead of caching a failed lookup.
          listedServers = undefined
          return []
        }
      })()
    }
    return listedServers
  }

  const mcpServerNames = async (): Promise<McpServerNames> => {
    const snapshot = getSnapshot()
    const map = new Map<string, { claudeName: string }>()
    for (const name of await userServerNames()) map.set(name, { claudeName: name })
    for (const [name, owner] of Object.entries(snapshot.mcpOwners)) {
      map.set(name, { claudeName: pluginServerClaudeName(name, owner, snapshot) })
    }
    return map
  }

  const callContext = async (directory: string) => ({
    directory,
    mcpServers: await mcpServerNames(),
  })

  // --- hook input -----------------------------------------------------------

  const commonInput = (sessionID: string, directory: string, event: string): Record<string, unknown> => ({
    session_id: sessionID,
    cwd: directory,
    permission_mode: "default",
    hook_event_name: event,
  })

  const report = (outcomes: readonly HookOutcome[]): void => {
    for (const outcome of outcomes) {
      if (outcome.failure !== undefined) logError(outcome.failure)
      for (const line of outcome.ignored) logWarn(line)
    }
  }

  /** Never let a wiring bug fail the tool call, prompt or model request. */
  const guarded = (
    label: string,
    callback: (event: any) => Promise<void>,
  ): ((event: any) => Promise<void>) => {
    return async (event) => {
      try {
        await callback(event)
      } catch (error) {
        logError(`[${label}] ${errorMessage(error)}`)
      }
    }
  }

  const run = (records: HookRecord[], input: Record<string, unknown>, directory: string) =>
    runHooks(records, input, { cwd: directory, projectDir })

  // --- PreToolUse -----------------------------------------------------------

  // Call IDs whose PreToolUse hooks already ran; a repeated evaluate is a no-op.
  const ranPre = new Map<string, number>()
  // Raw `execute.before` input by call ID, consumed once by `evaluate`.
  const beforeRecords = new Map<string, BeforeRecord>()

  const prune = (at: number): void => {
    for (const [id, record] of beforeRecords) {
      if (at - record.at > PRE_RECORD_TTL_MS) beforeRecords.delete(id)
    }
    for (const [id, seenAt] of ranPre) {
      if (at - seenAt > PRE_RECORD_TTL_MS) ranPre.delete(id)
    }
  }

  const onBefore = async (event: BeforeEvent): Promise<void> => {
    // Code Mode's wrapper is not a Claude tool; the calls it makes each fire
    // their own execute.before with `codemode: true`.
    if (event.tool === "execute") return
    // One snapshot lookup; a server without PreToolUse hooks spawns nothing.
    if (preRecords().length === 0) return
    if ((await sessionDirectory(event.sessionID)) === undefined) return
    const id = typeof event.id === "string" ? event.id : ""
    if (id === "") return
    const at = Date.now()
    prune(at)
    beforeRecords.set(id, { tool: event.tool, input: event.input, sessionID: event.sessionID, at })
  }

  const onEvaluate = async (event: EvaluateEvent): Promise<void> => {
    if (preRecords().length === 0) return
    const directory = await sessionDirectory(event.sessionID)
    if (directory === undefined) return

    const callID = typeof event.source?.id === "string" ? event.source.id : undefined
    // The Code Mode wrapper itself is not a Claude tool. Its nested calls fire
    // their own evaluate events with their real action names.
    if (event.action === "execute" && (callID === undefined || !beforeRecords.has(callID))) return
    const at = Date.now()
    prune(at)
    if (callID !== undefined) {
      if (ranPre.has(callID)) return
      ranPre.set(callID, at)
    }

    let calls: ClaudeToolCall[]
    if (callID !== undefined && beforeRecords.has(callID)) {
      const record = beforeRecords.get(callID) as BeforeRecord
      beforeRecords.delete(callID)
      if (record.sessionID !== event.sessionID) return
      calls = toClaudeCall(record.tool, record.input, await callContext(directory))
    } else {
      // No execute.before seen (or hooks were enabled in between): map the
      // action name and read the input from the permission event.
      calls = fromPermissionFallback(
        event.action,
        [...(event.resources ?? [])],
        event.metadata,
        directory,
      )
    }
    if (calls.length === 0) return

    const records = preRecords()
    const outcomes: HookOutcome[] = []
    for (const call of calls) {
      const matching = matchingPre(records, call)
      if (matching.length === 0) continue
      const input = {
        ...commonInput(event.sessionID, directory, "PreToolUse"),
        tool_name: call.tool_name,
        tool_input: call.tool_input,
        tool_use_id: callID ?? "",
      }
      outcomes.push(...(await run(matching, input, directory)))
    }
    if (outcomes.length === 0) return

    const combined = combineOutcomes(outcomes)
    report(outcomes)
    // deny > ask > the session's own decision; `allow` never approves a call.
    if (combined.block !== undefined && combined.block !== "") {
      event.effect = "deny"
      event.message = combined.block
    } else if (combined.ask !== undefined && combined.ask !== "" && event.effect !== "deny") {
      event.effect = "ask"
      event.message = combined.ask
    }
  }

  // --- PostToolUse ----------------------------------------------------------

  const onAfter = async (event: AfterEvent): Promise<void> => {
    if (event.status !== "completed") return
    if (event.tool === "execute") return
    if (postRecords().length === 0) return
    const directory = await sessionDirectory(event.sessionID)
    if (directory === undefined) return

    const calls = toClaudeCall(event.tool, event.input, await callContext(directory))
    if (calls.length === 0) return

    const text = resultText(event.result)
    const records = postRecords()
    const additions: PostAddition[] = []
    for (const call of calls) {
      const matching = matchingPost(records, call)
      if (matching.length === 0) continue
      const input = {
        ...commonInput(event.sessionID, directory, "PostToolUse"),
        tool_name: call.tool_name,
        tool_input: call.tool_input,
        tool_use_id: event.id,
        tool_response: toolResponse(call, text),
      }
      // Hooks of one event run in parallel (docs "Running a hook").
      const outcomes = await run(matching, input, directory)
      for (let index = 0; index < matching.length; index++) {
        const hook = matching[index]
        const outcome = outcomes[index]
        if (hook === undefined || outcome === undefined) continue
        if (outcome.failure !== undefined) logError(outcome.failure)
        for (const line of outcome.ignored) logWarn(line)
        if (outcome.context !== undefined && outcome.context !== "") {
          additions.push({ owner: hook.owner, kind: "context", text: outcome.context })
        }
        if (outcome.block !== undefined && outcome.block !== "") {
          additions.push({ owner: hook.owner, kind: "problem", text: outcome.block })
        }
      }
    }

    if (additions.length === 0) return
    appendPostAdditions(event, additions)
  }

  // --- SessionStart ---------------------------------------------------------

  // One promise per session: the hooks run on the first model call only, and
  // every later call pushes the same system text again.
  const sessionStartTexts = new Map<string, Promise<string>>()

  const sessionStartRecords = (): HookRecord[] =>
    recordsOf("SessionStart").filter(
      (hook) => hook.if === undefined && matchesMatcher(hook.matcher, "startup"),
    )

  const runSessionStart = async (
    sessionID: string,
    directory: string,
    model: string | undefined,
  ): Promise<string> => {
    const records = sessionStartRecords()
    if (records.length === 0) return ""
    const input = {
      ...commonInput(sessionID, directory, "SessionStart"),
      source: "startup",
      ...(model !== undefined ? { model } : {}),
    }
    const outcomes = await run(records, input, directory)
    report(outcomes)
    return combineOutcomes(outcomes).context ?? ""
  }

  const onContext = async (event: ContextEvent): Promise<void> => {
    if (sessionStartRecords().length === 0) return
    const directory = await sessionDirectory(event.sessionID)
    if (directory === undefined) return
    let pending = sessionStartTexts.get(event.sessionID)
    if (pending === undefined) {
      pending = runSessionStart(event.sessionID, directory, modelName(event.model)).catch((error) => {
        logError(`[SessionStart] ${errorMessage(error)}`)
        return ""
      })
      sessionStartTexts.set(event.sessionID, pending)
    }
    const text = await pending
    if (text === "") return
    if (!Array.isArray(event.system)) return
    event.system.push({ type: "text", text })
  }

  // --- UserPromptSubmit -----------------------------------------------------

  const promptRecords = (): HookRecord[] =>
    recordsOf("UserPromptSubmit").filter((hook) => hook.if === undefined)

  const onPrompt = async (event: PromptEvent): Promise<void> => {
    let block: string | undefined
    try {
      if (promptRecords().length === 0) return
      const directory = await sessionDirectory(event.sessionID)
      if (directory === undefined) return
      const text = typeof event.prompt?.text === "string" ? event.prompt.text : ""
      const input = {
        ...commonInput(event.sessionID, directory, "UserPromptSubmit"),
        prompt: text,
      }
      const records = promptRecords()
      const outcomes = await run(records, input, directory)
      report(outcomes)
      const combined = combineOutcomes(outcomes)
      if (combined.block !== undefined && combined.block !== "") {
        block = combined.block
      } else if (combined.context !== undefined && combined.context !== "") {
        const separator = text.endsWith("\n") ? "" : "\n\n"
        event.prompt.text = `${text}${separator}${combined.context}`
      }
    } catch (error) {
      // Only a deliberate block may reject the prompt.
      logError(`[UserPromptSubmit] ${errorMessage(error)}`)
    }
    if (block !== undefined) {
      // OpenCode has no typed prompt rejection: throwing keeps the message
      // away from the model, but clients only show a generic error (measured
      // on 2.4), so the reason also goes to the server log.
      console.warn(`[claude-marketplace] UserPromptSubmit blocked a message: ${block}`)
      throw new Error(block)
    }
  }

  // --- register -------------------------------------------------------------

  const hook = async (
    target: { hook(name: any, callback: (event: any) => void | Promise<void>): Promise<unknown> } | undefined,
    name: string,
    callback: (event: any) => void | Promise<void>,
  ): Promise<void> => {
    // A context without the hook API (an older OpenCode, or a unit-test stub
    // that only models skills and MCP) simply runs no hooks.
    if (target === undefined || typeof target.hook !== "function") return
    try {
      const registration = (await target.hook(name, callback)) as RegistrationLike | undefined
      if (registration !== undefined) registrations.push(registration)
    } catch (error) {
      logError(`cannot register the ${name} hook: ${errorMessage(error)}`)
    }
  }

  await hook(ctx.tool, "execute.before", guarded("execute.before", onBefore))
  await hook(ctx.permission, "evaluate", guarded("evaluate", onEvaluate))
  await hook(ctx.tool, "execute.after", guarded("execute.after", onAfter))
  await hook(ctx.session, "context", guarded("context", onContext))
  // A UserPromptSubmit block must reject the prompt, so it stays unguarded;
  // it logs and swallows every other failure itself.
  await hook(ctx.session, "prompt", onPrompt)

  return async () => {
    for (const registration of registrations) {
      try {
        await registration.dispose?.()
      } catch {
        // A disposed hook only means the plugin is going away.
      }
    }
    registrations.length = 0
    sessionDirectories.clear()
    sessionStartTexts.clear()
    beforeRecords.clear()
    ranPre.clear()
  }
}

// --- hook changes for the update warning -------------------------------------

/**
 * `diffHooks` lines for an update, limited to plugins that were already loaded
 * in the previous snapshot (the rule the MCP change warning uses): a plugin
 * seen for the first time brings its hooks without a warning.
 */
export function hookChangeLines(previous: Snapshot, next: Snapshot): string[] {
  const loaded = new Set(previous.loaded)
  return diffHooks(
    previous.hooks.filter((hook) => loaded.has(hook.owner)),
    next.hooks.filter((hook) => loaded.has(hook.owner)),
  )
}

// --- helpers -----------------------------------------------------------------

function logOnce(
  logged: Set<string>,
  sink: (line: string) => void,
  line: string,
): void {
  for (const part of line.split(/\r?\n/)) {
    const text = part.trim()
    if (text === "") continue
    const full = `${LOG_PREFIX} hooks: ${text}`
    if (logged.has(full)) continue
    logged.add(full)
    sink(full)
  }
}

function sameDirectory(a: string, b: string): boolean {
  try {
    return path.resolve(a) === path.resolve(b)
  } catch {
    return false
  }
}

function pluginServerClaudeName(name: string, owner: string, snapshot: Snapshot): string {
  const namespace = namespaceOf(owner, snapshot)
  if (namespace !== undefined && name.startsWith(`${namespace}-`)) {
    const server = name.slice(namespace.length + 1)
    if (server.length > 0) return `plugin_${namespace}_${server}`
  }
  return name
}

/**
 * The plugin's namespace. Hook records carry it; a plugin without hooks falls
 * back to its name, which is also the default namespace.
 */
function namespaceOf(owner: string, snapshot: Snapshot): string | undefined {
  for (const hook of snapshot.hooks) {
    if (hook.owner === owner) return hook.namespace
  }
  const plugin = owner.split("@")[0] ?? ""
  const namespace = kebab(plugin)
  return namespace.length > 0 ? namespace : undefined
}

function resultText(result: ToolResultLike | undefined): string {
  if (result === undefined || result === null) return ""
  const content = result.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (part !== null && typeof part === "object" && part.type === "text" && typeof part.text === "string" ? part.text : ""))
      .filter((text) => text !== "")
      .join("\n")
  }
  if (result.output !== undefined) {
    if (typeof result.output === "string") return result.output
    try {
      return JSON.stringify(result.output)
    } catch {
      return String(result.output)
    }
  }
  return ""
}

function toolResponse(call: ClaudeToolCall, text: string): Record<string, unknown> {
  if (call.tool_name === "Bash") {
    return { stdout: text, stderr: "", interrupted: false }
  }
  if (call.tool_name === "Read" || call.tool_name === "Write" || call.tool_name === "Edit") {
    return { filePath: call.tool_input["file_path"], output: text }
  }
  return { output: text }
}

function appendPostAdditions(event: AfterEvent, additions: readonly PostAddition[]): void {
  const labels = additions.map((addition) =>
    addition.kind === "context"
      ? `[hook ${addition.owner}] ${addition.text}`
      : `[hook ${addition.owner} reported a problem] ${addition.text}`,
  )
  const text = labels.join("\n\n")
  const result = event.result ?? {}
  const content = result.content
  let next: string | Array<{ type: "text"; text: string }>
  if (typeof content === "string") next = `${content}\n\n${text}`
  else if (Array.isArray(content)) next = [...content, { type: "text", text }]
  else next = text
  event.result = { ...result, content: next } as ToolResultLike
}

function modelName(model: ContextEvent["model"]): string | undefined {
  if (typeof model === "string" && model.length > 0) return model
  if (model !== null && typeof model === "object") {
    const id = typeof model.id === "string" ? model.id : undefined
    const provider = typeof model.providerID === "string" ? model.providerID : undefined
    // Claude's `model` is the model identifier, not a provider/model pair.
    if (id !== undefined) return id
    if (provider !== undefined) return provider
  }
  return undefined
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
