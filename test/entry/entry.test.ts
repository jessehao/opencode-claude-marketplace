// Entry-point orchestration tests: a fake OpenCode plugin context plus local
// bare repositories over `file://`. No network, no real skills/MCP runtime.

import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import plugin, { resetWarningDedupeForTests } from "../../src/index.ts"
import { createRepoCache, repoKey } from "../../src/git.ts"
import type { GitSource, McpRecord, SkillRecord } from "../../src/types.ts"

// The host may have SSH commit signing or other global settings that cannot
// work here (see test/git/git.test.ts).
process.env.GIT_CONFIG_GLOBAL = "/dev/null"
process.env.GIT_CONFIG_NOSYSTEM = "1"
process.env.GIT_TERMINAL_PROMPT = "0"

const COMMIT_CONFIG = [
  "-c",
  "commit.gpgsign=false",
  "-c",
  "tag.gpgsign=false",
  "-c",
  "user.name=test",
  "-c",
  "user.email=test@example.com",
]

function git(args: string[], cwd?: string): string {
  return execFileSync("git", [...COMMIT_CONFIG, ...args], {
    cwd,
    env: process.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
}

function fileUrl(path: string): string {
  return pathToFileURL(path).href
}

// --- fake plugin context ----------------------------------------------------

interface FakeSkillEditor {
  add(skill: SkillRecord): void
  remove(id: string): void
}

interface FakeMcpEditor {
  set(name: string, config: McpRecord): void
  remove(name: string): void
}

class FakeContext {
  readonly options: unknown
  readonly directory: string

  readonly skillCallbacks: Array<(editor: FakeSkillEditor) => void> = []
  readonly mcpCallbacks: Array<(editor: FakeMcpEditor) => void> = []
  skillReloads = 0
  mcpReloads = 0
  skills = new Map<string, SkillRecord>()
  servers = new Map<string, McpRecord>()

  readonly location: { directory: string; project: { directory: string } }

  constructor(options: unknown, directory: string) {
    this.options = options
    this.directory = directory
    this.location = { directory, project: { directory } }
  }

  private replaySkills(): void {
    this.skills = new Map()
    const editor: FakeSkillEditor = {
      add: (skill) => {
        this.skills.set(skill.id, skill)
      },
      remove: (id) => {
        this.skills.delete(id)
      },
    }
    for (const callback of this.skillCallbacks) callback(editor)
  }

  private replayMcp(): void {
    this.servers = new Map()
    const editor: FakeMcpEditor = {
      set: (name, config) => {
        this.servers.set(name, config)
      },
      remove: (name) => {
        this.servers.delete(name)
      },
    }
    for (const callback of this.mcpCallbacks) callback(editor)
  }

  readonly skill = {
    transform: async (callback: (editor: FakeSkillEditor) => void) => {
      this.skillCallbacks.push(callback)
      this.replaySkills()
      return { dispose: async () => {} }
    },
    reload: async () => {
      this.skillReloads += 1
      this.replaySkills()
    },
  }

  readonly mcp = {
    transform: async (callback: (editor: FakeMcpEditor) => void) => {
      this.mcpCallbacks.push(callback)
      this.replayMcp()
      return { dispose: async () => {} }
    },
    reload: async () => {
      this.mcpReloads += 1
      this.replayMcp()
    },
  }

  get skillIds(): string[] {
    return [...this.skills.keys()].sort()
  }

  get mcpNames(): string[] {
    return [...this.servers.keys()].sort()
  }
}

type SetupContext = Parameters<typeof plugin.setup>[0]

async function runSetup(fake: FakeContext): Promise<() => Promise<void> | void> {
  const cleanup = await plugin.setup(fake as unknown as SetupContext)
  return cleanup ?? (() => {})
}

// --- fixtures ---------------------------------------------------------------

interface Fixture {
  remote: string
  work: string
  url: string
}

function writeMarketplace(
  work: string,
  servers: string[] = ["echo"],
  pluginName = "alpha",
): void {
  mkdirSync(join(work, ".claude-plugin"), { recursive: true })
  mkdirSync(join(work, "plugins", pluginName, ".claude-plugin"), { recursive: true })
  mkdirSync(join(work, "plugins", pluginName, "skills", "hello"), { recursive: true })
  writeFileSync(
    join(work, ".claude-plugin", "marketplace.json"),
    JSON.stringify({
      name: "entry-market",
      plugins: [{ name: pluginName, source: `./plugins/${pluginName}` }],
    }),
  )
  writeFileSync(
    join(work, "plugins", pluginName, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: pluginName, version: "1.0.0" }),
  )
  writeFileSync(
    join(work, "plugins", pluginName, "skills", "hello", "SKILL.md"),
    "---\nname: Hello\ndescription: from the entry fixture\n---\nSay hello.\n",
  )
  const mcpServers: Record<string, unknown> = {}
  for (const name of servers) mcpServers[name] = { command: "node", args: ["server.mjs"] }
  writeFileSync(join(work, "plugins", pluginName, ".mcp.json"), JSON.stringify({ mcpServers }))
}

function initFixture(base: string, pluginName = "alpha"): Fixture {
  mkdirSync(base, { recursive: true })
  const remote = join(base, "remote.git")
  git(["init", "--bare", "-b", "main", remote])

  const work = join(base, "work")
  git(["init", "-b", "main", work])
  writeMarketplace(work, ["echo"], pluginName)
  git(["add", "."], work)
  git(["commit", "-m", "initial"], work)
  git(["remote", "add", "origin", fileUrl(remote)], work)
  git(["push", "-u", "origin", "main"], work)

  return { remote, work, url: fileUrl(remote) }
}

function options(fixture: Fixture, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    marketplaces: { market: { source: fixture.url } },
    plugins: { "alpha@market": true },
    updateIntervalHours: 0,
    ...extra,
  }
}

function source(fixture: Fixture): GitSource {
  return { kind: "git", url: fixture.url }
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for the condition")
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

// --- tests ------------------------------------------------------------------

describe("plugin entry point", () => {
  let base: string
  let fixture: Fixture
  let dataHome: string
  let dataRoot: string
  let warnings: string[]
  const originalWarn = console.warn

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "occm-entry-test-"))
    fixture = initFixture(base)
    dataHome = join(base, "data-home")
    dataRoot = join(dataHome, "opencode-claude-marketplace")
    process.env.XDG_DATA_HOME = dataHome
    warnings = []
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((value) => String(value)).join(" "))
    }
    resetWarningDedupeForTests()
  })

  afterEach(() => {
    console.warn = originalWarn
    rmSync(base, { recursive: true, force: true })
  })

  test("an existing clone is registered immediately, with no reload", async () => {
    const cache = createRepoCache({ root: dataRoot })
    await cache.sync(source(fixture), { maxAgeHours: 0 })

    const fake = new FakeContext(options(fixture), join(base, "project"))
    const cleanup = await runSetup(fake)

    // Registration happened during setup, before any background work.
    expect(fake.skillCallbacks.length).toBe(1)
    expect(fake.mcpCallbacks.length).toBe(1)
    expect(fake.skillIds).toEqual(["alpha-hello"])
    expect(fake.mcpNames).toEqual(["alpha-echo"])
    expect(fake.skillReloads).toBe(0)
    expect(fake.mcpReloads).toBe(0)

    await cleanup()
  })

  test("without a clone startup registers empty, then the background clone reloads", async () => {
    const fake = new FakeContext(options(fixture), join(base, "project"))
    const cleanup = await runSetup(fake)

    expect(fake.skillIds).toEqual([])
    expect(fake.mcpNames).toEqual([])

    await waitFor(() => fake.skillReloads > 0)
    expect(fake.skillIds).toEqual(["alpha-hello"])
    expect(fake.mcpNames).toEqual(["alpha-echo"])
    expect(fake.mcpReloads).toBeGreaterThan(0)

    // The first fill after a clone is not an MCP change warning, and a first
    // clone never logs an old -> new commit line.
    expect(warnings.some((line) => line.includes("MCP servers changed"))).toBe(false)
    expect(warnings.some((line) => /: updated [0-9a-f]{12} -> [0-9a-f]{12}/.test(line))).toBe(false)

    await cleanup()
  })

  test("invalid options warn instead of throwing", async () => {
    const fake = new FakeContext(42, join(base, "project"))
    const cleanup = await runSetup(fake)

    expect(fake.skillIds).toEqual([])
    expect(warnings.length).toBe(1)
    expect(warnings[0]).toContain("[claude-marketplace] config:")
    expect(warnings[0]).toContain("options must be an object")

    await cleanup()
  })

  test("cleanup stops later background reloads", async () => {
    const fake = new FakeContext(options(fixture), join(base, "project"))
    const cleanup = await runSetup(fake)
    await cleanup()

    // Wait until the background clone has actually written state, then give
    // the (now stopped) publish path a chance to run.
    await waitFor(() => existsSync(join(dataRoot, "state.json")))
    await new Promise((resolve) => setTimeout(resolve, 200))

    expect(fake.skillReloads).toBe(0)
    expect(fake.mcpReloads).toBe(0)
    expect(fake.skills.size).toBe(0)
  })

  test("the same warning is printed only once per process", async () => {
    const first = new FakeContext(42, join(base, "p1"))
    const second = new FakeContext(42, join(base, "p2"))
    await runSetup(first)
    await runSetup(second)

    const configWarnings = warnings.filter((line) => line.includes("options must be an object"))
    expect(configWarnings.length).toBe(1)
  })

  test("an update that changes MCP servers warns once the first fill is over", async () => {
    // First run: clone, build a snapshot with the old MCP server on disk.
    const cache = createRepoCache({ root: dataRoot })
    const first = await cache.sync(source(fixture), { maxAgeHours: 0 })
    expect(first.warning).toBeUndefined()

    // The remote gains a second MCP server.
    writeMarketplace(fixture.work, ["echo", "second"])
    git(["add", "."], fixture.work)
    git(["commit", "-m", "add second server"], fixture.work)
    git(["push", "origin", "main"], fixture.work)

    // Pretend the clone was fetched long ago so the background update runs.
    const statePath = join(dataRoot, "state.json")
    const state = JSON.parse(readFileSync(statePath, "utf8")) as {
      repos: Record<string, { lastFetchAt?: number }>
    }
    state.repos[repoKey(source(fixture))]!.lastFetchAt = 0
    writeFileSync(statePath, JSON.stringify(state))

    const fake = new FakeContext(
      options(fixture, { updateIntervalHours: 24 }),
      join(base, "project"),
    )
    const cleanup = await runSetup(fake)
    expect(fake.mcpNames).toEqual(["alpha-echo"])

    await waitFor(() => fake.mcpNames.includes("alpha-second"))
    const changeWarnings = warnings.filter((line) => line.includes("MCP servers changed"))
    expect(changeWarnings.length).toBe(1)
    expect(changeWarnings[0]).toContain("alpha-second")

    await cleanup()
  })

  test("a marketplace that never clones does not hide another marketplace's MCP changes", async () => {
    // A second, healthy marketplace whose server does not change.
    const other = initFixture(join(base, "other"), "beta")

    const cache = createRepoCache({ root: dataRoot })
    expect((await cache.sync(source(fixture), { maxAgeHours: 0 })).warning).toBeUndefined()
    expect((await cache.sync(source(other), { maxAgeHours: 0 })).warning).toBeUndefined()

    // The first marketplace gains a server on its remote.
    writeMarketplace(fixture.work, ["echo", "second"])
    git(["add", "."], fixture.work)
    git(["commit", "-m", "add second server"], fixture.work)
    git(["push", "origin", "main"], fixture.work)

    // Only the first clone is stale, so only it is fetched.
    const statePath = join(dataRoot, "state.json")
    const state = JSON.parse(readFileSync(statePath, "utf8")) as {
      repos: Record<string, { lastFetchAt?: number }>
    }
    state.repos[repoKey(source(fixture))]!.lastFetchAt = 0
    writeFileSync(statePath, JSON.stringify(state))

    const brokenUrl = fileUrl(join(base, "does-not-exist.git"))
    const fake = new FakeContext(
      {
        marketplaces: {
          broken: { source: brokenUrl },
          market: { source: fixture.url },
          other: { source: other.url },
        },
        plugins: { "alpha@market": true, "beta@other": true },
        updateIntervalHours: 24,
      },
      join(base, "project"),
    )
    const cleanup = await runSetup(fake)
    expect(fake.mcpNames).toEqual(["alpha-echo", "beta-echo"])

    await waitFor(() => fake.mcpNames.includes("alpha-second"))
    // The failing marketplace really was attempted.
    expect(warnings.some((line) => line.includes("clone failed"))).toBe(true)

    const changeWarnings = warnings.filter((line) => line.includes("MCP servers changed"))
    expect(changeWarnings.length).toBe(1)
    expect(changeWarnings[0]).toContain("alpha-second")
    expect(changeWarnings[0]).not.toContain("beta-echo")

    await cleanup()
  })

  test("an update logs the old and new commit", async () => {
    const cache = createRepoCache({ root: dataRoot })
    await cache.sync(source(fixture), { maxAgeHours: 0 })
    const oldCommit = git(["rev-parse", "HEAD"], fixture.work)

    writeMarketplace(fixture.work, ["echo", "second"])
    git(["add", "."], fixture.work)
    git(["commit", "-m", "update"], fixture.work)
    git(["push", "origin", "main"], fixture.work)
    const newCommit = git(["rev-parse", "HEAD"], fixture.work)
    expect(newCommit).not.toBe(oldCommit)

    const statePath = join(dataRoot, "state.json")
    const state = JSON.parse(readFileSync(statePath, "utf8")) as {
      repos: Record<string, { lastFetchAt?: number }>
    }
    state.repos[repoKey(source(fixture))]!.lastFetchAt = 0
    writeFileSync(statePath, JSON.stringify(state))

    const fake = new FakeContext(
      options(fixture, { updateIntervalHours: 24 }),
      join(base, "project"),
    )
    const cleanup = await runSetup(fake)

    const expected = `repo:${fixture.url}: updated ${oldCommit.slice(0, 12)} -> ${newCommit.slice(0, 12)}`
    await waitFor(() => warnings.some((line) => line.includes(expected)))
    expect(warnings.some((line) => line.includes(expected))).toBe(true)

    await cleanup()
  })
})
