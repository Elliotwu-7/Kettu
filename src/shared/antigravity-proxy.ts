// Shared contracts for Google Antigravity's dedicated proxy & subscription configuration.

export type AntigravityProxyMode = 'inherit' | 'custom' | 'subscription'

export interface AntigravityProxyNode {
  name: string
  type: string
  server: string
  port: number
}

export interface AntigravityProxyConfig {
  mode: AntigravityProxyMode
  /** Used when `mode === 'custom'` (e.g. `http://127.0.0.1:17891` or `socks5://127.0.0.1:17890`). */
  customUrl: string
  /** Comma-separated NO_PROXY list applied when Antigravity uses a dedicated proxy. */
  noProxy: string
  /**
   * Used when `mode === 'subscription'`: HTTP(S) Clash/Mihomo/Base64 subscription URL, or pasted
   * node share links (`vless://`, `vmess://`, `trojan://`, `ss://`, `hysteria2://`, etc.).
   */
  subscriptionUrl: string
  /** Selected node name from the parsed subscription; null picks the first node. */
  selectedNode: string | null
  /** Local mixed HTTP+SOCKS5 port for Antigravity's isolated mihomo sidecar (default 17891). */
  localPort: number
  /** Optional per-account proxy URL overrides keyed by Kettu AgentId (e.g. `antigravity~tony`). */
  accountProxies: Record<string, string>
}

export interface AntigravityProxyProbe {
  checkedAt: number
  ok: boolean
  proxyUrl: string | null
  latencyMs: number | null
  egressIp: string | null
  egressCountry: string | null
  regionBlocked: boolean
  antigravityApiOk: boolean | null
  detail: string
}

export type MihomoCoreSource = 'kettu' | 'agy-proxy' | 'clash-verge' | 'path'

export interface AntigravityProxyStatus {
  config: AntigravityProxyConfig
  running: boolean
  effectiveProxyUrl: string | null
  sidecarPort: number | null
  mihomoPath: string | null
  mihomoSource: MihomoCoreSource | null
  nodes: AntigravityProxyNode[]
  subscriptionUpdatedAt: number | null
  subscriptionError: string | null
  sidecarError: string | null
  probe: AntigravityProxyProbe | null
}

export interface AntigravityProxySaveInput {
  mode?: AntigravityProxyMode
  customUrl?: string
  noProxy?: string
  subscriptionUrl?: string
  selectedNode?: string | null
  localPort?: number
  accountProxies?: Record<string, string>
}

export const DEFAULT_ANTIGRAVITY_NO_PROXY = 'localhost,127.0.0.1,::1'
export const DEFAULT_ANTIGRAVITY_LOCAL_PORT = 17891

export const DEFAULT_ANTIGRAVITY_PROXY_CONFIG: AntigravityProxyConfig = {
  mode: 'inherit',
  customUrl: '',
  noProxy: DEFAULT_ANTIGRAVITY_NO_PROXY,
  subscriptionUrl: '',
  selectedNode: null,
  localPort: DEFAULT_ANTIGRAVITY_LOCAL_PORT,
  accountProxies: {},
}
