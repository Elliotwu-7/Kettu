// Remote listening-port parser and local TCP port-forwarding manager over existing ssh2 connections.
// Inspired by Open Vetta's Remote SSH Port Mapping panel (ADR 0124).

import net from 'node:net'
import { randomBytes } from 'node:crypto'
import type { Client } from 'ssh2'

export interface RemoteListeningPort {
  port: number
  bindAddress: string
  pid: number | null
  process: string
  command: string
}

export interface ActivePortForward {
  id: string
  serverId: string
  serverAlias: string
  remoteHost: string
  remotePort: number
  localPort: number
  previewUrl: string
  createdAt: number
}

/** Portable POSIX shell snippet that probes TCP LISTEN sockets on both Linux (`ss`/`netstat`) and macOS (`lsof`). */
export const REMOTE_PORT_PROBE_COMMAND = [
  'if command -v ss >/dev/null 2>&1; then',
  '  echo "__FMT_SS__"; ss -tlnp 2>/dev/null || ss -tln 2>/dev/null;',
  'elif command -v lsof >/dev/null 2>&1; then',
  '  echo "__FMT_LSOF__"; lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null;',
  'elif command -v netstat >/dev/null 2>&1; then',
  '  echo "__FMT_NETSTAT__"; netstat -tlnp 2>/dev/null || netstat -tln 2>/dev/null;',
  'fi',
].join(' ')

/** Parses stdout from `REMOTE_PORT_PROBE_COMMAND` into normalized deduplicated listening port rows. */
export function parseRemoteListeningPorts(stdout: string): RemoteListeningPort[] {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const seen = new Map<string, RemoteListeningPort>()

  const add = (item: RemoteListeningPort) => {
    if (!Number.isInteger(item.port) || item.port < 1 || item.port > 65535) return
    const key = `${item.port}:${item.pid ?? ''}`
    if (!seen.has(key)) seen.set(key, item)
  }

  let mode: 'ss' | 'lsof' | 'netstat' = 'ss'
  for (const line of lines) {
    if (line === '__FMT_SS__') {
      mode = 'ss'
      continue
    }
    if (line === '__FMT_LSOF__') {
      mode = 'lsof'
      continue
    }
    if (line === '__FMT_NETSTAT__') {
      mode = 'netstat'
      continue
    }

    if (mode === 'ss') {
      if (line.startsWith('State') || !line.startsWith('LISTEN')) continue
      const cols = line.split(/\s+/)
      const localAddr = cols[3] ?? ''
      const portMatch = /:(\d+)$/.exec(localAddr)
      if (!portMatch) continue
      const port = Number(portMatch[1])
      const bindAddress = localAddr.slice(0, portMatch.index) || '0.0.0.0'
      const procMatch = /users:\(\("([^"]+)",pid=(\d+)/.exec(line)
      add({
        port,
        bindAddress: bindAddress.replace(/^\[|\]$/g, ''),
        pid: procMatch ? Number(procMatch[2]) : null,
        process: procMatch ? procMatch[1]! : 'unknown',
        command: procMatch ? procMatch[1]! : localAddr,
      })
    } else if (mode === 'lsof') {
      if (line.startsWith('COMMAND')) continue
      const cols = line.split(/\s+/)
      if (cols.length < 9) continue
      const process = cols[0] ?? 'unknown'
      const pid = /^\d+$/.test(cols[1] ?? '') ? Number(cols[1]) : null
      const nameCol = cols[cols.length - 1] === '(LISTEN)' ? cols[cols.length - 2] : cols[cols.length - 1]
      const portMatch = /:(\d+)$/.exec(nameCol ?? '')
      if (!portMatch) continue
      const port = Number(portMatch[1])
      const bindAddress = (nameCol ?? '').slice(0, portMatch.index).replace(/^\[|\]$/g, '') || '*'
      add({ port, bindAddress, pid, process, command: process })
    } else if (mode === 'netstat') {
      if (!/^tcp/i.test(line) || !line.includes('LISTEN')) continue
      const cols = line.split(/\s+/)
      const localAddr = cols[3] ?? ''
      const portMatch = /:(\d+)$/.exec(localAddr)
      if (!portMatch) continue
      const port = Number(portMatch[1])
      const bindAddress = localAddr.slice(0, portMatch.index) || '0.0.0.0'
      const pidProg = cols[6] ?? ''
      const ppMatch = /^(\d+)\/(.+)$/.exec(pidProg)
      add({
        port,
        bindAddress,
        pid: ppMatch ? Number(ppMatch[1]) : null,
        process: ppMatch ? ppMatch[2]! : 'unknown',
        command: ppMatch ? ppMatch[2]! : localAddr,
      })
    }
  }

  return [...seen.values()].sort((a, b) => a.port - b.port)
}

interface ManagedTunnel {
  info: ActivePortForward
  server: net.Server
  sockets: Set<net.Socket>
}

/** Manages local `127.0.0.1:<localPort>` -> remote `<remoteHost>:<remotePort>` tunnels via ssh2 `forwardOut`. */
export class SshPortForwardManager {
  private readonly tunnels = new Map<string, ManagedTunnel>()

  list(serverId?: string): ActivePortForward[] {
    const all = [...this.tunnels.values()].map((t) => t.info)
    return serverId ? all.filter((f) => f.serverId === serverId) : all
  }

  async start(params: {
    serverId: string
    serverAlias: string
    remoteHost?: string
    remotePort: number
    localPort?: number
    openClient: () => Promise<Client>
  }): Promise<ActivePortForward> {
    const remoteHost = params.remoteHost?.trim() || '127.0.0.1'
    if (!Number.isInteger(params.remotePort) || params.remotePort < 1 || params.remotePort > 65535) {
      throw new Error(`Invalid remote port: ${params.remotePort}`)
    }
    const existing = [...this.tunnels.values()].find(
      (t) =>
        t.info.serverId === params.serverId &&
        t.info.remoteHost === remoteHost &&
        t.info.remotePort === params.remotePort,
    )
    if (existing) return existing.info

    const sockets = new Set<net.Socket>()
    const server = net.createServer((socket) => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
      void params
        .openClient()
        .then((client) => {
          client.forwardOut('127.0.0.1', socket.localPort ?? 0, remoteHost, params.remotePort, (err, stream) => {
            if (err) {
              socket.destroy()
              return
            }
            socket.pipe(stream).pipe(socket)
            stream.once('close', () => socket.destroy())
            socket.once('close', () => stream.end())
          })
        })
        .catch(() => {
          socket.destroy()
        })
    })

    const boundPort = await new Promise<number>((resolve, reject) => {
      server.once('error', reject)
      server.listen(params.localPort ?? 0, '127.0.0.1', () => {
        server.removeListener('error', reject)
        const addr = server.address()
        if (addr && typeof addr === 'object') resolve(addr.port)
        else reject(new Error('Failed to resolve bound local port.'))
      })
    })

    const id = `pf_${randomBytes(4).toString('hex')}`
    const info: ActivePortForward = {
      id,
      serverId: params.serverId,
      serverAlias: params.serverAlias,
      remoteHost,
      remotePort: params.remotePort,
      localPort: boundPort,
      previewUrl: `http://127.0.0.1:${boundPort}`,
      createdAt: Date.now(),
    }
    this.tunnels.set(id, { info, server, sockets })
    return info
  }

  async stop(id: string): Promise<boolean> {
    const tunnel = this.tunnels.get(id)
    if (!tunnel) return false
    this.tunnels.delete(id)
    for (const sock of tunnel.sockets) sock.destroy()
    await new Promise<void>((resolve) => tunnel.server.close(() => resolve()))
    return true
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.tunnels.keys()].map((id) => this.stop(id)))
  }
}
