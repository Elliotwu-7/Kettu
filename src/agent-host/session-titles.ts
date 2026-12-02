// A title Kettu writes for a session whose agent writes none: its first message goes to a
// small model of its agent in a hidden session, removed afterwards as the reports' are. A new
// worktree's branch is named the same way.

import {
  stripLegacyBotContextFromContent,
  type ThreadEntry,
  type UserContent,
} from '@shared/thread'
import { targetLanguageLabel } from './language-label'
import { writeTitles, type ModelPick } from './outline-titles'
import type { HiddenRuntime } from './reports'
import { repeatsFirstMessage, titleWithoutAhead } from './session-updates'

/** The message keeps this much of its text for the title's prompt. */
export const TITLE_PROMPT_CHARS = 2_000

// OpenCode's title for a session no model has titled yet.
const UNTITLED = /^(New|Child) session - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

const BRANCH_INSTRUCTION =
  'Name a Git branch for the work each message below asks for, in two to five English words ' +
  "whatever the message's language, such as fix-rss-feed-timezones. Answer with only a JSON " +
  'object that maps each id to its branch name.'

const CONVERSATION_TITLE_INSTRUCTION =
  'Summarize the conversation below into one short plain-text title (<=16 Chinese chars or <=6 ' +
  'English words) in its primary language. No emoji, symbols, quotes, or trailing punctuation. ' +
  'Output ONLY JSON: {"0":"<title>"}.'

const CONVERSATION_EXCERPT_CHARS = 700

export interface SessionTitleRequest {
  /** The empty folder hidden sessions run in. */
  dir: string
  model: ModelPick
  message: readonly UserContent[]
  /** Target UI language as a validated BCP 47 tag for session titles. */
  language?: string
  log(message: string): void
  timeoutMs?: number
}

export type BranchSlugRequest = Omit<SessionTitleRequest, 'language'>

/** Builds the lightweight-model instruction for writing a session title in the target UI language. */
export function sessionTitleInstruction(language?: string): string {
  const target = language?.trim()
  const languageRule = target
    ? `Write the title in ${targetLanguageLabel(target)}, even when the message is in another ` +
      'language or contains URLs, stack traces, file paths, logs, or code.'
    : "Write the title in the message's own language."
  return (
    'Write one concise, natural session title summarizing the task for each message below. ' +
    `${languageRule} ` +
    'Keep it short (about 3 to 6 words in English, or a comparably brief phrase in languages ' +
    'without spaces), and preserve conventional technical terms such as PR, API, or React. ' +
    'Answer with only a JSON object that maps each id to its title.'
  )
}

/** The message's text parts, joined and cut for the prompt. */
export function titleMessageText(message: readonly UserContent[]): string {
  const cleaned = stripLegacyBotContextFromContent(message) ?? message
  const text = cleaned.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
  return Array.from(text).slice(0, TITLE_PROMPT_CHARS).join('')
}

/**
 * Asks the agent for a title from the message in a hidden session of its own, then removes it.
 * Rejects when the agent cannot open one that leaves no trace, fails, takes longer than the
 * timeout or answers with no title.
 */
export async function writeSessionTitle(
  runtime: HiddenRuntime,
  request: SessionTitleRequest,
): Promise<string> {
  const raw = await writeOne(runtime, request, {
    name: 'the session title',
    what: 'title',
    instruction: sessionTitleInstruction(request.language),
  })
  const cleaned = sanitizeGeneratedTitle(raw)
  if (!cleaned) throw new Error('its reply held no title')
  return cleaned
}

/**
 * Asks the agent, as for a title, for a few English words that name a branch for the work the
 * message asks for. The reply is untrusted: only a slug's characters of it may name anything.
 */
export function writeBranchSlug(
  runtime: HiddenRuntime,
  request: BranchSlugRequest,
): Promise<string> {
  return writeOne(runtime, request, {
    name: 'the branch name',
    what: 'branch name',
    instruction: BRANCH_INSTRUCTION,
  })
}

async function writeOne(
  runtime: HiddenRuntime,
  request: BranchSlugRequest,
  { name, what, instruction }: { name: string; what: string; instruction?: string },
): Promise<string> {
  const titles = await writeTitles(runtime, {
    dir: request.dir,
    model: request.model,
    messages: [{ pos: 0, text: titleMessageText(request.message) }],
    cut: TITLE_PROMPT_CHARS,
    name,
    ...(instruction === undefined ? {} : { instruction }),
    log: request.log,
    ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
  })
  const title = titles.find((entry) => entry.pos === 0)?.title
  if (!title) throw new Error(`its reply held no ${what}`)
  return title
}

const EMOJI_RE = /(?:\p{Extended_Pictographic}|\p{Emoji_Presentation}|[\u{FE0E}\u{FE0F}\u{200D}])/gu

/** Strips emojis, wrapping quotes/backticks, and redundant whitespace from an AI-generated title. */
export function sanitizeGeneratedTitle(raw: string): string {
  let out = raw.replace(EMOJI_RE, '').replace(/\s+/g, ' ').trim()
  out = out.replace(/^[`"'\u201c\u2018\u300c\u300e]+|[`"'\u201d\u2019\u300d\u300f]+$/g, '').trim()
  return Array.from(out).slice(0, 60).join('')
}

/**
 * Builds a concise conversation excerpt from thread entries (first + latest user turns and brief
 * assistant responses) suitable for generating an accurate AI session title.
 */
export function buildConversationTitleExcerpt(
  entries: readonly ThreadEntry[],
  fallbackTitle: string | null = null,
): string {
  const userLines: string[] = []
  const assistantLines: string[] = []
  for (const entry of entries) {
    if (entry.kind === 'user') {
      const text = titleMessageText(entry.content).replace(/\s+/g, ' ').trim()
      if (text) userLines.push(Array.from(text).slice(0, 200).join(''))
    } else if (entry.kind === 'agent') {
      const text = entry.markdown.replace(/\s+/g, ' ').trim()
      if (text) assistantLines.push(Array.from(text).slice(0, 120).join(''))
    }
  }
  const pickedUsers: string[] = []
  if (userLines.length <= 3) {
    pickedUsers.push(...userLines)
  } else {
    pickedUsers.push(...userLines.slice(0, 2), userLines.at(-1)!)
  }
  const parts: string[] = pickedUsers.map((line) => `User: ${line}`)
  const lastAssistant = assistantLines.at(-1)
  if (lastAssistant) parts.push(`Assistant: ${lastAssistant}`)
  if (parts.length === 0 && fallbackTitle?.trim()) {
    parts.push(`Topic: ${fallbackTitle.trim()}`)
  }
  return Array.from(parts.join('\n')).slice(0, CONVERSATION_EXCERPT_CHARS).join('')
}

/**
 * Asks a lightweight model in a hidden session to generate a concise title for a conversation
 * excerpt when the user triggers AI rename.
 */
export async function writeConversationTitle(
  runtime: HiddenRuntime,
  request: {
    dir: string
    model: ModelPick
    excerpt: string
    log(message: string): void
    timeoutMs?: number
  },
): Promise<string> {
  const titles = await writeTitles(runtime, {
    dir: request.dir,
    model: request.model,
    messages: [{ pos: 0, text: request.excerpt }],
    cut: TITLE_PROMPT_CHARS,
    name: 'the AI rename title',
    instruction: CONVERSATION_TITLE_INSTRUCTION,
    log: request.log,
    ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
  })
  const raw = titles.find((entry) => entry.pos === 0)?.title
  const cleaned = raw ? sanitizeGeneratedTitle(raw) : ''
  if (!cleaned) throw new Error('its reply held no title')
  return cleaned
}

/**
 * A title an agent lists for the session, unless it is empty, says only that the session has no
 * title yet, or repeats the message the session started with.
 */
export function listedTitle(title: string | null, firstMessage: string | null): string | null {
  if (title === null) return null
  const value = titleWithoutAhead(title).trim()
  if (value === '' || UNTITLED.test(value)) return null
  if (repeatsFirstMessage(value, firstMessage)) return null
  return value
}
