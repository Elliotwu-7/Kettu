import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AntigravityProxyService,
  applyDedicatedProxyToEnv,
  buildMihomoRuntimeYaml,
  findMihomoBinary,
  parseSubscriptionContent,
} from './antigravity-proxy'

const temps: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-proxy-'))
  temps.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('antigravity-proxy', () => {
  it('parses Clash/Mihomo YAML subscriptions (both block and flow syntax)', () => {
    const yaml = `
mixed-port: 7890
proxies:
  - name: "US-West-01"
    type: trojan
    server: us1.example.com
    port: 443
    password: secret
    sni: us1.example.com
  - { name: SG-02, type: ss, server: sg2.example.com, port: 8388, cipher: aes-256-gcm, password: pass }
  - name: "US-West-01"
    type: vless
    server: us2.example.com
    port: 443
    uuid: 11111111-1111-1111-1111-111111111111
proxy-groups:
  - name: Proxy
    type: select
`
    const parsed = parseSubscriptionContent(yaml)
    expect(parsed.nodes).toEqual([
      { name: 'US-West-01', type: 'trojan', server: 'us1.example.com', port: 443 },
      { name: 'SG-02', type: 'ss', server: 'sg2.example.com', port: 8388 },
      { name: 'US-West-01 (2)', type: 'vless', server: 'us2.example.com', port: 443 },
    ])
    expect(parsed.rawYamlProxies).toHaveLength(3)

    const runtime = buildMihomoRuntimeYaml({
      mixedPort: 17891,
      controllerPort: 17991,
      nodes: parsed.nodes,
      rawYamlProxies: parsed.rawYamlProxies,
      selectedNode: 'SG-02',
      interfaceName: 'en0',
    })
    expect(runtime).toContain('mixed-port: 17891')
    expect(runtime).toContain('bind-address: 127.0.0.1')
    expect(runtime).toContain('mode: global')
    expect(runtime).toContain('interface-name: "en0"')
    expect(runtime).toContain('dns:')
    expect(runtime).toContain('enhanced-mode: redir-host')
    expect(runtime).toContain('- 223.5.5.5')
    expect(runtime).not.toContain('tun:')
    const globalIdx = runtime.indexOf('name: GLOBAL')
    const sgIdx = runtime.indexOf('"SG-02"', globalIdx)
    const usIdx = runtime.indexOf('"US-West-01"', globalIdx)
    expect(sgIdx).toBeGreaterThan(globalIdx)
    expect(sgIdx).toBeLessThan(usIdx)
  })

  it('parses Base64-encoded and plain share URIs (vless, vmess, trojan, ss, hysteria2)', () => {
    const vmessPayload = Buffer.from(
      JSON.stringify({
        v: '2',
        ps: 'JP-VMess',
        add: 'jp.example.com',
        port: '443',
        id: '22222222-2222-2222-2222-222222222222',
        aid: '0',
        net: 'ws',
        path: '/ws',
        host: 'jp.example.com',
        tls: 'tls',
      }),
    ).toString('base64')
    const ssCreds = Buffer.from('aes-256-gcm:my-pass').toString('base64')
    const lines = [
      `vless://33333333-3333-3333-3333-333333333333@us.example.com:443?security=reality&sni=www.example.com&pbk=PUBKEY&fp=chrome#US-Reality`,
      `vmess://${vmessPayload}`,
      `trojan://tr-pass@sg.example.com:443?sni=sg.example.com#SG-Trojan`,
      `ss://${ssCreds}@uk.example.com:8388#UK-SS`,
      `hysteria2://hy-pass@de.example.com:8443?sni=de.example.com#DE-HY2`,
    ].join('\n')

    const b64 = Buffer.from(lines, 'utf8').toString('base64')
    const parsed = parseSubscriptionContent(b64)
    expect(parsed.nodes.map((n) => `${n.name}:${n.type}:${n.port}`)).toEqual([
      'US-Reality:vless:443',
      'JP-VMess:vmess:443',
      'SG-Trojan:trojan:443',
      'UK-SS:ss:8388',
      'DE-HY2:hysteria2:8443',
    ])
    expect(parsed.rawYamlProxies[0]).toContain('reality-opts:')
    expect(parsed.rawYamlProxies[1]).toContain('ws-opts:')
    expect(parsed.rawYamlProxies[4]).toContain('type: "hysteria2"')
  })

  it('injects Antigravity-only proxy env with per-account overrides on POSIX and Windows', async () => {
    const posix = applyDedicatedProxyToEnv(
      { PATH: '/usr/bin', https_proxy: 'http://127.0.0.1:7890' },
      'http://127.0.0.1:17891',
      'localhost,127.0.0.1',
      'darwin',
    )
    expect(posix.HTTPS_PROXY).toBe('http://127.0.0.1:17891')
    expect(posix.https_proxy).toBe('http://127.0.0.1:17891')
    expect(posix.ALL_PROXY).toBe('http://127.0.0.1:17891')

    const win = applyDedicatedProxyToEnv(
      { Path: 'C:\\Windows', https_proxy: 'http://127.0.0.1:7890' },
      'http://127.0.0.1:17891',
      '',
      'win32',
    )
    expect(win.HTTPS_PROXY).toBe('http://127.0.0.1:17891')
    expect(win.https_proxy).toBeUndefined()

    const dataDir = await makeTempDir()
    const svc = new AntigravityProxyService({
      dataDir,
      platform: 'darwin',
      net: fetch,
      log: () => {},
    })
    await svc.save({
      mode: 'custom',
      customUrl: 'http://127.0.0.1:17891',
      accountProxies: { 'antigravity~tony': 'socks5://127.0.0.1:17892' },
    })

    // Non-antigravity agents are completely untouched
    const codexEnv = svc.applyLaunchEnv('codex', { HTTPS_PROXY: 'http://127.0.0.1:7890' })
    expect(codexEnv.HTTPS_PROXY).toBe('http://127.0.0.1:7890')

    // Default antigravity uses customUrl
    const agyEnv = svc.applyLaunchEnv('antigravity', { HTTPS_PROXY: 'http://127.0.0.1:7890' })
    expect(agyEnv.HTTPS_PROXY).toBe('http://127.0.0.1:17891')

    // Per-account override wins for antigravity~tony
    const tonyEnv = svc.applyLaunchEnv('antigravity~tony', { HTTPS_PROXY: 'http://127.0.0.1:7890' })
    expect(tonyEnv.HTTPS_PROXY).toBe('socks5://127.0.0.1:17892')
    await svc.stop()
  })

  it('discovers Mihomo binaries on Windows APPDATA/LOCALAPPDATA and fetches HTTP subscriptions', async () => {
    const root = await makeTempDir()
    const appData = path.join(root, 'AppData', 'Roaming')
    const binPath = path.join(appData, 'agy-proxy', 'mihomo.exe')
    await mkdir(path.dirname(binPath), { recursive: true })
    await writeFile(binPath, 'fake-exe')

    const found = await findMihomoBinary('win32', path.join(root, 'data'), root, {
      APPDATA: appData,
    })
    expect(found).toEqual({ path: binPath, source: 'agy-proxy' })

    const fakeFetch: typeof fetch = async () =>
      new Response(
        `proxies:\n  - name: "US-Clean"\n    type: trojan\n    server: us.example.com\n    port: 443\n    password: p\n`,
        { status: 200 },
      )
    const svc = new AntigravityProxyService({
      dataDir: path.join(root, 'data'),
      platform: 'darwin',
      homeDir: root,
      env: () => ({ PATH: '' }),
      net: fakeFetch,
      log: () => {},
    })
    const status = await svc.refreshSubscription('https://sub.example.com/clash.yaml')
    expect(status.subscriptionError).toBeNull()
    expect(status.nodes).toHaveLength(1)
    expect(status.nodes[0]?.name).toBe('US-Clean')
    expect(status.config.selectedNode).toBe('US-Clean')
    await svc.stop()
  })

  it('decodes YAML 8-digit \\U unicode escapes in double-quoted proxy names', () => {
    const yaml = `
proxies:
  - name: "\\U0001F1FA\\U0001F1F8 美国 · 加州"
    type: vless
    server: us.example.com
    port: 443
    uuid: 11111111-1111-1111-1111-111111111111
  - name: "\\\\U0001F1FA literal"
    type: ss
    server: lit.example.com
    port: 8388
    cipher: aes-256-gcm
    password: secret
`
    const parsed = parseSubscriptionContent(yaml)
    expect(parsed.nodes.map((n) => n.name)).toEqual(['🇺🇸 美国 · 加州', '\\U0001F1FA literal'])
  })
})
