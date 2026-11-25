// Shared helpers for the unit tests: temp marketplaces built on the fly and
// a SnapshotEnv stub. No git, no network.

import { mkdtempSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { SnapshotEnv } from "../src/types"

/** Absolute path of a test fixture directory (realpath'd so symlinked tmp dirs compare equal). */
import { realpathSync } from "node:fs"

export const fixturesRoot = realpathSync(path.join(import.meta.dir, "fixtures"))

export function fixture(...parts: string[]): string {
  return path.join(fixturesRoot, ...parts)
}

/** Create a temp directory the test must clean up itself (or let the OS do it). */
export function tempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "ocm-test-"))
}

export function makeEnv(overrides?: Partial<SnapshotEnv>): SnapshotEnv {
  return {
    lookup: () => undefined,
    pluginDataDir: (marketplace, plugin) => `/data/plugin-data/${marketplace}--${plugin}`,
    projectDir: "/proj",
    processEnv: {},
    ...overrides,
  }
}
