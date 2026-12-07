// Shared types for Kettu's LLM Wiki Knowledge Base (~/.kettu/knowledges/).
// Mirrors Open Vetta's frontmatter-as-source-of-truth, content-hash diffing, and n+1 orphan grace design.

export interface KbFrontmatter {
  id: string
  title: string
  source: string
  source_path: string
  source_hash: string
  tags: string[]
  summary: string
  created_at: string
  updated_at: string
  orphaned_at: string | null
}

export interface KbManifestEntry {
  id: string
  title: string
  /** Relative path under wiki/ (POSIX separators). */
  path: string
  source: string
  source_path: string
  source_hash: string
  tags: string[]
  summary: string
  orphaned_at: string | null
  updated_at: string
}

export interface KbRawFileChange {
  source: string
  sourcePath: string
  hash: string
  sizeBytes: number
  /** Present for modified files so the agent can upsert in place by stable id. */
  existingPageId?: string
  existingPagePath?: string
}

export interface KbScanResult {
  rootDir: string
  scannedAt: string
  totalRaws: number
  totalPages: number
  totalTags: number
  added: KbRawFileChange[]
  modified: KbRawFileChange[]
  /** Moved files whose frontmatter source_path was updated automatically with zero LLM cost. */
  moved: { id: string; oldPath: string; newPath: string }[]
  /** Pages whose raw disappeared in this scan (marked orphaned_at; grace period of 1 round). */
  newlyOrphaned: { id: string; path: string; sourcePath: string }[]
  /** Pages orphaned in an earlier scan, now ready for agent review/merge/retirement. */
  orphansReadyToRetire: { id: string; path: string; sourcePath: string; orphanedAt: string }[]
}

export interface KbPage {
  frontmatter: KbFrontmatter
  path: string
  body: string
}

export interface KbWritePageInput {
  /** Existing stable page id for in-place upsert; omit to create a new page. */
  id?: string
  /** Relative path under wiki/ (e.g. "car/e371-vhal.md"). */
  path: string
  title: string
  source: string
  sourcePath: string
  sourceHash: string
  tags?: string[]
  summary?: string
  body: string
}

export interface KbStatusSummary {
  rootDir: string
  totalRaws: number
  totalPages: number
  totalTags: number
  orphanCount: number
  sources: { name: string; count: number }[]
}
