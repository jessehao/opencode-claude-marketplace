// MCP server translation (docs/design.md "MCP servers"): Claude Code configs
// from .mcp.json / plugin.json / marketplace entries become OpenCode
// `Mcp` records named `<namespace>-<server>`. Later sources replace earlier
// names. Never throws.

import { readFileSync } from "node:fs"
import { isPlainObject, kebab } from "./paths"
import { redactUrls } from "./redact"
import type { McpSpec } from "./resolve"
import type { McpRecord, Warning } from "./types"

export interface McpInput {
  /** Warning scope for the owning plugin, e.g. `plugin:writer@my-market`. */
  scope: string
  namespace: string
  /** Config sources in merge order. */
  specs: McpSpec[]
  vars: {
    pluginRoot: string
    pluginData: string
    projectDir: string
  }
  /** For `${VAR}` and `${VAR:-default}`. */
  processEnv: Readonly<Record<string, string | undefined>>
}

export interface McpResult {
  /** Keyed by `<namespace>-<server>`. */
  servers: Record<string, McpRecord>
  warnings: Warning[]
}

export function collectMcpServers(input: McpInput): McpResult {
  const warnings: Warning[] = []
  // Server names and translated values come from marketplace files and may
  // contain URLs; nothing reaches the log with credentials in it.
  const warn = (message: string) => warnings.push({ scope: redactUrls(input.scope), message: redactUrls(message) })
  const servers: Record<string, McpRecord> = {}

  for (const spec of input.specs) {
    let map: Record<string, unknown> | undefined
    if ("file" in spec) {
      map = readServerMap(spec.file, warn)
      if (map === undefined) continue
    } else {
      map = spec.inline
    }
    // Two .mcp.json shapes: { "mcpServers": { ... } } or a bare server map.
    const serverMap = isPlainObject(map["mcpServers"]) ? (map["mcpServers"] as Record<string, unknown>) : map
    for (const [name, cfg] of Object.entries(serverMap)) {
      const record = translateServer(name, cfg, input, warn)
      if (record === undefined) continue
      servers[kebab(`${input.namespace}-${name}`)] = record
    }
  }

  return { servers, warnings }
}

function readServerMap(file: string, warn: (m: string) => void): Record<string, unknown> | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"))
  } catch (error) {
    warn(`cannot read MCP config ${file} (${errorMessage(error)}); skipped`)
    return undefined
  }
  if (!isPlainObject(parsed)) {
    warn(`MCP config ${file} is not a JSON object; skipped`)
    return undefined
  }
  return parsed
}

function translateServer(
  name: string,
  cfg: unknown,
  input: McpInput,
  warn: (m: string) => void,
): McpRecord | undefined {
  if (!isPlainObject(cfg)) {
    warn(`MCP server "${name}": config must be an object; skipped`)
    return undefined
  }
  const type = cfg["type"]
  if (type === "sse" || type === "ws") {
    warn(`MCP server "${name}" uses transport "${type}", which phase 1 does not support; skipped`)
    return undefined
  }
  if (type === undefined || type === "stdio") return translateLocal(name, cfg, input, warn)
  if (type === "http") return translateRemote(name, cfg, input, warn)
  warn(`MCP server "${name}" has unknown type ${JSON.stringify(type)}; skipped`)
  return undefined
}

function translateLocal(
  name: string,
  cfg: Record<string, unknown>,
  input: McpInput,
  warn: (m: string) => void,
): McpRecord | undefined {
  const command = substituteValue(cfg["command"], input, `MCP server "${name}"`, warn)
  if (command === undefined) return undefined
  if (command.value.length === 0) {
    warn(`MCP server "${name}": "command" is empty; skipped`)
    return undefined
  }
  if (/\s/.test(command.value)) {
    warn(`MCP server "${name}": command "${command.value}" contains whitespace; it is passed as one executable and will likely fail to start`)
  }

  const args: string[] = []
  const rawArgs = cfg["args"]
  if (rawArgs !== undefined) {
    if (!Array.isArray(rawArgs)) {
      warn(`MCP server "${name}": "args" must be an array; skipped`)
      return undefined
    }
    for (const raw of rawArgs) {
      const arg = substituteValue(raw, input, `MCP server "${name}"`, warn)
      if (arg === undefined) return undefined
      args.push(arg.value)
    }
  }

  const environment: Record<string, string> = {
    CLAUDE_PLUGIN_ROOT: input.vars.pluginRoot,
    CLAUDE_PLUGIN_DATA: input.vars.pluginData,
    CLAUDE_PROJECT_DIR: input.vars.projectDir,
  }
  const rawEnv = cfg["env"]
  if (rawEnv !== undefined) {
    if (!isPlainObject(rawEnv)) {
      warn(`MCP server "${name}": "env" must be an object; skipped`)
      return undefined
    }
    for (const [key, raw] of Object.entries(rawEnv)) {
      const value = substituteValue(raw, input, `MCP server "${name}" (env ${key})`, warn)
      if (value === undefined) return undefined
      environment[key] = value.value
    }
  }

  let cwd: string | undefined
  const rawCwd = cfg["cwd"]
  if (rawCwd !== undefined) {
    const value = substituteValue(rawCwd, input, `MCP server "${name}" (cwd)`, warn)
    if (value === undefined) return undefined
    cwd = value.value
  }

  const record: McpRecord = {
    type: "local",
    command: [command.value, ...args],
    environment,
    ...(cwd !== undefined && cwd.length > 0 ? { cwd } : {}),
  }
  return record
}

function translateRemote(
  name: string,
  cfg: Record<string, unknown>,
  input: McpInput,
  warn: (m: string) => void,
): McpRecord | undefined {
  const url = substituteValue(cfg["url"], input, `MCP server "${name}" (url)`, warn)
  if (url === undefined) return undefined
  if (url.value.length === 0) {
    warn(`MCP server "${name}": "url" is empty; skipped`)
    return undefined
  }

  let headers: Record<string, string> | undefined
  const rawHeaders = cfg["headers"]
  if (rawHeaders !== undefined) {
    if (!isPlainObject(rawHeaders)) {
      warn(`MCP server "${name}": "headers" must be an object; skipped`)
      return undefined
    }
    headers = {}
    for (const [key, raw] of Object.entries(rawHeaders)) {
      const value = substituteValue(raw, input, `MCP server "${name}" (header ${key})`, warn)
      if (value === undefined) return undefined
      headers[key] = value.value
    }
  }

  const record: McpRecord = {
    type: "remote",
    url: url.value,
    ...(headers !== undefined ? { headers } : {}),
  }
  return record
}

interface Substituted {
  value: string
}

/**
 * Substitute `${CLAUDE_PLUGIN_ROOT}`, `${CLAUDE_PLUGIN_DATA}`,
 * `${CLAUDE_PROJECT_DIR}`, `${VAR}` and `${VAR:-default}` (from processEnv at
 * snapshot time) in one string field. `${user_config.KEY}` cannot be resolved
 * in phase 1, and an unset `${VAR}` without default makes the server fail;
 * either way the whole server is skipped and the caller has already warned.
 */
function substituteValue(
  raw: unknown,
  input: McpInput,
  label: string,
  warn: (m: string) => void,
): Substituted | undefined {
  let text: string
  if (typeof raw === "string") text = raw
  else if (typeof raw === "number" || typeof raw === "boolean") text = String(raw)
  else {
    warn(`${label}: string expected, got ${raw === null ? "null" : typeof raw}; server skipped`)
    return undefined
  }

  let failed = false
  const result = text.replace(/\$\{([^}]*)\}/g, (whole, inner: string) => {
    const substitution = substituteVariable(inner, input)
    if (substitution === undefined) {
      warn(`${label}: cannot resolve ${whole}; server skipped`)
      failed = true
      return whole
    }
    return substitution
  })
  return failed ? undefined : { value: result }
}

function substituteVariable(inner: string, input: McpInput): string | undefined {
  if (inner === "CLAUDE_PLUGIN_ROOT") return input.vars.pluginRoot
  if (inner === "CLAUDE_PLUGIN_DATA") return input.vars.pluginData
  if (inner === "CLAUDE_PROJECT_DIR") return input.vars.projectDir
  if (inner.startsWith("user_config.")) return undefined // phase 1 has no userConfig
  const match = /^([A-Za-z_][A-Za-z0-9_]*)(?::-(.*))?$/.exec(inner)
  if (match === null) return undefined
  const name = match[1] ?? ""
  const fallback = match[2]
  const value = input.processEnv[name]
  if (fallback !== undefined) {
    // POSIX `:-`: the default applies when the variable is unset or empty.
    if (value === undefined || value === "") return fallback
    return value
  }
  if (value === undefined) return undefined
  return value
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
