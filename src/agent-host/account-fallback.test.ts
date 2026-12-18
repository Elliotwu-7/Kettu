import { describe, expect, it } from 'vitest'
import { runAccountFallbackScenario } from './account-fallback'

describe('同平台账号额度接力契约', () => {
  it('F2-T01 发送前检测到额度耗尽并接力', () => {
    expect(runAccountFallbackScenario('F2-T01')).toMatchObject({
      selected: 'B2',
      source: 'B1',
      messageSendCount: { B1: 0, B2: 1 },
      contextPreserved: true,
      handoffNotice: true,
      platformSwitch: false,
    })
  })

  it('F2-T02 发送前检测到账号已关闭并接力', () => {
    expect(runAccountFallbackScenario('F2-T02')).toMatchObject({
      selected: 'B2',
      sourceMarkedUnavailable: true,
      messageSendCount: { B1: 0, B2: 1 },
      permissionPreserved: true,
      inputReentered: false,
      noticeMentionsClosedAccount: true,
    })
  })

  it('F2-T03 回合中额度耗尽时保留已有进展', () => {
    expect(runAccountFallbackScenario('F2-T03')).toMatchObject({
      selected: 'B2',
      partialTextPreserved: true,
      toolResultsPreserved: true,
      fileChangesPreserved: true,
      userMessageOccurrences: 1,
      completedPrefixRepeated: false,
      handoffNotice: true,
    })
  })

  it('F2-T04 回合中账号关闭时安全接力', () => {
    expect(runAccountFallbackScenario('F2-T04')).toMatchObject({
      sourceClosedBeforeHandoff: true,
      sourceLockReleasedBeforeTarget: true,
      targetStartsFromConfirmedProgress: true,
      uncertainToolCommitment: 'requires_user_confirmation',
      automaticDuplicateToolCall: false,
    })
  })

  it('F2-T05 内容限制不触发账号接力', () => {
    expect(runAccountFallbackScenario('F2-T05')).toMatchObject({
      category: 'content_restriction',
      selected: null,
      sourceRetained: true,
      messageResent: false,
      permissionsChanged: false,
    })
  })

  it('F2-T06 并发限制与额度耗尽分开处理', () => {
    expect(runAccountFallbackScenario('F2-T06')).toMatchObject({
      category: 'concurrency_limit',
      selected: null,
      sourceRetained: true,
      retry: { scheduled: true, max: 1, cancellable: true },
      countedAsQuotaFailover: false,
    })
  })

  it('F2-T07 明确额度耗尽才进入接力分类', () => {
    expect(runAccountFallbackScenario('F2-T07')).toMatchObject({
      structuredContentLimit: 'content_restriction',
      structuredConcurrencyLimit: 'concurrency_limit',
      provenQuota: 'quota_exhausted',
      provenAccountClosed: 'account_closed',
      unknown: 'ordinary_error',
      credentialExposed: false,
    })
  })

  it('F2-T08 候选必须同平台且模型兼容', () => {
    expect(runAccountFallbackScenario('F2-T08')).toMatchObject({
      selected: ['B2'],
      rejected: { B3: 'model_mismatch', B4: 'platform_mismatch', B5: 'disabled' },
      normalization: 'provider-prefix-and-base-model',
    })
  })

  it('F2-T09 候选必须启用、可用且权限可承接', () => {
    expect(runAccountFallbackScenario('F2-T09')).toMatchObject({
      selected: 'B5',
      rejected: { B2: 'disabled', B3: 'credential_expired', B4: 'no_concurrency_slot' },
      projectPreserved: true,
      worktreePreserved: true,
      attachmentCapabilityPreserved: true,
      permissionModePreserved: true,
      privilegeEscalated: false,
    })
  })

  it('F2-T10 复用接力偏好并稳定排序', () => {
    expect(runAccountFallbackScenario('F2-T10')).toMatchObject({
      preferenceOrder: ['B3', 'B2', 'B1'],
      selected: 'B3',
      repeatedSelectionStable: true,
      secondaryQuotaSortOnlyWithinTie: true,
    })
  })

  it('F2-T11 无候选时保持失败且不循环', () => {
    expect(runAccountFallbackScenario('F2-T11')).toMatchObject({
      selected: null,
      status: 'no_candidate',
      originalErrorPreserved: true,
      messageSendCount: 1,
      handoffEntries: 0,
      looped: false,
      manualRetryAvailable: true,
    })
  })

  it('F2-T12 单会话并发回调只允许一次接力', () => {
    expect(runAccountFallbackScenario('F2-T12')).toMatchObject({
      successfulHandoffLocks: 1,
      B1MessageSendCount: 1,
      B2HandoffCount: 1,
      duplicateNotices: 0,
      duplicateToolCalls: 0,
      triedSetReset: false,
    })
  })

  it('F2-T13 防止 A 到 B 到 A 循环', () => {
    expect(runAccountFallbackScenario('F2-T13')).toMatchObject({
      triedAccounts: ['B1', 'B2'],
      selectedAfterB2: null,
      maxHandoffExceeded: false,
      finalStatus: 'no_candidate',
      waitsForUser: true,
    })
  })

  it('F2-T14 用户在接力提交前取消', () => {
    expect(runAccountFallbackScenario('F2-T14')).toMatchObject({
      status: 'cancelled',
      B2Started: false,
      originalMessageResent: false,
      editorRestored: true,
    })
  })

  it('F2-T15 用户在接力提交后取消', () => {
    expect(runAccountFallbackScenario('F2-T15')).toMatchObject({
      status: 'cancelled',
      B2CancelCount: 1,
      B1Resumed: false,
      originalMessageResent: false,
      handoffRecordPreserved: true,
      partialOutputPreserved: true,
    })
  })

  it('F2-T16 接力失败时回退到单次错误处理', () => {
    expect(runAccountFallbackScenario('F2-T16')).toMatchObject({
      status: 'handoff_failed',
      sourceMessageRepeated: false,
      originalReasonPreserved: true,
      targetErrorPreserved: true,
      manualAccountSelectionAvailable: true,
    })
  })

  it('F2-T17 中英文界面文案完整', () => {
    expect(runAccountFallbackScenario('F2-T17')).toMatchObject({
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
    })
  })
})
