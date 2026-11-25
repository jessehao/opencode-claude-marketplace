// Data directory and realpath containment checks. See docs/design.md "Storage"
// and "Resolving a plugin" (every path must stay inside its root).

import { realpathSync } from "node:fs"
import os from "node:os"
import path from "node:path"

/** The plugin's data directory: `<XDG_DATA_HOME | ~/.local/share>/opencode-claude-marketplace`. Pure computation, no IO. */
export function dataRoot(env?: Record<string, string | undefined>): string {
  const e = env ?? process.env
  const xdg = e["XDG_DATA_HOME"]
  if (typeof xdg === "string" && xdg.length > 0 && path.isAbsolute(xdg)) {
    return path.join(xdg, "opencode-claude-marketplace")
  }
  const home = typeof e["HOME"] === "string" && e["HOME"].length > 0 ? e["HOME"] : os.homedir()
  return path.join(home, ".local", "share", "opencode-claude-marketplace")
}

/**
 * Resolve `rel` inside `root` and prove containment with `realpath`.
 * Rejects absolute paths, `..` segments, backslashes (Claude Code refuses them
 * on POSIX marketplaces), missing paths and symlinks that escape the root.
 * Returns the real path, or undefined when the path is not usable.
 */
export function resolveInside(root: string, rel: string): string | undefined {
  if (path.isAbsolute(rel)) return undefined
  if (rel.includes("\\")) return undefined
  const parts = rel.split("/").filter((p) => p.length > 0)
  if (parts.some((p) => p === "..")) return undefined
  try {
    const rootReal = realpathSync(root)
    const target = path.resolve(rootReal, rel)
    const targetReal = realpathSync(target)
    if (targetReal !== rootReal && !targetReal.startsWith(rootReal + path.sep)) return undefined
    return targetReal
  } catch {
    return undefined
  }
}

/**
 * Kebab-case per docs/design.md: lowercase, then every run of characters
 * outside `[a-z0-9]` becomes `-` (leading and trailing runs trimmed so IDs
 * never start or end with a dash).
 */
export function kebab(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

/** A plain JSON object (not null, not an array). Used all over the parsing code. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * A git commit id, short (7) or full (40/64). Marketplace-provided `sha` values
 * reach git as arguments, so they are validated before anything is cloned.
 */
export function isValidSha(sha: string): boolean {
  return /^[0-9a-fA-F]{7,64}$/.test(sha)
}

/**
 * A git ref (branch or tag) as accepted from a marketplace entry or the user
 * config: never option-looking (`-anything`), never a path (`..`, leading or
 * trailing `/`), no whitespace or other shell metacharacters.
 */
export function isValidRef(ref: string): boolean {
  return (
    /^[A-Za-z0-9._/-]+$/.test(ref) &&
    !ref.startsWith("-") &&
    !ref.includes("..") &&
    !ref.startsWith("/") &&
    !ref.endsWith("/")
  )
}

/** Echo a suspicious value in a warning without repeating all of it (40 chars max). */
export function clipValue(value: string, max = 40): string {
  return value.length <= max ? value : value.slice(0, max) + "..."
}
