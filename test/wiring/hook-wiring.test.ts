// Wiring tests with a fake OpenCode context (docs/contributing/hooks-design.md
// "Testing"): the four callbacks are registered once, events are fired by hand,
// and tiny real hook scripts prove what runs.

import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import { hookChangeLines, registerHooks } from "../../src/hook-wiring.ts"
import type { HookRecord, Snapshot } from "../../src/types.ts"
import { tempDir } from "../helpers.ts"
import {
  FakeWiringContext,
  hookRecord,
  hookScript,
  countingScript,
  scriptsDir,
  snapshotWith,
  type HookOptions,
} from "./fake.ts"

const originalWarn = console.warn
const originalError = console.error

afterEach(() => {
  console.warn = originalWarn
  console.error = originalError
})

function capture(level: "warn" | "error"): string[] {
  const lines: string[] = []
  const sink = (...args: unknown[]) => {
    lines.push(args.map((value) => String(value)).join(" "))
  }
  if (level === "warn") console.warn = sink
  else console.error = sink
  return lines
}

function newDir(): string {
  return realpathSync(tempDir())
}

function readCounter(file: string): number {
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line !== "").length : 0
}

async function wiring(
  hooks: HookRecord[],
  options: { loaded?: string[]; mcpOwners?: Record<string, string>; sessionDirectory?: string } = {},
): Promise<{ ctx: FakeWiringContext; snapshot: Snapshot; cleanup: () => Promise<void> }> {
  const directory = options.sessionDirectory ?? newDir()
  const ctx = new FakeWiringContext(directory)
  ctx.sessions.set("s1", directory)
  const snapshot = snapshotWith(hooks, options)
  const cleanup = await registerHooks(ctx, () => snapshot, directory)
  return { ctx, snapshot, cleanup }
}

async function runPre(
  ctx: FakeWiringContext,
  event: { id: string; tool: string; input: unknown },
  action = event.tool,
): Promise<Record<string, unknown>> {
  await ctx.before({ ...event, sessionID: "s1" })
  return ctx.evaluate({
    sessionID: "s1",
    action,
    resources: [],
    metadata: { input: event.input },
    source: { type: "tool", id: event.id },
  })
}

const permission = (event: string, decision: string, reason: string): string =>
  hookScript(`
import { readFileSync } from "node:fs"
const input = JSON.parse(readFileSync(0, "utf8"))
process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: ${JSON.stringify(event)}, permissionDecision: ${JSON.stringify(decision)}, permissionDecisionReason: ${JSON.stringify(reason)} + ":" + input.tool_name } }))
`)

describe("PreToolUse", () => {
  test("deny sets effect and the hook's message", async () => {
    const command = permission("PreToolUse", "deny", "no-verify is not allowed")
    const { ctx } = await wiring([hookRecord({ event: "PreToolUse", matcher: "Bash", command })])

    const event = await runPre(ctx, { id: "call-deny", tool: "shell", input: { command: "git commit --no-verify -m x" } })
    expect(event.effect).toBe("deny")
    expect(event.message).toBe("no-verify is not allowed:Bash")
  })

  test("ask sets effect=ask and the reason", async () => {
    const command = permission("PreToolUse", "ask", "please confirm")
    const { ctx } = await wiring([hookRecord({ event: "PreToolUse", matcher: "Bash", command })])

    const event = await runPre(ctx, { id: "call-ask", tool: "shell", input: { command: "rm -rf build" } })
    expect(event.effect).toBe("ask")
    expect(event.message).toBe("please confirm:Bash")
  })

  test("allow is ignored and warned about once per hook", async () => {
    const command = permission("PreToolUse", "allow", "looks fine")
    const { ctx } = await wiring([hookRecord({ event: "PreToolUse", matcher: "Bash", command })])
    const warnings = capture("warn")

    const first = await runPre(ctx, { id: "call-allow-1", tool: "shell", input: { command: "echo one" } })
    const second = await runPre(ctx, { id: "call-allow-2", tool: "shell", input: { command: "echo two" } })
    expect(first.effect).toBe("allow")
    expect(second.effect).toBe("allow")
    expect(first.message).toBeUndefined()
    const allowLines = warnings.filter((line) => line.includes("permissionDecision \"allow\""))
    expect(allowLines.length).toBe(1)
  })

  test("without an execute.before record it falls back to the permission event", async () => {
    const command = hookScript(`
import { readFileSync } from "node:fs"
const input = JSON.parse(readFileSync(0, "utf8"))
process.stderr.write(input.tool_name + ":" + input.tool_input.file_path)
process.exit(2)
`)
    const { ctx } = await wiring([hookRecord({ event: "PreToolUse", matcher: "Edit", command })])

    const event = await ctx.evaluate({
      sessionID: "s1",
      action: "edit",
      resources: ["/tmp/fallback.txt"],
      metadata: { input: { oldString: "a", newString: "b" } },
      source: { type: "tool", id: "call-fallback" },
    })
    expect(event.effect).toBe("deny")
    expect(event.message).toBe("Edit:/tmp/fallback.txt")
  })

  test("the same call ID never runs twice", async () => {
    const counter = path.join(newDir(), "dedupe.log")
    const { ctx } = await wiring([
      hookRecord({ event: "PreToolUse", matcher: "Bash", command: countingScript(counter) }),
    ])

    const event = {
      sessionID: "s1",
      action: "shell",
      resources: [],
      metadata: { input: { command: "echo once" } },
      source: { type: "tool", id: "call-once" },
    }
    await ctx.before({ tool: "shell", input: { command: "echo once" }, sessionID: "s1", id: "call-once" })
    await ctx.evaluate(event)
    await ctx.evaluate(event)
    expect(readCounter(counter)).toBe(1)
  })

  test("the execute Code Mode wrapper is not hooked", async () => {
    const counter = path.join(newDir(), "execute.log")
    const { ctx } = await wiring([
      hookRecord({ event: "PreToolUse", matcher: "*", command: countingScript(counter) }),
    ])

    const event = await runPre(
      ctx,
      { id: "call-code", tool: "execute", input: { code: "return 1" } },
      "execute",
    )
    expect(event.effect).toBe("allow")
    expect(readCounter(counter)).toBe(0)
  })

  test("a patch runs one call per file and deny wins over ask", async () => {
    const directory = newDir()
    const writeCounter = path.join(directory, "write.log")
    const editCounter = path.join(directory, "edit.log")
    const deny = countingScript(
      writeCounter,
      JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "write denied" } }),
    )
    const ask = countingScript(
      editCounter,
      JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "edit ask" } }),
    )
    const { ctx } = await wiring(
      [
        hookRecord({ event: "PreToolUse", matcher: "Write", command: deny }),
        hookRecord({ event: "PreToolUse", matcher: "Edit", command: ask }),
      ],
      { sessionDirectory: directory },
    )

    const patchText = [
      "*** Begin Patch",
      "*** Add File: a.txt",
      "+one",
      "*** Update File: b.txt",
      "@@",
      "-old",
      "+new",
      "*** End Patch",
    ].join("\n")
    const event = await runPre(ctx, { id: "call-patch", tool: "patch", input: { patchText } }, "edit")
    expect(event.effect).toBe("deny")
    expect(event.message).toBe("write denied")
    expect(readCounter(writeCounter)).toBe(1)
    expect(readCounter(editCounter)).toBe(1)
  })

  test("an MCP server this plugin registered uses its Claude plugin name", async () => {
    const command = permission("PreToolUse", "deny", "plugin server")
    const { ctx } = await wiring(
      [hookRecord({ event: "PreToolUse", matcher: "mcp__plugin_hooky_echo__ping", command })],
      { mcpOwners: { "hooky-echo": "hooky@market" } },
    )

    const event = await runPre(
      ctx,
      { id: "call-mcp", tool: "hooky-echo_ping", input: { message: "hi" } },
      "hooky-echo_ping",
    )
    expect(event.effect).toBe("deny")
    expect(event.message).toBe("plugin server:mcp__plugin_hooky_echo__ping")
  })
})

describe("PostToolUse", () => {
  test("completed results get both labels; errors are skipped", async () => {
    const context = hookScript(`
process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "the hook saw the write" } }))
`)
    const problem = hookScript(`
process.stderr.write("the file looks suspicious")
process.exit(2)
`)
    const { ctx } = await wiring([
      hookRecord({ event: "PostToolUse", matcher: "Write", command: context }),
      hookRecord({ event: "PostToolUse", matcher: "Write", command: problem }),
    ])

    const event: Record<string, unknown> = {
      tool: "write",
      input: { path: "out.txt", content: "hello" },
      sessionID: "s1",
      id: "call-post",
      status: "completed",
      result: { content: "wrote out.txt" },
    }
    await ctx.after(event)
    const content = (event["result"] as { content: string }).content
    expect(content).toContain("[hook hooky@market] the hook saw the write")
    expect(content).toContain("[hook hooky@market reported a problem] the file looks suspicious")

    const failed: Record<string, unknown> = {
      tool: "write",
      input: { path: "out.txt", content: "hello" },
      sessionID: "s1",
      id: "call-post-error",
      status: "error",
      error: { message: "boom" },
    }
    await ctx.after(failed)
    expect(failed["result"]).toBeUndefined()
  })

  test("tool_response follows Claude's shapes", async () => {
    const captureFile = path.join(newDir(), "input.json")
    const command = hookScript(`
import { writeFileSync } from "node:fs"
import { readFileSync } from "node:fs"
const input = JSON.parse(readFileSync(0, "utf8"))
writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify(input.tool_response))
`)
    const { ctx } = await wiring([hookRecord({ event: "PostToolUse", matcher: "Bash", command })])

    await ctx.after({
      tool: "shell",
      input: { command: "echo hi" },
      sessionID: "s1",
      id: "call-response",
      status: "completed",
      result: { content: "hi\n" },
    })
    expect(JSON.parse(readFileSync(captureFile, "utf8"))).toEqual({ stdout: "hi\n", stderr: "", interrupted: false })
  })
})

describe("SessionStart", () => {
  test("runs once per session and pushes the same system text on every call", async () => {
    const counter = path.join(newDir(), "sessionstart.log")
    const command = countingScript(counter, "SESSION-SECRET-42")
    const { ctx } = await wiring([hookRecord({ event: "SessionStart", command })])

    const first = { sessionID: "s1", system: [] as Array<{ type: "text"; text: string }> }
    const second = { sessionID: "s1", system: [] as Array<{ type: "text"; text: string }> }
    await ctx.context(first)
    await ctx.context(second)

    expect(readCounter(counter)).toBe(1)
    expect(first.system).toEqual([{ type: "text", text: "SESSION-SECRET-42" }])
    expect(second.system).toEqual([{ type: "text", text: "SESSION-SECRET-42" }])
  })
})

describe("UserPromptSubmit", () => {
  const command = hookScript(`
import { readFileSync } from "node:fs"
const input = JSON.parse(readFileSync(0, "utf8"))
if (input.prompt.includes("BLOCKME")) {
  process.stderr.write("BLOCKME is refused")
  process.exit(2)
}
process.stdout.write("PROMPT-CONTEXT")
`)

  test("appends context and blocks with the reason, then still works", async () => {
    const { ctx } = await wiring([hookRecord({ event: "UserPromptSubmit", command })])

    const appended = { sessionID: "s1", prompt: { text: "hello" } }
    await ctx.prompt(appended)
    expect(appended.prompt.text).toBe("hello\n\nPROMPT-CONTEXT")

    const blocked = { sessionID: "s1", prompt: { text: "please BLOCKME" } }
    await expect(ctx.prompt(blocked)).rejects.toThrow("BLOCKME is refused")
    expect(blocked.prompt.text).toBe("please BLOCKME")

    const after = { sessionID: "s1", prompt: { text: "again" } }
    await ctx.prompt(after)
    expect(after.prompt.text).toBe("again\n\nPROMPT-CONTEXT")
  })
})

describe("scope and snapshot changes", () => {
  test("sessions of another location are ignored", async () => {
    const own = newDir()
    const other = newDir()
    const counter = path.join(own, "other-location.log")
    const { ctx } = await wiring(
      [
        hookRecord({ event: "PreToolUse", matcher: "*", command: countingScript(counter) }),
        hookRecord({ event: "UserPromptSubmit", command: countingScript(counter) }),
      ],
      { sessionDirectory: own },
    )
    ctx.sessions.set("s2", other)

    await ctx.before({ tool: "shell", input: { command: "echo hi" }, sessionID: "s2", id: "call-other" })
    const event = await ctx.evaluate({
      sessionID: "s2",
      action: "shell",
      resources: [],
      source: { type: "tool", id: "call-other" },
    })
    const prompt = { sessionID: "s2", prompt: { text: "hi" } }
    await ctx.prompt(prompt)

    expect(event.effect).toBe("allow")
    expect(prompt.prompt.text).toBe("hi")
    expect(readCounter(counter)).toBe(0)
  })

  test("a disabled plugin's hooks stop running without re-registration", async () => {
    const counter = path.join(newDir(), "disabled.log")
    const snapshot = snapshotWith([
      hookRecord({ event: "PreToolUse", matcher: "Bash", command: countingScript(counter) }),
    ])
    const ctx = new FakeWiringContext(newDir())
    ctx.sessions.set("s1", ctx.location.directory)
    const cleanup = await registerHooks(ctx, () => snapshot, ctx.location.directory)

    await runPre(ctx, { id: "call-before-disable", tool: "shell", input: { command: "echo one" } })
    expect(readCounter(counter)).toBe(1)

    snapshot.hooks = []
    await runPre(ctx, { id: "call-after-disable", tool: "shell", input: { command: "echo two" } })
    expect(readCounter(counter)).toBe(1)
    await cleanup()
  })

  test("no matching hook spawns no process", async () => {
    const counter = path.join(newDir(), "no-match.log")
    const { ctx } = await wiring([
      hookRecord({ event: "PreToolUse", matcher: "Write", command: countingScript(counter) }),
    ])

    await runPre(ctx, { id: "call-bash", tool: "shell", input: { command: "echo hi" } })
    await ctx.after({
      tool: "write",
      input: { path: "a.txt", content: "x" },
      sessionID: "s1",
      id: "call-post",
      status: "completed",
      result: { content: "ok" },
    })
    await ctx.context({ sessionID: "s1", system: [] })
    await ctx.prompt({ sessionID: "s1", prompt: { text: "hello" } })
    expect(existsSync(counter)).toBe(false)
  })

  test("cleanup disposes every registration", async () => {
    const { ctx, cleanup } = await wiring([
      hookRecord({ event: "PreToolUse", command: hookScript("process.exit(0)") }),
    ])
    await cleanup()
    expect(ctx.callbacks.size).toBe(0)
    expect(ctx.disposed.sort()).toEqual(["context", "evaluate", "execute.after", "execute.before", "prompt"])
  })
})

describe("hookChangeLines", () => {
  const base = hookRecord({ event: "PreToolUse", matcher: "Bash", command: "guard.sh" })

  test("only plugins loaded in the previous snapshot take part", () => {
    const previous = snapshotWith([base], { loaded: ["hooky@market"] })
    const next = snapshotWith(
      [
        { ...base, command: "guard-v2.sh" },
        hookRecord({ event: "PostToolUse", owner: "new@market", namespace: "new", command: "new.sh" }),
      ],
      { loaded: ["hooky@market", "new@market"] },
    )
    const lines = hookChangeLines(previous, next)
    expect(lines.length).toBe(2)
    // A different command is a different record key: removed plus added.
    expect(lines.some((line) => line.includes("hooks removed for hooky@market") && line.includes("guard.sh"))).toBe(true)
    expect(lines.some((line) => line.includes("hooks added for hooky@market") && line.includes("guard-v2.sh"))).toBe(true)
    expect(lines.some((line) => line.includes("new@market"))).toBe(false)
  })

  test("removing hooks from a previously loaded plugin is reported", () => {
    const previous = snapshotWith([base], { loaded: ["hooky@market"] })
    const next = snapshotWith([], { loaded: ["hooky@market"] })
    const lines = hookChangeLines(previous, next)
    expect(lines.length).toBe(1)
    expect(lines[0]).toContain("hooks removed for hooky@market")
  })
})

// Keep the options type referenced so a future helper change stays typed.
const _options: HookOptions = { event: "SessionStart", command: "true" }
void _options
void scriptsDir
