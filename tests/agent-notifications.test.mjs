import assert from 'node:assert/strict'
import fs from 'node:fs'
import { test } from 'node:test'

import { agentNotificationFor, createAgentNotificationGate, dispatchAgentNotification, shouldShowAgentNotification } from '../core/agent-notifications.js'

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

test('主进程把两个 Agent 的事件交给空闲门控，而不是逐条直接通知', () => {
  const main = fs.readFileSync(new URL('../main.js', import.meta.url), 'utf8')
  assert.match(main, /store\.loadConfig\(\)\?\.ui\?\.agentNotify !== false/)
  assert.match(main, /createAgentNotificationGate\(showAgentSystemNotification, \{ quietMs: 2000 \}\)/)
  assert.match(main, /agentNotificationGate\.clear\(pid\)/)
  assert.match(main, /agentNotificationGate\.clear\(id, 'editor'\)/)
  assert.equal((main.match(/agentNotificationGate\.handle\(ev, id\)/g) || []).length, 2)
})

function fakeClock() {
  let now = 0
  let nextId = 0
  const jobs = new Map()
  return {
    setTimer(fn, delay) {
      const timer = { id: ++nextId, unref() {} }
      jobs.set(timer, { fn, due: now + delay })
      return timer
    },
    clearTimer(timer) { jobs.delete(timer) },
    advance(ms) {
      now += ms
      for (;;) {
        const next = [...jobs.entries()]
          .filter(([, job]) => job.due <= now)
          .sort((a, b) => a[1].due - b[1].due)[0]
        if (!next) break
        jobs.delete(next[0])
        next[1].fn()
      }
    },
  }
}

test('中间回复不会通知；idle 后的静默期遇到新活动会取消通知', () => {
  const clock = fakeClock()
  const notices = []
  const gate = createAgentNotificationGate((event) => notices.push(event), {
    quietMs: 100,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  })

  gate.handle({ type: 'reply', text: '第 1 轮阶段回复' }, 'project-a')
  assert.equal(notices.length, 0)
  gate.handle({ type: 'idle' }, 'project-a')
  clock.advance(50)
  gate.handle({ type: 'progress', text: '开始自动续跑第 2 轮' }, 'project-a')
  clock.advance(200)
  assert.equal(notices.length, 0)

  gate.handle({ type: 'reply', text: '任务全部完成' }, 'project-a')
  gate.handle({ type: 'idle' }, 'project-a')
  clock.advance(99)
  assert.equal(notices.length, 0)
  clock.advance(1)
  assert.deepEqual(notices.map((event) => event.text), ['任务全部完成'])
})

test('错误只在 idle 后通知；等待确认立即通知并取消同一 Agent 的完成通知', () => {
  const clock = fakeClock()
  const notices = []
  const gate = createAgentNotificationGate((event) => notices.push(event), {
    quietMs: 100,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  })

  gate.handle({ type: 'error', message: 'provider timeout' }, 'project-a')
  assert.equal(notices.length, 0)
  gate.handle({ type: 'idle' }, 'project-a')
  gate.handle({ type: 'need-confirm', pending: { label: '改写章节' } }, 'project-a')
  assert.deepEqual(notices.map((event) => event.type), ['need-confirm'])
  clock.advance(100)
  assert.deepEqual(notices.map((event) => event.type), ['need-confirm'])

  gate.handle({ type: 'need-confirm', who: 'editor', pending: { label: '导出成片' } }, 'project-a')
  assert.deepEqual(notices.map((event) => event.type), ['need-confirm', 'need-confirm'])
  gate.handle({ type: 'error', message: 'provider timeout' }, 'project-a')
  gate.handle({ type: 'idle' }, 'project-a')
  clock.advance(100)
  assert.deepEqual(notices.map((event) => event.type), ['need-confirm', 'need-confirm', 'error'])
})
