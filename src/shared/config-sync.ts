// Shared types for verification-code-protected, end-to-end encrypted configuration & credential
// sync across paired Kettu devices (GitHub/Gitee credentials, SSH keys/config, and Agent accounts).

export type ConfigSyncScope = 'git_credentials' | 'ssh' | 'agent_accounts'

export const CONFIG_SYNC_SCOPES: readonly ConfigSyncScope[] = [
  'git_credentials',
  'ssh',
  'agent_accounts',
] as const

export function isConfigSyncScope(value: unknown): value is ConfigSyncScope {
  return value === 'git_credentials' || value === 'ssh' || value === 'agent_accounts'
}

/** Non-sensitive summary of what an encrypted sync envelope contains (safe to display pre-unlock). */
export interface ConfigSyncSummary {
  gitCredentialHosts: string[]
  sshFiles: string[]
  agentFiles: string[]
  hasAgentSettings: boolean
}

/**
 * End-to-end encrypted payload transferred between paired devices.
 * Plaintext secrets are encrypted with AES-256-GCM keyed via scrypt(verificationCode, salt) and
 * can only be decrypted once the user enters the matching one-time verification code on the target.
 */
export interface ConfigSyncEnvelope {
  syncId: string
  senderName: string
  scopes: ConfigSyncScope[]
  summary: ConfigSyncSummary
  createdAt: number
  expiresAt: number
  salt: string
  iv: string
  authTag: string
  ciphertext: string
}

/** Public view of a pending inbound sync request waiting for user verification code entry. */
export interface ConfigSyncPendingView {
  syncId: string
  senderName: string
  scopes: ConfigSyncScope[]
  summary: ConfigSyncSummary
  createdAt: number
  expiresAt: number
  attemptsLeft: number
}

export interface ConfigSyncPushResult {
  syncId: string
  code: string
  expiresAt: number
  summary: ConfigSyncSummary
  deliveredHosts: { hostId: string; hostName: string; ok: boolean; error?: string }[]
}

export interface ConfigSyncApplyResult {
  syncId: string
  appliedScopes: ConfigSyncScope[]
  writtenGitHosts: number
  writtenSshFiles: number
  writtenAgentFiles: number
  appliedAgentSettings: boolean
}
