/**
 * 本地 ComfyUI 视频通道（Wan2.2 TI2V-5B GGUF）。
 *
 * 为什么单独一个文件：video.js 里那几家都是「提交 → 轮询 → 下载 URL」的云端异步任务，
 * 而这条是「把图塞进本地 input → 提 graph → 轮询 /history → 从 output 拿文件」，
 * 骨架差得远，塞进同一份 switch 只会让两边都难读。
 *
 * 实测（RTX 4060 Ti 8G，Ollama 还占着两个进程）：
 *   576×1024 / 49 帧（3.06 秒 @16fps）/ steps 20
 *     文生视频   453 秒
 *     图生视频   约 16 分钟（比 t2v 多一步 VAE 编码首帧）
 *   显存峰值 7451 / 8188 MiB
 *
 * 两个必须先知道的：
 *   1. **length 必须是 4n+1**（Wan22ImageToVideoLatent 的 latent 长度是 (length-1)/4+1），
 *      写别的数会得到「帧数对不上」的黑片或直接报错。
 *   2. 分辨率要 **32 的倍数**（节点 step=32），768×1344 这种 SDXL 档在 8G 卡上会爆显存。
 *
 * ---------------------------------------------------------------- LTX-2.3
 * 这条通道现在挂两个模型，架构不一样（provider 里的 arch 字段决定走哪张图）：
 *   - arch=wan    ：Wan2.2 TI2V-5B GGUF（原来的那条）
 *   - arch=ltx23  ：LTX-2.3 22B distilled GGUF（新增）
 *
 * LTX-2.3 是 **AV 模型**（视频+音频同一套 latent），所以图里必须同时喂音频 latent，
 * 不能只喂视频。三条必须先知道的：
 *   1. **length 必须是 8n+1**（EmptyLTXVLatentVideo 的 latent 长度是 (length-1)/8+1）。
 *      官方模板原话：参数不对不报错，只会出坏片。
 *   2. **文本编码器必须两个文件一起给**（gemma3 12B 本体 + text_embedding_projection），
 *      少一个 ComfyUI 就识别不出这个模型。用 DualCLIPLoaderGGUF 一次喂两个。
 *   3. 首帧图走 LTXVImgToVideoInplace（strength 越大首帧越稳，默认 1.0 = 完全照原图）。
 *
 * 权重放在 <本机权重目录>/ComfyUI-video/（ComfyUI 的 wan22 挂载点，已在 extra_model_paths.yaml 里）：
 *   diffusion_models/ltx-2.3-22b-distilled-1.1-Q4_K_M.gguf
 *   text_encoders/gemma-3-12b-it-qat-UD-Q4_K_XL.gguf
 *   text_encoders/ltx-2.3-22b-distilled_embeddings_connectors.safetensors
 *   vae/ltx-2.3-22b-distilled_video_vae.safetensors
 *   vae/ltx-2.3-22b-distilled_audio_vae.safetensors
 * 音频我们自己配（软件里有配音通道），所以图里生成出来的音频只占算力不接进成片。
 */

import { existsSync, mkdirSync, copyFileSync, unlinkSync, readdirSync, statSync } from 'node:fs'
import { join, extname } from 'node:path'

import { loadConfig, dataRoot } from './store.js'
import { resolve as resolveLocal } from './local-paths.js'
import { getComfyStatus } from './comfyui.js'

const POLL_MS = 3000
const DEFAULT_TIMEOUT_MS = 40 * 60 * 1000 // 8G 卡上一条 3 秒镜头要 7-16 分钟，留足余量

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('已取消'))
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('已取消')) }, { once: true })
  })
}

/** 配置里 comfyui-video 那一份。 */
function conf() {
  const cfg = loadConfig()
  const p = cfg?.video?.providers?.['comfyui-video'] ?? {}
  // FastWan 加速 LoRA（2026-12-23，社区 Wan 2.2 5B 10 步方案）：
  // 填了 lora 名就挂 LoraLoaderModelOnly，默认 10 步 / CFG 1 / euler / simple；
  // 留空 = 原来的 20 步 / CFG 5。权重在 ComfyUI 的 loras/wan5b/ 下。
  const fastLora = String(p.fastLora || '').trim()
  const fastOn = Boolean(fastLora)
  return {
    baseUrl: (p.baseUrl || 'http://127.0.0.1:8188').replace(/\/+$/, ''),
    unet: p.unet || 'Wan2.2-TI2V-5B-Q4_K_M.gguf',
    clip: p.clip || 'umt5_xxl_fp8_e4m3fn_scaled.safetensors',
    vae: p.vae || 'wan2.2_vae.safetensors',
    fastLora,
    fastOn,
    // 开了 FastWan 就整套走 10 步 / CFG 1 的蒸馏档（旧配置里存的 20 步 / CFG 5 不再沿用）；
    // 想自己调就写 fastSteps / fastCfg。
    steps: fastOn ? Number(p.fastSteps ?? 10) : Number(p.steps ?? 20),
    cfg: fastOn ? Number(p.fastCfg ?? 1) : Number(p.cfg ?? 5),
    shift: Number(p.shift ?? 8),
    fps: Number(p.fps ?? 16),
    sampler: fastOn ? 'euler' : p.sampler || 'euler',
    scheduler: fastOn ? 'simple' : p.scheduler || 'simple',
    // 8G 显存的画面上限：超过就等比缩小，否则必爆
    maxPixels: Number(p.maxPixels ?? 590000),
    // 输入/输出目录跟 ComfyUI 安装目录走（设置 → 开发者 → 本地服务 → ComfyUI）。
    // 老配置里写着的 inputDir / outputRoot 仍然优先，见 local-paths 的 legacy。
    inputDir: resolveLocal('comfyui', 'input'),
    outputRoot: resolveLocal('comfyui', 'output'),
  }
}

/**
 * LTX-2.3 那条通道的配置（provider id = comfyui-video-ltx）。
 * 与 Wan 的字段大部分同名，但帧数规则、采样器、文本编码器都不同，所以单独一份。
 */
function ltxConf(p) {
  const cfg = loadConfig()
  const c = cfg?.video?.providers?.['comfyui-video-ltx'] ?? {}
  return {
    baseUrl: (p?.baseUrl || c.baseUrl || 'http://127.0.0.1:8188').replace(/\/+$/, ''),
    unet: c.unet || 'ltx-2.3-22b-distilled-1.1-Q4_K_M.gguf',
    // 文本编码器要两个文件：gemma3 12B 本体 + text_embedding_projection
    clip1: c.clip1 || 'gemma-3-12b-it-qat-UD-Q4_K_XL.gguf',
    clip2: c.clip2 || 'ltx-2.3-22b-distilled_embeddings_connectors.safetensors',
    videoVae: c.videoVae || 'ltx-2.3-22b-distilled_video_vae.safetensors',
    audioVae: c.audioVae || 'ltx-2.3-22b-distilled_audio_vae.safetensors',
    steps: Number(c.steps ?? 8),
    cfg: Number(c.cfg ?? 1),
    fps: Number(c.fps ?? 24),
    sampler: c.sampler || 'euler_ancestral',
    // LTXVScheduler：max_shift / base_shift / stretch / terminal
    maxShift: Number(c.maxShift ?? 2.05),
    baseShift: Number(c.baseShift ?? 0.95),
    stretch: c.stretch === false ? false : true,
    terminal: Number(c.terminal ?? 0.1),
    // 首帧保留强度：1 = 完全照原图，0.7 = 首帧只留七成
    i2vStrength: Number(c.i2vStrength ?? 1),
    maxPixels: Number(c.maxPixels ?? 590000),
    inputDir: resolveLocal('comfyui', 'input'),
    outputRoot: resolveLocal('comfyui', 'output'),
  }
}

/** 把「想要多少秒」换成 Wan 要求的 4n+1 帧数。 */
export function framesFor(seconds, fps = 16) {
  const s = Math.max(1, Number(seconds) || 3)
  const raw = Math.round(s * fps)
  return 4 * Math.round(raw / 4) + 1
}

/**
 * LTX-2.3 的帧数规则：8n+1（EmptyLTXVLatentVideo 的 latent 长度是 (length-1)/8+1）。
 * 官方模板原话：填错不会报错，只会出坏片，所以这里宁可往上取整到最近的合法值。
 */
export function framesForLtx(seconds, fps = 24) {
  const s = Math.max(1, Number(seconds) || 3)
  const raw = Math.round(s * fps)
  return 8 * Math.round(raw / 8) + 1
}

export function secondsFor(frames, fps = 16) {
  return Math.round((Number(frames) / fps) * 100) / 100
}

/** 等比缩到 maxPixels 以内，并对齐 32 的倍数。 */
export function fitVideoSize(width, height, maxPixels = 590000) {
  let w = Math.max(32, Math.floor((Number(width) || 576) / 32) * 32)
  let h = Math.max(32, Math.floor((Number(height) || 1024) / 32) * 32)
  const px = w * h
  if (px > maxPixels) {
    const k = Math.sqrt(maxPixels / px)
    w = Math.max(32, Math.floor((w * k) / 32) * 32)
    h = Math.max(32, Math.floor((h * k) / 32) * 32)
  }
  return { width: w, height: h }
}

// ------------------------------------------------------------------ 文件搬运

/** 首帧图要出现在 ComfyUI 的 input 目录里，LoadImage 才认。 */
function stageInput(baseUrl, imageFile, inputDirOverride = '') {
  const { inputDir } = conf()
  const dir = inputDirOverride || inputDir || join(dataRoot(), 'comfyui-input')
  mkdirSync(dir, { recursive: true })
  // 文件名带时间戳，避免两个镜头同时跑时互相覆盖
  const ext = extname(imageFile).toLowerCase() || '.png'
  const name = `manju-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`
  copyFileSync(imageFile, join(dir, name))
  return name
}

/** 轮询 /history，拿到 SaveVideo 落盘的文件名。 */
async function waitForOutput(baseUrl, pid, signal, timeoutMs, onProgress) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (signal?.aborted) throw new Error('已取消')
    await sleep(POLL_MS, signal)
    let j = null
    try {
      const h = await fetch(`${baseUrl}/history/${pid}`, { signal: AbortSignal.timeout(12000) })
      if (h.ok) j = await h.json()
    } catch {
      continue // 服务在出图时可能一时响应慢，继续等
    }
    const e = j?.[pid]
    if (!e) {
      const waited = Math.round((Date.now() - t0) / 1000)
      // 每 30 秒报一次，别刷屏
      if (waited % 30 < POLL_MS / 1000) {
        onProgress?.({ stage: `本地生成中 ${waited}s`, pct: Math.min(85, 10 + Math.round(waited / 8)) })
      }
      continue
    }
    if (e.status?.status_str === 'error') {
      const msgs = JSON.stringify(e.status?.messages ?? [])
      const oom = /out of memory|CUDA error|allocation/i.test(msgs)
      throw new Error(
        oom
          ? '显存不够了。把这一镜的分辨率降一档（或先停掉 Ollama / 别的占显存的程序）再试。'
          : `本地 ComfyUI 生成失败：${msgs.slice(0, 400)}`,
      )
    }
    const out = e.outputs ?? {}
    for (const nodeId of Object.keys(out)) {
      const v = out[nodeId]?.images?.find((x) => /\.mp4$|\.webm$|\.mov$/i.test(x.filename || ''))
      if (v) return v
    }
    throw new Error('生成结束了，但没找到视频文件（SaveVideo 节点没输出）。')
  }
  throw new Error(`本地生成超时（${Math.round(timeoutMs / 60000)} 分钟）。命令行窗口里如果还在滚日志就再等等；卡在这一步多半是该降分辨率了。`)
}

/**
 * 生成一条视频。
 * 注意这里**不写 SRT**（那是 video.js 的活儿），只管把 mp4 落到 outPath。
 */
export async function generateLocalVideo(p, opts) {
  const arch = String(p?.arch || '').trim()
  if (arch === 'ltx23') return generateLtxVideo(p, opts)
  return generateWanVideo(p, opts)
}

/**
 * Wan2.2 TI2V-5B 的图（纯函数，方便单测）。
 * 模型链：UnetLoaderGGUF → [FastWan LoRA] → ModelSamplingSD3 → KSampler。
 */
export function buildWanGraph({ prompt, negative, imageName = '', size, frames, seed, c }) {
  const graph = {
    1: { class_type: 'UnetLoaderGGUF', inputs: { unet_name: c.unet } },
    2: { class_type: 'CLIPLoader', inputs: { clip_name: c.clip, type: 'wan' } },
    3: { class_type: 'VAELoader', inputs: { vae_name: c.vae } },
    4: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['2', 0] } },
    5: { class_type: 'CLIPTextEncode', inputs: { text: negative, clip: ['2', 0] } },
    6: { class_type: 'ModelSamplingSD3', inputs: { model: ['1', 0], shift: c.shift } },
    7: {
      class_type: 'Wan22ImageToVideoLatent',
      inputs: {
        vae: ['3', 0],
        width: size.width,
        height: size.height,
        length: frames,
        batch_size: 1,
        ...(imageName ? { start_image: ['8', 0] } : {}),
      },
    },
    10: {
      class_type: 'KSampler',
      inputs: {
        model: ['6', 0],
        seed,
        steps: c.steps,
        cfg: c.cfg,
        sampler_name: c.sampler,
        scheduler: c.scheduler,
        positive: ['4', 0],
        negative: ['5', 0],
        latent_image: ['7', 0],
        denoise: 1,
      },
    },
    11: { class_type: 'VAEDecode', inputs: { samples: ['10', 0], vae: ['3', 0] } },
    12: { class_type: 'CreateVideo', inputs: { images: ['11', 0], fps: c.fps } },
    13: {
      class_type: 'SaveVideo',
      inputs: { video: ['12', 0], filename_prefix: 'manju-video/wan5b', format: 'auto', codec: 'auto' },
    },
  }
  if (imageName) graph[8] = { class_type: 'LoadImage', inputs: { image: imageName } }
  if (c.fastOn && c.fastLora) {
    // FastWan LoRA 挂在主模型之后、ModelSampling 之前（LoRA 强度 0.70 是社区默认）
    graph[20] = {
      class_type: 'LoraLoaderModelOnly',
      inputs: { model: ['1', 0], lora_name: c.fastLora, strength_model: Number(c.fastStrength ?? 0.7) },
    }
    graph[6].inputs.model = ['20', 0]
  }
  return graph
}

/** Wan2.2 TI2V-5B GGUF 那条（原来的实现）。 */
async function generateWanVideo(p, opts) {
  const { prompt, imageFile, outPath, width, height, duration, signal, onProgress } = opts
  const c = conf()
  const baseUrl = (p?.baseUrl || c.baseUrl).replace(/\/+$/, '')

  const st = await getComfyStatus(baseUrl)
  if (!st.online) {
    throw new Error('ComfyUI 没在运行。到「设置 → 生图通道」点「启动 ComfyUI」，等它变绿再来。')
  }

  const frames = framesFor(duration, c.fps)
  const size = fitVideoSize(width, height, c.maxPixels)
  const negative =
    'overexposed, static, blurry, low quality, watermark, text, subtitles, worst quality, deformed, extra limbs'

  onProgress?.({ stage: '准备图与参数', pct: 5 })

  const imageName = imageFile && existsSync(imageFile) ? stageInput(baseUrl, imageFile) : ''
  const seed = Number(opts.seed ?? Math.floor(Math.random() * 1e9))
  const graph = buildWanGraph({ prompt, negative, imageName, size, frames, seed, c })

  onProgress?.({ stage: `提交（${size.width}×${size.height} / ${frames} 帧 ≈ ${secondsFor(frames, c.fps)} 秒${c.fastOn ? ' · FastWan 加速' : ''}）`, pct: 8 })

  const sub = await fetch(`${baseUrl}/prompt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: graph }),
    signal: AbortSignal.timeout(30000),
  })
  const txt = await sub.text()
  if (!sub.ok) {
    // 常见错：模型没装 / 节点缺失。把 ComfyUI 的原话带出来，别吞掉
    const nice = /unet_name|not in list/i.test(txt)
      ? `模型文件没找到：检查「${c.unet}」是不是在 ComfyUI 的 diffusion_models 里（设置 → 视频通道 → 模型文件）。`
      : /class_type|node/i.test(txt)
        ? `缺节点。确认装了 ComfyUI-GGUF（节点 UnetLoaderGGUF）。原始报错：${txt.slice(0, 200)}`
        : `ComfyUI 拒绝了这次提交（${sub.status}）：${txt.slice(0, 300)}`
    throw new Error(nice)
  }
  const { prompt_id: pid } = JSON.parse(txt)

  const timeoutMs = Number(p?.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const file = await waitForOutput(baseUrl, pid, signal, timeoutMs, onProgress)

  onProgress?.({ stage: '从 ComfyUI 取回文件', pct: 90 })
  const src = join(c.outputRoot, file.subfolder || '', file.filename)
  if (!existsSync(src)) throw new Error(`ComfyUI 说存到了 ${src}，但文件不在。检查 output 目录配置对不对。`)
  mkdirSync(join(outPath, '..'), { recursive: true })
  copyFileSync(src, outPath)

  onProgress?.({ stage: '完成', pct: 100 })
  return { path: outPath, seconds: secondsFor(frames, c.fps), frames, size }
}

/**
 * LTX-2.3 22B distilled GGUF 那条。
 *
 * 图的骨架（照官方 distilled 工作流，但把官方用的 LoaderGGUF 换成本机有的 UnetLoaderGGUF，
 * 把打包在 ckpt 里的 VAE 换成独立的两个 safetensors）：
 *   UnetLoaderGGUF
 *   DualCLIPLoaderGGUF(gemma3 12B, text_embedding_projection, 'ltxv')   ← 两个文件必须一起
 *   VAELoader(video) / VAELoader(audio)
 *   EmptyLTXVLatentVideo / LTXVEmptyLatentAudio
 *   LTXVImgToVideoInplace(首帧图) → LTXVConcatAVLatent
 *   LTXVConditioning → CFGGuider → KSamplerSelect → LTXVScheduler → SamplerCustomAdvanced
 *   LTXVSeparateAVLatent → VAEDecodeTiled / LTXVAudioVAEDecode → CreateVideo → SaveVideo
 *
 * 注意这是 AV 模型：音频 latent 是模型结构的一部分，不能省；省了就出不了片。
 * 音频我们自己配，所以成片里用的还是软件那套配音。
 */
async function generateLtxVideo(p, opts) {
  const { prompt, imageFile, outPath, width, height, duration, signal, onProgress } = opts
  const c = ltxConf(p)
  const baseUrl = c.baseUrl

  const st = await getComfyStatus(baseUrl)
  if (!st.online) {
    throw new Error('ComfyUI 没在运行。到「设置 → 生图通道」点「启动 ComfyUI」，等它变绿再来。')
  }

  const frames = framesForLtx(duration, c.fps)
  const size = fitVideoSize(width, height, c.maxPixels)
  const negative =
    'pc game, console game, video game, cartoon, childish, ugly, low quality, blurry, watermark, text, subtitles, deformed, extra limbs'

  onProgress?.({ stage: '准备图与参数', pct: 5 })

  const imageName = imageFile && existsSync(imageFile) ? stageInput(baseUrl, imageFile, c.inputDir) : ''

  const seed = Number(opts.seed ?? Math.floor(Math.random() * 1e9))

  const graph = {
    1: { class_type: 'UnetLoaderGGUF', inputs: { unet_name: c.unet } },
    // 文本编码器：gemma3 12B 本体 + text_embedding_projection，两个文件必须同时给
    2: {
      class_type: 'DualCLIPLoaderGGUF',
      inputs: { clip_name1: c.clip1, clip_name2: c.clip2, type: 'ltxv' },
    },
    3: { class_type: 'VAELoader', inputs: { vae_name: c.videoVae } },
    4: { class_type: 'VAELoader', inputs: { vae_name: c.audioVae } },
    5: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['2', 0] } },
    6: { class_type: 'CLIPTextEncode', inputs: { text: negative, clip: ['2', 0] } },
    7: { class_type: 'LTXVConditioning', inputs: { positive: ['5', 0], negative: ['6', 0], frame_rate: c.fps } },
    8: {
      class_type: 'EmptyLTXVLatentVideo',
      inputs: { width: size.width, height: size.height, length: frames, batch_size: 1 },
    },
    9: {
      class_type: 'LTXVEmptyLatentAudio',
      inputs: { frames_number: frames, frame_rate: c.fps, batch_size: 1, audio_vae: ['4', 0] },
    },
    10: { class_type: 'LTXVConcatAVLatent', inputs: { video_latent: ['11', 0], audio_latent: ['9', 0] } },
    11: {
      class_type: 'LTXVImgToVideoInplace',
      inputs: { vae: ['3', 0], image: ['12', 0], latent: ['8', 0], strength: c.i2vStrength, bypass: false },
    },
    13: { class_type: 'LTXVSeparateAVLatent', inputs: { av_latent: ['15', 0] } },
    14: { class_type: 'VAEDecodeTiled', inputs: { samples: ['13', 0], vae: ['3', 0], tile_size: 512, overlap: 64, temporal_size: 64, temporal_overlap: 8 } },
    16: { class_type: 'LTXVAudioVAEDecode', inputs: { samples: ['13', 1], audio_vae: ['4', 0] } },
    17: { class_type: 'CreateVideo', inputs: { images: ['14', 0], fps: c.fps, audio: ['16', 0] } },
    18: {
      class_type: 'SaveVideo',
      inputs: { video: ['17', 0], filename_prefix: 'manju-video/ltx23', format: 'auto', codec: 'auto' },
    },
    19: { class_type: 'RandomNoise', inputs: { noise_seed: seed } },
    20: { class_type: 'CFGGuider', inputs: { model: ['1', 0], positive: ['7', 0], negative: ['7', 1], cfg: c.cfg } },
    21: { class_type: 'KSamplerSelect', inputs: { sampler_name: c.sampler } },
    22: {
      class_type: 'LTXVScheduler',
      inputs: {
        steps: c.steps,
        max_shift: c.maxShift,
        base_shift: c.baseShift,
        stretch: c.stretch,
        terminal: c.terminal,
        latent: ['10', 0],
      },
    },
    15: {
      class_type: 'SamplerCustomAdvanced',
      inputs: {
        noise: ['19', 0],
        guider: ['20', 0],
        sampler: ['21', 0],
        sigmas: ['22', 0],
        latent_image: ['10', 0],
      },
    },
  }
  if (imageName) graph[12] = { class_type: 'LoadImage', inputs: { image: imageName } }

  onProgress?.({ stage: `提交（${size.width}×${size.height} / ${frames} 帧 ≈ ${secondsFor(frames, c.fps)} 秒）`, pct: 8 })

  const sub = await fetch(`${baseUrl}/prompt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: graph }),
    signal: AbortSignal.timeout(30000),
  })
  const txt = await sub.text()
  if (!sub.ok) {
    const nice = /unet_name|clip_name|vae_name|not in list/i.test(txt)
      ? `模型文件没找到：检查 LTX-2.3 的五个文件是不是都在 ComfyUI 的模型目录（设置 → 开发者 → 本地服务 → ComfyUI → 大模型 / 扩散模型）对应子目录（改完要重启 ComfyUI）。原始报错：${txt.slice(0, 200)}`
      : /class_type|node/i.test(txt)
        ? `缺节点。确认装了 ComfyUI-GGUF（节点 UnetLoaderGGUF / DualCLIPLoaderGGUF）。原始报错：${txt.slice(0, 200)}`
        : `ComfyUI 拒绝了这次提交（${sub.status}）：${txt.slice(0, 300)}`
    throw new Error(nice)
  }
  const { prompt_id: pid } = JSON.parse(txt)

  const timeoutMs = Number(p?.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const file = await waitForOutput(baseUrl, pid, signal, timeoutMs, onProgress)

  onProgress?.({ stage: '从 ComfyUI 取回文件', pct: 90 })
  const src = join(c.outputRoot, file.subfolder || '', file.filename)
  if (!existsSync(src)) throw new Error(`ComfyUI 说存到了 ${src}，但文件不在。检查 output 目录配置对不对。`)
  mkdirSync(join(outPath, '..'), { recursive: true })
  copyFileSync(src, outPath)

  onProgress?.({ stage: '完成', pct: 100 })
  return { path: outPath, seconds: secondsFor(frames, c.fps), frames, size }
}

/** LTX-2.3 那条的「模型齐不齐」检查。 */
async function testLtxVideo(p) {
  const c = ltxConf(p)
  const st = await getComfyStatus(c.baseUrl)
  if (!st.online) {
    throw new Error('ComfyUI 没在运行。到「设置 → 生图通道」点「启动 ComfyUI」。')
  }
  const need = [
    ['UnetLoaderGGUF', 'unet_name', c.unet],
    ['DualCLIPLoaderGGUF', 'clip_name1', c.clip1],
    ['DualCLIPLoaderGGUF', 'clip_name2', c.clip2],
    ['VAELoader', 'vae_name', c.videoVae],
    ['VAELoader', 'vae_name', c.audioVae],
  ]
  const missing = []
  for (const [node, field, name] of need) {
    const r = await fetch(`${c.baseUrl}/object_info/${node}`, { signal: AbortSignal.timeout(8000) })
    const j = await r.json().catch(() => null)
    const list = j?.[node]?.input?.required?.[field]?.[0]
    if (!Array.isArray(list) || !list.includes(name)) missing.push(name)
  }
  if (missing.length) {
    throw new Error(
      `ComfyUI 在线，但找不到这些模型文件：${missing.join('、')}。放到 ComfyUI 的模型目录对应子目录（设置 → 开发者 → 本地服务 里能看到实际路径），重启 ComfyUI。`,
    )
  }
  return { ok: true, detail: `LTX-2.3 22B 就绪（${c.unet} · ${c.steps} 步 · ${c.fps}fps）` }
}

/** 这个通道能不能用（启动后给界面看的）。 */
export async function testComfyVideo(p) {
  if (String(p?.arch || '').trim() === 'ltx23') return testLtxVideo(p)
  const c = conf()
  const st = await getComfyStatus(p?.baseUrl)
  if (!st.online) {
    throw new Error('ComfyUI 没在运行。到「设置 → 生图通道」点「启动 ComfyUI」。')
  }
  // 三个模型文件在不在，直接问 ComfyUI 自己的清单
  const need = [
    ['UnetLoaderGGUF', 'unet_name', c.unet],
    ['CLIPLoader', 'clip_name', c.clip],
    ['VAELoader', 'vae_name', c.vae],
  ]
  const missing = []
  for (const [node, field, name] of need) {
    const r = await fetch(`${c.baseUrl}/object_info/${node}`, { signal: AbortSignal.timeout(8000) })
    const j = await r.json().catch(() => null)
    const list = j?.[node]?.input?.required?.[field]?.[0]
    if (!Array.isArray(list) || !list.includes(name)) missing.push(name)
  }
  if (missing.length) {
    throw new Error(
      `ComfyUI 在线，但找不到这些模型文件：${missing.join('、')}。放到 ComfyUI 的模型目录对应子目录（设置 → 开发者 → 本地服务 里能看到实际路径），重启 ComfyUI。`,
    )
  }
  return { ok: true, detail: `Wan2.2 5B 就绪（${c.unet} · ${c.steps} 步 · ${c.fps}fps）` }
}

/** 清掉跑完留在 input 里的临时图（不删的话 Input 目录会越堆越大）。 */
export function cleanupStagedInputs(maxAgeMs = 24 * 3600 * 1000) {
  const { inputDir } = conf()
  const dir = inputDir || join(dataRoot(), 'comfyui-input')
  if (!existsSync(dir)) return 0
  let n = 0
  for (const f of readdirSync(dir)) {
    if (!f.startsWith('manju-')) continue
    try {
      const p = join(dir, f)
      if (Date.now() - statSync(p).mtimeMs > maxAgeMs) { unlinkSync(p); n++ }
    } catch { /* 删不掉就算了 */ }
  }
  return n
}
