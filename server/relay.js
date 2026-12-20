/**
 * 许愿台 · 云中继（2026-12-20，M3）
 *
 * 干什么：让不在同一个 Wi-Fi 的手机连回自己电脑上的许愿台。
 *   · 电脑主动出站连到中继（WebSocket），不需要公网 IP、不用端口映射；
 *   · 手机也连到中继，按 hostId 找到那台电脑；
 *   · 中继只做「按 hostId 转发」—— 业务内容全部是端到端加密的密文（密钥只在手机与电脑上），
 *     中继看不到对话、项目、文件名；它只知道「哪台电脑有几台手机连着」。
 *   · 配对（还没有密钥的那一步）也由中继转给电脑处理，配对结果拿到后立刻换成密文通信。
 *   · 中继顺带托管手机端页面（mobile/ 目录）：手机在外网用浏览器/主屏 PWA 打开中继的
 *     HTTPS 地址就能加载同一份移动端代码（非安全上下文里浏览器不提供 WebCrypto，端到端加密用不了）。
 *
 * 独立部署：本文件只依赖 Node 自带模块（node:http / node:crypto），不 import 仓库其它文件。
 *   node server/relay.js                # 默认 0.0.0.0:7711，mobile/ 取仓库里的
 *   PORT=7711 HTTPS 交给 nginx/Caddy 反代（或直接用 Node 配证书的 https 网关）
 *   环境变量：PORT / HOST / RELAY_MOBILE_DIR
 *
 * WS 协议（JSON 文本帧）：
 *   → {type:'hello', role:'host', hostId}
 *   ← {type:'hello-ok', role:'host', clients}
 *   → {type:'hello', role:'client', hostId}
 *   ← {type:'hello-ok', role:'client', clientId, hostOnline}
 *   ← {type:'peer-offline'} / {type:'peer-online'}
 *   客户端 → 电脑：{type:'msg', data:<密文字符串>} 或 {type:'pair', code, name, platform}
 *   电脑 → 客户端：{type:'msg', data} 或 {type:'msg', to:clientId, data} 或 {type:'pair-result', to, result}
 *   电脑收到：{type:'msg', from:clientId, data} / {type:'pair', from, code, name, platform}
 *   客户端收到：{type:'msg', data} / {type:'pair-result', result} / {type:'peer-online'|'peer-offline'}
 */
import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const HELLO_TIMEOUT_MS = 8_000
const HOST_ID_RE = /^[a-zA-Z0-9_-]{6,64}$/

function acceptKey(key) {
  return createHash('sha1').update(`${key}${WS_GUID}`).digest('base64')
}

function encodeFrame(opcode, payload) {
  const len = payload.length
  let head
  if (len < 126) {
    head = Buffer.allocUnsafe(2)
    head[1] = len
  } else if (len < 65536) {
    head = Buffer.allocUnsafe(4)
    head[1] = 126
    head.writeUInt16BE(len, 2)
  } else {
    head = Buffer.allocUnsafe(10)
    head[1] = 127
    head.writeUInt32BE(0, 2)
    head.writeUInt32BE(len, 6)
  }
  head[0] = 0x80 | opcode
  return Buffer.concat([head, payload])
}

/** 中继用的最小 WS 连接：只支持文本帧 + ping/pong/close（不支持分片以外的东西）。 */
class RelayConn {
  constructor(socket, maxPayload) {
    this.socket = socket
    this.maxPayload = maxPayload
    this.buf = Buffer.alloc(0)
    this.closed = false
    this.lastSeen = Date.now()
    this.onmsg = null
    this.onclose = null
    this.frags = []
    this.fragSize = 0
    this.fragOp = 0
    socket.setNoDelay?.(true)
    socket.on('data', (c) => this._data(c))
    const done = () => {
      if (this.closed) return
      this.closed = true
      try {
        this.onclose?.()
      } catch {
        /* 忽略 */
      }
    }
    socket.on('close', done)
    socket.on('end', done)
    socket.on('error', () => {
      try {
        socket.destroy()
      } catch {
        /* 忽略 */
      }
      done()
    })
  }

  send(obj) {
    if (this.closed || this.socket.destroyed) return false
    const payload = Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj), 'utf8')
    if (payload.length > this.maxPayload) return false
    try {
      this.socket.write(encodeFrame(0x1, payload))
      return true
    } catch {
      return false
    }
  }

  ping() {
    if (this.closed) return
    try {
      this.socket.write(encodeFrame(0x9, Buffer.alloc(0)))
    } catch {
      /* 忽略 */
    }
  }

  close(code = 1000, reason = '') {
    if (this.closed) return
    this.closed = true
    const r = Buffer.from(String(reason || ''), 'utf8').subarray(0, 120)
    const body = Buffer.allocUnsafe(2 + r.length)
    body.writeUInt16BE(code || 1000, 0)
    r.copy(body, 2)
    try {
      this.socket.write(encodeFrame(0x8, body))
      this.socket.end()
    } catch {
      /* 忽略 */
    }
    const t = setTimeout(() => {
      try {
        this.socket.destroy()
      } catch {
        /* 忽略 */
      }
    }, 300)
    t.unref?.()
    try {
      this.onclose?.()
    } catch {
      /* 忽略 */
    }
  }

  _data(chunk) {
    if (this.closed) return
    this.lastSeen = Date.now()
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
    if (this.buf.length > this.maxPayload + 64 * 1024) {
      this.close(1009, 'too big')
      return
    }
    for (;;) {
      const b = this.buf
      if (b.length < 2) return
      const fin = (b[0] & 0x80) !== 0
      const op = b[0] & 0x0f
      const masked = (b[1] & 0x80) !== 0
      let len = b[1] & 0x7f
      let off = 2
      if (len === 126) {
        if (b.length < 4) return
        len = b.readUInt16BE(2)
        off = 4
      } else if (len === 127) {
        if (b.length < 10) return
        const hi = b.readUInt32BE(2)
        const lo = b.readUInt32BE(6)
        if (hi !== 0 || lo > this.maxPayload) {
          this.close(1009, 'too big')
          return
        }
        len = lo
        off = 10
      }
      if (!masked) {
        this.close(1002, 'unmasked')
        return
      }
      if (b.length < off + 4) return
      const mask = b.subarray(off, off + 4)
      off += 4
      if (len > this.maxPayload) {
        this.close(1009, 'too big')
        return
      }
      if (b.length < off + len) return
      const payload = Buffer.allocUnsafe(len)
      for (let i = 0; i < len; i++) payload[i] = b[off + i] ^ mask[i & 3]
      this.buf = b.subarray(off + len)
      if (op === 0x8) {
        this.close(1000, '')
        return
      }
      if (op === 0x9) {
        if (!this.closed) {
          try {
            this.socket.write(encodeFrame(0xa, payload))
          } catch {
            /* 忽略 */
          }
        }
        continue
      }
      if (op === 0xa) continue
      if (op === 0x2) {
        this.close(1003, 'text only')
        return
      }
      if (op === 0x1 || op === 0x0) {
        if (op === 0x1) {
          if (fin) {
            this._text(payload.toString('utf8'))
            continue
          }
          this.fragOp = 1
          this.frags = [payload]
          this.fragSize = payload.length
        } else {
          if (!this.fragOp) {
            this.close(1002, 'bad fragment')
            return
          }
          this.fragSize += payload.length
          if (this.fragSize > this.maxPayload) {
            this.close(1009, 'too big')
            return
          }
          this.frags.push(payload)
          if (fin) {
            const all = Buffer.concat(this.frags)
            this.fragOp = 0
            this.frags = []
            this.fragSize = 0
            this._text(all.toString('utf8'))
          }
        }
      }
    }
  }

  _text(s) {
    try {
      this.onmsg?.(s)
    } catch {
      /* 忽略 */
    }
  }
}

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
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
}

export function createRelayServer({ host = '0.0.0.0', port = 7711, mobileDir = '', log = console, maxPayload = 10 * 1024 * 1024 } = {}) {
  /** hostId → { conn, clients: Map<clientId, conn> } */
  const hosts = new Map()
  let clientSeq = 0
  let server = null
  let hb = null
  let state = { running: false, port: 0 }

  const sendJson = (res, status, obj) => {
    const body = Buffer.from(JSON.stringify(obj), 'utf8')
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store', 'access-control-allow-origin': '*' })
    res.end(body)
  }

  async function serveStatic(req, res, pathname) {
    if (!mobileDir) return sendJson(res, 404, { ok: false, error: 'no mobile app here' })
    let rel = pathname === '/' ? '/index.html' : pathname
    try {
      rel = decodeURIComponent(rel)
    } catch {
      return sendJson(res, 400, { ok: false, error: 'bad path' })
    }
    if (rel.includes('\0')) return sendJson(res, 400, { ok: false, error: 'bad path' })
    const root = path.resolve(mobileDir)
    const abs = path.resolve(root, `.${rel.startsWith('/') ? rel : `/${rel}`}`)
    if (abs !== root && !abs.startsWith(root + path.sep)) return sendJson(res, 403, { ok: false, error: 'forbidden' })
    let st
    try {
      st = await fsp.stat(abs)
    } catch {
      return sendJson(res, 404, { ok: false, error: 'not found' })
    }
    if (!st.isFile()) return sendJson(res, 404, { ok: false, error: 'not found' })
    const type = STATIC_MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream'
    res.writeHead(200, {
      'content-type': type,
      'content-length': st.size,
      'cache-control': /\.(png|jpe?g|svg|ico|woff2)$/i.test(abs) ? 'public, max-age=86400' : 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    })
    if (req.method === 'HEAD') return res.end()
    const stream = fs.createReadStream(abs)
    stream.on('error', () => res.destroy())
    stream.pipe(res)
  }

  async function handleHttp(req, res) {
    let u
    try {
      u = new URL(req.url || '/', 'http://localhost')
    } catch {
      return sendJson(res, 400, { ok: false, error: 'bad url' })
    }
    if (u.pathname === '/health') {
      return sendJson(res, 200, { ok: true, service: 'wishloom-relay', hosts: hosts.size, clients: [...hosts.values()].reduce((n, h) => n + h.clients.size, 0), time: Date.now() })
    }
    // 中继页面上没有电脑的 HTTP 接口：手输配对码直连会打到这里，给一句人话而不是 404 not found
    if (req.method === 'POST' && u.pathname === '/api/pair/claim') {
      return sendJson(res, 400, {
        ok: false,
        error: '这是中继地址：请扫电脑上刚生成的二维码（带 host 参数）；只填配对码的话，请连电脑同一个 Wi-Fi 并打开电脑上的局域网地址再配对。',
        code: 'NEED_QR',
      })
    }
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, u.pathname)
    return sendJson(res, 404, { ok: false, error: 'not found' })
  }

  function cleanupHost(hostId, conn) {
    const slot = hosts.get(hostId)
    if (!slot || slot.conn !== conn) return
    for (const [, c] of slot.clients) {
      try {
        c.send({ type: 'peer-offline' })
      } catch {
        /* 忽略 */
      }
    }
    hosts.delete(hostId)
  }

  function dropClient(hostId, clientId, conn) {
    const slot = hosts.get(hostId)
    if (!slot) return
    if (slot.clients.get(clientId) !== conn) return
    slot.clients.delete(clientId)
    try {
      slot.conn.send({ type: 'peer-left', clientId })
    } catch {
      /* 忽略 */
    }
  }

  function attach(socket, req) {
    let hello = false
    let role = ''
    let hostId = ''
    let clientId = ''
    let slot = null

    const conn = new RelayConn(socket, maxPayload)
    const helloTimer = setTimeout(() => {
      if (!hello) conn.close(4008, 'hello timeout')
    }, HELLO_TIMEOUT_MS)
    helloTimer.unref?.()

    conn.onclose = () => {
      clearTimeout(helloTimer)
      if (!hello) return
      if (role === 'host' && slot) cleanupHost(hostId, conn)
      if (role === 'client' && slot) dropClient(hostId, clientId, conn)
    }

    conn.onmsg = (raw) => {
      let msg
      try {
        msg = JSON.parse(raw)
      } catch {
        return
      }
      if (!msg || typeof msg !== 'object') return

      if (!hello) {
        if (msg.type !== 'hello') return
        const hid = String(msg.hostId || '')
        if (!HOST_ID_RE.test(hid)) {
          conn.send({ type: 'error', error: 'hostId 不合法' })
          conn.close(4000, 'bad hostId')
          return
        }
        hello = true
        clearTimeout(helloTimer)
        hostId = hid
        role = msg.role === 'host' ? 'host' : 'client'
        if (role === 'host') {
          const old = hosts.get(hid)
          const oldConn = old?.conn || null
          if (oldConn) old.conn = null // 先摘掉，旧连接 close 时 cleanupHost 就不会误删新来的 slot
          const waiting = old ? old.clients : new Map()
          slot = { conn, clients: waiting }
          hosts.set(hid, slot)
          if (oldConn) {
            try {
              oldConn.send({ type: 'replaced' })
            } catch {
              /* 忽略 */
            }
            try {
              oldConn.close(4001, 'replaced')
            } catch {
              /* 忽略 */
            }
          }
          conn.send({ type: 'hello-ok', role: 'host', clients: slot.clients.size })
          // 之前先连进来、还在等这台电脑的手机：告诉它们电脑上线了
          for (const [, c] of slot.clients) {
            try {
              c.send({ type: 'peer-online' })
            } catch {
              /* 忽略 */
            }
          }
          return
        }
        clientId = `c${++clientSeq}`
        slot = hosts.get(hid) || null
        if (!slot) {
          slot = { conn: null, clients: new Map() }
          hosts.set(hid, slot)
        }
        slot.clients.set(clientId, conn)
        conn.send({ type: 'hello-ok', role: 'client', clientId, hostOnline: Boolean(slot.conn) })
        if (!slot.conn) conn.send({ type: 'peer-offline' })
        else {
          try {
            slot.conn.send({ type: 'peer-joined', clientId })
          } catch {
            /* 忽略 */
          }
        }
        return
      }

      const cur = hosts.get(hostId)
      if (!cur) return

      if (role === 'client') {
        if (msg.type === 'msg') {
          if (!cur.conn) {
            conn.send({ type: 'peer-offline' })
            return
          }
          cur.conn.send({ type: 'msg', from: clientId, data: typeof msg.data === 'string' ? msg.data : '' })
          return
        }
        if (msg.type === 'pair') {
          if (!cur.conn) {
            conn.send({ type: 'peer-offline' })
            return
          }
          cur.conn.send({
            type: 'pair',
            from: clientId,
            code: String(msg.code || ''),
            name: String(msg.name || ''),
            platform: String(msg.platform || ''),
          })
          return
        }
        if (msg.type === 'ping') conn.send({ type: 'pong', t: msg.t ?? Date.now() })
        return
      }

      if (role === 'host') {
        if (msg.type === 'msg') {
          const data = typeof msg.data === 'string' ? msg.data : ''
          if (msg.to) {
            const c = cur.clients.get(String(msg.to))
            if (c) c.send({ type: 'msg', data })
            return
          }
          for (const [, c] of cur.clients) {
            try {
              c.send({ type: 'msg', data })
            } catch {
              /* 忽略 */
            }
          }
          return
        }
        if (msg.type === 'pair-result') {
          const target = cur.clients.get(String(msg.to || ''))
          if (target) target.send({ type: 'pair-result', result: msg.result ?? null })
          return
        }
        if (msg.type === 'ping') conn.send({ type: 'pong', t: msg.t ?? Date.now() })
      }
    }
  }

  function listen(portWant, hostWant) {
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        handleHttp(req, res).catch(() => {
          try {
            sendJson(res, 500, { ok: false, error: 'relay error' })
          } catch {
            /* 忽略 */
          }
        })
      })
      srv.on('upgrade', (req, socket) => {
        let pathname = '/'
        try {
          pathname = new URL(req.url || '/', 'http://localhost').pathname
        } catch {
          /* 忽略 */
        }
        const key = String(req.headers['sec-websocket-key'] || '')
        if (pathname !== '/relay' || String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || !key) {
          try {
            socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
            socket.destroy()
          } catch {
            /* 忽略 */
          }
          return
        }
        try {
          socket.write(
            `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
          )
        } catch {
          socket.destroy()
          return
        }
        attach(socket, req)
      })
      srv.once('error', reject)
      srv.listen(portWant, hostWant, () => {
        srv.off('error', reject)
        const addr = srv.address()
        resolve({ srv, port: typeof addr === 'object' && addr ? addr.port : portWant })
      })
    })
  }

  async function start(opts = {}) {
    if (state.running) return { host, port: state.port }
    const wantHost = opts.host || host
    const wantPort = opts.port ?? port
    const { srv, port: got } = await listen(wantPort, wantHost)
    server = srv
    state = { running: true, port: got }
    hb = setInterval(() => {
      const now = Date.now()
      for (const [, slot] of hosts) {
        if (slot.conn) {
          if (now - slot.conn.lastSeen > 75_000) slot.conn.close(1001, 'idle')
          else slot.conn.ping()
        }
        for (const [, c] of slot.clients) {
          if (now - c.lastSeen > 75_000) c.close(1001, 'idle')
          else c.ping()
        }
      }
    }, 30_000)
    hb.unref?.()
    log.log?.(`[relay] 云中继已启动：http://${wantHost}:${got}  ${mobileDir ? `移动端页面：${mobileDir}` : '（未托管移动端页面）'}`)
    return { host: wantHost, port: got }
  }

  async function stop() {
    if (!state.running) return
    if (hb) clearInterval(hb)
    hb = null
    for (const [, slot] of hosts) {
      try {
        slot.conn?.close(1001, 'relay stopping')
      } catch {
        /* 忽略 */
      }
      for (const [, c] of slot.clients) {
        try {
          c.close(1001, 'relay stopping')
        } catch {
          /* 忽略 */
        }
      }
    }
    hosts.clear()
    const srv = server
    server = null
    state = { running: false, port: 0 }
    await new Promise((resolve) => {
      if (!srv) return resolve()
      try {
        srv.closeAllConnections?.()
      } catch {
        /* 忽略 */
      }
      srv.close(() => resolve())
      const t = setTimeout(resolve, 600)
      t.unref?.()
    })
  }

  return {
    start,
    stop,
    /**
     * 测试用：手工起一个客户端连接（走真 WS，不引第三方库）。
     * 生产里都是 PC / 手机自己连上来。
     */
    status: () => ({ running: state.running, port: state.port, hosts: hosts.size, clients: [...hosts.values()].reduce((n, h) => n + h.clients.size, 0) }),
  }
}

// ────────────────────────────────────────────── 直接运行时：起服务
const isMain = (() => {
  try {
    return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
})()

if (isMain) {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const PORT = Number(process.env.PORT || process.env.RELAY_PORT || 7711)
  const HOST = process.env.HOST || process.env.RELAY_HOST || '0.0.0.0'
  const mobileDir = process.env.RELAY_MOBILE_DIR || path.join(here, '..', 'mobile')
  const relay = createRelayServer({ host: HOST, port: PORT, mobileDir })
  relay.start().catch((e) => {
    console.error('[relay] 启动失败：', e?.message || e)
    process.exit(1)
  })
  const bye = () => {
    relay.stop().finally(() => process.exit(0))
    setTimeout(() => process.exit(0), 1000).unref()
  }
  process.on('SIGINT', bye)
  process.on('SIGTERM', bye)
}
