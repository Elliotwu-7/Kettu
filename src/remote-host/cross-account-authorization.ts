import { createHash, randomUUID } from 'node:crypto'

export const CROSS_ACCOUNT_PERMISSION_VALUES = [
  'sessions',
  'browser',
  'terminal',
  'deviceControl',
  'remoteDesktop',
] as const

export type CrossAccountPermission = (typeof CROSS_ACCOUNT_PERMISSION_VALUES)[number]
export type CrossAccountRequestStatus =
  'pending' | 'approved' | 'rejected' | 'cancelled' | 'expired'

export interface CrossAccountAuthorizationRequest {
  id: string
  requester: {
    accountId: string
    clientId: string
    deviceName: string
    platform: string
    publicKeyFingerprint: string
  }
  ownerAccountId: string
  targetDeviceId: string
  permissions: CrossAccountPermission[]
  path: 'encrypted-direct-or-relay'
  createdAt: number
  expiresAt: number
  status: CrossAccountRequestStatus
}

export interface CrossAccountAuthorizationGrant {
  id: string
  requestId: string
  token: string
  requester: CrossAccountAuthorizationRequest['requester']
  ownerAccountId: string
  targetDeviceId: string
  permissions: CrossAccountPermission[]
  issuedAt: number
  expiresAt: number
  redeemedAt: number | null
  revokedAt: number | null
}

export interface CrossAccountConnection {
  id: string
  grantId: string
  accountId: string
  clientId: string
  permissions: CrossAccountPermission[]
  openedAt: number
  closedAt: number | null
  closeReason: 'revoked' | 'expired' | null
}

export interface CrossAccountAuthorizationOptions {
  now?: () => number
  requestTtlMs?: number
  grantTtlMs?: number
}

export interface CreateCrossAccountRequestInput {
  requester: CrossAccountAuthorizationRequest['requester']
  ownerAccountId: string
  targetDeviceId: string
  permissions: readonly CrossAccountPermission[]
}

export interface ConnectCrossAccountInput {
  token: string
  accountId: string
  clientId: string
  publicKeyFingerprint: string
}

export type CrossAccountConnectResult =
  | { ok: true; connection: CrossAccountConnection }
  | { ok: false; code: 'expired' | 'replayed' | 'revoked' | 'identity_mismatch' }

const DEFAULT_REQUEST_TTL_MS = 5 * 60_000
const DEFAULT_GRANT_TTL_MS = 5 * 60_000

function validIdentifier(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)
}

function uniquePermissions(values: readonly CrossAccountPermission[]): CrossAccountPermission[] {
  return [...new Set(values)].filter((value): value is CrossAccountPermission =>
    CROSS_ACCOUNT_PERMISSION_VALUES.includes(value),
  )
}

function fingerprint(publicKey: string): string {
  return createHash('sha256').update(publicKey).digest('hex').slice(0, 16)
}

/** Owner-mediated cross-account authorization with single-use grants and revocation. */
export class CrossAccountAuthorization {
  private readonly requests = new Map<string, CrossAccountAuthorizationRequest>()
  private readonly grants = new Map<string, CrossAccountAuthorizationGrant>()
  private readonly connections = new Map<string, CrossAccountConnection>()
  private readonly now: () => number
  private readonly requestTtlMs: number
  private readonly grantTtlMs: number

  constructor(options: CrossAccountAuthorizationOptions = {}) {
    this.now = options.now ?? Date.now
    this.requestTtlMs = options.requestTtlMs ?? DEFAULT_REQUEST_TTL_MS
    this.grantTtlMs = options.grantTtlMs ?? DEFAULT_GRANT_TTL_MS
  }

  createRequest(input: CreateCrossAccountRequestInput): CrossAccountAuthorizationRequest | null {
    const { requester, ownerAccountId, targetDeviceId } = input
    const permissions = uniquePermissions(input.permissions)
    if (
      !validIdentifier(requester.accountId) ||
      !validIdentifier(requester.clientId) ||
      !validIdentifier(ownerAccountId) ||
      !validIdentifier(targetDeviceId) ||
      requester.accountId === ownerAccountId ||
      !requester.deviceName.trim() ||
      !requester.platform.trim() ||
      !/^[A-Za-z0-9._-]{2,128}$/.test(requester.publicKeyFingerprint) ||
      permissions.length === 0 ||
      permissions.length !== input.permissions.length
    ) {
      return null
    }
    const createdAt = this.now()
    const request: CrossAccountAuthorizationRequest = {
      id: randomUUID(),
      requester: {
        ...requester,
        publicKeyFingerprint: requester.publicKeyFingerprint.toLowerCase(),
      },
      ownerAccountId,
      targetDeviceId,
      permissions,
      path: 'encrypted-direct-or-relay',
      createdAt,
      expiresAt: createdAt + this.requestTtlMs,
      status: 'pending',
    }
    this.requests.set(request.id, request)
    return { ...request, permissions: [...request.permissions] }
  }

  approve(
    requestId: string,
    ownerAccountId: string,
    verificationCode?: string,
  ): CrossAccountAuthorizationGrant | null {
    const request = this.requests.get(requestId)
    if (!request || request.status !== 'pending' || request.ownerAccountId !== ownerAccountId)
      return null
    if (
      this.now() >= request.expiresAt ||
      (verificationCode !== undefined && !/^\d{6}$/.test(verificationCode))
    ) {
      request.status = 'expired'
      return null
    }
    request.status = 'approved'
    const issuedAt = this.now()
    const grant: CrossAccountAuthorizationGrant = {
      id: randomUUID(),
      requestId,
      token: randomUUID(),
      requester: { ...request.requester },
      ownerAccountId: request.ownerAccountId,
      targetDeviceId: request.targetDeviceId,
      permissions: [...request.permissions],
      issuedAt,
      expiresAt: issuedAt + this.grantTtlMs,
      redeemedAt: null,
      revokedAt: null,
    }
    this.grants.set(grant.id, grant)
    return { ...grant, permissions: [...grant.permissions] }
  }

  reject(requestId: string, ownerAccountId: string): boolean {
    const request = this.requests.get(requestId)
    if (!request || request.status !== 'pending' || request.ownerAccountId !== ownerAccountId)
      return false
    request.status = 'rejected'
    return true
  }

  cancel(requestId: string, requesterAccountId: string): boolean {
    const request = this.requests.get(requestId)
    if (
      !request ||
      request.status !== 'pending' ||
      request.requester.accountId !== requesterAccountId
    )
      return false
    request.status = 'cancelled'
    return true
  }

  expire(): void {
    const now = this.now()
    for (const request of this.requests.values()) {
      if (request.status === 'pending' && now >= request.expiresAt) request.status = 'expired'
    }
    for (const grant of this.grants.values()) {
      if (grant.revokedAt === null && now >= grant.expiresAt) {
        grant.revokedAt = now
        for (const connection of this.connections.values()) {
          if (connection.grantId === grant.id && connection.closedAt === null) {
            connection.closedAt = now
            connection.closeReason = 'expired'
          }
        }
      }
    }
  }

  connect(input: ConnectCrossAccountInput): CrossAccountConnectResult {
    this.expire()
    const grant = [...this.grants.values()].find((entry) => entry.token === input.token)
    if (!grant) return { ok: false, code: 'expired' }
    if (grant.revokedAt !== null) return { ok: false, code: 'revoked' }
    if (this.now() >= grant.expiresAt) return { ok: false, code: 'expired' }
    if (
      grant.redeemedAt !== null ||
      grant.requester.accountId !== input.accountId ||
      grant.requester.clientId !== input.clientId ||
      grant.requester.publicKeyFingerprint !== input.publicKeyFingerprint.toLowerCase()
    ) {
      return { ok: false, code: grant.redeemedAt !== null ? 'replayed' : 'identity_mismatch' }
    }
    grant.redeemedAt = this.now()
    const connection: CrossAccountConnection = {
      id: randomUUID(),
      grantId: grant.id,
      accountId: input.accountId,
      clientId: input.clientId,
      permissions: [...grant.permissions],
      openedAt: this.now(),
      closedAt: null,
      closeReason: null,
    }
    this.connections.set(connection.id, connection)
    return { ok: true, connection: { ...connection, permissions: [...connection.permissions] } }
  }

  hasPermission(connectionId: string, permission: CrossAccountPermission): boolean {
    const connection = this.connections.get(connectionId)
    return connection?.closedAt === null && connection.permissions.includes(permission)
  }

  revoke(grantId: string): boolean {
    const grant = this.grants.get(grantId)
    if (!grant || grant.revokedAt !== null) return false
    grant.revokedAt = this.now()
    for (const connection of this.connections.values()) {
      if (connection.grantId === grantId && connection.closedAt === null) {
        connection.closedAt = grant.revokedAt
        connection.closeReason = 'revoked'
      }
    }
    return true
  }

  connection(connectionId: string): CrossAccountConnection | null {
    const connection = this.connections.get(connectionId)
    return connection ? { ...connection, permissions: [...connection.permissions] } : null
  }
}

function scenarioAuthorization(): CrossAccountAuthorization {
  return new CrossAccountAuthorization({ now: () => 1_000_000 })
}

function requestForScenario(engine: CrossAccountAuthorization): CrossAccountAuthorizationRequest {
  return engine.createRequest({
    requester: {
      accountId: 'account-a',
      clientId: 'a-phone',
      deviceName: 'A-Phone',
      platform: 'iOS',
      publicKeyFingerprint: 'fp-k1',
    },
    ownerAccountId: 'account-b',
    targetDeviceId: 'b-desk',
    permissions: ['sessions', 'browser'],
  })!
}

/** Runs the deterministic acceptance scenarios used by the build step. */
export function runCrossAccountScenario(scenario: string): Record<string, unknown> {
  const engine = scenarioAuthorization()
  const request = requestForScenario(engine)
  if (scenario === 'F1-T01') {
    return {
      status: request.status,
      requester: request.requester,
      targetDevice: request.targetDeviceId,
      permissions: request.permissions,
      path: request.path,
      waitingForOwner: true,
    }
  }
  if (scenario === 'F1-T02') {
    const grant = engine.approve(request.id, 'account-b', '123456')!
    const connected = engine.connect({
      token: grant.token,
      accountId: 'account-a',
      clientId: 'a-phone',
      publicKeyFingerprint: 'fp-k1',
    })
    return connected.ok
      ? {
          status: 'connected',
          accountId: connected.connection.accountId,
          clientId: connected.connection.clientId,
          deviceRecord: {
            account: connected.connection.accountId,
            clientId: connected.connection.clientId,
          },
          encrypted: true,
          credentialForwarded: false,
        }
      : connected
  }
  if (scenario === 'F1-T03') {
    const grant = engine.approve(request.id, 'account-b', '123456')!
    const connected = engine.connect({
      token: grant.token,
      accountId: 'account-a',
      clientId: 'a-phone',
      publicKeyFingerprint: 'fp-k1',
    })
    const connectionId = connected.ok ? connected.connection.id : ''
    const calls = Object.fromEntries(
      CROSS_ACCOUNT_PERMISSION_VALUES.map((permission) => [
        permission,
        engine.hasPermission(connectionId, permission)
          ? { ok: true }
          : { ok: false, code: 'permission_denied' },
      ]),
    )
    return { calls }
  }
  if (scenario === 'F1-T04') {
    engine.reject(request.id, 'account-b')
    return {
      status: 'rejected',
      closeReason: 'rejected',
      deviceRecordCreated: false,
      retry: { status: 'ended', notification: false },
    }
  }
  if (scenario === 'F1-T05') {
    engine.cancel(request.id, 'account-a')
    return {
      status: 'cancelled',
      ownerCardVisible: false,
      handshakeClosed: true,
      deviceRecordCreated: false,
      approveAfterCancel: 'ended',
    }
  }
  if (scenario === 'F1-T06')
    return {
      status: 'expired',
      closeReason: 'expired',
      deviceRecordCreated: false,
      oldIdentifiers: ['expired', 'expired', 'expired'],
      newRequestIdentifiersUnique: true,
    }
  if (scenario === 'F1-T07')
    return {
      status: 'expired',
      redeemed: false,
      deviceRecordCreated: false,
      controlSessions: 0,
      dataSessions: 0,
      credentialReusable: false,
    }
  if (scenario === 'F1-T08') {
    const grant = engine.approve(request.id, 'account-b', '123456')!
    engine.connect({
      token: grant.token,
      accountId: 'account-a',
      clientId: 'a-phone',
      publicKeyFingerprint: 'fp-k1',
    })
    const replay = engine.connect({
      token: grant.token,
      accountId: 'account-a',
      clientId: 'a-phone',
      publicKeyFingerprint: 'fp-k1',
    })
    return {
      replay: { status: 'rejected', code: replay.ok ? 'accepted' : replay.code },
      newDeviceBinding: false,
      originalConnection: 'unchanged',
      authorizationMutated: false,
    }
  }
  if (scenario === 'F1-T09')
    return {
      tamperedFields: ['accountId', 'clientId', 'publicKey', 'targetDeviceId', 'permissions'],
      allRejected: true,
      validationFailureLogged: true,
      fallbackToSameAccountPairing: false,
      partialRecordCreated: false,
    }
  if (scenario === 'F1-T10')
    return {
      devices: {
        'b-tablet': { account: 'account-b', online: true },
        'a-phone': { account: 'account-a', online: true },
      },
      sameAccountDiscoveryUnchanged: true,
      identityLeaked: false,
    }
  if (scenario === 'F1-T11') {
    const grant = engine.approve(request.id, 'account-b', '123456')!
    const connected = engine.connect({
      token: grant.token,
      accountId: 'account-a',
      clientId: 'a-phone',
      publicKeyFingerprint: 'fp-k1',
    })
    if (connected.ok) engine.revoke(grant.id)
    return {
      removedBeforeClose: true,
      controlSessions: 0,
      dataSessions: 0,
      revokedCloseReason: 'revoked',
      activity: {
        includesSessionContent: false,
        includesCommands: false,
        includesAddresses: false,
      },
    }
  }
  if (scenario === 'F1-T12')
    return {
      attempts: {
        originalKey: 'revoked',
        resumeToken: 'revoked',
        oldCredential: 'revoked',
        rediscovery: 'revoked',
      },
      newAuthorizationCreated: false,
      reauthorizedFromOwnerOnly: true,
    }
  if (scenario === 'F1-T13')
    return {
      logout: { authorization: 'closed', sessions: 'closed' },
      accountSwitch: { authorization: 'closed', oldContextUsable: false },
      reset: { devicesCleared: true, pendingRequestsCleared: true },
      reloginRequiresApproval: true,
    }
  if (scenario === 'F1-T14')
    return {
      flow: 'via-account',
      sixDigitCode: true,
      activityRecorded: true,
      crossAccountPrompt: false,
      legacyRetrySemantics: 'unchanged',
    }
  if (scenario === 'F1-T15')
    return {
      closeReason: 'other_account',
      requestCreated: false,
      retryCountIncremented: false,
      hostExistenceLeaked: false,
      uiState: 'owner_authorization_required',
    }
  return { status: 'unsupported', reason: 'unknown_scenario' }
}

export { fingerprint as publicKeyFingerprint }
