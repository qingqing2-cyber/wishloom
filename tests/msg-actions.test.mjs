/**
 * 消息气泡操作条 + 回退/编辑/重新生成（2026-12-19）回归测试。
 * 本地临时目录，不联网、不碰真实项目。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-msg-actions-'))
process.env.MANJU_STUDIO_HOME = home

const store = await import('../core/store.js')
const agent = await import('../core/agent/index.js')

test('agentTruncate：按 ref 截断到这条之前，清待确认/队列，不碰正文', async () => {
  const p = store.createProject({ title: '截断用例', mode: 'novel' })
  await agent.agentReset(p.id)
  const st = await agent.readAgentState(p.id)
  st.history = [
    { role: 'user', text: '第一句', at: 1, ref: 'm00001' },
    { role: 'assistant', text: '第一答', at: 2, ref: 'm00002' },
    { role: 'tool', tool: 'write_manuscript', text: '写了第一章', ok: true, at: 3, ref: 'm00003' },
    { role: 'user', text: '第二句', at: 4, ref: 'm00004' },
    { role: 'assistant', text: '第二答', at: 5, ref: 'm00005' },
  ]
  st.pending = { pendingId: 'p1', tool: 'write_manuscript' }
  st.queue = [{ x: 1 }]
  await agent.saveAgentStateForTest(p.id, st)

  const r = await agent.agentTruncate(p.id, 'm00004')
  assert.equal(r.kept, 3)
  assert.equal(r.removed, 2)
  const after = await agent.readAgentState(p.id)
  assert.deepEqual(after.history.map((m) => m.ref), ['m00001', 'm00002', 'm00003'])
  assert.equal(after.pending, null)
  assert.deepEqual(after.queue, [])
  await assert.rejects(() => agent.agentTruncate(p.id, 'm99999'), /找不到这条消息/)
  await assert.rejects(() => agent.agentTruncate(p.id, ''), /缺少要截断到的消息标号/)
})

test('agentState 返回 modelLabel（当前模型显示名）', async () => {
  const p = store.createProject({ title: '模型标签用例', mode: 'novel' })
  const st = await agent.agentState(p.id)
  assert.equal(typeof st.modelLabel, 'string')
})

test('气泡操作条接线：preload/main/manifest 有 agentTruncate；两渲染层都接上操作条与回退/重发', () => {
  const root = path.resolve(import.meta.dirname, '..')
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8')
  const preload = read('preload.cjs')
  const preloadMjs = read('preload.mjs')
  const main = read('main.js')
  const manifest = read('scripts/ipc-manifest.mjs')
  assert.ok(preload.includes("'flow:agentTruncate'"), 'preload.cjs 缺 agentTruncate')
  assert.ok(preloadMjs.includes("'flow:agentTruncate'"), 'preload.mjs 缺 agentTruncate')
  assert.ok(main.includes("handle('flow:agentTruncate'"), 'main.js 缺 flow:agentTruncate handler')
  assert.ok(manifest.includes("'flow:agentTruncate'"), 'ipc-manifest 缺 flow:agentTruncate')

  const app = read('renderer/app.js')
  const novel = read('renderer/novel-mode.js')
  for (const [name, src] of [['app.js', app], ['novel-mode.js', novel]]) {
    assert.ok(src.includes("from './msg-actions.js'"), `${name} 没引入 msg-actions`)
    assert.ok(src.includes('attachUserActions(') && src.includes('attachAssistantActions('), `${name} 没挂操作条`)
    assert.ok(src.includes('rewindToMessage(') && src.includes('regenerateFromUser('), `${name} 缺回退/重生成`)
    assert.ok(src.includes('agentTruncate('), `${name} 没调 agentTruncate`)
  }
  const actions = read('renderer/msg-actions.js')
  assert.ok(actions.includes('export function attachUserActions'))
  assert.ok(actions.includes('export function attachAssistantActions'))
  assert.ok(actions.includes('speechSynthesis'), '朗读应走本机语音合成')
  assert.ok(actions.includes('thumbUp') && actions.includes('thumbDown'), '赞/踩按钮')
  const css = read('renderer/style.css')
  assert.ok(css.includes('.msg-actions'), 'style.css 缺操作条样式')
  assert.ok(css.includes('.msg-menu'), 'style.css 缺「更多」菜单样式')
  assert.ok(fs.existsSync(path.join(root, 'renderer', 'msg-actions.js')))
})

// ---------------------------------------------------------------- DOM 级：真的画出来的按钮能点

function makeEl(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(), children: [], parentNode: null, className: '', title: '', type: '',
    dataset: {}, style: {}, attrs: {}, _text: '', _handlers: {}, _html: '',
    appendChild(c) { c.parentNode = el; el.children.push(c); return c },
    remove() {
      const p = el.parentNode
      if (p) { const i = p.children.indexOf(el); if (i >= 0) p.children.splice(i, 1) }
    },
    setAttribute(k, v) { el.attrs[k] = v },
    addEventListener(type, fn) { (el._handlers[type] ||= []).push(fn) },
    click() { for (const fn of el._handlers.click || []) fn({ preventDefault() {}, stopPropagation() {} }) },
    get classList() {
      const list = () => String(el.className || '').split(/\s+/).filter(Boolean)
      return {
        contains: (c) => list().includes(c),
        add: (...cs) => { const s = new Set(list()); for (const c of cs) s.add(c); el.className = [...s].join(' ') },
        remove: (...cs) => { const s = new Set(list()); for (const c of cs) s.delete(c); el.className = [...s].join(' ') },
        toggle: (c, on) => {
          const want = on === undefined ? !list().includes(c) : !!on
          if (want) el.classList.add(c); else el.classList.remove(c)
          return want
        },
      }
    },
    get textContent() { return el._text },
    set textContent(v) { el._text = String(v) },
    get innerHTML() { return el._html },
    set innerHTML(v) { el._html = String(v) },
    getBoundingClientRect() { return { left: 100, top: 100 } },
    offsetWidth: 170, offsetHeight: 34,
  }
  return el
}

test('气泡操作条 DOM：用户条/助手条按钮齐全，复制/赞踩/回退/重新生成/删除都能走通', async () => {
  const doc = {
    body: makeEl('body'),
    createElement: (t) => makeEl(t),
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  const mem = new Map()
  const copied = []
  const toasts = []
  const calls = { rewound: 0, edited: 0, regen: 0, deleted: 0 }
  globalThis.document = doc
  globalThis.window = { innerWidth: 1200 }
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)) },
    removeItem: (k) => { mem.delete(k) },
  }
  try {
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText: async (s) => { copied.push(s) } } },
      configurable: true,
    })
  } catch { /* node 版本不许改 navigator 时，下面复制断言会自然失败 */ }

  const mod = await import('../renderer/msg-actions.js')
  const now = Date.now()
  const toast = (m) => toasts.push(m)

  // ---- 用户气泡
  const ub = makeEl('div')
  const ur = mod.attachUserActions(ub, { text: '帮我写第一章', at: now, toast, onRewind: () => calls.rewound++, onEdit: () => calls.edited++ })
  assert.equal(ur.className, 'msg-actions user-actions')
  const uBtns = ur.children.filter((c) => c.className === 'msg-btn')
  assert.equal(uBtns.length, 3, '用户条：复制 + 回退 + 编辑')
  assert.ok(ur.children.some((c) => c.className === 'msg-time' && /^\d{2}:\d{2}$/.test(c.textContent)), '用户条要有时间')
  uBtns[0].click()
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(copied[0], '帮我写第一章')
  uBtns[1].click()
  uBtns[2].click()
  assert.equal(calls.rewound, 1)
  assert.equal(calls.edited, 1)

  // ---- 助手气泡
  const ab = makeEl('div')
  const ar = mod.attachAssistantActions(ab, {
    text: '第一章正文……', at: now, modelLabel: 'ds4.1f · 路由组', fbKey: 'proj-1:m00002',
    toast, onRegenerate: () => calls.regen++, onDelete: () => calls.deleted++,
  })
  assert.equal(ar.className, 'msg-actions assistant-actions')
  const aBtns = ar.children.filter((c) => String(c.className).includes('msg-btn'))
  assert.equal(aBtns.length, 7, '助手条：复制 赞 踩 朗读 转发 重新生成 更多')
  assert.ok(ar.children.some((c) => c.className === 'msg-model' && c.children[1]?.textContent === 'ds4.1f · 路由组'), '模型标签')
  assert.ok(ar.children.some((c) => c.className === 'msg-time'), '时间')

  // 复制
  aBtns[0].click()
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(copied[1], '第一章正文……')
  // 赞 → 亮 + 落 localStorage；再点取消
  const up = aBtns.find((b) => b.title === '这条有用')
  up.click()
  assert.equal(mem.get('xyt-msg-feedback:proj-1:m00002'), 'up')
  assert.ok(up.classList.contains('on'))
  up.click()
  assert.equal(mem.has('xyt-msg-feedback:proj-1:m00002'), false)
  // 转发 = 复制这条消息
  const share = aBtns.find((b) => String(b.title).includes('转发'))
  share.click()
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(copied[2], '第一章正文……')
  // 重新生成
  aBtns.find((b) => b.title === '重新生成').click()
  assert.equal(calls.regen, 1)
  // 更多 → 菜单 → 删除这条回复及之后
  aBtns.find((b) => b.title === '更多').click()
  const menu = doc.body.children.find((c) => c.className === 'msg-menu')
  assert.ok(menu, '点「更多」要弹出菜单')
  assert.match(menu.children[0].textContent, /删除这条回复及之后/)
  menu.children[0].click()
  assert.equal(calls.deleted, 1)
  assert.equal(doc.body.children.some((c) => c.className === 'msg-menu'), false, '点完菜单自己收起来')
})
