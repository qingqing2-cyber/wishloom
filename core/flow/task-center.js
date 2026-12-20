/**
 * 阶段级任务中心 —— 把「每一步可重入」显式化成一条能续跑的流水线。
 *
 * 跟 core/task-state.js 的分工：那边是**批级**断点（某一步里第几批没跑完），
 * 这边是**阶段级**编排（整条片子的 11 个阶段，哪个做完/卡住/跳过）。
 * 两个都落 projects/<id>/.tasks/，都跟项目走不跟进程走 —— 软件关掉重开照样续。
 *
 * 为什么单开一层：project-flow.js 里 p.stage 只是个标量，长流程崩了只能从头再来，
 * 出图/出视频这些花钱的步骤会被重复跑。用户两条硬要求：
 *   「一镜一镜看了没问题再生成下一镜」「不要动我的余额」
 * 靠的就是这里记下的 completed[] —— 已完成阶段 resume 时绝不重跑。
 *
 * 纯本地、零模型调用、零网络。写盘失败也不让 API 崩，返回内存里的最新 run。
 */
import {
  readTaskState, writeTaskState,
} from '../task-state.js'

/** 一条片子从导入到交付的 11 个阶段，顺序即依赖顺序。 */
export const STAGES = [
  { id: 'ingest', label: '导入原文', stageField: 'novel' },
  { id: 'outline', label: '故事大纲' },
  { id: 'script', label: '剧本 / 章节', stageField: 'chapters' },
  { id: 'shots', label: '分镜 / 镜头表', stageField: 'shots' },
  { id: 'characters', label: '角色卡', stageField: 'characters' },
  { id: 'images', label: '分镜图', stageField: 'images' },
  { id: 'videos', label: '视频片段', stageField: 'videos' },
  { id: 'voice', label: '配音', stageField: 'voice' },
  { id: 'audios', label: '音效 / BGM', stageField: 'audios' },
  { id: 'edit', label: '剪辑成片', stageField: 'edit' },
  { id: 'deliver', label: '导出交付', stageField: 'deliver' },
]

const KIND = 'flow-runs'
const ALL = STAGES.map((s) => s.id)
const now = () => new Date().toISOString()

/**
 * 默认计划里自动跳过的阶段（2026-12-19 审计）。
 *  · outline（故事大纲）：短剧线拆镜直接读章节正文，界面上没有单独的大纲步骤；
 *  · audios（音效 / BGM）：core/audio.js 只挂在 Agent 工具上，没有任何 IPC 通道或按钮。
 * 它们留在 pending 里，任何从生成动作自动开出来的 run 都会永远差 1~2 格、永远到不了
 * 100% / done。处理：当一条 run 的 pending **只剩**这些未接线阶段时，自动把它们记进
 * skipped（skipped 不进进度分母），整条 run 随之 done；currentStage 也优先指向真正
 * 有界面动作的下一阶段，不把人指到一个没有按钮的格子上。显式传 stages 的规则不变。
 * 以后真接了界面动作，从这张表里删掉对应项即可。
 */
export const UNWIRED_STAGES = new Set(['outline', 'audios'])
const UNWIRED_SKIP_REASON = '当前版本没有界面动作能完成这一阶段（自动跳过）'

/** pending 只剩未接线阶段时，把它们挪进 skipped。返回是否改动过 run。 */
function retireUnwiredIfLast(run) {
  const pending = Array.isArray(run?.pending) ? run.pending : []
  if (!pending.length || !Array.isArray(run.skipped)) return false
  if (!pending.every((s) => UNWIRED_STAGES.has(s))) return false
  const at = now()
  run.pending = []
  for (const s of pending) {
    if (!run.skipped.some((x) => x && x.stageId === s)) {
      run.skipped.push({ stageId: s, skippedAt: at, reason: UNWIRED_SKIP_REASON })
    }
  }
  return true
}

/**
 * 隐含完成：走到某一步时，说明前面这些阶段必然已经发生（2026-12-19 审计）。
 *  · script（切出章节）→ ingest（原文已导入）：界面上没有单独的「导入」通道映射；
 *  · deliver（导出这一章）→ edit（成片已就位）：不走剪映草稿直接导出也算剪过了。
 */
const IMPLIED_DONE = { script: ['ingest'], deliver: ['edit'] }

/** 从 fromStage（含）往后的阶段 id；不在表里就返回全部。 */
export function stagePlan(fromStage = null) {
  const i = ALL.indexOf(String(fromStage || ''))
  return i < 0 ? [...ALL] : ALL.slice(i)
}

/** 读聚合状态。文件不存在 / 损坏都回一个干净的 {runs:[]}。 */
function load(projectId) {
  try {
    const raw = readTaskState(projectId, KIND)
    if (raw && Array.isArray(raw.runs)) return { runs: raw.runs }
  } catch { /* 坏文件当没有 */ }
  return { runs: [] }
}

/**
 * 一条片子最多留多少条 run 记录。
 *
 * 2026-12-06 审计：原来 runs 只增不减 —— 每点一次「开一条制作」就多一条，
 * 一部长片反复试几十次之后 flow-runs.json 会涨到几 MB，任务中心一打开就要
 * 解析整份文件，越用越慢，而且列表里全是几天前的垃圾记录。留 200 条足够
 * 回溯最近的工作，超出的从最老的开始丢（正在跑的一条都不动）。
 */
const MAX_RUNS = 200

/** 按 createdAt 从新到旧裁剪，running 的永远保留。 */
function trim(agg) {
  if (!Array.isArray(agg.runs) || agg.runs.length <= MAX_RUNS) return agg
  const keep = []
  const running = []
  for (const r of agg.runs) {
    if (r && r.status === 'running') running.push(r)
    else keep.push(r)
  }
  // 非 running 的按时间倒序，取够剩余名额
  const room = Math.max(0, MAX_RUNS - running.length)
  keep.sort((a, b) => String(b?.createdAt || '').localeCompare(String(a?.createdAt || '')))
  agg.runs = [...running, ...keep.slice(0, room)]
  return agg
}

/** 写回。写盘失败只记着，不抛 —— 内存里的 run 照样能返回给调用方。 */
function save(projectId, agg) {
  trim(agg)
  try { writeTaskState(projectId, KIND, { runs: agg.runs }) } catch { /* 只读盘也别崩 */ }
  return agg
}

function findRun(agg, runId) {
  return agg.runs.find((r) => r.runId === String(runId)) || null
}

function refresh(run) {
  retireUnwiredIfLast(run)
  // 下一阶段优先指向真正有界面动作能完成的那个（自动计划的 run 不把用户指到
  // outline / audios 这种没按钮的格子；显式 stages 的 run 严格按用户给的顺序）
  const preferWired = run.meta && run.meta.autoPlan === true
  run.currentStage = (preferWired ? run.pending.find((s) => !UNWIRED_STAGES.has(s)) : undefined) ?? run.pending[0] ?? null
  run.updatedAt = now()
  if (run.status === 'running' && run.pending.length === 0) run.status = 'done'
  return run
}

/** 开一条 run。stages 不给就用 fromStage 往后的全部阶段。 */
export function beginRun(projectId, { runId, fromStage, stages, meta } = {}) {
  const agg = load(projectId)
  const id = String(runId || '').trim() || `run-${Date.now().toString(36)}`
  const explicit = Array.isArray(stages) && stages.length > 0
  const plan = explicit
    ? stages.filter((s) => ALL.includes(s))
    : stagePlan(fromStage)
  const at = now()
  const run = {
    runId: id,
    status: 'running',
    createdAt: at,
    updatedAt: at,
    stages: [...plan],
    pending: [...plan],
    completed: [],
    skipped: [],
    currentStage: null,
    failedStage: null,
    lastError: null,
    recoverable: true,
    meta: { ...(meta && typeof meta === 'object' ? meta : {}), ...(explicit ? {} : { autoPlan: true }) },
  }
  refresh(run)
  agg.runs.push(run)
  save(projectId, agg)
  return run
}

/** 标记某阶段完成。幂等：已完成 / 已跳过的阶段再调一次不会重复消费。 */
export function completeStage(projectId, runId, stageId, { artifacts, notes } = {}) {
  const agg = load(projectId)
  const run = findRun(agg, runId)
  if (!run) return null
  const sid = String(stageId)
  if (run.completed.some((c) => c.stageId === sid) || run.skipped.some((c) => c.stageId === sid)) {
    refresh(run)
    save(projectId, agg)
    return run // 已处理过，直接回，不改 completed
  }
  const at = now()
  run.completed.push({ stageId: sid, completedAt: at, artifacts: artifacts ?? null, notes: String(notes || '') })
  run.pending = run.pending.filter((s) => s !== sid)
  // 隐含完成：走到 script 说明原文已导入；走到 deliver 说明成片已就位
  for (const imp of IMPLIED_DONE[sid] || []) {
    if (!run.pending.includes(imp)) continue
    if (run.completed.some((c) => c.stageId === imp) || run.skipped.some((c) => c.stageId === imp)) continue
    run.completed.push({ stageId: imp, completedAt: at, artifacts: null, notes: `随「${sid}」阶段隐含完成` })
    run.pending = run.pending.filter((s) => s !== imp)
  }
  refresh(run)
  save(projectId, agg)
  return run
}

/** 卡住（没额度 / 崩了）：置 paused，记失败阶段，已完成的一个都不丢。 */
export function failStage(projectId, runId, stageId, { error, recoverable = true } = {}) {
  const agg = load(projectId)
  const run = findRun(agg, runId)
  if (!run) return null
  run.status = 'paused'
  run.failedStage = String(stageId ?? run.currentStage ?? '')
  run.lastError = String(error || '未知原因')
  run.recoverable = Boolean(recoverable)
  run.updatedAt = now()
  save(projectId, agg)
  return run
}

/** 从断点续跑。返回下一个待跑阶段 + 已完成阶段 —— 调用方据此跳过花钱步骤。 */
export function resumeRun(projectId, runId) {
  const agg = load(projectId)
  const run = findRun(agg, runId)
  if (!run) return null
  run.status = 'running'
  run.lastError = null
  run.failedStage = null
  refresh(run)
  save(projectId, agg)
  return {
    run,
    nextStage: run.currentStage,
    completed: run.completed.map((c) => c.stageId),
    skipped: run.skipped.map((c) => c.stageId),
  }
}

/** 跳过某阶段（用户明确说这步不要）。移出 pending，记原因。 */
export function skipStage(projectId, runId, stageId, reason = '') {
  const agg = load(projectId)
  const run = findRun(agg, runId)
  if (!run) return null
  const sid = String(stageId)
  if (!run.completed.some((c) => c.stageId === sid) && !run.skipped.some((c) => c.stageId === sid)) {
    run.skipped.push({ stageId: sid, reason: String(reason || ''), at: now() })
    run.pending = run.pending.filter((s) => s !== sid)
  }
  refresh(run)
  save(projectId, agg)
  return run
}

/** 取消：留痕，不删记录（审计要看得到这条曾经跑过）。 */
export function cancelRun(projectId, runId) {
  const agg = load(projectId)
  const run = findRun(agg, runId)
  if (!run) return null
  run.status = 'cancelled'
  run.updatedAt = now()
  save(projectId, agg)
  return run
}

/** 全部 run，按创建时间倒序。 */
export function listRuns(projectId) {
  return [...load(projectId).runs].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
}

export function getRun(projectId, runId) {
  const r = findRun(load(projectId), runId)
  return r ? { ...r } : null
}

/** 给界面 / Agent 看的聚合视图。pct 把 skipped 从分母剔除（跳过的就该当作已消化）。 */
export function taskCenterSummary(projectId) {
  const runs = listRuns(projectId)
  const by = (s) => runs.filter((r) => r.status === s).length
  return {
    total: runs.length,
    running: by('running'),
    paused: by('paused'),
    cancelled: by('cancelled'),
    done: by('done'),
    runs: runs.map((r) => {
      const done = (r.completed || []).length
      const pending = (r.pending || []).length
      const total = done + pending // skipped 不计入分母
      return {
        runId: r.runId,
        status: r.status,
        currentStage: r.currentStage ?? null,
        progress: { done, pending, total, pct: total ? Math.round((done / total) * 100) : 100 },
        lastError: r.lastError || null,
        updatedAt: r.updatedAt || null,
      }
    }),
  }
}

/** 清掉已结束的旧 run，保留 running / paused（那些还能续）。 */
export function clearFinished(projectId) {
  const agg = load(projectId)
  const before = agg.runs.length
  agg.runs = agg.runs.filter((r) => r.status !== 'done' && r.status !== 'cancelled')
  save(projectId, agg)
  return { removed: before - agg.runs.length, kept: agg.runs.length }
}

/**
 * 硬删一条 run：任意状态都能删（包括 running），不留痕。
 *
 * 和 cancelRun 的分工：cancelRun 是「这条作废了，但审计要看得到它跑过」；
 * deleteRun 是「这条是我点错了 / 不要了，从列表里彻底拿掉」。
 * 只动 .tasks/flow-runs.json，项目里的分镜 / 图 / 视频一个字节都不碰。
 *
 * 2026-12-06 审计：原来 running 的也能删，删掉之后那一步如果还活着，
 * 收尾时 completeStage 找不到 run 就静默什么都不写 —— 用户看到的是
 * 「记录没了」，实际上是进度永远停在删除前那一刻。现在 running 的必须先取消。
 */
export function deleteRun(projectId, runId) {
  const id = String(runId || '').trim()
  if (!id) return { deleted: false, runId: '', reason: '没有给 runId' }
  const agg = load(projectId)
  const target = findRun(agg, id)
  if (target && target.status === 'running') {
    return {
      deleted: false,
      runId: id,
      kept: agg.runs.length,
      reason: '这条还在跑，先点「作废」再删；直接删会让它收尾时找不到记录',
    }
  }
  const before = agg.runs.length
  agg.runs = agg.runs.filter((r) => r.runId !== id)
  const deleted = agg.runs.length < before
  if (deleted) save(projectId, agg)
  return { deleted, runId: id, kept: agg.runs.length }
}

/**
 * 从项目本身数出「哪些阶段是真的有东西了」。
 *
 * 为什么要这个：autoAdvance 原来只认「哪个 IPC 通道跑完」，通道没映射到
 * （用户手动改了图、从别处导入、旧版本留下的项目）就一律不算，任务中心
 * 显示的进度和项目里的实际产物对不上。
 *
 * 这里只数**看得见的产物**，不猜意图：
 *   script     → 有镜头带了画面描述
 *   shots      → 有镜头
 *   characters → 有角色卡
 *   images     → 有镜头出了图
 *   videos     → 有镜头出了视频
 *   voice      → 有镜头出了音频，或有角色配了音色
 * 大纲 / 音效BGM / 剪辑 / 交付这几步没有可数的落盘产物，不在这里判。
 */
const CARD_FILE = (card) => {
  if (!card || typeof card !== 'object') return ''
  const vs = Array.isArray(card.versions) ? card.versions : []
  if (!vs.length) return String(card.file || '')
  const cur = vs.find((v) => Number(v?.n) === Number(card.current)) || vs[vs.length - 1]
  return String(cur?.file || '')
}

export function sniffStages(project) {
  const p = project && typeof project === 'object' ? project : {}
  const chapters = Array.isArray(p.chapters) ? p.chapters : []
  const shots = []
  for (const c of chapters) {
    const list = Array.isArray(c?.shots) ? c.shots : []
    for (const s of list) shots.push(s)
  }
  const characters = Array.isArray(p.characters) ? p.characters : []
  const has = {
    script: shots.some((s) => String(s?.visualZh || s?.visualEn || '').trim()),
    shots: shots.length > 0,
    characters: characters.length > 0,
    images: shots.some((s) => CARD_FILE(s?.image)),
    videos: shots.some((s) => CARD_FILE(s?.video)),
    voice: shots.some((s) => CARD_FILE(s?.audio))
      || characters.some((c) => c?.voiceProfile?.voiceBrief || c?.voiceProfile?.matchedVoice),
  }
  return Object.keys(has).filter((k) => has[k])
}

/**
 * 生成链自动记账：跑完一个阶段就自己记上，不用 Agent 想起来调 completeStage。
 *
 * 为什么必须有这个：completeStage 原来只有 bridge 路由，生成链里一行调用都没有，
 * 所以任务中心永远停在 0/11 —— 不是用户没跑，是根本没人记账，这功能一直在骗人。
 *
 * 策略（尽量少打扰）：
 *   1. 有挂起的 run 就续它 —— 用户按「续跑」的语义优先，不去新开一条把断点顶掉。
 *   2. 否则用最近那条在跑的 run。
 *   3. 一条都没有才新开，从这一阶段起算。
 *   4. 阶段名不认识就什么都不做，绝不抛错 —— 记账失败不能连累生成。
 */
export function autoAdvance(projectId, stageId) {
  const sid = String(stageId || '').trim()
  if (!ALL.includes(sid)) return { advanced: false, runId: '', created: false, reason: '不是已知阶段' }

  const agg = load(projectId)
  const runs = [...agg.runs].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))

  const paused = runs.find((r) => r.status === 'paused')
  if (paused) {
    // 续上那条挂起的：状态回到 running，已经做完的阶段跳过。
    // 必须先写回盘 —— completeStage 是重新 load 的，只改内存会被它覆盖掉。
    paused.status = 'running'
    paused.lastError = null
    paused.updatedAt = now()
    save(projectId, agg)
    const run = completeStage(projectId, paused.runId, sid)
    return { advanced: true, runId: paused.runId, created: false, resumed: true, run }
  }

  const running = runs.find((r) => r.status === 'running')
  if (running) {
    if (!running.stages.includes(sid)) {
      // 这条 run 的计划里没有这一阶段（比如从 edit 起算的），扩进去再记
      running.stages.push(sid)
      if (!running.pending.includes(sid)) running.pending.push(sid)
      save(projectId, agg)
    }
    const already = running.completed.some((c) => c.stageId === sid) || running.skipped.some((c) => c.stageId === sid)
    if (already) return { advanced: false, runId: running.runId, created: false, reason: '这一阶段已经记过了' }
    const run = completeStage(projectId, running.runId, sid)
    return { advanced: true, runId: running.runId, created: false, run }
  }

  // 一条都没有：从这一阶段起新开一条，并把它记成已完成
  const fresh = beginRun(projectId, { fromStage: sid })
  const run = completeStage(projectId, fresh.runId, sid)
  return { advanced: true, runId: fresh.runId, created: true, run }
}
