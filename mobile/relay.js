/**
 * 西柚手机端 · 云中继传输（2026-12-20，M3）
 *
 * 手机在外网时连到中继，由中继把帧转给电脑；每一帧业务数据都用配对时拿到的
 * e2eKey 做 AES-256-GCM 加密（Web Crypto），中继只看得到密文。
 * 帧格式与电脑端 core/remote/crypto.js 完全一致：{ d: 设备id, n: IV, c: 密文||tag }。
 *
 * 也用于「经中继配对」：pairViaRelay() 连上中继发 {type:'pair', code,...}，
 * 电脑回 pair-result（含 token / e2eKey / hostId），之后所有请求换成密文。
 */

const MEDIA_CHUNK = 1.5 * 1024 * 1024

function b64FromBytes(u8) {
  let s = ''
  const step = 0x8000
  for (let i = 0; i < u8.length; i += step) s += String.fromCharCode.apply(null, u8.subarray(i, i + step))
  return btoa(s)
}

export function b64ToBytes(b64) {
  const s = atob(String(b64 || ''))
  const out = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i)
  return out
}

function hexToBytes(hex) {
  const h = String(hex || '')
  const out = new Uint8Array(h.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16)
  return out
}

export function hasWebCrypto() {
  return Boolean(typeof crypto !== 'undefined' && crypto?.subtle && typeof TextEncoder !== 'undefined')
}

export async function importE2eKey(keyHex) {
  if (!hasWebCrypto()) throw new Error('当前页面不是 HTTPS 安全环境，浏览器不提供端到端加密所需的 WebCrypto；请用中继的 https 地址打开')
  const raw = hexToBytes(keyHex)
  if (raw.length !== 32) throw new Error('端到端密钥不对')
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
}

export async function encryptFrameWeb(key, deviceId, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const aad = new TextEncoder().encode(String(deviceId || ''))
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, new TextEncoder().encode(JSON.stringify(obj))))
  return JSON.stringify({ d: String(deviceId || ''), n: b64FromBytes(iv), c: b64FromBytes(ct) })
}

export async function decryptFrameWeb(key, frameStr) {
  let raw = frameStr
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw)
    } catch {
      throw new Error('密文格式不对')
    }
  }
  const iv = b64ToBytes(raw?.n)
  const body = b64ToBytes(raw?.c)
  if (iv.length !== 12 || body.length < 16) throw new Error('密文格式不对')
  const aad = new TextEncoder().encode(String(raw.d || ''))
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, body)
  return JSON.parse(new TextDecoder().decode(pt))
}

function relayWsUrl(httpUrl) {
  const u = String(httpUrl || '').replace(/\/+$/, '').replace(/^http/i, 'ws')
  return `${u}/relay`
}

/** 经中继配对：连上去 → hello client → pair → 等 pair-result。 */
export function pairViaRelay({ url, hostId, code, name = '', platform = 'web', timeoutMs = 15000 }) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket === 'undefined') return reject(new Error('这里不能连中继'))
    let sock
    try {
      sock = new WebSocket(relayWsUrl(url))
    } catch {
      return reject(new Error('中继地址不对'))
    }
    let done = false
    const finish = (err, val) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        sock.close()
      } catch {
        /* 忽略 */
      }
      if (err) reject(err)
      else resolve(val)
    }
    const timer = setTimeout(() => finish(new Error('中继没有回应（电脑没开机或没连上中继）')), timeoutMs)
    sock.addEventListener('open', () => {
      try {
        sock.send(JSON.stringify({ type: 'hello', role: 'client', hostId }))
      } catch {
        finish(new Error('连中继失败'))
      }
    })
    sock.addEventListener('message', (ev) => {
      let m
      try {
        m = JSON.parse(String(ev.data))
      } catch {
        return
      }
      if (m.type === 'hello-ok') {
        try {
          sock.send(JSON.stringify({ type: 'pair', code, name, platform }))
        } catch {
          finish(new Error('发送配对请求失败'))
        }
        return
      }
      if (m.type === 'peer-offline') return finish(new Error('电脑不在线：电脑上的许愿台没开，或者没连上中继'))
      if (m.type === 'pair-result') {
        const r = m.result || {}
        if (!r.ok) return finish(new Error(r.error || '配对失败'))
        finish(null, r)
      }
    })
    sock.addEventListener('error', () => finish(new Error('连不上中继，检查网络或中继地址')))
    sock.addEventListener('close', () => {
      if (!done) finish(new Error('中继连接断开了'))
    })
  })
}

/**
 * 中继上的「请求-响应 + 事件订阅」连接。
 * @param {{url:string, hostId:string, deviceId:string, e2eKey:string, onEvent?:(ev:object)=>void, onState?:(s:string)=>void}} o
 */
export function createRelayTransport({ url, hostId, deviceId, e2eKey, onEvent, onState } = {}) {
  let sock = null
  let online = false
  let wanted = false
  let closedByUser = false
  let attempt = 0
  let reconnectTimer = null
  let pingTimer = null
  let seq = 0
  let keyPromise = null
  const pending = new Map() // id → { resolve, reject, timer }
  const onlineWaiters = [] // 等「连上中继并 hello 完成」的调用方
  /** projectId → 最后收到的事件时间（重连时 since 用） */
  const sinceMap = new Map()
  const subs = new Map() // projectId → true
  let key = null

  function state(s) {
    if (s === 'online') {
      for (const w of onlineWaiters.splice(0)) {
        clearTimeout(w.timer)
        w.resolve()
      }
    }
    try {
      onState?.(s)
    } catch {
      /* 忽略 */
    }
  }

  /** 等连接就绪（最多等 ms 毫秒）；连接断了或超时抛错（code: OFFLINE）。 */
  function waitOnline(ms = 6000) {
    if (online && sock && sock.readyState === 1) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const w = {
        resolve,
        timer: setTimeout(() => {
          const i = onlineWaiters.indexOf(w)
          if (i >= 0) onlineWaiters.splice(i, 1)
          const e = new Error('连不上中继（检查网络，或电脑没连上中继）')
          e.code = 'OFFLINE'
          reject(e)
        }, ms),
      }
      onlineWaiters.push(w)
    })
  }

  async function getKey() {
    if (key) return key
    if (!keyPromise) keyPromise = importE2eKey(e2eKey).then((k) => (key = k))
    return keyPromise
  }

  function rawSend(obj) {
    if (!sock || sock.readyState !== 1) return false
    try {
      sock.send(JSON.stringify(obj))
      return true
    } catch {
      return false
    }
  }

  function rejectPending(message, code = 'OFFLINE') {
    for (const [id, p] of [...pending]) {
      clearTimeout(p.timer)
      pending.delete(id)
      const e = new Error(message)
      e.code = code
      p.reject(e)
    }
  }

  async function sendEncrypted(obj) {
    const k = await getKey()
    const enc = await encryptFrameWeb(k, deviceId, obj)
    return rawSend({ type: 'msg', data: enc })
  }

  async function resubscribe() {
    // 重连后按每个项目最后收到的事件时间补订阅（电脑会把漏掉的事件补发）
    for (const pid of subs.keys()) {
      try {
        await sendEncrypted({ id: ++seq, kind: 'sub', projectId: pid, since: sinceMap.get(pid) || 0 })
      } catch {
        /* 忽略 */
      }
    }
  }

  async function onMessage(ev) {
    let m
    try {
      m = JSON.parse(String(ev.data))
    } catch {
      return
    }
    if (m.type === 'hello-ok') {
      attempt = 0
      online = true
      state('online')
      if (pingTimer) clearInterval(pingTimer)
      pingTimer = setInterval(() => rawSend({ type: 'ping', t: Date.now() }), 25000)
      resubscribe()
      return
    }
    if (m.type === 'peer-offline') {
      online = false
      state('offline')
      // 电脑掉线了：还在等回应的请求立刻失败，别让界面干等 25 秒
      rejectPending('电脑不在线：电脑上的许愿台没开，或者电脑没连上中继', 'OFFLINE')
      return
    }
    if (m.type === 'peer-online') {
      if (!online) {
        online = true
        state('online')
      }
      return
    }
    if (m.type === 'msg' && typeof m.data === 'string') {
      let frame
      try {
        frame = JSON.parse(m.data)
      } catch {
        return
      }
      if (frame.d !== deviceId) return
      let req
      try {
        req = await decryptFrameWeb(await getKey(), frame)
      } catch {
        return
      }
      if (req.kind === 'event' && req.event) {
        const pid = String(req.event.projectId || '')
        if (pid) sinceMap.set(pid, Math.max(sinceMap.get(pid) || 0, Number(req.event.at) || 0))
        try {
          onEvent?.(req.event)
        } catch {
          /* 忽略 */
        }
        return
      }
      const p = pending.get(req.id)
      if (!p) return
      clearTimeout(p.timer)
      pending.delete(req.id)
      p.resolve(req.result)
    }
  }

  function scheduleReconnect() {
    if (!wanted || closedByUser || reconnectTimer) return
    const wait = Math.min(8000, 900 + attempt * 800)
    attempt += 1
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      connect()
    }, wait)
  }

  function connect() {
    if (!wanted || closedByUser) return
    if (sock && (sock.readyState === 0 || sock.readyState === 1)) return
    if (typeof WebSocket === 'undefined') {
      state('offline')
      return
    }
    let s
    try {
      s = new WebSocket(relayWsUrl(url))
    } catch {
      scheduleReconnect()
      return
    }
    sock = s
    state('connecting')
    s.addEventListener('open', () => {
      if (sock !== s) return
      rawSend({ type: 'hello', role: 'client', hostId })
    })
    s.addEventListener('message', (ev) => {
      if (sock !== s) return
      onMessage(ev)
    })
    s.addEventListener('close', () => {
      if (sock !== s) return
      sock = null
      online = false
      if (pingTimer) clearInterval(pingTimer)
      pingTimer = null
      state('offline')
      rejectPending('和电脑的连接断开了', 'NETWORK')
      scheduleReconnect()
    })
    s.addEventListener('error', () => {
      /* close 会跟着来 */
    })
  }

  /** 建立/恢复中继连接。 */
  function start() {
    wanted = true
    closedByUser = false
    connect()
  }

  function stop() {
    wanted = false
    closedByUser = true
    if (reconnectTimer) clearTimeout(reconnectTimer)
    reconnectTimer = null
    if (pingTimer) clearInterval(pingTimer)
    pingTimer = null
    const s = sock
    sock = null
    online = false
    state('closed')
    rejectPending('已断开', 'OFFLINE')
    if (s) {
      try {
        s.close()
      } catch {
        /* 忽略 */
      }
    }
  }

  /** 发一条加密请求，等电脑的加密响应（result 就是电脑端回调的返回值）。 */
  async function request(kind, payload = {}, timeoutMs = 25000) {
    if (!sock || sock.readyState !== 1) {
      const e = new Error('电脑不在线')
      e.code = 'OFFLINE'
      throw e
    }
    const id = ++seq
    const k = await getKey()
    const enc = await encryptFrameWeb(k, deviceId, { id, kind, ...payload })
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        const e = new Error('电脑没有回应（可能电脑上的软件没开，或中继掉线了）')
        e.code = 'TIMEOUT'
        reject(e)
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      if (!rawSend({ type: 'msg', data: enc })) {
        clearTimeout(timer)
        pending.delete(id)
        const e = new Error('电脑不在线')
        e.code = 'OFFLINE'
        reject(e)
      }
    })
  }

  /** 订阅某个项目的事件（重连后会自动按 since 续订并补发漏掉的）。 */
  function subscribe(projectId, since = 0) {
    const pid = String(projectId || '').trim()
    if (!pid) {
      subs.clear()
      return
    }
    const prev = sinceMap.get(pid) || 0
    subs.clear()
    subs.set(pid, true)
    if (sock && sock.readyState === 1 && online) {
      // 用「已知最新事件时间」和调用方给的 since 里更大的那个，既不漏也不重复推一大堆
      sendEncrypted({ id: ++seq, kind: 'sub', projectId: pid, since: Math.max(prev, Number(since) || 0) }).catch(() => {})
    }
  }

  /** 经中继分块取文件（签名票 URL 的查询串），返回 Blob URL。 */
  const blobCache = new Map()
  async function mediaSrc(signedUrl) {
    if (blobCache.has(signedUrl)) return blobCache.get(signedUrl)
    const first = await request('media', { q: signedUrl, offset: 0, size: MEDIA_CHUNK }, 45000)
    if (!first || !first.ok) throw new Error(first?.error || '取不到文件')
    const total = Number(first.total) || 0
    const mime = first.mime || 'application/octet-stream'
    const chunks = []
    let got = 0
    if (first.b64) {
      const b = b64ToBytes(first.b64)
      chunks.push(b)
      got = b.length
    }
    while (got < total) {
      const nxt = await request('media', { q: signedUrl, offset: got, size: MEDIA_CHUNK }, 45000)
      if (!nxt || !nxt.ok) throw new Error(nxt?.error || '取文件失败')
      const b = b64ToBytes(nxt.b64 || '')
      if (!b.length) break
      chunks.push(b)
      got += b.length
    }
    const blob = new Blob(chunks, { type: mime })
    const objUrl = URL.createObjectURL(blob)
    blobCache.set(signedUrl, objUrl)
    return objUrl
  }

  return {
    start,
    stop,
    request,
    subscribe,
    mediaSrc,
    waitOnline,
    isOnline: () => online,
    state: () => (online ? 'online' : sock && sock.readyState === 0 ? 'connecting' : 'offline'),
  }
}
