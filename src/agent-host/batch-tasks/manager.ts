// Multi-folder Batch Tasks runner: fans out a single prompt across N directories with a strict
// concurrency limit and checks that every declared `expectedFiles` artifact exists on disk.

import { randomBytes } from 'node:crypto'
import { access } from 'node:fs/promises'
import path from 'node:path'
import type { BatchTaskItem, BatchTaskRun, CreateBatchTaskInput } from '@shared/batch-tasks'
import type { AgentId } from '@shared/thread'

export interface BatchTaskRunnerDeps {
  defaultAgentId(): AgentId
  /** Executes a single folder task and resolves once the session turn completes. */
  runFolder(params: {
    folderPath: string
    prompt: string
    title: string
    agentId: AgentId
    model: string | null
  }): Promise<{ sessionId: string | null; ok: boolean; error?: string }>
  onChange?: (run: BatchTaskRun) => void
  now?: () => number
}

async function missingExpectedFiles(folderPath: string, expectedFiles: readonly string[]): Promise<string[]> {
  const missing: string[] = []
  for (const rel of expectedFiles) {
    const clean = rel.trim()
    if (!clean || clean.includes('..')) continue
    const abs = path.resolve(folderPath, clean)
    try {
      await access(abs)
    } catch {
      missing.push(clean)
    }
  }
  return missing
}

export class BatchTaskManager {
  private readonly runs = new Map<string, BatchTaskRun>()
  private readonly cancelledIds = new Set<string>()

  constructor(private readonly deps: BatchTaskRunnerDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  list(): BatchTaskRun[] {
    return [...this.runs.values()].sort((a, b) => b.createdAt - a.createdAt)
  }

  get(id: string): BatchTaskRun | null {
    return this.runs.get(id) ?? null
  }

  cancel(id: string): boolean {
    const run = this.runs.get(id)
    if (!run || run.status !== 'running') return false
    this.cancelledIds.add(id)
    for (const item of run.items) {
      if (item.status === 'queued') {
        item.status = 'cancelled'
        item.endedAt = this.now()
      }
    }
    run.status = 'cancelled'
    run.endedAt = this.now()
    this.deps.onChange?.(structuredClone(run))
    return true
  }

  /** Starts a batch run and returns its initial view immediately; execution proceeds with bounded concurrency. */
  start(input: CreateBatchTaskInput): { run: BatchTaskRun; done: Promise<BatchTaskRun> } {
    const prompt = input.prompt.trim()
    if (!prompt) throw new Error('Batch task requires a non-empty prompt.')
    const folders = [...new Set(input.folders.map((f) => f.trim()).filter(Boolean))]
    if (folders.length === 0) throw new Error('Batch task requires at least one folder path.')

    const concurrency = Math.max(1, Math.min(8, Math.floor(input.concurrency ?? 2)))
    const expectedFiles = (input.expectedFiles ?? []).map((f) => f.trim()).filter(Boolean)
    const agentId = input.agentId ?? this.deps.defaultAgentId()
    const id = `batch_${randomBytes(5).toString('hex')}`
    const createdAt = this.now()
    const run: BatchTaskRun = {
      id,
      title: input.title?.trim() || `Batch (${folders.length} folders)`,
      prompt,
      agentId,
      model: input.model ?? null,
      concurrency,
      expectedFiles,
      createdAt,
      endedAt: null,
      status: 'running',
      items: folders.map(
        (folderPath): BatchTaskItem => ({
          folderPath,
          status: 'queued',
          sessionId: null,
          startedAt: null,
          endedAt: null,
          missingFiles: [],
          error: null,
        }),
      ),
    }
    this.runs.set(id, run)
    this.deps.onChange?.(structuredClone(run))

    const done = this.executeRun(run)
    return { run: structuredClone(run), done }
  }

  private async executeRun(run: BatchTaskRun): Promise<BatchTaskRun> {
    let cursor = 0
    const worker = async (): Promise<void> => {
      while (true) {
        if (this.cancelledIds.has(run.id)) return
        const idx = cursor++
        if (idx >= run.items.length) return
        const item = run.items[idx]!
        if (item.status !== 'queued') continue
        item.status = 'running'
        item.startedAt = this.now()
        this.deps.onChange?.(structuredClone(run))
        try {
          const outcome = await this.deps.runFolder({
            folderPath: item.folderPath,
            prompt: run.prompt,
            title: `${run.title} · ${path.basename(item.folderPath)}`,
            agentId: run.agentId,
            model: run.model,
          })
          item.sessionId = outcome.sessionId
          if (!outcome.ok) {
            item.status = 'failed'
            item.error = outcome.error ?? 'Task failed'
          } else {
            const missing = await missingExpectedFiles(item.folderPath, run.expectedFiles)
            item.missingFiles = missing
            item.status = missing.length > 0 ? 'missing_outputs' : 'completed'
            if (missing.length > 0) {
              item.error = `Missing expected output files: ${missing.join(', ')}`
            }
          }
        } catch (error) {
          item.status = 'failed'
          item.error = error instanceof Error ? error.message : String(error)
        } finally {
          item.endedAt = this.now()
          this.deps.onChange?.(structuredClone(run))
        }
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(run.concurrency, run.items.length) }, () => worker()),
    )

    if (!this.cancelledIds.has(run.id)) {
      const anyProblem = run.items.some((i) => i.status !== 'completed')
      run.status = anyProblem ? 'partial_failed' : 'completed'
      run.endedAt = this.now()
      this.deps.onChange?.(structuredClone(run))
    }
    return structuredClone(run)
  }
}
