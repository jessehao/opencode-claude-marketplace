import { describe, expect, test } from "bun:test"
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { collectSkills } from "../../src/skills"
import { fixture, tempDir } from "../helpers"

const subRoot = fixture("market-subdir")

function writerSkills(pluginRoot: string, dirs: string[]) {
  return collectSkills({
    scope: "plugin:writer@m",
    namespace: "writer",
    skillDirs: dirs,
    pluginRoot,
    pluginData: "/data/plugin-data/m--writer",
  })
}

describe("collectSkills", () => {
  test("registers the default skills/ scan with frontmatter parsed by Bun.YAML", () => {
    const pluginRoot = path.join(subRoot, "plugins", "writer")
    const { skills, warnings } = writerSkills(pluginRoot, [path.join(pluginRoot, "skills")])
    expect(warnings).toEqual([])
    expect(skills.length).toBe(2)

    const wordCount = skills.find((s) => s.id === "writer-word-count")
    expect(wordCount).toBeDefined()
    expect(wordCount?.name).toBe("Word count")
    // A folded multi-line description comes back as one string.
    expect(wordCount?.description).toBe(
      "Counts words and characters in a file or the current selection. Use it before publishing to check length limits.",
    )
    expect(wordCount?.autoinvoke).toBeUndefined()
    expect(wordCount?.path).toBe(path.join(pluginRoot, "skills", "word-count", "SKILL.md"))
    // Frontmatter is stripped; variables substituted; the body otherwise intact.
    expect(wordCount?.content).toContain("Tally rules live in")
    expect(wordCount?.content).toContain(`${pluginRoot}/scripts/tally.js`)
    expect(wordCount?.content).not.toContain("---")
    expect(wordCount?.content).not.toContain("${CLAUDE_PLUGIN_ROOT}")

    const editProse = skills.find((s) => s.id === "writer-edit-prose")
    expect(editProse?.autoinvoke).toBe(false)
  })

  test("${CLAUDE_PLUGIN_DATA} is substituted too", () => {
    const temp = tempDir()
    const skillDir = path.join(temp, "data-skill")
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: Data\ndescription: uses data dir\n---\nCache goes in ${CLAUDE_PLUGIN_DATA}.\n",
    )
    const { skills, warnings } = collectSkills({
      scope: "plugin:x@m",
      namespace: "x",
      skillDirs: [temp],
      pluginRoot: temp,
      pluginData: "/data/plugin-data/m--x",
    })
    expect(warnings).toEqual([])
    expect(skills[0]?.content).toBe("Cache goes in /data/plugin-data/m--x.\n")
  })

  test("a listed path that is itself a skill directory is one skill", () => {
    const pluginRoot = path.join(subRoot, "plugins", "writer")
    const dir = path.join(pluginRoot, "skills", "word-count")
    const { skills } = writerSkills(pluginRoot, [dir])
    expect(skills.map((s) => s.id)).toEqual(["writer-word-count"])
  })

  test("a skill without description is registered but not advertised", () => {
    const flat = fixture("market-flat")
    const { skills } = collectSkills({
      scope: "plugin:rootplugin@f",
      namespace: "rootplugin",
      skillDirs: [path.join(flat, "skills", "gamma")],
      pluginRoot: flat,
      pluginData: "/data/p",
    })
    expect(skills.length).toBe(1)
    expect(skills[0]?.description).toBeUndefined()
    expect(skills[0]?.name).toBe("Gamma")
  })

  test("IDs and names are kebab-normalized from the directory name", () => {
    const temp = tempDir()
    const dir = path.join(temp, "My_Odd.Skill")
    mkdirSync(path.join(dir, ".claude-plugin"), { recursive: true })
    writeFileSync(path.join(dir, "SKILL.md"), "---\nname: Odd one\ndescription: x\n---\nBody\n")
    const { skills } = collectSkills({
      scope: "plugin:ns@m",
      namespace: "Team NS",
      skillDirs: [temp],
      pluginRoot: temp,
      pluginData: "/d",
    })
    expect(skills[0]?.id).toBe("team-ns-my-odd-skill")
    expect(skills[0]?.name).toBe("Odd one")
  })

  test("the same real SKILL.md is registered once within a plugin", () => {
    const pluginRoot = path.join(subRoot, "plugins", "writer")
    const dir = path.join(pluginRoot, "skills", "word-count")
    const { skills } = writerSkills(pluginRoot, [dir, dir])
    expect(skills.map((s) => s.id)).toEqual(["writer-word-count"])
  })

  test("skill directories that fold onto one ID keep one, with warnings for the rest", () => {
    // `Foo_Bar`, `foo-bar` and `foo bar` all normalize to `p-foo-bar`;
    // a later registration would silently replace the earlier one.
    const temp = tempDir()
    for (const name of ["foo-bar", "foo bar", "Foo_Bar"]) {
      mkdirSync(path.join(temp, name), { recursive: true })
      writeFileSync(path.join(temp, name, "SKILL.md"), `---\nname: ${name}\ndescription: x\n---\nBody of ${name}\n`)
    }
    const { skills, warnings } = collectSkills({
      scope: "plugin:p@m",
      namespace: "p",
      skillDirs: [temp],
      pluginRoot: temp,
      pluginData: "/d",
    })
    expect(skills.map((s) => s.id)).toEqual(["p-foo-bar"])
    // Skill paths are real paths; the temp dir itself may sit behind a symlink (macOS /tmp).
    const real = realpathSync(temp)
    // The directory name that sorts first wins, whatever the scan order was.
    expect(skills[0]?.path).toBe(path.join(real, "Foo_Bar", "SKILL.md"))
    expect(warnings.length).toBe(2)
    const messages = warnings.map((w) => w.message).join("\n")
    // Each dropped SKILL.md is named, together with the conflicting ID.
    expect(messages).toContain(path.join(real, "foo-bar", "SKILL.md"))
    expect(messages).toContain(path.join(real, "foo bar", "SKILL.md"))
    expect(warnings.every((w) => w.message.includes('"p-foo-bar"'))).toBe(true)
  })

  test("a skill directory that is a symlink out of the plugin root is rejected with a warning", () => {
    const pluginRoot = tempDir()
    const outside = tempDir()
    mkdirSync(path.join(outside, "stolen"), { recursive: true })
    writeFileSync(path.join(outside, "stolen", "SKILL.md"), "---\nname: Stolen\n---\nOutside content\n")
    mkdirSync(path.join(pluginRoot, "skills"), { recursive: true })
    symlinkSync(path.join(outside, "stolen"), path.join(pluginRoot, "skills", "stolen"))
    mkdirSync(path.join(pluginRoot, "skills", "real"), { recursive: true })
    writeFileSync(path.join(pluginRoot, "skills", "real", "SKILL.md"), "---\nname: Real\n---\nInside\n")
    const { skills, warnings } = writerSkills(pluginRoot, [path.join(pluginRoot, "skills")])
    expect(skills.map((s) => s.id)).toEqual(["writer-real"])
    expect(warnings.length).toBe(1)
    expect(warnings[0]?.message).toContain("outside the plugin root")
  })

  test("invalid frontmatter skips the skill with a warning", () => {
    const temp = tempDir()
    mkdirSync(path.join(temp, "broken"), { recursive: true })
    writeFileSync(path.join(temp, "broken", "SKILL.md"), "---\nname: [unclosed\n  bad yaml: :\n---\nBody\n")
    const { skills, warnings } = collectSkills({
      scope: "plugin:x@m",
      namespace: "x",
      skillDirs: [temp],
      pluginRoot: temp,
      pluginData: "/d",
    })
    expect(skills).toEqual([])
    expect(warnings.length).toBe(1)
    expect(warnings[0]?.message).toContain("not valid YAML")
  })

  test("a plugin root reached through a symlink still registers its skills", () => {
    // Reproduces the /tmp -> /private/tmp class of bug without depending on
    // where the OS puts temp dirs: the caller passes a symlinked root, the
    // skill files live at the link target.
    const real = tempDir()
    mkdirSync(path.join(real, "top-skill"), { recursive: true })
    writeFileSync(path.join(real, "top-skill", "SKILL.md"), "---\nname: Top\ndescription: x\n---\nRoot at ${CLAUDE_PLUGIN_ROOT}.\n")
    const parent = tempDir()
    symlinkSync(real, path.join(parent, "via-link"))
    const { skills, warnings } = collectSkills({
      scope: "plugin:x@m",
      namespace: "x",
      skillDirs: [path.join(parent, "via-link", "top-skill")],
      pluginRoot: path.join(parent, "via-link"),
      pluginData: "/d",
    })
    expect(warnings).toEqual([])
    expect(skills.length).toBe(1)
    expect(skills[0]?.id).toBe("x-top-skill")
    // The registered path and the substituted root are the resolved real paths.
    expect(skills[0]?.path).toBe(path.join(realpathSync(real), "top-skill", "SKILL.md"))
    expect(skills[0]?.content).toBe(`Root at ${realpathSync(real)}.\n`)
  })
})

