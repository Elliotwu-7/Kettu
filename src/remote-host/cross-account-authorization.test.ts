import { describe, expect, it } from 'vitest'
import { runCrossAccountScenario } from './cross-account-authorization'

describe('跨账号设备授权直连契约', () => {
  it('F1-T01 授权请求显示完整对象和权限', () => {
    expect(runCrossAccountScenario('F1-T01')).toMatchObject({
      status: 'pending',
      requester: {
        accountId: 'account-a',
        clientId: 'a-phone',
        deviceName: 'A-Phone',
        platform: 'iOS',
        publicKeyFingerprint: 'fp-k1',
      },
      targetDevice: 'b-desk',
      permissions: ['sessions', 'browser'],
      path: 'encrypted-direct-or-relay',
      waitingForOwner: true,
    })
  })

  it('F1-T02 主人批准和验证码匹配后建立跨账号连接', () => {
    expect(runCrossAccountScenario('F1-T02')).toMatchObject({
      status: 'connected',
      accountId: 'account-a',
      clientId: 'a-phone',
      deviceRecord: { account: 'account-a', clientId: 'a-phone' },
      encrypted: true,
      credentialForwarded: false,
    })
  })

  it('F1-T03 授权权限在实际调用中生效', () => {
    expect(runCrossAccountScenario('F1-T03')).toMatchObject({
      calls: {
        sessions: { ok: true },
        browser: { ok: true },
        terminal: { ok: false, code: 'permission_denied' },
        deviceControl: { ok: false, code: 'permission_denied' },
        remoteDesktop: { ok: false, code: 'permission_denied' },
      },
    })
  })

  it('F1-T04 主人拒绝请求', () => {
    expect(runCrossAccountScenario('F1-T04')).toMatchObject({
      status: 'rejected',
      closeReason: 'rejected',
      deviceRecordCreated: false,
      retry: { status: 'ended', notification: false },
    })
  })

  it('F1-T05 请求者取消', () => {
    expect(runCrossAccountScenario('F1-T05')).toMatchObject({
      status: 'cancelled',
      ownerCardVisible: false,
      handshakeClosed: true,
      deviceRecordCreated: false,
      approveAfterCancel: 'ended',
    })
  })

  it('F1-T06 请求超时', () => {
    expect(runCrossAccountScenario('F1-T06')).toMatchObject({
      status: 'expired',
      closeReason: 'expired',
      deviceRecordCreated: false,
      oldIdentifiers: ['expired', 'expired', 'expired'],
      newRequestIdentifiersUnique: true,
    })
  })

  it('F1-T07 批准后的授权凭证过期', () => {
    expect(runCrossAccountScenario('F1-T07')).toMatchObject({
      status: 'expired',
      redeemed: false,
      deviceRecordCreated: false,
      controlSessions: 0,
      dataSessions: 0,
      credentialReusable: false,
    })
  })

  it('F1-T08 授权凭证重放', () => {
    expect(runCrossAccountScenario('F1-T08')).toMatchObject({
      replay: { status: 'rejected', code: 'replayed' },
      newDeviceBinding: false,
      originalConnection: 'unchanged',
      authorizationMutated: false,
    })
  })

  it('F1-T09 授权对象篡改或身份不匹配', () => {
    expect(runCrossAccountScenario('F1-T09')).toMatchObject({
      tamperedFields: ['accountId', 'clientId', 'publicKey', 'targetDeviceId', 'permissions'],
      allRejected: true,
      validationFailureLogged: true,
      fallbackToSameAccountPairing: false,
      partialRecordCreated: false,
    })
  })

  it('F1-T10 两个账号同时在线', () => {
    expect(runCrossAccountScenario('F1-T10')).toMatchObject({
      devices: {
        'b-tablet': { account: 'account-b', online: true },
        'a-phone': { account: 'account-a', online: true },
      },
      sameAccountDiscoveryUnchanged: true,
      identityLeaked: false,
    })
  })

  it('F1-T11 主人撤销时立即断开控制面和数据面', () => {
    expect(runCrossAccountScenario('F1-T11')).toMatchObject({
      removedBeforeClose: true,
      controlSessions: 0,
      dataSessions: 0,
      revokedCloseReason: 'revoked',
      activity: {
        includesSessionContent: false,
        includesCommands: false,
        includesAddresses: false,
      },
    })
  })

  it('F1-T12 撤销后禁止重连', () => {
    expect(runCrossAccountScenario('F1-T12')).toMatchObject({
      attempts: {
        originalKey: 'revoked',
        resumeToken: 'revoked',
        oldCredential: 'revoked',
        rediscovery: 'revoked',
      },
      newAuthorizationCreated: false,
      reauthorizedFromOwnerOnly: true,
    })
  })

  it('F1-T13 主机账号切换和重置收紧授权', () => {
    expect(runCrossAccountScenario('F1-T13')).toMatchObject({
      logout: { authorization: 'closed', sessions: 'closed' },
      accountSwitch: { authorization: 'closed', oldContextUsable: false },
      reset: { devicesCleared: true, pendingRequestsCleared: true },
      reloginRequiresApproval: true,
    })
  })

  it('F1-T14 同账号配对回归', () => {
    expect(runCrossAccountScenario('F1-T14')).toMatchObject({
      flow: 'via-account',
      sixDigitCode: true,
      activityRecorded: true,
      crossAccountPrompt: false,
      legacyRetrySemantics: 'unchanged',
    })
  })

  it('F1-T15 未获授权的异账号连接保持拒绝', () => {
    expect(runCrossAccountScenario('F1-T15')).toMatchObject({
      closeReason: 'other_account',
      requestCreated: false,
      retryCountIncremented: false,
      hostExistenceLeaked: false,
      uiState: 'owner_authorization_required',
    })
  })
})
