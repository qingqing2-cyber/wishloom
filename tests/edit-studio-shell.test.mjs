/**
 * Step 2 红光测试：剪辑工作台界面壳 + 三态切换（2026-12-25）
 *
 * 三条要求（用户拍板）：
 *   ① 中栏右上角「剪辑台」按钮紧挨「画布」按钮，画布工具条里也有镜像入口；
 *   ② 三态 viewMode：资产库 ↔ 画布 ↔ 剪辑台；再点一下回到进入前的视图（lastPanesView）；
 *   ③ 工作台只能由空态「一键生成」真接线铺轨（timelineSeed），不能有假按钮。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

const { createViewController } = await import('../renderer/view-mode.js').catch(() => ({}))
const { mountCutStudio } = await import('../renderer/cut-studio.js').catch(() => ({}))

function makeController() {
  const calls = []
  const state = { viewMode: 'assets', lastPanesView: 'assets' }
  const board = {
    applyMode: () => calls.push('board.applyMode'),
    render: async () => { calls.push('board.render'); if (board._fail) throw new Error('画布坏了') },
    _fail: false,
  }
  const studio = {
    applyMode: () => calls.push('studio.applyMode'),
    open: async () => { calls.push('studio.open'); if (studio._fail) throw new Error('读不到时间线') },
    hide: () => calls.push('studio.hide'),
    _fail: false,
  }
  const ctl = createViewController({ state, board, studio })
  return { ctl, state, board, studio, calls }
}

test('A1. 三态基本流：资产库 → 剪辑台（记 lastPanesView）→ 再点回资产库', async () => {
  assert.ok(createViewController, 'renderer/view-mode.js 尚未实现')
  const { ctl, state, calls } = makeController()
  assert.equal(ctl.get(), 'assets')
  const r = await ctl.setViewMode('editor')
  assert.equal(r.ok, true)
  assert.equal(state.viewMode, 'editor')
  assert.equal(state.lastPanesView, 'assets')
  assert.equal(calls.filter((c) => c === 'studio.open').length, 1)
  assert.ok(calls.includes('board.applyMode') && calls.includes('studio.applyMode'))

  const back = await ctl.toggleStudio()
  assert.equal(back.ok, true)
  assert.equal(state.viewMode, 'assets')
  assert.equal(calls.filter((c) => c === 'studio.hide').length, 1)
})

test('A2. 从画布进剪辑台，再点回画布（回到进入前的视图，不是固定回资产库）', async () => {
  const { ctl, state } = makeController()
  await ctl.toggleBoard()
  assert.equal(state.viewMode, 'board')
  await ctl.toggleStudio()
  assert.equal(state.viewMode, 'editor')
  assert.equal(state.lastPanesView, 'board')
  await ctl.toggleStudio()
  assert.equal(state.viewMode, 'board', '从画布进的，退出要回画布')
})

test('A3. 工作台里直接切到画布：先 hide 工作室再进画布；同值调用幂等', async () => {
  const { ctl, state, calls } = makeController()
  await ctl.setViewMode('editor')
  const openBefore = calls.filter((c) => c === 'studio.open').length
  await ctl.setViewMode('editor')
  assert.equal(calls.filter((c) => c === 'studio.open').length, openBefore, '同值不应重复 open')
  await ctl.setViewMode('board')
  assert.equal(state.viewMode, 'board')
  assert.ok(calls.includes('studio.hide'))
  assert.ok(calls.includes('board.render'))
})

test('A4. 异常兜底：board.render 抛错回退资产库；studio.open 抛错回退进入前视图', async () => {
  const a = makeController()
  a.board._fail = true
  const r = await a.ctl.setViewMode('board')
  assert.equal(r.ok, false)
  assert.equal(a.state.viewMode, 'assets', '画布画不出来要退回资产库')

  const b = makeController()
  b.studio._fail = true
  const r2 = await b.ctl.setViewMode('editor')
  assert.equal(r2.ok, false)
  assert.equal(b.state.viewMode, 'assets')
})

// ------------------------------------------------------------------ 假 DOM 节点

function fakeNode(id) {
  const node = {
    id,
    hidden: false,
    disabled: false,
    textContent: '',
    title: '',
    innerHTML: '',
    value: '',
    dataset: {},
    style: {},
    children: [],
    onclick: null,
    onchange: null,
    oninput: null,
    _events: {},
    _paused: 0,
  }
  node.classList = {
    _s: new Set(),
    add(...c) { c.forEach((x) => this._s.add(x)) },
    remove(...c) { c.forEach((x) => this._s.delete(x)) },
    toggle(c, f) {
      const on = f === undefined ? !this._s.has(c) : Boolean(f)
      if (on) this._s.add(c)
      else this._s.delete(c)
      return on
    },
    contains(c) { return this._s.has(c) },
  }
  node.addEventListener = (ev, fn) => { (node._events[ev] ||= []).push(fn) }
  node.removeEventListener = () => {}
  node.querySelector = () => null
  node.querySelectorAll = () => []
  node.appendChild = (c) => { node.children.push(c); return c }
  node.remove = () => {}
  node.focus = () => {}
  node.setAttribute = () => {}
  node.pause = () => { node._paused += 1 }
  node.getAttribute = () => ''
  return node
}

function makeStudioCtx(overrides = {}) {
  const ids = [
    'app', 'cut-studio', 'cards', 'tabs', 'tab-toolbar', 'board-pane',
    'btn-cut-studio', 'btn-board-mode', 'board-to-studio', 'cs-btn-back', 'cs-btn-board',
    'cs-wide', 'cs-proj', 'cs-save', 'cs-empty', 'cs-empty-sub', 'cs-autofill', 'cs-agent-start',
    'cs-undo', 'cs-redo', 'cs-split', 'cs-del', 'cs-snap', 'cs-seed', 'cs-say', 'cs-send',
    'cs-video', 'cs-sub', 'cs-assets-list', 'cs-assets-tabs', 'cs-insp', 'cs-ruler', 'cs-lanes',
    'cs-heads', 'cs-playhead', 'cs-cur', 'cs-dur', 'cs-play', 'cs-zoom', 'cs-agent', 'cs-agent-pill',
    'cs-agent-now', 'cs-agent-log', 'cs-follow', 'cs-hint', 'cs-tl', 'cs-scroll', 'cs-inner',
    'cs-zoom-in', 'cs-zoom-out', 'cs-zoom-fit', 'cs-prev-frame', 'cs-next-frame', 'cs-fit', 'cs-big',
  ]
  const nodes = {}
  for (const id of ids) nodes[id] = fakeNode(id)
  const $ = (sel) => {
    const m = /^#([\w-]+)$/.exec(String(sel))
    return m ? (nodes[m[1]] || null) : null
  }
  const calls = []
  const state = {
    project: {
      id: 'p1', title: '测试剧', aspectRatio: '9:16',
      chapters: [{ id: 'ch1', name: '第1集' }],
      shots: [{ id: 'EP01-S01', chapterId: 'ch1', duration: 3, video: { versions: [{ n: 1, file: 'v/s1.mp4' }], current: 1 } }],
    },
    chapterId: 'ch1',
    viewMode: 'editor',
    lastPanesView: 'assets',
  }
  const apiCalls = []
  let readResp = { ok: true, data: { exists: false, doc: null, revision: 0, canUndo: false, canRedo: false, chapterId: 'ch1', projectId: 'p1' } }
  let seedResp = null
  const api = {
    timelineRead: async (pid, cid) => { apiCalls.push(['read', pid, cid]); return readResp },
    timelineSeed: async (pid, cid, opts) => {
      apiCalls.push(['seed', pid, cid, opts])
      if (seedResp) return seedResp
      const doc = { version: 1, revision: 1, chapterId: cid, width: 1080, height: 1920, tracks: [{ id: 'V1', type: 'video', name: '主视频', locked: false, clips: [{ id: 'v1', kind: 'video', targetStartUs: 0, targetDurationUs: 3_000_000, text: null }] }] }
      return { ok: true, data: { ok: true, seeded: true, revision: 1, doc, summary: '已按分镜顺序铺好 1 段视频，并带上配音与字幕轨', canUndo: false, canRedo: false, undoEntries: [] } }
    },
    timelineDispatch: async (pid, cid, req) => {
      apiCalls.push(['dispatch', pid, cid, req.command, req.args])
      return { ok: true, data: { ok: true, command: req.command, revision: 99, changedClipIds: [], summary: 'ok', doc: { version: 1, revision: 99, chapterId: cid, tracks: [] }, canUndo: true, canRedo: false } }
    },
    onTimelineChanged: () => () => {},
  }
  const toasts = []
  const confirms = []
  let confirmAnswer = true
  const ctx = {
    api, state, $, toast: (t, k) => toasts.push([t, k || 'info']),
    setViewMode: (m) => { calls.push(['setViewMode', m]); state.viewMode = m; return Promise.resolve({ ok: true }) },
    confirm: async (o) => { confirms.push(o); return confirmAnswer },
    ...overrides,
  }
  return { ctx, nodes, api, apiCalls, calls, state, toasts, confirms, setConfirm: (v) => { confirmAnswer = v }, setReadResp: (r) => { readResp = r } }
}

test('B1. applyMode：工作台显隐跟随 viewMode，并保底藏掉卡片/标签行；退出时收回全宽类', async () => {
  assert.ok(mountCutStudio, 'renderer/cut-studio.js 尚未实现')
  const { ctx, nodes } = makeStudioCtx()
  const s = mountCutStudio(ctx)
  s.bind()
  ctx.state.viewMode = 'assets'
  s.applyMode()
  assert.equal(nodes['cut-studio'].hidden, true)
  ctx.state.viewMode = 'editor'
  nodes['cut-studio'].hidden = true
  s.applyMode()
  assert.equal(nodes['cut-studio'].hidden, false)
  assert.equal(nodes.cards.hidden, true)
  assert.equal(nodes.tabs.hidden, true)
  assert.equal(nodes['tab-toolbar'].hidden, true)
  assert.equal(nodes['btn-cut-studio'].classList.contains('on'), true)
  // 全宽类在退出工作台时应收回
  nodes.app.classList.add('cs-wide')
  ctx.state.viewMode = 'assets'
  s.applyMode()
  assert.equal(nodes.app.classList.contains('cs-wide'), false)
  assert.equal(nodes['btn-cut-studio'].classList.contains('on'), false)
})

test('B2. 按钮绑定：剪辑台→进入、返回→lastPanesView、画布→board、画布条镜像入口→editor、全宽切换 cs-wide', () => {
  const { ctx, nodes, calls } = makeStudioCtx()
  const s = mountCutStudio(ctx)
  s.bind()
  ctx.state.viewMode = 'assets'
  nodes['btn-cut-studio'].onclick()
  assert.deepEqual(calls.at(-1), ['setViewMode', 'editor'])
  ctx.state.viewMode = 'editor'
  ctx.state.lastPanesView = 'board'
  nodes['cs-btn-back'].onclick()
  assert.deepEqual(calls.at(-1), ['setViewMode', 'board'], '返回要回进入前那个视图')
  nodes['cs-btn-board'].onclick()
  assert.deepEqual(calls.at(-1), ['setViewMode', 'board'])
  nodes['board-to-studio'].onclick()
  assert.deepEqual(calls.at(-1), ['setViewMode', 'editor'])
  assert.equal(nodes.app.classList.contains('cs-wide'), false)
  nodes['cs-wide'].onclick()
  assert.equal(nodes.app.classList.contains('cs-wide'), true)
  nodes['cs-wide'].onclick()
  assert.equal(nodes.app.classList.contains('cs-wide'), false)
})

test('B3. open()：读一次盘并显示空态；同章节再次 open 不重复读；没有项目时不发请求', async () => {
  const h = makeStudioCtx()
  const s = mountCutStudio(h.ctx)
  s.bind()
  await s.open()
  assert.equal(h.apiCalls.filter((c) => c[0] === 'read').length, 1)
  assert.deepEqual(h.apiCalls[0], ['read', 'p1', 'ch1'])
  assert.equal(h.nodes['cs-empty'].hidden, false, '没有时间线要显示空态（不能白屏）')
  assert.equal(h.nodes['cs-undo'].disabled, true)
  assert.equal(h.nodes['cs-redo'].disabled, true)
  await s.open()
  assert.equal(h.apiCalls.filter((c) => c[0] === 'read').length, 1, '同一个 key 不重复读')

  const h2 = makeStudioCtx()
  h2.ctx.state.project = null
  const s2 = mountCutStudio(h2.ctx)
  s2.bind()
  await s2.open()
  assert.equal(h2.apiCalls.length, 0, '没开项目不应发 IPC')
  assert.equal(h2.nodes['cs-empty'].hidden, false)
})

test('B4. 空态一键铺轨真接线：点 #cs-autofill 调 timelineSeed → 空态收起、已保存状态更新；已有工程时重铺必须确认', async () => {
  const h = makeStudioCtx()
  const s = mountCutStudio(h.ctx)
  s.bind()
  await s.open()
  h.nodes['cs-autofill'].onclick()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(h.apiCalls.filter((c) => c[0] === 'seed').length, 1)
  assert.deepEqual(h.apiCalls.find((c) => c[0] === 'seed').slice(0, 3), ['seed', 'p1', 'ch1'])
  assert.equal(h.nodes['cs-empty'].hidden, true, '铺完轨空态要收起')
  assert.ok(h.nodes['cs-proj'].textContent.includes('第1集'), '顶栏要显示当前章节')
  assert.ok(/已铺好|已保存/.test(h.nodes['cs-save'].textContent), '保存状态要有反馈')
  assert.equal(h.nodes['cs-undo'].disabled, true, '刚铺轨没有可撤销的操作')

  // 已有工程时点顶栏「重新铺轨」：先弹确认；取消则不调用 seed
  const h2 = makeStudioCtx()
  h2.setReadResp({ ok: true, data: { exists: true, doc: { version: 1, revision: 3, chapterId: 'ch1', tracks: [] }, revision: 3, canUndo: true, canRedo: false } })
  h2.setConfirm(false)
  const s2 = mountCutStudio(h2.ctx)
  s2.bind()
  await s2.open()
  h2.nodes['cs-seed'].onclick()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(h2.confirms.length, 1, '覆盖已有时间线前必须确认')
  assert.equal(h2.apiCalls.filter((c) => c[0] === 'seed').length, 0, '取消就不能重铺')
})

test('B5. 撤销/重做按钮走同一条 timeline:dispatch；hide() 会暂停预览视频', async () => {
  const h = makeStudioCtx()
  h.setReadResp({ ok: true, data: { exists: true, doc: { version: 1, revision: 5, chapterId: 'ch1', tracks: [] }, revision: 5, canUndo: true, canRedo: false } })
  const s = mountCutStudio(h.ctx)
  s.bind()
  await s.open()
  assert.equal(h.nodes['cs-undo'].disabled, false)
  assert.equal(h.nodes['cs-redo'].disabled, true)
  h.nodes['cs-undo'].onclick()
  await new Promise((r) => setTimeout(r, 20))
  const d = h.apiCalls.find((c) => c[0] === 'dispatch')
  assert.ok(d, '撤销要走 timeline:dispatch')
  assert.equal(d[3], 'history.undo')
  assert.equal(d[4].actor, undefined, 'actor 由主进程默认 user；界面不冒充 agent')
  h.nodes['cs-video']._paused = 0
  s.hide()
  assert.equal(h.nodes['cs-video']._paused, 1, '切走要暂停预览（不能后台出声）')
})

test('C. 静态接线：HTML 入口/骨架、app.js 状态与挂载、board.js 兼容 viewMode、CSS 关键规则', () => {
  const html = read('renderer/index.html')
  const app = read('renderer/app.js')
  const board = read('renderer/board.js')
  const css = read('renderer/style.css')

  // 入口按钮：紧跟 #btn-board-mode，同用 tab-mode
  const boardBtnAt = html.indexOf('id="btn-board-mode"')
  const cutBtnAt = html.indexOf('id="btn-cut-studio"')
  assert.ok(boardBtnAt > 0 && cutBtnAt > boardBtnAt && cutBtnAt - boardBtnAt < 600, '剪辑台按钮要紧挨画布按钮')
  const btnTag = html.slice(html.lastIndexOf('<button', cutBtnAt), html.indexOf('</button>', cutBtnAt) + 9)
  assert.match(btnTag, /class="tab-mode"/)
  assert.match(btnTag, /剪辑工作台/)

  // 工作台骨架在 #cards-pane 内、#board-pane 之后，默认 hidden
  const paneAt = html.indexOf('id="board-pane"')
  const studioAt = html.indexOf('id="cut-studio"')
  const paneEnd = html.indexOf('</section>', paneAt)
  assert.ok(studioAt > paneAt && studioAt < paneEnd, '#cut-studio 要放在中栏 #cards-pane 里')
  const studioHead = html.slice(html.lastIndexOf('<section', studioAt), html.indexOf('>', studioAt) + 1)
  assert.match(studioHead, /\bhidden\b/, '默认隐藏，由 viewMode 控制')
  for (const id of ['cs-btn-back', 'cs-btn-board', 'cs-wide', 'cs-agent', 'cs-agent-pill', 'cs-assets', 'cs-video', 'cs-empty', 'cs-autofill', 'cs-insp', 'cs-tl', 'cs-ruler', 'cs-lanes', 'cs-playhead', 'cs-undo', 'cs-redo', 'cs-split', 'cs-del', 'cs-snap', 'cs-seed']) {
    assert.ok(html.includes(`id="${id}"`), `工作台骨架缺少 #${id}`)
  }
  assert.ok(html.includes('id="board-to-studio"'), '画布工具条要有剪辑台镜像入口')

  // app.js 接线
  assert.match(app, /viewMode: 'assets'/, 'state 要有 viewMode 单一真相')
  assert.match(app, /lastPanesView: 'assets'/, 'state 要记进入工作台前的视图')
  assert.match(app, /import\s*\{\s*mountCutStudio\s*\}\s*from\s*'\.\/cut-studio\.js'/)
  assert.match(app, /import\s*\{[^}]*createViewController[^}]*\}\s*from\s*'\.\/view-mode\.js'/)
  assert.match(app, /setViewMode/, '要暴露 setViewMode 给 board 与绑定')
  assert.match(app, /mountCutStudio\(\{/, '要挂载剪辑工作台')
  assert.match(app, /state\.viewMode === 'board'\s*\|\|\s*board\?\.mode/, '画布分支要兼容 viewMode')
  assert.match(app, /state\.viewMode === 'editor'/, '工作台态时 renderCards 不能重建卡片列表')
  assert.match(app, /setViewMode:\s*\(m\)\s*=>\s*viewCtl\.setViewMode\(m\)/, 'mountBoard 的 ctx 要收到 setViewMode')

  // board.js 兼容 viewMode
  assert.match(board, /ctx\.state\?\.viewMode/, 'board.applyMode 要读统一 viewMode')
  assert.match(board, /cards\.hidden = on \|\| ed/, '工作台态下卡片也要保持隐藏')
  assert.match(board, /ctx\.setViewMode\(/, 'board.toggle 要走统一视图协调器')

  // CSS
  for (const pat of [/\.cut-studio\b/, /#app\.cs-wide\b/, /@container/, /\.cs-clip\b/, /\.cs-playhead\b/, /\.cs-agent-pill\b/, /\.cs-clip\.agent-hit/]) {
    assert.match(css, pat, `style.css 缺少 ${pat}`)
  }
})
