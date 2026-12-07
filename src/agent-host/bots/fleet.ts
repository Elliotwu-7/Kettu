// Multi-device fleet load balancing for Bots: normalizes GitHub/Gitee remotes, manages a single
// per-host repo pool for worktree fan-out, scores candidate devices using live load and per-host
// Agent/Model settings, and syncs feature branches across sibling devices.

import { execFile } from 'node:child_process'
import { access, mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  BOT_LOCAL_HOST_KEY,
  normalizeBotLoadBalancing,
  type BotFleetHostCandidate,
  type BotHostTarget,
  type BotLoadBalancingHostConfig,
  type BotLoadBalancingSettings,
  type BotPrepareFleetRepoResult,
  type BotSyncFleetBranchResult,
} from '@shared/bots'
import { harnessOf, type AgentId } from '@shared/thread'

const execFileAsync = promisify(execFile)
const GIT_TIMEOUT_MS = 90_000
const GIT_CLONE_TIMEOUT_MS = 240_000
const GIT_FAST_TIMEOUT_MS = 5_000
const PROTECTED_BRANCHES = new Set(['main', 'master', 'HEAD'])
/** Coalesces concurrent clone/fetch calls for the same pool path on this host. */
const inflightFleetPrepares = new Map<string, Promise<BotPrepareFleetRepoResult>>()

/** Canonical host key used in load-balancing settings (`'local'` for Home Host, else `hostId`). */
export function fleetHostKey(hostId: string | null | undefined): string {
  return hostId && hostId.trim() ? hostId.trim() : BOT_LOCAL_HOST_KEY
}

/**
 * Normalizes a GitHub/Gitee/GitLab SSH or HTTPS remote URL into a stable `host/owner/repo` key.
 * Returns null for local paths or unsafe strings (e.g. option-like `-` prefixes).
 */
export function normalizeGitRemoteKey(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.startsWith('-') || /[\r\n\0\s]/.test(trimmed)) return null

  // SCP-style SSH URL: git@github.com:org/repo.git or git@gitee.com:org/repo
  const scp = /^(?:[^@]+@)?([A-Za-z0-9.-]+):([^/].+)$/.exec(trimmed)
  if (scp && !trimmed.includes('://')) {
    const host = scp[1]!.toLowerCase()
    const repoPath = cleanRepoPath(scp[2]!)
    return repoPath ? `${host}/${repoPath}` : null
  }

  // Standard URL: https://github.com/org/repo.git, ssh://git@gitee.com:22/org/repo.git
  try {
    const parsed = new URL(trimmed)
    if (!['https:', 'http:', 'ssh:', 'git:'].includes(parsed.protocol)) return null
    const host = parsed.hostname.toLowerCase()
    if (!host) return null
    const repoPath = cleanRepoPath(parsed.pathname)
    return repoPath ? `${host}/${repoPath}` : null
  } catch {
    return null
  }
}

function cleanRepoPath(raw: string): string | null {
  const cleaned = raw
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .toLowerCase()
  if (!cleaned || cleaned.includes('..') || !cleaned.includes('/')) return null
  return cleaned
}

export function safePoolDirName(remoteKey: string): string {
  return remoteKey.replace(/[^a-z0-9._-]+/gi, '__').slice(0, 120)
}

function safeBranchSlug(value: string, fallback: string, maxLen = 28): string {
  const ascii = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
  return ascii || fallback
}

/** Builds a collision-resistant remote branch name for a fleet worktree task. */
export function fleetBranchName(
  batchId: string,
  taskTitle: string,
  hostName: string,
  taskIndex: number,
): string {
  const shortBatch = safeBranchSlug(batchId.replace(/^fleet_/, ''), 'batch', 12)
  const taskSlug = safeBranchSlug(taskTitle, `task-${taskIndex + 1}`, 24)
  const hostSlug = safeBranchSlug(hostName, 'node', 16)
  return `kettu/fleet/${shortBatch}/${taskIndex + 1}-${taskSlug}-${hostSlug}`
}

async function runGit(
  args: string[],
  options: { cwd?: string; timeoutMs?: number } = {},
): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd: options.cwd,
    timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
  return stdout.trim()
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

/** Reads `origin` remote URL and normalized key from a local git repository; null if unavailable. */
export async function readProjectGitRemote(
  projectPath: string,
): Promise<{ url: string; key: string } | null> {
  try {
    const url = await runGit(['-C', projectPath, 'remote', 'get-url', 'origin'], {
      timeoutMs: GIT_FAST_TIMEOUT_MS,
    })
    const key = normalizeGitRemoteKey(url)
    return key ? { url, key } : null
  } catch {
    return null
  }
}

async function resolveBaseSha(repoPath: string, baseRef: string): Promise<{ ref: string; sha: string | null }> {
  const candidates = baseRef
    ? [`refs/remotes/origin/${baseRef}`, `origin/${baseRef}`, baseRef, 'refs/remotes/origin/HEAD', 'HEAD']
    : ['refs/remotes/origin/HEAD', 'refs/remotes/origin/main', 'refs/remotes/origin/master', 'HEAD']
  for (const ref of candidates) {
    try {
      const sha = await runGit(['-C', repoPath, 'rev-parse', '--verify', ref], {
        timeoutMs: GIT_FAST_TIMEOUT_MS,
      })
      if (sha) {
        const cleanRef = ref
          .replace(/^refs\/remotes\/origin\//, '')
          .replace(/^origin\//, '')
        return { ref: cleanRef === 'HEAD' && baseRef ? baseRef : cleanRef, sha }
      }
    } catch {
      // Try next candidate.
    }
  }
  return { ref: baseRef || 'HEAD', sha: null }
}

function formatGitCloneError(repoUrl: string, error: unknown): Error {
  const err = error as { stderr?: string; message?: string }
  const detail = (err?.stderr?.trim() || err?.message || String(error)).trim()
  if (
    /authentication failed|could not read username|permission denied|repository not found|access denied|403|401/i.test(
      detail,
    )
  ) {
    return new Error(
      `Git authentication failed when cloning ${repoUrl}. Sync Git/SSH credentials to this device via Settings > Hosts > Sync Config, then retry. (${detail.slice(0, 260)})`,
    )
  }
  return error instanceof Error ? error : new Error(detail)
}

async function clonePoolRepo(repoUrl: string, poolPath: string): Promise<void> {
  // Clean up any partial directory left behind by a previously aborted/timed-out clone.
  if (await exists(poolPath)) {
    await rm(poolPath, { recursive: true, force: true })
  }
  try {
    // Blobless partial clone dramatically speeds up large repos (5-20x) while staying 100%
    // compatible with git worktree, fetch, push, log, and diff.
    await runGit(['clone', '--filter=blob:none', '--origin', 'origin', repoUrl, poolPath], {
      timeoutMs: GIT_CLONE_TIMEOUT_MS,
    })
    return
  } catch (error) {
    const err = error as { stderr?: string; message?: string }
    const text = `${err?.stderr ?? ''} ${err?.message ?? ''}`
    // Only fall back to full clone when the remote/git rejects `--filter=blob:none`.
    const unsupportedFilter =
      /filtering not recognized|does not support.*filter|unknown option.*filter|invalid filter-spec/i.test(
        text,
      )
    if (!unsupportedFilter) {
      await rm(poolPath, { recursive: true, force: true }).catch(() => {})
      throw formatGitCloneError(repoUrl, error)
    }
    await rm(poolPath, { recursive: true, force: true }).catch(() => {})
  }
  try {
    await runGit(['clone', '--origin', 'origin', repoUrl, poolPath], {
      timeoutMs: GIT_CLONE_TIMEOUT_MS,
    })
  } catch (error) {
    await rm(poolPath, { recursive: true, force: true }).catch(() => {})
    throw formatGitCloneError(repoUrl, error)
  }
}

/**
 * Ensures this host has an up-to-date local copy of a shared GitHub/Gitee repository suitable for
 * creating isolated worktrees:
 * - Reuses an already-registered local project with the same `origin` remoteKey (fetch-only).
 * - Otherwise clones once into `~/.kettu/repo-pool/<remoteKey>` (using blobless partial clone when
 *   supported) and fetches updates on reuse.
 */
export async function prepareLocalFleetRepo(params: {
  repoUrl: string
  remoteKey: string
  baseRef?: string
  projects: readonly { path: string; name: string }[]
  homeDir: string
}): Promise<BotPrepareFleetRepoResult> {
  const normalized = normalizeGitRemoteKey(params.repoUrl)
  if (!normalized) {
    throw new Error(`Invalid or unsupported Git repository URL: ${params.repoUrl}`)
  }
  const remoteKey = params.remoteKey || normalized
  const requestedBase = params.baseRef?.trim() || ''

  // 1. Check existing registered projects on this machine first (never modifies working tree).
  for (const project of params.projects) {
    const remote = await readProjectGitRemote(project.path)
    if (remote && remote.key === remoteKey) {
      await runGit(['-C', project.path, 'fetch', '--prune', 'origin'], {
        timeoutMs: GIT_TIMEOUT_MS,
      }).catch(() => {})
      const resolved = await resolveBaseSha(project.path, requestedBase)
      return {
        repoPath: project.path,
        repoUrl: remote.url,
        remoteKey,
        baseRef: resolved.ref,
        baseSha: resolved.sha,
        cloned: false,
        canPush: true,
      }
    }
  }

  // 2. Managed per-host repo pool (`~/.kettu/repo-pool/<safeKey>`) keeps a single shared clone.
  const poolRoot = path.join(params.homeDir, '.kettu', 'repo-pool')
  const poolPath = path.join(poolRoot, safePoolDirName(remoteKey))
  const inflightKey = `${poolPath}\0${requestedBase}`
  const existingTask = inflightFleetPrepares.get(inflightKey)
  if (existingTask) return existingTask

  const task = (async (): Promise<BotPrepareFleetRepoResult> => {
    let cloned = false
    if (await exists(path.join(poolPath, '.git', 'HEAD'))) {
      await runGit(['-C', poolPath, 'fetch', '--prune', 'origin'], {
        timeoutMs: GIT_CLONE_TIMEOUT_MS,
      }).catch((error) => {
        throw formatGitCloneError(params.repoUrl, error)
      })
    } else {
      await mkdir(poolRoot, { recursive: true })
      await clonePoolRepo(params.repoUrl, poolPath)
      cloned = true
    }
    const resolved = await resolveBaseSha(poolPath, requestedBase)
    return {
      repoPath: poolPath,
      repoUrl: params.repoUrl,
      remoteKey,
      baseRef: resolved.ref,
      baseSha: resolved.sha,
      cloned,
      canPush: true,
    }
  })()

  inflightFleetPrepares.set(inflightKey, task)
  try {
    return await task
  } finally {
    if (inflightFleetPrepares.get(inflightKey) === task) {
      inflightFleetPrepares.delete(inflightKey)
    }
  }
}

/**
 * Pushes a fleet worktree's current progress to an isolated `origin` branch, or fetches a sibling
 * device's branch into this worktree's repository so concurrent feature work stays in sync.
 */
export async function syncLocalFleetBranch(params: {
  workDir: string
  mode: 'push' | 'fetch'
  remoteBranch?: string
  commitMessage?: string
}): Promise<BotSyncFleetBranchResult> {
  if (params.mode === 'fetch') {
    const branch = params.remoteBranch?.trim()
    if (!branch || branch.startsWith('-')) {
      throw new Error('fetch requires a valid remoteBranch name.')
    }
    await runGit(['-C', params.workDir, 'fetch', 'origin', branch])
    const sha = await runGit(['-C', params.workDir, 'rev-parse', '--verify', `origin/${branch}`], {
      timeoutMs: GIT_FAST_TIMEOUT_MS,
    }).catch(() => null)
    return { branch, sha, changed: Boolean(sha), summary: null }
  }

  // Push mode: optionally commit dirty worktree changes, then push to a non-protected branch.
  const status = await runGit(['-C', params.workDir, 'status', '--porcelain'], {
    timeoutMs: GIT_FAST_TIMEOUT_MS,
  })
  let changed = false
  if (status.length > 0 && params.commitMessage?.trim()) {
    await runGit(['-C', params.workDir, 'add', '-A'])
    await runGit(['-C', params.workDir, 'commit', '-m', params.commitMessage.trim()])
    changed = true
  }
  const currentBranch = await runGit(['-C', params.workDir, 'rev-parse', '--abbrev-ref', 'HEAD'], {
    timeoutMs: GIT_FAST_TIMEOUT_MS,
  }).catch(() => 'HEAD')
  const targetBranch = params.remoteBranch?.trim() || currentBranch
  if (!targetBranch || targetBranch.startsWith('-') || PROTECTED_BRANCHES.has(targetBranch)) {
    throw new Error(`Refusing to auto-push fleet work to protected or detached branch "${targetBranch}".`)
  }
  const sha = await runGit(['-C', params.workDir, 'rev-parse', 'HEAD'], {
    timeoutMs: GIT_FAST_TIMEOUT_MS,
  })
  await runGit(['-C', params.workDir, 'push', 'origin', `HEAD:refs/heads/${targetBranch}`])
  const summary = await runGit(['-C', params.workDir, 'show', '--stat', '--oneline', '-1', sha], {
    timeoutMs: GIT_FAST_TIMEOUT_MS,
  }).catch(() => null)
  return { branch: targetBranch, sha, changed: changed || Boolean(sha), summary }
}

export interface FleetTaskInput {
  title: string
  prompt: string
  featureKey?: string
  scopePaths?: string[]
  preferredHostKey?: string
}

export interface FleetTaskAssignment {
  task: FleetTaskInput
  hostKey: string
  hostId: string | null
  hostName: string
  agentId: AgentId
  model: string | null
  effort: string | null
}

function resolveHostConfig(
  lbSettings: BotLoadBalancingSettings,
  hostKey: string,
): BotLoadBalancingHostConfig {
  return (
    lbSettings.hosts[hostKey] ?? {
      enabled: true,
      agentId: null,
      model: null,
      effort: null,
      maxConcurrent: null,
    }
  )
}

function resolveAgentForTarget(
  target: BotHostTarget,
  preferredAgentId: AgentId | null,
  fallbackAgentId: AgentId,
): AgentId | null {
  const readyAgents = target.agents.filter((a) => a.ready)
  if (readyAgents.length === 0) {
    // Allow fallback when targets come from simplified unit tests without agent lists.
    return target.agents.length === 0 ? (preferredAgentId ?? fallbackAgentId) : null
  }
  if (preferredAgentId) {
    if (readyAgents.some((a) => a.id === preferredAgentId)) return preferredAgentId
    const prefHarness = harnessOf(preferredAgentId)
    const samePrefHarness = readyAgents.find((a) => harnessOf(a.id) === prefHarness)
    if (samePrefHarness) return samePrefHarness.id
  }
  if (readyAgents.some((a) => a.id === fallbackAgentId)) {
    return fallbackAgentId
  }
  // Match same harness across multi-account instances (e.g. antigravity~tony -> antigravity).
  const fallbackHarness = harnessOf(fallbackAgentId)
  const sameFallbackHarness = readyAgents.find((a) => harnessOf(a.id) === fallbackHarness)
  if (sameFallbackHarness) return sameFallbackHarness.id
  return readyAgents[0]!.id
}

/**
 * Resolves a harness-compatible model and effort for `effectiveAgent` so a Bot's default model
 * (e.g. `gemini-4-neon` on Antigravity) is never leaked onto a different harness (e.g. Claude Code).
 */
function resolveModelAndEffort(
  cfg: BotLoadBalancingHostConfig,
  effectiveAgent: AgentId,
  defaultAgentId: AgentId,
  defaultModel: string | null,
  defaultEffort: string | null,
): { model: string | null; effort: string | null } {
  const effectiveHarness = harnessOf(effectiveAgent)
  const cfgMatchesHarness = !cfg.agentId || harnessOf(cfg.agentId) === effectiveHarness
  const sameHarnessAsDefault = effectiveHarness === harnessOf(defaultAgentId)
  const model =
    cfgMatchesHarness && cfg.model
      ? cfg.model
      : sameHarnessAsDefault && (!cfg.agentId || harnessOf(cfg.agentId) === harnessOf(defaultAgentId))
        ? defaultModel
        : null
  const effort =
    cfgMatchesHarness && cfg.effort !== undefined && cfg.effort !== null
      ? cfg.effort
      : sameHarnessAsDefault && (!cfg.agentId || harnessOf(cfg.agentId) === harnessOf(defaultAgentId))
        ? defaultEffort
        : null
  return { model, effort }
}

/**
 * Builds the candidate host list shown on the interactive Bot Fleet Approval Card.
 * Reflects each device's live load, local repo presence, and configured Agent/Model override.
 */
export function buildFleetCandidates(params: {
  targets: readonly BotHostTarget[]
  lbSettings: BotLoadBalancingSettings | undefined
  remoteKey: string
  defaultAgentId: AgentId
  defaultModel: string | null
  preferredHostKeys?: readonly string[]
}): BotFleetHostCandidate[] {
  const lb = normalizeBotLoadBalancing(params.lbSettings)
  const preferredSet =
    params.preferredHostKeys && params.preferredHostKeys.length > 0
      ? new Set(params.preferredHostKeys.map((k) => fleetHostKey(k === BOT_LOCAL_HOST_KEY ? null : k)))
      : null

  return params.targets.map((target) => {
    const hostKey = fleetHostKey(target.hostId)
    const cfg = resolveHostConfig(lb, hostKey)
    const resolvedAgent = resolveAgentForTarget(target, cfg.agentId, params.defaultAgentId)
    const effectiveAgent = resolvedAgent ?? cfg.agentId ?? params.defaultAgentId
    const { model: effectiveModel } = resolveModelAndEffort(
      cfg,
      effectiveAgent,
      params.defaultAgentId,
      params.defaultModel,
      null,
    )
    const hasLocalRepo = target.projects.some((p) => p.gitRemoteKey === params.remoteKey)
    const enabledByPrefs = preferredSet ? preferredSet.has(hostKey) : cfg.enabled
    return {
      hostKey,
      hostId: target.hostId,
      hostName: target.name,
      platform: target.platform,
      online: target.online,
      agentId: effectiveAgent,
      model: effectiveModel,
      workingSessions: target.load?.workingSessions ?? 0,
      hasLocalRepo,
      defaultSelected: target.online && enabledByPrefs && resolvedAgent !== null,
    }
  })
}

/**
 * Load-balances a batch of parallel worktree tasks across the user-approved device pool (A/B/C/D/E),
 * applying each device's configured Agent & Model and spreading tasks by live concurrency load.
 */
export function assignFleetTasks(params: {
  targets: readonly BotHostTarget[]
  approvedHostKeys: ReadonlySet<string>
  lbSettings: BotLoadBalancingSettings | undefined
  remoteKey: string
  tasks: readonly FleetTaskInput[]
  defaultAgentId: AgentId
  defaultModel: string | null
  defaultEffort?: string | null
  globalMaxConcurrent: number | null
}): FleetTaskAssignment[] {
  const lb = normalizeBotLoadBalancing(params.lbSettings)
  const eligible = params.targets
    .map((target) => {
      const hostKey = fleetHostKey(target.hostId)
      if (!target.online || !params.approvedHostKeys.has(hostKey)) return null
      const cfg = resolveHostConfig(lb, hostKey)
      const agentId = resolveAgentForTarget(target, cfg.agentId, params.defaultAgentId)
      if (!agentId) return null
      const { model, effort } = resolveModelAndEffort(
        cfg,
        agentId,
        params.defaultAgentId,
        params.defaultModel,
        params.defaultEffort ?? null,
      )
      const capacity = cfg.maxConcurrent ?? params.globalMaxConcurrent ?? 4
      const hasLocalRepo = target.projects.some((p) => p.gitRemoteKey === params.remoteKey)
      return {
        target,
        hostKey,
        agentId,
        model,
        effort,
        capacity: Math.max(1, capacity),
        workingSessions: target.load?.workingSessions ?? 0,
        cpuPct: target.load?.cpuPct ?? 0,
        memPct: target.load?.memPct ?? 0,
        hasLocalRepo,
        assigned: 0,
      }
    })
    .filter((item): item is NonNullable<typeof item> => item !== null)

  if (eligible.length === 0) {
    throw new Error('No online, ready devices were selected for fleet load balancing.')
  }

  const scoreOf = (node: (typeof eligible)[number]): number => {
    const loadRatio = (node.workingSessions + node.assigned) / node.capacity
    const cpuPenalty = node.cpuPct * 0.005
    const memPenalty = node.memPct * 0.002
    // Small preference for a host that already has the repository cached locally.
    const localBonus = node.hasLocalRepo && node.assigned === 0 ? -0.15 : 0
    return loadRatio + cpuPenalty + memPenalty + localBonus
  }

  return params.tasks.map((task) => {
    let picked: (typeof eligible)[number]
    if (task.preferredHostKey) {
      const normalizedPref = fleetHostKey(
        task.preferredHostKey === BOT_LOCAL_HOST_KEY ? null : task.preferredHostKey,
      )
      picked =
        eligible.find((node) => node.hostKey === normalizedPref) ??
        [...eligible].sort((a, b) => scoreOf(a) - scoreOf(b))[0]!
    } else {
      picked = [...eligible].sort((a, b) => scoreOf(a) - scoreOf(b))[0]!
    }
    picked.assigned++
    return {
      task,
      hostKey: picked.hostKey,
      hostId: picked.target.hostId,
      hostName: picked.target.name,
      agentId: picked.agentId,
      model: picked.model,
      effort: picked.effort,
    }
  })
}
