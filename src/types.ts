// Shared contracts between modules. See docs/design.md for the behaviour behind each field.

/** A problem worth telling the user about. Never thrown; collected and logged. */
export interface Warning {
  /** What the warning is about: `config`, `marketplace:<name>`, `plugin:<plugin>@<marketplace>`. */
  scope: string
  message: string
}

/** A git repository to keep a shallow clone of. `url` is already normalized (see config.ts). */
export interface GitSource {
  kind: "git"
  url: string
  ref?: string
  sha?: string
}

/** A directory used in place. Never cloned, fetched or written. */
export interface LocalSource {
  kind: "local"
  path: string
}

export interface MarketplaceConfig {
  name: string
  source: GitSource | LocalSource
}

/** One enabled plugin, in config order. Disabled and absent plugins are not listed. */
export interface PluginToggle {
  /** `<plugin>@<marketplace>`, as written in the config. */
  key: string
  plugin: string
  marketplace: string
  /** Register the plugin's MCP servers. */
  mcp: boolean
  /** User override for the namespace of skill IDs and MCP names. */
  namespace?: string
}

export interface Config {
  marketplaces: MarketplaceConfig[]
  plugins: PluginToggle[]
  /** 0 means never fetch automatically. */
  updateIntervalHours: number
}

/** Where a git source is checked out on disk, if it is. No network. */
export type RepoLookup = (source: GitSource) => string | undefined

/** What the snapshot needs from the outside world. */
export interface SnapshotEnv {
  lookup: RepoLookup
  /** `<data dir>/plugin-data/<marketplace>--<plugin>/` for `${CLAUDE_PLUGIN_DATA}`. Created lazily by the caller. */
  pluginDataDir: (marketplace: string, plugin: string) => string
  /** `ctx.location.directory`, for `${CLAUDE_PROJECT_DIR}`. */
  projectDir: string
  /** Environment for `${VAR}` and `${VAR:-default}` in MCP configs. */
  processEnv: Readonly<Record<string, string | undefined>>
}

/** What gets registered with `ctx.skill.transform`. Mirrors OpenCode's `Skill.Info`. */
export interface SkillRecord {
  id: string
  name: string
  description?: string
  /** Real path of SKILL.md. */
  path: string
  /** SKILL.md body without frontmatter, variables substituted. */
  content: string
  autoinvoke?: boolean
}

/** What gets registered with `ctx.mcp.transform`. Mirrors OpenCode's MCP server config. */
export type McpRecord =
  | {
      type: "local"
      command: string[]
      environment?: Record<string, string>
      cwd?: string
    }
  | {
      type: "remote"
      url: string
      headers?: Record<string, string>
    }

export interface Snapshot {
  skills: SkillRecord[]
  /** Keyed by the OpenCode server name `<namespace>-<server>`. */
  mcp: Record<string, McpRecord>
  /** The enabled plugin (`<plugin>@<marketplace>` config key) each server in `mcp` came from. */
  mcpOwners: Record<string, string>
  /**
   * Config keys of the enabled plugins that were resolved this time: their marketplace and source
   * were on disk and they were not skipped. A plugin still waiting for a clone is not listed.
   */
  loaded: string[]
  warnings: Warning[]
  /** Git sources the config needs that are not on disk yet (marketplaces and external plugin sources). */
  missing: GitSource[]
}
