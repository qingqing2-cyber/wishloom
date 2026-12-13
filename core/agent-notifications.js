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
