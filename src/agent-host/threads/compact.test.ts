import { describe, expect, it } from 'vitest'
import type { ToolEntry } from '@shared/thread'
import { compactDiffTexts, compactEntryForStorage, MAX_STORED_TOOL_TEXT_CHARS } from './compact'

describe('thread storage compaction', () => {
  it('trims a 1.8 MB full-file edit diff down to the changed hunk plus context lines', () => {
    const lines = Array.from({ length: 15_000 }, (_, i) => `const line_${i} = "padding_${'a'.repeat(40)}";`)
    const oldText = lines.join('\n')
    const edited = [...lines]
    edited[7_500] = 'const line_7500 = "CHANGED_VALUE_HERE";'
    const newText = edited.join('\n')

    expect(oldText.length + newText.length).toBeGreaterThan(1_500_000)

    const trimmed = compactDiffTexts(oldText, newText)
    expect(trimmed.changed).toBe(true)
    expect(trimmed.newText).toContain('CHANGED_VALUE_HERE')
    expect(trimmed.oldText).toContain('line_7492')
    expect(trimmed.oldText).toContain('line_7508')
    expect(trimmed.oldText).toContain('unchanged lines omitted')
    expect((trimmed.oldText?.length ?? 0) + trimmed.newText.length).toBeLessThan(4_000)
  })

  it('bounds huge ordinary tool outputs while leaving plan cards untouched', () => {
    const hugeOutput = `${'A'.repeat(MAX_STORED_TOOL_TEXT_CHARS + 10_000)}TAIL_MARKER`
    const ordinaryTool: ToolEntry = {
      kind: 'tool',
      id: 't-1',
      title: 'Run build',
      toolKind: 'execute',
      status: 'completed',
      locations: [],
      permission: null,
      permissionResult: null,
      content: [{ type: 'markdown', markdown: hugeOutput }],
      rawInput: hugeOutput,
    }
    const planCard: ToolEntry = {
      kind: 'tool',
      id: 'p-1',
      title: 'Plan',
      toolKind: 'switch_mode',
      status: 'completed',
      locations: [],
      permission: null,
      permissionResult: null,
      planVersion: 1,
      content: [{ type: 'markdown', markdown: hugeOutput }],
    }

    const compactedTool = compactEntryForStorage(ordinaryTool) as ToolEntry
    const md = compactedTool.content?.[0]
    expect(md?.type).toBe('markdown')
    if (md?.type === 'markdown') {
      expect(md.markdown.length).toBeLessThanOrEqual(MAX_STORED_TOOL_TEXT_CHARS + 128)
      expect(md.markdown).toContain('TAIL_MARKER')
      expect(md.markdown).toContain('omitted for storage')
    }
    expect(typeof compactedTool.rawInput === 'string' ? compactedTool.rawInput.length : 0).toBeLessThan(
      20_000,
    )

    // Plan cards must remain 100% intact.
    expect(compactEntryForStorage(planCard)).toBe(planCard)
  })
})
