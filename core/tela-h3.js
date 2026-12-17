import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { resolve as resolveLocal } from './local-paths.js'

const IMAGE_MODEL = 'minimax-h3-image-int4.safetensors'
const REF2VA_MODEL = 'minimax-h3-ref2va-int4.safetensors'
const FL2VA_MODEL = 'minimax-h3-fl2va-int4.safetensors'
const TEXT_ENCODER = 'qwen3vl_32b_minimax_h3_int4.safetensors'
const VIDEO_VAE = 'minimax_h3_video_vae_int8_convrot.safetensors'
const IMAGE_VAE = 'ostris_h3_image_vae_fp16.safetensors'
const REF2VA_LORA = 'pika_h3_flex_ref2va_v1_bf16.safetensors:1.0:branch'
const IMAGE_DIR_KEY = 'h3Image'
const VIDEO_DIR_KEY = 'h3Video'
const MAX_LOG = 96 * 1024

function isFile(file) {
  try { return statSync(file).isFile() } catch { return false }
}

function executablePath(home) {
  if (!home) return ''
  const names = process.platform === 'win32' ? ['tela.exe', 'tela'] : ['tela', 'tela.exe']
  for (const name of names) {
    const p = join(home, 'bin', name)
    if (isFile(p)) return p
  }
  return ''
}

export function telaPaths(mode) {
  const home = String(resolveLocal('tela', 'home') || '').trim()
  const modelsDir = String(resolveLocal('tela', mode === 'image' ? IMAGE_DIR_KEY : VIDEO_DIR_KEY) || '').trim()
  return { home, exe: executablePath(home), modelsDir }
}

function modelFiles(mode) {
  if (mode === 'image') {
    return [
      ['diffusion_models', IMAGE_MODEL],
      ['text_encoders', TEXT_ENCODER],
      ['vae', IMAGE_VAE],
    ]
  }
  const list = [
    ['diffusion_models', mode === 'fl2va' ? FL2VA_MODEL : REF2VA_MODEL],
    ['text_encoders', TEXT_ENCODER],
    ['vae', VIDEO_VAE],
  ]
  if (mode === 'ref2va') list.push(['loras', REF2VA_LORA.split(':')[0]])
  return list
}

function missingFor(mode, paths = telaPaths(mode === 'image' ? 'image' : 'video')) {
  const missing = []
  if (!paths.exe) missing.push('Tela 安装目录中缺少 bin/tela.exe（设置 → 本地服务 → Tela）')
  if (!paths.modelsDir || !existsSync(paths.modelsDir)) {
    missing.push(`未配置或不存在 ${mode === 'image' ? 'H3 图片' : 'H3 视频'} Models 目录（设置 → 本地服务 → Tela）`)
  } else {
    for (const [folder, name] of modelFiles(mode)) {
      const file = join(paths.modelsDir, folder, name)
      if (!isFile(file)) missing.push(`缺少 ${folder}/${name}`)
    }
  }
  return missing
}

export function telaImageReady() {
  return missingFor('image').length === 0
}

export function telaVideoReady(kind) {
  return missingFor(kind === 'tela-h3-fl2va' ? 'fl2va' : 'ref2va').length === 0
}

function boundedAppend(current, value) {
  const next = current + String(value)
  return next.length > MAX_LOG ? next.slice(-MAX_LOG) : next
}

function runTela(exe, args, { home, modelsDir, outputDir, signal, onProgress, timeoutMs = 90 * 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('已取消'))
    const env = {
      ...process.env,
      ...(modelsDir ? { TELA_MODELS: modelsDir } : {}),
      ...(outputDir ? { TELA_OUTPUT_DIR: outputDir } : {}),
    }
    let child
    try {
      child = spawn(exe, args, { cwd: home || undefined, env, windowsHide: true })
    } catch (error) {
      reject(error)
      return
    }
    let logs = ''
    let settled = false
    let stopError = null
    let timer = null
    let grace = null
    const cleanup = () => {
      clearTimeout(timer)
      clearTimeout(grace)
      signal?.removeEventListener('abort', abort)
    }
    const finish = (error, result) => {
      if (settled) return
      settled = true
      cleanup()
      if (error) reject(error)
      else resolve(result)
    }
    const stop = (error) => {
      if (stopError || settled) return
      stopError = error
      try { child.kill() } catch { /* 子进程可能已经退出 */ }
      grace = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* 子进程可能已经退出 */ }
        finish(stopError)
      }, 3000)
    }
    const abort = () => stop(new Error('已取消'))
    signal?.addEventListener('abort', abort, { once: true })
    timer = setTimeout(() => stop(new Error(`Tela 运行超时（${Math.round(timeoutMs / 60000)} 分钟）`)), timeoutMs)
    const onData = (chunk) => {
      logs = boundedAppend(logs, chunk.toString('utf8'))
      const lines = chunk.toString('utf8').split(/[\r\n]+/).filter(Boolean)
      const line = lines.at(-1)
      if (line) onProgress?.({ stage: line.slice(-180), pct: 35 })
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.on('error', (error) => finish(stopError || error))
    child.on('close', (code) => {
      if (stopError) return finish(stopError)
      if (code !== 0) return finish(new Error(`Tela 运行失败（exit ${code}）：${logs.slice(-1600) || '没有错误输出'}`))
      finish(null, { stdout: logs })
    })
  })
}

async function checkProvider(mode) {
  const paths = telaPaths(mode === 'image' ? 'image' : 'video')
  const missing = missingFor(mode, paths)
  if (missing.length) return { ok: false, detail: missing.join('；') }
  try {
    const r = await runTela(paths.exe, ['--version'], {
      home: paths.home,
      modelsDir: paths.modelsDir,
      timeoutMs: 20000,
    })
    const version = String(r.stdout || '').trim().split(/[\r\n]+/).filter(Boolean).at(-1) || '版本可用'
    return { ok: true, detail: `${version}；模型文件与 ${mode === 'image' ? '图片' : '视频'}配置齐全` }
  } catch (error) {
    return { ok: false, detail: error?.message || String(error) }
  }
}

export function testTelaImage() {
  return checkProvider('image')
}

export function testTelaVideo(providerKind) {
  return checkProvider(providerKind === 'tela-h3-fl2va' ? 'fl2va' : 'ref2va')
}

function finiteInt(value, fallback, min, max) {
  const n = Number(value)
  return Math.min(max, Math.max(min, Math.round(Number.isFinite(n) ? n : fallback)))
}

function pushRefArgs(args, refs) {
  const seen = new Set()
  for (const ref of refs) {
    const file = String(ref || '').trim()
    if (!file || seen.has(file)) continue
    seen.add(file)
    args.push('--ref', file)
  }
}

export function buildTelaImageArgs(p, { prompt, negative = '', width, height, seed = -1, refImages = [], initImage = '', outputPath }) {
  const w = finiteInt(width, Number(p.width) || 1024, 64, 8192)
  const h = finiteInt(height, Number(p.height) || 1024, 64, 8192)
  const args = [
    'render',
    '--checkpoint', String(p.model || IMAGE_MODEL),
    '--quant', 'dit=w4a8',
    '--lora', 'none',
    '--image-vae', 'auto',
    '--size', `${w}x${h}`,
    '--steps', String(finiteInt(p.steps, 6, 1, 100)),
    '--offline',
    '--preview', 'off',
  ]
  const nSeed = Number(seed)
  if (Number.isFinite(nSeed) && nSeed >= 0) args.push('--seed', String(Math.floor(nSeed)))
  const refs = [...(initImage ? [initImage] : []), ...(Array.isArray(refImages) ? refImages : [])]
  pushRefArgs(args, refs)
  if (String(negative || '').trim()) args.push('--prompt-neg', String(negative).trim())
  args.push('--prompt', String(prompt || ''), '-o', outputPath)
  return args
}

function framesForDuration(seconds, fps = 24) {
  const target = Math.max(1, Number(seconds) || 5) * fps
  const k = Math.max(1, Math.round((target - 5) / 17))
  return 5 + 17 * k
}

export function buildTelaVideoArgs(p, { prompt, imageFile, lastFrameFile, refImages = [], duration = 5, width, height, seed = -1, outputPath }) {
  const kind = String(p.kind || '')
  const fl2va = kind === 'tela-h3-fl2va'
  if (fl2va && !lastFrameFile) throw new Error('Tela H3 首尾帧（FL2VA）需要设置收尾帧：在该镜视频卡选择「收尾帧」')
  if (fl2va && !imageFile) throw new Error('Tela H3 首尾帧（FL2VA）需要首帧图片')
  const w = finiteInt(width, Number(p.width) || 768, 64, 8192)
  const h = finiteInt(height, Number(p.height) || 768, 64, 8192)
  const checkpoint = String(p.model || (fl2va ? FL2VA_MODEL : REF2VA_MODEL))
  const args = [
    'render',
    '--checkpoint', checkpoint,
    '--quant', 'dit=w4a8',
    '--quant', 'vae-video-dec=int8',
    '--lora', 'none',
    '--audio', 'none',
    '--size', `${w}x${h}`,
    '--frames', String(framesForDuration(duration)),
    '--steps', String(finiteInt(p.steps, 6, 1, 100)),
    '--offline',
    '--preview', 'off',
  ]
  if (!fl2va) args.push('--lora', REF2VA_LORA)
  const nSeed = Number(seed)
  if (Number.isFinite(nSeed) && nSeed >= 0) args.push('--seed', String(Math.floor(nSeed)))
  if (fl2va) {
    args.push('--first-frame', String(imageFile), '--last-frame', String(lastFrameFile))
  } else {
    const refs = [imageFile, ...(Array.isArray(refImages) ? refImages : [])].slice(0, 9)
    pushRefArgs(args, refs)
  }
  args.push('--prompt', String(prompt || ''), '-o', outputPath)
  return args
}

export async function generateTelaImage(p, opts) {
  const paths = telaPaths('image')
  const missing = missingFor('image', paths)
  if (missing.length) throw new Error(missing.join('；'))
  const tempDir = await mkdtemp(join(tmpdir(), 'manju-tela-h3-image-'))
  const outputPath = join(tempDir, 'generated.png')
  try {
    const args = buildTelaImageArgs(p, { ...opts, outputPath })
    opts.onProgress?.({ stage: 'Tela · H3 图片生成中', pct: 10 })
    await runTela(paths.exe, args, {
      home: paths.home,
      modelsDir: paths.modelsDir,
      outputDir: tempDir,
      signal: opts.signal,
      onProgress: opts.onProgress,
    })
    const info = await stat(outputPath).catch(() => null)
    if (!info?.isFile() || info.size === 0) throw new Error('Tela 已退出，但没有生成图片文件')
    const buffer = await readFile(outputPath)
    return { buffer, ext: 'png', meta: { engine: 'Tela', model: p.model || IMAGE_MODEL, width: opts.width, height: opts.height, seed: opts.seed, size: buffer.length } }
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

export async function generateTelaVideo(p, opts) {
  const fl2va = p.kind === 'tela-h3-fl2va'
  const mode = fl2va ? 'fl2va' : 'ref2va'
  const paths = telaPaths('video')
  const missing = missingFor(mode, paths)
  if (missing.length) throw new Error(missing.join('；'))
  if (fl2va && !opts.lastFrameFile) throw new Error('Tela H3 首尾帧（FL2VA）需要设置收尾帧：在该镜视频卡选择「收尾帧」')
  const outPath = String(opts.outPath || '')
  if (!outPath) throw new Error('Tela 视频生成缺少输出路径')
  await mkdir(dirname(outPath), { recursive: true })
  const tempPath = join(dirname(outPath), `.${basename(outPath, '.mp4')}.tela-${randomUUID()}.mp4`)
  try {
    const args = buildTelaVideoArgs(p, { ...opts, outputPath: tempPath })
    opts.onProgress?.({ stage: `Tela · H3 视频生成中（${fl2va ? 'FL2VA 首尾帧' : 'Ref2VA 参考图'}）`, pct: 10 })
    await runTela(paths.exe, args, {
      home: paths.home,
      modelsDir: paths.modelsDir,
      outputDir: dirname(outPath),
      signal: opts.signal,
      onProgress: opts.onProgress,
    })
    const info = await stat(tempPath).catch(() => null)
    if (!info?.isFile() || info.size === 0) throw new Error('Tela 已退出，但没有生成视频文件')
    await rename(tempPath, outPath)
    return { path: outPath, seconds: Number(opts.duration) || 5 }
  } finally {
    await rm(tempPath, { force: true }).catch(() => {})
  }
}
