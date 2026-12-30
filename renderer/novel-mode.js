/**
 * 许愿台 —— 小说模式的界面。
 *
 * 三栏（跟「青青写作」同一套骨架）：左导航 / 中正文 / 右小说家。
 * 用原生 DOM 写，不引框架 —— 这个应用没有打包器，CSP 又是 script-src 'self'，
 * 引 Vue 进来等于同时破掉单文件约定和 CSP。
 *
 * 分工：
 *   · 正文的权威来源是磁盘上的 章节/<id>.md（core/manuscript.js）；
 *     这一屏只负责「读出来显示、改完写回去」，不做任何缓存真相。
 *   · Agent 的对话、排队消息、过程标签全部复用主界面那套 IPC 与样式
 *     （agent:event / flow:agentSend / .atrace / .queue-box），不另起一套。
 */
import { renderRich } from './rich.js'
import { attachUserActions, attachAssistantActions } from './msg-actions.js'
import { sanitizeAssistantText } from './safe-text.js'
import { mountCapSide } from './cap-side.js'
import { installSubagents } from './subagent-ui.js'
import { installExpertTeam } from './expert-team-ui.js'
import { bindSettings, openSettings, attachToast, attachProject, applyNovelType, applyAppearance, applyNovelFonts, applyZoom, mountNovelModelPicker } from './novel-settings.js'
import { bindWritingTools } from './novel-writing.js'
import { bindTextLine } from './novel-line.js'
import { chapterIdForOutline } from './chapter-identity.js'
import { agentImagePayload, createAgentImageComposer, releaseAgentImages, renderAgentImages } from './agent-image-input.js'
import { initComposerIcons, installComposerRefs, refreshComposerContext } from './composer-refs.js'
// 语音输入（2026-12-25）：两个键（转文字 / 发语音）+ 历史气泡里的语音小卡。
import { initVoiceInput, renderAgentAudio } from './voice-input.js'
// 角色关系网（2026-12-25）：角色页顶部通栏的「关系网」键 → 画布
import { initCharGraph } from './relation-graph-ui.js'
import { ICONS, setTip } from './icons.js'

const api = window.manju
// 只给离屏自测：真跑一轮要等模型；测试要验「立即发送」的出队/气泡，
// 用一个假 send 就够，不花钱也不往 history 里写东西。
let agentSendOverride = null
let agentImageComposer = null
let composerRefs = null
let charGraph = null // 角色关系网画布（relation-graph-ui.js），见 initCharGraph 调用处

// ------------------------------------------------------------------ 小工具

function $(sel) {
  return document.querySelector(sel)
}
function el(tag, cls, text) {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text != null) n.textContent = text
  return n
}

/**
 * 可选可输入的下拉框（用户 m35089）。
 *
 * 输入框照常能打字；右边一个下箭头，点开是一列常用项，选一个就填进去。
 * 为什么不用 <select>：这些字段的正确答案经常不在列表里（作者有自己的写法），
 * select 只能选不能填，等于把人的话堵回去。
 */
// 批量选择状态（用户 m35089）：大纲按分组各记一份，正文只有一份。
// 不进 state：这是纯界面态，切书时清掉即可，不该被当成数据写盘。
const bulkSel = {
  outlineKey: '',
  outlineMode: false,
  outlineIds: new Set(),
  // 「其他」（世界观/势力/地点/物品）用同一套按钮，但选中集合要分开，
  // 否则在大纲里勾的条目会跟着跑到「其他」里被删掉（用户 m35663）。
  settingsKey: '',
  settingsMode: false,
  settingsIds: new Set(),
  chMode: false,
  chIds: new Set(),
}
const BULK_ICONS = {
  select:
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="4"/><path d="M8 12.5l2.5 2.5L16 9.5"/></svg>',
  all:
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7l4 4 8-8"/><path d="M3 17l4 4 8-8"/></svg>',
  none:
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="4"/></svg>',
  del:
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6 7l1 13h10l1-13"/></svg>',
}
function bulkBtn(name, title, onClick, { danger = false, on = false } = {}) {
  const b = el('button', 'bulk-btn' + (danger ? ' danger' : '') + (on ? ' on' : ''))
  b.type = 'button'
  b.title = title
  b.innerHTML = BULK_ICONS[name]
  b.onclick = (e) => {
    e.stopPropagation()
    onClick()
  }
  return b
}

function comboField({ value = '', placeholder = '', options = [], multiline = false, rows = 2, onInput } = {}) {
  const wrap = el('div', 'nm-combo')
  const inp = el(multiline ? 'textarea' : 'input', 'field-input nm-combo-in')
  if (multiline) inp.rows = rows
  inp.value = value || ''
  inp.placeholder = placeholder || ''
  inp.oninput = () => onInput?.(inp.value)
  const btn = el('button', 'nm-combo-btn')
  btn.type = 'button'
  btn.title = '选一个常用的，也可以直接输入'
  btn.innerHTML =
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>'
  let menu = null
  const onDoc = (e) => {
    if (menu && !wrap.contains(e.target)) closeMenu()
  }
  const closeMenu = () => {
    if (!menu) return
    menu.remove()
    menu = null
    document.removeEventListener('mousedown', onDoc, true)
  }
  const openMenu = () => {
    if (menu) return closeMenu()
    menu = el('div', 'nm-combo-menu')
    const cur = String(inp.value || '').trim()
    for (const opt of options) {
      const it = el('button', 'nm-combo-item' + (opt === cur ? ' on' : ''))
      it.type = 'button'
      it.textContent = opt
      it.onclick = () => {
        inp.value = opt
        onInput?.(opt)
        closeMenu()
      }
      menu.appendChild(it)
    }
    if (!options.length) menu.appendChild(el('div', 'nm-combo-empty', '没有预设，直接填'))
    wrap.appendChild(menu)
    document.addEventListener('mousedown', onDoc, true)
  }
  btn.onclick = (e) => {
    e.preventDefault()
    openMenu()
  }
  wrap.appendChild(inp)
  wrap.appendChild(btn)
  return { wrap, input: inp, closeMenu }
}

/**
 * 重画滚动列表前记下位置，下一帧再还原。
 *
 * 这些列表都是 `box.innerHTML=''` 整块重建，重建后 scrollTop 归零 ——
 * 于是「滚到第 40 章点开、回来又弹回顶部」。数据量不大，不值得上虚拟列表，
 * 记一次 scrollTop 再写回去就够。
 *
 * 用 requestAnimationFrame 而不是在函数末尾手动还原：这些渲染函数里有好几个
 * 提前 return（空态、没项目、画布模式），逐个补还原点漏一个就是 bug；
 * rAF 在本次任务重建完 DOM、下一次绘制之前跑，一次覆盖所有出口。
 *
 * 原来贴底（在看最新）就继续贴底，否则回原位。差 < 24px 算贴底，
 * 跟 renderTaskBar 里那套判据一致：手抖和亚像素不至于被判成「翻上去了」。
 */
function holdScroll(box) {
  if (!box) return
  const top = box.scrollTop
  const pinned = box.scrollHeight - box.scrollTop - box.clientHeight < 24
  requestAnimationFrame(() => {
    box.scrollTop = pinned ? box.scrollHeight : top
  })
}

/** 主进程统一返回 {ok,data} / {ok:false,error}。失败就抛，别让错误静默变成 undefined。 */
function unwrap(res) {
  if (!res || res.ok === false) {
    const e = new Error(res?.error || '操作失败')
    // code 要挂在 Error 上一起抛：界面靠它区分「账号没额度了（暂停等换模型）」
    // 和「这一条就是失败了（记进失败清单）」，只看人话文案会认错。
    if (res?.code) e.code = res.code
    if (res?.detail) e.detail = res.detail
    throw e
  }
  return res.data
}

let toastTimer = 0
function toast(msg, kind = '') {
  const t = $('#toast')
  if (!t) return
  t.textContent = String(msg || '')
  t.className = `home-toast${kind === 'error' || kind === 'bad' ? ' bad' : ''}`
  t.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    t.hidden = true
  }, kind === 'error' || kind === 'bad' ? 4200 : 2200)
}

/** 字数：跟 manuscript.countChars 同一口径（去空白后逐字符），两边数字才对得上。 */
async function copyChapterText() {
  const text = String($('#ch-text')?.value ?? state.text ?? '')
  if (!text.trim()) {
    toast('本章还没有正文')
    return false
  }

  let copied = false
  const clipboard = globalThis.navigator?.clipboard
  if (typeof clipboard?.writeText === 'function') {
    try {
      await clipboard.writeText(text)
      copied = true
    } catch {
      // Clipboard API 在部分 Electron 窗口或无焦点状态下会拒绝，继续走 DOM 降级路径。
    }
  }

  if (!copied) {
    let temporary
    const active = document.activeElement
    const selectionStart = active?.selectionStart
    const selectionEnd = active?.selectionEnd
    try {
      temporary = document.createElement('textarea')
      temporary.value = text
      temporary.setAttribute('readonly', '')
      temporary.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0'
      document.body.appendChild(temporary)
      temporary.select()
      copied = Boolean(document.execCommand('copy'))
    } catch {
      copied = false
    } finally {
      try { temporary?.remove() } catch { /* 复制已结束，清理失败不改结果 */ }
      if (active && active !== document.body && typeof active.focus === 'function') {
        try {
          active.focus()
          if (
            Number.isInteger(selectionStart) &&
            Number.isInteger(selectionEnd) &&
            typeof active.setSelectionRange === 'function'
          ) active.setSelectionRange(selectionStart, selectionEnd)
        } catch { /* 某些控件不支持恢复选区 */ }
      }
    }
  }

  toast(copied ? '已复制整章正文' : '复制失败', copied ? '' : 'error')
  return copied
}

function countChars(text) {
  return String(text || '').replace(/\s/g, '').length
}
function countParagraphs(text) {
  return String(text || '')
    .split(/\r?\n\s*\r?\n/)
    .filter((s) => s.trim()).length
}

// ------------------------------------------------------------------ 状态

const state = {
  projectId: '',
  project: null,
  chapters: [], // manuscript.listManuscript 的 chapters
  chapterId: '',
  text: '', // 编辑器里当前这一章的正文
  dirty: false,
  saving: false,
  agentBusy: false,
  view: 'manuscript',
  // 设定文档（本书详情 / 大纲 / 其他）读出来的那一份（现在是 <项目>/ 下的 .md 文件夹）。
  // 跟 state.project 分开：那份是 project.json（章节卡、角色、镜头），
  // 这份是本书详情.md + 大纲/ + 卷纲/ + 其他/（简介、大纲、设定），坏一边不该拖垮另一边。
  doc: null,
  // 三屏各自记住「上次选中哪一条」：outline:'master:MAS123456'
  // 切走再切回来还停在原地，不用重新找。
  pick: { outline: '', setting: '', char: '' },
  // 章节蓝图：整本一份，按章 id 索引（<书>/蓝图.json）。右上「施工单」用。
  bps: null,
  // 蓝图「挂卡」两格要用的设定条目缓存（world/faction/place/item → 条目）。换书作废。
  refSettings: null,
  // 线索板（<书>/线索.json）：items 已经按「该处理的程度」排好序，cur 是当前看到第几章。
  th: null,
  thCur: 0,
  thPick: '',
  // 资料库（<书>/资料库/）：docs 只有元数据，正文点谁读谁。
  lib: null,
  libPick: '',
  libMode: 'keyword',
  // 专家包（2026-12-19）：小说模式自己那一份 —— { active, items }（主进程 expert:list('novel')）。
  // active 非空 = 现在用专家包（优先于 presets.active）；空串 = 没用专家包，走预设。
  experts: { active: '', items: [] },
  // 当前模型显示名（对话气泡底部标签用；主进程 agentState 给）
  modelLabel: '',
  // 多会话（2026-12-21）：会话清单摘要 / 当前活动会话 / 正在跑的会话 id
  sessions: [],
  activeSessionId: '',
  sessionRunning: [],
}

const SAVE_DELAY = 900

/** 写作工具条（共写档 / 急救 / 标记 / 事件卡 / 进度页），boot 里装配好。 */
let writingTools = null

// ------------------------------------------------------------------ 顶栏

function paintSaveState(kind, text) {
  const n = $('#save-state')
  if (!n) return
  n.className = `nm-save ${kind || ''}`
  n.textContent = text || ''
}

function paintBookHead() {
  const p = state.project
  const title = p?.title || '还没选书'
  const done = state.chapters.filter((c) => (c.chars || 0) > 0).length
  const total = state.chapters.reduce((n, c) => n + (c.chars || 0), 0)
  $('#book-title').textContent = title
  $('#book-meta').textContent = `${state.chapters.length} 章 · ${done} 章有正文 · 共 ${total.toLocaleString()} 字`
  // 顶栏不再重复书名（用户 m35308）：书名只在左边那个下拉里出现一次。
}

// ------------------------------------------------------------------ 章节列表

function renderChapters() {
  const box = $('#ch-list')
  if (!box) return
  holdScroll(box)
  box.innerHTML = ''
  $('#ch-count').textContent = `${state.chapters.length} 章`
  for (const c of state.chapters) {
    const picked = bulkSel.chMode && bulkSel.chIds.has(c.id)
    const row = el(
      'button',
      `sub-row${c.id === state.chapterId ? ' on' : ''}${(c.chars || 0) > 0 ? '' : ' empty'}${picked ? ' picked' : ''}`,
    )
    row.type = 'button'
    row.dataset.id = c.id
    if (bulkSel.chMode) row.appendChild(el('span', 'bulk-check' + (picked ? ' on' : '')))
    row.appendChild(el('span', 'sub-row-name', c.name || c.id))
    const vol = Number(c.volume) || 1
    row.appendChild(el('span', 'sub-row-meta', `${vol > 1 ? `第${vol}卷 · ` : ''}${(c.chars || 0) > 0 ? String(c.chars) : '—'}`))
    row.title = `${c.name || c.id}　第 ${vol} 卷　${c.chars || 0} 字${(c.chars || 0) > 0 ? '' : '（还没写）'}`
    row.onclick = () => {
      if (bulkSel.chMode) {
        if (bulkSel.chIds.has(c.id)) bulkSel.chIds.delete(c.id)
        else bulkSel.chIds.add(c.id)
        renderChapters()
        return
      }
      selectChapter(c.id)
    }
    box.appendChild(row)
  }
  renderChapterBulk()
}

/** 正文列表标题行那 4 个图标按钮（用户 m35089 第 5 张图）。 */
function renderChapterBulk() {
  const bar = $('#ch-bulk')
  if (!bar) return
  bar.innerHTML = ''
  const total = state.chapters.length
  bar.appendChild(
    bulkBtn('select', bulkSel.chMode ? '退出选择' : '选择', () => {
      bulkSel.chMode = !bulkSel.chMode
      bulkSel.chIds.clear()
      renderChapters()
    }, { on: bulkSel.chMode }),
  )
  bar.appendChild(
    bulkBtn('all', '全选', () => {
      bulkSel.chMode = true
      bulkSel.chIds = new Set(state.chapters.map((c) => c.id))
      renderChapters()
    }, { on: bulkSel.chMode && total > 0 && bulkSel.chIds.size === total }),
  )
  bar.appendChild(
    bulkBtn('none', '取消全选', () => {
      bulkSel.chIds.clear()
      renderChapters()
    }),
  )
  bar.appendChild(bulkBtn('del', '删除选中', deleteChaptersPicked, { danger: true }))
}

async function deleteChaptersPicked() {
  if (!bulkSel.chMode) return toast('先点「选择」再删', 'error')
  let ids = [...bulkSel.chIds]
  if (!ids.length) return toast('还没选章节', 'error')
  // 后端硬规则「至少得留一章」：全选删除时自动留最后一章，并说明白，
  // 不然删到最后一章会抛错、前面删掉的也白删（用户 m35089 实测）。
  let kept = ''
  if (ids.length >= state.chapters.length) {
    const last = state.chapters[state.chapters.length - 1]
    if (last) {
      kept = last.name || last.id
      ids = ids.filter((id) => id !== last.id)
    }
  }
  if (!ids.length) return toast('只剩一章了，删不了', 'error')
  const projectId = state.projectId
  const selected = ids.map((id) => state.chapters.find((c) => c.id === id))
  if (selected.some((c) => !c)) return toast('章节列表已变化，请刷新后重新选择', 'error')
  const expectedNames = Object.fromEntries(selected.map((c) => [c.id, c.name]))
  const ok = await askConfirm({
    title: `删掉选中的 ${ids.length} 章？`,
    body: selected.map((c) => `${c.id}｜${c.name}`).join('\n') + '\n正文、章纲、蓝图会一起删，不能撤销。\n删之前建议先备份整本书。',
    okText: '删掉',
  })
  if (!ok) return
  try {
    const fails = []
    for (const id of ids) {
      try {
        unwrap(await api.manuscriptRemoveChapter(projectId, id, { expectedName: expectedNames[id] }))
      } catch (e) {
        fails.push(String(e?.message || e))
      }
    }
    const list = unwrap(await api.manuscriptList(state.projectId))
    state.chapters = list.chapters || []
    bulkSel.chIds.clear()
    bulkSel.chMode = false
    if (!state.chapters.some((c) => c.id === state.chapterId)) {
      const first = state.chapters[0]
      state.chapterId = first ? first.id : ''
      state.text = first ? unwrap(await api.manuscriptRead(state.projectId, first.id)).text || '' : ''
      const nameEl = $('#ch-name')
      if (nameEl) nameEl.value = first?.name || ''
      const textEl = $('#ch-text')
      if (textEl) textEl.value = state.text
      paintStat()
    }
    renderChapters()
    const done = ids.length - fails.length
    toast(`删了 ${done} 章${kept ? `（至少留一章，保留了「${kept}」）` : ''}${fails.length ? `；${fails.length} 章没删掉：${fails[0]}` : ''}`)
  } catch (e) {
    toast(e.message, 'error')
  }
}

/** 切章：先把当前这一章的改动写回去，再读新的。不写回就会丢字。 */
async function selectChapter(chapterId) {
  if (chapterId === state.chapterId) return
  await flushAll()
  state.chapterId = chapterId
  const r = unwrap(await api.manuscriptRead(state.projectId, chapterId))
  state.text = r.text || ''
  state.dirty = false
  const ch = state.chapters.find((c) => c.id === chapterId)
  $('#ch-name').value = ch?.name || chapterId
  const volEl = $('#ch-vol')
  if (volEl) volEl.value = String(Number(ch?.volume) || 1)
  $('#ch-text').value = state.text
  paintStat()
  renderChapters()
}

function paintStat() {
  const n = $('#ch-stat')
  if (!n) return
  const chars = countChars(state.text)
  const paras = countParagraphs(state.text)
  n.textContent = `${chars.toLocaleString()} 字 · ${paras} 段`
  paintSelectedStat()
}

function paintSelectedStat() {
  const n = $('#ch-selected-stat')
  const ta = $('#ch-text')
  if (!n || !ta) return
  const start = ta.selectionStart
  const end = ta.selectionEnd
  if (document.activeElement !== ta || end <= start) {
    n.hidden = true
    n.textContent = ''
    return
  }
  const chars = countChars(ta.value.slice(start, end))
  n.textContent = `已选中 ${chars.toLocaleString()} 字`
  n.hidden = false
}

// ------------------------------------------------------------------ 存盘

let saveTimer = 0
// 存盘是一条队列，不是一堆并发的请求：上一笔没落地，后面的一律排队等它。
let saveChain = Promise.resolve()

/**
 * 全页所有「防抖落盘」的统一登记处。
 *
 * 为什么要有这一层：这个页面里除了正文，还有六处各自防抖的写盘 ——
 * 本书详情/大纲（docSaveTimer）、章节蓝图（bpSaveTimer）、文风（styleTimer）、
 * 线索备注（noteWrap._t）、书名（paintDetailPane._t）、角色（charSaveTimer）。
 * 它们各等 0.6~0.9 秒才动手，而关窗、切书、切章都不会等它们 ——
 * 最后那不到一秒里改的东西就跟着页面一起没了，界面上还亮着「已保存」。
 *
 * 用法：每次排防抖时顺手 trackDebounce(key, timerId, run)，同一 key 再登记
 * 就覆盖（重画面板时旧闭包自动作废，不会越攒越多）。要离开当前上下文之前调
 * flushPendingSaves()（可 await）或 flushPendingSavesNow()（关窗用，不能等）。
 */
const debouncers = new Map()

function trackDebounce(key, timerId, run) {
  debouncers.set(key, { timer: timerId, run })
}

function dropDebounce(key) {
  debouncers.delete(key)
}

/** 把还没到点的防抖任务立刻执行掉，并等它们真的写完。切书/切章/回主页前用。 */
async function flushPendingSaves() {
  const jobs = [...debouncers.values()]
  debouncers.clear()
  for (const j of jobs) clearTimeout(j.timer)
  const out = []
  for (const j of jobs) {
    try {
      out.push(await j.run())
    } catch {
      /* 单笔失败不拖累其它几笔 */
    }
  }
  return out
}

/**
 * 关窗专用：只把请求发出去，不等结果。
 * beforeunload 里没有 await 的机会，页一销毁后面的代码就不跑了，
 * 所以这里必须同步地把所有写请求都发完。
 */
function flushPendingSavesNow() {
  const jobs = [...debouncers.values()]
  debouncers.clear()
  for (const j of jobs) {
    clearTimeout(j.timer)
    try {
      void j.run()
    } catch {
      /* 尽力而为 */
    }
  }
}

/**
 * 离开当前上下文（切章/换书/回主页/交给短剧/开书架）之前的统一收尾：
 * 先把六处防抖写盘落地，再走正文的串行队列。
 *
 * 顺序不能反：flushPendingSaves 里可能有书名/角色的 patchProject，
 * 它们和正文写的是同一个 project.json，让正文先跑完再 patch 才不会被覆盖。
 */
async function flushAll() {
  await flushPendingSaves()
  await flushSave()
}

/**
 * 「保存」按钮：把还在防抖里的改动立刻写掉。
 * 详情页、条目页、线索页、资料库都用它，行为保持一致（用户 m35404 / m35432）。
 */
function saveNowButton() {
  const b = el('button', 'btn ghost mini', '保存')
  b.type = 'button'
  b.onclick = async () => {
    b.disabled = true
    try {
      await flushAll()
      paintSaveState('saved', '已保存')
      toast('已保存')
    } catch (e) {
      paintSaveState('bad', '保存失败')
      toast(e.message, 'error')
    } finally {
      b.disabled = false
    }
  }
  return b
}

function markDirty() {
  state.dirty = true
  paintSaveState('dirty', '未保存')
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    flushSave()
  }, SAVE_DELAY)
}

/**
 * 把编辑器里的正文写回磁盘。
 *
 * 为什么不是「每敲一个字就写」：一章几千字，每键一次就是一次整文件写 + 一次
 * project.json 重写。停手 0.9 秒写一次，外加切章/关窗时兜底，足够安全也足够安静。
 */
function flushSave(opts = {}) {
  clearTimeout(saveTimer)
  // 排队，不并发。原来这里是 `if (state.saving) return true`：上一笔还在写，
  // 这一笔直接被当成「已经存好了」返回，调用方（切章/换书/删章/关窗）接着往下走，
  // 刚敲的字就跟着被换掉的 state.text 一起没了，而灯还亮着「已保存」。
  // 现在每一笔都接在上一条链子后面，并且真的等它写完再 resolve。
  const run = saveChain.then(() => saveNow(opts))
  saveChain = run.then(
    () => {},
    () => {},
  )
  return run
}

async function saveNow(opts = {}) {
  if (!state.dirty || !state.projectId || !state.chapterId) return true
  // 把这一笔要写的东西先抓住：await 期间用户可能切章、可能继续打字，
  // 拿全局 state 去写会写错章，写完再无条件 state.dirty=false 会吞掉新字。
  const projectId = state.projectId
  const chapterId = state.chapterId
  const text = state.text
  state.saving = true
  paintSaveState('saving', '保存中…')
  try {
    const r = unwrap(await api.manuscriptWrite(projectId, chapterId, text))
    // 只有「写的还是当前这一章、而且这一章在这期间没再改过」才算干净。
    const stillHere = state.projectId === projectId && state.chapterId === chapterId
    if (stillHere && state.text === text) state.dirty = false
    const ch = state.chapters.find((c) => c.id === chapterId)
    if (ch) {
      ch.chars = r?.chars ?? countChars(text)
      // status 不再存也不再改：界面一律用 (chars > 0) 现算。
      delete ch.status
    }
    if (state.dirty) paintSaveState('dirty', '未保存')
    else paintSaveState('saved', '已保存')
    if (stillHere) {
      paintStat()
      // 只改这一行，不整栏重建：renderChapters() 会 box.innerHTML='' 重来一遍，
      // 自动保存每 0.9 秒跑一次，章节列表就每 0.9 秒滚回顶部。
      patchChapterRow(ch)
      paintBookHead()
    }
    // 定稿后打开下一章：只有「编辑触发的自动保存」才翻页（opts.autoNext）。
    // 切章、换书、关窗那些保存如果也翻，会连环跳；不生成正文，也不覆盖草稿。
    if (opts.autoNext && uiCfg?.openNextAfterDone && stillHere && !state.dirty) {
      const idx2 = state.chapters.findIndex((c) => c.id === state.chapterId)
      const next2 = idx2 >= 0 ? state.chapters[idx2 + 1] : null
      if (next2) await selectChapter(next2.id)
    }
    return true
  } catch (e) {
    paintSaveState('bad', '保存失败')
    toast(`保存失败：${e.message}`, 'error')
    return false
  } finally {
    state.saving = false
  }
}

/**
 * 章节列表里只刷新一行。
 *
 * 存盘成功后要让人看到「这一章多少字了」，但整栏重建会把滚动位置、焦点、
 * 鼠标悬停全部打掉。这里按 data-id 找到那一行改文字就够了。
 */
function patchChapterRow(ch) {
  if (!ch) return
  const row = document.querySelector(`#ch-list .sub-row[data-id="${ch.id}"]`)
  if (!row) return
  const vol = Number(ch.volume) || 1
  const chars = ch.chars || 0
  const meta = row.querySelector('.sub-row-meta')
  if (meta) meta.textContent = `${vol > 1 ? `第${vol}卷 · ` : ''}${chars > 0 ? String(chars) : '—'}`
  row.title = `${ch.name || ch.id}　第 ${vol} 卷　${chars} 字${chars > 0 ? '' : '（还没写）'}`
  row.classList.toggle('empty', chars === 0)
}

// ------------------------------------------------------------------ 打开一本书

async function loadBook(projectId) {
  await flushAll()
  state.projectId = projectId
  void refreshComposerContext() // 换书后立刻刷一次上下文环
  // 换书等于换一整套数据：蓝图、线索、资料库全部作废重读。
  // 不清的话 A 书的伏笔会挂到 B 书的章纲上 —— 这种串书的错最难查。
  state.bps = null
  state.refSettings = null
  state.th = null
  state.thPick = ''
  state.lib = null
  state.libPick = ''
  // 大纲/设定（doc）也是「一本书一份」：不清的话 ensureDoc 看到 state.doc 有值
  // 就不再读盘，B 书的大纲页会显示 A 书的内容，一改就把 A 书的东西写进 B 书。
  state.doc = null
  // 先对齐磁盘：旧布局迁移（chapters/ → 章节/，novel.json → 一堆 .md）、
  // 补建缺的目录、把用户在外部编辑器里改过的人物读回来。
  // 必须在 readProject 之前 —— 迁移会改人物，读到旧的就白跑一趟。
  // 失败不阻断打开：盘上的东西可能有问题，但让人看到内容比卡在门口强。
  try {
    const prep = unwrap(await api.novelPrepare(projectId))
    if (prep?.migrated && (prep.migrated.chapters || prep.migrated.doc)) {
      const bits = []
      if (prep.migrated.chapters) bits.push(`${prep.migrated.chapters} 章正文`)
      if (prep.migrated.doc) bits.push('大纲与设定')
      toast(`已把这本旧书的${bits.join('、')}搬进新目录`)
    }
  } catch (e) {
    console.error('[novel] 开书前读取旧目录失败', e)
  }
  const p = unwrap(await api.readProject(projectId))
  state.project = p
  const list = unwrap(await api.manuscriptList(projectId))
  state.chapters = list.chapters || []
  paintBookHead()

  // 选中的章：优先沿用上一次，否则第一章有正文的，再否则第一章。
  const prefer =
    (state.chapters.find((c) => c.id === state.chapterId) || null)?.id ||
    (state.chapters.find((c) => (c.chars || 0) > 0) || state.chapters[0] || null)?.id ||
    ''
  state.chapterId = ''
  if (prefer) await selectChapter(prefer)
  else {
    $('#ch-name').value = ''
    $('#ch-text').value = ''
    paintStat()
  }
  renderChapters()
  paintProjects()
  // 共写档位随书走：换一本就按那本自己的档位点亮按钮
  writingTools?.refreshAfterLoad(p)
  await loadAgentState()
  // 把这本书的历史对话铺出来。
  // 少了这一句，打开一本书看到的永远是 HTML 里那半张静态欢迎页 ——
  // 上一轮聊过什么、它做过哪些步，全都看不见，人会以为记录没了。
  // （之前只有 refreshAfterRun 里调它，所以只有跑完一轮当场才画得出来，
  //   一关软件再打开就空了。）
  renderMessages()
  // 换书了：能力卡里的清单（按项目存）和下一步建议（按项目算）都得跟着换
  capSide().refresh()
  // 子智能体按项目筛：换书后立刻重数，否则按钮上还挂着上一本的数字
  subAgentRef?.refresh?.()
  // 换书时把专家成员面板关上（不然还停在上本书那位专家的界面）
  expertTeamRef?.close?.()
}

/** 顶栏下拉：所有小说模式的作品。 */
function paintProjects() {
  const sel = $('#proj-pick')
  if (!sel) return
  const all = state.allBooks || []
  sel.innerHTML = ''
  if (!all.length) {
    const o = document.createElement('option')
    o.value = ''
    o.textContent = '还没有小说作品'
    sel.appendChild(o)
    return
  }
  for (const b of all) {
    const o = document.createElement('option')
    o.value = b.id
    o.textContent = `${b.title}（${b.chapters} 章）`
    if (b.id === state.projectId) o.selected = true
    sel.appendChild(o)
  }
}

async function loadBooks() {
  try {
    state.allBooks = unwrap(await api.listNovelBooks()) || []
  } catch {
    state.allBooks = []
  }
  paintProjects()
}

// ------------------------------------------------------------------ 书架
//
// 为什么要有这一屏：以前点「小说模式」进来，直接打开最近改过的那一本。
// 人想写的是 B 书，屏幕上却是上次随手翻过的 A 书 —— 得先去顶栏那个下拉里找，
// 而那个下拉藏在右上角，第一眼根本注意不到。所以把「挑一本 / 开一本新的」
// 摆到门口：进去之前先看清有哪些书、各写到哪儿了。
//
// 它不是另一条打开书的路：点卡片就是 loadBook(id)，跟顶栏下拉、新建书走同一套。

function shelfOf() {
  return $('#shelf')
}

function renderShelf() {
  const grid = $('#shelf-grid')
  if (!grid) return
  // 回收站占用同一个网格：这时候别用书架数据把它覆盖掉。
  if (shelfView === 'trash') return
  holdScroll(grid)
  grid.innerHTML = ''
  const all = state.allBooks || []
  // 勾选里可能留着已经删掉的书：每画一次都跟当前列表对一遍
  const ids = new Set(all.map((b) => String(b.id)))
  for (const k of [...shelfPicked]) if (!ids.has(k)) shelfPicked.delete(k)

  if (!all.length) {
    const empty = el('div', 'shelf-empty')
    empty.appendChild(document.createTextNode('还没有书。'))
    empty.appendChild(document.createElement('br'))
    empty.appendChild(document.createTextNode('左边「新开一本小说」起个名字就能开始写；已经有稿子的，点「导入已有小说」。'))
    grid.appendChild(empty)
    paintShelfControls()
    return
  }
  for (const b of all) {
    const card = el('button', 'book-card')
    card.type = 'button'
    card.dataset.id = b.id
    card.appendChild(el('div', 'book-card-title', b.title || '（没有书名）'))
    // 作者与字数（2026-12-02 用户要求卡片信息详细一点）。
    // 没填作者就写「未署名」，不拿书名或系统用户名凑数。
    card.appendChild(el('div', 'book-card-author', b.author || '未署名'))

    const stats = el('div', 'book-card-stats')
    const ch = Number(b.chapters) || 0
    stats.appendChild(el('span', null, ch ? `${ch} 章` : '还没分章'))
    const words = Number(b.words) || 0
    if (words > 0) {
      stats.appendChild(el('span', null, words >= 10000 ? `${(words / 10000).toFixed(1)} 万字` : `${words} 字`))
    }
    card.appendChild(stats)

    const foot = el('div', 'book-card-foot')
    foot.appendChild(el('span', null, ago(b.updatedAt)))
    const del = el('button', 'book-card-del', '删掉')
    del.type = 'button'
    del.title = '删掉这本书（正文文件一起删，问一次才动手）'
    del.onclick = (ev) => {
      // 别让「删」这一下顺手把卡片也点了、把书打开了
      ev.stopPropagation()
      deleteBookFromShelf(b)
    }
    foot.appendChild(del)
    card.appendChild(foot)

    card.onclick = () => {
      // 选择模式下点卡片是「勾上」，不然就是打开这本书
      if (shelfPicking) toggleShelfCardPick(b.id)
      else enterBook(b.id)
    }
    grid.appendChild(card)
  }
  paintShelfControls()
}

/**
 * 书架上勾中的书 id（小说模式这一份；短剧模式在 app.js 里有自己的 shelfPicked）。
 * 2026-12-06 m32057 要批量删；m32164 定下来：按钮全在左栏
 * （全选 / 取消全选 / 删除），卡片上不挂勾标。
 */
const shelfPicked = new Set()

/**
 * 「单选」模式（2026-12-06 用户 m32501）。行为与短剧模式那一份完全一致：
 * 打开后点卡片是勾选，按钮文案从「单选」变「退出」，退出清空勾选。
 */
let shelfPicking = false

function setShelfPicking(on) {
  shelfPicking = !!on
  if (!shelfPicking) shelfPicked.clear()
  const shelf = $('#shelf')
  if (shelf) shelf.classList.toggle('picking', shelfPicking)
  paintShelfControls()
}

function toggleShelfCardPick(id) {
  const k = String(id)
  if (shelfPicked.has(k)) shelfPicked.delete(k)
  else shelfPicked.add(k)
  paintShelfControls()
}

function shelfSelectAll() {
  // 不先进选择模式也能点全选（用户 m32544）
  if (!shelfPicking) setShelfPicking(true)
  for (const c of document.querySelectorAll('#shelf-grid .book-card')) {
    shelfPicked.add(String(c.dataset.id))
  }
  paintShelfControls()
}

function shelfSelectNone() {
  shelfPicked.clear()
  paintShelfControls()
}

/** 重画左栏三个批量按钮 + 卡片上的选中描边。按钮不存在就什么都不做。 */
function paintShelfControls() {
  const grid = $('#shelf-grid')
  if (!grid) return
  for (const card of grid.querySelectorAll('.book-card')) {
    card.classList.toggle('picked', shelfPicked.has(String(card.dataset.id)))
  }
  const total = grid.querySelectorAll('.book-card').length
  const n = shelfPicked.size

  const all = $('#btn-shelf-all')
  const none = $('#btn-shelf-none')
  const del = $('#btn-shelf-del')
  const label = $('#btn-shelf-del-label')
  const pick = $('#btn-shelf-pick')
  if (pick) {
    if (!pick.dataset.bound) {
      pick.dataset.bound = '1'
      pick.onclick = () => setShelfPicking(!shelfPicking)
    }
    const pl = $('#btn-shelf-pick-label')
    if (pl) pl.textContent = shelfPicking ? '退出' : '单选'
    pick.classList.toggle('on', shelfPicking)
  }
  if (all) {
    all.disabled = total === 0 || n >= total
    if (!all.dataset.bound) {
      all.dataset.bound = '1'
      all.onclick = () => shelfSelectAll()
    }
  }
  if (none) {
    none.disabled = n === 0
    if (!none.dataset.bound) {
      none.dataset.bound = '1'
      none.onclick = () => shelfSelectNone()
    }
  }
  if (del) {
    del.disabled = n === 0
    if (!del.dataset.bound) {
      del.dataset.bound = '1'
      del.onclick = () => deleteShelfPicked()
    }
  }
  if (label) label.textContent = n ? `删除选中（${n}）` : '删除选中'
}

/** 批量删书。一本一本删，删不掉的单独报，不因为一本失败就全停。 */
async function deleteShelfPicked() {
  const ids = [...shelfPicked]
  if (!ids.length) return
  const books = state.allBooks || []
  const nameOf = (id) => books.find((b) => String(b.id) === String(id))?.title || '（没有书名）'
  const ok = await askConfirm({
    title: ids.length === 1 ? `删掉《${nameOf(ids[0])}》？` : `删掉这 ${ids.length} 本书？`,
    body: `${ids.slice(0, 6).map((id) => `《${nameOf(id)}》`).join('、')}${ids.length > 6 ? ` 等 ${ids.length} 本` : ''}\n`
      + '章节、正文文件、大纲设定、角色会一起挪进回收站，左栏的回收站里能还原。',
    okText: ids.length === 1 ? '挪进回收站' : `挪进回收站 ${ids.length} 本`,
    danger: true,
  })
  if (!ok) return

  const wasOpen = ids.some((id) => String(state.projectId) === String(id))
  const fails = []
  let done = 0
  for (const id of ids) {
    try {
      const r = await api.deleteProject(id)
      // 主进程回的是 { ok, error }；有的地方回 { data }，两种都认
      if (r && r.ok === false) fails.push(`${nameOf(id)}：${r.error || '删不掉'}`)
      else done += 1
    } catch (e) {
      fails.push(`${nameOf(id)}：${e.message || e}`)
    }
  }
  shelfPicked.clear()
  if (wasOpen) {
    state.projectId = ''
    state.project = null
    state.chapters = []
    state.chapterId = ''
    $('#ch-list').innerHTML = ''
    $('#ch-text').value = ''
    $('#ch-name').value = ''
    $('#nm-messages').innerHTML = ''
    paintBookHead()
  }
  await loadBooks()
  renderShelf()
  if (fails.length) toast(`删了 ${done} 本，${fails.length} 本没删掉：${fails[0]}`, 'error')
  else toast(done > 1 ? `删掉了 ${done} 本书` : `删掉了《${nameOf(ids[0])}》`)
}

/* ------------------------------------------------------------------ 回收站 */

/**
 * 回收站（2026-12-06，用户 m32307）—— 小说模式这一份。
 *
 * 行为与短剧模式一致：删书只是挪进 `.trash/`，这里才是「还原 / 彻底清除」。
 * 布局照抄书架（同一个 #shelf-grid），左栏换一套动作。
 */
let shelfView = 'shelf'
const trashPicked = new Set()
let trashItems = []

function fmtBytes(n) {
  const v = Number(n) || 0
  if (v < 1024) return `${v} B`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(0)} KB`
  if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`
  return `${(v / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function applyShelfChrome() {
  const trash = shelfView === 'trash'
  const shelf = $('#shelf')
  if (shelf) shelf.classList.toggle('in-trash', trash)
  for (const sel of ['#btn-rail-new', '#btn-rail-import', '#btn-shelf-trash']) {
    const n = $(sel)
    if (n) n.hidden = trash
  }
  const bulk = document.querySelector('#shelf .rail-bulk')
  if (bulk) bulk.hidden = trash
  const tnav = $('#rail-trash-nav')
  if (tnav) tnav.hidden = !trash
  const head = $('#trash-head')
  if (head) head.hidden = !trash
}

async function openShelfTrash() {
  shelfView = 'trash'
  trashPicked.clear()
  applyShelfChrome()
  await refreshTrash()
}

function closeShelfTrash() {
  shelfView = 'shelf'
  trashPicked.clear()
  applyShelfChrome()
  renderShelf()
}

async function refreshTrash() {
  const grid = $('#shelf-grid')
  let items = []
  let size = 0
  try {
    // IPC 回的是 { ok, data }，unwrap 负责拆壳
    const d = unwrap(await api.trashList()) || {}
    items = d.items || []
    size = d.size || 0
  } catch (e) {
    toast(`读不到回收站：${e.message || e}`, 'error')
  }
  trashItems = items
  const alive = new Set(items.map((x) => x.entry))
  for (const k of [...trashPicked]) if (!alive.has(k)) trashPicked.delete(k)
  if (grid) {
    holdScroll(grid)
    grid.innerHTML = ''
    if (!items.length) {
      const empty = el('div', 'shelf-empty')
      empty.appendChild(document.createTextNode('回收站是空的。'))
      empty.appendChild(document.createElement('br'))
      empty.appendChild(document.createTextNode('书架上删掉的书会先放到这里，随时能还原。'))
      grid.appendChild(empty)
    } else {
      for (const it of items) {
        const card = el('button', 'book-card trash-card')
        card.type = 'button'
        card.dataset.entry = it.entry
        card.appendChild(el('div', 'book-card-title', it.title || '（没有书名）'))
        card.appendChild(el('div', 'book-card-author', it.id))
        const stats = el('div', 'book-card-stats')
        stats.appendChild(el('span', null, it.chapterCount ? `${it.chapterCount} 章` : '还没分章'))
        if (it.words > 0) {
          stats.appendChild(el('span', null, it.words >= 10000 ? `${(it.words / 10000).toFixed(1)} 万字` : `${it.words} 字`))
        }
        card.appendChild(stats)
        const foot = el('div', 'book-card-foot')
        foot.appendChild(el('span', null, it.broken ? '文件不完整' : `删于 ${ago(it.trashedAt)}`))
        card.appendChild(foot)
        card.onclick = () => {
          const k = String(it.entry)
          if (trashPicked.has(k)) trashPicked.delete(k)
          else trashPicked.add(k)
          paintTrashControls()
        }
        grid.appendChild(card)
      }
    }
  }
  const head = $('#trash-head')
  if (head) {
    head.textContent = items.length
      ? `回收站 · ${items.length} 本书 · ${fmtBytes(size)}　（勾上要处理的，再用左边按钮）`
      : ''
  }
  paintTrashControls()
}

function paintTrashControls() {
  const grid = $('#shelf-grid')
  if (grid && shelfView === 'trash') {
    for (const card of grid.querySelectorAll('.book-card')) {
      card.classList.toggle('picked', trashPicked.has(String(card.dataset.entry)))
    }
  }
  const total = trashItems.length
  const n = trashPicked.size
  const all = $('#btn-trash-all')
  const none = $('#btn-trash-none')
  const back = $('#btn-trash-back')
  const restore = $('#btn-trash-restore')
  const purge = $('#btn-trash-purge')
  if (all) {
    all.disabled = total === 0 || n >= total
    if (!all.dataset.bound) {
      all.dataset.bound = '1'
      all.onclick = () => {
        for (const it of trashItems) trashPicked.add(String(it.entry))
        paintTrashControls()
      }
    }
  }
  if (none) {
    none.disabled = n === 0
    if (!none.dataset.bound) {
      none.dataset.bound = '1'
      none.onclick = () => {
        trashPicked.clear()
        paintTrashControls()
      }
    }
  }
  if (back && !back.dataset.bound) {
    back.dataset.bound = '1'
    back.onclick = () => closeShelfTrash()
  }
  if (restore) {
    restore.disabled = n === 0
    if (!restore.dataset.bound) {
      restore.dataset.bound = '1'
      restore.onclick = () => restoreTrashPicked()
    }
    const l = $('#btn-trash-restore-label')
    if (l) l.textContent = n ? `还原（${n}）` : '还原'
  }
  if (purge) {
    purge.disabled = n === 0
    if (!purge.dataset.bound) {
      purge.dataset.bound = '1'
      purge.onclick = () => purgeTrashPicked()
    }
    const l = $('#btn-trash-purge-label')
    if (l) l.textContent = n ? `彻底清除（${n}）` : '彻底清除'
  }
}

async function restoreTrashPicked() {
  const entries = [...trashPicked]
  if (!entries.length) return
  const nameOf = (e) => trashItems.find((x) => String(x.entry) === String(e))?.title || '（没有书名）'
  const ok = await askConfirm({
    title: entries.length === 1 ? `还原《${nameOf(entries[0])}》？` : `还原这 ${entries.length} 本书？`,
    body: `${entries.slice(0, 6).map((e) => `《${nameOf(e)}》`).join('、')}${entries.length > 6 ? ' 等' : ''}\n回到书架，正文、大纲、角色都还在。`,
    okText: '还原',
  })
  if (!ok) return
  let done = 0
  const fails = []
  for (const e of entries) {
    try {
      unwrap(await api.trashRestore(e))
      done += 1
    } catch (err) {
      fails.push(`${nameOf(e)}：${err.message || err}`)
    }
  }
  trashPicked.clear()
  await loadBooks()
  await refreshTrash()
  if (done) toast(done > 1 ? `还原了 ${done} 本` : `还原了《${nameOf(entries[0])}》`)
  if (fails.length) toast(`${fails.length} 本没还原：${fails[0]}`, 'error')
}

async function purgeTrashPicked() {
  const entries = [...trashPicked]
  if (!entries.length) return
  const nameOf = (e) => trashItems.find((x) => String(x.entry) === String(e))?.title || '（没有书名）'
  const ok = await askConfirm({
    title: entries.length === 1 ? `彻底清除《${nameOf(entries[0])}》？` : `彻底清除这 ${entries.length} 本书？`,
    body: `${entries.slice(0, 6).map((e) => `《${nameOf(e)}》`).join('、')}${entries.length > 6 ? ' 等' : ''}\n`
      + '这一步之后正文、大纲、角色就真的没了，回收站里也找不回来。',
    okText: entries.length === 1 ? '彻底清除' : `彻底清除 ${entries.length} 本`,
    danger: true,
  })
  if (!ok) return
  let done = 0
  const fails = []
  for (const e of entries) {
    try {
      await api.trashPurge(e)
      done += 1
    } catch (err) {
      fails.push(`${nameOf(e)}：${err.message || err}`)
    }
  }
  trashPicked.clear()
  await refreshTrash()
  if (done) toast(done > 1 ? `清除了 ${done} 本` : '已彻底清除')
  if (fails.length) toast(`${fails.length} 本没清掉：${fails[0]}`, 'error')
}

/** 相对时间。书架上看的是「哪本最近动过」，精确到分钟没意义。 */
function ago(ts) {
  const t = Number(ts) || 0
  if (!t) return '还没动过'
  const d = Date.now() - t
  if (d < 60000) return '刚刚'
  if (d < 3600000) return `${Math.floor(d / 60000)} 分钟前`
  if (d < 86400000) return `${Math.floor(d / 3600000)} 小时前`
  if (d < 86400000 * 30) return `${Math.floor(d / 86400000)} 天前`
  return new Date(t).toLocaleDateString('zh-CN')
}

/** 打开书，然后把书架收起来。 */
async function enterBook(id) {
  const shelf = shelfOf()
  try {
    await loadBook(id)
  } catch (e) {
    toast(`打开失败：${e.message}`, 'error')
    return
  }
  if (shelf) shelf.hidden = true
  // 从书架进来时地址栏还带着 ?project=xxx；换成这本书的，刷新之后停在同一本
  try {
    const q = new URLSearchParams(location.search)
    if (q.get('project') !== id) {
      q.set('project', id)
      history.replaceState(null, '', `${location.pathname}?${q.toString()}`)
    }
  } catch {
    /* file:// 下 replaceState 偶尔会拒，无所谓，刷新回到书架而已 */
  }
  focusEditor()
}

/** 回书架（顶栏那个书名下拉旁边没有它的位置，靠这里统一出口）。 */
function openShelf() {
  renderShelf()
  const shelf = shelfOf()
  if (shelf) shelf.hidden = false
}

/**
 * 从书架删一本书。
 *
 * 两段确认：第一次问「真要删」，第二次才是真删 —— 一本书可能是几十万字，
 * 而这张卡在书架上是随手点得到的，误触代价太大。
 */
async function deleteBookFromShelf(b) {
  const ok = await askConfirm({
    title: `删掉《${b.title}》？`,
    body: '这本书的章节、正文文件、大纲设定、角色会一起挪进回收站（左栏回收站里能还原）。',
    okText: '挪进回收站',
    danger: true,
  })
  if (!ok) return
  try {
    unwrap(await api.deleteProject(b.id))
    if (state.projectId === b.id) {
      // 删的正是手上这本：清干净，退回书架
      state.projectId = ''
      state.project = null
      state.chapters = []
      state.chapterId = ''
      $('#ch-list').innerHTML = ''
      $('#ch-text').value = ''
      $('#ch-name').value = ''
      $('#nm-messages').innerHTML = ''
      paintBookHead()
    }
    await loadBooks()
    renderShelf()
    toast(`删掉了《${b.title}》`)
  } catch (e) {
    toast(`删不掉：${e.message}`, 'error')
  }
}

/**
 * 问一句「真要做吗」。跟 askBookName 一样不能用 window.confirm ——
 * Electron 里那个是原生模态，会把渲染进程整个卡住，而且样式跟软件不搭。
 */
/**
 * 把输入框里那句需求改写清楚，再填回输入框（2026-12-24，输入框右下角的 ✦）。
 *
 * 为什么用 execCommand('insertText') 而不是 `input.value = 新文本`：
 * 直接赋值会清掉 textarea 自己的撤销栈，人不满意想 Ctrl+Z 退回原话就退不回去了
 * —— 而他很可能就是想退回原话对比一眼。
 */
async function enhanceComposerPrompt(btn, { input, projectId, mode }) {
  if (!input || btn.disabled) return
  const raw = String(input.value || '').trim()
  if (!raw) {
    toast('先写一句你要它做什么，再点「增强提示词」', 'bad')
    input.focus()
    return
  }
  if (typeof api.enhancePrompt !== 'function') return toast('这个版本没有增强提示词的接口', 'bad')
  const label = btn.textContent
  btn.disabled = true
  btn.textContent = '✦ 正在改写…'
  try {
    const r = unwrap(await api.enhancePrompt(projectId, raw, { mode }))
    const text = String(r?.text || '').trim()
    if (!text) throw new Error('模型没回内容，再点一次')
    input.focus()
    input.select()
    let pasted = false
    try {
      pasted = document.execCommand('insertText', false, text)
    } catch {
      pasted = false
    }
    if (!pasted) input.value = text
    input.dispatchEvent(new Event('input', { bubbles: true }))
    toast('已改写这句（不满意按 Ctrl+Z 退回原话）', 'ok')
    if (r?.warning) toast(r.warning, 'bad')
  } catch (e) {
    toast(String(e?.message || e), 'bad')
  } finally {
    btn.disabled = false
    btn.textContent = label
  }
}

function askConfirm({ title, body = '', okText = '确定', cancelText = '算了', danger = false }) {
  return new Promise((resolve) => {
    const box = $('#modal-confirm')
    if (!box) return resolve(false)
    // 关掉之后焦点要回到点开它的那个按钮，键盘用户才不用从头 Tab 一遍。
    const prevFocus = document.activeElement
    $('#confirm-title').textContent = title
    $('#confirm-body').textContent = body
    $('#confirm-body').hidden = !body
    const ok = $('#btn-confirm-ok')
    const cancel = $('#btn-confirm-cancel')
    ok.textContent = okText
    cancel.textContent = cancelText
    ok.classList.toggle('danger', Boolean(danger))
    // 告诉读屏软件这是个模态框，并且标题就是它的名字。
    box.setAttribute('role', 'dialog')
    box.setAttribute('aria-modal', 'true')
    box.setAttribute('aria-labelledby', 'confirm-title')
    box.classList.add('show')

    const done = (v) => {
      box.classList.remove('show')
      box.removeAttribute('role')
      box.removeAttribute('aria-modal')
      box.removeAttribute('aria-labelledby')
      ok.onclick = null
      cancel.onclick = null
      box.onclick = null
      document.removeEventListener('keydown', onKey)
      if (prevFocus && typeof prevFocus.focus === 'function' && document.contains(prevFocus)) {
        try {
          prevFocus.focus()
        } catch {
          // 那个按钮已经被重绘掉了，就算了
        }
      }
      resolve(v)
    }

    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        done(false)
        return
      }
      // 回车只认「焦点不在取消上」。原来是无条件 done(true)，
      // 焦点停在「算了」上按回车照样确认 —— 删东西的框里这就是误删。
      if (e.key === 'Enter') {
        if (document.activeElement === cancel) return // 交给按钮自己的回车行为
        e.preventDefault()
        done(true)
        return
      }
      // 焦点陷阱：Tab / Shift+Tab 只在两个按钮之间转，不会跑到背后的页面上去。
      if (e.key === 'Tab') {
        const ring = [cancel, ok]
        const i = ring.indexOf(document.activeElement)
        e.preventDefault()
        const next = e.shiftKey
          ? (i <= 0 ? ring.length - 1 : i - 1)
          : (i === ring.length - 1 || i < 0 ? 0 : i + 1)
        ring[next].focus()
      }
    }
    ok.onclick = () => done(true)
    cancel.onclick = () => done(false)
    box.onclick = (e) => {
      if (e.target === box) done(false)
    }
    document.addEventListener('keydown', onKey)
    ok.focus()
  })
}

// ------------------------------------------------------------------ 新建一本书

/**
 * 问一段长文本（资料库用它贴资料）。
 *
 * 和 askConfirm 同一套弹层规矩：回车提交、Esc 或点遮罩取消。
 * 但这里回车要允许换行 —— 所以提交只认按钮和 Ctrl/Cmd+Enter。
 * 一句话的资料和十段的资料都会进来，不能让人为了换行先点按钮。
 */
function askLongText({ title = '贴一段文本', hint = '', okText = '确定', value = '' }) {
  return new Promise((resolve) => {
    const box = $('#modal-text')
    if (!box) return resolve(null)
    $('#text-title').textContent = title
    const hintEl = $('#text-hint')
    hintEl.textContent = hint
    hintEl.hidden = !hint
    const ta = $('#text-value')
    ta.value = value
    const ok = $('#btn-text-ok')
    const cancel = $('#btn-text-cancel')
    ok.textContent = okText
    box.classList.add('show')

    const done = (v) => {
      box.classList.remove('show')
      ok.onclick = null
      cancel.onclick = null
      box.onclick = null
      ta.onkeydown = null
      document.removeEventListener('keydown', onKey)
      resolve(v)
    }
    const onKey = (e) => {
      if (e.key === 'Escape') done(null)
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) done(ta.value)
    }
    ok.onclick = () => done(ta.value)
    cancel.onclick = () => done(null)
    box.onclick = (e) => {
      if (e.target === box) done(null)
    }
    document.addEventListener('keydown', onKey)
    setTimeout(() => ta.focus(), 30)
  })
}

async function newBook() {
  // 2026-12-06 审计：原来连点两下「新开一本」会连开两个建书对话框，
  // 两个都确认就会建出两本同名书（一个占着文件夹，另一个变成空壳）。
  // 用一把一次性锁挡住：建完（成功或失败）才放开。
  if (newBook.busy) return
  const picked = await askBookName()
  if (!picked || !picked.title) return
  newBook.busy = true
  try {
    const r = unwrap(await api.newBook({ title: picked.title, author: picked.author || '', root: picked.root || '' }))
    await loadBooks()
    await loadBook(r.projectId)
    // 书架还开着的话，把它收起来 —— 新书已经在下面铺好了
    const shelf = shelfOf()
    if (shelf) shelf.hidden = true
    renderShelf()
    toast(picked.root ? `建好了《${r.title}》，放在 ${picked.root}` : `建好了《${r.title}》`)
  } catch (e) {
    toast(`建书失败：${e.message}`, 'error')
  } finally {
    newBook.busy = false
  }
}

/**
 * 问书名 + 位置。
 *
 * **不能用 window.prompt** —— Electron 里它直接抛
 * "prompt() is and will not be supported"，点了按钮像什么都没发生。
 * 这里用页面里的一个小弹层，回车即提交，Esc 或点遮罩取消。
 *
 * 位置（2026-12-02 用户要求）：可以留空用默认位置，也可以自己选一个文件夹。
 * 选了就把整本书落在那里 —— 资源管理器里能直接看到 本书详情.md、大纲/、章节/、
 * 人物/、其他/，跟短剧模式「项目可以自选文件夹」完全一致。
 * 文件夹对话框是系统模态框，只能由主进程开（api.pickProjectRoot）。
 */
function askBookName() {
  return new Promise((resolve) => {
    const box = $('#modal-book')
    const input = $('#book-name-input')
    const authorInput = $('#book-author-input')
    const rootInput = $('#book-root-input')
    const btnRoot = $('#btn-book-root')
    const btnClear = $('#btn-book-root-clear')
    if (!box || !input) return resolve(null)
    input.value = ''
    // 作者名每次重开都清空：上一次填的是上一本书的，留着会写错人。
    if (authorInput) authorInput.value = ''
    let root = ''
    const paintRoot = () => {
      rootInput.value = root
      rootInput.title = root
      btnClear.hidden = !root
    }
    paintRoot()
    box.classList.add('show')
    input.focus()

    const done = (v) => {
      box.classList.remove('show')
      $('#btn-book-ok').onclick = null
      $('#btn-book-cancel').onclick = null
      const ib = $('#btn-book-import')
      if (ib) ib.onclick = null
      btnRoot.onclick = null
      btnClear.onclick = null
      input.onkeydown = null
      box.onclick = null
      resolve(v)
    }
    const ok = () => done({ title: input.value.trim(), author: (authorInput?.value || '').trim(), root })
    $('#btn-book-ok').onclick = ok
    $('#btn-book-cancel').onclick = () => done(null)
    // 导入入口就在「建这本书」上面（用户指定位置）：点了先关掉取名框，
    // 再走导入说明 —— 两条路选一条，不该让人在一个框里做两件事。
    const importBtn = $('#btn-book-import')
    if (importBtn) importBtn.onclick = () => { done(null); openImportHint() }
    btnRoot.onclick = async () => {
      try {
        const r = unwrap(await api.pickProjectRoot({ title: '选一个文件夹放这本小说' }))
        if (r && !r.canceled && r.dir) {
          root = r.dir
          paintRoot()
        }
      } catch (e) {
        toast(`选文件夹失败：${e.message}`, 'error')
      }
    }
    btnClear.onclick = () => {
      root = ''
      paintRoot()
    }
    input.onkeydown = (e) => {
      if (e.key === 'Enter') ok()
      else if (e.key === 'Escape') done(null)
    }
    box.onclick = (e) => {
      if (e.target === box) done(null)
    }
  })
}

/**
 * 「导入已有小说」的弹框。
 *
 * 完整流程：选文件 → 识别章标题 → 按章切开 → 落盘 → 补章纲/角色/文风。
 * 函数名沿用早期的 openImportHint（按钮绑定在这里），实现已经是真流程。
 */
function openImportHint() {
  const box = $('#modal-import')
  if (!box) return
  const fileEl = $('#imp-file')
  const report = $('#imp-report')
  const list = $('#imp-list')
  const titleIn = $('#imp-title')
  const authorIn = $('#imp-author')
  const okBtn = $('#btn-imp-ok')
  // 导入进度（用户 m34871）：建书 / 补章纲 / 抽角色三段，跑完自动收。
  const prog = $('#imp-progress')
  const progStage = $('#imp-prog-stage')
  const progBar = $('#imp-prog-bar')
  const progTime = $('#imp-prog-time')
  const progNote = $('#imp-prog-note')
  let progAt = 0
  let progTimer = null
  let offProg = null
  const PROG_SEG = { create: [0, 30], outline: [30, 60], characters: [60, 95] }
  const progShow = (text) => {
    if (!prog) return
    prog.hidden = false
    progAt = Date.now()
    if (progNote) { progNote.textContent = ''; progNote.classList.remove('bad') }
    if (progStage) progStage.textContent = text
    if (progBar) { progBar.classList.remove('indet'); progBar.style.width = '2%' }
    if (!progTimer) {
      progTimer = setInterval(() => {
        if (progTime) progTime.textContent = '已用 ' + Math.round((Date.now() - progAt) / 1000) + 's'
      }, 500)
    }
  }
  const progHide = () => {
    if (progTimer) { clearInterval(progTimer); progTimer = null }
    if (prog) prog.hidden = true
    if (progBar) { progBar.classList.remove('indet'); progBar.style.width = '0%' }
    if (progTime) progTime.textContent = ''
  }
  const progUpdate = (d) => {
    if (!prog || prog.hidden) return
    if (d.message && progStage) progStage.textContent = String(d.message)
    const seg = PROG_SEG[d.stage]
    if (seg && progBar) {
      const a = seg[0]
      const b = seg[1]
      const total = Number(d.total)
      const index = Number(d.index)
      if (total > 0 && Number.isFinite(index)) {
        progBar.classList.remove('indet')
        const p = a + (b - a) * Math.min(1, index / total)
        progBar.style.width = Math.max(2, p).toFixed(1) + '%'
      } else {
        progBar.classList.add('indet')
      }
    }
  }
  const progFail = (msg) => {
    if (!prog) return
    prog.hidden = false
    if (progStage) progStage.textContent = '导入没成功'
    if (progNote) { progNote.textContent = String(msg || ''); progNote.classList.add('bad') }
    if (progBar) { progBar.classList.remove('indet'); progBar.style.width = '100%' }
    if (progTimer) { clearInterval(progTimer); progTimer = null }
  }
  const pickBtn = $('#btn-imp-pick')
  // 位置（2026-12-07 用户 m06388）：与 askBookName 里那一行同一套 ——
  // root 留空走默认书库，选了文件夹就把整本书落在那里。
  const rootIn = $('#imp-root-input')
  const btnRoot = $('#btn-imp-root')
  const btnRootClear = $('#btn-imp-root-clear')
  let picked = null
  let preview = null
  let root = ''
  const paintRoot = () => {
    if (rootIn) rootIn.value = root
    if (rootIn) rootIn.title = root
    if (btnRootClear) btnRootClear.hidden = !root
  }

  const close = () => {
    progHide()
    box.classList.remove('show')
    picked = null
    preview = null
    // 位置每次重开都清空：上一次选的文件夹是上一本书的。
    root = ''
    paintRoot()
    list.innerHTML = ''
    report.textContent = ''
    fileEl.textContent = '还没选'
    titleIn.value = ''
    authorIn.value = ''
    okBtn.disabled = true
  }

  const render = () => {
    list.innerHTML = ''
    if (!preview) {
      okBtn.disabled = true
      return
    }
    report.textContent = [
      `切成 ${preview.count} 章，共 ${preview.totalChars} 字`,
      preview.rule ? `按「${preview.rule}」认的章标题` : '没认出章标题，整篇算一章',
      ...(preview.warnings || []),
    ].join(' · ')
    for (const c of preview.chapters.slice(0, 12)) {
      const row = el('div', 'imp-row')
      row.appendChild(el('span', 'imp-t', c.title))
      row.appendChild(el('span', 'imp-c', `${c.chars} 字`))
      list.appendChild(row)
    }
    if (preview.chapters.length > 12) {
      list.appendChild(el('div', 'imp-row imp-more', `…还有 ${preview.chapters.length - 12} 章没列`))
    }
    okBtn.disabled = false
  }

  pickBtn.onclick = async () => {
    pickBtn.disabled = true
    try {
      // 返回 null = 人取消了选文件，不算错，什么都不做。
      const r = unwrap(await api.importPickFile())
      if (!r) return
      picked = r
      fileEl.textContent = `${r.name} · ${r.chars} 字`
      if (!titleIn.value.trim()) titleIn.value = r.name
      report.textContent = '正在看章标题…'
      preview = unwrap(await api.importPreview(r.text))
      render()
    } catch (e) {
      report.textContent = ''
      toast(e.message, 'error')
    } finally {
      pickBtn.disabled = false
    }
  }

  okBtn.onclick = async () => {
    if (!picked) return toast('先选文件', 'error')
    okBtn.disabled = true
    okBtn.textContent = '建书里…'
    progShow('正在建书…')
    // 主进程每 5 章 / 每 5 条章纲报一次；抽角色是一次请求，用不定态进度条。
    offProg = api.onProgress?.((d) => { if (d && d.phase === 'import') progUpdate(d) }) || null
    try {
      const r = unwrap(
        await api.importCreate({
          title: titleIn.value.trim() || picked.name,
          author: authorIn.value.trim(),
          text: picked.text,
          root,
        }),
      )
      // 补料单独一步：章纲本地生成，角色要调一次模型 —— 慢的那件不拴在建书上，
      // 抽不出来也照样是一本建好的书。
      const wantChars = $('#imp-enrich')?.checked !== false
      okBtn.textContent = wantChars ? '补章纲与角色…' : '补章纲…'
      let en = null
      try {
        en = unwrap(await api.importEnrich(r.projectId, { characters: wantChars }))
      } catch (e) {
        en = { outlines: { added: 0, error: e.message }, characters: { added: 0, error: '' } }
      }
      // close() 会把 root 清空，先把「放在哪儿」记下来再关（否则这句永远不显示）
      const rootShown = root
      close()
      const bits = [`建好了《${r.title}》：${r.chapters.length} 章 ${r.chars} 字`]
      // 与「新开一本」一致：选了位置就报出来，让人当场确认书落在哪
      if (rootShown) bits.push(`放在 ${rootShown}`)
      if (en?.outlines?.added) bits.push(`补了 ${en.outlines.added} 条章纲`)
      if (en?.outlines?.error) bits.push(`章纲没补上（${en.outlines.error}）`)
      if (wantChars) {
        if (en?.characters?.added) bits.push(`认出 ${en.characters.added} 个角色`)
        else if (en?.characters?.error) bits.push(`角色没抽出来（${en.characters.error}）`)
        else bits.push('没抽到新角色')
      }
      toast(bits.join('；'))
      // 导入完立刻刷新书架：不然回到书架还是旧列表，得回主页再进来才看见新书（用户 m34885）。
      await loadBooks()
      await loadBook(r.projectId)
    } catch (e) {
      progFail(e.message)
      toast(e.message, 'error')
    } finally {
      if (offProg) { offProg(); offProg = null }
      okBtn.textContent = '建这本书'
      okBtn.disabled = !picked
    }
  }

  $('#btn-imp-cancel').onclick = close
  if (btnRoot) btnRoot.onclick = async () => {
    try {
      const r = unwrap(await api.pickProjectRoot({ title: '选一个文件夹放这本小说' }))
      if (r && !r.canceled && r.dir) {
        root = r.dir
        paintRoot()
      }
    } catch (e) {
      toast(`选文件夹失败：${e.message}`, 'error')
    }
  }
  if (btnRootClear) btnRootClear.onclick = () => {
    root = ''
    paintRoot()
  }
  box.onclick = (e) => {
    if (e.target === box) close()
  }
  titleIn.onkeydown = (e) => {
    if (e.key === 'Escape') close()
  }
  paintRoot()
  box.classList.add('show')
  setTimeout(() => pickBtn.focus(), 30)
}

// ------------------------------------------------------------------ 交给短剧模式

// 小说工作台已删（2026-12-05 m04379 用户判定没什么用）：oh-story 平替的只读
// 快览窗，与小说模式自己的正文/大纲视图 100% 重叠。入口（#btn-open-workbench）
// 与 renderer/novel.html、workbench.js 一起撤了；小说模式直接看正文就是同一个东西。

async function handoffToDrama() {
  await flushAll()
  const p = state.project
  if (!p) return toast('先选一本书', 'error')
  const done = state.chapters.filter((c) => (c.chars || 0) > 0).length
  if (!done) return toast('这本书还没写正文，没东西可交', 'error')
  const ok = await askConfirm({
    title: `把《${p.title}》的 ${done} 章正文交给短剧模式？`,
    body: '会新建一个短剧项目，正文按章切开、建好章节卡。\n原来这本书一个字都不改，随时还能回来接着写。',
    okText: '交过去',
  })
  if (!ok) return
  try {
    // 先建一个短剧项目，再把正文识别进去 —— 两步都走已有的确定性接口，不调模型。
    const created = unwrap(await api.createProject({ title: p.title, mode: 'drama' }))
    const r = unwrap(
      await api.recognizeNovel({ projectId: created.id, fromProjectId: state.projectId, replace: true }),
    )
    toast(`交给短剧模式了：${r.chapters.length} 章，${r.chars} 字`)
  } catch (e) {
    toast(`交接失败：${e.message}`, 'error')
  }
}

// ------------------------------------------------------------------ 视图切换

/**
 * 把光标放进正文。
 *
 * 为什么要主动做：从书架点进来、或者切回正文视图时，编辑器是铺好的，
 * 但焦点还在别处 —— 屏幕上一个闪烁的光标都没有，人第一反应是「这里打不进字」。
 * 有光标就等于「可以写了」这句话本身，不用另外解释。
 *
 * 只在正文视图可见时聚焦；别的视图下抢焦点会把人正在写的字段打断。
 */
function focusEditor() {
  const view = document.querySelector('.view[data-view="manuscript"]')
  if (!view || !view.classList.contains('on')) return
  const ta = $('#ch-text')
  if (!ta || ta.disabled || ta.readOnly) return
  // 人正在别的输入框里写东西时不要抢（比如刚点了章节重命名）
  const active = document.activeElement
  if (active && active !== ta && /^(INPUT|TEXTAREA)$/.test(active.tagName)) return
  ta.focus()
}

function switchView(view) {
  state.view = view
  // 切视图就把关系网画布收起来（它盖在角色视图上；切走还留着会挡住别的视图）
  charGraph?.close?.()
  for (const b of document.querySelectorAll('.nav-item')) b.classList.toggle('on', b.dataset.view === view)
  for (const s of document.querySelectorAll('.view')) s.classList.toggle('on', s.dataset.view === view)
  // 视图是懒加载的：设定文档要读磁盘，切一次读一次没必要。
  // 正文那屏不在这里（它有自己的一套：切章、存盘、字数），
  // 而且它一直是初始视图，进来就已经铺好了。
  if (view === 'detail' || view === 'outline' || view === 'other') {
    loadDocView(view).catch((err) => toast(err.message, 'error'))
  } else if (view === 'characters') {
    renderCharView()
  } else if (view === 'threads') {
    // 线索板读的是线索.json，跟设定文档不是同一批文件，单独加载。
    // 顺带把「当前看到第几章」算出来：状态（到期/逾期/休眠）全靠它判。
    loadThreads().catch((err) => toast(err.message, 'error'))
  } else if (view === 'library') {
    loadLibrary().catch((err) => toast(err.message, 'error'))
  } else if (view === 'stats') {
    // 数据页每次都现量：字数/情绪是磁盘上的事实，缓存一份反而会旧
    writingTools?.renderStats()
  } else if (view === 'manuscript') {
    // 切回正文就把光标放回去：不然屏幕上没有光标，看着像不能写。
    focusEditor()
  }
}

// ================================================================== 设定文档
//
// 本书详情 / 大纲 / 其他 三屏读的是同一批磁盘文件（core/novel-doc.js → core/novel-fs.js）：
// 本书详情.md、大纲/、卷纲/、其他/。每个条目就是一个 .md 文件，用户可以拿 Typora
// 直接改，改完回到软件里就是新的内容。
// 角色屏读的是 project.characters（跟短剧模式共用一份，交接时才不用对名字），
// 另外在 <项目>/人物/ 下镜像一份给人看。
//
// 为什么这一整块是「读出来铺、改完写回」而不是本地缓存再批量提交：
// 这三屏没有「保存」按钮，用户改一个字就落盘一次（防抖 600ms）。理由跟正文一样
// —— 写到一半关软件不该丢。代价是写盘次数多，但这几份 .md 加起来只有几十 KB，
// 而 project.json 才是那个「改一个字整份重写」的大文件。

const DOC_SAVE_DELAY = 220
let docSchemaCache = null

async function docSchema() {
  if (docSchemaCache) return docSchemaCache
  docSchemaCache = unwrap(await api.novelDocSchema())
  return docSchemaCache
}

async function ensureDoc() {
  if (!state.projectId) throw new Error('还没选书')
  if (!state.doc) state.doc = unwrap(await api.novelDocRead(state.projectId))
  return state.doc
}

let docSaveTimer = 0
function queueDocSave() {
  clearTimeout(docSaveTimer)
  const run = async () => {
    // 换书之后 state.doc 已经是另一本书的：这一笔属于旧书，宁可丢掉也不能写串。
    if (!state.doc || !state.projectId) return
    const pid = state.projectId
    const doc = state.doc
    try {
      paintSaveState('dirty', '保存中…')
      const saved = unwrap(await api.novelDocWrite(pid, doc))
      // 只同步时间戳，绝不把 state.doc 整个换成服务端返回的那一份。
      // 换掉之后，编辑器里那个 entry 对象就成了孤儿：后面每敲一个字，
      // oninput 写进的是已经不在 state.doc 里的旧对象，落盘永远停在
      // 第一次保存时的那一个字（用户 m36499：「一个字一个字输入进去
      // 就只会显示第一个字，而且点了保存也没用」）。本地这份才是真相，
      // 服务端只负责落盘，回给我们的 doc 没有新信息。
      if (pid === state.projectId && saved) state.doc.updatedAt = saved.updatedAt
      paintSaveState('saved', '已保存')
    } catch (e) {
      paintSaveState('bad', '保存失败')
      toast(e.message, 'error')
    }
  }
  docSaveTimer = setTimeout(run, DOC_SAVE_DELAY)
  trackDebounce('doc', docSaveTimer, run)
}

/** 一条设定/大纲条目的正文编辑区。改完写回 doc 并防抖落盘。 */
function entryEditor(where, key, entry) {
  // 注意这里**不带 pane-scroll**：#outline-body / #other-body 本身就是滚动容器，
  // 再套一层 pane-scroll 就成了「滚动条里的滚动条」，内层拿不到确定高度，
  // flex:1 的 textarea 也就撑不开，只剩 min-height 那 220px，
  // 下面半屏空白看着像内容没写完。
  const box = el('div', 'entry-box')
  const head = el('div', 'entry-head')
  // 写回时按 id 现查一遍，别写进闭包里那个可能已经过期的对象。
  // （曾经 state.doc 会被服务端返回的整份 doc 换掉，闭包里的 entry 就成孤儿了；
  //   现在不再换，但「按 id 查」这层保险留着，代价只有一次 find。）
  const liveEntry = () => {
    const list = where === 'settings' ? state.doc?.settings?.[key] : state.doc?.outline?.[key]
    return (Array.isArray(list) && list.find((x) => x.id === entry.id)) || entry
  }
  // 「上次改」要跟着真的改：以前只在建条目时写一次 updatedAt，之后怎么改
  // 都还显示创建时间（用户 m36806：修改时间和真实时间对不上）。
  let metaEl = null
  const touch = () => {
    const e = liveEntry()
    e.updatedAt = Date.now()
    if (metaEl) metaEl.textContent = `上次改：${new Date(e.updatedAt).toLocaleString('zh-CN')}`
  }
  const title = el('input', 'entry-title')
  title.value = entry.title || ''
  title.placeholder = '给它起个名字'
  title.oninput = () => {
    liveEntry().title = title.value
    touch()
    queueDocSave()
    refreshSubList()
  }
  const del = el('button', 'btn ghost mini', '删掉')
  del.onclick = async () => {
    const ok = await askConfirm({
      title: `删掉「${entry.title || '这一条'}」？`,
      body: '删了就没了，正文不受影响。',
      okText: '删掉',
      danger: true,
    })
    if (!ok) return
    try {
      unwrap(await api.novelDocRemoveEntry(state.projectId, where, key, entry.id))
      const list = where === 'settings' ? state.doc.settings[key] : state.doc.outline[key]
      const at = list.findIndex((x) => x.id === entry.id)
      if (at >= 0) list.splice(at, 1)
      state.pick[where === 'settings' ? 'setting' : 'outline'] = null
      refreshSubList()
      renderDocPane()
      toast('删掉了')
    } catch (e) {
      toast(e.message, 'error')
    }
  }
  head.appendChild(title)
  head.appendChild(saveNowButton())
  head.appendChild(del)
  box.appendChild(head)

  // 示例字段：点一下把它插进正文当小标题，省得自己想结构。
  // 只做「插入」，不强制填 —— 硬性模板会让人为了填满而编。
  const segs = where === 'settings' ? (docSchemaCache?.settings || []) : (docSchemaCache?.outline || [])
  const def = segs.find((s) => s.key === key)
  if (def?.fields?.length) {
    const chips = el('div', 'entry-fields')
    for (const f of def.fields) {
      const c = el('button', 'entry-chip', f)
      c.onclick = () => {
        const ta = box.querySelector('textarea')
        const cur = ta.value
        const line = `【${f}】\n`
        ta.value = cur.includes(line) ? cur : (cur ? cur.replace(/\s*$/, '\n\n') : '') + line
        entry.body = ta.value
        queueDocSave()
        ta.focus()
        ta.setSelectionRange(ta.value.length, ta.value.length)
      }
      chips.appendChild(c)
    }
    box.appendChild(chips)
  }

  const ta = el('textarea', 'field-area tall')
  ta.value = entry.body || ''
  ta.placeholder = def?.hint || '写清楚就行，不用讲究格式。'
  ta.oninput = () => {
    liveEntry().body = ta.value
    touch()
    queueDocSave()
  }
  box.appendChild(ta)

  metaEl = el('div', 'hint-sm')
  metaEl.style.marginTop = '10px'
  metaEl.textContent = entry.updatedAt ? `上次改：${new Date(entry.updatedAt).toLocaleString('zh-CN')}` : ''
  box.appendChild(metaEl)
  return box
}

/** 左栏：分组标题 + 条目行 + 「＋」。大纲与设定共用。 */
function subList(box, groups, where, currentKey, onPick, onAdd) {
  box.innerHTML = ''
  let first = true
  for (const g of groups) {
    if (!first) box.appendChild(el('div', 'sub-sep'))
    first = false
    const list = where === 'settings' ? state.doc.settings[g.key] : state.doc.outline[g.key]
    const head = el('div', 'sub-group sub-group-head')
    head.appendChild(el('span', 'sub-group-name', g.name))
    if (where === 'outline') head.appendChild(outlineBulk(g, list))
    // 「其他」（世界观/势力/地点/物品）也要四个图标按钮（用户 m35663）。
    if (where === 'settings') head.appendChild(settingsBulk(g, list))
    box.appendChild(head)
    const mode =
      where === 'outline'
        ? bulkSel.outlineMode && bulkSel.outlineKey === g.key
        : where === 'settings'
          ? bulkSel.settingsMode && bulkSel.settingsKey === g.key
          : false
    const activeIds = where === 'settings' ? bulkSel.settingsIds : bulkSel.outlineIds
    for (const it of list) {
      const picked = mode && activeIds.has(it.id)
      const row = el(
        'button',
        `sub-row${currentKey === `${g.key}:${it.id}` ? ' on' : ''}${it.done ? ' done' : ''}${picked ? ' picked' : ''}`,
      )
      row.type = 'button'
      if (mode) row.appendChild(el('span', 'bulk-check' + (picked ? ' on' : '')))
      row.appendChild(el('span', 'sub-row-name', it.title || '（未命名）'))
      row.appendChild(el('span', 'sub-row-meta', it.body ? String(countChars(it.body)) : '—'))
      row.onclick = () => {
        if (mode) {
          if (activeIds.has(it.id)) activeIds.delete(it.id)
          else activeIds.add(it.id)
          if (where === 'settings') paintOtherNav()
          else paintOutlineNav()
          return
        }
        onPick(g.key, it)
      }
      box.appendChild(row)
    }
    const add = el('button', 'sub-row')
    add.type = 'button'
    add.style.color = 'var(--fg-3)'
    add.appendChild(el('span', 'sub-row-name', `＋ 加一条${g.name}`))
    add.onclick = () => onAdd(g.key)
    box.appendChild(add)
  }
}

/** 左栏重画（改标题时要跟着变，所以单独抽出来）。 */
/**
 * 一组大纲条目的 4 个图标按钮（用户 m35089 / m35135：放分组标题行右侧）。
 * 顺序固定：进入选择模式 / 全选 / 取消全选 / 删除。
 */
function outlineBulk(g, list) {
  const bar = el('div', 'bulk-acts')
  const active = bulkSel.outlineKey === g.key
  const mode = active && bulkSel.outlineMode
  const ids = active ? bulkSel.outlineIds : new Set()
  bar.appendChild(
    bulkBtn('select', mode ? '退出选择' : '选择', () => {
      if (mode) {
        bulkSel.outlineMode = false
        bulkSel.outlineIds.clear()
      } else {
        bulkSel.outlineKey = g.key
        bulkSel.outlineMode = true
        bulkSel.outlineIds.clear()
      }
      paintOutlineNav()
    }, { on: mode }),
  )
  bar.appendChild(
    bulkBtn('all', '全选', () => {
      bulkSel.outlineKey = g.key
      bulkSel.outlineMode = true
      bulkSel.outlineIds = new Set(list.map((x) => x.id))
      paintOutlineNav()
    }, { on: mode && ids.size === list.length && list.length > 0 }),
  )
  bar.appendChild(
    bulkBtn('none', '取消全选', () => {
      bulkSel.outlineKey = g.key
      bulkSel.outlineIds = new Set()
      paintOutlineNav()
    }),
  )
  bar.appendChild(
    bulkBtn('del', '删除选中', () => deleteOutlinePicked(g, list), { danger: true }),
  )
  return bar
}

async function deleteOutlinePicked(g, list) {
  if (!bulkSel.outlineMode || bulkSel.outlineKey !== g.key) {
    toast('先点「选择」再删', 'error')
    return
  }
  const ids = [...bulkSel.outlineIds]
  if (!ids.length) {
    toast('还没选条目', 'error')
    return
  }
  const ok = await askConfirm({
    title: `删掉选中的 ${ids.length} 条${g.name}？`,
    body: '删了就没了，不能撤销。\n删掉的只是左边这份大纲，正文一个字都不动。',
    okText: '删掉',
  })
  if (!ok) return
  try {
    for (const id of ids) await api.novelDocRemoveEntry(state.projectId, 'outline', g.key, id)
    const cur = state.doc.outline[g.key] || []
    state.doc.outline[g.key] = cur.filter((x) => !ids.includes(x.id))
    if (String(state.pick.outline || '').startsWith(`${g.key}:`) && ids.includes(String(state.pick.outline).split(':')[1])) {
      state.pick.outline = ''
    }
    bulkSel.outlineIds.clear()
    bulkSel.outlineMode = false
    paintOutlineNav()
    renderDocPane()
    toast(`删了 ${ids.length} 条`)
  } catch (e) {
    toast(e.message, 'error')
  }
}

/** 左栏重画（改标题时要跟着变，所以单独抽出来）。 */
function refreshSubList() {
  const v = state.view
  if (v === 'outline') paintOutlineNav()
  else if (v === 'other') paintOtherNav()
}

/** 「其他」一组的四个图标按钮（用户 m35663）。结构照抄 outlineBulk，只是集合分开。 */
function settingsBulk(g, list) {
  const bar = el('div', 'bulk-acts')
  const active = bulkSel.settingsKey === g.key
  const mode = active && bulkSel.settingsMode
  const ids = active ? bulkSel.settingsIds : new Set()
  bar.appendChild(
    bulkBtn(
      'select',
      mode ? '退出选择' : '选择',
      () => {
        if (mode) {
          bulkSel.settingsMode = false
          bulkSel.settingsIds.clear()
        } else {
          bulkSel.settingsKey = g.key
          bulkSel.settingsMode = true
          bulkSel.settingsIds.clear()
        }
        paintOtherNav()
      },
      { on: mode },
    ),
  )
  bar.appendChild(
    bulkBtn(
      'all',
      '全选',
      () => {
        bulkSel.settingsKey = g.key
        bulkSel.settingsMode = true
        bulkSel.settingsIds = new Set(list.map((x) => x.id))
        paintOtherNav()
      },
      { on: mode && ids.size === list.length && list.length > 0 },
    ),
  )
  bar.appendChild(
    bulkBtn('none', '取消全选', () => {
      bulkSel.settingsKey = g.key
      bulkSel.settingsIds = new Set()
      paintOtherNav()
    }),
  )
  bar.appendChild(bulkBtn('del', '删除选中', () => deleteSettingsPicked(g, list), { danger: true }))
  return bar
}

async function deleteSettingsPicked(g, list) {
  if (!bulkSel.settingsMode || bulkSel.settingsKey !== g.key) {
    toast('先点「选择」再删', 'error')
    return
  }
  const ids = [...bulkSel.settingsIds]
  if (!ids.length) {
    toast('还没选条目', 'error')
    return
  }
  const ok = await askConfirm({
    title: `删掉选中的 ${ids.length} 条${g.name}？`,
    body: '文件会一起删掉，找不回来。',
    okText: '删掉',
    danger: true,
  })
  if (!ok) return
  try {
    for (const id of ids) await api.novelDocRemoveEntry(state.projectId, 'settings', g.key, id)
    const cur = state.doc.settings[g.key] || []
    state.doc.settings[g.key] = cur.filter((x) => !ids.includes(x.id))
    if (String(state.pick.setting || '').startsWith(`${g.key}:`) && ids.includes(String(state.pick.setting).split(':')[1])) {
      state.pick.setting = ''
    }
    bulkSel.settingsIds.clear()
    bulkSel.settingsMode = false
    paintOtherNav()
    renderDocPane()
    toast(`删了 ${ids.length} 条`)
  } catch (e) {
    toast(e.message, 'error')
  }
}

// ================================================================== 批量选择（线索/角色/资料库）
//
// 章纲、卷纲、正文那三处已经有四个图标按钮（选择/全选/取消全选/删除选中），
// 这里把同一套搬到线索、角色、资料库；「其他」走的是 subList，见 settingsBulk。
// 用户 m35663：「线索、角色、其他、资料库里面都没有批量选择和删除这些」。
const bulk2 = {
  threads: { on: false, sel: new Set() },
  chars: { on: false, sel: new Set() },
  lib: { on: false, sel: new Set() },
}

function repaintBulk2(which) {
  if (which === 'threads') paintThreadsNav()
  else if (which === 'chars') renderCharView()
  else if (which === 'lib') paintLibNav()
}

/**
 * 一条批量操作栏。ids 是「当前这一屏所有可删的 id」。
 * onDelete(ids) 由调用方实现：每个面板的删除接口不一样。
 */
function bulk2Bar(which, barSel, ids, onDelete) {
  const bar = $(barSel)
  if (!bar) return
  const st = bulk2[which]
  // 选中集合里可能有已经被删掉的 id，先对齐一次，否则「全选」判断永远不成立
  for (const id of [...st.sel]) if (!ids.includes(id)) st.sel.delete(id)
  bar.innerHTML = ''
  bar.appendChild(
    bulkBtn(
      'select',
      st.on ? '退出选择' : '选择',
      () => {
        st.on = !st.on
        st.sel.clear()
        repaintBulk2(which)
      },
      { on: st.on },
    ),
  )
  bar.appendChild(
    bulkBtn(
      'all',
      '全选',
      () => {
        st.on = true
        st.sel = new Set(ids)
        repaintBulk2(which)
      },
      { on: st.on && ids.length > 0 && st.sel.size === ids.length },
    ),
  )
  bar.appendChild(
    bulkBtn('none', '取消全选', () => {
      st.sel.clear()
      repaintBulk2(which)
    }),
  )
  bar.appendChild(
    bulkBtn(
      'del',
      '删除选中',
      async () => {
        const picked = [...st.sel]
        if (!picked.length) return toast('先勾几条', 'info')
        const ok = await askConfirm({
          title: `删掉选中的 ${picked.length} 条？`,
          body: '删了就没了，正文一个字不动。',
          okText: '删掉',
          danger: true,
        })
        if (!ok) return
        try {
          await onDelete(picked)
          st.sel.clear()
          st.on = false
          repaintBulk2(which)
          toast(`删了 ${picked.length} 条`)
        } catch (e) {
          toast(e.message, 'error')
        }
      },
      { danger: true },
    ),
  )
}

function paintOutlineNav() {
  const box = $('#outline-nav')
  if (!box || !state.doc) return
  const total = (docSchemaCache?.outline || []).reduce((n, s) => n + (state.doc.outline[s.key]?.length || 0), 0)
  $('#outline-count').textContent = `${total} 条`
  subList(
    box,
    docSchemaCache?.outline || [],
    'outline',
    state.pick.outline,
    (key, it) => {
      state.pick.outline = `${key}:${it.id}`
      paintOutlineNav()
      renderDocPane()
    },
    (key) => addEntry('outline', key),
  )
}

function paintOtherNav() {
  const box = $('#other-nav')
  if (!box || !state.doc) return
  const total = (docSchemaCache?.settings || []).reduce((n, s) => n + (state.doc.settings[s.key]?.length || 0), 0)
  $('#other-count').textContent = `${total} 条`
  subList(
    box,
    docSchemaCache?.settings || [],
    'settings',
    state.pick.setting,
    (key, it) => {
      state.pick.setting = `${key}:${it.id}`
      paintOtherNav()
      renderDocPane()
    },
    (key) => addEntry('settings', key),
  )
}

async function addEntry(where, key) {
  try {
    const it = unwrap(await api.novelDocAddEntry(state.projectId, where, key, { title: '' }))
    const list = where === 'settings' ? state.doc.settings[key] : state.doc.outline[key]
    list.push(it)
    if (where === 'settings') {
      state.pick.setting = `${key}:${it.id}`
      paintOtherNav()
    } else {
      state.pick.outline = `${key}:${it.id}`
      paintOutlineNav()
    }
    renderDocPane()
    // 新条目的标题框直接聚焦，少点一下
    setTimeout(() => document.querySelector('.view.on .entry-title')?.focus(), 30)
  } catch (e) {
    toast(e.message, 'error')
  }
}

/** 右面板：详情表单 / 大纲条目 / 设定条目。 */
function renderDocPane() {
  const v = state.view
  if (v === 'outline') return paintEntryPane('#outline-body', 'outline', state.pick.outline)
  if (v === 'other') return paintEntryPane('#other-body', 'settings', state.pick.setting)
  if (v === 'detail') return paintDetailPane()
}

function paintEntryPane(sel, where, pick) {
  const box = $(sel)
  if (!box) return
  box.innerHTML = ''
  if (!pick) {
    // 没选条目时也给一个保存入口：这一屏的字段是改一格存一格，
    // 但用户找不到「保存」就会怀疑没存（m35432）。
    const emptyHead = el('div', 'pane-head-row')
    emptyHead.appendChild(el('div', 'pane-head-left'))
    const emptyActs = el('div', 'pane-actions')
    emptyActs.appendChild(saveNowButton())
    emptyHead.appendChild(emptyActs)
    box.appendChild(emptyHead)
    const segs = where === 'settings' ? (docSchemaCache?.settings || []) : (docSchemaCache?.outline || [])
    const hint = el('div', 'empty-hint')
    // 这里原来是整段模板串塞 innerHTML。segs 现在来自 core/novel-doc.js 的静态常量，
    // 但「静态」是靠上游保证的，渲染层不该赌：将来谁把这段元信息改成可配置
    // （它本来就长得像配置），一句 <img onerror> 就进 DOM 了。
    // 用节点拼：文本走 textContent，换行用 <br>，零解析面。
    const title = el('b', null, '左边选一条，或者点「＋」新加一条。')
    hint.appendChild(title)
    for (const s of segs) {
      hint.appendChild(el('br'))
      hint.appendChild(el('br'))
      hint.appendChild(el('b', null, s.name))
      hint.appendChild(document.createTextNode(`：${s.hint ?? ''}`))
    }
    box.appendChild(hint)
    return
  }
  const [key, id] = String(pick).split(':')
  const list = where === 'settings' ? state.doc?.settings?.[key] : state.doc?.outline?.[key]
  const entry = list?.find((x) => x.id === id)
  if (!entry) {
    box.appendChild(el('div', 'empty-hint', '这条已经不在了（可能在别处删掉了）。'))
    return
  }
  box.innerHTML = ''
  box.appendChild(entryEditor(where, key, entry))
  // 章纲这一条下面接「本章蓝图」。总纲、卷纲没有「本章」这回事，所以只认 chapter 这一段。
  if (where === 'outline' && key === 'chapter') box.appendChild(blueprintBlock(entry))
}

// ================================================================== 章节蓝图
//
// 八格施工单，整本存在 <书>/蓝图.json。
//
// 为什么不塞进章纲的 front matter：那里现在只有 id/title/done/chapter 四个
// 标量，而蓝图有「关键事件」「关系变化」这种多行、带 - 列表的内容 —— 写进
// YAML 会被 Typora 这类编辑器压成一行字符串，改一次就废了。单独一份 JSON，
// 谁都不会误伤。
//
// 它和章纲的分工：章纲是「这一章要说什么」（写给人看），
// 蓝图是「这一章允许怎么写」（喂给模型的约束）。同一件事的两种写法。

let bpFieldsCache = null
let bpSaveTimer = 0
const bpPending = new Map() // chapterId -> patch（防抖期间攒着）

async function blueprintFields() {
  if (bpFieldsCache) return bpFieldsCache
  try {
    bpFieldsCache = unwrap(await api.blueprintFields())
  } catch {
    bpFieldsCache = []
  }
  return bpFieldsCache
}

async function ensureBlueprints(force = false) {
  if (!state.projectId) return {}
  if (state.bps && !force) return state.bps
  try {
    const r = unwrap(await api.blueprintList(state.projectId))
    state.bps = r?.byId || {}
  } catch (e) {
    state.bps = {}
    toast(e.message || '蓝图读不出来', 'error')
  }
  return state.bps
}

function queueBpSave(chapterId, key, value) {
  const cur = bpPending.get(chapterId) || {}
  cur[key] = value
  bpPending.set(chapterId, cur)
  clearTimeout(bpSaveTimer)
  const run = async () => {
    const pid = state.projectId
    const jobs = [...bpPending.entries()]
    bpPending.clear()
    if (!pid) return
    for (const [id, patch] of jobs) {
      try {
        const r = unwrap(await api.blueprintSave(pid, id, patch))
        // 换书了就别往新的 state.bps 里塞旧书的蓝图。
        if (pid === state.projectId && state.bps && r?.blueprint) state.bps[id] = r.blueprint
        paintSaveState('saved', '已保存')
      } catch (e) {
        paintSaveState('bad', '蓝图保存失败')
        toast(e.message, 'error')
      }
    }
  }
  bpSaveTimer = setTimeout(run, 700)
  trackDebounce('bp', bpSaveTimer, run)
}

/** 把「让 Agent 起草蓝图」的话填进对话框并发送 —— 复用现成的发送流程，不另起一条。 */
function askAgentWith(text) {
  const input = $('#input')
  if (!input) return
  input.value = text
  input.focus()
  $('#btn-send')?.click()
}

/**
 * 章纲条目下面那块「本章蓝图」。
 *
 * 只在 大纲 → 章纲 出现：总纲和卷纲没有「本章」这个概念。
 * 八格标签与占位从后端拿（core/blueprint.js 的 BLUEPRINT_FIELDS），
 * 界面里不另抄一份 —— 两份迟早不一致。
 */
/**
 * 章纲条目 → 章节 id（C23 这种）。
 *
 * 章纲文档的 id 是 CH963776，蓝图与章节却按 C23 存 —— 两套 id 不能混用。
 * 优先认 entry.chapter；旧条目缺少关联时按精确标题或唯一章节序号匹配。
 */
function chapterIdOfEntry(entry) {
  return chapterIdForOutline(entry, state.project?.chapters || [])
}

// ---------------------------------------------------------------- 蓝图「挂卡」两格的选择弹窗（2026-12-24）
//
// 「本章出场角色」「本章设定」不是给人随手敲的备注：一格一行、每行 `id｜名字`，
// 写正文时 core/chapter-brief.js 会按这些 id 把真的角色卡与设定条目喂给模型。
// 所以这里点「选择」弹一个可搜索的多选窗：勾完确定，就把 `id｜名字` 逐行写进那一格。
// 只靠名字也认（模型自己写的时候经常只写名字），但界面选出来的统一带 id —— 改名也不会断。

/** 一条引用 → 文本行（与 core/chapter-brief.js 的 parseRefLines 对应）。 */
function refLineOf(item) {
  const id = String(item?.id ?? '').trim()
  const name = String(item?.name ?? item?.title ?? '').trim()
  if (!id && !name) return ''
  return id ? `${id}｜${name || id}` : name
}

/** 一格文本 → 已挂的 id / 名字集合（进弹窗时预勾选用）。 */
function refKeysOf(text) {
  const keys = new Set()
  for (const line of String(text || '').split(/\r?\n/)) {
    const raw = line.replace(/^[\s\-*·•\d.、]+/, '').trim()
    if (!raw) continue
    keys.add(raw)
    const m = raw.match(/^([A-Za-z0-9_-]{2,40})\s*[｜|]\s*(.+)$/)
    if (m) keys.add(String(m[1]).toLowerCase())
    keys.add(raw.replace(/[（(][^）)]*[)）]$/, '').trim().toLowerCase())
  }
  return keys
}

const SETTING_GROUP_ORDER = [['world', '世界观'], ['faction', '势力'], ['place', '地点'], ['item', '物品']]

/** 挂卡格下面那行小字：挂了几条、有几条对不上卡（对不上 = 写正文时带不出去）。 */
function paintPickerHint(f, taOrLines, hintEl) {
  if (!hintEl) return
  const lines = Array.isArray(taOrLines)
    ? taOrLines
    : String(taOrLines?.value || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  if (!lines.length) {
    hintEl.textContent = f.picker === 'characters' ? '还没挂角色卡。' : '还没挂设定条目。'
    hintEl.className = 'bp-pick-hint'
    return
  }
  const keys = new Set()
  for (const line of lines) {
    const m = line.match(/^([A-Za-z0-9_-]{2,40})\s*[｜|]/)
    keys.add((m ? m[1] : line.replace(/[（(][^）)]*[)）]$/, '')).toLowerCase())
  }
  const pool = f.picker === 'characters'
    ? new Set((state.project?.characters || []).flatMap((c) => [String(c.id || '').toLowerCase(), String(c.name || '').toLowerCase()]))
    : new Set(Object.values(state.refSettings || {}).flat().map((e) => [String(e.id || '').toLowerCase(), String(e.title || '').toLowerCase()]).flat())
  const miss = [...keys].filter((k) => k && !pool.has(k))
  hintEl.textContent = `已挂 ${lines.length} 条${miss.length ? `，其中 ${miss.length} 条对不上现有的卡（写正文时带不出去）` : '，写正文时会自动带上'}`
  hintEl.className = `bp-pick-hint${miss.length ? ' bad' : ''}`
}

/** 读一次设定（弹窗与计数都用这份，缓存跟着换书作废）。 */
async function ensureRefSettings(force = false) {
  if (state.refSettings && !force) return state.refSettings
  try {
    const doc = unwrap(await api.novelDocRead(state.projectId))
    const out = {}
    for (const [key] of SETTING_GROUP_ORDER) out[key] = Array.isArray(doc?.settings?.[key]) ? doc.settings[key] : []
    state.refSettings = out
  } catch {
    state.refSettings = { world: [], faction: [], place: [], item: [] }
  }
  return state.refSettings
}

/**
 * 弹出选择窗。
 * @param {'characters'|'settings'} kind
 * @param {string} current 那一格现在的文本
 * @returns {Promise<string|null>} 选完的新文本；取消 = null
 */
async function openRefPicker(kind, current = '') {
  if (!state.projectId) return null
  const isChar = kind === 'characters'
  // 角色跟着短剧共用一份 project.characters —— 打开前先刷一次，别拿旧列表挑
  if (isChar) {
    try { state.project = unwrap(await api.readProject(state.projectId)) } catch { /* 刷不到就用现有的 */ }
  }
  const groups = isChar ? null : await ensureRefSettings(true)
  const items = isChar
    ? (state.project?.characters || []).map((c) => ({
      id: String(c.id || ''),
      title: String(c.name || c.id || '（无名）'),
      meta: [c.role, c.formLabel, c.identity].map((x) => String(x || '').replace(/\s+/g, ' ').trim()).filter(Boolean).join(' · '),
      body: String(c.body || c.identity || ''),
    }))
    : Object.entries(groups || {}).flatMap(([g, list]) => (Array.isArray(list) ? list : []).map((e) => ({
      id: String(e.id || ''),
      title: String(e.title || e.id || '（无题）'),
      meta: `${(SETTING_GROUP_ORDER.find(([k]) => k === g) || [g, g])[1]}｜${String(e.body || '').replace(/\s+/g, ' ').slice(0, 60)}`,
      group: g,
      body: String(e.body || ''),
    })))

  const picked = new Set()
  const keys = refKeysOf(current)
  for (const it of items) {
    if (keys.has(it.id) || keys.has(String(it.id).toLowerCase()) || keys.has(it.title) || keys.has(String(it.title).toLowerCase())) picked.add(it.id)
  }

  return new Promise((resolve) => {
    const mask = el('div', 'modal show bp-picker-mask')
    const box = el('div', 'modal-box wide bp-picker')
    box.setAttribute('role', 'dialog')
    box.setAttribute('aria-modal', 'true')
    const title = el('div', 'bp-picker-title', isChar ? '选择本章出场角色' : '选择本章设定（地点 · 势力 · 世界观 · 物品）')
    const sub = el('div', 'bp-picker-sub', isChar
      ? '挑中的角色卡会在写这一章正文时自动带给模型（身份、说话方式、关系、台词都在卡上）。'
      : '挑中的设定条目会在写这一章正文时自动带给模型（规矩、来历、位置照条目走）。')
    const search = el('input', 'bp-picker-search')
    search.type = 'search'
    search.placeholder = isChar ? '搜角色名 / 身份…' : '搜设定名 / 内容…'
    const chips = el('div', 'bp-picker-chips')
    const list = el('div', 'bp-picker-list')
    const count = el('span', 'bp-picker-count')
    const cancel = el('button', 'btn ghost', '取消')
    const ok = el('button', 'btn primary accent-fill', '确定')
    const foot = el('div', 'bp-picker-foot')
    foot.append(count, ok)
    box.append(title, sub, search, chips, list, foot)
    mask.appendChild(box)
    document.body.appendChild(mask)

    let groupFilter = ''
    let word = ''

    const paintChips = () => {
      if (isChar) return
      chips.innerHTML = ''
      const mk = (key, label) => {
        const b = el('button', `bp-picker-chip${groupFilter === key ? ' on' : ''}`, label)
        b.type = 'button'
        b.onclick = () => { groupFilter = key; paintChips(); paintList() }
        chips.appendChild(b)
      }
      mk('', '全部')
      for (const [key, label] of SETTING_GROUP_ORDER) {
        const n = (groups?.[key] || []).length
        if (n) mk(key, `${label} ${n}`)
      }
    }

    const paintList = () => {
      list.innerHTML = ''
      const w = word.trim().toLowerCase()
      const rows = items.filter((it) => {
        if (groupFilter && it.group !== groupFilter) return false
        if (!w) return true
        return `${it.title} ${it.meta} ${it.body}`.toLowerCase().includes(w)
      })
      if (!rows.length) {
        list.appendChild(el('div', 'bp-picker-empty', items.length
          ? '没有对得上的，换个词试试。'
          : (isChar ? '这本书还没有角色卡。先去「角色」建卡，或让 Agent 用 write_character 建。' : '这本书还没有设定条目。先去「大纲 · 设定」加一条，或让 Agent 用 write_doc_entry 写。')))
      }
      for (const it of rows) {
        const on = picked.has(it.id)
        const row = el('label', `bp-picker-row${on ? ' on' : ''}`)
        const cb = el('input')
        cb.type = 'checkbox'
        cb.checked = on
        cb.onchange = () => {
          if (cb.checked) picked.add(it.id)
          else picked.delete(it.id)
          row.classList.toggle('on', cb.checked)
          paintCount()
        }
        row.append(cb, el('span', 'bp-picker-name', it.title), el('span', 'bp-picker-meta', it.meta || ''))
        row.onclick = (e) => { if (e.target !== cb) e.preventDefault() }
        list.appendChild(row)
      }
      paintCount()
    }

    const paintCount = () => {
      count.textContent = `已选 ${picked.size} 项`
    }

    const close = (val) => {
      mask.remove()
      document.removeEventListener('keydown', onKey, true)
      resolve(val)
    }
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(null); return }
      if (e.key === 'Enter' && document.activeElement === search) { e.preventDefault(); paintList() }
    }
    document.addEventListener('keydown', onKey, true)

    search.oninput = () => { word = search.value; paintList() }
    cancel.onclick = () => close(null)
    ok.onclick = () => {
      const chosen = items.filter((it) => picked.has(it.id)).map(refLineOf).filter(Boolean)
      close(chosen.join('\n'))
    }
    mask.onclick = (e) => { if (e.target === mask) close(null) }

    paintChips()
    paintList()
    search.focus()
  })
}

function blueprintBlock(entry) {
  const box = el('div', 'bp-box')
  const head = el('div', 'bp-head')
  head.appendChild(el('div', 'bp-title', '本章蓝图'))
  const tip = el('button', 'bp-tip', '这十格是什么？')
  tip.onclick = () =>
    askConfirm({
      title: '本章蓝图',
      body: '写这一章之前先填的施工单，不是正文缩写。它回答十件事（含「本章出场角色」「本章设定」两格挂卡）：这一章起什么作用、要达到什么目的、发生哪几件关键事、谁在场、关系怎么变、结尾留什么钩子、章末主角处在什么状态、这一章要回收哪几条伏笔。\n\nAgent 写正文时按这八格来，写完照着核；「要回收的伏笔」会自动长到线索板上。',
      okText: '知道了',
      cancelText: '关闭',
    })
  head.appendChild(tip)
  box.appendChild(head)
  box.appendChild(
    el(
      'div',
      'hint-sm',
      '写这一章前的施工单。不是正文缩写，是给模型的约束 —— 只填你想管的，空着的它自己决定。',
    ),
  )

  const body = el('div', 'bp-fields')
  box.appendChild(body)

  const foot = el('div', 'bp-foot')
  const draft = el('button', 'btn ghost mini', '让 Agent 起草这一章蓝图')
  draft.onclick = () => {
    const name = entry.title || '这一章'
    askAgentWith(
      `帮我把「${name}」的本章蓝图填出来。按十格写：作用、目的、关键事件、出场人物、本章出场角色（castRefs，一行一条「角色id｜名字」）、本章设定（settingRefs，一行一条「设定id｜标题」）、关系变化、结尾钩子、章末状态、要回收的伏笔。` +
        `参考这本书的卷纲和已经写过的章节，出场角色与用到的设定从书里已有的卡里挑，别替我把正文写出来 —— 只给施工单。`,
    )
  }
  foot.appendChild(draft)
  const state1 = el('span', 'hint-sm bp-state')
  foot.appendChild(state1)
  box.appendChild(foot)

  // 八格按「章节 id」存（C23…），而章纲条目自己的 id 是 CH 开头的文档 id。
  // 早先直接拿 entry.id 去查，永远查不到 —— 界面全空、Agent 却说有蓝图（用户 m39622）。
  const bpKey = chapterIdOfEntry(entry) || String(entry.id)
  // 字段异步铺：先出骨架再填内容，免得章纲这一条点开后空白几百毫秒。
  ;(async () => {
    const fields = await blueprintFields()
    // 每次都重读：Agent 刚写完蓝图时本地缓存还是旧的，界面会显示空白（用户 m39622）。
    const all = await ensureBlueprints(true)
    if (state.projectId) await ensureRefSettings() // 挂卡芯片要认得「这条对得上哪张卡」
    const bp = all[bpKey] || all[String(entry.id)] || {}
    body.innerHTML = ''
    for (const f of fields) {
      const row = el('div', `bp-field${f.single ? ' single' : ''}`)
      const lab = el('label', 'bp-label', f.label)
      if (f.picker) {
        // 2026-12-24：这两格改成「芯片」展示（跟对话框引用芯片一个气质），
        // 每块后带 ×，点一下就删这一条；「选择」继续往里加。
        const head = el('div', 'bp-label-row')
        head.appendChild(lab)
        const pick = el('button', 'bp-pick-btn', '选择')
        pick.type = 'button'
        pick.title = f.picker === 'characters' ? '从角色卡里挑本章出场的角色' : '从设定条目里挑本章要用到的设定'
        head.appendChild(pick)
        row.appendChild(head)
        const chipsBox = el('div', 'bp-ref-chips')
        const hint = el('div', 'bp-pick-hint')
        row.append(chipsBox, hint)
        let lines = String(bp[f.key] || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
        const pool = f.picker === 'characters'
          ? new Set((state.project?.characters || []).flatMap((c) => [String(c.id || '').toLowerCase(), String(c.name || '').toLowerCase()]))
          : new Set(Object.values(state.refSettings || {}).flat().map((e) => [String(e.id || '').toLowerCase(), String(e.title || '').toLowerCase()]).flat())
        const paintChips = () => {
          chipsBox.innerHTML = ''
          if (!lines.length) {
            chipsBox.appendChild(el('span', 'hint-sm', f.picker === 'characters' ? '（点「选择」挂角色卡）' : '（点「选择」挂设定条目）'))
          }
          for (const line of lines) {
            const m = line.match(/^([A-Za-z0-9_-]{2,40})\s*[｜|]\s*(.+)$/)
            const name = m ? m[2] : line
            const id = (m ? m[1] : line.replace(/[（(][^）)]*[)）]$/, '')).toLowerCase()
            const known = !id || pool.has(id) || pool.has(String(name).toLowerCase())
            const chip = el('span', `bp-ref-chip${known ? '' : ' bad'}`)
            chip.innerHTML = ICONS[f.picker === 'characters' ? 'character' : 'settings'] || ICONS.file
            chip.appendChild(el('span', 'bp-ref-name', name))
            chip.dataset.tip = known ? name : `${name}（书里还没有这张卡，写正文时带不出去）`
            const x = el('button', 'bp-ref-x', '×')
            x.type = 'button'
            x.title = `删掉「${name}」`
            x.onclick = () => {
              lines = lines.filter((y) => y !== line)
              queueBpSave(bpKey, f.key, lines.join('\n'))
              paintChips()
              paintPickerHint(f, lines, hint)
            }
            chip.appendChild(x)
            chipsBox.appendChild(chip)
          }
        }
        pick.onclick = async () => {
          const next = await openRefPicker(f.picker, lines.join('\n'))
          if (next === null) return
          const merged = [...lines]
          for (const l of String(next).split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) {
            if (!merged.includes(l)) merged.push(l)
          }
          lines = merged
          queueBpSave(bpKey, f.key, lines.join('\n'))
          paintChips()
          paintPickerHint(f, lines, hint)
        }
        paintChips()
        paintPickerHint(f, lines, hint)
      } else {
        row.appendChild(lab)
        const ta = el('textarea', 'bp-input')
        ta.value = bp[f.key] || ''
        ta.placeholder = f.ph || ''
        ta.rows = f.single ? 1 : 5
        ta.oninput = () => queueBpSave(bpKey, f.key, ta.value)
        row.appendChild(ta)
      }
      body.appendChild(row)
    }
    // 钩子空着要说一句：八格里只有它会影响「人翻不翻下一章」
    if (!String(bp.hook || '').trim()) state1.textContent = '结尾钩子还空着'
    else state1.textContent = ''
  })().catch((e) => toast(e.message, 'error'))

  return box
}

// ================================================================== 线索板
//
// 一条「线」＝一个伏笔。板子回答的问题永远只有一个：**这一章该回收哪几条**。
// 状态是按「当前写到第几章」现算的，不存进文件 —— 存进去就会过期，
// 而过期的线索板比没有更糟（人会照着它写）。
//
// 三条来源：蓝图里「要回收的伏笔」（同步进板子）、正文里选一句「埋成伏笔」、
// 手写。这里先做前两条 + 手动加。

/** 当前正在写的是第几章（1 起）。没在写正文时按「已写完的章数」算。 */
function currentOrdinal() {
  const i = state.chapters.findIndex((c) => c.id === state.chapterId)
  if (i >= 0) return i + 1
  return state.chapters.length || 1
}

// ---- 选中一句 → 记进线索板
//
// 伏笔是「写到一半才反应过来」的东西：那一刻人正在正文里，手停在一句话上。
// 让他切到线索页、新建一条、再把这句话抄过去，等于要求他把刚想到的忘掉一次。
//
// 12-03 之前这是一个自己浮在选区旁边的 .quote-bar；后来正文浮条（扩/删/润/按标记改）
// 也挂在同一个动作上，同一句话会同时冒出两个浮层，左上角还会叠成一块。
// 现在合并成一个：入口是浮条里的「记伏笔」，这里只留动作本身。
const plantThread = async (quote) => {
  const q = String(quote || '').replace(/\s+/g, ' ').trim().slice(0, 80)
  if (!q) return
  const cur = currentOrdinal()
  try {
    unwrap(
      await api.threadsAdd(state.projectId, {
        name: q.length > 24 ? `${q.slice(0, 24)}…` : q,
        note: `第 ${cur} 章正文里的一句话：${q}`,
        planted: cur,
        // 默认三章内回收：埋下去的东西总得有人记着去收，具体第几章可以在板子上改。
        due: cur + 3,
      }),
    )
    if (state.th) state.th = null // 板子数据脏了，下次进线索页重新读
    toast(`已记到线索板：三章内回收（想改到期就进线索页）`)
  } catch (e) {
    toast(e.message, 'error')
  }
}

async function loadThreads(force = false) {
  if (!state.projectId) throw new Error('还没选书')
  state.thCur = currentOrdinal()
  const r = unwrap(await api.threadsList(state.projectId, state.thCur))
  state.th = r || { items: [], counts: {}, cur: state.thCur }
  if (!state.thPick && state.th.items.length) state.thPick = state.th.items[0].id
  paintThreadsNav()
  paintThreadPane()
}

function paintThreadsNav() {
  const box = $('#th-list')
  const cnt = $('#th-count')
  if (!box) return
  const items = state.th?.items || []
  if (cnt) cnt.textContent = `${items.length} 条线索`
  // 四个图标按钮（用户 m35663）。删除走一条一条的 threads:remove：
  // 主进程没有批量接口，而线索一般就几十条，串行足够。
  bulk2Bar('threads', '#th-bulk', items.map((x) => x.id), async (ids) => {
    for (const id of ids) unwrap(await api.threadsRemove(state.projectId, id))
    state.th = null
    await loadThreads(true)
  })
  box.innerHTML = ''
  if (!items.length) {
    const hint = el('div', 'hint-sm')
    hint.style.padding = '10px 8px'
    hint.textContent = '还没有线索。点「＋」加一条，或者填了章纲里的蓝图后点下面的「从蓝图同步」。'
    box.appendChild(hint)
    return
  }
  for (const it of items) {
    const bt = bulk2.threads
    const picked = bt.on && bt.sel.has(it.id)
    const row = el('button', `sub-row thread-row${state.thPick === it.id ? ' on' : ''}${it.state === 'closed' ? ' closed' : ''}${picked ? ' picked' : ''}`)
    row.type = 'button'
    if (bt.on) row.appendChild(el('span', 'bulk-check' + (picked ? ' on' : '')))
    row.appendChild(el('span', 'sub-row-name th-name', it.name || '（未命名）'))
    row.appendChild(el('span', `th-state ${it.state}`, it.stateLabel || ''))
    row.onclick = () => {
      if (bt.on) {
        if (bt.sel.has(it.id)) bt.sel.delete(it.id)
        else bt.sel.add(it.id)
        paintThreadsNav()
        return
      }
      state.thPick = it.id
      paintThreadsNav()
      paintThreadPane()
    }
    box.appendChild(row)
  }
}

function paintThreadPane() {
  const box = $('#th-body')
  if (!box) return
  box.innerHTML = ''
  const items = state.th?.items || []
  const it = items.find((x) => x.id === state.thPick)
  const stat = $('#th-stat')
  if (stat) {
    const c = state.th?.counts || {}
    const bits = []
    if (c.due) bits.push(`${c.due} 条本章到期`)
    if (c.overdue) bits.push(`${c.overdue} 条逾期`)
    if (c.sleeping) bits.push(`${c.sleeping} 条休眠`)
    stat.textContent = bits.length ? bits.join(' · ') : `按第 ${state.thCur} 章算`
  }
  if (!it) {
    const emptyHead = el('div', 'pane-head-row')
    emptyHead.appendChild(el('div', 'pane-head-left'))
    const emptyActs = el('div', 'pane-actions')
    emptyActs.appendChild(saveNowButton())
    emptyHead.appendChild(emptyActs)
    box.appendChild(emptyHead)
    const e = el('div', 'empty-hint')
    e.innerHTML =
      '<b>左边选一条线。</b><br><br>板子上每条线记三件事：在哪一章埋的、打算在哪一章收、收没收。<br><br>' +
      '状态是按「你现在写到第几章」现算的：<b>本章到期</b>（due 等于当前章）、<b>逾期</b>（过了两三章还没收）、<b>休眠</b>（拖太久，多半是想放掉）、<b>已收</b>。'
    box.appendChild(e)
    return
  }

  const head = el('div', 'th-head')
  head.appendChild(el('h2', '', it.name || '（未命名）'))
  head.appendChild(el('span', 'th-where', `第 ${it.planted} 章埋${it.due ? ` · 打算第 ${it.due} 章收` : ''}`))
  head.appendChild(saveNowButton())
  box.appendChild(head)

  const grid = el('div', 'field-grid')
  const mk = (label, key, type, ph) => {
    const wrap = el('div', 'field')
    wrap.appendChild(el('label', 'field-label', label))
    const inp = el('input', 'field-input')
    inp.value = it[key] == null ? '' : String(it[key])
    inp.placeholder = ph || ''
    if (type === 'number') inp.inputMode = 'numeric'
    inp.onchange = async () => {
      const patch = {}
      patch[key] = type === 'number' ? Number(inp.value) || null : inp.value
      try {
        unwrap(await api.threadsPatch(state.projectId, it.id, patch))
        await loadThreads(true)
      } catch (e) {
        toast(e.message, 'error')
      }
    }
    wrap.appendChild(inp)
    grid.appendChild(wrap)
  }
  mk('这条线叫什么', 'name', 'text', '一句话能认出来就行')
  mk('埋在第几章', 'planted', 'number')
  mk('打算第几章收（留空＝还没定）', 'due', 'number')

  const noteWrap = el('div', 'field bp-wide')
  noteWrap.appendChild(el('label', 'field-label', '备注'))
  const note = el('textarea', 'field-area')
  note.value = it.note || ''
  note.placeholder = '埋的时候是什么样子、要怎么收。'
  note.oninput = () => {
    clearTimeout(noteWrap._t)
    const run = async () => {
      const pid = state.projectId
      if (!pid) return
      try {
        unwrap(await api.threadsPatch(pid, it.id, { note: note.value }))
      } catch (e) {
        toast(e.message, 'error')
      }
    }
    noteWrap._t = setTimeout(run, 700)
    trackDebounce('note:' + it.id, noteWrap._t, run)
  }
  noteWrap.appendChild(note)
  grid.appendChild(noteWrap)
  box.appendChild(grid)

  const foot = el('div', 'tpl-actions')
  const done = el('button', 'btn mini', it.done ? '取消「已收」' : '标记为已收')
  done.onclick = async () => {
    try {
      unwrap(await api.threadsPatch(state.projectId, it.id, { done: !it.done }))
      await loadThreads(true)
      toast(it.done ? '已改回未收' : '收掉了')
    } catch (e) {
      toast(e.message, 'error')
    }
  }
  const del = el('button', 'btn ghost mini', '删掉这条线')
  del.onclick = async () => {
    const ok = await askConfirm({
      title: `删掉「${it.name || '这条线'}」？`,
      body: '正文不受影响，只是板子上不再提醒你。',
      okText: '删掉',
      danger: true,
    })
    if (!ok) return
    try {
      unwrap(await api.threadsRemove(state.projectId, it.id))
      state.thPick = ''
      await loadThreads(true)
      toast('删掉了')
    } catch (e) {
      toast(e.message, 'error')
    }
  }
  foot.appendChild(done)
  foot.appendChild(del)
  box.appendChild(foot)
}

async function addThreadManually() {
  if (!state.projectId) return toast('先选一本书', 'error')
  try {
    const r = unwrap(
      await api.threadsAdd(state.projectId, { name: '新线索', planted: currentOrdinal() }),
    )
    state.thPick = r?.id || ''
    await loadThreads(true)
    setTimeout(() => document.querySelector('#th-body .field-input')?.focus(), 40)
  } catch (e) {
    toast(e.message, 'error')
  }
}

async function syncThreadsFromBlueprint() {
  if (!state.projectId) return toast('先选一本书', 'error')
  try {
    const r = unwrap(await api.threadsSync(state.projectId))
    await loadThreads(true)
    const n = Number(r?.added) || 0
    toast(n ? `从蓝图加了 ${n} 条` : '蓝图里没有新的伏笔')
  } catch (e) {
    toast(e.message, 'error')
  }
}

// ================================================================== 资料库
//
// 「设定」是我规定这个世界是什么；「资料库」是外面的人怎么说过。
// 所以这里的东西一律带出处（来源文件名），引用时才敢写进正文。
//
// 本轮是「读 + 攒 + 搜」，不做向量检索也不做自动切片 —— 一本书的资料
// 通常几十万字以内，先把 目录 + 全文 + 关键词搜 做扎实，比接一个
// 需要另装数据库的向量库更容易用起来。

async function loadLibrary(force = false) {
  if (!state.projectId) throw new Error('还没选书')
  if (state.lib && !force) {
    paintLibNav()
    paintLibPane()
    return
  }
  const r = unwrap(await api.libraryList(state.projectId))
  state.lib = r || { docs: [], chars: 0 }
  if (!state.libPick && state.lib.docs.length) state.libPick = state.lib.docs[0].id
  paintLibNav()
  paintLibPane()
}

function paintLibNav() {
  const box = $('#lib-list')
  if (!box) return
  const docs = state.lib?.docs || []
  const cnt = $('#lib-count')
  if (cnt) cnt.textContent = `${docs.length} 份资料`
  // 四个图标按钮（用户 m35663）。
  bulk2Bar('lib', '#lib-bulk', docs.map((d) => d.id), async (ids) => {
    for (const id of ids) unwrap(await api.libraryRemove(state.projectId, id))
    state.lib = null
    await loadLibrary(true)
  })
  box.innerHTML = ''
  if (!docs.length) {
    const hint = el('div', 'hint-sm')
    hint.style.padding = '10px 8px'
    hint.textContent = '还没有资料。点「导入文件」把 md / txt 拿进来，或者点「＋」直接贴一段。'
    box.appendChild(hint)
    return
  }
  for (const d of docs) {
    const bl = bulk2.lib
    const picked = bl.on && bl.sel.has(d.id)
    const row = el('button', `sub-row doc-row${state.libPick === d.id ? ' on' : ''}${picked ? ' picked' : ''}`)
    row.type = 'button'
    if (bl.on) row.appendChild(el('span', 'bulk-check' + (picked ? ' on' : '')))
    row.appendChild(el('span', 'sub-row-name', d.title || '（未命名）'))
    row.appendChild(el('span', 'sub-row-meta', d.chars ? `${d.chars} 字` : '—'))
    row.onclick = () => {
      if (bl.on) {
        if (bl.sel.has(d.id)) bl.sel.delete(d.id)
        else bl.sel.add(d.id)
        paintLibNav()
        return
      }
      state.libPick = d.id
      paintLibNav()
      paintLibPane()
    }
    box.appendChild(row)
  }
}

async function paintLibPane() {
  const box = $('#lib-body')
  if (!box) return
  box.innerHTML = ''

  // 搜索条常驻：查资料是这一屏最主要的动作。
  const bar = el('div', 'tpl-bar')
  const q = el('input', 'tpl-pick')
  q.id = 'lib-q'
  q.placeholder = '在这本书的资料里搜一句话（回车）'
  const go = el('button', 'btn mini', '搜')
  // 检索怎么走：关键词（字面、秒回、不花钱）／语义（同义不同词也能搜到，要先建索引）／混合
  const mode = el('select', 'lib-mode')
  mode.title = '关键词只认字面；语义要先在设置→检索模型里配好并建索引；混合把两路排名合起来'
  for (const [v, t] of [
    ['keyword', '关键词'],
    ['semantic', '语义'],
    ['hybrid', '混合'],
  ]) {
    const o = el('option', '', t)
    o.value = v
    mode.appendChild(o)
  }
  mode.value = state.libMode || 'keyword'
  mode.onchange = () => {
    state.libMode = mode.value
  }
  const judge = el('button', 'btn ghost mini', '判一次')
  judge.title = '先用关键词初筛，再让模型读原文看哪段真的在讲你问的事（慢几秒，花一次调用）'
  bar.appendChild(q)
  bar.appendChild(mode)
  bar.appendChild(go)
  bar.appendChild(judge)
  bar.appendChild(saveNowButton())
  box.appendChild(bar)
  const hits = el('div', 'lib-hits')
  box.appendChild(hits)
  const run = async () => {
    const text = q.value.trim()
    if (!text) {
      hits.innerHTML = ''
      return
    }
    try {
      const raw = unwrap(await api.librarySearch(state.projectId, text, 20, state.libMode || 'keyword'))
      // 混合模式回的是 { items, semOk, warning }（语义挂掉也要把关键词结果给出来）；
      // 关键词/语义两种模式回的是纯数组，统一成数组再画。
      const r = Array.isArray(raw) ? raw : raw?.items || []
      const degraded = !Array.isArray(raw) ? String(raw?.warning || '') : ''
      hits.innerHTML = ''
      // 降级必须写在脸上：否则你会以为自己搜过语义
      if (degraded) {
        hits.appendChild(el('div', 'hint-sm lib-degraded', '这次只走了关键词：' + degraded))
      }
      if (!r?.length) {
        const why =
          state.libMode === 'semantic' || state.libMode === 'hybrid'
            ? '没搜到。语义这条路要先在「设置 → 检索模型」里配 key 并建索引；没建索引时它一段都没有。'
            : '没搜到。'
        hits.appendChild(el('div', 'hint-sm', why))
        return
      }
      for (const h of r) {
        const row = el('button', 'sub-row doc-row')
        row.type = 'button'
        row.appendChild(el('span', 'sub-row-name', h.title))
        // 关键词给「命中几处」，语义给「像不像」的百分比 —— 两个数不是一回事，标签要分开
        const meta = h.semantic
          ? `语义 ${Math.round((Number(h.score) || 0) * 100)}%`
          : h.why === 'kw+sem'
            ? `${h.hits} 处 · 两路都中`
            : `${h.hits} 处`
        row.appendChild(el('span', 'sub-row-meta', meta))
        const sn = el('div', 'hint-sm lib-snippet', h.snippet)
        row.onclick = () => {
          state.libPick = h.docId || h.id
          paintLibNav()
          paintLibPane()
        }
        hits.appendChild(row)
        hits.appendChild(sn)
      }
    } catch (e) {
      toast(e.message, 'error')
    }
  }
  q.onkeydown = (e) => {
    if (e.key === 'Enter') run()
  }
  go.onclick = run

  /**
   * 「判一次」的结果。和关键词结果长得很像，但两处不同：
   * 名字后面带段号（同一份资料里哪一段对上了），右边是模型的分，不是命中次数。
   */
  const renderJudge = (items, meta) => {
    hits.innerHTML = ''
    const total = Number(meta?.total) || items.length
    const judged = Number(meta?.judged) || items.length
    hits.appendChild(
      el(
        'div',
        'hint-sm',
        `模型读了 ${judged} 段${total > judged ? `（初筛共 ${total}，只送了前 ${judged}）` : ''}，认为相关 ${items.length} 段`,
      ),
    )
    if (!items.length) {
      hits.appendChild(el('div', 'hint-sm', '模型说这些都不太相关。换个说法再搜一次，或者把资料范围放宽。'))
      return
    }
    for (const it of items) {
      const row = el('button', 'sub-row doc-row')
      row.type = 'button'
      row.appendChild(el('span', 'sub-row-name', `${it.title || '（未命名）'} · ${it.where || ''}`))
      row.appendChild(el('span', 'sub-row-meta', `模型 ${it.judgeScore}/3`))
      if (it.why) hits.appendChild(el('div', 'hint-sm lib-why', `为什么：${it.why}`))
      const sn = el('div', 'hint-sm lib-snippet', it.snippet)
      row.onclick = () => {
        state.libPick = it.docId
        paintLibNav()
        paintLibPane()
      }
      hits.appendChild(row)
      hits.appendChild(sn)
    }
  }

  const runJudge = async () => {
    const text = q.value.trim()
    if (!text) {
      toast('先输入要搜的东西')
      return
    }
    const label = judge.textContent
    judge.disabled = true
    judge.textContent = '判着…'
    hits.innerHTML = ''
    hits.appendChild(el('div', 'hint-sm', '先关键词初筛，再让模型读原文…（几秒）'))
    try {
      const r = unwrap(await api.libraryRerank(state.projectId, text, { limit: 30 }))
      renderJudge(r?.items || [], r)
      if (r?.warning) toast(r.warning, 'error')
    } catch (e) {
      hits.innerHTML = ''
      toast(e.message, 'error')
    } finally {
      judge.disabled = false
      judge.textContent = label
    }
  }
  judge.onclick = runJudge

  if (!state.libPick) {
    const e = el('div', 'empty-hint')
    e.innerHTML =
      '<b>资料库是「攒」出来的，不是生成的。</b><br><br>把查到的背景、别人写过的同类桥段、你自己的旧稿都丢进来，写的时候在上面搜。<br><br>它和「设定」的区别：<b>设定</b>是你规定这个世界是什么，<b>资料</b>是外面的人怎么说过 —— 引用的时候要能说出出处。'
    box.appendChild(e)
    return
  }

  try {
    const doc = unwrap(await api.libraryRead(state.projectId, state.libPick))
    const head = el('div', 'th-head')
    head.appendChild(el('h2', '', doc.title || '（未命名）'))
    head.appendChild(el('span', 'th-where', doc.source ? `来自 ${doc.source}` : '手动粘贴'))
    box.appendChild(head)

    const del = el('button', 'btn ghost mini', '删掉这份资料')
    del.style.marginTop = '10px'
    del.onclick = async () => {
      const ok = await askConfirm({
        title: `删掉「${doc.title}」？`,
        body: '正文不受影响。',
        okText: '删掉',
        danger: true,
      })
      if (!ok) return
      try {
        unwrap(await api.libraryRemove(state.projectId, doc.id))
        state.libPick = ''
        await loadLibrary(true)
        toast('删掉了')
      } catch (e) {
        toast(e.message, 'error')
      }
    }
    box.appendChild(del)

    const pre = el('div', 'lib-text', doc.text || '')
    box.appendChild(pre)
  } catch (e) {
    box.appendChild(el('div', 'empty-hint', e.message || '读不出来'))
  }
}

async function importLibraryFile() {
  if (!state.projectId) return toast('先选一本书', 'error')
  try {
    const r = unwrap(await api.libraryImport(state.projectId))
    if (r?.added?.length) {
      await loadLibrary(true)
      toast(`导入了 ${r.added.length} 份`)
    }
    for (const s of r?.skipped || []) toast(`${s.file}：${s.reason}`, 'error')
  } catch (e) {
    toast(e.message, 'error')
  }
}

async function addLibraryText() {
  if (!state.projectId) return toast('先选一本书', 'error')
  const text = await askLongText({
    title: '贴一段资料',
    hint: '标题留空就取第一行。全文会原样存进这本书的 资料库/ 目录。',
    okText: '存进来',
  })
  if (text == null) return
  const body = String(text || '').trim()
  if (!body) return
  try {
    const r = unwrap(await api.libraryAdd(state.projectId, { text: body }))
    state.libPick = r?.id || ''
    await loadLibrary(true)
    toast('存进来了')
  } catch (e) {
    toast(e.message, 'error')
  }
}

function paintDetailPane() {
  const box = $('#detail-body')
  if (!box || !state.doc) return
  box.innerHTML = ''
  const d = state.doc.detail

  const headRow = el('div', 'pane-head-row')
  const headLeft = el('div', 'pane-head-left')
  headLeft.appendChild(el('div', 'pane-title', d.title || state.project?.title || '这本书'))
  headLeft.appendChild(
    el('div', 'pane-sub', '这些是写给自己的备忘，Agent 会读到。改哪一格就存哪一格，不用点保存。'),
  )
  const acts = el('div', 'pane-actions')

  // 保存：把还在防抖里的改动立刻写掉（详情 / 文风 / 蓝图一起）。
  const saveBtn = el('button', 'btn ghost mini', '保存')
  saveBtn.type = 'button'
  saveBtn.onclick = async () => {
    saveBtn.disabled = true
    try {
      await flushAll()
      paintSaveState('saved', '已保存')
      toast('已保存')
    } catch (e) {
      paintSaveState('bad', '保存失败')
      toast(e.message, 'error')
    } finally {
      saveBtn.disabled = false
    }
  }

  // 恢复默认：清空手填的详情（书名保留，文风档案不动）。不可撤销，先问一句。
  const resetBtn = el('button', 'btn ghost mini', '恢复默认')
  resetBtn.type = 'button'
  resetBtn.onclick = async () => {
    const ok = await askConfirm({
      title: '把「本书详细」恢复成默认？',
      body: '题材、风格、目标读者、人称、叙事视角、基调、副题、简介、卖点、备注这些手填的内容会清空。\n书名保留，文风档案不动。清空后没法撤销。',
      okText: '清空',
      danger: true,
    })
    if (!ok) return
    try {
      const keepTitle = state.doc?.detail?.title || ''
      state.doc.detail = keepTitle ? { title: keepTitle } : {}
      const saved = unwrap(await api.novelDocWrite(state.projectId, state.doc))
      state.doc = saved
      paintDetailPane()
      paintSaveState('saved', '已恢复默认')
      toast('已恢复默认')
    } catch (e) {
      toast(e.message, 'error')
    }
  }

  acts.appendChild(resetBtn)
  acts.appendChild(saveBtn)
  headRow.appendChild(headLeft)
  headRow.appendChild(acts)
  box.appendChild(headRow)

  const grid = el('div', 'field-grid')
  for (const f of docSchemaCache?.detail || []) {
    const wrap = el('div', 'field')
    wrap.appendChild(el('label', 'field-label', f.label))
    // 分段控件优先：给人两个选项比给他一个能打错的输入框好。
    // 字段可能是 seg（显式分段）或 combo（novel-doc 的「常用项」标记，人称用它表示
    // 只有两个互斥选项）；两种都画成分段按钮。
    const segOpts = Array.isArray(f.seg) && f.seg.length
      ? f.seg
      : (f.combo && Array.isArray(f.opts) && f.opts.length ? f.opts : null)
    if (segOpts) {
      // 存的是按钮上的中文（「第三人称」/「第一人称」），docDigest 直接拿去拼句子。
      const seg = el('div', 'nm-seg')
      const cur = String(d[f.key] || '')
      // 老书这里可能是「第三人称限知」这类长文本 —— 只按关键字给初始选中态，
      // 不动原文（作者没点按钮之前，他写的东西一个字都不该被覆盖）。
      // 完全没填过时默认高亮第一项（中文长篇默认第三人称），但**不落盘** ——
      // 画一次界面就偷偷改用户数据，下次他会以为自己选过。
      const guess = /第一/.test(cur) ? segOpts.find((o) => /第一/.test(o)) || segOpts[0] : segOpts.find((o) => /第三/.test(o)) || segOpts[0]
      for (const opt of segOpts) {
        const b = el('button', '')
        b.type = 'button'
        b.textContent = opt
        if (opt === guess) b.classList.add('on')
        b.onclick = () => {
          d[f.key] = opt
          for (const sib of seg.children) sib.classList.toggle('on', sib === b)
          queueDocSave()
        }
        seg.appendChild(b)
      }
      wrap.appendChild(seg)
    } else if (Array.isArray(f.opts) && f.opts.length) {
      // 题材/风格/目标读者/叙事视角/基调/人称：给常用项，也允许自己写（用户 m35089）。
      const c = comboField({
        value: d[f.key] || '',
        placeholder: f.ph || '',
        options: f.opts,
        onInput: (v) => {
          d[f.key] = v
          queueDocSave()
        },
      })
      wrap.appendChild(c.wrap)
    } else {
      const inp = el('input', 'field-input')
      inp.value = d[f.key] || ''
      inp.placeholder = f.ph || ''
      inp.oninput = () => {
        d[f.key] = inp.value
        queueDocSave()
      }
      wrap.appendChild(inp)
    }
    grid.appendChild(wrap)
  }
  box.appendChild(grid)

  // 书名单独一行放最前面（它是这本项目的 title，改它要同时改 project.title）
  const nameWrap = el('div', 'field')
  nameWrap.appendChild(el('label', 'field-label', '书名'))
  const nameInp = el('input', 'field-input')
  nameInp.value = state.project?.title || ''
  nameInp.placeholder = '这本书叫什么'
  nameInp.oninput = () => {
    // 防抖，避免每敲一个字写一次 project.json（那是整份重写的热文件）。
    // 注意别在回调里读 nameInp.value：800ms 后这个元素可能已经被下一次
    // 重画换掉了（重画时旧 input 脱离 DOM，读它还是旧值）。先把值取出来。
    const typed = nameInp.value
    clearTimeout(paintDetailPane._t)
    const run = async () => {
      const t = typed.trim()
      const pid = state.projectId
      if (!t || !pid) return
      try {
        await api.patchProject(pid, { title: t })
        // 换书之后这一笔是旧书的书名，不能再写进当前这本书的界面。
        if (pid !== state.projectId) return
        if (state.project) state.project.title = t
        paintBookHead()
        await loadBooks()
        paintProjects()
      } catch (e) {
        toast(e.message, 'error')
      }
    }
    paintDetailPane._t = setTimeout(run, 800)
    trackDebounce('title', paintDetailPane._t, run)
  }
  nameWrap.appendChild(nameInp)
  box.insertBefore(nameWrap, grid)

  for (const [key, label, ph, tall] of [
    ['synopsis', '简介', '给读者看的简介：交代局面、抛出问题、留个悬念。三五百字够了。', true],
    ['sellpoint', '卖点', '这本书凭什么让人点开：设定新在哪、爽点在哪、情绪给什么。', false],
    ['note', '备注', '写作时提醒自己的事：不能忘的设定、想试的写法、要避开的老套。', false],
  ]) {
    const wrap = el('div', 'field')
    wrap.appendChild(el('label', 'field-label', label))
    const ta = el('textarea', `field-area${tall ? ' tall' : ''}`)
    ta.value = d[key] || ''
    ta.placeholder = ph
    ta.oninput = () => {
      d[key] = ta.value
      queueDocSave()
    }
    wrap.appendChild(ta)
    box.appendChild(wrap)
  }

  // 文风档案放最后一栏：它是「写给模型的」，不是这本书的简介 —— 人看完简介才需要它。
  box.appendChild(styleSection())
}

/**
 * 详情页末尾那八格文风档案。
 *
 * 八格各自独立存、独立改，不做「整份覆盖」：抽一份不满意时人只想改其中两格，
 * 一保存就把另外六格也写回去，等于把人刚手改的那两格冲掉。
 */
function styleSection() {
  const wrap = el('div', 'bp-box style-box')
  const head = el('div', 'bp-head')
  head.appendChild(el('div', 'bp-title', '文风档案'))
  const tip = el('button', 'bp-tip', '这是什么？')
  tip.onclick = () =>
    askConfirm({
      title: '文风档案',
      body: '八句话说明这本书怎么写：节奏、句式、对话密度、描写多少、场景怎么切、情绪怎么走、结构模板、哪些写法这本书里不能出现。写正文时整份注入给模型，所以它是「这本书的腔调」，不是文学评论。可以先点「从正文抽一份」让模型读最近五章，再自己改。',
      okText: '知道了',
      cancelText: '关闭',
    })
  head.appendChild(tip)
  wrap.appendChild(head)
  const lead = el(
    'div',
    'hint-sm',
    '写正文时按这个走。留空的那一格就不提，填了的会被模型照做。',
  )
  wrap.appendChild(lead)
  const body = el('div', 'bp-fields')
  wrap.appendChild(body)
  const foot = el('div', 'bp-foot')
  const extract = el('button', 'btn ghost mini', '从正文抽一份')
  const st = el('span', 'hint-sm bp-state')
  foot.appendChild(extract)
  foot.appendChild(st)
  wrap.appendChild(foot)

  const inputs = new Map()
  const styleTimer = { t: 0, pending: {} }
  const queueStyleSave = (k, v) => {
    styleTimer.pending[k] = v
    clearTimeout(styleTimer.t)
    const run = async () => {
      const patch = styleTimer.pending
      styleTimer.pending = {}
      const pid = state.projectId
      if (!pid || !Object.keys(patch).length) return
      try {
        unwrap(await api.styleWrite(pid, patch))
        paintSaveState('saved', '已保存')
      } catch (e) {
        paintSaveState('bad', '文风没存上')
        toast(e.message, 'error')
      }
    }
    styleTimer.t = setTimeout(run, 600)
    trackDebounce('style', styleTimer.t, run)
  }
  const fill = (fields, prof) => {
    body.innerHTML = ''
    inputs.clear()
    for (const f of fields || []) {
      const row = el('div', 'bp-field')
      row.appendChild(el('label', 'bp-label', f.label))
      const c = comboField({
        value: prof?.[f.key] || '',
        placeholder: f.ph || '',
        options: f.opts || [],
        multiline: true,
        // 默认就和「节奏结构」那个框一样大（用户 m35391）：两行太扁，写长句子看不全。
        rows: 4,
        onInput: (v) => queueStyleSave(f.key, v),
      })
      c.input.classList.add('bp-input')
      row.appendChild(c.wrap)
      body.appendChild(row)
      inputs.set(f.key, c.input)
    }
  }

  extract.onclick = async () => {
    if (!state.projectId) return
    extract.disabled = true
    st.textContent = '正在读样本…'
    try {
      const r = unwrap(await api.styleExtract(state.projectId))
      fill(await styleFieldsCache(), r.fields)
      st.textContent = `按 ${r.sampled.chapters} 章 / ${r.sampled.chars} 字抽好了，不对就再抽或直接改`
      if (r.warning) toast(r.warning, 'error')
    } catch (e) {
      st.textContent = ''
      toast(e.message, 'error')
    } finally {
      extract.disabled = false
    }
  }

  ;(async () => {
    try {
      const [fields, prof] = await Promise.all([
        styleFieldsCache(),
        api.styleRead(state.projectId).then(unwrap),
      ])
      fill(fields, prof)
      const n = (fields || []).filter((f) => String(prof?.[f.key] || '').trim()).length
      st.textContent = n ? `填了 ${n}/${(fields || []).length} 格` : '还没填。可以从正文抽一份，也可以自己写。'
    } catch (e) {
      st.textContent = ''
      toast(e.message, 'error')
    }
  })()

  return wrap
}

let styleFieldsMem = null
async function styleFieldsCache() {
  if (styleFieldsMem) return styleFieldsMem
  try {
    styleFieldsMem = unwrap(await api.styleFields()) || []
  } catch {
    styleFieldsMem = []
  }
  return styleFieldsMem
}

async function loadDocView(view) {
  if (!state.projectId) {
    const box = $(
      view === 'detail' ? '#detail-body' : view === 'outline' ? '#outline-body' : '#other-body',
    )
    if (box) {
      box.innerHTML = ''
      box.appendChild(el('div', 'empty-hint', '先在左边（或主页）选一本书。'))
    }
    return
  }
  await docSchema()
  // 每次切进来都重读一次（用户 m41917：agent 在后台补了几十章章纲，切回大纲却还是旧样子
  // —— 以前这里只认缓存）。先把还没落盘的改动刷掉，再丢掉缓存重新读，顺序不能反。
  try {
    await flushAll()
  } catch {
    /* 没有待存的改动 */
  }
  state.doc = null
  await ensureDoc()
  if (view === 'detail') {
    $('#detail-nav').innerHTML = ''
    $('#detail-nav').appendChild(el('div', 'sub-group', '这本书'))
    for (const [label] of [['书名与简介'], ['大纲'], ['角色'], ['设定']]) {
      const row = el('button', 'sub-row')
      row.type = 'button'
      row.appendChild(el('span', 'sub-row-name', label))
      row.onclick = () => {
        if (label === '大纲') switchView('outline')
        else if (label === '角色') switchView('characters')
        else if (label === '设定') switchView('other')
      }
      $('#detail-nav').appendChild(row)
    }
    $('#detail-count').textContent = ''
    paintDetailPane()
  } else if (view === 'outline') {
    paintOutlineNav()
    renderDocPane()
  } else {
    paintOtherNav()
    renderDocPane()
  }
}

// ------------------------------------------------------------------ 角色
//
// 角色读的是 project.characters —— 跟短剧模式同一份数据。这里只挑写作要用的
// 字段显示（身份、性格、说话方式、目标、怕什么、弧光、关系），出图用的
// look/lookEn/outfit 不在这里改（那是短剧的活，改了会跟分镜打架）。

const ROLE_TAGS = [
  { key: 'main', name: '主要角色' },
  { key: 'sub', name: '次要角色' },
]

function roleOf(c) {
  const r = String(c.role || '').trim()
  if (/^(主|主角|main)/i.test(r)) return 'main'
  if (/^(次|配|sub)/i.test(r)) return 'sub'
  // 没写 role 的按「主要」算：一本书里没标过的通常是主角团
  return 'main'
}

// 把「主要角色 / 次要角色」两个 chip 的选中态画出来。
// 只改 class，不重建节点 —— 重建会丢焦点，而且选中前后看起来一样，
// 人就会以为这个选择器是死的。
function paintRoleChips(chips, active) {
  for (const b of chips) {
    const on = b.dataset.role === active
    b.classList.toggle('on', on)
    b.setAttribute('aria-pressed', on ? 'true' : 'false')
  }
}

function renderCharView() {
  const nav = $('#char-nav')
  const body = $('#char-body')
  if (!nav || !body) return
  nav.innerHTML = ''
  body.innerHTML = ''
  const chars = state.project?.characters || []
  // 四个图标按钮（用户 m35663）：角色跟短剧模式共用一份，删掉两边都没。
  // 放在空态判断之前：一个角色都没有时按钮也要在，否则人会以为这屏没有批量功能。
  bulk2Bar('chars', '#char-bulk', chars.map((c) => c.id), async (ids) => {
    unwrap(await api.deleteCharacters(state.projectId, ids))
    state.project = unwrap(await api.readProject(state.projectId))
    if (ids.includes(state.pick.char)) state.pick.char = ''
    renderCharView()
  })
  if (!chars.length) {
    nav.appendChild(el('div', 'sub-group', '还没有角色'))
    body.appendChild(
      el(
        'div',
        'empty-hint',
        '还没有角色。可以点左下「＋ 新角色」自己加，也可以直接跟右边的 Agent 说「按设定把主要人物列出来」。',
      ),
    )
    return
  }
  // 四个图标按钮（用户 m35663）：角色跟短剧模式共用一份，删掉两边都没。
  bulk2Bar('chars', '#char-bulk', chars.map((c) => c.id), async (ids) => {
    unwrap(await api.deleteCharacters(state.projectId, ids))
    state.project = unwrap(await api.readProject(state.projectId))
    if (ids.includes(state.pick.char)) state.pick.char = ''
    renderCharView()
  })
  for (const tag of ROLE_TAGS) {
    const list = chars.filter((c) => roleOf(c) === tag.key)
    if (!list.length) continue
    nav.appendChild(el('div', 'sub-group', tag.name))
    for (const c of list) {
      const bc = bulk2.chars
      const picked = bc.on && bc.sel.has(c.id)
      const row = el('button', `sub-row${state.pick.char === c.id ? ' on' : ''}${picked ? ' picked' : ''}`)
      row.type = 'button'
      row.dataset.id = c.id
      if (bc.on) row.appendChild(el('span', 'bulk-check' + (picked ? ' on' : '')))
      row.appendChild(el('span', 'sub-row-name', c.name || c.id))
      row.appendChild(el('span', 'sub-row-meta', c.formLabel || ''))
      row.onclick = () => {
        if (bc.on) {
          if (bc.sel.has(c.id)) bc.sel.delete(c.id)
          else bc.sel.add(c.id)
          renderCharView()
          return
        }
        state.pick.char = c.id
        renderCharView()
      }
      nav.appendChild(row)
    }
  }
  const cur = chars.find((c) => c.id === state.pick.char) || chars[0]
  state.pick.char = cur.id
  body.appendChild(charEditor(cur))
  // 关系网画布开着时，角色增删 / 改名后顺手刷新它（节点与连线跟着最新角色表走）
  if (charGraph && charGraph.isOpen && charGraph.isOpen()) charGraph.refresh()
}

function charEditor(c) {
  const box = el('div', 'cf')
  const save = () => scheduleCharSave()

  /** 一块：标题 + 控件 + 右下角字数（参考用户给的那张表单，m36617）。 */
  const field = (label, node, { counter = 0, hint = '' } = {}) => {
    const wrap = el('div', 'cf-field')
    wrap.appendChild(el('div', 'cf-label', label))
    wrap.appendChild(node)
    if (hint) wrap.appendChild(el('div', 'cf-hint', hint))
    if (counter) {
      const cnt = el('div', 'cf-count', `0 / ${counter}`)
      const sync = () => {
        cnt.textContent = `${String(node.value || '').length} / ${counter}`
      }
      node.addEventListener('input', sync)
      sync()
      wrap.appendChild(cnt)
    }
    return wrap
  }

  /**
   * 多个小标签（别名、标签）：输入框回车/逗号加一个，点 × 删一个。
   * 值存在数组里，保存时整条写回角色。
   */
  const chips = (values, { placeholder = '', presets = [], max = 20, onChange = null } = {}) => {
    const list = (Array.isArray(values) ? values : []).map((s) => String(s || '').trim()).filter(Boolean)
    // 改完必须把数组回写给角色：只改本地 list 不落库，保存后读回来还是空的
    // （第一版就漏了这一步，界面上胶囊在、project.json 里是 []）。
    const commit = () => {
      if (typeof onChange === 'function') onChange(list.slice())
    }
    const wrap = el('div', 'cf-chips')
    const input = el('input', 'cf-chip-in')
    input.placeholder = placeholder
    const paint = () => {
      wrap.innerHTML = ''
      for (const v of list) {
        const tag = el('span', 'cf-chip')
        tag.appendChild(el('span', 'cf-chip-t', v))
        const x = el('button', 'cf-chip-x', '×')
        x.type = 'button'
        x.onclick = () => {
          const at = list.indexOf(v)
          if (at >= 0) list.splice(at, 1)
          paint()
          commit()
          save()
        }
        tag.appendChild(x)
        wrap.appendChild(tag)
      }
      wrap.appendChild(input)
      input.placeholder = list.length ? '' : placeholder
    }
    const push = (raw) => {
      for (const piece of String(raw).split(/[、,，\n]/)) {
        const v = piece.trim()
        if (!v || list.includes(v) || list.length >= max) continue
        list.push(v)
      }
      paint()
      commit()
      save()
    }
    input.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
        e.preventDefault()
        push(input.value)
        input.value = ''
      } else if (e.key === 'Backspace' && !input.value && list.length) {
        list.pop()
        paint()
        commit()
        save()
      }
    }
    input.onblur = () => {
      if (input.value.trim()) {
        push(input.value)
        input.value = ''
      }
    }
    paint()
    const out = { node: wrap, list }
    if (presets.length) {
      const quick = el('div', 'cf-presets')
      for (const p of presets) {
        const b = el('button', 'cf-preset', p)
        b.type = 'button'
        b.onclick = () => push(p)
        quick.appendChild(b)
      }
      out.extra = quick
    }
    return out
  }

  // ---- 角色名称
  const name = el('input', 'cf-input entry-title')
  name.value = c.name || ''
  name.placeholder = '角色名'
  name.maxLength = 10
  name.oninput = () => {
    c.name = name.value
    // 左栏那一行要跟着变，否则改完名字左边还写着「新角色」，
    // 看上去像没改成。只改这一行的文字，不整栏重建 —— 重建会把焦点抢走。
    const row = document.querySelector(`#char-nav .sub-row[data-id="${c.id}"] .sub-row-name`)
    if (row) row.textContent = c.name || c.id
    save()
  }
  const nameField = field('角色名称', name, { counter: 10 })
  nameField.classList.add('cf-narrow')
  box.appendChild(nameField)

  // ---- 别名
  const alias = chips(c.aliases, {
    placeholder: '输入别名后按回车，可加多个',
    onChange: (v) => {
      c.aliases = v
    },
  })
  const aliasField = field('别名', alias.node)
  aliasField.classList.add('cf-narrow')
  box.appendChild(aliasField)
  if (alias.extra) aliasField.appendChild(alias.extra)

  // ---- 主要 / 次要
  const seg = el('div', 'entry-fields')
  const roleChips = []
  for (const tag of ROLE_TAGS) {
    const b = el('button', 'entry-chip', tag.name)
    b.type = 'button'
    b.dataset.role = tag.key
    b.onclick = () => {
      c.role = tag.key === 'main' ? '主角' : '配角'
      paintRoleChips(roleChips, roleOf(c))
      save()
    }
    roleChips.push(b)
    seg.appendChild(b)
  }
  paintRoleChips(roleChips, roleOf(c))
  box.appendChild(field('角色定位', seg))

  // ---- 性别
  const gender = el('div', 'cf-radios')
  const gopts = [
    ['男', '男'],
    ['女', '女'],
    ['未知', '未知'],
  ]
  const paintGender = () => {
    for (const b of gender.children) {
      const on = (b.dataset.v || '未知') === (c.gender || '未知')
      b.classList.toggle('on', on)
      b.setAttribute('aria-pressed', on ? 'true' : 'false')
    }
  }
  for (const [v, label] of gopts) {
    const b = el('button', 'cf-radio', label)
    b.type = 'button'
    b.dataset.v = v
    b.onclick = () => {
      c.gender = v
      paintGender()
      save()
    }
    gender.appendChild(b)
  }
  paintGender()
  box.appendChild(field('性别', gender))

  // ---- 性格
  const personality = el('textarea', 'cf-area')
  personality.value = c.personality || ''
  personality.maxLength = 500
  personality.rows = 3
  personality.placeholder = '别写形容词堆砌，写他在压力下会怎么做'
  personality.oninput = () => {
    c.personality = personality.value
    save()
  }
  box.appendChild(field('性格', personality, { counter: 500 }))

  // ---- 标签
  const TAG_PRESETS = ['主角', '反派', '导师', '恋人', '亲友', '对手', '工具人']
  const tags = chips(c.tags, {
    placeholder: '选一个，或者自己打一个后回车',
    presets: TAG_PRESETS,
    onChange: (v) => {
      c.tags = v
    },
  })
  const tagField = field('标签', tags.node)
  if (tags.extra) tagField.appendChild(tags.extra)
  box.appendChild(tagField)

  // ---- 背景
  const background = el('textarea', 'cf-area')
  background.value = c.background || ''
  background.maxLength = 500
  background.rows = 4
  background.placeholder = '年龄、外貌、身高、身材、职业、与主角关系、在故事里起什么作用、缺陷'
  background.oninput = () => {
    c.background = background.value
    save()
  }
  box.appendChild(field('背景', background, { counter: 500 }))

  // ---- 人物小传
  const bio = el('textarea', 'cf-area')
  bio.value = c.bio || ''
  bio.maxLength = 6000
  bio.rows = 6
  bio.placeholder = '他从哪来、经历了什么、为什么变成现在这样'
  bio.oninput = () => {
    c.bio = bio.value
    save()
  }
  box.appendChild(field('人物小传', bio, { counter: 6000 }))

  // ---- 台词
  const quotes = el('textarea', 'cf-area')
  quotes.value = c.quotes || ''
  quotes.maxLength = 6000
  quotes.rows = 3
  quotes.placeholder = '最能代表他的一句话，可以直接抄进正文'
  quotes.oninput = () => {
    c.quotes = quotes.value
    save()
  }
  box.appendChild(field('台词', quotes, { counter: 6000 }))

  // ---- 原有的几块，保留（用户 m36619：说话方式、身份、关系要留着；
  //      想要什么 / 怕什么 / 弧光 用户 m36691 说不要了，已去掉）
  for (const [key, label, ph] of [
    ['identity', '身份', '她是谁、干什么的、在这个故事里站在哪一边'],
    ['speakingStyle', '说话方式', '口头禅、句子长短、爱不爱绕弯子'],
    ['relations', '关系', '跟谁什么关系，一行一条'],
  ]) {
    const ta = el('textarea', 'cf-area')
    ta.rows = key === 'relations' ? 4 : 3
    const cur = key === 'relations'
      ? (Array.isArray(c.relations) ? c.relations.map((r) => (typeof r === 'string' ? r : r?.name || '')).join('\n') : '')
      : c[key] || ''
    ta.value = cur
    ta.placeholder = ph
    ta.oninput = () => {
      if (key === 'relations') c.relations = ta.value.split('\n').map((s) => s.trim()).filter(Boolean)
      else c[key] = ta.value
      save()
    }
    box.appendChild(field(label, ta))
  }

  // ---- 删掉（放在最后，不跟名字抢位置）
  const del = el('button', 'btn ghost mini cf-del', '删掉这个角色')
  del.onclick = async () => {
    const ok = await askConfirm({
      title: `删掉「${c.name || '这个角色'}」？`,
      body: '跟短剧模式是同一份数据，那边也会没有。',
      okText: '删掉',
      danger: true,
    })
    if (!ok) return
    try {
      const list = (state.project.characters || []).filter((x) => x.id !== c.id)
      await api.patchProject(state.projectId, { characters: list })
      state.project.characters = list
      state.pick.char = ''
      renderCharView()
      toast('删掉了')
    } catch (e) {
      toast(e.message, 'error')
    }
  }
  box.appendChild(del)
  return box
}
let charSaveTimer = 0
function scheduleCharSave() {
  clearTimeout(charSaveTimer)
  const run = async () => {
    const pid = state.projectId
    if (!pid || !state.project) return
    // 角色数组也先抓快照：写盘期间用户可能又加了一个人。
    const characters = state.project.characters
    try {
      await api.patchProject(pid, { characters })
      // 同步成 人物/主要角色/NN-名字.md。用户可能正在资源管理器里看着这个目录，
      // 存了却不落文件，会让他以为没保存。
      // 失败不算保存失败：角色数据已经在 project.json 里了，文件是给人看的镜像。
      try {
        await api.novelSyncCharacters(pid, characters || [])
      } catch (e) {
        console.error('[novel] 同步人物文件失败', e)
      }
      paintSaveState('saved', '已保存')
    } catch (e) {
      paintSaveState('bad', '保存失败')
      toast(e.message, 'error')
    }
  }
  charSaveTimer = setTimeout(run, 700)
  trackDebounce('characters', charSaveTimer, run)
}

async function newCharacter() {
  if (!state.projectId) return toast('还没选书', 'error')
  const chars = state.project.characters || []
  const maxN = chars.reduce((n, c) => {
    const m = /^CH(\d+)$/.exec(String(c.id || ''))
    return m ? Math.max(n, Number(m[1])) : n
  }, 0)
  const c = {
    id: `CH${String(maxN + 1).padStart(2, '0')}`,
    name: '新角色',
    role: '主角',
    gender: '未知',
    aliases: [],
    tags: [],
    background: '',
    bio: '',
    quotes: '',
    look: '',
    lookEn: '',
    personality: '',
    speakingStyle: '',
    goal: '',
    fear: '',
    arc: '',
    relations: [],
    tags: [],
    aliases: [],
    form: '',
    formLabel: '',
  }
  chars.push(c)
  state.project.characters = chars
  state.pick.char = c.id
  await scheduleCharSave()
  renderCharView()
  setTimeout(() => document.querySelector('.view.on .entry-title')?.select(), 40)
}

// ================================================================== Agent 侧
//
// 这一半跟主界面（renderer/app.js）是同一套协议：主进程推 agent:event，
// 我们照着画。**刻意没有抽成公共模块**：主界面那份和卡牌、画布、剪辑师
// 缠在一起，抽出来要动 17000 行里的几十处；这里重写一份 200 行的，
// 反而更安全 —— 要改行为时两处都改就是了，反正只有两个入口。

const TRACE = []
const TRACE_DONE = []
const TRACE_LIMIT = 40

const TOOL_LABEL = {}
let agentMode = 'step'
// 写不写盘。和 agentMode 正交：一个管「问不问」，一个管「写不写」。
// commit = 老行为（工具直接改 project.json）；candidate = 只把字画在对话框里，等人点「采用」。
let draftTarget = 'commit'

function pushTrace(entry) {
  const at = TRACE.findIndex((x) => x.key && x.key === entry.key)
  if (at >= 0) TRACE[at] = { ...TRACE[at], ...entry }
  else TRACE.push(entry)
  while (TRACE.length > TRACE_LIMIT) TRACE.shift()
}

function settleTrace(reason) {
  // reason：为什么停的（比如「已暂停」）。早先这里没有参数，调用处传了也白传，
  // 于是按暂停之后标签只是灰掉，看不出是「跑完了」还是「被人掐了」。
  // 现在把它挂成摘要，只在那一行还没有摘要时才写，不覆盖真正干成了什么。
  const why = String(reason || '').trim()
  for (const t of TRACE) {
    if (t.state !== 'doing') continue
    t.state = 'done'
    if (why && !t.summary) t.summary = why
  }
}
function archiveTrace() {
  settleTrace()
  TRACE_DONE.length = 0
  TRACE_DONE.push(...TRACE)
  TRACE.length = 0
}

function traceLine(t) {
  const row = el('div', `atrace ${t.state || 'done'}${t.kind === 'skill' ? ' skill' : ''}`)
  // 2026-12-19（用户）：「正在思考」左边那个转动的圈不要了 —— 思考行不画圆点，只留文字渐亮。
  if (t.kind !== 'think') row.appendChild(el('i', 'atrace-dot'))
  row.appendChild(el('span', 'atrace-text', t.text))
  if (t.summary) row.appendChild(el('span', 'atrace-sum', t.summary))
  return row
}

function mountTrace(box, anchor) {
  if (!box) return
  for (const n of box.querySelectorAll('.atrace-box')) n.remove()
  if (TRACE_DONE.length) {
    const wrap = el('div', 'atrace-box')
    for (const t of TRACE_DONE) wrap.appendChild(traceLine(t))
    if (anchor && anchor.parentNode === box) box.insertBefore(wrap, anchor)
    else box.appendChild(wrap)
  }
  if (TRACE.length) {
    const wrap = el('div', 'atrace-box')
    // 同 app.js：只有确实有一行在动时才亮，全部收工就熄掉。
    if (TRACE.some((t) => t.state === 'doing')) wrap.dataset.live = '1'
    for (const t of TRACE) wrap.appendChild(traceLine(t))
    box.appendChild(wrap)
  }
}

function repaintTrace(box, anchor) {
  if (!box) return
  mountTrace(box, anchor ?? null)
  if (!anchor) box.scrollTop = box.scrollHeight
}

function traceSummary(text) {
  const s = String(text || '').trim()
  if (!s) return
  for (let i = TRACE.length - 1; i >= 0; i--) {
    if (TRACE[i].state === 'doing') {
      TRACE[i].summary = s
      return
    }
  }
}

function lastReply(box) {
  const all = box.querySelectorAll('.bubble.assistant')
  return all.length ? all[all.length - 1] : null
}

// 「模型在等回话」一共等了多久。
//
// 为什么需要：模型是**非流式**的，一次请求最长能给到 5 分钟超时，这期间界面上除了
// 「正在思考（第 N 步）」没有任何变化 —— 用户看到的是「卡住了 / 没有反馈」（m37655）。
// 这个秒表让它原地一秒一秒地涨，至少知道它是活着在等。
let waitSince = 0
let waitTick = null

function setStatus(text, busy) {
  const n = $('#agent-status')
  if (!n) return
  const on = Boolean(busy)
  const base = String(text ?? '')
  // 只在「从空闲变忙」时重置秒表，忙中更新文案不重置。
  if (on && !waitSince) waitSince = Date.now()
  if (!on) waitSince = 0

  const paint = () => {
    const t = on && waitSince ? `${base} · 等模型回话 ${Math.round((Date.now() - waitSince) / 1000)}s` : base
    const lab = n.querySelector('.agent-status-text')
    if (lab) {
      if (lab.textContent !== t) lab.textContent = t
    } else {
      n.textContent = t
    }
  }
  paint()
  clearInterval(waitTick)
  waitTick = null
  if (on) waitTick = setInterval(paint, 1000)

  n.classList.toggle('busy', on)
  if (on) n.dataset.live = '1'
  else delete n.dataset.live
}

function stepTitle(e) {
  // 优先用事件自带的 label（主进程在 tool-pick 里已经给了工具中文名），
  // 再退回 TOOL_LABEL 表，最后才用英文工具名。早先只查 TOOL_LABEL，
  // 而那张表要等 loadAgentState 拉完才填 —— 拉不到就满屏 read_chapter 这种。
  const t = e?.label || (e?.tool ? TOOL_LABEL[e.tool] : '') || e?.tool || ''
  return t || '一步'
}

function isSkillStep(e) {
  return e?.tool === 'read_skill' || e?.tool === 'list_skills' || e?.kind === 'skill'
}

function pickLabel(e) {
  if (isSkillStep(e)) {
    const name = e?.args?.name || e?.args?.skill || ''
    return name ? `加载 skill：${name}` : '看有哪些 skill'
  }
  return `用工具：${stepTitle(e)}`
}

/**
 * 一组「真能点」的选项。
 *
 * 为什么要它：模型本来就爱在回复里写「A. 这样做 / B. 那样做，你说 A 还是 B」，
 * 但那只是文字 —— 用户得自己敲一个「A」回过去，还得记住 A 到底是什么。
 * 看着像能选，其实不能。
 *
 * 现在它可以在回复里附带 options（见 core/agent/continuation.js 的
 * normalizeOptions），这里照着实画按钮。点一下 = 把那句话替用户发出去。
 *
 * 点完整组锁死（用户 m05982 明确要求）：选项是「这个岔路口往哪走」，选完路口就
 * 过去了。留着还能点，人会以为没生效、反复点同一条，屏幕上多出几条一模一样的话。
 * 要换主意直接在输入框里说。
 *
 * @param {Array} opts      选项数组
 * @param {Function} onPick 点了回调
 * @param {boolean} used    这条回复已经被选过（历史重放时用），直接画成禁用态
 */
function optionsRow(opts, onPick, used = false) {
  const wrap = el('div', 'bubble-options')
  const buttons = []
  if (used) wrap.classList.add('used')
  for (const o of opts) {
    const b = el('button', 'opt-btn')
    b.type = 'button'
    b.appendChild(el('span', 'opt-label', o.label || o.text || ''))
    if (o.detail) b.appendChild(el('span', 'opt-detail', o.detail))
    b.onclick = () => {
      // 已经点过一次了：整组锁死，连点同一个也不再发第二遍
      if (wrap.classList.contains('used')) return
      wrap.classList.add('used')
      for (const x of buttons) {
        x.classList.remove('picked')
        x.disabled = true
      }
      b.classList.add('picked')
      onPick(o)
    }
    if (used) b.disabled = true
    buttons.push(b)
    wrap.appendChild(b)
  }
  return wrap
}

/**
 * 这条回复的选项是不是已经被用过了。
 *
 * 判据：它后面还有用户消息 —— 说明人已经说过话了，这个岔路口过去了。
 * 不在 history 里另记「选了哪个」字段：那会让 agent 状态多一个只有界面关心的键，
 * 而「后面还有消息」本来就是「已经选过」的同义词，重开软件照样成立。
 */
function optionsUsed(messages, index) {
  for (let i = index + 1; i < messages.length; i++) {
    if (messages[i]?.role === 'user') return true
  }
  return false
}

function appendMessage(role, text, thought, options, used = false, images = [], meta = {}) {
  const box = $('#nm-messages')
  if (!box) return null
  box.querySelector('.welcome')?.remove()
  const b = el('div', `bubble ${role === 'user' ? 'user' : 'assistant'}`)
  const t = el('div', 'bubble-text')
  const shown = role === 'user' ? String(text || '') : sanitizeAssistantText(text)
  if (role === 'user') t.textContent = shown
  else {
    try {
      t.appendChild(renderRich(shown))
    } catch {
      t.textContent = shown
    }
  }
  b.appendChild(t)
  const imageStrip = renderAgentImages(images, api.mediaUrl)
  if (imageStrip) b.appendChild(imageStrip)
  // 语音消息：气泡里放一个可播放的小卡（历史里 path 走 manju://，刚发的用 dataBase64）
  const audioStrip = renderAgentAudio(meta.audio, api.mediaUrl)
  if (audioStrip) b.appendChild(audioStrip)
  const shownThought = role === 'user' ? String(thought || '') : sanitizeAssistantText(thought)
  if (shownThought) {
    const th = el('div', 'bubble-thought')
    th.appendChild(el('span', 'bubble-thought-t', '它的想法'))
    th.appendChild(document.createTextNode(shownThought))
    b.appendChild(th)
  }
  // 它给了选项就画成按钮。没给就什么都不多画 —— 不是每条回复都该有选项。
  // used=true 时直接画成禁用态：这条回复后面已经有人说过话，岔路口过去了。
  const opts = Array.isArray(options) ? options : []
  if (role !== 'user' && opts.length) {
    b.appendChild(optionsRow(opts, (o) => pickOption(o, b), used))
  }
  // 气泡操作条（2026-12-19，仿 WorkBuddy）：用户——时间/复制/回退/编辑；
  // 助手——复制/赞/踩/朗读/转发/重新生成/更多 + 模型标签 + 时间。
  // meta.ref 是这条消息在 history 里的稳定标号（m00012）；没有它（乐观气泡）就只能复制。
  const at = Number(meta.at) || Date.now()
  if (role === 'user') {
    attachUserActions(b, {
      text: shown,
      at,
      toast,
      onRewind: meta.ref ? () => rewindToMessage(meta.ref, false) : null,
      onEdit: meta.ref ? () => rewindToMessage(meta.ref, true) : null,
    })
  } else {
    attachAssistantActions(b, {
      text: shown,
      at,
      modelLabel: state.modelLabel || '',
      fbKey: `${state.projectId || ''}:${meta.ref || at}`,
      toast,
      onRegenerate: meta.prevUserRef ? () => regenerateFromUser(meta.prevUserRef) : null,
      onDelete: meta.ref ? () => deleteFromMessage(meta.ref) : null,
    })
  }
  box.appendChild(b)
  box.scrollTop = box.scrollHeight
  return b
}

/** 截断对话到 ref 之前（回退 / 编辑重发 / 重新生成 / 删回复共用）。只动对话，不碰正文。 */
async function truncateHistoryAt(ref) {
  if (!state.projectId || !ref) return false
  try {
    unwrap(await api.agentTruncate(state.projectId, ref, currentNovelSessionId()))
  } catch (e) {
    toast(e?.message || '回退失败', 'error')
    return false
  }
  TRACE.length = 0
  TRACE_DONE.length = 0
  pendingUserEcho = ''
  try {
    const st = unwrap(await api.agentState(state.projectId))
    if (Array.isArray(st?.history) && state.project) {
      state.project.agent = { ...(state.project.agent || {}), history: st.history, pending: st.pending ?? null }
    }
  } catch {
    const hist = state.project?.agent?.history || []
    const i = hist.findIndex((m) => m?.ref === ref)
    if (i >= 0 && state.project?.agent) {
      state.project.agent = { ...state.project.agent, history: hist.slice(0, i), pending: null }
    }
  }
  renderMessages()
  return true
}

function historyTextByRef(ref) {
  const hist = state.project?.agent?.history || []
  const m = hist.find((x) => x?.ref === ref)
  return m ? String(m.text || '') : ''
}

async function rewindToMessage(ref, edit = false) {
  if (state.agentBusy) { toast('它还在跑，等这一步停了再回退', 'warn'); return }
  const text = historyTextByRef(ref)
  if (!(await truncateHistoryAt(ref))) return
  if (edit) {
    const box = $('#input')
    if (box) { box.value = text; try { box.focus() } catch { /* 输入框可能已重画 */ } }
    toast('已回退到这条，改完再发')
  } else {
    toast('已回退到这条之前')
  }
}

async function deleteFromMessage(ref) {
  if (state.agentBusy) { toast('它还在跑，等这一步停了再删', 'warn'); return }
  if (await truncateHistoryAt(ref)) toast('已删除这条回复及之后')
}

async function regenerateFromUser(userRef) {
  if (state.agentBusy) { toast('它还在跑，等这一步停了再试', 'warn'); return }
  const text = historyTextByRef(userRef).trim()
  if (!text) { toast('找不到这一轮的用户消息了', 'error'); return }
  if (!(await truncateHistoryAt(userRef))) return
  await sendNow(text, false)
}

/**
 * 候选卡：模型在「候选」模式下写的东西，没落库，摊在这里给作者看。
 *
 * 它不进正文、不改蓝图 —— 只有点了「采用」才真写。所以这张卡必须自己带
 * 一个采用按钮，而且采用走的是一条**旁路**（直接调 manuscript/blueprint/character
 * 的写接口），不回去再跑一遍模型：模型已经在上面把字吐完了，再跑一遍等于让它
 * 重写一次，还多半写不一样。
 */
function appendCandidateCard(cand) {
  const box = $('#nm-messages')
  if (!box || !cand) return null
  box.querySelector('.welcome')?.remove()
  const b = el('div', 'bubble assistant candidate')
  const head = el('div', 'cand-head')
  head.appendChild(el('span', 'cand-tag', '候选'))
  const where =
    cand.kind === 'manuscript'
      ? `「${cand.chapterName}」正文 · ${cand.chars || String(cand.text || '').length} 字`
      : cand.kind === 'blueprint'
        ? `「${cand.chapterName}」蓝图 · ${Object.keys(cand.patch || {}).length} 格`
        : cand.kind === 'character'
          ? `角色「${cand.characterName}」`
          : `「${cand.chapterName}」`
  head.appendChild(el('span', 'cand-where', where))
  b.appendChild(head)

  const body = el('div', 'bubble-text cand-body')
  const full = String(cand.text || '')
  const long = full.length > 600
  try {
    body.appendChild(renderRich(long ? `${full.slice(0, 600)}…` : full))
  } catch {
    body.textContent = long ? `${full.slice(0, 600)}…` : full
  }
  b.appendChild(body)

  const row = el('div', 'cand-actions')
  if (long) {
    const more = el('button', 'btn ghost mini', '展开全文')
    more.onclick = () => {
      body.innerHTML = ''
      try {
        body.appendChild(renderRich(full))
      } catch {
        body.textContent = full
      }
      more.remove()
    }
    row.appendChild(more)
  }
  const take = el('button', 'btn mini', '采用')
  const drop = el('button', 'btn ghost mini', '丢弃')
  row.appendChild(take)
  row.appendChild(drop)
  b.appendChild(row)
  box.appendChild(b)
  box.scrollTop = box.scrollHeight

  const lock = (label) => {
    take.disabled = true
    drop.disabled = true
    row.textContent = ''
    row.appendChild(el('span', 'cand-done', label))
  }

  take.onclick = async () => {
    take.disabled = true
    take.textContent = '写入中…'
    try {
      if (cand.kind === 'manuscript') {
        unwrap(await api.manuscriptWrite(state.projectId, cand.chapterId, cand.text, { enforceTarget: cand.kind === 'manuscript' }))
        await refreshAfterRun()
      } else if (cand.kind === 'blueprint') {
        unwrap(await api.blueprintSave(state.projectId, cand.chapterId, cand.patch))
        await refreshAfterRun()
      } else if (cand.kind === 'character') {
        unwrap(await api.patchCharacter(state.projectId, cand.characterId, cand.patch))
        await refreshAfterRun()
      } else if (cand.kind === 'chapter') {
        unwrap(await api.manuscriptPatchChapter(state.projectId, cand.chapterId, cand.patch))
        await refreshAfterRun()
      }
      lock('已采用，写进去了')
      toast('已落库')
    } catch (e) {
      take.disabled = false
      take.textContent = '采用'
      toast(e.message, 'error')
    }
  }
  drop.onclick = () => lock('已丢弃')
  return b
}

/**
 * 点了一个选项：把那句话替用户发出去。
 *
 * 走的是和输入框完全一样的路（appendMessage + sendNow + queuePump），
 * 不另开一条「选项专用」的通道 —— 那样一来忙时排队、失败重试、状态栏
 * 全都要再实现一遍，两套逻辑迟早会不一致。
 *
 * 忙的时候照样进队列：人在 Agent 跑着的时候改主意点了个选项，这是正常的，
 * 不该弹一句「等它做完」把人挡回去。
 */
async function pickOption(o, bubbleNode) {
  const text = String(o?.text || o?.label || '').trim()
  if (!text) return
  if (!state.projectId) return toast('先选一本书', 'error')
  // 防手抖：同一个选项在 1.5 秒内点第二下不算数（第一次点已经把话说出去了）。
  // 但**换一个选项**照常能点 —— 人完全可能点完 A 又觉得该选 B。
  const now = Date.now()
  if (bubbleNode) {
    if (bubbleNode.dataset.pickText === text && now - Number(bubbleNode.dataset.pickAt || 0) < 1500) return
    bubbleNode.dataset.pickText = text
    bubbleNode.dataset.pickAt = String(now)
  }
  if (state.agentBusy) {
    queuePush(text)
    return
  }
  appendMessage('user', text)
  await sendNow(text, false)
  await queuePump()
}

// ---------------------------------------------------------------- 步骤卡
//
// 为什么要它：一轮里 Agent 可能连着调五六个工具，最后只说一句话。如果只铺
// 最后那句话，作者看到的是一问一答，中间「它读了哪一章、改了哪一段、查了
// 哪个 skill」全没了 —— 这就是「看上去像什么都没发生」。
//
// 短剧那边（renderer/app.js 的 stepCard / groupCard）早就这么做了，而且它读的
// 是 agent.history 里 role==='tool' 的条目，所以**关掉软件再打开还在**。小说
// 这边照抄一份，只是把镜头相关的措辞换掉。

// 工具名 → 一行短语。TOOL_LABEL 由 loadAgentState 从主进程灌进来。
// （stepTitle / isSkillStep 定义在上面 pickLabel 那边，两处共用一份，
//  这里不再重复定义 —— 重复定义会被后一个静默覆盖，改一处忘另一处就是 bug。）

function kvRow(k, v) {
  const row = el('div', 'astep-kv')
  row.appendChild(el('b', null, k))
  const val = el('span', null, String(v ?? ''))
  // 「做了什么」这一格经常是 JSON / 多行摘要，用等宽字排出来更像回事，
  // 否则一段缩进全被抹平，读起来像一团糊在一起的字。
  if (k === '做了什么' || k === '参数') val.classList.add('mono')
  row.appendChild(val)
  return row
}

/**
 * 把工具参数排成人能读的样子。
 *
 * 原来直接 JSON.stringify 塞进去，结果改成了一行里全是 `\n` 和转义引号 ——
 * 模型传进来的是整章正文，屏幕上出现的就是几百字的 `"...\n\n..."`，
 * 既是「排版乱」的来源，也把真正有用的字段（改成哪一章）挤没了。
 *
 * 规则：短标量原样；长字符串折行并给字数；对象里有正文类的键就只报字数 + 开头一句。
 * 只做展示，不改任何数据。
 */
const TEXTY_KEYS = ['text', 'source', 'content', 'body', 'summary', 'prompt']

function clipArg(s, n = 240) {
  const t = String(s ?? '')
  if (t.length <= n) return t
  return `${t.slice(0, n)}\n……（共 ${t.length} 字，后面省略）`
}

function fmtArgs(args) {
  if (!args || !Object.keys(args).length) return '（没带参数）'
  const lines = []
  for (const [k, v] of Object.entries(args)) {
    if (v === null || v === undefined) {
      lines.push(`${k}: —`)
      continue
    }
    if (typeof v === 'string') {
      lines.push(v.includes('\n') || v.length > 60 ? `${k}（${v.length} 字）:\n${clipArg(v)}` : `${k}: ${v}`)
      continue
    }
    if (typeof v !== 'object') {
      lines.push(`${k}: ${String(v)}`)
      continue
    }
    // 对象：挑出正文类的键单独报字数，其余字段照常列
    const texty = TEXTY_KEYS.filter((tk) => typeof v[tk] === 'string')
    const rest = Object.keys(v).filter((ik) => !texty.includes(ik))
    if (texty.length) {
      for (const tk of texty) lines.push(`${k}.${tk}（${v[tk].length} 字）:\n${clipArg(v[tk])}`)
      if (rest.length) lines.push(`${k}: ${rest.map((ik) => `${ik}=${JSON.stringify(v[ik])}`).join('、')}`)
    } else {
      const s = JSON.stringify(v)
      lines.push(`${k}: ${s.length > 200 ? `${s.slice(0, 200)}…` : s}`)
    }
  }
  return lines.join('\n')
}

/** 一张可折叠的步骤卡：头上一行「读了第 1 章 · 102 字」，点开看参数与它的想法。 */
function stepCard(h) {
  const wrap = el('div', `astep ${h.ok === false ? 'bad' : 'ok'}${isSkillStep(h) ? ' skill' : ''}`)
  const head = el('div', 'astep-head')
  head.appendChild(el('span', 'astep-dot'))
  head.appendChild(el('span', 'astep-name', stepTitle(h)))
  head.appendChild(el('span', 'astep-sum', String(h.text || h.summary || '').replace(/\n+/g, ' ')))
  if (h.kind) {
    head.appendChild(el('span', 'astep-kind', isSkillStep(h) ? '做法' : h.kind === 'text' ? '动笔' : '看'))
  }
  head.appendChild(el('span', 'astep-caret', '▾'))
  head.onclick = () => wrap.classList.toggle('open')

  const body = el('div', 'astep-body')
  body.appendChild(kvRow('做了什么', fmtArgs(h.args)))
  body.appendChild(kvRow('结果', String(h.text || h.summary || '（没给结果）')))
  if (h.thought) body.appendChild(kvRow('它的想法', String(h.thought)))

  wrap.appendChild(head)
  wrap.appendChild(body)
  return wrap
}

/**
 * 等审批时的那张卡：它要动笔了，停在这儿等人点头。
 *
 * 为什么必须有按钮：主进程在 step 模式下，`kind !== 'read'` 的工具（改正文、加章）
 * 一律先挂起，等前端调 agentApprove / agentSkip 才继续走。小说模式原来只往标签里
 * 塞了一行「等你点头」，一个可点的东西都没有 —— 界面上写着在等你，却没法点头，
 * 整个流程就死在这儿。短剧那边是 askCard()（app.js 的 .astep-act 两个按钮）。
 */
function askCard(p) {
  const wrap = el('div', 'astep open ask')
  const head = el('div', 'astep-head')
  head.appendChild(el('span', 'astep-dot'))
  head.appendChild(el('span', 'astep-name', stepTitle(p)))
  head.appendChild(el('span', 'astep-sum', p.guard ? '它可能卡住了，等你决定' : '等你点头'))
  wrap.appendChild(head)

  const body = el('div', 'astep-body')
  if (p.thought) body.appendChild(kvRow('它的想法', String(p.thought)))
  if (p.guard) body.appendChild(kvRow('提醒', String(p.guard)))
  // 能力层带回来的两句判断（见 core/agent/index.js 里 pending 的组装）：
  // reason = 为什么要问，review = 自查挑出的毛病。不画 = 能力层白判断。
  if (p.reason) body.appendChild(kvRow('为什么要问', String(p.reason)))
  if (p.review) body.appendChild(kvRow('自查建议', String(p.review)))
  body.appendChild(kvRow('要做的', `${stepTitle(p)}　${p.cost || ''}`.trim()))
  body.appendChild(kvRow('参数', fmtArgs(p.args)))

  const act = el('div', 'astep-act')
  // pendingId：这张卡对应哪一步。另一个窗口先处理过就会被主进程拒掉，
  // 不会把现在挂着的那一步（可能是你没看过的）直接执行。
  const ok = el('button', 'btn primary accent-fill mini', p.guard ? '还是做吧' : '做吧')
  ok.onclick = () => agentAct('approve', p.pendingId)
  const no = el('button', 'btn ghost mini', '跳过')
  no.onclick = () => agentAct('skip', p.pendingId)
  act.appendChild(ok)
  act.appendChild(no)
  body.appendChild(act)
  wrap.appendChild(body)
  return wrap
}

/** 确认 / 跳过。跑起来的时候不让连点，避免同一步被做两遍。 */
async function agentAct(kind, pendingId = '') {
  const id = state.projectId
  if (!id) return
  TRACE.length = 0
  TRACE_DONE.length = 0
  state.agentBusy = true
  setStatus(kind === 'approve' ? '正在做…' : '跳过这一步…', true)
  renderQueue()
  try {
    const r = kind === 'approve'
      ? await api.agentApprove(id, pendingId, currentNovelSessionId())
      : await api.agentSkip(id, pendingId, currentNovelSessionId())
    if (r && r.ok === false) toast(r.error || '没成功', 'error')
    else if (r?.data?.action === 'stale') toast(r.data.text || '这一步已经变了，刷新一下再点', 'warn')
  } catch (e) {
    toast(String(e?.message || e), 'error')
  } finally {
    state.agentBusy = false
    setStatus('待命', false)
    await refreshAfterRun()
    void queuePump()
  }
}

/** 连着几步同类动作折成一行，点开看每一步 —— 五步「读一章」不该占五行。 */function groupCard(g) {
  const wrap = el('div', `astep group ${g.items.some((x) => x.ok === false) ? 'bad' : 'ok'}`)
  const head = el('div', 'astep-head')
  head.appendChild(el('span', 'astep-dot'))
  const verb = g.items.some((x) => x.kind === 'text') ? '动了' : '查了'
  head.appendChild(el('span', 'astep-name', `${verb} ${g.items.length} 处`))
  head.appendChild(
    el('span', 'astep-sum', g.items.map((x) => stepTitle(x)).slice(0, 3).join(' · ')),
  )
  head.appendChild(el('span', 'astep-caret', '▸'))
  head.onclick = () => wrap.classList.toggle('open')

  const body = el('div', 'astep-body')
  for (const h of g.items) {
    const row = el('div', 'astep-short')
    row.appendChild(el('i', null, h.ok === false ? '✗' : '·'))
    row.appendChild(el('b', null, stepTitle(h)))
    row.appendChild(el('span', null, String(h.text || h.summary || '').replace(/\n+/g, ' ')))
    body.appendChild(row)
    if (h.thought) body.appendChild(kvRow('它的想法', String(h.thought)))
  }
  wrap.appendChild(head)
  wrap.appendChild(body)
  return wrap
}

/** 把 agent.history 画成对话（打开书时先铺一遍）。 */
/** 压缩摘要卡：默认收起，点开看被压掉的原文（用户 m39552）。 */
function appendCompactRow(box, m) {
  const row = el('div', 'compact-row ' + (m.role || ''))
  const who = m.role === 'user' ? '你' : m.role === 'assistant' ? '它' : m.tool || '工具'
  row.appendChild(el('span', 'compact-who', who))
  row.appendChild(el('span', 'compact-text', String(m.text || m.feed || '').slice(0, 1200)))
  box.appendChild(row)
}

/** 存档按钮：更早那几轮的原文不在 history 里，去 .agent-compact.json 取回来。 */
function compactMoreButton(body, rows, it, projectId) {
  if (!it.blockId || it.originalsInline) return
  if (it.originalDropped) {
    body.appendChild(el('div', 'compact-more-note', '原文已超出保留上限，只剩上面的摘要'))
    return
  }
  const more = el('button', 'compact-more', '看更早的原文（存档）')
  more.onclick = async () => {
    more.disabled = true
    more.textContent = '读存档…'
    try {
      const r = await window.manju.compactBlock(projectId, it.blockId)
      let b = (r && r.data) || r || {}
      if (b && b.data) b = b.data
      if (b.originalDropped) {
        more.textContent = '更早的原文超出保留上限了，只剩摘要'
        return
      }
      const orig = Array.isArray(b.original) ? b.original : []
      if (!orig.length) {
        more.textContent = '存档里没有原文（这一块当时只留了摘要）'
        return
      }
      for (const m of orig) appendCompactRow(rows, m)
      more.remove()
    } catch (e) {
      more.disabled = false
      more.textContent = '读存档失败：' + ((e && e.message) || e)
    }
  }
  body.appendChild(more)
}

function compactCard(it) {
  const d = el('details', 'compact-card')
  const s = el('summary', 'compact-sum')
  const n = it.compressed?.length || 0
  // 老记录只有 text，没有 items 字段 —— 从文案里把条数抠出来，别显示「0 条」。
  const mm = /前面\s*(\d+)\s*条/.exec(String(it.text || ''))
  // 摘要文本里的「前面 N 条」是**上一次**压缩时的数字；这次吞进卡里的可能是更多（n）。
  // 取三者最大，别让标题说 27 条、点开却有一百多条（2026-12-09 m41136 顺手修）。
  const total = Math.max(Number(it.items) || 0, mm ? Number(mm[1]) : 0, n) || 0
  // 有折叠区间就按区间说话（对齐 DSH 的 m00150–m00220）
  const hint = n ? ' · 点开看原文' : it.originalsInline ? ' · 原文就在下面' : it.originalDropped ? ' · 只剩摘要' : it.blockId ? ' · 点开看原文' : ''
  s.textContent = it.foldFrom && it.foldTo
    ? `【折叠】${it.foldFrom}–${it.foldTo}（${total} 条）${hint}`
    : `前面 ${total} 条历史已压缩成摘要${hint}`
  d.appendChild(s)
  // 展开后先看到的是**当时的对话与动作**，摘要放最后（用户 m41136：点开只想看之前聊了什么）。
  const body = el('div', 'compact-body')
  const rows = el('div', 'compact-rows')
  for (const m of it.compressed || []) appendCompactRow(rows, m)
  body.appendChild(rows)
  compactMoreButton(body, rows, it, state.projectId)
  body.appendChild(el('div', 'compact-sum-sep', '这一段摘要'))
  body.appendChild(el('div', 'compact-sum-text', it.text || ''))
  d.appendChild(body)
  return d
}
function renderMessages() {
  const box = $('#nm-messages')
  if (!box) return
  holdScroll(box)
  box.innerHTML = ''
  const allHist = state.project?.agent?.history ?? []
  // 2026-12-09（m41417）：像 DSH 一样往上滚看历史。默认铺最近 400 条，
  // 再往上还有的话，顶部给一个「看更早的」按钮，点一次多铺 400 条。
  const HIST_CAP = Math.max(200, Number(state.histShown) || 400)
  const histCut = Math.max(0, allHist.length - HIST_CAP)
  const hist = histCut ? allHist.slice(histCut) : allHist
  if (!hist.length) {
    const w = el('div', 'welcome')
    w.innerHTML =
      '<h2>从第一个字开始</h2><p>在下面跟小说家说说这本书要写成什么样。它可以帮你定设定、拉大纲、一章一章往下写。</p>'
    box.appendChild(w)
    // 已经跑过一轮但历史还是空的（比如刚清过记录、或者正在跑第一步），
    // 标签也得挂上 —— 否则第一次运行时屏幕上就只有一句「从第一个字开始」，
    // 它在干什么完全看不见。
    mountTrace(box, null)
    box.scrollTop = box.scrollHeight
    return
  }
  // 连续的工具步归成一组：读一章 → 改一章 → 再读一章，本来就是同一件事的过程。
  // 早先这里是「role==='tool' 一律不铺」，结果中间步骤全靠本轮 TRACE 表达，
  // 而 TRACE 在重画时会被清掉 —— 关掉再打开就只剩一问一答。
  if (histCut > 0) {
    const older = el('button', 'load-older', `看更早的（还有 ${histCut} 条）`)
    older.onclick = () => { state.histShown = HIST_CAP + 400; renderMessages() }
    box.appendChild(older)
  }
  const seq = []
  let lastUserRef = ''
  for (let hi = 0; hi < hist.length; hi++) {
    const m = hist[hi]
    // 压缩摘要 + 紧随其后的原文（wireSkip）：合成一张可展开的卡（用户 m39552）
    if (m && m.role === 'compact') {
      // 2026-12-09（用户 m41417「上划就能看到历史会话」）：不再把后面几十条原文一口吞进卡片，
      // 它们照常当消息画出来；摘要卡只当一条分隔条。只有那一段原文已经不在 history 里
      // （更早的压缩删过）时，才给「看更早的原文（存档）」按钮去 .agent-compact.json 取。
      const hasInline = Boolean(m.foldFrom) && hist.some((x) => x && x.ref === m.foldFrom)
      seq.push({ ...m, compressed: [], originalsInline: hasInline })
      continue
    }
    // 候选卡自己占一格：它得留着按钮给作者点「采用」，塞进步骤组里就点不到了。
    if (m.candidate) {
      seq.push({ cand: m })
      continue
    }
    const isTool = m.role === 'tool'
    const last = seq[seq.length - 1]
    if (isTool && last && last.group) last.items.push(m)
    else if (isTool) seq.push({ group: true, items: [m] })
    else {
      if (m.role === 'user') lastUserRef = m.ref || ''
      seq.push(m.role === 'assistant' ? { ...m, _prevUserRef: lastUserRef } : m)
    }
  }
  for (let i = 0; i < seq.length; i++) {
    const it = seq[i]
    if (it.cand) appendCandidateCard(it.cand.candidate)
    else if (it.role === 'compact') box.appendChild(compactCard(it))
    else if (it.group && it.items.length >= 2) box.appendChild(groupCard(it))
    else if (it.group) box.appendChild(stepCard(it.items[0]))
    else if (it.role === 'user') appendMessage('user', it.text || '', '', null, false, it.images || [], { at: it.at, ref: it.ref || '', audio: it.audio || null })
    else
      // 后面已经有人说过话 → 这条回复的选项早就选过了，画成禁用态
      appendMessage('assistant', it.text || '', it.thought, it.options, optionsUsed(seq, i), [], {
        at: it.at, ref: it.ref || '', prevUserRef: it._prevUserRef || '',
      })
  }
  // 刚发出去、还没写进 history 的那句话：主进程推 tool-done 时 refreshAfterRun
  // 会按 history 重画，乐观气泡会被擦掉。这里补一次，让它在这一轮跑完前一直看得见。
  if (pendingUserEcho && !hist.some((m) => m?.role === 'user' && String(m.text || '').trim() === pendingUserEcho)) {
    appendMessage('user', pendingUserEcho, '', null, false, pendingUserImages, pendingUserAudio ? { audio: pendingUserAudio } : {})
  }
  // 历史里如果有 pending（上一轮停下等人点头，人关了软件又打开），
  // 必须把它画成可点的卡，否则这轮永远停在「等你点头」而没有任何按钮。
  if (state.project?.agent?.pending) box.appendChild(askCard(state.project.agent.pending))
  // 已经跑完的那几步，现在 history 里有对应的步骤卡了；本轮 TRACE 里同样那几步
  // 再画一遍就是重复。只留还在跑的（doing / wait），其余的丢掉。
  for (let i = TRACE.length - 1; i >= 0; i--) {
    const st = TRACE[i].state
    if (st !== 'doing' && st !== 'wait') TRACE.splice(i, 1)
  }
  // 历史里有工具行 → 上面已经铺成步骤卡了，本轮那份「刚跑完的 TRACE」就是同一批
  // 动作的第二份拷贝，留着会在回复前面再挂一遍，清掉。
  //
  // 但历史里没有工具行时不能清：模型直接答了一句（没调工具），这一轮的过程就只有
  // TRACE 里那几行「正在思考（第 1/200 步）」。清掉之后屏幕上只剩一问一答，
  // 作者看到的就是「像什么都没发生」—— 这正是这条问题的成因，别再清一遍。
  const histHasTools = hist.some((m) => m.role === 'tool')
  if (histHasTools) TRACE_DONE.length = 0
  // 过程标签必须在这里补回去。
  // 上面 box.innerHTML='' 已经把标签一起清掉了，而这个函数在「一轮跑完」
  // 之后会被 refreshAfterRun 调用 —— 只铺气泡不铺标签，屏幕上就只剩一问一答，
  // 中间它想了什么、调了哪个工具、读了哪个 skill，全没了。作者看到的就是
  // 「像什么都没发生」。短剧那边 renderMessages 每一条 return 前都补了
  // mountTrace，这里漏了，补上。
  mountTrace(box, lastReply(box))
  box.scrollTop = box.scrollHeight
}

function renderQueue() {
  // 暂停按钮只有一个（#btn-pause，输入框右边）。用户 m37590 指出这里原来并排两个「暂停」：
  // #btn-stop 是 Agent 面板标题栏那个的老入口，搬下来时没删，两个都在 composer-actions 里。
  // 现在统一成 #btn-pause：一直看得见，忙的时候变红（变红才表示"这一轮真在跑"）。
  const pause = $('#btn-pause')
  if (pause) {
    // 一直可点：主进程忙不忙，渲染层的 state.agentBusy 不一定知道。
    pause.disabled = false
    setTip(pause, state.agentBusy ? '暂停这一轮（已经写进正文的字一个都不动）' : '暂停这一轮')
    pause.classList.toggle('danger', Boolean(state.agentBusy))
  }
  const boxEl = $('#queue-box')
  const list = $('#queue-list')
  const count = $('#queue-count')
  if (!boxEl || !list || !count) return
  holdScroll(list)
  const mine = QUEUE.filter((q) => String(q.sessionId || '') === currentNovelSessionId())
  if (!mine.length) {
    boxEl.hidden = true
    list.innerHTML = ''
    count.textContent = '0 条排队消息'
    return
  }
  boxEl.hidden = false
  count.textContent = `${mine.length} 条排队消息${state.agentBusy ? '（这一轮跑完就发）' : ''}`
  list.innerHTML = ''
  for (const q of mine) {
    const row = el('div', `queue-item${q.sending ? ' sending' : ''}${q.editing ? ' editing' : ''}`)
    if (q.editing) {
      const ta = el('textarea', 'queue-edit')
      ta.value = String(q.draft ?? q.text ?? '')
      ta.rows = Math.min(6, Math.max(2, Math.ceil(ta.value.length / 42)))
      ta.oninput = () => { q.draft = ta.value }
      ta.onkeydown = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); queueEditCancel(q) }
        else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); queueEditSave(q) }
      }
      row.appendChild(ta)
      const acts = el('div', 'queue-acts')
      const save = el('button', 'queue-act', '保存')
      save.title = '保存修改（Ctrl+Enter）'
      save.onclick = (e) => { e.stopPropagation(); queueEditSave(q) }
      const cancel = el('button', 'queue-act', '取消')
      cancel.title = '不改了（Esc）'
      cancel.onclick = (e) => { e.stopPropagation(); queueEditCancel(q) }
      acts.append(save, cancel)
      row.appendChild(acts)
      list.appendChild(row)
      setTimeout(() => {
        try { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length) } catch { /* 面板可能已重画 */ }
      }, 0)
      continue
    }
    row.appendChild(el('span', null, `${q.text}${q.images?.length ? ` · 📷 ${q.images.length} 张` : ''}`))
    const acts = el('div', 'queue-acts')
    const now = el('button', 'queue-act', '立即发送')
    now.title = '打断当前这一轮，马上发这条'
    now.disabled = Boolean(q.sending)
    now.onclick = (e) => { e.stopPropagation(); void queueSendNow(q) }
    const edit = el('button', 'queue-act', '修改')
    edit.title = '改完再发'
    edit.onclick = (e) => {
      e.stopPropagation()
      q.editing = true
      q.draft = q.text
      renderQueue()
    }
    const del = el('button', 'queue-del', '✕')
    del.title = '撤掉这条，不发出去'
    del.onclick = (e) => {
      e.stopPropagation()
      const at = QUEUE.indexOf(q)
      if (at >= 0) QUEUE.splice(at, 1)
      releaseAgentImages(q.images)
      renderQueue()
    }
    acts.append(now, edit, del)
    row.appendChild(acts)
    list.appendChild(row)
  }
}

/**
 * 用户气泡是不是已经在屏幕上了。
 *
 * 为什么需要它：`sendNow` / `queueSendNow` 会乐观地先铺气泡，但主进程推
 * `tool-done` 时 `refreshAfterRun()` 会按 history 重画一次；如果这条消息
 * 还没进 history（刚 abort、刚发出），乐观气泡就被擦掉了。发之前补一次，
 * 已经在了就不重复铺。
 */
function userEchoExists(text, images = []) {
  const box = $('#nm-messages')
  if (!box) return false
  const last = [...box.querySelectorAll('.bubble.user')].pop()
  const count = Array.isArray(images) ? images.length : 0
  return Boolean(last && last.textContent.trim() === String(text || '').trim() && last.querySelectorAll('.bubble-images img').length >= count)
}

function ensureUserEcho(text, images = []) {
  if (!userEchoExists(text, images)) appendMessage('user', text, '', null, false, images)
}

function queueEditSave(q) {
  const t = String(q.draft ?? '').trim()
  if (!t) return toast('这条不能是空的', 'error')
  q.text = t
  q.editing = false
  delete q.draft
  renderQueue()
}

function queueEditCancel(q) {
  q.editing = false
  delete q.draft
  renderQueue()
}

/**
 * `flow:agentBusy` 回的是 `{ busy: true }`，不是布尔值。
 * 早先这里直接 Boolean(r.data)，对象永远为真 —— 点「立即发送」就会先走一遍
 * abort，界面上出现「人按了暂停」。这里统一拆一层。
 */
function agentBusyOf(r) {
  const d = r && typeof r === 'object' && Object.prototype.hasOwnProperty.call(r, 'ok') ? r.data : r
  if (d && typeof d === 'object') return Boolean(d.busy)
  return Boolean(d)
}

/**
 * 立即发送：把这条从队列里拿出来，当场铺成用户气泡并直接发。
 *
 * 关键差别（用户 2026-12-10 的现场）：
 *   · 不再「先 pause 再发」——abort 走 silent，不往对话里塞「人按了暂停」；
 *   · 发出去之前就 appendMessage，对话框里立刻能看到这句话；
 *   · 这条已经出队，不会发完还挂在「1 条排队消息」里。
 * 如果主进程正忙，abort 后等它真的空闲再发；发失败才把这条放回队首。
 */
async function queueSendNow(q) {
  const at = QUEUE.indexOf(q)
  if (at < 0 || q.sending) return
  QUEUE.splice(at, 1)
  q.editing = false
  delete q.draft
  q.sending = true
  // 先把话铺进对话：不要等主进程、更不要等一轮跑完。
  appendMessage('user', q.text, '', null, false, q.images || [])
  renderQueue()
  let busy = state.agentBusy
  const sid = currentNovelSessionId()
  if (!busy) {
    try {
      busy = agentBusyOf(await api.agentBusy(state.projectId, sid))
    } catch { /* 问不到就按本地状态 */ }
  }
  if (busy) {
    toast('打断当前这一轮，马上发…')
    try {
      await api.agentAbort(state.projectId, { silent: true, sessionId: sid })
    } catch (e) {
      toast(String(e?.message || e), 'error')
    }
    // 等主进程真的空闲：abort 只是「请求停了」，工具收尾还要一会儿。
    for (let i = 0; i < 50; i += 1) {
      let b = false
      try {
        b = agentBusyOf(await api.agentBusy(state.projectId, sid))
      } catch { /* 问不到就继续等本地 pump */ }
      if (!b) break
      await new Promise((r) => setTimeout(r, 100))
    }
    stopBusyPoll()
    busyRestoredPid = ''
    state.agentBusy = false
    setStatus('待命', false)
    renderQueue()
    for (let i = 0; i < 80 && queuePumping; i += 1) await new Promise((r) => setTimeout(r, 100))
  }
  // abort / 重画可能把刚才那条乐观气泡擦掉；发之前补一次，别让「已经发出去了」
  // 在界面上看起来像没发。
  ensureUserEcho(q.text, q.images || [])
  const ok = await sendNow(q.text, false, q.images || [])
  if (ok) releaseAgentImages(q.images)
  if (!ok) {
    q.sending = false
    QUEUE.unshift(q)
    renderQueue()
  }
}

// 小说模式只有一个 Agent，不需要按 who 分拣（主界面那份要，因为有制作 + 剪辑师）。
const QUEUE = []
let queuePumping = false
// 刚发出去、还没进 history 的用户原话。refreshAfterRun 重画时用它把乐观气泡补回来。
let pendingUserEcho = ''
let pendingUserImages = []
let pendingUserAudio = null

async function sendNow(text, echo = true, images = [], audio = null) {
  // 多会话：记住这句话是发给哪条会话的 —— 跑到一半用户切走，收尾时别把新会话的忙碌状态清掉。
  const mySid = currentNovelSessionId()
  // 这句话还没进 history 之前，refreshAfterRun 重画时要靠它把气泡补回来。
  pendingUserEcho = String(text || '').trim()
  pendingUserImages = images
  pendingUserAudio = audio
  // 队列里发出来的话也要有用户气泡；直接 submit 的那条已经在外面画过了，
  // 传 echo=false 避免出现两条一模一样的消息。
  if (echo) appendMessage('user', text, '', null, false, images, audio ? { audio } : {})
  // 新一句话就是新的一步活：上一段已经做完的清单先收走，
  // 别让旧任务的 ☑ 一直挂在侧栏上（用户 2026-12-10 的现场）。
  if (state.projectId) {
    try { await api.capCall('tool-todo', 'clearDone', state.projectId) } catch { /* 清单包没开就算了 */ }
  }
  // 新一轮开始了：上一轮的过程标签清掉，从这一轮重新记（跟 app.js 同一条规矩）。
  TRACE_DONE.length = 0
  TRACE.length = 0
  state.agentBusy = true
  setStatus('正在想…', true)
  renderQueue()
  try {
    const send = agentSendOverride || api.agentSend
    const r = await send(state.projectId, text, agentImagePayload(images), mySid, audio)
    if (r && r.ok === false) throw new Error(r.error || '发送失败')
    return true
  } catch (e) {
    toast(e.message || '发送失败', 'error')
    /*
     * 发失败要让人看见这句话还在。
     *
     * 界面上的用户气泡是乐观画上去的：sendNow 一进来就把它铺进消息流，然后才
     * 等主进程。主进程那边拒了（「Agent 正在做上一步」最常见），这句话没进
     * history，refreshAfterRun() 一重画就没了 —— 用户看到的是「刚打完的字
     * 自己消失了」，只能重打一遍。
     *
     * 放回输入框而不是硬塞进 history：history 是 Agent 的记忆，里面混进一条
     * 从没被它读过的消息，下一轮它会以为「我说过了」。放回输入框，人一眼看得见、
     * 改两个字就能重发。
     */
    const box = $('#input')
    if (box && !box.value.trim()) {
      box.value = text
      try { box.focus() } catch { /* 输入框可能已被重画 */ }
    }
    return false
  } finally {
    if (currentNovelSessionId() === mySid) {
      state.agentBusy = false
      setStatus('待命', false)
    }
    try {
      await refreshAfterRun()
    } finally {
      pendingUserEcho = ''
      pendingUserImages = []
      pendingUserAudio = null
    }
    /*
     * 这一轮跑完，队列里可能还压着话 —— 必须在这里推一把。
     *
     * 只在 submit() 里调 queuePump 是不够的：用户是在 Agent 忙的时候把话塞进
     * 队列的，那时 submit 走的是「push 完就 return」那条路，根本到不了 pump；
     * 等这一轮结束时如果没人接，那几条就永远躺在队列里，界面上写着「2 条排队
     * 消息（这一轮跑完就发）」却再也不会发出去。
     *
     * 用 void 不 await：pump 里会再调 sendNow，而 sendNow 又要回到这里 ——
     * await 会互相等成死锁。queuePumping 标志保证同时只有一条 pump 在跑，
     * 所以这里 fire-and-forget 是安全的。
     */
    void queuePump()
  }
}

/** 一轮跑完：正文可能被它改过，重新读一遍，别让屏幕上留着旧稿。 */
async function refreshAfterRun() {
  capSide().refresh()
  try {
    const p = unwrap(await api.readProject(state.projectId))
    state.project = p
  } catch {
    /* 读不到就保持现状 */
  }
  try {
    const list = unwrap(await api.manuscriptList(state.projectId))
    state.chapters = list.chapters || []
    renderChapters()
    paintBookHead()
    // 它改的正好是当前这一章、而本地没有未保存改动 → 把新正文读进来
    if (!state.dirty && state.chapterId) {
      const r = unwrap(await api.manuscriptRead(state.projectId, state.chapterId))
      if (String(r.text || '') !== state.text) {
        state.text = r.text || ''
        $('#ch-text').value = state.text
        paintStat()
      }
    }
  } catch {
    /* 忽略 */
  }
  // 大纲/设定/资料库也是它在写的（2026-12-09 用户 m41917：它说把后面几十章章纲都补全了，
  // 界面里却看不到 —— doc 是开书时读一次就缓存的，它写完盘这边从来没重读过）。
  // 每轮跑完重读一次，导航和当前那一格一起重画；正在输入时不重画，免得把字冲掉。
  try {
    state.doc = null
    await ensureDoc()
    paintOutlineNav()
    paintOtherNav()
    const ae = document.activeElement
    const typing = Boolean(ae && ae.closest && ae.closest('#outline-body, #other-body') && /^(INPUT|TEXTAREA)$/.test(ae.tagName))
    if (!typing && (state.view === 'outline' || state.view === 'other')) renderDocPane()
  } catch {
    /* 读不到就保持现状 */
  }
  // 多会话：会话标题 / 条数 / 运行状态跟着刷新
  await loadNovelSessions().catch(() => {})
  // 历史附件路径以 agentState 为准（绝对路径）：project.json 里是相对路径，
  // 直接渲染会让语音/图片气泡的 manju:// 地址拼成相对路径、取不到文件。
  try {
    const st = unwrap(await api.agentState(state.projectId))
    if (Array.isArray(st?.history)) applyNovelAgentState(st)
  } catch { /* 拉不到就用项目里那份 */ }
  renderMessages()
}

async function queuePump() {
  if (queuePumping) return
  queuePumping = true
  try {
    /*
     * while 里不要再判 state.agentBusy：走到这里说明上一轮已经结束了。
     * 真正的重入保护是上面那个 queuePumping，它保证同一时刻只有一条泵在跑。
     */
    while (true) {
      // 多会话：只发当前会话排着的话；别的会话的留在队里，切过去再发。
      const sid = currentNovelSessionId()
      const at = QUEUE.findIndex((q) => String(q.sessionId || '') === sid)
      if (at < 0) break
      // 先出队再发：sendNow 会一直等到这一轮跑完，期间如果还留在 QUEUE 里，
      // 界面就会显示「这条还在排队」，而 Agent 其实已经在想它了。
      const [item] = QUEUE.splice(at, 1)
      if (!item) break
      item.sending = true
      renderQueue()
      const ok = await sendNow(item.text, true, item.images || [])
      if (ok) releaseAgentImages(item.images)
      if (!ok) {
        // 发失败就放回原位，别悄悄吞掉用户的话
        item.sending = false
        QUEUE.splice(Math.min(at, QUEUE.length), 0, item)
        renderQueue()
        break
      }
      renderQueue()
    }
  } finally {
    queuePumping = false
    renderQueue()
  }
}

function queuePush(text, images = []) {
  const t = String(text || '').trim()
  if (!t && !images.length) return
  QUEUE.push({ text: t, images, sessionId: currentNovelSessionId() })
  renderQueue()
}

/** 发一条：忙就排队，不忙就直接发。 */
/**
 * 发送语音（2026-12-25）：输入框里已打的字 + 引用 + 这段语音一起交给 Agent。
 * 和文字发送共用 sendNow；忙时直接挡（语音不排队），返回 true 才关掉试听条。
 */
async function sendVoiceClip(clip) {
  if (!state.projectId) {
    toast('先选一本书再发语音', 'error')
    return false
  }
  if (state.agentBusy) {
    toast('它正在写，等这一轮结束再发语音；急着说可以先转成文字排队', 'warn')
    return false
  }
  const input = $('#input')
  const typed = String(input?.value || '').trim()
  const refs = composerRefs?.takeRefs?.() || ''
  const text = [typed, refs].filter(Boolean).join('\n\n')
  if (input) input.value = ''
  const payload = {
    dataBase64: clip.dataBase64,
    mimeType: clip.mimeType || 'audio/wav',
    name: clip.name || 'voice.wav',
    durationSec: Number(clip.durationSec) || 0,
  }
  appendMessage('user', text, '', null, false, [], { audio: payload })
  // 不 await 整轮跑完：先立忙碌防连点，sendNow 自己负责状态栏与失败回填。
  state.agentBusy = true
  renderQueue()
  void sendNow(text, false, [], payload)
  return true
}

async function submit() {
  const input = $('#input')
  const images = agentImageComposer?.take() || []
  const typed = String(input.value || '').trim()
  if (!typed && !images.length) return
  if (!state.projectId) {
    agentImageComposer?.restore(images)
    return toast('先选一本书', 'error')
  }
  const refs = composerRefs?.takeRefs?.() || ''
  const text = [typed, refs].filter(Boolean).join('\n\n') || '请查看我附上的图片，并根据图片内容回应。'
  input.value = ''
  if (state.agentBusy) {
    queuePush(text, images)
    return
  }
  appendMessage('user', text, '', null, false, images)
  const ok = await sendNow(text, false, images)
  if (ok) releaseAgentImages(images)
  else agentImageComposer?.restore(images)
  await queuePump()
}

// ------------------------------------------------------------------ 事件

const AGENT_MODES = [
  ['step', '每步问我', '每步问我：它每做一件事都停下来让你看一眼'],
  ['auto', '半自动', '半自动：改字的动作不再问你；花钱的仍然停下来等你'],
  ['full', '全自动', '全自动：一路做到底不再问'],
]

function syncAgentMode() {
  const b = $('#agent-mode')
  if (!b) return
  const m = AGENT_MODES.find((x) => x[0] === agentMode) || AGENT_MODES[0]
  b.value = m[0]
  b.title = m[2]
}

const DRAFT_TARGETS = [
  ['commit', '落库', '落库：它写的东西直接进正文/蓝图，立刻生效'],
  ['candidate', '候选', '候选：只把字写在这里给你看，不落库；点「采用」才真写进去'],
]

function syncDraftTarget() {
  const b = $('#draft-target')
  if (!b) return
  const t = DRAFT_TARGETS.find((x) => x[0] === draftTarget) || DRAFT_TARGETS[0]
  b.value = t[0]
  b.title = t[2]
}

// ---------------------------------------------------------------- 选谁来写
//
// 跟短剧模式那个下拉是同一套 DOM/样式（.who-switch / .who-current / .who-menu），
// 只是数据只取 runner === 'novel' 的预设 —— 剪辑师和制作 Agent 在小说模式里
// 没有意义，列出来只会让人以为自己点错了模式。
//
// 「现在选的是谁」按 runner 分开存（core/agent-presets.js 的 activeByRunner）：
// 在这儿换一个写作人格，不会把短剧模式的「制作 Agent」顶掉。

const PRESET_RUNNER = 'novel'

async function loadPresets() {
  try {
    const r = unwrap(await api.presetList(PRESET_RUNNER))
    state.presets = r || { active: '', items: [] }
  } catch {
    state.presets = state.presets || { active: '', items: [] }
  }
  // 专家包（小说模式专属；短剧装的那些不会出现在这里，2026-12-19）
  try {
    const ex = unwrap(await api.expertList('novel'))
    state.experts = ex || { active: '', items: [] }
  } catch {
    state.experts = state.experts || { active: '', items: [] }
  }
  paintWho()
  return state.presets
}

/** 把「现在是谁」写进按钮，并重画菜单。 */
function paintWho() {
  const items = state.presets?.items || []
  const expertItems = state.experts?.items || []
  const exCur = expertItems.find((x) => x.id === state.experts?.active)
  const cur = items.find((p) => p.id === state.presets?.active)
  const nameEl = $('#who-current-name')
  // 专家包选中时显示专家名；不选专家才是预设名。
  if (nameEl) nameEl.textContent = exCur?.name || cur?.name || '小说家'
  const presetActiveId = exCur ? '' : state.presets?.active

  const menu = $('#who-menu')
  if (!menu) return
  menu.replaceChildren()
  if (expertItems.length) {
    menu.appendChild(el('div', 'who-menu-empty', '专家包（小说）· 选哪个用哪个'))
    for (const x of expertItems) {
      const on = x.id === state.experts?.active
      const b = el('button', `who-item who-expert${on ? ' active' : ''}`)
      b.type = 'button'
      b.setAttribute('role', 'option')
      b.setAttribute('aria-selected', on ? 'true' : 'false')
      b.appendChild(el('span', 'who-item-name', `${x.name} · ${x.expertType === 'team' ? `专家团 ${x.memberCount} 人` : '专家'}`))
      const desc = x.profession || x.description || ''
      if (desc) b.appendChild(el('span', 'who-item-desc', desc))
      b.onclick = () => {
        closeWhoMenu()
        pickExpert(x.id)
      }
      menu.appendChild(b)
    }
  }
  if (!items.length) {
    menu.appendChild(el('div', 'who-menu-empty', '还没读到写作人格'))
  } else {
    for (const p of items) {
      const on = p.id === presetActiveId
      const b = el('button', `who-item${on ? ' active' : ''}`)
      b.type = 'button'
      b.setAttribute('role', 'option')
      b.setAttribute('aria-selected', on ? 'true' : 'false')
      b.appendChild(el('span', 'who-item-name', p.name + (p.builtin ? '' : ' · 自建')))
      if (p.description) b.appendChild(el('span', 'who-item-desc', p.description))
      b.onclick = () => {
        closeWhoMenu()
        pickPreset(p.id)
      }
      menu.appendChild(b)
    }
  }
  // 底部这条不是摆设：光有名单没有入口，人想加一个自己的写作人格得自己猜
  // 去设置页找；写在这儿等于把路指出来。
  const foot = el('button', 'who-menu-foot', '＋ 加一个写作人格…（设置 → Agent 预设）')
  foot.type = 'button'
  foot.onclick = () => {
    closeWhoMenu()
    openSettings()
  }
  menu.appendChild(foot)
}

function openWhoMenu() {
  const m = $('#who-menu')
  const b = $('#who-current')
  if (!m || !b) return
  m.hidden = false
  b.setAttribute('aria-expanded', 'true')
}

function closeWhoMenu() {
  const m = $('#who-menu')
  const b = $('#who-current')
  if (!m || !b) return
  m.hidden = true
  b.setAttribute('aria-expanded', 'false')
}

function toggleWhoMenu() {
  const m = $('#who-menu')
  if (!m) return
  if (m.hidden) openWhoMenu()
  else closeWhoMenu()
}

/**
 * 换一个写作人格。
 *
 * 先让主进程记住再改界面 —— 顺序反过来的话，存盘失败时界面已经在骗人了
 * （写着「换好了」，下次开软件还是原来那位）。
 *
 * 不用重新加载项目：人设是每次 askModel 现读的（promptFileForRunner），
 * 下一句话就用新人格，历史对话照旧留着。
 */
async function pickPreset(id) {
  try {
    unwrap(await api.presetSetActive(id))
  } catch (e) {
    toast(`换不了这个人：${e.message}`, 'error')
    return
  }
  // 选了预设 = 不再用专家包（「选哪个用哪个，不选就是不用」；2026-12-19）。
  if (state.experts?.active) {
    try { await api.expertSetActive('novel', '') } catch { /* 清不掉也不挡换预设 */ }
  }
  await loadPresets()
  const p = (state.presets.items || []).find((x) => x.id === id)
  toast(`换成「${p?.name || id}」了`)
}

/** 选一个专家包（小说模式）：主进程记下 active，右栏「谁在干活」与菜单跟着重画。 */
async function pickExpert(id) {
  try {
    unwrap(await api.expertSetActive('novel', id))
  } catch (e) {
    toast(`切不了专家包：${e.message}`, 'error')
    return
  }
  await loadPresets()
  const ex = (state.experts?.items || []).find((x) => x.id === id)
  toast(`已切换到专家包「${ex?.name || id}」，下一轮对话生效`)
}

// ------------------------------------------------------------------ 切回页面恢复运行状态
//
// 小说模式 ↔ 短剧模式是同一窗口整页换页（location.replace），页面一换渲染层的
// 状态全没了，可主进程里的 agentRuns 还在跑。回来时不问一句主进程，界面就显示
// 「待命」、暂停按钮不亮，再点发送还会被主进程以「Agent 正在做上一步」拒掉。
//
// 所以进书（loadAgentState）时按项目查一次 flow:agentBusy(id)：
//   · 在跑 → 恢复成「正在工作…」，对话框里挂一条可见提示，后续事件照常收尾；
//   · 换页期间的事件可能已经丢了 → 再加一个 2.5 秒的轻量轮询，主进程说空闲了
//     就归位并 refreshAfterRun() 把最新历史拉回来。
const BUSY_POLL_MS = 2500
const RESUMED_BUSY_KEY = 'resumed-busy'
let busyPollTimer = 0
let busyPollPid = ''
let busyPollSid = ''
let busyPollFails = 0
// 当前这份忙碌是「切回来恢复出来的」——只有它需要在 idle/轮询归位时补一次拉历史。
let busyRestoredPid = ''

function stopBusyPoll() {
  if (busyPollTimer) clearTimeout(busyPollTimer)
  busyPollTimer = 0
  busyPollPid = ''
  busyPollSid = ''
  busyPollFails = 0
}

/** 恢复提示只是「切回来那一瞬间」的占位，真事件一到就摘掉，别一直挂在过程条里。 */
function dropResumedTrace() {
  for (let i = TRACE.length - 1; i >= 0; i--) {
    if (TRACE[i].key === RESUMED_BUSY_KEY) TRACE.splice(i, 1)
  }
}

function startBusyPoll(pid, sid = String(state.activeSessionId || 'main')) {
  stopBusyPoll()
  if (!pid) return
  busyPollPid = pid
  busyPollSid = String(sid || '')
  const curSid = () => String(state.activeSessionId || 'main')
  const tick = async () => {
    busyPollTimer = 0
    if (busyPollPid !== pid || state.projectId !== pid) return
    if (busyPollSid !== curSid()) return stopBusyPoll()
    let busy = true
    try {
      busy = agentBusyOf(await api.agentBusy(pid, busyPollSid))
      busyPollFails = 0
    } catch {
      // 问不到先当还忙；连着失败几次就别再问了，免得后台一直空转
      busyPollFails += 1
      if (busyPollFails >= 4) return stopBusyPoll()
    }
    if (busyPollPid !== pid || state.projectId !== pid) return
    if (busyPollSid !== curSid()) return stopBusyPoll()
    if (busy) {
      busyPollTimer = setTimeout(tick, BUSY_POLL_MS)
      return
    }
    stopBusyPoll()
    if (state.projectId === pid) busyRestoredPid = ''
    if (!state.agentBusy) return
    state.agentBusy = false
    dropResumedTrace()
    settleTrace()
    setStatus('待命', false)
    renderQueue()
    const box = $('#nm-messages')
    if (box) repaintTrace(box, lastReply(box))
    try { await refreshAfterRun() } catch { /* 拉不到就算了 */ }
    void queuePump()
  }
  busyPollTimer = setTimeout(tick, BUSY_POLL_MS)
}

/**
 * 回到小说模式 / 换书后问一句主进程：这本书的 Agent 现在还在跑吗？
 * 在跑就把状态条、暂停按钮、过程提示都恢复成「正在工作…」。
 */
async function restoreAgentBusy() {
  stopBusyPoll()
  const pid = state.projectId
  if (!pid || typeof api.agentBusy !== 'function') return false
  const sid = String(state.activeSessionId || 'main')
  let busy = false
  try {
    busy = agentBusyOf(await api.agentBusy(pid, sid))
  } catch {
    return false
  }
  // 等回话这一会儿又换书 / 切页 / 切会话了：这个结果不属于眼前这条会话
  if (state.projectId !== pid || String(state.activeSessionId || 'main') !== sid) return false
  if (!busy) return false
  state.agentBusy = true
  busyRestoredPid = pid
  setStatus('正在工作…', true)
  renderQueue()
  const box = $('#nm-messages')
  if (box) {
    dropResumedTrace()
    pushTrace({
      key: RESUMED_BUSY_KEY,
      state: 'doing',
      kind: 'think',
      text: '正在工作…（切回页面，它还在跑）',
    })
    repaintTrace(box)
  }
  startBusyPoll(pid, sid)
  return true
}

// ------------------------------------------------------------------ 多会话（2026-12-21）
//
// 和短剧模式同一套口径：活动会话在 project.agent 根上，其它会话在 project.agent.sessions；
// 右栏头部下面一条会话条，点开浮层列表（切换 / 改名 / 删除），右边「＋ 新会话」。
function currentNovelSessionId() {
  return String(state.activeSessionId || state.project?.agent?.activeSessionId || 'main')
}

function novelSessionLabelOf(id) {
  const hit = (state.sessions || []).find((s) => String(s.id) === String(id))
  if (hit?.title) return hit.title
  if (state.project?.agent?.activeSessionId && String(id) === String(state.project.agent.activeSessionId)) {
    return state.project.agent.sessionTitle || '新会话'
  }
  return '新会话'
}

function isNovelSessionBusy(id) {
  return (state.sessionRunning || []).map(String).includes(String(id || ''))
}

function fmtNovelSessTime(ms) {
  const n = Number(ms) || 0
  if (!n) return ''
  const d = new Date(n)
  const now = new Date()
  const p = (x) => String(x).padStart(2, '0')
  if (d.toDateString() === now.toDateString()) return `${p(d.getHours())}:${p(d.getMinutes())}`
  return `${d.getMonth() + 1}-${p(d.getDate())}`
}

/** 把主进程返回的 agentState 应用到当前界面（切换 / 新建 / 删除后共用）。 */
function applyNovelAgentState(st) {
  if (!st || !state.project) return
  const cur = state.project.agent || {}
  state.project.agent = {
    ...cur,
    history: Array.isArray(st.history) ? st.history : [],
    pending: st.pending ?? null,
    mode: st.mode ?? cur.mode,
    draftTarget: st.draftTarget ?? cur.draftTarget,
    progress: st.progress ?? null,
    turns: st.turns ?? cur.turns,
    sessionTitle: st.sessionTitle || '',
    activeSessionId: st.activeSessionId || st.sessionId || cur.activeSessionId || 'main',
  }
  state.activeSessionId = String(st.sessionId || st.activeSessionId || state.project.agent.activeSessionId || 'main')
  if (Array.isArray(st.sessions)) state.sessions = st.sessions
  if (Array.isArray(st.running)) state.sessionRunning = st.running
  state.modelLabel = st.modelLabel || state.modelLabel || ''
  agentMode = st.mode || agentMode
  draftTarget = st.draftTarget === 'candidate' ? 'candidate' : 'commit'
  syncAgentMode()
  syncDraftTarget()
}

function syncNovelSessBar() {
  const bar = $('#nm-sess-bar')
  if (!bar) return
  const show = Boolean(state.projectId)
  bar.hidden = !show
  if (!show) { closeNovelSessMenu(); return }
  const sid = currentNovelSessionId()
  const title = $('#nm-sess-title')
  if (title) title.textContent = novelSessionLabelOf(sid)
  const busy = isNovelSessionBusy(sid)
  const pending = Boolean(state.project?.agent?.pending)
  const stEl = $('#nm-sess-state')
  if (stEl) {
    stEl.textContent = busy ? '运行中' : pending ? '待确认' : ''
    stEl.className = 'sess-state' + (busy ? ' run' : pending ? ' wait' : '')
  }
  const cur = $('#nm-sess-current')
  if (cur) {
    cur.classList.toggle('busy', busy)
    cur.setAttribute('aria-expanded', $('#nm-sess-menu') && !$('#nm-sess-menu').hidden ? 'true' : 'false')
  }
}

function closeNovelSessMenu() {
  const menu = $('#nm-sess-menu')
  if (menu) menu.hidden = true
  const cur = $('#nm-sess-current')
  if (cur) cur.setAttribute('aria-expanded', 'false')
}

function renderNovelSessMenu() {
  const menu = $('#nm-sess-menu')
  if (!menu) return
  menu.innerHTML = ''
  const list = Array.isArray(state.sessions) ? state.sessions : []
  const activeId = currentNovelSessionId()
  const head = el('div', 'sess-menu-head')
  head.appendChild(el('span', 'sess-menu-title', `会话（${list.length}）`))
  menu.appendChild(head)
  const box = el('div', 'sess-list')
  for (const s of list) {
    const running = isNovelSessionBusy(s.id)
    const row = el('div', `sess-item${String(s.id) === activeId ? ' active' : ''}${running ? ' running' : ''}`)
    row.dataset.id = s.id
    row.appendChild(el('span', 'sess-dot' + (running ? ' run' : s.hasPending ? ' wait' : '')))
    const bits = []
    if (running) bits.push('运行中')
    else if (s.hasPending) bits.push('待确认')
    if (s.messageCount) bits.push(`${s.messageCount} 条`)
    if (s.updatedAt) bits.push(fmtNovelSessTime(s.updatedAt))
    const main = el('button', 'sess-main')
    main.type = 'button'
    main.title = s.preview ? `${s.title || '新会话'}\n${s.preview}` : (s.title || '新会话')
    main.appendChild(el('span', 'sess-item-title', s.title || '新会话'))
    main.appendChild(el('span', 'sess-item-meta', bits.join(' · ') || '空会话'))
    main.onclick = () => { closeNovelSessMenu(); if (String(s.id) !== activeId) void switchNovelSession(s.id) }
    row.appendChild(main)
    const ren = el('button', 'sess-act', '改')
    ren.type = 'button'
    ren.title = '重命名这个会话'
    ren.onclick = (e) => { e.stopPropagation(); void renameNovelSession(s.id, s.title) }
    row.appendChild(ren)
    const del = el('button', 'sess-act danger', '删')
    del.type = 'button'
    del.title = running ? '正在跑，先暂停再删' : '删除这个会话'
    del.disabled = running
    del.onclick = (e) => { e.stopPropagation(); void deleteNovelSession(s.id, s.title) }
    row.appendChild(del)
    box.appendChild(row)
  }
  menu.appendChild(box)
}

function toggleNovelSessMenu() {
  const menu = $('#nm-sess-menu')
  if (!menu) return
  if (menu.hidden) { renderNovelSessMenu(); menu.hidden = false }
  else menu.hidden = true
  syncNovelSessBar()
}

async function loadNovelSessions() {
  const pid = state.projectId
  if (!pid) { state.sessions = []; state.sessionRunning = []; syncNovelSessBar(); return }
  try {
    const r = unwrap(await api.agentSessions(pid))
    if (r) {
      state.sessions = Array.isArray(r.sessions) ? r.sessions : []
      state.activeSessionId = String(r.activeId || state.activeSessionId || 'main')
      state.sessionRunning = Array.isArray(r.running) ? r.running : []
    }
  } catch { /* 拉不到保持现状 */ }
  syncNovelSessBar()
  if ($('#nm-sess-menu') && !$('#nm-sess-menu').hidden) renderNovelSessMenu()
}

let novelSessionsTimer = 0
function refreshNovelSessionsSoon() {
  clearTimeout(novelSessionsTimer)
  novelSessionsTimer = setTimeout(() => { loadNovelSessions().catch(() => {}) }, 350)
}

function markNovelSessionIdle(sid = currentNovelSessionId()) {
  state.sessionRunning = (state.sessionRunning || []).filter((x) => String(x) !== String(sid))
  syncNovelSessBar()
  refreshNovelSessionsSoon()
}

async function switchNovelSession(sid) {
  const pid = state.projectId
  const target = String(sid || '')
  if (!pid || !target || target === currentNovelSessionId()) return
  try {
    const st = unwrap(await api.agentSessionSwitch(pid, target))
    stopBusyPoll()
    busyRestoredPid = ''
    state.agentBusy = false
    applyNovelAgentState(st)
    state.activeSessionId = target
    TRACE.length = 0
    TRACE_DONE.length = 0
    pendingUserEcho = ''
    pendingUserImages = []
    const busy = isNovelSessionBusy(target)
    const pending = Boolean(state.project?.agent?.pending)
    setStatus(busy ? '正在工作…' : pending ? '等你点头' : '待命', busy)
    renderMessages()
    renderQueue()
    syncNovelSessBar()
    if (busy) restoreAgentBusy().catch(() => {})
    loadNovelSessions().catch(() => {})
  } catch (e) {
    toast(String(e?.message || e), 'error')
  }
}

async function newNovelSession() {
  const pid = state.projectId
  if (!pid) return toast('先从书架打开一本书', 'warn')
  try {
    const st = unwrap(await api.agentSessionNew(pid, {}))
    stopBusyPoll()
    busyRestoredPid = ''
    state.agentBusy = false
    applyNovelAgentState(st)
    TRACE.length = 0
    TRACE_DONE.length = 0
    pendingUserEcho = ''
    pendingUserImages = []
    setStatus('待命', false)
    renderMessages()
    renderQueue()
    syncNovelSessBar()
    toast('已开一个新会话', 'info')
    try { $('#input')?.focus?.() } catch { /* 输入框可能不在 */ }
    loadNovelSessions().catch(() => {})
  } catch (e) {
    toast(String(e?.message || e), 'error')
  }
}

async function renameNovelSession(sid, curTitle) {
  const pid = state.projectId
  if (!pid) return
  const next = await askLongText({ title: '重命名会话', hint: '只是改个名字，对话内容不变。', value: curTitle || '', okText: '保存' })
  if (next == null) return
  const clean = String(next).replace(/\s+/g, ' ').trim().slice(0, 60)
  if (!clean) return toast('名字不能为空', 'warn')
  try {
    unwrap(await api.agentSessionRename(pid, sid, clean))
    if (String(sid) === currentNovelSessionId() && state.project?.agent) state.project.agent.sessionTitle = clean
    await loadNovelSessions()
    syncNovelSessBar()
    if ($('#nm-sess-menu') && !$('#nm-sess-menu').hidden) renderNovelSessMenu()
  } catch (e) {
    toast(String(e?.message || e), 'error')
  }
}

async function deleteNovelSession(sid, title) {
  const pid = state.projectId
  if (!pid) return
  if (isNovelSessionBusy(sid)) return toast('这个会话还在跑，先暂停再删', 'warn')
  const wasActive = String(sid) === currentNovelSessionId()
  const ok = await askConfirm({
    title: `删除会话「${title || '新会话'}」？`,
    body: '会删掉这条会话的全部对话记录；正文、章节、大纲、设定一个都不动。删了找不回来。',
    okText: '删除',
    danger: true,
  })
  if (!ok) return
  try {
    const st = unwrap(await api.agentSessionDelete(pid, sid))
    if (wasActive) {
      stopBusyPoll()
      busyRestoredPid = ''
      applyNovelAgentState(st)
      TRACE.length = 0
      TRACE_DONE.length = 0
      state.agentBusy = isNovelSessionBusy(state.activeSessionId)
      setStatus(state.agentBusy ? '正在工作…' : (state.project?.agent?.pending ? '等你点头' : '待命'), state.agentBusy)
      renderMessages()
      renderQueue()
    }
    syncNovelSessBar()
    loadNovelSessions().catch(() => {})
    toast('会话已删除', 'info')
  } catch (e) {
    toast(String(e?.message || e), 'error')
  }
}

async function loadAgentState() {
  // 换书 / 重进页面：上一本书的轮询、忙碌标记先清干净，下面按新项目重新问
  stopBusyPoll()
  state.agentBusy = false
  busyRestoredPid = ''
  renderQueue()
  if (!state.projectId) return
  state.sessions = []
  state.sessionRunning = []
  state.activeSessionId = String(state.project?.agent?.activeSessionId || 'main')
  syncNovelSessBar()
  try {
    const st = unwrap(await api.agentState(state.projectId))
    state.modelLabel = st?.modelLabel || state.modelLabel || ''
    agentMode = st?.mode || 'step'
    syncAgentMode()
    draftTarget = st?.draftTarget === 'candidate' ? 'candidate' : 'commit'
    syncDraftTarget()
    // 多会话：活动会话 / 会话清单 / 正在跑的会话
    state.activeSessionId = String(st?.sessionId || st?.activeSessionId || state.project?.agent?.activeSessionId || 'main')
    if (Array.isArray(st?.sessions)) state.sessions = st.sessions
    if (Array.isArray(st?.running)) state.sessionRunning = st.running
    syncNovelSessBar()
    if (Array.isArray(st?.tools)) {
      for (const t of st.tools) TOOL_LABEL[t.name] = t.label || t.name
    }
    // 历史存档：主进程会把 .agent-compact.json 里的摘要头补回 history。
    // 打开书时用的是 project.json 的原始 history（没有这些头），这里合并一次，
    // 否则对话最上面永远看不到「最早那几段」的入口。
    if (Array.isArray(st?.history) && state.project) {
      state.project.agent = {
        ...(state.project.agent || {}),
        history: st.history,
        pending: st.pending ?? state.project.agent?.pending ?? null,
      }
    }
    setStatus(st?.pending ? '等你点头' : '待命', false)
    // 主进程可能还在跑上一步（从短剧页切回来 / 整页重载后重新进书）
    await restoreAgentBusy()
  } catch {
    /* 拉不到就按默认 */
  }
}

function bindAgentEvents() {
  if (!api.onAgentEvent) return
  api.onAgentEvent(async (e) => {
    if (e.who === 'editor') return // 剪辑师属于短剧模式，这里不看
    // 事件带 projectId：不是这本书的（比如短剧 Agent）就别画进这本的对话
    if (e.projectId && state.projectId && String(e.projectId) !== String(state.projectId)) return
    // 多会话（2026-12-21）：不是当前会话的事件不画进屏幕，只更新会话条 / 列表里的运行状态
    const evSid = String(e.sessionId || '')
    if (evSid) {
      if (evSid !== currentNovelSessionId()) {
        if (e.type === 'thinking' || e.type === 'tool-pick') {
          if (!isNovelSessionBusy(evSid)) state.sessionRunning = [...(state.sessionRunning || []), evSid]
          syncNovelSessBar()
          refreshNovelSessionsSoon()
        } else if (e.type === 'need-confirm') {
          toast(`另一个会话在等你点头：${novelSessionLabelOf(evSid)}`, 'warn')
          refreshNovelSessionsSoon()
        } else if (e.type === 'idle' || e.type === 'reply' || e.type === 'aborted' || e.type === 'error') {
          state.sessionRunning = (state.sessionRunning || []).filter((x) => String(x) !== evSid)
          syncNovelSessBar()
          refreshNovelSessionsSoon()
        }
        return
      }
      if (e.type === 'thinking' || e.type === 'tool-pick') {
        if (!isNovelSessionBusy(evSid)) state.sessionRunning = [...(state.sessionRunning || []), evSid]
        syncNovelSessBar()
      }
    }
    const box = $('#nm-messages')
    if (!box) return
    box.querySelector('.welcome')?.remove()

    // 专家团成员车道的进度（stage==='member'）只当进度看：就算事件形状再怪，也绝不能被
    // 下面的 reply / aborted / idle 分支接走 —— 那会把 agentBusy 清成 false（那一轮其实
    // 还在跑），之后的输入不走排队、直接发主进程被「正在做上一步」挡回来（2026-12-20 报障）。
    if (e.stage === 'member') {
      const msg = String(e.text || e.message || '').trim()
      if (msg) {
        setStatus(msg, true)
        traceSummary(msg)
        repaintTrace(box)
      }
      return
    }

    // 另一块屏（手机 / 另一个窗口）发了消息：重画一遍历史，不然只看到「正在思考」看不到人说的话。
    // 自己发的也不怕重复：renderMessages 按 history 重画，pendingUserEcho 会跳过同一句。
    if (e.type === 'user-message') {
      await refreshAfterRun()
      return
    }

    if (e.type === 'thinking') {
      dropResumedTrace()
      // 不限步数时主进程发 Infinity —— 只报当前步，别拼出「第 3/Infinity 步」。
      const cap = Number(e.maxSteps)
      const label = e.routeRetry
        ? String(e.text || '正在切换路由组候选')
        : Number.isFinite(cap) && cap > 0
          ? `正在思考（第 ${e.step}/${cap} 步）`
          : `正在思考（第 ${e.step} 步）`
      setStatus(label, true)
      pushTrace({ key: 'think-live', state: 'doing', kind: 'think', text: label })
      repaintTrace(box)
      return
    }

    if (e.type === 'tool-pick') {
      dropResumedTrace()
      setStatus(`正在：${stepTitle(e)}`, true)
      settleTrace()
      pushTrace({
        key: `tool-${TRACE.length}`,
        state: 'doing',
        kind: isSkillStep(e) ? 'skill' : 'tool',
        text: pickLabel(e),
      })
      repaintTrace(box)
      return
    }

    if (e.type === 'tool-done') {
      for (let i = TRACE.length - 1; i >= 0; i--) {
        if (TRACE[i].state === 'doing') {
          TRACE[i].state = e.ok === false ? 'bad' : 'done'
          // 摘要是「这一步做成了什么」。读 skill 时主进程回的摘要就是 skill 名，
          // 而标签本身已经写着「加载 skill：<名>」—— 再挂一遍就是同一个名字
          // 在窄栏里排两行。
          //
          // 早先这里判的是 text.includes(sum)，可摘要前缀是「skill · 」，名字前面
          // 还挂着标签本身，永远比不中 → 照样重复。现在把摘要拆成词逐个看：
          // 只要摘要里的实词已经出现在标签里，就整条不挂。
          const sum = String(e.summary || '').replace(/\n+/g, ' ').trim()
          if (sum) {
            const bare = sum.replace(/^skill\s*[·:：-]\s*/i, '').trim()
            const label = String(TRACE[i].text || '')
            const dup = label.includes(sum) || (bare && label.includes(bare))
            if (!dup) TRACE[i].summary = sum
            else if (bare && bare !== sum) TRACE[i].summary = '' // 只留名字的部分已经被标签说过
          }
          break
        }
      }
      repaintTrace(box)
      // 候选模式：东西没落库，摊一张卡出来等作者点「采用」。
      // 这时候**不能**去读正文 —— 一读就会把没改过的旧正文刷上来，
      // 作者会以为「它写失败了」。
      if (e.candidate) {
        appendCandidateCard(e.candidate)
        return
      }
      // 写正文的工具跑完，立刻把这一章读回来 —— 不然作者会以为没写进去
      if (e.ok !== false && /manuscript|chapter/.test(String(e.tool || ''))) {
        await refreshAfterRun()
      }
      return
    }

    if (e.type === 'progress') {
      const msg = String(e.progressText || e.message || e.text || '')
      if (msg) {
        setStatus(msg, true)
        traceSummary(msg)
        repaintTrace(box)
      }
      return
    }

    if (e.type === 'context') {
      // 折叠 / 裁掉 / 压缩失败都要说出来（同短剧主窗口）。
      const txt = String(e.text || '').trim()
      if (txt) {
        pushTrace({
          key: `ctx:${e.action || 'change'}`,
          state: e.action === 'failed' ? 'bad' : 'wait',
          kind: 'ctx',
          text: txt,
        })
        setStatus(txt, false)
        repaintTrace(box)
      }
      return
    }

    if (e.type === 'need-confirm') {
      dropResumedTrace()
      setStatus('等你点头', false)
      markNovelSessionIdle()
      settleTrace()
      pushTrace({ key: 'wait', state: 'wait', kind: 'wait', text: '等你点头：它停在这儿了' })
      await refreshAfterRun()
      // 刷新会把历史重画一遍，pending 那张可点的卡就在重画里出现。
      // 指针指向最后一条消息，别让它挂在页面中间。
      repaintTrace(box, lastReply(box))
      box.scrollTop = box.scrollHeight
      return
    }

    if (e.type === 'reply') {
      // 一轮真的说完了：忙碌状态就地归位，别等 idle / sendNow finally 那一步
      // （切回页面恢复出来的那一轮没有 sendNow 在本页等返回值）。
      stopBusyPoll()
      busyRestoredPid = ''
      dropResumedTrace()
      archiveTrace()
      appendMessage('assistant', e.text || '', e.thought, e.options)
      repaintTrace(box, lastReply(box))
      setStatus('待命', false)
      state.agentBusy = false
      renderQueue()
      markNovelSessionIdle()
      await refreshAfterRun()
      return
    }

    if (e.type === 'error') {
      dropResumedTrace()
      settleTrace()
      archiveTrace()
      toast(e.message || '出错了', 'error')
      setStatus('出错了', false)
      repaintTrace(box)
      return
    }

    if (e.type === 'aborted') {
      // 人自己按的暂停。标签定格成灰、写一句停在哪，不用红字吓人；
      // 已经写好的正文一个字都没动，所以这里也不重画正文。
      stopBusyPoll()
      busyRestoredPid = ''
      dropResumedTrace()
      settleTrace('已暂停')
      archiveTrace()
      pushTrace({ key: 'stop', state: 'bad', kind: 'tool', text: '已暂停 · 停在这一步，写好的都留着' })
      repaintTrace(box)
      setStatus('已暂停', false)
      // 本地忙碌标记也要归位：sendNow 的 finally 要等 IPC 那条长连接返回才跑到，
      // 而有些工具（出图轮询、子进程）不理会中断，能拖好几分钟。不在这里松手，
      // 暂停按钮就一直停在「正在停…」且点不动。
      state.agentBusy = false
      renderQueue()
      markNovelSessionIdle()
      await refreshAfterRun()
      return
    }

    if (e.type === 'idle') {
      // 主进程那一轮已经退出（runOnce 的 finally 推的）。它比 IPC 返回值早，
      // 用它把界面先放开，别让人对着「正在停…」干等。
      stopBusyPoll()
      const wasRestored = Boolean(busyRestoredPid) && busyRestoredPid === state.projectId
      busyRestoredPid = ''
      dropResumedTrace()
      if (state.agentBusy) {
        state.agentBusy = false
        settleTrace()
        setStatus('待命', false)
        renderQueue()
        markNovelSessionIdle()
        const box = $('#nm-messages')
        if (box) repaintTrace(box, lastReply(box))
        // 恢复出来的那一轮：中途事件可能在换页时丢了，结局得自己拉回来
        if (wasRestored) {
          try { await refreshAfterRun() } catch { /* 拉不到就保持现状 */ }
          void queuePump()
        }
      }
      return
    }
  })
}

// ------------------------------------------------------------------ 主题

function toggleTheme() {
  const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light'
  const next = cur === 'dark' ? 'light' : 'dark'
  document.documentElement.setAttribute('data-theme', next)
  try {
    localStorage.setItem('manju.theme', next)
  } catch {
    /* 存不下也不挡 */
  }
  api.patchConfig?.({ ui: { themeMode: next } })?.catch?.(() => {})
  api.syncTitleBar?.(next === 'dark')?.catch?.(() => {})
}

// ------------------------------------------------------------------ 右栏宽度
//
// 为什么必须能拖：这个页面三栏都在抢同一块 3840px 屏幕。正文要 720 字宽才读得舒服，
// 但对话区也要够宽 —— 一张三列表格在 356px 里必然横向滚，怎么调字号都救不回来。
// 谁更急需空间，只有正在用的人知道，所以把这条边界交给用户，并且记住。
const AGENT_W_MIN = 320
/**
 * 右栏的绝对上限。
 *
 * 原来是 760（2026-12-19 用户反馈：拉到 760 就再也往左拉不动了）。
 * 760 是按「默认 420 的一倍不到」拍的；后来右栏里叠了清单 / 用量 /
 * 专家团队一整列能力卡（cap-side），还有长表格和过程日志，760 不够用。
 * 放到 1200，配合 agentWidthMax() 给中间正文留 MAIN_MIN，不会把正文挤没。
 */
const AGENT_W_MAX = 1200
// 中间（正文 / 章节栏）至少要留出来的宽度 —— 再往左拖也是把正文挤成一条缝
const MAIN_MIN = 260
const AGENT_W_KEY = 'manju.novelAgentWidth'

// 左侧导航栏的宽度。导航里最长的一行是「本书详情」四个字，
// 但下面还有书名（可能很长）和三个按钮，所以默认给 216。
const NAV_W_MIN = 168
const NAV_W_MAX = 380
const NAV_W_KEY = 'manju.novelNavWidth'

/** 启动时读到的那份 config.ui —— 栏宽的兜底值从这儿来（见 navWidth/agentWidth）。 */
let uiCfg = {}

/**
 * 右栏收着还是展开着。
 *
 * 收起时不能只把宽度设 0：五列网格里第 4/5 列还在（6px + 0），中间会留一条缝，
 * 而且那根 6px 的拖拽条还留在屏幕上、看着像一条没用的竖线。所以收起态是
 * 「列模板整条换掉 + 两个元素 display:none」，见 novel-mode.css 的 #nm-app.agent-folded。
 *
 * 收起不动 --nm-agent-width：用户拖出来的宽度是偏好，收起只是暂时不占地方，
 * 展开时要原样回来（短剧那边 savedChat 也是这个道理）。
 */
let agentCollapsed = false

function agentWidth() {
  const n = Number(localStorage.getItem(AGENT_W_KEY))
  if (Number.isFinite(n) && n >= AGENT_W_MIN && n <= AGENT_W_MAX) return n
  // localStorage 丢了就用「保存界面」写进 config.json 的那份
  const c = Number(uiCfg?.novelAgentWidth)
  return Number.isFinite(c) && c >= AGENT_W_MIN && c <= AGENT_W_MAX ? c : 420
}

/**
 * 「保存界面」：把两栏宽度 + 窗口位置大小写进 config.json。
 *
 * 为什么不只 localStorage：任务管理器强杀 / 崩溃退出时，localStorage 的那次写盘会丢；
 * config.json 是同步写的文件，重启必在（短剧那条「保存界面」也是同一个理由）。
 */
async function saveUiLayout() {
  const btn = $('#btn-save-ui')
  if (btn) btn.disabled = true
  try {
    const wb = await api.getWindowBounds().catch(() => null)
    // 存 CSS 变量而不是元素的 getBoundingClientRect：rect 会被当前窗口再夹一次，
    // 窗口小的时候保存一次，宽度就永久钉在边界上了（短剧那边踩过这个坑）。
    const cssVar = (name, fallback) => {
      const n = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue(name))
      return Number.isFinite(n) && n > 0 ? n : fallback
    }
    // 拿不到真实矩形就干脆不传 window：传 null 会被主进程当成「清空」，
    // 存成 0 之后窗口下次就开在屏幕左上角（P1-7）。
    const patch = {
      novelNavWidth: Math.round(cssVar('--nm-nav-width', navWidth())),
      novelAgentWidth: Math.round(cssVar('--nm-agent-width', agentWidth())),
      // 收起态也要存：否则重开一次「收起来的右栏」又自己摊开了
      novelAgentCollapsed: agentCollapsed,
    }
    if (wb?.ok && wb.data) {
      patch.window = {
        x: wb.data.x,
        y: wb.data.y,
        width: wb.data.width,
        height: wb.data.height,
        maximized: wb.data.maximized,
      }
    }
    const r = await api.saveUiLayout(patch)
    if (!r?.ok) throw new Error(r?.error || '保存失败')
    toast('界面大小已保存，下次打开原样还原')
  } catch (e) {
    toast(friendly(e), 'error')
  } finally {
    if (btn) btn.disabled = false
  }
}

/**
 * 右栏当前最多能拉到多宽：不超过 AGENT_W_MAX，同时保证中间还剩 MAIN_MIN。
 * 窗口宽度拿不到（测试/首帧）时退回绝对上限。
 */
function agentWidthMax() {
  const win = Number(window.innerWidth) || 0
  if (!(win > 0)) return AGENT_W_MAX
  // 12 = 两根 6px 拖拽条（#nm-nav-resizer / #nm-agent-resizer）
  const room = win - navWidth() - 12 - MAIN_MIN
  return Math.max(AGENT_W_MIN, Math.min(AGENT_W_MAX, room))
}

function applyAgentWidth(px) {
  const w = Math.max(AGENT_W_MIN, Math.min(agentWidthMax(), Math.round(px)))
  // 收起态下不写变量：写进去虽然被列模板盖住了，但展开那一刻会先闪一下旧值。
  // 收起时想改宽度本来也不可能（拖拽条已经 display:none）。
  if (!agentCollapsed) document.documentElement.style.setProperty('--nm-agent-width', `${w}px`)
  return w
}

/** 把收起态同步到 DOM：网格列模板、拖拽条、两个按钮。 */
function applyAgentFold() {
  $('#nm-app')?.classList.toggle('agent-folded', agentCollapsed)
  const unfold = $('#btn-unfold-agent')
  if (unfold) unfold.hidden = !agentCollapsed
  const fold = $('#btn-fold-agent')
  if (fold) {
    fold.textContent = agentCollapsed ? '‹' : '›'
    fold.title = agentCollapsed ? '展开 Agent 区' : '收起 Agent 区，把宽度还给正文'
  }
  // 收起时右栏是 display:none，展开要确保宽度变量是用户上次拖出来的那个值
  if (!agentCollapsed) applyAgentWidth(agentWidth())
}

function setAgentCollapsed(v) {
  agentCollapsed = Boolean(v)
  applyAgentFold()
}

function bindAgentResizer() {
  applyAgentWidth(agentWidth())
  bindNavResizer()
  const bar = $('#nm-agent-resizer')
  if (!bar) return

  let dragging = false
  let startX = 0
  let startW = 0

  const onDown = (ev) => {
    dragging = true
    startX = ev.clientX
    startW = $('#nm-agent')?.getBoundingClientRect().width || agentWidth()
    bar.classList.add('dragging')
    document.body.classList.add('nm-dragging')
    ev.preventDefault()
  }
  const onMove = (ev) => {
    if (!dragging) return
    // 往左拖 → 右栏变宽，所以是「起点 - 当前」
    applyAgentWidth(startW - (ev.clientX - startX))
  }
  const onUp = (ev) => {
    if (!dragging) return
    dragging = false
    bar.classList.remove('dragging')
    document.body.classList.remove('nm-dragging')
    const w = Math.round($('#nm-agent')?.getBoundingClientRect().width || 0)
    if (w > 0) {
      try {
        localStorage.setItem(AGENT_W_KEY, String(w))
      } catch {
        /* 存不下不挡 */
      }
    }
  }

  // move/up 挂 window：鼠标一快就滑出这根 6px 的条，
  // 挂在条上事件立刻断掉，用户看到的是"拖不动"。
  bar.addEventListener('pointerdown', onDown)
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
  window.addEventListener('pointercancel', onUp)
  // 双击复位：拖歪了（比如拖到 1200 又嫌太宽）不用去翻设置
  bar.addEventListener('dblclick', () => {
    applyAgentWidth(420)
    try {
      localStorage.setItem(AGENT_W_KEY, '420')
    } catch {
      /* 同上 */
    }
  })
  // 窗口变窄时按当前能给的宽度重新夹一下（否则存着的 1200 会把正文挤成 0），
  // 窗口再放大又从用户存的那份恢复，不会因为缩了一次窗口就丢偏好。
  window.addEventListener('resize', () => {
    if (!dragging) applyAgentWidth(agentWidth())
  })

  // 收起 / 展开。展开把手挂在 #nm-main 上，收起后才出现（见 applyAgentFold）。
  $('#btn-fold-agent')?.addEventListener('click', () => setAgentCollapsed(true))
  $('#btn-unfold-agent')?.addEventListener('click', () => setAgentCollapsed(false))
}

/**
 * 各视图左栏的宽度，各记各的。
 *
 * 为什么不共用一份：正文的章节栏放的是「第 12 章」这种短名，208 就够；
 * 设定的条目栏放的是「雾港海关旧仓库」这种长名，208 会一直截断。共用一个
 * 宽度必然有一边难受，而用户调宽一次就该一直管用 —— 所以按视图分开存。
 */
const SUB_W_KEY = 'manju.novelSubWidths'
const SUB_W_DEFAULT = { manuscript: 208, outline: 208, characters: 208, other: 208, detail: 208 }
const SUB_W_MIN = 140
const SUB_W_MAX = 460

function subWidths() {
  try {
    const raw = JSON.parse(localStorage.getItem(SUB_W_KEY) || '{}')
    if (!raw || typeof raw !== 'object') return { ...SUB_W_DEFAULT }
    return { ...SUB_W_DEFAULT, ...raw }
  } catch {
    return { ...SUB_W_DEFAULT }
  }
}

function applySubWidth(view, px) {
  const w = Math.max(SUB_W_MIN, Math.min(SUB_W_MAX, Math.round(px)))
  // 2026-12-25：也挂到 .view 上 —— 角色页顶部通栏（.char-topbar-left）要跟下面的左栏同宽对齐。
  const viewEl = document.querySelector(`.view[data-view="${view}"]`)
  const box = viewEl?.querySelector('.split')
  if (viewEl) viewEl.style.setProperty('--sub-w', `${w}px`)
  if (box) box.style.setProperty('--sub-w', `${w}px`)
  return w
}

function bindSplitResizers() {
  const store = subWidths()
  // 先把记下来的宽度全部铺一遍（切视图时才不会先闪一下默认宽度）
  for (const [view, px] of Object.entries(store)) applySubWidth(view, px)

  for (const bar of document.querySelectorAll('.vresizer')) {
    const view = bar.dataset.for
    const split = bar.closest('.split')
    if (!view || !split) continue

    let dragging = false
    let startX = 0
    let startW = 0

    const onDown = (ev) => {
      dragging = true
      startX = ev.clientX
      startW = split.querySelector('.sub')?.getBoundingClientRect().width || 208
      bar.classList.add('dragging')
      document.body.classList.add('nm-dragging')
      ev.preventDefault()
    }
    const onMove = (ev) => {
      if (!dragging) return
      // 左栏：往右拖变宽，所以是「起点 + 位移」
      applySubWidth(view, startW + (ev.clientX - startX))
    }
    const onUp = (ev) => {
      if (!dragging) return
      dragging = false
      bar.classList.remove('dragging')
      document.body.classList.remove('nm-dragging')
      const w = Math.round(split.querySelector('.sub')?.getBoundingClientRect().width || 0)
      if (w > 0) {
        try {
          localStorage.setItem(SUB_W_KEY, JSON.stringify({ ...subWidths(), [view]: w }))
        } catch {
          /* 存不下不挡 */
        }
      }
      void ev
    }

    // move/up 挂在 window 上，不挂在这根 5px 的条上。
    // 挂条上看着更"局部"，实际一拖鼠标就跑出条外，事件立刻断掉 ——
    // setPointerCapture 能救，但合成事件与某些情况下 capture 会失败，
    // 失败了用户看到的就是"拖不动"。挂 window 是这件事的标准做法。
    bar.addEventListener('pointerdown', onDown)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    // 双击复位这个视图的左栏
    bar.addEventListener('dblclick', () => {
      applySubWidth(view, SUB_W_DEFAULT[view] || 208)
      try {
        localStorage.setItem(SUB_W_KEY, JSON.stringify({ ...subWidths(), [view]: SUB_W_DEFAULT[view] || 208 }))
      } catch {
        /* 同上 */
      }
    })
  }
}

function navWidth() {
  const n = Number(localStorage.getItem(NAV_W_KEY))
  if (Number.isFinite(n) && n >= NAV_W_MIN && n <= NAV_W_MAX) return n
  const c = Number(uiCfg?.novelNavWidth)
  if (Number.isFinite(c) && c >= NAV_W_MIN && c <= NAV_W_MAX) return c
  return 216
}

function applyNavWidth(px) {
  const w = Math.max(NAV_W_MIN, Math.min(NAV_W_MAX, Math.round(px)))
  document.documentElement.style.setProperty('--nm-nav-width', `${w}px`)
  return w
}

function bindNavResizer() {
  const bar = $('#nm-nav-resizer')
  if (!bar) return
  applyNavWidth(navWidth())

  let dragging = false
  let startX = 0
  let startW = 0

  const onDown = (ev) => {
    dragging = true
    startX = ev.clientX
    startW = $('#nm-nav')?.getBoundingClientRect().width || navWidth()
    bar.classList.add('dragging')
    document.body.classList.add('nm-dragging')
    ev.preventDefault()
  }
  const onMove = (ev) => {
    if (!dragging) return
    // 往右拖 → 导航变宽，所以是「起点 + 位移」
    applyNavWidth(startW + (ev.clientX - startX))
  }
  const onUp = () => {
    if (!dragging) return
    dragging = false
    bar.classList.remove('dragging')
    document.body.classList.remove('nm-dragging')
    const w = Math.round($('#nm-nav')?.getBoundingClientRect().width || 0)
    if (w > 0) {
      try {
        localStorage.setItem(NAV_W_KEY, String(w))
      } catch {
        /* 存不下不挡 */
      }
    }
  }

  bar.addEventListener('pointerdown', onDown)
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
  window.addEventListener('pointercancel', onUp)
  bar.addEventListener('dblclick', () => {
    applyNavWidth(216)
    try {
      localStorage.setItem(NAV_W_KEY, '216')
    } catch {
      /* 同上 */
    }
  })
}

// ------------------------------------------------------------------ 启动

function bind() {
  bindAgentResizer()
  bindSplitResizers()
  const tomatoWriterButton = $('#btn-tomato-writer')
  if (tomatoWriterButton) tomatoWriterButton.onclick = async () => {
    tomatoWriterButton.disabled = true
    try {
      unwrap(await api.tomatoWriterOpen())
    } catch (error) {
      toast(`番茄作家专区打开失败：${error.message || error}`, 'error')
    } finally {
      tomatoWriterButton.disabled = false
    }
  }
  $('#btn-home').onclick = async () => {
    await flushAll()
    location.replace('home.html')
  }
  // 直接换到短剧模式：先存一次正文再走（不然刚打的字会跟着页面一起没）。
  // replace 不留历史 —— 否则返回键会在两个模式页之间来回跳。
  const toDrama = $('#btn-goto-drama')
  if (toDrama)
    toDrama.onclick = async () => {
      await flushAll()
      location.replace('index.html')
    }
  $('#btn-theme').onclick = toggleTheme
  $('#btn-settings').onclick = openSettings
  $('#btn-save-ui').onclick = saveUiLayout
  // 选谁来写：点按钮开菜单；点页面别处、按 Esc 都要收起来
  $('#who-current').onclick = (e) => {
    e.stopPropagation()
    toggleWhoMenu()
  }
  document.addEventListener('click', (e) => {
    const box = $('#who-switch')
    if (box && !box.contains(e.target)) closeWhoMenu()
  })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeWhoMenu()
  })
  // 书架左竖栏（2026-12-02 改版）：新开 / 导入 / 回主页三个动作都收在这里，
// 右侧只留书卡。id 从 btn-shelf-new / btn-shelf-home 改名，别处没有引用。
  $('#btn-rail-new').onclick = newBook
  $('#btn-rail-import').onclick = openImportHint
  const trashBtn = $('#btn-shelf-trash')
  if (trashBtn) trashBtn.onclick = () => openShelfTrash()
  applyShelfChrome()
  $('#btn-rail-home').onclick = async () => {
    await flushAll()
    location.replace('home.html')
  }
  $('#proj-pick').onchange = (e) => {
    const id = e.target.value
    if (id && id !== state.projectId) loadBook(id).catch((err) => toast(err.message, 'error'))
  }

  for (const b of document.querySelectorAll('.nav-item')) {
    b.onclick = () => switchView(b.dataset.view)
  }

  // 线索板与资料库的按钮没进 nav-foot（那里六个已经满了，第七个会挤掉
  // 「回主页」的位置），各自挂在自己那一屏的 sub-head / sub-foot 里。
  $('#btn-add-thread').onclick = () => addThreadManually()
  $('#btn-sync-threads').onclick = () => syncThreadsFromBlueprint()
  $('#btn-add-doc').onclick = () => addLibraryText()
  $('#btn-import-doc').onclick = () => importLibraryFile()

  $('#btn-add-chapter').onclick = async () => {
    if (!state.projectId) return toast('先选一本书', 'error')
    await flushAll()
    try {
      const ch = unwrap(await api.manuscriptAddChapter(state.projectId, { name: `第 ${state.chapters.length + 1} 章` }))
      const list = unwrap(await api.manuscriptList(state.projectId))
      state.chapters = list.chapters || []
      renderChapters()
      await selectChapter(ch.id)
    } catch (e) {
      toast(e.message, 'error')
    }
  }

  const copyChapterButton = $('#btn-ch-copy')
  if (copyChapterButton) copyChapterButton.onclick = () => copyChapterText()

  // 正文右上角「保存」（用户 m35495）：平时 900ms 自动存一次，这个按钮是「我就要现在存」。
$('#btn-ch-save').onclick = async () => {
  const btn = $('#btn-ch-save')
  btn.disabled = true
  try {
    await flushAll()
    paintSaveState('saved', '已保存')
    toast('已保存')
  } catch (e) {
    paintSaveState('bad', '保存失败')
    toast(e.message, 'error')
  } finally {
    btn.disabled = false
  }
}

// 正文右上角「恢复上一版」：C20 的界面入口。正文被覆盖前 core 会留一份
// 正文.md.bak，这里读出来、确认后再写回；写回时当前正文又轮转成新的 .bak，
// 所以恢复本身也能再撤回来（不会把最后一版弄丢）。
$('#btn-ch-restore-backup').onclick = async () => {
  if (!state.projectId || !state.chapterId) return toast('先选一章', 'error')
  const btn = $('#btn-ch-restore-backup')
  const projectId = state.projectId
  const chapterId = state.chapterId
  const ch = state.chapters.find((c) => c.id === chapterId)
  btn.disabled = true
  try {
    const r = unwrap(await api.manuscriptReadBackup(projectId, chapterId))
    const backupText = String(r?.text ?? '')
    if (!backupText.trim()) {
      toast('这一章还没有上一版备份（正文.md.bak）', 'info')
      return
    }
    const ok = await askConfirm({
      title: `恢复「${ch?.name || chapterId}」的上一版？`,
      body: `编辑器里的正文会换成上一次覆盖前的备份（${countChars(backupText).toLocaleString()} 字）并立刻存盘。\n` +
        '现在的正文会留作新的备份，还能再点一次「恢复上一版」换回来。',
      okText: '恢复上一版',
      danger: true,
    })
    if (!ok) return
    if (state.projectId !== projectId || state.chapterId !== chapterId) {
      return toast('章节切走了，没有恢复；回到那一章再点一次', 'warn')
    }
    // 先把其他防抖改动落盘，再走标准写盘队列，避免自动保存把恢复结果覆盖回去。
    await flushAll()
    const saved = unwrap(await api.manuscriptWrite(projectId, chapterId, backupText))
    state.text = backupText
    state.dirty = false
    const ta = $('#ch-text')
    if (ta) ta.value = backupText
    const row = state.chapters.find((c) => c.id === chapterId)
    if (row) {
      row.chars = saved?.chars ?? countChars(backupText)
      delete row.status
    }
    paintStat()
    paintSaveState('saved', '已恢复上一版')
    if (row) patchChapterRow(row)
    paintBookHead()
    toast(`已恢复「${ch?.name || chapterId}」的上一版`)
  } catch (e) {
    toast(e.message || '恢复失败', 'error')
  } finally {
    btn.disabled = false
  }
}

$('#btn-ch-del').onclick = async () => {
    if (!state.chapterId) return
    const ch = state.chapters.find((c) => c.id === state.chapterId)
    if (!ch) return toast('章节列表已变化，请刷新后重试', 'error')
    const projectId = state.projectId
    const chapterId = ch.id
    const expectedName = ch.name
    const ok = await askConfirm({
      title: `删掉「${expectedName}」（${chapterId}）？`,
      body: '正文文件一起删，找不回来。',
      okText: '删掉',
      danger: true,
    })
    if (!ok) return
    try {
      unwrap(await api.manuscriptRemoveChapter(projectId, chapterId, { expectedName }))
      state.dirty = false
      const list = unwrap(await api.manuscriptList(state.projectId))
      state.chapters = list.chapters || []
      const next = state.chapters[0]?.id || ''
      state.chapterId = ''
      if (next) await selectChapter(next)
      renderChapters()
      paintBookHead()
    } catch (e) {
      toast(e.message, 'error')
    }
  }

  $('#ch-vol').onchange = async () => {
    const vol = Math.max(1, Number($('#ch-vol').value) || 1)
    if (!state.chapterId) return
    const cur = state.chapters.find((c) => c.id === state.chapterId)
    if ((Number(cur?.volume) || 1) === vol) return
    try {
      await flushAll()
      unwrap(await api.manuscriptPatchChapter(state.projectId, state.chapterId, { volume: vol }))
      const list = unwrap(await api.manuscriptList(state.projectId))
      state.chapters = list.chapters || []
      renderChapters()
    } catch (e) {
      toast(e.message, 'error')
      if (cur) $('#ch-vol').value = String(Number(cur.volume) || 1)
    }
  }

  $('#ch-name').onchange = async () => {
    const name = $('#ch-name').value.trim()
    if (!name || !state.chapterId) return
    try {
      await api.manuscriptPatchChapter(state.projectId, state.chapterId, { name })
      const ch = state.chapters.find((c) => c.id === state.chapterId)
      if (ch) ch.name = name
      renderChapters()
    } catch (e) {
      toast(e.message, 'error')
    }
  }

  const ta = $('#ch-text')
  ta.addEventListener('select', paintSelectedStat)
  ta.addEventListener('keyup', paintSelectedStat)
  ta.addEventListener('pointerup', paintSelectedStat)
  ta.addEventListener('focus', paintSelectedStat)
  ta.addEventListener('blur', paintSelectedStat)
  ta.oninput = () => {
    state.text = ta.value
    paintStat()
    markDirty()
  }
  // Ctrl/Cmd+S：手动存一次，不等那 0.9 秒
  ta.onkeydown = (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault()
      flushSave()
    }
  }


  // 点正文区任何空白处都落到编辑器里。
  //
  // 章名那一栏和下面的字数是两行窄带，中间大片是 textarea —— 但人真正会点的是
  // 「看起来像纸的那块区域」，包括 textarea 四周的留白。留白不属于 textarea，
  // 点上去光标不动，看上去就像「这个区域打不进字」。这里把点击兜住。
  const editorPane = document.querySelector('.pane.editor')
  if (editorPane) {
    editorPane.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return
      const t = e.target
      if (t.closest('button, input, textarea, a, .editor-head, .editor-foot')) return
      e.preventDefault()
      ta.focus()
      // 点在正文下方 → 光标落到末尾；点在正文上方 → 落到开头。
      // 这比「永远落到末尾」符合直觉，也不会把正在看的地方滚走。
      const r = ta.getBoundingClientRect()
      const at = e.clientY > r.top + r.height / 2 ? ta.value.length : 0
      ta.setSelectionRange(at, at)
    })
  }

  $('#btn-open-shelf').onclick = async () => {
    await flushAll()
    openShelf()
  }
  // 「新建一本书」「交给短剧模式」两个按钮已从左栏撤掉（m27756）：
  // 前者属于书架的功能，后者属于工作台的动作。按钮没了，这两行绑定也必须删，
  // 否则 $('#btn-new-book') 拿到 null，null.onclick 直接抛错、后面所有绑定全断。
  // 「小说工作台」也删了（m04379），同理不留绑定。
  $('#btn-add-char').onclick = newCharacter

  // 角色关系网（2026-12-25）：顶部通栏的「关系网」键 → 画布（画布逻辑在 relation-graph-ui.js）
  charGraph = initCharGraph({
    api,
    toast,
    getProjectId: () => state.projectId || '',
    loadCharacters: async () => {
      const pid = state.projectId
      if (!pid) return []
      const r = await api.readProject(pid)
      if (r && r.ok === false) throw new Error(r.error || '读项目失败')
      state.project = r?.data || r
      return Array.isArray(state.project?.characters) ? state.project.characters : []
    },
    openCharacterCard: (charId) => {
      state.pick.char = charId
      switchView('characters')
      renderCharView()
    },
  })
  const btnCharGraph = $('#btn-char-graph')
  if (btnCharGraph) btnCharGraph.onclick = () => charGraph?.open?.()

  const input = $('#input')
  initComposerIcons({ projectId: () => state.projectId || '', sessionId: () => currentNovelSessionId() })
  agentImageComposer ||= createAgentImageComposer({
    input,
    button: $('#agent-image-pick'),
    fileInput: $('#agent-image-files'),
    preview: $('#agent-image-preview'),
    countEl: $('#composer-attach-count'),
    bindPick: false, // 「+」现在弹出菜单，添加文件是菜单里的一项
    onError: (message) => toast(message, 'warn'),
  })
  composerRefs = installComposerRefs({
    api, mode: 'novel', projectId: () => state.projectId || '',
    pickButton: $('#agent-image-pick'), menu: $('#composer-attach-menu'),
    refsBox: $('#composer-refs'), fileInput: $('#agent-image-files'),
    onError: (message) => toast(message, 'warn'),
  })
  // 两个语音键（2026-12-25）：录音与试听在渲染层，转写走主进程（本地 whisper 优先）。
  initVoiceInput({
    api,
    toast,
    canSendAudio: () => true,
    sendAudio: (clip) => sendVoiceClip(clip),
  })
  input.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      submit()
    }
  }
  $('#btn-send').onclick = submit
  // 暂停：掐掉正在等的那次模型请求，并阻止下一步动手。
  // 只在忙的时候有反应（按钮本身也是忙了才显示，见 renderQueue）。
  // 两个入口共用这一段：Agent 面板标题栏那个（#btn-stop，忙了才出现）
  // 和输入框下面那个（#btn-pause，一直可见、空闲时灰着）—— 用户 m35548。
  const pauseAgent = async (btn) => {
    {
      // 不能因为 state.agentBusy 是 false 就提前返回：主进程那边的忙碌标记
      // 可能还立着（上一轮没收尾、另一个窗口在跑），那正是最需要掐的时候。
      if (btn) btn.disabled = true
      if (btn) setTip(btn, '正在停…')
      setStatus('正在停…', true)
      // 看门狗：主进程如果连「我停了」都回不来（IPC 本身出错、窗口正在关），
      // 按钮不能永远停在「正在停…」。20 秒后强制归位并如实说一句。
      const watchdog = setTimeout(() => {
        if (!state.agentBusy) return
        stopBusyPoll()
        busyRestoredPid = ''
        state.agentBusy = false
        setStatus('已暂停（收尾可能还在后台跑）', false)
        renderQueue()
        toast('暂停信号发了，但主进程还没回话。收尾可能仍在后台跑，稍等一下再看。', 'info')
      }, 20000)
      try {
        const r = await api.agentAbort(state.projectId, { sessionId: currentNovelSessionId() })
        if (r && r.ok === false) toast(r.error || '没停下来', 'error')
        else if (r?.data && r.data.stopped === false) {
          toast('现在没有在跑的东西，不用停', 'info')
          // 主进程那边没在跑：本地状态归位，否则按钮永远卡在「正在停…」且点不动
          stopBusyPoll()
          busyRestoredPid = ''
          state.agentBusy = false
          setStatus('待命', false)
          renderQueue()
        }
      } catch (e) {
        toast(String(e?.message || e), 'error')
        // 请求本身失败也要归位，不然按钮就废了
        stopBusyPoll()
        busyRestoredPid = ''
        state.agentBusy = false
        setStatus('待命', false)
        renderQueue()
      } finally {
        clearTimeout(watchdog)
        if (btn) setTip(btn, '暂停这一轮（已经写进正文的字一个都不动）')
        renderQueue()
      }
    }
  }
  const pauseBtn = $('#btn-pause')
  if (pauseBtn) pauseBtn.onclick = () => pauseAgent(pauseBtn)
  $('#queue-head').onclick = () => $('#queue-box').classList.toggle('open')
  $('#btn-clear-chat').onclick = async () => {
    if (!state.projectId) return
    const ok = await askConfirm({
      title: '删掉这本书的对话记录？',
      body: '正文和章节一个都不动。',
      okText: '删掉',
      danger: true,
    })
    if (!ok) return
    try {
      unwrap(await api.agentReset(state.projectId, currentNovelSessionId()))
      TRACE.length = 0
      TRACE_DONE.length = 0
      await refreshAfterRun()
      await loadNovelSessions()
      toast('记录删了')
    } catch (e) {
      toast(e.message, 'error')
    }
  }
  $('#btn-agent-reset').onclick = () => $('#btn-clear-chat').onclick()

  // 增强提示词（2026-12-24）：改写输入框里那句话，填回来，不替他按发送。
  const enhBtn = $('#btn-enhance-prompt')
  if (enhBtn) enhBtn.onclick = () => enhanceComposerPrompt(enhBtn, {
    input: $('#input'),
    projectId: state.projectId || '',
    mode: 'novel',
  })

  // 多会话：会话条（点开浮层列表 / ＋新会话 / 点外面或 Esc 收起）
  const nmSessBtn = $('#nm-sess-current')
  if (nmSessBtn) nmSessBtn.onclick = (e) => { e.stopPropagation(); toggleNovelSessMenu() }
  const nmSessNew = $('#btn-nm-sess-new')
  if (nmSessNew) nmSessNew.onclick = (e) => { e.stopPropagation(); closeNovelSessMenu(); void newNovelSession() }
  document.addEventListener('click', (e) => {
    const bar = $('#nm-sess-bar')
    if (bar && !bar.contains(e.target)) closeNovelSessMenu()
  })
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeNovelSessMenu() })
  syncNovelSessBar()

  $('#agent-mode').onchange = async (e) => {
    const next = String(e.target.value || 'step')
    agentMode = next
    syncAgentMode()
    try {
      unwrap(await api.agentSetMode(state.projectId, next))
    } catch (e) {
      toast(e.message, 'error')
    }
  }

  $('#draft-target').onchange = async (e) => {
    const next = String(e.target.value || 'commit')
    draftTarget = next
    syncDraftTarget()
    try {
      unwrap(await api.agentSetDraftTarget(state.projectId, next))
      toast(next === 'candidate' ? '候选模式：写的东西只给你看，不落库' : '落库模式：写的东西直接进正文')
    } catch (e) {
      toast(e.message, 'error')
    }
  }

  for (const c of document.querySelectorAll('.chip[data-fill]')) {
    c.onclick = () => {
      input.value = c.dataset.fill || ''
      input.focus()
    }
  }

  // 关窗前兜底存一次（切章/切书已经存过，但直接点 X 的情况也常有）
  window.addEventListener('beforeunload', () => {
    // 切页 / 关窗：忙状态轮询的定时器跟着走，别让旧页面继续空转
    stopBusyPoll()
    // 正文：没到点的防抖先落
    if (state.dirty) {
      // beforeunload 里不能 await：只能把写请求发出去，让主进程去落盘
      try {
        api.manuscriptWrite(state.projectId, state.chapterId, state.text)
      } catch {
        /* 尽力而为 */
      }
    }
    // 另外六处（大纲/蓝图/文风/线索备注/书名/角色）各等 0.6~0.9 秒才写盘，
    // 不等它们就会把最后不到一秒的改动连同页面一起丢掉。这里同步发完所有请求。
    try {
      flushPendingSavesNow()
    } catch {
      /* 尽力而为 */
    }
  })
}

/**
 * 侧栏能力卡（目标 / 换人重跑 / 子任务树 / 清单 / 下一步建议 / 用量）。
 * 实现全在 renderer/cap-side.js，短剧模式用同一份。
 */
let capSideRef = null
function capSide() {
  if (!capSideRef) {
    capSideRef = mountCapSide({
      api,
      el,
      toast,
      root: '#nm-cap-side',
      project: () => state.project,
      projectId: () => state.projectId,
      // 小说模式只有一个多行弹层：用它代替单行输入，提示按 Ctrl+Enter 确定
      askText: (o) => askLongText({ title: o?.title || '输入', hint: o?.desc || 'Ctrl+Enter 确定', value: o?.value || '' }),
      // 专家团队卡里点某位成员 → 盖在右栏上的成员界面（看他在干什么）
      openExpertMember: (memberId) => expertTeam()?.open(memberId),
    })
  }
  return capSideRef
}

/** 专家团成员界面（2026-12-19）：右栏「专家团队」卡里点某个专家时用的覆盖面板。 */
let expertTeamRef = null
function expertTeam() {
  if (!expertTeamRef) {
    expertTeamRef = installExpertTeam({
      api,
      aside: document.querySelector('#nm-agent'),
      getProjectId: () => state.projectId,
    })
  }
  return expertTeamRef
}

/** 子智能体面板（用户 m36840）。boot 里挂一次；换书时调它的 refresh。 */
let subAgentRef = null

async function boot() {
  bind()
  bindSettings()
  attachToast(toast)
  attachProject(() => state.projectId)
  // 模型下拉换成带搜索的（和短剧模式同一套控件；用户 m39062 要求小说模式也要能搜）
  mountNovelModelPicker()
  bindAgentEvents()
  capSide()
  // 子智能体入口（用户 m36840）：标题行「子智能体 N」→ 名单 → 点名字进它的界面
  subAgentRef = installSubagents({
    aside: document.querySelector('#nm-agent'),
    header: document.querySelector('#nm-agent .nm-agent-head'),
    getProjectId: () => state.projectId,
    api,
  })
  expertTeam() // 专家团成员界面（面板默认隐藏，从「专家团队」卡点成员时打开）

  // 写作工具条：档位、急救、标记、事件卡、进度页。装配一次，之后按书/按章取当前值。
  writingTools = bindWritingTools({
    getProjectId: () => state.projectId,
    getBook: () => state.project?.title || $('#book-title')?.textContent || '',
    getChapter: () => ({
      id: state.chapterId,
      name: $('#ch-name')?.value || '',
      text: $('#ch-text')?.value ?? state.text,
    }),
    // 发进对话：跟手打一句话走同一条路（排队、乐观气泡、失败回填输入框都在这里）
    askAgent: async (text) => {
      const t = String(text || '').trim()
      if (!t) return
      if (!state.projectId) return toast('先选一本书', 'error')
      if (state.agentBusy) return queuePush(t)
      appendMessage('user', t)
      await sendNow(t)
      await queuePump()
    },
    toast,
    openChapter: async (id) => {
      switchView('manuscript')
      await selectChapter(id).catch((e) => toast(e.message, 'error'))
    },
    reloadOutline: () => {
      if (state.view === 'outline') loadDocView('outline').catch((e) => toast(e.message, 'error'))
    },
    // 浮条里的「记伏笔」：同一句话不再另开一个浮层
    plantThread,
  })

  /*
   * 文本模型线：不经 Agent，一次调用直接出结果。
   *
   * 和上面那条 Agent 线是并列的两条路，不是替代关系 —— 压简报、直写一章、
   * 查矛盾、照意见改，这四件都是「一次就完」的笨活，走 Agent 反而慢。
   * 提示词和 Agent 共用同一份模板，所以在设置页改「写正文」，两条线一起变。
   */
  bindTextLine({
    getProjectId: () => state.projectId,
    getChapter: () => ({
      id: state.chapterId,
      name: $('#ch-name')?.value || '',
      text: $('#ch-text')?.value ?? state.text,
    }),
    toast,
    confirm: (o) => askConfirm(o),
    // 跑完把正文重新读进来：这条线是主进程直接写盘的，本地 state 还停在旧稿上
    reloadChapter: async () => {
      if (!state.projectId || !state.chapterId) return
      const r = unwrap(await api.manuscriptRead(state.projectId, state.chapterId))
      const incoming = r.text || ''
      /*
       * 2026-12-06 审计：AI 写一章要几十秒，这期间编辑器没锁，用户很可能还在打字。
       * 原来这里无条件 state.text = incoming + state.dirty = false + 覆盖输入框 ——
       * 等于把用户刚打的字直接扔掉，还把「未保存」灯灭掉（看着像已经存好了），
       * 于是「我明明改过，怎么没了」。
       * 现在：发现本地有没存的改动就停下来问一句，两边都留着让人自己选。
       */
      if (state.dirty && String(state.text || '') && state.text !== incoming) {
        const useAi = await askConfirm({
          title: 'AI 在写的时候你也改了字',
          body: '两边只能显示一份。选「用 AI 写的」会把你刚打的字扔掉；选「留我打的字」就先显示你的版本（AI 那份已经写在磁盘上了，这一章重新点开就能看到）。',
          okText: '用 AI 写的',
          cancelText: '留我打的字',
          danger: true,
        })
        if (!useAi) {
          // 保留本地改动，也不灭「未保存」灯 —— 灯灭了用户会以为已经存过。
          paintStat()
          toast('留着你的版本。AI 那份在磁盘上，重新点开这一章就能看到', 'warn')
          return
        }
      }
      state.text = incoming
      state.dirty = false
      $('#ch-text').value = state.text
      paintStat()
    },
    refreshBook: () => refreshAfterRun(),
  })

  // 主题：跟主界面同一把 localStorage 钥匙。
  // 外观三件套（深浅 / 主题色 / 字号 / 圆角）走 applyAppearance 同一套算法 ——
  // 两个模式的「通用」看起来一样，算法也必须一样，否则同一个色值两边深浅不同。
  try {
    const cfg = unwrap(await api.getConfig())
    uiCfg = cfg?.ui || {}
    applyAppearance(uiCfg)
    // 正文字号与行距是小说模式自己的两个偏好，只作用在编辑器上
    applyNovelType(Number(cfg?.ui?.novelFontSize) || 15, (Number(cfg?.ui?.novelLineHeight) || 195) / 100)
    // 界面字体 / 写作字体 / 整页缩放：三样都只影响显示
    applyNovelFonts(uiCfg.novelUiFont, uiCfg.novelWriteFont)
    applyZoom(Number(uiCfg.zoom) || Math.round((Number(uiCfg.fontScale) || 1) * 100))
    // 之前 bindAgentResizer 先跑过一遍（那时 uiCfg 还是空），这里按配置再套一次栏宽
    if (Number.isFinite(Number(uiCfg.novelNavWidth))) applyNavWidth(Number(uiCfg.novelNavWidth))
    if (Number.isFinite(Number(uiCfg.novelAgentWidth))) applyAgentWidth(Number(uiCfg.novelAgentWidth))
    // 上次收起右栏就保持收起（D5：以前只有恢复默认才还原）
    setAgentCollapsed(Boolean(uiCfg.novelAgentCollapsed))
  } catch {
    /* 读不到就用 theme-boot.js 判的 */
  }
  // 设置里点「恢复默认设置」后由 novel-settings.js 发这个事件：
  // 不重载页面也能把主题/字号重刷一遍（正文还没保存的部分不会丢）
  window.addEventListener('manju:settings-reset', async () => {
    try {
      const cfg = unwrap(await api.getConfig())
      uiCfg = cfg?.ui || {}
      applyAppearance(uiCfg)
      applyNovelType(Number(uiCfg.novelFontSize) || 15, (Number(uiCfg.novelLineHeight) || 195) / 100)
      applyNovelFonts(uiCfg.novelUiFont, uiCfg.novelWriteFont)
      applyZoom(Number(uiCfg.zoom) || Math.round((Number(uiCfg.fontScale) || 1) * 100))
      applyNavWidth(navWidth())
      applyAgentWidth(agentWidth())
      // 上次收着就收着：applyAgentFold 会连按钮文案一起同步
      setAgentCollapsed(Boolean(uiCfg.novelAgentCollapsed))
    } catch {
      /* 读不到就保持现状 */
    }
  })

  await loadBooks()
  // 写作人格名单：书架那一屏也要能看见「现在是谁」，所以不等进书就先读
  await loadPresets()

  // 进哪一本：地址里点名了哪本就进哪本（从主页那张卡点进来会带 ?project=），
  // 没点名就停在书架上让人挑 —— 不再「自动打开最近改过的那本」。
  // 理由是那个默认会骗人：想写 B 书，屏幕上却是上次随手翻过的 A 书。
  const q = new URLSearchParams(location.search)
  const want = q.get('project') || ''
  const target = want && state.allBooks.some((b) => b.id === want) ? want : ''
  if (target) {
    try {
      await loadBook(target)
      const shelf = shelfOf()
      if (shelf) shelf.hidden = true
      focusEditor()
    } catch (e) {
      toast(`打开失败：${e.message}`, 'error')
      openShelf()
    }
  } else {
    paintBookHead()
    setStatus('还没书', false)
    openShelf()
  }
}

/*
 * 测试钩子。
 *
 * 跟主界面 app.js 的 __manjuTestHooks 同一个名字、同一个用意：外面的自动化脚本
 * 要能看见队列里到底压着什么、能不能真的把话发出去，而不是只能靠肉眼盯界面。
 * 只暴露状态与几个函数，不暴露改数据的入口。
 */
window.__nmHooks = {
  get queue() {
    return QUEUE.map((q) => ({ text: q.text, sending: Boolean(q.sending) }))
  },
  get busy() {
    return state.agentBusy
  },
  get projectId() {
    return state.projectId
  },
  get chapterId() {
    return state.chapterId
  },
  get trace() {
    return TRACE
  },
  get traceDone() {
    return TRACE_DONE
  },
  setStatus,
  pushTrace,
  settleTrace,
  repaintTrace,
  queuePush,
  queuePump,
  queueSendNow,
  queueEditSave,
  queueEditCancel,
  renderQueue,
  _setSendOverride(fn) { agentSendOverride = typeof fn === 'function' ? fn : null },
  flushSave,
  // 选项按钮的测试入口：造一条带 options 的回复，不经过模型。
  // 这是唯一能验证「点了之后到底发出去什么」的办法 —— 真跑一轮要等模型。
  appendMessage,
  pickOption,
}

/**
 * 启动 + 收开屏。
 *
 * 开屏由 splash.js 挂（环里的进度是「缓爬到 78% 停住，真好了再补满」），
 * 所以这里只负责在 boot 结束时说一声 done。boot 自己会 toast 报错，
 * 不让它把开屏卡住 —— 出错了也得让人看见界面。
 */
boot().then(
  () => window.__markBooted?.(),
  () => window.__markBooted?.(),
).finally(() => {
  if (window.WishSplash) window.WishSplash.done()
})

// 设置 → 专家包 里装/删/选用之后（2026-12-19）：右栏「谁在干活」跟着刷新。
window.addEventListener('manju:experts-changed', (e) => {
  if (e?.detail?.mode && e.detail.mode !== 'novel') return
  loadPresets().catch(() => {})
})
