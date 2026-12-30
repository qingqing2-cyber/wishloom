/**
 * 专家团成员界面（2026-12-19）：盖在 Agent 栏上的只读面板 —— 看某位专家在干什么（仿 WorkBuddy）。
 *
 * 数据来自主进程 expert:member（core/experts/runs.js）：最近几次派活 + 成员车道的对话记录。
 * 打开时每 2.5 秒刷新一次；点「← 返回对话」收起面板回到主对话。
 *
 * 为什么单独一个模块：短剧（renderer/app.js）与小说（renderer/novel-mode.js）两个壳
 * 各有一套 el/toast/api，这一块完全一样，只写一份。
 */

const el = (tag, cls, text) => {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text != null) n.textContent = text
  return n
}

const STATE_TEXT = { running: '在干活', done: '做完了', blocked: '卡住了', stale: '已中断', idle: '待命' }

const clip = (s, n) => {
  const t = String(s ?? '')
  return t.length > n ? `${t.slice(0, n)}…` : t
}

const fmtClock = (ms) => {
  const n = Number(ms || 0)
  if (!n) return ''
  const d = new Date(n)
  if (Number.isNaN(d.getTime())) return ''
  const p = (x) => String(x).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

const fmtElapsed = (from, to) => {
  const s = Math.max(0, Math.round((Number(to || Date.now()) - Number(from || 0)) / 1000))
  if (!Number.isFinite(s) || s <= 0) return ''
  if (s < 60) return `${s} 秒`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} 分 ${s % 60} 秒`
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`
}

/**
 * @param {object} o
 * @param {object} o.api       window.manju（要带 expertMember）
 * @param {HTMLElement} o.aside  Agent 栏（面板绝对定位盖在它上面）
 * @param {() => string} o.getProjectId
 */
export function installExpertTeam({ api, aside, getProjectId } = {}) {
  if (!aside || !api?.expertMember) return null
  if (aside.querySelector('.et-pane')) return null
  try {
    if (getComputedStyle(aside).position === 'static') aside.style.position = 'relative'
  } catch { /* node 单测没有 getComputedStyle 就跳 */ }

  const pane = el('div', 'et-pane')
  pane.hidden = true

  const head = el('div', 'et-head')
  const back = el('button', 'btn ghost mini et-back', '← 返回对话')
  back.type = 'button'
  const title = el('span', 'et-title', '专家成员')
  const gap = el('span', 'et-head-gap')
  const badge = el('span', 'et-badge')
  // 在干活的成员给一个「暂停」按钮（2026-12-23），不用退回主对话去点暂停
  const stopBtn = el('button', 'btn ghost mini et-stop', '暂停')
  stopBtn.type = 'button'
  stopBtn.hidden = true
  stopBtn.title = '暂停这位成员这一轮（做到哪算哪，已写入的不撤回）'
  const refreshBtn = el('button', 'btn ghost mini', '刷新')
  refreshBtn.type = 'button'
  head.append(back, title, gap, badge, stopBtn, refreshBtn)
  pane.appendChild(head)

  const body = el('div', 'et-body')
  pane.appendChild(body)
  aside.appendChild(pane)

  let memberId = ''
  let poller = 0
  let dead = false

  function paintHistory(history, status) {
    body.appendChild(el('div', 'et-sec-t', '他在做什么（成员车道的对话与工具）'))
    const hist = Array.isArray(history) ? history : []
    if (!hist.length) {
      body.appendChild(el('div', 'et-empty', status === 'running' ? '刚派活，成员还没开始记录…' : '这位成员还没有过程记录。'))
      return
    }
    for (const h of hist) {
      if (!h || !h.role) continue
      if (h.role === 'user') {
        const b = el('div', 'et-msg et-msg-user')
        b.textContent = clip(h.text, 4000)
        body.appendChild(b)
      } else if (h.role === 'assistant') {
        const hasAny = h.tool || h.thought || h.text
        if (!hasAny) continue
        const b = el('div', 'et-step et-step-a')
        if (h.tool) b.appendChild(el('div', 'et-step-tool', `用工具：${h.tool}`))
        if (h.thought) b.appendChild(el('div', 'et-step-thought', clip(h.thought, 600)))
        if (h.text) b.appendChild(el('div', 'et-step-text', clip(h.text, 1600)))
        body.appendChild(b)
      } else if (h.role === 'tool') {
        const b = el('div', `et-step et-step-tool-done${h.ok === false ? ' bad' : ''}`)
        const headLine = el('div', 'et-step-toolhead')
        headLine.appendChild(el('span', 'et-step-dot', h.ok === false ? '✗' : '✓'))
        headLine.appendChild(el('span', 'et-step-toolname', String(h.tool || '工具')))
        if (h.at) headLine.appendChild(el('span', 'et-step-time', fmtClock(h.at)))
        b.appendChild(headLine)
        const txt = clip(h.text, 900)
        if (txt) {
          const t = el('div', 'et-step-result', txt)
          t.title = String(h.text || '')
          b.appendChild(t)
        }
        body.appendChild(b)
      }
    }
  }

  function paint(d) {
    body.innerHTML = ''
    stopBtn.hidden = true
    if (!d || d.ok === false) {
      body.appendChild(el('div', 'et-empty', d?.error || '读不到这位成员的状态'))
      badge.textContent = ''
      badge.className = 'et-badge'
      return
    }
    const m = d.member || {}
    title.textContent = `${m.name || m.id || '成员'}${m.profession ? ` · ${m.profession}` : ''}`
    const st = String(d.status || 'idle')
    badge.textContent = STATE_TEXT[st] || st
    badge.className = `et-badge ${st}`
    if (st === 'running' && typeof api.expertAbort === 'function') {
      stopBtn.hidden = false
      stopBtn.disabled = false
      stopBtn.textContent = '暂停'
    }

    // 当前任务
    const facts = el('div', 'et-facts')
    const f1 = el('div', 'et-fact')
    f1.append(el('span', 'et-fact-k', '当前任务'), el('span', 'et-fact-v', d.task || '还没派过活'))
    facts.appendChild(f1)
    if (d.goal) {
      const f2 = el('div', 'et-fact')
      f2.append(el('span', 'et-fact-k', '什么算做完'), el('span', 'et-fact-v', d.goal))
      facts.appendChild(f2)
    }
    const bits = []
    if (d.steps) bits.push(`走了 ${d.steps} 步`)
    if (d.startedAt) bits.push(`开始 ${fmtClock(d.startedAt)}`)
    if (st === 'running' && d.startedAt) bits.push(`已跑 ${fmtElapsed(d.startedAt)}`)
    else if (d.endedAt && d.startedAt) bits.push(`耗时 ${fmtElapsed(d.startedAt, d.endedAt)}`)
    if (bits.length) facts.appendChild(el('div', 'et-fact-meta', bits.join(' · ')))
    body.appendChild(facts)

    // 结论（做完/卡住）
    if ((st === 'done' || st === 'blocked') && d.summary) {
      const sec = el('div', `et-sec${st === 'blocked' ? ' bad' : ''}`)
      sec.appendChild(el('div', 'et-sec-t', st === 'blocked' ? '为什么卡住 / 交回的结论' : '交回的结论'))
      const b = el('div', 'et-sec-b')
      b.textContent = d.summary
      sec.appendChild(b)
      body.appendChild(sec)
    }

    // 过程
    paintHistory(d.history, st)

    // 最近几次派活
    const runs = Array.isArray(d.runs) ? d.runs : []
    if (runs.length > 1) {
      const sec = el('div', 'et-sec et-runs')
      sec.appendChild(el('div', 'et-sec-t', `最近派活（${runs.length} 次）`))
      for (const r of [...runs].reverse()) {
        const row = el('div', 'et-runrow')
        row.appendChild(el('span', `et-step-dot ${r.state === 'done' ? 'ok' : ''}`, r.state === 'done' ? '✓' : r.state === 'running' ? '●' : '✗'))
        row.appendChild(el('span', 'et-runrow-task', clip(r.task, 80)))
        row.appendChild(el('span', 'et-runrow-time', fmtClock(r.startedAt)))
        sec.appendChild(row)
      }
      body.appendChild(sec)
    }
  }

  async function loadAndPaint() {
    const pid = String(getProjectId?.() || '')
    if (!pid || !memberId || pane.hidden) return
    let r = null
    try { r = await api.expertMember(pid, memberId) } catch { r = null }
    if (pane.hidden || dead) return
    const d = r && typeof r === 'object' && 'ok' in r && 'data' in r ? (r.ok ? r.data : { ok: false, error: r.error }) : r
    paint(d)
  }

  function open(id) {
    if (dead) return
    memberId = String(id || '').trim()
    if (!memberId) return
    pane.hidden = false
    title.textContent = '专家成员'
    badge.textContent = ''
    badge.className = 'et-badge'
    stopBtn.hidden = true
    body.innerHTML = ''
    body.appendChild(el('div', 'et-empty', '读取中…'))
    clearInterval(poller)
    poller = setInterval(() => { if (!pane.hidden) loadAndPaint() }, 2500)
    poller?.unref?.()
    loadAndPaint()
  }

  function close() {
    pane.hidden = true
    clearInterval(poller)
    poller = 0
  }

  back.onclick = close
  refreshBtn.onclick = () => loadAndPaint()
  stopBtn.onclick = async () => {
    const pid = String(getProjectId?.() || '')
    if (!pid || !memberId) return
    stopBtn.disabled = true
    stopBtn.textContent = '暂停中…'
    try {
      await api.expertAbort(pid, memberId)
    } catch {
      stopBtn.disabled = false
      stopBtn.textContent = '暂停'
      return
    }
    await loadAndPaint()
  }

  return {
    open,
    close,
    refresh: loadAndPaint,
    isOpen: () => !pane.hidden,
    dispose() {
      dead = true
      close()
      pane.remove()
    },
  }
}
