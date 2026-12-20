/**
 * 消息气泡操作条（2026-12-19，仿 WorkBuddy）。
 *
 * 用户消息：时间 · 复制 · 回退 · 编辑
 * 助手消息：复制 · 赞 · 踩 · 朗读 · 转发 · 重新生成 · 更多 ＋ 右侧「模型 · 时间」
 *
 * 这个模块不依赖任何渲染层的 el()/toast：图标都是固定的内联 SVG，
 * 点击行为用注入的回调（onRewind / onEdit / onRegenerate / onDelete）。
 * 两侧（app.js 短剧 / novel-mode.js 小说）共用，样式在 style.css 的 .msg-actions 一带。
 */

const SVG_HEAD =
  '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" ' +
  'stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">'

const ICONS = {
  copy:
    '<rect x="5.5" y="5.5" width="8" height="8" rx="1.6"/><path d="M3.5 10.5V3.8a1.3 1.3 0 0 1 1.3-1.3h6.4"/>',
  undo: '<path d="M4.2 6.5h5.6a3.6 3.6 0 0 1 0 7.2H7"/><path d="M6.7 4 4.2 6.5l2.5 2.5"/>',
  edit: '<path d="M9.6 3.2 12.8 6.4 5.9 13.3H2.7v-3.2z"/><path d="M8.4 4.4l3.2 3.2"/>',
  thumbUp:
    '<path d="M5.6 7.4 7.6 3.2h.8a1.4 1.4 0 0 1 1.36 1.73L9.4 6.6h2.6a1.2 1.2 0 0 1 1.17 1.5l-.85 3.2a1.5 1.5 0 0 1-1.45 1.1H5.6z"/><path d="M5.6 7.4H3.2v5h2.4"/>',
  thumbDown:
    '<path d="M10.4 8.6 8.4 12.8h-.8a1.4 1.4 0 0 1-1.36-1.73L6.6 9.4H4a1.2 1.2 0 0 1-1.17-1.5l.85-3.2A1.5 1.5 0 0 1 5.13 3.6h5.27z"/><path d="M10.4 8.6h2.4v-5h-2.4"/>',
  volume:
    '<path d="M3 6.4h2.1L8.3 4v8L5.1 9.6H3z"/><path d="M10.3 5.7a3 3 0 0 1 0 4.6"/><path d="M11.8 4.2a5 5 0 0 1 0 7.6"/>',
  share:
    '<path d="M9.3 3.4 13 6.6 9.3 9.8V7.9c-2.3.1-4.1.9-5.5 3 .3-3 2-5.2 5.5-5.8z"/>',
  regenerate: '<path d="M13 8a5 5 0 1 1-1.5-3.56"/><path d="M13 3.2v3.2H9.8"/>',
  more:
    '<circle cx="3.4" cy="8" r="1.05" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="1.05" fill="currentColor" stroke="none"/><circle cx="12.6" cy="8" r="1.05" fill="currentColor" stroke="none"/>',
  cube: '<path d="M8 2 13.4 5v6L8 14l-5.4-3V5z"/><path d="M2.6 5 8 8l5.4-3M8 8v6"/>',
}

function ico(name) {
  const s = document.createElement('span')
  s.className = 'msg-ico'
  s.innerHTML = SVG_HEAD + (ICONS[name] || '') + '</svg>'
  return s
}

function mkBtn(iconName, title, onClick) {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'msg-btn'
  b.title = title
  b.setAttribute('aria-label', title)
  b.appendChild(ico(iconName))
  b.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    try { onClick?.(b) } catch { /* 点击失败不该炸整个消息区 */ }
  })
  return b
}

function toastFn(opts) {
  return typeof opts?.toast === 'function' ? opts.toast : () => {}
}

/** 时间：当天只显示 HH:MM，跨天带上 M/D。 */
export function fmtMsgTime(at) {
  const n = Number(at || 0)
  if (!n) return ''
  const d = new Date(n)
  if (Number.isNaN(d.getTime())) return ''
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const now = new Date()
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  return sameDay ? `${hh}:${mm}` : `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`
}

export async function copyToClipboard(text) {
  const s = String(text ?? '')
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(s)
      return true
    }
  } catch { /* 落到下面的兜底 */ }
  try {
    const ta = document.createElement('textarea')
    ta.value = s
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.left = '-9999px'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  } catch {
    return false
  }
}

// 赞 / 踩：按「项目 + 消息 ref」记在本机 localStorage（界面刷新后仍然亮着）。
const FB_PREFIX = 'xyt-msg-feedback:'
function readFb(key) {
  try { return localStorage.getItem(FB_PREFIX + key) || '' } catch { return '' }
}
function writeFb(key, v) {
  try {
    if (v) localStorage.setItem(FB_PREFIX + key, v)
    else localStorage.removeItem(FB_PREFIX + key)
  } catch { /* 隐私模式/配额满了不影响别的 */ }
}

function closeMenus() {
  document.querySelectorAll('.msg-menu').forEach((n) => n.remove())
}

function openMenu(anchor, items) {
  closeMenus()
  const menu = document.createElement('div')
  menu.className = 'msg-menu'
  menu.setAttribute('role', 'menu')
  for (const it of items) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'msg-menu-item'
    b.setAttribute('role', 'menuitem')
    b.textContent = it.label
    b.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      menu.remove()
      try { it.run?.() } catch { /* 忽略 */ }
    })
    menu.appendChild(b)
  }
  document.body.appendChild(menu)
  const r = anchor.getBoundingClientRect()
  const mw = menu.offsetWidth || 170
  const mh = menu.offsetHeight || 36
  menu.style.left = `${Math.max(8, Math.min(window.innerWidth - mw - 8, r.left))}px`
  menu.style.top = `${Math.max(8, r.top - mh - 6)}px`
  const close = (ev) => {
    if (!menu.contains(ev.target)) {
      menu.remove()
      document.removeEventListener('mousedown', close, true)
    }
  }
  setTimeout(() => document.addEventListener('mousedown', close, true), 0)
}

/**
 * 用户气泡下方：时间 · 复制 · 回退 · 编辑。
 * opts: { text, at, onRewind?, onEdit?, toast? }
 */
export function attachUserActions(bubbleEl, opts = {}) {
  if (!bubbleEl) return null
  const { text = '', at = 0, onRewind = null, onEdit = null } = opts
  const toast = toastFn(opts)
  const row = document.createElement('div')
  row.className = 'msg-actions user-actions'

  const time = fmtMsgTime(at)
  if (time) {
    const sp = document.createElement('span')
    sp.className = 'msg-time'
    sp.textContent = time
    row.appendChild(sp)
  }
  row.appendChild(
    mkBtn('copy', '复制', async () => {
      const ok = await copyToClipboard(String(text ?? ''))
      toast(ok ? '已复制' : '复制失败', ok ? '' : 'error')
    }),
  )
  if (typeof onRewind === 'function') row.appendChild(mkBtn('undo', '回退到这条之前', () => onRewind()))
  if (typeof onEdit === 'function') row.appendChild(mkBtn('edit', '编辑后重发', () => onEdit()))
  bubbleEl.appendChild(row)
  return row
}

/**
 * 助手气泡下方：复制 · 赞 · 踩 · 朗读 · 转发 · 重新生成 · 更多 ＋ 模型 · 时间。
 * opts: { text, at, modelLabel, fbKey, onRegenerate?, onDelete?, toast? }
 */
export function attachAssistantActions(bubbleEl, opts = {}) {
  if (!bubbleEl) return null
  const { text = '', at = 0, modelLabel = '', fbKey = '', onRegenerate = null, onDelete = null } = opts
  const toast = toastFn(opts)
  const row = document.createElement('div')
  row.className = 'msg-actions assistant-actions'

  row.appendChild(
    mkBtn('copy', '复制', async () => {
      const ok = await copyToClipboard(String(text ?? ''))
      toast(ok ? '已复制' : '复制失败', ok ? '' : 'error')
    }),
  )

  // 赞 / 踩
  const up = mkBtn('thumbUp', '这条有用', () => toggle('up'))
  const down = mkBtn('thumbDown', '这条不好', () => toggle('down'))
  const paint = () => {
    const v = fbKey ? readFb(fbKey) : ''
    up.classList.toggle('on', v === 'up')
    down.classList.toggle('on', v === 'down')
  }
  const toggle = (v) => {
    if (!fbKey) return
    const next = readFb(fbKey) === v ? '' : v
    writeFb(fbKey, next)
    paint()
    if (next) toast(next === 'up' ? '记下了：这条有用' : '记下了：这条不好')
  }
  paint()
  row.appendChild(up)
  row.appendChild(down)

  // 朗读（本机语音合成；再点一下停）
  const speak = mkBtn('volume', '朗读', () => {
    try {
      if (typeof window.speechSynthesis === 'undefined' || typeof SpeechSynthesisUtterance === 'undefined') {
        toast('这个环境不支持朗读', 'error')
        return
      }
      if (speak.dataset.speaking === '1') {
        window.speechSynthesis.cancel()
        speak.dataset.speaking = ''
        speak.classList.remove('on')
        return
      }
      window.speechSynthesis.cancel()
      const u = new SpeechSynthesisUtterance(String(text ?? ''))
      u.lang = 'zh-CN'
      u.rate = 1.05
      u.onend = () => { speak.dataset.speaking = ''; speak.classList.remove('on') }
      u.onerror = () => { speak.dataset.speaking = ''; speak.classList.remove('on') }
      speak.dataset.speaking = '1'
      speak.classList.add('on')
      window.speechSynthesis.speak(u)
    } catch {
      toast('朗读失败', 'error')
    }
  })
  row.appendChild(speak)

  // 转发（本机版：把这条消息复制走）
  row.appendChild(
    mkBtn('share', '转发（复制这条消息）', async () => {
      const ok = await copyToClipboard(String(text ?? ''))
      toast(ok ? '已复制，去粘贴转发吧' : '复制失败', ok ? '' : 'error')
    }),
  )

  if (typeof onRegenerate === 'function') row.appendChild(mkBtn('regenerate', '重新生成', () => onRegenerate()))
  if (typeof onDelete === 'function') {
    const more = mkBtn('more', '更多', () =>
      openMenu(more, [{ label: '删除这条回复及之后', run: () => onDelete() }]),
    )
    row.appendChild(more)
  }

  // 右侧：模型标签 + 时间
  if (modelLabel) {
    const m = document.createElement('span')
    m.className = 'msg-model'
    m.title = '生成这条回复时用的模型'
    m.appendChild(ico('cube'))
    const tx = document.createElement('span')
    tx.textContent = String(modelLabel)
    m.appendChild(tx)
    row.appendChild(m)
  }
  const time = fmtMsgTime(at)
  if (time) {
    const sp = document.createElement('span')
    sp.className = 'msg-time'
    sp.textContent = time
    row.appendChild(sp)
  }
  bubbleEl.appendChild(row)
  return row
}
