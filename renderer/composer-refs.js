/**
 * 对话框右下角图标化 + 「+」号引用菜单（2026-12-24，两个模式共用）。
 *
 * 设计口径：
 *   1. 四个动作（删记录 / 暂停 / 增强提示词 / 发送）只留图标，悬停才显示字；
 *      另加一个「查看上下文用量」的环形按钮，悬停显示「X% · A / B 上下文已使用」。
 *   2. 原来「+ 图片」改成「+」菜单：添加文件（任意文件）+ 技能 + 按模式分组的资料引用。
 *   3. 引用后以芯片形式排在输入框上方，悬停才展开内容，发送时把内容一并交给 Agent。
 *
 * 不复制 WorkBuddy 菜单里的具体条目，只借用「+ 弹出分组菜单 / 芯片悬停看内容」这个交互。
 */
import { ICONS, contextRing, setIcon, setTip } from './icons.js'
import { contextWindowLevel } from '../core/context-usage.js'

const el = (tag, cls, text) => {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text != null) n.textContent = text
  return n
}
const bySel = (s) => document.querySelector(s)
const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

const KIND_LABEL = {
  skill: '技能', character: '角色卡', setting: '设定', outline: '大纲', chapter: '章纲',
  manuscript: '正文', chapterCard: '章节', script: '剧本', lines: '台词', image: '图片',
  video: '视频', music: '音乐', film: '成片', suggest: '剪辑建议', thread: '线索', library: '资料库',
}

// ───────────────────────────────────────────────────────── 图标 + 上下文环

let contextRefresher = null
/** 打开书 / 切会话 / Agent 有动作后，主动刷一次上下文环（initComposerIcons 装好后才有）。 */
export function refreshComposerContext() {
  return contextRefresher?.() || null
}

export function initComposerIcons({ projectId = () => '', sessionId = () => '', intervalMs = 15000 } = {}) {
  contextRefresher = null
  const pairs = [
    ['#btn-clear-chat', 'trash'],
    ['#btn-pause', 'stop'],
    ['#btn-stop', 'stop'],
    ['#btn-enhance-prompt', 'sparkle'],
    ['#btn-send', 'send'],
  ]
  for (const [sel, name] of pairs) setIcon(bySel(sel), name)
  setTip(bySel('#agent-image-pick'), '添加文件 / 引用资料')

  const ring = bySel('#btn-context-usage')
  if (!ring) return { refreshContext: async () => null }
  ring.innerHTML = contextRing(0)
  let timer = 0
  let busy = false
  let lastUsage = null
  let pop = null
  let popOpen = false
  let popTimer = 0

  // api 通过全局 window.manju 取，避免每个模式都要把它传进来
  function apiCall(method, ...args) {
    const api = globalThis.manju || globalThis.api
    return api?.[method]?.(...args)
  }
  const fmtK = (n) => (Number(n) >= 1000 ? `${(Number(n) / 1000).toFixed(1)}K` : String(Number(n) || 0))

  // ── 点环弹出的上下文明细浮层（2026-12-24 晚，仿 WorkBuddy 那个可点的环） ──
  const paintPop = () => {
    if (!pop) return
    pop.innerHTML = ''
    const head = el('div', 'ctx-pop-head')
    head.appendChild(el('span', 'ctx-pop-title', '上下文用量'))
    const x = el('button', 'ctx-pop-x', '×')
    x.type = 'button'
    x.setAttribute('aria-label', '关闭')
    x.onclick = (e) => { e.stopPropagation(); closePop() }
    head.appendChild(x)
    pop.appendChild(head)
    const u = lastUsage
    if (!u || typeof u !== 'object') {
      pop.appendChild(el('div', 'ctx-pop-empty', '正在估算上下文用量…'))
      return
    }
    const main = el('div', 'ctx-pop-main')
    const pctEl = el('b', 'ctx-pop-pct', `${Number(u.pct || 0).toFixed(1)}%`)
    const usedEl = el('span', 'ctx-pop-used', `已使用 ${fmtK(u.used)} / ${fmtK(u.total)}`)
    main.appendChild(pctEl)
    main.appendChild(usedEl)
    pop.appendChild(main)
    const parts = Array.isArray(u.parts) ? u.parts : []
    // 一条横条：每类占已用窗口的比例上色，剩下的灰底就是没用的部分
    const bar = el('div', 'ctx-pop-bar')
    const segs = []
    for (const p of parts) {
      const w = Math.max(0, Math.min(100, Number(p.pct) || 0))
      if (w <= 0) continue
      const seg = el('span', `ctx-seg ctx-seg-${String(p.key).toLowerCase()}`)
      seg.style.width = `${w}%`
      bar.appendChild(seg)
      segs.push([seg, p])
    }
    pop.appendChild(bar)
    const list = el('div', 'ctx-pop-list')
    const vals = []
    for (const p of parts) {
      const row = el('div', 'ctx-pop-row')
      row.appendChild(el('span', `ctx-dot ctx-dot-${String(p.key).toLowerCase()}`))
      row.appendChild(el('span', 'ctx-lab', String(p.label || p.key)))
      const val = el('span', 'ctx-val', `${Number(p.pct || 0).toFixed(1)}%`)
      row.appendChild(val)
      list.appendChild(row)
      vals.push([val, p])
    }
    pop.appendChild(list)
    // 底栏：容量文字 + 可拖动滑杆（2026-12-24 晚，仿 WorkBuddy 那个自己选上下文容量）
    const foot = el('div', 'ctx-pop-foot')
    const capLine = el('div', 'ctx-pop-cap')
    capLine.appendChild(el('span', 'ctx-pop-win', String(u.windowLabel || `${u.total} 上下文`)))
    const who = [u.providerLabel, u.model].filter(Boolean).join(' · ')
    if (who) capLine.title = `当前文本通道：${who}`
    foot.appendChild(capLine)
    const rg = u.range || {}
    const stops = (Array.isArray(rg.stops) && rg.stops.length ? rg.stops : [Number(rg.min) || 8192, Number(rg.max) || Number(u.total) || 128000])
      .map((n) => Number(n) || 0).filter((n) => n >= 4096).sort((a, b) => a - b)
    const totalNow = Number(u.total) || stops[stops.length - 1]
    let idx = stops.findIndex((n) => n >= totalNow)
    if (idx < 0) idx = stops.length - 1
    const sliderRow = el('div', 'ctx-slider-row')
    const slider = el('input', 'ctx-slider')
    slider.type = 'range'
    slider.min = '0'
    slider.max = String(stops.length - 1)
    slider.step = '1'
    slider.value = String(idx)
    slider.setAttribute('aria-label', '调整上下文容量')
    slider.title = u.model
      ? `滑动选择上下文容量（当前模型 ${u.model}）：${stops.map(fmtK).join(' / ')}`
      : `滑动选择上下文容量：${stops.map(fmtK).join(' / ')}`
    const setFill = (i) => slider.style.setProperty('--ctx-fill', `${stops.length > 1 ? (i / (stops.length - 1)) * 100 : 100}%`)
    setFill(idx)
    // 拖动时先就地改数字（用同一份 used 除新窗口），松手才落盘，免得每格都打一次配置
    const preview = (total) => {
      const win = Math.max(1, Number(total) || totalNow)
      capLine.textContent = `${win} 上下文 · ${contextWindowLevel(win)}`
      pctEl.textContent = `${Math.max(0, Math.min(100, Math.round((Number(u.used) || 0) / win * 1000) / 10)).toFixed(1)}%`
      usedEl.textContent = `已使用 ${fmtK(u.used)} / ${fmtK(win)}`
      for (const [seg, p] of segs) seg.style.width = `${Math.max(0, Math.min(100, (Number(p.used) || 0) / win * 100))}%`
      for (const [val, p] of vals) val.textContent = `${Math.max(0, Math.min(100, Math.round((Number(p.used) || 0) / win * 1000) / 10)).toFixed(1)}%`
    }
    slider.oninput = () => {
      idx = Math.max(0, Math.min(stops.length - 1, Number(slider.value)))
      setFill(idx)
      preview(stops[idx])
    }
    slider.onchange = async () => {
      const v = stops[idx]
      preview(v)
      try {
        const r = await apiCall('agentSetContextWindow', String(projectId() || ''), v, String(sessionId() || ''))
        const next = r && typeof r === 'object' && 'ok' in r ? (r.ok ? r.data : null) : r
        if (next && typeof next === 'object') {
          lastUsage = next
          ring.innerHTML = contextRing(next.pct)
          setTip(ring, `${next.label || `${next.pct}% 上下文已使用`} · 点击看明细`)
          paintPop()
          placePop()
        } else {
          setTip(ring, '上下文容量保存失败')
        }
      } catch {
        setTip(ring, '上下文容量保存失败')
        void refreshContext()
      }
    }
    sliderRow.appendChild(slider)
    foot.appendChild(sliderRow)
    const ends = el('div', 'ctx-slider-ends')
    ends.appendChild(el('span', '', fmtK(stops[0])))
    ends.appendChild(el('span', '', fmtK(stops[stops.length - 1])))
    foot.appendChild(ends)
    // 说清楚这个数是谁的、是不是猜的（网关模型名对不上表时只能猜，滑一下就按模型记住）
    const note = el('div', 'ctx-slider-note')
    // 说清这个数的来源：滑杆记的 > 通道填的 > 服务商在 /models 报的 > 按名字猜的
    const SOURCE_TEXT = {
      model: `已按 ${u.model || '该模型'} 记下这个容量`,
      channel: '用的是通道设置里填的窗口',
      reported: `${u.providerLabel || '服务商'}在 /models 里报的窗口`,
      guess: `按 ${u.model || '模型名'} 猜的窗口，滑一下即按该模型记住`,
    }
    const srcKey = rg.source || (rg.guessed ? 'guess' : 'model')
    note.textContent = SOURCE_TEXT[srcKey] || SOURCE_TEXT.guess
    foot.appendChild(note)
    pop.appendChild(foot)
  }
  const placePop = () => {
    if (!pop || !popOpen) return
    const r = ring.getBoundingClientRect()
    const w = pop.offsetWidth || 292
    const h = pop.offsetHeight || 280
    const gap = 10
    const left = Math.max(8, Math.min((window.innerWidth || 0) - w - 8, r.right - w))
    let top = r.top - h - gap
    if (top < 8) top = Math.min((window.innerHeight || 0) - h - 8, r.bottom + gap)
    pop.style.left = `${Math.round(left)}px`
    pop.style.top = `${Math.round(Math.max(8, top))}px`
  }
  function closePop() {
    if (!popOpen) return
    popOpen = false
    ring.classList.remove('ctx-open')
    ring.setAttribute('aria-expanded', 'false')
    if (pop) pop.hidden = true
    if (popTimer) { clearInterval(popTimer); popTimer = 0 }
  }
  const openPop = () => {
    if (!pop) {
      pop = el('div', 'ctx-pop')
      pop.hidden = true
      pop.addEventListener('click', (e) => e.stopPropagation())
      document.body.appendChild(pop)
    }
    popOpen = true
    ring.classList.add('ctx-open')
    ring.setAttribute('aria-expanded', 'true')
    pop.hidden = false
    pop.style.visibility = 'hidden'
    paintPop()
    placePop()
    pop.style.visibility = ''
    void refreshContext()
    // 开着的时候勤快点刷（5 秒），不然聊着聊着数字就停在打开那一刻
    if (popTimer) clearInterval(popTimer)
    popTimer = setInterval(() => { void refreshContext() }, 5000)
  }
  ring.setAttribute('aria-expanded', 'false')
  ring.addEventListener('click', (e) => {
    e.stopPropagation()
    if (popOpen) closePop()
    else openPop()
  })
  document.addEventListener('click', (e) => {
    if (!popOpen) return
    if (pop && pop.contains(e.target)) return
    if (ring.contains(e.target)) return
    closePop()
  })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && popOpen) closePop()
  })
  window.addEventListener('resize', placePop)
  window.addEventListener('scroll', placePop, true)

  const refreshContext = async () => {
    const pid = String(projectId() || '')
    if (!pid || busy || document.hidden) return null
    busy = true
    try {
      const r = await apiCall('agentContextUsage', pid, String(sessionId() || ''))
      const u = r && typeof r === 'object' && 'ok' in r ? (r.ok ? r.data : null) : r
      if (u && typeof u === 'object') {
        lastUsage = u
        ring.innerHTML = contextRing(u.pct)
        setTip(ring, `${u.label || `${u.pct}% 上下文已使用`} · 点击看明细`)
      } else {
        setTip(ring, '查看上下文用量')
      }
      if (popOpen && !(pop?.contains(document.activeElement) && document.activeElement?.classList?.contains('ctx-slider'))) { paintPop(); placePop() }
      return u || null
    } catch {
      setTip(ring, '上下文用量暂不可用')
      if (popOpen && !(pop?.contains(document.activeElement) && document.activeElement?.classList?.contains('ctx-slider'))) { paintPop(); placePop() }
      return null
    } finally {
      busy = false
    }
  }
  void refreshContext()
  timer = setInterval(() => { void refreshContext() }, intervalMs)
  timer?.unref?.()
  contextRefresher = refreshContext
  return {
    refreshContext,
    dispose: () => {
      clearInterval(timer)
      closePop()
      pop?.remove?.()
      pop = null
      contextRefresher = null
    },
  }
}

// ───────────────────────────────────────────────────────── 引用芯片

function makeChip(item, onRemove) {
  const chip = el('div', 'ref-chip')
  chip.innerHTML = ICONS[item.icon] || ICONS.file
  chip.appendChild(el('span', 'ref-chip-name', item.label))
  const x = el('button', 'ref-chip-x', '×')
  x.type = 'button'
  x.title = `移除引用「${item.label}」`
  x.onclick = (e) => { e.stopPropagation(); onRemove(item) }
  chip.appendChild(x)
  const pop = el('div', 'ref-chip-pop')
  pop.appendChild(el('b', '', `${KIND_LABEL[item.kind] || item.kind} · ${item.label}`))
  pop.appendChild(el('div', '', item.preview || '（没有正文内容）'))
  chip.appendChild(pop)
  return chip
}

function formatRefBlock(items) {
  if (!items.length) return ''
  const lines = ['【本次引用的资料（按这些来，别凭空改）】']
  for (const it of items) {
    lines.push(`- [${KIND_LABEL[it.kind] || it.kind}] ${it.label}${it.preview ? `\n${it.preview}` : ''}`)
  }
  return lines.join('\n')
}

// ───────────────────────────────────────────────────────── 分类数据

const DRAMA_CATS = [
  { key: 'chapters', label: '章节', icon: 'chapter' },
  { key: 'characters', label: '角色', icon: 'character' },
  { key: 'script', label: '剧本', icon: 'manuscript' },
  { key: 'lines', label: '台词', icon: 'lines' },
  { key: 'image', label: '图片', icon: 'image' },
  { key: 'video', label: '视频', icon: 'video' },
  { key: 'music', label: '音乐', icon: 'music' },
  { key: 'edit', label: '成片', icon: 'edit' },
  { key: 'suggest', label: '剪辑建议', icon: 'suggest' },
]
const NOVEL_CATS = [
  { key: 'character', label: '角色', icon: 'character', hint: '引用已有的角色卡' },
  { key: 'other', label: '其他', icon: 'settings', hint: '引用地点 / 势力 / 世界观 / 物品设定' },
  { key: 'outline', label: '大纲', icon: 'outline', hint: '总纲与卷纲' },
  { key: 'chapter', label: '章纲', icon: 'chapter', hint: '已有的章纲条目' },
  { key: 'manuscript', label: '正文', icon: 'manuscript', hint: '已经写出来的章节正文' },
  { key: 'threads', label: '线索', icon: 'thread', hint: '线索板上的伏笔（带怎么收）' },
  { key: 'library', label: '资料库', icon: 'library', hint: '资料库里的参考材料' },
]

async function loadDramaItems(api, catKey, project) {
  const p = project || (await api.readProject().then((r) => r?.data || r)) || {}
  const shots = Array.isArray(p.shots) ? p.shots : []
  const num = (i, s) => `第 ${i + 1} 镜${s?.name ? ` · ${s.name}` : ''}`
  switch (catKey) {
    case 'chapters':
      return (p.chapters || []).map((c) => ({
        kind: 'chapterCard', id: c.id, label: c.name || c.id, icon: 'chapter',
        preview: [c.summary, c.idea, c.outline].filter(Boolean).join('\n').slice(0, 1500),
      }))
    case 'characters':
      return (p.characters || []).map((c) => ({
        kind: 'character', id: c.id, label: c.name || c.id, icon: 'character',
        preview: [c.identity, c.personality, c.speakingStyle, c.appearance, c.bio]
          .map((x) => (typeof x === 'string' ? x : '')).filter(Boolean).join('\n').slice(0, 1500),
      }))
    case 'script':
      return shots.map((s, i) => ({
        kind: 'script', id: s.id || `shot-${i}`, label: num(i, s), icon: 'manuscript',
        preview: [s.name, s.shotSize, s.cameraMove, s.visualZh, s.visualEn, s.videoPromptZh, s.subtitle]
          .filter(Boolean).join('\n').slice(0, 1500),
      }))
    case 'lines':
      return shots.filter((s) => Array.isArray(s.lines) && s.lines.length).map((s, i) => ({
        kind: 'lines', id: s.id || `line-${i}`, label: num(i, s), icon: 'lines',
        preview: (s.lines || []).map((l) => `${l.who || ''}：${l.text || ''}`).join('\n').slice(0, 1500),
      }))
    case 'image':
      return shots.filter((s) => s.image).map((s, i) => ({
        kind: 'image', id: s.id || `img-${i}`, label: num(i, s), icon: 'image',
        preview: [s.visualZh, s.visualEn, s.image?.prompt, s.image?.note].filter(Boolean).join('\n').slice(0, 1200),
      }))
    case 'video':
      return shots.filter((s) => s.video).map((s, i) => ({
        kind: 'video', id: s.id || `vid-${i}`, label: num(i, s), icon: 'video',
        preview: [s.videoPromptZh, s.video?.prompt, s.video?.note].filter(Boolean).join('\n').slice(0, 1200),
      }))
    case 'music':
      return (p.music || []).map((m, i) => ({
        kind: 'music', id: m.id || `music-${i}`, label: m.title || m.prompt || `音乐 ${i + 1}`, icon: 'music',
        preview: [m.prompt, m.style, m.lyrics].filter(Boolean).join('\n').slice(0, 1200),
      }))
    case 'edit':
      return (p.films || []).map((f, i) => ({
        kind: 'film', id: f.id || `film-${i}`, label: f.name || f.title || `成片 ${i + 1}`, icon: 'edit',
        preview: [f.note, f.path, f.file].filter(Boolean).join('\n').slice(0, 1000),
      }))
    case 'suggest':
      return [...(p.suggestions || []), ...(p.editPlans || [])].map((s, i) => ({
        kind: 'suggest', id: s.id || `sug-${i}`, label: clip(s.title || s.text || `建议 ${i + 1}`, 40), icon: 'suggest',
        preview: [s.text, s.note, s.detail].filter(Boolean).join('\n').slice(0, 1500),
      }))
    default:
      return []
  }
}

export { NOVEL_CATS, formatRefBlock }

export async function loadNovelItems(api, catKey, projectId) {
  const p = (await api.readProject(projectId).then((r) => r?.data || r)) || {}
  if (catKey === 'threads') {
    // 当前章序：取下一篇还没写正文的章序（跟后端 list_threads 默认口径一致；不能传 0）
    let cur = Array.isArray(p.chapters) && p.chapters.length ? p.chapters.length : 1
    try {
      const mlRaw = api.manuscriptList ? await api.manuscriptList(projectId) : null
      const ml = mlRaw?.data || mlRaw
      const rows = Array.isArray(ml) ? ml : (ml?.chapters || [])
      const unwritten = rows.find((c) => !(c.exists || Number(c.chars) > 0))
      if (unwritten) {
        const idx = (p.chapters || []).findIndex((c) => String(c.id) === String(unwritten.id))
        if (idx >= 0) cur = idx + 1
      } else if (rows.length) {
        cur = rows.length
      }
    } catch { /* 取不到按章节总数 */ }
    const r = (await api.threadsList(projectId, cur).then((x) => x?.data || x)) || {}
    return (Array.isArray(r.items) ? r.items : []).map((t) => ({
      kind: 'thread', id: t.id, label: t.name || t.id, icon: 'thread',
      group: t.stateLabel || t.state || '未定',
      search: `${t.name || ''} ${t.note || ''} ${t.stateLabel || ''}`,
      preview: [
        `状态：${t.stateLabel || t.state || ''}${t.due ? `｜第 ${t.due} 章该收` : '（未定回收章）'}｜埋于第 ${t.planted || 0} 章`,
        t.note ? `怎么收：${t.note}` : '（这条还没写怎么收的备注）',
      ].join('\n').slice(0, 1500),
    }))
  }
  if (catKey === 'library') {
    const r = (await api.libraryList(projectId).then((x) => x?.data || x)) || {}
    return (Array.isArray(r.docs) ? r.docs : []).map((d) => ({
      kind: 'library', id: d.id, label: d.title || d.id, icon: 'library', group: '',
      search: `${d.title || ''} ${d.source || ''}`,
      preview: `${Number(d.chars) || 0} 字${d.source ? ` · 来源：${d.source}` : ''}（点选后把正文带进来）`,
      loadPreview: async () => {
        const raw = await api.libraryRead(projectId, d.id)
        const rd = raw?.data || raw
        const text = typeof rd === 'string' ? rd : String(rd?.text || '')
        if (text.length > 5400) {
          return `${text.slice(0, 5400)}\n……（后面还有 ${text.length - 5400} 字未带入；要看全文用 read_library_doc 传 id="${d.id}" 读）`
        }
        return text
      },
    }))
  }
  const doc = (await api.novelDocRead(projectId).then((r) => r?.data || r)) || {}
  if (catKey === 'character') {
    return (p.characters || []).map((c) => ({
      kind: 'character', id: c.id, label: c.name || c.id, icon: 'character',
      group: /^(主|main)/i.test(String(c.role || '')) ? '主要角色' : '其他角色',
      preview: [c.identity, c.personality, c.speakingStyle, c.relations, c.quotes]
        .map((x) => (Array.isArray(x) ? x.join('；') : x)).filter(Boolean).join('\n').slice(0, 1800),
    }))
  }
  const mapEntry = (list, group, kind, icon) => (Array.isArray(list) ? list : []).map((e) => ({
    kind, id: e.id, label: e.title || e.id, icon, group,
    preview: String(e.body || '').slice(0, 1800),
  }))
  if (catKey === 'other') {
    const groups = [['world', '世界观'], ['faction', '势力'], ['place', '地点'], ['item', '物品']]
    return groups.flatMap(([k, label]) => mapEntry(doc?.settings?.[k], label, 'setting', 'settings'))
  }
  if (catKey === 'outline') {
    return [
      ...mapEntry(doc?.outline?.master, '总纲', 'outline', 'outline'),
      ...mapEntry(doc?.outline?.volume, '卷纲', 'outline', 'outline'),
    ]
  }
  if (catKey === 'chapter') {
    return mapEntry(doc?.outline?.chapter, '章纲', 'chapter', 'chapter')
  }
  if (catKey === 'manuscript') {
    const list = (await api.manuscriptList(projectId).then((r) => r?.data || r)) || {}
    const rows = Array.isArray(list) ? list : (list.chapters || [])
    return rows.filter((c) => c.exists || (Number(c.chars) || 0) > 0).map((c) => ({
      kind: 'manuscript', id: c.id, label: c.name || c.title || c.id, icon: 'manuscript', group: '正文',
      preview: `已写 ${Number(c.chars) || 0} 字（点选后读取正文）`,
      loadPreview: async () => {
        const r = await api.manuscriptRead(projectId, c.id)
        const d = r?.data || r
        return typeof d === 'string' ? d : (d?.text || '')
      },
    }))
  }
  return []
}

// ───────────────────────────────────────────────────────── 菜单控制器

export function installComposerRefs({ api, mode = 'novel', projectId = () => '', pickButton, menu, refsBox, fileInput, onError = () => {} }) {
  if (!menu || !pickButton) return { takeRefs: () => '', restoreRefs() {}, clear() {} }
  let items = []
  let opener = null

  const report = (e) => {
    try { onError(String(e?.message || e)) } catch { /* 不影响输入 */ }
  }
  const paintRefs = () => {
    if (!refsBox) return
    refsBox.replaceChildren()
    refsBox.hidden = items.length === 0
    for (const it of items) refsBox.appendChild(makeChip(it, (x) => {
      items = items.filter((y) => y !== x)
      paintRefs()
    }))
  }
  const close = () => {
    menu.hidden = true
    menu.innerHTML = ''
    opener = null
  }
  const row = (icon, label, onClick, right = '') => {
    const b = el('button', 'attach-row')
    b.type = 'button'
    b.innerHTML = ICONS[icon] || ICONS.file
    b.appendChild(el('span', 'attach-label', label))
    if (right) b.appendChild(el('span', 'attach-chev', right))
    b.onclick = onClick
    return b
  }

  const showItems = (title, list, back) => {
    menu.classList.add('wide')
    menu.innerHTML = ''
    const head = el('div', 'attach-menu-head')
    const b = el('button', 'attach-menu-back', '‹')
    b.type = 'button'
    b.onclick = back
    head.appendChild(b)
    head.appendChild(el('span', '', title))
    menu.appendChild(head)
    const search = el('input', 'attach-search')
    search.placeholder = '搜名字…'
    menu.appendChild(search)
    const box = el('div', '')
    menu.appendChild(box)
    let word = ''
    const draw = () => {
      box.innerHTML = ''
      const filtered = list.filter((x) => !word || `${x.label} ${x.search || x.preview || ''}`.toLowerCase().includes(word))
      if (!filtered.length) {
        box.appendChild(el('div', 'attach-empty', list.length ? '没有对得上的，换个词试试。' : '这一类现在还是空的，先去对应的标签页建一张卡。'))
        return
      }
      // 按分组归桶再画：中文分区名每个只出现一次，不会逐行重复刷屏
      const buckets = new Map()
      for (const it of filtered) {
        const g = String(it.group || '')
        if (!buckets.has(g)) buckets.set(g, [])
        buckets.get(g).push(it)
      }
      for (const [g, arr] of buckets) {
        if (g) box.appendChild(el('div', 'attach-group', g))
        for (const it of arr) {
          box.appendChild(row(it.icon || 'file', it.label, async () => {
            const full = typeof it.loadPreview === 'function' ? await it.loadPreview().catch(() => '') : ''
            items.push(full ? { ...it, preview: String(full).slice(0, 6000) } : it)
            paintRefs()
            close()
          }))
        }
      }
    }
    search.oninput = () => { word = search.value.trim().toLowerCase(); draw() }
    draw()
    menu.hidden = false
    search.focus()
  }

  const showMain = () => {
    menu.classList.remove('wide')
    menu.innerHTML = ''
    menu.appendChild(el('div', 'attach-menu-head', '添加 / 引用'))
    // 添加文件（原来只叫「添加图片」，现在任何文件都能加）
    menu.appendChild(row('file', '添加文件', () => { close(); fileInput?.click() }, '›'))
    // 技能：当前模式技能库里的 skill，引用给 Agent 看
    menu.appendChild(row('skill', '技能（当前模式的 Skill）', () => {
      // 中文名 / 中文分区 / 中文简介都跟设置里同一份口径（skillList + skillCategories）
      void Promise.all([api.skillList?.(mode), api.skillCategories?.(mode)]).then(([lr, cr]) => {
        const cats = (cr?.data || cr || [])
        const catLabel = (s) => {
          const k = String(s.category || 'other')
          return (cats.find((c) => c && c.key === k) || {}).label || s.categoryLabel || k
        }
        const list = (lr?.data || lr || []).map((s) => ({
          kind: 'skill', id: s.dir || s.name || s.id,
          label: s.zhName || s.name || s.dir || s.id,
          icon: 'skill',
          group: catLabel(s),
          preview: [s.dir || s.name, s.zhDescription || s.description || s.about].filter(Boolean).join('\n').slice(0, 1200),
          search: [s.zhName, s.name, s.dir, s.zhDescription, s.description, s.about].filter(Boolean).join(' '),
        }))
        showItems('技能', list, showMain)
      }).catch((e) => report(e))
    }, '›'))
    menu.appendChild(el('div', 'attach-sep'))
    if (mode === 'novel') {
      for (const cat of NOVEL_CATS) {
        menu.appendChild(row(cat.icon, cat.label, () => {
          showItems(`${cat.label} · ${cat.hint || ''}`, [], showMain)
          void loadNovelItems(api, cat.key, projectId()).then((list) => {
            if (!menu.hidden && menu.querySelector('.attach-menu-head span:last-child')?.textContent?.startsWith(cat.label)) {
              showItems(`${cat.label} · ${cat.hint || ''}`, list, showMain)
            }
          }).catch((e) => report(e))
        }, '›'))
      }
    } else {
      for (const cat of DRAMA_CATS) {
        menu.appendChild(row(cat.icon, cat.label, () => {
          showItems(`引用${cat.label}卡`, [], showMain)
          void loadDramaItems(api, cat.key).then((list) => {
            if (!menu.hidden) showItems(`引用${cat.label}卡`, list, showMain)
          }).catch((e) => report(e))
        }, '›'))
      }
    }
    menu.hidden = false
  }

  // 菜单里的行点击会重建 menu.innerHTML（把点中的那个按钮从 DOM 摘掉），
  // 事件继续冒泡到 document 时 menu.contains(e.target) 就是 false，会把刚打开的子菜单误关掉。
  // 在 menu 这一层把点击拦住，不让它冒到外部关闭逻辑。
  menu.addEventListener('click', (e) => e.stopPropagation())
  pickButton.addEventListener('click', (e) => {
    e.stopPropagation()
    if (!menu.hidden) return close()
    opener = pickButton
    showMain()
  })
  document.addEventListener('click', (e) => {
    if (menu.hidden) return
    if (menu.contains(e.target) || pickButton.contains(e.target)) return
    close()
  })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !menu.hidden) close()
  })

  return {
    takeRefs() {
      const block = formatRefBlock(items)
      items = []
      paintRefs()
      return block
    },
    restoreRefs(block) {
      // 失败时只把提示留在输入框（不重建芯片，避免重复发送时叠加）
      if (block) report('引用没发出去，已退回输入框')
    },
    clear() {
      items = []
      paintRefs()
      close()
    },
  }
}
