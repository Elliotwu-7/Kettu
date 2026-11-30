import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Alert02Icon,
  Download01Icon,
  Globe02Icon,
  RefreshIcon,
  Search01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AntigravityProxyMode, AntigravityProxyStatus } from '@shared/agent-host'
import type { AgentId } from '@shared/agents'
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import { Spinner } from '@renderer/components/ui/spinner'
import { Textarea } from '@renderer/components/ui/textarea'
import { toast } from '@renderer/components/ui/toast'
import { Glyph } from '@renderer/features/shell/glyph'
import { Pill, SetButton } from '@renderer/features/settings/controls'
import { GroupLabel, RowGroup, RowText } from '@renderer/features/settings/rows'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'

const MODES: readonly AntigravityProxyMode[] = ['inherit', 'custom', 'subscription']

/**
 * Settings > Agents > Google Antigravity card for configuring a dedicated Antigravity-only proxy
 * or Clash/Mihomo/URI subscription (cross-platform: macOS, Linux & Windows, local & remote hosts).
 */
export function AntigravityProxyCard({
  hostId = null,
  currentAgentId,
}: {
  hostId?: string | null
  currentAgentId: AgentId
}) {
  const { t } = useTranslation('settings')
  const [status, setStatus] = useState<AntigravityProxyStatus | null>(null)
  const [mode, setMode] = useState<AntigravityProxyMode>('inherit')
  const [customUrl, setCustomUrl] = useState('')
  const [noProxy, setNoProxy] = useState('localhost,127.0.0.1,::1')
  const [subscriptionUrl, setSubscriptionUrl] = useState('')
  const [localPort, setLocalPort] = useState('17891')
  const [accountOverride, setAccountOverride] = useState('')
  const [nodeQuery, setNodeQuery] = useState('')
  const [saving, setSaving] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [probing, setProbing] = useState(false)
  const [installing, setInstalling] = useState(false)
  const [switchingNode, setSwitchingNode] = useState<string | null>(null)

  const syncForm = useCallback(
    (next: AntigravityProxyStatus) => {
      setStatus(next)
      setMode(next.config.mode)
      setCustomUrl(next.config.customUrl)
      setNoProxy(next.config.noProxy)
      setSubscriptionUrl(next.config.subscriptionUrl)
      setLocalPort(String(next.config.localPort))
      setAccountOverride(next.config.accountProxies[currentAgentId] ?? '')
    },
    [currentAgentId],
  )

  useEffect(() => {
    let cancelled = false
    hostAt(hostId, 'antigravity.proxy.status', {})
      .then((data) => {
        if (!cancelled) syncForm(data)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [hostId, syncForm])

  const filteredNodes = useMemo(() => {
    const nodes = status?.nodes ?? []
    const q = nodeQuery.trim().toLowerCase()
    if (!q) return nodes
    return nodes.filter(
      (n) =>
        n.name.toLowerCase().includes(q) ||
        n.type.toLowerCase().includes(q) ||
        n.server.toLowerCase().includes(q),
    )
  }, [status?.nodes, nodeQuery])

  const parsePort = (): number | undefined => {
    const n = Number(localPort.trim())
    if (!Number.isInteger(n) || n < 1024 || n > 65535) return undefined
    return n
  }

  const handleSave = async (overrideMode?: AntigravityProxyMode) => {
    const nextMode = overrideMode ?? mode
    const portNum = parsePort()
    if (nextMode === 'subscription' && portNum === undefined) {
      toast(t('antigravityProxy.invalidPort'))
      return
    }
    setSaving(true)
    try {
      const nextOverrides: Record<string, string> = { ...(status?.config.accountProxies ?? {}) }
      if (accountOverride.trim()) nextOverrides[currentAgentId] = accountOverride.trim()
      else delete nextOverrides[currentAgentId]

      const next = await hostAt(hostId, 'antigravity.proxy.save', {
        mode: nextMode,
        customUrl: customUrl.trim(),
        noProxy: noProxy.trim(),
        subscriptionUrl: subscriptionUrl.trim(),
        ...(portNum !== undefined ? { localPort: portNum } : {}),
        accountProxies: nextOverrides,
      })
      syncForm(next)
      toast(t('antigravityProxy.saved'))
    } catch (err) {
      toast(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  const handleRefreshSub = async () => {
    if (!subscriptionUrl.trim()) {
      toast(t('antigravityProxy.subscriptionEmpty'))
      return
    }
    setRefreshing(true)
    try {
      const portNum = parsePort()
      // Ensure mode is saved as subscription when updating subscription.
      const saved = await hostAt(hostId, 'antigravity.proxy.save', {
        mode: 'subscription',
        subscriptionUrl: subscriptionUrl.trim(),
        noProxy: noProxy.trim(),
        ...(portNum !== undefined ? { localPort: portNum } : {}),
      })
      const refreshed = await hostAt(hostId, 'antigravity.proxy.refreshSubscription', {
        subscriptionUrl: subscriptionUrl.trim(),
      })
      syncForm(refreshed ?? saved)
      if (refreshed.subscriptionError) {
        toast(refreshed.subscriptionError)
      } else {
        toast(t('antigravityProxy.refreshed', { count: refreshed.nodes.length }))
      }
    } catch (err) {
      toast(errorMessage(err))
    } finally {
      setRefreshing(false)
    }
  }

  const handleSelectNode = async (nodeName: string) => {
    setSwitchingNode(nodeName)
    try {
      const next = await hostAt(hostId, 'antigravity.proxy.selectNode', { nodeName })
      syncForm(next)
      toast(t('antigravityProxy.nodeSwitched', { node: nodeName }))
    } catch (err) {
      toast(errorMessage(err))
    } finally {
      setSwitchingNode(null)
    }
  }

  const handleInstallCore = async () => {
    setInstalling(true)
    try {
      const next = await hostAt(hostId, 'antigravity.proxy.installCore', {})
      syncForm(next)
      toast(t('antigravityProxy.coreInstalled'))
    } catch (err) {
      toast(errorMessage(err))
    } finally {
      setInstalling(false)
    }
  }

  const handleProbe = async () => {
    setProbing(true)
    try {
      const next = await hostAt(hostId, 'antigravity.proxy.probe', {})
      syncForm(next)
    } catch (err) {
      toast(errorMessage(err))
    } finally {
      setProbing(false)
    }
  }

  const probe = status?.probe ?? null

  return (
    <section className="k-group" aria-label={t('antigravityProxy.groupTitle')}>
      <GroupLabel
        group={{
          id: 'antigravity-proxy',
          label: t('antigravityProxy.groupTitle'),
          actions: (
            <SetButton
              variant="ghost"
              loading={probing}
              icon={<Glyph icon={Globe02Icon} size={14} />}
              onClick={() => void handleProbe()}
            >
              {t('antigravityProxy.testConnection')}
            </SetButton>
          ),
        }}
      />

      <RowGroup>
        {/* Mode switcher */}
        <div className="px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <RowText
              name={t('antigravityProxy.modeLabel')}
              description={t('antigravityProxy.modeHint')}
            />
            {status?.effectiveProxyUrl && (
              <Pill tone={status.running || mode === 'custom' ? 'success' : 'neutral'}>
                {status.effectiveProxyUrl}
              </Pill>
            )}
          </div>
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {MODES.map((m) => {
              const active = mode === m
              return (
                <button
                  key={m}
                  type="button"
                  disabled={saving}
                  onClick={() => {
                    setMode(m)
                    if (m === 'inherit') void handleSave('inherit')
                  }}
                  className={cn(
                    'rounded-md border px-2.5 py-1 text-xs font-medium transition-colors',
                    active
                      ? 'border-foreground/20 bg-foreground text-background'
                      : 'border-border bg-muted/40 text-secondary hover:bg-muted hover:text-foreground',
                  )}
                >
                  {t(`antigravityProxy.modes.${m}`)}
                </button>
              )
            })}
          </div>
        </div>

        {/* Custom proxy mode */}
        {mode === 'custom' && (
          <div className="border-t border-border px-4 py-3">
            <div className="flex flex-col gap-2.5">
              <div>
                <label className="mb-1 block text-xs font-medium text-foreground">
                  {t('antigravityProxy.customUrlLabel')}
                </label>
                <Input
                  value={customUrl}
                  onChange={(e) => setCustomUrl(e.target.value)}
                  placeholder="http://127.0.0.1:17891"
                  className="font-mono text-xs"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-foreground">
                  {t('antigravityProxy.noProxyLabel')}
                </label>
                <Input
                  value={noProxy}
                  onChange={(e) => setNoProxy(e.target.value)}
                  placeholder="localhost,127.0.0.1,::1"
                  className="font-mono text-xs"
                />
              </div>
              <div className="flex justify-end">
                <Button size="sm" disabled={saving} onClick={() => void handleSave('custom')}>
                  {saving && <Spinner />}
                  <span>{t('antigravityProxy.save')}</span>
                </Button>
              </div>
            </div>
          </div>
        )}

        {/* Subscription mode */}
        {mode === 'subscription' && (
          <div className="border-t border-border px-4 py-3">
            <div className="flex flex-col gap-3">
              {/* Mihomo Core Status */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-foreground">
                    {t('antigravityProxy.coreTitle')}
                  </p>
                  <p className="truncate font-mono text-[11px] text-tertiary">
                    {status?.mihomoPath
                      ? `${status.mihomoSource ?? 'local'} · ${status.mihomoPath}`
                      : t('antigravityProxy.coreMissing')}
                  </p>
                </div>
                {status?.mihomoPath ? (
                  <Pill tone={status.running ? 'success' : 'neutral'}>
                    {status.running && status.sidecarPort
                      ? t('antigravityProxy.sidecarRunning', { port: status.sidecarPort })
                      : t('antigravityProxy.coreReady')}
                  </Pill>
                ) : (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={installing}
                    onClick={() => void handleInstallCore()}
                  >
                    {installing ? <Spinner /> : <Glyph icon={Download01Icon} size={13} />}
                    <span>
                      {installing
                        ? t('antigravityProxy.installingCore')
                        : t('antigravityProxy.installCore')}
                    </span>
                  </Button>
                )}
              </div>

              {/* Subscription URL or Share Links */}
              <div>
                <label className="mb-1 block text-xs font-medium text-foreground">
                  {t('antigravityProxy.subscriptionLabel')}
                </label>
                <Textarea
                  value={subscriptionUrl}
                  onChange={(e) => setSubscriptionUrl(e.target.value)}
                  placeholder={t('antigravityProxy.subscriptionPlaceholder')}
                  rows={3}
                  className="font-mono text-xs"
                />
              </div>

              <div className="flex flex-wrap items-end justify-between gap-2">
                <div className="w-36">
                  <label className="mb-1 block text-xs font-medium text-foreground">
                    {t('antigravityProxy.localPortLabel')}
                  </label>
                  <Input
                    value={localPort}
                    onChange={(e) => setLocalPort(e.target.value)}
                    placeholder="17891"
                    className="font-mono text-xs"
                  />
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={refreshing || saving}
                    onClick={() => void handleRefreshSub()}
                  >
                    <Glyph
                      icon={RefreshIcon}
                      size={13}
                      className={cn(refreshing && 'animate-spin')}
                    />
                    <span>
                      {refreshing
                        ? t('antigravityProxy.refreshing')
                        : t('antigravityProxy.refreshSubscription')}
                    </span>
                  </Button>
                  <Button
                    size="sm"
                    disabled={saving || refreshing}
                    onClick={() => void handleSave('subscription')}
                  >
                    {saving && <Spinner />}
                    <span>{t('antigravityProxy.save')}</span>
                  </Button>
                </div>
              </div>

              {(status?.subscriptionError || status?.sidecarError) && (
                <div className="flex items-start gap-2 rounded-lg border border-border bg-muted/50 px-3 py-2 text-xs text-danger">
                  <Glyph icon={Alert02Icon} size={14} className="mt-0.5 shrink-0" />
                  <span className="min-w-0 break-all">
                    {status.subscriptionError || status.sidecarError}
                  </span>
                </div>
              )}

              {/* Node list */}
              {(status?.nodes.length ?? 0) > 0 && (
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">
                      {t('antigravityProxy.nodesTitle', { count: status?.nodes.length ?? 0 })}
                    </span>
                    <div className="relative w-48">
                      <Glyph
                        icon={Search01Icon}
                        size={12}
                        className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-tertiary"
                      />
                      <Input
                        value={nodeQuery}
                        onChange={(e) => setNodeQuery(e.target.value)}
                        placeholder={t('antigravityProxy.filterNodes')}
                        className="h-7 pl-6 text-xs"
                      />
                    </div>
                  </div>
                  <div className="max-h-56 divide-y divide-border overflow-y-auto rounded-lg border border-border">
                    {filteredNodes.map((node) => {
                      const active = status?.config.selectedNode === node.name
                      const busy = switchingNode === node.name
                      return (
                        <button
                          key={node.name}
                          type="button"
                          disabled={switchingNode !== null}
                          onClick={() => void handleSelectNode(node.name)}
                          className={cn(
                            'flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs transition-colors',
                            active ? 'bg-muted/70' : 'hover:bg-muted/40',
                          )}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate font-medium text-foreground">
                                {node.name}
                              </span>
                              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-secondary uppercase">
                                {node.type}
                              </span>
                            </div>
                            <p className="truncate font-mono text-[11px] text-tertiary">
                              {node.server}:{node.port}
                            </p>
                          </div>
                          {busy ? (
                            <Spinner />
                          ) : active ? (
                            <Glyph
                              icon={Tick02Icon}
                              size={14}
                              className="shrink-0 text-foreground"
                            />
                          ) : null}
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Per-account proxy override */}
        <div className="border-t border-border px-4 py-3">
          <div className="flex flex-col gap-2">
            <RowText
              name={t('antigravityProxy.accountOverrideLabel')}
              description={t('antigravityProxy.accountOverrideHint', {
                account: currentAgentId,
              })}
            />
            <div className="flex items-center gap-2">
              <Input
                value={accountOverride}
                onChange={(e) => setAccountOverride(e.target.value)}
                placeholder={t('antigravityProxy.accountOverridePlaceholder')}
                className="flex-1 font-mono text-xs"
              />
              <Button
                variant="outline"
                size="sm"
                disabled={saving}
                onClick={() => void handleSave()}
              >
                {t('antigravityProxy.applyOverride')}
              </Button>
            </div>
          </div>
        </div>

        {/* Connectivity & region probe result */}
        {probe && (
          <div className="border-t border-border px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <Pill tone={probe.ok ? 'success' : 'warning'}>
                  {probe.ok
                    ? t('antigravityProxy.probeOk')
                    : probe.regionBlocked
                      ? t('antigravityProxy.probeRegionBlocked')
                      : t('antigravityProxy.probeFailed')}
                </Pill>
                {probe.egressCountry && (
                  <span className="font-mono text-secondary">
                    {probe.egressCountry}
                    {probe.egressIp ? ` · ${probe.egressIp}` : ''}
                  </span>
                )}
                {probe.latencyMs !== null && (
                  <span className="font-mono text-tertiary tabular-nums">{probe.latencyMs}ms</span>
                )}
              </div>
              <span className="text-[11px] text-tertiary">{probe.detail}</span>
            </div>
          </div>
        )}
      </RowGroup>
    </section>
  )
}
