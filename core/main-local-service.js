/**
 * 本地模型进程的自动启停（2026-12-08 从 main.js 拆出来，外部审查报告「拆领域模块」）。
 *
 * 职责：出图 / 出视频 / 配音之前，把「设置里选中的那个本地模型」拉起来，跑完再关掉。
 *
 * 只有「有常驻进程要启停」的通道才动：云端通道直通，MOSS 是一次性命令行（跑完自己退），
 * 补帧超分 / 一键成片同理，都不在这里管。
 *
 * 关的规矩分两种：
 *   - 出图：只关「自己开的」（start 回 already:true 说明它本来就在跑，不碰）。
 *   - 出视频 / 配音：不管谁开的，用完都关 —— 用户 2026-11-09 的原话。
 *     ⚠️ 副作用：ComfyUI 正被拿去生图时，点一次「生成视频」会把它关掉。
 *
 * 设置里 localService.auto 关掉后，整套直通，完全按老流程走（要自己先开服务）。
 *
 * 批量是渲染层 for 循环逐镜调 IPC（shotImage / shotVideo / shotAudio），所以这里做
 * 引用计数 + 空闲延迟关：连着调的几镜共用一次启动，不会每镜都启停 20-40 秒。
 *
 * 拆出来的规矩：本模块不认识 BrowserWindow —— 进度怎么送到界面由调用方给一个
 * `notify({ phase, message })`，main.js 把它接到主窗口上。
 */
import * as store from './store.js'
import * as comfy from './comfyui.js'
import * as framepack from './framepack.js'
import * as gsv from './gpt-sovits.js'
import * as localTts from './local-tts.js'
import * as musicLocal from './music-local.js'
import { localServiceAuto, planLocalService } from './local-service-plan.js'

export const LOCAL_SERVICE_CHANNELS = {
  'flow:charImage': 'image',
  'flow:charShowcase': 'image',
  'flow:charShowcases': 'image',
  'flow:charDefaultFull': 'image',
  'flow:charFormFull': 'image',
  'flow:shotImage': 'image',
  'flow:shotVideo': 'video',
  'flow:shotAudio': 'audio',
  'music:generate': 'music',
  'flow:optimizeOne': 'image',
}

const SVC_IDLE_MS = 20000
let svcRefs = 0
/** 当前槽位里那个服务的停止函数；null = 没起。 */
let svcStop = null
/** 槽位里是哪个服务（'audio:indextts2' 这种）。换服务时必须先关旧的：8G 显存放不下两个。 */
let svcKey = ''
let svcTimer = null
let svcStarting = null

/**
 * 这个通道要不要自动启停本地模型 —— 判定在 core/local-service-plan.js（纯函数、可单测），
 * 这里只按结论挂上真正的 start/wait/stop。
 */
function localServiceOf(domain, cfg) {
  const plan = planLocalService(domain, cfg)
  if (!plan) return null

  if (plan.kind === 'music') {
    const pid = plan.providerId
    return {
      key: plan.key,
      label: plan.label,
      start: () => musicLocal.start(pid),
      wait: () => musicLocal.wait(pid, plan.waitMs),
      stop: () => musicLocal.stop(pid),
    }
  }

  if (plan.kind === 'comfyui' || plan.kind === 'comfyui-video') {
    return {
      key: plan.key,
      label: plan.label,
      start: () => comfy.startComfyUI(plan.launchPath),
      wait: () => comfy.waitOnline(plan.waitMs, plan.baseUrl),
      stop: () => comfy.stopComfyUI(plan.baseUrl),
    }
  }

  if (plan.kind === 'framepack') {
    return {
      key: plan.key,
      label: plan.label,
      start: () => framepack.startFramepack(),
      wait: () => framepack.waitFramepackOnline(plan.waitMs),
      stop: () => framepack.stopFramepack(),
    }
  }

  if (plan.kind === 'local-tts') {
    const pid = plan.providerId
    return {
      key: plan.key,
      label: plan.label,
      start: () => localTts.start(pid),
      wait: () => localTts.wait(pid, plan.waitMs),
      stop: () => localTts.stop(pid),
    }
  }

  if (plan.kind === 'gpt-sovits') {
    return {
      key: plan.key,
      label: plan.label,
      start: () => gsv.startGsv(),
      wait: () => gsv.waitGsvOnline(plan.waitMs),
      stop: () => gsv.stopGsv(),
    }
  }

  return null
}

/**
 * 只起一次：并发进来的调用共用同一个启动 promise，不会撞上
 * 各家 start 自己的「正在启动中」检查（那样第二次会抛错）。
 */
async function ensureLocalService(svc, say, stopEvenIfAlreadyRunning) {
  // 槽位里是另一个服务（比如刚出完图 ComfyUI 还开着）→ 先关掉，8G 显存放不下两个。
  if (svcStop && svcKey && svcKey !== svc.key) {
    const prev = svcStop
    svcStop = null
    svcKey = ''
    say('先关掉上一个本地模型…')
    try { await prev() } catch (e) { console.error('[local-service] stop prev failed', e) }
  }
  if (svcStop && svcKey === svc.key) return
  if (svcStarting) return svcStarting

  svcStarting = (async () => {
    try {
      const r = await svc.start()
      if (r?.already) {
        // 本来就在跑：出图不碰；出视频 / 配音按要求「不管谁开的，用完都关」。
        if (stopEvenIfAlreadyRunning) { svcStop = svc.stop; svcKey = svc.key }
        return
      }
      svcStop = svc.stop
      svcKey = svc.key
      say(`正在启动本地模型（${svc.label}）…`)
      await svc.wait()
    } finally {
      svcStarting = null
    }
  })()
  return svcStarting
}

/**
 * 包一层：这个通道要本地模型就先把它拉起来，跑完按引用计数延迟关。
 *
 * @param {string} domain 'image' | 'video' | 'audio'
 * @param {() => Promise<any>} fn 真正的活
 * @param {(p: { phase: string, message: string }) => void} notify 进度怎么送到界面
 */
export async function withLocalService(domain, fn, notify = () => {}) {
  const cfg = store.loadConfig()
  if (!localServiceAuto(cfg)) return fn()   // 开关关掉：完全按老流程
  const svc = localServiceOf(domain, cfg)
  if (!svc) return fn()                     // 云端 / 一次性命令行：直通

  const say = (message) => {
    try { notify({ phase: domain, message }) } catch { /* 界面没了 */ }
  }
  if (svcTimer) { clearTimeout(svcTimer); svcTimer = null }

  let acquired = false
  try {
    await ensureLocalService(svc, say, domain !== 'image')
    acquired = Boolean(svcStop)
    if (acquired) svcRefs++
    return await fn()
  } finally {
    if (acquired) {
      svcRefs--
      if (svcRefs === 0) {
        const stop = svcStop
        // 留一小段空闲窗口：批量循环里下一镜马上就到，别关了又重开。
        svcTimer = setTimeout(async () => {
          svcTimer = null
          if (svcRefs > 0) return
          svcStop = null
          svcKey = ''
          say('正在关掉本地模型…')
          try { await stop() } catch (e) { console.error('[local-service] stop failed', e) }
        }, SVC_IDLE_MS)
      }
    } else if (svcStop && svcRefs === 0) {
      // 启动本身失败（wait 超时等）：立刻关掉刚起的那个，别留着占显存。
      const stop = svcStop
      svcStop = null
      svcKey = ''
      try { await stop() } catch (e) { console.error('[local-service] stop failed', e) }
    }
  }
}
