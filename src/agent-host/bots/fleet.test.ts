import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BOT_LOCAL_HOST_KEY, type BotHostTarget, type BotLoadBalancingSettings } from '@shared/bots'
import {
  assignFleetTasks,
  buildFleetCandidates,
  fleetBranchName,
  normalizeGitRemoteKey,
  prepareLocalFleetRepo,
  syncLocalFleetBranch,
} from './fleet'

const execFileAsync = promisify(execFile)

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout.trim()
}

function makeTarget(overrides: Partial<BotHostTarget> & { name: string }): BotHostTarget {
  return {
    hostId: null,
    platform: 'darwin',
    online: true,
    self: false,
    projects: [],
    agents: [
      { id: 'claude-code', name: 'Claude Code', ready: true, mcp: true },
      { id: 'codex', name: 'Codex', ready: true, mcp: true },
      { id: 'antigravity', name: 'Antigravity', ready: true, mcp: true },
    ],
    load: { cpuPct: 10, memPct: 30, workingSessions: 0 },
    ...overrides,
  }
}

describe('fleet load balancing & git sync', () => {
  it('normalizes GitHub and Gitee SSH/HTTPS URLs into identical remote keys', () => {
    expect(normalizeGitRemoteKey('git@github.com:KettuAI/Kettu.git')).toBe('github.com/kettuai/kettu')
    expect(normalizeGitRemoteKey('https://github.com/KettuAI/Kettu')).toBe('github.com/kettuai/kettu')
    expect(normalizeGitRemoteKey('git@gitee.com:Elliot/CarMap.git')).toBe('gitee.com/elliot/carmap')
    expect(normalizeGitRemoteKey('https://gitee.com/Elliot/CarMap.git')).toBe(
      'gitee.com/elliot/carmap',
    )
    expect(normalizeGitRemoteKey('ssh://git@gitee.com:22/Elliot/CarMap.git')).toBe(
      'gitee.com/elliot/carmap',
    )
    expect(normalizeGitRemoteKey('/local/path/repo')).toBeNull()
    expect(normalizeGitRemoteKey('--upload-pack=evil')).toBeNull()
  })

  it('spreads parallel tasks across A/B/C/D/E using each device configured agent, model, and load', () => {
    const remoteKey = 'github.com/org/app'
    const targets: BotHostTarget[] = [
      makeTarget({
        hostId: null,
        self: true,
        name: 'Device-A',
        projects: [{ path: '/a/app', name: 'app', gitRemoteKey: remoteKey }],
        load: { cpuPct: 15, memPct: 40, workingSessions: 2 },
      }),
      makeTarget({
        hostId: 'host-b',
        name: 'Device-B',
        load: { cpuPct: 10, memPct: 20, workingSessions: 0 },
      }),
      makeTarget({
        hostId: 'host-c',
        name: 'Device-C',
        load: { cpuPct: 5, memPct: 20, workingSessions: 0 },
      }),
    ]
    const lb: BotLoadBalancingSettings = {
      enabled: true,
      syncFeatureUpdates: true,
      autoPushBranches: true,
      hosts: {
        [BOT_LOCAL_HOST_KEY]: {
          enabled: true,
          agentId: 'claude-code',
          model: 'claude-opus-4-6',
          maxConcurrent: 4,
        },
        'host-b': {
          enabled: true,
          agentId: 'codex',
          model: 'gpt-5.4',
          maxConcurrent: 4,
        },
        'host-c': {
          enabled: true,
          agentId: 'antigravity',
          model: 'gemini-3.1-pro',
          maxConcurrent: 4,
        },
      },
    }

    const candidates = buildFleetCandidates({
      targets,
      lbSettings: lb,
      remoteKey,
      defaultAgentId: 'claude-code',
      defaultModel: null,
    })
    expect(candidates.map((c) => [c.hostKey, c.agentId, c.model, c.hasLocalRepo])).toEqual([
      ['local', 'claude-code', 'claude-opus-4-6', true],
      ['host-b', 'codex', 'gpt-5.4', false],
      ['host-c', 'antigravity', 'gemini-3.1-pro', false],
    ])

    const assigned = assignFleetTasks({
      targets,
      approvedHostKeys: new Set(['local', 'host-b', 'host-c']),
      lbSettings: lb,
      remoteKey,
      tasks: [
        { title: 'UI layer', prompt: 'Build UI' },
        { title: 'API layer', prompt: 'Build API' },
        { title: 'Tests', prompt: 'Write tests' },
      ],
      defaultAgentId: 'claude-code',
      defaultModel: null,
      globalMaxConcurrent: 6,
    })

    // Idle Device-C and Device-B get the first two tasks; all assignments use each host's configured model.
    expect(assigned[0]).toMatchObject({
      hostKey: 'host-c',
      agentId: 'antigravity',
      model: 'gemini-3.1-pro',
    })
    expect(assigned[1]).toMatchObject({
      hostKey: 'host-b',
      agentId: 'codex',
      model: 'gpt-5.4',
    })
    expect(assigned.every((a) => a.model !== null)).toBe(true)
    expect(fleetBranchName('fleet_abc123', 'Fix Map UI', 'Device-B', 1)).toBe(
      'kettu/fleet/abc123/2-fix-map-ui-device-b',
    )
  })

  it('matches same-harness agents across multi-account instances and never leaks an incompatible model across harnesses', () => {
    const remoteKey = 'github.com/org/app'
    const targets: BotHostTarget[] = [
      makeTarget({
        hostId: 'mbp-with-agy',
        name: 'MacbookPro',
        agents: [
          { id: 'claude-code', name: 'Claude Code', ready: true, mcp: true },
          { id: 'antigravity', name: 'Antigravity', ready: true, mcp: true },
        ],
      }),
      makeTarget({
        hostId: 'box-claude-only',
        name: 'ClaudeOnlyBox',
        agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
      }),
    ]
    const candidates = buildFleetCandidates({
      targets,
      lbSettings: { enabled: true, syncFeatureUpdates: true, autoPushBranches: true, hosts: {} },
      remoteKey,
      defaultAgentId: 'antigravity~antigravity-tony',
      defaultModel: 'gemini-4-neon',
    })
    // Multi-account antigravity~tony matches antigravity on MacbookPro and keeps gemini-4-neon.
    expect(candidates[0]).toMatchObject({
      hostKey: 'mbp-with-agy',
      agentId: 'antigravity',
      model: 'gemini-4-neon',
    })
    // Host with only claude-code MUST NOT inherit gemini-4-neon (falls back to null -> agent default).
    expect(candidates[1]).toMatchObject({
      hostKey: 'box-claude-only',
      agentId: 'claude-code',
      model: null,
    })

    // Stale bare-harness host override ("antigravity") on a multi-account host automatically resolves
    // to a registered multi-account instance ("antigravity~antigravity-soderman") instead of failing.
    const multiAccountTarget = makeTarget({
      hostId: null,
      self: true,
      name: 'Elliots-Mini',
      agents: [
        { id: 'claude-code', name: 'Claude Code', ready: true, mcp: true },
        {
          id: 'antigravity~antigravity-soderman',
          name: 'Antigravity · soderman',
          ready: true,
          mcp: true,
        },
      ],
    })
    const multiAssigned = assignFleetTasks({
      targets: [multiAccountTarget],
      approvedHostKeys: new Set([BOT_LOCAL_HOST_KEY]),
      lbSettings: {
        enabled: true,
        syncFeatureUpdates: true,
        autoPushBranches: true,
        hosts: {
          [BOT_LOCAL_HOST_KEY]: {
            enabled: true,
            agentId: 'antigravity',
            model: null,
            maxConcurrent: null,
          },
        },
      },
      remoteKey,
      tasks: [{ title: 'Track 1', prompt: 'Optimize network' }],
      defaultAgentId: 'antigravity~antigravity-tony',
      defaultModel: 'gemini-4-neon',
      globalMaxConcurrent: 6,
    })
    expect(multiAssigned[0]).toMatchObject({
      agentId: 'antigravity~antigravity-soderman',
      model: 'gemini-4-neon',
    })
  })

  describe('real git repo pool & peer branch sync', () => {
    let tmpDir: string
    let bareOrigin: string
    let repoA: string
    let repoB: string

    beforeEach(async () => {
      tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-fleet-git-'))
      bareOrigin = path.join(tmpDir, 'origin.git')
      repoA = path.join(tmpDir, 'repo-a')
      repoB = path.join(tmpDir, 'repo-b')

      await execFileAsync('git', ['init', '--bare', bareOrigin])
      await execFileAsync('git', ['clone', bareOrigin, repoA])
      await git(repoA, ['config', 'user.email', 'test@kettu.dev'])
      await git(repoA, ['config', 'user.name', 'Kettu Test'])
      await writeFile(path.join(repoA, 'README.md'), '# Fleet Demo\n')
      await git(repoA, ['add', 'README.md'])
      await git(repoA, ['commit', '-m', 'init'])
      await git(repoA, ['branch', '-M', 'main'])
      await git(repoA, ['push', '-u', 'origin', 'main'])
      await execFileAsync('git', ['clone', bareOrigin, repoB])
    })

    afterEach(async () => {
      await rm(tmpDir, { recursive: true, force: true })
    })

    it('pushes branch changes from device A and fetches them into sibling device B', async () => {
      await git(repoA, ['checkout', '-b', 'kettu/fleet/b1/1-feature-a'])
      await writeFile(path.join(repoA, 'feature-a.ts'), 'export const a = 1\n')

      const pushed = await syncLocalFleetBranch({
        workDir: repoA,
        mode: 'push',
        remoteBranch: 'kettu/fleet/b1/1-feature-a',
        commitMessage: 'feat: device A progress',
      })
      expect(pushed.branch).toBe('kettu/fleet/b1/1-feature-a')
      expect(pushed.sha).toMatch(/^[0-9a-f]{40}$/)
      expect(pushed.changed).toBe(true)

      const fetched = await syncLocalFleetBranch({
        workDir: repoB,
        mode: 'fetch',
        remoteBranch: 'kettu/fleet/b1/1-feature-a',
      })
      expect(fetched.sha).toBe(pushed.sha)
      const peerContent = await git(repoB, ['show', `origin/${pushed.branch}:feature-a.ts`])
      expect(peerContent).toBe('export const a = 1')

      // Refuses pushing directly to main.
      await git(repoA, ['checkout', 'main'])
      await expect(
        syncLocalFleetBranch({
          workDir: repoA,
          mode: 'push',
          remoteBranch: 'main',
        }),
      ).rejects.toThrow(/protected/i)

      // prepareLocalFleetRepo rejects local non-remote URLs cleanly.
      await expect(
        prepareLocalFleetRepo({
          repoUrl: bareOrigin,
          remoteKey: 'github.com/org/app',
          projects: [],
          homeDir: tmpDir,
        }),
      ).rejects.toThrow(/Invalid or unsupported/i)
    })
  })
})
