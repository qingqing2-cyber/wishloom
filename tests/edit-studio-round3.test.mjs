/**
 * 第三轮 + 第四轮（照剪映界面补齐）前端 UI 行为测试（2026-12-25）
 *
 * 用迷你假 DOM + **真 applyCommand** 做 timeline:dispatch 模拟：点面板上的按钮/卡片/滑块，
 * 真的走 cut-studio.dispatchCmd → api.timelineDispatch → 模型 applyCommand → 新 doc 回灌 → 再渲染。
 * 这样既证明「按钮接了真命令」，又证明「重画后选中态/参数值与预览样式都对」。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

const { mountCutStudio } = await import('../renderer/cut-studio.js')
const { applyCommand } = await import('../core/timeline/model.js')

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
    this.onclick = null
    this.onchange = null
    this.oninput = null
    this.oncontextmenu = null
    this.clientWidth = 400
    this.clientHeight = 300
    this.scrollLeft = 0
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
  remove() { const p = this.parentNode; if (p) p.children = p.children.filter((x) => x !== this); this.parentNode = null }
  removeChild(c) { this.children = this.children.filter((x) => x !== c); return c }
  addEventListener(ev, fn) { (this._events[ev] ||= []).push(fn) }
  removeEventListener(ev, fn) { this._events[ev] = (this._events[ev] || []).filter((f) => f !== fn) }
  querySelectorAll(sel) {
    const out = []
    const s = String(sel || '').trim()
    const match = (n) => {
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
  play() { return Promise.resolve() }
  pause() {}
  load() {}
  canPlayType() { return '' }
}

const ALL_IDS = [
  'app', 'cut-studio', 'cards', 'tabs', 'tab-toolbar', 'board-pane',
  'btn-cut-studio', 'cs-btn-back', 'cs-btn-board', 'cs-wide', 'cs-proj', 'cs-save', 'cs-empty', 'cs-empty-sub', 'cs-autofill',
  'cs-undo', 'cs-redo', 'cs-split', 'cs-del', 'cs-snap', 'cs-seed', 'cs-export',
  'cs-video', 'cs-sub', 'cs-stage', 'cs-fx-shade', 'cs-assets', 'cs-lib-tabs', 'cs-assets-list', 'cs-insp',
  'cs-ruler', 'cs-lanes', 'cs-heads', 'cs-playhead', 'cs-cur', 'cs-dur', 'cs-play', 'cs-zoom',
  'cs-agent', 'cs-agent-pill', 'cs-agent-now', 'cs-agent-log', 'cs-follow', 'cs-hint', 'cs-tl',
  'cs-scroll', 'cs-inner', 'cs-snapline', 'cs-zoom-in', 'cs-zoom-out', 'cs-zoom-fit', 'cs-prev-frame', 'cs-next-frame',
  'cs-fit', 'cs-menu', 'cs-export-result', 'cs-export-close', 'cs-split-lib', 'cs-split-insp', 'cs-split-mid',
]

const US = 1_000_000

function sampleDoc() {
  return {
    version: 1, projectId: 'p1', chapterId: 'ch1', width: 1080, height: 1920, fps: 30, revision: 3,
    tracks: [
      { id: 'V1', type: 'video', name: '主视频', locked: false, muted: false, hidden: false, clips: [
        { id: 'v_EP01-S01', trackId: 'V1', kind: 'video', name: 'EP01-S01', material: { shotId: 'EP01-S01', file: 'v/s1.mp4', sourceDurationUs: 3 * US }, sourceInUs: 0, targetStartUs: 0, targetDurationUs: 3 * US, speed: 1, volume: 1, opacity: 1, transform: { x: 0, y: 0, scale: 1, rotation: 0, flipH: false, flipV: false }, transitionAfter: null, text: null },
        { id: 'v_EP01-S02', trackId: 'V1', kind: 'video', name: 'EP01-S02', material: { shotId: 'EP01-S02', file: 'v/s2.mp4', sourceDurationUs: 2 * US }, sourceInUs: 0, targetStartUs: 3 * US, targetDurationUs: 2 * US, speed: 1, volume: 1, opacity: 1, transform: { x: 0, y: 0, scale: 1, rotation: 0, flipH: false, flipV: false }, transitionAfter: null, text: null },
      ] },
      { id: 'V2', type: 'video', name: '叠加', locked: false, muted: false, hidden: false, clips: [] },
      { id: 'T1', type: 'text', name: '字幕', locked: false, muted: false, hidden: false, clips: [
        { id: 't_s1', trackId: 'T1', kind: 'text', name: '第一句', material: { shotId: 'EP01-S01', file: '', sourceDurationUs: 0 }, sourceInUs: 0, targetStartUs: 0, targetDurationUs: 2_500_000, speed: 1, volume: 1, text: { content: '第一句台词' } },
      ] },
      { id: 'A1', type: 'audio', name: '配音', locked: false, muted: false, hidden: false, clips: [
        { id: 'a_s1', trackId: 'A1', kind: 'audio', name: '配音1', material: { shotId: 'EP01-S01', file: 'a/s1.wav', sourceDurationUs: 3 * US }, sourceInUs: 0, targetStartUs: 0, targetDurationUs: 3 * US, speed: 1, volume: 1, text: null },
      ] },
      { id: 'A2', type: 'audio', name: '音乐', locked: false, muted: false, hidden: false, clips: [] },
    ],
  }
}

const textOf = (n) => {
  if (!n) return ''
  let out = n._text || ''
  for (const c of n.children || []) out += textOf(c)
  return out
}
const byClass = (root, cls) => root.querySelectorAll('.' + cls)

async function setup(overrides = {}) {
  const nodes = {}
  for (const id of ALL_IDS) {
    const n = new FNode(id === 'cs-zoom' ? 'input' : 'div')
    n.id = id
    if (id === 'cs-zoom') n.value = '40'
    nodes[id] = n
  }
  const doc = { createElement: (tag) => new FNode(tag), getElementById: (id) => nodes[id] || null, activeElement: null }
  globalThis.document = doc
  globalThis.window = { addEventListener() {}, removeEventListener() {} }

  const $ = (sel) => { const m = /^#([\w-]+)$/.exec(String(sel)); return m ? (nodes[m[1]] || null) : null }
  const state = {
    project: {
      id: 'p1', title: '测试剧', aspectRatio: '9:16',
      chapters: [{ id: 'ch1', name: '第1集' }],
      music: [{ name: '雨夜BGM', file: 'm/bgm.mp3', duration: 12 }],
      shots: [
        { id: 'EP01-S01', chapterId: 'ch1', duration: 3, video: { versions: [{ n: 1, file: 'v/s1.mp4' }], current: 1 }, subtitle: '第一句台词', audio: { versions: [{ n: 1, file: 'a/s1.wav' }], current: 1 } },
        { id: 'EP01-S02', chapterId: 'ch1', duration: 2, video: { versions: [{ n: 1, file: 'v/s2.mp4' }], current: 1 }, subtitle: '第二句台词' },
      ],
    },
    chapterId: 'ch1',
    viewMode: 'editor',
    lastPanesView: 'assets',
  }
  const calls = []
  let currentDoc = sampleDoc()
  const api = {
    mediaUrl: (abs) => `manju://abs/${String(abs).replace(/\\/g, '/')}`,
    timelineRead: async () => ({ ok: true, data: { exists: true, doc: structuredClone(currentDoc), revision: currentDoc.revision, canUndo: false, canRedo: false, undoEntries: [] } }),
    timelineSeed: async () => ({ ok: true, data: { ok: true, seeded: true, revision: 1, doc: structuredClone(currentDoc), canUndo: true, canRedo: false } }),
    timelineDispatch: async (pid, cid, req) => {
      calls.push({ command: req.command, args: structuredClone(req.args) })
      try {
        const r = applyCommand(currentDoc, req.command, req.args)
        currentDoc = r.doc
        currentDoc.revision = (Number(currentDoc.revision) || 0) + 1
        return { ok: true, data: { ok: true, command: req.command, revision: currentDoc.revision, changedClipIds: r.changedClipIds, summary: r.summary, doc: structuredClone(currentDoc), canUndo: true, canRedo: false, undoEntries: [{ step: 1, summary: r.summary }] } }
      } catch (e) {
        return { ok: true, data: { ok: false, code: e.code || 'BAD', error: String(e?.message || e), doc: structuredClone(currentDoc), revision: currentDoc.revision } }
      }
    },
    timelineExportDraft: async (pid, cid, opts) => {
      calls.push({ command: 'EXPORT_DRAFT', args: { pid, cid, opts } })
      return { ok: true, data: { ok: true, name: '测试剧-第1集-工作台', dir: 'E:/drafts/测试', seconds: 5, clips: 2, warnings: ['调色仅在工作台预览，未写入剪映草稿'] } }
    },
    jianyingOpen: async (dir) => { calls.push({ command: 'OPEN_DIR', args: dir }) },
    onTimelineChanged: () => () => {},
    onAgentEvent: () => () => {},
  }
  const toasts = []
  const s = mountCutStudio({
    api, state, $, toast: (t, k) => toasts.push([t, k || 'info']),
    absOf: (rel) => `E:/proj/${rel}`, curFileOf: (v) => (typeof v === 'string' ? v : ''),
    setViewMode: () => Promise.resolve({ ok: true }), confirm: async () => true,
    ...overrides,
  })
  s.bind()
  s.applyMode()
  await s.open()
  return { s, nodes, calls, state, toasts, last: () => calls.at(-1) }
}

const tabBtn = (nodes, tabKey) => byClass(nodes['cs-insp'], 'cs-insp-tab').find((b) => b.dataset.tab === tabKey)
const inspCards = (nodes, label) => byClass(nodes['cs-insp'], 'cs-mini-card').find((c) => textOf(c).includes(label))

test('UI1. 左栏 7 个分类图标都能切，画面分类渲染海报墙，音频/文本/动效/滤镜各有真内容', async () => {
  const h = await setup()
  const tabs = h.nodes['cs-lib-tabs'].children
  assert.equal(tabs.length, 7, '7 个分类图标')
  assert.equal(byClass(h.nodes['cs-assets-list'], 'cs-asset-card').length, 2, '默认素材分类渲染 2 张镜头海报卡')

  // 音频：配音组 + 音乐组
  const tabOf = (cat) => tabs.find((b) => b.dataset.cat === cat)
  tabOf('audio').onclick()
  assert.ok(textOf(h.nodes['cs-assets-list']).includes('配音（按镜）'), '音频分类有配音组')
  assert.ok(textOf(h.nodes['cs-assets-list']).includes('雨夜BGM'), '音频分类列出项目音乐')
  // 文本：新建字幕输入框 + 加到播放头
  tabOf('text').onclick()
  const inp = byClass(h.nodes['cs-assets-list'], 'cs-lib-inp')[0]
  assert.ok(inp, '文本分类有新建字幕输入框')
  inp.value = '手写新字幕'
  const addBtn = byClass(h.nodes['cs-assets-list'], 'cs-btn-sm').find((b) => textOf(b).includes('加到播放头'))
  addBtn.onclick()
  await new Promise((r) => setTimeout(r, 10))
  assert.ok(h.calls.some((c) => c.command === 'subtitle.add' && c.args.text === '手写新字幕'), '新建字幕发 subtitle.add')

  // 动效：不选片段也画预设卡并给出提示
  tabOf('anim').onclick()
  assert.ok(byClass(h.nodes['cs-assets-list'], 'cs-mini-card').length >= 5, '动效分类画预设卡')
  assert.ok(textOf(h.nodes['cs-assets-list']).includes('先选中'), '没选片段时提示先选中片段')
  globalThis.document = undefined
})

test('UI2. 选中视频：右栏 5 页签（基础/画面/动效/转场/调节），点动效卡真写 clip.update 并更新预览 transform', async () => {
  const h = await setup()
  h.s.selectClip('v_EP01-S01')
  const tabs = byClass(h.nodes['cs-insp'], 'cs-insp-tab')
  assert.deepEqual(tabs.map((t) => textOf(t)), ['基础', '画面', '动效', '转场', '调节'])

  tabBtn(h.nodes, 'anim').onclick()
  assert.equal(h.nodes['cs-insp'].querySelector('.cs-insp-body').dataset.tab, 'anim')
  // 点「淡入」卡 → clip.update patch.animIn.type='fade'，松手/落盘后重画为 .on
  inspCards(h.nodes, '淡入').onclick()
  await new Promise((r) => setTimeout(r, 10))
  const d = h.last()
  assert.equal(d.command, 'clip.update')
  assert.equal(d.args.patch.animIn.type, 'fade')
  assert.equal(inspCards(h.nodes, '淡入').classList.contains('on'), true, '落盘后动效卡呈选中态')

  // 切到出场分段按钮 → 点「淡出」
  const segBtns = byClass(h.nodes['cs-insp'], 'cs-seg')[0].children
  segBtns[1].onclick() // 出场
  inspCards(h.nodes, '淡出').onclick()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.last().args.patch.animOut.type, 'fadeOut')

  // 播放头在 0s（淡入刚起）→ 预览 opacity < 1、transform 有值
  h.s.seek(10_000)
  const vStyle = h.nodes['cs-video'].style
  assert.ok(vStyle.transform.includes('translate('), '预览 video 的 transform 被采样写入')
  assert.ok(Number(vStyle.opacity) <= 1, '预览透明度按采样写入')
  globalThis.document = undefined
})

test('UI3. 转场页签：单段转场 + 末段拦截 + 应用到全部相邻（transition.applyAll）', async () => {
  const h = await setup()
  h.s.selectClip('v_EP01-S01')
  tabBtn(h.nodes, 'trans').onclick()
  inspCards(h.nodes, '叠化').onclick()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.last().command, 'clip.update')
  assert.equal(h.last().args.patch.transitionAfter.type, 'fade')

  // 选中末段 → 点转场不发命令并给提示
  h.s.selectClip('v_EP01-S02')
  const before = h.calls.length
  inspCards(h.nodes, '叠化').onclick()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.calls.length, before, '最后一段没有「下一段」，点转场不发命令')
  assert.ok(h.toasts.some((t) => t[1] === 'warn'))

  // 应用到全部相邻
  const applyAllBtn = byClass(h.nodes['cs-insp'], 'cs-btn-sm').find((b) => textOf(b).includes('应用到全部相邻'))
  applyAllBtn.onclick()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.last().command, 'transition.applyAll')
  globalThis.document = undefined
})

test('UI4. 画面页签：翻转/旋转/对齐/混合/蒙版都真写 patch，预览样式即时生效', async () => {
  const h = await setup()
  h.s.selectClip('v_EP01-S01')
  tabBtn(h.nodes, 'visual').onclick()
  assert.equal(h.nodes['cs-insp'].querySelector('.cs-insp-body').dataset.tab, 'visual')

  const flipBtn = byClass(h.nodes['cs-insp'], 'cs-btn-sm').find((b) => textOf(b) === '水平翻转')
  flipBtn.onclick()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.last().args.patch.transform.flipH, true, '水平翻转写 transform.flipH')
  h.s.syncPreview(true)
  assert.ok(h.nodes['cs-video'].style.transform.includes('scale(-1.0000'), `预览翻转成负缩放：${h.nodes['cs-video'].style.transform}`)

  // 蒙版圆形
  const maskCard = byClass(h.nodes['cs-insp'], 'cs-mask-card').find((c) => textOf(c).includes('圆形'))
  maskCard.onclick()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.last().args.patch.mask.type, 'circle')
  h.s.syncPreview(true)
  assert.match(h.nodes['cs-video'].style.clipPath, /circle/, '预览上真的裁成圆形')

  // 混合模式「滤色」
  const chip = byClass(h.nodes['cs-insp'], 'cs-chip').find((c) => textOf(c) === '滤色')
  chip.onclick()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.last().args.patch.blend, 'screen')
  h.s.syncPreview(true)
  assert.equal(h.nodes['cs-video'].style.mixBlendMode, 'screen')

  // 对齐：缩放 50% 后左对齐，X 偏移应为负（往左靠）
  h.s.panels.renderInspectorForce()
  const alignLeft = byClass(h.nodes['cs-insp'], 'cs-align-btn')[0]
  // 先把缩放调到 0.5（模型）
  h.s.getState().doc = applyCommand(h.s.getState().doc, 'clip.update', { clipId: 'v_EP01-S01', patch: { transform: { scale: 0.5 } } }).doc
  h.s.renderInspector()
  h.s.panels.renderInspectorForce()
  byClass(h.nodes['cs-insp'], 'cs-align-btn')[0].onclick()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.last().command, 'clip.update')
  assert.ok(h.last().args.patch.transform.x < 0, `左对齐在缩小时应给负 X：${JSON.stringify(h.last().args.patch.transform)}`)
  globalThis.document = undefined
})

test('UI5. 调节页签：滤镜卡真写 filter，调色滑块松手才写 adjust，input 阶段只改预览 CSS', async () => {
  const h = await setup()
  h.s.selectClip('v_EP01-S01')
  tabBtn(h.nodes, 'adjust').onclick()
  assert.equal(h.nodes['cs-insp'].querySelector('.cs-insp-body').dataset.tab, 'adjust')
  const mono = byClass(h.nodes['cs-insp'], 'cs-tcard').find((c) => textOf(c).includes('黑白电影'))
  mono.onclick()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.last().args.patch.filter, 'mono')

  // 调色亮度滑块（第一组 adjust.color 的第一行）
  const body = h.nodes['cs-insp'].querySelector('.cs-insp-body')
  const firstRange = byClass(body, 'cs-rng')[0]
  const before = h.calls.length
  firstRange.value = '20'
  firstRange.oninput()
  assert.equal(h.calls.length, before, 'input 拖动阶段不发命令')
  firstRange.onchange()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.last().command, 'clip.update')
  assert.equal(h.last().args.patch.adjust.brightness, 20)
  h.s.syncPreview(true)
  assert.match(h.nodes['cs-video'].style.filter, /brightness\(1\.200\)/, '预览 filter 真按 20 亮度计算')
  globalThis.document = undefined
})

test('UI6. 字幕页签：文本 / 样式 / 动效；样式卡写 text.style 且预览字幕上色上描边', async () => {
  const h = await setup()
  h.s.selectClip('t_s1')
  const tabs = byClass(h.nodes['cs-insp'], 'cs-insp-tab').map((t) => textOf(t))
  assert.deepEqual(tabs, ['文本', '样式', '动效'])
  tabBtn(h.nodes, 'style').onclick()
  const swatches = byClass(h.nodes['cs-insp'], 'cs-swatch')
  swatches[1].onclick() // 第二个色卡：#FFE14D 黄色
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.last().command, 'clip.update')
  assert.equal(h.last().args.patch.text.style.color, '#FFE14D')
  h.s.seek(500_000)
  const sub = h.nodes['cs-sub']
  assert.equal(sub.textContent, '第一句台词')
  assert.equal(sub.style.color, '#FFE14D', '预览字幕颜色跟随样式')
  assert.ok(Number.parseFloat(sub.style.fontSize) > 0, '预览字幕字号为有效 px')

  // 左栏文本分类的样式预设对选中的字幕直接生效
  h.s.setLibCat('text')
  const styleCards = byClass(h.nodes['cs-assets-list'], 'cs-style-card')
  styleCards[1].onclick() // 黄字醒目
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.last().command, 'clip.update')
  assert.equal(h.last().args.patch.text.style.color, '#FFE14D')
  globalThis.document = undefined
})

test('UI7. 音频片段：基础页含音量/变速与淡入/淡出滑块，淡入写 animIn（fade）', async () => {
  const h = await setup()
  h.s.selectClip('a_s1')
  const body = h.nodes['cs-insp'].querySelector('.cs-insp-body')
  const rows = byClass(body, 'cs-row')
  const fadeRow = rows.find((r) => byClass(r, 'cs-row-l')[0] && textOf(byClass(r, 'cs-row-l')[0]) === '淡入')
  assert.ok(fadeRow, '音频基础面板有「淡入」滑块')
  const rng = byClass(fadeRow, 'cs-rng')[0]
  rng.value = '0.6'
  rng.onchange()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.last().command, 'clip.update')
  assert.equal(h.last().args.patch.animIn.type, 'fade')
  assert.equal(h.last().args.patch.animIn.durationUs, 600_000)
  globalThis.document = undefined
})

test('UI8. 时间线：徽标 + 转场角标（点角标跳右栏转场页）+ 停用 V 键 + 右键剪贴板 + 预览转场遮罩', async () => {
  const h = await setup()
  h.s.selectClip('v_EP01-S01')
  h.s.seek(1_000_000)
  // 走右键：复制一份、再复制到剪贴板 + 粘贴
  const menu = h.nodes['cs-menu']
  const clipNode = byClass(h.nodes['cs-lanes'], 'cs-clip')[0]
  clipNode.oncontextmenu({ preventDefault() {}, stopPropagation() {}, clientX: 100, clientY: 100 })
  assert.equal(menu.hidden, false)
  const labels = () => byClass(menu, 'cs-menu-label').map((n) => textOf(n))
  for (const need of ['复制', '剪切', '删除', '水平翻转', '停用片段', '删除并前移（波纹）']) {
    assert.ok(labels().some((x) => x.includes(need)), `右键菜单含「${need}」`)
  }
  byClass(menu, 'cs-menu-item').find((b) => textOf(b).includes('水平翻转')).onclick()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.last().args.patch.transform.flipH, true)

  // V 键停用片段
  h.s.selectClip('v_EP01-S02')
  h.s.handleKey({ key: 'v', preventDefault() {} })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.last().args.patch.disabled, true)
  assert.ok(byClass(h.nodes['cs-lanes'], 'cs-clip').some((n) => n.classList.contains('is-off')), '停用片段在时间线上变灰')

  // 给 V1 第一段加转场后，交界处出现剪映式蝴蝶结转场块；点它打开右栏「转场」页
  h.s.getState().doc = applyCommand(h.s.getState().doc, 'clip.update', { clipId: 'v_EP01-S01', patch: { transitionAfter: { type: 'black', durationUs: 400_000 } } }).doc
  h.s.selectClip('v_EP01-S01')
  const transNode = byClass(h.nodes['cs-lanes'], 'cs-trans-junction')[0]
  assert.ok(transNode, '有转场的相邻交界画蝴蝶结转场块')
  assert.equal(transNode.dataset.trans, 'black')
  transNode.onclick({ preventDefault() {}, stopPropagation() {} })
  assert.equal(h.nodes['cs-insp'].querySelector('.cs-insp-body').dataset.tab, 'trans', '点转场块打开右栏「转场」页')
  assert.ok(byClass(h.nodes['cs-lanes'], 'cs-trans-junction').some((n) => n.classList.contains('sel')), '选中的转场块高亮')

  // 时间线逐帧胶片条：每个视频片段画多格，每格记录 file/源时间（真机异步抽帧回填）
  const frameCells = byClass(h.nodes['cs-lanes'], 'cs-clip-frame')
  assert.ok(frameCells.length >= 6, `视频片段要画逐帧胶片条（实际 ${frameCells.length} 格）`)
  assert.ok(frameCells.every((f) => f.dataset.file && f.dataset.t !== undefined), '每格带文件与源时间，按帧取图')

  // 预览转到 2.99s 交界（cut=3s, dur=0.4s → 窗口 2.8~3.2s），转场遮罩应出现
  h.s.seek(2_999_000)
  assert.equal(h.nodes['cs-fx-shade'].hidden, false, '转场窗口里显示近似遮罩')
  assert.ok(Number(h.nodes['cs-fx-shade'].style.opacity) > 0.3)
  globalThis.document = undefined
})

test('UI9. 未选中显示「草稿参数」；导出按钮调 timelineExportDraft 并弹出含 warnings 的浮层；适应预览按钮真复位', async () => {
  const h = await setup()
  h.s.selectClip('')
  assert.ok(byClass(h.nodes['cs-insp'], 'cs-draft').length >= 1, '未选中显示草稿参数')
  assert.ok(byClass(h.nodes['cs-insp'], 'cs-kv-row').length >= 8, '草稿参数有键值行')

  h.s.getState().previewZoom = 2
  h.nodes['cs-fit'].onclick()
  assert.equal(h.s.getState().previewZoom, 1, '「适应预览」按钮把预览缩放复位到 1')

  h.nodes['cs-export'].onclick()
  await new Promise((r) => setTimeout(r, 20))
  const expCall = h.calls.find((c) => c.command === 'EXPORT_DRAFT')
  assert.ok(expCall, '点导出按钮调用 timelineExportDraft')
  assert.equal(expCall.args.cid, 'ch1')
  const er = h.nodes['cs-export-result']
  assert.equal(er.hidden, false, '导出结果浮层打开')
  assert.ok(textOf(er).includes('调色仅在工作台预览'), '浮层里列出未写入项 warnings')
  // 点关闭收起
  const closeBtn = byClass(er, 'cs-ic').find((b) => textOf(b) === '✕')
  closeBtn.onclick()
  assert.equal(er.hidden, true, '点关闭收起浮层')
  globalThis.document = undefined
})

test('UI10. 四板块可自由拖动大小：写 CSS 变量、边界夹紧、双击复位', async () => {
  const h = await setup()
  // 默认值
  assert.deepEqual(h.s.getLayout(), { lib: 212, insp: 264, mid: 0.49 })

  // 设定尺寸 → 真的写到 #cut-studio 的 CSS 变量上（CSS 用 var 控制四板块）
  let L = h.s.setLayout({ lib: 280, insp: 320, mid: 0.6 })
  assert.equal(L.lib, 280)
  assert.equal(L.insp, 320)
  assert.ok(Math.abs(L.mid - 0.6) < 1e-9)
  assert.equal(h.nodes['cut-studio'].style['--cs-lib-w'], '280px')
  assert.equal(h.nodes['cut-studio'].style['--cs-insp-w'], '320px')
  assert.equal(h.nodes['cut-studio'].style['--cs-mid-h'], '60.00%')

  // 越界要夹紧（不能把预览区挤没）
  L = h.s.setLayout({ lib: 9999, insp: 1, mid: 2.5 })
  assert.equal(L.lib, 380)
  assert.equal(L.insp, 220)
  assert.equal(L.mid, 0.72)
  L = h.s.setLayout({ lib: -50, insp: 9999, mid: -1 })
  assert.equal(L.lib, 150)
  assert.equal(L.insp, 460)
  assert.equal(L.mid, 0.28)

  // 双击分隔条复位
  h.nodes['cs-split-lib']._events.dblclick?.[0]?.()
  assert.equal(h.s.getLayout().lib, 212, '双击左侧分隔条把素材栏复位')
  h.nodes['cs-split-mid']._events.dblclick?.[0]?.()
  assert.ok(Math.abs(h.s.getLayout().mid - 0.49) < 1e-9, '双击横向分隔条把预览/时间线高度复位')
  globalThis.document = undefined
})
