// HarmonyOS emulators and physical devices over `hdc` (`uitest screenCap`, `uitest uiInput`,
// `uinput`) and DevEco Studio's `Emulator` CLI (`-start -noWindow -hdcPort`, `-stop`, `-instance`).

import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { Env } from '../agent-host/find-command'
import type { DeviceInput, DeviceOrientation, DeviceScreen } from '@shared/device-host'
import { t } from '@shared/hosts-text'
import { parseHdcTargets, run } from './discovery'
import { DriverError, type DeviceDriver, type DriverEvents } from './driver'

const BOOT_TIMEOUT_MS = 240_000
const BOOT_POLL_MS = 2_000
const CAPTURE_IDLE_MS = 180
const CAPTURE_AFTER_INPUT_MS = 80
const LONG_PRESS_MS = 450
const DRAG_THRESHOLD_PX = 12

/** OpenHarmony OHOS Input key codes used by `uinput -K`. */
const HARMONY_KEYCODE: Record<string, number> = {
  Enter: 2054,
  NumpadEnter: 2054,
  Backspace: 2055,
  Delete: 2071,
  Tab: 2049,
  Escape: 2070,
  ArrowUp: 2012,
  ArrowDown: 2013,
  ArrowLeft: 2014,
  ArrowRight: 2015,
  Home: 2081,
  End: 2082,
  PageUp: 2068,
  PageDown: 2069,
  Space: 2050,
}

const HARMONY_BUTTON_KEYCODE: Partial<Record<string, number>> = {
  home: 1,
  back: 2,
  volumeUp: 16,
  volumeDown: 17,
  lock: 18,
  recents: 2078,
}

/** Single-quotes an argument safely for POSIX `/bin/sh` over `hdc shell`. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** Reads pixel dimensions from a PNG header (`IHDR`), or returns null if invalid. */
export function parsePngSize(png: Uint8Array): { width: number; height: number } | null {
  if (png.length < 24) return null
  if (
    png[0] !== 0x89 ||
    png[1] !== 0x50 ||
    png[2] !== 0x4e ||
    png[3] !== 0x47 ||
    png[12] !== 0x49 ||
    png[13] !== 0x48 ||
    png[14] !== 0x44 ||
    png[15] !== 0x52
  ) {
    return null
  }
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
  const width = view.getUint32(16, false)
  const height = view.getUint32(20, false)
  return width > 0 && height > 0 ? { width, height } : null
}

/** Captures a PNG screenshot from a HarmonyOS emulator or device via `uitest screenCap`. */
export async function captureHarmonyPng(
  hdc: string,
  target: string,
  env: Env,
): Promise<Uint8Array> {
  const token = randomBytes(6).toString('hex')
  const remote = `/data/local/tmp/kettu-cap-${token}.png`
  const local = path.join(os.tmpdir(), `kettu-harmony-cap-${token}.png`)
  try {
    await run(hdc, ['-t', target, 'shell', `uitest screenCap -p ${remote}`], env, 15_000)
    await run(hdc, ['-t', target, 'file', 'recv', remote, local], env, 15_000)
    const buffer = await readFile(local)
    const png = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    if (!parsePngSize(png)) {
      throw new DriverError('screenshot', 'HarmonyOS screenshot returned invalid PNG data')
    }
    return png
  } finally {
    await rm(local, { force: true }).catch(() => undefined)
    await run(hdc, ['-t', target, 'shell', `rm -f ${remote}`], env, 5_000).catch(() => undefined)
  }
}

function tryBindPort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => resolve(false))
    server.listen(port, '127.0.0.1', () => {
      server.close(() => resolve(true))
    })
  })
}

/** Picks an available TCP port inside HarmonyOS Emulator's valid `-hdcPort` range (10000..16555). */
export async function pickFreeHdcPort(): Promise<number> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const port = 10_000 + Math.floor(Math.random() * 6_500)
    if (await tryBindPort(port)) return port
  }
  throw new DriverError('port', 'Could not find a free hdc port in 10000-16555')
}

/**
 * Starts a HarmonyOS emulator instance headless (`-noWindow`) on a dedicated `-hdcPort` and waits
 * until `hdc` connects and `bootevent.boot.completed` reports `true`.
 */
export async function bootHarmonyEmulator(
  emulator: string,
  hdc: string,
  name: string,
  env: Env,
  timeoutMs = BOOT_TIMEOUT_MS,
): Promise<string> {
  const port = await pickFreeHdcPort()
  const target = `127.0.0.1:${port}`
  const child = spawn(emulator, ['-start', name, '-noWindow', '-hdcPort', String(port)], {
    env: env as NodeJS.ProcessEnv,
    stdio: 'ignore',
    windowsHide: true,
  })
  const bootState: {
    exited: { code: number | null; signal: NodeJS.Signals | null } | null
    spawnError: Error | null
  } = { exited: null, spawnError: null }
  child.once('error', (error) => {
    bootState.spawnError = error
  })
  child.once('exit', (code, signal) => {
    bootState.exited = { code, signal }
  })
  child.unref()

  const deadline = Date.now() + timeoutMs
  try {
    while (Date.now() < deadline) {
      if (bootState.spawnError) throw bootState.spawnError
      if (bootState.exited) {
        const reason =
          bootState.exited.code !== null
            ? `exit ${bootState.exited.code}`
            : `signal ${bootState.exited.signal}`
        throw new DriverError('emulator_exit', `HarmonyOS emulator exited early (${reason})`)
      }
      await run(hdc, ['tconn', target], env, 5_000).catch(() => '')
      const rows = parseHdcTargets(await run(hdc, ['list', 'targets', '-v'], env, 5_000).catch(() => ''))
      const connected = rows.some((row) => row.target === target && row.state === 'Connected')
      if (connected) {
        const booted = await run(
          hdc,
          ['-t', target, 'shell', 'param get bootevent.boot.completed'],
          env,
          5_000,
        ).catch(() => '')
        if (booted.trim().toLowerCase() === 'true') {
          return target
        }
      }
      await new Promise((resolve) => setTimeout(resolve, BOOT_POLL_MS))
    }
    throw new DriverError('boot_timeout', t('devices.emulatorBoot'))
  } catch (error) {
    await shutdownHarmonyEmulator(emulator, hdc, name, target, env)
    throw error
  }
}

/** Stops a HarmonyOS emulator instance and removes its TCP target from `hdc`. */
export async function shutdownHarmonyEmulator(
  emulator: string | null,
  hdc: string | null,
  name: string | null,
  target: string | null,
  env: Env,
): Promise<void> {
  if (emulator && name) {
    await run(emulator, ['-stop', name], env, 30_000).catch(() => undefined)
  }
  if (hdc && target && /^127\.0\.0\.1:\d+$/.test(target)) {
    await run(hdc, ['tconn', target, '-remove'], env, 5_000).catch(() => undefined)
  }
}

interface ActiveTouch {
  startX: number
  startY: number
  lastX: number
  lastY: number
  startedAt: number
}

/**
 * Drives a HarmonyOS emulator or physical device: streams PNG frames captured via `uitest screenCap`
 * (decoded natively by Kettu's `DeviceScreen`) and forwards pointer/keyboard/button input via
 * `uitest uiInput`, `uinput`, and `Emulator -instance`.
 */
export class HarmonyDriver implements DeviceDriver {
  private events: DriverEvents | null = null
  private size: { width: number; height: number } | null = null
  private stopped = false
  private forceKeyframe = true
  private lastHash: string | null = null
  private captureTimer: ReturnType<typeof setTimeout> | null = null
  private inFlightCapture: Promise<Uint8Array> | null = null
  private inputQueue: Promise<void> = Promise.resolve()
  private touch: ActiveTouch | null = null
  private consecutiveFailures = 0

  constructor(
    private readonly target: string,
    private readonly emulatorName: string | null,
    private readonly hdc: string,
    private readonly emulator: string | null,
    private readonly env: Env,
    private readonly log: (message: string) => void,
  ) {}

  async start(events: DriverEvents): Promise<void> {
    this.events = events
    const first = await this.captureOnce()
    if (this.stopped) return
    this.publishFrame(first, true)
    events.input(true)
    this.scheduleCapture(CAPTURE_IDLE_MS)
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.captureTimer) {
      clearTimeout(this.captureTimer)
      this.captureTimer = null
    }
    await this.inFlightCapture?.catch(() => undefined)
  }

  requestKeyframe(): void {
    this.forceKeyframe = true
    this.nudgeCapture(0)
  }

  async screenshot(): Promise<Uint8Array> {
    return this.captureOnce()
  }

  async orient(orientation: DeviceOrientation): Promise<boolean> {
    if (!this.emulator || !this.emulatorName) return false
    const wantLandscape = orientation.startsWith('landscape')
    const current = this.size
    if (current && (current.width > current.height) === wantLandscape) return true
    await run(this.emulator, ['-instance', this.emulatorName, '-rotation', 'right'], this.env, 10_000)
    this.forceKeyframe = true
    this.nudgeCapture(250)
    return true
  }

  send(input: DeviceInput): void {
    if (this.stopped) return
    switch (input.type) {
      case 'touch':
        this.handleTouch(input)
        break
      case 'scroll': {
        const size = this.size
        if (!size) return
        const x = Math.round(input.x * size.width)
        const y = Math.round(input.y * size.height)
        const toX = Math.max(0, Math.min(size.width - 1, Math.round(x - input.dx * 2)))
        const toY = Math.max(0, Math.min(size.height - 1, Math.round(y - input.dy * 2)))
        if (Math.hypot(toX - x, toY - y) < 4) return
        this.enqueueShell(`uitest uiInput fling ${x} ${y} ${toX} ${toY} 1400`)
        break
      }
      case 'key': {
        if (input.phase !== 'down') return
        const keycode = HARMONY_KEYCODE[input.code]
        if (keycode === undefined) return
        this.enqueueShell(`uinput -K -d ${keycode} -u ${keycode}`)
        break
      }
      case 'text': {
        const text = input.text
        if (!text) return
        this.enqueueShell(`uitest uiInput text ${shellQuote(text)}`)
        break
      }
      case 'button': {
        if (input.button === 'rotate') {
          if (this.emulator && this.emulatorName) {
            this.enqueue(async () => {
              await run(
                this.emulator!,
                ['-instance', this.emulatorName!, '-rotation', 'right'],
                this.env,
                10_000,
              )
              this.forceKeyframe = true
            })
          }
          return
        }
        if (input.button === 'home') {
          this.enqueueShell('uitest uiInput keyEvent Home')
          return
        }
        if (input.button === 'back') {
          this.enqueueShell('uitest uiInput keyEvent Back')
          return
        }
        if (input.button === 'lock') {
          this.enqueueShell('uitest uiInput keyEvent Power')
          return
        }
        const keycode = HARMONY_BUTTON_KEYCODE[input.button]
        if (keycode !== undefined) {
          this.enqueueShell(`uinput -K -d ${keycode} -u ${keycode}`)
        }
        break
      }
    }
  }

  private handleTouch(input: Extract<DeviceInput, { type: 'touch' }>): void {
    const size = this.size
    if (!size) return
    const x = Math.max(0, Math.min(size.width - 1, Math.round(input.x * size.width)))
    const y = Math.max(0, Math.min(size.height - 1, Math.round(input.y * size.height)))
    if (input.phase === 'begin') {
      this.touch = { startX: x, startY: y, lastX: x, lastY: y, startedAt: Date.now() }
      return
    }
    if (input.phase === 'move') {
      if (this.touch) {
        this.touch.lastX = x
        this.touch.lastY = y
      }
      return
    }
    const active = this.touch
    this.touch = null
    if (!active) return
    const distance = Math.hypot(x - active.startX, y - active.startY)
    const elapsed = Date.now() - active.startedAt
    if (distance >= DRAG_THRESHOLD_PX) {
      this.enqueueShell(`uitest uiInput swipe ${active.startX} ${active.startY} ${x} ${y} 1200`)
    } else if (elapsed >= LONG_PRESS_MS) {
      this.enqueueShell(`uitest uiInput longClick ${x} ${y}`)
    } else {
      this.enqueueShell(`uitest uiInput click ${x} ${y}`)
    }
  }

  private enqueueShell(command: string): void {
    this.enqueue(async () => {
      await run(this.hdc, ['-t', this.target, 'shell', command], this.env, 10_000)
    })
  }

  private enqueue(task: () => Promise<void>): void {
    this.inputQueue = this.inputQueue
      .then(async () => {
        if (this.stopped) return
        await task()
        this.nudgeCapture(CAPTURE_AFTER_INPUT_MS)
      })
      .catch((error: unknown) => {
        this.log(`HarmonyOS input failed: ${error instanceof Error ? error.message : String(error)}`)
      })
  }

  private captureOnce(): Promise<Uint8Array> {
    if (!this.inFlightCapture) {
      this.inFlightCapture = captureHarmonyPng(this.hdc, this.target, this.env).finally(() => {
        this.inFlightCapture = null
      })
    }
    return this.inFlightCapture
  }

  private scheduleCapture(delayMs: number): void {
    if (this.stopped) return
    if (this.captureTimer) clearTimeout(this.captureTimer)
    this.captureTimer = setTimeout(() => {
      this.captureTimer = null
      void this.tick()
    }, delayMs)
  }

  private nudgeCapture(delayMs: number): void {
    if (this.stopped || this.inFlightCapture) return
    this.scheduleCapture(delayMs)
  }

  private async tick(): Promise<void> {
    if (this.stopped) return
    try {
      const png = await this.captureOnce()
      if (this.stopped) return
      this.consecutiveFailures = 0
      this.publishFrame(png, false)
      this.scheduleCapture(CAPTURE_IDLE_MS)
    } catch (error) {
      if (this.stopped) return
      this.consecutiveFailures += 1
      const message = error instanceof Error ? error.message : String(error)
      this.log(`HarmonyOS frame capture failed (${this.consecutiveFailures}): ${message}`)
      if (this.consecutiveFailures >= 5) {
        this.stopped = true
        this.events?.ended(message)
        return
      }
      this.scheduleCapture(1_000)
    }
  }

  private publishFrame(png: Uint8Array, initial: boolean): void {
    const parsed = parsePngSize(png)
    if (!parsed) return
    const resized =
      !this.size || this.size.width !== parsed.width || this.size.height !== parsed.height
    if (resized || initial) {
      this.size = parsed
      const screen: DeviceScreen = {
        width: parsed.width,
        height: parsed.height,
        orientation: parsed.width > parsed.height ? 'landscape_left' : 'portrait',
        codec: 'image/png',
      }
      this.events?.screen(screen)
    }
    const hash = createHash('sha1').update(png).digest('hex')
    if (resized || initial || this.forceKeyframe || hash !== this.lastHash) {
      this.lastHash = hash
      this.forceKeyframe = false
      this.events?.frame('key', png)
    }
  }
}
