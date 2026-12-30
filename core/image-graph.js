/**
 * 本地 ComfyUI 工作流构造器（多架构 + 图生图 + ControlNet）。
 *
 * 从 core/image.js 拆出来的原因：2026-11-08 加入 FLUX.2 / Qwen / Z-Image / Anima /
 * NewBie 之后，图构造逻辑从 20 行涨到几百行，再塞在 image.js 里会把出图主流程淹掉。
 *
 * 每个 build* 函数只负责「拼图」，不含网络请求 —— 这样单测可以直接比对 JSON。
 */

import { archDef, checkpointTuning } from './image-arch.js'

export { checkpointTuning }

// ---------------------------------------------------------------- 通用工具

/** 数值对齐到 step 的倍数（ComfyUI 的 latent 尺寸必须是整数倍，否则会别扭地裁）。 */
function snap(v, step) {
  const s = Math.max(1, Number(step) || 8)
  return Math.max(s, Math.round(Number(v) / s) * s)
}

/**
 * 从候选表里挑一个真正会被加载的权重文件。
 *
 * clip.files 允许写多个候选（MOSS 的文本编码器 bf16 / int8_convrot 两版都存在于
 * 不同的机器上：本地是 bf16，Kaggle 云端那台 20GB 盘只装了 int8_convrot）。
 * 挑法跟着主模型的量化档走 —— 主模型用 int8_convrot，就挑 int8_convrot 的 clip。
 * 只有明确对不上时才退回第一个，交给 ComfyUI 自己报 value_not_in_list。
 */
function pickClipFile(files, preferFile) {
  if (!Array.isArray(files) || !files.length) return files?.[0]
  if (files.length === 1) return files[0]
  const want = String(preferFile || '')
  const quant = /int8_convrot/i.test(want)
    ? 'int8_convrot'
    : /fp8/i.test(want)
      ? 'fp8'
      : /bf16/i.test(want)
        ? 'bf16'
        : ''
  if (quant) {
    const hit = files.find((f) => new RegExp(quant, 'i').test(f))
    if (hit) return hit
  }
  return files[0]
}

/**
 * 把 clip 加载串接进来，返回 { node, id }。
 * 不同架构的文本编码器数量不同（SDXL 自带、FLUX 一个、NewBie 两个）。
 * preferFile = 主模型文件名，用来在 files 里挑同量化档的那一个。
 */
function addClip(graph, clipSpec, nextId, preferFile = '') {
  if (!clipSpec) return { graph, id: null, nextId }
  const { loader, files, type } = clipSpec
  const f0 = pickClipFile(files, preferFile)
  const f1 = files?.[1] ?? f0
  const f2 = files?.[2] ?? f1
  const id = String(nextId++)
  if (loader === 'CLIPLoader') {
    graph[id] = {
      class_type: 'CLIPLoader',
      inputs: { clip_name: f0, type, device: 'default' },
    }
  } else if (loader === 'DualCLIPLoader') {
    graph[id] = {
      class_type: 'DualCLIPLoader',
      inputs: { clip_name1: f0, clip_name2: f1, type, device: 'default' },
    }
  } else if (loader === 'TripleCLIPLoader') {
    graph[id] = {
      class_type: 'TripleCLIPLoader',
      inputs: { clip_name1: f0, clip_name2: f1, clip_name3: f2 },
    }
  } else {
    throw new Error(`不支持的 CLIP 加载器：${loader}`)
  }
  return { graph, id: [id, 0], nextId }
}

/** 主模型加载器：三种（checkpoint / UNETLoader / UnetLoaderGGUF）。 */
function addUnet(graph, arch, modelFile, nextId) {
  const a = archDef(arch)
  const id = String(nextId++)
  if (a.unet === 'checkpoint') {
    graph[id] = { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: modelFile } }
  } else if (a.unet === 'unet') {
    graph[id] = { class_type: 'UNETLoader', inputs: { unet_name: modelFile, weight_dtype: 'default' } }
  } else if (a.unet === 'gguf') {
    // ComfyUI-GGUF 节点：GGUF 主模型只能用它加载，UNETLoader 读不到 .gguf
    graph[id] = { class_type: 'UnetLoaderGGUF', inputs: { unet_name: modelFile } }
  } else {
    throw new Error(`不支持的模型加载方式：${a.unet}（架构 ${arch}）`)
  }
  return { graph, model: [id, 0] }
}

/** VAE 加载；单文件 checkpoint 直接用自带的那一路（[ckpt, 2]）。 */
function addVae(graph, arch, vaeFile, ckptId, nextId) {
  const a = archDef(arch)
  if (!a.vae) {
    if (!ckptId) throw new Error(`架构 ${arch} 需要自带 VAE 的 checkpoint，但没给 ckptId`)
    return { graph, vae: [String(ckptId), 2], nextId }
  }
  const id = String(nextId++)
  graph[id] = { class_type: 'VAELoader', inputs: { vae_name: vaeFile || a.vae } }
  return { graph, vae: [id, 0], nextId }
}

/** ModelSampling* 补丁（shift 参数对画质影响很大，各架构不同）。 */
function addSampling(graph, arch, model, nextId) {
  const a = archDef(arch)
  if (!a.sampling) return { graph, model, nextId }
  const id = String(nextId++)
  graph[id] = {
    class_type: a.sampling.node,
    inputs: { shift: a.sampling.shift, model },
  }
  return { graph, model: [id, 0], nextId }
}

/**
 * SkipLayerGuidanceDiTSimple 补丁（MOSS-Image 专用）。
 *
 * 官方模板把它接在 ModelSampling 之后、KSampler 之前：跳过一部分 DiT 层做引导，
 * 抑制画面崩坏。关掉会「非常真实但细节容易崩」（官方原话）。
 * double_layers 留空串 = 不用双流层，只跳单流层。
 */
function addSlg(graph, arch, model, nextId) {
  const a = archDef(arch)
  if (!a.slg) return { graph, model, nextId }
  const id = String(nextId++)
  graph[id] = {
    class_type: a.slg.node,
    inputs: {
      model,
      double_layers: '',
      single_layers: a.slg.singleLayers || '22',
      start_percent: a.slg.startPercent ?? 0,
      end_percent: a.slg.endPercent ?? 1,
    },
  }
  return { graph, model: [id, 0], nextId }
}

/**
 * Z-Image Fun ControlNet Union 2.1（2026-11-11 新增）。
 *
 * 官方模板 image_z_image_turbo_fun_union_controlnet.json 的连法：
 *   UNETLoader → QwenImageDiffsynthControlnet.model → ModelSamplingAuraFlow → KSampler
 *   ModelPatchLoader → .model_patch；VAELoader → .vae；LoadImage(控制图) → .image
 * 即：Fun CN 是「改 model 的补丁」，必须插在主模型加载之后、采样之前。
 * 本机 ComfyUI 0.43 原生注册了 ModelPatchLoader / QwenImageDiffsynthControlnet，
 * 不需要装第三方节点；但权重必须在 model_patches/ 挂载点里（见 extra_model_paths.yaml）。
 */
function addFunControlnet(graph, controlnet, vae, model, nextId) {
  const patchId = String(nextId++)
  graph[patchId] = {
    class_type: 'ModelPatchLoader',
    inputs: { name: controlnet.patchFile },
  }
  const imgId = String(nextId++)
  graph[imgId] = { class_type: 'LoadImage', inputs: { image: controlnet.imageName } }
  const cnId = String(nextId++)
  graph[cnId] = {
    class_type: 'QwenImageDiffsynthControlnet',
    inputs: {
      model,
      model_patch: [patchId, 0],
      vae,
      image: [imgId, 0],
      strength: controlnet.strength ?? 1.0,
    },
  }
  return { graph, model: [cnId, 0], nextId }
}

/**
 * FLUX.1 Kontext 的条件链（2026-11-11 新增）。
 *
 * 官方模板 flux_kontext_dev_basic.json：
 *   CLIPTextEncode → ReferenceLatent(conditioning, latent) → FluxGuidance(2.5) → KSampler.positive
 *   ConditioningZeroOut(CLIPTextEncode) → KSampler.negative
 * 与 FLUX.2 的区别：Kontext 的参考图 latent **同时**是 KSampler 的起始 latent
 * （见 buildImageGraph 里的 latent 分支），FLUX.2 的空 latent + 纯条件注入不同。
 */
function addKontextConditioning(graph, posId, vaeEncId, guidance, nextId) {
  const refId = String(nextId++)
  graph[refId] = {
    class_type: 'ReferenceLatent',
    inputs: { conditioning: [posId, 0], latent: [vaeEncId, 0] },
  }
  const guidId = String(nextId++)
  graph[guidId] = {
    class_type: 'FluxGuidance',
    inputs: { conditioning: [refId, 0], guidance: guidance ?? 2.5 },
  }
  return { graph, posOut: [guidId, 0], nextId }
}

// ---------------------------------------------------------------- 文生图

// ---- 负向分块（2026-12-04）
//
// CLIPTextEncode 的窗口是 77 token，扣掉 BOS/EOS 只剩 75，按生产实测 4.68 字符/token
// 折算约 351 字符。超出的部分不是报错，是**静默丢弃** —— 这就是「分镜偶发带水印 / 发糊 /
// 发雾」的根因：负向串排在后面的水印词、风格负向、泛白锁全被砍掉了。
//
// 这里把负向按 tag 切成若干块（每块 ≤ NEG_CHUNK_CHARS，约 64 token，留余量给分词差异），
// 每块单独编码，再用 ConditioningConcat 沿 token 维拼成一条长负向。
export const NEG_CHUNK_CHARS = 300

export function negativeChunks(text, maxChars = NEG_CHUNK_CHARS) {
  const tags = String(text || '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
  if (!tags.length) return ['']
  const out = []
  let cur = []
  let len = 0
  for (const t of tags) {
    const add = t.length + (cur.length ? 2 : 0)
    if (cur.length && len + add > maxChars) {
      out.push(cur.join(', '))
      cur = [t]
      len = t.length
    } else {
      cur.push(t)
      len += add
    }
  }
  if (cur.length) out.push(cur.join(', '))
  return out
}

/**
 * 把一段超长文本编码成一条条件：按 tag 切块 → 每块 CLIPTextEncode → ConditioningConcat 串起来。
 *
 * 为什么需要：CLIPTextEncode 是 77 token 硬窗口，超出部分是**静默丢弃**，不报错。
 * 分镜正向串（画风 + 连续性 + 景别 + 角色锚 + 画面描述 + 画风强调）两三千字符，
 * 在 SDXL 上原来只有开头那段画风能进模型，角色和画面全被砍掉。
 * Concat 是沿 token 维拼接（t1 ++ t2），等于一条几百 token 的长条件 ——
 * 这就是 A1111 的 BREAK 语法在 ComfyUI 里的等价做法。
 *
 * @returns {{ id: string, nextId: number }}
 */
function addChunkedEncode(graph, { text, clip, nextId, maxChars = NEG_CHUNK_CHARS }) {
  const chunks = negativeChunks(text, maxChars)
  if (chunks.length <= 1) {
    const id = String(nextId++)
    graph[id] = { class_type: 'CLIPTextEncode', inputs: { text: chunks[0] || '', clip } }
    return { id, nextId }
  }
  let acc = null
  for (const t of chunks) {
    const id = String(nextId++)
    graph[id] = { class_type: 'CLIPTextEncode', inputs: { text: t, clip } }
    if (!acc) {
      acc = id
      continue
    }
    const cid = String(nextId++)
    graph[cid] = {
      class_type: 'ConditioningConcat',
      inputs: { conditioning_to: [acc, 0], conditioning_from: [id, 0] },
    }
    acc = cid
  }
  return { id: acc, nextId }
}

/**
 * 所有架构的文生图/图生图工作流。
 *
 * @param {object} o
 * @param {string} o.arch        架构键（sdxl / flux2 / qwen / ...）
 * @param {string} o.modelFile   主模型文件名
 * @param {string} o.prompt      正向提示词
 * @param {string} o.negative    负面提示词（不支持的架构会忽略）
 * @param {number} o.width,height
 * @param {number} o.seed
 * @param {number} o.steps,cfg
 * @param {string} o.sampler,scheduler  覆盖架构默认
 * @param {string} [o.initImageName]  img2img 的底图（ComfyUI input 目录里的文件名）
 * @param {number} [o.denoise]   img2img 降噪强度（有 initImageName 时生效）
 * @param {object} [o.controlnet] {file, imageName, strength, type}
 */
// ---------------------------------------------------------------- 增强链（2026-12-23）
//
// 把「放大模型 → 修脸 → 修手」接在主图 VAEDecode 之后，以及 SDXL 的 IPAdapter 身份锚。
// 需要的节点 / 权重（2026-12-23 已装进本机 D:/ComfyUI）：
//   UpscaleModelLoader + ImageUpscaleWithModel   内置节点 + upscale_models/（4x-UltraSharp / RealESRGAN anime）
//   FaceDetailer / UltralyticsDetectorProvider   Impact Pack + Impact Subpack + ultralytics/bbox/
//   IPAdapterUnifiedLoader / IPAdapterAdvanced   IPAdapter_plus + ipadapter/ + clip_vision/
//   UltimateSDUpscale                            UltimateSDUpscale + upscale_models/
// 权重不在时 ComfyUI 会报 value_not_in_list；调用方（image.js）按配置与能力提前告警。

const FACE_MODEL = 'bbox/face_yolov8m.pt'
const HAND_MODEL = 'bbox/hand_yolov8s.pt'
const IPADAPTER_CLIP = 'CLIP-ViT-H-14-laion2B-s32B-b79K.safetensors'

/**
 * 这个架构能挂哪类增强。
 * 修脸 / 修手 / USDU 内部走标准 KSampler（model + positive + negative + clip + vae），
 * 只有 SDXL / SD3.5 / Anima / NewBie 这类走 KSampler 的架构能接；
 * FLUX.2 / Qwen / MOSS / H3 是 SamplerCustomAdvanced 或自带条件节点，只做图像级放大。
 */
export function postSupport(arch) {
  const a = archDef(arch)
  const standard = !a.customAdvanced && arch !== 'h3Image' && a.editMode !== 'mossEdit'
  return { face: standard, hand: standard, usdu: standard, ipAdapter: arch === 'sdxl' }
}

const ANIME_RE = /noob|animagine|pony|guofeng|anime|illustrious|anima|newbie|qwen.*edit/i

/** 是不是动漫/二次元家族（决定默认放大模型用 anime 版还是写实版）。 */
export function isAnimeFamily(arch, modelFile = '') {
  if (arch === 'anima' || arch === 'newbie') return true
  return ANIME_RE.test(String(modelFile || ''))
}

/** 默认放大模型：动漫用 RealESRGAN_x4plus_anime_6B，写实/其它用 4x-UltraSharp。 */
export function defaultUpscaleModel(arch, modelFile = '') {
  return isAnimeFamily(arch, modelFile) ? 'RealESRGAN_x4plus_anime_6B.pth' : '4x-UltraSharp.pth'
}

/**
 * 在已解码的 IMAGE 后面接增强链。
 * enhance:
 *   true                     旧行为（lanczos 2x + 锐化，零下载）
 *   { upscale, upscaleBy, upscaleModel, face, hand, usdu, ... }  新增强链
 * 返回 { nextId, imageRef, applied }。
 */
export function appendPostChain(graph, startId, imageRef, ctx = {}) {
  let nextId = Number(startId)
  let ref = imageRef
  const { enhance, arch, modelFile, model, clip, vae, posRef, negRef, seed, cfgv, smp, sch, width, height } = ctx
  if (!enhance) return { nextId, imageRef: ref, applied: [] }
  if (enhance === true) {
    const ch = appendEnhanceChain(graph, nextId, ref)
    return { nextId: ch.nextId, imageRef: ch.imageRef, applied: ['legacy'] }
  }
  const opt = typeof enhance === 'object' ? enhance : {}
  const sup = postSupport(arch)
  const applied = []
  const upModel = opt.upscaleModel || defaultUpscaleModel(arch, modelFile)
  let upLoaderId = null
  const ensureUpscaleLoader = () => {
    if (upLoaderId) return upLoaderId
    upLoaderId = String(nextId++)
    graph[upLoaderId] = { class_type: 'UpscaleModelLoader', inputs: { model_name: upModel } }
    return upLoaderId
  }
  const by = Number(opt.upscaleBy) > 0 ? Number(opt.upscaleBy) : 2

  if (opt.usdu && sup.usdu) {
    const loaderId = ensureUpscaleLoader()
    const id = String(nextId++)
    const tile = Number(opt.tileWidth) > 0 ? Math.round(Number(opt.tileWidth)) : 1024
    graph[id] = {
      class_type: 'UltimateSDUpscale',
      inputs: {
        image: ref,
        model,
        positive: posRef,
        negative: negRef,
        vae,
        upscale_by: by,
        seed: Number(seed || 0),
        steps: Number(opt.usduSteps) > 0 ? Number(opt.usduSteps) : 20,
        cfg: cfgv,
        sampler_name: smp,
        scheduler: sch,
        denoise: Number(opt.usduDenoise) > 0 ? Number(opt.usduDenoise) : 0.3,
        upscale_model: [loaderId, 0],
        mode_type: 'Linear',
        tile_width: tile,
        tile_height: Number(opt.tileHeight) > 0 ? Math.round(Number(opt.tileHeight)) : tile,
        mask_blur: 8,
        tile_padding: 32,
        seam_fix_mode: 'None',
        seam_fix_denoise: 1,
        seam_fix_width: 64,
        seam_fix_mask_blur: 8,
        seam_fix_padding: 16,
        force_uniform_tiles: true,
        tiled_decode: false,
        batch_size: 1,
      },
    }
    ref = [id, 0]
    applied.push('usdu')
  } else {
    if (opt.upscale) {
      const loaderId = ensureUpscaleLoader()
      const upId = String(nextId++)
      graph[upId] = { class_type: 'ImageUpscaleWithModel', inputs: { upscale_model: [loaderId, 0], image: ref } }
      ref = [upId, 0]
      // 4x 超分模型直接出图太大：按 upscaleBy 缩回目标尺寸（默认 2x）
      const scId = String(nextId++)
      graph[scId] = {
        class_type: 'ImageScale',
        inputs: {
          image: ref,
          upscale_method: 'lanczos',
          width: Math.max(64, Math.round((Number(width) || 1024) * by)),
          height: Math.max(64, Math.round((Number(height) || 1024) * by)),
          crop: 'disabled',
        },
      }
      ref = [scId, 0]
      applied.push('upscale')
    }
    const details = []
    if (opt.face) details.push(['face', FACE_MODEL, Number(opt.faceDenoise) > 0 ? Number(opt.faceDenoise) : 0.4])
    if (opt.hand) details.push(['hand', HAND_MODEL, Number(opt.handDenoise) > 0 ? Number(opt.handDenoise) : 0.55])
    for (const [kind, detModel, denoise] of details) {
      if (!sup[kind]) continue
      const detId = String(nextId++)
      graph[detId] = { class_type: 'UltralyticsDetectorProvider', inputs: { model_name: detModel } }
      const guideSize = Number(opt.guideSize) > 0 ? Number(opt.guideSize) : (arch === 'sdxl' || arch === 'sd35' ? 1024 : 768)
      const maxSize = Number(opt.maxSize) > 0 ? Number(opt.maxSize) : Math.round((guideSize * 1.5) / 8) * 8
      const id = String(nextId++)
      graph[id] = {
        class_type: 'FaceDetailer',
        inputs: {
          image: ref,
          model,
          clip,
          vae,
          guide_size: guideSize,
          guide_size_for: true,
          max_size: maxSize,
          seed: Number(seed || 0) + (kind === 'face' ? 1 : 2),
          steps: Number(opt.detailerSteps) > 0 ? Number(opt.detailerSteps) : 20,
          cfg: cfgv,
          sampler_name: smp,
          scheduler: sch,
          positive: posRef,
          negative: negRef,
          denoise,
          feather: 8,
          noise_mask: true,
          force_inpaint: true,
          bbox_threshold: 0.4,
          bbox_dilation: 10,
          bbox_crop_factor: 3.0,
          sam_detection_hint: 'center-1',
          sam_dilation: 0,
          sam_threshold: 0.93,
          sam_bbox_expansion: 0,
          sam_mask_hint_threshold: 0.7,
          sam_mask_hint_use_negative: 'False',
          drop_size: 10,
          bbox_detector: [detId, 0],
          wildcard: '',
          cycle: 1,
        },
      }
      ref = [id, 0]
      applied.push(kind)
    }
  }
  return { nextId, imageRef: ref, applied }
}

export function buildImageGraph(o) {
  const {
    arch,
    modelFile,
    prompt,
    negative = '',
    width,
    height,
    seed = 0,
    steps,
    cfg,
    sampler,
    scheduler,
    initImageName,
    refImages = [],
    denoise,
    controlnet,
    enhance = false,
    clipSkip,
    ipAdapter,
    ecosystem = [], // 勾选的生态 id（2026-11-11 新增）；空数组 = 一个都不挂
    identityPrompt = '', // 分镜短身份签名（2026-11-13）
  } = o

  const a = archDef(arch)
  // 单文件 checkpoint 的参数模板（Juggernaut / NoobAI / Pony …），没有就是 null
  const tune = checkpointTuning(modelFile)
  // initImageName 是解构出来的 const；FLUX.2 的参考图分支会「消费」掉它
  // （参考图进了 ReferenceLatent 就不能再当起始 latent），所以用可变副本。
  let bgImage = initImageName
  // 参考图编辑档跟纯文生图档不一样（官方 edit 模板是 30 步 / cfg 4 / euler / normal）。
/**
 * MOSS 参考图强度。官方节点语义：0=忽略，1=不变，>1=加强。
 *
 * 默认 1.35：比"不变"明显加强，但还能换场景。
 * 可用环境变量 MANJU_MOSS_REF_STRENGTH 临时覆盖（只给对照实验用）。
 */
// 参考图编辑的编码格式（2026-11-13）：
// 官方节点给了三档 —— ai-toolkit / ai-toolkit (kv_cache off) / Moss-Image-Edit。
// 我们一直写死 Moss-Image-Edit，而它有个已知副作用：吃了参考图整张会提亮一档、
// 脸会被同化成参考图那张（更嫩）。换 ai-toolkit 走另一套参考编码，先测它漂不漂。
function mossEditFormat(a) {
  const env = String(process.env.MANJU_MOSS_EDIT_FORMAT || '').trim()
  if (env) return env
  return a?.editFormat || 'Moss-Image-Edit'
}

function mossRefStrength(a) {
  const env = Number(process.env.MANJU_MOSS_REF_STRENGTH)
  if (Number.isFinite(env) && env >= 0) return env
  const v = Number(a?.mossRefStrength)
  return Number.isFinite(v) && v >= 0 ? v : 1.35
}

  const mossEditArch = a.editMode === 'mossEdit'
  const mossEditReady = mossEditArch && (refImages.length > 0 || Boolean(initImageName))
  const stp = steps ?? (mossEditReady ? (a.editSteps ?? a.steps) : (tune?.steps ?? a.steps))
  const cfgv = cfg ?? (mossEditReady ? (a.editCfg ?? a.cfg) : (tune?.cfg ?? a.cfg))
  const smp = sampler ?? (mossEditReady ? (a.editSampler ?? a.sampler) : (tune?.sampler ?? a.sampler))
  const sch = scheduler ?? (mossEditReady ? (a.editScheduler ?? a.scheduler) : (tune?.scheduler ?? a.scheduler))
  const negativeText = a.negative
    ? negative || 'lowres, bad anatomy, bad hands, text, watermark, signature, worst quality'
    : ''

  let graph = {}
  let nextId = 1

  // ---- 1. 主模型
  const u = addUnet(graph, arch, modelFile, nextId)
  graph = u.graph
  nextId = Math.max(...Object.keys(graph).map(Number)) + 1
  // 注意：u.model 是 ["1", 0] 这种 [节点id, 输出槽] 的形状。
  // 想拿节点 id 必须取 [0]，不能对数组用 Object.keys —— 那会拿到 "0"/"1" 下标，
  // 曾经因此把 CLIP 和 VAE 的引用写成 ["0", 0]，指向根本不存在的节点。
  const ckptId = a.unet === 'checkpoint' ? u.model[0] : null
  let model = u.model

  // ---- 2. VAE
  const v = addVae(graph, arch, o.vaeFile, ckptId, nextId)
  graph = v.graph
  nextId = Math.max(...Object.keys(graph).map(Number)) + 1
  const vae = v.vae

  // ---- 3. 文本编码器
  const c = addClip(graph, a.clip, nextId, modelFile)
  graph = c.graph
  nextId = Math.max(...Object.keys(graph).map(Number)) + 1
  let clip = c.id || [String(ckptId), 1] // checkpoint 架构用自己的 CLIP
  if (!Array.isArray(clip)) clip = [String(clip), 0]
  // Clip Skip：SDXL 动漫系（NoobAI / Animagine / Pony…）社区惯例跳过最后一层
  const clipSkipN = Number(clipSkip ?? tune?.clipSkip ?? 0)
  if (clipSkipN > 0) {
    const csId = String(nextId++)
    graph[csId] = {
      class_type: 'CLIPSetLastLayer',
      inputs: { clip, stop_at_clip_layer: -Math.abs(Math.round(clipSkipN)) },
    }
    clip = [csId, 0]
  }
  // IPAdapter 身份锚（SDXL 参考图；2026-12-23）：UnifiedLoader 自动加载
  // ipadapter/ip-adapter-plus_sdxl_vit-h 与 clip_vision/CLIP-ViT-H-14
  if (ipAdapter?.imageName && arch === 'sdxl') {
    const uniId = String(nextId++)
    graph[uniId] = {
      class_type: 'IPAdapterUnifiedLoader',
      inputs: { model, preset: ipAdapter.preset || 'PLUS (high strength)' },
    }
    const cvId = String(nextId++)
    graph[cvId] = { class_type: 'CLIPVisionLoader', inputs: { clip_name: ipAdapter.clipVision || IPADAPTER_CLIP } }
    const imgId = String(nextId++)
    graph[imgId] = { class_type: 'LoadImage', inputs: { image: ipAdapter.imageName } }
    const iaId = String(nextId++)
    graph[iaId] = {
      class_type: 'IPAdapterAdvanced',
      inputs: {
        model: [uniId, 0],
        ipadapter: [uniId, 1],
        image: [imgId, 0],
        weight: Number(ipAdapter.weight ?? 0.75),
        weight_type: ipAdapter.weightType || 'linear',
        combine_embeds: 'concat',
        start_at: Number(ipAdapter.startAt ?? 0),
        end_at: Number(ipAdapter.endAt ?? 1),
        embeds_scaling: 'V only',
        clip_vision: [cvId, 0],
      },
    }
    model = [iaId, 0]
  }

  // ---- 4. 提示词编码
  //
  // 三种情况，别混：
  //   ① qwenEdit + 有图 → TextEncodeQwenImageEditPlus（参考图进条件，同时当起始 latent）
  //   ② flux2   + 有图 → 普通 CLIPTextEncode，另用 ReferenceLatent 把图挂到条件上
  //                        （**不动起始 latent**，仍用空 latent —— 这是官方编辑模板的连法）
  //   ③ 其余（含 flux2/qwenEdit 没给图）→ 普通 CLIPTextEncode，纯文字出图
  const isQwenEdit = arch === 'qwenEdit'
  // 2026-11-10 修：以前这里只认 initImageName。角色卡那条路只给 refImages、
  // 不给 initImage，于是 allRefs 是空的、LoadImage 也不建 —— 参考图被静默丢掉，
  // 界面上却显示「已带参考图」，出来的图各画各的。FLUX.2 和 Krea 2 都走这条
  // referenceLatent 路，所以必须把 refImages 也算进条件。
  const isFlux2Ref = a.editMode === 'referenceLatent' && (Boolean(bgImage) || refImages.length > 0)

  // 收集这次要喂给模型的所有参考图（本地 input 目录里的文件名）。
  // 顺序很讲究：**底图排第一**（img2img 会把第一张当画布），后面才是补充的身份参考。
  // Qwen-Edit 实测只有 image1/2/3 三个槽，多出来的会丢，所以这里就截到 3。
  // 参考图上限由架构决定：Qwen-Edit 只有 image1/2/3 三个槽，MiniMax H3 最多 16 张。
  const refCap = a.maxRefs ?? 3
  const allRefs = []
  if (bgImage) allRefs.push(bgImage)
  for (const r of refImages) {
    if (allRefs.length >= refCap) break
    if (r && !allRefs.includes(r)) allRefs.push(r)
  }

  // MOSS-Image 的编辑模式：有参考图才走（没图时跟以前一模一样，纯文生图）
  const isMossEdit = mossEditReady && allRefs.length > 0
  // Kontext 编辑：有参考图才走（没图就是纯文生图，起始 latent 用空 latent）
  const isKontext = a.editMode === 'kontextInitLatent' && allRefs.length > 0
  // MiniMax H3 Image：条件节点自产 positive + latent，参考图最多 16 张，单独一条分支。
  const isH3 = arch === 'h3Image'
  const posId = String(nextId++)
  // 参考图只加载一次，后面各分支复用，否则同一张图会被跑两遍白吃解码时间
  const refLoadIds = []
  if (isQwenEdit || isFlux2Ref || isMossEdit || isKontext || isH3) {
    for (const r of allRefs) {
      const id = String(nextId++)
      graph[id] = { class_type: 'LoadImage', inputs: { image: r } }
      refLoadIds.push(id)
    }
  }
  const refLoadId = refLoadIds[0] || null
  // TextEncodeMOSSImageEdit 的参考图是 autogrow 输入，API 里键名必须写成
  // 「images.image_0 / images.image_1 …」这种带前缀的扁平键（值是 [节点id, 输出槽]）；
  // 写成嵌套对象 { images: { image_0: [...] } } 会被判成「缺少输入 images.image_0」。
  const mossRefInputs = () => {
    const m = {}
    refLoadIds.forEach((id, i) => { m[`images.image_${i}`] = [id, 0] })
    return m
  }

  if (isH3) {
    // MiniMaxH3ImageConditioning 同时给两样东西：
    //   输出槽 0 = positive（CONDITIONING）、输出槽 1 = LATENT
    // 所以它既替代 CLIPTextEncode，也替代 EmptyLatentImage；
    // 尺寸必须由 width/height 输入交代（32 的倍数），否则节点不知道画多大。
    // 参考图用 autogrow 扁平键 images.image_0…（和 MOSS 同一套写法，最多 16 张），
    // 提示词里要用 <Picture 1>…<Picture N> 点名第几张。
    graph[posId] = {
      class_type: 'MiniMaxH3ImageConditioning',
      inputs: {
        clip,
        vae,
        prompt,
        width: snap(width, a.latent.step),
        height: snap(height, a.latent.step),
        ...mossRefInputs(),
      },
    }
  } else if (isQwenEdit && refLoadIds.length) {
    // 三个槽按顺序填，有几个填几个（多余槽位留空，节点签名是 optional）
    const slots = {}
    refLoadIds.forEach((id, i) => {
      if (i < 3) slots[`image${i + 1}`] = [id, 0]
    })
    graph[posId] = {
      class_type: 'TextEncodeQwenImageEditPlus',
      inputs: { clip, vae, ...slots, prompt },
    }
  } else if (isMossEdit && refLoadIds.length) {
    graph[posId] = {
      class_type: 'TextEncodeMOSSImageEdit',
      inputs: { clip, prompt, vae, edit_format: mossEditFormat(a), image_strength: mossRefStrength(a), ...mossRefInputs() },
    }
  } else {
    // SDXL 是 77 token 的 CLIP：正向串两千多字符，不分块就只有开头那段画风能进模型。
    if (arch === 'sdxl') {
      const enc = addChunkedEncode(graph, { text: prompt, clip, nextId })
      graph[posId] = graph[enc.id]
      delete graph[enc.id]
      nextId = enc.nextId
    } else {
      graph[posId] = { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip } }
    }
  }

  const negId = String(nextId++)
  if (negativeText) {
    if (isMossEdit && refLoadIds.length) {
      // 负向也得走同一个节点：参考图的 attention 只在同一条条件链里才一致
      graph[negId] = {
        class_type: 'TextEncodeMOSSImageEdit',
        inputs: { clip, prompt: negativeText, vae, edit_format: mossEditFormat(a), image_strength: mossRefStrength(a), ...mossRefInputs() },
      }
    } else if (arch === 'sdxl' && negativeChunks(negativeText).length > 1) {
      // 2026-12-04：负向超长时**分块编码再拼接**，而不是交给 CLIP 静默截断。
      //
      // 只对 SDXL 生效 —— 它是全仓唯一「文本编码器是 77 token CLIP」的架构。
      // Qwen / Gemma / T5 那些（qwen / anima / newbie / moss / sd35 / flux2 …）的文本
      // 编码器窗口是几百到几千 token，整段塞进去本来就完整，分块反而白拆一次。
      //
      // 背景：CLIPTextEncode 是 77 token 硬窗口（含 BOS/EOS 只剩 75，约 351 字符）。
      // 分镜负向由「反多余手 + 反重影 + 反泛白 + BASE + 风格负向」拼成，长的时候 1600 字符，
      // 原来整段塞一个节点 → 后半段（水印 / 风格负向 / 泛白锁）一条都进不去模型。
      // 现在按 tag 切成 ≤300 字符（约 64 token，留余量给 CLIP 分词差异）的块，
      // 每块一个 CLIPTextEncode，再用 ConditioningConcat 把 token 序列接起来。
      // 用 Concat 而不是 Combine：Combine 是把多条条件**求平均**，负向会被稀释一半；
      // Concat 是沿 token 维拼接（t1 ++ t2），等于一条几百 token 的长负向。
      const enc = addChunkedEncode(graph, { text: negativeText, clip, nextId })
      graph[negId] = graph[enc.id]
      delete graph[enc.id]
      nextId = enc.nextId
    } else {
      graph[negId] = { class_type: 'CLIPTextEncode', inputs: { text: negativeText, clip } }
    }
  } else {
    // 不支持负面提示词的架构（FLUX.2 / Z-Image）：用零条件占位，
    // 否则 CFG=1 时正负两条同样的路径会互相抵消成灰图。
    graph[negId] = { class_type: 'ConditioningZeroOut', inputs: { conditioning: [posId, 0] } }
  }

  // ---- 4b. FLUX.2 的参考图注入（ReferenceLatent）
  //
  // 官方编辑模板的连法是：参考图 → VAEEncode → ReferenceLatent.vae 槽，
  // 正向条件从 ReferenceLatent 出来继续往下走。起始 latent 保持空 —— 
  // 如果像 img2img 那样把参考图当起始 latent，出来的会是「低清重绘」而不是「按指令改」。
  let posOut = [posId, 0]
  let kontextVaeEncId = null
  if (isKontext) {
    // 参考图 → VAEEncode → 既当 ReferenceLatent 的 latent，也当 KSampler 起始 latent。
    // 官方模板里这一份 VAEEncode 的输出被两个地方共用，这里也复用同一个节点 id。
    const lid = refLoadIds[0]
    const encId = String(nextId++)
    graph[encId] = { class_type: 'VAEEncode', inputs: { pixels: [lid, 0], vae } }
    kontextVaeEncId = encId
    const chain = addKontextConditioning(graph, posId, encId, a.guidance, nextId)
    graph = chain.graph
    nextId = chain.nextId
    posOut = chain.posOut
  }
  if (isFlux2Ref) {
    // 多张参考图用 ReferenceLatent **链式**串起来：
    //   条件 → Ref(图1) → Ref(图2) → Ref(图3)
    // 官方模板只示范了一张，但 ReferenceLatent 是「往条件上追加一个参考 latent」，
    // 串多个是同一语义的叠加，不会互相覆盖。
    let condRef = [posId, 0]
    for (const lid of refLoadIds) {
      const encId = String(nextId++)
      graph[encId] = { class_type: 'VAEEncode', inputs: { pixels: [lid, 0], vae } }
      const refId = String(nextId++)
      graph[refId] = {
        class_type: 'ReferenceLatent',
        inputs: { conditioning: condRef, latent: [encId, 0] },
      }
      condRef = [refId, 0]
    }
    posOut = condRef
    // 出了这条分支就把底图标记成「已消费」，
    // 下面的 latent 分支才会用空 latent 而不是又编一次底图
    bgImage = null
  }

  // MOSS 编辑：参考图只走条件（reference latents），起始 latent 必须是空的 ——
  // 拿参考图当起始 latent 会变成「低清重绘」，那不是编辑。
  if (isMossEdit) bgImage = null

  // ---- 4c. 短身份签名独立成一条 conditioning（2026-11-13）
  // 分镜 prompt 常 2500-3100 字符，长 charTags 排在中后段，CLIPTextEncode
  // 位置权重低 → 老张每镜一张脸。单独编码短签名再 concat，身份锚不被稀释。
  // 只在纯文生图分支挂：编辑模式（MOSS/Qwen/FLUX.2/Kontext）有自己的条件链，
  // 混一条额外 CLIPTextEncode 会破坏参考图 attention 的一致性。
  if (identityPrompt && !isQwenEdit && !isFlux2Ref && !isMossEdit && !isKontext && !isH3) {
    const idenId = String(nextId++)
    graph[idenId] = { class_type: 'CLIPTextEncode', inputs: { text: identityPrompt, clip } }
    const concatId = String(nextId++)
    graph[concatId] = {
      class_type: 'ConditioningConcat',
      inputs: { conditioning_to: posOut, conditioning_from: [idenId, 0] },
    }
    posOut = [concatId, 0]
  }

  // ---- 5. latent（有底图就 VAEEncode，没有就空 latent）
  let latentId
  // MiniMax H3：条件节点输出槽 1 就是 latent，不建 EmptyLatentImage、也不 VAEEncode 底图。
  const h3Latent = isH3 ? [posId, 1] : null
  if (isH3) {
    bgImage = null
    latentId = null
  } else if (isKontext && kontextVaeEncId) {
    // Kontext 编辑：起始 latent 直接复用参考图的那份 VAEEncode，
    // 不再另建 LoadImage / ImageScale / VAEEncode（官方模板就是这么共用一根线）。
    latentId = kontextVaeEncId
    bgImage = null
  } else if (bgImage) {
    // Qwen-Edit 已经为参考图 LoadImage 过了，直接复用；其余架构这里才第一次加载底图
    const loadId = refLoadId || String(nextId++)
    if (!refLoadId) graph[loadId] = { class_type: 'LoadImage', inputs: { image: bgImage } }
    // 底图尺寸通常跟目标不一致，先缩放到目标尺寸再编码，否则出来的图会被拉伸
    const scaleId = String(nextId++)
    graph[scaleId] = {
      class_type: 'ImageScale',
      inputs: {
        image: [loadId, 0],
        upscale_method: 'lanczos',
        width: snap(width, a.latent.step),
        height: snap(height, a.latent.step),
        crop: 'center',
      },
    }
    latentId = String(nextId++)
    graph[latentId] = { class_type: 'VAEEncode', inputs: { pixels: [scaleId, 0], vae } }
  } else {
    latentId = String(nextId++)
    graph[latentId] = {
      class_type: a.latent.node,
      inputs: {
        width: snap(width, a.latent.step),
        height: snap(height, a.latent.step),
        batch_size: 1,
      },
    }
  }

  // ---- 6. ControlNet
  //   ① SDXL Union：ControlNetLoader + ControlNetApplyAdvanced（老路）
  //   ② Z-Image Fun ControlNet：ModelPatchLoader + QwenImageDiffsynthControlnet（生态勾选才走）
  //      这条是「改 model 的补丁」，插在 ModelSampling 之前由 addFunControlnet 接管 model。
  let posRef = posOut
  let negRef = [negId, 0]
  const funCnOn = controlnet?.funControlnet && controlnet?.patchFile && controlnet?.imageName
  if (funCnOn) {
    const fc = addFunControlnet(graph, controlnet, vae, model, nextId)
    graph = fc.graph
    nextId = fc.nextId
    model = fc.model
  } else if (controlnet?.file && controlnet?.imageName) {
    const cnLoadId = String(nextId++)
    graph[cnLoadId] = { class_type: 'ControlNetLoader', inputs: { control_net_name: controlnet.file } }
    const cnImgId = String(nextId++)
    graph[cnImgId] = { class_type: 'LoadImage', inputs: { image: controlnet.imageName } }
    // Union 模型靠 type 参数切换模式：openpose / canny / depth / lineart / tile
    const applyId = String(nextId++)
    graph[applyId] = {
      class_type: 'ControlNetApplyAdvanced',
      inputs: {
        positive: posRef,
        negative: negRef,
        control_net: [cnLoadId, 0],
        image: [cnImgId, 0],
        strength: controlnet.strength ?? 0.85,
        start_percent: 0,
        end_percent: 0.9,
        vae,
      },
    }
    posRef = [applyId, 0]
    negRef = [applyId, 1]
  }

  // ---- 7. ModelSampling 补丁（shift 对画质影响很大，各架构不同）
  // 必须在采样节点建好之前接进去：先补 model，再拿补丁后的 model 去采样。
  if (a.sampling) {
    const sid = String(nextId++)
    graph[sid] = {
      class_type: a.sampling.node,
      inputs: { shift: a.sampling.shift, model },
    }
    model = [sid, 0]
  }

  // ---- 7a. MOSS-Image 编辑 LoRA（有参考图时才挂）
  // 官方 image_moss_image_edit 模板：UNETLoader → LoraLoaderModelOnly → SLG。
  // 不挂这个 LoRA 直接喂参考图，模型不会按指令改。
  if (isMossEdit) {
    const lid = String(nextId++)
    graph[lid] = {
      class_type: 'LoraLoaderModelOnly',
      inputs: { model, lora_name: a.editLora, strength_model: 1 },
    }
    model = [lid, 0]
  }

  // ---- 7b. Skip Layer Guidance（MOSS-Image 专用）
  // 必须夹在 ModelSampling 之后、采样之前：SLG 是「改 model 行为」的补丁，
  // 顺序反了就成了「改完再补 shift」，效果不对。
  if (a.slg) {
    const slgId = String(nextId++)
    graph[slgId] = {
      class_type: a.slg.node,
      inputs: {
        model,
        double_layers: '',
        single_layers: a.slg.singleLayers || '22',
        start_percent: a.slg.startPercent ?? 0,
        end_percent: isMossEdit && a.editSlgEnd != null ? a.editSlgEnd : (a.slg.endPercent ?? 1),
      },
    }
    model = [slgId, 0]
  }

  // ---- 8. 采样
  if (a.customAdvanced) {
    // FLUX.2 走 SamplerCustomAdvanced：RandomNoise + KSamplerSelect + Flux2Scheduler + CFGGuider
    const noiseId = String(nextId++)
    graph[noiseId] = { class_type: 'RandomNoise', inputs: { noise_seed: seed } }
    const selId = String(nextId++)
    graph[selId] = { class_type: 'KSamplerSelect', inputs: { sampler_name: smp } }
    const schId = String(nextId++)
    const latW = snap(width, a.latent.step)
    const latH = snap(height, a.latent.step)
    graph[schId] = {
      class_type: 'Flux2Scheduler',
      inputs: { steps: stp, width: latW, height: latH },
    }
    const guidId = String(nextId++)
    graph[guidId] = {
      class_type: 'CFGGuider',
      inputs: { model, positive: posRef, negative: negRef, cfg: cfgv },
    }
    const sampleId = String(nextId++)
    graph[sampleId] = {
      class_type: 'SamplerCustomAdvanced',
      inputs: {
        noise: [noiseId, 0],
        guider: [guidId, 0],
        sampler: [selId, 0],
        sigmas: [schId, 0],
        latent_image: h3Latent || [latentId, 0],
      },
    }
    const decId = String(nextId++)
    graph[decId] = { class_type: 'VAEDecode', inputs: { samples: [sampleId, 0], vae } }
    // 出图后放大 + 轻度锐化（enhance 开关，默认关）：链插在 VAEDecode 之后、SaveImage 之前，
    // 与架构无关；全链只留一个 SaveImage，收产物才不会拿到中间图。
    let saveRef = [decId, 0]
    {
      const ch = appendPostChain(graph, nextId, saveRef, { enhance, arch, modelFile, model, clip, vae, posRef, negRef, seed, stp, cfgv, smp, sch, width, height })
      nextId = ch.nextId
      saveRef = ch.imageRef
    }
    graph[String(nextId++)] = { class_type: 'SaveImage', inputs: { images: saveRef, filename_prefix: 'manju' } }
  } else {
    // 降噪强度：
    //   edit 类架构（qwenEdit / flux2）—— 身份信息走条件路径，
    //     **必须 denoise=1**。官方模板实测就是 1；降到 0.5 反而把它当 img2img 重绘，
    //     脸和服装会被「重画」掉，一致性反而更差。
    //   纯 img2img（SDXL 这类，靠底图当起点）—— 才用低降噪保结构。
    const isEditArch = Boolean(a.editMode)
    const den = bgImage && !isEditArch ? (denoise ?? 0.5) : 1
    const ksId = String(nextId++)
    graph[ksId] = {
      class_type: 'KSampler',
      inputs: {
        seed,
        steps: stp,
        cfg: cfgv,
        sampler_name: smp,
        scheduler: sch,
        denoise: den,
        model,
        positive: posRef,
        negative: negRef,
        latent_image: h3Latent || [latentId, 0],
      },
    }
    const decId = String(nextId++)
    graph[decId] = { class_type: 'VAEDecode', inputs: { samples: [ksId, 0], vae } }
    // 出图后放大 + 轻度锐化（enhance 开关，默认关）：链插在 VAEDecode 之后、SaveImage 之前，
    // 与架构无关；全链只留一个 SaveImage，收产物才不会拿到中间图。
    let saveRef = [decId, 0]
    {
      const ch = appendPostChain(graph, nextId, saveRef, { enhance, arch, modelFile, model, clip, vae, posRef, negRef, seed, stp, cfgv, smp, sch, width, height })
      nextId = ch.nextId
      saveRef = ch.imageRef
    }
    graph[String(nextId++)] = { class_type: 'SaveImage', inputs: { images: saveRef, filename_prefix: 'manju' } }
  }

  return graph
}

/**
 * 单独构造 ControlNet 预处理图（把彩色图转成控制图）。
 *
 * 实测本机 ComfyUI 0.43 内置的预处理器**只有 Canny 一个**：
 *   comfy_extras/nodes_canny.py          → Canny（边缘）
 *   comfy_extras/nodes_depth_anything_3 → 要先 LoadDA3Model 下权重，链路长且重
 * OpenPose / Lineart / Tile 全在 comfyui_controlnet_aux 那个第三方插件里，本机没装。
 *
 * 所以这里只承诺 canny；其余类型如实报错并给出办法，
 * 而不是编一个不存在的节点名让 ComfyUI 抛「节点不存在」。
 */
export function buildPreprocessorGraph({ type, imageName, lowThreshold = 0.4, highThreshold = 0.8 }) {
  if (type !== 'canny') {
    const hint = {
      openpose: 'OpenPose 需要装 comfyui_controlnet_aux 插件（含 DWPose 权重），本机还没有。',
      lineart: 'Lineart 需要装 comfyui_controlnet_aux 插件，本机还没有。',
      depth: '内置的 Depth Anything 3 要先加载模型权重，链路更长；装 comfyui_controlnet_aux 更省事。',
      tile: 'Tile 不需要预处理图 —— 直接把原图当控制图，type 选 tile 即可。',
    }[type]
    throw new Error(
      `预处理器「${type}」本机不可用。${hint || ''}\n` +
        '现在的办法：① 用 type=canny（唯一内置的）；② 自己画/找一张骨架图，当作 controlnet.image 传进来（跳过预处理）；' +
        '③ 想要 OpenPose，让我帮你装 comfyui_controlnet_aux。',
    )
  }
  const g = {}
  g['1'] = { class_type: 'LoadImage', inputs: { image: imageName } }
  g['2'] = {
    class_type: 'Canny',
    inputs: { image: ['1', 0], low_threshold: lowThreshold, high_threshold: highThreshold },
  }
  g['3'] = { class_type: 'SaveImage', inputs: { images: ['2', 0], filename_prefix: 'manju_pre' } }
  return g
}

// ---------------------------------------------------------------- 一键优化：出图后放大 + 轻度锐化
// 与架构无关：只作用在已经解码成 IMAGE 的图上，Krea 2 / FLUX.2 / MOSS / SDXL 全共用。
// 节点都是 ComfyUI 0.43 内置（ImageScaleBy / ImageSharpen），零下载、不重采样、不花额度。
// 硬规矩：整条链只能有一个 SaveImage —— 收产物是「遍历 outputs 找第一个 images」，
// 中间节点要是也吐图，Object.keys 顺序不保证终稿在最后，就会拿回中间图。

/** 把「放大 + 锐化」链接到一张现成的 IMAGE 上，返回链尾引用与下一个可用节点号。 */
export function appendEnhanceChain(graph, startId, imageRef, opts = {}) {
  let nextId = Number(startId)
  const scaleBy = Number(opts.scaleBy) > 0 ? Number(opts.scaleBy) : 2
  const upscaleMethod = opts.upscaleMethod || 'lanczos'
  const sh = opts.sharpen || {}
  const scaleId = String(nextId++)
  graph[scaleId] = {
    class_type: 'ImageScaleBy',
    inputs: { image: imageRef, upscale_method: upscaleMethod, scale_by: scaleBy },
  }
  const sharpId = String(nextId++)
  graph[sharpId] = {
    class_type: 'ImageSharpen',
    inputs: {
      image: [scaleId, 0],
      sharpen_radius: Number(sh.sharpen_radius) || 1,
      sigma: Number(sh.sigma) || 1.0,
      alpha: Number.isFinite(Number(sh.alpha)) ? Number(sh.alpha) : 0.35,
    },
  }
  return { imageRef: [sharpId, 0], nextId }
}

/** 独立的一键优化工作流：LoadImage → 放大 → 锐化 → 唯一一个 SaveImage。 */
export function buildEnhanceGraph({ imageName, scaleBy = 2, upscaleMethod = 'lanczos', sharpen } = {}) {
  if (!imageName) throw new Error('buildEnhanceGraph 需要 imageName')
  const g = {}
  g['1'] = { class_type: 'LoadImage', inputs: { image: imageName } }
  const ch = appendEnhanceChain(g, 2, ['1', 0], { scaleBy, upscaleMethod, sharpen })
  g[String(ch.nextId)] = {
    class_type: 'SaveImage',
    inputs: { images: ch.imageRef, filename_prefix: 'manju_enh' },
  }
  return g
}
