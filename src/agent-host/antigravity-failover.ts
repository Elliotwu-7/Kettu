// Persistent Google Antigravity auto-failover configuration, custom account priority ordering,
// quota-exhaustion detection, and cooldown-aware candidate selection.

import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { harnessOf, type AgentId } from '@shared/agents'
import type {
  AntigravityAccountInfo,
  AntigravityFailoverSettings,
  AntigravityModelFamily,
} from '@shared/antigravity-accounts'
import { classifyAntigravityModelFamily } from './antigravity-accounts'

const FAILOVER_FILE = 'antigravity-failover.json'
/** Default cooldown applied to an account after hitting quota / rate-limit exhaustion. */
export const DEFAULT_FAILOVER_COOLDOWN_MS = 10 * 60_000

const DEFAULT_SETTINGS: AntigravityFailoverSettings = {
  enabled: true,
  order: [],
}

const QUOTA_PATTERNS: readonly RegExp[] = [
  /\b429\b/i,
  /\bresource[_\s-]?exhausted\b/i,
  /\btoo\s+many\s+requests\b/i,
  /\bquota\b/i,
  /\brate[\s-]?limit(?:ed|s)?\b/i,
  /\busage\s+limit\b/i,
  /\blimit\s+reached\b/i,
  /\blimit\s+exceeded\b/i,
  /\bout\s+of\s+credits?\b/i,
  /\binsufficient\s+(?:quota|credits?|balance)\b/i,
  /\bexhausted\b/i,
  /\bcapacity\b/i,
  /\boverloaded\b/i,
  /\bmodel\s+capacity\b/i,
  /\btry\s+again\s+later\b/i,
  /配额|额度|限额|限流|已耗尽|次数已达上限/,
]

const NON_QUOTA_PATTERNS: readonly RegExp[] = [
  /\bcancell?ed\b/i,
  /\baborted\b/i,
  /\benoent\b/i,
  /\binvalid\s+params?\b/i,
]

const TRANSIENT_NOT_FOUND_PATTERNS: readonly RegExp[] = [
  /\bNOT_FOUND\s*\(\s*code\s*404\s*\)\s*:\s*Requested entity was not found\b/i,
  /\btransport error\s*\(\s*NotFound\s*,\s*HTTP\s*404\s*\)\s*:\s*Requested entity was not found\b/i,
  /\b(?:HTTP\s*404|code\s*404|NOT_FOUND)\b[\s\S]{0,80}\bRequested entity was not found\b/i,
]

/**
 * Returns true when an Antigravity turn/connection error message indicates quota exhaustion,
 * rate limiting, or model capacity exhaustion where switching accounts can recover the turn.
 */
export function isAntigravityQuotaError(message: string | null | undefined): boolean {
  if (!message) return false
  const text = message.trim()
  if (!text) return false
  if (NON_QUOTA_PATTERNS.some((re) => re.test(text))) return false
  return QUOTA_PATTERNS.some((re) => re.test(text))
}

/**
 * Returns true when an Antigravity turn error matches Google Cloud Code Assist's transient
 * upstream HTTP 404 (`NOT_FOUND (code 404): Requested entity was not found.`), which agy_cli
 * treats as non-retryable even though retrying in the same session recovers cleanly.
 */
export function isAntigravityTransientNotFoundError(message: string | null | undefined): boolean {
  if (!message) return false
  const text = message.trim()
  if (!text) return false
  if (NON_QUOTA_PATTERNS.some((re) => re.test(text))) return false
  return TRANSIENT_NOT_FOUND_PATTERNS.some((re) => re.test(text))
}

/** Sanitizes and deduplicates an Antigravity priority order list. */
export function normalizeAntigravityOrder(raw: readonly unknown[]): AgentId[] {
  const out: AgentId[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const id = item.trim() as AgentId
    if (!id || seen.has(id)) continue
    if (harnessOf(id) !== 'antigravity') continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/**
 * Sorts Antigravity accounts by the user's custom priority `order`:
 * 1. Registered accounts listed in `order`, in exact user order.
 * 2. Remaining registered accounts in their original order.
 * 3. Unregistered discovered accounts (e.g. unsynced T3 homes) in their original order.
 */
export function orderAntigravityAccounts<T extends { agentId: AgentId | null }>(
  accounts: readonly T[],
  order: readonly AgentId[],
): T[] {
  const rank = new Map<string, number>()
  order.forEach((id, index) => rank.set(id, index))
  return [...accounts].sort((a, b) => {
    const aReg = a.agentId !== null
    const bReg = b.agentId !== null
    if (aReg !== bReg) return aReg ? -1 : 1
    if (!aReg || !bReg) return 0
    const ra = rank.get(a.agentId!)
    const rb = rank.get(b.agentId!)
    if (ra !== undefined && rb !== undefined) return ra - rb
    if (ra !== undefined) return -1
    if (rb !== undefined) return 1
    return 0
  })
}

function familyRemaining(
  account: AntigravityAccountInfo,
  family: AntigravityModelFamily | null,
): number | null {
  if (family === 'gemini4') return account.familyQuota.gemini4
  if (family === 'geminiFlash') return account.familyQuota.geminiFlash
  if (family === 'claude') return account.familyQuota.claude
  if (family === 'gpt') return account.familyQuota.gpt
  const vals = [
    account.familyQuota.gemini4,
    account.familyQuota.claude,
    account.familyQuota.geminiFlash,
    account.familyQuota.gpt,
  ].filter((v): v is number => v !== null)
  return vals.length > 0 ? Math.max(...vals) : null
}

async function replaceFileSafe(tmpPath: string, dstPath: string): Promise<void> {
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

export class AntigravityFailoverStore {
  private readonly filePath: string
  private readonly cooldownMs: number
  private readonly now: () => number
  private settings: AntigravityFailoverSettings = { ...DEFAULT_SETTINGS }
  private loaded = false
  private readonly cooldownUntil = new Map<AgentId, number>()

  constructor(userDataPath: string, opts?: { cooldownMs?: number; now?: () => number }) {
    this.filePath = path.join(userDataPath, FAILOVER_FILE)
    this.cooldownMs = opts?.cooldownMs ?? DEFAULT_FAILOVER_COOLDOWN_MS
    this.now = opts?.now ?? Date.now
  }

  /** Loads persisted settings from disk once (safe to call repeatedly). */
  async load(): Promise<AntigravityFailoverSettings> {
    if (this.loaded) return this.current()
    this.loaded = true
    try {
      const raw = JSON.parse(await readFile(this.filePath, 'utf8')) as {
        enabled?: unknown
        order?: unknown
      }
      this.settings = {
        enabled: typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_SETTINGS.enabled,
        order: Array.isArray(raw.order) ? normalizeAntigravityOrder(raw.order) : [],
      }
    } catch {
      this.settings = { ...DEFAULT_SETTINGS }
    }
    return this.current()
  }

  /** Synchronous snapshot of current failover settings. */
  current(): AntigravityFailoverSettings {
    return {
      enabled: this.settings.enabled,
      order: [...this.settings.order],
    }
  }

  enabled(): boolean {
    return this.settings.enabled
  }

  /** Updates and persists failover settings. */
  async save(input: Partial<AntigravityFailoverSettings>): Promise<AntigravityFailoverSettings> {
    await this.load()
    const next: AntigravityFailoverSettings = {
      enabled: typeof input.enabled === 'boolean' ? input.enabled : this.settings.enabled,
      order:
        input.order !== undefined
          ? normalizeAntigravityOrder(input.order)
          : [...this.settings.order],
    }
    this.settings = next
    await mkdir(path.dirname(this.filePath), { recursive: true })
    const tmp = `${this.filePath}.tmp.${process.pid}.${Date.now()}`
    await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    await replaceFileSafe(tmp, this.filePath)
    return this.current()
  }

  /** Marks an account temporarily exhausted so automatic failover skips it during cooldown. */
  markExhausted(agentId: AgentId): void {
    this.cooldownUntil.set(agentId, this.now() + this.cooldownMs)
  }

  /** Clears any exhaustion cooldown (e.g. after a successful turn or manual user selection). */
  clearExhausted(agentId: AgentId): void {
    this.cooldownUntil.delete(agentId)
  }

  isCoolingDown(agentId: AgentId): boolean {
    const until = this.cooldownUntil.get(agentId)
    if (until === undefined) return false
    if (this.now() >= until) {
      this.cooldownUntil.delete(agentId)
      return false
    }
    return true
  }

  /**
   * Selects the highest-priority Antigravity account to fail over to next.
   * Respects the user's custom `order`, skips `currentAgentId` and already-`triedAgentIds`,
   * skips cooled-down accounts, and prefers accounts with non-zero known quota for `model`.
   */
  pickNext(params: {
    currentAgentId: AgentId
    registeredAgentIds: readonly AgentId[]
    triedAgentIds: ReadonlySet<AgentId>
    accounts?: readonly AntigravityAccountInfo[]
    model?: string | null
  }): AgentId | null {
    const eligibleSet = new Set(
      params.registeredAgentIds.filter((id) => harnessOf(id) === 'antigravity'),
    )
    const ordered: AgentId[] = []
    const seen = new Set<string>()
    for (const id of this.settings.order) {
      if (eligibleSet.has(id) && !seen.has(id)) {
        seen.add(id)
        ordered.push(id)
      }
    }
    for (const id of params.registeredAgentIds) {
      if (eligibleSet.has(id) && !seen.has(id)) {
        seen.add(id)
        ordered.push(id)
      }
    }

    const candidates = ordered.filter(
      (id) =>
        id !== params.currentAgentId && !params.triedAgentIds.has(id) && !this.isCoolingDown(id),
    )
    if (candidates.length === 0) return null

    const byId = new Map<AgentId, AntigravityAccountInfo>()
    for (const acc of params.accounts ?? []) {
      if (acc.agentId) byId.set(acc.agentId, acc)
    }
    const family = params.model ? classifyAntigravityModelFamily(params.model) : null
    const preferred = candidates.find((id) => {
      const info = byId.get(id)
      if (!info) return true
      const rem = familyRemaining(info, family)
      return rem === null || rem > 0
    })
    return preferred ?? candidates[0] ?? null
  }
}
