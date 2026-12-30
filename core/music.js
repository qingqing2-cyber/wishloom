/**
 * 音乐通道 —— 三个本机音乐模型服务的统一客户端 + 产物落盘。
 *
 * 设计约定（2026-12-21）：
 *   1. 三家运行时都是「提交任务 → 轮询 → 取结果」的异步 HTTP 服务，
 *      但协议各不相同。这里把差异收在 build*Request / fetchResult 两处，
 *      对外只暴露一个 generate()。
 *   2. 服务地址、权重目录、启动命令一律不写死在本文件：
 *      地址取 config.music.providers[id].baseUrl（默认 127.0.0.1），
 *      权重目录取 local-paths 的槽位；只有端口作为默认配置存在。
 *   3. 生成的音频落在项目 music/ 下，元数据写进 project.json 的 music[]；
 *      左栏「音乐」页只读这个数组，不另起一套索引。
 *   4. 不在这里启停服务：生命周期归 core/music-local.js + 本地服务面板。
 */
import fs from 'node:fs'
import path from 'node:path'
import { projectPath, readProject, writeProject, loadConfig } from './store.js'
import { resolve as resolveLocal } from './local-paths.js'
import * as local from './music-local.js'

export const MUSIC_PROVIDERS = {
  'ace-step': {
    id: 'ace-step',
    label: '本机 ACE-Step 1.5 XL',
    kind: 'ace-step',
    serviceId: 'ace-step',
    port: 8085,
    homeSlot: 'home',
    supportsVocals: true,
    maxDuration: 600,
    note: '中文歌词 / 人声最强，显存约 4.5G。两步：LM 写歌词与音频码 → DiT 合成。',
  },
  yue2: {
    id: 'yue2',
    label: '本机 YuE2-3B',
    kind: 'yue2',
    serviceId: 'yue2',
    port: 8087,
    homeSlot: 'home',
    supportsVocals: true,
    maxDuration: 600,
    note: '整曲中文人声，48kHz 立体声，峰值显存约 6.3G；权重 CC BY-NC 4.0。',
  },
  musicgen: {
    id: 'musicgen',
    label: '本机 MusicGen Large',
    kind: 'musicgen',
    serviceId: 'musicgen',
    port: 8000,
    homeSlot: 'home',
    supportsVocals: false,
    maxDuration: 30,
    note: '纯器乐配乐，32kHz 立体声，最长 30 秒；显存约 6.7G。',
  },
}

const AUDIO_EXT = /\.(wav|mp3|m4a|ogg|flac)$/i

export function clampMusicDuration(raw, providerId, fallback = 30) {
  const kind = MUSIC_PROVIDERS[providerId]?.kind || providerId
  let n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) n = fallback
  n = Math.round(n)
  if (kind === 'musicgen') return Math.max(1, Math.min(30, n))
  return Math.max(10, Math.min(600, n))
}

export function safeMusicName(raw, ext = '') {
  let s = String(raw ?? '').trim()
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
  if (!s) s = 'music'
  if (ext && !s.toLowerCase().endsWith(String(ext).toLowerCase())) s += ext
  return s
}

export function extOfContentType(ct) {
  const s = String(ct || '').toLowerCase()
  if (s.includes('mpeg') || s.includes('mp3')) return 'mp3'
  if (s.includes('wave') || s.includes('wav')) return 'wav'
  if (s.includes('ogg')) return 'ogg'
  if (s.includes('flac')) return 'flac'
  return 'mp3'
}

/**
 * 拆 multipart/mixed。二进制安全：边界和头部按字节匹配，正文原样返回。
 * ACE /synth 的响应是「音频 + latent」，YuE /job?result=1 是「JSON 回放 + 音频 + latent」，
 * 两边都要按 Content-Type 挑音频，不能假设第几段是音频。
 */
export function parseMultipart(buf, contentType) {
  const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '')
  const m = /(?:^|;)\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(String(contentType || ''))
  if (!m) return []
  const boundary = Buffer.from(`--${m[1] || m[2]}`)
  const crlf = Buffer.from('\r\n')
  const parts = []
  let from = raw.indexOf(boundary)
  while (from >= 0) {
    const headStart = from + boundary.length
    if (raw.slice(headStart, headStart + 2).toString('latin1') === '--') break
    let bodyStart = raw.indexOf(crlf, headStart)
    if (bodyStart < 0) break
    // 头部区的收尾是 CRLF CRLF
    const sep = raw.indexOf(Buffer.from('\r\n\r\n'), bodyStart)
    if (sep < 0) break
    const headerText = raw.slice(bodyStart + 2, sep).toString('utf8')
    bodyStart = sep + 4
    const next = raw.indexOf(boundary, bodyStart)
    if (next < 0) break
    let end = next
    if (end >= 2 && raw[end - 2] === 13 && raw[end - 1] === 10) end -= 2
    const headers = {}
    for (const line of headerText.split(/\r?\n/)) {
      const i = line.indexOf(':')
      if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim()
    }
    const type = String(headers['content-type'] || '').split(';')[0].trim()
    const nameM = /name="([^"]+)"/i.exec(headers['content-disposition'] || '')
    parts.push({ headers, type, name: nameM?.[1] || '', body: raw.slice(bodyStart, end) })
    from = next
  }
  return parts
}

export function healthOnline(id, j) {
  if (!j || typeof j !== 'object') return false
  if (id === 'musicgen') return j.status === 'live' || j.status === 'ok' || j.ok === true
  return j.status === 'ok' || j.ok === true
}

function finite(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

export function buildAceRequest({ prompt = '', lyrics = '', style = '', duration = 30, model = '', seed = -1, instrumental = false } = {}) {
  const caption = String(prompt || '').trim() + (String(style || '').trim() ? `\nStyle: ${String(style).trim()}` : '')
  const req = {
    caption,
    lyrics: instrumental ? '[Instrumental]' : String(lyrics || ''),
    duration: clampMusicDuration(duration, 'ace-step'),
    task_type: 'text2music',
    lm_mode: 'generate',
    output_format: 'mp3',
    inference_steps: 8,
    guidance_scale: 1,
    shift: 3,
    seed: finite(seed, -1),
    synth_model: String(model || ''),
    lm_model: '',
  }
  return req
}

export function buildYueRequest({ prompt = '', lyrics = '', style = '', duration = 30, cot = 'off', seed = -1, abc = '' } = {}) {
  const tags = [String(style || '').trim(), String(prompt || '').trim()].filter(Boolean).join(', ')
  const mode = ['full', 'melody', 'off'].includes(cot) ? cot : 'off'
  return {
    style: tags,
    lyrics: String(lyrics || ''),
    abc: String(abc || ''),
    cot: mode,
    duration: clampMusicDuration(duration, 'yue2'),
    seed: finite(seed, -1),
    steps: 32,
    output_format: 'mp3',
    mp3_bitrate: 128,
  }
}

/** 1 秒 32kHz 单声道 16bit 静音 WAV —— MusicGen 的 /api/juce/continue_music 必须带音频提示。 */
function silenceWav() {
  const rate = 32000
  const samples = rate
  const b = Buffer.alloc(44 + samples * 2)
  b.write('RIFF', 0, 'ascii')
  b.writeUInt32LE(36 + samples * 2, 4)
  b.write('WAVEfmt ', 8, 'ascii')
  b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20)
  b.writeUInt16LE(1, 22)
  b.writeUInt32LE(rate, 24)
  b.writeUInt32LE(rate * 2, 28)
  b.writeUInt16LE(2, 32)
  b.writeUInt16LE(16, 34)
  b.write('data', 36, 'ascii')
  b.writeUInt32LE(samples * 2, 40)
  return b
}

const SILENCE_B64 = silenceWav().toString('base64')

export function buildMusicGenRequest({ prompt = '', duration = 30, model = '', seed = -1, temperature = 1, top_k = 250, cfg_coef = 3 } = {}) {
  return {
    audio_data: SILENCE_B64,
    model_name: String(model || 'large'),
    prompt_duration: 0,
    duration: clampMusicDuration(duration, 'musicgen'),
    description: String(prompt || '').trim(),
    seed: finite(seed, -1),
    temperature: finite(temperature, 1),
    top_k: finite(top_k, 250),
    cfg_coef: finite(cfg_coef, 3),
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function httpJson(url, { method = 'GET', body, signal, timeoutMs = 15000 } = {}) {
  const r = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json; charset=utf-8' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: signal || AbortSignal.timeout(timeoutMs),
  })
  const text = await r.text()
  let j = null
  try { j = JSON.parse(text) } catch { /* 非 JSON 响应由调用方按 HTTP 状态处理 */ }
  if (!r.ok) throw new Error(j?.error || j?.message || `HTTP ${r.status} ${text.slice(0, 120)}`)
  return j ?? text
}

function baseUrlOf(id, cfg = loadConfig()) {
  const p = cfg?.music?.providers?.[id] || {}
  const s = String(p.baseUrl || `http://127.0.0.1:${MUSIC_PROVIDERS[id]?.port || 8000}`).replace(/\/+$/, '')
  return s
}

/** 三家服务的在线状态（真探 /health，不看内存缓存）。 */
export async function getProviderStatus(id, cfg = loadConfig()) {
  const spec = MUSIC_PROVIDERS[id]
  if (!spec) throw new Error(`没有这个音乐通道：${id}`)
  return local.getStatus(spec.serviceId, baseUrlOf(id, cfg))
}

/** 给设置页 / 手机端用的清单：不含任何本盘绝对路径。 */
export async function listProviders(cfg = loadConfig()) {
  const out = []
  for (const [id, spec] of Object.entries(MUSIC_PROVIDERS)) {
    const p = cfg?.music?.providers?.[id] || {}
    const st = await getProviderStatus(id, cfg).catch(() => ({ online: false, detail: '' }))
    const models = await listModels(id, cfg).catch(() => [])
    out.push({
      id,
      label: String(p.label || spec.label),
      kind: spec.kind,
      model: String(p.model || ''),
      models: models.slice(0, 60),
      online: Boolean(st.online),
      detail: String(st.detail || ''),
      supportsVocals: spec.supportsVocals,
      maxDuration: spec.maxDuration,
      note: String(p.note || spec.note),
    })
  }
  return out
}

/** 从服务自己报的清单 / 权重目录拿候选模型；服务没跑时退回配置里的 models[]。 */
export async function listModels(id, cfg = loadConfig()) {
  const spec = MUSIC_PROVIDERS[id]
  if (!spec) return []
  const configured = Array.isArray(cfg?.music?.providers?.[id]?.models) ? cfg.music.providers[id].models.map(String) : []
  const base = baseUrlOf(id, cfg)
  try {
    if (spec.kind === 'musicgen') {
      const j = await httpJson(`${base}/api/models`, { timeoutMs: 5000 })
      const found = []
      for (const group of Object.values(j?.models || {})) {
        for (const item of group || []) {
          for (const v of [item?.name, item?.path]) if (v && !found.includes(String(v))) found.push(String(v))
        }
      }
      if (found.length) return found
    } else {
      const j = await httpJson(`${base}/props`, { timeoutMs: 5000 })
      let found = []
      if (spec.kind === 'ace-step') found = (j?.models?.dit || []).map(String)
      if (spec.kind === 'yue2') {
        const m = String(j?.model || '')
        if (m) found = [path.basename(m)]
      }
      if (!found.length) {
        const dir = resolveLocal(spec.serviceId, 'models')
        if (dir && fs.existsSync(dir)) {
          found = fs.readdirSync(dir)
            .filter((f) => /\.gguf$/i.test(f))
            .filter((f) => spec.kind === 'ace-step' ? /acestep-v15/i.test(f) : /YuE2-3B/i.test(f))
            .sort()
        }
      }
      if (found.length) return found
    }
  } catch { /* 服务没跑：退回配置清单 */ }
  return configured
}

/** 提交任务并轮询到本地文件。onProgress 形如 {phase,message,pct}。 */
async function runJob(id, cfg, submit, fetchResult, { timeoutMs = 15 * 60 * 1000, intervalMs = 2000, onProgress = () => {}, signal } = {}) {
  const say = (message, pct) => {
    try { onProgress({ phase: 'music', message, pct }) } catch { /* 界面没了 */ }
  }
  const { id: jobId } = await submit()
  if (!jobId) throw new Error('服务没有返回任务 id')
  say('音乐任务已提交，开始生成…', 5)
  const deadline = Date.now() + timeoutMs
  let last = ''
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('已取消')
    const st = await fetchResult.status(jobId)
    const status = String(st?.status || '')
    if (status === 'done' || status === 'completed') return fetchResult.result(jobId)
    if (status === 'failed' || status === 'error') throw new Error(st?.error || st?.message || '音乐生成失败')
    const msg = status ? `生成中…（${status}）` : '生成中…'
    if (msg !== last) { say(msg, 20); last = msg }
    await sleep(intervalMs)
  }
  throw new Error(`音乐生成超时（${Math.round(timeoutMs / 60000)} 分钟）`)
}

/** 生成一首音乐，落盘并登记到项目。 */
export async function generate({
  projectId,
  providerId,
  prompt = '',
  lyrics = '',
  style = '',
  duration = 30,
  model = '',
  seed = -1,
  name = '',
  cot = 'off',
  instrumental = false,
  onProgress = () => {},
  signal,
  cfg = loadConfig(),
} = {}) {
  const spec = MUSIC_PROVIDERS[providerId]
  if (!spec) throw new Error(`没有这个音乐通道：${providerId}`)
  if (!projectId) throw new Error('没有项目 id —— 音乐要落在某个项目的 music/ 下')
  const text = String(prompt || style || '').trim()
  if (!text) throw new Error('没给音乐描述')
  const base = baseUrlOf(providerId, cfg)
  const chosen = String(model || cfg?.music?.providers?.[providerId]?.model || '')
  const say = (message, pct) => {
    try { onProgress({ phase: 'music', message, pct }) } catch { /* 界面没了 */ }
  }

  let buf
  let ext = 'mp3'
  let extra = {}

  if (spec.kind === 'ace-step') {
    const lmReq = buildAceRequest({ prompt, lyrics, style, duration, model: chosen, seed, instrumental })
    const lm = await runJob(providerId, cfg,
      () => httpJson(`${base}/lm`, { method: 'POST', body: lmReq, signal, timeoutMs: 60000 }),
      {
        status: (id) => httpJson(`${base}/job?id=${encodeURIComponent(id)}`, { signal, timeoutMs: 10000 }),
        result: (id) => httpJson(`${base}/job?id=${encodeURIComponent(id)}&result=1`, { signal, timeoutMs: 30000 }),
      },
      { onProgress, signal })
    // /lm 回的是 AceRequest[]，直接整段交给 /synth（歌词、音频码、模型都在里面）
    const synthReq = Array.isArray(lm) ? lm : [lm]
    say('歌词与编曲已就绪，正在合成音频…', 45)
    const result = await runJob(providerId, cfg,
      () => httpJson(`${base}/synth`, { method: 'POST', body: synthReq, signal, timeoutMs: 60000 }),
      {
        status: (id) => httpJson(`${base}/job?id=${encodeURIComponent(id)}`, { signal, timeoutMs: 10000 }),
        result: async (id) => {
          const r = await fetch(`${base}/job?id=${encodeURIComponent(id)}&result=1`, { signal: signal || AbortSignal.timeout(120000) })
          if (!r.ok) throw new Error(`取结果失败：HTTP ${r.status}`)
          return { buf: Buffer.from(await r.arrayBuffer()), ct: r.headers.get('content-type') || '' }
        },
      },
      { onProgress, signal })
    const parts = parseMultipart(result.buf, result.ct)
    const audio = parts.find((p) => p.type.startsWith('audio/'))
    if (!audio) throw new Error('ACE-Step 返回的结果里没有音频')
    buf = audio.body
    ext = extOfContentType(audio.type)
    extra = { bpm: synthReq[0]?.bpm, key: synthReq[0]?.keyscale, lyrics: synthReq[0]?.lyrics, style: synthReq[0]?.caption }
  } else if (spec.kind === 'yue2') {
    const req = buildYueRequest({ prompt, lyrics, style, duration, cot, seed })
    const result = await runJob(providerId, cfg,
      () => httpJson(`${base}/synth`, { method: 'POST', body: req, signal, timeoutMs: 60000 }),
      {
        status: (id) => httpJson(`${base}/job?id=${encodeURIComponent(id)}`, { signal, timeoutMs: 10000 }),
        result: async (id) => {
          const r = await fetch(`${base}/job?id=${encodeURIComponent(id)}&result=1`, { signal: signal || AbortSignal.timeout(180000) })
          if (!r.ok) throw new Error(`取结果失败：HTTP ${r.status}`)
          return { buf: Buffer.from(await r.arrayBuffer()), ct: r.headers.get('content-type') || '' }
        },
      },
      { onProgress, signal })
    const parts = parseMultipart(result.buf, result.ct)
    const audio = parts.find((p) => p.type.startsWith('audio/'))
    if (!audio) throw new Error('YuE2 返回的结果里没有音频')
    buf = audio.body
    ext = extOfContentType(audio.type)
    const replay = parts.find((p) => p.type === 'application/json')
    if (replay) {
      try {
        const j = JSON.parse(replay.body.toString('utf8'))
        extra = { abc: String(j?.abc || ''), seed: j?.seed, lmSeed: j?.lm_seed, lyrics: j?.lyrics || lyrics, style: j?.style || req.style }
      } catch { /* 回放 JSON 坏了不影响音频 */ }
    }
  } else {
    const req = buildMusicGenRequest({ prompt, duration, model: chosen, seed })
    const submitted = await httpJson(`${base}/api/juce/continue_music`, { method: 'POST', body: req, signal, timeoutMs: 60000 })
    if (!submitted?.session_id) throw new Error(submitted?.message || 'MusicGen 没有返回 session_id')
    say('音乐任务已提交，开始生成…', 5)
    const deadline = Date.now() + 15 * 60 * 1000
    let data = null
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('已取消')
      const st = await httpJson(`${base}/api/juce/poll_status/${encodeURIComponent(submitted.session_id)}`, { signal, timeoutMs: 10000 })
      if (st?.status === 'completed') { data = st; break }
      if (st?.status === 'failed' || st?.error) throw new Error(st?.error || 'MusicGen 生成失败')
      say('生成中…', 20)
      await sleep(2000)
    }
    if (!data?.audio_data) throw new Error('MusicGen 生成超时或没返回音频')
    buf = Buffer.from(data.audio_data, 'base64')
    ext = 'wav'
    extra = { seed: data.generation_seed }
  }

  if (!buf?.length) throw new Error('音乐服务返回了空音频')
  say('正在保存音乐…', 95)
  const dir = path.join(projectPath(projectId), 'music')
  fs.mkdirSync(dir, { recursive: true })
  const d = new Date()
  const p2 = (n) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`
  const baseName = safeMusicName(name || prompt.slice(0, 24) || 'music', '')
  const file = path.join(dir, `${baseName}-${stamp}.${ext}`)
  fs.writeFileSync(file, buf)

  const item = {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    title: String(name || prompt).slice(0, 120),
    file: path.relative(projectPath(projectId), file).split(path.sep).join('/'),
    providerId,
    model: chosen,
    prompt: String(prompt || ''),
    lyrics: String(lyrics || ''),
    style: String(style || ''),
    duration: clampMusicDuration(duration, providerId),
    ext,
    bytes: buf.length,
    createdAt: Date.now(),
    ...extra,
  }
  const p = readProject(projectId)
  writeProject(projectId, { ...p, music: [...(Array.isArray(p?.music) ? p.music : []), item] })
  say('音乐已保存到资产库', 100)
  // 返回给调用方（Agent / IPC）用绝对路径；落进 project.json 的 item.file 仍是项目内相对路径。
  return { ...item, file, relFile: item.file, absFile: file }
}

export function musicDir(projectId) {
  const dir = path.join(projectPath(projectId), 'music')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** 列表：项目 JSON 里的记录为准；顺带把目录里没登记的音频补进来（手动拷进来的也能播）。 */
export function listMusic(projectId) {
  const p = readProject(projectId)
  const dir = musicDir(projectId)
  const items = Array.isArray(p?.music) ? p.music.filter((x) => x && x.file) : []
  const known = new Set(items.map((x) => path.basename(String(x.file).replace(/\\/g, '/'))))
  for (const f of fs.readdirSync(dir)) {
    if (!AUDIO_EXT.test(f) || known.has(f)) continue
    const st = fs.statSync(path.join(dir, f))
    items.push({ id: `file:${f}`, title: f, file: `music/${f}`, providerId: '', model: '', prompt: '', lyrics: '', ext: path.extname(f).slice(1), bytes: st.size, createdAt: st.mtimeMs })
  }
  return items.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
}

export function absPathOf(projectId, item) {
  if (!item?.file) return ''
  const f = String(item.file)
  return path.isAbsolute(f) ? f : path.resolve(projectPath(projectId), f)
}

/** 删除一条记录及其音频（只允许删项目 music/ 里的文件）。 */
export function removeMusic(projectId, id) {
  const p = readProject(projectId)
  const items = Array.isArray(p?.music) ? p.music : []
  const item = items.find((x) => String(x?.id) === String(id))
  if (!item) throw new Error('没有这条音乐记录')
  const abs = absPathOf(projectId, item)
  const dir = path.resolve(musicDir(projectId)) + path.sep
  if (abs.startsWith(dir)) {
    try { fs.unlinkSync(abs) } catch (e) { if (e.code !== 'ENOENT') throw e }
  }
  writeProject(projectId, { ...p, music: items.filter((x) => String(x?.id) !== String(id)) })
  return { ok: true }
}
