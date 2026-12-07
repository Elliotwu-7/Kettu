// Bounds oversized tool payloads before they are persisted to `threads.db`, preventing full-file
// edit diffs (e.g., 900 KB oldText + 900 KB newText per edit on large files) and giant terminal
// dumps from bloating SQLite into multi-gigabyte files and triggering Helper OOM on reload.
// Never modifies user messages, agent replies, thoughts, plans, questions, or artifact cards.

import type { ThreadEntry, ToolContent, ToolEntry } from '@shared/thread'

/** Combined `oldText + newText` size above which a diff is trimmed to its changed hunk + context. */
export const MAX_STORED_DIFF_CHARS = 32_768
/** Unchanged lines kept above and below the changed region when trimming a full-file diff. */
export const DIFF_CONTEXT_LINES = 8
/** Per-side hard cap after hunk trimming (guards against giant single-line minified files). */
const MAX_STORED_DIFF_SIDE_CHARS = 32_768
/** Hard cap for ordinary tool text/markdown/output blocks persisted to SQLite. */
export const MAX_STORED_TOOL_TEXT_CHARS = 32_768
/** Hard cap for `rawInput` / `rawOutput` strings on ordinary tool entries. */
export const MAX_STORED_RAW_IO_CHARS = 16_384

function isProtectedToolCard(entry: ToolEntry): boolean {
  return (
    entry.planVersion !== undefined ||
    entry.permission?.plan !== undefined ||
    entry.question !== undefined ||
    entry.permission?.questions !== undefined ||
    entry.elicitation !== undefined ||
    entry.permission?.elicitation !== undefined
  )
}

function truncateHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const omitted = text.length - maxChars
  const marker = `\n\n[... ${omitted.toLocaleString('en-US')} chars omitted for storage ...]\n\n`
  const budget = Math.max(256, maxChars - marker.length)
  const headLen = Math.floor(budget * 0.75)
  const tailLen = Math.max(0, budget - headLen)
  return `${text.slice(0, headLen)}${marker}${tailLen > 0 ? text.slice(-tailLen) : ''}`
}

/**
 * Trims a full-file diff (`oldText` / `newText`) down to its changed lines plus `DIFF_CONTEXT_LINES`
 * lines of surrounding context on each side. Preserves 100% of changed lines while shrinking a
 * 1.8 MB edit on a 28,000-line file down to ~1–2 KB.
 */
export function compactDiffTexts(
  oldText: string | null | undefined,
  newText: string,
): { oldText: string | null | undefined; newText: string; changed: boolean } {
  const oldStr = oldText ?? ''
  if (oldStr.length + newText.length <= MAX_STORED_DIFF_CHARS) {
    return { oldText, newText, changed: false }
  }

  if (oldText == null) {
    return {
      oldText,
      newText: truncateHeadTail(newText, MAX_STORED_DIFF_SIDE_CHARS),
      changed: true,
    }
  }

  const oldLines = oldStr.split('\n')
  const newLines = newText.split('\n')

  let prefix = 0
  const maxPrefix = Math.min(oldLines.length, newLines.length)
  while (prefix < maxPrefix && oldLines[prefix] === newLines[prefix]) {
    prefix++
  }

  let suffix = 0
  const maxSuffix = Math.min(oldLines.length - prefix, newLines.length - prefix)
  while (
    suffix < maxSuffix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++
  }

  const trimHead = Math.max(0, prefix - DIFF_CONTEXT_LINES)
  const trimTail = Math.max(0, suffix - DIFF_CONTEXT_LINES)

  const oldSlice = oldLines.slice(trimHead, oldLines.length - trimTail)
  const newSlice = newLines.slice(trimHead, newLines.length - trimTail)

  const headMarker = trimHead > 0 ? [`... (${trimHead} unchanged lines omitted)`] : []
  const tailMarker = trimTail > 0 ? [`... (${trimTail} unchanged lines omitted)`] : []

  const compactOld = truncateHeadTail(
    [...headMarker, ...oldSlice, ...tailMarker].join('\n'),
    MAX_STORED_DIFF_SIDE_CHARS,
  )
  const compactNew = truncateHeadTail(
    [...headMarker, ...newSlice, ...tailMarker].join('\n'),
    MAX_STORED_DIFF_SIDE_CHARS,
  )

  return { oldText: compactOld, newText: compactNew, changed: true }
}

function compactToolContentItem(item: ToolContent): { item: ToolContent; changed: boolean } {
  if (item.type === 'diff') {
    const trimmed = compactDiffTexts(item.oldText, item.newText)
    if (!trimmed.changed) return { item, changed: false }
    return {
      item: {
        ...item,
        oldText: trimmed.oldText ?? null,
        newText: trimmed.newText,
      },
      changed: true,
    }
  }
  if (item.type === 'markdown' && item.markdown.length > MAX_STORED_TOOL_TEXT_CHARS) {
    return {
      item: { ...item, markdown: truncateHeadTail(item.markdown, MAX_STORED_TOOL_TEXT_CHARS) },
      changed: true,
    }
  }
  return { item, changed: false }
}

/**
 * Returns a storage-bounded copy of `entry` when it is an ordinary `tool` entry containing giant
 * full-file diffs or unbounded logs; returns `entry` unchanged in all other cases.
 */
export function compactEntryForStorage(entry: ThreadEntry): ThreadEntry {
  if (entry.kind !== 'tool' || isProtectedToolCard(entry)) return entry

  let changed = false
  let nextContent = entry.content
  if (entry.content && entry.content.length > 0) {
    const mapped: ToolContent[] = []
    for (const part of entry.content) {
      const res = compactToolContentItem(part)
      if (res.changed) changed = true
      mapped.push(res.item)
    }
    if (changed) nextContent = mapped
  }

  let nextRawInput = entry.rawInput
  if (typeof entry.rawInput === 'string' && entry.rawInput.length > MAX_STORED_RAW_IO_CHARS) {
    nextRawInput = truncateHeadTail(entry.rawInput, MAX_STORED_RAW_IO_CHARS)
    changed = true
  }

  if (!changed) return entry
  return {
    ...entry,
    content: nextContent,
    ...(nextRawInput !== undefined ? { rawInput: nextRawInput } : {}),
  }
}
