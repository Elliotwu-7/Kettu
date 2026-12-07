import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { KnowledgeBaseService } from './service'

describe('KnowledgeBaseService (LLM Wiki)', () => {
  let tmpDir: string
  let kb: KnowledgeBaseService

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-kb-'))
    kb = new KnowledgeBaseService(tmpDir)
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('tracks added, moved (zero-LLM metadata update), modified, and n+1 orphan grace lifecycle', async () => {
    await mkdir(path.join(tmpDir, 'raws', 'car'), { recursive: true })
    await writeFile(path.join(tmpDir, 'raws', 'car', 'vhal.md'), 'VHAL property 0x1234', 'utf8')

    // 1. Scan detects newly added raw file
    const scan1 = await kb.scan()
    expect(scan1.added).toHaveLength(1)
    expect(scan1.added[0]?.source).toBe('car')
    expect(scan1.added[0]?.sourcePath).toBe('car/vhal.md')

    // 2. Agent writes 1:1 wiki page via kb_write_page
    const page = await kb.writePage({
      path: 'car/vhal-notes.md',
      title: 'E371 VHAL Notes',
      source: 'car',
      sourcePath: scan1.added[0]!.sourcePath,
      sourceHash: scan1.added[0]!.hash,
      tags: ['car', 'vhal', 'e371'],
      summary: 'Property 0x1234 mapping',
      body: '# E371 VHAL\n\nSee [[kb_other]].',
    })
    expect(page.frontmatter.id).toMatch(/^kb_/)

    // 3. Tag intersection/union/exclusion filter works
    expect((await kb.filterByTags({ all: ['car', 'vhal'], none: ['archived'] })).map((p) => p.id)).toEqual([
      page.frontmatter.id,
    ])
    expect(await kb.filterByTags({ all: ['car'], none: ['e371'] })).toEqual([])

    // 4. Moving the raw file (same content hash) updates frontmatter with zero LLM work
    await mkdir(path.join(tmpDir, 'raws', 'archive'), { recursive: true })
    await rename(
      path.join(tmpDir, 'raws', 'car', 'vhal.md'),
      path.join(tmpDir, 'raws', 'archive', 'vhal-renamed.md'),
    )
    const scanMove = await kb.scan()
    expect(scanMove.added).toHaveLength(0)
    expect(scanMove.modified).toHaveLength(0)
    expect(scanMove.moved).toEqual([
      { id: page.frontmatter.id, oldPath: 'car/vhal.md', newPath: 'archive/vhal-renamed.md' },
    ])

    // 5. Editing the raw file triggers `modified` with the stable existingPageId
    await writeFile(path.join(tmpDir, 'raws', 'archive', 'vhal-renamed.md'), 'VHAL property 0x5678', 'utf8')
    const scanMod = await kb.scan()
    expect(scanMod.modified).toHaveLength(1)
    expect(scanMod.modified[0]?.existingPageId).toBe(page.frontmatter.id)

    // 6. Deleting the raw file marks newlyOrphaned on round N, then orphansReadyToRetire on round N+1
    await rm(path.join(tmpDir, 'raws', 'archive', 'vhal-renamed.md'))
    const scanOrphan1 = await kb.scan()
    expect(scanOrphan1.newlyOrphaned.map((o) => o.id)).toEqual([page.frontmatter.id])
    expect(scanOrphan1.orphansReadyToRetire).toHaveLength(0)

    const scanOrphan2 = await kb.scan()
    expect(scanOrphan2.orphansReadyToRetire.map((o) => o.id)).toEqual([page.frontmatter.id])
  })
})
