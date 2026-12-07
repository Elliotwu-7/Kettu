// Scannable local storage analyzer and safe online cleanup engine for Kettu userDataPath.
// Reclaims bloated tool payloads, search tool rows, rotated logs, caches, and update staging files
// without ever modifying user messages, agent replies, or active credentials.

import { readdir, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { gunzipSync, gzipSync } from 'node:zlib'
import type {
  StorageCleanResult,
  StorageCleanupCandidate,
  StorageCleanupCandidateId,
  StorageScanResult,
} from '@shared/storage-cleanup'

const ENTRY_GZIP_PREFIX = 'KTGZ:'
const LEGACY_ENTRY_GZIP_PREFIX = '__kettu_gz_b64__:'
const MAX_DIFF_CHARS = 32_768
const MAX_TOOL_TEXT_CHARS = 32_768
const MAX_RAW_IO_CHARS = 16_384
const MAX_SEARCH_TOOL_CHARS = 4_096

async function fileSize(filePath: string): Promise<number> {
  try {
    const info = await stat(filePath)
    return info.isFile() ? info.size : 0
  } catch {
    return 0
  }
}

async function dirStats(dirPath: string): Promise<{ bytes: number; count: number }> {
  let bytes = 0
  let count = 0
  try {
    const entries = await readdir(dirPath, { withFileTypes: true })
    for (const entry of entries) {
      const full = path.join(dirPath, entry.name)
      if (entry.isDirectory()) {
        const sub = await dirStats(full)
        bytes += sub.bytes
        count += sub.count
      } else if (entry.isFile()) {
        bytes += await fileSize(full)
        count += 1
      }
    }
  } catch {
    // Missing directory is fine.
  }
  return { bytes, count }
}

function defaultLogsDir(userDataPath: string): string {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Logs', path.basename(userDataPath))
  }
  return path.join(userDataPath, 'logs')
}

function truncateHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const omitted = text.length - maxChars
  const marker = `\n\n[... ${omitted.toLocaleString('en-US')} chars omitted for storage ...]\n\n`
  const budget = Math.max(256, maxChars - marker.length)
  const head = Math.floor(budget * 0.75)
  const tail = Math.max(0, budget - head)
  return `${text.slice(0, head)}${marker}${tail > 0 ? text.slice(-tail) : ''}`
}

function compactToolObject(entry: Record<string, unknown>): boolean {
  if (
    entry.kind !== 'tool' ||
    entry.planVersion !== undefined ||
    entry.question !== undefined ||
    entry.elicitation !== undefined
  ) {
    return false
  }
  let changed = false
  if (Array.isArray(entry.content)) {
    for (const block of entry.content) {
      if (!block || typeof block !== 'object') continue
      const b = block as Record<string, unknown>
      if (b.type === 'markdown' && typeof b.markdown === 'string' && b.markdown.length > MAX_TOOL_TEXT_CHARS) {
        b.markdown = truncateHeadTail(b.markdown, MAX_TOOL_TEXT_CHARS)
        changed = true
      } else if (b.type === 'text' && typeof b.text === 'string' && b.text.length > MAX_TOOL_TEXT_CHARS) {
        b.text = truncateHeadTail(b.text, MAX_TOOL_TEXT_CHARS)
        changed = true
      } else if (b.type === 'diff' && typeof b.newText === 'string') {
        const oldLen = typeof b.oldText === 'string' ? b.oldText.length : 0
        if (oldLen + b.newText.length > MAX_DIFF_CHARS) {
          if (typeof b.oldText === 'string' && b.oldText.length > MAX_DIFF_CHARS) {
            b.oldText = truncateHeadTail(b.oldText, MAX_DIFF_CHARS)
          }
          if (b.newText.length > MAX_DIFF_CHARS) {
            b.newText = truncateHeadTail(b.newText, MAX_DIFF_CHARS)
          }
          changed = true
        }
      }
    }
  }
  if (typeof entry.rawInput === 'string' && entry.rawInput.length > MAX_RAW_IO_CHARS) {
    entry.rawInput = truncateHeadTail(entry.rawInput, MAX_RAW_IO_CHARS)
    changed = true
  }
  if (typeof entry.rawOutput === 'string' && entry.rawOutput.length > MAX_RAW_IO_CHARS) {
    entry.rawOutput = truncateHeadTail(entry.rawOutput, MAX_RAW_IO_CHARS)
    changed = true
  }
  return changed
}

async function listRotatedLogs(logsDir: string): Promise<{ files: string[]; bytes: number }> {
  const files: string[] = []
  let bytes = 0
  try {
    const entries = await readdir(logsDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isFile()) continue
      if (/\.\d+\.log$/i.test(entry.name) || /\.old\.log$/i.test(entry.name)) {
        const full = path.join(logsDir, entry.name)
        files.push(full)
        bytes += await fileSize(full)
      }
    }
  } catch {
    // Missing logs dir is fine.
  }
  return { files, bytes }
}

/** Scans Kettu's data directory and returns all safely cleanable storage candidates. */
export async function scanStorageCandidates(params: {
  userDataPath: string
  logsDir?: string
}): Promise<StorageScanResult> {
  const stateDir = path.join(params.userDataPath, 'state')
  const threadsFile = path.join(stateDir, 'threads.db')
  const searchFile = path.join(stateDir, 'search-2.db')
  const logsDir = params.logsDir ?? defaultLogsDir(params.userDataPath)
  const cacheDir = path.join(params.userDataPath, 'cache')
  const updatesDir = path.join(params.userDataPath, 'updates')

  const candidates: StorageCleanupCandidate[] = []

  // 1. threads.db oversized tool rows + WAL
  const threadsSize =
    (await fileSize(threadsFile)) +
    (await fileSize(`${threadsFile}-wal`)) +
    (await fileSize(`${threadsFile}-shm`))
  let threadRows = 0
  let threadReclaim = 0
  if (threadsSize > 0) {
    try {
      const db = new DatabaseSync(threadsFile, { readOnly: true })
      try {
        const row = db
          .prepare(
            "SELECT COUNT(*) AS cnt, COALESCE(SUM(length(json)), 0) AS bytes FROM entries WHERE kind = 'tool' AND length(json) > 32768",
          )
          .get() as { cnt?: number; bytes?: number } | undefined
        threadRows = Number(row?.cnt ?? 0)
        threadReclaim = Math.round(Number(row?.bytes ?? 0) * 0.7)
      } finally {
        db.close()
      }
    } catch {
      // Skip if locked or missing schema.
    }
  }
  candidates.push({
    id: 'threads_oversized_tools',
    title: '历史超大工具输出压缩（threads.db）',
    description: '对历史会话中超过 32KB 的大工具日志与全量 diff 做头尾裁剪与 KTGZ 压缩，保留 100% 用户消息与 AI 回复。',
    sizeBytes: threadsSize,
    reclaimableBytes: threadReclaim,
    itemCount: threadRows,
    safeOnline: true,
  })

  // 2. search-2.db oversized non-global tool rows
  const searchSize =
    (await fileSize(searchFile)) +
    (await fileSize(`${searchFile}-wal`)) +
    (await fileSize(`${searchFile}-shm`))
  let searchRows = 0
  let searchReclaim = 0
  if (searchSize > 0) {
    try {
      const db = new DatabaseSync(searchFile, { readOnly: true })
      try {
        const row = db
          .prepare(
            'SELECT COUNT(*) AS cnt, COALESCE(SUM(length(text) + length(folded) - 8192), 0) AS bytes FROM message WHERE global = 0 AND length(text) > ?',
          )
          .get(MAX_SEARCH_TOOL_CHARS) as { cnt?: number; bytes?: number } | undefined
        searchRows = Number(row?.cnt ?? 0)
        searchReclaim = Math.max(0, Number(row?.bytes ?? 0))
      } finally {
        db.close()
      }
    } catch {
      // Ignore schema differences.
    }
  }
  candidates.push({
    id: 'search_oversized_tools',
    title: '搜索索引超长工具文本裁剪（search-2.db）',
    description: '裁剪搜索索引中超长的非全局工具输出，保留前 4KB 关键词并大幅缩小搜索库体积。',
    sizeBytes: searchSize,
    reclaimableBytes: searchReclaim,
    itemCount: searchRows,
    safeOnline: true,
  })

  // 3. Rotated logs (*.1.log, *.2.log)
  const rotated = await listRotatedLogs(logsDir)
  candidates.push({
    id: 'rotated_logs',
    title: '历史轮转日志',
    description: '清理已归档的旧日志轮转文件（*.1.log / *.2.log），不影响当前正在写入的日志。',
    sizeBytes: rotated.bytes,
    reclaimableBytes: rotated.bytes,
    itemCount: rotated.files.length,
    safeOnline: true,
  })

  // 4. Local cache dir
  const cacheStats = await dirStats(cacheDir)
  candidates.push({
    id: 'http_cache',
    title: '本地模板与元数据缓存',
    description: '清理可自动重新拉取的本地缓存目录（cache/）。',
    sizeBytes: cacheStats.bytes,
    reclaimableBytes: cacheStats.bytes,
    itemCount: cacheStats.count,
    safeOnline: true,
  })

  // 5. Stale downloaded updates
  const updatesStats = await dirStats(updatesDir)
  candidates.push({
    id: 'stale_updates',
    title: '历史更新包残留（updates/）',
    description: '清理已安装完毕后残留的旧版安装更新包。',
    sizeBytes: updatesStats.bytes,
    reclaimableBytes: updatesStats.bytes,
    itemCount: updatesStats.count,
    safeOnline: true,
  })

  return {
    scannedAt: Date.now(),
    totalSizeBytes: candidates.reduce((acc, c) => acc + c.sizeBytes, 0),
    totalReclaimableBytes: candidates.reduce((acc, c) => acc + c.reclaimableBytes, 0),
    candidates,
  }
}

/** Runs safe online cleanup for the selected candidate IDs. */
export async function cleanStorageCandidates(params: {
  userDataPath: string
  logsDir?: string
  candidateIds: readonly StorageCleanupCandidateId[]
}): Promise<StorageCleanResult> {
  const stateDir = path.join(params.userDataPath, 'state')
  const threadsFile = path.join(stateDir, 'threads.db')
  const searchFile = path.join(stateDir, 'search-2.db')
  const logsDir = params.logsDir ?? defaultLogsDir(params.userDataPath)
  const cacheDir = path.join(params.userDataPath, 'cache')
  const updatesDir = path.join(params.userDataPath, 'updates')

  const selected = new Set(params.candidateIds)
  const results: StorageCleanResult['results'] = []

  if (selected.has('threads_oversized_tools')) {
    try {
      const before = (await fileSize(threadsFile)) + (await fileSize(`${threadsFile}-wal`))
      let processed = 0
      if (before > 0) {
        const db = new DatabaseSync(threadsFile)
        try {
          db.exec('PRAGMA busy_timeout = 5000;')
          const rows = db
            .prepare("SELECT session_id, pos, json FROM entries WHERE kind = 'tool' AND length(json) > 32768")
            .all() as { session_id: string; pos: number; json: string }[]
          const update = db.prepare('UPDATE entries SET json = ? WHERE session_id = ? AND pos = ?')
          db.exec('BEGIN')
          for (const row of rows) {
            const rawStr = String(row.json)
            const gzPrefix = rawStr.startsWith(ENTRY_GZIP_PREFIX)
              ? ENTRY_GZIP_PREFIX
              : rawStr.startsWith(LEGACY_ENTRY_GZIP_PREFIX)
                ? LEGACY_ENTRY_GZIP_PREFIX
                : null
            const decoded = gzPrefix
              ? gunzipSync(Buffer.from(rawStr.slice(gzPrefix.length), 'base64')).toString('utf8')
              : rawStr
            let parsed: Record<string, unknown>
            try {
              parsed = JSON.parse(decoded) as Record<string, unknown>
            } catch {
              continue
            }
            if (!compactToolObject(parsed)) continue
            const nextJson = JSON.stringify(parsed)
            const compressed =
              nextJson.length >= 4096 && !nextJson.includes('"blob"')
                ? `${ENTRY_GZIP_PREFIX}${gzipSync(Buffer.from(nextJson, 'utf8'), { level: 3 }).toString('base64')}`
                : nextJson
            const finalStr = compressed.length < nextJson.length * 0.85 ? compressed : nextJson
            if (finalStr.length < rawStr.length) {
              update.run(finalStr, row.session_id, row.pos)
              processed++
            }
          }
          db.exec('COMMIT')
          db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
          if (processed > 0) db.exec('PRAGMA incremental_vacuum;')
        } finally {
          db.close()
        }
      }
      const after = (await fileSize(threadsFile)) + (await fileSize(`${threadsFile}-wal`))
      results.push({
        id: 'threads_oversized_tools',
        ok: true,
        reclaimedBytes: Math.max(0, before - after),
        itemsProcessed: processed,
      })
    } catch (error) {
      results.push({
        id: 'threads_oversized_tools',
        ok: false,
        reclaimedBytes: 0,
        itemsProcessed: 0,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  if (selected.has('search_oversized_tools')) {
    try {
      const before = (await fileSize(searchFile)) + (await fileSize(`${searchFile}-wal`))
      let processed = 0
      if (before > 0) {
        const db = new DatabaseSync(searchFile)
        try {
          db.exec('PRAGMA busy_timeout = 5000;')
          const rows = db
            .prepare('SELECT id, text, folded FROM message WHERE global = 0 AND length(text) > ?')
            .all(MAX_SEARCH_TOOL_CHARS) as { id: number; text: string; folded: string }[]
          const update = db.prepare('UPDATE message SET text = ?, folded = ? WHERE id = ?')
          db.exec('BEGIN')
          for (const row of rows) {
            update.run(
              String(row.text).slice(0, MAX_SEARCH_TOOL_CHARS),
              String(row.folded).slice(0, MAX_SEARCH_TOOL_CHARS),
              row.id,
            )
            processed++
          }
          db.exec('COMMIT')
          db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
          if (processed > 0) db.exec('PRAGMA incremental_vacuum;')
        } finally {
          db.close()
        }
      }
      const after = (await fileSize(searchFile)) + (await fileSize(`${searchFile}-wal`))
      results.push({
        id: 'search_oversized_tools',
        ok: true,
        reclaimedBytes: Math.max(0, before - after),
        itemsProcessed: processed,
      })
    } catch (error) {
      results.push({
        id: 'search_oversized_tools',
        ok: false,
        reclaimedBytes: 0,
        itemsProcessed: 0,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  if (selected.has('rotated_logs')) {
    try {
      const rotated = await listRotatedLogs(logsDir)
      for (const file of rotated.files) {
        await rm(file, { force: true })
      }
      results.push({
        id: 'rotated_logs',
        ok: true,
        reclaimedBytes: rotated.bytes,
        itemsProcessed: rotated.files.length,
      })
    } catch (error) {
      results.push({
        id: 'rotated_logs',
        ok: false,
        reclaimedBytes: 0,
        itemsProcessed: 0,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  if (selected.has('http_cache')) {
    try {
      const stats = await dirStats(cacheDir)
      await rm(cacheDir, { recursive: true, force: true })
      results.push({
        id: 'http_cache',
        ok: true,
        reclaimedBytes: stats.bytes,
        itemsProcessed: stats.count,
      })
    } catch (error) {
      results.push({
        id: 'http_cache',
        ok: false,
        reclaimedBytes: 0,
        itemsProcessed: 0,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  if (selected.has('stale_updates')) {
    try {
      const stats = await dirStats(updatesDir)
      await rm(updatesDir, { recursive: true, force: true })
      results.push({
        id: 'stale_updates',
        ok: true,
        reclaimedBytes: stats.bytes,
        itemsProcessed: stats.count,
      })
    } catch (error) {
      results.push({
        id: 'stale_updates',
        ok: false,
        reclaimedBytes: 0,
        itemsProcessed: 0,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return {
    cleanedAt: Date.now(),
    reclaimedBytes: results.reduce((acc, r) => acc + r.reclaimedBytes, 0),
    results,
  }
}
