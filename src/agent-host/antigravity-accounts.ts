// Discovers Google Antigravity accounts across Kettu's registered agents, T3 Code's isolated
// `~/.gemini-agy-t3/*` homes, and local per-model quota snapshots (`~/.antigravity_tools/accounts`).

import { existsSync } from 'node:fs'
import { chmod, copyFile, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type {
  AntigravityAccountInfo,
  AntigravityAccountsSnapshot,
  AntigravityFailoverSettings,
  AntigravityFamilyQuota,
  AntigravityModelFamily,
  AntigravityModelQuota,
} from '@shared/antigravity-accounts'
import type { AgentId } from '@shared/agents'
import { harnessOf } from '@shared/agents'
import type { HostSettings } from '@shared/settings'
import { orderAntigravityAccounts } from './antigravity-failover'
import { readAntigravityOAuthEmail } from './antigravity-t3-login'

const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const REFRESH_THRESHOLD_MINUTES = 25

export interface ToolsAccountQuota {
  email: string
  displayName: string | null
  tier: string | null
  quotaUpdatedAt: number | null
  models: AntigravityModelQuota[]
}

export interface DiscoveredIsolatedAccount {
  alias: string
  homePath: string
  displayName: string | null
  email: string | null
}

export function classifyAntigravityModelFamily(name: string): AntigravityModelFamily {
  const lower = name.toLowerCase()
  if (lower.includes('claude')) return 'claude'
  if (lower.includes('gpt')) return 'gpt'
  if (lower.includes('flash')) return 'geminiFlash'
  if (lower.includes('gemini-4') || lower.includes('gemini-3') || lower.includes('gemini')) {
    return 'gemini4'
  }
  return 'other'
}

export function summarizeAntigravityFamilyQuota(
  models: readonly AntigravityModelQuota[],
): AntigravityFamilyQuota {
  const pick = (family: AntigravityModelFamily): number | null => {
    const list = models.filter((m) => m.family === family)
    if (list.length === 0) return null
    return Math.min(...list.map((m) => m.remainingPercent))
  }
  return {
    gemini4: pick('gemini4'),
    geminiFlash: pick('geminiFlash'),
    claude: pick('claude'),
    gpt: pick('gpt'),
  }
}

export function emptyAntigravityFamilyQuota(): AntigravityFamilyQuota {
  return { gemini4: null, geminiFlash: null, claude: null, gpt: null }
}

/**
 * Resolves the `--gemini-dir` (and optional `--app-data-dir`) args for an isolated Antigravity
 * folder. T3-style folders keep `antigravity-acp` directly at `<home>/antigravity-acp`, while
 * Kettu-created folders keep data under `<home>/.gemini`.
 */
export function resolveAntigravityLaunchLayout(
  home: string,
  platform: NodeJS.Platform = process.platform,
): { geminiDir: string; appDataDir: string | null; isDirectAcp: boolean } {
  const paths = platform === 'win32' ? path.win32 : path.posix
  const directAcp = paths.join(home, 'antigravity-acp')
  const directCli = paths.join(home, 'antigravity-cli')
  if (existsSync(directAcp)) {
    return { geminiDir: home, appDataDir: 'antigravity-acp', isDirectAcp: true }
  }
  if (existsSync(directCli)) {
    return { geminiDir: home, appDataDir: null, isDirectAcp: false }
  }
  return { geminiDir: paths.join(home, '.gemini'), appDataDir: null, isDirectAcp: false }
}

/** Reads per-model quota snapshots from Antigravity Tools accounts JSON (macOS, Linux & Windows). */
export async function loadToolsAccountQuotas(
  homeDir = os.homedir(),
  env: Record<string, string | undefined> = process.env,
): Promise<Record<string, ToolsAccountQuota>> {
  const out: Record<string, ToolsAccountQuota> = {}
  const candidateDirs = [
    env.ANTIGRAVITY_TOOLS_DIR ? path.join(env.ANTIGRAVITY_TOOLS_DIR, 'accounts') : null,
    path.join(homeDir, '.antigravity_tools', 'accounts'),
    env.APPDATA ? path.join(env.APPDATA, 'antigravity_tools', 'accounts') : null,
    env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'antigravity_tools', 'accounts') : null,
  ].filter((d): d is string => Boolean(d))

  const seenDirs = new Set<string>()
  for (const dir of candidateDirs) {
    const norm = path.resolve(dir)
    if (seenDirs.has(norm)) continue
    seenDirs.add(norm)
    let files: string[]
    try {
      files = await readdir(dir)
    } catch {
      continue
    }
    await Promise.all(
      files
        .filter((file) => file.endsWith('.json'))
        .map(async (file) => {
          try {
            const text = await readFile(path.join(dir, file), 'utf8')
            const raw = JSON.parse(text) as {
              email?: unknown
              name?: unknown
              quota?: {
                subscription_tier?: unknown
                last_updated?: unknown
                models?: Array<{
                  name?: unknown
                  percentage?: unknown
                  reset_time?: unknown
                }>
              } | null
            }
            if (typeof raw.email !== 'string' || !raw.email.trim()) return
            const email = raw.email.trim()
            const emailKey = email.toLowerCase()
            const quota = raw.quota
            const rawModels = Array.isArray(quota?.models) ? quota.models : []
            const seen = new Map<string, AntigravityModelQuota>()
            for (const m of rawModels) {
              if (!m || typeof m.name !== 'string') continue
              const pct =
                typeof m.percentage === 'number' && Number.isFinite(m.percentage)
                  ? Math.max(0, Math.min(100, Math.round(m.percentage)))
                  : null
              if (pct === null) continue
              seen.set(m.name, {
                name: m.name,
                family: classifyAntigravityModelFamily(m.name),
                remainingPercent: pct,
                resetTime: typeof m.reset_time === 'string' && m.reset_time ? m.reset_time : null,
              })
            }
            const models = [...seen.values()].sort((a, b) => a.name.localeCompare(b.name))
            const updatedSec = typeof quota?.last_updated === 'number' ? quota.last_updated : null
            out[emailKey] = {
              email,
              displayName: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : null,
              tier:
                typeof quota?.subscription_tier === 'string' && quota.subscription_tier.trim()
                  ? quota.subscription_tier.trim().toUpperCase()
                  : null,
              quotaUpdatedAt: updatedSec ? updatedSec * 1000 : null,
              models,
            }
          } catch {
            // Skip malformed or transient account files.
          }
        }),
    )
  }
  return out
}

export function t3SettingsCandidates(
  homeDir: string,
  env: Record<string, string | undefined> = process.env,
): string[] {
  return [
    env.T3_USERDATA_DIR ? path.join(env.T3_USERDATA_DIR, 'settings.json') : null,
    path.join(homeDir, '.t3', 'userdata', 'settings.json'),
    env.APPDATA ? path.join(env.APPDATA, 't3code-v2', 'userdata', 'settings.json') : null,
    env.APPDATA ? path.join(env.APPDATA, 't3code', 'userdata', 'settings.json') : null,
    env.APPDATA ? path.join(env.APPDATA, 'T3 Code', 'userdata', 'settings.json') : null,
    env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 't3code-v2', 'userdata', 'settings.json') : null,
    env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 't3code', 'userdata', 'settings.json') : null,
  ].filter((p): p is string => Boolean(p))
}

async function readT3DisplayNames(
  homeDir: string,
  env: Record<string, string | undefined> = process.env,
): Promise<Map<string, { displayName: string; email: string | null }>> {
  const result = new Map<string, { displayName: string; email: string | null }>()
  for (const settingsPath of t3SettingsCandidates(homeDir, env)) {
    try {
      const raw = JSON.parse(await readFile(settingsPath, 'utf8')) as {
        providerInstances?: Record<
          string,
          { driver?: unknown; displayName?: unknown; enabled?: unknown }
        >
      }
      const instances = raw.providerInstances
      if (!instances || typeof instances !== 'object') continue
      for (const [id, entry] of Object.entries(instances)) {
        if (!entry || entry.driver !== 'antigravity') continue
        const match = /^antigravity[_-]([a-z0-9-]+)$/i.exec(id)
        if (!match) continue
        const alias = match[1]!.toLowerCase()
        if (result.has(alias)) continue
        const display = typeof entry.displayName === 'string' ? entry.displayName.trim() : ''
        const emailMatch = /([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/.exec(display)
        result.set(alias, {
          displayName: display || `Antigravity · ${alias}`,
          email: emailMatch ? emailMatch[1]! : null,
        })
      }
    } catch {
      // Optional T3 settings enrichment.
    }
  }
  return result
}

async function isDirectory(p: string): Promise<boolean> {
  return (await stat(p).catch(() => null))?.isDirectory() ?? false
}

async function isFile(p: string): Promise<boolean> {
  return (await stat(p).catch(() => null))?.isFile() ?? false
}

/** Discovers isolated Antigravity account homes under `~/.gemini-agy-t3/*` (macOS, Linux & Windows). */
export async function discoverT3IsolatedAntigravityAccounts(
  homeDir = os.homedir(),
  toolsByEmail?: Record<string, ToolsAccountQuota>,
  env: Record<string, string | undefined> = process.env,
): Promise<DiscoveredIsolatedAccount[]> {
  const baseCandidates = [
    path.join(homeDir, '.gemini-agy-t3'),
    env.APPDATA ? path.join(env.APPDATA, 'gemini-agy-t3') : null,
    env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'gemini-agy-t3') : null,
  ].filter((d): d is string => Boolean(d))

  const [t3Names, tools] = await Promise.all([
    readT3DisplayNames(homeDir, env),
    toolsByEmail ? Promise.resolve(toolsByEmail) : loadToolsAccountQuotas(homeDir, env),
  ])
  const out: DiscoveredIsolatedAccount[] = []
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
      const homePath = path.join(base, name)
      if (!(await isDirectory(homePath))) continue
      const acpDir = path.join(homePath, 'antigravity-acp')
      const hasCreds =
        (await isFile(path.join(acpDir, 'acp_token.json'))) ||
        (await isFile(path.join(acpDir, 'antigravity-oauth-token')))
      if (!hasCreds) continue
      seenAliases.add(alias)
      const fromT3 = t3Names.get(alias)
      let email = fromT3?.email ?? null
      if (!email) {
        const matchedTools = Object.values(tools).find((t) =>
          (t.email.split('@')[0] ?? '').toLowerCase().includes(alias),
        )
        if (matchedTools) email = matchedTools.email
      }
      out.push({
        alias,
        homePath,
        displayName: fromT3?.displayName ?? `Antigravity · ${name}`,
        email,
      })
    }
  }
  return out
}

function matchToolsForAliasOrEmail(
  tools: Record<string, ToolsAccountQuota>,
  email: string | null,
  alias: string | null,
): ToolsAccountQuota | null {
  if (email) {
    const direct = tools[email.toLowerCase()]
    if (direct) return direct
  }
  if (alias) {
    const low = alias.toLowerCase()
    for (const item of Object.values(tools)) {
      const local = (item.email.split('@')[0] ?? '').toLowerCase()
      if (local.includes(low)) return item
    }
  }
  return null
}

function normalizePath(p: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(p)
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

export async function listAntigravityAccounts(deps: {
  settings: HostSettings
  agentAccounts: Map<AgentId, { email: string | null; label: string | null }>
  homeDir?: string
  platform?: NodeJS.Platform
  env?: Record<string, string | undefined>
  failover?: AntigravityFailoverSettings
}): Promise<AntigravityAccountsSnapshot> {
  const homeDir = deps.homeDir ?? os.homedir()
  const platform = deps.platform ?? process.platform
  const env = deps.env ?? process.env
  const tools = await loadToolsAccountQuotas(homeDir, env)
  const t3Accounts = await discoverT3IsolatedAntigravityAccounts(homeDir, tools, env)
  const t3ByNormPath = new Map<string, DiscoveredIsolatedAccount>()
  for (const item of t3Accounts) {
    t3ByNormPath.set(normalizePath(item.homePath, platform), item)
  }

  const defaultAgent = deps.settings.defaultAgent
  const activeAgentId: AgentId | null =
    defaultAgent && harnessOf(defaultAgent) === 'antigravity' ? defaultAgent : null

  const accounts: AntigravityAccountInfo[] = []
  const isolatedAccounts: AntigravityAccountInfo[] = []
  const isolatedEmails = new Set<string>()
  const matchedT3Paths = new Set<string>()

  // 1. Kettu's added Antigravity agents (`antigravity~*`).
  for (const added of deps.settings.addedAgents) {
    if (harnessOf(added.id) !== 'antigravity') continue
    const norm = normalizePath(added.configDir, platform)
    const fromT3 = t3ByNormPath.get(norm)
    if (fromT3) matchedT3Paths.add(norm)
    const live = deps.agentAccounts.get(added.id)
    const alias = fromT3?.alias ?? added.id.split('~')[1] ?? null
    const email =
      live?.email ?? fromT3?.email ?? (await readAntigravityOAuthEmail(added.configDir, homeDir))
    const matchedTools = matchToolsForAliasOrEmail(tools, email, alias)
    const resolvedEmail = email ?? matchedTools?.email ?? null
    if (resolvedEmail) isolatedEmails.add(resolvedEmail.toLowerCase())
    isolatedAccounts.push({
      id: added.id,
      agentId: added.id,
      name: added.name,
      alias,
      email: resolvedEmail,
      tier: matchedTools?.tier ?? null,
      source: fromT3 ? 't3' : 'kettu',
      configDir: added.configDir,
      isolated: true,
      registered: true,
      active: activeAgentId === added.id,
      quotaUpdatedAt: matchedTools?.quotaUpdatedAt ?? null,
      familyQuota: matchedTools
        ? summarizeAntigravityFamilyQuota(matchedTools.models)
        : emptyAntigravityFamilyQuota(),
      models: matchedTools?.models ?? [],
    })
  }

  // 2. Discovered T3 isolated accounts not yet registered in Kettu.
  let t3DiscoverableCount = 0
  for (const item of t3Accounts) {
    const norm = normalizePath(item.homePath, platform)
    if (matchedT3Paths.has(norm)) continue
    t3DiscoverableCount++
    const matchedTools = matchToolsForAliasOrEmail(tools, item.email, item.alias)
    const resolvedEmail = item.email ?? matchedTools?.email ?? null
    if (resolvedEmail) isolatedEmails.add(resolvedEmail.toLowerCase())
    isolatedAccounts.push({
      id: `t3:${item.alias}`,
      agentId: null,
      name: item.displayName ?? `Antigravity · ${item.alias}`,
      alias: item.alias,
      email: resolvedEmail,
      tier: matchedTools?.tier ?? null,
      source: 't3',
      configDir: item.homePath,
      isolated: true,
      registered: false,
      active: false,
      quotaUpdatedAt: matchedTools?.quotaUpdatedAt ?? null,
      familyQuota: matchedTools
        ? summarizeAntigravityFamilyQuota(matchedTools.models)
        : emptyAntigravityFamilyQuota(),
      models: matchedTools?.models ?? [],
    })
  }

  // 3. Built-in default Antigravity agent: hide when unregistered/disabled, or when isolated
  //    accounts already exist and the built-in default has no distinct signed-in email of its own.
  const defaultCfg = deps.settings.agents.antigravity
  const defaultEnabled =
    defaultCfg?.enabled !== false && defaultCfg?.hidden !== true && defaultCfg?.uninstalled !== true
  let includedDefault = false
  if (defaultEnabled) {
    const live = deps.agentAccounts.get('antigravity')
    const email =
      live?.email ?? (await readAntigravityOAuthEmail(defaultCfg?.configDir ?? null, homeDir))
    const matchedTools = matchToolsForAliasOrEmail(tools, email, null)
    const resolvedEmail = email ?? matchedTools?.email ?? null
    const hasDistinctLogin =
      resolvedEmail !== null && !isolatedEmails.has(resolvedEmail.toLowerCase())
    if (isolatedAccounts.length === 0 || hasDistinctLogin) {
      includedDefault = true
      accounts.push({
        id: 'antigravity',
        agentId: 'antigravity',
        name: 'Google Antigravity',
        alias: resolvedEmail ? (resolvedEmail.split('@')[0] ?? null) : null,
        email: resolvedEmail,
        tier: matchedTools?.tier ?? null,
        source: 'default',
        configDir: defaultCfg?.configDir ?? null,
        isolated: false,
        registered: true,
        active: activeAgentId === 'antigravity',
        quotaUpdatedAt: matchedTools?.quotaUpdatedAt ?? null,
        familyQuota: matchedTools
          ? summarizeAntigravityFamilyQuota(matchedTools.models)
          : emptyAntigravityFamilyQuota(),
        models: matchedTools?.models ?? [],
      })
    }
  }
  accounts.push(...isolatedAccounts)

  const effectiveActiveAgentId =
    activeAgentId === 'antigravity' && !includedDefault ? null : activeAgentId
  const failover: AntigravityFailoverSettings = deps.failover ?? { enabled: true, order: [] }
  const ordered = orderAntigravityAccounts(accounts, failover.order)
  return {
    accounts: ordered,
    activeAgentId: effectiveActiveAgentId,
    t3DiscoverableCount,
    failover,
  }
}

async function replaceFileSafe(tmpPath: string, dstPath: string): Promise<void> {
  if (process.platform !== 'win32') {
    await chmod(tmpPath, 0o600).catch(() => {})
  }
  try {
    await rename(tmpPath, dstPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (
      process.platform === 'win32' &&
      (code === 'EPERM' || code === 'EEXIST' || code === 'EACCES')
    ) {
      await copyFile(tmpPath, dstPath)
      await rm(tmpPath, { force: true }).catch(() => {})
      return
    }
    throw error
  }
}

function emailFromIdToken(idToken: string | undefined): string | undefined {
  if (!idToken) return undefined
  const parts = idToken.split('.')
  if (parts.length < 2) return undefined
  try {
    const json = Buffer.from(parts[1]!, 'base64url').toString('utf8')
    const payload = JSON.parse(json) as { email?: unknown }
    return typeof payload.email === 'string' && payload.email.includes('@')
      ? payload.email
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Ensures an isolated Antigravity account has a fresh `antigravity-oauth-token` file (bootstrapping
 * it from `acp_token.json` if missing, or refreshing when within 25 minutes of expiry). Fails open
 * so launches are never blocked.
 */
export async function ensureFreshAntigravityToken(
  home: string,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const acpDir = path.join(home, 'antigravity-acp')
  const tokenPath = path.join(acpDir, 'antigravity-oauth-token')
  const credsPath = path.join(acpDir, 'acp_token.json')
  try {
    const [tokenRaw, credsRaw] = await Promise.all([
      readFile(tokenPath, 'utf8').catch(() => null),
      readFile(credsPath, 'utf8').catch(() => null),
    ])
    type TokenDoc = {
      token?: {
        access_token?: string
        refresh_token?: string
        token_type?: string
        expires_in?: number
        expiry?: string
      }
      auth_method?: string
      id_token_email?: string
      id_token?: string
    }
    let doc: TokenDoc = {}
    if (tokenRaw) {
      try {
        doc = JSON.parse(tokenRaw) as TokenDoc
      } catch {
        doc = {}
      }
    }
    const existingTok = doc.token
    if (existingTok?.access_token) {
      const expiryMs = typeof existingTok.expiry === 'string' ? Date.parse(existingTok.expiry) : NaN
      if (
        Number.isFinite(expiryMs) &&
        (expiryMs - Date.now()) / 60_000 > REFRESH_THRESHOLD_MINUTES
      ) {
        return
      }
    }
    if (!credsRaw) return
    const creds = JSON.parse(credsRaw) as {
      client_id?: string
      client_secret?: string
      refresh_token?: string
      token_uri?: string
    }
    const refreshToken = existingTok?.refresh_token || creds.refresh_token
    if (!creds.client_id || !creds.client_secret || !refreshToken) return

    const body = new URLSearchParams({
      client_id: creds.client_id,
      client_secret: creds.client_secret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    })
    const res = await fetchFn(creds.token_uri || TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) return
    const data = (await res.json()) as {
      access_token?: string
      token_type?: string
      expires_in?: number
      refresh_token?: string
      id_token?: string
    }
    if (!data.access_token) return
    const expiresIn = typeof data.expires_in === 'number' ? data.expires_in : 3599
    const nextRefresh =
      data.refresh_token && data.refresh_token !== refreshToken ? data.refresh_token : refreshToken
    const nextIdToken = data.id_token ?? doc.id_token
    const nextEmail = emailFromIdToken(nextIdToken) ?? doc.id_token_email
    doc = {
      ...doc,
      token: {
        access_token: data.access_token,
        token_type: data.token_type ?? existingTok?.token_type ?? 'Bearer',
        refresh_token: nextRefresh,
        expires_in: expiresIn,
        expiry: new Date(Date.now() + expiresIn * 1000).toISOString(),
      },
      auth_method: doc.auth_method ?? 'consumer',
      ...(nextEmail ? { id_token_email: nextEmail } : {}),
      ...(nextIdToken ? { id_token: nextIdToken } : {}),
    }
    if (data.refresh_token && data.refresh_token !== refreshToken) {
      creds.refresh_token = data.refresh_token
      const tmpCreds = `${credsPath}.tmp.${process.pid}`
      await writeFile(tmpCreds, `${JSON.stringify(creds, null, 2)}\n`, { mode: 0o600 })
      await replaceFileSafe(tmpCreds, credsPath)
    }
    const tmpTok = `${tokenPath}.tmp.${process.pid}`
    await writeFile(tmpTok, JSON.stringify(doc, null, 2), { mode: 0o600 })
    await replaceFileSafe(tmpTok, tokenPath)
  } catch {
    // Fail open: never block an Antigravity session start.
  }
}
