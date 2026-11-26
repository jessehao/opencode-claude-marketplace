// Integration tests for src/hook-runner.ts: real processes, real pipes.
// See docs/contributing/hooks-design.md ("Testing", "Integration (hook-runner)").

import { afterAll, describe, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  interpretHookResult,
  runHook,
  runHooks,
  setHookConcurrencyForTests,
} from "../../src/hook-runner.ts"
import type { HookRecord } from "../../src/types.ts"

const dirs: string[] = []
const strayPids: number[] = []

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ocm-hook-")))
  dirs.push(dir)
  return dir
}

function script(dir: string, name: string, content: string): string {
  const path = join(dir, name)
  writeFileSync(path, content)
  chmodSync(path, 0o755)
  return path
}

function record(overrides: Partial<HookRecord> & { command: string }): HookRecord {
  return {
    owner: "test-plugin@test-market",
    namespace: "test-plugin",
    event: "PreToolUse",
    timeoutSec: 10,
    async: false,
    onFailure: "continue",
    pluginRoot: "/plugin-root",
    pluginData: "/plugin-data",
    ...overrides,
  }
}

function ctx(dir: string, env?: Record<string, string | undefined>) {
  return { cwd: dir, projectDir: dir, env: env ?? { ...process.env } }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitForDeath(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return true
    await sleep(50)
  }
  return !processAlive(pid)
}

afterAll(() => {
  for (const pid of strayPids) {
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      // already gone
    }
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

describe("runHook: input and spawn forms", () => {
  test("writes the JSON input to stdin and closes it", async () => {
    const dir = tempDir()
    const out = join(dir, "stdin.json")
    const hook = script(dir, "read-stdin.sh", `#!/bin/sh\ncat > "${out}"\n`)
    const input = {
      session_id: "ses-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "echo hi" },
    }

    const result = await runHook(record({ command: hook, args: [] }), input, ctx(dir))

    expect(result.failedToStart).toBe(false)
    expect(result.timedOut).toBe(false)
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual(input)
  })

  test("substitutes the three variables in command and args and exports them", async () => {
    const dir = tempDir()
    const hook = script(
      dir,
      "inspect.sh",
      [
        "#!/bin/sh",
        'printf "arg1=%s\\n" "$1"',
        'printf "arg2=%s\\n" "$2"',
        'printf "root=%s\\n" "$CLAUDE_PLUGIN_ROOT"',
        'printf "data=%s\\n" "$CLAUDE_PLUGIN_DATA"',
        'printf "project=%s\\n" "$CLAUDE_PROJECT_DIR"',
        'printf "cwd=%s\\n" "$(pwd -P)"',
        'printf "otel=%s\\n" "${OTEL_SECRET-unset}"',
        'printf "keep=%s\\n" "${KEEP-unset}"',
      ].join("\n") + "\n",
    )
    const pluginData = join(dir, "plugin data")
    const env = { PATH: process.env.PATH, OTEL_SECRET: "leaked", KEEP: "kept" }

    const result = await runHook(
      record({
        command: "${CLAUDE_PLUGIN_ROOT}/inspect.sh",
        args: ["${CLAUDE_PLUGIN_DATA}/x y", "${CLAUDE_PROJECT_DIR}/z"],
        pluginRoot: dir,
        pluginData,
      }),
      {},
      ctx(dir, env),
    )

    expect(result.exitCode).toBe(0)
    const lines = result.stdout.trim().split("\n")
    expect(lines).toContain(`arg1=${pluginData}/x y`)
    expect(lines).toContain(`arg2=${dir}/z`)
    expect(lines).toContain(`root=${dir}`)
    expect(lines).toContain(`data=${pluginData}`)
    expect(lines).toContain(`project=${dir}`)
    expect(lines).toContain(`cwd=${dir}`)
    expect(lines).toContain("otel=unset")
    expect(lines).toContain("keep=kept")
  })

  test("exec form keeps a spaced argument as one argument", async () => {
    const dir = tempDir()
    const hook = script(
      dir,
      "args.sh",
      '#!/bin/sh\nprintf "count=%s\\n" "$#"\nprintf "one=%s\\n" "$1"\n',
    )

    const result = await runHook(
      record({ command: hook, args: ["a  b c"] }),
      {},
      ctx(dir),
    )

    expect(result.stdout).toContain("count=1")
    expect(result.stdout).toContain("one=a  b c")
  })

  test("shell form runs the command through /bin/sh (pipes work)", async () => {
    const dir = tempDir()
    const result = await runHook(
      record({ command: "printf 'a\\nb\\nc\\n' | wc -l" }),
      {},
      ctx(dir),
    )

    expect(result.exitCode).toBe(0)
    expect(result.stdout.trim()).toBe("3")
  })

  test("a hook that never reads stdin causes no failure (EPIPE is ignored)", async () => {
    const dir = tempDir()
    const result = await runHook(
      record({ command: "exit 0" }),
      { payload: "x".repeat(600_000) },
      ctx(dir),
    )

    expect(result.exitCode).toBe(0)
    expect(result.failedToStart).toBe(false)
    expect(result.stderr).toBe("")
  })

  test("reads at most 1 MiB of stdout and stderr", async () => {
    const dir = tempDir()
    const command =
      "head -c 1200000 /dev/zero | tr '\\0' x; head -c 1200000 /dev/zero | tr '\\0' y >&2"

    const result = await runHook(record({ command }), {}, ctx(dir))

    expect(result.exitCode).toBe(0)
    expect(result.stdout.length).toBe(1024 * 1024)
    expect(result.stderr.length).toBe(1024 * 1024)
    expect(result.stdout[0]).toBe("x")
    expect(result.stderr[0]).toBe("y")
  })
})

describe("runHook: timeouts and background processes", () => {
  test(
    "a timeout TERMs then KILLs the whole process group",
    async () => {
      const dir = tempDir()
      const pidFile = join(dir, "grandchild.pid")
      const hook = script(
        dir,
        "timeout.sh",
        [
          "#!/bin/sh",
          "( trap '' TERM; while :; do sleep 1; done ) &",
          `echo $! > "${pidFile}"`,
          "sleep 300",
        ].join("\n") + "\n",
      )

      const result = await runHook(
        record({ command: hook, args: [], timeoutSec: 1 }),
        {},
        ctx(dir),
      )

      expect(result.timedOut).toBe(true)
      // 1 s timeout + 2 s SIGTERM grace.
      expect(result.durationMs).toBeGreaterThanOrEqual(2_500)

      const pid = Number(readFileSync(pidFile, "utf8").trim())
      strayPids.push(pid)
      expect(await waitForDeath(pid, 3_000)).toBe(true)
    },
    15_000,
  )

  test(
    "stops reading 2 s after the hook exits when a background child holds the pipes",
    async () => {
      const dir = tempDir()
      const hook = script(
        dir,
        "background.sh",
        ["#!/bin/sh", "sleep 5 &", "echo done"].join("\n") + "\n",
      )

      const started = Date.now()
      const result = await runHook(
        record({ command: hook, args: [], timeoutSec: 10 }),
        {},
        ctx(dir),
      )
      const elapsed = Date.now() - started

      expect(result.exitCode).toBe(0)
      expect(result.stdout.trim()).toBe("done")
      expect(result.timedOut).toBe(false)
      expect(elapsed).toBeGreaterThanOrEqual(1_900)
      expect(elapsed).toBeLessThan(4_000)
    },
    15_000,
  )

  test(
    "async hooks return at once, are not timeout-bound and do not hold the process",
    async () => {
      const dir = tempDir()
      const marker = join(dir, "async-marker")
      const hook = script(
        dir,
        "async.sh",
        ["#!/bin/sh", "sleep 1.5", `echo done > "${marker}"`].join("\n") + "\n",
      )

      const started = Date.now()
      const outcomes = await runHooks(
        [record({ command: hook, args: [], timeoutSec: 1, async: true })],
        {},
        ctx(dir),
      )
      const elapsed = Date.now() - started

      expect(elapsed).toBeLessThan(500)
      expect(outcomes).toEqual([{ ignored: [] }])

      const deadline = Date.now() + 6_000
      while (!existsSync(marker) && Date.now() < deadline) await sleep(50)
      expect(existsSync(marker)).toBe(true)
      expect(readFileSync(marker, "utf8").trim()).toBe("done")
    },
    15_000,
  )
})

describe("runHooks: failures, order and concurrency", () => {
  test("onFailure: block turns a start failure into a PreToolUse block", async () => {
    const dir = tempDir()
    const outcome = await runHooks(
      [
        record({
          command: join(dir, "does-not-exist"),
          args: [],
          onFailure: "block",
        }),
      ],
      {},
      ctx(dir),
    )

    expect(outcome[0]?.failure).toBeDefined()
    expect(outcome[0]?.block).toBeDefined()
    expect(outcome[0]?.block).toContain("failed to start")
  })

  test("returns outcomes in record order", async () => {
    const dir = tempDir()
    const first = script(dir, "first.sh", "#!/bin/sh\nprintf first\n")
    const second = script(dir, "second.sh", "#!/bin/sh\nprintf second\n")

    const outcomes = await runHooks(
      [
        record({ command: first, args: [], event: "UserPromptSubmit" }),
        record({ command: second, args: [], event: "UserPromptSubmit" }),
      ],
      {},
      ctx(dir),
    )

    expect(outcomes[0]?.context).toBe("first")
    expect(outcomes[1]?.context).toBe("second")
  })

  test(
    "a process-wide limit of 3 keeps at most 3 of 10 hooks running",
    async () => {
      const dir = tempDir()
      const shared = join(dir, "shared")
      const hook = script(
        dir,
        "concurrent.sh",
        [
          "#!/bin/sh",
          'DIR="$1"',
          'mkdir -p "$DIR"',
          'lock() { while ! mkdir "$DIR/lock" 2>/dev/null; do sleep 0.01; done; }',
          'unlock() { rmdir "$DIR/lock"; }',
          "lock",
          'n=$(( $(cat "$DIR/count" 2>/dev/null || echo 0) + 1 ))',
          'echo "$n" > "$DIR/count"',
          'max=$(cat "$DIR/max" 2>/dev/null || echo 0)',
          'if [ "$n" -gt "$max" ]; then echo "$n" > "$DIR/max"; fi',
          "unlock",
          "sleep 0.3",
          "lock",
          'n=$(( $(cat "$DIR/count") - 1 ))',
          'echo "$n" > "$DIR/count"',
          "unlock",
        ].join("\n") + "\n",
      )

      setHookConcurrencyForTests(3)
      try {
        const records = Array.from({ length: 10 }, () =>
          record({ command: hook, args: [shared] }),
        )
        const outcomes = await runHooks(records, {}, ctx(dir))
        expect(outcomes.length).toBe(10)
        expect(outcomes.every((o) => o.failure === undefined)).toBe(true)

        const max = Number(readFileSync(join(shared, "max"), "utf8").trim())
        expect(max).toBeLessThanOrEqual(3)
        expect(max).toBe(3)
      } finally {
        setHookConcurrencyForTests(8)
      }
    },
    20_000,
  )
})

describe("runHook/interpretHookResult wiring", () => {
  test("a real exit-2 hook blocks with its stderr", async () => {
    const dir = tempDir()
    const hook = script(dir, "deny.sh", "#!/bin/sh\necho nope >&2\nexit 2\n")

    const [outcome] = await runHooks(
      [record({ command: hook, args: [] })],
      {},
      ctx(dir),
    )

    expect(outcome?.block).toBe("nope")
    expect(outcome?.failure).toBeUndefined()
  })

  test("a real invalid JSON exit-0 hook is a failure", async () => {
    const dir = tempDir()
    const hook = script(dir, "bad-json.sh", "#!/bin/sh\nprintf '{\"a\":}\\n'\n")

    const [outcome] = await runHooks(
      [record({ command: hook, args: [], event: "SessionStart" })],
      {},
      ctx(dir),
    )

    expect(outcome?.failure).toContain("invalid JSON")
    expect(outcome?.context).toBeUndefined()
  })

  test("interpretHookResult accepts a hand-built result", () => {
    const outcome = interpretHookResult(
      "UserPromptSubmit",
      record({ command: "x", event: "UserPromptSubmit" }),
      {
        exitCode: 0,
        stdout: "context from stdout\n",
        stderr: "",
        timedOut: false,
        failedToStart: false,
        durationMs: 1,
      },
    )
    expect(outcome.context).toBe("context from stdout")
  })
})
