/**
 * Step 4 红光测试（渲染层）：剪辑工作台里的 Agent 可视化联动（2026-12-25）
 *
 *  - tool-pick → 胶囊出现并显示「正在做什么」、agentBusy=true
 *  - 广播 timeline:changed(actor:'agent') → 改动片段加 agent-hit 呼吸高亮 + 跟随 Agent 跳播放头
 *  - tool-done → 胶囊显示结果 + 写入操作日志
 *  - need-confirm → 胶囊变琥珀色 + 出现 批准/跳过 按钮，点击走 api.editorApprove / editorSkip
 *  - idle → agentBusy=false、胶囊回「剪辑师待命」
 *  - 点胶囊展开日志；点某条「回退」→ 发 history.undo 命令
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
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
    this._plays = 0
    this._pauses = 0
    this.onclick = null
    this.onchange = null
    this.oninput = null
    this.scrollLeft = 0
    this.clientWidth = 800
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
  getBoundingClientRect() { return { left: 0, top: 0, width: 800, height: 300 } }
  focus() {}
  play() { this._plays += 1; return Promise.resolve() }
  pause() { this._pauses += 1 }
  load() {}
}

const IDS = [
  'app', 'cut-studio', 'cards', 'tabs', 'tab-toolbar', 'board-pane',
  'btn-cut-studio', 'btn-board-mode', 'board-to-studio', 'cs-btn-back', 'cs-btn-board',
  'cs-wide', 'cs-proj', 'cs-save', 'cs-empty', 'cs-empty-sub', 'cs-autofill',
  'cs-undo', 'cs-redo', 'cs-split', 'cs-del', 'cs-snap', 'cs-seed',
  'cs-video', 'cs-sub', 'cs-stage', 'cs-assets', 'cs-assets-tabs', 'cs-assets-list', 'cs-insp',
  'cs-ruler', 'cs-lanes', 'cs-heads', 'cs-playhead', 'cs-cur', 'cs-dur', 'cs-play', 'cs-zoom',
  'cs-agent', 'cs-agent-pill', 'cs-agent-now', 'cs-agent-log', 'cs-follow', 'cs-hint', 'cs-tl',
  'cs-scroll', 'cs-inner', 'cs-zoom-in', 'cs-zoom-out', 'cs-zoom-fit', 'cs-prev-frame', 'cs-next-frame',
  'cs-fit', 'cs-agent-approve', 'cs-agent-skip',
]

function sampleDoc(rev = 3) {
  return {
    version: 1, projectId: 'p1', chapterId: 'ch1', width: 1080, height: 1920, fps: 30, revision: rev,
    tracks: [
      { id: 'V1', type: 'video', name: '主视频', locked: false, muted: false, hidden: false, clips: [
        { id: 'v1', trackId: 'V1', kind: 'video', name: 'S01', material: { shotId: 'S01', file: 'v/s1.mp4', sourceDurationUs: 3_000_000 }, sourceInUs: 0, targetStartUs: 0, targetDurationUs: 3_000_000, speed: 1, volume: 1, text: null },
        { id: 'v2', trackId: 'V1', kind: 'video', name: 'S02', material: { shotId: 'S02', file: 'v/s2.mp4', sourceDurationUs: 2_000_000 }, sourceInUs: 0, targetStartUs: 3_000_000, targetDurationUs: 2_000_000, speed: 1, volume: 1, text: null },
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
    const n = new FNode('div')
    n.id = id
    nodes[id] = n
  }
  nodes['cs-follow'].checked = true
  nodes['cs-agent'].hidden = true
  nodes['cs-agent-log'].hidden = true
  nodes['cs-agent-approve'].hidden = true
  nodes['cs-agent-skip'].hidden = true
  const docStub = { createElement: (tag) => new FNode(tag), getElementById: (id) => nodes[id] || null, activeElement: null }
  globalThis.document = docStub
  globalThis.window = { addEventListener() {}, removeEventListener() {} }
  const $ = (sel) => { const m = /^#([\w-]+)$/.exec(String(sel)); return m ? (nodes[m[1]] || null) : null }
  const state = {
    project: { id: 'p1', title: '测试剧', aspectRatio: '9:16', chapters: [{ id: 'ch1', name: '第1集' }], shots: [] },
    chapterId: 'ch1', viewMode: 'editor', lastPanesView: 'assets',
  }
  let rev = 3
  const apiCalls = []
  const agentHandlers = []
  const api = {
    mediaUrl: (a) => `manju://abs/${a}`,
    timelineRead: async () => ({ ok: true, data: { exists: true, doc: sampleDoc(rev), revision: rev, canUndo: false, canRedo: false, undoEntries: [] } }),
    timelineSeed: async () => ({ ok: true, data: { ok: true, seeded: true, revision: 1, doc: sampleDoc(1), canUndo: false, canRedo: false } }),
    timelineDispatch: async (pid, cid, req) => {
      apiCalls.push(['dispatch', pid, cid, req.command, req.args])
      rev += 1
      return { ok: true, data: { ok: true, command: req.command, revision: rev, changedClipIds: [], summary: '已撤销', doc: sampleDoc(rev), canUndo: true, canRedo: false, undoEntries: [] } }
    },
    onTimelineChanged: () => () => {},
    onAgentEvent: (fn) => { agentHandlers.push(fn); return () => {} },
    editorApprove: async (id) => { apiCalls.push(['editorApprove', id]); return { ok: true, data: {} } },
    editorSkip: async (id) => { apiCalls.push(['editorSkip', id]); return { ok: true, data: {} } },
  }
  const toasts = []
  const ctx = {
    api, state, $, toast: (t, k) => toasts.push([t, k || 'info']),
    absOf: (rel) => `E:/proj/${rel}`,
    setViewMode: () => Promise.resolve({ ok: true }),
    confirm: async () => true,
    switchWho: () => {},
    isEditor: () => true,
  }
  const s = mountCutStudio(ctx)
  s.bind()
  const emit = (ev) => { for (const fn of [...agentHandlers]) { try { fn({ projectId: 'p1', who: 'editor', ...ev }) } catch (e) { throw e } } }
  return { s, nodes, api, apiCalls, state, toasts, emit, setRev: (v) => { rev = v }, getRev: () => rev }
}

const EV_BASE = { projectId: 'p1', who: 'editor', at: Date.now() }

test('G1. tool-pick：胶囊出现并显示正在做什么、agentBusy=true、胶囊带 busy 类', async () => {
  assert.ok(mountCutStudio, 'cut-studio.js 尚未实现')
  const h = setup()
  await h.s.open()
  assert.equal(h.nodes['cs-agent'].hidden, true, '初始没有 Agent 动作时胶囊隐藏')
  h.emit({ ...EV_BASE, type: 'tool-pick', tool: 'timeline_clip_split', label: '在播放头处分割片段', kind: 'edit', args: {} })
  assert.equal(h.nodes['cs-agent'].hidden, false, '有动作胶囊出现')
  assert.ok(/分割/.test(h.nodes['cs-agent-now'].textContent), `胶囊应显示人话动作，实际：${h.nodes['cs-agent-now'].textContent}`)
  assert.equal(h.s.getState().agentBusy, true)
  assert.equal(h.nodes['cs-agent'].classList.contains('busy'), true)
  globalThis.document = undefined
})

test('G2. 广播 timeline:changed(actor=agent)：改动片段加 agent-hit 高亮、跟随 Agent 跳播放头到该片段', async () => {
  const h = setup()
  await h.s.open()
  const nextRev = h.getRev() + 1
  const nextDoc = sampleDoc(nextRev)
  h.s.onRemoteChange({ projectId: 'p1', chapterId: 'ch1', actor: 'agent', revision: nextRev, command: 'clip.trim', summary: '修剪 v2', changedClipIds: ['v2'], timeline: nextDoc })
  const C = h.s.getState()
  assert.equal(C.revision, nextRev)
  assert.equal(C.hits.has('v2'), true, 'changedClipIds 要进高亮集合')
  assert.equal(C.playheadUs, 3_000_000, '跟随 Agent 开：播放头跳到被改片段起点 3s')
  const v1Lane = h.nodes['cs-lanes'].children[0]
  const hitNode = v1Lane.querySelectorAll('.cs-clip').find((n) => n.dataset.clip === 'v2')
  assert.ok(hitNode && hitNode.className.includes('agent-hit'), '被改片段要带 agent-hit 类（呼吸高亮）')

  // 关掉「跟随 Agent」后不再抢播放头
  h.s.seek(0)
  h.nodes['cs-follow'].checked = false
  h.s.onRemoteChange({ projectId: 'p1', chapterId: 'ch1', actor: 'agent', revision: nextRev + 1, command: 'clip.trim', summary: '再改 v2', changedClipIds: ['v2'], timeline: sampleDoc(nextRev + 1) })
  assert.equal(h.s.getState().playheadUs, 0, '关闭跟随时不抢播放头')
  globalThis.document = undefined
})

test('G3. tool-done 写日志；点胶囊展开日志；点回退发 history.undo 直到回到该步之前', async () => {
  const h = setup()
  await h.s.open()
  h.emit({ ...EV_BASE, type: 'tool-pick', tool: 'timeline_clip_trim', label: '修剪片段', kind: 'edit', args: {} })
  const nextRev = h.getRev() + 1
  h.s.onRemoteChange({ projectId: 'p1', chapterId: 'ch1', actor: 'agent', revision: nextRev, command: 'clip.trim', summary: '修剪 v1', changedClipIds: ['v1'], timeline: sampleDoc(nextRev) })
  h.emit({ ...EV_BASE, type: 'tool-done', tool: 'timeline_clip_trim', ok: true, summary: '片段「S01」裁剪到 1.00s 起，长 2.00s' })
  assert.ok(h.nodes['cs-agent-now'].textContent.includes('2.00s') || h.nodes['cs-agent-now'].textContent.includes('裁剪'), 'tool-done 后胶囊显示结果')
  const log = h.nodes['cs-agent-log']
  assert.equal(log.hidden, true, '日志默认收起')
  h.nodes['cs-agent-pill'].onclick?.()
  assert.equal(log.hidden, false, '点胶囊展开日志')
  assert.ok(log.querySelectorAll('.cs-log-row').length >= 1, '日志里有刚完成的记录')

  // 回退：点日志里的 .cs-log-undo
  const undoBtn = log.querySelectorAll('.cs-log-undo')[0]
  assert.ok(undoBtn, '日志条目要有回退按钮')
  const before = h.apiCalls.length
  undoBtn.onclick?.()
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(h.apiCalls.length > before, '回退要发命令')
  assert.equal(h.apiCalls.at(-1)[3], 'history.undo')
  globalThis.document = undefined
})

test('G4. need-confirm：胶囊变琥珀色、出现批准/跳过按钮，点击走 editorApprove / editorSkip；idle 复位', async () => {
  const h = setup()
  await h.s.open()
  h.emit({ ...EV_BASE, type: 'need-confirm', pending: { tool: 'render_film', label: '导出剪映草稿（真剪）', kind: 'gen' } })
  assert.equal(h.nodes['cs-agent'].classList.contains('warn'), true, '待确认时胶囊用琥珀色警示')
  assert.ok(h.nodes['cs-agent-now'].textContent.includes('导出剪映草稿') || h.nodes['cs-agent-now'].textContent.includes('点头'), '胶囊要显示等用户确认什么')
  assert.equal(h.nodes['cs-agent-approve'].hidden, false, '出现批准按钮')
  assert.equal(h.nodes['cs-agent-skip'].hidden, false, '出现跳过按钮')
  assert.equal(h.s.getState().agentBusy, false, '待确认时不是在跑，用户可操作')

  h.nodes['cs-agent-approve'].onclick()
  await new Promise((r) => setTimeout(r, 10))
  assert.ok(h.apiCalls.some((c) => c[0] === 'editorApprove' && c[1] === 'p1'), '批准走 api.editorApprove')
  assert.equal(h.nodes['cs-agent-approve'].hidden, true, '点完好收起按钮')

  h.emit({ ...EV_BASE, type: 'need-confirm', pending: { tool: 'render_film', label: '再导出', kind: 'gen' } })
  h.nodes['cs-agent-skip'].onclick()
  await new Promise((r) => setTimeout(r, 10))
  assert.ok(h.apiCalls.some((c) => c[0] === 'editorSkip' && c[1] === 'p1'), '跳过走 api.editorSkip')

  h.emit({ ...EV_BASE, type: 'thinking', step: 1 })
  assert.equal(h.s.getState().agentBusy, true)
  h.emit({ ...EV_BASE, type: 'idle' })
  assert.equal(h.s.getState().agentBusy, false)
  assert.ok(h.nodes['cs-agent-now'].textContent.includes('剪辑师待命'), 'idle 后胶囊复位')
  assert.equal(h.nodes['cs-agent'].classList.contains('busy'), false)
  globalThis.document = undefined
})

test('G5. 静态：HTML 有批准/跳过按钮；工具名→人话映射覆盖主要时间线工具；无 projectId 的事件不误伤别的项目', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'renderer/index.html'), 'utf8')
  assert.ok(html.includes('id="cs-agent-approve"'), 'HTML 里要有批准按钮')
  assert.ok(html.includes('id="cs-agent-skip"'), 'HTML 里要有跳过按钮')
  const h = setup()
  await h.s.open()
  h.emit({ projectId: 'other-project', who: 'editor', type: 'tool-pick', tool: 'timeline_clip_split', label: 'x', kind: 'edit', args: {} })
  assert.equal(h.nodes['cs-agent'].hidden, true, '别的项目的事件不能点亮本项目工作台')
  assert.equal(h.s.getState().agentBusy, false)
  globalThis.document = undefined
})
