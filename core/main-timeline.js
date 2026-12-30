/**
 * 剪辑工作台 · 时间线 IPC（2026-12-25，领域拆分模块）
 *
 * 命名固定为 main-*.js：tests/ipc-manifest.test.js 会自动扫这里所有 handle(通道名) 注册。
 * 三条通道对应 preload 的三个调用方法 + 一条 `timeline:changed` 广播推送：
 *   timeline:read      (id, chapterId)          → { exists, doc, revision, canUndo, canRedo, ... }
 *   timeline:seed      (id, chapterId, opts)     → 一键铺轨（opts.overwrite=true 覆盖前需界面确认）
 *   timeline:dispatch  (id, chapterId, req)      → 唯一写入口（undo/redo 也是 command: 'history.undo'）
 *
 * 注意：handle() 外层会把返回值包成 { ok:true, data: <这里返回的对象> }。
 * 命令本身的成败在 data.ok 里（业务层错误不抛异常，便于 Agent 读错误改参数）。
 */

import * as store from './store.js'
import { getSharedTimelineService } from './timeline/service.js'

export function installTimelineHandlers({ handle, service, onBroadcast }) {
  if (typeof handle !== 'function') throw new Error('installTimelineHandlers 需要 handle')

  const svc = service || getSharedTimelineService({
    readProject: (id) => store.readProject(id),
    projectDir: (id) => store.projectPath(id),
  })

  // 通过 service.onChange 转发广播：不论变更来自 IPC（用户拖了时间线）还是来自
  // 剪辑师 Agent 工具（直接调 svc.dispatch），界面都能实时收到同一份事件。
  if (typeof onBroadcast === 'function') {
    svc.onChange((payload) => {
      try { onBroadcast(payload) } catch { /* 推送失败不影响写盘 */ }
    })
  }

  handle('timeline:read', async (id, chapterId) => {
    return svc.load(String(id || ''), String(chapterId || ''))
  })

  handle('timeline:seed', async (id, chapterId, opts = {}) => {
    try {
      return await svc.seed(String(id || ''), String(chapterId || ''), opts || {})
    } catch (e) {
      return { ok: false, code: 'SEED_FAILED', error: String(e?.message || e) }
    }
  })

  handle('timeline:dispatch', async (id, chapterId, req = {}) => {
    return svc.dispatch({
      command: req?.command || '',
      args: req?.args && typeof req.args === 'object' ? req.args : {},
      actor: req?.actor === 'agent' ? 'agent' : 'user',
      requestId: req?.requestId || '',
      baseRevision: req?.baseRevision,
      projectId: String(id || ''),
      chapterId: String(chapterId || ''),
    })
  })

  // 导出剪映草稿（含转场/动效关键帧/字幕样式/音量/变速；调色等未支持项会在 warnings 里如实说明）
  handle('timeline:exportDraft', async (id, chapterId, opts = {}) => {
    try {
      const { exportTimelineDraft } = await import('./timeline/to-draft.js')
      return await exportTimelineDraft(String(id || ''), String(chapterId || ''), opts || {})
    } catch (e) {
      return { ok: false, code: 'EXPORT_FAILED', error: `导出剪映草稿失败：${e?.message || e}` }
    }
  })
}
