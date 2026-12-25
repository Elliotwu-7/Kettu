#!/usr/bin/env node
// Local macOS packaging helper that:
// 1. Auto-injects the latest merged upstream release version (e.g. v0.1.53 -> 0.1.53) when
//    package.json stays at 0.0.0, restoring package.json afterward so main never drifts.
// 2. Signs with the persistent self-signed "Kettu Local Dev" certificate whenever it is present in
//    the user's login keychain, keeping macOS TCC permissions intact across rebuilds.

import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const packageJsonPath = path.join(rootDir, 'package.json')
const argv = process.argv.slice(2)
const skipBuild = argv.includes('--skip-build')
const versionArg = argv.find((arg) => arg.startsWith('--version='))?.slice('--version='.length)
const preferredIdentity = process.env.KETTU_MAC_IDENTITY?.trim() || ''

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

function resolveAppVersion() {
  const explicit = versionArg?.trim() || process.env.KETTU_APP_VERSION?.trim()
  if (explicit) return explicit.replace(/^v/, '')

  const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8'))
  if (typeof pkg.version === 'string' && pkg.version && pkg.version !== '0.0.0') {
    return pkg.version
  }

  try {
    const tags = execFileSync(
      'git',
      ['tag', '--merged', 'HEAD', '--sort=-v:refname', 'v[0-9]*.[0-9]*.[0-9]*'],
      { cwd: rootDir, encoding: 'utf8' },
    )
    for (const line of tags.split(/\r?\n/)) {
      const match = /^v(\d+\.\d+\.\d+)$/.exec(line.trim())
      if (match) return match[1]
    }
  } catch {
    // Keep 0.0.0 if git tags are unavailable.
  }

  return typeof pkg.version === 'string' && pkg.version ? pkg.version : '0.0.0'
}

function resolveMacIdentity() {
  if (process.platform !== 'darwin') return '-'
  try {
    const output = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], {
      encoding: 'utf8',
    })
    const names = [...output.matchAll(/^\s*\d+\)\s+[0-9A-Fa-f]{40}\s+"([^"]+)"/gm)].map(
      (match) => match[1],
    )
    if (preferredIdentity) {
      const exact = names.find((name) => name === preferredIdentity)
      if (exact) return exact
      const partial = names.find((name) => name.includes(preferredIdentity))
      if (partial) return partial
    }
    // Prefer Apple-issued signing certificates so paired Macs trust the signature natively and
    // macOS Keychain "Always Allow" persists across rebuilds without repeated password prompts.
    const developerId = names.find((name) => name.startsWith('Developer ID Application:'))
    if (developerId) return developerId
    const appleDev = names.find((name) => name.startsWith('Apple Development:'))
    if (appleDev) return appleDev
    const localDev = names.find((name) => name === 'Kettu Local Dev')
    if (localDev) return localDev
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
    const error = new Error(`${command} exited with status ${result.status ?? 1}`)
    error.exitCode = result.status ?? 1
    throw error
  }
}

const appVersion = resolveAppVersion()
const identity = resolveMacIdentity()
console.log(`[package:mac:local] Using app version: ${appVersion}`)
console.log(`[package:mac:local] Using macOS signing identity: ${identity}`)

const originalPackageJson = readFileSync(packageJsonPath, 'utf8')
const currentPkgVersion = JSON.parse(originalPackageJson).version
let patchedPackageJson = false

function restorePackageJson() {
  if (!patchedPackageJson) return
  writeFileSync(packageJsonPath, originalPackageJson, 'utf8')
  patchedPackageJson = false
}

const handleSignal = (signal) => {
  restorePackageJson()
  process.exit(signal === 'SIGINT' ? 130 : 143)
}
process.on('SIGINT', handleSignal)
process.on('SIGTERM', handleSignal)

try {
  if (appVersion !== currentPkgVersion) {
    const updated = originalPackageJson.replace(
      /"version"\s*:\s*"[^"]+"/,
      `"version": "${appVersion}"`,
    )
    if (updated !== originalPackageJson) {
      writeFileSync(packageJsonPath, updated, 'utf8')
      patchedPackageJson = true
    }
  }

  if (!skipBuild) {
    run('pnpm', ['build'])
    run('pnpm', ['build:dock-tile'])
    run('pnpm', ['build:process-control'])
  }

  const needsTimestamp = identity.startsWith('Developer ID Application:')
  run('npx', [
    'electron-builder',
    '--dir',
    `-c.extraMetadata.version=${appVersion}`,
    '-c.mac.icon=build/icon.png',
    '-c.electronDist=node_modules/electron/dist',
    `-c.mac.identity=${identity}`,
    ...(identity !== '-' && !needsTimestamp ? ['-c.mac.timestamp=none'] : []),
  ])
} catch (error) {
  process.exitCode = typeof error?.exitCode === 'number' ? error.exitCode : 1
} finally {
  restorePackageJson()
}
