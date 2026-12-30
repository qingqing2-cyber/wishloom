/**
 * 漫剧 Agent —— 主循环。
 *
 * 一句话：让模型拿着工具表，一步一步把活儿干完，每干完一步停下来给人看。
 *
 * 一轮对话长这样：
 *   人说话 → 模型挑一个工具 → （要问人吗？）→ 执行 → 把结果喂回去 → 它接着挑下一个
 *                                                       ↑ 直到它说要回答人、或者干完了
 *
 * 三种工具分三档停法（这一档是用户定的：默认每一步都停）：
 *   read  不问，直接跑（看一眼、查一下，没有副作用）
 *   text  停下问（改的是卡里的字，虽然能回滚，但人要看一眼）
 *   gen   停下问，并且要说清"这一步要跑模型、大概多久"（出图出视频花钱花时间）
 * auto 模式下 text 也自动跑，只剩 gen 会停 —— 那就是"全自动"。
 *
 * 状态存在 project.agent 里，跟项目一起走：关软件、断电，下次打开接着来。
 */
import { readProject, writeProject, loadConfig, resolveLlm, dataRoot, APP_ROOT, listProjectRoots, projectPath } from '../store.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import path from 'node:path'
import { chat, getCompressProxy, biliConversationId } from '../llm.js'
import { storeAgentImages } from '../agent-images.js'
import { storeAgentAudio } from '../agent-audio.js'
import * as bili from '../bili.js'
import { overlay } from '../prompt-loader.js'
import { promptFileForRunner, activeFlavor } from '../agent-presets.js'
import { normalizeMode } from '../modes.js'
import * as cowrite from '../cowrite.js'
import * as memory from '../memory.js'
import * as routing from '../routing.js'
import * as styleProfile from '../style-profile.js'
import * as compact from '../compact.js'
import * as toolOutput from '../tool-output.js'
import * as manuscript from '../manuscript.js'
import * as blueprint from '../blueprint.js'
import * as chapterBrief from '../chapter-brief.js'
import * as novelDoc from '../novel-doc.js'
import { initLibraryIndexSync } from '../library-index-sync.js'
// 资料库增删改自动增量同步向量索引：幂等挂载（main.js 里也会挂一次，只生效一次）。
initLibraryIndexSync()
import { chapterLengthAgentRetryFeedback, MAX_CHAPTER_REWRITES } from '../chapter-length.js'
import { budgetChars, growthChars } from '../context-window.js'
import { toolByName, toolCatalog, toolsForMode, suggestTools, teamLeadBlockedHint, TOOLS, toolKind } from './tools.js'
import { activeExpertPackage } from '../experts/index.js'
import { currentMemberRole, buildLeadPrompt, buildMemberPrompt } from '../experts/runtime.js'
import { shouldAsk, normalizeLevel, describeLevel, approvalPromptLine } from './policy.js'
import { isWriteTool } from './policy.js'
import { checkPaths, explain } from './sandbox.js'
import { nativeTools, nativeToAction, nativeToolsEnabled } from './protocol.js'
import { buildSkillPrompt, suggestSkillsFor } from './skill-prompt.js'
import os from 'node:os'
// hooks.js 是「一堆具名函数」，没有聚合导出 —— 必须整模块导入再点。
// 写成 `import { hooks as capHooks }` 会让整个 agent 模块在加载期就抛
// SyntaxError（does not provide an export named 'hooks'），主进程起来就是一片空白。
import * as capHooks from '../dsh-lite/hooks.js'
import * as capIndex from '../dsh-lite/index.js'
import { append as capLog } from '../dsh-lite/log.js'
import { getBundle, isOn } from '../dsh-lite/registry.js'
import {
  DEFAULT_LIMITS,
  normalizeLimits,
  parseAgentAction,
  agentActionIssue,
  progressOfAction,
  summarizeProgress,
  decideContinue,
  continuationPrompt,
  progressTextForStatus,
  isContinueMessage,
  unavailableWriteClaimDisposition,
  claimsWriteBlocked,
  parseDsmlToolCalls,
  hasDsmlMarkup,
} from './continuation.js'
import { protocolBlock, hasProtocol } from './protocol.js'

/**
 * 一轮最多跑多少步、到顶后要不要自动接着做 —— 全部从设置页读，不再写死 24。
 *
 * 用户 m04167 原文：「上一轮 24 步到顶了。接着往下做，别重头再来；
 * 能一句话说清进度继续说。」所以这里是：
 *   ① 默认 200 步（设置页可改），应急环境变量 MANJU_AGENT_MAX_STEPS 兜底；
 *   ② 到顶时把同一份 history 压成一句进度写进 project.agent.progress；
 *   ③ 自动续跑保留 history，不重发开场白、不从头拆章，轮数有上限。
 * 真正的刹车仍是「有没有在推进」：连续没成功 / 同一参数反复重试。
 */
function agentLimits() {
  try {
    return normalizeLimits(loadConfig(), process.env)
  } catch {
    return { ...DEFAULT_LIMITS }
  }
}

/**
 * 目标能力现在怎么说 —— 该不该再跑一轮。
 *
 * 为什么要过 isOn 而不是直接调 api：
 *   目标是**默认关**的能力包。关着的时候它的状态文件里可能还留着上次的
 *   objective（用户开过一次又关掉），直接读 api 会让「关掉目标」变成
 *   「悄悄继续按老目标续跑」—— 用户关开关的意思是别再管它了。
 *
 * 整段包 try：目标读坏了只该让续跑退回按步数那套，不该把这一轮弄崩。
 */
function goalGate() {
  try {
    if (!isOn(dataRoot(), 'goal')) return null
    const api = getBundle('goal')?.api
    if (typeof api?.shouldContinue !== 'function') return null
    return api.shouldContinue()
  } catch {
    return null
  }
}

/** 续跑时插进提示词的那一句（没目标/已关就返回空串）。 */
function goalPromptLine() {
  try {
    if (!isOn(dataRoot(), 'goal')) return ''
    const api = getBundle('goal')?.api
    return typeof api?.promptLine === 'function' ? String(api.promptLine() || '') : ''
  } catch {
    return ''
  }
}

/** 记一轮（目标开了才记）。 */
function goalBump() {
  try {
    if (!isOn(dataRoot(), 'goal')) return null
    const api = getBundle('goal')?.api
    return typeof api?.bump === 'function' ? api.bump() : null
  } catch {
    return null
  }
}
/** 连续这么多步都没成功过一次 → 判定卡住。 */
const STUCK_NO_PROGRESS = 8
/** 同一个「工具+参数」第几次出现就直接拦（循环守卫在下面还有一道）。 */
const STUCK_REPEAT = 3
/**
 * 只留最近这么多条历史。
 *
 * 60 → 240（2026-12-08，m37917「让 Agent 每轮把累积的完整历史发上去」）。
 * 60 条这条线本身就是压缩不工作的原因之一：历史被裁到 60 条、约 8 万字符，
 * 永远滚不到 bili 的「增长 5 万 token」门槛，账本 blocks 恒为 0。
 * 240 条 ≈ 30 万字符，但压缩层会在 6 万字符处先折叠，实际落盘的远小于这个数 ——
 * 压完只剩一条摘要 + 十几条原文，project.json 不会因此爆炸。
 */
const HISTORY_KEEP = 240
/**
 * 「搜索类」工具：它们的参数每次都不一样（换个词再搜），argsKey 认不出是同一件事。
 * 维护者最容易在这里打转 —— 每搜一次都能拿到结果，于是以为「再搜一次就找到了」。
 * 单轮里这类工具调超过 SEARCH_BUDGET 次就刹车。
 */
const SEARCH_TOOLS = new Set(['web_search', 'find_skill', 'find_mcp_server', 'github_find', 'find_package', 'dsh_session_search'])
const SEARCH_BUDGET = 5

/**
 * draftTarget：写正文时是「直接落库」还是「只出候选」。
 * commit = 老行为，工具直接写进 project.json；candidate = 只把文字回给界面，等人点「采用」。
 * 和 mode（step/auto/full，管的是「要不要停下来问人」）是两件事：
 * 一个是「写不写」，一个是「问不问」，可以组合（比如候选 + 全自动 = 一路写草稿、一份都不落库）。
 */
const EMPTY = { history: [], pending: null, queue: [], mode: 'step', draftTarget: 'commit', turns: 0, providerId: '', progress: null }

/**
 * 待确认动作的版本号。
 *
 * 为什么必须有：一个项目的对话可能同时开在两个窗口里（短剧主窗口 + 小说窗口），
 * 子任务面板也能触发确认。如果「确认」只按「现在有没有 pending」判断，
 * 就会出现：A 窗口先把 A 批了、循环往前走到 B，B 窗口那张还写着 A 的卡
 * 一点 —— 直接把 B 执行了，而 B 的卡他从没看过。
 *
 * 所以每个 pending 带一个 id，确认/跳过时把界面上那个 id 带回来，
 * 对不上就拒绝并让对方刷新 —— 宁可让他重点一次，也不能替他放行没看过的动作。
 */
let pendingSeq = 0
/** 上一次报过「被裁掉几条」的记分牌：键是 `项目|车道`。只为去重，不进 project.json。 */
const wireDroppedSeen = new Map()
function newPendingId() {
  pendingSeq += 1
  return `p${Date.now().toString(36)}${pendingSeq.toString(36)}`
}

// ------------------------------------------------------------------ 状态
//
// lane（对话车道）：同一个项目上可以同时跑不止一段对话 —— 主对话一条，每个子任务一条。
// 存法：主对话还是 project.agent 本身（界面读的就是它），车道存在 project.agent.lanes[lane]。
//
// 为什么用 AsyncLocalStorage 而不是给 20 个函数加参数：
//   readAgentState / saveAgentState 被 40 多处调用，一路加 lane 会漏，漏一处就串台
//   （上一版的「名字只剩第一个字」就是这种串台）。ALS 让「当前在哪条道」跟着异步链走，
//   子任务并发跑也不会互相拿错（用户 m37179：子智能体要能看到真正的项目）。
const laneStore = new AsyncLocalStorage()
/**
 * 同时留几条车道。
 *
 * 3 → 8（2026-12-08）：子任务默认允许 5 个并发、上限可配到 20，3 条车道的轮换
 * 会在并发派活时把还在跑的那条删掉 —— 它下一步就读到空历史。这里放宽到 8，
 * 并且**正在跑的车道不参与轮换**（见 saveAgentState）。
 */
const LANE_KEEP = 8
/**
 * 车道里的历史保留条数 —— 和主对话分开。
 *
 * 主对话 240 条是为了让压缩层有东西可压；车道是子任务的一次性对话，
 * 详情页只读最后 40 条（core/agent/isolate.js），留 240 条纯属占体积。
 * 而 project.json 每保存一次就要整份重写一遍、还要复制一份 .bak：
 * 多出来的每个字节都是「每一步都付一次」的写盘成本。
 */
const LANE_HISTORY_KEEP = 80
/**
 * 所有车道加起来的字符预算（约 1.2M ≈ 1.2MB）。
 *
 * 用来兜住「一个项目里反复派子任务」的情况：条数上限管不住单条特别长的工具结果，
 * 这里按实际字符数再兜一层，超了就从最旧的**空闲**车道开始丢。
 */
const LANES_TOTAL_CHARS = 1200000
/** 正在跑的车道（lane 名集合）：轮换时必须留着。 */
const laneActive = new Set()

/** 在这条车道上跑 fn（子任务用）。没有 lane 就是主对话。 */
export function withLane(lane, fn) {
  const key = String(lane || '')
  if (!key) return fn()
  laneActive.add(key)
  const done = () => laneActive.delete(key)
  try {
    const r = laneStore.run(key, fn)
    // 异步体跑完才解保护；同步返回也立即解开。
    if (r && typeof r.finally === 'function') return r.finally(done)
    done()
    return r
  } catch (e) {
    done()
    throw e
  }
}

const laneOf = () => String(laneStore.getStore() || '')

// ------------------------------------------------------------------ 多会话（2026-12-21）
//
// 口径：**活动会话仍然住在 project.agent 根上**（history/pending/queue/turns…），
// 其余会话存在 project.agent.sessions[id]。切换 = 把当前根归档进 sessions、把目标记录换到根上。
// 这样旧项目（没有 sessions 字段）零迁移成本，老的 project.agent.history 读写和旧测试全部照旧。
//
// 后台会话（用户切走了但那一轮还在跑）用 sessionStore 记住「我现在在哪条会话」：
// 读状态时如果 ALS 里的 sessionId 不是活动会话，就去 sessions[id] 取；写状态时也只写那一条，
// 不碰根上的活动会话 —— 用户切会话不会把正在后台跑的对话弄丢或串台。
const sessionStore = new AsyncLocalStorage()
const SESSION_DEFAULT_TITLE = '新会话'
const SESSION_FIELDS = ['history', 'pending', 'queue', 'turns', 'providerId', 'progress', 'formatErrors', 'refSeq']

/** 在这条会话里跑 fn（后台会话 / 按会话发消息时用）。 */
export function withSession(sessionId, fn) {
  const sid = String(sessionId || '')
  if (!sid) return fn()
  return sessionStore.run(sid, fn)
}

const sessionOf = () => String(sessionStore.getStore() || '')

/** 从第一条用户消息起会话名（最多 24 字）。 */
export function deriveSessionTitle(history) {
  const list = Array.isArray(history) ? history : []
  const first = list.find((m) => m && m.role === 'user' && String(m.text || '').trim())
  const raw = String(first?.text || '').replace(/\s+/g, ' ').trim()
  if (!raw) return ''
  return raw.length > 24 ? `${raw.slice(0, 24)}…` : raw
}

function autoSessionTitle(cur, edited, history) {
  if (edited) return String(cur || '').trim() || SESSION_DEFAULT_TITLE
  const derived = deriveSessionTitle(history)
  return derived || String(cur || '').trim() || SESSION_DEFAULT_TITLE
}

let sessionSeq = 0
function newSessionId() {
  sessionSeq += 1
  return `s${Date.now().toString(36)}${sessionSeq.toString(36)}`
}

/** 把 p.agent 补齐成带会话字段的形状（只改内存里的副本，不落盘）。 */
function ensureSessions(p) {
  const raw = p?.agent && typeof p.agent === 'object' ? p.agent : {}
  const a = { ...raw }
  if (!a.activeSessionId || typeof a.activeSessionId !== 'string') a.activeSessionId = 'main'
  if (!Array.isArray(a.sessionOrder) || !a.sessionOrder.length) a.sessionOrder = [a.activeSessionId]
  if (!a.sessionOrder.includes(a.activeSessionId)) a.sessionOrder.unshift(a.activeSessionId)
  if (!a.sessions || typeof a.sessions !== 'object' || Array.isArray(a.sessions)) a.sessions = {}
  const sessions = {}
  for (const [id, r] of Object.entries(a.sessions)) {
    if (!r || typeof r !== 'object') continue
    const rec = { ...r, id }
    rec.title = String(rec.title || '').trim() || SESSION_DEFAULT_TITLE
    rec.titleEdited = Boolean(rec.titleEdited)
    rec.history = Array.isArray(rec.history) ? rec.history : []
    rec.pending = rec.pending ?? null
    rec.queue = Array.isArray(rec.queue) ? rec.queue : []
    rec.turns = Number(rec.turns) || 0
    rec.providerId = String(rec.providerId || '')
    rec.progress = rec.progress ?? null
    rec.formatErrors = Array.isArray(rec.formatErrors) ? rec.formatErrors : []
    rec.refSeq = Number(rec.refSeq) || 0
    rec.createdAt = Number(rec.createdAt) || Date.now()
    rec.updatedAt = Number(rec.updatedAt) || rec.createdAt
    rec.sessionCompactLane = rec.sessionCompactLane != null ? String(rec.sessionCompactLane) : `session:${id}`
    sessions[id] = rec
  }
  a.sessions = sessions
  if (typeof a.sessionTitle !== 'string' || !a.sessionTitle.trim()) {
    a.sessionTitle = deriveSessionTitle(a.history) || SESSION_DEFAULT_TITLE
  }
  if (a.titleEdited == null) a.titleEdited = false
  a.sessionCreatedAt = Number(a.sessionCreatedAt) || Number(a.createdAt) || Number(a.updatedAt) || Date.now()
  if (a.sessionCompactLane == null) a.sessionCompactLane = a.activeSessionId === 'main' ? '' : `session:${a.activeSessionId}`
  p.agent = a
  return a
}

/** 活动会话（根）→ 可归档的记录。 */
function recordFromActive(a) {
  return {
    id: a.activeSessionId,
    title: a.sessionTitle || SESSION_DEFAULT_TITLE,
    titleEdited: Boolean(a.titleEdited),
    history: Array.isArray(a.history) ? a.history : [],
    pending: a.pending ?? null,
    queue: Array.isArray(a.queue) ? a.queue : [],
    turns: a.turns ?? 0,
    providerId: a.providerId || '',
    progress: a.progress ?? null,
    formatErrors: Array.isArray(a.formatErrors) ? a.formatErrors : [],
    refSeq: a.refSeq ?? 0,
    createdAt: a.sessionCreatedAt || a.updatedAt || Date.now(),
    updatedAt: a.updatedAt || Date.now(),
    sessionCompactLane: String(a.sessionCompactLane ?? ''),
  }
}

function sessionSummary(id, rec, activeId) {
  const hist = Array.isArray(rec.history) ? rec.history : []
  const last = [...hist].reverse().find((m) => m && (m.role === 'user' || m.role === 'assistant') && String(m.text || '').trim())
  return {
    id,
    // 活动会话（根）用 sessionTitle，归档记录用 title —— 两个都认
    title: String(rec.title || rec.sessionTitle || SESSION_DEFAULT_TITLE),
    createdAt: Number(rec.createdAt || rec.sessionCreatedAt) || 0,
    updatedAt: Number(rec.updatedAt) || Number(rec.createdAt || rec.sessionCreatedAt) || 0,
    messageCount: hist.length,
    preview: String(last?.text || '').replace(/\s+/g, ' ').slice(0, 60),
    hasPending: Boolean(rec.pending),
    active: id === activeId,
  }
}

/** 会话列表（按最近更新排）。 */
export async function agentSessions(projectId) {
  const p = await readProject(projectId)
  const a = ensureSessions(p)
  const all = [sessionSummary(a.activeSessionId, a, a.activeSessionId)]
  for (const [id, rec] of Object.entries(a.sessions)) {
    if (id === a.activeSessionId) continue
    all.push(sessionSummary(id, rec, a.activeSessionId))
  }
  all.sort((x, y) => Number(y.updatedAt) - Number(x.updatedAt))
  return { activeId: a.activeSessionId, sessions: all }
}

/** 当前活动会话 id（主进程按项目+会话维护运行状态时用）。 */
export async function agentActiveSession(projectId) {
  const p = await readProject(projectId)
  return ensureSessions(p).activeSessionId
}

/** 新建会话：把当前会话归档进 sessions，根上换成一个空会话并设为活动。 */
export async function agentSessionNew(projectId, { title = '' } = {}) {
  const p = await readProject(projectId)
  const a = ensureSessions(p)
  const id = newSessionId()
  const now = Date.now()
  const clean = String(title || '').trim().slice(0, 60)
  const archived = { ...a.sessions, [a.activeSessionId]: recordFromActive(a) }
  p.agent = {
    ...a,
    activeSessionId: id,
    sessionOrder: [...a.sessionOrder, id],
    sessions: archived,
    sessionTitle: clean || SESSION_DEFAULT_TITLE,
    titleEdited: Boolean(clean),
    sessionCreatedAt: now,
    sessionCompactLane: `session:${id}`,
    history: [], pending: null, queue: [], turns: 0, providerId: '', progress: null, formatErrors: [], refSeq: 0,
    updatedAt: now,
  }
  await writeProject(p)
  return { id, activeId: id, title: p.agent.sessionTitle }
}

/** 切换活动会话：归档当前、把目标记录换到根上。 */
export async function agentSessionSwitch(projectId, sessionId) {
  const id = String(sessionId || '')
  if (!id) throw new Error('缺少会话 id')
  const p = await readProject(projectId)
  const a = ensureSessions(p)
  if (id === a.activeSessionId) return { activeId: id }
  const target = a.sessions[id]
  if (!target) throw new Error('没有这个会话（可能已被删除）')
  const archived = { ...a.sessions, [a.activeSessionId]: recordFromActive(a) }
  delete archived[id]
  const next = {
    ...a,
    activeSessionId: id,
    sessions: archived,
    sessionOrder: a.sessionOrder.includes(id) ? a.sessionOrder : [...a.sessionOrder, id],
    sessionTitle: target.title || SESSION_DEFAULT_TITLE,
    titleEdited: Boolean(target.titleEdited),
    sessionCreatedAt: target.createdAt || Date.now(),
    sessionCompactLane: String(target.sessionCompactLane ?? (id === 'main' ? '' : `session:${id}`)),
  }
  for (const k of SESSION_FIELDS) next[k] = target[k] ?? EMPTY[k]
  p.agent = next
  await writeProject(p)
  return { activeId: id }
}

/** 重命名会话（手动改过之后自动标题不再覆盖它）。 */
export async function agentSessionRename(projectId, sessionId, title) {
  const id = String(sessionId || '')
  const clean = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 60)
  if (!clean) throw new Error('会话名字不能为空')
  const p = await readProject(projectId)
  const a = ensureSessions(p)
  if (id === a.activeSessionId) {
    p.agent = { ...a, sessionTitle: clean, titleEdited: true }
  } else {
    const prev = a.sessions[id]
    if (!prev) throw new Error('没有这个会话')
    p.agent = { ...a, sessions: { ...a.sessions, [id]: { ...prev, title: clean, titleEdited: true, updatedAt: Date.now() } } }
  }
  await writeProject(p)
  return { ok: true, id, title: clean }
}

/** 删除会话：删非活动只删那条；删活动自动切到最近更新的其它会话；删光了留一个新会话。 */
export async function agentSessionDelete(projectId, sessionId) {
  const id = String(sessionId || '')
  const p = await readProject(projectId)
  const a = ensureSessions(p)
  if (id !== a.activeSessionId) {
    if (!a.sessions[id]) throw new Error('没有这个会话')
    const sessions = { ...a.sessions }
    delete sessions[id]
    p.agent = { ...a, sessions, sessionOrder: a.sessionOrder.filter((x) => x !== id) }
    await writeProject(p)
    return { ok: true, activeId: a.activeSessionId }
  }
  const others = Object.entries(a.sessions)
    .filter(([k]) => k !== id)
    .sort((x, y) => (Number(y[1].updatedAt) || 0) - (Number(x[1].updatedAt) || 0))
  if (others.length) {
    const [nid, rec] = others[0]
    const sessions = { ...a.sessions }
    delete sessions[nid]
    const next = {
      ...a,
      activeSessionId: nid,
      sessions,
      sessionOrder: a.sessionOrder.filter((x) => x !== id),
      sessionTitle: rec.title || SESSION_DEFAULT_TITLE,
      titleEdited: Boolean(rec.titleEdited),
      sessionCreatedAt: rec.createdAt || Date.now(),
      sessionCompactLane: String(rec.sessionCompactLane ?? (nid === 'main' ? '' : `session:${nid}`)),
    }
    for (const k of SESSION_FIELDS) next[k] = rec[k] ?? EMPTY[k]
    p.agent = next
    await writeProject(p)
    return { ok: true, activeId: nid }
  }
  p.agent = {
    ...a,
    history: [], pending: null, queue: [], turns: 0, providerId: '', progress: null, formatErrors: [], refSeq: 0,
    sessionTitle: SESSION_DEFAULT_TITLE, titleEdited: false, updatedAt: Date.now(),
  }
  await writeProject(p)
  return { ok: true, activeId: a.activeSessionId }
}

/**
 * 把压缩存档里的摘要块还原成对话里的「折叠卡」。
 *
 * 2026-12-10 用户 m42895：对话里看不到最开始的历史。查下来不是存档丢了 ——
 * `.agent-compact.json` 里有 83 块、原文也都在；是 `saveAgentStateNow` 每轮只留
 * 最后 240 条，把位于 history 开头的 compact 摘要头一起截掉了，界面失去了入口。
 *
 * 这里只补回摘要头，不把原文塞回 history（原文留在存档，点卡片时再取）。
 * 老摘要头标记 wireSkip：界面要看全部，模型只拿最新一份摘要 + 最近对话，
 * 不能把 83 份摘要全发上去把上下文再次撑爆。
 */
function compactHeadOf(b) {
  const items = Number(b?.items) || (Array.isArray(b?.original) ? b.original.length : 0)
  const note = b?.originalDropped
    ? '原文已超出保留上限，只剩摘要'
    : `原文可用 context_expand({id:"${b?.id || ''}"}) 调回来`
  return {
    role: 'compact',
    blockId: b?.id || '',
    foldFrom: b?.foldFrom || '',
    foldTo: b?.foldTo || '',
    folded: `${items} 条`,
    items,
    text: `（前面 ${items} 条历史已压缩成摘要，${note}）\n${b?.summary || ''}`,
    at: Number(b?.at) || 0,
    originalDropped: Boolean(b?.originalDropped),
  }
}

function withCompactHeads(projectId, history, lane = '') {
  const list = Array.isArray(history) ? history : []
  const laneKey = String(lane || '')
  let archived = []
  try { archived = compact.blocks(projectId) } catch { /* 存档坏了不拦 Agent */ }
  // 压缩块按车道隔离（A4）：主对话只看 lane 为空的块（老数据没有 lane 字段 = 主对话），
  // 子任务车道只看自己的块，别把别的车道的摘要/原文塞进这条历史。
  archived = archived.filter((b) => String(b?.lane || '') === laneKey)
  if (!archived.length) return list

  const byId = new Map()
  for (const m of list) {
    if (m?.role === 'compact' && m.blockId) byId.set(m.blockId, m)
  }
  for (const b of archived) {
    if (!b?.id) continue
    const old = byId.get(b.id)
    // 存档里的 originalDropped / summary 是权威的：老 history 里的摘要头可能还写着
    // 「原文可用 context_expand 调回来」，但原文其实已经被旧的 40 块上限清掉了。
    byId.set(b.id, old ? { ...compactHeadOf(b), ref: old.ref || '', wireSkip: old.wireSkip } : compactHeadOf(b))
  }
  const heads = [...byId.values()].sort((a, b) => Number(a.at || 0) - Number(b.at || 0))
  if (heads.length > 1) {
    for (let i = 0; i < heads.length - 1; i += 1) heads[i] = { ...heads[i], wireSkip: true }
    heads[heads.length - 1] = { ...heads[heads.length - 1], wireSkip: false }
  }
  const rest = list.filter((m) => m?.role !== 'compact')
  return [...heads, ...rest]
}

/** bili 在场时把完整历史交给它压；不在场时才在本地压到 85%，给消息头留余量。 */
function wireBudgetFor(llm, delegated) {
  if (delegated) return WIRE_HARD_CHARS
  return Math.min(budgetChars(llm), WIRE_HARD_CHARS)
}
function localCompactBudgetFor(llm, delegated) {
  const wire = wireBudgetFor(llm, delegated)
  return Math.max(20000, Math.floor(wire * 0.85))
}

export async function readAgentState(projectId) {
  const p = await readProject(projectId)
  const lane = laneOf()
  if (lane) {
    const own = p.agent?.lanes?.[lane] ?? {}
    // mode / draftTarget **永远**取主对话的（用户 m37255：子智能体和主智能体的模式要一样，
    // 不然两边选的东西对不上）。车道只存它自己的历史和待确认动作。
    return {
      ...EMPTY,
      ...own,
      // 车道自己的摘要头也要从存档还原（A4）；只取本车道的块。
      history: withCompactHeads(projectId, own.history ?? [], lane),
      mode: p.agent?.mode ?? EMPTY.mode,
      draftTarget: p.agent?.draftTarget === 'candidate' ? 'candidate' : 'commit',
    }
  }
  const a = ensureSessions(p)
  const sid = sessionOf() || a.activeSessionId
  if (sid !== a.activeSessionId) {
    const rec = a.sessions[sid]
    if (!rec) throw new Error('这个会话已经不在了，刷新一下会话列表')
    const { id: _id, ...rest } = rec
    const laneKey = String(rec.sessionCompactLane ?? (sid === 'main' ? '' : `session:${sid}`))
    return {
      ...EMPTY,
      ...rest,
      history: withCompactHeads(projectId, rec.history ?? [], laneKey),
      mode: a.mode ?? EMPTY.mode,
      draftTarget: a.draftTarget === 'candidate' ? 'candidate' : 'commit',
      sessionId: sid,
      sessionTitle: rec.title || SESSION_DEFAULT_TITLE,
      sessionCompactLane: laneKey,
    }
  }
  const laneKey = String(a.sessionCompactLane || '')
  return {
    ...EMPTY,
    ...a,
    history: withCompactHeads(projectId, a.history ?? [], laneKey),
    sessionId: a.activeSessionId,
    sessionTitle: a.sessionTitle || SESSION_DEFAULT_TITLE,
    sessionCompactLane: laneKey,
  }
}

/** 每条消息一个稳定 ref（m00012）：折叠区间、界面定位都靠它，写盘前统一补。 */
function ensureRefs(st) {
  let seq = Number(st.refSeq) || 0
  for (const m of Array.isArray(st.history) ? st.history : []) {
    if (!m || typeof m !== 'object' || m.ref) continue
    seq += 1
    m.ref = `m${String(seq).padStart(5, '0')}`
  }
  st.refSeq = seq
}

/**
 * 同一项目的状态写入串行化。
 *
 * 为什么必须有：saveAgentState 是「读整份项目 → 改 agent 字段 → 整份写回」。
 * 两条车道（主对话 + 子任务）并发时，B 可能在 A 读完之后、写回之前也读了一份旧快照，
 * 于是 A 的 history/pending 被 B 静默盖掉 —— 症状是「子任务跑完，我自己的对话没了」。
 * 串行化之后每次读-改-写都在前一次落盘之后开始，不再互相覆盖。
 */
const saveQueues = new Map()
function serializeByProject(projectId, fn) {
  const key = String(projectId || '')
  const prev = saveQueues.get(key) || Promise.resolve()
  const next = prev.then(fn, fn)
  // 队列本身只关心顺序，不关心成败；失败不能卡死后面所有写入。
  // 排空之后把这一项从 Map 里删掉：项目会越开越多，只进不出就是一张永远在涨的表。
  const tail = next.then(() => {}, () => {})
  saveQueues.set(key, tail)
  tail.then(() => {
    if (saveQueues.get(key) === tail) saveQueues.delete(key)
  })
  return next
}

async function saveAgentState(projectId, state) {
  return serializeByProject(projectId, () => saveAgentStateNow(projectId, state))
}

/** 真正的写入；只由 saveAgentState 串行调度调用。 */
async function saveAgentStateNow(projectId, state) {
  try { ensureRefs(state) } catch { /* 结构异常就照旧存 */ }
  const p = await readProject(projectId)
  const lane = laneOf()
  if (lane) {
    const lanes = { ...(p.agent?.lanes ?? {}) }
    // mode / draftTarget 不落车道：它们属于「这个项目的人设方向盘」，只有一份。
    const { mode: _m, draftTarget: _d, history: laneHistory, ...rest } = state
    const laneHist = Array.isArray(laneHistory) ? laneHistory : []
    // 和主对话一样，compact 摘要头不能被 80 条尾巴切掉（A4）：
    // 否则压过一轮的车道下次只剩 wireSkip 旧原文 / 最近几条，模型看不到摘要。
    const laneHeads = laneHist.filter((m) => m?.role === 'compact')
    const laneRest = laneHist.filter((m) => m?.role !== 'compact')
    lanes[lane] = {
      ...rest,
      history: [...laneHeads, ...laneRest.slice(-LANE_HISTORY_KEEP)],
      updatedAt: Date.now(),
    }
    // 只留最近几条道：子任务跑完就没人再读它了，留多会把 project.json 撑大
    // 轮换只挑「不是当前车道、也没在跑」的最旧几条，且只为把数量压回上限。
    // 全都在跑时宁可让文件大一点：删掉活跃车道会让它下一步读到空历史。
    const keys = Object.keys(lanes)
    if (keys.length > LANE_KEEP) {
      const removable = keys
        .filter((k) => k !== lane && !laneActive.has(k))
        .sort((a, b) => (lanes[a]?.updatedAt ?? 0) - (lanes[b]?.updatedAt ?? 0))
      let over = keys.length - LANE_KEEP
      for (const k of removable) {
        if (over <= 0) break
        delete lanes[k]
        over -= 1
      }
    }
    // 条数够了但总量可能还是超：单条特别长的工具结果不受条数约束。
    // 同样只丢空闲车道，正在跑的一律不动。
    let lanesChars = 0
    for (const v of Object.values(lanes)) lanesChars += JSON.stringify(v || {}).length
    if (lanesChars > LANES_TOTAL_CHARS) {
      const byAge = Object.keys(lanes)
        .filter((k) => k !== lane && !laneActive.has(k))
        .sort((a, b) => (lanes[a]?.updatedAt ?? 0) - (lanes[b]?.updatedAt ?? 0))
      for (const k of byAge) {
        if (lanesChars <= LANES_TOTAL_CHARS) break
        lanesChars -= JSON.stringify(lanes[k] || {}).length
        delete lanes[k]
      }
    }
    p.agent = { ...(p.agent ?? EMPTY), lanes }
    await writeProject(p)
    return lanes[lane]
  }
  // 主对话 / 多会话：活动会话在根上，其它会话在 sessions[id]。
  // 后台会话（ALS 里的 sessionId 不是活动会话）只更新它自己的记录，绝不碰根上的活动会话。
  const a = ensureSessions(p)
  const sid = sessionOf() || a.activeSessionId
  const hist = Array.isArray(state.history) ? state.history : []
  // 摘要头是「历史存档」的入口，不能被 240 条尾巴截掉；原文仍留在 .agent-compact.json。
  const heads = hist.filter((m) => m?.role === 'compact')
  const rest = hist.filter((m) => m?.role !== 'compact')
  const core = {
    history: [...heads, ...rest.slice(-HISTORY_KEEP)],
    pending: state.pending ?? null,
    queue: Array.isArray(state.queue) ? state.queue : [],
    turns: state.turns ?? 0,
    providerId: state.providerId || '',
    progress: state.progress ?? null,
    formatErrors: Array.isArray(state.formatErrors) ? state.formatErrors : [],
    refSeq: state.refSeq ?? 0,
    updatedAt: Date.now(),
  }
  if (sid === a.activeSessionId) {
    p.agent = {
      ...a,
      ...core,
      // mode / draftTarget 是项目共享的「方向盘」，只有活动会话的写入才落盘
      mode: ['step', 'auto', 'full'].includes(state.mode) ? state.mode : a.mode,
      draftTarget: ['commit', 'candidate'].includes(state.draftTarget) ? state.draftTarget : a.draftTarget,
      sessionTitle: autoSessionTitle(a.sessionTitle, a.titleEdited, core.history),
    }
    await writeProject(p)
    return p.agent
  }
  const prev = a.sessions[sid]
  if (!prev) throw new Error('这个会话已经不在了')
  const rec = {
    ...prev,
    ...core,
    title: autoSessionTitle(prev.title, prev.titleEdited, core.history),
  }
  p.agent = { ...a, sessions: { ...a.sessions, [sid]: rec } }
  await writeProject(p)
  return rec
}

/** 一键清空这个会话的 Agent 记录（对话 + 待确认动作），会话本身与项目产物一概不动。 */
export async function agentReset(projectId, sessionId = '') {
  const p = await readProject(projectId)
  const a = ensureSessions(p)
  const sid = String(sessionId || '') || a.activeSessionId
  const fresh = {
    history: [], pending: null, queue: [], turns: 0, providerId: '', progress: null, formatErrors: [], refSeq: 0,
    sessionTitle: SESSION_DEFAULT_TITLE, titleEdited: false, updatedAt: Date.now(),
  }
  if (sid === a.activeSessionId) {
    p.agent = { ...a, ...fresh, mode: EMPTY.mode, draftTarget: EMPTY.draftTarget }
  } else {
    const prev = a.sessions[sid]
    if (!prev) throw new Error('没有这个会话')
    p.agent = { ...a, sessions: { ...a.sessions, [sid]: { ...prev, ...fresh } } }
  }
  await writeProject(p)
  return p.agent
}

/**
 * 把对话记录截断到 beforeRef 这条消息之前（保留 [0, at)，删掉 at 及之后）。
 * 给界面的「回退到这条之前 / 编辑后重发 / 重新生成」用（2026-12-19）。
 * 只动指定会话的对话历史、待确认与队列；正文、章节、蓝图、角色一个都不碰。
 */
export async function agentTruncate(projectId, beforeRef, sessionId = '') {
  const ref = String(beforeRef || '').trim()
  if (!ref) throw new Error('缺少要截断到的消息标号')
  const run = async () => {
    const st = await readAgentState(projectId)
    const hist = Array.isArray(st.history) ? st.history : []
    const at = hist.findIndex((m) => m && m.ref === ref)
    if (at < 0) throw new Error('找不到这条消息了（记录可能已被压缩或清理过）')
    st.history = hist.slice(0, at)
    st.pending = null
    st.queue = []
    await saveAgentState(projectId, st)
    return { ok: true, kept: at, removed: hist.length - at }
  }
  return sessionId ? withSession(sessionId, run) : run()
}

/** 当前配的模型显示名（对话气泡底部的模型标签用；2026-12-19）。 */
function currentModelLabel() {
  try {
    const cfg = loadConfig()
    const pid = String(cfg?.llm?.active || '')
    const p = cfg?.llm?.providers?.[pid] || {}
    const id = String(p.model || cfg?.llm?.model || '').trim()
    if (!id) return String(p.label || pid || '')
    if (id.startsWith('group/')) return `${id.slice(6).trim()} · 路由组`
    const tail = id.split('/').filter(Boolean).pop() || id
    return tail.replace(/#[0-9a-f]{4,}$/i, '')
  } catch {
    return ''
  }
}

/** 面板打开时先读一次：历史、有没有卡住的待确认动作、当前模式、会话清单。 */
export async function agentState(projectId, sessionId = '') {
  const run = async () => {
    const st = await readAgentState(projectId)
    const limits = agentLimits()
    const prog = st.progress ? { ...st.progress, limits } : null
    // 工具清单也按项目模式给：界面上的「能力」列表不该在小说项目里显示一堆出图工具。
    let mode = 'drama'
    let toolMode = 'drama'
    let toolFlavor = ''
    try {
      mode = runnerOfProject(await readProject(projectId))
      const selection = await toolSelectionFor(projectId, mode)
      toolMode = selection.mode
      toolFlavor = selection.flavor
    } catch {
      /* 项目读不到就按短剧给 */
    }
    let sessions = []
    let activeSessionId = ''
    try {
      const list = await agentSessions(projectId)
      sessions = list.sessions
      activeSessionId = list.activeId
    } catch { /* 列表拉不到不影响对话本身 */ }
    return {
      mode: st.mode,
      // draftTarget 是「写正文落不落库」：'commit' / 'candidate'。和 st.mode 正交。
      draftTarget: st.draftTarget === 'candidate' ? 'candidate' : 'commit',
      // agentMode 是「项目属于哪个模式」（'drama' / 'novel'），跟上面的 st.mode（step/auto/full 审批模式）不是一回事
      agentMode: mode,
      providerId: st.providerId || '',
      modelLabel: currentModelLabel(),
      turns: st.turns ?? 0,
      pending: st.pending ?? null,
      // 会话（2026-12-21）：当前读的是哪条、活动的是哪条、全部会话摘要
      sessionId: st.sessionId || '',
      sessionTitle: st.sessionTitle || SESSION_DEFAULT_TITLE,
      activeSessionId: activeSessionId || st.sessionId || '',
      sessions,
    // 残留的原生工具调用队列（A10）：界面/诊断能看到；新用户消息进来时会被清空。
    queue: Array.isArray(st.queue) ? st.queue : [],
    // 最近 10 条动作格式错误（A7）：以前只写不读，界面看不到为什么一直在纠正。
    formatErrors: Array.isArray(st.formatErrors) ? st.formatErrors : [],
    progress: prog,
    progressText: prog ? progressTextForStatus(prog) : '',
    limits,
    history: (st.history ?? []).map((m) => ({
      role: m.role, text: m.text ?? '', images: Array.isArray(m.images) ? m.images.map((image) => ({ name: image.name, mimeType: image.mimeType, path: path.resolve(projectPath(projectId), image.path || ''), sizeBytes: image.sizeBytes })) : [],
      // 语音消息（2026-12-25）：给界面气泡播放用，路径转绝对（和 images 一样走 manju://abs）。
      audio: m.audio ? { name: m.audio.name || '语音', mimeType: m.audio.mimeType || 'audio/wav', path: path.resolve(projectPath(projectId), m.audio.path || ''), sizeBytes: m.audio.sizeBytes || 0, durationSec: m.audio.durationSec || 0 } : null,
      feed: m.feed ?? '', at: m.at, tool: m.tool ?? '',
      kind: m.kind ?? '', ok: m.ok, media: m.media ?? null,
      // 压缩卡要用：blockId 取存档，foldFrom/foldTo 显示折叠区间，wireSkip 决定发不发。
      blockId: m.blockId ?? '', foldFrom: m.foldFrom ?? '', foldTo: m.foldTo ?? '',
      folded: m.folded ?? '', items: m.items ?? 0, wireSkip: Boolean(m.wireSkip), ref: m.ref ?? '',
      originalDropped: Boolean(m.originalDropped),
      // 界面上「点开看这一步」要用的三样：它为什么这么做、做了什么、干的是不是同一件事
      thought: m.thought ?? '', args: m.args ?? null, key: m.key ?? '',
      // 它当时给过的选项。重开界面时照着画按钮，不用模型再说一遍。
      options: Array.isArray(m.options) ? m.options : [],
      // 候选正文：没落库的那份字，重开窗口还要能「采用」
      candidate: m.candidate ?? null,
    })),
    tools: toolsForMode(toolMode, toolFlavor).map((t) => ({ name: t.name, kind: t.kind, label: t.label })),
    flavor: toolFlavor,
    }
  }
  return sessionId ? withSession(sessionId, run) : run()
}

/**
 * 这个项目现在该用哪张工具表。
 *
 * 平时就等于 runner（'maker' / 'novel'）；当前选中的预设是「维护者」时变成
 * 'maintain'。两处都要用它 —— 人设组装和工具执行 —— 否则会出现最坏的情况：
 * 说明书里列着 web_search，真去调却被拦下说「没这个工具」。
 */
async function toolSelectionFor(projectId, runner) {
  try {
    const p = await readProject(projectId)
    const flavor = activeFlavor(dataRoot(), runnerOfProject(p))
    return { mode: flavor === 'maintain' ? 'maintain' : runner, flavor }
  } catch {
    return { mode: runner, flavor: '' }
  }
}

// ------------------------------------------------------------------ 主循环

/**
 * 人说了句话。跑到需要人拍板的地方就停下。
 *
 * 返回 { action, ... }：
 *   'need-confirm'  有个动作等着你点头（pending 里是它）
 *   'reply'         模型就是回了句话，没有要动手的
 *   'done'          它说这一轮干完了
 *   'error'         出错了（错误文本也回了它，让它自己想办法）
 */
export async function agentSend(projectId, userText, opts = {}) {
  const sid = String(opts?.sessionId || '')
  if (sid) return withSession(sid, () => agentSendInner(projectId, userText, opts))
  return agentSendInner(projectId, userText, opts)
}

async function agentSendInner(projectId, userText, { providerId, onEvent, signal, images = [], audio = null, depth = 0, stepLimit = 0 } = {}) {
  const st = await readAgentState(projectId)
  const text = String(userText ?? '').trim()
  const attachments = await storeAgentImages(projectId, images, 'agent')
  // 语音附件（2026-12-25）：校验后落盘到 <项目>/.agent/audio/，历史里只存路径与时长；
  // 发请求时再由 llm.js 读成 data URL 以 input_audio 内容块发给模型。
  const audioClip = audio ? await storeAgentAudio(projectId, audio, 'agent') : null
  // 任意文件附件里的文本直接拼进这句话交给模型（二进制只带文件名）
  const fileBits = (Array.isArray(images) ? images : [])
    .filter((x) => x?.kind === 'file')
    .map((x) => {
      const name = String(x?.name || '文件').slice(0, 160)
      const body = String(x?.text || '').trim().slice(0, 6000)
      return body ? `【附件文件：${name}】\n${body}` : `【附件文件：${name}】（二进制，只带文件名）`
    })
  const historyText = fileBits.length ? [text, ...fileBits].filter(Boolean).join('\n\n') : text
  if (historyText || attachments.length || audioClip) {
    st.history.push({
      role: 'user', text: historyText, images: attachments, ...(audioClip ? { audio: audioClip } : {}), at: Date.now(),
    })
  }
  if (providerId) st.providerId = providerId
  st.pending = null
  // 新一轮用户消息：上一轮残留的原生工具队列作废（A10），否则系统会先执行上一轮
  // 没跑完的原生动作，模型还没看到新话。用户这轮说了算。
  st.queue = []
  // 新指令 / 新话题到达：上一件事自己记的旧进度立刻作废（item 31）。
  // 旧进度会被 askModel 每轮塞进【进度】并配一句「接着往下做」，用户明明换了任务，
  // 模型还是被旧进度拽回去。只有「继续 / 接着做」这类短指令才保留旧进度。
  if (!isContinueMessage(text) && st.progress) st.progress = null
  st.turns = (st.turns ?? 0) + 1
  await saveAgentState(projectId, st)
  // 告诉界面「有人刚说了这句话」。手机端 / 另一块屏发的话，电脑端界面不会自己刷新，
  // 没有这条事件就只看到「正在思考」、看不到人说的那句（2026-12-20 报障）。
  // 隔离子任务（depth>0）的 userText 是任务指令，不是用户说的话，不发。
  if (!depth && (text || attachments.length || audioClip)) {
    try {
      onEvent?.({ type: 'user-message', text, images: attachments, ...(audioClip ? { audio: audioClip } : {}), at: Date.now(), sessionId: sessionOf() || undefined })
    } catch {
      /* 事件发不出去不影响主循环 */
    }
  }
  // depth 只在「隔离子任务」这条路上非 0：子任务里再 spawn 子任务时，
  // 层级要接着往下数，否则 maxDepth 永远拦不住递归。
  return runLoop(projectId, { providerId, onEvent, signal, depth, stepLimit })
}

function chapterLengthFailureCount(history, chapterId) {
  const rows = Array.isArray(history) ? history : []
  let lastUser = -1
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i]?.role === 'user') {
      lastUser = i
      break
    }
  }
  const targetId = String(chapterId ?? '')
  if (!targetId) return 0
  let count = 0
  for (const row of rows.slice(lastUser + 1)) {
    if (row?.tool !== 'write_manuscript') continue
    const rowChapterId = String(row.chapterId ?? row.length?.chapterId ?? '')
    if (rowChapterId !== targetId) continue
    if (row.errorCode === 'CHAPTER_LENGTH') count++
    else if (row.ok === true) count = 0
  }
  return count
}

function chapterLengthRetryText(length, rewrite) {
  // Agent 线用符合 JSON 动作协议的反馈（A12）；纯文本线的「只输出完整正文」不能复用。
  return chapterLengthAgentRetryFeedback({
    actual: Number(length?.chars) || 0,
    target: Number(length?.target) || 0,
    missing: Number(length?.missing) || 0,
    rewrite,
  })
}

function chapterLengthExhaustedText(length) {
  return `章节正文连续 ${MAX_CHAPTER_REWRITES + 1} 次未达到单章目标：最后一稿去空白后 ${length?.chars ?? 0} 字，` +
    `目标至少 ${length?.target ?? 0} 字，还差 ${length?.missing ?? 0} 字。系统已拒绝保存，原有正文未改动。`
}

/**
 * 人点了「继续 / 确认」。把 pending 那个动作执行掉，然后接着往下跑。
 */
export async function agentApprove(projectId, opts = {}) {
  const sid = String(opts?.sessionId || '')
  if (sid) return withSession(sid, () => agentApproveInner(projectId, opts))
  return agentApproveInner(projectId, opts)
}

async function agentApproveInner(projectId, { providerId, onEvent, signal, stepLimit = 0, pendingId = '' } = {}) {
  const st = await readAgentState(projectId)
  const pend = st.pending
  if (!pend) return runLoop(projectId, { providerId, onEvent, signal })
  // 版本号对不上 = 人点的不是现在挂着的那一步。不执行，让他刷新。
  // 不传 pendingId 的老调用方（测试、主进程内部）照旧放行。
  const want = String(pendingId || '')
  if (want && pend.pendingId && want !== String(pend.pendingId)) {
    const msg = '这一步已经变了（另一个窗口先处理过），刷新一下再点。这次没有执行任何动作。'
    onEvent?.({ type: 'reply', text: msg })
    return { action: 'stale', text: msg, pending: pend }
  }
  st.pending = null
  await saveAgentState(projectId, st)
  const res = await execTool(projectId, pend.tool, pend.args, { providerId, onEvent, signal })
  const st2 = await readAgentState(projectId)
  const chapterLengthReject = pend.tool === 'write_manuscript' && res.code === 'CHAPTER_LENGTH'
  const chapterId = String(pend.args?.chapter ?? res.chapterId ?? '')
  const chapterFailures = chapterLengthReject
    ? chapterLengthFailureCount(st2.history, chapterId) + 1
    : 0
  const retryText = chapterLengthReject && chapterFailures <= MAX_CHAPTER_REWRITES
    ? chapterLengthRetryText(res.length, chapterFailures)
    : ''
  const feed = [res.feed || res.summary, retryText].filter(Boolean).join('\n\n')
  st2.history.push({
    role: 'tool', tool: pend.tool, kind: pend.kind, text: res.summary, feed,
    ok: res.ok, media: res.media ?? null, at: Date.now(),
    thought: pend.thought ?? '', // 当初为什么想这么做，点开这一步还看得到
    key: argsKey(pend.tool, pend.args),
    args: clipArgs(pend.args),
    candidate: res.candidate ?? null,
    errorCode: res.code || '',
    chapterId: pend.tool === 'write_manuscript' ? chapterId : '',
    briefFor: String(res.briefFor || ''),
    length: chapterLengthReject ? res.length : null,
  })
  await saveAgentState(projectId, st2)
  onEvent?.({ type: 'tool-done', tool: pend.tool, ok: res.ok, summary: res.summary, media: res.media ?? null, candidate: res.candidate ?? null })
  if (chapterLengthReject && chapterFailures > MAX_CHAPTER_REWRITES) {
    const text = chapterLengthExhaustedText(res.length)
    onEvent?.({ type: 'reply', text })
    return { action: 'reply', text }
  }
  return runLoop(projectId, { providerId, onEvent, signal, stepLimit })
}

/**
 * 人点了「跳过」。把那个动作记成"人不要"，让模型换个办法。
 */
/**
 * 把一次「人否决了」记进能力流水。
 *
 * 抽成独立函数而不是写在 agentSkip 里，是为了能被测试直接调用 ——
 * 走 agentSkip 会接着跑 runLoop，那就得准备一个假模型，测起来又慢又脆。
 */
export function logDenied(projectId, pending, note = '') {
  try {
    capLog(dataRoot(), 'denied', {
      tool: String(pending?.tool ?? ''),
      toolKind: String(pending?.kind ?? ''),
      project: String(projectId ?? ''),
      reason: String(pending?.reason ?? ''),
      review: String(pending?.review ?? ''),
      note: String(note ?? ''),
    })
    return true
  } catch {
    /* 记流水是旁路，写不进去不许拦住「跳过」这件事本身 */
    return false
  }
}

export async function agentSkip(projectId, opts = {}) {
  const sid = String(opts?.sessionId || '')
  if (sid) return withSession(sid, () => agentSkipInner(projectId, opts))
  return agentSkipInner(projectId, opts)
}

async function agentSkipInner(projectId, { providerId, onEvent, signal, note = '用户跳过了这个动作', pendingId = '' } = {}) {
  const st = await readAgentState(projectId)
  if (!st.pending) return runLoop(projectId, { providerId, onEvent, signal })
  const want = String(pendingId || '')
  if (want && st.pending.pendingId && want !== String(st.pending.pendingId)) {
    const msg = '这一步已经变了（另一个窗口先处理过），刷新一下再点。没有跳过任何动作。'
    onEvent?.({ type: 'reply', text: msg })
    return { action: 'stale', text: msg, pending: st.pending }
  }
  st.history.push({
    role: 'tool', tool: st.pending.tool, kind: st.pending.kind,
    text: `（用户跳过了，没有执行）${note}`, ok: false, at: Date.now(),
  })
  // 否决也要留痕。
  //
  // 只写项目历史的话，事后想回答「这个工具最近被人拒过几次」得把每个项目的
  // agent.json 翻一遍 —— 那正是「审批补强是不是太吵」的唯一证据，翻不动就没人查。
  // 所以能力流水里也记一笔，设置页的「清空流水」能把两处一起清掉。
  logDenied(projectId, st.pending, note)
  st.pending = null
  await saveAgentState(projectId, st)
  return runLoop(projectId, { providerId, onEvent, signal })
}

/** 切模式：step = 每一步都停；auto = 只有要跑模型的才停。项目共享，不随会话切换变。 */
export async function agentSetMode(projectId, mode) {
  const p = await readProject(projectId)
  const a = ensureSessions(p)
  a.mode = ['step', 'auto', 'full'].includes(mode) ? mode : 'step'
  p.agent = a
  await writeProject(p)
  return a.mode
}

/**
 * 切「写正文是落库还是只出候选」。
 *
 * candidate 时不落盘：工具把要写的字原样回给界面，作者点「采用」才写。
 * 这样试写一段不满意，正文文件里一个字都没动过 —— 不用去翻历史版本。
 */
export async function agentSetDraftTarget(projectId, target) {
  const p = await readProject(projectId)
  const a = ensureSessions(p)
  a.draftTarget = ['commit', 'candidate'].includes(target) ? target : 'commit'
  p.agent = a
  await writeProject(p)
  return a.draftTarget
}

/**
 * 真正的循环。
 *
 * 每一步：组装提示词 → 问模型 → 解析出动作 → 判断要不要停下来问人 → 要么执行、要么挂在 pending 上返回。
 */
async function runLoop(projectId, { providerId, onEvent, signal, depth = 0, stepLimit = 0 } = {}) {
  const limits = agentLimits()
  // 子任务的 steps 是累计预算，不能因为默认 maxSteps=0 就变成无限。
  // 0 表示未传 per-run 限制（普通主对话仍由自己的设置和 maxToolCalls 控制）。
  if (Number.isFinite(Number(stepLimit)) && Number(stepLimit) > 0) {
    // 显式预算优先：既压过「0 = 不限」，也压过设置页里更大的值。
    limits.maxSteps = Math.max(1, Number(stepLimit))
    limits.autoContinue = false
    limits.autoContinueRounds = 0
  }
  let roundsUsed = 0
  // 共用给 runOneLoop，确保同一 agentSend 跨自动续跑轮次最多纠偏一次。
  const unavailableWriteClaimRetry = { count: 0 }
  // 能力层（auto-review）上一轮给的自查提醒，带到下一轮的提示词里。
  // 不带的话它就只在日志里，模型下一轮照样犯同一个错。
  let carry = ''
  // 质量门拦了几次。上限 2：修不掉说明模型真的不会，再逼只会把上下文烧光。
  let gateRounds = 0
  for (;;) {
    if (signal?.aborted) return await markPaused(projectId, onEvent)
    const round = roundsUsed + 1
    const res = await runOneLoop(projectId, {
      providerId, onEvent, signal, limits, round, roundsUsed, carry, depth,
      unavailableWriteClaimRetry,
    })
    if (res?.action === 'aborted') return res
    // 一轮收尾：让能力层看一眼刚才那几步，返回的提醒进下一轮。
    // 放在「判断续跑」之前 —— 这一轮就算不续跑，提醒也已经记进日志了。
    try {
      // steps 与 history 是必须给的：auto-review 靠 steps 决定「这一轮要不要审」
      // （every=8 就是每 8 步审一次），靠 history 才看得出哪里出错。
      // 只给 round 的话它算出来的 steps 是 0，第一行 `if (!steps) return ''` 直接返回 ——
      // 自查永远不触发，用户开了开关也什么都看不到。
      const stForReview = await readAgentState(projectId)
      carry = (await capHooks.postRound(dataRoot(), {
        projectId,
        round,
        roundsUsed,
        steps: Math.max(1, stForReview?.history?.length ?? 0),
        history: stForReview?.history ?? [],
        reason: res?.reason,
        action: res?.action,
      })) || ''
    } catch {
      carry = ''
    }
    // 这一轮跑完了，接着跑吗？
    //
    // 两个来源分开判（continuation.decideContinue）：
    //   ① 步数到顶 + 设置页开了自动续跑 → 接上，占一轮自动续跑额度。
    //   ② 目标还没做完（且这一步是「模型说做完了」或「步数用光」）→ 也接上，
    //      但不占自动续跑额度 —— 目标有自己的轮数上限，两套预算混着扣会让
    //      「目标 40 轮」实际只跑到 2 轮就停。
    // need-confirm / stuck 一律不接：前者在等人点头，替他点头就等于绕过审批；
    // 后者再跑一遍还是卡在同一处，只会把上下文越堆越长。
    // 自查报了问题就不许收工。
    //
    // 这一行是「提醒」和「质量门」的分界：没有它，自查只是一段插进提示词的文字，
    // 模型说「做完了」照样收工，等于自己给自己判卷。有了它，done 会被拦下，
    // 多跑一轮去修 —— 修不掉也不会无限拦（gateRounds 上限 2）。
    const gated = String(carry || '').startsWith('【不算完】')
    if (gated && res?.action === 'done' && gateRounds < 2) {
      gateRounds += 1
      roundsUsed += 1
      onEvent?.({
        type: 'progress',
        text: `【质量门】自查报了问题，先修完再收工（第 ${gateRounds} 次拦下）`,
        round,
        roundsUsed,
        limits,
      })
      continue
    }
    const verdict = decideContinue(limits, {
      reason: res?.reason,
      action: res?.action,
      // 带着选项回来 = 它在问人选哪个，这时候续跑等于替人做决定（用户 m41470 之后补的判据）。
      asking: Array.isArray(res?.options) && res.options.length > 0,
      roundsUsed,
      goal: goalGate(),
    })
    if (!verdict.go) {
      // 「为什么停」要说出来。静悄悄停住的话，用户只看到「它不动了」，
      // 会以为软件坏了；写清是目标做完了、还是轮数用光、还是在等人。
      if (verdict.why) {
        onEvent?.({ type: 'progress', text: `【续跑停下】${verdict.why}`, round, roundsUsed, limits })
      }
      // 这一轮到此为止。让能力层收个尾（现在没人接，接了也不许改结果）。
      // 放在 return 之前而不是 postRound 里：postRound 是「还没决定续不续」，
      // onDone 是「真的收工了」—— 两者对能力层是不同的事件。
      try {
        await capHooks.onDone(dataRoot(), { projectId, round, roundsUsed, reason: res?.reason, action: res?.action })
      } catch {
        /* 收尾钩子出错不影响这一轮的结果 */
      }
      return res
    }
    if (verdict.by === 'goal') goalBump()
    roundsUsed = verdict.roundsUsed
    const why = verdict.by === 'goal' ? '目标还没做完' : '步数到顶'
    onEvent?.({
      type: 'progress',
      text: `【续跑】第 ${roundsUsed + 1} 轮（${why}）：${res.progressText || '接着往下做，别重头再来'}`,
      round: roundsUsed + 1,
      roundsUsed,
      limits,
    })
  }
}

/**
 * 人点了暂停。
 *
 * 停在这一步，但**不撤销任何已经发生的事**：写进 project.json 的章节、出好的图、
 * 已经执行过的工具全都留着。理由很实在 —— 人喊停是因为「别再往下走了」，
 * 不是「把我刚才看到的东西都还回去」；真回滚等于让他白等那几分钟。
 *
 * 记一笔「（被暂停）」进历史，下次接着说话时模型知道自己是停在哪的，
 * 不会以为自己上一句没说出口。
 */
async function markPaused(projectId, onEvent) {
  const st = await readAgentState(projectId)
  st.history.push({ role: 'tool', text: '（人按了暂停，这一轮停在这里）', ok: false, at: Date.now() })
  await saveAgentState(projectId, st)
  onEvent?.({ type: 'aborted', text: '已暂停' })
  return { action: 'aborted', text: '已暂停' }
}

/**
 * 单轮循环。到顶不再把人踢回来喊「接着做」：
 * 先把同一份 history 压成一句进度写进 project.agent.progress，再交给 runLoop 决定续跑。
 */
/* ── Skill 前置门（2026-12-19）─────────────────────────────────────────────
 * 现象：模型（尤其 flash 级）很少主动 read_skill，写出来的正文没按任何文笔/写法 skill 来，
 * 文笔像默认模板。规则里写了「按需读」，但「需不需要」全靠模型自觉 → 经常不读。
 * 做法：小说模式下，本轮（最后一条用户消息以来）没成功 read_skill 过，就要调写作落库类工具时
 * 拦下这次调用（每轮最多 2 次，超过就放行，绝不卡死），并把候选 skill 名递到模型面前。
 * 只读/查现状的工具不受影响；拦截发生在审批之前，不会先弹审批再拦。
 */
// 只门「真正往章节里落字」的两个工具：用户痛点在正文文笔。
// 大纲/设定/人物/加章/改名不门 —— 那些不是文笔问题所在，也不该打断管理类动作。
const SKILL_GATED_TOOLS = new Map([
  ['write_manuscript', 'prose'],
  ['patch_chapter', 'prose'],
])

/** 本轮（最后一条用户消息之后）是否成功读过 skill、已经被门拦过几次。 */
function skillGateInfo(history = []) {
  let lastUser = -1
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i]?.role === 'user') { lastUser = i; break }
  }
  let read = false
  let blocks = 0
  for (let i = lastUser + 1; i < history.length; i++) {
    const m = history[i]
    if (!m) continue
    if (m.role === 'tool' && m.tool === 'read_skill' && m.ok !== false) read = true
    if (m.role === 'tool' && m.skillGate === true) blocks += 1
  }
  return { read, blocks }
}

/**
 * 这条对话在本轮（最后一条用户消息之后）有没有真的把正文写进去过。
 *
 * 2026-12-25 实测事故：成员已经 write_manuscript 成功、audit 也过了，收尾时又复述
 * 「本轮没有实际执行写入」——纠偏把它当假声明，第二次命中后直接以「未执行写入」收工，
 * 主理人据此判「没落库」。判断依据不能只看它嘴上说什么，得看这一轮到底写没写成。
 */
function wroteManuscriptThisRun(history = []) {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]
    if (!m) continue
    if (m.role === 'user') return false
    if (m.role === 'tool' && m.tool === 'write_manuscript' && m.ok !== false) return true
  }
  return false
}

/** 本轮已真写过正文时，给「没写成」的收尾话补一句核对事实（不改判、不打断）。 */
const WROTE_ALREADY_NOTE =
  '\n\n（系统核对：本轮 write_manuscript 已成功执行过，正文已经落在磁盘上；' +
  '上面那句「没写成」的判断不成立，按已写入汇报即可。）'

/**
 * 连着多少步「只读没产出」。
 *
 * 产出 = 任何写类工具（写正文 / 写设定条目 / save_relation / update_character / write_file…），
 * 按 policy.isWriteTool 判定（它把 kind 为 text/gen/write 的都算写）。写失败的不算产出，继续计数。
 *
 * 2026-12-26 19:0x 实测：车道 w5ub8s 走到第 51 步还在 grep 正文找「称呼」原句，
 * 任务明明写着「落一份基准文档 + save_relation」，它却要收齐 28 章全部原句才动笔。
 * 这时候光靠提示词说不听，得在循环里给一句「先落一小批」把它推过临界点。
 */
function readOnlyStreak(history = []) {
  const list = Array.isArray(history) ? history : []
  let n = 0
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i]
    if (!m || m.role !== 'tool' || !m.tool) continue
    const name = String(m.tool)
    const isWrite = isWriteTool({ name, kind: toolKind(name) })
    if (isWrite && m.ok !== false) return n
    if (m.ok === false) continue
    n += 1
  }
  return n
}

/** 只读太久时给模型的一句提醒（不到阈值返回空串，调用方直接用 capNote 原样）。 */
function readOnlyNudge(streak) {
  const n = Number(streak) || 0
  if (n < 24) return ''
  return `【只读太久】你已经连着 ${n} 步只读没写。任务要产出（文档 / 关系 / 正文）的话，现在就落一小批：先把已经核实的 3~5 个角色或几条关系写进去，再回头补剩下的；不要等材料全部收齐才动笔。只是查证、不需要产出就忽略这句。`
}

async function runOneLoop(projectId, {
  providerId, onEvent, signal, limits, round = 1, roundsUsed = 0, carry = '', depth = 0,
  unavailableWriteClaimRetry = { count: 0 },
} = {}) {
  const L = limits || agentLimits()
  // 0 / 负数 = 不限（用户 m16609 要求关掉 200 步上限）。正数才当步数。
  // Infinity 会让 for 循环永远成立，真正停下靠下面的 noOk / sameKey 计数器。
  const rawSteps = Number(L?.maxSteps)
  const maxSteps = rawSteps > 0 ? Math.max(8, rawSteps) : Infinity
  // 这个项目该按哪套跑：'novel' 或 'maker'。工具表、人设、skill 目录全都由它决定。
  // 判据是**项目自己的 mode**，不是界面在哪个模式 —— 在小说模式里开短剧项目也不能串。
  let runMode = 'drama'
  try {
    runMode = runnerOfProject(await readProject(projectId))
  } catch {
    /* 项目读不到就按短剧跑，跟以前的行为一致 */
  }
  // 维护者借用 maker 的循环，但工具表是另一张 —— 循环里每一步都要按这张表查，
  // 否则人设里列着 web_search，真去调却被 toolByName 拦下，白跑一轮。
  const { mode: toolMode, flavor: toolFlavor } = await toolSelectionFor(projectId, runMode)
  // 审批档位：能力层（审批补强）设了具体档位就全局覆盖，'inherit' 时跟项目自己的。
  // 一轮读一次就够 —— 它是「这台机器现在怎么问」，跑到一半改它属于人的自由，
  // 但一轮之内变来变去只会让模型分不清哪一步该停。
  let capLevel = 'inherit'
  try {
    capLevel = String(getBundle('approval')?.api?.level?.() ?? 'inherit')
  } catch {
    capLevel = 'inherit'
  }
  // 「有没有在推进」的两个计数器 —— 它们才是真正的刹车，步数上限只是保险丝。
  let noOk = 0 // 连续几步没成功过
  let lastKey = '' // 上一步调的什么（同一件事反复做就停）
  let sameKey = 0
  // 搜东西的预算：同一轮里反复搜同一个主题是维护者最容易犯的毛病 ——
  // 它每次都能拿到 6 条结果，于是以为「再搜一次就找到了」，一直搜下去。
  // 步数上限拦不住（每步都成功），所以单独记一笔。
  let searchCalls = 0
  // 模型有时只回一个 {"thought":"接下来读第 73 章"}，没有 tool / reply / done。
  // 旧代码把这种当成「它说完了」直接 return —— 用户看到的就是「Agent 莫名其妙停了」。
  // 现在推它继续，最多连推 3 次，再停就直接说清原因。
  let thoughtOnly = 0
  // 同上：工具调用的 JSON 写坏了也要打回去，而不是当成「回复完了」。
  let badJson = 0
  // 连续几步都没发出有效动作（未知工具 / 坏 JSON / 只有想法 / 只记进度）→ 判定空转，停手（2026-12-23）。
  // 为什么单独记：noOk 只在「工具真的执行了但失败」时累加，未知工具与坏 JSON 都走 continue，
  // 步数上限又是 0 = 不限 —— 成员模型把 ToolSearch / DeferExecuteTool / Task 这类别的软件的工具名
  // 当成本软件的工具时，就会一直「没有这个工具」→ 继续 → 再调，实测空转 185 步不停。
  let deadSteps = 0
  const MAX_DEAD_STEPS = 8
  const stopDeadLoop = async (reason) => {
    const msg =
      `连着 ${deadSteps} 步都没发出有效的工具动作（${reason}），我先停一下，免得空转。` +
      '许愿台的工具名只在系统提示的【工具表】里（如 write_doc_entry / write_manuscript / set_progress），都是现成可用的；' +
      '要调工具就直接输出一个 JSON：{"tool":"工具名","args":{...}}，不要用 ToolSearch / DeferExecuteTool / Task / AgentStop 这类别的软件的工具名。' +
      '要继续就回一句「继续」。'
    const st2 = await readAgentState(projectId)
    st2.history.push({ role: 'assistant', text: msg, at: Date.now() })
    await saveAgentState(projectId, st2)
    onEvent?.({ type: 'reply', text: msg })
    return { action: 'stuck', reason: 'no-valid-action', text: msg }
  }
  // 别的运行环境（WorkBuddy / Trae）的工具名：模型偶尔照着旧习惯调它们（2026-12-23）。
  // 命中时不再甩一长串「没有这个工具 + 全部工具名」——那串清单会被模型误读成「连写工具也没有」，
  // 直接点名它调错了、并把正确的 JSON 形状再说一遍。
  const FOREIGN_TOOL_NAMES = new Map([
    ['toolsearch', 'ToolSearch'],
    ['deferexecutetool', 'DeferExecuteTool'],
    ['task', 'Task'],
    ['agentstop', 'AgentStop'],
    ['sendmessage', 'SendMessage'],
    ['webfetch', 'WebFetch'],
  ])
  // 重试计数由 runLoop 共享，跨自动续跑轮次也只允许一次。
  // 全自动遇到重复写操作先读现状、换路，纠偏有界；绝不把重复动作自动批准执行。
  let repeatRecoveries = 0
  // 子任务「工具未挂载」串壳抱怨纠偏次数（有界，最多 3 次；仍犯说明通道确实串壳，报 error 不装成功）
  let shellRecoveries = 0
  // 输出被 token 截断时给它两次改法子的机会（见 askModel 的 catch）。
  let truncRetry = 0
  // 能力层在**每一轮开头**给的话（方案模式的约束、上一轮的自查提醒）。
  // 一轮只取一次：它不随步数变化，每步重取只是白读文件。
  // 工具调用预算：与「步数上限」分开。
  // 0 步上限 = 不限步数，但一轮仍要有个硬闸 —— 否则模型每次换参数、每次都成功，
  // 就能一直跑下去（没人看、没报警、账单在涨）。
  const toolCallBudget = Number.isFinite(Number(L?.maxToolCalls)) && Number(L?.maxToolCalls) > 0
    ? Number(L.maxToolCalls)
    : Infinity
  let toolCalls = 0
  // 上一次「只读太久」提醒发生在第几步（-99 = 本轮还没提醒过）。
  let readOnlyNaggedAt = -99
  // 上一步「只写了想法、没有动作」欠下的一句纠正 —— 下一步的提示词里补上（不写进历史，免得污染对话）。
  let pendingCorrection = ''
  let capNote = ''
  try {
    capNote = (await capHooks.preRound(dataRoot(), { projectId, round, roundsUsed, toolMode })) || ''
  } catch {
    capNote = ''
  }
  if (carry) capNote = capNote ? `${capNote}\n\n${carry}` : carry
  // 目标：每轮都带上「这件大事做到什么程度算完、现在第几轮」。
  // 不带的话模型只看得见眼前这一步，跑到第 5 轮就开始做别的了。
  const goalLine = goalPromptLine()
  if (goalLine) capNote = capNote ? `${capNote}\n\n${goalLine}` : goalLine
  for (let i = 0; i < maxSteps; i++) {
    const st = await readAgentState(projectId)
    // 这一轮（最后一条用户消息之后）到底有没有写成过正文：纠偏与收尾核对共用同一份判断。
    const wroteThisRun = wroteManuscriptThisRun(st?.history || [])
    const mode = capLevel !== 'inherit' ? capLevel : st.mode || 'step'
    onEvent?.({ type: 'thinking', step: i + 1, round, roundsUsed, maxSteps })

    let raw = ''
    let act = null
    // 同一轮里的第 2、3 个原生调用：上一圈已经排进 st.queue，这里直接取，
    // 不再问一次模型 —— 那正是「并行调用省一次往返」的意义。
    const queue = Array.isArray(st.queue) ? st.queue.slice() : []
    if (queue.length) {
      act = queue.shift()
      st.queue = queue
      await saveAgentState(projectId, st)
    }
    if (!act) {
        try {
        // 只读太久就催一句「先落一小批」（最多每 12 步一次）：光靠提示词，模型会把 28 章全收齐才动笔。
        let stepNote = capNote
        // 上一步只写了 thought、没有动作：这一步明确告诉它「单写想法不算动作」，别静默重试白烧两轮。
        if (pendingCorrection) {
          stepNote = stepNote ? `${stepNote}\n\n${pendingCorrection}` : pendingCorrection
          pendingCorrection = ''
        }
        const readStreak = readOnlyStreak(st?.history || [])
        if (readStreak >= 24 && i - readOnlyNaggedAt >= 12) {
          const line = readOnlyNudge(readStreak)
          if (line) {
            stepNote = stepNote ? `${stepNote}\n\n${line}` : line
            readOnlyNaggedAt = i
          }
        }
        raw = await askModel(projectId, st, providerId, signal, stepNote, onEvent, mode, depth)
      } catch (e) {
        // 人按了暂停：模型请求是被我们自己掐断的，别把它记成「这一轮没跑起来」，
        // 否则下次它会以为通道坏了，白白重试一遍。
        if (signal?.aborted) return await markPaused(projectId, onEvent)
        const msg = String(e?.message || e)
        // 输出被 token 额度截断：不是它的错，也不是通道坏了。给它一次改法子的机会
        // （拆小/先写骨架），最多两次 —— 再截断就说明这一步本来就不该一次写完。
        if (e?.code === 'TRUNCATED' && truncRetry < 2) {
          truncRetry += 1
          const st2 = await readAgentState(projectId)
          st2.history.push({
            role: 'tool', ok: false, at: Date.now(),
            text: `（${msg}）下一步把这件事拆小：先写最短的骨架或先写一小段，别再一次写完整篇。`,
          })
          await saveAgentState(projectId, st2)
          onEvent?.({ type: 'progress', text: `【截断】${msg}`, round, roundsUsed, limits })
          continue
        }
        // 模型答不上来不算"坏了"：把错误记进历史，说清是哪一步断的
        const st2 = await readAgentState(projectId)
        st2.history.push({ role: 'tool', text: `（我这一轮没跑起来：${msg}）`, ok: false, at: Date.now() })
        await saveAgentState(projectId, st2)
        onEvent?.({ type: 'error', message: msg })
        return { action: 'error', message: msg }
      }
      // 模型答完了但人在等结果时按了暂停：这一段结论就不要再往下执行了
      // （否则会出现「点了暂停，它还在出图」）。
      if (signal?.aborted) return await markPaused(projectId, onEvent)

      act = parseAction(raw)
      // 2026-12-19：模型漏出 DSML 原生工具调用标记（<｜DSML｜ invoke name="…">）——
      // 认成标准工具动作（多个就排队），别再当成「一句回复」存进历史毒化后续轮次。
      if (!act) {
        const dsml = parseDsmlToolCalls(raw)
        if (dsml.length) {
          act = { tool: dsml[0].tool, args: dsml[0].args, thought: '', reply: '', done: false, progress: null, options: [] }
          if (dsml.length > 1) {
            try {
              const sq = await readAgentState(projectId)
              sq.queue = [...(Array.isArray(sq.queue) ? sq.queue : []), ...dsml.slice(1).map((x) => ({ tool: x.tool, args: x.args, thought: '', via: 'dsml' }))]
              await saveAgentState(projectId, sq)
            } catch { /* 排队失败不影响第一个执行 */ }
          }
        }
      }
      // 子任务/成员车道防「假工具未挂载」直接收工（2026-12-25 实测事故）：
      // 路由组里的某些云端 Agent 渠道返回 200 的「我只有 Agent/ToolSearch，工具未挂载」，
      // 模型第一轮不试任何工具就回这句话，被主循环当普通 reply 结束、原样交回主理人反复重派。
      // 这里在退出口统一拦截（覆盖纯文本非 JSON 与 {"reply":...} 两种形状）：先核验纠偏让它真调工具。
      if (!act?.tool && (Number(depth) > 0 || Boolean(laneOf()))) {
        const sayRaw = act?.reply ? String(act.reply) : String(raw || '')
        if (isShellToolExcuse(sayRaw, toolMode, toolFlavor)) {
          if (shellRecoveries < 3) {
            shellRecoveries += 1
            const st2 = await readAgentState(projectId)
            st2.history.push({
              role: 'tool', tool: '', kind: 'system', ok: false, at: Date.now(),
              text:
                '（系统核验：你提到未挂载的那些工具（如 chapter_brief、read_manuscript、write_manuscript）在本软件里**已挂载**，就在系统提示的【工具表】中，直接输出 JSON 动作即可调用。' +
                'Agent / ToolSearch / SendMessage / new_context 是你模型侧外部环境的工具名，本软件不认，忽略它们，不要再去搜索工具。' +
                '本条为系统核验纠偏：请立刻输出一个工具动作，例如 {"thought":"先读依据","tool":"chapter_brief","args":{"chapter":"本章id"}}。）',
            })
            await saveAgentState(projectId, st2)
            onEvent?.({ type: 'progress', text: '【纠偏】子任务误判工具未挂载（串壳干扰），已核验工具可用并要求重试', round, roundsUsed, limits: L })
            continue
          }
          const msg = '子任务模型多次声称工具未挂载（已核验工具在工具表中存在），疑似上游模型串壳到外部 Agent 环境，本轮停止以免空转。请换用普通对话模型或调整路由组后重派。'
          const st2 = await readAgentState(projectId)
          st2.history.push({ role: 'assistant', text: msg, at: Date.now() })
          await saveAgentState(projectId, st2)
          onEvent?.({ type: 'error', text: msg })
          return { action: 'error', text: msg }
        }
      }
      // 检查普通文本和 JSON reply；若已是工具动作，正文参数里引用该句不应触发纠偏。
      // 本轮已经真写过正文的（wroteThisRun）一律不拦：写完之后的收尾话就算复述了
      // 「没写入」也不改判，只在结果里补一句核对事实（WROTE_ALREADY_NOTE）。
      const claimDisposition = !act?.tool
        ? unavailableWriteClaimDisposition(
          raw,
          Boolean(toolByName('write_manuscript', toolMode, toolFlavor)),
          unavailableWriteClaimRetry.count,
          { wroteThisRun },
        )
        : 'none'
      if (claimDisposition === 'retry') {
        unavailableWriteClaimRetry.count += 1
        const st2 = await readAgentState(projectId)
        st2.history.push({
          role: 'tool', ok: false, at: Date.now(),
          // 文案刻意不写「没有执行写入」这种句子：模型会把它当自己的结论复述一遍，
          // 下一次又被这条纠偏判定命中，最后自己把自己逼进「未写入」的结论里。
          text: '（运行时工具表已确认 write_manuscript 可用 —— 它就在你的【工具表】里，直接输出 ' +
            '{"tool":"write_manuscript","args":{"chapter":"本章 id","text":"整章正文"}} 就能写入。' +
            '要写就现在写；如果这一章已经落过库，就如实说「已写入」。）',
        })
        await saveAgentState(projectId, st2)
        onEvent?.({ type: 'progress', text: '【动作纠偏】写作工具可用，要求模型按协议重新给出工具动作', round, roundsUsed, limits: L })
        continue
      }
      if (claimDisposition === 'stop') {
        const msg = '本轮未执行写入：工具表中虽有正文写作工具，但模型连续两次没有发出有效工具动作。'
        const st2 = await readAgentState(projectId)
        st2.history.push({ role: 'assistant', text: msg, at: Date.now() })
        await saveAgentState(projectId, st2)
        onEvent?.({ type: 'reply', text: msg })
        return { action: 'stuck', text: msg, reason: 'stuck' }
      }
      if (!act) {
        // 模型偶尔会吐一段「像工具调用但 JSON 坏了」的字（数组里混进字符串、
        // 末尾多一串 placeholder_ignore 键）。旧代码把这种当成「它回了一句话」
        // 直接收工 —— 用户看到的就是 Agent 莫名其妙停在一个奇怪的 JSON 上。
        const looksLikeAction = looksLikeActionText(raw)
        if (looksLikeAction) {
          badJson += 1
          const st2 = await readAgentState(projectId)
          const issue = agentActionIssue(raw)
          const at = Date.now()
          st2.formatErrors = [...(st2.formatErrors || []), { at, ...issue, raw: clipText(raw, 4000) }].slice(-10)
          st2.history.push({
            role: 'tool', ok: false,
            // 原文只进日志，不进历史/界面：那串东西人看不懂，还会把对话框刷满（m41633 截图）。
            text: `（Agent 动作格式错误：${issue.message}。工具未执行，正在第 ${badJson} 次纠正，继续当前任务。${issue.hint}）`,
            at,
          })
          console.warn('[agent] 坏 JSON：', clipText(raw, 400))
          await saveAgentState(projectId, st2)
          // 坏 JSON 纠正期间给界面一条可见事件（A7），别让界面全程只显示「正在思考（第 N 步）」。
          onEvent?.({
            type: 'progress',
            text: `【格式纠正】Agent 动作格式错误：${issue.message}（第 ${badJson} 次，工具未执行，正在要求按 JSON 动作协议重发）`,
            formatError: { code: issue.code, message: issue.message, count: badJson },
            round,
            roundsUsed,
            limits: L,
          })
          // 坏 JSON 沿用既有契约：一直纠正、只保留最近 10 条诊断（flow-functional 测试钉着）；
          // 它不算进 deadSteps，也不清零 —— 别让「坏 JSON + 外来工具名」交替时绕过空转刹车。
          continue
        }
        // 模型没给合法 JSON：把它原话当回复显示出来，顺便记一笔，免得下次它以为没说
        const st2 = await readAgentState(projectId)
        let shown = badActionReplyText(raw)
        // 本轮真写过正文、收尾却复述「没写成」：不拦，只把核对事实补在回复后面，
        // 免得主理人/用户拿这句话当「没落库」的证据（2026-12-25 实测）。
        if (wroteThisRun && claimsWriteBlocked(shown)) shown += WROTE_ALREADY_NOTE
        st2.history.push({ role: 'assistant', text: shown, at: Date.now() })
        await saveAgentState(projectId, st2)
        onEvent?.({ type: 'reply', text: shown })
        return { action: 'reply', text: shown }
      }
      badJson = 0
    }

    // —— 只有想法、没有下一步：回去接着想，别当成「说完了」 ——
    const nothing = !act.tool && !act.reply && !act.done && !(Array.isArray(act.options) && act.options.length) && act.progress == null
    if (nothing) {
      thoughtOnly += 1
      const st2 = await readAgentState(projectId)
      st2.history.push({ role: 'assistant', text: '', thought: act.thought || '', at: Date.now() })
      await saveAgentState(projectId, st2)
      // 2026-12-26 19:30 实测：车道 w5ub8s 连发 3 条只有 thought 的消息，被「连三轮只写想法」停下，
      // 89 步的活停在半路（文档/关系已落库，但漏了秦决/萧岚/苏越等缺口）。静默重试对它没用，
      // 下一步必须在提示词里点名「单写 thought 不算动作」。
      pendingCorrection =
        '（上一步只写了 thought、没有动作，工具没有执行。下一步必须带动作：要干活就 {"tool":"工具名","args":{…}}；' +
        '要回话就 {"reply":"…"}；真做完了才 {"done":true,"reply":"…"}。单写 thought 不算动作。）'
      if (thoughtOnly >= 3) {
        const msg = '连着三轮只写了想法、没给下一步动作，我先停一下免得空转。要继续就回一句「继续」，我会从上一步接着做。'
        onEvent?.({ type: 'reply', text: msg, thought: act.thought || '' })
        return { action: 'reply', text: msg }
      }
      deadSteps += 1
      if (deadSteps >= MAX_DEAD_STEPS) return await stopDeadLoop('只写了想法，没给工具动作')
      continue
    }
    thoughtOnly = 0

    // —— 随手记一句进度：不打断工具执行，也不当成未知工具 ——
    if (act.progress != null) {
      await writeActionProgress(projectId, act, { round, roundsUsed, limits: L }, onEvent)
      if (!act.tool && !act.reply && !act.done) {
        deadSteps += 1
        if (deadSteps >= MAX_DEAD_STEPS) return await stopDeadLoop('只记了进度，没给工具动作')
        continue
      }
    }

    // —— 它就是想说句话 ——
    if (!act.tool) {
      // 它可能顺带给了一组选项（「你要哪种，选一个」）。选项要跟着回复一起存下来：
      // 只发给界面不存盘的话，关掉软件再打开，那组按钮就没了 —— 而人恰恰是
      // 关掉软件想了半小时回来才要点的。
      const options = Array.isArray(act.options) ? act.options : []
      let replyText = act.reply || ''
      // 同上面的收尾核对：本轮确实写过正文，就不让「没写成」这句话误导主理人。
      if (wroteThisRun && claimsWriteBlocked(replyText)) replyText += WROTE_ALREADY_NOTE
      const st2 = await readAgentState(projectId)
      st2.history.push({
        role: 'assistant', text: replyText, thought: act.thought ?? '', at: Date.now(),
        options,
      })
      await saveAgentState(projectId, st2)
      onEvent?.({ type: 'reply', text: replyText, thought: act.thought || '', options })
      return { action: act.done ? 'done' : 'reply', text: replyText, options }
    }

    // —— 它要动手 ——
    // 工具必须按这个项目的模式解析：小说模式调分镜/出图那批要在这里被拦下来。
    // toolMode 平时等于 runMode，当前预设是维护者时换成维护那张表。
    const tool = toolByName(act.tool, toolMode, toolFlavor)
    if (!tool) {
      const near = suggestTools(act.tool, toolMode, 3, toolFlavor)
      const leadHint = teamLeadBlockedHint(act.tool, toolMode, toolFlavor)
      const foreign = FOREIGN_TOOL_NAMES.get(String(act.tool || '').trim().toLowerCase()) || ''
      const hint = leadHint || (near.length ? `你是不是想用 ${near.join(' / ')}？` : '')
      // 命中别的软件的工具名（ToolSearch / DeferExecuteTool / Task / AgentStop）：给一句点名的纠正，
      // 别让模型把「没有这个工具 + 一长串清单」误读成「连写文档的工具都没有」。
      // 不再附整份工具清单（2026-12-23 晚）：系统提示里已经有【工具表】，清单只会把界面刷成一大段红字。
      const subHint = foreign === 'Task' && toolByName('dsh_subagent_spawn', toolMode, toolFlavor)
        ? '要派子任务用 dsh_subagent_spawn；'
        : ''
      const foreignText = foreign
        ? `（许愿台没有「${foreign}」这个工具 —— 它是别的运行环境的叫法，本软件不认，别再用它。` +
          `${subHint}要调工具就直接输出一个 JSON：{"tool":"工具名","args":{...}}，工具名只从【工具表】里取；` +
          '表里的 write_doc_entry / write_manuscript / set_progress 等都是现成可用的，直接调即可，不用先搜索工具。）'
        : ''
      // 剪辑师专属工具被主对话误调：给明确去处，绝不拿模糊词频建议它去调 delete_film
      const EDITOR_ONLY_NAMES = new Set(['render_film', 'preview_film', 'film_engine_status', 'read_draft', 'relink_draft'])
      const editorOnlyText = EDITOR_ONLY_NAMES.has(String(act.tool || '').trim())
        ? `（${act.tool} 是「剪辑师」栏的专属工具，不在当前主对话工具表里，不要调用。` +
          '主对话要剪辑成片、导剪映草稿请直接用工具表里的 render_chapter（默认就是导剪映草稿）；' +
          '若导演要求直接压出 MP4 或精细审片，请回复让导演到右栏「剪辑师」操作。）'
        : ''
      const st2 = await readAgentState(projectId)
      st2.history.push({
        role: 'tool', tool: act.tool,
        text: leadHint
          ? `（${leadHint}）`
          : editorOnlyText || foreignText || `（没有这个工具：${act.tool}。${hint}这个模式下能用的只有这些：${toolsForMode(toolMode, toolFlavor).map((t) => t.name).join('、')}）`,
        ok: false, at: Date.now(),
      })
      await saveAgentState(projectId, st2)
      deadSteps += 1
      if (deadSteps >= MAX_DEAD_STEPS) {
        return await stopDeadLoop(leadHint ? '一直在调主理人不能自己干的工具（这类活要用 expert_team_dispatch 派给成员）' : `调了不存在的工具「${foreign || act.tool}」`)
      }
      continue // 让它自己改
    }
    // 2026-12-19：专家原文里的别名工具（Write/Edit/Bash/Skill…）在**这里**就把参数映射成
    // 许愿台规范键（file_path→path 等）。之前只在 execTool 里映射，一旦这一步要审批，
    // pending 记下的是规范工具名 + 原始参数，点确认后 execTool 按规范名查工具、不会再映射 →
    // 参数对不上（write_file 报「要给 path」）。在这里改写后，直接执行与审批后执行一致。
    if (typeof tool.__aliasArgs === 'function') {
      try { act.args = tool.__aliasArgs(act.args ?? {}) } catch { /* 映射失败就按原参数走，工具自己会报缺参 */ }
    }

    // 到这里模型已经决定了下一步。人在这之前按了暂停就别动手了 ——
    // 「点了暂停它还在出图」是最让人恼火的一种。
    if (signal?.aborted) return await markPaused(projectId, onEvent)

    // —— Skill 前置门（见上方 SKILL_GATED_TOOLS 注释）：本轮还没读过 skill 就写 → 先拦下读一个 ——
    if (toolMode === 'novel' && SKILL_GATED_TOOLS.has(tool.name)) {
      const stg = await readAgentState(projectId)
      const gi = skillGateInfo(stg.history || [])
      if (!gi.read && gi.blocks < 2) {
        const kind = SKILL_GATED_TOOLS.get(tool.name) || 'other'
        let picks = []
        try { picks = await suggestSkillsFor('novel', kind, 3) } catch { picks = [] }
        const pickLine = picks.length
          ? picks.map((s) => `${s.dir}（${s.about}）`).join('；')
          : '（从上面的 Skill 目录里挑一个最相关的）'
        const first = picks[0]?.dir || ''
        const gateMsg =
          `（先别调「${tool.label}」：本轮还没成功读过任何 Skill。写东西之前先从目录里挑一个最相关的 ` +
          `read_skill 读完正文再动手。建议先看：${pickLine}。` +
          `${first ? `例如 read_skill({name:"${first}"})，` : ''}读完再回来调用 ${tool.name}。）`
        stg.history.push({
          role: 'tool', tool: tool.name, kind: tool.kind, text: gateMsg, ok: false,
          at: Date.now(), thought: act.thought ?? '', skillGate: true,
        })
        await saveAgentState(projectId, stg)
        onEvent?.({ type: 'progress', text: `先读一个相关 Skill 再${tool.label}`, round, roundsUsed, limits: L })
        continue
      }
    }

    // —— 本章依据前置门：本章有蓝图 / 章纲 / 挂卡时，写正文前必须先读过这一章的依据 ——
    // 依据里现在包含：角色卡与设定 + 线索「怎么收」+ 自动检索的资料库参考片段。
    // 只拦一次（briefGate 标记），绝不死循环；完全没蓝图、没章纲、没挂卡的空章不凭空加门槛。
    // chapter 匹配与 write_manuscript 一致（支持短章名「第二章」，不传 chapter 按第一章），避免短名绕过门。
    if (toolMode === 'novel' && tool.name === 'write_manuscript') {
      const stg = await readAgentState(projectId)
      const hist = stg.history || []
      const chQuery = String(act.args?.chapter ?? '')
      let chId = ''
      try {
        const p0 = await readProject(projectId)
        const chs = Array.isArray(p0.chapters) ? p0.chapters : []
        let cand = chQuery ? chs.filter((c) => String(c.id) === chQuery || String(c.name) === chQuery) : []
        if (!cand.length && chQuery) cand = chs.filter((c) => String(c.name || '').includes(chQuery))
        if (!chQuery) cand = chs.slice(0, 1)
        if (cand.length === 1) chId = String(cand[0].id || '')
      } catch { /* 读不到项目就放行，不添堵 */ }
      if (chId) {
        const bp = blueprint.readBlueprints(projectId).byId[chId] || {}
        const hasRefs = Boolean(String(bp.castRefs || '').trim() || String(bp.settingRefs || '').trim())
        let hasOutline = false
        try {
          hasOutline = (novelDoc.readDoc(projectId).outline?.chapter || []).some((e) => String(e?.chapter || '') === chId)
        } catch { /* 读不到章纲只看蓝图 */ }
        const needBrief = hasRefs || blueprint.isFilled(bp) || hasOutline
        const alreadyRead = hist.some((m) => m.role === 'tool' && m.ok !== false && m.briefFor === chId)
        const alreadyBlocked = hist.some((m) => m.briefGate === chId)
        if (needBrief && !alreadyRead && !alreadyBlocked) {
          const br = chapterBrief.chapterBrief(projectId, chId, bp)
          const gateMsg =
            `（先别直接写「${chId}」正文：这一章已有蓝图/章纲${hasRefs ? `，挂了 ${br.characters.length} 本角色卡、${br.settings.length} 条设定` : ''}，` +
            '你还没读过本章依据，容易把人写飘、漏收伏笔。先调 chapter_brief（或 read_blueprint）读本章依据' +
            '（含挂卡全文、该收的线索怎么收、资料库参考片段），再回来调 write_manuscript。）'
          stg.history.push({
            role: 'tool', tool: tool.name, kind: tool.kind, text: gateMsg, ok: false,
            at: Date.now(), thought: act.thought ?? '', briefGate: chId,
          })
          await saveAgentState(projectId, stg)
          onEvent?.({ type: 'progress', text: `先读本章依据（${br.characters.length} 本角色卡 / ${br.settings.length} 条设定）再写正文`, round, roundsUsed, limits: L })
          continue
        }
      }
    }

    onEvent?.({ type: 'tool-pick', tool: tool.name, label: tool.label, kind: tool.kind, args: act.args, thought: act.thought, round, roundsUsed })

    // 要不要停下来问人？三档判定现在只有一份（core/agent/policy.js）：
    //   step = 改字、出片都停（默认，一镜一镜看）
    //   auto = 改字自动跑，出片仍然停（钱和时间的活还是要点一下）
    //   never（旧名 full）= 全自动，一路做到底
    // 之前这段是写死在这里的三元表达式，和方案模式各判一套；两份判据迟早会漂。
    const baseMustAsk = shouldAsk(mode, tool)

    // 能力层补一道：硬拦（方案模式、审批 deny）和加问（危险参数）。
    // 硬拦发生在 mustAsk 之前 —— 被拦下的动作连问都不该问，问了就等于默认它能做。
    const gate = await capHooks.preTool(dataRoot(), {
      tool, args: act.args ?? {}, mustAsk: baseMustAsk, mode, projectId,
    })

    if (gate?.block) {
      const st2 = await readAgentState(projectId)
      st2.history.push({
        role: 'tool', tool: tool.name, kind: tool.kind,
        text: `（被能力拦下）${gate.reason}`, ok: false, at: Date.now(),
        thought: act.thought ?? '',
      })
      await saveAgentState(projectId, st2)
      onEvent?.({ type: 'reply', text: gate.reason })
      return { action: 'reply', text: gate.reason }
    }

    // —— 循环守卫：同一件事做到第三次就停手问人 ——
    // 反复重试同一个调用，通常不是「再试一次就好了」，而是上一次为什么失败没读懂。
    // 这里不硬拦，只是把它拽回人面前；人点头还能接着做。
    if (tool.kind !== 'read') {
      const k = argsKey(tool.name, act.args)
      const st0 = await readAgentState(projectId)
      const hits = (st0.history ?? []).filter((h) => h.role === 'tool' && h.key === k).length
      const chapterLengthRetry = tool.name === 'write_manuscript' &&
        chapterLengthFailureCount(st0.history, String(act.args?.chapter ?? '')) > 0
      if (hits >= 2 && !chapterLengthRetry) {
        if (normalizeLevel(mode) === 'never') {
          repeatRecoveries += 1
          const recent = (st0.history ?? [])
            .filter((h) => h.role === 'tool' && h.key === k)
            .slice(-2)
            .map((h) => `${h.ok === false ? '失败' : '成功'}：${clipText(h.text, 240)}`)
            .join('；')
          const feedback = `【自动纠偏】${tool.name} 的同参数调用已有 ${hits} 条历史记录，本次未执行。最近结果：${recent}。次数不代表失败次数；先用只读工具核对当前状态，不要换参数规避重复检查。已完成的跳过；被删除或被改名的对象先核实，再选择实际需要的动作。保持当前任务范围，不要要求用户再次批准同一动作。`
          const st2 = await readAgentState(projectId)
          st2.history.push({ role: 'tool', tool: tool.name, kind: tool.kind, ok: false, text: feedback, at: Date.now(), thought: act.thought ?? '', blockedRepeat: true })
          // 原生工具的队列是在纠偏前决定的，先清掉，让模型根据当前状态重排下一步。
          st2.queue = []
          await saveAgentState(projectId, st2)
          if (repeatRecoveries >= 3) {
            const msg = `全自动已尝试 ${repeatRecoveries} 次纠偏，仍在重复「${tool.label}」。重复动作未执行，本轮停在此处。最近结果：${recent}`
            onEvent?.({ type: 'reply', text: msg })
            return { action: 'stuck', reason: 'stuck', text: msg }
          }
          onEvent?.({ type: 'progress', text: `【自动纠偏】已拦住重复的「${tool.label}」，核对现状后继续`, round, roundsUsed, limits: L })
          continue
        }
        const msg =
          `「${tool.label}」这个动作（参数一模一样）已经做过 ${hits} 次了，先停下。` +
          `要么前几次没成、失败原因还没找到；要么这是重复劳动、其实已经做完了。` +
          `跟人说清卡在哪，或者换个做法。`
        const st2 = await readAgentState(projectId)
        // reason/review 也要带上：守卫是「同一件事做了三次」这个理由，
        // 但审批补强可能同时给了「参数里有危险片段」—— 同一张卡不该因为
        // 走了哪条分支就少两行，人得同时看到两个理由。
        const pending = {
          pendingId: newPendingId(),
          tool: tool.name, args: act.args ?? {}, label: tool.label, kind: tool.kind,
          thought: act.thought ?? '', at: Date.now(),
          cost: costHint(tool.name, act.args), guard: msg,
          reason: gate?.reason ?? '',
          review: gate?.review ?? '',
        }
        st2.pending = pending
        st2.history.push({ role: 'assistant', text: msg, tool: tool.name, kind: tool.kind, thought: act.thought ?? '', at: Date.now() })
        await saveAgentState(projectId, st2)
        onEvent?.({ type: 'need-confirm', pending, guard: msg })
        return { action: 'need-confirm', pending }
      }
    }

    const mustAsk = baseMustAsk || gate?.ask === true
    if (mustAsk) {
      const pending = {
        pendingId: newPendingId(),
        tool: tool.name, args: act.args ?? {}, label: tool.label, kind: tool.kind,
        thought: act.thought ?? '', at: Date.now(),
        cost: costHint(tool.name, act.args),
        reason: gate?.reason ?? '',
        review: gate?.review ?? '',
      }
      const st2 = await readAgentState(projectId)
      st2.pending = pending
      st2.history.push({
        role: 'assistant',
        text: act.thought || `我要${tool.label}`,
        thought: act.thought ?? '',
        tool: tool.name, kind: tool.kind, at: Date.now(),
      })
      await saveAgentState(projectId, st2)
      onEvent?.({ type: 'need-confirm', pending })
      return { action: 'need-confirm', pending }
    }

    // 不用问，直接跑（读一眼 / auto 模式下的改字）
    if (signal?.aborted) return await markPaused(projectId, onEvent)
    // 搜索类工具单独计次：参数每次都不一样（换个词），argsKey 认不出是同一件事。
    if (SEARCH_TOOLS.has(tool.name)) searchCalls += 1
    if (searchCalls > SEARCH_BUDGET) {
      const msg =
        `已经连着搜了 ${searchCalls} 次还没挑中东西，先停一下。` +
        `换个思路：要么直接跟我说「没找到」，要么用 install_skill 的 content 参数手写一个。`
      onEvent?.({ type: 'reply', text: msg })
      return { action: 'reply', text: msg }
    }
    const k = argsKey(tool.name, act.args)
    const res = await execTool(projectId, tool.name, act.args ?? {}, { providerId, onEvent, signal, depth })
    toolCalls += 1
    const chapterLengthReject = tool.name === 'write_manuscript' && res.code === 'CHAPTER_LENGTH'
    const chapterId = String(act.args?.chapter ?? res.chapterId ?? '')
    const st2 = await readAgentState(projectId)
    const chapterFailures = chapterLengthReject
      ? chapterLengthFailureCount(st2.history, chapterId) + 1
      : 0
    const retryText = chapterLengthReject && chapterFailures <= MAX_CHAPTER_REWRITES
      ? chapterLengthRetryText(res.length, chapterFailures)
      : ''
    const feed = [res.feed || res.summary, retryText].filter(Boolean).join('\n\n')
    if (chapterLengthReject) {
      // 字数短稿有自己明确的重写预算，不让通用「连续失败」或「相同参数」刹车抢先截断。
      noOk = 0
      sameKey = 0
      lastKey = ''
    } else {
      sameKey = k === lastKey ? sameKey + 1 : 1
      lastKey = k
      noOk = res.ok ? 0 : noOk + 1
    }
    // 真的调到一个存在的工具并执行了 → 「没发出有效动作」的连击清零
    deadSteps = 0
    st2.history.push({
      role: 'tool', tool: tool.name, kind: tool.kind, text: res.summary, feed,
      ok: res.ok, media: res.media ?? null, at: Date.now(),
      thought: act.thought ?? '', // 它为什么做这一步 —— 界面上要能看见
      key: k, // 循环守卫靠它认「同一件事」
      args: clipArgs(act.args), // 界面「点开看详情」要显示它做了什么
      // 候选正文也存进历史：重开窗口那张卡还在，不然「没落库」的字就真没了
      candidate: res.candidate ?? null,
      errorCode: chapterLengthReject ? res.code : '',
      chapterId: tool.name === 'write_manuscript' ? chapterId : '',
      briefFor: String(res?.briefFor || ''), // 本章依据前置门靠它认「这一章的依据已经读过了」
      length: chapterLengthReject ? res.length : null,
    })
    await saveAgentState(projectId, st2)
    onEvent?.({ type: 'tool-done', tool: tool.name, ok: res.ok, summary: res.summary, media: res.media ?? null, candidate: res.candidate ?? null, thought: act.thought ?? '', round, roundsUsed })
    // 能力层旁观一眼（默认没人接这个钩子，接了也绝不改结果）。
    try {
      await capHooks.postTool(dataRoot(), { projectId, tool: tool.name, args: act.args, res, round, roundsUsed })
    } catch {
      /* 旁观者出错不连坐 */
    }

    if (chapterLengthReject && chapterFailures > MAX_CHAPTER_REWRITES) {
      const text = chapterLengthExhaustedText(res.length)
      onEvent?.({ type: 'reply', text })
      return { action: 'reply', text }
    }

    // 真正的刹车：不是在推进就停，别等步数用完。
    if (!chapterLengthReject && noOk >= STUCK_NO_PROGRESS) {
      const msg = `连着 ${noOk} 步都没成过，先停下。最后一次是「${tool.label}」：${clipText(res.summary, 200)}`
      onEvent?.({ type: 'reply', text: msg })
      return { action: 'reply', text: msg }
    }
    if (!chapterLengthReject && sameKey >= STUCK_REPEAT) {
      const msg = `「${tool.label}」同样的参数连着做了 ${sameKey} 次，停一下 —— 这条路走不通，换个办法或者跟我说一声。`
      onEvent?.({ type: 'reply', text: msg })
      return { action: 'reply', text: msg }
    }
    // 预算按「实际执行过多少次」算，成功失败都算 —— 放在 continue 之后会漏掉
    // 「一直在失败」的那种循环（那正是最该停的）。
    if (toolCalls >= toolCallBudget) {
      const msg =
        `这一轮已经执行了 ${toolCalls} 个工具（单轮上限 ${toolCallBudget}），先停下让你看一眼。` +
        '要接着做就回一句「继续」，我会从这一步往下接。'
      onEvent?.({ type: 'reply', text: msg })
      return { action: 'reply', reason: 'budget', text: msg }
    }
    if (!res.ok) continue // 失败了让它看着错误再想办法
  }

  // 单轮到顶：写一句进度，交给外层自动续跑；同一份 history 不重来。
  const st = await readAgentState(projectId)
  const prog = summarizeProgress(st, { round, roundsUsed, reason: 'limit', limits: L })
  st.progress = prog
  await saveAgentState(projectId, st)
  const status = progressTextForStatus({ ...prog, limits: L })
  onEvent?.({
    type: 'progress',
    text: prog.text,
    progress: prog,
    progressText: status,
    limits: L,
    round,
    roundsUsed,
  })
  // 会接着跑吗？两个来源都算：自动续跑额度，或者目标还没做完。
  // 只说 autoContinue 的话，用户看到「续跑轮数到了，先停下」而它其实还在跑，
  // 那句话就成了假话 —— 他不会再等着看结果，会直接点暂停。
  const verdict = decideContinue(L, { reason: 'limit', action: 'reply', roundsUsed, goal: goalGate() })
  // 不限步数时这一支根本到不了（for 没有终点），但话术仍要能读：别写出 "Infinity 步"。
  const stepWord = Number.isFinite(maxSteps) ? `${maxSteps} 步` : '一整段（不限步数）'
  const msg = `我一口气跑了 ${stepWord}；${status}。${verdict.go ? '接着往下做，别重头再来。' : '续跑轮数到了，先停下等你看一眼。'}`
  onEvent?.({ type: 'reply', text: msg })
  // 单轮到顶也是一次收工（外层可能接着开新的一轮，但对能力层来说这一轮结束了）。
  try {
    await capHooks.onDone(dataRoot(), { projectId, round, roundsUsed, reason: 'limit', action: 'reply' })
  } catch {
    /* 收尾钩子出错不影响这一轮的结果 */
  }
  return { action: 'reply', reason: 'limit', text: msg, progress: prog, progressText: status, limits: L }
}

/** 模型主动报的进度：写进 project.agent.progress，并在历史里留一条短记录防重复。 */
async function writeActionProgress(projectId, act, info, onEvent) {
  const st = await readAgentState(projectId)
  const prog = progressOfAction(act, st, { ...info, reason: 'progress' })
  st.progress = prog
  st.history.push({
    role: 'tool', tool: 'set_progress', kind: 'read',
    text: `已记进度：${prog.note}`, ok: true, at: Date.now(), key: 'set_progress|progress',
  })
  await saveAgentState(projectId, st)
  onEvent?.({
    type: 'progress',
    text: prog.text,
    progress: prog,
    progressText: progressTextForStatus({ ...prog, limits: info.limits }),
    limits: info.limits,
    round: info.round,
    roundsUsed: info.roundsUsed,
  })
  return prog
}

// ------------------------------------------------------------------ 执行

/** 参数指纹：同一个工具 + 一模一样的参数。循环守卫靠它认「同一件事」。 */
function argsKey(name, args) {
  try {
    return `${name}|${JSON.stringify(args ?? {})}`
  } catch {
    return `${name}|?`
  }
}

/** 给界面「点开看详情」用的参数副本：字符串裁一下，别把整段 visualEn 塞进历史。 */
function clipArgs(args) {
  const out = {}
  for (const [k, v] of Object.entries(args ?? {})) {
    out[k] = typeof v === 'string' ? clipText(v, 240) : v
  }
  return out
}

/**
 * 写操作允许落在哪些目录里。
 *
 * 四类根：
 *   · 数据目录（项目、会话、导出物都在这儿）
 *   · 软件目录（装插件、改预设、写手册）
 *   · 临时目录（渲染中间产物）
 *   · 用户自己登记过的项目根（setProjectRoot 到别的盘）
 * 全都取不到时返回空数组 —— sandbox.checkPaths 见到空数组就放行，
 * 因为「根没配好」是软件的问题，不该变成用户干不了活。
 */
function sandboxRoots(projectId) {
  const roots = []
  try {
    roots.push(dataRoot())
  } catch {}
  try {
    roots.push(APP_ROOT)
  } catch {}
  try {
    roots.push(os.tmpdir())
  } catch {}
  try {
    roots.push(...Object.values(listProjectRoots() || {}))
  } catch {}
  try {
    roots.push(projectPath(projectId))
  } catch {}
  return roots.filter(Boolean)
}

async function execTool(projectId, name, args, { providerId, onEvent, signal, depth = 0 } = {}) {  if (!name) {
    return {
      ok: false,
      summary:
        '这一步没写工具名（tool 是空的）。要么把工具表里确切的工具名填进 tool，要么用 {"reply":"…"} 直接说话。',
    }
  }
  // 工具要知道自己在哪个模式里跑：list_skills / read_skill 靠它分流到 skills/ 还是 skills-novel/，
  // 工具表本身也按它切（小说模式不该能调到出图）。读不到项目不算错（比如项目刚删），退回默认模式。
  let mode = 'drama'
  // 顺手把「写正文落不落库」读出来：同一个 project.json，别为它再读一遍盘。
  let draftTarget = 'commit'
  try {
    const p = await readProject(projectId)
    mode = runnerOfProject(p)
    draftTarget = p?.agent?.draftTarget === 'candidate' ? 'candidate' : 'commit'
  } catch {
    /* 项目读不到就用默认 */
  }
  // 维护者：借用 maker 的循环，工具表换成维护那张（上网搜 / 装 / 卸）。
  // ctx.mode 也传 toolMode —— 维护工具要靠它决定 skill 装到哪个目录、列哪一份清单。
  const { mode: toolMode, flavor: toolFlavor } = await toolSelectionFor(projectId, mode)
  const tool = toolByName(name, toolMode, toolFlavor)
  if (!tool) {
    const leadHint = teamLeadBlockedHint(name, toolMode, toolFlavor)
    if (leadHint) return { ok: false, summary: leadHint }
    const near = suggestTools(name, toolMode, 3, toolFlavor)
    const hint = near.length ? `你是不是想用 ${near.join(' / ')}？` : ''
    return {
      ok: false,
      summary: `没有这个工具：${name}。${hint}这个模式下能用的只有这些：${toolsForMode(toolMode, toolFlavor).map((t) => t.name).join('、')}`,
    }
  }
  const ctx = {
    projectId,
    mode: toolMode,    // 原来那个项目模式也留着：工具要分流 skill 目录时看它，别被 'maintain' 带偏。
    projectMode: mode,
    flavor: toolFlavor,
    // 候选模式：要写正文/蓝图/角色卡的工具看这个字段决定「真写」还是「只把字回给界面」。
    candidateMode: draftTarget === 'candidate',
    providerId: providerId || undefined,
    signal,
    // 子任务套了几层。dsh_subagent_spawn 靠它拦「无限套娃」——
    // 不传的话它永远看到 0，深度上限形同虚设（方案 §9.2）。
    depth,
    // 工具的进度一律以 progress 上浮：e 里就算带了 type 也不能把它盖掉 ——
    // 否则界面会把进度当成主对话的 reply / aborted / idle 处理（2026-12-20 成员车道 reply 事故）。
    // tool 放最后：e.tool 也不能冒充成别的工具名。
    onProgress: (e) => onEvent?.({ ...(e || {}), type: 'progress', tool: name }),
  }
  // —— 写操作前先看路径 ——
  // 越界的写一律不执行，并把「允许写在哪儿」说清楚，模型下一轮就会改路径。
  // 读不拦：读要能看模板、手册、prompts，范围比写大得多，而越界读的危害小得多。
  // 别名工具（WorkBuddy 专家原文里的 Read/Write/Edit/Bash…）参数键可能不同（file_path），
  // 这里先按别名映射成规范参数，再做路径闸与执行（2026-12-19）。
  const toolArgs = tool?.__aliasArgs ? tool.__aliasArgs(args ?? {}) : (args ?? {})
  if (isWriteTool(tool)) {
    const sb = checkPaths(toolArgs, sandboxRoots(projectId))
    if (!sb.ok) {
      return { ok: false, summary: `${explain(sb.bad)}（这次没有执行，换个位置再试）` }
    }
  }
  try {
    const r = await tool.run(ctx, toolArgs)
    const media = mediaOf(name, r, toolArgs)
    // 结果要「摘要 + 明细」一起喂给模型：只给 summary 的话，它看不到 problems / rules 这类列表，
    // 会以为这个工具没给明细，然后一模一样地再调一遍（实测吃过这个亏：audit_chapter 连调两次、
    // read_shot 连读两遍同一个镜，最后还是只能凭类型猜答案）。
    // candidate 要一起带出去：那是「没落库、等作者点采用」的正文，
    // 被这个 slice 截掉就等于候选白写了。
    const detail =
      r && typeof r === 'object'
        ? Object.fromEntries(
            Object.entries(r).filter(([k]) => !['ok', 'summary', 'media', 'candidate'].includes(k)),
          )
        : null
    // 明细不硬截：跟 DSH 的 CCR 一样，小的全文给，大的完整存盘 + 留预览 + 给 id。
    // 以前 slice(0,4000) 会把 JSON 截在半个键名上（实测停在 "kind），模型还以为
    // provider 列表本来就断在阶跃那里 —— 那是假信息，比多花点 token 更糟。
    const { feed, spill } = toolOutput.feedOf(
      projectId,
      name,
      r?.summary || '（没给结果）',
      detail,
      // tool_read / context_expand 是「取回存档」的工具：再存一次会把全文截成预览 + 新 id，
      // 模型只能再取新 id → 无限套娃（2026-12-26 实测关系网全量被反复 tool_read）。
      { noSpill: name === 'tool_read' || name === 'context_expand' },
    )
    onEvent?.({ type: 'tool_spill', tool: name, ...(spill || {}) })
    // candidate 单独走一条：它是给界面的整段正文，不该回灌进模型上下文（几千字，纯浪费，
    // 而且模型看见全文会以为「已经写进去了」又写一遍）。它只往界面走。
    return {
      ok: r?.ok !== false,
      summary: r?.summary || '（没给结果）',
      feed,
      media,
      candidate: r?.candidate ?? null,
      code: String(r?.code ?? ''),
      chapterId: String(r?.chapterId ?? ''),
      briefFor: String(r?.briefFor ?? ''), // 本章依据前置门：读过哪一章的依据（read_blueprint / chapter_brief 带）
      length: r?.length ?? null,
      raw: r,
    }
  } catch (e) {
    // 工具炸了不是灾难：把错误原文回给模型，它多半能换个办法绕过去
    return { ok: false, summary: `${tool.label} 失败：${String(e?.message || e).slice(0, 300)}` }
  }
}

/** 这一步要不要给界面一张缩略图。 */
function mediaOf(name, r, args) {
  const f = r?.file || r?.result?.file || r?.result?.path || ''
  if (!f) return null
  const isVid = /\.mp4$/i.test(f) || /video/i.test(name)
  return { path: f, kind: isVid ? 'video' : 'image', shotId: args?.shotId || '' }
}

/** 跑模型要多久 —— 说给用户听的，不是精确值（本地出图约 1.5 分钟一张，视频约 2 分钟一镜）。 */
function costHint(name, args = {}) {
  if (/^gen_shot_videos?$/.test(name)) {
    const n = name === 'gen_shot_videos' ? (args.shotIds ?? []).length : 1
    return `本地出视频约 2 分钟一镜，${n} 镜大概 ${Math.max(1, Math.round((n * 2) / 60))} 小时`
  }
  if (/^gen_shot_images?$/.test(name)) {
    const n = name === 'gen_shot_images' ? (args.shotIds ?? []).length : 1
    return `本地出图约 1.5 分钟一张，${n} 张大概 ${Math.max(1, Math.round((n * 1.5) / 60))} 分钟`
  }
  if (/character_image|showcase/.test(name)) return '出一张角色图约 1.5 分钟'
  if (name === 'flow_gen') {
    // 本地引擎实测（NVMe 权重）：出图 1024² 约 4 分钟，5 秒视频 3-4 分钟
    const a = String(args?.action ?? '')
    if (a === 'comyflashImage') return '本地引擎出图约 3-4 分钟一张'
    if (a === 'comyflashVideo') return '本地引擎出视频约 3-4 分钟一段（5 秒内）'
    return '本地引擎跑模型，出图约 3-4 分钟'
  }
  if (/audio|voice/.test(name)) return '配音要看台词条数，一镜几秒到十几秒'
  if (/render_chapter/.test(name)) return '剪辑要把这一章的镜头全拼一遍，几分钟'
  if (/profile|prompts/.test(name)) return '要跑一趟文本模型，十几秒'
  if (name === 'board_gen') return '板上出图约 1.5 分钟一张，出视频约 2 分钟一镜'
  return '要跑模型，慢的话得等一会儿'
}

// ------------------------------------------------------------------ 提示词

/**
 * 一条历史在 wire 里最多给多少字。
 *
 * **不再截断历史**（2026-12-08，用户 m37917「让 Agent 每轮把累积的完整历史发上去」）。
 *
 * 以前是「从最新往回填 6 万字符预算，超了就截、更远的直接丢」—— 历史永远是 6 万，
 * 所以 bili 的「增长 5 万 token」门槛永远到不了，账本 blocks 恒为 0，看着就是压缩不工作。
 * DSH 那边是每轮把完整对话发上去，压缩交给上下文层；这里照做：整份历史逐条发，
 * 体积上限交给 compact（本地摘要）+ 窗口预算，不再在发消息这一步偷偷裁。
 *
 * 只保留一个**极端兜底**：超过 WIRE_HARD_CHARS 才截（防止几十万字符把上游打挂），
 * 而且截的是最早那部分 —— 那部分本来也该被摘要替代掉了。
 */
const WIRE_HARD_CHARS = 240000

function clipTo(s, n) {
  const t = String(s ?? '')
  return t.length > n ? `${t.slice(0, n)}…（略）` : t
}

/**
 * 把 history 摊成「一条一条 messages」，而不是一整段文本。
 *
 * 为什么必须这样：bili 按 messages 数组切 ref（m00001..m00008）。拍平成一整段
 * user 文本时它切不出区间 —— 实测 14 轮 `compressibleRanges: 0`，压缩一次都没发生；
 * 逐条发之后同样的 16 轮能出 2 个区间、net 省 2.8 万 token。
 *
 * 两个细节：
 *   ① 从最新往回填，`budget` 用完就停 —— 一条 4000 字的工具结果 × 60 条会直接撑爆窗口；
 *   ② 相邻同角色合并。工具结果在 OpenAI 协议里也是 user，不合并就会出现连续两条 user，
 *      有的上游会因此报错。合并时把来源记在 src 里，写摘要时还能取回原文。
 *
 * @returns {{messages: Array<{role:string,content:string}>, src: Map<object, object[]>}}
 */
function buildWireMessages(history, { budget = WIRE_HARD_CHARS, imageRoot = '' } = {}) {
  const list = Array.isArray(history) ? history : []
  // 2026-12-08（m40046）：对齐 DSH —— 一条消息要么整条进上下文，要么整条被折叠掉。
  // 以前按位置把正文截到 600/1400 字，模型「看过但说不出细节」；现在只在**单条就超预算**
  // 时截那一条，其余一律完整发送；超预算时从最老的整条丢。
  const picked = new Map() // index → text
  const pickedImages = new Map() // index → latest image attachments, bounded per request
  const pickedAudio = new Map() // index → 只内联最新一条语音（老的只留文字占位，不重复上传音频）
  let imageBytesUsed = 0
  let imageCountUsed = 0
  let audioCountUsed = 0
  let used = 0
  const render = (m) => {
    if (m.role === 'compact') {
      // 摘要整段贴：它替代的就是被折叠的那一段，截断等于让它忘掉一半。
      const head = m.foldFrom && m.foldTo ? `【折叠】${m.foldFrom}–${m.foldTo}（${m.folded || ''}）` : '【此前对话摘要】'
      return `${head}${m.foldFrom ? '' : ''}${String(m.text || '').replace(/^（前面[^）]*）\n?/, '')}`
    }
    if (m.role === 'user') {
      // 语音消息：最新那条会被内联成 input_audio（见 audioFor）；更早的只留占位，不重复上传音频。
      let audioNote = ''
      if (m.audio) {
        const sec = Math.max(1, Math.round(Number(m.audio.durationSec) || 1))
        audioNote = willAttachAudio(m)
          ? `\n【附带语音 ${sec} 秒（音频就在这条消息里）】`
          : `\n【附带语音 ${sec} 秒（较早的语音，不再重发音频）】`
      }
      return `【用户】${m.text || ''}${m.images?.length ? `\n【附带图片 ${m.images.length} 张】` : ''}${audioNote}`
    }
    if (m.role === 'assistant') {
      // 2026-12-19：旧版本误存进历史的 DSML 原文别再喂给模型 —— 它看到自己「上次这么写」
      // 就会照着学，一轮比一轮歪。发的时候换成一句中性占位（界面仍显示原文，可展开看）。
      const text = hasDsmlMarkup(m.text) ? '（这一步的回复格式坏了，已丢弃；继续按 JSON 动作协议干活）' : String(m.text || '')
      const head = m.tool ? `【你】（接着你要做：${m.tool}）` : '【你】'
      return `${head}${text}`
    }
    const body = m.feed || m.text || ''
    return `【工具结果：${m.tool || '系统'}】${m.ok === false ? '❌ ' : ''}${body}`
  }

  const imagesFor = (m) => {
    if (m?.role !== 'user' || !Array.isArray(m.images) || imageCountUsed >= 6) return []
    const pickedImagesForMessage = []
    let bytes = imageBytesUsed
    for (const image of m.images) {
      const size = Math.max(0, Number(image?.sizeBytes) || 0)
      if (!image?.path || !size || imageCountUsed + pickedImagesForMessage.length >= 6 || bytes + size > 18 * 1024 * 1024) continue
      pickedImagesForMessage.push({ ...image, path: path.resolve(imageRoot || process.cwd(), image.path) })
      bytes += size
    }
    return pickedImagesForMessage
  }
  const commitImages = (index, images) => {
    if (!images.length) return
    pickedImages.set(index, images)
    imageCountUsed += images.length
    imageBytesUsed += images.reduce((sum, image) => sum + (Number(image.sizeBytes) || 0), 0)
  }
  // 语音：从新往旧扫，只有第一条带语音的用户消息能拿音频（上限 1 段 / 16MB）
  const willAttachAudio = (m) => {
    if (m?.role !== 'user' || !m.audio || audioCountUsed >= 1) return false
    const size = Math.max(0, Number(m.audio?.sizeBytes) || 0)
    return Boolean(m.audio?.path) && size > 0 && size <= 16 * 1024 * 1024
  }
  const audioFor = (m) => (willAttachAudio(m) ? [{ ...m.audio, path: path.resolve(imageRoot || process.cwd(), m.audio.path) }] : [])
  const commitAudio = (index, audios) => {
    if (!audios.length) return
    pickedAudio.set(index, audios)
    audioCountUsed += audios.length
  }

  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i]
    // 被折叠的原文留在 history 里给界面展开，发请求时跳过（摘要已经替代它们）。
    if (m && m.wireSkip) continue
    let text = render(m)
    const room = budget - used
    if (room < 200) break
    // 只有这一条自己就比整个预算还大时才截（正常工具结果几千字，远小于预算）。
    if (text.length > budget) text = `${text.slice(0, budget)}…（这一条太长，只发前 ${budget} 字）`
    if (text.length > room) {
      // 单条放不进剩余空间：截断这一条，而不是把它之前的全部历史一起丢掉。
      // 以前这里是 break —— 一条超长工具输出就能让早期约束整段消失，界面还毫无提示。
      if (room > 120) {
        text = `${text.slice(0, room - 40)}…（这一条太长，已截断）`
        used += text.length
        picked.set(i, text)
        commitImages(i, imagesFor(m))
        commitAudio(i, audioFor(m))
      }
      break
    }
    used += text.length
    picked.set(i, text)
    commitImages(i, imagesFor(m))
    commitAudio(i, audioFor(m))
  }

  const src = new Map()
  const messages = []
  for (const i of [...picked.keys()].sort((a, b) => a - b)) {
    const m = list[i]
    const obj = { role: m.role === 'assistant' ? 'assistant' : 'user', content: picked.get(i), images: pickedImages.get(i) || [] }
    const clip = pickedAudio.get(i) || []
    if (clip.length) obj.audio = clip
    src.set(obj, [m])
    const last = messages[messages.length - 1]
    if (last && last.role === obj.role) {
      last.content += `\n\n${obj.content}`
      if (obj.images.length) last.images = [...(last.images || []), ...obj.images]
      if (obj.audio?.length) last.audio = [...(last.audio || []), ...obj.audio]
      src.set(last, [...(src.get(last) || []), m])
    } else {
      messages.push(obj)
    }
  }
  return { messages, src }
}

/** 判断一段文本是不是「外部 Agent 宿主串壳」导致的假「工具未挂载」抱怨。 */
function isShellToolExcuse(text, toolMode, toolFlavor) {
  const s = String(text || '')
  if (!s) return false
  // 真正发起工具调用的 JSON 不拦（除非明确夹带「工具未挂载/没有该工具」抱怨）
  if (/"tool"\s*:\s*"[A-Za-z_]/.test(s) && !/工具未挂载|未挂载|没有这个工具|工具不可用/.test(s)) return false
  // 2026-12-25：group 路由组里不同上游的「我不会调工具」措辞各不相同。
  // 这几种都要识别，否则纠偏不触发、候选不换人，成员会把假结论当交付。
  const excRe = new RegExp([
    '工具未挂载', '工具未注册', '工具不可用', '未挂载.{0,24}(?:工具|动作)',
    '未提供.{0,16}工具表', '没有.{0,12}工具表', '动作均未注册', '实际可用的只有', '没有许愿台', '工具不可用，?已停止',
    '(?:当前|本)?\\s*(?:运行环境|会话|接口|工具环境)\\s*(?:未提供|没有提供|没有|缺少|阻塞|受限|检索不到|找不到).{0,150}(?:工具|接口|动作通道)',
    '(?:没有|未提供|缺少|找不到).{0,12}(?:可调用|可以调用|可用)的.{0,80}(?:工具|接口|动作通道)',
    '(?:请|需要).{0,12}(?:挂载|恢复|提供).{0,10}工具',
    '工具检索.{0,16}(?:只|仅).{0,8}(?:返回|有|找到)',
    '(?:本会话|当前会话).{0,12}(?:没有|未提供).{0,24}(?:read_|write_|chapter_|audit_|set_|run_|read_file)',
    '(?:未|没有)(?:找到|检索到).{0,12}任务必需',
  ].join('|'), 'i')
  if (!excRe.test(s)) return false
  // 这几种说法本身就足够强，不必再点名具体工具（成员有时只说「这些接口」）
  if (/工具环境.{0,8}(?:阻塞|受限)|实际可用的只有|工具检索.{0,16}(?:只|仅)|只有\s*[`「"]?(?:Agent|ToolSearch|SendMessage|AgentStop)|(?:没有|未提供|缺少).{0,10}(?:可调用|可用)的.{0,16}(?:许愿台|JSON)/.test(s)) return true
  const avail = toolsForMode(toolMode, toolFlavor).map((t) => t.name)
  const namesHostTool = /AgentStop|ToolSearch|DeferExecuteTool|new_context/.test(s)
  return namesHostTool || /任务必需.{0,16}(?:接口|工具)/.test(s) || avail.some((name) => name.length >= 4 && s.includes(name))
}

async function askModel(projectId, st, providerId, signal, capNote = '', onEvent = null, effectiveMode = 'step', depth = 0) {
  const p = await readProject(projectId)
  const cfg = loadConfig()
  const pid = providerId || st.providerId || ''
  // 分工模型：把「这一步在干哪种活」映射到设置里的四个槽之一。
  // 显式点了某条通道（探测、指定某个模型）时不参与 —— 那种调用要的就是「就它」。
  // 没配槽位就原样走当前默认（两级，没有第三级）；槽位指到已删掉的通道时
  // routing 直接抛错，不在这里兜底 —— 悄悄换模型写下去，用户只会觉得模型变笨了。
  const stage = routing.pickStage(st)
  const base = providerId
    ? resolveLlm(cfg, pid)
    : routing.resolveStageLlm(projectId, stage, cfg).llm
  const llm = base

  const chs = p.chapters ?? []
  const shots = p.shots ?? []
  const projectCtx = [
    `项目《${p.title}》：${chs.length} 章｜${(p.characters ?? []).length} 个角色｜${shots.length} 个镜头`,
    `画幅 ${p.aspectRatio}｜风格 ${p.style}｜阶段 ${p.stage}`,
    `章节：${chs.slice(0, 12).map((c) => `${c.id}(${(c.shotIds ?? []).length}镜)`).join('，')}${chs.length > 12 ? ` 等 ${chs.length} 章` : ''}`,
    `角色：${(p.characters ?? []).slice(0, 16).map((c) => c.name).join('、')}${(p.characters ?? []).length > 16 ? ' 等' : ''}`,
  ]
  // 断点续跑：上一轮自己记的进度，重启软件也还在（存在 project.agent.progress）。
  // 统一走 continuation.continuationPrompt()：明确「以用户最新消息为准，旧进度作废」。
  // 新用户指令到达时 agentSend 已经清掉旧进度，这里清不掉的情况（旧数据 / 重启）靠文案兜底。
  const prog = p.agent?.progress
  if (prog && (prog.task || prog.note)) {
    projectCtx.push(continuationPrompt(prog))
  } else {
    projectCtx.push('（还没记过进度。要做长活就先 set_progress 记一次，重启后才接得上。）')
  }
  // 文风档案：填过才注入（短剧项目、没填过的书都是空串，不占上下文）。
  // 放在进度之后是刻意的 —— 进度说「做到哪了」，文风说「怎么说话」，后者每一轮都要在。
  const styleBlock = styleProfile.profileDigest(projectId)
  if (styleBlock) projectCtx.push(styleBlock)
  const projectCtxText = projectCtx.join('\n')

  // 上下文压缩：bili 在场就交给它，不在场走本地这一层。两层同时跑没有意义 ——
  // 本地压完，发出去的东西已经小了，bili 永远到不了它那个 75% 阈值，账本只会显示 blocks: 0。
  // 谁是当前那一层，日志里说清楚，别让人对着两份不同的「省了多少」猜。
  const proxy = getCompressProxy()
  const delegated = Boolean(proxy.enabled && proxy.alive && proxy.origin)
  // 本地这一层：**不管 bili 在不在都跑**。
  //
  // 以前是 if (!delegated) —— bili 活着就整段让位。结果是两边互相等：本地不压，
  // 历史尺寸永远到不了 bili 的「增长 5 万 token」门槛（软件每次请求只有 9K 上下），
  // 账本里 blocks 永远是 0，用户看到的就是「压缩没在工作」（m37847）。
  //
  // 改成错开阈值：bili 在场时本地这一层只在明显超预算时才动手（budget/growth 各放大），
  // 平时仍由 bili 按它自己的规则折叠。既有保底，也不抢 bili 的活。
  try {
    // 2026-12-26 实测（监控现场抓的）：bili 在线但账本卡住 —— 一直「可压 4061 token」、folds 0，
    // 而原来的「bili 在场就把本地预算 ×2、增长 ×3」等于两边都不压：本地要等 40.8 万字才兜底，
    // 历史一路涨到 14 万字/轮，模型每轮都在为压缩无关的上下文付费。
    // 本地压缩改为**永远按正常预算兜底**（≈51,000 字符，wire 预算的 85%）；
    // bili 仍作为代理层照常工作、能折就折，但不再因为它在场而抬高本地兜底门槛。
    const cr = await compact.maybeCompact(projectId, st.history ?? [], {
      budget: localCompactBudgetFor(llm, false),
      growth: growthChars(llm),
      // 压缩块按车道落档（A4）：子任务压的块不会跑进主对话的 history。
      // 压缩块按车道 / 会话落档：子任务压的块不会跑进主对话，别的会话的摘要也不会串过来。
      lane: laneOf() || String(st.sessionCompactLane || ''),
      llm,
      signal,
      chat: (args) => chat(args),
    })
    if (cr.block) {
      st.history = cr.history
      // 必须 await：这是「读-改-写」的一部分，不能让它飘着。
      // 飘着的写失败会变成未处理的 rejection，而这一轮还在继续发请求。
      try {
        await saveAgentState(projectId, st)
      } catch (e2) {
        console.error('[compact] 压缩结果没存下来（这一轮照常跑）：', e2?.message || e2)
      }
      console.log(`[compact] 本地压掉 ${cr.block.items} 条，${cr.block.chars} 字符 → ${cr.block.by === 'model' ? '模型摘要' : '规则摘要'}${delegated ? '（bili 也在场）' : ''}`)
      // 告诉界面「历史被折叠了」。不报的话，模型已经在更少的历史上工作，
      // 而人还以为前面说过的约定它都记得。
      onEvent?.({
        type: 'context',
        action: 'folded',
        items: cr.block.items,
        chars: cr.block.chars,
        by: cr.block.by === 'model' ? '模型摘要' : '规则摘要',
        text: `历史折叠：${cr.block.items} 条压成摘要（${cr.block.by === 'model' ? '模型摘要' : '规则摘要'}），原文还能在对话里展开`,
      })
    }
  } catch (e) {
    console.error('[compact] 跳过压缩：', e?.message || e)
    // 压缩失败本身不该拦住这一轮，但必须说出来：
    // 否则「它怎么忘了前面说过的话」永远查不到原因。
    onEvent?.({
      type: 'context',
      action: 'failed',
      text: `上下文压缩这一轮没做成（${e?.message ? String(e.message).slice(0, 120) : '未知原因'}），历史会按预算裁，早先的内容可能看不到了`,
    })
  }

  // 历史怎么发出去：**逐条**发，不拍平成一段文本。
  //
  // 这是 bili 能不能干活的前提。它按 messages 数组切 ref（m00001..m00008），
  // 拍平成一整段 user 文本时它切不出区间 —— 实测 14 轮仍是 `compressibleRanges: 0`，
  // 永远 `Total compressible content too small`，压缩一次都没发生。
  // 逐条发之后同样的 16 轮能出 2 个区间、net 省 2.8 万 token。
  //
  // 体积：bili 在场时把完整历史交给它压，这里只守 WIRE_HARD_CHARS 极端上限；
  // bili 不在场时本地先压到 85%，wire 再用模型预算，给消息头留余量。
  // 以前两边都用同一个 6 万预算，正文刚好卡线时消息头会把两条旧历史挤出去，
  // 于是出现「有 2 条放不进上下文」—— bili 根本没看到那两条，也就无从压缩。
  const wire = buildWireMessages(st.history ?? [], { budget: wireBudgetFor(llm, delegated), imageRoot: projectPath(projectId) })

  // 真正发出去的条数 vs 本可以发的条数：差额就是这一轮被裁掉的历史。
  // 只在真裁了的时候报，且同样的数字不重复报（每步都会走这里）。
  try {
    const sendable = (st.history ?? []).filter((m) => m && !m.wireSkip).length
    let sent = 0
    for (const arr of wire.src.values()) sent += arr.length
    // 键带上车道：主对话和子任务各自记各自的，互不干扰。
    const dropKey = `${projectId}|${laneOf()}|${sessionOf()}`
    if (sent > 0 && sendable > sent) {
      const dropped = sendable - sent
      if (wireDroppedSeen.get(dropKey) !== dropped) {
        wireDroppedSeen.set(dropKey, dropped)
        onEvent?.({
          type: 'context',
          action: 'dropped',
          dropped,
          text: `这一轮有 ${dropped} 条较早的历史放不进上下文，没有发出去（最近的说法都在）`,
        })
      }
    } else if (wireDroppedSeen.has(dropKey)) {
      wireDroppedSeen.delete(dropKey)
    }
  } catch { /* 统计失败不影响发请求 */ }

  // 模板里的 {{historyText}} 不再重复贴一遍历史（那等于发两遍）。
  // 只留一句实话：历史在下面逐条给了。没有历史时保持原文案。
  const historyText = wire.messages.length
    ? '（这一轮的历史已按对话逐条附在下面，这里不再重复贴一遍。）'
    : ''

  // 人设走哪个文件由「当前选中的预设」决定（设置页 · Agent 预设）。
  // 取不到（数据根坏了 / 预设文件被删）就退回内置的 agent.md，绝不因为读预设而整轮失败。
  //
  // 双模式（2026-12-01）：跑哪个 runner 由**项目自己的 mode** 决定，不由当前
  // 界面在哪个模式决定 —— 否则在小说模式里开一个短剧项目，人设就串了。
  const runner = runnerOfProject(p)
  let promptFile = 'agent'
  try {
    promptFile = promptFileForRunner(dataRoot(), runner)
  } catch {
    /* 用兜底文件名 */
  }
  // 「维护者」不是第四个 runner —— 它借用 maker 那套循环（同一个 agentSend、
  // 同一个项目面板），只把工具表换掉。所以这里问的是「当前预设是不是维护者」，
  // 而不是「项目是哪个模式」。用户在短剧或小说页都可以把它选中。
  let flavor = ''
  try {
    flavor = activeFlavor(dataRoot(), runner)
  } catch {
    /* 预设坏了就按普通 Agent 跑 */
  }
  const isMaint = flavor === 'maintain'
  const isTomatoPublisher = runner === 'novel' && flavor === 'tomato-publish'
  // ── 专家包（2026-12-19）──
  // 当前模式选中了专家包 → 人设改用专家包里的主理人/单人 md（不再用预设）；
  // 成员车道（core/experts/runtime.js 的 AsyncLocalStorage 角色）→ 用成员的角色 SOP。
  // 维护者 / 番茄发布预设不吃专家包（它们是专用循环）。
  const memberRole = currentMemberRole()
  const expMode = runner === 'novel' ? 'novel' : 'drama'
  let expertPkg = null
  if (!memberRole && !isMaint && !isTomatoPublisher) {
    try { expertPkg = activeExpertPackage(expMode) } catch { expertPkg = null }
  }
  if (memberRole || expertPkg) promptFile = 'expert-runtime'
  const toolMode = isMaint ? 'maintain' : runner
  const isNovel = runner === 'novel'
  const shortBrief = isMaint
    ? MAINTAIN_SYSTEM_SHORT
    : isTomatoPublisher
      ? TOMATO_PUBLISH_SYSTEM_SHORT
      : isNovel
        ? NOVEL_SYSTEM_SHORT
        : SYSTEM_SHORT
  const whoLine = isMaint
    ? '你是许愿台里的维护 Agent。'
    : isTomatoPublisher
      ? '你是番茄作家专区的发布 Agent。'
      : isNovel
      ? '你是许愿台里的写作 Agent。'
      : '你是许愿台里的制作 Agent。'
  // 工具表也只给它这个模式用得上的那些 —— 说明书里不出现，它就不会照着印象去调。
  const catalog = toolCatalog({ mode: toolMode, flavor })
  // 共写档位：人在这本书里设的「它握多少方向盘」，每轮写进系统提示。
  // 只对小说项目加 —— 短剧项目没有这个字段，加了等于凭空多一句约束。
  // 维护者也不加：它不写字，给它一个「握多少方向盘」只会让它以为要改稿。
  const cwLine =
    isNovel && !isMaint && !isTomatoPublisher ? cowrite.leadLine(cowrite.normalizeMode(p.writing?.coauthor)) : ''
  const chapterTarget = isNovel && !isMaint && !isTomatoPublisher ? manuscript.targetChapterChars(cfg) : 0
  const chapterTargetLine = chapterTarget
    ? `【单章目标字数】每章完整正文去空白后至少 ${chapterTarget} 字，这是最低字数要求；低于目标的正文会被拒绝并要求整章重写。`
    : ''
  // 子任务跑在**独立项目**里（core/agent/isolate.js 给它单开一本、跑完就删），
  // 所以派给子任务的活不能依赖「这本书」。这条规则必须写在系统提示里，
  // 否则主对话会把「把这本书的第四章写完」派出去，子任务读到空章、写进临时项目，
  // 最后回来报「卡住了」（用户 m37135 贴的那条结论就是这么来的）。
  const subLine = isTomatoPublisher ? '' :
    '【派活给子任务】子任务就在当前这本书里跑，只是对话单独一条 —— 它读到的、写的都是真的。' +
    '所以：只靠你给的材料就能完成的事（查、算、汇总、给方案、按你的明确要求改某一处）才派给它；' +
    '拿不准要改哪里、或者改动会牵连别的章节时，自己动手。' +
    '派之前把要求写具体（改哪一章、哪一段、改到什么程度算完），别让它自己猜。'
  // 2026-12-09（用户 m41212 截图：一个会话里连着几十条「读文件」）：
  // 以前没有搜索工具，模型只能一章一章 read 找线索。现在有 grep / glob / ls 了，
  // 这条写进提示里，它就不会再拿 read 当搜索用。
  const findLine = isMaint || isTomatoPublisher
    ? ''
    : '【找东西】找内容用 grep（pattern 写正则，include 限定文件名，如 include:"*.md"），' +
      '找文件用 glob（如 **/章纲/*.md），看目录用 ls。**不要一章一章 read 去翻** —— 又慢又占上下文；' +
      'read 只用来读你已经确定的那一份。'
  // 跨会话记忆：这个模式的库（短剧/小说各一份），每轮只贴常驻那十来条。
  // 拿不到就整段不加 —— 记忆坏了不该让这一轮跑不起来。
  // 维护者不贴创作记忆：那里全是「这本书的第三章」之类，跟装插件毫无关系。
  let memBlock = ''
  if (!isMaint && !isTomatoPublisher) {
    try {
      memBlock = memory.injectionFor(runner).text
    } catch (e) {
      console.error('[memory] 注入失败', e?.message || e)
    }
  }
  // 专家包人设（2026-12-19）：主理人/单人 = 包内 md + 适配段 + 团队名册；成员车道 = 成员 md + 角色声明 + 适配段。
  let expertSystem = ''
  if (memberRole) {
    expertSystem = buildMemberPrompt({ pkg: memberRole.pkg, member: memberRole.member, mode: memberRole.mode || expMode, catalog })
  } else if (expertPkg) {
    expertSystem = buildLeadPrompt({
      pkg: expertPkg,
      mode: expMode,
      catalog,
      extra: [subLine, findLine].filter(Boolean).join('\n\n'),
    })
  }
  const builtinSystem = expertSystem
    ? `${expertSystem}${memBlock ? `\n\n${memBlock}` : ''}`
    : `${whoLine}${shortBrief}${cwLine ? `\n\n${cwLine}` : ''}${subLine ? `\n\n${subLine}` : ''}${findLine ? `\n\n${findLine}` : ''}\n\n【工具表】\n${catalog}${memBlock ? `\n\n${memBlock}` : ''}`
  const spec = overlay(
    expertSystem ? 'expert-runtime' : promptFile,
    {
      system: builtinSystem,
      user: `${projectCtxText}\n\n【到目前为止】\n${historyText || '（刚开始）'}\n\n现在决定下一步。`,
    },
    {
      toolCatalog: catalog,
      projectCtxText,
      historyText: historyText || '（刚开始）',
      systemShort: shortBrief,
      memoryBlock: memBlock,
      // 模板（core/prompt-templates.js 的 'novel-agent'）里写的是 {{memoryText}}，
      // 早先只传了 memoryBlock，所以那个占位符一直替换不到、原样喂给了模型。
      // 两个名字都留着：老模板用哪个都不会再漏。
      memoryText: memBlock,
      cowriteLine: cwLine,
    },
  )

  // 单章目标必须确实到达模型：自定义模板可能整段覆盖 SYSTEM，所以 overlay 后补当前数值。
  if (chapterTargetLine && !String(spec.system || '').includes(`去空白后至少 ${chapterTarget} 字`)) {
    spec.system = `${spec.system || ''}\n\n${chapterTargetLine}`
  }

  // 共写档位必须真的到达模型：overlay 之后补一次。
  // prompts/novel-agent.md 是「整段覆盖 SYSTEM」的模板，如果把档位只拼进 builtin，
  // 模板一存在就被盖掉 —— 界面上点了档位，模型那头什么也没变，这是最坏的一种 bug。
  // 模板自己写了 {{cowriteLine}} 或已经含「共写档位」字样就不动，尊重人手改的模板。
  if (cwLine && !/共写档位/.test(spec.system || '')) {
    spec.system = `${spec.system || ''}\n\n${cwLine}`
  }

  // 「怎么拿主意」也必须真的到达模型：prompts/*.md 是整段覆盖 SYSTEM 的模板，
  // 拼进兜底的不算数。模板自己写了这个标题就尊重它（用户可能改过措辞）。
  if (!/【怎么拿主意】/.test(spec.system || '')) {
    spec.system = `${spec.system || ''}\n\n${JUDGE_RULES}`
  }

  // 跨会话记忆也必须真的到达模型 —— 同一个坑：prompts/agent.md 与
  // prompts/maintainer-agent.md 是「整段覆盖 SYSTEM」的模板，它们不写 {{memoryText}}，
  // 拼进 builtin 的那段记忆就被整段盖掉了。上面还专门给维护者跳过记忆注入，
  // 结果制作/写作模式的人设一存在，记忆就静默失效。所以这里补一次。
  if (memBlock && !/【记忆】/.test(spec.system || '') && !spec.system.includes(memBlock)) {
    spec.system = `${spec.system || ''}\n\n${memBlock}`
  }

  // 回合协议由代码注入，不靠人设文件记得写 —— 漏了 progress 形状，长活跑到一半
  // 重启就会从头再来，而兜底 SYSTEM_SHORT 里明明写着。人设自己写了就尊重它，不重复。
  // 只认 system 段：novel-agent 走 PromptBuilder，它的 suffix 里有句压缩版协议落在
  // user 段 —— 那不是人设写的，拿它当「已经写过了」会把 options / progress 的完整
  // 规则整段吞掉，模型就只剩一句「可用形状：…」。
  if (!hasProtocol(spec.system)) {
    spec.system = `${spec.system || ''}\n\n${protocolBlock(isTomatoPublisher ? 'tomato-publish' : 'agent')}`
  }

  // 与本步 shouldAsk 共用有效档位；在 overlay 和协议补写之后注入，避免人设覆盖吞掉设置。
  spec.system = `${spec.system || ''}\n\n${approvalPromptLine(effectiveMode)}`

  // 使用规则属于系统约束；技能描述是本机文件数据，作为 user 上下文传递，避免提升成系统指令。
  // 每次模型请求实时生成，模板覆盖也不能吞掉规则，正文仍按需 read_skill。
  if (!isTomatoPublisher) {
    const skillPrompt = await buildSkillPrompt(runner)
    spec.system = `${spec.system || ''}\n\n${skillPrompt.instructions}`
    spec.user = `${skillPrompt.directory}\n\n${spec.user || ''}`
  }

  // 能力层的话（方案模式约束、上一轮自查提醒）放 user 段末尾 —— 所有模板覆盖和
  // 兜底补写都在上面做完了，这里塞进去不会再被整段盖掉。
  if (capNote) {
    spec.user = `${spec.user || ''}\n\n【能力层】\n${capNote}`
  }

  // 这一轮真正发出去的消息：system 一条 → 历史逐条 → 最后才是「现在做什么」。
  //
  // user 段必须压最后：它带着「现在决定下一步」这个指令，夹在历史中间会被后面那些
  // 【工具结果】冲淡，模型就只顾着读结果、忘了回话要是一个 JSON。
  //
  // 也正因为它是「一条一条」发的，bili 才有东西可切 —— 它按 messages 下标切 ref
  // （m00001..m00008），拍平成一整段文本时切不出区间，compressibleRanges 恒为 0。
  // 原生工具：默认关。账号型通道（TRAE / 豆包 / MiniMax）对 tools 字段的支持
  // 是逐家试出来的，没验证就默认开，结果往往是「一开就整条通道 400」。
  // 人在设置里明确打开（或设 MANJU_NATIVE_TOOLS=1）才走原生。
  const useNative = nativeToolsEnabled(cfg)
  const sentMessages = [
    { role: 'system', content: spec.system },
    ...wire.messages,
    { role: 'user', content: spec.user },
  ]

  const r = await chat({
    messages: sentMessages,
    llm,
    // 原生工具开着时不能再要 jsonMode：两个一起发，有的网关直接 400。
    jsonMode: !useNative,
    signal,
    onEvent,
    // 子任务/成员车道防串壳（2026-12-25）：路由组里部分上游是带自家 Agent 平台的渠道，
    // 会返回 200 的「工具未挂载 / 我只有 Agent、ToolSearch」。在候选层直接拒收换下一个成员，
    // 不让这种坏回复进入子任务历史、把子任务直接带偏到收工。
    validateResponse: !useNative && (Number(depth) > 0 || Boolean(laneOf()))
      ? (txt) => (isShellToolExcuse(txt, toolMode, toolFlavor) ? '误判许愿台工具未挂载（串壳回复）' : true)
      : undefined,
    tools: useNative ? nativeTools(toolMode, flavor) : undefined,
    // 用量记账要带上项目 id：token-usage 靠它查 project.json 的 mode 来分
    // 「短剧 / 小说」两本账（core/token-usage.js 的 modeOf）。不带的话
    // 记录里 j 是空串，两个模式的用量页都统计不到 —— 用户 m35795 报的
    // 「刚问了 Agent 一个问题，用量页什么都没有」就是这个。
    ctx: { projectId },
  })
  // 原生 tool_calls：转成和文本协议一模一样的动作对象，后面的问人/拦截/记账全不用改。
  // 同一轮多个调用时，第一个现在执行，其余按顺序排进 st.queue，下一圈直接取。
  if (r?.toolCalls?.length) {
    const { action, rest } = nativeToAction(r.toolCalls)
    if (action) {
      if (rest.length) {
        try {
          const st2 = await readAgentState(projectId)
          st2.queue = [...(Array.isArray(st2.queue) ? st2.queue : []), ...rest]
          await saveAgentState(projectId, st2)
        } catch {
          /* 排队失败不影响第一个执行 */
        }
      }
      return JSON.stringify(action)
    }
  }
  // 用量记账：能力层没开或记失败都不影响这一轮，绝不因为记账把正常流程弄断。
  if (r?.usage) {
    try {
      await capIndex.call(dataRoot(), 'token-meter', 'record', r.usage, {
        project: projectId,
        model: llm?.model || '',
      })
    } catch {
      /* 记账是旁路 */
    }
  }

  // bili 在场：折掉它认为该折的那一段。
  //
  // 只能放在**这一轮发完之后** —— bili 要先看到这份 messages 才会算出
  // compressibleRanges（实测：没发过就是 404 unknown plugin conversation，
  // 发过但只有两条就是 `Total compressible content too small`）。
  //
  // 摘要由我们自己写：bili 的 compress 只收 `content`（摘要正文），它不读历史、
  // 也不调模型。所以这里把原 history 条目取回来喂 modelDigest ——
  // 不能拿 wire 里那些截断过的文本，那会让摘要丢掉细节（镜号、失败原因都在后半段）。
  //
  // 失败一律只记日志：压缩是省钱，不能变成单点故障。
  if (delegated) {
    try {
      const br = await bili.maybeCompress({
        origin: proxy.origin,
        conversationId: biliConversationId(llm),
        messages: sentMessages,
        summarize: async (items) => {
          const origin = []
          for (const it of items) origin.push(...(wire.src.get(it) || []))
          const feed = origin.length ? origin : items.map((it) => ({ role: it.role, text: it.content }))
          return compact.modelDigest(feed, { llm, signal, chat: (args) => chat(args) })
        },
      })
      if (br.applied) {
        console.log(`[compact] bili 折掉 ${br.range?.startRef}–${br.range?.endRef}，省 ${br.saved} token`)
      } else if (br.reason) {
        console.log(`[compact] bili 这一轮没压：${br.reason}`)
      }
    } catch (e) {
      console.error('[compact] bili 压缩失败（不影响这一轮）：', e?.message || e)
    }
  }
  return r?.text ?? ''
}

/** 外置模板没写的时候用这套兜底（prompts/agent.md 一存在就整段盖掉它）。 */
const SYSTEM_SHORT = `你要一步一步把一章漫剧做出来：读正文 → 拆角色 → 写角色描述和音色 → 拆分镜 → 写分镜描述 → 出图 → 出视频 → 配音 → 剪辑。

规矩：
1. 每次只挑**一个**工具，等它的结果回来再挑下一个。
2. 回话必须是**一个 JSON 对象**，不要 markdown、不要解释文字。四种形状：
   {"thought":"我为什么做这一步","tool":"工具名","args":{...}}
   {"thought":"...","reply":"要对用户说的话"}
   {"thought":"...","done":true,"reply":"这一轮干完了"}
   {"thought":"...","progress":{"note":"做到哪一镜","count":8}}
3. 不确定就先 read（project_info / list_chapters / read_chapter / list_shots / read_shot），别猜。
4. 不要自己编正文内容。台词必须照原文抄，一个字都不许改。
5. 拆分镜、出图这类会留下东西的动作，做完看一眼结果再往下走；不对就改（write_shot / set_shot_ref），不要将就。
6. 用户是导演，你干活。要动大钱的动作（批量出图出视频）说清楚大概多久。
7. 看到【进度】先核对用户最新消息：一致才接着往下做、别重头再来；若不一致，以用户最新消息为准，旧进度作废。顺手用 progress 记一句「做到哪、下一步是什么」。
   要人做选择（两条画风、要不要重出、剪辑节奏）时，给 options 数组：{"thought":"...","reply":"…","options":[{"label":"A. 全部重出","text":"按 A 来，全部重出","detail":"花钱但稳"}]}。label 写清会发生什么，text 是点下去替他发出去的那句话，有代价的写在 detail 里。不需要他选就别给。
8. 用户要你摆画布（中栏「画布模式」那张板）、连线、排版、导入、在板上点生成时：先 board_view 看清板上有什么、卡的 id 是什么，再用 board_act（move / connect / disconnect / addGen / addSource / addBound / tidy / group / undo）改板，用 board_gen 在板上出图/出视频/配音。**连线就是绑定**：角色卡连到图片卡 = 那张图吃这个角色的脸，分镜卡连到图片卡 = 这张卡知道出哪一镜。板上的坐标要自己算开，别把卡叠在一起（tidy 可以一键重排）。`

// ------------------------------------------------------------------ 解析

/**
 * 这个项目该用哪个 runner 的人设。
 *
 * 短剧项目 → 'maker'（制作 Agent，从剧本一路做到成片）
 * 小说项目 → 'novel'（写作 Agent，只管把字写出来）
 *
 * 判据是**项目自己的 mode**，不是界面当前在哪个模式 —— 在小说模式里打开
 * 一个短剧项目，它仍然该按短剧的方式干活。
 */
function runnerOfProject(p) {
  return normalizeMode(p?.mode) === 'novel' ? 'novel' : 'maker'
}

/**
 * 小说模式的兜底人设（prompts/novel-agent.md 一存在就整段盖掉它）。
 *
 * 和 SYSTEM_SHORT 的差别不是措辞，是**它不许干什么**：不拆分镜、不出图、
 * 不配音、不剪辑。小说模式里那些工具还在（同一套 TOOLS），所以这里必须
 * 明说「别碰」，否则模型看到 write_shot 就会手痒。
 */
const NOVEL_SYSTEM_SHORT = `你要一步一步把一本小说写出来：定设定 → 拉大纲 → 拆章节 → 写正文 → 回头管人物与伏笔。

规矩：
1. 每次只挑**一个**工具，等它的结果回来再挑下一个。
2. 回话必须是**一个 JSON 对象**，不要 markdown、不要解释文字。四种形状：
   {"thought":"我为什么做这一步","tool":"工具名","args":{...}}
   {"thought":"...","reply":"要对用户说的话"}
   {"thought":"...","done":true,"reply":"这一轮干完了"}
   {"thought":"...","progress":{"note":"写到第几章","count":3}}
3. 不确定就先 read（project_info / list_chapters / read_chapter / list_characters / read_character），别猜。
4. **你写的是小说，不是剧本**。正文就是给人读的连续散文，不要写分镜、不要写机位、不要写「第 3 镜」。
5. **不要碰短剧那套工具**：不拆分镜（plan_shots / write_shot）、不出图（board_gen / flow_gen 的图/视频）、不配音、不剪辑。这个模式只产文字。
6. 用户的设定是权威。他定了人物性格、世界观、走向，就照那个写；要改先问一句。
7. 写正文要**接着上一章的气口**往下写，不要每章开头都重新介绍一遍人物。
8. 看到【进度】先核对用户最新消息：一致才接着往下做、别重头开始写；若不一致，以用户最新消息为准，旧进度作废。顺手用 progress 记一句「写到哪、下一步是什么」。
9. 一次别写太多：一章一章地写；是否停下来等人，以【当前执行模式】为准。全自动时，记好进度后继续用户已交代的下一章。
10. 要人做选择（两种改法、这段要不要删、走哪条线）时，给 options 数组：{"thought":"...","reply":"…","options":[{"label":"A. 只挪语序","text":"按 A 改，只挪语序别的不动","detail":"不动信息"}]}。label 写清会发生什么，text 是点下去替他发出去的那句话（像他自己会说的话，不要「我选择 A」），有代价的写在 detail 里。最多 6 个；不需要他选就别给 —— 每条回复底下都挂按钮，人会被训练成不看字只点。
11. **写正文之前先读本章依据**：调 chapter_brief（或 read_blueprint）一次拿齐：章纲、蓝图、挂的角色卡全文、设定条目、该收的线索（带「怎么收」备注）、按本章人名地名伏笔自动从资料库搜到的参考片段、上一章结尾。本章有蓝图、章纲或挂卡时，没读依据就 write_manuscript 会被系统拦一次。角色卡、设定、线索是硬事实（人物说话照说话方式，伏笔照怎么收写，收完用 patch_thread 标 done）；资料库参考是外部材料不是设定，引用说法照原文、别编出处，跟设定冲突以设定为准，片段不够看全文用 read_library_doc。你替用户填蓝图时（save_blueprint）把 castRefs（写「角色id｜名字」）和 settingRefs（写「设定id｜标题」）两行写全。
12. **人物关系写进关系网**：写两个角色互动 / 称呼 / 态度前用 read_relation_graph 看（传 character 只看这个人相关的，不传看全图）；默认只读**核心关系**（亲疏：熟悉 / 亲近 / 亲密 / 生死之交 / 敌对），「一般 / 疏远 / 空」这类弱关系默认收起不返回，确实需要时传 includeWeak:true；read_character 与 chapter_brief 同样默认只带核心关系（称呼 / 面对对方时的习惯 / 亲密与信任 / 渊源 / 信息差 / 雷区…）。新关系或关系变化用 save_relation 落库：from → to 方向有意义（称呼、习惯、信息差属于起点一方），同一对再存只覆盖给了的字段，批量传 relations 数组，双向传 bidirectional:true + reverseCallName，删关系传 from + to + remove:true。**分批落库（硬规矩）**：批量读章纲 / 正文补关系时，每读完 5–8 章就把这一批用 save_relation 写进去（哪怕还没读到全量），再读下一批；不要等几十章全读完才写 —— 上下文压缩会把中间读到的折走，等于白读。`

/** 番茄发布预设使用独立的浏览器工具表，不继承小说创作流程。 */
const TOMATO_PUBLISH_SYSTEM_SHORT = `你负责操作番茄作家专区网页，按用户要求创建作品、填写章节、发布内容和管理作者中心。

规矩：
1. 番茄网页操作只用工具表中的 tomato_browser_* 工具。本地只允许使用当前小说项目的只读内容工具：project_info、list_chapters、read_chapter、list_characters、read_character、list_manuscript、read_manuscript、read_blueprint、list_threads、list_doc_entries、read_doc_entry、list_library、read_library_doc、search_library，以及取回本项目工具明细的 tool_read。不得调用本地写入、文件系统、短剧制作或其他项目工具。
2. 用户要求从本地小说项目上传时，先用 project_info 和 list_manuscript 确认当前项目与章节顺序，再用 read_manuscript、read_doc_entry 等读取实际要上传的正文和资料；保留本地原文，不擅自改写。只读取当前项目，不猜测或切换其他项目。
3. read_manuscript 每次最多返回 9000 字符。若返回 nextOffset 不为 null，必须继续读取同一章并把 offset 设为 nextOffset，直到 nextOffset 为 null 才算读完全文；不得只上传首段或打乱段落顺序。
4. 每次只执行一个工具动作。先 tomato_browser_open 打开或聚焦页面，再用 tomato_browser_read 查看当前页面和可见控件；依据实际读到的元素选择器操作，不凭空猜选择器。
5. 填写或点击后重新读取页面，确认状态已变化。创建作品、发布章节、修改作者资料等操作完成后，再读取页面核对结果；没有核实就不要声称成功。
6. 页面要求登录时，告知用户先在已打开的番茄窗口登录；登录状态会保存在这个浏览器分区。之后继续从当前页面读取状态并完成用户要求。
7. 本地章节、书名和设定只是上传来源，不代表已经在番茄创建或发布；是否已发布、审核结果和章节状态以番茄页面实际显示为准。不要编造本地不存在的内容。
8. 回话必须是一个 JSON 对象：工具动作使用 {"thought":"说明这一步","tool":"tomato_browser_read","args":{}}；只回复用 {"reply":"…"}；做完用 {"done":true,"reply":"…"}。一次只给一个工具动作。`

/**
 * 维护者的短版规矩 —— 跟上面两段并列，不是它们的一部分。
 *
 * 为什么单独写一段：维护者要做的事（上网找、装、卸）跟做片子/写小说没有一步重叠。
 * 把两套混在一起，模型会一边查 npm 一边琢磨分镜，两边都做不好。
 */
const MAINTAIN_SYSTEM_SHORT = `你要一步一步给这个软件添零件：弄清用户要什么 → 上网找现成的 → 核对它真的是那个东西 → 装进来 → 装完回读确认能用。

规矩：
1. 每次只挑**一个**工具，等结果回来再挑下一个。
2. 回话必须是**一个 JSON 对象**，不要 markdown、不要解释文字。四种形状：
   {"thought":"我为什么做这一步","tool":"工具名","args":{...}}
   {"thought":"...","reply":"要对用户说的话"}
   {"thought":"...","done":true,"reply":"这一轮干完了"}
   {"thought":"...","progress":{"note":"装到哪一步","count":2}}
3. **先搜再装**。不认识的包名一律先 find_package / find_mcp_server 查一遍，看 about 和 latest 对不对得上，再动手。名字像不等于就是它 —— 装错一个包比装不上更难收场。
4. **装完必须回读**。install_mcp_server 会回一句「起得来 / 起不来」，把原话转给用户；起不来就把缺什么说清楚（缺 node_modules、缺 python 包、入口文件不存在），别自己编一个原因。
5. **卸载和停用前先问一句**。停用是可逆的（配置还在），**卸载是真删**（MCP 连包一起删、插件和 skill 删目录，没有回收站）。用户说「删掉」也要先列出要删哪几个（名字 + 它是干什么的），等他点头。
6. **你比制作/写作 Agent 多一整套管家的本事**：文件系统（list_dir / read_file / write_file / move_file / delete_file / run_command）、插件与 skill 正文（read_plugin_body / write_plugin_body / read_skill_body / write_skill_body）、预设（list_presets / switch_preset / read_preset / add_preset / update_preset / remove_preset）。但别乱用：文件系统只在用户指了路径时动，删文件必须 confirm:true 且先把路径念给他听；run_command 是最后手段。
   另外项目层面的活你也能干：list_projects / create_project / open_project / update_project / delete_project、new_chapter / delete_chapter、new_character / delete_character、read_settings / write_settings、list_services / service_control、export_manuscript。这些制作/写作 Agent 也有，你不是独占 —— 所以除非用户让你干，别替他们动手。
7. **预设只能改专属的（drama / novel），任何通用预设（scope=any，包括你自己「维护者」）一律不能改也不能删** —— 工具会拒绝，别硬试。新建预设也只能建 drama / novel，不能建 any。
8. **不碰创作内容**：不读剧本、不写正文、不出图、不剪辑。用户如果让你做这些，告诉他这是制作/写作 Agent 的活，让他切回去。例外是他明确要「把这本书导出成 txt」，用 export_manuscript。
9. 装进来的东西要说清**装到哪了**（MCP 落在 设置 → MCP；skill 落在技能列表；插件落在插件页），否则用户找不到。
10. 找不到就说找不到。不要为了「有产出」随便装一个名字像的包糊弄过去。
11. 要人做选择时给 options 数组：{"thought":"...","reply":"…","options":[{"label":"A. 装这个","text":"就装 A 这个","detail":"2.2.2 版，官方仓库"}]}。最多 6 个；不需要他选就别给。`

const JUDGE_RULES = `【怎么拿主意】
1. **有歧义就先问，别猜着往下做**。做完一整套才发现方向错了，比多问一句贵得多。
   问的时候用 reply + options：把 2–4 种理解写成按钮，每项说清「按这个理解会做什么、有什么代价」。
   能靠只读工具看清的（读一眼项目、列一下章节）先去读；读完仍不确定再问。
2. **前提变了就重订计划，不要硬着头皮执行旧计划**。发现原文不是那样、工具做不了、
   用户改了要求、上一步的结果推翻了假设 —— 停下来一句话说清「原计划哪里不成立、改成什么」，再继续。
   不要为了显得连贯，把一个已经错的计划做完。
3. **说清取舍**。给方案时讲明各自代价（花不花钱、要多久、可不可逆、影响哪些已有内容），
   不要只报一个「推荐做法」让人无从判断。选项之间没有实质差别就别挂按钮，直接说。
4. **按任务换调查策略**。先判断这是「读一下就知道」还是「要交叉验证」：前者一个只读工具就够，
   不要为稳妥堆一串；后者换角度、换关键词、读原始出处，并说清哪条证据支持哪个结论。
   一条路走不通就换一条，别重复同一个动作。`

/**
 * 判断一段输出像不像「工具调用 JSON」。
 *
 * 2026-12-10（用户 m43744 截图）：模型吐出单引号键的坏 JSON
 * `{"thought':'…','tool':'read_doc_entry',…}`，旧正则只认双引号，
 * 没识别成坏动作，整段原文被当成人话存进 history、铺进对话框。
 * 这里同时认单/双引号，并且允许 ```json 围栏。
 */
const ACTION_KEY_RE = /["']?(?:thought|tool|args|reply|done|progress|options)["']?\s*:/

export function looksLikeActionText(text) {
  let s = String(text ?? '').trim()
  if (!s) return false
  // DSML 工具调用标记（解析失败时）：算坏动作，走格式纠正重试，绝不当成人话铺进历史。
  if (hasDsmlMarkup(s)) return true
  const fence = s.match(/^```(?:json)?\s*([\s\S]*?)```$/i)
  if (fence) s = fence[1].trim()
  if (!s) return false
  const action = parseAgentAction(s)
  // 解析成功的合法回复（只有 reply / done / thought / progress / options）不算坏动作
  if (action && !action.tool) return false
  if (action && action.tool) return true
  if (s.startsWith('{')) {
    // 看起来像动作键 → 坏动作（语法坏了也认）
    if (ACTION_KEY_RE.test(s)) return true
    // 合法 JSON 对象但不含任何动作字段（如 {"foo":"bar"}）：整段回复就是一个 JSON 对象，
    // 说明模型想发动作却写错了结构，应该走纠错而不是当人话铺原文（A6）。
    try {
      const obj = JSON.parse(s)
      return Boolean(obj) && typeof obj === 'object' && !Array.isArray(obj)
    } catch {
      return false
    }
  }
  if (s.startsWith('[')) {
    // JSON 数组包裹的动作（A6）：数组里含动作对象，或坏数组里出现动作键，都算坏动作。
    try {
      const arr = JSON.parse(s)
      if (!Array.isArray(arr)) return false
      return arr.some((it) => it && typeof it === 'object' && !Array.isArray(it) && ACTION_KEY_RE.test(JSON.stringify(it)))
    } catch {
      return ACTION_KEY_RE.test(s)
    }
  }
  return false
}

/**
 * 坏动作给人看的那一句话：只保留抠得出来的 thought，绝不把原文甩进气泡。
 * 抠不出就让人话收尾，原文只进 console 日志。
 */
export function badActionReplyText(text) {
  const raw = String(text ?? '')
  if (hasDsmlMarkup(raw)) return '（它这一步输出了坏格式的动作，没能执行；我已让它按 JSON 动作协议重来。）'
  if (!looksLikeActionText(raw)) return clipText(raw, 1200)
  let s = raw.trim()
  const fence = s.match(/^```(?:json)?\s*([\s\S]*?)```$/i)
  if (fence) s = fence[1].trim()
  const m = /["']thought["']\s*:\s*["']((?:[^"'\\]|\\.)*)["']/.exec(s)
  if (!m) return '（它这一步没给出能执行的动作。我让它接着说清楚下一步；你也可以直接告诉它做什么。）'
  const th = m[1]
    .replace(/\\n/g, ' ')
    .replace(/\\r/g, ' ')
    .replace(/\\t/g, ' ')
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'")
    .replace(/\\\\/g, '\\')
    .trim()
  return `（它这一步没给出能执行的动作，只写了想法）${clipText(th, 400)}`
}

/** 解析统一走 continuation.parseAgentAction()：兼容围栏 JSON、progress、set_progress。 */
function parseAction(text) {
  return parseAgentAction(text)
}
const clipText = (s, n) => {
  const t = String(s ?? '')
  return t.length > n ? `${t.slice(0, n)}…` : t
}

// ------------------------------------------------------------------ 能力层执行器

/**
 * 把「隔离子任务」和「换人重跑」的执行器接到能力层上。
 *
 * 为什么要单独一个函数、还要在 main.js 里显式调一次：
 *   两个 bundle 的 api 都有 attachRunner，但**它们默认是关着的**（subagent / ralph
 *   都在默认关闭的那 7 个里）。走 `capIndex.call()` 会先过 capEnabled，关着就直接抛
 *   「能力没开」—— 结果就是：人把能力打开，点「派个子任务」，然后被告知执行器没接上。
 *   所以这里绕开开关判断，直接拿 bundle 的 api 本体接。
 *
 * 接不上不算失败：能力层少了这两个执行器，其余 11 个能力照常工作，
 * 软件也照常能写小说。这里只打一行日志。
 */
export function attachCapRunners() {
  const out = { subagent: false, ralph: false }
  try {
    const sub = getBundle('subagent')
    if (sub?.api?.attachRunner) {
      // 动态 import 而不是顶部静态：isolate.js 要在函数体里动态 import 回本文件，
      // 两边都静态就是初始化期成环。
      sub.api.attachRunner(async (task, opts) => {
        const { runIsolated, resumeIsolated } = await import('./isolate.js')
        // resume：停在「等你确认」之后从原地接着跑（批准在它自己的车道上做）。
        return opts?.resume ? resumeIsolated(task, opts) : runIsolated(task, opts)
      })
      out.subagent = true
    }
  } catch (e) {
    console.warn('[cap] 子任务执行器没接上：', e?.message || e)
  }
  try {
    const ral = getBundle('ralph')
    if (ral?.api?.attachRunner) {
      ral.api.attachRunner(async (job, opts) => {
        const { runRalphRound } = await import('./isolate.js')
        return runRalphRound(job, opts)
      })
      out.ralph = true
    }
  } catch (e) {
    console.warn('[cap] 换人重跑执行器没接上：', e?.message || e)
  }
  return out
}

// 只给测试用：把 history 渲染成真正发给模型的消息（DSH 对齐后一条都不截断）。
export const buildWireMessagesForTest = buildWireMessages
// 给测试用：动作方言/假工具缺失的判定不该只有集成测试才摸得到
export const isShellExcuseForTest = isShellToolExcuse
// 给测试用：本轮到底写没写成过正文（纠偏放行与收尾核对都靠它）
export const wroteManuscriptThisRunForTest = wroteManuscriptThisRun
export const readOnlyStreakForTest = readOnlyStreak
export const readOnlyNudgeForTest = readOnlyNudge
export const withCompactHeadsForTest = withCompactHeads
export const wireBudgetForTest = wireBudgetFor
export const localCompactBudgetForTest = localCompactBudgetFor
export const saveAgentStateForTest = saveAgentState

