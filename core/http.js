/**
 * 带退避重试的 fetch。
 *
 * 为什么要单独一层：各家都有速率限制，而且**报错文案五花八门**——
 *   Kimi  ：429 {"error":{"message":"... reached organization max RPM: 3, please try again after 1 seconds"}}
 *   硅基   ：429 {"code":50507,...}
 *   智谱   ：429 表示账户没额度（这种重试没用，得让它直接抛）
 *
 * 所以这里做两件事：
 *   1. 429 / 5xx / 网络抖动 → 等一会儿再试（优先解析服务端给的「after N seconds」）
 *   2. 试够次数还不行 → 抛一条人话错误，告诉用户到底是限速还是没额度
 */

import { defaultTimeouts } from './net-install.js'

/** 从错误响应体里抠出「等几秒」。抠不到返回 0。 */
export function parseWaitSeconds(text) {
  const s = String(text || '')
  const patterns = [
    /after\s+(\d+(?:\.\d+)?)\s*seconds?/i, // Kimi: please try again after 1 seconds
    /retry[- ]after[":\s]+(\d+(?:\.\d+)?)/i, // 通用 Retry-After
    /\b(\d+)\s*(?:ms|毫秒)\b/i,
  ]
  for (const re of patterns) {
    const m = s.match(re)
    if (m) {
      // 「毫秒」那条要除以 1000
      const n = Number(m[1])
      return /ms|毫秒/i.test(m[0]) ? n / 1000 : n
    }
  }
  return 0
}

/** 429 到底是不是「没额度」——这类重试多少次都没用。 */
export function isQuotaError(text) {
  const s = String(text || '')
  return /insufficient|quota|余额|额度|欠费|balance|no available|arrears|resource[_ ]?pack/i.test(s)
}

/**
 * 造一条「带状态码」的错误。
 *
 * 为什么要把状态码挂在 Error 上：上层要做「实测报告」（200 / 401 / 403 / 404 / 429 / 0
 * + 耗时 + 时间），光有 message 抠不出来 —— 从文案里正则抠状态码，改一次文案就断一次。
 * status=0 表示根本没拿到响应（网络不通 / 被拦）。
 */
/** undici 的 fetch 失败只给 `fetch failed`，真正原因（ECONNREFUSED / ENOTFOUND / 超时等）挂在 e.cause 上。 */
function undiciErrorCode(e) {
  const c = e?.cause
  return String(c?.code || c?.errors?.[0]?.code || '').trim()
}

/**
 * 把常见网络错误码翻成人话；不认识的保留原始 cause（排障要用）。
 *
 * 2026-12-20：UND_ERR_HEADERS_TIMEOUT 是用户报障的主角 —— 界面只显示
 * 「fetch failed (UND_ERR_HEADERS_TIMEOUT)」，没人看得懂是谁在等谁、等了多久。
 * 超时秒数取当前 headersTimeout 默认值（正常就是 600s；排障时可能被环境变量改小）。
 */
function connectReason(e) {
  const base = String(e?.message || e || '').trim() || '网络错误'
  const c = e?.cause
  const code = undiciErrorCode(e)
  const extra = code || String(c?.message || '').trim()
  if (!extra) return base
  if (code === 'UND_ERR_HEADERS_TIMEOUT') {
    const sec = Math.max(1, Math.round(defaultTimeouts().headers / 1000))
    return `响应头超时：等了 ${sec} 秒服务端还没开始回话（${code}）`
  }
  if (code === 'UND_ERR_BODY_TIMEOUT') return `响应体超时：回话回到一半断了（${code}）`
  if (code === 'UND_ERR_CONNECT_TIMEOUT') return `连接超时：一直连不上服务器（${code}）`
  if (code === 'UND_ERR_SOCKET') return `连接被中断（${code}）`
  return base.includes(extra) ? base : `${base} (${extra})`
}

function httpError(msg, status = 0, body = '') {
  const e = new Error(msg)
  e.status = Number(status) || 0
  if (body) e.body = String(body)
  return e
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(cancelledError())
    const t = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(t)
      reject(cancelledError())
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })

/** 用户点暂停 / 取消：统一带 name=AbortError，文案仍是「已取消」。 */
function cancelledError() {
  const e = new Error('已取消')
  e.name = 'AbortError'
  return e
}

/** 读一个毫秒级环境变量；非法值回退到默认值。每次调用现读，测试可以中途改。 */
export function envMs(name, fallback) {
  const v = Number(process.env[name])
  return Number.isFinite(v) && v > 0 ? v : fallback
}

/**
 * 单次 LLM 请求的等待上限（毫秒）。
 *
 * 必须比 net-install.js 的 headersTimeout（默认 600s）小一点：否则先触发的是 undici 的
 * UND_ERR_HEADERS_TIMEOUT（内部码、文案不友好），轮不到这里「超时：N 秒没有回应」的分支。
 *
 * 2026-12-20：300s → 590s。非流式长回答（免费推理模型 1~2 万 token）实测要 2~4 分钟，
 * 之前的 300s 也可能把它掐断；590s 与 headersTimeout 600s 配套。
 * 可用环境变量 MANJU_LLM_TIMEOUT_MS 覆盖。
 */
export function llmTimeoutMs() {
  return envMs('MANJU_LLM_TIMEOUT_MS', 590_000)
}

/** 连续超时几次就放弃（默认 3）。对着「一直不回话」的上游无限重试只是空转。 */
function timeoutMaxTries() {
  return Math.max(1, Math.round(envMs('MANJU_LLM_TIMEOUT_MAX_TRIES', 3)))
}

/** 指数退避，封顶 maxDelayMs；把指数也封顶，无限重试时不会算出 Infinity。 */
function backoffMs(i, baseDelayMs, maxDelayMs) {
  return Math.min(maxDelayMs, baseDelayMs * 2 ** Math.min(Math.max(0, i), 16))
}

// ---------------------------------------------------------------- 主动限速
//
// 有些账号的配额低得离谱（实测 Kimi 这个账号 org max RPM = 3），
// 光靠「撞墙了再退避」会把一次出 20 章的活儿拖成半小时。
// 这里按 baseUrl 记一个「上次打过去的时间」，两次之间至少隔开 60000/rpm 毫秒。

const lastHit = new Map()

async function pace(key, rpm, signal) {
  if (!key || !rpm || rpm <= 0) return
  const gap = Math.ceil(60000 / rpm)
  const prev = lastHit.get(key) ?? 0
  const wait = prev + gap - Date.now()
  lastHit.set(key, Date.now() + Math.max(0, wait))
  if (wait > 0) await sleep(wait, signal)
}

/**
 * @param {string} url
 * @param {RequestInit} init
 * @param {{
 *   attempts?: number,
 *   unlimited?: boolean,
 *   label?: string,
 *   baseDelayMs?: number,
 *   maxDelayMs?: number,
 *   onWait?: (info)=>void,
 *   signal?: AbortSignal,
 *   rpm?: number,
 *   paceKey?: string,
 *   timeoutMs?: number,
 *   parse?: (res: Response) => Promise<any> | any,
 * }} opts
 *   - attempts: Infinity 或 unlimited: true → 无限重试（直到成功 / 不可重试错误 / signal abort）
 *   - parse: 提供了就在响应 2xx 时由它读响应体并解析；它抛出的错误若带 retryable=true，
 *     当作可重试故障（坏 JSON / 空响应）继续退避重试，返回值就是 parse 的结果。
 *   - 退避基数/上限默认 1500/30000，可用 MANJU_LLM_RETRY_BASE_MS / MANJU_LLM_RETRY_MAX_MS 覆盖。
 * @returns {Promise<Response | any>} 只在「不该重试」或「有上限且用尽」时才抛
 */
export async function fetchRetry(url, init, opts = {}) {
  const {
    attempts = 5,
    unlimited = false,
    label = '接口',
    baseDelayMs = envMs('MANJU_LLM_RETRY_BASE_MS', 1500),
    maxDelayMs = envMs('MANJU_LLM_RETRY_MAX_MS', 30000),
    onWait,
    signal,
    rpm = 0,
    paceKey = '',
    // 单次请求的硬超时。**没有它，一次卡住的请求会让整个 Agent 永远停在「正在思考」**
    // —— 用户 m37655：网关显示在调模型，界面几十分钟没有下一步，也没有报错。
    // fetch 本身不会超时，只有我们自己掐才算数。默认 590s（见 llmTimeoutMs）：
    // 够慢模型出长回答（实测 1~2 万 token 要 2~4 分钟），又比 undici 的 headersTimeout
    // （600s，core/net-install.js）小一点 —— 真挂了时先触发这里的超时并说人话。
    timeoutMs = llmTimeoutMs(),
    parse,
  } = opts

  const maxAttempts = unlimited || attempts === Infinity ? Infinity : Math.max(1, Number(attempts) || 1)
  const maxTimeouts = timeoutMaxTries()
  let timeouts = 0 // 连续「没有任何回应」的次数：成功 / 非超时错误都会清零
  let lastText = ''
  let lastStatus = 0
  let lastParseError = null

  const giveUpAfterTimeouts = (detail) =>
    httpError(
      `${label} 连续 ${timeouts} 次${detail}。先别重试了：把推理强度调低、给单次输出设个上限，或者换一个更快的模型/通道。`,
      0,
    )

  for (let i = 0; i < maxAttempts; i++) {
    // 已知这家限速很紧时，先自己排个队，别等撞墙
    await pace(paceKey, rpm, signal)

    if (signal?.aborted) throw cancelledError()
    // 两个来源都能掐断这一次请求：用户点暂停（外层 signal）、或者它自己超时。
    // 用 reason 区分，别把「超时」当成「用户取消」—— 那会让人以为是自己点错了。
    const ctl = new AbortController()
    const onUserAbort = () => ctl.abort(new Error('已取消'))
    signal?.addEventListener?.('abort', onUserAbort, { once: true })
    const timer = setTimeout(() => ctl.abort(new Error('TIMEOUT')), timeoutMs)
    try {
      let res
      try {
        res = await fetch(url, { ...init, signal: ctl.signal })
      } catch (e) {
        if (signal?.aborted) throw cancelledError()
        if (ctl.signal.aborted) {
          // 超时：值得重试（很多是上游偶发挂住），但要说清是超时。
          // 连续多次就是「一直不回话」—— 再重试也是空转，直接抛一条能行动的错。
          lastParseError = null
          timeouts++
          const secs = Math.max(1, Math.round(timeoutMs / 1000))
          if (timeouts >= maxTimeouts) throw giveUpAfterTimeouts(`等了 ${secs} 秒都没有回应`)
          if (i === maxAttempts - 1) {
            throw httpError(`${label} 超时：${secs} 秒没有回应`, 0)
          }
          const wait = backoffMs(i, baseDelayMs, maxDelayMs)
          onWait?.({ attempt: i + 1, attempts: maxAttempts, waitMs: wait, reason: `${secs}s 超时` })
          await sleep(wait, signal)
          continue
        }
        if (e.name === 'AbortError' || /已取消/.test(e.message)) throw cancelledError()
        const reason = connectReason(e)
        lastParseError = null
        // undici 自己的超时（headers/body/connect）同样算「没有回应」；其它错误清零重新计
        if (/TIMEOUT/.test(undiciErrorCode(e))) {
          timeouts++
          if (timeouts >= maxTimeouts) throw giveUpAfterTimeouts(`没等到回应（${reason}）`)
        } else {
          timeouts = 0
        }
        if (i === maxAttempts - 1) throw httpError(`${label} 连不上：${reason}`, 0)
        const wait = backoffMs(i, baseDelayMs, maxDelayMs)
        onWait?.({ attempt: i + 1, attempts: maxAttempts, waitMs: wait, reason })
        await sleep(wait, signal)
        continue
      }

      // 拿到响应（不管状态码）= 上游回话了，连续超时计数清零
      timeouts = 0
      if (res.ok) {
        if (typeof parse !== 'function') return res
        try {
          return await parse(res)
        } catch (e) {
          if (signal?.aborted) throw cancelledError()
          // 只有明确标了 retryable 的（坏 JSON / 空响应）才重试，其余原样抛
          if (!e?.retryable) throw e
          lastParseError = e
          lastStatus = res.status
          lastText = String(e?.message || e)
          if (i === maxAttempts - 1) break
          const wait = backoffMs(i, baseDelayMs, maxDelayMs)
          onWait?.({ attempt: i + 1, attempts: maxAttempts, waitMs: wait, reason: `坏响应：${lastText.slice(0, 120)}` })
          await sleep(wait, signal)
          continue
        }
      }

      lastParseError = null
      lastStatus = res.status
      lastText = await res.text().catch(() => '')

      // 只有限速和 5xx 值得重试
      const retryable = res.status === 429 || res.status === 503 || res.status === 502 || res.status === 504
      if (!retryable) {
        throw httpError(`${label} 返回 ${res.status}：${lastText.slice(0, 400)}`, res.status, lastText)
      }

      // 「没额度」的 429 重试没意义，直接给可执行的提示
      if (res.status === 429 && isQuotaError(lastText)) {
        throw httpError(
          `${label} 没有可用额度了：${lastText.slice(0, 200)}。去服务商后台充额度或换一家通道。`,
          429,
          lastText,
        )
      }

      if (i === maxAttempts - 1) break

      const hinted = parseWaitSeconds(lastText)
      // 服务端给了秒数就照做（多等 0.6s 防止刚好卡在边界），否则指数退避
      const wait = Math.min(maxDelayMs, hinted ? hinted * 1000 + 600 : backoffMs(i, baseDelayMs, maxDelayMs))
      onWait?.({ attempt: i + 1, attempts: maxAttempts, waitMs: wait, reason: `HTTP ${res.status}` })
      await sleep(wait, signal)
      continue
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onUserAbort)
    }
  }

  if (lastParseError) {
    lastParseError.retryable = true
    throw lastParseError
  }

  throw httpError(
    `${label} 一直返回 ${lastStatus}（限速）：${lastText.slice(0, 200)}。` +
      `等一分钟再试，或者到设置里换一家文本模型。`,
    lastStatus,
    lastText,
  )
}
