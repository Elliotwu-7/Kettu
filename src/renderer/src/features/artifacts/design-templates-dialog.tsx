// Curated 61+ MIT design template gallery modal for Kettu Artifacts.
// Renders all bundled templates instantaneously with live palette mini-previews (and progressive
// remote cover.webp enhancement), multi-device frame presets (Desktop, iPhone, iPad, Watch,
// Car Cockpit 1920x1080, Slide, Poster), and one-click Kettu Canvas creation.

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

function TemplateCardPreview({ item }: { item: DesignTemplateSummary }) {
  const [coverLoaded, setCoverLoaded] = useState(false)
  const [coverFailed, setCoverFailed] = useState(false)
  const p = item.palette

  return (
    <div
      className="relative aspect-[16/10] w-full overflow-hidden p-2.5 flex flex-col justify-between select-none"
      style={{
        background: p.surface,
        color: p.foreground,
        borderBottom: `1px solid ${p.border}`,
      }}
    >
      {/* Instant live palette miniature UI preview (works 100% offline with zero network wait) */}
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex items-center gap-1">
          <span
            className="w-2 h-2 rounded-full inline-block"
            style={{ background: p.primary }}
          />
          <span
            className="w-2 h-2 rounded-full inline-block opacity-80"
            style={{ background: p.accent }}
          />
          <span
            className="w-2 h-2 rounded-full inline-block opacity-45"
            style={{ background: p.muted }}
          />
        </div>
        <span
          className="text-[9px] px-1.5 py-0.5 leading-none font-medium"
          style={{
            background: p.surfaceRaised,
            color: p.muted,
            border: `1px solid ${p.border}`,
            borderRadius: p.radius,
          }}
        >
          {item.category}
        </span>
      </div>

      <div
        className="p-2 flex flex-col gap-1.5"
        style={{
          background: p.surfaceRaised,
          border: `1px solid ${p.border}`,
          borderRadius: p.radius,
        }}
      >
        <div className="text-[11px] font-semibold leading-tight truncate">{item.name}</div>
        <div className="flex items-center justify-between gap-1.5">
          <div className="flex flex-col gap-1 flex-1 min-w-0">
            <span
              className="h-1.5 w-4/5 rounded-full opacity-35"
              style={{ background: p.foreground }}
            />
            <span
              className="h-1 w-3/5 rounded-full opacity-25"
              style={{ background: p.muted }}
            />
          </div>
          <span
            className="text-[9px] font-semibold px-2 py-0.5 shrink-0 leading-tight"
            style={{
              background: p.primary,
              color: p.primaryForeground,
              borderRadius: p.radius,
            }}
          >
            CTA
          </span>
        </div>
      </div>

      {/* Progressive official cover.webp overlay when reachable */}
      {item.coverUrl && !coverFailed && (
        <img
          src={item.coverUrl}
          alt={item.name}
          loading="lazy"
          onLoad={() => setCoverLoaded(true)}
          onError={() => setCoverFailed(true)}
          className={`absolute inset-0 w-full h-full object-cover transition-opacity duration-200 ${
            coverLoaded ? 'opacity-100' : 'opacity-0 pointer-events-none'
          }`}
        />
      )}
    </div>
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
    return [
      item.slug,
      item.name,
      item.category,
      item.blurb,
      item.tagline.zh,
      item.tagline.en,
      ...item.tags,
    ]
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

  const pillStyle = (active: boolean) => ({
    background: active ? 'var(--primary-from)' : 'var(--card)',
    color: active ? 'var(--primary-foreground)' : 'var(--shell-ink)',
    borderColor: active ? 'var(--shell-accent)' : 'var(--border)',
    fontWeight: active ? 500 : 400,
  })

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        aria-label="设计风格墙"
        className="sm:max-w-[960px] max-w-[960px] w-[92vw] h-[84vh] max-h-[840px] flex flex-col gap-3 p-5 overflow-hidden"
      >
        <div className="flex items-start justify-between gap-3 pr-9">
          <div className="min-w-0">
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
            className="shrink-0 whitespace-nowrap"
            onClick={() => void load(true)}
          >
            <Icon icon={RefreshIcon} size={14} />
            <span>{loading ? '同步中…' : '刷新在线清单'}</span>
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-[220px]">
            <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 opacity-50">
              <Icon icon={Search01Icon} size={14} />
            </span>
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索 61 套风格：linear、apple、stripe、hud、bento、glass…"
              className="w-full h-8 pl-8 pr-3 rounded-md border border-[var(--border)] bg-[var(--card)] text-xs outline-none"
            />
          </div>
          <div className="flex items-center gap-1">
            {(['all', 'dark', 'light'] as const).map((v) => (
              <button
                key={v}
                type="button"
                onClick={() => setVibe(v)}
                className="h-8 px-3 rounded-md text-xs border transition-colors cursor-pointer whitespace-nowrap"
                style={pillStyle(vibe === v)}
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
              className="h-8 px-2.5 rounded-md text-xs border border-[var(--border)] bg-[var(--card)]"
            >
              <option value="all">全部分类 ({data.categories.length})</option>
              {data.categories.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          )}
          {data && (
            <span className="text-[11px] opacity-60 whitespace-nowrap">
              显示 {filtered.length} / {data.total}
            </span>
          )}
        </div>

        {error && (
          <div className="text-xs px-3 py-2 rounded-md border border-[var(--border)] opacity-90">
            {error}
          </div>
        )}

        <div className="flex-1 min-h-0 overflow-y-auto grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3 pr-1 content-start">
          {filtered.map((item) => {
            const active = selected?.slug === item.slug
            return (
              <button
                key={item.slug}
                type="button"
                onClick={() => setSelectedSlug(item.slug)}
                className="text-left rounded-lg overflow-hidden border transition-all flex flex-col cursor-pointer"
                style={{
                  borderColor: active ? 'var(--shell-accent)' : 'var(--border)',
                  boxShadow: active ? '0 0 0 1.5px var(--shell-accent)' : 'none',
                  background: 'var(--card)',
                }}
              >
                <TemplateCardPreview item={item} />
                <div className="p-2.5 flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="text-xs font-semibold truncate">{item.name}</span>
                    <span className="text-[10px] opacity-60 shrink-0 uppercase">{item.vibe}</span>
                  </div>
                  <span className="text-[11px] opacity-75 line-clamp-2 leading-snug">
                    {item.tagline.zh || item.tagline.en}
                  </span>
                </div>
              </button>
            )
          })}
          {!loading && filtered.length === 0 && (
            <div className="col-span-full py-12 text-center text-xs opacity-60">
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
                  className="h-7 px-2.5 rounded-full text-xs border transition-colors cursor-pointer whitespace-nowrap"
                  style={pillStyle(checked)}
                >
                  {preset.labelZh} {preset.width}×{preset.height}
                </button>
              )
            })}
          </div>
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-xs opacity-85 min-w-0">
              {selected && (
                <span className="inline-flex items-center gap-1 shrink-0">
                  <span
                    className="w-3 h-3 rounded-full border border-[var(--border)]"
                    style={{ background: selected.palette.surface }}
                  />
                  <span
                    className="w-3 h-3 rounded-full border border-[var(--border)]"
                    style={{ background: selected.palette.primary }}
                  />
                  <span
                    className="w-3 h-3 rounded-full border border-[var(--border)]"
                    style={{ background: selected.palette.accent }}
                  />
                </span>
              )}
              <span className="truncate">
                {selected
                  ? `已选：${selected.name}（${selected.slug} · ${selected.category}）— ${selected.tagline.zh}`
                  : '请选择一套风格'}
              </span>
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
