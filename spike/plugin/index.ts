// Spike plugin: proves OpenCode V2 runtime registration of skills + MCP servers.
//
// Notes:
// - `@opencode/plugin` is NOT a dependency of this directory's package.json.
//   OpenCode's runtime provides it (Bun module hook); the import here resolves
//   to the host's copy at load time. See report for evidence.
// - Everything proven here is also written to spike/output/plugin-proof.json
//   so the test script can show it without scraping server logs.

import { Plugin } from "@opencode/plugin"
import { execSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const spikeRoot = path.resolve(here, "..")
const skillDir = path.join(spikeRoot, "fixtures", "skills", "hello-skill")
const skillFile = path.join(skillDir, "SKILL.md")
const echoServer = path.join(spikeRoot, "fixtures", "mcp", "echo-server.mjs")
const outputDir = path.join(spikeRoot, "output")

const proof: Record<string, unknown> = {}

// Frontmatter of SKILL.md is metadata; OpenCode's own loader strips it before
// handing the body to the model, so do the same for the registered content.
function stripFrontmatter(markdown: string): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(markdown)
  return match ? markdown.slice(match[0].length) : markdown
}

export default Plugin.define({
  id: "spike-marketplace",
  async setup(ctx) {
    // (1) options from opencode.json plugin entry
    proof.options = ctx.options
    console.log("[spike-plugin] options:", JSON.stringify(ctx.options))

    // (5) what location info a plugin gets
    proof.location = {
      directory: ctx.location.directory,
      project: ctx.location.project,
    }
    console.log("[spike-plugin] location:", JSON.stringify(proof.location))

    // (6) can the plugin shell out with node:child_process?
    try {
      proof.git = execSync("git --version").toString().trim()
    } catch (error) {
      proof.git = `FAILED: ${String(error)}`
    }
    console.log("[spike-plugin] child_process:", proof.git)

    // (2) register an existing on-disk skill at runtime.
    // `path` must point at the SKILL.md file; OpenCode derives the base
    // directory (dirname) and scans supporting files from it.
    const content = stripFrontmatter(readFileSync(skillFile, "utf8"))
    proof.skillFile = skillFile
    proof.skillContentLength = content.length
    await ctx.skill.transform((editor) => {
      editor.add({
        id: "spike-hello",
        name: "Spike Hello",
        description: "Spike skill registered at runtime by a plugin",
        path: skillFile,
        content,
      })
      // id character probes
      editor.add({
        id: "spike-ns:colon",
        name: "Colon ID",
        description: "Skill id containing a colon",
        path: skillFile,
        content,
      })
      editor.add({
        id: "spike-ns/slash",
        name: "Slash ID",
        description: "Skill id containing a slash",
        path: skillFile,
        content,
      })
      // content probe: registered content wins; path alone does not make
      // OpenCode read the file for a plugin-registered skill
      editor.add({
        id: "spike-empty-content",
        name: "Empty content",
        description: "Registered with empty content to show content is not read from path",
        path: skillFile,
        content: "",
      })
    })
    proof.skillsRegistered = [
      "spike-hello",
      "spike-ns:colon",
      "spike-ns/slash",
      "spike-empty-content",
    ]
    console.log("[spike-plugin] registered skills:", proof.skillsRegistered.join(", "))

    // (3) register a local stdio MCP server at runtime.
    // command is an argv array; env field is `environment`; no reload() call:
    // docs say OpenCode reconciles lifecycle from the transformed config.
    await ctx.mcp.transform((editor) => {
      editor.set("spike-echo", {
        type: "local",
        command: ["node", echoServer],
        environment: { SPIKE_ECHO_FROM: "plugin-transform" },
      })
      // name character probe
      editor.set("spike:echo-colon", {
        type: "local",
        command: ["node", echoServer],
        environment: { SPIKE_ECHO_FROM: "colon-server" },
      })
    })
    proof.mcpServers = ["spike-echo", "spike:echo-colon"]
    console.log("[spike-plugin] registered mcp servers:", proof.mcpServers.join(", "))

    mkdirSync(outputDir, { recursive: true })
    writeFileSync(
      path.join(outputDir, "plugin-proof.json"),
      JSON.stringify(proof, null, 2),
    )
  },
})
