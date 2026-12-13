// Gitee REST API v5 integration, token persistence, and HTTPS auth helpers for git operations.

import { chmod, mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  GITEE_PULL_REQUEST_URL,
  type ForgeRepository,
  type GitTools,
  type PullRequest,
  type PullRequestState,
  type RemoteRepository,
  type RepositoryVisibility,
} from '@shared/git'
import type { BranchPullRequest } from './api'
import type { PullRequestDraft } from './operations'

const GITEE_API_BASE = 'https://gitee.com/api/v5'
const GITEE_TIMEOUT_MS = 15_000
const GITEE_AUTH_FILENAME = 'gitee-auth.json'

interface StoredGiteeAuth {
  token: string
  account: string | null
  updatedAt: number
}

export interface GiteeAuthInfo {
  token: string
  account: string | null
  source: 'stored' | 'env'
}

export type GiteeToolStatus = NonNullable<GitTools['gitee']>

function authFilePath(stateDir: string): string {
  return path.join(stateDir, GITEE_AUTH_FILENAME)
}

async function replaceFileSafe(tmpPath: string, targetPath: string): Promise<void> {
  try {
    await rename(tmpPath, targetPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EEXIST' || code === 'EACCES')) {
      await rm(targetPath, { force: true })
      await rename(tmpPath, targetPath)
      return
    }
    throw error
  }
}

/** Reads the saved Gitee token from stateDir, falling back to `GITEE_TOKEN` in env. */
export async function readGiteeAuth(
  stateDir: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<GiteeAuthInfo | null> {
  if (stateDir) {
    try {
      const raw = await readFile(authFilePath(stateDir), 'utf8')
      const parsed = JSON.parse(raw) as Partial<StoredGiteeAuth>
      if (typeof parsed.token === 'string' && parsed.token.trim().length > 0) {
        return {
          token: parsed.token.trim(),
          account: typeof parsed.account === 'string' && parsed.account.trim() ? parsed.account.trim() : null,
          source: 'stored',
        }
      }
    } catch {
      // File missing or unreadable; fall back to env.
    }
  }
  const envToken = env.GITEE_TOKEN?.trim()
  if (envToken) {
    return { token: envToken, account: null, source: 'env' }
  }
  return null
}

/** Saves a verified Gitee personal access token with restrictive permissions. */
export async function saveGiteeAuth(
  stateDir: string,
  token: string,
  account: string | null,
): Promise<void> {
  await mkdir(stateDir, { recursive: true })
  const target = authFilePath(stateDir)
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
  const payload: StoredGiteeAuth = {
    token: token.trim(),
    account,
    updatedAt: Date.now(),
  }
  await writeFile(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
  if (process.platform !== 'win32') {
    await chmod(tmp, 0o600).catch(() => {})
  }
  await replaceFileSafe(tmp, target)
}

/** Removes any stored Gitee token from stateDir. */
export async function clearGiteeAuth(stateDir: string | undefined): Promise<void> {
  if (!stateDir) return
  try {
    await unlink(authFilePath(stateDir))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/**
 * Extra `git` `-c` arguments that authenticate HTTPS requests to `gitee.com` using the configured
 * personal access token without writing credentials to `.git/config`.
 */
export function giteeGitAuthArgs(
  url: string | null | undefined,
  auth: GiteeAuthInfo | null,
): string[] {
  if (!auth?.token || !url) return []
  const trimmed = url.trim()
  if (!/^https:\/\/(?:www\.)?gitee\.com\//i.test(trimmed)) return []
  // Respect URLs that already carry explicit credentials.
  if (/^https:\/\/[^/@]+@/i.test(trimmed)) return []
  const user = auth.account?.trim() || 'oauth2'
  const basic = Buffer.from(`${user}:${auth.token}`, 'utf8').toString('base64')
  return ['-c', `http.https://gitee.com/.extraHeader=Authorization: Basic ${basic}`]
}

/** Scrubs any accidental Gitee token or Basic auth header from a log or error string. */
export function sanitizeGiteeLog(text: string, token?: string | null): string {
  let cleaned = text.replace(/Authorization:\s*Basic\s+[A-Za-z0-9+/=]+/gi, 'Authorization: Basic [REDACTED]')
  cleaned = cleaned.replace(/(access_token=)[^&\s"']+/gi, '$1[REDACTED]')
  if (token && token.length >= 6) {
    cleaned = cleaned.split(token).join('[REDACTED]')
  }
  return cleaned
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value !== 'string' || !value) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

async function giteeRequest<T>(
  endpoint: string,
  options: {
    method?: 'GET' | 'POST'
    token?: string | null
    query?: Record<string, string | number | undefined>
    body?: Record<string, unknown>
    fetchImpl?: typeof fetch
  } = {},
): Promise<T> {
  const url = new URL(`${GITEE_API_BASE}${endpoint}`)
  if (options.token && options.method !== 'POST') {
    url.searchParams.set('access_token', options.token)
  }
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined) url.searchParams.set(k, String(v))
    }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), GITEE_TIMEOUT_MS)
  timer.unref()
  const fetchFn = options.fetchImpl ?? globalThis.fetch
  try {
    const response = await fetchFn(url.toString(), {
      method: options.method ?? 'GET',
      headers: {
        Accept: 'application/json',
        ...(options.method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        'User-Agent': 'Kettu-Desktop',
      },
      body:
        options.method === 'POST'
          ? JSON.stringify({
              ...(options.body ?? {}),
              ...(options.token ? { access_token: options.token } : {}),
            })
          : undefined,
      signal: controller.signal,
    })
    const text = await response.text()
    let data: unknown = null
    if (text) {
      try {
        data = JSON.parse(text)
      } catch {
        data = text
      }
    }
    if (!response.ok) {
      const detail =
        isObject(data) && typeof data.message === 'string'
          ? data.message
          : typeof data === 'string' && data.trim()
            ? data.trim().slice(0, 240)
            : `HTTP ${response.status}`
      const err = new Error(sanitizeGiteeLog(`Gitee API error (${response.status}): ${detail}`, options.token))
      ;(err as Error & { status?: number }).status = response.status
      throw err
    }
    return data as T
  } catch (error) {
    if ((error as Error & { status?: number }).status !== undefined) {
      throw error
    }
    if ((error as Error).name === 'AbortError') {
      throw new Error('Gitee API request timed out', { cause: error })
    }
    throw new Error(sanitizeGiteeLog((error as Error).message || String(error), options.token), {
      cause: error,
    })
  } finally {
    clearTimeout(timer)
  }
}

/** Verifies a Gitee token and returns the authenticated user's login name. */
export async function verifyGiteeToken(
  token: string,
  fetchImpl?: typeof fetch,
): Promise<{ login: string; name: string | null }> {
  const user = await giteeRequest<Record<string, unknown>>('/user', { token, fetchImpl })
  const login = str(user.login).trim()
  if (!login) throw new Error('Gitee API did not return a user login')
  const name = str(user.name).trim() || null
  return { login, name }
}

/** Probes configured Gitee credentials for `GitTools.gitee`. */
export async function probeGiteeTool(
  stateDir: string | undefined,
  env: NodeJS.ProcessEnv,
  fetchImpl?: typeof fetch,
): Promise<{ status: GiteeToolStatus; auth: GiteeAuthInfo | null }> {
  const auth = await readGiteeAuth(stateDir, env)
  if (!auth) {
    return {
      status: { state: 'not-configured', account: null },
      auth: null,
    }
  }
  try {
    const user = await verifyGiteeToken(auth.token, fetchImpl)
    const enriched: GiteeAuthInfo = { ...auth, account: user.login }
    if (stateDir && auth.source === 'stored' && auth.account !== user.login) {
      await saveGiteeAuth(stateDir, auth.token, user.login).catch(() => {})
    }
    return {
      status: { state: 'ready', account: user.login },
      auth: enriched,
    }
  } catch (error) {
    const status = (error as Error & { status?: number }).status
    // Keep cached account if it was a transient network error, mark invalid on 401/403.
    if (status === 401 || status === 403) {
      return {
        status: {
          state: 'invalid',
          account: auth.account,
          error: (error as Error).message,
        },
        auth,
      }
    }
    return {
      status: {
        state: auth.account ? 'ready' : 'invalid',
        account: auth.account,
        error: (error as Error).message,
      },
      auth,
    }
  }
}

function mapGiteePrState(rawState: string, draft: boolean): PullRequestState {
  const lower = rawState.toLowerCase()
  if (lower === 'merged') return 'merged'
  if (lower === 'closed') return 'closed'
  return draft ? 'draft' : 'open'
}

/** Maps a Gitee REST API v5 pull request object into Kettu's shared PullRequest model. */
export function mapGiteePullRequest(raw: unknown, fallbackRepo?: { owner: string; repo: string }): PullRequest | null {
  if (!isObject(raw)) return null
  const num = typeof raw.number === 'number' ? raw.number : Number(raw.number)
  if (!Number.isSafeInteger(num) || num < 1) return null
  const baseObj = isObject(raw.base) ? raw.base : null
  const headObj = isObject(raw.head) ? raw.head : null
  const baseRepo = baseObj && isObject(baseObj.repo) ? baseObj.repo : null
  const headRepo = headObj && isObject(headObj.repo) ? headObj.repo : null
  const fullName = str(baseRepo?.full_name)
  const [parsedOwner, parsedRepo] = fullName.includes('/') ? fullName.split('/') : []
  const owner = parsedOwner || fallbackRepo?.owner || ''
  const repo = parsedRepo || fallbackRepo?.repo || ''
  if (!owner || !repo) return null

  const canonicalUrl = `https://gitee.com/${owner}/${repo}/pulls/${num}`
  const htmlUrl = str(raw.html_url)
  const url = GITEE_PULL_REQUEST_URL.test(htmlUrl) ? htmlUrl : canonicalUrl

  const draft = raw.draft === true
  const state = mapGiteePrState(str(raw.state), draft)
  const userObj = isObject(raw.user) ? raw.user : null
  const login = str(userObj?.login)
  const author = login
    ? {
        login,
        name: str(userObj?.name) || null,
        bot: false,
      }
    : null

  const mergeable =
    raw.mergeable === true ? 'clean' : raw.mergeable === false ? 'conflicting' : 'unknown'
  const createdAt = parseTimestamp(raw.created_at) ?? Date.now()
  const updatedAt = parseTimestamp(raw.updated_at) ?? createdAt
  const mergedAt = parseTimestamp(raw.merged_at)
  const closedAt = parseTimestamp(raw.closed_at)
  const headFull = str(headRepo?.full_name)
  const crossRepository = Boolean(headFull && fullName && headFull.toLowerCase() !== fullName.toLowerCase())

  return {
    provider: 'gitee',
    url,
    owner,
    repo,
    number: num,
    title: str(raw.title) || `#${num}`,
    state,
    head: str(headObj?.ref),
    base: str(baseObj?.ref),
    headOid: str(headObj?.sha) || null,
    crossRepository,
    checks: {
      state: 'none',
      passed: 0,
      failed: 0,
      pending: 0,
      runs: [],
    },
    review: null,
    mergeable,
    updatedAt,
    author,
    createdAt,
    mergedAt,
    closedAt,
    additions: typeof raw.additions === 'number' ? raw.additions : 0,
    deletions: typeof raw.deletions === 'number' ? raw.deletions : 0,
    changedFiles: typeof raw.changed_files === 'number' ? raw.changed_files : 0,
  }
}

/** Lists pull requests for a Gitee repository, returning both the current branch's PR and per-branch summaries. */
export async function listGiteePullRequests(
  repo: ForgeRepository,
  currentBranch: string | null,
  token: string,
  fetchImpl?: typeof fetch,
): Promise<{
  current: PullRequest | null
  byBranch: Map<string, BranchPullRequest>
}> {
  const rows = await giteeRequest<unknown[]>(
    `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/pulls`,
    {
      token,
      query: {
        state: 'all',
        sort: 'updated',
        direction: 'desc',
        per_page: 50,
      },
      fetchImpl,
    },
  )
  const prs = Array.isArray(rows)
    ? rows
        .map((row) => mapGiteePullRequest(row, repo))
        .filter((pr): pr is PullRequest => pr !== null)
    : []

  const byBranch = new Map<string, BranchPullRequest>()
  let current: PullRequest | null = null
  const rank = (state: PullRequestState): number =>
    state === 'open' || state === 'draft' ? 2 : state === 'merged' ? 1 : 0

  for (const pr of prs) {
    if (pr.head) {
      const existing = byBranch.get(pr.head)
      if (!existing || rank(pr.state) > rank(existing.state)) {
        byBranch.set(pr.head, {
          number: pr.number,
          state: pr.state,
          url: pr.url,
          failing: false,
        })
      }
      if (currentBranch && pr.head === currentBranch && !pr.crossRepository) {
        if (!current || rank(pr.state) > rank(current.state)) {
          current = pr
        }
      }
    }
  }
  return { current, byBranch }
}

/** Fetches one Gitee pull request by its canonical URL. */
export async function viewGiteePullRequestByUrl(
  url: string,
  token: string | null,
  fetchImpl?: typeof fetch,
): Promise<PullRequest> {
  const match = GITEE_PULL_REQUEST_URL.exec(url)
  if (!match) throw new Error('Not a Gitee pull request URL')
  const owner = match[1]!
  const repo = match[2]!
  const number = match[3]!
  const raw = await giteeRequest<unknown>(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}`,
    { token, fetchImpl },
  )
  const mapped = mapGiteePullRequest(raw, { owner, repo })
  if (!mapped) throw new Error('Gitee returned an unreadable pull request')
  return mapped
}

/** Creates a pull request on Gitee via REST API v5. */
export async function createGiteePullRequest(
  repo: ForgeRepository,
  draft: PullRequestDraft,
  token: string,
  fetchImpl?: typeof fetch,
): Promise<PullRequest> {
  const raw = await giteeRequest<unknown>(
    `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/pulls`,
    {
      method: 'POST',
      token,
      body: {
        title: draft.title,
        head: draft.head,
        base: draft.base,
        body: draft.body,
        draft: draft.draft,
      },
      fetchImpl,
    },
  )
  const mapped = mapGiteePullRequest(raw, repo)
  if (!mapped) throw new Error('Gitee created a pull request with an unreadable response')
  return mapped
}

/** Creates a new Gitee repository under the authenticated user's account. */
export async function createGiteeRepository(
  name: string,
  visibility: RepositoryVisibility,
  token: string,
  fetchImpl?: typeof fetch,
): Promise<{
  owner: string
  repo: string
  htmlUrl: string
  cloneUrl: string
  sshUrl: string | null
}> {
  const raw = await giteeRequest<Record<string, unknown>>('/user/repos', {
    method: 'POST',
    token,
    body: {
      name,
      private: visibility === 'private',
      auto_init: false,
    },
    fetchImpl,
  })
  const fullName = str(raw.full_name)
  const [owner = '', repo = name] = fullName.includes('/') ? fullName.split('/') : []
  const htmlUrl = str(raw.html_url) || `https://gitee.com/${owner}/${repo}`
  const cloneUrl = str(raw.clone_url) || `${htmlUrl}.git`
  const sshUrl = str(raw.ssh_url) || null
  return { owner, repo, htmlUrl, cloneUrl, sshUrl }
}

/** Lists repositories accessible to the authenticated Gitee user, filtered by optional query. */
export async function listGiteeRepositories(
  token: string,
  query?: string,
  fetchImpl?: typeof fetch,
): Promise<RemoteRepository[]> {
  const rows = await giteeRequest<unknown[]>('/user/repos', {
    token,
    query: {
      sort: 'pushed',
      direction: 'desc',
      per_page: 100,
      ...(query?.trim() ? { q: query.trim() } : {}),
    },
    fetchImpl,
  })
  if (!Array.isArray(rows)) return []
  const needle = query?.trim().toLowerCase() ?? ''
  const repos: RemoteRepository[] = []
  for (const row of rows) {
    if (!isObject(row)) continue
    const fullName = str(row.full_name)
    const [owner, repo] = fullName.includes('/') ? fullName.split('/') : []
    if (!owner || !repo) continue
    const description = str(row.description).trim() || null
    if (
      needle &&
      !fullName.toLowerCase().includes(needle) &&
      !(description?.toLowerCase().includes(needle) ?? false)
    ) {
      continue
    }
    const htmlUrl = str(row.html_url) || `https://gitee.com/${owner}/${repo}`
    const cloneUrl = str(row.clone_url) || `${htmlUrl}.git`
    const sshUrl = str(row.ssh_url) || null
    repos.push({
      forge: 'gitee',
      owner,
      repo,
      fullName,
      description,
      private: row.private === true,
      cloneUrl,
      sshUrl,
      htmlUrl,
      defaultBranch: str(row.default_branch) || null,
      updatedAt: parseTimestamp(row.pushed_at ?? row.updated_at),
    })
  }
  return repos
}
