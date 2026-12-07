// Visual local storage scanner & one-click safe online cleanup card under Settings > General.

import { useCallback, useEffect, useState } from 'react'
import { Delete02Icon, RefreshIcon } from '@hugeicons/core-free-icons'
import type {
  StorageCleanResult,
  StorageCleanupCandidateId,
  StorageScanResult,
} from '@shared/storage-cleanup'
import { Icon } from '@renderer/components/affect/app-shell'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { ControlError, SetButton } from './controls'

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${bytes} B`
}

export function StorageCleanupSection() {
  const { hostId } = useHostScope()
  const [scan, setScan] = useState<StorageScanResult | null>(null)
  const [selected, setSelected] = useState<StorageCleanupCandidateId[]>([
    'threads_oversized_tools',
    'search_oversized_tools',
    'rotated_logs',
    'http_cache',
    'stale_updates',
  ])
  const [loading, setLoading] = useState(false)
  const [cleaning, setCleaning] = useState(false)
  const [lastClean, setLastClean] = useState<StorageCleanResult | null>(null)
  const [error, setError] = useState<string | null>(null)

  const runScan = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await hostAt(hostId, 'storage.scan', undefined)
      setScan(res)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [hostId])

  useEffect(() => {
    let live = true
    void hostAt(hostId, 'storage.scan', undefined)
      .then((res) => {
        if (live) setScan(res)
      })
      .catch((err) => {
        if (live) setError(errorMessage(err))
      })
    return () => {
      live = false
    }
  }, [hostId])

  const toggle = (id: StorageCleanupCandidateId) => {
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  const runClean = async () => {
    if (selected.length === 0 || cleaning) return
    setCleaning(true)
    setError(null)
    try {
      const res = await hostAt(hostId, 'storage.clean', { candidateIds: selected })
      setLastClean(res)
      await runScan()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setCleaning(false)
    }
  }

  return (
    <div className="flex flex-col gap-3 w-full py-2">
      <div className="flex items-center justify-between gap-2">
        <div>
          <div className="text-sm font-medium">存储空间清理与瘦身</div>
          <div className="text-xs opacity-70 mt-0.5">
            {scan
              ? `已扫描总占用 ${formatBytes(scan.totalSizeBytes)}，预计可安全回收 ${formatBytes(scan.totalReclaimableBytes)}`
              : '扫描本地数据库、轮转日志与缓存占用情况…'}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <SetButton
            variant="secondary"
            icon={<Icon icon={RefreshIcon} size={13} />}
            disabled={loading || cleaning}
            onClick={() => void runScan()}
          >
            {loading ? '扫描中…' : '重新扫描'}
          </SetButton>
          <SetButton
            variant="primary"
            icon={<Icon icon={Delete02Icon} size={13} />}
            disabled={cleaning || loading || selected.length === 0}
            onClick={() => void runClean()}
          >
            {cleaning ? '清理中…' : '一键安全清理'}
          </SetButton>
        </div>
      </div>

      <ControlError error={error} />
      {lastClean && (
        <div className="text-xs px-3 py-2 rounded-md border border-[var(--border)] bg-[var(--card)]">
          清理完成：已释放 {formatBytes(lastClean.reclaimedBytes)}（共处理{' '}
          {lastClean.results.reduce((a, b) => a + b.itemsProcessed, 0)} 项）。
        </div>
      )}

      {scan && (
        <div className="flex flex-col divide-y divide-[var(--border)] rounded-lg border border-[var(--border)] bg-[var(--card)]">
          {scan.candidates.map((item) => (
            <label
              key={item.id}
              className="flex items-start justify-between gap-3 px-3 py-2.5 cursor-pointer"
            >
              <div className="flex items-start gap-2.5 min-w-0">
                <Checkbox
                  checked={selected.includes(item.id)}
                  onCheckedChange={() => toggle(item.id)}
                />
                <div className="min-w-0">
                  <div className="text-xs font-medium">{item.title}</div>
                  <div className="text-[11px] opacity-65 mt-0.5">{item.description}</div>
                </div>
              </div>
              <div className="text-right shrink-0">
                <div className="text-xs font-medium">{formatBytes(item.reclaimableBytes)}</div>
                <div className="text-[10px] opacity-60">
                  总 {formatBytes(item.sizeBytes)} · {item.itemCount} 项
                </div>
              </div>
            </label>
          ))}
        </div>
      )}
    </div>
  )
}
