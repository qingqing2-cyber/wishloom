/**
 * 中栏章板（画布模式）—— 一章一块板，卡片可摆、可连，连线就是绑定。
 *
 * 用户的规则（m04074）：
 *   · 点「生成图片」→ 造一张空白图片卡
 *   · 把角色卡（单张或多张）和分镜卡连到这张空白卡上
 *   · 卡片自动按分镜卡的名字重命名为「分镜名-序号」
 *   · 点卡片右下角的「生成」→ 参照角色参考图 + 分镜描述出这一镜的图
 *   · 视频卡（连分镜卡 + 图片卡）、音频卡（连角色卡 + 台词卡）同理
 *   · 与原资产库可切换，切换键在 #tabs 行右侧
 *   · 选中哪一章就进哪一章的板；实时保存；第一次进自动导入
 *
 * 这个文件只管「画」和「点」：所有写操作都走 api.boardAct / api.boardGen，
 * 数据层在 core/board/*（纯函数，21 个测试盯着）。
 *
 * 为什么要独立成文件：app.js 已经 1.4 万行，章板是自成一体的视图，
 * 塞进去以后找任何东西都得先滚三千行。
 */

import { HOTKEY_DEFAULTS, matchAction, resolveBindings, wheelAction } from './hotkeys.js'

/** 从 handle() 的 `{ok, data}` 壳里取真结果。 */
function unwrap(r) {
  if (!r || !r.ok) {
    const e = new Error(r?.error || '主进程没回话')
    if (r?.code) e.code = r.code
    if (r?.detail) e.detail = r.detail
    throw e
  }
  return r.data
}

const KIND_LABEL = { character: '角色', line: '台词', shot: '分镜', image: '图片', video: '视频', audio: '音频' }
const GEN = ['image', 'video', 'audio']

export function mountBoard(ctx) {
  const { api, $, el, toast, absOf, curFileOf, refreshProject, askText } = ctx

  const B = {
    /** 画布模式开着没有。和 state.tab 正交：切标签不退出画布模式。 */
    mode: false,
    /** 当前这一章的板（服务器返回的那份，只读镜像）。 */
    chapter: { nodes: [], edges: [], viewport: { x: 0, y: 0, k: 1 }, seeded: false },
    catalog: { characters: [], shots: [], lines: [], images: [], videos: [], audios: [] },
    /** 正在生成的卡 id 集合 */
    busy: new Set(),
    /** 选中的卡 id。用 Set 是因为分组 / 复制 / 粘贴 / 删除都要「这一批」。 */
    sel: new Set(),
    /** 载入中的项目/章，防止切章时旧响应盖新的 */
    loading: '',
    /** 已经载入过哪一章（`项目/章`）。同一章重复 sync 只重画，不再打 IPC。 */
    loadedKey: '',
    /** 正在跑的那次 boardLoad。同一章重复调用直接返回它，别返回 undefined。 */
    pending: null,
    /** 视角保存的防抖句柄 */
    vpTimer: null,
    /** 连线拖拽中的临时状态 */
    link: null,
    /** 卡片拖拽中的临时状态 */
    drag: null,
    /** 平移中 */
    pan: null,
    /** 弹窗当前要导入的 kind */
    pickKind: '',
    /** 当前工具：'move' 拖动摆位 / 'hand' 抓手（拖哪儿都是平移）。快捷键 V / H 切。 */
    tool: 'move',
    /** 空格是否按着（按住空格 = 临时抓手，这是快捷键表里 `pan` 那条） */
    spaceDown: false,
    /** Alt 是否按着（Alt+拖卡片 = 拖出一份副本，这是 `nodeClone` 那条） */
    altDown: false,
    /** 剪贴板：copy 拿到的 `{nodes,edges}`，paste 用它。只活在内存里，跨章不串。 */
    clip: null,
    /** 框选中的临时状态 */
    band: null,
    /** 快捷键表的缓存（用户改键位后 JSON 变了才重建） */
    hot: { raw: null, table: null },
  }

  // ------------------------------------------------------------ 小工具

  const nodesBox = () => $('#board-nodes')
  const edgesBox = () => $('#board-edges')
  const canvasBox = () => $('#board-canvas')
  const vp = () => B.chapter.viewport || { x: 0, y: 0, k: 1 }

  function applyTransform() {
    const w = $('#board-world')
    if (!w) return
    const v = vp()
    w.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.k})`
  }

  function screenToWorld(clientX, clientY) {
    const r = canvasBox().getBoundingClientRect()
    const v = vp()
    return { x: (clientX - r.left - v.x) / v.k, y: (clientY - r.top - v.y) / v.k }
  }

  const nodeOf = (id) => B.chapter.nodes.find((n) => n.id === id) || null

  /** 一镜当前的图片文件（相对路径），没有就空串。 */
  function shotImageFile(shotId) {
    const p = ctx.state.project
    const sh = (p?.shots ?? []).find((s) => String(s.id) === String(shotId))
    if (!sh) return ''
    return curFileOf(sh.image) || ''
  }

  function shotVideoFile(shotId) {
    const p = ctx.state.project
    const sh = (p?.shots ?? []).find((s) => String(s.id) === String(shotId))
    if (!sh) return ''
    return curFileOf(sh.video) || ''
  }

  function shotAudioFile(shotId, lineIndex) {
    const p = ctx.state.project
    const sh = (p?.shots ?? []).find((s) => String(s.id) === String(shotId))
    if (!sh) return ''
    const lines = Array.isArray(sh.audio?.lines) ? sh.audio.lines : []
    const one = lines[Number(lineIndex) || 0]
    if (one?.file) return one.file
    return curFileOf(sh.audio) || ''
  }

  /** 从一叠版本里取当前那张的文件名。和 core/cards.js 的 currentFile 同义。 */
  function curVersionFile(card) {
    const vs = Array.isArray(card?.versions) ? card.versions : []
    if (!vs.length) return ''
    const cur = vs.find((v) => Number(v.n) === Number(card.current)) || vs[vs.length - 1]
    return String(cur?.file || '')
  }

  /**
   * 角色卡上显示哪张图（用户 m12106：「角色卡片也要显示角色的展示图」）。
   *
   * 顺序是 showcase → full → 手锁参考图：
   *   - showcase 是「展示图」，带场景和光线，最像剧照，画布上一眼认人 —— 但它要用户
   *     额外画过才有（core/cards.js 的 REF_VIEWS 里它不在 base 里）。
   *   - 没有展示图就退回 full（全身初始图），这是每个角色都有的那张。
   *   - 再没有（角色刚建、一张都没出过）才退到用户手锁的参考图 —— 至少有张脸。
   * 三样都没有就返回空串，调用方画占位。
   */
  function charRefFile(name) {
    const p = ctx.state.project
    const ch = (p?.characters ?? []).find((c) => String(c.name) === String(name))
    if (!ch) return ''
    const views = ch.views || {}
    const show = curVersionFile(views.showcase)
    if (show) return show
    const full = curVersionFile(views.full)
    if (full) return full
    const refs = ch.refs ?? ch.referenceImages ?? ch.reference ?? []
    const first = Array.isArray(refs) ? refs[0] : null
    if (!first) return ''
    return typeof first === 'string' ? first : String(first.file || first.path || '')
  }

  function mediaUrl(rel) {
    if (!rel) return ''
    try { return api.mediaUrl(absOf(rel)) } catch { return '' }
  }

  // ------------------------------------------------------------ 模式切换

  /** 中栏视图显隐（2026-12-25 起三态）：资产库 / 画布 / 剪辑工作台共用 state.viewMode 一个真相。 */
  function applyMode() {
    // 兼容旧路径：state.viewMode 没初始化时退回家板自己的 B.mode
    const vm = ctx.state?.viewMode || (B.mode ? 'board' : 'assets')
    const on = vm === 'board'
    const ed = vm === 'editor'
    B.mode = on
    const cards = $('#cards')
    const pane = $('#board-pane')
    const bar = $('#tab-toolbar')
    const tabs = $('#tabs')
    const btn = $('#btn-board-mode')
    // 工作台态下卡片同样要藏（两道 applyMode 都算上 editor，谁后调都不会让资产库冒出来）
    if (cards) cards.hidden = on || ed
    if (pane) pane.hidden = !on
    // 画布模式下工具栏没意义（那些按钮都是给卡片列表用的），藏掉换更多画布空间
    if (bar) bar.hidden = on || ed
    // 标签行也一样：不藏它，画布永远只能在它下面那一块里画，中栏一大半是白占的。
    // 「画布 / 资产库」这个切换键此时在工具条上有替身（#board-exit），不会丢入口。
    if (tabs) tabs.hidden = on || ed
    if (btn) {
      btn.textContent = on ? '资产库' : '画布'
      btn.classList.toggle('on', on)
      btn.title = on ? '切回资产库（卡片列表）' : '切到章板画布（一章一块板，连线即绑定）'
    }
    if (on) {
      renderChapterPicker()
      applyTransform()
    }
  }

  /**
   * 工具条上那个「换一章」下拉。
   *
   * 画布模式下 #tabs 整行收掉了，左栏的章节树也未必展开着，所以换章得有个
   * 就近的入口。值就是章 id，选中即切 —— 走的是和左栏章节树同一条路：
   * 改 state.chapterId 再重画，章板自己按这个 id 载入。
   */
  function renderChapterPicker() {
    const sel = $('#board-chapter')
    if (!sel) return
    const p = ctx.state.project
    const chapters = p?.chapters ?? []
    if (!chapters.length) {
      sel.innerHTML = '<option value="">还没有章节</option>'
      sel.disabled = true
      return
    }
    sel.disabled = false
    const cur = ctx.state.chapterId || chapters[0]?.id || ''
    const sig = chapters.map((c) => c.id).join('|')
    // 章节没变就别重建 —— 重建会打断用户正在展开的下拉
    if (sel.dataset.sig !== sig) {
      sel.innerHTML = ''
      for (const c of chapters) {
        const o = document.createElement('option')
        o.value = c.id
        const n = (p.shots ?? []).filter((s) => (s.chapterId || c.id) === c.id).length
        o.textContent = `${c.name || c.id}${n ? ` · ${n} 镜` : ''}`
        sel.appendChild(o)
      }
      sel.dataset.sig = sig
    }
    if (sel.value !== cur) sel.value = cur
  }

  async function toggle() {
    if (!ctx.state.project) return toast('先打开一个项目', 'warn')
    // 2026-12-25：三态视图（资产库 / 画布 / 剪辑工作台）统一走 app.js 的协调器 viewCtl。
    if (typeof ctx.setViewMode === 'function') {
      await ctx.setViewMode(B.mode ? 'assets' : 'board')
      return
    }
    B.mode = !B.mode
    applyMode()
    if (B.mode) {
      await render()
    } else {
      // 回资产库：卡片列表是空的（画布模式时我们一次都没画），得让它重画一遍。
      ctx.renderCards?.()
    }
  }

  // ------------------------------------------------------------ 载入

  /**
   * 载入这一章的板。
   *
   * 返回值很重要：调用方要能**等**这一次载入。原来 `B.loading === key` 时直接
   * `return`（undefined），于是「点开项目后立刻点已有图片」这条路上，openPick
   * 拿到的 catalog 还是初始空对象，把「还没读到」显示成「这一章还没有出过」。
   * 现在同一个 key 的并发调用共享同一个 Promise。
   */
  async function render(force) {
    const p = ctx.state.project
    if (!p) return
    const cid = ctx.state.chapterId || p.chapters?.[0]?.id || ''
    if (!cid) return
    const key = `${p.id}/${cid}`
    // 同一章重复调用（renderCards 会喊很多次）不再打一次 IPC，直接重画。
    if (!force && B.loadedKey === key) { renderChapterPicker(); paint(); return }
    if (!force && B.loading === key) return B.pending
    B.loading = key
    const job = (async () => {
      try {
        const d = unwrap(await api.boardLoad(p.id, cid))
        if (B.loading !== key) return // 切章太快，这份是旧的
        B.chapter = d.chapter
        B.catalog = d.catalog || { characters: [], shots: [], lines: [], images: [], videos: [], audios: [] }
        B.loadedKey = key
        if (d.seeded) toast(`已按这一章导入 ${d.chapter.nodes.length} 张卡`, 'info')
        renderChapterPicker()
        paint()
      } catch (e) {
        toast(String(e?.message || e), 'error')
      } finally {
        if (B.loading === key) B.loading = ''
        if (B.pending === job) B.pending = null
      }
    })()
    B.pending = job
    return job
  }

  /** 这一章的板还在从磁盘读吗。 */
  function isLoading() {
    const p = ctx.state.project
    if (!p) return false
    const cid = ctx.state.chapterId || p.chapters?.[0]?.id || ''
    if (!cid) return false
    const key = `${p.id}/${cid}`
    return B.loadedKey !== key && B.loading === key
  }

  // ------------------------------------------------------------ 画

  function paint() {
    paintEdges()
    paintNodes()
    paintHint()
    applyTransform()
  }

  function paintHint() {
    const box = $('#board-hint')
    if (!box) return
    // 拿起了线还没落点：这句优先，否则用户不知道现在该干什么（原来拖拽时鼠标就是反馈，
    // 点选之后没有鼠标跟随，只剩这一行字能说明状态）。
    if (B.link) {
      const from = nodeOf(B.link.from)
      box.textContent = `已拿起「${from?.title || B.link.from}」的线 —— 点另一张卡的圆点接上（Esc 取消）`
      return
    }
    const card = selOne() ? nodeOf(selOne()) : null
    if (!card) {
      const n = B.chapter.nodes.length
      const many = B.sel.size > 1 ? `已选 ${B.sel.size} 张 · ` : ''
      box.textContent = n
        ? `${many}${n} 张卡 · 拖卡片摆位；点卡片上的圆点拿起线，再点另一张卡的圆点就绑上了`
        : '这一章还没有卡，点右上「重新导入」'
      return
    }
    if (!GEN.includes(card.kind)) {
      box.textContent = `${KIND_LABEL[card.kind]}卡：${card.title}`
      return
    }
    const src = B.chapter.edges.filter((e) => e.to === card.id).map((e) => nodeOf(e.from)).filter(Boolean)
    const kinds = new Set(src.map((n) => n.kind))
    const need = card.kind === 'image' ? ['shot'] : card.kind === 'video' ? ['shot', 'image'] : ['line']
    const missing = need.filter((k) => !kinds.has(k))
    if (missing.length) {
      const label = { shot: '分镜卡', image: '图片卡', line: '台词卡' }
      box.textContent = `「${card.title}」还缺：${missing.map((k) => label[k]).join('、')} —— 点它的圆点，再去点那些卡的圆点`
    } else {
      const refs = card.refs?.length ? ` · 参照 ${card.refs.join('、')}` : ''
      box.textContent = `「${card.title}」可以生成${refs}`
    }
  }

  function paintNodes() {
    const box = nodesBox()
    if (!box) return
    box.innerHTML = ''
    for (const n of B.chapter.nodes) {
      box.appendChild(cardEl(n))
    }
  }

  function cardEl(n) {
    const d = el('div', 'bcard')
    d.dataset.id = n.id
    d.dataset.kind = n.kind
    if (B.sel.has(n.id)) d.classList.add('sel')
    if (B.busy.has(n.id)) d.classList.add('drag') // 借用同一个高亮态
    d.style.left = `${n.x}px`
    d.style.top = `${n.y}px`
    d.style.width = `${n.w}px`
    d.style.height = `${n.h}px`

    const head = el('div', 'bcard-head')
    head.appendChild(el('span', 'bcard-kind', KIND_LABEL[n.kind] || n.kind))
    const title = el('span', 'bcard-title', n.title || n.ref)
    title.title = n.title || n.ref
    head.appendChild(title)
    d.appendChild(head)

    const body = el('div', 'bcard-body')
    body.appendChild(cardBody(n))
    d.appendChild(body)

    // 连线口：所有卡都有。点它 = 拿起这条线（不是按住拖 —— 见 armLink 的注释）。
    const port = el('div', 'bcard-port')
    port.title = '点一下拿起线，再点另一张卡的圆点连上'
    // 挡住 pointerdown，否则会顺手把卡片拖走；真正的动作在 click 里
    port.onpointerdown = (ev) => ev.stopPropagation()
    port.onclick = (ev) => {
      ev.stopPropagation()
      if (B.link) finishLink(n).catch(() => {})
      else armLink(n)
    }
    d.appendChild(port)

    // 入口：图片 / 视频 / 音频卡左边那颗，是「线的落点」。
    // 现在它要能点（原来 pointer-events:none 只当视觉标记），所以顺手挡掉 pointerdown，
    // 不然点它会变成拖卡片。已经有线连进来时实心，一眼看出这张卡被谁喂着。
    if (GEN.includes(n.kind)) {
      const inlet = el('div', 'bcard-inlet')
      const fed = B.chapter.edges.some((e) => e.to === n.id)
      if (fed) inlet.classList.add('on')
      inlet.title = fed ? '已经有卡连进来了（再点一颗圆点可以再加一条）' : '点这里把拿起的那条线接上来'
      inlet.onpointerdown = (ev) => ev.stopPropagation()
      inlet.onclick = (ev) => {
        ev.stopPropagation()
        if (B.link) finishLink(n).catch(() => {})
        else armLink(n)
      }
      d.appendChild(inlet)
    }

    // 生成卡：右下角「生成」+ 右上角「×」
    if (GEN.includes(n.kind)) {
      const run = el('button', 'bcard-run', B.busy.has(n.id) ? '生成中…' : '生成')
      run.disabled = B.busy.has(n.id)
      if (B.busy.has(n.id)) run.classList.add('busy')
      run.onpointerdown = (ev) => ev.stopPropagation()
      run.onclick = (ev) => {
        ev.stopPropagation()
        generate(n)
      }
      d.appendChild(run)

      const del = el('button', 'bcard-del', '×')
      del.title = '删掉这张生成卡（素材卡请回资产库删）'
      del.onpointerdown = (ev) => ev.stopPropagation()
      del.onclick = (ev) => {
        ev.stopPropagation()
        dropCard(n)
      }
      d.appendChild(del)
    }

    d.onpointerdown = (ev) => {
      if (ev.button !== 0) return
      ev.stopPropagation()
      // Ctrl / Shift 点 = 加进已选（快捷键表 addSelect 那条）；不按修饰键才是「只选它」
      const add = ev.ctrlKey || ev.metaKey || ev.shiftKey
      if (!add || !B.sel.has(n.id)) selectCard(n.id, { add })
      // 点已经选中、且是多选之一时别再重选，否则多选立刻塌成一张
      startDrag(n, ev)
    }
    d.ondblclick = (ev) => {
      ev.stopPropagation()
      openInMain(n)
    }
    return d
  }

  function cardBody(n) {
    const frag = document.createDocumentFragment()
    if (n.kind === 'image') {
      const f = n.shotId ? shotImageFile(n.shotId) : ''
      if (f) {
        const img = el('img', 'bthumb')
        img.src = mediaUrl(f)
        img.alt = n.title
        frag.appendChild(img)
      } else {
        frag.appendChild(el('div', 'bcard-empty', n.shotId ? '还没有图' : '连分镜卡 + 角色卡'))
      }
      return frag
    }
    if (n.kind === 'video') {
      const f = n.shotId ? shotVideoFile(n.shotId) : ''
      if (f) {
        const v = el('video', 'bthumb')
        v.src = `${mediaUrl(f)}#t=0.1`
        v.muted = true
        v.playsInline = true
        frag.appendChild(v)
      } else {
        frag.appendChild(el('div', 'bcard-empty', n.shotId ? '还没有视频' : '连分镜卡 + 图片卡'))
      }
      return frag
    }
    if (n.kind === 'audio') {
      const f = n.shotId ? shotAudioFile(n.shotId, n.lineIndex) : ''
      if (f) {
        const a = el('audio', 'baudio')
        a.src = mediaUrl(f)
        a.controls = true
        a.onpointerdown = (ev) => ev.stopPropagation()
        frag.appendChild(a)
      } else {
        frag.appendChild(el('div', 'bcard-empty', n.shotId ? '还没有音频' : '连台词卡 + 角色卡'))
      }
      return frag
    }
    if (n.kind === 'character') {
      const f = charRefFile(n.ref)
      const wrap = el('div', 'bchar')
      if (f) {
        const img = el('img', 'bthumb bthumb-sm')
        img.src = mediaUrl(f)
        img.alt = n.ref
        wrap.appendChild(img)
      }
      wrap.appendChild(el('div', 'bcard-text', n.ref))
      frag.appendChild(wrap)
      return frag
    }
    if (n.kind === 'shot') {
      const p = ctx.state.project
      const sh = (p?.shots ?? []).find((s) => String(s.id) === String(n.ref))
      const txt = String(sh?.visualZh || '').trim() || '（还没写画面描述）'
      frag.appendChild(el('div', 'bcard-text', txt))
      return frag
    }
    // line
    frag.appendChild(el('div', 'bcard-text', n.title || n.ref))
    return frag
  }

  function paintEdges() {
    const svg = edgesBox()
    if (!svg) return
    while (svg.firstChild) svg.removeChild(svg.firstChild)
    for (const e of B.chapter.edges) {
      const a = nodeOf(e.from)
      const b = nodeOf(e.to)
      if (!a || !b) continue
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
      path.setAttribute('d', bezier(a, b))
      path.dataset.edge = e.id
      // 生成卡已满足条件 → 线变强调色，一眼看出哪几条是「有用的」
      const t = nodeOf(e.to)
      if (t && GEN.includes(t.kind) && readyByShape(t)) path.classList.add('ready')
      svg.appendChild(path)
    }
    // 拿起了线还没接上：从起点卡右边伸一段虚线出去，表示「等你点落点」。
    // 原来这里挂的是拖拽时跟着鼠标走的 path；改成点选之后没有鼠标跟随了，
    // 留一段固定的虚头比什么都不显示清楚得多。
    if (B.link) {
      const a = nodeOf(B.link.from)
      if (a) {
        const x1 = a.x + a.w
        const y1 = a.y + a.h / 2
        const stub = document.createElementNS('http://www.w3.org/2000/svg', 'path')
        stub.classList.add('draft')
        stub.setAttribute('d', `M ${x1} ${y1} L ${x1 + 56} ${y1}`)
        svg.appendChild(stub)
      }
    }
  }

  /** 只看「连线结构」够不够，不等服务器。 */
  function readyByShape(card) {
    const kinds = new Set(
      B.chapter.edges.filter((e) => e.to === card.id).map((e) => nodeOf(e.from)?.kind).filter(Boolean),
    )
    if (card.kind === 'image') return kinds.has('shot')
    if (card.kind === 'video') return kinds.has('shot') && kinds.has('image')
    if (card.kind === 'audio') return kinds.has('line')
    return false
  }

  function bezier(a, b) {
    const x1 = a.x + a.w
    const y1 = a.y + a.h / 2
    const x2 = b.x
    const y2 = b.y + b.h / 2
    const dx = Math.max(40, Math.abs(x2 - x1) * 0.5)
    return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
  }

  // ------------------------------------------------------------ 选中 / 拖 / 连

  /** 选中的卡 id（可能多张）。用 Set 是因为分组、复制、粘贴、删除都要「这一批」。 */
  const selIds = () => [...B.sel]
  /** 只有一张选中时那张的 id，否则空串 —— paintHint 这类「说一张卡的事」的地方用它。 */
  const selOne = () => (B.sel.size === 1 ? [...B.sel][0] : '')

  /**
   * 选中 / 追加选中 / 清空。
   *
   * `add` 是「加进已选」而不是「换成只有它」—— Ctrl / Shift 点卡片走这条。
   * 传空串等于清空。
   */
  function selectCard(id, opts = {}) {
    const one = String(id || '')
    if (!one) B.sel.clear()
    else if (opts.add) {
      if (B.sel.has(one)) B.sel.delete(one)
      else B.sel.add(one)
    } else {
      B.sel.clear()
      B.sel.add(one)
    }
    for (const n of nodesBox()?.children ?? []) {
      n.classList.toggle('sel', B.sel.has(n.dataset.id))
    }
    paintHint()
  }

  /** 拖一张卡时跟着一起动的其他卡（多选拖、组内拖）。返回 [{id, ox, oy}]。 */
  function dragCompanions(id) {
    const out = []
    const me = nodeOf(id)
    if (!me) return out
    const ids = new Set()
    // 选中的都跟着走
    for (const s of B.sel) if (s !== id) ids.add(s)
    // 同一组的也一起 —— 组就是「一起动」这件事，否则分组没有意义
    if (me.group) {
      for (const n of B.chapter.nodes) if (n.group === me.group && n.id !== id) ids.add(n.id)
    }
    for (const s of ids) {
      const n = nodeOf(s)
      if (n) out.push({ id: s, ox: n.x, oy: n.y })
    }
    return out
  }

  function startDrag(n, ev) {
    // Alt+拖 = 拖出一份副本（快捷键表里 nodeClone 那条）。原来是「按住拖」，
    // 但那样和普通拖动没法区分；Alt 是各家画布软件的通行做法。
    const clone = ev.altKey && GEN.includes(n.kind)
    B.drag = {
      id: n.id,
      startX: ev.clientX,
      startY: ev.clientY,
      ox: n.x,
      oy: n.y,
      moved: false,
      node: ev.currentTarget,
      clone,
      others: clone ? [] : dragCompanions(n.id),
    }
    ev.currentTarget.classList.add('drag')
    window.addEventListener('pointermove', onDragMove)
    window.addEventListener('pointerup', onDragUp, { once: true })
  }

  function onDragMove(ev) {
    const d = B.drag
    if (!d) return
    const v = vp()
    const dx = (ev.clientX - d.startX) / v.k
    const dy = (ev.clientY - d.startY) / v.k
    if (!d.moved && Math.abs(dx) < 2 && Math.abs(dy) < 2) return
    d.moved = true
    const x = Math.round(d.ox + dx)
    const y = Math.round(d.oy + dy)
    d.x = x
    d.y = y
    const n = nodeOf(d.id)
    if (n) { n.x = x; n.y = y }
    if (d.node) { d.node.style.left = `${x}px`; d.node.style.top = `${y}px` }
    // 跟着动的那些：只改 DOM 和镜像，落盘交给 onDragUp
    for (const o of d.others) {
      const nx = Math.round(o.ox + dx)
      const ny = Math.round(o.oy + dy)
      o.x = nx
      o.y = ny
      const on = nodeOf(o.id)
      if (on) { on.x = nx; on.y = ny }
      const dom = nodesBox()?.querySelector(`.bcard[data-id="${CSS.escape(o.id)}"]`)
      if (dom) { dom.style.left = `${nx}px`; dom.style.top = `${ny}px` }
    }
    paintEdges()
  }

  async function onDragUp() {
    window.removeEventListener('pointermove', onDragMove)
    const d = B.drag
    B.drag = null
    if (!d) return
    d.node?.classList.remove('drag')
    if (!d.moved) return
    if (d.clone) {
      // 拖副本：原卡弹回原位，副本落在拖到的地方
      const n = nodeOf(d.id)
      if (n) { n.x = d.ox; n.y = d.oy }
      if (d.node) { d.node.style.left = `${d.ox}px`; d.node.style.top = `${d.oy}px` }
      paintEdges()
      const r = await act({ action: 'duplicate', cardIds: [d.id], dx: d.x - d.ox, dy: d.y - d.oy })
      if (r?.cardIds?.length) selectCard(r.cardIds[0])
      return
    }
    // 主卡 + 跟班一起落盘：一次 move 一张，数据层就是这么定的
    await act({ action: 'move', cardId: d.id, x: d.x, y: d.y }, { quiet: true, noPaint: d.others.length > 0 })
    for (const o of d.others) {
      if (o.x == null) continue
      await act({ action: 'move', cardId: o.id, x: o.x, y: o.y }, { quiet: true, noPaint: true })
    }
    if (d.others.length) paint()
  }

  /**
   * 连线改成「点一下再点一下」（用户 m12026）：
   * 原来要按住卡片右边的圆点拖到目标卡上松手 —— 画布默认缩放 0.9，
   * 圆点在屏幕上就十几像素，按住的同时还要平移去找目标卡，稍微抖一下就掉，
   * 松手落在空白处还没任何反馈。现在点一下圆点「拿起」这条线（画布上会留一条
   * 虚线从起点往右伸出去、起点圆点变实心），再点另一张卡的圆点接上；
   * 中途想放弃就按 Esc 或再点一次起点。
   */
  function armLink(from) {
    cancelLink()
    B.link = { from: from.id }
    const box = nodesBox()
    const node = [...(box?.children ?? [])].find((c) => c.dataset.id === from.id)
    node?.classList.add('linking')
    // 必须重画边：paintEdges() 里那段「已拿起」的虚线头就是在这里画出来的。
    // 只调 paintHint() 的话，点完圆点屏幕上除了卡片描边亮一下之外什么都没有，
    // 用户会以为自己点空了 —— 实测就是这么漏掉的。
    paintEdges()
    paintHint()
  }

  function cancelLink() {
    if (!B.link) return
    const id = B.link.from
    B.link = null
    const box = nodesBox()
    const node = [...(box?.children ?? [])].find((c) => c.dataset.id === id)
    node?.classList.remove('linking')
    paintHint()
  }

  async function finishLink(to) {
    const from = B.link?.from
    cancelLink()
    if (!from || from === to.id) { paintEdges(); return }
    // 方向搞反了也接得上：素材卡 → 生成卡是正着，生成卡 → 素材卡就倒过来试一次。
    // 数据层只认「素材卡 → 生成卡」（bind.js applyConnect），这里替用户把箭头摆正，
    // 免得点反了只弹一句「线要连到图片/视频/音频卡上」还得再来一遍。
    const a = nodeOf(from)
    const b = to
    if (!a) return
    let src = a
    let dst = b
    if (GEN.includes(a.kind) && !GEN.includes(b.kind)) { src = b; dst = a }
    if (!GEN.includes(dst.kind)) {
      toast('线要连到「图片 / 视频 / 音频」卡上，那才是要生成的东西', 'warn')
      paintEdges()
      return
    }
    await act({ action: 'connect', from: src.id, to: dst.id })
  }

  // 注：原来这里有个 hitCardAt(clientX, clientY) —— 拖拽连线时靠坐标反查落点。
  // 改成「点一下再点一下」之后不需要了：落点就是被点中的那张卡的 DOM，
  // 直接拿到 node 本身，比反查坐标准（缩放、卡片叠压都不用再算）。

  // ------------------------------------------------------------ 平移 / 缩放

  function startPan(ev) {
    // 左键（点空白 / 抓手）和中键（mousePan 那条）都能平移；其余键不接
    if (ev.button !== 0 && ev.button !== 1) return
    B.pan = { x: ev.clientX, y: ev.clientY, vx: vp().x, vy: vp().y, moved: false }
    canvasBox().classList.add('panning')
    window.addEventListener('pointermove', onPanMove)
    window.addEventListener('pointerup', onPanUp, { once: true })
  }

  function onPanMove(ev) {
    const p = B.pan
    if (!p) return
    const dx = ev.clientX - p.x
    const dy = ev.clientY - p.y
    if (!p.moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return
    p.moved = true
    B.chapter.viewport = { ...vp(), x: Math.round(p.vx + dx), y: Math.round(p.vy + dy) }
    applyTransform()
  }

  function onPanUp() {
    window.removeEventListener('pointermove', onPanMove)
    canvasBox()?.classList.remove('panning')
    const p = B.pan
    B.pan = null
    if (p?.moved) queueViewportSave()
  }

  /**
   * 滚轮：走快捷键表。
   * - 按住缩放修饰键（默认 Ctrl）→ 缩放，这条是 `wheelZoom`；它被解绑了就不缩。
   * - 否则 → 平移，这条是 `trackpadScroll`（触控板两指滑动、鼠标滚轮都走这里）。
   * 以前是无条件缩放，触控板上两指一滑画面就跳，和各家画布软件的手感正好相反。
   */
  function onWheel(ev) {
    if (!B.mode) return
    ev.preventDefault()
    const table = hotTable()
    const gesture = wheelAction(ev, table)
    const v = vp()
    const r = canvasBox().getBoundingClientRect()
    const mx = ev.clientX - r.left
    const my = ev.clientY - r.top
    if (gesture === 'zoom') {
      const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12
      const k = Math.min(3, Math.max(0.2, v.k * factor))
      // 以鼠标为锚缩放：锚点处的世界坐标缩放前后不动
      const wx = (mx - v.x) / v.k
      const wy = (my - v.y) / v.k
      B.chapter.viewport = { x: Math.round(mx - wx * k), y: Math.round(my - wy * k), k: Math.round(k * 1000) / 1000 }
    } else {
      // 触控板的 deltaX/deltaY 是像素级的，直接用；鼠标滚轮一格约 100，乘 1 就够，
      // 乘太多会「一滚就飞出屏幕」。
      B.chapter.viewport = {
        x: Math.round(v.x - (ev.deltaX || 0)),
        y: Math.round(v.y - (ev.deltaY || 0)),
        k: v.k,
      }
    }
    applyTransform()
    queueViewportSave()
  }

  /** 视角是高频动作，攒 600ms 再落一次盘，别每滚一格写一次 JSON。 */
  function queueViewportSave() {
    clearTimeout(B.vpTimer)
    B.vpTimer = setTimeout(() => {
      const v = vp()
      act({ action: 'saveViewport', x: v.x, y: v.y, k: v.k }, { quiet: true, noPaint: true }).catch(() => {})
    }, 600)
  }

  function fit() {
    const ns = B.chapter.nodes
    if (!ns.length) return
    const r = canvasBox().getBoundingClientRect()
    const minX = Math.min(...ns.map((n) => n.x))
    const minY = Math.min(...ns.map((n) => n.y))
    const maxX = Math.max(...ns.map((n) => n.x + n.w))
    const maxY = Math.max(...ns.map((n) => n.y + n.h))
    const pad = 40
    const k = Math.min(1.4, Math.max(0.2, Math.min((r.width - pad * 2) / Math.max(1, maxX - minX), (r.height - pad * 2) / Math.max(1, maxY - minY))))
    B.chapter.viewport = {
      x: Math.round((r.width - (maxX - minX) * k) / 2 - minX * k),
      y: Math.round((r.height - (maxY - minY) * k) / 2 - minY * k),
      k: Math.round(k * 1000) / 1000,
    }
    applyTransform()
    queueViewportSave()
  }

  // ------------------------------------------------------------ 写动作

  async function act(payload, opts = {}) {
    const p = ctx.state.project
    const cid = ctx.state.chapterId || p?.chapters?.[0]?.id || ''
    if (!p || !cid) return null
    try {
      const d = unwrap(await api.boardAct(p.id, { ...payload, chapterId: cid }))
      if (!d || d.ok === false) {
        toast(d?.say || '这一步没成', 'warn')
        return null
      }
      if (d.chapter) B.chapter = d.chapter
      if (!opts.noPaint) paint()
      if (!opts.quiet && d.say) toast(d.say, 'info')
      return d
    } catch (e) {
      toast(String(e?.message || e), 'error')
      return null
    }
  }

  async function dropCard(n) {
    const d = await act({ action: 'remove', cardId: n.id })
    if (d) B.sel.delete(n.id)
  }

  async function addGen(kind) {
    const d = await act({ action: 'addGen', kind })
    if (d?.cardId) selectCard(d.cardId)
  }

  // ------------------------------------------------------------ 生成

  async function generate(n) {
    if (B.busy.has(n.id)) return
    const p = ctx.state.project
    const cid = ctx.state.chapterId || p?.chapters?.[0]?.id || ''
    if (!p || !cid) return
    B.busy.add(n.id)
    paint()
    try {
      const d = unwrap(await api.boardGen(p.id, cid, n.id, {}))
      if (!d || d.ok === false) {
        toast(d?.say || '生成没起来', 'warn')
        return
      }
      toast(`「${n.title}」生成完成`, 'info')
      // 生成完项目里多了新版本文件，重读一次项目再重画，卡片上才有图
      if (refreshProject) await refreshProject()
      await render(true)
    } catch (e) {
      toast(String(e?.message || e), 'error')
    } finally {
      B.busy.delete(n.id)
      paint()
    }
  }

  /**
   * 双击卡片。
   *
   * 生成卡（图片 / 视频 / 音频）2026-12-01 起（用户 m01148）：就地打开提示词弹窗，
   * 能看它参考了哪几张卡、能改它用的提示词并保存 —— 原来双击只是跳回主界面，
   * 想改一句描述还得自己找回去，改完再回来重新点生成，来回好几趟。
   *
   * 音频卡改的是它连的那句台词（2026-12-01 补上）：念哪一句由连线决定，这里只改文字，
   * 不改说话人 —— 谁说的属于角色设定，在这儿顺手改容易和角色卡对不上。
   */
  function openInMain(n) {
    const p = ctx.state.project
    if (!p) return
    if (n.kind === 'image' || n.kind === 'video' || n.kind === 'audio') {
      openPrompt(n).catch((e) => toast(String(e?.message || e), 'error'))
      return
    }
    if (n.kind === 'shot' || (GEN.includes(n.kind) && n.shotId)) {
      const shotId = n.kind === 'shot' ? n.ref : n.shotId
      ctx.focusShot?.(shotId)
      return
    }
    if (n.kind === 'character') {
      ctx.goTab?.('characters')
      return
    }
    if (n.kind === 'line') {
      ctx.goTab?.('lines')
    }
  }

  // ------------------------------------------------------------ 提示词弹窗

  /** 图片卡用画面描述，视频卡用视频描述（没有就退回画面描述）—— 与出图/出视频时取的是同一个字段。 */
  function promptFieldOf(kind) {
    return kind === 'video'
      ? { field: 'videoPromptZh', label: '视频描述', empty: '（还没写视频描述）' }
      : { field: 'visualZh', label: '画面描述', empty: '（还没写画面描述）' }
  }

  function shotOf(n) {
    const p = ctx.state.project
    const shotId = n.shotId || (n.kind === 'shot' ? n.ref : '')
    if (!shotId) return null
    return (p?.shots ?? []).find((s) => String(s.id) === String(shotId)) || null
  }

  /**
   * 这张卡连进来的是哪几张卡 —— 只读，用来告诉用户「你改的描述会喂给谁」。
   * 图/视频卡真正吃的参考图是**角色卡**（core/board/bind.js 把 refs 从角色卡汇总），
   * 分镜卡提供场景描述，图片卡给视频卡当首帧。这里照这个分。
   */
  function refsOf(n) {
    const out = { characters: [], shots: [], images: [], lines: [] }
    for (const e of B.chapter.edges) {
      if (e.to !== n.id) continue
      const src = nodeOf(e.from)
      if (!src) continue
      if (out[src.kind + 's']) out[src.kind + 's'].push(src)
    }
    return out
  }

  function openPrompt(n) {
    return new Promise((resolve) => {
      const box = $('#modal-board-prompt')
      if (!box) return resolve(null)
      const shot = shotOf(n)
      if (!shot) {
        toast('这张卡还没连分镜卡，没有可改的提示词', 'warn')
        return resolve(null)
      }
      // 2026-12-01（用户 m01148）：音频卡双击也要能改 —— 改的是它连的那句台词。
      // 念哪一句由连线（lineIndex）决定，这里只改文字，不改说话人：
      // 谁说的属于角色设定，在这儿顺手改掉容易和角色卡对不上。
      const isAudio = n.kind === 'audio'
      const lineIdx = isAudio ? Math.max(0, Math.round(Number(n.lineIndex) || 0)) : -1
      const lines = Array.isArray(shot.lines) ? shot.lines : []
      if (isAudio && !lines[lineIdx]) {
        toast('这张音频卡还没连台词卡，没有可改的台词', 'warn')
        return resolve(null)
      }
      const f = isAudio
        ? { field: 'lines', label: `台词（${String(lines[lineIdx].who || '').trim() || '未指定说话人'}）`, empty: '（这句还没写）' }
        : promptFieldOf(n.kind)
      const cur = isAudio ? String(lines[lineIdx].text || '').trim() : String(shot[f.field] || '').trim()

      $('#bpr-title').textContent = `${n.title || shot.id} · ${f.label}`
      $('#bpr-sub').textContent = isAudio
        ? '这张卡要念的台词。保存后下次点「生成」就念这一句；念哪一句由它连的台词卡决定，这里只改文字，不改说话人。'
        : n.kind === 'video'
          ? '这一镜视频的提示词。保存后下次点「生成」就用它（首帧仍取图片卡的当前版）。'
          : '这一镜图片的提示词。保存后下次点「生成」就用它；英文 tag 由后端按中文自动重生成，不用手填。'
      $('#bpr-label').textContent = f.label
      const ta = $('#bpr-text')
      ta.value = cur
      ta.placeholder = f.empty
      $('#bpr-hint').textContent = ''

      // 参考了什么，一眼看见 —— 连线变了这里跟着变，不用去数画布上的线
      const refsBox = $('#bpr-refs')
      while (refsBox.firstChild) refsBox.removeChild(refsBox.firstChild)
      const r = refsOf(n)
      const chip = (label, text, extra) => {
        const c = el('span', 'bpr-ref')
        c.appendChild(el('b', null, label))
        c.appendChild(el('span', null, text))
        if (extra) c.appendChild(el('em', null, extra))
        refsBox.appendChild(c)
      }
      if (r.characters.length) {
        chip('参考角色', r.characters.map((c) => c.title || c.ref).join('、'), `${r.characters.length} 张`)
      }
      if (r.shots.length) chip('分镜', r.shots.map((c) => c.title || c.ref).join('、'))
      if (r.images.length) chip('首帧', r.images.map((c) => c.title || c.ref).join('、'))
      if (r.lines.length) chip('台词', `${r.lines.length} 句`)
      if (!refsBox.firstChild) {
        const c = el('span', 'bpr-ref none')
        c.appendChild(el('span', null, n.kind === 'video' ? '还没连图片卡（首帧）' : '还没连角色卡 / 分镜卡'))
        refsBox.appendChild(c)
      }

      box.classList.add('show')
      box.setAttribute('aria-hidden', 'false')
      const close = (v) => {
        box.classList.remove('show')
        box.setAttribute('aria-hidden', 'true')
        $('#bpr-save').onclick = null
        $('#bpr-cancel').onclick = null
        box.onclick = null
        resolve(v)
      }
      $('#bpr-cancel').onclick = () => close(null)
      box.onclick = (e) => { if (e.target === box) close(null) }
      $('#bpr-save').onclick = async () => {
        const next = ta.value
        if (next.trim() === cur) return close(null)
        const btn = $('#bpr-save')
        btn.disabled = true
        btn.textContent = '保存中…'
        try {
          let res = null
          if (isAudio) {
            // 台词是整组一起存的（patchLines 没有「只改第 n 句」的口），
            // 所以整份拷出来改第 lineIdx 句再写回去，其它句原样不动。
            const copy = lines.map((l, i) => (i === lineIdx ? { ...l, text: next } : l))
            res = unwrap(await api.patchLines(ctx.state.project.id, shot.id, copy))
          } else {
            res = unwrap(await api.patchScript(ctx.state.project.id, shot.id, { [f.field]: next }, { syncVisualEn: n.kind === 'image' }))
          }
          if (res?.visualEnWarning) toast(res.visualEnWarning, 'warn')
          else toast(isAudio ? '台词已保存' : '提示词已保存', 'info')
          // 2026-12-01：**先把弹窗关掉，再刷新画布**。
          // 保存本身很快就落盘了，慢的是 refreshProject + render(true)（这一章 410 张卡要重建
          // 整个 DOM，实测十几秒）。原来是「等刷完才关」，人点了保存之后盯着一个不动的弹窗，
          // 看不出到底存没存 —— 反而像卡死了。现在先关，刷新放后台跑，出错再 toast。
          close(res)
          void (async () => {
            try {
              if (refreshProject) await refreshProject()
              await render(true)
            } catch (e) {
              toast(`已保存，但画布刷新失败：${String(e?.message || e)}`, 'warn')
            }
          })()
        } catch (e) {
          toast(String(e?.message || e), 'error')
          btn.disabled = false
          btn.textContent = '保存'
        }
      }
      setTimeout(() => ta.focus(), 50)
    })
  }

  // ------------------------------------------------------------ 添加弹窗

  const PICK = {
    character: { title: '添加角色卡', sub: '这一章出场的角色。挑几个导进画板，连到图片卡上就是「按这张脸出图」。' },
    line: { title: '添加台词卡', sub: '这一章所有带台词的句子，一镜一句一张卡。连到音频卡上就是「念这一句」。' },
    shot: { title: '添加分镜卡', sub: '这一章的分镜。连到图片/视频卡上就是「生成这一镜」。' },
    // 下面三个是「导入既有产物」（用户 m12106）：这些卡生下来就带着绑定，不用再连线
    image: {
      title: '导入已有图片',
      sub: '这一章里已经出好图的分镜。导进来就能直接用 —— 已经带着这一镜的绑定，不用再连线。',
    },
    video: {
      title: '导入已有视频',
      sub: '这一章里已经出好视频的分镜。导进来就能直接看 / 直接用。',
    },
    audio: {
      title: '导入已有音频',
      sub: '这一章里已经配好音的台词，一句一张卡。导进来就能直接听。',
    },
  }

  /** 这三类走「导入既有产物」那条路（带绑定字段），其余走「导入素材卡」。 */
  const BOUND_KINDS = ['image', 'video', 'audio']

  /** 从 catalog 里按 kind 取候选清单。六类各自的字段不一样，所以分开写。 */
  function pickList(kind) {
    if (kind === 'character') return B.catalog.characters || []
    if (kind === 'shot') return B.catalog.shots || []
    if (kind === 'line') return B.catalog.lines || []
    if (kind === 'image') return B.catalog.images || []
    if (kind === 'video') return B.catalog.videos || []
    if (kind === 'audio') return B.catalog.audios || []
    return []
  }

  async function openPick(kind) {
    const box = $('#bp-list')
    if (!box) return
    B.pickKind = kind
    const meta = PICK[kind] || { title: '添加卡片', sub: '' }
    $('#bp-title').textContent = meta.title
    $('#bp-sub').textContent = meta.sub
    box.innerHTML = ''
    $('#modal-board-pick').classList.add('show')

    // 这一章的板还在从磁盘读（大项目要几秒）：先说「正在读」，等它读完再判有没有。
    // 不能把「还没读到」显示成「这一章还没有出过」——那是两件事。
    if (isLoading()) {
      box.appendChild(el('div', 'pick-empty', '正在读这一章…'))
      $('#bp-count').textContent = '读取中'
      await B.pending
      if (B.pickKind !== kind) return // 等的时候用户换了一类 / 关掉了
      if (!$('#modal-board-pick')?.classList.contains('show')) return
      box.innerHTML = ''
    }

    const list = pickList(kind)
    if (!list.length) {
      box.appendChild(el('div', 'pick-empty', emptyWhy(kind)))
      $('#bp-count').textContent = '0 项'
      return
    }
    const onBoard = new Set(B.chapter.nodes.map((n) => n.id))
    for (const item of list) {
      const id = `${item.kind}:${item.ref}`
      const row = el('label', 'pick-row')
      const cb = el('input')
      cb.type = 'checkbox'
      cb.value = item.ref
      cb.dataset.kind = item.kind
      // 绑定字段（只有生成卡有）：确定时原样带给 addBound，省得主进程再查一遍
      if (item.shotId) cb.dataset.shotId = item.shotId
      if (item.lineIndex != null) cb.dataset.lineIndex = String(item.lineIndex)
      if (item.seq != null) cb.dataset.seq = String(item.seq)
      if (Array.isArray(item.refs) && item.refs.length) cb.dataset.refs = item.refs.join('\u001f')
      if (onBoard.has(id)) {
        cb.disabled = true
        cb.checked = true
        row.classList.add('on-board')
        row.title = '已经在画板上了'
      }
      row.appendChild(cb)
      const txt = el('div', 'pick-text')
      txt.appendChild(el('div', 'pick-title', item.title))
      if (item.sub) txt.appendChild(el('div', 'pick-sub', item.sub))
      row.appendChild(txt)
      box.appendChild(row)
    }
    updateCount()
  }

  /**
   * 列表为空时该说什么。三种情况分开：
   * ① 整个项目还没拆镜（多半是点错了项目 —— 左侧栏常有两个同名项目并列）；
   * ② 这一章确实还没出过这类东西；
   * ③ 这一章还没这类素材卡。
   */
  function emptyWhy(kind) {
    const p = ctx.state.project
    if (p && !(p.shots ?? []).length) {
      return `「${p.title || '这个项目'}」还没有分镜（0 镜），所以没有东西可导。左侧栏里同名项目可能有两个，换那个已经有镜的试试。`
    }
    return BOUND_KINDS.includes(kind)
      ? '这一章还没有出过这类东西。先回资产库把它们生成出来，再回来导。'
      : '这一章还没有这类卡片。先回资产库把内容做出来。'
  }

  function updateCount() {
    const all = [...document.querySelectorAll('#bp-list input[type=checkbox]')]
    const n = all.filter((c) => c.checked && !c.disabled).length
    $('#bp-count').textContent = `${n} / ${all.length} 项`
  }

  function pickAll(on) {
    for (const c of document.querySelectorAll('#bp-list input[type=checkbox]')) {
      if (!c.disabled) c.checked = on
    }
    updateCount()
  }

  async function confirmPick() {
    const picked = [...document.querySelectorAll('#bp-list input[type=checkbox]')]
      .filter((c) => c.checked && !c.disabled)
      .map((c) => ({
        kind: c.dataset.kind,
        ref: c.value,
        shotId: c.dataset.shotId || '',
        lineIndex: c.dataset.lineIndex != null && c.dataset.lineIndex !== '' ? Number(c.dataset.lineIndex) : undefined,
        seq: c.dataset.seq != null && c.dataset.seq !== '' ? Number(c.dataset.seq) : undefined,
        refs: c.dataset.refs ? c.dataset.refs.split('\u001f') : [],
        title: c.parentElement?.querySelector('.pick-title')?.textContent || '',
      }))
    $('#modal-board-pick').classList.remove('show')
    B.pickKind = ''
    if (!picked.length) return
    let n = 0
    for (const it of picked) {
      // 图片 / 视频 / 音频走 addBound（带着绑定字段进来，不用再连线）；
      // 角色 / 台词 / 分镜走 addSource（纯素材卡，连到生成卡上才算绑定）。
      const payload = BOUND_KINDS.includes(it.kind)
        ? { action: 'addBound', kind: it.kind, ref: it.ref, title: it.title, shotId: it.shotId, lineIndex: it.lineIndex, seq: it.seq, refs: it.refs }
        : { action: 'addSource', kind: it.kind, ref: it.ref }
      const d = await act(payload, { quiet: true, noPaint: true })
      if (d) n += 1
    }
    await render(true)
    toast(n ? `导入了 ${n} 张卡` : '一张都没导进来', n ? 'info' : 'warn')
  }

  // ------------------------------------------------------------ 快捷键 / 工具 / 框选

  /**
   * 当前生效的快捷键表。用户改键位后 `ui.hotkeys` 的 JSON 变了才重建 ——
   * 每次按键都 resolveBindings 一遍是浪费，而且 resolve 出来的 Map 每次都新，
   * 拿去做 `combosOf` 反查也没法比。
   */
  function hotTable() {
    const ov = ctx.state.config?.ui?.hotkeys || {}
    const raw = JSON.stringify(ov)
    if (B.hot.raw !== raw || !B.hot.table) {
      B.hot = { raw, table: resolveBindings(HOTKEY_DEFAULTS, ov) }
    }
    return B.hot.table
  }

  /** 把一个卡 id 滚到画布正中（搜索命中后用）。 */
  function centerOn(id) {
    const n = nodeOf(id)
    if (!n) return
    const r = canvasBox().getBoundingClientRect()
    const k = vp().k
    B.chapter.viewport = {
      x: Math.round(r.width / 2 - (n.x + n.w / 2) * k),
      y: Math.round(r.height / 2 - (n.y + n.h / 2) * k),
      k,
    }
    applyTransform()
    queueViewportSave()
  }

  /** 按比例缩放（zoomIn / zoomOut 用，锚点取画布中心）。 */
  function zoomBy(factor) {
    const v = vp()
    const r = canvasBox().getBoundingClientRect()
    const cx = r.width / 2
    const cy = r.height / 2
    const k = Math.min(3, Math.max(0.2, v.k * factor))
    const wx = (cx - v.x) / v.k
    const wy = (cy - v.y) / v.k
    B.chapter.viewport = { x: Math.round(cx - wx * k), y: Math.round(cy - wy * k), k: Math.round(k * 1000) / 1000 }
    applyTransform()
    queueViewportSave()
  }

  function setTool(t) {
    B.tool = t === 'hand' ? 'hand' : 'move'
    const box = canvasBox()
    if (box) box.classList.toggle('hand', B.tool === 'hand' || B.spaceDown)
    toast(B.tool === 'hand' ? '平移：按住拖，画面跟着动' : '移动：拖卡片摆位', 'info')
  }

  /** 画布节点搜索：问一句关键词，命中第一张选中并居中。 */
  async function doSearch() {
    if (!askText) return toast('这个版本没有输入框组件', 'warn')
    const q = await askText({ title: '画布搜索', desc: '按标题 / 镜号 / 卡片标识找卡', placeholder: '例如 C01、林昭、image:…' })
    if (q == null) return
    const key = String(q).trim()
    if (!key) return
    const d = await act({ action: 'search', query: key }, { quiet: true, noPaint: true })
    const hits = Array.isArray(d?.hits) ? d.hits : []
    if (!hits.length) return toast(d?.say || '没找到匹配的卡', 'warn')
    selectCard(hits[0])
    centerOn(hits[0])
    toast(hits.length > 1 ? `找到 ${hits.length} 张，已跳到第一张` : '找到了', 'info')
  }

  /** 动作名 → 真事。查表拿到动作名之后统一从这里走。 */
  async function runHotkey(name) {
    const ids = selIds()
    switch (name) {
      case 'undo':
      case 'redo':
        await act({ action: name })
        return
      case 'group':
      case 'groupMerge':
      case 'ungroup':
        if (!ids.length) return toast('先选中要处理的卡片', 'warn')
        await act({ action: name, cardIds: ids })
        return
      case 'duplicate':
        if (!ids.length) return toast('先选中要复制的卡片', 'warn')
        await act({ action: 'duplicate', cardIds: ids })
        return
      case 'copy': {
        if (!ids.length) return toast('先选中要复制的卡片', 'warn')
        const d = await act({ action: 'copy', cardIds: ids }, { quiet: true, noPaint: true })
        if (d?.clip) {
          B.clip = d.clip
          toast(d.say || '复制好了', 'info')
        }
        return
      }
      case 'paste': {
        if (!B.clip) return toast('剪贴板是空的', 'warn')
        const d = await act({ action: 'paste', clip: B.clip })
        if (d?.cardIds?.length) selectCard(d.cardIds[0])
        return
      }
      case 'tidy':
        await act({ action: 'tidy' })
        return
      case 'search':
        await doSearch()
        return
      case 'delete': {
        // 素材卡不在这儿删：它们属于资产库，板上留一张就够（remove 那边也是这么分的）
        const gen = ids.map(nodeOf).filter((n) => n && GEN.includes(n.kind))
        if (!gen.length) return toast('选中的不是生成卡，删素材请回资产库', 'warn')
        for (const n of gen) await dropCard(n)
        return
      }
      case 'fitView':
        fit()
        return
      case 'zoomIn':
        zoomBy(1.2)
        return
      case 'zoomOut':
        zoomBy(1 / 1.2)
        return
      case 'newNode':
        await addGen('image')
        return
      case 'move':
        setTool('move')
        return
      case 'hand':
        setTool('hand')
        return
      default:
        return
    }
  }

  // ------------------------------------------------------------ 框选

  function startBand(ev) {
    const r = canvasBox().getBoundingClientRect()
    const x = ev.clientX - r.left
    const y = ev.clientY - r.top
    B.band = { x0: x, y0: y, x1: x, y1: y, moved: false }
    const box = canvasBox()
    if (box) {
      const d = el('div', 'board-band')
      d.id = 'board-band'
      box.appendChild(d)
    }
    window.addEventListener('pointermove', onBandMove)
    window.addEventListener('pointerup', onBandUp, { once: true })
  }

  function onBandMove(ev) {
    const b = B.band
    if (!b) return
    const r = canvasBox().getBoundingClientRect()
    b.x1 = ev.clientX - r.left
    b.y1 = ev.clientY - r.top
    if (!b.moved && Math.abs(b.x1 - b.x0) < 3 && Math.abs(b.y1 - b.y0) < 3) return
    b.moved = true
    const d = $('#board-band')
    if (d) {
      d.style.left = `${Math.min(b.x0, b.x1)}px`
      d.style.top = `${Math.min(b.y0, b.y1)}px`
      d.style.width = `${Math.abs(b.x1 - b.x0)}px`
      d.style.height = `${Math.abs(b.y1 - b.y0)}px`
    }
  }

  function onBandUp(ev) {
    window.removeEventListener('pointermove', onBandMove)
    const b = B.band
    B.band = null
    $('#board-band')?.remove()
    if (!b || !b.moved) return
    // 屏幕矩形 → 世界矩形，再和每张卡的矩形求交
    const r = canvasBox().getBoundingClientRect()
    const v = vp()
    const x1 = (Math.min(b.x0, b.x1) - v.x) / v.k
    const y1 = (Math.min(b.y0, b.y1) - v.y) / v.k
    const x2 = (Math.max(b.x0, b.x1) - v.x) / v.k
    const y2 = (Math.max(b.y0, b.y1) - v.y) / v.k
    const hit = B.chapter.nodes
      .filter((n) => n.x < x2 && n.x + n.w > x1 && n.y < y2 && n.y + n.h > y1)
      .map((n) => n.id)
    if (!hit.length) {
      selectCard('')
      return
    }
    // 按住 Ctrl 拖框 = 加进已选，否则替换
    const add = Boolean(ev?.ctrlKey || ev?.metaKey)
    if (!add) B.sel.clear()
    for (const id of hit) B.sel.add(id)
    for (const n of nodesBox()?.children ?? []) {
      n.classList.toggle('sel', B.sel.has(n.dataset.id))
    }
    paintHint()
    void r
  }

  // ------------------------------------------------------------ 绑定事件

  function bind() {
    const canvas = canvasBox()
    canvas?.addEventListener('pointerdown', (ev) => {
      const onBlank = ev.target === canvas || ev.target === nodesBox() || ev.target === $('#board-world')
      if (!onBlank) return
      // 手上还捏着一条线时，点空白是「放弃这条线」，不是「取消选中」——
      // 想取消选中得先落点或按 Esc，否则一次误点就把连线中断了还看不出原因。
      if (B.link) { cancelLink(); paintEdges(); return }
      // 中键 = 平移（快捷键表 mousePan 那条）。中键不触发选中，也不用 preventDefault 之外的修饰。
      if (ev.button === 1) {
        ev.preventDefault()
        startPan(ev)
        return
      }
      if (ev.button !== 0) return
      // 抓手工具 / 按住空格 = 拖哪儿都平移（pan 那条）
      if (B.tool === 'hand' || B.spaceDown) {
        startPan(ev)
        return
      }
      // Shift 拖空白 = 框选（boxSelect 那条）。不先清选中：框完才定。
      if (ev.shiftKey) {
        ev.preventDefault()
        startBand(ev)
        return
      }
      // 点空白 = 取消选中 + 开始平移
      selectCard('')
      startPan(ev)
    })
    canvas?.addEventListener('wheel', onWheel, { passive: false })

    $('#btn-board-mode').onclick = () => toggle()

    // 工具条上的换章下拉：只换板，不重画整个中栏（render(true) 会走一次 IPC）
    $('#board-chapter')?.addEventListener('change', (ev) => {
      const cid = String(ev.target.value || '')
      if (!cid || cid === ctx.state.chapterId) return
      ctx.state.chapterId = cid
      try { ctx.state.sel?.clear?.() } catch { /* 有的版本 sel 不是 Set */ }
      render(true).catch(() => {})
    })

    // 画布模式里 #tabs 收掉了，切换键得有个替身
    $('#board-exit').onclick = () => toggle()

    for (const btn of document.querySelectorAll('#board-pane [data-add]')) {
      btn.onclick = () => { openPick(btn.dataset.add).catch((e) => toast(String(e?.message || e), 'error')) }
    }
    for (const btn of document.querySelectorAll('#board-pane [data-bound]')) {
      btn.onclick = () => { openPick(btn.dataset.bound).catch((e) => toast(String(e?.message || e), 'error')) }
    }
    for (const btn of document.querySelectorAll('#board-pane [data-gen]')) {
      btn.onclick = () => addGen(btn.dataset.gen)
    }

    $('#board-reseed').onclick = async () => {
      const p = ctx.state.project
      const cid = ctx.state.chapterId || p?.chapters?.[0]?.id || ''
      if (!p || !cid) return
      try {
        const d = unwrap(await api.boardReseed(p.id, cid))
        if (d?.chapter) B.chapter = d.chapter
        paint()
        toast(d?.say || '重新导入了', 'info')
      } catch (e) {
        toast(String(e?.message || e), 'error')
      }
    }

    $('#board-fit').onclick = () => fit()

    $('#board-clean').onclick = async () => {
      const p = ctx.state.project
      const cid = ctx.state.chapterId || p?.chapters?.[0]?.id || ''
      if (!p || !cid) return
      const n = B.chapter.nodes.filter((x) => !GEN.includes(x.kind)).length
      if (!n) return toast('板上没有素材卡可收', 'warn')
      const d = await act({ action: 'clean' })
      if (d) B.sel.clear()
    }

    $('#bp-all').onclick = () => pickAll(true)
    $('#bp-none').onclick = () => pickAll(false)
    $('#bp-cancel').onclick = () => { B.pickKind = ''; $('#modal-board-pick').classList.remove('show') }
    $('#bp-ok').onclick = () => confirmPick()
    $('#modal-board-pick').addEventListener('click', (ev) => {
      if (ev.target.id === 'modal-board-pick') { B.pickKind = ''; $('#modal-board-pick').classList.remove('show') }
    })
    $('#bp-list').addEventListener('change', updateCount)

    // 键盘：全走快捷键表（HOTKEY_DEFAULTS + 用户改过的 ui.hotkeys），
    // 按下什么键就执行那件事 —— 设置页里改的键位在这里生效。
    window.addEventListener('keydown', (ev) => {
      if (!B.mode) return
      const tag = String(ev.target?.tagName || '').toLowerCase()
      if (tag === 'input' || tag === 'textarea' || ev.target?.isContentEditable) return

      // 空格按住 = 临时抓手（pan 那条）。先记状态，再走查表 —— 否则按下去
      // 那一刻查不到（`Space` 单独一条在表里是 hold，不是敲一下的键）。
      if (ev.code === 'Space' && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        if (!B.spaceDown) {
          B.spaceDown = true
          canvasBox()?.classList.add('hand')
        }
        ev.preventDefault()
        return
      }
      // Esc 的两件优先事：放弃正在连的线 / 清掉选中。这两件在表里没有键位
      // （Esc 是取消语，不该占掉一条可重绑的动作），所以放在查表之前。
      if (ev.key === 'Escape') {
        if (B.link) {
          ev.preventDefault()
          cancelLink()
          paintEdges()
          return
        }
        if (B.sel.size) {
          ev.preventDefault()
          selectCard('')
          return
        }
        return
      }

      const name = matchAction(ev, hotTable())
      if (!name) return
      ev.preventDefault()
      runHotkey(name).catch((e) => toast(String(e?.message || e), 'error'))
    })

    // 松开空格 = 抓手结束。用 keyup + blur 两条，切窗口回来时不会卡在抓手态。
    window.addEventListener('keyup', (ev) => {
      if (ev.code !== 'Space') return
      B.spaceDown = false
      if (B.tool !== 'hand') canvasBox()?.classList.remove('hand')
    })
    window.addEventListener('blur', () => {
      B.spaceDown = false
      B.altDown = false
      if (B.tool !== 'hand') canvasBox()?.classList.remove('hand')
    })

    // 生成进度：只认带 boardCardId 的那几条，按卡高亮
    try {
      api.onProgress((ev) => {
        if (!ev?.boardCardId) return
        if (ev.phase === 'shotImage' || ev.phase === 'shotVideo' || ev.phase === 'shotAudio') {
          const n = nodeOf(ev.boardCardId)
          if (!n) return
          const run = nodesBox()?.querySelector(`.bcard[data-id="${CSS.escape(ev.boardCardId)}"] .bcard-run`)
          if (run) {
            run.classList.add('busy')
            run.textContent = ev.message || '生成中…'
          }
        }
      })
    } catch { /* 老版本没有这条通道 */ }
  }

  // ------------------------------------------------------------ 对外

  return {
    get mode() { return B.mode },
    bind,
    applyMode,
    toggle,
    render,
    /** renderCards 每次跑完都会调它：画布模式开着就重画一遍。 */
    sync() {
      applyMode()
      if (B.mode) render().catch(() => {})
    },
    fit,
  }
}

export default { mountBoard }
