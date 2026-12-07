// Shared contracts for scannable Kettu storage cleanup candidates (inspired by Open Vetta ADR 0163).

export type StorageCleanupCandidateId =
  | 'threads_oversized_tools'
  | 'search_oversized_tools'
  | 'rotated_logs'
  | 'http_cache'
  | 'stale_updates'

export interface StorageCleanupCandidate {
  id: StorageCleanupCandidateId
  title: string
  description: string
  /** Current total size on disk in bytes. */
  sizeBytes: number
  /** Conservative estimate of bytes reclaimable without touching user messages or active state. */
  reclaimableBytes: number
  /** Item count (oversized rows, rotated log files, cached files, etc.). */
  itemCount: number
  safeOnline: boolean
}

export interface StorageScanResult {
  scannedAt: number
  totalSizeBytes: number
  totalReclaimableBytes: number
  candidates: StorageCleanupCandidate[]
}

export interface StorageCleanResult {
  cleanedAt: number
  reclaimedBytes: number
  results: {
    id: StorageCleanupCandidateId
    ok: boolean
    reclaimedBytes: number
    itemsProcessed: number
    error?: string
  }[]
}
