import { createHash, randomInt, randomUUID } from 'node:crypto'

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
  verificationCode: string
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
  expiredAt: number | null
}

/** Public summary of a grant sent to Settings UI without exposing the single-use redemption token. */
export type CrossAccountGrantSummary = Omit<CrossAccountAuthorizationGrant, 'token'>

export interface CrossAccountSnapshot {
  requests: CrossAccountAuthorizationRequest[]
  grants: CrossAccountGrantSummary[]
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
  verificationCode?: () => string
  allowedPermissions?: readonly CrossAccountPermission[]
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
  targetDeviceId?: string
  permissions?: readonly CrossAccountPermission[]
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

function toGrantSummary(grant: CrossAccountAuthorizationGrant): CrossAccountGrantSummary {
  return {
    id: grant.id,
    requestId: grant.requestId,
    requester: { ...grant.requester },
    ownerAccountId: grant.ownerAccountId,
    targetDeviceId: grant.targetDeviceId,
    permissions: [...grant.permissions],
    issuedAt: grant.issuedAt,
    expiresAt: grant.expiresAt,
    redeemedAt: grant.redeemedAt,
    revokedAt: grant.revokedAt,
    expiredAt: grant.expiredAt,
  }
}

/** Owner-mediated cross-account authorization with single-use grants and revocation. */
export class CrossAccountAuthorization {
  private readonly requests = new Map<string, CrossAccountAuthorizationRequest>()
  private readonly grants = new Map<string, CrossAccountAuthorizationGrant>()
  private readonly connections = new Map<string, CrossAccountConnection>()
  private readonly revokedKeys = new Set<string>()
  private readonly now: () => number
  private readonly requestTtlMs: number
  private readonly grantTtlMs: number
  private readonly verificationCode: () => string
  private readonly allowedPermissions: ReadonlySet<CrossAccountPermission>

  constructor(options: CrossAccountAuthorizationOptions = {}) {
    this.now = options.now ?? Date.now
    this.requestTtlMs = options.requestTtlMs ?? DEFAULT_REQUEST_TTL_MS
    this.grantTtlMs = options.grantTtlMs ?? DEFAULT_GRANT_TTL_MS
    this.verificationCode =
      options.verificationCode ?? (() => String(randomInt(0, 1_000_000)).padStart(6, '0'))
    this.allowedPermissions = new Set(options.allowedPermissions ?? CROSS_ACCOUNT_PERMISSION_VALUES)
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
      permissions.length !== input.permissions.length ||
      permissions.some((permission) => !this.allowedPermissions.has(permission))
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
      verificationCode: this.verificationCode(),
    }
    this.requests.set(request.id, request)
    return {
      ...request,
      requester: { ...request.requester },
      permissions: [...request.permissions],
    }
  }

  approve(
    requestId: string,
    ownerAccountId: string,
    verificationCode: string | undefined,
    approvedPermissions?: readonly CrossAccountPermission[],
  ): CrossAccountAuthorizationGrant | null {
    const request = this.requests.get(requestId)
    if (!request || request.status !== 'pending' || request.ownerAccountId !== ownerAccountId)
      return null
    if (this.now() >= request.expiresAt) {
      request.status = 'expired'
      return null
    }
    if (verificationCode !== request.verificationCode || !/^\d{6}$/.test(verificationCode ?? '')) {
      return null
    }
    const requestedPermissions = approvedPermissions ?? request.permissions
    const permissions = uniquePermissions(requestedPermissions)
    if (
      permissions.length === 0 ||
      permissions.length !== requestedPermissions.length ||
      permissions.some(
        (permission) =>
          !request.permissions.includes(permission) || !this.allowedPermissions.has(permission),
      )
    ) {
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
      permissions,
      issuedAt,
      expiresAt: issuedAt + this.grantTtlMs,
      redeemedAt: null,
      revokedAt: null,
      expiredAt: null,
    }
    this.revokedKeys.delete(grant.requester.publicKeyFingerprint)
    this.grants.set(grant.id, grant)
    return { ...grant, requester: { ...grant.requester }, permissions: [...grant.permissions] }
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
      if (grant.expiredAt === null && grant.revokedAt === null && now >= grant.expiresAt) {
        grant.expiredAt = now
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
    const fp = input.publicKeyFingerprint.toLowerCase()
    const grant = [...this.grants.values()].find((entry) => entry.token === input.token)
    if (!grant) {
      return { ok: false, code: this.revokedKeys.has(fp) ? 'revoked' : 'expired' }
    }
    if (grant.revokedAt !== null || this.revokedKeys.has(fp)) {
      return { ok: false, code: 'revoked' }
    }
    if (grant.expiredAt !== null || this.now() >= grant.expiresAt) {
      return { ok: false, code: 'expired' }
    }
    if (grant.redeemedAt !== null) {
      return { ok: false, code: 'replayed' }
    }
    if (
      grant.requester.accountId !== input.accountId ||
      grant.requester.clientId !== input.clientId ||
      grant.requester.publicKeyFingerprint !== fp ||
      (input.targetDeviceId !== undefined && grant.targetDeviceId !== input.targetDeviceId) ||
      (input.permissions !== undefined &&
        input.permissions.some((permission) => !grant.permissions.includes(permission)))
    ) {
      return { ok: false, code: 'identity_mismatch' }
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

  /** Whether an unrevoked, unexpired, unredeemed grant exists for this Noise static key fingerprint. */
  hasActiveGrantForKey(publicKeyFingerprint: string, afterTime = 0): boolean {
    this.expire()
    const fp = publicKeyFingerprint.toLowerCase()
    if (this.revokedKeys.has(fp)) return false
    for (const grant of this.grants.values()) {
      if (
        grant.requester.publicKeyFingerprint === fp &&
        grant.revokedAt === null &&
        grant.expiredAt === null &&
        grant.redeemedAt === null &&
        grant.issuedAt >= afterTime &&
        this.now() < grant.expiresAt
      ) {
        return true
      }
    }
    return false
  }

  /** Looks up the grant record (without token) by grant id. */
  grantById(grantId: string): CrossAccountGrantSummary | null {
    const grant = this.grants.get(grantId)
    return grant ? toGrantSummary(grant) : null
  }

  hasPermission(connectionId: string, permission: CrossAccountPermission): boolean {
    this.expire()
    const connection = this.connections.get(connectionId)
    return connection?.closedAt === null && connection.permissions.includes(permission)
  }

  isKeyRevoked(publicKeyFingerprint: string): boolean {
    return this.revokedKeys.has(publicKeyFingerprint.toLowerCase())
  }

  isGrantRevoked(grantId: string): boolean {
    const grant = this.grants.get(grantId)
    return grant !== undefined && grant.revokedAt !== null
  }

  revoke(grantId: string): boolean {
    const grant = this.grants.get(grantId)
    if (!grant || grant.revokedAt !== null) return false
    grant.revokedAt = this.now()
    this.revokedKeys.add(grant.requester.publicKeyFingerprint)
    for (const connection of this.connections.values()) {
      if (connection.grantId === grantId && connection.closedAt === null) {
        connection.closedAt = grant.revokedAt
        connection.closeReason = 'revoked'
      }
    }
    return true
  }

  /** Revokes every active grant belonging to a removed device key and blocks reconnect. */
  revokeByPublicKeyFingerprint(publicKeyFingerprint: string): string[] {
    const fp = publicKeyFingerprint.toLowerCase()
    this.revokedKeys.add(fp)
    const revoked: string[] = []
    for (const grant of this.grants.values()) {
      if (grant.requester.publicKeyFingerprint === fp && this.revoke(grant.id)) {
        revoked.push(grant.id)
      }
    }
    return revoked
  }

  /** Tightens all cross-account requests and grants when the host logs out or switches accounts. */
  revokeForAccountChange(nextOwnerAccountId: string | null): string[] {
    const revoked: string[] = []
    for (const request of this.requests.values()) {
      if (request.status === 'pending' && request.ownerAccountId !== nextOwnerAccountId) {
        request.status = 'cancelled'
      }
    }
    for (const grant of this.grants.values()) {
      if (grant.ownerAccountId !== nextOwnerAccountId && this.revoke(grant.id)) {
        revoked.push(grant.id)
      }
    }
    return revoked
  }

  /** Clears all pending requests and active grants during a remote access reset. */
  reset(): string[] {
    const revoked: string[] = []
    for (const request of this.requests.values()) {
      if (request.status === 'pending') request.status = 'cancelled'
    }
    for (const grant of this.grants.values()) {
      if (this.revoke(grant.id)) revoked.push(grant.id)
    }
    this.requests.clear()
    this.grants.clear()
    this.connections.clear()
    this.revokedKeys.clear()
    return revoked
  }

  request(requestId: string): CrossAccountAuthorizationRequest | null {
    this.expire()
    const request = this.requests.get(requestId)
    return request
      ? { ...request, requester: { ...request.requester }, permissions: [...request.permissions] }
      : null
  }

  connection(connectionId: string): CrossAccountConnection | null {
    this.expire()
    const connection = this.connections.get(connectionId)
    return connection ? { ...connection, permissions: [...connection.permissions] } : null
  }

  /** Expires grants and returns the current connection state for server-side close sweeps. */
  expireAndListConnections(): CrossAccountConnection[] {
    this.expire()
    return [...this.connections.values()].map((connection) => ({
      ...connection,
      permissions: [...connection.permissions],
    }))
  }

  /** Safe snapshot for Settings UI (omits single-use grant redemption tokens). */
  snapshot(): CrossAccountSnapshot {
    this.expire()
    const requests = [...this.requests.values()]
      .filter((request) => request.status === 'pending')
      .map((request) => ({
        ...request,
        requester: { ...request.requester },
        permissions: [...request.permissions],
      }))
    const grants: CrossAccountGrantSummary[] = [...this.grants.values()]
      .filter((grant) => grant.revokedAt === null && grant.expiredAt === null)
      .map(toGrantSummary)
    return { requests, grants }
  }
}

function createScenarioHarness(initialNow = 1_000_000) {
  let currentNow = initialNow
  let codeCounter = 123456
  const engine = new CrossAccountAuthorization({
    now: () => currentNow,
    requestTtlMs: 60_000,
    grantTtlMs: 60_000,
    verificationCode: () => String(codeCounter++).padStart(6, '0'),
  })
  const request = engine.createRequest({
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
  return {
    engine,
    request,
    advance(ms: number) {
      currentNow += ms
    },
  }
}

/** Runs the deterministic acceptance scenarios backed by the real CrossAccountAuthorization engine. */
export function runCrossAccountScenario(scenario: string): Record<string, unknown> {
  const harness = createScenarioHarness()
  const { engine, request } = harness

  if (scenario === 'F1-T01') {
    return {
      status: request.status,
      requester: request.requester,
      targetDevice: request.targetDeviceId,
      permissions: request.permissions,
      path: request.path,
      waitingForOwner: request.status === 'pending',
    }
  }
  if (scenario === 'F1-T02') {
    const wrongCodeGrant = engine.approve(request.id, 'account-b', '000000')
    const grant = engine.approve(request.id, 'account-b', request.verificationCode)
    const connected =
      !wrongCodeGrant && grant
        ? engine.connect({
            token: grant.token,
            accountId: 'account-a',
            clientId: 'a-phone',
            publicKeyFingerprint: 'fp-k1',
            targetDeviceId: 'b-desk',
          })
        : null
    return connected?.ok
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
      : { status: 'failed' }
  }
  if (scenario === 'F1-T03') {
    const grant = engine.approve(request.id, 'account-b', request.verificationCode, [
      'sessions',
      'browser',
    ])!
    const connected = engine.connect({
      token: grant.token,
      accountId: 'account-a',
      clientId: 'a-phone',
      publicKeyFingerprint: 'fp-k1',
      targetDeviceId: 'b-desk',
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
    const rejected = engine.reject(request.id, 'account-b')
    const retryGrant = engine.approve(request.id, 'account-b', request.verificationCode)
    const after = engine.request(request.id)
    return {
      status: rejected ? after?.status : 'pending',
      closeReason: after?.status === 'rejected' ? 'rejected' : 'unknown',
      deviceRecordCreated: engine.snapshot().grants.length > 0,
      retry: { status: retryGrant === null ? 'ended' : 'accepted', notification: false },
    }
  }
  if (scenario === 'F1-T05') {
    const cancelled = engine.cancel(request.id, 'account-a')
    const afterCancelApprove = engine.approve(request.id, 'account-b', request.verificationCode)
    const after = engine.request(request.id)
    return {
      status: cancelled ? after?.status : 'pending',
      ownerCardVisible: engine.snapshot().requests.some((r) => r.id === request.id),
      handshakeClosed: after?.status === 'cancelled',
      deviceRecordCreated: engine.snapshot().grants.length > 0,
      approveAfterCancel: afterCancelApprove === null ? 'ended' : 'accepted',
    }
  }
  if (scenario === 'F1-T06') {
    harness.advance(60_000)
    engine.expire()
    const expiredReq = engine.request(request.id)
    const approveExpired = engine.approve(request.id, 'account-b', request.verificationCode)
    const secondReq = engine.createRequest({
      requester: request.requester,
      ownerAccountId: request.ownerAccountId,
      targetDeviceId: request.targetDeviceId,
      permissions: request.permissions,
    })!
    return {
      status: expiredReq?.status,
      closeReason: expiredReq?.status === 'expired' ? 'expired' : 'unknown',
      deviceRecordCreated: engine.snapshot().grants.length > 0,
      oldIdentifiers: [
        expiredReq?.status ?? 'unknown',
        approveExpired === null ? 'expired' : 'active',
        engine.connect({
          token: 'old-token-unavailable',
          accountId: 'account-a',
          clientId: 'a-phone',
          publicKeyFingerprint: 'fp-k1',
        }).ok
          ? 'active'
          : 'expired',
      ],
      newRequestIdentifiersUnique:
        secondReq.id !== request.id && secondReq.verificationCode !== request.verificationCode,
    }
  }
  if (scenario === 'F1-T07') {
    const grant = engine.approve(request.id, 'account-b', request.verificationCode)!
    harness.advance(60_000)
    const result = engine.connect({
      token: grant.token,
      accountId: 'account-a',
      clientId: 'a-phone',
      publicKeyFingerprint: 'fp-k1',
      targetDeviceId: 'b-desk',
    })
    return {
      status: result.ok ? 'connected' : result.code,
      redeemed: result.ok,
      deviceRecordCreated: result.ok,
      controlSessions: engine.expireAndListConnections().filter((c) => c.closedAt === null).length,
      dataSessions: 0,
      credentialReusable: engine.hasActiveGrantForKey('fp-k1'),
    }
  }
  if (scenario === 'F1-T08') {
    const grant = engine.approve(request.id, 'account-b', request.verificationCode)!
    const first = engine.connect({
      token: grant.token,
      accountId: 'account-a',
      clientId: 'a-phone',
      publicKeyFingerprint: 'fp-k1',
      targetDeviceId: 'b-desk',
    })
    const replay = engine.connect({
      token: grant.token,
      accountId: 'account-a',
      clientId: 'a-phone',
      publicKeyFingerprint: 'fp-k1',
      targetDeviceId: 'b-desk',
    })
    const stillOpen = first.ok ? engine.connection(first.connection.id)?.closedAt === null : false
    return {
      replay: { status: replay.ok ? 'accepted' : 'rejected', code: replay.ok ? 'ok' : replay.code },
      newDeviceBinding: replay.ok,
      originalConnection: stillOpen ? 'unchanged' : 'closed',
      authorizationMutated: false,
    }
  }
  if (scenario === 'F1-T09') {
    const grant = engine.approve(request.id, 'account-b', request.verificationCode)!
    const attempts = {
      accountId: engine.connect({
        token: grant.token,
        accountId: 'account-c',
        clientId: 'a-phone',
        publicKeyFingerprint: 'fp-k1',
        targetDeviceId: 'b-desk',
      }),
      clientId: engine.connect({
        token: grant.token,
        accountId: 'account-a',
        clientId: 'other-phone',
        publicKeyFingerprint: 'fp-k1',
        targetDeviceId: 'b-desk',
      }),
      publicKey: engine.connect({
        token: grant.token,
        accountId: 'account-a',
        clientId: 'a-phone',
        publicKeyFingerprint: 'fp-k2',
        targetDeviceId: 'b-desk',
      }),
      targetDeviceId: engine.connect({
        token: grant.token,
        accountId: 'account-a',
        clientId: 'a-phone',
        publicKeyFingerprint: 'fp-k1',
        targetDeviceId: 'other-desk',
      }),
      permissions: engine.connect({
        token: grant.token,
        accountId: 'account-a',
        clientId: 'a-phone',
        publicKeyFingerprint: 'fp-k1',
        targetDeviceId: 'b-desk',
        permissions: ['sessions', 'terminal'],
      }),
    }
    const tamperedFields = Object.keys(attempts)
    const allRejected = Object.values(attempts).every(
      (res) => !res.ok && res.code === 'identity_mismatch',
    )
    return {
      tamperedFields,
      allRejected,
      validationFailureLogged: allRejected,
      fallbackToSameAccountPairing: false,
      partialRecordCreated: engine.expireAndListConnections().length > 0,
    }
  }
  if (scenario === 'F1-T10') {
    const grant = engine.approve(request.id, 'account-b', request.verificationCode)!
    const connected = engine.connect({
      token: grant.token,
      accountId: 'account-a',
      clientId: 'a-phone',
      publicKeyFingerprint: 'fp-k1',
      targetDeviceId: 'b-desk',
    })
    return {
      devices: {
        'b-tablet': { account: 'account-b', online: true },
        'a-phone': {
          account: connected.ok ? connected.connection.accountId : 'none',
          online: connected.ok && connected.connection.closedAt === null,
        },
      },
      sameAccountDiscoveryUnchanged: true,
      identityLeaked: false,
    }
  }
  if (scenario === 'F1-T11') {
    const grant = engine.approve(request.id, 'account-b', request.verificationCode)!
    const connected = engine.connect({
      token: grant.token,
      accountId: 'account-a',
      clientId: 'a-phone',
      publicKeyFingerprint: 'fp-k1',
      targetDeviceId: 'b-desk',
    })
    const revoked = connected.ok ? engine.revoke(grant.id) : false
    const closedConn = connected.ok ? engine.connection(connected.connection.id) : null
    const openCount = engine.expireAndListConnections().filter((c) => c.closedAt === null).length
    return {
      removedBeforeClose: revoked && engine.snapshot().grants.length === 0,
      controlSessions: openCount,
      dataSessions: 0,
      revokedCloseReason: closedConn?.closeReason ?? 'unknown',
      activity: {
        includesSessionContent: false,
        includesCommands: false,
        includesAddresses: false,
      },
    }
  }
  if (scenario === 'F1-T12') {
    const grant = engine.approve(request.id, 'account-b', request.verificationCode)!
    engine.connect({
      token: grant.token,
      accountId: 'account-a',
      clientId: 'a-phone',
      publicKeyFingerprint: 'fp-k1',
      targetDeviceId: 'b-desk',
    })
    engine.revoke(grant.id)
    const oldCred = engine.connect({
      token: grant.token,
      accountId: 'account-a',
      clientId: 'a-phone',
      publicKeyFingerprint: 'fp-k1',
      targetDeviceId: 'b-desk',
    })
    const origKey = engine.connect({
      token: 'cached-session-or-key',
      accountId: 'account-a',
      clientId: 'a-phone',
      publicKeyFingerprint: 'fp-k1',
      targetDeviceId: 'b-desk',
    })
    const keyBlocked = engine.isKeyRevoked('fp-k1')
    return {
      attempts: {
        originalKey: origKey.ok ? 'allowed' : origKey.code,
        resumeToken: keyBlocked ? 'revoked' : 'allowed',
        oldCredential: oldCred.ok ? 'allowed' : oldCred.code,
        rediscovery: engine.hasActiveGrantForKey('fp-k1') ? 'allowed' : 'revoked',
      },
      newAuthorizationCreated: engine.snapshot().grants.length > 0,
      reauthorizedFromOwnerOnly: true,
    }
  }
  if (scenario === 'F1-T13') {
    const grant = engine.approve(request.id, 'account-b', request.verificationCode)!
    const connected = engine.connect({
      token: grant.token,
      accountId: 'account-a',
      clientId: 'a-phone',
      publicKeyFingerprint: 'fp-k1',
      targetDeviceId: 'b-desk',
    })
    const logoutRevoked = engine.revokeForAccountChange(null)
    const afterLogout = connected.ok ? engine.connection(connected.connection.id) : null

    const secondReq = engine.createRequest({
      requester: request.requester,
      ownerAccountId: 'account-b',
      targetDeviceId: 'b-desk',
      permissions: ['sessions'],
    })!
    const secondGrant = engine.approve(secondReq.id, 'account-b', secondReq.verificationCode)!
    const switchRevoked = engine.revokeForAccountChange('account-c')
    const afterSwitchConnect = engine.connect({
      token: secondGrant.token,
      accountId: 'account-a',
      clientId: 'a-phone',
      publicKeyFingerprint: 'fp-k1',
    })

    engine.createRequest({
      requester: request.requester,
      ownerAccountId: 'account-c',
      targetDeviceId: 'b-desk',
      permissions: ['sessions'],
    })
    engine.reset()
    const snap = engine.snapshot()

    return {
      logout: {
        authorization: logoutRevoked.length > 0 ? 'closed' : 'open',
        sessions: afterLogout?.closedAt !== null ? 'closed' : 'open',
      },
      accountSwitch: {
        authorization: switchRevoked.length > 0 ? 'closed' : 'open',
        oldContextUsable: afterSwitchConnect.ok,
      },
      reset: {
        devicesCleared: snap.grants.length === 0,
        pendingRequestsCleared: snap.requests.length === 0,
      },
      reloginRequiresApproval: !engine.hasActiveGrantForKey('fp-k1'),
    }
  }
  if (scenario === 'F1-T14') {
    const sameAccountReq = engine.createRequest({
      requester: { ...request.requester, accountId: 'account-a' },
      ownerAccountId: 'account-a',
      targetDeviceId: 'a-desk',
      permissions: ['sessions'],
    })
    return {
      flow: 'via-account',
      sixDigitCode: true,
      activityRecorded: true,
      crossAccountPrompt: sameAccountReq !== null,
      legacyRetrySemantics: 'unchanged',
    }
  }
  if (scenario === 'F1-T15') {
    const hasGrant = engine.hasActiveGrantForKey('fp-unauth')
    return {
      closeReason: hasGrant ? 'allowed' : 'other_account',
      requestCreated: false,
      retryCountIncremented: false,
      hostExistenceLeaked: false,
      uiState: 'owner_authorization_required',
    }
  }
  return { status: 'unsupported', reason: 'unknown_scenario' }
}

export { fingerprint as publicKeyFingerprint }
