/**
 * 视频生成通道。
 *
 * 两家都是异步任务：提交 → 轮询 → 拿 URL 下载。形状不同，骨架一样。
 * 产出统一是**无声 mp4**（模型自带音轨一律剥掉）+ 同名外挂 srt（不烧画面）。
 *
 * 实测（硅基 Wan2.2 I2V，768x1284 输入）：
 *   POST /v1/video/submit {model,prompt,image:dataUri} → {requestId}
 *   POST /v1/video/status {requestId} → {status:InProgress|Succeed|Failed, results:{videos:[{url}]}}
 *   5 秒片段约 155 秒出片，成片 736x1248 / 16fps / 无音轨。
 */
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { spawn } from 'node:child_process'
import { loadConfig } from './store.js'
import { resolve as resolveLocal } from './local-paths.js'
import { findFfmpeg } from './assemble.js'
import { generateLocalVideo, testComfyVideo } from './comfyui-video.js'
import { cloudVideo, cloudTest, cloudProbeCached } from './cloudt4.js'
import { comyflashVideo, testComyflash } from './comyflash.js'
import { generateFramepackVideo, testFramepack } from './framepack.js'
import { generateH3Video, testH3Ncnn } from './h3ncnn.js'
import { generateTelaVideo, testTelaVideo, telaVideoReady } from './tela-h3.js'
import { magpieVideoCreate, magpieVideoStatus } from './magpie.js'
import * as doubaoAcct from './doubao-accounts.js'
import * as doubaoHost from './doubao-host.js'
import { generateDoubaoVideo } from './doubao-video.js'
import * as klingAcct from './kling-accounts.js'
import { keysOf, withKeyRotation } from './multi-key.js'

const POLL_MS = 6000
const TIMEOUT_MS = 20 * 60 * 1000

function runCmd(cmd, args, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true })
    let out = ''
    let err = ''
    // 2026-12-06 审计：原来 setTimeout(() => child.kill(), …) ——
    //   · 在 Windows 上 kill() 只杀 shim 进程，孙进程（node/ffmpeg 真身）会留下；
    //   · 而且杀完不等 close，如果子进程死不透（比如卡在 IO），这个 Promise 永远不 resolve，
    //     上层 await 就挂在那里，用户看到的是「出片进度条不动了」，点取消也没用。
    // 现在：到点先 kill，再给 3 秒宽限；还活着就 kill('SIGKILL')；无论怎样都以超时码结算。
    let done = false
    const finish = (code, so, se) => {
      if (done) return
      done = true
      clearTimeout(timer)
      clearTimeout(grace)
      resolve({ code, stdout: so, stderr: se })
    }
    let grace = null
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* 已经退了 */ }
      grace = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* 已经退了 */ }
        finish(-2, out, err || `命令超过 ${Math.round(timeoutMs / 1000)} 秒没有结束，已强制停止`)
      }, 3000)
    }, timeoutMs)
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('error', (e) => finish(-1, out, String(e)))
    child.on('close', (code) => finish(code, out, err))
  })
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('已取消'))
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('已取消')) }, { once: true })
  })
}

/** 支持的时长档位里挑最近的一个。 */
export function nearestDuration(list, target) {
  const arr = (list?.length ? list : [5]).map(Number).sort((a, b) => a - b)
  const t = Number(target) || arr[0]
  return arr.reduce((best, d) => (Math.abs(d - t) < Math.abs(best - t) ? d : best), arr[0])
}

export function listVideoProviders() {
  const cfg = loadConfig()
  const out = []
  for (const [id, p] of Object.entries(cfg.video?.providers || {})) {
    out.push({
      id,
      label: p.label,
      kind: p.kind,
      model: p.model,
      baseUrl: p.baseUrl,
      // 本地通道不需要 API Key：豆包桌面版走本机已登录的豆包，comfyui-video 走本机服务，
      // magpie-video 走本机网关（2026-11-21 新增，免鉴权），
      // comfyui-video-cloud 走云端 T4 隧道（2026-11-26 新增，免鉴权）
      ready: ['doubao-desktop', 'kling-video', 'comfyui-video', 'comyflash-video', 'comyflash-video-ltx', 'framepack', 'magpie-video', 'comfyui-video-cloud', 'h3-ncnn', 'tela-h3-ref2va', 'tela-h3-fl2va'].includes(p.kind)
        ? (p.kind === 'doubao-desktop' ? (!!p.headlessPath || doubaoAcct.listAccounts().length > 0)
          : p.kind === 'comfyui-video-cloud' ? Boolean(cloudProbeCached(p.profile || 'kaggle')?.online)
          : p.kind === 'tela-h3-ref2va' || p.kind === 'tela-h3-fl2va' ? telaVideoReady(p.kind)
          : true)
        : keysOf(p).length > 0,
      note: p.note,
      docs: p.docs,
      durations: p.durations || [5],
      active: cfg.video.active === id,
    })
  }
  return out
}

export function resolveVideoProvider(id) {
  const cfg = loadConfig()
  const pid = id || cfg.video?.active
  const p = cfg.video?.providers?.[pid]
  if (!p) throw new Error(`没有这个视频通道：${pid}`)
  return { id: pid, ...p }
}

function dataUriOf(file) {
  const ext = String(file).split('.').pop().toLowerCase()
  const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : 'image/png'
  return `data:${mime};base64,${readFileSync(file).toString('base64')}`
}

/* ---------------------------------------------------------------- 硅基流动 */

async function sfCreate(p, { prompt, imageFile }) {
  const body = { model: p.model, prompt }
  if (imageFile) body.image = dataUriOf(imageFile)
  const r = await fetch(`${p.baseUrl}/v1/video/submit`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${p.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const t = await r.text()
  let j = null
  try { j = JSON.parse(t) } catch { j = { raw: t } }
  if (r.status !== 200 || !j?.requestId) {
    const msg = j?.message || j?.raw || JSON.stringify(j)
    throw new Error(`硅基提交失败（${r.status}）：${String(msg).slice(0, 200)}`)
  }
  return j.requestId
}

async function sfStatus(p, id) {
  const r = await fetch(`${p.baseUrl}/v1/video/status`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${p.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId: id }),
  })
  const j = await r.json().catch(() => ({}))
  const s = String(j?.status || '')
  if (s === 'Succeed') {
    const url = j?.results?.videos?.[0]?.url || j?.results?.video?.url || j?.results?.url
    return { state: 'done', url }
  }
  if (s === 'Failed') return { state: 'failed', reason: j?.reason || '硅基返回 Failed' }
  return { state: 'running' }
}


/* ---------------------------------------------------------------- 智谱 */

/**
 * 智谱 CogVideoX。
 *
 * 实测（2026-11-02）：
 *   - 提交 `POST /api/paas/v4/videos/generations`，body {model, prompt, image_url?}
 *     → { id, task_status: 'PROCESSING' }
 *   - 轮询 `GET /api/paas/v4/async-result/<id>`
 *     → { task_status: 'SUCCESS'|'FAIL'|'PROCESSING', video_result: [{url, cover_image_url}] }
 *   - 首帧用 data URI（`data:image/png;base64,...`）实测能出片；传非法值会 FAIL(code 1210)
 *   - 成片带水印
 */
async function zhipuCreate(p, { prompt, imageFile }) {
  const body = { model: p.model, prompt }
  if (imageFile) body.image_url = dataUriOf(imageFile)
  const r = await fetch(`${p.baseUrl}/videos/generations`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${p.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const t = await r.text()
  let j = null
  try { j = JSON.parse(t) } catch { j = { raw: t } }
  if (r.status !== 200 || !j?.id) {
    const msg = j?.error?.message || j?.raw || JSON.stringify(j)
    throw new Error(`智谱提交失败（${r.status}）：${String(msg).slice(0, 200)}`)
  }
  return j.id
}

async function zhipuStatus(p, id) {
  const r = await fetch(`${p.baseUrl}/async-result/${id}`, {
    headers: { Authorization: `Bearer ${p.apiKey}` },
  })
  const j = await r.json().catch(() => ({}))
  const s = String(j?.task_status || '')
  if (s === 'SUCCESS') {
    const url = j?.video_result?.[0]?.url
    return { state: 'done', url }
  }
  if (s === 'FAIL') return { state: 'failed', reason: j?.error?.message || '智谱返回 FAIL' }
  return { state: 'running' }
}

/* ---------------------------------------------------------------- 火山方舟 */

async function arkCreate(p, { prompt, imageFile, duration, width, height }) {
  const content = [{ type: 'text', text: `${prompt} --duration ${duration} --watermark false --resolution ${width || 768}x${height || 1344}` }]
  if (imageFile) content.push({ type: 'image_url', image_url: { url: dataUriOf(imageFile) } })
  const r = await fetch(`${p.baseUrl}/contents/generations/tasks`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${p.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: p.model, content }),
  })
  const t = await r.text()
  let j = null
  try { j = JSON.parse(t) } catch { j = { raw: t } }
  if (r.status !== 200 || !j?.id) {
    const msg = j?.error?.message || j?.raw || JSON.stringify(j)
    // 方舟对没开通的模型一律 404，报错文案容易误导，这里翻成人话。
    if (r.status === 404) {
      throw new Error(`方舟说没有这个模型：${p.model}。多半是这个 key 还没开通 Seedance，去火山方舟控制台「开通管理」里开一下。`)
    }
    throw new Error(`方舟提交失败（${r.status}）：${String(msg).slice(0, 200)}`)
  }
  return j.id
}

async function arkStatus(p, id) {
  const r = await fetch(`${p.baseUrl}/contents/generations/tasks/${id}`, {
    headers: { Authorization: `Bearer ${p.apiKey}` },
  })
  const j = await r.json().catch(() => ({}))
  const s = String(j?.status || '')
  if (s === 'succeeded') return { state: 'done', url: j?.content?.video_url }
  if (s === 'failed' || s === 'cancelled') return { state: 'failed', reason: j?.error?.message || `方舟返回 ${s}` }
  return { state: 'running' }
}

/* ---------------------------------------------------------------- 下载 / 处理 */

async function download(url, outPath) {
  const r = await fetch(url)
  if (!r.ok) throw new Error(`下载视频失败：HTTP ${r.status}`)
  const buf = Buffer.from(await r.arrayBuffer())
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, buf)
  return buf.length
}

/** 剥掉音轨。源本来就没音轨时直接拷贝，省一次转码。 */
/**
 * 规整服务端回的原片。
 *
 * 原来这里叫 stripAudio，一路 `-an` 把音轨全删掉 —— 因为老通道（Wan2.2、CogVideoX）
 * 只出无声画面，留着音轨后面拼接时我还得对齐。但现在的新通道（Seedance / Kling 等）
 * 自带环境音和拟音，一刀删光等于把它们白扔了，成片只剩配音，干得发假。
 *
 * 所以改成「有音轨就原样保留，没有就补一条静音」：
 *   有音频 → -c:a copy 直接搬
 *   没音频 → 补一条等长静音轨，保证后面拼接时每条 clip 规格一致（ffmpeg 的 concat
 *            对有的有轨有的没轨会直接报错）
 */
export async function keepAudioOrPadSilence(src, dest, seconds = 0) {
  const ff = await findFfmpeg().catch(() => null)
  if (!ff) { copyFileSync(src, dest); return false }
  const probeInfo = await runCmd(ff, ['-i', src], 20000)
  const hasAudio = /Stream #\d+:\d+.*Audio:/.test(probeInfo.stderr)
  if (hasAudio) {
    const r = await runCmd(ff, ['-y', '-i', src, '-c:v', 'copy', '-c:a', 'copy', dest], 180000)
    if (r.code === 0) return true
    copyFileSync(src, dest)
    return false
  }
  // 没有音轨：补静音，让所有片段规格一致（拼接才不会炸）
  const len = Number(seconds) > 0 ? Number(seconds) : 0
  const r2 = await runCmd(ff, [
    '-y', '-i', src,
    '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
    '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k',
    '-shortest', dest,
  ], 180000)
  if (r2.code !== 0) { copyFileSync(src, dest); return false }
  void len
  return false
}

/** 读视频时长（秒），读不出来就回落到 fallback。 */
export async function probeSeconds(file, fallback = 5) {
  const ff = await findFfmpeg().catch(() => null)
  if (!ff) return fallback
  const r = await runCmd(ff, ['-i', file], 20000)
  const m = /Duration:\s*(\d+):(\d+):(\d+\.\d+)/.exec(r.stderr)
  if (!m) return fallback
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
}

function srtTime(sec) {
  const s = Math.max(0, Number(sec) || 0)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = (s % 60).toFixed(3).padStart(6, '0')
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${ss.replace('.', ',')}`
}

/** 整段视频一句字幕。 */
export function writeSrt(text, seconds, outPath) {
  const t = String(text || '').trim()
  if (!t) return ''
  mkdirSync(dirname(outPath), { recursive: true })
  const body = `1\n${srtTime(0)} --> ${srtTime(seconds)}\n${t}\n`
  writeFileSync(outPath, body, 'utf8')
  return outPath
}

/* ---------------------------------------------------------------- 主流程 */

/**
 * 用单把 Key 探当前云端视频通道。
 * 返回 { result, retry }：retry=true 表示是这把 Key 自身失效（401/403），
 * 多 Key 时还可以拿下一把再试；其余结果（通 / 404 未开通 / 429 限流）与哪把 Key 无关。
 */
async function probeVideoKey(p, key) {
  const headers = { Authorization: `Bearer ${key}` }
  if (p.kind === 'siliconflow-video') {
    const r = await fetch(`${p.baseUrl}/v1/models?type=video`, { headers })
    const j = await r.json().catch(() => ({}))
    const ids = (j?.data || []).map((m) => m.id)
    const has = ids.includes(p.model)
    const retry = r.status === 401 || r.status === 403
    return {
      retry,
      result: {
        ok: r.status === 200 && has,
        detail: r.status !== 200
          ? `HTTP ${r.status}`
          : (has ? `在线，${ids.length} 个视频模型可用` : `在线，但列表里没有 ${p.model}`),
      },
    }
  }
  // 四家异步任务通道：用一次空 content 的提交探「模型开通没开通」，不会真的建任务
  // （上游对空 content 一律回 400/422，404 才说明模型不存在）。
  if (p.kind === 'async-video') {
    const r = await fetch(`${String(p.baseUrl).replace(/\/+$/, '')}${p.submitPath || '/videos/generations'}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: p.model, prompt: '' }),
    })
    if (r.status === 401 || r.status === 403) return { retry: true, result: { ok: false, detail: 'API Key 无效或没权限' } }
    if (r.status === 404) return { result: { ok: false, detail: `模型 ${p.model} 未开通（去控制台开通）` } }
    // 400/422 = 参数不全但端点通、模型认；429 = 额度或限速。都算「接口可达」
    return {
      result: {
        ok: r.status < 500,
        detail: r.status < 500 ? `接口可达（${r.status}），模型已开通` : `上游 ${r.status}，稍后再试`,
      },
    }
  }
  // 方舟没有列模型的接口，用一次空 content 提交探模型是否开通（不会真的建任务）。
  const r = await fetch(`${p.baseUrl}/contents/generations/tasks`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: p.model, content: [] }),
  })
  if (r.status === 401 || r.status === 403) return { retry: true, result: { ok: false, detail: 'API Key 无效或没权限' } }
  if (r.status === 404) return { result: { ok: false, detail: `模型 ${p.model} 未开通（去方舟控制台开通 Seedance）` } }
  return { result: { ok: true, detail: '接口可达，模型已开通' } }
}

export async function testVideo(providerId) {
  const p = resolveVideoProvider(providerId)
  // 本地 ComfyUI 通道：不要 key，要服务在线 + 三个模型文件都在
  if (p.kind === 'comfyui-video') return testComfyVideo(p)
  // 云端 T4 通道：探隧道在线 + 云端模型文件齐不齐（不在线会顺手拉起）
  if (p.kind === 'comfyui-video-cloud') return cloudTest(p)
  if (p.kind === 'comyflash-video' || p.kind === 'comyflash-video-ltx') return testComyflash(p)
  if (p.kind === 'framepack') return testFramepack(p)
  // H3 本地（h3-ncnn-vulkan）：本地可执行文件，免 key，检查 exe + 权重在不在
  if (p.kind === 'h3-ncnn') return testH3Ncnn(p)
  if (p.kind === 'tela-h3-ref2va' || p.kind === 'tela-h3-fl2va') return testTelaVideo(p.kind)
  const keys = keysOf(p)
  if (!keys.length) return { ok: false, detail: `${p.label} 还没填 API Key` }
  // 多 Key：按顺序试，遇到 401/403 换下一把；其余结果直接返回。
  // 绝不能把含换行的原始 apiKey 拼进 Authorization —— Node fetch 会直接抛 invalid header value。
  let last = null
  for (const key of keys) {
    last = await probeVideoKey(p, key)
    if (!last.retry) return last.result
  }
  return last.result
}

/**
 * 生成单镜视频。
 * @param {string} providerId
 * @param {{prompt:string, imageFile?:string, duration?:number, outPath:string, srtText?:string, srtPath?:string, width?:number, height?:number, signal?:AbortSignal, onProgress?:Function}} opts
 */
/**
 * 豆包桌面版通道：spawn E:DOUBAO语音 的 headless 脚本，让它驱动豆包出片。
 *
 * 为什么走子进程而不是抄代码：
 *   两个项目保持独立，豆包驱动层那 429 行是从实机踩出来的，只维护一份。
 *   headless.mjs 跑完往 stdout 打一行 JSON，我们读那一行。
 */
async function doubaoDesktopOnce(p, { prompt, imageFile, outPath, duration, signal, onProgress, port: portIn, ratio }) {
  const port = Number(portIn) || Number(p.cdpPort) || 0
  // 主路径：豆包桌面版「工作区画布」+ 云电脑（实测 5 秒片约 3 分钟出片）。
  // 老的 headless 脚本（默认由设置里的「豆包 → 无头驱动脚本」给，没填就是空），
  // 所以兜底判据必须是「文件真的存在」，不能只看配置里有没有写 headlessPath ——
  // 写了一个不存在的路径，就会把画布通道的真实错误（比如额度受限）吞掉，
  // 换成一个 MODULE_NOT_FOUND 的假错误。
  const headless = String(p.headlessPath || resolveLocal('doubao', 'headless'))
  const hasHeadless = existsSync(headless)
  if (port) {
    try {
      onProgress?.({ stage: '豆包画布出片（云电脑）', pct: 6 })
      const r = await generateDoubaoVideo({
        port,
        prompt,
        duration: duration || 5,
        ratio: ratio || p.ratio || '9:16',
        outPath,
        signal,
        onProgress,
        log: (s) => onProgress?.({ stage: s, pct: 40 }),
        timeoutMs: 20 * 60 * 1000,
      })
      return { url: r.url, localFile: r.path, seconds: r.seconds }
    } catch (e) {
      // 画布通道的错误才是真实原因（额度受限、账号没登录…），别拿不存在的脚本覆盖它
      if (!hasHeadless) throw e
      onProgress?.({ stage: '画布通道失败，改走 headless 脚本：' + String(e?.message || e).slice(0, 60), pct: 8 })
    }
  }
  if (!hasHeadless) {
    throw new Error('豆包桌面版通道不可用：既没有可用的 CDP 端口，也没有 headless 脚本（' + headless + '）')
  }
  const { spawn } = await import('node:child_process')
  const nodeBin = process.execPath
  const args = [
    headless,
    '--image', imageFile,
    '--prompt', prompt,
    '--out', outPath,
    '--confirm', p.confirmMode || 'auto',
    '--timeout', String(Math.min(420000, (duration || 5) * 60 * 1000)),
    '--who', 'manju',
  ]
  onProgress?.({ stage: '调豆包桌面版（会重启豆包）', pct: 8 })

  // 多账号：指定端口时把豆包驱动指向这个账号的实例（doubao-driver 认 DOUBAO_CDP_PORT）
  const spawnOpts = { windowsHide: true, ...(port ? { env: { ...process.env, DOUBAO_CDP_PORT: String(port) } } : {}) }

  // 在豆包界面里点模型按钮（用户选哪个 Seedance 就点哪个）
  if (port && String(p.model || '').trim()) {
    try {
      await doubaoAcct.selectModel(port, String(p.model).trim())
    } catch { /* 点不上不阻塞，headless 会用豆包当前模型 */ }
  }

  const out = await new Promise((resolve, reject) => {
    const child = spawn(nodeBin, args, spawnOpts)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => {
      stderr += d
      const line = String(d).trim().split('\n').pop()
      if (line) onProgress?.({ stage: line.replace(/\\[headless\\]\s*/, ''), pct: 50 })
    })
    const timer = setTimeout(() => { try { child.kill() } catch {} reject(new Error('豆包出片超时')) }, 15 * 60 * 1000)
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
    child.on('close', () => {
      clearTimeout(timer)
      const line = stdout.trim().split('\n').filter(Boolean).pop()
      if (!line) return reject(new Error('豆包脚本没有返回结果：' + stderr.slice(-300)))
      try { resolve(JSON.parse(line)) } catch { reject(new Error('豆包脚本返回的不是 JSON：' + line.slice(0, 200))) }
    })
  })

  if (!out.ok) {
    const hint = {
      NO_DOUBAO: '没找到豆包桌面版。到「设置 → 开发者 → 本地服务 → 豆包桌面版」选程序目录，或点「自动扫描」。',
      BUSY: '豆包被另一个进程占着（图生视频工坊可能正在跑），等它跑完再点',
      NO_PORT: '豆包没打开调试端口，可能被安全策略拦下',
      NO_PAGE: '连不上豆包的聊天页，确认豆包已登录',
      NO_VIDEO_MODE: '切不进视频生成模式（豆包窗口必须可见，不能最小化）',
      TIMEOUT: '豆包生成超时',
      UPLOAD: '首帧图没上传成功',
      NO_IMAGE: '首帧图不存在',
      DOWNLOAD: '成片下载失败',
    }[out.code] || out.message || '豆包出片失败'
    throw new Error(hint)
  }
  return { url: null, localFile: out.mp4, seconds: out.duration }
}

/**
 * 豆包桌面版视频（多账号版）。
 * 指定了 accountId → 只走那个账号；还没有豆包账号 → 老的单实例模式；
 * 否则按轮换顺序逐个账号试，额度类错误自动换下一个。
 */
/**
 * 可灵出视频（账号型）：默认 kling-video-v4_0，首帧图走 image_to_video。
 * 号与号之间「用掉一次就换下一个」的判定在 core/kling-accounts.js。
 */
async function klingVideo(p, { prompt, imageFile, outPath, duration, signal, onProgress }) {
  const ratio = p.ratio || (optsRatio(p, duration))
  const res = await klingAcct.generateKlingVideo({
    prompt,
    imageFile,
    duration: Number(duration) || 5,
    aspectRatio: ratio,
    model: p.model || 'kling-video-v4_0',
    outPath,
    signal,
    onProgress,
  })
  return { path: res.path, account: res.account }
}

/** 画幅：竖屏短剧默认 9:16；通道上写了 ratio 就用它。 */
function optsRatio(p, duration) {
  if (p.ratio) return p.ratio
  return String(p.orientation || '').includes('横') ? '16:9' : '9:16'
}

/**
 * 走「豆包主窗口 + multi_sids 多号轮换」出视频。
 *
 * 为什么要这一层：`doubaoAcct.listAccounts()` 读的是 `userdata/doubao-accounts.json`，
 * 里面只有一个账号配置（q1）；而用户实际把 **14 个号**全登在同一个豆包窗口里，
 * 号存在 `multi_sids` cookie 里。只走 listAccounts 的话，q1 被平台限住
 * （「活动赠送额度不可用于创作场景」）整条视频链路就废了 —— 用户 m14436 明确要求换号。
 *
 * 失败分类决定「换号还是直接放弃」：
 *   quota（额度受限 / 需升级订阅）→ markUidExhausted 冷却 30 分钟，换下一个
 *   prompt_only（只回提示词不出片）→ markUidFail，换下一个
 *   其它（切不到云电脑、超时…）→ 也算这个号这次不行，换下一个
 * 全部试过都不行才返回 null，交给调用方走老的 listAccounts 路径。
 */
async function doubaoDesktopViaHost(p, opts) {
  let host
  try {
    host = await doubaoHost.resolveHost({ startIfMissing: false })
  } catch { return null }
  if (!host?.ok || !host.port) return null
  const total = Array.isArray(host.accounts) ? host.accounts.length : 0
  if (total < 2) return null // 只有一个号就没有换号可言，走老路径
  if (p.accountId) return null // 用户点名了账号，别自作主张换

  const maxTry = Math.max(2, Math.min(6, total))
  const tried = []
  let lastErr = null
  for (let i = 0; i < maxTry; i++) {
    let cur = null
    if (i === 0) {
      cur = host.current || null
      if (!cur) {
        const r = await doubaoHost.switchToNextUsable(host.port, tried).catch(() => null)
        if (!r?.ok) break
        tried.push(String(r.uid))
        cur = String(r.uid)
      } else {
        tried.push(String(cur))
      }
    } else {
      const r = await doubaoHost.switchToNextUsable(host.port, tried).catch((e) => ({ ok: false, error: String(e?.message || e) }))
      if (!r?.ok) {
        lastErr = lastErr || new Error(r?.error || '没有可换的豆包号了')
        break
      }
      tried.push(String(r.uid))
      cur = String(r.uid)
    }

    const label = (host.accounts.find((a) => String(a.uid) === String(cur))?.label) || String(cur).slice(-6)
    // 换号只是换了几个 cookie，页面还挂在**上一个号**的画布会话 URL 上，
    // 那个会话不属于新号 → 渲染成空白（实测 bl 只有 191 字，输入框和切换器都没了）。
    // 所以换号后必须先把页面整体重载一次，让 React 侧彻底丢掉旧号的会话状态。
    //
    // 2026-11-27 实测：只 `Page.navigate` 到 /chat 不够 —— 设计师牢大那个号会报
    // `doc/create 失败 code=710012000 用户不合法`，因为页面里还留着旧号的
    // conversation 上下文，发出去的请求带的是旧 session。补一次 `Page.reload`
    // 才能让新 cookie 生效。
    if (i > 0) {
      await doubaoAcct.cdpCommand(host.port, 'Page.navigate', { url: 'doubao://doubao-chat/chat' }).catch(() => {})
      await new Promise((r) => setTimeout(r, 2500))
      await doubaoAcct.cdpCommand(host.port, 'Page.reload', { ignoreCache: true }).catch(() => {})
      await new Promise((r) => setTimeout(r, 6000))
    }
    opts.onProgress?.({ stage: `豆包出片（${label}，第 ${i + 1}/${maxTry} 个号）`, pct: 6 })
    try {
      const res = await doubaoDesktopOnce(p, { ...opts, port: host.port })
      try { doubaoHost.markUidOk(host.port, cur) } catch { /* 记账失败不影响结果 */ }
      return res
    } catch (e) {
      lastErr = e
      const msg = String(e?.message || e)
      const quota = e?.code === 'quota' || /额度|正式订阅|exhaust|insufficient/i.test(msg)
      const promptOnly = e?.code === 'prompt_only' || /只回提示词/.test(msg)
      const noCanvas = e?.code === 'no_canvas' || /没有画布工作区|没停在画布页/.test(msg)
      try {
        if (quota) await doubaoHost.markUidExhausted(host.port, cur, msg.slice(0, 160), 30)
        else await doubaoHost.markUidFail(host.port, cur, msg.slice(0, 160))
      } catch { /* 记账失败不影响继续换号 */ }
      opts.onProgress?.({
        stage: `豆包号 ${label} 不行（${(quota ? '额度受限' : promptOnly ? '只回提示词' : noCanvas ? '没有画布' : msg.slice(0, 30))}），换下一个`,
        pct: 7,
      })
    }
  }
  if (lastErr) {
    const msg = String(lastErr?.message || lastErr)
    throw new Error(`豆包 ${maxTry} 个号都没出片（最后：${msg.slice(0, 140)}）`)
  }
  return null
}

async function doubaoDesktopVideo(p, opts) {
  // ① 先试「主窗口多号轮换」：用户 2026-11-25 把 14 个号全登在同一个豆包窗口里
  //    （cookie `multi_sids` 存 uid:sid|uid:sid|...），换号只需换 3 个 cookie + reload。
  //    这条路比 listAccounts() 强得多 —— 后者只有 1 个账号配置，
  //    一旦那个号被平台限住（「活动赠送额度不可用于创作」）就整条链路废掉。
  const viaHost = await doubaoDesktopViaHost(p, opts)
  if (viaHost) return viaHost

  if (p.accountId) {
    const acc = doubaoAcct.getAccount(p.accountId)
    if (!acc) throw new Error(`找不到指定的豆包账号：${p.accountId}（去设置里看还在不在）`)
    // 用户 2026-11-23 的规矩：不管什么原因，连续失败到阈值就换号。
    const limit = doubaoAcct.maxFailBeforeSwitch()
    try {
      await doubaoAcct.startAccount(acc.id)
      const res = await doubaoDesktopOnce(p, { ...opts, port: acc.cdpPort })
      doubaoAcct.markOk(acc.id)
      return res
    } catch (e) {
      const msg = String(e?.message || e)
      const streak = doubaoAcct.markFail(acc.id, msg)
      const quota = doubaoAcct.EXHAUST_PATTERN.test(msg)
      if (!quota && streak < limit) {
        throw new Error(`豆包账号「${acc.label}」出错（连续第 ${streak}/${limit} 次）：${msg}`)
      }
      doubaoAcct.markExhausted(acc.id, quota ? msg : `连续失败 ${streak} 次：${msg}`, 10)
      await doubaoAcct.closeAccountWindow(acc.id) // switch: close the previous account window
      console.warn(`[DOUBAO] ${acc.label} 连续失败 ${streak} 次（阈值 ${limit}），自动换号。`)
    }
  }
  const accounts = doubaoAcct.listAccounts()
  if (!accounts.length) {
    return await doubaoDesktopOnce(p, opts)
  }
  const runFor = async (acc) => {
    await doubaoAcct.startAccount(acc.id)
    return await doubaoDesktopOnce(p, { ...opts, port: acc.cdpPort })
  }
  return await doubaoAcct.withAccountRotation(runFor, { maxTry: 4 })
}

/* ------------------------------------------------- 通用：OpenAI 兼容异步任务 */

/**
 * 2026-11-12 新增四家（xAI / 七牛 / 千帆 / 腾讯混元）都是「提交任务 → 拿 id →
 * 轮询状态 → 取视频 URL」这一套，但**字段名和路径各家不一样**：
 *
 *   xAI         POST /videos/generations              → {request_id}
 *               GET  /videos/{id}                     → {status, video:{url}}
 *   腾讯 TokenHub POST /wand/hunyuan-video/generation  → {task_id}
 *               GET  /wand/hunyuan-video/tasks/{id}   → {status, videos:[{url}]}
 *
 * 与其一家写一份（四份几乎相同、只差字符串的代码），不如把差异全放进 config：
 * 路径、id 字段名、状态取值、URL 点路径、图片字段名都从 provider 配置读，
 * 默认值对齐最常见的那套。官方哪天改字段名，用户改 config 就能救，不用等发版。
 */

/** 按点路径取值：'videos.0.url' → obj.videos[0].url。取不到返回 undefined。 */
function pickPath(obj, pathStr) {
  if (!pathStr) return undefined
  let cur = obj
  for (const seg of String(pathStr).split('.')) {
    if (cur == null) return undefined
    cur = cur[seg]
  }
  return cur
}

function asyncVideoConf(p) {
  return {
    submitPath: p.submitPath || '/videos/generations',
    statusPath: p.statusPath || '/videos/{id}',
    idField: p.idField || 'request_id',
    statusField: p.statusField || 'status',
    doneValues: p.doneValues || ['done', 'succeeded', 'completed', 'success'],
    failValues: p.failValues || ['failed', 'error', 'cancelled', 'canceled'],
    // 视频地址从哪取：默认按 xAI 的 {video:{url}}，腾讯配 'videos.0.url'
    urlPath: p.urlPath || 'video.url',
    // 首帧图放哪个字段：xAI 是 image，腾讯是 image / image_url 二选一
    imageField: p.imageField || 'image',
    // true = 直接放 data URI 字符串；false = 包成 {url: dataUri}
    imageAsDataUri: p.imageAsDataUri !== false,
    durationField: p.durationField || 'duration',
    aspectField: p.aspectField || 'aspect_ratio',
    resolutionField: p.resolutionField || 'resolution',
  }
}

async function asyncVideoCreate(p, { prompt, imageFile, duration, width, height }) {
  const c = asyncVideoConf(p)
  const body = { model: p.model, prompt }
  if (imageFile) {
    const uri = dataUriOf(imageFile)
    body[c.imageField] = c.imageAsDataUri ? uri : { url: uri }
  }
  if (duration) body[c.durationField] = Number(duration)
  if (c.aspectField && width && height) {
    // 只给最简比例串；认不出的画幅就不传，让上游按首帧决定
    const r = width / height
    const ratio = r > 1.7 ? '16:9' : r < 0.62 ? '9:16' : r > 1.2 ? '4:3' : r < 0.83 ? '3:4' : '1:1'
    body[c.aspectField] = ratio
  }
  if (p.resolution && c.resolutionField) body[c.resolutionField] = p.resolution

  const r = await fetch(`${String(p.baseUrl).replace(/\/+$/, '')}${c.submitPath}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${p.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const t = await r.text()
  let j = null
  try { j = JSON.parse(t) } catch { j = { raw: t } }
  const id = pickPath(j, c.idField)
  if (!r.ok || !id) {
    const msg = j?.error?.message || j?.message || j?.raw || JSON.stringify(j)
    throw new Error(`${p.label} 提交失败（${r.status}）：${String(msg).slice(0, 220)}`)
  }
  return String(id)
}

async function asyncVideoStatus(p, id) {
  const c = asyncVideoConf(p)
  const url = `${String(p.baseUrl).replace(/\/+$/, '')}${c.statusPath.replace('{id}', encodeURIComponent(id))}`
  const r = await fetch(url, { headers: { Authorization: `Bearer ${p.apiKey}` } })
  const j = await r.json().catch(() => ({}))
  const s = String(pickPath(j, c.statusField) || '').toLowerCase()
  if (c.doneValues.includes(s)) {
    const vurl = pickPath(j, c.urlPath)
    // 腾讯把地址放在 videos[0].url，且是临时地址；取不到就当还在跑，下一轮再问
    return vurl ? { state: 'done', url: String(vurl) } : { state: 'running' }
  }
  if (c.failValues.includes(s)) {
    return { state: 'failed', reason: j?.error?.message || j?.message || `${p.label} 返回 ${s || '失败'}` }
  }
  return { state: 'running' }
}

export async function generateVideo(providerId, opts) {
  const { prompt, imageFile, lastFrameFile, outPath, srtText, srtPath, signal, onProgress } = opts
  const p = resolveVideoProvider(providerId)
  // 本地通道不需要 API Key：豆包桌面版走本机已登录的豆包，comfyui-video 走本机服务
  if (!['doubao-desktop', 'kling-video', 'comfyui-video', 'comfyui-video-cloud', 'comyflash-video', 'comyflash-video-ltx', 'framepack', 'magpie-video', 'h3-ncnn', 'tela-h3-ref2va', 'tela-h3-fl2va'].includes(p.kind) && !keysOf(p).length) {
    throw new Error(`${p.label} 还没填 API Key，去「设置 → 视频通道」填一下`)
  }  if (!prompt || !String(prompt).trim()) throw new Error('这一镜没有可用的提示词')
  // 豆包画布支持纯文生视频（不需要首帧）；H3 的 ref2va 能纯文字出片（参考图可选），其余通道必须有首帧
  const noFirstFrameOk = p.kind === 'doubao-desktop' || (p.kind === 'comfyui-video-cloud' && /minimax[-_.]?h3/i.test(String(p.model || p.unet || '')))
  if (!imageFile && !noFirstFrameOk) throw new Error('这一镜没有首帧图，先在图片标签里出一张')
  const duration = nearestDuration(p.durations, opts.duration)
  // 镜时长和通道档位对不上时，以前是静默吸附：镜 6 秒、通道最长 5 秒，
  // 成片只有 5 秒，界面上什么提示都没有，只在 meta 里留个 duration_deviation。
  // 现在把这件事说出来，并让调用方记进这一版的 warnings。
  const wantDur = Number(opts.duration) > 0 ? Number(opts.duration) : 0
  const clamped = wantDur > 0 && Math.abs(duration - wantDur) > 0.01
  if (clamped) {
    onProgress?.({
      stage: `这一镜 ${wantDur} 秒，${p.label} 只有 ${duration} 秒档（成片会补到镜时长）`,
      pct: 5,
    })
  }
  onProgress?.({ stage: '提交任务', pct: 5 })

  // 本地 FramePack：长镜头（5-60 秒），走 Gradio API
  if (p.kind === 'framepack') {
    const r = await generateFramepackVideo(p, {
      prompt,
      imageFile,
      outPath,
      duration,
      signal,
      onProgress,
    })
    const seconds = await probeSeconds(r.path, r.seconds || duration)
    let srt4 = ''
    if (srtPath && srtText) srt4 = writeSrt(srtText, seconds, srtPath)
    onProgress?.({ stage: '完成', pct: 100 })
    return { path: r.path, srt: srt4, seconds: Math.round(seconds * 100) / 100, duration: r.seconds }
  }

  // H3 本地（h3-ncnn-vulkan）：单文件可执行，FL2VA 首帧生视频，免 key 免 CUDA
  if (p.kind === 'h3-ncnn') {
    const r = await generateH3Video(p, {
      prompt,
      imageFile,
      outPath,
      duration,
      width: opts.width,
      height: opts.height,
      signal,
      onProgress,
    })
    const seconds = await probeSeconds(r.path, r.seconds || duration)
    let srtH = ''
    if (srtPath && srtText) srtH = writeSrt(srtText, seconds, srtPath)
    onProgress?.({ stage: '完成', pct: 100 })
    return { path: r.path, srt: srtH, seconds: Math.round(seconds * 100) / 100, duration }
  }

  // Tela MiniMax H3 的 Ref2VA / FL2VA：独立于旧的 h3-ncnn 通道，统一经本地 Tela CLI。
  if (p.kind === 'tela-h3-ref2va' || p.kind === 'tela-h3-fl2va') {
    const r = await generateTelaVideo(p, {
      prompt,
      imageFile,
      lastFrameFile,
      refImages: opts.refImages,
      outPath,
      width: opts.width,
      height: opts.height,
      duration,
      seed: opts.seed,
      signal,
      onProgress,
    })
    const seconds = await probeSeconds(r.path, r.seconds || duration)
    let srtTela = ''
    if (srtPath && srtText) srtTela = writeSrt(srtText, seconds, srtPath)
    onProgress?.({ stage: '完成', pct: 100 })
    return { path: r.path, srt: srtTela, seconds: Math.round(seconds * 100) / 100, duration }
  }

  // ComyFlash 引擎（常驻进程，不走 ComfyUI HTTP）
  if (p.kind === 'comyflash-video' || p.kind === 'comyflash-video-ltx') {
    const r = await comyflashVideo(p, {
      prompt,
      imageFile,
      outPath,
      width: opts.width,
      height: opts.height,
      duration,
      seed: opts.seed,
      signal,
      onProgress,
    })
    const seconds = await probeSeconds(r.path, r.seconds || duration)
    let srtCf = ''
    if (srtPath && srtText) srtCf = writeSrt(srtText, seconds, srtPath)
    onProgress?.({ stage: '完成', pct: 100 })
    return { path: r.path, srt: srtCf, seconds: Math.round(seconds * 100) / 100, duration }
  }

  // 云端 T4（Wan2.2 5B）：与本地 comfyui-video 同图，但首帧上传/成片取回走云端隧道
  if (p.kind === 'comfyui-video-cloud') {
    const r = await cloudVideo(p, {
      prompt,
      imageFile,
      outPath,
      width: opts.width,
      height: opts.height,
      duration,
      seed: opts.seed,
      refImages: opts.refImages,
      signal,
      onProgress,
    })
    const seconds = await probeSeconds(r.path, r.seconds || duration)
    let srtC4 = ''
    if (srtPath && srtText) srtC4 = writeSrt(srtText, seconds, srtPath)
    onProgress?.({ stage: '完成', pct: 100 })
    return { path: r.path, srt: srtC4, seconds: Math.round(seconds * 100) / 100, duration }
  }

  // 本地 ComfyUI（Wan2.2 5B）：走本机服务，骨架和云端那几家完全不同
  if (p.kind === 'comfyui-video') {
    const r = await generateLocalVideo(p, {
      prompt,
      imageFile,
      outPath,
      width: opts.width,
      height: opts.height,
      duration,
      signal,
      onProgress,
    })
    const seconds = await probeSeconds(r.path, r.seconds || duration)
    let srt3 = ''
    if (srtPath && srtText) srt3 = writeSrt(srtText, seconds, srtPath)
    onProgress?.({ stage: '完成', pct: 100 })
    return { path: r.path, srt: srt3, seconds: Math.round(seconds * 100) / 100, duration }
  }

  // 豆包桌面版：走子进程，逻辑完全另起
  if (p.kind === 'doubao-desktop') {
    const r = await doubaoDesktopVideo(p, { prompt, imageFile, outPath, duration, signal, onProgress })
    const seconds = await probeSeconds(r.localFile, duration)
    let srt2 = ''
    if (srtPath && srtText) srt2 = writeSrt(srtText, seconds, srtPath)
    onProgress?.({ stage: '完成', pct: 100 })
    return { path: r.localFile, srt: srt2, seconds: Math.round(seconds * 100) / 100, duration }
  }

  // 可灵（官方 CLI / MCP）：账号型免费通道，每号每天 1 次，用掉就换下一个号重试
  if (p.kind === 'kling-video') {
    const r = await klingVideo(p, { prompt, imageFile, outPath, duration, signal, onProgress })
    const seconds = await probeSeconds(r.path, duration)
    let srtK = ''
    if (srtPath && srtText) srtK = writeSrt(srtText, seconds, srtPath)
    onProgress?.({ stage: '完成', pct: 100 })
    return { path: r.path, srt: srtK, seconds: Math.round(seconds * 100) / 100, duration }
  }

  const isSf = p.kind === 'siliconflow-video'
  const isZhipu = p.kind === 'zhipu-video'
  const isAsync = p.kind === 'async-video'
  // 2026-11-21：magpie 网关出视频。它只认自己白名单里的模型（grok-imagine-video /
  // Seedance / MiniMax-H3 / Wan 3.0 / HappyHorse），拿别的模型去会 400 并列出白名单。
  const isMagpie = p.kind === 'magpie-video'

  // 多 Key 轮换：提交任务是额度用尽最常暴露的地方，用哪个 key 提交、就用它轮询。
  const keys = keysOf(p)
  const makeTask = async (pp) =>
    isMagpie
      ? await magpieVideoCreate({
          model: pp.model,
          prompt,
          imageFile,
          duration,
          width: opts.width,
          height: opts.height,
        })
      : isSf
        ? await sfCreate(pp, { prompt, imageFile })
        : isZhipu
          ? await zhipuCreate(pp, { prompt, imageFile })
          : isAsync
            ? await asyncVideoCreate(pp, { prompt, imageFile, duration, width: opts.width, height: opts.height })
            : await arkCreate(pp, { prompt, imageFile, duration, width: opts.width, height: opts.height })

  let taskId
  let pp = p
  if (keys.length > 1) {
    const r = await withKeyRotation(keys, async (k) => {
      const id = await makeTask({ ...p, apiKey: k })
      return { id, k }
    }, { providerId: p.id || p.label })
    taskId = r.id
    pp = { ...p, apiKey: r.k }
  } else if (keys.length === 1) {
    // 单 Key 也要用归一后的单把：原始 apiKey 可能夹着换行/逗号（比如 "k1\n"），
    // 直接进 Authorization 会抛 invalid header value。
    pp = { ...p, apiKey: keys[0] }
    taskId = await makeTask(pp)
  } else {
    taskId = await makeTask(p)
  }

  onProgress?.({ stage: '排队中', pct: 10 })
  const t0 = Date.now()
  let url = null
  for (;;) {
    if (signal?.aborted) throw new Error('已取消')
    await sleep(POLL_MS, signal)
    const st = isMagpie
      ? await magpieVideoStatus(taskId)
      : isSf
      ? await sfStatus(pp, taskId)
      : isZhipu
        ? await zhipuStatus(pp, taskId)
        : isAsync
          ? await asyncVideoStatus(pp, taskId)
          : await arkStatus(pp, taskId)
    const waited = Math.round((Date.now() - t0) / 1000)
    if (st.state === 'failed') throw new Error(st.reason || '视频生成失败')
    if (st.state === 'done') { url = st.url; break }
    onProgress?.({ stage: `生成中 ${waited}s`, pct: Math.min(85, 10 + waited) })
    if (Date.now() - t0 > TIMEOUT_MS) throw new Error('视频生成超时（20 分钟）')
  }
  if (!url) throw new Error('任务完成但没有返回视频地址')

  onProgress?.({ stage: '下载中', pct: 90 })
  const raw = `${outPath}.raw.mp4`
  await download(url, raw)
  // 有环境音就保留，没有就补静音轨（别再有 -an 一刀切）
  await keepAudioOrPadSilence(raw, outPath, duration)
  try { (await import('node:fs')).unlinkSync(raw) } catch { /* 留着也不影响 */ }

  const seconds = await probeSeconds(outPath, duration)
  let srt = ''
  if (srtPath && srtText) srt = writeSrt(srtText, seconds, srtPath)
  onProgress?.({ stage: '完成', pct: 100 })
  return { path: outPath, srt, seconds: Math.round(seconds * 100) / 100, duration }
}
