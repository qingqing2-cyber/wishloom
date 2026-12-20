/**
 * 隔离子任务 / 换人重跑 —— 能力层两个需要「真的跑一个 Agent」的能力的执行器。
 *
 * 为什么不能直接在当前项目上跑：
 *   Agent 的全部状态（history / pending / mode / progress / draftTarget）只存在
 *   `project.agent` **一个槽位**里。父任务和子任务同时往这个槽位写，会互相把对方的
 *   对话覆盖掉 —— 子任务跑完，人自己那段对话就没了，而且是静默丢的，看不出来是谁删的。
 *
 * 所以隔离的办法是「造一个一次性的空项目」：子任务在一本临时书里跑，它想怎么折腾都行，
 * 跑完把整个项目目录删掉，一个字节都不留在人的书库里。结论（它最后说的那句话 +
 * 用过哪些工具）原样带回给父任务。
 *
 * 为什么用 novel 模式建临时项目：
 *   drama 模式会顺手建 images / videos / audios / subtitles / versions / refs 六个空目录，
 *   建了再删是纯浪费；novel 模式只建书那一套，最便宜。
 *
 * 为什么不在这里静态 import `./index.js`：
 *   index.js 会静态 import 本文件（它要在模块末尾把执行器接到 bundle 上），
 *   两边都静态 import 就是模块初始化期的环。这里改成函数里动态 import ——
 *   调用发生时 index.js 早就求值完了，拿到的必然是完整模块。
 */
import { createProject, deleteProject, listProjects, readProject, loadConfig } from '../store.js'
import { subagentAutoApproveEnabled } from './policy.js'
import { withMemberRole } from '../experts/runtime.js'

/** 子任务默认自动放行（设置 → Agent 续跑设置 · 2026-12-19；默认开，可关）。 */
function autoApproveDefault() {
  try { return subagentAutoApproveEnabled(loadConfig()) } catch { return true }
}

/** 这一步待确认动作要不要由程序放行：显式 true / 没写且设置开 / 本身只读。 */
function autoOkFor(task, pend, autoOn) {
  if (task?.autoApprove === true) return true
  if (task?.autoApprove === false) return String(pend?.kind || '') === 'read'
  return autoOn || String(pend?.kind || '') === 'read'
}

/** 把 task.member 解析成专家团成员角色（车道里用它的角色 SOP 当人设）。 */
async function memberRoleOf(projectId, task) {
  const want = String(task?.member ?? '').trim()
  if (!want) return null
  try {
    const { activeExpertPackage } = await import('../experts/index.js')
    const { findMember } = await import('../experts/runtime.js')
    // readProject 是同步函数（其它地方 await 它也能用）；这里不能用 .catch 链。
    let proj = null
    try { proj = await readProject(projectId) } catch { proj = null }
    const mode = proj?.mode === 'novel' ? 'novel' : 'drama'
    const pkg = activeExpertPackage(mode)
    const m = pkg ? findMember(pkg, want) : null
    if (!pkg || !m) return null
    return { pkg: { id: pkg.id, name: pkg.name, displayName: pkg.displayName }, member: m, mode }
  } catch (e) {
    console.warn('[isolate] 成员角色没加载上：', e?.message || e)
    return null
  }
}

/** 裁一句话：子任务的结论要进 project.json，别让它把文件撑爆。 */
const clip = (s, n) => {
  const t = String(s ?? '')
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/**
 * 跑一个隔离子任务。
 *
 * @param {object} task  subagent bundle 传过来的任务记录
 *   { id, task, goal, steps, depth, parentProject }
 * @param {object} opts
 *   onEvent  父任务的事件出口（子任务每一步的进度会原样转出去，界面上看得到）
 *   depth    当前层级；子任务里再 spawn 就是 depth+1
 * @returns {Promise<{ok:boolean, summary:string, detail:object}>}
 *   summary 进 subagent 的记录、父任务读得到；detail 是给界面看的结构化信息
 */
export async function runIsolated(task, { onEvent, depth = 1, reuseProject = null, signal = null } = {}) {
  // 动态 import：见文件头「为什么不在这里静态 import」。
  const { agentSend, agentApprove, readAgentState, withLane } = await import('./index.js')

  const brief = String(task?.task ?? '').trim()
  const goal = String(task?.goal ?? '').trim()
  if (!brief) {
    return { ok: false, summary: '子任务没给内容（task 是空的）', detail: { reason: 'empty-task' } }
  }

  // 跑在哪：三种情况
  //   ① 换人重跑（reuseProject）：专用工作区，上一轮的产出这轮读得到；
  //   ② 有 parentProject：**直接在用户这本书里跑**，只是对话单独一条车道（lane）。
  //      用户 m37179：「不能让子智能体也可以看到这些东西吗，让它可以看到真正的项目」。
  //      车道让它的历史/模式跟主对话分开，互不覆盖；
  //   ③ 都没有：临时项目，跑完删。
  const realId = String(task?.parentProject ?? '').trim()
  let proj = null
  let lane = ''
  if (reuseProject) {
    proj = { id: String(reuseProject) }
  } else if (realId) {
    proj = { id: realId }
    lane = `sub-${String(task?.id ?? 'x').trim()}`
  } else {
    try {
      proj = createProject({ title: `子任务 ${String(task?.id ?? '').trim()}`.trim(), mode: 'novel' })
    } catch (e) {
      return {
        ok: false,
        summary: `临时项目建不出来：${clip(String(e?.message || e), 300)}`,
        detail: { reason: 'create-project-failed' },
      }
    }
  }
  const id = proj.id

  // 子任务每一步的进度原样转给父任务的事件出口：界面上看到的是「子任务正在做 X」，
  // 而不是父任务卡在那里一动不动。
  const relay = (e) => {
    try {
      onEvent?.(e)
    } catch {
      /* 转发失败不连坐 */
    }
  }

  try {
    // 先说清你在哪：默认在临时项目里跑，看不到也改不了用户那本书；有 parentProject 时
    // 直接在那本书里跑（单独车道），能读也能写。
    // 不说的话它会去试 read_manuscript / save_blueprint，读到空、写进临时项目，
    // 然后回来报「卡住了」（用户 m37135 贴的那条结论就是这么来的）。
    const where = reuseProject
      ? `【你在哪】你在一个专用的工作区项目里跑（${id}），上一轮的产出在这个工作区的文件里。\n\n`
      : lane
        ? `【你在哪】你就在用户正在写的这本书里（${id}），只是你的对话是单独一条。\n` +
          `正文、角色、大纲、设定你都能读，写进去就是**真的改了**这本书 —— 动手前先看清楚现状，别把别人刚写的东西盖掉。\n\n`
        : `【你在哪】你在一个临时项目里跑（${id}），它跑完就删。你看不到、也改不了用户正在写的那本书 ——\n` +
          `读正文、改蓝图、建角色、埋线索这类必须动那本书的活，不要硬试，直接回一句「这活得主对话自己干」并说明原因；\n` +
          `只做能在这个临时项目里独立完成的部分（查资料、写方案、做分析、跑计算）。\n\n`
    const text = where + (goal ? `${brief}\n\n什么算做完：${goal}` : brief)
    // 专家团成员：task.member 指定的成员在这条车道里以他的角色 SOP 运行（2026-12-19）。
    const memberRole = await memberRoleOf(id, task)
    const autoOn = autoApproveDefault()
    // 车道：它这轮的历史与模式写进 project.agent.lanes[<lane>]，主对话那条不受影响。
    const run = async () => {
      // 模式跟主对话一致（用户 m37255）：主对话是「每步问我」，子任务也会停在待确认上。
      //
      // 子任务内部待确认动作是否自动放行（2026-12-19 起）：
      //   · 设置 agent.subagentAutoApprove 默认开（用户要求「子任务默认自动放行」）：
      //     子任务遇到需要确认的写操作/生成时自动放行（最多 30 次）；
      //   · 设置关掉，或派活时显式写了 autoApprove:false → 回到老规矩：停下来把待确认的
      //     动作原样带回主对话，由人决定（只读动作始终放行）；
      //   · 派活时显式写 autoApprove:true 的永远放行。
      // 注意：派活这个动作本身仍受主对话的审批档位（policy.js）管 —— 这里只管派出去之后。
      // steps 是子任务的真实预算：主循环默认 maxSteps=0（不限），不把它显式传下去，
      // 「40 步预算」就只是记录里的一行字，子任务实际可以一直跑。
      // 0 = 不限步数：不传 stepLimit，由主循环自己的设置决定。
      const rawSteps = Number(task?.steps)
      const steps = Number.isFinite(rawSteps) && rawSteps > 0 ? Math.floor(rawSteps) : 0
      let r = await agentSend(id, text, { onEvent: relay, depth, signal, stepLimit: steps })
      let approvals = 0
      let blocked = null
      while (r?.action === 'need-confirm') {
        if (signal?.aborted) break
        const pend = r.pending || {}
        const autoOk = autoOkFor(task, pend, autoOn)
        if (!autoOk) { blocked = pend; break }
        approvals += 1
        if (approvals > 30) break
        r = await agentApprove(id, { onEvent: relay, signal, stepLimit: steps })
      }
      const state = await readAgentState(id)
      return { r, state, approvals, blocked }
    }
    const runAs = () => withMemberRole(memberRole, run)
    const { r: res, state: st, approvals, blocked } = lane ? await withLane(lane, runAs) : await runAs()
    const used = st.history
      .filter((h) => h.role === 'tool' && h.tool)
      .map((h) => h.tool)
    // 结论取它最后说的那句人话；没说过就退回循环返回值里的 text。
    const said = [...st.history].reverse().find((h) => h.role === 'assistant' && String(h.text ?? '').trim())
    const summary =
      clip(String(said?.text ?? res?.text ?? '').trim(), 4000) || '（子任务跑完了，但没留下结论）'

    // 这段对话要留一份给界面看（用户 m36840：客户端里要能点进去看）。车道会被轮换掉，
    // 不留档就查不到了。只留最后 40 条、每条 600 字：task 记录要进 JSON，留太多会撑大文件。
    const history = (st.history || []).slice(-40).map((m) => ({
      role: m.role,
      tool: m.tool || '',
      ok: m.ok,
      text: clip(String(m.text ?? m.feed ?? ''), 600),
    }))

    const cancelled = Boolean(signal?.aborted) || res?.action === 'aborted'
    const notes = []
    if (approvals) notes.push(`（中间有 ${approvals} 次待确认由程序自动放行：子任务默认自动放行，可在 设置 → Agent 续跑设置 里关掉。）`)
    if (blocked) {
      notes.push(
        `（停下来等你点头：它想「${blocked.label || blocked.tool || '继续下一步'}」，` +
        `这一步 ${blocked.kind || 'write'} 级。子任务默认自动放行已在设置里关掉、或本次派活写了 autoApprove:false，` +
        '所以它没有替你批准。到主对话点「确认」或先改成候选模式再派。）',
      )
    }
    if (cancelled) notes.push('（已停止：收到取消信号，做到哪算哪，已发生的写入不撤回。）')
    return {
      ok: !cancelled && !blocked && res?.action !== 'error',
      cancelled,
      summary: [summary, ...notes].filter(Boolean).join('\n\n'),
      detail: {
        action: res?.action ?? '',
        steps: used.length,
        tools: [...new Set(used)].slice(0, 30),
        depth,
        approvals,
        blocked: blocked || null,
        cancelled,
        history,
      },
    }
  } catch (e) {
    return {
      ok: false,
      summary: `子任务跑挂了：${clip(String(e?.message || e), 400)}`,
      detail: { reason: 'threw', error: String(e?.message || e) },
    }
  } finally {
    // 临时项目一定删：留着的话人的书库里会慢慢攒出一堆「子任务 xxx」的空书。
    // 换人重跑的那本例外 —— 它就是它的工作区，删了下一轮就没地方接着做。
    if (!reuseProject && !lane) {
      try {
        deleteProject(id, { permanent: true })
      } catch (e) {
        console.warn('[isolate] 临时项目没删掉：', id, e?.message || e)
      }
    }
  }
}

/**
 * 子任务停在「等你确认」之后，从原地接着跑。
 *
 * 为什么需要它（2026-12-08 修）：子任务的待确认动作存在**它自己的车道**里
 * （project.agent.lanes['sub-\u003cid\u003e'].pending），而主对话的「确认」按钮走的是
 * 主车道 —— 两个槽位不同，人点了也批不到它。结果那个 pending 永远挂着，
 * 子任务卡在 blocked 上，既不能批准也不能继续，只能取消重派。
 *
 * 这里直接在它的车道上调 agentApprove，把这一步执行掉再往下跑；
 * 再遇到下一个待确认动作就再次停下，形状和第一次跑完全一致。
 */
export async function resumeIsolated(task, { onEvent, signal = null } = {}) {
  const { agentApprove, readAgentState, withLane } = await import('./index.js')
  const projectId = String(task?.parentProject ?? '').trim()
  if (!projectId) {
    return { ok: false, summary: '这条子任务没有所属项目，接不上（可能是老记录）', detail: { reason: 'no-project' } }
  }
  const lane = `sub-${String(task?.id ?? '').trim()}`

  const relay = (e) => {
    try { onEvent?.(e) } catch { /* 转发失败不连坐 */ }
  }
  const autoOn = autoApproveDefault()
  const memberRole = await memberRoleOf(projectId, task)

  const run = async () => {
    const before = await readAgentState(projectId)
    if (!before.pending) {
      return { ok: false, summary: '它现在没有在等确认的动作（可能已经被人处理过）', detail: { reason: 'no-pending' } }
    }
    // 0 = 不限步数：不传 stepLimit，由主循环自己的设置决定。
    const rawSteps = Number(task?.steps)
    const steps = Number.isFinite(rawSteps) && rawSteps > 0 ? Math.floor(rawSteps) : 0
    let approvals = 0
    let blocked = null
    let r = await agentApprove(projectId, { onEvent: relay, signal, stepLimit: steps })
    while (r?.action === 'need-confirm') {
      if (signal?.aborted) break
      const pend = r.pending || {}
      const autoOk = autoOkFor(task, pend, autoOn)
      if (!autoOk) { blocked = pend; break }
      approvals += 1
      if (approvals > 30) break
      r = await agentApprove(projectId, { onEvent: relay, signal, stepLimit: steps })
    }
    return { r, state: await readAgentState(projectId), approvals, blocked }
  }

  try {
    const { r: res, state: st, approvals, blocked } = await withLane(lane, () => withMemberRole(memberRole, run))
    const cancelled = Boolean(signal?.aborted) || res?.action === 'aborted'
    const said = [...(st.history || [])].reverse().find((h) => h.role === 'assistant' && String(h.text ?? '').trim())
    const summary = clip(String(said?.text ?? res?.text ?? '').trim(), 4000) || '（接着跑完了，但没留下结论）'
    const notes = []
    if (blocked) {
      notes.push(`（又停下来等你点头：它想「${blocked.label || blocked.tool || '继续下一步'}」，这一步 ${blocked.kind || 'write'} 级。）`)
    }
    if (cancelled) notes.push('（已停止：收到取消信号，已发生的写入不撤回。）')
    return {
      ok: !cancelled && !blocked && res?.action !== 'error',
      cancelled,
      summary: [summary, ...notes].filter(Boolean).join('\n\n'),
      detail: {
        action: res?.action ?? '',
        tools: [...new Set((st.history || []).filter((h) => h.role === 'tool' && h.tool).map((h) => h.tool))].slice(0, 30),
        approvals,
        blocked: blocked || null,
        cancelled,
        resumed: true,
        // 和首跑同形：详情页读的就是 detail.history，不带的话「接着跑」之后
        // 面板里看到的还是停下来之前那段对话。
        history: (st.history || []).slice(-40).map((m) => ({
          role: m.role,
          tool: m.tool || '',
          ok: m.ok,
          text: clip(String(m.text ?? m.feed ?? ''), 600),
        })),
      },
    }
  } catch (e) {
    return { ok: false, summary: `接着跑挂了：${clip(String(e?.message || e), 400)}`, detail: { reason: 'threw' } }
  }
}

/**
 * 换人重跑的一轮。
 *
 * 跟子任务的差别只在「这一轮要知道自己是第几轮」—— 简报里已经写着前面每一轮的交接，
 * 这一轮的提示词要把轮次说清楚，否则新来的那个（它没有上一轮的上下文）会以为这是第一轮。
 *
 * @param {object} job  ralph bundle 传过来的 { id, round, objective, brief }
 * @returns {Promise<{ok:boolean, error:string, summary:string}>}
 *   ralph 只看 ok / error；summary 顺手带着，将来要在界面上显示轮次结论时用得上
 */
/**
 * 换人重跑的工作区：同一个任务 id 始终用同一本书。
 *
 * 为什么必须复用而不是每轮新建：
 *   换人重跑的语义是「对话清空，工作区不动」。如果每轮都建一本临时书，
 *   上一轮写进 files 的章节、提纲、脚本全都随目录被删了，下一轮只剩简报里
 *   那几行字 —— 那就不叫换人，叫失忆。
 *
 * 为什么按标题找而不是按 id 记：
 *   任务 id 是 `ralph-<时间戳36进制>`，标题里带着它，重启后照样找得回来；
 *   另存一个索引文件反而多一处可能对不上的地方。
 */
export function ensureRalphProject(jobId) {
  const title = `换人重跑 ${jobId}`
  try {
    for (const p of listProjects()) {
      if (String(p?.title ?? '') === title) return p.id
    }
  } catch {
    /* 列表读不出来就当没有，下面新建 */
  }
  const p = createProject({ title, mode: 'novel' })
  return p.id
}

export async function runRalphRound(job, { onEvent } = {}) {
  const objective = String(job?.objective ?? '').trim()
  const brief = String(job?.brief ?? '').trim()
  const round = Number(job?.round) || 1
  const head = `你是第 ${round} 轮接手的。上一轮的人已经把这轮之前的进展写进下面的简报，接着往下做，别重头再来。`
  const ws = ensureRalphProject(String(job?.id ?? 'x'))
  const r = await runIsolated(
    {
      id: `ralph-${String(job?.id ?? 'x')}-${round}`,
      task: `${head}\n\n${brief || `## 目标\n${objective}`}`,
      goal: objective,
      depth: 1,
    },
    { onEvent, reuseProject: ws },
  )
  return { ok: r.ok, error: r.ok ? '' : r.summary, summary: r.summary }
}
