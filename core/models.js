/**
 * 模型清单 —— 每家通道可选哪些模型。
 *
 * 三份数据来源：
 *   1. 文本模型：直接用 LLM_PROVIDERS[id].models（那边一处维护）
 *   2. 生图 / 视频 / 音频：本文件里的 BUILTIN（已联网核对过的真实 id）
 *   3. 实时刷新：带 key 的通道点「刷新模型清单」会去拉官方 /models，拿到就以实时为准
 *
 * 这里的 id 都是**实测能提交/能出图**的，别凭印象加。
 * 拿不准的新型号宁可不列——下拉里填错比少几个选项更浪费时间。
 */

import fs from 'node:fs'
import path from 'node:path'
import { LLM_PROVIDERS } from './llm-providers.js'
import { magpieChatModels, magpieImageModels, magpieRoutes, MAGPIE_VIDEO_MODELS } from './magpie.js'
import { loadConfig } from './store.js'
import { resolve as resolveLocal } from './local-paths.js'
import { keysOf } from './multi-key.js'

// ------------------------------------------------------------ 非生图模型名单
/**
 * 生图清单要挡掉的模型 —— 视频 / 音频 / 插值这类**不是拿来出图**的。
 *
 * 为什么要有这张表：ComfyUI 的 diffusion_models/ 是混放的，Wan、LTX、HunyuanVideo
 * 跟 FLUX / Qwen-Image 躺在同一个目录；GGUF 加载器还会把这些别名一起吐出来。
 * 只按加载器读，视频模型必然混进生图下拉。
 *
 * 2026-11-11 用户报告「生图通道里怎么会有 ltx2.3」：根因是旧正则只写了 ltxv
 * （LTX-Video 的旧命名），新文件名是 ltx-2.3，没挡住。
 *
 * 判定：小写文件名**包含**任一条即算非生图。加新模型只改这里，在线/离线两条路共用。
 * 别误伤：flux / sdxl / sd15 / newbie / qwen-image / z-image / anima / kontext / kolors / hidream。
 */
export const NON_IMAGE_MODEL_PATTERNS = [
  'ltx',                            // LTX-Video / LTX-2.3（AV 视频）
  'wan2', 'wanx',                   // 万相视频（wan2.1 / wan2.2 / wanx2.1）
  'hunyuan_video', 'hunyuanvideo',  // 混元视频
  'cogvideo',                       // 智谱视频
  'svd',                            // Stable Video Diffusion
  'animatediff',                    // 动画插值
  'longcat',                        // 美团视频
  'mochi',                          // Genmo 视频
  'seedance', 'kling', 'hailuo',    // 云端视频模型万一被本地缓存文件带了名字
  'ace_step', 'acestep',            // 音频生成
  'audio', 'vae_audio',             // 音频 VAE / 音频模型
  'video',                          // 兜底：名字里带 video 的一律不进生图清单
]

/** 这个文件名像不像「能拿来出图」的模型。 */
export function isImageModelName(name) {
  const n = String(name || '').toLowerCase()
  if (!n) return false
  return !NON_IMAGE_MODEL_PATTERNS.some((p) => n.includes(p))
}

// ------------------------------------------------------------------ 生图

const SF_IMAGE = [
  // 硅基流动 · 文生图（GET /v1/models?type=image 实拉）
  'Qwen/Qwen-Image',
  'Tongyi-MAI/Z-Image',
  'Tongyi-MAI/Z-Image-Turbo',
  'Kwai-Kolors/Kolors',
  'Qwen/Qwen-Image-Edit',
  'Qwen/Qwen-Image-Edit-2509',
]

const SF_IMAGE_EDIT = ['Qwen/Qwen-Image-Edit', 'Qwen/Qwen-Image-Edit-2509']

const ARK_IMAGE = [
  // 火山方舟 · 生图（Seedream 全家，GET /api/v3/models 实拉）
  'doubao-seedream-5-0-pro-260628',
  'doubao-seedream-5-0-flash-260915',
  'doubao-seedream-5-0-260128',
  'doubao-seedream-4-5-251128',
  'doubao-seedream-4-0-250828',
  'doubao-seedream-4-0-20260415',
]

const ZHIPU_IMAGE = [
  // 智谱 CogView
  'cogview-4-250304',
  'cogview-4',
  'cogview-3-flash',
  'cogview-3-plus',
]

const DASHSCOPE_IMAGE = [
  // 阿里百炼 · 通义万相（异步任务）
  'wanx2.1-t2i-turbo',
  'wanx2.1-t2i-plus',
  'wanx2.0-t2i-turbo',
  'wanx-v1',
]

const QWEN_IMAGE = [
  // 阿里百炼 · Qwen-Image（和硅基上的同名模型不是同一个通道）
  // qwen-image / qwen-image-plus 已下线（404 Model not exist），只剩 2.0 系列
  'qwen-image-2.0',
  'qwen-image-2.0-pro',
  'qwen-image-2.0-pro-2026-06-22',
  'qwen-image-2.0-2026-03-03',
]

// SSLL（api2 香港线）· 生图。站里有 38 个模型，但只有这 6 个能出图 ——
// 剩下 32 个是对话模型，混进来会让下拉变成一堆选不动的 id。
// gpt-image 系走 /images/generations；nano-banana-pro 走 chat 端点（见 core/image.js）。
const SSLL_IMAGE = [
  'gpt-image-2.6-flare',
  'gpt-image-2.6-sunburst',
  'gpt-image-2.5-flare',
  'gpt-image-2.5-sunburst',
  'gpt-image-2.5',
  'nano-banana-pro',
]

// ------------------------------------------------------------------ 视频

const SF_VIDEO = [
  // 硅基流动 · 视频（GET /v1/models?type=video 实拉）
  'Wan-AI/Wan2.2-I2V-A14B',
  'Wan-AI/Wan2.2-T2V-A14B',
]

const ARK_VIDEO = [
  // 火山方舟 · Seedance（在列表里，但当前账号 ModelNotOpen）
  'doubao-seedance-2-5-260628',
  'doubao-seedance-2-0-260128',
  'doubao-seedance-2-0-fast-260128',
  'doubao-seedance-2-0-mini-260615',
  'doubao-seedance-1-0-pro-250528',
  'doubao-seedance-1-0-pro-fast-251015',
  'doubao-seedance-1-0-lite-t2v-250428',
  'doubao-seedance-1-0-lite-i2v-250428',
]

const ZHIPU_VIDEO = [
  // 智谱 · 视频（POST /videos/generations 实试，三个都能建任务并出片）
  'cogvideox-3',
  'cogvideox-2',
  'cogvideox-flash',
]

// ------------------------------------------------------------------ 音频

const SF_TTS = [
  // 硅基流动 · 语音（/v1/audio/speech）
  'FunAudioLLM/CosyVoice2-0.5B',
  'fnlp/MOSS-TTSD-v0.5',
]

const OPENAI_TTS = ['gpt-4o-mini-tts', 'tts-1', 'tts-1-hd']

const MINIMAX_TTS = ['speech-02-hd', 'speech-02-turbo', 'speech-01', 'speech-01-hd', 'speech-01-turbo']

const DASHSCOPE_TTS = ['cosyvoice-v2', 'cosyvoice-v1', 'qwen-tts', 'sambert-zhichu-v1']

const ZHIPU_TTS = [
  // 智谱 · TTS（模型存在但当前账号 429 无额度）
  'cogtts',
  'glm-tts',
]

const DOUBAO_TTS = ['seed-audio-1.0', 'seed-tts-1.0', 'seed-tts-2.0']

const OFFLINE_HINT = {
  // 已知「有模型但当前账号不能用」的，界面上标一下，别让用户白点
  'doubao-seedance': '未开通',
}

/**
 * 每家通道的内置模型清单。
 * key 是 `类别:providerId`，一类一家的那份。
 *
 * 文本模型不在这里重复维护——见 builtinModels() 里从 LLM_PROVIDERS 取。
 */
export const BUILTIN_MODELS = {
  'image:siliconflow': SF_IMAGE,
  'image:ark': ARK_IMAGE,
  'image:zhipu': ZHIPU_IMAGE,
  'image:dashscope': DASHSCOPE_IMAGE,
  'image:qwen': QWEN_IMAGE,
  'image:ssll': SSLL_IMAGE,
  'image:comfyui': [
    // 兜底清单：连不上 ComfyUI 时至少能选。实际以 fetchModels 读到的为准。
    //
    // 2026-11-09 修：这里原来只有 5 个 SDXL，导致 ComfyUI 没启动时
    // FLUX.2 / Qwen-Edit 这些新模型在界面上直接消失（用户报「生图通道里没有」）。
    // 兜底就该把「装过的全部」列出来 —— 它只是没探活，不是没装。
    // 顺序：SDXL 在前（老用户习惯），然后 edit 类（能力最强的两种放显眼位置）。
    'NoobAI-XL-v1.1.safetensors',
    'GuoFeng4_XL_2.5D.safetensors',
    'animagine-xl-4.0-opt.safetensors',
    'playground-v2.5-1024px-aesthetic-fp16.safetensors',
    'Juggernaut-XL_v9_RunDiffusionPhoto_v2.safetensors',
    'ponyDiffusionV6XL_v6.safetensors',
    'sd3.5_medium_incl_clips_t5xxlfp8scaled.safetensors',
    // ---- 免下载的 diffusion_models / GGUF 那批（2026-11-08 装的）
    'flux-2-klein-4b.safetensors',
    'qwen-image-edit-2511-Q4_K_M.gguf',
    'Qwen_Image-Q4_K_M.gguf',
  ],

  'video:siliconflow': SF_VIDEO,
  'video:ark': ARK_VIDEO,
  'video:zhipu': ZHIPU_VIDEO,
  'video:doubao-desktop': [],

  'tts:siliconflow': SF_TTS,
  'tts:openai': OPENAI_TTS,
  'tts:minimax': MINIMAX_TTS,
  'tts:dashscope': DASHSCOPE_TTS,
  'tts:zhipu': ZHIPU_TTS,
  'tts:edge': [],
  'tts:doubao': DOUBAO_TTS,

  // 音乐通道（2026-12-21）：本机三家。真实候选清单由 music:models 探服务后写回
  // config.music.providers[id].models，这里只是服务没跑时的兜底。
  'music:ace-step': ['acestep-v15-xl-turbo-Q4_K_M.gguf', 'acestep-v15-turbo-Q8_0.gguf', 'acestep-v15-turbo-Q4_K_M.gguf'],
  'music:yue2': ['YuE2-3B-Q8_0.gguf', 'YuE2-3B-Q6_K.gguf', 'YuE2-3B-Q5_K_M.gguf'],
  'music:musicgen': ['large', 'medium', 'small'],
}

/** 编辑类模型单独标一下：它们需要参考图，纯文生图链路用不了。 */
export const EDIT_MODELS = {
  'image:siliconflow': SF_IMAGE_EDIT,
  // 方舟的 Seedream 也有图生图（seededit），但当前账号只用过纯文生图那条，先列上
  'image:ark': [],
}

/** 内置清单 + 编辑类，给「刷新失败」时兜底用。kind='llm' 时读 LLM_PROVIDERS。 */
export function builtinModels(kind, providerId) {
  if (kind === 'llm') return [...(LLM_PROVIDERS[providerId]?.models ?? [])]
  // 音乐通道：服务自己报的模型清单（存回 providers[id].models）优先于兜底表 ——
  // 用户换了权重 / 下载了新量化，下拉要跟着走。
  if (kind === 'music') {
    try {
      const cfg = loadConfig()
      const own = cfg?.music?.providers?.[providerId]?.models
      if (Array.isArray(own) && own.length) return own.map(String)
    } catch { /* 配置读不到就用兜底 */ }
  }
  const k = `${kind}:${providerId}`
  const hard = [...(BUILTIN_MODELS[k] || []), ...(EDIT_MODELS[k] || [])]
  if (hard.length) return hard
  // 硬编码表里没有这条通道（自己加的 nvidia-nim / openrouter-image 这类）→ 读配置里它自己的 models[]。
  // 不这么做下拉只剩当前值一个选项，看着像「这家只支持一个模型」。
  try {
    const cfg = loadConfig()
    const bucket = kind === 'video' ? cfg.video : kind === 'tts' ? cfg.tts : kind === 'image' ? cfg.image : kind === 'edit' ? cfg.edit : kind === 'embedding' ? cfg.retrieval : null
    const list = bucket?.providers?.[providerId]?.models
    if (Array.isArray(list) && list.length) return [...list]
  } catch {}
  return []
}

/** 通用 /models 拉回来的清单要按通道类型筛一遍：生图通道里混着聊天模型很正常。 */
const KIND_MODEL_RE = {
  image: /image|flux|seedream|cogview|kling|dall|stable-?diffusion|^sd[-_]|imagen|recraft|hidream|hunyuan-?image|hy-?image|vidu|wan-?vega|qwen-?image|moss/i,
  video: /video|seedance|wan-?|kling|hailuo|veo|pika|sora|i2v|t2v|h3|cogvideo|framepack|ltx/i,
  tts: /tts|speech|voice|audio|cosyvoice|sambert|moss-?voicegen/i,
  // 检索通道只认向量模型（2026-12-03）。反过来说也成立：
  // 文本通道那份 drop 正则已经把 embed/bge/m3e 滤掉了，两边不会互相串。
  embedding: /embed|bge|m3e|gte-|jina|e5-|nomic|voyage|text2vec|qwen3?-?embedding|conan|piccolo/i,
}

/** 当前模型是不是「已知当前账号不可用」，界面上标个提示。 */
export function offlineTag(modelId) {
  for (const [prefix, tag] of Object.entries(OFFLINE_HINT)) {
    if (String(modelId || '').startsWith(prefix)) return tag
  }
  return ''
}

/**
 * 实时拉某家通道的模型清单。拿不到就返回 { ok:false }，调用方回退内置。
 *
 * 覆盖：文本（deepseek / zhipu / moonshot / siliconflow / ark / openrouter /
 *        groq / ollama / lmstudio / 自定义 OpenAI 兼容）、
 *       生图 / 视频 / 音频（siliconflow / ark / zhipu）。
 * 其余厂商没有公开 /models（或需要专门签名），一律回退内置清单。
 */
/**
 * 离线扫盘：ComfyUI 没跑的时候也能知道装了哪些模型（2026-11-09）。
 *
 * 为什么要这个：fetchModels 靠问 ComfyUI 的 /object_info，
 * 服务没起来就只能退回硬编码兜底清单 —— 而兜底清单永远追不上用户实际装了什么。
 * 用户上次报告「生图通道里没有 FLUX.2 和 Qwen-Edit」，根因就是
 * 他打开软件时 ComfyUI 没启动、看到的是那份过时的兜底清单。
 *
 * 直接读 extra_model_paths.yaml 里配的目录 + ComfyUI 自带的 models 目录，
 * 列出真实的 .safetensors / .gguf。这是**只读**操作，不启动任何服务。
 */
export function scanLocalModelsOffline(launchPath) {
  // 不写死盘符：调用方给了就用，没给就取设置里填的 / 自动扫描到的 ComfyUI 目录。
  const dir = launchPath || resolveLocal('comfyui', 'home')
  const out = { checkpoints: [], diffusion: [], gguf: [] }
  const roots = []

  // 1) ComfyUI 自带的 models 目录
  roots.push({ base: path.join(dir, 'models'), checkpoints: 'checkpoints', diffusion: 'diffusion_models' })

  // 2) extra_model_paths.yaml 里挂的外盘目录（用户自己的权重盘）
  try {
    const yml = fs.readFileSync(path.join(dir, 'extra_model_paths.yaml'), 'utf8')
    // 极简解析：只认 `base_path:` 这一行，够用了（本项目的 yaml 结构是固定的）
    const bases = [...yml.matchAll(/^\s*base_path:\s*(.+)$/gm)].map((m) => m[1].trim().replace(/\\/g, '/'))
    for (const b of bases) {
      roots.push({ base: b, checkpoints: 'checkpoints', diffusion: 'diffusion_models' })
    }
  } catch {
    // 没有这个文件就只扫自带目录
  }

  const list = (p, ext) => {
    try {
      return fs.readdirSync(p).filter((f) => f.toLowerCase().endsWith(ext))
    } catch {
      return []
    }
  }

  for (const r of roots) {
    out.checkpoints.push(...list(path.join(r.base, r.checkpoints), '.safetensors'))
    const dm = path.join(r.base, r.diffusion)
    out.diffusion.push(...list(dm, '.safetensors'))
    out.gguf.push(...list(dm, '.gguf'))
  }
  // 去重
  for (const k of Object.keys(out)) out[k] = [...new Set(out[k])]
  return out
}

/**
 * 把扫盘结果整理成「生图通道能用的清单」。
 * 过滤掉视频/音频模型，并按「SDXL → 其它 → edit 类」排序。
 */
export function offlineImageModelList(launchPath) {
  const { checkpoints, diffusion, gguf } = scanLocalModelsOffline(launchPath)
  // 视频/音频模型挡在外面（名单见 NON_IMAGE_MODEL_PATTERNS）
  const all = [...checkpoints, ...diffusion, ...gguf].filter(isImageModelName)
  return [...new Set(all)]
}

/**
 * 决定一个本地生图通道该用哪个模型：
 *   - 现在存着的值还在清单里 → 原样不动（changed: false）
 *   - 存着的值已经不该出现（视频模型混进来了 / 文件被删了）→ 换成清单第一个
 *   - 一条清单都拿不到（目录不在、盘没挂）→ 原样返回，绝不把配置改空
 *
 * 在线缓存（modelLive）优先，其次磁盘扫盘 —— 服务没起也要能判。
 */
export function resolveImageModel(entry, liveIds) {
  const launchPath = entry?.launchPath
  const list = [...new Set([
    ...(Array.isArray(liveIds) ? liveIds : []),
    ...offlineImageModelList(launchPath),
  ])].filter(isImageModelName)
  const cur = String(entry?.model || '').trim()
  if (!list.length) return { model: cur, changed: false, list }
  if (cur && list.includes(cur)) return { model: cur, changed: false, list }
  return { model: list[0], changed: true, list }
}

/**
 * 走代理发请求（2026-12-19）：provider 上填了 proxy 时用 undici 自己的 fetch + ProxyAgent，
 * 不能把 undici 的 ProxyAgent 传给 Node 全局 fetch（Node 26 会报 invalid onError method）。
 * agent.close() 等回调把响应体读完再执行。
 */
async function withProxyFetch(proxy, fn) {
  const px = String(proxy || '').trim()
  if (!px) return fn((url, init) => fetch(url, init))
  const { fetch: undiciFetch, ProxyAgent } = await import('undici')
  const agent = new ProxyAgent(px)
  try {
    return await fn((url, init) => undiciFetch(url, { ...init, dispatcher: agent }))
  } finally {
    try { await agent.close() } catch { /* ignore */ }
  }
}

export async function fetchModels(kind, providerId, apiKey, baseUrl, launchPath, opts) {
  const proxy = typeof opts === 'string' ? opts.trim() : String(opts?.proxy || '').trim()
  // 2026-12-18：apiKey 可能是多行/逗号分隔的多把 Key（跟 core/multi-key.js 同规则）。
  // 原样拼进 Authorization 会因含换行让 fetch 抛 "invalid header value"，
  // 这里统一归一成第一把可用 Key。
  apiKey = keysOf({ apiKey })[0] || ''
  // 本地 ComfyUI 不填 Key，要从它自己的 /object_info 读真实模型清单，
  // 不能用硬编码 —— 用户往 checkpoints 里丢什么，界面就该列什么。
  if (providerId === 'comfyui') {
    const base = (baseUrl || 'http://127.0.0.1:8188').replace(/\/+$/, '')
    try {
      // 三个加载器都要读，缺一个就有一批模型在界面里消失：
      //   CheckpointLoaderSimple → checkpoints/   （SDXL / SD3.5 单文件）
      //   UNETLoader             → diffusion_models/（FLUX.2 / Anima / Z-Image / NewBie，.safetensors）
      //   UnetLoaderGGUF         → diffusion_models/（Qwen-Image / Qwen-Edit，.gguf）
      //
      // 2026-11-08 踩过：这里原来只读 CheckpointLoaderSimple，
      // 结果 FLUX.2 和 Qwen-Edit 明明装好了、软件里根本选不到 ——
      // 因为它们不在 checkpoints/ 而在 diffusion_models/。
      // 三种失败要分开看，别一律吞掉：
      //   连接失败（服务没起）  → 抛出去，走「离线扫盘」那条路
      //   404（节点没装）      → 正常，那个加载器就是没有
      //   其它               → 也当没有，但不影响别的加载器
      let sawConnectionError = null
      const askNode = async (node) => {
        try {
          const r = await fetch(`${base}/object_info/${node}`)
          if (r.ok) return await r.json()
          return null // 404 / 500：这个节点没有，跳过
        } catch (e) {
          // fetch 直接抛 = 连不上服务。记下来，最后决定要不要走离线。
          sawConnectionError = e
          return null
        }
      }
      const [ckpt, unet, gguf] = await Promise.all([
        askNode('CheckpointLoaderSimple'),
        askNode('UNETLoader'),
        // 没装 ComfyUI-GGUF 节点时这个请求会 404，属于正常情况
        askNode('UnetLoaderGGUF'),
      ])
      // 三个全都没连上 → 服务确实没起，交给离线扫盘
      if (sawConnectionError && !ckpt && !unet && !gguf) throw sawConnectionError
      const pick = (j, node) => {
        const v = j?.[node]?.input?.required
        const key = Object.keys(v || {})[0]
        const arr = key ? v[key]?.[0] : null
        return Array.isArray(arr) ? arr : []
      }
      const ckpts = pick(ckpt, 'CheckpointLoaderSimple')
      const unets = pick(unet, 'UNETLoader')
      const ggufs = pick(gguf, 'UnetLoaderGGUF')

      // 合并去重。顺序有讲究：checkpoints 在前（老用户习惯），
      // 然后 non-GGUF 的 diffusion 模型，最后 GGUF（最慢，放后面）。
      const seen = new Set()
      const list = []
      // 生图清单里混进视频/音频模型是常见情况：GGUF 节点把 unet_gguf 别名挂到了
      // diffusion_models 上，而视频用的 Wan2.x 也在那个目录里。
      // 视频/音频模型挡在外面（名单见 NON_IMAGE_MODEL_PATTERNS）
      for (const f of [...ckpts, ...unets, ...ggufs]) {
        if (!f || seen.has(f)) continue
        seen.add(f)
        if (!isImageModelName(f)) continue
        list.push(f)
      }
      if (!list.length) {
        // 三个加载器都问通了但一个文件都没有 —— 这种情况极罕见（目录被清空）。
        // 仍然给扫盘结果一个机会：可能是 extra_model_paths 挂错但磁盘上确实有文件。
        const off2 = offlineImageModelList(launchPath)
        if (off2.length) {
          return { ok: true, models: off2, offline: true, reason: 'ComfyUI 报告目录为空，改用磁盘扫描结果' }
        }
        return { ok: false, reason: 'ComfyUI 的模型目录是空的（checkpoints / diffusion_models 都没有文件）' }
      }
      return { ok: true, models: list, sources: { ckpts: ckpts.length, unets: unets.length, ggufs: ggufs.length } }
    } catch (e) {
      // 连不上就退到「扫盘」——服务没起不代表没装模型。
      // 这样打开软件（本地服务默认全关）时，下拉里照样能看到全部已装模型。
      const offline = offlineImageModelList(launchPath)
      if (offline.length) {
        return {
          ok: true,
          models: offline,
          offline: true,
          reason: `ComfyUI 没在运行（${String(e.message || e).slice(0, 60)}），这是磁盘上扫到的已装模型`,
        }
      }
      return { ok: false, reason: `连不上 ComfyUI（${base}）：${String(e.message || e).slice(0, 80)}` }
    }
  }

  // OpenRouter 的 /models 是公开接口（不填 key 也能列清单），
  // 而它的免费模型最有价值 —— 新用户还没 key 时就该能看到有哪些能白嫖。
  // magpie 同理：本机网关免鉴权，没填 key 也要能列（2026-11-21 加）。
  // 自定义通道可能指向本机服务（Ollama / LM Studio / 自建代理），那种不该因为没 Key 就拒绝
  const loopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(String(baseUrl || ''))
  if (
    !apiKey && !loopback &&
    !['ollama', 'lmstudio', 'openrouter', 'edge0', 'custom-draft'].includes(providerId) &&
    !providerId.startsWith('magpie')
  ) {
    return { ok: false, reason: '这个通道没填 API Key' }
  }
  const auth = (key) => (key ? { Authorization: `Bearer ${key}` } : {})
  try {
    /**
     * magpie 网关（2026-11-21 改）：清单**以它自己的账本为准**。
     *   · 路由组（group/*）来自 `~/.config/magpie/providers.json` 的 groups[] ——
     *     /v1/models 只给“这个会话看得见”的 4 条，用户新建的组（如「免费图片」）永远不出现，
     *     这正是用户说“还是不全”的根因。账本里 5 条组全在，顺序就是用户排的顺序。
     *   · llm   → 账本的聊天组排最上面，其余模型仍走 /v1/models（按家排）。
     *   · image → 账本的生图组排最上面 + 实测出来的生图 id。
     *   · video → 只用它白名单里的视频模型（走组必然 400，所以不给组）。
     */
    if (providerId === 'magpie' || providerId.startsWith('magpie-')) {
      try {
        if (kind === 'image') {
          const own = magpieImageModels(providerId)
          const labels = {}
          const routes = []
          try {
            for (const r of await magpieRoutes('image')) {
              routes.push(r.id)
              if (r.label) labels[r.id] = r.label
            }
          } catch { /* 账本读不到也不该清空清单，退回自家 id */ }
          const models = [...routes, ...own]
          return {
            ok: true,
            models,
            ...(Object.keys(labels).length ? { labels } : {}),
            note: routes.length
              ? `生图路由组 ${routes.length} 条排在最前（magpie 账本，改了立刻生效）`
              : undefined,
          }
        }
        if (kind === 'video') return { ok: true, models: MAGPIE_VIDEO_MODELS.slice() }

        // 聊天：路由组（账本，保序）在前，网关返回的其余模型在后
        const routes = []
        const labels = {}
        try {
          for (const r of await magpieRoutes('chat')) {
            routes.push(r.id)
            if (r.label) labels[r.id] = r.label
          }
        } catch { /* 账本读不到，下面还有 /v1/models 兜底 */ }
        let rest = []
        const meta = {}
        try {
          const rows = await magpieChatModels()
          rest = rows.filter((r) => !routes.includes(r.id))
          for (const r of rest) if (r.label) labels[r.id] = r.label
          // 路由组本身也在 /v1/models 里（带 context_length），一并收下
          for (const r of rows) if (Number(r.context) >= 4096) meta[r.id] = { context: Number(r.context) }
        } catch { /* 网关没起：只显示账本里的组 */ }
        const models = [...routes, ...rest.map((r) => r.id)]
        if (!models.length) return { ok: false, reason: 'magpie 返回了空清单' }
        return {
          ok: true,
          models,
          ...(Object.keys(labels).length ? { labels } : {}),
          ...(Object.keys(meta).length ? { meta } : {}),
          note: `magpie：${routes.length} 个路由组排在最上面（账本实时，新建/改顺序立刻生效）+ ${rest.length} 个模型`,
        }
      } catch (e) {
        return { ok: false, reason: `连不上 magpie：${String(e.message || e).slice(0, 100)}` }
      }
    }
    if (kind === 'llm') {
      // 自定义通道不在 LLM_PROVIDERS 表里，地址是用户填的 —— 只认 baseUrl
      const p = LLM_PROVIDERS[providerId]
      if (!p && !baseUrl) return { ok: false, reason: '没有这家文本通道' }
      const base = baseUrl || p.baseUrl
      if (!base) return { ok: false, reason: '这家没有固定 Base URL，用内置清单' }
      const r = await fetch(`${base.replace(/\/+$/, '')}/models`, { headers: auth(apiKey) })
      if (!r.ok) return { ok: false, reason: `HTTP ${r.status}` }
      const j = await r.json()
      const ids = (j.data || j.models || []).map((m) => m.id ?? m.name ?? m.model).filter(Boolean)
      if (!ids.length) return { ok: false, reason: '这家没返回模型列表' }

      // OpenRouter 的清单带 pricing：prompt/completion 为 0 就是免费模型。
      // 这个信息很有用（「哪个能白嫖」），所以额外返回一份 meta，不改 models 的字符串数组形状。
      const meta = {}
      for (const m of (j.data || [])) {
        const id = m?.id ?? m?.name ?? m?.model
        if (!id) continue
        const pv = m?.pricing ?? {}
        const free =
          (String(pv.prompt) === '0' || String(pv.prompt) === '0.0') &&
          (String(pv.completion) === '0' || String(pv.completion) === '0.0')
        // 有的服务商会在 /models 里直接给窗口（OpenRouter 的 context_length、
        // Gemini 的 inputTokenLimit、Ollama 的 context_length…）—— 拿到了就别猜。
        const ctx = Number(m?.context_length ?? m?.context_window ?? m?.max_input_tokens ?? m?.input_token_limit) || 0
        const one = {}
        if (free) one.free = true
        if (ctx >= 4096) one.context = ctx
        if (Object.keys(one).length) meta[id] = one
      }

      // 各家清单里混着 embedding / 重排 / 语音模型，只留能聊天的。
      // 实测踩过的坑：stepfun 的 /models 前几个全是 TTS/ASR（step-tts-mini、
      // step-asr、step-1o-audio…），不滤掉的话「自动换模型」会挑中一个语音模型。
      const drop = /embed|rerank|bge-|m3e-|voice|tts|whisper|dall|image|video|seedream|seedance|cogview|cogvideo|moderation|asr|speech|audio|ocr|^dr-/i
      const chat = ids.filter((i) => !drop.test(i))
      // 免费的排前面：用户刷一次清单就是想找不要钱的
      const finalIds = chat.length ? chat : ids
      finalIds.sort((a, b) => (meta[b]?.free ? 1 : 0) - (meta[a]?.free ? 1 : 0))
      return { ok: true, models: finalIds, meta, freeCount: Object.keys(meta).filter((k) => meta[k].free).length }
    }

    if (providerId === 'siliconflow') {
      // 检索通道：硅基流动的 ?type= 只认 image/video/audio，向量模型在默认清单里。
      // 所以这一类不拼 type，直接全量拉再用 embedding 正则筛。
      const isEmb = kind === 'embedding'
      const t = kind === 'image' ? 'image' : kind === 'video' ? 'video' : 'audio'
      const url = isEmb ? `${baseUrl}/v1/models` : `${baseUrl}/v1/models?type=${t}`
      const r = await fetch(url, { headers: auth(apiKey) })
      if (!r.ok) return { ok: false, reason: `HTTP ${r.status}` }
      const j = await r.json()
      const ids = (j.data || []).map((m) => m.id)
      const keep = isEmb
        ? KIND_MODEL_RE.embedding
        : kind === 'video' ? /wan|i2v|t2v|video/i : kind === 'image' ? /image|flux|kolors|z-image/i : /cosyvoice|tts|speech|sensevoice|moss/i
      return { ok: true, models: ids.filter((i) => keep.test(i)) }
    }
    if (providerId === 'ark') {
      const r = await fetch(`${baseUrl}/models`, { headers: auth(apiKey) })
      if (!r.ok) return { ok: false, reason: `HTTP ${r.status}` }
      const j = await r.json()
      const alive = (j.data || []).filter((m) => m.status !== 'Shutdown').map((m) => m.id)
      const keep = kind === 'video' ? /seedance/i : /seedream/i
      return { ok: true, models: alive.filter((i) => keep.test(i)) }
    }
    if (providerId === 'moonshot') {
      const r = await fetch(`${baseUrl}/models`, { headers: auth(apiKey) })
      if (!r.ok) return { ok: false, reason: `HTTP ${r.status}` }
      const j = await r.json()
      const ids = (j.data || []).map((m) => m.id)
      // Kimi 的模型名换得勤（moonshot-v1-* 整批下架后换成 kimi-k2.x），必须实时拉
      const keep = ids.filter((i) => /kimi|moonshot/i.test(i))
      return { ok: true, models: keep.length ? keep : ids }
    }
    if (providerId === 'zhipu') {
      const r = await fetch(`${baseUrl}/models`, { headers: auth(apiKey) })
      if (!r.ok) return { ok: false, reason: `HTTP ${r.status}` }
      const j = await r.json()
      const ids = (j.data || []).map((m) => m.id)
      // 智谱的 /models 只列文本模型，视频/音频不在里面 —— 这时回退内置
      const keep = kind === 'image' ? /cogview/i : kind === 'video' ? /cogvideo/i : /cogtts|glm-tts/i
      const hit = ids.filter((i) => keep.test(i))
      if (!hit.length) return { ok: false, reason: '智谱 /models 不列视频/音频模型，用内置清单' }
      return { ok: true, models: hit }
    }
  } catch (e) {
    return { ok: false, reason: e.message }
  }

  // 自己加的通道（协议表里那几种「自己填地址」的）：先试 OpenAI 兼容的 GET /models。
  // 拉到就按通道类型过滤；过滤空了就原样全给 —— 宁可多列，也别让人以为没拉到。
  if (baseUrl) {
    const base = String(baseUrl).replace(/\/+$/, '')
    const cands = [...new Set([`${base}/models`, `${base.replace(/\/v1$/, '')}/v1/models`])]
    try {
      return await withProxyFetch(proxy, async (fetcher) => {
        let lastErr = null
        for (const u of cands) {
          try {
            const r = await fetcher(u, { headers: auth(apiKey) })
            if (!r.ok) { lastErr = new Error(`HTTP ${r.status}`); continue }
            const j = await r.json()
            const ids = (j.data || j.models || []).map((m) => m?.id ?? m?.name ?? m?.model).filter(Boolean)
            if (!ids.length) continue
            const keep = KIND_MODEL_RE[kind]
            const hit = keep ? ids.filter((i) => keep.test(i)) : ids
            return {
              ok: true,
              models: hit.length ? hit : ids,
              note: hit.length ? `按 ${kind} 过滤后 ${hit.length}/${ids.length}` : '这家没标模型类型，原样全列',
            }
          } catch (e) { lastErr = e /* 试下一个地址 */ }
        }
        return {
          ok: false,
          reason: lastErr
            ? `拉取模型清单失败（${String(lastErr?.message || lastErr).slice(0, 120)}）`
            : '这家没有公开的模型清单接口，用内置清单',
        }
      })
    } catch (e) {
      return { ok: false, reason: e?.message || String(e) }
    }
  }
  return { ok: false, reason: '这家没有公开的模型清单接口，用内置清单' }
}
