import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  applyLocalConfigSyncBundle,
  collectLocalConfigSyncBundle,
  CONFIG_SYNC_MAX_ATTEMPTS,
  ConfigSyncVault,
  encryptConfigSyncBundle,
  generateSyncVerificationCode,
} from './config-sync'

describe('verification-code encrypted cross-device config sync', () => {
  let tmpSrc: string
  let tmpDst: string

  beforeEach(async () => {
    tmpSrc = await mkdtemp(path.join(os.tmpdir(), 'kettu-sync-src-'))
    tmpDst = await mkdtemp(path.join(os.tmpdir(), 'kettu-sync-dst-'))
  })

  afterEach(async () => {
    await rm(tmpSrc, { recursive: true, force: true })
    await rm(tmpDst, { recursive: true, force: true })
  })

  it('collects, encrypts with 8-char verification code, decrypts, and merges Git/SSH/Agent configs', async () => {
    // Seed source device A with GitHub+Gitee creds, SSH key/config, and Agent auth file.
    await writeFile(
      path.join(tmpSrc, '.git-credentials'),
      'https://u:tok1@github.com\nhttps://u:tok2@gitee.com\n',
      { mode: 0o600 },
    )
    await mkdir(path.join(tmpSrc, '.ssh'), { recursive: true, mode: 0o700 })
    await writeFile(path.join(tmpSrc, '.ssh', 'id_ed25519'), 'PRIVATE-KEY-DATA', { mode: 0o600 })
    await writeFile(path.join(tmpSrc, '.ssh', 'id_ed25519.pub'), 'ssh-ed25519 AAAA', {
      mode: 0o644,
    })
    await writeFile(path.join(tmpSrc, '.ssh', 'config'), 'Host gitee.com\n  User git\n', {
      mode: 0o600,
    })
    await mkdir(path.join(tmpSrc, '.codex'), { recursive: true, mode: 0o700 })
    await writeFile(path.join(tmpSrc, '.codex', 'auth.json'), '{"token":"codex-abc"}', {
      mode: 0o600,
    })

    // Seed target device B with an existing gitlab credential that must be preserved on merge.
    await writeFile(path.join(tmpDst, '.git-credentials'), 'https://u:keep@gitlab.com\n', {
      mode: 0o600,
    })

    const { bundle, summary } = await collectLocalConfigSyncBundle({
      homeDir: tmpSrc,
      scopes: ['git_credentials', 'ssh', 'agent_accounts'],
      agentSettings: { defaultAgent: 'codex' },
    })
    expect(summary.gitCredentialHosts).toEqual(['gitee.com', 'github.com'])
    expect(summary.sshFiles).toEqual(['config', 'id_ed25519', 'id_ed25519.pub'])
    expect(summary.agentFiles).toEqual(['.codex/auth.json'])
    expect(summary.hasAgentSettings).toBe(true)

    const code = generateSyncVerificationCode()
    expect(code).toMatch(/^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/)

    const envelope = encryptConfigSyncBundle({
      syncId: 'sync-1',
      senderName: 'MacBook-A',
      bundle,
      summary,
      code,
    })
    // Ciphertext must not leak plaintext secrets.
    expect(JSON.stringify(envelope)).not.toContain('tok1')
    expect(JSON.stringify(envelope)).not.toContain('PRIVATE-KEY-DATA')
    expect(JSON.stringify(envelope)).not.toContain('codex-abc')

    const vault = new ConfigSyncVault()
    vault.receive(envelope)
    expect(vault.listPending()).toHaveLength(1)

    // Wrong code fails without consuming all attempts.
    expect(() => vault.unlockAndConsume('sync-1', 'WRONG-CODE')).toThrow(/Invalid verification code/)

    // Correct code unlocks (case/hyphen insensitive) and consumes the envelope once.
    const unlocked = vault.unlockAndConsume('sync-1', code.toLowerCase().replace('-', ''))
    expect(vault.listPending()).toHaveLength(0)

    let appliedSettings: Record<string, unknown> | null = null
    const applied = await applyLocalConfigSyncBundle({
      syncId: 'sync-1',
      homeDir: tmpDst,
      bundle: unlocked,
      onApplyAgentSettings: (s) => {
        appliedSettings = s
      },
    })
    expect(applied.writtenGitHosts).toBe(2)
    expect(applied.writtenSshFiles).toBe(3)
    expect(applied.writtenAgentFiles).toBe(1)
    expect(applied.appliedAgentSettings).toBe(true)
    expect(appliedSettings).toEqual({ defaultAgent: 'codex' })

    const dstCreds = await readFile(path.join(tmpDst, '.git-credentials'), 'utf8')
    expect(dstCreds).toContain('gitlab.com')
    expect(dstCreds).toContain('github.com')
    expect(dstCreds).toContain('gitee.com')

    const keyMode = (await stat(path.join(tmpDst, '.ssh', 'id_ed25519'))).mode & 0o777
    expect(keyMode).toBe(0o600)
    expect(await readFile(path.join(tmpDst, '.codex', 'auth.json'), 'utf8')).toBe(
      '{"token":"codex-abc"}',
    )
  })

  it('voids an inbound sync offer after 5 wrong verification codes', () => {
    const code = generateSyncVerificationCode()
    const envelope = encryptConfigSyncBundle({
      syncId: 'sync-2',
      senderName: 'MacBook-A',
      bundle: {
        version: 1,
        scopes: ['ssh'],
        gitCredentialsLines: [],
        gitFiles: [],
        sshFiles: [],
        agentFiles: [],
      },
      summary: {
        gitCredentialHosts: [],
        sshFiles: [],
        agentFiles: [],
        hasAgentSettings: false,
      },
      code,
    })
    const vault = new ConfigSyncVault()
    vault.receive(envelope)
    for (let i = 0; i < CONFIG_SYNC_MAX_ATTEMPTS - 1; i++) {
      expect(() => vault.unlockAndConsume('sync-2', 'AAAA-BBBB')).toThrow(/Invalid verification code/)
    }
    expect(() => vault.unlockAndConsume('sync-2', 'AAAA-BBBB')).toThrow(/voided/)
    expect(vault.listPending()).toHaveLength(0)
  })
})
