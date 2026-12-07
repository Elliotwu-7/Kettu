// Settings > Agents > Bots > Multi-device Fleet Load Balancing configuration:
// lets users configure per-device (A/B/C/D/E) Agent, Model, concurrency cap, and feature-sync
// behavior ahead of time so Bot fleet dispatches automatically pick each device's preferred setup.

import { useCallback, useEffect, useState, type KeyboardEvent } from 'react'
import { ArrowDown01Icon, ComputerIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  BOT_GLOBAL_CONCURRENT_MAX,
  BOT_GLOBAL_CONCURRENT_MIN,
  BOT_LOCAL_HOST_KEY,
  normalizeBotLoadBalancing,
  type BotLoadBalancingHostConfig,
  type BotLoadBalancingSettings,
} from '@shared/bots'
import type {
  ConfigSyncPendingView,
  ConfigSyncPushResult,
  ConfigSyncScope,
} from '@shared/config-sync'
import type { AgentId } from '@shared/thread'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { hostAt } from '@renderer/lib/host'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostScope } from '@renderer/stores/host-scope'
import { ControlError, SetButton, SetInput, SettingSwitch } from './controls'
import { BlockLine } from './rows'
import { useApply } from './use-apply'

const isComposing = (event: KeyboardEvent<HTMLInputElement>): boolean =>
  event.nativeEvent.isComposing || event.keyCode === 229

function parseHostConcurrent(raw: string): number | null | 'invalid' {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (!/^\d+$/.test(trimmed)) return 'invalid'
  const n = Number(trimmed)
  return Number.isInteger(n) && n >= BOT_GLOBAL_CONCURRENT_MIN && n <= BOT_GLOBAL_CONCURRENT_MAX
    ? n
    : 'invalid'
}

export function BotLoadBalancingBlock({ text }: { text: React.ReactNode }) {
  const { t } = useTranslation(['settings', 'bots'])
  const { hostId, useSettingsStore } = useHostScope()
  const rawLb = useSettingsStore((s) => s.settings.bots.loadBalancing)
  const lb = normalizeBotLoadBalancing(rawLb)
  const targets = useBotsStore((s) => s.targets)
  const refreshTargets = useBotsStore((s) => s.refreshTargets)
  const [apply, error] = useApply()

  useEffect(() => {
    void refreshTargets(hostId)
  }, [hostId, refreshTargets])

  const patchLb = (next: BotLoadBalancingSettings) => {
    apply({ bots: { loadBalancing: next } })
  }

  const updateHost = (hostKey: string, changes: Partial<BotLoadBalancingHostConfig>) => {
    const current: BotLoadBalancingHostConfig = lb.hosts[hostKey] ?? {
      enabled: true,
      agentId: null,
      model: null,
      maxConcurrent: null,
    }
    patchLb({
      ...lb,
      hosts: {
        ...lb.hosts,
        [hostKey]: { ...current, ...changes },
      },
    })
  }

  return (
    <div className="flex flex-col gap-3">
      <BlockLine text={text}>
        <SettingSwitch
          label={t('settings:agents.bots.loadBalancing.name')}
          checked={lb.enabled}
          onChange={(enabled) => patchLb({ ...lb, enabled })}
        />
      </BlockLine>
      <ControlError error={error} />
      {lb.enabled && (
        <div className="flex flex-col gap-2.5 pl-1">
          <div className="flex flex-wrap items-center gap-4 text-xs text-[var(--text-secondary)]">
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <Checkbox
                checked={lb.syncFeatureUpdates}
                onCheckedChange={(checked) =>
                  patchLb({ ...lb, syncFeatureUpdates: checked === true })
                }
              />
              <span>{t('settings:agents.bots.loadBalancing.syncFeatureUpdates')}</span>
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <Checkbox
                checked={lb.autoPushBranches}
                onCheckedChange={(checked) =>
                  patchLb({ ...lb, autoPushBranches: checked === true })
                }
              />
              <span>{t('settings:agents.bots.loadBalancing.autoPushBranches')}</span>
            </label>
          </div>

          {targets.length === 0 ? (
            <p className="text-xs text-[var(--text-tertiary)]">
              {t('settings:agents.bots.loadBalancing.noTargets')}
            </p>
          ) : (
            <div className="flex flex-col gap-2">
              {targets.map((target) => {
                const hostKey = target.hostId ?? BOT_LOCAL_HOST_KEY
                const cfg: BotLoadBalancingHostConfig = lb.hosts[hostKey] ?? {
                  enabled: true,
                  agentId: null,
                  model: null,
                  maxConcurrent: null,
                }
                return (
                  <HostProfileRow
                    key={hostKey}
                    hostKey={hostKey}
                    name={target.name}
                    self={target.self}
                    online={target.online}
                    workingSessions={target.load?.workingSessions ?? 0}
                    agents={target.agents}
                    config={cfg}
                    onChange={(changes) => updateHost(hostKey, changes)}
                  />
                )
              })}
            </div>
          )}

          <CrossDeviceConfigSyncCard
            hostId={hostId}
            remoteTargets={targets.filter((target) => target.hostId !== null)}
          />
        </div>
      )}
    </div>
  )
}

function CrossDeviceConfigSyncCard({
  hostId,
  remoteTargets,
}: {
  hostId: string | null
  remoteTargets: { hostId: string | null; name: string; online: boolean }[]
}) {
  const { t } = useTranslation('settings')
  const [scopes, setScopes] = useState<ConfigSyncScope[]>([
    'git_credentials',
    'ssh',
    'agent_accounts',
  ])
  const [selectedHostIds, setSelectedHostIds] = useState<string[]>([])
  const [sending, setSending] = useState(false)
  const [offerResult, setOfferResult] = useState<ConfigSyncPushResult | null>(null)
  const [pending, setPending] = useState<ConfigSyncPendingView[]>([])
  const [codeDrafts, setCodeDrafts] = useState<Record<string, string>>({})
  const [syncError, setSyncError] = useState<string | null>(null)
  const [syncSuccess, setSyncSuccess] = useState<string | null>(null)
  const [busySyncId, setBusySyncId] = useState<string | null>(null)

  const refreshPending = useCallback(async () => {
    try {
      const list = await hostAt(hostId, 'configSync.listPending', undefined)
      setPending(list)
    } catch {
      // Older hosts without configSync RPC ignore cleanly.
    }
  }, [hostId])

  useEffect(() => {
    let cancelled = false
    hostAt(hostId, 'configSync.listPending', undefined)
      .then((list) => {
        if (!cancelled) setPending(list)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [hostId])

  const onlineRemotes = remoteTargets.filter((item) => item.online && item.hostId !== null)

  const toggleScope = (scope: ConfigSyncScope) => {
    setScopes((prev) =>
      prev.includes(scope) ? prev.filter((item) => item !== scope) : [...prev, scope],
    )
  }

  const toggleTarget = (id: string) => {
    setSelectedHostIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    )
  }

  const sendOffer = async () => {
    const picked =
      selectedHostIds.length > 0
        ? selectedHostIds
        : onlineRemotes.map((item) => item.hostId!).filter(Boolean)
    if (picked.length === 0 || scopes.length === 0 || sending) return
    setSending(true)
    setSyncError(null)
    setSyncSuccess(null)
    try {
      const res = await hostAt(hostId, 'configSync.pushToHosts', { hostIds: picked, scopes })
      setOfferResult(res)
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : String(err))
    } finally {
      setSending(false)
    }
  }

  const applyPending = async (syncId: string) => {
    const code = (codeDrafts[syncId] ?? '').trim()
    if (!code || busySyncId) return
    setBusySyncId(syncId)
    setSyncError(null)
    setSyncSuccess(null)
    try {
      const res = await hostAt(hostId, 'configSync.applyPending', { syncId, code })
      setSyncSuccess(
        t('agents.bots.loadBalancing.syncApplied', {
          git: res.writtenGitHosts,
          ssh: res.writtenSshFiles,
          agent: res.writtenAgentFiles,
        }),
      )
      await refreshPending()
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : String(err))
      await refreshPending()
    } finally {
      setBusySyncId(null)
    }
  }

  const rejectPending = async (syncId: string) => {
    if (busySyncId) return
    setBusySyncId(syncId)
    try {
      await hostAt(hostId, 'configSync.rejectPending', { syncId })
      await refreshPending()
    } finally {
      setBusySyncId(null)
    }
  }

  return (
    <div className="flex flex-col gap-2.5 rounded-md border border-[var(--border-subtle)] p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="font-medium text-[var(--text-primary)]">
            {t('agents.bots.loadBalancing.configSyncTitle')}
          </div>
          <div className="text-[var(--text-tertiary)]">
            {t('agents.bots.loadBalancing.configSyncDesc')}
          </div>
        </div>
        <SetButton size="sm" variant="secondary" onClick={() => void refreshPending()}>
          {t('agents.bots.loadBalancing.refreshPending')}
        </SetButton>
      </div>

      <div className="flex flex-wrap items-center gap-3 text-[var(--text-secondary)]">
        <label className="inline-flex items-center gap-1.5 cursor-pointer">
          <Checkbox
            checked={scopes.includes('git_credentials')}
            onCheckedChange={() => toggleScope('git_credentials')}
          />
          <span>{t('agents.bots.loadBalancing.scopeGit')}</span>
        </label>
        <label className="inline-flex items-center gap-1.5 cursor-pointer">
          <Checkbox
            checked={scopes.includes('ssh')}
            onCheckedChange={() => toggleScope('ssh')}
          />
          <span>{t('agents.bots.loadBalancing.scopeSsh')}</span>
        </label>
        <label className="inline-flex items-center gap-1.5 cursor-pointer">
          <Checkbox
            checked={scopes.includes('agent_accounts')}
            onCheckedChange={() => toggleScope('agent_accounts')}
          />
          <span>{t('agents.bots.loadBalancing.scopeAgent')}</span>
        </label>
      </div>

      {onlineRemotes.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {onlineRemotes.map((item) => {
            const id = item.hostId!
            const checked = selectedHostIds.length === 0 || selectedHostIds.includes(id)
            return (
              <label key={id} className="inline-flex items-center gap-1.5 cursor-pointer">
                <Checkbox checked={checked} onCheckedChange={() => toggleTarget(id)} />
                <span className="text-[var(--text-primary)]">{item.name}</span>
              </label>
            )
          })}
          <SetButton
            size="sm"
            disabled={sending || scopes.length === 0}
            onClick={() => void sendOffer()}
          >
            {sending
              ? t('agents.bots.loadBalancing.syncSending')
              : t('agents.bots.loadBalancing.syncSendBtn')}
          </SetButton>
        </div>
      )}

      {offerResult && (
        <div className="rounded border border-[var(--border-subtle)] px-3 py-2 flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[var(--text-secondary)]">
              {t('agents.bots.loadBalancing.syncCodeLabel')}
            </span>
            <code className="font-mono text-sm font-semibold tracking-wider text-[var(--text-primary)]">
              {offerResult.code}
            </code>
          </div>
          <div className="text-[var(--text-tertiary)]">
            {offerResult.deliveredHosts
              .map((h) => `${h.hostName}: ${h.ok ? 'OK' : (h.error ?? 'Failed')}`)
              .join(' · ')}
          </div>
        </div>
      )}

      {pending.length > 0 && (
        <div className="flex flex-col gap-2 pt-1">
          <div className="font-medium text-[var(--text-primary)]">
            {t('agents.bots.loadBalancing.pendingInboundTitle')}
          </div>
          {pending.map((item) => (
            <div
              key={item.syncId}
              className="flex flex-wrap items-center justify-between gap-2 rounded border border-[var(--border-subtle)] px-2.5 py-2"
            >
              <div className="flex flex-col gap-0.5">
                <span className="font-medium text-[var(--text-primary)]">
                  {t('agents.bots.loadBalancing.pendingFrom', { sender: item.senderName })}
                </span>
                <span className="text-[var(--text-tertiary)]">
                  {[
                    item.summary.gitCredentialHosts.length > 0
                      ? `Git: ${item.summary.gitCredentialHosts.join(', ')}`
                      : null,
                    item.summary.sshFiles.length > 0
                      ? `SSH: ${item.summary.sshFiles.length}`
                      : null,
                    item.summary.agentFiles.length > 0 || item.summary.hasAgentSettings
                      ? `Agents: ${item.summary.agentFiles.length}`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <SetInput
                  aria-label={t('agents.bots.loadBalancing.enterCodePlaceholder')}
                  value={codeDrafts[item.syncId] ?? ''}
                  placeholder={t('agents.bots.loadBalancing.enterCodePlaceholder')}
                  className="w-32 font-mono uppercase"
                  onChange={(e) =>
                    setCodeDrafts((prev) => ({ ...prev, [item.syncId]: e.target.value }))
                  }
                />
                <SetButton
                  size="sm"
                  disabled={busySyncId === item.syncId || !(codeDrafts[item.syncId] ?? '').trim()}
                  onClick={() => void applyPending(item.syncId)}
                >
                  {t('agents.bots.loadBalancing.verifyApplyBtn')}
                </SetButton>
                <SetButton
                  size="sm"
                  variant="secondary"
                  disabled={busySyncId === item.syncId}
                  onClick={() => void rejectPending(item.syncId)}
                >
                  {t('agents.bots.loadBalancing.rejectBtn')}
                </SetButton>
              </div>
            </div>
          ))}
        </div>
      )}

      {syncSuccess && <p className="text-[var(--text-secondary)]">{syncSuccess}</p>}
      <ControlError error={syncError} />
    </div>
  )
}

function HostProfileRow({
  hostKey,
  name,
  self,
  online,
  workingSessions,
  agents,
  config,
  onChange,
}: {
  hostKey: string
  name: string
  self: boolean
  online: boolean
  workingSessions: number
  agents: { id: AgentId; name: string; ready: boolean; mcp: boolean }[]
  config: BotLoadBalancingHostConfig
  onChange: (changes: Partial<BotLoadBalancingHostConfig>) => void
}) {
  const { t } = useTranslation('settings')
  const [modelDraft, setModelDraft] = useState<string | null>(null)
  const [concDraft, setConcDraft] = useState<string | null>(null)

  const selectedAgentLabel = config.agentId
    ? (agents.find((a) => a.id === config.agentId)?.name ?? config.agentId)
    : t('agents.bots.loadBalancing.followBot')

  const commitModel = () => {
    if (modelDraft === null) return
    const next = modelDraft.trim() || null
    setModelDraft(null)
    if (next !== config.model) onChange({ model: next })
  }

  const commitConc = () => {
    if (concDraft === null) return
    const parsed = parseHostConcurrent(concDraft)
    if (parsed === 'invalid') return
    setConcDraft(null)
    if (parsed !== config.maxConcurrent) onChange({ maxConcurrent: parsed })
  }

  const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>, reset: () => void) => {
    if (isComposing(event)) return
    if (event.key === 'Enter') event.currentTarget.blur()
    else if (event.key === 'Escape') {
      event.stopPropagation()
      reset()
      event.currentTarget.blur()
    }
  }

  const concInvalid = concDraft !== null && parseHostConcurrent(concDraft) === 'invalid'

  return (
    <div
      data-fleet-host={hostKey}
      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] px-3 py-2 text-xs"
    >
      <div className="flex items-center gap-2 min-w-[140px]">
        <Checkbox
          checked={config.enabled}
          onCheckedChange={(checked) => onChange({ enabled: checked === true })}
        />
        <Icon icon={ComputerIcon} size={14} />
        <span className="font-medium text-[var(--text-primary)]">{name}</span>
        {self && (
          <span className="text-[var(--text-tertiary)]">
            ({t('agents.bots.loadBalancing.thisDevice')})
          </span>
        )}
        <span className="text-[var(--text-tertiary)]">
          {online
            ? t('agents.bots.loadBalancing.onlineLoad', { count: workingSessions })
            : t('agents.bots.loadBalancing.offline')}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Dropdown
          align="start"
          items={[
            {
              label: t('agents.bots.loadBalancing.followBot'),
              checked: config.agentId === null,
              onSelect: () => onChange({ agentId: null }),
            },
            ...agents.map((agent) => ({
              label: agent.ready ? agent.name : `${agent.name} (${t('agents.bots.loadBalancing.notReady')})`,
              checked: config.agentId === agent.id,
              onSelect: () => onChange({ agentId: agent.id }),
            })),
          ]}
          trigger={({ open, toggle }) => (
            <button
              type="button"
              className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-1 text-xs text-[var(--text-primary)]"
              aria-haspopup="menu"
              aria-expanded={open}
              disabled={!config.enabled}
              onClick={toggle}
            >
              <span>{selectedAgentLabel}</span>
              <Icon icon={ArrowDown01Icon} size={12} />
            </button>
          )}
        />

        <SetInput
          aria-label={t('agents.bots.loadBalancing.modelPlaceholder')}
          value={modelDraft ?? (config.model ?? '')}
          placeholder={t('agents.bots.loadBalancing.modelPlaceholder')}
          disabled={!config.enabled}
          spellCheck={false}
          autoComplete="off"
          className="w-40"
          onFocus={() => setModelDraft((cur) => cur ?? (config.model ?? ''))}
          onChange={(event) => setModelDraft(event.target.value)}
          onBlur={commitModel}
          onKeyDown={(event) => onInputKeyDown(event, () => setModelDraft(null))}
        />

        <SetInput
          aria-label={t('agents.bots.loadBalancing.concurrencyPlaceholder')}
          aria-invalid={concInvalid || undefined}
          value={concDraft ?? (config.maxConcurrent === null ? '' : String(config.maxConcurrent))}
          placeholder={t('agents.bots.loadBalancing.concurrencyPlaceholder')}
          disabled={!config.enabled}
          inputMode="numeric"
          maxLength={2}
          spellCheck={false}
          autoComplete="off"
          className="k-input--short"
          onFocus={() =>
            setConcDraft((cur) => cur ?? (config.maxConcurrent === null ? '' : String(config.maxConcurrent)))
          }
          onChange={(event) => setConcDraft(event.target.value)}
          onBlur={commitConc}
          onKeyDown={(event) => onInputKeyDown(event, () => setConcDraft(null))}
        />
      </div>
    </div>
  )
}
