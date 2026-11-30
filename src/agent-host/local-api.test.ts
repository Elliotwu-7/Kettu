import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus, Project, SessionSummary } from '@shared/agent-host'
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

  async function setup(overrides: Partial<LocalApiDeps> = {}) {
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
      listBots: () => [],
      log: () => undefined,
      ...overrides,
    }
    const service = new LocalApiService(deps)
    services.push(service)
    await service.start(0)
    return { dir, service, deps, baseUrl: `http://127.0.0.1:${service.listeningPort}` }
  }

  it('writes a 0600 connect file and enforces Bearer auth', async () => {
    const { dir, service, baseUrl } = await setup()
    const file = path.join(dir, LOCAL_API_FILE)
    const info = JSON.parse(await readFile(file, 'utf8'))
    expect(info.url).toBe(baseUrl)
    expect(info.token).toBe(service.token)
    if (process.platform !== 'win32') {
      const mode = (await stat(file)).mode & 0o777
      expect(mode).toBe(0o600)
    }

    const unauth = await fetch(`${baseUrl}/health`)
    expect(unauth.status).toBe(401)

    const wrong = await fetch(`${baseUrl}/health`, {
      headers: { Authorization: 'Bearer wrong-token' },
    })
    expect(wrong.status).toBe(401)

    const ok = await fetch(`${baseUrl}/health`, {
      headers: { Authorization: `Bearer ${service.token}` },
    })
    expect(ok.status).toBe(200)
    const body = (await ok.json()) as { ok: boolean; totalSessions: number }
    expect(body.ok).toBe(true)
    expect(body.totalSessions).toBe(1)

    await service.stop()
    await expect(stat(file)).rejects.toThrow()
  })

  it('serves agents, projects, sessions, start, and send endpoints', async () => {
    const { service, deps, baseUrl } = await setup()
    const headers = {
      Authorization: `Bearer ${service.token}`,
      'Content-Type': 'application/json',
    }

    const agentsRes = await fetch(`${baseUrl}/agents`, { headers })
    expect(agentsRes.status).toBe(200)
    const agentsBody = (await agentsRes.json()) as { defaultAgent: string }
    expect(agentsBody.defaultAgent).toBe('antigravity~antigravity-tony')

    const addRes = await fetch(`${baseUrl}/projects/add`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: '/tmp/new-proj' }),
    })
    expect(addRes.status).toBe(200)
    expect(deps.addProject).toHaveBeenCalledWith('/tmp/new-proj')

    const startRes = await fetch(`${baseUrl}/sessions/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectPath: '/tmp/proj',
        agentId: 'antigravity~antigravity-tony',
        model: 'gemini-4-neon',
        mode: 'dangerously-skip-permissions',
        title: 'WX-SUPPORT',
        prompt: 'check logs',
      }),
    })
    expect(startRes.status).toBe(200)
    const started = (await startRes.json()) as { sessionId: string; runId: string }
    expect(started.sessionId).toBe('sess-new')
    expect(started.runId).toBe('sess-new:ordinal:1')

    const sendRes = await fetch(`${baseUrl}/sessions/sess-1/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt: 'follow up' }),
    })
    expect(sendRes.status).toBe(200)
    const sentBody = (await sendRes.json()) as { runId: string }
    expect(sentBody.runId).toBe('sess-1:ordinal:2')

    const detailRes = await fetch(`${baseUrl}/sessions/sess-1?messages=4`, { headers })
    expect(detailRes.status).toBe(200)
    const detail = (await detailRes.json()) as { messages: Array<{ text: string }> }
    expect(detail.messages).toHaveLength(2)
    expect(detail.messages[1]?.text).toBe('hi there')

    const missingRes = await fetch(`${baseUrl}/sessions/does-not-exist`, { headers })
    expect(missingRes.status).toBe(404)
  })
})
