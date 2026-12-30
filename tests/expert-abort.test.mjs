/**
 * 专家团成员可暂停（2026-12-23 用户报障）。
 *
 * 现象：专家团派活后点「暂停」没反应，一直停不下来。
 * 根因：core/agent/tools-expert.js 调 runIsolated 时没把 signal 传下去 ——
 *   成员车道拿到的是 null，主对话的 AbortController 掐不到它，
 *   主循环只能干等成员把 944 章全写完。
 * 修法：① 派活时把父 signal 接进车道（暂停主对话 = 暂停成员）；
 *       ② 每次派活登记一个自己的 AbortController，界面上能单独暂停某位成员
 *          （新增 expert:abort 通道 + 专家团队卡/成员面板/手机端「暂停」按钮）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8')

test('runs.js 提供派活取消登记：bindRun / abortRun，endRun 会清掉', async () => {
  const src = read('core', 'experts', 'runs.js')
  assert.match(src, /export function bindRun\(/)
  assert.match(src, /export function abortRun\(/)
  // endRun 里要删登记，否则下一轮派活会捡到上一轮的控制器
  assert.match(src, /CTRL\.delete\(keyOf\(/)

  process.env.MANJU_STUDIO_HOME = fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', 'wl-expert-abort-'))
  const store = await import('../core/store.js')
  const runs = await import('../core/experts/runs.js')
  const p = store.createProject({ title: '暂停测试', mode: 'novel' })

  runs.startRun(p.id, { id: 'r1', member: 'writer', memberName: '正文主笔', task: '写第 1 章', goal: '写完', laneKey: 'sub-r1' })
  const sig = runs.bindRun(p.id, 'r1', null)
  assert.equal(typeof sig.aborted, 'boolean')
  assert.equal(sig.aborted, false)

  // 按成员暂停
  const r = runs.abortRun(p.id, { member: 'writer' })
  assert.equal(r.stopped, 1)
  assert.equal(sig.aborted, true, '成员对应的 signal 应被掐断')

  // 已经结束的运行不再登记
  runs.endRun(p.id, 'r1', { state: 'blocked', summary: '已暂停', steps: 3 })
  assert.deepEqual(runs.abortRun(p.id, { member: 'writer' }), { stopped: 0, ids: [] })

  // 父 signal 联动：暂停主对话时成员跟着停
  runs.startRun(p.id, { id: 'r2', member: 'plot', memberName: '选题策划官', task: '拆纲', laneKey: 'sub-r2' })
  const ac = new AbortController()
  const sig2 = runs.bindRun(p.id, 'r2', ac.signal)
  ac.abort()
  assert.equal(sig2.aborted, true, '父 signal  abort 后成员 signal 也应 aborted')

  // 不给 target = 停这个项目所有在跑的派活
  runs.startRun(p.id, { id: 'r3', member: 'editor', memberName: '审稿', task: '去 AI 味', laneKey: 'sub-r3' })
  runs.bindRun(p.id, 'r3', null)
  const all = runs.abortRun(p.id, {})
  assert.equal(all.stopped >= 1, true)
  assert.equal(all.ids.includes('r3'), true)

  runs.resetActiveForTest(p.id)
  fs.rmSync(process.env.MANJU_STUDIO_HOME, { recursive: true, force: true })
})

test('派活工具把取消信号接进成员车道，并在暂停后如实回话', () => {
  const src = read('core', 'agent', 'tools-expert.js')
  assert.match(src, /runs\?\.bindRun\?\.\(ctx\?\.projectId, id, ctx\?\.signal \|\| null\)/)
  assert.match(src, /signal: memberSignal/)
  // 暂停的结论要说清楚「是被暂停的」，并劝主理人别自动重派
  assert.match(src, /res\?\.cancelled/)
  assert.match(src, /被你暂停了/)
})

test('expert:abort 通道注册齐：主进程 / preload / 风险清单 / 手机白名单', () => {
  assert.match(read('main.js'), /handle\('expert:abort', async \(projectId, target = ''\) => \{/)
  assert.match(read('main.js'), /runs\.abortRun\(pid, target \? \{ member: String\(target\) \} : \{\}\)/)
  const cjs = read('preload.cjs')
  const mjs = read('preload.mjs')
  assert.match(cjs, /expertAbort: \(projectId, target = ''\) => call\('expert:abort', projectId, target\)/)
  assert.match(mjs, /expertAbort: \(projectId, target = ''\) => call\('expert:abort', projectId, target\)/)
  assert.match(read('scripts', 'ipc-manifest.mjs'), /'expert:abort': 'write',/)
  assert.match(read('core', 'remote', 'allowlist.js'), /'expert:abort': 'write',/)
})

test('界面上有暂停入口：专家团队卡的在跑成员行 + 成员面板头部', () => {
  const side = read('renderer', 'cap-side.js')
  assert.match(side, /cap-side-team-stop/)
  assert.match(side, /api\.expertAbort/)
  assert.match(side, /stop\.onclick = async \(e\) => \{[\s\S]{0,80}e\.stopPropagation\(\)/)

  const pane = read('renderer', 'expert-team-ui.js')
  assert.match(pane, /et-stop/)
  assert.match(pane, /api\.expertAbort/)
  // 只有「在干活」才给暂停按钮
  assert.match(pane, /st === 'running' && typeof api\.expertAbort === 'function'/)

  const css = read('renderer', 'style.css')
  assert.match(css, /\.cap-side-team-stop/)
  assert.match(css, /\.et-stop/)
})

test('手机端专家团卡也能暂停成员', () => {
  const chat = read('mobile', 'chat.js')
  assert.match(chat, /team-stop/)
  assert.match(chat, /'expert:abort'/)
  const css = read('mobile', 'style.css')
  assert.match(css, /\.team-stop/)
})

test('DOM 实测：专家团队卡展开后出现「暂停」，点它真的掐断成员控制器', async () => {
  const home = fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', 'wl-expert-ui-'))
  process.env.MANJU_STUDIO_HOME = home
  const { makeDom } = await import('./dom-stub.mjs')
  const store = await import('../core/store.js')
  const ex = await import('../core/experts/index.js')
  const runs = await import('../core/experts/runs.js')
  const capSide = await import('../renderer/cap-side.js')
  const teamUi = await import('../renderer/expert-team-ui.js')

  // 造一个最小团队包（形状同 tests/expert-team.test.mjs）
  const dir = path.join(home, 'pkg-abort-team')
  fs.mkdirSync(path.join(dir, '.codebuddy-plugin'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'agents'), { recursive: true })
  const agent = (id, who, prof) =>
    `---\nname: ${id}\ndisplayName:\n  zh: ${who}\nprofession:\n  zh: ${prof}\ndescription: ${prof}\nmaxTurns: 80\n---\n${who}的正文\n`
  fs.writeFileSync(path.join(dir, 'agents', 'lead.md'), agent('lead', '江澜', '统筹'), 'utf8')
  fs.writeFileSync(path.join(dir, 'agents', 'writer.md'), agent('writer', '文茵', '正文主笔'), 'utf8')
  fs.writeFileSync(path.join(dir, '.codebuddy-plugin', 'plugin.json'), JSON.stringify({
    name: 'abort-team', version: '1.0.0', description: '暂停测试包', expertType: 'team',
    displayName: { zh: '测试专家团', en: 'Abort Team' }, profession: { zh: '测试' },
    teamInfo: { leadAgent: 'lead', memberAgents: ['writer'] },
    members: [{ id: 'writer' }],
    agents: ['./agents/lead.md', './agents/writer.md'],
    quickPrompts: [], defaultInitPrompt: { zh: '开始' },
  }, null, 2), 'utf8')
  ex.installFromDir(dir, { mode: 'novel' })
  ex.setActiveExpert('novel', 'abort-team')

  const p = store.createProject({ title: '暂停界面测试', mode: 'novel' })
  const rid = 'sub-abort1'
  runs.startRun(p.id, { id: rid, member: 'writer', memberName: '文茵', task: '写第 113 章', goal: '写完', laneKey: `sub-${rid}` })
  const sig = runs.bindRun(p.id, rid, null)

  const dom = makeDom()
  globalThis.document = dom
  const calls = []
  const api = {
    capList: async () => ({ ok: true, data: { bundles: [{ id: 'goal', enabled: true, removed: false }] } }),
    capCall: async () => ({ ok: false, error: '包没开' }),
    onCapChanged: () => () => {},
    expertTeam: (pid) => runs.teamStatus(pid),
    expertMember: (pid, mid) => runs.memberDetail(pid, mid),
    expertAbort: (pid, target) => {
      calls.push([pid, target])
      return runs.abortRun(pid, { member: String(target) })
    },
  }
  const box = dom.mount('cap-side')
  const cap = capSide.mountCapSide({
    api, el: dom.el, toast: () => {}, root: box,
    projectId: () => p.id, project: () => null,
  })
  const settle = () => new Promise((r) => setTimeout(r, 60))
  await settle()
  const head = dom.byClass('cap-side-team-head')[0]
  assert.ok(head, '专家团队卡应出现')
  head.onclick()
  await settle()

  const stops = dom.byClass('cap-side-team-stop')
  assert.equal(stops.length, 1, '在干活的成员应有一个「暂停」按钮')
  assert.equal(stops[0].textContent, '暂停')
  await stops[0].onclick({ stopPropagation() {} })
  assert.deepEqual(calls, [[p.id, 'writer']])
  assert.equal(sig.aborted, true, '点暂停后成员车道 signal 应被掐断')

  // 成员详情面板在 running 时也给暂停按钮
  const pane = teamUi.installExpertTeam({ api, aside: dom.mount('aside'), getProjectId: () => p.id })
  assert.ok(pane)
  // 重新起一条运行记录，让 status 回到 running
  const rid2 = 'sub-abort2'
  runs.startRun(p.id, { id: rid2, member: 'writer', memberName: '文茵', task: '写第 114 章', goal: '写完', laneKey: `sub-${rid2}` })
  runs.bindRun(p.id, rid2, null)
  pane.open('writer')
  await settle()
  const paneStop = dom.byClass('et-stop')[0]
  assert.ok(paneStop, '成员详情头部应出现「暂停」按钮')
  assert.equal(paneStop.hidden, false)
  await paneStop.onclick()
  assert.equal(calls.length, 2, '点成员面板的暂停也会调 expert:abort')
  assert.equal(calls[1][1], 'writer')

  cap.dispose()
  pane.dispose()
  runs.resetActiveForTest(p.id)
  fs.rmSync(home, { recursive: true, force: true })
})
