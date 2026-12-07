// Settings > Agents > Bots > Multi-device Fleet Load Balancing configuration:
// lets users configure per-device (A/B/C/D/E) Agent, Model, concurrency cap, and feature-sync
// behavior ahead of time so Bot fleet dispatches automatically pick each device's preferred setup.

import { useEffect, useState, type KeyboardEvent } from 'react'
import { ArrowDown01Icon, ComputerIcon, Share08Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  BOT_GLOBAL_CONCURRENT_MAX,
  BOT_GLOBAL_CONCURRENT_MIN,
  BOT_LOCAL_HOST_KEY,
  normalizeBotLoadBalancing,
  type BotLoadBalancingHostConfig,
  type BotLoadBalancingSettings,
} from '@shared/bots'
import type { AgentId } from '@shared/thread'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostScope } from '@renderer/stores/host-scope'
import { SyncConfigDialog } from './config-sync-dialog'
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
  const [syncOpen, setSyncOpen] = useState(false)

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

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <span className="text-xs text-[var(--text-tertiary)]">
              {t('settings:agents.bots.loadBalancing.configSyncDesc')}
            </span>
            <SetButton
              size="sm"
              variant="secondary"
              icon={<Icon icon={Share08Icon} size={13} />}
              onClick={() => setSyncOpen(true)}
            >
              {t('settings:agents.bots.loadBalancing.syncConfigButton')}
            </SetButton>
          </div>
          <SyncConfigDialog open={syncOpen} onOpenChange={setSyncOpen} />
        </div>
      )}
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
