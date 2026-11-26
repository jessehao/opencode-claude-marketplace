import { describe, expect, test } from "bun:test"
import { fromPermissionFallback, matchesIf, matchesMatcher, toClaudeCall } from "../../src/hook-match"
import type { ClaudeToolCall } from "../../src/types"

const ctx = (directory: string, mcpServers: Record<string, string> = {}) => ({
  directory,
  mcpServers: new Map(Object.entries(mcpServers).map(([name, claudeName]) => [name, { claudeName }])),
})

describe("matchesMatcher", () => {
  test("absent, empty and * match everything", () => {
    for (const matcher of [undefined, "", "*"]) {
      expect(matchesMatcher(matcher, "Bash")).toBe(true)
      expect(matchesMatcher(matcher, "mcp__memory__create_entities")).toBe(true)
    }
  })

  test("exact names, | and , lists, with surrounding whitespace", () => {
    expect(matchesMatcher("Bash", "Bash")).toBe(true)
    expect(matchesMatcher("Edit|Write", "Write")).toBe(true)
    expect(matchesMatcher("Edit|Write", "Read")).toBe(false)
    expect(matchesMatcher("Edit, Write", "Edit")).toBe(true)
    expect(matchesMatcher(" Bash | Read ", "Read")).toBe(true)
  })

  test("matching is case-sensitive on the exact path", () => {
    expect(matchesMatcher("Bash", "bash")).toBe(false)
    expect(matchesMatcher("bash", "Bash")).toBe(false)
  })

  test("anything else is an unanchored regular expression", () => {
    expect(matchesMatcher("^Notebook", "NotebookEdit")).toBe(true)
    expect(matchesMatcher("^Notebook", "Edit")).toBe(false)
    expect(matchesMatcher("Edit.*", "NotebookEdit")).toBe(true)
    // A bare server name contains only exact-match characters, so it matches
    // no tool (Claude Code rule: append .* to match a server's tools).
    expect(matchesMatcher("mcp__memory", "mcp__memory__create_entities")).toBe(false)
    expect(matchesMatcher("mcp__memory__.*", "mcp__memory__create_entities")).toBe(true)
  })

  test("an invalid regular expression matches rather than throwing", () => {
    expect(matchesMatcher("mcp__(", "anything")).toBe(true)
  })

  test("SessionStart sources and plugin MCP tool names", () => {
    expect(matchesMatcher("startup", "startup")).toBe(true)
    expect(matchesMatcher("startup|resume", "startup")).toBe(true)
    expect(matchesMatcher("resume|clear", "startup")).toBe(false)
    const outbound = "mcp__.*__(slack_send_message|slack_schedule_message|slack_send_message_draft|addCommentToJiraIssue)"
    expect(matchesMatcher(outbound, "mcp__plugin_kit_slack__slack_send_message")).toBe(true)
    expect(matchesMatcher(outbound, "mcp__slack__slack_send_message")).toBe(true)
    expect(matchesMatcher(outbound, "mcp__plugin_kit_slack__slack_list_channels")).toBe(false)
  })
})

describe("matchesIf", () => {
  const bash = (command: string): ClaudeToolCall => ({ tool_name: "Bash", tool_input: { command } })

  test("absent or empty always runs the hook", () => {
    expect(matchesIf(undefined, bash("git status"))).toBe(true)
    expect(matchesIf("", bash("git status"))).toBe(true)
  })

  test("a bare tool name matches its own tool only", () => {
    expect(matchesIf("Bash", bash("anything"))).toBe(true)
    expect(matchesIf("Bash", { tool_name: "Read", tool_input: {} })).toBe(false)
    expect(matchesIf("Agent", { tool_name: "Agent", tool_input: {} })).toBe(true)
  })

  test("Bash(gh pr create *): hit and miss", () => {
    expect(matchesIf("Bash(gh pr create *)", bash("gh pr create --title x"))).toBe(true)
    expect(matchesIf("Bash(gh pr create *)", bash("gh pr create"))).toBe(false)
    expect(matchesIf("Bash(gh pr create *)", bash("git status"))).toBe(false)
  })

  test("leading VAR=value assignments are stripped", () => {
    expect(matchesIf("Bash(gh pr create *)", bash("FOO=1 gh pr create x"))).toBe(true)
    expect(matchesIf("Bash(gh pr create *)", bash('A=1 B="two words" gh pr create x'))).toBe(true)
    expect(matchesIf("Bash(git *)", bash("FOO=bar git push"))).toBe(true)
  })

  test("each && , || , ; and | segment is tested", () => {
    expect(matchesIf("Bash(git *)", bash("npm test && git push"))).toBe(true)
    expect(matchesIf("Bash(git *)", bash("npm test || git push"))).toBe(true)
    expect(matchesIf("Bash(git *)", bash("cd /tmp; git status"))).toBe(true)
    expect(matchesIf("Bash(git *)", bash("echo hi | git log"))).toBe(true)
    expect(matchesIf("Bash(git *)", bash("npm test && npm run build"))).toBe(false)
  })

  test("$(, backticks and $VAR expansions run the hook regardless", () => {
    expect(matchesIf("Bash(rm *)", bash("echo $(rm -rf /)"))).toBe(true)
    expect(matchesIf("Bash(git push *)", bash("echo $(date)"))).toBe(true)
    expect(matchesIf("Bash(git *)", bash("echo `git rev-parse --is-bare-repository`"))).toBe(true)
    expect(matchesIf("Bash(git *)", bash("cat $MY_FILE"))).toBe(true)
    expect(matchesIf("Bash(git *)", bash("echo ${HOME}"))).toBe(true)
  })

  test("the :* prefix form of permission rules", () => {
    expect(matchesIf("Bash(git diff:*)", bash("git diff --stat"))).toBe(true)
    expect(matchesIf("Bash(git diff:*)", bash("git status"))).toBe(false)
  })

  test("file tools glob on file_path", () => {
    const edit = (file_path: string): ClaudeToolCall => ({ tool_name: "Edit", tool_input: { file_path } })
    expect(matchesIf("Edit(*.ts)", edit("/proj/src/a.ts"))).toBe(true)
    expect(matchesIf("Edit(*.ts)", edit("/proj/src/a.js"))).toBe(false)
    expect(matchesIf("Edit(**/src/**.ts)", edit("/proj/src/deep/a.ts"))).toBe(true)
    expect(matchesIf("Write(/**.md)", { tool_name: "Write", tool_input: { file_path: "/proj/readme.md" } })).toBe(true)
    // A rule naming another tool never matches.
    expect(matchesIf("Edit(*.ts)", { tool_name: "Write", tool_input: { file_path: "/proj/a.ts" } })).toBe(false)
    // No file_path to evaluate: run the hook.
    expect(matchesIf("Edit(*.ts)", { tool_name: "Edit", tool_input: {} })).toBe(true)
  })

  test("a pattern on a tool whose arguments we cannot evaluate runs the hook", () => {
    expect(matchesIf("WebFetch(domain:example.com)", { tool_name: "WebFetch", tool_input: { url: "https://example.com" } })).toBe(true)
    expect(matchesIf("mcp__slack__send_message(*.md)", { tool_name: "mcp__slack__send_message", tool_input: {} })).toBe(true)
  })

  test("rules the evaluator cannot parse run the hook", () => {
    expect(matchesIf("!Bash(git *)", bash("git status"))).toBe(true)
    expect(matchesIf("Bash(git *", bash("git status"))).toBe(true)
    expect(matchesIf("Bash(git *) || Read(*.ts)", bash("git status"))).toBe(true)
  })
})

describe("toClaudeCall", () => {
  const dir = "/proj"

  test("shell -> Bash (workdir is not a Claude field)", () => {
    expect(toClaudeCall("shell", { command: "ls", workdir: "/w", timeout: 5000, background: true }, ctx(dir))).toEqual([
      { tool_name: "Bash", tool_input: { command: "ls", timeout: 5000, run_in_background: true } },
    ])
  })

  test("read -> Read with an absolute file_path", () => {
    expect(toClaudeCall("read", { path: "src/a.ts", offset: 1, limit: 2 }, ctx(dir))).toEqual([
      { tool_name: "Read", tool_input: { file_path: "/proj/src/a.ts", offset: 1, limit: 2 } },
    ])
    expect(toClaudeCall("read", { path: "/abs/a.ts" }, ctx(dir))).toEqual([
      { tool_name: "Read", tool_input: { file_path: "/abs/a.ts" } },
    ])
  })

  test("edit -> Edit with renamed fields", () => {
    expect(
      toClaudeCall("edit", { path: "a.ts", oldString: "x", newString: "y", replaceAll: true }, ctx(dir)),
    ).toEqual([
      { tool_name: "Edit", tool_input: { file_path: "/proj/a.ts", old_string: "x", new_string: "y", replace_all: true } },
    ])
  })

  test("write -> Write", () => {
    expect(toClaudeCall("write", { path: "b.ts", content: "hi" }, ctx(dir))).toEqual([
      { tool_name: "Write", tool_input: { file_path: "/proj/b.ts", content: "hi" } },
    ])
  })

  test("grep -> Grep (include becomes glob), glob -> Glob", () => {
    expect(toClaudeCall("grep", { pattern: "p", path: "src", include: "*.ts" }, ctx(dir))).toEqual([
      { tool_name: "Grep", tool_input: { pattern: "p", path: "/proj/src", glob: "*.ts" } },
    ])
    expect(toClaudeCall("glob", { pattern: "**/*.ts", path: "." }, ctx(dir))).toEqual([
      { tool_name: "Glob", tool_input: { pattern: "**/*.ts", path: "/proj" } },
    ])
  })

  test("webfetch -> WebFetch with an empty prompt, websearch -> WebSearch", () => {
    expect(toClaudeCall("webfetch", { url: "https://x.test", format: "markdown" }, ctx(dir))).toEqual([
      { tool_name: "WebFetch", tool_input: { url: "https://x.test", prompt: "" } },
    ])
    expect(toClaudeCall("websearch", { query: "bun" }, ctx(dir))).toEqual([
      { tool_name: "WebSearch", tool_input: { query: "bun" } },
    ])
  })

  test("subagent -> Agent, question -> AskUserQuestion, skill -> Skill, todowrite -> TodoWrite", () => {
    expect(
      toClaudeCall("subagent", { agent: "explore", description: "d", prompt: "p", sessionID: "ses_1" }, ctx(dir)),
    ).toEqual([{ tool_name: "Agent", tool_input: { subagent_type: "explore", prompt: "p", description: "d" } }])
    expect(
      toClaudeCall("question", { questions: [{ question: "q", header: "h", options: [{ label: "a" }], multiple: true }] }, ctx(dir)),
    ).toEqual([
      {
        tool_name: "AskUserQuestion",
        tool_input: { questions: [{ question: "q", header: "h", options: [{ label: "a" }], multiSelect: true }] },
      },
    ])
    expect(toClaudeCall("skill", { id: "writer-word-count" }, ctx(dir))).toEqual([
      { tool_name: "Skill", tool_input: { skill: "writer-word-count" } },
    ])
    expect(toClaudeCall("todowrite", { todos: [{ id: "1" }] }, ctx(dir))).toEqual([
      { tool_name: "TodoWrite", tool_input: { todos: [{ id: "1" }] } },
    ])
  })

  test("execute (the Code Mode wrapper) hooks nothing", () => {
    expect(toClaudeCall("execute", { code: "return 1" }, ctx(dir))).toEqual([])
  })

  test("patch: Add -> Write, Update -> Edit from the hunks, Delete -> Edit with empty strings", () => {
    const patchText = [
      "*** Begin Patch",
      "*** Add File: new.txt",
      "+hello",
      "+world",
      "*** Update File: src/old.ts",
      "@@ optional hunk header",
      "-foo",
      "+bar",
      " context line",
      "*** Delete File: gone.txt",
      "*** End Patch",
    ].join("\n")
    expect(toClaudeCall("patch", { patchText }, ctx(dir))).toEqual([
      { tool_name: "Write", tool_input: { file_path: "/proj/new.txt", content: "hello\nworld" } },
      { tool_name: "Edit", tool_input: { file_path: "/proj/src/old.ts", old_string: "foo", new_string: "bar" } },
      { tool_name: "Edit", tool_input: { file_path: "/proj/gone.txt", old_string: "", new_string: "" } },
    ])
  })

  test("patch: one call per file, Move to retargets the Update's Edit", () => {
    const patchText = [
      "*** Update File: a.ts",
      "-old",
      "+new",
      "*** Update File: b.ts",
      "*** Move to: moved/b.ts",
      "+added",
      "*** Add File: c.txt",
      "+content",
    ].join("\n")
    expect(toClaudeCall("patch", { patchText }, ctx(dir))).toEqual([
      { tool_name: "Edit", tool_input: { file_path: "/proj/a.ts", old_string: "old", new_string: "new" } },
      { tool_name: "Edit", tool_input: { file_path: "/proj/moved/b.ts", old_string: "", new_string: "added" } },
      { tool_name: "Write", tool_input: { file_path: "/proj/c.txt", content: "content" } },
    ])
  })

  test("MCP tools split by the longest known server name", () => {
    // Both server and tool names may contain "_": the longest prefix wins.
    const servers = { my_server: "my-server", my_server_2: "plugin_kit_my-server-2" }
    expect(toClaudeCall("my_server_2_fetch", { q: 1 }, ctx(dir, servers))).toEqual([
      { tool_name: "mcp__plugin_kit_my-server-2__fetch", tool_input: { q: 1 } },
    ])
    expect(toClaudeCall("my_server_search", {}, ctx(dir, servers))).toEqual([
      { tool_name: "mcp__my-server__search", tool_input: {} },
    ])
  })

  test("a plugin's own server keeps the name OpenCode registered it under", () => {
    expect(toClaudeCall("kit-slack_send_message", { channel: "c" }, ctx(dir, { "kit-slack": "plugin_kit_slack" }))).toEqual([
      { tool_name: "mcp__plugin_kit_slack__send_message", tool_input: { channel: "c" } },
    ])
  })

  test("unknown tools pass through under their OpenCode name, input unchanged", () => {
    expect(toClaudeCall("frobnicate", { x: 1 }, ctx(dir))).toEqual([{ tool_name: "frobnicate", tool_input: { x: 1 } }])
    // An MCP tool with no known server is just an unknown tool.
    expect(toClaudeCall("other_server_tool", { x: 1 }, ctx(dir))).toEqual([
      { tool_name: "other_server_tool", tool_input: { x: 1 } },
    ])
  })

  test("non-object inputs never throw", () => {
    expect(toClaudeCall("shell", "not an object", ctx(dir))).toEqual([{ tool_name: "Bash", tool_input: {} }])
    expect(toClaudeCall("unknown", undefined, ctx(dir))).toEqual([{ tool_name: "unknown", tool_input: {} }])
  })
})

describe("fromPermissionFallback", () => {
  test("shell maps from metadata.input, or from the resource", () => {
    expect(fromPermissionFallback("shell", ["git status"], { input: { command: "git push", background: false } }, "/d")).toEqual([
      { tool_name: "Bash", tool_input: { command: "git push", run_in_background: false } },
    ])
    expect(fromPermissionFallback("shell", ["ls -la"], undefined, "/d")).toEqual([
      { tool_name: "Bash", tool_input: { command: "ls -la" } },
    ])
    expect(fromPermissionFallback("shell", [], {}, "/d")).toEqual([{ tool_name: "Bash", tool_input: {} }])
  })

  test("edit becomes one Edit per resource, with the input's old/new strings", () => {
    expect(
      fromPermissionFallback("edit", ["src/a.ts", "/abs/b.ts"], { input: { oldString: "x", newString: "y" } }, "/d"),
    ).toEqual([
      { tool_name: "Edit", tool_input: { file_path: "/d/src/a.ts", old_string: "x", new_string: "y" } },
      { tool_name: "Edit", tool_input: { file_path: "/abs/b.ts", old_string: "x", new_string: "y" } },
    ])
    // No resource: the input's own path, or an empty call that still matches "Edit".
    expect(fromPermissionFallback("edit", [], { input: { path: "c.ts" } }, "/d")).toEqual([
      { tool_name: "Edit", tool_input: { file_path: "/d/c.ts" } },
    ])
    expect(fromPermissionFallback("edit", [], undefined, "/d")).toEqual([{ tool_name: "Edit", tool_input: {} }])
  })

  test("read becomes Read with the resource as file_path", () => {
    expect(fromPermissionFallback("read", ["src/a.ts"], { input: { offset: 2 } }, "/d")).toEqual([
      { tool_name: "Read", tool_input: { file_path: "/d/src/a.ts", offset: 2 } },
    ])
    expect(fromPermissionFallback("read", [], undefined, "/d")).toEqual([{ tool_name: "Read", tool_input: {} }])
  })

  test("any other action (an MCP <server>_<tool> included) passes through with metadata.input", () => {
    expect(fromPermissionFallback("my_server_fetch", ["*"], { input: { q: 1 } }, "/d")).toEqual([
      { tool_name: "my_server_fetch", tool_input: { q: 1 } },
    ])
    expect(fromPermissionFallback("webfetch", ["https://x.test"], undefined, "/d")).toEqual([
      { tool_name: "webfetch", tool_input: {} },
    ])
  })
})
