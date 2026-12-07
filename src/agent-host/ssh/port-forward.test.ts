import { describe, expect, it } from 'vitest'
import { parseRemoteListeningPorts } from './port-forward'

describe('SSH remote port probe parser', () => {
  it('parses Linux ss -tlnp output', () => {
    const sample = [
      '__FMT_SS__',
      'State   Recv-Q Send-Q Local Address:Port Peer Address:Port Process',
      'LISTEN  0      511    127.0.0.1:3000     0.0.0.0:*         users:(("node",pid=4120,fd=19))',
      'LISTEN  0      128    [::]:8080          [::]:*            users:(("uvicorn",pid=998,fd=7))',
    ].join('\n')
    expect(parseRemoteListeningPorts(sample)).toEqual([
      { port: 3000, bindAddress: '127.0.0.1', pid: 4120, process: 'node', command: 'node' },
      { port: 8080, bindAddress: '::', pid: 998, process: 'uvicorn', command: 'uvicorn' },
    ])
  })

  it('parses macOS lsof -nP -iTCP -sTCP:LISTEN output', () => {
    const sample = [
      '__FMT_LSOF__',
      'COMMAND   PID   USER   FD   TYPE DEVICE SIZE/OFF NODE NAME',
      'vite    12345 elliot   22u  IPv4 0x1234      0t0  TCP 127.0.0.1:5173 (LISTEN)',
      'python3 23456 elliot   10u  IPv6 0x5678      0t0  TCP [::1]:8000 (LISTEN)',
    ].join('\n')
    expect(parseRemoteListeningPorts(sample)).toEqual([
      { port: 5173, bindAddress: '127.0.0.1', pid: 12345, process: 'vite', command: 'vite' },
      { port: 8000, bindAddress: '::1', pid: 23456, process: 'python3', command: 'python3' },
    ])
  })
})
