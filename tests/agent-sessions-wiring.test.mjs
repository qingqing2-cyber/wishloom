/**
 * Agent 多会话接线测试（2026-12-21）。
 * 钉住：主进程按「项目+会话」隔离运行、事件带 sessionId、IPC/白名单/预加载齐全、
 * 两个模式的右栏都有会话条与浮层列表、事件与排队按会话隔离。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { IPC_RISK } from '../scripts/ipc-manifest.mjs'
import { REMOTE_CHANNELS } from '../core/remote/allowlist.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const main = read('main.js')
const preloadCjs = read('preload.cjs')
const preloadMjs = read('preload.mjs')
const app = read('renderer/app.js')
const indexHtml = read('renderer/index.html')
const novel = read('renderer/novel-mode.js')
const novelHtml = read('renderer/novel-mode.html')

test('[1] 主进程：运行记录按「项目+会话」隔离，事件与 idle 都带 sessionId', () => {
  assert.match(main, /const runKey = \(pid, sid\) => `\$\{String\(pid \|\| ''\)\}::\$\{String\(sid \|\| ''\)\}`/)
  assert.match(main, /agentRuns\.set\(key, \{ projectId: pid, sessionId: String\(sid \|\| ''\), ac \}\)/)
  assert.match(main, /const emitFor = \(id, sid\) => \(o\) => agentEmit\(id, \{ \.\.\.\(o \|\| \{\}\), sessionId: \(o && o\.sessionId\) \|\| sid \}\)/)
  assert.match(main, /agentEmit\(id, \{ type: 'idle', sessionId: sid, at: Date\.now\(\) \}\)/)
  // 2026-12-25：多了第 5 个参数 audio（语音消息），老调用不传就是 null
  assert.match(main, /handle\('flow:agentSend', async \(id, text, images = \[\], sessionId = '', audio = null\)/)
  assert.match(main, /agentSend\(id, text, \{ signal, images, audio, sessionId: sid, onEvent: emitFor\(id, sid\) \}\)/)
  assert.match(main, /handle\('flow:agentApprove', async \(id, pendingId, sessionId = ''\)/)
  assert.match(main, /handle\('flow:agentSkip', async \(id, pendingId, sessionId = ''\)/)
  assert.match(main, /handle\('flow:agentAbort', async \(id, opts\) => \{[\s\S]{0,900}sessionId: run\.sessionId/)
})

test('[2] 主进程：会话 IPC 齐全（列表/新建/切换/改名/删除），并登记进权限清单与手机白名单', () => {
  for (const ch of ['flow:agentSessions', 'flow:agentSessionNew', 'flow:agentSessionSwitch', 'flow:agentSessionRename', 'flow:agentSessionDelete']) {
    assert.ok(main.includes(`handle('${ch}'`), `main.js 少了 ${ch}`)
    assert.ok(IPC_RISK[ch], `ipc-manifest 少了 ${ch}`)
    assert.ok(REMOTE_CHANNELS[ch], `allowlist 少了 ${ch}`)
  }
  assert.match(main, /handle\('flow:agentSessionDelete'[\s\S]{0,220}agentRuns\.has\(runKey\(id, sid\)\)[\s\S]{0,120}先暂停再删/)
  assert.match(main, /handle\('flow:agentReset'[\s\S]{0,220}agentRuns\.has\(runKey\(id, sid\)\)/)
  assert.match(main, /handle\('flow:agentBusy', async \(id, sessionId = ''\) => \{[\s\S]{0,400}agentRuns\.has\(runKey\(pid, sid\)\)/)
})

test('[3] 预加载：新方法齐全，旧方法都能带 sessionId', () => {
  for (const src of [preloadCjs, preloadMjs]) {
    for (const fn of ['agentSessions', 'agentSessionNew', 'agentSessionSwitch', 'agentSessionRename', 'agentSessionDelete']) {
      assert.ok(src.includes(`${fn}:`), `preload 少了 ${fn}`)
    }
    assert.match(src, /agentSend: \(id, text, images = \[\], sessionId = '', audio = null\) => call\('flow:agentSend', id, text, images, sessionId, audio\)/)
    assert.match(src, /agentApprove: \(id, pendingId, sessionId = ''\) => call\('flow:agentApprove', id, pendingId \|\| '', sessionId\)/)
    assert.match(src, /agentReset: \(id, sessionId = ''\) => call\('flow:agentReset', id, sessionId\)/)
    assert.match(src, /agentTruncate: \(id, beforeRef, sessionId = ''\) => call\('flow:agentTruncate', id, beforeRef, sessionId\)/)
  }
})

test('[4] 短剧模式：右栏会话条 + 浮层列表 + 事件/排队按会话隔离', () => {
  assert.ok(indexHtml.includes('id="sess-bar"'))
  assert.ok(indexHtml.includes('id="sess-current"'))
  assert.ok(indexHtml.includes('id="btn-sess-new"'))
  assert.ok(indexHtml.includes('id="sess-menu"'))
  for (const fn of ['syncSessionBar', 'renderSessionMenu', 'toggleSessionMenu', 'loadSessions', 'switchAgentSession', 'newAgentSession', 'renameAgentSession', 'deleteAgentSession']) {
    assert.ok(app.includes(`function ${fn}`), `app.js 少了 ${fn}`)
  }
  assert.match(app, /const evSid = String\(e\.sessionId \|\| ''\)[\s\S]{0,260}evSid !== currentSessionId\(\)/)
  assert.match(app, /function queueOf\(who = state\.who\) \{[\s\S]{0,400}String\(q\.sessionId \|\| ''\) === sid/)
  assert.match(app, /api\.agentSessionSwitch\(id, target\)/)
  assert.match(app, /api\.agentSessionNew\(id, \{\}\)/)
  assert.match(app, /api\.agentSessionRename\(id, sid, clean\)/)
  assert.match(app, /api\.agentSessionDelete\(id, sid\)/)
  assert.match(app, /const show = Boolean\(state\.project\) && !isEditor\(\)[\s\S]{0,120}bar\.hidden = !show/)
})

test('[5] 小说模式：同样的会话条 + 浮层列表 + 事件/排队按会话隔离', () => {
  assert.ok(novelHtml.includes('id="nm-sess-bar"'))
  assert.ok(novelHtml.includes('id="nm-sess-current"'))
  assert.ok(novelHtml.includes('id="btn-nm-sess-new"'))
  assert.ok(novelHtml.includes('id="nm-sess-menu"'))
  for (const fn of ['syncNovelSessBar', 'renderNovelSessMenu', 'toggleNovelSessMenu', 'loadNovelSessions', 'switchNovelSession', 'newNovelSession', 'renameNovelSession', 'deleteNovelSession']) {
    assert.ok(novel.includes(`function ${fn}`), `novel-mode.js 少了 ${fn}`)
  }
  assert.match(novel, /const evSid = String\(e\.sessionId \|\| ''\)[\s\S]{0,260}evSid !== currentNovelSessionId\(\)/)
  assert.match(novel, /const mine = QUEUE\.filter\(\(q\) => String\(q\.sessionId \|\| ''\) === currentNovelSessionId\(\)\)/)
  assert.match(novel, /api\.agentSessionSwitch\(pid, target\)/)
  assert.match(novel, /api\.agentSessionNew\(pid, \{\}\)/)
  assert.match(novel, /api\.agentSessionRename\(pid, sid, clean\)/)
  assert.match(novel, /api\.agentSessionDelete\(pid, sid\)/)
  assert.match(novel, /api\.agentBusy\(pid, sid\)/)
})
