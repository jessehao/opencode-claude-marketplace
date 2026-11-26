// Table-driven tests for the pure part of src/hook-runner.ts.
// The expected behaviour follows "Exit code output", "Exit code 2 behavior per
// event", "JSON output", "Add context for Claude" and "Decision control".

import { describe, expect, test } from "bun:test"
import {
  combineOutcomes,
  interpretHookResult,
  type HookRunResult,
} from "../../src/hook-runner.ts"
import type { HookEvent, HookRecord } from "../../src/types.ts"

const EVENTS: HookEvent[] = ["PreToolUse", "PostToolUse", "SessionStart", "UserPromptSubmit"]

function record(event: HookEvent, overrides?: Partial<HookRecord>): HookRecord {
  return {
    owner: "test-plugin@test-market",
    namespace: "test-plugin",
    event,
    timeoutSec: 10,
    async: false,
    onFailure: "continue",
    pluginRoot: "/plugin-root",
    pluginData: "/plugin-data",
    command: "hook",
    ...overrides,
  }
}

function result(overrides: Partial<HookRunResult>): HookRunResult {
  return {
    exitCode: 0,
    stdout: "",
    stderr: "",
    timedOut: false,
    failedToStart: false,
    durationMs: 1,
    ...overrides,
  }
}

function json(value: unknown): string {
  return JSON.stringify(value)
}

describe("exit code 0: plain stdout", () => {
  for (const event of EVENTS) {
    test(`${event}`, () => {
      const outcome = interpretHookResult(
        event,
        record(event),
        result({ exitCode: 0, stdout: "hello\n" }),
      )
      if (event === "SessionStart" || event === "UserPromptSubmit") {
        expect(outcome.context).toBe("hello")
      } else {
        expect(outcome.context).toBeUndefined()
      }
      expect(outcome.failure).toBeUndefined()
      expect(outcome.block).toBeUndefined()
      expect(outcome.ask).toBeUndefined()
      expect(outcome.ignored).toEqual([])
    })
  }

  test("empty stdout produces no context", () => {
    const outcome = interpretHookResult(
      "UserPromptSubmit",
      record("UserPromptSubmit"),
      result({ exitCode: 0, stdout: "   \n" }),
    )
    expect(outcome.context).toBeUndefined()
    expect(outcome.failure).toBeUndefined()
  })
})

describe("exit code 0: JSON output", () => {
  for (const event of EVENTS) {
    test(`${event} additionalContext becomes context`, () => {
      const outcome = interpretHookResult(
        event,
        record(event),
        result({
          exitCode: 0,
          stdout: json({
            hookSpecificOutput: { hookEventName: event, additionalContext: "from json" },
          }),
        }),
      )
      expect(outcome.context).toBe("from json")
      expect(outcome.failure).toBeUndefined()
    })
  }

  test("PreToolUse permissionDecision deny blocks with its reason", () => {
    const outcome = interpretHookResult(
      "PreToolUse",
      record("PreToolUse"),
      result({
        exitCode: 0,
        stdout: json({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: "no writes",
          },
        }),
      }),
    )
    expect(outcome.block).toBe("no writes")
    expect(outcome.ask).toBeUndefined()
  })

  test("PreToolUse permissionDecision ask asks with its reason", () => {
    const outcome = interpretHookResult(
      "PreToolUse",
      record("PreToolUse"),
      result({
        exitCode: 0,
        stdout: json({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "ask",
            permissionDecisionReason: "check this",
          },
        }),
      }),
    )
    expect(outcome.ask).toBe("check this")
    expect(outcome.block).toBeUndefined()
  })

  test("PreToolUse permissionDecision allow is ignored", () => {
    const outcome = interpretHookResult(
      "PreToolUse",
      record("PreToolUse"),
      result({
        exitCode: 0,
        stdout: json({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "allow",
            permissionDecisionReason: "looks safe",
          },
        }),
      }),
    )
    expect(outcome.block).toBeUndefined()
    expect(outcome.ask).toBeUndefined()
    expect(outcome.ignored).toHaveLength(1)
    expect(outcome.ignored[0]).toContain('permissionDecision "allow"')
    expect(outcome.ignored[0]).toContain("looks safe")
  })

  test("PreToolUse permissionDecision defer is ignored", () => {
    const outcome = interpretHookResult(
      "PreToolUse",
      record("PreToolUse"),
      result({
        exitCode: 0,
        stdout: json({
          hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer" },
        }),
      }),
    )
    expect(outcome.block).toBeUndefined()
    expect(outcome.ask).toBeUndefined()
    expect(outcome.ignored).toHaveLength(1)
    expect(outcome.ignored[0]).toContain('"defer"')
  })

  for (const event of ["PreToolUse", "PostToolUse", "UserPromptSubmit"] as HookEvent[]) {
    test(`${event} top-level decision block blocks with reason`, () => {
      const outcome = interpretHookResult(
        event,
        record(event),
        result({ exitCode: 0, stdout: json({ decision: "block", reason: "stop it" }) }),
      )
      expect(outcome.block).toBe("stop it")
    })
  }

  test("SessionStart top-level decision block is ignored", () => {
    const outcome = interpretHookResult(
      "SessionStart",
      record("SessionStart"),
      result({ exitCode: 0, stdout: json({ decision: "block", reason: "nope" }) }),
    )
    expect(outcome.block).toBeUndefined()
    expect(outcome.ignored.some((line) => line.includes("not supported on SessionStart"))).toBe(true)
  })

  test("unsupported universal and rewriting fields each produce an ignored line", () => {
    const outcome = interpretHookResult(
      "PreToolUse",
      record("PreToolUse"),
      result({
        exitCode: 0,
        stdout: json({
          continue: false,
          stopReason: "because",
          suppressOutput: true,
          systemMessage: "hello user",
          terminalSequence: "\u0007",
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            updatedInput: { command: "echo changed" },
          },
        }),
      }),
    )
    expect(outcome.ignored).toHaveLength(6)
    expect(outcome.ignored.some((line) => line.includes('"continue": false'))).toBe(true)
    expect(outcome.ignored.some((line) => line.includes('"stopReason"'))).toBe(true)
    expect(outcome.ignored.some((line) => line.includes('"suppressOutput"'))).toBe(true)
    expect(outcome.ignored.some((line) => line.includes('"systemMessage"'))).toBe(true)
    expect(outcome.ignored.some((line) => line.includes('"terminalSequence"'))).toBe(true)
    expect(outcome.ignored.some((line) => line.includes('"updatedInput"'))).toBe(true)
  })

  test("PostToolUse updatedToolOutput is ignored", () => {
    const outcome = interpretHookResult(
      "PostToolUse",
      record("PostToolUse"),
      result({
        exitCode: 0,
        stdout: json({
          hookSpecificOutput: {
            hookEventName: "PostToolUse",
            updatedToolOutput: { output: "rewritten" },
          },
        }),
      }),
    )
    expect(outcome.ignored.some((line) => line.includes('"updatedToolOutput"'))).toBe(true)
  })

  test("SessionStart-only fields are ignored", () => {
    const outcome = interpretHookResult(
      "SessionStart",
      record("SessionStart"),
      result({
        exitCode: 0,
        stdout: json({
          hookSpecificOutput: {
            hookEventName: "SessionStart",
            initialUserMessage: "first",
            sessionTitle: "title",
            watchPaths: ["/a"],
            reloadSkills: true,
          },
        }),
      }),
    )
    expect(outcome.ignored).toHaveLength(4)
  })

  test("PreToolUse permissionDecision beats the deprecated top-level decision", () => {
    const outcome = interpretHookResult(
      "PreToolUse",
      record("PreToolUse"),
      result({
        exitCode: 0,
        stdout: json({
          decision: "block",
          reason: "old",
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: "new",
          },
        }),
      }),
    )
    expect(outcome.block).toBe("new")
  })

  test("pretty-printed JSON is still JSON output", () => {
    const output = `\n{\n  "hookSpecificOutput": {\n    "hookEventName": "UserPromptSubmit",\n    "additionalContext": "pretty"\n  }\n}\n`
    const outcome = interpretHookResult(
      "UserPromptSubmit",
      record("UserPromptSubmit"),
      result({ exitCode: 0, stdout: output }),
    )
    expect(outcome.context).toBe("pretty")
  })

  test("additionalContext over 10,000 characters is truncated with a note", () => {
    const text = "a".repeat(12_000)
    const outcome = interpretHookResult(
      "SessionStart",
      record("SessionStart"),
      result({
        exitCode: 0,
        stdout: json({
          hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text },
        }),
      }),
    )
    expect(outcome.context?.startsWith("a".repeat(10_000))).toBe(true)
    expect(outcome.context).toContain("truncated")
  })

  test("plain stdout over 10,000 characters is truncated with a note", () => {
    const outcome = interpretHookResult(
      "UserPromptSubmit",
      record("UserPromptSubmit"),
      result({ exitCode: 0, stdout: "b".repeat(12_000) }),
    )
    expect(outcome.context?.startsWith("b".repeat(10_000))).toBe(true)
    expect(outcome.context).toContain("truncated")
  })
})

describe("JSON output detection (exit code 0)", () => {
  test("a JSON array is plain text", () => {
    const outcome = interpretHookResult(
      "UserPromptSubmit",
      record("UserPromptSubmit"),
      result({ exitCode: 0, stdout: "[1, 2]" }),
    )
    expect(outcome.context).toBe("[1, 2]")
    expect(outcome.failure).toBeUndefined()
  })

  test("a quoted JSON string is plain text", () => {
    const outcome = interpretHookResult(
      "UserPromptSubmit",
      record("UserPromptSubmit"),
      result({ exitCode: 0, stdout: '"hello"' }),
    )
    expect(outcome.context).toBe('"hello"')
  })

  test("text that starts with { but does not end with } is plain text", () => {
    const output = '{"decision": "block"}\ntrailing'
    const outcome = interpretHookResult(
      "UserPromptSubmit",
      record("UserPromptSubmit"),
      result({ exitCode: 0, stdout: output }),
    )
    expect(outcome.context).toBe(output)
    expect(outcome.failure).toBeUndefined()
  })

  test("several empty JSON objects are plain text", () => {
    const output = "{}\n{}"
    const outcome = interpretHookResult(
      "UserPromptSubmit",
      record("UserPromptSubmit"),
      result({ exitCode: 0, stdout: output }),
    )
    expect(outcome.context).toBe(output)
    expect(outcome.failure).toBeUndefined()
  })

  test("several JSON objects that set fields are a parse failure", () => {
    const outcome = interpretHookResult(
      "UserPromptSubmit",
      record("UserPromptSubmit"),
      result({ exitCode: 0, stdout: '{"decision":"block"}\n{"reason":"x"}' }),
    )
    expect(outcome.failure).toContain("invalid JSON")
    expect(outcome.context).toBeUndefined()
  })

  test("a broken object is a parse failure, not plain text", () => {
    const outcome = interpretHookResult(
      "SessionStart",
      record("SessionStart"),
      result({ exitCode: 0, stdout: '{"a": }' }),
    )
    expect(outcome.failure).toContain("invalid JSON")
    expect(outcome.context).toBeUndefined()
  })

  test("a wrong field type fails schema validation", () => {
    const outcome = interpretHookResult(
      "SessionStart",
      record("SessionStart"),
      result({ exitCode: 0, stdout: json({ continue: "no" }) }),
    )
    expect(outcome.failure).toContain("invalid JSON")
  })

  test("hookSpecificOutput without hookEventName fails schema validation", () => {
    const outcome = interpretHookResult(
      "SessionStart",
      record("SessionStart"),
      result({
        exitCode: 0,
        stdout: json({ hookSpecificOutput: { additionalContext: "x" } }),
      }),
    )
    expect(outcome.failure).toContain("invalid JSON")
  })

  test("a hookEventName for another event fails schema validation", () => {
    const outcome = interpretHookResult(
      "SessionStart",
      record("SessionStart"),
      result({
        exitCode: 0,
        stdout: json({
          hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "x" },
        }),
      }),
    )
    expect(outcome.failure).toContain("invalid JSON")
  })

  test("an unknown permissionDecision fails schema validation", () => {
    const outcome = interpretHookResult(
      "PreToolUse",
      record("PreToolUse"),
      result({
        exitCode: 0,
        stdout: json({
          hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "maybe" },
        }),
      }),
    )
    expect(outcome.failure).toContain("invalid JSON")
  })
})

describe("exit code 2", () => {
  for (const event of ["PreToolUse", "PostToolUse", "UserPromptSubmit"] as HookEvent[]) {
    test(`${event} blocks with stderr`, () => {
      const outcome = interpretHookResult(
        event,
        record(event),
        result({ exitCode: 2, stderr: "blocked reason\n" }),
      )
      expect(outcome.block).toBe("blocked reason")
      expect(outcome.failure).toBeUndefined()
      expect(outcome.context).toBeUndefined()
    })
  }

  test("SessionStart only records the stderr", () => {
    const outcome = interpretHookResult(
      "SessionStart",
      record("SessionStart"),
      result({ exitCode: 2, stderr: "heads up" }),
    )
    expect(outcome.block).toBeUndefined()
    expect(outcome.context).toBeUndefined()
    expect(outcome.failure).toContain("heads up")
  })

  test("exit 2 with empty stderr still blocks", () => {
    const outcome = interpretHookResult(
      "PreToolUse",
      record("PreToolUse"),
      result({ exitCode: 2 }),
    )
    expect(outcome.block).toBeDefined()
  })
})

describe("other exit codes", () => {
  for (const event of EVENTS) {
    test(`${event} plain stdout is a non-blocking failure`, () => {
      const outcome = interpretHookResult(
        event,
        record(event),
        result({ exitCode: 1, stdout: "warning", stderr: "boom" }),
      )
      expect(outcome.failure).toContain("exited with code 1")
      expect(outcome.failure).toContain("boom")
      expect(outcome.block).toBeUndefined()
      expect(outcome.ask).toBeUndefined()
      expect(outcome.context).toBeUndefined()
    })
  }

  test("a valid JSON object on another exit code still applies its fields", () => {
    const outcome = interpretHookResult(
      "UserPromptSubmit",
      record("UserPromptSubmit"),
      result({
        exitCode: 1,
        stdout: json({ decision: "block", reason: "policy" }),
      }),
    )
    expect(outcome.failure).toContain("exited with code 1")
    expect(outcome.block).toBe("policy")
  })

  test("invalid JSON on another exit code adds no decision", () => {
    const outcome = interpretHookResult(
      "UserPromptSubmit",
      record("UserPromptSubmit"),
      result({ exitCode: 3, stdout: "{" }),
    )
    expect(outcome.failure).toContain("exited with code 3")
    expect(outcome.block).toBeUndefined()
    expect(outcome.context).toBeUndefined()
  })
})

describe("failures and onFailure: block", () => {
  for (const event of ["PreToolUse", "PostToolUse", "UserPromptSubmit"] as HookEvent[]) {
    test(`${event} blocks when the hook cannot start`, () => {
      const outcome = interpretHookResult(
        event,
        record(event, { onFailure: "block" }),
        result({ failedToStart: true, stderr: "ENOENT", exitCode: undefined }),
      )
      expect(outcome.failure).toContain("failed to start")
      expect(outcome.block).toContain("failed to start")
    })
  }

  test("SessionStart records but cannot block a failure", () => {
    const outcome = interpretHookResult(
      "SessionStart",
      record("SessionStart", { onFailure: "block" }),
      result({ timedOut: true, exitCode: undefined }),
    )
    expect(outcome.failure).toContain("timed out")
    expect(outcome.block).toBeUndefined()
  })

  test("onFailure: continue leaves a timeout non-blocking", () => {
    const outcome = interpretHookResult(
      "PreToolUse",
      record("PreToolUse"),
      result({ timedOut: true, exitCode: undefined }),
    )
    expect(outcome.failure).toContain("timed out")
    expect(outcome.block).toBeUndefined()
  })

  test("onFailure: block uses stderr as the block reason when present", () => {
    const outcome = interpretHookResult(
      "PreToolUse",
      record("PreToolUse", { onFailure: "block" }),
      result({ exitCode: 1, stderr: "crash detail" }),
    )
    expect(outcome.block).toBe("crash detail")
    expect(outcome.failure).toContain("exited with code 1")
  })

  test("onFailure: block turns invalid JSON into a block", () => {
    const outcome = interpretHookResult(
      "UserPromptSubmit",
      record("UserPromptSubmit", { onFailure: "block" }),
      result({ exitCode: 0, stdout: '{"a":}' }),
    )
    expect(outcome.failure).toContain("invalid JSON")
    expect(outcome.block).toContain("invalid JSON")
  })
})

describe("combineOutcomes", () => {
  test("deny wins over ask, contexts join in order, ignored and failures collect", () => {
    const combined = combineOutcomes([
      {
        block: "first deny",
        ask: "first ask",
        context: "one",
        ignored: ["i1"],
        failure: "f1",
      },
      {
        block: "second deny",
        ask: "second ask",
        context: "two",
        ignored: ["i2", "i3"],
      },
    ])
    expect(combined.block).toBe("first deny\nsecond deny")
    expect(combined.ask).toBeUndefined()
    expect(combined.context).toBe("one\ntwo")
    expect(combined.ignored).toEqual(["i1", "i2", "i3"])
    expect(combined.failure).toBe("f1")
  })

  test("ask is kept when nothing blocks", () => {
    const combined = combineOutcomes([
      { ask: "why", context: "c1", ignored: [] },
      { ask: "why not", ignored: [] },
    ])
    expect(combined.ask).toBe("why\nwhy not")
    expect(combined.block).toBeUndefined()
    expect(combined.context).toBe("c1")
  })

  test("an empty list is an empty outcome", () => {
    expect(combineOutcomes([])).toEqual({ ignored: [] })
  })
})

describe("exit code x stdout kind matrix", () => {
  const validJson = (event: HookEvent) =>
    json({ hookSpecificOutput: { hookEventName: event, additionalContext: "ctx" } })

  for (const event of EVENTS) {
    test(`${event}: exit 0 + invalid JSON is a failure, not context`, () => {
      const outcome = interpretHookResult(
        event,
        record(event),
        result({ exitCode: 0, stdout: '{"a":}' }),
      )
      expect(outcome.failure).toContain("invalid JSON")
      expect(outcome.context).toBeUndefined()
      expect(outcome.block).toBeUndefined()
    })

    test(`${event}: exit 1 + plain text is a failure with no decision`, () => {
      const outcome = interpretHookResult(
        event,
        record(event),
        result({ exitCode: 1, stdout: "text", stderr: "why" }),
      )
      expect(outcome.failure).toContain("exited with code 1")
      expect(outcome.block).toBeUndefined()
      expect(outcome.ask).toBeUndefined()
      expect(outcome.context).toBeUndefined()
    })

    test(`${event}: exit 1 + valid JSON records the failure and applies the fields`, () => {
      const outcome = interpretHookResult(
        event,
        record(event),
        result({ exitCode: 1, stdout: validJson(event) }),
      )
      expect(outcome.failure).toContain("exited with code 1")
      expect(outcome.context).toBe("ctx")
    })

    test(`${event}: exit 1 + invalid JSON is only a failure`, () => {
      const outcome = interpretHookResult(
        event,
        record(event),
        result({ exitCode: 1, stdout: '{"a":}' }),
      )
      expect(outcome.failure).toContain("exited with code 1")
      expect(outcome.context).toBeUndefined()
      expect(outcome.block).toBeUndefined()
    })

    test(`${event}: exit 2 keeps stderr as the reason for every stdout kind`, () => {
      for (const stdout of ["text", validJson(event), '{"a":}']) {
        const outcome = interpretHookResult(
          event,
          record(event),
          result({ exitCode: 2, stdout, stderr: "stop" }),
        )
        if (event === "SessionStart") {
          expect(outcome.block).toBeUndefined()
          expect(outcome.failure).toContain("stop")
        } else {
          expect(outcome.block).toBe("stop")
          expect(outcome.failure).toBeUndefined()
        }
      }
    })
  }
})

