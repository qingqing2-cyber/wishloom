/**
 * 小说模式切到短剧再切回：运行中的 Agent 状态不能丢（2026-12-18，item 29）。
 *
 * 换模式是同一窗口 location.replace()，页面重载后渲染层的 state.agentBusy 归零，
 * 可主进程的 agentRuns 还在跑。修法分三层：
 *   ① preload 的 agentBusy 把项目 id 传给 flow:agentBusy；
 *   ② 小说模式进书（loadAgentState）按项目查一次，忙就恢复「正在工作…」+ 轻量轮询；
 *   ③ agent 事件带 projectId，两个前端各只认自己的项目。
 *
 * 前两条有静态断言 + 把新增的恢复代码块抽出来用 vm 跑行为；第三条是静态断言。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')
const novel = read('renderer/novel-mode.js')
const app = read('renderer/app.js')
const main = read('main.js')
const preloadCjs = read('preload.cjs')
const preloadMjs = read('preload.mjs')

function sliceFunction(src, name) {
  const start = src.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `找不到 renderer 函数 ${name}`)
  const end = src.indexOf('\n}', start)
  assert.ok(end > start, `找不到 renderer 函数 ${name} 的结尾`)
  return src.slice(start, end + 2)
}

test('preload 把项目 id 传给 flow:agentBusy，主进程仍兼容无参调用（多会话：可再带 sessionId）', () => {
  assert.match(preloadCjs, /agentBusy: \(id, sessionId = ''\) => call\('flow:agentBusy', id, sessionId\)/)
  assert.match(preloadMjs, /agentBusy: \(id, sessionId = ''\) => call\('flow:agentBusy', id, sessionId\)/)
  assert.match(main, /handle\('flow:agentBusy', async \(id, sessionId = ''\) => \{[\s\S]{0,400}agentRuns\.has\(runKey\(pid, sid\)\)/)
  assert.match(main, /const running = pid \? runsOf\(pid\)\.map\(\(r\) => r\.sessionId\) : \[\.\.\.agentRuns\.values\(\)\]\.map\(\(r\) => r\.sessionId\)/)
})

test('小说模式进书按项目查忙状态，恢复界面元素并在空闲时拉历史', () => {
  assert.match(novel, /async function loadAgentState\(\) \{[\s\S]{0,120}stopBusyPoll\(\)[\s\S]{0,1600}await restoreAgentBusy\(\)/)
  assert.match(novel, /async function restoreAgentBusy\(\)/)
  assert.match(novel, /api\.agentBusy\(pid, sid\)/)
  assert.match(novel, /state\.agentBusy = true/)
  assert.match(novel, /setStatus\('正在工作…', true\)/)
  assert.match(novel, /pushTrace\(\{[\s\S]{0,120}key: RESUMED_BUSY_KEY[\s\S]{0,140}正在工作…（切回页面，它还在跑）/)
  assert.match(novel, /function startBusyPoll\(pid, sid = String\(state\.activeSessionId \|\| 'main'\)\)/)
  assert.match(novel, /function stopBusyPoll\(\)/)
  assert.match(novel, /refreshAfterRun\(\)/)
})

test('切书 / idle / aborted / 关窗都会清掉轮询定时器', () => {
  assert.match(novel, /if \(e\.type === 'aborted'\) \{[\s\S]{0,180}stopBusyPoll\(\)/)
  assert.match(novel, /if \(e\.type === 'idle'\) \{[\s\S]{0,180}stopBusyPoll\(\)/)
  assert.match(novel, /window\.addEventListener\('beforeunload', \(\) => \{[\s\S]{0,160}stopBusyPoll\(\)/)
  assert.match(novel, /api\.agentBusy\(state\.projectId, sid\)/)
})

test('agent 事件带 projectId，小说与短剧前端各只画自己项目的事件', () => {
  assert.match(main, /const ev = \{ \.\.\.o, projectId: String\(id \|\| ''\), at: Date\.now\(\) \}/)
  assert.match(novel, /if \(e\.projectId && state\.projectId && String\(e\.projectId\) !== String\(state\.projectId\)\) return/)
  assert.match(app, /if \(e\.projectId && state\.project\?\.id && String\(e\.projectId\) !== String\(state\.project\.id\)\) return/)
})

function makeRestoreHarness({ busy = true } = {}) {
  const start = novel.indexOf('const BUSY_POLL_MS = 2500')
  const end = novel.indexOf('async function loadAgentState()', start)
  assert.ok(start > 0 && end > start, '找不到恢复运行状态的代码块')
  const timers = []
  const calls = { status: [], trace: [], queue: 0, refresh: 0, pump: 0, repaint: 0, busyArgs: [] }
  const state = { projectId: 'book-1', agentBusy: false }
  const TRACE = []
  let busyReply = busy
  const api = {
    agentBusy: async (id) => {
      calls.busyArgs.push(id)
      return { ok: true, data: { busy: typeof busyReply === 'function' ? busyReply(id) : busyReply } }
    },
  }
  const context = {
    state,
    TRACE,
    api,
    agentBusyOf: vm.runInNewContext(`(${sliceFunction(novel, 'agentBusyOf')})`),
    setStatus: (text, on) => calls.status.push([text, on]),
    renderQueue: () => { calls.queue += 1 },
    $: () => ({ id: 'nm-messages' }),
    pushTrace: (entry) => { TRACE.push(entry); calls.trace.push(entry) },
    repaintTrace: () => { calls.repaint += 1 },
    lastReply: () => null,
    settleTrace: () => { for (const t of TRACE) if (t.state === 'doing') t.state = 'done' },
    refreshAfterRun: async () => { calls.refresh += 1 },
    queuePump: () => { calls.pump += 1 },
    setTimeout: (fn, ms) => { const id = timers.length + 1; timers.push({ id, fn, ms, cleared: false }); return id },
    clearTimeout: (id) => { const t = timers.find((x) => x.id === id); if (t) t.cleared = true },
  }
  const src =
    novel.slice(start, end) +
    '\n;globalThis.__restore = { stopBusyPoll, startBusyPoll, dropResumedTrace, restoreAgentBusy, getBusyRestoredPid: () => busyRestoredPid };'
  vm.runInNewContext(src, context)
  return { ctx: context, restore: context.__restore, calls, state, TRACE, timers, setBusy: (v) => { busyReply = v } }
}

test('restoreAgentBusy：按项目查 busy，忙则恢复状态条 / 暂停按钮 / 可见提示并起轮询', async () => {
  const h = makeRestoreHarness({ busy: true })
  const ok = await h.restore.restoreAgentBusy()
  assert.equal(ok, true)
  assert.deepEqual(h.calls.busyArgs, ['book-1'])
  assert.equal(h.state.agentBusy, true)
  assert.deepEqual(h.calls.status.at(-1), ['正在工作…', true])
  assert.ok(h.calls.queue >= 1)
  assert.ok(h.TRACE.some((t) => t.key === 'resumed-busy' && t.state === 'doing'))
  assert.equal(h.restore.getBusyRestoredPid(), 'book-1')
  assert.equal(h.timers.length, 1)
  assert.equal(h.timers[0].cleared, false)
})

test('restoreAgentBusy：主进程说不忙就不改界面', async () => {
  const h = makeRestoreHarness({ busy: false })
  const ok = await h.restore.restoreAgentBusy()
  assert.equal(ok, false)
  assert.equal(h.state.agentBusy, false)
  assert.equal(h.calls.status.length, 0)
  assert.equal(h.timers.length, 0)
})

test('轮询发现主进程空闲后归位、摘掉恢复提示并拉最新历史', async () => {
  const h = makeRestoreHarness({ busy: true })
  await h.restore.restoreAgentBusy()
  assert.equal(h.state.agentBusy, true)
  // 下一次轮询主进程说已经跑完了
  h.setBusy(false)
  const timer = h.timers[0]
  await timer.fn()
  assert.equal(h.state.agentBusy, false)
  assert.deepEqual(h.calls.status.at(-1), ['待命', false])
  assert.ok(!h.TRACE.some((t) => t.key === 'resumed-busy'))
  assert.equal(h.calls.refresh, 1)
  assert.equal(h.calls.pump, 1)
  assert.equal(h.restore.getBusyRestoredPid(), '')
})

test('轮询期间换了书：旧项目的回包不再改新书的界面', async () => {
  const h = makeRestoreHarness({ busy: true })
  await h.restore.restoreAgentBusy()
  // 模拟 loadBook 换到另一本
  h.state.projectId = 'book-2'
  h.state.agentBusy = false
  h.setBusy(false)
  await h.timers[0].fn()
  assert.equal(h.calls.refresh, 0)
  assert.equal(h.calls.pump, 0)
})
