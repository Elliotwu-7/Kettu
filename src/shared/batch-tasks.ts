// Shared contracts for Batch Tasks: run one prompt across N project directories with bounded
// concurrency and automatic verification of expected output files.

import type { AgentId } from './thread'

export type BatchTaskItemStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'missing_outputs'
  | 'failed'
  | 'cancelled'

export interface BatchTaskItem {
  folderPath: string
  status: BatchTaskItemStatus
  sessionId: string | null
  startedAt: number | null
  endedAt: number | null
  missingFiles: string[]
  error: string | null
}

export interface BatchTaskRun {
  id: string
  title: string
  prompt: string
  agentId: AgentId
  model: string | null
  concurrency: number
  expectedFiles: string[]
  createdAt: number
  endedAt: number | null
  status: 'running' | 'completed' | 'partial_failed' | 'cancelled'
  items: BatchTaskItem[]
}

export interface CreateBatchTaskInput {
  title?: string
  prompt: string
  folders: string[]
  agentId?: AgentId
  model?: string | null
  concurrency?: number
  expectedFiles?: string[]
}
