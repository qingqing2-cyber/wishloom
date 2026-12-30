/**
 * Step 3 红光测试：剪辑工作台 —— 时间线渲染 / 预览 / 手动剪辑（分割、删除、移动、裁剪、缩放）/ 保存反馈（2026-12-25）
 *
 * 用迷你假 DOM 驱动 mountCutStudio，不依赖 Electron/浏览器；
 * 写操作只认 api.timelineDispatch（与剪辑师 Agent 同一条命令总线）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

const mod = await import('../renderer/cut-studio.js').catch(() => ({}))
const { mountCutStudio, clipAt, subtitleAt, videoClipAt, rulerStepSec, snapUs } = mod

// ------------------------------------------------------------------ 迷你 DOM

class FNode {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase()
    this.children = []
    this.parentNode = null
    this.id = ''
    this.className = ''
    this.dataset = {}
    this.style = {}
    this.attrs = {}
    this._text = ''
    this._html = ''
    this.hidden = false
    this.disabled = false
    this.checked = false
    this.value = ''
    this.title = ''
    this.src = ''
    this._events = {}
    this._plays = 0
    this._pauses = 0
    this.onclick = null
    this.onchange = null
    this.oninput = null
    this.scrollLeft = 0
    this.scrollTop = 0
    this.clientWidth = 800
    this.clientHeight = 300
  }
  get textContent() { return this._text }
  set textContent(v) { this._text = String(v ?? ''); this.children = [] }
  get innerHTML() { return this._html }
  set innerHTML(v) { this._html = String(v ?? ''); if (!v) this.children = [] }
  get classList() {
    const self = this
    const set = () => new Set(String(self.className || '').split(/\s+/).filter(Boolean))
    return {
      add(...cs) { const s = set(); cs.forEach((c) => s.add(c)); self.className = [...s].join(' ') },
      remove(...cs) { const s = set(); cs.forEach((c) => s.delete(c)); self.className = [...s].join(' ') },
      toggle(c, f) { const s = set(); const on = f === undefined ? !s.has(c) : Boolean(f); if (on) s.add(c); else s.delete(c); self.className = [...s].join(' '); return on },
      contains(c) { return set().has(c) },
    }
  }
  appendChild(c) { if (c) { c.parentNode = this; this.children.push(c) } return c }
  append(...cs) { cs.forEach((c) => this.appendChild(c)) }
  remove() {
    const p = this.parentNode
    if (p) p.children = p.children.filter((x) => x !== this)
    this.parentNode = null
  }
  removeChild(c) { this.children = this.children.filter((x) => x !== c); return c }
  addEventListener(ev, fn) { (this._events[ev] ||= []).push(fn) }
  removeEventListener(ev, fn) { this._events[ev] = (this._events[ev] || []).filter((f) => f !== fn) }
  querySelectorAll(sel) {
    const out = []
    const match = (n) => {
      const s = String(sel || '').trim()
      if (s.startsWith('.')) return String(n.className || '').split(/\s+/).includes(s.slice(1))
      if (s.startsWith('#')) return n.id === s.slice(1)
      return n.tagName.toLowerCase() === s.toLowerCase()
    }
    const walk = (n) => { for (const c of n.children) { if (match(c)) out.push(c); walk(c) } }
    walk(this)
    return out
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null }
  setAttribute(k, v) { this.attrs[k] = String(v) }
  getAttribute(k) { return this.attrs[k] ?? null }
  removeAttribute(k) { delete this.attrs[k]; if (k === 'src') this.src = '' }
  getBoundingClientRect() { return { left: 0, top: 0, right: this.clientWidth, bottom: this.clientHeight, width: this.clientWidth, height: this.clientHeight } }
  focus() {}
  play() { this._plays += 1; return Promise.resolve() }
  pause() { this._pauses += 1 }
  load() {}
  closest() { return null }
}

const ALL_IDS = [
  'app', 'cut-studio', 'cards', 'tabs', 'tab-toolbar', 'board-pane',
  'btn-cut-studio', 'btn-board-mode', 'board-to-studio', 'cs-btn-back', 'cs-btn-board',
  'cs-wide', 'cs-proj', 'cs-save', 'cs-empty', 'cs-empty-sub', 'cs-autofill', 'cs-agent-start',
  'cs-undo', 'cs-redo', 'cs-split', 'cs-del', 'cs-snap', 'cs-seed',
  'cs-video', 'cs-sub', 'cs-stage', 'cs-assets', 'cs-assets-tabs', 'cs-assets-list', 'cs-insp',
  'cs-ruler', 'cs-lanes', 'cs-heads', 'cs-playhead', 'cs-cur', 'cs-dur', 'cs-play', 'cs-zoom',
  'cs-agent', 'cs-agent-pill', 'cs-agent-now', 'cs-agent-log', 'cs-follow', 'cs-hint', 'cs-tl',
  'cs-scroll', 'cs-inner', 'cs-zoom-in', 'cs-zoom-out', 'cs-zoom-fit', 'cs-prev-frame', 'cs-next-frame',
  'cs-fit', 'cs-big',
]

function sampleDoc() {
  return {
    version: 1, projectId: 'p1', chapterId: 'ch1', width: 1080, height: 1920, fps: 30, revision: 3,
    tracks: [
      { id: 'V1', type: 'video', name: '主视频', locked: false, muted: false, hidden: false, clips: [
        { id: 'v_EP01-S01', trackId: 'V1', kind: 'video', name: 'EP01-S01', material: { shotId: 'EP01-S01', file: 'v/s1.mp4', sourceDurationUs: 3_000_000 }, sourceInUs: 0, targetStartUs: 0, targetDurationUs: 3_000_000, speed: 1, volume: 1, text: null },
        { id: 'v_EP01-S02', trackId: 'V1', kind: 'video', name: 'EP01-S02', material: { shotId: 'EP01-S02', file: 'v/s2.mp4', sourceDurationUs: 2_000_000 }, sourceInUs: 0, targetStartUs: 3_000_000, targetDurationUs: 2_000_000, speed: 1, volume: 1, text: null },
      ] },
      { id: 'V2', type: 'video', name: '叠加', locked: false, muted: false, hidden: false, clips: [] },
      { id: 'T1', type: 'text', name: '字幕', locked: false, muted: false, hidden: false, clips: [
        { id: 't_s1', trackId: 'T1', kind: 'text', name: '第一句', material: { shotId: 'EP01-S01', file: '', sourceDurationUs: 0 }, sourceInUs: 0, targetStartUs: 0, targetDurationUs: 2_500_000, speed: 1, volume: 1, text: { content: '第一句台词' } },
        { id: 't_s2', trackId: 'T1', kind: 'text', name: '第二句', material: { shotId: 'EP01-S02', file: '', sourceDurationUs: 0 }, sourceInUs: 0, targetStartUs: 3_000_000, targetDurationUs: 2_000_000, speed: 1, volume: 1, text: { content: '第二句台词' } },
      ] },
      { id: 'A1', type: 'audio', name: '配音', locked: false, muted: false, hidden: false, clips: [] },
      { id: 'A2', type: 'audio', name: '音乐', locked: false, muted: false, hidden: false, clips: [] },
    ],
  }
}

function setup(overrides = {}) {
  const nodes = {}
  for (const id of ALL_IDS) {
    const n = new FNode(id === 'cs-zoom' ? 'input' : 'div')
    n.id = id
    if (id === 'cs-zoom') n.value = '40'
    nodes[id] = n
  }
  const doc = {
    createElement: (tag) => new FNode(tag),
    getElementById: (id) => nodes[id] || null,
    activeElement: null,
  }
  globalThis.document = doc
  globalThis.window = { addEventListener() {}, removeEventListener() {} }

  const $ = (sel) => {
    const m = /^#([\w-]+)$/.exec(String(sel))
    return m ? (nodes[m[1]] || null) : null
  }
  const state = {
    project: {
      id: 'p1', title: '测试剧', aspectRatio: '9:16',
      chapters: [{ id: 'ch1', name: '第1集' }],
      shots: [
        { id: 'EP01-S01', chapterId: 'ch1', duration: 3, video: { versions: [{ n: 1, file: 'v/s1.mp4' }], current: 1 }, subtitle: '第一句台词', audio: { versions: [{ n: 1, file: 'a/s1.wav' }], current: 1 } },
        { id: 'EP01-S02', chapterId: 'ch1', duration: 2, video: { versions: [{ n: 1, file: 'v/s2.mp4' }], current: 1 }, subtitle: '第二句台词' },
      ],
    },
    chapterId: 'ch1',
    viewMode: 'editor',
    lastPanesView: 'assets',
  }
  const apiCalls = []
  let currentDoc = sampleDoc()
  let rev = currentDoc.revision
  const api = {
    mediaUrl: (abs) => `manju://abs/${String(abs).replace(/\\/g, '/')}`,
    timelineRead: async () => ({ ok: true, data: { exists: true, doc: structuredClone(currentDoc), revision: rev, canUndo: false, canRedo: false, undoEntries: [] } }),
    timelineSeed: async () => ({ ok: true, data: { ok: true, seeded: true, revision: 1, doc: sampleDoc(), canUndo: false, canRedo: false, undoEntries: [] } }),
    timelineDispatch: async (pid, cid, req) => {
      apiCalls.push(['dispatch', pid, cid, req.command, req.args, req.baseRevision])
      rev += 1
      return { ok: true, data: { ok: true, command: req.command, revision: rev, changedClipIds: [], summary: `做了 ${req.command}`, doc: structuredClone(currentDoc), canUndo: true, canRedo: false, undoEntries: [{ step: 1, command: req.command, actor: 'user', summary: `做了 ${req.command}`, at: Date.now() }] } }
    },
    onTimelineChanged: () => () => {},
  }
  const toasts = []
  const ctx = {
    api, state, $, toast: (t, k) => toasts.push([t, k || 'info']),
    absOf: (rel) => `E:/proj/${rel}`,
    setViewMode: () => Promise.resolve({ ok: true }),
    confirm: async () => true,
    ...overrides,
  }
  const s = mountCutStudio(ctx)
  s.bind()
  return { s, ctx, nodes, apiCalls, state, toasts, doc }
}

const findAll = (root, cls) => root.querySelectorAll(`.${cls}`)

// ------------------------------------------------------------------ 纯函数

test('T1. 纯函数：clipAt / videoClipAt / subtitleAt / rulerStepSec / snapUs', () => {
  assert.ok(clipAt, 'cut-studio.js 应导出 clipAt 等纯函数')
  const doc = sampleDoc()
  const v1 = doc.tracks.find((t) => t.id === 'V1')
  assert.equal(clipAt(v1, 0)?.id, 'v_EP01-S01', '0 秒命中第一段')
  assert.equal(clipAt(v1, 2_999_999)?.id, 'v_EP01-S01')
  assert.equal(clipAt(v1, 3_000_000)?.id, 'v_EP01-S02', '边界归后一段')
  assert.equal(clipAt(v1, 5_000_000), null)
  assert.equal(videoClipAt(doc, 3_500_000)?.id, 'v_EP01-S02')
  assert.equal(subtitleAt(doc, 1_000_000), '第一句台词')
  assert.equal(subtitleAt(doc, 2_800_000), null, '字幕间隙不显示')
  assert.equal(subtitleAt(doc, 4_000_000), '第二句台词')
  const step = rulerStepSec(40)
  assert.ok([1, 2, 5, 10, 15, 30, 60].includes(step), `rulerStepSec(40) 应该是好读的整数秒，实际 ${step}`)
  // 吸附：阈值内取最近目标；阈值外保持原值；目标为空不吸
  assert.equal(snapUs(1_980_000, [2_000_000], 50_000), 2_000_000, '差 20ms 吸到 2s')
  assert.equal(snapUs(1_900_000, [2_000_000], 50_000), 1_900_000, '差 100ms 超出阈值不吸')
  assert.equal(snapUs(1_234_000, [], 50_000), 1_234_000)
})

// ------------------------------------------------------------------ 渲染

test('T2. 打开已有时间线：按 doc 渲染轨道头/轨道/片段位置宽度/标尺/总时长/工程名', async () => {
  assert.ok(mountCutStudio, 'cut-studio.js 尚未实现')
  const h = setup()
  await h.s.open()
  assert.equal(h.nodes['cs-empty'].hidden, true, '有 doc 不显示空态')
  assert.equal(h.nodes['cs-heads'].children.length, 5, '5 条轨各有一个轨道头')
  assert.equal(h.nodes['cs-lanes'].children.length, 5, '5 条轨道')
  const v1Lane = h.nodes['cs-lanes'].children[0]
  const videoClips = findAll(v1Lane, 'cs-clip')
  assert.equal(videoClips.length, 2, 'V1 渲染出 2 个视频片段')
  assert.equal(videoClips[0].style.left, '0px')
  assert.equal(videoClips[0].style.width, '120px', '3s × 40px/s = 120px')
  assert.equal(videoClips[1].style.left, '120px')
  assert.equal(videoClips[1].style.width, '80px')
  const t1Lane = h.nodes['cs-lanes'].children[2]
  assert.equal(findAll(t1Lane, 'cs-clip').length, 2, 'T1 字幕轨 2 条')
  assert.equal(h.nodes['cs-dur'].textContent, '00:05.00', '总时长 5s')
  assert.ok(h.nodes['cs-proj'].textContent.includes('第1集'), '顶栏显示章节')
  assert.ok(/4 个片段/.test(h.nodes['cs-proj'].textContent), '顶栏带片段数（V1 两段 + T1 两条 = 4）')
  assert.ok(h.nodes['cs-ruler'].children.length > 0, '标尺有刻度')
  globalThis.document = undefined
})

test('T3. 选中片段、分割、删除、缩放都走 timeline:dispatch 且参数正确', async () => {
  const h = setup()
  await h.s.open()
  // 点第一个片段选中
  const firstClipNode = findAll(h.nodes['cs-lanes'].children[0], 'cs-clip')[0]
  firstClipNode.onclick?.({ stopPropagation() {} })
  const st = h.s.getState()
  assert.equal(st.selectedClipId, 'v_EP01-S01', '点片段要选中')
  assert.ok(findAll(h.nodes['cs-insp'], 'cs-insp-title').length >= 1 || h.nodes['cs-insp'].textContent.includes('EP01-S01'), '属性面板显示选中片段')

  // 播放头移到 1.5s → 分割
  h.s.seek(1_500_000)
  await h.s.splitAtPlayhead()
  let d = h.apiCalls.at(-1)
  assert.equal(d[3], 'clip.split')
  assert.deepEqual(d[4], { clipId: 'v_EP01-S01', atUs: 1_500_000 })

  // 播放头在片段外分割：报提示不调 IPC
  const before = h.apiCalls.length
  h.s.seek(4_500_000)
  await h.s.splitAtPlayhead()
  assert.equal(h.apiCalls.length, before, '分割点不在选中片段内不能发命令')
  assert.ok(h.toasts.at(-1)[1] === 'warn')

  // 删除选中片段
  await h.s.deleteSelected()
  d = h.apiCalls.at(-1)
  assert.equal(d[3], 'clip.remove')
  assert.deepEqual(d[4], { clipId: 'v_EP01-S01' })

  // 缩放：pxPerSec 从 40 调到 80 后重画宽度翻倍
  await h.s.open() // 重新对齐文档（stub dispatch 不改变 currentDoc）
  h.nodes['cs-zoom'].value = '80'
  h.nodes['cs-zoom'].oninput?.({ target: { value: '80' } })
  const v1Lane = h.nodes['cs-lanes'].children[0]
  assert.equal(findAll(v1Lane, 'cs-clip')[0].style.width, '240px', '放大到 80px/s 后 3s = 240px')
  globalThis.document = undefined
})

test('T4. 预览：播放头所在片段切 video.src（manju://），字幕叠层跟着播放头显示/隐藏，播放/暂停切换', async () => {
  const h = setup()
  await h.s.open()
  h.s.seek(500_000)
  const v = h.nodes['cs-video']
  assert.equal(v.dataset.clip, 'v_EP01-S01', '0.5s 在 V1 第一段')
  assert.ok(String(v.src).includes('manju://') && String(v.src).includes('v/s1.mp4'), 'src 走 manju:// 媒体协议')
  assert.ok(Math.abs(v.currentTime - 0.5) < 0.001, 'video.currentTime 对齐成片位置')
  assert.equal(h.nodes['cs-sub'].hidden, false)
  assert.equal(h.nodes['cs-sub'].textContent, '第一句台词')

  h.s.seek(3_500_000)
  assert.equal(v.dataset.clip, 'v_EP01-S02', '3.5s 切到第二段')
  assert.ok(String(v.src).includes('v/s2.mp4'))
  assert.equal(h.nodes['cs-sub'].textContent, '第二句台词')
  assert.equal(h.nodes['cs-cur'].textContent, '00:03.50')

  h.s.seek(2_800_000)
  assert.equal(h.nodes['cs-sub'].hidden, true, '无字幕区段隐藏字幕层')

  // 播放切换（不跑 rAF 帧）
  h.s.seek(0)
  h.s.togglePlay()
  assert.equal(h.s.getState().playing, true)
  assert.ok(v._plays >= 1, '播放时 video.play() 被调')
  assert.equal(h.nodes['cs-play'].dataset.state, 'playing')
  h.s.togglePlay()
  assert.equal(h.s.getState().playing, false)
  assert.ok(v._pauses >= 1)
  assert.equal(h.nodes['cs-play'].dataset.state, 'paused')
  globalThis.document = undefined
})

test('T5. 键盘：S 分割 / Delete 删除 / Ctrl+Z 撤销 / 空格播放；在输入框里打字不抢键', async () => {
  const h = setup()
  await h.s.open()
  h.s.getState().selectedClipId = 'v_EP01-S01'
  h.s.seek(1_000_000)
  h.s.handleKey({ key: 's', ctrlKey: false, metaKey: false, preventDefault() {} })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.apiCalls.at(-1)[3], 'clip.split')

  h.s.handleKey({ key: 'Delete', ctrlKey: false, metaKey: false, preventDefault() {} })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.apiCalls.at(-1)[3], 'clip.remove')

  h.s.handleKey({ key: 'z', ctrlKey: true, metaKey: false, preventDefault() {} })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.apiCalls.at(-1)[3], 'history.undo')

  // 焦点在输入框：不处理
  globalThis.document.activeElement = { tagName: 'INPUT' }
  const n = h.apiCalls.length
  assert.equal(h.s.handleKey({ key: 's', ctrlKey: false, metaKey: false, preventDefault() {} }), false, '输入框里按 S 不能当分割')
  assert.equal(h.apiCalls.length, n)
  globalThis.document.activeElement = null
  globalThis.document = undefined
})

test('T6. 命令成功后有「已保存」反馈、撤销按钮变为可用；接线补充：app.js 给工作台传了 absOf', async () => {
  const h = setup()
  await h.s.open()
  h.s.getState().selectedClipId = 'v_EP01-S01'
  await h.s.deleteSelected()
  assert.equal(h.nodes['cs-save'].textContent, '已保存')
  assert.equal(h.nodes['cs-undo'].disabled, false, 'dispatch 返回 canUndo:true 后撤销按钮可用')

  const app = read('renderer/app.js')
  const mountAt = app.indexOf('cutStudio = mountCutStudio({')
  assert.ok(mountAt > 0)
  const mountBlock = app.slice(mountAt, app.indexOf('})', mountAt))
  assert.match(mountBlock, /\babsOf\b/, 'mountCutStudio 的 ctx 要传 absOf（预览把相对路径转绝对路径）')
  globalThis.document = undefined
})
