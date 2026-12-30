/**
 * 剪辑工作台（中栏第三视图，2026-12-25）
 *
 * 三态显隐由 state.viewMode 单一真相控制（'assets' | 'board' | 'editor'，协调器在 renderer/view-mode.js）。
 * 所有写操作走 api.timelineDispatch → 主进程 TimelineService 命令总线（与剪辑师 Agent 是同一套命令、同一份
 * edit/<章节>.timeline.json）。界面上的每个按钮/快捷键/属性修改都对应一条真实命令，没有「开发中」占位。
 *
 * 结构：
 *   - 纯函数（可单测）：clipAt / videoClipAt / subtitleAt / rulerStepSec / snapUs
 *   - 状态渲染：paint() → 顶栏 + 时间线 + 素材 + 属性 + 预览/字幕 + 播放控制
 *   - 交互：选中/拖动/裁剪/分割/删除/缩放/播放/键盘（S 分割、Delete 删除、Ctrl+Z 撤销、空格播放、←/→ 逐帧）
 *   - Step 4：Agent 事件（操作胶囊 / 片段高亮 / 日志回退）接入
 */

// ------------------------------------------------------------------ 图标：统一用项目图标库 renderer/icons.js（2026-12-25 起不再自建一套）

import { ICONS, setIcon, setTip } from './icons.js'
import { createCutPanels } from './cut-panels.js'
import {
  samplePropsAt, cssTransformFromSample, cssFilterFor, cssMaskFor, transitionPreviewAt, clipBadges,
} from '../core/timeline/effects.js'

const FALLBACK_TEXT_STYLE = Object.freeze({
  size: 9, color: '#FFFFFF', bold: true, stroke: true, strokeColor: '#000000', bg: false, bgColor: '#000000', align: 'center',
})

/** 剪辑台四板块默认布局：素材栏宽 / 属性栏宽 / 预览区高度占比（可拖动，存 localStorage）。 */
const DEFAULT_LAYOUT = Object.freeze({ lib: 212, insp: 264, mid: 0.49 })
const LAYOUT_KEY = 'manju.cut.layout.v1'

// ------------------------------------------------------------------ 导出纯函数

/** 某条轨道上覆盖 us 的片段（区间 [start, end)；停用片段不参与预览/字幕）。 */
export function clipAt(track, us) {
  const t = Number(us) || 0
  for (const c of track?.clips || []) {
    if (c.disabled) continue
    const s = Number(c.targetStartUs) || 0
    const e = s + (Number(c.targetDurationUs) || 0)
    if (t >= s && t < e) return c
  }
  return null
}

/** 成片时间 us 处主视频轨（V1，找不到 V1 时取第一条可见 video 轨）的片段。隐藏的轨道不参与预览。 */
export function videoClipAt(doc, us) {
  const tracks = (doc?.tracks || []).filter((t) => t.type === 'video' && !t.hidden)
  const v1 = tracks.find((t) => t.id === 'V1') || tracks[0]
  return v1 ? clipAt(v1, us) : null
}

/** 成片时间 us 处命中的字幕片段（保留样式/变换/动效；隐藏轨与停用片段不算）。 */
export function subtitleClipAt(doc, us) {
  const t = Number(us) || 0
  for (const tr of doc?.tracks || []) {
    if (tr.type !== 'text' || tr.hidden) continue
    for (const c of tr.clips || []) {
      if (c.disabled) continue
      const s = Number(c.targetStartUs) || 0
      const e = s + (Number(c.targetDurationUs) || 0)
      if (t >= s && t < e) {
        const txt = String(c.text?.content || c.name || '').trim()
        if (txt) return c
      }
    }
  }
  return null
}

/** 成片时间 us 处应显示的字幕文本（T1/所有 text 轨，隐藏轨不算）。 */
export function subtitleAt(doc, us) {
  const c = subtitleClipAt(doc, us)
  return c ? String(c.text?.content || c.name || '').trim() : null
}

/** 标尺刻度步长（秒）：保证每格至少 64px，读起来是整秒。 */
export function rulerStepSec(pxPerSec) {
  const pps = Math.max(1, Number(pxPerSec) || 40)
  const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600]
  for (const s of steps) if (s * pps >= 64) return s
  return 600
}

/** 吸附：离最近目标 ≤ thresholdUs 时吸过去，否则原值。 */
export function snapUs(us, targets = [], thresholdUs = 0) {
  const u = Number(us) || 0
  let best = null
  let bestD = Infinity
  for (const tg of targets || []) {
    const d = Math.abs(Number(tg) - u)
    if (d <= thresholdUs && d < bestD) {
      best = Number(tg)
      bestD = d
    }
  }
  return best === null ? u : best
}

// ------------------------------------------------------------------ 内部小工具

function unwrap(r) {
  if (!r || typeof r !== 'object') throw new Error('主进程没回话')
  if (r.ok === false) throw new Error(r.error || '主进程拒绝了这次调用')
  return r.data !== undefined ? r.data : r
}

const clamp = (v, a, b) => Math.max(a, Math.min(b, v))

const fmtClock = (us) => {
  const ms = Math.max(0, Math.round((Number(us) || 0) / 1000))
  const m = Math.floor(ms / 60000)
  const s = Math.floor((ms % 60000) / 1000)
  const cs = Math.floor((ms % 1000) / 10)
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`
}

const docOf = () => (typeof document !== 'undefined' ? document : null)

/** 镜号短号：'EP01-S03' → 'S03'（海报刊左上角小角标）。 */
function shortShotNo(id) {
  const m = String(id || '').match(/S\d+/i)
  return m ? m[0].toUpperCase() : String(id || '').slice(-3)
}

function findClipById(doc, id) {
  for (const tr of doc?.tracks || []) {
    const c = (tr.clips || []).find((x) => x.id === id)
    if (c) return { track: tr, clip: c }
  }
  return null
}

function shotSecondsLocal(shot) {
  const d = Number(shot?.duration)
  if (Number.isFinite(d) && d > 0) return d
  const alt = Number(shot?.durations?.length ? shot.durations[0] : 0)
  return Number.isFinite(alt) && alt > 0 ? alt : 0
}

function currentVideoOfShot(shot) {
  const pick = (card) => {
    if (!card?.versions?.length) return ''
    const v = card.versions.find((x) => x.n === card.current) || card.versions.at(-1)
    return v?.file || ''
  }
  return pick(shot?.videoHq) || pick(shot?.video)
}

function currentAudioOfShot(shot) {
  const card = shot?.audio
  if (!card?.versions?.length) return ''
  const v = card.versions.find((x) => x.n === card.current) || card.versions.at(-1)
  return v?.file || ''
}

function subtitleTextOfShot(shot) {
  const t = String(shot?.subtitle || '').trim()
  if (t) return t
  return (shot?.lines ?? []).map((l) => l?.text).filter(Boolean).join(' ').trim()
}

// ------------------------------------------------------------------ 主挂载

export function mountCutStudio(ctx) {
  const { api, state, $, toast } = ctx

  const C = {
    key: '',
    loaded: false,
    loading: false,
    doc: null,
    revision: 0,
    canUndo: false,
    canRedo: false,
    undoEntries: [],
    wide: false,
    snap: true,
    agentBusy: false,
    saveAt: 0,
    selectedClipId: '',
    playheadUs: 0,
    pxPerSec: 40,
    playing: false,
    assetTab: 'shot',
    hits: new Map(), // clipId -> expireAt（Step 4 Agent 修改高亮）
    drag: null,
    _raf: 0,
    _lastTs: 0,
    // Step 4 · 剪辑师 Agent 可视化
    agentLog: [],
    agentLogOpen: false,
    pendingConfirm: null,
    _lastAgentBeforeRev: 0,
    waves: new Map(), // 音频 file -> number[] 波形峰值（0..1）
    wavesLoading: new Set(),
    frames: new Map(), // 视频 file -> 首帧 dataURL（没有分镜图时缩略图用）
    frameBusy: new Set(),
    frameFailed: new Set(),
    menu: null,
    _menuOff: null,
    // 第三轮 + 第四轮（照剪映实勘）：左栏分类 / 右栏多页签 / 预览缩放 / 内部剪贴板
    libCat: 'media',
    inspTabByKind: {},
    inspOpen: {},
    animSeg: 'in',
    animDurSec: 0.5,
    transDurSec: 0.4,
    newSubText: '',
    _inspSig: '',
    _inspForce: false,
    previewZoom: 1,
    clipboard: null,
    transClipId: '',
    // 时间线逐帧胶片条：`file@t` -> 帧 dataURL；队列/工作线程/视频解码器复用
    film: new Map(),
    filmBusy: new Set(),
    filmFailed: new Set(),
    filmQueue: [],
    filmWorkers: 0,
    filmVids: new Map(),
    layout: { ...DEFAULT_LAYOUT },
  }

  let onPainted = null // Step 4 注入（Agent 可视化刷新钩子）

  const chapterOf = () => {
    const p = state.project
    if (!p) return null
    const cid = state.chapterId || p.chapters?.[0]?.id || ''
    return (p.chapters || []).find((c) => c.id === cid) || null
  }
  const chapterIdOf = () => {
    const p = state.project
    if (!p) return ''
    return String(state.chapterId || p.chapters?.[0]?.id || '')
  }
  const keyOf = () => {
    const p = state.project
    if (!p) return ''
    const cid = chapterIdOf()
    return cid ? `${p.id}::${cid}` : ''
  }
  const clipCountOf = (doc) => {
    let n = 0
    for (const t of doc?.tracks || []) n += (t.clips || []).length
    return n
  }
  const totalUs = () => {
    let max = 0
    for (const t of C.doc?.tracks || []) {
      for (const c of t.clips || []) {
        const end = (Number(c.targetStartUs) || 0) + (Number(c.targetDurationUs) || 0)
        if (end > max) max = end
      }
    }
    return max
  }
  const mediaUrlOf = (rel) => {
    const r = String(rel || '')
    if (!r) return ''
    try {
      const abs = typeof ctx.absOf === 'function' ? ctx.absOf(r) : r
      return typeof api.mediaUrl === 'function' ? api.mediaUrl(abs) : ''
    } catch {
      return ''
    }
  }

  /** 把线性 SVG 图标装进各个纯图标按钮（用项目统一图标库 renderer/icons.js）。 */
  function injectIcons() {    const put = (sel, name) => { const n = $(sel); if (n) setIcon(n, name) }
    put('#cs-undo', 'undo')
    put('#cs-redo', 'redo')
    put('#cs-split', 'split')
    put('#cs-del', 'trash')
    put('#cs-snap', 'magnet')
    put('#cs-wide', 'wide')
    put('#cs-seed', 'refresh')
    put('#cs-btn-board', 'boardNodes')
    put('#cs-btn-back', 'back')
    put('#cs-prev-frame', 'framePrev')
    put('#cs-play', 'play')
    put('#cs-next-frame', 'frameNext')
    put('#cs-fit', 'fitView')
    put('#cs-zoom-in', 'zoomIn')
    put('#cs-zoom-out', 'zoomOut')
    put('#cs-zoom-fit', 'zoomFit')
    put('#cs-export', 'export')
  }

  /** 视频首帧抽帧（没有分镜图时当缩略图用）：异步抓一帧 → dataURL 缓存 → 重绘素材/时间线。 */
  function firstFrameUrlOf(file) {
    const f = String(file || '')
    if (!f) return ''
    if (C.frames.has(f)) return C.frames.get(f)
    if (!C.frameFailed.has(f) && !C.frameBusy.has(f)) queueFirstFrame(f)
    return ''
  }

  function queueFirstFrame(file) {
    const d = docOf()
    if (!d || typeof window === 'undefined') return
    let probe
    try { probe = d.createElement('video') } catch { return }
    // 假 DOM（测试桩）没有 canPlayType → 跳过抽帧，避免挂定时器
    if (!probe || typeof probe.canPlayType !== 'function') return
    if (typeof fetch !== 'function') return
    const url = mediaUrlOf(file)
    if (!url) return
    C.frameBusy.add(file)
    const v = d.createElement('video')
    v.muted = true
    v.preload = 'auto'
    let done = false
    let timer = 0
    const finish = (dataUrl) => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      try { v.removeAttribute('src'); v.load?.() } catch { /* ignore */ }
      C.frameBusy.delete(file)
      if (!dataUrl) { C.frameFailed.add(file); return }
      C.frames.set(file, dataUrl)
      try { renderTimeline(); renderAssets() } catch { /* ignore */ }
    }
    const grab = () => {
      try {
        const vw = Number(v.videoWidth) || 0
        const vh = Number(v.videoHeight) || 0
        if (!vw || !vh) { finish(''); return }
        // 9:16 竖版海报（cover 裁切居中），和素材卡 aspect-ratio 9/16 对齐
        const cw = 144
        const ch = 256
        const cv = d.createElement('canvas')
        cv.width = cw
        cv.height = ch
        const g = cv.getContext('2d')
        const sc = Math.max(cw / vw, ch / vh)
        const sw = cw / sc
        const sh = ch / sc
        g.drawImage(v, (vw - sw) / 2, (vh - sh) / 2, sw, sh, 0, 0, cw, ch)
        finish(cv.toDataURL('image/jpeg', 0.72))
      } catch { finish('') }
    }
    timer = setTimeout(() => finish(''), 6000)
    v.addEventListener('loadeddata', () => {
      try {
        const dur = Number(v.duration) || 0
        const t = Math.min(0.12, dur > 0.5 ? Math.max(0.04, dur / 4) : 0)
        if (t > 0.01) v.currentTime = t
        else grab()
      } catch { grab() }
    }, { once: true })
    v.addEventListener('seeked', grab, { once: true })
    v.addEventListener('error', () => finish(''), { once: true })
    try { v.src = url; v.load?.() } catch { finish('') }
  }

  /** 分镜缩略图：优先 shot.image（与画布 board.js 同一读法）；没有分镜图就用视频首帧。 */
  function thumbUrlOfShot(shotId) {
    if (!shotId) return ''
    const s = (state.project?.shots || []).find((x) => String(x.id) === String(shotId))
    if (!s) return ''
    try {
      const rel = typeof ctx.curFileOf === 'function' ? ctx.curFileOf(s.image) : typeof s.image === 'string' ? s.image : ''
      const img = mediaUrlOf(rel)
      if (img) return img
    } catch { /* ignore */ }
    const vf = currentVideoOfShot(s)
    return vf ? firstFrameUrlOf(vf) : ''
  }

  // ------------------------------------------------------------------ 时间线逐帧胶片条（剪映同款）

  /** 给一个片段算出每格要取哪一帧（源时间），缓存命中直接给图。 */
  function filmFramesFor(clip, widthPx) {
    const width = Math.max(8, Number(widthPx) || 0)
    const count = clamp(Math.round(width / 40), 3, 36)
    const file = String(clip.material?.file || '')
    if (clip.kind === 'image') {
      const img = thumbUrlOfShot(clip.material?.shotId) || (file ? mediaUrlOf(file) : '')
      return img ? Array.from({ length: count }, () => ({ t: 0, key: `${file}@0.0`, url: img })) : []
    }
    const durUs = Number(clip.targetDurationUs) || 0
    if (!file || !durUs) return []
    const speed = Number(clip.speed) || 1
    const srcIn = (Number(clip.sourceInUs) || 0) / 1e6
    const durSec = durUs / 1e6
    const out = []
    for (let i = 0; i < count; i++) {
      const offset = ((i + 0.5) / count) * durSec
      const t = Math.max(0, Math.round((srcIn + offset * speed) * 5) / 5)
      const key = `${file}@${t.toFixed(1)}`
      out.push({ t, key, url: C.film.get(key) || '' })
    }
    return out
  }

  /** 每个文件复用一个隐藏 <video>，只加载/解码一次。 */
  function filmVideoFor(file) {
    const f = String(file || '')
    if (!f) return Promise.resolve(null)
    if (C.filmVids.has(f)) return C.filmVids.get(f).ready
    const d = docOf()
    const url = mediaUrlOf(f)
    if (!d || !url) return Promise.resolve(null)
    let v
    try { v = d.createElement('video') } catch { return Promise.resolve(null) }
    if (!v || typeof v.addEventListener !== 'function') return Promise.resolve(null)
    v.muted = true
    v.preload = 'auto'
    const rec = { v, ready: null }
    rec.ready = new Promise((resolve) => {
      let done = false
      let timer = 0
      const finish = (ok) => {
        if (done) return
        done = true
        if (timer) clearTimeout(timer)
        try { v.removeEventListener('loadeddata', onLoad) } catch { /* ignore */ }
        try { v.removeEventListener('error', onErr) } catch { /* ignore */ }
        resolve(ok ? v : null)
      }
      const onLoad = () => finish(true)
      const onErr = () => finish(false)
      timer = setTimeout(() => finish(false), 8000)
      try {
        v.addEventListener('loadeddata', onLoad, { once: true })
        v.addEventListener('error', onErr, { once: true })
        v.src = url
        v.load?.()
      } catch { finish(false) }
    })
    C.filmVids.set(f, rec)
    // 只留最近 6 个解码器，避免一整个章节的素材把内存吃满
    if (C.filmVids.size > 6) {
      const oldest = C.filmVids.keys().next().value
      if (oldest && oldest !== f) {
        const old = C.filmVids.get(oldest)
        try { old?.v?.removeAttribute?.('src'); old?.v?.load?.() } catch { /* ignore */ }
        C.filmVids.delete(oldest)
      }
    }
    return rec.ready
  }

  function enqueueFilm(file, t) {
    const f = String(file || '')
    if (!f) return
    const tv = Math.max(0, Math.round(Number(t) * 5) / 5)
    const key = `${f}@${tv.toFixed(1)}`
    if (C.film.has(key) || C.filmBusy.has(key) || C.filmFailed.has(f)) return
    const d = docOf()
    if (!d) return
    let probe
    try { probe = d.createElement('video') } catch { return }
    // 假 DOM / 不支持解码的环境：只留占位，不挂定时器
    if (!probe || typeof probe.canPlayType !== 'function') return
    const can = String(probe.canPlayType('video/mp4') || probe.canPlayType('video/webm') || '').trim()
    if (!can) return
    if (C.filmQueue.length >= 260) return
    C.filmBusy.add(key)
    C.filmQueue.push({ file: f, t: tv, key })
    pumpFilm()
  }

  function pumpFilm() {
    const MAXW = 2
    while (C.filmWorkers < MAXW && C.filmQueue.length) {
      const job = C.filmQueue.shift()
      C.filmWorkers += 1
      extractFilmFrame(job)
        .catch(() => { C.filmBusy.delete(job.key) })
        .finally(() => { C.filmWorkers -= 1; pumpFilm() })
    }
  }

  async function extractFilmFrame(job) {
    const v = await filmVideoFor(job.file)
    if (!v) { C.filmBusy.delete(job.key); C.filmFailed.add(job.file); return }
    const ok = await seekFilm(v, job.t)
    if (!ok) { C.filmBusy.delete(job.key); return }
    const url = drawFilmFrame(v)
    C.filmBusy.delete(job.key)
    if (!url) return
    if (C.film.size > 600) {
      const first = C.film.keys().next().value
      if (first) C.film.delete(first)
    }
    C.film.set(job.key, url)
    applyFilmFrameToDom(job.file, job.t, url)
  }

  function seekFilm(v, t) {
    return new Promise((resolve) => {
      let done = false
      let timer = 0
      const finish = (ok) => {
        if (done) return
        done = true
        if (timer) clearTimeout(timer)
        try { v.removeEventListener('seeked', onSeek) } catch { /* ignore */ }
        resolve(ok)
      }
      const onSeek = () => finish(true)
      timer = setTimeout(() => finish(false), 5000)
      try {
        v.addEventListener('seeked', onSeek, { once: true })
        v.currentTime = Math.max(0, Number(t) || 0)
      } catch { finish(false) }
    })
  }

  function drawFilmFrame(v) {
    const d = docOf()
    try {
      const vw = Number(v.videoWidth) || 0
      const vh = Number(v.videoHeight) || 0
      if (!vw || !vh) return ''
      const cw = 96
      const ch = 170
      const cv = d.createElement('canvas')
      cv.width = cw
      cv.height = ch
      const g = cv.getContext('2d')
      if (!g) return ''
      const sc = Math.max(cw / vw, ch / vh)
      const sw = cw / sc
      const sh = ch / sc
      g.drawImage(v, (vw - sw) / 2, (vh - sh) / 2, sw, sh, 0, 0, cw, ch)
      return cv.toDataURL('image/jpeg', 0.6)
    } catch { return '' }
  }

  function applyFilmFrameToDom(file, t, url) {
    const lanes = $('#cs-lanes')
    if (!lanes || typeof lanes.querySelectorAll !== 'function' || !url) return
    const f = String(file || '')
    const ts = Number(t).toFixed(1)
    let nodes = []
    try { nodes = lanes.querySelectorAll('.cs-clip-frame') } catch { return }
    for (const el of nodes) {
      try {
        if (String(el.dataset?.file || '') === f && String(el.dataset?.t || '') === ts && !el.style.backgroundImage) {
          el.style.backgroundImage = `url("${url}")`
        }
      } catch { /* ignore */ }
    }
  }

  /** 画音频波形（canvas 柱条）；没解出峰值先画中线。 */
  function paintWave(canvas, file) {
    const dpr = (typeof window !== 'undefined' && Number(window.devicePixelRatio)) || 1
    const w = Math.max(20, Math.floor(Number(canvas.dataset.px) || 80))
    const h = 26
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr)
      canvas.height = Math.round(h * dpr)
    }
    const ctx2 = canvas.getContext?.('2d')
    if (!ctx2) return
    ctx2.save()
    ctx2.scale(dpr, dpr)
    ctx2.clearRect(0, 0, w, h)
    let color = '#888'
    try { color = getComputedStyle(canvas).color || color } catch { /* ignore */ }
    ctx2.fillStyle = color
    const peaks = C.waves.get(file)
    if (!peaks || !peaks.length) {
      ctx2.fillRect(0, h / 2 - 1, w, 2)
      ctx2.restore()
      return
    }
    const n = peaks.length
    const step = w / n
    const bw = Math.max(1, step * 0.62)
    for (let i = 0; i < n; i++) {
      const v = clamp(Number(peaks[i]) || 0.05, 0.06, 1)
      const bh = Math.max(2, v * (h - 3))
      ctx2.fillRect(i * step + (step - bw) / 2, (h - bh) / 2, bw, bh)
    }
    ctx2.restore()
  }

  /** 解音频拿真实波形峰值（本地文件、不花钱；失败静默退回中线）。 */
  function loadWave(file) {
    if (!file || C.waves.has(file) || C.wavesLoading.has(file)) return
    const AC = typeof window !== 'undefined' ? (window.AudioContext || window.webkitAudioContext) : null
    if (!AC || typeof fetch !== 'function') return
    C.wavesLoading.add(file)
    ;(async () => {
      try {
        const url = mediaUrlOf(file)
        if (!url) return
        const res = await fetch(url)
        if (!res.ok) return
        const buf = await res.arrayBuffer()
        if (!C._decodeCtx) C._decodeCtx = new AC()
        const audio = await C._decodeCtx.decodeAudioData(buf)
        const ch = audio.getChannelData(0)
        const buckets = 180
        const peaks = []
        for (let b = 0; b < buckets; b++) {
          const start = Math.floor((b * ch.length) / buckets)
          const end = Math.max(start + 1, Math.floor(((b + 1) * ch.length) / buckets))
          let peak = 0
          for (let i = start; i < end; i += 4) { const a = Math.abs(ch[i]); if (a > peak) peak = a }
          peaks.push(clamp(peak, 0.04, 1))
        }
        C.waves.set(file, peaks)
      } catch { /* 没声轨/解码失败：保留中线，不报错 */ } finally {
        C.wavesLoading.delete(file)
        renderTimeline()
      }
    })().catch(() => { C.wavesLoading.delete(file) })
  }

  // ------------------------------------------------------------------ 剪映式左栏/右栏面板（cut-panels.js）

  const panels = createCutPanels({
    api,
    state,
    $,
    toast,
    C,
    dispatchCmd,
    confirmBox: (o) => (typeof ctx.confirm === 'function' ? Promise.resolve(ctx.confirm(o)).catch(() => false) : Promise.resolve(true)),
    currentVideoOfShot,
    currentAudioOfShot,
    subtitleTextOfShot,
    shotSecondsOfShot: shotSecondsLocal,
    shortShotNo,
    thumbUrlOfShot,
    openAssetMenu,
    renderInspectorForce: () => panels.renderInspectorForce(),
    totalUs,
    clipCountOf,
  })

  // ------------------------------------------------------------------ 四板块拖动布局（剪映式分隔条）

  const clampLayout = (v) => ({
    lib: clamp(Math.round(Number(v?.lib) || DEFAULT_LAYOUT.lib), 150, 380),
    insp: clamp(Math.round(Number(v?.insp) || DEFAULT_LAYOUT.insp), 220, 460),
    mid: clamp(Number(v?.mid) || DEFAULT_LAYOUT.mid, 0.28, 0.72),
  })

  function loadLayout() {
    try {
      const raw = (typeof window !== 'undefined' && window.localStorage) ? window.localStorage.getItem(LAYOUT_KEY) : ''
      if (raw) return clampLayout(JSON.parse(raw))
    } catch { /* ignore */ }
    return { ...DEFAULT_LAYOUT }
  }

  function applyLayout() {
    const pane = $('#cut-studio')
    if (!pane) return
    C.layout = clampLayout(C.layout || DEFAULT_LAYOUT)
    const set = (k, v) => {
      try {
        if (typeof pane.style.setProperty === 'function') pane.style.setProperty(k, v)
        else pane.style[k] = v
      } catch { pane.style[k] = v }
    }
    set('--cs-lib-w', `${C.layout.lib}px`)
    set('--cs-insp-w', `${C.layout.insp}px`)
    set('--cs-mid-h', `${(C.layout.mid * 100).toFixed(2)}%`)
  }

  function saveLayout() {
    try {
      if (typeof window !== 'undefined' && window.localStorage) window.localStorage.setItem(LAYOUT_KEY, JSON.stringify(C.layout))
    } catch { /* ignore */ }
  }

  function setLayout(patch = {}) {
    C.layout = clampLayout({ ...(C.layout || DEFAULT_LAYOUT), ...patch })
    applyLayout()
    saveLayout()
    return { ...C.layout }
  }

  function startPaneDrag(ev, kind, el) {
    if (!ev) return
    try { ev.preventDefault?.(); ev.stopPropagation?.() } catch { /* ignore */ }
    const pane = $('#cut-studio')
    if (!pane) return
    let rect = { width: 1000, height: 700 }
    try { rect = pane.getBoundingClientRect() } catch { /* ignore */ }
    const W = Math.max(420, Number(rect.width) || 1000)
    const H = Math.max(360, Number(rect.height) || 700)
    const x0 = Number(ev.clientX) || 0
    const y0 = Number(ev.clientY) || 0
    const start = { ...(C.layout || DEFAULT_LAYOUT) }
    el.classList?.add('drag')
    pane.classList?.add('cs-resizing')
    pane.classList?.add(kind === 'mid' ? 'cs-resize-row' : 'cs-resize-col')
    const onMove = (e2) => {
      const dx = (Number(e2.clientX) || x0) - x0
      const dy = (Number(e2.clientY) || y0) - y0
      if (kind === 'lib') {
        const maxLib = Math.max(170, Math.min(380, W - (Number(C.layout.insp) || DEFAULT_LAYOUT.insp) - 300))
        C.layout.lib = clamp(Math.round(start.lib + dx), 150, maxLib)
      } else if (kind === 'insp') {
        const maxInsp = Math.max(240, Math.min(460, W - (Number(C.layout.lib) || DEFAULT_LAYOUT.lib) - 300))
        C.layout.insp = clamp(Math.round(start.insp - dx), 220, maxInsp)
      } else {
        C.layout.mid = clamp(start.mid + dy / H, 0.28, 0.72)
      }
      applyLayout()
    }
    const onUp = () => {
      try {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
      } catch { /* ignore */ }
      el.classList?.remove('drag')
      pane.classList?.remove('cs-resizing')
      pane.classList?.remove('cs-resize-row')
      pane.classList?.remove('cs-resize-col')
      saveLayout()
    }
    try {
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    } catch { /* ignore */ }
  }

  function bindSplitters() {
    const pairs = [['#cs-split-lib', 'lib'], ['#cs-split-insp', 'insp'], ['#cs-split-mid', 'mid']]
    for (const [sel, kind] of pairs) {
      const el = $(sel)
      if (!el?.addEventListener) continue
      el.addEventListener('pointerdown', (ev) => startPaneDrag(ev, kind, el))
      el.addEventListener('dblclick', () => {
        if (kind === 'lib') C.layout.lib = DEFAULT_LAYOUT.lib
        else if (kind === 'insp') C.layout.insp = DEFAULT_LAYOUT.insp
        else C.layout.mid = DEFAULT_LAYOUT.mid
        applyLayout()
        saveLayout()
        toast('这个板块的大小已复位', 'info')
      })
    }
  }

  // ------------------------------------------------------------------ 显隐

  function applyMode() {
    const ed = (state.viewMode || 'assets') === 'editor'
    const pane = $('#cut-studio')
    if (pane) pane.hidden = !ed
    // 窄屏媒体查询默认把属性栏推出屏幕外；进剪辑台就挂 insp-open 保证属性栏可达
    if (pane) pane.classList.toggle('insp-open', ed)
    if (ed) {
      for (const sel of ['#cards', '#tabs', '#tab-toolbar']) {
        const n = $(sel)
        if (n) n.hidden = true
      }
    }
    const btn = $('#btn-cut-studio')
    if (btn) btn.classList.toggle('on', ed)
    if (!ed) {
      try { $('#app')?.classList.remove('cs-wide') } catch { /* ignore */ }
      C.wide = false
    }
  }

  // ------------------------------------------------------------------ 状态渲染

  function paint() {
    const ch = chapterOf()
    const proj = $('#cs-proj')
    if (proj) {
      if (!state.project) proj.textContent = '—'
      else if (!ch) proj.textContent = `${state.project.title || '当前项目'} · 未选章节`
      else proj.textContent = `${ch.name || ch.id}${C.doc ? ` · ${clipCountOf(C.doc)} 个片段` : ' · 还没铺轨'}`
    }
    const save = $('#cs-save')
    if (save) {
      save.textContent = C.loading ? '读取中…' : C.doc ? '已保存' : '还没铺轨'
      save.dataset.state = C.doc ? 'saved' : 'empty'
    }
    const empty = $('#cs-empty')
    if (empty) empty.hidden = Boolean(C.doc)
    const sub = $('#cs-empty-sub')
    if (sub) {
      sub.textContent = !state.project || !chapterIdOf()
        ? '先在左侧打开一个项目并选好章节。'
        : '把这一章已经出好的镜头按分镜顺序铺进时间线，配音和台词一起带上。'
    }
    const autofill = $('#cs-autofill')
    if (autofill) autofill.disabled = !state.project || !chapterIdOf()
    const undoBtn = $('#cs-undo')
    const redoBtn = $('#cs-redo')
    if (undoBtn) {
      undoBtn.disabled = !C.canUndo
      const last = C.undoEntries?.[0]?.summary ? `：${String(C.undoEntries[0].summary).slice(0, 18)}` : ''
      undoBtn.dataset.tip = C.canUndo ? `撤销${last} (Ctrl+Z)` : '撤销 (Ctrl+Z)'
    }
    if (redoBtn) redoBtn.disabled = !C.canRedo
    const seedBtn = $('#cs-seed')
    if (seedBtn) seedBtn.disabled = !state.project
    renderWorkspace()
  }

  function renderWorkspace() {
    if (!docOf()) {
      try { onPainted?.() } catch { /* ignore */ }
      return
    }
    try { renderTimeline() } catch { /* 单个区域失败不拖垮其它区域 */ }
    try { renderAssets() } catch { /* ignore */ }
    try { renderInspector() } catch { /* ignore */ }
    try { updateTransport() } catch { /* ignore */ }
    try { updateSubtitle() } catch { /* ignore */ }
    try { syncPreview(false) } catch { /* ignore */ }
    try { onPainted?.() } catch { /* ignore */ }
  }

  function applyServerState(data, key) {
    C.key = key
    C.loaded = true
    C.doc = data?.doc || null
    C.revision = Number(data?.revision) || 0
    C.canUndo = Boolean(data?.canUndo)
    C.canRedo = Boolean(data?.canRedo)
    C.undoEntries = Array.isArray(data?.undoEntries) ? data.undoEntries : []
    C._inspForce = true
    paint()
  }

  async function loadForCurrent() {
    const p = state.project
    const cid = chapterIdOf()
    C.transClipId = ''
    if (!p || !cid) {
      C.loaded = false
      C.key = ''
      C.doc = null
      C.revision = 0
      C.canUndo = false
      C.canRedo = false
      C.selectedClipId = ''
      C.playheadUs = 0
      paint()
      return
    }
    const k = `${p.id}::${cid}`
    C.loading = true
    paint()
    try {
      const data = unwrap(await api.timelineRead(p.id, cid))
      applyServerState(data, k)
    } catch (e) {
      C.loaded = false
      C.doc = null
      toast(`读剪辑时间线失败：${e?.message || e}`, 'error')
    } finally {
      C.loading = false
      paint()
    }
  }

  // ------------------------------------------------------------------ 打开 / 隐藏 / 同步

  async function open() {
    const p = state.project
    const cid = chapterIdOf()
    if (!p || !cid) {
      C.loaded = false
      C.key = ''
      C.doc = null
      paint()
      return
    }
    if (C.loaded && C.key === `${p.id}::${cid}`) {
      paint()
      syncPreview(true)
      return
    }
    await loadForCurrent()
  }

  function hide() {
    C.playing = false
    stopClock()
    closeMenu()
    hideSnapline()
    try { const er = $('#cs-export-result'); if (er) er.hidden = true } catch { /* ignore */ }
    try { $('#cs-video')?.pause() } catch { /* 预览还没建 */ }
    try { $('#app')?.classList.remove('cs-wide') } catch { /* ignore */ }
    C.wide = false
  }

  function sync() {
    if ((state.viewMode || 'assets') !== 'editor') return
    const k = keyOf()
    if (!k) {
      if (C.loaded || C.doc) {
        C.loaded = false
        C.key = ''
        C.doc = null
        C.selectedClipId = ''
        C.playheadUs = 0
        paint()
      }
      return
    }
    if (C.key !== k) {
      C.loaded = false
      C.selectedClipId = ''
      C.playheadUs = 0
      loadForCurrent().catch(() => {})
    } else {
      paint()
    }
  }

  // ------------------------------------------------------------------ 写命令

  async function dispatchCmd(command, args = {}, opts = {}) {
    const p = state.project
    const cid = chapterIdOf()
    if (!p || !cid) return { ok: false }
    if (!C.doc && command !== 'project.save') {
      toast('还没有时间线：先点「一键生成剪辑草稿」', 'warn')
      return { ok: false }
    }
    if (C.agentBusy && !opts.fromAgent && command !== 'history.undo' && command !== 'history.redo') {
      toast('剪辑师正在改时间线，等它这一步完再动', 'warn')
      return { ok: false }
    }
    const req = {
      command,
      args,
      requestId: `ui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      baseRevision: C.revision,
    }
    try {
      const data = unwrap(await api.timelineDispatch(p.id, cid, req))
      if (data && data.ok === false) {
        toast(data.error || '操作没成', 'warn')
        if (data.code === 'REVISION_CONFLICT' && data.doc) {
          C.doc = data.doc
          C.revision = Number(data.revision) || C.revision
          paint()
        }
        return data
      }
      applyServerState(data, `${p.id}::${cid}`)
      C.saveAt = Date.now()
      return data || { ok: true }
    } catch (e) {
      toast(`操作失败：${e?.message || e}`, 'error')
      return { ok: false, error: String(e?.message || e) }
    }
  }

  async function doSeed(overwrite) {
    const p = state.project
    const cid = chapterIdOf()
    if (!p || !cid) {
      toast('先打开一个项目并选好章节', 'warn')
      return
    }
    let force = false
    if (overwrite && C.doc) {
      let yes = true
      if (typeof ctx.confirm === 'function') {
        try {
          yes = await ctx.confirm({
            title: '重新铺轨？',
            desc: '当前时间线会被按「镜头 / 配音 / 字幕」重新生成。旧版本会留在撤销栈里，可以撤销一次回来。',
            okText: '重新铺轨',
            cancelText: '取消',
            danger: true,
          })
        } catch { yes = false }
      }
      if (!yes) return
      force = true
    }
    try {
      const data = unwrap(await api.timelineSeed(p.id, cid, { overwrite: force }))
      if (data && data.ok === false) throw new Error(data.error || '铺轨失败')
      C.selectedClipId = ''
      C.playheadUs = 0
      applyServerState(data, `${p.id}::${cid}`)
      toast(data.summary || '已生成剪辑草稿', data.seeded === false ? 'info' : 'ok')
    } catch (e) {
      toast(`生成剪辑草稿失败：${e?.message || e}`, 'error')
    }
  }

  /** 广播（主进程 TimelineService.onChange）：用户别处或剪辑师 Agent 改了时间线时推送。 */
  function onRemoteChange(ev) {
    if (!ev || typeof ev !== 'object') return
    const p = state.project
    if (!p || ev.projectId !== p.id || ev.chapterId !== chapterIdOf()) return
    if (!C.loaded) return
    const next = Number(ev.revision) || 0
    if (next && C.revision && next < C.revision) return
    const prevRev = C.revision
    if (ev.timeline) C.doc = ev.timeline
    C.revision = next || C.revision
    if (ev.command !== 'history.undo') C.canRedo = false
    C.canUndo = Boolean(ev.actor || C.canUndo)
    C.saveAt = Date.now()
    for (const id of ev.changedClipIds || []) {
      if (id) C.hits.set(String(id), Date.now() + 1600)
    }
    C._inspForce = true
    if (ev.actor === 'agent') {
      // 记下「这一步之前」的版本，操作日志里的「↩ 回退」用 history.undo 数回去
      if (ev.command !== 'history.undo' && prevRev) C._lastAgentBeforeRev = prevRev
      // 跟随 Agent：播放头跳到第一个被改片段的起点（不自动播放；正在播或用户关了跟随就不抢）
      if (!C.playing) {
        const follow = $('#cs-follow')
        if (follow && follow.checked) {
          const firstId = (ev.changedClipIds || [])[0]
          const hit = firstId ? findClipById(C.doc, firstId) : null
          if (hit) C.playheadUs = Number(hit.clip.targetStartUs) || 0
        }
      }
    }
    paint()
  }

  // ------------------------------------------------------------------ 剪辑师 Agent 可视化（Step 4）

  const AGENT_TOOL_TEXT = {
    timeline_read: '看时间线',
    timeline_seed: '按分镜铺轨',
    timeline_clip_add: '加片段',
    timeline_clip_remove: '删除片段',
    timeline_clip_move: '移动片段',
    timeline_clip_split: '分割片段',
    timeline_clip_trim: '修剪片段',
    timeline_clip_speed: '变速',
    timeline_clip_volume: '调音量',
    timeline_subtitle_add: '加字幕',
    timeline_subtitle_set: '改字幕',
    timeline_track_add: '加轨道',
    timeline_track_remove: '删轨道',
    timeline_track_update: '改轨道设置',
    timeline_track_clear: '清空轨道',
    timeline_clip_style: '改片段样式',
    timeline_transition: '加转场',
    timeline_export_draft: '导出剪映草稿',
    timeline_undo: '撤销',
    timeline_redo: '重做',
    render_film: '导出剪映草稿',
    preview_film: '预演草稿',
    read_draft: '读草稿',
    relink_draft: '重链素材',
    review_film: '审片',
    write_edl: '写决定书',
    preview_edl: '算时长',
    auto_trim_by_voice: '按配音掐节奏',
    set_shot_duration: '改镜长',
  }

  function agentToolText(tool, args) {
    const name = String(tool || '')
    const base = AGENT_TOOL_TEXT[name] || name || '操作'
    const icon = /split|trim|remove|delete/.test(name) ? '✂ ' : /subtitle/.test(name) ? 'T ' : /seed/.test(name) ? '✦ ' : /render|film|draft|review/.test(name) ? '▶ ' : '✎ '
    let extra = ''
    if (args && typeof args === 'object') {
      if (args.clipId) extra = ` · ${String(args.clipId).slice(0, 18)}`
      else if (args.text) extra = ` · 「${String(args.text).slice(0, 14)}」`
      else if (args.shotId) extra = ` · ${args.shotId}`
    }
    return `${icon}剪辑师：${base}${extra}`
  }

  function paintAgentBar() {
    const box = $('#cs-agent')
    if (!box) return
    try { box.classList.toggle('busy', Boolean(C.agentBusy)) } catch { /* ignore */ }
    try { box.classList.toggle('warn', Boolean(C.pendingConfirm)) } catch { /* ignore */ }
  }

  function showConfirmButtons(show) {
    const a = $('#cs-agent-approve')
    const sk = $('#cs-agent-skip')
    if (a) a.hidden = !show
    if (sk) sk.hidden = !show
  }

  async function rewindBefore(beforeRev) {
    const target = Number(beforeRev) || 0
    let guard = 0
    while (C.revision > target && guard < 30) {
      guard += 1
      const r = await dispatchCmd('history.undo', {})
      if (!r || r.ok === false) break
    }
  }

  function renderAgentLog() {
    const d = docOf()
    const log = $('#cs-agent-log')
    if (!d || !log) return
    log.innerHTML = ''
    const rows = [...C.agentLog].reverse()
    if (!rows.length) {
      const e = d.createElement('div')
      e.className = 'cs-insp-hint'
      e.textContent = '剪辑师还没动过时间线。'
      log.appendChild(e)
      return
    }
    for (const item of rows) {
      const row = d.createElement('div')
      row.className = 'cs-log-row'
      const tx = d.createElement('span')
      tx.className = 'cs-log-text'
      tx.textContent = item.text || ''
      row.appendChild(tx)
      const before = Number(item.beforeRevision) || 0
      if (before && C.revision > before) {
        const btn = d.createElement('button')
        btn.className = 'cs-log-btn cs-log-undo'
        btn.title = '回到这一步之前（逐步撤销）'
        btn.textContent = '↩ 回退'
        btn.onclick = () => { rewindBefore(before).catch(() => {}) }
        row.appendChild(btn)
      }
      log.appendChild(row)
    }
  }

  /** 剪辑师 Agent 事件（main.js emitEditor → agent:event，带 who:'editor' 与 projectId）。 */
  function onAgentEvent(ev) {
    if (!ev || ev.who !== 'editor') return
    const p = state.project
    if (!p) return
    if (ev.projectId && String(ev.projectId) !== String(p.id)) return
    const type = String(ev.type || '')
    const box = $('#cs-agent')
    if (box) box.hidden = false
    const now = $('#cs-agent-now')

    if (type === 'thinking') {
      C.agentBusy = true
      if (now) now.textContent = '剪辑师想想下一步…'
      paintAgentBar()
      return
    }
    if (type === 'tool-pick') {
      C.agentBusy = true
      C.pendingConfirm = null
      showConfirmButtons(false)
      if (now) now.textContent = agentToolText(ev.tool, ev.args)
      paintAgentBar()
      return
    }
    if (type === 'progress') {
      if (ev.message && now && C.agentBusy) now.textContent = `剪辑师：${String(ev.message).slice(0, 40)}`
      return
    }
    if (type === 'tool-done') {
      const sm = String(ev.summary || '').replace(/\s+/g, ' ').slice(0, 60)
      if (now) now.textContent = ev.ok === false ? `✗ ${sm || '这一步没成'}` : `✔ ${sm || '完成'}`
      C.agentLog.push({
        at: Date.now(),
        tool: ev.tool || '',
        text: `${ev.ok === false ? '✗' : '✔'} ${sm}`,
        beforeRevision: C._lastAgentBeforeRev || C.revision,
      })
      if (C.agentLog.length > 20) C.agentLog.shift()
      renderAgentLog()
      return
    }
    if (type === 'need-confirm') {
      C.agentBusy = false
      C.pendingConfirm = ev.pending || { label: '这一步' }
      const label = String(C.pendingConfirm.label || C.pendingConfirm.tool || '这一步')
      if (now) now.textContent = `等你点头：${label}`
      showConfirmButtons(true)
      paintAgentBar()
      return
    }
    if (type === 'reply') {
      C.agentBusy = false
      if (now) now.textContent = `剪辑师：${String(ev.text || '').replace(/\s+/g, ' ').slice(0, 60)}`
      paintAgentBar()
      return
    }
    if (type === 'error') {
      C.agentBusy = false
      if (now) now.textContent = `出错了：${String(ev.message || '').replace(/\s+/g, ' ').slice(0, 50)}`
      paintAgentBar()
      return
    }
    if (type === 'idle' || type === 'aborted') {
      C.agentBusy = false
      if (now) now.textContent = '剪辑师待命'
      paintAgentBar()
      return
    }
  }

  // ------------------------------------------------------------------ 时间线渲染

  function clipBorderClass(track, clip) {
    if (clip.kind === 'text') return 'cs-clip-text'
    if (clip.kind === 'audio') return 'cs-clip-audio'
    return track.id === 'V1' ? 'cs-clip-video' : 'cs-clip-overlay'
  }

  function snapTargets(excludeId) {
    const out = [0, C.playheadUs]
    for (const tr of C.doc?.tracks || []) {
      if (tr.type === 'text') continue
      for (const c of tr.clips || []) {
        if (c.id === excludeId) continue
        out.push(c.targetStartUs, c.targetStartUs + c.targetDurationUs)
      }
    }
    return out
  }

  function makeClipNode(d, track, clip, pps) {
    const node = d.createElement('div')
    const expired = C.hits.get(clip.id)
    if (expired && expired < Date.now()) C.hits.delete(clip.id)
    const hit = C.hits.has(clip.id)
    node.className = `cs-clip ${clipBorderClass(track, clip)}${C.selectedClipId === clip.id ? ' sel' : ''}${hit ? ' agent-hit' : ''}${clip.disabled ? ' is-off' : ''}`
    node.dataset.clip = clip.id
    node.dataset.track = track.id
    node.dataset.kind = clip.kind || ''
    if (clip.disabled) node.dataset.disabled = '1'
    const leftPx = Math.round((Number(clip.targetStartUs) / 1e6) * pps * 100) / 100
    const widthPx = Math.round((Number(clip.targetDurationUs) / 1e6) * pps * 100) / 100
    node.style.left = `${leftPx}px`
    node.style.width = `${Math.max(8, widthPx)}px`
    node.title = clip.kind === 'text'
      ? `字幕：${clip.text?.content || ''}`
      : `${clip.name || clip.id}${clip.kind === 'audio' ? '（配音）' : ''}`

    // 片段名与时长（放在 cap 里保证有缩略图时仍清晰）
    const makeLabels = (host) => {
      const name = d.createElement('span')
      name.className = 'cs-clip-name'
      name.textContent = clip.kind === 'text' ? String(clip.text?.content || '') : String(clip.name || clip.material?.file || clip.id)
      host.appendChild(name)
      const dur = d.createElement('small')
      dur.className = 'cs-clip-dur'
      dur.textContent = `${(Number(clip.targetDurationUs) / 1e6).toFixed(1)}s`
      host.appendChild(dur)
    }

    if (clip.kind === 'audio') {
      const wave = d.createElement('canvas')
      wave.className = 'cs-wave'
      wave.dataset.px = String(widthPx)
      node.appendChild(wave)
      const label = d.createElement('div')
      label.className = 'cs-wave-label'
      makeLabels(label)
      node.appendChild(label)
      paintWave(wave, clip.material?.file || '')
      loadWave(clip.material?.file || '')
    } else if (clip.kind === 'video' || clip.kind === 'image') {
      const thumb = thumbUrlOfShot(clip.material?.shotId) || (clip.kind === 'image' ? mediaUrlOf(clip.material?.file || '') : '')
      const frames = filmFramesFor(clip, widthPx)
      if (thumb || frames.length) {
        node.classList.add('has-thumb')
        const film = d.createElement('div')
        film.className = 'cs-clip-film'
        if (thumb) film.style.backgroundImage = `url("${thumb}")`
        if (frames.length) {
          const strip = d.createElement('div')
          strip.className = 'cs-clip-strip'
          const tileW = Math.max(2, widthPx / frames.length)
          for (const f of frames) {
            const cell = d.createElement('i')
            cell.className = 'cs-clip-frame'
            cell.dataset.file = String(clip.material?.file || '')
            cell.dataset.t = Number(f.t).toFixed(1)
            cell.style.width = `${tileW.toFixed(2)}px`
            if (f.url) cell.style.backgroundImage = `url("${f.url}")`
            strip.appendChild(cell)
            if (!f.url && clip.material?.file) enqueueFilm(clip.material.file, f.t)
          }
          film.appendChild(strip)
        }
        node.appendChild(film)
        const cap = d.createElement('div')
        cap.className = 'cs-clip-cap'
        makeLabels(cap)
        node.appendChild(cap)
      } else {
        makeLabels(node)
      }
    } else {
      makeLabels(node)
    }

    const hL = d.createElement('div')
    hL.className = 'cs-clip-handle l'
    const hR = d.createElement('div')
    hR.className = 'cs-clip-handle r'
    node.appendChild(hL)
    node.appendChild(hR)

    // 效果徽标（入场/出场/运镜/滤镜/蒙版/混合/调色）
    const badges = clipBadges(clip)
    if (clip.muted && clip.kind !== 'text') badges.push({ kind: 'mute', text: '静' })
    if (badges.length) {
      const bwrap = d.createElement('span')
      bwrap.className = 'cs-clip-badges'
      for (const b of badges) {
        const bi = d.createElement('i')
        bi.className = `cs-cbadge cs-cbadge-${b.kind}`
        bi.textContent = b.text
        bwrap.appendChild(bi)
      }
      node.appendChild(bwrap)
    }

    node.onclick = (ev) => {
      try { ev?.stopPropagation?.() } catch { /* ignore */ }
      selectClip(clip.id)
    }
    node.oncontextmenu = (ev) => {
      try { ev?.preventDefault?.(); ev?.stopPropagation?.() } catch { /* ignore */ }
      if (!C.selectedClipId || C.selectedClipId !== clip.id) selectClip(clip.id)
      openClipMenu(ev, track, clip)
    }
    node.addEventListener?.('pointerdown', (ev) => startDrag(ev, track, clip, node, 'move'))
    hL.addEventListener?.('pointerdown', (ev) => startDrag(ev, track, clip, node, 'trim-l'))
    hR.addEventListener?.('pointerdown', (ev) => startDrag(ev, track, clip, node, 'trim-r'))
    return node
  }

  /** 选中某个片段的转场（时间线上交界处的蝴蝶结块 + 右栏转场页）。 */
  function selectTransition(clipId) {
    const id = String(clipId || '')
    selectClip(id)
    C.transClipId = id
    const found = C.doc ? findClipById(C.doc, id) : null
    const kind = found?.clip?.kind || 'video'
    C.inspTabByKind = { ...(C.inspTabByKind || {}), [kind]: 'trans' }
    renderTimeline()
    renderInspectorForce()
  }

  /** 剪映同款转场块：骑在两个片段交界上，点开右栏，拖左右边改时长。 */
  function makeTransitionNode(d, clip, pps, durationUs) {
    const cutUs = (Number(clip.targetStartUs) || 0) + (Number(clip.targetDurationUs) || 0)
    const durUs = clamp(Number(durationUs) || 400_000, 100_000, 2_000_000)
    const w = clamp((durUs / 1e6) * pps, 34, 150)
    const el = d.createElement('div')
    el.className = `cs-trans-junction${C.transClipId === clip.id ? ' sel' : ''}`
    el.dataset.clip = clip.id
    el.dataset.trans = String(clip.transitionAfter?.type || '')
    el.style.left = `${((cutUs / 1e6) * pps - w / 2).toFixed(2)}px`
    el.style.width = `${w.toFixed(2)}px`
    const label = { fade: '叠化', black: '闪黑', flash: '闪白', push: '推近', slide: '滑动', page: '翻页' }[clip.transitionAfter?.type] || '转场'
    el.title = `转场：${label} ${(durUs / 1e6).toFixed(2)}s（点开右栏改；拖左右边改时长）`
    el.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 6.5v11l6-5.5-6-5.5Z"/><path d="M19 6.5v11l-6-5.5 6-5.5Z"/></svg>'
      + `<span class="cs-trans-dur">${(durUs / 1e6).toFixed(1)}s</span>`
    el.onclick = (ev) => {
      try { ev?.preventDefault?.(); ev?.stopPropagation?.() } catch { /* ignore */ }
      selectTransition(clip.id)
    }
    el.oncontextmenu = (ev) => {
      try { ev?.preventDefault?.(); ev?.stopPropagation?.() } catch { /* ignore */ }
      selectTransition(clip.id)
    }
    const hl = d.createElement('i')
    hl.className = 'cs-th l'
    const hr = d.createElement('i')
    hr.className = 'cs-th r'
    hl.addEventListener?.('pointerdown', (ev) => startTransDrag(ev, clip, 'l', el, pps, durUs))
    hr.addEventListener?.('pointerdown', (ev) => startTransDrag(ev, clip, 'r', el, pps, durUs))
    el.appendChild(hl)
    el.appendChild(hr)
    return el
  }

  function startTransDrag(ev, clip, side, el, pps, durUs) {
    if (!ev) return
    try { ev.preventDefault?.(); ev.stopPropagation?.() } catch { /* ignore */ }
    if (C.agentBusy) {
      toast('剪辑师正在改时间线，等它这一步完再动', 'warn')
      return
    }
    const found = C.doc ? findClipById(C.doc, clip.id) : null
    if (found?.track?.locked) {
      toast(`轨道 ${found.track.id} 已锁定，先解锁再改`, 'warn')
      return
    }
    const x0 = Number(ev.clientX) || 0
    const d0 = Number(durUs) || 400_000
    const maxDur = Math.max(100_000, Math.min(2_000_000, (Number(clip.targetDurationUs) || 0) * 0.45))
    let pending = d0
    const onMove = (e2) => {
      const dxUs = (((Number(e2.clientX) || x0) - x0) / pps) * 1e6
      const raw = side === 'l' ? d0 - dxUs * 2 : d0 + dxUs * 2
      pending = Math.round(clamp(raw, 100_000, maxDur))
      const w = clamp((pending / 1e6) * pps, 34, 150)
      const cutPx = ((Number(clip.targetStartUs) || 0) + (Number(clip.targetDurationUs) || 0)) / 1e6 * pps
      el.style.left = `${(cutPx - w / 2).toFixed(2)}px`
      el.style.width = `${w.toFixed(2)}px`
      const lab = el.querySelector?.('.cs-trans-dur')
      if (lab) lab.textContent = `${(pending / 1e6).toFixed(1)}s`
    }
    const onUp = () => {
      try {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
      } catch { /* ignore */ }
      if (pending !== d0 && clip.transitionAfter?.type) {
        dispatchCmd('clip.update', { clipId: clip.id, patch: { transitionAfter: { type: clip.transitionAfter.type, durationUs: pending } } }).catch(() => {})
      } else {
        renderTimeline()
      }
    }
    try {
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    } catch { /* ignore */ }
  }

  function renderTimeline() {
    const d = docOf()
    const heads = $('#cs-heads')
    const lanes = $('#cs-lanes')
    const ruler = $('#cs-ruler')
    const inner = $('#cs-inner')
    if (!d || !heads || !lanes) return
    heads.innerHTML = ''
    lanes.innerHTML = ''
    if (ruler) ruler.innerHTML = ''
    const doc = C.doc
    if (!doc) {
      if (inner) inner.style.width = '100%'
      return
    }
    const pps = C.pxPerSec
    const total = totalUs()
    const widthPx = Math.max(240, Math.ceil((total / 1e6) * pps) + 80)
    if (inner) inner.style.width = `${widthPx}px`

    if (ruler) {
      const step = rulerStepSec(pps)
      const totalSec = Math.max(total / 1e6, 1)
      const sub = step / 5
      for (let t = 0; t <= totalSec + step; t += sub) {
        const isMajor = Math.abs(t / step - Math.round(t / step)) < 1e-6
        const tick = d.createElement('div')
        tick.className = isMajor ? 'cs-ruler-tick' : 'cs-ruler-tick minor'
        tick.style.left = `${Math.round(t * pps * 100) / 100}px`
        if (isMajor) tick.textContent = fmtClock(Math.round(t) * 1e6).slice(0, 5)
        ruler.appendChild(tick)
      }
    }

    for (const tr of doc.tracks || []) {
      const head = d.createElement('div')
      head.className = 'cs-head'
      head.dataset.track = tr.id
      head.dataset.type = tr.type
      const ico = d.createElement('i')
      ico.className = 'cs-tico'
      ico.textContent = tr.type === 'video' ? 'V' : tr.type === 'audio' ? 'A' : 'T'
      const nm = d.createElement('span')
      nm.className = 'cs-head-name'
      nm.textContent = `${tr.name || tr.id}`
      const tools = d.createElement('span')
      tools.className = 'cs-head-tools'
      if (tr.type !== 'text') {
        const muteBtn = d.createElement('button')
        muteBtn.className = `cs-head-mute${tr.muted ? ' on' : ''}`
        muteBtn.title = tr.muted ? '取消静音' : '静音这一轨'
        muteBtn.textContent = tr.muted ? '静' : '音'
        muteBtn.onclick = () => { dispatchCmd('track.update', { trackId: tr.id, muted: !tr.muted }).catch(() => {}) }
        tools.appendChild(muteBtn)
      }
      const lockBtn = d.createElement('button')
      lockBtn.className = `cs-head-lock${tr.locked ? ' on' : ''}`
      lockBtn.title = tr.locked ? '解锁轨道' : '锁定轨道'
      lockBtn.textContent = tr.locked ? '🔒' : '🔓'
      lockBtn.onclick = () => { dispatchCmd('track.update', { trackId: tr.id, locked: !tr.locked }).catch(() => {}) }
      tools.appendChild(lockBtn)
      head.appendChild(ico)
      head.appendChild(nm)
      head.appendChild(tools)
      head.oncontextmenu = (ev) => {
        try { ev?.preventDefault?.(); ev?.stopPropagation?.() } catch { /* ignore */ }
        openTrackMenu(ev, tr)
      }
      heads.appendChild(head)

      const lane = d.createElement('div')
      lane.className = `cs-lane${(tr.clips || []).length ? '' : ' empty-hint'}${tr.hidden ? ' is-hidden' : ''}`
      lane.dataset.track = tr.id
      lane.dataset.type = tr.type
      if (tr.muted) lane.dataset.muted = '1'
      if (tr.locked) lane.dataset.locked = '1'
      for (const c of tr.clips || []) lane.appendChild(makeClipNode(d, tr, c, pps))
      // 剪映同款：转场不是片段角标，而是骑在相邻两段交界上的蝴蝶结块
      if (tr.type === 'video') {
        const sorted = (tr.clips || []).slice().sort((x, y) => (Number(x.targetStartUs) || 0) - (Number(y.targetStartUs) || 0))
        for (let i = 0; i < sorted.length - 1; i++) {
          const cur = sorted[i]
          const next = sorted[i + 1]
          const trn = cur.transitionAfter
          if (!trn || !trn.type || trn.type === 'none') continue
          if ((Number(next.targetStartUs) || 0) > (Number(cur.targetStartUs) || 0) + (Number(cur.targetDurationUs) || 0) + 2000) continue
          lane.appendChild(makeTransitionNode(d, cur, pps, Number(trn.durationUs) || 400_000))
        }
      }
      lane.onclick = (ev) => {
        // 点空白：取消选中，并把播放头挪到点击位置
        selectClip('')
        if (ev && typeof ev.clientX === 'number') seekFromClientX(ev.clientX)
      }
      lane.oncontextmenu = (ev) => {
        try { ev?.preventDefault?.(); ev?.stopPropagation?.() } catch { /* ignore */ }
        openEmptyMenu(ev)
      }
      lanes.appendChild(lane)
    }
    lanes.oncontextmenu = (ev) => {
      try { ev?.preventDefault?.(); ev?.stopPropagation?.() } catch { /* ignore */ }
      openEmptyMenu(ev)
    }
    updateTransport()
  }

  function seekFromClientX(clientX) {
    const sc = $('#cs-scroll')
    if (!sc || typeof clientX !== 'number') return
    let rect = { left: 0 }
    try { rect = sc.getBoundingClientRect() } catch { /* stub */ }
    const x = clientX - rect.left + (Number(sc.scrollLeft) || 0)
    seek(Math.max(0, Math.round((x / C.pxPerSec) * 1e6)))
  }

  // ------------------------------------------------------------------ 素材区（左栏 7 分类，由 cut-panels.js 统一渲染）

  function renderAssets() {
    panels.renderLibrary()
  }

  function setAssetTab(tab) {
    C.assetTab = tab === 'voice' || tab === 'text' ? tab : 'shot'
    panels.setLibCat(C.assetTab === 'voice' ? 'audio' : C.assetTab === 'text' ? 'text' : 'media')
  }

  // ------------------------------------------------------------------ 属性面板（右栏剪映式页签，由 cut-panels.js 渲染）

  function renderInspector() {
    panels.renderInspector(false)
  }

  function renderInspectorForce() {
    panels.renderInspector(true)
  }

  // ------------------------------------------------------------------ 预览与播放

  function updateTransport() {
    const cur = $('#cs-cur')
    if (cur) cur.textContent = fmtClock(C.playheadUs)
    const dur = $('#cs-dur')
    if (dur) dur.textContent = fmtClock(totalUs())
    const ph = $('#cs-playhead')
    if (ph) ph.style.left = `${Math.round((C.playheadUs / 1e6) * C.pxPerSec * 100) / 100}px`
    const play = $('#cs-play')
    if (play) {
      const want = C.playing ? 'pause' : 'play'
      if (play.dataset.icon !== want) {
        setIcon(play, want)
        play.dataset.icon = want
      }
      play.dataset.state = C.playing ? 'playing' : 'paused'
      play.dataset.tip = C.playing ? '暂停 (空格)' : '播放 / 暂停 (空格)'
    }
  }

  /** 当前预览画面在舞台里实际占多大（把文档坐标缩放到预览像素的基准）。 */
  function previewBox() {
    const doc = C.doc || {}
    const w = Number(doc.width) || 1080
    const h = Number(doc.height) || 1920
    const st = $('#cs-stage')
    const sw = Math.max(0, (Number(st?.clientWidth) || 0) - 18)
    const sh = Math.max(0, (Number(st?.clientHeight) || 0) - 18)
    if (sw > 0 && sh > 0) {
      const k = Math.min(sw / w, sh / h)
      return { w: w * k, h: h * k, k }
    }
    const v = $('#cs-video')
    const vw = Number(v?.clientWidth) || 0
    const vh = Number(v?.clientHeight) || 0
    if (vw > 0 && vh > 0) return { w: vw, h: vh, k: Math.min(vw / w, vh / h) }
    return { w, h, k: 1 }
  }

  /** 把当前播放头片段的动效采样 / 画面变换 / 滤镜 / 蒙版 / 混合 + 转场窗口近似写进预览 DOM。 */
  function applyPreviewEffects(clip) {
    const v = $('#cs-video')
    const shade = $('#cs-fx-shade')
    const doc = C.doc
    const box = previewBox()
    const z = clamp(Number(C.previewZoom) || 1, 1, 3)
    if (v && clip) {
      const durUs = Number(clip.targetDurationUs) || 0
      const localUs = clamp((Number(C.playheadUs) || 0) - (Number(clip.targetStartUs) || 0), 0, durUs)
      const w = Number(doc?.width) || 1080
      const h = Number(doc?.height) || 1920
      const s = samplePropsAt(clip, localUs / 1e6, durUs, w, h)
      const tf = cssTransformFromSample({
        scale: s.scale * z,
        x: s.x * box.k,
        y: s.y * box.k,
        rotation: s.rotation,
        opacity: s.opacity,
        flipH: s.flipH,
        flipV: s.flipV,
      })
      v.style.transformOrigin = 'center center'
      v.style.transform = tf.transform
      v.style.opacity = String(tf.opacity)
      v.style.filter = cssFilterFor(clip)
      const mk = cssMaskFor(clip)
      v.style.clipPath = mk.clipPath
      v.style.webkitClipPath = mk.clipPath
      v.style.webkitMaskImage = mk.maskImage
      v.style.maskImage = mk.maskImage
      v.style.mixBlendMode = clip.blend || 'normal'
      v.dataset.effectSig = [s.scale.toFixed(3), s.x.toFixed(1), s.y.toFixed(1), s.rotation.toFixed(1), tf.opacity, clip.filter || '', clip.blend || ''].join('|')
    } else if (v) {
      v.style.transform = ''
      v.style.opacity = ''
      v.style.filter = ''
      v.style.clipPath = ''
      v.style.webkitMaskImage = ''
      v.style.maskImage = ''
      v.style.mixBlendMode = ''
      delete v.dataset.effectSig
    }
    if (shade) {
      const tp = doc ? transitionPreviewAt(doc, C.playheadUs) : null
      if (!tp) {
        shade.hidden = true
        shade.style.opacity = '0'
      } else {
        shade.hidden = false
        shade.dataset.type = tp.type
        shade.dataset.name = tp.name
        // 遮罩只盖画面本身，不盖舞台黑边（剪映的转场只作用在画面上）
        if (v) {
          try {
            const st = $('#cs-stage')
            const vr = v.getBoundingClientRect()
            const sr = st?.getBoundingClientRect?.()
            if (vr && sr && vr.width > 2 && vr.height > 2) {
              shade.style.left = (vr.left - sr.left) + 'px'
              shade.style.top = (vr.top - sr.top) + 'px'
              shade.style.width = vr.width + 'px'
              shade.style.height = vr.height + 'px'
              shade.style.inset = 'auto'
            }
          } catch { /* ignore */ }
        }
        const k = Math.sin(Math.PI * tp.p)
        let bg = '#000'
        let factor = 0.5
        if (tp.type === 'flash') { bg = '#fff'; factor = 0.95 }
        else if (tp.type === 'black') { bg = '#000'; factor = 0.95 }
        else if (tp.type === 'fade' || tp.type === 'page' || tp.type === 'slide') { bg = '#000'; factor = 0.55 }
        else if (tp.type === 'push') { bg = '#000'; factor = 0.22 }
        shade.style.background = bg
        shade.style.opacity = String(Math.max(0, Math.min(0.94, k * factor)).toFixed(3))
      }
    }
  }

  function resetPreviewZoom() {
    C.previewZoom = 1
    const st = $('#cs-stage')
    if (st) st.dataset.zoom = '1'
    syncPreview(true)
    toast('预览已适应窗口（Ctrl+滚轮在预览区可缩放查看）', 'info')
  }

  function updateSubtitle() {
    const sub = $('#cs-sub')
    if (!sub) return
    const clip = C.doc ? subtitleClipAt(C.doc, C.playheadUs) : null
    const txt = clip ? String(clip.text?.content || clip.name || '').trim() : ''
    sub.hidden = !clip
    if (!clip) return
    sub.textContent = txt
    const st = { ...FALLBACK_TEXT_STYLE, ...(clip.text?.style && typeof clip.text.style === 'object' ? clip.text.style : {}) }
    const doc = C.doc || {}
    const w = Number(doc.width) || 1080
    const h = Number(doc.height) || 1920
    const box = previewBox()
    const k = Math.max(0.05, box.k)
    const px = Math.max(8, Number(st.size || 9) * 6 * k)
    sub.style.fontSize = (Math.round(px * 10) / 10) + 'px'
    sub.style.color = st.color
    sub.style.fontWeight = st.bold ? '700' : '400'
    sub.style.textAlign = st.align
    sub.dataset.align = st.align
    sub.style.webkitTextStroke = st.stroke ? (Math.max(0.8, px * 0.075).toFixed(2) + 'px ' + st.strokeColor) : ''
    sub.style.textShadow = st.stroke ? 'none' : '0 1px 3px rgba(0,0,0,.65)'
    sub.style.background = st.bg ? st.bgColor : 'transparent'
    sub.style.padding = st.bg ? '2px 8px' : '2px 4px'
    const durUs = Number(clip.targetDurationUs) || 0
    const localUs = clamp((Number(C.playheadUs) || 0) - (Number(clip.targetStartUs) || 0), 0, durUs)
    const smp = samplePropsAt(clip, localUs / 1e6, durUs, w, h)
    sub.style.transform = 'translate(calc(-50% + ' + (smp.x * k).toFixed(1) + 'px), ' + (smp.y * k).toFixed(1) + 'px) scale(' + (smp.scale * clamp(Number(C.previewZoom) || 1, 1, 3)).toFixed(3) + ') rotate(' + smp.rotation.toFixed(2) + 'deg)'
    sub.style.opacity = String(Math.max(0, Math.min(1, smp.opacity)))
  }

  function syncPreview(force = false) {
    const v = $('#cs-video')
    if (!v) return
    const clip = C.doc ? videoClipAt(C.doc, C.playheadUs) : null
    applyPreviewEffects(clip || null)
    if (!clip) {
      if (C.playing) {
        try { v.pause?.() } catch { /* ignore */ }
      }
      return
    }
    const rel = clip.material?.file || ''
    const url = mediaUrlOf(rel)
    if (v.dataset.clip !== clip.id) {
      v.dataset.clip = clip.id
      if (url) v.src = url
      force = true
    }
    const speed = Number(clip.speed) || 1
    const want = (Number(clip.sourceInUs) || 0) / 1e6 + ((C.playheadUs - clip.targetStartUs) / 1e6) * speed
    const cur = Number(v.currentTime) || 0
    if (force || Math.abs(cur - want) > 0.35) {
      try { v.currentTime = Math.max(0, Math.round(want * 1000) / 1000) } catch { /* ignore */ }
    }
    try { v.volume = clamp(Number(clip.volume ?? 1), 0, 1) } catch { /* ignore */ }
    try { v.muted = Boolean(clip.muted) } catch { /* ignore */ }
    if (C.playing) {
      try {
        const p = v.play?.()
        if (p && typeof p.catch === 'function') p.catch(() => {})
      } catch { /* ignore */ }
    } else {
      try { v.pause?.() } catch { /* ignore */ }
    }
  }

  function seek(us) {
    const total = totalUs()
    C.playheadUs = clamp(Math.round(Number(us) || 0), 0, total || 0)
    updateTransport()
    updateSubtitle()
    syncPreview(true)
  }

  function stopClock() {
    try {
      if (C._raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(C._raf)
      else if (C._raf && typeof clearTimeout === 'function') clearTimeout(C._raf)
    } catch { /* ignore */ }
    C._raf = 0
  }

  function startClock() {
    stopClock()
    const raf = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame
      : (fn) => setTimeout(() => fn(Date.now()), 16)
    C._lastTs = 0
    const tick = (ts) => {
      if (!C.playing) return
      const now = Number(ts) || Date.now()
      if (!C._lastTs) C._lastTs = now
      const dt = Math.min(0.25, Math.max(0, (now - C._lastTs) / 1000))
      C._lastTs = now
      const total = totalUs()
      C.playheadUs += Math.round(dt * 1e6)
      if (C.playheadUs >= total) {
        C.playheadUs = total
        C.playing = false
        stopClock()
        try { $('#cs-video')?.pause?.() } catch { /* ignore */ }
        updateTransport()
        updateSubtitle()
        return
      }
      updateTransport()
      updateSubtitle()
      syncPreview(false)
      ensurePlayheadVisible()
      C._raf = raf(tick)
    }
    C._raf = raf(tick)
  }

  function togglePlay() {
    if (C.playing) {
      C.playing = false
      stopClock()
      try { $('#cs-video')?.pause?.() } catch { /* ignore */ }
      updateTransport()
      return
    }
    const total = totalUs()
    if (!total) return
    if (C.playheadUs >= total - 1000) {
      C.playheadUs = 0
      updateSubtitle()
    }
    C.playing = true
    syncPreview(true)
    startClock()
    updateTransport()
  }

  // ------------------------------------------------------------------ 选中 / 编辑动作

  function selectClip(clipId) {
    C.selectedClipId = String(clipId || '')
    C.transClipId = ''
    renderTimeline()
    renderInspector()
    // 左栏的「作用于：xx」与动效/转场卡的选中态都跟选中片段有关，必须一起刷新
    try { renderAssets() } catch { /* ignore */ }
  }

  async function splitAtPlayhead() {
    if (!C.doc) {
      toast('还没有时间线：先点「一键生成剪辑草稿」', 'warn')
      return { ok: false }
    }
    let target = C.selectedClipId ? findClipById(C.doc, C.selectedClipId)?.clip : null
    if (!target) target = videoClipAt(C.doc, C.playheadUs)
    if (!target) {
      toast('先在时间线上点选一个片段（或把播放头放到某段中间）', 'warn')
      return { ok: false }
    }
    const at = C.playheadUs
    const start = Number(target.targetStartUs) || 0
    const end = start + (Number(target.targetDurationUs) || 0)
    if (!(at > start && at < end)) {
      toast('把播放头移到选中片段中间再分割', 'warn')
      return { ok: false }
    }
    return dispatchCmd('clip.split', { clipId: target.id, atUs: at })
  }

  async function deleteSelected() {
    if (!C.doc) {
      toast('还没有时间线', 'warn')
      return { ok: false }
    }
    if (!C.selectedClipId) {
      toast('先在时间线上点选一个片段再删除', 'warn')
      return { ok: false }
    }
    const id = C.selectedClipId
    const r = await dispatchCmd('clip.remove', { clipId: id })
    if (r?.ok) C.selectedClipId = ''
    return r
  }

  /** 拖移 / 拖边缘裁剪（真实指针交互；拖动中先改样式，松手才提交一条命令）。 */
  function startDrag(ev, track, clip, node, mode) {
    if (!ev) return
    if (track.locked) {
      toast(`轨道 ${track.id} 已锁定，先解锁再改`, 'warn')
      return
    }
    if (C.agentBusy) {
      toast('剪辑师正在改时间线，等它这一步完再动', 'warn')
      return
    }
    try { ev.preventDefault?.() } catch { /* ignore */ }
    try { ev.stopPropagation?.() } catch { /* ignore */ }
    const x0 = Number(ev.clientX) || 0
    const s0 = Number(clip.targetStartUs) || 0
    const d0 = Number(clip.targetDurationUs) || 0
    const src0 = Number(clip.sourceInUs) || 0
    const srcDur = Number(clip.material?.sourceDurationUs) || 0
    const speed = Number(clip.speed) || 1
    const pps = C.pxPerSec
    const thresholdUs = (8 / pps) * 1e6
    const left0 = node.style.left
    const width0 = node.style.width
    let pending = null

    const onMove = (e2) => {
      const dxUs = ((Number(e2.clientX) || x0) - x0) / pps * 1e6
      if (mode === 'move') {
        let ns = Math.round(s0 + dxUs)
        ns = Math.max(0, ns)
        hideSnapline()
        if (C.snap) {
          const hit = snapUs(ns, snapTargets(clip.id), thresholdUs)
          if (hit !== ns) showSnapline(hit)
          ns = hit
        }
        pending = { kind: 'move', startUs: ns }
        node.style.left = `${Math.round((ns / 1e6) * pps * 100) / 100}px`
      } else if (mode === 'trim-l') {
        let ns = Math.round(s0 + dxUs)
        const minStart = Math.max(0, s0 - Math.floor(src0 / speed))
        const maxStart = s0 + d0 - 100_000
        ns = clamp(ns, minStart, maxStart)
        hideSnapline()
        if (C.snap) {
          const hit = snapUs(ns, snapTargets(clip.id), thresholdUs)
          if (hit !== ns && hit >= minStart && hit <= maxStart) {
            showSnapline(hit)
            ns = hit
          }
        }
        pending = { kind: 'trim', startUs: ns }
        node.style.left = `${Math.round((ns / 1e6) * pps * 100) / 100}px`
        const nd = s0 + d0 - ns
        node.style.width = `${Math.max(8, Math.round((nd / 1e6) * pps * 100) / 100)}px`
      } else {
        let nd = Math.round(d0 + dxUs)
        nd = Math.max(100_000, nd)
        if (srcDur > 0) nd = Math.min(nd, Math.floor((srcDur - src0) / speed))
        hideSnapline()
        if (C.snap) {
          const hit = snapUs(s0 + nd, snapTargets(clip.id), thresholdUs)
          if (hit !== s0 + nd && hit - s0 >= 100_000) {
            showSnapline(hit)
            nd = hit - s0
          }
        }
        nd = Math.max(100_000, nd)
        pending = { kind: 'trim', durationUs: nd }
        node.style.width = `${Math.max(8, Math.round((nd / 1e6) * pps * 100) / 100)}px`
      }
    }
    const onUp = () => {
      try {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
      } catch { /* ignore */ }
      hideSnapline()
      C.drag = null
      const p = pending
      pending = null
      if (!p) return
      const changed = p.kind === 'move'
        ? p.startUs !== s0
        : p.startUs !== undefined ? p.startUs !== s0 : p.durationUs !== d0
      if (!changed) {
        renderTimeline()
        return
      }
      const args = p.kind === 'move'
        ? { clipId: clip.id, startUs: p.startUs }
        : p.startUs !== undefined ? { clipId: clip.id, startUs: p.startUs } : { clipId: clip.id, durationUs: p.durationUs }
      dispatchCmd(p.kind === 'move' ? 'clip.move' : 'clip.trim', args)
        .catch(() => {})
        .finally(() => { renderTimeline() })
    }
    C.drag = { clipId: clip.id, mode, node, left0, width0 }
    try {
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    } catch { /* 无 window（测试） */ }
  }

  function handleKey(ev) {
    if ((state.viewMode || 'assets') !== 'editor' || !ev) return false
    const ae = docOf()?.activeElement
    const tag = String(ae?.tagName || '').toUpperCase()
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || ae?.isContentEditable) return false
    const key = String(ev.key || '')
    const mod = Boolean(ev.ctrlKey || ev.metaKey)
    const stop = () => { try { ev.preventDefault?.() } catch { /* ignore */ } }
    const lower = key.toLowerCase()
    if (mod && lower === 'z' && !ev.shiftKey) {
      stop()
      dispatchCmd('history.undo', {}).catch(() => {})
      return true
    }
    if ((mod && lower === 'y') || (mod && ev.shiftKey && lower === 'z')) {
      stop()
      dispatchCmd('history.redo', {}).catch(() => {})
      return true
    }
    // 剪映同款剪贴板快捷键：Ctrl+C 复制 / Ctrl+X 剪切 / Ctrl+V 粘贴到播放头
    if (mod && (lower === 'c' || lower === 'x' || lower === 'v')) {
      stop()
      const found = C.selectedClipId && C.doc ? findClipById(C.doc, C.selectedClipId) : null
      if (lower === 'v') { pasteFromClipboard('').catch(() => {}); return true }
      if (!found) { toast('先点选一个片段再复制 / 剪切', 'warn'); return true }
      copyClipToClipboard(found.clip, lower === 'x').catch(() => {})
      return true
    }
    if (mod || ev.altKey) return false
    if (key === ' ') {
      stop()
      togglePlay()
      return true
    }
    if (lower === 's') {
      stop()
      splitAtPlayhead().catch(() => {})
      return true
    }
    if (key === 'Delete' || key === 'Backspace') {
      stop()
      deleteSelected().catch(() => {})
      return true
    }
    if (lower === 'v' && !mod) {
      // 剪映：V 停用 / 启用选中片段（无选中时不抢键）
      const found = C.selectedClipId && C.doc ? findClipById(C.doc, C.selectedClipId) : null
      if (!found) return false
      stop()
      dispatchCmd('clip.update', { clipId: found.clip.id, patch: { disabled: !found.clip.disabled } }).catch(() => {})
      return true
    }
    const fps = Number(C.doc?.fps) || 30
    const frameUs = Math.round(1e6 / fps)
    if (key === 'ArrowLeft') {
      seek(C.playheadUs - frameUs)
      return true
    }
    if (key === 'ArrowRight') {
      seek(C.playheadUs + frameUs)
      return true
    }
    if (key === 'Home') {
      seek(0)
      return true
    }
    return false
  }

  // ------------------------------------------------------------------ 工具条动作 / 缩放 / 滚动跟随 / 右键菜单

  /** 播放时让播放头留在可视区（剪映式自动跟随滚动）。 */
  function ensurePlayheadVisible() {
    const sc = $('#cs-scroll')
    if (!sc) return
    const px = (C.playheadUs / 1e6) * C.pxPerSec
    const left = Number(sc.scrollLeft) || 0
    const vw = Number(sc.clientWidth) || 0
    if (!vw) return
    if (px < left + 16 || px > left + vw - 36) sc.scrollLeft = Math.max(0, px - vw * 0.3)
  }

  function setZoom(v) {
    C.pxPerSec = clamp(Math.round(Number(v) || 40), 8, 300)
    const z = $('#cs-zoom')
    if (z) z.value = String(C.pxPerSec)
    renderTimeline()
    updateTransport()
  }

  function fitTimelineZoom() {
    const w = Number($('#cs-scroll')?.clientWidth) || 600
    const sec = Math.max(totalUs() / 1e6, 1)
    setZoom((w - 24) / sec)
  }

  function toggleSnap() {
    C.snap = !C.snap
    const btn = $('#cs-snap')
    if (btn) {
      btn.classList.toggle('on', C.snap)
      btn.dataset.tip = C.snap ? '吸附：开 · 拖动时贴齐片段边缘与播放头' : '吸附：关 · 点击开启'
    }
    toast(C.snap ? '吸附已开' : '吸附已关', 'info')
  }

  function showSnapline(us) {
    const el = $('#cs-snapline')
    if (!el) return
    el.hidden = false
    el.style.left = `${Math.round((us / 1e6) * C.pxPerSec * 100) / 100}px`
  }

  function hideSnapline() {
    const el = $('#cs-snapline')
    if (el) el.hidden = true
  }

  function closeMenu() {
    const el = $('#cs-menu')
    if (el) {
      el.hidden = true
      el.innerHTML = ''
    }
    C.menu = null
    try { C._menuOff?.() } catch { /* ignore */ }
    C._menuOff = null
  }

  /** 通用右键菜单：items = [{ label, icon?, tip?, danger?, disabled?, onClick } | { divider: true }]。 */
  function openMenu(ev, items) {
    const d = docOf()
    const el = $('#cs-menu')
    if (!el) return
    try { ev?.preventDefault?.(); ev?.stopPropagation?.() } catch { /* ignore */ }
    closeMenu()
    el.innerHTML = ''
    if (!d) return
    for (const it of items || []) {
      if (!it) continue
      if (it.divider) {
        const sep = d.createElement('div')
        sep.className = 'cs-menu-sep'
        el.appendChild(sep)
        continue
      }
      const row = d.createElement('button')
      row.type = 'button'
      row.className = `cs-menu-item${it.danger ? ' danger' : ''}${it.disabled ? ' disabled' : ''}`
      row.disabled = Boolean(it.disabled)
      if (it.icon && ICONS[it.icon]) {
        const ic = d.createElement('span')
        ic.className = 'cs-menu-ico'
        ic.innerHTML = ICONS[it.icon]
        row.appendChild(ic)
      }
      const lb = d.createElement('span')
      lb.className = 'cs-menu-label'
      lb.textContent = it.label
      row.appendChild(lb)
      if (it.tip) {
        const k = d.createElement('span')
        k.className = 'cs-menu-tip'
        k.textContent = it.tip
        row.appendChild(k)
      }
      row.onclick = () => {
        if (it.disabled) return
        closeMenu()
        try { it.onClick?.() } catch { /* ignore */ }
      }
      el.appendChild(row)
    }
    el.hidden = false
    el.style.left = '0px'
    el.style.top = '0px'
    let w = 210
    let h = 240
    try {
      const r = el.getBoundingClientRect?.()
      if (r && r.width) { w = r.width; h = r.height }
    } catch { /* ignore */ }
    const vw = Number(typeof window !== 'undefined' ? window.innerWidth : 0) || 1280
    const vh = Number(typeof window !== 'undefined' ? window.innerHeight : 0) || 800
    const x0 = Number(ev?.clientX) || 0
    const y0 = Number(ev?.clientY) || 0
    el.style.left = `${Math.max(6, Math.min(x0, vw - w - 8))}px`
    el.style.top = `${Math.max(6, Math.min(y0, vh - h - 8))}px`
    C.menu = { at: Date.now() }
    try {
      const dn = docOf()
      const onDown = (e) => { if (e?.target && el.contains?.(e.target)) return; closeMenu() }
      const onKey = (e) => { if (e?.key === 'Escape') closeMenu() }
      dn?.addEventListener?.('pointerdown', onDown, true)
      dn?.addEventListener?.('keydown', onKey, true)
      C._menuOff = () => {
        dn?.removeEventListener?.('pointerdown', onDown, true)
        dn?.removeEventListener?.('keydown', onKey, true)
      }
    } catch { /* ignore */ }
  }

  async function duplicateClip(track, clip) {
    const isText = clip.kind === 'text'
    const args = {
      trackId: track.id,
      kind: clip.kind,
      name: clip.name || '',
      startUs: Number(clip.targetStartUs) + Number(clip.targetDurationUs),
      durationUs: Number(clip.targetDurationUs),
      sourceInUs: Number(clip.sourceInUs) || 0,
      speed: Number(clip.speed) || 1,
      volume: clip.volume ?? 1,
      file: clip.material?.file || undefined,
      shotId: isText ? undefined : clip.material?.shotId || undefined,
    }
    if (isText) {
      args.text = clip.text?.content || '字幕'
      if (clip.text?.style) args.textStyle = clip.text.style
    }
    return dispatchCmd('clip.add', args)
  }

  // 剪映右键菜单：复制 / 剪切 / 粘贴（内部剪贴板，同一工作会话内有效；粘贴走 clip.add）
  function copyClipToClipboard(clip, cut) {
    C.clipboard = { clip: structuredClone(clip), cut: Boolean(cut) }
    toast(cut ? '已剪切片段（右键时间线选「粘贴」放回播放头）' : '已复制片段（右键时间线选「粘贴」）', 'info')
    if (cut) return dispatchCmd('clip.remove', { clipId: clip.id }).catch(() => {})
    return Promise.resolve({ ok: true })
  }

  async function pasteFromClipboard(clipId) {
    const cb = C.clipboard
    if (!cb?.clip) return { ok: false }
    const src = cb.clip
    const isText = src.kind === 'text'
    const target = clipId ? findClipById(C.doc, clipId) : null
    const trackId = target ? target.track.id : src.trackId
    const args = {
      trackId,
      kind: src.kind,
      name: src.name || '',
      startUs: Number(C.playheadUs) || 0,
      durationUs: Number(src.targetDurationUs) || 1_000_000,
      sourceInUs: isText ? 0 : (Number(src.sourceInUs) || 0),
      speed: Number(src.speed) || 1,
      volume: src.volume ?? 1,
      file: isText ? undefined : (src.material?.file || undefined),
      shotId: isText ? undefined : (src.material?.shotId || undefined),
    }
    if (isText) { args.text = src.text?.content || '字幕'; args.textStyle = src.text?.style }
    const r = await dispatchCmd('clip.add', args)
    if (r?.ok && (src.transform || src.filter || src.mask || src.blend || src.muted)) {
      const newId = (r.changedClipIds || [])[0]
      if (newId) {
        await dispatchCmd('clip.update', {
          clipId: newId,
          patch: { transform: src.transform || null, opacity: src.opacity ?? 1, filter: src.filter || null, mask: src.mask || null, blend: src.blend || null, muted: Boolean(src.muted) },
        })
      }
    }
    return r
  }

  function openAssetMenu(ev, shot) {
    const sid = String(shot.id)
    const v1Clip = C.doc
      ? (C.doc.tracks.find((t) => t.id === 'V1')?.clips || []).find((c) => String(c.material?.shotId) === sid)
      : null
    const hasAudio = Boolean(currentAudioOfShot(shot))
    const subText = subtitleTextOfShot(shot)
    const items = [
      { label: '加到主轨 (V1)', icon: 'plus', onClick: () => dispatchCmd('clip.add', { trackId: 'V1', shotId: sid }).catch(() => {}) },
      { label: '加到叠加轨 (V2)', icon: 'plus', onClick: () => dispatchCmd('clip.add', { trackId: 'V2', shotId: sid }).catch(() => {}) },
    ]
    if (hasAudio) items.push({ label: '加到配音轨 (A1)', icon: 'plus', onClick: () => dispatchCmd('clip.add', { trackId: 'A1', kind: 'audio', shotId: sid }).catch(() => {}) })
    if (subText) items.push({ label: '把台词加成字幕（播放头）', icon: 'lines', onClick: () => dispatchCmd('subtitle.add', { startUs: C.playheadUs, durationUs: 2_000_000, text: subText }).catch(() => {}) })
    items.push({ divider: true })
    items.push({
      label: v1Clip ? '在时间线上定位它' : '还没加到时间线',
      icon: 'locate',
      disabled: !v1Clip,
      onClick: () => { if (!v1Clip) return; selectClip(v1Clip.id); seek(v1Clip.targetStartUs) },
    })
    openMenu(ev, items)
  }

  function openClipMenu(ev, track, clip) {
    const st = Number(clip.targetStartUs) || 0
    const en = st + (Number(clip.targetDurationUs) || 0)
    const mid = C.playheadUs > st && C.playheadUs < en
    const tf = clip.transform || {}
    const normDeg = (d) => { let x = (((Number(d) || 0) + 180) % 360 + 360) % 360 - 180; if (x === -180) x = 180; return x }
    const patchTf = (p) => dispatchCmd('clip.update', { clipId: clip.id, patch: { transform: { ...tf, ...p } } }).catch(() => {})
    const items = [
      { label: '复制', icon: 'copy', tip: 'Ctrl+C', onClick: () => copyClipToClipboard(clip, false) },
      { label: '剪切', icon: 'cut', tip: 'Ctrl+X', onClick: () => copyClipToClipboard(clip, true) },
      { label: '删除', icon: 'trash', tip: 'Delete', danger: true, onClick: () => { selectClip(clip.id); deleteSelected().catch(() => {}) } },
      { divider: true },
      { label: '在播放头处分割', icon: 'split', tip: 'S', disabled: !mid, onClick: () => { selectClip(clip.id); splitAtPlayhead().catch(() => {}) } },
      { label: '复制一份（紧接其后）', icon: 'copy', onClick: () => { duplicateClip(track, clip).catch(() => {}) } },
      { divider: true },
    ]
    if (clip.kind !== 'audio') {
      items.push(
        { label: '水平翻转', icon: 'flipH', onClick: () => { selectClip(clip.id); patchTf({ flipH: !tf.flipH }) } },
        { label: '垂直翻转', icon: 'flipV', onClick: () => { selectClip(clip.id); patchTf({ flipV: !tf.flipV }) } },
        { label: '顺时针旋转 90°', icon: 'refresh', onClick: () => { selectClip(clip.id); patchTf({ rotation: normDeg((Number(tf.rotation) || 0) + 90) }) } },
        { label: '复位画面位置/缩放/旋转', icon: 'refresh', onClick: () => dispatchCmd('clip.update', { clipId: clip.id, patch: { transform: null } }).catch(() => {}) },
        { divider: true },
      )
    }
    items.push(
      { label: clip.disabled ? '启用片段' : '停用片段', icon: 'eyeOff', tip: 'V', onClick: () => dispatchCmd('clip.update', { clipId: clip.id, patch: { disabled: !clip.disabled } }).catch(() => {}) },
      { label: '删除并前移（波纹）', icon: 'trash', danger: true, onClick: () => { selectClip(''); dispatchCmd('clip.remove', { clipId: clip.id, ripple: true }).catch(() => {}) } },
      { divider: true },
      { label: '跳到片段起点', icon: 'locate', onClick: () => seek(st) },
    )
    if (track.type !== 'text') {
      items.push({ label: track.muted ? '取消静音轨道' : '静音轨道', icon: 'mute', onClick: () => dispatchCmd('track.update', { trackId: track.id, muted: !track.muted }).catch(() => {}) })
    }
    items.push({ label: track.locked ? '解锁轨道' : '锁定轨道', icon: 'lock', onClick: () => dispatchCmd('track.update', { trackId: track.id, locked: !track.locked }).catch(() => {}) })
    openMenu(ev, items)
  }

  function openTrackMenu(ev, track) {
    const items = []
    if (track.type !== 'text') {
      items.push({ label: track.muted ? '取消静音这一轨' : '静音这一轨', icon: 'mute', onClick: () => dispatchCmd('track.update', { trackId: track.id, muted: !track.muted }).catch(() => {}) })
    }
    items.push({ label: track.hidden ? '显示这一轨' : '隐藏这一轨', icon: track.hidden ? 'eyeOff' : 'eye', onClick: () => dispatchCmd('track.update', { trackId: track.id, hidden: !track.hidden }).catch(() => {}) })
    items.push({ label: track.locked ? '解锁这一轨' : '锁定这一轨', icon: 'lock', onClick: () => dispatchCmd('track.update', { trackId: track.id, locked: !track.locked }).catch(() => {}) })
    const n = (track.clips || []).length
    if (n) {
      items.push({ divider: true })
      items.push({
        label: `清空这一轨（${n} 个片段）`,
        icon: 'trash',
        danger: true,
        onClick: () => {
          const run = async () => {
            if (typeof ctx.confirm === 'function') {
              let yes = false
              try {
                yes = await ctx.confirm({
                  title: `清空「${track.name || track.id}」？`,
                  desc: `这一轨的 ${n} 个片段会被删掉（一次撤销可以整轨恢复）。`,
                  okText: '清空',
                  cancelText: '取消',
                  danger: true,
                })
              } catch { yes = false }
              if (!yes) return
            }
            await dispatchCmd('track.clear', { trackId: track.id })
          }
          run().catch(() => {})
        },
      })
    }
    openMenu(ev, items)
  }

  function openEmptyMenu(ev) {
    const items = [
      { label: '粘贴片段（到播放头）', icon: 'copy', tip: 'Ctrl+V', disabled: !C.clipboard, onClick: () => { pasteFromClipboard('').catch(() => {}) } },
      { label: '回到开头', icon: 'home', tip: 'Home', onClick: () => seek(0) },
      { label: C.playing ? '暂停' : '播放', icon: C.playing ? 'pause' : 'play', tip: '空格', onClick: () => togglePlay() },
      { divider: true },
      { label: '放大时间轴', icon: 'zoomIn', onClick: () => setZoom(C.pxPerSec * 1.25) },
      { label: '缩小时间轴', icon: 'zoomOut', onClick: () => setZoom(C.pxPerSec / 1.25) },
      { label: '整条适应窗口', icon: 'fitView', onClick: () => fitTimelineZoom() },
      { divider: true },
      { label: C.snap ? '关闭吸附' : '开启吸附', icon: 'magnet', onClick: () => toggleSnap() },
    ]
    openMenu(ev, items)
  }

  // ------------------------------------------------------------------ 绑定

  function bind() {
    injectIcons()
    C.layout = loadLayout()
    applyLayout()
    bindSplitters()
    const go = (m) => Promise.resolve(ctx.setViewMode?.(m)).catch(() => {})

    const cutBtn = $('#btn-cut-studio')
    if (cutBtn) {
      cutBtn.onclick = () => {
        if ((state.viewMode || 'assets') === 'editor') go(state.lastPanesView === 'board' ? 'board' : 'assets')
        else go('editor')
      }
    }
    const mirror = $('#board-to-studio')
    if (mirror) mirror.onclick = () => go('editor')
    const backBtn = $('#cs-btn-back')
    if (backBtn) backBtn.onclick = () => go(state.lastPanesView === 'board' ? 'board' : 'assets')
    const boardBtn = $('#cs-btn-board')
    if (boardBtn) boardBtn.onclick = () => go('board')

    const wide = $('#cs-wide')
    if (wide) {
      wide.onclick = () => {
        C.wide = !C.wide
        try { $('#app')?.classList.toggle('cs-wide', C.wide) } catch { /* ignore */ }
        try { wide.classList.toggle('on', C.wide) } catch { /* ignore */ }
        wide.dataset.tip = C.wide ? '退出全宽（恢复右侧对话区）' : '全宽：暂时收起右侧对话区'
      }
    }

    const autofill = $('#cs-autofill')
    if (autofill) autofill.onclick = () => { doSeed(false).catch(() => {}) }
    const seedBtn = $('#cs-seed')
    if (seedBtn) seedBtn.onclick = () => { doSeed(true).catch(() => {}) }

    const undo = $('#cs-undo')
    if (undo) undo.onclick = () => { dispatchCmd('history.undo', {}).catch(() => {}) }
    const redo = $('#cs-redo')
    if (redo) redo.onclick = () => { dispatchCmd('history.redo', {}).catch(() => {}) }

    const split = $('#cs-split')
    if (split) split.onclick = () => { splitAtPlayhead().catch(() => {}) }
    const del = $('#cs-del')
    if (del) del.onclick = () => { deleteSelected().catch(() => {}) }
    const snapBtn = $('#cs-snap')
    if (snapBtn) {
      snapBtn.classList.toggle('on', C.snap)
      snapBtn.onclick = () => toggleSnap()
    }

    const playBtn = $('#cs-play')
    if (playBtn) playBtn.onclick = () => togglePlay()
    const prevF = $('#cs-prev-frame')
    if (prevF) prevF.onclick = () => seek(C.playheadUs - Math.round(1e6 / (Number(C.doc?.fps) || 30)))
    const nextF = $('#cs-next-frame')
    if (nextF) nextF.onclick = () => seek(C.playheadUs + Math.round(1e6 / (Number(C.doc?.fps) || 30)))

    const zoom = $('#cs-zoom')
    if (zoom) {
      zoom.oninput = (ev) => {
        const v = Number(ev?.target?.value ?? zoom.value)
        if (Number.isFinite(v)) setZoom(v)
      }
    }
    const zIn = $('#cs-zoom-in')
    if (zIn) zIn.onclick = () => setZoom(C.pxPerSec * 1.25)
    const zOut = $('#cs-zoom-out')
    if (zOut) zOut.onclick = () => setZoom(C.pxPerSec / 1.25)
    const zFit = $('#cs-zoom-fit')
    if (zFit) zFit.onclick = () => fitTimelineZoom()

    // 顶栏「导出剪映草稿」：真调 timeline:exportDraft，出结果浮层（含未写入项清单）
    const expBtn = $('#cs-export')
    if (expBtn) {
      expBtn.disabled = false
      expBtn.onclick = () => { panels.exportDraft().catch(() => {}) }
    }
    const expClose = $('#cs-export-close')
    if (expClose) expClose.onclick = () => { const er = $('#cs-export-result'); if (er) er.hidden = true }

    // 预览区：适应窗口（真缩放/动效重算）+ Ctrl+滚轮缩放预览 + 双击复位
    const fitBtn = $('#cs-fit')
    if (fitBtn) fitBtn.onclick = () => resetPreviewZoom()
    const stage = $('#cs-stage')
    if (stage?.addEventListener) {
      stage.addEventListener('wheel', (ev) => {
        if (!ev.ctrlKey) return
        try { ev.preventDefault() } catch { /* ignore */ }
        const before = Number(C.previewZoom) || 1
        C.previewZoom = clamp(Math.round(before * (ev.deltaY < 0 ? 1.12 : 0.89) * 100) / 100, 1, 3)
        stage.dataset.zoom = String(C.previewZoom)
        syncPreview(true)
      }, { passive: false })
      stage.addEventListener('dblclick', () => resetPreviewZoom())
    }

    // 时间线滚轮：Ctrl+滚轮缩放；普通滚轮横向滚动；滚动时收起右键菜单
    const sc = $('#cs-scroll')
    if (sc?.addEventListener) {
      sc.addEventListener('wheel', (ev) => {
        if (!C.doc) return
        if (ev.ctrlKey) {
          try { ev.preventDefault() } catch { /* ignore */ }
          const before = C.pxPerSec
          let mx = 0
          try {
            const r = sc.getBoundingClientRect()
            mx = Math.max(0, (Number(ev.clientX) || r.left) - r.left)
          } catch { /* ignore */ }
          const anchorUs = (((Number(sc.scrollLeft) || 0) + mx) / before) * 1e6
          setZoom(before * (ev.deltaY < 0 ? 1.15 : 0.87))
          try { sc.scrollLeft = Math.max(0, (anchorUs / 1e6) * C.pxPerSec - mx) } catch { /* ignore */ }
        } else if (ev.deltaY && Math.abs(ev.deltaY) > Math.abs(ev.deltaX || 0)) {
          try { ev.preventDefault() } catch { /* ignore */ }
          sc.scrollLeft = Math.max(0, (Number(sc.scrollLeft) || 0) + ev.deltaY)
        }
      }, { passive: false })
      sc.addEventListener('scroll', () => { if (C.menu) closeMenu() })
    }

    const ruler = $('#cs-ruler')
    if (ruler) {
      ruler.onclick = (ev) => seekFromClientX(ev?.clientX)
      ruler.oncontextmenu = (ev) => {
        try { ev?.preventDefault?.(); ev?.stopPropagation?.() } catch { /* ignore */ }
        openEmptyMenu(ev)
      }
    }

    const dnode = docOf()
    void dnode

    if (typeof window !== 'undefined' && window?.addEventListener) {
      try {
        window.addEventListener('keydown', (ev) => {
          try { handleKey(ev) } catch { /* ignore */ }
        })
      } catch { /* ignore */ }
    }

    const pill = $('#cs-agent-pill')
    if (pill) {
      pill.onclick = () => {
        C.agentLogOpen = !C.agentLogOpen
        const log = $('#cs-agent-log')
        if (log) log.hidden = !C.agentLogOpen
        renderAgentLog()
      }
    }
    const apBtn = $('#cs-agent-approve')
    if (apBtn) {
      apBtn.onclick = () => {
        showConfirmButtons(false)
        C.pendingConfirm = null
        paintAgentBar()
        try { Promise.resolve(api.editorApprove?.(state.project?.id)).catch(() => {}) } catch { /* ignore */ }
      }
    }
    const skBtn = $('#cs-agent-skip')
    if (skBtn) {
      skBtn.onclick = () => {
        showConfirmButtons(false)
        C.pendingConfirm = null
        paintAgentBar()
        try { Promise.resolve(api.editorSkip?.(state.project?.id)).catch(() => {}) } catch { /* ignore */ }
      }
    }
    try {
      api.onAgentEvent?.((ev) => {
        try { onAgentEvent(ev) } catch { /* ignore */ }
      })
    } catch { /* 老版本 preload 没这个通道 */ }

    try {
      api.onTimelineChanged?.((ev) => {
        try { onRemoteChange(ev) } catch { /* ignore */ }
      })
    } catch { /* 老版本 preload 没这个通道 */ }
  }

  return {
    bind,
    applyMode,
    open,
    hide,
    sync,
    paint,
    dispatchCmd,
    seed: doSeed,
    isOpen: () => (state.viewMode || 'assets') === 'editor',
    getState: () => C,
    set onPainted(fn) { onPainted = typeof fn === 'function' ? fn : null },
    get onPainted() { return onPainted },
    fmtClock,
    // 给测试 / Step 4 用的显式动作入口（与按钮/快捷键走同一实现）
    selectClip,
    seek,
    splitAtPlayhead,
    deleteSelected,
    togglePlay,
    setAssetTab,
    handleKey,
    syncPreview,
    onRemoteChange,
    panels,
    setLibCat: (cat) => panels.setLibCat(cat),
    renderAssets,
    renderInspector,
    resetPreviewZoom,
    setLayout,
    getLayout: () => ({ ...C.layout }),
    applyLayout,
    setFilmFrame: (file, t, url) => {
      const f = String(file || '')
      if (!f || !url) return
      const tv = Math.max(0, Math.round(Number(t) * 5) / 5)
      C.film.set(`${f}@${tv.toFixed(1)}`, String(url))
    },
    selectTransition,
    makeTransitionNode,
    setWaveformPeaks: (file, peaks) => { if (file && Array.isArray(peaks)) C.waves.set(String(file), peaks.slice()) },
    openMenu,
    closeMenu,
    setZoom,
    toggleSnap,
    ensurePlayheadVisible,
    totalUs,
  }
}
