// PreToolUse (Bash): refuse git commits that skip verification.
import { readFileSync } from "node:fs"

const input = JSON.parse(readFileSync(0, "utf8"))
const command = typeof input?.tool_input?.command === "string" ? input.tool_input.command : ""
if (command.includes("--no-verify")) {
  process.stderr.write("hooky: git commit --no-verify is not allowed in this repository")
  process.exit(2)
}
