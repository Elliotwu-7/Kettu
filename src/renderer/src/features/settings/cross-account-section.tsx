import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type {
  CrossAccountGrantView,
  CrossAccountPermissionName,
  CrossAccountRequestView,
} from '@shared/remote/status'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { DangerButton, Pill, SetButton } from './controls'

const PERMISSION_KEYS = {
  sessions: 'remote.crossAccount.permissions.sessions',
  browser: 'remote.crossAccount.permissions.browser',
  terminal: 'remote.crossAccount.permissions.terminal',
  deviceControl: 'remote.crossAccount.permissions.deviceControl',
  remoteDesktop: 'remote.crossAccount.permissions.remoteDesktop',
} as const satisfies Readonly<Record<CrossAccountPermissionName, string>>

function formatTimestamp(ts: number): string {
  return new Date(ts).toLocaleString()
}

/** Displays a pending cross-account authorization request with per-permission review and code confirmation. */
export function CrossAccountRequestRow({ request }: { request: CrossAccountRequestView }) {
  const { api } = useHostScope()
  const { t } = useTranslation('settings')
  const [selected, setSelected] = useState<CrossAccountPermissionName[]>(request.permissions)
  const [busy, setBusy] = useState(false)

  const togglePermission = (permission: CrossAccountPermissionName): void => {
    setSelected((prev) =>
      prev.includes(permission)
        ? prev.filter((item) => item !== permission)
        : [...prev, permission],
    )
  }

  const handleApprove = async (): Promise<void> => {
    if (selected.length === 0 || !api.remote.approveCrossAccount) return
    setBusy(true)
    try {
      const result = await api.remote.approveCrossAccount(
        request.id,
        request.verificationCode,
        selected,
      )
      if (!result.ok) {
        toast(t('remote.crossAccount.expiredOrInvalid'))
      } else if (result.token) {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(result.token).catch(() => {})
        }
        toast(t('remote.crossAccount.approvedDelivered', { device: request.requester.deviceName }))
      }
    } catch (e) {
      toast(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  const handleReject = async (): Promise<void> => {
    if (!api.remote.rejectCrossAccount) return
    setBusy(true)
    try {
      await api.remote.rejectCrossAccount(request.id)
    } catch (e) {
      toast(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="ui-sg-row" data-cross-account-request={request.id}>
      <span className="ui-sg-label">
        <b>
          {t('remote.crossAccount.requestTitle', {
            device: request.requester.deviceName,
            account: request.requester.accountId,
          })}
        </b>
        <small>
          {t('remote.crossAccount.requestMeta', {
            clientId: request.requester.clientId,
            platform: request.requester.platform,
            fingerprint: request.requester.publicKeyFingerprint,
            code: request.verificationCode,
            createdAt: formatTimestamp(request.createdAt),
            expiresAt: formatTimestamp(request.expiresAt),
          })}
        </small>
        <small>{t('remote.crossAccount.encryptedPath')}</small>
        <span className="mt-1 flex flex-wrap gap-2">
          {request.permissions.map((permission) => (
            <label key={permission} className="inline-flex items-center gap-1 text-xs">
              <input
                type="checkbox"
                checked={selected.includes(permission)}
                disabled={busy}
                onChange={() => togglePermission(permission)}
              />
              <span>{t(PERMISSION_KEYS[permission])}</span>
            </label>
          ))}
        </span>
      </span>
      <span className="ui-sg-control flex items-center gap-2">
        <SetButton size="sm" variant="ghost" disabled={busy} onClick={() => void handleReject()}>
          {t('remote.crossAccount.reject')}
        </SetButton>
        <SetButton
          size="sm"
          variant="primary"
          disabled={busy || selected.length === 0}
          onClick={() => void handleApprove()}
        >
          {t('remote.crossAccount.approve')}
        </SetButton>
      </span>
    </div>
  )
}

/** Displays an active cross-account authorization grant with scoped permissions and immediate revocation. */
export function CrossAccountGrantRow({ grant }: { grant: CrossAccountGrantView }) {
  const { api } = useHostScope()
  const { t } = useTranslation('settings')
  const [busy, setBusy] = useState(false)

  const handleRevoke = async (): Promise<void> => {
    if (!api.remote.revokeCrossAccount) return
    setBusy(true)
    try {
      await api.remote.revokeCrossAccount(grant.id)
    } catch (e) {
      toast(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="ui-sg-row" data-cross-account-grant={grant.id}>
      <span className="ui-sg-label">
        <b>
          {t('remote.crossAccount.grantTitle', {
            device: grant.requester.deviceName,
            account: grant.requester.accountId,
          })}
        </b>
        <small>
          {t('remote.crossAccount.grantMeta', {
            clientId: grant.requester.clientId,
            fingerprint: grant.requester.publicKeyFingerprint,
            issuedAt: formatTimestamp(grant.issuedAt),
            expiresAt: formatTimestamp(grant.expiresAt),
          })}
        </small>
        <span className="mt-1 flex flex-wrap gap-1">
          {grant.permissions.map((permission) => (
            <Pill key={permission}>{t(PERMISSION_KEYS[permission])}</Pill>
          ))}
        </span>
      </span>
      <span className="ui-sg-control">
        <DangerButton busy={busy} onClick={() => void handleRevoke()}>
          {t('remote.crossAccount.revoke')}
        </DangerButton>
      </span>
    </div>
  )
}
