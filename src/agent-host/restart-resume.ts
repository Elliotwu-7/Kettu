// Persists active unfinished user sessions so closing (or crashing) and restarting Kettu
// automatically continues interrupted conversations on the next launch.

import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  isUpdateResumeSession,
  normalizeUpdateResumeSessions,
  UPDATE_RESUME_FUTURE_SKEW_MS,
  type UpdateResumeSession,
} from '@shared/update-resume'
import type { LogFn } from './storage'

export const RESTART_RESUME_FILE = 'restart-resume.json'

/** Keep interrupted sessions resumable across overnight / multi-day restarts (7 days). */
export const RESTART_RESUME_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

export interface RestartResumeFile {
  version: 1
  updatedAt: number
  sessions: UpdateResumeSession[]
}

export function parseRestartResumeFile(raw: unknown): RestartResumeFile | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const { version, updatedAt, sessions } = raw as Record<string, unknown>
  if (
    version !== 1 ||
    typeof updatedAt !== 'number' ||
    !Number.isFinite(updatedAt) ||
    updatedAt <= 0 ||
    !Array.isArray(sessions)
  ) {
    return null
  }
  return {
    version: 1,
    updatedAt,
    sessions: normalizeUpdateResumeSessions(sessions.filter(isUpdateResumeSession)),
  }
}

export function isFreshRestartResume(
  file: Pick<RestartResumeFile, 'updatedAt'>,
  now = Date.now(),
  maxAgeMs = RESTART_RESUME_MAX_AGE_MS,
): boolean {
  return file.updatedAt <= now + UPDATE_RESUME_FUTURE_SKEW_MS && now - file.updatedAt <= maxAgeMs
}

async function replaceFileSafe(tmpPath: string, dstPath: string): Promise<void> {
  try {
    await rename(tmpPath, dstPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (
      process.platform === 'win32' &&
      (code === 'EPERM' || code === 'EEXIST' || code === 'EACCES')
    ) {
      await copyFile(tmpPath, dstPath)
      await rm(tmpPath, { force: true }).catch(() => {})
      return
    }
    throw error
  }
}

function replaceFileSyncSafe(tmpPath: string, dstPath: string): void {
  try {
    renameSync(tmpPath, dstPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (
      process.platform === 'win32' &&
      (code === 'EPERM' || code === 'EEXIST' || code === 'EACCES')
    ) {
      copyFileSync(tmpPath, dstPath)
      try {
        rmSync(tmpPath, { force: true })
      } catch {
        // Best-effort temp cleanup.
      }
      return
    }
    throw error
  }
}

/**
 * Atomically writes the current unfinished user sessions to `restart-resume.json`, or removes the
 * file when no user session is actively running.
 */
export async function writeRestartResume(
  userDataPath: string,
  sessions: readonly UpdateResumeSession[],
  now = Date.now(),
): Promise<void> {
  const file = path.join(userDataPath, RESTART_RESUME_FILE)
  const normalized = normalizeUpdateResumeSessions(sessions)
  if (normalized.length === 0) {
    await rm(file, { force: true }).catch(() => {})
    return
  }
  await mkdir(userDataPath, { recursive: true })
  const payload: RestartResumeFile = {
    version: 1,
    updatedAt: now,
    sessions: normalized,
  }
  const tmp = `${file}.tmp.${process.pid}.${randomUUID()}`
  await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  await replaceFileSafe(tmp, file)
}

/** Synchronous variant used right before shutdown so normal exits always flush unfinished turns. */
export function saveRestartResumeSync(
  userDataPath: string,
  sessions: readonly UpdateResumeSession[],
  now = Date.now(),
): void {
  const file = path.join(userDataPath, RESTART_RESUME_FILE)
  const normalized = normalizeUpdateResumeSessions(sessions)
  if (normalized.length === 0) {
    try {
      rmSync(file, { force: true })
    } catch {
      // Ignore missing or busy file during shutdown.
    }
    return
  }
  try {
    mkdirSync(userDataPath, { recursive: true })
    const payload: RestartResumeFile = {
      version: 1,
      updatedAt: now,
      sessions: normalized,
    }
    const tmp = `${file}.tmp.${process.pid}.${randomUUID()}`
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    replaceFileSyncSafe(tmp, file)
  } catch {
    // Never block app shutdown if disk is read-only or unavailable.
  }
}

/**
 * Atomically claims and deletes `restart-resume.json` so each relaunch resumes unfinished sessions
 * at most once, even if startup crashes before recovery completes.
 */
export async function consumeRestartResume(
  userDataPath: string,
  options: {
    now?: number
    maxAgeMs?: number
    log?: LogFn
  } = {},
): Promise<RestartResumeFile | null> {
  const file = path.join(userDataPath, RESTART_RESUME_FILE)
  const claimed = `${file}.consuming-${process.pid}-${randomUUID()}`
  try {
    await rename(file, claimed)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return null
    options.log?.('warn', `Could not claim ${RESTART_RESUME_FILE}: ${(error as Error).message}`)
    await rm(file, { force: true }).catch(() => {})
    return null
  }

  let text: string
  try {
    text = await readFile(claimed, 'utf8')
  } catch (error) {
    options.log?.('warn', `Could not read ${RESTART_RESUME_FILE}: ${(error as Error).message}`)
    return null
  } finally {
    await rm(claimed, { force: true }).catch(() => {})
  }

  let raw: unknown
  try {
    raw = JSON.parse(text) as unknown
  } catch (error) {
    options.log?.(
      'warn',
      `Ignoring invalid JSON in ${RESTART_RESUME_FILE}: ${(error as Error).message}`,
    )
    return null
  }

  const parsed = parseRestartResumeFile(raw)
  if (!parsed) {
    options.log?.('warn', `Ignoring malformed ${RESTART_RESUME_FILE}`)
    return null
  }

  const now = options.now ?? Date.now()
  const maxAgeMs = options.maxAgeMs ?? RESTART_RESUME_MAX_AGE_MS
  if (!isFreshRestartResume(parsed, now, maxAgeMs)) {
    options.log?.(
      'info',
      `Ignoring stale ${RESTART_RESUME_FILE} saved at ${new Date(parsed.updatedAt).toISOString()}`,
    )
    return null
  }

  if (parsed.sessions.length === 0) return null
  return parsed
}
