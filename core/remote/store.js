/**
 * 手机端的配对与设备账本（2026-12-20，手机端 · M1）。
 *
 * 文件：<数据根>/remote.json
 *   {
 *     enabled: false, port: 10590, lan: true, allowExec: false,
 *     secret: '<hex>',                    // 媒体临时链接的 HMAC 密钥
 *     devices: [{ id, name, platform, publicKey, tokenHash, createdAt, lastSeenAt, lastIp }],
 *     pairing: { codeHash, expiresAt, createdAt, fails } | null
 *   }
 *
 * 安全约定（这几点比功能重要）：
 *   · 配对码、设备 token 都只存 sha256，不存明文 —— 账本文件被拷走也登不上；
 *   · 配对码短命（默认 5 分钟）、错 5 次就作废，防止被同网段的人穷举；
 *   · token 对比用 timingSafeEqual，按设备逐条比；
 *   · 写盘先写临时文件再 rename（和仓库里其他保存一致），半路崩不会留半个 JSON。
 *
 * 纯 Node，不 import store.js —— 路径由调用方传入，测试用临时目录直接起。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** 配对码字母表：去掉了 0/O/1/I/L 这些看花眼的字符（念给手机听也不会错）。 */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const CODE_LEN = 8
const PAIR_TTL_MS = 5 * 60_000
const PAIR_MAX_FAILS = 5
const TOUCH_THROTTLE_MS = 30_000
const PORT_MIN = 1024
const PORT_MAX = 65535

const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex')
const hexEq = (a, b) => {
  const x = Buffer.from(String(a || ''), 'utf8')
  const y = Buffer.from(String(b || ''), 'utf8')
  if (x.length !== y.length) return false
  try {
    return timingSafeEqual(x, y)
  } catch {
    return false
  }
}

/** 码统一成大写、去掉分隔符和空白。用户抄成小写 / 少打横线也能过。 */
export function normalizePairCode(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '')
}

/** 设备名：去掉控制字符、压空白、截到 40 字 —— 它会显示在电脑设置页里。 */
export function cleanDeviceName(raw, fallback = '手机') {
  const s = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40)
  return s || fallback
}

/** 对外可见的设备信息：绝不能带 tokenHash。 */
function publicDevice(d) {
  return {
    id: d.id,
    name: d.name,
    platform: d.platform || '',
    createdAt: d.createdAt || 0,
    lastSeenAt: d.lastSeenAt || 0,
    lastIp: d.lastIp || '',
    hasKey: Boolean(d.publicKey),
  }
}

function pairError(code, message, status = 400) {
  const e = new Error(message)
  e.code = code
  e.status = status
  return e
}

export function createRemoteStore({
  file,
  now = () => Date.now(),
  pairingTtlMs = PAIR_TTL_MS,
  maxPairFails = PAIR_MAX_FAILS,
  touchThrottleMs = TOUCH_THROTTLE_MS,
} = {}) {
  if (!file) throw new Error('createRemoteStore 需要 file（remote.json 的路径）')

  let cache = null

  function defaults() {
    return {
      enabled: false,
      port: 10590,
      lan: true,
      allowExec: false,
      // 云中继（外网访问，M3）：中继地址（https://… 或 http://…）与开关
      relayUrl: '',
      relayEnabled: false,
      // 这台电脑在中继上的标识（手机扫码/配对时拿到它才知道去哪个 host 找电脑）
      hostId: '',
      secret: '',
      devices: [],
      pairing: null,
      lastPairedAt: 0,
    }
  }

  function read() {
    if (cache) return cache
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      cache = { ...defaults(), ...(raw && typeof raw === 'object' ? raw : {}) }
      if (!Array.isArray(cache.devices)) cache.devices = []
      if (!Number.isInteger(cache.port) || cache.port < PORT_MIN || cache.port > PORT_MAX) cache.port = 10590
    } catch {
      cache = defaults()
    }
    return cache
  }

  function write() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
      fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), 'utf8')
      fs.renameSync(tmp, file)
    } catch (e) {
      // 落盘失败不该把配对/鉴权本身弄挂（内存里的状态仍可用）
      console.warn('[remote] 写 remote.json 失败：', e?.message || e)
    }
  }

  function settings() {
    const c = read()
    return {
      enabled: Boolean(c.enabled),
      port: c.port,
      lan: c.lan !== false,
      allowExec: Boolean(c.allowExec),
      relayUrl: String(c.relayUrl || ''),
      relayEnabled: Boolean(c.relayEnabled),
    }
  }

  /** 改设置：只认这几个键，别的字段（devices/pairing/secret）不能从这里被覆盖。 */
  function updateSettings(patch = {}) {
    const c = read()
    if ('enabled' in patch) c.enabled = Boolean(patch.enabled)
    if ('lan' in patch) c.lan = Boolean(patch.lan)
    if ('allowExec' in patch) c.allowExec = Boolean(patch.allowExec)
    if ('relayEnabled' in patch) c.relayEnabled = Boolean(patch.relayEnabled)
    if ('relayUrl' in patch) {
      const raw = String(patch.relayUrl || '').trim().replace(/\/+$/, '')
      if (raw && !/^https?:\/\/[^\s/]+/i.test(raw)) throw pairError('RELAY_BAD', '中继地址要是 http:// 或 https:// 开头的完整地址', 400)
      if (raw.length > 300) throw pairError('RELAY_BAD', '中继地址太长了', 400)
      c.relayUrl = raw
    }
    if ('port' in patch) {
      const p = Number(patch.port)
      if (!Number.isInteger(p) || p < PORT_MIN || p > PORT_MAX) {
        throw pairError('PORT_BAD', `端口要在 ${PORT_MIN}–${PORT_MAX} 之间`, 400)
      }
      c.port = p
    }
    write()
    return settings()
  }

  /** 这台电脑在中继上的标识：第一次用到时生成，之后固定。 */
  function hostId() {
    const c = read()
    if (typeof c.hostId !== 'string' || c.hostId.length < 10) {
      c.hostId = `h_${randomBytes(8).toString('hex')}`
      write()
    }
    return c.hostId
  }

  function relayInfo() {
    const c = read()
    return { enabled: Boolean(c.relayEnabled), url: String(c.relayUrl || ''), hostId: hostId() }
  }

  /** 媒体链接签名密钥。第一次要的时候生成并落盘（重启后已签出的旧链接不作废）。 */
  function secret() {
    const c = read()
    if (typeof c.secret !== 'string' || c.secret.length < 32) {
      c.secret = randomBytes(32).toString('hex')
      write()
    }
    return c.secret
  }

  // ------------------------------------------------------------ 配对

  function pairingInfo() {
    const c = read()
    const p = c.pairing
    const active = Boolean(p && now() <= Number(p.expiresAt || 0))
    if (p && !active) {
      c.pairing = null
      write()
    }
    return {
      active,
      expiresAt: active ? Number(p.expiresAt) : 0,
      createdAt: active ? Number(p.createdAt || 0) : 0,
    }
  }

  /** 生成一次性配对码。每次调用都会顶掉上一个（手机扫新码，旧码立刻作废）。 */
  function createPairing({ ttlMs = pairingTtlMs } = {}) {
    const c = read()
    let raw = ''
    for (let i = 0; i < CODE_LEN; i++) raw += CODE_ALPHABET[randomBytes(1)[0] % CODE_ALPHABET.length]
    const code = `${raw.slice(0, 4)}-${raw.slice(4)}`
    const at = now()
    c.pairing = { codeHash: sha256(normalizePairCode(code)), expiresAt: at + Math.max(10_000, Number(ttlMs) || pairingTtlMs), createdAt: at, fails: 0 }
    write()
    return { code, expiresAt: c.pairing.expiresAt }
  }

  function cancelPairing() {
    const c = read()
    c.pairing = null
    write()
    return true
  }

  /**
   * 手机拿配对码来换长期 token。成功返回 { device, token }（token 只在这一次返回明文）。
   * 失败抛带 code 的 Error：
   *   PAIR_NONE    当前没有配对在进行
   *   PAIR_EXPIRED 过期了
   *   PAIR_BAD     码不对（还剩几次会写进 message）
   *   PAIR_LOCKED  错太多次，已作废，要电脑上重新生成
   */
  function claimPairing({ code, name, platform = '', publicKey = '', ip = '' } = {}) {
    const c = read()
    const p = c.pairing
    if (!p) throw pairError('PAIR_NONE', '电脑上没有正在进行的配对，请在电脑上点「生成配对码」', 410)
    const at = now()
    if (at > Number(p.expiresAt || 0)) {
      c.pairing = null
      write()
      throw pairError('PAIR_EXPIRED', '配对码过期了，请在电脑上重新生成', 410)
    }
    const got = sha256(normalizePairCode(code))
    if (!normalizePairCode(code) || !hexEq(got, p.codeHash)) {
      p.fails = Number(p.fails || 0) + 1
      if (p.fails >= maxPairFails) {
        c.pairing = null
        write()
        throw pairError('PAIR_LOCKED', '配对码输错太多次，已作废，请在电脑上重新生成', 429)
      }
      const left = Math.max(1, maxPairFails - p.fails)
      write()
      throw pairError('PAIR_BAD', `配对码不对，还可以再试 ${left} 次`, 400)
    }

    const token = randomBytes(32).toString('base64url')
    // 端到端加密密钥（云中继用）：手机与电脑各存一份，中继只转发密文。
    const e2eKey = randomBytes(32).toString('hex')
    const device = {
      id: `d_${randomBytes(6).toString('hex')}`,
      name: cleanDeviceName(name, '手机'),
      platform: String(platform || '').replace(/[^a-z0-9_-]/gi, '').slice(0, 24),
      publicKey: String(publicKey || '').slice(0, 512),
      tokenHash: sha256(token),
      e2eKey,
      createdAt: at,
      lastSeenAt: at,
      lastIp: String(ip || '').slice(0, 64),
    }
    c.devices.push(device)
    c.pairing = null
    c.lastPairedAt = at
    write()
    const relay = relayInfo()
    return {
      device: publicDevice(device),
      token,
      e2eKey,
      hostId: relay.hostId,
      relay: { url: relay.url, enabled: relay.enabled },
    }
  }

  // ------------------------------------------------------------ 设备

  /** 校验 Bearer token。成功返回设备公开信息（并节流更新 lastSeenAt），失败 null。 */
  function verifyToken(token, { ip = '' } = {}) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 200) return null
    const c = read()
    const h = sha256(token)
    for (const d of c.devices) {
      if (!hexEq(h, d.tokenHash)) continue
      const at = now()
      if (at - Number(d.lastSeenAt || 0) > touchThrottleMs || (ip && ip !== d.lastIp)) {
        d.lastSeenAt = at
        if (ip) d.lastIp = String(ip).slice(0, 64)
        write()
      }
      return publicDevice(d)
    }
    return null
  }

  function listDevices() {
    return read()
      .devices.slice()
      .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
      .map(publicDevice)
  }

  function revokeDevice(id) {
    const c = read()
    const i = c.devices.findIndex((d) => d.id === String(id || ''))
    if (i < 0) return false
    c.devices.splice(i, 1)
    write()
    return true
  }

  function renameDevice(id, name) {
    const c = read()
    const d = c.devices.find((x) => x.id === String(id || ''))
    if (!d) return null
    d.name = cleanDeviceName(name, d.name || '手机')
    write()
    return publicDevice(d)
  }

  function deviceById(id) {
    const d = read().devices.find((x) => x.id === String(id || ''))
    return d ? publicDevice(d) : null
  }

  /** 端到端密钥（只给主进程的云中继客户端解密用，绝不出现在公开设备信息里）。 */
  function deviceKey(id) {
    const d = read().devices.find((x) => x.id === String(id || ''))
    return d && typeof d.e2eKey === 'string' ? d.e2eKey : ''
  }

  function lastPairedAt() {
    return Number(read().lastPairedAt || 0)
  }

  return {
    file,
    settings,
    updateSettings,
    hostId,
    relayInfo,
    secret,
    pairingInfo,
    createPairing,
    cancelPairing,
    claimPairing,
    verifyToken,
    listDevices,
    revokeDevice,
    renameDevice,
    deviceById,
    deviceKey,
    lastPairedAt,
  }
}
