/**
 * 电脑端的云中继客户端（2026-12-20，M3）。
 *
 * 电脑主动出站连到中继（WebSocket），所以家里/公司没有公网 IP 也能被手机连上。
 * 职责：
 *   · 用 hostId 在中继登记自己；
 *   · 处理手机经中继发来的「配对」请求（明文，只此一步，返回 token + e2eKey）；
 *   · 之后所有业务请求都是 AES-256-GCM 密文（core/remote/crypto.js），按设备 e2eKey 解密、
 *     走与局域网网关同一套白名单 + callChannel + 媒体签名票；
 *   · 订阅：手机订阅某项目后，把 agentHub 里该项目的事件加密推给那台手机；
 *   · 媒体：手机没有到电脑的 HTTP 直连，图片/视频经「签名票 + 分块」取（每块 1.5MB 原文）。
 *
 * 不引第三方依赖：用 Node 22 内置的全局 WebSocket（Electron 主进程同为 Node 22）。
 */
import fs from 'node:fs/promises'
import { decryptFrame, encryptFrame } from './crypto.js'
import { checkRemoteCall } from './allowlist.js'
import { mimeOf } from './media.js'

const MEDIA_CHUNK = 1.5 * 1024 * 1024
const MAX_SIGN_ITEMS = 300

export function createRelayClient({ store, hub, callChannel, media, appName = '许愿台', version = '', log = console } = {}) {
  if (!store) throw new Error('createRelayClient 需要 store')
  if (typeof callChannel !== 'function') throw new Error('createRelayClient 需要 callChannel')

  let ws = null
  let started = false
  let online = false
  let url = ''
  let attempt = 0
  let reconnectTimer = null
  let pingTimer = null
  /** clientId → { deviceId, key, projects:Set<string>, unsubHub:Function|null } */
  const clients = new Map()

  const opts = {
    onEvent: () => {},
  }

  function send(obj) {
    if (!ws || ws.readyState !== 1) return false
    try {
      ws.send(JSON.stringify(obj))
      return true
    } catch {
      return false
    }
  }

  function wsEndpoint() {
    const u = String(url || '').trim().replace(/\/+$/, '')
    if (!u) return ''
    const base = u.replace(/^http/i, 'ws')
    return `${base}/relay`
  }

  function clearTimers() {
    if (reconnectTimer) clearTimeout(reconnectTimer)
    reconnectTimer = null
    if (pingTimer) clearInterval(pingTimer)
    pingTimer = null
  }

  function dropClientSubs(from) {
    const c = clients.get(String(from || ''))
    if (!c) return
    try {
      c.unsubHub?.()
    } catch {
      /* 忽略 */
    }
    clients.delete(String(from || ''))
  }

  function encryptFor(clientId, deviceId, key, obj) {
    try {
      return encryptFrame(key, deviceId, obj)
    } catch (e) {
      log.warn?.('[relay] 加密失败：', e?.message || e)
      return ''
    }
  }

  async function handleRpc(deviceId, channel, args) {
    const settings = store.settings()
    const gate = checkRemoteCall(channel, args, { allowExec: settings.allowExec })
    if (!gate.ok) return { ok: false, error: gate.error, code: 'FORBIDDEN_CHANNEL' }
    try {
      const r = await callChannel(channel, args)
      if (r && typeof r === 'object' && 'ok' in r) return r
      return { ok: true, data: r }
    } catch (e) {
      log.warn?.('[relay] rpc 失败：', channel, e?.message || e)
      return { ok: false, error: '电脑上处理这个请求时出错了' }
    }
  }

  async function handleSign(items) {
    const list = Array.isArray(items) ? items.slice(0, MAX_SIGN_ITEMS) : []
    const urls = []
    const errors = []
    for (const it of list) {
      let r
      if (it && typeof it === 'object' && it.projectId) r = await media.signProjectFile(it.projectId, it.rel)
      else r = await media.signPath(typeof it === 'string' ? it : it?.path)
      if (r?.ok) {
        urls.push(r.url)
        errors.push(null)
      } else {
        urls.push(null)
        errors.push(String(r?.error || '取不到'))
      }
    }
    return { ok: true, urls, errors }
  }

  async function handleMedia(q, offset, size) {
    let u
    try {
      u = new URL(String(q || ''), 'http://localhost')
    } catch {
      return { ok: false, error: '链接不对' }
    }
    if (u.pathname !== '/api/media') return { ok: false, error: '链接不对' }
    const v = await media.verifyTicket({
      p: u.searchParams.get('p') || '',
      e: u.searchParams.get('e') || '',
      s: u.searchParams.get('s') || '',
    })
    if (!v.ok) return { ok: false, error: v.error || '链接不对', status: v.status }
    let st
    try {
      st = await fs.stat(v.abs)
    } catch {
      return { ok: false, error: '文件不存在' }
    }
    const total = st.size
    const off = Math.max(0, Math.min(total, Math.floor(Number(offset) || 0)))
    const want = Math.max(1, Math.min(MEDIA_CHUNK, Math.floor(Number(size) || MEDIA_CHUNK)))
    const len = Math.min(want, total - off)
    if (len <= 0) return { ok: true, b64: '', total, mime: mimeOf(v.abs) }
    let fh
    try {
      fh = await fs.open(v.abs, 'r')
      const buf = Buffer.allocUnsafe(len)
      await fh.read(buf, 0, len, off)
      return { ok: true, b64: buf.toString('base64'), total, mime: mimeOf(v.abs) }
    } catch {
      return { ok: false, error: '读文件失败' }
    } finally {
      try {
        await fh?.close()
      } catch {
        /* 忽略 */
      }
    }
  }

  async function handleRequest(from, deviceId, key, req) {
    const id = req?.id ?? 0
    const kind = String(req?.kind || '')
    const reply = (result) => {
      const enc = encryptFor(from, deviceId, key, { id, kind: 'res', result })
      if (enc) send({ type: 'msg', to: from, data: enc })
    }
    if (kind === 'rpc') {
      const result = await handleRpc(deviceId, String(req.channel || ''), Array.isArray(req.args) ? req.args : [])
      reply(result)
      return
    }
    if (kind === 'sign') {
      reply(await handleSign(req.items))
      return
    }
    if (kind === 'me') {
      // 与 rpc 一样用 { ok, data } 信封：手机端 api.me() 的 unwrapRelayResult 读的是 data
      reply({ ok: true, data: { device: store.deviceById(deviceId), pc: appName, version, serverTime: Date.now() } })
      return
    }
    if (kind === 'media') {
      reply(await handleMedia(req.q, req.offset, req.size))
      return
    }
    if (kind === 'sub' || kind === 'unsub') {
      let c = clients.get(from)
      if (!c) {
        c = { deviceId, key, projects: new Set(), unsubHub: null }
        clients.set(from, c)
      }
      c.deviceId = deviceId
      c.key = key
      const pid = String(req.projectId || '').trim()
      if (kind === 'sub' && pid) {
        c.projects.add(pid)
        if (!c.unsubHub && hub) {
          c.unsubHub = hub.subscribe((ev) => {
            const p = String(ev?.projectId || '')
            if (!c.projects.has(p) && !c.projects.has('*')) return
            const enc = encryptFor(from, c.deviceId, c.key, { id: 0, kind: 'event', event: ev })
            if (enc) send({ type: 'msg', to: from, data: enc })
          })
        }
        reply({ ok: true, subscribed: pid })
        // 补发断线期间漏掉的事件（带 id:0 的推送帧）
        const events = hub ? hub.replay({ projectId: pid, since: Number(req.since) || 0, limit: 200 }) : []
        for (const ev of events) {
          const enc = encryptFor(from, c.deviceId, c.key, { id: 0, kind: 'event', event: ev })
          if (enc) send({ type: 'msg', to: from, data: enc })
        }
        return
      }
      if (kind === 'unsub' && pid) {
        c.projects.delete(pid)
        if (!c.projects.size) dropClientSubs(from)
      }
      reply({ ok: true })
      return
    }
    if (kind === 'ping') {
      reply({ ok: true, now: Date.now() })
      return
    }
    reply({ ok: false, error: '不认识的请求类型' })
  }

  function onMessage(raw) {
    let msg
    try {
      msg = JSON.parse(String(raw))
    } catch {
      return
    }
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'hello-ok') {
      online = true
      attempt = 0
      log.log?.('[relay] 已连上云中继')
      return
    }
    if (msg.type === 'pair') {
      try {
        const r = store.claimPairing({
          code: msg.code,
          name: msg.name,
          platform: msg.platform,
          ip: 'relay',
        })
        send({
          type: 'pair-result',
          to: msg.from,
          result: {
            ok: true,
            token: r.token,
            deviceId: r.device.id,
            deviceName: r.device.name,
            e2eKey: r.e2eKey,
            hostId: r.hostId,
            pc: appName,
            version,
          },
        })
      } catch (e) {
        send({
          type: 'pair-result',
          to: msg.from,
          result: { ok: false, error: String(e?.message || '配对失败'), code: String(e?.code || '') },
        })
      }
      return
    }
    if (msg.type === 'msg' && typeof msg.data === 'string') {
      let frame
      try {
        frame = JSON.parse(msg.data)
      } catch {
        return
      }
      const deviceId = String(frame?.d || '')
      const key = deviceId ? store.deviceKey(deviceId) : ''
      if (!key) {
        // 未配对 / 已吊销：解不开，也不回任何东西
        return
      }
      let req
      try {
        req = decryptFrame(key, frame)
      } catch {
        return
      }
      handleRequest(String(msg.from || ''), deviceId, key, req).catch((e) => {
        log.warn?.('[relay] 处理请求出错：', e?.message || e)
      })
    }
  }

  function scheduleReconnect() {
    if (!started || reconnectTimer) return
    const wait = Math.min(10_000, 1200 + attempt * 900)
    attempt += 1
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      connect()
    }, wait)
    reconnectTimer.unref?.()
  }

  function connect() {
    if (!started || !url) return
    if (typeof WebSocket === 'undefined') {
      log.warn?.('[relay] 当前 Node 没有全局 WebSocket，无法启用云中继')
      return
    }
    const ep = wsEndpoint()
    let sock
    try {
      sock = new WebSocket(ep)
    } catch {
      scheduleReconnect()
      return
    }
    ws = sock
    online = false
    sock.addEventListener('open', () => {
      if (ws !== sock) return
      send({ type: 'hello', role: 'host', hostId: store.hostId() })
      if (pingTimer) clearInterval(pingTimer)
      pingTimer = setInterval(() => send({ type: 'ping', t: Date.now() }), 25_000)
      pingTimer.unref?.()
    })
    sock.addEventListener('message', (ev) => {
      if (ws !== sock) return
      onMessage(ev.data)
    })
    sock.addEventListener('close', () => {
      if (ws !== sock) return
      ws = null
      online = false
      if (pingTimer) clearInterval(pingTimer)
      pingTimer = null
      for (const from of [...clients.keys()]) dropClientSubs(from)
      if (started) scheduleReconnect()
    })
    sock.addEventListener('error', () => {
      /* close 会跟着来 */
    })
  }

  function start(urlArg) {
    const next = String(urlArg || '').trim().replace(/\/+$/, '')
    if (!next) return status()
    if (started && url === next) return status()
    stop()
    url = next
    started = true
    attempt = 0
    connect()
    return status()
  }

  function stop() {
    started = false
    url = ''
    online = false
    clearTimers()
    for (const from of [...clients.keys()]) dropClientSubs(from)
    const sock = ws
    ws = null
    if (sock) {
      try {
        sock.close()
      } catch {
        /* 忽略 */
      }
    }
  }

  function status() {
    return { running: started, online, url, hostId: store.hostId() }
  }

  return { start, stop, status, _opts: opts }
}
