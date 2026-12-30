/**
 * 漫剧工坊 —— 文本模型通道
 *
 * 两种协议：
 *   openai     OpenAI Chat Completions（DeepSeek / 千问 / 智谱 / Kimi / 方舟 / 硅基流动 /
 *              OpenAI / Gemini 兼容端点 / OpenRouter / Groq / Ollama / LM Studio / 任意自定义）
 *   anthropic  Anthropic Messages（Claude 官方）
 *
 * 加新厂商不需要改这里——去 core/llm-providers.js 加一条即可。
 */

import * as accountChannels from './account-channels.js'
import { loadConfig, resolveLlm, dataRoot, projectPath } from './store.js'
import * as tokenUsage from './token-usage.js'
import { isThinkingModel } from './model-traits.js'
import { fetchRetry, envMs, isQuotaError as isHttpQuotaError } from './http.js'
import { friendly, isQuotaError } from './errors.js'
import { enabledGroupMembers } from './magpie-bridge.js'
import { keysOf, withKeyRotation } from './multi-key.js'
import { reasoningBody, reasoningOffOf, effortOf } from './reasoning.js'
import { windowOf } from './context-window.js'
import { toDataUrl, supportsVision } from './vision.js'
import path from 'node:path'
import fs from 'node:fs/promises'

function pick(override) {
  // 传了 providerId 就按那个通道解析，否则用当前 active ——
  // 探测「某通道的模型会不会思考」时必需，否则会把模型名发到别的通道地址上。
  const base = resolveLlm(undefined, override?.providerId)
  return viaCompressProxy({ ...base, ...(override || {}) })
}

/**
 * 上下文压缩代理（billion-context）的运行态。
 *
 * 为什么不在 baseUrl 里写死 `/bili/`：那等于把「走代理」这件事烧进一条 URL。
 * 用户换台电脑、换个上游、或者 bili 没起来，那条 URL 就废了 —— 而且没人知道
 * 该怎么改回来。改成「开关 + 运行时改写」之后，上游地址永远是用户自己填的那个，
 * 代理只是请求发出前的一层包装，关掉就退回直连。
 *
 * `alive` 由主进程推过来（它才知道 18789 到底起没起）。没起来就**不改写**，
 * 让请求直连 —— 压缩没生效总比整个软件用不了强。
 */
let compressProxy = { enabled: false, origin: '', alive: false }

/** 主进程调：启动时、bili 状态变化时各推一次。 */
export function setCompressProxy(next = {}) {
  compressProxy = {
    enabled: Boolean(next.enabled),
    origin: String(next.origin || '').replace(/\/+$/, ''),
    alive: Boolean(next.alive),
  }
}

export function getCompressProxy() {
  return { ...compressProxy }
}

/** 把一个通道的 baseUrl 改写成经代理的地址；不该改写时原样返回。 */
function viaCompressProxy(llm) {
  const { enabled, origin, alive } = compressProxy
  if (!enabled || !alive || !origin) return llm
  const b = String(llm.baseUrl || '')
  // 账号型通道没有 baseUrl（端点在 account-channels.js 里写死），代理管不到。
  if (llm.kind === 'account' || !b) return llm
  // 已经手写过 /bili/ 的（老配置）不再套一层，否则会变成 /bili//bili/http://…
  if (b.includes('/bili/')) return llm
  // 上游自己也挂在 18789 上的话不能代理自己 —— 会自环。
  if (b.includes(`:${origin.split(':').pop()}/`)) return llm
  return { ...llm, baseUrl: `${origin}/bili/${b}`, proxied: true }
}

/**
 * 读 JSON 响应体。
 *
 * 为什么不用 res.json()：上游偶尔回 200 但响应体是空的（openrouter 实测出现过），
 * res.json() 会抛「Unexpected end of JSON input」—— 那对用户毫无意义，
 * 也看不出是哪家通道的问题。这里换成能看懂的话。
 *
 * 2026-12-19：200 但正文是空的/不是 JSON（网关偶发坏响应）标记 retryable——交给
 * fetchRetry 的 parse 路径无限重试 / magpie 成员 failover 换下一个，不再一次坏响应就打完整轮。
 */
function retryableError(message, code = 'BAD_JSON') {
  const e = new Error(message)
  e.retryable = true
  e.code = code
  return e
}

async function readJson(res, label = '模型') {
  const txt = await res.text().catch(() => '')
  if (!txt.trim()) {
    throw retryableError(`${label} 返回了空响应（状态 ${res.status}，没有内容）。换个通道或稍后重试。`)
  }
  try {
    return JSON.parse(txt)
  } catch {
    throw retryableError(`${label} 返回的不是合法 JSON：${txt.slice(0, 300)}`)
  }
}

/**
 * 统一的「输出被截断」错误（2026-12-18，A2）。
 *
 * 以前只有 OpenAI /chat/completions 的非空截断带 code='TRUNCATED'，Anthropic / Responses /
 * Ollama / 流式各自漏掉或抛普通 Error，Agent 主循环的拆小重试只认 code，于是其它通道
 * 的截断被当成坏 JSON 或直接当成功。现在所有文本通道都从这里抛，code 一致。
 *
 * 文案刻意不写「额度用完 / limit」这类词：多 Key 轮换按 KEY_EXHAUST_PATTERN 判 key 失效，
 * 截断不是 key 的问题（A3），文案本身也不该被那个正则命中。
 */
function truncatedError(label, detail = '') {
  const e = new Error(
    `${label} 的输出被截断了${detail ? `：${detail}` : '（写到一半断了，通常是单次输出长度到了上限）'}。` +
      '这一步要写的东西太长：拆成两三次写（先写骨架再补细节），或者把单次内容缩短。',
  )
  e.code = 'TRUNCATED'
  return e
}

function endpoint(baseUrl, path) {
  const b = String(baseUrl || '').replace(/\/+$/, '')
  if (!b) throw new Error('没有填 Base URL：请到「设置」里选一个模型服务并填地址')
  return b + path
}

/**
 * billion-context 的插件头。**这组值是六轮 A/B 实测出来的，别再凭直觉改。**
 *
 * 结论（2026-12-04，全部对 18789 实跑，同一上游 127.0.0.1:3425/v1）：
 *
 *   ① `x-bili-plugin` 是**必需**的，不是可选装饰。
 *      没有它，bili 根本不给这个会话记账：`/__bili/plugin/status` 连
 *      `contextLimit` 都是 undefined，`panel` 也没有，压缩自然无从谈起。
 *      有了它（值随便，`manju` 即可），bili 才进 pluginMode、才发 nudge。
 *      源码：`compressReachable` 里未登记 agent 走 ANONYMOUS 档，
 *      `toolsHostScopedByDefault:false` → 不会因为「没装 compress 工具」被关掉。
 *
 *   ② `x-bili-plugin-conversation` 给会话一个稳定 id。
 *      不给的话 bili 按 prompt 前缀亲和度自己编（`pfa-xxxx`），
 *      上下文一变就换会话，压缩账本跟着散掉。
 *
 *   ③ `x-bili-plugin-compression: proxy` **不要发**。实测带它省得更少：
 *      18 轮同压力下 无 compression net=47334 / 有 compression net=42636。
 *      源码里它命中后只做 `session.metadata.compressionProxyNotified = true`
 *      再记一行日志，**不产生任何压缩动作**。
 *
 *   ④ 声明 `compress` 工具没有用。bili 不解析 tool_calls 里的 compress，
 *      它只认两条路：服务端 lane 自己按阈值折叠，或模型在正文里写
 *      `<acp_compress>{...}</acp_compress>` 标记让代理拦截。
 *      实测声明工具后模型仍只调 `acp_status`，blocks 一个没多。
 *
 *   ⑤ 真正决定「压不压」的是阈值，不是头：`minCompressRange:5000`（可压缩量
 *      得够 5000 token）、`growthFloor`（增长要够 2 万+）。上下文还小的时候
 *      `Nudge: idle — max compressible 5031 < threshold 50000` 是正常的，
 *      不是坏了。要么把窗口开大让它攒够，要么靠 truncate 兜底。
 *
 * 所以：**只发 ①②，不发 ③**。带上 ② 的 id 也让 Web UI 里能按会话看账。
 */
/**
 * bili 那边按 `x-bili-plugin-conversation` 分账：同一个 id 的请求算一段会话，
 * 压缩区间也只在这个 id 里攒得出来。
 *
 * 抽出来是有原因的：发请求时（biliHeaders）和压缩时（POST /__bili/plugin/tool）
 * **必须是同一个 id**，两边各写一份正则，改一处忘一处就会「请求进了 A 会话、
 * 压缩发到 B 会话」，现象是 compress 回 `blocks 0 / 没有可压区间`，查起来极费劲。
 * 所以只留这一个函数，谁要 id 都调它。
 */
export function biliConversationId(llm) {
  return `manju-${String(llm?.providerId || 'default').replace(/[^\w.-]/g, '_')}`
}

/**
 * 走 bili 代理时要带的四个头。
 *
 * 导出只为一件事：验收脚本要断言「发请求带的 conversation 头」和「POST 压缩用的 id」
 * 是同一个字符串。这个一致性是整套东西成立的前提，靠肉眼看两处代码保证不了。
 */
export function biliHeaders(llm) {
  // 只有真的走了代理才带：直连上游时发这些头毫无意义，还会被对方当垃圾头。
  if (!llm?.proxied) return {}
  const conv = biliConversationId(llm)
  const win = windowOf(llm)
  const maxOut = Math.max(1024, Number(llm.maxTokens) || 8000)
  return {
    'x-bili-plugin': 'manju',
    'x-bili-plugin-conversation': conv,
    // 不给窗口，bili 只能按它自己的 200k 默认值算用量 —— 用量永远显示 3%，
    // nudge 的 75% 触发线永远够不到，压缩就永远不启动。实测：同一个 18 轮上下文，
    // 只带 plugin+conv → blocks 0；再补上 window=9000 → blocks 1、net 省 33156。
    'x-bili-plugin-context-window': String(win),
    'x-bili-plugin-max-output': String(maxOut),
  }
}

/** 本地 Ollama 要单独走：OpenAI 兼容接口不让传 num_ctx，只能按模型元数据开满。 */
function isOllama(llm) {
  if (llm.kind === 'ollama') return true
  const b = String(llm.baseUrl || '')
  return /[:/]11434\b/.test(b) || /localhost|127\.0\.0\.1/.test(b) && /ollama/i.test(b)
}

/**
 * 调 Ollama 的 /api/chat。
 *
 * 为什么不用它的 OpenAI 兼容口：那个口不接受 `num_ctx`，Ollama 会照模型元数据里的
 * context_length 开满 KV cache —— Qwen3-8B 是 131072，光 KV 就要 18G，32G 内存的
 * 机器直接 OOM（实测报 "failed to allocate buffer of size 15569256448"）。
 * 走原生接口能显式给 num_ctx，2024 字一章只要 4k 上下文，32k 档就够，内存立刻降下来。
 */
/**
 * 单次输出额度。返回 0 表示「不设上限」—— 调用方应把 max_tokens 之类整段省掉，
 * 交给服务端按模型自己的上限决定（用户 m41697：不想设这个限制）。
 * 只有显式填了正数才真的带上去；填 0 / auto / none / 留空 一律当不限制。
 */
function outLimit(llm) {
  const v = llm?.maxTokens
  if (v === undefined || v === null || v === '' || v === 0) return 0
  if (typeof v === 'string' && ['auto', 'none', 'unlimited', '0'].includes(v.trim().toLowerCase())) return 0
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
}

/**
 * 把历史里引用的图片 / 语音附件读成 data URL（渲染层只存相对路径，主进程发请求时才读盘）。
 * 语音附件（2026-12-25）：路径必须在项目 .agent/audio 或 .editor/audio 下，避免被当成本机任意文件读出。
 */
async function prepareImageMessages(messages, llm, projectId) {
  const list = messages || []
  const hasImages = list.some((message) => Array.isArray(message?.images) && message.images.length)
  const hasAudio = list.some((message) => Array.isArray(message?.audio) && message.audio.length)
  if (!hasImages && !hasAudio) return messages

  if (hasImages) {
    const cfg = loadConfig()
    if (!supportsVision(llm.providerId, llm.model, cfg)) {
      throw new Error(`当前模型「${llm.model || llm.label}」不支持图片输入。切换到支持视觉的模型后再发送。`)
    }
  }
  if (!projectId) throw new Error('附件消息缺少所属项目，无法读取附件')
  const root = path.resolve(projectPath(projectId))
  const allowedRoots = ['.agent/images/', '.editor/images/']
  const audioRoots = ['.agent/audio/', '.editor/audio/']
  const out = []
  for (const message of list) {
    const images = []
    for (const image of Array.isArray(message?.images) ? message.images : []) {
      const rawPath = String(image?.path || '')
      const file = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(root, rawPath)
      const relative = path.relative(root, file).replace(/\\/g, '/')
      if (!allowedRoots.some((prefix) => relative.startsWith(prefix))) {
        throw new Error('图片附件路径不在当前项目的图片目录内')
      }
      images.push(await toDataUrl(file))
    }
    const audios = []
    for (const clip of Array.isArray(message?.audio) ? message.audio : []) {
      const rawPath = String(clip?.path || '')
      const file = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(root, rawPath)
      const relative = path.relative(root, file).replace(/\\/g, '/')
      if (!audioRoots.some((prefix) => relative.startsWith(prefix))) {
        throw new Error('语音附件路径不在当前项目的语音目录内')
      }
      const stat = await fs.stat(file).catch(() => null)
      if (!stat || !stat.isFile()) throw new Error('这条语音的文件不在了，重新录一次再发')
      if (stat.size > 16 * 1024 * 1024) throw new Error('语音附件太大（超过 16 MB），录短一点')
      const buf = await fs.readFile(file)
      audios.push(`data:${clip.mimeType || 'audio/wav'};base64,${buf.toString('base64')}`)
    }
    if (!images.length && !audios.length) {
      out.push(message)
      continue
    }
    const next = { ...message }
    if (images.length) next.images = images
    if (audios.length) next.audio = audios
    out.push(next)
  }
  return out
}

/** data:audio/...;base64,... → OpenAI input_audio 内容块。 */
function audioPartOf(url) {
  const match = /^data:(audio\/[a-z0-9.+-]+);base64,(.+)$/i.exec(String(url || ''))
  if (!match) return null
  const subtype = match[1].slice('audio/'.length).toLowerCase()
  return { type: 'input_audio', input_audio: { data: match[2], format: /mpeg|mp3/.test(subtype) ? 'mp3' : 'wav' } }
}

function hasAudioClips(messages) {
  return (messages || []).some((m) => Array.isArray(m?.audio) && m.audio.length)
}

function openaiImageMessages(messages) {
  return messages.map((message) => {
    const hasImages = Array.isArray(message.images) && message.images.length
    const hasAudio = Array.isArray(message.audio) && message.audio.length
    if (!hasImages && !hasAudio) {
      return { role: message.role, content: message.content }
    }
    const parts = [{ type: 'text', text: String(message.content ?? '') }]
    for (const url of message.images || []) parts.push({ type: 'image_url', image_url: { url } })
    for (const url of message.audio || []) {
      const part = audioPartOf(url)
      if (part) parts.push(part)
    }
    return { role: message.role, content: parts }
  })
}

function anthropicImageMessages(messages) {
  if (hasAudioClips(messages)) {
    throw new Error('这个通道（Anthropic）不支持直接发语音：请用输入框的「转文字」键，或换支持音频输入的模型（如 gpt-4o-audio / qwen-omni）')
  }
  return messages.map((message) => {
    if (!Array.isArray(message.images) || !message.images.length) {
      return { role: message.role === 'system' ? 'user' : message.role, content: message.content }
    }
    const content = []
    for (const url of message.images) {
      const match = /^data:(image\/(?:jpeg|png|webp|gif));base64,(.+)$/i.exec(url)
      if (match) content.push({ type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } })
    }
    content.push({ type: 'text', text: String(message.content ?? '') })
    return { role: message.role === 'assistant' ? 'assistant' : 'user', content }
  })
}

function responsesInput(messages) {
  return messages.filter((message) => message.role !== 'system').map((message) => ({
    role: message.role === 'assistant' ? 'assistant' : 'user',
    content: [
      { type: 'input_text', text: String(message.content ?? '') },
      ...(Array.isArray(message.images) ? message.images.map((image_url) => ({ type: 'input_image', image_url })) : []),
      ...(Array.isArray(message.audio)
        ? message.audio.map((url) => audioPartOf(url)).filter(Boolean).map((p) => ({ type: 'input_audio', input_audio: p.input_audio }))
        : []),
    ],
  }))
}

function ollamaMessages(messages) {
  if (hasAudioClips(messages)) {
    throw new Error('本地 Ollama 通道暂不支持直接发语音：请用输入框的「转文字」键')
  }
  return messages.map((message) => ({
    role: message.role,
    content: String(message.content ?? ''),
    ...(message.images?.length ? { images: message.images.map((url) => String(url).replace(/^data:[^;]+;base64,/, '')) } : {}),
  }))
}

export const imageSerializersForTest = Object.freeze({
  openai: openaiImageMessages,
  anthropic: anthropicImageMessages,
  responses: responsesInput,
  ollama: ollamaMessages,
})

async function chatOllama({ llm, messages, jsonMode, signal, attempts = Infinity, onEvent }) {
  const body = {
    model: llm.model,
    messages: ollamaMessages(messages),
    stream: false,
    // JSON 模式：ollama 的 format 字段直接给 'json' 就是强制 JSON
    ...(jsonMode ? { format: 'json' } : {}),
    options: {
      temperature: llm.fixedTemperature ?? llm.temperature ?? 0.8,
      num_ctx: llm.numCtx ?? 16384,
      // 本地推理慢，给足输出预算，但别无限
      num_predict: outLimit(llm) || -1,
      // 默认全部塞 GPU —— 但 ComfyUI 同时开着时显存早被它吃光了（实测只剩 600MB），
      // 8B 模型硬挤会把两边都拖垮。localGpuLayers 设 0 表示纯 CPU 跑。
      ...(llm.localGpuLayers !== undefined ? { num_gpu: llm.localGpuLayers } : {}),
    },
  }
  const data = await fetchRetry(
    // 用户填的 baseUrl 通常带 /v1（那是 OpenAI 兼容口的路径），原生口在它上一层。
    endpoint(String(llm.baseUrl || '').replace(/\/v\d+\/?$/, ''), '/api/chat'),
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
    {
      label: llm.label,
      signal,
      attempts,
      parse: (res) => readJson(res, llm.label),
      onWait: (info) =>
        emitRetry(onEvent, retryNotice(llm.label, info)),
    },
  )
  // 推理型模型（deepseek-r1）会把思考放在 message.thinking，正文在 message.content。
  // 思考把 num_predict 吃光时正文是空的，这时不能假装成功。
  const text = String(data?.message?.content ?? '').trim()
  // Ollama 截断信号是 done_reason:'length'（A2）：半截内容也要报 TRUNCATED。
  if (data?.done_reason === 'length') {
    throw truncatedError(llm.label, text ? '' : '还没写出正文就撞到了输出长度上限')
  }
  if (!text) {
    const didThink = String(data?.message?.thinking ?? '').length > 0
    throw new Error(
      didThink
        ? `${llm.label} 只输出了思考、没有正文（思考把 token 用光了）。换一条不思考的模型，或把要它输出的内容缩短。`
        : `${llm.label} 返回了空内容`,
    )
  }
  return { text, usage: data?.eval_count ? { completion_tokens: data.eval_count } : null, raw: data }
}

function assertReady(llm) {
  // 账号型通道没有 baseUrl —— 端点在 account-channels.js 里按渠道写死了
  if (llm.kind !== 'account' && !llm.baseUrl) {
    throw new Error(`${llm.label} 还没填 Base URL：请到「设置」里补上`)
  }
  if (llm.needsKey !== false && !keysOf(llm).length) {
    throw new Error(`${llm.label} 还没填 API Key：请到「设置」里补上`)
  }
  if (!llm.model) {
    throw new Error(`${llm.label} 还没填模型名：请到「设置」里补上`)
  }
}

/**
 * 非流式调用。
 * @returns {Promise<{text:string, usage:object|null, raw:any}>}
 */
/**
 * 用量埋点（2026-12-05）。
 *
 * 为什么包在 chat/chatStream 外层而不是塞进每个分支：
 *   这一层是全部文本调用的唯一汇合点（edit-planner / import-enrich / model-live /
 *   novel-line / project-flow / style-i18n 全都 import 这里的 chat）。分支有五六条，
 *   每条都埋一次必然漏；包在外面只有一处。
 *
 * 为什么吞掉异常：统计是「附加信息」，它失败不该让一次正常对话崩掉。
 */
function safeLlmMeta(override) {
  try {
    const l = pick(override)
    return { provider: l.providerId || l.label || '', model: l.model || '' }
  } catch {
    return {}
  }
}

function recordUsage(meta, r, kind, ctx) {
  try {
    tokenUsage.record(dataRoot(), {
      provider: meta.provider,
      model: r?.model || meta.model,
      usage: r?.usage,
      kind,
      projectId: ctx?.projectId,
      sessionId: ctx?.sessionId,
    })
  } catch {
    /* 统计失败不影响对话 */
  }
}

/**
 * @param {object} args {messages, llm, jsonMode, signal, tools, toolChoice, ctx?}
 *   ctx 是可选的 {projectId, sessionId}，只用于用量页的分组，不参与请求。
 */
export async function chat(args) {
  const meta = safeLlmMeta(args?.llm)
  const r = await chatInner(args)
  recordUsage(meta, r, 'chat', args?.ctx)
  return r
}

function cancelledError() {
  const e = new Error('已取消')
  e.name = 'AbortError'
  return e
}

function isCancelled(e) {
  return e?.name === 'AbortError' || /已取消/.test(String(e?.message || e))
}

function waitWithSignal(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(cancelledError())
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(cancelledError())
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

const llmRetryBaseMs = () => envMs('MANJU_LLM_RETRY_BASE_MS', 1500)
const llmRetryMaxMs = () => envMs('MANJU_LLM_RETRY_MAX_MS', 30000)

/**
 * 哪些错误值得继续等 / 换成员重试。
 * 不可重试：TRUNCATED、400/401/403/404、429 且是额度用尽、以及「返回了空内容」这类语义错误。
 */
function isRetryableLlmError(e) {
  if (!e || isCancelled(e)) return false
  if (e.code === 'TRUNCATED' || e.code === 'QUOTA_EXHAUSTED') return false
  if (e.retryable === true || e.code === 'BAD_JSON') return true
  const st = Number(e.status) || 0
  if (st === 429) return !isQuotaError(e) && !isHttpQuotaError(String(e.message || ''))
  if (st === 0 || st === 502 || st === 503 || st === 504) return true
  return false
}

function emitRetry(onEvent, text) {
  try {
    onEvent?.({ type: 'thinking', routeRetry: true, text })
  } catch {
    /* 界面回调失败不该影响重试 */
  }
}

/**
 * 重试提示的统一文案（2026-12-20）：带上是「第几次失败」。
 * 之前只有「请求失败（原因），24 秒后重试」—— 用户看不出已经重试了几轮，
 * 也分不清 24 秒是超时还是失败后的退避。
 */
function retryNotice(label, info) {
  const n = Number(info?.attempt) || 0
  const total = Number.isFinite(info?.attempts) ? `/${info.attempts}` : ''
  const which = n ? `第 ${n}${total} 次，` : ''
  return `${label} 请求失败（${which}${info.reason}），${Math.max(1, Math.round(info.waitMs / 1000))} 秒后重试`
}

/**
 * magpie 的 group/* 成员级 failover（2026-12-19）。
 *
 * 背景：magpie 的 `routing: order` 只会死磕排第一的成员；免费源偶尔卡住时网关一路等到
 * 请求被取消（499），整次调用就失败。所以客户端保留 `group/<id>` 作为第一选择，group 失败
 * 后再按账本启用成员（members 扣掉 off）逐个直连同一个网关，一圈不行等一会儿再来一圈，
 * 直到有一个成功或用户点暂停。
 *
 * 2026-12-19 晚修正（用户：「选的是路由组，为什么用第二个供应商、不用第一个」）：
 *   上一版把「兜底成功过的成员」放到 group 前面并记 10 分钟 —— 第一供应商只要慢/超时一次，
 *   之后 10 分钟连 group 都不试，直接发给第二个供应商，哪怕第一个已经恢复（magpie 的
 *   usage 里能看到请求 model 从 `group/ds4.1f` 变成了 `workbuddy-ai/...` 直连）。
 *   现在：
 *     ① 每次请求**先试 `group/<id>`**（用户选的是路由组，网关按账本顺序用第一个可用成员）；
 *     ② group 失败后才直连成员兜底：上次兜底成功过的成员优先，然后账本其余成员；
 *        账本第一个成员（group 刚才最可能撞的就是它）放最后，不再重复撞一次；
 *     ③ 「group 刚失败」只记一小段冷却（默认 60 秒，MANJU_MAGPIE_GROUP_DOWN_MS）：
 *        冷却期内跳过 group 直接走成员兜底，免得第一供应商挂着时每条消息都等一次超时；
 *        冷却一过立刻回到 group 先试，且**不会因为兜底成功而续期**。
 *   效果：第一供应商正常 → 每次都走 group → 用它；它真挂了 → 兜底到下一个成员；
 *   它一恢复 → 冷却结束后的下一条请求就回到它。
 */
const MAGPIE_GOOD = new Map() // groupKey -> { member, at }（只用于 group 失败后的兜底排序，不再抢在 group 前面）
const magpieGoodTtlMs = () => envMs('MANJU_MAGPIE_GOOD_TTL_MS', 10 * 60 * 1000)
const MAGPIE_GROUP_DOWN = new Map() // groupKey -> 冷却截止时间戳(ms)
const magpieGroupDownMs = () => envMs('MANJU_MAGPIE_GROUP_DOWN_MS', 60 * 1000)
const magpieRetryBaseMs = () => envMs('MANJU_MAGPIE_RETRY_BASE_MS', 1500)
const magpieRetryMaxMs = () => envMs('MANJU_MAGPIE_RETRY_MAX_MS', 30000)

function isMagpieGroupLlm(llm) {
  if (!llm || !/^group\/.+/.test(String(llm.model || ''))) return false
  if (llm.providerId === 'magpie') return true
  // baseUrl 指向本机 magpie(3425) 或经 bili 代理(18789) 也算
  return /(?:^|[^\d])(?:127\.0\.0\.1|localhost|\[::1\]):(?:3425|18789)(?:[/:?]|$)/.test(String(llm.baseUrl || ''))
}

function magpieGoodMember(groupKey) {
  const hit = MAGPIE_GOOD.get(groupKey)
  if (!hit) return ''
  if (Date.now() - hit.at >= magpieGoodTtlMs()) {
    MAGPIE_GOOD.delete(groupKey)
    return ''
  }
  return hit.member
}

function magpieCandidates(groupKey) {
  const out = []
  const push = (m) => {
    const s = String(m || '').trim()
    if (s && !out.includes(s)) out.push(s)
  }
  const downUntil = MAGPIE_GROUP_DOWN.get(groupKey) || 0
  const groupDown = downUntil > Date.now()
  // ① 路由组永远排第一（用户选的是它）；只有「刚失败过、还在短冷却里」才跳过它直接兜底。
  if (!groupDown) push(groupKey)
  const ledger = enabledGroupMembers(groupKey)
  const members = ledger.members || []
  // ② 兜底顺序：上次兜底成功过的成员 → 账本其余成员 → 账本第一个成员放最后
  //    （group 失败最可能就是卡在第一个成员上，不重复撞）。
  const good = magpieGoodMember(groupKey)
  if (good) push(good)
  for (const m of members.slice(1)) push(m)
  if (members.length) push(members[0])
  // 冷却中且账本读不到任何成员：至少还能试 group。
  if (groupDown) push(groupKey)
  return out
}

async function runMagpieCandidates({ llm, signal, onEvent, attempt }) {
  const groupKey = String(llm.model || '')
  let round = 0
  let tried = 0
  for (;;) {
    if (signal?.aborted) throw cancelledError()
    const candidates = magpieCandidates(groupKey)
    for (const model of candidates) {
      if (signal?.aborted) throw cancelledError()
      const isGroup = model === groupKey
      if (tried > 0) emitRetry(onEvent, `路由组「${groupKey}」第 ${round + 1} 轮：尝试 ${model}`)
      tried++
      try {
        // 每个候选只试 1 次：卡住的成员立刻换下一个，不在同一个候选上耗 6 轮退避
        const r = await attempt({ ...llm, model })
        if (isGroup) {
          // 路由组通了（第一供应商恢复）→ 清掉冷却，下一条请求照常先走 group。
          MAGPIE_GROUP_DOWN.delete(groupKey)
        } else {
          // 只记「兜底时优先试谁」，不续冷却、不抢在 group 前面。
          MAGPIE_GOOD.set(groupKey, { member: model, at: Date.now() })
        }
        return r
      } catch (e) {
        if (signal?.aborted || isCancelled(e)) throw signal?.aborted ? cancelledError() : e
        if (e?.code === 'TRUNCATED') throw e
        if (isGroup) {
          // group 本身遇到不可重试错误（400/401/403/404、429 额度）照旧立刻抛
          if (!isRetryableLlmError(e)) throw e
          // 记一小段冷却：期间直接走成员兜底，冷却一过回到 group 先试。
          MAGPIE_GROUP_DOWN.set(groupKey, Date.now() + magpieGroupDownMs())
        }
        if (!isGroup && MAGPIE_GOOD.get(groupKey)?.member === model) MAGPIE_GOOD.delete(groupKey)
        console.warn(`[magpie] 路由组 ${groupKey} 候选 ${model} 失败，换下一个：${String(e?.message || e).slice(0, 200)}`)
      }
    }
    round++
    const wait = Math.min(magpieRetryMaxMs(), magpieRetryBaseMs() * 2 ** Math.min(round - 1, 16))
    emitRetry(
      onEvent,
      `路由组「${groupKey}」本轮 ${candidates.length} 个候选都失败，${Math.max(1, Math.round(wait / 1000))} 秒后重试（第 ${round + 1} 轮）`,
    )
    await waitWithSignal(wait, signal)
  }
}

async function chatMagpieGroup({ llm, messages, jsonMode, signal, tools, toolChoice, onEvent, validateResponse }) {
  return runMagpieCandidates({
    llm,
    signal,
    onEvent,
    attempt: async (candidate) => {
      const r = await dispatchOnce({ llm: candidate, messages, jsonMode, signal, tools, toolChoice, onEvent, attempts: 1 })
      // 调用方带结果校验（如子任务防串壳「工具未挂载」幻觉）：返回不符合即视为本候选失败，自动换下一个候选成员
      if (typeof validateResponse === 'function') {
        let okV = true
        let why = '返回内容不符合当前运行环境要求'
        try {
          const v = validateResponse(r?.text ?? '', { model: candidate.model })
          okV = v === true
          if (typeof v === 'string' && v) why = v
        } catch { okV = true }
        if (!okV) {
          const err = new Error(`候选 ${candidate.model} ${why}，换下一个成员`)
          err.code = 'BAD_AGENT_RESPONSE'
          err.retryable = true
          throw err
        }
      }
      return r
    },
  })
}

/** 按协议分派一次请求；多 Key 轮换在这里做。attempts 透传给 fetchRetry（Infinity = 无限重试）。 */
function dispatchOnce({ llm, messages, jsonMode, signal, tools, toolChoice, onEvent, attempts }) {
  const keys = keysOf(llm)
  const tryKey = (fn) =>
    keys.length > 1
      ? withKeyRotation(keys, (k) => fn({ ...llm, apiKey: k }), { providerId: llm.providerId || llm.label })
      : keys.length === 1 ? fn({ ...llm, apiKey: keys[0] }) : fn(llm)

  if (llm.kind === 'anthropic') {
    return tryKey((l) => chatAnthropic({ llm: l, messages, signal, maxTokens: outLimit(l) || undefined, attempts, onEvent }))
  }
  // 本地 ollama 走原生 /api/chat：只有它能设 num_ctx，不设会按元数据开满 KV 直接 OOM。
  if (isOllama(llm)) return chatOllama({ llm, messages, jsonMode, signal, attempts, onEvent })
  // 方舟上有的模型（doubao-seed-evolving 这类）只认 /responses 端点，
  // /chat/completions 会回 404 或空内容。按模型名分流，用户不用关心这件事。
  if (usesResponsesApi(llm)) {
    return tryKey((l) => chatResponses({ llm: l, messages, jsonMode, signal, attempts, onEvent }))
  }
  return tryKey((l) => chatOpenai({ llm: l, messages, jsonMode, signal, tools, toolChoice, retryAttempts: attempts, onEvent }))
}

/**
 * 普通通道：单 Key 直接在 fetchRetry 里无限重试；多 Key 保留轮换（每把 Key 有上限，
 * 轮完仍失败再整体等一会儿重来），TRUNCATED / 400 / 额度用尽照旧立刻抛。
 */
async function chatDirect({ llm, messages, jsonMode, signal, tools, toolChoice, onEvent }) {
  const keys = keysOf(llm)
  if (keys.length <= 1) {
    return dispatchOnce({ llm, messages, jsonMode, signal, tools, toolChoice, onEvent, attempts: Infinity })
  }
  let round = 0
  for (;;) {
    if (signal?.aborted) throw cancelledError()
    try {
      // 每把 Key 最多 6 次：429 限速/额度用尽才能被 withKeyRotation 接住换下一把
      return await dispatchOnce({ llm, messages, jsonMode, signal, tools, toolChoice, onEvent, attempts: 6 })
    } catch (e) {
      if (signal?.aborted || isCancelled(e)) throw signal?.aborted ? cancelledError() : e
      if (!isRetryableLlmError(e)) throw e
      const wait = Math.min(llmRetryMaxMs(), llmRetryBaseMs() * 2 ** Math.min(round++, 16))
      emitRetry(
        onEvent,
        `${llm.label} 请求失败（${String(e?.message || e).slice(0, 100)}），${Math.max(1, Math.round(wait / 1000))} 秒后重试`,
      )
      await waitWithSignal(wait, signal)
    }
  }
}

async function chatInner({ messages, llm: override, jsonMode = false, signal, tools, toolChoice, onEvent, ctx, validateResponse }) {
  const llm = pick(override)
  assertReady(llm)
  messages = await prepareImageMessages(messages, llm, ctx?.projectId)

  // 账号登录型通道（TRAE / MiniMax / Loomy / Raccoon）：由 account-channels 负责
  // 协议差异、多账号轮换与额度冷却，这里只管转发。
  if (llm.kind === 'account') return chatAccount({ llm, messages, jsonMode, signal })

  if (isMagpieGroupLlm(llm)) {
    return chatMagpieGroup({ llm, messages, jsonMode, signal, tools, toolChoice, onEvent, validateResponse })
  }

  return chatDirect({ llm, messages, jsonMode, signal, tools, toolChoice, onEvent })
}

/**
 * 账号登录型通道。真实协议与多账号轮换都在 core/account-channels.js 里，
 * 这里只负责把消息格式和返回形状对齐到工坊内部约定。
 */
async function chatAccount({ llm, messages, jsonMode, signal }) {
  const id = llm.accountChannel || llm.providerId
  const msgs = openaiImageMessages(messages)
  if (jsonMode) {
    msgs.unshift({
      role: 'system',
      content: '只输出一个 JSON 对象，不要任何解释、不要 markdown 围栏。',
    })
  }
  const r = await accountChannels.accountChat({
    id,
    model: llm.model,
    messages: msgs,
    maxTokens: outLimit(llm),
    temperature: llm.temperature,
    timeoutMs: 180000,
    signal,
    // 账号型通道只有一个布尔开关（只有 WorkBuddy 认）。null 表示这家没有这一维。
    reasoningOff: reasoningOffOf(llm.providerId, effortOf(llm), llm.model),
  })
  let text = r.text
  if (jsonMode) {
    // 有些模型会包 ```json
    const m = /```(?:json)?\s*([\s\S]*?)```/.exec(text)
    if (m) text = m[1].trim()
  }
  return {
    text,
    raw: r,
    usage: r.usage,
    model: r.model,
    account: r.account,
  }
}

/**
 * 「别思考，直接答」的请求体参数 —— 各家写法不统一，只能按通道分别给。
 *
 * 为什么值得做，而不是躲开思考型模型：
 * 实测 2026-11-06，智谱 glm-4.6 加上 `thinking:{type:"disabled"}` 之后
 * 同一道题从 30 秒掉到 5.6 秒，回包里 reasoning_content 也没了 ——
 * 也就是「思考型」不是这模型的属性，是一个能关的开关。
 * 对工坊这种「整章正文 + 要求严格 JSON」的活，关掉比换模型划算。
 *
 * 逐条都是实发请求验过的：
 *   zhipu    thinking:{type:'disabled'}         ✓ 有效（glm-4.6 / glm-4.5）
 *            thinking:'disabled'               ✗ 400 JSON parse error
 *            enable_thinking:false             ✗ 无效（照样思考）
 *   deepseek 本来就是非思考（deepseek-chat），带这些参数也无害
 *   qwen     enable_thinking:false              ✓ 有效（DashScope 兼容端点，实测 2026-11-06
 *            deepseek-v4.1-flash-1017：baseline 吐 61 字 reasoning_content，
 *            加上本参数后 reasoning_content 长度 0、正文 JSON 正常）
 *            thinking:{type:'disabled'} 也有效，但那是智谱/豆包写法，这里用官方的
 *   ark      thinking:{type:'disabled'}         该账号欠费，没能验完
 * 其余通道先不给参数 —— 宁可不动，也不要塞一个它不认的字段导致 400。
 */
function thinkingOffBody(providerId) {
  switch (providerId) {
    case 'zhipu':
      // 注意：glm-5.3 这类「始终思考」的模型会回
      // 400「该模型始终思考，不支持关闭思考；请使用 low、high 或 max」
      return { thinking: { type: 'disabled' } }
    case 'deepseek':
      return { thinking: { type: 'disabled' } }
    case 'qwen':
      return { enable_thinking: false }
    case 'ark':
      return { thinking: { type: 'disabled' } }
    case 'moonshot':
      // Kimi 走的是 chat_template_kwargs，实测仍会思考，先不塞
      return {}
    default:
      return {}
  }
}

/** 这家通道认不认「别思考」这个参数 —— 界面上的勾选框也按这个名单开关。 */
export const THINKING_OFF_PROVIDERS = ['zhipu', 'deepseek', 'qwen', 'ark']
export function supportsThinkingOff(providerId) {
  return THINKING_OFF_PROVIDERS.includes(providerId)
}

function usesResponsesApi(llm) {
  if (llm.apiStyle === 'responses') return true
  if (!llm.responsesPattern || !llm.model) return false
  try {
    return new RegExp(llm.responsesPattern, 'i').test(llm.model)
  } catch {
    return false
  }
}

/**
 * OpenAI Responses API（方舟的 doubao-seed-evolving 走这个）。
 * 和 /chat/completions 的区别：输入是 input[] 不是 messages[]，
 * 输出是 output[] 数组（里面夹一条 reasoning，正文在 type=message 那条的 content[].text）。
 */
async function chatResponses({ llm, messages, jsonMode, signal, attempts = Infinity, onEvent }) {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n')
  const rest = messages.filter((m) => m.role !== 'system')

  const input = responsesInput(rest)

  // 推理型模型把「思考」和「正文」算在同一份 max_output_tokens 里。
  // 8000 常常光思考就吃光（表现为 status=incomplete、正文为空），所以这里给足；
  // 结构化输出（jsonMode）本来就长，再加一档。
  // 没填就不带 max_output_tokens，让服务端按模型上限给（用户 m41697）。
  const want = outLimit(llm)
  // want=0 → budget=0 → build() 不带这个字段（真·不限制）；填了才按原来的下限抬。
  const budget = want ? (jsonMode ? Math.max(want, 24000) : Math.max(want, 16000)) : 0

  const build = (maxOut) => {
    const body = { model: llm.model, input }
    // 不填额度就整段省掉，交给服务端（m41697）。
    if (maxOut) body.max_output_tokens = maxOut
    // 这个端点没有 response_format，JSON 只能靠提示词约束（prompt 里已经写死了）。
    if (system) body.instructions = system
    // 带语音时不带 json_object（与 chatOpenai 同一个理由：音频模型大多不支持）。
    if (jsonMode && !hasAudioClips(messages)) body.text = { format: { type: 'json_object' } }
    return body
  }

  const post = async (maxOut) => {
    return fetchRetry(
      endpoint(llm.baseUrl, '/responses'),
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${llm.apiKey || 'none'}`,
          ...biliHeaders(llm),
        },
        body: JSON.stringify(build(maxOut)),
      },
      {
        label: llm.label,
        signal,
        attempts,
        rpm: llm.rpmLimit,
        paceKey: llm.baseUrl,
        parse: (res) => readJson(res, llm.label),
        onWait: (info) =>
          emitRetry(onEvent, retryNotice(llm.label, info)),
      },
    )
  }

  const pick = (data) =>
    (data?.output || [])
      .filter((o) => o.type === 'message')
      .flatMap((o) => o.content || [])
      .filter((c) => c.type === 'output_text' && c.text)
      .map((c) => c.text)
      .join('')

  const truncated = (data) =>
    data?.status === 'incomplete' || data?.incomplete_details?.reason === 'max_output_tokens'

  let data = await post(budget)
  let text = pick(data)
  // 还是被思考吃光了，就把额度翻倍再问一次（上限 64000）
  if (!text && truncated(data) && budget > 0 && budget < 64000) {
    data = await post(Math.min(64000, budget * 2))
    text = pick(data)
  }

  // Responses API 的截断信号是 status:'incomplete'（incomplete_details.reason = max_output_tokens）。
  // 以前只在「空正文」时才管它；拿到半截 text 就直接当成功返回了（A2）。现在一律报 TRUNCATED。
  if (truncated(data)) {
    throw truncatedError(
      llm.label,
      text ? '' : '这条模型会先「思考」再回答，输出上限被思考用光了',
    )
  }
  if (!text) throw new Error(`${llm.label} 返回了空内容`)
  return { text, usage: data?.usage ?? null, raw: data }
}

async function chatOpenai({ llm, messages, jsonMode, signal, tools, toolChoice, retryAttempts = Infinity, onEvent }) {
  const body = {
    model: llm.model,
    messages: openaiImageMessages(messages),
    temperature: llm.fixedTemperature ?? llm.temperature ?? 0.8,
    stream: false,
  }
  // 输出额度：没填就**不带这个字段**，让服务端按模型自己的上限给
  // （用户 m41697「maxTokens能不能不设置限制」）。以前默认写死 8000，
  // 写整章正文/章纲会被拦腰截断，再被当成「坏 JSON」反复重写。
  const outMax = outLimit(llm)
  if (outMax) body.max_tokens = outMax
  // 原生工具：给了就走 function calling。
  // 和 jsonMode 互斥 —— 有的网关两个一起发会 400（response_format 要求纯 JSON，
  // tools 又允许它调工具，两边打架），所以有 tools 时不再设 response_format。
  // 带语音的请求不能再要 json_object：多数音频输入模型（gpt-4o-audio 等）不支持 response_format，
  // 两个一起发会直接 400。JSON 动作格式靠系统提示词约束，不靠这个字段。
  const hasAudioInput = hasAudioClips(messages)
  if (Array.isArray(tools) && tools.length) {
    body.tools = tools
    body.tool_choice = toolChoice || 'auto'
  } else if (jsonMode && !hasAudioInput) {
    body.response_format = { type: 'json_object' }
  }
  // 思考强度：按通道分派参数（core/reasoning.js）。默认档什么都不塞，
  // 所以老配置与没设过的通道行为完全不变。
  Object.assign(body, reasoningBody(llm.providerId, effortOf(llm), llm.model))

  const data = await fetchRetry(
    endpoint(llm.baseUrl, '/chat/completions'),
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${llm.apiKey || 'none'}`,
        ...biliHeaders(llm),
      },
      body: JSON.stringify(body),
    },
    {
      label: llm.label,
      signal,
      attempts: retryAttempts,
      rpm: llm.rpmLimit,
      paceKey: llm.baseUrl,
      parse: (res) => readJson(res, llm.label),
      onWait: (info) =>
        emitRetry(onEvent, retryNotice(llm.label, info)),
    }
  )

  const choice = data?.choices?.[0]
  const text = choice?.message?.content ?? ''
  // 原生工具调用：content 常常是空串（模型只回了 tool_calls），
  // 所以「有 tool_calls」必须排在「空内容就报错」前面判。
  const toolCalls = Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : []
  if (!text && !toolCalls.length) {
    // 推理型模型（kimi-k2.x / o 系列）会先吐 reasoning_content：
    // 输出上限太小的话「思考」就把额度吃光，content 直接是空的。
    if (choice?.finish_reason === 'length') {
      throw truncatedError(llm.label, '这条模型会先「思考」再回答，输出上限被思考用光了')
    }
    throw new Error(`${llm.label} 返回了空内容`)
  }
  // 2026-12-09（用户 m41633 截图：agent 连续三次「刚才那段不是合法 JSON」）：
  // 真正的原因不是它乱写，是**输出被 token 截断** —— JSON 写到一半就没了，
  // 解析当然失败。以前只在「内容为空」时才报截断，非空截断就这样一路被当成坏 JSON。
  if (choice?.finish_reason === 'length') {
    throw truncatedError(llm.label)
  }
  return { text, usage: data?.usage ?? null, raw: data, toolCalls }
}

async function chatAnthropic({ llm, messages, signal, maxTokens, attempts = Infinity, onEvent }) {
  const sys = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n')
  const rest = messages.filter((m) => m.role !== 'system')

  const data = await fetchRetry(
    endpoint(llm.baseUrl, '/messages'),
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': llm.apiKey,
        'anthropic-version': '2023-06-01',
        ...biliHeaders(llm),
      },
      body: JSON.stringify({
        model: llm.model,
        // Anthropic 的 max_tokens 是必填项，不能省 —— 不填额度时给一个够大的值（m41697）。
        max_tokens: maxTokens ?? 32000,
        temperature: llm.fixedTemperature ?? llm.temperature ?? 0.8,
        ...(sys ? { system: sys } : {}),
        messages: anthropicImageMessages(rest),
      }),
    },
    {
      label: llm.label,
      signal,
      attempts,
      rpm: llm.rpmLimit,
      paceKey: llm.baseUrl,
      parse: (res) => readJson(res, llm.label),
      onWait: (info) =>
        emitRetry(onEvent, retryNotice(llm.label, info)),
    }
  )
  const text = (data?.content ?? [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('')
  // Anthropic 的截断信号是 stop_reason:'max_tokens'（A2）：半截内容同样报 TRUNCATED。
  if (data?.stop_reason === 'max_tokens') {
    throw truncatedError(llm.label, text ? '' : '还没写出正文就撞到了输出长度上限')
  }
  if (!text) throw new Error(`${llm.label} 返回了空内容`)
  return { text, usage: data?.usage ?? null, raw: data }
}

/**
 * 流式调用：边收边回调，最后返回完整文本。
 * Anthropic 走非流式再一次性回调（够用，Claude 这里不是瓶颈）。
 */
export async function chatStream(args) {
  const meta = safeLlmMeta(args?.llm)
  const r = await chatStreamInner(args)
  recordUsage(meta, r, 'stream', args?.ctx)
  return r
}

async function chatStreamInner({ messages, llm: override, onDelta, signal, onEvent }) {
  const llm = pick(override)
  assertReady(llm)

  // 流式请求的 openai / anthropic 两个分支都在这里；attempts 透传 fetchRetry（Infinity = 无限重试）。
  const attemptStream = async (l, attempts) => {
    if (l.kind === 'anthropic') {
      const r = await chatAnthropic({ llm: l, messages, signal, maxTokens: outLimit(l) || undefined, attempts, onEvent })
      onDelta?.(r.text)
      return { text: r.text }
    }
    const res = await fetchRetry(
      endpoint(l.baseUrl, '/chat/completions'),
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${l.apiKey || 'none'}`,
          ...biliHeaders(l),
        },
        body: JSON.stringify({
          model: l.model,
          messages,
          temperature: l.fixedTemperature ?? l.temperature ?? 0.8,
          // 不设限时整段省掉（m41697），流式这条路和普通请求保持一致。
          ...(outLimit(l) ? { max_tokens: outLimit(l) } : {}),
          stream: true,
          ...reasoningBody(l.providerId, effortOf(l), l.model),
        }),
      },
      {
        label: l.label,
        signal,
        attempts,
        rpm: l.rpmLimit,
        paceKey: l.baseUrl,
        onWait: (info) =>
          emitRetry(onEvent, retryNotice(l.label, info)),
      }
    )
    return readSseText(res, l.label, onDelta)
  }

  // 多 Key 轮换：和 chatInner 同一套规则；单把 Key 也要先归一，避免尾随换行进 header。
  const attemptStreamKeys = (l, attempts) => {
    const kk = keysOf(l)
    if (kk.length > 1) {
      return withKeyRotation(kk, (k) => attemptStream({ ...l, apiKey: k }, attempts), { providerId: l.providerId || l.label })
    }
    return kk.length === 1 ? attemptStream({ ...l, apiKey: kk[0] }, attempts) : attemptStream(l, attempts)
  }

  if (isMagpieGroupLlm(llm)) {
    return runMagpieCandidates({
      llm,
      signal,
      onEvent,
      attempt: (candidate) => attemptStreamKeys(candidate, 1),
    })
  }

  const keys = keysOf(llm)
  if (keys.length <= 1) return attemptStreamKeys(llm, Infinity)

  // 多 Key：每把 Key 试 6 次以便 429/额度用尽能触发轮换；全失败后整体退避重来
  let round = 0
  for (;;) {
    if (signal?.aborted) throw cancelledError()
    try {
      return await attemptStreamKeys(llm, 6)
    } catch (e) {
      if (signal?.aborted || isCancelled(e)) throw signal?.aborted ? cancelledError() : e
      if (!isRetryableLlmError(e)) throw e
      const wait = Math.min(llmRetryMaxMs(), llmRetryBaseMs() * 2 ** Math.min(round++, 16))
      emitRetry(
        onEvent,
        `${llm.label} 请求失败（${String(e?.message || e).slice(0, 100)}），${Math.max(1, Math.round(wait / 1000))} 秒后重试`,
      )
      await waitWithSignal(wait, signal)
    }
  }
}

async function readSseText(res, label, onDelta) {
  const reader = res.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buf = ''
  let full = ''
  // 有些上游在最后一包/最后一组 chunk 里给 finish_reason:'length'（A2 统一截断信号）。
  let finishReason = ''

  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })

    const lines = buf.split('\n')
    buf = lines.pop() ?? ''
    for (const line of lines) {
      const s = line.trim()
      if (!s.startsWith('data:')) continue
      const payload = s.slice(5).trim()
      if (payload === '[DONE]') continue
      try {
        const j = JSON.parse(payload)
        const choice = j?.choices?.[0]
        if (choice?.finish_reason) finishReason = String(choice.finish_reason)
        const d = choice?.delta?.content
        if (d) {
          full += d
          onDelta?.(d)
        }
      } catch {
        /* 忽略半截包 */
      }
    }
  }

  if (finishReason === 'length') throw truncatedError(label)
  return { text: full }
}

/**
 * 把一次实测结果归成「界面上一句话能讲清」的档位。
 *
 * 为什么要分档而不是只给成功/失败：429 有三种完全不同的处理 ——
 * 额度没了要充值、限速等一分钟、模型没开通要去控制台开通。
 * 只显示「失败」的话，用户只能拿着 JSON 干瞪眼。
 */
function probeVerdict({ ok, httpCode, raw, notConfigured }) {
  if (ok) return { status: 200, verdict: 'ok', note: '可用' }
  if (notConfigured) return { status: 0, verdict: 'config', note: '通道还没配好' }
  if (httpCode === 401 || httpCode === 403) {
    return { status: httpCode, verdict: 'auth', note: '密钥无效，或这个账号没开通这个模型' }
  }
  if (httpCode === 404) return { status: 404, verdict: 'model', note: '模型 ID 已下线，从实时清单里换一个' }
  if (httpCode === 429) {
    return isQuotaError(raw)
      ? { status: 429, verdict: 'quota', note: '额度用完了（不是限速，重试没用）' }
      : { status: 429, verdict: 'rate', note: '请求太密被限速，等一分钟再试' }
  }
  if (!httpCode) return { status: 0, verdict: 'network', note: '连不上服务器（网络 / 代理 / 域名）' }
  return { status: httpCode, verdict: 'http', note: `服务商返回 ${httpCode}` }
}

/**
 * 连通性测试。
 *
 * 光是「通了 / 失败」不够排障：429 到底是没额度还是被限速、失败花了几秒、
 * 什么时候测的 —— 这些不给出来，用户只能猜。所以这里返回一份结构化报告，
 * 并且**失败也返回报告**（不抛），界面统一按 status 展示。
 *
 * 副作用说明：这里真的发一次最小请求（"只回复两个字：正常"），会花极少量 token。
 * 只想零费用探活的话用 models:probeLive（只打 /models，不花 token）。
 */
export async function testLlm(override) {
  const llm = pick(override)
  const t0 = Date.now()
  const checkedAt = new Date().toISOString()
  const base = {
    providerId: llm.providerId ?? '',
    label: llm.label ?? '',
    model: llm.model ?? '',
    checkedAt,
  }
  const done = (extra) => ({ ...base, latencyMs: Date.now() - t0, ...extra })

  let notConfigured = false
  try {
    assertReady(llm)
  } catch (e) {
    // 没填 Key / 没填 Base URL 这种不是「通道挂了」，是还没配
    notConfigured = true
    const v = probeVerdict({ ok: false, httpCode: 0, raw: String(e?.message || e), notConfigured })
    return done({ ok: false, ...v, error: friendly(e), raw: String(e?.message || e).slice(0, 300) })
  }

  try {
    const r = await chat({ messages: [{ role: 'user', content: '只回复两个字：正常' }], llm })
    return done({
      ok: true,
      ...probeVerdict({ ok: true }),
      httpCode: 200,
      reply: String(r.text ?? '').trim().slice(0, 60),
    })
  } catch (e) {
    const raw = String(e?.message || e)
    // http.js 抛的错带 status；直接填 JSON 解析失败这类没有，留给 probeVerdict 归到 0
    const httpCode = Number(e?.status) || 0
    const v = probeVerdict({ ok: false, httpCode, raw })
    return done({ ok: false, ...v, error: friendly(e), raw: raw.slice(0, 300) })
  }
}

/** 列出所有 provider 及其就绪状态（给设置界面用）。 */
export function listLlmStatus() {
  const cfg = loadConfig()
  const active = cfg.llm.active
  return Object.entries(cfg.llm.providers).map(([id, p]) => ({
    id,
    label: p.label,
    baseUrl: p.baseUrl,
    model: p.model,
    models: p.models ?? [],
    // 当前选中的这个模型会不会先写推理（界面上要标出来，这是选模型的重要依据）
    thinking: isThinkingModel(p.model),
    // 这一家的模型清单里哪些是思考型，界面按名字标
    thinkingModels: (p.models ?? []).filter((mm) => isThinkingModel(mm)),
    note: p.note ?? '',
    docs: p.docs ?? '',
    needsKey: p.needsKey !== false,
    hasKey: keysOf(p).length > 0,
    ready: Boolean(p.baseUrl) && (p.needsKey === false || keysOf(p).length > 0) && Boolean(p.model),
    active: id === active,
    maskedKey: keysOf(p)[0] ? mask(keysOf(p)[0]) : '',
  }))
}

function mask(k) {
  const s = String(k)
  if (s.length <= 10) return '••••'
  return `${s.slice(0, 5)}••••${s.slice(-4)}`
}
