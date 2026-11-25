import { describe, expect, test } from "bun:test"
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { dataRoot, kebab, resolveInside } from "../../src/paths"
import { tempDir } from "../helpers"

describe("dataRoot", () => {
  test("uses $XDG_DATA_HOME when absolute", () => {
    expect(dataRoot({ XDG_DATA_HOME: "/xdg" })).toBe(path.join("/xdg", "opencode-claude-marketplace"))
  })

  test("ignores a relative $XDG_DATA_HOME", () => {
    expect(dataRoot({ XDG_DATA_HOME: "relative", HOME: "/home/u" })).toBe(
      path.join("/home/u", ".local/share/opencode-claude-marketplace"),
    )
  })

  test("falls back to ~/.local/share", () => {
    expect(dataRoot({ HOME: "/home/u" })).toBe(path.join("/home/u", ".local/share/opencode-claude-marketplace"))
  })
})

describe("kebab", () => {
  test("lowercases and collapses every non-alphanumeric run", () => {
    expect(kebab("My_Plugin")).toBe("my-plugin")
    expect(kebab("Writing.Helper--2")).toBe("writing-helper-2")
    expect(kebab("Leading_Trailing_")).toBe("leading-trailing")
    expect(kebab("already-kebab")).toBe("already-kebab")
  })
})

describe("resolveInside", () => {
  let root: string

  test("resolves an existing relative path to its real path", () => {
    root = tempDir()
    mkdirSync(path.join(root, "plugins", "writer"), { recursive: true })
    expect(resolveInside(root, "plugins/writer")).toBe(path.join(realpathSync(root), "plugins/writer"))
    expect(resolveInside(root, "./plugins/writer")).toBe(path.join(realpathSync(root), "plugins/writer"))
  })

  test("'.' is the root itself", () => {
    expect(resolveInside(root, ".")).toBe(realpathSync(root))
  })

  test("rejects absolute paths, '..' and missing paths", () => {
    expect(resolveInside(root, "/etc")).toBeUndefined()
    expect(resolveInside(root, "../outside")).toBeUndefined()
    expect(resolveInside(root, "plugins/../../outside")).toBeUndefined()
    expect(resolveInside(root, "nope/missing")).toBeUndefined()
  })

  test("rejects a symlink that escapes the root, accepts one that stays inside", () => {
    root = tempDir()
    const outside = tempDir()
    writeFileSync(path.join(outside, "escaped.txt"), "x")
    mkdirSync(path.join(root, "inside-target"), { recursive: true })
    symlinkSync(outside, path.join(root, "escaping"))
    symlinkSync(path.join(root, "inside-target"), path.join(root, "internal"))
    expect(resolveInside(root, "escaping/escaped.txt")).toBeUndefined()
    expect(resolveInside(root, "internal")).toBe(path.join(realpathSync(root), "inside-target"))
  })
})
