// Syncs delivered Bot work summaries into a single rolling Project Memory entry per project,
// so archiving/clearing the Bot's task panel never loses the project's work history.

import { MEMORY_BODY_CHARS } from '@shared/memory'
import type { MemoryService } from '../memory/service'
import { MemoryError } from '../memory/errors'
import type { LogFn } from '../storage'

export const BOT_PROJECT_WORK_MEMORY_TITLE = 'Bot 已完成任务记录'
const BOT_PROJECT_WORK_MEMORY_DESCRIPTION =
  'Bot 在该项目完成交付的任务滚动摘要（自动同步，归档 Bot 面板后仍保留）。'
export const BOT_OWN_WORK_MEMORY_TITLE = 'Bot 近期任务压缩记忆'
const BOT_OWN_WORK_MEMORY_DESCRIPTION =
  'Bot 近期已完成任务的自动压缩记忆（防止上下文压缩或切换对话后失忆，继续推进后续任务）。'
const MAX_ITEMS = 25
const MAX_BOT_OWN_ITEMS = 20
const MAX_SUMMARY_CHARS = 180
const MAX_TITLE_CHARS = 100

export interface BotDeliveredWorkMemoryRecord {
  projectPath: string
  projectName?: string
  targetHostName?: string
  botId: string
  botName: string
  requestId: string
  sessionId: string | null
  title: string
  summary: string | null
  branch: string | null
  completedAt: number
}

function cleanLine(value: string, maxChars: number): string {
  const flat = value
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (flat.length <= maxChars) return flat
  return `${flat.slice(0, maxChars - 1).trimEnd()}…`
}

function formatTimestamp(ms: number): string {
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return 'unknown'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** Formats a single delivered Bot task line with a stable `[requestId]` marker for deduplication. */
export function formatBotWorkMemoryLine(
  record: BotDeliveredWorkMemoryRecord,
  includeSummary = true,
): string {
  const time = formatTimestamp(record.completedAt)
  const bot = cleanLine(record.botName || record.botId, 32)
  const title = cleanLine(record.title || 'Untitled task', MAX_TITLE_CHARS)
  const metaParts = [record.requestId]
  if (record.branch) metaParts.push(`branch:${cleanLine(record.branch, 48)}`)
  if (record.sessionId) metaParts.push(`session:${record.sessionId}`)
  const summary =
    includeSummary && record.summary ? cleanLine(record.summary, MAX_SUMMARY_CHARS) : ''
  const head = `- **${time}** · \`[${bot}]\` **${title}** (\`${metaParts.join(' · ')}\`)`
  return summary ? `${head} — ${summary}` : head
}

/**
 * Prepends or updates `record` in an existing rolling markdown body, deduplicating by `requestId`
 * and keeping the resulting body safely within `MEMORY_BODY_CHARS`.
 */
export function mergeBotProjectWorkBody(
  existingBody: string | null,
  record: BotDeliveredWorkMemoryRecord,
  includeSummary = true,
): string {
  const marker = record.requestId
  const existingLines = (existingBody ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- ') && !line.includes(marker))
  const nextLine = formatBotWorkMemoryLine(record, includeSummary)
  const merged = [nextLine, ...existingLines].slice(0, MAX_ITEMS)

  const kept: string[] = []
  let total = 0
  for (const line of merged) {
    const added = (kept.length > 0 ? 1 : 0) + line.length
    if (kept.length > 0 && total + added > MEMORY_BODY_CHARS - 200) break
    kept.push(line)
    total += added
  }
  return kept.join('\n')
}

/** Upserts the project's rolling Bot work log entry via `MemoryService`, never failing Bot delivery. */
export async function syncDeliveredBotWorkToProjectMemory(
  memory: Pick<MemoryService, 'list' | 'save'>,
  record: BotDeliveredWorkMemoryRecord,
  log: LogFn,
): Promise<void> {
  const scope = { layer: 'project' as const, project: record.projectPath }
  let existingId: string | null = null
  let existingBody: string | null = null
  try {
    const entries = await memory.list(scope)
    const found = entries.find(
      (entry) =>
        entry.title.toLowerCase() === BOT_PROJECT_WORK_MEMORY_TITLE.toLowerCase() ||
        entry.id === 'bot-completed-work',
    )
    if (found) {
      existingId = found.id
      existingBody = found.body
    }
  } catch (error) {
    // Project not registered in Kettu (e.g. extra folder) or memory disabled — silently skip.
    if (error instanceof MemoryError && error.code === 'not_found') return
    log('warn', `Could not list project memory for Bot work sync: ${String(error)}`)
    return
  }

  const by = { agentId: null, sessionId: record.sessionId }
  const attempt = async (includeSummary: boolean): Promise<void> => {
    const body = mergeBotProjectWorkBody(existingBody, record, includeSummary)
    await memory.save(
      scope,
      existingId,
      {
        title: BOT_PROJECT_WORK_MEMORY_TITLE,
        description: BOT_PROJECT_WORK_MEMORY_DESCRIPTION,
        body,
      },
      by,
    )
  }

  try {
    await attempt(true)
  } catch (error) {
    // If the delivery summary contains a secret-like token, retry with title-only metadata.
    if (error instanceof MemoryError && error.code === 'secret' && record.summary) {
      try {
        await attempt(false)
        return
      } catch (retryError) {
        log('warn', `Could not sync Bot work summary to project memory: ${String(retryError)}`)
        return
      }
    }
    log('warn', `Could not sync Bot work summary to project memory: ${String(error)}`)
  }
}

/** Formats a compact Bot-layer memory line including project/host context for cross-task continuity. */
export function formatBotOwnMemoryLine(
  record: BotDeliveredWorkMemoryRecord,
  includeSummary = true,
): string {
  const time = formatTimestamp(record.completedAt)
  const where = [record.targetHostName, record.projectName].filter(Boolean).join(' / ')
  const title = cleanLine(record.title || 'Untitled task', MAX_TITLE_CHARS)
  const metaParts = [record.requestId]
  if (where) metaParts.push(cleanLine(where, 48))
  if (record.branch) metaParts.push(`branch:${cleanLine(record.branch, 48)}`)
  const summary =
    includeSummary && record.summary ? cleanLine(record.summary, MAX_SUMMARY_CHARS) : ''
  const head = `- **${time}** · **${title}** (\`${metaParts.join(' · ')}\`)`
  return summary ? `${head} — ${summary}` : head
}

/**
 * Distills and compresses a delivered Bot task into the Bot's own rolling memory (`layer: 'bot'`)
 * so the Bot never loses track of completed work across chats, restarts, or `/compact`.
 */
export async function syncDeliveredBotWorkToBotMemory(
  memory: Pick<MemoryService, 'list' | 'save'>,
  record: BotDeliveredWorkMemoryRecord,
  log: LogFn,
): Promise<void> {
  const scope = { layer: 'bot' as const, botId: record.botId }
  let existingId: string | null = null
  let existingBody: string | null = null
  try {
    const entries = await memory.list(scope)
    const found = entries.find(
      (entry) =>
        entry.title.toLowerCase() === BOT_OWN_WORK_MEMORY_TITLE.toLowerCase() ||
        entry.id === 'bot-recent-work-digest',
    )
    if (found) {
      existingId = found.id
      existingBody = found.body
    }
  } catch (error) {
    if (error instanceof MemoryError && (error.code === 'not_found' || error.code === 'off')) return
    log('warn', `Could not list Bot memory for work distillation: ${String(error)}`)
    return
  }

  const by = { agentId: null, sessionId: record.sessionId }
  const attempt = async (includeSummary: boolean): Promise<void> => {
    const marker = record.requestId
    const existingLines = (existingBody ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith('- ') && !line.includes(marker))
    const merged = [formatBotOwnMemoryLine(record, includeSummary), ...existingLines].slice(
      0,
      MAX_BOT_OWN_ITEMS,
    )
    const kept: string[] = []
    let total = 0
    for (const line of merged) {
      const added = (kept.length > 0 ? 1 : 0) + line.length
      if (kept.length > 0 && total + added > MEMORY_BODY_CHARS - 200) break
      kept.push(line)
      total += added
    }
    await memory.save(
      scope,
      existingId,
      {
        title: BOT_OWN_WORK_MEMORY_TITLE,
        description: BOT_OWN_WORK_MEMORY_DESCRIPTION,
        body: kept.join('\n'),
      },
      by,
    )
  }

  try {
    await attempt(true)
  } catch (error) {
    if (error instanceof MemoryError && error.code === 'secret' && record.summary) {
      try {
        await attempt(false)
        return
      } catch (retryError) {
        log('warn', `Could not distill Bot work to Bot memory: ${String(retryError)}`)
        return
      }
    }
    log('warn', `Could not distill Bot work to Bot memory: ${String(error)}`)
  }
}
