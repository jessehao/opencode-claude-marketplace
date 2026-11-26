// PostToolUse (Write): record the absolute file path, then add context.
import { appendFileSync, readFileSync } from "node:fs"
import path from "node:path"

const input = JSON.parse(readFileSync(0, "utf8"))
const file = typeof input?.tool_input?.file_path === "string" ? input.tool_input.file_path : ""
const data = process.env.CLAUDE_PLUGIN_DATA ?? process.cwd()
appendFileSync(path.join(data, "writes.log"), `${file}\n`)
process.stdout.write(
  JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      additionalContext: "HOOKY-POST-TOKEN-9M2K",
    },
  }),
)
