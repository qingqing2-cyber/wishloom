/**
 * Skill 页的「通用 / 专用」两栏 + 栏内按种类分区（2026-12-24）。
 *
 * 短剧和小说各有一份设置页（app.js 与 novel-settings.js），但这一块两边一模一样，
 * 所以只写一次，两边都 import 它。参数是「这一侧能用的那几个助手」而不是 import，
 * 是因为两个页面的 toast / askText / 开关组件本来就是各自一份实现。
 *
 * 交互只有三件事：
 *   · **拖到上面的标签** = 换栏（通用 / 本模式专用）—— 这是「谁能看见它」；
 *   · **拖到某个分区里** = 换分类（去AI味 / 正文写作 / 选题大纲 / …）—— 这是「它算哪类活」；
 *   · **点分区头** = 展开 / 收拢，收拢状态记住（localStorage）。
 *
 * 分区里的顺序 = 优先级在前（用户设的 / 出厂钉的），然后中文名。这个顺序跟 Agent 看到的
 * Skill 目录顺序一致：同一类里排最前的那个就是默认先用的（例：去AI味 → novel-anti-ai-polish）。
 *
 * 为什么每行还留一个「分类…」下拉和「移入…」按钮：
 * 纯拖拽在触摸板/触屏上不总是好使，而且第一次用的人不知道卡片能拖。
 * 按钮不是第二套逻辑 —— 它和 drop 走同一个 move()/moveCat()。
 */

const TAB_LABEL = { drama: '短剧专用', novel: '小说专用' }
const FALLBACK_CAT = { key: 'other', label: '未分类', hint: '' }

function el(tag, cls, text) {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text != null) n.textContent = text
  return n
}

// 有中文名就按中文排（中文在前、英文在后），没有就按原名。
// 中文排序用 zh 排序规则；不这样就变成按码位排，人看着是乱序。
const byName = (a, b) => {
  const key = (x) => String(x.zhName || x.name || x.dir || '')
  const cmp = key(a).localeCompare(key(b), 'zh-Hans', { sensitivity: 'base', numeric: true })
  if (cmp) return cmp
  return String(a.dir || '').localeCompare(String(b.dir || ''), 'en', { sensitivity: 'base', numeric: true })
}

/** 分区内的顺序：优先的在前，其余按名字。跟 core/agent/skills.js 的排序口径一致。 */
const byRow = (a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0) || byName(a, b)

/**
 * 收拢状态：`manju.skillCat.<模式>.<栏>.<分区>` = '1' 表示收着。
 * 存一个键一个值而不是一个 JSON —— 多个页面同时改不会互相盖掉整张表。
 */
const foldKey = (mode, pane, cat) => `manju.skillCat.${mode}.${pane}.${cat}`
const isFolded = (mode, pane, cat) => {
  try { return localStorage.getItem(foldKey(mode, pane, cat)) === '1' } catch { return false }
}
const setFolded = (mode, pane, cat, on) => {
  try {
    if (on) localStorage.setItem(foldKey(mode, pane, cat), '1')
    else localStorage.removeItem(foldKey(mode, pane, cat))
  } catch { /* 隐私模式存不下也不碍事 */ }
}

/**
 * 渲染两栏 + 栏内分区。
 *
 * o.box        容器（设置页里的 #skill-list）
 * o.list       后端 skill:list 的结果，每项带 scope（common / drama / novel）、category、priority
 * o.categories 后端 skill:categories 的结果（有序 [{key,label,hint}]）；没传就从 list 里现推
 * o.mode       'drama' | 'novel'
 * o.api        window.manju（要用 skillSetScope / skillSetCategory / skillSetPriority / skillRead / skillExport）
 * o.reload     改完之后重新拉一遍列表（各页面自己的 render 函数）
 * o.hooks      { toast, skillSwitch, askText, downloadText, showTools, onPick }
 */
export function renderSkillPanes(o) {
  const { box, list = [], mode, api, reload } = o
  const hooks = o.hooks || {}
  if (!box) return null
  box.innerHTML = ''

  // 删除模式：进入之后点卡片 = 选中（独立一套 Set，跟启用/停用的开关互不干扰）。
  // 选中状态不放进 s.enabled —— 那是「Agent 读不读得到」，选了不代表要停用。
  let delMode = false
  const picked = new Set()

  const mine = mode === 'novel' ? 'novel' : 'drama'

  // 分区表：后端给的那份优先（口径只有一份）。没给就按 list 里出现过的分类兜一份，
  // 至少卡片不会因为没有表就凭空消失。
  const derived = []
  const seenCat = new Set()
  for (const s of list) {
    const k = String(s.category || 'other')
    if (seenCat.has(k)) continue
    seenCat.add(k)
    derived.push({ key: k, label: s.categoryLabel || k, hint: '' })
  }
  const base = Array.isArray(o.categories) && o.categories.length ? o.categories : derived
  const cats = base.filter((c) => c && c.key).map((c) => ({ key: c.key, label: c.label || c.key, hint: c.hint || '' }))
  // 通用 skill 可能被归进「对面那张表」的分区（小说清单里的 ffmpeg → 剪辑 · 渲染 · 后期）。
  // 后端的分区表只给本模式那一张，这里照卡片带回的分区名补上，
  // 不然这些卡片找不到分区头，会被塞进「未分类」或者干脆看不见。
  for (const s of list) {
    const k = String(s.category || 'other')
    if (!cats.some((c) => c.key === k)) cats.push({ key: k, label: s.categoryLabel || k, hint: '' })
  }
  if (!cats.some((c) => c.key === 'other')) cats.push({ ...FALLBACK_CAT })
  const labelOf = (k) => (cats.find((c) => c.key === k) || FALLBACK_CAT).label

  if (!list.length) {
    box.appendChild(el('div', hooks.emptyClass || 'ls-empty', hooks.emptyText || '一个 Skill 都没有。'))
    return null
  }

  // 上次停在哪一栏：同一台机器上多数时候是想看同一栏
  const storeKey = `manju.skillPane.${mine}`
  let active = 'common'
  try {
    const v = localStorage.getItem(storeKey)
    if (v === 'common' || v === 'specific') active = v
  } catch {}
  const common = list.filter((s) => (s.scope || 'common') === 'common')
  const specific = list.filter((s) => (s.scope || 'common') !== 'common')
  // 专用那栏空了就别停在空栏上
  if (!specific.length) active = 'common'
  if (!common.length) active = 'specific'

  const bar = el('div', 'skill-scope-bar')
  const panes = {}

  const mkTab = (key, label, count) => {
    const b = el('button', 'skill-scope-tab')
    b.type = 'button'
    b.dataset.scope = key
    b.appendChild(el('span', 'st-label', label))
    b.appendChild(el('b', 'st-count', String(count)))
    b.onclick = () => {
      active = key
      try { localStorage.setItem(storeKey, key) } catch {}
      paint()
    }
    // 拖到这里 = 换到这一栏
    b.addEventListener('dragover', (e) => {
      if (!dragPayload) return
      e.preventDefault()
      b.classList.add('drop-on')
    })
    b.addEventListener('dragleave', () => b.classList.remove('drop-on'))
    b.addEventListener('drop', (e) => {
      e.preventDefault()
      b.classList.remove('drop-on')
      const p = dragPayload || readDrag(e)
      dragPayload = null
      if (p) move(p.dir, key)
    })
    return b
  }

  bar.appendChild(mkTab('common', '通用', common.length))
  bar.appendChild(mkTab('specific', TAB_LABEL[mine], specific.length))
  bar.appendChild(
    el('span', 'skill-scope-hint', '拖到上面的标签 = 换栏（谁能看见）；拖到某个分类里 = 换分区（它算哪类活）；点分区头展开/收拢'),
  )
  box.appendChild(bar)

  const paint = () => {
    for (const b of bar.querySelectorAll('.skill-scope-tab')) {
      b.classList.toggle('on', b.dataset.scope === active)
    }
    // 用 display 而不是 hidden：.skill-list 自带 display:flex，[hidden] 会被它盖掉
    for (const [k, pane] of Object.entries(panes)) pane.style.display = k === active ? '' : 'none'
  }

  /** 换栏（通用 / 专用）。 */
  const move = async (dir, target) => {
    const scope = target === 'common' ? 'common' : mine
    try {
      const r = await api.skillSetScope(dir, scope)
      if (!r?.ok) return hooks.toast?.(r?.error || '改归属失败', 'error')
      hooks.toast?.(target === 'common' ? '已设为通用，两个模式都能用' : `已设为${TAB_LABEL[mine]}，只在当前模式出现`)
      await reload?.()
    } catch (e) {
      hooks.toast?.(String(e?.message || e), 'error')
    }
  }

  /** 换分区。cat 传 'reset' 表示恢复出厂判断。 */
  const moveCat = async (dir, cat) => {
    if (!api?.skillSetCategory) return hooks.toast?.('这个版本不支持分区', 'warn')
    try {
      const r = await api.skillSetCategory(dir, cat, mine)
      if (!r?.ok) return hooks.toast?.(r?.error || '归类失败', 'error')
      hooks.toast?.(cat === 'reset' ? '已恢复出厂归类' : `已放进「${labelOf(cat)}」`)
      await reload?.()
    } catch (e) {
      hooks.toast?.(String(e?.message || e), 'error')
    }
  }

  /** 设为优先 / 取消优先（同类里排最前，Agent 默认先用它）。 */
  const setPin = async (s, on) => {
    if (!api?.skillSetPriority) return hooks.toast?.('这个版本不支持优先级', 'warn')
    const row = s._row
    if (row) row.classList.toggle('is-pinned', on)
    try {
      const r = await api.skillSetPriority(s.dir || s.name, on ? 100 : 0, mine)
      if (!r?.ok) {
        if (row) row.classList.toggle('is-pinned', !on)
        return hooks.toast?.(r?.error || '没改成', 'error')
      }
      hooks.toast?.(on ? `「${s.zhName || s.name || s.dir}」排到这一类最前了` : '已取消优先')
      await reload?.()
    } catch (e) {
      if (row) row.classList.toggle('is-pinned', !on)
      hooks.toast?.(String(e?.message || e), 'error')
    }
  }

  /** 一个分区 = 一个头 + 一批卡片；整个分区都是拖放目标。 */
  const mkSection = (catKey, items, paneKey) => {
    const sec = el('section', 'skill-cat')
    sec.dataset.cat = catKey
    const meta = cats.find((c) => c.key === catKey) || FALLBACK_CAT
    const folded = isFolded(mine, paneKey, catKey)

    const head = el('div', 'skill-cat-head')
    head.appendChild(el('span', 'skill-cat-caret', folded ? '▸' : '▾'))
    head.appendChild(el('span', 'skill-cat-label', meta.label || labelOf(catKey)))
    head.appendChild(el('b', 'skill-cat-count', String(items.length)))
    if (meta.hint) head.appendChild(el('span', 'skill-cat-hint', meta.hint))
    head.title = '点一下展开 / 收拢；把卡片拖进来就归到这一类'
    head.onclick = () => {
      const now = !sec.classList.contains('collapsed')
      sec.classList.toggle('collapsed', now)
      body.hidden = now
      const c = head.querySelector('.skill-cat-caret')
      if (c) c.textContent = now ? '▸' : '▾'
      setFolded(mine, paneKey, catKey, now)
    }
    sec.addEventListener('dragover', (e) => {
      if (!dragPayload) return
      e.preventDefault()
      sec.classList.add('drop-on')
    })
    sec.addEventListener('dragleave', () => sec.classList.remove('drop-on'))
    sec.addEventListener('drop', (e) => {
      e.preventDefault()
      sec.classList.remove('drop-on')
      const p = dragPayload || readDrag(e)
      dragPayload = null
      if (p && String(p.dir) !== '') moveCat(p.dir, catKey)
    })

    const body = el('div', 'skill-cat-body')
    for (const s of items) body.appendChild(mkRow(s, paneKey, catKey))
    if (folded) {
      sec.classList.add('collapsed')
      body.hidden = true
    }
    sec.appendChild(head)
    sec.appendChild(body)
    return sec
  }

  const mkPane = (key, rows, emptyText) => {
    const pane = el('div', 'skill-list skill-pane')
    pane.dataset.pane = key
    panes[key] = pane
    if (!rows.length) {
      pane.appendChild(el('div', 'skill-scope-empty', emptyText))
      return pane
    }
    // 按分区装桶；表里没有的分类（以后新增的 key）单独补在最后，卡片不能凭空消失
    const buckets = new Map()
    for (const s of rows) {
      const k = String(s.category || 'other')
      if (!buckets.has(k)) buckets.set(k, [])
      buckets.get(k).push(s)
    }
    const order = cats.map((c) => c.key)
    for (const k of buckets.keys()) if (!order.includes(k)) order.push(k)
    for (const k of order) {
      const items = buckets.get(k)
      if (!items || !items.length) continue
      pane.appendChild(mkSection(k, items.slice().sort(byRow), key))
    }
    return pane
  }

  const mkRow = (s, paneKey, catKey) => {
    const row = el('div', 'skill-row')
    const key = s.dir || s.name
    if (s.enabled === false) row.classList.add('is-off')
    if (Number(s.priority) > 0) row.classList.add('is-pinned')
    row.draggable = true
    row.dataset.dir = key
    row.dataset.cat = catKey
    row.title = `${s.dir || s.name}${s.description ? ` — ${s.description}` : ''}`
    s._row = row
    // 删除模式下：点一下 = 选中 / 取消选中。拖拽和开关在这时候都让位（见 setDeleteMode）。
    row.addEventListener('click', (e) => {
      if (!delMode) return
      if (e.target.closest('.sk-switch') || e.target.closest('select') || e.target.closest('button')) return
      e.preventDefault()
      if (picked.has(key)) {
        picked.delete(key)
        row.classList.remove('picked')
      } else {
        picked.add(key)
        row.classList.add('picked')
      }
      hooks.onPick?.(picked.size)
    })
    row.addEventListener('dragstart', (e) => {
      if (delMode) { e.preventDefault(); return }
      dragPayload = { dir: s.dir || s.name }
      row.classList.add('dragging')
      try {
        e.dataTransfer.setData('text/plain', String(s.dir || s.name))
        e.dataTransfer.effectAllowed = 'move'
      } catch {}
    })
    row.addEventListener('dragend', () => {
      row.classList.remove('dragging')
      dragPayload = null
      for (const b of bar.querySelectorAll('.skill-scope-tab')) b.classList.remove('drop-on')
      for (const sec of box.querySelectorAll('.skill-cat')) sec.classList.remove('drop-on')
    })

    row.appendChild(el('span', 'sk-name', s.zhName || s.name || s.dir))
    // 中文名下面挂原名 —— 用户要对照文件、或者想按目录名搜的时候得看得见。
    if (s.zhName) row.appendChild(el('span', 'sk-dir', s.dir || s.name))
    if (Number(s.priority) > 0) row.appendChild(el('span', 'sk-pin-badge', '优先'))
    // 简介优先中文；英文原文塞进 title，鼠标停一下还在。
    const desc = el('span', 'sk-desc', s.zhDescription || s.description || '（没有描述）')
    if (s.zhDescription) desc.title = s.zhDescription
    row.appendChild(desc)
    row.appendChild(el('span', 'sk-meta', s.chars ? `${s.chars} 字` : ''))
    if (hooks.skillSwitch) row.appendChild(hooks.skillSwitch(s, mine, () => reload?.()))

    const tools = el('div', 'sk-tools')
    // 分区下拉：不靠拖也能换分类（触摸板 / 触屏 / 第一次用的人）
    if (api?.skillSetCategory) {
      const sel = document.createElement('select')
      sel.className = 'sk-cat-sel'
      sel.title = '放进哪个分类（和拖动到分区是同一件事）'
      for (const c of cats) {
        const op = document.createElement('option')
        op.value = c.key
        op.textContent = c.label || c.key
        sel.appendChild(op)
      }
      const opReset = document.createElement('option')
      opReset.value = 'reset'
      opReset.textContent = '（恢复出厂归类）'
      sel.appendChild(opReset)
      sel.value = catKey
      sel.onchange = () => moveCat(s.dir || s.name, sel.value)
      tools.appendChild(sel)
    }
    // 优先开关：排到这一类最前面（Agent 默认先用它）
    if (api?.skillSetPriority) {
      const on = Number(s.priority) > 0
      const pin = el('button', 'btn ghost mini sk-pin-btn', on ? '取消优先' : '设为优先')
      pin.type = 'button'
      pin.title = on
        ? '现在排在这一类最前面。点一下回到默认顺序'
        : '排到这一类最前面：同类只取排最前的那个用'
      pin.onclick = () => setPin(s, !on)
      tools.appendChild(pin)
    }
    // 查看 / 导出 各自看有没有对应的助手：小说侧没有 downloadText 就不给它一个
    // 点了只弹「已导出」却什么都没发生的按钮。
    if (hooks.showTools !== false && api && hooks.askText) {
      const view = el('button', 'btn ghost mini', '查看')
      view.onclick = async () => {
        const rr = await api.skillRead(s.dir, mine).catch(() => null)
        const files = rr?.ok ? rr.data || [] : []
        const main = files.find((f) => f.path === 'SKILL.md') || files[0]
        if (!main) return hooks.toast?.('这个 Skill 没有可读的文本文件', 'warn')
        await hooks.askText?.({
          title: `Skill · ${s.name || s.dir}`,
          desc: `${main.path}（只读预览，改内容请直接改文件）`,
          value: String(main.content || '').slice(0, 8000),
        })
      }
      tools.appendChild(view)
    }
    if (hooks.showTools !== false && api && hooks.downloadText) {
      const exp = el('button', 'btn ghost mini', '导出')
      exp.onclick = async () => {
        const rr = await api.skillExport([s.dir], mine).catch(() => null)
        if (!rr?.ok) return hooks.toast?.(rr?.error || '导出失败', 'error')
        // 导出可能一个都没装进去（比如这个目录缺 SKILL.md）。以前不管结果都弹
        // 「已导出」，用户以为备份好了，换台机器导入才发现少了东西（R131）。
        let pack = null
        try { pack = JSON.parse(String(rr.data || '{}')) } catch { pack = null }
        const n = Array.isArray(pack?.skills) ? pack.skills.length : 0
        const why = String(pack?.skipped?.[0]?.reason || '')
        if (!n) return hooks.toast?.(why ? `没导出：${why}` : '没导出：这个 Skill 里没有可打包的文件', 'warn')
        hooks.downloadText?.(`${s.dir}.skills.json`, rr.data)
        hooks.toast?.(n > 1 ? `Skill 包已导出（${n} 个）` : 'Skill 包已导出')
      }
      tools.appendChild(exp)
    }
    // 按钮不是第二套逻辑：和拖拽走同一个 move()
    const mv = el('button', 'btn ghost mini sk-move')
    if (paneKey === 'common') {
      mv.textContent = `移入${TAB_LABEL[mine]}`
      mv.title = `只在${mine === 'novel' ? '小说' : '短剧'}模式出现`
    } else {
      mv.textContent = '移入通用'
      mv.title = '两个模式都出现'
    }
    mv.onclick = () => move(s.dir || s.name, paneKey === 'common' ? 'specific' : 'common')
    tools.appendChild(mv)
    row.appendChild(tools)
    return row
  }

  box.appendChild(mkPane('common', common, '通用栏里一个都没有 —— 把卡片拖上来'))
  box.appendChild(mkPane('specific', specific, `${TAB_LABEL[mine]}栏里一个都没有 —— 把上面的卡片拖下来`))
  paint()

  // 给页面一个抓手：进出删除模式、读当前选中、清空。
  return {
    setDeleteMode(on) {
      delMode = Boolean(on)
      box.classList.toggle('skill-del-mode', delMode)
      picked.clear()
      for (const row of box.querySelectorAll('.skill-row')) {
        row.classList.remove('picked')
        row.draggable = !delMode
      }
      hooks.onPick?.(0)
    },
    getSelected: () => [...picked],
    isDeleteMode: () => delMode,
    /** 展开全部分区（界面上「全展开」用）。 */
    unfoldAll() {
      for (const sec of box.querySelectorAll('.skill-cat')) {
        sec.classList.remove('collapsed')
        const body = sec.querySelector('.skill-cat-body')
        if (body) body.hidden = false
        const c = sec.querySelector('.skill-cat-caret')
        if (c) c.textContent = '▾'
        setFolded(mine, sec.closest('.skill-pane')?.dataset?.pane || 'common', sec.dataset.cat, false)
      }
    },
  }
}

/** 拖拽中的数据。放模块级而不是每行一份：dragstart 和 drop 在两个元素上。 */
let dragPayload = null

function readDrag(e) {
  try {
    const t = e.dataTransfer?.getData('text/plain')
    return t ? { dir: t } : null
  } catch {
    return null
  }
}
