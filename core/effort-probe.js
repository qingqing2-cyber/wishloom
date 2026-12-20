/**
 * 思考强度的**实测**：这个模型到底认哪几档。
 *
 * 为什么要有这个文件（而不是继续维护一张手写表）：
 *   core/reasoning.js 的 SUPPORT 是按「通道」写死的 —— 只登记了 8 家，
 *   其余三十几个通道一律只给「默认」。用户问了一句很到点子上：
 *   「为什么 DSH 里每个模型都能选思考强度？」答案不是 DSH 更宽容，
 *   是它按**模型**声明能力（dsh-llm-pi-ai 的 reasoningInfo() 读
 *   entry.reasoningEfforts，没声明就整个不给下拉）。我们的表粒度太粗。
 *
 *   手写「模型 → 档位」表是走不通的：模型上架下架比发版快，一家能列几十个，
 *   而且要按版本区分（GLM-5.4 认 max/high/low，GLM-5.2 才认 disabled 和
 *   medium/minimal）。唯一可靠的办法是**问 API 本身**。
 *
 * 怎么问（这条路径的每一处都是被现实逼出来的）：
 *   ① 发一个最小请求，带上候选参数，看 HTTP 状态。
 *      200 → 这档它认；400 → 不认（报错文案里通常点名了哪个字段）。
 *   ② 一次只试一档。把几档塞一个请求里，400 了不知道是哪一档惹的。
 *   ③ 顺序试、遇错停 —— 一档一档来，每一档都是一个独立事实。
 *   ④ 「默认」档永远算支持（那是「什么都不塞」），不消耗请求。
 *   ⑤ 结果写进 config.modelTraits 的同一张表（键还是 `<通道>|<模型>`），
 *      跟「会不会思考」的实测结果住在一起 —— 一个模型的实测事实只该有一个家。
 *
 * 代价：一档一次请求，每档只花几个 token（max_tokens 给 16，问它回一个字）。
 * 六档全测 = 六次请求。所以**必须能单档触发**（用户点哪档测哪档），
 * 也要能一次测完（后台慢慢跑，带进度）。
 */

import { loadConfig, patchConfig } from './store.js'
import { fetchRetry } from './http.js'
import { EFFORTS } from './reasoning.js'
import { firstKey } from './multi-key.js'

/** 探测用的最小对话。要它回一个字，token 花销可以忽略。 */
const PROBE_MESSAGES = [
  { role: 'user', content: '只回一个字：好' },
]

/** 探测请求的 max_tokens。够它吐一个字，思考型模型也不会被饿死到报「截断」。 */
const PROBE_MAX_TOKENS = 512

/**
 * 单次探测超时。
 *
 * 为什么要 45 秒这么长：思考型模型收到 reasoning_effort:'max' 之后，
 * 光思考就能吃掉几十秒。给短了会把「它认这一档、只是慢」误判成「不认」——
 * 那是比不测更糟的错判（用户会以为这模型不支持最高档）。
 */
const PROBE_TIMEOUT_MS = 45000

/**
 * 判断一次探测的结果。
 *
 * 三种结局，界面要分得开：
 *   ok       —— 认这一档
 *   rejected —— 明确不认（4xx，且报错不是额度/鉴权/限速那类与档位无关的问题）
 *   unknown  —— 测不出来（网络、超时、鉴权、限流），不能当成「不认」
 *
 * 为什么必须区分 rejected 和 unknown：鉴权失败时**每一档都会失败**，
 * 要是把它当成「全都不认」，用户看到的就是「这个模型一档都不支持」——
 * 那是彻底的误导。unknown 只记「没测出来」，界面上照旧按通道表兜底。
 */
export function verdictOf({ status, ok, body }) {
  if (ok) return 'ok'
  const s = Number(status) || 0
  // 0 = 根本没拿到响应（网络 / 超时 / 主动取消）
  if (!s) return 'unknown'
  // 401/403 是密钥问题、429 是限流/额度 —— 跟档位无关，测不出来
  if (s === 401 || s === 403 || s === 429 || s === 408) return 'unknown'
  if (s >= 500) return 'unknown'
  // 剩下 4xx：要再看一眼文案，有的服务商把「额度不足」也回 400
  const t = String(body || '')
  if (/insufficient|quota|余额|额度|欠费|balance|arrears|not\s*found|model.*not.*exist|no\s*such\s*model/i.test(t)) {
    return 'unknown'
  }
  return 'rejected'
}

/**
 * 一档的请求体参数。
 *
 * 这里**故意不复用 core/reasoning.js 的 reasoningBody**：
 * 那个函数会先查 SUPPORT 表，表里没有的通道直接返回 {} —— 而我们要测的
 * 恰恰就是「表里没有的通道到底认不认」。所以这里按**候选写法**穷举，
 * 而不是按已知的通道分派。
 *
 * 每种写法都带上「这个模型可能认的字段」，一次试一种。
 * 顺序按「最通用 → 最特殊」排，命中最多的排在前面能少发几次请求。
 */
export const CANDIDATES = [
  // ① OpenAI 系：reasoning_effort 直接放顶层。o 系列、gpt-5、多数网关透传都用它。
  { effort: 'low', body: { reasoning_effort: 'low' }, style: 'reasoning_effort' },
  { effort: 'medium', body: { reasoning_effort: 'medium' }, style: 'reasoning_effort' },
  { effort: 'high', body: { reasoning_effort: 'high' }, style: 'reasoning_effort' },
  // ② 智谱 / 豆包系：thinking.type 开关 + reasoning_effort 控深
  { effort: 'none', body: { thinking: { type: 'disabled' } }, style: 'thinking.type' },
  { effort: 'high', body: { thinking: { type: 'enabled' }, reasoning_effort: 'high' }, style: 'thinking.type+reasoning_effort' },
  { effort: 'max', body: { thinking: { type: 'enabled' }, reasoning_effort: 'max' }, style: 'thinking.type+reasoning_effort' },
  // ③ 千问系：enable_thinking 布尔 + thinking_budget 控深
  { effort: 'none', body: { enable_thinking: false }, style: 'enable_thinking' },
  { effort: 'high', body: { enable_thinking: true, thinking_budget: 16384 }, style: 'enable_thinking+thinking_budget' },
]

/** 去重：同一档位可能有多套写法，取第一套能用的就够了。 */
export function candidatesFor(effort) {
  return CANDIDATES.filter((c) => c.effort === effort)
}

/**
 * 探测一个模型的**一档**。
 *
 * @param {object} p      通道配置（含 baseUrl / apiKey / kind / needsKey）
 * @param {string} model  模型名
 * @param {object} cand   CANDIDATES 里的一项
 * @param {AbortSignal} [signal]
 * @returns {Promise<{effort:string, style:string, verdict:'ok'|'rejected'|'unknown', status:number, note:string}>}
 */
async function probeOne(p, model, cand, signal) {
  const base = String(p.baseUrl || '').replace(/\/+$/, '')
  const url = `${base}/chat/completions`
  // 多行/逗号/数组形态的 apiKey 归一成第一把再进 header
  const key = firstKey(p) || 'none'
  const body = {
    model,
    messages: PROBE_MESSAGES,
    max_tokens: PROBE_MAX_TOKENS,
    stream: false,
    ...cand.body,
  }
  const t0 = Date.now()
  try {
    const res = await fetchRetry(
      url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${key}`,
        },
        body: JSON.stringify(body),
      },
      {
        // 探测不要重试：一次 400 就是答案，重试只是把同一个 400 再问一遍
        attempts: 1,
        label: p.label || model,
        signal: signal || AbortSignal.timeout(PROBE_TIMEOUT_MS),
      },
    )
    return {
      effort: cand.effort,
      style: cand.style,
      verdict: 'ok',
      status: res.status,
      note: `${Date.now() - t0}ms`,
    }
  } catch (e) {
    const status = Number(e?.status) || 0
    const body = String(e?.body || e?.message || '').slice(0, 200)
    const verdict = verdictOf({ status, ok: false, body })
    return {
      effort: cand.effort,
      style: cand.style,
      verdict,
      status,
      note: status ? `HTTP ${status}：${body.slice(0, 120)}` : String(e?.message || e).slice(0, 120),
    }
  }
}

/**
 * 把探测结果写进 config.modelTraits。
 *
 * 键还是 `<通道>|<模型>`，跟「会不会思考」共用一条记录 —— 一个模型的实测
 * 事实只该有一个家，界面上也就只需要读一处。
 *
 * 写入形状：
 *   { verdict, evidence, ms, at,                       ← 原有（会不会思考）
 *     efforts: { low:'ok', medium:'rejected', ... },   ← 新增（认哪几档）
 *     effortStyles: { low:'reasoning_effort', ... },   ← 新增（哪套写法生效）
 *     effortAt }                                       ← 新增（这次探测的时间）
 */
async function saveEfforts(providerId, model, results) {
  const cfg = loadConfig()
  const traits = cfg.modelTraits && typeof cfg.modelTraits === 'object' ? cfg.modelTraits : {}
  const key = `${providerId}|${model}`
  const prev = traits[key] || {}
  const efforts = { ...(prev.efforts || {}) }
  const effortStyles = { ...(prev.effortStyles || {}) }
  for (const r of results) {
    // unknown 不覆盖已有结论：测不出来不等于不支持，别把上次测准的结果擦掉
    if (r.verdict === 'unknown' && efforts[r.effort]) continue
    efforts[r.effort] = r.verdict
    if (r.verdict === 'ok') effortStyles[r.effort] = r.style
  }
  traits[key] = { ...prev, efforts, effortStyles, effortAt: new Date().toISOString() }
  await patchConfig({ modelTraits: traits })
  return traits[key]
}

/**
 * 测一个模型的**全部档位**。
 *
 * 顺序试、遇 rejected 不停 —— 每一档是独立事实。用户可能想知道
 * 「low 不认但 high 认」（GLM-5.4 就是这种：只认 max/high/low，不认 medium）。
 *
 * @param {string} providerId
 * @param {string} model
 * @param {{signal?:AbortSignal, onProgress?:Function, only?:string[]}} opts
 */
export async function probeModelEfforts(providerId, model, { signal, onProgress, only } = {}) {
  const cfg = loadConfig()
  const p = cfg.llm?.providers?.[providerId]
  if (!p) throw new Error(`没有这个通道：${providerId}`)
  const m = model || p.model
  if (!m) throw new Error('这个通道还没选模型')
  if (p.kind === 'account') {
    // 账号型通道的协议在 account-channels.js 里，不走 /chat/completions，
    // 这里没法按 HTTP 状态判断。如实说测不了，让上层按通道表兜底。
    return { providerId, model: m, efforts: {}, skipped: '账号型通道不支持逐档探测' }
  }

  // 'default' 永远支持（什么都不塞），不消耗请求
  const targets = EFFORTS
    .map((e) => e.id)
    .filter((id) => id !== 'default')
    .filter((id) => !only || only.includes(id))

  const results = []
  for (const [i, effort] of targets.entries()) {
    const cands = candidatesFor(effort)
    if (!cands.length) continue
    onProgress?.({ index: i, total: targets.length, message: `正在测「${effort}」…` })
    let got = null
    // 同一档可能有几套写法，第一套 ok 就停（省请求）
    for (const cand of cands) {
      if (signal?.aborted) break
      const r = await probeOne(p, m, cand, signal)
      results.push(r)
      if (r.verdict === 'ok') { got = r; break }
      // rejected 就别再试同档的另一套写法了：说明这个字段它不认
      if (r.verdict === 'rejected') break
    }
    if (!got && !results.some((r) => r.effort === effort)) {
      results.push({ effort, style: '', verdict: 'unknown', status: 0, note: '没测成' })
    }
  }

  const saved = await saveEfforts(providerId, m, results)
  return { providerId, model: m, results, traits: saved }
}

/**
 * 读一个模型实测出来的档位表。没测过返回 null（调用方按通道表兜底）。
 *
 * 返回形状对齐 reasoning.effortsFor()：`['default','low','high']` 这样。
 */
export function measuredEffortsOf(providerId, model) {
  const cfg = loadConfig()
  const t = cfg.modelTraits?.[`${providerId}|${model}`]
  if (!t?.efforts) return null
  const ids = Object.keys(t.efforts).filter((k) => t.efforts[k] === 'ok')
  // 一档都没认（全 rejected）也是一种有效结论 —— 明确「只有默认」
  return ['default', ...ids.filter((id) => id !== 'default')]
}

/** 这个模型认不认某一档（只按实测结果，没测过返回 null）。 */
export function measuredSupports(providerId, model, effort) {
  if (!effort || effort === 'default') return true
  const cfg = loadConfig()
  const t = cfg.modelTraits?.[`${providerId}|${model}`]
  if (!t?.efforts) return null
  return t.efforts[effort] === 'ok'
}
