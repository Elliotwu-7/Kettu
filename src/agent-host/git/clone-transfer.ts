// Git repository cloning (GitHub/Gitee/URL) and chunked cross-device project transfer
// (git bundle for git repos with remote restoration, plus pure-TS ustar tar.gz fallback).

import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import {
  mkdir,
  open,
  readdir,
  readFile,
  rm,
  stat,
  unlink,
  writeFile,
  type FileHandle,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { gunzip, gzip } from 'node:zlib'
import { promisify } from 'node:util'
import type {
  GitCloneResult,
  GitForgeKind,
  PreparedProjectTransfer,
  ProjectTransferFormat,
} from '@shared/git'
import { readRemotes } from './branches'
import { failureText, type Exec } from './exec'
import { giteeGitAuthArgs, sanitizeGiteeLog, type GiteeAuthInfo } from './gitee'
import { logOf } from './operations'

const gzipAsync = promisify(gzip)
const gunzipAsync = promisify(gunzip)

export const CLONE_TIMEOUT_MS = 10 * 60_000
export const BUNDLE_TIMEOUT_MS = 5 * 60_000
export const TRANSFER_CHUNK_MAX_BYTES = 4 * 1024 * 1024
export const MAX_TRANSFER_BYTES = 512 * 1024 * 1024
const TRANSFER_TTL_MS = 15 * 60_000

const SKIP_ARCHIVE_DIRS = new Set([
  'node_modules',
  '.git',
  '.venv',
  'venv',
  '__pycache__',
  'dist',
  'build',
  'target',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '.gradle',
  'Pods',
])

const SHORTHAND_REPO = /^([A-Za-z0-9][\w.-]*)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/
const SAFE_CLONE_SCHEME = /^(?:https?|ssh|git):\/\//i
const SAFE_SCP_URL = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:[^\s]+$/

/** Normalizes a repository URL or `owner/repo` shorthand into a safe git clone URL. */
export function normalizeCloneUrl(input: string, forge: GitForgeKind = 'github'): string {
  const trimmed = input.trim()
  if (!trimmed || trimmed.startsWith('-') || /[\s\0]/.test(trimmed)) {
    throw new Error('Invalid repository URL')
  }
  const shorthand = SHORTHAND_REPO.exec(trimmed)
  if (shorthand) {
    const host = forge === 'gitee' ? 'gitee.com' : 'github.com'
    return `https://${host}/${shorthand[1]!}/${shorthand[2]!}.git`
  }
  if (SAFE_CLONE_SCHEME.test(trimmed)) {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      throw new Error('Invalid repository URL')
    }
    if (!parsed.hostname) throw new Error('Invalid repository URL')
    return trimmed
  }
  if (SAFE_SCP_URL.test(trimmed) && !trimmed.includes('://')) {
    return trimmed
  }
  throw new Error('Unsupported repository URL scheme (use https://, ssh://, git@host:owner/repo, or owner/repo)')
}

/** Derives a clean default folder name from a git URL or `owner/repo` string. */
export function repoFolderNameFromUrl(input: string): string {
  const trimmed = input.trim().replace(/[\\/]+$/, '')
  const last = trimmed.split(/[/:]/).pop() ?? ''
  const withoutGit = last.replace(/\.git$/i, '')
  const clean = withoutGit.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, '')
  return clean || 'repository'
}

async function ensureEmptyOrMissingTarget(targetDir: string): Promise<string> {
  const resolved = path.resolve(targetDir)
  try {
    const info = await stat(resolved)
    if (!info.isDirectory()) {
      throw new Error(`Destination already exists and is not a directory: ${resolved}`)
    }
    const entries = await readdir(resolved)
    if (entries.length > 0) {
      throw new Error(`Destination directory already exists and is not empty: ${resolved}`)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return resolved
}

/** Clones a GitHub, Gitee, or arbitrary git repository into `targetDir`. */
export async function cloneRepository(
  exec: Exec,
  options: {
    url: string
    targetDir: string
    branch?: string
    forge?: GitForgeKind
    giteeAuth?: GiteeAuthInfo | null
  },
): Promise<GitCloneResult> {
  const normalizedUrl = normalizeCloneUrl(options.url, options.forge)
  const resolvedTarget = await ensureEmptyOrMissingTarget(options.targetDir)
  const parentDir = path.dirname(resolvedTarget)
  await mkdir(parentDir, { recursive: true })

  const authArgs = giteeGitAuthArgs(normalizedUrl, options.giteeAuth ?? null)
  const branch = options.branch?.trim()
  if (branch && (branch.startsWith('-') || /[\s\0]/.test(branch))) {
    throw new Error(`Invalid branch name: ${branch}`)
  }
  const args = [
    ...authArgs,
    'clone',
    ...(branch ? ['--branch', branch] : []),
    '--',
    normalizedUrl,
    resolvedTarget,
  ]
  const result = await exec('git', args, { cwd: parentDir, timeoutMs: CLONE_TIMEOUT_MS })
  const log = sanitizeGiteeLog(logOf(result), options.giteeAuth?.token)
  if (result.failure === 'timeout') {
    throw new Error(`git clone timed out after ${CLONE_TIMEOUT_MS / 1000} s\n${log}`.trim())
  }
  if (result.failure !== null || result.code !== 0) {
    throw new Error(log || failureText(result))
  }
  return { path: resolvedTarget, log }
}

// ---- Minimal POSIX ustar tar + gzip (pure TypeScript, cross-platform macOS/Linux/Windows)

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const str = Math.max(0, Math.floor(value)).toString(8).padStart(length - 1, '0')
  buf.write(str.slice(-(length - 1)), offset, length - 1, 'ascii')
  buf[offset + length - 1] = 0
}

function makeTarHeader(relPath: string, size: number, mode: number, mtimeSec: number, typeFlag: '0' | '5'): Buffer {
  const header = Buffer.alloc(512, 0)
  const posixPath = relPath.replace(/\\/g, '/')
  let name = posixPath
  let prefix = ''
  if (Buffer.byteLength(posixPath, 'utf8') > 100) {
    const slash = posixPath.lastIndexOf('/')
    if (slash > 0 && slash <= 155 && Buffer.byteLength(posixPath.slice(slash + 1), 'utf8') <= 100) {
      prefix = posixPath.slice(0, slash)
      name = posixPath.slice(slash + 1)
    } else {
      throw new Error(`Archive path too long: ${posixPath}`)
    }
  }
  header.write(name, 0, 100, 'utf8')
  writeOctal(header, 100, 8, mode & 0o777)
  writeOctal(header, 108, 8, 0)
  writeOctal(header, 116, 8, 0)
  writeOctal(header, 124, 12, size)
  writeOctal(header, 136, 12, mtimeSec)
  header.fill(0x20, 148, 156) // checksum placeholder spaces
  header.write(typeFlag, 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  if (prefix) header.write(prefix, 345, 155, 'utf8')

  let checksum = 0
  for (let i = 0; i < 512; i++) checksum += header[i]!
  const chkStr = checksum.toString(8).padStart(6, '0')
  header.write(chkStr, 148, 6, 'ascii')
  header[154] = 0
  header[155] = 0x20
  return header
}

function pad512(size: number): number {
  const rem = size % 512
  return rem === 0 ? 0 : 512 - rem
}

/** Packs a directory into a `.tar.gz` file, skipping heavy build/dependency folders. */
export async function packDirectoryToTarGz(sourceDir: string, outFile: string): Promise<number> {
  const chunks: Buffer[] = []
  let totalRaw = 0

  const walk = async (absDir: string, relDir: string): Promise<void> => {
    const entries = await readdir(absDir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const name = entry.name
      const rel = relDir ? `${relDir}/${name}` : name
      const abs = path.join(absDir, name)
      if (entry.isDirectory()) {
        if (SKIP_ARCHIVE_DIRS.has(name)) continue
        const info = await stat(abs)
        chunks.push(makeTarHeader(`${rel}/`, 0, 0o755, Math.floor(info.mtimeMs / 1000), '5'))
        await walk(abs, rel)
      } else if (entry.isFile()) {
        const info = await stat(abs)
        totalRaw += info.size
        if (totalRaw > MAX_TRANSFER_BYTES) {
          throw new Error('Project archive exceeds the 512 MiB transfer limit')
        }
        const content = await readFile(abs)
        chunks.push(
          makeTarHeader(rel, content.length, info.mode || 0o644, Math.floor(info.mtimeMs / 1000), '0'),
        )
        chunks.push(content)
        const pad = pad512(content.length)
        if (pad > 0) chunks.push(Buffer.alloc(pad, 0))
      }
    }
  }

  await walk(sourceDir, '')
  chunks.push(Buffer.alloc(1024, 0)) // end-of-archive blocks
  const compressed = await gzipAsync(Buffer.concat(chunks))
  await writeFile(outFile, compressed)
  return compressed.length
}

function readTarString(buf: Buffer, offset: number, length: number): string {
  let end = offset
  const max = offset + length
  while (end < max && buf[end] !== 0) end++
  return buf.toString('utf8', offset, end)
}

function readTarOctal(buf: Buffer, offset: number, length: number): number {
  const raw = readTarString(buf, offset, length).trim()
  if (!raw) return 0
  const parsed = Number.parseInt(raw, 8)
  return Number.isFinite(parsed) ? parsed : 0
}

/** Extracts a `.tar.gz` file produced by `packDirectoryToTarGz` safely into `targetDir`. */
export async function extractTarGzToDirectory(archiveFile: string, targetDir: string): Promise<void> {
  const compressed = await readFile(archiveFile)
  const tar = await gunzipAsync(compressed)
  const resolvedRoot = path.resolve(targetDir)
  await mkdir(resolvedRoot, { recursive: true })

  let offset = 0
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    let allZero = true
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false
        break
      }
    }
    if (allZero) break
    offset += 512

    const name = readTarString(header, 0, 100)
    const prefix = readTarString(header, 345, 155)
    const fullRel = prefix ? `${prefix}/${name}` : name
    const size = readTarOctal(header, 124, 12)
    const typeFlag = String.fromCharCode(header[156] || 0x30)

    if (!fullRel || fullRel.includes('\0') || fullRel.startsWith('/') || fullRel.startsWith('\\')) {
      throw new Error(`Unsafe path in archive: ${fullRel}`)
    }
    const normalized = path.posix.normalize(fullRel.replace(/\\/g, '/'))
    if (normalized === '..' || normalized.startsWith('../')) {
      throw new Error(`Path traversal in archive: ${fullRel}`)
    }

    const dest = path.resolve(resolvedRoot, normalized)
    const relCheck = path.relative(resolvedRoot, dest)
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw new Error(`Archive entry escapes target directory: ${fullRel}`)
    }

    const dataEnd = offset + size
    if (dataEnd > tar.length) throw new Error('Truncated project archive')

    if (typeFlag === '5' || fullRel.endsWith('/')) {
      await mkdir(dest, { recursive: true })
    } else if (typeFlag === '0' || typeFlag === '\0') {
      await mkdir(path.dirname(dest), { recursive: true })
      await writeFile(dest, tar.subarray(offset, dataEnd))
    }

    offset = dataEnd + pad512(size)
  }
}

// ---- Outgoing & Incoming transfer session manager

interface OutgoingTransfer {
  filePath: string
  size: number
  handle: FileHandle | null
  timer: ReturnType<typeof setTimeout>
}

interface IncomingTransfer {
  filePath: string
  targetDir: string
  format: ProjectTransferFormat
  headBranch: string | null
  remotes: Array<{ name: string; url: string }>
  stream: ReturnType<typeof createWriteStream>
  written: number
  timer: ReturnType<typeof setTimeout>
}

export interface ProjectTransferManager {
  prepareTransfer(
    projectPath: string,
    mode?: 'auto' | 'git-bundle' | 'archive',
  ): Promise<PreparedProjectTransfer>
  readTransferChunk(
    transferId: string,
    offset: number,
    length: number,
  ): Promise<{ data: Uint8Array; eof: boolean }>
  finishTransfer(transferId: string): Promise<void>
  receiveTransferStart(params: {
    targetDir: string
    format: ProjectTransferFormat
    headBranch?: string | null
    remotes?: Array<{ name: string; url: string }>
  }): Promise<{ receiveId: string }>
  receiveTransferChunk(receiveId: string, data: Uint8Array): Promise<void>
  receiveTransferFinish(receiveId: string): Promise<GitCloneResult>
  receiveTransferCancel(receiveId: string): Promise<void>
  dispose(): Promise<void>
}

export function createProjectTransferManager(exec: Exec): ProjectTransferManager {
  const outgoing = new Map<string, OutgoingTransfer>()
  const incoming = new Map<string, IncomingTransfer>()

  const cleanupOutgoing = async (transferId: string): Promise<void> => {
    const entry = outgoing.get(transferId)
    if (!entry) return
    outgoing.delete(transferId)
    clearTimeout(entry.timer)
    if (entry.handle) await entry.handle.close().catch(() => {})
    await unlink(entry.filePath).catch(() => {})
  }

  const cleanupIncoming = async (receiveId: string): Promise<void> => {
    const entry = incoming.get(receiveId)
    if (!entry) return
    incoming.delete(receiveId)
    clearTimeout(entry.timer)
    entry.stream.destroy()
    await unlink(entry.filePath).catch(() => {})
  }

  const scheduleOutgoing = (transferId: string): ReturnType<typeof setTimeout> => {
    const timer = setTimeout(() => {
      void cleanupOutgoing(transferId)
    }, TRANSFER_TTL_MS)
    timer.unref()
    return timer
  }

  const scheduleIncoming = (receiveId: string): ReturnType<typeof setTimeout> => {
    const timer = setTimeout(() => {
      void cleanupIncoming(receiveId)
    }, TRANSFER_TTL_MS)
    timer.unref()
    return timer
  }

  return {
    async prepareTransfer(projectPath, mode = 'auto') {
      const resolved = path.resolve(projectPath)
      const transferId = randomUUID()
      const name = path.basename(resolved) || 'project'

      let canBundle = false
      let headBranch: string | null = null
      let remotes: Array<{ name: string; url: string }> = []

      if (mode !== 'archive') {
        const revHead = await exec('git', ['rev-parse', '--verify', 'HEAD'], {
          cwd: resolved,
          timeoutMs: 15_000,
        })
        if (revHead.failure === null && revHead.code === 0) {
          canBundle = true
          const sym = await exec('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
            cwd: resolved,
            timeoutMs: 15_000,
          })
          if (sym.failure === null && sym.code === 0 && sym.stdout.trim()) {
            headBranch = sym.stdout.trim()
          }
          const remoteList = await readRemotes(exec, resolved).catch(() => [])
          remotes = remoteList.map((r) => ({ name: r.name, url: r.url }))
        }
      }

      if (mode === 'git-bundle' && !canBundle) {
        throw new Error('Source project is not a git repository with commits')
      }

      let format: ProjectTransferFormat
      let filePath: string
      let size: number

      if (canBundle) {
        format = 'git-bundle'
        filePath = path.join(tmpdir(), `kettu-transfer-${transferId}.bundle`)
        const bundleRes = await exec('git', ['bundle', 'create', filePath, '--all'], {
          cwd: resolved,
          timeoutMs: BUNDLE_TIMEOUT_MS,
        })
        if (bundleRes.failure !== null || bundleRes.code !== 0) {
          await unlink(filePath).catch(() => {})
          throw new Error(logOf(bundleRes) || failureText(bundleRes))
        }
        const info = await stat(filePath)
        if (info.size > MAX_TRANSFER_BYTES) {
          await unlink(filePath).catch(() => {})
          throw new Error('Git bundle exceeds the 512 MiB transfer limit')
        }
        size = info.size
      } else {
        format = 'tar-gz'
        filePath = path.join(tmpdir(), `kettu-transfer-${transferId}.tar.gz`)
        try {
          size = await packDirectoryToTarGz(resolved, filePath)
        } catch (error) {
          await unlink(filePath).catch(() => {})
          throw error
        }
      }

      outgoing.set(transferId, {
        filePath,
        size,
        handle: null,
        timer: scheduleOutgoing(transferId),
      })

      return {
        transferId,
        format,
        size,
        name,
        headBranch,
        remotes,
      }
    },

    async readTransferChunk(transferId, offset, length) {
      const entry = outgoing.get(transferId)
      if (!entry) throw new Error('Transfer session not found or expired')
      clearTimeout(entry.timer)
      entry.timer = scheduleOutgoing(transferId)

      const safeOffset = Math.max(0, Math.min(offset, entry.size))
      const remaining = Math.max(0, entry.size - safeOffset)
      const toRead = Math.min(remaining, Math.max(1, Math.min(length, TRANSFER_CHUNK_MAX_BYTES)))
      if (toRead === 0) return { data: new Uint8Array(0), eof: true }

      if (!entry.handle) entry.handle = await open(entry.filePath, 'r')
      const buffer = Buffer.allocUnsafe(toRead)
      const { bytesRead } = await entry.handle.read(buffer, 0, toRead, safeOffset)
      const data = new Uint8Array(buffer.buffer, buffer.byteOffset, bytesRead)
      return {
        data,
        eof: safeOffset + bytesRead >= entry.size,
      }
    },

    async finishTransfer(transferId) {
      await cleanupOutgoing(transferId)
    },

    async receiveTransferStart({ targetDir, format, headBranch = null, remotes = [] }) {
      const resolvedTarget = await ensureEmptyOrMissingTarget(targetDir)
      const receiveId = randomUUID()
      const ext = format === 'git-bundle' ? 'bundle' : 'tar.gz'
      const filePath = path.join(tmpdir(), `kettu-receive-${receiveId}.${ext}`)
      const stream = createWriteStream(filePath)
      incoming.set(receiveId, {
        filePath,
        targetDir: resolvedTarget,
        format,
        headBranch,
        remotes,
        stream,
        written: 0,
        timer: scheduleIncoming(receiveId),
      })
      return { receiveId }
    },

    async receiveTransferChunk(receiveId, data) {
      const entry = incoming.get(receiveId)
      if (!entry) throw new Error('Receive session not found or expired')
      clearTimeout(entry.timer)
      entry.timer = scheduleIncoming(receiveId)
      entry.written += data.byteLength
      if (entry.written > MAX_TRANSFER_BYTES) {
        await cleanupIncoming(receiveId)
        throw new Error('Incoming project transfer exceeds 512 MiB limit')
      }
      await new Promise<void>((resolve, reject) => {
        const ok = entry.stream.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength), (err) => {
          if (err) reject(err)
          else resolve()
        })
        if (!ok) {
          entry.stream.once('error', reject)
        }
      })
    },

    async receiveTransferFinish(receiveId) {
      const entry = incoming.get(receiveId)
      if (!entry) throw new Error('Receive session not found or expired')
      incoming.delete(receiveId)
      clearTimeout(entry.timer)

      await new Promise<void>((resolve, reject) => {
        entry.stream.end(() => resolve())
        entry.stream.once('error', reject)
      })

      try {
        const parentDir = path.dirname(entry.targetDir)
        await mkdir(parentDir, { recursive: true })

        if (entry.format === 'git-bundle') {
          const cloneRes = await exec('git', ['clone', '--', entry.filePath, entry.targetDir], {
            cwd: parentDir,
            timeoutMs: CLONE_TIMEOUT_MS,
          })
          const log = logOf(cloneRes)
          if (cloneRes.failure !== null || cloneRes.code !== 0) {
            throw new Error(log || failureText(cloneRes))
          }

          // Checkout the source device's active branch if it isn't already HEAD.
          if (entry.headBranch && !entry.headBranch.startsWith('-')) {
            const current = await exec('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
              cwd: entry.targetDir,
              timeoutMs: 15_000,
            })
            if (current.stdout.trim() !== entry.headBranch) {
              const hasLocal = await exec(
                'git',
                ['show-ref', '--verify', '--quiet', `refs/heads/${entry.headBranch}`],
                { cwd: entry.targetDir, timeoutMs: 15_000 },
              )
              if (hasLocal.code === 0) {
                await exec('git', ['checkout', entry.headBranch], {
                  cwd: entry.targetDir,
                  timeoutMs: 30_000,
                })
              } else {
                const hasRemote = await exec(
                  'git',
                  ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${entry.headBranch}`],
                  { cwd: entry.targetDir, timeoutMs: 15_000 },
                )
                if (hasRemote.code === 0) {
                  await exec(
                    'git',
                    ['checkout', '-B', entry.headBranch, `origin/${entry.headBranch}`],
                    { cwd: entry.targetDir, timeoutMs: 30_000 },
                  )
                }
              }
            }
          }

          // Restore original git remotes instead of pointing origin at the temporary bundle file.
          const originRemote = entry.remotes.find((r) => r.name === 'origin')
          if (originRemote) {
            await exec('git', ['remote', 'set-url', 'origin', originRemote.url], {
              cwd: entry.targetDir,
              timeoutMs: 15_000,
            })
          } else {
            await exec('git', ['remote', 'remove', 'origin'], {
              cwd: entry.targetDir,
              timeoutMs: 15_000,
            })
          }
          for (const remote of entry.remotes) {
            if (remote.name === 'origin' || remote.name.startsWith('-')) continue
            await exec('git', ['remote', 'add', remote.name, remote.url], {
              cwd: entry.targetDir,
              timeoutMs: 15_000,
            })
          }

          return { path: entry.targetDir, log }
        }

        // tar-gz fallback for non-git or empty-git projects.
        await extractTarGzToDirectory(entry.filePath, entry.targetDir)
        return { path: entry.targetDir, log: '' }
      } catch (error) {
        // Clean up partial target directory if extraction/clone failed.
        await rm(entry.targetDir, { recursive: true, force: true }).catch(() => {})
        throw error
      } finally {
        await unlink(entry.filePath).catch(() => {})
      }
    },

    async receiveTransferCancel(receiveId) {
      await cleanupIncoming(receiveId)
    },

    async dispose() {
      await Promise.all([
        ...[...outgoing.keys()].map((id) => cleanupOutgoing(id)),
        ...[...incoming.keys()].map((id) => cleanupIncoming(id)),
      ])
    },
  }
}
