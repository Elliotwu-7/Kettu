// LLM Wiki Knowledge Base management card under Settings > Memory.
// Shows raw/wiki/tag/orphan metrics, one-click incremental hash scan, and index rebuild.

import { useCallback, useEffect, useState } from 'react'
import { Folder01Icon, RefreshIcon, Search01Icon } from '@hugeicons/core-free-icons'
import type { KbScanResult, KbStatusSummary } from '@shared/knowledge'
import { Icon } from '@renderer/components/affect/app-shell'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { ControlError, SetButton } from './controls'

export function KnowledgeBaseSection() {
  const { hostId } = useHostScope()
  const [status, setStatus] = useState<KbStatusSummary | null>(null)
  const [scan, setScan] = useState<KbScanResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const loadStatus = useCallback(async () => {
    try {
      const res = await hostAt(hostId, 'knowledge.status', undefined)
      setStatus(res)
    } catch (err) {
      setError(errorMessage(err))
    }
  }, [hostId])

  useEffect(() => {
    let live = true
    void hostAt(hostId, 'knowledge.status', undefined)
      .then((res) => {
        if (live) setStatus(res)
      })
      .catch((err) => {
        if (live) setError(errorMessage(err))
      })
    return () => {
      live = false
    }
  }, [hostId])

  const handleScan = async () => {
    setBusy(true)
    setError(null)
    try {
      const res = await hostAt(hostId, 'knowledge.scan', undefined)
      setScan(res)
      await loadStatus()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const handleRebuild = async () => {
    setBusy(true)
    setError(null)
    try {
      await hostAt(hostId, 'knowledge.rebuildIndex', undefined)
      await loadStatus()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-3 w-full py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-sm font-medium">LLM Wiki 知识库</div>
          <div className="text-xs opacity-70 mt-0.5">
            {status
              ? `原始资料 ${status.totalRaws} 份 · Wiki 页 ${status.totalPages} 篇 · 标签 ${status.totalTags} 个 · 孤儿宽限 ${status.orphanCount} 篇`
              : '正在读取 ~/.kettu/knowledges 知识库状态…'}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <SetButton
            variant="secondary"
            icon={<Icon icon={Search01Icon} size={13} />}
            disabled={busy}
            onClick={() => void handleScan()}
          >
            立即增量扫描
          </SetButton>
          <SetButton
            variant="secondary"
            icon={<Icon icon={RefreshIcon} size={13} />}
            disabled={busy}
            onClick={() => void handleRebuild()}
          >
            重建索引
          </SetButton>
        </div>
      </div>

      {status && (
        <div className="text-[11px] opacity-65 flex items-center gap-1.5">
          <Icon icon={Folder01Icon} size={12} />
          <span>原始资料平铺放入：{status.rootDir}/raws/&lt;来源分类&gt;/</span>
        </div>
      )}

      <ControlError error={error} />

      {scan && (
        <div className="text-xs px-3 py-2 rounded-md border border-[var(--border)] bg-[var(--card)]">
          扫描完成：新增 {scan.added.length}、内容变更 {scan.modified.length}、移动自动跟新{' '}
          {scan.moved.length}、新标孤儿 {scan.newlyOrphaned.length}、待复判回收{' '}
          {scan.orphansReadyToRetire.length}。
        </div>
      )}
    </div>
  )
}
