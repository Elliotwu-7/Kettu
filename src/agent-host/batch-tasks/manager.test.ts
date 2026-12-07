import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BatchTaskManager } from './manager'

describe('BatchTaskManager', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-batch-'))
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('respects concurrency limits and validates expectedFiles per folder', async () => {
    const dirA = path.join(tmpDir, 'proj-a')
    const dirB = path.join(tmpDir, 'proj-b')
    const dirC = path.join(tmpDir, 'proj-c')
    await Promise.all([mkdir(dirA), mkdir(dirB), mkdir(dirC)])

    let active = 0
    let maxActive = 0
    const manager = new BatchTaskManager({
      defaultAgentId: () => 'claude-code',
      runFolder: async ({ folderPath }) => {
        active++
        maxActive = Math.max(maxActive, active)
        await new Promise((r) => setTimeout(r, 20))
        if (folderPath !== dirB) {
          await writeFile(path.join(folderPath, 'REPORT.md'), '# ok', 'utf8')
        }
        active--
        return { sessionId: `sess-${path.basename(folderPath)}`, ok: true }
      },
    })

    const { done } = manager.start({
      title: 'Audit repos',
      prompt: 'Generate REPORT.md',
      folders: [dirA, dirB, dirC],
      concurrency: 2,
      expectedFiles: ['REPORT.md'],
    })
    const finished = await done
    expect(maxActive).toBeLessThanOrEqual(2)
    expect(finished.status).toBe('partial_failed')
    expect(finished.items.map((i) => [path.basename(i.folderPath), i.status, i.missingFiles])).toEqual([
      ['proj-a', 'completed', []],
      ['proj-b', 'missing_outputs', ['REPORT.md']],
      ['proj-c', 'completed', []],
    ])
  })
})
