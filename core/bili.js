/**
 * billion-context 压缩代理的客户端。
 *
 * 为什么需要这个文件：bili 的压缩**不是**由模型自己发起的 —— 2026-12-04 六轮实测
 * 确认，chat-completions 协议下它既不解析 tool_calls 也不解析 `<acp_compress>` 标记
 * （标记解析只在 Responses API 路径开，见 bili 源码 `textPayload.textProtocol`）。
 * DSH 之所以能压，是它自己在客户端 POST `/__bili/plugin/tool`（`dist/agent/dsh-acp.js`
 * 的 `forwardTool`）。这里复刻的就是那一次调用。
 *
 * 三个实测出来的硬门槛，别凭直觉改：
 *   ① 可压缩内容 ≥ 5000 **字符**（不是 token）—— 小于就 `outcome:"refused"`；
 *   ② 摘要 ≥ 50 字符 —— 46 字符被拒 `Summary too short (46 chars, min 50)`；
 *   ③ 摘要正文必须以 `m00001–m00008` 这样的 ref 区间开头，bili 靠它对齐账本。
 *
 * 端点不需要任何 `x-bili-plugin-*` 头（带不带实测结果完全相同），但会话本身必须是
 * 带 `x-bili-plugin` + `x-bili-plugin-conversation` 的请求喂出来的，否则 bili 不给它记账。
 */
import http from 'node:http'

/** 单次调用上限：bili 自己 tool 超时是 60s，这里留出余量。 */
const TIMEOUT_MS = 20000
/** 状态查询是轻量读，DSH 那边给 5 秒 —— 超了就当没连上，不要拖住界面。 */
const STATUS_TIMEOUT_MS = 5000
/** tool 调用跟 DSH 对齐：compress 是最重的那个，给 60 秒。 */
const TOOL_TIMEOUT_MS = 60000

/** bili 要求的可压缩下限（字符）。 */
export const MIN_COMPRESS_CHARS = 5000

/** bili 要求的摘要下限（字符）。 */
export const MIN_SUMMARY_CHARS = 50

function request(origin, path, { method = 'GET', body, timeoutMs = TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let url
    try {
      url = new URL(path, origin)
    } catch {
      resolve({ ok: false, error: 'origin 不合法' })
      return
    }
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8')
    const req = http.request(
      {
        host: url.hostname,
        port: url.port || 80,
        path: url.pathname + url.search,
        method,
        timeout: timeoutMs,
        headers: payload
          ? { 'content-type': 'application/json', 'content-length': payload.length }
          : {},
      },
      (res) => {
        let text = ''
        res.on('data', (c) => (text += c))
        res.on('end', () => {
          let data = null
          try {
            data = JSON.parse(text)
          } catch {
            /* 非 JSON 就当失败 */
          }
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data, text })
        })
      },
    )
    req.on('timeout', () => {
      req.destroy()
      resolve({ ok: false, error: '超时' })
    })
    req.on('error', (e) => resolve({ ok: false, error: e?.code || e?.message || '连接失败' }))
    if (payload) req.write(payload)
    req.end()
  })
}

/** Bili 全局账本概览；接口不可用时返回 null，避免把缺失统计伪装成 0。 */
export async function overview(origin) {
  if (!origin) return null
  const r = await request(origin, '/__bili/overview', { timeoutMs: STATUS_TIMEOUT_MS })
  if (!r.ok || !r.data?.ok || !r.data.overview || typeof r.data.overview !== 'object') return null
  return r.data.overview
}

/** 会话账目 + 可压缩区间。会话不存在时 bili 回 404，这里当成「还没有可压的东西」。 */
export async function status(origin, conversationId) {
  if (!origin || !conversationId) return null
  const r = await request(origin, `/__bili/plugin/status?conversationId=${encodeURIComponent(conversationId)}`)
  if (!r.ok || !r.data) return null
  return r.data
}

/**
 * 调 bili 的 compress 工具。
 *
 * `content` 的格式必须是 `<startRef>–<endRef> <主题>\n<正文>`，bili 用它定位要折叠的区间。
 * 返回 `{ applied, blocksCreated, result, saved }`；`saved` 是从 result 里抠出来的省下 token 数。
 */
export async function compress(origin, conversationId, content) {
  if (!origin || !conversationId) return { applied: false, reason: '没有可用的代理' }
  if (String(content || '').length < MIN_SUMMARY_CHARS) {
    return { applied: false, reason: `摘要太短（${String(content || '').length} < ${MIN_SUMMARY_CHARS} 字符）` }
  }
  const r = await request(origin, '/__bili/plugin/tool', {
    method: 'POST',
    body: { conversationId, tool: 'compress', args: { content } },
  })
  if (!r.ok) return { applied: false, reason: r.error || `HTTP ${r.status}` }
  const j = r.data || {}
  const text = String(j.result || '')
  const m = text.match(/~?(\d[\d,]*)\s*tokens?\s*saved/i)
  return {
    applied: j.outcome === 'applied' || Number(j.blocksCreated) > 0,
    outcome: j.outcome || '',
    blocksCreated: Number(j.blocksCreated) || 0,
    saved: m ? Number(m[1].replace(/,/g, '')) : 0,
    result: text,
  }
}

/**
 * 从 status 里挑出这次该压的区间：把相邻区间合成一批，凑够 5000 字符再发。
 *
 * 为什么合并：单条区间经常只有 2000~4000 字符，逐条发会被 `Total compressible content
 * too small` 全拒。合并到 5000 以上一次发掉，bili 才会真折叠。
 */
export function pickRange(ranges, minChars = MIN_COMPRESS_CHARS) {
  const list = Array.isArray(ranges) ? ranges.filter((r) => r?.startRef && r?.endRef) : []
  if (!list.length) return null
  let chars = 0
  let last = null
  for (const r of list) {
    chars += Number(r.chars) || 0
    last = r
    if (chars >= minChars) break
  }
  if (!last || chars < minChars) return null
  return {
    startRef: list[0].startRef,
    endRef: last.endRef,
    chars,
    tokens: list.reduce((n, r) => n + (Number(r.tokens) || 0), 0),
    count: list.indexOf(last) + 1,
    // 原文切片用：bili 的 startIndex/endIndex 是 messages 数组下标。
    firstIndex: Number.isInteger(list[0].startIndex) ? list[0].startIndex : null,
    lastIndex: Number.isInteger(last.endIndex) ? last.endIndex : null,
  }
}

/** 拼 bili 认的 content 格式。 */
export function wrap(range, summary) {
  return `${range.startRef}–${range.endRef} ${range.topic || '前段对话'}\n${summary}`
}

/**
 * 一次完整的「看一眼 → 挑区间 → 写摘要 → 交给 bili 折」。
 *
 * 为什么摘要要我们自己写：bili 的 compress 工具只接收 `content`（摘要正文），它不读
 * 我们的历史、也不调模型。DSH 是让**它自己的模型**写这段摘要再 POST 过去，
 * `dist/agent/dsh-acp.js` 的 `forwardTool(..., 'compress', {content})` 就是这个形状。
 * 所以这里也必须自己产摘要 —— 直接传一段空话会被 `Summary too short` 拒掉。
 *
 * @param {object} o
 * @param {string} o.origin            bili 地址，如 http://127.0.0.1:18789
 * @param {string} o.conversationId    与请求头里那个 id 必须一致，否则找不到会话
 * @param {Array<{role:string,content:string}>} o.messages
 *        这一次**真正发给上游的** messages 数组（system 在第 0 位）。
 *        bili 的 startIndex/endIndex 就是它的下标，所以这里必须传同一份数组，
 *        不能传「拍平后的历史文本」—— 对不上号，摘要就会写错区间。
 * @param {(items:Array<{role:string,content:string}>)=>Promise<string>} o.summarize
 *        写摘要（返回空串表示放弃）
 * @param {number} [o.minChars]        可压下限，默认 5000
 */
export async function maybeCompress({ origin, conversationId, messages, summarize, minChars = MIN_COMPRESS_CHARS } = {}) {
  const st = await status(origin, conversationId)
  if (!st) return { applied: false, reason: '读不到会话账目（会话还没建立？）' }
  const range = pickRange(st.compressibleRanges, minChars)
  if (!range) {
    return { applied: false, reason: `没有够大的区间（可压 ${Number(st.contextTokens) || 0} token）`, status: st }
  }

  // ref 区间 → 原文。bili 的 startIndex/endIndex 是 messages 数组下标；
  // 对不上（版本差异）就退化成「从头发 count 条」，宁可摘要粗一点也不报错。
  const list = Array.isArray(messages) ? messages : []
  const first = range.firstIndex
  const lastIdx = range.lastIndex
  let items = []
  if (Number.isInteger(first) && Number.isInteger(lastIdx) && first >= 0 && lastIdx < list.length) {
    items = list.slice(first, lastIdx + 1)
  } else {
    items = list.slice(1, 1 + (range.count || 0))
  }

  let summary = ''
  try {
    summary = String((await summarize(items.filter(Boolean))) || '').trim()
  } catch {
    summary = ''
  }
  if (summary.length < MIN_SUMMARY_CHARS) {
    return { applied: false, reason: `摘要没写出来（${summary.length} < ${MIN_SUMMARY_CHARS}）`, range }
  }

  const r = await compress(origin, conversationId, wrap(range, summary))
  return { ...r, range, summaryChars: summary.length }
}

/* ─────────────────────── 与 DSH 对齐的那几个入口 ───────────────────────
 *
 * DSH 里「用 bili」具体就是三件事，全在 `dist/agent/dsh-acp.js` 里：
 *
 *   ① `/acp`        → `GET /__bili/plugin/status?conversationId=dsh&fallback=latest`
 *                      然后**原样打印 `status.panel`**（那是 bili 自己画好的一段字）。
 *                      拿不到 panel（还没有模型请求进过）就退回 `GET /__bili/plugin/manifest`
 *                      报版本 + 「压缩已就绪，发一轮再来看」。
 *   ② `/acp-cache`  → `POST /__bili/plugin/tool`，`tool:"acp_cache"`，打印 result。
 *   ③ 模型侧工具    → `compress / decompress / search_context / acp_status / acp_cache`
 *                      同一个 endpoint，只是 `tool` 换名字。
 *
 * 这三件事以前许愿台一件都没有：设置页只嵌了 bili 的 Web UI，模型侧只有自己那套
 * `context_*`（读 `.agent-compact.json`，跟 bili 的账本是两本）。所以「在 DSH 里
 * 怎么用，在这儿也怎么用」这句话落不到实处 —— 面板看得见，状态问不出来。
 *
 * 下面这些函数就是补上这一层。超时按 DSH 的取法：状态 5 秒、tool 60 秒。
 */

/** bili 的协议清单：版本、工具名、端点、头名。读不到就返回 null（不抛）。 */
export async function manifest(origin) {
  if (!origin) return null
  const r = await request(origin, '/__bili/plugin/manifest', { timeoutMs: STATUS_TIMEOUT_MS })
  if (!r.ok || !r.data?.ok) return null
  return r.data
}

/**
 * `/acp` 用的那次状态查询。
 *
 * `fallback=latest` 是 DSH 的原样写法：当前会话还没登记时，bili 会退回最近一段会话，
 * 而不是直接 404 —— 没有它，人刚打开软件问一句「压缩在跑吗」永远得到「没连上」。
 */
export async function statusLatest(origin, conversationId = 'dsh') {
  if (!origin) return null
  const qs = `conversationId=${encodeURIComponent(conversationId)}&fallback=latest`
  const r = await request(origin, `/__bili/plugin/status?${qs}`, { timeoutMs: STATUS_TIMEOUT_MS })
  if (!r.ok || !r.data) return null
  return r.data
}

/**
 * 拼出 `/acp` 打印的那段字，**逐字对齐 DSH**：
 *   有 panel 就原样给 panel；
 *   没有就报版本 + 「压缩已就绪，还没有模型请求」。
 */
export async function panelText(origin, { conversationId = 'dsh' } = {}) {
  if (!origin) return { ok: false, text: 'bili：没有可用的代理地址（代理没起来）。' }
  const st = await statusLatest(origin, conversationId)
  const panel = typeof st?.panel === 'string' ? st.panel : ''
  if (panel) return { ok: true, text: panel, source: 'panel', status: st }
  const mf = await manifest(origin)
  if (mf) {
    const ver = mf.commit ? `${mf.version} (${mf.commit})` : String(mf.version || '')
    return {
      ok: true,
      source: 'armed',
      manifest: mf,
      text:
        `billion-context@${ver} — 代理已连上${origin ? `（${origin}）` : ''}，压缩已就绪。` +
        `还没有模型请求进过这个会话；先跑一轮，再回来看 /acp。`,
    }
  }
  return { ok: false, text: `bili：${origin} 上没有响应（代理还在跑吗？）` }
}

/** 把 bili 的错误翻成能看懂的一句。 */
function humanError(status, data) {
  const raw = String(data?.error || '')
  if (status === 404 || /no model request has arrived|unknown plugin conversation/i.test(raw)) {
    return '这个会话还没被 bili 记账（先跑一轮模型请求再试）。'
  }
  if (/Total compressible content too small|too small/i.test(raw)) return '可压的内容还不够多，先攒一攒。'
  if (/Summary too short/i.test(raw)) return '摘要太短，bili 不收。'
  return raw || `HTTP ${status}`
}

/**
 * 通用 tool 调用 —— 对应 DSH 的 `forwardTool()`。
 * 返回 `{ ok, text, outcome, blocksCreated, failed }`，**不抛异常**（调用方只负责显示）。
 */
export async function callTool(origin, conversationId, tool, args = {}, { timeoutMs } = {}) {
  if (!origin) return { ok: false, failed: true, text: 'bili：没有可用的代理地址。' }
  if (!conversationId) return { ok: false, failed: true, text: 'bili：缺少会话 id。' }
  const r = await request(origin, '/__bili/plugin/tool', {
    method: 'POST',
    body: { conversationId, tool, args: args || {} },
    timeoutMs: timeoutMs || (tool === 'compress' ? TOOL_TIMEOUT_MS : TIMEOUT_MS),
  })
  const data = r.data || {}
  if (!r.ok || data.ok === false) {
    return { ok: false, failed: true, status: r.status, text: humanError(r.status, data) }
  }
  return {
    ok: true,
    failed: data.outcome === 'failure' || data.outcome === 'refused',
    outcome: data.outcome || '',
    blocksCreated: Number(data.blocksCreated) || 0,
    text: String(data.result ?? ''),
  }
}

/** `/acp-cache`：提示缓存对账。DSH 里就是 `tool:"acp_cache"`。 */
export async function acpCache(origin, conversationId, { detail = 'summary' } = {}) {
  return callTool(origin, conversationId, 'acp_cache', detail === 'full' ? { detail: 'full' } : {})
}

/** `acp_status`：上下文用量与可压区间。 */
export async function acpStatus(origin, conversationId, args = {}) {
  return callTool(origin, conversationId, 'acp_status', args || {})
}

/** `decompress`：把折进去的那块调回来。 */
export async function decompress(origin, conversationId, blockId, { full = false, toFile = '' } = {}) {
  const args = { blockId: String(blockId || '') }
  if (full) args.full = true
  if (toFile) args.toFile = toFile
  return callTool(origin, conversationId, 'decompress', args)
}

/** `search_context`：在已折叠的摘要里按字面搜。 */
export async function searchContext(origin, conversationId, query, limit = 5) {
  return callTool(origin, conversationId, 'search_context', { query: String(query || ''), limit })
}

