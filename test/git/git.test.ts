import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { createRepoCache, repoKey } from "../../src/git.ts"
import type { GitSource } from "../../src/types.ts"

// The host machine may have SSH commit signing or other global settings that
// cannot work in a sandbox. Isolate every git invocation in this test process.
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

interface Fixture {
  remote: string
  work: string
  url: string
}

function initRemote(base: string): Fixture {
  const remote = join(base, "remote.git")
  git(["init", "--bare", "-b", "main", remote])

  const work = join(base, "work")
  git(["init", "-b", "main", work])
  writeFileSync(join(work, "README.md"), "one\n")
  git(["add", "."], work)
  git(["commit", "-m", "initial"], work)
  git(["remote", "add", "origin", fileUrl(remote)], work)
  git(["push", "-u", "origin", "main"], work)

  return { remote, work, url: fileUrl(remote) }
}

/** Commit the current file state on the current branch and push it. */
function commitFile(work: string, file: string, content: string, message: string): string {
  writeFileSync(join(work, file), content)
  git(["add", "."], work)
  git(["commit", "-m", message], work)
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], work)
  git(["push", "origin", `HEAD:refs/heads/${branch}`], work)
  return git(["rev-parse", "HEAD"], work)
}

function createBranch(work: string, name: string, file: string, content: string): string {
  git(["checkout", "-b", name], work)
  const sha = commitFile(work, file, content, `commit on ${name}`)
  git(["checkout", "main"], work)
  return sha
}

function head(path: string): string {
  return git(["rev-parse", "HEAD"], path)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** A script that proves git executed `--upload-pack` pointing at it. */
function writeMarkerScript(path: string, marker: string): void {
  writeFileSync(path, `#!/bin/sh\ntouch ${shellQuote(marker)}\n`, { mode: 0o755 })
}

/** Prepend a git wrapper that sleeps on `clone`, then restore the old PATH. */
function installSlowCloneGit(base: string, delaySeconds: number): () => void {
  const realGit = execFileSync("sh", ["-c", "command -v git"], {
    encoding: "utf8",
    env: process.env,
  }).trim()
  const bin = join(base, "slow-bin")
  mkdirSync(bin)
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = "clone" ]; then sleep ${delaySeconds}; break; fi\ndone\nexec ${shellQuote(realGit)} "$@"\n`,
    { mode: 0o755 },
  )
  const previousPath = process.env.PATH
  process.env.PATH = `${bin}:${previousPath ?? ""}`
  return () => {
    process.env.PATH = previousPath
  }
}

function temporaryEntries(root: string): string[] {
  const repos = join(root, "repos")
  if (!existsSync(repos)) return []
  return readdirSync(repos).filter((entry) => entry.includes(".tmp-"))
}

describe("git repository cache", () => {
  let base: string
  let dataRoot: string
  let fixture: Fixture
  let clock: number

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "occm-git-test-"))
    dataRoot = join(base, "data")
    fixture = initRemote(base)
    clock = Date.now()
  })

  afterEach(() => {
    rmSync(base, { recursive: true, force: true })
  })

  function cache(
    extra: { timeoutMs?: number; lockStaleMs?: number; lockHeartbeatMs?: number } = {},
  ) {
    return createRepoCache({ root: dataRoot, now: () => clock, ...extra })
  }

  function source(overrides: Partial<GitSource> = {}): GitSource {
    return { kind: "git", url: fixture.url, ...overrides }
  }

  test("first sync clones, records state, and lookup finds the checkout", async () => {
    const repoCache = cache()
    const src = source()

    const result = await repoCache.sync(src, { maxAgeHours: 24 })

    expect(result.warning).toBeUndefined()
    expect(result.changed).toBe(true)
    expect(result.path).toBeDefined()
    expect(result.newCommit).toBeDefined()
    expect(existsSync(join(result.path!, ".git"))).toBe(true)
    expect(readFileSync(join(result.path!, "README.md"), "utf8")).toBe("one\n")
    expect(repoCache.lookup(src)).toBe(result.path)
    expect(head(result.path!)).toBe(result.newCommit!)

    const key = repoKey(src)
    const state = JSON.parse(readFileSync(join(dataRoot, "state.json"), "utf8")) as {
      repos: Record<string, { url: string; commit: string; lastFetchAt: number }>
    }
    expect(state.repos[key]!.url).toBe(fixture.url)
    expect(state.repos[key]!.commit).toBe(result.newCommit!)
    expect(state.repos[key]!.lastFetchAt).toBe(clock)
  })

  test("a ref selects a branch, with its own key and checkout", async () => {
    createBranch(fixture.work, "dev", "dev.txt", "from dev")
    const repoCache = cache()
    const mainSource = source()
    const devSource = source({ ref: "dev" })

    expect(repoKey(mainSource)).not.toBe(repoKey(devSource))

    const main = await repoCache.sync(mainSource, { maxAgeHours: 24 })
    const dev = await repoCache.sync(devSource, { maxAgeHours: 24 })

    expect(main.warning).toBeUndefined()
    expect(dev.warning).toBeUndefined()
    expect(main.path).not.toBe(dev.path)
    expect(readFileSync(join(main.path!, "README.md"), "utf8")).toBe("one\n")
    expect(existsSync(join(main.path!, "dev.txt"))).toBe(false)
    expect(readFileSync(join(dev.path!, "dev.txt"), "utf8")).toBe("from dev")
  })

  test("updates only when expired or forced, and reports old/new commits", async () => {
    const repoCache = cache()
    const src = source()

    const first = await repoCache.sync(src, { maxAgeHours: 24 })
    const firstCommit = first.newCommit!

    const secondCommit = commitFile(fixture.work, "two.txt", "two", "second")

    const fresh = await repoCache.sync(src, { maxAgeHours: 24 })
    expect(fresh.changed).toBe(false)
    expect(head(fresh.path!)).toBe(firstCommit)

    clock += 25 * 60 * 60_000

    const expired = await repoCache.sync(src, { maxAgeHours: 24 })
    expect(expired.warning).toBeUndefined()
    expect(expired.changed).toBe(true)
    expect(expired.oldCommit).toBe(firstCommit)
    expect(expired.newCommit).toBe(secondCommit)
    expect(head(expired.path!)).toBe(secondCommit)

    const thirdCommit = commitFile(fixture.work, "three.txt", "three", "third")

    const forced = await repoCache.sync(src, { maxAgeHours: 24, force: true })
    expect(forced.warning).toBeUndefined()
    expect(forced.changed).toBe(true)
    expect(forced.oldCommit).toBe(secondCommit)
    expect(forced.newCommit).toBe(thirdCommit)
    expect(head(forced.path!)).toBe(thirdCommit)
  })

  test("maxAgeHours 0 never updates an existing checkout but still clones a missing one", async () => {
    const repoCache = cache()
    const src = source()

    const first = await repoCache.sync(src, { maxAgeHours: 0 })
    expect(first.changed).toBe(true)
    const firstCommit = first.newCommit!

    const secondCommit = commitFile(fixture.work, "two.txt", "two", "second")

    const unchanged = await repoCache.sync(src, { maxAgeHours: 0 })
    expect(unchanged.changed).toBe(false)
    expect(head(unchanged.path!)).toBe(firstCommit)

    rmSync(first.path!, { recursive: true, force: true })
    expect(repoCache.lookup(src)).toBeUndefined()

    const recloned = await repoCache.sync(src, { maxAgeHours: 0 })
    expect(recloned.warning).toBeUndefined()
    expect(recloned.changed).toBe(true)
    expect(recloned.newCommit).toBe(secondCommit)
    expect(head(recloned.path!)).toBe(secondCommit)
  })

  test("a sha pins an older commit and is never updated", async () => {
    const oldCommit = head(fixture.work)
    commitFile(fixture.work, "newer.txt", "newer", "newer commit")

    const repoCache = cache()
    const src = source({ sha: oldCommit })

    const pinned = await repoCache.sync(src, { maxAgeHours: 24 })
    expect(pinned.warning).toBeUndefined()
    expect(pinned.changed).toBe(true)
    expect(head(pinned.path!)).toBe(oldCommit)

    commitFile(fixture.work, "newest.txt", "newest", "newest commit")
    clock += 48 * 60 * 60_000

    const again = await repoCache.sync(src, { maxAgeHours: 24 })
    expect(again.warning).toBeUndefined()
    expect(again.changed).toBe(false)
    expect(head(again.path!)).toBe(oldCommit)
  })

  test("pinning a nonexistent sha warns and leaves no partial checkout", async () => {
    const sha = "0123456789abcdef0123456789abcdef01234567"
    const repoCache = cache()
    const src = source({ sha })

    const result = await repoCache.sync(src, { maxAgeHours: 24 })

    expect(result.changed).toBe(false)
    expect(result.path).toBeUndefined()
    expect(result.warning).toBeDefined()
    expect(result.warning!.message).toContain(`cannot pin to ${sha}`)
    expect(repoCache.lookup(src)).toBeUndefined()
    expect(temporaryEntries(dataRoot)).toEqual([])
  })

  test("a sha that looks like a git option is rejected before git runs", async () => {
    const marker = join(base, "sha-marker")
    const payload = join(base, "sha-payload")
    writeMarkerScript(payload, marker)
    const repoCache = cache()
    const src = source({ sha: `--upload-pack=${payload}` })

    const result = await repoCache.sync(src, { maxAgeHours: 24 })

    expect(result.changed).toBe(false)
    expect(result.path).toBeUndefined()
    expect(result.warning).toBeDefined()
    expect(result.warning!.message).toContain("invalid sha")
    expect(existsSync(marker)).toBe(false)
    expect(repoCache.lookup(src)).toBeUndefined()
    expect(temporaryEntries(dataRoot)).toEqual([])
  })

  test("a ref that looks like a git option is rejected before git runs", async () => {
    const marker = join(base, "ref-marker")
    const payload = join(base, "ref-payload")
    writeMarkerScript(payload, marker)
    const malicious = `--upload-pack=${payload}`
    const repoCache = cache()
    const first = await repoCache.sync(source(), { maxAgeHours: 24 })
    expect(first.warning).toBeUndefined()

    // Seed a complete checkout under the key the malicious ref would use, so
    // without validation the update fetch would consume the ref as an option.
    mkdirSync(join(dataRoot, "repos"), { recursive: true })
    renameSync(first.path!, join(dataRoot, "repos", repoKey(source({ ref: malicious }))))

    const result = await repoCache.sync(source({ ref: malicious }), { maxAgeHours: 24 })

    expect(result.changed).toBe(false)
    expect(result.path).toBeUndefined()
    expect(result.warning).toBeDefined()
    expect(result.warning!.message).toContain("invalid ref")
    expect(existsSync(marker)).toBe(false)
  })

  test("a missing remote becomes a warning, not an exception", async () => {
    const repoCache = cache()
    const src: GitSource = {
      kind: "git",
      url: fileUrl(join(base, "does-not-exist.git")),
    }

    const result = await repoCache.sync(src, { maxAgeHours: 24 })

    expect(result.changed).toBe(false)
    expect(result.path).toBeUndefined()
    expect(result.warning).toBeDefined()
    expect(result.warning!.scope).toBe(`repo:${src.url}`)
    expect(repoCache.lookup(src)).toBeUndefined()
    expect(temporaryEntries(dataRoot)).toEqual([])
  })

  test("an existing checkout survives the remote disappearing", async () => {
    const repoCache = cache()
    const src = source()

    const first = await repoCache.sync(src, { maxAgeHours: 24 })
    expect(first.warning).toBeUndefined()

    clock += 25 * 60 * 60_000
    rmSync(fixture.remote, { recursive: true, force: true })

    const result = await repoCache.sync(src, { maxAgeHours: 24 })

    expect(result.warning).toBeDefined()
    expect(result.changed).toBe(false)
    expect(result.path).toBe(first.path)
    expect(repoCache.lookup(src)).toBe(first.path)
    expect(head(result.path!)).toBe(first.newCommit!)
  })

  test("warnings redact credentials from the URL", async () => {
    const missing = join(base, "no-such-repo.git")
    const src: GitSource = {
      kind: "git",
      url: `file://user:pass@localhost${missing}`,
    }
    const repoCache = cache({ timeoutMs: 10_000 })

    const result = await repoCache.sync(src, { maxAgeHours: 24 })

    expect(result.warning).toBeDefined()
    const text = JSON.stringify(result.warning)
    expect(text).not.toContain("user:pass")
    expect(result.warning!.scope).toBe(`repo:file://localhost${missing}`)
  })

  test("warnings redact a password that itself contains @ from scope and message", async () => {
    const src: GitSource = {
      kind: "git",
      url: "https://user:p@ss@127.0.0.1:1/repo.git",
    }
    const repoCache = cache({ timeoutMs: 10_000 })

    const result = await repoCache.sync(src, { maxAgeHours: 24 })

    expect(result.warning).toBeDefined()
    for (const text of [result.warning!.scope, result.warning!.message]) {
      expect(text).not.toContain("p@ss")
      expect(text).not.toContain("ss@")
    }
    expect(result.warning!.scope).toBe("repo:https://127.0.0.1:1/repo.git")
  })

  test("two concurrent syncs in one process share one clone", async () => {
    const repoCache = cache()
    const src = source()
    const log = join(base, "git.log")
    const realGit = execFileSync("sh", ["-c", "command -v git"], {
      encoding: "utf8",
      env: process.env,
    }).trim()
    const bin = join(base, "bin")
    mkdirSync(bin)
    const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> ${quote(log)}\nexec ${quote(realGit)} "$@"\n`,
      { mode: 0o755 },
    )

    const previousPath = process.env.PATH
    process.env.PATH = `${bin}:${previousPath ?? ""}`
    try {
      const [a, b] = await Promise.all([
        repoCache.sync(src, { maxAgeHours: 24 }),
        repoCache.sync(src, { maxAgeHours: 24 }),
      ])
      expect(a.changed).toBe(true)
      expect(b.changed).toBe(true)
      expect(a.path).toBe(b.path)

      // A later call is already fresh and must not clone or fetch.
      await repoCache.sync(src, { maxAgeHours: 24 })
    } finally {
      process.env.PATH = previousPath
    }

    const lines = readFileSync(log, "utf8").split("\n")
    const clones = lines.filter((line) => /(^|\s)clone(\s|$)/.test(line))
    const fetches = lines.filter((line) => /(^|\s)fetch(\s|$)/.test(line))
    expect(clones).toHaveLength(1)
    expect(fetches).toHaveLength(0)
  })

  test("a waiter sees a clone finished by another cache and does not clone again", async () => {
    const firstCache = cache()
    const secondCache = cache()
    const src = source()

    const [a, b] = await Promise.all([
      firstCache.sync(src, { maxAgeHours: 24 }),
      secondCache.sync(src, { maxAgeHours: 24 }),
    ])

    expect(a.warning).toBeUndefined()
    expect(b.warning).toBeUndefined()
    expect([a, b].filter((result) => result.changed)).toHaveLength(1)
    expect(a.path).toBe(b.path)
    expect(firstCache.lookup(src)).toBe(a.path)
    expect(secondCache.lookup(src)).toBe(a.path)
    expect(temporaryEntries(dataRoot)).toEqual([])
  })

  test("an old lock is treated as stale and taken over", async () => {
    const repoCache = cache({ lockStaleMs: 1_000 })
    const src = source()
    const key = repoKey(src)
    mkdirSync(join(dataRoot, "repos"), { recursive: true })
    const lock = join(dataRoot, "repos", `${key}.lock`)
    mkdirSync(lock)
    const old = new Date(clock - 5_000)
    utimesSync(lock, old, old)

    const result = await repoCache.sync(src, { maxAgeHours: 24 })

    expect(result.warning).toBeUndefined()
    expect(result.changed).toBe(true)
    expect(existsSync(lock)).toBe(false)
  })

  test("a waiter waits past the git timeout until a dead lock can expire", async () => {
    const lockStaleMs = 2_500
    const repoCache = cache({ lockStaleMs, lockHeartbeatMs: 100, timeoutMs: 2_000 })
    const src = source()
    const key = repoKey(src)
    mkdirSync(join(dataRoot, "repos"), { recursive: true })
    const lock = join(dataRoot, "repos", `${key}.lock`)
    mkdirSync(lock)
    const fresh = new Date(clock)
    utimesSync(lock, fresh, fresh)

    let settled = false
    const promise = repoCache.sync(src, { maxAgeHours: 24 }).finally(() => {
      settled = true
    })

    await sleep(2_100)
    expect(settled).toBe(false)
    expect(existsSync(lock)).toBe(true)

    clock += lockStaleMs + 100
    const result = await promise

    expect(result.warning).toBeUndefined()
    expect(result.changed).toBe(true)
    expect(existsSync(lock)).toBe(false)
  })

  test("a heartbeat keeps a live lock from being taken over past lockStaleMs", async () => {
    const lockStaleMs = 120
    const lockHeartbeatMs = 20
    const repoCache = cache({ lockStaleMs, lockHeartbeatMs, timeoutMs: 10_000 })
    const otherCache = cache({ lockStaleMs, lockHeartbeatMs, timeoutMs: 10_000 })
    const src = source()
    const key = repoKey(src)
    const lock = join(dataRoot, "repos", `${key}.lock`)
    const restorePath = installSlowCloneGit(base, 0.6)

    try {
      const holderPromise = repoCache.sync(src, { maxAgeHours: 24 })
      for (let i = 0; i < 200; i++) {
        if (existsSync(lock) && existsSync(join(lock, "owner"))) break
        await sleep(5)
      }
      expect(existsSync(lock)).toBe(true)
      const owner = readFileSync(join(lock, "owner"), "utf8")

      // Let the injected clock pass the stale threshold; the heartbeat runs in
      // real time and must move the lock's mtime with the clock.
      clock += lockStaleMs + 500
      await sleep(lockHeartbeatMs * 3)
      expect(statSync(lock).mtimeMs).toBeGreaterThanOrEqual(clock - 1)

      const waiterPromise = otherCache.sync(src, { maxAgeHours: 24 })
      await sleep(lockStaleMs * 2)
      expect(existsSync(lock)).toBe(true)
      expect(readFileSync(join(lock, "owner"), "utf8")).toBe(owner)

      const holder = await holderPromise
      const waiter = await waiterPromise
      expect(holder.warning).toBeUndefined()
      expect(holder.changed).toBe(true)
      expect(waiter.warning).toBeUndefined()
      expect(waiter.changed).toBe(false)
      expect(waiter.path).toBe(holder.path)
    } finally {
      restorePath()
    }
  })

  test("a fresh lock makes the second caller wait, then proceeds", async () => {
    const repoCache = cache({ lockStaleMs: 60_000, timeoutMs: 10_000 })
    const src = source()
    const key = repoKey(src)
    mkdirSync(join(dataRoot, "repos"), { recursive: true })
    const lock = join(dataRoot, "repos", `${key}.lock`)
    mkdirSync(lock)
    const fresh = new Date(clock)
    utimesSync(lock, fresh, fresh)

    const started = Date.now()
    let settled = false
    const promise = repoCache.sync(src, { maxAgeHours: 24 }).finally(() => {
      settled = true
    })

    await sleep(150)
    expect(settled).toBe(false)
    expect(existsSync(lock)).toBe(true)

    rmSync(lock, { recursive: true, force: true })
    const result = await promise

    expect(result.warning).toBeUndefined()
    expect(result.changed).toBe(true)
    expect(Date.now() - started).toBeGreaterThanOrEqual(140)
  })
})
