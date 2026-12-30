/**
 * 西柚手机端 · 对话页（2026-12-20，M2）
 *
 * 对着电脑上同一个 Agent 说话：
 *   · 历史消息 / 过程（思考、动手、工具结果）/ 待确认卡片（同意 / 跳过）
 *   · 暂停 / 重置 / 审批档位（每步问我 · 半自动 · 全自动）/ 落库 · 候选
 *   · 侧栏能力卡里的「清单」「专家团队」（点成员看他在干什么）
 *   · 实时事件走 WebSocket；断线重连后用 since 补发漏掉的事件
 *
 * 渲染分块：头部状态、面板（清单/专家团）、消息区 各自重画，输入框是常驻 DOM，
 * 事件刷新不会把正在打的字或焦点弄丢。
 */
import { rpc } from './api.js'
import * as U from './ui.js'

const { h } = U

const MODE_LABEL = { step: '每步问我', auto: '半自动', full: '全自动' }
const MODE_DESC = { step: '每个会改东西/花钱的动作都停下来问你', auto: '出片和跑命令才停', full: '自己做主，只在最后告诉你结果' }

function labelOfStep(ev) {
  return String(ev.label || ev.tool || '动手')
}

export function createChat(ctx) {
  const { S } = ctx
  const els = {}
  let loadedFor = ''
  let state = null // flow:agentState 的结果
  let bgStatus = {} // 后台会话的实时状态：sessionId -> 'run' | 'wait'
  let todo = []
  let team = null
  let modelCatalog = null // remote:models 的结果：{ active, providers:[{id,label,model,models}] }
  let modelErr = '' // 读模型清单失败的原因（电脑端没重启时最常出现）
  /** 专家团队卡展开状态：默认收起（和电脑端一致），点标题栏切换并记住 */
  const TEAM_OPEN_KEY = 'xyt.mobile.teamOpen'
  let teamOpen = (() => {
    try {
      return localStorage.getItem(TEAM_OPEN_KEY) === '1'
    } catch {
      return false
    }
  })()
  let member = null // { loading, data, error, id }
  let draft = ''
  /** 待发送的图片：[{ name, mimeType, dataBase64, previewUrl, sizeBytes }]（手机相册/拍照压缩后） */
  let pendingImgs = []
  let sending = false
  let live = { status: 'idle', text: '', trace: [] }
  let loadSeq = 0
  let softTimer = null
  let busyPoll = null
  let disposed = false

  const pid = () => String(S.projectId || '')

  // ── 多会话（2026-12-21）：活动会话由电脑端 project.agent.activeSessionId 决定，手机跟着它走
  const activeSid = () => String(state?.activeSessionId || state?.sessionId || '')
  const sessionList = () => (Array.isArray(state?.sessions) ? state.sessions : [])
  const sessionTitle = () => String(state?.sessionTitle || '新会话')
  const runningSet = () => new Set([
    ...(Array.isArray(state?.running) ? state.running.map(String) : []),
    ...Object.keys(bgStatus).filter((k) => bgStatus[k] === 'run'),
  ])
  const sidState = (s) => {
    const sid = String(s?.id || '')
    if (s?.hasPending || bgStatus[sid] === 'wait') return 'wait'
    if (runningSet().has(sid)) return 'run'
    return ''
  }
  const activeDotState = () => {
    if (state?.pending) return 'wait'
    if (isBusy() || runningSet().has(activeSid())) return 'run'
    return ''
  }

  function isBusy() {
    return sending || live.status === 'thinking' || live.status === 'tool'
  }

  function statusText() {
    if (live.status !== 'idle' && live.text) return live.text
    if (state?.pending) return '等你点头'
    if (sending) return '正在等它回话…'
    return '待命'
  }

  // ────────────────────────────────────────────── 数据

  async function loadAll(soft = false) {
    const id = pid()
    if (!id) return
    const seq = ++loadSeq
    if (!soft && !state) paintFeed()
    try {
      const [st, td, tm, mc] = await Promise.all([
        rpc('flow:agentState', id),
        rpc('cap:call', 'tool-todo', 'read', id).catch(() => null),
        rpc('expert:team', id).catch(() => null),
        rpc('remote:models').then((r) => ({ ok: true, r })).catch((e) => ({ ok: false, e })),
      ])
      if (seq !== loadSeq || disposed) return
      if (id !== pid()) return
      state = st
      bgStatus = {}
      todo = Array.isArray(td) ? td : Array.isArray(td?.todo) ? td.todo : []
      team = tm && typeof tm === 'object' ? tm : null
      if (mc && mc.ok) {
        modelCatalog = mc.r && typeof mc.r === 'object' ? mc.r : null
        modelErr = ''
      } else {
        modelCatalog = null
        modelErr = mc?.e?.message || '读不到模型清单'
      }
      if (!isBusy()) {
        const runNow = Array.isArray(st.running) && st.running.map(String).includes(activeSid())
        if (runNow && !state.pending) {
          live.status = 'thinking'
          live.text = '它正在干活（电脑上或别的设备发起的），过程会实时出现…'
        } else {
          live.status = state.pending ? 'wait' : 'idle'
          if (!state.pending) live.text = ''
        }
      }
    } catch (e) {
      if (seq !== loadSeq || disposed) return
      if (e?.code === 'UNAUTHORIZED') return
      U.toast(e?.message || '读取对话失败', 'error')
      if (!state) state = { history: [], pending: null, error: e?.message || '读取失败' }
    }
    paintHead()
    paintPanel()
    paintFeed()
  }

  function softRefresh(delay = 220) {
    if (softTimer) clearTimeout(softTimer)
    softTimer = setTimeout(() => {
      softTimer = null
      loadAll(true)
    }, delay)
  }

  // ────────────────────────────────────────────── 实时事件（由主 app 转进来）

  function onEvent(ev) {
    if (!ev || disposed) return
    if (ev.projectId && pid() && String(ev.projectId) !== pid()) return
    if (!pid()) return
    const t = String(ev.type || '')
    // 别的会话的事件：不画进当前对话，只更新会话条 / 列表上的状态点
    const evSid = String(ev.sessionId || '')
    const curSid = activeSid()
    if (evSid && curSid && evSid !== curSid) {
      if (t === 'thinking' || t === 'tool-pick' || t === 'progress') bgStatus[evSid] = 'run'
      else if (t === 'need-confirm') bgStatus[evSid] = 'wait'
      else if (t === 'idle' || t === 'reply' || t === 'error' || t === 'aborted') {
        delete bgStatus[evSid]
        softRefresh(200)
      }
      paintHeadLive()
      return
    }
    if (t === 'user-message') {
      // 别处（电脑 / 另一台手机）发的消息：刷一下历史把它画出来。
      // 自己发的那条已经在 doSend 里乐观画过，重画按 history 来，不会重复。
      softRefresh(120)
      return
    }
    if (t === 'thinking') {
      const cap = Number(ev.maxSteps)
      const text = ev.routeRetry ? String(ev.text || '正在切换路由组候选') : Number.isFinite(cap) && cap > 0 ? `正在思考（第 ${ev.step}/${cap} 步）` : `正在思考（第 ${ev.step || ''} 步）`
      live.status = 'thinking'
      live.text = text
      pushTrace('doing', 'thinking', text)
      paintHeadLive()
      paintFeed()
      return
    }
    if (t === 'tool-pick') {
      live.status = 'tool'
      live.text = `正在：${labelOfStep(ev)}`
      settleDoing()
      live.trace.push({ state: 'doing', text: String(labelOfStep(ev)), summary: '' })
      trimTrace()
      paintHeadLive()
      paintFeed()
      return
    }
    if (t === 'tool-done') {
      settleDoing(ev.ok === false ? 'bad' : 'done', String(ev.summary || '').replace(/\s+/g, ' ').trim())
      paintFeed()
      if (ev.ok !== false && /manuscript|chapter/.test(String(ev.tool || ''))) softRefresh(350)
      return
    }
    if (t === 'progress') {
      const msg = String(ev.progressText || ev.message || ev.text || '').trim()
      if (msg) {
        live.status = 'thinking'
        live.text = msg
        live.trace.push({ state: 'doing', text: msg, summary: '' })
        trimTrace()
        paintHeadLive()
        paintFeed()
      }
      return
    }
    if (t === 'context') {
      const msg = String(ev.text || '').trim()
      if (msg) {
        live.trace.push({ state: 'note', text: msg, summary: '' })
        trimTrace()
        paintFeed()
      }
      return
    }
    if (t === 'reply') {
      live.status = 'idle'
      live.text = ''
      live.trace = []
      softRefresh(160)
      return
    }
    if (t === 'need-confirm') {
      live.status = 'wait'
      live.text = '等你点头'
      settleDoing('wait')
      softRefresh(160)
      return
    }
    if (t === 'error') {
      live.status = 'idle'
      live.text = ''
      live.trace.push({ state: 'bad', text: `出错：${String(ev.message || '不知道哪出错了')}`, summary: '' })
      softRefresh(200)
      return
    }
    if (t === 'aborted') {
      live.status = 'idle'
      live.text = '已暂停'
      live.trace.push({ state: 'note', text: '已暂停', summary: '' })
      softRefresh(200)
      return
    }
    if (t === 'idle') {
      sending = false
      if (live.status !== 'wait') live.status = 'idle'
      paintHeadLive()
      softRefresh(120)
    }
  }

  function pushTrace(state, text, summary = '') {
    // 同一条「正在思考」只留最后一条，别刷屏
    const last = live.trace[live.trace.length - 1]
    if (last && last.state === 'doing' && state === 'doing' && last.text === text) return
    settleDoing()
    live.trace.push({ state, text, summary })
    trimTrace()
  }
  function settleDoing(state = 'done', summary = '') {
    for (let i = live.trace.length - 1; i >= 0; i--) {
      if (live.trace[i].state === 'doing') {
        live.trace[i].state = state
        if (summary) live.trace[i].summary = summary
        return
      }
    }
  }
  function trimTrace() {
    if (live.trace.length > 40) live.trace.splice(0, live.trace.length - 40)
  }

  // ────────────────────────────────────────────── 操作

  /** 把一张相册/拍照图片压到最长边 1280 的 JPEG，转 base64（手机流量小、电脑也不至于爆请求体）。 */
  async function compressImage(file) {
    const url = URL.createObjectURL(file)
    try {
      const img = await new Promise((resolve, reject) => {
        const im = new Image()
        im.onload = () => resolve(im)
        im.onerror = () => reject(new Error('这张图片读不出来'))
        im.src = url
      })
      const maxSide = 1280
      const scale = Math.min(1, maxSide / Math.max(img.naturalWidth || 1, img.naturalHeight || 1))
      const w = Math.max(1, Math.round((img.naturalWidth || 1) * scale))
      const h = Math.max(1, Math.round((img.naturalHeight || 1) * scale))
      const cv = document.createElement('canvas')
      cv.width = w
      cv.height = h
      const g = cv.getContext('2d')
      g.fillStyle = '#fff'
      g.fillRect(0, 0, w, h)
      g.drawImage(img, 0, 0, w, h)
      const dataUrl = cv.toDataURL('image/jpeg', 0.82)
      const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1)
      return { name: file.name || 'photo.jpg', mimeType: 'image/jpeg', dataBase64: b64, previewUrl: dataUrl, sizeBytes: Math.round((b64.length * 3) / 4) }
    } finally {
      try {
        URL.revokeObjectURL(url)
      } catch {
        /* 忽略 */
      }
    }
  }

  function paintThumbs() {
    if (!els.thumbs) return
    U.clear(els.thumbs)
    els.thumbs.hidden = !pendingImgs.length
    pendingImgs.forEach((im, i) => {
      els.thumbs.appendChild(h('div', { class: 'thumb' },
        h('img', { src: im.previewUrl, alt: '' }),
        h('button', {
          class: 'thumb-x', type: 'button', 'aria-label': '去掉这张图',
          onclick: () => {
            pendingImgs.splice(i, 1)
            paintThumbs()
            updateSendBtn()
          },
        }, '×'),
      ))
    })
    updateSendBtn()
  }

  async function addImages(files) {
    const list = [...(files || [])].filter(Boolean).slice(0, 4)
    for (const f of list) {
      if (pendingImgs.length >= 4) {
        U.toast('一次最多带 4 张图')
        break
      }
      if (!/^image\//.test(f.type || '')) continue
      try {
        const im = await compressImage(f)
        if (im.sizeBytes > 3 * 1024 * 1024) {
          U.toast(`「${f.name || '图片'}」压完还是太大（超过 3MB），换一张小点的`, 'warn')
          continue
        }
        pendingImgs.push(im)
      } catch (e) {
        U.toast(e?.message || '图片处理失败', 'error')
      }
    }
    paintThumbs()
  }

  async function doSend(textArg) {
    const id = pid()
    if (!id) return U.toast('先在右上角选一个项目', 'warn')
    const text = String(textArg ?? draft ?? '').trim()
    const imgs = pendingImgs.slice()
    if (!text && !imgs.length) return
    if (isBusy()) return U.toast('它还在忙，等这一步做完或者先点暂停')
    draft = ''
    if (els.input) {
      els.input.value = ''
      autoGrow(els.input)
    }
    const payloadImgs = imgs.map(({ name, mimeType, dataBase64 }) => ({ name, mimeType, dataBase64 }))
    pendingImgs = []
    paintThumbs()
    sending = true
    live = { status: 'thinking', text: '已发送，等它开始…', trace: [] }
    // 先把用户消息画上去（不等刷新），看起来才跟手
    if (state && Array.isArray(state.history)) {
      state.history = [...state.history, { role: 'user', text, at: Date.now(), images: imgs.map((im) => ({ previewUrl: im.previewUrl, name: im.name })) }]
      state.pending = null
    }
    paintHeadLive()
    paintFeed()
    scrollBottom()
    try {
      await rpc('flow:agentSend', id, text, payloadImgs, activeSid())
    } catch (e) {
      U.toast(e?.message || '发送失败', 'error')
      live.status = 'idle'
      live.text = ''
      softRefresh(60)
    } finally {
      sending = false
      softRefresh(60)
      paintHeadLive()
    }
  }

  async function doAct(kind) {
    const id = pid()
    const p = state?.pending
    if (!id || !p) return
    if (sending) return
    sending = true
    live.status = 'thinking'
    live.text = kind === 'approve' ? '已同意，它继续做了…' : '已跳过这一步'
    live.trace = []
    if (state) state.pending = null
    paintHeadLive()
    paintFeed()
    try {
      if (kind === 'approve') await rpc('flow:agentApprove', id, p.pendingId || '', activeSid())
      else await rpc('flow:agentSkip', id, p.pendingId || '', activeSid())
    } catch (e) {
      U.toast(e?.message || '操作失败', 'error')
    } finally {
      sending = false
      softRefresh(60)
      paintHeadLive()
    }
  }

  async function doAbort() {
    const id = pid()
    if (!id) return
    try {
      await rpc('flow:agentAbort', id, { sessionId: activeSid() })
      U.toast('已暂停')
    } catch (e) {
      U.toast(e?.message || '暂停失败', 'error')
    }
    softRefresh(80)
  }

  async function doReset() {
    const id = pid()
    if (!id) return
    const yes = await U.confirmDlg('清掉这个项目在电脑上的对话记录？历史会被清空，但已经写进章节 / 设定 / 镜头里的内容不受影响。', { okText: '清空对话', danger: true })
    if (!yes) return
    try {
      await rpc('flow:agentReset', id, activeSid())
      state = null
      live = { status: 'idle', text: '', trace: [] }
      await loadAll()
      U.toast('对话已清空')
    } catch (e) {
      U.toast(e?.message || '重置失败', 'error')
    }
  }

  // ── 会话操作（新建 / 切换 / 改名 / 删除）

  function resetLive() {
    live = { status: 'idle', text: '', trace: [] }
    sending = false
    pendingImgs = []
    paintThumbs()
  }

  async function newSession() {
    const id = pid()
    if (!id) return
    try {
      await rpc('flow:agentSessionNew', id, {})
      resetLive()
      state = null
      await loadAll()
      U.toast('已新建会话')
    } catch (e) {
      U.toast(e?.message || '新建会话失败', 'error')
    }
  }

  async function switchSession(sid) {
    const id = pid()
    const target = String(sid || '')
    if (!id || !target || target === activeSid()) return
    try {
      await rpc('flow:agentSessionSwitch', id, target)
      resetLive()
      state = null
      await loadAll()
    } catch (e) {
      U.toast(e?.message || '切换会话失败', 'error')
    }
  }

  async function renameSession(sid, curTitle) {
    const id = pid()
    if (!id) return false
    const t = await U.promptDlg({ title: '重命名会话', value: curTitle || '', placeholder: '会话名字', okText: '保存' })
    const clean = String(t ?? '').replace(/\s+/g, ' ').trim()
    if (!clean) return false
    try {
      await rpc('flow:agentSessionRename', id, sid, clean)
      await loadAll(true)
      return true
    } catch (e) {
      U.toast(e?.message || '改名失败', 'error')
      return false
    }
  }

  async function deleteSession(sid, title, running) {
    const id = pid()
    if (!id) return false
    if (running) {
      U.toast('这个会话还在跑，先暂停再删', 'warn')
      return false
    }
    const yes = await U.confirmDlg(`删掉会话「${title || '新会话'}」？它的对话记录会一起删掉，项目里的章节 / 镜头 / 图片不受影响。`, { okText: '删除会话', danger: true })
    if (!yes) return false
    try {
      const wasActive = String(sid) === activeSid()
      await rpc('flow:agentSessionDelete', id, sid)
      if (wasActive) {
        resetLive()
        state = null
      }
      await loadAll()
      return true
    } catch (e) {
      U.toast(e?.message || '删除失败', 'error')
      return false
    }
  }

  function fmtSessTime(ts) {
    const n = Number(ts) || 0
    if (!n) return ''
    const d = new Date(n)
    const now = new Date()
    const pad = (x) => String(x).padStart(2, '0')
    if (d.toDateString() === now.toDateString()) return `${pad(d.getHours())}:${pad(d.getMinutes())}`
    return `${d.getMonth() + 1}/${d.getDate()}`
  }

  function openSessionSheet() {
    const id = pid()
    if (!id) return
    const body = h('div', { class: 'sess-sheet' })
    const sheet = U.openSheet({ title: '会话', content: body })
    const paint = () => {
      U.clear(body)
      const list = sessionList()
      const cur = activeSid()
      body.appendChild(h('div', { class: 'sess-sheet-top' },
        h('span', { class: 'hint', text: `共 ${list.length} 条会话 · 项目资产共享` }),
        h('button', {
          class: 'btn mini primary', type: 'button',
          onclick: async () => { sheet.close(); await newSession() },
        }, '＋ 新建会话'),
      ))
      const box = h('div', { class: 'sess-list' })
      for (const s of list) {
        const sid = String(s.id || '')
        const st = sidState(s)
        const running = st === 'run'
        const bits = []
        if (running) bits.push('运行中')
        else if (st === 'wait') bits.push('待确认')
        if (s.messageCount) bits.push(`${s.messageCount} 条`)
        if (s.updatedAt) bits.push(fmtSessTime(s.updatedAt))
        box.appendChild(h('div', { class: `sess-item${sid === cur ? ' active' : ''}` },
          h('span', { class: `sess-dot${st ? ` ${st}` : ''}` }),
          h('button', {
            class: 'sess-main', type: 'button',
            onclick: async () => {
              sheet.close()
              if (sid !== cur) await switchSession(sid)
            },
          },
            h('span', { class: 'sess-item-title', text: s.title || '新会话' }),
            h('span', { class: 'sess-item-meta', text: bits.join(' · ') || '空会话' }),
          ),
          h('button', {
            class: 'sess-act', type: 'button',
            onclick: async () => { const ok = await renameSession(sid, s.title); if (ok) paint() },
          }, '改'),
          h('button', {
            class: 'sess-act danger', type: 'button', disabled: running,
            onclick: async () => { const ok = await deleteSession(sid, s.title, running); if (ok) paint() },
          }, '删'),
        ))
      }
      body.appendChild(box)
    }
    paint()
  }

  async function setMode(field, value) {
    const id = pid()
    if (!id) return
    try {
      if (field === 'mode') await rpc('flow:agentSetMode', id, value)
      else await rpc('flow:agentSetDraftTarget', id, value)
      if (state) state[field === 'mode' ? 'mode' : 'draftTarget'] = value
      paintHead()
      U.toast(field === 'mode' ? `审批档位：${MODE_LABEL[value] || value}` : value === 'candidate' ? '落库方式：只给候选，采用才写进去' : '落库方式：直接写进项目')
    } catch (e) {
      U.toast(e?.message || '设置失败', 'error')
      paintHead()
    }
  }

  async function toggleTodo(t, done) {
    const id = pid()
    if (!id) return
    try {
      await rpc('cap:call', 'tool-todo', 'toggle', id, t.id)
      const cur = Array.isArray(todo) ? todo.map((x) => (x.id === t.id ? { ...x, state: done ? 'done' : 'todo' } : x)) : []
      todo = cur
      paintPanel()
    } catch (e) {
      U.toast(e?.message || '改不了清单', 'error')
    }
  }

  async function addTodo() {
    const id = pid()
    if (!id) return
    const t = await U.promptDlg({ title: '加一条清单', placeholder: '要做什么？' })
    if (!t || !String(t).trim()) return
    try {
      await rpc('cap:call', 'tool-todo', 'add', id, String(t).trim())
      await loadAll(true)
    } catch (e) {
      U.toast(e?.message || '加不上', 'error')
    }
  }

  async function openMember(m) {
    const id = pid()
    if (!id) return
    member = { id: m.id, loading: true, data: null, error: '' }
    paintPanel()
    try {
      const d = await rpc('expert:member', id, m.id)
      if (!member || member.id !== m.id) return
      member = { id: m.id, loading: false, data: d, error: d?.ok === false ? d.error || '读不到' : '' }
    } catch (e) {
      member = { id: m.id, loading: false, data: null, error: e?.message || '读不到' }
    }
    paintPanel()
  }

  function closeMember() {
    member = null
    paintPanel()
  }

  // ────────────────────────────────────────────── 视图：头部

  function autoGrow(ta) {
    ta.style.height = 'auto'
    ta.style.height = `${Math.min(160, Math.max(38, ta.scrollHeight))}px`
  }

  function selectBox(value, options, onChange) {
    const sel = h('select', { class: 'mini-sel' })
    for (const [v, label] of options) {
      const o = h('option', { value: v }, label)
      if (v === value) o.selected = true
      sel.appendChild(o)
    }
    sel.addEventListener('change', () => onChange(sel.value))
    return sel
  }

  /** 模型名太长（token/deepseek/deepseek-v4.1-flash-1214-free）：手机上只显示末段，全名放 title。 */
  function shortModelName(id) {
    const s = String(id || '')
    const parts = s.split('/').filter(Boolean)
    return parts.length > 1 ? parts[parts.length - 1] : s
  }

  /** 当前模型显示名（末段）；取不到就退回主进程给的 modelLabel。 */
  function currentModelText() {
    const providers = Array.isArray(modelCatalog?.providers) ? modelCatalog.providers : []
    const activeId = String(modelCatalog?.active || state?.providerId || '')
    const p = providers.find((x) => String(x?.id) === activeId)
    const m = String(p?.model || '')
    return m ? shortModelName(m) : state?.modelLabel || '模型'
  }

  /** 某个通道里模型名怎么显示：默认末段；同通道里末段重名就退成末两段。 */
  function modelLabelIn(p, id) {
    const all = (Array.isArray(p?.models) ? p.models : []).map(String)
    // 电脑端探活带回来的显示名（网关路由组那种自己起的名字，如「DS4.1F」）
    const lab = p?.labels && typeof p.labels === 'object' ? String(p.labels[String(id)] || '').trim() : ''
    const s = shortModelName(id)
    const same = all.filter((x) => shortModelName(x) === s).length
    const fallback = same > 1 ? String(id).split('/').filter(Boolean).slice(-2).join('/') : s
    return lab || fallback
  }

  const CHANNEL_TABS = [
    ['llm', '文本'],
    ['image', '生图'],
    ['video', '生视频'],
    ['tts', '音频'],
    ['music', '音乐'],
    ['edit', '剪辑'],
  ]
  const CHANNEL_LABEL = Object.fromEntries(CHANNEL_TABS)

  /**
   * 选模型弹层（2026-12-20 晚）：原生 <select> 在手机上是一长串单选圆点，几十个模型根本没法翻。
   * 改成「通道 tab + 搜索框 + 分组列表」：五类通道（文本 / 生图 / 生视频 / 音频 / 剪辑）都在这里切。
   */
  function openModelPicker() {
    const channels = modelCatalog?.channels && typeof modelCatalog.channels === 'object' ? modelCatalog.channels : null
    const llmProviders = Array.isArray(modelCatalog?.providers) ? modelCatalog.providers : []
    if (!llmProviders.length && !channels) return showModelHelp()
    let kind = 'llm'
    const opened = new Set()
    const openedFull = new Set() // 超过一屏的模型组：先给前 150 个，「显示全部」再铺开
    const search = h('input', {
      class: 'mp-search',
      type: 'search',
      placeholder: '搜模型名 / 通道…',
      autocomplete: 'off',
      spellcheck: 'false',
      enterkeyhint: 'search',
    })
    const list = h('div', { class: 'mp-list' })
    const tabs = h('div', { class: 'mp-tabs' })
    const sheet = U.openSheet({ title: '切换模型', content: h('div', { class: 'mp-wrap' }, tabs, search, list) })

    const chOf = (k) => {
      if (channels && channels[k]) return channels[k]
      if (k === 'llm') return { kind: 'llm', label: '文本', active: String(modelCatalog?.active || ''), providers: llmProviders }
      return { kind: k, label: CHANNEL_LABEL[k] || k, active: '', providers: [] }
    }

    const paintTabs = () => {
      U.clear(tabs)
      for (const [k, label] of CHANNEL_TABS) {
        const ch = chOf(k)
        const n = Array.isArray(ch?.providers) ? ch.providers.length : 0
        tabs.appendChild(h('button', {
          class: `mp-tab${kind === k ? ' on' : ''}`,
          type: 'button',
          onclick: () => {
            if (kind === k) return
            kind = k
            search.value = ''
            opened.clear()
            openedFull.clear()
            paintTabs()
            paint()
          },
        }, n ? `${label} ${n}` : label))
      }
    }

    const item = (ch, p, m, showProvider) => {
      const activeId = String(ch?.active || '')
      const curModel = String((ch?.providers || []).find((x) => String(x?.id) === activeId)?.model || '')
      const on = String(p?.id) === activeId && m === curModel
      const sub = showProvider ? `${String(p?.label || p?.id)} · ${m}` : m
      return h('button', {
        class: `mp-item${on ? ' on' : ''}`,
        type: 'button',
        onclick: () => {
          sheet.close()
          if (on) return
          setChannelModel(kind, String(p?.id || ''), m)
        },
      },
        h('span', { class: 'mp-item-main' },
          h('span', { class: 'mp-item-name', text: modelLabelIn(p, m) }),
          h('span', { class: 'mp-item-sub', text: sub }),
        ),
        on ? h('span', { class: 'mp-check', text: '✓' }) : null,
      )
    }

    const paint = () => {
      const ch = chOf(kind)
      const providers = Array.isArray(ch?.providers) ? ch.providers : []
      const activeId = String(ch?.active || '')
      const sorted = [...providers].sort((a, b) => (String(a?.id) === activeId ? -1 : String(b?.id) === activeId ? 1 : 0))
      const q = search.value.trim().toLowerCase()
      U.clear(list)
      if (!providers.length) {
        list.appendChild(h('div', { class: 'mp-empty', text: kind === 'edit' ? '还没有能看图的通道（剪辑通道用的是文本通道里带视觉模型的那几家）' : '这一类通道还没配置' }))
        return
      }
      if (!opened.size) opened.add(activeId || String(providers[0]?.id || ''))
      if (q) {
        let n = 0
        for (const p of sorted) {
          const pl = String(p?.label || p?.id || '').toLowerCase()
          const pid = String(p?.id || '').toLowerCase()
          const hits = (Array.isArray(p?.models) ? p.models : []).map(String).filter((m) => {
            const ml = m.toLowerCase()
            return ml.includes(q) || pl.includes(q) || pid.includes(q)
          })
          for (const m of hits) {
            if (n >= 120) break
            n++
            list.appendChild(item(ch, p, m, true))
          }
        }
        if (!n) list.appendChild(h('div', { class: 'mp-empty', text: `没有匹配「${search.value.trim()}」的模型` }))
        return
      }
      for (const p of sorted) {
        const pid = String(p?.id || '')
        const isCur = pid === activeId
        const models = (Array.isArray(p?.models) ? p.models : p?.model ? [p.model] : []).map(String)
        const open = opened.has(pid)
        list.appendChild(h('button', {
          class: `mp-group-head${isCur ? ' cur' : ''}`,
          type: 'button',
          'aria-expanded': open ? 'true' : 'false',
          onclick: () => {
            if (opened.has(pid)) opened.delete(pid)
            else opened.add(pid)
            paint()
          },
        },
          h('span', { class: 'mp-caret', text: open ? '▾' : '▸' }),
          h('span', { class: 'mp-group-name', text: String(p?.label || pid) }),
          isCur ? h('span', { class: 'mp-cur-tag', text: '当前' }) : null,
          h('span', { class: 'mp-count', text: `${models.length}` }),
        ))
        if (!open) continue
        if (!models.length) list.appendChild(h('div', { class: 'mp-empty small', text: '这个通道还没配模型' }))
        // 大清单（openrouter 四百多条）先铺一屏，免得手机一次塞几百个按钮卡住；
        // 剩下的点一下「显示全部」或直接用上面的搜索框。
        const LIMIT = 150
        const full = openedFull.has(pid)
        const shown = full ? models : models.slice(0, LIMIT)
        for (const m of shown) list.appendChild(item(ch, p, m, false))
        if (!full && models.length > LIMIT) {
          list.appendChild(h('button', {
            class: 'mp-more', type: 'button',
            onclick: () => { openedFull.add(pid); paint() },
          }, `显示全部 ${models.length} 个（还有 ${models.length - LIMIT} 个）`))
        }
      }
    }

    search.addEventListener('input', paint)
    paintTabs()
    paint()
    // 打开时顺手拉一次最新清单：电脑端刚探活完的新模型/新路由不用重进页面就能看到
    Promise.resolve(rpc('remote:models')).then((r) => {
      if (!r || typeof r !== 'object' || !Array.isArray(r.providers)) return
      const before = JSON.stringify((modelCatalog || {}).providers || [])
      if (JSON.stringify(r.providers) === before) return
      modelCatalog = r
      paintTabs()
      paint()
    }).catch(() => {})
  }

  /** 读不到模型清单时点标签：把真实原因说清楚，别让用户以为按钮坏了。 */
  function showModelHelp() {
    if (!modelErr) return U.toast('正在读取模型清单…')
    U.toast(`换不了模型：${modelErr}`, 'warn', 5200)
  }

  async function setChannelModel(kind, providerId, modelId) {
    try {
      await rpc('remote:setChannelModel', kind, providerId, modelId)
      U.toast(kind === 'llm' ? '已换文本模型' : `已换${CHANNEL_LABEL[kind] || kind}模型`)
      await loadAll(true)
    } catch (e) {
      U.toast(e?.message || '换模型失败', 'error')
    }
  }

  /** 兼容旧调用：只切文本模型。 */
  async function setModel(providerId, modelId) {
    return setChannelModel('llm', providerId, modelId)
  }

  function paintHead() {
    if (!els.head) return
    // 用户正在点下拉（尤其 iOS）：别在 2.5 秒刷新时把展开的列表换掉
    if (els.head.contains(document.activeElement) && document.activeElement.tagName === 'SELECT') return
    U.clear(els.head)
    if (!pid()) {
      els.head.hidden = true
      return
    }
    els.head.hidden = false
    const st = live.status
    const dotCls = state?.pending ? 'wait' : isBusy() ? 'busy' : 'idle'
    const ad = activeDotState()
    els.head.appendChild(h('div', { class: 'sess-row' },
      h('button', { class: 'sess-btn', type: 'button', 'aria-label': '切换会话', onclick: openSessionSheet },
        h('span', { class: 'sess-ico', text: '≡' }),
        h('span', { class: 'sess-title', text: sessionTitle() }),
        h('span', { class: `sess-dot${ad ? ` ${ad}` : ''}`, 'data-role': 'sess-dot' }),
        h('span', { class: 'sess-caret', text: '▾' }),
      ),
      h('button', { class: 'btn mini ghost sess-new', type: 'button', onclick: newSession }, '＋ 新建'),
    ))
    const row1 = h('div', { class: 'chat-status-row' },
      h('span', { class: `dot ${dotCls}` }),
      h('span', { class: 'chat-status-text', 'data-role': 'status' }, statusText()),
      h('span', { class: 'spacer' }),
      modelCatalog && Array.isArray(modelCatalog.providers) && modelCatalog.providers.length
        ? h('button', { class: 'chat-model as-btn pick', type: 'button', 'aria-label': '切换模型', onclick: openModelPicker }, `${currentModelText()} ▾`)
        : h('button', { class: `chat-model as-btn${modelErr ? ' warn' : ''}`, type: 'button', onclick: showModelHelp }, state?.modelLabel || '模型'),
    )
    els.head.appendChild(row1)
    const row2 = h('div', { class: 'chat-ctl-row' })
    row2.appendChild(selectBox(state?.mode || 'auto', [['step', MODE_LABEL.step], ['auto', MODE_LABEL.auto], ['full', MODE_LABEL.full]], (v) => setMode('mode', v)))
    row2.appendChild(selectBox(state?.draftTarget || 'commit', [['commit', '落库'], ['candidate', '候选']], (v) => setMode('draftTarget', v)))
    row2.appendChild(h('span', { class: 'chat-ctl-hint', text: MODE_DESC[state?.mode || 'auto'] || '' }))
    row2.appendChild(h('span', { class: 'spacer' }))
    row2.appendChild(h('button', { class: 'btn mini ghost', type: 'button', onclick: doReset }, '重置'))
    els.head.appendChild(row2)
    void st
  }

  /** 只改状态行文字/圆点，避免每秒重画整排下拉。 */
  function paintHeadLive() {
    if (!els.head) return
    const dot = els.head.querySelector('.dot')
    const txt = els.head.querySelector('[data-role="status"]')
    if (dot) dot.className = `dot ${state?.pending ? 'wait' : isBusy() ? 'busy' : 'idle'}`
    if (txt) txt.textContent = statusText()
    const sd = els.head.querySelector('[data-role="sess-dot"]')
    if (sd) {
      const ad = activeDotState()
      sd.className = `sess-dot${ad ? ` ${ad}` : ''}`
    }
    updateSendBtn()
  }

  // ────────────────────────────────────────────── 视图：面板（专家团 / 清单）

  function paintPanel() {
    if (!els.panel) return
    U.clear(els.panel)
    // 专家团成员界面（点成员进来）
    if (member) {
      const m = member
      const card = h('div', { class: 'card member-card' })
      const head = h('div', { class: 'card-head' },
        h('button', { class: 'btn mini ghost', type: 'button', onclick: closeMember }, '‹ 返回'),
        h('span', { class: 'card-title', text: m.data?.member?.name || '专家' }),
        h('span', { class: 'spacer' }),
        h('span', { class: 'tag' }, m.loading ? '读取中' : statusTag(m.data?.status)),
      )
      card.appendChild(head)
      if (m.loading) card.appendChild(h('div', { class: 'hint', text: '正在看这位专家在干什么…' }))
      else if (m.error) card.appendChild(h('div', { class: 'hint err', text: m.error }))
      else {
        const d = m.data || {}
        if (d.task) card.appendChild(h('div', { class: 'kv' }, h('b', {}, '任务'), h('span', {}, d.task)))
        if (d.goal) card.appendChild(h('div', { class: 'kv' }, h('b', {}, '目标'), h('span', {}, d.goal)))
        if (d.summary) card.appendChild(h('div', { class: 'kv' }, h('b', {}, '结论'), h('span', {}, d.summary)))
        const hist = Array.isArray(d.history) ? d.history.slice(-14) : []
        if (hist.length) {
          const log = h('div', { class: 'member-log' })
          for (const it of hist) {
            const row = h('div', { class: `trace-line ${it.role === 'tool' && it.ok === false ? 'bad' : it.role === 'assistant' ? 'say' : ''}` },
              it.tool ? `⚙ ${it.tool}` : it.role === 'user' ? '你' : it.role === 'assistant' ? '它' : '过程',
              ' ', String(it.text || '').replace(/\s+/g, ' ').slice(0, 300),
            )
            log.appendChild(row)
          }
          card.appendChild(log)
        } else card.appendChild(h('div', { class: 'hint', text: '这位专家还没有留下干活记录' }))
      }
      els.panel.appendChild(card)
    } else if (team && team.active && Array.isArray(team.members) && team.members.length) {
      const card = h('div', { class: 'card' })
      const running = team.members.filter((m) => m.status === 'running').length
      // 可折叠：点标题栏收起 / 展开，记住上次的选择（默认收起，和电脑端一致）
      card.appendChild(h('button', {
        class: `card-head team-head${teamOpen ? ' open' : ''}`,
        type: 'button',
        'aria-expanded': teamOpen ? 'true' : 'false',
        onclick: () => {
          teamOpen = !teamOpen
          try {
            localStorage.setItem(TEAM_OPEN_KEY, teamOpen ? '1' : '0')
          } catch {
            /* 忽略 */
          }
          paintPanel()
        },
      },
        h('span', { class: `team-chevron${teamOpen ? ' open' : ''}`, 'aria-hidden': 'true' }, '▸'),
        h('span', { class: 'card-title', text: `专家团队 · ${team.active.name || ''}` }),
        h('span', { class: 'spacer' }),
        h('span', { class: 'hint', text: `${running} 人在干活` }),
      ))
      if (teamOpen) {
        const list = h('div', { class: 'team-list' })
        for (const m of team.members) {
          const st = String(m.status || 'idle')
          const wrap = h('div', { class: 'team-row-wrap' })
          const row = h('button', { class: `team-row ${st}`, type: 'button', onclick: () => openMember(m) },
            h('span', { class: `dot ${st === 'running' ? 'busy' : st === 'done' ? 'ok' : st === 'blocked' ? 'bad' : 'idle'}` }),
            h('span', { class: 'team-name', text: m.name || m.id }),
            h('span', { class: 'team-meta', text: [m.profession, m.lastActivity || m.summary || m.task].filter(Boolean).join(' · ').slice(0, 40) }),
            h('span', { class: 'tag' }, statusTag(st)),
          )
          wrap.appendChild(row)
          // 在干活的成员给「暂停」（2026-12-23）：和电脑端共用 expert:abort
          if (st === 'running') {
            wrap.appendChild(h('button', {
              class: 'team-stop', type: 'button',
              onclick: async (e) => {
                e.stopPropagation()
                try {
                  await rpc('expert:abort', pid(), String(m.id))
                  U.toast(`已暂停「${m.name || m.id}」`)
                  await loadAll(true)
                } catch (err) {
                  U.toast(err?.message || '暂停失败', 'error')
                }
              },
            }, '暂停'))
          }
          list.appendChild(wrap)
        }
        card.appendChild(list)
      }
      els.panel.appendChild(card)
    }

    // 清单卡
    if (Array.isArray(todo) && todo.length) {
      const card = h('div', { class: 'card' })
      const liveItems = todo.filter((t) => t.state !== 'done')
      const doneItems = todo.filter((t) => t.state === 'done')
      card.appendChild(h('div', { class: 'card-head' },
        h('span', { class: 'card-title', text: `清单 ${doneItems.length}/${todo.length}` }),
        h('span', { class: 'spacer' }),
        h('button', { class: 'btn mini ghost', type: 'button', onclick: addTodo }, '＋ 加一条'),
      ))
      const list = h('div', { class: 'todo-list' })
      const rows = [...liveItems, ...doneItems.slice(0, 3)]
      for (const t of rows) {
        const done = t.state === 'done'
        const cb = h('input', { type: 'checkbox' })
        cb.checked = done
        cb.addEventListener('change', () => toggleTodo(t, cb.checked))
        list.appendChild(h('label', { class: `todo-row${done ? ' done' : ''}` }, cb, h('span', { text: t.text || '' })))
      }
      card.appendChild(list)
      els.panel.appendChild(card)
    }
    els.panel.hidden = !els.panel.firstChild
  }

  function statusTag(st) {
    return { running: '干活中', done: '做完了', blocked: '卡住了', stale: '上次没跑完', idle: '待命' }[String(st || '')] || String(st || '')
  }

  // ────────────────────────────────────────────── 视图：消息区

  function paintFeed() {
    if (!els.scroll) return
    const box = els.scroll
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 160
    // 重画前记住滚动位置：用户翻旧消息时来了实时事件，重画不能把人拽回顶部
    const prevTop = box.scrollTop
    U.clear(box)
    if (!pid()) {
      renderPicker(box)
      return
    }
    if (!state) {
      box.appendChild(h('div', { class: 'empty', text: '正在读取对话…' }))
      return
    }
    const hist = Array.isArray(state.history) ? state.history : []
    if (!hist.length && !live.trace.length && !state.pending) {
      const isNovel = state.agentMode === 'novel'
      const prompts = isNovel
        ? ['先帮我把这本书的设定定下来：年代、地点、主角是谁、最想写的那股劲是什么', '按现在这些设定，拉一份 20 章的大纲，每章一句话', '接着往下写下一章，别改前面已经写好的']
        : ['看一下这个项目现在的进度，接下来该做什么？', '帮我把这一章拆成分镜', '给这一章的第一个镜头出图']
      const chips = h('div', { class: 'chat-chips' })
      for (const t of prompts) {
        chips.appendChild(h('button', { class: 'chat-chip', type: 'button', onclick: () => doSend(t) }, t.length > 20 ? `${t.slice(0, 20)}…` : t))
      }
      box.appendChild(h('div', { class: 'empty chat-empty' },
        h('div', { class: 'chat-empty-ico' }, '✦'),
        h('div', { text: '从第一句话开始' }),
        h('div', { class: 'hint', text: isNovel
          ? '它可以帮你定设定、拉大纲、写章节。也可以先在「小说」页翻翻现有的东西。'
          : '它可以帮你拆章、拆分镜、出图出片。也可以先在「短剧」页看看现有的镜头。' }),
        chips,
      ))
    }
    let lastRole = ''
    for (const m of hist) {
      const role = String(m.role || '')
      if (role === 'user') {
        const bubble = h('div', { class: 'bubble' })
        const imgs = Array.isArray(m.images) ? m.images : []
        if (imgs.length) {
          const strip = h('div', { class: 'msg-imgs' })
          for (const im of imgs) {
            if (im.previewUrl) strip.appendChild(h('img', { class: 'msg-img', src: im.previewUrl, alt: '' }))
            else if (im.path) strip.appendChild(h('img', { class: 'msg-img', 'data-abs': im.path, alt: '', loading: 'lazy' }))
          }
          bubble.appendChild(strip)
        }
        if (String(m.text || '').trim()) bubble.appendChild(U.richText(m.text || ''))
        box.appendChild(h('div', { class: 'msg user' }, bubble))
      } else if (role === 'assistant') {
        const txt = String(m.text || '').trim()
        if (!txt) continue
        box.appendChild(h('div', { class: 'msg assistant' }, h('div', { class: 'bubble' }, U.richText(txt))))
      } else if (role === 'tool') {
        const txt = String(m.text || '').replace(/\s+/g, ' ').trim()
        if (!txt) continue
        const line = h('div', { class: `trace-line${m.ok === false ? ' bad' : ''}` },
          m.tool ? `⚙ ${m.tool}` : '过程',
          ' ',
          txt.slice(0, 260) + (txt.length > 260 ? '…' : ''),
        )
        box.appendChild(line)
      } else if (role === 'compact') {
        box.appendChild(h('div', { class: 'trace-line note', text: '（前面的对话已压缩成摘要）' }))
      }
      lastRole = role
    }
    void lastRole

    // 正在进行的这一轮的过程
    for (const t of live.trace) {
      const line = h('div', { class: `trace-line ${t.state === 'doing' ? 'doing' : t.state === 'bad' ? 'bad' : t.state === 'wait' ? 'note' : ''}` },
        t.state === 'doing' ? '… ' : t.state === 'done' ? '✓ ' : '',
        String(t.text || ''),
        t.summary ? ` — ${String(t.summary).slice(0, 160)}` : '',
      )
      box.appendChild(line)
    }

    // 待确认卡片
    if (state.pending) {
      const p = state.pending
      const card = h('div', { class: 'card pending-card' })
      card.appendChild(h('div', { class: 'card-title', text: `等你点头：${p.label || p.tool || '这一步'}` }))
      if (p.reason) card.appendChild(h('div', { class: 'hint', text: p.reason }))
      if (p.thought) card.appendChild(h('div', { class: 'hint', text: p.thought }))
      try {
        const a = p.args && typeof p.args === 'object' ? JSON.stringify(p.args, null, 1) : ''
        if (a && a !== '{}') card.appendChild(h('pre', { class: 'args-pre', text: a.slice(0, 700) + (a.length > 700 ? '\n…' : '') }))
      } catch {
        /* 忽略 */
      }
      const btns = h('div', { class: 'pending-btns' },
        h('button', { class: 'btn ghost', type: 'button', onclick: () => doAct('skip') }, '跳过'),
        h('button', { class: 'btn primary', type: 'button', onclick: () => doAct('approve') }, '同意执行'),
      )
      card.appendChild(btns)
      box.appendChild(card)
    }

    U.fillMedia(box)
    if (nearBottom) requestAnimationFrame(() => { box.scrollTop = box.scrollHeight })
    else box.scrollTop = prevTop
  }

  function scrollBottom() {
    if (els.scroll) requestAnimationFrame(() => { els.scroll.scrollTop = els.scroll.scrollHeight })
  }

  function renderPicker(box) {
    if (S.projectsErr && !(S.projects || []).length) {
      box.appendChild(h('div', { class: 'empty' },
        h('div', { text: '读不到项目列表' }),
        h('div', { class: 'hint err', text: S.projectsErr }),
        h('button', { class: 'btn ghost', type: 'button', onclick: () => ctx.loadProjects(true).catch(() => {}) }, '重试'),
      ))
      return
    }
    box.appendChild(h('div', { class: 'empty' },
      h('div', { text: '选一个项目开始对话' }),
      h('div', { class: 'hint', text: '小说和短剧项目都在电脑上，手机只是连过去看和改。' }),
    ))
    const list = h('div', { class: 'cards' })
    for (const p of S.projects || []) {
      list.appendChild(h('button', { class: 'proj-card', type: 'button', onclick: () => ctx.setProject(p.id) },
        h('span', { class: `tag ${p.mode === 'novel' ? 'novel' : 'drama'}`, text: p.mode === 'novel' ? '小说' : '短剧' }),
        h('span', { class: 'proj-card-title', text: p.title || p.id }),
        h('span', { class: 'hint', text: `${p.mode === 'novel' ? `${p.chapterCount || 0} 章 · ${U.fmtWords(p.words)}` : `${p.shotCount || 0} 镜 · ${p.chapterCount || 0} 章`}` }),
      ))
    }
    if (!(S.projects || []).length) list.appendChild(h('div', { class: 'hint', text: '电脑上还没有项目' }))
    box.appendChild(list)
  }

  // ────────────────────────────────────────────── 视图：输入栏

  function updateSendBtn() {
    if (!els.send) return
    const busy = isBusy()
    els.send.disabled = busy || (!draft.trim() && !pendingImgs.length)
    els.pause.hidden = !busy
  }

  function buildComposer() {
    const ta = h('textarea', { class: 'composer-input', rows: '1', enterkeyhint: 'send', placeholder: '跟 Agent 说点什么…' })
    ta.value = draft
    ta.addEventListener('input', () => {
      draft = ta.value
      autoGrow(ta)
      updateSendBtn()
    })
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault()
        doSend()
      }
    })
    const send = h('button', { class: 'btn primary send-btn', type: 'button', onclick: () => doSend() }, U.icon('send'))
    const pause = h('button', { class: 'btn ghost pause-btn', type: 'button', onclick: doAbort, hidden: true }, '暂停')
    const fileIn = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true })
    fileIn.addEventListener('change', () => {
      addImages(fileIn.files)
      fileIn.value = ''
    })
    const imgBtn = h('button', { class: 'btn ghost img-btn', type: 'button', title: '从相册选图 / 拍照给 Agent 看', onclick: () => fileIn.click() }, '图')
    const thumbs = h('div', { class: 'composer-thumbs', hidden: true })
    const bar = h('div', { class: 'composer' }, ta, h('div', { class: 'composer-side' }, imgBtn, pause, send), fileIn)
    const wrap = h('div', { class: 'composer-wrap' }, thumbs, bar)
    els.input = ta
    els.send = send
    els.pause = pause
    els.thumbs = thumbs
    paintThumbs()
    return wrap
  }

  // ────────────────────────────────────────────── 挂载

  function mount(root) {
    disposed = false
    U.clear(root)
    els.head = h('div', { class: 'chat-head' })
    els.panel = h('div', { class: 'chat-panel' })
    els.scroll = h('div', { class: 'chat-scroll' })
    root.append(els.head, els.panel, els.scroll, buildComposer())
    updateSendBtn()
    const id = pid()
    if (id !== loadedFor) {
      loadedFor = id
      state = null
      live = { status: 'idle', text: '', trace: [] }
      sending = false
      todo = []
      team = null
      member = null
      loadSeq++
    }
    paintHead()
    paintPanel()
    paintFeed()
    if (id) {
      // loadAll 里会按当前会话的 running 状态把「正在干活」摆出来
      loadAll()
    } else if (!(S.projects || []).length) ctx.loadProjects?.()
  }

  function unmount() {
    disposed = true
    if (softTimer) clearTimeout(softTimer)
    if (busyPoll) clearInterval(busyPoll)
    sending = false
  }

  function resetAll() {
    state = null
    bgStatus = {}
    loadedFor = ''
    live = { status: 'idle', text: '', trace: [] }
    todo = []
    team = null
    member = null
  }

  /** 外部（小说/短剧页的「让 Agent 做」）把一句话塞进来直接发。 */
  function submit(text) {
    const t = String(text ?? '').trim()
    if (!t) return
    draft = t
    if (els.input) {
      els.input.value = t
      autoGrow(els.input)
    }
    doSend(t)
  }

  /** 项目列表晚到了：对话页还没选项目的话，把选择列表重画一遍。 */
  function refreshPicker() {
    if (pid() || !els.scroll) return
    paintFeed()
  }

  return { mount, unmount, onEvent, resetAll, submit, refreshPicker, hasProject: () => Boolean(pid()) }
}
