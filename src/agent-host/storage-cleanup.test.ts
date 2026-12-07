import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanStorageCandidates, scanStorageCandidates } from './storage-cleanup'

describe('storage-cleanup scanner and safe cleaner', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-storage-clean-'))
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('scans oversized threads.db tool rows, rotated logs, and cache, then safely cleans them', async () => {
    const stateDir = path.join(tmpDir, 'state')
    const logsDir = path.join(tmpDir, 'logs')
    const cacheDir = path.join(tmpDir, 'cache')
    await mkdir(stateDir, { recursive: true })
    await mkdir(logsDir, { recursive: true })
    await mkdir(cacheDir, { recursive: true })

    const db = new DatabaseSync(path.join(stateDir, 'threads.db'))
    db.exec(`
      CREATE TABLE entries (
        session_id TEXT NOT NULL,
        pos INTEGER NOT NULL,
        kind TEXT NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY (session_id, pos)
      );
    `)
    const bigTool = JSON.stringify({
      kind: 'tool',
      id: 't:1',
      title: 'Bash',
      toolKind: 'execute',
      status: 'completed',
      content: [{ type: 'markdown', markdown: 'log line\n'.repeat(10_000) }],
      locations: [],
      permission: null,
      permissionResult: null,
    })
    const userMsg = JSON.stringify({ kind: 'user', id: 'u:1', content: [{ type: 'text', text: 'keep me' }] })
    db.prepare('INSERT INTO entries VALUES (?, ?, ?, ?)').run('s1', 0, 'user', userMsg)
    db.prepare('INSERT INTO entries VALUES (?, ?, ?, ?)').run('s1', 1, 'tool', bigTool)
    db.close()

    await writeFile(path.join(logsDir, 'agent-host.1.log'), 'x'.repeat(20_000))
    await writeFile(path.join(logsDir, 'agent-host.log'), 'active')
    await writeFile(path.join(cacheDir, 'tmp.json'), 'y'.repeat(10_000))

    const scanned = await scanStorageCandidates({ userDataPath: tmpDir, logsDir })
    const threadsCand = scanned.candidates.find((c) => c.id === 'threads_oversized_tools')
    const logsCand = scanned.candidates.find((c) => c.id === 'rotated_logs')
    expect(threadsCand?.itemCount).toBe(1)
    expect(logsCand?.itemCount).toBe(1)
    expect(scanned.totalReclaimableBytes).toBeGreaterThan(25_000)

    const cleaned = await cleanStorageCandidates({
      userDataPath: tmpDir,
      logsDir,
      candidateIds: ['threads_oversized_tools', 'rotated_logs', 'http_cache'],
    })
    expect(cleaned.results.every((r) => r.ok)).toBe(true)
    expect(cleaned.results.find((r) => r.id === 'threads_oversized_tools')?.itemsProcessed).toBe(1)

    // Verify user message untouched and tool row compressed with KTGZ:
    const verifyDb = new DatabaseSync(path.join(stateDir, 'threads.db'), { readOnly: true })
    const keptUser = verifyDb.prepare('SELECT json FROM entries WHERE pos = 0').get() as { json: string }
    const compactedTool = verifyDb.prepare('SELECT json FROM entries WHERE pos = 1').get() as { json: string }
    verifyDb.close()
    expect(keptUser.json).toBe(userMsg)
    expect(compactedTool.json.startsWith('KTGZ:')).toBe(true)
    expect(compactedTool.json.length).toBeLessThan(bigTool.length * 0.2)
  })
})
