// Discovers and imports projects and conversations from T3 Code, Paseo, Codex CLI, and Claude Code.

import { copyFile, mkdir, open, readdir, readFile, realpath, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { AgentId, HarnessId } from '@shared/agents'
import { harnessOf } from '@shared/agents'
import type {
  ExternalImportProject,
  ExternalImportRunInput,
  ExternalImportRunResult,
  ExternalImportScan,
  ExternalImportSession,
  ExternalImportSource,
  ExternalImportSourceSummary,
} from '@shared/external-import'
import { EXTERNAL_IMPORT_SOURCES } from '@shared/external-import'
import type { Platform } from '@shared/platform'
import type { ThreadEntry } from '@shared/thread'
import type { HostSettings } from '@shared/settings'
import { canonicalizePath, folderName, isAbsolutePath, pathKey, samePath } from './paths'
import type { Projects } from './projects'

const MAX_T3_SESSIONS = 500
const MAX_CODEX_FILES = 500
const MAX_CODEX_SCAN_FILES = 3_000
const MAX_CLAUDE_FILES = 400
const MAX_SEED_MESSAGES = 80
const HEAD_READ_BYTES = 64 * 1024

interface InternalExternalSession extends ExternalImportSession {
  /** Path to transcript/DB for optional local history seeding when native resume is unavailable. */
  transcriptFile?: string | null
  t3ThreadId?: string | null
  t3DbPath?: string | null
  sourceHomeDir?: string | null
  worktreePath?: string | null
  branch?: string | null
}

interface SourceScanResult {
  summary: ExternalImportSourceSummary
  projects: { path: string; name: string; lastActivityAt: number }[]
  sessions: InternalExternalSession[]
}

export interface ExternalImportTarget {
  importExternalSession(params: {
    agentId: AgentId
    projectPath: string
    acpSessionId: string
    title: string | null
    createdAt: number
    updatedAt: number
    externalKey: string
    worktreePath?: string | null
    branch?: string | null
    seedEntries?: ThreadEntry[]
  }): Promise<{ imported: boolean }>
  hasExternalSession(agentId: AgentId, acpSessionId: string | null, externalKey: string): boolean
}

export interface ExternalImporterDeps {
  projects: Projects
  sessions: ExternalImportTarget
  settings(): HostSettings
  hasAgent(id: AgentId): boolean
  hasHarness?(id: HarnessId): boolean
  isAgentEnabled(id: AgentId): boolean
  platform: Platform
  homeDir?: string
  env?: Record<string, string | undefined>
  log(level: 'info' | 'warn' | 'error', message: string): void
}

/** Normalizes paths read from external tools (including Windows `\\?\` prefixes and mixed slashes). */
export function normalizeExternalPath(raw: string, platform: Platform): string {
  const trimmed = raw.trim()
  if (platform !== 'win32') return trimmed
  let cleaned = trimmed
  if (cleaned.startsWith('\\\\?\\UNC\\')) cleaned = `\\\\${cleaned.slice(8)}`
  else if (cleaned.startsWith('\\\\?\\')) cleaned = cleaned.slice(4)
  return path.win32.normalize(cleaned.replace(/\//g, '\\'))
}

function platformPath(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function envOf(deps: ExternalImporterDeps): Record<string, string | undefined> {
  return deps.env ?? process.env
}

export async function findT3DbPath(
  homeDir: string,
  env: Record<string, string | undefined> = process.env,
): Promise<string | null> {
  const candidates = [
    env.T3_USERDATA_DIR ? path.join(env.T3_USERDATA_DIR, 'statev2.sqlite') : null,
    path.join(homeDir, '.t3', 'userdata', 'statev2.sqlite'),
    env.APPDATA ? path.join(env.APPDATA, 't3code-v2', 'userdata', 'statev2.sqlite') : null,
    env.APPDATA ? path.join(env.APPDATA, 't3code', 'userdata', 'statev2.sqlite') : null,
    env.APPDATA ? path.join(env.APPDATA, 'T3 Code', 'userdata', 'statev2.sqlite') : null,
    env.LOCALAPPDATA
      ? path.join(env.LOCALAPPDATA, 't3code-v2', 'userdata', 'statev2.sqlite')
      : null,
    env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 't3code', 'userdata', 'statev2.sqlite') : null,
  ].filter((p): p is string => Boolean(p))
  for (const candidate of candidates) {
    if (await isFile(candidate)) return candidate
  }
  return null
}

export async function findPaseoDir(
  homeDir: string,
  env: Record<string, string | undefined> = process.env,
): Promise<string | null> {
  const candidates = [
    env.PASEO_HOME || null,
    path.join(homeDir, '.paseo'),
    env.APPDATA ? path.join(env.APPDATA, 'paseo') : null,
    env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'paseo') : null,
  ].filter((p): p is string => Boolean(p))
  for (const candidate of candidates) {
    if (await isDir(candidate)) return candidate
  }
  return null
}

export async function findCodexSessionsDir(
  homeDir: string,
  env: Record<string, string | undefined> = process.env,
): Promise<string | null> {
  const candidates = [
    env.CODEX_HOME ? path.join(env.CODEX_HOME, 'sessions') : null,
    path.join(homeDir, '.codex', 'sessions'),
  ].filter((p): p is string => Boolean(p))
  for (const candidate of candidates) {
    if (await isDir(candidate)) return candidate
  }
  return null
}

export async function findClaudeProjectsDir(
  homeDir: string,
  env: Record<string, string | undefined> = process.env,
): Promise<string | null> {
  const candidates = [
    env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, 'projects') : null,
    path.join(homeDir, '.claude', 'projects'),
  ].filter((p): p is string => Boolean(p))
  for (const candidate of candidates) {
    if (await isDir(candidate)) return candidate
  }
  return null
}

async function resolveT3IsolatedHome(
  homeDir: string,
  env: Record<string, string | undefined>,
  alias: string,
): Promise<string> {
  const candidates = [
    path.join(homeDir, '.gemini-agy-t3', alias),
    env.APPDATA ? path.join(env.APPDATA, 'gemini-agy-t3', alias) : null,
    env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'gemini-agy-t3', alias) : null,
  ].filter((p): p is string => Boolean(p))
  for (const candidate of candidates) {
    if (await isDir(candidate)) return candidate
  }
  return candidates[0]!
}

async function isDir(p: string): Promise<boolean> {
  return (await stat(p).catch(() => null))?.isDirectory() ?? false
}

async function isFile(p: string): Promise<boolean> {
  return (await stat(p).catch(() => null))?.isFile() ?? false
}

async function readHead(filePath: string, bytes = HEAD_READ_BYTES): Promise<string> {
  const fh = await open(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(bytes)
    const { bytesRead } = await fh.read(buf, 0, bytes, 0)
    return buf.subarray(0, bytesRead).toString('utf8')
  } finally {
    await fh.close()
  }
}

function cleanTitle(raw: string | null | undefined, fallback: string): string {
  if (!raw) return fallback
  let text = raw.trim()
  const userReq = /<user_request>([\s\S]*?)<\/user_request>/i.exec(text)
  if (userReq?.[1]) text = userReq[1].trim()
  text = text
    .replace(/<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return fallback
  return text.length > 120 ? `${text.slice(0, 119)}…` : text
}

function parseIsoMs(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000
  }
  if (typeof value === 'string') {
    const ms = Date.parse(value)
    if (Number.isFinite(ms)) return ms
  }
  return fallback
}

function mapProviderToHarness(provider: string | null | undefined): {
  harnessId: HarnessId
  accountHint: string | null
} {
  const raw = (provider ?? '').trim().toLowerCase()
  if (!raw) return { harnessId: 'claude-code', accountHint: null }
  if (raw.startsWith('antigravity')) {
    const m = /^antigravity[_-]([a-z0-9-]+)$/.exec(raw)
    return { harnessId: 'antigravity', accountHint: m ? m[1]! : null }
  }
  if (raw.includes('codex')) return { harnessId: 'codex', accountHint: null }
  if (raw.includes('claude')) return { harnessId: 'claude-code', accountHint: null }
  if (raw.includes('opencode')) return { harnessId: 'opencode', accountHint: null }
  if (raw.includes('gemini')) return { harnessId: 'gemini', accountHint: null }
  if (raw.includes('cline')) return { harnessId: 'cline', accountHint: null }
  if (raw.includes('pi')) return { harnessId: 'pi', accountHint: null }
  return { harnessId: 'claude-code', accountHint: null }
}

/** Extracts the underlying native conversation UUID from a T3 provider thread identifier. */
export function parseT3NativeThreadId(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null
  const trimmed = raw.trim()
  const nativeMatch = /native-thread:([^\s:]+)$/.exec(trimmed)
  const candidate = nativeMatch?.[1] ?? trimmed
  if (!candidate || candidate.startsWith('pending') || candidate.includes('%')) return null
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidate)) {
    return candidate
  }
  if (nativeMatch?.[1] && /^[A-Za-z0-9_-]{8,}$/.test(candidate)) {
    return candidate
  }
  return null
}

function unwrapPluginSessionId(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (!trimmed.startsWith('plugin:')) return trimmed
  try {
    const parsed = JSON.parse(trimmed.slice('plugin:'.length)) as {
      data?: { conversationId?: unknown; sessionId?: unknown }
    }
    if (typeof parsed.data?.conversationId === 'string' && parsed.data.conversationId.trim()) {
      return parsed.data.conversationId.trim()
    }
    if (typeof parsed.data?.sessionId === 'string' && parsed.data.sessionId.trim()) {
      return parsed.data.sessionId.trim()
    }
  } catch {
    return null
  }
  return null
}

/** Extracts native session id from Paseo persistence payloads (including Antigravity plugin JSON). */
export function parsePaseoNativeSessionId(persistence: unknown): string | null {
  if (!persistence || typeof persistence !== 'object') return null
  const rec = persistence as Record<string, unknown>
  if (typeof rec.nativeHandle === 'string' && rec.nativeHandle.trim()) {
    const unwrapped = unwrapPluginSessionId(rec.nativeHandle)
    if (unwrapped) return unwrapped
  }
  const meta = rec.metadata
  if (meta && typeof meta === 'object') {
    const metaRec = meta as Record<string, unknown>
    if (typeof metaRec.threadId === 'string' && metaRec.threadId.trim()) {
      return metaRec.threadId.trim()
    }
    const pluginData = (
      metaRec.pluginProviderPersistence as { data?: { conversationId?: unknown } } | undefined
    )?.data
    if (typeof pluginData?.conversationId === 'string' && pluginData.conversationId.trim()) {
      return pluginData.conversationId.trim()
    }
  }
  if (typeof rec.sessionId === 'string' && rec.sessionId.trim()) {
    return unwrapPluginSessionId(rec.sessionId)
  }
  return null
}

function resolveBestAgentId(
  harnessId: HarnessId,
  accountHint: string | null,
  deps: ExternalImporterDeps,
): AgentId | null {
  const settings = deps.settings()
  const pApi = platformPath(deps.platform)
  if (harnessId === 'antigravity' && accountHint) {
    const low = accountHint.toLowerCase()
    const addedMatch = settings.addedAgents.find(
      (a) =>
        harnessOf(a.id) === 'antigravity' &&
        (a.id.toLowerCase().endsWith(`~${low}`) ||
          a.name.toLowerCase().includes(low) ||
          pApi.basename(a.configDir).toLowerCase() === low),
    )
    if (addedMatch && deps.hasAgent(addedMatch.id) && deps.isAgentEnabled(addedMatch.id)) {
      return addedMatch.id
    }
  }
  if (deps.hasAgent(harnessId) && deps.isAgentEnabled(harnessId)) return harnessId
  const anySameHarness = settings.addedAgents.find(
    (a) => harnessOf(a.id) === harnessId && deps.hasAgent(a.id) && deps.isAgentEnabled(a.id),
  )
  if (anySameHarness) return anySameHarness.id
  // Built-in catalog harnesses can still receive imported conversations even before the user
  // manually visits Settings > Agents (unless explicitly disabled in settings).
  if (deps.hasHarness?.(harnessId) && !settings.disabledAgents.includes(harnessId)) {
    return harnessId
  }
  return null
}

/** Returns true if a T3 thread payload represents a subagent/delegated child thread. */
export function isT3SubagentPayload(payloadJson: string | null | undefined): boolean {
  if (!payloadJson) return false
  try {
    const p = JSON.parse(payloadJson) as {
      createdBy?: unknown
      origin?: unknown
      kind?: unknown
      lineage?: { relationshipToParent?: unknown } | null
    }
    if (p.createdBy === 'agent') return true
    if (p.lineage?.relationshipToParent === 'subagent') return true
    if (p.origin === 'subagent' || p.kind === 'subagent') return true
    return false
  } catch {
    return false
  }
}

/** Returns true if a Paseo agent metadata record represents a spawned child/subagent. */
export function isPaseoSubagentRecord(raw: {
  labels?: unknown
  parentId?: unknown
  parentAgentId?: unknown
}): boolean {
  if (typeof raw.parentId === 'string' && raw.parentId.trim()) return true
  if (typeof raw.parentAgentId === 'string' && raw.parentAgentId.trim()) return true
  if (raw.labels && typeof raw.labels === 'object') {
    const parent = (raw.labels as Record<string, unknown>)['paseo.parent-agent-id']
    if (typeof parent === 'string' && parent.trim()) return true
  }
  return false
}

/** Returns true if a Codex `session_meta.payload` belongs to a spawned subagent rollout. */
export function isCodexSubagentMeta(payload: Record<string, unknown>): boolean {
  if (typeof payload.parent_thread_id === 'string' && payload.parent_thread_id.trim()) return true
  if (typeof payload.agent_role === 'string' && payload.agent_role.trim()) return true
  if (typeof payload.agent_nickname === 'string' && payload.agent_nickname.trim()) return true
  if (typeof payload.agent_path === 'string' && payload.agent_path.trim()) return true
  if (typeof payload.source === 'string' && payload.source.toLowerCase().includes('subagent')) {
    return true
  }
  if (payload.source && typeof payload.source === 'object' && 'subagent' in payload.source) {
    return true
  }
  if (
    typeof payload.thread_source === 'string' &&
    payload.thread_source.toLowerCase().includes('subagent')
  ) {
    return true
  }
  return false
}

const CODEX_SUBAGENT_LINE_RE =
  /"subagent"\s*:|"source"\s*:\s*"subagent"|"parent_thread_id"\s*:\s*"[^"]+"|"agent_role"\s*:\s*"[^"]+"|"agent_nickname"\s*:\s*"[^"]+"/

/** Scans T3 Code's `statev2.sqlite` (read-only, macOS/Linux/Windows), excluding subagent threads. */
export async function scanT3Source(
  homeDir: string,
  deps: ExternalImporterDeps,
): Promise<SourceScanResult> {
  const env = envOf(deps)
  const dbPath = await findT3DbPath(homeDir, env)
  if (!dbPath) {
    return {
      summary: { source: 't3', available: false, projectCount: 0, sessionCount: 0, error: null },
      projects: [],
      sessions: [],
    }
  }

  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true })
    const projectRows = db
      .prepare(
        `SELECT project_id, title, workspace_root, created_at, updated_at
         FROM projection_projects
         WHERE deleted_at IS NULL`,
      )
      .all() as Array<{
      project_id: string
      title: string | null
      workspace_root: string | null
      created_at: string | null
      updated_at: string | null
    }>

    const projectsById = new Map<string, { path: string; name: string; lastActivityAt: number }>()
    for (const row of projectRows) {
      if (!row.workspace_root) continue
      const normalizedRoot = normalizeExternalPath(row.workspace_root, deps.platform)
      if (!isAbsolutePath(normalizedRoot, deps.platform)) continue
      const updated = parseIsoMs(row.updated_at ?? row.created_at, Date.now())
      projectsById.set(row.project_id, {
        path: normalizedRoot,
        name: row.title?.trim() || folderName(normalizedRoot, deps.platform),
        lastActivityAt: updated,
      })
    }

    const msgCounts = new Map<string, number>()
    try {
      const countRows = db
        .prepare(
          `SELECT thread_id, COUNT(*) AS cnt
           FROM orchestration_v2_projection_messages
           GROUP BY thread_id`,
        )
        .all() as Array<{ thread_id: string; cnt: number }>
      for (const r of countRows) msgCounts.set(r.thread_id, Number(r.cnt) || 0)
    } catch {
      // Message counts are optional.
    }

    const threadCols = new Set(
      (
        db.prepare(`PRAGMA table_info(orchestration_v2_projection_threads)`).all() as Array<{
          name: string
        }>
      ).map((c) => c.name),
    )
    const hasPayloadCol = threadCols.has('payload_json')
    const threadRows = db
      .prepare(
        `SELECT thread_id, project_id, title, default_provider, provider_instance_id,
                active_provider_thread_id, created_at, updated_at${hasPayloadCol ? ', payload_json' : ''}
         FROM orchestration_v2_projection_threads
         WHERE deleted_at IS NULL AND archived_at IS NULL
         ORDER BY updated_at DESC`,
      )
      .all() as Array<{
      thread_id: string
      project_id: string | null
      title: string | null
      default_provider: string | null
      provider_instance_id: string | null
      active_provider_thread_id: string | null
      created_at: string | null
      updated_at: string | null
      payload_json?: string | null
    }>

    const sessions: InternalExternalSession[] = []
    for (const row of threadRows) {
      if (sessions.length >= MAX_T3_SESSIONS) break
      if (!row.project_id) continue
      if (isT3SubagentPayload(row.payload_json)) continue
      const proj = projectsById.get(row.project_id)
      if (!proj) continue
      const { harnessId, accountHint } = mapProviderToHarness(
        row.provider_instance_id || row.default_provider,
      )
      const nativeSessionId = parseT3NativeThreadId(row.active_provider_thread_id)
      const createdAt = parseIsoMs(row.created_at, Date.now())
      const updatedAt = parseIsoMs(row.updated_at, createdAt)
      if (updatedAt > proj.lastActivityAt) proj.lastActivityAt = updatedAt
      const suggestedAgentId = resolveBestAgentId(harnessId, accountHint, deps)
      const id = `t3:${row.thread_id}`
      const alreadyImported =
        suggestedAgentId !== null &&
        deps.sessions.hasExternalSession(suggestedAgentId, nativeSessionId, id)
      const sourceHomeDir =
        harnessId === 'antigravity' && accountHint
          ? await resolveT3IsolatedHome(homeDir, env, accountHint)
          : null
      let worktreePath: string | null = null
      let branch: string | null = null
      if (row.payload_json) {
        try {
          const payload = JSON.parse(row.payload_json) as {
            worktreePath?: unknown
            branch?: unknown
          }
          if (typeof payload.worktreePath === 'string' && payload.worktreePath.trim()) {
            const normWt = normalizeExternalPath(payload.worktreePath, deps.platform)
            if (
              isAbsolutePath(normWt, deps.platform) &&
              !samePath(normWt, proj.path, deps.platform)
            ) {
              worktreePath = normWt
            }
          }
          if (typeof payload.branch === 'string' && payload.branch.trim()) {
            branch = payload.branch.trim()
          }
        } catch {
          // Ignore malformed payload JSON.
        }
      }
      sessions.push({
        id,
        source: 't3',
        sourceId: row.thread_id,
        title: cleanTitle(row.title, row.thread_id.slice(0, 12)),
        projectPath: proj.path,
        projectName: proj.name,
        projectExists: false,
        harnessId,
        suggestedAgentId,
        nativeSessionId,
        accountHint,
        createdAt,
        updatedAt,
        alreadyImported,
        messageCount: msgCounts.get(row.thread_id) ?? null,
        t3ThreadId: row.thread_id,
        t3DbPath: dbPath,
        sourceHomeDir,
        worktreePath,
        branch,
      })
    }

    const projects = [...projectsById.values()]
    return {
      summary: {
        source: 't3',
        available: true,
        projectCount: projects.length,
        sessionCount: sessions.length,
        error: null,
      },
      projects,
      sessions,
    }
  } catch (error) {
    return {
      summary: {
        source: 't3',
        available: true,
        projectCount: 0,
        sessionCount: 0,
        error: (error as Error).message,
      },
      projects: [],
      sessions: [],
    }
  } finally {
    db?.close()
  }
}

// Scans Paseo's projects and agent sessions (macOS/Linux/Windows).
export async function scanPaseoSource(
  homeDir: string,
  deps: ExternalImporterDeps,
): Promise<SourceScanResult> {
  const paseoDir = await findPaseoDir(homeDir, envOf(deps))
  if (!paseoDir) {
    return {
      summary: { source: 'paseo', available: false, projectCount: 0, sessionCount: 0, error: null },
      projects: [],
      sessions: [],
    }
  }

  try {
    const projectMap = new Map<string, { path: string; name: string; lastActivityAt: number }>()
    const addProj = (rawPath: string, name: string | null | undefined, at: number) => {
      const p = normalizeExternalPath(rawPath, deps.platform)
      if (!isAbsolutePath(p, deps.platform)) return
      const key = pathKey(p, deps.platform)
      const existing = projectMap.get(key)
      if (!existing) {
        projectMap.set(key, {
          path: p,
          name: name?.trim() || folderName(p, deps.platform),
          lastActivityAt: at,
        })
      } else if (at > existing.lastActivityAt) {
        existing.lastActivityAt = at
      }
    }

    const projectsFile = path.join(paseoDir, 'projects', 'projects.json')
    if (await isFile(projectsFile)) {
      const list = JSON.parse(await readFile(projectsFile, 'utf8')) as Array<{
        rootPath?: unknown
        displayName?: unknown
        customName?: unknown
        updatedAt?: unknown
        createdAt?: unknown
        archivedAt?: unknown
      }>
      if (Array.isArray(list)) {
        for (const item of list) {
          if (item.archivedAt) continue
          if (typeof item.rootPath !== 'string') continue
          const name =
            (typeof item.customName === 'string' && item.customName) ||
            (typeof item.displayName === 'string' && item.displayName) ||
            null
          addProj(item.rootPath, name, parseIsoMs(item.updatedAt ?? item.createdAt, 0))
        }
      }
    }

    const workspacesFile = path.join(paseoDir, 'projects', 'workspaces.json')
    if (await isFile(workspacesFile)) {
      const list = JSON.parse(await readFile(workspacesFile, 'utf8')) as Array<{
        cwd?: unknown
        displayName?: unknown
        createdAt?: unknown
      }>
      if (Array.isArray(list)) {
        for (const item of list) {
          if (typeof item.cwd !== 'string') continue
          addProj(
            item.cwd,
            typeof item.displayName === 'string' ? item.displayName : null,
            parseIsoMs(item.createdAt, 0),
          )
        }
      }
    }

    const sessions: InternalExternalSession[] = []
    const agentsDir = path.join(paseoDir, 'agents')
    if (await isDir(agentsDir)) {
      const groupDirs = await readdir(agentsDir).catch(() => [])
      for (const group of groupDirs) {
        const groupPath = path.join(agentsDir, group)
        if (!(await isDir(groupPath))) continue
        const files = (await readdir(groupPath).catch(() => [])).filter((f) => f.endsWith('.json'))
        for (const file of files) {
          try {
            const raw = JSON.parse(await readFile(path.join(groupPath, file), 'utf8')) as {
              id?: unknown
              provider?: unknown
              cwd?: unknown
              title?: unknown
              createdAt?: unknown
              updatedAt?: unknown
              lastActivityAt?: unknown
              archivedAt?: unknown
              internal?: unknown
              persistence?: unknown
              labels?: unknown
              parentId?: unknown
              parentAgentId?: unknown
            }
            if (raw.internal === true || raw.archivedAt || isPaseoSubagentRecord(raw)) continue
            if (typeof raw.id !== 'string' || typeof raw.cwd !== 'string') continue
            const normalizedCwd = normalizeExternalPath(raw.cwd, deps.platform)
            if (!isAbsolutePath(normalizedCwd, deps.platform)) continue
            const createdAt = parseIsoMs(raw.createdAt, Date.now())
            const updatedAt = parseIsoMs(raw.lastActivityAt ?? raw.updatedAt, createdAt)
            addProj(normalizedCwd, null, updatedAt)
            const { harnessId, accountHint } = mapProviderToHarness(
              typeof raw.provider === 'string' ? raw.provider : null,
            )
            const nativeSessionId = parsePaseoNativeSessionId(raw.persistence)
            const suggestedAgentId = resolveBestAgentId(harnessId, accountHint, deps)
            const id = `paseo:${raw.id}`
            const alreadyImported =
              suggestedAgentId !== null &&
              deps.sessions.hasExternalSession(suggestedAgentId, nativeSessionId, id)
            sessions.push({
              id,
              source: 'paseo',
              sourceId: raw.id,
              title: cleanTitle(
                typeof raw.title === 'string' ? raw.title : null,
                raw.id.slice(0, 12),
              ),
              projectPath: normalizedCwd,
              projectName: folderName(normalizedCwd, deps.platform),
              projectExists: false,
              harnessId,
              suggestedAgentId,
              nativeSessionId,
              accountHint,
              createdAt,
              updatedAt,
              alreadyImported,
              messageCount: null,
            })
          } catch {
            // Skip unreadable Paseo agent metadata file.
          }
        }
      }
    }

    sessions.sort((a, b) => b.updatedAt - a.updatedAt)
    const projects = [...projectMap.values()]
    return {
      summary: {
        source: 'paseo',
        available: true,
        projectCount: projects.length,
        sessionCount: sessions.length,
        error: null,
      },
      projects,
      sessions,
    }
  } catch (error) {
    return {
      summary: {
        source: 'paseo',
        available: true,
        projectCount: 0,
        sessionCount: 0,
        error: (error as Error).message,
      },
      projects: [],
      sessions: [],
    }
  }
}

async function collectJsonlFiles(
  root: string,
  maxDepth: number,
  out: { path: string; mtimeMs: number }[] = [],
  depth = 0,
): Promise<{ path: string; mtimeMs: number }[]> {
  if (depth > maxDepth) return out
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name)
    if (entry.isDirectory()) {
      await collectJsonlFiles(full, maxDepth, out, depth + 1)
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      const info = await stat(full).catch(() => null)
      if (info && info.size > 0) out.push({ path: full, mtimeMs: info.mtimeMs })
    }
  }
  return out
}

// Scans Codex CLI sessions under `$CODEX_HOME/sessions` or `~/.codex/sessions`.
export async function scanCodexSource(
  homeDir: string,
  deps: ExternalImporterDeps,
): Promise<SourceScanResult> {
  const sessionsDir = await findCodexSessionsDir(homeDir, envOf(deps))
  if (!sessionsDir) {
    return {
      summary: { source: 'codex', available: false, projectCount: 0, sessionCount: 0, error: null },
      projects: [],
      sessions: [],
    }
  }

  try {
    const files = await collectJsonlFiles(sessionsDir, 4)
    files.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const selected = files.slice(0, MAX_CODEX_SCAN_FILES)
    const projectMap = new Map<string, { path: string; name: string; lastActivityAt: number }>()
    const sessions: InternalExternalSession[] = []
    const suggestedAgentId = resolveBestAgentId('codex', null, deps)

    for (const file of selected) {
      if (sessions.length >= MAX_CODEX_FILES) break
      try {
        const head = await readHead(file.path)
        const lines = head.split(/\r?\n/)
        let sessionId: string | null = null
        let cwd: string | null = null
        let createdAt = file.mtimeMs
        let title: string | null = null
        let isSubagent = false

        for (const line of lines) {
          if (!line.trim()) continue
          let obj: Record<string, unknown>
          try {
            obj = JSON.parse(line) as Record<string, unknown>
          } catch {
            // Fallback for oversized session_meta lines (e.g. long base_instructions).
            if (!sessionId && line.includes('"type":"session_meta"')) {
              if (CODEX_SUBAGENT_LINE_RE.test(line)) {
                isSubagent = true
                break
              }
              const idMatch = /"(?:session_id|id)":"([^"]+)"/.exec(line)
              const cwdMatch = /"cwd":"((?:\\.|[^"\\])+)"/.exec(line)
              if (idMatch?.[1]) sessionId = idMatch[1]
              if (cwdMatch?.[1]) {
                try {
                  cwd = JSON.parse(`"${cwdMatch[1]}"`) as string
                } catch {
                  cwd = cwdMatch[1]
                }
              }
            }
            continue
          }
          if (obj.type === 'session_meta' && obj.payload && typeof obj.payload === 'object') {
            const p = obj.payload as Record<string, unknown>
            if (isCodexSubagentMeta(p)) {
              isSubagent = true
              break
            }
            if (typeof p.id === 'string') sessionId = p.id
            else if (typeof p.session_id === 'string') sessionId = p.session_id
            if (typeof p.cwd === 'string') cwd = p.cwd
            createdAt = parseIsoMs(p.timestamp ?? obj.timestamp, createdAt)
          } else if (
            !title &&
            obj.type === 'response_item' &&
            obj.payload &&
            typeof obj.payload === 'object'
          ) {
            const p = obj.payload as Record<string, unknown>
            if (p.role === 'user' && Array.isArray(p.content)) {
              for (const part of p.content) {
                if (part && typeof part === 'object') {
                  const text = (part as { text?: unknown }).text
                  if (typeof text === 'string' && text.trim() && !text.trim().startsWith('<')) {
                    title = text.trim()
                    break
                  }
                }
              }
            }
          } else if (
            !title &&
            obj.type === 'event_msg' &&
            obj.payload &&
            typeof obj.payload === 'object'
          ) {
            const p = obj.payload as Record<string, unknown>
            if (p.type === 'user_message' && typeof p.message === 'string' && p.message.trim()) {
              title = p.message.trim()
            }
          }
          if (sessionId && cwd && title) break
        }

        if (isSubagent || !sessionId || !cwd) continue
        const normalizedCwd = normalizeExternalPath(cwd, deps.platform)
        if (!isAbsolutePath(normalizedCwd, deps.platform)) continue
        const key = pathKey(normalizedCwd, deps.platform)
        const existingProj = projectMap.get(key)
        if (!existingProj) {
          projectMap.set(key, {
            path: normalizedCwd,
            name: folderName(normalizedCwd, deps.platform),
            lastActivityAt: file.mtimeMs,
          })
        } else if (file.mtimeMs > existingProj.lastActivityAt) {
          existingProj.lastActivityAt = file.mtimeMs
        }

        const id = `codex:${sessionId}`
        const alreadyImported =
          suggestedAgentId !== null &&
          deps.sessions.hasExternalSession(suggestedAgentId, sessionId, id)
        sessions.push({
          id,
          source: 'codex',
          sourceId: sessionId,
          title: cleanTitle(title, sessionId.slice(0, 12)),
          projectPath: normalizedCwd,
          projectName: folderName(normalizedCwd, deps.platform),
          projectExists: false,
          harnessId: 'codex',
          suggestedAgentId,
          nativeSessionId: sessionId,
          accountHint: null,
          createdAt,
          updatedAt: file.mtimeMs,
          alreadyImported,
          messageCount: null,
          transcriptFile: file.path,
        })
      } catch {
        // Skip unreadable Codex rollout file.
      }
    }

    return {
      summary: {
        source: 'codex',
        available: true,
        projectCount: projectMap.size,
        sessionCount: sessions.length,
        error: null,
      },
      projects: [...projectMap.values()],
      sessions,
    }
  } catch (error) {
    return {
      summary: {
        source: 'codex',
        available: true,
        projectCount: 0,
        sessionCount: 0,
        error: (error as Error).message,
      },
      projects: [],
      sessions: [],
    }
  }
}

// Scans Claude Code sessions under `$CLAUDE_CONFIG_DIR/projects` or `~/.claude/projects`.
export async function scanClaudeSource(
  homeDir: string,
  deps: ExternalImporterDeps,
): Promise<SourceScanResult> {
  const projectsDir = await findClaudeProjectsDir(homeDir, envOf(deps))
  if (!projectsDir) {
    return {
      summary: {
        source: 'claude',
        available: false,
        projectCount: 0,
        sessionCount: 0,
        error: null,
      },
      projects: [],
      sessions: [],
    }
  }

  try {
    const files = await collectJsonlFiles(projectsDir, 2)
    files.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const selected = files.slice(0, MAX_CLAUDE_FILES)
    const projectMap = new Map<string, { path: string; name: string; lastActivityAt: number }>()
    const sessions: InternalExternalSession[] = []
    const suggestedAgentId = resolveBestAgentId('claude-code', null, deps)

    for (const file of selected) {
      // Skip subagent transcripts stored under `subagents/` or legacy `agent-*.jsonl` files.
      if (/[\\/]subagents[\\/]/i.test(file.path) || /^agent-/i.test(path.basename(file.path))) {
        continue
      }
      try {
        const head = await readHead(file.path)
        const lines = head.split(/\r?\n/)
        const fallbackId = path.basename(file.path, '.jsonl')
        let sessionId = fallbackId
        let cwd: string | null = null
        let title: string | null = null
        let createdAt = file.mtimeMs
        let isSidechain = false

        for (const line of lines) {
          if (!line.trim()) continue
          let obj: Record<string, unknown>
          try {
            obj = JSON.parse(line) as Record<string, unknown>
          } catch {
            // Fallback for oversized session_meta lines (e.g. long base_instructions).
            if (!sessionId && line.includes('"type":"session_meta"')) {
              const idMatch = /"(?:session_id|id)":"([^"]+)"/.exec(line)
              const cwdMatch = /"cwd":"((?:\\.|[^"\\])+)"/.exec(line)
              if (idMatch?.[1]) sessionId = idMatch[1]
              if (cwdMatch?.[1]) {
                try {
                  cwd = JSON.parse(`"${cwdMatch[1]}"`) as string
                } catch {
                  cwd = cwdMatch[1]
                }
              }
            }
            continue
          }
          if (obj.isSidechain === true) {
            isSidechain = true
            break
          }
          if (typeof obj.sessionId === 'string' && obj.sessionId) sessionId = obj.sessionId
          if (typeof obj.cwd === 'string' && obj.cwd && !cwd) cwd = obj.cwd
          if (
            obj.type === 'custom-title' &&
            typeof obj.customTitle === 'string' &&
            obj.customTitle.trim()
          ) {
            title = obj.customTitle.trim()
          }
          if (obj.type === 'user' && !title && obj.message && typeof obj.message === 'object') {
            const msg = obj.message as { content?: unknown }
            if (typeof msg.content === 'string' && msg.content.trim()) {
              title = msg.content.trim()
            } else if (Array.isArray(msg.content)) {
              for (const part of msg.content) {
                if (
                  part &&
                  typeof part === 'object' &&
                  typeof (part as { text?: unknown }).text === 'string'
                ) {
                  const text = (part as { text: string }).text.trim()
                  if (text) {
                    title = text
                    break
                  }
                }
              }
            }
          }
          if (typeof obj.timestamp === 'string') {
            const ts = Date.parse(obj.timestamp)
            if (Number.isFinite(ts) && ts < createdAt) createdAt = ts
          }
          if (cwd && title) break
        }

        if (isSidechain || !cwd) continue
        const normalizedCwd = normalizeExternalPath(cwd, deps.platform)
        if (!isAbsolutePath(normalizedCwd, deps.platform)) continue
        const key = pathKey(normalizedCwd, deps.platform)
        const existingProj = projectMap.get(key)
        if (!existingProj) {
          projectMap.set(key, {
            path: normalizedCwd,
            name: folderName(normalizedCwd, deps.platform),
            lastActivityAt: file.mtimeMs,
          })
        } else if (file.mtimeMs > existingProj.lastActivityAt) {
          existingProj.lastActivityAt = file.mtimeMs
        }

        const id = `claude:${sessionId}`
        const alreadyImported =
          suggestedAgentId !== null &&
          deps.sessions.hasExternalSession(suggestedAgentId, sessionId, id)
        sessions.push({
          id,
          source: 'claude',
          sourceId: sessionId,
          title: cleanTitle(title, sessionId.slice(0, 12)),
          projectPath: normalizedCwd,
          projectName: folderName(normalizedCwd, deps.platform),
          projectExists: false,
          harnessId: 'claude-code',
          suggestedAgentId,
          nativeSessionId: sessionId,
          accountHint: null,
          createdAt,
          updatedAt: file.mtimeMs,
          alreadyImported,
          messageCount: null,
          transcriptFile: file.path,
        })
      } catch {
        // Skip unreadable Claude transcript file.
      }
    }

    return {
      summary: {
        source: 'claude',
        available: true,
        projectCount: projectMap.size,
        sessionCount: sessions.length,
        error: null,
      },
      projects: [...projectMap.values()],
      sessions,
    }
  } catch (error) {
    return {
      summary: {
        source: 'claude',
        available: true,
        projectCount: 0,
        sessionCount: 0,
        error: (error as Error).message,
      },
      projects: [],
      sessions: [],
    }
  }
}

/** Reads recent user/assistant messages from T3's SQLite projection for fallback thread seeding. */
function readT3SeedEntries(dbPath: string, threadId: string): ThreadEntry[] {
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true })
    const rows = db
      .prepare(
        `SELECT message_id, role, search_text, payload_json
         FROM orchestration_v2_projection_messages
         WHERE thread_id = ?
         ORDER BY created_at ASC
         LIMIT ?`,
      )
      .all(threadId, MAX_SEED_MESSAGES) as Array<{
      message_id: string
      role: string | null
      search_text: string | null
      payload_json: string | null
    }>
    const entries: ThreadEntry[] = []
    for (const row of rows) {
      let text = row.search_text?.trim() ?? ''
      if (!text && row.payload_json) {
        try {
          const parsed = JSON.parse(row.payload_json) as { text?: unknown; content?: unknown }
          if (typeof parsed.text === 'string') text = parsed.text.trim()
          else if (typeof parsed.content === 'string') text = parsed.content.trim()
        } catch {
          // Ignore malformed payload
        }
      }
      if (!text) continue
      if (row.role === 'user') {
        entries.push({
          kind: 'user',
          id: `ext-u-${entries.length + 1}`,
          content: [{ type: 'text', text }],
        })
      } else if (row.role === 'assistant') {
        entries.push({
          kind: 'agent',
          id: `ext-a-${entries.length + 1}`,
          markdown: text,
          attachments: [],
          streaming: false,
        })
      }
    }
    return entries
  } catch {
    return []
  } finally {
    db?.close()
  }
}

/** Reads recent user/assistant messages from a Codex JSONL rollout for fallback seeding. */
async function readCodexSeedEntries(filePath: string): Promise<ThreadEntry[]> {
  try {
    const raw = await readFile(filePath, 'utf8')
    const entries: ThreadEntry[] = []
    for (const line of raw.split(/\r?\n/)) {
      if (entries.length >= MAX_SEED_MESSAGES) break
      if (!line.trim()) continue
      let obj: Record<string, unknown>
      try {
        obj = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      if (obj.type !== 'response_item' || !obj.payload || typeof obj.payload !== 'object') continue
      const p = obj.payload as { role?: unknown; content?: unknown }
      if (p.role !== 'user' && p.role !== 'assistant') continue
      if (!Array.isArray(p.content)) continue
      const parts: string[] = []
      for (const item of p.content) {
        if (
          item &&
          typeof item === 'object' &&
          typeof (item as { text?: unknown }).text === 'string'
        ) {
          const text = (item as { text: string }).text.trim()
          if (text && !(p.role === 'user' && text.startsWith('<'))) parts.push(text)
        }
      }
      const text = parts.join('\n\n').trim()
      if (!text) continue
      if (p.role === 'user') {
        entries.push({
          kind: 'user',
          id: `ext-u-${entries.length + 1}`,
          content: [{ type: 'text', text }],
        })
      } else {
        entries.push({
          kind: 'agent',
          id: `ext-a-${entries.length + 1}`,
          markdown: text,
          attachments: [],
          streaming: false,
        })
      }
    }
    return entries
  } catch {
    return []
  }
}

/** Reads recent user/assistant messages from a Claude Code JSONL transcript for fallback seeding. */
async function readClaudeSeedEntries(filePath: string): Promise<ThreadEntry[]> {
  try {
    const raw = await readFile(filePath, 'utf8')
    const entries: ThreadEntry[] = []
    for (const line of raw.split(/\r?\n/)) {
      if (entries.length >= MAX_SEED_MESSAGES) break
      if (!line.trim()) continue
      let obj: Record<string, unknown>
      try {
        obj = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      if (
        (obj.type !== 'user' && obj.type !== 'assistant') ||
        !obj.message ||
        typeof obj.message !== 'object'
      ) {
        continue
      }
      const msg = obj.message as { content?: unknown }
      let text = ''
      if (typeof msg.content === 'string') {
        text = msg.content.trim()
      } else if (Array.isArray(msg.content)) {
        const parts: string[] = []
        for (const item of msg.content) {
          if (
            item &&
            typeof item === 'object' &&
            typeof (item as { text?: unknown }).text === 'string'
          ) {
            const t = (item as { text: string }).text.trim()
            if (t) parts.push(t)
          }
        }
        text = parts.join('\n\n').trim()
      }
      if (!text) continue
      if (obj.type === 'user') {
        entries.push({
          kind: 'user',
          id: `ext-u-${entries.length + 1}`,
          content: [{ type: 'text', text }],
        })
      } else {
        entries.push({
          kind: 'agent',
          id: `ext-a-${entries.length + 1}`,
          markdown: text,
          attachments: [],
          streaming: false,
        })
      }
    }
    return entries
  } catch {
    return []
  }
}

/**
 * Checks whether an Antigravity native conversation DB can be natively loaded by the target agent.
 * If the target agent uses a different isolated account home (or lacks the DB), returns `false`
 * so the importer falls back to seeded history instead of failing `loadSession` on open.
 */
async function canAntigravityLoadNatively(
  homeDir: string,
  sessionId: string,
  sourceHomeDir: string | null,
  targetConfigDir: string | null,
  platform: Platform,
): Promise<boolean> {
  if (!sessionId) return false
  // Cross-account import: agy's conversation_summaries.db won't know a foreign account's DB,
  // so only treat it as natively resumable when the target agent points at the same home.
  if (sourceHomeDir) {
    if (!targetConfigDir || !samePath(sourceHomeDir, targetConfigDir, platform)) {
      return false
    }
  }
  const dstDir = targetConfigDir
    ? (await isDir(path.join(targetConfigDir, 'antigravity-acp')))
      ? path.join(targetConfigDir, 'antigravity-acp', 'conversations')
      : path.join(targetConfigDir, '.gemini', 'antigravity-cli', 'conversations')
    : path.join(homeDir, '.gemini', 'antigravity-cli', 'conversations')
  const dstDb = path.join(dstDir, `${sessionId}.db`)
  if (await isFile(dstDb)) return true
  const candidateSources = [
    ...(sourceHomeDir
      ? [path.join(sourceHomeDir, 'antigravity-acp', 'conversations', `${sessionId}.db`)]
      : []),
    path.join(homeDir, '.gemini', 'antigravity-cli', 'conversations', `${sessionId}.db`),
    path.join(homeDir, '.gemini', 'antigravity-acp', 'conversations', `${sessionId}.db`),
  ]
  for (const cand of candidateSources) {
    if (await isFile(cand)) {
      if (path.resolve(cand) !== path.resolve(dstDb)) {
        await mkdir(dstDir, { recursive: true })
        await copyFile(cand, dstDb)
      }
      return true
    }
  }
  return false
}

export class ExternalImporter {
  private lastSessions = new Map<string, InternalExternalSession>()
  private lastProjects = new Map<string, ExternalImportProject>()
  private localNativeSessionIds = new Map<HarnessId, Set<string>>()

  constructor(private readonly deps: ExternalImporterDeps) {}

  async scan(sources?: readonly ExternalImportSource[]): Promise<ExternalImportScan> {
    const wanted =
      sources && sources.length > 0 ? [...new Set(sources)] : [...EXTERNAL_IMPORT_SOURCES]
    const homeDir = this.deps.homeDir ?? os.homedir()
    const results = await Promise.all(
      wanted.map((source) => {
        switch (source) {
          case 't3':
            return scanT3Source(homeDir, this.deps)
          case 'paseo':
            return scanPaseoSource(homeDir, this.deps)
          case 'codex':
            return scanCodexSource(homeDir, this.deps)
          case 'claude':
            return scanClaudeSource(homeDir, this.deps)
        }
      }),
    )

    // Remember locally verified Codex / Claude native session IDs so T3/Paseo cross-references
    // can safely fall back to seeded history when the underlying CLI transcript is absent.
    const nativeByHarness = new Map<HarnessId, Set<string>>()
    for (const res of results) {
      if (res.summary.source !== 'codex' && res.summary.source !== 'claude') continue
      const set = new Set<string>()
      for (const s of res.sessions) {
        if (s.nativeSessionId) set.add(s.nativeSessionId)
      }
      nativeByHarness.set(res.summary.source === 'codex' ? 'codex' : 'claude-code', set)
    }
    this.localNativeSessionIds = nativeByHarness

    const existingProjectKeys = new Set(
      this.deps.projects.paths().map((p) => pathKey(p, this.deps.platform)),
    )
    const dirExistsCache = new Map<string, { exists: boolean; canonical: string }>()
    const checkDir = async (raw: string): Promise<{ exists: boolean; canonical: string }> => {
      const k = pathKey(raw, this.deps.platform)
      const hit = dirExistsCache.get(k)
      if (hit) return hit
      try {
        const canonical = await canonicalizePath(raw, this.deps.platform, realpath)
        const exists = await isDir(canonical)
        const value = { exists, canonical }
        dirExistsCache.set(k, value)
        return value
      } catch {
        const value = { exists: false, canonical: raw }
        dirExistsCache.set(k, value)
        return value
      }
    }

    const mergedProjects = new Map<string, ExternalImportProject>()
    const allSessions: InternalExternalSession[] = []

    for (const res of results) {
      for (const proj of res.projects) {
        const checked = await checkDir(proj.path)
        const key = pathKey(checked.canonical, this.deps.platform)
        const current = mergedProjects.get(key)
        if (!current) {
          mergedProjects.set(key, {
            path: checked.canonical,
            name: proj.name || folderName(checked.canonical, this.deps.platform),
            exists: checked.exists,
            alreadyInKettu: existingProjectKeys.has(key),
            sources: [res.summary.source],
            sessionCount: 0,
            lastActivityAt: proj.lastActivityAt,
          })
        } else {
          if (!current.sources.includes(res.summary.source)) {
            current.sources.push(res.summary.source)
          }
          if (proj.lastActivityAt > current.lastActivityAt) {
            current.lastActivityAt = proj.lastActivityAt
          }
        }
      }

      for (const session of res.sessions) {
        const checked = await checkDir(session.projectPath)
        const key = pathKey(checked.canonical, this.deps.platform)
        const proj = mergedProjects.get(key)
        if (proj) {
          proj.sessionCount++
          if (session.updatedAt > proj.lastActivityAt) proj.lastActivityAt = session.updatedAt
        }
        allSessions.push({
          ...session,
          projectPath: checked.canonical,
          projectName: proj?.name ?? folderName(checked.canonical, this.deps.platform),
          projectExists: checked.exists,
        })
      }
    }

    allSessions.sort((a, b) => b.updatedAt - a.updatedAt)
    const projects = [...mergedProjects.values()].sort(
      (a, b) => Number(b.exists) - Number(a.exists) || b.lastActivityAt - a.lastActivityAt,
    )

    this.lastSessions.clear()
    for (const s of allSessions) this.lastSessions.set(s.id, s)
    this.lastProjects.clear()
    for (const p of projects) this.lastProjects.set(pathKey(p.path, this.deps.platform), p)

    return {
      scannedAt: Date.now(),
      sources: results.map((r) => r.summary),
      projects,
      sessions: allSessions.map((s): ExternalImportSession => ({
        id: s.id,
        source: s.source,
        sourceId: s.sourceId,
        title: s.title,
        projectPath: s.projectPath,
        projectName: s.projectName,
        projectExists: s.projectExists,
        harnessId: s.harnessId,
        suggestedAgentId: s.suggestedAgentId,
        nativeSessionId: s.nativeSessionId,
        accountHint: s.accountHint,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        alreadyImported: s.alreadyImported,
        messageCount: s.messageCount,
      })),
    }
  }

  async run(input: ExternalImportRunInput): Promise<ExternalImportRunResult> {
    if (
      (this.lastSessions.size === 0 && input.sessionIds.length > 0) ||
      (this.lastProjects.size === 0 && input.projectPaths.length > 0)
    ) {
      await this.scan()
    }
    const homeDir = this.deps.homeDir ?? os.homedir()
    const settings = this.deps.settings()
    let projectsAdded = 0
    let projectsSkipped = 0
    let sessionsImported = 0
    let sessionsSkipped = 0
    const failed: ExternalImportRunResult['failed'] = []

    // 1. Import selected projects (only paths discovered by scan).
    for (const projectPath of input.projectPaths) {
      const discovered = this.lastProjects.get(pathKey(projectPath, this.deps.platform))
      if (!discovered) {
        failed.push({
          id: projectPath,
          title: folderName(projectPath, this.deps.platform),
          error: 'Project was not found in the latest scan',
        })
        continue
      }
      if (this.deps.projects.find(discovered.path)) {
        projectsSkipped++
        continue
      }
      try {
        await this.deps.projects.add(discovered.path)
        projectsAdded++
      } catch (error) {
        failed.push({
          id: discovered.path,
          title: discovered.name,
          error: (error as Error).message,
        })
      }
    }

    // 2. Import selected conversations.
    for (const sessionId of input.sessionIds) {
      const item = this.lastSessions.get(sessionId)
      if (!item) {
        failed.push({ id: sessionId, title: sessionId, error: 'Session not found in scan cache' })
        continue
      }
      if (!item.projectExists) {
        failed.push({
          id: item.id,
          title: item.title,
          error: `Project folder does not exist: ${item.projectPath}`,
        })
        continue
      }
      const targetAgentId =
        input.agentOverrides?.[item.id] ??
        item.suggestedAgentId ??
        resolveBestAgentId(item.harnessId, item.accountHint, this.deps)
      if (!targetAgentId) {
        failed.push({
          id: item.id,
          title: item.title,
          error: `No enabled ${item.harnessId} agent in Kettu`,
        })
        continue
      }

      try {
        if (!this.deps.projects.find(item.projectPath)) {
          await this.deps.projects.add(item.projectPath)
          projectsAdded++
        }

        let effectiveAcpId = item.nativeSessionId ?? ''
        const targetHarness = harnessOf(targetAgentId)
        if (!this.deps.hasAgent(targetAgentId)) {
          // Harness not registered yet on this host: seed local transcript so open() renders immediately.
          effectiveAcpId = ''
        } else if (targetHarness === 'antigravity' && effectiveAcpId) {
          const added = settings.addedAgents.find((a) => a.id === targetAgentId)
          const targetConfigDir = added?.configDir ?? settings.agents.antigravity?.configDir ?? null
          const nativeOk = await canAntigravityLoadNatively(
            homeDir,
            effectiveAcpId,
            item.sourceHomeDir ?? null,
            targetConfigDir,
            this.deps.platform,
          ).catch(() => false)
          if (!nativeOk) effectiveAcpId = ''
        } else if (
          item.source === 't3' &&
          effectiveAcpId &&
          (targetHarness === 'codex' || targetHarness === 'claude-code')
        ) {
          const knownLocal = this.localNativeSessionIds.get(targetHarness)
          if (knownLocal && !knownLocal.has(effectiveAcpId)) {
            effectiveAcpId = ''
          }
        }

        let seedEntries: ThreadEntry[] | undefined
        if (!effectiveAcpId) {
          if (item.source === 't3' && item.t3ThreadId) {
            const dbPath = item.t3DbPath ?? (await findT3DbPath(homeDir, envOf(this.deps)))
            if (dbPath) seedEntries = readT3SeedEntries(dbPath, item.t3ThreadId)
          } else if (item.source === 'codex' && item.transcriptFile) {
            seedEntries = await readCodexSeedEntries(item.transcriptFile)
          } else if (item.source === 'claude' && item.transcriptFile) {
            seedEntries = await readClaudeSeedEntries(item.transcriptFile)
          }
        }

        const res = await this.deps.sessions.importExternalSession({
          agentId: targetAgentId,
          projectPath: item.projectPath,
          acpSessionId: effectiveAcpId,
          title: item.title,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
          externalKey: item.id,
          ...(item.worktreePath ? { worktreePath: item.worktreePath } : {}),
          ...(item.branch ? { branch: item.branch } : {}),
          ...(seedEntries && seedEntries.length > 0 ? { seedEntries } : {}),
        })
        if (res.imported) sessionsImported++
        else sessionsSkipped++
      } catch (error) {
        failed.push({
          id: item.id,
          title: item.title,
          error: (error as Error).message,
        })
      }
    }

    this.deps.log(
      'info',
      `External import finished: +${projectsAdded} projects, +${sessionsImported} sessions, ${failed.length} failed`,
    )
    return { projectsAdded, projectsSkipped, sessionsImported, sessionsSkipped, failed }
  }
}
