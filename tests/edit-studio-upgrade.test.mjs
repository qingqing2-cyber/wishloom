/**
 * 剪辑台第二轮升级（2026-12-25 v3）验收测试：
 *   ① 顶栏/控制条改纯图标（SVG 注入、无文字、data-tip 悬停提示、HTML 不再用原生 title）
 *   ② 素材列表镜头：有分镜图用图；没图先用胶片占位，视频首帧抽出来缓存后回填 <img>
 *   ③ 右键菜单：素材卡 / 时间线片段 / 轨道头 / 时间线空白 四类，点击的动作真发 timeline:dispatch
 *   ④ Ctrl+滚轮缩放时间线、普通滚轮横向滚动、吸附开关、播放跟随滚动函数
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')
const { mountCutStudio } = await import('../renderer/cut-studio.js').catch(() => ({}))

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
    this.onclick = null
    this.onchange = null
    this.oninput = null
    this.oncontextmenu = null
    this.scrollLeft = 0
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
  remove() { const p = this.parentNode; if (p) p.children = p.children.filter((x) => x !== this); this.parentNode = null }
  addEventListener(ev, fn) { (this._events[ev] ||= []).push(fn) }
  removeEventListener() {}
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
  getBoundingClientRect() { return { left: 0, top: 0, width: 200, height: 120 } }
  focus() {}
  play() { return Promise.resolve() }
  pause() {}
  load() {}
  contains() { return false }
}

const IDS = [
  'app', 'cut-studio', 'cards', 'tabs', 'tab-toolbar', 'board-pane', 'cs-menu',
  'btn-cut-studio', 'btn-board-mode', 'board-to-studio', 'cs-btn-back', 'cs-btn-board',
  'cs-wide', 'cs-proj', 'cs-save', 'cs-empty', 'cs-empty-sub', 'cs-autofill',
  'cs-undo', 'cs-redo', 'cs-split', 'cs-del', 'cs-snap', 'cs-seed',
  'cs-video', 'cs-sub', 'cs-stage', 'cs-assets', 'cs-assets-tabs', 'cs-assets-list', 'cs-insp',
  'cs-ruler', 'cs-lanes', 'cs-heads', 'cs-playhead', 'cs-cur', 'cs-dur', 'cs-play', 'cs-zoom',
  'cs-agent', 'cs-agent-pill', 'cs-agent-now', 'cs-agent-log', 'cs-follow', 'cs-hint', 'cs-tl',
  'cs-scroll', 'cs-inner', 'cs-zoom-in', 'cs-zoom-out', 'cs-zoom-fit', 'cs-prev-frame', 'cs-next-frame',
  'cs-fit', 'cs-agent-approve', 'cs-agent-skip',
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
      { id: 'T1', type: 'text', name: '字幕', locked: false, muted: false, hidden: false, clips: [] },
      { id: 'A1', type: 'audio', name: '配音', locked: false, muted: false, hidden: false, clips: [] },
      { id: 'A2', type: 'audio', name: '音乐', locked: false, muted: false, hidden: false, clips: [] },
    ],
  }
}

function setup() {
  const nodes = {}
  for (const id of IDS) {
    const n = new FNode(id === 'cs-zoom' ? 'input' : 'div')
    n.id = id
    if (id === 'cs-zoom') n.value = '40'
    if (id === 'cs-menu') n.hidden = true
    nodes[id] = n
  }
  const docStub = { createElement: (tag) => new FNode(tag), getElementById: (id) => nodes[id] || null, activeElement: null }
  globalThis.document = docStub
  globalThis.window = { addEventListener() {}, removeEventListener() {}, innerWidth: 1280, innerHeight: 800 }
  const $ = (sel) => { const m = /^#([\w-]+)$/.exec(String(sel)); return m ? (nodes[m[1]] || null) : null }
  const state = {
    project: {
      id: 'p1', title: '升级测试', aspectRatio: '9:16',
      chapters: [{ id: 'ch1', name: '第1集' }],
      shots: [
        { id: 'EP01-S01', chapterId: 'ch1', duration: 3, image: 'img/s1.png', video: { versions: [{ n: 1, file: 'v/s1.mp4' }], current: 1 }, subtitle: '第一句台词', audio: { versions: [{ n: 1, file: 'a/s1.wav' }], current: 1 } },
        { id: 'EP01-S02', chapterId: 'ch1', duration: 2, video: { versions: [{ n: 1, file: 'v/s2.mp4' }], current: 1 }, subtitle: '第二句台词' },
        { id: 'EP01-S07', chapterId: 'ch1', duration: 4, video: { versions: [{ n: 1, file: 'v/s7.mp4' }], current: 1 } },
      ],
    },
    chapterId: 'ch1', viewMode: 'editor', lastPanesView: 'assets',
  }
  const apiCalls = []
  let rev = 3
  const api = {
    mediaUrl: (abs) => `manju://abs/${abs}`,
    timelineRead: async () => ({ ok: true, data: { exists: true, doc: sampleDoc(), revision: rev, canUndo: false, canRedo: false, undoEntries: [] } }),
    timelineSeed: async () => ({ ok: true, data: { ok: true, seeded: true, revision: 1, doc: sampleDoc(), canUndo: false, canRedo: false } }),
    timelineDispatch: async (pid, cid, req) => {
      apiCalls.push(['dispatch', pid, cid, req.command, req.args])
      rev += 1
      return { ok: true, data: { ok: true, command: req.command, revision: rev, changedClipIds: [], summary: 'ok', doc: sampleDoc(), canUndo: true, canRedo: false, undoEntries: [] } }
    },
    onTimelineChanged: () => () => {},
    onAgentEvent: () => () => {},
  }
  const toasts = []
  const ctx = {
    api, state, $, toast: (t, k) => toasts.push([t, k || 'info']),
    absOf: (rel) => `E:/proj/${rel}`,
    curFileOf: (v) => (typeof v === 'string' ? v : v?.versions?.length ? (v.versions.find((x) => x.n === v.current) || v.versions.at(-1)).file : ''),
    setViewMode: () => Promise.resolve({ ok: true }),
    confirm: async () => true,
  }
  const s = mountCutStudio(ctx)
  s.bind()
  return { s, ctx, nodes, apiCalls, state, toasts }
}

const findAll = (root, cls) => root.querySelectorAll(`.${cls}`)
const clickItem = (menu, text) => {
  const item = menu.children.find((c) => String(c.className).includes('cs-menu-item') && c.children.some((k) => String(k.textContent).includes(text)))
  assert.ok(item, `菜单里找不到「${text}」这一项`)
  item.onclick?.()
  return item
}

test('U1. 顶栏/控制条改纯图标：SVG 注入、按钮本身没文字、data-tip 在（HTML 不再用原生 title 双提示）', async () => {
  const html = read('renderer/index.html')
  const bar = html.slice(html.indexOf('<div class="cs-bar">'), html.indexOf('<div class="cs-agent"'))
  for (const id of ['cs-undo', 'cs-redo', 'cs-split', 'cs-del', 'cs-snap', 'cs-wide', 'cs-seed', 'cs-btn-board', 'cs-btn-back']) {
    const at = bar.indexOf(`id="${id}"`)
    assert.ok(at > 0, `顶栏缺按钮 ${id}`)
    const tag = bar.slice(bar.lastIndexOf('<button', at), bar.indexOf('>', at) + 1)
    assert.match(tag, /cs-iconbtn/, `${id} 要带 cs-iconbtn`)
    assert.match(tag, /data-tip="[^"]+"/, `${id} 要有 data-tip 悬停提示`)
    assert.ok(!/\stitle=/.test(tag), `${id} 不要再用原生 title（会和自绘气泡重复弹）`)
  }
  // 行内「剪辑台」切换按钮仍是文字（在 #tabs 行里，不归工具条）
  assert.match(html, /id="btn-cut-studio"[^>]*>剪辑台<\/button>/)

  const h = setup()
  for (const id of ['cs-undo', 'cs-split', 'cs-snap', 'cs-del', 'cs-seed', 'cs-btn-back', 'cs-prev-frame', 'cs-zoom-in', 'cs-play']) {
    assert.ok(String(h.nodes[id].innerHTML).includes('<svg'), `${id} 绑定时要注入 SVG 图标`)
    assert.ok(String(h.nodes[id].innerHTML).includes('stroke="currentColor"'), '线性图标用 currentColor 跟随主题色')
    assert.equal(h.nodes[id].textContent, '', `${id} 应该是纯图标，没有文字`)
  }
  const css = read('renderer/style.css')
  assert.match(css, /\.cs-tip::after\s*\{[^}]*content:\s*attr\(data-tip\)/s, 'tooltip 要用 data-tip 纯 CSS 气泡')
  assert.match(css, /\.cs-tip:hover::after/, '悬停即显示提示')
  assert.match(css, /\.cs-play\[data-state="playing"\]\s+\.ic-pause/, '播放中显示暂停图标')
  globalThis.document = undefined
})

test('U2. 素材镜头：有分镜图用图；没图先显示胶片占位；首帧缓存后变真图；时间线胶片条同源', async () => {
  const h = setup()
  await h.s.open()
  const cards = () => findAll(h.nodes['cs-assets-list'], 'cs-asset-card')
  assert.ok(cards().length === 3, '镜头页签渲染成 9:16 海报卡（3 个镜头）')
  const card = (sid) => cards().find((b) => b.dataset.shot === sid)
  // EP01-S01 有分镜图
  const p1 = findAll(card('EP01-S01'), 'cs-poster-img')[0]
  assert.ok(p1 && p1.src === 'manju://abs/E:/proj/img/s1.png', '有分镜图时缩略图用分镜图')
  assert.equal(findAll(card('EP01-S01'), 'cs-poster-no')[0].textContent, 'S01', '海报刊左上角印短镜号')
  assert.equal(findAll(card('EP01-S01'), 'cs-poster-dur')[0].textContent, '3.0s', '海报刊右下角印时长')
  // EP01-S02 只有视频：还没抽帧 → 占位（不是空白）
  const ph = findAll(card('EP01-S02'), 'cs-poster-ph')[0]
  assert.ok(ph, '没有分镜图的镜头先用胶片占位')
  assert.ok(String(ph.innerHTML).includes('<svg'), '占位里是胶片图标')
  // 首帧抽出来后（这里直接塞缓存模拟抽帧完成）重新渲染 → 变成 <img>
  h.s.getState().frames.set('v/s2.mp4', 'data:image/jpeg;base64,FAKE')
  h.s.paint()
  const im2 = findAll(card('EP01-S02'), 'cs-poster-img')[0]
  assert.ok(im2 && im2.src === 'data:image/jpeg;base64,FAKE', '首帧缓存到位后素材卡回填真缩略图')
  // 时间线 V1 的第二段（EP01-S02）胶片条也用同一张首帧
  const film = findAll(h.nodes['cs-lanes'], 'cs-clip-film')[1]
  assert.ok(film && String(film.style.backgroundImage).includes('data:image/jpeg;base64,FAKE'), '时间线视频片段的胶片条同源使用首帧')
  globalThis.document = undefined
})

test('U3. 右键菜单：素材卡 / 片段 / 轨道头 / 空白 四类都能弹，点项真发命令', async () => {
  assert.ok(mountCutStudio, 'cut-studio.js 尚未实现')
  const h = setup()
  await h.s.open()
  const ev = { preventDefault() {}, stopPropagation() {}, clientX: 200, clientY: 180 }
  const menu = h.nodes['cs-menu']

  // ① 素材卡右键：加到主轨 + 有配音的镜头有配音项 + 字幕项
  const s01Card = findAll(h.nodes['cs-assets-list'], 'cs-asset-card').find((b) => b.dataset.shot === 'EP01-S01')
  s01Card.oncontextmenu(ev)
  assert.equal(menu.hidden, false, '右键素材卡要弹菜单')
  assert.ok(menu.children.length >= 4)
  clickItem(menu, '加到主轨')
  let d = h.apiCalls.at(-1)
  assert.equal(d[3], 'clip.add')
  assert.equal(d[4].trackId, 'V1')
  assert.equal(d[4].shotId, 'EP01-S01')
  assert.equal(menu.hidden, true, '点完菜单要收起')

  s01Card.oncontextmenu(ev)
  clickItem(menu, '把台词加成字幕')
  d = h.apiCalls.at(-1)
  assert.equal(d[3], 'subtitle.add')
  assert.equal(d[4].text, '第一句台词')

  // ② 片段右键：复制一份（紧接其后）+ 删除 + 波纹删除
  const v1Clip = findAll(h.nodes['cs-lanes'].children[0], 'cs-clip')[0]
  v1Clip.oncontextmenu(ev)
  assert.equal(menu.hidden, false)
  clickItem(menu, '复制一份')
  d = h.apiCalls.at(-1)
  assert.equal(d[3], 'clip.add')
  assert.equal(d[4].startUs, 3_000_000, '复制品紧接原片段后面')
  assert.equal(d[4].file, 'v/s1.mp4')
  assert.equal(d[4].durationUs, 3_000_000)

  v1Clip.oncontextmenu(ev)
  clickItem(menu, '删除并前移')
  d = h.apiCalls.at(-1)
  assert.equal(d[3], 'clip.remove')
  assert.equal(d[4].clipId, 'v_EP01-S01')
  assert.equal(d[4].ripple, true)

  v1Clip.oncontextmenu(ev)
  clickItem(menu, '锁定轨道')
  d = h.apiCalls.at(-1)
  assert.equal(d[3], 'track.update')
  assert.deepEqual([d[4].trackId, d[4].locked], ['V1', true])

  // ③ 轨道头右键：锁定这一轨
  const head = h.nodes['cs-heads'].children[0]
  head.oncontextmenu(ev)
  assert.equal(menu.hidden, false)
  assert.ok(menu.children.some((c) => c.children.some((k) => String(k.textContent).includes('锁定这一轨'))), '轨道头菜单要有锁定项')
  clickItem(menu, '锁定这一轨')
  d = h.apiCalls.at(-1)
  assert.equal(d[3], 'track.update')
  assert.equal(d[4].locked, true)

  // ④ 空白右键：回到开头
  h.s.seek(1_200_000)
  h.nodes['cs-lanes'].oncontextmenu(ev)
  assert.equal(menu.hidden, false)
  clickItem(menu, '回到开头')
  assert.equal(h.s.getState().playheadUs, 0, '空白处右键 → 回到开头')
  globalThis.document = undefined
})

test('U4. Ctrl+滚轮缩放、普通滚轮横向滚动、吸附开关、播放跟随滚动函数', async () => {
  const h = setup()
  await h.s.open()
  const sc = h.nodes['cs-scroll']
  const wheel = sc._events.wheel?.[0]
  assert.equal(typeof wheel, 'function', '要在 #cs-scroll 上挂滚轮监听')
  wheel({ ctrlKey: true, deltaY: -100, preventDefault() {} })
  assert.ok(h.s.getState().pxPerSec > 40, 'Ctrl+滚轮上滚要放大时间线')
  const zoomed = h.s.getState().pxPerSec
  wheel({ ctrlKey: true, deltaY: 100, preventDefault() {} })
  assert.ok(h.s.getState().pxPerSec < zoomed, 'Ctrl+滚轮下滚要缩小')

  sc.scrollLeft = 0
  wheel({ ctrlKey: false, deltaY: 120, deltaX: 0, preventDefault() {} })
  assert.equal(sc.scrollLeft, 120, '普通滚轮要把时间线横向滚动')

  const before = h.s.getState().snap
  h.s.toggleSnap()
  assert.equal(h.s.getState().snap, !before, '吸附开关要能切换')

  // 播放键：图标随播放态切换成「暂停」图标（icons.js 的 pause，含 <rect>）
  h.s.togglePlay()
  assert.equal(h.nodes['cs-play'].dataset.icon, 'pause', '播放中播放键换暂停图标')
  assert.ok(String(h.nodes['cs-play'].innerHTML).includes('<rect'), '暂停图标是两条竖块')
  h.s.togglePlay()
  assert.equal(h.nodes['cs-play'].dataset.icon, 'play', '暂停后换回播放图标')

  // 播放跟随滚动：播放头跑出视口右侧 → scrollLeft 跟过去
  sc.scrollLeft = 0
  sc.clientWidth = 120
  h.s.seek(5_000_000)
  const px = (5_000_000 / 1e6) * h.s.getState().pxPerSec
  h.s.ensurePlayheadVisible()
  assert.ok(sc.scrollLeft > 0 && sc.scrollLeft <= px, '播放头超出视口时要自动滚动跟随')
  globalThis.document = undefined
})


test('U5. 轨道头菜单：清空整轨走一次 track.clear；隐藏轨道经 track.update + 预览跳过 hidden 轨', async () => {
  const h = setup()
  await h.s.open()
  const ev = { preventDefault() {}, stopPropagation() {}, clientX: 90, clientY: 300 }
  const head = h.nodes['cs-heads'].children[0]
  head.oncontextmenu(ev)
  clickItem(h.nodes['cs-menu'], '清空这一轨')
  await new Promise((r) => setTimeout(r, 20))
  const d = h.apiCalls.at(-1)
  assert.equal(d[3], 'track.clear', '清空整轨要一条 track.clear 命令（一次撤销可恢复），不是逐条 clip.remove')
  assert.deepEqual(d[4], { trackId: 'V1' })

  head.oncontextmenu(ev)
  clickItem(h.nodes['cs-menu'], '隐藏这一轨')
  const d2 = h.apiCalls.at(-1)
  assert.equal(d2[3], 'track.update')
  assert.deepEqual([d2[4].trackId, d2[4].hidden], ['V1', true])

  const { videoClipAt } = await import('../renderer/cut-studio.js')
  const doc = sampleDoc()
  doc.tracks[0].hidden = true
  assert.equal(videoClipAt(doc, 500_000), null, '隐藏的 V1 不参与预览')
  doc.tracks[0].hidden = false
  assert.equal(videoClipAt(doc, 500_000).id, 'v_EP01-S01')
  globalThis.document = undefined
})
