import assert from 'node:assert/strict'
import fs from 'node:fs'
import { test } from 'node:test'

import { agentNotificationFor, dispatchAgentNotification, shouldShowAgentNotification } from '../core/agent-notifications.js'

test('Agent 通知仅覆盖等待确认、完成和错误终态', () => {
  assert.deepEqual(agentNotificationFor({ type: 'need-confirm', pending: { label: '生成分镜' } }), {
    title: '许愿台 · Agent等待确认',
    body: '等待你确认：生成分镜',
  })
  assert.deepEqual(agentNotificationFor({ type: 'reply' }), {
    title: '许愿台 · Agent已完成',
    body: '已完成本轮回复，点击通知返回许愿台。',
  })
  assert.equal(agentNotificationFor({ type: 'thinking' }), null)
})

test('通知开关关闭、应用有焦点或系统不支持时不发送通知', () => {
  assert.equal(shouldShowAgentNotification({ enabled: false, focused: false, supported: true }), false)
  assert.equal(shouldShowAgentNotification({ enabled: true, focused: true, supported: true }), false)
  assert.equal(shouldShowAgentNotification({ enabled: true, focused: false, supported: false }), false)
  assert.equal(shouldShowAgentNotification({ enabled: true, focused: false, supported: true }), true)
})

test('派发终态系统通知并让点击通知恢复窗口', () => {
  const notices = []
  const clicks = []
  class FakeNotification {
    constructor(payload) { this.payload = payload; notices.push(this) }
    on(event, callback) { if (event === 'click') this.click = callback }
    show() { this.shown = true }
  }
  const onClick = () => clicks.push('restore')
  assert.equal(dispatchAgentNotification({ type: 'need-confirm', who: 'editor' }, {
    Notification: FakeNotification,
    enabled: true,
    focused: false,
    supported: true,
    onClick,
  }), true)
  assert.equal(notices[0].payload.title, '许愿台 · 剪辑师等待确认')
  assert.equal(notices[0].shown, true)
  notices[0].click()
  assert.deepEqual(clicks, ['restore'])
})

test('通知被关闭时不构造系统通知；系统异常会被转交记录', () => {
  let created = 0
  class FakeNotification { constructor() { created += 1 } }
  assert.equal(dispatchAgentNotification({ type: 'reply' }, { Notification: FakeNotification, enabled: false }), false)
  assert.equal(created, 0)

  let caught = ''
  class BrokenNotification { constructor() { throw new Error('notification-failure') } }
  assert.equal(dispatchAgentNotification({ type: 'reply' }, {
    Notification: BrokenNotification,
    onError: (error) => { caught = error.message },
  }), false)
  assert.equal(caught, 'notification-failure')
})

test('主进程把设置开关和两个 Agent 的终态事件接到系统通知', () => {
  const main = fs.readFileSync(new URL('../main.js', import.meta.url), 'utf8')
  assert.match(main, /store\.loadConfig\(\)\?\.ui\?\.agentNotify !== false/)
  assert.equal((main.match(/showAgentSystemNotification\(ev\)/g) || []).length, 2)
})
