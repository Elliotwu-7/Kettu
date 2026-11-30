import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import {
  classifyAntigravityModelFamily,
  discoverT3IsolatedAntigravityAccounts,
  ensureFreshAntigravityToken,
  listAntigravityAccounts,
  loadToolsAccountQuotas,
  resolveAntigravityLaunchLayout,
  summarizeAntigravityFamilyQuota,
} from './antigravity-accounts'

const temps: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-accounts-'))
  temps.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('antigravity-accounts', () => {
  it('classifies model families and summarizes minimum remaining percentage per family', () => {
    expect(classifyAntigravityModelFamily('gemini-3.1-pro-high')).toBe('gemini4')
    expect(classifyAntigravityModelFamily('gemini-3-flash')).toBe('geminiFlash')
    expect(classifyAntigravityModelFamily('claude-sonnet-4-6')).toBe('claude')
    expect(classifyAntigravityModelFamily('gpt-oss-120b-medium')).toBe('gpt')

    const summary = summarizeAntigravityFamilyQuota([
      { name: 'gemini-3.1-pro-high', family: 'gemini4', remainingPercent: 80, resetTime: null },
      { name: 'gemini-3.1-pro-low', family: 'gemini4', remainingPercent: 60, resetTime: null },
      { name: 'claude-sonnet-4-6', family: 'claude', remainingPercent: 45, resetTime: null },
    ])
    expect(summary).toEqual({
      gemini4: 60,
      geminiFlash: null,
      claude: 45,
      gpt: null,
    })
  })

  it('resolves T3 direct antigravity-acp vs Kettu .gemini launch layouts', async () => {
    const root = await makeTempDir()
    const t3Home = path.join(root, 'tony')
    await mkdir(path.join(t3Home, 'antigravity-acp'), { recursive: true })
    expect(resolveAntigravityLaunchLayout(t3Home, 'darwin')).toEqual({
      geminiDir: t3Home,
      appDataDir: 'antigravity-acp',
      isDirectAcp: true,
    })

    const kettuHome = path.join(root, 'kettu-own')
    await mkdir(kettuHome, { recursive: true })
    expect(resolveAntigravityLaunchLayout(kettuHome, 'darwin')).toEqual({
      geminiDir: path.join(kettuHome, '.gemini'),
      appDataDir: null,
      isDirectAcp: false,
    })
  })

  it('discovers T3 isolated accounts, merges quotas, and distinguishes registered vs unregistered', async () => {
    const home = await makeTempDir()
    const tonyDir = path.join(home, '.gemini-agy-t3', 'tony')
    const elliotDir = path.join(home, '.gemini-agy-t3', 'elliot')
    await mkdir(path.join(tonyDir, 'antigravity-acp'), { recursive: true })
    await mkdir(path.join(elliotDir, 'antigravity-acp'), { recursive: true })
    await writeFile(path.join(tonyDir, 'antigravity-acp', 'acp_token.json'), '{"client_id":"x"}')
    await writeFile(path.join(elliotDir, 'antigravity-acp', 'antigravity-oauth-token'), '{}')

    await mkdir(path.join(home, '.t3', 'userdata'), { recursive: true })
    await writeFile(
      path.join(home, '.t3', 'userdata', 'settings.json'),
      JSON.stringify({
        providerInstances: {
          antigravity_tony: {
            driver: 'antigravity',
            displayName: 'Antigravity · Tony (tony@example.com)',
          },
          antigravity_elliot: {
            driver: 'antigravity',
            displayName: 'Antigravity · Elliot',
          },
        },
      }),
    )

    await mkdir(path.join(home, '.antigravity_tools', 'accounts'), { recursive: true })
    await writeFile(
      path.join(home, '.antigravity_tools', 'accounts', 'tony.json'),
      JSON.stringify({
        email: 'tony@example.com',
        name: 'Tony',
        quota: {
          subscription_tier: 'ULTRA',
          last_updated: 1_770_000_000,
          models: [
            { name: 'gemini-3.1-pro-high', percentage: 100, reset_time: '2026-12-01T00:00:00Z' },
            { name: 'claude-opus-4-6-thinking', percentage: 75, reset_time: null },
          ],
        },
      }),
    )

    const quotas = await loadToolsAccountQuotas(home)
    expect(quotas['tony@example.com']?.tier).toBe('ULTRA')

    const discovered = await discoverT3IsolatedAntigravityAccounts(home, quotas)
    expect(discovered.map((d) => d.alias)).toEqual(['elliot', 'tony'])

    const settings: HostSettings = {
      locale: 'en',
      initialSetupDone: true,
      agents: DEFAULT_SETTINGS.agents,
      addedAgents: [
        {
          id: 'antigravity~tony',
          name: 'Antigravity · Tony',
          configDir: tonyDir,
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
      defaultAgent: 'antigravity~tony',
      computerUse: DEFAULT_SETTINGS.computerUse,
      downloadService: false,
    }

    const snapshot = await listAntigravityAccounts({
      settings,
      agentAccounts: new Map(),
      homeDir: home,
      platform: 'darwin',
    })

    expect(snapshot.activeAgentId).toBe('antigravity~tony')
    expect(snapshot.t3DiscoverableCount).toBe(1)

    const tony = snapshot.accounts.find((a) => a.agentId === 'antigravity~tony')
    expect(tony?.registered).toBe(true)
    expect(tony?.active).toBe(true)
    expect(tony?.tier).toBe('ULTRA')
    expect(tony?.familyQuota.gemini4).toBe(100)
    expect(tony?.familyQuota.claude).toBe(75)

    const elliot = snapshot.accounts.find((a) => a.id === 't3:elliot')
    expect(elliot?.registered).toBe(false)
    expect(elliot?.agentId).toBeNull()
    expect(elliot?.configDir).toBe(elliotDir)

    // Bare unauthenticated built-in default `antigravity` must not appear once isolated accounts exist.
    expect(snapshot.accounts.some((a) => a.id === 'antigravity')).toBe(false)

    // When built-in default `antigravity` has its own distinct signed-in email, it is shown.
    const withOwnDefault = await listAntigravityAccounts({
      settings,
      agentAccounts: new Map([
        ['antigravity', { email: 'default-only@example.com', label: 'Default' }],
      ]),
      homeDir: home,
      platform: 'darwin',
    })
    expect(withOwnDefault.accounts.some((a) => a.id === 'antigravity')).toBe(true)

    // When built-in default duplicates an isolated account's email, it stays hidden.
    const withDupDefault = await listAntigravityAccounts({
      settings,
      agentAccounts: new Map([['antigravity', { email: 'tony@example.com', label: 'Tony' }]]),
      homeDir: home,
      platform: 'darwin',
    })
    expect(withDupDefault.accounts.some((a) => a.id === 'antigravity')).toBe(false)
  })

  it('bootstraps antigravity-oauth-token from acp_token.json when missing', async () => {
    const home = await makeTempDir()
    const acpDir = path.join(home, 'antigravity-acp')
    await mkdir(acpDir, { recursive: true })
    await writeFile(
      path.join(acpDir, 'acp_token.json'),
      JSON.stringify({
        client_id: 'cid',
        client_secret: 'csec',
        refresh_token: 'rtok',
      }),
    )
    const jwtPayload = Buffer.from(JSON.stringify({ email: 'tony@example.com' })).toString(
      'base64url',
    )
    const fakeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          access_token: 'new-access',
          token_type: 'Bearer',
          expires_in: 3600,
          id_token: `hdr.${jwtPayload}.sig`,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )

    await ensureFreshAntigravityToken(home, fakeFetch)
    const written = JSON.parse(
      await readFile(path.join(acpDir, 'antigravity-oauth-token'), 'utf8'),
    ) as {
      auth_method: string
      id_token_email: string
      token: { access_token: string; refresh_token: string }
    }
    expect(written.auth_method).toBe('consumer')
    expect(written.id_token_email).toBe('tony@example.com')
    expect(written.token.access_token).toBe('new-access')
    expect(written.token.refresh_token).toBe('rtok')
  })

  it('discovers Antigravity accounts and quotas from Windows APPDATA locations', async () => {
    const home = await makeTempDir()
    const appData = path.join(home, 'AppData', 'Roaming')
    const env = { APPDATA: appData }

    const winTony = path.join(appData, 'gemini-agy-t3', 'tony')
    await mkdir(path.join(winTony, 'antigravity-acp'), { recursive: true })
    await writeFile(path.join(winTony, 'antigravity-acp', 'acp_token.json'), '{"client_id":"w"}')

    const t3Dir = path.join(appData, 't3code-v2', 'userdata')
    await mkdir(t3Dir, { recursive: true })
    await writeFile(
      path.join(t3Dir, 'settings.json'),
      JSON.stringify({
        providerInstances: {
          antigravity_tony: {
            driver: 'antigravity',
            displayName: 'Antigravity · Tony Win (tonywin@example.com)',
          },
        },
      }),
    )

    const toolsDir = path.join(appData, 'antigravity_tools', 'accounts')
    await mkdir(toolsDir, { recursive: true })
    await writeFile(
      path.join(toolsDir, 'tonywin.json'),
      JSON.stringify({
        email: 'tonywin@example.com',
        quota: {
          subscription_tier: 'PRO',
          last_updated: 1_770_000_000,
          models: [{ name: 'gemini-3.1-pro-high', percentage: 90, reset_time: null }],
        },
      }),
    )

    const quotas = await loadToolsAccountQuotas(home, env)
    expect(quotas['tonywin@example.com']?.tier).toBe('PRO')

    const discovered = await discoverT3IsolatedAntigravityAccounts(home, quotas, env)
    expect(discovered).toHaveLength(1)
    expect(discovered[0]?.email).toBe('tonywin@example.com')

    expect(resolveAntigravityLaunchLayout('C:\\Users\\Elliot\\kettu-agy', 'win32')).toEqual({
      geminiDir: 'C:\\Users\\Elliot\\kettu-agy\\.gemini',
      appDataDir: null,
      isDirectAcp: false,
    })
  })
})
