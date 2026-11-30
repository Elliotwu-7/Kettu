// Contracts for discovering and importing projects and conversations from external coding tools
// (T3 Code, Paseo, Codex CLI, and Claude Code) into Kettu.

import type { AgentId, HarnessId } from './agents'

export const EXTERNAL_IMPORT_SOURCES = ['t3', 'paseo', 'codex', 'claude'] as const
export type ExternalImportSource = (typeof EXTERNAL_IMPORT_SOURCES)[number]

export function isExternalImportSource(value: unknown): value is ExternalImportSource {
  return typeof value === 'string' && (EXTERNAL_IMPORT_SOURCES as readonly string[]).includes(value)
}

export interface ExternalImportSourceSummary {
  source: ExternalImportSource
  available: boolean
  projectCount: number
  sessionCount: number
  error: string | null
}

export interface ExternalImportProject {
  /** Canonical absolute folder path on the host. */
  path: string
  name: string
  exists: boolean
  alreadyInKettu: boolean
  sources: ExternalImportSource[]
  sessionCount: number
  lastActivityAt: number
}

export interface ExternalImportSession {
  /** Stable key `${source}:${sourceId}` used to select and deduplicate imports. */
  id: string
  source: ExternalImportSource
  sourceId: string
  title: string
  projectPath: string
  projectName: string
  projectExists: boolean
  harnessId: HarnessId
  /** Best matching registered Kettu agent id, or null if none is registered yet. */
  suggestedAgentId: AgentId | null
  /** Native session/conversation/thread id for resuming with the underlying harness. */
  nativeSessionId: string | null
  /** Account alias hint when known (for example T3 isolated Antigravity alias `tony`). */
  accountHint: string | null
  createdAt: number
  updatedAt: number
  alreadyImported: boolean
  messageCount: number | null
}

export interface ExternalImportScan {
  scannedAt: number
  sources: ExternalImportSourceSummary[]
  projects: ExternalImportProject[]
  sessions: ExternalImportSession[]
}

export interface ExternalImportRunInput {
  projectPaths: string[]
  sessionIds: string[]
  /** Optional explicit Kettu agent overrides keyed by `ExternalImportSession.id`. */
  agentOverrides?: Record<string, AgentId>
}

export interface ExternalImportFailure {
  id: string
  title: string
  error: string
}

export interface ExternalImportRunResult {
  projectsAdded: number
  projectsSkipped: number
  sessionsImported: number
  sessionsSkipped: number
  failed: ExternalImportFailure[]
}
