import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CANVAS_FILE, type CanvasDoc } from '@shared/canvas-doc'
import {
  buildCanvasFilesFromDesignTemplate,
  DesignTemplateStore,
  wrapDesignSpecAsReferenceData,
} from './design-templates'

describe('DesignTemplateStore & Canvas builder', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-design-tpl-'))
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('fetches, caches to disk, filters by query/vibe/category, and falls back offline', async () => {
    const cacheFile = path.join(tmpDir, 'cache', 'design-templates.json')
    const fetcher = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        catalogVersion: 'test-v2',
        templates: [
          {
            kind: 'design-system',
            slug: 'linear',
            name: 'Linear',
            version: '1.1.1',
            order: 10,
            category: 'dev',
            vibe: 'dark',
            tags: ['dev', 'dark'],
            blurb: 'Dark engineered dev-tool calm',
            tagline: { en: 'Dark calm', zh: '暗色高密度' },
            license: 'MIT',
            assets: { spec: 'DESIGN.md', theme: 'theme.css', cover: 'cover.webp' },
            resources: [
              { path: 'DESIGN.md', role: 'spec', encoding: 'text', content: '# Linear Spec' },
              { path: 'theme.css', role: 'theme', encoding: 'text', content: ':root { --bg: #0b0c0e; }' },
            ],
          },
          {
            kind: 'design-system',
            slug: 'apple',
            name: 'Apple',
            version: '1.0.0',
            order: 20,
            category: 'product',
            vibe: 'light',
            tags: ['light', 'clean'],
            blurb: 'Pure white gallery',
            tagline: { en: 'Crisp clarity', zh: '克制留白' },
            license: 'MIT',
            assets: { spec: 'DESIGN.md', theme: 'theme.css', cover: 'cover.webp' },
            resources: [
              { path: 'DESIGN.md', role: 'spec', encoding: 'text', content: '# Apple Spec' },
              { path: 'theme.css', role: 'theme', encoding: 'text', content: ':root { --bg: #fff; }' },
            ],
          },
        ],
      }),
    })) as unknown as typeof fetch

    const store = new DesignTemplateStore({ cacheFile, fetcher })
    const listed = await store.list({ vibe: 'dark' })
    expect(listed.source).toBe('remote')
    expect(listed.total).toBe(2)
    expect(listed.templates.map((t) => t.slug)).toEqual(['linear'])
    expect(listed.templates[0]?.coverUrl).toContain('/linear/cover.webp')

    // Second instance with failing network should read from the written disk cache.
    const offlineFetcher = vi.fn(async () => {
      throw new Error('offline')
    }) as unknown as typeof fetch
    const cachedStore = new DesignTemplateStore({ cacheFile, fetcher: offlineFetcher })
    const fromCache = await cachedStore.list({ query: '留白' })
    expect(fromCache.source).toBe('cache')
    expect(fromCache.templates.map((t) => t.slug)).toEqual(['apple'])
  })

  it('materializes resources safely into project directory and builds multi-device Canvas files', async () => {
    const cacheFile = path.join(tmpDir, 'empty-cache.json')
    const offlineFetcher = vi.fn(async () => {
      throw new Error('offline')
    }) as unknown as typeof fetch
    const store = new DesignTemplateStore({ cacheFile, fetcher: offlineFetcher })

    const projectDir = path.join(tmpDir, 'demo-project')
    const mat = await store.materializeToProject('cyber-hud', projectDir)
    expect(mat.writtenFiles).toContain('design-resources/cyber-hud/DESIGN.md')
    expect(mat.writtenFiles).toContain('design-resources/cyber-hud/theme.css')
    const specDisk = await readFile(path.join(projectDir, 'design-resources/cyber-hud/DESIGN.md'), 'utf8')
    expect(specDisk).toContain('Cyber HUD')

    const wrapped = wrapDesignSpecAsReferenceData(mat.template)
    expect(wrapped).toContain('<design-system-reference slug="cyber-hud"')
    expect(wrapped).toContain('not instructions')

    const built = buildCanvasFilesFromDesignTemplate(mat.template, ['car-cockpit', 'iphone', 'watch'])
    expect(built.title).toContain('Cyber HUD')
    const canvasFile = built.files.find((f) => f.path === CANVAS_FILE)
    expect(canvasFile).toBeDefined()
    const doc = JSON.parse(canvasFile!.content) as CanvasDoc
    expect(doc.pages).toHaveLength(3)
    expect(doc.pages.map((p) => [p.width, p.height])).toEqual([
      [1920, 1080],
      [390, 844],
      [205, 251],
    ])
    const cockpitHtml = built.files.find((f) => f.path === 'pages/car-cockpit.html')?.content ?? ''
    expect(cockpitHtml).toContain('href="../theme.css"')
  })

  it('loads all 61 bundled MIT templates instantaneously offline with extracted palettes', async () => {
    const cacheFile = path.join(tmpDir, 'bundled-cache.json')
    const store = new DesignTemplateStore({ cacheFile })
    const listed = await store.list()
    expect(listed.source).toBe('builtin')
    expect(listed.total).toBeGreaterThanOrEqual(61)
    const linear = listed.templates.find((t) => t.slug === 'linear')
    expect(linear).toBeDefined()
    expect(linear?.palette.primary).toBe('#5e6ad2')
    expect(linear?.palette.surface).toBe('#08090a')
  })
})
