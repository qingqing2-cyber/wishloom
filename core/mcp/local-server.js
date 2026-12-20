/**
 * 本机 MCP HTTP 服务端 —— 让外部 Coding 工具 / Agent 用 HTTP 连上许愿台。
 *
 * 背景（2026-12-06 审计）：
 *   设置页 MCP 那一栏从上线起就写着「本机监听端口 10588 / 占用时自动顺延 /
 *   复制 HTTP 配置」，但主进程里根本没有 http.createServer ——
 *   `mcp:liveStatus` 探的是自己的端口，永远连不上，界面永远显示「已关闭」。
 *   反向 MCP 只有 `mcp-server.mjs` 那条 stdio 通道（要用户自己去命令行敲 node）。
 *
 * 所以这里补上真正的 HTTP 端点：
 *   · 传输：Streamable HTTP（MCP 2025-03-26 起的主流做法）——POST 一条 JSON-RPC
 *     请求，直接回 `application/json`；客户端发 `Accept: text/event-stream` 时
 *     回 SSE 单帧（`event: message` + 一行 data）。两种都支持，谁连都行。
 *   · 只监听 127.0.0.1，绝不 0.0.0.0 —— 这是本机工具，不该被局域网摸到。
 *   · 端口占用自动顺延（最多试 20 个），顺延后把真实端口回给界面。
 *   · 复用 core/mcp/server.js 的 createMcpServer：协议解析、脱敏、12000 字截断
 *     全都一样，不另写一套。暴露面仍然是「只读工具 + 两个技能读取」，
 *     外部客户端碰不到出图/出片/写文件这些花钱或改数据的动作。
 *   · 尊重 config.mcp.enabled：关掉就真的停服务（不是只改个界面）。
 *
 * 硬规矩：
 *   · import 时不启动；start()/stop() 是显式调用。
 *   · 任何异常都不许把主进程带崩 —— 全部 catch 后回 JSON-RPC error。
 *   · 不引入新依赖，只用 node:http。
 */
import http from 'node:http'

const HOST = '127.0.0.1'
const DEFAULT_PORT = 10588
const MAX_PORT_TRIES = 20
const MAX_BODY = 4 * 1024 * 1024 // 4MB，MCP 请求体不可能更大

const s = (v) => (v == null ? '' : String(v))

/** 一个最小的 JSON 响应。 */
function sendJson(res, status, obj, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(body)
}

/** 读请求体，超过上限直接掐断（防止有人往里灌几个 G）。 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > MAX_BODY) {
        reject(new Error('请求体太大'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/** 端口被占就 +1 再试；其它错误直接抛。 */
function listenOn(server, port, tries = MAX_PORT_TRIES) {
  return new Promise((resolve, reject) => {
    let attempt = 0
    const tryOnce = (p) => {
      const onError = (e) => {
        server.removeListener('listening', onListening)
        if ((e?.code === 'EADDRINUSE' || e?.code === 'EACCES') && attempt < tries) {
          attempt += 1
          tryOnce(p + 1)
          return
        }
        reject(e)
      }
      const onListening = () => {
        server.removeListener('error', onError)
        resolve(server.address()?.port ?? p)
      }
      server.once('error', onError)
      server.once('listening', onListening)
      try {
        server.listen(p, HOST)
      } catch (e) {
        onError(e)
      }
    }
    tryOnce(port)
  })
}

/**
 * startMcpHttp({ port, buildServer, log }) -> { ok, port, url, stop() }
 *
 * buildServer: async () => createMcpServer(...) 的结果（含 onLine/handleMessage/meta）
 * 每次请求都问一遍 buildServer 会重复拉 Agent 工具表（贵），所以这里缓存一份，
 * 只在项目切换时由调用方 stop() 再 start()。
 */
export async function startMcpHttp({ port = DEFAULT_PORT, buildServer, log = () => {} } = {}) {
  if (typeof buildServer !== 'function') throw new Error('startMcpHttp 需要 buildServer')

  let mcp = null
  let building = null
  /** 懒建：第一次请求才拉工具表，避免拖慢软件启动。 */
  async function ensureServer() {
    if (mcp) return mcp
    if (!building) building = Promise.resolve(buildServer()).then((v) => { mcp = v; return v }).finally(() => { building = null })
    return await building
  }

  const handler = async (req, res) => {
    // 2026-12-19 审计：只绑 127.0.0.1 挡不住 DNS rebinding —— 恶意网页把域名 rebind
    // 到 127.0.0.1 后就是同源，浏览器会把它发的请求当成「本机」发过来。所以再校验两件
    // 浏览器改不了的东西：Host 必须是本服务自己的地址；带 Origin 的一律拒（本机
    // MCP 客户端如 Claude Code / Codex 不带 Origin，浏览器请求必带）。
    const hostHeader = String(req.headers.host || '').trim().toLowerCase()
    if (hostHeader !== `127.0.0.1:${actualPort}` && hostHeader !== `localhost:${actualPort}`) {
      return sendJson(res, 403, { error: 'forbidden host' })
    }
    if (req.headers.origin) return sendJson(res, 403, { error: 'forbidden origin' })

    // 只认 /mcp（以及 /mcp/），别的路径一律 404 —— 不给探测者任何信息。
    const pathname = (() => {
      try { return new URL(req.url || '/', `http://${HOST}`).pathname } catch { return '/' }
    })()
    if (pathname !== '/mcp' && pathname !== '/mcp/') {
      return sendJson(res, 404, { error: 'not found' })
    }

    // 探活：GET 不带 Accept: text/event-stream 时回一份说明，界面靠它显示「已连接」。
    if (req.method === 'GET') {
      const wantsSse = /\btext\/event-stream\b/i.test(s(req.headers.accept))
      if (wantsSse) {
        // 打开一条空 SSE 流，客户端据此认为服务在线；30 秒没动静就关。
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
        })
        res.write(': connected\n\n')
        const t = setTimeout(() => { try { res.end() } catch { /* 已断 */ } }, 30000)
        req.on('close', () => clearTimeout(t))
        return
      }
      return sendJson(res, 200, {
        ok: true,
        name: 'manju-studio',
        title: '许愿台',
        transport: 'streamable-http',
        mode: 'read-only-mcp',
        note: '只暴露只读工具，外部客户端碰不到出图/出片等付费动作。POST /mcp 发 JSON-RPC 2.0。',
      })
    }

    if (req.method !== 'POST') {
      return sendJson(res, 405, { error: 'method not allowed' }, { allow: 'GET, POST' })
    }

    let raw
    try {
      raw = await readBody(req)
    } catch (e) {
      return sendJson(res, 413, { jsonrpc: '2.0', id: null, error: { code: -32700, message: s(e?.message || '读请求失败') } })
    }

    let server
    try {
      server = await ensureServer()
    } catch (e) {
      return sendJson(res, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: `服务未就绪：${s(e?.message || e)}` } })
    }

    let reply
    try {
      reply = await server.onLine(raw)
    } catch (e) {
      reply = { jsonrpc: '2.0', id: null, error: { code: -32603, message: `内部错误：${s(e?.message || e)}` } }
    }

    // 通知（无 id）不产生响应体：按 Streamable HTTP 规范回 202 空体。
    if (!reply) {
      res.writeHead(202, { 'cache-control': 'no-store' })
      return res.end()
    }

    const wantsSse = /\btext\/event-stream\b/i.test(s(req.headers.accept))
    if (wantsSse) {
      const packets = Array.isArray(reply) ? reply : [reply]
      const body = packets.map((p) => `event: message\ndata: ${JSON.stringify(p)}\n\n`).join('')
      const buf = Buffer.from(body, 'utf8')
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'content-length': buf.length,
        'cache-control': 'no-store',
      })
      return res.end(buf)
    }
    return sendJson(res, 200, reply)
  }

  const server = http.createServer((req, res) => {
    handler(req, res).catch((e) => {
      log(`[mcp-http] 请求处理异常：${s(e?.message || e)}`)
      try { sendJson(res, 500, { error: 'internal error' }) } catch { /* 头已经发了 */ }
    })
  })
  server.keepAliveTimeout = 15000
  server.headersTimeout = 20000

  let actualPort = 0
  actualPort = await listenOn(server, Number(port) || DEFAULT_PORT)
  const url = `http://${HOST}:${actualPort}/mcp`
  log(`[mcp-http] 已监听 ${url}`)

  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    await new Promise((resolve) => {
      try { server.close(() => resolve()) } catch { resolve() }
      // 长连接会让 close 一直不回调：1 秒后强制断。
      setTimeout(resolve, 1000)
    })
    try { mcp?.close?.() } catch { /* 已经关了 */ }
    mcp = null
    log('[mcp-http] 已停止')
  }

  return { ok: true, port: actualPort, url, stop, server: () => mcp }
}
