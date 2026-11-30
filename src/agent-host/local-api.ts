// Local loopback HTTP control API for trusted same-user tools on this computer (such as LAN
// bridges). Listens only on 127.0.0.1, requires a per-run random Bearer token stored in a 0600
// connection file inside Kettu's userDataPath, and exposes read/write operations on live projects,
// agents, sessions and Bots.

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import type { AgentStatus, Project, SessionSummary } from '@shared/agent-host'
import type { BotView } from '@shared/bots'
import { isAgentId, type AgentId } from '@shared/thread'
import { HostError } from './errors'
import type { LogFn } from './storage'

export const LOCAL_API_FILE = 'local-api.json'
const MAX_BODY_BYTES = 2 * 1024 * 1024

export interface LocalMessageItem {
  role: 'user' | 'assistant'
  text: string
  runId: string
  at: number | null
}

export interface LocalSessionDetail {
  session: SessionSummary
  messages: LocalMessageItem[]
  itemCount: number
  turnCount: number
}

export interface LocalStartResult {
  session: SessionSummary
  runId: string
}

export interface LocalSendResult {
  sessionId: string
  delivered: 'sent' | 'queued' | 'steered' | 'interrupted'
  runId: string
  reason?: string
}

export interface LocalApiDeps {
  userDataPath: string
  appVersion: string
  defaultAgent: () => AgentId | null
  agents: () => AgentStatus[]
  projects: () => Project[]
  addProject: (folderPath: string) => Promise<Project>
  listSessions: (projectPath?: string) => SessionSummary[]
  readSession: (sessionId: string, messages?: number) => Promise<LocalSessionDetail | null>
  startSession: (params: {
    projectPath: string | null
    agentId: AgentId
    model?: string
    mode?: string
    title?: string
    prompt: string
  }) => Promise<LocalStartResult>
  sendSession: (sessionId: string, prompt: string, now?: boolean) => Promise<LocalSendResult>
  listBots: () => Promise<BotView[]> | BotView[]
  log: LogFn
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer)
    total += buf.length
    if (total > MAX_BODY_BYTES) {
      throw new HostError('invalid_params', 'Request body is too large')
    }
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new HostError('invalid_params', 'Invalid JSON body')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HostError('invalid_params', 'JSON body must be an object')
  }
  return parsed as Record<string, unknown>
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new HostError('invalid_params', `${field} must be a non-empty string`)
  }
  return value.trim()
}

function optionalString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') {
    throw new HostError('invalid_params', 'Optional string field must be a string')
  }
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function statusOfError(error: unknown): number {
  if (error instanceof HostError) {
    switch (error.code) {
      case 'invalid_params':
        return 400
      case 'not_found':
        return 404
      case 'busy':
        return 409
      case 'restricted':
        return 403
      default:
        return 500
    }
  }
  return 500
}

function tokenMatches(actual: string, expected: Buffer): boolean {
  const actualBuf = Buffer.from(actual, 'utf8')
  if (actualBuf.length !== expected.length) return false
  return timingSafeEqual(actualBuf, expected)
}

export class LocalApiService {
  private server: Server | null = null
  private port: number | null = null
  private readonly tokenHex = randomBytes(32).toString('hex')
  private readonly tokenBuf = Buffer.from(this.tokenHex, 'utf8')
  private readonly connectFile: string

  constructor(private readonly deps: LocalApiDeps) {
    this.connectFile = path.join(deps.userDataPath, LOCAL_API_FILE)
  }

  get listeningPort(): number | null {
    return this.port
  }

  get token(): string {
    return this.tokenHex
  }

  async start(preferredPort = 0): Promise<void> {
    if (this.server) return
    const server = http.createServer((req, res) => {
      void this.handle(req, res)
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(preferredPort, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    const address = server.address() as AddressInfo | null
    if (!address) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      throw new Error('LocalApiService did not bind a port')
    }
    this.server = server
    this.port = address.port
    await this.writeConnectFile()
    this.deps.log('info', `Local control API listening on http://127.0.0.1:${this.port}`)
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = null
    this.port = null
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    await unlink(this.connectFile).catch(() => undefined)
  }

  private async writeConnectFile(): Promise<void> {
    if (this.port === null) return
    await mkdir(this.deps.userDataPath, { recursive: true })
    const tmp = `${this.connectFile}.${process.pid}.${Date.now()}.tmp`
    const payload = JSON.stringify(
      {
        version: 1,
        url: `http://127.0.0.1:${this.port}`,
        port: this.port,
        token: this.tokenHex,
        pid: process.pid,
        startedAt: Date.now(),
      },
      null,
      2,
    )
    await writeFile(tmp, `${payload}\n`, { mode: 0o600, encoding: 'utf8' })
    await rename(tmp, this.connectFile)
  }

  private authorized(req: IncomingMessage): boolean {
    const auth = req.headers.authorization
    if (!auth || !auth.startsWith('Bearer ')) return false
    return tokenMatches(auth.slice(7).trim(), this.tokenBuf)
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.authorized(req)) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' })
      return
    }
    const method = (req.method ?? 'GET').toUpperCase()
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = parsedUrl.pathname

    try {
      if (method === 'GET' && pathname === '/health') {
        const sessions = this.deps.listSessions()
        const runningSessions = sessions.filter(
          (s) =>
            s.archivedAt === null &&
            (s.status === 'running' ||
              s.status === 'starting' ||
              s.status === 'awaiting_permission'),
        ).length
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          version: this.deps.appVersion,
          defaultAgent: this.deps.defaultAgent(),
          runningSessions,
          totalSessions: sessions.length,
          projectsCount: this.deps.projects().length,
          ts: Date.now(),
        })
        return
      }

      if (method === 'GET' && pathname === '/agents') {
        sendJson(res, 200, {
          ok: true,
          defaultAgent: this.deps.defaultAgent(),
          agents: this.deps.agents(),
        })
        return
      }

      if (method === 'GET' && pathname === '/projects') {
        sendJson(res, 200, {
          ok: true,
          projects: this.deps.projects(),
        })
        return
      }

      if (method === 'POST' && pathname === '/projects/add') {
        const body = await readJsonBody(req)
        const folderPath = nonEmptyString(body.path, 'path')
        const project = await this.deps.addProject(folderPath)
        sendJson(res, 200, { ok: true, project })
        return
      }

      if (method === 'GET' && pathname === '/bots') {
        sendJson(res, 200, {
          ok: true,
          bots: await this.deps.listBots(),
        })
        return
      }

      if (method === 'GET' && pathname === '/sessions') {
        const project = parsedUrl.searchParams.get('project') ?? undefined
        const includeArchived = parsedUrl.searchParams.get('includeArchived') === '1'
        const all = this.deps.listSessions(project && project.trim() !== '' ? project : undefined)
        const sessions = includeArchived ? all : all.filter((s) => s.archivedAt === null)
        sendJson(res, 200, { ok: true, sessions })
        return
      }

      if (method === 'POST' && pathname === '/sessions/start') {
        const body = await readJsonBody(req)
        const prompt = nonEmptyString(body.prompt, 'prompt')
        const rawProject = body.projectPath
        const projectPath =
          rawProject === null || rawProject === undefined || rawProject === ''
            ? null
            : nonEmptyString(rawProject, 'projectPath')
        const rawAgent = optionalString(body.agentId)
        const agentId = rawAgent ?? this.deps.defaultAgent()
        if (!agentId || !isAgentId(agentId)) {
          throw new HostError('invalid_params', 'agentId must be a valid agent id')
        }
        const model = optionalString(body.model)
        const mode = optionalString(body.mode)
        const title = optionalString(body.title)
        const started = await this.deps.startSession({
          projectPath,
          agentId,
          ...(model ? { model } : {}),
          ...(mode ? { mode } : {}),
          ...(title ? { title } : {}),
          prompt,
        })
        sendJson(res, 200, {
          ok: true,
          sessionId: started.session.id,
          runId: started.runId,
          session: started.session,
        })
        return
      }

      const sendMatch = /^\/sessions\/([^/]+)\/send$/.exec(pathname)
      if (method === 'POST' && sendMatch) {
        const sessionId = decodeURIComponent(sendMatch[1]!)
        const body = await readJsonBody(req)
        const prompt = nonEmptyString(body.prompt, 'prompt')
        const now = body.now === true
        const sent = await this.deps.sendSession(sessionId, prompt, now)
        sendJson(res, 200, { ok: true, ...sent })
        return
      }

      const detailMatch = /^\/sessions\/([^/]+)$/.exec(pathname)
      if (method === 'GET' && detailMatch) {
        const sessionId = decodeURIComponent(detailMatch[1]!)
        const rawLimit = Number(parsedUrl.searchParams.get('messages') ?? '16')
        const limit = Number.isFinite(rawLimit)
          ? Math.max(1, Math.min(Math.trunc(rawLimit), 100))
          : 16
        const detail = await this.deps.readSession(sessionId, limit)
        if (!detail) {
          sendJson(res, 404, { ok: false, error: 'session_not_found' })
          return
        }
        sendJson(res, 200, { ok: true, ...detail })
        return
      }

      sendJson(res, 404, { ok: false, error: 'not_found' })
    } catch (error) {
      const status = statusOfError(error)
      const message = error instanceof Error ? error.message : String(error)
      if (status >= 500) {
        this.deps.log('warn', `Local control API ${method} ${pathname} failed: ${message}`)
      }
      sendJson(res, status, { ok: false, error: message })
    }
  }
}
