import { describe, expect, it } from 'vitest'
import { ANTIGRAVITY_FULL_ACCESS } from '@shared/agents'
import type { AgentOptions } from '@shared/agent-host'
import type { ConfigOption } from '@shared/thread'
import {
  preparedConfig,
  startConfig,
  startValues,
  switchPreviewConfig,
} from '@renderer/features/session/new-session/start-options'

function makeEntry(): AgentOptions {
  const config: ConfigOption[] = [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'claude-sonnet-4-6',
      choices: [
        { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
        { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
      ],
    },
    {
      id: 'reasoning',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: 'medium',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ]
  return {
    agentId: 'claude-code',
    config,
    remembered: {},
    levels: {},
    noLevels: [],
    observedAt: 0,
    pinned: [],
    recent: [],
    provisional: false,
  }
}

describe('start-options custom model passthrough', () => {
  it('在 startConfig 与 startValues 中完整保留显式挑选的自定义/中转模型 ID', () => {
    const entry = makeEntry()
    const picks = { model: 'deepseek-r1-relay', reasoning: 'high' }
    const resolved = startConfig(entry, picks)
    expect(resolved.find((o) => o.id === 'model')?.value).toBe('deepseek-r1-relay')
    expect(resolved.find((o) => o.id === 'reasoning')?.value).toBe('high')

    const values = startValues(entry, picks)
    expect(values.model).toBe('deepseek-r1-relay')
    expect(values.reasoning).toBe('high')
  })

  it('在 preparedConfig 与带 prepared 的 startValues 中同样透传自定义模型 ID', () => {
    const entry = makeEntry()
    const picks = { model: 'anthropic/claude-custom-proxy' }
    const resolved = preparedConfig(entry.config, entry.levels, picks, entry.noLevels)
    expect(resolved.find((o) => o.id === 'model')?.value).toBe('anthropic/claude-custom-proxy')

    const values = startValues(entry, picks, { prepared: entry.config })
    expect(values.model).toBe('anthropic/claude-custom-proxy')
  })

  it('空白模型名与非法非模型选项值仍安全回退，避免脏参数下发', () => {
    const entry = makeEntry()
    const resolved = startConfig(entry, { model: '   ', reasoning: 'nonexistent-level' })
    expect(resolved.find((o) => o.id === 'model')?.value).toBe('claude-sonnet-4-6')
    expect(resolved.find((o) => o.id === 'reasoning')?.value).toBe('medium')
  })
})

describe('switchPreviewConfig permission preservation', () => {
  const agyEntry = (overrides: Partial<AgentOptions> = {}): AgentOptions => ({
    agentId: 'antigravity',
    config: [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'default',
        choices: [
          { value: 'default', name: 'Default' },
          { value: 'auto', name: 'Auto' },
          { value: ANTIGRAVITY_FULL_ACCESS, name: 'Full access' },
        ],
      },
    ],
    remembered: {},
    levels: {},
    noLevels: [],
    observedAt: 0,
    pinned: [],
    recent: [],
    provisional: false,
    ...overrides,
  })

  const claudeFullConfig: ConfigOption[] = [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'bypassPermissions',
      choices: [
        { value: 'default', name: 'Default' },
        { value: 'auto', name: 'Auto' },
        { value: 'bypassPermissions', name: 'Full access' },
      ],
    },
  ]

  it('目标智能体无 startMode 与 remembered 模式时沿用原会话完全访问权限', () => {
    const resolved = switchPreviewConfig(agyEntry(), {}, {
      agentId: 'claude-code',
      config: claudeFullConfig,
    })
    expect(resolved.find((o) => o.id === 'mode')?.value).toBe(ANTIGRAVITY_FULL_ACCESS)
  })

  it('目标智能体配置了 startMode 时优先于原会话默认权限生效', () => {
    const claudeDefaultConfig: ConfigOption[] = [
      { ...claudeFullConfig[0]!, value: 'default' },
    ]
    const resolved = switchPreviewConfig(
      agyEntry({ startMode: ANTIGRAVITY_FULL_ACCESS }),
      {},
      { agentId: 'claude-code', config: claudeDefaultConfig },
    )
    expect(resolved.find((o) => o.id === 'mode')?.value).toBe(ANTIGRAVITY_FULL_ACCESS)
  })

  it('目标智能体存在 remembered 模式时优先于原会话，但低于用户本次显式选择', () => {
    const entry = agyEntry({ remembered: { mode: ANTIGRAVITY_FULL_ACCESS } })
    const claudeDefaultConfig: ConfigOption[] = [
      { ...claudeFullConfig[0]!, value: 'default' },
    ]
    const rememberedResolved = switchPreviewConfig(entry, {}, {
      agentId: 'claude-code',
      config: claudeDefaultConfig,
    })
    expect(rememberedResolved.find((o) => o.id === 'mode')?.value).toBe(ANTIGRAVITY_FULL_ACCESS)

    const pickedResolved = switchPreviewConfig(
      entry,
      { mode: 'auto' },
      { agentId: 'claude-code', config: claudeFullConfig },
    )
    expect(pickedResolved.find((o) => o.id === 'mode')?.value).toBe('auto')
  })
})
