/**
 * 三个本机音乐服务的生命周期：探活 / 启动 / 等待 / 停止。
 *
 * 和 ComfyUI / GPT-SoVITS 那几个模块同一套规矩：
 *   - 安装目录、权重目录一律走 local-paths.resolve()，本文件不带任何绝对路径；
 *   - 状态按 /health 真探，不读进程内存；
 *   - 停止按端口反查 PID 再 taskkill /T /F，不按进程名批量杀；
 *   - 启动时把 build/Release 加到 PATH，让 ggml 的动态库找得到；
 *   - 模型参数尽量传相对路径 —— 中文路径经过 shell 容易变乱码，Node 直接 spawn 也稳。
 */
import { spawn, execFile } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { loadConfig } from './store.js'
import { resolve as resolveLocal } from './local-paths.js'

const SPEC = {
  'ace-step': {
    port: 8085,
    exe: ['build', 'Release', 'ace-server.exe'],
    libDir: ['build', 'Release'],
    models: 'models',
  },
  yue2: {
    port: 8087,
    exe: ['build', 'Release', 'yue-server.exe'],
    libDir: ['build', 'Release'],
    models: 'models',
  },
  musicgen: {
    port: 8000,
    exe: ['musicgen-server.exe'],
    libDir: [],
    models: 'models',
  },
}

const starting = Object.create(null)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function conf(id) {
  const spec = SPEC[id]
  if (!spec) throw new Error(`没有这个音乐服务：${id}`)
  const cfg = loadConfig()
  const provider = cfg?.music?.providers?.[id] || {}
  const home = String(resolveLocal(id, 'home') || '').replace(/[\\/]+$/, '')
  const models = String(resolveLocal(id, 'models') || (home ? path.join(home, spec.models) : '')).replace(/[\\/]+$/, '')
  const exe = home ? path.join(home, ...spec.exe) : ''
  const libDir = home && spec.libDir.length ? path.join(home, ...spec.libDir) : ''
  return {
    id,
    spec,
    home,
    models,
    exe,
    libDir,
    port: Number(provider.port) || spec.port,
    baseUrl: String(provider.baseUrl || `http://127.0.0.1:${spec.port}`).replace(/\/+$/, ''),
    device: String(provider.device || (id === 'musicgen' ? 'CUDA0' : 'Vulkan0')),
    adapters: String(resolveLocal(id, 'adapters') || ''),
  }
}

/** 从权重目录里按前缀找文件，不写死 quant 名（用户换权重也能用）。 */
function findModel(dir, re) {
  if (!dir || !existsSync(dir)) return ''
  return readdirSync(dir).find((f) => re.test(f)) || ''
}

function relativeTo(home, p) {
  if (!home || !p) return ''
  const r = path.relative(home, p).split(path.sep).join('/')
  return r.startsWith('..') ? p.split(path.sep).join('/') : r
}

function argsOf(c) {
  const models = relativeTo(c.home, c.models)
  if (c.id === 'ace-step') {
    const args = ['--host', '127.0.0.1', '--port', String(c.port), '--models', models || 'models', '--max-batch', '1']
    const adapters = relativeTo(c.home, c.adapters)
    if (adapters) args.push('--adapters', adapters)
    if (c.device) args.push('--device', c.device)
    return args
  }
  if (c.id === 'yue2') {
    const model = findModel(c.models, /^YuE2-3B-.*\.gguf$/i)
    const vae = findModel(c.models, /^YuE2-Vae-.*\.gguf$/i)
    const args = ['--host', '127.0.0.1', '--port', String(c.port)]
    if (model) args.push('--model', `models/${model}`)
    else args.push('--model', 'models/YuE2-3B-Q8_0.gguf')
    if (vae) args.push('--vae', `models/${vae}`)
    else args.push('--vae', 'models/YuE2-Vae-F32.gguf')
    const trans = findModel(c.models, /^SheetSage2-.*\.gguf$/i)
    const tok = findModel(c.models, /tokenizer.*\.gguf$/i)
    if (trans) args.push('--transcriber', `models/${trans}`)
    if (tok) args.push('--tokenizer', `models/${tok}`)
    args.push('--max-batch', '1')
    if (c.device) args.push('--device', c.device)
    return args
  }
  const args = ['--port', String(c.port), '--models-dir', models || 'models']
  if (c.device) args.push('--device', c.device)
  return args
}

/** 真探 /health。三家形状不完全一样：ACE/YuE 是 ok，MusicGen 是 live。 */
export async function probe(c) {
  const cc = typeof c === 'string' ? conf(c) : c
  try {
    const r = await fetch(`${cc.baseUrl}/health`, { signal: AbortSignal.timeout(3500) })
    if (!r.ok) return { online: false, detail: `HTTP ${r.status}` }
    const j = await r.json()
    const online = cc.id === 'musicgen'
      ? (j?.status === 'live' || j?.status === 'ok')
      : (j?.status === 'ok' || j?.ok === true)
    return { online, detail: online ? `在线 · ${cc.baseUrl}` : '', json: j }
  } catch {
    return { online: false, detail: '' }
  }
}

export async function getStatus(id, baseUrl) {
  const c = conf(id)
  if (baseUrl) c.baseUrl = String(baseUrl).replace(/\/+$/, '')
  const p = await probe(c)
  let detail = p.detail
  if (!p.online) {
    if (!c.home) detail = '还没设置安装目录（设置 → 开发者 → 本地服务）'
    else if (!existsSync(c.home)) detail = `安装目录不存在：${c.home}`
    else if (!existsSync(c.exe)) detail = `找不到服务程序：${c.exe}`
    else detail = '服务没跑'
  }
  return { online: p.online, detail, baseUrl: c.baseUrl, home: c.home, exe: c.exe, port: c.port }
}

export async function start(id) {
  const c = conf(id)
  if (!c.home) throw new Error(`${id} 还没设置安装目录（设置 → 开发者 → 本地服务）`)
  if (!existsSync(c.home)) throw new Error(`安装目录不存在：${c.home}`)
  if (!existsSync(c.exe)) throw new Error(`找不到服务程序：${c.exe}`)
  const before = await probe(c)
  if (before.online) return { started: false, already: true, detail: `本来就在跑（${c.baseUrl}）` }

  const env = { ...process.env }
  if (c.libDir) env.PATH = `${c.libDir}${path.delimiter}${env.PATH || ''}`
  const child = spawn(c.exe, argsOf(c), {
    cwd: c.home,
    env,
    windowsHide: false,
    detached: true,
    stdio: 'ignore',
  })
  starting[id] = Date.now()
  child.on('error', () => { starting[id] = 0 })
  child.unref()
  return { started: true, pid: child.pid, detail: `已拉起（PID ${child.pid}）` }
}

export async function wait(id, timeoutMs = 180000) {
  const c = conf(id)
  const limit = Math.min(Math.max(Number(timeoutMs) || 180000, 5000), 600000)
  const t0 = Date.now()
  while (Date.now() - t0 < limit) {
    const p = await probe(c)
    if (p.online) { starting[id] = 0; return { online: true, waitedMs: Date.now() - t0 } }
    await sleep(1500)
  }
  starting[id] = 0
  throw new Error(`启动超时（等了 ${Math.round(limit / 1000)} 秒）；服务窗口里能看到加载进度`)
}

function run(file, args, timeout = 12000) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      resolve({ ok: !err, out: String(stdout || '') })
    })
  })
}

async function listenerPids(port) {
  if (process.platform !== 'win32') return []
  const r = await run('netstat', ['-ano'])
  const pids = new Set()
  for (const line of r.out.split(/\r?\n/)) {
    const t = line.trim()
    if (!t || t.startsWith('UDP') || !t.includes('LISTENING')) continue
    const cols = t.split(/\s+/)
    if (cols.length < 5 || !cols[1].endsWith(`:${port}`)) continue
    const pid = Number(cols[cols.length - 1])
    if (Number.isInteger(pid) && pid > 0) pids.add(pid)
  }
  return [...pids]
}

export async function stop(id) {
  const c = conf(id)
  starting[id] = 0
  const pids = await listenerPids(c.port)
  if (!pids.length) return { stopped: false, detail: '本来就没在跑' }
  for (const pid of pids) await run('taskkill', ['/PID', String(pid), '/T', '/F'])
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    if (!(await listenerPids(c.port)).length) return { stopped: true, pids, detail: '已停止' }
    await sleep(400)
  }
  throw new Error(`${c.port} 端口还被占着，有子进程没退`)
}

export function isStarting(id) {
  return Boolean(starting[id] && Date.now() - starting[id] < 10 * 60 * 1000)
}
