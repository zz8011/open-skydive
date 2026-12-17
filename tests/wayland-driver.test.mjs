import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import { keys } from '../src/actions.mjs'
import { loadConfig } from '../desktop/config.mjs'
import { captureGrim, grimGeometry, snapshot } from '../desktop/capture.mjs'
import { Control, selectLinuxDriver } from '../desktop/control.mjs'
import { openX11 } from '../desktop/x11.mjs'
import { runDoctor } from '../desktop/doctor.mjs'
import { captureNative } from '../desktop/mcp.mjs'
import {
  buildWtypeKeyArgs,
  buildWtypeTypeSegments,
  computeMonitorLayout,
  createWaylandVirtualPointerClient,
  decodeWlFixed,
  decodeWlString,
  detectLinuxBackend,
  encodeI32,
  encodeU32,
  encodeWaylandMessage,
  encodeWlFixed,
  encodeWlString,
  isValidHyprlandAddress,
  LINUX_BUTTON_CODES,
  mapLogicalToVirtualPointer,
  openWayland,
  parseCallbackDone,
  parseDisplayDeleteId,
  parseDisplayError,
  parseHyprlandActiveWindow,
  parseHyprlandCursorPos,
  parseHyprlandMonitors,
  parseRegistryGlobal,
  parseRegistryGlobalRemove,
  probeHyprlandIpc,
  probeWaylandVirtualPointer,
  queryHyprlandIpc,
  resolveHyprlandSocketPath,
  resolveWaylandSocketPath,
  runWtype,
  WaylandWireDecoder,
  WL_CALLBACK_EVENT,
  WL_DISPLAY_EVENT,
  WL_DISPLAY_ID,
  WL_DISPLAY_OP,
  WL_POINTER_AXIS,
  WL_POINTER_AXIS_SOURCE,
  WL_POINTER_BUTTON_STATE,
  WL_REGISTRY_EVENT,
  WL_REGISTRY_OP,
  WLR_VP_MANAGER_INTERFACE,
  WLR_VP_MANAGER_OP,
  WLR_VP_OP,
} from '../desktop/wayland.mjs'

let testIpcSeq = 0
function makeTestIpcPath(dir, name) {
  if (process.platform === 'win32') {
    const safe = String(name).replace(/[^a-zA-Z0-9_-]/g, '-')
    return `\\\\.\\pipe\\skydive-${safe}-${process.pid}-${Date.now()}-${++testIpcSeq}`
  }
  return join(dir, name)
}

function createSocketPair() {
  let a, b
  a = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      b.push(Buffer.from(chunk))
      cb()
    },
    final(cb) {
      b.push(null)
      cb()
    },
  })
  b = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      a.push(Buffer.from(chunk))
      cb()
    },
    final(cb) {
      a.push(null)
      cb()
    },
  })
  a.readyState = 'open'
  b.readyState = 'open'
  return { client: a, server: b }
}

function makeRegistryGlobalEvent(registryId, name, iface, version) {
  return encodeWaylandMessage(
    registryId,
    WL_REGISTRY_EVENT.GLOBAL,
    encodeU32(name),
    encodeWlString(iface),
    encodeU32(version),
  )
}

function makeCallbackDoneEvent(callbackId, data = 0) {
  return encodeWaylandMessage(callbackId, WL_CALLBACK_EVENT.DONE, encodeU32(data))
}

function makeDisplayErrorEvent(objectId, code, message) {
  return encodeWaylandMessage(
    WL_DISPLAY_ID,
    WL_DISPLAY_EVENT.ERROR,
    encodeU32(objectId),
    encodeU32(code),
    encodeWlString(message),
  )
}

function makeDisplayDeleteIdEvent(id) {
  return encodeWaylandMessage(WL_DISPLAY_ID, WL_DISPLAY_EVENT.DELETE_ID, encodeU32(id))
}

test('Wayland wire codec handles LE integers, wl_fixed_t, 4-byte aligned strings, fragmentation, coalescing, and rejects malformed frames', () => {
  // wl_fixed_t signed 24.8 round-trip
  for (const val of [0, 1, -1, 15, -15, 12.5, -37.25, 1024.75, -8192.125]) {
    const buf = encodeWlFixed(val)
    assert.equal(buf.length, 4)
    assert.equal(decodeWlFixed(buf.readInt32LE(0)), val)
  }
  assert.throws(() => encodeWlFixed(NaN), RangeError)
  assert.throws(() => encodeWlFixed(Infinity), RangeError)

  // String padding for every length modulus (0..11) + UTF-8 + null string
  assert.deepEqual(decodeWlString(encodeWlString(null)), { value: null, next: 4 })
  for (const s of ['', 'a', 'ab', 'abc', 'abcd', 'abcde', '你好', WLR_VP_MANAGER_INTERFACE]) {
    const encoded = encodeWlString(s)
    assert.equal(encoded.length % 4, 0, `string "${s}" must be 4-byte aligned`)
    const decoded = decodeWlString(encoded, 0)
    assert.equal(decoded.value, s)
    assert.equal(decoded.next, encoded.length)
  }

  // Coalesced multi-message decode + 1-byte-at-a-time fragmentation decode
  const m1 = makeRegistryGlobalEvent(2, 7, 'wl_seat', 9)
  const m2 = makeRegistryGlobalEvent(2, 11, WLR_VP_MANAGER_INTERFACE, 2)
  const m3 = makeCallbackDoneEvent(3, 42)
  const m4 = makeDisplayDeleteIdEvent(3)
  const stream = Buffer.concat([m1, m2, m3, m4])

  const coalesced = new WaylandWireDecoder().push(stream)
  assert.equal(coalesced.length, 4)
  assert.deepEqual(parseRegistryGlobal(coalesced[0].payload), { name: 7, interface: 'wl_seat', version: 9 })
  assert.deepEqual(parseRegistryGlobal(coalesced[1].payload), {
    name: 11,
    interface: WLR_VP_MANAGER_INTERFACE,
    version: 2,
  })
  assert.deepEqual(parseCallbackDone(coalesced[2].payload), { callbackData: 42 })
  assert.deepEqual(parseDisplayDeleteId(coalesced[3].payload), { id: 3 })

  // Feed 1 byte at a time
  const fragDecoder = new WaylandWireDecoder()
  const fragmented = []
  for (let i = 0; i < stream.length; i++) {
    fragmented.push(...fragDecoder.push(stream.subarray(i, i + 1)))
  }
  assert.equal(fragmented.length, 4)
  assert.deepEqual(
    fragmented.map((m) => [m.objectId, m.opcode, m.payload.toString('hex')]),
    coalesced.map((m) => [m.objectId, m.opcode, m.payload.toString('hex')]),
  )

  // Defensive bounds checks on malformed headers and corrupt strings
  const badSizeSmall = Buffer.concat([encodeU32(1), encodeU32((4 << 16) | 0)])
  assert.throws(() => new WaylandWireDecoder().push(badSizeSmall), /Malformed Wayland message header/)

  const badSizeUnaligned = Buffer.concat([encodeU32(1), encodeU32((10 << 16) | 0), Buffer.alloc(2)])
  assert.throws(() => new WaylandWireDecoder().push(badSizeUnaligned), /Malformed Wayland message header/)

  const badStringNoNul = Buffer.concat([encodeU32(4), Buffer.from('abcd')])
  assert.throws(() => decodeWlString(badStringNoNul), /NUL terminator/)

  const badStringOverflow = Buffer.concat([encodeU32(64), Buffer.from('hi\0\0')])
  assert.throws(() => decodeWlString(badStringOverflow), /exceeds payload bounds/)

  const errEvent = makeDisplayErrorEvent(5, 2, 'invalid object')
  const [decodedErr] = new WaylandWireDecoder().push(errEvent)
  assert.deepEqual(parseDisplayError(decodedErr.payload), { objectId: 5, code: 2, message: 'invalid object' })
  assert.deepEqual(parseRegistryGlobalRemove(encodeU32(11)), { name: 11 })
})

test('Wayland virtual pointer client binds zwlr_virtual_pointer_manager_v1 and emits wire sequences with frame and destroy', async () => {
  const { client, server } = createSocketPair()
  const serverDecoder = new WaylandWireDecoder()
  const received = []
  let registryId = 0

  server.on('data', (chunk) => {
    for (const msg of serverDecoder.push(chunk)) {
      received.push(msg)
      if (msg.objectId === WL_DISPLAY_ID && msg.opcode === WL_DISPLAY_OP.GET_REGISTRY) {
        registryId = msg.payload.readUInt32LE(0)
      }
      if (msg.objectId === WL_DISPLAY_ID && msg.opcode === WL_DISPLAY_OP.SYNC) {
        const cbId = msg.payload.readUInt32LE(0)
        server.write(
          Buffer.concat([
            makeRegistryGlobalEvent(registryId, 1, 'wl_compositor', 5),
            makeRegistryGlobalEvent(registryId, 9, WLR_VP_MANAGER_INTERFACE, 2),
            makeCallbackDoneEvent(cbId, 1),
            makeDisplayDeleteIdEvent(cbId),
          ]),
        )
      }
    }
  })

  const vp = createWaylandVirtualPointerClient({
    socketPath: '/tmp/mock-wayland-0',
    connect: () => client,
  })
  // Queue a motion before handshake completes; it must flush once bound.
  vp.motionAbsolute(1000, 2000, 65535, 65535, 100)
  const bound = await vp.ready
  assert.equal(bound.version, 2)
  assert.ok(bound.managerId >= 4)
  assert.ok(bound.pointerId > bound.managerId)

  vp.button(LINUX_BUTTON_CODES.left, true, 110)
  vp.button(LINUX_BUTTON_CODES.left, false, 120)
  vp.scroll(2, WL_POINTER_AXIS.VERTICAL, 130)
  vp.motion(4.5, -2.25, 140)
  vp.close()
  vp.close() // Idempotent close

  await new Promise((r) => setImmediate(r))

  // Inspect complete wire sequence
  const ops = received.map((m) => [m.objectId, m.opcode])
  assert.deepEqual(ops, [
    [WL_DISPLAY_ID, WL_DISPLAY_OP.GET_REGISTRY],
    [WL_DISPLAY_ID, WL_DISPLAY_OP.SYNC],
    [registryId, WL_REGISTRY_OP.BIND],
    [bound.managerId, WLR_VP_MANAGER_OP.CREATE_VIRTUAL_POINTER],
    [bound.pointerId, WLR_VP_OP.MOTION_ABSOLUTE],
    [bound.pointerId, WLR_VP_OP.FRAME],
    [bound.pointerId, WLR_VP_OP.BUTTON],
    [bound.pointerId, WLR_VP_OP.FRAME],
    [bound.pointerId, WLR_VP_OP.BUTTON],
    [bound.pointerId, WLR_VP_OP.FRAME],
    [bound.pointerId, WLR_VP_OP.AXIS_SOURCE],
    [bound.pointerId, WLR_VP_OP.AXIS_DISCRETE],
    [bound.pointerId, WLR_VP_OP.FRAME],
    [bound.pointerId, WLR_VP_OP.MOTION],
    [bound.pointerId, WLR_VP_OP.FRAME],
    [bound.pointerId, WLR_VP_OP.DESTROY],
    [bound.managerId, WLR_VP_MANAGER_OP.DESTROY],
  ])

  // Verify wl_registry::bind untyped new_id wire encoding
  const bindPayload = received[2].payload
  assert.equal(bindPayload.readUInt32LE(0), 9) // global name
  const bindIface = decodeWlString(bindPayload, 4)
  assert.equal(bindIface.value, WLR_VP_MANAGER_INTERFACE)
  assert.equal(bindPayload.readUInt32LE(bindIface.next), 2) // version
  assert.equal(bindPayload.readUInt32LE(bindIface.next + 4), bound.managerId)

  // Verify motion_absolute payload
  const maPayload = received[4].payload
  assert.deepEqual(
    [0, 4, 8, 12, 16].map((o) => maPayload.readUInt32LE(o)),
    [100, 1000, 2000, 65535, 65535],
  )

  // Verify button press & release Linux codes and Wayland states
  assert.deepEqual(
    [0, 4, 8].map((o) => received[6].payload.readUInt32LE(o)),
    [110, LINUX_BUTTON_CODES.left, WL_POINTER_BUTTON_STATE.PRESSED],
  )
  assert.deepEqual(
    [0, 4, 8].map((o) => received[8].payload.readUInt32LE(o)),
    [120, LINUX_BUTTON_CODES.left, WL_POINTER_BUTTON_STATE.RELEASED],
  )

  // Verify scroll axis_source + axis_discrete
  assert.equal(received[10].payload.readUInt32LE(0), WL_POINTER_AXIS_SOURCE.WHEEL)
  assert.equal(received[11].payload.readUInt32LE(0), 130)
  assert.equal(received[11].payload.readUInt32LE(4), WL_POINTER_AXIS.VERTICAL)
  assert.equal(decodeWlFixed(received[11].payload.readInt32LE(8)), 30)
  assert.equal(received[11].payload.readInt32LE(12), 2)

  // Verify relative motion wl_fixed_t
  assert.equal(decodeWlFixed(received[13].payload.readInt32LE(4)), 4.5)
  assert.equal(decodeWlFixed(received[13].payload.readInt32LE(8)), -2.25)
})

test('Wayland virtual pointer client surfaces wl_display.error and openWayland tracks held buttons and releases on close once', async () => {
  // wl_display::error fails handshake cleanly without unhandled rejection
  const { client, server } = createSocketPair()
  const serverDecoder = new WaylandWireDecoder()
  server.on('data', (chunk) => {
    for (const msg of serverDecoder.push(chunk)) {
      if (msg.objectId === WL_DISPLAY_ID && msg.opcode === WL_DISPLAY_OP.SYNC) {
        server.write(makeDisplayErrorEvent(1, 3, 'permission denied'))
      }
    }
  })
  const failingClient = createWaylandVirtualPointerClient({
    socketPath: '/tmp/mock-wl-err',
    connect: () => client,
  })
  await assert.rejects(failingClient.ready, /permission denied/)
  assert.throws(() => failingClient.button(LINUX_BUTTON_CODES.left, true), /permission denied/)
  failingClient.close()

  // openWayland pointer button state machine + wheel/scroll + release on close once
  const events = []
  let closed = 0
  const driver = openWayland(
    {},
    { bounds: { x: 0, y: 0, width: 1000, height: 1000 } },
    {
      pointer: {
        motionAbsolute: (...a) => events.push(['motionAbsolute', ...a]),
        button: (code, pressed) => events.push(['button', code, pressed]),
        scroll: (steps, axis) => events.push(['scroll', steps, axis]),
        close: () => closed++,
        ready: Promise.resolve(),
      },
      pollIntervalMs: 0,
    },
  )
  driver.button('left', true)
  assert.throws(() => driver.button('right', true), /松开鼠标/)
  driver.button('left', false)
  driver.button('left', false) // unheld release is a no-op
  driver.button('right', true)
  driver.button('right', false)
  driver.wheel(180)
  driver.scroll(-90)
  driver.button('middle', true)
  driver.close()
  driver.close() // idempotent close
  assert.equal(closed, 1)
  assert.deepEqual(events, [
    ['button', LINUX_BUTTON_CODES.left, true],
    ['button', LINUX_BUTTON_CODES.left, false],
    ['button', LINUX_BUTTON_CODES.right, true],
    ['button', LINUX_BUTTON_CODES.right, false],
    ['scroll', 2, WL_POINTER_AXIS.VERTICAL],
    ['scroll', -1, WL_POINTER_AXIS.VERTICAL],
    ['button', LINUX_BUTTON_CODES.middle, true],
    ['button', LINUX_BUTTON_CODES.middle, false],
  ])
  assert.equal(driver.foreground(), null)
  assert.throws(() => driver.sample(), /Wayland/)
  assert.throws(() => driver.move({ x: 1, y: 1 }), /Wayland/)
  assert.throws(() => driver.wheel(90), /Wayland/)
})

test('probeWaylandVirtualPointer works over a real Unix socket and closes cleanly on supported and unsupported compositors', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-wl-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const sockPath = makeTestIpcPath(dir, 'wayland-9')

  let advertisePointer = true
  const server = net.createServer((conn) => {
    const dec = new WaylandWireDecoder()
    let regId = 0
    conn.on('data', (chunk) => {
      for (const msg of dec.push(chunk)) {
        if (msg.objectId === WL_DISPLAY_ID && msg.opcode === WL_DISPLAY_OP.GET_REGISTRY) {
          regId = msg.payload.readUInt32LE(0)
        }
        if (msg.objectId === WL_DISPLAY_ID && msg.opcode === WL_DISPLAY_OP.SYNC) {
          const cbId = msg.payload.readUInt32LE(0)
          const events = [makeRegistryGlobalEvent(regId, 1, 'wl_compositor', 5)]
          if (advertisePointer) events.push(makeRegistryGlobalEvent(regId, 14, WLR_VP_MANAGER_INTERFACE, 2))
          events.push(makeCallbackDoneEvent(cbId, 0))
          conn.write(Buffer.concat(events))
        }
      }
    })
  })
  await new Promise((resolve) => server.listen(sockPath, resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))

  // Relative WAYLAND_DISPLAY + XDG_RUNTIME_DIR on POSIX; Named Pipe path on win32
  const supported = await probeWaylandVirtualPointer({
    env:
      process.platform === 'win32'
        ? { WAYLAND_DISPLAY: sockPath }
        : { XDG_RUNTIME_DIR: dir, WAYLAND_DISPLAY: 'wayland-9' },
  })
  assert.equal(supported.ok, true)
  assert.equal(supported.version, 2)
  assert.equal(supported.name, 14)

  // Absolute WAYLAND_DISPLAY
  advertisePointer = false
  const unsupported = await probeWaylandVirtualPointer({
    env: { WAYLAND_DISPLAY: sockPath },
  })
  assert.equal(unsupported.ok, false)
  assert.equal(unsupported.reason, 'unsupported')

  // Missing env
  const missing = await probeWaylandVirtualPointer({ env: {} })
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, 'missing_socket')

  assert.equal(
    resolveWaylandSocketPath({ XDG_RUNTIME_DIR: '/run/user/1000', WAYLAND_DISPLAY: 'wayland-1' }),
    join('/run/user/1000', 'wayland-1'),
  )
  assert.equal(resolveWaylandSocketPath({ WAYLAND_DISPLAY: '/tmp/custom-wl' }), '/tmp/custom-wl')
  assert.equal(resolveWaylandSocketPath({ WAYLAND_DISPLAY: 'wayland-1' }), null)
})

test('multi-monitor HiDPI/rotated layout (devbox 5-screen Hyprland 0.57.2 fixture) and property-based coordinate mapping invariants', () => {
  // Real devbox-like mixed layout: scale=2, transform=3 (270 deg), non-zero offsets, disabled monitor ignored
  const monitors = [
    { id: 0, name: 'eDP-1', width: 2560, height: 1600, x: 0, y: 280, scale: 2, transform: 0, focused: true },
    { id: 1, name: 'DP-1', width: 3840, height: 2160, x: 1280, y: 0, scale: 2, transform: 0 },
    { id: 2, name: 'USB-1', width: 1080, height: 1920, x: 168, y: 1326, scale: 1, transform: 3 },
    { id: 3, name: 'USB-2', width: 1920, height: 1080, x: 3200, y: 1108, scale: 1, transform: 0 },
    { id: 4, name: 'HDMI-1', width: 1920, height: 1080, x: 1280, y: 1080, scale: 1.5, transform: 1 },
    { id: 5, name: 'OFF-1', width: 5000, height: 5000, x: -9000, y: -9000, scale: 1, transform: 0, disabled: true },
  ]
  const layout = computeMonitorLayout(monitors)
  assert.equal(layout.monitors.length, 5)
  // eDP-1: 2560/2=1280 x 1600/2=800 at (0, 280) -> [0..1280, 280..1080]
  assert.equal(layout.monitors[0].width, 1280)
  assert.equal(layout.monitors[0].height, 800)
  // USB-1 transform=3 swaps 1080x1920 -> 1920x1080 at (168, 1326) -> [168..2088, 1326..2406]
  assert.equal(layout.monitors[2].width, 1920)
  assert.equal(layout.monitors[2].height, 1080)
  // HDMI-1 transform=1, scale=1.5 swaps 1920x1080 -> 720x1280 at (1280, 1080) -> [1280..2000, 1080..2360]
  assert.equal(layout.monitors[4].width, 720)
  assert.equal(layout.monitors[4].height, 1280)

  assert.deepEqual(layout.bbox, {
    minX: 0,
    minY: 0,
    maxX: 5120,
    maxY: 2406,
    width: 5120,
    height: 2406,
  })

  // Clamping at out-of-bounds edges
  const low = mapLogicalToVirtualPointer({ x: -500, y: -100 }, layout.bbox)
  assert.equal(low.x, 0)
  assert.equal(low.y, 0)
  const high = mapLogicalToVirtualPointer({ x: 99999, y: 99999 }, layout.bbox)
  assert.equal(high.x, high.xExtent)
  assert.equal(high.y, high.yExtent)

  // Property-based test: 100 random multi-monitor topologies x 10 points each
  let seed = 0x5eed1234
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 0x100000000
  }
  const scales = [1, 1.25, 1.5, 1.75, 2, 3]
  for (let trial = 0; trial < 100; trial++) {
    const count = 1 + Math.floor(rand() * 5)
    const topo = []
    for (let i = 0; i < count; i++) {
      topo.push({
        id: i,
        name: `M-${i}`,
        x: Math.round((rand() - 0.3) * 4000),
        y: Math.round((rand() - 0.3) * 2500),
        width: 800 + Math.floor(rand() * 3200),
        height: 600 + Math.floor(rand() * 2000),
        scale: scales[Math.floor(rand() * scales.length)],
        transform: Math.floor(rand() * 8),
      })
    }
    const l = computeMonitorLayout(topo)
    assert.ok(l && l.bbox.width >= 1 && l.bbox.height >= 1)
    for (let p = 0; p < 10; p++) {
      const target = {
        x: l.bbox.minX + rand() * l.bbox.width,
        y: l.bbox.minY + rand() * l.bbox.height,
      }
      const mapped = mapLogicalToVirtualPointer(target, l.bbox)
      assert.ok(mapped.x >= 0 && mapped.x <= mapped.xExtent)
      assert.ok(mapped.y >= 0 && mapped.y <= mapped.yExtent)
      assert.ok(mapped.xExtent >= 1 && mapped.yExtent >= 1)
      const invX = l.bbox.minX + (mapped.x / mapped.xExtent) * l.bbox.width
      const invY = l.bbox.minY + (mapped.y / mapped.yExtent) * l.bbox.height
      assert.ok(Math.abs(invX - target.x) <= 1, `X round-trip drift: ${invX} vs ${target.x}`)
      assert.ok(Math.abs(invY - target.y) <= 1, `Y round-trip drift: ${invY} vs ${target.y}`)
    }
  }
})

test('wtype argument builder covers all allowed keys, prevents flag injection, handles Unicode and control chars, and propagates errors', async () => {
  // Every key in src/actions.mjs allowlist must produce valid wtype argv
  for (const combo of keys) {
    const args = buildWtypeKeyArgs(combo)
    assert.ok(args.includes('-k'), `combo ${combo} must include -k`)
    const pressMods = []
    const releaseMods = []
    for (let i = 0; i < args.length; i += 2) {
      if (args[i] === '-M') pressMods.push(args[i + 1])
      if (args[i] === '-m') releaseMods.push(args[i + 1])
    }
    assert.deepEqual(releaseMods, [...pressMods].reverse(), `combo ${combo} must release modifiers in reverse order`)
  }
  assert.deepEqual(buildWtypeKeyArgs('primary+shift+z'), ['-M', 'ctrl', '-M', 'shift', '-k', 'z', '-m', 'shift', '-m', 'ctrl'])
  assert.deepEqual(buildWtypeKeyArgs('enter'), ['-k', 'Return'])
  assert.throws(() => buildWtypeKeyArgs('primary+v'), /不支持/)
  assert.throws(() => buildWtypeKeyArgs('a'), /不支持/)
  assert.throws(() => buildWtypeKeyArgs('enter; rm -rf /'), /不支持/)

  // Flag injection and Unicode + newline/tab splitting
  assert.deepEqual(buildWtypeTypeSegments('--help -M ctrl -k a'), [['--', '--help -M ctrl -k a']])
  assert.deepEqual(buildWtypeTypeSegments('你好 Open Skydive'), [['--', '你好 Open Skydive']])
  assert.deepEqual(buildWtypeTypeSegments('-line1\r\n-line2\t-col2'), [
    ['--', '-line1'],
    ['-k', 'Return'],
    ['--', '-line2'],
    ['-k', 'Tab'],
    ['--', '-col2'],
  ])
  assert.throws(() => buildWtypeTypeSegments(''), /控制字符|为空/)
  assert.throws(() => buildWtypeTypeSegments('bad\u0000nul'), /控制字符/)

  // Driver keyboard & type execution + error propagation + focus guard + never touching clipboard
  const execCalls = []
  let clipboardTouched = false
  let active = '0x55a1b2c3'
  const mockPointer = {
    motionAbsolute() {},
    button() {},
    scroll() {},
    close() {},
    ready: Promise.resolve(),
  }
  const driver = openWayland(
    {
      clipboard: {
        writeText() {
          clipboardTouched = true
        },
        readText() {
          clipboardTouched = true
        },
      },
    },
    { bounds: { x: 0, y: 0, width: 1280, height: 800 } },
    {
      pointer: mockPointer,
      hyprland: async (cmd) => {
        if (cmd === 'j/activewindow') return JSON.stringify({ address: active })
        if (cmd === 'cursorpos') return '100, 200'
        return '[]'
      },
      initialForeground: active,
      pollIntervalMs: 0,
      exec: async (cmd, args) => {
        execCalls.push([cmd, args])
        if (args[1] === 'FAIL_ENOENT') {
          const e = Error('spawn wtype ENOENT')
          e.code = 'ENOENT'
          throw e
        }
        if (args[1] === 'FAIL_EXIT') {
          const e = Error('Command failed')
          e.stderr = 'compositor rejected virtual keyboard'
          throw e
        }
        return { stdout: '', stderr: '' }
      },
    },
  )

  await driver.key('primary+shift+z')
  await driver.type('-flag\n你好', new AbortController().signal)
  assert.equal(clipboardTouched, false)
  assert.deepEqual(execCalls, [
    ['wtype', ['-M', 'ctrl', '-M', 'shift', '-k', 'z', '-m', 'shift', '-m', 'ctrl']],
    ['wtype', ['--', '-flag']],
    ['wtype', ['-k', 'Return']],
    ['wtype', ['--', '你好']],
  ])

  await assert.rejects(driver.type('FAIL_ENOENT', new AbortController().signal), /未找到 wtype/)
  await assert.rejects(driver.type('FAIL_EXIT', new AbortController().signal), /compositor rejected virtual keyboard/)

  // Focus revoked before typing -> no wtype call
  const beforeLen = execCalls.length
  await assert.rejects(
    driver.type('blocked', new AbortController().signal, () => {
      throw Error('voice takeover')
    }),
    /voice takeover/,
  )
  assert.equal(execCalls.length, beforeLen)
  driver.close()
})

test('Hyprland IPC socket, focuswindow address allowlist, hyprctl fallback, and non-Hyprland wlroots degradation', async (t) => {
  // Address allowlist rejects injection payloads
  assert.equal(isValidHyprlandAddress('0x55a1b2c3d4e0'), true)
  for (const bad of [
    '',
    '0x0',
    '0x0000',
    '55a1b2c3',
    '0x123; exec touch /tmp/pwn',
    '0x123\ndispatch exec sh',
    '0x1234567890abcdef0',
    'title:Firefox',
    null,
    42,
  ]) {
    assert.equal(isValidHyprlandAddress(bad), false, `expected invalid address: ${String(bad)}`)
  }

  // Parsers
  assert.deepEqual(parseHyprlandCursorPos(' 168, 1326 \n'), { x: 168, y: 1326 })
  assert.deepEqual(parseHyprlandCursorPos('-12.6, 280.4'), { x: -13, y: 280 })
  assert.equal(parseHyprlandCursorPos('not-a-coord'), null)
  assert.equal(parseHyprlandActiveWindow('{"address":"0xabcdef"}'), '0xabcdef')
  assert.equal(parseHyprlandActiveWindow('{"address":"0x0"}'), null)
  assert.equal(parseHyprlandActiveWindow('{}'), null)
  assert.equal(parseHyprlandActiveWindow('corrupt{'), null)

  // Real Unix domain socket (or Named Pipe on win32) Hyprland IPC server
  const dir = mkdtempSync(join(tmpdir(), 'skydive-hypr-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const hyprDir = join(dir, 'hypr', 'inst123')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(hyprDir, { recursive: true })
  const expectedHyprSock = join(hyprDir, '.socket.sock')
  const hyprListenPath = makeTestIpcPath(hyprDir, '.socket.sock')

  const seenCommands = []
  let activeAddr = '0x1111abcd'
  const hyprServer = net.createServer((conn) => {
    conn.on('data', (buf) => {
      const cmd = buf.toString('utf8')
      seenCommands.push(cmd)
      if (cmd === 'cursorpos') conn.end('420, 680')
      else if (cmd === 'j/activewindow') conn.end(JSON.stringify({ address: activeAddr, class: 'firefox' }))
      else if (cmd === 'j/monitors') {
        conn.end(
          JSON.stringify([
            { id: 0, name: 'eDP-1', width: 2560, height: 1600, x: 0, y: 280, scale: 2, transform: 0 },
          ]),
        )
      } else if (cmd.startsWith('dispatch focuswindow address:')) {
        activeAddr = cmd.slice('dispatch focuswindow address:'.length)
        conn.end('ok')
      } else {
        conn.end('unknown')
      }
    })
  })
  await new Promise((resolve) => hyprServer.listen(hyprListenPath, resolve))
  t.after(() => new Promise((resolve) => hyprServer.close(resolve)))

  const hyprEnv = { XDG_RUNTIME_DIR: dir, HYPRLAND_INSTANCE_SIGNATURE: 'inst123' }
  assert.equal(resolveHyprlandSocketPath(hyprEnv), expectedHyprSock)
  const hyprOpts = process.platform === 'win32' ? { env: hyprEnv, socketPath: hyprListenPath } : { env: hyprEnv }
  const probeOk = await probeHyprlandIpc(hyprOpts)
  assert.equal(probeOk.ok, true)
  assert.equal(probeOk.monitorsCount, 1)

  const cursorRaw = await queryHyprlandIpc('cursorpos', hyprOpts)
  assert.deepEqual(parseHyprlandCursorPos(cursorRaw), { x: 420, y: 680 })

  // Fallback to hyprctl when socket path is unreachable
  const hyprctlCalls = []
  const fallbackRaw = await queryHyprlandIpc('dispatch focuswindow address:0xdeadbeef', {
    env: hyprEnv,
    socketPath: join(dir, 'missing.sock'),
    exec: async (cmd, args) => {
      hyprctlCalls.push([cmd, args])
      return { stdout: 'ok' }
    },
  })
  assert.equal(fallbackRaw, 'ok')
  assert.deepEqual(hyprctlCalls, [['hyprctl', ['dispatch', 'focuswindow', 'address:0xdeadbeef']]])

  // Non-Hyprland wlroots compositor degrades cleanly without crashing
  const moved = []
  const wlrootsDriver = openWayland(
    {},
    { bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    {
      env: { XDG_RUNTIME_DIR: dir, WAYLAND_DISPLAY: 'wayland-0' },
      pointer: {
        motionAbsolute: (...a) => moved.push(a),
        button() {},
        scroll() {},
        close() {},
        ready: Promise.resolve(),
      },
      pollIntervalMs: 0,
    },
  )
  assert.equal(wlrootsDriver.capabilities.compositor, 'wlroots')
  assert.equal(wlrootsDriver.capabilities.hasHyprlandIpc, false)
  assert.equal(wlrootsDriver.foreground(), null)
  wlrootsDriver.move({ x: 960, y: 540 })
  assert.equal(moved.length, 1)
  assert.deepEqual(wlrootsDriver.sample(), {
    x: 960,
    y: 540,
    esc: false,
    typing: false,
    buttons: 0,
    foreground: null,
  })
  assert.throws(() => wlrootsDriver.activate('0x1234; exec id'), /取消输入/)
  assert.throws(() => wlrootsDriver.activate('0x1234abcd'), /Hyprland/)
  await assert.rejects(wlrootsDriver.key('enter'), /取消输入/)
  await assert.rejects(wlrootsDriver.type('hi', new AbortController().signal), /取消输入/)
  wlrootsDriver.close()
})

test('grim geometry, Wayland snapshot masking/resizing, and MCP captureNative Wayland/X11 paths', async () => {
  const display = {
    id: 1,
    scaleFactor: 2,
    bounds: { x: 0, y: 280, width: 1280, height: 800 },
    size: { width: 1280, height: 800 },
  }
  assert.equal(grimGeometry(display.bounds, null).geometry, '0,280 1280x800')
  assert.equal(
    grimGeometry(display.bounds, { x: 100, y: 50, width: 400, height: 300 }).geometry,
    '100,330 400x300',
  )

  const grimCalls = []
  let encodedSize = null
  let desktopCapturerCalled = false
  const panels = [
    { x: 110, y: 340, width: 80, height: 40 },
    { x: 110, y: 340, width: 80, height: 40 },
  ]
  const platform = {
    desktopCapturer: {
      getSources: async () => {
        desktopCapturerCalled = true
        return []
      },
    },
    nativeImage: {
      createFromBuffer(buf) {
        assert.equal(buf.toString(), 'mock-png')
        return {
          isEmpty: () => false,
          getSize: () => ({ width: 800, height: 600 }),
          toBitmap: () => Buffer.alloc(800 * 600 * 4, 77),
        }
      },
      createFromBitmap(pixels, size) {
        encodedSize = size
        // Panel is at (10, 10) inside region * scale 2 -> (20, 20); must be masked to #e4e9ef (B=239)
        assert.equal(pixels[4 * (25 + 25 * size.width)], 239)
        // Corner outside panel remains original pixel 77
        assert.equal(pixels[4 * (790 + 590 * size.width)], 77)
        return { toJPEG: (q) => Buffer.from(`jpg-q${q}`) }
      },
    },
    screen: { getAllDisplays: () => [display] },
  }

  const dataUrl = await snapshot(
    platform,
    { display, backend: 'wayland', assertDisplay() {} },
    { getBounds: () => panels.shift() },
    { x: 100, y: 50, width: 400, height: 300 },
    new AbortController().signal,
    true,
    {
      exec: async (cmd, args, opts) => {
        grimCalls.push({ cmd, args, encoding: opts.encoding })
        return { stdout: Buffer.from('mock-png') }
      },
    },
  )
  assert.equal(desktopCapturerCalled, false)
  assert.deepEqual(grimCalls, [{ cmd: 'grim', args: ['-g', '100,330 400x300', '-t', 'png', '-'], encoding: 'buffer' }])
  assert.deepEqual(encodedSize, { width: 800, height: 600 })
  assert.equal(dataUrl, 'data:image/jpeg;base64,' + Buffer.from('jpg-q78').toString('base64'))

  // Missing grim throws clear error
  await assert.rejects(
    captureGrim(display.bounds, null, new AbortController().signal, {
      exec: async () => {
        const e = Error('spawn grim ENOENT')
        e.code = 'ENOENT'
        throw e
      },
    }),
    /安装 grim/,
  )

  // MCP captureNative on Wayland uses grim JPEG then falls back to PNG
  const mcpCalls = []
  const cleaned = []
  const pngFallback = await captureNative(new AbortController().signal, {
    platform: 'linux',
    env: { WAYLAND_DISPLAY: 'wayland-1', XDG_SESSION_TYPE: 'wayland' },
    file: '/tmp/mcp-wl.img',
    exec: async (cmd, args) => {
      mcpCalls.push([cmd, args])
      if (args.includes('jpeg')) throw Error('jpeg not supported')
    },
    read: async () => Buffer.from('png-bytes'),
    remove: async (p) => cleaned.push(p),
  })
  assert.deepEqual(mcpCalls, [
    ['grim', ['-t', 'jpeg', '/tmp/mcp-wl.img']],
    ['grim', ['-t', 'png', '/tmp/mcp-wl.img']],
  ])
  assert.equal(pngFallback, 'data:image/png;base64,' + Buffer.from('png-bytes').toString('base64'))
  assert.deepEqual(cleaned, ['/tmp/mcp-wl.img'])
})

test('Control routes Wayland vs X11 cleanly and triggers Scheme A takeover on physical pointer move or unexpected focus switch', async (t) => {
  // Backend detection matrix
  assert.equal(detectLinuxBackend({ XDG_SESSION_TYPE: 'wayland', DISPLAY: ':0' }), 'wayland')
  assert.equal(detectLinuxBackend({ WAYLAND_DISPLAY: 'wayland-0' }), 'wayland')
  assert.equal(detectLinuxBackend({ WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' }), 'wayland')
  assert.equal(detectLinuxBackend({ XDG_SESSION_TYPE: 'x11', DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' }), 'x11')
  assert.equal(detectLinuxBackend({ DISPLAY: ':0' }), 'x11')
  assert.equal(detectLinuxBackend({ SKYDIVE_LINUX_BACKEND: 'x11', XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' }), 'x11')
  assert.equal(detectLinuxBackend({ SKYDIVE_LINUX_BACKEND: 'wayland', DISPLAY: ':0' }), 'wayland')
  assert.equal(detectLinuxBackend({}), 'none')

  // selectLinuxDriver maps env cleanly without touching host X11/Wayland sockets
  assert.equal(selectLinuxDriver({ XDG_SESSION_TYPE: 'wayland', DISPLAY: ':0' }), openWayland)
  assert.equal(selectLinuxDriver({ WAYLAND_DISPLAY: 'wayland-0' }), openWayland)
  assert.equal(selectLinuxDriver({ SKYDIVE_LINUX_BACKEND: 'wayland', DISPLAY: ':0' }), openWayland)
  assert.equal(selectLinuxDriver({ SKYDIVE_LINUX_BACKEND: 'x11', XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' }), openX11)
  assert.equal(selectLinuxDriver({ DISPLAY: ':0' }), openX11)

  // Control constructor routes to openWayland with isolated env (never leaks host WAYLAND_DISPLAY)
  assert.throws(
    () =>
      new Control(
        { screen: { getPrimaryDisplay: () => ({ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1280, height: 800 } }) } },
        { getBounds: () => ({ x: 0, y: 0, width: 100, height: 50 }), isFocused: () => false },
        { fault() {} },
        undefined,
        'linux',
        { XDG_SESSION_TYPE: 'wayland' },
      ),
    /WAYLAND_DISPLAY/,
  )

  // Scheme A takeover behavior in Control.observe()
  const display = { id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1000, height: 1000 } }
  let cursor = { x: 200, y: 200 }
  let active = '0x1111aaaa'
  let panelFocused = false
  const takes = []
  const activated = []

  const wlDriver = openWayland(
    {},
    display,
    {
      pointer: {
        motionAbsolute() {},
        button() {},
        scroll() {},
        close() {},
        ready: Promise.resolve(),
      },
      hyprland: async (cmd) => {
        if (cmd === 'cursorpos') return `${cursor.x}, ${cursor.y}`
        if (cmd === 'j/activewindow') return JSON.stringify({ address: active })
        if (cmd.startsWith('dispatch focuswindow address:')) {
          active = cmd.slice('dispatch focuswindow address:'.length)
          activated.push(active)
          return 'ok'
        }
        return JSON.stringify([{ id: 0, name: 'eDP-1', width: 1000, height: 1000, x: 0, y: 0, scale: 1, transform: 0 }])
      },
      initialCursor: cursor,
      initialForeground: active,
      pollIntervalMs: 0,
    },
  )

  const control = new Control(
    { screen: { getPrimaryDisplay: () => display } },
    {
      getBounds: () => ({ x: 400, y: 10, width: 200, height: 80 }),
      isFocused: () => panelFocused,
      blur: () => {
        panelFocused = false
      },
    },
    {
      overlay() {},
      escape() {},
      user: (info) => takes.push(info),
      fault() {},
    },
    () => wlDriver,
    'linux',
  )
  t.after(() => control.close())
  assert.equal(control.backend, 'wayland')

  // 1. Synthetic move recorded in control.synthetic does NOT trigger takeover
  control.synthetic = [{ x: 350, y: 350, time: performance.now() }]
  cursor = { x: 350, y: 350 }
  await wlDriver.refresh()
  control.observe()
  assert.equal(takes.length, 0)

  // 2. Physical mouse movement triggers immediate takeover
  cursor = { x: 600, y: 500 }
  await wlDriver.refresh()
  control.observe()
  assert.equal(takes.length, 1)
  assert.equal(takes[0].onPanel, false)

  // 3. Unexpected foreground window switch (e.g. Alt+Tab) triggers immediate changedFocus takeover
  active = '0x2222bbbb'
  await wlDriver.refresh()
  control.observe()
  assert.equal(takes.length, 2)
  assert.equal(takes[1].changedFocus, true)

  // 4. Intentional Control.restore() back to target does NOT trigger spurious takeover
  panelFocused = true
  await control.restore(new AbortController().signal)
  assert.deepEqual(activated, ['0x2222bbbb'])
  assert.equal(takes.length, 2)
})

test('runDoctor reports complete Wayland diagnostics (healthy, degraded, non-Hyprland) without regressing X11', async () => {
  // 1. Fully ready Hyprland Wayland session (including wtype -h returning exit code 1 with Usage text)
  const healthy = await runDoctor({
    platform: 'linux',
    nodeVersion: '22.14.0',
    env: {
      PATH: '/usr/bin',
      XDG_RUNTIME_DIR: '/run/user/1000',
      XDG_SESSION_TYPE: 'wayland',
      WAYLAND_DISPLAY: 'wayland-1',
      HYPRLAND_INSTANCE_SIGNATURE: 'sig1',
    },
    config: loadConfig('/missing', {}),
    exec: async (cmd) => {
      if (cmd === 'grim') return { stdout: 'Usage: grim ...' }
      if (cmd === 'wtype') {
        const e = Error('exit 1')
        e.code = 1
        e.stderr = 'Usage: wtype [options]'
        throw e
      }
      if (cmd === 'tesseract') return { stdout: 'eng\nchi_sim\n' }
      throw Error('ENOENT')
    },
    probeWayland: async () => ({ ok: true, version: 2, name: 10 }),
    probeHyprland: async () => ({ ok: true, monitorsCount: 5 }),
    checkVoice: () => true,
  })
  const byId = Object.fromEntries(healthy.checks.map((c) => [c.id, c]))
  assert.equal(healthy.ok, true)
  assert.equal(byId.display.status, 'ok')
  assert.match(byId.display.detail, /Wayland native/)
  assert.equal(byId['wayland-pointer'].status, 'ok')
  assert.match(byId['wayland-pointer'].detail, /zwlr_virtual_pointer_manager_v1 v2/)
  assert.equal(byId['wayland-capture'].status, 'ok')
  assert.equal(byId['wayland-keyboard'].status, 'ok')
  assert.equal(byId['wayland-hyprland'].status, 'ok')
  assert.match(byId['wayland-hyprland'].detail, /5 monitors/)

  // 2. Compositor without virtual pointer protocol (e.g. GNOME) + missing grim/wtype
  const degraded = await runDoctor({
    platform: 'linux',
    nodeVersion: '22.14.0',
    env: { WAYLAND_DISPLAY: 'wayland-0', XDG_RUNTIME_DIR: '/run/user/1000' },
    config: loadConfig('/missing', {}),
    exec: async () => {
      throw Error('ENOENT')
    },
    probeWayland: async () => ({ ok: false, reason: 'unsupported', detail: 'compositor does not advertise zwlr_virtual_pointer_manager_v1' }),
    probeHyprland: async () => ({ ok: false, reason: 'not_hyprland', detail: 'HYPRLAND_INSTANCE_SIGNATURE not set' }),
    checkVoice: () => false,
  })
  const deg = Object.fromEntries(degraded.checks.map((c) => [c.id, c]))
  assert.equal(degraded.ok, true)
  assert.equal(deg.display.status, 'warn')
  assert.match(deg.display.fix, /zwlr_virtual_pointer_manager_v1/)
  assert.match(deg.display.fix, /grim/)
  assert.match(deg.display.fix, /wtype/)
  assert.equal(deg['wayland-pointer'].status, 'warn')
  assert.equal(deg['wayland-hyprland'].status, 'warn')
  assert.match(deg['wayland-hyprland'].detail, /non-Hyprland/)

  // 3. Pure X11 session keeps exact original behavior (no Wayland checks added)
  const x11 = await runDoctor({
    platform: 'linux',
    nodeVersion: '22.14.0',
    env: { DISPLAY: ':0', PATH: '/usr/bin' },
    config: loadConfig('/missing', {}),
    exec: async () => ({ stdout: 'eng\n' }),
    checkVoice: () => false,
  })
  const x11Ids = x11.checks.map((c) => c.id)
  assert.equal(x11Ids.includes('wayland-pointer'), false)
  assert.equal(x11.checks.find((c) => c.id === 'display').status, 'ok')
  assert.equal(x11.checks.find((c) => c.id === 'display').detail, 'X11 (:0)')
})

test('runDoctor recognizes real wtype 0.4 stderr ("Missing argument to -h", code=1) while still warning on ENOENT or killed timeout', async () => {
  const wtype04 = await runDoctor({
    platform: 'linux',
    nodeVersion: '22.14.0',
    env: {
      PATH: '/usr/bin',
      XDG_RUNTIME_DIR: '/run/user/1000',
      XDG_SESSION_TYPE: 'wayland',
      WAYLAND_DISPLAY: 'wayland-1',
      HYPRLAND_INSTANCE_SIGNATURE: 'sig1',
    },
    config: loadConfig('/missing', {}),
    exec: async (cmd) => {
      if (cmd === 'grim') return { stdout: 'Usage: grim ...' }
      if (cmd === 'wtype') {
        const e = Error('Command failed: wtype -h')
        e.code = 1
        e.killed = false
        e.stderr = 'Missing argument to -h\n'
        throw e
      }
      if (cmd === 'tesseract') return { stdout: 'eng\n' }
      throw Error('ENOENT')
    },
    probeWayland: async () => ({ ok: true, version: 2, name: 10 }),
    probeHyprland: async () => ({ ok: true, monitorsCount: 5 }),
    checkVoice: () => true,
  })
  const okById = Object.fromEntries(wtype04.checks.map((c) => [c.id, c]))
  assert.equal(okById['wayland-keyboard'].status, 'ok')
  assert.equal(okById['wayland-keyboard'].detail, 'installed')
  assert.equal(okById.display.status, 'ok')

  // Killed timeout or genuine ENOENT must remain warn
  for (const makeErr of [
    () => Object.assign(Error('spawn wtype ENOENT'), { code: 'ENOENT' }),
    () => Object.assign(Error('timed out'), { code: 1, killed: true, stderr: 'Missing argument to -h' }),
  ]) {
    const failed = await runDoctor({
      platform: 'linux',
      nodeVersion: '22.14.0',
      env: { WAYLAND_DISPLAY: 'wayland-1', XDG_RUNTIME_DIR: '/run/user/1000' },
      config: loadConfig('/missing', {}),
      exec: async (cmd) => {
        if (cmd === 'grim') return { stdout: 'Usage: grim' }
        if (cmd === 'wtype') throw makeErr()
        throw Error('ENOENT')
      },
      probeWayland: async () => ({ ok: true, version: 2, name: 10 }),
      probeHyprland: async () => ({ ok: true, monitorsCount: 1 }),
      checkVoice: () => false,
    })
    const kb = failed.checks.find((c) => c.id === 'wayland-keyboard')
    assert.equal(kb.status, 'warn')
    assert.equal(kb.detail, 'not found on PATH')
  }
})

test('captureGrim and runWtype omit signal option when signal is null instead of passing null to execFile', async () => {
  let grimOpts = null
  const res = await captureGrim({ x: 0, y: 0, width: 640, height: 480 }, null, null, {
    exec: async (_cmd, _args, opts) => {
      if (opts.signal === null) throw new TypeError('The "options.signal" property must be an instance of AbortSignal. Received null')
      grimOpts = opts
      return { stdout: Buffer.from('png') }
    },
  })
  assert.equal(res.buffer.toString(), 'png')
  assert.equal('signal' in grimOpts, false)

  let wtypeOpts = null
  await runWtype(['--', 'hello'], {
    signal: null,
    exec: async (_cmd, _args, opts) => {
      if (opts.signal === null) throw new TypeError('The "options.signal" property must be an instance of AbortSignal. Received null')
      wtypeOpts = opts
      return { stdout: '', stderr: '' }
    },
  })
  assert.equal('signal' in wtypeOpts, false)

  // Real AbortSignal is still forwarded intact
  const ac = new AbortController()
  let seenGrimSignal = null
  let seenWtypeSignal = null
  await captureGrim({ x: 0, y: 0, width: 640, height: 480 }, null, ac.signal, {
    exec: async (_cmd, _args, opts) => {
      seenGrimSignal = opts.signal
      return { stdout: Buffer.from('png') }
    },
  })
  await runWtype(['-k', 'Return'], {
    signal: ac.signal,
    exec: async (_cmd, _args, opts) => {
      seenWtypeSignal = opts.signal
      return { stdout: '', stderr: '' }
    },
  })
  assert.equal(seenGrimSignal, ac.signal)
  assert.equal(seenWtypeSignal, ac.signal)
})

test('Wayland wire codec enforces 16-bit aligned max size (65532) without length wraparound', () => {
  // Exact 16-bit 4-byte-aligned maximum: 8-byte header + 65524-byte payload = 65532 (0xfffc)
  const maxPayload = Buffer.alloc(65524, 0xab)
  const encodedMax = encodeWaylandMessage(1, 7, maxPayload)
  assert.equal(encodedMax.length, 65532)
  assert.equal(encodedMax.readUInt32LE(4) >>> 16, 65532)
  const decoded = new WaylandWireDecoder().push(encodedMax)
  assert.equal(decoded.length, 1)
  assert.equal(decoded[0].objectId, 1)
  assert.equal(decoded[0].opcode, 7)
  assert.equal(decoded[0].size, 65532)
  assert.equal(decoded[0].payload.length, 65524)
  assert.equal(decoded[0].payload[0], 0xab)
  assert.equal(decoded[0].payload[65523], 0xab)

  // 65536 (8 + 65528) would overflow 16-bit size to 0 and must throw RangeError
  assert.throws(() => encodeWaylandMessage(1, 0, Buffer.alloc(65528)), RangeError)

  // String at max payload boundary (4 + 65520 = 65524) succeeds; exceeding throws RangeError
  const maxStr = encodeWlString('a'.repeat(65519))
  assert.equal(maxStr.length, 65524)
  assert.equal(encodeWaylandMessage(1, 0, maxStr).length, 65532)
  assert.throws(() => encodeWlString('a'.repeat(65520)), RangeError)
})

test('post-handshake Wayland socket EOF faults client and openWayland without silent frame drops or held drift', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-wl-eof-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const sockPath = makeTestIpcPath(dir, 'wayland-eof')

  let serverConn = null
  const server = net.createServer((conn) => {
    serverConn = conn
    const dec = new WaylandWireDecoder()
    let regId = 0
    conn.on('data', (chunk) => {
      for (const msg of dec.push(chunk)) {
        if (msg.objectId === WL_DISPLAY_ID && msg.opcode === WL_DISPLAY_OP.GET_REGISTRY) {
          regId = msg.payload.readUInt32LE(0)
        }
        if (msg.objectId === WL_DISPLAY_ID && msg.opcode === WL_DISPLAY_OP.SYNC) {
          const cbId = msg.payload.readUInt32LE(0)
          conn.write(
            Buffer.concat([
              makeRegistryGlobalEvent(regId, 10, WLR_VP_MANAGER_INTERFACE, 2),
              makeCallbackDoneEvent(cbId, 0),
            ]),
          )
        }
      }
    })
  })
  await new Promise((resolve) => server.listen(sockPath, resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))

  const errors = []
  const pointer = createWaylandVirtualPointerClient({
    socketPath: sockPath,
    onError: (err) => errors.push(err),
  })
  const driver = openWayland(
    {},
    { bounds: { x: 0, y: 0, width: 1000, height: 1000 } },
    {
      pointer,
      pollIntervalMs: 0,
    },
  )
  t.after(() => driver.close())

  await pointer.ready
  assert.equal(pointer.error, null)
  assert.equal(driver.sample().buttons, 0)

  // Compositor closes connection cleanly (EOF) after handshake succeeded
  const closedOnClient = new Promise((resolve) => {
    const check = () => {
      if (pointer.error) resolve()
      else setTimeout(check, 5)
    }
    check()
  })
  serverConn.end()
  await closedOnClient

  assert.ok(pointer.error instanceof Error)
  assert.match(pointer.error.message, /closed unexpectedly/)
  assert.equal(errors.length, 1)
  assert.throws(() => driver.sample(), /closed unexpectedly/)
  assert.throws(() => driver.move({ x: 50, y: 50 }), /closed unexpectedly/)
  assert.throws(() => driver.button('left', true), /closed unexpectedly/)
  assert.throws(() => driver.wheel(90), /closed unexpectedly/)
  // Confirm held state was never mutated by the rejected button('left', true)
  assert.doesNotThrow(() => driver.button('left', false))
  assert.doesNotThrow(() => driver.close())
})
