import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentId } from '@shared/agents'
import type { AntigravityAccountInfo } from '@shared/antigravity-accounts'
import {
  AntigravityFailoverStore,
  isAntigravityQuotaError,
  isAntigravityTransientNotFoundError,
  orderAntigravityAccounts,
} from './antigravity-failover'

const dirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-failover-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true })
  }
})

function fakeAccount(
  agentId: AgentId | null,
  quota: { gemini4?: number | null; claude?: number | null } = {},
): AntigravityAccountInfo {
  return {
    id: agentId ?? 't3:unsynced',
    agentId,
    name: agentId ?? 'unsynced',
    alias: agentId ? (agentId.split('~')[1] ?? 'default') : 'unsynced',
    email: null,
    tier: null,
    source: agentId ? 't3' : 't3',
    configDir: null,
    isolated: true,
    registered: agentId !== null,
    active: false,
    quotaUpdatedAt: null,
    familyQuota: {
      gemini4: quota.gemini4 ?? null,
      geminiFlash: null,
      claude: quota.claude ?? null,
      gpt: null,
    },
    models: [],
  }
}

describe('isAntigravityQuotaError', () => {
  it('recognizes HTTP 429, RESOURCE_EXHAUSTED, quota, capacity and Chinese quota messages', () => {
    expect(isAntigravityQuotaError('Request failed with status 429')).toBe(true)
    expect(isAntigravityQuotaError('RESOURCE_EXHAUSTED: model quota exceeded')).toBe(true)
    expect(isAntigravityQuotaError('Rate limit reached, try again later')).toBe(true)
    expect(isAntigravityQuotaError('Model capacity exhausted')).toBe(true)
    expect(isAntigravityQuotaError('账户配额已耗尽，请切换账户')).toBe(true)
  })

  it('ignores cancellations, missing binaries and unrelated errors', () => {
    expect(isAntigravityQuotaError('Turn cancelled by user')).toBe(false)
    expect(isAntigravityQuotaError('Request aborted')).toBe(false)
    expect(isAntigravityQuotaError('spawn agy ENOENT')).toBe(false)
    expect(isAntigravityQuotaError('Syntax error in prompt')).toBe(false)
    expect(isAntigravityQuotaError('')).toBe(false)
  })
})

describe('isAntigravityTransientNotFoundError', () => {
  it('recognizes Google Antigravity upstream transient 404 entity-not-found messages', () => {
    expect(
      isAntigravityTransientNotFoundError('NOT_FOUND (code 404): Requested entity was not found.'),
    ).toBe(true)
    expect(
      isAntigravityTransientNotFoundError(
        'agent executor error: generating and executing: transport error (NotFound, HTTP 404): Requested entity was not found.: NOT_FOUND (code 404): Requested entity was not found.',
      ),
    ).toBe(true)
    expect(
      isAntigravityTransientNotFoundError(
        'transport error (NotFound, HTTP 404): Requested entity was not found.',
      ),
    ).toBe(true)
  })

  it('ignores non-Google 404s, local missing files, cancellations, and quota errors', () => {
    expect(isAntigravityTransientNotFoundError('HTTP 404 Not Found')).toBe(false)
    expect(isAntigravityTransientNotFoundError('RESOURCE_NOT_FOUND: session missing')).toBe(false)
    expect(isAntigravityTransientNotFoundError('ENOENT: no such file or directory')).toBe(false)
    expect(isAntigravityTransientNotFoundError('Request cancelled')).toBe(false)
    expect(isAntigravityTransientNotFoundError('RESOURCE_EXHAUSTED (429)')).toBe(false)
    expect(isAntigravityTransientNotFoundError('')).toBe(false)
  })
})

describe('orderAntigravityAccounts', () => {
  it('places custom-ordered registered accounts first, then remaining registered, then unregistered', () => {
    const accounts = [
      fakeAccount('antigravity'),
      fakeAccount('antigravity~a' as AgentId),
      fakeAccount('antigravity~b' as AgentId),
      fakeAccount(null),
      fakeAccount('antigravity~c' as AgentId),
    ]
    const ordered = orderAntigravityAccounts(accounts, [
      'antigravity~c' as AgentId,
      'antigravity~a' as AgentId,
    ])
    expect(ordered.map((a) => a.agentId)).toEqual([
      'antigravity~c',
      'antigravity~a',
      'antigravity',
      'antigravity~b',
      null,
    ])
  })
})

describe('AntigravityFailoverStore', () => {
  it('persists enabled flag and custom priority order across reloads', async () => {
    const dir = await makeTempDir()
    const store = new AntigravityFailoverStore(dir)
    expect(await store.load()).toEqual({ enabled: true, order: [] })

    const saved = await store.save({
      enabled: false,
      order: [
        'antigravity~tony' as AgentId,
        'antigravity~elliot' as AgentId,
        'antigravity~tony' as AgentId, // deduped
        'claude-code' as AgentId, // non-antigravity filtered out
      ],
    })
    expect(saved).toEqual({
      enabled: false,
      order: ['antigravity~tony', 'antigravity~elliot'],
    })

    const reloaded = new AntigravityFailoverStore(dir)
    expect(await reloaded.load()).toEqual(saved)
  })

  it('picks next account by custom order, skips tried/cooldown/zero-quota accounts', async () => {
    const dir = await makeTempDir()
    let now = 1_000_000
    const store = new AntigravityFailoverStore(dir, { cooldownMs: 60_000, now: () => now })
    await store.save({
      enabled: true,
      order: [
        'antigravity~a' as AgentId,
        'antigravity~b' as AgentId,
        'antigravity~c' as AgentId,
        'antigravity~d' as AgentId,
      ],
    })

    const registered: AgentId[] = [
      'antigravity~a' as AgentId,
      'antigravity~b' as AgentId,
      'antigravity~c' as AgentId,
      'antigravity~d' as AgentId,
    ]
    const accounts = [
      fakeAccount('antigravity~a' as AgentId, { gemini4: 0 }),
      fakeAccount('antigravity~b' as AgentId, { gemini4: 0 }),
      fakeAccount('antigravity~c' as AgentId, { gemini4: 80 }),
      fakeAccount('antigravity~d' as AgentId, { gemini4: 50 }),
    ]

    // Account A exhausted -> skips B (known 0% Gemini quota) and picks C first!
    const first = store.pickNext({
      currentAgentId: 'antigravity~a' as AgentId,
      registeredAgentIds: registered,
      triedAgentIds: new Set(['antigravity~a' as AgentId]),
      accounts,
      model: 'gemini-4-neon',
    })
    expect(first).toBe('antigravity~c')

    // Mark C exhausted -> picks D next
    store.markExhausted('antigravity~c' as AgentId)
    const second = store.pickNext({
      currentAgentId: 'antigravity~c' as AgentId,
      registeredAgentIds: registered,
      triedAgentIds: new Set(['antigravity~a' as AgentId, 'antigravity~c' as AgentId]),
      accounts,
      model: 'gemini-4-neon',
    })
    expect(second).toBe('antigravity~d')

    // Mark D and B exhausted -> returns null (no loop)
    store.markExhausted('antigravity~d' as AgentId)
    store.markExhausted('antigravity~b' as AgentId)
    const third = store.pickNext({
      currentAgentId: 'antigravity~d' as AgentId,
      registeredAgentIds: registered,
      triedAgentIds: new Set([
        'antigravity~a' as AgentId,
        'antigravity~c' as AgentId,
        'antigravity~d' as AgentId,
      ]),
      accounts,
      model: 'gemini-4-neon',
    })
    expect(third).toBeNull()

    // After cooldown expires, B/C/D become eligible again.
    now += 61_000
    const afterCooldown = store.pickNext({
      currentAgentId: 'antigravity~a' as AgentId,
      registeredAgentIds: registered,
      triedAgentIds: new Set(['antigravity~a' as AgentId]),
      accounts,
      model: 'gemini-4-neon',
    })
    expect(afterCooldown).toBe('antigravity~c')
  })
})
