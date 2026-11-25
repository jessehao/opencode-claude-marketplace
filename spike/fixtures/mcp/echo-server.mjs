#!/usr/bin/env node
// Minimal stdio MCP server, hand-written JSON-RPC 2.0 over newline-delimited stdout.
// No npm dependencies. Implements: initialize, notifications/initialized,
// tools/list (one tool: "echo"), tools/call.

import readline from "node:readline"

const PROTOCOL_VERSION = "2024-11-05"

const rl = readline.createInterface({ input: process.stdin, terminal: false })

const send = (message) => process.stdout.write(JSON.stringify(message) + "\n")

const reply = (id, result) => send({ jsonrpc: "2.0", id, result })
const replyError = (id, code, message) =>
  send({ jsonrpc: "2.0", id, error: { code, message } })

rl.on("line", (line) => {
  const text = line.trim()
  if (text === "") return
  let message
  try {
    message = JSON.parse(text)
  } catch {
    return // not valid JSON-RPC; ignore like a tolerant stdio server
  }
  if (message.method === "initialize") {
    reply(message.id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: "spike-echo", version: "0.0.0" },
    })
    return
  }
  if (message.method === "notifications/initialized") {
    return // notification: no id, no response
  }
  if (message.method === "tools/list") {
    reply(message.id, {
      tools: [
        {
          name: "echo",
          description:
            "Echo back the provided message, prefixed by the SPIKE_ECHO_FROM environment value.",
          inputSchema: {
            type: "object",
            properties: {
              message: { type: "string", description: "Text to echo back" },
            },
            required: ["message"],
            additionalProperties: false,
          },
        },
      ],
    })
    return
  }
  if (message.method === "tools/call") {
    const args = message.params?.arguments ?? {}
    if (message.params?.name !== "echo") {
      replyError(message.id, -32602, `Unknown tool: ${message.params?.name}`)
      return
    }
    const prefix = process.env.SPIKE_ECHO_FROM ?? "no-env"
    reply(message.id, {
      content: [{ type: "text", text: `echo(${prefix}): ${String(args.message ?? "")}` }],
    })
    return
  }
  if (message.id !== undefined) {
    replyError(message.id, -32601, `Method not found: ${message.method}`)
  }
})

process.stderr.write(`spike-echo MCP server on pid ${process.pid}\n`)
