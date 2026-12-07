import { describe, expect, it } from 'vitest'
import { parseHarmonyEmulatorList, parseHdcTargets } from './discovery'
import { parsePngSize, shellQuote } from './harmony'
import {
  formatHarmonyLayout,
  parseHarmonyBounds,
  parseMainAbilityFromBmDump,
} from './harmony-agent'
import { validators } from './validate'

describe('HarmonyOS discovery parsers', () => {
  it('parses hdc list targets -v output including TCP, USB, and [Empty]', () => {
    expect(parseHdcTargets('[Empty]\n')).toEqual([])
    const parsed = parseHdcTargets(
      [
        '127.0.0.1:15555\t\tTCP\tConnected\tlocalhost\thdc',
        '127.0.0.1:5555\t\tTCP\tOffline\tlocalhost\thdc',
        'FMR0224109000123\tUSB\tConnected\tlocalhost\thdc',
      ].join('\n'),
    )
    expect(parsed).toEqual([
      { target: '127.0.0.1:15555', transport: 'TCP', state: 'Connected' },
      { target: '127.0.0.1:5555', transport: 'TCP', state: 'Offline' },
      { target: 'FMR0224109000123', transport: 'USB', state: 'Connected' },
    ])
  })

  it('parses Emulator -list -details JSON output cleanly', () => {
    const raw = JSON.stringify([
      {
        name: 'XboxpadPhone',
        uuid: '2d9a39fe-18d0-41da-8004-fed7ed406fab',
        deviceType: 'phone',
        productModel: 'Mate 90 Pro',
        'os.osVersion': 'HarmonyOS 7.0.0(26.0.1)',
        'hw.hdc.port': 'notset',
        isRunning: 'false',
      },
      {
        name: 'XboxpadTablet',
        uuid: 'eda5432b-d32d-4fd1-b180-79f275fedd6d',
        deviceType: 'tablet',
        productModel: 'MatePad Pro 13',
        'os.osVersion': 'HarmonyOS 7.0.0(26.0.1)',
        'hw.hdc.port': '15555',
        isRunning: 'true',
      },
    ])
    expect(parseHarmonyEmulatorList(raw)).toEqual([
      {
        name: 'XboxpadPhone',
        uuid: '2d9a39fe-18d0-41da-8004-fed7ed406fab',
        deviceType: 'phone',
        model: 'Mate 90 Pro',
        osVersion: '7.0.0',
        isRunning: false,
        hdcPort: null,
      },
      {
        name: 'XboxpadTablet',
        uuid: 'eda5432b-d32d-4fd1-b180-79f275fedd6d',
        deviceType: 'tablet',
        model: 'MatePad Pro 13',
        osVersion: '7.0.0',
        isRunning: true,
        hdcPort: '15555',
      },
    ])
    expect(parseHarmonyEmulatorList('not json')).toEqual([])
  })
})

describe('HarmonyOS driver and agent helpers', () => {
  it('reads PNG dimensions from IHDR header and rejects non-PNG buffers', () => {
    const buf = new Uint8Array(24)
    buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
    buf.set([0x49, 0x48, 0x44, 0x52], 12)
    const view = new DataView(buf.buffer)
    view.setUint32(16, 1280, false)
    view.setUint32(20, 2832, false)
    expect(parsePngSize(buf)).toEqual({ width: 1280, height: 2832 })
    expect(parsePngSize(new Uint8Array([1, 2, 3]))).toBeNull()
  })

  it('quotes shell arguments safely for hdc shell', () => {
    expect(shellQuote("hello '鸿蒙' world")).toBe("'hello '\\''鸿蒙'\\'' world'")
  })

  it('formats HarmonyOS uitest dumpLayout JSON into @eN refs with centers', () => {
    const layout = JSON.stringify({
      attributes: { bounds: '[0,0][1280,2832]', type: 'root' },
      children: [
        {
          attributes: {
            type: 'Button',
            text: 'Sign In',
            clickable: 'true',
            bounds: '[100,200][500,300]',
          },
          children: [],
        },
        {
          attributes: {
            type: 'TextInput',
            id: 'search_box',
            focused: 'true',
            bounds: '[40,400][1240,520]',
          },
          children: [],
        },
      ],
    })
    const { text, elements } = formatHarmonyLayout(layout)
    expect(text).toContain('@e1 Button "Sign In" [clickable] (100,200,500,300)')
    expect(text).toContain('@e2 TextInput "search_box" [focused] (40,400,1240,520)')
    expect(elements.get('@e1')?.bounds).toEqual({
      left: 100,
      top: 200,
      right: 500,
      bottom: 300,
      cx: 300,
      cy: 250,
    })
    expect(parseHarmonyBounds('[0,0][0,10]')).toBeNull()
  })

  it('extracts mainElementName from bm dump output', () => {
    const bmOutput = `com.example.app:\n${JSON.stringify({
      hapModuleInfos: [{ mainElementName: 'MainAbility' }],
    })}`
    expect(parseMainAbilityFromBmDump(bmOutput)).toBe('MainAbility')
  })

  it('validates harmony: and hvd: device ids in device-host validators', () => {
    expect(
      validators['devices.open']({ deviceId: 'hvd:XboxpadPhone', sessionId: 's1' }),
    ).toEqual({ deviceId: 'hvd:XboxpadPhone', sessionId: 's1' })
    expect(
      validators['devices.open']({ deviceId: 'harmony:127.0.0.1:15555', sessionId: 's1' }),
    ).toEqual({ deviceId: 'harmony:127.0.0.1:15555', sessionId: 's1' })
  })
})
