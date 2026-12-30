/**
 * Agent 侧栏的能力卡：目标 / 换人重跑 / 子任务树 / 清单 / 下一步建议 / token 徽标。
 *
 * 为什么又开一个文件：
 *   跟 capability-ui.js 同一个理由 —— 短剧（app.js）与小说（novel-mode.js）两个壳
 *   各自带一套 el/toast/api，互不 import。这一块逻辑写两遍必然改一边忘一边，
 *   所以只写一份，壳把 el / toast / api / 容器 / 取项目的函数传进来。
 *
 * 这一块跟「设置 → 能力」页的分工：
 *   设置页 = 13 个包的开与关（低频，人主动去）。
 *   这里   = 开着的那些包现在在干什么（高频，Agent 每跑一步就变）。
 *   所以这里一个开关都不放，只显示状态；要关某个包请去设置页。
 *
 * 一条硬规则：能力包没开就不画卡，不画空壳。
 *   画一张「目标：未设置」的卡在用户没开目标能力时是噪音，还会让他以为
 *   自己开了什么。宁可整块空着。
 */

/** 状态词 → 中文。表里没有的原样显示（后端加了新状态也不至于显示成 undefined）。 */
const STATE_TAG = {
  idle: '未设',
  active: '进行中',
  paused: '已暂停',
  done: '已完成',
  blocked: '卡住了',
  queued: '排队中',
  running: '在跑',
  stale: '已中断',
  failed: '失败',
  ok: '完成',
}

/**
 * 挂到某个容器上。返回 { refresh, dispose }。
 *
 * @param {object} ctx
 * @param {object} ctx.api        window.manju
 * @param {Function} ctx.el       (tag, cls, text) => HTMLElement
 * @param {Function} ctx.toast    (text, kind) => void
 * @param {Element|string} ctx.root  容器（元素或选择器）
 * @param {Function} [ctx.project] () => 当前项目对象（下一步建议要读它，不是只要 id）
 * @param {Function} [ctx.projectId] () => 当前项目 id（清单按项目存）
 * @param {Function} [ctx.fillInput] (text) => void 把建议填进输入框；不给就写 #input
 */
export function mountCapSide(ctx) {
  const { api, el, toast } = ctx
  const box = typeof ctx.root === 'string' ? document.querySelector(ctx.root) : ctx.root
  if (!box || !api?.capCall) return { refresh() {}, dispose() {} }

  /** 现在开着的能力 id 集合。每轮 refresh 重读 —— 用户在设置页关掉后这里要立刻少一张卡。 */
  let on = new Set()
  let dead = false
  /** token 卡的明细是否展开（点一下切换）。 */
  let tokOpen = false
  /** 专家团队卡是否展开（点标题切换；默认收起）。 */
  let teamOpen = false
  /** 清单卡「已完成」是否摊开（默认收起，点一下展开）。 */
  let doneOpen = false
  /** 上一次画清单时的内容指纹：清单变了就自动收起「已完成」，别让旧任务摊在那里。 */
  let doneSig = ''
  let timer = null

  const pid = () => (ctx.projectId ? String(ctx.projectId() || '') : '')
  const pobj = () => (ctx.project ? ctx.project() : null)

  /**
   * 调一个能力包的 api。
   * 包没开就直接返回 null —— 主进程那边 callApi 会抛「能力包没开」，
   * 每 4 秒刷一次就每 4 秒抛一次，日志会被刷满。
   */
  async function call(id, method, ...args) {
    if (!on.has(id)) return null
    const r = await api.capCall(id, method, ...args).catch(() => null)
    return r?.ok ? r.data : null
  }

  const tag = (s) => STATE_TAG[s] ?? String(s ?? '')

  // ────────────────────────────────────────────────── 各类卡
  /**
   * 目标卡：`目标 · 改 / 暂停 / 完成 / 清` + 完成标准 + 轮次状态。
   *
   * 2026-12-09（用户 m41470「它没做完就停，能不能像 DSH 一样能建目标」）：
   * 目标原来只有模型自己能建（dsh_goal_create），界面上只能看不能动 ——
   * 人想说「我要的是把这本书整理完」都没地方说。这里补成真能操作：
   *   定/改 → setObjective（会把状态拨回 active、清轮数）
   *   暂停/继续 → togglePause
   *   完成 → markDone
   *   清 → clearGoal（当作没设过，和「完成」是两回事）
   */
  function goalCard(g) {
    const card = el('div', 'cap-side-card cap-side-goal')
    const head = el('div', 'cap-side-head')
    head.appendChild(el('span', 'cap-side-k', '目标'))
    const acts = el('div', 'cap-side-acts')
    const st = String(g.state || 'idle')
    const cur = pid()

    const edit = el('button', 'cap-side-act', g.objective ? '改' : '定一个')
    edit.type = 'button'
    edit.onclick = async () => {
      const ask = ctx.askText
      if (!ask) {
        toast('这个界面没有输入框，去「设置 → 能力」里改', 'warn')
        return
      }
      const text = await ask({
        title: g.objective ? '改目标的完成标准' : '给 Agent 定一个目标',
        desc: '写成「什么算做完」，比如「把前 20 章拆完并写出分集大纲」；它会一直做到完成或你说停。',
        value: String(g.objective || ''),
        placeholder: '什么算做完？',
      })
      if (!text) return
      const r = await call('goal', 'setObjective', String(text)).catch((e) => ({
        ok: false,
        error: String(e?.message || e),
      }))
      if (r && r.ok === false) toast(r.error || '没改成', 'warn')
      else toast('目标已设定', 'ok')
      // 新建的目标归到当前这本，否则换书就看不到它了
      if (cur) await call('goal', 'adopt', cur).catch(() => null)
      refresh()
    }
    acts.appendChild(edit)

    if (g.objective) {
      // 老目标没记 projectId：给一个「归到这本」，不然它在书架视图里飘着
      if (cur && !String(g.projectId || '')) {
        const adopt = el('button', 'cap-side-act', '归到这本')
        adopt.type = 'button'
        adopt.onclick = async () => {
          const r = await call('goal', 'adopt', cur).catch(() => null)
          toast(r?.summary || '归到这本了', 'ok')
          refresh()
        }
        acts.appendChild(adopt)
      }
      const pause = el('button', 'cap-side-act', st === 'active' ? '暂停' : '继续')
      pause.type = 'button'
      pause.onclick = async () => {
        const r = await call('goal', 'togglePause').catch(() => null)
        toast(r?.summary || '改好了', 'ok')
        refresh()
      }
      acts.appendChild(pause)
      if (st !== 'done') {
        const done = el('button', 'cap-side-act ok', '完成')
        done.type = 'button'
        done.onclick = async () => {
          const r = await call('goal', 'markDone').catch(() => null)
          toast(r?.summary || '标记完成', 'ok')
          refresh()
        }
        acts.appendChild(done)
      }
      const clr = el('button', 'cap-side-act', '清')
      clr.type = 'button'
      clr.title = '清掉这个目标（当作没设过；已经写进书里的内容不动）'
      clr.onclick = async () => {
        const ask = ctx.askConfirm
        const yes = ask
          ? await ask({ title: '清掉这个目标？', desc: '清掉之后它不会再按这个目标往下跑；已经写进书里的内容不动。', okText: '清掉', danger: true })
          : true
        if (!yes) return
        await call('goal', 'clearGoal').catch(() => null)
        refresh()
      }
      acts.appendChild(clr)
    }
    head.appendChild(acts)
    card.appendChild(head)

    const main = el(
      'span',
      'cap-side-v',
      String(g.objective || '还没定目标 —— 点右上「定一个」，它就照着做到底'),
    )
    main.title = String(g.objective || '')
    card.appendChild(main)
    if (g.objective) {
      // 轮数上限已经不设了（用户 m36879）。maxRounds=0 时只报已跑轮数。
      const maxRounds = Number(g.maxRounds || 0)
      const rounds = Number(g.rounds || 0)
      const progress =
        maxRounds > 0
          ? `第 ${rounds}/${maxRounds} 轮 · 还剩 ${Math.max(0, maxRounds - rounds)}`
          : `已跑 ${rounds} 轮`
      const meta = el(
        'span',
        `cap-side-meta${st === 'blocked' ? ' bad' : st === 'done' ? ' ok' : ''}`,
        `${tag(st)} · ${progress}`,
      )
      if (g.note) meta.title = String(g.note)
      card.appendChild(meta)
    }
    return card
  }

  /** 换人重跑：只在真跑过的时候出现（idle 时画一行「没跑过」没意义）。 */
  function ralphCard(s) {
    if (!s || s.state === 'idle' || !s.id) return null
    const card = el('div', 'cap-side-card')
    card.appendChild(el('span', 'cap-side-k', '换人重跑'))
    card.appendChild(el('span', 'cap-side-v', `第 ${Number(s.round || 0)}/${Number(s.maxRounds || 0)} 轮`))
    const meta = el(
      'span',
      `cap-side-meta${s.state === 'failed' ? ' bad' : s.state === 'done' ? ' ok' : ''}`,
      tag(s.state),
    )
    if (s.lastError) meta.title = String(s.lastError)
    card.appendChild(meta)
    return card
  }

  /** 子任务树：按 depth 缩进；排队和跑着的排前面，结束的只留最近两条。 */
  function subCard(list) {
    const arr = Array.isArray(list) ? list : []
    if (!arr.length) return null
    // 已中断（幽灵 running）也要留在上面：它占着「进行中」的位置，但写的是已中断。
    // 早先把它丢进 done 堆里，按 doneAt 排序又没有时间，直接被截掉看不见。
    const live = arr.filter((t) => t.state === 'queued' || t.state === 'running' || t.state === 'stale')
    const done = arr
      .filter((t) => t.state !== 'queued' && t.state !== 'running' && t.state !== 'stale')
      .sort((a, b) => String(b.doneAt || '').localeCompare(String(a.doneAt || '')))
      .slice(0, 2)
    const show = [...live, ...done]
    if (!show.length) return null
    const card = el('div', 'cap-side-card cap-side-sub')
    card.appendChild(el('span', 'cap-side-k', '子任务'))
    const ul = el('div', 'cap-side-list')
    for (const t of show) {
      const row = el('div', 'cap-side-subrow')
      row.style.paddingLeft = `${Math.max(0, Number(t.depth || 1) - 1) * 10}px`
      row.appendChild(el('span', `cap-side-dot ${t.state || ''}`, '●'))
      const name = el('span', 'cap-side-v', String(t.task || t.id || ''))
      name.title = String(t.summary || t.error || t.task || '')
      row.appendChild(name)
      row.appendChild(el('span', 'cap-side-meta', tag(t.state)))
      ul.appendChild(row)
    }
    card.appendChild(ul)
    return card
  }

  /** 清单：只列没做完的（最多三条），已完成折成一行可点开；点方框翻状态。 */
  function todoCard(list) {
    // null = 读不到（包没开 / 没开项目）→ 不画空壳（用户 2026-12-06：没有的东西别画成「空的」）
    if (!Array.isArray(list)) return null
    const arr = list
    // 清单内容变了（换了任务、agent 重列、人点了完成）就自动收起「已完成」。
    // 不这么做的话，doneOpen 是模块级变量，上一份清单摊开的状态会一直带下去。
    const sig = arr.map((t) => `${t.id}:${t.state}`).join('|')
    if (sig !== doneSig) {
      doneSig = sig
      doneOpen = false
    }
    const card = el('div', 'cap-side-card cap-side-todo')
    const head = el('div', 'cap-side-head')
    head.appendChild(el('span', 'cap-side-k', '清单'))
    const acts = el('div', 'cap-side-acts')
    const add = el('button', 'cap-side-act', '加一条')
    add.type = 'button'
    add.onclick = async () => {
      const pid0 = pid()
      if (!pid0) return toast('先打开一本书', 'warn')
      const ask = ctx.askText
      if (!ask) return toast('这个界面没有输入框，让 Agent 自己写清单', 'warn')
      const t = await ask({ title: '加一条任务', desc: '一行一件事；做完点这一行前面的方框。', placeholder: '要做什么？' })
      if (!t) return
      await call('tool-todo', 'add', pid0, String(t))
      refresh()
    }
    acts.appendChild(add)
    head.appendChild(acts)
    card.appendChild(head)

    const live = arr.filter((t) => t.state !== 'done')
    const done = arr.filter((t) => t.state === 'done')
    if (!arr.length) {
      card.appendChild(el('span', 'cap-side-meta', '清单是空的 —— 点「加一条」，或者让它自己列'))
      return card
    }
    const ul = el('div', 'cap-side-list')
    const rows = doneOpen && done.length ? arr : live.slice(0, 3)
    for (const t of rows) {
      // 用 div 不用 button：里面还有文案节点，读屏和复制文本时更像清单而不是按钮
      const row = el('div', `cap-side-todorow${t.state === 'done' ? ' done' : ''}`)
      row.title = '点一下：待做 ↔ 做完'
      row.appendChild(el('span', 'cap-side-box', t.state === 'done' ? '☑' : t.state === 'doing' ? '◐' : '☐'))
      row.appendChild(el('span', 'cap-side-v', String(t.text || '')))
      row.onclick = async () => {
        const pid0 = pid()
        if (!pid0) return
        await call('tool-todo', 'toggle', pid0, t.id)
        refresh()
      }
      ul.appendChild(row)
    }
    card.appendChild(ul)
    if (live.length > 3 && !doneOpen) card.appendChild(el('span', 'cap-side-more', `还有 ${live.length - 3} 条`))
    if (done.length) {
      const t = el('button', 'cap-side-more cap-side-donebtn', doneOpen ? `收起已完成的 ${done.length} 条` : `已完成 ${done.length} 条`)
      t.type = 'button'
      t.onclick = () => { doneOpen = !doneOpen; refresh() }
      card.appendChild(t)
    }
    return card
  }

  /** 下一步建议：最多三条，点一下就填进输入框（不自动发，发不发是人的事）。 */
  function recCard(r) {
    const all = Array.isArray(r?.all) ? r.all : []
    if (!all.length) return null
    const card = el('div', 'cap-side-card cap-side-rec')
    card.appendChild(el('span', 'cap-side-k', '下一步'))
    for (const it of all.slice(0, 3)) {
      const row = el('button', 'cap-side-recrow')
      row.type = 'button'
      row.appendChild(el('span', 'cap-side-recw', String(it.what || '')))
      const why = el('span', 'cap-side-why', String(it.why || ''))
      why.title = String(it.why || '')
      row.appendChild(why)
      row.onclick = () => {
        const text = String(it.what || '').trim()
        if (!text) return
        if (ctx.fillInput) ctx.fillInput(text)
        else {
          const inp = document.querySelector('#input')
          if (inp) {
            inp.value = text
            inp.focus()
          }
        }
        toast('已填进输入框，回车才发', 'info')
      }
      card.appendChild(row)
    }
    return card
  }

  /** token 徽标：一行小字，点开看分项。 */
  function tokCard(badge, snap) {
    if (!badge || badge === '未用量') return null
    const card = el('div', 'cap-side-card cap-side-tok')
    card.style.cursor = 'pointer'
    card.appendChild(el('span', 'cap-side-k', '用量'))
    card.appendChild(el('span', 'cap-side-v', String(badge)))
    if (tokOpen && snap) {
      const parts = []
      if (snap.prompt) parts.push(`入 ${snap.prompt}`)
      if (snap.completion) parts.push(`出 ${snap.completion}`)
      if (snap.calls) parts.push(`${snap.calls} 次`)
      if (snap.estimated) parts.push('含估算')
      card.appendChild(el('span', 'cap-side-meta', parts.join(' · ') || '—'))
    }
    card.onclick = () => {
      tokOpen = !tokOpen
      refresh()
    }
    return card
  }

  const TEAM_TAG = { idle: '待命', running: '在干活', done: '做完', blocked: '卡住了', stale: '已中断' }

  /**
   * 专家团队（2026-12-19）：选中的是「专家团」时，在用量卡下面画一张可折叠的卡。
   * 点标题展开/合上成员名单；点某位成员 → ctx.openExpertMember(id) 进他的界面（看他在干什么）。
   * 单人专家包 / 没选专家包 → 不画（team.active 为空）。
   */
  function teamCard(team) {
    if (!team || !team.active || !Array.isArray(team.members) || !team.members.length) return null
    const card = el('div', 'cap-side-card cap-side-team')
    const head = el('div', 'cap-side-head cap-side-team-head')
    head.setAttribute('role', 'button')
    head.setAttribute('aria-expanded', teamOpen ? 'true' : 'false')
    head.title = teamOpen ? '点一下收起专家名单' : '点一下展开专家名单'
    head.appendChild(el('span', 'cap-side-caret', teamOpen ? '▾' : '▸'))
    head.appendChild(el('span', 'cap-side-k', '专家团队'))
    head.appendChild(el('span', 'cap-side-team-name', String(team.active.name || team.active.id || '')))
    const busyN = team.members.filter((m) => m.status === 'running').length
    head.appendChild(el('span', 'cap-side-meta', busyN ? `${busyN} 人在干活` : `${team.members.length} 人`))
    head.onclick = () => { teamOpen = !teamOpen; refresh() }
    card.appendChild(head)
    if (!teamOpen) return card
    const ul = el('div', 'cap-side-list cap-side-team-list')
    for (const m of team.members) {
      const st = String(m.status || 'idle')
      const wrap = el('div', 'cap-side-teamrow-wrap')
      const row = el('button', `cap-side-teamrow ${st}`)
      row.type = 'button'
      row.appendChild(el('span', `cap-side-dot ${st}`, '●'))
      row.appendChild(el('span', 'cap-side-team-who', String(m.name || m.id || '')))
      if (m.profession) row.appendChild(el('span', 'cap-side-team-prof', String(m.profession)))
      row.appendChild(el('span', `cap-side-meta team-${st}`, TEAM_TAG[st] || st))
      const tip = [m.task, m.lastActivity, m.summary].filter(Boolean).join('\n')
      row.title = tip || (m.profession || m.id)
      row.onclick = (e) => {
        e.stopPropagation()
        if (typeof ctx.openExpertMember === 'function') ctx.openExpertMember(String(m.id))
      }
      wrap.appendChild(row)
      // 在干活的成员直接给「暂停」：不用先退出去点右下角，也不用等它把 944 章跑完（2026-12-23）
      if (st === 'running' && typeof api.expertAbort === 'function') {
        const stop = el('button', 'cap-side-team-stop', '暂停')
        stop.type = 'button'
        stop.title = `暂停成员「${m.name || m.id}」这一轮（做到哪算哪，已写入的不撤回）`
        stop.onclick = async (e) => {
          e.stopPropagation()
          stop.disabled = true
          try {
            await api.expertAbort(pid(), String(m.id))
            toast(`已暂停「${m.name || m.id}」`, 'ok')
          } catch (err) {
            toast(String(err?.message || err), 'warn')
            stop.disabled = false
          }
          refresh()
        }
        wrap.appendChild(stop)
      }
      ul.appendChild(wrap)
    }
    card.appendChild(ul)
    return card
  }

  // ────────────────────────────────────────────────── 组装
  /**
   * refreshProject 一次会连着调很多次（改一个字、出完一张图都会走一遍），
   * 每次都发七次 IPC 是浪费。跑着的时候再被叫就记一个 again，跑完补一次。
   */
  let busy = false
  let again = false

  async function refresh() {
    if (dead) return
    if (busy) {
      again = true
      return
    }
    busy = true
    try {
      await doRefresh()
    } finally {
      busy = false
      if (again) {
        again = false
        refresh()
      }
    }
  }

  async function doRefresh() {
    const l = await api.capList().catch(() => null)
    if (l?.ok) {
      on = new Set(
        (l.data?.bundles || []).filter((b) => b.enabled && !b.removed).map((b) => b.id),
      )
    } else if (!on.size) {
      // 清单都读不到就别白调六次；等下一轮
      return
    }

    const cur = pid()
    let [g, rl, sub, td, rec, badge, teamRaw] = await Promise.all([
      call('goal', 'current')
        .then(async (v) => {
          if (v && v.objective && cur && !String(v.projectId || '')) {
            await call('goal', 'adopt', cur).catch(() => null)
            v.projectId = cur
          }
          return v
        })
        .catch(() => null),
      call('ralph', 'status').catch(() => null),
      call('subagent', 'list').catch(() => null),
      cur ? call('tool-todo', 'read', cur).catch(() => null) : null,
      pobj() ? call('recommendations', 'analyse', pobj()).catch(() => null) : null,
      // 用量只算这一本：不传 id 就是全库总量，新项目会显示别的书花掉的数
      call('token-meter', 'badge', cur).catch(() => null),
      // 专家团状态不走能力包：选中的是专家团就查（不属于「能力开关」管的东西）
      cur && typeof api.expertTeam === 'function'
        ? Promise.resolve(api.expertTeam(cur)).catch(() => null)
        : Promise.resolve(null),
    ])
    const team = teamRaw && typeof teamRaw === 'object' && 'ok' in teamRaw && 'data' in teamRaw
      ? (teamRaw.ok ? teamRaw.data : null)
      : teamRaw

    // 全部做完了就把清单收走：旧任务不会一直挂在侧栏上，换任务时也不会
    // 留一串「☑」占地方。只清 done，不动还没做的。
    if (cur && Array.isArray(td) && td.length && td.every((t) => t.state === 'done')) {
      const cleared = await call('tool-todo', 'clearDone', cur).catch(() => null)
      td = Array.isArray(cleared?.todo) ? cleared.todo : []
      doneOpen = false
    }

    const nodes = []
    /**
     * 只画「本项目自己的」东西（2026-12-06 用户 m32585：新开的项目里凭空出现
     * 「把前 20 章拆完」和一个早就跑完的子任务，明明什么都没做）。
     *
     * 目标 / 子任务本来是全局状态，界面却挂在每个项目的侧栏上 —— 所以这里按
     * projectId 过滤：本项目的照旧显示；没记 projectId 的老数据算「不归属」，
     * 开项目时不画，只留还在跑的（那是当前真的在干的活）。
     */
    // 2026-12-09（m41470）：没设过目标也画一张空卡 —— DSH 的目标是「能在界面上建」的，
    // 只有模型自己能建的话，人想问「目标呢」就没地方点。
    // 有 projectId 且不是这本 → 不画（新书里别出现上一本的目标）；
    // 没 projectId 的老目标照样画，卡上给一个「归到这本」。
    // 空卡永远画（要能「定一个」）；有目标时只认这本的 —— 上面刚把没归属的老目标认领了。
    const goalMine = Boolean(g) && (!g.objective || !cur || String(g.projectId || '') === cur)
    if (goalMine) nodes.push(goalCard(g))
    const rc = ralphCard(rl)
    // 换人重跑同样是全局状态：开项目时只认本项目的那一次
    if (rc && (!cur || String(rl?.projectId || '') === cur)) nodes.push(rc)
    const mineSub = Array.isArray(sub)
      ? sub.filter((t) => {
          if (!cur) return true
          if (t.projectId) return String(t.projectId) === cur
          return t.state === 'running' || t.state === 'queued'
        })
      : sub
    const sc = subCard(mineSub)
    if (sc) nodes.push(sc)
    const tc = todoCard(td)
    if (tc) nodes.push(tc)
    const rcc = recCard(rec)
    if (rcc) nodes.push(rcc)
    let snap = null
    if (badge && badge !== '未用量' && tokOpen) snap = await call('token-meter', 'snapshot').catch(() => null)
    const tkc = tokCard(badge, snap)
    if (tkc) nodes.push(tkc)
    const etc = teamCard(team)
    if (etc) nodes.push(etc)

    if (dead) return
    box.innerHTML = ''
    // 一张卡都没有时整块收起来 —— 留一条空边距会让人以为加载失败
    box.hidden = nodes.length === 0
    for (const n of nodes) if (n) box.appendChild(n)
  }

  /**
   * 定时刷。为什么不靠事件：子任务状态是子进程写 json 文件，主进程没有「它变了」
   * 这个事件；4 秒一次的开销是六次本地 JSON 读，比让用户盯着「排队中」强。
   * 页面不可见时跳过（切到别的标签页还在读盘没意义）。
   */
  function start() {
    stop()
    timer = setInterval(() => {
      if (document.hidden) return
      refresh()
    }, 4000)
    // Node 里（单测）定时器会吊住进程；浏览器返回的是数字，?. 之后是 undefined，不影响
    timer?.unref?.()
  }
  function stop() {
    if (timer) clearInterval(timer)
    timer = null
  }

  // 能力开关变了立刻重画：用户在设置页关掉「清单」，回来这里该少一张卡
  let unsub = null
  try {
    unsub = api.onCapChanged?.(() => refresh()) ?? null
  } catch {
    unsub = null
  }

  refresh()
  start()

  return {
    refresh,
    dispose() {
      dead = true
      stop()
      try {
        unsub?.()
      } catch {
        /* 退订失败不影响卸载 */
      }
    },
  }
}
