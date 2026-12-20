/**
 * 远程事件总线（2026-12-20，手机端 · M1）。
 *
 * 为什么单独有一个 hub：主进程的 agentEmit() 原来只把事件 send 给两个窗口
 * （短剧主窗口 + 小说模式窗口），手机不在里面。现在手机通过 WebSocket 订阅，
 * 需要一处「广播 + 按项目过滤 + 可补发」的地方：
 *   · publish(ev)：主进程每产生一条事件就丢进来，带 projectId 的按项目归属；
 *   · subscribe(fn)：远程连接挂上来，只收自己订阅的项目；
 *   · replay({ projectId, since })：手机断线重连后按时间戳把漏掉的补回来
 *     （环形缓冲，只留最近 limit 条，不落盘，重启后靠 agentState / run.log 兜底）。
 *
 * 纯 Node、零依赖、不 import store —— 主进程和测试都能直接 import。
 */

export function createEventHub({ limit = 800 } = {}) {
  const cap = Math.max(1, Math.floor(Number(limit) || 800))
  /** @type {Array<object>} */
  const buffer = []
  /** @type {Set<(ev: object) => void>} */
  const leaky = new Set()

  return {
    /** 发布一条事件。任何订阅者抛错都不许把发布方（Agent 循环）带崩。 */
    publish(ev) {
      if (!ev || typeof ev !== 'object') return
      buffer.push(ev)
      if (buffer.length > cap) buffer.splice(0, buffer.length - cap)
      for (const fn of [...leaky]) {
        try {
          fn(ev)
        } catch {
          /* 单个连接坏了，不影响其他连接 */
        }
      }
    },

    /** 订阅全部事件（调用方按 projectId 自己过滤）。返回退订函数。 */
    subscribe(fn) {
      if (typeof fn !== 'function') return () => {}
      leaky.add(fn)
      return () => leaky.delete(fn)
    },

    /**
     * 补发：取 at > since 的事件；给了 projectId 就只要这个项目的。
     * 按时间升序，最多返回 limit 条（取最近的）。
     */
    replay({ projectId = '', since = 0, limit: take = 200 } = {}) {
      const pid = String(projectId || '')
      const after = Number(since) || 0
      const max = Math.max(1, Math.floor(Number(take) || 200))
      const rows = buffer.filter((ev) => {
        if (pid && String(ev.projectId || '') !== pid) return false
        return (Number(ev.at) || 0) > after
      })
      return rows.slice(-max)
    },

    size() {
      return buffer.length
    },

    /** 测试用：清空缓冲与订阅。 */
    reset() {
      buffer.length = 0
      leaky.clear()
    },
  }
}

/** 主进程 + 远程网关共用的那一个实例（agentEmit 往里 publish）。 */
export const agentHub = createEventHub({ limit: 800 })
