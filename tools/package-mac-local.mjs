#!/usr/bin/env node
// Local macOS packaging helper that signs with the persistent self-signed "Kettu Local Dev"
// certificate whenever it is present in the user's login keychain, keeping macOS TCC permissions
// (Screen Recording, Accessibility, folder access, Automation) intact across rebuilds.

import { execFileSync, spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = new Set(process.argv.slice(2))
const skipBuild = args.has('--skip-build')
const preferredIdentity = process.env.KETTU_MAC_IDENTITY?.trim() || 'Kettu Local Dev'

const cleanEnv = { ...process.env }
for (const key of [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'http_proxy',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
]) {
  delete cleanEnv[key]
}
if (!cleanEnv.NODE_OPTIONS?.includes('--max-old-space-size')) {
  cleanEnv.NODE_OPTIONS = [cleanEnv.NODE_OPTIONS, '--max-old-space-size=8192']
    .filter(Boolean)
    .join(' ')
}

function resolveMacIdentity() {
  if (process.platform !== 'darwin') return '-'
  try {
    const output = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], {
      encoding: 'utf8',
    })
    if (output.includes(`"${preferredIdentity}"`)) {
      return preferredIdentity
    }
  } catch {
    // Fall back to ad-hoc signing when keychain lookup is unavailable.
  }
  return '-'
}

function run(command, commandArgs) {
  const result = spawnSync(command, commandArgs, {
    cwd: rootDir,
    env: cleanEnv,
    stdio: 'inherit',
  })
  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }
}

const identity = resolveMacIdentity()
console.log(`[package:mac:local] Using macOS signing identity: ${identity}`)

if (!skipBuild) {
  run('pnpm', ['build'])
}

run('npx', [
  'electron-builder',
  '--dir',
  '-c.mac.icon=build/icon.png',
  '-c.electronDist=node_modules/electron/dist',
  `-c.mac.identity=${identity}`,
  ...(identity !== '-' ? ['-c.mac.timestamp=none'] : []),
])
