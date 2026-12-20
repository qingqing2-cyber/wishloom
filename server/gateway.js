/**
 * 许愿台 · 单端口合并入口（2026-12-20）
 *
 * 为什么要有它：Altare 免费档只有 1 个应用名额、1 个对外端口，而「云中继」和「账号服务」
 * 都要长期在线。这个网关把两个零依赖服务塞进同一个容器、同一个 HTTPS 域名后面：
 *
 *   https://<app>.go.altare.global
 *     ├─ /auth/*   → 账号服务（server/auth-server.js，内部 127.0.0.1:17710）
 *     ├─ /relay    → 云中继 WebSocket（server/relay.js，内部 127.0.0.1:17711）
 *     ├─ /health   → 网关自己的合并健康检查（客户端 ping 也走这里，带 mailVia）
 *     └─ 其余      → 云中继（手机端 PWA 静态页、/api/pair/claim 等）
 *
 * 安全闸：没配 SMTP（SMTP_HOST/SMTP_USER/SMTP_PASS）时，/auth/* 一律 503。
 * 因为账号服务在「控制台发信」模式下会把验证码 devCode 回传给客户端（本机自用可以），
 * 放到公网上等于谁都能用任意邮箱注册 —— 所以没配好发信之前，对外关掉账号接口。
 *
 * 环境变量：
 *   PORT               对外监听端口（Altare 注入，默认 7711）
 *   AUTH_DATA_DIR      账号库目录（默认：/data 存在时 /data/auth，否则 <root>/.data/auth）
 *   RELAY_INTERNAL_PORT / AUTH_INTERNAL_PORT  内部端口（默认 17711 / 17710）
 *   SMTP_HOST / SMTP_PORT / SMTP_USER / SMTP_PASS / SMTP_FROM   透传给账号服务
 *   TRUST_PROXY        透传给账号服务（默认 1：容器只在 Altare 边缘后面）
 *   AUTH_ALLOW_CONSOLE 设 1 时才允许无 SMTP 暴露 /auth/*（仅本机调试用，别在公网设）
 */
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

const PORT = Number(process.env.PORT || process.env.RELAY_PORT || 7711)
const HOST = process.env.RELAY_HOST || '0.0.0.0'
const RELAY_PORT = Number(process.env.RELAY_INTERNAL_PORT || 17711)
const AUTH_PORT = Number(process.env.AUTH_INTERNAL_PORT || 17710)

function authDataDir() {
  if (process.env.AUTH_DATA_DIR) return path.resolve(process.env.AUTH_DATA_DIR)
  try {
    if (fs.existsSync('/data') && fs.statSync('/data').isDirectory()) return '/data/auth'
  } catch {
    /* 忽略 */
  }
  return path.join(ROOT, '.data', 'auth')
}
const AUTH_DATA = authDataDir()

const smtpReady = Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS)
const allowConsole = /^(1|true|yes|on)$/i.test(process.env.AUTH_ALLOW_CONSOLE || '')
const authOpen = smtpReady || allowConsole

const log = (...a) => console.log('[gateway]', ...a)
const children = []
let shuttingDown = false

function startChild(name, args, env, readyMark) {
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (d) => process.stdout.write(`[${name}] ${d}`))
  child.stderr.on('data', (d) => process.stderr.write(`[${name}] ${d}`))
  child.on('exit', (code, sig) => {
    if (shuttingDown) return
    console.warn(`[gateway] ${name} 退出了（code=${code} signal=${sig || ''}），1.5 秒后重拉`)
    setTimeout(() => {
      if (shuttingDown) return
      const i = children.indexOf(child)
      const next = startChild(name, args, env, readyMark)
      if (i >= 0) children[i] = next
    }, 1500)
  })
  children.push(child)
  return child
}

const relayChild = startChild(
  'relay',
  [path.join(HERE, 'relay.js')],
  { PORT: String(RELAY_PORT), HOST: '127.0.0.1', RELAY_MOBILE_DIR: path.join(ROOT, 'mobile') },
)
const authChild = startChild(
  'auth',
  [path.join(HERE, 'auth-server.js'), '--port', String(AUTH_PORT), '--host', '127.0.0.1', '--data', AUTH_DATA],
  { TRUST_PROXY: process.env.TRUST_PROXY || '1' },
)

function waitPort(port, timeoutMs = 15000) {
  const t0 = Date.now()
  return new Promise((resolve) => {
    const tryOnce = () => {
      const s = net.connect(port, '127.0.0.1')
      s.once('connect', () => {
        s.destroy()
        resolve(true)
      })
      s.once('error', () => {
        s.destroy()
        if (Date.now() - t0 > timeoutMs) return resolve(false)
        setTimeout(tryOnce, 150)
      })
    }
    tryOnce()
  })
}

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
  })
  res.end(body)
}

function upstreamHeaders(req, port) {
  const h = { ...req.headers, host: `127.0.0.1:${port}` }
  const ip = req.socket.remoteAddress || ''
  const xff = String(req.headers['x-forwarded-for'] || '').trim()
  h['x-forwarded-for'] = xff ? `${xff}, ${ip}` : ip
  return h
}

function proxyHttp(req, res, port) {
  const up = http.request(
    { host: '127.0.0.1', port, path: req.url || '/', method: req.method, headers: upstreamHeaders(req, port) },
    (upRes) => {
      res.writeHead(upRes.statusCode || 502, upRes.headers)
      upRes.pipe(res)
    },
  )
  up.setTimeout(30000, () => up.destroy(new Error('upstream timeout')))
  up.on('error', () => {
    if (!res.headersSent) sendJson(res, 502, { ok: false, error: '服务暂时不可用，请稍后再试' })
    else res.destroy()
  })
  req.pipe(up)
}

function proxyUpgrade(req, socket, head, port) {
  const up = http.request({
    host: '127.0.0.1',
    port,
    path: req.url || '/',
    method: req.method || 'GET',
    headers: upstreamHeaders(req, port),
  })
  up.on('upgrade', (upRes, upSocket, upHead) => {
    let headText = 'HTTP/1.1 101 Switching Protocols\r\n'
    for (let i = 0; i < upRes.rawHeaders.length; i += 2) {
      headText += `${upRes.rawHeaders[i]}: ${upRes.rawHeaders[i + 1]}\r\n`
    }
    headText += '\r\n'
    try {
      socket.write(headText)
      if (upHead && upHead.length) socket.write(upHead)
      if (head && head.length) upSocket.write(head)
    } catch {
      /* 忽略 */
    }
    socket.pipe(upSocket)
    upSocket.pipe(socket)
    const kill = () => {
      try { socket.destroy() } catch { /* 忽略 */ }
      try { upSocket.destroy() } catch { /* 忽略 */ }
    }
    socket.on('error', kill)
    upSocket.on('error', kill)
    socket.on('close', () => { try { upSocket.destroy() } catch { /* 忽略 */ } })
    upSocket.on('close', () => { try { socket.destroy() } catch { /* 忽略 */ } })
  })
  up.on('response', () => {
    try {
      socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
    } catch {
      /* 忽略 */
    }
    socket.destroy()
  })
  up.on('error', () => {
    try {
      socket.destroy()
    } catch {
      /* 忽略 */
    }
  })
  up.end()
}

const server = http.createServer((req, res) => {
  let pathname = '/'
  try {
    pathname = new URL(req.url || '/', 'http://localhost').pathname
  } catch {
    return sendJson(res, 400, { ok: false, error: 'bad url' })
  }
  if (pathname === '/health' && (req.method === 'GET' || req.method === 'HEAD')) {
    return sendJson(res, 200, {
      ok: true,
      name: 'wishloom-gateway',
      service: 'wishloom-relay',
      version: 1,
      relay: { port: RELAY_PORT, up: relayUp },
      auth: { port: AUTH_PORT, up: authUp, mailVia: smtpReady ? 'smtp' : 'console', open: authOpen },
      time: Date.now(),
    })
  }
  if (pathname === '/auth' || pathname.startsWith('/auth/')) {
    if (!authOpen) {
      return sendJson(res, 503, {
        ok: false,
        error: '账号服务还没配置发信邮箱（SMTP），暂时不可用；请联系管理员在服务器上配置 SMTP_HOST / SMTP_USER / SMTP_PASS / SMTP_FROM。',
      })
    }
    return proxyHttp(req, res, AUTH_PORT)
  }
  return proxyHttp(req, res, RELAY_PORT)
})

let relayUp = false
let authUp = false

server.on('upgrade', (req, socket, head) => {
  let pathname = '/'
  try {
    pathname = new URL(req.url || '/', 'http://localhost').pathname
  } catch {
    /* 忽略 */
  }
  if (pathname !== '/relay') {
    try {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
    } catch {
      /* 忽略 */
    }
    socket.destroy()
    return
  }
  proxyUpgrade(req, socket, head, RELAY_PORT)
})

async function main() {
  log(`启动中：对外 ${HOST}:${PORT} → relay 127.0.0.1:${RELAY_PORT} / auth 127.0.0.1:${AUTH_PORT}`)
  log(`账号库目录：${AUTH_DATA}`)
  const [r, a] = await Promise.all([waitPort(RELAY_PORT), waitPort(AUTH_PORT)])
  relayUp = r
  authUp = a
  if (!r) console.warn('[gateway] 中继内部端口没起来（先监听，后面请求会 502，子进程退出会自动重拉）')
  if (!a) console.warn('[gateway] 账号服务内部端口没起来（同上）')
  if (!authOpen) log('未配置 SMTP：/auth/* 已暂时关闭（503）；配置 SMTP_* 后重启即开放')
  server.listen(PORT, HOST, () => {
    log(`已启动：http://${HOST}:${PORT}（relay ${r ? 'up' : 'down'} / auth ${a ? 'up' : 'down'} / SMTP ${smtpReady ? '已配置' : '未配置'}）`)
  })
}

function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  for (const c of children) {
    try { c.kill('SIGTERM') } catch { /* 忽略 */ }
  }
  try { server.close() } catch { /* 忽略 */ }
  setTimeout(() => process.exit(0), 600)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

main().catch((e) => {
  console.error('[gateway] 启动失败：', e?.message || e)
  process.exit(1)
})

void relayChild
void authChild
