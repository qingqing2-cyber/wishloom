import { AsyncLocalStorage } from 'node:async_hooks'

const error = (message, code) => Object.assign(new Error(message), { code })
const LIVE_TASK_CHANNELS = new Set([
  'flow:agentSend', 'flow:agentApprove', 'flow:agentSkip', 'agent:subtaskResume',
  'edit:editorSend', 'edit:editorApprove', 'edit:editorSkip',
])

/** A process-wide barrier shared by IPC and MCP tool calls. No path or Electron dependency. */
export function createStorageOperationGate({ hasBackgroundTasks = () => false, drainTimeoutMs = 15000 } = {}) {
  const context = new AsyncLocalStorage()
  const active = new Set()
  let phase = 'idle'
  let backgroundCheck = hasBackgroundTasks

  const busyError = () => error(
    phase === 'restart' ? '路径迁移已完成，请等待软件重启后再操作' : '存储迁移或备份正在进行，请稍后再试',
    'STORAGE_BUSY',
  )
  const allowed = (channel) => channel === 'config:paths' || (phase === 'restart' && channel === 'storage:restart')

  async function run(channel, fn) {
    if (phase !== 'idle' && !allowed(channel)) throw busyError()
    let finish
    const request = { channel, done: new Promise((resolve) => { finish = resolve }) }
    active.add(request)
    try {
      return await context.run(request, fn)
    } finally {
      active.delete(request)
      finish()
    }
  }

  async function exclusive(fn, { restartOnChange = false } = {}) {
    if (phase !== 'idle') throw busyError()
    phase = 'copying'
    const current = context.getStore()
    try {
      // Set the barrier BEFORE any await so a second request cannot enter between the check and copy.
      const liveRequest = [...active].some((item) => item !== current && LIVE_TASK_CHANNELS.has(item.channel))
      if (liveRequest || await backgroundCheck()) {
        throw error('当前有 Agent、子任务或生成任务正在运行，请等待任务完成后再操作存储', 'STORAGE_TASK_RUNNING')
      }
      const pending = [...active].filter((item) => item !== current).map((item) => item.done)
      if (pending.length) {
        let timer
        try {
          await Promise.race([
            Promise.all(pending),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(error('还有保存或后台请求未完成，请稍后再试', 'STORAGE_DRAIN_TIMEOUT')), drainTimeoutMs)
            }),
          ])
        } finally {
          clearTimeout(timer)
        }
      }
      // A finishing request may have dispatched a background subtask before releasing its slot.
      if (await backgroundCheck()) {
        throw error('后台任务仍在运行，请等待任务完成后再操作存储', 'STORAGE_TASK_RUNNING')
      }
      const result = await fn()
      if (restartOnChange && result?.changed) phase = 'restart'
      return result
    } finally {
      if (phase !== 'restart') phase = 'idle'
    }
  }

  return {
    run,
    exclusive,
    setBackgroundCheck(fn) { backgroundCheck = fn },
    get blocked() { return phase !== 'idle' },
    get pendingRestart() { return phase === 'restart' },
  }
}

export const storageOperations = createStorageOperationGate()
