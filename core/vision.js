/**
 * 视觉通道 —— 把图片 + 文字一起送给支持视觉的模型。
 *
 * 为什么单独一个模块而不是改 chat()：
 *   chat() 被十几个地方调用（写剧本、拆大纲、配音…），全都只发纯文本。
 *   给它加图片参数会让每个调用点都要考虑「这家支持不支持图」。
 *   视觉调用是**新能力**，单开一条路最干净：只有剪辑决策这条链用它。
 *
 * 协议差异（三家都得照顾，否则接一家挂一家）：
 *   OpenAI 兼容：content: [{type:'text'}, {type:'image_url', image_url:{url}}]
 *   Anthropic：  content: [{type:'text'}, {type:'image', source:{type:'base64', media_type, data}}]
 *   Gemini：     走它自己的 generateContent 接口（也兼容 OpenAI 兼容口，优先用兼容口）
 *
 * 图片统一转成 base64 data URL —— 本地文件路径各家云端都读不到。
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { loadConfig } from './store.js'
import * as wb from './workbuddy.js'
import { accountChat } from './account-channels.js'
import { looksVision as clineLooksVision } from './cline.js'
import { friendly } from './errors.js'
import { reasoningBody, effortOf } from './reasoning.js'
import { keysOf, withKeyRotation } from './multi-key.js'

/** 单张图最大字节数：超过就不传了，避免一次请求几百 MB 直接被拒。 */
const MAX_IMAGE_BYTES = 12 * 1024 * 1024

/** 把这些扩展名按图片处理。 */
const IMAGE_EXT = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp']

/** 本地 Ollama（走原生 /api/chat，协议和云端不一样）。 */
function isLocalOllama(p) {
  if (p.kind === 'ollama') return true
  const b = String(p.baseUrl || '')
  return /[:/]11434\b/.test(b) || (/localhost|127\.0\.0\.1/.test(b) && /ollama/i.test(b))
}

function mimeOf(file) {
  const e = path.extname(String(file || '')).toLowerCase()
  if (e === '.png') return 'image/png'
  if (e === '.webp') return 'image/webp'
  if (e === '.gif') return 'image/gif'
  if (e === '.bmp') return 'image/bmp'
  return 'image/jpeg'
}

/** 本地图片 → data URL。 */
export async function toDataUrl(file) {
  const st = await fs.stat(file).catch(() => null)
  if (!st || !st.isFile()) throw new Error(`图片不存在：${file}`)
  if (st.size > MAX_IMAGE_BYTES) {
    throw new Error(`图片太大（${(st.size / 1024 / 1024).toFixed(1)}MB），压缩后再传：${file}`)
  }
  const buf = await fs.readFile(file)
  return `data:${mimeOf(file)};base64,${buf.toString('base64')}`
}

/**
 * 这一家支不支持「看图」。
 *
 * 判断依据是**模型名 + 通道特性**，不是猜：
 *   - 名字里带 vl / vision / 4v / -v / multimodal 的一律当支持
 *   - 已知的视觉模型清单直接列出来（比正则可靠）
 */
const KNOWN_VISION = [
  // 国内
  'glm-4v', 'glm-4.1v', 'glm-5v', 'glm-4v-plus', 'glm-4v-flash',
  // Ollama 的命名没有连字符（qwen2.5vl:3b），两种都要认
  'qwen2.5vl', 'qwen3vl', 'qwen-vl', 'qwen2-vl', 'qwen2.5-vl', 'qwen3-vl', 'qwen-vl-max', 'qwen-vl-plus',
  'doubao-vision', 'doubao-1-5-vision', 'doubao-seed-1-6-vision',
  // 实测能看图（2026-11-05 发三帧拼图，它准确描述了「车从无到驶入近景再驶远」）。
  // 名字里没有 vl 特征，必须显式列出来，否则会被当成纯文本模型。
  'doubao-seed-evolving',
  // 海外
  'gpt-4o', 'gpt-4.1', 'gpt-5', 'o3', 'o4-mini',
  'claude-opus', 'claude-sonnet', 'claude-haiku', 'claude-3',
  'gemini-1.5', 'gemini-2', 'gemini-2.5',
  'nemotron-3.5-super-vl', 'llama-3.2-vision', 'llava', 'moondream',

  // ---- 2026-11-12 新增四家（用户「全都接入」）----
  // xAI：官方目录里 grok-4.x / grok-4.20 / grok-build 的模态都是 text+image，
  // 名字里没有 vl 字样，必须按前缀显式认。
  'grok-4', 'grok-build',
  // 百度的 ERNIE-VL 系（ernie-4.5-vl-28b-a3b / ernie-4.5-turbo-vl）
  'ernie-4.5-vl', 'ernie-4.5-turbo-vl', 'ernie-vl',
  // 腾讯混元的视觉理解系（图 / 视频），以及 hy4 自带图片理解
  'hunyuan-vision', 'hunyuan-t1-vision', 'hunyuan-turbos-vision',
  // hy4 / hy4-preview 的「能力支持」里明确带图片理解（hy3 没有，别一起加）
  'hy4',
  // 七牛是聚合平台，转售的 Gemini / GPT / Claude / 千问 VL 已经在上面各条里覆盖了，
  // 这里不用再加 —— 加了也会因为前缀相同而命中同一条。
]

const WB_REGION_OF = { 'workbuddy-acct': 'cn', 'workbuddy-global-acct': 'global' }

/**
 * 账号型通道的视觉模型登记表（2026-11-07 拉取，不是猜的）。
 *
 * TRAE：官方模型清单接口 batch_get_detail_param 里每个模型自带 display_config.multimodal，
 *       我们清单 35 个中 23 个为 true —— 直接照抄，不烧额度实测。
 * Raccoon：没有清单接口。Our Free Model 的 channel pack 里 6 个全标 supportsImage；
 *       其中 sn-deepseek-v4-1-flash / sn-glm-5-3-flash 远端 tag 没标 vision，
 *       是 OFM 自己实测「5/5 读对随机数字」才补进去的。
 * 上游能力会变，过期就重测并改这两张表。
 *
 * 实测备注（2026-11-07）：TRAE 的图片走 OpenAI 形状 {type:image_url,image_url:{url}} 能认，
 * 但**短边小于 14px 会被上游拒**（Image dimensions are too small）；分镜图都够大，不用管。
 */
const TRAE_VISION = new Set([
  'Doubao-Seed-Code',
  'Doubao-Seed-2.0-Code',
  'glm-5v-turbo',
  'kimi-k2.6',
  'kimi-k2.5',
  'qwen-3.6-plus',
  'qwen-3.5',
  'Doubao-Seed-2.1-Turbo',
  'Doubao-Seed-2.1-Pro',
  'Doubao-Seed-Evolving',
  'glm-5.3-flash',
  'glm-5.3-flashx',
  'deepseek-v4.1-flash',
  'kimi-k3.1-pro',
  'kimi-k3',
  'mimo-v2.6-flash',
  'mimo-v2.6-pro',
  'minimax-m3.1-flash',
  'minimax-m3',
  'step-5-preview',
  'qwen3.8-flash',
  'qwen3.8-max',
  'multimodal_image_kimi-k2.5',
])

const RACCOON_VISION = new Set([
  'sn-sensenova-6-8-flash',
  'sn-sensenova-6-8-flash-lite',
  'sn-glm-5-3',
  'sn-kimi-k3',
  'sn-glm-5-3-flash',
  'sn-deepseek-v4-1-flash',
])

/**
 * magpie 网关（2026-11-21 新增）：哪些能看图，按它 /v1/models 里的
 * `modalities.input` 是否含 "image" 实测登记 —— 名字猜不出来
 * （group/ds4.1f 这种路由组反而都能看图，nvidia/... 有的能有的不能），只能查表。
 * 刷新清单后如果接口新增了模型，把它加进这张表即可。
 */
const MAGPIE_VISION = new Set([
  'group/ds4.1f', 'group/hy', 'group/kimi3.1p',
  'nvidia/google/gemma-4-31b-it', 'nvidia/meta/muse-glimmer-30b',
  'nvidia/minimaxai/minimax-m3.1-flash', 'nvidia/moonshotai/kimi-k3.1-pro',
  'nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b', 'nvidia/stepfun-ai/step-5-preview',
  'nvidia/z-ai/glm-5.3-flash', 'nvidia/google/gemma-3-12b-it', 'nvidia/google/gemma-3-4b-it',
  'nvidia/nvidia/cosmos-reason2-8b',
  'nvidia/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
  'google/gemma-4-31b-it', 'google/gemma-4-26b-a4b-it',
  'tencent-cloud/hy4-flash', 'tencent-cloud/hy4', 'tencent-cloud/kimi-k3.1-pro',
  'tencent-cloud/deepseek/deepseek-flash', 'tencent-cloud/kimi-k3.1-pro-highspeed',
  'tencent-cloud/deepseek-v4.1-flash', 'tencent-cloud/deepseek-v4.1-flash-1017',
  'tencent-cloud/deepseek/deepseek-v4-flash-vision-exp',
  'tencent-cloud/minimax-m3.1-flash', 'tencent-cloud/kimi-k3',
  'tencent-cloud/glm-5.3-flashx', 'tencent-cloud/glm-5.3-flash',
  'openrouter/inclusionai/ling-3.2-flash:free', 'openrouter/particle-ai/particle-1:free',
  'openrouter/nvidia/nemotron-3.5-super-vl:free',
  'openrouter/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  'openrouter/google/gemma-4-26b-a4b-it:free', 'openrouter/google/gemma-4-31b-it:free',
  'openrouter/google/lyria-3-pro-preview', 'openrouter/google/lyria-3-clip-preview',
  'workbuddy/hy4flash-free', 'workbuddy/deepseek-v4.1-flash',
  'workbuddy-ai/hy4flash-free', 'workbuddy-ai/deepseek-v4.1-flash-sg', 'workbuddy-ai/gpt-6.2-astra',
  'qoder-cn/dfmodel', 'monkeycode/monkeycode-basic-deepseek-flash',
  'monkeycodeintl/monkeycode-basic-deepseek-flash',
  'trae-cn/deepseek-v4.1-flash-max', 'trae-global/gpt-6.2-astra-max',
  'opencode-zen-free/step-5-preview-free', 'opencode-zen-free/space-bunny-free',
  'opencode-zen-free/longcat-2.5-preview-free',
  'opencode-zen-free/muse-spark-1.3-contributor-free',
  'opencode-zen-free/mimo-v2.6-flash-free', 'opencode-zen-free/deepseek-v4.1-flash-free',
  'opencode-zen-free/longcat-2.5-free', 'opencode-zen-free/nemotron-3.5-super-vl-free',
  'opencode-zen-free/hy4-flash-free', 'minimax-code/MiniMax-M3.1-Flash',
  'alysis/deepseek-flash', 'alysis/claude-haiku-5-5',
  'capy/particle/particle-1', 'capy/deepseek/deepseek-v4.1-flash-ads',
  'capy/zai/glm-5.3-flash-ads', 'loomy/deepseek-v4-flash-1017',
  'raccoon/sn-sensenova-6-8-flash-lite', 'raccoon/sn-sensenova-6-8-flash',
  'raccoon/sn-deepseek-v4-1-flash-1017',
])

const ACCT_VISION = { 'trae-acct': TRAE_VISION, 'raccoon-acct': RACCOON_VISION }

export function supportsVision(providerId, model, cfg) {
  const c = cfg || loadConfig()
  const p = c.llm?.providers?.[providerId]
  if (!p) return false
  // WorkBuddy 两版：能不能看图以上游清单为准（名字猜不出来，gpt-6 系列也未必都能看）
  const wbRegion = WB_REGION_OF[providerId]
  if (wbRegion) {
    const hit = (wb.WB_MODELS[wbRegion] || []).find((x) => x.id === model)
    return Boolean(hit?.img)
  }
  // Cline：上游 /models 不给能力字段，按模型家族名判断（gemini / gpt-* / claude / *vl* / gemma-4 …）
  if (providerId === 'cline-acct') return clineLooksVision(String(model || p.model || ''))
  // magpie：按 /v1/models 的 modalities.input 实测登记表判定。
  // 但**路由组（group/*）一律放行**：组是用户在网关里自己建的，网关按顺序挑一个模型，
  // 组里通常是多模态；拿一份写死的表去挡，等于他新建的路由永远选不到（2026-11-21 报过）。
  // 万一挑中的模型不能看图，会在调用时回一句明确的错，那也比他根本选不到强。
  if (providerId === 'magpie') {
    const id = String(model || p.model || '')
    if (id.startsWith('group/')) return true
    return MAGPIE_VISION.has(id)
  }
  // TRAE / Raccoon：按上面的登记表判定（名字猜不出来，只能查表）
  const acctSet = ACCT_VISION[providerId]
  if (acctSet) return acctSet.has(String(model || p.model || ''))
  // 通道上显式标了 vision 就用它（兼容以后手填的自定义通道）
  if (p.vision === true) return true
  if (p.vision === false) return false
  const m = String(model || p.model || '').toLowerCase()
  if (!m) return false
  return KNOWN_VISION.some((k) => m.includes(k))
}

/** 组装 OpenAI 兼容的多模态消息。 */
function openaiMessages(messages) {
  return messages.map((msg) => {
    if (msg.role !== 'user' || !msg.images?.length) {
      return { role: msg.role, content: String(msg.content ?? '') }
    }
    const parts = [{ type: 'text', text: String(msg.content ?? '') }]
    for (const url of msg.images) parts.push({ type: 'image_url', image_url: { url } })
    return { role: 'user', content: parts }
  })
}

/** 组装 Anthropic 的多模态消息。 */
function anthropicMessages(messages) {
  return messages.map((msg) => {
    if (msg.role !== 'user' || !msg.images?.length) {
      return { role: msg.role === 'system' ? 'user' : msg.role, content: String(msg.content ?? '') }
    }
    const parts = []
    for (const url of msg.images) {
      // data:image/jpeg;base64,xxxx → { media_type, data }
      const m = /^data:(image\/[a-z+]+);base64,(.*)$/i.exec(url)
      if (!m) continue
      parts.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } })
    }
    parts.push({ type: 'text', text: String(msg.content ?? '') })
    return { role: 'user', content: parts }
  })
}

/**
 * 跑一次视觉对话。
 *
 * @param {object} o
 * @param {{providerId, model}} o.llm 用哪个通道的哪家
 * @param {Array<{role, content, images?: string[]}>} o.messages images 是本地文件路径
 * @returns {Promise<{text, model, usage}>}
 */
export async function visionChat({ providerId, model, messages, maxTokens = 4000, signal, reasoningEffort = '' }) {
  const cfg = loadConfig()
  // 2026-12-06 审计：没传 providerId 时原来报「没有这个通道：undefined」，
  // 界面上会出现 undefined 这种字眼，用户看不懂。
  if (!providerId) throw new Error('还没有选「看图」用哪个模型通道。到「设置 → 模型通道」里选一个能看图的（GLM-4V / Qwen-VL / 豆包 vision / GPT-4o / Claude / Gemini）。')
  const p = cfg.llm?.providers?.[providerId]
  if (!p) throw new Error(`没有这个通道：${providerId}`)
  const m = model || p.model
  if (!m) throw new Error(`通道 ${providerId} 没选模型`)
  if (!keysOf(p).length && p.kind !== 'account' && p.needsKey !== false) {
    throw new Error(`通道 ${providerId} 还没配 key`)
  }
  if (!supportsVision(providerId, m, cfg)) {
    throw new Error(`模型 ${m} 不是视觉模型。选一个能看图的：GLM-4V / Qwen-VL / 豆包 vision / GPT-4o / Claude / Gemini / nemotron-vl`)
  }

  // 先把所有本地图片转成 data URL
  const msgs = []
  for (const msg of messages) {
    if (msg.images?.length) {
      const urls = []
      for (const f of msg.images) urls.push(await toDataUrl(f))
      msgs.push({ ...msg, images: urls })
    } else {
      msgs.push({ ...msg })
    }
  }

  const base = String(p.baseUrl || '').replace(/\/+$/, '')

  // ---- WorkBuddy 两版：走账号池（多号轮换），图片按 OpenAI 多模态数组传，
  //      上游接受这种形状（实测 deepseek-v4.1-flash-sg 能认出图片内容）。
  const wbRegion = WB_REGION_OF[providerId]
  if (wbRegion) {
    const accts = wb.accountsOf(wbRegion)
    if (!accts.length) throw new Error(`${p.label} 还没登录`)
    let lastErr = ''
    for (const a of accts) {
      try {
        const r = await wb.chat({
          account: a,
          region: wbRegion,
          model: m,
          messages: openaiMessages(msgs),
          maxTokens,
          signal,
        })
        return { text: r.text, model: r.model || m, usage: r.raw?.usage ?? null }
      } catch (e) {
        lastErr = String(e?.message || e)
        if (e?.modelBlocked) throw e
      }
    }
    throw new Error(lastErr || `${p.label} 所有账号都失败了`)
  }

  // ---- TRAE / Raccoon：走账号池（多号轮换 + 额度冷却），图片按 OpenAI 多模态数组传。
  //      callOnce 已支持数组内容透传，这里直接复用 accountChat。
  if (ACCT_VISION[providerId] || providerId === 'cline-acct') {
    const chatId = String(p.accountChannel || providerId.replace(/-acct$/, ''))
    const r = await accountChat({
      id: chatId,
      model: m,
      messages: openaiMessages(msgs),
      maxTokens,
      signal,
    })
    return { text: r.text, model: r.model || m, usage: r.usage ?? null }
  }

  // ---- Ollama 走原生 /api/chat：它的 images 字段要**纯 base64**，
  //      不吃 data:image/... 前缀（实测报 illegal base64）。而且只有原生口能设 num_ctx，
  //      不设会按模型元数据开满 KV —— 3B 的 131072 直接吃爆内存。
  if (isLocalOllama(p)) {
    const body = {
      model: m,
      messages: msgs.map((x) => ({
        role: x.role,
        content: String(x.content ?? ''),
        // 去掉 data:...;base64, 前缀
        ...(x.images?.length ? { images: x.images.map((u) => String(u).replace(/^data:[^;]+;base64,/, '')) } : {}),
      })),
      stream: false,
      // 视觉模型要额外显存放编码器，上下文给 4096 够用又不撑爆
      options: { num_ctx: 4096, num_predict: maxTokens },
    }
    const r = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: sig,
    })
    if (!r.ok) {
      const t = await r.text().catch(() => '')
      throw new Error(`${p.label} 返回 ${r.status}：${t.slice(0, 300)}`)
    }
    const j = await r.json()
    return { text: String(j?.message?.content ?? ''), model: j?.model || m, usage: null }
  }

  const timeout = AbortSignal.timeout(180000)
  const sig = signal ? AbortSignal.any([signal, timeout]) : timeout

  // 多 Key 轮换：Anthropic 走 x-api-key、OpenAI 兼容走 Authorization，两处都拿单把 key。
  const tryKeys = (fn) => {
    const keys = keysOf(p)
    if (!keys.length) return fn(p)
    return withKeyRotation(keys, (key) => fn({ ...p, apiKey: key }), { providerId })
  }

  if (p.kind === 'anthropic') {
    const sys = msgs.filter((x) => x.role === 'system').map((x) => String(x.content ?? '')).join('\n\n')
    const body = {
      model: m,
      max_tokens: maxTokens,
      messages: anthropicMessages(msgs.filter((x) => x.role !== 'system')),
      ...(sys ? { system: sys } : {}),
    }
    return tryKeys(async (pp) => {
      const r = await fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': pp.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
        signal: sig,
      })
      if (!r.ok) {
        const t = await r.text().catch(() => '')
        throw new Error(`${pp.label} 返回 ${r.status}：${t.slice(0, 300)}`)
      }
      const j = await r.json()
      const text = (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('')
      return { text, model: m, usage: j.usage || null }
    })
  }

  // 其余都走 OpenAI 兼容的 /chat/completions（Gemini 也支持这个兼容口，
  // 方舟 / 百炼 / 智谱同理）。用兼容口的好处是**一处实现覆盖全部**。
  const body = {
    model: m,
    messages: openaiMessages(msgs),
    temperature: p.fixedTemperature ?? cfg.llm.temperature ?? 0.4,
    max_tokens: maxTokens,
    stream: false,
    // 剪辑通道也有思考强度：看画面这一趟同样吃 reasoning_effort。
    // 不传就用这家配置里的档位（reasoningEffort 优先于老开关 thinkingOff）。
    ...reasoningBody(providerId, reasoningEffort || effortOf(p), model),
  }
  return tryKeys(async (pp) => {
    const r = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${pp.apiKey || 'none'}` },
      body: JSON.stringify(body),
      signal: sig,
    })
    if (!r.ok) {
      const t = await r.text().catch(() => '')
      throw new Error(`${pp.label} 返回 ${r.status}：${t.slice(0, 300)}`)
    }
    const j = await r.json()
    const text = j?.choices?.[0]?.message?.content ?? ''
    return { text: String(text), model: j?.model || m, usage: j?.usage || null }
  })
}

/** 列出现在配置里能看图的所有通道（给设置页和剪辑通道用）。 */
export function listVisionProviders() {
  const cfg = loadConfig()
  const out = []
  for (const [id, p] of Object.entries(cfg.llm?.providers ?? {})) {
    // 本机网关（magpie）：清单要**实时**的。配置里那份是兜底静态表，
    // 用户新加的路由组（group/*）只会出现在 /v1/models 里 —— 只读 p.models
    // 就会出现「我新建的路由在剪辑通道里选不到」（2026-11-21 用户报过）。
    const live = cfg.modelLive?.[`llm:${id}`]
    const source = live?.ok && Array.isArray(live.ids) && live.ids.length ? live.ids : (p.models ?? [])
    const models = source.filter((m) => supportsVision(id, m, cfg))
    if (!models.length) continue
    out.push({
      providerId: id,
      label: p.label,
      ready: keysOf(p).length > 0 || p.kind === 'account' || p.needsKey === false,
      models,
      labels: live?.labels || null,
      model: p.model,
    })
  }
  return out
}

export { friendly }
