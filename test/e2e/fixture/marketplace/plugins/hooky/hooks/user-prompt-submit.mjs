// UserPromptSubmit: a prompt carrying BLOCKME never reaches the model.
import { readFileSync } from "node:fs"

const input = JSON.parse(readFileSync(0, "utf8"))
const prompt = typeof input?.prompt === "string" ? input.prompt : ""
if (prompt.includes("BLOCKME")) {
  process.stderr.write("hooky: prompts containing BLOCKME are refused")
  process.exit(2)
}
