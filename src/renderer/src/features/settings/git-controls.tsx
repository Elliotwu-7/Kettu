// The controls of Git and worktrees.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AUTOFIX_FAILURES_NUMBER_FIELD } from '@shared/number-field'
import { NEW_SESSION_WORKSPACES, normalizeNewSessionWorkspace } from '@shared/settings'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { useHostPlatform } from '@renderer/lib/host-platform'
import { isWeb } from '@renderer/lib/platform'
import { receiveGitTools } from '@renderer/stores/git'
import { useHostScope } from '@renderer/stores/host-scope'
import { useOtherHost } from '@renderer/stores/hosts'
import { homeStart } from '@renderer/web/host-path'
import { askHostPath } from '@renderer/web/host-path-request'
import {
  ControlError,
  CopyAction,
  LoadingDots,
  Masked,
  MiddlePath,
  Pill,
  SetButton,
  SetInput,
  SettingSelect,
  SettingSwitch,
} from './controls'
import { NumberField } from './number-field'
import { useApply } from './use-apply'
import { useSettings } from './use-settings'

function ToolsPending() {
  const { t } = useTranslation()
  const { useGitStore, loadGitTools } = useHostScope()
  const error = useGitStore((s) => s.toolsError)
  if (!error) return <LoadingDots className="size-3" />
  return (
    <>
      <ControlError error={error} />
      <SetButton onClick={() => void loadGitTools()}>{t('actions.retry')}</SetButton>
    </>
  )
}

export function GitTool() {
  const { t } = useTranslation('settings')
  const { useGitStore } = useHostScope()
  const tools = useGitStore((s) => s.tools)
  if (!tools) return <ToolsPending />
  const { found, version } = tools.git
  if (!found) return <Pill>{t('git.git.notFound')}</Pill>
  return (
    <>
      {version && (
        <span className="k-mono k-muted" data-selectable="">
          {version}
        </span>
      )}
      <Pill tone="success">{t('git.git.found')}</Pill>
    </>
  )
}

// i18next fills a value with this, so the sentence can be split where the value goes, to mark it up.
const SLOT = '\uE001'

export function GhTool() {
  const { t } = useTranslation('settings')
  const { useGitStore } = useHostScope()
  const tools = useGitStore((s) => s.tools)
  if (!tools) return <ToolsPending />
  const { gh } = tools
  if (gh.state === 'not-installed') {
    return (
      <a href="https://cli.github.com" target="_blank" rel="noreferrer" className="k-link">
        {t('git.gh.install')}
      </a>
    )
  }
  if (gh.state === 'signed-out') {
    // The row's description says what to do about it.
    if (gh.invalidTokenVariable) {
      return (
        <Pill tone="warning">
          {t('git.gh.invalidToken', { variable: gh.invalidTokenVariable })}
        </Pill>
      )
    }
    return (
      <>
        <code className="k-code">gh auth login</code>
        <CopyAction text="gh auth login" label={t('git.gh.copyCommand')} />
        <Pill tone="warning">{t('git.gh.signedOut')}</Pill>
      </>
    )
  }
  const [before = '', after = ''] = gh.account
    ? t('git.gh.signedInAs', { account: SLOT }).split(SLOT)
    : [t('git.gh.signedIn')]
  return (
    <>
      <span className="k-value" title={gh.version ? `gh ${gh.version}` : undefined}>
        {before}
        {gh.account && <Masked>{gh.account}</Masked>}
        {after}
      </span>
      <Pill tone="success">{t('git.gh.ready')}</Pill>
    </>
  )
}

export function GiteeTool() {
  const { t } = useTranslation('settings')
  const { hostId, useGitStore } = useHostScope()
  const tools = useGitStore((s) => s.tools)
  const [manualMode, setManualMode] = useState(false)
  const [token, setToken] = useState('')
  const [signingIn, setSigningIn] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (!tools) return <ToolsPending />
  const gitee = tools.gitee ?? { state: 'not-configured' as const, account: null }
  const ready = gitee.state === 'ready'
  const busy = signingIn || saving

  const directSignIn = async (switchAccount = false): Promise<void> => {
    if (busy || isWeb) return
    setSigningIn(true)
    setError(null)
    try {
      if (switchAccount) {
        await window.kettu.gitee.signOut().catch(() => {})
      }
      const res = await window.kettu.gitee.signIn()
      if (!res.ok) {
        if (!res.cancelled && res.error) setError(res.error)
        return
      }
      const next = await hostAt(hostId, 'git.setGiteeToken', { token: res.token })
      receiveGitTools(hostId, next)
      setManualMode(false)
      setToken('')
      toast(t('git.gitee.signedInToast', { account: res.login }), undefined, { tone: 'success' })
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setSigningIn(false)
    }
  }

  const save = async (): Promise<void> => {
    const trimmed = token.trim()
    if (!trimmed || busy) return
    setSaving(true)
    setError(null)
    try {
      const next = await hostAt(hostId, 'git.setGiteeToken', { token: trimmed })
      receiveGitTools(hostId, next)
      setToken('')
      setManualMode(false)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  const clear = async (): Promise<void> => {
    if (busy) return
    setSaving(true)
    setError(null)
    try {
      const next = await hostAt(hostId, 'git.clearGiteeToken', undefined)
      if (!isWeb) await window.kettu.gitee.signOut().catch(() => {})
      receiveGitTools(hostId, next)
      setToken('')
      setManualMode(false)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  if (ready && !manualMode) {
    const [before = '', after = ''] = gitee.account
      ? t('git.gitee.signedInAs', { account: SLOT }).split(SLOT)
      : [t('git.gitee.signedIn')]
    return (
      <>
        <ControlError error={error} />
        <span className="k-value">
          {before}
          {gitee.account && <Masked>{gitee.account}</Masked>}
          {after}
        </span>
        <Pill tone="success">{t('git.gitee.ready')}</Pill>
        {!isWeb ? (
          <SetButton loading={signingIn} disabled={busy} onClick={() => void directSignIn(true)}>
            {t('git.gitee.switchAccount')}
          </SetButton>
        ) : (
          <SetButton disabled={busy} onClick={() => setManualMode(true)}>
            {t('git.gitee.change')}
          </SetButton>
        )}
        <SetButton variant="ghost" disabled={busy} onClick={() => void clear()}>
          {t('git.gitee.signOut')}
        </SetButton>
      </>
    )
  }

  if (!isWeb && !manualMode) {
    return (
      <div className="flex flex-wrap items-center justify-end gap-2">
        <ControlError
          error={
            error ?? (gitee.state === 'invalid' ? (gitee.error ?? t('git.gitee.invalid')) : null)
          }
        />
        <SetButton loading={signingIn} disabled={busy} onClick={() => void directSignIn(false)}>
          {signingIn ? t('git.gitee.signingIn') : t('git.gitee.signIn')}
        </SetButton>
        <SetButton variant="ghost" disabled={busy} onClick={() => setManualMode(true)}>
          {t('git.gitee.useToken')}
        </SetButton>
      </div>
    )
  }

  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      <ControlError
        error={
          error ?? (gitee.state === 'invalid' ? (gitee.error ?? t('git.gitee.invalid')) : null)
        }
      />
      <SetInput
        type="password"
        value={token}
        placeholder={t('git.gitee.placeholder')}
        aria-label={t('git.gitee.name')}
        onChange={(e) => setToken(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            void save()
          }
        }}
        className="w-52"
      />
      <SetButton disabled={!token.trim() || busy} onClick={() => void save()}>
        {saving ? t('git.gitee.saving') : t('git.gitee.save')}
      </SetButton>
      {(!isWeb || ready) && (
        <SetButton
          variant="ghost"
          disabled={busy}
          onClick={() => {
            setManualMode(false)
            setToken('')
            setError(null)
          }}
        >
          {t('git.gitee.cancel')}
        </SetButton>
      )}
      <a
        href="https://gitee.com/profile/personal_access_tokens"
        target="_blank"
        rel="noreferrer"
        className="k-link"
      >
        {t('git.gitee.createToken')}
      </a>
    </div>
  )
}

export function BackgroundFetch() {
  const { t } = useTranslation('settings')
  const checked = useSettings().git.backgroundFetch
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={t('git.fetch.name')}
        checked={checked}
        onChange={(v) => apply({ git: { backgroundFetch: v } })}
      />
    </>
  )
}

/** Default workspace policy for new project sessions on this host. */
export function NewSessionWorkspaceChoice() {
  const { t } = useTranslation('settings')
  const value = normalizeNewSessionWorkspace(useSettings().git.newSessionWorkspace)
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSelect
        label={t('git.newSessionWorkspace.name')}
        value={value}
        options={NEW_SESSION_WORKSPACES.map((mode) => ({
          value: mode,
          label: t(`git.newSessionWorkspace.${mode}`),
          hint: t(`git.newSessionWorkspace.${mode}Hint`),
        }))}
        onChange={(v) => apply({ git: { newSessionWorkspace: v } })}
      />
    </>
  )
}

/**
 * Where the host puts new worktrees: next to each project, or a folder chosen on that host, with
 * this computer's folder dialog or, for another host or the web client, the host's path picker.
 */
export function WorktreeLocation() {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const other = useOtherHost(hostId)
  const targetPlatform = useHostPlatform()
  const root = useSettings().git.worktreeRoot
  const [apply, error] = useApply()
  const [pickError, setPickError] = useState<string | null>(null)
  const choose = async () => {
    setPickError(null)
    try {
      let path: string | null
      if (hostId === null && !isWeb) path = await window.kettu.dialogs.openProject()
      else {
        path = await askHostPath({
          purpose: 'worktreeRoot',
          initial: root ?? homeStart(targetPlatform),
          ...(hostId === null
            ? {}
            : { on: { hostId, name: other?.name ?? '', platform: targetPlatform } }),
        })
      }
      if (path) apply({ git: { worktreeRoot: path } })
    } catch (e) {
      setPickError(errorMessage(e))
    }
  }
  return (
    <>
      <ControlError error={error ?? pickError} />
      {root ? (
        <MiddlePath path={root} className="k-value k-mono" />
      ) : (
        <span className="k-value">{t('git.worktreeRoot.nextToProject')}</span>
      )}
      <SetButton onClick={() => void choose()}>{t('git.worktreeRoot.choose')}</SetButton>
      {root && (
        <SetButton variant="ghost" onClick={() => apply({ git: { worktreeRoot: null } })}>
          {t('git.worktreeRoot.reset')}
        </SetButton>
      )}
    </>
  )
}

/** Default consecutive PR AutoFix failure threshold before halting. */
export function AutoFixMaxFailures() {
  const { t } = useTranslation('settings')
  const value = useSettings().git.autoFixMaxFailures
  const [apply, error] = useApply()

  return (
    <>
      <ControlError error={error} />
      <NumberField
        label={t('git.autoFixMaxFailures.name')}
        value={value}
        spec={AUTOFIX_FAILURES_NUMBER_FIELD}
        data-number-field="autofix-max-failures"
        onChange={(next) => {
          if (next !== null) apply({ git: { autoFixMaxFailures: next } })
        }}
      />
    </>
  )
}
