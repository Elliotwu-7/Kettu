import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentManager } from '../agents'
import type { SessionOptions } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager, type SessionEvents } from '../sessions'
import { returnedFile, sessionsFile, type WorktreeRecord } from '../storage'

let dir: string
const managers: SessionManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-cache-wt-'))
})

afterEach(async () => {
  const created = managers.splice(0)
  for (const sessions of created) sessions.shutdown()
  await Promise.all(created.map((sessions) => sessions.flush()))
  await rm(dir, { recursive: true, force: true })
})

const log = () => {}

function silentEvents(): SessionEvents {
  return new Proxy(
    {},
    {
      get: (target, prop) => Reflect.get(target, prop) ?? (() => {}),
    },
  ) as unknown as SessionEvents
}

describe('prompt cache prefix stability & gone worktree recovery', () => {
  it('pins initial memory and botContext across idle-release resume so prompt KV cache prefix never drifts', async () => {
    const repo = path.join(dir, 'repo')
    await mkdir(repo, { recursive: true })
    let memoryText = '<kettu-memory>\nEntry 1\n</kettu-memory>'
    let botContextText = '<kettu-bot-context>\nActive work: req-1\n</kettu-bot-context>'
    const newCalls: Array<{ cwd: string; options: SessionOptions }> = []
    const resumeCalls: Array<{ acpId: string; cwd: string; options: SessionOptions }> = []

    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      systemPromptAppend: true,
      ownInstructions: true,
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: vi.fn(async (cwd: string, options: SessionOptions = {}) => {
        newCalls.push({ cwd, options })
        return { sessionId: 'acp-pinned-1', config: [] }
      }),
      resumeSession: vi.fn(async (acpId: string, cwd: string, options: SessionOptions = {}) => {
        resumeCalls.push({ acpId, cwd, options })
        return { config: [] }
      }),
      prompt: vi.fn(async () => ({ stopReason: 'end_turn' as const })),
      cancel: async () => {},
      closeSession: async () => {},
    }
    const runtime = {
      init: {
        name: 'Antigravity',
        version: '1.0.0',
        capabilities: {
          loadSession: false,
          listSessions: false,
          resumeSession: true,
          closeSession: true,
          deleteSession: false,
          forkSession: false,
          forkAtMessage: false,
          ownTitles: 'sent' as const,
          logout: false,
          steering: false,
          mcpHttp: false,
          mcpSse: false,
          mcpStdio: false,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
        authMethods: [],
        raw: {},
      },
      connection,
    }
    const agents = {
      has: () => true,
      name: () => 'Antigravity',
      isDisabled: () => false,
      assertEnabled: () => {},
      signedIn: () => {},
      authRequired: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, c: unknown[]) => c,
      status: () => ({ capabilities: runtime.init.capabilities, limits: [], account: null }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
    } as unknown as AgentManager

    const sessions = new SessionManager({
      platform: 'darwin',
      agents,
      projects: {
        list: () => [],
        find: () => ({ path: repo }),
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file: sessionsFile(dir, log),
      returned: returnedFile(dir, log),
      portOpen: () => false,
      threads: null,
      reportsDir: path.join(dir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: silentEvents(),
      settings: () => ({ startModes: {}, promptSuggestions: false, sessionTitles: false }) as never,
      memory: {
        enabled: true,
        index: async () => memoryText,
      } as never,
      botMainContext: async () => botContextText,
    })
    managers.push(sessions)
    await sessions.load()

    const { sessionId } = await sessions.createBotMainSession({
      bot: {
        id: 'bot-1',
        name: 'Tony',
        handle: 'tony',
        agentId: 'antigravity',
        roleFile: 'ROLE.md',
        grants: { projects: [], extraFolders: [], sshServers: [], hosts: [] },
        createdAt: 1,
        updatedAt: 1,
        mainSessionId: null,
        archivedAt: null,
      } as never,
      workspaceDir: repo,
      workspaceScoped: false,
      title: 'Tony Main',
    })

    expect(newCalls).toHaveLength(1)
    const initialAppend = newCalls[0]!.options.systemPromptAppend
    expect(initialAppend).toContain('Entry 1')
    expect(initialAppend).toContain('Active work: req-1')

    // Simulate idle release & live mutations to memory + Bot active work while idle.
    const liveMap = (sessions as unknown as { live: Map<string, { connection: unknown }> }).live
    const live = liveMap.get(sessionId)
    expect(live).toBeDefined()
    live!.connection = null
    memoryText = '<kettu-memory>\nEntry 1\nEntry 2 (mutated)\n</kettu-memory>'
    botContextText = '<kettu-bot-context>\nActive work: req-2 (mutated)\n</kettu-bot-context>'

    await sessions.prompt(sessionId, [{ type: 'text', text: 'check status' }])
    await vi.waitFor(() => expect(resumeCalls).toHaveLength(1))

    // Resumed session MUST reuse the exact pinned bytes instead of busting the KV cache prefix.
    expect(resumeCalls[0]!.options.systemPromptAppend).toBe(initialAppend)
    expect(resumeCalls[0]!.options.memory?.text).toContain('Entry 1')
    expect(resumeCalls[0]!.options.memory?.text).not.toContain('Entry 2')
    expect(resumeCalls[0]!.options.botContext).toContain('Active work: req-1')
    expect(resumeCalls[0]!.options.botContext).not.toContain('req-2')
  })

  it('auto-creates a fresh worktree when continuing a session whose old worktree and branch were deleted', async () => {
    const repo = path.join(dir, 'project')
    const oldWtPath = path.join(dir, 'wt-old')
    const newWtPath = path.join(dir, 'wt-fresh')
    await mkdir(repo, { recursive: true })
    await mkdir(oldWtPath, { recursive: true })

    let seq = 0
    const openedCwds: string[] = []
    const promptedBlocks: unknown[][] = []
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: vi.fn(async (cwd: string) => {
        openedCwds.push(cwd)
        seq += 1
        return { sessionId: `acp-wt-${seq}`, config: [] }
      }),
      resumeSession: vi.fn(async () => ({ config: [] })),
      prompt: vi.fn(async (_sid: string, blocks: unknown[]) => {
        promptedBlocks.push(blocks)
        return { stopReason: 'end_turn' as const }
      }),
      cancel: async () => {},
      closeSession: async () => {},
    }
    const runtime = {
      init: {
        name: 'Agent',
        version: '1.0.0',
        capabilities: {
          loadSession: false,
          listSessions: false,
          resumeSession: true,
          closeSession: true,
          deleteSession: false,
          forkSession: false,
          forkAtMessage: false,
          ownTitles: 'sent' as const,
          logout: false,
          steering: false,
          mcpHttp: false,
          mcpSse: false,
          mcpStdio: false,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
        authMethods: [],
        raw: {},
      },
      connection,
    }
    const agents = {
      has: () => true,
      name: () => 'Agent',
      isDisabled: () => false,
      assertEnabled: () => {},
      signedIn: () => {},
      authRequired: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, c: unknown[]) => c,
      status: () => ({ capabilities: runtime.init.capabilities, limits: [], account: null }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
    } as unknown as AgentManager

    let createCount = 0
    const worktrees = {
      settings: () => ({ waitForSetup: false }),
      create: vi.fn(async (): Promise<WorktreeRecord> => {
        createCount += 1
        if (createCount === 1) {
          return {
            path: oldWtPath,
            branch: 'feat/old-branch',
            base: 'main',
            baseOid: 'a'.repeat(40),
          }
        }
        await mkdir(newWtPath, { recursive: true })
        return {
          path: newWtPath,
          branch: 'feat/fresh-branch',
          base: 'main',
          baseOid: 'b'.repeat(40),
        }
      }),
      createDefault: vi.fn(async () => null),
      recreate: vi.fn(async () => {}),
      prepare: () => {},
      stop: () => {},
    }

    const sessions = new SessionManager({
      platform: 'darwin',
      agents,
      projects: {
        list: () => [],
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file: sessionsFile(dir, log),
      returned: returnedFile(dir, log),
      portOpen: () => false,
      threads: null,
      reportsDir: path.join(dir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      worktrees: worktrees as never,
      events: silentEvents(),
      settings: () => ({ startModes: {}, promptSuggestions: false, sessionTitles: false }) as never,
    })
    managers.push(sessions)
    await sessions.load()

    const created = await sessions.create({
      agentId: 'codex',
      projectPath: repo,
      worktree: { base: 'main' },
    })
    await sessions.prompt(created.id, [{ type: 'text', text: 'first turn' }])
    await vi.waitFor(() => expect(promptedBlocks).toHaveLength(1))

    // Wait for turn 1 to finish completely before simulating worktree deletion.
    await vi.waitFor(async () =>
      expect((await sessions.snapshot(created.id)).session.status).toBe('ready'),
    )

    // Simulate both worktree folder and branch being deleted, and connection closed.
    await rm(oldWtPath, { recursive: true, force: true })
    const internal = sessions as unknown as {
      records: Map<string, { worktree?: WorktreeRecord; interrupted?: unknown }>
      live: Map<string, { connection: unknown }>
    }
    const rec = internal.records.get(created.id)!
    rec.worktree!.removed = 'branch'
    internal.live.get(created.id)!.connection = null
    expect(sessions.summary(created.id).worktree?.state).toBe('gone')

    // Automatic interrupted-session resume still refuses blindly replaying onto a new branch.
    rec.interrupted = { at: Date.now(), reason: 'update', waitingForUser: false }
    await expect(sessions.resumeInterrupted(created.id)).rejects.toMatchObject({
      code: 'restricted',
    })
    delete rec.interrupted

    // User sending a new message seamlessly creates a fresh worktree and continues!
    await sessions.prompt(created.id, [{ type: 'text', text: 'continue after cleanup' }])
    await new Promise((r) => setTimeout(r, 100))
    const snapAfter = await sessions.snapshot(created.id)
    expect(snapAfter.session.error).toBeNull()
    await vi.waitFor(() => expect(promptedBlocks).toHaveLength(2))

    expect(worktrees.create).toHaveBeenCalledTimes(2)
    expect(openedCwds).toEqual([oldWtPath, newWtPath])
    expect(sessions.summary(created.id).worktree?.state).toBe('ready')
    expect(sessions.summary(created.id).worktree?.branch).toBe('feat/fresh-branch')
  })
})
