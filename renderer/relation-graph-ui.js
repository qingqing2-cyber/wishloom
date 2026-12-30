/**
 * 角色关系网画布（2026-12-25）
 *
 * 角色页顶部通栏的「关系网」键点开就是这一屏：一张可拖可缩的画布，
 * 角色是节点、关系是带箭头的连线。拖节点右侧的小圆点到另一个角色上就能建关系；
 * 点连线或关系标签改字段（右侧才出编辑详情）；点节点只高亮他的连线（其余调暗）。
 * 2026-12-26 晚：右栏说明面板撤掉、默认不出右栏；标签沿线旋转排布，默认只显示核心放射线的标签。
 * 2026-12-26 深夜（用户：还是有点密集，按同类软件做法改）：
 *   - 默认只画「核心关系」（熟悉/亲近/亲密/生死之交/敌对），一般/疏远/空 弱关系默认收起，顶栏可切「全部关系」；
 *   - 点角色 = 进入局部图（聚焦）：只画这个人和他的直接关系人，顶部「← 返回全图」；
 *   - 连线按亲疏分档（越亲越粗越深，弱关系细而淡、不显示标签）；箭头默认不画，悬浮/选中/聚焦时才显示。
 *
 * 数据都在 project.json 的 relationGraph（core/relation-graph.js 负责归一与落盘）：
 *   { version: 1, positions: { [角色id]: { x, y } }, edges: [{ id, from, to, ...字段 }] }
 * 方向 A → B 有意义：称呼、面对对方时的习惯、信息差都属于起点 A，不是 B 的。
 *
 * 用原生 DOM + SVG，不引框架（CSP script-src 'self'）；主题色全走 CSS 变量，深浅色自动跟。
 */
import { ICONS } from './icons.js'
import { orderlyLayout, egoLayout, curveLabelAt } from './relation-layout.js'
import { closenessTier, isCoreRelation } from '../core/relation-closeness.js'

const FIELDS = [
  { key: 'kind', label: '关系类型', kind: 'input', max: 40, ph: '恋人 / 师徒 / 主仆 / 仇敌…', presets: ['恋人', '亲友', '师徒', '主仆', '盟友', '对手', '仇敌', '同门', '上下级', '利益交换', '暧昧', '单恋', '陌生'] },
  { key: 'closeness', label: '亲疏远近', kind: 'input', max: 40, ph: '疏远 / 一般 / 熟悉 / 亲近 / 亲密 / 生死之交', presets: ['疏远', '一般', '熟悉', '亲近', '亲密', '生死之交'] },
  { key: 'callName', label: '称呼', kind: 'input', max: 120, ph: 'A 平时怎么叫 B：晚晚 / 沈大人 / 喂（当面、背地都行）' },
  { key: 'habit', label: '面对对方时的习惯', kind: 'area', max: 400, ph: 'A 面对 B 时的语气、小动作、下意识反应' },
  { key: 'intimacy', label: '亲密与信任', kind: 'area', max: 400, ph: '两人之间的亲密关系程度、信任底线、能不能托付秘密' },
  { key: 'dynamic', label: '相处与主导', kind: 'area', max: 300, ph: '谁主导谁迁就、地位差、吵架谁先低头' },
  { key: 'history', label: '渊源与共同经历', kind: 'area', max: 500, ph: '怎么认识的、一起扛过什么事、关键旧账' },
  { key: 'secret', label: '信息差与隐瞒', kind: 'area', max: 400, ph: 'A 知道 B 什么秘密、或瞒着 B 什么（防角色全知视角）' },
  { key: 'tension', label: '雷区与潜在矛盾', kind: 'area', max: 400, ph: '什么话题不能碰、什么情况下会翻脸' },
  { key: 'chapter', label: '关系定格章节', kind: 'input', max: 40, ph: '如 C115（这份关系状态定格在哪一章）' },
]
const FIELD_KEYS = FIELDS.map((f) => f.key)
const SVG_NS = 'http://www.w3.org/2000/svg'

// 关系类别色阶：标签 = 深咖胶囊 + 一枚分类色点，跟「玫瑰色人物卡」一眼分开（2026-12-26 用户反馈颜色太像）
const TONE_DEFS = [
  { key: 'love', label: '情感', re: /恋|暧昧|婚|情侣|情深|暗恋|喜欢/ },
  { key: 'foe', label: '对手', re: /仇敌|宿敌|对手|死敌|仇人|竞争|敌对|矛盾/ },
  { key: 'hier', label: '上下级', re: /上下级|主仆|隶属|指挥|管辖|上级|下级|领导|责任|主从|从属|支配/ },
  { key: 'mentor', label: '师门', re: /师|徒|教官|导师|同门|师兄弟|师姐妹/ },
  { key: 'kin', label: '亲缘', re: /父|母|子|女|兄妹|姐弟|姐妹|兄弟情亲|家人|亲属|亲子|血缘|爷|孙/ },
  { key: 'ally', label: '盟友', re: /盟友|队友|伙伴|兄弟|室友|守护|同盟|战友|朋友|好友|同伴|同学/ },
]
const TONE_ORDER = ['love', 'kin', 'mentor', 'ally', 'hier', 'foe']
function toneOfKind(kind) {
  const k = String(kind || '')
  if (!k) return 'neutral'
  for (const t of TONE_DEFS) if (t.re.test(k)) return t.key
  return 'neutral'
}
const LEGEND_HTML = '<div class="cg-legend">' +
  TONE_ORDER.map((key) => {
    const d = TONE_DEFS.find((t) => t.key === key)
    return `<span class="cg-lg-item cg-tone-${key}"><i class="cg-lg-dot"></i>${d.label}</span>`
  }).join('') +
  '</div>'

const el = (tag, cls, text) => {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text != null) n.textContent = text
  return n
}
const roleOf = (c) => {
  const r = String(c?.role || '').trim()
  if (/^(次|配|sub)/i.test(r)) return 'sub'
  return 'main'
}
const roleLabel = (c) => (roleOf(c) === 'main' ? '主角' : '配角')
const edgeTag = (e) => [String(e?.kind || '').trim(), String(e?.closeness || '').trim()].filter(Boolean).join(' · ')

export function initCharGraph({ api, toast, getProjectId, loadCharacters, openCharacterCard }) {
  const host = document.querySelector('#char-graph')
  const btn = document.querySelector('#btn-char-graph')
  if (!host || !btn) return { open() {}, close() {}, refresh() {}, isOpen: () => false }

  // 键上的小图标（图标表里自画的 relation）
  const ic = btn.querySelector('.cg-ic')
  if (ic) ic.innerHTML = ICONS.relation || ''

  /* ─────────────── 铺骨架 ─────────────── */
  host.innerHTML =
    '<div class="cg-bar">' +
      '<button type="button" class="btn ghost mini cg-back">← 返回角色</button>' +
      '<span class="cg-title">角色关系网</span>' +
      '<span class="cg-count"></span>' +
      '<span class="cg-grow"></span>' +
      '<input class="cg-search" type="search" placeholder="找角色 / 高亮" aria-label="找角色" />' +
      '<select class="cg-filter" aria-label="筛选角色">' +
        '<option value="all">全部角色</option>' +
        '<option value="main">只看主要角色</option>' +
        '<option value="linked">只看有关系的</option>' +
      '</select>' +
      '<select class="cg-scope" aria-label="显示哪些关系" title="核心关系 = 熟悉 / 亲近 / 亲密 / 生死之交 / 敌对；一般 / 疏远 / 空 算弱关系">' +
        '<option value="core">核心关系</option>' +
        '<option value="all">全部关系</option>' +
      '</select>' +
      '<button type="button" class="btn ghost mini cg-labels" title="切换标签显示：重点（核心放射线）/ 全部 / 关">标签：重点</button>' +
      '<button type="button" class="btn ghost mini cg-layout">自动排列</button>' +
      '<button type="button" class="btn mini cg-new">＋ 新建关系</button>' +
    '</div>' +
    '<div class="cg-body">' +
      '<div class="cg-canvas">' +
        '<div class="cg-stage">' +
          '<svg class="cg-svg" aria-hidden="true"><g class="cg-edges"></g><path class="cg-temp" style="display:none" d=""></path><circle class="cg-temp-dot" r="4" style="display:none"></circle></svg>' +
          '<div class="cg-nodes"></div>' +
        '</div>' +
        '<div class="cg-zoombar">' +
          '<button type="button" data-z="out" title="缩小">−</button>' +
          '<span class="cg-zoom-val">100%</span>' +
          '<button type="button" data-z="in" title="放大">＋</button>' +
          '<button type="button" data-z="reset" title="把画布内容居中">居中</button>' +
        '</div>' +
        '<div class="cg-focusbar" hidden>' +
          '<button type="button" class="cg-focus-back">← 返回全图</button>' +
          '<span class="cg-focus-text"></span>' +
        '</div>' +
        LEGEND_HTML +
        '<div class="cg-hint">点角色进入局部图（只看他和直接关系人） · 点连线/标签改关系 · 滚轮缩放 · 中键拖动画布平移</div>' +
        '<div class="cg-empty" hidden></div>' +
      '</div>' +
      '<aside class="cg-side"></aside>' +
    '</div>'

  const q = (sel) => host.querySelector(sel)
  const els = {
    back: q('.cg-back'), title: q('.cg-title'), count: q('.cg-count'), search: q('.cg-search'),
    filter: q('.cg-filter'), scope: q('.cg-scope'), layout: q('.cg-layout'), labels: q('.cg-labels'), newBtn: q('.cg-new'),
    canvas: q('.cg-canvas'), stage: q('.cg-stage'), svg: q('.cg-svg'), edges: q('.cg-edges'),
    temp: q('.cg-temp'), tempDot: q('.cg-temp-dot'), nodes: q('.cg-nodes'), zoombar: q('.cg-zoombar'), zoomVal: q('.cg-zoom-val'),
    focusbar: q('.cg-focusbar'), focusBack: q('.cg-focus-back'), focusText: q('.cg-focus-text'),
    hint: q('.cg-hint'), empty: q('.cg-empty'), side: q('.cg-side'),
  }

  /* ─────────────── 状态 ─────────────── */
  let graph = { version: 1, positions: {}, edges: [] }
  let chars = []
  let opened = false
  let view = { x: 0, y: 0, k: 1 }
  let selectedNode = ''
  let selectedEdge = ''
  let draft = null
  let search = ''
  let filter = 'all'
  let scope = 'core' // 'core' = 默认只画核心关系（熟悉及以上/敌对）；'all' = 全部关系（含一般/疏远/空）
  let focusId = '' // 非空 = 局部图聚焦：只画这个人和他的直接关系人
  let focusPos = null // 聚焦时的临时坐标（不写回 project.json 里用户摆好的全图坐标）
  let saveTimer = 0
  let dirty = false
  let deleteArmed = 0
  let connecting = null // { from }
  let drag = null // { id, startX, startY, ox, oy, moved }
  let pan = null // { sx, sy, vx, vy, moved, edgeId? }
  let suppressClick = false
  // 缩放范围：最大放到 600%（原来 240%，密集区域放大后仍看不清），最小 30%
  const ZOOM_MIN = 0.3
  const ZOOM_MAX = 6
  let labelMode = 'major' // 标签显示：major=只显示核心放射线的标签（默认·干净）｜all=全部｜off=关

  // 同心圆新排布只自动迁移一次（旧位置是力导向排的，太乱）；按书分开记，别影响别的书
  const ORDERLY_FLAG = 'wl-cg-orderly-2'
  const orderlyKey = () => `${ORDERLY_FLAG}:${getProjectId() || ''}`
  const orderlyMigrated = () => { try { return localStorage.getItem(orderlyKey()) === '1' } catch { return true } }
  const markOrderlyMigrated = () => { try { localStorage.setItem(orderlyKey(), '1') } catch { /* 存不了就下次再排 */ } }

  const posOf = (id) => {
    if (focusPos && focusPos[id]) {
      const fp = focusPos[id]
      if (Number.isFinite(fp.x) && Number.isFinite(fp.y)) return fp
    }
    const p = graph.positions[id]
    return p && Number.isFinite(p.x) && Number.isFinite(p.y) ? p : null
  }
  // 聚焦时拖节点只改临时坐标（不污染全图布局）；平时才写回 project.json
  const setPos = (id, p) => {
    if (focusId && focusPos) focusPos[id] = p
    else graph.positions[id] = p
  }
  const edgeAllowed = (e) => scope === 'all' || isCoreRelation(e)
  const nameOf = (id) => chars.find((c) => c.id === id)?.name || String(id || '')
  const blankFields = () => Object.fromEntries(FIELD_KEYS.map((k) => [k, '']))

  /* ─────────────── 布局 ───────────────
     排布目标（2026-12-26 用户反馈「太密集了，默认不要挤在一起」）：
     - 节点之间留够空，不叠字、不叠盒子；
     - 互不相连的几拨角色分堆排，堆与堆之间留大间隔；
     - 打开默认就好看，不靠用户先点「自动排列」；
     - 默认视野不低于 62% 缩放（旧版一缩到 42%，字和线全糊在一起）。 */

  const NODE_PAD_X = 64
  const NODE_PAD_Y = 68

  function estSize(c) {
    const nm = String(c?.name || c?.id || '')
    return { w: Math.min(190, Math.max(96, nm.length * 13 + 64)), h: 36 }
  }

  /**
   * 矩形防重叠推开：两两盒子按宽高方向留 pad 间隔。
   * only 给了 Set 时只移动集合里的节点（保护用户摆好的位置）。
   */
  function separateNodes(list, { padX = NODE_PAD_X, padY = NODE_PAD_Y, only = null } = {}) {
    const items = list.map((c) => ({ id: c.id, pos: posOf(c.id), ...estSize(c) })).filter((x) => x.pos)
    for (let pass = 0; pass < 24; pass++) {
      let moved = false
      for (let i = 0; i < items.length; i++) {
        for (let j = i + 1; j < items.length; j++) {
          const a = items[i]
          const b = items[j]
          const aMove = !only || only.has(a.id)
          const bMove = !only || only.has(b.id)
          if (!aMove && !bMove) continue
          const pa = posOf(a.id)
          const pb = posOf(b.id)
          if (!pa || !pb) continue
          const hw = (a.w + b.w) / 2 + padX
          const hh = (a.h + b.h) / 2 + padY
          let dx = pa.x - pb.x
          let dy = pa.y - pb.y
          const ox = hw - Math.abs(dx)
          const oy = hh - Math.abs(dy)
          if (ox <= 0 || oy <= 0) continue
          if (Math.abs(dx) < 1e-3 && Math.abs(dy) < 1e-3) {
            // 完全重合时给一个确定的错开方向，避免除零
            dx = ((i + j) % 2 === 0 ? 1 : -1) * 40
            dy = 12
          }
          moved = true
          if (ox < oy) {
            const dir = dx >= 0 ? 1 : -1
            if (aMove && bMove) { pa.x += dir * (ox / 2); pb.x -= dir * (ox / 2) }
            else if (aMove) pa.x += dir * ox
            else pb.x -= dir * ox
          } else {
            const dir = dy >= 0 ? 1 : -1
            if (aMove && bMove) { pa.y += dir * (oy / 2); pb.y -= dir * (oy / 2) }
            else if (aMove) pa.y += dir * oy
            else pb.y -= dir * oy
          }
        }
      }
      if (!moved) break
    }
    for (const it of items) {
      const p = posOf(it.id)
      if (p) graph.positions[it.id] = { x: Math.round(p.x), y: Math.round(p.y) }
    }
  }

  /** 把可见角色按「有没有连线连通」拆成几拨（互不相干的几拨分开摆）。 */
  function componentsOf(list) {
    const ids = new Set(list.map((c) => c.id))
    const adj = new Map(list.map((c) => [c.id, new Set()]))
    for (const e of graph.edges) {
      if (!ids.has(e.from) || !ids.has(e.to)) continue
      adj.get(e.from).add(e.to)
      adj.get(e.to).add(e.from)
    }
    const seen = new Set()
    const comps = []
    for (const c of list) {
      if (seen.has(c.id)) continue
      const q = [c.id]
      seen.add(c.id)
      const comp = []
      while (q.length) {
        const id = q.shift()
        comp.push(list.find((x) => x.id === id))
        for (const nb of adj.get(id) || []) {
          if (!seen.has(nb)) { seen.add(nb); q.push(nb) }
        }
      }
      comps.push(comp)
    }
    return comps
  }

  /**
   * 完整排布（2026-12-26 20:38 用户反馈「排列还是太混乱，能不能摆得有规律一点」）：
   * 不再用力导向，改成确定性同心圆分层（算法在 relation-layout.js）——
   * 关系最多的核心钉在圆心，其余按关系条数由多到少一圈圈往外排，同一圈均匀等分；
   * 完全没关系的人整齐排在右侧网格。同一份数据每次排出来一模一样。
   */
  function layoutForList(list) {
    if (!Array.isArray(list) || !list.length) return
    const TONE_RANK = { love: 0, kin: 1, mentor: 2, ally: 3, hier: 4, foe: 5, neutral: 6 }
    // 每个角色跟圆心那条最强关系的类别 → 同类别的人在圆上相邻，形成「情感扇区/盟友扇区…」
    const groupOf = (id, hubId) => {
      let best = null
      let bestScore = -1
      for (const e of graph.edges) {
        const touch = (e.from === id && e.to === hubId) || (e.to === id && e.from === hubId)
        if (!touch) continue
        const score = 1 + (e.callName ? 1 : 0) + (e.closeness ? 1 : 0)
        if (score > bestScore) { bestScore = score; best = e }
      }
      return best ? (TONE_RANK[toneOfKind(best.kind)] ?? 6) : 6
    }
    const res = orderlyLayout(list, graph.edges, { groupOf })
    for (const [id, p] of Object.entries(res.positions)) graph.positions[id] = p
  }

  function ensurePositions() {
    const missing = chars.filter((c) => !posOf(c.id))
    if (!missing.length) return false
    const placed = chars.filter((c) => posOf(c.id))
    if (!placed.length) {
      // 第一次打开、还没有摆过位置：直接按整套排布来，绝不 170 人挤一个小圆
      layoutForList(chars)
      return true
    }
    let cx = 0
    let cy = 0
    for (const c of placed) { cx += graph.positions[c.id].x; cy += graph.positions[c.id].y }
    cx /= placed.length
    cy /= placed.length
    // 新补的角色：放在已有角色外围一圈（半径随人数长大），再只推自己、不碰老位置
    const R = Math.max(360, 140 * Math.sqrt(missing.length) + 120)
    missing.forEach((c, i) => {
      const ang = ((i + 0.5) / missing.length) * Math.PI * 2 - Math.PI / 2
      graph.positions[c.id] = { x: Math.round(cx + Math.cos(ang) * R), y: Math.round(cy + Math.sin(ang) * R) }
    })
    separateNodes(chars, { only: new Set(missing.map((c) => c.id)) })
    return true
  }

  /* ─────────────── 视图变换 ─────────────── */
  function renderZoom() {
    els.stage.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.k})`
    els.zoomVal.textContent = `${Math.round(view.k * 100)}%`
    els.canvas.classList.toggle('low-zoom', view.k < 0.5)
  }
  function centerView() {
    const rect = els.canvas.getBoundingClientRect()
    if (!rect.width || !rect.height) { view = { x: 0, y: 0, k: 1 }; renderZoom(); return }
    // 局部图（聚焦）：焦点钉在圆心 (0,0)，按关系人的圈半径把整张局部图缩放到刚好放得下
    if (focusId && focusPos) {
      let mx = 0
      let my = 0
      for (const p of Object.values(focusPos)) { mx = Math.max(mx, Math.abs(p.x)); my = Math.max(my, Math.abs(p.y)) }
      const fitW = (rect.width - 140) / Math.max(320, 2 * mx + 260)
      const fitH = (rect.height - 140) / Math.max(260, 2 * my + 170)
      const k = Math.max(ZOOM_MIN, Math.min(1.05, Math.min(fitW, fitH)))
      view = { x: rect.width / 2, y: rect.height / 2, k }
      renderZoom()
      return
    }
    const list = visibleChars()
    const all = list.map((c) => posOf(c.id)).filter(Boolean)
    if (!all.length) { view = { x: rect.width / 2, y: rect.height / 2, k: 1 }; renderZoom(); return }
    // 默认镜头对准「关系最多的核心角色」（通常就是主角），缩放保持在看得清字的比例（≥70%），
    // 不去为了把全部节点塞进一屏而缩成一小团 —— 周边角色想细看滚轮缩小 / 拖画布即可。
    const deg = new Map()
    const ids = new Set(list.map((c) => c.id))
    for (const e of visibleEdgesFor(list)) {
      if (!ids.has(e.from) || !ids.has(e.to)) continue
      deg.set(e.from, (deg.get(e.from) || 0) + 1)
      deg.set(e.to, (deg.get(e.to) || 0) + 1)
    }
    let hub = list[0]
    for (const c of list) if ((deg.get(c.id) || 0) > (deg.get(hub.id) || 0)) hub = c
    const hp = posOf(hub.id) || { x: 0, y: 0 }
    const k = Math.max(0.7, Math.min(1, Math.min(rect.width / 560, rect.height / 420)))
    view.k = k
    view.x = rect.width / 2 - hp.x * k
    view.y = rect.height / 2 - hp.y * k
    renderZoom()
  }
  const stagePoint = (e) => {
    const rect = els.canvas.getBoundingClientRect()
    return { x: (e.clientX - rect.left - view.x) / view.k, y: (e.clientY - rect.top - view.y) / view.k }
  }

  /* ─────────────── 筛选 / 渲染 ─────────────── */
  // 当前筛选下要画的角色：
  //   - 聚焦模式：只有焦点人物 + 他的直接关系人（局部图）；
  //   - 核心关系模式（默认）：只画至少有一条核心关系的角色（弱关系端点默认收起，不占画布）；
  //   - 全部关系模式：按 filter 筛选（全部 / 主要角色 / 有关系的）。
  function visibleChars() {
    const linked = new Set()
    for (const e of graph.edges) {
      if (!edgeAllowed(e)) continue
      linked.add(e.from)
      linked.add(e.to)
    }
    if (focusId) {
      const keep = new Set([focusId])
      for (const e of graph.edges) {
        if (!edgeAllowed(e)) continue
        if (e.from === focusId) keep.add(e.to)
        else if (e.to === focusId) keep.add(e.from)
      }
      return chars.filter((c) => keep.has(c.id))
    }
    return chars.filter((c) => {
      if (scope === 'core' && !linked.has(c.id)) return false
      if (filter === 'main') return roleOf(c) === 'main'
      if (filter === 'linked') return linked.has(c.id)
      return true
    })
  }

  // 当前要画的连线：先过「核心 / 全部」口径；聚焦模式下只画跟焦点人物直接相连的线（不再画关系人彼此之间的弦线，免得又织成网）。
  function visibleEdgesFor(list) {
    const ids = new Set(list.map((c) => c.id))
    return graph.edges.filter((e) => {
      if (!edgeAllowed(e)) return false
      if (!ids.has(e.from) || !ids.has(e.to)) return false
      if (focusId) return e.from === focusId || e.to === focusId
      return true
    })
  }

  /** 聚焦时的临时排布：焦点钉圆心，直接关系人按亲疏分圈。不写回 project.json。 */
  function computeFocusLayout() {
    if (!focusId) { focusPos = null; return }
    const nbrs = new Set([focusId])
    for (const e of graph.edges) {
      if (!edgeAllowed(e)) continue
      if (e.from === focusId) nbrs.add(e.to)
      else if (e.to === focusId) nbrs.add(e.from)
    }
    const list = chars.filter((c) => nbrs.has(c.id))
    const edges = graph.edges.filter((e) => edgeAllowed(e) && (e.from === focusId || e.to === focusId))
    const res = egoLayout(list, edges, focusId, { tierOf: closenessTier })
    focusPos = res.positions && Object.keys(res.positions).length ? res.positions : null
  }

  function enterFocus(id) {
    if (!chars.some((c) => c.id === id)) return
    focusId = id
    selectedNode = id
    selectedEdge = ''
    draft = null
    computeFocusLayout()
    render()
    centerView()
  }

  function exitFocus() {
    if (!focusId) return
    focusId = ''
    focusPos = null
    selectedNode = ''
    selectedEdge = ''
    draft = null
    render()
    centerView()
  }

  const EDGE_GAP = 4
  const ARROW_LEN = 12
  const ARROW_HALF = 5.2

  /** 节点实际外框（按 DOM 量，拿不到就按默认尺寸估）。 */
  function nodeSizeOf(id) {
    const n = els.nodes.querySelector(`.cg-node[data-id="${CSS.escape(id)}"]`)
    if (n && n.offsetWidth > 0 && n.offsetHeight > 0) return { w: n.offsetWidth, h: n.offsetHeight }
    return { w: 104, h: 34 }
  }

  /** 从节点中心朝 toward 方向射线，落在节点边框外 EDGE_GAP 像素处 —— 连线刚好贴住节点边。 */
  function anchorOf(center, size, toward) {
    const dx = toward.x - center.x
    const dy = toward.y - center.y
    const len = Math.hypot(dx, dy) || 1
    const ux = dx / len
    const uy = dy / len
    const hw = size.w / 2
    const hh = size.h / 2
    const tx = Math.abs(ux) > 1e-4 ? hw / Math.abs(ux) : Infinity
    const ty = Math.abs(uy) > 1e-4 ? hh / Math.abs(uy) : Infinity
    const t = Math.min(tx, ty) + EDGE_GAP
    return { x: center.x + ux * t, y: center.y + uy * t }
  }

  /**
   * 三次贝塞尔连线。
   * bend 永远是「行进方向左手侧」的弯曲量：A→B 和 B→A 两条反向弧因此天然分在弦的两侧，
   * 不再叠成同一条（旧版用 from<to 判左右，正反两条的弯向反而抵消了）。
   * 双向时两端锚点再沿法线错开一点，两个箭头不挤在同一个点上。
   */
  function edgeGeometry(a, b, both, fromId, toId) {
    let p0 = anchorOf(a, nodeSizeOf(fromId), b)
    let p3 = anchorOf(b, nodeSizeOf(toId), a)
    const dx0 = p3.x - p0.x
    const dy0 = p3.y - p0.y
    const dist0 = Math.hypot(dx0, dy0)
    if (dist0 < 4) return null
    if (both) {
      const off = 5
      const nx0 = -dy0 / dist0
      const ny0 = dx0 / dist0
      p0 = { x: p0.x + nx0 * off, y: p0.y + ny0 * off }
      p3 = { x: p3.x + nx0 * off, y: p3.y + ny0 * off }
    }
    const dx = p3.x - p0.x
    const dy = p3.y - p0.y
    const dist = Math.hypot(dx, dy) || 1
    const nx = -dy / dist
    const ny = dx / dist
    const bend = both
      ? Math.max(24, Math.min(44, dist * 0.16))
      : Math.max(6, Math.min(14, dist * 0.045))
    const c1 = { x: p0.x + dx / 3 + nx * bend, y: p0.y + dy / 3 + ny * bend }
    const c2 = { x: p0.x + (dx * 2) / 3 + nx * bend, y: p0.y + (dy * 2) / 3 + ny * bend }
    const mid = {
      x: (p0.x + 3 * c1.x + 3 * c2.x + p3.x) / 8,
      y: (p0.y + 3 * c1.y + 3 * c2.y + p3.y) / 8,
    }
    // 终点切线 → 箭头朝向；线身提前收在箭头底部，不戳出尖端
    let tx = p3.x - c2.x
    let ty = p3.y - c2.y
    const tl = Math.hypot(tx, ty) || 1
    tx /= tl
    ty /= tl
    const px = -ty
    const py = tx
    const lineEnd = { x: p3.x - tx * (ARROW_LEN - 2), y: p3.y - ty * (ARROW_LEN - 2) }
    const base = { x: p3.x - tx * ARROW_LEN, y: p3.y - ty * ARROW_LEN }
    const arrow = [
      `${p3.x.toFixed(1)},${p3.y.toFixed(1)}`,
      `${(base.x + px * ARROW_HALF).toFixed(1)},${(base.y + py * ARROW_HALF).toFixed(1)}`,
      `${(base.x - px * ARROW_HALF).toFixed(1)},${(base.y - py * ARROW_HALF).toFixed(1)}`,
    ].join(' ')
    const f = (v) => v.toFixed(1)
    const d = `M ${f(p0.x)} ${f(p0.y)} C ${f(c1.x)} ${f(c1.y)} ${f(c2.x)} ${f(c2.y)} ${f(lineEnd.x)} ${f(lineEnd.y)}`
    const hitD = `M ${f(p0.x)} ${f(p0.y)} C ${f(c1.x)} ${f(c1.y)} ${f(c2.x)} ${f(c2.y)} ${f(p3.x)} ${f(p3.y)}`
    return { d, hitD, mid, arrow, p0, c1, c2, p3 }
  }

  function labelMetrics(txt) {
    let textW = 0
    for (const ch of String(txt)) textW += ch.charCodeAt(0) > 0x2e80 ? 12 : 6.8
    textW = Math.ceil(textW)
    // 左 9px 留白 + 色点(约 7px) + 6px 间隔 + 文字 + 右 11px 内边距
    return { textW, w: Math.max(52, textW + 33) }
  }

  function renderEdges(list = visibleChars()) {
    const ids = new Set(list.map((c) => c.id))
    const visible = visibleEdgesFor(list)
    const pairs = new Set(graph.edges.map((e) => `${e.from}→${e.to}`))
    els.edges.innerHTML = ''
    const mkPath = (cls, d) => {
      const p = document.createElementNS(SVG_NS, 'path')
      p.setAttribute('class', cls)
      p.setAttribute('d', d)
      return p
    }
    const vdeg = new Map()
    for (const e of visible) { vdeg.set(e.from, (vdeg.get(e.from) || 0) + 1); vdeg.set(e.to, (vdeg.get(e.to) || 0) + 1) }
    let hubId = ''
    let hubDeg = -1
    for (const [id, d] of vdeg) if (d > hubDeg) { hubDeg = d; hubId = id }
    const dimOthers = Boolean(selectedEdge || selectedNode)
    const frag = document.createDocumentFragment()
    for (const e of visible) {
      const a = posOf(e.from)
      const b = posOf(e.to)
      if (!a || !b) continue
      const both = pairs.has(`${e.to}→${e.from}`)
      const geom = edgeGeometry(a, b, both, e.from, e.to)
      if (!geom) continue
      const isOn = selectedEdge === e.id
      const near = Boolean(selectedNode) && (e.from === selectedNode || e.to === selectedNode)
      const dim = selectedEdge ? e.id !== selectedEdge : (dimOthers && selectedNode ? !near : false)
      const tier = closenessTier(e)
      const g = document.createElementNS(SVG_NS, 'g')
      g.setAttribute('class', `cg-edge cg-tone-${toneOfKind(e.kind)} tier-${tier}` + (tier === 0 ? ' weak' : '') + (isOn ? ' on' : '') + (near ? ' near' : '') + (dim ? ' dim' : ''))
      g.dataset.id = e.id
      const hit = mkPath('cg-edge-hit', geom.hitD)
      const line = mkPath('cg-edge-line', geom.d)
      const arrow = document.createElementNS(SVG_NS, 'polygon')
      arrow.setAttribute('class', 'cg-edge-arrow')
      arrow.setAttribute('points', geom.arrow)
      g.append(hit, line, arrow)
      // 重点标签：跟核心人物相连的线；「全部关系」模式下只给核心关系（tier>0）标字，弱关系不标字免得满屏小胶囊
      const isMajor = (e.from === hubId || e.to === hubId) && (visible.length <= 28 || tier > 0)
      // 弱关系（一般/疏远/空）连标签 DOM 都不建，切「全部关系」时才不会平白多出几百个隐藏胶囊
      if (labelMode !== 'off' && tier > 0) {
        const rawKind = String(e.kind || '').trim() || String(e.closeness || '').trim()
        const txt = rawKind ? (rawKind.length > 8 ? `${rawKind.slice(0, 8)}…` : rawKind) : '关系'
        const m = labelMetrics(txt)
        // 标签沿线排（旋转到与线的切线一致），放在线身 62% 处；标签的文字顺着线走，
        // 横向只占一个字的高度，不会一堆标签挤在圆心附近叠成一团。
        const span = Math.hypot(b.x - a.x, b.y - a.y) || 1
        // 核心放射出去的长线：标签放在靠近终点、两圈之间的空档（离终点 170px 内），别压节点圈；
        // 非核心之间的弦线：按边 id 散开落点（0.34~0.64），避免同一个节点旁边堆一摞标签。
        let tPos
        if (e.from === hubId || e.to === hubId) {
          tPos = Math.max(0.38, Math.min(0.8, 1 - Math.min(170, span * 0.34) / span))
          // 反向（指向核心）的线：同样把标签放到外圈那头，别都堆到圆心
          if (e.to === hubId) tPos = 1 - tPos
        } else {
          let h = 0
          for (const ch of String(e.id || '')) h = (h * 31 + ch.charCodeAt(0)) & 0xffff
          tPos = 0.34 + (h % 7) * 0.05
        }
        // 双向的两条弧：反向那条标签再往回收一点，两条标签错开不打架
        if (both && String(e.from) > String(e.to)) tPos *= 0.86
        const at = curveLabelAt(geom, tPos)
        const label = document.createElementNS(SVG_NS, 'g')
        label.setAttribute('class', 'cg-edge-label' + (labelMode === 'major' && !isMajor ? ' minor' : ''))
        label.setAttribute('transform', `translate(${at.x.toFixed(1)} ${at.y.toFixed(1)}) rotate(${at.deg.toFixed(1)})`)
        const rect = document.createElementNS(SVG_NS, 'rect')
        const x0 = -m.w / 2
        rect.setAttribute('x', x0.toFixed(1))
        rect.setAttribute('y', '-10')
        rect.setAttribute('width', String(m.w))
        rect.setAttribute('height', '20')
        rect.setAttribute('rx', '10')
        const dot = document.createElementNS(SVG_NS, 'circle')
        dot.setAttribute('class', 'cg-edge-dot')
        dot.setAttribute('cx', (x0 + 11).toFixed(1))
        dot.setAttribute('cy', '0')
        dot.setAttribute('r', '3.2')
        const text = document.createElementNS(SVG_NS, 'text')
        text.setAttribute('x', (x0 + 18 + m.textW / 2).toFixed(1))
        text.setAttribute('y', '0.5')
        text.setAttribute('text-anchor', 'middle')
        text.setAttribute('dominant-baseline', 'central')
        text.textContent = txt
        const tip = document.createElementNS(SVG_NS, 'title')
        tip.textContent = [String(e.kind || '').trim(), String(e.closeness || '').trim(), e.callName ? `称呼：${e.callName}` : ''].filter(Boolean).join(' · ') || txt
        label.append(rect, dot, text, tip)
        g.appendChild(label)
      }
      frag.appendChild(g)
    }
    els.edges.appendChild(frag)
  }

  function render() {
    const list = visibleChars()
    const edgesNow = visibleEdgesFor(list)
    const coreEdges = graph.edges.filter(isCoreRelation)
    const coreIds = new Set()
    for (const e of coreEdges) { coreIds.add(e.from); coreIds.add(e.to) }
    if (focusId) {
      els.count.textContent = `局部图：${nameOf(focusId)} · ${edgesNow.length} 条${scope === 'core' ? '核心' : ''}关系`
    } else if (scope === 'core') {
      els.count.textContent = `核心 ${coreIds.size} 人 · ${coreEdges.length} 条关系（共 ${chars.length} 人 / ${graph.edges.length} 条）`
    } else {
      els.count.textContent = `${chars.length} 个角色 · ${graph.edges.length} 条关系`
    }
    // 顶栏「核心 / 全部」下拉把条数写出来，一眼知道收起了多少
    if (els.scope && els.scope.options && els.scope.options.length >= 2) {
      els.scope.options[0].textContent = `核心关系（${coreEdges.length}）`
      els.scope.options[1].textContent = `全部关系（${graph.edges.length}）`
    }
    if (els.focusbar) {
      els.focusbar.hidden = !focusId
      if (focusId && els.focusText) {
        els.focusText.textContent = `只看「${nameOf(focusId)}」和他的 ${edgesNow.length} 条${scope === 'core' ? '核心' : ''}关系 · 点其他角色可切过去`
      }
    }
    const ids = new Set(list.map((c) => c.id))
    const deg = new Map()
    for (const e of edgesNow) {
      deg.set(e.from, (deg.get(e.from) || 0) + 1)
      deg.set(e.to, (deg.get(e.to) || 0) + 1)
    }
    const kw = search.trim().toLowerCase()
    els.nodes.innerHTML = ''
    for (const c of list) {
      const p = posOf(c.id) || { x: 0, y: 0 }
      const node = el('div', 'cg-node' + (selectedNode === c.id ? ' on' : ''))
      node.dataset.id = c.id
      node.dataset.role = roleOf(c)
      node.style.transform = `translate(${p.x}px, ${p.y}px) translate(-50%, -50%)`
      if (kw && !(String(c.name || '').toLowerCase().includes(kw) || String(c.id).toLowerCase() === kw)) node.classList.add('dim')
      node.innerHTML =
        '<span class="cg-node-dot"></span><span class="cg-node-name"></span><span class="cg-node-role"></span>' +
        '<span class="cg-node-relcount"></span><span class="cg-port" title="按住拖到另一个角色上，建立关系"></span>'
      node.querySelector('.cg-node-name').textContent = c.name || c.id
      node.querySelector('.cg-node-role').textContent = roleLabel(c)
      const rc = node.querySelector('.cg-node-relcount')
      const n = deg.get(c.id) || 0
      rc.textContent = String(n)
      rc.classList.toggle('zero', !n)
      els.nodes.appendChild(node)
    }
    renderEdges(list)
    renderZoom()
    renderSide()
    els.empty.hidden = list.length > 0
    if (!list.length) {
      els.empty.textContent = chars.length ? '当前筛选下没有角色（换个筛选看看）' : '这本书还没有角色。先回角色页新建角色，再回来连关系网。'
    }
  }

  function moveNodeDom(id) {
    const p = posOf(id)
    if (!p) return
    const node = els.nodes.querySelector(`.cg-node[data-id="${CSS.escape(id)}"]`)
    if (node) node.style.transform = `translate(${p.x}px, ${p.y}px) translate(-50%, -50%)`
  }

  /* ─────────────── 右侧面板 ───────────────
     2026-12-26 20:41 用户要求：右栏那段说明描述不要了，
     只有点中线条/标签（或点「＋新建关系」）才出对应的编辑详情；其余时候画布占满整宽。 */
  function renderSide() {
    els.side.innerHTML = ''
    const show = Boolean(draft)
    els.side.hidden = !show
    const body = host.querySelector('.cg-body')
    if (body) body.classList.toggle('no-side', !show)
    if (!show) return
    renderEditor()
  }

  function blankDraft() {
    const d = { id: '', from: '', to: '', bidirectional: false, reverseCallName: '' }
    for (const k of FIELD_KEYS) d[k] = ''
    return d
  }

  function openEdgeEditor(edgeId, prefill = {}) {
    deleteArmed = 0
    if (edgeId) {
      const e = graph.edges.find((x) => x.id === edgeId)
      if (!e) return
      const d = blankDraft()
      d.id = e.id
      d.from = e.from
      d.to = e.to
      for (const k of FIELD_KEYS) d[k] = String(e[k] || '')
      draft = d
      selectedEdge = e.id
      selectedNode = ''
      render()
      return
    }
    const from = prefill.from || ''
    const to = prefill.to || ''
    if (from && to) {
      const exist = graph.edges.find((x) => x.from === from && x.to === to)
      if (exist) { openEdgeEditor(exist.id); return }
    }
    const d = blankDraft()
    d.from = from
    d.to = to
    draft = d
    selectedEdge = ''
    selectedNode = ''
    render()
  }

  function renderEditor() {
    const d = draft
    const box = el('div', 'cg-side-inner cg-editor')
    const head = el('div', 'cg-side-head')
    head.appendChild(el('div', 'cg-side-name', d.id ? '编辑关系' : '新建关系'))
    box.appendChild(head)

    const selFrom = el('select', 'cg-select')
    const selTo = el('select', 'cg-select')
    const fillSelect = (sel, val) => {
      sel.innerHTML = ''
      const o0 = document.createElement('option')
      o0.value = ''
      o0.textContent = '选角色…'
      sel.appendChild(o0)
      for (const c of chars) {
        const o = document.createElement('option')
        o.value = c.id
        o.textContent = c.name || c.id
        sel.appendChild(o)
      }
      sel.value = val || ''
    }
    fillSelect(selFrom, d.from)
    fillSelect(selTo, d.to)
    const row = el('div', 'cg-form-row')
    const fFrom = el('div', 'cg-field')
    fFrom.style.flex = '1 1 0'
    fFrom.appendChild(el('div', 'cg-field-label', '起点角色（A）'))
    fFrom.appendChild(selFrom)
    const fTo = el('div', 'cg-field')
    fTo.style.flex = '1 1 0'
    fTo.appendChild(el('div', 'cg-field-label', '终点角色（B）'))
    fTo.appendChild(selTo)
    const swap = el('button', 'btn ghost mini cg-swap', '⇄')
    swap.type = 'button'
    swap.title = '换方向（A ↔ B）'
    swap.onclick = () => {
      const t = d.from
      d.from = d.to
      d.to = t
      fillSelect(selFrom, d.from)
      fillSelect(selTo, d.to)
      syncLineNote()
    }
    row.append(fFrom, swap, fTo)
    box.appendChild(row)
    // 明确写出「正在改的是哪条线上的关系」：一个角色往往连了好几条线，
    // 光看点开的表单分不清改的是哪一段，这里把方向写死显示出来。
    const lineNote = el('div', 'cg-editing-line')
    const syncLineNote = () => {
      const aName = nameOf(d.from || '') || '（没选）'
      const bName = nameOf(d.to || '') || '（没选）'
      lineNote.textContent = `正在编辑这条关系：「${aName}」 → 「${bName}」（要改别的，直接点画布上那根线）`
    }
    syncLineNote()
    box.appendChild(lineNote)
    box.appendChild(el('div', 'cg-note', '箭头 A → B：称呼、面对对方时的习惯、信息差都属于起点 A，不是 B 的。'))
    selFrom.onchange = () => { d.from = selFrom.value; syncLineNote() }
    selTo.onchange = () => { d.to = selTo.value; syncLineNote() }

    for (const f of FIELDS) {
      const wrap = el('div', 'cg-field')
      wrap.appendChild(el('div', 'cg-field-label', f.label))
      const ctl = document.createElement(f.kind === 'area' ? 'textarea' : 'input')
      ctl.className = f.kind === 'area' ? 'cg-area' : 'cg-input'
      if (f.kind === 'area') ctl.rows = 2
      ctl.maxLength = f.max || 400
      ctl.placeholder = f.ph || ''
      ctl.value = d[f.key] || ''
      ctl.oninput = () => { d[f.key] = ctl.value }
      wrap.appendChild(ctl)
      if (f.presets) {
        const chips = el('div', 'cg-chips')
        for (const p of f.presets) {
          const ch = el('button', 'cg-chip' + (d[f.key] === p ? ' on' : ''), p)
          ch.type = 'button'
          ch.onclick = () => {
            d[f.key] = d[f.key] === p ? '' : p
            ctl.value = d[f.key]
            for (const x of chips.children) x.classList.toggle('on', x.textContent === d[f.key])
          }
          chips.appendChild(ch)
        }
        wrap.appendChild(chips)
      }
      box.appendChild(wrap)
    }

    if (!d.id) {
      const chkRow = el('label', 'cg-check')
      const chk = document.createElement('input')
      chk.type = 'checkbox'
      chk.checked = !!d.bidirectional
      const revWrap = el('div', 'cg-field')
      chk.onchange = () => {
        d.bidirectional = chk.checked
        revWrap.hidden = !chk.checked
      }
      chkRow.appendChild(chk)
      chkRow.appendChild(document.createTextNode('同时建立反向关系（B → A），反向称呼：'))
      box.appendChild(chkRow)
      revWrap.hidden = !d.bidirectional
      const revIn = el('input', 'cg-input')
      revIn.placeholder = 'B 怎么叫 A，如「师父」「小李」'
      revIn.maxLength = 120
      revIn.value = d.reverseCallName || ''
      revIn.oninput = () => { d.reverseCallName = revIn.value }
      revWrap.appendChild(revIn)
      box.appendChild(revWrap)
    }

    const foot = el('div', 'cg-foot-btns')
    const saveBtn = el('button', 'btn mini', '保存关系')
    saveBtn.type = 'button'
    saveBtn.onclick = () => { void commitDraft() }
    foot.appendChild(saveBtn)
    if (d.id) {
      const delBtn = el('button', 'btn ghost mini cg-del', '删除这条关系')
      delBtn.type = 'button'
      delBtn.onclick = () => {
        if (!deleteArmed) {
          deleteArmed = 1
          delBtn.classList.add('armed')
          delBtn.textContent = '再点一次确认删除'
          setTimeout(() => {
            deleteArmed = 0
            delBtn.classList.remove('armed')
            delBtn.textContent = '删除这条关系'
          }, 2500)
          return
        }
        void removeEdge(d.id)
      }
      foot.appendChild(delBtn)
    }
    const cancelBtn = el('button', 'btn ghost mini', '取消')
    cancelBtn.type = 'button'
    cancelBtn.onclick = () => { draft = null; selectedEdge = ''; render() }
    foot.appendChild(cancelBtn)
    box.appendChild(foot)
    els.side.appendChild(box)
  }

  /* ─────────────── 增删改 ─────────────── */
  async function commitDraft() {
    const d = draft
    if (!d) return
    if (!d.from || !d.to) { toast('起点和终点都要选角色', 'warn'); return }
    if (d.from === d.to) { toast('起点和终点不能是同一个角色', 'warn'); return }
    if (!chars.some((c) => c.id === d.from) || !chars.some((c) => c.id === d.to)) { toast('角色不在了，重新选一下', 'warn'); return }
    const fields = blankFields()
    for (const f of FIELDS) fields[f.key] = String(d[f.key] || '').trim().slice(0, f.max || 400)
    const wasEdit = Boolean(d.id)
    if (d.id) {
      const at = graph.edges.findIndex((e) => e.id === d.id)
      if (at >= 0) graph.edges[at] = { ...graph.edges[at], ...fields, updatedAt: Date.now() }
    } else {
      const exist = graph.edges.find((e) => e.from === d.from && e.to === d.to)
      if (exist) Object.assign(exist, fields, { updatedAt: Date.now() })
      else graph.edges.push({ id: `rel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, from: d.from, to: d.to, ...fields, updatedAt: Date.now() })
      if (d.bidirectional) {
        const revFields = blankFields()
        revFields.kind = fields.kind
        revFields.callName = String(d.reverseCallName || '').trim().slice(0, 120)
        const revExist = graph.edges.find((e) => e.from === d.to && e.to === d.from)
        if (revExist) Object.assign(revExist, revFields, { updatedAt: Date.now() })
        else graph.edges.push({ id: `rel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, from: d.to, to: d.from, ...revFields, updatedAt: Date.now() })
      }
    }
    const fromId = d.from
    draft = null
    selectedEdge = ''
    selectedNode = fromId
    render()
    await persistNow()
    toast(wasEdit ? '关系已保存' : '关系已建立')
  }

  async function removeEdge(id) {
    if (!graph.edges.some((x) => x.id === id)) return
    graph.edges = graph.edges.filter((x) => x.id !== id)
    draft = null
    selectedEdge = ''
    render()
    await persistNow()
    toast('已删除这条关系')
  }

  /* ─────────────── 存盘 ─────────────── */
  function scheduleSave(delay = 450) {
    dirty = true
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => { void persistNow() }, delay)
  }
  async function persistNow() {
    clearTimeout(saveTimer)
    const pid = getProjectId()
    if (!pid) return
    try {
      const r = await api.relationGraphSave(pid, { version: 1, positions: graph.positions, edges: graph.edges })
      if (r && r.ok === false) throw new Error(r.error || '保存失败')
      const saved = r?.data ?? r
      if (saved && Array.isArray(saved.edges)) {
        graph = { version: 1, positions: saved.positions || {}, edges: saved.edges || [] }
      }
      dirty = false
    } catch (e) {
      toast(`关系网保存失败：${e?.message || e}`, 'error')
    }
  }

  /* ─────────────── 连线拖拽临时线 ─────────────── */
  function updateTempLine(fromId, px, py) {
    const a = posOf(fromId)
    if (!a) return
    const p0 = anchorOf(a, nodeSizeOf(fromId), { x: px, y: py })
    const dx = px - p0.x
    const dy = py - p0.y
    const dist = Math.hypot(dx, dy) || 1
    const nx = -dy / dist
    const ny = dx / dist
    const bend = Math.min(24, dist * 0.1)
    const cx = (p0.x + px) / 2 + nx * bend
    const cy = (p0.y + py) / 2 + ny * bend
    els.temp.setAttribute('d', `M ${p0.x.toFixed(1)} ${p0.y.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${px.toFixed(1)} ${py.toFixed(1)}`)
    els.temp.style.display = ''
    if (els.tempDot) {
      els.tempDot.setAttribute('cx', px.toFixed(1))
      els.tempDot.setAttribute('cy', py.toFixed(1))
      els.tempDot.style.display = ''
    }
  }
  function hideTempLine() {
    els.temp.style.display = 'none'
    if (els.tempDot) els.tempDot.style.display = 'none'
    for (const n of els.nodes.querySelectorAll('.cg-node.drop')) n.classList.remove('drop')
  }
  const capture = (e) => { try { els.canvas.setPointerCapture(e.pointerId) } catch { /* 拿不到就算了 */ } }
  const releaseClick = () => {
    suppressClick = true
    setTimeout(() => { suppressClick = false }, 60)
  }

  /* ─────────────── 指针交互 ─────────────── */
  // 中键默认会触发浏览器的「自动滚动」圆盘，拦掉
  els.canvas.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault() })
  els.canvas.addEventListener('auxclick', (e) => { if (e.button === 1) e.preventDefault() })
  els.canvas.addEventListener('pointerdown', (e) => {
    // 中键（滚轮键）：不管按在连线、标签、角色还是空白上，一律是拖动画布平移。
    // 中间区域线太密，左键几乎按不到空白，中键不受命中的元素影响，随时能把画布拖走。
    if (e.button === 1) {
      e.preventDefault()
      pan = { sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y, moved: false }
      els.canvas.classList.add('panning')
      capture(e)
      return
    }
    if (e.button !== 0) return
    const port = e.target.closest?.('.cg-port')
    const nodeEl = e.target.closest?.('.cg-node')
    const edgeEl = e.target.closest?.('.cg-edge')
    if (port && nodeEl) {
      e.preventDefault()
      connecting = { from: nodeEl.dataset.id }
      const pt = stagePoint(e)
      updateTempLine(connecting.from, pt.x, pt.y)
      capture(e)
      return
    }
    if (nodeEl && e.altKey) {
      e.preventDefault()
      connecting = { from: nodeEl.dataset.id }
      const pt = stagePoint(e)
      updateTempLine(connecting.from, pt.x, pt.y)
      capture(e)
      return
    }
    if (nodeEl) {
      e.preventDefault()
      const id = nodeEl.dataset.id
      const p = posOf(id)
      if (!p) return
      drag = { id, startX: e.clientX, startY: e.clientY, ox: p.x, oy: p.y, moved: false }
      capture(e)
      return
    }
    if (edgeEl) {
      // 左键按在线上：不拖动 = 点线打开编辑；拖过阈值 = 顺手平移画布（密集处也能拖走）
      e.preventDefault()
      pan = { sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y, moved: false, edgeId: edgeEl.dataset.id || '' }
      els.canvas.classList.add('panning')
      capture(e)
      return
    }
    e.preventDefault()
    pan = { sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y, moved: false }
    els.canvas.classList.add('panning')
    capture(e)
  })

  els.canvas.addEventListener('pointermove', (e) => {
    if (connecting) {
      const pt = stagePoint(e)
      updateTempLine(connecting.from, pt.x, pt.y)
      // 拖到哪个角色上，那个节点亮一下，松手就建关系
      const under = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('.cg-node')
      const dropId = under?.dataset?.id && under.dataset.id !== connecting.from ? under.dataset.id : ''
      for (const n of els.nodes.querySelectorAll('.cg-node.drop')) {
        if (n.dataset.id !== dropId) n.classList.remove('drop')
      }
      if (dropId && under) under.classList.add('drop')
      return
    }
    if (drag) {
      const dx = (e.clientX - drag.startX) / view.k
      const dy = (e.clientY - drag.startY) / view.k
      if (!drag.moved && Math.abs(e.clientX - drag.startX) + Math.abs(e.clientY - drag.startY) > 3) drag.moved = true
      if (drag.moved) {
        setPos(drag.id, { x: Math.round(drag.ox + dx), y: Math.round(drag.oy + dy) })
        moveNodeDom(drag.id)
        renderEdges()
      }
      return
    }
    if (pan) {
      const dx = e.clientX - pan.sx
      const dy = e.clientY - pan.sy
      if (!pan.moved && Math.abs(dx) + Math.abs(dy) > 2) pan.moved = true
      if (pan.moved) {
        view.x = pan.vx + dx
        view.y = pan.vy + dy
        renderZoom()
      }
    }
  })

  els.canvas.addEventListener('pointerup', (e) => {
    if (connecting) {
      const c = connecting
      connecting = null
      hideTempLine()
      releaseClick()
      const under = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('.cg-node')
      const targetId = under?.dataset?.id || ''
      if (targetId && targetId !== c.from) openEdgeEditor(null, { from: c.from, to: targetId })
      return
    }
    if (drag) {
      const moved = drag.moved
      const id = drag.id
      drag = null
      if (moved) {
        if (!focusId) scheduleSave()
        releaseClick()
      } else {
        // 点角色 = 进入局部图（聚焦）：只画他和直接关系人；再点同一个（或点空白 / 返回全图）退出
        releaseClick()
        if (focusId === id) exitFocus()
        else enterFocus(id)
      }
      return
    }
    if (pan) {
      const { moved, edgeId } = pan
      pan = null
      els.canvas.classList.remove('panning')
      if (moved) {
        releaseClick()
      } else if (edgeId) {
        // 左键点在线上没拖动：打开这段关系的编辑（不用等 click，指针捕获后 click 目标可能变成画布）
        releaseClick()
        openEdgeEditor(edgeId)
      }
    }
  })
  els.canvas.addEventListener('pointercancel', () => {
    connecting = null
    drag = null
    pan = null
    hideTempLine()
    els.canvas.classList.remove('panning')
  })

  els.canvas.addEventListener('click', (e) => {
    if (suppressClick) return
    const edgeEl = e.target.closest?.('.cg-edge')
    if (edgeEl) { openEdgeEditor(edgeEl.dataset.id); return }
    if (e.target.closest?.('.cg-node')) return
    if (e.target.closest?.('.cg-zoombar') || e.target.closest?.('.cg-hint') || e.target.closest?.('.cg-focusbar') || e.target.closest?.('.cg-legend')) return
    // 点空白：退出局部图（若在聚焦），并取消选中
    if (focusId) { exitFocus(); return }
    if (selectedNode || selectedEdge || draft) {
      selectedNode = ''
      selectedEdge = ''
      draft = null
      render()
    }
  })

  els.canvas.addEventListener('wheel', (e) => {
    e.preventDefault()
    const rect = els.canvas.getBoundingClientRect()
    const mx = e.clientX - rect.left
    const my = e.clientY - rect.top
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12
    const k2 = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, view.k * factor))
    if (k2 === view.k) return
    view.x = mx - ((mx - view.x) / view.k) * k2
    view.y = my - ((my - view.y) / view.k) * k2
    view.k = k2
    renderZoom()
  }, { passive: false })

  els.zoombar.addEventListener('click', (e) => {
    const b = e.target.closest('button')
    if (!b) return
    const z = b.dataset.z
    if (z === 'reset') { centerView(); return }
    const rect = els.canvas.getBoundingClientRect()
    const cx = rect.width / 2
    const cy = rect.height / 2
    const k2 = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, view.k * (z === 'in' ? 1.25 : 1 / 1.25)))
    view.x = cx - ((cx - view.x) / view.k) * k2
    view.y = cy - ((cy - view.y) / view.k) * k2
    view.k = k2
    renderZoom()
  })

  /* ─────────────── 顶栏 ─────────────── */
  els.back.onclick = () => close()
  els.search.oninput = () => { search = els.search.value || ''; render() }
  els.search.onkeydown = (e) => {
    if (e.key !== 'Enter') return
    const kw = (els.search.value || '').trim().toLowerCase()
    if (!kw) return
    const hit = chars.find((c) => String(c.name || '').toLowerCase() === kw) || chars.find((c) => String(c.name || '').toLowerCase().includes(kw))
    if (hit) { e.preventDefault(); enterFocus(hit.id) }
  }
  els.filter.onchange = () => { filter = els.filter.value; render() }
  els.scope.onchange = () => {
    scope = els.scope.value === 'all' ? 'all' : 'core'
    // 选中的线被收起了（切到核心关系时选中的是弱关系）→ 把右栏编辑一起关掉
    if (selectedEdge && scope === 'core') {
      const se = graph.edges.find((x) => x.id === selectedEdge)
      if (se && !isCoreRelation(se)) { selectedEdge = ''; draft = null }
    }
    if (focusId) computeFocusLayout()
    render()
    centerView()
  }
  els.focusBack.onclick = () => exitFocus()
  els.labels.onclick = () => {
    labelMode = labelMode === 'major' ? 'all' : labelMode === 'all' ? 'off' : 'major'
    els.labels.textContent = labelMode === 'major' ? '标签：重点' : labelMode === 'all' ? '标签：全部' : '标签：关'
    renderEdges()
  }
  els.layout.onclick = () => {
    // 聚焦模式：只重排这张局部图（临时坐标，不动全图布局）
    if (focusId) {
      computeFocusLayout()
      render()
      centerView()
      toast('已按关系强度排好局部图')
      return
    }
    // 按「当前看得到的角色」排，不是全部角色：筛选成「只看有关系的」时，
    // 把一百多个没关系的人一起排进环里会把画布撑爆、有关系的挤成一团。
    const list = visibleChars()
    if (!list.length) return
    layoutForList(list)
    render()
    centerView()
    scheduleSave(60)
    toast('已按连线自动排列')
  }
  els.newBtn.onclick = () => {
    if (focusId) exitFocus()
    openEdgeEditor(null, {})
  }

  document.addEventListener('keydown', (e) => {
    if (!opened || e.key !== 'Escape') return
    if (draft) {
      draft = null
      selectedEdge = ''
      render()
    } else if (focusId) {
      exitFocus()
    } else {
      close()
    }
  })

  /* ─────────────── 打开 / 关闭 / 刷新 ─────────────── */
  async function loadAll() {
    const pid = getProjectId()
    if (!pid) return false
    try {
      const list = typeof loadCharacters === 'function' ? await loadCharacters() : []
      chars = Array.isArray(list) ? list : []
    } catch { chars = [] }
    try {
      const r = await api.relationGraphGet(pid)
      if (r && r.ok === false) throw new Error(r.error || '读取失败')
      const g = r?.data ?? r
      graph = { version: 1, positions: g?.positions || {}, edges: Array.isArray(g?.edges) ? g.edges : [] }
    } catch (e) {
      graph = { version: 1, positions: {}, edges: [] }
      toast(`关系网读不到：${e?.message || e}`, 'warn')
    }
    const ids = new Set(chars.map((c) => String(c.id)))
    graph.edges = graph.edges.filter((e) => ids.has(e.from) && ids.has(e.to))
    return true
  }

  async function open() {
    if (!getProjectId()) { toast('先选一本书', 'error'); return }
    opened = true
    host.hidden = false
    selectedNode = ''
    selectedEdge = ''
    draft = null
    search = ''
    filter = 'all'
    scope = 'core' // 默认只画核心关系（熟悉及以上/敌对）；一般/疏远/空 收起，可切「全部关系」
    focusId = ''
    focusPos = null
    els.search.value = ''
    els.filter.value = 'all'
    if (els.scope) els.scope.value = 'core'
    await loadAll()
    if (ensurePositions()) scheduleSave(120)
    else if (chars.length >= 2 && !orderlyMigrated()) {
      // 旧版力导向排出来的位置太乱（2026-12-26 用户反馈）：第一次打开时自动按新的同心圆排一遍，
      // 只做一次（记在 localStorage），之后尊重用户手动摆的位置。按全量角色排，切「全部关系」也不会错位。
      layoutForList(chars)
      scheduleSave(120)
      markOrderlyMigrated()
    }
    els.labels.textContent = labelMode === 'major' ? '标签：重点' : labelMode === 'all' ? '标签：全部' : '标签：关'
    render()
    centerView()
    try { els.search.focus({ preventScroll: true }) } catch { /* 聚焦不了不影响 */ }
  }

  function close() {
    if (!opened) return
    opened = false
    host.hidden = true
    focusId = ''
    focusPos = null
    if (dirty) void persistNow()
  }

  async function refresh() {
    if (!opened) return
    await loadAll()
    if (focusId) {
      if (chars.some((c) => c.id === focusId)) computeFocusLayout()
      else { focusId = ''; focusPos = null; selectedNode = '' }
    }
    if (ensurePositions()) scheduleSave(120)
    render()
  }

  return {
    open: () => { void open() },
    close,
    refresh: () => { void refresh() },
    isOpen: () => opened,
  }
}
