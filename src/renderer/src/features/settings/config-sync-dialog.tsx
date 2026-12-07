// Unified cross-device encrypted config sync dialog reusing Kettu's phone-pairing 6-digit
// verification code UI (`PairCode` + `SettingsDialogContent` + countdown) under Settings > Hosts
// (and reachable from Settings > Agents > Bots > Multi-device load balancing).

import { useCallback, useEffect, useState } from 'react'
import { Copy01Icon, RefreshIcon, Share08Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type {
  ConfigSyncPendingView,
  ConfigSyncPushResult,
  ConfigSyncScope,
} from '@shared/config-sync'
import { Icon } from '@renderer/components/affect/app-shell'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { countdown } from '@renderer/lib/format'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { useSeconds } from '@renderer/lib/use-now'
import { useHostsStore } from '@renderer/stores/hosts'
import { useHostScope } from '@renderer/stores/host-scope'
import { ControlError, Segmented, SetButton } from './controls'
import { PairCode } from './host-account'
import {
  DIALOG_FIELD,
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
  SettingsField,
} from './settings-dialog'

type SyncTab = 'send' | 'receive'

/** Button placed beside Connect phone & Add computer in Settings > Hosts. */
export function SyncConfigButton() {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const [open, setOpen] = useState(false)
  const [pendingCount, setPendingCount] = useState(0)

  useEffect(() => {
    let live = true
    void hostAt(hostId, 'configSync.listPending', undefined)
      .then((list) => {
        if (live) setPendingCount(list.length)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [hostId, open])

  return (
    <>
      <SetButton
        variant="secondary"
        icon={<Icon icon={Share08Icon} size={14} />}
        onClick={() => setOpen(true)}
      >
        {pendingCount > 0
          ? `${t('agents.bots.loadBalancing.syncConfigButton')} (${pendingCount})`
          : t('agents.bots.loadBalancing.syncConfigButton')}
      </SetButton>
      <SyncConfigDialog open={open} onOpenChange={setOpen} />
    </>
  )
}

/**
 * Shared pairing-code modal for sending/receiving encrypted GitHub/Gitee credentials, SSH keys,
 * and Agent accounts between paired computers using the same 6-digit `<PairCode />` UX as phone pairing.
 */
export function SyncConfigDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  const { hostId } = useHostScope()
  const status = useHostsStore((s) => s.status)
  const remoteHosts = (status?.hosts ?? []).map((h) => ({
    hostId: h.id,
    name: h.name,
    online: h.connection.state === 'online',
  }))

  const [tab, setTab] = useState<SyncTab>('send')
  const [scopes, setScopes] = useState<ConfigSyncScope[]>([
    'git_credentials',
    'ssh',
    'agent_accounts',
  ])
  const [selectedHostIds, setSelectedHostIds] = useState<string[]>([])
  const [sending, setSending] = useState(false)
  const [pushResult, setPushResult] = useState<ConfigSyncPushResult | null>(null)
  const [copied, setCopied] = useState(false)
  const [pending, setPending] = useState<ConfigSyncPendingView[]>([])
  const [codeDrafts, setCodeDrafts] = useState<Record<string, string>>({})
  const [busySyncId, setBusySyncId] = useState<string | null>(null)
  const [syncError, setSyncError] = useState<string | null>(null)
  const [syncSuccess, setSyncSuccess] = useState<string | null>(null)
  const now = useSeconds()

  const loadPending = useCallback(
    async (autoSwitch = false) => {
      try {
        const list = await hostAt(hostId, 'configSync.listPending', undefined)
        setPending(list)
        if (autoSwitch && list.length > 0) setTab('receive')
      } catch {
        // Ignore if remote host does not support config sync yet.
      }
    },
    [hostId],
  )

  useEffect(() => {
    if (!open) return
    let cancelled = false
    hostAt(hostId, 'configSync.listPending', undefined)
      .then((list) => {
        if (cancelled) return
        setPending(list)
        if (list.length > 0) setTab('receive')
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [open, hostId])

  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])

  const onlineIds = remoteHosts.filter((h) => h.online).map((h) => h.hostId)
  const effectiveSelected =
    selectedHostIds.length > 0
      ? selectedHostIds.filter((id) => remoteHosts.some((h) => h.hostId === id))
      : onlineIds

  const toggleScope = (scope: ConfigSyncScope) => {
    setScopes((prev) =>
      prev.includes(scope) ? prev.filter((item) => item !== scope) : [...prev, scope],
    )
  }

  const toggleHost = (id: string) => {
    setSelectedHostIds((prev) => {
      const base = prev.length > 0 ? prev : onlineIds
      return base.includes(id) ? base.filter((x) => x !== id) : [...base, id]
    })
  }

  const sendOffer = async () => {
    if (scopes.length === 0 || effectiveSelected.length === 0) return
    setSending(true)
    setSyncError(null)
    setSyncSuccess(null)
    try {
      const result = await hostAt(hostId, 'configSync.pushToHosts', {
        hostIds: effectiveSelected,
        scopes,
      })
      setPushResult(result)
    } catch (err) {
      setSyncError(errorMessage(err))
    } finally {
      setSending(false)
    }
  }

  const applyPending = async (syncId: string) => {
    const code = (codeDrafts[syncId] ?? '').trim()
    if (!code) return
    setBusySyncId(syncId)
    setSyncError(null)
    setSyncSuccess(null)
    try {
      const applied = await hostAt(hostId, 'configSync.applyPending', { syncId, code })
      setSyncSuccess(
        t('settings:agents.bots.loadBalancing.syncApplied', {
          git: applied.writtenGitHosts,
          ssh: applied.writtenSshFiles,
          agent: applied.writtenAgentFiles,
        }),
      )
      setCodeDrafts((prev) => {
        const next = { ...prev }
        delete next[syncId]
        return next
      })
      await loadPending(false)
    } catch (err) {
      setSyncError(errorMessage(err))
      await loadPending(false)
    } finally {
      setBusySyncId(null)
    }
  }

  const rejectPending = async (syncId: string) => {
    setBusySyncId(syncId)
    setSyncError(null)
    try {
      await hostAt(hostId, 'configSync.rejectPending', { syncId })
      await loadPending(false)
    } catch (err) {
      setSyncError(errorMessage(err))
    } finally {
      setBusySyncId(null)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent className="sm:max-w-115">
        <SettingsDialogHeader title={t('settings:agents.bots.loadBalancing.configSyncTitle')}>
          {t('settings:agents.bots.loadBalancing.configSyncDesc')}
        </SettingsDialogHeader>
        <SettingsDialogBody>
          <div className="flex items-center justify-between gap-2">
            <Segmented
              label={t('settings:agents.bots.loadBalancing.configSyncTitle')}
              value={tab}
              options={[
                { value: 'send', label: t('settings:agents.bots.loadBalancing.syncTabSend') },
                {
                  value: 'receive',
                  label:
                    pending.length > 0
                      ? `${t('settings:agents.bots.loadBalancing.syncTabReceive')} (${pending.length})`
                      : t('settings:agents.bots.loadBalancing.syncTabReceive'),
                },
              ]}
              onChange={(next) => setTab(next as SyncTab)}
            />
            <SetButton
              size="sm"
              variant="ghost"
              icon={<Icon icon={RefreshIcon} size={13} />}
              onClick={() => void loadPending(false)}
            >
              {t('settings:agents.bots.loadBalancing.refreshPending')}
            </SetButton>
          </div>

          {tab === 'send' ? (
            <div className="flex flex-col gap-3">
              {pushResult ? (
                <div className="kettu-sd__stack kettu-sd__compare">
                  <PairCode code={pushResult.code} />
                  <p className="kettu-sd__hint">
                    {t('settings:agents.bots.loadBalancing.syncCodeLabel')}{' '}
                    <span className="k-num">
                      {t('settings:remote.pair.expiresIn', {
                        time: countdown(Math.max(0, pushResult.expiresAt - now)),
                      })}
                    </span>
                  </p>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <SetButton
                      size="sm"
                      variant="secondary"
                      icon={<Icon icon={copied ? Tick02Icon : Copy01Icon} size={13} />}
                      onClick={() => {
                        void navigator.clipboard
                          .writeText(pushResult.code)
                          .then(() => setCopied(true))
                      }}
                    >
                      {copied ? t('settings:remote.pair.copied') : t('settings:remote.pair.copyCode')}
                    </SetButton>
                    <SetButton size="sm" variant="ghost" onClick={() => setPushResult(null)}>
                      {t('settings:remote.pair.newCode')}
                    </SetButton>
                  </div>
                  <div className="flex flex-wrap justify-center gap-2 text-xs text-[var(--text-tertiary)]">
                    {pushResult.deliveredHosts.map((h) => (
                      <span key={h.hostId}>
                        {h.hostName}: {h.ok ? 'OK' : (h.error ?? 'Failed')}
                      </span>
                    ))}
                  </div>
                </div>
              ) : (
                <>
                  <div className="flex flex-col gap-2 text-xs text-[var(--text-secondary)]">
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <Checkbox
                        checked={scopes.includes('git_credentials')}
                        onCheckedChange={() => toggleScope('git_credentials')}
                      />
                      <span>{t('settings:agents.bots.loadBalancing.scopeGit')}</span>
                    </label>
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <Checkbox
                        checked={scopes.includes('ssh')}
                        onCheckedChange={() => toggleScope('ssh')}
                      />
                      <span>{t('settings:agents.bots.loadBalancing.scopeSsh')}</span>
                    </label>
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <Checkbox
                        checked={scopes.includes('agent_accounts')}
                        onCheckedChange={() => toggleScope('agent_accounts')}
                      />
                      <span>{t('settings:agents.bots.loadBalancing.scopeAgent')}</span>
                    </label>
                  </div>

                  {remoteHosts.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--text-secondary)]">
                      {remoteHosts.map((target) => (
                        <label
                          key={target.hostId}
                          className="inline-flex items-center gap-1.5 cursor-pointer"
                        >
                          <Checkbox
                            checked={effectiveSelected.includes(target.hostId)}
                            disabled={!target.online}
                            onCheckedChange={() => toggleHost(target.hostId)}
                          />
                          <span>
                            {target.name}
                            {target.online
                              ? ''
                              : ` (${t('settings:agents.bots.loadBalancing.offline')})`}
                          </span>
                        </label>
                      ))}
                    </div>
                  ) : (
                    <p className="kettu-sd__hint">
                      {t('settings:agents.bots.loadBalancing.noTargets')}
                    </p>
                  )}
                </>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {pending.length === 0 ? (
                <p className="kettu-sd__hint">
                  {t('settings:agents.bots.loadBalancing.syncNoPending')}
                </p>
              ) : (
                pending.map((item) => (
                  <div key={item.syncId} className="k-inset flex flex-col gap-2.5 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-medium text-[var(--text-primary)]">
                        {t('settings:agents.bots.loadBalancing.pendingFrom', {
                          sender: item.senderName,
                        })}
                      </span>
                      <span className="k-num text-[var(--text-tertiary)]">
                        {t('settings:remote.pair.expiresIn', {
                          time: countdown(Math.max(0, item.expiresAt - now)),
                        })}
                      </span>
                    </div>
                    <p className="text-xs text-[var(--text-tertiary)]">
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
                    </p>
                    <SettingsField
                      label={t('settings:agents.bots.loadBalancing.enterCodePlaceholder')}
                      htmlFor={`sync-code-${item.syncId}`}
                    >
                      <input
                        id={`sync-code-${item.syncId}`}
                        value={codeDrafts[item.syncId] ?? ''}
                        autoComplete="off"
                        spellCheck={false}
                        inputMode="numeric"
                        placeholder="000 000"
                        className={`${DIALOG_FIELD} font-mono tracking-[0.14em]`}
                        onChange={(e) =>
                          setCodeDrafts((prev) => ({ ...prev, [item.syncId]: e.target.value }))
                        }
                      />
                    </SettingsField>
                    <div className="flex items-center justify-end gap-2">
                      <SetButton
                        size="sm"
                        variant="ghost"
                        disabled={busySyncId === item.syncId}
                        onClick={() => void rejectPending(item.syncId)}
                      >
                        {t('settings:agents.bots.loadBalancing.rejectBtn')}
                      </SetButton>
                      <SetButton
                        size="sm"
                        variant="primary"
                        loading={busySyncId === item.syncId}
                        disabled={!(codeDrafts[item.syncId] ?? '').trim()}
                        onClick={() => void applyPending(item.syncId)}
                      >
                        {t('settings:agents.bots.loadBalancing.verifyApplyBtn')}
                      </SetButton>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {syncSuccess && <p className="text-xs text-[var(--text-secondary)]">{syncSuccess}</p>}
          <ControlError error={syncError} />
        </SettingsDialogBody>
        <SettingsDialogFooter>
          <DialogClose render={<SetButton size="md" variant="ghost" />}>
            {t('common:actions.close')}
          </DialogClose>
          {tab === 'send' && !pushResult && (
            <SetButton
              size="md"
              variant="primary"
              loading={sending}
              disabled={scopes.length === 0 || effectiveSelected.length === 0}
              onClick={() => void sendOffer()}
            >
              {sending
                ? t('settings:agents.bots.loadBalancing.syncSending')
                : t('settings:agents.bots.loadBalancing.syncSendBtn')}
            </SetButton>
          )}
        </SettingsDialogFooter>
      </SettingsDialogContent>
    </Dialog>
  )
}
