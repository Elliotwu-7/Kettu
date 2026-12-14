import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus, Project, SessionSummary } from '@shared/agent-host'
import type { BotView } from '@shared/bots'
import { LOCAL_API_FILE, LocalApiService, type LocalApiDeps } from './local-api'

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'sess-1',
    agentId: 'antigravity~antigravity-tony',
    projectPath: '/tmp/proj',
    scratch: false,
    title: 'Test Session',
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: 1000,
    updatedAt: 2000,
    parentId: null,
    origin: 'user',
    routine: null,
    task: null,
    bot: null,
    description: null,
    missing: false,
    branch: null,
    pr: null,
    prs: [],
    cache: null,
    model: 'gemini-4-neon',
    pinnedAt: null,
    archivedAt: null,
    acpSessionId: 'acp-1',
    plan: null,
    turnStartedAt: null,
    activity: null,
    phase: null,
    lastTurn: null,
    stillRunning: null,
    ...overrides,
  }
}

describe('LocalApiService', () => {
  const dirs: string[] = []
  const services: LocalApiService[] = []

  afterEach(async () => {
    while (services.length > 0) {
      await services.pop()!.stop()
    }
    while (dirs.length > 0) {
      await rm(dirs.pop()!, { recursive: true, force: true })
    }
  })

  async function setup(overrides: Partial<LocalApiDeps> = {}, startEnabled = true) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-local-api-'))
    dirs.push(dir)
    const summary = makeSummary()
    const deps: LocalApiDeps = {
      userDataPath: dir,
      appVersion: '0.0.0-test',
      defaultAgent: () => 'antigravity~antigravity-tony',
      agents: () =>
        [
          {
            id: 'antigravity~antigravity-tony',
            harnessId: 'antigravity',
            name: 'Antigravity · tony',
            state: 'ready',
          },
          {
            id: 'pi',
            harnessId: 'pi',
            name: 'Pi',
            state: 'not-installed',
          },
        ] as unknown as AgentStatus[],
      projects: () =>
        [
          {
            path: '/tmp/proj',
            name: 'proj',
            addedAt: 1,
            lastOpenedAt: 2,
          },
        ] as unknown as Project[],
      addProject: vi.fn(
        async (folderPath: string) =>
          ({
            path: folderPath,
            name: path.basename(folderPath),
            addedAt: 1,
            lastOpenedAt: 2,
          }) as unknown as Project,
      ),
      listSessions: vi.fn(() => [summary]),
      readSession: vi.fn(async (id: string) =>
        id === 'sess-1'
          ? {
              session: summary,
              messages: [
                { role: 'user' as const, text: 'hello', runId: 'sess-1:ordinal:1', at: 1000 },
                {
                  role: 'assistant' as const,
                  text: 'hi there',
                  runId: 'sess-1:ordinal:1',
                  at: 1500,
                },
              ],
              itemCount: 2,
              turnCount: 1,
            }
          : null,
      ),
      startSession: vi.fn(async (params) => ({
        session: makeSummary({
          id: 'sess-new',
          title: params.title ?? 'New',
          agentId: params.agentId,
          status: 'running',
        }),
        runId: 'sess-new:ordinal:1',
      })),
      sendSession: vi.fn(async (sessionId: string) => ({
        sessionId,
        delivered: 'sent' as const,
        runId: `${sessionId}:ordinal:2`,
      })),
      cancelSession: vi.fn(async () => undefined),
      archiveSession: vi.fn(async () => undefined),
      listBots: () =>
        [
          {
            id: 'bot-1',
            handle: 'bear',
            name: 'Bear',
            mainSessionId: 'bot-main-1',
          },
        ] as unknown as BotView[],
      log: () => undefined,
      ...overrides,
    }
    const service = new LocalApiService(deps)
    services.push(service)
    await service.init()
    if (startEnabled) {
      await service.save({
        enabled: true,
        maxMode: 'full-access',
        allowSendToUserSessions: true,
      })
    }
    return {
      dir,
      service,
      deps,
      baseUrl: service.listeningPort ? `http://127.0.0.1:${service.listeningPort}` : '',
    }
  }

  it('stays disabled by default until opted in and rotates Bearer token cleanly', async () => {
    const { dir, service } = await setup({}, false)
    const file = path.join(dir, LOCAL_API_FILE)
    expect(service.status().running).toBe(false)
    await expect(stat(file)).rejects.toThrow()

    const started = await service.save({ enabled: true })
    expect(started.running).toBe(true)
    expect(started.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    const oldToken = started.token!

    const info = JSON.parse(await readFile(file, 'utf8')) as { url: string; token: string }
    expect(info.url).toBe(started.url)
    expect(info.token).toBe(oldToken)
    if (process.platform !== 'win32') {
      const mode = (await stat(file)).mode & 0o777
      expect(mode).toBe(0o600)
    }

    const unauth = await fetch(`${started.url}/health`)
    expect(unauth.status).toBe(401)

    const ok = await fetch(`${started.url}/health`, {
      headers: { Authorization: `Bearer ${oldToken}` },
    })
    expect(ok.status).toBe(200)

    const rotated = await service.rotateToken()
    expect(rotated.token).not.toBe(oldToken)

    const stale = await fetch(`${started.url}/health`, {
      headers: { Authorization: `Bearer ${oldToken}` },
    })
    expect(stale.status).toBe(401)

    const fresh = await fetch(`${started.url}/health`, {
      headers: { Authorization: `Bearer ${rotated.token}` },
    })
    expect(fresh.status).toBe(200)

    const stopped = await service.save({ enabled: false })
    expect(stopped.running).toBe(false)
    await expect(stat(file)).rejects.toThrow()
  })

  it('enforces maxMode permission ceiling and user-session send policy', async () => {
    const { service } = await setup({}, false)
    const st = await service.save({
      enabled: true,
      maxMode: 'auto',
      allowSendToUserSessions: false,
    })
    const headers = {
      Authorization: `Bearer ${st.token}`,
      'Content-Type': 'application/json',
    }

    // Requesting full-access above auto ceiling must be rejected with 403
    const denied = await fetch(`${st.url}/sessions/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectPath: '/tmp/proj',
        mode: 'full-access',
        prompt: 'run shell',
      }),
    })
    expect(denied.status).toBe(403)

    // Omitting mode defaults to configured ceiling (auto) and succeeds
    const okStart = await fetch(`${st.url}/sessions/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectPath: '/tmp/proj',
        prompt: 'check files',
      }),
    })
    expect(okStart.status).toBe(200)

    // Sending to a session created by local API is allowed even when allowSendToUserSessions=false
    const ownSend = await fetch(`${st.url}/sessions/sess-new/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt: 'continue' }),
    })
    expect(ownSend.status).toBe(200)

    // Sending to an unowned user session is blocked with 403
    const userSend = await fetch(`${st.url}/sessions/sess-1/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt: 'hijack' }),
    })
    expect(userSend.status).toBe(403)

    // Bot main session send is allowed
    const botSend = await fetch(`${st.url}/bots/bear/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt: 'hello bear' }),
    })
    expect(botSend.status).toBe(200)
  })

  it('serves agents filtering, sessions, stop, archive, and SSE events', async () => {
    const { service, deps, baseUrl } = await setup()
    const headers = {
      Authorization: `Bearer ${service.token}`,
      'Content-Type': 'application/json',
    }

    const agentsRes = await fetch(`${baseUrl}/agents`, { headers })
    expect(agentsRes.status).toBe(200)
    const agentsBody = (await agentsRes.json()) as { agents: Array<{ id: string }> }
    expect(agentsBody.agents.map((a) => a.id)).toEqual(['antigravity~antigravity-tony'])

    const allAgentsRes = await fetch(`${baseUrl}/agents?all=1`, { headers })
    const allAgentsBody = (await allAgentsRes.json()) as { agents: Array<{ id: string }> }
    expect(allAgentsBody.agents).toHaveLength(2)

    const stopRes = await fetch(`${baseUrl}/sessions/sess-1/stop`, { method: 'POST', headers })
    expect(stopRes.status).toBe(200)
    expect(deps.cancelSession).toHaveBeenCalledWith('sess-1')

    const archRes = await fetch(`${baseUrl}/sessions/sess-1/archive`, { method: 'POST', headers })
    expect(archRes.status).toBe(200)
    expect(deps.archiveSession).toHaveBeenCalledWith('sess-1')

    const detailRes = await fetch(`${baseUrl}/sessions/sess-1?messages=4`, { headers })
    expect(detailRes.status).toBe(200)
    const detail = (await detailRes.json()) as { messages: Array<{ text: string }> }
    expect(detail.messages[1]?.text).toBe('hi there')

    // SSE stream emits ready and pushed session.summary
    const ac = new AbortController()
    const sseRes = await fetch(`${baseUrl}/events`, { headers, signal: ac.signal })
    expect(sseRes.status).toBe(200)
    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()
    const firstChunk = await reader.read()
    expect(decoder.decode(firstChunk.value)).toContain('event: ready')

    service.emitSessionSummary(makeSummary({ status: 'running' }))
    const secondChunk = await reader.read()
    const eventText = decoder.decode(secondChunk.value)
    expect(eventText).toContain('event: session.summary')
    expect(eventText).toContain('"status":"running"')
    ac.abort()
  })

  it('supports image attachments on send and creating Bot sibling chats', async () => {
    const createBotChat = vi.fn(async ({ botId, title }: { botId: string; title?: string }) => ({
      botId,
      chatId: 'chat-new-1',
      sessionId: 'sess-chat-1',
      title: title || 'New sub-chat',
    }))
    const { service, deps, baseUrl } = await setup({ createBotChat })
    const headers = {
      Authorization: `Bearer ${service.token}`,
      'Content-Type': 'application/json',
    }
    const samplePngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64')

    const healthRes = await fetch(`${baseUrl}/health`, { headers })
    const health = (await healthRes.json()) as { capabilities: string[] }
    expect(health.capabilities).toEqual(['images', 'bot-chats'])

    // Image-only send (empty prompt allowed when images provided)
    const imgSend = await fetch(`${baseUrl}/sessions/sess-1/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt: '',
        images: [{ mimeType: 'image/png', data: `data:image/png;base64,${samplePngB64}`, name: 'shot.png' }],
      }),
    })
    expect(imgSend.status).toBe(200)
    expect(deps.sendSession).toHaveBeenCalledWith('sess-1', '', false, [
      { mimeType: 'image/png', data: samplePngB64, name: 'shot.png' },
    ])

    // Rejects unsupported mimeType
    const badMime = await fetch(`${baseUrl}/sessions/sess-1/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt: 'hi',
        images: [{ mimeType: 'application/pdf', data: samplePngB64 }],
      }),
    })
    expect(badMime.status).toBe(400)

    // Create Bot sibling chat with title + prompt + image
    const chatRes = await fetch(`${baseUrl}/bots/@bear/chats`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        title: 'Ambient Light Debug',
        prompt: 'Check screenshot',
        images: [{ mimeType: 'image/png', data: samplePngB64 }],
      }),
    })
    expect(chatRes.status).toBe(200)
    const chatBody = (await chatRes.json()) as { ok: boolean; chatId: string; sessionId: string; handle: string }
    expect(chatBody).toMatchObject({
      ok: true,
      chatId: 'chat-new-1',
      sessionId: 'sess-chat-1',
      handle: 'bear',
    })
    expect(createBotChat).toHaveBeenCalledWith({
      botId: 'bot-1',
      title: 'Ambient Light Debug',
      prompt: 'Check screenshot',
      images: [{ mimeType: 'image/png', data: samplePngB64 }],
    })
  })
})
