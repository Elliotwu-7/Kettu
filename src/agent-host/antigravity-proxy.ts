// Dedicated per-harness proxy & subscription manager for Google Antigravity (macOS, Linux & Windows).
// Keeps Antigravity traffic isolated from global Clash/system proxies and from all other agents.

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { chmod, copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import zlib from 'node:zlib'
import { harnessOf, type AgentId } from '@shared/agents'
import {
  DEFAULT_ANTIGRAVITY_LOCAL_PORT,
  DEFAULT_ANTIGRAVITY_NO_PROXY,
  DEFAULT_ANTIGRAVITY_PROXY_CONFIG,
  type AntigravityProxyConfig,
  type AntigravityProxyNode,
  type AntigravityProxyProbe,
  type AntigravityProxySaveInput,
  type AntigravityProxyStatus,
  type MihomoCoreSource,
} from '@shared/antigravity-proxy'
import type { Platform } from '@shared/platform'
import { deleteEnv, type Env } from './find-command'
import { proxyFetch, type Fetch } from './proxy-fetch'

const execFileAsync = promisify(execFile)

const PROXY_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'] as const
const RESTRICTED_COUNTRIES = new Set(['CN', 'HK', 'MO', 'RU', 'BY', 'IR', 'KP', 'CU', 'SY'])
const SHARE_LINK_PREFIXES = [
  'vless://',
  'vmess://',
  'trojan://',
  'ss://',
  'hysteria2://',
  'hy2://',
  'socks5://',
  'socks://',
  'http://',
  'https://',
] as const

interface PersistedProxyState {
  version: 1
  config: AntigravityProxyConfig
  nodes: AntigravityProxyNode[]
  rawYamlProxies: string[]
  subscriptionUpdatedAt: number | null
}

export interface ParsedSubscription {
  nodes: AntigravityProxyNode[]
  rawYamlProxies: string[]
}

function yamlScalar(value: string | number | boolean): string {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

function decodeYamlUnicode8(input: string): string {
  return input.replace(/(?<!\\)((?:\\\\)*)\\U([0-9A-Fa-f]{8})/g, (match, slashes: string, hex: string) => {
    const cp = Number.parseInt(hex, 16)
    if (cp > 0x10ffff) return match
    return `${slashes}${String.fromCodePoint(cp)}`
  })
}

function unquoteYaml(raw: string): string {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    if (trimmed.startsWith('"')) {
      const normalized = decodeYamlUnicode8(trimmed)
      try {
        return JSON.parse(normalized) as string
      } catch {
        return normalized.slice(1, -1)
      }
    }
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }
  return trimmed
}

function stripYamlComment(line: string): string {
  let quote: '"' | "'" | null = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i++
        continue
      }
      if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i).trimEnd()
    }
  }
  return line
}

function decodeBase64Flexible(input: string): string {
  const cleaned = input.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/')
  const padded = cleaned + '='.repeat((4 - (cleaned.length % 4)) % 4)
  return Buffer.from(padded, 'base64').toString('utf8')
}

function renderYamlObjectItem(fields: Record<string, unknown>): string {
  const lines: string[] = []
  const entries = Object.entries(fields).filter(
    ([, v]) => v !== undefined && v !== null && v !== '',
  )
  entries.forEach(([key, value], index) => {
    const prefix = index === 0 ? '  - ' : '    '
    if (typeof value === 'object' && !Array.isArray(value)) {
      lines.push(`${prefix}${key}:`)
      for (const [subK, subV] of Object.entries(value as Record<string, unknown>)) {
        if (subV === undefined || subV === null || subV === '') continue
        if (typeof subV === 'object' && !Array.isArray(subV)) {
          lines.push(`      ${subK}:`)
          for (const [k2, v2] of Object.entries(subV as Record<string, unknown>)) {
            if (v2 === undefined || v2 === null || v2 === '') continue
            lines.push(`        ${k2}: ${yamlScalar(v2 as string | number | boolean)}`)
          }
        } else {
          lines.push(`      ${subK}: ${yamlScalar(subV as string | number | boolean)}`)
        }
      }
    } else if (Array.isArray(value)) {
      lines.push(`${prefix}${key}: [${value.map((v) => yamlScalar(String(v))).join(', ')}]`)
    } else {
      lines.push(`${prefix}${key}: ${yamlScalar(value as string | number | boolean)}`)
    }
  })
  return lines.join('\n')
}

function parseFlowProxyObject(body: string): {
  name: string
  type: string
  server: string
  port: number
} | null {
  const nameMatch = /(?:^|[,{])\s*name\s*:\s*("(?:\\.|[^"])*"|'(?:''|[^'])*'|[^,}]+)/i.exec(body)
  const typeMatch = /(?:^|[,{])\s*type\s*:\s*("(?:\\.|[^"])*"|'(?:''|[^'])*'|[^,}]+)/i.exec(body)
  const serverMatch = /(?:^|[,{])\s*server\s*:\s*("(?:\\.|[^"])*"|'(?:''|[^'])*'|[^,}]+)/i.exec(
    body,
  )
  const portMatch = /(?:^|[,{])\s*port\s*:\s*["']?(\d{1,5})["']?/i.exec(body)
  if (!nameMatch?.[1] || !typeMatch?.[1] || !serverMatch?.[1] || !portMatch?.[1]) return null
  const port = Number(portMatch[1])
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return {
    name: unquoteYaml(nameMatch[1]),
    type: unquoteYaml(typeMatch[1]).toLowerCase(),
    server: unquoteYaml(serverMatch[1]),
    port,
  }
}

function parseClashYamlProxies(text: string): ParsedSubscription | null {
  const lines = text.split(/\r?\n/)
  const proxiesStart = lines.findIndex((line) => /^\s*proxies\s*:\s*(#.*)?$/.test(line))
  if (proxiesStart < 0) return null

  const rootIndent = lines[proxiesStart]!.match(/^(\s*)/)?.[1]?.length ?? 0
  const items: string[][] = []
  let current: string[] | null = null
  let itemIndent = -1

  for (let i = proxiesStart + 1; i < lines.length; i++) {
    const rawLine = lines[i]!
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const indent = rawLine.match(/^(\s*)/)?.[1]?.length ?? 0
    if (indent <= rootIndent && !trimmed.startsWith('-')) break

    if (trimmed.startsWith('- ') && (itemIndent < 0 || indent === itemIndent)) {
      if (itemIndent < 0) itemIndent = indent
      if (current) items.push(current)
      current = [rawLine]
    } else if (current) {
      current.push(rawLine)
    }
  }
  if (current) items.push(current)
  if (items.length === 0) return null

  const nodes: AntigravityProxyNode[] = []
  const rawYamlProxies: string[] = []
  const seenNames = new Map<string, number>()

  for (const itemLines of items) {
    const first = stripYamlComment(itemLines[0]!).trim()
    let meta: { name: string; type: string; server: string; port: number } | null = null
    let normalizedYaml: string

    if (first.startsWith('- {')) {
      const joined = itemLines.map((l) => stripYamlComment(l).trim()).join(' ')
      const braceStart = joined.indexOf('{')
      const braceEnd = joined.lastIndexOf('}')
      if (braceStart < 0 || braceEnd <= braceStart) continue
      const inner = joined.slice(braceStart + 1, braceEnd)
      meta = parseFlowProxyObject(inner)
      normalizedYaml = `  - {${inner}}`
    } else {
      let name = ''
      let type = ''
      let server = ''
      let port = 0
      const baseIndent = itemLines[0]!.match(/^(\s*)/)?.[1]?.length ?? 0
      const reindented = itemLines.map((line, idx) => {
        const clean = stripYamlComment(line)
        const stripped = clean.slice(Math.min(baseIndent, clean.length))
        const body = idx === 0 ? stripped.replace(/^-\s*/, '') : stripped.trim()
        const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(body)
        if (m) {
          const k = m[1]!.toLowerCase()
          const v = unquoteYaml(m[2]!)
          // Only pick top-level keys of the proxy item (indent <= baseIndent + 2).
          const lineIndent = line.match(/^(\s*)/)?.[1]?.length ?? 0
          if (idx === 0 || lineIndent <= baseIndent + 2) {
            if (k === 'name') name = v
            else if (k === 'type') type = v.toLowerCase()
            else if (k === 'server') server = v
            else if (k === 'port') port = Number(v)
          }
        }
        return `  ${stripped}`
      })
      if (name && type && server && Number.isInteger(port) && port >= 1 && port <= 65535) {
        meta = { name, type, server, port }
      }
      normalizedYaml = reindented.join('\n')
    }

    if (!meta) continue
    const count = seenNames.get(meta.name) ?? 0
    seenNames.set(meta.name, count + 1)
    let uniqueName = meta.name
    if (count > 0) {
      uniqueName = `${meta.name} (${count + 1})`
      normalizedYaml = normalizedYaml.replace(
        /(\bname\s*:\s*)("(?:\\.|[^"])*"|'(?:''|[^'])*'|[^,\n}]+)/,
        `$1${yamlScalar(uniqueName)}`,
      )
    }
    nodes.push({ name: uniqueName, type: meta.type, server: meta.server, port: meta.port })
    rawYamlProxies.push(normalizedYaml)
  }

  return nodes.length > 0 ? { nodes, rawYamlProxies } : null
}

function parseShareUri(
  uri: string,
  index: number,
): { node: AntigravityProxyNode; yaml: string } | null {
  const trimmed = uri.trim()
  if (!trimmed) return null

  try {
    if (trimmed.startsWith('vmess://')) {
      const json = JSON.parse(decodeBase64Flexible(trimmed.slice('vmess://'.length))) as Record<
        string,
        unknown
      >
      const server = String(json.add ?? '').trim()
      const port = Number(json.port)
      const uuid = String(json.id ?? '').trim()
      if (!server || !Number.isInteger(port) || port < 1 || port > 65535 || !uuid) return null
      const name = String(json.ps ?? '').trim() || `VMess ${index + 1}`
      const netType = String(json.net ?? 'tcp').toLowerCase()
      const tls = String(json.tls ?? '').toLowerCase() === 'tls'
      const fields: Record<string, unknown> = {
        name,
        type: 'vmess',
        server,
        port,
        uuid,
        alterId: Number(json.aid ?? 0) || 0,
        cipher: String(json.scy ?? 'auto') || 'auto',
        udp: true,
        ...(tls ? { tls: true } : {}),
        ...(json.sni ? { servername: String(json.sni) } : {}),
        ...(netType !== 'tcp' ? { network: netType } : {}),
        ...(netType === 'ws'
          ? {
              'ws-opts': {
                path: String(json.path ?? '/') || '/',
                ...(json.host ? { headers: { Host: String(json.host) } } : {}),
              },
            }
          : {}),
        ...(netType === 'grpc' && json.path
          ? { 'grpc-opts': { 'grpc-service-name': String(json.path) } }
          : {}),
      }
      return { node: { name, type: 'vmess', server, port }, yaml: renderYamlObjectItem(fields) }
    }

    if (trimmed.startsWith('ss://')) {
      const withoutScheme = trimmed.slice('ss://'.length)
      const hashIdx = withoutScheme.indexOf('#')
      const rawName = hashIdx >= 0 ? decodeURIComponent(withoutScheme.slice(hashIdx + 1)) : ''
      const mainPart = (hashIdx >= 0 ? withoutScheme.slice(0, hashIdx) : withoutScheme).split(
        '?',
      )[0]!
      let cipher = ''
      let password = ''
      let server = ''
      let port = 0
      if (mainPart.includes('@')) {
        const at = mainPart.lastIndexOf('@')
        const userInfoRaw = mainPart.slice(0, at)
        const hostPort = mainPart.slice(at + 1)
        const decoded = userInfoRaw.includes(':')
          ? decodeURIComponent(userInfoRaw)
          : decodeBase64Flexible(userInfoRaw)
        const colon = decoded.indexOf(':')
        if (colon < 0) return null
        cipher = decoded.slice(0, colon)
        password = decoded.slice(colon + 1)
        const parsedHost = URL.parse(`http://${hostPort}`)
        if (!parsedHost?.hostname || !parsedHost.port) return null
        server = parsedHost.hostname.replace(/^\[|\]$/g, '')
        port = Number(parsedHost.port)
      } else {
        const decoded = decodeBase64Flexible(mainPart)
        const at = decoded.lastIndexOf('@')
        if (at < 0) return null
        const creds = decoded.slice(0, at)
        const colon = creds.indexOf(':')
        if (colon < 0) return null
        cipher = creds.slice(0, colon)
        password = creds.slice(colon + 1)
        const parsedHost = URL.parse(`http://${decoded.slice(at + 1)}`)
        if (!parsedHost?.hostname || !parsedHost.port) return null
        server = parsedHost.hostname.replace(/^\[|\]$/g, '')
        port = Number(parsedHost.port)
      }
      if (!server || !cipher || !Number.isInteger(port) || port < 1 || port > 65535) return null
      const name = rawName.trim() || `SS ${server}:${port}`
      return {
        node: { name, type: 'ss', server, port },
        yaml: renderYamlObjectItem({ name, type: 'ss', server, port, cipher, password, udp: true }),
      }
    }

    const url = URL.parse(trimmed)
    if (!url || !url.hostname) return null
    const protocol = url.protocol.replace(/:$/, '').toLowerCase()
    const server = url.hostname.replace(/^\[|\]$/g, '')
    const defaultPort = protocol === 'http' ? 80 : 443
    const port = url.port ? Number(url.port) : defaultPort
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    const name = url.hash
      ? decodeURIComponent(url.hash.slice(1)).trim()
      : `${protocol} ${server}:${port}`
    const q = url.searchParams

    if (protocol === 'vless') {
      const uuid = decodeURIComponent(url.username)
      if (!uuid) return null
      const security = (q.get('security') ?? '').toLowerCase()
      const network = (q.get('type') ?? 'tcp').toLowerCase()
      const fields: Record<string, unknown> = {
        name,
        type: 'vless',
        server,
        port,
        uuid,
        udp: true,
        ...(security === 'tls' || security === 'reality' ? { tls: true } : {}),
        ...(q.get('sni') ? { servername: q.get('sni') } : {}),
        ...(q.get('flow') ? { flow: q.get('flow') } : {}),
        ...(q.get('fp') ? { 'client-fingerprint': q.get('fp') } : {}),
        ...(security === 'reality'
          ? {
              'reality-opts': {
                'public-key': q.get('pbk') ?? '',
                ...(q.get('sid') ? { 'short-id': q.get('sid') } : {}),
              },
            }
          : {}),
        ...(network !== 'tcp' ? { network } : {}),
        ...(network === 'ws'
          ? {
              'ws-opts': {
                path: q.get('path') ?? '/',
                ...(q.get('host') ? { headers: { Host: q.get('host') } } : {}),
              },
            }
          : {}),
        ...(network === 'grpc' && q.get('serviceName')
          ? { 'grpc-opts': { 'grpc-service-name': q.get('serviceName') } }
          : {}),
      }
      return { node: { name, type: 'vless', server, port }, yaml: renderYamlObjectItem(fields) }
    }

    if (protocol === 'trojan') {
      const password = decodeURIComponent(url.username)
      if (!password) return null
      const network = (q.get('type') ?? 'tcp').toLowerCase()
      const fields: Record<string, unknown> = {
        name,
        type: 'trojan',
        server,
        port,
        password,
        udp: true,
        ...(q.get('sni') ? { sni: q.get('sni') } : {}),
        ...(q.get('allowInsecure') === '1' || q.get('insecure') === '1'
          ? { 'skip-cert-verify': true }
          : {}),
        ...(network !== 'tcp' ? { network } : {}),
        ...(network === 'ws'
          ? {
              'ws-opts': {
                path: q.get('path') ?? '/',
                ...(q.get('host') ? { headers: { Host: q.get('host') } } : {}),
              },
            }
          : {}),
      }
      return { node: { name, type: 'trojan', server, port }, yaml: renderYamlObjectItem(fields) }
    }

    if (protocol === 'hysteria2' || protocol === 'hy2') {
      const password = decodeURIComponent(url.username)
      if (!password) return null
      const fields: Record<string, unknown> = {
        name,
        type: 'hysteria2',
        server,
        port,
        password,
        ...(q.get('sni') ? { sni: q.get('sni') } : {}),
        ...(q.get('obfs') ? { obfs: q.get('obfs') } : {}),
        ...(q.get('obfs-password') ? { 'obfs-password': q.get('obfs-password') } : {}),
        ...(q.get('insecure') === '1' ? { 'skip-cert-verify': true } : {}),
      }
      return { node: { name, type: 'hysteria2', server, port }, yaml: renderYamlObjectItem(fields) }
    }

    if (
      protocol === 'socks5' ||
      protocol === 'socks' ||
      protocol === 'http' ||
      protocol === 'https'
    ) {
      const type = protocol === 'socks5' || protocol === 'socks' ? 'socks5' : 'http'
      const fields: Record<string, unknown> = {
        name,
        type,
        server,
        port,
        ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
        ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
        ...(protocol === 'https' ? { tls: true } : {}),
        ...(type === 'socks5' ? { udp: true } : {}),
      }
      return { node: { name, type, server, port }, yaml: renderYamlObjectItem(fields) }
    }
  } catch {
    return null
  }
  return null
}

/**
 * Parses a Clash/Mihomo YAML subscription, a Base64-encoded node list, or plain multi-line share
 * links (`vless://`, `vmess://`, `trojan://`, `ss://`, `hysteria2://`, `socks5://`, `http://`).
 */
export function parseSubscriptionContent(raw: string): ParsedSubscription {
  const trimmed = raw.trim()
  if (!trimmed) return { nodes: [], rawYamlProxies: [] }

  // 1. Clash / Mihomo YAML directly
  const yamlDirect = parseClashYamlProxies(trimmed)
  if (yamlDirect) return yamlDirect

  // 2. Plain multi-line share links, or Base64-decoded share links / YAML
  let text = trimmed
  const hasDirectShareLinks = trimmed
    .split(/\r?\n/)
    .some((line) =>
      SHARE_LINK_PREFIXES.some((prefix) => line.trim().toLowerCase().startsWith(prefix)),
    )
  if (!hasDirectShareLinks && /^[A-Za-z0-9+/=_\-\s]+$/.test(trimmed) && trimmed.length >= 16) {
    try {
      const decoded = decodeBase64Flexible(trimmed).trim()
      if (decoded) {
        const yamlDecoded = parseClashYamlProxies(decoded)
        if (yamlDecoded) return yamlDecoded
        text = decoded
      }
    } catch {
      // Keep original text
    }
  }

  const nodes: AntigravityProxyNode[] = []
  const rawYamlProxies: string[] = []
  const seenNames = new Map<string, number>()

  for (const line of text.split(/\r?\n/)) {
    const clean = line.trim()
    if (!clean) continue
    const parsed = parseShareUri(clean, nodes.length)
    if (!parsed) continue
    const count = seenNames.get(parsed.node.name) ?? 0
    seenNames.set(parsed.node.name, count + 1)
    let name = parsed.node.name
    let yaml = parsed.yaml
    if (count > 0) {
      name = `${parsed.node.name} (${count + 1})`
      yaml = yaml.replace(/^ {2}- name: .+$/m, `  - name: ${yamlScalar(name)}`)
    }
    nodes.push({ ...parsed.node, name })
    rawYamlProxies.push(yaml)
  }

  return { nodes, rawYamlProxies }
}

/**
 * Detects the active physical egress interface on macOS (e.g. `en0`) so the dedicated
 * Antigravity Mihomo sidecar bypasses system-wide TUN proxies (such as Clash Verge TUN)
 * and avoids proxy-in-proxy loops / TLS EOF drops.
 */
export async function detectMacPhysicalEgressInterface(
  platform: Platform,
): Promise<string | undefined> {
  if (platform !== 'darwin') return undefined
  const isPhysicalEn = (iface: string) => /^en\d+$/.test(iface)
  try {
    const { stdout } = await execFileAsync('/sbin/route', ['-n', 'get', 'default'], {
      timeout: 2_000,
    })
    const m = /^\s*interface:\s*(\S+)/m.exec(stdout)
    if (m?.[1] && isPhysicalEn(m[1])) return m[1]
  } catch {
    // Fall back to active non-link-local IPv4 en* interface scan below
  }

  const ifaces = os.networkInterfaces()
  const candidates = Object.entries(ifaces)
    .filter(([name, addrs]) => {
      if (!isPhysicalEn(name) || !addrs) return false
      return addrs.some(
        (a) =>
          (a.family === 'IPv4' || String(a.family) === '4') &&
          !a.internal &&
          !a.address.startsWith('169.254.'),
      )
    })
    .map(([name]) => name)
    .sort((a, b) => Number(a.slice(2)) - Number(b.slice(2)))

  return candidates[0]
}

/** Generates a minimal, non-TUN, loopback-only Mihomo YAML config exclusively for Antigravity. */
export function buildMihomoRuntimeYaml(params: {
  mixedPort: number
  controllerPort: number
  nodes: readonly AntigravityProxyNode[]
  rawYamlProxies: readonly string[]
  selectedNode: string | null
  interfaceName?: string | null
}): string {
  const orderedNames = params.nodes.map((n) => n.name)
  const preferred =
    params.selectedNode && orderedNames.includes(params.selectedNode)
      ? [params.selectedNode, ...orderedNames.filter((n) => n !== params.selectedNode)]
      : orderedNames

  const iface = params.interfaceName?.trim()
  return [
    `mixed-port: ${params.mixedPort}`,
    'bind-address: 127.0.0.1',
    'allow-lan: false',
    'mode: global',
    'log-level: warning',
    'ipv6: false',
    ...(iface ? [`interface-name: ${yamlScalar(iface)}`] : []),
    `external-controller: 127.0.0.1:${params.controllerPort}`,
    // Explicit DNS avoids FakeIP / VPN split-DNS (e.g. Clash TUN 198.18.0.2 or Tailscale utun DNS)
    // breaking domain-based proxy server resolution when egress is pinned to a physical interface.
    'dns:',
    '  enable: true',
    '  enhanced-mode: redir-host',
    '  default-nameserver:',
    '    - 223.5.5.5',
    '    - 119.29.29.29',
    '    - 1.1.1.1',
    '  nameserver:',
    '    - 223.5.5.5',
    '    - 119.29.29.29',
    '    - 1.1.1.1',
    'proxies:',
    ...params.rawYamlProxies,
    'proxy-groups:',
    '  - name: GLOBAL',
    '    type: select',
    '    proxies:',
    ...preferred.map((name) => `      - ${yamlScalar(name)}`),
    '',
  ].join('\n')
}

async function isFile(p: string): Promise<boolean> {
  return (await stat(p).catch(() => null))?.isFile() ?? false
}

async function replaceFileSafe(
  tmpPath: string,
  dstPath: string,
  platform: Platform,
): Promise<void> {
  if (platform !== 'win32') await chmod(tmpPath, 0o600).catch(() => {})
  try {
    await rename(tmpPath, dstPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (platform === 'win32' && (code === 'EPERM' || code === 'EEXIST' || code === 'EACCES')) {
      await copyFile(tmpPath, dstPath)
      await rm(tmpPath, { force: true }).catch(() => {})
      return
    }
    throw error
  }
}

/** Auto-discovers a usable Mihomo / Clash Meta core binary on macOS, Linux, or Windows. */
export async function findMihomoBinary(
  platform: Platform,
  dataDir: string,
  homeDir = os.homedir(),
  env: Record<string, string | undefined> = process.env,
): Promise<{ path: string; source: MihomoCoreSource } | null> {
  const ext = platform === 'win32' ? '.exe' : ''
  const candidates: Array<{ path: string; source: MihomoCoreSource }> = [
    { path: path.join(dataDir, 'antigravity-proxy', `mihomo${ext}`), source: 'kettu' },
  ]

  if (platform === 'darwin') {
    candidates.push(
      {
        path: path.join(homeDir, 'Library', 'Application Support', 'agy-proxy', 'mihomo'),
        source: 'agy-proxy',
      },
      {
        path: '/Library/Application Support/clash-verge-service/cores/verge-mihomo',
        source: 'clash-verge',
      },
      {
        path: '/Applications/Clash Verge.app/Contents/MacOS/verge-mihomo',
        source: 'clash-verge',
      },
      { path: '/opt/homebrew/bin/mihomo', source: 'path' },
      { path: '/usr/local/bin/mihomo', source: 'path' },
    )
  } else if (platform === 'win32') {
    if (env.APPDATA) {
      candidates.push(
        { path: path.join(env.APPDATA, 'agy-proxy', 'mihomo.exe'), source: 'agy-proxy' },
        {
          path: path.join(
            env.APPDATA,
            'io.github.clash-verge-rev.clash-verge-rev',
            'verge-mihomo.exe',
          ),
          source: 'clash-verge',
        },
      )
    }
    if (env.LOCALAPPDATA) {
      candidates.push(
        { path: path.join(env.LOCALAPPDATA, 'agy-proxy', 'mihomo.exe'), source: 'agy-proxy' },
        {
          path: path.join(env.LOCALAPPDATA, 'Programs', 'Clash Verge', 'verge-mihomo.exe'),
          source: 'clash-verge',
        },
      )
    }
    if (env.ProgramFiles) {
      candidates.push({
        path: path.join(env.ProgramFiles, 'Clash Verge', 'verge-mihomo.exe'),
        source: 'clash-verge',
      })
    }
  } else {
    candidates.push(
      { path: path.join(homeDir, '.local', 'share', 'agy-proxy', 'mihomo'), source: 'agy-proxy' },
      { path: '/usr/local/bin/mihomo', source: 'path' },
      { path: '/usr/bin/mihomo', source: 'path' },
    )
  }

  for (const cand of candidates) {
    if (await isFile(cand.path)) return cand
  }

  const pathVar = env.PATH ?? env.Path ?? ''
  const sep = platform === 'win32' ? ';' : ':'
  const names = [`mihomo${ext}`, `verge-mihomo${ext}`, `clash-meta${ext}`]
  for (const dir of pathVar.split(sep)) {
    const trimmed = dir.trim()
    if (!trimmed) continue
    for (const name of names) {
      const full = path.join(trimmed, name)
      if (await isFile(full)) return { path: full, source: 'path' }
    }
  }
  return null
}

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.once('error', () => resolve(false))
    server.once('listening', () => {
      server.close(() => resolve(true))
    })
    server.listen(port, '127.0.0.1')
  })
}

async function pickFreePort(preferred: number): Promise<number> {
  for (let p = preferred; p < preferred + 20 && p <= 65535; p++) {
    if (await isPortFree(p)) return p
  }
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : preferred
      server.close(() => resolve(port))
    })
  })
}

function waitForTcpReady(port: number, timeoutMs = 6_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve) => {
    const attempt = () => {
      const socket = net.connect({ host: '127.0.0.1', port })
      socket.once('connect', () => {
        socket.destroy()
        resolve(true)
      })
      socket.once('error', () => {
        socket.destroy()
        if (Date.now() >= deadline) resolve(false)
        else setTimeout(attempt, 120)
      })
    }
    attempt()
  })
}

export function applyDedicatedProxyToEnv(
  env: Env,
  proxyUrl: string,
  noProxy: string,
  platform: Platform,
): Env {
  const out = { ...env }
  for (const key of PROXY_ENV_KEYS) {
    deleteEnv(out, key, platform)
    deleteEnv(out, key.toLowerCase(), platform)
  }
  const pairs: Array<[string, string]> = [
    ['HTTP_PROXY', proxyUrl],
    ['HTTPS_PROXY', proxyUrl],
    ['ALL_PROXY', proxyUrl],
  ]
  const cleanNoProxy = noProxy.trim() || DEFAULT_ANTIGRAVITY_NO_PROXY
  pairs.push(['NO_PROXY', cleanNoProxy])
  for (const [k, v] of pairs) {
    out[k] = v
    if (platform !== 'win32') out[k.toLowerCase()] = v
  }
  return out
}

function isShareLinksInput(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed) return false
  if (/^\s*proxies\s*:/m.test(trimmed)) return true
  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0)
  if (lines.length === 0) return false
  // Single http(s):// line is treated as a subscription URL unless there are multiple lines.
  if (lines.length === 1 && /^https?:\/\//i.test(lines[0]!.trim())) return false
  return lines.some((l) =>
    SHARE_LINK_PREFIXES.some((prefix) => l.trim().toLowerCase().startsWith(prefix)),
  )
}

export interface AntigravityProxyServiceDeps {
  dataDir: string
  platform: Platform
  homeDir?: string
  env?: () => Env
  net: Fetch
  log(level: 'info' | 'warn' | 'error', message: string): void
}

/**
 * Manages Google Antigravity's dedicated proxy / subscription configuration and optional isolated
 * non-TUN Mihomo sidecar. Only affects `antigravity` / `antigravity~*` agents.
 */
export class AntigravityProxyService {
  private readonly dir: string
  private readonly statePath: string
  private readonly runtimeYamlPath: string
  private state: PersistedProxyState = {
    version: 1,
    config: { ...DEFAULT_ANTIGRAVITY_PROXY_CONFIG, accountProxies: {} },
    nodes: [],
    rawYamlProxies: [],
    subscriptionUpdatedAt: null,
  }
  private loaded = false
  private child: ChildProcess | null = null
  private sidecarPort: number | null = null
  private controllerPort: number | null = null
  private subscriptionError: string | null = null
  private sidecarError: string | null = null
  private probeResult: AntigravityProxyProbe | null = null

  constructor(private readonly deps: AntigravityProxyServiceDeps) {
    this.dir = path.join(deps.dataDir, 'antigravity-proxy')
    this.statePath = path.join(this.dir, 'state.json')
    this.runtimeYamlPath = path.join(this.dir, 'runtime.yaml')
  }

  async init(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const raw = JSON.parse(await readFile(this.statePath, 'utf8')) as Partial<PersistedProxyState>
      if (raw && typeof raw === 'object' && raw.config) {
        this.state = {
          version: 1,
          config: {
            mode:
              raw.config.mode === 'custom' || raw.config.mode === 'subscription'
                ? raw.config.mode
                : 'inherit',
            customUrl: typeof raw.config.customUrl === 'string' ? raw.config.customUrl : '',
            noProxy:
              typeof raw.config.noProxy === 'string' && raw.config.noProxy.trim()
                ? raw.config.noProxy
                : DEFAULT_ANTIGRAVITY_NO_PROXY,
            subscriptionUrl:
              typeof raw.config.subscriptionUrl === 'string' ? raw.config.subscriptionUrl : '',
            selectedNode:
              typeof raw.config.selectedNode === 'string' && raw.config.selectedNode.trim()
                ? raw.config.selectedNode.trim()
                : null,
            localPort:
              typeof raw.config.localPort === 'number' &&
              Number.isInteger(raw.config.localPort) &&
              raw.config.localPort >= 1024 &&
              raw.config.localPort <= 65535
                ? raw.config.localPort
                : DEFAULT_ANTIGRAVITY_LOCAL_PORT,
            accountProxies:
              raw.config.accountProxies && typeof raw.config.accountProxies === 'object'
                ? { ...raw.config.accountProxies }
                : {},
          },
          nodes: Array.isArray(raw.nodes) ? raw.nodes : [],
          rawYamlProxies: Array.isArray(raw.rawYamlProxies) ? raw.rawYamlProxies : [],
          subscriptionUpdatedAt:
            typeof raw.subscriptionUpdatedAt === 'number' ? raw.subscriptionUpdatedAt : null,
        }
      }
    } catch {
      // Fresh state
    }

    if (this.state.config.mode === 'subscription' && this.state.rawYamlProxies.length > 0) {
      await this.ensureSidecar().catch(() => {})
    }
  }

  private async persist(): Promise<void> {
    await mkdir(this.dir, { recursive: true })
    const tmp = `${this.statePath}.tmp.${process.pid}`
    await writeFile(tmp, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 })
    await replaceFileSafe(tmp, this.statePath, this.deps.platform)
  }

  /** Effective default proxy URL for Antigravity, or null when inheriting global settings. */
  effectiveProxyUrl(): string | null {
    const { mode, customUrl } = this.state.config
    if (mode === 'custom') {
      const trimmed = customUrl.trim()
      return trimmed || null
    }
    if (mode === 'subscription' && this.child && this.sidecarPort !== null) {
      return `http://127.0.0.1:${this.sidecarPort}`
    }
    return null
  }

  /** Effective proxy URL for a specific Antigravity agent (per-account override wins). */
  proxyUrlForAgent(agentId: AgentId): string | null {
    if (harnessOf(agentId) !== 'antigravity') return null
    const override = this.state.config.accountProxies[agentId]?.trim()
    if (override) return override
    return this.effectiveProxyUrl()
  }

  /** Injects Antigravity-only proxy variables into launch env; leaves all other agents untouched. */
  applyLaunchEnv(agentId: AgentId, env: Env): Env {
    const proxyUrl = this.proxyUrlForAgent(agentId)
    if (!proxyUrl) return env
    return applyDedicatedProxyToEnv(env, proxyUrl, this.state.config.noProxy, this.deps.platform)
  }

  async status(): Promise<AntigravityProxyStatus> {
    await this.init()
    const core = await findMihomoBinary(
      this.deps.platform,
      this.deps.dataDir,
      this.deps.homeDir ?? os.homedir(),
      this.deps.env?.() ?? process.env,
    )
    return {
      config: {
        ...this.state.config,
        accountProxies: { ...this.state.config.accountProxies },
      },
      running: this.child !== null && this.sidecarPort !== null,
      effectiveProxyUrl: this.effectiveProxyUrl(),
      sidecarPort: this.sidecarPort,
      mihomoPath: core?.path ?? null,
      mihomoSource: core?.source ?? null,
      nodes: [...this.state.nodes],
      subscriptionUpdatedAt: this.state.subscriptionUpdatedAt,
      subscriptionError: this.subscriptionError,
      sidecarError: this.sidecarError,
      probe: this.probeResult,
    }
  }

  async save(input: AntigravityProxySaveInput): Promise<AntigravityProxyStatus> {
    await this.init()
    const prev = this.state.config
    const next: AntigravityProxyConfig = {
      mode: input.mode ?? prev.mode,
      customUrl: input.customUrl !== undefined ? input.customUrl.trim() : prev.customUrl,
      noProxy:
        input.noProxy !== undefined
          ? input.noProxy.trim() || DEFAULT_ANTIGRAVITY_NO_PROXY
          : prev.noProxy,
      subscriptionUrl:
        input.subscriptionUrl !== undefined ? input.subscriptionUrl.trim() : prev.subscriptionUrl,
      selectedNode: input.selectedNode !== undefined ? input.selectedNode : prev.selectedNode,
      localPort: input.localPort !== undefined ? input.localPort : prev.localPort,
      accountProxies:
        input.accountProxies !== undefined
          ? Object.fromEntries(
              Object.entries(input.accountProxies)
                .map(([k, v]) => [k, v.trim()] as const)
                .filter(([, v]) => v.length > 0),
            )
          : prev.accountProxies,
    }
    this.state.config = next
    this.probeResult = null

    if (next.mode !== 'subscription') {
      await this.stopSidecar()
      this.sidecarError = null
      await this.persist()
      return this.status()
    }

    // If the user pasted raw YAML or share links directly in subscriptionUrl, parse immediately.
    if (next.subscriptionUrl && isShareLinksInput(next.subscriptionUrl)) {
      const parsed = parseSubscriptionContent(next.subscriptionUrl)
      if (parsed.nodes.length === 0) {
        this.subscriptionError = 'No valid proxy nodes found in pasted content'
      } else {
        this.subscriptionError = null
        this.state.nodes = parsed.nodes
        this.state.rawYamlProxies = parsed.rawYamlProxies
        this.state.subscriptionUpdatedAt = Date.now()
        if (
          !this.state.config.selectedNode ||
          !parsed.nodes.some((n) => n.name === this.state.config.selectedNode)
        ) {
          this.state.config.selectedNode = parsed.nodes[0]!.name
        }
      }
    } else if (
      next.subscriptionUrl &&
      (next.subscriptionUrl !== prev.subscriptionUrl || this.state.nodes.length === 0)
    ) {
      await this.fetchAndParseSubscription(next.subscriptionUrl)
    }

    await this.persist()
    if (this.state.rawYamlProxies.length > 0) {
      await this.restartSidecar()
    }
    return this.status()
  }

  private async fetchAndParseSubscription(source: string): Promise<void> {
    this.subscriptionError = null
    if (isShareLinksInput(source)) {
      const parsed = parseSubscriptionContent(source)
      if (parsed.nodes.length === 0) {
        this.subscriptionError = 'No valid proxy nodes found'
        return
      }
      this.state.nodes = parsed.nodes
      this.state.rawYamlProxies = parsed.rawYamlProxies
      this.state.subscriptionUpdatedAt = Date.now()
      if (
        !this.state.config.selectedNode ||
        !parsed.nodes.some((n) => n.name === this.state.config.selectedNode)
      ) {
        this.state.config.selectedNode = parsed.nodes[0]!.name
      }
      return
    }

    const parsedUrl = URL.parse(source)
    if (!parsedUrl || (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:')) {
      this.subscriptionError = 'Subscription URL must start with http:// or https://'
      return
    }

    try {
      const res = await this.deps.net(source, {
        method: 'GET',
        headers: {
          'User-Agent': 'clash-verge/v2.0.0 mihomo/1.19.0',
          Accept: '*/*',
        },
        signal: AbortSignal.timeout(20_000),
      })
      if (!res.ok) {
        this.subscriptionError = `HTTP ${res.status} while fetching subscription`
        return
      }
      const body = await res.text()
      const parsed = parseSubscriptionContent(body)
      if (parsed.nodes.length === 0) {
        this.subscriptionError = 'Subscription fetched, but no supported proxy nodes were found'
        return
      }
      this.state.nodes = parsed.nodes
      this.state.rawYamlProxies = parsed.rawYamlProxies
      this.state.subscriptionUpdatedAt = Date.now()
      if (
        !this.state.config.selectedNode ||
        !parsed.nodes.some((n) => n.name === this.state.config.selectedNode)
      ) {
        this.state.config.selectedNode = parsed.nodes[0]!.name
      }
      this.deps.log('info', `Antigravity subscription updated: ${parsed.nodes.length} nodes parsed`)
    } catch (error) {
      this.subscriptionError = (error as Error).message || 'Failed to fetch subscription'
    }
  }

  async refreshSubscription(overrideUrl?: string): Promise<AntigravityProxyStatus> {
    await this.init()
    const source = (overrideUrl ?? this.state.config.subscriptionUrl).trim()
    if (!source) {
      this.subscriptionError = 'Please enter a subscription URL or node links first'
      return this.status()
    }
    if (overrideUrl !== undefined) {
      this.state.config.subscriptionUrl = source
    }
    await this.fetchAndParseSubscription(source)
    await this.persist()
    if (this.state.config.mode === 'subscription' && this.state.rawYamlProxies.length > 0) {
      await this.restartSidecar()
    }
    return this.status()
  }

  async selectNode(nodeName: string): Promise<AntigravityProxyStatus> {
    await this.init()
    const trimmed = nodeName.trim()
    if (!this.state.nodes.some((n) => n.name === trimmed)) {
      throw new Error(`Node not found in subscription: ${trimmed}`)
    }
    this.state.config.selectedNode = trimmed
    this.probeResult = null
    await this.persist()

    if (this.state.config.mode === 'subscription') {
      if (this.child && this.controllerPort !== null) {
        try {
          const res = await fetch(`http://127.0.0.1:${this.controllerPort}/proxies/GLOBAL`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: trimmed }),
            signal: AbortSignal.timeout(4_000),
          })
          if (!res.ok) await this.restartSidecar()
        } catch {
          await this.restartSidecar()
        }
      } else if (this.state.rawYamlProxies.length > 0) {
        await this.ensureSidecar()
      }
    }
    return this.status()
  }

  private async ensureSidecar(): Promise<void> {
    if (this.child && this.sidecarPort !== null) return
    await this.restartSidecar()
  }

  private async restartSidecar(): Promise<void> {
    await this.stopSidecar()
    this.sidecarError = null
    if (this.state.rawYamlProxies.length === 0) {
      this.sidecarError = 'No proxy nodes loaded from subscription'
      return
    }
    const core = await findMihomoBinary(
      this.deps.platform,
      this.deps.dataDir,
      this.deps.homeDir ?? os.homedir(),
      this.deps.env?.() ?? process.env,
    )
    if (!core) {
      this.sidecarError = 'Mihomo core binary not found; click "Install Mihomo Core" to download it'
      return
    }

    const mixedPort = await pickFreePort(this.state.config.localPort)
    const ctlPort = await pickFreePort(mixedPort + 100)
    const interfaceName = await detectMacPhysicalEgressInterface(this.deps.platform)
    const yaml = buildMihomoRuntimeYaml({
      mixedPort,
      controllerPort: ctlPort,
      nodes: this.state.nodes,
      rawYamlProxies: this.state.rawYamlProxies,
      selectedNode: this.state.config.selectedNode,
      interfaceName,
    })

    await mkdir(this.dir, { recursive: true })
    await writeFile(this.runtimeYamlPath, yaml, { mode: 0o600 })

    let stderrTail = ''
    const child = spawn(core.path, ['-d', this.dir, '-f', this.runtimeYamlPath], {
      cwd: this.dir,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-1000)
    })
    child.once('exit', (code) => {
      if (this.child === child) {
        this.child = null
        this.sidecarPort = null
        this.controllerPort = null
        if (code && code !== 0) {
          this.sidecarError = stderrTail.trim() || `Mihomo exited with code ${code}`
        }
      }
    })

    this.child = child
    this.sidecarPort = mixedPort
    this.controllerPort = ctlPort

    const ready = await waitForTcpReady(mixedPort, 6_000)
    if (!ready || this.child !== child) {
      await this.stopSidecar()
      this.sidecarError =
        stderrTail.trim() || `Mihomo failed to start listening on 127.0.0.1:${mixedPort}`
      return
    }
    this.deps.log(
      'info',
      `Antigravity dedicated mihomo sidecar listening on 127.0.0.1:${mixedPort}`,
    )
  }

  async stopSidecar(): Promise<void> {
    const proc = this.child
    this.child = null
    this.sidecarPort = null
    this.controllerPort = null
    if (!proc) return
    await new Promise<void>((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        resolve()
      }
      proc.once('exit', done)
      try {
        proc.kill('SIGTERM')
      } catch {
        done()
        return
      }
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL')
        } catch {
          // Ignore
        }
        done()
      }, 2_000)
      timer.unref?.()
    })
  }

  async installMihomoCore(): Promise<AntigravityProxyStatus> {
    await this.init()
    const { platform } = this.deps
    const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
    const osTag = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'darwin' : 'linux'
    const suffix = platform === 'win32' ? '.zip' : '.gz'

    const releaseRes = await this.deps.net(
      'https://api.github.com/repos/MetaCubeX/mihomo/releases/latest',
      {
        headers: {
          'User-Agent': 'Kettu-Antigravity-Proxy',
          Accept: 'application/vnd.github+json',
        },
        signal: AbortSignal.timeout(20_000),
      },
    )
    if (!releaseRes.ok) {
      throw new Error(`Failed to fetch Mihomo release metadata (HTTP ${releaseRes.status})`)
    }
    const release = (await releaseRes.json()) as {
      assets?: Array<{ name?: string; browser_download_url?: string }>
    }
    const assets = release.assets ?? []
    const preferredPrefix = `mihomo-${osTag}-${arch}-`
    const asset =
      assets.find(
        (a) =>
          typeof a.name === 'string' &&
          a.name.startsWith(preferredPrefix) &&
          a.name.endsWith(suffix) &&
          !a.name.includes('compatible') &&
          !a.name.includes('go120') &&
          !a.name.includes('cgo'),
      ) ??
      assets.find(
        (a) =>
          typeof a.name === 'string' &&
          a.name.startsWith(preferredPrefix) &&
          a.name.endsWith(suffix),
      )
    if (!asset?.browser_download_url || !asset.name) {
      throw new Error(`No Mihomo release asset found for ${osTag}/${arch}`)
    }

    const binRes = await this.deps.net(asset.browser_download_url, {
      headers: { 'User-Agent': 'Kettu-Antigravity-Proxy' },
      signal: AbortSignal.timeout(120_000),
    })
    if (!binRes.ok) {
      throw new Error(`Failed to download ${asset.name} (HTTP ${binRes.status})`)
    }
    const archiveBytes = Buffer.from(await binRes.arrayBuffer())
    await mkdir(this.dir, { recursive: true })
    const ext = platform === 'win32' ? '.exe' : ''
    const dstPath = path.join(this.dir, `mihomo${ext}`)

    if (platform === 'win32') {
      const zipPath = path.join(this.dir, `mihomo-download-${process.pid}.zip`)
      const extractDir = path.join(this.dir, `extract-${process.pid}`)
      await writeFile(zipPath, archiveBytes)
      try {
        await execFileAsync(
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
          ],
          { windowsHide: true, timeout: 60_000 },
        )
        const exeName = asset.name.replace(/\.zip$/i, '.exe')
        const extracted = path.join(extractDir, exeName)
        await replaceFileSafe(extracted, dstPath, platform)
      } finally {
        await rm(zipPath, { force: true }).catch(() => {})
        await rm(extractDir, { recursive: true, force: true }).catch(() => {})
      }
    } else {
      const unpacked = zlib.gunzipSync(archiveBytes)
      const tmp = `${dstPath}.tmp.${process.pid}`
      await writeFile(tmp, unpacked, { mode: 0o755 })
      await chmod(tmp, 0o755)
      await rename(tmp, dstPath)
    }

    this.sidecarError = null
    this.deps.log('info', `Installed Mihomo core at ${dstPath}`)
    if (this.state.config.mode === 'subscription' && this.state.rawYamlProxies.length > 0) {
      await this.restartSidecar()
    }
    return this.status()
  }

  async probe(): Promise<AntigravityProxyStatus> {
    await this.init()
    const proxyUrl = this.effectiveProxyUrl()
    const probeEnv: Env = proxyUrl
      ? applyDedicatedProxyToEnv({}, proxyUrl, this.state.config.noProxy, this.deps.platform)
      : (this.deps.env?.() ?? {})
    const fetcher = proxyFetch(() => probeEnv, this.deps.platform)

    const checkedAt = Date.now()
    let egressIp: string | null = null
    let egressCountry: string | null = null
    let antigravityApiOk: boolean | null
    let latencyMs: number | null = null
    let detail: string

    const t0 = Date.now()
    try {
      const googleRes = await fetcher('https://daily-cloudcode-pa.googleapis.com/', {
        method: 'GET',
        signal: AbortSignal.timeout(8_000),
      })
      latencyMs = Date.now() - t0
      // Any HTTP response (including 401/403/404) confirms TLS reachability to Google Antigravity.
      antigravityApiOk = googleRes.status > 0
      detail = `Google Antigravity reachable (HTTP ${googleRes.status}, ${latencyMs}ms)`
    } catch (error) {
      antigravityApiOk = false
      detail = `Antigravity endpoint unreachable: ${(error as Error).message}`
    }

    try {
      const geoRes = await fetcher('https://api.ip.sb/geoip', {
        method: 'GET',
        headers: { 'User-Agent': 'curl/8.5.0' },
        signal: AbortSignal.timeout(6_000),
      })
      if (geoRes.ok) {
        const geo = (await geoRes.json()) as {
          ip?: unknown
          country_code?: unknown
          country?: unknown
        }
        if (typeof geo.ip === 'string') egressIp = geo.ip
        if (typeof geo.country_code === 'string') egressCountry = geo.country_code.toUpperCase()
      }
    } catch {
      // GeoIP lookup is best-effort
    }

    const regionBlocked = egressCountry !== null && RESTRICTED_COUNTRIES.has(egressCountry)
    this.probeResult = {
      checkedAt,
      ok: antigravityApiOk === true && !regionBlocked,
      proxyUrl,
      latencyMs,
      egressIp,
      egressCountry,
      regionBlocked,
      antigravityApiOk,
      detail: regionBlocked
        ? `Egress region ${egressCountry} is restricted by Google Antigravity`
        : detail,
    }
    return this.status()
  }

  async stop(): Promise<void> {
    await this.stopSidecar()
  }
}
