/**
 * 专家团成员派活记录（2026-12-19）——「专家团队」面板与成员界面要看的运行状态。
 *
 * 每次 expert_team_dispatch 开始/结束都写一条到 <项目目录>/.expert-runs.json；
 * 正在跑的那条还在内存里登记（activeRuns）。进程重启后文件里残留的 running
 * 会被识别成「已中断」（stale），不会永远挂着「在干活」。
 *
 * 成员自己的过程在 project.agent.lanes[laneKey].history 里（isolate.js 的车道），
 * 这里只存「谁、什么任务、什么状态、哪条车道」的索引，不复制正文。
 */
import fs from 'node:fs'
import path from 'node:path'
import { readProject, projectPath } from '../store.js'
import { activeExpertPackage } from './index.js'

const FILE = '.expert-runs.json'
const KEEP = 60
const ACTIVE = new Map() // projectId -> runId（当前这个项目里正在跑的成员任务）

/**
 * 在跑派活的取消控制器：`<projectId>|<runId>` -> AbortController（2026-12-23）。
 *
 * 为什么要它：界面上要能单独停某一位成员（专家团队卡 / 成员面板上的「暂停」），
 * 而工具层拿到的是主对话那条 signal —— 两者不是一回事：
 *   · 父 signal abort（点右下角「暂停」）→ 这里联动 abort，成员跟着停；
 *   · 只停某一位成员（点他那一行的「暂停」）→ 主对话那一轮继续，成员把「被暂停」当结论交回。
 */
const CTRL = new Map()
const keyOf = (projectId, id) => `${String(projectId || '')}|${String(id || '')}`

const clip = (s, n) => {
  const t = String(s ?? '').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

function fileOf(projectId) {
  try {
    const id = String(projectId || '').trim()
    if (!id) return ''
    return path.join(projectPath(id), FILE)
  } catch {
    return ''
  }
}

function readAll(projectId) {
  const f = fileOf(projectId)
  if (!f) return []
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'))
    return Array.isArray(j) ? j.filter((r) => r && typeof r === 'object') : []
  } catch {
    return []
  }
}

function writeAll(projectId, rows) {
  const f = fileOf(projectId)
  if (!f) return
  try {
    const list = rows.slice(-KEEP)
    const tmp = `${f}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(list, null, 1), 'utf8')
    fs.renameSync(tmp, f)
  } catch {
    /* 记录写不进去不影响派活本身 */
  }
}

/** 派活开始：登记一条 running。 */
export function startRun(projectId, { id, member, memberName, task, goal, laneKey } = {}) {
  const pid = String(projectId || '').trim()
  const rid = String(id || '').trim()
  if (!pid || !rid) return
  ACTIVE.set(pid, rid)
  const rows = readAll(pid)
  rows.push({
    id: rid,
    member: String(member || ''),
    memberName: String(memberName || ''),
    task: clip(task, 600),
    goal: clip(goal, 200),
    laneKey: String(laneKey || ''),
    state: 'running',
    startedAt: Date.now(),
    endedAt: 0,
    steps: 0,
    last: '',
    summary: '',
  })
  writeAll(pid, rows)
}

/** 派活进行中：更新步数与最后一步（给面板的「在干活」一个凭据）。 */
export function progressRun(projectId, id, patch = {}) {
  const pid = String(projectId || '').trim()
  const rid = String(id || '').trim()
  if (!pid || !rid) return
  const rows = readAll(pid)
  const i = rows.findIndex((r) => r.id === rid)
  if (i < 0) return
  rows[i] = {
    ...rows[i],
    ...(patch.steps != null ? { steps: Number(patch.steps) || 0 } : {}),
    ...(patch.last != null ? { last: clip(patch.last, 120) } : {}),
  }
  writeAll(pid, rows)
}

/** 派活结束：落状态与结论。 */
export function endRun(projectId, id, { state, summary, steps } = {}) {
  const pid = String(projectId || '').trim()
  const rid = String(id || '').trim()
  if (!pid || !rid) return
  if (ACTIVE.get(pid) === rid) ACTIVE.delete(pid)
  // 跑完了就把取消控制器摘掉：留着的话下一轮同 id 会捡到一条已 abort 的记录
  const rec = CTRL.get(keyOf(pid, rid))
  if (rec) {
    try { rec.off?.() } catch { /* 摘监听失败不影响 */ }
    CTRL.delete(keyOf(pid, rid))
  }
  const rows = readAll(pid)
  const i = rows.findIndex((r) => r.id === rid)
  if (i < 0) return
  rows[i] = {
    ...rows[i],
    state: state === 'done' ? 'done' : 'blocked',
    endedAt: Date.now(),
    ...(summary != null ? { summary: clip(summary, 300) } : {}),
    ...(steps != null ? { steps: Number(steps) || 0 } : {}),
  }
  writeAll(pid, rows)
}

/**
 * 给一次派活登记取消控制器，返回它的 signal（2026-12-23）。
 *
 * 派活工具拿到这个 signal 后传进 runIsolated：
 *   · 界面上点这位成员的「暂停」→ abortRun 掐它；
 *   · 父 signal（右下角「暂停」/ 整轮 abort）断了 → 联动掐它，成员不会跑完 944 章。
 * 重复 bind 同一个 id 时复用已有的控制器（别把已经 abort 的丢掉又新建一个，那样停不下来）。
 */
export function bindRun(projectId, id, parentSignal = null) {
  const pid = String(projectId || '').trim()
  const rid = String(id || '').trim()
  if (!pid || !rid) return parentSignal || null
  const key = keyOf(pid, rid)
  let rec = CTRL.get(key)
  if (!rec) {
    const ac = new AbortController()
    rec = { ac, off: null }
    CTRL.set(key, rec)
  }
  if (parentSignal && rec.ac.signal !== parentSignal && !rec.off) {
    const onAbort = () => {
      try { rec.ac.abort() } catch { /* 已经停过 */ }
    }
    if (parentSignal.aborted) onAbort()
    else {
      try { parentSignal.addEventListener?.('abort', onAbort, { once: true }) } catch { /* 老环境没有 addEventListener */ }
      rec.off = () => { try { parentSignal.removeEventListener?.('abort', onAbort) } catch { /* 同上 */ } }
    }
  }
  return rec.ac.signal
}

/**
 * 暂停派活：`{ id }` 停一条；`{ member }` 停这位成员在跑的；都不给 = 停这个项目所有在跑的。
 * 返回 `{ stopped, ids }`（ids 是运行 id，界面上要拿它去把状态刷成「已中断」）。
 */
export function abortRun(projectId, { id = '', member = '' } = {}) {
  const pid = String(projectId || '').trim()
  if (!pid) return { stopped: 0, ids: [] }
  const wantId = String(id || '').trim()
  const wantMember = String(member || '').trim()
  const ids = []
  for (const [key, rec] of [...CTRL.entries()]) {
    if (!key.startsWith(`${pid}|`)) continue
    const rid = key.slice(pid.length + 1)
    if (wantId && rid !== wantId) continue
    if (wantMember) {
      // 目标既可以是成员 id（界面上传的），也可以是运行 id（排障/内部调用）
      const rows = readAll(pid)
      const row = rows.find((r) => r && r.id === rid)
      if (rid !== wantMember && (!row || String(row.member || '') !== wantMember)) continue
    }
    try { rec.ac.abort() } catch { /* 已经停过 */ }
    try { rec.off?.() } catch { /* 摘监听失败不影响 */ }
    CTRL.delete(key)
    ids.push(rid)
  }
  return { stopped: ids.length, ids }
}

/** 现在这个项目里有哪些派活挂着自己的控制器（给界面/排障用）。 */
export function runningIds(projectId) {
  const pid = String(projectId || '').trim()
  if (!pid) return []
  return [...CTRL.keys()].filter((k) => k.startsWith(`${pid}|`)).map((k) => k.slice(pid.length + 1))
}

/** 测试/清理用：把内存里的「正在跑」标记清掉。 */
export function resetActiveForTest(projectId) {
  if (projectId == null) {
    ACTIVE.clear()
    CTRL.clear()
    return
  }
  const pid = String(projectId)
  ACTIVE.delete(pid)
  for (const key of [...CTRL.keys()]) if (key.startsWith(`${pid}|`)) CTRL.delete(key)
}

function laneHistoryOf(project, laneKey) {
  const h = project?.agent?.lanes?.[String(laneKey || '')]?.history
  return Array.isArray(h) ? h : []
}

/**
 * 专家团队当前状态（右栏卡片用）。
 * 没选专家包 / 选的是单人专家 → { active: null, members: [] }（界面不画这张卡）。
 */
export async function teamStatus(projectId) {
  let p = null
  try { p = await readProject(projectId) } catch { p = null }
  if (!p) return { active: null, members: [] }
  const mode = p?.mode === 'novel' ? 'novel' : 'drama'
  let pkg = null
  try { pkg = activeExpertPackage(mode) } catch { pkg = null }
  if (!pkg || pkg.expertType !== 'team' || !Array.isArray(pkg.members) || !pkg.members.length) {
    return { active: null, members: [] }
  }
  const pid = String(projectId || '').trim()
  const runs = readAll(projectId)
  const activeId = ACTIVE.get(pid) || ''
  const lanes = p?.agent?.lanes || {}

  const members = pkg.members.map((m) => {
    const mine = runs.filter((r) => r && r.member === m.id)
    const last = mine[mine.length - 1] || null
    let status = 'idle'
    if (last) {
      if (last.state === 'running') status = last.id === activeId ? 'running' : 'stale'
      else status = last.state === 'done' ? 'done' : 'blocked'
    }
    const laneHist = last ? laneHistoryOf(p, last.laneKey) : []
    const tail = [...laneHist].reverse().find((x) => x && (x.role === 'assistant' || x.role === 'tool'))
    let lastActivity = last?.last || ''
    if (status === 'running' && tail) {
      lastActivity = clip(
        tail.text || (tail.tool ? `用工具：${tail.tool}` : '') || lastActivity,
        80,
      )
    }
    return {
      id: m.id,
      name: m.displayName || m.profession || m.name || m.id,
      profession: m.profession || '',
      status,
      task: last?.task || '',
      summary: last?.summary || '',
      steps: last?.steps || 0,
      startedAt: last?.startedAt || 0,
      endedAt: last?.endedAt || 0,
      lastActivity,
      // 车道里有多少条记录（0 = 还没开工/没有记录；界面不必显示 0 的）
      laneRecords: lanes[last?.laneKey]?.history?.length || 0,
    }
  })

  return {
    active: {
      id: pkg.id,
      name: pkg.displayName || pkg.name,
      leadName: pkg.lead?.displayName || pkg.lead?.name || '',
      memberCount: members.length,
    },
    members,
  }
}

/** 某位成员的详情：最近几次派活 + 当前这条车道的过程（最后 80 条）。 */
export async function memberDetail(projectId, memberId) {
  let p = null
  try { p = await readProject(projectId) } catch { p = null }
  if (!p) return { ok: false, error: '项目读不到', member: null, runs: [], history: [] }
  const mode = p?.mode === 'novel' ? 'novel' : 'drama'
  let pkg = null
  try { pkg = activeExpertPackage(mode) } catch { pkg = null }
  const id = String(memberId || '').trim()
  const m = pkg && pkg.expertType === 'team' ? (pkg.members || []).find((x) => x.id === id) : null
  if (!pkg || !m) return { ok: false, error: '当前专家团里没有这位成员', member: null, runs: [], history: [] }

  const runs = readAll(projectId).filter((r) => r && r.member === id)
  const last = runs[runs.length - 1] || null
  const activeId = ACTIVE.get(String(projectId || '').trim()) || ''
  let status = 'idle'
  if (last) {
    if (last.state === 'running') status = last.id === activeId ? 'running' : 'stale'
    else status = last.state === 'done' ? 'done' : 'blocked'
  }
  const laneHist = last ? laneHistoryOf(p, last.laneKey) : []
  const slim = (x) => ({
    role: x.role || '',
    text: String(x.text ?? ''),
    thought: String(x.thought ?? ''),
    tool: String(x.tool ?? ''),
    ok: x.ok,
    at: Number(x.at) || 0,
    ...(x.ref ? { ref: x.ref } : {}),
  })
  const history = laneHist.slice(-80).map(slim)

  return {
    ok: true,
    active: {
      id: pkg.id,
      name: pkg.displayName || pkg.name,
      leadName: pkg.lead?.displayName || pkg.lead?.name || '',
    },
    member: { id: m.id, name: m.displayName || m.profession || m.name || m.id, profession: m.profession || '' },
    status,
    task: last?.task || '',
    goal: last?.goal || '',
    summary: last?.summary || '',
    steps: last?.steps || 0,
    startedAt: last?.startedAt || 0,
    endedAt: last?.endedAt || 0,
    laneKey: last?.laneKey || '',
    runs: runs.slice(-6).map((r) => ({
      id: r.id, state: r.state === 'running' ? (r.id === activeId ? 'running' : 'stale') : r.state,
      startedAt: r.startedAt || 0, endedAt: r.endedAt || 0, steps: r.steps || 0,
      task: clip(r.task, 160), summary: clip(r.summary, 160),
    })),
    history,
  }
}
