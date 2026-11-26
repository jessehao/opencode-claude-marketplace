import { describe, expect, test } from "bun:test"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import path from "node:path"
import { buildSnapshot } from "../../src/snapshot"
import { diffHooks } from "../../src/hooks"
import type { Config, HookRecord, Snapshot } from "../../src/types"
import { fixture, makeEnv, tempDir } from "../helpers"

const kitRoot = fixture("agent-kit")

// --- temp marketplaces --------------------------------------------------------

interface PluginSpec {
  /** Extra fields on the marketplace entry (hooks, strict, ...). */
  entry?: Record<string, unknown>
  /** Path -> content, relative to the plugin's root directory. */
  files?: Record<string, string>
}

/** A marketplace whose entries have relative sources "./p0", "./p1", ... */
function makeMarket(plugins: PluginSpec[]): string {
  const root = tempDir()
  mkdirSync(path.join(root, ".claude-plugin"))
  const entries = plugins.map((spec, index) => ({ name: `p${index}`, source: `./p${index}`, ...(spec.entry ?? {}) }))
  writeFileSync(path.join(root, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: "m", plugins: entries }))
  plugins.forEach((spec, index) => {
    for (const [rel, content] of Object.entries(spec.files ?? {})) {
      const file = path.join(root, `p${index}`, rel)
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, content)
    }
  })
  return realpathSync(root)
}

function snapOf(root: string, plugins: Record<string, unknown>): Snapshot {
  const marketName = Object.keys(plugins)[0]?.split("@")[1] ?? "m"
  const toggles = []
  for (const [key, value] of Object.entries(plugins)) {
    const [plugin, marketplace] = key.split("@")
    const obj = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {}
    toggles.push({
      key,
      plugin: plugin ?? "",
      marketplace: marketplace ?? "",
      mcp: obj["mcp"] !== false,
      hooks: obj["hooks"] !== false,
      ...(typeof obj["namespace"] === "string" ? { namespace: obj["namespace"] } : {}),
    })
  }
  const config: Config = {
    marketplaces: [{ name: marketName, source: { kind: "local", path: root } }],
    plugins: toggles,
    updateIntervalHours: 24,
  }
  return buildSnapshot(config, makeEnv())
}

function hookFile(eventMap: Record<string, unknown>): string {
  return JSON.stringify({ hooks: eventMap })
}

const command = (cmd: string) => JSON.stringify({ type: "command", command: cmd })

describe("collectHooks (via buildSnapshot)", () => {
  test("agent-kit fixtures: default file plus three declared files, no warnings", () => {
    const snap = snapOf(kitRoot, { "kit@agent-kit": true })
    expect(snap.warnings).toEqual([])
    // Event order follows the sources: guardrails (default location) declares
    // PreToolUse first; memory.json adds SessionStart and PostToolUse.
    expect(snap.hooks.map((h) => h.event)).toEqual([
      "PreToolUse",
      "PreToolUse",
      "PreToolUse",
      "SessionStart",
      "PostToolUse",
      "PostToolUse",
    ])
    const guard = snap.hooks.find((h) => h.command.includes("guard.mjs"))
    expect(guard?.matcher).toBe("Bash|Read|Edit|MultiEdit|Write|NotebookEdit|Grep")
    expect(guard?.timeoutSec).toBe(15)
    expect(guard?.owner).toBe("kit@agent-kit")
    expect(guard?.namespace).toBe("kit")
    expect(guard?.pluginRoot).toBe(path.join(kitRoot, "plugin"))
    expect(guard?.pluginData).toBe("/data/plugin-data/agent-kit--kit")

    const sessionStart = snap.hooks.find((h) => h.event === "SessionStart")
    expect(sessionStart?.matcher).toBeUndefined()
    expect(sessionStart?.timeoutSec).toBe(600)
    const prGate = snap.hooks.find((h) => h.command.includes("pr-review-gate.mjs"))
    expect(prGate?.if).toBe("Bash(gh pr create *)")
    expect(prGate?.timeoutSec).toBe(900)
    const outbound = snap.hooks.find((h) => h.command.includes("outbound-check.mjs"))
    expect(outbound?.matcher).toBe(
      "mcp__.*__(slack_send_message|slack_schedule_message|slack_send_message_draft|addCommentToJiraIssue)",
    )
    const agentLog = snap.hooks.find((h) => h.command.includes("log-agent-dispatch.mjs"))
    expect(agentLog?.matcher).toBe("Agent")
    expect(agentLog?.timeoutSec).toBe(10)
  })

  test("the default hooks/hooks.json alone is enough", () => {
    const root = makeMarket([
      { files: { "hooks/hooks.json": hookFile({ UserPromptSubmit: [{ hooks: [JSON.parse(command("say hi"))] }] }) } },
    ])
    const snap = snapOf(root, { "p0@m": true })
    expect(snap.warnings).toEqual([])
    expect(snap.hooks.length).toBe(1)
    expect(snap.hooks[0]?.event).toBe("UserPromptSubmit")
    expect(snap.hooks[0]?.timeoutSec).toBe(30)
  })

  test("manifest hooks: a path, an inline map and an array mixing both", () => {
    const root = makeMarket([
      {
        files: {
          ".claude-plugin/plugin.json": JSON.stringify({
            name: "p0",
            hooks: [
              "./extra.json",
              { PostToolUse: [{ matcher: "Read", hooks: [JSON.parse(command("inline-read"))] }] },
            ],
          }),
          "extra.json": hookFile({ PreToolUse: [{ matcher: "Bash", hooks: [JSON.parse(command("from-file"))] }] }),
        },
      },
    ])
    const snap = snapOf(root, { "p0@m": true })
    expect(snap.warnings).toEqual([])
    expect(snap.hooks.map((h) => h.command)).toEqual(["from-file", "inline-read"])
  })

  test("without a plugin.json the entry is the manifest and its inline hooks count", () => {
    const root = makeMarket([
      {
        entry: { hooks: { PreToolUse: [{ matcher: "Write", hooks: [JSON.parse(command("entry-hook"))] }] } },
        files: { "hooks/hooks.json": hookFile({ SessionStart: [{ hooks: [JSON.parse(command("default-hook"))] }] }) },
      },
    ])
    const snap = snapOf(root, { "p0@m": true })
    expect(snap.warnings).toEqual([])
    expect(snap.hooks.map((h) => h.command)).toEqual(["default-hook", "entry-hook"])
  })

  test("with a plugin.json the entry's matchers replace the manifest's per event", () => {
    const root = makeMarket([
      {
        entry: {
          hooks: {
            PreToolUse: [{ matcher: "Bash", hooks: [JSON.parse(command("entry-pre"))] }],
            UserPromptSubmit: [{ hooks: [JSON.parse(command("entry-prompt"))] }],
          },
        },
        files: {
          ".claude-plugin/plugin.json": JSON.stringify({
            name: "p0",
            hooks: {
              PreToolUse: [{ matcher: "Read", hooks: [JSON.parse(command("manifest-pre"))] }],
              PostToolUse: [{ matcher: "Edit", hooks: [JSON.parse(command("manifest-post"))] }],
            },
          }),
          // The default location is not "the manifest": it survives replacement.
          "hooks/hooks.json": hookFile({ PreToolUse: [{ matcher: "Write", hooks: [JSON.parse(command("default-pre"))] }] }),
        },
      },
    ])
    const snap = snapOf(root, { "p0@m": true })
    expect(snap.warnings).toEqual([])
    expect(snap.hooks.map((h) => h.command)).toEqual(["default-pre", "entry-pre", "manifest-post", "entry-prompt"])
  })

  test("an entry's hooks outside the inline object form warn and are ignored", () => {
    const root = makeMarket([
      {
        entry: { hooks: "./p0/hooks/hooks.json" },
        files: { "hooks/hooks.json": hookFile({ SessionStart: [{ hooks: [JSON.parse(command("x"))] }] }) },
      },
    ])
    const snap = snapOf(root, { "p0@m": true })
    expect(snap.hooks.map((h) => h.command)).toEqual(["x"])
    expect(snap.warnings.length).toBe(1)
    expect(snap.warnings[0]?.message).toContain("inline object form")
  })

  test("bad JSON in one source warns and skips only that source", () => {
    const root = makeMarket([
      {
        files: {
          ".claude-plugin/plugin.json": JSON.stringify({ name: "p0", hooks: ["./broken.json", "./good.json"] }),
          "broken.json": "{oops",
          "good.json": hookFile({ PostToolUse: [{ hooks: [JSON.parse(command("good"))] }] }),
        },
      },
    ])
    const snap = snapOf(root, { "p0@m": true })
    expect(snap.hooks.map((h) => h.command)).toEqual(["good"])
    expect(snap.warnings.length).toBe(1)
    expect(snap.warnings[0]?.message).toContain("cannot read hooks config")
  })

  test("a hooks file that escapes the plugin root is rejected", () => {
    const root = makeMarket([
      { files: { ".claude-plugin/plugin.json": JSON.stringify({ name: "p0", hooks: ["../outside.json"] }) } },
    ])
    const snap = snapOf(root, { "p0@m": true })
    expect(snap.hooks).toEqual([])
    expect(snap.warnings.length).toBe(1)
    expect(snap.warnings[0]?.message).toContain("escapes the plugin root")
  })

  test("a hooks file without the top-level \"hooks\" wrapper is skipped", () => {
    const root = makeMarket([
      {
        files: {
          ".claude-plugin/plugin.json": JSON.stringify({ name: "p0", hooks: "./bare.json" }),
          "bare.json": JSON.stringify({ PreToolUse: [{ hooks: [JSON.parse(command("x"))] }] }),
        },
      },
    ])
    const snap = snapOf(root, { "p0@m": true })
    expect(snap.hooks).toEqual([])
    expect(snap.warnings.length).toBe(1)
    expect(snap.warnings[0]?.message).toContain('"hooks" object')
  })

  test("one warning each for unsupported events, handler types and fields", () => {
    const root = makeMarket([
      {
        files: {
          "hooks/hooks.json": hookFile({
            Stop: [{ hooks: [JSON.parse(command("never"))] }],
            PermissionRequest: [{ hooks: [JSON.parse(command("never"))] }],
            PostToolUse: [
              {
                matcher: "Write",
                hooks: [
                  { type: "http", url: "https://x.test" },
                  { type: "mcp_tool", server: "s", tool: "t" },
                  { type: "command", command: "fine", asyncRewake: true, once: true, shell: "powershell" },
                ],
              },
            ],
          }),
        },
      },
    ])
    const snap = snapOf(root, { "p0@m": true })
    expect(snap.hooks.map((h) => h.command)).toEqual(["fine"])
    expect(snap.warnings.length).toBe(3)
    const messages = snap.warnings.map((w) => w.message)
    expect(messages.some((m) => m.includes("events phase 2 does not run") && m.includes("Stop") && m.includes("PermissionRequest"))).toBe(true)
    expect(messages.some((m) => m.includes("handler types phase 2 does not run") && m.includes("http") && m.includes("mcp_tool"))).toBe(true)
    expect(messages.some((m) => m.includes("fields phase 2 ignores") && m.includes("asyncRewake") && m.includes("once") && m.includes('shell: "powershell"'))).toBe(true)
    // `once: false` / `asyncRewake: false` are no-ops, not unsupported.
    expect(messages.some((m) => m.includes("never"))).toBe(false)
  })

  test("a handler referencing ${user_config.*} is skipped with a warning", () => {
    const root = makeMarket([
      {
        files: {
          "hooks/hooks.json": hookFile({
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [
                  { type: "command", command: "echo ${user_config.webhook_url}" },
                  { type: "command", command: "node", args: ["${user_config.token}"] },
                  JSON.parse(command("kept")),
                ],
              },
            ],
          }),
        },
      },
    ])
    const snap = snapOf(root, { "p0@m": true })
    expect(snap.hooks.map((h) => h.command)).toEqual(["kept"])
    expect(snap.warnings.length).toBe(2)
    expect(snap.warnings.every((w) => w.message.includes("user_config"))).toBe(true)
  })

  test("SessionStart matchers that can never match warn once; runnable ones do not", () => {
    const root = makeMarket([
      {
        files: {
          "hooks/hooks.json": hookFile({
            SessionStart: [
              { matcher: "resume", hooks: [JSON.parse(command("a"))] },
              { matcher: "clear|compact", hooks: [JSON.parse(command("b"))] },
              { matcher: "startup|resume", hooks: [JSON.parse(command("c"))] },
              { hooks: [JSON.parse(command("d"))] },
            ],
          }),
        },
      },
    ])
    const snap = snapOf(root, { "p0@m": true })
    expect(snap.hooks.length).toBe(4)
    expect(snap.warnings.length).toBe(1)
    expect(snap.warnings[0]?.message).toContain("resume")
    expect(snap.warnings[0]?.message).toContain("clear|compact")
    // "startup|resume" still runs on startup, so it is not listed as dead.
    expect(snap.warnings[0]?.message).not.toContain("startup|resume")
  })

  test("timeouts: per-event defaults, explicit values, and invalid ones", () => {
    const root = makeMarket([
      {
        files: {
          "hooks/hooks.json": hookFile({
            PreToolUse: [{ hooks: [JSON.parse(command("a"))] }],
            UserPromptSubmit: [{ hooks: [{ type: "command", command: "b", timeout: 5 }] }],
            SessionStart: [{ hooks: [{ type: "command", command: "c", timeout: "soon" }] }],
          }),
        },
      },
    ])
    const snap = snapOf(root, { "p0@m": true })
    expect(snap.hooks.find((h) => h.command === "a")?.timeoutSec).toBe(600)
    expect(snap.hooks.find((h) => h.command === "b")?.timeoutSec).toBe(5)
    expect(snap.hooks.find((h) => h.command === "c")?.timeoutSec).toBe(600)
    expect(snap.warnings.length).toBe(1)
    expect(snap.warnings[0]?.message).toContain('"timeout"')
  })

  test("malformed groups and handlers warn and are skipped", () => {
    const root = makeMarket([
      {
        files: {
          "hooks/hooks.json": hookFile({
            PreToolUse: [{ matcher: "Read", hooks: "not an array" }],
            PostToolUse: [{ matcher: "Write", hooks: [{ type: "command" }, "not an object", JSON.parse(command("ok"))] }],
          }),
        },
      },
    ])
    const snap = snapOf(root, { "p0@m": true })
    expect(snap.hooks.map((h) => h.command)).toEqual(["ok"])
    expect(snap.warnings.length).toBe(3)
  })

  test("hooks: false loads the plugin without its hooks or hooks warnings", () => {
    const root = makeMarket([
      { files: { "hooks/hooks.json": "{oops" } },
    ])
    const snap = snapOf(root, { "p0@m": { enabled: true, hooks: false } })
    expect(snap.hooks).toEqual([])
    expect(snap.warnings).toEqual([])
    expect(snap.loaded).toEqual(["p0@m"])
  })
})

describe("diffHooks", () => {
  const base: HookRecord = {
    owner: "writer@sub",
    namespace: "writer",
    event: "PreToolUse",
    matcher: "Bash",
    command: "guard.sh",
    timeoutSec: 600,
    async: false,
    onFailure: "continue",
    pluginRoot: "/root",
    pluginData: "/data",
  }
  const with_ = (overrides: Partial<HookRecord>): HookRecord => ({ ...base, ...overrides })

  test("no changes, no lines", () => {
    expect(diffHooks([base], [with_({})])).toEqual([])
  })

  test("added, removed and changed records are described per owner", () => {
    const prev = [base, with_({ command: "old-format.sh", event: "PostToolUse" })]
    const next = [
      with_({ timeoutSec: 30 }),
      with_({ command: "new-lint.sh" }),
      with_({ owner: "reader@sub", command: "reader-hook.sh" }),
    ]
    const lines = diffHooks(prev, next)
    expect(lines.length).toBe(4)
    expect(lines.some((l) => l.includes("hooks removed for writer@sub") && l.includes("old-format.sh") && l.includes("PostToolUse"))).toBe(true)
    expect(lines.some((l) => l.includes("hooks added for writer@sub") && l.includes("new-lint.sh"))).toBe(true)
    expect(lines.some((l) => l.includes("hooks changed for writer@sub") && l.includes("guard.sh") && l.includes("timeoutSec 600 -> 30"))).toBe(true)
    expect(lines.some((l) => l.includes("hooks added for reader@sub") && l.includes("reader-hook.sh"))).toBe(true)
  })

  test("every differing field of the record is a change", () => {
    const lines = diffHooks([base], [with_({ async: true, onFailure: "block", namespace: "other" })])
    expect(lines.length).toBe(1)
    const line = lines[0] ?? ""
    expect(line).toContain("async false -> true")
    expect(line).toContain('onFailure "continue" -> "block"')
    expect(line).toContain('namespace "writer" -> "other"')
  })
})
