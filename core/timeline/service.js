/**
 * 剪辑工作台 · Timeline 状态与持久化服务（2026-12-25）
 *
 * 职责（UI 与剪辑师 Agent 的唯一写入口）：
 *   - 按 `${projectId}::${chapterId}` 维护内存文档、撤销/重做栈、幂等 requestId 表；
 *   - 所有修改走同一个 per-key 串行队列（Promise 链），并发 dispatch 不丢更新、不交错；
 *   - baseRevision 过期 → 返回 REVISION_CONFLICT（不覆盖别人刚写的内容）；
 *   - 命令失败 → 不改内存、不 bump revision、不推 undo、不落盘；
 *   - 成功 → revision+1 → 原子写盘 <projectDir>/edit/<chapterId>.timeline.json → 广播变更。
 *
 * 不碰 project.json，不与制作/剪辑 Agent 写整包 project 互相覆盖。
 */

import fs from 'node:fs'
import path from 'node:path'

import { createEmptyTimeline, seedFromProject, applyCommand, MAX_UNDO, TIMELINE_VERSION } from './model.js'

const keyOf = (projectId, chapterId) => `${projectId}\u0000${chapterId}`

function safeChapterFile(chapterId) {
  const s = String(chapterId || '').trim()
  if (!s) throw new Error('chapterId 不能为空')
  const safe = s.replace(/[\\/:*?"<>|\s]/g, '_').replace(/\.\./g, '_')
  return `${safe}.timeline.json`
}

function canvasSizeFor(project) {
  const w = Number(project?.width) || 0
  const h = Number(project?.height) || 0
  if (w > 0 && h > 0) return { width: w, height: h }
  switch (String(project?.aspectRatio || '9:16')) {
    case '16:9': return { width: 1920, height: 1080 }
    case '1:1': return { width: 1080, height: 1080 }
    case '4:3': return { width: 1440, height: 1080 }
    default: return { width: 1080, height: 1920 }
  }
}

export class TimelineService {
  /**
   * @param {{ readProject: Function, projectDir: Function }} deps
   */
  constructor(deps = {}) {
    if (typeof deps.readProject !== 'function' || typeof deps.projectDir !== 'function') {
      throw new Error('TimelineService 需要 { readProject, projectDir }')
    }
    this.deps = deps
    this.cache = new Map()
    this.tails = new Map()
    this.listeners = new Set()
  }

  onChange(fn) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  _emit(payload) {
    for (const fn of [...this.listeners]) {
      try { fn(structuredClone(payload)) } catch { /* 监听者异常不连坐 */ }
    }
  }

  _file(projectId, chapterId) {
    return path.join(this.deps.projectDir(projectId), 'edit', safeChapterFile(chapterId))
  }

  _writeAtomic(projectId, chapterId, doc) {
    const file = this._file(projectId, chapterId)
    const dir = path.dirname(file)
    fs.mkdirSync(dir, { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    try {
      fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), 'utf8')
      fs.renameSync(tmp, file)
    } catch (e) {
      try { fs.unlinkSync(tmp) } catch { /* 临时文件不存在 */ }
      throw e
    }
  }

  _loadFromDisk(projectId, chapterId) {
    const file = this._file(projectId, chapterId)
    try {
      if (!fs.existsSync(file)) return null
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!raw || Number(raw.version) !== TIMELINE_VERSION || !Array.isArray(raw.tracks)) return null
      if (String(raw.chapterId) !== String(chapterId)) return null
      return raw
    } catch {
      // 半截/坏 JSON 不拿它覆盖内存；按不存在处理，上层重新铺轨即可
      return null
    }
  }

  _getEntry(projectId, chapterId) {
    const key = keyOf(projectId, chapterId)
    if (this.cache.has(key)) return this.cache.get(key)
    const doc = this._loadFromDisk(projectId, chapterId)
    const entry = { doc, undo: [], redo: [], recentReq: new Map() }
    this.cache.set(key, entry)
    return entry
  }

  _exclusive(key, fn) {
    const prev = this.tails.get(key) || Promise.resolve()
    const run = prev.catch(() => {}).then(fn)
    this.tails.set(key, run.catch(() => {}))
    return run
  }

  _meta(entry) {
    return {
      canUndo: entry.undo.length > 0,
      canRedo: entry.redo.length > 0,
      undoEntries: entry.undo.slice(-20).reverse().map((u, i) => ({
        step: i + 1,
        command: u.command,
        actor: u.actor,
        summary: u.summary,
        at: u.at,
      })),
      historyDepth: entry.undo.length,
    }
  }

  _baseEmpty(projectId, chapterId) {
    let size = { width: 1080, height: 1920 }
    try { size = canvasSizeFor(this.deps.readProject(projectId)) } catch { /* 项目读不到用默认尺寸 */ }
    return createEmptyTimeline({ projectId, chapterId, ...size })
  }

  /** 只读：看当前时间线（不落盘、不创建工程文件）。 */
  async load(projectId, chapterId) {
    const pid = String(projectId || '').trim()
    const cid = String(chapterId || '').trim()
    if (!pid || !cid) return { projectId: pid, chapterId: cid, exists: false, doc: null, canUndo: false, canRedo: false, undoEntries: [], historyDepth: 0 }
    return this._exclusive(keyOf(pid, cid), async () => {
      const entry = this._getEntry(pid, cid)
      return {
        projectId: pid,
        chapterId: cid,
        exists: Boolean(entry.doc),
        doc: entry.doc ? structuredClone(entry.doc) : null,
        revision: entry.doc?.revision || 0,
        ...this._meta(entry),
      }
    })
  }

  /** 一键铺轨：默认不覆盖已有工程（overwrite=true 才重来，旧的进 undo 可撤回）。 */
  async seed(projectId, chapterId, opts = {}) {
    const pid = String(projectId || '').trim()
    const cid = String(chapterId || '').trim()
    const overwrite = Boolean(opts.overwrite)
    const actor = opts.actor || 'user'
    return this._exclusive(keyOf(pid, cid), async () => {
      const entry = this._getEntry(pid, cid)
      if (entry.doc && !overwrite) {
        return {
          ok: true,
          seeded: false,
          revision: entry.doc.revision,
          doc: structuredClone(entry.doc),
          summary: '这一章的时间线已经存在，没有覆盖（要重来请确认后重新铺轨）',
          ...this._meta(entry),
        }
      }
      const project = await this.deps.readProject(pid)
      if (!project) throw new Error(`项目不存在：${pid}`)
      const next = await seedFromProject(project, cid, opts)
      const v1Count = next.tracks.find((t) => t.id === 'V1')?.clips.length || 0
      next.revision = (entry.doc?.revision || 0) + 1
      next.updatedAt = new Date().toISOString()
      if (entry.doc) {
        entry.undo.push({ command: 'timeline.seed', actor, summary: '重新铺轨前的版本', at: Date.now(), doc: entry.doc })
        if (entry.undo.length > MAX_UNDO) entry.undo.shift()
        entry.redo = []
      }
      this._writeAtomic(pid, cid, next)
      entry.doc = next
      this._emit({ projectId: pid, chapterId: cid, revision: next.revision, actor, command: 'timeline.seed', summary: '一键铺轨完成', changedClipIds: [], timeline: next })
      return {
        ok: true,
        seeded: true,
        revision: next.revision,
        doc: structuredClone(next),
        summary: v1Count
          ? `已按分镜顺序铺好 ${v1Count} 段视频，并带上配音与字幕轨`
          : '已建好空白时间线：这一章还没有出过视频的镜头',
        emptyShots: v1Count === 0,
        ...this._meta(entry),
      }
    })
  }

  /**
   * 命令总线唯一入口。
   * @param {{ projectId:string, chapterId:string, command:string, args?:object, actor?:string,
   *           requestId?:string, baseRevision?:number|null }} req
   */
  async dispatch(req = {}) {
    const projectId = String(req.projectId || '').trim()
    const chapterId = String(req.chapterId || '').trim()
    const command = String(req.command || '').trim()
    const args = req.args && typeof req.args === 'object' ? req.args : {}
    const actor = req.actor === 'agent' ? 'agent' : 'user'
    const requestId = req.requestId ? String(req.requestId) : ''
    const baseRevision = req.baseRevision

    if (!projectId || !chapterId) return { ok: false, code: 'MISSING_IDS', error: '缺少 projectId 或 chapterId' }

    return this._exclusive(keyOf(projectId, chapterId), async () => {
      const entry = this._getEntry(projectId, chapterId)

      // 1) requestId 幂等（防重发/双击/模型重试把同一刀切两遍）
      if (requestId && entry.recentReq.has(requestId)) {
        const cached = structuredClone(entry.recentReq.get(requestId))
        cached.duplicate = true
        return cached
      }

      const finishOk = (payload, cacheResult = true) => {
        const out = {
          ok: true,
          command,
          revision: entry.doc?.revision || 0,
          changedClipIds: [],
          summary: '',
          doc: entry.doc ? structuredClone(entry.doc) : null,
          ...this._meta(entry),
          ...payload,
        }
        if (requestId && cacheResult) {
          entry.recentReq.set(requestId, structuredClone(out))
          if (entry.recentReq.size > 200) {
            const firstKey = entry.recentReq.keys().next().value
            entry.recentReq.delete(firstKey)
          }
        }
        return out
      }

      // 纯保存：把当前内存落盘（确保 flush），不改历史、不涨 revision
      if (command === 'project.save') {
        if (entry.doc) this._writeAtomic(projectId, chapterId, entry.doc)
        return finishOk({ summary: entry.doc ? '已保存' : '还没有内容可保存' })
      }

      // 2) baseRevision 乐观锁（防 Agent 拿旧快照盖掉用户刚拖的片段）
      const curRev = entry.doc?.revision || 0
      if (baseRevision !== undefined && baseRevision !== null && Number(baseRevision) !== curRev) {
        return {
          ok: false,
          code: 'REVISION_CONFLICT',
          error: `时间线刚被改动过（当前版本 ${curRev}，你的基准是 ${baseRevision}），请先重新读取时间线再操作`,
          revision: curRev,
          doc: entry.doc ? structuredClone(entry.doc) : null,
          ...this._meta(entry),
        }
      }

      // 3) 撤销 / 重做
      if (command === 'history.undo') {
        if (!entry.undo.length) {
          return { ok: false, code: 'NOTHING_TO_UNDO', error: '没有可以撤销的操作', revision: curRev, ...this._meta(entry) }
        }
        const cur = entry.doc || this._baseEmpty(projectId, chapterId)
        const snap = entry.undo.pop()
        entry.redo.push({ command: snap.command, actor, summary: snap.summary, at: Date.now(), doc: cur })
        const next = structuredClone(snap.doc)
        next.revision = curRev + 1
        next.updatedAt = new Date().toISOString()
        this._writeAtomic(projectId, chapterId, next)
        entry.doc = next
        this._emit({ projectId, chapterId, revision: next.revision, actor, command: 'history.undo', summary: `撤销：${snap.summary}`, changedClipIds: [], timeline: next })
        return finishOk({ summary: `已撤销「${snap.summary}」`, changedClipIds: [] })
      }

      if (command === 'history.redo') {
        if (!entry.redo.length) {
          return { ok: false, code: 'NOTHING_TO_REDO', error: '没有可以重做的操作', revision: curRev, ...this._meta(entry) }
        }
        const cur = entry.doc || this._baseEmpty(projectId, chapterId)
        const snap = entry.redo.pop()
        entry.undo.push({ command: snap.command, actor, summary: snap.summary, at: Date.now(), doc: cur })
        const next = structuredClone(snap.doc)
        next.revision = curRev + 1
        next.updatedAt = new Date().toISOString()
        this._writeAtomic(projectId, chapterId, next)
        entry.doc = next
        this._emit({ projectId, chapterId, revision: next.revision, actor, command: 'history.redo', summary: `重做：${snap.summary}`, changedClipIds: [], timeline: next })
        return finishOk({ summary: `已重做「${snap.summary}」`, changedClipIds: [] })
      }

      // 4) 普通命令：失败绝不改 entry.doc / undo / 磁盘
      const beforeDoc = entry.doc ? structuredClone(entry.doc) : this._baseEmpty(projectId, chapterId)
      let ctx = {}
      if (args.shotId) {
        try {
          const project = await this.deps.readProject(projectId)
          const shots = Array.isArray(project?.shots) ? project.shots : []
          ctx = { shotById: (sid) => shots.find((s) => String(s.id) === String(sid)) || null }
        } catch (e) {
          return { ok: false, code: 'PROJECT_READ_FAILED', error: `读项目信息失败：${e?.message || e}`, revision: curRev }
        }
      }

      let applied
      try {
        applied = applyCommand(beforeDoc, command, args, ctx)
      } catch (e) {
        return {
          ok: false,
          code: e?.code || 'BAD_COMMAND',
          error: String(e?.message || e),
          revision: curRev,
          doc: entry.doc ? structuredClone(entry.doc) : null,
          ...this._meta(entry),
        }
      }

      const next = applied.doc
      next.revision = curRev + 1
      next.updatedAt = new Date().toISOString()
      entry.undo.push({ command, actor, summary: applied.summary, at: Date.now(), doc: beforeDoc })
      if (entry.undo.length > MAX_UNDO) entry.undo.shift()
      entry.redo = []
      this._writeAtomic(projectId, chapterId, next)
      entry.doc = next

      this._emit({
        projectId,
        chapterId,
        revision: next.revision,
        actor,
        command,
        summary: applied.summary,
        changedClipIds: applied.changedClipIds,
        timeline: next,
      })

      return finishOk({ summary: applied.summary, changedClipIds: applied.changedClipIds })
    })
  }
}

// ------------------------------------------------------------------ 主进程共享单例

let sharedInstance = null

/** 主进程共享实例：UI 的 IPC 与剪辑师 Agent 工具必须拿同一个，数据才不会分叉。 */
export function getSharedTimelineService({ readProject, projectDir }) {
  if (!sharedInstance) sharedInstance = new TimelineService({ readProject, projectDir })
  return sharedInstance
}
