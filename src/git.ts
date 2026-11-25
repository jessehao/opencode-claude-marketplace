// Shallow repository cache for git-backed marketplaces and plugin sources.
// See docs/design.md ("Storage", "Git", "Startup and updates").

import { execFile } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { redactUrls } from "./redact.ts"
import type { GitSource, RepoLookup, Warning } from "./types.ts"

export interface RepoCacheOptions {
  /** Data root, i.e. `<dataRoot>`; clones live in `<root>/repos/`, state in `<root>/state.json`. */
  root: string
  /** Timeout for one git command, default 120_000. */
  timeoutMs?: number
  /** A lock whose mtime is older than this is stale, default 2 minutes. */
  lockStaleMs?: number
  /** Refresh the lock's mtime this often while held, default 30 seconds. */
  lockHeartbeatMs?: number
  /** Injectable clock for tests, default Date.now. */
  now?: () => number
}

export interface SyncResult {
  /** Usable checkout path after syncing; undefined if it was never cloned successfully. */
  path?: string
  /** Whether this call changed the checkout (new clone, or a different commit after an update). */
  changed: boolean
  oldCommit?: string
  newCommit?: string
  warning?: Warning
}

/** Git arguments applied to every invocation. */
const GLOBAL_GIT_ARGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "protocol.ext.allow=never",
]

const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_LOCK_STALE_MS = 2 * 60_000
const DEFAULT_LOCK_HEARTBEAT_MS = 30_000
/** Wait a little past `lockStaleMs` so a dead holder's lock can expire and be taken over. */
const LOCK_WAIT_MARGIN_MS = 1_000

/** A decimal SHA (abbreviated or full). */
const SHA_RE = /^[0-9a-fA-F]{7,64}$/
/** A branch or tag name that cannot be mistaken for a git option or revision syntax. */
const REF_RE = /^[A-Za-z0-9._/-]+$/

interface RepoState {
  url: string
  ref?: string
  sha?: string
  /** Commit currently checked out at `repos/<key>`. */
  commit?: string
  /** Epoch milliseconds of the last successful clone/fetch. */
  lastFetchAt?: number
}

interface StateFile {
  repos: Record<string, RepoState>
}

class GitError extends Error {
  readonly detail: string

  constructor(message: string, detail: string) {
    super(message)
    this.name = "GitError"
    this.detail = detail
  }
}

/** Stable cache key: sha256(url|ref|sha), first 16 hex chars. */
export function repoKey(source: GitSource): string {
  return createHash("sha256")
    .update(`${source.url}|${source.ref ?? ""}|${source.sha ?? ""}`)
    .digest("hex")
    .slice(0, 16)
}

/**
 * Reject a source whose sha or ref could be read as a git option. The resolver
 * validates them too, but the git layer must not depend on that.
 */
function invalidSource(source: GitSource): string | undefined {
  if (source.sha !== undefined && source.sha !== "" && !SHA_RE.test(source.sha)) {
    return "invalid sha: expected 7 to 64 hexadecimal characters"
  }
  if (source.ref !== undefined) {
    if (
      !REF_RE.test(source.ref) ||
      source.ref.startsWith("-") ||
      source.ref.includes("..")
    ) {
      return "invalid ref: expected letters, digits, '.', '_' or '/', without '..' and not starting with '-'"
    }
  }
  return undefined
}

function cleanMessage(text: string): string {
  const clean = redactUrls(text).replace(/\s+/g, " ").trim()
  return clean.length > 800 ? `${clean.slice(0, 797)}...` : clean
}

function warningFor(source: GitSource, message: string): Warning {
  return {
    scope: `repo:${redactUrls(source.url)}`,
    message: cleanMessage(message),
  }
}

function errorDetail(error: unknown): string {
  if (error instanceof GitError) return error.detail
  if (error instanceof Error) return error.message
  return String(error)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function createRepoCache(options: RepoCacheOptions): {
  lookup: RepoLookup
  sync(source: GitSource, opts: { maxAgeHours: number; force?: boolean }): Promise<SyncResult>
} {
  const root = options.root
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const lockStaleMs = options.lockStaleMs ?? DEFAULT_LOCK_STALE_MS
  const lockHeartbeatMs = options.lockHeartbeatMs ?? DEFAULT_LOCK_HEARTBEAT_MS
  const now = options.now ?? Date.now

  const reposDir = join(root, "repos")
  const statePath = join(root, "state.json")

  /** Same-process coalescing: one promise per repo key. */
  const inflight = new Map<string, Promise<SyncResult>>()

  // Wait past `lockStaleMs` so a dead holder's lock can be detected and taken
  // over. A live holder refreshes its mtime, so it is never considered stale.
  const lockWaitMs = lockStaleMs + LOCK_WAIT_MARGIN_MS

  function repoPath(key: string): string {
    return join(reposDir, key)
  }

  function lockPath(key: string): string {
    return join(reposDir, `${key}.lock`)
  }

  function isComplete(path: string): boolean {
    return existsSync(join(path, ".git"))
  }

  function lookup(source: GitSource): string | undefined {
    const path = repoPath(repoKey(source))
    return isComplete(path) ? path : undefined
  }

  function readState(): StateFile {
    try {
      const parsed: unknown = JSON.parse(readFileSync(statePath, "utf8"))
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        "repos" in parsed &&
        parsed.repos !== null &&
        typeof parsed.repos === "object"
      ) {
        return { repos: { ...(parsed.repos as Record<string, RepoState>) } }
      }
    } catch {
      // Missing or corrupt state: treat everything as unknown.
    }
    return { repos: {} }
  }

  function writeState(state: StateFile): void {
    mkdirSync(root, { recursive: true })
    const tmp = join(root, `.state-${process.pid}-${randomBytes(6).toString("hex")}.json`)
    try {
      writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8")
      renameSync(tmp, statePath)
    } catch (error) {
      try {
        rmSync(tmp, { force: true })
      } catch {
        // ignore cleanup failures
      }
      throw error
    }
  }

  function updateState(key: string, patch: RepoState): void {
    // Re-read so keys written by another process are not clobbered.
    const state = readState()
    state.repos[key] = { ...state.repos[key], ...patch }
    writeState(state)
  }

  function gitEnv(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: "never",
      GIT_ASKPASS: "",
      SSH_ASKPASS: "",
    }
  }

  function runGit(args: string[], cwd?: string): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(
        "git",
        [...GLOBAL_GIT_ARGS, ...args],
        {
          cwd,
          env: gitEnv(),
          encoding: "utf8",
          timeout: timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          if (error === null) {
            resolve(String(stdout ?? ""))
            return
          }
          const err = error as NodeJS.ErrnoException & {
            killed?: boolean
            signal?: string
          }
          const raw = String(stderr ?? "").trim()
          let detail: string
          if (err.code === "ENOENT") {
            detail = "git is not installed or not on PATH"
          } else if (err.killed === true) {
            detail = `git timed out after ${timeoutMs}ms`
          } else {
            detail = raw !== "" ? raw : err.message
          }
          reject(new GitError(detail, detail))
        },
      )
    })
  }

  function needsFetch(state: RepoState | undefined, opts: { maxAgeHours: number; force?: boolean }): boolean {
    if (!(opts.maxAgeHours > 0)) return false
    if (opts.force === true) return true
    const last = state?.lastFetchAt
    if (typeof last !== "number" || !Number.isFinite(last)) return true
    return now() - last >= opts.maxAgeHours * 3_600_000
  }

  async function currentCommit(repo: string): Promise<string> {
    return (await runGit(["rev-parse", "HEAD"], repo)).trim()
  }

  async function pinToSha(
    repo: string,
    source: GitSource,
    sha: string,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    // Fast path: the clone already sits on the wanted commit.
    try {
      const head = await currentCommit(repo)
      if (head === sha || (sha.length >= 7 && head.startsWith(sha))) return { ok: true }
    } catch {
      // continue with the normal path
    }

    let firstError = ""
    try {
      await runGit(["fetch", "--depth", "1", "--end-of-options", "origin", sha], repo)
      await runGit(["checkout", "--detach", "--force", "--end-of-options", sha], repo)
      return { ok: true }
    } catch (error) {
      firstError = errorDetail(error)
    }

    // Some servers refuse fetching an arbitrary SHA. Fetch the ref's full
    // history (a shallow clone has to be unshallowed first), then check out locally.
    try {
      try {
        const args = ["fetch", "--unshallow", "--end-of-options", "origin"]
        if (source.ref !== undefined) args.push(source.ref)
        await runGit(args, repo)
      } catch {
        // Already complete, or unshallow unsupported: plain fetch.
        const args = ["fetch", "--end-of-options", "origin"]
        if (source.ref !== undefined) args.push(source.ref)
        await runGit(args, repo)
      }
      await runGit(["checkout", "--detach", "--force", "--end-of-options", sha], repo)
      return { ok: true }
    } catch (error) {
      const secondError = errorDetail(error)
      return { ok: false, error: secondError !== "" ? secondError : firstError }
    }
  }

  /** Keep a live lock's mtime fresh so other processes never mistake it for stale. */
  function startHeartbeat(path: string, token: string): () => void {
    const timer = setInterval(() => {
      try {
        // A stale-lock takeover may now own this path; stop touching it.
        if (readFileSync(join(path, "owner"), "utf8") !== token) {
          clearInterval(timer)
          return
        }
        const at = new Date(now())
        utimesSync(path, at, at)
      } catch {
        clearInterval(timer)
      }
    }, lockHeartbeatMs)
    timer.unref()
    return () => clearInterval(timer)
  }

  async function acquireLock(key: string): Promise<{ release: () => void } | undefined> {
    mkdirSync(reposDir, { recursive: true })
    const path = lockPath(key)
    const deadline = now() + lockWaitMs
    let delay = 25

    for (;;) {
      const token = randomBytes(8).toString("hex")
      let created = false
      try {
        mkdirSync(path)
        created = true
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== "EEXIST") throw error
      }

      if (created) {
        try {
          writeFileSync(join(path, "owner"), token, "utf8")
        } catch (error) {
          try {
            rmSync(path, { recursive: true, force: true })
          } catch {
            // ignore
          }
          throw error
        }
        const stopHeartbeat = startHeartbeat(path, token)
        return {
          release: () => {
            stopHeartbeat()
            try {
              // Do not remove a lock that a stale-lock takeover now owns.
              if (readFileSync(join(path, "owner"), "utf8") !== token) return
            } catch {
              return
            }
            try {
              rmSync(path, { recursive: true, force: true })
            } catch {
              // ignore
            }
          },
        }
      }

      let mtimeMs: number
      try {
        mtimeMs = statSync(path).mtimeMs
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === "ENOENT") {
          // The holder released it between mkdir and stat; retry immediately.
          continue
        }
        return undefined
      }

      if (now() - mtimeMs > lockStaleMs) {
        try {
          // The holder may have refreshed it just after our stat; re-check.
          if (now() - statSync(path).mtimeMs <= lockStaleMs) continue
          rmSync(path, { recursive: true, force: true })
          continue
        } catch {
          // Could not remove it (another waiter, missing permissions): fall
          // through and wait instead of spinning forever.
        }
      }

      if (now() >= deadline) return undefined
      await sleep(delay)
      delay = Math.min(delay * 2, 250)
    }
  }

  async function clone(
    key: string,
    source: GitSource,
  ): Promise<SyncResult> {
    const dest = repoPath(key)
    const tmp = join(
      reposDir,
      `${key}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`,
    )
    const args = [
      "clone",
      "--depth",
      "1",
      "--single-branch",
      "--no-recurse-submodules",
    ]
    if (source.ref !== undefined) args.push("--branch", source.ref)
    args.push("--", source.url, tmp)

    try {
      await runGit(args)

      if (source.sha !== undefined) {
        const pinned = await pinToSha(tmp, source, source.sha)
        if (!pinned.ok) {
          rmSync(tmp, { recursive: true, force: true })
          return {
            changed: false,
            warning: warningFor(source, `cannot pin to ${source.sha}: ${pinned.error}`),
          }
        }
      }

      const commit = await currentCommit(tmp)

      // A crashed earlier attempt may have left an incomplete directory.
      if (existsSync(dest)) rmSync(dest, { recursive: true, force: true })
      renameSync(tmp, dest)

      let stateWarning: Warning | undefined
      try {
        updateState(key, {
          url: source.url,
          ref: source.ref,
          sha: source.sha,
          commit,
          lastFetchAt: now(),
        })
      } catch (error) {
        stateWarning = warningFor(source, `cannot write state.json: ${errorDetail(error)}`)
      }

      return { path: dest, changed: true, newCommit: commit, warning: stateWarning }
    } catch (error) {
      rmSync(tmp, { recursive: true, force: true })
      return {
        changed: false,
        warning: warningFor(source, `clone failed: ${errorDetail(error)}`),
      }
    }
  }

  async function update(
    key: string,
    source: GitSource,
    state: RepoState | undefined,
  ): Promise<SyncResult> {
    const dest = repoPath(key)

    let oldCommit: string | undefined
    try {
      oldCommit = await currentCommit(dest)
    } catch {
      oldCommit = state?.commit
    }

    try {
      await runGit(
        ["fetch", "--depth", "1", "--end-of-options", "origin", source.ref ?? "HEAD"],
        dest,
      )
      await runGit(
        ["checkout", "--detach", "--force", "--end-of-options", "FETCH_HEAD"],
        dest,
      )
    } catch (error) {
      return {
        path: dest,
        changed: false,
        oldCommit,
        newCommit: oldCommit,
        warning: warningFor(source, `update failed: ${errorDetail(error)}`),
      }
    }

    let newCommit: string
    try {
      newCommit = await currentCommit(dest)
    } catch (error) {
      return {
        path: dest,
        changed: false,
        oldCommit,
        newCommit: oldCommit,
        warning: warningFor(source, `cannot read HEAD: ${errorDetail(error)}`),
      }
    }

    let stateWarning: Warning | undefined
    try {
      updateState(key, {
        url: source.url,
        ref: source.ref,
        sha: source.sha,
        commit: newCommit,
        lastFetchAt: now(),
      })
    } catch (error) {
      stateWarning = warningFor(source, `cannot write state.json: ${errorDetail(error)}`)
    }

    return {
      path: dest,
      changed: oldCommit !== newCommit,
      oldCommit,
      newCommit,
      warning: stateWarning,
    }
  }

  async function doSync(
    key: string,
    source: GitSource,
    opts: { maxAgeHours: number; force?: boolean },
  ): Promise<SyncResult> {
    let path = repoPath(key)
    try {
      mkdirSync(reposDir, { recursive: true })

      const pinned = source.sha !== undefined && source.sha !== ""
      let state = readState().repos[key]
      const lastFetchBeforeLock = state?.lastFetchAt

      // Fast path: nothing to do, and no lock needed.
      if (isComplete(path)) {
        if (pinned) {
          const commit = state?.commit
          return {
            path,
            changed: false,
            oldCommit: commit,
            newCommit: commit,
          }
        }
        if (!needsFetch(state, opts)) {
          const commit = state?.commit
          return {
            path,
            changed: false,
            oldCommit: commit,
            newCommit: commit,
          }
        }
      }

      const lock = await acquireLock(key)
      if (lock === undefined) {
        return {
          path: isComplete(path) ? path : undefined,
          changed: false,
          warning: warningFor(source, "timed out waiting for the repository lock"),
        }
      }

      try {
        // Another process may have finished while we waited.
        state = readState().repos[key]
        if (!isComplete(path)) {
          return await clone(key, source)
        }

        if (pinned) {
          const commit = state?.commit
          return {
            path,
            changed: false,
            oldCommit: commit,
            newCommit: commit,
          }
        }

        // Someone else fetched while we waited for the lock; do not repeat it.
        if (state?.lastFetchAt !== lastFetchBeforeLock) {
          const commit = state?.commit
          return {
            path,
            changed: false,
            oldCommit: commit,
            newCommit: commit,
          }
        }

        if (!needsFetch(state, opts)) {
          const commit = state?.commit
          return {
            path,
            changed: false,
            oldCommit: commit,
            newCommit: commit,
          }
        }

        return await update(key, source, state)
      } finally {
        lock.release()
      }
    } catch (error) {
      return {
        path: isComplete(path) ? path : undefined,
        changed: false,
        warning: warningFor(source, errorDetail(error)),
      }
    }
  }

  function sync(
    source: GitSource,
    opts: { maxAgeHours: number; force?: boolean },
  ): Promise<SyncResult> {
    const invalid = invalidSource(source)
    if (invalid !== undefined) {
      return Promise.resolve({
        changed: false,
        warning: warningFor(source, invalid),
      })
    }

    const key = repoKey(source)
    const running = inflight.get(key)
    if (running !== undefined) return running

    let promise: Promise<SyncResult>
    promise = doSync(key, source, opts).finally(() => {
      if (inflight.get(key) === promise) inflight.delete(key)
    })
    inflight.set(key, promise)
    return promise
  }

  return { lookup, sync }
}
