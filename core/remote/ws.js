/**
 * 极简 WebSocket 服务端（RFC 6455，2026-12-20，手机端 · M1）。
 *
 * 为什么不引 ws 包：这个仓库一直坚持「核心通道只用 node 自带模块」
 * （本机 MCP HTTP 服务也是零依赖手写的），而且 package.json 的打包白名单
 * 是按依赖逐个列的 —— 多一个运行时依赖就要动 electron-builder 的 files 表，
 * 还会多一个要跟着 Electron 升级维护的东西。这里只用得到「文本帧 + ping/pong + close」，
 * 一百多行就够了，还顺手做了帧大小上限与心跳。
 *
 * 支持：
 *   · 握手（Sec-WebSocket-Accept）、文本帧（含分片）、ping/pong、close；
 *   · 客户端帧必须 mask（没 mask 按协议直接 1002 关掉）；
 *   · 单条消息默认上限 2MB（Agent 事件不会有更大的；发大文件走 HTTP 媒体口）；
 *   · 心跳：服务端定期 ping，长时间没任何回音就销毁连接（手机锁屏/断网留下的死连接）。
 *
 * 不支持的：binary 帧（close 1003）、扩展协商（permessage-deflate 等一律忽略）。
 */
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export function acceptKey(key) {
  return createHash('sha1').update(`${key}${GUID}`).digest('base64')
}

/** 编一帧（服务端发出的帧不 mask）。payload 是 Buffer。 */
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

function closePayload(code, reason) {
  const r = Buffer.from(String(reason || ''), 'utf8').subarray(0, 120)
  const out = Buffer.allocUnsafe(2 + r.length)
  out.writeUInt16BE(Number(code) || 1000, 0)
  r.copy(out, 2)
  return out
}

export class WsConn extends EventEmitter {
  /**
   * @param {import('node:net').Socket} socket
   * @param {{ maxPayload?: number, remoteAddress?: string }} opts
   */
  constructor(socket, { maxPayload = 2 * 1024 * 1024, remoteAddress = '' } = {}) {
    super()
    this.socket = socket
    this.maxPayload = Math.max(1024, Number(maxPayload) || 2 * 1024 * 1024)
    this.remoteAddress = remoteAddress || String(socket?.remoteAddress || '')
    this.lastSeen = Date.now()
    this._buf = Buffer.alloc(0)
    this._fragOpcode = 0
    this._fragChunks = []
    this._fragSize = 0
    this._closeSent = false
    this._closed = false
    this._finish = () => {
      if (this._closed) return
      this._closed = true
      this._buf = Buffer.alloc(0)
      this.emit('close')
    }

    try {
      socket.setNoDelay(true)
    } catch {
      /* 不是 TCP 就算了 */
    }
    socket.on('data', (chunk) => this._onData(chunk))
    socket.on('close', this._finish)
    socket.on('end', this._finish)
    socket.on('error', () => {
      try {
        socket.destroy()
      } catch {
        /* 已经没了 */
      }
      this._finish()
    })
  }

  get isOpen() {
    return !this._closed && !this._closeSent && !this.socket.destroyed
  }

  /** 发一条文本消息（对象会 JSON 序列化）。超过上限或连接已关返回 false。 */
  send(data) {
    if (!this.isOpen) return false
    const text = typeof data === 'string' ? data : JSON.stringify(data)
    const payload = Buffer.from(text, 'utf8')
    if (payload.length > this.maxPayload) return false
    try {
      this.socket.write(encodeFrame(0x1, payload))
      return true
    } catch {
      return false
    }
  }

  ping() {
    if (!this.isOpen) return
    try {
      this.socket.write(encodeFrame(0x9, Buffer.alloc(0)))
    } catch {
      /* 写不进去就等心跳超时收尸 */
    }
  }

  close(code = 1000, reason = '') {
    if (this._closeSent) return
    this._closeSent = true
    this._closed = true
    try {
      this.socket.write(encodeFrame(0x8, closePayload(code, reason)))
      this.socket.end()
    } catch {
      /* 已经没了 */
    }
    const t = setTimeout(() => {
      try {
        this.socket.destroy()
      } catch {
        /* 同上 */
      }
    }, 500)
    t.unref?.()
    this.emit('close')
  }

  destroy() {
    this._closeSent = true
    try {
      this.socket.destroy()
    } catch {
      /* 已经没了 */
    }
    this._finish()
  }

  _onData(chunk) {
    if (this._closed || this._closeSent) return
    this.lastSeen = Date.now()
    this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk
    // 半帧就超过上限：别等它凑齐了再杀，直接关
    if (this._buf.length > this.maxPayload + 64 * 1024) {
      this.close(1009, 'message too big')
      return
    }
    for (;;) {
      const buf = this._buf
      if (buf.length < 2) return
      const b0 = buf[0]
      const b1 = buf[1]
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let len = b1 & 0x7f
      let off = 2
      if (len === 126) {
        if (buf.length < 4) return
        len = buf.readUInt16BE(2)
        off = 4
      } else if (len === 127) {
        if (buf.length < 10) return
        const hi = buf.readUInt32BE(2)
        const lo = buf.readUInt32BE(6)
        if (hi !== 0 || lo > this.maxPayload) {
          this.close(1009, 'message too big')
          return
        }
        len = lo
        off = 10
      }
      if (!masked) {
        // 客户端发来的帧必须带 mask（RFC 6455 §5.1）
        this.close(1002, 'unmasked frame')
        return
      }
      if (buf.length < off + 4) return
      const mask = buf.subarray(off, off + 4)
      off += 4
      if (len > this.maxPayload) {
        this.close(1009, 'message too big')
        return
      }
      if (buf.length < off + len) return
      const payload = Buffer.allocUnsafe(len)
      for (let i = 0; i < len; i++) payload[i] = buf[off + i] ^ mask[i & 3]
      this._buf = buf.subarray(off + len)
      this._frame(fin, opcode, payload)
      if (this._closed || this._closeSent) return
    }
  }

  _frame(fin, opcode, payload) {
    if (opcode === 0x8) {
      // close：读一下对方的 code 只为日志，然后把 close 回过去
      let code = 1000
      if (payload.length >= 2) code = payload.readUInt16BE(0)
      if (!this._closeSent) {
        this._closeSent = true
        try {
          this.socket.write(encodeFrame(0x8, closePayload(code === 1005 ? 1000 : code, '')))
          this.socket.end()
        } catch {
          /* 已经没了 */
        }
        this._closed = true
        this.emit('close')
      }
      return
    }
    if (opcode === 0x9) {
      // ping → pong（原样带回 payload）
      if (this.isOpen) {
        try {
          this.socket.write(encodeFrame(0xa, payload))
        } catch {
          /* 忽略 */
        }
      }
      return
    }
    if (opcode === 0xa) {
      this.emit('pong')
      return
    }
    if (opcode === 0x2) {
      this.close(1003, 'binary not supported')
      return
    }
    if (opcode === 0x1 || opcode === 0x0) {
      if (opcode === 0x1) {
        if (this._fragOpcode) {
          this.close(1002, 'unexpected new message during fragment')
          return
        }
        if (fin) {
          this.emit('message', payload.toString('utf8'))
          return
        }
        this._fragOpcode = 0x1
        this._fragChunks = [payload]
        this._fragSize = payload.length
        return
      }
      // 0x0 continuation
      if (!this._fragOpcode) {
        this.close(1002, 'unexpected continuation')
        return
      }
      this._fragSize += payload.length
      if (this._fragSize > this.maxPayload) {
        this.close(1009, 'message too big')
        return
      }
      this._fragChunks.push(payload)
      if (fin) {
        const all = Buffer.concat(this._fragChunks)
        this._fragOpcode = 0
        this._fragChunks = []
        this._fragSize = 0
        this.emit('message', all.toString('utf8'))
      }
      return
    }
    // 未知 opcode：协议错误
    this.close(1002, 'unknown opcode')
  }
}

/**
 * 在一个 node:http.Server 上挂 WebSocket 升级处理。
 *
 * @param {import('node:http').Server} server
 * @param {object} o
 * @param {string} [o.path] 只接这个路径的 upgrade，别的路径 404（不交给 HTTP，因为 upgrade 请求不走 request 事件）
 * @param {(conn: WsConn, req: import('node:http').IncomingMessage) => void} o.onConnection
 * @param {number} [o.maxPayload]
 * @param {number} [o.heartbeatMs] 0 = 关闭心跳
 */
export function attachWs(server, { path: wsPath = '/ws', onConnection, maxPayload = 2 * 1024 * 1024, heartbeatMs = 30_000 } = {}) {
  const conns = new Set()

  const reject = (socket, status, text) => {
    try {
      socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`)
    } catch {
      /* 忽略 */
    }
    try {
      socket.destroy()
    } catch {
      /* 忽略 */
    }
  }

  const onUpgrade = (req, socket) => {
    let pathname = '/'
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname
    } catch {
      reject(socket, 400, 'Bad Request')
      return
    }
    if (pathname !== wsPath) {
      reject(socket, 404, 'Not Found')
      return
    }
    const key = String(req.headers['sec-websocket-key'] || '')
    const upgrade = String(req.headers.upgrade || '').toLowerCase()
    if (upgrade !== 'websocket' || !key) {
      reject(socket, 400, 'Bad Request')
      return
    }
    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(key)}`,
      'X-Content-Type-Options: nosniff',
      '',
      '',
    ].join('\r\n')
    try {
      socket.write(headers)
    } catch {
      socket.destroy()
      return
    }
    const conn = new WsConn(socket, { maxPayload, remoteAddress: req.socket?.remoteAddress || '' })
    conns.add(conn)
    conn.on('close', () => conns.delete(conn))
    try {
      onConnection?.(conn, req)
    } catch {
      try {
        conn.close(1011, 'server error')
      } catch {
        /* 忽略 */
      }
    }
  }

  server.on('upgrade', onUpgrade)

  let hb = null
  if (heartbeatMs > 0) {
    hb = setInterval(() => {
      const now = Date.now()
      for (const c of [...conns]) {
        if (now - c.lastSeen > heartbeatMs * 2.5) {
          c.destroy()
          continue
        }
        c.ping()
      }
    }, Math.max(1000, Math.floor(heartbeatMs)))
    hb.unref?.()
  }

  return {
    close() {
      if (hb) clearInterval(hb)
      server.off('upgrade', onUpgrade)
      for (const c of [...conns]) {
        try {
          c.close(1001, 'server shutting down')
        } catch {
          /* 忽略 */
        }
      }
      conns.clear()
    },
  }
}
