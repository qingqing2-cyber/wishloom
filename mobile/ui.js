/**
 * 西柚手机端 · 界面小工具（2026-12-20，M2）
 * 纯 DOM 构建（不用 innerHTML 拼用户数据，避免项目内容里的尖括号被当 HTML 执行）。
 */
import { signMedia, mediaSrc } from './api.js'

export function h(tag, attrs, ...children) {
  const el = document.createElement(tag)
  if (attrs && typeof attrs === 'object' && !(attrs instanceof Node) && !Array.isArray(attrs)) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue
      if (k === 'class') el.className = v
      else if (k === 'text') el.textContent = String(v)
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v)
      else if (k === 'dataset' && typeof v === 'object') Object.assign(el.dataset, v)
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v)
      else if (v === true) el.setAttribute(k, '')
      else el.setAttribute(k, String(v))
    }
  } else if (attrs != null) {
    children.unshift(attrs)
  }
  append(el, children)
  return el
}

function append(el, kids) {
  for (const k of kids) {
    if (k == null || k === false || k === '') continue
    if (Array.isArray(k)) append(el, k)
    else if (k instanceof Node) el.appendChild(k)
    else el.appendChild(document.createTextNode(String(k)))
  }
}

export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild)
  return el
}

export function icon(name) {
  const paths = {
    back: 'M15 6l-6 6 6 6',
    send: 'M4 12l16-8-6 16-3-6-7-2z',
    plus: 'M12 5v14M5 12h14',
    more: 'M5 12h.01M12 12h.01M19 12h.01',
    close: 'M6 6l12 12M18 6L6 18',
    refresh: 'M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5',
    trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13',
    edit: 'M4 20h4L20 8l-4-4L4 16v4z',
  }
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', '18')
  svg.setAttribute('height', '18')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  p.setAttribute('d', paths[name] || '')
  svg.appendChild(p)
  return svg
}

// ────────────────────────────────────────────── toast

let toastBox = null
export function toast(msg, kind = '', ms = 0) {
  if (!toastBox) {
    toastBox = document.getElementById('toasts')
    if (!toastBox) {
      toastBox = h('div', { id: 'toasts' })
      document.body.appendChild(toastBox)
    }
  }
  const el = h('div', { class: `toast ${kind || ''}`, text: String(msg || '') })
  toastBox.appendChild(el)
  const life = Number(ms) > 0 ? Number(ms) : kind === 'error' ? 3600 : 2400
  setTimeout(() => {
    el.classList.add('out')
    setTimeout(() => el.remove(), 260)
  }, life)
}

// ────────────────────────────────────────────── bottom sheet / modal

export function openSheet({ title = '', content = null, onClose = null, full = false } = {}) {
  const root = document.getElementById('sheetRoot') || document.body
  const mask = h('div', { class: 'sheet-mask' })
  const panel = h('div', { class: `sheet-panel${full ? ' full' : ''}` })
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    mask.classList.add('out')
    setTimeout(() => mask.remove(), 180)
    try {
      onClose?.()
    } catch {
      /* 忽略 */
    }
  }
  const head = h('div', { class: 'sheet-head' },
    h('div', { class: 'sheet-title', text: title }),
    h('button', { class: 'icon-btn', type: 'button', 'aria-label': '关闭', onclick: close }, icon('close')),
  )
  const body = h('div', { class: 'sheet-body' })
  append(body, [content])
  panel.append(head, body)
  mask.appendChild(panel)
  mask.addEventListener('click', (e) => {
    if (e.target === mask) close()
  })
  root.appendChild(mask)
  requestAnimationFrame(() => mask.classList.add('in'))
  return { close, body, panel, mask }
}

export function confirmDlg(message, { okText = '确定', cancelText = '取消', danger = false } = {}) {
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      sh.close()
      resolve(v)
    }
    const sh = openSheet({
      title: '确认一下',
      onClose: () => finish(false),
      content: h('div', { class: 'dlg' },
        h('div', { class: 'dlg-msg', text: message }),
        h('div', { class: 'dlg-btns' },
          h('button', { class: 'btn ghost', type: 'button', onclick: () => finish(false) }, cancelText),
          h('button', { class: `btn ${danger ? 'danger' : 'primary'}`, type: 'button', onclick: () => finish(true) }, okText),
        ),
      ),
    })
  })
}

export function promptDlg({ title = '输入', value = '', placeholder = '', multiline = false, okText = '保存' } = {}) {
  return new Promise((resolve) => {
    let done = false
    let input
    const finish = (v) => {
      if (done) return
      done = true
      sh.close()
      resolve(v)
    }
    const field = multiline
      ? h('textarea', { class: 'inp area', rows: '5', placeholder })
      : h('input', { class: 'inp', type: 'text', placeholder })
    input = field
    field.value = value
    const sh = openSheet({
      title,
      onClose: () => finish(null),
      content: h('div', { class: 'dlg' },
        field,
        h('div', { class: 'dlg-btns' },
          h('button', { class: 'btn ghost', type: 'button', onclick: () => finish(null) }, '取消'),
          h('button', { class: 'btn primary', type: 'button', onclick: () => finish(field.value) }, okText),
        ),
      ),
    })
    setTimeout(() => field.focus(), 60)
  })
}

// ────────────────────────────────────────────── 文本 / 时间格式

export function fmtTime(ms) {
  const n = Number(ms) || 0
  if (!n) return ''
  const d = new Date(n)
  const p = (x) => String(x).padStart(2, '0')
  const now = new Date()
  const sameDay = d.toDateString() === now.toDateString()
  if (sameDay) return `${p(d.getHours())}:${p(d.getMinutes())}`
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export function fmtWords(n) {
  const v = Number(n) || 0
  if (v >= 10000) return `${(v / 10000).toFixed(1)} 万字`
  return `${v} 字`
}

/**
 * 行内轻量排版：支持 **粗体** 与 `代码`，其余都是纯文本节点（不 innerHTML）。
 */
export function richText(text) {
  const frag = document.createDocumentFragment()
  const src = String(text ?? '')
  const lines = src.split(/\r?\n/)
  for (const line of lines) {
    const row = h('div', { class: 'ln' })
    if (!line) {
      row.appendChild(document.createTextNode('\u00a0'))
      frag.appendChild(row)
      continue
    }
    // 标题 / 引用等做一点点层级
    const mHead = /^(#{1,4})\s+(.*)$/.exec(line)
    if (mHead) {
      row.className = `ln h${mHead[1].length}`
      appendInline(row, mHead[2])
    } else {
      appendInline(row, line)
    }
    frag.appendChild(row)
  }
  return frag
}

function appendInline(parent, line) {
  const re = /(\*\*[^*]+\*\*|`[^`]+`)/g
  let last = 0
  let m
  while ((m = re.exec(line))) {
    if (m.index > last) parent.appendChild(document.createTextNode(line.slice(last, m.index)))
    const tok = m[0]
    if (tok.startsWith('**')) parent.appendChild(h('strong', {}, tok.slice(2, -2)))
    else parent.appendChild(h('code', {}, tok.slice(1, -1)))
    last = m.index + tok.length
  }
  if (last < line.length) parent.appendChild(document.createTextNode(line.slice(last)))
}

// ────────────────────────────────────────────── 媒体链接填充（批量签名）

const mediaCache = new Map() // `${pid}\0${rel}` → url

export function resetMediaCache() {
  mediaCache.clear()
}

/**
 * 把 root 里带 data-proj + data-rel 的 img/video/audio 补上 src（批量换签名票）。
 * 已经填过的（data-filled）跳过，重画整个页面时不会重复请求。
 */
export async function fillMedia(root) {
  // 两类元素：data-proj + data-rel（项目内相对路径），以及 data-abs（电脑上的绝对路径，
  // 比如对话历史里用户发过的图片 —— 主进程已把路径解析成项目内绝对路径）。
  const els = [...root.querySelectorAll('[data-rel]:not([data-filled]), [data-abs]:not([data-filled])')]
  if (!els.length) return
  const pending = new Map() // key → { item, els: [] }
  for (const el of els) {
    el.setAttribute('data-filled', '1')
    const pid = el.getAttribute('data-proj') || ''
    const rel = el.getAttribute('data-rel') || ''
    const abs = el.getAttribute('data-abs') || ''
    let key = ''
    let item = null
    if (pid && rel) {
      key = `${pid}\u0000${rel}`
      item = { projectId: pid, rel }
    } else if (abs) {
      key = `abs\u0000${abs}`
      item = { path: abs }
    } else continue
    if (mediaCache.has(key)) {
      applyMedia(el, mediaCache.get(key))
      continue
    }
    if (!pending.has(key)) pending.set(key, { item, els: [] })
    pending.get(key).els.push(el)
  }
  if (!pending.size) return
  const entries = [...pending.entries()]
  try {
    const { urls } = await signMedia(entries.map(([, v]) => v.item))
    for (let i = 0; i < entries.length; i++) {
      const [key, v] = entries[i]
      const signed = urls[i] || null
      let src = null
      if (signed) {
        // 直连：signed 直接拼成电脑地址；中继：经密文分块取回并转 Blob URL
        try {
          src = await mediaSrc(signed)
        } catch {
          src = null
        }
      }
      if (src) mediaCache.set(key, src)
      for (const el of v.els) applyMedia(el, src)
    }
  } catch {
    /* 签名失败：留空，元素上有 data-missing 样式 */
    for (const [, v] of entries) for (const el of v.els) applyMedia(el, null)
  }
}

function applyMedia(el, url) {
  if (!url) {
    el.classList.add('media-missing')
    el.setAttribute('data-missing', '1')
    return
  }
  el.classList.remove('media-missing')
  el.removeAttribute('data-missing')
  el.src = url
}

/** 从项目字段（{versions:[{n,file}], current}）挑当前版本的文件相对路径。 */
export function currentFile(box) {
  if (!box || typeof box !== 'object') return ''
  const list = Array.isArray(box.versions) ? box.versions : []
  if (!list.length) return typeof box.file === 'string' ? box.file : ''
  const cur = Number(box.current) || 0
  const hit = list.find((v) => Number(v?.n) === cur) || list[list.length - 1]
  return String(hit?.file || '')
}

/** 文件后缀决定用哪种标签。 */
export function mediaKind(rel) {
  const s = String(rel || '').toLowerCase()
  if (/\.(mp4|webm|mov|m4v)(\?|$)/.test(s)) return 'video'
  if (/\.(mp3|wav|m4a|aac|ogg|flac)(\?|$)/.test(s)) return 'audio'
  return 'image'
}

export function mediaEl(projectId, rel, opts = {}) {
  if (!rel) return null
  const kind = mediaKind(rel)
  if (kind === 'video') {
    return h('video', {
      class: `media-el ${opts.class || ''}`,
      'data-proj': projectId,
      'data-rel': rel,
      controls: true,
      playsinline: true,
      preload: 'metadata',
    })
  }
  if (kind === 'audio') {
    return h('audio', {
      class: `media-el audio ${opts.class || ''}`,
      'data-proj': projectId,
      'data-rel': rel,
      controls: true,
      preload: 'none',
    })
  }
  return h('img', { class: `media-el ${opts.class || ''}`, 'data-proj': projectId, 'data-rel': rel, alt: opts.alt || '', loading: 'lazy' })
}
