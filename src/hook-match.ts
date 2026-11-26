// Tool mapping OpenCode -> Claude, and `matcher` / `if` evaluation
// (docs/contributing/hooks-design.md "Tool mapping" and "Matching"). Pure
// functions; nothing here throws. The rules follow the Claude Code hooks
// reference ("Matcher patterns", "How `if` patterns match Bash commands"), with
// one deliberate simplification: a Bash command containing `$(`, backticks or
// a variable expansion always runs the hook — an `if` may only narrow when a
// hook runs, never hide a command from it.

import path from "node:path"
import { isPlainObject } from "./paths"
import type { ClaudeToolCall } from "./types"

/** Known MCP servers for one call: OpenCode server name -> its Claude-side name. */
export type McpServerNames = ReadonlyMap<string, { claudeName: string }>

export interface ToClaudeCallCtx {
  /** The session's directory: relative paths become absolute against it. */
  directory: string
  /** Every MCP server the hook could see, keyed by OpenCode server name. */
  mcpServers: McpServerNames
}

/**
 * Translate one OpenCode tool call into the Claude `tool_name` / `tool_input`
 * hooks see. A `patch` becomes one call per file; `execute` (the Code Mode
 * wrapper) hooks nothing; an MCP tool splits by the longest known server-name
 * prefix; anything else passes through under its OpenCode name.
 */
export function toClaudeCall(tool: string, input: unknown, ctx: ToClaudeCallCtx): ClaudeToolCall[] {
  try {
    switch (tool) {
      case "shell":
        return [bashCall(input)]
      case "read":
        return [readCall(input, ctx.directory)]
      case "edit":
        return [editCall(input, ctx.directory)]
      case "write":
        return [writeCall(input, ctx.directory)]
      case "patch":
        return patchCalls(input, ctx.directory)
      case "grep":
        return [grepCall(input, ctx.directory)]
      case "glob":
        return [globCall(input, ctx.directory)]
      case "webfetch":
        return [webFetchCall(input)]
      case "websearch":
        return [webSearchCall(input)]
      case "subagent":
        return [agentCall(input)]
      case "question":
        return [questionCall(input)]
      case "skill":
        return [skillCall(input)]
      case "todowrite":
        return [{ tool_name: "TodoWrite", tool_input: fields(input) }]
      case "execute":
        // Code Mode's own calls fire their hooks one by one; the wrapper itself
        // is not a Claude tool and hooks nothing.
        return []
      default:
        return mcpOrPassthrough(tool, input, ctx)
    }
  } catch {
    return [{ tool_name: tool, tool_input: {} }]
  }
}

/**
 * The PreToolUse record for a call that reaches `permission.hook("evaluate")`
 * without an `execute.before` record (docs "Event wiring"): map the action
 * name, read the tool input from `metadata.input` and the paths from
 * `resources`. `edit` covers both Write and Edit, so it becomes Edit; anything
 * else (an MCP `<server>_<tool>` action included) passes through under its
 * action name, since the server list is not available here.
 */
export function fromPermissionFallback(
  action: string,
  resources: string[],
  metadata: unknown,
  directory: string,
): ClaudeToolCall[] {
  try {
    const metaInput = isPlainObject(metadata) ? metadata["input"] : undefined
    const input = isPlainObject(metaInput) ? metaInput : undefined
    if (action === "shell") {
      const toolInput: Record<string, unknown> = {}
      if (input !== undefined) {
        if (input["command"] !== undefined) toolInput["command"] = input["command"]
        if (input["timeout"] !== undefined) toolInput["timeout"] = input["timeout"]
        if (input["background"] !== undefined) toolInput["run_in_background"] = input["background"]
      }
      if (toolInput["command"] === undefined && resources.length > 0) toolInput["command"] = resources[0]
      return [{ tool_name: "Bash", tool_input: toolInput }]
    }
    if (action === "edit") {
      const extra: Record<string, unknown> = {}
      if (input !== undefined) {
        if (input["oldString"] !== undefined) extra["old_string"] = input["oldString"]
        if (input["newString"] !== undefined) extra["new_string"] = input["newString"]
        if (input["replaceAll"] !== undefined) extra["replace_all"] = input["replaceAll"]
      }
      const paths = resources.filter((r) => typeof r === "string" && r.length > 0)
      if (paths.length === 0 && typeof input?.["path"] === "string" && input["path"].length > 0) {
        paths.push(input["path"])
      }
      if (paths.length === 0) return [{ tool_name: "Edit", tool_input: { ...extra } }]
      // A patch asserts one resource per affected file: one Edit per path.
      return paths.map((p) => ({ tool_name: "Edit", tool_input: { file_path: absolute(p, directory), ...extra } }))
    }
    if (action === "read") {
      const toolInput: Record<string, unknown> = {}
      const p = resources.find((r) => typeof r === "string" && r.length > 0)
      if (p !== undefined) toolInput["file_path"] = absolute(p, directory)
      else if (typeof input?.["path"] === "string" && input["path"].length > 0) {
        toolInput["file_path"] = absolute(input["path"], directory)
      }
      if (input !== undefined) {
        if (input["offset"] !== undefined) toolInput["offset"] = input["offset"]
        if (input["limit"] !== undefined) toolInput["limit"] = input["limit"]
      }
      return [{ tool_name: "Read", tool_input: toolInput }]
    }
    return [{ tool_name: action, tool_input: input === undefined ? {} : input }]
  } catch {
    return [{ tool_name: action, tool_input: {} }]
  }
}

/**
 * Claude Code matcher rules ("Matcher patterns"): absent, empty or `*` match
 * everything; a string of only letters, digits, `_`, `-`, spaces, `,` and `|`
 * is an exact name or a `|`/`,`-separated list of them; anything else is an
 * unanchored JavaScript regular expression. An invalid pattern never throws —
 * it matches, so a hook is never hidden by a pattern we cannot evaluate.
 */
export function matchesMatcher(matcher: string | undefined, value: string): boolean {
  try {
    if (matcher === undefined || matcher === "" || matcher === "*") return true
    if (/^[A-Za-z0-9_\- ,|]*$/.test(matcher)) {
      const parts = matcher.split(/[|,]/)
      if (parts.every((p) => p.trim() === "")) return true
      return parts.some((p) => p.trim() === value)
    }
    return new RegExp(matcher).test(value)
  } catch {
    return true
  }
}

/** Claude file tools whose `if` pattern matches `tool_input.file_path`. */
const FILE_TOOLS = new Set(["Read", "Edit", "Write", "MultiEdit", "NotebookEdit"])

/** `$(`, backticks, `$VAR` or `${...}`: a command whose match we cannot predict. */
const EXPANSION_RE = /\$\(|`|\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*/

/**
 * A hook handler's `if` rule (permission-rule syntax). Supported: `Tool` and
 * `Tool(pattern)` — a Bash pattern tests each `&&`/`||`/`;`/`|` segment of the
 * command after leading `VAR=value` assignments are stripped, a file tool's
 * pattern globs `file_path`. Anything the evaluator cannot parse — or a command
 * carrying an expansion — runs the hook. A rule naming a different tool never
 * matches. Never throws.
 */
export function matchesIf(rule: string | undefined, call: ClaudeToolCall): boolean {
  try {
    if (rule === undefined || rule.trim() === "") return true
    const parsed = parseRule(rule)
    if (parsed === undefined) return true
    if (call.tool_name !== parsed.tool) return false
    if (parsed.pattern === undefined) return true
    if (parsed.tool === "Bash") return bashMatches(parsed.pattern, call.tool_input)
    if (FILE_TOOLS.has(parsed.tool)) {
      const filePath = call.tool_input["file_path"]
      if (typeof filePath !== "string") return true
      return globMatches(parsed.pattern, filePath)
    }
    // A pattern on a tool whose arguments we cannot evaluate: run the hook.
    return true
  } catch {
    return true
  }
}

interface IfRule {
  tool: string
  pattern?: string
}

/** `Tool` or `Tool(pattern)`; anything else (negation, rule lists) is unparseable. */
function parseRule(rule: string): IfRule | undefined {
  const trimmed = rule.trim()
  if (trimmed.startsWith("!")) return undefined
  const open = trimmed.indexOf("(")
  if (open === -1) return /^[^()]+$/.test(trimmed) ? { tool: trimmed } : undefined
  if (open === 0) return undefined
  const tool = trimmed.slice(0, open).trim()
  if (tool.length === 0) return undefined
  // The `)` that closes the opening one ends the rule; anything after it is a
  // second rule ("Bash(git *) || Read(*.ts)"), which `if` does not support.
  // Nested parentheses inside the pattern are fine ("Bash(echo (x))").
  let depth = 0
  for (let i = open; i < trimmed.length; i++) {
    const ch = trimmed[i]
    if (ch === "(") depth++
    else if (ch === ")") {
      depth--
      if (depth < 0) return undefined
      if (depth === 0) {
        if (trimmed.slice(i + 1).trim().length > 0) return undefined
        return { tool, pattern: trimmed.slice(open + 1, i) }
      }
    }
  }
  return undefined
}

function bashMatches(pattern: string, toolInput: Record<string, unknown>): boolean {
  const raw = toolInput["command"]
  if (typeof raw !== "string" || raw.length === 0) return true
  // Best-effort filter: an expansion the pattern may depend on runs the hook
  // (Claude Code runs it too when the pattern specifies more than a name).
  if (EXPANSION_RE.test(raw)) return true
  const stripped = raw.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s"']*)\s+)+/, "")
  const segments = stripped
    .replace(/&&/g, ";")
    .replace(/\|\|/g, ";")
    .split(/[;|\n]/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0)
  if (segments.length === 0) return true
  return segments.some((segment) => patternMatches(pattern, segment))
}

/** One pattern against one Bash segment: Claude's `:*` prefix form, else a glob. */
function patternMatches(pattern: string, value: string): boolean {
  if (pattern.endsWith(":*")) return value.startsWith(pattern.slice(0, -2))
  return globMatches(pattern, value)
}

/**
 * A simple glob: `*` (and a run of stars) matches any characters, including the
 * path separator, `?` matches one character, everything else is literal. Claude
 * evaluates file patterns gitignore-style against the working directory; this
 * matcher has no directory, so a star crossing the separator keeps the common
 * patterns (`Edit(*.ts)`, `Edit(**.md)` inside src) working on absolute paths.
 * An invalid pattern matches rather than throwing.
 */
function globMatches(pattern: string, value: string): boolean {
  let source = "^"
  for (const ch of pattern) {
    if (ch === "*") source += "[\\s\\S]*"
    else if (ch === "?") source += "[\\s\\S]"
    else source += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  }
  source += "$"
  try {
    return new RegExp(source).test(value)
  } catch {
    return true
  }
}

// --- tool mapping ------------------------------------------------------------

/** The call's input as a record; a non-object input maps to an empty one. */
function fields(input: unknown): Record<string, unknown> {
  return isPlainObject(input) ? input : {}
}

/** Copy `source[key]` to `target[targetKey]` when the source defines it. */
function copyDefined(source: Record<string, unknown>, key: string, target: Record<string, unknown>, targetKey: string): void {
  if (source[key] !== undefined) target[targetKey] = source[key]
}

/** Relative paths become absolute against the session directory, as Claude passes them. */
function absolute(value: string, directory: string): string {
  if (path.isAbsolute(value)) return value
  return path.resolve(directory, value)
}

function bashCall(input: unknown): ClaudeToolCall {
  const src = fields(input)
  const toolInput: Record<string, unknown> = {}
  copyDefined(src, "command", toolInput, "command")
  copyDefined(src, "timeout", toolInput, "timeout")
  copyDefined(src, "background", toolInput, "run_in_background")
  return { tool_name: "Bash", tool_input: toolInput }
}

function readCall(input: unknown, directory: string): ClaudeToolCall {
  const src = fields(input)
  const toolInput: Record<string, unknown> = {}
  if (typeof src["path"] === "string") toolInput["file_path"] = absolute(src["path"], directory)
  copyDefined(src, "offset", toolInput, "offset")
  copyDefined(src, "limit", toolInput, "limit")
  return { tool_name: "Read", tool_input: toolInput }
}

function editCall(input: unknown, directory: string): ClaudeToolCall {
  const src = fields(input)
  const toolInput: Record<string, unknown> = {}
  if (typeof src["path"] === "string") toolInput["file_path"] = absolute(src["path"], directory)
  copyDefined(src, "oldString", toolInput, "old_string")
  copyDefined(src, "newString", toolInput, "new_string")
  copyDefined(src, "replaceAll", toolInput, "replace_all")
  return { tool_name: "Edit", tool_input: toolInput }
}

function writeCall(input: unknown, directory: string): ClaudeToolCall {
  const src = fields(input)
  const toolInput: Record<string, unknown> = {}
  if (typeof src["path"] === "string") toolInput["file_path"] = absolute(src["path"], directory)
  copyDefined(src, "content", toolInput, "content")
  return { tool_name: "Write", tool_input: toolInput }
}

function grepCall(input: unknown, directory: string): ClaudeToolCall {
  const src = fields(input)
  const toolInput: Record<string, unknown> = {}
  copyDefined(src, "pattern", toolInput, "pattern")
  if (typeof src["path"] === "string") toolInput["path"] = absolute(src["path"], directory)
  copyDefined(src, "include", toolInput, "glob")
  return { tool_name: "Grep", tool_input: toolInput }
}

function globCall(input: unknown, directory: string): ClaudeToolCall {
  const src = fields(input)
  const toolInput: Record<string, unknown> = {}
  copyDefined(src, "pattern", toolInput, "pattern")
  if (typeof src["path"] === "string") toolInput["path"] = absolute(src["path"], directory)
  return { tool_name: "Glob", tool_input: toolInput }
}

function webFetchCall(input: unknown): ClaudeToolCall {
  const src = fields(input)
  const toolInput: Record<string, unknown> = {}
  copyDefined(src, "url", toolInput, "url")
  toolInput["prompt"] = ""
  return { tool_name: "WebFetch", tool_input: toolInput }
}

function webSearchCall(input: unknown): ClaudeToolCall {
  const toolInput: Record<string, unknown> = {}
  copyDefined(fields(input), "query", toolInput, "query")
  return { tool_name: "WebSearch", tool_input: toolInput }
}

function agentCall(input: unknown): ClaudeToolCall {
  const src = fields(input)
  const toolInput: Record<string, unknown> = {}
  copyDefined(src, "agent", toolInput, "subagent_type")
  copyDefined(src, "prompt", toolInput, "prompt")
  copyDefined(src, "description", toolInput, "description")
  return { tool_name: "Agent", tool_input: toolInput }
}

function questionCall(input: unknown): ClaudeToolCall {
  const src = fields(input)
  const toolInput: Record<string, unknown> = {}
  const questions = src["questions"]
  if (Array.isArray(questions)) {
    toolInput["questions"] = questions.map((question) => {
      if (!isPlainObject(question)) return question
      const mapped: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(question)) {
        // OpenCode's `multiple` is Claude's `multiSelect`; the rest keep their names.
        if (key === "multiple") mapped["multiSelect"] = value
        else mapped[key] = value
      }
      return mapped
    })
  } else {
    copyDefined(src, "questions", toolInput, "questions")
  }
  return { tool_name: "AskUserQuestion", tool_input: toolInput }
}

function skillCall(input: unknown): ClaudeToolCall {
  const src = fields(input)
  const toolInput: Record<string, unknown> = {}
  copyDefined(src, "id", toolInput, "skill")
  return { tool_name: "Skill", tool_input: toolInput }
}

/**
 * A `patch` becomes one Claude call per file (docs "Tool mapping"): `Write` for
 * an added file, `Edit` with the hunk's `-`/`+` lines as old/new for an updated
 * one, `Edit` with empty strings for a deleted one. A `*** Move to:` inside an
 * Update section retargets its Edit, since Claude has no rename event.
 */
function patchCalls(input: unknown, directory: string): ClaudeToolCall[] {
  const src = fields(input)
  const text = src["patchText"]
  if (typeof text !== "string" || text.length === 0) return []

  interface Section {
    kind: "add" | "update" | "delete"
    file: string
    content: string[]
    oldLines: string[]
    newLines: string[]
    moveTo?: string
  }
  const sections: Section[] = []
  let current: Section | undefined

  for (const rawLine of text.split(/\r?\n/)) {
    if (rawLine.startsWith("***")) {
      const header = rawLine.slice(3).trimStart()
      if (header.startsWith("Add File:")) {
        current = { kind: "add", file: header.slice("Add File:".length).trim(), content: [], oldLines: [], newLines: [] }
        sections.push(current)
        continue
      }
      if (header.startsWith("Update File:")) {
        current = { kind: "update", file: header.slice("Update File:".length).trim(), content: [], oldLines: [], newLines: [] }
        sections.push(current)
        continue
      }
      if (header.startsWith("Delete File:")) {
        current = { kind: "delete", file: header.slice("Delete File:".length).trim(), content: [], oldLines: [], newLines: [] }
        sections.push(current)
        continue
      }
      if (header.startsWith("Move to:")) {
        if (current !== undefined) current.moveTo = header.slice("Move to:".length).trim()
        continue
      }
      // `*** Begin Patch`, `*** End Patch`, hunk headers and any other
      // `***`-directive end the current section.
      if (header.startsWith("End Patch")) break
      current = undefined
      continue
    }
    if (current === undefined) continue
    if (current.kind === "add") {
      if (rawLine.startsWith("+")) current.content.push(rawLine.slice(1))
      continue
    }
    if (rawLine.startsWith("+")) current.newLines.push(rawLine.slice(1))
    else if (rawLine.startsWith("-")) current.oldLines.push(rawLine.slice(1))
  }

  const calls: ClaudeToolCall[] = []
  for (const section of sections) {
    const file = absolute(section.file, directory)
    if (section.kind === "add") {
      calls.push({ tool_name: "Write", tool_input: { file_path: file, content: section.content.join("\n") } })
      continue
    }
    if (section.kind === "delete") {
      calls.push({ tool_name: "Edit", tool_input: { file_path: file, old_string: "", new_string: "" } })
      continue
    }
    calls.push({
      tool_name: "Edit",
      tool_input: {
        file_path: absolute(section.moveTo ?? section.file, directory),
        old_string: section.oldLines.join("\n"),
        new_string: section.newLines.join("\n"),
      },
    })
  }
  return calls
}

/**
 * An MCP tool is `<server>_<tool>` and both names may contain `_`, so the
 * server part is the longest known name followed by `_`. A server this plugin
 * registered was renamed to `<namespace>-<server>` in OpenCode; the caller says
 * what Claude calls it (`plugin_<namespace>_<server>` for its own, the original
 * name for the user's). With no known prefix the tool passes through unchanged.
 */
function mcpOrPassthrough(tool: string, input: unknown, ctx: ToClaudeCallCtx): ClaudeToolCall[] {
  let best: string | undefined
  for (const name of ctx.mcpServers.keys()) {
    if (tool.startsWith(name + "_") && (best === undefined || name.length > best.length)) best = name
  }
  if (best !== undefined) {
    const rest = tool.slice(best.length + 1)
    if (rest.length > 0) {
      const server = ctx.mcpServers.get(best)
      const claudeName = server !== undefined && server.claudeName.length > 0 ? server.claudeName : best
      return [{ tool_name: `mcp__${claudeName}__${rest}`, tool_input: fields(input) }]
    }
  }
  return [{ tool_name: tool, tool_input: fields(input) }]
}
