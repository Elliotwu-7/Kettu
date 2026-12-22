// The agents a user adds beside a harness's default one, each with a configuration folder of its
// own: one Kettu makes under the user's home folder, or one picked in the folder dialog or typed
// on a device. A folder belongs to one agent, and an agent keeps its folder; only main, or the
// daemon, writes the paths into the settings.

import { randomBytes } from 'node:crypto'
import {
  chmod,
  cp,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises'
import os from 'node:os'
import { join, relative, isAbsolute } from 'node:path'
import type { AntigravitySyncResult } from '@shared/antigravity-accounts'
import { detachSharedAgyConfig, ensureSharedAgyConfig } from '@shared/antigravity-config-link'
import { AGENT_NAME_CHARS, type AddedAgent } from '@shared/settings'
import {
  addedAgentId,
  harnessOf,
  isAgentId,
  isHarnessId,
  MULTI_AGENT_HARNESSES,
  type AgentId,
  type HarnessId,
} from '@shared/thread'
import { t } from './i18n'
import type { SettingsStore } from './settings'
import { agentName, SettingsError } from './settings-schema'

/** The folder every harness that carries agents uses when nothing moves it, from the home folder. */
const DEFAULT_FOLDERS: Partial<Record<HarnessId, { folder: string; name: string }>> = {
  'claude-code': { folder: '.claude', name: 'Claude Code' },
  codex: { folder: '.codex', name: 'Codex' },
  codebuddy: { folder: '.codebuddy', name: 'Codebuddy Code' },
}

async function resolved(folder: string): Promise<string> {
  const real = await realpath(folder).catch(() => folder)
  return process.platform === 'win32' ? real.toLowerCase() : real
}

async function exists(folder: string): Promise<boolean> {
  return (await stat(folder).catch(() => null))?.isDirectory() ?? false
}

async function isMissing(folder: string): Promise<boolean> {
  try {
    await lstat(folder)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

export class AgentFolders {
  /**
   * The folders the dialog returned this run, or a device typed and the host found, the only
   * existing ones an agent may be given.
   */
  private readonly picked = new Set<string>()

  constructor(
    private readonly settings: SettingsStore,
    /** `<home>/.kettu/agents`, where Kettu makes the folders of the agents it creates. */
    private readonly root: string,
    /** Moves a folder Kettu made out of the way: to the trash, or where the daemon keeps them. */
    private readonly trash: (folder: string) => Promise<void>,
    private readonly log: (message: string) => void = (message) => console.warn(message),
    private readonly homeDir: string = os.homedir(),
  ) {}

  /**
   * Moves the folders Kettu made while they lived beside its own data, once: they belong to the
   * user and must outlive the app. A folder on another volume is copied.
   */
  async moveCreatedAgents(legacyRoot: string): Promise<void> {
    const agents = this.settings
      .get()
      .addedAgents.filter((agent) => agent.created && this.inside(legacyRoot, agent.configDir))
    if (agents.length === 0) return
    await mkdir(this.root, { recursive: true })
    for (const agent of agents) {
      const target = join(this.root, agent.id)
      try {
        if (!(await exists(target))) await this.moveFolder(agent.configDir, target)
        this.settings.moveAgent(agent.id, target)
      } catch (error) {
        this.log(`Could not move ${agent.configDir} to ${target}: ${(error as Error).message}`)
      }
    }
  }

  private async moveFolder(from: string, to: string): Promise<void> {
    try {
      await rename(from, to)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
      await cp(from, to, { recursive: true })
      await rm(from, { recursive: true, force: true })
    }
  }

  private inside(root: string, folder: string): boolean {
    const path = relative(root, folder)
    return path !== '' && !path.startsWith('..') && !isAbsolute(path)
  }

  /** Records a folder the user picked in the dialog or the host checked, which `add` may take. */
  remember(folder: string): void {
    this.picked.add(folder)
  }

  /**
   * Adds an agent to a harness that carries agents, with a new folder when `folder` is null.
   * Resolves to the new agent's id.
   */
  async add(harness: unknown, name: unknown, folder: unknown, options?: unknown): Promise<AgentId> {
    if (!isHarnessId(harness) || !MULTI_AGENT_HARNESSES.includes(harness)) {
      throw new SettingsError(`Agents cannot be added to "${String(harness)}"`)
    }
    let sharedConfig = false
    let readOnlyExisting = false
    if (options !== undefined && options !== null) {
      if (typeof options !== 'object' || Array.isArray(options)) {
        throw new SettingsError('Add agent options must be an object')
      }
      const raw = (options as Record<string, unknown>).sharedConfig
      if (raw !== undefined && typeof raw !== 'boolean') {
        throw new SettingsError('"sharedConfig" must be a boolean')
      }
      if (harness === 'antigravity' && raw === true) sharedConfig = true
      const ro = (options as Record<string, unknown>).readOnlyExisting
      if (ro === true) readOnlyExisting = true
    }
    const shown = agentName(name)
    const current = this.settings.get()
    const id = addedAgentId(
      harness,
      shown,
      current.addedAgents.map((agent) => agent.id),
    )
    let configDir: string
    let created: boolean
    if (folder === null) {
      configDir = join(this.root, id)
      await mkdir(configDir, { recursive: true, mode: 0o700 })
      created = true
    } else {
      if (typeof folder !== 'string' || !this.picked.has(folder)) {
        throw new SettingsError('Choose the folder in the dialog')
      }
      await this.assertFree(harness, folder)
      configDir = folder
      created = false
    }
    if (harness === 'antigravity' && !(readOnlyExisting && !created)) {
      await mkdir(join(configDir, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 })
      if (sharedConfig) {
        await ensureSharedAgyConfig(configDir, { homeDir: this.homeDir })
      }
    }
    if (harness === 'zcode' && !(readOnlyExisting && !created)) {
      // 为 Kettu 新增的 ZCode 多账号隔离目录预初始化受管 0600 私有密钥文件，避免与桌面端 OS Keychain 冲突。
      const v2Dir = join(configDir, '.zcode', 'v2')
      const sourceFile = join(v2Dir, 'credential-source')
      const credFile = join(v2Dir, 'credentials.json')
      const secretFile = join(v2Dir, 'credential-secret')
      await mkdir(v2Dir, { recursive: true, mode: 0o700 })
      const hasSource = (await stat(sourceFile).catch(() => null))?.isFile() ?? false
      const rawCreds = await readFile(credFile, 'utf8').catch(() => '')
      if (!hasSource && !rawCreds.includes('enc:v2:os:')) {
        try {
          const handle = await open(secretFile, 'wx', 0o600)
          try {
            await handle.writeFile(randomBytes(32).toString('base64url'), 'utf8')
          } finally {
            await handle.close()
          }
          if (process.platform !== 'win32') await chmod(secretFile, 0o600).catch(() => {})
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
      }
    }
    const agent: AddedAgent = {
      id,
      name: shown,
      configDir,
      created,
      ...(sharedConfig ? { sharedConfig: true } : {}),
    }
    this.settings.addAgent(agent)
    if (harness === 'antigravity') {
      await this.retireBareDefaultAntigravity()
    }
    return id
  }

  /** Switches an added Antigravity agent between isolated and shared `~/.gemini/config`. */
  async setSharedConfig(agentId: unknown, sharedConfig: unknown): Promise<void> {
    if (!isAgentId(agentId)) throw new SettingsError(`Unknown agent "${String(agentId)}"`)
    if (typeof sharedConfig !== 'boolean') {
      throw new SettingsError('"sharedConfig" must be a boolean')
    }
    const agent = this.settings.get().addedAgents.find((candidate) => candidate.id === agentId)
    if (!agent) throw new SettingsError(`No added agent "${agentId}"`)
    if (harnessOf(agent.id) !== 'antigravity') {
      throw new SettingsError(`Agent "${agentId}" does not support shared config`)
    }
    if (sharedConfig) {
      await ensureSharedAgyConfig(agent.configDir, { homeDir: this.homeDir })
    } else {
      await detachSharedAgyConfig(agent.configDir, { recreateEmptyDir: true })
    }
    this.settings.setAgentSharedConfig(agentId, sharedConfig)
  }

  rename(agentId: unknown, name: unknown): void {
    if (!isAgentId(agentId)) throw new SettingsError(`Unknown agent "${String(agentId)}"`)
    this.settings.renameAgent(agentId, agentName(name))
  }

  /**
   * Removes an added agent. Its folder moves to the trash only when Kettu made it and the user
   * chose so; a folder the user picked stays as it is.
   *
   * Trashing runs before unregistering the agent from settings so a failed trash leaves the agent
   * registered and retryable instead of stranding its managed folder on disk.
   */
  async remove(agentId: unknown, trash: unknown): Promise<void> {
    if (!isAgentId(agentId)) throw new SettingsError(`Unknown agent "${String(agentId)}"`)
    if (typeof trash !== 'boolean') throw new SettingsError('"trash" must be a boolean')
    const agent = this.settings.get().addedAgents.find((candidate) => candidate.id === agentId)
    if (!agent && !isHarnessId(agentId)) throw new SettingsError(`No added agent "${agentId}"`)
    if (trash && agent?.created && this.inRoot(agent.configDir)) {
      if (!(await isMissing(agent.configDir))) {
        let detachedSharedAgyConfig = false
        if (harnessOf(agent.id) === 'antigravity') {
          // Always unlink a shared `~/.gemini/config` symlink/junction before trashing the folder.
          try {
            detachedSharedAgyConfig = await detachSharedAgyConfig(agent.configDir)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          }
        }
        try {
          await this.trash(agent.configDir)
        } catch (error) {
          if (detachedSharedAgyConfig && agent.sharedConfig) {
            await ensureSharedAgyConfig(agent.configDir, { homeDir: this.homeDir }).catch(
              (restoreError) => {
                this.log(
                  `Could not restore shared Antigravity config link for ${agent.id}: ${(restoreError as Error).message}`,
                )
              },
            )
          }
          throw error
        }
      }
      if (!this.settings.get().addedAgents.some((candidate) => candidate.id === agentId)) return
    }
    this.settings.removeAgent(agentId)
  }

  private inRoot(folder: string): boolean {
    return this.inside(this.root, folder)
  }

  /** Refuses a folder another agent already has: an added one, or a harness's default folder. */
  private async assertFree(harness: HarnessId, folder: string): Promise<void> {
    const wanted = await resolved(folder)
    const current = this.settings.get()
    for (const other of current.addedAgents) {
      if ((await resolved(other.configDir)) === wanted) {
        throw new SettingsError(t('agents.folderTaken', { agent: other.name }))
      }
    }
    for (const [id, { folder: home, name }] of Object.entries(DEFAULT_FOLDERS) as [
      HarnessId,
      { folder: string; name: string },
    ][]) {
      const moved = current.agents[id]?.configDir
      const own = moved ?? join(this.homeDir, home)
      if ((await resolved(own)) === wanted) {
        throw new SettingsError(t('agents.folderTaken', { agent: name }))
      }
    }
    if (harness === 'claude-code' && wanted === (await resolved(this.root))) {
      throw new SettingsError(t('agents.folderTaken', { agent: 'Kettu' }))
    }
    // An Antigravity agent's files go in `.gemini` of its folder, the default agent's in the home's.
    if (harness === 'antigravity' && wanted === (await resolved(this.homeDir))) {
      throw new SettingsError(t('agents.folderTaken', { agent: 'Google Antigravity' }))
    }
  }

  /**
   * Discovers isolated Google Antigravity account homes under `~/.gemini-agy-t3/*` (and optional
   * display names from `~/.t3/userdata/settings.json`) and registers any missing ones as isolated
   * Antigravity agents in Kettu settings.
   */
  async syncAntigravityAccounts(
    homeDir = os.homedir(),
    env: Record<string, string | undefined> = process.env,
  ): Promise<AntigravitySyncResult> {
    const baseCandidates = [
      join(homeDir, '.gemini-agy-t3'),
      env.APPDATA ? join(env.APPDATA, 'gemini-agy-t3') : null,
      env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'gemini-agy-t3') : null,
    ].filter((dir): dir is string => Boolean(dir))

    const displayNames = new Map<string, string>()
    const t3SettingsPaths = [
      env.T3_USERDATA_DIR ? join(env.T3_USERDATA_DIR, 'settings.json') : null,
      join(homeDir, '.t3', 'userdata', 'settings.json'),
      env.APPDATA ? join(env.APPDATA, 't3code-v2', 'userdata', 'settings.json') : null,
      env.APPDATA ? join(env.APPDATA, 't3code', 'userdata', 'settings.json') : null,
      env.APPDATA ? join(env.APPDATA, 'T3 Code', 'userdata', 'settings.json') : null,
      env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 't3code-v2', 'userdata', 'settings.json') : null,
      env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 't3code', 'userdata', 'settings.json') : null,
    ].filter((p): p is string => Boolean(p))

    for (const settingsPath of t3SettingsPaths) {
      try {
        const t3Raw = JSON.parse(await readFile(settingsPath, 'utf8')) as {
          providerInstances?: Record<string, { driver?: unknown; displayName?: unknown }>
        }
        for (const [id, entry] of Object.entries(t3Raw.providerInstances ?? {})) {
          if (!entry || entry.driver !== 'antigravity') continue
          const match = /^antigravity[_-]([a-z0-9-]+)$/i.exec(id)
          if (!match) continue
          const alias = match[1]!.toLowerCase()
          if (
            !displayNames.has(alias) &&
            typeof entry.displayName === 'string' &&
            entry.displayName.trim()
          ) {
            displayNames.set(alias, entry.displayName.trim())
          }
        }
      } catch {
        // Optional T3 settings enrichment.
      }
    }

    const existingByDir = new Map<string, { id: AgentId; name: string }>()
    for (const agent of this.settings.get().addedAgents) {
      existingByDir.set(await resolved(agent.configDir), { id: agent.id, name: agent.name })
    }

    const added: AgentId[] = []
    const accounts: AntigravitySyncResult['accounts'] = []
    const seenAliases = new Set<string>()

    for (const base of baseCandidates) {
      let entries: string[]
      try {
        entries = await readdir(base)
      } catch {
        continue
      }

      for (const name of entries.sort()) {
        const alias = name.toLowerCase()
        if (seenAliases.has(alias)) continue
        const folder = join(base, name)
        if (!(await exists(folder))) continue
        const acpDir = join(folder, 'antigravity-acp')
        const hasToken =
          ((await stat(join(acpDir, 'acp_token.json')).catch(() => null))?.isFile() ?? false) ||
          ((await stat(join(acpDir, 'antigravity-oauth-token')).catch(() => null))?.isFile() ??
            false)
        if (!hasToken) continue

        seenAliases.add(alias)
        const norm = await resolved(folder)
        const already = existingByDir.get(norm)
        if (already) {
          accounts.push({ alias, agentId: already.id, name: already.name })
          continue
        }

        const rawName = (displayNames.get(alias) ?? `Antigravity · ${name}`)
          .replace(/\s*\([^)]*@[^)]*\)\s*/g, ' ')
          .replace(/[\r\n]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
        const bounded = [...rawName].slice(0, AGENT_NAME_CHARS).join('').trim()
        const shown = agentName(bounded || `Antigravity ${name}`.slice(0, AGENT_NAME_CHARS))
        const currentIds = this.settings.get().addedAgents.map((agent) => agent.id)
        const id = addedAgentId('antigravity', shown, currentIds)
        const agent: AddedAgent = { id, name: shown, configDir: folder, created: false }
        this.settings.addAgent(agent)
        existingByDir.set(norm, { id, name: shown })
        added.push(id)
        accounts.push({ alias, agentId: id, name: shown })
      }
    }

    if (accounts.length > 0) {
      await this.retireBareDefaultAntigravity(homeDir)
    }

    return { added, accounts }
  }

  /**
   * Once isolated Antigravity accounts exist, unregisters the bare built-in `antigravity` default
   * agent when it has no distinct OAuth login of its own, and promotes the first isolated account
   * to `defaultAgent` if `defaultAgent` was still pointing at the bare default.
   */
  async retireBareDefaultAntigravity(homeDir = os.homedir()): Promise<boolean> {
    const current = this.settings.get()
    const isolated = current.addedAgents.filter((agent) => harnessOf(agent.id) === 'antigravity')
    if (isolated.length === 0) return false
    const defaultCfg = current.agents.antigravity
    if (defaultCfg?.enabled === false || defaultCfg?.uninstalled === true) return false
    const builtInEmail = await readBuiltInAntigravityEmail(defaultCfg?.configDir ?? null, homeDir)
    if (builtInEmail !== null) return false

    const wasDefault = current.general.defaultAgent === 'antigravity'
    try {
      this.settings.removeAgent('antigravity')
    } catch {
      return false
    }
    if (wasDefault) {
      this.settings.update({ general: { defaultAgent: isolated[0]!.id } })
    }
    return true
  }
}

async function readBuiltInAntigravityEmail(
  configDir: string | null,
  homeDir: string,
): Promise<string | null> {
  const candidates = configDir
    ? [
        join(configDir, 'antigravity-acp', 'antigravity-oauth-token'),
        join(configDir, '.gemini', 'antigravity-acp', 'antigravity-oauth-token'),
      ]
    : [join(homeDir, '.gemini', 'antigravity-acp', 'antigravity-oauth-token')]
  for (const tokenPath of candidates) {
    try {
      const parsed = JSON.parse(await readFile(tokenPath, 'utf8')) as {
        id_token_email?: unknown
        token?: { access_token?: unknown }
      }
      if (typeof parsed.id_token_email === 'string' && parsed.id_token_email.includes('@')) {
        return parsed.id_token_email.trim()
      }
    } catch {
      // Missing or unreadable token file means bare/unauthenticated built-in default.
    }
  }
  return null
}
