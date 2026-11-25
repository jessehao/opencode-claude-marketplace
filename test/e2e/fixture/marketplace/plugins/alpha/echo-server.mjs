#!/usr/bin/env node
// Minimal stdio MCP server for the e2e test (adapted from
// spike/fixtures/mcp/echo-server.mjs). It writes its pid to the file named by
// CM_E2E_PID_FILE so the script can prove the process dies when the plugin is
// disabled, and exits when its stdin closes.

import { writeFileSync } from "node:fs"
import readline from "node:readline"

const pidFile = process.env.CM_E2E_PID_FILE
if (pidFile) writeFileSync(pidFile, String(process.pid))

const PROTOCOL_VERSION = "2024-11-05"
const rl = readline.createInterface({ input: process.stdin, terminal: false })

const send = (message) => process.stdout.write(JSON.stringify(message) + "\n")
const reply = (id, result) => send({ jsonrpc: "2.0", id, result })
const replyError = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } })

rl.on("close", () => process.exit(0))

rl.on("line", (line) => {
  const text = line.trim()
  if (text === "") return
  let message
  try {
    message = JSON.parse(text)
  } catch {
    return
  }
  if (message.method === "initialize") {
    reply(message.id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: "e2e-echo", version: "0.0.0" },
    })
    return
  }
  if (message.method === "notifications/initialized") return
  if (message.method === "tools/list") {
    reply(message.id, {
      tools: [
        {
          name: "echo",
          description: "Echo back the provided message.",
          inputSchema: {
            type: "object",
            properties: { message: { type: "string" } },
            required: ["message"],
            additionalProperties: false,
          },
        },
      ],
    })
    return
  }
  if (message.method === "tools/call") {
    if (message.params?.name !== "echo") {
      replyError(message.id, -32602, `Unknown tool: ${message.params?.name}`)
      return
    }
    const args = message.params?.arguments ?? {}
    reply(message.id, { content: [{ type: "text", text: `echo: ${String(args.message ?? "")}` }] })
    return
  }
  if (message.id !== undefined) replyError(message.id, -32601, `Method not found: ${message.method}`)
})

process.stderr.write(`e2e-echo MCP server on pid ${process.pid}\n`)
