const oneLine = (value, limit = 180) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit)

/** 将 Agent 的终态事件映射成简洁的系统通知；思考和工具进度不打扰用户。 */
export function agentNotificationFor(event) {
  const type = String(event?.type || '')
  const actor = event?.who === 'editor' ? '剪辑师' : 'Agent'

  if (type === 'need-confirm') {
    const action = oneLine(event?.pending?.label || event?.pending?.tool, 100)
    return {
      title: `许愿台 · ${actor}等待确认`,
      body: action ? `等待你确认：${action}` : '等待你确认下一步操作。',
    }
  }

  if (type === 'reply') {
    return {
      title: `许愿台 · ${actor}已完成`,
      body: '已完成本轮回复，点击通知返回许愿台。',
    }
  }

  if (type === 'error') {
    return {
      title: `许愿台 · ${actor}执行出错`,
      body: oneLine(event?.message, 180) || '本轮执行遇到问题。',
    }
  }

  return null
}

/** 仅当用户开启通知、应用没有前台焦点且系统支持通知时显示。 */
export function shouldShowAgentNotification({ enabled = true, focused = false, supported = true } = {}) {
  return enabled !== false && focused !== true && supported === true
}

/** 按用户设置与窗口焦点决定是否派发通知；依赖注入使调用链可在 Node 测试。 */
export function dispatchAgentNotification(event, {
  Notification,
  enabled = true,
  focused = false,
  supported = true,
  onClick = () => {},
  onError = () => {},
} = {}) {
  const payload = agentNotificationFor(event)
  if (!payload || typeof Notification !== 'function' || !shouldShowAgentNotification({ enabled, focused, supported })) return false

  try {
    const notice = new Notification(payload)
    notice.on?.('click', onClick)
    notice.show()
    return true
  } catch (error) {
    try { onError(error) } catch { /* 日志故障不改变派发结果 */ }
    return false
  }
}

/**
 * 只有整轮真正空闲后才发完成通知。
 *
 * Agent 的 `reply` 也会在自动续跑的轮次边界发出；它只是阶段性文字，不代表任务已结束。
 * 主进程的 `idle` 才表示本次 agentSend / approve 已退出。再等一小段静默窗口，
 * 可吞掉 IPC 返回后立即开始的排队任务；如果期间有新活动，撤销这次完成通知。
 */
export function createAgentNotificationGate(notify, {
  quietMs = 2000,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  if (typeof notify !== 'function') throw new TypeError('notify must be a function')

  const pending = new Map()
  const keyOf = (event, scope) => `${event?.who === 'editor' ? 'editor' : 'agent'}:${String(scope ?? '')}`
  const clear = (key) => {
    const state = pending.get(key)
    if (state?.timer != null) clearTimer(state.timer)
    pending.delete(key)
  }
  const safeNotify = (event) => {
    try { notify(event) } catch { /* 通知失败不能中断 Agent */ }
  }

  return {
    handle(event, scope = '') {
      const type = String(event?.type || '')
      const key = keyOf(event, scope)

      if (type === 'need-confirm') {
        clear(key)
        safeNotify(event)
        return
      }
      if (type === 'reply' || type === 'error') {
        clear(key)
        pending.set(key, { event, timer: null })
        return
      }
      if (type === 'idle') {
        const state = pending.get(key)
        if (!state || state.timer != null) return
        state.timer = setTimer(() => {
          if (pending.get(key) !== state) return
          pending.delete(key)
          safeNotify(state.event)
        }, Math.max(0, Number(quietMs) || 0))
        state.timer?.unref?.()
        return
      }

      // thinking / progress / tool-pick / tool-done 等活动都说明还没真正收工。
      clear(key)
    },
    clear(scope, who = 'agent') {
      clear(`${who === 'editor' ? 'editor' : 'agent'}:${String(scope ?? '')}`)
    },
  }
}
