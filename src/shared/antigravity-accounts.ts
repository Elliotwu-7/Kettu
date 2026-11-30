// Contracts for discovering and switching Google Antigravity accounts in Kettu, including
// isolated multi-account directories shared with T3 Code and per-model quota snapshots.

import type { AgentId } from './agents'

export type AntigravityModelFamily = 'gemini4' | 'geminiFlash' | 'claude' | 'gpt' | 'other'

export interface AntigravityModelQuota {
  name: string
  family: AntigravityModelFamily
  remainingPercent: number
  resetTime: string | null
}

export interface AntigravityFamilyQuota {
  gemini4: number | null
  geminiFlash: number | null
  claude: number | null
  gpt: number | null
}

export interface AntigravityAccountInfo {
  /** Stable identifier: the Kettu `AgentId` when registered, else `t3:<alias>`. */
  id: string
  /** Registered Kettu agent id (e.g. `antigravity` or `antigravity~tony`), or null until synced. */
  agentId: AgentId | null
  name: string
  alias: string | null
  email: string | null
  tier: string | null
  source: 'default' | 'kettu' | 't3'
  configDir: string | null
  isolated: boolean
  registered: boolean
  active: boolean
  quotaUpdatedAt: number | null
  familyQuota: AntigravityFamilyQuota
  models: AntigravityModelQuota[]
}

export interface AntigravityFailoverSettings {
  /** Whether to automatically switch to the next Antigravity account on quota / rate-limit errors. */
  enabled: boolean
  /** Custom priority order of registered Antigravity `AgentId`s (highest priority first). */
  order: AgentId[]
}

export interface AntigravityAccountsSnapshot {
  accounts: AntigravityAccountInfo[]
  activeAgentId: AgentId | null
  t3DiscoverableCount: number
  failover: AntigravityFailoverSettings
}

export interface AntigravitySyncResult {
  added: AgentId[]
  accounts: { alias: string; agentId: AgentId; name: string }[]
}

export type AntigravityLoginPhase =
  'idle' | 'starting' | 'awaiting_code' | 'submitting' | 'succeeded' | 'failed'

export interface AntigravityLoginState {
  agentId: AgentId
  phase: AntigravityLoginPhase
  authUrl: string | null
  error: string | null
  email: string | null
  startedAt: number | null
}
