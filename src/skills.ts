// Skill discovery and registration records (docs/design.md "Skills").
// Frontmatter is parsed with Bun.YAML; content has the frontmatter stripped
// and ${CLAUDE_PLUGIN_ROOT} / ${CLAUDE_PLUGIN_DATA} substituted, because
// OpenCode does not read `path` for plugin-registered skills.

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import path from "node:path"
import { isPlainObject, kebab } from "./paths"
import { redactUrls } from "./redact"
import type { SkillRecord, Warning } from "./types"

export interface SkillsInput {
  /** Warning scope for the owning plugin, e.g. `plugin:writer@my-market`. */
  scope: string
  namespace: string
  /** Directories to scan, in order (real paths from resolve.ts). */
  skillDirs: string[]
  pluginRoot: string
  /** `${CLAUDE_PLUGIN_DATA}` for this plugin. */
  pluginData: string
}

export interface SkillsResult {
  skills: SkillRecord[]
  warnings: Warning[]
}

/**
 * Collect the skills of one plugin. Within a plugin, the same real SKILL.md is
 * registered once, silently. Cross-plugin dedupe belongs to the snapshot,
 * which knows the config order and who won.
 */
export function collectSkills(input: SkillsInput): SkillsResult {
  const warnings: Warning[] = []
  const warn = (message: string) => warnings.push({ scope: redactUrls(input.scope), message: redactUrls(message) })
  const skills: SkillRecord[] = []
  const seen = new Set<string>()

  // The caller's root may itself contain symlinks (a /tmp checkout, a linked
  // data dir), so containment and ${CLAUDE_PLUGIN_ROOT} both use the root's
  // real path, resolved here rather than trusted from the caller.
  let pluginRoot = input.pluginRoot
  try {
    pluginRoot = realpathSync(input.pluginRoot)
  } catch {
    // keep the path as given; skill reads will fail on their own if it is wrong
  }

  for (const dir of input.skillDirs) {
    let stat
    try {
      stat = statSync(dir)
    } catch {
      continue // a missing skill directory simply has no skills
    }
    if (!stat.isDirectory()) {
      warn(`skill directory ${dir} is not a directory; skipped`)
      continue
    }

    // A directory that holds SKILL.md itself is one skill; otherwise its
    // direct subdirectories that hold SKILL.md are.
    let candidates: string[]
    if (existsSync(path.join(dir, "SKILL.md"))) {
      candidates = [dir]
    } else {
      candidates = []
      let names: string[]
      try {
        names = readdirSync(dir)
      } catch {
        warn(`cannot read skill directory ${dir}; skipped`)
        continue
      }
      for (const name of names) {
        if (name.startsWith(".")) continue
        const sub = path.join(dir, name)
        try {
          if (statSync(sub).isDirectory() && existsSync(path.join(sub, "SKILL.md"))) candidates.push(sub)
        } catch {
          // dangling symlink or unreadable entry: not a skill
        }
      }
    }

    for (const candidate of candidates) {
      const skillFile = path.join(candidate, "SKILL.md")
      let realFile: string
      try {
        realFile = realpathSync(skillFile)
      } catch {
        continue
      }
      // Containment: a symlinked skill directory must not pull a SKILL.md from
      // outside the plugin root (skills listed by the entry were already
      // checked in resolve.ts; this also covers the default skills/ scan).
      if (realFile !== pluginRoot && !realFile.startsWith(pluginRoot + path.sep)) {
        warn(`skill ${skillFile} resolves outside the plugin root (symlink?); skipped`)
        continue
      }
      if (seen.has(realFile)) continue
      seen.add(realFile)

      // A skill at the plugin root ("skills": ["."]) is named after the plugin:
      // the root directory's own name is arbitrary (for a git source it is a cache hash).
      const isRoot = path.dirname(realFile) === pluginRoot
      const leaf = isRoot ? input.namespace : path.basename(candidate)
      const parsed = parseSkillFile(realFile, leaf, warn)
      if (parsed === undefined) continue

      const content = parsed.body
        .replaceAll("${CLAUDE_PLUGIN_ROOT}", pluginRoot)
        .replaceAll("${CLAUDE_PLUGIN_DATA}", input.pluginData)

      const skill: SkillRecord = {
        // The whole ID is kebab-normalized, so it stays in OpenCode's portable
        // form whatever the caller passed as the namespace.
        id: kebab(isRoot ? input.namespace : `${input.namespace}-${leaf}`),
        name: parsed.name,
        path: realFile,
        content,
        ...(parsed.description !== undefined ? { description: parsed.description } : {}),
        ...(parsed.autoinvoke === false ? { autoinvoke: false } : {}),
      }
      skills.push(skill)
    }
  }

  return { skills: resolveIdCollisions(skills, warn), warnings }
}

/**
 * Kebab normalization can fold several skill directories onto one ID
 * (`Foo_Bar`, `foo-bar`, `foo bar` all become `p-foo-bar`); OpenCode registers
 * by ID and the later one would silently replace the earlier one. Keep the
 * skill whose directory name sorts first (path breaks exact ties) and warn
 * once per dropped SKILL.md.
 */
function resolveIdCollisions(skills: SkillRecord[], warn: (m: string) => void): SkillRecord[] {
  const kept: SkillRecord[] = []
  const winners = new Map<string, { dir: string; skill: SkillRecord }>()
  for (const skill of skills) {
    const dir = path.basename(path.dirname(skill.path))
    const winner = winners.get(skill.id)
    if (winner === undefined) {
      winners.set(skill.id, { dir, skill })
      kept.push(skill)
      continue
    }
    const sortsFirst = dir < winner.dir || (dir === winner.dir && skill.path < winner.skill.path)
    const dropped = sortsFirst ? winner.skill : skill
    const keptSkill = sortsFirst ? skill : winner.skill
    warn(`skill "${dropped.path}" normalizes to the same ID "${skill.id}" as "${keptSkill.path}"; it is dropped (the directory name that sorts first wins)`)
    if (sortsFirst) {
      kept[kept.indexOf(winner.skill)] = skill
      winners.set(skill.id, { dir, skill })
    }
  }
  return kept
}

interface ParsedSkill {
  name: string
  description?: string
  body: string
  autoinvoke?: boolean
}

function parseSkillFile(
  file: string,
  fallbackName: string,
  warn: (m: string) => void,
): ParsedSkill | undefined {
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch {
    warn(`cannot read ${file}; skipped`)
    return undefined
  }

  let frontmatter: Record<string, unknown> | undefined
  let body = text
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  if (match !== null) {
    try {
      const yaml: unknown = Bun.YAML.parse(match[1] ?? "")
      if (!isPlainObject(yaml)) throw new Error("frontmatter is not a map")
      frontmatter = yaml
      body = text.slice(match[0].length)
    } catch (error) {
      warn(`SKILL.md frontmatter of ${file} is not valid YAML (${errorMessage(error)}); skill skipped`)
      return undefined
    }
  }

  // name: required by Claude Code's skill format; the directory name is a
  // better identity than nothing, so a missing/invalid name falls back to it.
  let name = fallbackName
  if (frontmatter !== undefined) {
    const fmName = frontmatter["name"]
    if (typeof fmName === "string" && fmName.trim().length > 0) name = fmName
  }

  let description: string | undefined
  let autoinvoke: boolean | undefined
  if (frontmatter !== undefined) {
    const fmDescription = frontmatter["description"]
    if (typeof fmDescription === "string" && fmDescription.length > 0) description = fmDescription
    if (frontmatter["disable-model-invocation"] === true) autoinvoke = false
  }

  return { name, ...(description !== undefined ? { description } : {}), body, ...(autoinvoke !== undefined ? { autoinvoke } : {}) }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
