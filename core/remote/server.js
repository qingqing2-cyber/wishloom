/**
 * 手机端远程网关（2026-12-20，手机端 · M1）。
 *
 * 电脑上跑的一个小 HTTP + WebSocket 服务：
 *   GET  /                         手机 PWA 页面（mobile/ 目录，由这里静态托管）
 *   GET  /health                   存活探测（无鉴权，不带任何敏感信息）
 *   POST /api/pair/claim           配对码换设备 token（唯一不需要 token 的业务口）
 *   POST /api/rpc                  { channel, args } → 走电脑上的同一套 IPC 处理函数
 *   POST /api/media/sign           批量换媒体签名链接
 *   GET  /api/media?p=&e=&s=       凭签名票取文件（图片/视频/音频，支持 Range）
 *   WS   /ws                       事件订阅：首条消息 {type:'auth', token} 后
 *                                  sub / unsub / replay / ping → event 推送
 *
 * 设计约束：
 *   · 只依赖 node 自带模块（http / crypto / fs），不引 ws 等运行时依赖；
 *   · 除 /health、/api/pair/claim 与 /api/media（凭 HMAC 签名票）外，全部要 Bearer token；
 *   · 业务接口严格按 core/remote/allowlist.js 白名单放行（不是整个 IPC 都开）；
 *   · 错误统一成 { ok:false, error }，不把堆栈/绝对路径回给手机；
 *   · 请求体有上限，防止被灌大包。
 */
import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { attachWs } from './ws.js'
import { checkRemoteCall } from './allowlist.js'
import { mimeOf } from './media.js'

const MAX_JSON_BODY = 8 * 1024 * 1024
const MAX_SIGN_ITEMS = 300
const WS_AUTH_TIMEOUT_MS = 8_000

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
}

function corsHeaders() {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-max-age': '600',
  }
}

function sendJson(res, status, obj) {
  if (res.headersSent) {
    try {
      res.end()
    } catch {
      /* 忽略 */
    }
    return
  }
  const body = Buffer.from(JSON.stringify(obj), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...corsHeaders(),
  })
  res.end(body)
}

function sendText(res, status, text) {
  if (res.headersSent) return
  const body = Buffer.from(String(text || ''), 'utf8')
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...corsHeaders(),
  })
  res.end(body)
}

function httpError(status, message, code = '') {
  const e = new Error(message)
  e.status = status
  e.code = code
  return e
}

function readJson(req, limit = MAX_JSON_BODY) {
  return new Promise((resolve, reject) => {
    const cl = Number(req.headers['content-length'] || 0)
    if (cl && cl > limit) {
      reject(httpError(413, '请求体太大', 'TOO_LARGE'))
      req.resume()
      return
    }
    let size = 0
    const chunks = []
    let done = false
    req.on('data', (c) => {
      if (done) return
      size += c.length
      if (size > limit) {
        done = true
        reject(httpError(413, '请求体太大', 'TOO_LARGE'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      if (done) return
      done = true
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        resolve({})
        return
      }
      try {
        const v = JSON.parse(raw)
        if (!v || typeof v !== 'object' || Array.isArray(v)) {
          reject(httpError(400, '请求体要是 JSON 对象', 'BAD_JSON'))
          return
        }
        resolve(v)
      } catch {
        reject(httpError(400, '请求体不是合法 JSON', 'BAD_JSON'))
      }
    })
    req.on('error', () => {
      if (done) return
      done = true
      reject(httpError(400, '读取请求失败', 'BAD_BODY'))
    })
  })
}

function bearer(req) {
  const h = String(req.headers.authorization || '')
  const m = /^Bearer\s+(.+)$/i.exec(h.trim())
  return m ? m[1].trim() : ''
}

function clientIp(req) {
  return String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '')
}

export function createRemoteServer({
  store,
  hub,
  callChannel,
  media,
  mobileDir = '',
  appName = '许愿台',
  version = '',
  now = () => Date.now(),
  log = console,
} = {}) {
  if (!store) throw new Error('createRemoteServer 需要 store')
  if (typeof callChannel !== 'function') throw new Error('createRemoteServer 需要 callChannel')

  let server = null
  let wsHandle = null
  let state = { running: false, host: '', port: 0, startedAt: 0 }
  /** @type {Map<object, { deviceId: string }>} */
  const wsConns = new Map()

  // ------------------------------------------------------------ 静态 PWA

  async function serveStatic(req, res, pathname) {
    if (!mobileDir) return sendText(res, 404, '没有移动端页面')
    let rel = pathname === '/' || pathname === '' ? '/index.html' : pathname
    try {
      rel = decodeURIComponent(rel)
    } catch {
      return sendText(res, 400, '路径不对')
    }
    if (rel.includes('\0')) return sendText(res, 400, '路径不对')
    const rootAbs = path.resolve(mobileDir)
    const abs = path.resolve(rootAbs, `.${rel.startsWith('/') ? rel : `/${rel}`}`)
    if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) return sendText(res, 403, 'forbidden')
    let st
    try {
      st = await fsp.stat(abs)
    } catch {
      return sendText(res, 404, 'not found')
    }
    if (!st.isFile()) return sendText(res, 404, 'not found')
    const type = STATIC_MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream'
    const headers = {
      'content-type': type,
      'content-length': st.size,
      // 页面与脚本每次重开都拿最新（升级后手机不用清缓存）；图片/字体可以缓一点
      'cache-control': /\.(png|jpe?g|svg|ico|woff2)$/i.test(abs) ? 'public, max-age=86400' : 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    }
    res.writeHead(200, headers)
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    const stream = fs.createReadStream(abs)
    stream.on('error', () => {
      try {
        res.destroy()
      } catch {
        /* 忽略 */
      }
    })
    stream.pipe(res)
  }

  // ------------------------------------------------------------ 媒体流

  async function serveMedia(req, res, u) {
    const ticket = {
      p: u.searchParams.get('p') || '',
      e: u.searchParams.get('e') || '',
      s: u.searchParams.get('s') || '',
    }
    const v = await media.verifyTicket(ticket)
    if (!v.ok) {
      sendText(res, v.status || 403, v.error || '链接不对')
      return
    }
    let st
    try {
      st = await fsp.stat(v.abs)
    } catch {
      sendText(res, 404, '文件不存在')
      return
    }
    const total = st.size
    const type = mimeOf(v.abs)
    const base = {
      'content-type': type,
      'accept-ranges': 'bytes',
      'cache-control': 'private, max-age=600',
      'x-content-type-options': 'nosniff',
      ...corsHeaders(),
    }
    let start = 0
    let end = total - 1
    let status = 200
    const range = String(req.headers.range || '')
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim())
      if (!m || (!m[1] && !m[2])) {
        res.writeHead(416, { ...base, 'content-range': `bytes */${total}` })
        res.end()
        return
      }
      if (m[1] && m[2]) {
        start = Number(m[1])
        end = Math.min(Number(m[2]), total - 1)
      } else if (m[1]) {
        start = Number(m[1])
        end = total - 1
      } else {
        // bytes=-N：最后 N 字节
        const n = Number(m[2])
        start = Math.max(0, total - n)
        end = total - 1
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
        res.writeHead(416, { ...base, 'content-range': `bytes */${total}` })
        res.end()
        return
      }
      status = 206
    }
    const len = end - start + 1
    const headers = { ...base, 'content-length': len }
    if (status === 206) headers['content-range'] = `bytes ${start}-${end}/${total}`
    res.writeHead(status, headers)
    if (req.method === 'HEAD' || total === 0) {
      res.end()
      return
    }
    const stream = fs.createReadStream(v.abs, { start, end })
    stream.on('error', () => {
      try {
        res.destroy()
      } catch {
        /* 忽略 */
      }
    })
    stream.pipe(res)
  }

  // ------------------------------------------------------------ 业务路由

  async function handleRequest(req, res) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...corsHeaders(), 'content-length': 0 })
      res.end()
      return
    }
    let u
    try {
      u = new URL(req.url || '/', 'http://localhost')
    } catch {
      sendText(res, 400, 'bad url')
      return
    }
    const p = u.pathname

    if (req.method === 'GET' && p === '/health') {
      sendJson(res, 200, { ok: true, name: appName, version, pairing: 'required' })
      return
    }

    if (p === '/api/pair/claim') {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST' })
      try {
        const body = await readJson(req, 16 * 1024)
        const r = store.claimPairing({
          code: body.code,
          name: body.name,
          platform: body.platform,
          publicKey: body.publicKey,
          ip: clientIp(req),
        })
        sendJson(res, 200, {
          ok: true,
          token: r.token,
          deviceId: r.device.id,
          deviceName: r.device.name,
          // 云中继（M3）：手机保存这几项，出门在外用中继连回电脑（端到端加密，中继看不到内容）
          e2eKey: r.e2eKey,
          hostId: r.hostId,
          relayUrl: r.relay?.url || '',
          relayEnabled: Boolean(r.relay?.enabled),
          pc: appName,
          version,
        })
      } catch (e) {
        sendJson(res, Number(e?.status) || 400, { ok: false, error: String(e?.message || '配对失败'), code: String(e?.code || '') })
      }
      return
    }

    if (req.method === 'GET' && p === '/api/media') {
      await serveMedia(req, res, u)
      return
    }

    // 以下全部要登录（Bearer token）
    if (p.startsWith('/api/')) {
      const device = store.verifyToken(bearer(req), { ip: clientIp(req) })
      if (!device) {
        sendJson(res, 401, { ok: false, error: '还没配对，或者这台设备的登录已失效', code: 'UNAUTHORIZED' })
        return
      }

      if (p === '/api/rpc') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST' })
        let body
        try {
          body = await readJson(req)
        } catch (e) {
          return sendJson(res, Number(e?.status) || 400, { ok: false, error: String(e?.message || '请求不对') })
        }
        const channel = String(body.channel || '')
        const args = Array.isArray(body.args) ? body.args : []
        const settings = store.settings()
        const gate = checkRemoteCall(channel, args, { allowExec: settings.allowExec })
        if (!gate.ok) return sendJson(res, 403, { ok: false, error: gate.error, code: 'FORBIDDEN_CHANNEL' })
        try {
          const r = await callChannel(channel, args)
          if (r && typeof r === 'object' && 'ok' in r) {
            sendJson(res, 200, r)
          } else {
            sendJson(res, 200, { ok: true, data: r })
          }
        } catch (e) {
          // callChannel 正常不该抛（它自己包了异常），这里兜底，绝不把堆栈发出去
          log.warn?.('[remote] rpc 失败：', channel, e?.message || e)
          sendJson(res, 200, { ok: false, error: '电脑上处理这个请求时出错了' })
        }
        return
      }

      if (p === '/api/media/sign') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST' })
        let body
        try {
          body = await readJson(req, 256 * 1024)
        } catch (e) {
          return sendJson(res, Number(e?.status) || 400, { ok: false, error: String(e?.message || '请求不对') })
        }
        const items = Array.isArray(body.items) ? body.items.slice(0, MAX_SIGN_ITEMS) : []
        const urls = []
        const errors = []
        for (const it of items) {
          let r
          if (it && typeof it === 'object' && it.projectId) {
            r = await media.signProjectFile(it.projectId, it.rel)
          } else {
            const pth = typeof it === 'string' ? it : it?.path
            r = await media.signPath(pth)
          }
          if (r?.ok) {
            urls.push(r.url)
            errors.push(null)
          } else {
            urls.push(null)
            errors.push(String(r?.error || '取不到'))
          }
        }
        sendJson(res, 200, { ok: true, urls, errors })
        return
      }

      if (p === '/api/me') {
        // 给手机端「我的」页确认当前登录的是哪台设备
        sendJson(res, 200, { ok: true, device, pc: appName, version, serverTime: now() })
        return
      }

      sendJson(res, 404, { ok: false, error: '没有这个接口' })
      return
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      await serveStatic(req, res, p)
      return
    }
    sendText(res, 405, 'method not allowed')
  }

  // ------------------------------------------------------------ WebSocket 事件

  function onWsConnection(conn) {
    let authed = false
    let deviceId = ''
    let unsubHub = null
    const subs = new Set()
    const authTimer = setTimeout(() => {
      if (!authed) {
        try {
          conn.send({ type: 'auth-failed', error: '登录超时' })
        } catch {
          /* 忽略 */
        }
        conn.close(4008, 'auth timeout')
      }
    }, WS_AUTH_TIMEOUT_MS)
    authTimer.unref?.()
    wsConns.set(conn, { deviceId: '' })

    conn.on('message', (raw) => {
      let msg
      try {
        msg = JSON.parse(String(raw))
      } catch {
        return
      }
      if (!msg || typeof msg !== 'object') return

      if (!authed) {
        if (msg.type !== 'auth') return
        const device = store.verifyToken(String(msg.token || ''), { ip: conn.remoteAddress.replace(/^::ffff:/, '') })
        if (!device) {
          try {
            conn.send({ type: 'auth-failed', error: '未配对或登录已失效' })
          } catch {
            /* 忽略 */
          }
          conn.close(4001, 'unauthorized')
          return
        }
        authed = true
        deviceId = device.id
        wsConns.set(conn, { deviceId })
        clearTimeout(authTimer)
        conn.send({ type: 'ready', deviceId, name: device.name, pc: appName, version, serverTime: now() })
        if (hub) {
          unsubHub = hub.subscribe((ev) => {
            const pid = String(ev?.projectId || '')
            if (!subs.has('*') && !(pid && subs.has(pid))) return
            conn.send({ type: 'event', event: ev })
          })
        }
        return
      }

      if (msg.type === 'ping') {
        conn.send({ type: 'pong', t: msg.t ?? now() })
        return
      }
      if (msg.type === 'sub' || msg.type === 'unsub') {
        const pid = String(msg.projectId || '').trim()
        if (!pid || pid.length > 128) return
        if (msg.type === 'sub') {
          subs.add(pid)
          conn.send({ type: 'subscribed', projectId: pid })
          if (msg.since !== undefined && hub) {
            const events = hub.replay({ projectId: pid, since: Number(msg.since) || 0, limit: 200 })
            if (events.length) conn.send({ type: 'events', projectId: pid, events })
          }
        } else {
          subs.delete(pid)
        }
        return
      }
      if (msg.type === 'replay') {
        if (!hub) return
        const pid = String(msg.projectId || '').trim()
        const events = hub.replay({ projectId: pid, since: Number(msg.since) || 0, limit: 200 })
        conn.send({ type: 'events', projectId: pid, events })
        return
      }
      if (msg.type === 'whoami') {
        conn.send({ type: 'you', deviceId })
      }
    })

    conn.on('close', () => {
      clearTimeout(authTimer)
      try {
        unsubHub?.()
      } catch {
        /* 忽略 */
      }
      wsConns.delete(conn)
    })
  }

  // ------------------------------------------------------------ 启停

  function lanAddresses() {
    const out = []
    try {
      for (const list of Object.values(os.networkInterfaces() || {})) {
        for (const it of list || []) {
          if (!it || it.internal) continue
          if (it.family === 'IPv4' || it.family === 4) out.push(it.address)
        }
      }
    } catch {
      /* 忽略 */
    }
    return [...new Set(out)]
  }

  function urls() {
    const port = state.port
    if (!state.running || !port) return []
    const loop = [`http://127.0.0.1:${port}`]
    if (state.host === '127.0.0.1' || state.host === 'localhost' || state.host === '::1') return loop
    return [...lanAddresses().map((ip) => `http://${ip}:${port}`), ...loop]
  }

  async function listenOn(host, port, triesLeft) {
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        handleRequest(req, res).catch((e) => {
          log.warn?.('[remote] 请求处理失败：', req.method, req.url, e?.message || e)
          try {
            sendJson(res, 500, { ok: false, error: '电脑端服务出错' })
          } catch {
            /* 忽略 */
          }
        })
      })
      const onErr = (e) => {
        srv.off('listening', onOk)
        if (e?.code === 'EADDRINUSE' && triesLeft > 0 && port > 0) {
          try {
            srv.close()
          } catch {
            /* 忽略 */
          }
          listenOn(host, port + 1, triesLeft - 1).then(resolve, reject)
          return
        }
        reject(e)
      }
      const onOk = () => {
        srv.off('error', onErr)
        const addr = srv.address()
        resolve({ srv, port: typeof addr === 'object' && addr ? addr.port : port })
      }
      srv.once('error', onErr)
      srv.once('listening', onOk)
      srv.listen(port, host)
    })
  }

  async function start({ host = '127.0.0.1', port = 0 } = {}) {
    if (state.running) return { host: state.host, port: state.port, urls: urls() }
    const wantPort = Number(port) > 0 ? Math.floor(Number(port)) : 0
    const { srv, port: got } = await listenOn(host, wantPort, wantPort > 0 ? 10 : 0)
    server = srv
    state = { running: true, host, port: got, startedAt: now() }
    wsHandle = attachWs(server, { path: '/ws', onConnection: onWsConnection })
    return { host, port: got, urls: urls() }
  }

  async function stop() {
    if (!state.running) return
    try {
      wsHandle?.close()
    } catch {
      /* 忽略 */
    }
    wsHandle = null
    const srv = server
    server = null
    state = { ...state, running: false }
    await new Promise((resolve) => {
      if (!srv) return resolve()
      try {
        srv.closeAllConnections?.()
      } catch {
        /* 忽略 */
      }
      srv.close(() => resolve())
      const t = setTimeout(resolve, 800)
      t.unref?.()
    })
    state = { running: false, host: '', port: 0, startedAt: 0 }
  }

  function disconnectDevice(deviceId) {
    const id = String(deviceId || '')
    if (!id) return 0
    let n = 0
    for (const [conn, info] of [...wsConns]) {
      if (info.deviceId !== id) continue
      n++
      try {
        conn.send({ type: 'revoked' })
      } catch {
        /* 忽略 */
      }
      conn.close(4003, 'device revoked')
    }
    return n
  }

  function status() {
    return { running: state.running, host: state.host, port: state.port, urls: urls(), startedAt: state.startedAt, wsConns: wsConns.size }
  }

  return { start, stop, status, urls, disconnectDevice, lanAddresses }
}
