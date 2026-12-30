/**
 * 本地服务总控 —— 所有本地模型服务的统一启停入口。
 *
 * 为什么要有这一层：
 *   各模块（comfyui / ollama / gpt-sovits / framepack）已经各有一套 start/stop，
 *   但它们各自只知道自己的事。用户需要的是「一眼看到四个在不在跑、一键全关」。
 *   这里只做编排，不重复实现启停 —— 具体怎么拉、怎么杀仍然回各自的模块。
 *
 * 一条硬规矩：**状态一律按端口真探**，不读各模块的内存缓存。
 * 界面上「就绪/未运行」必须与 netstat 一致，否则就是这个软件在骗人。
 *
 * 另一条：**停服务按端口反查 PID 再 kill**，不按进程名批量杀。
 * 各模块的 stop 已经是这么做的，这里直接用它们。
 */

import net from 'node:net'
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'

import { loadConfig } from './store.js'
import { customServices as customServiceDefs, slotsFor, specOf, resolve as resolvePath } from './local-paths.js'
import { getComfyStatus, startComfyUI, stopComfyUI, waitOnline as waitComfyOnline } from './comfyui.js'
import { getOllamaStatus, startOllama, stopOllama, waitOllamaOnline } from './ollama.js'
import { getGsvStatus, startGsv, stopGsv, waitGsvOnline } from './gpt-sovits.js'
import { getFramepackStatus, startFramepack, stopFramepack, waitFramepackOnline } from './framepack.js'
import * as localTts from './local-tts.js'
import { getEdge0Status, startEdge0, stopEdge0, waitEdge0Online } from './edge0.js'
import * as musicLocal from './music-local.js'
// 云端 T4（Kaggle）已经从「本地服务」面板里拿掉了：
// 它不是本地进程、不占端口，混在这里只会让人以为「启动」就能用，
// 实际要等 8-15 分钟拉 26GB 权重。它作为出图/出视频的通道仍然存在（image.js / video.js 各自探活）。


/**
 * 四个服务的定义。顺序 = 界面上从上到下的顺序，按「用得最多的排前面」。
 * start 里带 wait 的，是为了「点了启动→真的在线」而不是「点了启动→过一会儿才在线」。
 */
const BASE_SERVICES = [
  {
    id: 'comfyui',
    label: 'ComfyUI',
    port: 8188,
    what: '本地出图 + 本地视频（Wan2.2 5B）+ MOSS-Image（纯文生图）',
    // 出图那套和视频那套是同一个服务，同一个端口，只是路径不同
    status: () => getComfyStatus(),
    start: () => startComfyUI(),
    stop: () => stopComfyUI(),
    wait: (ms) => waitComfyOnline(ms),
    startHint: '约 20-40 秒',
  },
  {
    id: 'ollama',
    label: 'Ollama',
    port: 11434,
    what: '本地文本模型（写剧本 / 剪辑决策）',
    status: () => getOllamaStatus(),
    start: () => startOllama(),
    stop: () => stopOllama(),
    wait: (ms) => waitOllamaOnline(ms),
    startHint: '约 3-10 秒',
  },
  {
    id: 'edge0',
    label: 'Edge0-35B',
    port: 18001,
    what: '本地文本模型（CPU 35B，256K 上下文，写剧本 / 剪辑决策）',
    status: () => getEdge0Status(),
    start: () => startEdge0(),
    stop: () => stopEdge0(),
    wait: (ms) => waitEdge0Online(ms),
    startHint: '约 5-30 秒（256K CPU 加载）',
  },
  {
    id: 'gpt-sovits',
    label: 'GPT-SoVITS',
    port: 9880,
    what: '本地音色克隆配音',
    status: () => getGsvStatus(),
    start: () => startGsv(),
    stop: () => stopGsv(),
    wait: (ms) => waitGsvOnline(ms),
    startHint: '约 1-2 分钟',
  },
  {
    id: 'framepack',
    label: 'FramePack',
    port: 7860,
    what: '本地长镜头视频（5 秒以上）',
    status: () => getFramepackStatus(),
    start: () => startFramepack(),
    stop: () => stopFramepack(),
    wait: (ms) => waitFramepackOnline(ms),
    startHint: '约 2-4 分钟（要加载大模型）',
  },
  {
    id: 'tela',
    label: 'Tela（MiniMax H3）',
    port: 0,
    what: '本地 H3 图片 / Ref2VA / FL2VA 引擎，按需由生成任务调用，无需常驻启动。',
    status: async () => ({ online: false, detail: 'Tela 是按需运行的 CLI 引擎，不提供常驻端口。' }),
  },
  // 音乐通道：三家都要占显存，和出图/配音共用「一次只能起一个」的互斥。
  {
    id: 'ace-step',
    label: 'ACE-Step 1.5 XL',
    port: 8085,
    what: '本地音乐（中文人声 / 整曲，约 4.5G 显存）',
    status: () => musicLocal.getStatus('ace-step'),
    start: () => musicLocal.start('ace-step'),
    stop: () => musicLocal.stop('ace-step'),
    wait: (ms) => musicLocal.wait('ace-step', ms),
    startHint: '约 10-30 秒（首次加载要几秒）',
  },
  {
    id: 'yue2',
    label: 'YuE2-3B',
    port: 8087,
    what: '本地音乐（中文歌词整曲 / 48kHz 立体声，约 6.3G 显存）',
    status: () => musicLocal.getStatus('yue2'),
    start: () => musicLocal.start('yue2'),
    stop: () => musicLocal.stop('yue2'),
    wait: (ms) => musicLocal.wait('yue2', ms),
    startHint: '约 10-30 秒',
  },
  {
    id: 'musicgen',
    label: 'MusicGen Large',
    port: 8000,
    what: '本地配乐（纯器乐 / 最长 30 秒，约 6.7G 显存）',
    status: () => musicLocal.getStatus('musicgen'),
    start: () => musicLocal.start('musicgen'),
    stop: () => musicLocal.stop('musicgen'),
    wait: (ms) => musicLocal.wait('musicgen', ms),
    startHint: '约 5-15 秒',
  },
]

/**
 * 本地配音不再写死 —— 从 config.tts.providers 里把所有 kind==='local-tts' 收进来。
 * 以前只写死 cosyvoice2 / indextts2，后来加了 VoxCPM2、Qwen3-TTS 就漏在面板外面，
 * 用户看到的就是「本地服务不全」。以后再加 TTS 通道也不用改这里。
 */
const TTS_FALLBACK = [
  { id: 'cosyvoice2', label: 'CosyVoice2', port: 52000, what: '本地配音（快 / 轻，约 2.5G 显存）', startHint: '约 20-40 秒' },
  { id: 'indextts2', label: 'IndexTTS2', port: 53000, what: '本地配音（情绪 / 时长可控，约 5-6G 显存）', startHint: '约 1-2 分钟' },
]

function portOf(baseUrl, fallback) {
  try {
    const n = Number(new URL(String(baseUrl)).port)
    return Number.isInteger(n) && n > 0 ? n : fallback
  } catch {
    return fallback
  }
}

function buildServices() {
  const cfg = loadConfig()
  const providers = cfg?.tts?.providers || {}
  const tts = []
  for (const [id, p] of Object.entries(providers)) {
    if (p?.kind !== 'local-tts') continue
    const label = String(p.label || id)
    tts.push({
      id,
      label,
      port: Number(p.port) || portOf(p.baseUrl, 0),
      what: `本地配音 · ${label}`,
      status: () => localTts.getStatus(id),
      start: () => localTts.start(id),
      stop: () => localTts.stop(id),
      wait: (ms) => localTts.wait(id, ms),
      startHint: '约 20 秒-2 分钟（看模型）',
    })
  }
  if (!tts.length) {
    for (const f of TTS_FALLBACK) {
      tts.push({
        ...f,
        status: () => localTts.getStatus(f.id),
        start: () => localTts.start(f.id),
        stop: () => localTts.stop(f.id),
        wait: (ms) => localTts.wait(f.id, ms),
      })
    }
  }
  return [...BASE_SERVICES, ...tts, ...customEntries()]
}

/* ---------------- 自定义服务的启动命令 ----------------
 *
 * 用户填了「启动命令」，软件就代他跑：spawn + shell，工作目录取它的安装路径。
 * 停的时候优先杀我们手里那个子进程树（/T 带子进程）；进程不是我们起的
 * （软件重启过）就按配置的端口反查 PID 再杀 —— 和内置服务同一套规矩。
 *
 * 不读日志、不接管窗口：命令行自己弹它自己的窗口（windowsHide:false），
 * 出了问题用户能在那个窗口里看见。
 */
const customRuns = new Map()

function run(file, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      resolve({ ok: !err, out: String(stdout || ''), err })
    })
  })
}

/** 监听某个端口的 PID 列表（netstat 反查，绝不按进程名批量杀）。 */
async function listenerPids(port) {
  if (process.platform !== 'win32') return []
  const r = await run('netstat', ['-ano'], 12000)
  const pids = new Set()
  for (const line of r.out.split(/\r?\n/)) {
    const t = line.trim()
    if (!t || t.startsWith('UDP')) continue
    const cols = t.split(/\s+/)
    if (cols.length < 5) continue
    if (!cols[1].endsWith(':' + port)) continue
    const pid = Number(cols[cols.length - 1])
    if (Number.isInteger(pid) && pid > 0) pids.add(pid)
  }
  return [...pids]
}

function liveRun(id) {
  const r = customRuns.get(id)
  if (!r || !r.child) return null
  if (r.child.exitCode !== null || r.child.killed) {
    customRuns.delete(id)
    return null
  }
  return r
}

/** 工作目录：安装路径存在就用它；解析不出来就让系统决定。 */
function customCwd(c) {
  try {
    const p = resolvePath(c.id, 'home')
    if (p?.value && existsSync(p.value)) return p.value
  } catch { /* 路径解析失败不该挡住启动 */ }
  return undefined
}

function startCustom(c) {
  const cmd = String(c.cmd || '').trim()
  if (!cmd) throw new Error(`「${c.name || c.id}」没有填启动命令`)
  return new Promise((resolve, reject) => {
    let child
    try {
      // shell: true —— 用户填的就是一整条命令行（python main.py --port 9000 这种）
      child = spawn(cmd, { shell: true, cwd: customCwd(c), windowsHide: false, stdio: 'ignore' })
    } catch (e) {
      reject(new Error(`启动失败：${e.message}`))
      return
    }
    customRuns.set(c.id, { child, at: Date.now() })
    const port = Number(c.port) || 0
    let settled = false
    const ok = (detail) => { if (!settled) { settled = true; resolve({ detail }) } }
    const fail = (msg) => {
      if (settled) return
      settled = true
      customRuns.delete(c.id)
      reject(new Error(msg))
    }
    child.once('error', (e) => fail(`启动失败：${e.message}`))
    // 命令打错 / 工作目录不对时进程会立刻退出 —— 以前 300ms 一到就报「已启动」，等于骗人
    child.once('exit', (code, signal) => {
      if (liveRun(c.id)?.child === child) customRuns.delete(c.id)
      fail(`进程刚起来就退出了（${signal ? `信号 ${signal}` : `退出码 ${code ?? '?'}`}）—— 命令或安装路径可能不对`)
    })
    if (!port) {
      // 没有端口只能看「它还活着没有」：等 800ms 再报，给 exit 事件一点机会
      setTimeout(() => ok(`已启动（PID ${child.pid}）`), 800)
      return
    }
    // 有端口就以端口为准：起没起来由它说了算
    const deadline = Date.now() + 8000
    const poll = async () => {
      if (settled) return
      const st = await probePort(port)
      if (st.online) return ok(`已启动，127.0.0.1:${port} 在线`)
      if (Date.now() > deadline) return fail(`进程起来了，但 ${port} 端口 8 秒内没响应 —— 命令可能没在监听这个端口`)
      setTimeout(poll, 500)
    }
    setTimeout(poll, 400)
  })
}

async function stopCustom(c) {
  const live = liveRun(c.id)
  if (live) {
    await run('taskkill', ['/PID', String(live.child.pid), '/T', '/F'], 12000)
    customRuns.delete(c.id)
    return { stopped: true, detail: '已关掉本软件启动的那个进程' }
  }
  const port = Number(c.port) || 0
  if (port) {
    const pids = await listenerPids(port)
    if (pids.length) {
      for (const pid of pids) await run('taskkill', ['/PID', String(pid), '/T', '/F'], 12000)
      return { stopped: true, detail: `按端口 ${port} 关掉了 ${pids.length} 个进程` }
    }
  }
  return { stopped: false, detail: '它不是本软件启动的，按端口也没找到进程' }
}

/** 状态：有端口就探端口（真话），没端口就看我们手里那个子进程还活着没有。 */
function customStatus(c) {
  const port = Number(c.port) || 0
  const live = liveRun(c.id)
  if (port) {
    return probePort(port).then((r) => {
      if (!r.online && live) return { online: false, detail: '已启动，端口还没起来', starting: true }
      return r
    })
  }
  if (live) return Promise.resolve({ online: true, detail: `由本软件启动（PID ${live.child.pid}）` })
  return Promise.resolve({ online: false, detail: c.cmd ? '没在跑' : '没有填端口：只用来记路径' })
}

/**
 * 用户自己加的服务：名字 + 端口 + 路径，可以选择再填一条启动命令。
 *
 * 没填命令：只探端口、只记路径 —— 启动方式五花八门（bat / docker / 服务名），
 * 软件不替用户猜。填了命令：软件就代跑（spawn + shell，工作目录取安装路径），
 * 停止优先杀自己起的那个进程树，进程不是自己起的就按端口反查 —— 和内置服务同一套规矩。
 */
function customEntries() {
  return customServiceDefs().map((c) => {
    const hasCmd = Boolean(String(c.cmd || '').trim())
    return {
      id: c.id,
      label: String(c.name || c.id),
      port: Number(c.port) || 0,
      what: String(c.what || '自定义本地服务'),
      custom: true,
      cmd: String(c.cmd || ''),
      startHint: hasCmd ? '按你填的启动命令拉起' : '自己加的服务：没填启动命令，用你自己的方式启动',
      status: () => customStatus(c),
      start: hasCmd ? () => startCustom(c) : null,
      stop: hasCmd ? () => stopCustom(c) : null,
      wait: hasCmd && Number(c.port) ? (ms) => waitPort(Number(c.port), ms) : null,
    }
  })
}

/** 探一个端口有没有人监听。没有端口 = 只记路径的那种项，一律算「不在跑」。 */
function probePort(port) {
  return new Promise((resolve) => {
    if (!port) return resolve({ online: false, detail: '没有填端口：只用来记路径' })
    let done = false
    const sock = net.connect({ host: '127.0.0.1', port })
    const fin = (ok, why) => {
      if (done) return
      done = true
      try { sock.destroy() } catch { /* 已经断了 */ }
      resolve({ online: ok, detail: ok ? '' : why })
    }
    sock.setTimeout(1200)
    sock.once('connect', () => fin(true))
    sock.once('timeout', () => fin(false, `127.0.0.1:${port} 没有响应`))
    sock.once('error', () => fin(false, `127.0.0.1:${port} 没人监听`))
  })
}

/** 等到端口真的有人监听（自定义服务启动后等它 bind）。 */
function waitPort(port, ms) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + ms
    const tick = () => {
      probePort(port).then((r) => {
        if (r.online) return resolve(r)
        if (Date.now() > deadline) return reject(new Error(`${Math.round(ms / 1000)} 秒内没等到 127.0.0.1:${port}`))
        setTimeout(tick, 800)
      })
    }
    tick()
  })
}

export function serviceIds() {
  return buildServices().map((s) => s.id)
}

/** 「启动中」标记多久算过期（超过就当成没在启动，允许再点）。 */
const STARTING_STALE_MS = 10 * 60 * 1000

/**
 * 本地服务自己的「启动中」表 —— 不读各模块的内部变量。
 * 各模块的 startingSince 是它们自己的私有状态，这里只看「我发过启动命令、还没确认在线」。
 */
const starting = {}

function markStarting(id) { starting[id] = Date.now() }
function clearStarting(id) { starting[id] = 0 }

/**
 * 正在拉起中的 id。检查互斥和真正 spawn 之间隔着几个 await，
 * 连点两下「启动」会两边都通过冲突检查然后各起一份 —— 这个集合把那段窗口关掉。
 */
const claiming = new Set()

function byId(id, services = buildServices()) {
  const s = services.find((x) => x.id === id)
  if (!s) throw new Error(`没有这个本地服务：${id}`)
  return s
}

/**
 * 所有服务的真实状态。
 *
 * 并发探（一个离线服务的探测可能要等到超时，串行会很慢），
 * 单个探失败不影响别的 —— 一个服务坏了不能让整块面板变空。
 */
export async function listServices() {
  const services = buildServices()
  const results = await Promise.allSettled(services.map(async (s) => {
    const st = await s.status()
    return {
      id: s.id,
      label: s.label,
      port: s.port,
      what: s.what,
      startHint: s.startHint,
      cloud: Boolean(s.cloud),
      // 用户自己加的服务：软件不代启，界面上不摆启动键（摆了也只是骗人）
      custom: Boolean(s.custom),
      startable: typeof s.start === 'function',
      cmd: String(s.cmd || ''),
      profile: s.profile || '',
      online: Boolean(st?.online),
      deploying: Boolean(st?.deploying),
      // 各模块给的补充信息（版本号、缺什么、等）
      detail: st?.detail || st?.reason || '',
      // 这个服务要填几条路径、现在填的是什么。
      // 界面上「自定义路径」+ 每个模型一条「模型路径」就是照这个数组画的，
      // 渲染层不再自己硬编码「ComfyUI 有六个路径」这类知识 ——
      // 服务加一个模型，界面自动多一个按钮。
      paths: slotsFor(s.id),
    }
  }))
  return results.map((r, i) => {
    const base = r.status === 'fulfilled'
      ? r.value
      : { id: services[i].id, label: services[i].label, port: services[i].port, what: services[i].what, cloud: Boolean(services[i].cloud), online: false, detail: `探测失败：${r.reason?.message || r.reason}` }
    // 「启动中」也要暴露出去 —— 否则界面显示「未运行」，
    // 但互斥逻辑却认为它在启动，用户会觉得按钮莫名其妙点不动。
    const since = starting[base.id]
    if (since && Date.now() - since < STARTING_STALE_MS) {
      base.starting = true
      if (!base.online) base.detail = base.detail || '正在启动中…'
    }
    return base
  })
}

/**
 * 互斥：一次只允许一个本地通道运行 / 启动中。
 *
 * 为什么必须有：8G 显存 + 32G 内存，两个本地模型一起拉会直接打满，
 * 轻则某个加载失败，重则系统卡死。这个限制放在**后端**，
 * 而不是只在界面上禁用按钮 —— 界面能被绕过（连点、多窗口），后端不能。
 *
 * 返回 { conflict: {id,label} } 表示被谁挡住了；否则返回 null。
 */
async function findConflict(excludeId) {
  const services = buildServices()
  // 云端 T4 不占本机显存/端口，不参与互斥 —— 它们可以在本地 ComfyUI 跑着的同时部署
  const localOnly = (id) => {
    const s = services.find((x) => x.id === id)
    return s ? !s.cloud : true
  }
  // 先看「正在启动中」的：那是还没上线但已经在吃内存的
  for (const [id, since] of Object.entries(starting)) {
    if (!since) continue
    if (Date.now() - since > STARTING_STALE_MS) { starting[id] = 0; continue }
    if (id !== excludeId && localOnly(id)) {
      const s = services.find((x) => x.id === id)
      return { id, label: s?.label || id, state: '正在启动中' }
    }
  }
  // 再看「已经在线」的
  const list = await listServices()
  for (const svc of list) {
    if (svc.id !== excludeId && svc.online && !svc.cloud) return { id: svc.id, label: svc.label, state: '正在运行' }
  }
  return null
}

/** 起一个服务，并（能等的话）等到真的在线。 */
export async function startService(id, { waitMs = 180000 } = {}) {
  if (process.platform !== 'win32') throw new Error('一键启停只做了 Windows 的实现。')
  const s = byId(id)
  if (typeof s.start !== 'function') {
    throw new Error(`「${s.label}」没有填启动命令 —— 用你自己的方式（bat / docker / 服务名）把它拉起来，或者在卡片上给它填一条启动命令。`)
  }
  const before = await s.status()
  if (before?.online) return { id, started: false, already: true, online: true }

  // 连点：上一次还卡在 start()/wait() 里，这里直接挡住，别再 spawn 第二份
  if (claiming.has(id)) {
    const err = new Error(`「${s.label}」正在启动中，等它起来或失败再看。`)
    err.code = 'LOCAL_SERVICE_STARTING'
    throw err
  }

  // 互斥检查必须在真正拉起之前 —— 拉起来再判断就晚了
  const conflict = await findConflict(id)
  if (conflict) {
    const err = new Error(`一次只能启动一个本地通道。现在「${conflict.label}」${conflict.state}，先把它关掉再启动「${s.label}」。`)
    err.code = 'LOCAL_SERVICE_CONFLICT'
    err.conflict = conflict
    throw err
  }

  claiming.add(id)
  markStarting(id)
  let r
  try {
    r = await s.start()
  } catch (e) {
    // 拉起失败就别占着「启动中」标记，否则十分钟内都点不动
    claiming.delete(id)
    clearStarting(id)
    throw e
  }
  claiming.delete(id)
  // ComfyUI 的 start 自带等待，其它家要显式等
  if (s.wait) {
    try {
      await s.wait(waitMs)
      clearStarting(id)
    } catch (e) {
      // 没等到在线**不清启动标记**：进程还在加载，它仍然占着内存/显存，
      // 这时候放行第二个通道就是灾难。标记留给「过期」或「用户点停止」清掉。
      return { id, started: true, online: false, detail: `已拉起，但 ${Math.round(waitMs / 1000)} 秒内没等到在线：${e.message}` }
    }
  } else {
    clearStarting(id)
  }
  const after = await s.status()
  return { id, started: true, online: Boolean(after?.online), detail: r?.detail || r?.logPath || '' }
}

/** 停一个服务。按端口反查 PID，各模块自己已经这么做了。 */
export async function stopService(id) {
  if (process.platform !== 'win32') throw new Error('一键启停只做了 Windows 的实现。')
  const s = byId(id)
  if (typeof s.stop !== 'function') throw new Error(`「${s.label}」没有填启动命令，也就没有它能停的进程。`)
  const r = await s.stop()
  clearStarting(id)
  const after = await s.status()
  return { id, stopped: Boolean(r?.stopped), online: Boolean(after?.online), detail: r?.detail || r?.note || '' }
}

/**
 * 全部关闭 —— 打开软件时默认执行的就是这个。
 *
 * 为什么每个都 try/catch 单独兜：停 Ollama 可能因为权限失败，
 * 但不能因此不关 ComfyUI。每个服务互不牵连，最后统一汇报。
 */
export async function stopAll() {
  if (process.platform !== 'win32') return { results: [], detail: '一键启停只做了 Windows 的实现。' }
  const services = buildServices()
  // 先探一轮，只停真的在线 / 真在启动的；不再对 9 个离线端口逐个 netstat + taskkill。
  const list = await listServices()
  const targets = services.filter((s) => {
    const one = list.find((x) => x.id === s.id)
    return one?.online || one?.starting
  })
  const results = await Promise.allSettled(targets.map(async (s) => {
    const r = await s.stop()
    clearStarting(s.id)
    const after = await s.status()
    return { id: s.id, label: s.label, stopped: Boolean(r?.stopped), online: Boolean(after?.online), detail: r?.detail || r?.note || '' }
  }))
  return {
    results: results.map((r, i) => (r.status === 'fulfilled'
      ? r.value
      : { id: targets[i].id, label: targets[i].label, stopped: false, online: null, detail: `停止失败：${r.reason?.message || r.reason}` })),
  }
}

/**
 * 「全部启动」—— 受互斥限制，实际上只会启动第一个。
 *
 * 留着这个函数是因为界面上那个按钮还在；但它现在只启动**一个**，
 * 并把「其余被互斥挡掉了」这件事明确报出来，而不是假装全启动了。
 */
export async function startAll({ waitMs = 180000 } = {}) {
  const services = buildServices()
  // 「全部启动」只对本地服务有意义 —— 云端 T4 一起拉两台会同时打 26GB 部署，
  // 而且它们本来就不互斥，用户想开哪台就点哪台。
  const startable = services.filter((s) => !s.cloud && typeof s.start === 'function')
  const first = startable[0] || services[0]
  try {
    const r = await startService(first.id, { waitMs })
    return {
      results: [r],
      blocked: services.slice(1).filter((s) => !s.cloud).map((s) => ({ id: s.id, label: s.label, reason: '一次只能启动一个本地通道' })),
      detail: '已启动一个；其余被互斥限制挡下，要换通道请先关掉当前这个。',
    }
  } catch (e) {
    return { results: [{ id: first.id, started: false, online: false, detail: e.message }], blocked: [], detail: e.message }
  }
}

/**
 * 打开软件时执行的「默认全关」。
 *
 * 边界：只停本次运行周期内的服务，**不改 Ollama 的 Windows 开机自启**——
 * 要不要开机自启是用户在系统层面的决定，软件不该替他改。
 */
export async function shutdownOnLaunch() {
  const cfg = loadConfig()
  // 留一个开关：有人就是想让本地服务一直开着，别硬按着他的头关
  if (cfg.localServices?.stopOnLaunch === false) return { skipped: true, detail: '设置里关掉了「启动时关闭本地服务」' }
  const r = await stopAll()
  return {
    ...r,
    changed: r.results.filter((x) => x.stopped).map((x) => x.label),
  }
}
