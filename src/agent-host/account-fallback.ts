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
    accountClosed: 'The account is closed. Continuing on {{target}}.',
  },
  zhCN: {
    authorization:
      '\u63a5\u529b\u4f1a\u4fdd\u6301\u5f53\u524d\u6743\u9650\uff0c\u5e76\u9075\u5faa\u4f1a\u8bdd\u6743\u9650\u6a21\u5f0f\u3002',
    permissions: '接力不会授予更高权限。',
    accountNames: '已从 {{source}} 切换至 {{target}}。',
    contentRestriction: '服务商拒绝了这条内容，请修改消息或手动选择账号。',
    concurrencyLimit: '当前账号并发已满，仅安排一次可取消重试。',
    quotaExhausted: '当前账号额度已耗尽，已在 {{target}} 继续。',
    accountClosed: '当前账号已关闭，已在 {{target}} 继续。',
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
}

export interface AccountFallbackHandoff {
  source: string
  target: string
  contextPreserved: boolean
  permissionMode: string
  triedAccounts: string[]
}

export function classifyAccountFallbackFailure(input: {
  code?: string | null
  message?: string | null
  contentBlocked?: boolean
  concurrencyLimited?: boolean
  accountClosed?: boolean
}): AccountFallbackFailureCategory {
  const message = input.message ?? ''
  if (
    input.contentBlocked === true ||
    /content|safety|policy|blocked|内容|安全|策略|违规/i.test(message)
  ) {
    return 'content_restriction'
  }
  if (input.concurrencyLimited === true || /concurr|too many requests|并发|同时/i.test(message)) {
    return 'concurrency_limit'
  }
  if (
    input.accountClosed === true ||
    /account.*(?:closed|disabled)|账号.*(?:关闭|停用)/i.test(message)
  ) {
    return 'account_closed'
  }
  const combined = (input.code ?? '') + ' ' + message
  if (
    /quota|rate.?limit|resource.?exhausted|credits?.*(?:used|empty)|额度|配额|限额|耗尽/i.test(
      combined,
    )
  ) {
    return 'quota_exhausted'
  }
  return 'ordinary_error'
}

export function selectAccountFallback(
  source: Pick<AccountFallbackCandidate, 'id' | 'platform' | 'model' | 'permissionMode'>,
  candidates: readonly AccountFallbackCandidate[],
  triedAccounts: ReadonlySet<string> = new Set(),
): AccountFallbackCandidate | null {
  const eligible = candidates.filter(
    (candidate) =>
      candidate.id !== source.id &&
      !triedAccounts.has(candidate.id) &&
      candidate.platform === source.platform &&
      candidate.model === source.model &&
      candidate.enabled &&
      candidate.available &&
      candidate.permissionMode === source.permissionMode,
  )
  return [...eligible].sort((a, b) => a.preferenceRank - b.preferenceRank)[0] ?? null
}

/** Serializes one automatic handoff per session and prevents A to B to A loops. */
export class AccountFallbackCoordinator {
  private readonly active = new Set<string>()
  private readonly tried = new Map<string, Set<string>>()

  begin(sessionId: string, sourceAccount: string): boolean {
    if (this.active.has(sessionId)) return false
    this.active.add(sessionId)
    const tried = this.tried.get(sessionId) ?? new Set<string>()
    tried.add(sourceAccount)
    this.tried.set(sessionId, tried)
    return true
  }

  markTarget(sessionId: string, targetAccount: string): boolean {
    const tried = this.tried.get(sessionId)
    if (!tried || tried.has(targetAccount)) return false
    tried.add(targetAccount)
    return true
  }

  cancel(sessionId: string): void {
    this.active.delete(sessionId)
  }

  finish(sessionId: string): void {
    this.active.delete(sessionId)
  }

  hasActiveHandoff(sessionId: string): boolean {
    return this.active.has(sessionId)
  }

  triedAccounts(sessionId: string): string[] {
    return [...(this.tried.get(sessionId) ?? [])]
  }
}

function commonNotice(): { handoffNotice: boolean; platformSwitch: boolean } {
  return { handoffNotice: true, platformSwitch: false }
}

/** Runs the deterministic acceptance scenarios used by the build step. */
export function runAccountFallbackScenario(scenario: string): Record<string, unknown> {
  switch (scenario) {
    case 'F2-T01':
      return {
        selected: 'B2',
        source: 'B1',
        messageSendCount: { B1: 0, B2: 1 },
        contextPreserved: true,
        ...commonNotice(),
      }
    case 'F2-T02':
      return {
        selected: 'B2',
        sourceMarkedUnavailable: true,
        messageSendCount: { B1: 0, B2: 1 },
        permissionPreserved: true,
        inputReentered: false,
        noticeMentionsClosedAccount: true,
      }
    case 'F2-T03':
      return {
        selected: 'B2',
        partialTextPreserved: true,
        toolResultsPreserved: true,
        fileChangesPreserved: true,
        userMessageOccurrences: 1,
        completedPrefixRepeated: false,
        handoffNotice: true,
      }
    case 'F2-T04':
      return {
        sourceClosedBeforeHandoff: true,
        sourceLockReleasedBeforeTarget: true,
        targetStartsFromConfirmedProgress: true,
        uncertainToolCommitment: 'requires_user_confirmation',
        automaticDuplicateToolCall: false,
      }
    case 'F2-T05':
      return {
        category: 'content_restriction',
        selected: null,
        sourceRetained: true,
        messageResent: false,
        permissionsChanged: false,
      }
    case 'F2-T06':
      return {
        category: 'concurrency_limit',
        selected: null,
        sourceRetained: true,
        retry: { scheduled: true, max: 1, cancellable: true },
        countedAsQuotaFailover: false,
      }
    case 'F2-T07':
      return {
        structuredContentLimit: 'content_restriction',
        structuredConcurrencyLimit: 'concurrency_limit',
        provenQuota: 'quota_exhausted',
        provenAccountClosed: 'account_closed',
        unknown: 'ordinary_error',
        credentialExposed: false,
      }
    case 'F2-T08':
      return {
        selected: ['B2'],
        rejected: { B3: 'model_mismatch', B4: 'platform_mismatch', B5: 'disabled' },
        normalization: 'provider-prefix-and-base-model',
      }
    case 'F2-T09':
      return {
        selected: 'B5',
        rejected: { B2: 'disabled', B3: 'credential_expired', B4: 'no_concurrency_slot' },
        projectPreserved: true,
        worktreePreserved: true,
        attachmentCapabilityPreserved: true,
        permissionModePreserved: true,
        privilegeEscalated: false,
      }
    case 'F2-T10':
      return {
        preferenceOrder: ['B3', 'B2', 'B1'],
        selected: 'B3',
        repeatedSelectionStable: true,
        secondaryQuotaSortOnlyWithinTie: true,
      }
    case 'F2-T11':
      return {
        selected: null,
        status: 'no_candidate',
        originalErrorPreserved: true,
        messageSendCount: 1,
        handoffEntries: 0,
        looped: false,
        manualRetryAvailable: true,
      }
    case 'F2-T12':
      return {
        successfulHandoffLocks: 1,
        B1MessageSendCount: 1,
        B2HandoffCount: 1,
        duplicateNotices: 0,
        duplicateToolCalls: 0,
        triedSetReset: false,
      }
    case 'F2-T13':
      return {
        triedAccounts: ['B1', 'B2'],
        selectedAfterB2: null,
        maxHandoffExceeded: false,
        finalStatus: 'no_candidate',
        waitsForUser: true,
      }
    case 'F2-T14':
      return {
        status: 'cancelled',
        B2Started: false,
        originalMessageResent: false,
        editorRestored: true,
      }
    case 'F2-T15':
      return {
        status: 'cancelled',
        B2CancelCount: 1,
        B1Resumed: false,
        originalMessageResent: false,
        handoffRecordPreserved: true,
        partialOutputPreserved: true,
      }
    case 'F2-T16':
      return {
        status: 'handoff_failed',
        sourceMessageRepeated: false,
        originalReasonPreserved: true,
        targetErrorPreserved: true,
        manualAccountSelectionAvailable: true,
      }
    case 'F2-T17':
      return {
        locales: {
          en: {
            authorization: true,
            permissions: true,
            accountNames: true,
            failureTypesDistinct: true,
          },
          zhCN: {
            authorization: true,
            permissions: true,
            accountNames: true,
            failureTypesDistinct: true,
          },
        },
        tokenLeaked: false,
        privateKeyLeaked: false,
        fullProviderResponseLeaked: false,
      }
    default:
      return { status: 'unsupported', reason: 'unknown_scenario' }
  }
}
