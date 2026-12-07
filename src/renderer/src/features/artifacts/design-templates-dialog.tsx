// Curated 61+ MIT design template gallery modal for Kettu Artifacts.
// Lets users browse styles (light/dark, category, search), pick multi-device frame presets
// (Desktop, iPhone, iPad, Watch, Car Cockpit, Slide, Poster), and spin up a live Kettu Canvas.

import { useCallback, useEffect, useState } from 'react'
import { PaintBoardIcon, RefreshIcon, Search01Icon } from '@hugeicons/core-free-icons'
import {
  DESIGN_DEVICE_PRESETS,
  type DesignTemplateListResult,
  type DesignTemplateSummary,
  type DesignTemplateVibe,
} from '@shared/design-templates'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Dialog, DialogContent } from '@renderer/components/ui/dialog'
import { errorMessage, host } from '@renderer/lib/host'
import { openArtifact } from '@renderer/stores/view'

export function DesignTemplatesGalleryButton() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        className="ui-as-tool ui-as-tool--label"
        onClick={() => setOpen(true)}
      >
        <Icon icon={PaintBoardIcon} size={15} />
        <span>设计风格墙</span>
      </button>
      {open && <DesignTemplatesDialog open={open} onOpenChange={setOpen} />}
    </>
  )
}

function DesignTemplatesDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const [data, setData] = useState<DesignTemplateListResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [vibe, setVibe] = useState<'all' | DesignTemplateVibe>('all')
  const [category, setCategory] = useState<string>('all')
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null)
  const [devices, setDevices] = useState<string[]>(['desktop', 'iphone'])
  const [creating, setCreating] = useState(false)

  const load = useCallback(async (forceRefresh = false) => {
    setLoading(true)
    setError(null)
    try {
      const res = await host('designTemplates.list', {
        ...(forceRefresh ? { forceRefresh: true } : {}),
      })
      setData(res)
      setSelectedSlug((prev) => prev ?? res.templates[0]?.slug ?? null)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    let live = true
    void host('designTemplates.list', {})
      .then((res) => {
        if (!live) return
        setData(res)
        setSelectedSlug((prev) => prev ?? res.templates[0]?.slug ?? null)
      })
      .catch((err) => {
        if (live) setError(errorMessage(err))
      })
    return () => {
      live = false
    }
  }, [open])

  const filtered: DesignTemplateSummary[] = (data?.templates ?? []).filter((item) => {
    if (vibe !== 'all' && item.vibe !== vibe) return false
    if (category !== 'all' && item.category !== category) return false
    const q = query.trim().toLowerCase()
    if (!q) return true
    return [item.slug, item.name, item.category, item.blurb, item.tagline.zh, item.tagline.en, ...item.tags]
      .join(' ')
      .toLowerCase()
      .includes(q)
  })

  const selected = filtered.find((t) => t.slug === selectedSlug) ?? filtered[0] ?? null

  const toggleDevice = (id: string) => {
    setDevices((prev) => {
      if (prev.includes(id)) {
        return prev.length > 1 ? prev.filter((d) => d !== id) : prev
      }
      return [...prev, id]
    })
  }

  const handleCreateCanvas = async () => {
    if (!selected || creating) return
    setCreating(true)
    setError(null)
    try {
      const created = await host('designTemplates.createCanvas', {
        slug: selected.slug,
        deviceIds: devices,
      })
      onOpenChange(false)
      openArtifact(created.id)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setCreating(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        aria-label="设计风格墙"
        className="max-w-[920px] w-[92vw] max-h-[86vh] flex flex-col gap-3 p-5 overflow-hidden"
      >
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold">
              设计风格墙 {data ? `(${data.total} 套 MIT 设计体系)` : ''}
            </h2>
            <p className="text-xs opacity-70 mt-0.5">
              选中任意风格与多设备尺寸框，一键生成带 theme.css + DESIGN.md 的真实可交互 Kettu Canvas 画布。
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={loading}
            onClick={() => void load(true)}
          >
            <Icon icon={RefreshIcon} size={14} />
            <span>{loading ? '同步中…' : '刷新清单'}</span>
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-[200px]">
            <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 opacity-50">
              <Icon icon={Search01Icon} size={14} />
            </span>
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索风格：linear、apple、glass、hud、bento…"
              className="w-full h-8 pl-8 pr-3 rounded-md border border-[var(--border)] bg-[var(--card)] text-xs outline-none"
            />
          </div>
          <div className="flex items-center gap-1">
            {(['all', 'dark', 'light'] as const).map((v) => (
              <button
                key={v}
                type="button"
                onClick={() => setVibe(v)}
                className="h-7 px-2.5 rounded-md text-xs border border-[var(--border)] transition-opacity"
                style={{
                  background: vibe === v ? 'var(--primary)' : 'var(--card)',
                  color: vibe === v ? 'var(--primary-foreground)' : 'inherit',
                }}
              >
                {v === 'all' ? '全部' : v === 'dark' ? '暗色' : '亮色'}
              </button>
            ))}
          </div>
          {data && data.categories.length > 0 && (
            <select
              aria-label="分类筛选"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              className="h-7 px-2 rounded-md text-xs border border-[var(--border)] bg-[var(--card)]"
            >
              <option value="all">全部分类</option>
              {data.categories.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          )}
        </div>

        {error && (
          <div className="text-xs px-3 py-2 rounded-md border border-[var(--border)] opacity-90">
            {error}
          </div>
        )}

        <div className="flex-1 min-h-0 overflow-y-auto grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2.5 pr-1">
          {filtered.map((item) => {
            const active = selected?.slug === item.slug
            return (
              <button
                key={item.slug}
                type="button"
                onClick={() => setSelectedSlug(item.slug)}
                className="text-left rounded-lg overflow-hidden border transition-all flex flex-col"
                style={{
                  borderColor: active ? 'var(--primary)' : 'var(--border)',
                  boxShadow: active ? '0 0 0 1px var(--primary)' : 'none',
                  background: 'var(--card)',
                }}
              >
                <div className="aspect-[16/10] w-full overflow-hidden flex items-center justify-center bg-[var(--muted)]">
                  {item.coverUrl ? (
                    <img
                      src={item.coverUrl}
                      alt={item.name}
                      loading="lazy"
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <span className="text-xs font-medium opacity-60">{item.name}</span>
                  )}
                </div>
                <div className="p-2 flex flex-col gap-0.5">
                  <div className="flex items-center justify-between gap-1">
                    <span className="text-xs font-semibold truncate">{item.name}</span>
                    <span className="text-[10px] opacity-60 shrink-0">{item.vibe}</span>
                  </div>
                  <span className="text-[11px] opacity-70 line-clamp-2">
                    {item.tagline.zh || item.tagline.en}
                  </span>
                </div>
              </button>
            )
          })}
          {!loading && filtered.length === 0 && (
            <div className="col-span-full py-10 text-center text-xs opacity-60">
              未找到匹配的设计风格，试试更换关键词或重置筛选。
            </div>
          )}
        </div>

        <div className="border-t border-[var(--border)] pt-3 flex flex-col gap-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs opacity-70 mr-1">多设备画框：</span>
            {DESIGN_DEVICE_PRESETS.map((preset) => {
              const checked = devices.includes(preset.id)
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => toggleDevice(preset.id)}
                  className="h-6 px-2 rounded-full text-[11px] border border-[var(--border)]"
                  style={{
                    background: checked ? 'var(--primary)' : 'var(--card)',
                    color: checked ? 'var(--primary-foreground)' : 'inherit',
                  }}
                >
                  {preset.labelZh} {preset.width}×{preset.height}
                </button>
              )
            })}
          </div>
          <div className="flex items-center justify-between gap-3">
            <div className="text-xs opacity-75 truncate">
              {selected
                ? `已选：${selected.name}（${selected.slug} · ${selected.category}）— ${selected.tagline.zh}`
                : '请选择一套风格'}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
                取消
              </Button>
              <Button
                type="button"
                variant="primary"
                size="sm"
                disabled={!selected || creating}
                onClick={() => void handleCreateCanvas()}
              >
                {creating ? '生成画布中…' : `创建 ${devices.length} 帧风格画布`}
              </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
