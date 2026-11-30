import { useCallback, useEffect, useState } from 'react'
import {
  Add01Icon,
  ArrowDown01Icon,
  ArrowUp01Icon,
  Copy01Icon,
  LinkSquare02Icon,
  RefreshIcon,
  Tick02Icon,
  UserSwitchIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type {
  AntigravityAccountInfo,
  AntigravityAccountsSnapshot,
  AntigravityLoginState,
} from '@shared/agent-host'
import { harnessOf, type AgentId } from '@shared/agents'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Spinner } from '@renderer/components/ui/spinner'
import { Switch } from '@renderer/components/ui/switch'
import { toast } from '@renderer/components/ui/toast'
import { Glyph } from '@renderer/features/shell/glyph'
import { GroupLabel, RowFrame, RowGroup, RowText } from '@renderer/features/settings/rows'
import { Pill, SetButton } from '@renderer/features/settings/controls'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { useAgentsStore } from '@renderer/stores/agents'
import { openAgentSettings } from '@renderer/stores/view'

function quotaTone(percent: number): string {
  if (percent <= 15) return 'text-danger'
  if (percent <= 40) return 'text-attention'
  return 'text-secondary'
}

function quotaBarClass(percent: number): string {
  if (percent <= 15) return 'bg-danger'
  if (percent <= 40) return 'bg-attention'
  return 'bg-foreground/70'
}

function shortAccountLabel(account: AntigravityAccountInfo): string {
  if (account.alias) return account.alias
  if (account.email) return account.email.split('@')[0] ?? account.name
  return account.name.replace(/^Google\s+/i, '')
}

function compactHomePath(dir: string): string {
  return dir.replace(/^(?:\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)/, '~')
}

function compactQuotaBadge(account: AntigravityAccountInfo): string | null {
  const { gemini4, claude, geminiFlash } = account.familyQuota
  if (gemini4 !== null) return `G${gemini4}%`
  if (claude !== null) return `C${claude}%`
  if (geminiFlash !== null) return `F${geminiFlash}%`
  return null
}

function waitForAgentRegistration(agentId: AgentId, timeoutMs = 8_000): Promise<void> {
  return new Promise((resolve) => {
    const existing = useAgentsStore.getState().byId[agentId]
    if (existing && existing.registered !== false) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      stop()
      resolve()
    }, timeoutMs)
    const stop = useAgentsStore.subscribe((state) => {
      const status = state.byId[agentId]
      if (!status || status.registered === false) return
      clearTimeout(timer)
      stop()
      resolve()
    })
  })
}

function QuotaStrip({ account }: { account: AntigravityAccountInfo }) {
  const { t } = useTranslation('session')
  const items: Array<{ label: string; value: number | null }> = [
    { label: t('antigravityAccounts.quotaGemini'), value: account.familyQuota.gemini4 },
    { label: t('antigravityAccounts.quotaFlash'), value: account.familyQuota.geminiFlash },
    { label: t('antigravityAccounts.quotaClaude'), value: account.familyQuota.claude },
    { label: t('antigravityAccounts.quotaGpt'), value: account.familyQuota.gpt },
  ].filter((item) => item.value !== null)

  if (items.length === 0) return null

  return (
    <div className="mt-1.5 grid grid-cols-2 gap-x-2.5 gap-y-1">
      {items.map((item) => {
        const pct = item.value!
        return (
          <div key={item.label} className="flex flex-col gap-0.5">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-tertiary">{item.label}</span>
              <span className={cn('font-mono tabular-nums', quotaTone(pct))}>{pct}%</span>
            </div>
            <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
              <div
                className={cn('h-full rounded-full transition-all', quotaBarClass(pct))}
                style={{ width: `${Math.max(0, Math.min(100, pct))}%` }}
              />
            </div>
          </div>
        )
      })}
    </div>
  )
}

/**
 * Compact Antigravity account switcher for the New Session tray and active Session Composer tray.
 * Lets users inspect per-model remaining quotas and switch Google Antigravity accounts anytime.
 */
export function AntigravityAccountSwitcher({
  agentId,
  hostId = null,
  mode,
  running = false,
  disabled = false,
  onSwitchAgent,
}: {
  agentId: AgentId | null
  hostId?: string | null
  mode: 'new-session' | 'session'
  running?: boolean
  disabled?: boolean
  onSwitchAgent: (nextAgentId: AgentId, nextName?: string) => void | Promise<void>
}) {
  const { t } = useTranslation('session')
  const [open, setOpen] = useState(false)
  const [snapshot, setSnapshot] = useState<AntigravityAccountsSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [switching, setSwitching] = useState(false)

  const isAntigravity = agentId !== null && harnessOf(agentId) === 'antigravity'

  const fetchSnapshot = useCallback(async () => {
    if (!isAntigravity) return
    setLoading(true)
    try {
      const data = await hostAt(hostId, 'antigravity.accounts', {})
      setSnapshot(data)
    } catch {
      // Non-blocking: switcher stays usable even if quota fetch fails.
    } finally {
      setLoading(false)
    }
  }, [hostId, isAntigravity])

  useEffect(() => {
    if (!isAntigravity) return
    let cancelled = false
    hostAt(hostId, 'antigravity.accounts', {})
      .then((data) => {
        if (!cancelled) setSnapshot(data)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [hostId, isAntigravity, agentId])

  if (!isAntigravity || !agentId) return null

  const accounts = snapshot?.accounts ?? []
  const current = accounts.find((acc) => acc.agentId === agentId) ?? null
  const label = current ? shortAccountLabel(current) : agentId.split('~')[1] || 'Antigravity'
  const quotaBadge = current ? compactQuotaBadge(current) : null

  const syncT3 = async () => {
    if (isWeb) return null
    setSyncing(true)
    try {
      const res = await window.kettu.settings.syncAntigravityAccounts()
      if (res.added.length > 0) {
        await Promise.all(res.added.map((id) => waitForAgentRegistration(id)))
        toast(
          t('antigravityAccounts.synced', {
            added: res.added.length,
            total: res.accounts.length,
          }),
        )
      } else {
        toast(t('antigravityAccounts.syncedNone'))
      }
      await fetchSnapshot()
      return res
    } catch (err) {
      toast(errorMessage(err))
      return null
    } finally {
      setSyncing(false)
    }
  }

  const pickAccount = async (account: AntigravityAccountInfo) => {
    if (switching) return
    let targetId = account.agentId
    if (!targetId) {
      const res = await syncT3()
      const synced = res?.accounts.find((item) => item.alias === account.alias)
      targetId = synced?.agentId ?? null
    }
    if (!targetId) return
    if (targetId !== agentId) {
      setSwitching(true)
      try {
        await onSwitchAgent(targetId, account.name)
        if (mode === 'new-session') {
          toast(t('antigravityAccounts.switched', { name: account.name }))
        }
      } finally {
        setSwitching(false)
      }
    }
    setOpen(false)
  }

  let registeredRank = 0

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen)
        if (nextOpen) void fetchSnapshot()
      }}
    >
      <PopoverTrigger
        disabled={disabled}
        className={cn(
          'inline-flex h-6 items-center gap-1.5 rounded-md px-2 text-xs text-secondary transition-colors',
          'hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-50',
        )}
        title={t('antigravityAccounts.switcherTitle')}
      >
        <Glyph icon={UserSwitchIcon} size={13} className="shrink-0" />
        <span className="max-w-28 truncate font-medium text-foreground">{label}</span>
        {current?.tier && (
          <span className="rounded bg-muted px-1 py-0.25 text-[10px] font-medium text-secondary">
            {current.tier}
          </span>
        )}
        {quotaBadge && (
          <span
            className={cn(
              'font-mono text-[11px] tabular-nums',
              quotaTone(current?.familyQuota.gemini4 ?? current?.familyQuota.claude ?? 100),
            )}
          >
            {quotaBadge}
          </span>
        )}
      </PopoverTrigger>
      <PopoverContent align="start" side="top" className="w-80 gap-2 p-2.5">
        <div className="flex items-center justify-between gap-2 px-1">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <p className="text-xs font-medium text-foreground">
                {t('antigravityAccounts.switcherTitle')}
              </p>
              {snapshot?.failover.enabled && (
                <span className="rounded bg-muted px-1 py-0.25 text-[10px] font-medium text-secondary">
                  {t('antigravityAccounts.autoFailoverBadge')}
                </span>
              )}
            </div>
            <p className="text-[11px] text-tertiary">
              {mode === 'session' && running
                ? t('antigravityAccounts.switcherRunningHint')
                : t('antigravityAccounts.switcherHint')}
            </p>
          </div>
          <Button
            variant="ghost"
            size="icon-xs"
            disabled={loading}
            onClick={() => void fetchSnapshot()}
            title={t('antigravityAccounts.refresh')}
          >
            <Glyph icon={RefreshIcon} size={13} className={cn(loading && 'animate-spin')} />
          </Button>
        </div>

        <div className="flex max-h-72 flex-col gap-1 overflow-y-auto">
          {loading && accounts.length === 0 ? (
            <div className="flex items-center justify-center gap-2 py-6 text-xs text-secondary">
              <Spinner />
              <span>{t('antigravityAccounts.loading')}</span>
            </div>
          ) : accounts.length === 0 ? (
            <p className="py-5 text-center text-xs text-tertiary">
              {t('antigravityAccounts.empty')}
            </p>
          ) : (
            accounts.map((account) => {
              const isCurrent = account.agentId === agentId
              const rank = account.agentId ? ++registeredRank : null
              return (
                <button
                  key={account.id}
                  type="button"
                  disabled={syncing || switching}
                  onClick={() => void pickAccount(account)}
                  className={cn(
                    'flex flex-col rounded-lg border px-2.5 py-2 text-left transition-colors',
                    isCurrent
                      ? 'border-border bg-muted/70'
                      : 'border-transparent hover:border-border hover:bg-muted/40',
                  )}
                >
                  <div className="flex items-center gap-2">
                    <AgentMark agent={account.agentId ?? 'antigravity'} size={15} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        {rank !== null && (
                          <span className="shrink-0 font-mono text-[10px] text-tertiary tabular-nums">
                            #{rank}
                          </span>
                        )}
                        <span className="truncate text-xs font-medium text-foreground">
                          {account.name}
                        </span>
                        {account.tier && (
                          <span className="shrink-0 rounded bg-muted px-1 py-0.25 text-[10px] font-medium text-secondary">
                            {account.tier}
                          </span>
                        )}
                      </div>
                      <p className="truncate text-[11px] text-tertiary">
                        {account.email ??
                          (account.registered
                            ? account.source === 't3'
                              ? t('antigravityAccounts.sourceT3')
                              : account.source === 'kettu'
                                ? t('antigravityAccounts.sourceKettu')
                                : t('antigravityAccounts.sourceDefault')
                            : t('antigravityAccounts.unregistered'))}
                      </p>
                    </div>
                    {isCurrent && (
                      <Glyph icon={Tick02Icon} size={14} className="shrink-0 text-foreground" />
                    )}
                  </div>
                  <QuotaStrip account={account} />
                </button>
              )
            })
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border pt-2">
          {!isWeb && hostId === null && (
            <Button variant="outline" size="xs" disabled={syncing} onClick={() => void syncT3()}>
              {syncing && <Spinner />}
              <span>
                {syncing ? t('antigravityAccounts.syncing') : t('antigravityAccounts.syncT3')}
              </span>
            </Button>
          )}
          <Button
            variant="ghost"
            size="xs"
            className="ml-auto"
            onClick={() => {
              setOpen(false)
              openAgentSettings(agentId)
            }}
          >
            {t('antigravityAccounts.manage')}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}

/**
 * Settings > Agents section card showing all Antigravity isolated accounts, per-model quotas,
 * T3-style Google OAuth login (browser link + code paste), and one-click T3 account sync.
 */
export function AntigravityAccountsCard({
  hostId = null,
  currentAgentId,
  onSetDefault,
}: {
  hostId?: string | null
  currentAgentId: AgentId
  onSetDefault?: (agentId: AgentId) => void
}) {
  const { t } = useTranslation(['settings', 'session'])
  const [snapshot, setSnapshot] = useState<AntigravityAccountsSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [addingAccount, setAddingAccount] = useState(false)
  const [newAccountName, setNewAccountName] = useState('')
  const [creatingAccount, setCreatingAccount] = useState(false)
  const [loginTarget, setLoginTarget] = useState<{ agentId: AgentId; name: string } | null>(null)
  const [loginState, setLoginState] = useState<AntigravityLoginState | null>(null)
  const [loginCode, setLoginCode] = useState('')
  const [loginBusy, setLoginBusy] = useState(false)
  const [savingFailover, setSavingFailover] = useState(false)

  const fetchAccounts = useCallback(async () => {
    setLoading(true)
    try {
      const data = await hostAt(hostId, 'antigravity.accounts', {})
      setSnapshot(data)
    } catch {
      // Ignore transient errors in settings panel.
    } finally {
      setLoading(false)
    }
  }, [hostId])

  useEffect(() => {
    let cancelled = false
    hostAt(hostId, 'antigravity.accounts', {})
      .then((data) => {
        if (!cancelled) setSnapshot(data)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [hostId, currentAgentId])

  const syncT3 = async () => {
    if (isWeb || hostId !== null) return
    setSyncing(true)
    try {
      const res = await window.kettu.settings.syncAntigravityAccounts()
      if (res.added.length > 0) {
        await Promise.all(res.added.map((id) => waitForAgentRegistration(id)))
        toast(
          t('session:antigravityAccounts.synced', {
            added: res.added.length,
            total: res.accounts.length,
          }),
        )
      } else {
        toast(t('session:antigravityAccounts.syncedNone'))
      }
      await fetchAccounts()
    } catch (err) {
      toast(errorMessage(err))
    } finally {
      setSyncing(false)
    }
  }

  const startGoogleLogin = async (agentId: AgentId, name: string) => {
    setLoginTarget({ agentId, name })
    setLoginCode('')
    setLoginBusy(true)
    setLoginState({
      agentId,
      phase: 'starting',
      authUrl: null,
      error: null,
      email: null,
      startedAt: Date.now(),
    })
    try {
      const state = await hostAt(hostId, 'antigravity.login.start', { agentId })
      setLoginState(state)
      if (state.authUrl) {
        window.open(state.authUrl, '_blank', 'noopener,noreferrer')
      } else if (state.error) {
        toast(state.error)
      }
    } catch (err) {
      const msg = errorMessage(err)
      setLoginState({
        agentId,
        phase: 'failed',
        authUrl: null,
        error: msg,
        email: null,
        startedAt: Date.now(),
      })
      toast(msg)
    } finally {
      setLoginBusy(false)
    }
  }

  const submitGoogleLogin = async () => {
    if (!loginTarget || !loginCode.trim()) return
    setLoginBusy(true)
    try {
      const state = await hostAt(hostId, 'antigravity.login.submit', {
        agentId: loginTarget.agentId,
        codeOrUrl: loginCode.trim(),
      })
      setLoginState(state)
      if (state.phase === 'succeeded') {
        toast(
          state.email
            ? t('antigravityAccounts.loginSuccessWithEmail', { email: state.email })
            : t('antigravityAccounts.loginSuccess'),
        )
        setLoginTarget(null)
        setLoginState(null)
        setLoginCode('')
        await fetchAccounts()
      } else if (state.error) {
        toast(state.error)
      }
    } catch (err) {
      toast(errorMessage(err))
    } finally {
      setLoginBusy(false)
    }
  }

  const cancelGoogleLogin = async () => {
    const target = loginTarget
    setLoginTarget(null)
    setLoginState(null)
    setLoginCode('')
    if (target) {
      await hostAt(hostId, 'antigravity.login.cancel', { agentId: target.agentId }).catch(() => {})
    }
  }

  const createAndLoginAccount = async () => {
    if (isWeb || hostId !== null) return
    const trimmed = newAccountName.trim()
    if (!trimmed) return
    setCreatingAccount(true)
    try {
      const displayName = trimmed.startsWith('Antigravity') ? trimmed : `Antigravity · ${trimmed}`
      const id = await window.kettu.settings.addAgent('antigravity', displayName, null)
      await waitForAgentRegistration(id)
      setNewAccountName('')
      setAddingAccount(false)
      await fetchAccounts()
      await startGoogleLogin(id, displayName)
    } catch (err) {
      toast(errorMessage(err))
    } finally {
      setCreatingAccount(false)
    }
  }

  const accounts = snapshot?.accounts ?? []
  const failoverEnabled = snapshot?.failover.enabled ?? true
  const registeredIds = accounts
    .map((acc) => acc.agentId)
    .filter((id): id is AgentId => id !== null)

  const saveFailover = async (nextEnabled: boolean, nextOrder: AgentId[]) => {
    setSavingFailover(true)
    try {
      const updated = await hostAt(hostId, 'antigravity.failover.save', {
        enabled: nextEnabled,
        order: nextOrder,
      })
      setSnapshot(updated)
    } catch (err) {
      toast(errorMessage(err))
    } finally {
      setSavingFailover(false)
    }
  }

  const moveRegistered = (agentId: AgentId, delta: -1 | 1) => {
    const idx = registeredIds.indexOf(agentId)
    const target = idx + delta
    if (idx < 0 || target < 0 || target >= registeredIds.length) return
    const nextOrder = [...registeredIds]
    ;[nextOrder[idx], nextOrder[target]] = [nextOrder[target]!, nextOrder[idx]!]
    void saveFailover(failoverEnabled, nextOrder)
  }

  return (
    <section className="k-group" aria-label={t('antigravityAccounts.group')}>
      <GroupLabel
        group={{
          id: 'antigravity-accounts',
          label: t('antigravityAccounts.group'),
          actions: (
            <div className="flex items-center gap-1.5">
              {!isWeb && hostId === null && (
                <SetButton
                  variant="ghost"
                  icon={<Glyph icon={Add01Icon} size={14} />}
                  onClick={() => setAddingAccount((prev) => !prev)}
                >
                  {t('antigravityAccounts.addAccount')}
                </SetButton>
              )}
              {!isWeb && hostId === null && (
                <SetButton variant="ghost" loading={syncing} onClick={() => void syncT3()}>
                  {syncing ? t('antigravityAccounts.syncing') : t('antigravityAccounts.syncButton')}
                </SetButton>
              )}
              <SetButton
                variant="ghost"
                loading={loading}
                icon={<Glyph icon={RefreshIcon} size={14} />}
                onClick={() => void fetchAccounts()}
              >
                {t('antigravityAccounts.refresh')}
              </SetButton>
            </div>
          ),
        }}
      />
      <p className="ui-sg-hint" data-wrap="">
        {t('antigravityAccounts.description')}
      </p>
      <RowGroup>
        {/* Auto-failover toggle */}
        <RowFrame
          text={
            <RowText
              name={t('antigravityAccounts.autoFailoverLabel')}
              description={t('antigravityAccounts.autoFailoverDesc')}
            />
          }
        >
          <Switch
            checked={failoverEnabled}
            disabled={savingFailover}
            onCheckedChange={(checked) => void saveFailover(checked, registeredIds)}
          />
        </RowFrame>

        {/* Add new isolated account inline form */}
        {addingAccount && !isWeb && hostId === null && (
          <div className="flex items-center gap-2 border-b border-border px-4 py-3">
            <Input
              value={newAccountName}
              onChange={(e) => setNewAccountName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void createAndLoginAccount()
              }}
              placeholder={t('antigravityAccounts.addAccountPlaceholder')}
              className="flex-1 text-xs"
              disabled={creatingAccount}
            />
            <Button
              size="sm"
              disabled={!newAccountName.trim() || creatingAccount}
              onClick={() => void createAndLoginAccount()}
            >
              {creatingAccount && <Spinner />}
              <span>{t('antigravityAccounts.addAccountConfirm')}</span>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={creatingAccount}
              onClick={() => {
                setAddingAccount(false)
                setNewAccountName('')
              }}
            >
              {t('antigravityAccounts.loginCancel')}
            </Button>
          </div>
        )}

        {/* T3-style Google OAuth login panel */}
        {loginTarget && loginState && (
          <div className="flex flex-col gap-2.5 border-b border-border bg-muted/25 px-4 py-3 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                {t('antigravityAccounts.loginTitle', { name: loginTarget.name })}
              </span>
              <Button
                variant="ghost"
                size="xs"
                disabled={loginBusy}
                onClick={() => void cancelGoogleLogin()}
              >
                {t('antigravityAccounts.loginCancel')}
              </Button>
            </div>

            {loginState.phase === 'starting' ? (
              <div className="flex items-center gap-2 py-2 text-secondary">
                <Spinner />
                <span>{t('antigravityAccounts.loginStarting')}</span>
              </div>
            ) : (
              <>
                {loginState.authUrl && (
                  <div className="flex flex-col gap-1.5">
                    <p className="text-secondary">{t('antigravityAccounts.loginStep1')}</p>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() =>
                          window.open(loginState.authUrl!, '_blank', 'noopener,noreferrer')
                        }
                      >
                        <Glyph icon={LinkSquare02Icon} size={13} />
                        <span>{t('antigravityAccounts.loginOpenBrowser')}</span>
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => {
                          void navigator.clipboard.writeText(loginState.authUrl!).then(() => {
                            toast(t('antigravityAccounts.loginLinkCopied'))
                          })
                        }}
                      >
                        <Glyph icon={Copy01Icon} size={13} />
                        <span>{t('antigravityAccounts.loginCopyLink')}</span>
                      </Button>
                    </div>
                  </div>
                )}

                {loginState.phase === 'awaiting_code' && (
                  <div className="flex flex-col gap-1.5">
                    <p className="text-secondary">{t('antigravityAccounts.loginStep2')}</p>
                    <div className="flex items-center gap-2">
                      <Input
                        value={loginCode}
                        onChange={(e) => setLoginCode(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void submitGoogleLogin()
                        }}
                        placeholder={t('antigravityAccounts.loginCodePlaceholder')}
                        className="flex-1 font-mono text-xs"
                        disabled={loginBusy}
                      />
                      <Button
                        size="sm"
                        disabled={!loginCode.trim() || loginBusy}
                        onClick={() => void submitGoogleLogin()}
                      >
                        {loginBusy && <Spinner />}
                        <span>
                          {loginBusy
                            ? t('antigravityAccounts.loginSubmitting')
                            : t('antigravityAccounts.loginSubmit')}
                        </span>
                      </Button>
                    </div>
                  </div>
                )}

                {loginState.error && <p className="break-all text-danger">{loginState.error}</p>}
              </>
            )}
          </div>
        )}

        {accounts.length === 0 ? (
          <RowFrame text={<RowText name={t('antigravityAccounts.noAccounts')} />} />
        ) : (
          accounts.map((account) => {
            const isDefault =
              snapshot?.activeAgentId === account.agentId && account.agentId !== null
            const regIndex = account.agentId ? registeredIds.indexOf(account.agentId) : -1
            const quotaItems = [
              { label: 'Gemini', value: account.familyQuota.gemini4 },
              { label: 'Flash', value: account.familyQuota.geminiFlash },
              { label: 'Claude', value: account.familyQuota.claude },
              { label: 'GPT', value: account.familyQuota.gpt },
            ].filter((item): item is { label: string; value: number } => item.value !== null)
            const hasMeta = Boolean(account.email || account.configDir || quotaItems.length > 0)
            return (
              <div
                key={account.id}
                className="flex flex-col gap-2 border-t border-border px-4 py-3 first:border-t-0"
              >
                <div className="flex min-w-0 items-center justify-between gap-3">
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    {regIndex >= 0 && (
                      <span className="inline-flex h-5 w-7 shrink-0 items-center justify-center rounded bg-muted font-mono text-[11px] font-medium whitespace-nowrap text-secondary tabular-nums">
                        #{regIndex + 1}
                      </span>
                    )}
                    <span className="shrink-0">
                      <AgentMark agent={account.agentId ?? 'antigravity'} size={16} />
                    </span>
                    <span
                      className="min-w-0 truncate text-[13px] font-medium text-foreground"
                      title={account.name}
                    >
                      {account.name}
                    </span>
                    {account.tier && (
                      <span className="shrink-0">
                        <Pill>{account.tier}</Pill>
                      </span>
                    )}
                    {isDefault && (
                      <span className="shrink-0">
                        <Pill>{t('antigravityAccounts.defaultBadge')}</Pill>
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {account.agentId && (
                      <SetButton
                        variant="ghost"
                        loading={loginBusy && loginTarget?.agentId === account.agentId}
                        onClick={() => void startGoogleLogin(account.agentId!, account.name)}
                      >
                        {t('antigravityAccounts.signInGoogle')}
                      </SetButton>
                    )}
                    {account.agentId && onSetDefault && !isDefault && (
                      <SetButton variant="ghost" onClick={() => onSetDefault(account.agentId!)}>
                        {t('antigravityAccounts.setDefault')}
                      </SetButton>
                    )}
                    {account.agentId && account.agentId !== currentAgentId && (
                      <SetButton
                        variant="ghost"
                        onClick={() => openAgentSettings(account.agentId!)}
                      >
                        {t('antigravityAccounts.openAccount')}
                      </SetButton>
                    )}
                    {account.agentId && registeredIds.length > 1 && (
                      <div className="ml-1 inline-flex shrink-0 items-center rounded-md border border-border/80 bg-muted/30 p-0.5">
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          disabled={savingFailover || regIndex <= 0}
                          title={t('antigravityAccounts.moveUp')}
                          onClick={() => moveRegistered(account.agentId!, -1)}
                        >
                          <Glyph icon={ArrowUp01Icon} size={13} />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          disabled={savingFailover || regIndex >= registeredIds.length - 1}
                          title={t('antigravityAccounts.moveDown')}
                          onClick={() => moveRegistered(account.agentId!, 1)}
                        >
                          <Glyph icon={ArrowDown01Icon} size={13} />
                        </Button>
                      </div>
                    )}
                  </div>
                </div>

                {hasMeta && (
                  <div className="flex flex-col gap-1.5 pl-9">
                    {(account.email || account.configDir) && (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs">
                        {account.email && <span className="text-secondary">{account.email}</span>}
                        {account.configDir && (
                          <span
                            className="max-w-full truncate font-mono text-[11px] text-tertiary"
                            title={account.configDir}
                          >
                            {compactHomePath(account.configDir)}
                          </span>
                        )}
                      </div>
                    )}
                    {quotaItems.length > 0 && (
                      <div className="flex flex-wrap items-center gap-2">
                        {quotaItems.map((item) => (
                          <span
                            key={item.label}
                            className="inline-flex items-center gap-1.5 rounded-md bg-muted/50 px-2 py-0.5 text-[11px]"
                          >
                            <span className="text-tertiary">{item.label}</span>
                            <span
                              className={cn(
                                'font-mono font-medium tabular-nums',
                                quotaTone(item.value),
                              )}
                            >
                              {item.value}%
                            </span>
                            <span className="h-1 w-7 overflow-hidden rounded-full bg-muted">
                              <span
                                className={cn(
                                  'block h-full rounded-full',
                                  quotaBarClass(item.value),
                                )}
                                style={{ width: `${Math.max(0, Math.min(100, item.value))}%` }}
                              />
                            </span>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          })
        )}
      </RowGroup>
    </section>
  )
}
