/**
 * 自定义供应商 —— 用户自己填「名字 / Key / Base URL / 协议 / 模型」加进来的通道。
 *
 * 设计取舍（2026-11-22）：
 *   不另建一张「自定义表」，而是把条目**直接写进对应通道的 providers 里**
 *   （`config.llm.providers` / `config.image.providers` / `config.video.providers` /
 *   `config.tts.providers`）。原因是这几个列表本来就是遍历配置生成的：
 *     · listLlmStatus()       → cfg.llm.providers
 *     · listImageProviders()  → cfg.image.providers
 *     · listVideoProviders()  → cfg.video.providers
 *     · listTtsProviders()    → cfg.tts.providers
 *     · listVisionProviders() → cfg.llm.providers（剪辑通道靠它）
 *   写进去就等于接上了，生成链路按 kind 分派，也不用再加一套分派逻辑。
 *   代价是：只能用**已经实现过的 kind**（协议表就是这些 kind 的白名单），
 *   想支持新协议得先在 core/image.js、core/video.js 那些地方写好分支。
 *
 * id 规则：`custom-` + 6 位随机串。前缀是删除时的护栏 ——
 *   只允许删自己加的，内置通道（deepseek / comfyui …）删了就是自断手脚。
 */

import { loadConfig, saveConfig, patchConfig } from './store.js'

/* ------------------------------------------------------------------ 协议表 */

/**
 * 每个通道能选哪些协议，以及这些协议对应的 `kind`。
 *
 * `keyless`：本地服务（Ollama）不需要 Key。
 * `advanced`：弹窗里「高级」那几栏要显示哪些可选项（异步任务的路径、时长档位）。
 */
export const CHANNEL_SPECS = {
  llm: {
    label: '文本模型',
    block: 'llm',
    modelKind: 'llm',
    protocols: [
      {
        id: 'openai',
        kind: 'openai',
        label: 'OpenAI 兼容（POST /chat/completions）',
        baseHint: 'https://api.example.com/v1',
        note: '最常见的协议：DeepSeek / 通义 / 火山 / 硅基流动 / 各种中转站都是它。地址一般带 /v1。',
      },
      {
        id: 'anthropic',
        kind: 'anthropic',
        label: 'Anthropic 兼容（POST /messages）',
        baseHint: 'https://api.anthropic.com/v1',
        note: 'Claude 官方或中转站。鉴权用 x-api-key，不走 Bearer。',
      },
      {
        id: 'ollama',
        kind: 'ollama',
        label: 'Ollama 本地（POST /api/chat）',
        baseHint: 'http://127.0.0.1:11434',
        keyless: true,
        note: '本机 Ollama，不需要 Key。',
      },
    ],
  },

  edit: {
    label: '剪辑通道（看图的模型）',
    block: 'llm',
    modelKind: 'llm',
    vision: true,
    // 剪辑通道用的就是文本通道那套请求，只是要求模型能看图。
    // 所以这里加出来的通道会同时出现在「文本模型」里 —— 本来就是同一家。
    protocols: [
      {
        id: 'openai',
        kind: 'openai',
        label: 'OpenAI 兼容（POST /chat/completions · 要看图）',
        baseHint: 'https://api.example.com/v1',
        note: '加完会同时出现在文本模型里（同一家通道，只是剪辑要求能看图）。',
      },
      {
        id: 'anthropic',
        kind: 'anthropic',
        label: 'Anthropic 兼容（POST /messages · 要看图）',
        baseHint: 'https://api.anthropic.com/v1',
        note: '加完会同时出现在文本模型里。',
      },
    ],
  },

  image: {
    label: '生图通道',
    block: 'image',
    modelKind: 'image',
    protocols: [
      {
        id: 'openai-images',
        kind: 'openai-images',
        label: 'OpenAI 兼容生图（POST /images/generations）',
        baseHint: 'https://api.example.com/v1',
        note: '返回 b64_json 或 url 都认。',
      },
      {
        id: 'async-image',
        kind: 'async-image',
        label: '异步任务式生图（提交 → 轮询）',
        baseHint: 'https://api.example.com',
        advanced: ['submitPath', 'statusPath', 'urlPath'],
        note: '提交拿 id，再轮询直到出图。路径不填就用默认值。',
      },
      {
        id: 'nvidia-image',
        kind: 'nvidia-image',
        label: 'NVIDIA NIM 风格（POST /genai/{模型}）',
        baseHint: 'https://ai.api.nvidia.com/v1',
        note: 'NVIDIA 那套 genai 接口，模型名直接拼在路径里。',
      },
      {
        id: 'agnes-image',
        kind: 'agnes-image',
        label: 'Agnes Image（POST /images/generations）',
        baseHint: 'https://api.agnes-ai.cn/v1',
        advanced: ['proxy'],
        note: 'Agnes Image 2.5 Flash：文生图 / 图生图 / 多图合成，1K–4K。国内版地址 https://api.agnes-ai.cn/v1；海外版 https://apihub.agnes-ai.com/v1（国内直连不通，要填代理，如 http://127.0.0.1:7897）。',
      },
    ],
  },

  video: {
    label: '视频通道',
    block: 'video',
    modelKind: 'video',
    protocols: [
      {
        id: 'async-video',
        kind: 'async-video',
        label: '异步任务式视频（提交 → 轮询）',
        baseHint: 'https://api.example.com/v1',
        advanced: ['submitPath', 'statusPath', 'urlPath', 'durations'],
        note: '提交拿 id，轮询到出片。路径与时长档位不填就用默认值。',
      },
    ],
  },

  tts: {
    label: '配音通道',
    block: 'tts',
    modelKind: 'tts',
    protocols: [
      {
        id: 'openai-speech',
        kind: 'openai-speech',
        label: 'OpenAI 兼容语音（POST /audio/speech）',
        baseHint: 'https://api.example.com/v1',
        note: '硅基流动 CosyVoice2 / 各家中转的 TTS 都是这个口。',
      },
    ],
  },

  /*
   * 检索模型（2026-12-03）：资料库语义检索用的向量通道。
   *
   * 跟其余五类不同，它**不是**按 kind 分派的生成链路，而是 main.js 的
   * retrievalCfg() 直接读 `config.retrieval.providers[providerId]`。
   * 所以 block 写 'retrieval'，当前在用存的是 `retrieval.providerId`
   * （跟剪辑通道一个规矩），不是 `retrieval.active`。
   */
  retrieval: {
    label: '检索模型',
    block: 'retrieval',
    modelKind: 'embedding',
    protocols: [
      {
        id: 'openai-embeddings',
        kind: 'openai-embeddings',
        label: 'OpenAI 兼容向量（POST /embeddings）',
        baseHint: 'https://api.siliconflow.cn/v1',
        note: '硅基流动 / OpenAI / 火山 / 各种中转站都是这个形状。地址一般带 /v1。',
      },
      {
        id: 'ollama-embeddings',
        kind: 'openai-embeddings',
        label: 'Ollama 本地（POST /v1/embeddings）',
        baseHint: 'http://127.0.0.1:11434/v1',
        keyless: true,
        note: '本机 Ollama，不需要 Key。模型名填 bge-m3 之类已经 pull 过的。',
      },
    ],
  },
}

/* ------------------------------------------------------------------ 工具 */

/** 给界面用的协议表（不含内部实现细节，只有需要渲染的字段）。 */
export function specs() {
  return Object.entries(CHANNEL_SPECS).map(([channel, s]) => ({
    channel,
    label: s.label,
    block: s.block,
    modelKind: s.modelKind,
    vision: Boolean(s.vision),
    protocols: s.protocols.map((p) => ({
      id: p.id,
      kind: p.kind,
      label: p.label,
      baseHint: p.baseHint || '',
      note: p.note || '',
      keyless: Boolean(p.keyless),
      advanced: p.advanced || [],
    })),
  }))
}

function normalizeModels(models) {
  const arr = Array.isArray(models)
    ? models
    : String(models || '').split(/[\n,;]/)
  const out = []
  for (const raw of arr) {
    const m = String(raw || '').trim()
    if (!m || out.includes(m)) continue
    out.push(m)
  }
  return out
}

function newId(label) {
  const seed = `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  let h = 0
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0
  const tail = Math.random().toString(36).slice(2, 6)
  return `custom-${(h % 0xffffff).toString(16).padStart(5, '0')}${tail}`
}

/* ------------------------------------------------------------------ 增 / 删 */

/**
 * 这几个通道的「当前在用」存在 `<block>.providerId`，其余存 `<block>.active`。
 * 剪辑通道是历史原因（它跟文本共用 providers 表），检索通道是 2026-12-03 新加的。
 */
const USES_PROVIDER_ID = new Set(['edit', 'retrieval'])

/**
 * 加一个自定义通道。写完立刻就能在对应通道的服务商下拉里选到（列表都是读配置的）。
 *
 * @param {object} p
 * @param {'llm'|'edit'|'image'|'video'|'tts'|'retrieval'} p.channel
 * @param {string} p.label      显示名，如「我的中转站」
 * @param {string} p.baseUrl    API 地址
 * @param {string} p.apiKey     Key（本地服务可空）
 * @param {string} p.protocol   协议 id，见 CHANNEL_SPECS
 * @param {string[]|string} p.models 模型 id 清单（数组或换行/逗号分隔）
 * @param {object} [p.advanced] 异步路径、时长档位等
 */
export function addProvider(p = {}) {
  const channel = String(p.channel || '')
  const s = CHANNEL_SPECS[channel]
  if (!s) throw new Error(`没有这个通道：${channel || '(空)'}`)

  const proto = s.protocols.find((x) => x.id === p.protocol || x.kind === p.protocol)
  if (!proto) throw new Error('先选一个 API 协议')

  const label = String(p.label || '').trim()
  if (!label) throw new Error('给它起个名字，下拉里才认得出来')

  const baseUrl = String(p.baseUrl || '').trim().replace(/\/+$/, '')
  if (!baseUrl && !proto.keyless) throw new Error('填一下 API 地址（Base URL）')
  if (baseUrl && !/^https?:\/\//i.test(baseUrl)) throw new Error('API 地址要以 http:// 或 https:// 开头')

  const apiKey = String(p.apiKey || '').trim()
  if (!apiKey && !proto.keyless) throw new Error('填一下 API Key')

  const models = normalizeModels(p.models)
  if (!models.length) throw new Error('至少填一个模型 id（点「自动获取」也行）')

  const id = newId(label)
  const entry = {
    custom: true,
    label,
    baseUrl,
    apiKey,
    kind: proto.kind,
    needsKey: !proto.keyless,
    model: models[0],
    models,
    note: '自己添加的通道',
    docs: '',
  }

  // 剪辑通道：走 llm 那张表，但要求能看图（supportsVision 认 p.vision===true）
  if (channel === 'edit' || (channel === 'llm' && p.vision === true)) entry.vision = true

  // 异步协议的可选路径 / 时长档位
  const adv = p.advanced && typeof p.advanced === 'object' ? p.advanced : {}
  for (const k of proto.advanced || []) {
    if (k === 'durations') {
      const ds = normalizeModels(adv.durations).map(Number).filter((n) => Number.isFinite(n) && n > 0)
      if (ds.length) entry.durations = ds
      continue
    }
    const v = String(adv[k] || '').trim()
    if (v) entry[k] = v
  }

  patchConfig({ [s.block]: { providers: { [id]: entry } } })
  // 「设成当前在用」这几个通道不一样：edit 与 retrieval 存的是 <block>.providerId，
  // 其余四类是 <block>.active。界面照返回的 activeBlock/activeKey 来 patch，别猜。
  const usesProviderId = USES_PROVIDER_ID.has(channel)
  return {
    ok: true,
    id,
    channel,
    block: s.block,
    activeBlock: s.block,
    activeKey: usesProviderId ? 'providerId' : 'active',
    entry,
  }
}

/** 删掉自己加的通道。内置通道一律拒绝（删了就是自断手脚）。 */
export function removeProvider(channel, id) {
  const s = CHANNEL_SPECS[channel]
  if (!s) throw new Error(`没有这个通道：${channel}`)
  const pid = String(id || '')
  if (!pid.startsWith('custom-')) throw new Error('只能删自己添加的通道')

  const cfg = loadConfig()
  const block = cfg[s.block]
  if (!block?.providers?.[pid]) throw new Error('这个通道已经不在了')
  delete block.providers[pid]

  // 删掉的正好是当前在用的那家 → 换回剩下的第一家，别让 active 指向空气
  if (USES_PROVIDER_ID.has(channel)) {
    if (block.providerId === pid) block.providerId = Object.keys(block.providers)[0] || ''
  } else if (block.active === pid) {
    block.active = Object.keys(block.providers)[0] || block.active
  }
  // 剪辑通道跟文本通道共用一份 providers：删掉的那个可能正被剪辑用着
  if (s.block === 'llm' && cfg.edit && cfg.edit.providerId === pid) {
    cfg.edit.providerId = ''
    cfg.edit.model = ''
  }
  saveConfig(cfg)
  return { ok: true, active: block.active }
}