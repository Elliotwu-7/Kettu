import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { AgentId } from '@shared/agents'
import type { ThreadEntry } from '@shared/thread'
import {
  ExternalImporter,
  findClaudeProjectsDir,
  findCodexSessionsDir,
  findPaseoDir,
  findT3DbPath,
  isCodexSubagentMeta,
  isPaseoSubagentRecord,
  isT3SubagentPayload,
  normalizeExternalPath,
  parseT3NativeThreadId,
  scanClaudeSource,
  scanCodexSource,
  scanPaseoSource,
  scanT3Source,
  type ExternalImportTarget,
} from './external-import'
import type { Projects } from './projects'

const temps: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-ext-import-'))
  temps.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function createMockProjects(initial: string[] = []): {
  projects: Projects
  added: string[]
} {
  const set = new Set(initial)
  const added: string[] = []
  const projects = {
    paths: () => [...set],
    find: (p: string) => (set.has(p) ? { path: p } : undefined),
    add: async (p: string) => {
      set.add(p)
      added.push(p)
      return { path: p }
    },
  } as unknown as Projects
  return { projects, added }
}

function createMockSessions(): {
  target: ExternalImportTarget
  imported: Array<{
    agentId: AgentId
    projectPath: string
    acpSessionId: string
    title: string | null
    externalKey: string
    seedEntries?: ThreadEntry[]
  }>
} {
  const imported: Array<{
    agentId: AgentId
    projectPath: string
    acpSessionId: string
    title: string | null
    externalKey: string
    seedEntries?: ThreadEntry[]
  }> = []
  const keys = new Set<string>()
  const acps = new Set<string>()
  const target: ExternalImportTarget = {
    hasExternalSession: (agentId, acpSessionId, externalKey) =>
      keys.has(externalKey) || (!!acpSessionId && acps.has(`${agentId}:${acpSessionId}`)),
    importExternalSession: async (params) => {
      if (
        target.hasExternalSession(params.agentId, params.acpSessionId || null, params.externalKey)
      ) {
        return { imported: false }
      }
      keys.add(params.externalKey)
      if (params.acpSessionId) acps.add(`${params.agentId}:${params.acpSessionId}`)
      imported.push(params)
      return { imported: true }
    },
  }
  return { target, imported }
}

describe('ExternalImporter', () => {
  it('scans T3 Code, Paseo, Codex CLI, and Claude Code and imports selected items safely', async () => {
    const home = await makeTempDir()
    const projAlpha = path.join(home, 'work', 'alpha')
    const projBeta = path.join(home, 'work', 'beta')
    await mkdir(projAlpha, { recursive: true })
    await mkdir(projBeta, { recursive: true })

    // 1. T3 Code SQLite fixture
    const t3Dir = path.join(home, '.t3', 'userdata')
    await mkdir(t3Dir, { recursive: true })
    const db = new DatabaseSync(path.join(t3Dir, 'statev2.sqlite'))
    db.exec(`
      CREATE TABLE projection_projects (
        project_id TEXT PRIMARY KEY,
        title TEXT,
        workspace_root TEXT,
        created_at TEXT,
        updated_at TEXT,
        deleted_at TEXT
      );
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY,
        project_id TEXT,
        title TEXT,
        default_provider TEXT,
        provider_instance_id TEXT,
        active_provider_thread_id TEXT,
        created_at TEXT,
        updated_at TEXT,
        deleted_at TEXT,
        archived_at TEXT
      );
      CREATE TABLE orchestration_v2_projection_messages (
        message_id TEXT PRIMARY KEY,
        thread_id TEXT,
        role TEXT,
        search_text TEXT,
        payload_json TEXT,
        created_at TEXT
      );
    `)
    db.prepare(`INSERT INTO projection_projects VALUES (?, ?, ?, ?, ?, NULL)`).run(
      'p1',
      'Alpha App',
      projAlpha,
      '2026-11-29T10:00:00Z',
      '2026-11-30T10:00:00Z',
    )
    db.prepare(
      `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
    ).run(
      't3-thread-1',
      'p1',
      'Fix Antigravity sync',
      'antigravity',
      'antigravity_tony',
      null,
      '2026-11-29T10:05:00Z',
      '2026-11-30T10:05:00Z',
    )
    db.prepare(`INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, NULL, ?)`).run(
      'm1',
      't3-thread-1',
      'user',
      'Please sync accounts',
      '2026-11-29T10:05:01Z',
    )
    db.prepare(`INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, NULL, ?)`).run(
      'm2',
      't3-thread-1',
      'assistant',
      'Synced successfully.',
      '2026-11-29T10:05:10Z',
    )
    db.close()

    // 2. Paseo fixture
    await mkdir(path.join(home, '.paseo', 'projects'), { recursive: true })
    await writeFile(
      path.join(home, '.paseo', 'projects', 'projects.json'),
      JSON.stringify([{ id: 'pp1', name: 'Beta Tool', path: projBeta }]),
    )
    await mkdir(path.join(home, '.paseo', 'agents', 'paseo-1'), { recursive: true })
    await writeFile(
      path.join(home, '.paseo', 'agents', 'paseo-1', 'agent.json'),
      JSON.stringify({
        id: 'paseo-1',
        provider: 'antigravity',
        cwd: projBeta,
        title: 'Paseo Antigravity thread',
        createdAt: '2026-11-30T08:00:00Z',
        updatedAt: '2026-11-30T09:00:00Z',
        persistence: {
          nativeHandle: 'plugin:{"version":1,"data":{"conversationId":"agy-conv-42"}}',
        },
      }),
    )

    // 3. Codex CLI fixture (with realistic >20KB session_meta payload)
    const codexDir = path.join(home, '.codex', 'sessions', '2026', '11', '30')
    await mkdir(codexDir, { recursive: true })
    await writeFile(
      path.join(codexDir, 'rollout-codex-1.jsonl'),
      [
        JSON.stringify({
          type: 'session_meta',
          payload: {
            id: 'codex-sess-1',
            cwd: projAlpha,
            timestamp: '2026-11-30T07:00:00Z',
            base_instructions: { text: 'x'.repeat(24_000) },
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'user_message', message: 'Refactor build script' },
        }),
      ].join('\n'),
    )

    // 4. Claude Code fixture (+ sidechain that should be skipped)
    const claudeDir = path.join(home, '.claude', 'projects', 'alpha')
    await mkdir(claudeDir, { recursive: true })
    await writeFile(
      path.join(claudeDir, 'claude-sess-1.jsonl'),
      [
        JSON.stringify({
          type: 'custom-title',
          customTitle: 'Claude API design',
          sessionId: 'claude-sess-1',
          cwd: projAlpha,
          timestamp: '2026-11-30T06:00:00Z',
        }),
      ].join('\n'),
    )
    await writeFile(
      path.join(claudeDir, 'sidechain.jsonl'),
      JSON.stringify({
        type: 'user',
        isSidechain: true,
        sessionId: 'claude-side',
        cwd: projAlpha,
      }),
    )

    const { projects, added: addedProjects } = createMockProjects()
    const { target, imported } = createMockSessions()
    const settings: HostSettings = {
      locale: 'en',
      initialSetupDone: true,
      agents: DEFAULT_SETTINGS.agents,
      addedAgents: [
        {
          id: 'antigravity~tony',
          name: 'Antigravity · Tony',
          configDir: path.join(home, '.gemini-agy-t3', 'tony'),
          created: false,
        },
      ],
      disabledAgents: [],
      proxy: DEFAULT_SETTINGS.proxy,
      git: DEFAULT_SETTINGS.git,
      mcp: DEFAULT_SETTINGS.mcp,
      marketplace: DEFAULT_SETTINGS.marketplace,
      startModes: DEFAULT_SETTINGS.startModes,
      idleSessions: DEFAULT_SETTINGS.idleSessions,
      workflow: DEFAULT_SETTINGS.workflow,
      startedSessions: DEFAULT_SETTINGS.startedSessions,
      usage: { fromComputer: false },
      sessionTitles: true,
      promptSuggestions: true,
      continueAfterLimit: false,
      agentPasswords: false,
      lightModel: DEFAULT_SETTINGS.general.lightModel,
      defaultAgent: null,
      computerUse: DEFAULT_SETTINGS.computerUse,
      downloadService: false,
    }
    const enabled = new Set<AgentId>(['antigravity', 'antigravity~tony', 'codex', 'claude-code'])

    const importer = new ExternalImporter({
      projects,
      sessions: target,
      settings: () => settings,
      hasAgent: (id) => enabled.has(id),
      isAgentEnabled: (id) => enabled.has(id),
      platform: 'darwin',
      homeDir: home,
      log: () => {},
    })

    const scan = await importer.scan()
    expect(scan.sources.every((s) => s.available && s.error === null)).toBe(true)
    expect(scan.projects).toHaveLength(2)
    expect(scan.sessions).toHaveLength(4)

    const t3Sess = scan.sessions.find((s) => s.source === 't3')
    expect(t3Sess?.suggestedAgentId).toBe('antigravity~tony')
    expect(t3Sess?.accountHint).toBe('tony')

    const paseoSess = scan.sessions.find((s) => s.source === 'paseo')
    expect(paseoSess?.nativeSessionId).toBe('agy-conv-42')

    const codexSess = scan.sessions.find((s) => s.source === 'codex')
    expect(codexSess?.title).toBe('Refactor build script')

    const claudeSess = scan.sessions.find((s) => s.source === 'claude')
    expect(claudeSess?.title).toBe('Claude API design')

    // Rejects arbitrary paths not discovered in scan
    const badResult = await importer.run({
      projectPaths: ['/etc'],
      sessionIds: [],
    })
    expect(badResult.projectsAdded).toBe(0)
    expect(badResult.failed).toHaveLength(1)

    // Imports all discovered sessions + seeds T3 messages when nativeSessionId is null
    const runResult = await importer.run({
      projectPaths: scan.projects.map((p) => p.path),
      sessionIds: scan.sessions.map((s) => s.id),
    })
    expect(runResult.failed).toEqual([])
    expect(runResult.projectsAdded).toBe(2)
    expect(runResult.sessionsImported).toBe(4)
    expect(addedProjects).toHaveLength(2)

    const importedT3 = imported.find((s) => s.externalKey === t3Sess!.id)
    expect(importedT3?.seedEntries).toHaveLength(2)
    expect(importedT3?.seedEntries?.[1]?.kind).toBe('agent')

    // Re-running skips already imported entries cleanly
    const secondRun = await importer.run({
      projectPaths: scan.projects.map((p) => p.path),
      sessionIds: scan.sessions.map((s) => s.id),
    })
    expect(secondRun.projectsAdded).toBe(0)
    expect(secondRun.projectsSkipped).toBe(2)
    expect(secondRun.sessionsImported).toBe(0)
    expect(secondRun.sessionsSkipped).toBe(4)

    // Pending T3 thread placeholders must not be treated as resumable native session ids
    expect(parseT3NativeThreadId('native-thread:pending%3Arun%3Athread%3A020e9a4c')).toBeNull()
    expect(parseT3NativeThreadId('native-thread:8a50fd2a-573f-4790-9aca-b448afc6beac')).toBe(
      '8a50fd2a-573f-4790-9aca-b448afc6beac',
    )
  })

  it('falls back to seeded history for cross-account T3 Antigravity threads so open never fails', async () => {
    const home = await makeTempDir()
    const proj = path.join(home, 'repo')
    await mkdir(proj, { recursive: true })
    const t3Dir = path.join(home, '.t3', 'userdata')
    await mkdir(t3Dir, { recursive: true })
    const db = new DatabaseSync(path.join(t3Dir, 'statev2.sqlite'))
    db.exec(`
      CREATE TABLE projection_projects (
        project_id TEXT PRIMARY KEY,
        title TEXT,
        workspace_root TEXT,
        created_at TEXT,
        updated_at TEXT,
        deleted_at TEXT
      );
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY,
        project_id TEXT,
        title TEXT,
        default_provider TEXT,
        provider_instance_id TEXT,
        active_provider_thread_id TEXT,
        created_at TEXT,
        updated_at TEXT,
        deleted_at TEXT,
        archived_at TEXT
      );
      CREATE TABLE orchestration_v2_projection_messages (
        message_id TEXT PRIMARY KEY,
        thread_id TEXT,
        role TEXT,
        search_text TEXT,
        payload_json TEXT,
        created_at TEXT
      );
    `)
    db.prepare(`INSERT INTO projection_projects VALUES (?, ?, ?, ?, ?, NULL)`).run(
      'p1',
      'Repo',
      proj,
      '2026-11-30T10:00:00Z',
      '2026-11-30T10:00:00Z',
    )
    db.prepare(
      `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
    ).run(
      't3-cross',
      'p1',
      'Cross-account Antigravity chat',
      'antigravity',
      'antigravity_tony',
      'native-thread:8a50fd2a-573f-4790-9aca-b448afc6beac',
      '2026-11-30T10:05:00Z',
      '2026-11-30T10:05:00Z',
    )
    db.prepare(`INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, NULL, ?)`).run(
      'm1',
      't3-cross',
      'user',
      'Explain architecture',
      '2026-11-30T10:05:01Z',
    )
    db.prepare(`INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, NULL, ?)`).run(
      'm2',
      't3-cross',
      'assistant',
      'Here is the architecture overview.',
      '2026-11-30T10:05:05Z',
    )
    db.close()

    const { projects } = createMockProjects()
    const { target, imported } = createMockSessions()
    const settings: HostSettings = {
      locale: 'en',
      initialSetupDone: true,
      agents: DEFAULT_SETTINGS.agents,
      addedAgents: [], // tony not synced yet -> falls back to default antigravity
      disabledAgents: [],
      proxy: DEFAULT_SETTINGS.proxy,
      git: DEFAULT_SETTINGS.git,
      mcp: DEFAULT_SETTINGS.mcp,
      marketplace: DEFAULT_SETTINGS.marketplace,
      startModes: DEFAULT_SETTINGS.startModes,
      idleSessions: DEFAULT_SETTINGS.idleSessions,
      workflow: DEFAULT_SETTINGS.workflow,
      startedSessions: DEFAULT_SETTINGS.startedSessions,
      usage: { fromComputer: false },
      sessionTitles: true,
      promptSuggestions: true,
      continueAfterLimit: false,
      agentPasswords: false,
      lightModel: DEFAULT_SETTINGS.general.lightModel,
      defaultAgent: null,
      computerUse: DEFAULT_SETTINGS.computerUse,
      downloadService: false,
    }
    const importer = new ExternalImporter({
      projects,
      sessions: target,
      settings: () => settings,
      hasAgent: (id) => id === 'antigravity',
      isAgentEnabled: (id) => id === 'antigravity',
      platform: 'darwin',
      homeDir: home,
      log: () => {},
    })

    const scan = await importer.scan(['t3'])
    expect(scan.sessions).toHaveLength(1)
    const run = await importer.run({
      projectPaths: [],
      sessionIds: [scan.sessions[0]!.id],
    })
    expect(run.failed).toEqual([])
    expect(run.sessionsImported).toBe(1)
    expect(imported[0]!.acpSessionId).toBe('')
    expect(imported[0]!.seedEntries).toHaveLength(2)
  })

  it('supports Windows paths, extended prefixes, and APPDATA/env source locations', async () => {
    expect(normalizeExternalPath('\\\\?\\C:\\Users\\Alice/Work\\Repo', 'win32')).toBe(
      'C:\\Users\\Alice\\Work\\Repo',
    )
    expect(normalizeExternalPath('C:/Dev/Project/', 'win32')).toBe('C:\\Dev\\Project\\')

    const home = await makeTempDir()
    const appData = path.join(home, 'AppData', 'Roaming')
    const codexHome = path.join(home, 'CustomCodex')
    const claudeCfg = path.join(home, 'CustomClaude')
    const env = {
      APPDATA: appData,
      CODEX_HOME: codexHome,
      CLAUDE_CONFIG_DIR: claudeCfg,
    }

    // T3 under %APPDATA%\t3code-v2\userdata
    const t3Dir = path.join(appData, 't3code-v2', 'userdata')
    await mkdir(t3Dir, { recursive: true })
    const dbPath = path.join(t3Dir, 'statev2.sqlite')
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE projection_projects (
        project_id TEXT PRIMARY KEY,
        title TEXT,
        workspace_root TEXT,
        created_at TEXT,
        updated_at TEXT,
        deleted_at TEXT
      );
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY,
        project_id TEXT,
        title TEXT,
        default_provider TEXT,
        provider_instance_id TEXT,
        active_provider_thread_id TEXT,
        created_at TEXT,
        updated_at TEXT,
        deleted_at TEXT,
        archived_at TEXT
      );
      CREATE TABLE orchestration_v2_projection_messages (
        message_id TEXT PRIMARY KEY,
        thread_id TEXT,
        role TEXT,
        search_text TEXT,
        payload_json TEXT,
        created_at TEXT
      );
    `)
    db.prepare(`INSERT INTO projection_projects VALUES (?, ?, ?, ?, ?, NULL)`).run(
      'wp1',
      'WinApp',
      '\\\\?\\C:\\Users\\Elliot/code\\WinApp',
      '2026-11-30T10:00:00Z',
      '2026-11-30T10:00:00Z',
    )
    db.prepare(
      `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
    ).run(
      'wt1',
      'wp1',
      'Windows build fix',
      'codex',
      'codex',
      null,
      '2026-11-30T10:01:00Z',
      '2026-11-30T10:02:00Z',
    )
    db.close()

    // Paseo under %APPDATA%\paseo
    const paseoDir = path.join(appData, 'paseo')
    await mkdir(path.join(paseoDir, 'projects'), { recursive: true })
    await writeFile(
      path.join(paseoDir, 'projects', 'projects.json'),
      JSON.stringify([{ rootPath: 'D:/Repos/MobileApp', displayName: 'MobileApp' }]),
    )

    // Codex under %CODEX_HOME%\sessions
    const codexSessions = path.join(codexHome, 'sessions', '2026', '11')
    await mkdir(codexSessions, { recursive: true })
    await writeFile(
      path.join(codexSessions, 'rollout-win.jsonl'),
      JSON.stringify({
        type: 'session_meta',
        payload: { id: 'win-codex-1', cwd: 'C:\\Users\\Elliot\\code\\WinApp' },
      }),
    )

    // Claude under %CLAUDE_CONFIG_DIR%\projects (+ subagents skipped)
    const claudeProj = path.join(claudeCfg, 'projects', 'winapp')
    await mkdir(path.join(claudeProj, 'subagents'), { recursive: true })
    await writeFile(
      path.join(claudeProj, 'win-claude-1.jsonl'),
      JSON.stringify({
        type: 'user',
        sessionId: 'win-claude-1',
        cwd: 'C:/Users/Elliot/code/WinApp',
        message: { content: 'Check Windows build' },
      }),
    )
    await writeFile(
      path.join(claudeProj, 'subagents', 'sub-1.jsonl'),
      JSON.stringify({
        type: 'user',
        sessionId: 'sub-1',
        cwd: 'C:/Users/Elliot/code/WinApp',
        message: { content: 'Subagent work' },
      }),
    )

    expect(await findT3DbPath(home, env)).toBe(dbPath)
    expect(await findPaseoDir(home, env)).toBe(paseoDir)
    expect(await findCodexSessionsDir(home, env)).toBe(path.join(codexHome, 'sessions'))
    expect(await findClaudeProjectsDir(home, env)).toBe(path.join(claudeCfg, 'projects'))

    const { projects } = createMockProjects()
    const { target } = createMockSessions()
    const settings: HostSettings = {
      locale: 'en',
      initialSetupDone: true,
      agents: DEFAULT_SETTINGS.agents,
      addedAgents: [],
      disabledAgents: [],
      proxy: DEFAULT_SETTINGS.proxy,
      git: DEFAULT_SETTINGS.git,
      mcp: DEFAULT_SETTINGS.mcp,
      marketplace: DEFAULT_SETTINGS.marketplace,
      startModes: DEFAULT_SETTINGS.startModes,
      idleSessions: DEFAULT_SETTINGS.idleSessions,
      workflow: DEFAULT_SETTINGS.workflow,
      startedSessions: DEFAULT_SETTINGS.startedSessions,
      usage: { fromComputer: false },
      sessionTitles: true,
      promptSuggestions: true,
      continueAfterLimit: false,
      agentPasswords: false,
      lightModel: DEFAULT_SETTINGS.general.lightModel,
      defaultAgent: null,
      computerUse: DEFAULT_SETTINGS.computerUse,
      downloadService: false,
    }
    const deps = {
      projects,
      sessions: target,
      settings: () => settings,
      hasAgent: () => true,
      isAgentEnabled: () => true,
      platform: 'win32' as const,
      homeDir: home,
      env,
      log: () => {},
    }

    const t3 = await scanT3Source(home, deps)
    expect(t3.projects[0]?.path).toBe('C:\\Users\\Elliot\\code\\WinApp')
    expect(t3.sessions).toHaveLength(1)

    const paseo = await scanPaseoSource(home, deps)
    expect(paseo.projects[0]?.path).toBe('D:\\Repos\\MobileApp')

    const codex = await scanCodexSource(home, deps)
    expect(codex.sessions[0]?.projectPath).toBe('C:\\Users\\Elliot\\code\\WinApp')

    const claude = await scanClaudeSource(home, deps)
    expect(claude.sessions).toHaveLength(1)
    expect(claude.sessions[0]?.projectPath).toBe('C:\\Users\\Elliot\\code\\WinApp')
  })

  it('excludes subagent / child-process sessions across T3, Paseo, Codex, and Claude Code', async () => {
    expect(
      isT3SubagentPayload(
        JSON.stringify({ createdBy: 'agent', lineage: { relationshipToParent: 'subagent' } }),
      ),
    ).toBe(true)
    expect(
      isT3SubagentPayload(
        JSON.stringify({ createdBy: 'user', lineage: { relationshipToParent: 'fork' } }),
      ),
    ).toBe(false)
    expect(isPaseoSubagentRecord({ labels: { 'paseo.parent-agent-id': 'parent-123' } })).toBe(true)
    expect(isPaseoSubagentRecord({ labels: {} })).toBe(false)
    expect(isCodexSubagentMeta({ source: { subagent: { thread_spawn: {} } } })).toBe(true)
    expect(isCodexSubagentMeta({ parent_thread_id: 'parent-1' })).toBe(true)
    expect(isCodexSubagentMeta({ source: 'vscode' })).toBe(false)

    const home = await makeTempDir()
    const repo = path.join(home, 'app')
    await mkdir(repo, { recursive: true })

    // T3: 1 user thread + 1 subagent thread
    const t3Dir = path.join(home, '.t3', 'userdata')
    await mkdir(t3Dir, { recursive: true })
    const db = new DatabaseSync(path.join(t3Dir, 'statev2.sqlite'))
    db.exec(`
      CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT, created_at TEXT, updated_at TEXT, deleted_at TEXT);
      CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, default_provider TEXT, provider_instance_id TEXT, active_provider_thread_id TEXT, created_at TEXT, updated_at TEXT, deleted_at TEXT, archived_at TEXT, payload_json TEXT);
      CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT, role TEXT, search_text TEXT, payload_json TEXT, created_at TEXT);
    `)
    db.prepare(`INSERT INTO projection_projects VALUES (?, ?, ?, ?, ?, NULL)`).run(
      'p1',
      'App',
      repo,
      '2026-11-30T10:00:00Z',
      '2026-11-30T10:00:00Z',
    )
    db.prepare(
      `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, NULL, ?, ?, NULL, NULL, ?)`,
    ).run(
      't-user',
      'p1',
      'Main user thread',
      'codex',
      'codex',
      '2026-11-30T10:01:00Z',
      '2026-11-30T10:02:00Z',
      JSON.stringify({
        createdBy: 'user',
        lineage: { parentThreadId: null, relationshipToParent: null },
      }),
    )
    db.prepare(
      `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, NULL, ?, ?, NULL, NULL, ?)`,
    ).run(
      't-sub',
      'p1',
      'Spawned helper subagent',
      'codex',
      'codex',
      '2026-11-30T10:03:00Z',
      '2026-11-30T10:04:00Z',
      JSON.stringify({
        createdBy: 'agent',
        lineage: { parentThreadId: 't-user', relationshipToParent: 'subagent' },
      }),
    )
    db.close()

    // Paseo: 1 top-level + 1 child with paseo.parent-agent-id
    await mkdir(path.join(home, '.paseo', 'agents', 'g1'), { recursive: true })
    await writeFile(
      path.join(home, '.paseo', 'agents', 'g1', 'main.json'),
      JSON.stringify({
        id: 'pa-main',
        provider: 'codex',
        cwd: repo,
        title: 'Main Paseo',
        labels: {},
      }),
    )
    await writeFile(
      path.join(home, '.paseo', 'agents', 'g1', 'child.json'),
      JSON.stringify({
        id: 'pa-child',
        provider: 'codex',
        cwd: repo,
        title: 'Child Paseo',
        labels: { 'paseo.parent-agent-id': 'pa-main' },
      }),
    )

    // Codex: 1 user rollout + 1 subagent rollout (and 1 oversized subagent rollout)
    const codexDir = path.join(home, '.codex', 'sessions', '2026', '11')
    await mkdir(codexDir, { recursive: true })
    await writeFile(
      path.join(codexDir, 'main.jsonl'),
      JSON.stringify({
        type: 'session_meta',
        payload: { id: 'cx-main', cwd: repo, source: 'vscode' },
      }),
    )
    await writeFile(
      path.join(codexDir, 'sub.jsonl'),
      JSON.stringify({
        type: 'session_meta',
        payload: {
          id: 'cx-sub',
          cwd: repo,
          source: { subagent: { thread_spawn: { parent_thread_id: 'cx-main' } } },
        },
      }),
    )

    // Claude: 1 main + 1 legacy agent-*.jsonl
    const claudeDir = path.join(home, '.claude', 'projects', 'app')
    await mkdir(claudeDir, { recursive: true })
    await writeFile(
      path.join(claudeDir, 'cl-main.jsonl'),
      JSON.stringify({
        type: 'user',
        sessionId: 'cl-main',
        cwd: repo,
        message: { content: 'Main Claude' },
      }),
    )
    await writeFile(
      path.join(claudeDir, 'agent-helper123.jsonl'),
      JSON.stringify({
        type: 'user',
        sessionId: 'agent-helper123',
        cwd: repo,
        message: { content: 'Helper' },
      }),
    )

    const { projects } = createMockProjects()
    const { target } = createMockSessions()
    const settings: HostSettings = {
      locale: 'en',
      initialSetupDone: true,
      agents: DEFAULT_SETTINGS.agents,
      addedAgents: [],
      disabledAgents: [],
      proxy: DEFAULT_SETTINGS.proxy,
      git: DEFAULT_SETTINGS.git,
      mcp: DEFAULT_SETTINGS.mcp,
      marketplace: DEFAULT_SETTINGS.marketplace,
      startModes: DEFAULT_SETTINGS.startModes,
      idleSessions: DEFAULT_SETTINGS.idleSessions,
      workflow: DEFAULT_SETTINGS.workflow,
      startedSessions: DEFAULT_SETTINGS.startedSessions,
      usage: { fromComputer: false },
      sessionTitles: true,
      promptSuggestions: true,
      continueAfterLimit: false,
      agentPasswords: false,
      lightModel: DEFAULT_SETTINGS.general.lightModel,
      defaultAgent: null,
      computerUse: DEFAULT_SETTINGS.computerUse,
      downloadService: false,
    }
    const importer = new ExternalImporter({
      projects,
      sessions: target,
      settings: () => settings,
      hasAgent: () => true,
      isAgentEnabled: () => true,
      platform: 'darwin',
      homeDir: home,
      log: () => {},
    })
    const scan = await importer.scan()
    expect(scan.sessions.map((s) => s.id).sort()).toEqual([
      'claude:cl-main',
      'codex:cx-main',
      'paseo:pa-main',
      't3:t-user',
    ])
  })
})
