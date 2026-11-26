// Runs Claude Code `type: "command"` hooks and turns their result into a HookOutcome.
// See docs/contributing/hooks-design.md ("Running a hook", "Hook input") and the
// Claude Code hooks reference ("Exec form and shell form", "Exit code output",
// "JSON output", "Add context for Claude", "Decision control").
//
// This module is independent of OpenCode: the caller supplies the session directory,
// the project root and the environment. It never throws; problems become fields on
// HookRunResult / HookOutcome.

import { spawn, type ChildProcess } from "node:child_process"
import type { HookEvent, HookOutcome, HookRecord } from "./types.ts"

export interface RunContext {
  /** Session directory: the hook's working directory. */
  cwd: string
  /** Project root, for ${CLAUDE_PROJECT_DIR}. */
  projectDir: string
  /** Base environment, default process.env. */
  env?: Record<string, string | undefined>
}

export interface HookRunResult {
  exitCode?: number
  stdout: string
  stderr: string
  timedOut: boolean
  failedToStart: boolean
  durationMs: number
}

/** stdout and stderr are each read up to 1 MiB ("Output caps" in hooks-design.md). */
const OUTPUT_CAP_BYTES = 1024 * 1024
/** Stop reading this long after the hook's own process exits, even if pipes stay open. */
const POST_EXIT_GRACE_MS = 2_000
/** SIGTERM -> SIGKILL grace for the whole process group. */
const SIGKILL_GRACE_MS = 2_000
/** Text injected into the model's context is cut here ("Add context for Claude"). */
const MAX_CONTEXT_CHARS = 10_000

const DEFAULT_CONCURRENCY = 8

// --- process-wide hook concurrency limit ------------------------------------

let concurrencyLimit = DEFAULT_CONCURRENCY
let runningHooks = 0
const waitingHooks: Array<() => void> = []

/** Test hook: change the process-wide limit (default 8). */
export function setHookConcurrencyForTests(limit: number): void {
  concurrencyLimit = Math.max(1, Math.floor(limit))
}

function acquireSlot(): Promise<void> {
  if (runningHooks < concurrencyLimit && waitingHooks.length === 0) {
    runningHooks += 1
    return Promise.resolve()
  }
  return new Promise<void>((resolve) => {
    waitingHooks.push(resolve)
  })
}

function releaseSlot(): void {
  runningHooks -= 1
  const next = waitingHooks.shift()
  if (next !== undefined) {
    runningHooks += 1
    next()
  }
}

// --- spawning ---------------------------------------------------------------

interface SpawnPlan {
  file: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
}

function substituteVariables(value: string, record: HookRecord, ctx: RunContext): string {
  return value
    .split("${CLAUDE_PLUGIN_ROOT}")
    .join(record.pluginRoot)
    .split("${CLAUDE_PLUGIN_DATA}")
    .join(record.pluginData)
    .split("${CLAUDE_PROJECT_DIR}")
    .join(ctx.projectDir)
}

function hookEnvironment(record: HookRecord, ctx: RunContext): NodeJS.ProcessEnv {
  const base = ctx.env ?? process.env
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(base)) {
    // Claude Code removes OTEL_* from every subprocess it spawns.
    if (key.startsWith("OTEL_")) continue
    if (value !== undefined) env[key] = value
  }
  env.CLAUDE_PROJECT_DIR = ctx.projectDir
  env.CLAUDE_PLUGIN_ROOT = record.pluginRoot
  env.CLAUDE_PLUGIN_DATA = record.pluginData
  return env
}

function planFor(record: HookRecord, ctx: RunContext): SpawnPlan {
  const command = substituteVariables(record.command, record, ctx)
  const env = hookEnvironment(record, ctx)
  if (record.args !== undefined) {
    // Exec form: command is the executable, each arg is one argument, no shell.
    return {
      file: command,
      args: record.args.map((arg) => substituteVariables(arg, record, ctx)),
      cwd: ctx.cwd,
      env,
    }
  }
  // Shell form: macOS and Linux use /bin/sh -c.
  return {
    file: "/bin/sh",
    args: ["-c", command],
    cwd: ctx.cwd,
    env,
  }
}

function encodeInput(input: Record<string, unknown>): string {
  try {
    return JSON.stringify(input) ?? "{}"
  } catch {
    return "{}"
  }
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function createCollector(): { push(chunk: Buffer): void; text(): string } {
  const chunks: Buffer[] = []
  let size = 0
  return {
    push(chunk) {
      if (size >= OUTPUT_CAP_BYTES) return
      const room = OUTPUT_CAP_BYTES - size
      if (chunk.length > room) {
        chunks.push(chunk.subarray(0, room))
        size = OUTPUT_CAP_BYTES
      } else {
        chunks.push(chunk)
        size += chunk.length
      }
    },
    text() {
      return Buffer.concat(chunks, size).toString("utf8")
    },
  }
}

function baseResult(startedAt: number): HookRunResult {
  return {
    stdout: "",
    stderr: "",
    timedOut: false,
    failedToStart: false,
    durationMs: Date.now() - startedAt,
  }
}

function attachStdin(child: ChildProcess, payload: string): void {
  const stdin = child.stdin
  if (stdin === null) return
  // A hook that exits before reading stdin makes the write fail with EPIPE.
  // That is not a hook failure ("Hooks that start a background process").
  stdin.on("error", () => {})
  try {
    stdin.end(payload)
  } catch {
    try {
      stdin.end()
    } catch {
      // ignore
    }
  }
}

/** Start an `async: true` hook: detached, unref'd, output discarded, never awaited. */
function startDetached(plan: SpawnPlan, payload: string): void {
  let child: ChildProcess
  try {
    child = spawn(plan.file, plan.args, {
      cwd: plan.cwd,
      env: plan.env,
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
    })
  } catch {
    return
  }
  child.on("error", () => {})
  attachStdin(child, payload)
  const stdin = child.stdin as (NodeJS.WritableStream & { unref?: () => void }) | null
  try {
    stdin?.unref?.()
  } catch {
    // ignore
  }
  try {
    child.unref()
  } catch {
    // ignore
  }
}

function runProcess(
  record: HookRecord,
  plan: SpawnPlan,
  payload: string,
  startedAt: number,
): Promise<HookRunResult> {
  return new Promise<HookRunResult>((resolve) => {
    let child: ChildProcess
    try {
      child = spawn(plan.file, plan.args, {
        cwd: plan.cwd,
        env: plan.env,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      })
    } catch (error) {
      const result = baseResult(startedAt)
      result.failedToStart = true
      result.stderr = describeError(error)
      resolve(result)
      return
    }

    const stdout = createCollector()
    const stderr = createCollector()

    let exitCode: number | undefined
    let timedOut = false
    let failedToStart = false
    let finished = false
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined
    let postExitTimer: ReturnType<typeof setTimeout> | undefined

    const timeoutMs =
      Number.isFinite(record.timeoutSec) && record.timeoutSec > 0
        ? record.timeoutSec * 1_000
        : 0

    const finish = (): void => {
      if (finished) return
      finished = true
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      if (killTimer !== undefined) clearTimeout(killTimer)
      if (postExitTimer !== undefined) clearTimeout(postExitTimer)
      try {
        child.stdout?.destroy()
      } catch {
        // ignore
      }
      try {
        child.stderr?.destroy()
      } catch {
        // ignore
      }
      try {
        child.stdin?.destroy()
      } catch {
        // ignore
      }
      resolve({
        exitCode,
        stdout: stdout.text(),
        stderr: stderr.text(),
        timedOut,
        failedToStart,
        durationMs: Date.now() - startedAt,
      })
    }

    const killGroup = (signal: NodeJS.Signals): void => {
      const pid = child.pid
      if (pid === undefined) return
      try {
        // The hook is the leader of its own process group (detached: true), so
        // negative pid reaches every process it started, grandchildren included.
        process.kill(-pid, signal)
      } catch {
        // ESRCH: already gone.
      }
    }

    const groupAlive = (): boolean => {
      const pid = child.pid
      if (pid === undefined) return false
      try {
        process.kill(-pid, 0)
        return true
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM"
      }
    }

    if (child.stdout !== null) {
      child.stdout.on("data", (chunk: Buffer | string) => {
        stdout.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk)
      })
    }
    if (child.stderr !== null) {
      child.stderr.on("data", (chunk: Buffer | string) => {
        stderr.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk)
      })
    }

    attachStdin(child, payload)

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true
        // A background child may keep the pipes open; the kill sequence owns finish().
        if (postExitTimer !== undefined) {
          clearTimeout(postExitTimer)
          postExitTimer = undefined
        }
        killGroup("SIGTERM")
        killTimer = setTimeout(() => {
          killGroup("SIGKILL")
          finish()
        }, SIGKILL_GRACE_MS)
      }, timeoutMs)
    }

    child.on("error", (error) => {
      failedToStart = true
      const message = describeError(error)
      stderr.push(Buffer.from(message))
      finish()
    })

    child.on("exit", (code) => {
      exitCode = code ?? undefined
      if (timedOut) return // wait for the group to die or for the SIGKILL timer
      // The hook's own process is done. Stop reading even if a background child
      // inherited and kept stdout/stderr open.
      postExitTimer = setTimeout(finish, POST_EXIT_GRACE_MS)
    })

    child.on("close", (code) => {
      if (exitCode === undefined && code !== null) exitCode = code
      if (timedOut) {
        // SIGTERM may already have taken the whole group down.
        if (!groupAlive()) finish()
        return
      }
      finish()
    })
  })
}

/**
 * Substitute ${CLAUDE_PLUGIN_ROOT}, ${CLAUDE_PLUGIN_DATA} and ${CLAUDE_PROJECT_DIR}
 * in command and args, spawn the hook, and write input as JSON to stdin.
 * Never throws.
 */
export function runHook(
  record: HookRecord,
  input: Record<string, unknown>,
  ctx: RunContext,
): Promise<HookRunResult> {
  const startedAt = Date.now()
  try {
    const plan = planFor(record, ctx)
    const payload = encodeInput(input)
    if (record.async) {
      startDetached(plan, payload)
      return Promise.resolve(baseResult(startedAt))
    }
    return runProcess(record, plan, payload, startedAt)
  } catch (error) {
    const result = baseResult(startedAt)
    result.failedToStart = true
    result.stderr = describeError(error)
    return Promise.resolve(result)
  }
}

// --- interpreting the result ------------------------------------------------

type ParsedStdout =
  | { kind: "plain" }
  | { kind: "json"; value: Record<string, unknown> }
  | { kind: "invalid"; detail: string }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const PERMISSION_DECISIONS = new Set(["allow", "deny", "ask", "defer"])

/**
 * "Exit code 0" and "JSON output" in the hooks reference: stdout is JSON output
 * only when it is one JSON object with nothing around it but whitespace, and a
 * `{...}` that does not parse is a parse failure rather than plain text (with the
 * multi-line exception below).
 */
function classifyStdout(stdout: string, event: HookEvent): ParsedStdout {
  const text = stdout.trim()
  if (text === "" || !text.startsWith("{") || !text.endsWith("}")) {
    return { kind: "plain" }
  }

  try {
    const value: unknown = JSON.parse(text)
    if (!isPlainObject(value)) return { kind: "plain" }
    const problem = validateJsonOutput(value, event)
    if (problem !== undefined) return { kind: "invalid", detail: problem }
    return { kind: "json", value }
  } catch (error) {
    // Several lines that each parse as JSON on their own are plain text when no
    // line is an output object that sets a field; otherwise this is a parse
    // failure. A pretty-printed object already succeeded above.
    const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "")
    if (lines.length >= 2) {
      const parsed: unknown[] = []
      let allParsed = true
      for (const line of lines) {
        try {
          parsed.push(JSON.parse(line))
        } catch {
          allParsed = false
          break
        }
      }
      if (allParsed) {
        const setsField = parsed.some((value) => isPlainObject(value) && Object.keys(value).length > 0)
        if (!setsField) return { kind: "plain" }
        return { kind: "invalid", detail: "more than one JSON output object on stdout" }
      }
    }
    return {
      kind: "invalid",
      detail: error instanceof Error ? error.message : "not valid JSON",
    }
  }
}

function validateJsonOutput(
  value: Record<string, unknown>,
  event: HookEvent,
): string | undefined {
  const checks: Array<[string, (v: unknown) => boolean]> = [
    ["continue", (v) => typeof v === "boolean"],
    ["stopReason", (v) => typeof v === "string"],
    ["suppressOutput", (v) => typeof v === "boolean"],
    ["systemMessage", (v) => typeof v === "string"],
    ["terminalSequence", (v) => typeof v === "string"],
    ["reason", (v) => typeof v === "string"],
    ["decision", (v) => typeof v === "string"],
  ]
  for (const [key, check] of checks) {
    if (key in value && !check(value[key])) return `"${key}" has the wrong type`
  }

  const decision = value.decision
  if (
    decision !== undefined &&
    decision !== "block" &&
    !(event === "PreToolUse" && decision === "approve")
  ) {
    return `"decision" has an unsupported value`
  }

  if (!("hookSpecificOutput" in value)) return undefined
  const hso = value.hookSpecificOutput
  if (!isPlainObject(hso)) return `"hookSpecificOutput" must be an object`
  if (typeof hso.hookEventName !== "string") {
    return `"hookSpecificOutput.hookEventName" is required`
  }
  if (hso.hookEventName !== event) {
    return `"hookSpecificOutput.hookEventName" is "${hso.hookEventName}", expected "${event}"`
  }

  const hsoChecks: Array<[string, (v: unknown) => boolean]> = [
    ["additionalContext", (v) => typeof v === "string"],
    ["permissionDecisionReason", (v) => typeof v === "string"],
    ["updatedInput", isPlainObject],
    ["classifierContext", (v) => typeof v === "string"],
    ["initialUserMessage", (v) => typeof v === "string"],
    ["sessionTitle", (v) => typeof v === "string"],
    ["watchPaths", Array.isArray],
    ["reloadSkills", (v) => typeof v === "boolean"],
    ["suppressOriginalPrompt", (v) => typeof v === "boolean"],
    ["displayContent", (v) => typeof v === "string"],
  ]
  for (const [key, check] of hsoChecks) {
    if (key in hso && !check(hso[key])) {
      return `"hookSpecificOutput.${key}" has the wrong type`
    }
  }
  if ("permissionDecision" in hso) {
    const permission = hso.permissionDecision
    if (typeof permission !== "string" || !PERMISSION_DECISIONS.has(permission)) {
      return `"hookSpecificOutput.permissionDecision" has an unsupported value`
    }
  }
  return undefined
}

function capContext(text: string): string {
  if (text.length <= MAX_CONTEXT_CHARS) return text
  return `${text.slice(0, MAX_CONTEXT_CHARS)}\n\n[hook output truncated after ${MAX_CONTEXT_CHARS} characters]`
}

function compact(text: string, limit = 2_000): string {
  const clean = text.trim().replace(/\s+/g, " ")
  return clean.length > limit ? `${clean.slice(0, limit - 3)}...` : clean
}

function appendContext(outcome: HookOutcome, text: string): void {
  const capped = capContext(text)
  outcome.context = outcome.context === undefined ? capped : `${outcome.context}\n${capped}`
}

function applyPlainStdout(event: HookEvent, stdout: string, outcome: HookOutcome): void {
  // Only SessionStart and UserPromptSubmit add plain stdout to the model's context.
  if (event !== "SessionStart" && event !== "UserPromptSubmit") return
  const text = stdout.trim()
  if (text !== "") appendContext(outcome, text)
}

function applyJsonOutput(
  event: HookEvent,
  value: Record<string, unknown>,
  outcome: HookOutcome,
  prefix: string,
  ignored: string[],
): void {
  // Universal fields OpenCode cannot honour ("JSON output").
  if (value.continue === false) {
    ignored.push(`${prefix}"continue": false is not supported by OpenCode`)
  }
  if (typeof value.stopReason === "string" && value.stopReason !== "") {
    ignored.push(`${prefix}"stopReason" is not supported by OpenCode`)
  }
  if (value.suppressOutput === true) {
    ignored.push(`${prefix}"suppressOutput" is not supported by OpenCode`)
  }
  if (typeof value.systemMessage === "string" && value.systemMessage !== "") {
    ignored.push(`${prefix}"systemMessage" (a message for the user) is not supported by OpenCode`)
  }
  if (typeof value.terminalSequence === "string" && value.terminalSequence !== "") {
    ignored.push(`${prefix}"terminalSequence" is not supported by OpenCode`)
  }

  const hso = isPlainObject(value.hookSpecificOutput) ? value.hookSpecificOutput : undefined

  // Top-level decision: block, for the events that use it. PreToolUse is handled
  // below so hookSpecificOutput.permissionDecision keeps precedence.
  if (value.decision === "block" && event !== "PreToolUse") {
    const reason =
      typeof value.reason === "string" && value.reason.trim() !== ""
        ? value.reason
        : "Blocked by hook"
    if (event === "PostToolUse" || event === "UserPromptSubmit") {
      outcome.block = reason
    } else {
      ignored.push(`${prefix}"decision": "block" is not supported on ${event}`)
    }
  }
  if (value.decision === "approve" && event === "PreToolUse") {
    ignored.push(`${prefix}deprecated permission decision "approve" cannot approve a tool call in OpenCode`)
  }

  const hasPermissionDecision = hso !== undefined && "permissionDecision" in hso
  if (value.decision === "block" && event === "PreToolUse" && !hasPermissionDecision) {
    const reason =
      typeof value.reason === "string" && value.reason.trim() !== ""
        ? value.reason
        : "Blocked by hook"
    outcome.block = reason
  }

  if (hso === undefined) return

  if (typeof hso.additionalContext === "string" && hso.additionalContext !== "") {
    appendContext(outcome, hso.additionalContext)
  }

  if ("permissionDecision" in hso) {
    const decision = hso.permissionDecision as string
    const reason =
      typeof hso.permissionDecisionReason === "string" ? hso.permissionDecisionReason : ""
    if (event !== "PreToolUse") {
      ignored.push(`${prefix}"permissionDecision" is only used on PreToolUse`)
    } else {
      switch (decision) {
        case "deny":
          outcome.block = reason.trim() !== "" ? reason : "Denied by hook"
          break
        case "ask":
          outcome.ask = reason.trim() !== "" ? reason : "The hook asks for confirmation"
          break
        case "allow":
          ignored.push(
            `${prefix}permissionDecision "allow" cannot approve a tool call in OpenCode${reason !== "" ? `: ${reason}` : ""}`,
          )
          break
        case "defer":
          ignored.push(`${prefix}permissionDecision "defer" is not supported by OpenCode`)
          break
      }
    }
  }

  // Fields that would rewrite the call or its result, or that target other
  // Claude Code features; OpenCode has no equivalent.
  if ("updatedInput" in hso) {
    ignored.push(`${prefix}"updatedInput" (rewriting tool input) is not supported by OpenCode`)
  }
  if ("updatedToolOutput" in hso) {
    ignored.push(`${prefix}"updatedToolOutput" (rewriting the tool result) is not supported by OpenCode`)
  }
  if ("updatedMCPToolOutput" in hso) {
    ignored.push(`${prefix}"updatedMCPToolOutput" is not supported by OpenCode`)
  }
  if ("classifierContext" in hso) {
    ignored.push(`${prefix}"classifierContext" is not supported by OpenCode`)
  }
  if ("initialUserMessage" in hso) {
    ignored.push(`${prefix}"initialUserMessage" is not supported by OpenCode`)
  }
  if ("sessionTitle" in hso) {
    ignored.push(`${prefix}"sessionTitle" is not supported by OpenCode`)
  }
  if ("watchPaths" in hso) {
    ignored.push(`${prefix}"watchPaths" is not supported by OpenCode`)
  }
  if (hso.reloadSkills === true) {
    ignored.push(`${prefix}"reloadSkills" is not supported by OpenCode`)
  }
  if (hso.suppressOriginalPrompt === true) {
    ignored.push(`${prefix}"suppressOriginalPrompt" is not supported by OpenCode`)
  }
  if ("displayContent" in hso) {
    ignored.push(`${prefix}"displayContent" is not supported by OpenCode`)
  }
}

function failureFor(
  record: HookRecord,
  result: HookRunResult,
  event: HookEvent,
  prefix: string,
): string | undefined {
  if (result.failedToStart) {
    const detail = compact(result.stderr)
    return `${prefix}hook failed to start${detail !== "" ? `: ${detail}` : ""}`
  }
  if (result.timedOut) {
    return `${prefix}hook timed out after ${record.timeoutSec}s`
  }
  if (result.exitCode === undefined) {
    return `${prefix}hook did not report an exit code`
  }
  if (result.exitCode !== 0 && result.exitCode !== 2) {
    const detail = compact(result.stderr)
    return `${prefix}hook exited with code ${result.exitCode}${detail !== "" ? `: ${detail}` : ""}`
  }
  if (result.exitCode === 0) {
    const parsed = classifyStdout(result.stdout, event)
    if (parsed.kind === "invalid") {
      return `${prefix}hook printed invalid JSON${parsed.detail !== "" ? `: ${parsed.detail}` : ""}`
    }
  }
  return undefined
}

/** Exit code 2 behaviour per event, including a failure with onFailure: "block". */
function applyExitTwo(
  event: HookEvent,
  result: HookRunResult,
  failure: string | undefined,
  outcome: HookOutcome,
  prefix: string,
): void {
  if (event === "SessionStart") {
    // SessionStart cannot block; Claude Code shows the stderr to the user only.
    if (outcome.failure === undefined) {
      const detail = compact(result.stderr)
      outcome.failure = `${prefix}SessionStart hook exited with code 2${detail !== "" ? `: ${detail}` : ""}`
    }
    return
  }
  const stderr = result.stderr.trim()
  if (result.exitCode === 2) {
    outcome.block = stderr !== "" ? stderr : "Blocked by hook"
    return
  }
  // A failure with onFailure: "block": Claude Code reports that the hook failed
  // (including its stderr); a plain exit 2 uses the hook's stderr as the reason.
  const useStderr = result.exitCode !== undefined && result.exitCode !== 0 && stderr !== ""
  outcome.block = useStderr ? stderr : (failure ?? (stderr !== "" ? stderr : "Blocked by hook"))
}

/** Turns one run into an outcome for its event. Pure. */
export function interpretHookResult(
  event: HookEvent,
  record: HookRecord,
  result: HookRunResult,
): HookOutcome {
  const outcome: HookOutcome = { ignored: [] }
  const prefix = `[${record.owner}] `
  const failure = failureFor(record, result, event, prefix)
  if (failure !== undefined) outcome.failure = failure

  if (result.exitCode === 2 || (failure !== undefined && record.onFailure === "block")) {
    applyExitTwo(event, result, failure, outcome, prefix)
    return outcome
  }

  if (result.exitCode !== 0 && result.exitCode !== 2) {
    // "Exit code output": with any other exit code, a valid JSON object's fields
    // still apply; plain stdout does not become context.
    if (!result.failedToStart && !result.timedOut) {
      const parsed = classifyStdout(result.stdout, event)
      if (parsed.kind === "json") {
        applyJsonOutput(event, parsed.value, outcome, prefix, outcome.ignored)
      }
    }
    return outcome
  }

  const parsed = classifyStdout(result.stdout, event)
  if (parsed.kind === "json") {
    applyJsonOutput(event, parsed.value, outcome, prefix, outcome.ignored)
  } else if (parsed.kind === "plain") {
    applyPlainStdout(event, result.stdout, outcome)
  }
  // parsed.kind === "invalid" already produced a failure above; its stdout is
  // not used as plain text ("It doesn't add stdout it failed to parse").
  return outcome
}

/**
 * deny > ask; contexts joined in order; failures and ignored lines collected.
 */
export function combineOutcomes(outcomes: HookOutcome[]): HookOutcome {
  const blocks: string[] = []
  const asks: string[] = []
  const contexts: string[] = []
  const ignored: string[] = []
  const failures: string[] = []

  for (const outcome of outcomes) {
    if (outcome.block !== undefined && outcome.block !== "") blocks.push(outcome.block)
    if (outcome.ask !== undefined && outcome.ask !== "") asks.push(outcome.ask)
    if (outcome.context !== undefined && outcome.context !== "") contexts.push(outcome.context)
    ignored.push(...outcome.ignored)
    if (outcome.failure !== undefined && outcome.failure !== "") failures.push(outcome.failure)
  }

  const combined: HookOutcome = { ignored }
  if (blocks.length > 0) {
    combined.block = blocks.join("\n")
  } else if (asks.length > 0) {
    combined.ask = asks.join("\n")
  }
  if (contexts.length > 0) combined.context = contexts.join("\n")
  if (failures.length > 0) combined.failure = failures.join("\n")
  return combined
}

/**
 * Run every record in parallel under the process-wide limit and return outcomes
 * in record order. `async` records are started and not awaited; their outcome is
 * `{ ignored: [] }`.
 */
export async function runHooks(
  records: HookRecord[],
  input: Record<string, unknown>,
  ctx: RunContext,
): Promise<HookOutcome[]> {
  const outcomes: HookOutcome[] = new Array(records.length)

  await Promise.all(
    records.map(async (record, index) => {
      if (record.async) {
        // runHook spawns synchronously before returning its promise. Do not wait
        // for the background process and never let it reject into the caller.
        try {
          void runHook(record, input, ctx).catch(() => {})
        } catch {
          // ignore
        }
        outcomes[index] = { ignored: [] }
        return
      }
      await acquireSlot()
      try {
        const result = await runHook(record, input, ctx)
        outcomes[index] = interpretHookResult(record.event, record, result)
      } catch (error) {
        // runHook never throws, but never let a hook break the OpenCode caller.
        outcomes[index] = {
          ignored: [],
          failure: `[${record.owner}] hook runner error: ${describeError(error)}`,
        }
      } finally {
        releaseSlot()
      }
    }),
  )

  return outcomes
}
