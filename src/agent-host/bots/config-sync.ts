// Verification-code-protected, end-to-end encrypted cross-device configuration & credential sync.
// Uses scrypt + AES-256-GCM with an 8-character single-use verification code (5-minute TTL, max 5
// wrong attempts) so GitHub/Gitee credentials, SSH keys/config, and Agent account configs transfer
// cleanly across paired devices (A/B/C/D/E) without ever exposing plaintext on the wire.

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import { chmod, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  ConfigSyncApplyResult,
  ConfigSyncEnvelope,
  ConfigSyncPendingView,
  ConfigSyncScope,
  ConfigSyncSummary,
} from '@shared/config-sync'

export const CONFIG_SYNC_TTL_MS = 5 * 60_000
export const CONFIG_SYNC_MAX_ATTEMPTS = 5
const MAX_SYNC_FILE_BYTES = 256 * 1024
const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'

export interface SyncFileBlob {
  /** Relative path under the user's home directory (e.g. `.ssh/id_ed25519`, `.config/gh/hosts.yml`). */
  relPath: string
  content: string
  /** Optional POSIX mode (e.g. 0o600 for private keys / credentials). */
  mode: number
}

export interface ConfigSyncPlaintextBundle {
  version: 1
  scopes: ConfigSyncScope[]
  gitCredentialsLines: string[]
  gitFiles: SyncFileBlob[]
  sshFiles: SyncFileBlob[]
  agentFiles: SyncFileBlob[]
  agentSettings?: Record<string, unknown>
}

/** Generates an unambiguous 8-character verification code formatted as `XXXX-XXXX`. */
export function generateSyncVerificationCode(): string {
  const bytes = randomBytes(8)
  let raw = ''
  for (let i = 0; i < 8; i++) {
    raw += CODE_ALPHABET[bytes[i]! % CODE_ALPHABET.length]!
  }
  return `${raw.slice(0, 4)}-${raw.slice(4)}`
}

export function normalizeVerificationCode(input: string): string {
  return input.trim().toUpperCase().replace(/[\s-]+/g, '')
}

function deriveKey(code: string, salt: Buffer): Buffer {
  return scryptSync(normalizeVerificationCode(code), salt, 32)
}

/** Encrypts a plaintext config sync bundle with AES-256-GCM bound to the verification code. */
export function encryptConfigSyncBundle(params: {
  syncId: string
  senderName: string
  bundle: ConfigSyncPlaintextBundle
  summary: ConfigSyncSummary
  code: string
  now?: number
}): ConfigSyncEnvelope {
  const now = params.now ?? Date.now()
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const key = deriveKey(params.code, salt)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const aad = Buffer.from(`${params.syncId}:${params.bundle.scopes.join(',')}`, 'utf8')
  cipher.setAAD(aad)
  const plaintext = Buffer.from(JSON.stringify(params.bundle), 'utf8')
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const authTag = cipher.getAuthTag()
  return {
    syncId: params.syncId,
    senderName: params.senderName,
    scopes: [...params.bundle.scopes],
    summary: params.summary,
    createdAt: now,
    expiresAt: now + CONFIG_SYNC_TTL_MS,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  }
}

/** Decrypts an encrypted sync envelope using the user-supplied verification code. Throws on mismatch. */
export function decryptConfigSyncBundle(
  envelope: ConfigSyncEnvelope,
  code: string,
): ConfigSyncPlaintextBundle {
  const salt = Buffer.from(envelope.salt, 'base64')
  const iv = Buffer.from(envelope.iv, 'base64')
  const authTag = Buffer.from(envelope.authTag, 'base64')
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64')
  const key = deriveKey(code, salt)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  const aad = Buffer.from(`${envelope.syncId}:${envelope.scopes.join(',')}`, 'utf8')
  decipher.setAAD(aad)
  decipher.setAuthTag(authTag)
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  return JSON.parse(decrypted.toString('utf8')) as ConfigSyncPlaintextBundle
}

async function readOptionalTextFile(
  homeDir: string,
  relPath: string,
  mode: number,
): Promise<SyncFileBlob | null> {
  const fullPath = path.join(homeDir, relPath)
  try {
    const info = await stat(fullPath)
    if (!info.isFile() || info.size > MAX_SYNC_FILE_BYTES) return null
    const content = await readFile(fullPath, 'utf8')
    return { relPath, content, mode }
  } catch {
    return null
  }
}

function hostFromGitCredentialLine(line: string): string | null {
  try {
    const parsed = new URL(line.trim())
    return parsed.hostname.toLowerCase() || null
  } catch {
    return null
  }
}

/** Well-known relative credential/config paths for popular coding agents. */
const AGENT_ACCOUNT_REL_PATHS: readonly string[] = [
  '.claude/.credentials.json',
  '.claude/settings.json',
  '.codex/auth.json',
  '.codex/config.toml',
  '.gemini/oauth_creds.json',
  '.gemini/settings.json',
]

/**
 * Collects local credentials and/or agent account configs for the requested scopes.
 * Returns both the plaintext bundle (to be encrypted immediately) and a safe non-secret summary.
 */
export async function collectLocalConfigSyncBundle(params: {
  homeDir: string
  scopes: readonly ConfigSyncScope[]
  agentSettings?: Record<string, unknown>
}): Promise<{ bundle: ConfigSyncPlaintextBundle; summary: ConfigSyncSummary }> {
  const scopeSet = new Set(params.scopes)
  const gitCredentialsLines: string[] = []
  const gitCredentialHosts = new Set<string>()
  const gitFiles: SyncFileBlob[] = []
  const sshFiles: SyncFileBlob[] = []
  const agentFiles: SyncFileBlob[] = []

  if (scopeSet.has('git_credentials')) {
    const creds = await readOptionalTextFile(params.homeDir, '.git-credentials', 0o600)
    if (creds) {
      for (const rawLine of creds.content.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line) continue
        const host = hostFromGitCredentialLine(line)
        if (!host) continue
        // Focus on GitHub/Gitee and any git hosting credentials stored in .git-credentials.
        gitCredentialsLines.push(line)
        gitCredentialHosts.add(host)
      }
    }
    const ghHosts = await readOptionalTextFile(params.homeDir, '.config/gh/hosts.yml', 0o600)
    if (ghHosts) {
      gitFiles.push(ghHosts)
      gitCredentialHosts.add('github.com (gh CLI)')
    }
    const gitConfig = await readOptionalTextFile(params.homeDir, '.gitconfig', 0o644)
    if (gitConfig) {
      gitFiles.push(gitConfig)
    }
  }

  if (scopeSet.has('ssh')) {
    const sshDir = path.join(params.homeDir, '.ssh')
    try {
      const entries = await readdir(sshDir)
      for (const name of entries) {
        // Sync standard SSH config, known_hosts, and keypairs while skipping sockets/temp files.
        const isConfig = name === 'config' || name === 'known_hosts'
        const isKey = /^(id_|kettu_)[a-zA-Z0-9._-]+$/.test(name) && !name.endsWith('.sock')
        if (!isConfig && !isKey) continue
        const isPublic = name.endsWith('.pub') || name === 'known_hosts'
        const blob = await readOptionalTextFile(
          params.homeDir,
          path.join('.ssh', name),
          isPublic ? 0o644 : 0o600,
        )
        if (blob) sshFiles.push(blob)
      }
    } catch {
      // No ~/.ssh directory on this host.
    }
  }

  if (scopeSet.has('agent_accounts')) {
    for (const relPath of AGENT_ACCOUNT_REL_PATHS) {
      const blob = await readOptionalTextFile(params.homeDir, relPath, 0o600)
      if (blob) agentFiles.push(blob)
    }
  }

  const includeAgentSettings = scopeSet.has('agent_accounts') && Boolean(params.agentSettings)
  const bundle: ConfigSyncPlaintextBundle = {
    version: 1,
    scopes: [...scopeSet],
    gitCredentialsLines,
    gitFiles,
    sshFiles,
    agentFiles,
    ...(includeAgentSettings ? { agentSettings: params.agentSettings } : {}),
  }
  const summary: ConfigSyncSummary = {
    gitCredentialHosts: [...gitCredentialHosts].sort(),
    sshFiles: sshFiles.map((f) => path.basename(f.relPath)).sort(),
    agentFiles: agentFiles.map((f) => f.relPath).sort(),
    hasAgentSettings: includeAgentSettings,
  }
  return { bundle, summary }
}

function assertSafeRelativeHomePath(homeDir: string, relPath: string): string {
  const normalized = path.normalize(relPath)
  if (path.isAbsolute(normalized) || normalized.startsWith('..')) {
    throw new Error(`Unsafe sync target path: ${relPath}`)
  }
  const full = path.resolve(homeDir, normalized)
  const root = path.resolve(homeDir)
  if (!full.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Sync path escapes home directory: ${relPath}`)
  }
  return full
}

async function writeSyncBlob(homeDir: string, blob: SyncFileBlob, dirMode = 0o700): Promise<void> {
  const target = assertSafeRelativeHomePath(homeDir, blob.relPath)
  await mkdir(path.dirname(target), { recursive: true, mode: dirMode })
  await writeFile(target, blob.content, { encoding: 'utf8', mode: blob.mode })
  await chmod(target, blob.mode).catch(() => {})
}

/**
 * Safely merges and writes a decrypted config sync bundle onto the target host with strict POSIX
 * file modes (`0o600` for private keys and credential files, `0o700` for `~/.ssh`).
 */
export async function applyLocalConfigSyncBundle(params: {
  syncId: string
  homeDir: string
  bundle: ConfigSyncPlaintextBundle
  onApplyAgentSettings?: (settings: Record<string, unknown>) => Promise<void> | void
}): Promise<ConfigSyncApplyResult> {
  const { homeDir, bundle } = params
  let writtenGitHosts = 0
  let writtenSshFiles = 0
  let writtenAgentFiles = 0
  let appliedAgentSettings = false

  if (bundle.scopes.includes('git_credentials')) {
    if (bundle.gitCredentialsLines.length > 0) {
      const credsPath = assertSafeRelativeHomePath(homeDir, '.git-credentials')
      const existing = await readFile(credsPath, 'utf8').catch(() => '')
      const byHost = new Map<string, string>()
      for (const rawLine of existing.split(/\r?\n/)) {
        const line = rawLine.trim()
        const host = hostFromGitCredentialLine(line)
        if (host) byHost.set(host, line)
      }
      for (const line of bundle.gitCredentialsLines) {
        const host = hostFromGitCredentialLine(line)
        if (host) {
          byHost.set(host, line)
          writtenGitHosts++
        }
      }
      await writeFile(credsPath, `${[...byHost.values()].join('\n')}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      })
      await chmod(credsPath, 0o600).catch(() => {})
    }
    for (const file of bundle.gitFiles) {
      await writeSyncBlob(homeDir, file, 0o700)
      writtenGitHosts++
    }
  }

  if (bundle.scopes.includes('ssh')) {
    const sshDir = path.join(homeDir, '.ssh')
    await mkdir(sshDir, { recursive: true, mode: 0o700 })
    await chmod(sshDir, 0o700).catch(() => {})
    for (const file of bundle.sshFiles) {
      await writeSyncBlob(homeDir, file, 0o700)
      writtenSshFiles++
    }
  }

  if (bundle.scopes.includes('agent_accounts')) {
    for (const file of bundle.agentFiles) {
      await writeSyncBlob(homeDir, file, 0o700)
      writtenAgentFiles++
    }
    if (bundle.agentSettings && params.onApplyAgentSettings) {
      await params.onApplyAgentSettings(bundle.agentSettings)
      appliedAgentSettings = true
    }
  }

  return {
    syncId: params.syncId,
    appliedScopes: [...bundle.scopes],
    writtenGitHosts,
    writtenSshFiles,
    writtenAgentFiles,
    appliedAgentSettings,
  }
}

interface PendingEntry {
  envelope: ConfigSyncEnvelope
  attemptsLeft: number
}

/** In-memory vault of pending inbound encrypted sync envelopes awaiting verification code entry. */
export class ConfigSyncVault {
  private readonly pending = new Map<string, PendingEntry>()

  constructor(private readonly now: () => number = () => Date.now()) {}

  private prune(): void {
    const current = this.now()
    for (const [id, entry] of this.pending) {
      if (entry.envelope.expiresAt <= current || entry.attemptsLeft <= 0) {
        this.pending.delete(id)
      }
    }
  }

  receive(envelope: ConfigSyncEnvelope): ConfigSyncPendingView {
    this.prune()
    if (envelope.expiresAt <= this.now()) {
      throw new Error('This configuration sync offer has already expired.')
    }
    const entry: PendingEntry = { envelope, attemptsLeft: CONFIG_SYNC_MAX_ATTEMPTS }
    this.pending.set(envelope.syncId, entry)
    return this.toView(entry)
  }

  listPending(): ConfigSyncPendingView[] {
    this.prune()
    return [...this.pending.values()]
      .sort((a, b) => b.envelope.createdAt - a.envelope.createdAt)
      .map((entry) => this.toView(entry))
  }

  reject(syncId: string): boolean {
    return this.pending.delete(syncId)
  }

  /**
   * Attempts to unlock & consume a pending sync envelope with the user's verification code.
   * Enforces TTL, single-use consumption, and 5-attempt auto-void.
   */
  unlockAndConsume(syncId: string, code: string): ConfigSyncPlaintextBundle {
    this.prune()
    const entry = this.pending.get(syncId)
    if (!entry) {
      throw new Error('Sync request not found, expired, or already used.')
    }
    try {
      const bundle = decryptConfigSyncBundle(entry.envelope, code)
      this.pending.delete(syncId)
      return bundle
    } catch {
      entry.attemptsLeft--
      if (entry.attemptsLeft <= 0) {
        this.pending.delete(syncId)
        throw new Error('Too many wrong verification codes; this sync offer has been voided.')
      }
      throw new Error(
        `Invalid verification code (${entry.attemptsLeft} attempt${entry.attemptsLeft === 1 ? '' : 's'} remaining).`,
      )
    }
  }

  private toView(entry: PendingEntry): ConfigSyncPendingView {
    return {
      syncId: entry.envelope.syncId,
      senderName: entry.envelope.senderName,
      scopes: [...entry.envelope.scopes],
      summary: entry.envelope.summary,
      createdAt: entry.envelope.createdAt,
      expiresAt: entry.envelope.expiresAt,
      attemptsLeft: entry.attemptsLeft,
    }
  }
}
