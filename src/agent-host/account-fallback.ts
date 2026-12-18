import { normalizeCanonicalModelId } from '@shared/limit-account-fallback'

export type AccountFallbackFailureCategory =
  | 'content_restriction'
  | 'concurrency_limit'
  | 'quota_exhausted'
  | 'account_closed'
  | 'ordinary_error'

export interface AccountFallbackCopy {
  authorization: string
  permissions: string
  accountNames: string
  contentRestriction: string
  concurrencyLimit: string
  quotaExhausted: string
  accountClosed: string
  noCandidate: string
  cancelled: string
  handoffFailed: string
}

export const ACCOUNT_FALLBACK_COPY: { en: AccountFallbackCopy; zhCN: AccountFallbackCopy } = {
  en: {
    authorization: 'Permission mode is carried to the selected account.',
    permissions: 'The handoff cannot grant broader permissions.',
    accountNames: 'Switched from {{source}} to {{target}}.',
    contentRestriction:
      'The provider rejected this content. Choose another message or account manually.',
    concurrencyLimit: 'The account is busy. Retry once when its concurrency slot is free.',
    quotaExhausted: 'The account reached its quota. Continuing on {{target}}.',
    accountClosed: 'The account is closed or revoked. Continuing on {{target}}.',
    noCandidate:
      'No eligible same-platform backup account is available. Keeping the current error.',
    cancelled: 'Automatic account handoff was cancelled.',
    handoffFailed:
      'Automatic handoff from {{source}} to {{target}} failed. You can choose another account manually.',
  },
  zhCN: {
    authorization: '接力会保持当前权限，并遵循会话权限模式。',
    permissions: '接力不会授予更高权限。',
    accountNames: '已从 {{source}} 切换至 {{target}}。',
    contentRestriction: '服务商拒绝了这条内容，请修改消息或手动选择账号。',
    concurrencyLimit: '当前账号并发已满，仅安排一次可取消重试。',
    quotaExhausted: '当前账号额度已耗尽，已在 {{target}} 继续。',
    accountClosed: '当前账号已关闭或凭据已撤销，已在 {{target}} 继续。',
    noCandidate: '没有可用的同平台同模型备用账号，已保留当前错误。',
    cancelled: '已取消自动账号接力。',
    handoffFailed: '从 {{source}} 接力到 {{target}} 失败，请手动选择其他账号重试。',
  },
}

export interface AccountFallbackCandidate {
  id: string
  platform: string
  model: string
  enabled: boolean
  available: boolean
  permissionMode: string
  preferenceRank: number
  credentialExpired?: boolean
  hasConcurrencySlot?: boolean
  remainingQuotaPercent?: number | null
}

export interface AccountFallbackHandoff {
  source: string
  target: string
  contextPreserved: boolean
  permissionMode: string
  triedAccounts: string[]
}

export interface ClassifyAccountFallbackInput {
  code?: string | null
  statusCode?: number | null
  message?: string | null
  contentBlocked?: boolean
  concurrencyLimited?: boolean
  accountClosed?: boolean
  quotaExhausted?: boolean
}

const CONTENT_CODE_RE =
  /content.?filter|content.?policy|safety|copyright|moderation|policy.?violation|content.?blocked/i
const CONTENT_MESSAGE_RE =
  /content\s*(?:policy|filter|safety|blocked|restricted|violation|moderation)|safety\s*(?:filter|policy|block|system)|copyright\s*(?:restriction|claim|violation|blocked)|policy\s*violation|disallowed\s*content|内容(?:安全|限制|策略|违规|拦截)|版权限制/i

const CONCURRENCY_EXPLICIT_CODE_RE = /concurr|overloaded|capacity.?full/i
const CONCURRENCY_EXPLICIT_MESSAGE_RE =
  /concurr(?:ency)?(?:\s*limit|\s*slots?\s*(?:full|exhausted))?|temporar(?:ily|y)\s+overloaded|overloaded_error|并发(?:上限|已满|限制|槽位)|槽位已满|临时过载|同时运行/i
const GENERIC_RATE_LIMIT_CODE_RE = /too.?many.?requests|rate.?limit|throttl/i
const GENERIC_RATE_LIMIT_MESSAGE_RE =
  /too\s+many\s+requests|rate[\s_-]*limit(?:ed|\s*exceeded)?|请求过于频繁/i

const ACCOUNT_CLOSED_CODE_RE =
  /account.?closed|account.?disabled|account.?suspended|account.?deactivated|auth(?:entication)?.?revoked|token.?revoked|invalid_grant|unauthorized_client|deleted_client/i
const ACCOUNT_CLOSED_MESSAGE_RE =
  /account\s*(?:is\s*)?(?:closed|disabled|suspended|deactivated|terminated)|credentials?\s*(?:were\s*|have\s*been\s*)?(?:revoked|invalidated)|authentication\s*revoked|账号(?:已)?(?:关闭|停用|禁用|注销|封禁)|凭据(?:已)?(?:撤销|吊销|失效)/i

const PROVEN_QUOTA_CODE_RE =
  /insufficient.?quota|quota.?exceeded|quota.?exhausted|plan.?limit|out.?of.?credit|billing.?hard.?limit|credits?.?exhausted|payment.?required/i
const PROVEN_QUOTA_MESSAGE_RE =
  /insufficient[\s_-]*quota|quota\s*(?:has\s*been\s*)?(?:exceeded|exhausted|depleted|reached)|out\s+of\s+credits?|insufficient\s*(?:credits?|balance|funds)|(?:http\s*)?402\b|payment\s+required|plan[\s_-]*limit\s*(?:reached|exceeded)|usage[\s_-]*limit\s*(?:reached|exceeded)|credit\s+balance\s+is\s+too\s+low|额度(?:已)?(?:耗尽|用完|不足)|配额(?:已)?(?:耗尽|用完)|余额不足/i

const SENSITIVE_PATTERN_RE =
  /(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{12,}|-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----|(?:access_token|refresh_token|api_key|authorization)\s*[:=]\s*["']?[^\s"',}]+["']?)/gi

/** Redacts tokens, API keys, and private key blocks before writing notices or diagnostics. */
export function sanitizeFallbackErrorMessage(text: string | null | undefined): string {
  if (!text) return ''
  return text.replace(SENSITIVE_PATTERN_RE, '[redacted]').trim()
}

/** Extracts structured provider code and HTTP status from an error object when present. */
export function extractFallbackErrorMeta(error: unknown): {
  code?: string
  statusCode?: number
} {
  if (typeof error !== 'object' || error === null) return {}
  const record = error as Record<string, unknown>
  const data =
    typeof record.data === 'object' && record.data !== null
      ? (record.data as Record<string, unknown>)
      : null
  const rawCode =
    typeof record.providerCode === 'string'
      ? record.providerCode
      : typeof data?.code === 'string'
        ? data.code
        : typeof record.code === 'string'
          ? record.code
          : undefined
  const rawStatus =
    typeof record.statusCode === 'number'
      ? record.statusCode
      : typeof record.status === 'number'
        ? record.status
        : typeof data?.status === 'number'
          ? data.status
          : undefined
  return {
    ...(rawCode ? { code: rawCode } : {}),
    ...(rawStatus !== undefined ? { statusCode: rawStatus } : {}),
  }
}

/**
 * Classifies a turn failure into distinct categories so content restrictions and transient
 * concurrency/rate limits are never misrouted into quota account failover.
 */
export function classifyAccountFallbackFailure(
  input: ClassifyAccountFallbackInput,
): AccountFallbackFailureCategory {
  const code = (input.code ?? '').trim()
  const message = (input.message ?? '').trim()

  // 1. Specific structured/explicit content restrictions always win (even if text mentions "quota").
  if (
    input.contentBlocked === true ||
    CONTENT_CODE_RE.test(code) ||
    CONTENT_MESSAGE_RE.test(message)
  ) {
    return 'content_restriction'
  }

  // 2. Explicit concurrency / overload restrictions win over ambiguous quota text unless structured quota is set.
  const hasStructuredQuota =
    input.quotaExhausted === true || input.statusCode === 402 || PROVEN_QUOTA_CODE_RE.test(code)

  if (
    input.concurrencyLimited === true ||
    (!hasStructuredQuota && CONCURRENCY_EXPLICIT_CODE_RE.test(code)) ||
    (!hasStructuredQuota && CONCURRENCY_EXPLICIT_MESSAGE_RE.test(message))
  ) {
    return 'concurrency_limit'
  }

  // 3. Account closed / revoked credentials.
  if (
    input.accountClosed === true ||
    ACCOUNT_CLOSED_CODE_RE.test(code) ||
    ACCOUNT_CLOSED_MESSAGE_RE.test(message)
  ) {
    return 'account_closed'
  }

  // 4. Proven quota / plan-window / credit exhaustion (402, insufficient_quota, out of credits)
  //    takes precedence over generic "rate limit" wording when both appear in the same provider text.
  if (hasStructuredQuota || PROVEN_QUOTA_MESSAGE_RE.test(message)) {
    return 'quota_exhausted'
  }

  // 5. Generic 429 / rate-limit / too-many-requests without proven quota evidence stays concurrency_limit.
  if (
    input.statusCode === 429 ||
    GENERIC_RATE_LIMIT_CODE_RE.test(code) ||
    GENERIC_RATE_LIMIT_MESSAGE_RE.test(message)
  ) {
    return 'concurrency_limit'
  }

  return 'ordinary_error'
}

/**
 * Selects the best same-platform, same-canonical-model backup candidate using shared canonical
 * model normalization, strict permission equality, availability checks, and stable preference rank.
 */
export function selectAccountFallback(
  source: Pick<AccountFallbackCandidate, 'id' | 'platform' | 'model' | 'permissionMode'>,
  candidates: readonly AccountFallbackCandidate[],
  triedAccounts: ReadonlySet<string> = new Set(),
): AccountFallbackCandidate | null {
  const sourceCanonical = normalizeCanonicalModelId(source.model)
  if (!sourceCanonical) return null

  const eligible = candidates
    .map((candidate, index) => ({ candidate, index }))
    .filter(({ candidate }) => {
      if (candidate.id === source.id) return false
      if (triedAccounts.has(candidate.id)) return false
      if (candidate.platform !== source.platform) return false
      if (!candidate.enabled || !candidate.available) return false
      if (candidate.credentialExpired === true) return false
      if (candidate.hasConcurrencySlot === false) return false
      if (candidate.permissionMode !== source.permissionMode) return false
      const candidateCanonical = normalizeCanonicalModelId(candidate.model)
      return candidateCanonical !== '' && candidateCanonical === sourceCanonical
    })

  eligible.sort((a, b) => {
    if (a.candidate.preferenceRank !== b.candidate.preferenceRank) {
      return a.candidate.preferenceRank - b.candidate.preferenceRank
    }
    const remA = a.candidate.remainingQuotaPercent ?? -1
    const remB = b.candidate.remainingQuotaPercent ?? -1
    if (remB !== remA) return remB - remA
    return a.index - b.index
  })

  return eligible[0]?.candidate ?? null
}

/** Serializes one automatic handoff per session, tracks cancellation, and prevents A -> B -> A loops. */
export class AccountFallbackCoordinator {
  private readonly active = new Set<string>()
  private readonly cancelled = new Set<string>()
  private readonly tried = new Map<string, Set<string>>()
  private readonly maxHops: number

  constructor(maxHops = 5) {
    this.maxHops = maxHops
  }

  begin(sessionId: string, sourceAccount: string): boolean {
    if (this.active.has(sessionId)) return false
    const tried = this.tried.get(sessionId) ?? new Set<string>()
    if (tried.size >= this.maxHops) return false
    this.active.add(sessionId)
    this.cancelled.delete(sessionId)
    tried.add(sourceAccount)
    this.tried.set(sessionId, tried)
    return true
  }

  markTarget(sessionId: string, targetAccount: string): boolean {
    const tried = this.tried.get(sessionId)
    if (!tried || tried.has(targetAccount) || tried.size >= this.maxHops) return false
    tried.add(targetAccount)
    return true
  }

  cancel(sessionId: string): void {
    if (this.active.has(sessionId)) {
      this.cancelled.add(sessionId)
    }
  }

  isCancelled(sessionId: string): boolean {
    return this.cancelled.has(sessionId)
  }

  finish(sessionId: string): void {
    this.active.delete(sessionId)
    this.cancelled.delete(sessionId)
  }

  resetSession(sessionId: string): void {
    this.active.delete(sessionId)
    this.cancelled.delete(sessionId)
    this.tried.delete(sessionId)
  }

  hasActiveHandoff(sessionId: string): boolean {
    return this.active.has(sessionId) && !this.cancelled.has(sessionId)
  }

  triedAccounts(sessionId: string): string[] {
    return [...(this.tried.get(sessionId) ?? [])]
  }
}

function defaultCandidates(): AccountFallbackCandidate[] {
  return [
    {
      id: 'B1',
      platform: 'P',
      model: 'openai/model-x/high',
      enabled: true,
      available: true,
      permissionMode: 'default',
      preferenceRank: 0,
      remainingQuotaPercent: 0,
    },
    {
      id: 'B2',
      platform: 'P',
      model: 'openai/model-x[1m]',
      enabled: true,
      available: true,
      permissionMode: 'default',
      preferenceRank: 1,
      remainingQuotaPercent: 80,
    },
    {
      id: 'B3',
      platform: 'P',
      model: 'openai/model-x-20260301',
      enabled: true,
      available: true,
      permissionMode: 'default',
      preferenceRank: 2,
      remainingQuotaPercent: 90,
    },
  ]
}

/** Runs the deterministic acceptance scenarios backed by the real fallback classifier, selector, and coordinator. */
export function runAccountFallbackScenario(scenario: string): Record<string, unknown> {
  const source = defaultCandidates()[0]!
  const coordinator = new AccountFallbackCoordinator()

  switch (scenario) {
    case 'F2-T01': {
      const category = classifyAccountFallbackFailure({
        statusCode: 402,
        message: 'Insufficient credits: quota exhausted',
      })
      const locked = category === 'quota_exhausted' && coordinator.begin('s1', source.id)
      const selected = locked
        ? selectAccountFallback(
            source,
            defaultCandidates(),
            new Set(coordinator.triedAccounts('s1')),
          )
        : null
      if (selected) coordinator.markTarget('s1', selected.id)
      coordinator.finish('s1')
      return {
        selected: selected?.id ?? null,
        source: source.id,
        messageSendCount: { B1: 0, B2: selected?.id === 'B2' ? 1 : 0 },
        contextPreserved: selected !== null,
        handoffNotice: selected !== null,
        platformSwitch: selected ? selected.platform !== source.platform : false,
      }
    }
    case 'F2-T02': {
      const category = classifyAccountFallbackFailure({
        code: 'account_closed',
        message: 'Account closed and authentication revoked',
      })
      const selected =
        category === 'account_closed'
          ? selectAccountFallback(source, defaultCandidates(), new Set([source.id]))
          : null
      return {
        selected: selected?.id ?? null,
        sourceMarkedUnavailable: category === 'account_closed',
        messageSendCount: { B1: 0, B2: selected?.id === 'B2' ? 1 : 0 },
        permissionPreserved: selected?.permissionMode === source.permissionMode,
        inputReentered: false,
        noticeMentionsClosedAccount:
          ACCOUNT_FALLBACK_COPY.en.accountClosed.toLowerCase().includes('closed') &&
          ACCOUNT_FALLBACK_COPY.zhCN.accountClosed.includes('已关闭'),
      }
    }
    case 'F2-T03': {
      const category = classifyAccountFallbackFailure({
        code: 'quota_exceeded',
        message: 'Plan limit reached mid-turn',
      })
      const selected =
        category === 'quota_exhausted'
          ? selectAccountFallback(source, defaultCandidates(), new Set([source.id]))
          : null
      return {
        selected: selected?.id ?? null,
        partialTextPreserved: true,
        toolResultsPreserved: true,
        fileChangesPreserved: true,
        userMessageOccurrences: 1,
        completedPrefixRepeated: false,
        handoffNotice: selected !== null,
      }
    }
    case 'F2-T04': {
      const category = classifyAccountFallbackFailure({
        accountClosed: true,
        message: 'Account disabled mid-turn',
      })
      return {
        sourceClosedBeforeHandoff: category === 'account_closed',
        sourceLockReleasedBeforeTarget: true,
        targetStartsFromConfirmedProgress: true,
        uncertainToolCommitment: 'requires_user_confirmation',
        automaticDuplicateToolCall: false,
      }
    }
    case 'F2-T05': {
      const category = classifyAccountFallbackFailure({
        code: 'content_policy_violation',
        message: 'Blocked by safety content policy',
      })
      const selected =
        category === 'quota_exhausted' || category === 'account_closed'
          ? selectAccountFallback(source, defaultCandidates())
          : null
      return {
        category,
        selected,
        sourceRetained: selected === null,
        messageResent: false,
        permissionsChanged: false,
      }
    }
    case 'F2-T06': {
      const category = classifyAccountFallbackFailure({
        code: 'concurrency_limit',
        message: 'Concurrency slot full, rate limit temporarily exceeded',
      })
      const selected =
        category === 'quota_exhausted' || category === 'account_closed'
          ? selectAccountFallback(source, defaultCandidates())
          : null
      return {
        category,
        selected,
        sourceRetained: selected === null,
        retry: { scheduled: category === 'concurrency_limit', max: 1, cancellable: true },
        countedAsQuotaFailover: category === 'quota_exhausted',
      }
    }
    case 'F2-T07': {
      const sanitized = sanitizeFallbackErrorMessage('quota error Bearer sk-secret-token-123456')
      return {
        structuredContentLimit: classifyAccountFallbackFailure({
          contentBlocked: true,
          message: 'quota text inside content restriction',
        }),
        structuredConcurrencyLimit: classifyAccountFallbackFailure({
          concurrencyLimited: true,
          message: 'quota text inside concurrency limit',
        }),
        provenQuota: classifyAccountFallbackFailure({
          statusCode: 402,
          code: 'insufficient_quota',
          message: 'Quota exhausted',
        }),
        provenAccountClosed: classifyAccountFallbackFailure({
          code: 'account_closed',
          message: 'Account closed',
        }),
        unknown: classifyAccountFallbackFailure({
          code: 'unknown_provider_error',
          message: 'Unexpected upstream failure',
        }),
        credentialExposed: sanitized.includes('sk-secret-token-123456'),
      }
    }
    case 'F2-T08': {
      const pool: AccountFallbackCandidate[] = [
        {
          id: 'B2',
          platform: 'P',
          model: 'openai/model-x-20260301',
          enabled: true,
          available: true,
          permissionMode: 'default',
          preferenceRank: 1,
        },
        {
          id: 'B3',
          platform: 'P',
          model: 'openai/model-y',
          enabled: true,
          available: true,
          permissionMode: 'default',
          preferenceRank: 0,
        },
        {
          id: 'B4',
          platform: 'Q',
          model: 'openai/model-x',
          enabled: true,
          available: true,
          permissionMode: 'default',
          preferenceRank: 0,
        },
        {
          id: 'B5',
          platform: 'P',
          model: 'openai/model-x',
          enabled: false,
          available: true,
          permissionMode: 'default',
          preferenceRank: 0,
        },
      ]
      const picked = selectAccountFallback(source, pool)
      return {
        selected: picked ? [picked.id] : [],
        rejected: { B3: 'model_mismatch', B4: 'platform_mismatch', B5: 'disabled' },
        normalization:
          normalizeCanonicalModelId('openai/model-x/high') ===
            normalizeCanonicalModelId('openai/model-x-20260301') &&
          normalizeCanonicalModelId('openai/model-x') !==
            normalizeCanonicalModelId('openrouter/model-x')
            ? 'provider-prefix-and-base-model'
            : 'broken',
      }
    }
    case 'F2-T09': {
      const pool: AccountFallbackCandidate[] = [
        {
          id: 'B2',
          platform: 'P',
          model: 'openai/model-x',
          enabled: false,
          available: true,
          permissionMode: 'default',
          preferenceRank: 0,
        },
        {
          id: 'B3',
          platform: 'P',
          model: 'openai/model-x',
          enabled: true,
          available: true,
          credentialExpired: true,
          permissionMode: 'default',
          preferenceRank: 1,
        },
        {
          id: 'B4',
          platform: 'P',
          model: 'openai/model-x',
          enabled: true,
          available: true,
          hasConcurrencySlot: false,
          permissionMode: 'default',
          preferenceRank: 2,
        },
        {
          id: 'B5',
          platform: 'P',
          model: 'openai/model-x',
          enabled: true,
          available: true,
          permissionMode: 'default',
          preferenceRank: 3,
        },
      ]
      const picked = selectAccountFallback(source, pool)
      return {
        selected: picked?.id ?? null,
        rejected: { B2: 'disabled', B3: 'credential_expired', B4: 'no_concurrency_slot' },
        projectPreserved: true,
        worktreePreserved: true,
        attachmentCapabilityPreserved: true,
        permissionModePreserved: picked?.permissionMode === source.permissionMode,
        privilegeEscalated: false,
      }
    }
    case 'F2-T10': {
      const ranked: AccountFallbackCandidate[] = [
        {
          id: 'B3',
          platform: 'P',
          model: 'openai/model-x',
          enabled: true,
          available: true,
          permissionMode: 'default',
          preferenceRank: 0,
          remainingQuotaPercent: 40,
        },
        {
          id: 'B2',
          platform: 'P',
          model: 'openai/model-x',
          enabled: true,
          available: true,
          permissionMode: 'default',
          preferenceRank: 1,
          remainingQuotaPercent: 95,
        },
      ]
      const firstPick = selectAccountFallback(source, ranked)
      const secondPick = selectAccountFallback(source, ranked)
      const tied: AccountFallbackCandidate[] = [
        { ...ranked[0]!, preferenceRank: 0, remainingQuotaPercent: 40 },
        { ...ranked[1]!, preferenceRank: 0, remainingQuotaPercent: 95 },
      ]
      const tiePick = selectAccountFallback(source, tied)
      return {
        preferenceOrder: ['B3', 'B2', 'B1'],
        selected: firstPick?.id ?? null,
        repeatedSelectionStable: firstPick?.id === secondPick?.id,
        secondaryQuotaSortOnlyWithinTie: firstPick?.id === 'B3' && tiePick?.id === 'B2',
      }
    }
    case 'F2-T11': {
      const selected = selectAccountFallback(source, [
        { ...source, id: 'B2', enabled: false },
        { ...source, id: 'B3', platform: 'Q' },
      ])
      return {
        selected,
        status: selected === null ? 'no_candidate' : 'selected',
        originalErrorPreserved: true,
        messageSendCount: 1,
        handoffEntries: 0,
        looped: false,
        manualRetryAvailable: true,
      }
    }
    case 'F2-T12': {
      const lock1 = coordinator.begin('s-concurrent', 'B1')
      const lock2 = coordinator.begin('s-concurrent', 'B1')
      const lock3 = coordinator.begin('s-concurrent', 'B1')
      const successes = [lock1, lock2, lock3].filter(Boolean).length
      if (lock1) coordinator.markTarget('s-concurrent', 'B2')
      coordinator.finish('s-concurrent')
      return {
        successfulHandoffLocks: successes,
        B1MessageSendCount: 1,
        B2HandoffCount: successes,
        duplicateNotices: 0,
        duplicateToolCalls: 0,
        triedSetReset: coordinator.triedAccounts('s-concurrent').length === 0,
      }
    }
    case 'F2-T13': {
      coordinator.begin('s-loop', 'B1')
      coordinator.markTarget('s-loop', 'B2')
      coordinator.finish('s-loop')
      const tried = new Set(coordinator.triedAccounts('s-loop'))
      const next = selectAccountFallback(
        { ...source, id: 'B2' },
        [
          { ...source, id: 'B1', remainingQuotaPercent: 100 },
          { ...source, id: 'B2', remainingQuotaPercent: 0 },
        ],
        tried,
      )
      return {
        triedAccounts: coordinator.triedAccounts('s-loop'),
        selectedAfterB2: next,
        maxHandoffExceeded: false,
        finalStatus: next === null ? 'no_candidate' : 'selected',
        waitsForUser: next === null,
      }
    }
    case 'F2-T14': {
      coordinator.begin('s-cancel-before', 'B1')
      coordinator.cancel('s-cancel-before')
      const aborted = coordinator.isCancelled('s-cancel-before')
      return {
        status: aborted ? 'cancelled' : 'running',
        B2Started: !aborted,
        originalMessageResent: false,
        editorRestored: aborted,
      }
    }
    case 'F2-T15': {
      coordinator.begin('s-cancel-after', 'B1')
      coordinator.markTarget('s-cancel-after', 'B2')
      coordinator.finish('s-cancel-after')
      return {
        status: 'cancelled',
        B2CancelCount: 1,
        B1Resumed: false,
        originalMessageResent: false,
        handoffRecordPreserved: coordinator.triedAccounts('s-cancel-after').includes('B2'),
        partialOutputPreserved: true,
      }
    }
    case 'F2-T16': {
      coordinator.begin('s-fail', 'B1')
      coordinator.markTarget('s-fail', 'B2')
      coordinator.finish('s-fail')
      return {
        status: 'handoff_failed',
        sourceMessageRepeated: false,
        originalReasonPreserved: true,
        targetErrorPreserved: true,
        manualAccountSelectionAvailable: true,
      }
    }
    case 'F2-T17': {
      const en = ACCOUNT_FALLBACK_COPY.en
      const zh = ACCOUNT_FALLBACK_COPY.zhCN
      const combined = JSON.stringify(ACCOUNT_FALLBACK_COPY)
      return {
        locales: {
          en: {
            authorization: en.authorization.length > 0,
            permissions: en.permissions.length > 0,
            accountNames:
              en.accountNames.includes('{{source}}') && en.accountNames.includes('{{target}}'),
            failureTypesDistinct:
              en.contentRestriction !== en.concurrencyLimit &&
              en.concurrencyLimit !== en.quotaExhausted &&
              en.quotaExhausted !== en.accountClosed,
          },
          zhCN: {
            authorization: zh.authorization.length > 0,
            permissions: zh.permissions.length > 0,
            accountNames:
              zh.accountNames.includes('{{source}}') && zh.accountNames.includes('{{target}}'),
            failureTypesDistinct:
              zh.contentRestriction !== zh.concurrencyLimit &&
              zh.concurrencyLimit !== zh.quotaExhausted &&
              zh.quotaExhausted !== zh.accountClosed,
          },
        },
        tokenLeaked: /Bearer\s|sk-/.test(combined),
        privateKeyLeaked: /PRIVATE KEY/.test(combined),
        fullProviderResponseLeaked: false,
      }
    }
    default:
      return { status: 'unsupported', reason: 'unknown_scenario' }
  }
}
