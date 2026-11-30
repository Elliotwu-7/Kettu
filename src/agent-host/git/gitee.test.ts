import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { forgeOf } from '@shared/git'
import { parseForgeRemote } from './parse'
import {
  clearGiteeAuth,
  createGiteePullRequest,
  createGiteeRepository,
  giteeGitAuthArgs,
  listGiteePullRequests,
  listGiteeRepositories,
  mapGiteePullRequest,
  probeGiteeTool,
  readGiteeAuth,
  sanitizeGiteeLog,
  saveGiteeAuth,
} from './gitee'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'kettu-gitee-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('forge & Gitee URL parsing', () => {
  it('parses Gitee and GitHub HTTPS/SSH remotes via parseForgeRemote', () => {
    expect(parseForgeRemote('https://gitee.com/alice/demo.git')).toEqual({
      forge: 'gitee',
      owner: 'alice',
      repo: 'demo',
    })
    expect(parseForgeRemote('git@gitee.com:org/repo-name.git')).toEqual({
      forge: 'gitee',
      owner: 'org',
      repo: 'repo-name',
    })
    expect(parseForgeRemote('https://github.com/alice/demo.git')).toEqual({
      forge: 'github',
      owner: 'alice',
      repo: 'demo',
    })
    expect(parseForgeRemote('https://gitlab.com/alice/demo.git')).toBeNull()
  })

  it('extracts forge repository via forgeOf', () => {
    expect(
      forgeOf({ forge: { forge: 'gitee', owner: 'owner', repo: 'repo', host: 'gitee.com' } })?.forge,
    ).toBe('gitee')
    expect(forgeOf({ github: { owner: 'owner', repo: 'repo' } })?.forge).toBe('github')
    expect(forgeOf({})).toBeNull()
  })
})

describe('Gitee auth persistence & git helpers', () => {
  it('saves, reads, falls back to env, and clears tokens', async () => {
    const dir = await makeTempDir()
    expect(await readGiteeAuth(dir, {})).toBeNull()
    expect(await readGiteeAuth(dir, { GITEE_TOKEN: 'env-tok-123' })).toEqual({
      token: 'env-tok-123',
      account: null,
      source: 'env',
    })

    await saveGiteeAuth(dir, 'stored-secret-token', 'elliot')
    expect(await readGiteeAuth(dir, { GITEE_TOKEN: 'env-tok-123' })).toEqual({
      token: 'stored-secret-token',
      account: 'elliot',
      source: 'stored',
    })

    await clearGiteeAuth(dir)
    expect(await readGiteeAuth(dir, {})).toBeNull()
  })

  it('builds Basic auth extraHeader args only for bare Gitee HTTPS URLs and scrubs logs', () => {
    const auth = { token: 'supersecrettoken123', account: 'elliot', source: 'stored' as const }
    const args = giteeGitAuthArgs('https://gitee.com/elliot/app.git', auth)
    expect(args).toHaveLength(2)
    expect(args[0]).toBe('-c')
    expect(args[1]).toContain('http.https://gitee.com/.extraHeader=Authorization: Basic ')

    expect(giteeGitAuthArgs('git@gitee.com:elliot/app.git', auth)).toEqual([])
    expect(giteeGitAuthArgs('https://github.com/elliot/app.git', auth)).toEqual([])
    expect(giteeGitAuthArgs('https://user:pass@gitee.com/elliot/app.git', auth)).toEqual([])

    const dirty =
      'fatal: Authorization: Basic dXNlcjpwYXNz access_token=supersecrettoken123 supersecrettoken123'
    const clean = sanitizeGiteeLog(dirty, auth.token)
    expect(clean).not.toContain('supersecrettoken123')
    expect(clean).not.toContain('dXNlcjpwYXNz')
    expect(clean).toContain('[REDACTED]')
  })
})

describe('Gitee REST API v5 integration', () => {
  it('probes token status and handles 401 invalid tokens', async () => {
    const dir = await makeTempDir()
    await saveGiteeAuth(dir, 'valid-token-xyz', null)

    const okFetch = vi.fn(async () =>
      new Response(JSON.stringify({ login: 'tony', name: 'Tony' }), { status: 200 }),
    ) as unknown as typeof fetch
    const probed = await probeGiteeTool(dir, {}, okFetch)
    expect(probed.status).toEqual({ state: 'ready', account: 'tony' })
    expect((await readGiteeAuth(dir, {}))?.account).toBe('tony')

    const badFetch = vi.fn(async () =>
      new Response(JSON.stringify({ message: '401 Unauthorized' }), { status: 401 }),
    ) as unknown as typeof fetch
    const invalid = await probeGiteeTool(dir, {}, badFetch)
    expect(invalid.status.state).toBe('invalid')
  })

  it('maps and lists Gitee pull requests and creates PR/repo', async () => {
    const rawPr = {
      number: 12,
      title: 'Add feature',
      state: 'open',
      draft: false,
      html_url: 'https://gitee.com/alice/app/pulls/12',
      mergeable: true,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-02T00:00:00Z',
      user: { login: 'alice', name: 'Alice' },
      head: { ref: 'feat/x', sha: 'abc123', repo: { full_name: 'alice/app' } },
      base: { ref: 'main', repo: { full_name: 'alice/app' } },
      additions: 10,
      deletions: 2,
      changed_files: 3,
    }
    const mapped = mapGiteePullRequest(rawPr)
    expect(mapped).toMatchObject({
      number: 12,
      owner: 'alice',
      repo: 'app',
      head: 'feat/x',
      base: 'main',
      state: 'open',
      mergeable: 'clean',
      url: 'https://gitee.com/alice/app/pulls/12',
    })

    const listFetch = vi.fn(async () =>
      new Response(JSON.stringify([rawPr]), { status: 200 }),
    ) as unknown as typeof fetch
    const listed = await listGiteePullRequests(
      { forge: 'gitee', owner: 'alice', repo: 'app', host: 'gitee.com' },
      'feat/x',
      'tok',
      listFetch,
    )
    expect(listed.current?.number).toBe(12)
    expect(listed.byBranch.get('feat/x')?.state).toBe('open')

    const createdPr = await createGiteePullRequest(
      { forge: 'gitee', owner: 'alice', repo: 'app', host: 'gitee.com' },
      { repo: 'alice/app', title: 'Add feature', body: 'Details', head: 'feat/x', base: 'main', draft: false },
      'tok',
      vi.fn(async () => new Response(JSON.stringify(rawPr), { status: 201 })) as unknown as typeof fetch,
    )
    expect(createdPr.number).toBe(12)

    const createdRepo = await createGiteeRepository(
      'new-app',
      'private',
      'tok',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            full_name: 'alice/new-app',
            html_url: 'https://gitee.com/alice/new-app',
            clone_url: 'https://gitee.com/alice/new-app.git',
            ssh_url: 'git@gitee.com:alice/new-app.git',
          }),
          { status: 201 },
        ),
      ) as unknown as typeof fetch,
    )
    expect(createdRepo.cloneUrl).toBe('https://gitee.com/alice/new-app.git')

    const repos = await listGiteeRepositories(
      'tok',
      'new',
      vi.fn(async () =>
        new Response(
          JSON.stringify([
            {
              full_name: 'alice/new-app',
              description: 'My repo',
              private: true,
              html_url: 'https://gitee.com/alice/new-app',
              clone_url: 'https://gitee.com/alice/new-app.git',
              default_branch: 'master',
            },
            {
              full_name: 'alice/other',
              description: 'Other',
              private: false,
            },
          ]),
          { status: 200 },
        ),
      ) as unknown as typeof fetch,
    )
    expect(repos).toHaveLength(1)
    expect(repos[0]).toMatchObject({
      forge: 'gitee',
      fullName: 'alice/new-app',
      private: true,
      defaultBranch: 'master',
    })
  })
})
