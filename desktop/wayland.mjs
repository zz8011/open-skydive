import { execFile, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import net from 'node:net'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { keys } from '../src/actions.mjs'

const execFileAsync = promisify(execFile)

export const WL_DISPLAY_ID = 1
export const WL_DISPLAY_OP = Object.freeze({ SYNC: 0, GET_REGISTRY: 1 })
export const WL_DISPLAY_EVENT = Object.freeze({ ERROR: 0, DELETE_ID: 1 })
export const WL_REGISTRY_OP = Object.freeze({ BIND: 0 })
export const WL_REGISTRY_EVENT = Object.freeze({ GLOBAL: 0, GLOBAL_REMOVE: 1 })
export const WL_CALLBACK_EVENT = Object.freeze({ DONE: 0 })

export const WLR_VP_MANAGER_INTERFACE = 'zwlr_virtual_pointer_manager_v1'
export const WLR_VP_MANAGER_OP = Object.freeze({
  CREATE_VIRTUAL_POINTER: 0,
  DESTROY: 1,
  CREATE_VIRTUAL_POINTER_WITH_OUTPUT: 2,
})
export const WLR_VP_OP = Object.freeze({
  MOTION: 0,
  MOTION_ABSOLUTE: 1,
  BUTTON: 2,
  AXIS: 3,
  FRAME: 4,
  AXIS_SOURCE: 5,
  AXIS_STOP: 6,
  AXIS_DISCRETE: 7,
  DESTROY: 8,
})

export const LINUX_BUTTON_CODES = Object.freeze({
  left: 0x110,
  right: 0x111,
  middle: 0x112,
  side: 0x113,
  extra: 0x114,
})

export const WL_POINTER_BUTTON_STATE = Object.freeze({ RELEASED: 0, PRESSED: 1 })
export const WL_POINTER_AXIS = Object.freeze({ VERTICAL: 0, HORIZONTAL: 1 })
export const WL_POINTER_AXIS_SOURCE = Object.freeze({
  WHEEL: 0,
  FINGER: 1,
  CONTINUOUS: 2,
  WHEEL_TILT: 3,
})

export const MAX_WIRE_MESSAGE_SIZE = 0xfffc
export const VIRTUAL_POINTER_EXTENT = 65535
const WHEEL_VALUE_PER_DETENT = 15

const WTYPE_MODIFIERS = Object.freeze({
  primary: 'ctrl',
  ctrl: 'ctrl',
  control: 'ctrl',
  shift: 'shift',
  alt: 'alt',
  super: 'logo',
  meta: 'logo',
  logo: 'logo',
})

const WTYPE_KEYS = Object.freeze({
  enter: 'Return',
  tab: 'Tab',
  escape: 'Escape',
  space: 'space',
  backspace: 'BackSpace',
  delete: 'Delete',
  home: 'Home',
  end: 'End',
  left: 'Left',
  right: 'Right',
  up: 'Up',
  down: 'Down',
  pageup: 'Page_Up',
  pagedown: 'Page_Down',
})

const HYPRLAND_ADDR_RE = /^0x[0-9a-fA-F]{1,16}$/
const CURSORPOS_RE = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/
const inputError = 'Wayland 未接受输入，请检查合成器与虚拟指针协议权限'

// Single source of truth for selecting Wayland vs X11 on Linux.
export function detectLinuxBackend(env = process.env) {
  const override = String(env?.SKYDIVE_LINUX_BACKEND ?? '')
    .trim()
    .toLowerCase()
  if (override === 'wayland' || override === 'x11') return override
  const sessionType = String(env?.XDG_SESSION_TYPE ?? '')
    .trim()
    .toLowerCase()
  if (sessionType === 'wayland') return 'wayland'
  if (sessionType === 'x11') return 'x11'
  if (String(env?.WAYLAND_DISPLAY ?? '').trim()) return 'wayland'
  if (String(env?.DISPLAY ?? '').trim()) return 'x11'
  return 'none'
}

export function resolveWaylandSocketPath(env = process.env) {
  const display = String(env?.WAYLAND_DISPLAY ?? '').trim()
  if (!display || display.includes('\0')) return null
  if (isAbsolute(display)) return display
  const runtimeDir = String(env?.XDG_RUNTIME_DIR ?? '').trim()
  if (!runtimeDir || runtimeDir.includes('\0') || !isAbsolute(runtimeDir)) return null
  return join(runtimeDir, display)
}

export function resolveHyprlandSocketPath(env = process.env, exists = existsSync) {
  const sig = String(env?.HYPRLAND_INSTANCE_SIGNATURE ?? '').trim()
  if (!sig || /[/\\\0]/.test(sig) || sig === '.' || sig === '..') return null
  const runtimeDir = String(env?.XDG_RUNTIME_DIR ?? '').trim()
  const primary =
    runtimeDir && !runtimeDir.includes('\0') && isAbsolute(runtimeDir)
      ? join(runtimeDir, 'hypr', sig, '.socket.sock')
      : null
  const legacy = join('/tmp/hypr', sig, '.socket.sock')
  if (primary && exists(primary)) return primary
  if (exists(legacy)) return legacy
  return primary ?? legacy
}

export function isValidHyprlandAddress(addr) {
  if (typeof addr !== 'string' || !HYPRLAND_ADDR_RE.test(addr)) return false
  try {
    return BigInt(addr) > 0n
  } catch {
    return false
  }
}

export function encodeU32(value) {
  const buf = Buffer.allocUnsafe(4)
  buf.writeUInt32LE(value >>> 0, 0)
  return buf
}

export function encodeI32(value) {
  const buf = Buffer.allocUnsafe(4)
  buf.writeInt32LE(value | 0, 0)
  return buf
}

export function encodeWlFixed(value) {
  if (!Number.isFinite(value)) throw RangeError('wl_fixed_t requires a finite number')
  const scaled = Math.round(value * 256)
  const clamped = Math.max(-2147483648, Math.min(2147483647, scaled))
  const buf = Buffer.allocUnsafe(4)
  buf.writeInt32LE(clamped, 0)
  return buf
}

export function decodeWlFixed(raw) {
  return (raw | 0) / 256
}

export function encodeWlString(str) {
  if (str === null || str === undefined) return encodeU32(0)
  const bytes = Buffer.from(String(str), 'utf8')
  const len = bytes.length + 1
  const padded = (len + 3) & ~3
  if (4 + padded > MAX_WIRE_MESSAGE_SIZE - 8) throw RangeError('Wayland string exceeds wire limit')
  const buf = Buffer.alloc(4 + padded)
  buf.writeUInt32LE(len >>> 0, 0)
  bytes.copy(buf, 4)
  return buf
}

export function decodeWlString(payload, offset = 0) {
  if (!Buffer.isBuffer(payload) || offset < 0 || offset + 4 > payload.length) {
    throw RangeError('Truncated Wayland string length')
  }
  const len = payload.readUInt32LE(offset)
  if (len === 0) return { value: null, next: offset + 4 }
  if (len > MAX_WIRE_MESSAGE_SIZE) throw RangeError('Wayland string length out of bounds')
  const padded = (len + 3) & ~3
  if (offset + 4 + padded > payload.length) throw RangeError('Wayland string exceeds payload bounds')
  if (payload[offset + 4 + len - 1] !== 0) throw RangeError('Wayland string missing NUL terminator')
  const value = payload.subarray(offset + 4, offset + 4 + len - 1).toString('utf8')
  return { value, next: offset + 4 + padded }
}

export function encodeWaylandMessage(objectId, opcode, ...parts) {
  if (!Number.isInteger(objectId) || objectId < 0 || objectId > 0xffffffff) {
    throw RangeError('Invalid Wayland object id')
  }
  if (!Number.isInteger(opcode) || opcode < 0 || opcode > 0xffff) {
    throw RangeError('Invalid Wayland opcode')
  }
  let payloadLen = 0
  for (const part of parts) payloadLen += part.length
  const totalSize = 8 + payloadLen
  if ((totalSize & 3) !== 0 || totalSize > MAX_WIRE_MESSAGE_SIZE) {
    throw RangeError(`Invalid Wayland message size: ${totalSize}`)
  }
  const buf = Buffer.allocUnsafe(totalSize)
  buf.writeUInt32LE(objectId >>> 0, 0)
  buf.writeUInt32LE((((totalSize & 0xffff) << 16) | (opcode & 0xffff)) >>> 0, 4)
  let pos = 8
  for (const part of parts) {
    part.copy(buf, pos)
    pos += part.length
  }
  return buf
}

export class WaylandWireDecoder {
  constructor(maxMessageSize = MAX_WIRE_MESSAGE_SIZE) {
    this.maxMessageSize = maxMessageSize
    this.buffer = Buffer.alloc(0)
  }

  push(chunk) {
    if (!chunk || !chunk.length) return []
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, incoming]) : incoming
    const messages = []
    let offset = 0
    while (this.buffer.length - offset >= 8) {
      const objectId = this.buffer.readUInt32LE(offset)
      const word = this.buffer.readUInt32LE(offset + 4)
      const opcode = word & 0xffff
      const size = word >>> 16
      if (size < 8 || (size & 3) !== 0 || size > this.maxMessageSize) {
        this.buffer = Buffer.alloc(0)
        throw RangeError(`Malformed Wayland message header (size=${size}, opcode=${opcode})`)
      }
      if (this.buffer.length - offset < size) break
      const payload = Buffer.from(this.buffer.subarray(offset + 8, offset + size))
      messages.push({ objectId, opcode, size, payload })
      offset += size
    }
    if (offset > 0) {
      this.buffer = offset === this.buffer.length ? Buffer.alloc(0) : Buffer.from(this.buffer.subarray(offset))
    }
    return messages
  }
}

export function parseDisplayError(payload) {
  if (payload.length < 12) throw RangeError('Truncated wl_display::error event')
  const objectId = payload.readUInt32LE(0)
  const code = payload.readUInt32LE(4)
  const { value: message } = decodeWlString(payload, 8)
  return { objectId, code, message: message ?? '' }
}

export function parseDisplayDeleteId(payload) {
  if (payload.length < 4) throw RangeError('Truncated wl_display::delete_id event')
  return { id: payload.readUInt32LE(0) }
}

export function parseRegistryGlobal(payload) {
  if (payload.length < 12) throw RangeError('Truncated wl_registry::global event')
  const name = payload.readUInt32LE(0)
  const { value: iface, next } = decodeWlString(payload, 4)
  if (next + 4 > payload.length) throw RangeError('Truncated wl_registry::global version')
  const version = payload.readUInt32LE(next)
  return { name, interface: iface ?? '', version }
}

export function parseRegistryGlobalRemove(payload) {
  if (payload.length < 4) throw RangeError('Truncated wl_registry::global_remove event')
  return { name: payload.readUInt32LE(0) }
}

export function parseCallbackDone(payload) {
  if (payload.length < 4) throw RangeError('Truncated wl_callback::done event')
  return { callbackData: payload.readUInt32LE(0) }
}

// Wayland wire requests
export function msgDisplaySync(callbackId) {
  return encodeWaylandMessage(WL_DISPLAY_ID, WL_DISPLAY_OP.SYNC, encodeU32(callbackId))
}

export function msgDisplayGetRegistry(registryId) {
  return encodeWaylandMessage(WL_DISPLAY_ID, WL_DISPLAY_OP.GET_REGISTRY, encodeU32(registryId))
}

// wl_registry::bind takes an untyped new_id, which encodes as (interface, version, id) on the wire.
export function msgRegistryBind(registryId, name, iface, version, newId) {
  return encodeWaylandMessage(
    registryId,
    WL_REGISTRY_OP.BIND,
    encodeU32(name),
    encodeWlString(iface),
    encodeU32(version),
    encodeU32(newId),
  )
}

export function msgCreateVirtualPointer(managerId, seatId, pointerId) {
  return encodeWaylandMessage(
    managerId,
    WLR_VP_MANAGER_OP.CREATE_VIRTUAL_POINTER,
    encodeU32(seatId),
    encodeU32(pointerId),
  )
}

export function msgCreateVirtualPointerWithOutput(managerId, seatId, outputId, pointerId) {
  return encodeWaylandMessage(
    managerId,
    WLR_VP_MANAGER_OP.CREATE_VIRTUAL_POINTER_WITH_OUTPUT,
    encodeU32(seatId),
    encodeU32(outputId),
    encodeU32(pointerId),
  )
}

export function msgDestroyVirtualPointerManager(managerId) {
  return encodeWaylandMessage(managerId, WLR_VP_MANAGER_OP.DESTROY)
}

export function msgPointerMotion(pointerId, time, dx, dy) {
  return encodeWaylandMessage(pointerId, WLR_VP_OP.MOTION, encodeU32(time), encodeWlFixed(dx), encodeWlFixed(dy))
}

export function msgPointerMotionAbsolute(pointerId, time, x, y, xExtent, yExtent) {
  return encodeWaylandMessage(
    pointerId,
    WLR_VP_OP.MOTION_ABSOLUTE,
    encodeU32(time),
    encodeU32(x),
    encodeU32(y),
    encodeU32(xExtent),
    encodeU32(yExtent),
  )
}

export function msgPointerButton(pointerId, time, buttonCode, pressed) {
  return encodeWaylandMessage(
    pointerId,
    WLR_VP_OP.BUTTON,
    encodeU32(time),
    encodeU32(buttonCode),
    encodeU32(pressed ? WL_POINTER_BUTTON_STATE.PRESSED : WL_POINTER_BUTTON_STATE.RELEASED),
  )
}

export function msgPointerAxis(pointerId, time, axis, value) {
  return encodeWaylandMessage(pointerId, WLR_VP_OP.AXIS, encodeU32(time), encodeU32(axis), encodeWlFixed(value))
}

export function msgPointerFrame(pointerId) {
  return encodeWaylandMessage(pointerId, WLR_VP_OP.FRAME)
}

export function msgPointerAxisSource(pointerId, source) {
  return encodeWaylandMessage(pointerId, WLR_VP_OP.AXIS_SOURCE, encodeU32(source))
}

export function msgPointerAxisStop(pointerId, time, axis) {
  return encodeWaylandMessage(pointerId, WLR_VP_OP.AXIS_STOP, encodeU32(time), encodeU32(axis))
}

export function msgPointerAxisDiscrete(pointerId, time, axis, value, discrete) {
  return encodeWaylandMessage(
    pointerId,
    WLR_VP_OP.AXIS_DISCRETE,
    encodeU32(time),
    encodeU32(axis),
    encodeWlFixed(value),
    encodeI32(discrete),
  )
}

export function msgPointerDestroy(pointerId) {
  return encodeWaylandMessage(pointerId, WLR_VP_OP.DESTROY)
}

// Compute full desktop logical bounding box across all enabled monitors.
// On Hyprland/wlroots, odd transforms (1, 3, 5, 7 = 90/270 deg) swap logical width & height.
export function computeMonitorLayout(monitors) {
  if (!Array.isArray(monitors) || !monitors.length) return null
  const normalized = []
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const m of monitors) {
    if (!m || m.disabled === true) continue
    const x = Number(m.x)
    const y = Number(m.y)
    const physW = Number(m.width)
    const physH = Number(m.height)
    const scale = Number.isFinite(m.scale) && m.scale > 0 ? Number(m.scale) : 1
    if (!Number.isFinite(x) || !Number.isFinite(y) || !(physW > 0) || !(physH > 0)) continue
    const transform = Number.isInteger(m.transform) ? m.transform : 0
    const rotated = Math.abs(transform) % 2 === 1
    const logicalWidth = (rotated ? physH : physW) / scale
    const logicalHeight = (rotated ? physW : physH) / scale
    if (!(logicalWidth > 0) || !(logicalHeight > 0)) continue
    normalized.push({
      id: m.id,
      name: m.name ?? '',
      x,
      y,
      width: logicalWidth,
      height: logicalHeight,
      scale,
      transform,
      focused: Boolean(m.focused),
    })
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (x + logicalWidth > maxX) maxX = x + logicalWidth
    if (y + logicalHeight > maxY) maxY = y + logicalHeight
  }
  if (!normalized.length) return null
  const width = Math.max(1, maxX - minX)
  const height = Math.max(1, maxY - minY)
  return {
    monitors: normalized,
    bbox: { minX, minY, maxX: minX + width, maxY: minY + height, width, height },
  }
}

export function mapLogicalToVirtualPointer(point, bbox, extent = VIRTUAL_POINTER_EXTENT) {
  if (
    !point ||
    !Number.isFinite(point.x) ||
    !Number.isFinite(point.y) ||
    !bbox ||
    !Number.isFinite(bbox.minX) ||
    !Number.isFinite(bbox.minY) ||
    !(bbox.width > 0) ||
    !(bbox.height > 0)
  ) {
    throw RangeError('Invalid logical point or monitor bounding box')
  }
  const xExtent = Math.max(1, Math.round(extent))
  const yExtent = Math.max(1, Math.round(extent))
  const rx = (point.x - bbox.minX) / bbox.width
  const ry = (point.y - bbox.minY) / bbox.height
  const x = Math.min(xExtent, Math.max(0, Math.round(rx * xExtent)))
  const y = Math.min(yExtent, Math.max(0, Math.round(ry * yExtent)))
  return { x, y, xExtent, yExtent }
}

function nowMillis() {
  return Math.floor(performance.now()) >>> 0
}

function cleanupSocket(socket) {
  if (!socket) return
  try {
    socket.removeAllListeners?.()
  } catch {}
  try {
    if (!socket.destroyed) socket.destroy()
  } catch {}
}

export function createWaylandVirtualPointerClient({
  env = process.env,
  socketPath = resolveWaylandSocketPath(env),
  connect = (path) => net.createConnection(path),
  timeoutMs = 2000,
  onError = null,
} = {}) {
  if (!socketPath) throw Error('桌面控制需要 Wayland 会话（未设置 WAYLAND_DISPLAY 或 XDG_RUNTIME_DIR）')
  let nextObjectId = 2
  const allocId = () => nextObjectId++
  const decoder = new WaylandWireDecoder()
  let socket = null
  let closed = false
  let ready = false
  let fatalError = null
  let managerGlobal = null
  let managerId = 0
  let pointerId = 0
  const pendingWrites = []
  const registryId = allocId()
  const syncId = allocId()

  let resolveReady
  let rejectReady
  const readyPromise = new Promise((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  // Prevent unhandled rejection when caller does not explicitly await ready.
  readyPromise.catch(() => {})

  let timer = null
  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }

  function fail(err) {
    if (fatalError) return
    fatalError = err instanceof Error ? err : Error(String(err))
    clearTimer()
    pendingWrites.length = 0
    if (!ready) rejectReady(fatalError)
    onError?.(fatalError)
    cleanupSocket(socket)
    socket = null
  }

  function writeRaw(buf) {
    if (closed || fatalError || !socket || socket.destroyed) return false
    socket.write(buf)
    return true
  }

  function sendOrQueue(buildFrames) {
    if (closed) throw Error(inputError)
    if (fatalError) throw fatalError
    if (ready && pointerId) {
      for (const frame of buildFrames(pointerId)) writeRaw(frame)
    } else {
      pendingWrites.push(buildFrames)
    }
  }

  function flushPending() {
    if (!ready || !pointerId || closed || fatalError) return
    while (pendingWrites.length) {
      const buildFrames = pendingWrites.shift()
      for (const frame of buildFrames(pointerId)) writeRaw(frame)
    }
  }

  timer = setTimeout(() => {
    if (!ready && !closed) fail(Error('Wayland 协议握手超时'))
  }, timeoutMs)
  timer.unref?.()

  try {
    socket = connect(socketPath)
  } catch (err) {
    fail(err)
  }

  if (socket) {
    const startHandshake = () => {
      if (closed || fatalError) return
      writeRaw(msgDisplayGetRegistry(registryId))
      writeRaw(msgDisplaySync(syncId))
    }

    if (socket.readyState === 'open' || socket.writable === true && socket.connecting === false) {
      queueMicrotask(startHandshake)
    } else {
      socket.once('connect', startHandshake)
    }

    socket.on('data', (chunk) => {
      if (closed || fatalError) return
      let messages
      try {
        messages = decoder.push(chunk)
      } catch (err) {
        fail(err)
        return
      }
      for (const msg of messages) {
        try {
          if (msg.objectId === WL_DISPLAY_ID) {
            if (msg.opcode === WL_DISPLAY_EVENT.ERROR) {
              const e = parseDisplayError(msg.payload)
              fail(Error(`Wayland protocol error (object=${e.objectId}, code=${e.code}): ${e.message}`))
              return
            }
            if (msg.opcode === WL_DISPLAY_EVENT.DELETE_ID) {
              parseDisplayDeleteId(msg.payload)
            }
          } else if (msg.objectId === registryId) {
            if (msg.opcode === WL_REGISTRY_EVENT.GLOBAL) {
              const g = parseRegistryGlobal(msg.payload)
              if (g.interface === WLR_VP_MANAGER_INTERFACE) {
                managerGlobal = g
              }
            } else if (msg.opcode === WL_REGISTRY_EVENT.GLOBAL_REMOVE) {
              const removed = parseRegistryGlobalRemove(msg.payload)
              if (managerGlobal && removed.name === managerGlobal.name) {
                fail(Error('zwlr_virtual_pointer_manager_v1 global removed'))
                return
              }
            }
          } else if (msg.objectId === syncId && msg.opcode === WL_CALLBACK_EVENT.DONE) {
            parseCallbackDone(msg.payload)
            clearTimer()
            if (!managerGlobal) {
              fail(Error('当前 Wayland 合成器不支持 zwlr_virtual_pointer_manager_v1 协议'))
              return
            }
            const bindVersion = Math.max(1, Math.min(managerGlobal.version, 2))
            managerId = allocId()
            pointerId = allocId()
            writeRaw(msgRegistryBind(registryId, managerGlobal.name, WLR_VP_MANAGER_INTERFACE, bindVersion, managerId))
            writeRaw(msgCreateVirtualPointer(managerId, 0, pointerId))
            ready = true
            flushPending()
            resolveReady({ managerId, pointerId, version: bindVersion })
          }
        } catch (err) {
          fail(err)
          return
        }
      }
    })

    socket.on('error', (err) => {
      if (!closed) fail(err)
    })

    socket.on('end', () => {
      if (!closed) {
        fail(Error(ready ? 'Wayland socket closed unexpectedly' : 'Wayland socket closed before handshake completed'))
      }
    })

    socket.on('close', () => {
      if (!closed) {
        fail(Error(ready ? 'Wayland socket closed unexpectedly' : 'Wayland socket closed before handshake completed'))
      }
    })
  }

  return {
    socketPath,
    ready: readyPromise,
    get isReady() {
      return ready
    },
    get error() {
      return fatalError
    },
    get pointerId() {
      return pointerId
    },
    get managerId() {
      return managerId
    },
    motion(dx, dy, time = nowMillis()) {
      sendOrQueue((pid) => [msgPointerMotion(pid, time, dx, dy), msgPointerFrame(pid)])
    },
    motionAbsolute(x, y, xExtent, yExtent, time = nowMillis()) {
      sendOrQueue((pid) => [
        msgPointerMotionAbsolute(pid, time, x, y, xExtent, yExtent),
        msgPointerFrame(pid),
      ])
    },
    button(code, pressed, time = nowMillis()) {
      sendOrQueue((pid) => [msgPointerButton(pid, time, code, pressed), msgPointerFrame(pid)])
    },
    scroll(discrete, axis = WL_POINTER_AXIS.VERTICAL, time = nowMillis()) {
      if (!Number.isInteger(discrete) || discrete === 0) return
      const value = discrete * WHEEL_VALUE_PER_DETENT
      sendOrQueue((pid) => [
        msgPointerAxisSource(pid, WL_POINTER_AXIS_SOURCE.WHEEL),
        msgPointerAxisDiscrete(pid, time, axis, value, discrete),
        msgPointerFrame(pid),
      ])
    },
    axis(value, axis = WL_POINTER_AXIS.VERTICAL, time = nowMillis()) {
      sendOrQueue((pid) => [msgPointerAxis(pid, time, axis, value), msgPointerFrame(pid)])
    },
    axisStop(axis = WL_POINTER_AXIS.VERTICAL, time = nowMillis()) {
      sendOrQueue((pid) => [msgPointerAxisStop(pid, time, axis), msgPointerFrame(pid)])
    },
    close() {
      if (closed) return
      closed = true
      clearTimer()
      pendingWrites.length = 0
      try {
        if (socket && !socket.destroyed && !fatalError) {
          if (pointerId) socket.write(msgPointerDestroy(pointerId))
          if (managerId) socket.write(msgDestroyVirtualPointerManager(managerId))
        }
      } catch {}
      cleanupSocket(socket)
      socket = null
      if (!ready && !fatalError) rejectReady(Error('Wayland client closed'))
    },
  }
}

// Side-effect-free protocol probe for doctor.mjs: connects, reads globals, closes immediately.
export async function probeWaylandVirtualPointer({
  env = process.env,
  socketPath = resolveWaylandSocketPath(env),
  connect = (path) => net.createConnection(path),
  timeoutMs = 1500,
} = {}) {
  if (!socketPath) {
    return {
      ok: false,
      socketPath: null,
      reason: 'missing_socket',
      detail: 'WAYLAND_DISPLAY or XDG_RUNTIME_DIR is not set',
    }
  }
  return new Promise((resolve) => {
    const decoder = new WaylandWireDecoder()
    const globals = []
    let found = null
    let settled = false
    let socket = null
    let timer = null

    const finish = (result) => {
      if (settled) return
      settled = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      cleanupSocket(socket)
      socket = null
      resolve(result)
    }

    timer = setTimeout(() => {
      finish({ ok: false, socketPath, reason: 'timeout', detail: 'Wayland compositor did not reply in time' })
    }, timeoutMs)
    timer.unref?.()

    try {
      socket = connect(socketPath)
    } catch (err) {
      finish({ ok: false, socketPath, reason: 'connect_error', detail: err?.message || String(err) })
      return
    }

    const start = () => {
      if (settled || !socket || socket.destroyed) return
      socket.write(msgDisplayGetRegistry(2))
      socket.write(msgDisplaySync(3))
    }

    if (socket.readyState === 'open' || (socket.writable === true && socket.connecting === false)) {
      queueMicrotask(start)
    } else {
      socket.once('connect', start)
    }

    socket.on('data', (chunk) => {
      if (settled) return
      let messages
      try {
        messages = decoder.push(chunk)
      } catch (err) {
        finish({ ok: false, socketPath, reason: 'protocol_error', detail: err.message })
        return
      }
      for (const msg of messages) {
        try {
          if (msg.objectId === WL_DISPLAY_ID && msg.opcode === WL_DISPLAY_EVENT.ERROR) {
            const e = parseDisplayError(msg.payload)
            finish({ ok: false, socketPath, reason: 'protocol_error', detail: e.message || `error ${e.code}` })
            return
          }
          if (msg.objectId === 2 && msg.opcode === WL_REGISTRY_EVENT.GLOBAL) {
            const g = parseRegistryGlobal(msg.payload)
            globals.push(g)
            if (g.interface === WLR_VP_MANAGER_INTERFACE) found = g
          }
          if (msg.objectId === 3 && msg.opcode === WL_CALLBACK_EVENT.DONE) {
            parseCallbackDone(msg.payload)
            if (found) {
              finish({ ok: true, socketPath, name: found.name, version: found.version, globals })
            } else {
              finish({
                ok: false,
                socketPath,
                reason: 'unsupported',
                detail: `compositor does not advertise ${WLR_VP_MANAGER_INTERFACE}`,
                globals,
              })
            }
            return
          }
        } catch (err) {
          finish({ ok: false, socketPath, reason: 'protocol_error', detail: err.message })
          return
        }
      }
    })

    socket.on('error', (err) => {
      finish({ ok: false, socketPath, reason: 'connect_error', detail: err?.message || String(err) })
    })

    socket.on('close', () => {
      finish({ ok: false, socketPath, reason: 'connect_error', detail: 'Wayland socket closed unexpectedly' })
    })
  })
}

// Keyboard & text via wtype (never shell-interpolated).
export function buildWtypeKeyArgs(combo) {
  if (typeof combo !== 'string' || !keys.has(combo)) {
    throw Error('不支持这个按键组合')
  }
  const parts = combo.split('+')
  const keyPart = parts.pop()
  const mods = []
  for (const part of parts) {
    const mapped = WTYPE_MODIFIERS[part]
    if (!mapped) throw Error('不支持这个按键组合')
    mods.push(mapped)
  }
  const keySym = WTYPE_KEYS[keyPart] ?? (/^[a-z0-9]$/i.test(keyPart) ? keyPart : null)
  if (!keySym) throw Error('不支持这个按键组合')
  const args = []
  for (const mod of mods) args.push('-M', mod)
  args.push('-k', keySym)
  for (let i = mods.length - 1; i >= 0; i--) args.push('-m', mods[i])
  return args
}

// Split text into safe wtype argv invocations. Using '--' prevents flag injection
// for strings starting with '-', and splitting on \n/\t avoids control-char drops.
export function buildWtypeTypeSegments(text) {
  if (typeof text !== 'string' || !text.length) {
    throw Error('文字为空、过长或含有控制字符')
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
    throw Error('文字为空、过长或含有控制字符')
  }
  const normalized = text.replace(/\r\n?/g, '\n')
  const segments = []
  let buf = ''
  const flush = () => {
    if (buf.length) {
      segments.push(['--', buf])
      buf = ''
    }
  }
  for (const ch of normalized) {
    if (ch === '\n') {
      flush()
      segments.push(['-k', 'Return'])
    } else if (ch === '\t') {
      flush()
      segments.push(['-k', 'Tab'])
    } else {
      buf += ch
    }
  }
  flush()
  return segments
}

export async function runWtype(args, { exec = execFileAsync, env = process.env, signal, timeoutMs = 5000 } = {}) {
  signal?.throwIfAborted()
  try {
    await exec('wtype', args, {
      env,
      ...(signal ? { signal } : {}),
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
    })
  } catch (err) {
    if (signal?.aborted) throw signal.reason
    if (err?.code === 'ENOENT') {
      throw Error('未找到 wtype，无法在 Wayland 下发送键盘输入，请安装 wtype')
    }
    const detail = String(err?.stderr || err?.message || err || 'unknown error').trim()
    throw Error(`wtype 输入失败: ${detail}`)
  }
}

// Hyprland IPC parsers and socket client
export function parseHyprlandCursorPos(raw) {
  const match = CURSORPOS_RE.exec(String(raw ?? ''))
  if (!match) return null
  const x = Number(match[1])
  const y = Number(match[2])
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  return { x: Math.round(x), y: Math.round(y) }
}

export function parseHyprlandActiveWindow(raw) {
  try {
    const data = typeof raw === 'string' ? JSON.parse(raw) : raw
    const addr = data?.address
    return isValidHyprlandAddress(addr) ? addr : null
  } catch {
    return null
  }
}

export function parseHyprlandMonitors(raw) {
  try {
    const data = typeof raw === 'string' ? JSON.parse(raw) : raw
    return computeMonitorLayout(data)
  } catch {
    return null
  }
}

function hyprctlArgsForCommand(command) {
  if (command === 'cursorpos') return ['cursorpos']
  if (command === 'j/activewindow') return ['-j', 'activewindow']
  if (command === 'j/monitors') return ['-j', 'monitors']
  const focus = /^dispatch focuswindow address:(0x[0-9a-fA-F]{1,16})$/.exec(command)
  if (focus && isValidHyprlandAddress(focus[1])) {
    return ['dispatch', 'focuswindow', `address:${focus[1]}`]
  }
  return null
}

function queryHyprlandSocket(socketPath, command, { connect = (p) => net.createConnection(p), timeoutMs = 1500 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false
    let socket = null
    let timer = null
    const chunks = []

    const finish = (err, data) => {
      if (settled) return
      settled = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      cleanupSocket(socket)
      socket = null
      if (err) reject(err)
      else resolve(data)
    }

    timer = setTimeout(() => {
      finish(Error(`Hyprland IPC timeout for "${command}"`))
    }, timeoutMs)
    timer.unref?.()

    try {
      socket = connect(socketPath)
    } catch (err) {
      finish(err)
      return
    }

    const send = () => {
      if (settled || !socket || socket.destroyed) return
      socket.write(command)
    }

    if (socket.readyState === 'open' || (socket.writable === true && socket.connecting === false)) {
      queueMicrotask(send)
    } else {
      socket.once('connect', send)
    }

    socket.on('data', (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
    socket.on('end', () => {
      finish(null, Buffer.concat(chunks).toString('utf8'))
    })
    socket.on('close', () => {
      if (!settled) finish(null, Buffer.concat(chunks).toString('utf8'))
    })
    socket.on('error', (err) => {
      finish(err)
    })
  })
}

export async function queryHyprlandIpc(
  command,
  {
    env = process.env,
    socketPath = resolveHyprlandSocketPath(env),
    connect = (path) => net.createConnection(path),
    exec = execFileAsync,
    timeoutMs = 1500,
    allowHyprctlFallback = true,
  } = {},
) {
  let socketErr = null
  if (socketPath) {
    try {
      return await queryHyprlandSocket(socketPath, command, { connect, timeoutMs })
    } catch (err) {
      socketErr = err
    }
  }
  if (allowHyprctlFallback) {
    const argv = hyprctlArgsForCommand(command)
    if (argv) {
      const { stdout } = await exec('hyprctl', argv, {
        env,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
      })
      return String(stdout ?? '')
    }
  }
  throw socketErr ?? Error('Hyprland IPC socket unavailable')
}

export async function probeHyprlandIpc({
  env = process.env,
  socketPath = resolveHyprlandSocketPath(env),
  connect = (path) => net.createConnection(path),
  exec = execFileAsync,
  timeoutMs = 1500,
  allowHyprctlFallback = false,
} = {}) {
  const sig = String(env?.HYPRLAND_INSTANCE_SIGNATURE ?? '').trim()
  if (!sig) {
    return { ok: false, socketPath: null, reason: 'not_hyprland', detail: 'HYPRLAND_INSTANCE_SIGNATURE not set' }
  }
  try {
    const raw = await queryHyprlandIpc('j/monitors', {
      env,
      socketPath,
      connect,
      exec,
      timeoutMs,
      allowHyprctlFallback,
    })
    const layout = parseHyprlandMonitors(raw)
    if (!layout) {
      return { ok: false, socketPath, reason: 'invalid_response', detail: 'unexpected response from j/monitors' }
    }
    return { ok: true, socketPath, monitorsCount: layout.monitors.length, layout }
  } catch (err) {
    return { ok: false, socketPath, reason: 'ipc_error', detail: err?.message || String(err) }
  }
}

function fallbackLayoutFromPlatform(platform, display) {
  const all = platform?.screen?.getAllDisplays?.()
  if (Array.isArray(all) && all.length) {
    const monitors = all
      .filter((d) => d?.bounds && d.bounds.width > 0 && d.bounds.height > 0)
      .map((d, idx) => ({
        id: d.id ?? idx,
        name: `display-${idx}`,
        x: d.bounds.x,
        y: d.bounds.y,
        width: d.bounds.width,
        height: d.bounds.height,
        scale: 1,
        transform: 0,
      }))
    const layout = computeMonitorLayout(monitors)
    if (layout) return layout
  }
  const b = display?.bounds ?? { x: 0, y: 0, width: display?.size?.width || 1920, height: display?.size?.height || 1080 }
  return computeMonitorLayout([
    {
      id: display?.id ?? 0,
      name: 'primary',
      x: b.x ?? 0,
      y: b.y ?? 0,
      width: b.width > 0 ? b.width : 1920,
      height: b.height > 0 ? b.height : 1080,
      scale: 1,
      transform: 0,
    },
  ])
}

function seedHyprlandStateSync(env) {
  const run = (argv) => {
    try {
      return execFileSync('hyprctl', argv, {
        env,
        timeout: 300,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    } catch {
      return null
    }
  }
  return {
    cursor: parseHyprlandCursorPos(run(['cursorpos'])),
    active: parseHyprlandActiveWindow(run(['-j', 'activewindow'])),
    layout: parseHyprlandMonitors(run(['-j', 'monitors'])),
  }
}

function buttonBit(kind) {
  if (kind === 'left') return 1
  if (kind === 'right') return 2
  if (kind === 'middle') return 4
  return 0
}

export function openWayland(platform = {}, display = {}, options = {}) {
  const env = options.env ?? process.env
  const socketPath = options.socketPath ?? resolveWaylandSocketPath(env)
  if (!options.pointer) {
    if (!socketPath) throw Error('桌面控制需要 Wayland 会话（未找到 WAYLAND_DISPLAY）')
    if (!options.connect && !existsSync(socketPath)) {
      throw Error(`无法连接 Wayland 合成器（socket 不存在: ${socketPath}）`)
    }
  }

  let closed = false
  let fatalError = null
  let held = null
  let heldButtons = 0

  const pointer =
    options.pointer ??
    createWaylandVirtualPointerClient({
      env,
      socketPath,
      connect: options.connect,
      timeoutMs: options.handshakeTimeoutMs ?? 2000,
      onError(err) {
        if (!closed) fatalError = err
      },
    })

  const hyprlandSocket = options.hyprlandSocketPath ?? resolveHyprlandSocketPath(env)
  const hasHyprland = options.hyprland !== undefined ? Boolean(options.hyprland) : Boolean(hyprlandSocket)
  const exec = options.exec ?? execFileAsync
  const queryHypr =
    typeof options.hyprland === 'function'
      ? options.hyprland
      : hasHyprland
        ? (cmd) =>
            queryHyprlandIpc(cmd, {
              env,
              socketPath: hyprlandSocket,
              connect: options.hyprlandConnect,
              exec,
              timeoutMs: options.ipcTimeoutMs ?? 1500,
              allowHyprctlFallback: options.allowHyprctlFallback ?? true,
            })
        : null

  let layout =
    (options.monitors ? computeMonitorLayout(options.monitors) : null) ??
    fallbackLayoutFromPlatform(platform, display)

  const initialPoint = platform?.screen?.getCursorScreenPoint?.()
  let cursor = {
    x: Number.isFinite(options.initialCursor?.x)
      ? Math.round(options.initialCursor.x)
      : Number.isFinite(initialPoint?.x)
        ? Math.round(initialPoint.x)
        : Math.round(display?.bounds?.x ?? 0),
    y: Number.isFinite(options.initialCursor?.y)
      ? Math.round(options.initialCursor.y)
      : Number.isFinite(initialPoint?.y)
        ? Math.round(initialPoint.y)
        : Math.round(display?.bounds?.y ?? 0),
  }
  let activeWindow = isValidHyprlandAddress(options.initialForeground) ? options.initialForeground : null

  if (hasHyprland && !options.hyprland && !options.disableSyncInit) {
    const seeded = seedHyprlandStateSync(env)
    if (seeded.cursor) cursor = seeded.cursor
    if (seeded.active) activeWindow = seeded.active
    if (seeded.layout) layout = seeded.layout
  }

  let pollTimer = null
  let polling = false
  let lastMonitorsAt = 0
  const pollIntervalMs = options.pollIntervalMs ?? 16
  const monitorsRefreshMs = options.monitorsRefreshMs ?? 2000

  async function refresh({ includeMonitors = false } = {}) {
    if (closed || !queryHypr) return
    const now = performance.now()
    const wantMonitors = includeMonitors || now - lastMonitorsAt >= monitorsRefreshMs
    const tasks = [
      queryHypr('cursorpos')
        .then((raw) => {
          if (closed) return
          const parsed = parseHyprlandCursorPos(raw)
          if (parsed) cursor = parsed
        })
        .catch(() => {}),
      queryHypr('j/activewindow')
        .then((raw) => {
          if (closed) return
          activeWindow = parseHyprlandActiveWindow(raw)
        })
        .catch(() => {}),
    ]
    if (wantMonitors) {
      lastMonitorsAt = now
      tasks.push(
        queryHypr('j/monitors')
          .then((raw) => {
            if (closed) return
            const parsed = parseHyprlandMonitors(raw)
            if (parsed) layout = parsed
          })
          .catch(() => {}),
      )
    }
    await Promise.all(tasks)
  }

  function schedulePoll() {
    if (closed || !queryHypr || pollIntervalMs <= 0) return
    pollTimer = setTimeout(async () => {
      pollTimer = null
      if (closed) return
      if (!polling) {
        polling = true
        try {
          await refresh()
        } finally {
          polling = false
        }
      }
      schedulePoll()
    }, pollIntervalMs)
    pollTimer.unref?.()
  }

  if (queryHypr && pollIntervalMs > 0) {
    void refresh({ includeMonitors: !options.monitors })
    schedulePoll()
  }

  function assertOpen() {
    if (closed) throw Error(inputError)
    if (fatalError || pointer.error) throw fatalError ?? pointer.error
  }

  function foreground() {
    if (closed) return null
    return activeWindow
  }

  function button(which, down) {
    const kind = which === 'right' ? 'right' : which === 'middle' ? 'middle' : 'left'
    const code = LINUX_BUTTON_CODES[kind]
    if (down) {
      assertOpen()
      if (held) throw Error('请先松开鼠标按键')
      pointer.button(code, true)
      held = kind
      heldButtons = buttonBit(kind)
    } else if (held === kind) {
      held = null
      heldButtons = 0
      pointer.button(code, false)
    }
  }

  function wheel(dy) {
    assertOpen()
    if (!Number.isFinite(dy) || dy === 0) return
    const ticks = Math.max(1, Math.round(Math.abs(dy) / 90))
    pointer.scroll(dy > 0 ? ticks : -ticks, WL_POINTER_AXIS.VERTICAL)
  }

  return {
    backend: 'wayland',
    capabilities: Object.freeze({
      compositor: hasHyprland ? 'hyprland' : 'wlroots',
      hasHyprlandIpc: hasHyprland,
      socketPath,
    }),
    ready: pointer.ready ?? Promise.resolve(),
    refresh,
    getLayout: () => layout,
    foreground,
    activate(id) {
      if (closed || !isValidHyprlandAddress(id)) {
        throw Error('无法确认目标窗口，已取消输入')
      }
      if (!queryHypr) {
        throw Error('当前 Wayland 合成器不支持窗口焦点切换，请使用 Hyprland')
      }
      const cmd = `dispatch focuswindow address:${id}`
      void queryHypr(cmd)
        .then(() => refresh())
        .catch(() => {})
    },
    sample() {
      assertOpen()
      return {
        x: cursor.x,
        y: cursor.y,
        esc: false,
        typing: false,
        buttons: heldButtons,
        foreground: activeWindow,
      }
    },
    move(pos) {
      assertOpen()
      const bbox = layout?.bbox
      if (!bbox) throw Error('无法确定显示器坐标范围')
      const mapped = mapLogicalToVirtualPointer(pos, bbox)
      pointer.motionAbsolute(mapped.x, mapped.y, mapped.xExtent, mapped.yExtent)
      if (!queryHypr) {
        cursor = { x: Math.round(pos.x), y: Math.round(pos.y) }
      } else {
        void refresh()
      }
    },
    button,
    wheel,
    scroll: wheel,
    async key(name, signal) {
      assertOpen()
      if (!keys.has(name)) throw Error('不支持这个按键组合')
      if (!foreground()) throw Error('无法确认目标窗口，已取消输入')
      const args = buildWtypeKeyArgs(name)
      await runWtype(args, { exec, env, signal })
    },
    async type(text, signal, assertFocus) {
      assertOpen()
      signal?.throwIfAborted()
      const target = foreground()
      if (!target) throw Error('无法确认目标窗口，已取消输入')
      const segments = buildWtypeTypeSegments(text)
      for (const args of segments) {
        signal?.throwIfAborted()
        if (foreground() !== target) throw Error('无法确认目标窗口，已取消输入')
        assertFocus?.()
        await runWtype(args, { exec, env, signal })
      }
    },
    close() {
      if (closed) return
      try {
        if (held) button(held, false)
      } catch {}
      closed = true
      if (pollTimer) {
        clearTimeout(pollTimer)
        pollTimer = null
      }
      pointer.close?.()
    },
  }
}
