/**
 * 手机端多会话接线测试（2026-12-21）。
 * 电脑端多会话接口已经开了；手机端要真的能用，得同时满足：
 *   · 对话页头部有会话条 + 会话弹层（新建 / 切换 / 改名 / 删除）
 *   · 发消息 / 审批 / 暂停 / 重置都带上当前会话 id（不然电脑端会按「活动会话」乱跑）
 *   · 事件按 sessionId 路由：别的会话的过程不画进当前对话
 *   · 远程白名单放行会话通道、SW 缓存版本升过
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

const chat = read('mobile/chat.js')
const css = read('mobile/style.css')
const html = read('mobile/index.html')
const sw = read('mobile/sw.js')
const allowlist = read('core/remote/allowlist.js')

test('手机端会话条与会话弹层：新建 / 切换 / 改名 / 删除都走电脑端会话通道', () => {
  assert.match(chat, /rpc\('flow:agentSessionNew', id, \{\}\)/)
  assert.match(chat, /rpc\('flow:agentSessionSwitch', id, target\)/)
  assert.match(chat, /rpc\('flow:agentSessionRename', id, sid, clean\)/)
  assert.match(chat, /rpc\('flow:agentSessionDelete', id, sid\)/)
  assert.match(chat, /function openSessionSheet\(\)/)
  assert.match(chat, /class: 'sess-btn'/)
  assert.match(chat, /class: 'btn mini ghost sess-new'/)
  assert.match(chat, /class: `sess-item\$\{sid === cur \? ' active' : ''\}`/)
  assert.match(chat, /class: 'sess-act danger'/)
})

test('手机端发消息 / 审批 / 暂停 / 重置都带上当前会话 id', () => {
  assert.match(chat, /const activeSid = \(\) => String\(state\?\.activeSessionId \|\| state\?\.sessionId \|\| ''\)/)
  assert.match(chat, /rpc\('flow:agentSend', id, text, payloadImgs, activeSid\(\)\)/)
  assert.match(chat, /rpc\('flow:agentApprove', id, p\.pendingId \|\| '', activeSid\(\)\)/)
  assert.match(chat, /rpc\('flow:agentSkip', id, p\.pendingId \|\| '', activeSid\(\)\)/)
  assert.match(chat, /rpc\('flow:agentAbort', id, \{ sessionId: activeSid\(\) \}\)/)
  assert.match(chat, /rpc\('flow:agentReset', id, activeSid\(\)\)/)
})

test('手机端事件按 sessionId 路由：别的会话只更新状态点，不画进当前对话', () => {
  assert.match(chat, /const evSid = String\(ev\.sessionId \|\| ''\)/)
  assert.match(chat, /if \(evSid && curSid && evSid !== curSid\) \{/)
  assert.match(chat, /bgStatus\[evSid\] = 'run'/)
  assert.match(chat, /bgStatus\[evSid\] = 'wait'/)
  assert.match(chat, /delete bgStatus\[evSid\]/)
})

test('手机端会话条样式、缓存版本与远程白名单同步', () => {
  assert.match(css, /\.sess-row \{/)
  assert.match(css, /\.sess-btn \{/)
  assert.match(css, /\.sess-item\.active \{/)
  assert.match(html, /\?v=202612\d\d[a-z]/)
  assert.match(sw, /xyt-mobile-shell-v\d+/)
  assert.match(sw, /\?v=202612\d\d[a-z]/)
  for (const ch of ['flow:agentSessions', 'flow:agentSessionNew', 'flow:agentSessionSwitch', 'flow:agentSessionRename', 'flow:agentSessionDelete']) {
    assert.match(allowlist, new RegExp(`'${ch}':`), `白名单缺少 ${ch}`)
  }
})
