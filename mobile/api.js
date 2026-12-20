/**
 * 西柚手机端 · 传输层（2026-12-20，M2/M3）
 *
 * 两种连接方式共用这一层对页面暴露的 API：
 *   · 直连（同 Wi-Fi 或本机）：RPC 走电脑网关的 HTTP POST /api/rpc，事件走 /ws；
 *   · 云中继（外网）：页面/请求走中继，业务帧用配对时拿到的 e2eKey 做 AES-256-GCM
 *     端到端加密（密文见 mobile/relay.js），中继只转发。
 *
 * 选择逻辑：页面开在中继域名下 → 直接用中继；页面开在电脑局域网地址下 → 先直连，
 * 连不上电脑时自动切中继重试（同一份 token / e2eKey 两种通道通用）。
 *
 * 本文件只依赖浏览器：fetch / WebSocket / localStorage / WebCrypto。所有登录态都在
 * localStorage（token 不进 URL、不进日志）。
 */
import { createRelayTransport, pairViaRelay } from './relay.js'

const KEY_TOKEN = 'xyt.remote.token'
const KEY_DEVICE = 'xyt.remote.deviceName'
const KEY_BASE = 'xyt.remote.base'
const KEY_RELAY = 'xyt.remote.relay'

export class ApiError extends Error {
  constructor(message, code = '', status = 0) {
    super(message)
    this.code = code
    this.status = status
  }
}

const listeners = {
  event: new Set(), // (ev) => void
  ws: new Set(), // (state) => void
  unauthorized: new Set(), // () => void
}

function emit(type, payload) {
  for (const fn of [...listeners[type]]) {
    try {
      fn(payload)
    } catch {
      /* 单个监听器坏了不影响其他 */
    }
  }
}

export function onEvent(fn) {
  listeners.event.add(fn)
  return () => listeners.event.delete(fn)
}
export function onWsState(fn) {
  listeners.ws.add(fn)
  return () => listeners.ws.delete(fn)
}
export function onUnauthorized(fn) {
  listeners.unauthorized.add(fn)
  return () => listeners.unauthorized.delete(fn)
}

/** localStorage 写不进去时（隐私模式）也能完成当次会话。 */
const mem = { token: '', base: '', relay: null }

function lsGet(key) {
  try {
    return localStorage.getItem(key) || ''
  } catch {
    return ''
  }
}
function lsSet(key, v) {
  try {
    if (v) localStorage.setItem(key, v)
    else localStorage.removeItem(key)
  } catch {
    /* 忽略 */
  }
}

export const session = {
  get token() {
    return lsGet(KEY_TOKEN) || mem.token
  },
  set token(v) {
    lsSet(KEY_TOKEN, v)
    mem.token = v || ''
  },
  /** 页面没运行在电脑网关上（Capacitor 壳 / 中继）时，手动填/扫码得到的电脑或中继地址。 */
  get base() {
    return lsGet(KEY_BASE) || mem.base
  },
  set base(v) {
    const s = String(v || '').replace(/\/+$/, '')
    lsSet(KEY_BASE, s)
    mem.base = s
  },
  /** 云中继信息 { url, hostId, deviceId, e2eKey }（配对时下发）。 */
  get relay() {
    try {
      const raw = lsGet(KEY_RELAY)
      if (raw) {
        const obj = JSON.parse(raw)
        if (obj && obj.url && obj.hostId && obj.deviceId && obj.e2eKey) return obj
      }
    } catch {
      /* 坏了当没有 */
    }
    return mem.relay
  },
  set relay(v) {
    mem.relay = v || null
    lsSet(KEY_RELAY, v ? JSON.stringify(v) : '')
  },
  get deviceName() {
    return lsGet(KEY_DEVICE) || ''
  },
  set deviceName(v) {
    lsSet(KEY_DEVICE, v)
  },
}

const getToken = () => session.token
const getBase = () => session.base || (location.protocol.startsWith('http') ? location.origin : '')

/** 拼一个绝对地址（直连时 base 为空 = 同源）。 */
export function apiUrl(path) {
  const b = getBase()
  if (!b) return path
  return b.replace(/\/+$/, '') + path
}

export function deviceLabel() {
  const ua = navigator.userAgent || ''
  if (/iPhone/i.test(ua)) return '我的 iPhone'
  if (/iPad/i.test(ua)) return '我的 iPad'
  if (/Android/i.test(ua)) return '我的安卓手机'
  return '我的手机'
}

function platformName() {
  const ua = navigator.userAgent || ''
  if (/iPhone|iPad|iPod/i.test(ua)) return 'ios'
  if (/Android/i.test(ua)) return 'android'
  return 'web'
}

async function readJson(res) {
  try {
    return await res.json()
  } catch {
    return { ok: false, error: `电脑返回了看不懂的内容（HTTP ${res.status}）` }
  }
}

/** 登录后的基础信息缓存（/api/me 的结果）。 */
export const memInfo = { pc: '许愿台', version: '', deviceId: '', deviceName: '' }

// ────────────────────────────────────────────── 中继连接

let relayConn = null
let forceRelay = false

function relayInfo() {
  return session.relay || null
}

/** 页面是不是从中继地址打开的（中继域名 = 当前页面/基地址的域名）。 */
function openedFromRelay() {
  const r = relayInfo()
  if (!r || !r.url) return false
  try {
    const cur = new URL(getBase() || location.origin)
    const rel = new URL(r.url)
    return cur.host === rel.host
  } catch {
    return false
  }
}

function useRelay() {
  return Boolean(relayInfo()) && (forceRelay || openedFromRelay())
}

function ensureRelayConn() {
  const r = relayInfo()
  if (!r) return null
  if (!relayConn) {
    relayConn = createRelayTransport({
      url: r.url,
      hostId: r.hostId,
      deviceId: r.deviceId,
      e2eKey: r.e2eKey,
      onEvent: (ev) => emit('event', ev),
      onState: (st) => {
        if (st === 'online') emit('ws', 'online')
        else if (st === 'connecting') emit('ws', 'connecting')
        else if (st === 'offline') emit('ws', 'offline')
      },
    })
  }
  return relayConn
}

/** 直连不通时切到中继：停掉直连 WS，起中继连接并把当前订阅带过去。 */
function switchToRelay() {
  const r = relayInfo()
  if (!r) return false
  forceRelay = true
  wsClose(false)
  const c = ensureRelayConn()
  if (!c) return false
  c.start()
  for (const pid of subs) c.subscribe(pid, lastAt.get(pid) || 0)
  return true
}

async function relayRequest(kind, payload, timeoutMs) {
  const c = ensureRelayConn()
  if (!c) throw new ApiError('没有中继配置', 'NO_RELAY')
  // 页面刚打开时中继 WS 还在握手：先等它 ready，别让第一个 RPC 直接报「不在线」
  if (!c.isOnline()) {
    c.start()
    await c.waitOnline(6000)
  }
  return c.request(kind, payload, timeoutMs)
}

// ────────────────────────────────────────────── 配对 / 登录

/**
 * 配对：拿电脑上的配对码换长期 token。
 *   · 普通（直连）：POST 电脑的 /api/pair/claim；
 *   · 经中继：传了 hostId（二维码里带 &host=）时，连中继发 pair 请求，由电脑处理。
 */
export async function claimPairing({ code, name = '', base = '', hostId = '' } = {}) {
  const devName = String(name || '').trim() || deviceLabel()
  if (hostId) {
    if (!base) throw new ApiError('二维码里没有中继地址', 'BAD_QR')
    const r = await pairViaRelay({ url: base, hostId, code: String(code || '').trim(), name: devName, platform: platformName() })
    session.token = r.token
    session.deviceName = r.deviceName || devName
    session.relay = { url: base.replace(/\/+$/, ''), hostId: r.hostId || hostId, deviceId: r.deviceId, e2eKey: r.e2eKey }
    // 中继模式不记「电脑地址」：页面是从中继加载的，所有请求走 relay 配置里的 url
    session.base = ''
    forceRelay = true
    memInfo.pc = r.pc || '许愿台'
    memInfo.version = r.version || ''
    memInfo.deviceId = r.deviceId || ''
    return r
  }
  if (base) session.base = base
  const res = await fetch(apiUrl('/api/pair/claim'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: String(code || '').trim(), name: devName, platform: platformName() }),
  }).catch(() => null)
  if (!res) throw new ApiError('连不上电脑，检查手机和电脑是不是在同一个 Wi-Fi', 'NETWORK')
  const j = await readJson(res)
  if (!res.ok || !j.ok) throw new ApiError(j.error || '配对失败', j.code || '', res.status)
  session.token = j.token
  session.deviceName = j.deviceName || devName
  memInfo.pc = j.pc || '许愿台'
  memInfo.version = j.version || ''
  memInfo.deviceId = j.deviceId || ''
  // 电脑开了云中继时顺便把中继信息存下来：以后出门在外自动走中继（端到端加密）
  if (j.e2eKey && j.hostId && j.relayUrl) {
    session.relay = { url: j.relayUrl, hostId: j.hostId, deviceId: j.deviceId, e2eKey: j.e2eKey }
  } else {
    session.relay = null
  }
  forceRelay = false
  return j
}

export function logout() {
  session.token = ''
  session.relay = null
  // 电脑地址也清掉：下次配对可能是另一台电脑 / 另一个网络；Capacitor 壳重新填一次
  session.base = ''
  forceRelay = false
  wsClose(true)
  wsUnsubscribeAll()
  try {
    relayConn?.stop()
  } catch {
    /* 忽略 */
  }
  relayConn = null
  memInfo.deviceId = ''
  memInfo.deviceName = ''
}

function unwrapRelayResult(res) {
  if (!res || typeof res !== 'object') throw new ApiError('电脑没有返回内容', 'BAD_RESULT')
  if (res.code === 'UNAUTHORIZED') {
    emit('unauthorized')
    throw new ApiError(res.error || '登录已失效，请重新配对', 'UNAUTHORIZED', 401)
  }
  if (!res.ok) throw new ApiError(res.error || '调用失败', res.code || '')
  return res.data
}

/**
 * 调电脑上的一个通道（白名单见 core/remote/allowlist.js）。
 * 返回 data；失败抛 ApiError（带 code：UNAUTHORIZED / FORBIDDEN_CHANNEL / NETWORK / ...）。
 */
/** 这几条「一调就跑到 Agent 这一轮结束」的通道走中继时不能按 25 秒超时（写一章要几分钟）。 */
const LONG_RPC_CHANNELS = new Set(['flow:agentSend', 'flow:agentApprove', 'flow:agentSkip', 'agent:subtaskResume'])

export async function rpc(channel, ...args) {
  const token = getToken()
  if (!token) throw new ApiError('还没配对', 'UNAUTHORIZED', 401)
  const relayTimeout = LONG_RPC_CHANNELS.has(channel) ? 30 * 60_000 : 25000

  if (useRelay()) {
    try {
      const res = await relayRequest('rpc', { channel, args }, relayTimeout)
      return unwrapRelayResult(res)
    } catch (e) {
      // 中继上电脑不在线：如果当前页面其实在电脑局域网里，退回直连试一次
      if (e?.code === 'OFFLINE' && !openedFromRelay()) {
        forceRelay = false
        wsConnect()
      } else if (e?.code === 'OFFLINE') {
        throw new ApiError('电脑不在线：电脑上的许愿台没开，或者电脑没连上中继', 'OFFLINE')
      } else if (e?.message && !e.code) {
        throw new ApiError(e.message, 'RELAY')
      } else throw e
    }
  }

  let res
  try {
    res = await fetch(apiUrl('/api/rpc'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ channel, args }),
    })
  } catch {
    // 电脑连不上 → 有中继信息就切中继再试
    if (relayInfo() && !forceRelay && switchToRelay()) {
      const r2 = await relayRequest('rpc', { channel, args }, relayTimeout)
      return unwrapRelayResult(r2)
    }
    throw new ApiError('连不上电脑（手机和电脑要在同一个 Wi-Fi，电脑上软件要开着）', 'NETWORK')
  }
  const j = await readJson(res)
  if (res.status === 401) {
    emit('unauthorized')
    throw new ApiError(j.error || '登录已失效，请重新配对', 'UNAUTHORIZED', 401)
  }
  if (!res.ok || !j.ok) throw new ApiError(j.error || `调用失败（HTTP ${res.status}）`, j.code || '', res.status)
  return j.data
}

/** 批量把「项目内相对路径」换成媒体链接（带签名）。返回的 url 是相对路径，用 mediaSrc 取真实 src。 */
export async function signMedia(items) {
  if (!Array.isArray(items) || !items.length) return { urls: [], errors: [] }
  if (useRelay()) {
    try {
      const r = await relayRequest('sign', { items })
      return { urls: Array.isArray(r?.urls) ? r.urls : items.map(() => null), errors: Array.isArray(r?.errors) ? r.errors : [] }
    } catch {
      return { urls: items.map(() => null), errors: items.map(() => '中继签名失败') }
    }
  }
  const token = getToken()
  if (!token) return { urls: items.map(() => null), errors: items.map(() => '未配对') }
  let res
  try {
    res = await fetch(apiUrl('/api/media/sign'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ items }),
    })
  } catch {
    return { urls: items.map(() => null), errors: items.map(() => '连不上电脑') }
  }
  const j = await readJson(res)
  if (!j.ok) return { urls: items.map(() => null), errors: items.map(() => j.error || '签名失败') }
  return { urls: Array.isArray(j.urls) ? j.urls : [], errors: Array.isArray(j.errors) ? j.errors : [] }
}

/**
 * 把一个媒体相对链接变成 <img>/<video> 能用的 src：
 *   · 直连：电脑地址 + 相对路径；
 *   · 中继：经中继分块取回（密文），在手机上拼成 Blob URL。
 */
export async function mediaSrc(signedPath) {
  if (!signedPath) return ''
  if (useRelay()) {
    const c = ensureRelayConn()
    if (!c) throw new ApiError('没有中继配置', 'NO_RELAY')
    if (!c.isOnline()) {
      c.start()
      await c.waitOnline(6000)
    }
    return c.mediaSrc(signedPath)
  }
  return apiUrl(signedPath)
}

/** 当前登录的设备 & 电脑信息。 */
export async function me() {
  const token = getToken()
  if (!token) throw new ApiError('还没配对', 'UNAUTHORIZED', 401)
  if (useRelay()) {
    const res = await relayRequest('me', {})
    const j = unwrapRelayResult(res)
    memInfo.pc = j.pc || '许愿台'
    memInfo.version = j.version || ''
    memInfo.deviceId = j.device?.id || ''
    memInfo.deviceName = j.device?.name || ''
    return j
  }
  const res = await fetch(apiUrl('/api/me'), { headers: { authorization: `Bearer ${token}` } }).catch(() => null)
  if (!res) throw new ApiError('连不上电脑', 'NETWORK')
  const j = await readJson(res)
  if (res.status === 401) {
    emit('unauthorized')
    throw new ApiError(j.error || '登录已失效', 'UNAUTHORIZED', 401)
  }
  if (!j.ok) throw new ApiError(j.error || '读取失败')
  memInfo.pc = j.pc || '许愿台'
  memInfo.version = j.version || ''
  memInfo.deviceId = j.device?.id || ''
  memInfo.deviceName = j.device?.name || ''
  return j
}

// ────────────────────────────────────────────── WebSocket 事件订阅（直连）

let ws = null
let wsOpen = false
let wsAttempt = 0
let reconnectTimer = null
let pingTimer = null
const subs = new Set() // 订阅的 projectId
const lastAt = new Map() // projectId → 最后收到的事件时间（重连时 since）

function setWsState(state) {
  emit('ws', state)
}

function wsUrl() {
  const b = getBase()
  if (!b) {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
    return `${proto}//${location.host}/ws`
  }
  const u = new URL(b)
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'
  u.pathname = '/ws'
  u.search = ''
  return u.toString()
}

function wsSend(obj) {
  // 注意：不能判 wsOpen —— 首条 auth 必须在收到 ready 之前发出去
  if (!ws || ws.readyState !== 1) return false
  try {
    ws.send(JSON.stringify(obj))
    return true
  } catch {
    return false
  }
}

function wsClose(manual = false) {
  if (reconnectTimer) clearTimeout(reconnectTimer)
  reconnectTimer = null
  if (pingTimer) clearInterval(pingTimer)
  pingTimer = null
  const sock = ws
  ws = null
  wsOpen = false
  if (sock) {
    try {
      sock.close()
    } catch {
      /* 忽略 */
    }
  }
  if (manual) wsAttempt = 0
  if (!manual && useRelay()) return // 切中继时由中继层发状态
  if (manual) setWsState('closed')
}

function scheduleReconnect() {
  if (reconnectTimer) return
  const wait = Math.min(5000, 800 + wsAttempt * 700)
  wsAttempt += 1
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    wsConnect()
  }, wait)
}

function wsResubscribe() {
  for (const pid of subs) {
    wsSend({ type: 'sub', projectId: pid, since: lastAt.get(pid) || 0 })
  }
}

function wsHandleMessage(raw) {
  let msg
  try {
    msg = JSON.parse(String(raw))
  } catch {
    return
  }
  if (!msg || typeof msg !== 'object') return
  if (msg.type === 'ready') {
    wsAttempt = 0
    wsOpen = true
    memInfo.deviceId = msg.deviceId || memInfo.deviceId
    if (msg.pc) memInfo.pc = msg.pc
    setWsState('online')
    wsResubscribe()
    if (pingTimer) clearInterval(pingTimer)
    pingTimer = setInterval(() => wsSend({ type: 'ping', t: Date.now() }), 25000)
    return
  }
  if (msg.type === 'auth-failed' || msg.type === 'revoked') {
    session.token = ''
    wsClose(true)
    emit('unauthorized')
    return
  }
  if (msg.type === 'event' && msg.event) {
    const ev = msg.event
    const pid = String(ev.projectId || '')
    if (pid) lastAt.set(pid, Math.max(lastAt.get(pid) || 0, Number(ev.at) || 0))
    emit('event', ev)
    return
  }
  if (msg.type === 'events' && Array.isArray(msg.events)) {
    const pid = String(msg.projectId || '')
    for (const ev of msg.events) {
      if (pid) lastAt.set(pid, Math.max(lastAt.get(pid) || 0, Number(ev.at) || 0))
      emit('event', ev)
    }
  }
}

export function wsConnect() {
  if (!getToken()) return
  if (useRelay()) {
    const c = ensureRelayConn()
    c?.start()
    return
  }
  if (ws && (wsOpen || ws.readyState === 0)) return
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
  let sock
  try {
    sock = new WebSocket(wsUrl())
  } catch {
    scheduleReconnect()
    return
  }
  ws = sock
  wsOpen = false
  setWsState('connecting')
  sock.addEventListener('open', () => {
    if (ws !== sock) return
    wsSend({ type: 'auth', token: getToken() })
  })
  sock.addEventListener('message', (ev) => {
    if (ws !== sock) return
    wsHandleMessage(ev.data)
  })
  sock.addEventListener('close', () => {
    if (ws !== sock) return
    ws = null
    wsOpen = false
    if (pingTimer) clearInterval(pingTimer)
    pingTimer = null
    setWsState('offline')
    if (getToken() && !useRelay()) scheduleReconnect()
  })
  sock.addEventListener('error', () => {
    /* close 会跟着来 */
  })
}

/** 订阅某个项目的事件（切项目时换订阅）。 */
export function wsSubscribe(projectId) {
  const pid = String(projectId || '').trim()
  subs.clear()
  if (pid) subs.add(pid)
  if (useRelay()) {
    ensureRelayConn()?.subscribe(pid, lastAt.get(pid) || 0)
    return
  }
  if (wsOpen && pid) wsSend({ type: 'sub', projectId: pid, since: lastAt.get(pid) || 0 })
}

export function wsUnsubscribeAll() {
  subs.clear()
  if (useRelay()) ensureRelayConn()?.subscribe('', 0)
}

export function wsState() {
  if (useRelay()) {
    const c = ensureRelayConn()
    return c && c.isOnline() ? 'online' : 'offline'
  }
  return wsOpen ? 'online' : 'offline'
}

export function lastEventAt(projectId) {
  return lastAt.get(String(projectId || '')) || 0
}

export function transportMode() {
  return useRelay() ? 'relay' : 'direct'
}

// 调试用（冒烟脚本 / 排查连接问题；不含 token）
if (typeof window !== 'undefined') {
  window.__xytDebug = () => ({ mode: transportMode(), open: wsOpen, subs: [...subs], lastAt: Object.fromEntries(lastAt), base: getBase(), hasToken: Boolean(getToken()), relay: Boolean(relayInfo()) })
}
