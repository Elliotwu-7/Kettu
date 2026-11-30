// T3-style interactive Google OAuth login manager for Google Antigravity (`agy acp ... --login`).
// Works identically on macOS, Linux, and Windows, across isolated multi-account folders, and routes
// OAuth token exchange through Antigravity's dedicated proxy/subscription when configured.

import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { harnessOf, type AgentId } from '@shared/agents'
import type { AntigravityLoginState } from '@shared/antigravity-accounts'
import type { Platform } from '@shared/platform'
import { deleteEnv, type Env } from './find-command'

const AUTH_URL_TIMEOUT_MS = 15_000
const SUBMIT_TIMEOUT_MS = 30_000
const GOOGLE_AUTH_URL_RE = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/i

export interface AntigravityLoginTarget {
  command: string
  args: string[]
  env: Env
  homeDir: string | null
  isolated: boolean
}

export interface AntigravityLoginManagerDeps {
  platform: Platform
  homeDir?: string
  resolveTarget(agentId: AgentId): Promise<AntigravityLoginTarget>
  onSignedIn(agentId: AgentId, email: string | null): Promise<void>
  log(level: 'info' | 'warn' | 'error', message: string): void
}

interface ActiveLogin {
  agentId: AgentId
  child: ChildProcess
  cwd: string
  homeDir: string | null
  state: AntigravityLoginState
  stderrTail: string
  exitPromise: Promise<number | null>
}

/** Extracts the Google OAuth authorization URL emitted by `agy acp --login`. */
export function extractGoogleAuthUrl(text: string): string | null {
  const match = GOOGLE_AUTH_URL_RE.exec(text)
  return match ? match[0] : null
}

function emailFromJwt(idToken: unknown): string | null {
  if (typeof idToken !== 'string') return null
  const parts = idToken.split('.')
  if (parts.length < 2) return null
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as {
      email?: unknown
    }
    return typeof payload.email === 'string' && payload.email.includes('@') ? payload.email : null
  } catch {
    return null
  }
}

/** Reads the signed-in Google email from an Antigravity folder's OAuth token file (if present). */
export async function readAntigravityOAuthEmail(
  homeDir: string | null,
  osHomeDir = os.homedir(),
): Promise<string | null> {
  const candidates = homeDir
    ? [
        path.join(homeDir, 'antigravity-acp', 'antigravity-oauth-token'),
        path.join(homeDir, 'antigravity-cli', 'antigravity-oauth-token'),
        path.join(homeDir, '.gemini', 'antigravity-acp', 'antigravity-oauth-token'),
        path.join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      ]
    : [
        path.join(osHomeDir, '.gemini', 'antigravity-acp', 'antigravity-oauth-token'),
        path.join(osHomeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      ]
  for (const file of candidates) {
    try {
      const raw = JSON.parse(await readFile(file, 'utf8')) as {
        id_token_email?: unknown
        id_token?: unknown
      }
      if (typeof raw.id_token_email === 'string' && raw.id_token_email.includes('@')) {
        return raw.id_token_email.trim()
      }
      const fromJwt = emailFromJwt(raw.id_token)
      if (fromJwt) return fromJwt
    } catch {
      // Try next candidate
    }
  }
  return null
}

function idleState(agentId: AgentId): AntigravityLoginState {
  return {
    agentId,
    phase: 'idle',
    authUrl: null,
    error: null,
    email: null,
    startedAt: null,
  }
}

export class AntigravityLoginManager {
  private readonly active = new Map<AgentId, ActiveLogin>()
  private readonly lastState = new Map<AgentId, AntigravityLoginState>()

  constructor(private readonly deps: AntigravityLoginManagerDeps) {}

  status(agentId: AgentId): AntigravityLoginState {
    const running = this.active.get(agentId)
    if (running) return { ...running.state }
    return this.lastState.get(agentId) ?? idleState(agentId)
  }

  async start(agentId: AgentId): Promise<AntigravityLoginState> {
    if (harnessOf(agentId) !== 'antigravity') {
      throw new Error(`Agent "${agentId}" is not a Google Antigravity agent`)
    }
    await this.cancel(agentId)

    const target = await this.deps.resolveTarget(agentId)
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-login-'))

    const env: Env = { ...target.env }
    // Force URL-on-stdout + code-on-stdin mode just like T3 Code's AntigravityDriver.codeLogin.
    deleteEnv(env, 'DISPLAY', this.deps.platform)
    deleteEnv(env, 'WAYLAND_DISPLAY', this.deps.platform)
    deleteEnv(env, 'ELECTRON_RUN_AS_NODE', this.deps.platform)
    env.BROWSER = ''
    if (target.isolated) {
      env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1'
      env.AGY_ACP_FORCE_FILE_STORAGE = '1'
      env.SSH_CONNECTION = env.SSH_CONNECTION || '127.0.0.1 0 127.0.0.1 0'
    }

    const args = target.args.includes('--login') ? [...target.args] : [...target.args, '--login']
    const child = spawn(target.command, args, {
      cwd,
      env: env as NodeJS.ProcessEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    })

    const startedAt = Date.now()
    const state: AntigravityLoginState = {
      agentId,
      phase: 'starting',
      authUrl: null,
      error: null,
      email: null,
      startedAt,
    }

    let exitResolve!: (code: number | null) => void
    const exitPromise = new Promise<number | null>((resolve) => {
      exitResolve = resolve
    })

    const entry: ActiveLogin = {
      agentId,
      child,
      cwd,
      homeDir: target.homeDir,
      state,
      stderrTail: '',
      exitPromise,
    }
    this.active.set(agentId, entry)

    let resolveUrl!: (url: string) => void
    let rejectUrl!: (err: Error) => void
    const urlPromise = new Promise<string>((resolve, reject) => {
      resolveUrl = resolve
      rejectUrl = reject
    })
    let urlSettled = false
    const settleUrl = (url: string) => {
      if (urlSettled) return
      urlSettled = true
      resolveUrl(url)
    }
    const failUrl = (err: Error) => {
      if (urlSettled) return
      urlSettled = true
      rejectUrl(err)
    }

    let stdoutBuf = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8')
      const url = extractGoogleAuthUrl(stdoutBuf)
      if (url) settleUrl(url)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      entry.stderrTail = `${entry.stderrTail}${text}`.slice(-1000)
      const url = extractGoogleAuthUrl(entry.stderrTail)
      if (url) settleUrl(url)
    })
    child.once('error', (err) => {
      failUrl(err)
      exitResolve(-1)
    })
    child.once('exit', (code) => {
      exitResolve(code)
      if (!urlSettled) {
        failUrl(
          new Error(
            entry.stderrTail.trim() || `Antigravity login exited early (code ${code ?? 'unknown'})`,
          ),
        )
      }
      if (this.active.get(agentId) === entry && entry.state.phase === 'awaiting_code') {
        entry.state.phase = 'failed'
        entry.state.error =
          entry.stderrTail.trim() || 'Antigravity sign-in process exited before receiving code'
        this.lastState.set(agentId, { ...entry.state })
        this.active.delete(agentId)
        void rm(cwd, { recursive: true, force: true }).catch(() => {})
      }
    })

    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      const authUrl = await Promise.race([
        urlPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Timed out waiting for Google sign-in link from agy')),
            AUTH_URL_TIMEOUT_MS,
          )
        }),
      ])
      entry.state.phase = 'awaiting_code'
      entry.state.authUrl = authUrl
      this.lastState.set(agentId, { ...entry.state })
      this.deps.log('info', `Antigravity OAuth login link ready for ${agentId}`)
      return { ...entry.state }
    } catch (error) {
      const msg = (error as Error).message || 'Could not start Antigravity Google sign-in'
      await this.cleanupEntry(entry)
      const failed: AntigravityLoginState = {
        agentId,
        phase: 'failed',
        authUrl: null,
        error: msg,
        email: null,
        startedAt,
      }
      this.lastState.set(agentId, failed)
      return failed
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async submit(agentId: AgentId, codeOrUrl: string): Promise<AntigravityLoginState> {
    const entry = this.active.get(agentId)
    if (!entry || entry.state.phase !== 'awaiting_code') {
      throw new Error(
        'No active Antigravity Google sign-in waiting for a code; start sign-in first',
      )
    }
    const response = codeOrUrl.trim()
    if (!response) {
      throw new Error('Please paste the authorization code or callback URL from your browser')
    }

    entry.state.phase = 'submitting'
    entry.state.error = null
    this.lastState.set(agentId, { ...entry.state })

    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      await new Promise<void>((resolve, reject) => {
        entry.child.stdin?.write(`${response}\n`, (err) => {
          if (err) reject(err)
          else resolve()
        })
      })
      entry.child.stdin?.end()

      const code = await Promise.race([
        entry.exitPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(new Error('Timed out completing Google sign-in (check your proxy/network)')),
            SUBMIT_TIMEOUT_MS,
          )
        }),
      ])

      if (code !== 0) {
        const detail =
          entry.stderrTail.trim() ||
          `Antigravity could not finish Google sign-in (exit code ${code ?? 'unknown'}). Please try again.`
        const failed: AntigravityLoginState = {
          agentId,
          phase: 'failed',
          authUrl: null,
          error: detail,
          email: null,
          startedAt: entry.state.startedAt,
        }
        this.lastState.set(agentId, failed)
        return failed
      }

      const email = await readAntigravityOAuthEmail(
        entry.homeDir,
        this.deps.homeDir ?? os.homedir(),
      )
      await this.deps.onSignedIn(agentId, email)
      const ok: AntigravityLoginState = {
        agentId,
        phase: 'succeeded',
        authUrl: null,
        error: null,
        email,
        startedAt: entry.state.startedAt,
      }
      this.lastState.set(agentId, ok)
      this.deps.log(
        'info',
        `Antigravity Google sign-in succeeded for ${agentId}${email ? ` (${email})` : ''}`,
      )
      return ok
    } catch (error) {
      const failed: AntigravityLoginState = {
        agentId,
        phase: 'failed',
        authUrl: null,
        error: (error as Error).message || 'Antigravity Google sign-in failed',
        email: null,
        startedAt: entry.state.startedAt,
      }
      this.lastState.set(agentId, failed)
      return failed
    } finally {
      if (timer) clearTimeout(timer)
      await this.cleanupEntry(entry)
    }
  }

  async cancel(agentId: AgentId): Promise<AntigravityLoginState> {
    const entry = this.active.get(agentId)
    if (entry) await this.cleanupEntry(entry)
    const state = idleState(agentId)
    this.lastState.set(agentId, state)
    return state
  }

  async stopAll(): Promise<void> {
    const entries = [...this.active.values()]
    await Promise.all(entries.map((entry) => this.cleanupEntry(entry)))
  }

  private async cleanupEntry(entry: ActiveLogin): Promise<void> {
    if (this.active.get(entry.agentId) === entry) {
      this.active.delete(entry.agentId)
    }
    try {
      if (entry.child.exitCode === null && !entry.child.killed) {
        entry.child.kill('SIGTERM')
      }
    } catch {
      // Ignore already exited
    }
    await rm(entry.cwd, { recursive: true, force: true }).catch(() => {})
  }
}
