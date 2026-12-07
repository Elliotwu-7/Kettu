// Agent `device_*` actions on HarmonyOS emulators and physical devices over `hdc`, `uitest`,
// `uinput`, `aa`, `bm`, `hilog`, and DevEco Studio's `Emulator -instance`.

import { randomBytes } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Env } from '../agent-host/find-command'
import type { DeviceAction, DeviceActionResult } from '@shared/device-agent'
import type { FoundDevice, Tools } from './discovery'
import { run } from './discovery'
import { captureHarmonyPng, shellQuote } from './harmony'

const ACTION_TIMEOUT_MS = 60_000
const MAX_SNAPSHOT_NODES = 200

export interface HarmonyBounds {
  left: number
  top: number
  right: number
  bottom: number
  cx: number
  cy: number
}

export interface HarmonySnapshotElement {
  ref: string
  type: string
  label: string
  bounds: HarmonyBounds
  interactive: boolean
}

interface RawLayoutNode {
  attributes?: Record<string, string | undefined>
  children?: RawLayoutNode[]
}

/** Parses HarmonyOS `uitest dumpLayout` bounds strings like `[120,340][560,480]`. */
export function parseHarmonyBounds(raw: string | undefined): HarmonyBounds | null {
  if (!raw) return null
  const match = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(raw.trim())
  if (!match) return null
  const left = Number(match[1])
  const top = Number(match[2])
  const right = Number(match[3])
  const bottom = Number(match[4])
  if (right <= left || bottom <= top) return null
  return {
    left,
    top,
    right,
    bottom,
    cx: Math.round((left + right) / 2),
    cy: Math.round((top + bottom) / 2),
  }
}

const INPUT_TYPES = new Set(['TextInput', 'TextArea', 'Search', 'RichEditor'])

/**
 * Formats a HarmonyOS `uitest dumpLayout` JSON document into Kettu's compact `@eN` accessibility
 * snapshot text and returns the lookup map from `@eN` reference to screen pixel bounds.
 */
export function formatHarmonyLayout(json: string): {
  text: string
  elements: Map<string, HarmonySnapshotElement>
} {
  const elements = new Map<string, HarmonySnapshotElement>()
  let root: RawLayoutNode
  try {
    root = JSON.parse(json) as RawLayoutNode
  } catch {
    return { text: 'Unable to parse HarmonyOS UI layout.', elements }
  }

  const lines: string[] = []
  let nextRef = 1

  const walk = (node: RawLayoutNode, depth: number): void => {
    if (lines.length >= MAX_SNAPSHOT_NODES) return
    const attrs = node.attributes ?? {}
    const type = (attrs.type ?? '').trim() || 'Node'
    const text = (attrs.text ?? '').trim()
    const desc = (attrs.description ?? '').trim()
    const id = (attrs.id ?? '').trim()
    const clickable = attrs.clickable === 'true'
    const longClickable = attrs.longClickable === 'true'
    const scrollable = attrs.scrollable === 'true'
    const checkable = attrs.checkable === 'true'
    const checked = attrs.checked === 'true'
    const focused = attrs.focused === 'true'
    const enabled = attrs.enabled !== 'false'
    const bounds = parseHarmonyBounds(attrs.bounds)
    const interactive =
      clickable || longClickable || scrollable || checkable || INPUT_TYPES.has(type)
    const label = text || desc || id

    if (bounds && (interactive || label)) {
      const ref = `@e${nextRef++}`
      elements.set(ref, { ref, type, label, bounds, interactive })
      const flags: string[] = []
      if (clickable) flags.push('clickable')
      if (scrollable) flags.push('scrollable')
      if (checkable) flags.push(checked ? 'checked' : 'unchecked')
      if (focused) flags.push('focused')
      if (!enabled) flags.push('disabled')
      const indent = '  '.repeat(Math.min(depth, 6))
      const quoted = label ? ` ${JSON.stringify(label.slice(0, 120))}` : ''
      const flagText = flags.length > 0 ? ` [${flags.join(', ')}]` : ''
      lines.push(
        `${indent}${ref} ${type}${quoted}${flagText} (${bounds.left},${bounds.top},${bounds.right},${bounds.bottom})`,
      )
    }

    for (const child of node.children ?? []) {
      walk(child, bounds && (interactive || label) ? depth + 1 : depth)
    }
  }

  walk(root, 0)
  return {
    text: lines.length > 0 ? lines.join('\n') : '(No interactive or labeled UI elements found.)',
    elements,
  }
}

/** Extracts `mainElementName` (or first ability name) from `bm dump -n <bundleName>` output. */
export function parseMainAbilityFromBmDump(output: string): string | null {
  const jsonStart = output.indexOf('{')
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(output.slice(jsonStart)) as {
        hapModuleInfos?: Array<{
          mainElementName?: string
          abilityInfos?: Array<{ name?: string }>
        }>
      }
      for (const mod of parsed.hapModuleInfos ?? []) {
        if (typeof mod.mainElementName === 'string' && mod.mainElementName.trim()) {
          return mod.mainElementName.trim()
        }
        const first = mod.abilityInfos?.find((a) => typeof a.name === 'string' && a.name.trim())
        if (first?.name) return first.name.trim()
      }
    } catch {
      // Fall through to regex matching below.
    }
  }
  const match = /"mainElementName"\s*:\s*"([^"]+)"/.exec(output)
  return match?.[1]?.trim() || null
}

function parseAppSpec(app: string): { bundle: string; ability: string | null } {
  const trimmed = app.trim()
  const slash = trimmed.indexOf('/')
  if (slash > 0 && slash < trimmed.length - 1) {
    return { bundle: trimmed.slice(0, slash), ability: trimmed.slice(slash + 1) }
  }
  return { bundle: trimmed, ability: null }
}

export class HarmonyAgentActions {
  /** Latest `@eN` element table per `(sessionId, deviceId)`. */
  private readonly refs = new Map<string, Map<string, HarmonySnapshotElement>>()

  constructor(
    private readonly env: () => Promise<Env>,
    private readonly tools: () => Promise<Tools>,
  ) {}

  forgetSession(sessionId: string, devices: FoundDevice[]): void {
    for (const device of devices) {
      this.refs.delete(this.key(sessionId, device.id))
    }
  }

  async run(
    sessionId: string,
    device: FoundDevice,
    action: DeviceAction,
    signal: AbortSignal,
  ): Promise<DeviceActionResult> {
    if (signal.aborted) throw new Error('The user stopped the agent')
    const [env, tools] = await Promise.all([this.env(), this.tools()])
    if (!tools.hdc) throw new Error('hdc is not installed')
    const hdc = tools.hdc
    const target = device.target

    const shell = (command: string, timeout = ACTION_TIMEOUT_MS): Promise<string> =>
      run(hdc, ['-t', target, 'shell', command], env, timeout)

    switch (action.type) {
      case 'snapshot': {
        const token = randomBytes(6).toString('hex')
        const remote = `/data/local/tmp/kettu-layout-${token}.json`
        const local = path.join(os.tmpdir(), `kettu-harmony-layout-${token}.json`)
        try {
          await shell(`uitest dumpLayout -p ${remote}`, 30_000)
          await run(hdc, ['-t', target, 'file', 'recv', remote, local], env, 15_000)
          const raw = await readFile(local, 'utf8')
          const { text, elements } = formatHarmonyLayout(raw)
          this.refs.set(this.key(sessionId, device.id), elements)
          return { text }
        } finally {
          await rm(local, { force: true }).catch(() => undefined)
          await shell(`rm -f ${remote}`, 5_000).catch(() => undefined)
        }
      }

      case 'tap': {
        let x: number
        let y: number
        let refLabel: string | null = null
        if ('ref' in action) {
          const element = this.resolveRef(sessionId, device.id, action.ref)
          x = element.bounds.cx
          y = element.bounds.cy
          refLabel = element.ref
        } else {
          x = Math.round(action.x)
          y = Math.round(action.y)
        }
        const verb = action.long ? 'longClick' : 'click'
        await shell(`uitest uiInput ${verb} ${x} ${y}`)
        return {
          text: refLabel
            ? `Tapped ${refLabel} (${x}, ${y}).`
            : `${action.long ? 'Long-pressed' : 'Tapped'} (${x}, ${y}).`,
        }
      }

      case 'fill': {
        const element = this.resolveRef(sessionId, device.id, action.ref)
        const { cx, cy } = element.bounds
        await shell(`uitest uiInput inputText ${cx} ${cy} ${shellQuote(action.text)}`)
        return { text: `Filled ${element.ref} (${cx}, ${cy}).` }
      }

      case 'type': {
        await shell(`uitest uiInput text ${shellQuote(action.text)}`)
        return { text: 'Typed text into the focused field.' }
      }

      case 'scroll': {
        // uitest dircFling: 0=left, 1=right, 2=up, 3=down (finger direction is opposite scroll).
        const dir =
          action.direction === 'down'
            ? 2
            : action.direction === 'up'
              ? 3
              : action.direction === 'right'
                ? 0
                : 1
        await shell(`uitest uiInput dircFling ${dir} 1200`)
        return { text: `Scrolled ${action.direction}.` }
      }

      case 'swipe': {
        const x1 = Math.round(action.from.x)
        const y1 = Math.round(action.from.y)
        const x2 = Math.round(action.to.x)
        const y2 = Math.round(action.to.y)
        await shell(`uitest uiInput swipe ${x1} ${y1} ${x2} ${y2} 1200`)
        return { text: `Swiped from (${x1}, ${y1}) to (${x2}, ${y2}).` }
      }

      case 'button': {
        if (action.button === 'home') await shell('uitest uiInput keyEvent Home')
        else if (action.button === 'back') await shell('uitest uiInput keyEvent Back')
        else if (action.button === 'lock') await shell('uitest uiInput keyEvent Power')
        else if (action.button === 'volumeUp') await shell('uinput -K -d 16 -u 16')
        else if (action.button === 'volumeDown') await shell('uinput -K -d 17 -u 17')
        else if (action.button === 'recents') await shell('uinput -K -d 2078 -u 2078')
        return { text: `Pressed ${action.button}.` }
      }

      case 'rotate': {
        if (tools.harmonyEmulator && device.emulatorName) {
          await run(
            tools.harmonyEmulator,
            ['-instance', device.emulatorName, '-rotation', 'right'],
            env,
            10_000,
          )
          return { text: `Rotated emulator ${device.emulatorName}.` }
        }
        throw new Error('Rotation is only supported on HarmonyOS emulators.')
      }

      case 'screenshot': {
        const png = await captureHarmonyPng(hdc, target, env)
        return { text: 'Screenshot of the device.', image: Buffer.from(png).toString('base64') }
      }

      case 'install': {
        const out = await run(hdc, ['-t', target, 'install', '-r', action.path], env, 120_000)
        return { text: out.trim() || `Installed ${path.basename(action.path)}.` }
      }

      case 'launch': {
        const spec = parseAppSpec(action.app)
        let ability = spec.ability
        if (!ability) {
          const dumped = await shell(`bm dump -n ${shellQuote(spec.bundle)}`, 15_000).catch(
            () => '',
          )
          ability = parseMainAbilityFromBmDump(dumped) ?? 'EntryAbility'
        }
        const out = await shell(
          `aa start -b ${shellQuote(spec.bundle)} -a ${shellQuote(ability)}`,
        )
        return { text: out.trim() || `Launched ${spec.bundle}/${ability}.` }
      }

      case 'terminate': {
        const { bundle } = parseAppSpec(action.app)
        const out = await shell(`aa force-stop ${shellQuote(bundle)}`)
        return { text: out.trim() || `Stopped ${bundle}.` }
      }

      case 'open_url': {
        const out = await shell(`aa start -U ${shellQuote(action.url)}`)
        return { text: out.trim() || `Opened ${action.url}.` }
      }

      case 'logs': {
        const out = await shell('hilog -x', 15_000)
        const lines = out.split(/\r?\n/).slice(-action.lines).join('\n').trim()
        return { text: lines || '(No hilog output.)' }
      }

      case 'location': {
        if (tools.harmonyEmulator && device.emulatorName) {
          await run(
            tools.harmonyEmulator,
            [
              '-instance',
              device.emulatorName,
              '-gps',
              '-latitude',
              String(action.latitude),
              '-longitude',
              String(action.longitude),
            ],
            env,
            10_000,
          )
          return { text: `Set location to (${action.latitude}, ${action.longitude}).` }
        }
        throw new Error('Setting GPS location is only supported on HarmonyOS emulators.')
      }

      case 'appearance':
        throw new Error('Setting light/dark appearance is not supported on HarmonyOS via hdc.')

      case 'permission':
        throw new Error('Toggling app permissions is not supported on HarmonyOS via hdc.')
    }
  }

  private key(sessionId: string, deviceId: string): string {
    return `${sessionId}\0${deviceId}`
  }

  private resolveRef(sessionId: string, deviceId: string, ref: string): HarmonySnapshotElement {
    const table = this.refs.get(this.key(sessionId, deviceId))
    const found = table?.get(ref)
    if (!found) {
      throw new Error(
        `Unknown element reference "${ref}". Run device_snapshot first to read the current screen.`,
      )
    }
    return found
  }
}
