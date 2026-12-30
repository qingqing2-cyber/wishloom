/**
 * 子智能体面板（用户 m36840）。
 *
 * 主对话用 dsh_subagent_spawn 派的活是**真隔离**的：它在另一本临时项目里跑，
 * 有自己的 history，跑完只回一句结论。副作用是人看不见过程 —— 界面上只有一行
 * 「开了一个子任务」，点不进去，像卡住了。
 *
 * 这里补的是「看得见」：Agent 栏标题行加一个「子智能体 N」，点开是名单，
 * 点名字整栏切成那个子任务的界面（任务 / 目标 / 状态 / 用了哪些工具 / 结论 / 对话），
 * 点「返回」回主 Agent。数据只读，全部来自 <dataRoot>/subagents/<id>.json。
 *
 * 为什么单独一个模块：短剧（renderer/app.js）和小说（renderer/novel-mode.js）两个
 * Agent 栏是两套 DOM，但这一块完全一样 —— 各写一份迟早走偏。
 */

import { setIcon, setTip } from './icons.js'

const el = (tag, cls, text) => {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text != null) n.textContent = text
  return n
}

const STATE_TEXT = {
  queued: '排队中',
  running: '跑着',
  done: '做完',
  failed: '失败',
  cancelled: '已停止',
  blocked: '等你确认',
  // 2026-12-08：进程被杀（重启软件）时记录会停在 running，没人再写 doneAt。
  // 主进程按「最后一次动静」判成 stale，界面必须有个说法 —— 否则用户会以为
  // 一个子任务跑了九个小时（用户 m38528 截图问「这是真的在跑吗」）。
  stale: '已中断',
}

const fmt = (iso) => {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso)
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/**
 * @param {object} o
 * @param {HTMLElement} o.aside       Agent 栏（面板绝对定位盖在它上面）
 * @param {HTMLElement} o.header     按钮要塞进去的标题行容器
 * @param {() => string} o.getProjectId
 * @param {object} [o.api]           window.manju
 */
export function installSubagents({ aside, header, getProjectId, api = window.manju } = {}) {
  if (!aside || !header || !api?.subtaskList) return null
  if (aside.querySelector('.sa-pane')) return null // 装过一次就不要再装

  // 面板要绝对定位盖住整栏，父元素必须是定位上下文
  if (getComputedStyle(aside).position === 'static') aside.style.position = 'relative'

  const btn = el('button', 'btn ghost mini sa-btn')
  btn.type = 'button'
  btn.title = '主对话派出去的子智能体：点开看名单，再点名字进去看它干了什么'
  const btnLabel = el('span', 'sa-btn-t', '子智能体')
  const btnCount = el('span', 'sa-count', '0')
  btn.append(btnLabel, btnCount)
  btn.hidden = true
  header.appendChild(btn)

  const pane = el('div', 'sa-pane')
  pane.hidden = true

  const head = el('div', 'sa-head')
  const back = el('button', 'btn ghost mini sa-back', '← 返回对话')
  back.type = 'button'
  const title = el('span', 'sa-title', '子智能体')
  // 清除已结束的子智能体（2026-12-24 用户要求）：纯图标、不写文字，放在「刷新」左边。
  const clearBtn = el('button', 'btn ghost mini sa-clear')
  clearBtn.type = 'button'
  setIcon(clearBtn, 'trash', 14)
  setTip(clearBtn, '清除已做完和被中断的子智能体（正在跑的不受影响）')
  head.append(back, title, el('span', 'sa-head-gap'), clearBtn)
  const refresh = el('button', 'btn ghost mini', '刷新')
  refresh.type = 'button'
  head.appendChild(refresh)
  pane.appendChild(head)

  const body = el('div', 'sa-body')
  pane.appendChild(body)
  aside.appendChild(pane)

  let view = 'list' // list | detail
  let currentId = ''
  let poller = 0

  const unref = (x) => (x && typeof x === 'object' && 'ok' in x && 'data' in x ? x.data : x)

  async function loadList() {
    const pid = String(getProjectId?.() || '')
    let rows = []
    try {
      rows = unref(await api.subtaskList(pid)) || []
    } catch (e) {
      rows = []
    }
    btnCount.textContent = String(rows.length)
    btn.hidden = rows.length === 0 && view !== 'detail'
    return rows
  }

  function paintList(rows) {
    view = 'list'
    currentId = ''
    title.textContent = `子智能体（${rows.length}）`
    // 清除键跟着可清除的条数走：一条都没有就置灰，悬停提示说明会清掉几条。
    const clearable = rows.filter((t) => ['done', 'failed', 'cancelled', 'stale'].includes(t.state)).length
    clearBtn.disabled = clearable === 0
    setTip(
      clearBtn,
      clearable
        ? `清除 ${clearable} 条已做完或已中断的子智能体（正在跑的不受影响）`
        : '没有可清除的：只清已做完或已中断的',
    )
    body.innerHTML = ''
    if (!rows.length) {
      const empty = el('div', 'sa-empty')
      empty.append(
        el('p', '', '这个项目还没派过子智能体。'),
        el('p', 'sa-hint', '让 Agent 干大活时它会自己派：比如「把 112 章都读一遍整理设定」这种一个人做不完的事。'),
      )
      body.appendChild(empty)
      return
    }
    for (const t of rows) {
      const row = el('button', 'sa-row')
      row.type = 'button'
      const line1 = el('div', 'sa-row-1')
      line1.append(
        el('i', `sa-dot ${t.state || ''}`),
        el('span', 'sa-row-name', t.id || '（无名）'),
        el('span', `sa-badge ${t.state || ''}`, STATE_TEXT[t.state] || t.state || ''),
      )
      const line2 = el('div', 'sa-row-2', String(t.summary || t.task || '').replace(/\s+/g, ' ').slice(0, 90))
      const line3 = el(
        'div',
        'sa-row-3',
        [t.depth ? `第 ${t.depth} 层` : '', t.steps ? `${t.steps} 步预算` : '', t.createdAt ? fmt(t.createdAt) : '']
          .filter(Boolean)
          .join(' · '),
      )
      row.append(line1, line2, line3)
      row.onclick = () => openDetail(t.id)
      body.appendChild(row)
    }
  }

  async function openDetail(id) {
    currentId = id
    view = 'detail'
    const r = unref(await api.subtaskDetail(String(getProjectId?.() || ''), id).catch((e) => ({ ok: false, error: e.message })))
    if (!r || r.ok === false) {
      body.innerHTML = ''
      body.appendChild(el('div', 'sa-empty', (r && r.error) || '读不到这条记录'))
      return
    }
    paintDetail(r.task || r)
  }

  function paintDetail(t) {
    body.innerHTML = ''
    title.textContent = `子智能体 · ${t.id || ''}`
    const top = el('div', 'sa-detail')
    const stateRow = el('div', 'sa-facts')
    const add = (k, v) => {
      if (!v) return
      const line = el('div', 'sa-fact')
      line.append(el('span', 'sa-fact-k', k), el('span', 'sa-fact-v', String(v)))
      stateRow.appendChild(line)
    }
    add('状态', STATE_TEXT[t.state] || t.state)
    add('第几层', t.depth ? `第 ${t.depth} 层` : '')
    add('步数预算', t.steps ? `${t.steps} 步` : '')
    add('派下来', fmt(t.createdAt))
    add('开始跑', fmt(t.startedAt))
    add('跑完', fmt(t.doneAt))
    if (Array.isArray(t.detail?.tools) && t.detail.tools.length) add('用过的工具', t.detail.tools.join('、'))
    top.appendChild(stateRow)

    if (t.task) {
      const sec = el('div', 'sa-sec')
      sec.appendChild(el('div', 'sa-sec-t', '交给它的事'))
      sec.appendChild(el('div', 'sa-sec-b', String(t.task)))
      top.appendChild(sec)
    }
    if (t.goal) {
      const sec = el('div', 'sa-sec')
      sec.appendChild(el('div', 'sa-sec-t', '什么算做完'))
      sec.appendChild(el('div', 'sa-sec-b', String(t.goal)))
      top.appendChild(sec)
    }
    if (t.error) {
      const sec = el('div', 'sa-sec bad')
      sec.appendChild(el('div', 'sa-sec-t', '出错'))
      sec.appendChild(el('div', 'sa-sec-b', String(t.error)))
      top.appendChild(sec)
    }
    if (t.summary) {
      const sec = el('div', 'sa-sec')
      sec.appendChild(el('div', 'sa-sec-t', '它带回来的结论'))
      sec.appendChild(el('div', 'sa-sec-b', String(t.summary)))
      top.appendChild(sec)
    }

    const hist = Array.isArray(t.history) ? t.history : []
    const sec = el('div', 'sa-sec')
    sec.appendChild(el('div', 'sa-sec-t', `它的对话（${hist.length} 条）`))
    if (!hist.length) {
      sec.appendChild(el('div', 'sa-hint', t.state === 'running' ? '还在跑，对话会在跑完后留档；点刷新看最新结论。' : '这条没留下对话记录。'))
    } else {
      const box = el('div', 'sa-hist')
      for (const m of hist) {
        const row = el('div', `sa-msg ${m.role || ''}${m.ok === false ? ' bad' : ''}`)
        const who = m.role === 'tool' ? `工具 ${m.tool || ''}` : m.role === 'assistant' ? '它说' : m.role === 'user' ? '要求' : m.role || ''
        row.appendChild(el('div', 'sa-msg-who', who.trim()))
        row.appendChild(el('div', 'sa-msg-text', String(m.text || '')))
        box.appendChild(row)
      }
      sec.appendChild(box)
    }
    top.appendChild(sec)
    body.appendChild(top)

    const foot = el('div', 'sa-foot')
    const toList = el('button', 'btn ghost mini', '← 名单')
    toList.type = 'button'
    toList.onclick = () => showList()
    foot.appendChild(toList)
    // 停在「等你确认」或失败/中断：给一个接着跑的入口。
    // 没有它，子任务一旦停下就只能取消重派 —— 前面做过的活全白费。
    if (api?.subtaskResume && ['blocked', 'failed', 'stale'].includes(t.state)) {
      const go = el('button', 'btn ghost mini', t.state === 'blocked' ? '确认并继续' : '接着跑')
      go.type = 'button'
      go.title = '从它停下的那一步往后跑，不会重头再来'
      go.onclick = async () => {
        go.disabled = true
        const r = unref(await api.subtaskResume(t.id).catch((e) => ({ ok: false, summary: e.message })))
        if (r && r.ok === false) {
          go.disabled = false
          go.title = r.summary || '接不下去'
          return
        }
        await openDetail(currentId)
      }
      foot.appendChild(go)
    }

    if (t.state === 'running' || t.state === 'queued') {
      const live = el('button', 'btn ghost mini', '刷新')
      live.type = 'button'
      live.onclick = () => openDetail(currentId)
      foot.appendChild(live)
      // 停止：以前派出去只能等它自己结束。点了只中断「正在等的那次模型请求」，
      // 已经写完的东西不撤回 —— 按钮文案要说清这一点。
      if (api?.subtaskCancel) {
        const stop = el('button', 'btn ghost mini', '停止')
        stop.type = 'button'
        stop.title = '中断它正在做的事。已经写进去的内容不会撤回'
        stop.onclick = async () => {
          stop.disabled = true
          const r = unref(await api.subtaskCancel(t.id).catch((e) => ({ ok: false, summary: e.message })))
          if (r && r.ok === false) stop.title = r.summary || '停不了'
          await openDetail(currentId)
        }
        foot.appendChild(stop)
      }
    }
    body.appendChild(foot)
  }

  async function showList() {
    const rows = await loadList()
    paintList(rows)
  }

  async function open() {
    pane.hidden = false
    btn.classList.add('on')
    const rows = await loadList()
    paintList(rows)
    clearInterval(poller)
    poller = setInterval(async () => {
      if (pane.hidden) return
      try {
        if (view === 'detail' && currentId) await openDetail(currentId)
        else await showList()
      } catch {
        /* 轮询失败下次再来 */
      }
    }, 4000)
  }

  function close() {
    pane.hidden = true
    btn.classList.remove('on')
    clearInterval(poller)
    poller = 0
    refreshBadge()
  }

  async function refreshBadge() {
    if (pane.hidden) {
      const rows = await loadList()
      btn.hidden = rows.length === 0
    }
  }

  btn.onclick = () => (pane.hidden ? open() : close())
  back.onclick = () => {
    if (view === 'detail') showList()
    else close()
  }
  refresh.onclick = () => (view === 'detail' && currentId ? openDetail(currentId) : showList())
  // 点一下直接清：已做完 / 失败 / 已停止 / 已中断的记录文件删掉，在跑、排队、等你确认的不动。
  clearBtn.onclick = async () => {
    if (clearBtn.disabled || typeof api.subtaskClear !== 'function') return
    clearBtn.disabled = true
    try {
      await api.subtaskClear(String(getProjectId?.() || ''))
    } catch {
      /* 清失败下次再来 */
    }
    view = 'list'
    currentId = ''
    await showList()
    if (pane.hidden) refreshBadge()
  }

  // 启动先数一次：有历史子任务就把按钮亮出来
  refreshBadge()
  // 每 15 秒数一次（只读一个目录，很便宜），派了新活按钮自己会冒出来
  setInterval(refreshBadge, 15000)

  return { open, close, refresh: refreshBadge }
}