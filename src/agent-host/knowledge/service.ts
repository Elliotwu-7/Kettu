// LLM Wiki Knowledge Base engine (~/.kettu/knowledges/).
// Source of truth: closed 10-field YAML frontmatter inside `wiki/**/*.md`.
// Rebuildable caches: `tags.json` (tag -> page ids) and `manifest.json` (page metadata index).
// Content-hash diffing separates file moves (zero LLM cost metadata update) from edits,
// and applies an n+1 orphan grace window before retiring deleted raw files.

import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  KbFrontmatter,
  KbManifestEntry,
  KbPage,
  KbRawFileChange,
  KbScanResult,
  KbStatusSummary,
  KbWritePageInput,
} from '@shared/knowledge'

function toPosix(p: string): string {
  return p.split(path.sep).join('/')
}

function safeWikiRelPath(raw: string): string {
  const clean = raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/^wiki\//, '')
  if (!clean || clean.includes('..') || !clean.endsWith('.md')) {
    throw new Error(`Wiki page path must be a relative .md path without "..": ${raw}`)
  }
  return clean
}

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function serializeFrontmatter(fm: KbFrontmatter): string {
  const q = (v: string) => JSON.stringify(v)
  const tags = `[${fm.tags.map((t) => JSON.stringify(t)).join(', ')}]`
  return [
    '---',
    `id: ${q(fm.id)}`,
    `title: ${q(fm.title)}`,
    `source: ${q(fm.source)}`,
    `source_path: ${q(fm.source_path)}`,
    `source_hash: ${q(fm.source_hash)}`,
    `tags: ${tags}`,
    `summary: ${q(fm.summary)}`,
    `created_at: ${q(fm.created_at)}`,
    `updated_at: ${q(fm.updated_at)}`,
    `orphaned_at: ${fm.orphaned_at ? q(fm.orphaned_at) : 'null'}`,
    '---',
  ].join('\n')
}

function parseScalar(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed === 'null' || trimmed === '~' || trimmed === '') return null
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    try {
      return String(JSON.parse(trimmed.replace(/^'|'$/g, '"')))
    } catch {
      return trimmed.slice(1, -1)
    }
  }
  return trimmed
}

function parseTags(raw: string): string[] {
  const trimmed = raw.trim()
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed)) {
        return parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((s) => s.trim())
      }
    } catch {
      // Fallback split below.
    }
    return trimmed
      .slice(1, -1)
      .split(',')
      .map((s) => parseScalar(s) ?? '')
      .filter(Boolean)
  }
  return []
}

export function parseWikiMarkdown(raw: string): { frontmatter: KbFrontmatter; body: string } | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw)
  if (!match) return null
  const fields: Record<string, string> = {}
  for (const line of match[1]!.split(/\r?\n/)) {
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    fields[line.slice(0, idx).trim()] = line.slice(idx + 1).trim()
  }
  const id = parseScalar(fields.id ?? '')
  if (!id) return null
  const frontmatter: KbFrontmatter = {
    id,
    title: parseScalar(fields.title ?? '') ?? id,
    source: parseScalar(fields.source ?? '') ?? 'default',
    source_path: parseScalar(fields.source_path ?? '') ?? '',
    source_hash: parseScalar(fields.source_hash ?? '') ?? '',
    tags: parseTags(fields.tags ?? '[]'),
    summary: parseScalar(fields.summary ?? '') ?? '',
    created_at: parseScalar(fields.created_at ?? '') ?? new Date(0).toISOString(),
    updated_at: parseScalar(fields.updated_at ?? '') ?? new Date(0).toISOString(),
    orphaned_at: parseScalar(fields.orphaned_at ?? ''),
  }
  return { frontmatter, body: match[2] ?? '' }
}

async function walkFiles(dir: string, root = dir): Promise<string[]> {
  const out: string[] = []
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        out.push(...(await walkFiles(full, root)))
      } else if (entry.isFile()) {
        out.push(toPosix(path.relative(root, full)))
      }
    }
  } catch {
    // Missing directory is treated as empty.
  }
  return out.sort()
}

export class KnowledgeBaseService {
  readonly rawsDir: string
  readonly wikiDir: string
  readonly indexesDir: string
  readonly manifestPath: string
  readonly tagsPath: string

  constructor(
    readonly rootDir: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.rawsDir = path.join(rootDir, 'raws')
    this.wikiDir = path.join(rootDir, 'wiki')
    this.indexesDir = path.join(rootDir, 'indexes')
    this.manifestPath = path.join(rootDir, 'manifest.json')
    this.tagsPath = path.join(rootDir, 'tags.json')
  }

  async ensureLayout(): Promise<void> {
    await Promise.all([
      mkdir(this.rawsDir, { recursive: true }),
      mkdir(this.wikiDir, { recursive: true }),
      mkdir(this.indexesDir, { recursive: true }),
    ])
  }

  /** Rebuilds `manifest.json` and `tags.json` purely from wiki markdown frontmatter (single source of truth). */
  async rebuildIndex(): Promise<{ pages: KbManifestEntry[]; tags: Record<string, string[]> }> {
    await this.ensureLayout()
    const relFiles = (await walkFiles(this.wikiDir)).filter((f) => f.endsWith('.md'))
    const pages: KbManifestEntry[] = []
    const tagMap = new Map<string, Set<string>>()

    for (const rel of relFiles) {
      const text = await readFile(path.join(this.wikiDir, ...rel.split('/')), 'utf8').catch(() => null)
      if (!text) continue
      const parsed = parseWikiMarkdown(text)
      if (!parsed) continue
      const fm = parsed.frontmatter
      pages.push({
        id: fm.id,
        title: fm.title,
        path: rel,
        source: fm.source,
        source_path: fm.source_path,
        source_hash: fm.source_hash,
        tags: fm.tags,
        summary: fm.summary,
        orphaned_at: fm.orphaned_at,
        updated_at: fm.updated_at,
      })
      for (const tag of fm.tags) {
        const key = tag.trim().toLowerCase()
        if (!key) continue
        let set = tagMap.get(key)
        if (!set) {
          set = new Set()
          tagMap.set(key, set)
        }
        set.add(fm.id)
      }
    }

    const tags: Record<string, string[]> = {}
    for (const [k, ids] of [...tagMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      tags[k] = [...ids].sort()
    }
    await Promise.all([
      writeFile(this.manifestPath, JSON.stringify({ updatedAt: this.now().toISOString(), pages }, null, 2), 'utf8'),
      writeFile(this.tagsPath, JSON.stringify(tags, null, 2), 'utf8'),
    ])
    return { pages, tags }
  }

  async loadIndex(): Promise<{ pages: KbManifestEntry[]; tags: Record<string, string[]> }> {
    try {
      const [mRaw, tRaw] = await Promise.all([
        readFile(this.manifestPath, 'utf8'),
        readFile(this.tagsPath, 'utf8'),
      ])
      const m = JSON.parse(mRaw) as { pages?: KbManifestEntry[] }
      const t = JSON.parse(tRaw) as Record<string, string[]>
      if (Array.isArray(m?.pages) && t && typeof t === 'object') {
        return { pages: m.pages, tags: t }
      }
    } catch {
      // Rebuild transparently if cache is absent or corrupt.
    }
    return this.rebuildIndex()
  }

  async status(): Promise<KbStatusSummary> {
    await this.ensureLayout()
    const [{ pages, tags }, rawFiles] = await Promise.all([this.loadIndex(), walkFiles(this.rawsDir)])
    const sourceCounts = new Map<string, number>()
    for (const rel of rawFiles) {
      const src = rel.includes('/') ? rel.split('/')[0]! : 'default'
      sourceCounts.set(src, (sourceCounts.get(src) ?? 0) + 1)
    }
    return {
      rootDir: this.rootDir,
      totalRaws: rawFiles.length,
      totalPages: pages.length,
      totalTags: Object.keys(tags).length,
      orphanCount: pages.filter((p) => p.orphaned_at !== null).length,
      sources: [...sourceCounts.entries()]
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    }
  }

  /**
   * Scans `raws/<source>/*`, compares content SHA-256 against wiki pages, updates moved files
   * in place without invoking an LLM, marks newly missing raws as orphans (n+1 grace), and
   * returns the diff for the background processing agent.
   */
  async scan(): Promise<KbScanResult> {
    await this.ensureLayout()
    const scannedAt = this.now().toISOString()
    const { pages } = await this.rebuildIndex()
    const rawRelFiles = await walkFiles(this.rawsDir)

    const rawsByPath = new Map<string, { source: string; hash: string; sizeBytes: number }>()
    const rawsByHash = new Map<string, string[]>()
    for (const rel of rawRelFiles) {
      const full = path.join(this.rawsDir, ...rel.split('/'))
      const [buf, info] = await Promise.all([readFile(full), stat(full)])
      const hash = sha256Buffer(buf)
      const source = rel.includes('/') ? rel.split('/')[0]! : 'default'
      rawsByPath.set(rel, { source, hash, sizeBytes: info.size })
      const list = rawsByHash.get(hash) ?? []
      list.push(rel)
      rawsByHash.set(hash, list)
    }

    const pagesBySourcePath = new Map<string, KbManifestEntry>()
    const pagesByHash = new Map<string, KbManifestEntry>()
    for (const p of pages) {
      if (p.source_path) pagesBySourcePath.set(p.source_path, p)
      if (p.source_hash && !pagesByHash.has(p.source_hash)) pagesByHash.set(p.source_hash, p)
    }

    const added: KbRawFileChange[] = []
    const modified: KbRawFileChange[] = []
    const moved: KbScanResult['moved'] = []
    const matchedPageIds = new Set<string>()
    let frontmatterMutated = false

    for (const [sourcePath, rawInfo] of rawsByPath.entries()) {
      const samePathPage = pagesBySourcePath.get(sourcePath)
      if (samePathPage) {
        matchedPageIds.add(samePathPage.id)
        if (samePathPage.source_hash !== rawInfo.hash) {
          modified.push({
            source: rawInfo.source,
            sourcePath,
            hash: rawInfo.hash,
            sizeBytes: rawInfo.sizeBytes,
            existingPageId: samePathPage.id,
            existingPagePath: samePathPage.path,
          })
        } else if (samePathPage.orphaned_at !== null) {
          // Raw reappeared before retirement: clear orphan mark.
          await this.patchPageFrontmatter(samePathPage.path, { orphaned_at: null })
          frontmatterMutated = true
        }
        continue
      }

      const sameHashPage = pagesByHash.get(rawInfo.hash)
      if (sameHashPage && !rawsByPath.has(sameHashPage.source_path)) {
        // Pure file move/rename with identical content hash: update metadata only, zero LLM cost.
        matchedPageIds.add(sameHashPage.id)
        const oldPath = sameHashPage.source_path
        await this.patchPageFrontmatter(sameHashPage.path, {
          source: rawInfo.source,
          source_path: sourcePath,
          orphaned_at: null,
        })
        frontmatterMutated = true
        moved.push({ id: sameHashPage.id, oldPath, newPath: sourcePath })
        continue
      }

      added.push({
        source: rawInfo.source,
        sourcePath,
        hash: rawInfo.hash,
        sizeBytes: rawInfo.sizeBytes,
      })
    }

    const newlyOrphaned: KbScanResult['newlyOrphaned'] = []
    const orphansReadyToRetire: KbScanResult['orphansReadyToRetire'] = []

    for (const page of pages) {
      if (matchedPageIds.has(page.id) || !page.source_path) continue
      if (page.orphaned_at) {
        orphansReadyToRetire.push({
          id: page.id,
          path: page.path,
          sourcePath: page.source_path,
          orphanedAt: page.orphaned_at,
        })
      } else {
        await this.patchPageFrontmatter(page.path, { orphaned_at: scannedAt })
        frontmatterMutated = true
        newlyOrphaned.push({ id: page.id, path: page.path, sourcePath: page.source_path })
      }
    }

    const finalIndex = frontmatterMutated ? await this.rebuildIndex() : { pages, tags: (await this.loadIndex()).tags }
    return {
      rootDir: this.rootDir,
      scannedAt,
      totalRaws: rawRelFiles.length,
      totalPages: finalIndex.pages.length,
      totalTags: Object.keys(finalIndex.tags).length,
      added,
      modified,
      moved,
      newlyOrphaned,
      orphansReadyToRetire,
    }
  }

  private async patchPageFrontmatter(
    relPath: string,
    patch: Partial<KbFrontmatter>,
  ): Promise<void> {
    const abs = path.join(this.wikiDir, ...relPath.split('/'))
    const raw = await readFile(abs, 'utf8')
    const parsed = parseWikiMarkdown(raw)
    if (!parsed) return
    const nextFm: KbFrontmatter = {
      ...parsed.frontmatter,
      ...patch,
      updated_at: this.now().toISOString(),
    }
    await writeFile(abs, `${serializeFrontmatter(nextFm)}\n\n${parsed.body.trimStart()}`, 'utf8')
  }

  /** Unique write entry point: upserts by stable `id`, preserves `created_at`, refreshes caches. */
  async writePage(input: KbWritePageInput): Promise<KbPage> {
    await this.ensureLayout()
    const relPath = safeWikiRelPath(input.path)
    const { pages } = await this.loadIndex()
    const existing = input.id
      ? pages.find((p) => p.id === input.id)
      : pages.find((p) => p.source_hash === input.sourceHash && p.source_path === input.sourcePath)

    const nowIso = this.now().toISOString()
    let createdAt = nowIso
    if (existing) {
      const oldAbs = path.join(this.wikiDir, ...existing.path.split('/'))
      const oldParsed = parseWikiMarkdown(await readFile(oldAbs, 'utf8').catch(() => ''))
      if (oldParsed) createdAt = oldParsed.frontmatter.created_at
      if (existing.path !== relPath) {
        await rm(oldAbs, { force: true }).catch(() => {})
      }
    }

    const id = existing?.id ?? input.id?.trim() ?? `kb_${randomBytes(5).toString('hex')}`
    const tags = [...new Set((input.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean))].sort()
    const frontmatter: KbFrontmatter = {
      id,
      title: input.title.trim() || id,
      source: input.source.trim() || 'default',
      source_path: input.sourcePath.trim(),
      source_hash: input.sourceHash.trim(),
      tags,
      summary: (input.summary ?? '').trim(),
      created_at: createdAt,
      updated_at: nowIso,
      orphaned_at: null,
    }
    const abs = path.join(this.wikiDir, ...relPath.split('/'))
    await mkdir(path.dirname(abs), { recursive: true })
    const body = input.body.trim()
    await writeFile(abs, `${serializeFrontmatter(frontmatter)}\n\n${body}\n`, 'utf8')
    await this.rebuildIndex()
    return { frontmatter, path: relPath, body }
  }

  async deletePage(id: string): Promise<boolean> {
    const { pages } = await this.loadIndex()
    const target = pages.find((p) => p.id === id)
    if (!target) return false
    await rm(path.join(this.wikiDir, ...target.path.split('/')), { force: true })
    await this.rebuildIndex()
    return true
  }

  async readPage(idOrPath: string): Promise<KbPage | null> {
    const { pages } = await this.loadIndex()
    const target = pages.find((p) => p.id === idOrPath || p.path === idOrPath)
    const rel = target?.path ?? (idOrPath.endsWith('.md') && !idOrPath.includes('..') ? idOrPath : null)
    if (!rel) return null
    const raw = await readFile(path.join(this.wikiDir, ...rel.split('/')), 'utf8').catch(() => null)
    if (!raw) return null
    const parsed = parseWikiMarkdown(raw)
    if (!parsed) return null
    return { frontmatter: parsed.frontmatter, path: rel, body: parsed.body }
  }

  /** Set-algebra tag filter: `all` (intersection), `any` (union), `none` (exclusion). */
  async filterByTags(params: {
    all?: string[]
    any?: string[]
    none?: string[]
  }): Promise<KbManifestEntry[]> {
    const { pages } = await this.loadIndex()
    const allTags = (params.all ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean)
    const anyTags = (params.any ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean)
    const noneTags = (params.none ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean)
    return pages.filter((page) => {
      const set = new Set(page.tags.map((t) => t.toLowerCase()))
      if (allTags.length > 0 && !allTags.every((t) => set.has(t))) return false
      if (anyTags.length > 0 && !anyTags.some((t) => set.has(t))) return false
      if (noneTags.length > 0 && noneTags.some((t) => set.has(t))) return false
      return true
    })
  }

  async search(query: string, limit = 20): Promise<(KbManifestEntry & { snippet: string })[]> {
    const q = query.trim().toLowerCase()
    const { pages } = await this.loadIndex()
    if (!q) return pages.slice(0, limit).map((p) => ({ ...p, snippet: p.summary }))
    const out: (KbManifestEntry & { snippet: string })[] = []
    for (const page of pages) {
      const hay = `${page.id} ${page.title} ${page.summary} ${page.tags.join(' ')} ${page.path}`.toLowerCase()
      if (hay.includes(q)) {
        out.push({ ...page, snippet: page.summary || page.title })
        if (out.length >= limit) break
        continue
      }
      const raw = await readFile(path.join(this.wikiDir, ...page.path.split('/')), 'utf8').catch(() => '')
      const idx = raw.toLowerCase().indexOf(q)
      if (idx >= 0) {
        const start = Math.max(0, idx - 60)
        const snippet = raw.slice(start, start + 180).replace(/\s+/g, ' ').trim()
        out.push({ ...page, snippet })
        if (out.length >= limit) break
      }
    }
    return out
  }
}
