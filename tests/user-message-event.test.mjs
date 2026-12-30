/**
 * 手机端发的话，电脑端界面上看不到（2026-12-20 用户报障）。
 *
 * 根因：电脑端只在「本地发送」时把用户消息画上去；主进程把用户消息写进 history 后
 * 没有发事件，电脑端界面收不到任何「有人说了句话」的信号，只看到「正在思考」。
 * 修法：agentSend 写库后发 user-message，电脑端两个模式收到就重读历史重画。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

test('agentSend 把用户消息写进历史后发 user-message 事件（且在 runLoop 之前）', () => {
  const src = read('core/agent/index.js')
  // 2026-12-25：语音消息也要进历史，push 的对象改成多行（多了 audio 字段），
  // 这里按「role: 'user', text: historyText」定位，不再绑死单行写法。
  const iPush = src.indexOf("role: 'user', text: historyText")
  assert.ok(iPush > 0, '找不到用户消息入历史那行')
  const iSave = src.indexOf('await saveAgentState(projectId, st)', iPush)
  const iEmit = src.indexOf("type: 'user-message'", iPush)
  const iLoop = src.indexOf('return runLoop(', iPush)
  assert.ok(iSave > iPush, '用户消息要先落库')
  assert.ok(iEmit > iSave, '事件要在 saveAgentState 之后发（界面重读历史时才拿得到这条）')
  assert.ok(iLoop > iEmit, '事件要在 runLoop 之前发（先看见人说的话，再看见它在想）')
  // 隔离子任务（depth>0）的 userText 是任务指令，不是用户说的话，不能发
  assert.match(src, /if \(!depth && \(text \|\| attachments\.length(?: \|\| audioClip)?\)\)/)
})

test('电脑端小说模式：收到 user-message 重读历史重画消息', () => {
  const novel = read('renderer/novel-mode.js')
  assert.match(novel, /if \(e\.type === 'user-message'\) \{\s*await refreshAfterRun\(\)/)
})

test('电脑端短剧模式：收到 user-message 重读项目重画消息', () => {
  const app = read('renderer/app.js')
  assert.match(app, /if \(e\.type === 'user-message'\) \{\s*await refreshProject\(\)/)
})

test('手机端：收到 user-message 会刷新历史（电脑 / 另一台手机发的消息也能实时出来）', () => {
  const chat = read('mobile/chat.js')
  assert.match(chat, /if \(t === 'user-message'\) \{[\s\S]{0,160}softRefresh\(120\)/)
})

test('主进程 agentEmit 把事件同时发给窗口和手机 hub（新事件类型走同一条路）', () => {
  const main = read('main.js')
  assert.match(main, /const agentEmit = \(id, o\) => \{[\s\S]{0,2600}agentHub\.publish\(ev\)/)
})
