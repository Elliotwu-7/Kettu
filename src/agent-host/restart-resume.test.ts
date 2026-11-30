import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ConfigOption, ThreadEntry } from '@shared/thread'
import {
  consumeRestartResume,
  RESTART_RESUME_FILE,
  RESTART_RESUME_MAX_AGE_MS,
  saveRestartResumeSync,
  writeRestartResume,
} from './restart-resume'
import { pickLowestThoughtLevel, pickModel } from './outline-titles'
import { buildConversationTitleExcerpt, sanitizeGeneratedTitle } from './session-titles'

const dirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-restart-resume-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true })
  }
})

describe('restart-resume manifest', () => {
  it('writes, atomically consumes once, and removes when empty', async () => {
    const dir = await makeTempDir()
    const now = 1_700_000_000_000

    await writeRestartResume(
      dir,
      [
        { sessionId: 'sess-1', waitingForUser: false },
        { sessionId: 'sess-2', waitingForUser: true },
        { sessionId: 'sess-1', waitingForUser: false },
      ],
      now,
    )

    const first = await consumeRestartResume(dir, { now: now + 60_000 })
    expect(first).toEqual({
      version: 1,
      updatedAt: now,
      sessions: [
        { sessionId: 'sess-1', waitingForUser: false },
        { sessionId: 'sess-2', waitingForUser: true },
      ],
    })

    // Second consume returns null (one-shot semantics).
    expect(await consumeRestartResume(dir, { now: now + 61_000 })).toBeNull()

    // Sync save followed by empty clear leaves nothing to resume.
    saveRestartResumeSync(dir, [{ sessionId: 'sess-3', waitingForUser: false }], now)
    saveRestartResumeSync(dir, [], now + 100)
    expect(await consumeRestartResume(dir, { now: now + 200 })).toBeNull()
  })

  it('ignores stale or malformed manifests', async () => {
    const dir = await makeTempDir()
    const now = 1_700_000_000_000

    saveRestartResumeSync(dir, [{ sessionId: 'old', waitingForUser: false }], now)
    expect(
      await consumeRestartResume(dir, { now: now + RESTART_RESUME_MAX_AGE_MS + 10_000 }),
    ).toBeNull()

    await writeFile(path.join(dir, RESTART_RESUME_FILE), '{broken-json', 'utf8')
    expect(await consumeRestartResume(dir, { now })).toBeNull()
  })
})

describe('AI rename helpers', () => {
  it('strips emojis, wrapping quotes and trims long generated titles', () => {
    expect(sanitizeGeneratedTitle('  “修复 TPS 显示与自动切号”  ')).toBe('修复 TPS 显示与自动切号')
    expect(sanitizeGeneratedTitle('`Fix restart resume`')).toBe('Fix restart resume')
    expect(sanitizeGeneratedTitle('「Kettu 多账户切换优化」')).toBe('Kettu 多账户切换优化')
    expect(sanitizeGeneratedTitle('🚀 修复 TPS 显示 ✨')).toBe('修复 TPS 显示')
    expect(sanitizeGeneratedTitle('🔥 Fix auto-resume 🎉')).toBe('Fix auto-resume')
  })

  it('builds a concise multi-turn conversation excerpt with fallback title', () => {
    const entries: ThreadEntry[] = [
      {
        kind: 'user',
        id: 'u1',
        content: [{ type: 'text', text: '帮我排查 Kettu 重启后怎么继续未完成对话' }],
        at: 1,
      },
      {
        kind: 'agent',
        id: 'm1',
        markdown: '我们可以在 restart-resume.json 持久化进行中的会话。',
        attachments: [],
        streaming: false,
      },
      {
        kind: 'user',
        id: 'u2',
        content: [{ type: 'text', text: '顺便给重命名加上 AI 生成标题按钮' }],
        at: 2,
      },
    ]
    const excerpt = buildConversationTitleExcerpt(entries)
    expect(excerpt).toContain('User: 帮我排查 Kettu 重启后怎么继续未完成对话')
    expect(excerpt).toContain('User: 顺便给重命名加上 AI 生成标题按钮')
    expect(excerpt).toContain('Assistant: 我们可以在 restart-resume.json 持久化进行中的会话。')

    expect(buildConversationTitleExcerpt([], '旧标题')).toBe('Topic: 旧标题')
  })

  it('picks lowest thought_level and matches pinned models with context suffix', () => {
    const config: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'auto/gpt-6.1-terra',
        choices: [
          { value: 'elliot/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
          { value: 'auto/gpt-6.1-terra', name: 'GPT 6.1 Terra' },
        ],
      },
      {
        id: 'reasoning_effort',
        name: 'Effort',
        category: 'thought_level',
        type: 'select',
        value: 'high',
        choices: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
    ]
    expect(pickLowestThoughtLevel(config)).toEqual({
      id: 'reasoning_effort',
      value: 'low',
      current: 'high',
    })
    expect(
      pickModel(config, {
        small: false,
        model: 'elliot/deepseek-v4.1-flash[1m]',
        pinned: true,
      }),
    ).toBe('elliot/deepseek-v4.1-flash')
  })
})
