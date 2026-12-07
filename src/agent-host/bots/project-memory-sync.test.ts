import { describe, expect, it } from 'vitest'
import type { MemoryDraft, MemoryEntry, MemoryScope, MemorySource } from '@shared/memory'
import { MemoryError } from '../memory/errors'
import {
  BOT_OWN_WORK_MEMORY_TITLE,
  BOT_PROJECT_WORK_MEMORY_TITLE,
  mergeBotProjectWorkBody,
  syncDeliveredBotWorkToBotMemory,
  syncDeliveredBotWorkToProjectMemory,
  type BotDeliveredWorkMemoryRecord,
} from './project-memory-sync'

function sampleRecord(
  overrides: Partial<BotDeliveredWorkMemoryRecord> = {},
): BotDeliveredWorkMemoryRecord {
  return {
    projectPath: '/Users/dev/app',
    botId: 'bot-1',
    botName: '豹豹',
    requestId: 'req-001',
    sessionId: 'ses-001',
    title: 'Fix sidebar sorting',
    summary: 'Updated project sorting and added unit tests.',
    branch: 'feat/sort',
    completedAt: Date.UTC(2026, 11, 7, 15, 30),
    ...overrides,
  }
}

describe('project-memory-sync', () => {
  it('prepends newest delivered Bot work and deduplicates by requestId on rework', () => {
    const first = mergeBotProjectWorkBody(null, sampleRecord())
    expect(first).toContain('req-001')
    expect(first).toContain('Updated project sorting and added unit tests.')

    const second = mergeBotProjectWorkBody(
      first,
      sampleRecord({ requestId: 'req-002', title: 'Add HarmonyOS driver', summary: 'Added hdc.' }),
    )
    const lines = second.split('\n')
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('req-002')
    expect(lines[1]).toContain('req-001')

    const reworked = mergeBotProjectWorkBody(
      second,
      sampleRecord({
        requestId: 'req-001',
        summary: 'Reworked sorting edge case and verified.',
      }),
    )
    const reworkedLines = reworked.split('\n')
    expect(reworkedLines).toHaveLength(2)
    expect(reworkedLines[0]).toContain('req-001')
    expect(reworkedLines[0]).toContain('Reworked sorting edge case and verified.')
    expect(reworkedLines[1]).toContain('req-002')
  })

  it('upserts a single rolling Project Memory entry and retries without summary on secret rejection', async () => {
    const entries = new Map<string, MemoryEntry>()
    const saved: Array<{ id: string | null; draft: MemoryDraft }> = []
    let rejectNextSecret = false

    const memory = {
      list: async (scope: MemoryScope): Promise<MemoryEntry[]> => {
        if (scope.layer === 'project' && scope.project === '/Users/dev/unregistered') {
          throw new MemoryError('not_found', 'Kettu has no project')
        }
        return [...entries.values()]
      },
      save: async (
        _scope: MemoryScope,
        id: string | null,
        draft: MemoryDraft,
        by: MemorySource,
      ) => {
        if (rejectNextSecret && draft.body.includes('sk-secret-token')) {
          rejectNextSecret = false
          throw new MemoryError('secret', 'Contains secret')
        }
        saved.push({ id, draft })
        const entryId = id ?? 'bot-completed-work'
        const entry: MemoryEntry = {
          id: entryId,
          title: draft.title,
          description: draft.description,
          body: draft.body,
          createdAt: 1,
          updatedAt: 2,
          source: by,
        }
        entries.set(entryId, entry)
        return { entry, undo: 'undo-1' }
      },
    }

    const logs: string[] = []
    const log = (_level: 'info' | 'warn' | 'error', msg: string) => {
      logs.push(msg)
    }

    // 1. Creates the rolling entry on first delivery.
    await syncDeliveredBotWorkToProjectMemory(memory, sampleRecord(), log)
    expect(saved).toHaveLength(1)
    expect(saved[0]!.id).toBeNull()
    expect(saved[0]!.draft.title).toBe(BOT_PROJECT_WORK_MEMORY_TITLE)

    // 2. Updates existing entry in place on second delivery.
    await syncDeliveredBotWorkToProjectMemory(
      memory,
      sampleRecord({ requestId: 'req-002', title: 'Second task' }),
      log,
    )
    expect(saved).toHaveLength(2)
    expect(saved[1]!.id).toBe('bot-completed-work')
    expect(saved[1]!.draft.body).toContain('req-002')
    expect(saved[1]!.draft.body).toContain('req-001')

    // 3. Silently ignores unregistered extra folders.
    await syncDeliveredBotWorkToProjectMemory(
      memory,
      sampleRecord({ projectPath: '/Users/dev/unregistered', requestId: 'req-003' }),
      log,
    )
    expect(saved).toHaveLength(2)
    expect(logs).toEqual([])

    // 4. Falls back to title-only record if summary triggers secret detector.
    rejectNextSecret = true
    await syncDeliveredBotWorkToProjectMemory(
      memory,
      sampleRecord({ requestId: 'req-004', summary: 'Found sk-secret-token in log' }),
      log,
    )
    expect(saved).toHaveLength(3)
    expect(saved[2]!.draft.body).toContain('req-004')
    expect(saved[2]!.draft.body).not.toContain('sk-secret-token')

    // 5. Distills completed tasks into the Bot's own rolling compressed memory (`layer: 'bot'`).
    const botEntries = new Map<string, MemoryEntry>()
    const botMemory = {
      list: async () => [...botEntries.values()],
      save: async (_scope: unknown, id: string | null, draft: MemoryDraft, by: MemorySource) => {
        const entryId = id ?? 'bot-recent-work-digest'
        const entry: MemoryEntry = {
          id: entryId,
          title: draft.title,
          description: draft.description,
          body: draft.body,
          createdAt: 1,
          updatedAt: 2,
          source: by,
        }
        botEntries.set(entryId, entry)
        return { entry, undo: 'undo-bot' }
      },
    }
    await syncDeliveredBotWorkToBotMemory(
      botMemory,
      sampleRecord({ requestId: 'req-101', projectName: 'Kettu', targetHostName: 'MacMini' }),
      log,
    )
    const digest = botEntries.get('bot-recent-work-digest')
    expect(digest?.title).toBe(BOT_OWN_WORK_MEMORY_TITLE)
    expect(digest?.body).toContain('req-101')
    expect(digest?.body).toContain('MacMini / Kettu')
  })
})
