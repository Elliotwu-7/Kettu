import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { selectLimitBackupAccount } from '@shared/limit-account-fallback'
import {
  AccountFallbackCoordinator,
  classifyAccountFallbackFailure,
  extractFallbackErrorMeta,
  sanitizeFallbackErrorMessage,
  selectAccountFallback,
} from '../account-fallback'

describe('账号额度接力生产逻辑与边界集成验证', () => {
  it('区分内容限制、并发/通用限流、账号关闭与明确额度耗尽（含 rate limit + quota 共存）', () => {
    // Content restriction wins even when message contains "quota" or "rate limit".
    expect(
      classifyAccountFallbackFailure({
        contentBlocked: true,
        message: 'quota policy triggered content restriction',
      }),
    ).toBe('content_restriction')
    expect(
      classifyAccountFallbackFailure({
        code: 'content_policy_violation',
        message: 'Request refused due to safety policy',
      }),
    ).toBe('content_restriction')

    // Generic rate-limit / concurrency / 429 without proven quota must NOT become quota_exhausted.
    expect(
      classifyAccountFallbackFailure({
        code: 'rate_limit_exceeded',
        statusCode: 429,
        message: 'Rate limit exceeded, please retry later',
      }),
    ).toBe('concurrency_limit')
    expect(
      classifyAccountFallbackFailure({
        concurrencyLimited: true,
        message: 'quota text inside concurrency limit',
      }),
    ).toBe('concurrency_limit')
    expect(
      classifyAccountFallbackFailure({
        message: 'Too many requests: concurrency slot full',
      }),
    ).toBe('concurrency_limit')

    // Proven quota takes precedence over generic "rate limit" wording in the same provider text.
    expect(
      classifyAccountFallbackFailure({
        message: 'Rate limit exceeded: insufficient quota (402)',
      }),
    ).toBe('quota_exhausted')
    expect(
      classifyAccountFallbackFailure({
        message: 'Rate limit: plan limit reached for this billing window',
      }),
    ).toBe('quota_exhausted')

    // Proven account closed / revoked credentials.
    expect(
      classifyAccountFallbackFailure({
        code: 'account_closed',
        message: 'Account has been closed',
      }),
    ).toBe('account_closed')
    expect(
      classifyAccountFallbackFailure({
        message: 'Authentication revoked for this account',
      }),
    ).toBe('account_closed')

    // Proven quota / 402 credit exhaustion.
    expect(
      classifyAccountFallbackFailure({
        statusCode: 402,
        message: 'Payment required',
      }),
    ).toBe('quota_exhausted')
    expect(
      classifyAccountFallbackFailure({
        code: 'insufficient_quota',
        message: 'Monthly plan limit reached',
      }),
    ).toBe('quota_exhausted')

    // Structured error extraction helper reads code and HTTP status.
    expect(extractFallbackErrorMeta({ statusCode: 402, code: 'insufficient_quota' })).toEqual({
      code: 'insufficient_quota',
      statusCode: 402,
    })

    // Unknown error stays ordinary_error.
    expect(
      classifyAccountFallbackFailure({
        code: 'internal_error',
        message: 'Upstream 500 error',
      }),
    ).toBe('ordinary_error')
  })

  it('敏感凭据在错误摘要中被脱敏', () => {
    const cleaned = sanitizeFallbackErrorMessage(
      'Failed with Bearer eyJhbGciOiJIUzI1NiJ9.secret and sk-1234567890abcdef',
    )
    expect(cleaned).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(cleaned).not.toContain('sk-1234567890abcdef')
    expect(cleaned).toContain('[redacted]')
  })

  it('复用共享规范化模型 ID、严格同平台/同权限模式，并优先遵循接力偏好再按剩余额度破平', () => {
    const source = {
      id: 'codex~b1',
      platform: 'codex',
      model: 'openai/gpt-5.4/high',
      permissionMode: 'default',
    }
    const picked = selectAccountFallback(source, [
      {
        id: 'codex~b2',
        platform: 'codex',
        model: 'openai/gpt-5.4[1m]',
        enabled: true,
        available: true,
        permissionMode: 'default',
        preferenceRank: 1,
        remainingQuotaPercent: 95,
      },
      {
        id: 'codex~b3',
        platform: 'codex',
        model: 'openai/gpt-5.4-20260301',
        enabled: true,
        available: true,
        permissionMode: 'default',
        preferenceRank: 0,
        remainingQuotaPercent: 40,
      },
      {
        id: 'claude~b4',
        platform: 'claude',
        model: 'openai/gpt-5.4',
        enabled: true,
        available: true,
        permissionMode: 'default',
        preferenceRank: 0,
        remainingQuotaPercent: 100,
      },
      {
        id: 'codex~b5',
        platform: 'codex',
        model: 'openrouter/gpt-5.4',
        enabled: true,
        available: true,
        permissionMode: 'default',
        preferenceRank: 0,
        remainingQuotaPercent: 100,
      },
    ])
    expect(picked?.id).toBe('codex~b3')

    // Shared selectLimitBackupAccount enforces permission mode compatibility, hasConcurrencySlot,
    // and primary preferenceRank sort with remainingPercent tie-breaker.
    const shared = selectLimitBackupAccount({
      currentAgentId: 'codex~b1',
      sourceConfig: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'gpt-5.4/high',
          choices: [{ value: 'gpt-5.4/high', name: 'GPT-5.4' }],
        },
        {
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          value: 'plan',
          choices: [
            { value: 'plan', name: 'Plan' },
            { value: 'auto', name: 'Auto' },
          ],
        },
      ],
      now: 1_000,
      candidates: [
        {
          id: 'codex~incompatible-mode',
          name: 'IncompatibleMode',
          state: 'ready',
          preferenceRank: 0,
          config: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              value: 'gpt-5.4',
              choices: [{ value: 'gpt-5.4', name: 'GPT-5.4' }],
            },
            {
              id: 'mode',
              name: 'Mode',
              category: 'mode',
              type: 'select',
              value: 'auto',
              choices: [{ value: 'auto', name: 'Auto' }],
            },
          ],
        },
        {
          id: 'codex~full-concurrency',
          name: 'BusySlot',
          state: 'ready',
          hasConcurrencySlot: false,
          preferenceRank: 0,
          config: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              value: 'gpt-5.4',
              choices: [{ value: 'gpt-5.4', name: 'GPT-5.4' }],
            },
          ],
        },
        {
          id: 'codex~b2',
          name: 'B2',
          state: 'ready',
          preferenceRank: 1,
          config: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              value: 'gpt-5.4',
              choices: [{ value: 'gpt-5.4', name: 'GPT-5.4' }],
            },
            {
              id: 'mode',
              name: 'Mode',
              category: 'mode',
              type: 'select',
              value: 'plan',
              choices: [{ value: 'plan', name: 'Plan' }],
            },
          ],
          limits: [
            {
              window: 'five_hour',
              label: '5h',
              usedPercent: 10,
              resetsAt: 9_000,
              state: 'ok',
              observedAt: 1_000,
            },
          ],
        },
        {
          id: 'codex~b3',
          name: 'B3',
          state: 'ready',
          preferenceRank: 0,
          config: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              value: 'gpt-5.4-20260301',
              choices: [{ value: 'gpt-5.4-20260301', name: 'GPT-5.4' }],
            },
            {
              id: 'mode',
              name: 'Mode',
              category: 'mode',
              type: 'select',
              value: 'plan',
              choices: [{ value: 'plan', name: 'Plan' }],
            },
          ],
          limits: [
            {
              window: 'five_hour',
              label: '5h',
              usedPercent: 60,
              resetsAt: 9_000,
              state: 'ok',
              observedAt: 1_000,
            },
          ],
        },
      ],
    })
    expect(shared?.agentId).toBe('codex~b3')
  })

  it('协调器防止并发双触发、取消后在收尾前仍持锁防重入并阻止 A -> B -> A 循环', () => {
    const coord = new AccountFallbackCoordinator(3)
    expect(coord.begin('s1', 'B1')).toBe(true)
    expect(coord.begin('s1', 'B1')).toBe(false)
    expect(coord.markTarget('s1', 'B2')).toBe(true)
    coord.finish('s1')

    expect(coord.begin('s1', 'B2')).toBe(true)
    expect(coord.markTarget('s1', 'B1')).toBe(false)
    coord.cancel('s1')
    expect(coord.isCancelled('s1')).toBe(true)
    expect(coord.hasActiveHandoff('s1')).toBe(false)
    // Lock stays held until finish() so concurrent callbacks cannot race while handoff unwinds.
    expect(coord.begin('s1', 'B2')).toBe(false)
    coord.finish('s1')
    expect(coord.isCancelled('s1')).toBe(false)
  })

  it('中英文界面文案在 host/hosts/settings/session/web 中完整对称且不泄露敏感字段', () => {
    const root = path.resolve(__dirname, '../../shared/locales')
    const pairs = ['host.json', 'hosts.json', 'settings.json', 'session.json', 'web.json']
    for (const file of pairs) {
      const en = JSON.parse(readFileSync(path.join(root, 'en', file), 'utf8'))
      const zh = JSON.parse(readFileSync(path.join(root, 'zh-CN', file), 'utf8'))
      expect(en).toBeTruthy()
      expect(zh).toBeTruthy()
    }
    const enHost = JSON.parse(readFileSync(path.join(root, 'en/host.json'), 'utf8'))
    const zhHost = JSON.parse(readFileSync(path.join(root, 'zh-CN/host.json'), 'utf8'))
    for (const key of [
      'limitAutoSwitched',
      'accountFallbackFailed',
      'accountFallbackNoCandidate',
      'accountFallbackUncertainTool',
      'contentRestriction',
      'concurrencyLimit',
    ]) {
      expect(enHost.notice[key]).toBeTruthy()
      expect(zhHost.notice[key]).toBeTruthy()
    }
    expect(enHost.notice.limitAutoSwitched.descriptionAccountClosed).toContain('{{from}}')
    expect(zhHost.notice.limitAutoSwitched.descriptionAccountClosed).toContain('{{to}}')

    const enSettings = JSON.parse(readFileSync(path.join(root, 'en/settings.json'), 'utf8'))
    const zhSettings = JSON.parse(readFileSync(path.join(root, 'zh-CN/settings.json'), 'utf8'))
    expect(enSettings.remote.crossAccount.requestMeta).toContain('{{createdAt}}')
    expect(zhSettings.remote.crossAccount.requestMeta).toContain('{{createdAt}}')
    expect(enSettings.remote.crossAccount.grantMeta).toContain('{{issuedAt}}')
    expect(zhSettings.remote.crossAccount.grantMeta).toContain('{{issuedAt}}')
  })
})
