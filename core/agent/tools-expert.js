/**
 * 专家团派活工具（2026-12-19）。
 *
 * 为什么不直接用 dsh_subagent_spawn：子任务能力包默认是关的（"让模型自己决定开子任务，
 * 得人先想清楚"），而专家团的主理人派活是这个功能的核心动作，不能要求用户先去能力页
 * 打开某个包才能用。所以专家团单独带一个工具：只在当前模式选中了「有成员的专家包」时
 * 才出现在工具表里，逻辑直接复用 core/agent/isolate.js 的 runIsolated（同一项目、
 * 独立车道、成员角色提示、结论回传）—— 不新造第二套子任务系统。
 *
 * kind: 'gen' —— 派活会驱动成员写数据甚至出图出片（可能花钱），按审批档位先停一次；
 * 成员内部的待确认动作是否自动放行，看 isolate.js 的规则（子任务默认自动放行设置）。
 */
const ok = (summary, extra = {}) => ({ ok: true, summary, ...extra })
const bad = (summary, extra = {}) => ({ ok: false, summary, ...extra })

const clip = (s, n) => {
  const t = String(s ?? '').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/**
 * 把成员车道的一条原始事件翻成主对话能安全展示的「进度」载荷（2026-12-20）。
 *
 * 为什么不能 `...(e)` 原样铺上去（用户报障的根子）：
 *   onEvent 转给 ctx.onProgress，execTool 再把它当主对话的 agent:event 发给界面。
 *   成员的 e 里带着自己的 type —— `reply` / `aborted` / `need-confirm` 一旦铺到顶层，
 *   界面会当成**主对话**的事件处理：收到 reply 就把 agentBusy 清成 false（可那一轮其实
 *   还在跑），之后的输入不再走排队、直接发主进程 → 被「正在做上一步」挡回并弹红字。
 * 所以这里顶层 type 固定 'progress'，成员原始类型只放在 memberEvent 里留作排障。
 */
export function memberProgressPayload(member, memberName, steps, e) {
  const ev = e && typeof e === 'object' ? e : {}
  const kind = String(ev.type || 'progress')
  const flat = (s, n = 120) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)
  let line = ''
  if (kind === 'tool-pick') line = `动手 ${flat(ev.label || ev.tool, 40)}`
  else if (kind === 'tool-done') line = `${ev.ok === false ? '没成' : '做成'} ${flat(ev.label || ev.tool, 40)}`
  else if (kind === 'thinking') line = '正在想下一步'
  else if (kind === 'reply') line = `它说：${flat(ev.text, 120)}`
  else if (kind === 'need-confirm') line = `想动 ${flat(ev.pending?.label || ev.pending?.tool, 40)}，等你点头`
  else if (kind === 'error') line = `出错：${flat(ev.message || ev.text, 120)}`
  else if (kind === 'aborted') line = '已暂停'
  else line = flat(ev.text || ev.message || ev.progressText || ev.stageText, 120)
  return {
    type: 'progress', // 顶层永远是 progress：成员的 reply/aborted 绝不能冒充主对话事件
    stage: 'member',
    member: String(member || ''),
    memberName: String(memberName || ''),
    steps: Number(steps) || 0,
    memberEvent: kind,
    text: line ? `成员「${memberName}」${line}` : `成员「${memberName}」第 ${steps} 步`,
    at: Date.now(),
  }
}

export const EXPERT_TOOLS = [
  {
    name: 'expert_team_dispatch',
    kind: 'gen',
    label: '派活给专家团成员',
    desc:
      '把一件活派给专家团里的某位成员：它在独立对话车道里以该成员的角色 SOP 执行，做完把结论回传给你（看不到你现在的对话，task 要写完整）。' +
      '要多人同时干，用 tasks 一次传最多 3 个任务（并发执行，全部完成后一起把结论交回）。' +
      '只在选中了专家团时可用；member 用成员名册里的 id（如 art-director）。',
    params: {
      member: '单个派活：成员 id（见系统提示【专家团成员名册】里的反引号 id）',
      task: '单个派活：把任务、背景、输入和要求的交付物写清楚，能独立看懂',
      goal: '可选。什么算做完，一句话',
      tasks: '批量并发派活（推荐一次 3 个）：[{member, task, goal}]，最多 3 个，3 条独立车道同时开跑，全部跑完一次性交回结论；跑完这一批再派下一批',
    },
    run: async (ctx, a) => {
      // 2026-12-26 实测：主对话每步只能调一个工具，而这个 run 会 await 成员整轮跑完 —— 一次只够派 1 条车道，
      // 「最多 3 条子车道并行」永远做不到，19 段任务被一条一条串着等死（更别说一条卡住整轮都卡住）。
      // tasks 批量模式：一次调用里最多 3 个成员同时开跑（各自独立车道），全跑完再一起把结论交回主理人。
      const tasks = Array.isArray(a?.tasks) ? a.tasks : null
      if (tasks) {
        if (!tasks.length) return bad('tasks 是空的：把要并行派的 3 个任务放进来（每项含 member/task/goal）')
        if (tasks.length > 3) return bad('一次最多并行 3 个任务：先派 3 个，这一批跑完再派下一批')
        for (const [i, it] of tasks.entries()) {
          if (!String(it?.member ?? '').trim()) return bad(`tasks[${i}] 缺 member：填成员名册里的 id`)
          if (!String(it?.task ?? '').trim()) return bad(`tasks[${i}] 缺 task：它看不到你的对话，要写完整`)
        }
        // 直接复用单任务逻辑（EXPERT_TOOLS 在模块求值后已就绪）：3 个 runIsolated 车道并发跑。
        // 单任务超时：Promise.all 只要一条车道挂死整批就永远不返回，主对话也就永远派不了下一批。
        // 默认每任务 50 分钟（可用 WL_TEAM_TASK_TIMEOUT_MS 或 tasks[i].timeoutMs 覆盖），到点中止该车道、
        // 标记未完成，其余两条与后续批次照常推进。
        // 2026-12-26 14:46 实测：25 分钟太短——25 章一段（5 批、每批读 5 章正文）实际要 35~45 分钟，
        // 三条车道全被 25 分钟闸门中止，主对话误以为「用户暂停」，整条流水线停摆。改 50 分钟。
        const DEFAULT_TASK_TIMEOUT = Number(process.env.WL_TEAM_TASK_TIMEOUT_MS || 50 * 60 * 1000)
        const runWithTimeout = async (it) => {
          const ac = new AbortController()
          const ms = Number(it?.timeoutMs) > 0 ? Number(it.timeoutMs) : DEFAULT_TASK_TIMEOUT
          const parent = ctx?.signal || null
          const forward = () => { try { ac.abort() } catch { /* ignore */ } }
          if (parent) {
            if (parent.aborted) forward()
            else parent.addEventListener?.('abort', forward, { once: true })
          }
          let timedOut = false
          const timer = setTimeout(() => { timedOut = true; forward() }, ms)
          try {
            const res = await EXPERT_TOOLS[0].run({ ...ctx, signal: ac.signal }, it)
            // 超时中止 ≠ 用户暂停：文案必须分清，否则主对话会照「等用户说继续」停住。
            if (timedOut && res && typeof res === 'object') {
              return {
                ...res,
                ok: false,
                timedOut: true,
                state: 'blocked',
                summary: `本任务到达单任务时限（${Math.round(ms / 60000)} 分钟）被系统自动中止，不是用户暂停；该段未完成，可稍后重派这一段，其余段不受影响。已写入的文档与关系边都保留。`,
              }
            }
            return res
          } catch (e) {
            return {
              ok: false, member: it.member, memberName: it.member, state: 'blocked', steps: 0,
              summary: `派活失败：${String(e?.message || e).slice(0, 200)}`,
            }
          } finally {
            clearTimeout(timer)
            parent?.removeEventListener?.('abort', forward)
          }
        }
        const results = await Promise.all(tasks.map((it) => runWithTimeout(it)))
        const okCount = results.filter((r) => r.ok).length
        const lines = results.map((r) => {
          const who = `${r.memberName || r.member || '成员'}（${r.member || ''}）`
          const bodyText = String(r.summary || '').replace(/^成员「[^」]*」（[^）]*）交回结论：\n?/, '')
          return `【${who}】${r.ok ? '完成' : '未完成'}（${r.steps ?? 0} 步）\n${clip(bodyText, 1200)}`
        })
        const brief = `并行派活 ${tasks.length} 个，完成 ${okCount} 个：\n\n${lines.join('\n\n')}`
        return (okCount ? ok : bad)(brief, {
          batch: true,
          total: tasks.length,
          okCount,
          results: results.map((r) => ({ member: r.member, memberName: r.memberName, state: r.state, steps: r.steps })),
        })
      }
      const memberId = String(a?.member ?? '').trim()
      const task = clip(String(a?.task ?? '').trim(), 6000)
      const goal = clip(String(a?.goal ?? '').trim(), 500)
      if (!memberId) return bad('要给 member：成员 id（见【专家团成员名册】，例如 art-director）')
      if (!task) return bad('要给 task：要成员做什么？它看不到你现在的对话，得写完整')
      // 防套娃/死循环：派活只能在主对话（depth 0、非成员车道）里发起。
      if (Number(ctx?.depth ?? 0) > 0) return bad('派活只能在主对话里发起：成员车道/子任务里不能再派活，请把结论交回主理人')
      try {
        const { currentMemberRole } = await import('../experts/runtime.js')
        if (currentMemberRole()) return bad('成员不能再派活，请把结论交回主理人')
      } catch { /* 拿不到就当不是成员 */ }
      try {
        const { activeExpertPackage, activeExpertId } = await import('../experts/index.js')
        const { findMember } = await import('../experts/runtime.js')
        const p = await import('../store.js').then((m) => m.readProject(ctx?.projectId)).catch(() => null)
        const mode = p?.mode === 'novel' ? 'novel' : 'drama'
        const pkg = activeExpertPackage(mode)
        if (!pkg) return bad('当前模式没有选中专家包，派不了活；请先在设置 → 专家包 里选用一个专家团')
        const member = findMember(pkg, memberId)
        if (!member) {
          return bad(
            `这个专家团里没有成员「${memberId}」。可用成员：${pkg.members.map((m) => `${m.id}（${m.profession || m.displayName || m.name}）`).join('、')}`,
          )
        }
        const { runIsolated } = await import('./isolate.js')
        const id = `sub-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
        const laneKey = `sub-${id}`
        const name = member.profession || member.displayName || member.name
        // 派活记录（「专家团队」面板 / 成员界面靠它显示谁在干什么）
        let runs = null
        try {
          runs = await import('../experts/runs.js')
          runs.startRun(ctx?.projectId, { id, member: member.id, memberName: name, task, goal, laneKey })
        } catch { runs = null }
        // 取消信号接通（2026-12-23）：
        //   ① 右下角「暂停」掐主对话的 ctx.signal → 这里联动掐成员车道；
        //   ② 专家团队卡上直接点这位成员的「暂停」→ runs.abortRun 掐这条成员车道。
        // 之前没传 signal，成员一跑起来就完全停不下来，主循环只能干等它把 944 章写完。
        const memberSignal = runs?.bindRun?.(ctx?.projectId, id, ctx?.signal || null) || ctx?.signal || null
        let steps = 0
        let res = null
        try {
          res = await runIsolated(
            {
              id,
              task,
              goal,
              member: member.id,
              expertId: activeExpertId(mode),
              parentProject: String(ctx?.projectId || ''),
              depth: Number(ctx?.depth ?? 0) + 1,
              steps: 0,
              autoApprove: undefined, // 走 isolate 的默认规则（子任务默认自动放行设置）
              state: 'running',
              createdAt: new Date().toISOString(),
            },
            {
              onEvent: (e) => {
                steps += 1
                // 只转「进度」形状：成员的原始 type（reply/aborted/…）不能铺到顶层，
                // 否则会冒充主对话事件把界面的 agentBusy 清掉（见 memberProgressPayload 注释）。
                try { ctx?.onProgress?.(memberProgressPayload(member.id, name, steps, e)) } catch { /* 进度转发失败不连坐 */ }
                try { runs?.progressRun(ctx?.projectId, id, { steps, last: e?.label || e?.text || e?.type || '' }) } catch { /* 进度写盘失败不连坐 */ }
              },
              depth: Number(ctx?.depth ?? 0) + 1,
              signal: memberSignal,
            },
          )
        } catch (e) {
          try { runs?.endRun(ctx?.projectId, id, { state: 'blocked', summary: String(e?.message || e), steps }) } catch { /* 尽力 */ }
          throw e
        }
        try {
          runs?.endRun(ctx?.projectId, id, {
            state: res?.cancelled ? 'blocked' : res?.ok ? 'done' : 'blocked',
            summary: res?.cancelled ? '已暂停（用户点了暂停，做到哪算哪）' : res?.summary || '',
            steps: res?.detail?.steps ?? steps,
          })
        } catch { /* 记录失败不影响结论回传 */ }
        const verdict = res?.ok ? ok : bad
        if (res?.cancelled) {
          return bad(
            `成员「${name}」（${member.id}）这一轮被你暂停了（做到哪算哪，已发生的写入不撤回）。` +
            '先别自动重派，等用户说继续再往下做。',
            { member: member.id, memberName: name, state: 'paused', cancelled: true, steps: res?.detail?.steps ?? steps },
          )
        }
        return verdict(
          `成员「${name}」（${member.id}）交回结论：\n${clip(res?.summary || '（没有结论）', 4000)}`,
          {
            member: member.id,
            memberName: name,
            state: res?.ok ? 'done' : 'blocked',
            steps: res?.detail?.steps ?? steps,
            tools: res?.detail?.tools ?? [],
            approvals: res?.detail?.approvals ?? 0,
            blocked: res?.detail?.blocked || null,
            // 2026-12-26：原来把成员最后 12 条历史连正文原文一起回传主对话，一条几千字就够撑爆主上下文；
            // 这里只留 4 条短摘要（排障够用，结论靠上面的 summary）。
            history: (res?.detail?.history || []).slice(-4).map((m) => ({
              role: m?.role || '', tool: m?.tool || '', text: String(m?.text || m?.feed || '').replace(/\s+/g, ' ').slice(0, 160),
            })),
          },
        )
      } catch (e) {
        return bad(`派活失败：${String(e?.message || e).slice(0, 300)}`)
      }
    },
  },
]
