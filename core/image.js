/**
 * 漫剧工坊 —— 生图通道（可插拔）
 *
 * 每个 provider 一个 kind：
 *   openai-images  硅基流动 / 智谱 / 火山方舟（都是 /images/generations）
 *   dashscope      通义万相 / 千问（异步任务：提交 → 轮询 task_id）
 *   comfyui        本地 ComfyUI（/prompt → /history 轮询 → /view）
 *
 * 统一返回 { buffer, ext, meta }，由调用方落盘。
 */

import { readFileSync, readFileSync as readSync } from 'node:fs'
import path from 'node:path'
import { loadConfig } from './store.js'
import { comfyCache, markComfyProbe } from './comfyui.js'
import { comyflashImage } from './comyflash.js'
import { generateH3Image, testH3Image } from './h3image.js'
import { generateTelaImage, testTelaImage, telaImageReady } from './tela-h3.js'
import { loomyImage, loomyImageModels } from './account-media.js'
import { magpieImage, magpieImageFromGroup } from './magpie.js'
import * as doubaoAcct from './doubao-accounts.js'
import * as klingAcct from './kling-accounts.js'
import * as dreaminaAcct from './dreamina-accounts.js'
import { qwenImage } from './qwen-image.js'
import { keysOf, withKeyRotation } from './multi-key.js'
import { archOfFile, archDef, archCapabilities } from './image-arch.js'
import { refCapOf } from './model-refcap.js'
import { buildImageGraph, buildPreprocessorGraph, buildEnhanceGraph, checkpointTuning, postSupport } from './image-graph.js'
import { compileLayout } from './moss-layout.js'
import { listEcosystems, applyPromptPresets, FUN_CN_FILE } from './image-ecosystem.js'
import { cloudEndpoint, cloudProbeCached } from './cloudt4.js'

export function listImageProviders() {
  const cfg = loadConfig()
  const out = []
  const comfy = comfyCache()
  for (const [id, p] of Object.entries(cfg.image.providers)) {
    // 本地通道不靠 key，但不能因此就默认「就绪」—— ComfyUI 没跑也是白搭。
    // 它的真实状态来自 comfyui.js 里缓存的探测结果（启动 / 停止 / 测试时刷新）。
    // 注意：只有 comfyui 这一家看探测结果，别把别的通道也一起放行。
    const isComfy = p.kind === 'comfyui'
    const isTela = p.kind === 'tela-h3-image'
    // 不需要 key 的三类：
    //   comfyui              本地服务，看探测结果
    //   comfyui-cloud        云端 T4，看 tunnels + 探测缓存（cloudt4.js）
    //   doubao-desktop-image 本机豆包
    //   loomy-image          账号型免费额度（Our Free Model 的登录态）
    const noKey = ['doubao-desktop-image', 'doubao-canvas-image', 'kling-image', 'dreamina-image', 'qwen-desktop-image', 'loomy-image', 'magpie-image', 'comyflash-image', 'h3-ncnn-image', 'tela-h3-image'].includes(p.kind)
    const isCloud = p.kind === 'comfyui-cloud'
    const cloudSt = isCloud ? cloudProbeCached(p.profile || 'kaggle') : null
    const ready = isCloud ? Boolean(cloudSt?.online) : isComfy ? comfy.online : isTela ? telaImageReady() : noKey ? true : keysOf(p).length > 0
    out.push({
      id,
      label: p.label,
      kind: p.kind,
      model: p.model,
      ready,
      offline: isCloud ? !cloudSt?.online : isComfy ? !comfy.online : isTela ? !ready : false,
      active: cfg.image.active === id,
    })
  }
  return out
}

function resolve(providerId) {
  const cfg = loadConfig()
  const id = providerId || cfg.image.active
  const p = cfg.image.providers[id]
  if (!p) throw new Error(`没有这个生图 provider：${id}`)
  // 不要 Key 的通道：ComfyUI / 云端 T4 / 豆包桌面版 / Loomy 账号型 / magpie 网关（免鉴权）
  const isLocal = ['comfyui', 'comfyui-cloud', 'doubao-desktop-image', 'doubao-canvas-image', 'kling-image', 'dreamina-image', 'qwen-desktop-image', 'loomy-image', 'magpie-image', 'comyflash-image', 'h3-ncnn-image', 'tela-h3-image'].includes(p.kind)
  if (!isLocal && !keysOf(p).length) {
    throw new Error(`${p.label} 还没填 API Key`)
  }
  return { id, ...p }
}

/**
 * 主入口：出图，返回 { buffer, ext, meta }
 *
 * 图生图相关参数（2026-11-08 新增）：
 *   initImage  底图本地路径。给了就走 img2img（VAEEncode + 低降噪重画）。
 *   denoise    降噪强度 0-1。0.3 几乎不动，0.5 保结构改细节，0.75 基本重画。
 *   controlnet {type, image, file, strength}  SDXL 的 ControlNet Union。
 */
/**
 * 这个通道/模型是否开了「纯文字模式」（强制忽略参考图）。
 *
 * image.providers.<id>.ignoreRefs：
 *   true                               整个通道都忽略
 *   { 'moss_image_sft_bf16.safetensors': true }  仅指定模型
 *   { moss: true, qwenEdit: true }     仅指定架构
 *   false / 空                         正常吃参考图
 */
export function ignoreRefsActive(provider, modelFile = provider?.model) {
  const v = provider?.ignoreRefs
  if (v === true) return true
  if (!v || typeof v !== 'object') return false
  const name = String(modelFile || provider?.model || '').split(/[\\/]/).pop()
  if (v[name] === true) return true
  const arch = archOfFile(name)
  return Boolean(arch && v[arch] === true)
}

export async function generateImage({
  providerId,
  prompt,
  negative = '',
  width,
  height,
  seed,
  signal,
  refImages = [],
  onProgress,
  initImage,
  denoise,
  controlnet,
  // MOSS 专用：传 JSON 布局草稿（caption 或 layout），由 moss-layout.js 确定性编译成提示词。
  // 只有 MOSS 通道认这个参数；别的通道传了会被忽略并给一条 warning。
  layout,
  // 分镜短身份签名：单独 CLIPTextEncode + ConditioningConcat
  identityPrompt = '',
  // 勾选的生态（2026-11-11 新增）。不显式传时，自动从配置里按当前模型读，
  // 这样所有已有的 generateImage 调用点都不用改也能吃到生态开关。
  ecosystem,
  // 出图增强链（2026-12-23）：{ face, hand, upscale, upscaleBy, upscaleModel, usdu, usduDenoise, ipAdapter, ipAdapterWeight }
  // 不传时用通道配置里的 image.providers.comfyui.post。
  post,
}) {
  const p = resolve(providerId)
  // 纯文字模式（2026-12-23）：分镜/角色卡等流程会自动往 generateImage 塞角色参考图，
  // 编辑类模型（MOSS / Qwen-Edit / FLUX.2 / Kontext…）一吃图就切到改图分支。
  // 打开这个开关后，无论哪个流程传来的参考图和底图都在入口清掉，并给用户一条明确提示。
  let ignoreNote = ''
  if (ignoreRefsActive(p, p.model) && (refImages.length || initImage)) {
    ignoreNote = `纯文字模式：已忽略 ${refImages.length} 张参考图${initImage ? '和底图' : ''}（设置 → 生图通道）`
    refImages = []
    initImage = null
  }
  const ecoIds = Array.isArray(ecosystem)
    ? ecosystem
    : (loadConfig().image?.ecosystem?.[p.model] || [])
  const ecoActive = Array.isArray(ecoIds) ? ecoIds : []
  // 多 Key 轮换：填了多个 key 的通道，一个额度用尽自动换下一个（额度类错误才换，
  // 地址/参数错误直接抛，不浪费轮换）。单 key 时原样走。
  const keys = keysOf(p)
  const tryKeys = (fn) =>
    keys.length > 1
      ? withKeyRotation(keys, (k) => fn({ ...p, apiKey: k }), { providerId: p.id || p.label })
      : keys.length === 1 ? fn({ ...p, apiKey: keys[0] }) : fn(p)
  const run = async () => {
  switch (p.kind) {
    case 'openai-images':
      return tryKeys((pp) => openaiImages(pp, { prompt, negative, width, height, seed, signal, refImages, initImage, onProgress }))
    case 'dashscope':
      return tryKeys((pp) => dashscope(pp, { prompt, negative, width, height, seed, signal, refImages, initImage, onProgress }))
    case 'dashscope-imageedit':
      // 万相通用图像编辑：**另一个模型、另一个端点**，入参结构和 t2i 完全不同。
      // 有参考图就走编辑（能保住原图的脸/构图），没有就退回纯文生图，
      // 别让用户因为换了个通道就连空手出图都不行。
      if (refImages.length || initImage) {
        return tryKeys((pp) => dashscopeImageEdit(pp, {
          prompt, negative, width, height, signal,
          refImage: initImage || refImages[0],
          strength: denoise,
          onProgress,
        }))
      }
      return tryKeys((pp) => dashscope(pp, { prompt, negative, width, height, seed, signal, refImages: [], onProgress }))
    case 'dashscope-mm':
      return tryKeys((pp) => dashscopeMm(pp, { prompt, negative, width, height, seed, signal, refImages, initImage, onProgress }))
    case 'comyflash-image':
      // ComyFlash 引擎（常驻进程，t21 = MOSS-Image）
      return comyflashImage(p, { prompt, negative, width, height, seed, signal, onProgress })
    case 'comfyui':
      return comfyui(p, { prompt, negative, width, height, seed, signal, refImages, onProgress, initImage, denoise, controlnet, layout, identityPrompt, ecosystem: ecoActive, post })
    case 'comfyui-cloud': {
      // 云端 T4：graph 构建 / 上传 / 轮询 / 取回与本地 comfyui 完全同一套（纯 HTTP），
      // 只有 baseUrl 是动态的（trycloudflare 地址每次重启都变，从 tunnels 文件解析；
      // 不在线时顺手拉起云端 ComfyUI，1-2 分钟）。
      const base = await cloudEndpoint(p.profile || 'kaggle')
      if (!base) {
        throw new Error('云端 T4 不在线（自动拉起失败）。Kaggle 每周 GPU 配额 30 小时，用完要等下一周刷新，或手动跑 _cloud/kaggle-ensure.ps1 看报错。')
      }
      return comfyui({ ...p, baseUrl: base }, { prompt, negative, width, height, seed, signal, refImages, onProgress, initImage, denoise, controlnet, layout, identityPrompt, ecosystem: ecoActive, post })
    }
    case 'doubao-desktop-image':
      // 桌面自动化通道，拿不到图；给了参考图要说明白，别静默丢掉
      return doubaoDesktopImage(p, { prompt, negative, width, height, signal, onProgress, refImages, initImage })
    case 'doubao-canvas-image':
      // 豆包桌面版「工作区画布」纯 HTTP 通道：不点按钮、不触发人机验证，参考图走 operation.ref_images。
      // 复用豆包账号轮换（额度类错误或连续失败到阈值自动换号）。
      return doubaoCanvasImage(p, { prompt, negative, width, height, signal, onProgress, refImages, initImage })
    case 'kling-image':
      // 可灵（官方 CLI / MCP）：账号型免费通道。每号每天 1 次免费生成，
      // 用掉就按 kling-accounts 的规则换下一个号重试 —— 这就是「没额度自动换号重新生成」。
      return klingImage(p, { prompt, negative, width, height, signal, onProgress, refImages, initImage })
    case 'dreamina-image':
      // 国际版即梦 Dreamina：多账号型免费通道，账号库在 userdata/dreamina-accounts.json，
      // 判定与换号在 core/dreamina-accounts.js（生成成功一次即记该号今天已用）。
      return dreaminaImage(p, { prompt, negative, width, height, signal, onProgress, refImages, initImage })
    case 'qwen-desktop-image':
      // 千问桌面版：CDP 驱动 UI 自动化（请求带阿里风控签名，纯 HTTP 复现不了）。
      // 窗口最小化时 CDP 点击会静默失败，模块内部会自动恢复可见；逐字符输入喂 Slate editor。
      return qwenImage(p, { prompt, negative, width, height, signal, onProgress, refImages, initImage })
    case 'loomy-image':
      // 账号型免费额度出图：和 Our Free Model 共用登录态，不要 key
      // 2026-11-09 起支持参考图（实测混元图像 3.5 的 `image` 字段真读图）。
      // 模型吃不吃图由 account-media 里的 refInput 决定，不吃会回 warnings。
      return loomyImage({ prompt, model: p.model, width, height, signal, onProgress, refImages, initImage })
    case 'async-image':
      // 异步任务型生图（腾讯 TokenHub）：提交 → 拿 task_id → 轮询 → 下载。
      return tryKeys((pp) => asyncImage(pp, { prompt, negative, width, height, seed, signal, refImages, initImage, onProgress }))
    case 'agnes-image':
      // Agnes Image 2.5 Flash（2026-12-19）：POST /images/generations，同步出图。
      // 国内版 / 海外版形状一样，只差 baseUrl；海外版可在 provider 上填 proxy 走本机代理。
      return tryKeys((pp) => agnesImage(pp, { prompt, negative, width, height, signal, refImages, initImage, onProgress }))
    case 'magpie-image': {
      // 2026-11-21：本机 magpie 网关出图。模型名必须带 provider 前缀
      // （nvidia/… / tencent-cloud/… / openrouter/…），裸名字网关本地就拒。
      // 报错一律原样传出去：402 = 厂商免费额度没开，404 = 模型名不对，
      // 400 会把 magpie 认识的模型家族列一遍 —— 比我们自己编一句「失败」有用得多。
      const ref = initImage || refImages[0]
      const canRef = /kontext|edit|i2i|gemini|flash-image|image-edit/i.test(String(p.model || ''))
      const isGroup = String(p.model || '').startsWith('group/')
      const finalPrompt = negative ? `${prompt}\n\nNegative: ${negative}` : prompt
      const refData = ref && canRef ? toDataUri(ref) : undefined
      try {
        // 路由组：组里逐个人试到出图（网关自己只会用排到的那一个，画不了就直接失败）
        if (isGroup) {
          return await magpieImageFromGroup({
            groupKey: p.model,
            prompt: finalPrompt,
            width,
            height,
            refImage: refData,
            signal,
            onProgress,
          })
        }
        return await magpieImage({
          model: p.model,
          prompt: finalPrompt,
          width,
          height,
          refImage: refData,
          signal,
          onProgress,
        })
      } catch (e) {
        // 把 magpie 的上游原话翻成「人话」，别只甩一坨英文给用户。
        const msg = String(e.message || e)
        // 路由组（group/*）：组里已经逐个换人试过（magpieImageFromGroup），
        // 全试完才走到这里 —— 所以这句话说的是「这条组里没有能出图的」，
        // 别再拿某一个成员的上游原文顶账（那会把 402 说成“整条组额度没开”）。
        if (isGroup) {
          throw new Error(`${p.label}：这条路由组（${p.model}）里能试的成员都画不出图。${msg}`)
        }
        if (/402|Payment Required/.test(msg)) {
          throw new Error(
            `${p.label}：模型是有的，但这家的免费额度还没开通（上游原文：402 Payment Required）。` +
              `去对应控制台领了免费额度，或开通后付费，这条通道就能直接出图。`
          )
        }
        if (/knows no model/i.test(msg)) {
          throw new Error(`${p.label}：magpie 不认这个模型名（要写 <provider>/<模型>，现在填的是 ${p.model}）`)
        }
        throw e
      }
    }
    case 'nvidia-image':
      // NVIDIA NIM 自己的出图接口（2026-11-21）：不是 OpenAI 形状。
      // POST {baseUrl}/genai/{model}，body 要 mode/cfg_scale/width/height/seed/steps，
      // 回来是 {artifacts:[{base64,finishReason}]}。key 是 nvapi- 开头，填了才走。
      return tryKeys((pp) => nvidiaImage(pp, { prompt, negative, width, height, seed, signal, refImages, initImage, onProgress }))
    case 'h3-ncnn-image':
      // H3 本地图片（h3image-ncnn-vulkan）：单文件 exe，免 CUDA，3GB 显存能出图。
      // 参考图走 -i（编辑模式），没参考图走纯文生图。
      return generateH3Image(p, { prompt, width, height, seed, refImages, initImage, signal, onProgress })
    case 'tela-h3-image':
      return generateTelaImage(p, { prompt, negative, width, height, seed, refImages, initImage, signal, onProgress })
    default:
      throw new Error(`未知的生图 kind：${p.kind}`)
  }
  }
  const r = await run()
  if (ignoreNote && r && typeof r === 'object') {
    r.meta = { ...(r.meta || {}), warnings: [...(r.meta?.warnings || []), ignoreNote] }
  }
  return r
}

/**
 * NVIDIA NIM 出图（build.nvidia.com 免费额度）。
 * 模型 id 直接拼在路径后面：black-forest-labs/flux.1-schnell → /v1/genai/black-forest-labs/flux.1-schnell
 * 带 image 的模型（kontext / qwen-image-edit）吃 data URI，其余不给。
 */
async function nvidiaImage(p, { prompt, negative, width, height, seed = 0, signal, refImages = [], initImage, onProgress }) {
  const base = String(p.baseUrl || 'https://ai.api.nvidia.com/v1').replace(/\/+$/, '')
  const model = String(p.model || '').trim()
  if (!model) throw new Error(`${p.label}：还没选模型`)
  const ref = initImage || refImages[0]
  const canRef = /kontext|image-edit|edit/i.test(model)

  const body = {
    prompt: negative ? `${prompt}. Avoid: ${negative}` : prompt,
    mode: 'base',
    cfg_scale: 3.5,
    width,
    height,
    seed: Number.isFinite(seed) ? seed : 0,
    steps: 30,
  }
  if (ref && canRef) body.image = toDataUri(ref)

  onProgress?.({ stage: 'submit', model })
  const r = await fetch(`${base}/genai/${model}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${p.apiKey}`,
    },
    body: JSON.stringify(body),
    signal,
  })
  const text = await r.text()
  if (!r.ok) {
    // 401/403 = key 不对或没开通；404 = 模型 id 不对；402 = 额度用光
    throw new Error(`${p.label} 出图失败（${r.status}）：${text.slice(0, 300)}`)
  }
  let j
  try { j = JSON.parse(text) } catch { throw new Error(`${p.label} 回了非 JSON：${text.slice(0, 200)}`) }
  const b64 = j?.artifacts?.[0]?.base64 || j?.image || j?.data?.[0]?.b64_json
  if (!b64) {
    const why = j?.artifacts?.[0]?.finishReason || j?.error?.message || JSON.stringify(j).slice(0, 200)
    throw new Error(`${p.label} 没给图：${why}`)
  }
  return { image: Buffer.from(b64, 'base64'), warnings: [] }
}

/**
 * 异步任务型生图（2026-11-12 新增，腾讯 TokenHub 用这一套）。
 *
 * 和 openai-images 的区别：那个是一次请求就回图（同步），这个是先回 task_id，
 * 再轮询到 succeeded 才给 URL。路径和字段名从 provider 配置读，官方改了改 config 就行。
 */
async function asyncImage(p, { prompt, width, height, seed, signal, refImages = [], initImage, onProgress }) {
  const base = String(p.baseUrl || '').replace(/\/+$/, '')
  const refs = initImage ? [initImage, ...refImages] : refImages

  const body = { model: p.model, prompt, n: 1 }
  if (p.sizeParam !== null) body[p.sizeParam || 'size'] = `${width}x${height}`
  if (seed !== undefined && seed !== null) body.seed = seed
  if (refs.length) body.image = toDataUri(refs[0])
  const warnings = []

  onProgress?.({ pct: 10, stage: '提交任务' })
  const r = await fetch(`${base}${p.submitPath || '/v1/wand/image/generation'}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${p.apiKey}` },
    body: JSON.stringify(body),
    signal,
  })
  const t = await r.text()
  let j = null
  try { j = JSON.parse(t) } catch { j = { raw: t } }
  const id = j?.[p.idField || 'task_id']
  if (!r.ok || !id) {
    const msg = j?.error?.message || j?.message || j?.raw || JSON.stringify(j)
    throw new Error(`${p.label} 提交失败（${r.status}）：${String(msg).slice(0, 220)}`)
  }

  // 轮询：图比视频快，5 秒一轮、最多 10 分钟
  const t0 = Date.now()
  const deadline = 10 * 60 * 1000
  for (;;) {
    if (signal?.aborted) throw new Error('已取消')
    await new Promise((res, rej) => {
      const timer = setTimeout(res, 5000)
      signal?.addEventListener('abort', () => { clearTimeout(timer); rej(new Error('已取消')) }, { once: true })
    })
    const sr = await fetch(`${base}${(p.statusPath || '/v1/wand/image/tasks/{id}').replace('{id}', encodeURIComponent(id))}`, {
      headers: { authorization: `Bearer ${p.apiKey}` },
      signal,
    })
    const sj = await sr.json().catch(() => ({}))
    const st = String(sj?.[p.statusField || 'status'] || '').toLowerCase()
    if (['succeeded', 'done', 'completed', 'success'].includes(st)) {
      const url = String(p.urlPath || 'images.0.url').split('.').reduce((o, k) => (o == null ? o : o[k]), sj)
      if (url) {
        onProgress?.({ pct: 90, stage: '下载图片' })
        const img = await fetch(url, { signal: signal || AbortSignal.timeout(60000) })
        if (!img.ok) throw new Error(`下载图片失败 ${img.status}`)
        const buf = Buffer.from(await img.arrayBuffer())
        return { buffer: buf, ext: guessExt(url), meta: { provider: p.label, url, warnings } }
      }
    }
    if (['failed', 'error', 'cancelled', 'canceled'].includes(st)) {
      throw new Error(sj?.error?.message || `${p.label} 返回 ${st}`)
    }
    const waited = Math.round((Date.now() - t0) / 1000)
    onProgress?.({ pct: Math.min(85, 10 + waited), stage: `生成中 ${waited}s` })
    if (Date.now() - t0 > deadline) throw new Error('出图超时（10 分钟）')
  }
}

/**
 * Agnes Image 2.5 Flash（2026-12-19 新增）。
 * POST {baseUrl}/images/generations，国内版 https://api.agnes-ai.cn/v1，
 * 海外版 https://apihub.agnes-ai.com/v1（国内直连不通，provider 上填 proxy 走本机代理）。
 * 尺寸用档位 size（1K/2K/3K/4K）+ ratio；参考图放 extra_body.image（URL 或 data URI）。
 * 注意：response_format 只能放 extra_body 里，放顶层上游会报错；不要传 tags / n。
 */
const AGNES_RATIOS = [
  ['1:1', 1],
  ['3:4', 0.75],
  ['4:3', 1.3333],
  ['16:9', 1.7778],
  ['9:16', 0.5625],
  ['2:3', 0.6667],
  ['3:2', 1.5],
  ['21:9', 2.3333],
]

function agnesSize(width, height, sizeTier) {
  const w = Number(width) || 0
  const h = Number(height) || 0
  let ratio = '1:1'
  if (w > 0 && h > 0) {
    const target = Math.log(w / h)
    let best = Infinity
    for (const [name, r] of AGNES_RATIOS) {
      const d = Math.abs(target - Math.log(r))
      if (d < best) { best = d; ratio = name }
    }
  }
  const longEdge = Math.max(w, h)
  let tier = longEdge <= 0 ? '1K' : longEdge <= 1600 ? '1K' : longEdge <= 3200 ? '2K' : longEdge <= 4800 ? '3K' : '4K'
  const forced = String(sizeTier || '').trim().toUpperCase()
  if (['1K', '2K', '3K', '4K'].includes(forced)) tier = forced
  return { ratio, tier }
}

/** 合并调用方 signal 与超时；AbortSignal.any 不可用时手动合并。 */
function withTimeoutSignal(timeoutMs, signal) {
  if (!signal) return AbortSignal.timeout(timeoutMs)
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
  const c = new AbortController()
  if (signal.aborted) { c.abort(signal.reason); return c.signal }
  const onAbort = () => c.abort(signal.reason)
  signal.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => c.abort(new Error('timeout')), timeoutMs)
  c.signal.addEventListener('abort', () => { clearTimeout(timer); signal.removeEventListener('abort', onAbort) }, { once: true })
  return c.signal
}

/**
 * provider 上填了 proxy 就走 undici 自己的 fetch + ProxyAgent。
 * 不能把 undici 的 ProxyAgent 传给 Node 全局 fetch（Node 26 会报 invalid onError method）。
 * agent.close() 放在回调结束之后 —— POST 响应体和返回 url 的下载都在回调里读完再关。
 */
async function withProviderFetch(p, fn) {
  const proxy = String(p?.proxy || '').trim()
  if (!proxy) return fn((url, init) => fetch(url, init))
  const { fetch: undiciFetch, ProxyAgent } = await import('undici')
  const agent = new ProxyAgent(proxy)
  try {
    return await fn((url, init) => undiciFetch(url, { ...init, dispatcher: agent }))
  } finally {
    try { await agent.close() } catch { /* ignore */ }
  }
}

async function agnesImage(p, { prompt, negative, width, height, signal, refImages = [], initImage, onProgress }) {
  const base = String(p.baseUrl || 'https://api.agnes-ai.cn/v1').replace(/\/+$/, '')
  const model = p.model || 'agnes-image-2.5-flash'
  const { ratio, tier } = agnesSize(width, height, p.sizeTier)
  const warnings = []

  const body = {
    model,
    prompt: negative ? `${prompt}\n\n不要出现：${negative}` : prompt,
    size: tier,
    ratio,
    extra_body: { response_format: 'url' },
  }
  const refs = initImage ? [initImage, ...refImages] : refImages
  if (refs.length) body.extra_body.image = refs.map(toDataUri)

  onProgress?.({ pct: 15, stage: '已提交，等出图' })
  return withProviderFetch(p, async (fetcher) => {
    const proxy = String(p.proxy || '').trim()
    const proxyHint = proxy ? `，已通过代理 ${proxy} 访问` : ''
    let res
    try {
      res = await fetcher(`${base}/images/generations`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${p.apiKey}` },
        body: JSON.stringify(body),
        signal: withTimeoutSignal(360000, signal),
      })
    } catch (e) {
      if (signal?.aborted) throw new Error('已取消')
      const why = e?.name === 'TimeoutError' ? '360 秒没响应' : (e?.message || String(e))
      throw new Error(`${p.label}：连不上 ${base}（${why}）${proxyHint}`)
    }
    let raw
    try {
      raw = await res.text()
    } catch (e) {
      if (signal?.aborted) throw new Error('已取消')
      throw new Error(`${p.label}：读取响应失败（${e?.message || e}）${proxyHint}`)
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(`${p.label}：API Key 无效或无权限（${res.status}）：${raw.slice(0, 300)}`)
    }
    if (res.status === 429 || res.status === 402) {
      throw new Error(`${p.label}：额度不足或限流（${res.status}）：${raw.slice(0, 300)}`)
    }
    if (!res.ok) {
      throw new Error(`${p.label} 出图失败 HTTP ${res.status}：${raw.slice(0, 300)}`)
    }
    let j
    try { j = JSON.parse(raw) } catch { throw new Error(`${p.label} 返回的不是 JSON：${raw.slice(0, 300)}`) }
    const item = j?.data?.[0]
    onProgress?.({ pct: 85, stage: '取回图片' })
    if (item?.b64_json) {
      const buffer = Buffer.from(String(item.b64_json), 'base64')
      return { buffer, ext: 'png', meta: { provider: p.label, warnings } }
    }
    const url = item?.url ? String(item.url) : ''
    if (!url) throw new Error(`${p.label} 没有返回图片`)
    let dl
    try {
      dl = await fetcher(url, { signal: withTimeoutSignal(60000, signal) })
    } catch (e) {
      if (signal?.aborted) throw new Error('已取消')
      const why = e?.name === 'TimeoutError' ? '60 秒没响应' : (e?.message || String(e))
      throw new Error(`${p.label}：下载图片失败（${why}）${proxyHint}`)
    }
    if (!dl.ok) throw new Error(`${p.label}：下载图片失败 HTTP ${dl.status}`)
    const buffer = Buffer.from(await dl.arrayBuffer())
    return { buffer, ext: guessExt(url), meta: { provider: p.label, url, warnings } }
  })
}

/**
 * 列出当前 ComfyUI 能用的模型，并带上架构 / 能力标签。
 * 界面用它来决定「这个模型能不能做图生图 / 参考编辑 / ControlNet」。
 */
export function describeLocalModels(files = []) {
  return files.map((file) => {
    const arch = archOfFile(file)
    return {
      file,
      arch,
      archLabel: arch ? archDef(arch).label : '未知',
      caps: arch ? archCapabilities(arch) : [],
      note: arch ? archDef(arch).note : '认不出架构，选中会报错',
      usable: Boolean(arch),
      // 2026-11-11：这个模型可勾选的生态（含是否已装）。渲染层拿它建多选栏。
      ecosystems: arch ? listEcosystems(file, { arch }) : [],
    }
  })
}

/** 给 main.js 的 IPC 用：按模型文件列生态（含已装判定）。 */
export function ecosystemsForModel(modelFile) {
  return listEcosystems(modelFile)
}

/** 本地文件 → data URI（参考图都用这个格式喂给服务端）。 */
function toDataUri(filePath) {
  const buf = readFileSync(filePath)
  const ext = String(filePath).split('.').pop().toLowerCase()
  const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png'
  return `data:${mime};base64,${buf.toString('base64')}`
}

// ---------------------------------------------------------------- openai-images

/** gpt-image 系列只认这三档尺寸，乱填会被上游 400 拒掉。按画幅比例就近取。 */
function gptImageSize(width, height) {
  const ratio = width / height
  if (ratio > 1.2) return '1536x1024'
  if (ratio < 0.83) return '1024x1536'
  return '1024x1024'
}

async function openaiImages(p, { prompt, negative, width, height, seed, signal, refImages = [], initImage, onProgress }) {
  // nano-banana 系（SSLL 的 nano-banana-pro）走 chat 端点出图，
  // 和 /images/generations 完全是两条路，先分流出去。
  if (/nano-banana/i.test(String(p.model || ''))) {
    return openaiChatImage(p, { prompt, negative, width, height, signal, refImages, initImage, onProgress })
  }
  // 各家对「尺寸」的字段名不一样：OpenAI / 智谱 / 火山方舟用 size，
  // 硅基流动用 image_size，且把张数叫 batch_size。
  // 判定顺序：provider 上显式写的 sizeParam → 按 baseUrl 猜 → 默认 size。
  const sf = String(p.baseUrl || '').includes('siliconflow')
  // 火山方舟（豆包 Seedream）也是国内服务，水印同样由服务端加。
  const ark = String(p.baseUrl || '').includes('ark.cn-beijing.volces.com')
  const sizeParam = p.sizeParam || (sf ? 'image_size' : 'size')

  const body = {
    model: p.model,
    prompt: sf ? prompt : negative ? `${prompt}\n\nNegative: ${negative}` : prompt,
    n: 1,
    // gpt-image 系不认任意尺寸，只有 1024² / 1536×1024 / 1024×1536 三档。
    [sizeParam]: /^gpt-image/i.test(String(p.model || '')) ? gptImageSize(width, height) : `${width}x${height}`,
  }
  if (/^gpt-image/i.test(String(p.model || ''))) {
    // 中转站默认返 url，而 url 可能指向上游内网地址（实测 SSLL 给过 10.0.4.34:3000），
    // 公网连不上会一直卡到超时。要 b64 让图片直接随响应体回来。
    body.response_format = 'b64_json'
  }
  if (ark) {
    // 方舟要求 921600 像素起（约 1024×900）。2.35:1 这类细长画幅按原尺寸会被 400 拒掉，
    // 等比放大到刚过线再让上游缩，比报错让用户猜要好。
    const MIN_AREA = 921600
    if (width * height < MIN_AREA) {
      // 放大 6% 的余量：取整到 8 的倍数会吃掉几十像素，卡在线上会被拒。
      const k = Math.sqrt((MIN_AREA * 1.06) / (width * height))
      const w = Math.round((width * k) / 8) * 8
      const h = Math.round((height * k) / 8) * 8
      body[sizeParam] = `${w}x${h}`
    }
  }
  if (sf) {
    body.batch_size = 1
    // 硅基支持独立的 negative_prompt，比塞进正向提示词里干净得多。
    if (negative) body.negative_prompt = negative
  }
  if (sf || ark) {
    // 国内合规水印默认是开的。硅基实测关不掉（只能后期裁），
    // 方舟这个参数是有效的，关掉就不用裁了。
    body.watermark = false
  }
  if (seed !== undefined && seed !== null) body.seed = seed

  // 参考图：硅基和方舟都收 `image` 字段（实测 data URI 可用）。
  // 硅基要 *-Edit 系列模型；方舟 Seedream 5.0 直接吃。
  // 其它家暂不支持，忽略但把情况写进 meta.warnings，界面能提示。
  //
  // 2026-12-01（用户 m01148）：原来写死 `toDataUri(refs[0])` —— 只喂第一张。
  // 但 Seedream 4.0+ 官方文档写明 image 可以传**数组**（参考图 + 出图 ≤ 15 张），
  // 硅基的 Qwen-Image-Edit 也是 3 张槽位。按当前**模型**的上限装几张
  // （core/model-refcap.js，没登记过的新模型靠名字家族推断）。
  const refs = initImage ? [initImage, ...refImages] : refImages
  const warnings = []
  if (refs.length) {
    if (sf || ark) {
      let cap = 1
      try {
        const c = refCapOf({ kind: 'image', providerId: p.id || '', model: p.model || '' })
        const n = Number(c?.max)
        if (Number.isFinite(n) && n >= 0) cap = Math.floor(n)
      } catch {
        cap = 1
      }
      // cap 是 0（这条通路不吃图）时仍按 1 试：有些模型只是没登记，别因为推断把它饿死。
      const use = Math.max(1, Math.min(cap || 1, refs.length))
      const picked = refs.slice(0, use)
      body.image = picked.length === 1 ? toDataUri(picked[0]) : picked.map((f) => toDataUri(f))
      if (refs.length > use) {
        warnings.push(`参考图给了 ${refs.length} 张，当前模型只吃 ${use} 张，多出来的会被丢掉`)
      }
    } else {
      warnings.push(`${p.label} 不支持参考图，这张按纯文字描述出图`)
    }
  }

  onProgress?.({ pct: 15, stage: '已提交，等出图' })
  const res = await fetch(`${p.baseUrl.replace(/\/+$/, '')}/images/generations`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${p.apiKey}`,
    },
    body: JSON.stringify(body),
    signal,
  })
  onProgress?.({ pct: 85, stage: '取回图片' })

  if (!res.ok) {
    const t = await res.text().catch(() => '')
    throw new Error(`${p.label} 返回 ${res.status}：${t.slice(0, 400)}`)
  }

  const data = await res.json()
  const item = data?.data?.[0]
  if (!item) throw new Error(`${p.label} 没有返回图片`)

  if (item.b64_json) {
    return { buffer: Buffer.from(item.b64_json, 'base64'), ext: 'png', meta: { provider: p.label, warnings } }
  }
  if (item.url) {
    // 内网地址（上游把图存在自己机房里）公网一定连不上，直接说清楚，别让用户干等。
    if (/^https?:\/\/(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(item.url)) {
      throw new Error(
        `${p.label} 返回的是内网图片地址（${new URL(item.url).host}），公网下载不到。` +
          `换 gpt-image-2.6-flare 或给这家开启 b64 返回模式再试。`
      )
    }
    // 下载单独限时：上游图床慢的时候不该把整次生成拖死。
    const img = await fetch(item.url, { signal: signal || AbortSignal.timeout(60000) })
    if (!img.ok) throw new Error(`下载图片失败 ${img.status}`)
    const buf = Buffer.from(await img.arrayBuffer())
    return { buffer: buf, ext: guessExt(item.url), meta: { provider: p.label, url: item.url, warnings } }
  }
  throw new Error(`${p.label} 返回格式不认识`)
}

/**
 * chat 端点出图（nano-banana 系）。
 * 和 /images/generations 不同，上游把图塞进 assistant 的 content：
 * 可能是 markdown 图片、裸 URL，也可能直接给 data URI，所以统一用 extractChatImage 挖。
 */
async function openaiChatImage(p, { prompt, negative, width, height, signal, refImages = [], initImage, onProgress }) {
  const refs = initImage ? [initImage, ...refImages] : refImages
  const ratio = (width / height).toFixed(2)
  const text = [
    prompt,
    negative ? `\n\n不要出现：${negative}` : '',
    `\n\n按 ${width}x${height}（约 ${ratio}:1）的画面比例出图。`,
  ].join('')
  // 有参考图就走多模态 content。
  // 2026-12-01（用户 m01148）：原来写死 3 张。现在按当前模型的上限走
  // （core/model-refcap.js：nano-banana 系吃 1 张，Seedream 系能吃 10 张）。
  let chatCap = 3
  try {
    const c = refCapOf({ kind: 'image', providerId: p.id || '', model: p.model || '' })
    const n = Number(c?.max)
    if (Number.isFinite(n) && n > 0) chatCap = Math.floor(n)
  } catch {
    chatCap = 3
  }
  const content = refs.length
    ? [
        { type: 'text', text },
        ...refs.slice(0, chatCap).map((f) => ({ type: 'image_url', image_url: { url: toDataUri(f) } })),
      ]
    : text

  onProgress?.({ pct: 15, stage: '已提交，等出图' })
  const res = await fetch(`${String(p.baseUrl || '').replace(/\/+$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${p.apiKey}` },
    body: JSON.stringify({ model: p.model, messages: [{ role: 'user', content }], stream: false }),
    signal,
  })
  const raw = await res.text()
  if (!res.ok) throw new Error(`${p.label} 返回 ${res.status}：${raw.slice(0, 400)}`)
  let j
  try {
    j = JSON.parse(raw)
  } catch {
    throw new Error(`${p.label} 返回的不是 JSON：${raw.slice(0, 200)}`)
  }

  onProgress?.({ pct: 85, stage: '取回图片' })
  const msg = j?.choices?.[0]?.message ?? {}
  const found = extractChatImage(msg)
  if (!found) throw new Error(`${p.label} 没返回图片：${JSON.stringify(msg).slice(0, 400)}`)

  if (found.url) {
    const img = await fetch(found.url, { signal })
    if (!img.ok) throw new Error(`下载图片失败 ${img.status}`)
    return {
      buffer: Buffer.from(await img.arrayBuffer()),
      ext: guessExt(found.url),
      meta: { provider: p.label, url: found.url },
    }
  }
  return {
    buffer: Buffer.from(found.dataUri.slice(found.dataUri.indexOf(',') + 1), 'base64'),
    ext: 'png',
    meta: { provider: p.label },
  }
}

/** 从 assistant message 里挖第一张图：data URI 优先，其次 markdown 图片，最后裸 URL。 */
function extractChatImage(msg) {
  const parts = []
  const push = (v) => {
    if (typeof v === 'string' && v) parts.push(v)
  }
  push(msg?.content)
  if (Array.isArray(msg?.content)) {
    for (const c of msg.content) {
      push(c?.text)
      push(c?.image_url?.url)
      push(c?.image_url)
      push(c?.image)
    }
  }
  for (const im of Array.isArray(msg?.images) ? msg.images : []) {
    if (typeof im === 'string') push(im)
    else {
      push(im?.url)
      push(im?.image_url?.url)
      if (im?.b64_json) push(`data:image/png;base64,${im.b64_json}`)
    }
  }

  for (const s of parts) {
    const data = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/i.exec(s)
    if (data) return { dataUri: data[0] }
  }
  for (const s of parts) {
    const md = /!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/.exec(s)
    if (md) return { url: md[1] }
    const bare = /https?:\/\/[^\s)"'<>]+?\.(?:png|jpe?g|webp)(?:\?[^\s)"'<>]*)?/i.exec(s)
    if (bare) return { url: bare[0] }
  }
  return null
}

// ---------------------------------------------------------------- dashscope 多模态（qwen-image）

/**
 * 百炼的多模态生图端点：同步返回，一次一张。
 * 和下面的 wanx 异步端点不是一回事 —— qwen-image-2.0 只认这个。
 */
async function dashscopeMm(p, { prompt, negative, width, height, seed, signal, refImages = [], initImage, onProgress }) {
  const text = [prompt, negative ? `\n\n不要出现：${negative}` : ''].join('')
  // 多模态端点可以塞参考图；只有第一张（角色锚点最重要，挑的也是最合适的那张视图）。
  // 转视角时底图在 initImage 里，必须排第一，否则这张图等于没送出去。
  const refs = initImage ? [initImage, ...refImages] : refImages
  const content = refs.length
    ? [{ image: toDataUri(refs[0]) }, { text }]
    : [{ text }]
  const r = await fetch(`${p.baseUrl.replace(/\/+$/, '')}/services/aigc/multimodal-generation/generation`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${p.apiKey}` },
    body: JSON.stringify({
      model: p.model,
      input: { messages: [{ role: 'user', content }] },
      parameters: { size: `${width}*${height}`, n: 1, prompt_extend: false, watermark: false },
    }),
    signal,
  })
  const j = await r.json().catch(() => null)
  if (!r.ok) {
    const msg = j?.message ? `${j.code ?? r.status} ${j.message}` : `HTTP ${r.status}`
    throw new Error(`${p.label} 出图失败：${msg}`)
  }
  const url = j?.output?.choices?.[0]?.message?.content?.find?.((c) => c.image)?.image
  if (!url) throw new Error(`${p.label} 没有返回图片地址`)
  const img = await fetch(url, { signal })
  if (!img.ok) throw new Error(`${p.label} 图片下载失败 HTTP ${img.status}`)
  return {
    buffer: Buffer.from(await img.arrayBuffer()),
    ext: guessExt(url),
    meta: { provider: p.label, warnings: [] },
  }
}

// ---------------------------------------------------------------- dashscope

async function dashscope(p, { prompt, negative, width, height, seed, signal, refImages = [], initImage, onProgress }) {
  const body = {
    model: p.model,
    input: { prompt },
    parameters: {
      size: `${width}*${height}`,
      n: 1,
      ...(negative ? { negative_prompt: negative } : {}),
      ...(seed !== undefined && seed !== null ? { seed } : {}),
    },
  }
  // wanx 系列的文生图端点没有参考图输入；标出来让界面能提示，
  // 不然用户会以为「出了立绘就该长得一样」。
  const refs = initImage ? [initImage, ...refImages] : refImages
  const warnings = []
  if (refs.length) warnings.push(`${p.label} 的这条通路不支持参考图，这张按纯文字描述出图`)

  const submit = await fetch(`${p.baseUrl.replace(/\/+$/, '')}/services/aigc/text2image/image-synthesis`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${p.apiKey}`,
      'X-DashScope-Async': 'enable',
    },
    body: JSON.stringify(body),
    signal,
  })

  if (!submit.ok) {
    const t = await submit.text().catch(() => '')
    throw new Error(`${p.label} 提交失败 ${submit.status}：${t.slice(0, 400)}`)
  }

  const s = await submit.json()
  const taskId = s?.output?.task_id
  if (!taskId) throw new Error(`${p.label} 没拿到 task_id`)

  // 轮询
  const deadline = Date.now() + 5 * 60 * 1000
  while (Date.now() < deadline) {
    await sleep(2500)
    const q = await fetch(`${p.baseUrl.replace(/\/+$/, '')}/tasks/${taskId}`, {
      headers: { authorization: `Bearer ${p.apiKey}` },
      signal,
    })
    if (!q.ok) continue
    const qd = await q.json()
    const st = qd?.output?.task_status
    if (st === 'SUCCEEDED') {
      const url = qd?.output?.results?.[0]?.url
      if (!url) throw new Error(`${p.label} 成功但没有图片地址`)
      const img = await fetch(url, { signal })
      const buf = Buffer.from(await img.arrayBuffer())
      return { buffer: buf, ext: guessExt(url), meta: { provider: p.label, taskId, warnings } }
    }
    if (st === 'FAILED') {
      throw new Error(`${p.label} 生成失败：${JSON.stringify(qd?.output ?? {}).slice(0, 300)}`)
    }
  }
  throw new Error(`${p.label} 超时（5 分钟）`)
}

/**
 * 万相通用图像编辑（wanx2.1-imageedit）。
 *
 * 和上面的 dashscope() 是**两套东西**，别混：
 *   dashscope()            /services/aigc/text2image/image-synthesis  —— 只有 prompt，无图片入参
 *   dashscopeImageEdit()   /services/aigc/image2image/image-synthesis —— base_image_url + function + prompt
 *
 * 关键差异（2026-11-09 按官方文档核对）：
 *   · input.function 必填，决定「怎么改」：description_edit（指令式增改，我们最常用）
 *     / description_edit_with_mask（局部重绘，要 mask）/ stylization_all（整图风格化）
 *     / remove_watermark（去文字）
 *   · base_image_url 只收**一张**图，支持公网 URL / data URI / file:// 本地路径
 *   · parameters.strength 0~1 控制改动幅度（越小越像原图），正好对上 img2img 的 denoise
 *
 * ⚠ 官方文档写明：本模型**仅华北2（北京）地域**可用，必须用该地域的 API Key。
 * 我们的 baseUrl 就是 dashscope.aliyuncs.com（北京），符合要求。
 */
async function dashscopeImageEdit(p, { prompt, negative, width, height, signal, refImage, strength, onProgress }) {
  const warnings = []

  // function 选择：默认走「指令编辑」——它支持「给她换一件红裙子」这类增改，
  // 正是角色换装/分镜改图要的语义。整图风格化会重塑画面，不适合锁人物。
  const fn = p.editFunction || 'description_edit'

  const input = {
    function: fn,
    prompt: negative ? `${prompt}。不要出现：${negative}` : prompt,
    base_image_url: toDataUri(refImage),
  }
  const parameters = {
    n: 1,
    // strength 越小越接近原图。不传时官方默认 0.5，这里显式给，
    // 并且把 img2img 的 denoise 语义接过来（denoise 越低 = strength 越低 = 越像原图）。
    strength: Number.isFinite(strength) ? Math.min(1, Math.max(0, strength)) : 0.5,
  }
  if (width && height) parameters.size = `${width}*${height}`

  onProgress?.({ pct: 10, stage: '已提交万相图像编辑，等出图' })
  const submit = await fetch(`${p.baseUrl.replace(/\/+$/, '')}/services/aigc/image2image/image-synthesis`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${p.apiKey}`,
      'X-DashScope-Async': 'enable',
    },
    body: JSON.stringify({ model: p.model || 'wanx2.1-imageedit', input, parameters }),
    signal,
  })

  if (!submit.ok) {
    const t = await submit.text().catch(() => '')
    // 欠费是最常见的失败，单独给出人话提示，别让用户对着 400 猜
    if (/Arrearage|overdue/i.test(t)) {
      throw new Error(`${p.label} 账号欠费（阿里云百炼返回 Arrearage）。去 https://bailian.console.aliyun.com/ 充值后重试。`)
    }
    throw new Error(`${p.label} 提交失败 ${submit.status}：${t.slice(0, 400)}`)
  }

  const s = await submit.json()
  const taskId = s?.output?.task_id
  if (!taskId) throw new Error(`${p.label} 没拿到 task_id：${JSON.stringify(s).slice(0, 300)}`)

  onProgress?.({ pct: 25, stage: '排队中' })
  const deadline = Date.now() + 5 * 60 * 1000
  let lastPct = 25
  while (Date.now() < deadline) {
    await sleep(2500)
    const q = await fetch(`${p.baseUrl.replace(/\/+$/, '')}/tasks/${taskId}`, {
      headers: { authorization: `Bearer ${p.apiKey}` },
      signal,
    })
    if (!q.ok) continue
    const qd = await q.json()
    const st = qd?.output?.task_status
    if (st === 'SUCCEEDED') {
      const url = qd?.output?.results?.[0]?.url
      if (!url) throw new Error(`${p.label} 成功但没有图片地址`)
      const img = await fetch(url, { signal })
      const buf = Buffer.from(await img.arrayBuffer())
      return {
        buffer: buf,
        ext: guessExt(url),
        meta: {
          provider: p.label,
          model: p.model || 'wanx2.1-imageedit',
          taskId,
          editFunction: fn,
          // 这条通道**确实用上了**参考图（不是静默丢弃），记下来供界面核对
          refUsed: true,
          ...(warnings.length ? { warnings } : {}),
        },
      }
    }
    if (st === 'FAILED') {
      const o = qd?.output ?? {}
      throw new Error(`${p.label} 生成失败：${JSON.stringify(o).slice(0, 300)}`)
    }
    // RUNNING / PENDING —— 往上推一点进度，别让进度条定在 25%
    lastPct = Math.min(85, lastPct + 6)
    onProgress?.({ pct: lastPct, stage: st === 'RUNNING' ? '正在改图' : '排队中' })
  }
  throw new Error(`${p.label} 超时（5 分钟）`)
}

// ---------------------------------------------------------------- comfyui

async function comfyui(
  p,
  { prompt, negative, width, height, seed, signal, refImages = [], onProgress, initImage, denoise, controlnet, layout, identityPrompt = '', ecosystem = [], post },
) {
  const base = p.baseUrl.replace(/\/+$/, '')
  const warnings = []
  const ecoIds = Array.isArray(ecosystem) ? ecosystem : []
  // Qwen-Image-Edit-2511 内置社区 LoRA：提示词预设开关（真实打光 / 新视角）。
  // 官方已把能力合进 GGUF 底座，这里只往 prompt 追加触发描述，不下载任何权重。
  if (ecoIds.length) prompt = applyPromptPresets(prompt, ecoIds)

  // ---- 认出这是哪个架构。认不出来就明确报错，绝不按 SDXL 硬跑（会出鬼图）。
  const arch = archOfFile(p.model)
  if (!arch) {
    throw new Error(
      `这个模型文件认不出架构：${p.model}\n` +
        '工坊目前支持：SDXL / SD3.5 / FLUX.2 / FLUX.1 Kontext / Krea 2 / Qwen-Image / Qwen-Image-Edit / Z-Image / Z-Image GGUF / Anima / NewBie / MOSS-Image / MiniMax H3 Image。\n' +
        '解决办法：在 core/image-arch.js 的 FILE_TO_ARCH 里加一行映射。',
    )
  }
  const def = archDef(arch)

  // ---- MOSS 的 JSON 布局草稿：坐标换算必须在这里做，不能让文本模型自己算
  //   （模型算坐标必错；官方 skill 也明写 The model should never calculate these values itself）
  if (layout) {
    if (arch !== 'moss') {
      warnings.push(`这个通道（${def.label}）不支持 JSON 布局，已忽略 layout 参数`)
    } else {
      try {
        prompt = compileLayout(layout)
      } catch (e) {
        throw new Error(`布局草稿编译失败：${e.message}`)
      }
    }
  }

  // ---- 参考图 / 底图上传。ComfyUI 只能读它自己 input 目录里的文件。
  //
  // 三条路的语义不一样，别混：
  //   edit 类（qwenEdit / flux2）  参考图是「给模型看的身份依据」，不是画布
  //   img2img（显式传 initImage）  底图是「画布」，低降噪重画
  //   都不支持（SD3.5 / Z-Image / Anima / NewBie） 参考图只能丢掉，如实告警
  let initImageName = null
  const caps = archCapabilities(arch)
  const canSee = caps.includes('edit')
  // 勾了「控制图锁构图与姿势」时，Z-Image 的参考图要当控制图用（不是身份参考），
  // 必须先算出来，下面参考图分支才不会把它丢掉。
  // 2026-11-11：zimage（int8 safetensors）与 zimageGguf（q4 gguf）是同一个 Z-Image
  // 的两种权重格式；Fun CN 是在 UNET 上打 ModelPatch，两种格式都通用。
  const funCnOn = ecoIds.includes('funControlnet') && (arch === 'zimage' || arch === 'zimageGguf')

  if (initImage && canSee) {
    // 显式 img2img：底图必须走 VAEEncode 当起始 latent
    initImageName = await uploadImageToComfy(base, initImage, signal)
    if (!initImageName) throw new Error('底图上传失败：ComfyUI 的 input 目录写不进去')
  } else if (initImage && !canSee) {
    // SDXL 这类没有 edit 能力的：img2img 仍然能做（VAEEncode 是通用节点）
    initImageName = await uploadImageToComfy(base, initImage, signal)
    if (!initImageName) throw new Error('底图上传失败：ComfyUI 的 input 目录写不进去')
  }

  // 参考图（角色卡）：只有 edit 类架构真的能用。
  //
  // 上限**按架构算**，不写死 3（2026-12-01 用户 m01148）：
  //   Qwen-Edit 只有 image1/2/3 三个槽 → 3
  //   MiniMax H3 Image 用 <Picture N> 点名 → 16
  //   FLUX.2 / MOSS 走 ReferenceLatent / autogrow → 更多
  //   SD 系压根没有图片输入口 → 0
  // 写死 3 的后果是：选了能吃 16 张的模型，喂第 4 张开始被静默丢掉，
  // 用户以为「参考了 6 张」，实际只吃到 3 张，脸当然对不上。
  const refCap = Math.max(0, Number(def.maxRefs ?? 3))
  let refImageNames = []
  // 增强链配置（2026-12-23）：调用方显式传的 post 优先，否则读通道配置 p.post
  const postOpt = { ...(p.post && typeof p.post === 'object' ? p.post : {}), ...(post && typeof post === 'object' ? post : {}) }
  let ipSpec = null
  if (refImages.length) {
    if (arch === 'sdxl' && postOpt.ipAdapter !== false) {
      // SDXL 不吃「参考编辑」，但可以用 IPAdapter 把参考图当身份锚挂到模型上
      const n = await uploadImageToComfy(base, refImages[0], signal)
      if (n) {
        ipSpec = { imageName: n, weight: Number(postOpt.ipAdapterWeight ?? 0.75) }
        warnings.push(`参考图走 IPAdapter 身份锚（权重 ${ipSpec.weight}）`)
      }
      if (refImages.length > 1) warnings.push('IPAdapter 只用第一张参考图（其余忽略）')
    } else if (canSee && refCap > 0) {
      for (const f of refImages.slice(0, refCap)) {
        const n = await uploadImageToComfy(base, f, signal)
        if (n) refImageNames.push(n)
      }
      if (refImages.length > refCap) {
        warnings.push(`参考图给了 ${refImages.length} 张，${def.label} 只有 ${refCap} 个槽位，只用了前 ${refCap} 张`)
      }
      if (arch === 'moss') {
        warnings.push(`MOSS 编辑模式：拿 ${refImageNames.length} 张参考图当身份依据，构图会跟着参考图走 —— 换机位/换景别可能被锁死`)
      }
    } else if (funCnOn) {
      // Z-Image 不吃「身份参考图」，但勾了 Fun CN 时这张图是控制图，得留着
      // 传给 QwenImageDiffsynthControlnet 的 image 口（锁构图/姿势）。
      for (const f of refImages.slice(0, 1)) {
        const n = await uploadImageToComfy(base, f, signal)
        if (n) refImageNames.push(n)
      }
      warnings.push('参考图已作为 Z-Image Fun ControlNet 的控制图（锁构图/姿势），不是身份参考')
    } else {
      warnings.push(`${def.label} 不吃参考图，这张按纯文字描述出图（角色可能对不上）`)
    }
  }

  // ---- ControlNet / 生态控制图
  // 2026-11-11 新增：Z-Image Fun ControlNet Union 2.1 走 ModelPatchLoader，
  // 和 SDXL 的 ControlNetApplyAdvanced 是两套东西。勾选「控制图锁构图与姿势」
  // 才会挂节点；控制图复用「照现有改」的底图 or 第一张参考图。
  let cnSpec = null
  if (funCnOn) {
    let cnImg = null
    if (controlnet?.image) {
      cnImg = await uploadImageToComfy(base, controlnet.image, signal)
    } else if (initImageName) {
      cnImg = initImageName
    } else if (refImageNames[0]) {
      cnImg = refImageNames[0]
    }
    if (cnImg) {
      cnSpec = {
        funControlnet: true,
        patchFile: FUN_CN_FILE,
        imageName: cnImg,
        strength: controlnet?.strength ?? 1.0,
      }
      warnings.push('Z-Image Fun ControlNet 已生效：控制图锁构图/姿势')
    } else {
      warnings.push('勾了「控制图锁构图与姿势」但没给控制图，这张按普通出图跑了')
    }
    // 关键：控制图只喂 Fun CN 节点。Z-Image 没有 edit 能力，若把这张图
    // 同时留作 initImageName，buildImageGraph 会拿它 VAEEncode 当起始 latent，
    // 变成「低清重绘」，把 Fun CN 的「空 latent + 锁构图」语义整个破坏。
    initImageName = null
  } else if (controlnet?.image || controlnet?.type) {
    if (arch !== 'sdxl') {
      warnings.push(`ControlNet 目前只有 SDXL 权重，${def.label} 这张没走 ControlNet`)
    } else {
      const cnFile = controlnet.file || 'controlnet-union-sdxl-promax.safetensors'
      let cnImage = controlnet.image ? await uploadImageToComfy(base, controlnet.image, signal) : null
      if (!cnImage && controlnet.type) {
        cnImage = await runPreprocessor(base, controlnet.type, initImageName, signal)
      }
      if (cnImage) {
        cnSpec = { file: cnFile, imageName: cnImage, strength: controlnet.strength ?? 0.85, type: controlnet.type }
      } else {
        warnings.push('ControlNet 没有可用的控制图，这张按普通出图跑了')
      }
    }
  }

  // ---- 采样参数：这里有个坑，必须按架构分。
  //
  // config.image.providers.comfyui 里的 steps/cfg/sampler 是**为 SDXL 调的**
  // （28 步 / CFG 5 / euler_ancestral）。把它无脑套到别的架构上会出事：
  //   FLUX.2 Klein  是蒸馏版，CFG 必须 1，标称 4 步；给 CFG 5 会直接糊成噪点
  //   Z-Image-Turbo 8 步、CFG 1
  //   Anima         30 步、CFG 4
  //   Qwen-Image    20 步左右
  // 所以只有当用户在配置里**为该架构单独写过**时才采用，否则用架构默认值。
  // 配置项形如 provider.archParams = { zimage:{steps:10}, flux2:{cfg:1.2} }。
  const tuned = p.archParams?.[arch] || {}
  // 单文件 checkpoint 的参数模板（Juggernaut / NoobAI / Pony …）优先于通道通用配置
  // （通道里那套 28 步 / CFG 5 是给 SDXL 的通用值，不如各家自己的起点合适）；
  // archParams[arch] 显式写过的仍然最优先。
  const ckTune = arch === 'sdxl' ? checkpointTuning(p.model) : null
  // 只有 SDXL 家族沿用老配置，其它架构一律用架构默认（免得 SDXL 参数串味）
  const legacyOk = arch === 'sdxl' || arch === 'sd35'
  // ---- 增强链（2026-12-23）：按架构能力过滤掉不适用的项，并如实告警
  const sup = postSupport(arch)
  const effPost = { ...postOpt }
  if (!sup.face) { if (effPost.face) warnings.push(`${def.label} 走的是自定义采样器，修脸不适用（已跳过）`); delete effPost.face }
  if (!sup.hand) { if (effPost.hand) warnings.push(`${def.label} 走的是自定义采样器，修手不适用（已跳过）`); delete effPost.hand }
  if (!sup.usdu) { if (effPost.usdu) warnings.push(`${def.label} 不支持 USDU 重绘放大（已跳过）`); delete effPost.usdu }
  const wantPost = ['upscale', 'face', 'hand', 'usdu'].some((k) => Boolean(effPost[k]))
  const enhanceOpt = wantPost ? effPost : false
  if (wantPost) {
    const parts = []
    if (effPost.usdu) parts.push(`USDU ${Number(effPost.upscaleBy) > 0 ? Number(effPost.upscaleBy) : 2}x`)
    else if (effPost.upscale) parts.push(`高清放大 ${Number(effPost.upscaleBy) > 0 ? Number(effPost.upscaleBy) : 2}x`)
    if (effPost.face) parts.push('修脸')
    if (effPost.hand) parts.push('修手')
    warnings.push(`增强链：${parts.join(' → ')}`)
  }

  const graph = buildImageGraph({
    arch,
    modelFile: p.model,
    prompt,
    negative,
    identityPrompt,
    width,
    height,
    seed: seed ?? Math.floor(Math.random() * 1e9),
    steps: tuned.steps ?? ckTune?.steps ?? (legacyOk ? p.steps : undefined),
    cfg: tuned.cfg ?? ckTune?.cfg ?? (legacyOk ? p.cfg : undefined),
    sampler: tuned.sampler ?? ckTune?.sampler ?? (legacyOk ? p.sampler : undefined),
    scheduler: tuned.scheduler ?? ckTune?.scheduler ?? (legacyOk ? p.scheduler : undefined),
    clipSkip: tuned.clipSkip ?? ckTune?.clipSkip,
    initImageName,
    // 角色卡参考图（0-3 张）。Qwen-Edit 依次接 image1/2/3，FLUX.2 拼成 ReferenceLatent 链。
    refImages: refImageNames,
    denoise,
    controlnet: cnSpec,
    ipAdapter: ipSpec,
    enhance: enhanceOpt,
    ecosystem: ecoIds,
  })
  if (initImageName) warnings.push(`图生图模式，降噪 ${denoise ?? 0.5}（越低越接近原图）`)
  // Fun CN 上面已经报过一条更准确的，别再叠一条「自定义控制图」把人搞混
  if (cnSpec && !cnSpec.funControlnet) warnings.push(`ControlNet 已生效：${cnSpec.type || '自定义控制图'}`)

  const submit = await fetch(`${base}/prompt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: graph }),
    signal,
  })
  if (!submit.ok) {
    const t = await submit.text().catch(() => '')
    throw new Error(`ComfyUI 提交失败 ${submit.status}：${t.slice(0, 400)}`)
  }
  const { prompt_id: pid } = await submit.json()
  onProgress?.({ pct: 10, stage: '已提交，排队中' })

  // 不同架构的耗时差三个数量级，不能再用一个 5 分钟死线：
  //   SDXL        20-40 秒
  //   Z-Image     30-60 秒（8 步）
  //   FLUX.2      2-4 分钟（4 步但 4B + 大 latent）
  //   Qwen-Image  3-8 分钟（20B，8G 卡靠 CPU 搬权重，最慢会到十几分钟）
  // 按架构给预算，并且**一直在等**（ComfyUI 队列里的活不该被我们主动掐掉）。
  const BUDGET_MIN = {
    sdxl: 5,
    sd35: 6,
    zimage: 6,
    zimageGguf: 8,
    anima: 6,
    newbie: 8,
    flux2: 12,
    flux1kontext: 25,
    qwen: 25,
    qwenEdit: 25,
    // MOSS：50 步 + 9B 文本编码器，8G 卡要搬权重，比 Qwen 还慢一点
    moss: 30,
  }
  // 增强链（放大 + 修脸 + 修手）在 8G 卡上是「模型卸载 → 重载 → 再采样」，
  // 实测 10 步 + 放大 + 修脸 + 修手就要 5 分钟以上，预算得跟着加，不然会被自己的超时掐掉
  const budgetMin = (BUDGET_MIN[arch] ?? 10) + (wantPost ? 12 : 0)
  const expectMs = { sdxl: 30000, sd35: 40000, zimage: 45000, zimageGguf: 180000, anima: 50000, newbie: 70000, flux2: 150000, flux1kontext: 300000, qwen: 300000, qwenEdit: 300000, moss: 420000 }[arch] ?? 60000
  const t0 = Date.now()
  const deadline = t0 + budgetMin * 60 * 1000
  let lastStage = ''
  while (Date.now() < deadline) {
    await sleep(1500)
    const waited = Date.now() - t0
    // 进度只增不减：换模型后台排队时 waited 会超过 expectMs，封顶 90% 别倒退
    const pct = Math.min(90, 10 + Math.round((waited / expectMs) * 80))
    const st = waited > expectMs ? `生成中 ${Math.round(waited / 1000)}s（${def.label} 较慢，耐心等）` : `生成中 ${Math.round(waited / 1000)}s`
    if (st !== lastStage) {
      lastStage = st
      onProgress?.({ pct, stage: st })
    }
    const h = await fetch(`${base}/history/${pid}`, { signal })
    if (!h.ok) continue
    const hd = await h.json()
    const entry = hd?.[pid]
    if (!entry) continue
    if (entry.status?.status_str === 'error') {
      throw new Error(`ComfyUI 生成失败：${JSON.stringify(entry.status).slice(0, 300)}`)
    }
    // 已结束但没图 = 节点跑通了却没产物，别傻等到超时
    if (entry.status?.completed === false) continue
    const outs = entry.outputs
    if (outs) {
      for (const nodeId of Object.keys(outs)) {
        const imgs = outs[nodeId]?.images
        if (imgs?.length) {
          const im = imgs[0]
          const q = new URLSearchParams({
            filename: im.filename,
            subfolder: im.subfolder ?? '',
            type: im.type ?? 'output',
          })
          const v = await fetch(`${base}/view?${q}`, { signal })
          const buf = Buffer.from(await v.arrayBuffer())
          return { buffer: buf, ext: 'png', meta: { provider: 'ComfyUI', arch, promptId: pid, filename: im.filename, warnings } }
        }
      }
    }
  }
  throw new Error(
    `ComfyUI 超时（${budgetMin} 分钟）。${def.label} 在 8G 显存上可能确实需要更久：` +
      '① 看 ComfyUI 那个黑窗口里是不是还在跑；② 用 fast 档或换更小的模型；③ 关掉占显存的其它程序。',
  )
}

/**
 * 把本地图片上传到 ComfyUI 的 input 目录，返回它给的文件名。
 * ComfyUI 的 LoadImage 只能读自己 input 下、或 output 下（带 type 标记）的文件，
 * 直接给它绝对路径读不到。
 */
async function uploadImageToComfy(base, filePath, signal) {
  let buf
  try {
    buf = readSync(filePath)
  } catch (e) {
    throw new Error(`读不到底图：${path.basename(String(filePath))}（${e.message}）`)
  }
  const fd = new FormData()
  const name = `manju_in_${Date.now()}_${path.basename(filePath).replace(/[^\w.-]/g, '_')}`
  fd.append('image', new Blob([buf]), name)
  // overwrite=true：同名复用不会每次堆一份垃圾
  fd.append('overwrite', 'true')
  const r = await fetch(`${base}/upload/image`, { method: 'POST', body: fd, signal })
  if (!r.ok) {
    const t = await r.text().catch(() => '')
    throw new Error(`上传底图到 ComfyUI 失败 ${r.status}：${t.slice(0, 200)}`)
  }
  const j = await r.json()
  // 有 subfolder 时要带上，否则 LoadImage 找不到
  return j?.subfolder ? `${j.subfolder}/${j.name}` : j?.name || null
}

/**
 * 跑一次控制图预处理（canny / depth / lineart），返回产出图在 ComfyUI input 里的名字。
 * ComfyUI 的预处理器把结果存进 output 目录，LoadImage 读 input 目录读不到，
 * 所以这里要再 upload 一次把它搬过去。
 */
async function runPreprocessor(base, type, sourceName, signal) {
  if (!sourceName) return null
  const graph = buildPreprocessorGraph({ type, imageName: sourceName })
  const submit = await fetch(`${base}/prompt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: graph }),
    signal,
  })
  if (!submit.ok) return null
  const { prompt_id: pid } = await submit.json()
  const deadline = Date.now() + 3 * 60 * 1000
  while (Date.now() < deadline) {
    await sleep(1000)
    const h = await fetch(`${base}/history/${pid}`, { signal })
    if (!h.ok) continue
    const entry = (await h.json())?.[pid]
    if (!entry?.outputs) continue
    for (const nodeId of Object.keys(entry.outputs)) {
      const imgs = entry.outputs[nodeId]?.images
      if (!imgs?.length) continue
      const im = imgs[0]
      // 从 /view 取回来，再作为新文件上传到 input
      const q = new URLSearchParams({ filename: im.filename, subfolder: im.subfolder ?? '', type: im.type ?? 'output' })
      const v = await fetch(`${base}/view?${q}`, { signal })
      const buf = Buffer.from(await v.arrayBuffer())
      const fd = new FormData()
      const nm = `manju_cn_${Date.now()}.png`
      fd.append('image', new Blob([buf]), nm)
      fd.append('overwrite', 'true')
      const up = await fetch(`${base}/upload/image`, { method: 'POST', body: fd, signal })
      if (!up.ok) return null
      const uj = await up.json()
      return uj?.subfolder ? `${uj.subfolder}/${uj.name}` : uj?.name || null
    }
  }
  return null
}

/**
 * 「一键优化」后端：把一张已落盘的图送本地 ComfyUI，过 2 倍放大 + 轻度锐化，取回终稿。
 *
 * 只有 LoadImage → ImageScaleBy → ImageSharpen → SaveImage 四个内置节点，
 * 不加载任何大模型、不重采样、不花额度。整条链只有一个 SaveImage，
 * 所以「遍历 outputs 找第一个 images」不会拿回中间图。
 */
export async function enhanceImageViaComfy(base, filePath, signal) {
  let root = String(base || '')
  while (root.endsWith('/')) root = root.slice(0, -1)
  if (!root) throw new Error('ComfyUI 地址是空的')
  const imageName = await uploadImageToComfy(root, filePath, signal)
  if (!imageName) throw new Error('上传要优化的图到 ComfyUI 没拿到文件名')
  const graph = buildEnhanceGraph({ imageName })
  const submit = await fetch(`${root}/prompt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: graph }),
    signal,
  })
  if (!submit.ok) {
    const t = await submit.text().catch(() => '')
    throw new Error(`ComfyUI 提交优化工作流失败 ${submit.status}：${t.slice(0, 200)}`)
  }
  const j = await submit.json()
  const pid = j?.prompt_id
  if (!pid) throw new Error('ComfyUI 没返回 prompt_id')
  const deadline = Date.now() + 3 * 60 * 1000
  while (Date.now() < deadline) {
    await sleep(1000)
    const h = await fetch(`${root}/history/${pid}`, { signal })
    if (!h.ok) continue
    const entry = (await h.json())?.[pid]
    if (!entry) continue
    if (entry.status?.status_str === 'error') {
      throw new Error(`ComfyUI 优化失败：${JSON.stringify(entry.status).slice(0, 300)}`)
    }
    const outs = entry.outputs
    if (!outs) continue
    for (const nodeId of Object.keys(outs)) {
      const imgs = outs[nodeId]?.images
      if (!imgs?.length) continue
      const im = imgs[0]
      const q = new URLSearchParams({
        filename: im.filename,
        subfolder: im.subfolder ?? '',
        type: im.type ?? 'output',
      })
      const v = await fetch(`${root}/view?${q}`, { signal })
      if (!v.ok) throw new Error(`取回优化后的图失败 ${v.status}`)
      const buf = Buffer.from(await v.arrayBuffer())
      if (!buf.length) throw new Error('取回的优化图是空的')
      return { buffer: buf, ext: guessExt(im.filename), meta: { provider: 'ComfyUI-enhance', promptId: pid, filename: im.filename } }
    }
  }
  throw new Error('ComfyUI 优化超时（3 分钟）')
}

/* ---------------------------------------------------------------- 豆包桌面版（生图） */

/**
 * 把豆包切回「对话」模式。
 *
 * 豆包有两种界面：对话（有聊天输入框）和工作（项目/技能面板）。
 * 视频生成会把界面留在视频模式，那时聊天输入框不存在 —— 生图插件找不到它就会报
 * 「找不到豆包输入框」。所以出图前先探一下 mode 按钮，不是「对话」就点回去。
 *
 * 连不上端口就静默跳过：豆包可能还没起，交给后面插件自己拉起来。
 */
﻿// 2026-11-23: 新版豆包默认停在「对话」模式，纯 tag 串会被当成「帮我优化提示词」任务，
// 只回一段 plaintext 代码块，一张图都不给（实测 S73 连挂两次）。
// 必须先点输入框工具条的「图像生成」chip 进入出图模式（占位文字变「描述你想要的图片」、
// 出现「模型 Seedream」按钮），再选画面比例，豆包才会真的画。
// 注意：必须用 CDP 真鼠标事件，JS .click() 点不动这个 chip。
async function ensureDoubaoImageMode(port, ratio) {
  const base = `http://127.0.0.1:${port || 9225}`
  let target = null
  try {
    const list = await (await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(3000) })).json()
    target = list.find((t) => t.type === 'page' && (t.url.includes('doubao-chat') || String(t.title).includes('豆包')))
  } catch { return false }
  if (!target?.webSocketDebuggerUrl) return false
  let ws = null
  try {
    ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('connect')), 4000)
      ws.onopen = () => { clearTimeout(t); res() }
      ws.onerror = () => { clearTimeout(t); rej(new Error('connect')) }
    })
    let id = 0
    const call = (method, params = {}) => new Promise((res) => {
      const i2 = ++id
      const onMsg = (ev) => {
        const m = JSON.parse(ev.data)
        if (m.id === i2) { ws.removeEventListener('message', onMsg); res(m.result) }
      }
      ws.addEventListener('message', onMsg)
      ws.send(JSON.stringify({ id: i2, method, params }))
    })
    const evalVal = async (expr) => {
      const r = await call('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
      return r?.result?.value
    }
    const clickAt = async (x, y) => {
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
        await call('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
        await new Promise((r2) => setTimeout(r2, 80))
      }
    }
    const inImageMode = () => evalVal(`[...document.querySelectorAll('button,span')].some(n => String(n.innerText||'').includes('Seedream'))`)
    const findBtn = (label) => evalVal(`(() => {
      for (const n of document.querySelectorAll('button')) {
        if (String(n.innerText || '').trim() === ${JSON.stringify(label)}) {
          const r = n.getBoundingClientRect()
          if (r.width > 30 && r.height > 10) return JSON.stringify({ x: Math.round(r.x + r.width/2), y: Math.round(r.y + r.height/2) })
        }
      }
      return ''
    })()`)
    if (!(await inImageMode())) {
      const pos = await findBtn('图像生成')
      if (!pos) return 'no-image-chip'
      const { x, y } = JSON.parse(pos)
      await clickAt(x, y)
      await new Promise((r2) => setTimeout(r2, 2200))
      if (!(await inImageMode())) return 'image-chip-failed'
    }
    if (ratio) {
      const cur = await evalVal(`(() => {
        for (const n of document.querySelectorAll('button')) {
          const t = String(n.innerText || '').trim()
          if (t === ${JSON.stringify(ratio)}) return 'done'
        }
        return ''
      })()`)
      if (cur !== 'done') {
        const pos = await evalVal(`(() => {
          for (const n of document.querySelectorAll('button')) {
            const t = String(n.innerText || '').trim()
            if (/^(自动比例|[0-9]+:[0-9]+)$/.test(t)) {
              const r = n.getBoundingClientRect()
              if (r.width > 30) return JSON.stringify({ x: Math.round(r.x + r.width/2), y: Math.round(r.y + r.height/2) })
            }
          }
          return ''
        })()`)
        if (pos) {
          const p = JSON.parse(pos)
          await clickAt(p.x, p.y)
          await new Promise((r2) => setTimeout(r2, 1200))
          const opt = await findBtn(ratio)
          if (opt) { const o = JSON.parse(opt); await clickAt(o.x, o.y); await new Promise((r2) => setTimeout(r2, 900)) }
        }
      }
    }
    return (await inImageMode()) ? 'image-mode' : 'image-mode-unknown'
  } catch { return false } finally { try { ws?.close() } catch {} }
}

async function ensureDoubaoChatMode(port) {
  const base = `http://127.0.0.1:${port || 9225}`
  let target = null
  try {
    const list = await (await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(3000) })).json()
    target = list.find((t) => t.type === 'page' && (t.url.includes('doubao-chat') || t.title.includes('豆包')))
  } catch { return false }
  if (!target?.webSocketDebuggerUrl) return false

  let ws = null
  try {
    ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('连不上')), 4000)
      ws.onopen = () => { clearTimeout(t); res() }
      ws.onerror = () => { clearTimeout(t); rej(new Error('连不上')) }
    })
    let id = 0
    const call = (method, params = {}) => new Promise((res) => {
      const i2 = ++id
      const onMsg = (ev) => {
        const m = JSON.parse(ev.data)
        if (m.id === i2) { ws.removeEventListener('message', onMsg); res(m.result) }
      }
      ws.addEventListener('message', onMsg)
      ws.send(JSON.stringify({ id: i2, method, params }))
    })
    const evalVal = async (expr) => {
      const r = await call('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
      return String(r?.result?.value ?? '')
    }
    const isReady = () => evalVal(`(() => (document.querySelector('div.tiptap.ProseMirror') && document.querySelectorAll('input[type=file]').length > 0) ? 'ready' : 'no')()`)
    if ((await isReady()) === 'ready') return 'already-chat'

    const tabOut = await evalVal(`(() => {
      const btns = [...document.querySelectorAll('button')].filter(b => String(b.innerText || '').trim() === '对话');
      if (!btns.length) return 'no-chat-tab';
      const b = btns[0];
      const cls = String(b.className || '');
      if (cls.includes('text-dbx-text-primary') && !cls.includes('text-dbx-text-secondary')) return 'tab-active';
      b.click();
      return 'tab-clicked';
    })()`)
    if (tabOut === 'tab-clicked') {
      await new Promise((r2) => setTimeout(r2, 1800))
      if ((await isReady()) === 'ready') return 'clicked-tab-ok'
    } else if (tabOut === 'tab-active' || tabOut === 'no-chat-tab') {
      const out = await evalVal(`(() => {
        const b = document.querySelector('[data-testid=chat_input_action_mode]');
        if (!b) return 'no-mode-button';
        const cur = String(b.innerText || '').trim();
        if (cur === '对话') return 'already-chat';
        b.click();
        return 'clicked:' + cur;
      })()`)
      if (out.startsWith('clicked:')) {
        await new Promise((r2) => setTimeout(r2, 800))
        await evalVal(`(() => {
          for (const n of document.querySelectorAll('[role=menuitem], li, div')) {
            if (String(n.innerText || '').trim() === '对话' && n.children.length <= 1) { n.click(); return 'ok'; }
          }
          return 'no-item';
        })()`)
        await new Promise((r2) => setTimeout(r2, 1200))
      }
      if ((await isReady()) === 'ready') return 'ready'
      return out
    }
    if ((await isReady()) === 'ready') return 'ready'
    return tabOut
  } catch { return false } finally { try { ws?.close() } catch { /* 已经断了 */ } }
}
async function doubaoDesktopImageOnce(p, { prompt, negative, width, height, signal, onProgress, refImages = [], initImage, port: portIn }) {
  // 这个账号要用的 CDP 端口（多账号时由外层按账号传进来）
  const port = Number(portIn) || Number(p.cdpPort) || 9225
  // 豆包桌面版**支持图生图**（2026-11-09 修正）。
  //
  // 上一版这里写的是「不支持参考图」—— 那是错的，错在我看漏了 CLI 的参数：
  // dsh-doubao-painter 的 paint.mjs 原生支持 `--ref`（可重复）和 stdin 的
  // `refImages: []`，底层 bridge.attachImages() 用 DOM.setFileInputFiles
  // 一次把所有文件塞进豆包的文件输入框。
  // 而且它是**唯一支持多张参考图的云端通道**（Loomy/硅基/方舟/qwen 都只吃 1 张）。
  //
  // 顺序：initImage（转视角的底图，意图最强）排第一，其余参考图跟在后面。
  const warnings = []
  const refs = [initImage, ...refImages].filter(Boolean)
  // 豆包的图生图是「把图丢进输入框」的界面操作，塞太多会把输入框挤爆、也传不上去。
  // 3 张足够表达「同一个人 + 这套衣服 + 这个角度」，再多对一致性没帮助。
  const MAX_DOUBAO_REFS = 3
  if (refs.length > MAX_DOUBAO_REFS) {
    warnings.push(`参考图给了 ${refs.length} 张，只用了前 ${MAX_DOUBAO_REFS} 张（豆包输入框塞不下更多）`)
  }
  const useRefs = refs.slice(0, MAX_DOUBAO_REFS)
  const { spawn } = await import('node:child_process')
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')

  const cli = p.cliPath
  if (!cli) throw new Error('豆包生图没有配置 CLI 路径（设置 → 生图通道 → 豆包桌面版）')
  try { await fs.access(cli) } catch { throw new Error(`豆包生图的 CLI 不存在：${cli}`) }

  // 提示词：豆包懂中文，把宽高比也写进去（它没有独立的尺寸参数）
  const ratio = width && height ? (width > height ? '横向' : width < height ? '竖屏' : '方形') : ''
  // 2026-11-23: 豆包新版会把纯 tag 串当成「帮我优化提示词」任务，只回一段 plaintext 代码块，
  // 一张图都不给（实测 S73 就这样卡住）。前面必须加一句明确的中文生图指令。
  const direct = '直接生成图片，不要输出文字说明、不要整理提示词，只给图。'
  const full = [direct, prompt, negative ? `不要出现：${negative}` : '', ratio ? `画面比例：${ratio}` : '']
    .filter(Boolean).join('\n')

  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'manju-doubao-'))
  // 2026-11-23：**不能**用 --no-new-chat。豆包会看到上一轮的对话上下文，
  // 直接回「我会沿用上一轮的候选，本轮不再新增生成」，然后一张图都不给（实测超时 186s）。
  // 每张图都新开对话，豆包才会真的重新画。
  const args = [cli, '--stdin-json', '--json']
  if (port) args.push('--cdp', String(port))
  // 豆包装在非标准目录时必须显式给 exe，否则插件会去 D:\Doubao\app\ 找不到
  if (p.appExe) args.push('--exe', p.appExe)

  // 豆包如果停在「视频生成」或「工作」模式，聊天输入框根本不在页面上，
  // 插件会报「找不到豆包输入框」。出图前先把它切回「对话」，别去猜。
  await ensureDoubaoChatMode(port)
  // 出图必须先切到「图像生成」模式，否则豆包只会回一段提示词文本
  await ensureDoubaoImageMode(port, width < height ? '9:16' : '')

  // 模型：用户在软件里选了哪个 Seedream，就在豆包界面里点哪个按钮。
  // 点不上不阻塞出图（记一条 warning），让用户知道豆包还停在原模型上。
  const modelName = String(p.model || '').trim()
  if (modelName) {
    try {
      const picked = await doubaoAcct.selectModel(port, modelName)
      if (picked?.ok) warnings.push(`已在豆包里切到 ${modelName}`)
    } catch (e) {
      warnings.push(`没能在豆包里点到「${modelName}」：${e.message}（可能当前账号这个模型没开）`)
    }
  }

  const runOne = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { windowsHide: true })
    let stdout = ''
    let stderr = ''
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      try { child.kill() } catch { /* 已经没了 */ }
      reject(new Error(`豆包生图超时（${Math.round((p.timeoutMs || 240000) / 1000)}s）`))
    }, p.timeoutMs || 240000)
    const onAbort = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { child.kill() } catch { /* 已经没了 */ }
      reject(new Error('已取消'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    child.on('error', (e) => { if (!done) { done = true; clearTimeout(timer); reject(e) } })
    child.on('close', () => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve({ stdout, stderr })
    })
    child.stdin.end(JSON.stringify({ prompt: full, outDir, ...(useRefs.length ? { refImages: useRefs } : {}) }))
  })

  const { stdout, stderr } = await runOne()
  // CLI 的 --json 输出是 JSON.stringify(..., null, 2) —— **多行缩进**的整块 JSON，
  // 不是一行一条。所以要从第一个 '{' 到最后一个 '}' 整体解析，按行解析只会拿到碎片。
  const start = stdout.indexOf('{')
  const end = stdout.lastIndexOf('}')
  let payload = null
  if (start >= 0 && end > start) {
    const block = stdout.slice(start, end + 1)
    try { payload = JSON.parse(block) } catch (e) {
      throw new Error(`豆包生图的输出不是合法 JSON：${e.message}　${block.slice(0, 200)}`)
    }
  }
  if (!payload) throw new Error(`豆包生图没返回结果：${(stdout || stderr).slice(-300)}`)
  if (payload.ok === false) throw new Error(`豆包生图失败：${payload.message || payload.error || '未知'}`)

  const files = (payload.files || payload.images || (payload.path ? [payload.path] : [])).filter(Boolean)
  if (!files.length) throw new Error(`豆包生图没给出文件：${JSON.stringify(payload).slice(0, 300)}`)

  // 豆包一次回 2~4 张候选，其中一部分是「横构图硬塞进竖画布」——天空跑到右边、
  // 马路从右往左铺，人眼一眼看出躺着。以前盲取 files[0]，正好拿到躺的那张，
  // C01-S01 第一版就是这么废的（2026-11-23 实测：4 张里 1、4 躺，2、3 正）。
  // 所以先按「天空朝上」挑一张，全都不正就挑一张能转正的，最后兜底转正。
  const { detectOrientation, fixOrientation } = await import('./assemble.js')
  let first = files[0]
  let orient = 'unknown'
  for (const f of files) {
    const d = await detectOrientation(f).catch(() => 'unknown')
    if (d === 'upright') { first = f; orient = 'upright'; break }
  }
  if (orient !== 'upright') {
    for (const f of files) {
      const d = await detectOrientation(f).catch(() => 'unknown')
      if (d === 'rot270' || d === 'rot90' || d === 'rot180') { first = f; orient = d; break }
    }
  }
  if (files.length > 1) warnings.push(`豆包回了 ${files.length} 张候选，取了第 ${files.indexOf(first) + 1} 张（方向：${orient}）`)

  // 2026-11-23：**转正必须在 normalizeImage 之前**。
  // normalizeImage 的 cover 缩放 + crop 是按目标宽高（9:16）算的；
  // 先 normalize 再 transpose，会把刚规整好的竖图转成横图 ——
  // C01-S01-v2 就是这么变成 2688×1366 横图的（实测）。
  if (orient === 'rot270' || orient === 'rot90' || orient === 'rot180') {
    const fixed = await fixOrientation(first).catch(() => ({ applied: false }))
    if (fixed.applied) warnings.push(`这张图是躺着的（${fixed.from}），已自动转正`)
  }

  const buf = await fs.readFile(first)
  let out = buf
  let ext = String(first).split('.').pop().toLowerCase() || 'png'

  // 豆包回的是 1600×2848 的大图，还带右下角水印。
  // 处理原则：**只裁水印，不主动缩小** —— 大图是画质，缩了就是白扔。
  // 只在尺寸明显超标（>2 倍目标）时才缩，避免成片阶段规整时吃内存。
  if (width && height) {
    try {
      const { normalizeImage } = await import('./assemble.js')
      const finalPath = path.join(outDir, `final.${ext}`)
      await normalizeImage({
        buffer: buf,
        outPath: finalPath,
        width,
        height,
        cropBottom: p.cropBottom ?? 0,
        // 目标尺寸就是「保底尺寸」：比它大就按原比例留着，比它小才放大到位
        fit: 'cover',
      })
      out = await fs.readFile(finalPath)
      ext = String(finalPath).split('.').pop().toLowerCase() || ext
    } catch (e) {
      // 尺寸处理失败就用原图，别因为裁水印让整张图白跑
      void e
    }
  }

  return {
    buffer: out,
    ext,
    meta: { provider: '豆包桌面版', file: first, warnings },
  }
}

/**
 * 豆包桌面版生图（多账号版）。
 *
 * 用户要求（2026-11-22）：可以登录多个豆包账号，一个账号额度用完自动换下一个。
 * 所以这里不再直接跑一次 CLI，而是：
 *   - 指定了 accountId → 只走那个账号
 *   - 还没添加任何豆包账号 → 退回老的单实例模式（p.cdpPort，默认 9225）
 *   - 否则按 doubao-accounts 的轮换顺序逐个账号试，额度类错误自动换下一个
 */
async function doubaoDesktopImage(p, opts) {
  // 2026-11-25：和 doubao-canvas-image 走同一套「按账号挑通道 + 失败降级」逻辑。
  // 两个 provider 的区别只剩「默认先试哪条」—— 由 host 里该账号上次成功的通道决定。
  // 这样「对话能出图就对话、对话不行自动转画布」对两条通道都成立。
  return doubaoImageAnyChannel(p, opts)
}

// ---------------------------------------------------------------- 可灵 Kling（账号型）
// 走官方 CLI（@klingai/plugin-global）。手上每个可灵号每天 1 次免费生成：
//   - 出图走 text_to_image / image_to_image
//   - 号与号之间是「用掉一次就换下一个」，判定与切换全在 core/kling-accounts.js 里
function ratioOf(w, h) {
  const r = Number(w) / Number(h)
  if (!Number.isFinite(r) || r <= 0) return '1:1'
  const table = [[1 / 8, '1:8'], [1 / 4, '1:4'], [2 / 3, '2:3'], [3 / 4, '3:4'], [1, '1:1'], [4 / 3, '4:3'], [3 / 2, '3:2'], [16 / 9, '16:9'], [21 / 9, '21:9']]
  let best = table[0]
  for (const t of table) if (Math.abs(t[0] - r) < Math.abs(best[0] - r)) best = t
  return best[1]
}

async function klingImage(p, { prompt, negative, width, height, signal, onProgress, refImages = [], initImage }) {
  const refs = [initImage, ...(refImages || [])].filter(Boolean)
  if (negative) prompt = `${prompt}. Avoid: ${negative}`
  const res = await klingAcct.generateKlingImage({
    prompt,
    refImages: refs,
    aspectRatio: p.ratio || ratioOf(width, height),
    model: p.model || 'kling-image-v4_0',
    signal,
    onProgress,
  })
  return {
    buffer: res.buffer,
    ext: res.ext || 'png',
    meta: {
      provider: '可灵',
      width, height,
      ratio: p.ratio || ratioOf(width, height),
      refs: refs.length,
      url: res.url,
      account: res.account,
    },
  }
}

// ---------------------------------------------------------------- 即梦 Dreamina（账号型）
// 国际版 dreamina.capcut.com，账号库在 userdata/dreamina-accounts.json，
// 每个号每天 1 次免费生成；用掉一次就换下一个号（判定见 core/dreamina-accounts.js）。
// 说明：即梦当前这条通道只做文生图（dv.mjs 的 gen 走首页输入框），参考图暂不支持。
async function dreaminaImage(p, { prompt, negative, width, height, signal, onProgress, refImages = [], initImage }) {
  const refs = [initImage, ...(refImages || [])].filter(Boolean)
  const warnings = []
  if (refs.length) warnings.push('即梦通道暂不支持参考图，已按纯文生图处理')
  if (negative) prompt = `${prompt}. Avoid: ${negative}`
  const res = await dreaminaAcct.generateDreaminaImage({ prompt, signal, onProgress })
  return {
    buffer: res.buffer,
    ext: res.ext || 'png',
    meta: {
      provider: '即梦',
      width, height,
      ratio: ratioOf(width, height),
      refs: 0,
      refsDropped: refs.length,
      url: res.url,
      account: res.account,
      warnings,
    },
  }
}

// ---------------------------------------------------------------- 豆包「工作区画布」纯 HTTP 出图
// 为什么单开一条：对话页会把 tag 串当提示词优化、两张参考图就被拒、长 prompt 触发人机验证；
// 画布通道是纯 HTTP（tool/exec + doc/get），不点按钮、快 6 倍、参考图走 operation.ref_images 真生效。
// 参考图匹配：把 refImages 的文件名（去扩展名，如 CH01-full-v17）当标题，去画布素材节点里找同标题的
// asset_key 当 uri；找不到就 uploadCanvasAsset 拖进画布再用。
//
// 2026-11-25 用户新要求（原话）：
//   「有些账号好像不能通过对话生图，只能进工作区的画布模式，这个也要做到能够自己切换，
//    一旦检测到对话不能出图就转到工作区模式（但是不要和余额不足搞混了啊）」
// 所以这里按「账号 × 通道」两级来跑：
//   一个号 → 按 host.pickChannel 挑通道（上次成功的那条优先）→ 失败按错误类型分流：
//     quota   额度用完 → 记额度、换号
//     channel 通道不通 → 只把这条通道判死，同一个号换另一条通道（对话 ↔ 画布）
//     login   登录失效 → 换号
//   两条通道都死 → 换号。
async function doubaoImageAnyChannel(p, opts) {
  const host = await import('./doubao-host.js')

  // 从哪个 provider 进来，就先走它自己那条通道（2026-11-27 加）。
  // 用户点「豆包画布」就是想用画布：画布实测 26 秒出图，而对话通道走桌面 CLI
  // 默认 timeoutMs 240000 —— 不指定的话新号（rec.channel 为空）会被兜底到对话，
  // 界面就是「点了生成，四分钟没动静」，然后才降级到画布。
  // 反过来从「豆包桌面版」进来就优先对话，语义不变。
  const preferred = p.kind === 'doubao-canvas-image' ? host.CANVAS
    : (p.kind === 'doubao-desktop-image' ? host.CHAT : null)

  // 「对话」通道要跑 dsh-doubao-painter 的 CLI。两个 provider（doubao-desktop / doubao-canvas）
  // 各自只记自己那套参数，所以这里要把对话通道需要的 cliPath / appExe / timeoutMs
  // 从 doubao-desktop 那个 provider 借过来 —— 否则从「画布」provider 进来时会误判
  // 「对话通道没配 CLI」而跳过对话（2026-11-25 实测踩过）。
  const chatCfg = chatChannelConfig(p)
  let chatReady = true
  let chatWhy = ''
  if (!chatCfg.cliPath) { chatReady = false; chatWhy = '没配置对话通道的 CLI 路径' }
  else {
    try { await (await import('node:fs/promises')).access(chatCfg.cliPath) }
    catch { chatReady = false; chatWhy = `对话通道的 CLI 不存在：${chatCfg.cliPath}` }
  }
  const usableCh = (ch) => (ch === host.CHAT ? chatReady : true)

  if (!p.accountId) {
    const h = await host.resolveHost({ startIfMissing: true })
    if (!h.ok) throw new Error(h.error)
    const port = h.port
    // 当前号如果已经被判「额度用完 / 登录失效」，不能直接用 —— 先换一个能用的。
    // 实测踩过：当前号被 markUidExhausted 之后，主循环仍然拿 h.current 去出图，
    // 于是「换号」根本没发生（出图照样成功，因为额度其实还有）。
    //
    // 注意：resolveHost() 返回的 accounts 只有 {uid,sid,current}（来自 multi_sids），
    // **没有额度字段**；要用 hostOverview() 的 usable 才是带冷却/登录失效判断的那个。
    const ov = await host.hostOverview()
    const curRec = (ov.accounts || []).find((a) => a.uid === h.current)
    const curOk = curRec ? curRec.usable : true
    let uid = curOk ? h.current : null
    const tried = curOk ? [] : (h.current ? [h.current] : [])  // 已经判死的号
    const triedCh = new Set() // 本轮里 "uid|channel" 已经试过的组合
    const errors = []
    const maxRounds = Math.max(4, h.accounts.length * 2)

    for (let round = 0; round < maxRounds; round++) {
      if (!uid) {
        const nx = await host.switchToNextUsable(port, tried, { verify: true })
        if (!nx.ok) break
        uid = nx.uid
        continue
      }

      // 这个号该走哪条通道（preferred：从哪个 provider 进来就先走哪条）
      const pick = host.pickChannel(port, uid, preferred)
      let channel = pick.channel
      if (channel && !usableCh(channel)) {
        // 这条通道本机不具备 → 换另一条
        if (chatWhy) host.markChannelDead(port, uid, host.CHAT, chatWhy)
        channel = channel === host.CHAT ? host.CANVAS : host.CHAT
        if (!usableCh(channel)) channel = null
      }
      if (!channel) {
        errors.push(`${uid}：${pick.reason || chatWhy || '两条通道都不可用'}`)
        tried.push(uid)
        uid = null
        continue
      }

      const key = `${uid}|${channel}`
      if (triedCh.has(key)) {
        // 这个组合本轮试过了还不行，换号
        tried.push(uid)
        uid = null
        continue
      }
      triedCh.add(key)

      const chLabel = channel === host.CHAT ? '对话' : '画布'
      if (opts.onProgress) {
        try {
          const why = channel === host.CANVAS && chatWhy ? `（${chatWhy}，改用画布）` : ''
          opts.onProgress(`用「${chLabel}」通道出图${why}…`)
        } catch (e) {
          // 进度回调是 UI 的，抛错不能打断出图；但要留痕，否则 UI 崩了查不到
          console.warn(`[image] onProgress 回调抛错：${e?.message || e}`)
        }
      }

      try {
        const res = channel === host.CHAT
          ? await doubaoDesktopImageOnce({ ...p, ...chatCfg }, { ...opts, port })
          : await doubaoCanvasImageOnce(p, { ...opts, port })
        host.markUidOk(port, uid)
        host.markChannelOk(port, uid, channel)
        const acc = (await host.hostOverview()).accounts.find((a) => a.uid === uid)
        return {
          ...res,
          meta: {
            ...res.meta,
            channel: channel === host.CHAT ? '对话' : '画布',
            account: { id: uid, label: acc?.label || `…${String(uid).slice(-6)}` },
          },
        }
      } catch (e) {
        const cls = host.classifyDoubaoError(e)
        errors.push(`${uid}·${chLabel}：${cls.msg.slice(0, 80)}`)
        if (cls.kind === 'quota') {
          // 额度用完 —— 号级，换号
          host.markUidExhausted(port, uid, cls.msg.slice(0, 120), 30)
          if (opts.onProgress) { try { opts.onProgress(`这个号今天没额度了，换下一个号`) } catch {} }
          tried.push(uid)
          uid = null
        } else if (cls.kind === 'login') {
          // 登录失效 —— 要重新登这个号，但**不是**额度问题，别显示成「冷却中」
          host.markUidLoginDead(port, uid, cls.msg.slice(0, 120))
          if (opts.onProgress) { try { opts.onProgress('这个号的登录态失效了（要重新登），换下一个号') } catch {} }
          tried.push(uid)
          uid = null
        } else if (cls.kind === 'channel') {
          // 通道不通 —— 只判死这条通道，同一个号换另一条
          host.markChannelDead(port, uid, channel, cls.msg.slice(0, 120))
          const other = channel === host.CHAT ? '画布' : '对话'
          if (opts.onProgress) { try { opts.onProgress(`「${chLabel}」通道出不了图，同一个号换「${other}」通道再试`) } catch {} }
          // uid 不变，下一轮 pickChannel 会挑另一条
        } else {
          // 网络抖动之类：这个号的这条通道重试一次，还不行才换号
          const retryKey = `${uid}|${channel}|retry`
          if (triedCh.has(retryKey)) {
            host.markUidFail(port, uid, cls.msg.slice(0, 120))
            tried.push(uid)
            uid = null
          } else {
            triedCh.add(retryKey)
            triedCh.delete(key) // 允许同一组合再试一次
          }
        }
      }
    }

    throw new Error(
      `豆包出图失败（试过 ${triedCh.size} 个组合）：${errors.slice(-6).join(' / ')}\n` +
      `请在豆包客户端的「更多账号」里确认账号，或到设置页点「全部账号」看每个号的状态。`
    )
  }

  // 指定了某个账号（老配置 / 老脚本）→ 走单号路径，但仍然做通道降级
  const acc = doubaoAcct.getAccount(p.accountId)
  if (!acc) throw new Error(`找不到指定的豆包账号：${p.accountId}（去设置里看还在不在）`)
  const got = await pool_ensureAccount(p.accountId)
  const first = host.pickChannel(got.port, acc.id, preferred)
  let order = [first.channel, first.channel === host.CHAT ? host.CANVAS : host.CHAT].filter(Boolean)
  if (!chatReady) order = order.filter((c) => c !== host.CHAT)
  const errs = []
  for (const channel of order) {
    try {
      const res = channel === host.CHAT
        ? await doubaoDesktopImageOnce({ ...p, ...chatCfg }, { ...opts, port: got.port })
        : await doubaoCanvasImageOnce(p, { ...opts, port: got.port })
      doubaoAcct.markOk(acc.id)
      host.markChannelOk(got.port, acc.id, channel)
      return { ...res, meta: { ...res.meta, channel: channel === host.CHAT ? '对话' : '画布', account: { id: acc.id, label: acc.label } } }
    } catch (e) {
      const cls = host.classifyDoubaoError(e)
      errs.push(`${channel === host.CHAT ? '对话' : '画布'}：${cls.msg.slice(0, 80)}`)
      if (cls.kind === 'channel') host.markChannelDead(got.port, acc.id, channel, cls.msg.slice(0, 120))
      if (cls.kind === 'quota') { doubaoAcct.markExhausted(acc.id, cls.msg.slice(0, 120), 30); break }
      if (cls.kind === 'login') break
    }
  }
  throw new Error(`豆包账号「${acc.label}」两条通道都没出图：${errs.join(' / ')}`)
}

async function pool_ensureAccount(id) {
  const pool = await import('./doubao-canvas-pool.js')
  return pool.ensureAccount({ id })
}

/**
 * 「对话」通道要用的那套参数。
 *
 * 两个豆包 provider 分工：
 *   doubao-desktop（kind=doubao-desktop-image）记的是对话通道的 cliPath / appExe / cropBottom
 *   doubao-canvas （kind=doubao-canvas-image）记的是画布通道的 model / ratio
 * 但用户要的是「同一个号，对话不行就转画布」，所以从任一 provider 进来都必须能跑两条通道。
 * 缺的字段从另一个 provider 借。
 */
function chatChannelConfig(p) {
  const cfg = loadConfig()
  const pv = cfg.image?.providers || {}
  const desk = pv['doubao-desktop'] || {}
  const pick = (k) => p[k] || desk[k] || ''
  return {
    cliPath: pick('cliPath'),
    appExe: pick('appExe'),
    cropBottom: p.cropBottom ?? desk.cropBottom ?? 0,
    timeoutMs: p.timeoutMs || desk.timeoutMs || 240000,
  }
}

async function doubaoCanvasImage(p, opts) {
  return doubaoImageAnyChannel(p, opts)
}

async function doubaoCanvasImageOnce(p, { prompt, refImages = [], initImage, width, height, onProgress, port }) {
  const canvas = await import('./doubao-canvas.js')
  const pool = await import('./doubao-canvas-pool.js')
  const fs = await import('node:fs')
  const os = await import('node:os')
  const usePort = port || p.cdpPort || 9225
  // ensureCanvas 会自己找会话、没有画布就 doc/create 建一个，不用人工点「新画布」
  const ctx = await pool.ensureCanvas(usePort).catch((e) => {
    throw new Error(`画布打不开（端口 ${usePort}）：${e?.message || e}`)
  })
  let assets = canvas.listAssets(ctx.items)
  const titleMap = () => { const m = new Map(); for (const a of assets) if (!m.has(a.title)) m.set(a.title, a); return m }

  const files = []
  if (initImage) files.push(initImage)
  for (const f of (refImages || [])) files.push(f)

  const refs = []
  const missing = []
  for (const f of files) {
    const abs = String(f)
    const base = path.basename(abs).replace(/\.[a-z0-9]+$/i, '')
    let a = titleMap().get(base)
    if (a) {
      refs.push({ uri: a.uri, width: a.width || 768, height: a.height || 1344, format: a.format || 'png' })
      continue
    }
    if (!fs.existsSync(abs)) { missing.push(base || '(空)'); continue }
    if (onProgress) { try { onProgress(`上传参考图到画布：${base}`) } catch {} }
    // 画布 items 里永远不会出现新上传的 type:1 节点，所以直接取拖拽请求里挖出来的 uri
    const up = await pool.uploadLocalImage(usePort, abs).catch(() => null)
    if (up && up.uri) {
      refs.push({ uri: up.uri, width: up.width || 768, height: up.height || 1344, format: up.format || 'png' })
    } else {
      missing.push(base)
    }
  }

  // 比例：优先用账号 provider 上的 ratio，其次按目标宽高推断（近景/特写请上层传 1:1）
  let ratio = p.ratio
  if (!ratio && width && height) {
    ratio = Math.abs(width - height) / Math.max(width, height) < 0.06 ? '1:1' : (width > height ? '16:9' : '9:16')
  }
  ratio = ratio || '9:16'

  if (onProgress) { try { onProgress(`画布提交中（${ratio}${refs.length ? ' · ' + refs.length + ' 张参考' : ''}）…`) } catch {} }
  const sub = await canvas.submitCanvasImage(usePort, {
    workspaceId: ctx.workspaceId, conversationId: ctx.conversationId, execUrl: ctx.execUrl,
    docUrl: ctx.docUrl, workspaceVersion: ctx.version, prompt, refs, ratio, model: p.model || 'Seedream 5.0 Flash',
  })
  const got = await canvas.waitCanvasImage(usePort, {
    workspaceId: ctx.workspaceId, conversationId: ctx.conversationId, docUrl: ctx.docUrl, itemId: sub.itemId,
  })
  const tmp = path.join(os.tmpdir(), 'dsh-canvas-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6) + '.png')
  await canvas.downloadCanvasImage(usePort, got.url, tmp)
  const buffer = fs.readFileSync(tmp)
  try { fs.unlinkSync(tmp) } catch {}
  const warnings = []
  if (missing.length) warnings.push('画布上缺少参考图：' + missing.join(', ') + '（已按无图生成）')
  return {
    buffer, ext: 'png',
    meta: { provider: '豆包画布', width: got.width, height: got.height, uri: got.uri, ratio, refs: refs.length, warnings },
  }
}

// buildSdxlGraph 已删除：2026-11-08 起统一走 core/image-graph.js 的 buildImageGraph，
// 它按架构选加载器/latent/采样节点，SDXL 只是其中一种情况。

// ---------------------------------------------------------------- helpers

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function guessExt(url) {
  const u = String(url).split('?')[0].toLowerCase()
  if (u.endsWith('.jpg') || u.endsWith('.jpeg')) return 'jpg'
  if (u.endsWith('.webp')) return 'webp'
  return 'png'
}

/** 连通性测试：只测有没有 key / ComfyUI 在不在，不真的出图。 */
export async function testImageProvider(providerId) {
  const p = resolve(providerId)
  // 2026-12-18：apiKey 可能是多行/逗号分隔的多把 Key（跟 core/multi-key.js keysOf 同规则）。
  // 一把一把试：401/403（Key 无效）和 429/402（额度/限流）时换下一把，其余结果直接返回。
  // 绝不能把含换行的原始 apiKey 拼进 Authorization —— Node fetch 会直接抛 invalid header value。
  const keys = keysOf(p)
  if (p.kind === 'tela-h3-image') return testTelaImage()
  if (p.kind === 'comfyui') {
    const base = p.baseUrl.replace(/\/+$/, '')
    let r
    try {
      r = await fetch(`${base}/system_stats`, { signal: AbortSignal.timeout(5000) })
    } catch {
      // 本地回环地址没有网络和代理可言，别把 fetch failed 翻成「检查网络」
      markComfyProbe(false)
      throw new Error(`ComfyUI 没在运行（${base} 连不上）。点下面的「启动 ComfyUI」，等 20-40 秒就好。`)
    }
    if (!r.ok) {
      markComfyProbe(false)
      throw new Error(`ComfyUI 返回 ${r.status}，服务在但状态不对。看那个命令行窗口里的报错。`)
    }
    const d = await r.json().catch(() => null)
    markComfyProbe(true, d?.system?.comfyui_version ?? '')
    return { ok: true, detail: `ComfyUI ${d?.system?.comfyui_version ?? ''} 在线` }
  }
  if (p.kind === 'loomy-image') {
    // 真出一次小图才算通（Loomy 的鉴权失败也回 200，光连不通没用）
    const r = await loomyImage({ prompt: 'a small red dot on white background', width: 256, height: 256 })
    return { ok: true, detail: `Loomy 出图正常（${r.buffer.length} bytes · ${p.model}）` }
  }
  // 异步任务通道：真提交一次极小任务来验「端点 + key + 模型」三样都对。
  // 只报「已填 key」等于什么都没测 —— 那条路要等到用户点了出图才发现 404。
  if (p.kind === 'async-image') {
    const base = String(p.baseUrl || '').replace(/\/+$/, '')
    let last = null
    for (const key of keys) {
      const r = await fetch(`${base}${p.submitPath || '/v1/wand/image/generation'}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: p.model, prompt: '测试连通', n: 1 }),
        signal: AbortSignal.timeout(20000),
      })
      if (r.status === 401 || r.status === 403) { last = { ok: false, detail: 'API Key 无效或没权限' }; continue }
      if (r.status === 404) return { ok: false, detail: `模型 ${p.model} 未开通（去控制台开通）` }
      if (r.status === 429) { last = { ok: false, detail: '额度不足或被限流（429）' }; continue }
      if (r.status === 402) { last = { ok: false, detail: '额度不足（402）' }; continue }
      if (r.ok) return { ok: true, detail: `已提交任务，端点与模型都通（${p.model}）` }
      // 400/422：参数不全但端点通，模型认 —— 这已经能证明配置是对的
      return { ok: r.status < 500, detail: r.status < 500 ? `端点可达（${r.status}），模型已开通` : `上游 ${r.status}` }
    }
    return last || { ok: false, detail: 'API Key 无效或没权限' }
  }
  // Agnes Image 2.5 Flash：真出一张 1K 小图验证「端点 + Key + 模型」三样都对。
  // 海外版国内直连不通，provider 上填了 proxy 就走代理（withProviderFetch）。
  if (p.kind === 'agnes-image') {
    const base = String(p.baseUrl || 'https://api.agnes-ai.cn/v1').replace(/\/+$/, '')
    const model = p.model || 'agnes-image-2.5-flash'
    const proxy = String(p.proxy || '').trim()
    const proxyHint = proxy ? `，已通过代理 ${proxy} 访问` : ''
    let last = null
    for (const key of keys) {
      let r
      try {
        r = await withProviderFetch(p, async (fetcher) => {
          const res = await fetcher(`${base}/images/generations`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
            body: JSON.stringify({
              model,
              prompt: 'a small red dot on white background',
              size: '1K',
              ratio: '1:1',
              extra_body: { response_format: 'url' },
            }),
            signal: AbortSignal.timeout(120000),
          })
          const text = await res.text()
          return { status: res.status, ok: res.ok, text }
        })
      } catch (e) {
        throw new Error(`连不上 ${base}（${e?.name === 'TimeoutError' ? '120 秒没响应' : e?.message || e}）${proxyHint}`)
      }
      const text = String(r.text || '')
      if (r.status === 401 || r.status === 403) { last = { ok: false, detail: 'API Key 无效或没权限' }; continue }
      if (r.status === 404) return { ok: false, detail: `模型 ${model} 未开通（去控制台开通，或检查 Base URL 有没有写错）` }
      if (r.status === 429) { last = { ok: false, detail: '额度不足或被限流（429）' }; continue }
      if (r.status === 402) { last = { ok: false, detail: '额度不足（402）' }; continue }
      if (r.ok) {
        let j = null
        try { j = JSON.parse(text) } catch { j = null }
        const item = j?.data?.[0]
        if (item?.url || item?.b64_json) return { ok: true, detail: `Agnes 出图正常（${model}）` }
        return { ok: false, detail: `上游返回 200 但没有图片数据：${text.slice(0, 200)}` }
      }
      return { ok: false, detail: `上游 HTTP ${r.status}：${text.slice(0, 200)}` }
    }
    return last || { ok: false, detail: 'API Key 无效或没权限' }
  }
  // 同步出图通道（openai-images 大类：硅基流动 / 智谱 / 火山方舟 / 自定义兼容端点）：
  // 真提交一次「空 prompt」的请求，看端点认不认。
  // 2026-12-06 审计：原来这里**直接 return { ok:true, detail:'已填 key' }** —— 等于
  // 什么都不测。用户填错了地址、模型名打错、key 过期，点「测试连接」全都显示绿色的
  // 「已填 key」，直到真去出图才报错。视频那边（core/video.js:324-336）早就是真探的，
  // 只有图片这条漏了。
  // 用空 prompt 探：上游对空 prompt 一律回 400/422（参数不全但端点通、模型认），
  // 404 才是模型不存在，401/403 是 key 不对 —— 都不会真的建任务、不花钱。
  const base = String(p.baseUrl || '').replace(/\/+$/, '')
  if (base && keys.length) {
    let last = null
    for (const key of keys) {
      let r
      try {
        r = await fetch(`${base}/images/generations`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
          body: JSON.stringify({ model: p.model, prompt: '', n: 1 }),
          signal: AbortSignal.timeout(20000),
        })
      } catch (e) {
        throw new Error(
          `连不上 ${base}（${e?.name === 'TimeoutError' ? '20 秒没响应' : e?.message || e}）。` +
          '检查地址有没有写错、这个端点要不要走代理。',
        )
      }
      if (r.status === 401 || r.status === 403) { last = { ok: false, detail: 'API Key 无效或没权限' }; continue }
      if (r.status === 404) {
        return {
          ok: false,
          detail: `模型 ${p.model} 未开通，或地址里少了 /v1（去控制台确认模型名）`,
        }
      }
      if (r.status === 429) { last = { ok: false, detail: '额度不足或被限流（429）' }; continue }
      if (r.status === 402) { last = { ok: false, detail: '额度不足（402）' }; continue }
      if (r.ok) return { ok: true, detail: `端点与模型都通（${p.model}）` }
      // 400/422 = 参数不全但端点通、模型认；5xx = 上游自己出问题
      return {
        ok: r.status < 500,
        detail: r.status < 500 ? `端点可达（${r.status}），模型已开通` : `上游 ${r.status}，稍后再试`,
      }
    }
    return last || { ok: false, detail: 'API Key 无效或没权限' }
  }
  // 走到这里只剩「账号型通道」（豆包桌面版 / 画布 / 聊天式出图），它们靠登录态
  // 而不是 key，真正的探活在各自的 host 层，这里只能报状态。
  return { ok: true, detail: `${p.label} 是账号登录型通道，请到「账号」里点刷新确认登录态（模型 ${p.model}）` }
}
