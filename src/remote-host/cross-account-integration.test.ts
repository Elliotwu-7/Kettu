import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { generateKeyPair } from '@shared/remote/noise'
import type { Welcome } from '@shared/remote/protocol'
import { tempFolder } from '../agent-host/testing/temp'
import { ActivityLog } from './activity'
import { CrossAccountAuthorization, publicKeyFingerprint } from './cross-account-authorization'
import { DeviceStore } from './devices'
import { DiscoveryRequests } from './discovery'
import { PairingCodes } from './pairing'
import { RemoteServer } from './server'
import { connectDevice } from './testing/device'
import { memoryPorts, memoryTransports } from './testing/memory'

const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

async function setupCrossAccountHost() {
  const dir = await tempFolder('kettu-cross-account-')
  let now = 1_000_000
  let hostAccount: string | null = 'account-b'
  const logs: string[] = []
  const log = (level: string, message: string) => logs.push(`${level}: ${message}`)
  const devices = await DeviceStore.load(dir, log, () => now)
  const activity = await ActivityLog.load(dir, log, () => now)
  const hostKey = await generateKeyPair()
  const ownerPhoneKey = await generateKeyPair()
  const guestPhoneKey = await generateKeyPair()

  await devices.add({
    publicKey: base64(ownerPhoneKey.publicKey),
    name: 'B-Tablet',
    kind: 'ios',
    platform: 'iPadOS 26.1',
    model: 'iPad Pro',
    account: 'account-b',
  })

  const crossAccount = new CrossAccountAuthorization({
    now: () => now,
    requestTtlMs: 60_000,
    grantTtlMs: 60_000,
    allowedPermissions: ['sessions', 'browser', 'terminal', 'deviceControl', 'remoteDesktop'],
  })
  const pairing = new PairingCodes({
    hostKey: hostKey.publicKey,
    addresses: () => [{ host: '127.0.0.1', port: 47821 }],
    send: () => {},
  })
  const discovery = new DiscoveryRequests({ send: () => {} })
  const forwarded: { id: number; method: string }[] = []

  const server = new RemoteServer({
    staticKey: hostKey,
    devices,
    activity,
    pairing,
    discovery,
    crossAccount,
    account: () => hostAccount,
    host: { name: 'B-Desk', platform: process.platform, version: '0.0.0-test' },
    uploads: path.join(dir, 'remote', 'uploads'),
    openAgentPort: async () => {
      const [remoteEnd, agentEnd] = memoryPorts()
      agentEnd.onMessage((raw) => {
        const msg = raw as { type?: string; id?: number; method?: string }
        if (
          msg.type === 'request' &&
          typeof msg.id === 'number' &&
          typeof msg.method === 'string'
        ) {
          forwarded.push({ id: msg.id, method: msg.method })
          agentEnd.send({ type: 'response', id: msg.id, result: { ok: true } })
        }
      })
      return remoteEnd
    },
    terminal: true,
    changed: () => {},
    log,
    now: () => now,
  })
  cleanups.push(() => server.stop('stopping'))

  return {
    server,
    devices,
    crossAccount,
    hostKey,
    ownerPhoneKey,
    guestPhoneKey,
    forwarded,
    setAccount: (next: string | null) => {
      hostAccount = next
      server.accountChanged()
    },
    advance: (ms: number) => {
      now += ms
    },
  }
}

describe('跨账号授权生产路径集成验证', () => {
  it('严格校验验证码、允许主人收紧权限并区分过期与撤销', () => {
    let now = 10_000
    const auth = new CrossAccountAuthorization({
      now: () => now,
      requestTtlMs: 30_000,
      grantTtlMs: 30_000,
      allowedPermissions: ['sessions', 'browser', 'terminal'],
    })

    // Host allowedPermissions cap rejects remoteDesktop at creation time.
    expect(
      auth.createRequest({
        requester: {
          accountId: 'account-a',
          clientId: 'a-phone',
          deviceName: 'A-Phone',
          platform: 'iOS',
          publicKeyFingerprint: 'fp-a1',
        },
        ownerAccountId: 'account-b',
        targetDeviceId: 'b-desk',
        permissions: ['sessions', 'remoteDesktop'],
      }),
    ).toBeNull()

    const req = auth.createRequest({
      requester: {
        accountId: 'account-a',
        clientId: 'a-phone',
        deviceName: 'A-Phone',
        platform: 'iOS',
        publicKeyFingerprint: 'fp-a1',
      },
      ownerAccountId: 'account-b',
      targetDeviceId: 'b-desk',
      permissions: ['sessions', 'browser', 'terminal'],
    })!

    // Missing or wrong verification code is refused.
    expect(auth.approve(req.id, 'account-b', undefined)).toBeNull()
    expect(auth.approve(req.id, 'account-b', '999999')).toBeNull()
    // Escalating outside requested permissions is refused.
    expect(auth.approve(req.id, 'account-b', req.verificationCode, ['remoteDesktop'])).toBeNull()

    // Owner narrows granted permissions to subset ['sessions'].
    const grant = auth.approve(req.id, 'account-b', req.verificationCode, ['sessions'])!
    expect(grant.permissions).toEqual(['sessions'])

    // Expiry returns 'expired', never 'revoked'.
    now += 31_000
    const expiredAttempt = auth.connect({
      token: grant.token,
      accountId: 'account-a',
      clientId: 'a-phone',
      publicKeyFingerprint: 'fp-a1',
    })
    expect(expiredAttempt).toEqual({ ok: false, code: 'expired' })
  })

  it('在真实 RemoteServer 握手中执行授权、权限拦截、防重放、撤销即断与账号切换收紧', async () => {
    const h = await setupCrossAccountHost()
    const guestPubBase64 = base64(h.guestPhoneKey.publicKey)
    const guestFp = publicKeyFingerprint(guestPubBase64)

    // 1. Unauthorized other-account hello is turned away without creating any device.
    {
      const [deviceEnd, hostEnd] = memoryTransports()
      h.server.accept(hostEnd)
      const unauth = await connectDevice({
        transport: deviceEnd,
        hostKey: h.hostKey.publicKey,
        key: h.ownerPhoneKey,
        hello: { account: 'account-a' },
      })
      expect(await unauth.closing).toEqual({ type: 'closing', reason: 'other_account' })
      expect(h.devices.list().some((d) => d.publicKey === guestPubBase64)).toBe(false)
    }

    // 2. Owner creates and approves request with narrowed ['sessions', 'browser'] permissions.
    const req = h.crossAccount.createRequest({
      requester: {
        accountId: 'account-a',
        clientId: 'a-phone',
        deviceName: 'A-Phone',
        platform: 'iOS',
        publicKeyFingerprint: guestFp,
      },
      ownerAccountId: 'account-b',
      targetDeviceId: 'b-desk',
      permissions: ['sessions', 'browser', 'terminal'],
    })!
    const grant = h.crossAccount.approve(req.id, 'account-b', req.verificationCode, [
      'sessions',
      'browser',
    ])!

    // 3. Forged fingerprint in hello.authorization is rejected and does not consume the grant.
    {
      const [deviceEnd, hostEnd] = memoryTransports()
      h.server.accept(hostEnd)
      const forged = await connectDevice({
        transport: deviceEnd,
        hostKey: h.hostKey.publicKey,
        key: h.guestPhoneKey,
        hello: {
          account: 'account-a',
          device: { name: 'A-Phone', model: 'iPhone 17' },
          authorization: {
            token: grant.token,
            clientId: 'a-phone',
            publicKeyFingerprint: 'forged-fp',
          },
        },
      })
      expect(await forged.closing).toEqual({ type: 'closing', reason: 'other_account' })
    }

    // 4. Legitimate cross-account device connects over Noise IK and gets scoped permissions.
    const [guestEnd, hostEnd] = memoryTransports()
    h.server.accept(hostEnd)
    const guest = await connectDevice({
      transport: guestEnd,
      hostKey: h.hostKey.publicKey,
      key: h.guestPhoneKey,
      hello: {
        account: 'account-a',
        device: { name: 'A-Phone', model: 'iPhone 17' },
        authorization: {
          token: grant.token,
          clientId: 'a-phone',
          publicKeyFingerprint: guestFp,
        },
      },
    })
    const welcome = (await guest.first) as Welcome
    expect(welcome.type).toBe('welcome')
    expect(welcome.terminal).toBe(false)

    // Allowed: sessions + browser.
    await expect(guest.port.request('sessions.list' as never, undefined as never)).resolves.toEqual(
      { ok: true },
    )
    await expect(guest.port.request('browser.list' as never, undefined as never)).resolves.toEqual({
      ok: true,
    })

    // Denied with permission_denied: terminal, deviceControl, remoteDesktop.
    await expect(
      guest.port.request('terminals.list' as never, undefined as never),
    ).rejects.toMatchObject({
      code: 'permission_denied',
    })
    await expect(
      guest.port.request('devices.list' as never, undefined as never),
    ).rejects.toMatchObject({
      code: 'permission_denied',
    })
    await expect(
      guest.port.request('remoteDesktop.getStatus' as never, undefined as never),
    ).rejects.toMatchObject({
      code: 'permission_denied',
    })

    // 5. Replaying the single-use grant token is rejected while existing connection stays alive.
    {
      const [replayEnd, replayHostEnd] = memoryTransports()
      h.server.accept(replayHostEnd)
      const replay = await connectDevice({
        transport: replayEnd,
        hostKey: h.hostKey.publicKey,
        key: h.guestPhoneKey,
        hello: {
          account: 'account-a',
          authorization: {
            token: grant.token,
            clientId: 'a-phone',
            publicKeyFingerprint: guestFp,
          },
        },
      })
      expect(await replay.closing).toEqual({ type: 'closing', reason: 'other_account' })
    }
    await expect(guest.port.request('sessions.list' as never, undefined as never)).resolves.toEqual(
      { ok: true },
    )

    // 6. Owner revokes grant -> immediate disconnect with 'removed' and reconnect is blocked.
    expect(h.server.revokeCrossAccount(grant.id)).toBe(true)
    expect(await guest.closing).toEqual({ type: 'closing', reason: 'removed' })

    const [reconnectEnd, reconnectHostEnd] = memoryTransports()
    h.server.accept(reconnectHostEnd)
    const reconnect = await connectDevice({
      transport: reconnectEnd,
      hostKey: h.hostKey.publicKey,
      key: h.guestPhoneKey,
      hello: {
        account: 'account-a',
        authorization: {
          token: grant.token,
          clientId: 'a-phone',
          publicKeyFingerprint: guestFp,
        },
      },
    })
    expect(await reconnect.closing).toEqual({ type: 'closing', reason: 'removed' })
  })

  it('主机登出或切换账号时立即收紧并断开活跃跨账号会话', async () => {
    const h = await setupCrossAccountHost()
    const guestFp = publicKeyFingerprint(base64(h.guestPhoneKey.publicKey))
    const req = h.crossAccount.createRequest({
      requester: {
        accountId: 'account-a',
        clientId: 'a-phone',
        deviceName: 'A-Phone',
        platform: 'iOS',
        publicKeyFingerprint: guestFp,
      },
      ownerAccountId: 'account-b',
      targetDeviceId: 'b-desk',
      permissions: ['sessions'],
    })!
    const grant = h.crossAccount.approve(req.id, 'account-b', req.verificationCode)!
    const [guestEnd, hostEnd] = memoryTransports()
    h.server.accept(hostEnd)
    const guest = await connectDevice({
      transport: guestEnd,
      hostKey: h.hostKey.publicKey,
      key: h.guestPhoneKey,
      hello: {
        account: 'account-a',
        device: { name: 'A-Phone', model: 'iPhone 17' },
        authorization: {
          token: grant.token,
          clientId: 'a-phone',
          publicKeyFingerprint: guestFp,
        },
      },
    })
    const welcome = (await guest.first) as Welcome
    expect(welcome.type).toBe('welcome')

    h.setAccount(null)
    expect(await guest.closing).toEqual({ type: 'closing', reason: 'other_account' })
  })
})
