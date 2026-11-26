// A fake OpenCode plugin context for the wiring tests: it records the hook
// callbacks and lets a test fire events by hand, and it maps session IDs to
// locations so the "another location" rule can be exercised.

import { realpathSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { HookEvent, HookRecord, Snapshot } from "../../src/types"
import { tempDir } from "../helpers"

type Callback = (event: any) => void | Promise<void>

export class FakeWiringContext {
  readonly location: { directory: string; project: { directory: string } }
  readonly sessions = new Map<string, string>()
  readonly callbacks = new Map<string, Callback>()
  readonly disposed: string[] = []
  /** What `ctx.mcp.list()` returns, as OpenCode server names. */
  servers: string[] = []

  constructor(directory: string) {
    this.location = { directory, project: { directory } }
  }

  readonly session = {
    get: async ({ sessionID }: { sessionID: string }) => {
      const directory = this.sessions.get(sessionID)
      return directory === undefined ? undefined : { location: { directory } }
    },
    hook: async (name: string, callback: Callback) => this.register(name, callback),
  }

  readonly tool = {
    hook: async (name: string, callback: Callback) => this.register(name, callback),
  }

  readonly permission = {
    hook: async (name: string, callback: Callback) => this.register(name, callback),
  }

  readonly mcp = {
    list: async () => ({ data: this.servers.map((name) => ({ name })) }),
  }

  private register(name: string, callback: Callback): { dispose: () => Promise<void> } {
    this.callbacks.set(name, callback)
    return {
      dispose: async () => {
        this.disposed.push(name)
        this.callbacks.delete(name)
      },
    }
  }

  async before(event: Record<string, unknown>): Promise<void> {
    await this.call("execute.before", event)
  }

  async evaluate(event: Record<string, unknown>): Promise<Record<string, unknown>> {
    const target: Record<string, unknown> = { effect: "allow", ...event }
    await this.call("evaluate", target)
    return target
  }

  async after(event: Record<string, unknown>): Promise<void> {
    await this.call("execute.after", event)
  }

  async context(event: Record<string, unknown>): Promise<void> {
    await this.call("context", event)
  }

  async prompt(event: Record<string, unknown>): Promise<void> {
    await this.call("prompt", event)
  }

  private async call(name: string, event: unknown): Promise<void> {
    const callback = this.callbacks.get(name)
    if (callback === undefined) throw new Error(`no callback registered for ${name}`)
    await callback(event)
  }
}

export function snapshotWith(
  hooks: HookRecord[],
  options: { loaded?: string[]; mcpOwners?: Record<string, string> } = {},
): Snapshot {
  return {
    skills: [],
    mcp: {},
    mcpOwners: options.mcpOwners ?? {},
    loaded: options.loaded ?? [...new Set(hooks.map((hook) => hook.owner))],
    hooks,
    warnings: [],
    missing: [],
  }
}

export interface HookOptions {
  event: HookEvent
  command: string
  owner?: string
  namespace?: string
  matcher?: string
  if?: string
  timeoutSec?: number
  pluginRoot?: string
  pluginData?: string
}

export function hookRecord(options: HookOptions): HookRecord {
  return {
    owner: options.owner ?? "hooky@market",
    namespace: options.namespace ?? "hooky",
    event: options.event,
    ...(options.matcher !== undefined ? { matcher: options.matcher } : {}),
    ...(options.if !== undefined ? { if: options.if } : {}),
    command: options.command,
    timeoutSec: options.timeoutSec ?? 10,
    async: false,
    onFailure: "continue",
    pluginRoot: options.pluginRoot ?? scriptsDir,
    pluginData: options.pluginData ?? scriptsDir,
  }
}

/** A temp directory with realpath applied, because macOS /var is a symlink. */
export const scriptsDir = realpathSync(tempDir())

let counter = 0

/**
 * Write a small Node script and return a shell command that runs it. The
 * script gets the hook's JSON input on stdin.
 */
export function hookScript(body: string, name = `hook-${counter++}.mjs`): string {
  const file = path.join(scriptsDir, name)
  writeFileSync(file, body)
  return `${JSON.stringify(process.execPath)} ${JSON.stringify(file)}`
}

/** A script that appends one line per run to `file`. */
export function countingScript(file: string, output = ""): string {
  return hookScript(`
import { appendFileSync } from "node:fs"
import { readFileSync } from "node:fs"
try { JSON.parse(readFileSync(0, "utf8")) } catch {}
appendFileSync(${JSON.stringify(file)}, "x\\n")
${output === "" ? "" : `process.stdout.write(${JSON.stringify(output)})`}
`)
}
