import { describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { collectMcpServers } from "../../src/mcp"
import type { McpSpec } from "../../src/resolve"
import { tempDir } from "../helpers"

function collect(specs: McpSpec[], processEnv: Record<string, string | undefined> = {}) {
  return collectMcpServers({
    scope: "plugin:p@m",
    namespace: "p",
    specs,
    vars: { pluginRoot: "/plugins/p", pluginData: "/data/p", projectDir: "/proj" },
    processEnv,
  })
}

function specFile(content: string): McpSpec {
  const dir = tempDir()
  writeFileSync(path.join(dir, "servers.json"), content)
  return { file: path.join(dir, "servers.json") }
}

describe("collectMcpServers", () => {
  test("reads both .mcp.json shapes", () => {
    const wrapped = specFile(JSON.stringify({ mcpServers: { echo: { command: "node", args: ["s.js"] } } }))
    const bare = specFile(JSON.stringify({ echo: { command: "node", args: ["s.js"] } }))
    expect(collect([wrapped]).servers).toEqual(collect([bare]).servers)
    expect(collect([wrapped]).servers["p-echo"]).toEqual({
      type: "local",
      command: ["node", "s.js"],
      environment: { CLAUDE_PLUGIN_ROOT: "/plugins/p", CLAUDE_PLUGIN_DATA: "/data/p", CLAUDE_PROJECT_DIR: "/proj" },
    })
  })

  test("translates stdio servers, merging env and exporting the three variables", () => {
    const { servers, warnings } = collect([
      {
        inline: {
          tool: {
            command: "node",
            args: ["${CLAUDE_PLUGIN_ROOT}/s.js"],
            env: { MODE: "fast", HOME_OVERRIDE: "${CLAUDE_PROJECT_DIR}" },
            cwd: "${CLAUDE_PLUGIN_DATA}",
          },
        },
      },
    ])
    expect(warnings).toEqual([])
    expect(servers["p-tool"]).toEqual({
      type: "local",
      command: ["node", "/plugins/p/s.js"],
      environment: {
        CLAUDE_PLUGIN_ROOT: "/plugins/p",
        CLAUDE_PLUGIN_DATA: "/data/p",
        CLAUDE_PROJECT_DIR: "/proj",
        MODE: "fast",
        HOME_OVERRIDE: "/proj",
      },
      cwd: "/data/p",
    })
  })

  test("translates http servers with substituted url and headers", () => {
    const { servers, warnings } = collect([
      { inline: { api: { type: "http", url: "https://${HOST}/v1", headers: { Auth: "bearer ${TOKEN}" } } } },
    ], { HOST: "api.example.com", TOKEN: "t0k" })
    expect(warnings).toEqual([])
    expect(servers["p-api"]).toEqual({ type: "remote", url: "https://api.example.com/v1", headers: { Auth: "bearer t0k" } })
  })

  test("later sources replace earlier server names", () => {
    const { servers } = collect([
      { inline: { dup: { command: "first" } } },
      { inline: { dup: { command: "second" } } },
    ])
    expect(servers["p-dup"]?.type === "local" && servers["p-dup"].command[0] === "second").toBe(true)
  })

  test("sse and ws transports are skipped with warnings", () => {
    const { servers, warnings } = collect([
      { inline: { a: { type: "sse", url: "https://x" }, b: { type: "ws", url: "https://y" }, c: { command: "ok" } } },
    ])
    expect(Object.keys(servers)).toEqual(["p-c"])
    expect(warnings.length).toBe(2)
    expect(warnings.map((w) => w.message).some((m) => m.includes('"a" uses transport "sse"'))).toBe(true)
  })

  test("${VAR}: set, unset, and default forms", () => {
    const inline: McpSpec = {
      inline: {
        set: { command: "${SET_VAR}" },
        unset: { command: "${MISSING_VAR}" },
        defaulted: { command: "${MISSING_VAR:-/opt/default}" },
        emptyDefault: { command: "${EMPTY_VAR:-/opt/fallback}" },
      },
    }
    const { servers, warnings } = collect([inline], { SET_VAR: "/usr/bin/tool", EMPTY_VAR: "" })
    expect(servers["p-set"]?.type === "local" && servers["p-set"].command[0]).toBe("/usr/bin/tool")
    expect(servers["p-unset"]).toBeUndefined()
    expect(servers["p-defaulted"]?.type === "local" && servers["p-defaulted"].command[0]).toBe("/opt/default")
    // POSIX :- semantics: an empty value also takes the default.
    expect(servers["p-emptydefault"]?.type === "local" && servers["p-emptydefault"].command[0]).toBe("/opt/fallback")
    expect(warnings.length).toBe(1)
    expect(warnings[0]?.message).toContain("MISSING_VAR")
  })

  test("${user_config.KEY} skips the server and names the key", () => {
    const { servers, warnings } = collect([
      { inline: { personal: { command: "node", env: { TOKEN: "${user_config.api_token}" } } } },
    ])
    expect(servers).toEqual({})
    expect(warnings.length).toBe(1)
    expect(warnings[0]?.message).toContain("${user_config.api_token}")
  })

  test("command with whitespace warns but still registers", () => {
    const { servers, warnings } = collect([{ inline: { spaced: { command: "my tool", args: [] } } }])
    expect(servers["p-spaced"]).toBeDefined()
    expect(warnings.length).toBe(1)
    expect(warnings[0]?.message).toContain("whitespace")
  })

  test("server names are kebab-normalized under the namespace", () => {
    const { servers } = collect([{ inline: { "My_Server.v2": { command: "x" } } }])
    expect(Object.keys(servers)).toEqual(["p-my-server-v2"])
  })

  test("a corrupt MCP config file warns and is skipped", () => {
    const dir = tempDir()
    writeFileSync(path.join(dir, "bad.json"), "{nope")
    const { servers, warnings } = collect([{ file: path.join(dir, "bad.json") }])
    expect(servers).toEqual({})
    expect(warnings.length).toBe(1)
    expect(warnings[0]?.message).toContain("cannot read MCP config")
  })

  test("missing command or unknown type skip the server", () => {
    const { servers, warnings } = collect([
      { inline: { nocmd: { args: ["x"] }, weird: { type: "carrier-pigeon" }, notobj: "string" } },
    ])
    expect(servers).toEqual({})
    expect(warnings.length).toBe(3)
  })
})
