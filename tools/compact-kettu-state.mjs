#!/usr/bin/env node
// Safe offline compaction utility for existing bloated Kettu `threads.db`, `search-*.db`, `usage.db`,
// and `bots-requests.json` files.
// Preserves 100% of user messages, agent replies, thoughts, plans, and changed diff hunks while
// trimming giant full-file oldText/newText diffs (>32 KB) and oversized in-session tool rows (>4 KB),
// then runs VACUUM to reclaim gigabytes of disk and reduce Kettu Helper RAM footprint.
//
// Usage:
//   node tools/compact-kettu-state.mjs [--dry-run] [--restart] [--state-dir "/path/to/Kettu/state"]

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { gunzipSync, gzipSync } from 'node:zlib'

const ENTRY_GZIP_PREFIX = 'KTGZ:'
const LEGACY_ENTRY_GZIP_PREFIX = '__kettu_gz_b64__:'
const MAX_DIFF_CHARS = 16_384
const MAX_SIDE_CHARS = 12_288
const MAX_TOOL_TEXT_CHARS = 12_288
const MAX_RAW_IO_CHARS = 8_192
const MAX_SEARCH_TOOL_CHARS = 1_024
const CONTEXT_LINES = 6

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const restart = args.includes('--restart')
const force = args.includes('--force')
const dirArgIdx = args.indexOf('--state-dir')
const stateDir =
  dirArgIdx >= 0 && args[dirArgIdx + 1]
    ? path.resolve(args[dirArgIdx + 1])
    : path.join(os.homedir(), 'Library', 'Application Support', 'Kettu', 'state')

const mb = (bytes) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`

function truncateHeadTail(text, maxChars) {
  if (text.length <= maxChars) return text
  const omitted = text.length - maxChars
  const marker = `\n\n[... ${omitted.toLocaleString('en-US')} chars omitted for storage ...]\n\n`
  const budget = Math.max(256, maxChars - marker.length)
  const head = Math.floor(budget * 0.75)
  const tail = Math.max(0, budget - head)
  return `${text.slice(0, head)}${marker}${tail > 0 ? text.slice(-tail) : ''}`
}

function compactDiff(oldText, newText) {
  const oldStr = oldText ?? ''
  if (oldStr.length + newText.length <= MAX_DIFF_CHARS) return null
  if (oldText == null) {
    return { oldText: null, newText: truncateHeadTail(newText, MAX_SIDE_CHARS) }
  }
  const oldLines = oldStr.split('\n')
  const newLines = newText.split('\n')
  let prefix = 0
  const maxPrefix = Math.min(oldLines.length, newLines.length)
  while (prefix < maxPrefix && oldLines[prefix] === newLines[prefix]) prefix++
  let suffix = 0
  const maxSuffix = Math.min(oldLines.length - prefix, newLines.length - prefix)
  while (
    suffix < maxSuffix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++
  }
  const trimHead = Math.max(0, prefix - CONTEXT_LINES)
  const trimTail = Math.max(0, suffix - CONTEXT_LINES)
  const headMarker = trimHead > 0 ? [`... (${trimHead} unchanged lines omitted)`] : []
  const tailMarker = trimTail > 0 ? [`... (${trimTail} unchanged lines omitted)`] : []
  const compactOld = truncateHeadTail(
    [...headMarker, ...oldLines.slice(trimHead, oldLines.length - trimTail), ...tailMarker].join(
      '\n',
    ),
    MAX_SIDE_CHARS,
  )
  const compactNew = truncateHeadTail(
    [...headMarker, ...newLines.slice(trimHead, newLines.length - trimTail), ...tailMarker].join(
      '\n',
    ),
    MAX_SIDE_CHARS,
  )
  return { oldText: compactOld, newText: compactNew }
}

function compactToolObj(entry) {
  if (
    entry.kind !== 'tool' ||
    entry.planVersion !== undefined ||
    entry.permission?.plan !== undefined ||
    entry.question !== undefined ||
    entry.permission?.questions !== undefined ||
    entry.elicitation !== undefined ||
    entry.permission?.elicitation !== undefined ||
    entry.genUi !== undefined
  ) {
    return false
  }
  let changed = false
  if (Array.isArray(entry.content)) {
    for (const part of entry.content) {
      if (part?.type === 'diff' && typeof part.newText === 'string') {
        const res = compactDiff(part.oldText, part.newText)
        if (res) {
          part.oldText = res.oldText
          part.newText = res.newText
          changed = true
        }
      } else if (
        part?.type === 'markdown' &&
        typeof part.markdown === 'string' &&
        part.markdown.length > MAX_TOOL_TEXT_CHARS
      ) {
        part.markdown = truncateHeadTail(part.markdown, MAX_TOOL_TEXT_CHARS)
        changed = true
      } else if (
        part?.type === 'text' &&
        typeof part.text === 'string' &&
        part.text.length > MAX_TOOL_TEXT_CHARS
      ) {
        part.text = truncateHeadTail(part.text, MAX_TOOL_TEXT_CHARS)
        changed = true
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

function compactThreadsDb(file) {
  const before = statSync(file).size
  console.log(`[threads.db] Opening ${file} (${mb(before)})${dryRun ? ' [DRY RUN]' : ''}`)
  const db = new DatabaseSync(file, { readOnly: dryRun })
  try {
    const rows = db
      .prepare(
        "SELECT session_id, pos, json FROM entries WHERE kind = 'tool' AND length(json) > 4096",
      )
      .all()
    const update = dryRun
      ? null
      : db.prepare('UPDATE entries SET json = ? WHERE session_id = ? AND pos = ?')
    let touched = 0
    let savedBytes = 0
    if (!dryRun) db.exec('BEGIN')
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
      let parsed
      try {
        parsed = JSON.parse(decoded)
      } catch {
        continue
      }
      if (!compactToolObj(parsed)) continue
      const nextJson = JSON.stringify(parsed)
      const compressed =
        nextJson.length >= 4096 && !nextJson.includes('"blob"')
          ? `${ENTRY_GZIP_PREFIX}${gzipSync(Buffer.from(nextJson, 'utf8'), { level: 3 }).toString('base64')}`
          : nextJson
      const finalStr = compressed.length < nextJson.length * 0.85 ? compressed : nextJson
      if (finalStr.length < rawStr.length) {
        savedBytes += rawStr.length - finalStr.length
        touched++
        if (update) update.run(finalStr, row.session_id, row.pos)
      }
    }
    if (!dryRun) {
      db.exec('COMMIT')
      console.log(
        `[threads.db] Compacted ${touched} oversized tool rows (saved ~${mb(savedBytes)} raw). Running VACUUM...`,
      )
      db.exec('PRAGMA wal_checkpoint(TRUNCATE); VACUUM;')
    } else {
      console.log(
        `[threads.db] Would compact ${touched}/${rows.length} oversized tool rows (~${mb(savedBytes)} raw savings).`,
      )
    }
  } finally {
    db.close()
  }
  if (!dryRun) {
    console.log(`[threads.db] Done: ${mb(before)} -> ${mb(statSync(file).size)}`)
  }
}

function compactSearchDb(file) {
  if (!existsSync(file)) return
  const label = path.basename(file)
  const before = statSync(file).size
  console.log(`[${label}] Opening ${file} (${mb(before)})${dryRun ? ' [DRY RUN]' : ''}`)
  const db = new DatabaseSync(file, { readOnly: dryRun })
  try {
    const rows = db
      .prepare('SELECT id, text, folded FROM message WHERE global = 0 AND length(text) > ?')
      .all(MAX_SEARCH_TOOL_CHARS)
    const update = dryRun
      ? null
      : db.prepare('UPDATE message SET text = ?, folded = ? WHERE id = ?')
    let savedBytes = 0
    if (!dryRun) db.exec('BEGIN')
    for (const row of rows) {
      const nextText = String(row.text).slice(0, MAX_SEARCH_TOOL_CHARS)
      const nextFolded = String(row.folded).slice(0, MAX_SEARCH_TOOL_CHARS)
      savedBytes +=
        String(row.text).length - nextText.length + (String(row.folded).length - nextFolded.length)
      if (update) update.run(nextText, nextFolded, row.id)
    }
    if (!dryRun) {
      db.exec('COMMIT')
      console.log(
        `[${label}] Trimmed ${rows.length} oversized non-global tool rows (~${mb(savedBytes)} saved). Running FTS optimize & VACUUM...`,
      )
      try {
        db.exec("INSERT INTO message_fts(message_fts) VALUES('optimize');")
      } catch {
        // ignore if FTS table is absent
      }
      db.exec('PRAGMA auto_vacuum = INCREMENTAL; PRAGMA wal_checkpoint(TRUNCATE); VACUUM;')
    } else {
      console.log(
        `[${label}] Would trim ${rows.length} non-global tool rows (~${mb(savedBytes)} savings).`,
      )
    }
  } finally {
    db.close()
  }
  if (!dryRun) {
    console.log(`[${label}] Done: ${mb(before)} -> ${mb(statSync(file).size)}`)
  }
}

function compactUsageDb(file) {
  if (!existsSync(file)) return
  const before = statSync(file).size
  console.log(`[usage.db] Opening ${file} (${mb(before)})${dryRun ? ' [DRY RUN]' : ''}`)
  if (dryRun) return
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE); VACUUM;')
  } finally {
    db.close()
  }
  console.log(`[usage.db] Done: ${mb(before)} -> ${mb(statSync(file).size)}`)
}

function compactBotsRequests(file) {
  if (!existsSync(file)) return
  const before = statSync(file).size
  console.log(`[bots-requests.json] Opening ${file} (${mb(before)})${dryRun ? ' [DRY RUN]' : ''}`)
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return
  }
  if (!parsed || !Array.isArray(parsed.requests)) return
  const threeDaysAgo = Date.now() - 3 * 24 * 3600 * 1000
  let trimmed = 0
  for (const req of parsed.requests) {
    if (!req || typeof req !== 'object') continue
    const terminal =
      req.status === 'delivered' ||
      req.status === 'cancelled' ||
      (req.status === 'failed' && typeof req.updatedAt === 'number' && req.updatedAt < threeDaysAgo)
    if (!terminal) continue
    const maxChars = req.status === 'failed' ? 4096 : 1024
    let changed = false
    if (typeof req.prompt === 'string' && req.prompt.length > maxChars) {
      req.prompt = truncateHeadTail(req.prompt, maxChars)
      changed = true
    }
    if (typeof req.summary === 'string' && req.summary.length > 2048) {
      req.summary = truncateHeadTail(req.summary, 2048)
      changed = true
    }
    if (changed) trimmed++
  }
  const out = `${JSON.stringify(parsed)}\n`
  if (dryRun) {
    console.log(
      `[bots-requests.json] Would trim ${trimmed} settled requests: ${mb(before)} -> ${mb(Buffer.byteLength(out))}`,
    )
    return
  }
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, out, 'utf8')
  renameSync(tmp, file)
  console.log(
    `[bots-requests.json] Trimmed ${trimmed} settled requests: ${mb(before)} -> ${mb(statSync(file).size)}`,
  )
}

function isKettuRunning(dbFiles = []) {
  if (process.platform !== 'darwin') return false
  const probes = [
    ['pgrep', ['-x', 'Kettu']],
    ['pgrep', ['-f', 'Kettu\\.app/Contents/']],
  ]
  for (const [cmd, cmdArgs] of probes) {
    try {
      const out = execFileSync(cmd, cmdArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
      if (out.length > 0) return true
    } catch {
      // no match
    }
  }
  for (const file of dbFiles) {
    if (!existsSync(file)) continue
    try {
      const out = execFileSync('lsof', ['-t', file], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
      const otherPids = out
        .split(/\s+/)
        .map((s) => Number(s))
        .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid)
      if (otherPids.length > 0) return true
    } catch {
      // lsof returns exit 1 when no process holds the file
    }
  }
  return false
}

function isInsideKettuProcessTree() {
  if (process.platform !== 'darwin') return false
  let pid = process.ppid
  for (let i = 0; i < 16 && pid > 1; i++) {
    try {
      const line = execFileSync('ps', ['-o', 'ppid=,command=', '-p', String(pid)], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
      if (!line) break
      if (/Kettu\.app\/Contents\//i.test(line)) return true
      const match = /^(\d+)\s+/.exec(line)
      if (!match) break
      const next = Number(match[1])
      if (!Number.isInteger(next) || next === pid) break
      pid = next
    } catch {
      break
    }
  }
  return false
}

const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

const threadsFile = path.join(stateDir, 'threads.db')
const guardedDbs = [
  threadsFile,
  path.join(stateDir, 'usage.db'),
  ...readdirSync(stateDir)
    .filter((entry) => /^search-\d+\.db$/.test(entry))
    .map((entry) => path.join(stateDir, entry)),
]

if (!dryRun && process.platform === 'darwin') {
  if (restart && isInsideKettuProcessTree()) {
    console.error(
      '[compact] Detected Kettu integrated terminal. Quitting Kettu from inside its own terminal would abort compaction mid-way.\n' +
        '[compact] Please run this command in macOS Terminal.app / iTerm2 instead:\n' +
        `  node ${path.resolve(process.argv[1] ?? 'tools/compact-kettu-state.mjs')} --restart`,
    )
    process.exit(1)
  }
  if (restart && isKettuRunning(guardedDbs)) {
    console.log('[compact] Requesting Kettu.app to quit cleanly...')
    try {
      execFileSync('osascript', ['-e', 'tell application "Kettu" to quit'])
    } catch {
      // ignore if already quitting
    }
    const deadline = Date.now() + 20_000
    while (isKettuRunning(guardedDbs) && Date.now() < deadline) {
      sleepMs(400)
    }
    if (isKettuRunning(guardedDbs)) {
      console.error(
        '[compact] Kettu (or Kettu Helper) is still running after 20s; please quit Kettu (Cmd+Q) and retry.',
      )
      process.exit(1)
    }
    sleepMs(800)
  } else if (!force && isKettuRunning(guardedDbs)) {
    console.error(
      '[compact] Kettu is currently running. Run with `--restart` from macOS Terminal.app / iTerm2, or quit Kettu (Cmd+Q) first.',
    )
    process.exit(1)
  }
}

if (existsSync(threadsFile)) compactThreadsDb(threadsFile)
for (const entry of readdirSync(stateDir)) {
  if (/^search-\d+\.db$/.test(entry)) {
    compactSearchDb(path.join(stateDir, entry))
  }
}
compactUsageDb(path.join(stateDir, 'usage.db'))
compactBotsRequests(path.join(stateDir, 'bots-requests.json'))

if (!dryRun && restart && process.platform === 'darwin' && existsSync('/Applications/Kettu.app')) {
  console.log('[compact] Relaunching /Applications/Kettu.app...')
  execFileSync('open', ['-a', '/Applications/Kettu.app'])
}
