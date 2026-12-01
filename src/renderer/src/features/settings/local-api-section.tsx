// Settings > General > Local Control API: opt-in 127.0.0.1 loopback HTTP control surface for
// trusted same-user tools, LAN/IM bridges, personal assistants, and companion editors.

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { LocalApiMaxMode, LocalApiStatus } from '@shared/agent-host'
import { LOCAL_API_MAX_MODES } from '@shared/local-api'
import { Input } from '@renderer/components/ui/input'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { ControlError, Pill, Segmented, SetButton, SettingSwitch } from './controls'
import { BlockLine } from './rows'

const MASK = '•'.repeat(24)

export function LocalApiBlock({ text }: { text: ReactNode }) {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const [status, setStatus] = useState<LocalApiStatus | null>(null)
  const [portInput, setPortInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [rotating, setRotating] = useState(false)
  const [showToken, setShowToken] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const sync = useCallback((next: LocalApiStatus) => {
    setStatus(next)
    setPortInput(next.config.port === null ? '' : String(next.config.port))
    setError(next.error)
  }, [])

  useEffect(() => {
    let cancelled = false
    hostAt(hostId, 'localApi.status', {})
      .then((data) => {
        if (!cancelled) sync(data)
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err))
      })
    return () => {
      cancelled = true
    }
  }, [hostId, sync])

  const update = async (patch: {
    enabled?: boolean
    port?: number | null
    maxMode?: LocalApiMaxMode
    allowSendToUserSessions?: boolean
  }): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const next = await hostAt(hostId, 'localApi.save', patch)
      sync(next)
      toast(t('localApi.saved'))
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const savePort = async (): Promise<void> => {
    const trimmed = portInput.trim()
    if (trimmed === '') {
      await update({ port: null })
      return
    }
    const parsed = Number(trimmed)
    if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
      setError(t('localApi.invalidPort'))
      return
    }
    await update({ port: parsed })
  }

  const rotateToken = async (): Promise<void> => {
    setRotating(true)
    setError(null)
    try {
      const next = await hostAt(hostId, 'localApi.rotateToken', {})
      sync(next)
      toast(t('localApi.tokenRotated'))
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setRotating(false)
    }
  }

  const copyText = (value: string, label: string): void => {
    void navigator.clipboard
      .writeText(value)
      .then(() => toast(label))
      .catch(() => {})
  }

  const enabled = status?.config.enabled ?? false
  const maxMode = status?.config.maxMode ?? 'auto'
  const allowUserSend = status?.config.allowSendToUserSessions ?? false

  return (
    <div className="space-y-3">
      <BlockLine text={text}>
        <div className="flex items-center gap-2">
          {status?.running && status.port ? (
            <Pill tone="success">{t('localApi.runningBadge', { port: status.port })}</Pill>
          ) : (
            <Pill>{t('localApi.stoppedBadge')}</Pill>
          )}
          <SettingSwitch
            label={t('general.localApi.name')}
            checked={enabled}
            disabled={busy || status === null}
            onChange={(checked) => void update({ enabled: checked })}
          />
        </div>
      </BlockLine>

      <ControlError error={error} wrap />

      {status && (
        <div className="space-y-3 border-t border-(--shell-hairline) pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-(--shell-ink)">
                {t('localApi.maxMode.label')}
              </div>
              <div className="text-[12px] text-(--shell-muted)">
                {t(`localApi.maxMode.desc.${maxMode}`)}
              </div>
            </div>
            <Segmented
              label={t('localApi.maxMode.label')}
              size="sm"
              value={maxMode}
              disabled={busy}
              options={LOCAL_API_MAX_MODES.map((mode) => ({
                value: mode,
                label: t(`localApi.maxMode.option.${mode}`),
              }))}
              onChange={(nextMode) => void update({ maxMode: nextMode })}
            />
          </div>

          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-(--shell-ink)">
                {t('localApi.allowUserSend.label')}
              </div>
              <div className="text-[12px] text-(--shell-muted)">
                {t('localApi.allowUserSend.description')}
              </div>
            </div>
            <SettingSwitch
              label={t('localApi.allowUserSend.label')}
              checked={allowUserSend}
              disabled={busy}
              onChange={(checked) => void update({ allowSendToUserSessions: checked })}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-(--shell-ink)">
                {t('localApi.port.label')}
              </div>
              <div className="text-[12px] text-(--shell-muted)">
                {t('localApi.port.description')}
              </div>
            </div>
            <div className="flex items-center gap-1.5">
              <Input
                value={portInput}
                onChange={(e) => setPortInput(e.target.value)}
                placeholder={t('localApi.port.placeholder')}
                className="h-7 w-28 font-mono text-[12px]"
                disabled={busy}
              />
              <SetButton disabled={busy} onClick={() => void savePort()}>
                {t('localApi.port.apply')}
              </SetButton>
            </div>
          </div>

          {status.running && status.url && status.token && (
            <div className="space-y-2 rounded-lg bg-(--shell-chip) p-3 text-[12px]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-(--shell-muted)">{t('localApi.endpoint')}</span>
                <div className="flex items-center gap-1.5">
                  <code className="font-mono text-(--shell-ink)">{status.url}</code>
                  <SetButton onClick={() => copyText(status.url!, t('localApi.copied'))}>
                    {t('localApi.copy')}
                  </SetButton>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-(--shell-muted)">{t('localApi.connectFile')}</span>
                <div className="flex items-center gap-1.5">
                  <code className="max-w-[260px] truncate font-mono text-(--shell-ink)">
                    {status.connectFile}
                  </code>
                  <SetButton onClick={() => copyText(status.connectFile, t('localApi.copied'))}>
                    {t('localApi.copy')}
                  </SetButton>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-(--shell-muted)">{t('localApi.token')}</span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <code className="max-w-[200px] truncate font-mono text-(--shell-ink)">
                    {showToken ? status.token : MASK}
                  </code>
                  <SetButton onClick={() => setShowToken((v) => !v)}>
                    {showToken ? t('localApi.hide') : t('localApi.show')}
                  </SetButton>
                  <SetButton onClick={() => copyText(status.token!, t('localApi.copied'))}>
                    {t('localApi.copy')}
                  </SetButton>
                  <SetButton disabled={rotating} onClick={() => void rotateToken()}>
                    {t('localApi.rotate')}
                  </SetButton>
                </div>
              </div>

              <div className="flex justify-end pt-1">
                <SetButton
                  onClick={() =>
                    copyText(
                      `curl -H "Authorization: Bearer ${status.token}" ${status.url}/health`,
                      t('localApi.copiedCurl'),
                    )
                  }
                >
                  {t('localApi.copyCurl')}
                </SetButton>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
