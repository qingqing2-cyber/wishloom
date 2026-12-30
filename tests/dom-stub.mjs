/**
 * 极简 DOM 桩，只够跑 renderer/capability-ui.js。
 *
 * 为什么要有这个文件：
 *   capability-ui.js 是 600 多行纯 DOM 逻辑，Electron 里点一遍才能发现问题，
 *   而「点一遍」这件事没人会每次都做。有了这个桩，`npm test` 就能把它渲染一次、
 *   数一数画出来几行、点一下开关看有没有真的调 IPC —— 打错变量名、忘了 append
 *   这种错在 Node 层就炸，不用等开软件。
 *
 * 不追求标准兼容：只实现 capability-ui.js 实际用到的那几个 API。
 * 用到的 API 清单（改 UI 时如果新增了 API，这里要跟着加）：
 *   document.querySelector / document.createElement / document.activeElement
 *   node.appendChild / removeChild / textContent / innerHTML
 *   node.dataset / style / title / hidden / disabled / value / checked / type
 *   node.onclick / oninput / focus / setSelectionRange / offsetParent
 */

function makeNode(doc, tag) {
  const node = {
    tagName: String(tag || 'div').toUpperCase(),
    children: [],
    parentNode: null,
    id: '',
    className: '',
    dataset: {},
    style: {},
    attrs: {},
    hidden: false,
    disabled: false,
    checked: false,
    value: '',
    title: '',
    placeholder: '',
    type: '',
    // 非 null = 「看得见」。capability-ui 用 box.offsetParent === null 判页面是否在显示。
    offsetParent: {},
    _text: '',
    onclick: null,
    oninput: null,
    appendChild(c) {
      if (!c) return c
      c.parentNode = node
      node.children.push(c)
      if (c.id) doc.index.set(c.id, c)
      return c
    },
    append(...cs) {
      for (const c of cs) node.appendChild(c)
    },
    removeChild(c) {
      const i = node.children.indexOf(c)
      if (i >= 0) node.children.splice(i, 1)
      return c
    },
    remove() {
      if (!node.parentNode) return
      node.parentNode.removeChild(node)
      node.parentNode = null
    },
    setAttribute(k, v) {
      node.attrs[k] = v
    },
    getAttribute(k) {
      return node.attrs[k]
    },
    focus() {
      doc.activeElement = node
    },
    setSelectionRange() {},
    querySelector(sel) {
      return findOne(doc, node, sel)
    },
    querySelectorAll(sel) {
      return findAll(doc, node, sel)
    },
    get classList() {
      const list = () => String(node.className || '').split(/\s+/).filter(Boolean)
      return {
        contains: (c) => list().includes(c),
        add: (...cs) => {
          const set = new Set(list())
          for (const c of cs) set.add(c)
          node.className = [...set].join(' ')
        },
        remove: (...cs) => {
          const set = new Set(list())
          for (const c of cs) set.delete(c)
          node.className = [...set].join(' ')
        },
        toggle: (c) => {
          const set = new Set(list())
          set.has(c) ? set.delete(c) : set.add(c)
          node.className = [...set].join(' ')
        },
      }
    },
  }
  Object.defineProperty(node, 'textContent', {
    get: () => node._text,
    set: (v) => {
      node._text = String(v ?? '')
      node.children = []
    },
  })
  Object.defineProperty(node, 'innerHTML', {
    get: () => node._text,
    set: (v) => {
      node._text = String(v ?? '')
      if (!v) node.children = []
    },
  })
  return node
}

function matches(node, part) {
  if (part.startsWith('#')) return node.id === part.slice(1)
  if (part.startsWith('.')) return String(node.className || '').split(/\s+/).includes(part.slice(1))
  return node.tagName === part.toUpperCase()
}

function walk(node, out = []) {
  for (const c of node.children) {
    out.push(c)
    walk(c, out)
  }
  return out
}

function findAll(doc, root, sel) {
  const parts = String(sel || '').trim().split(/\s+/).filter(Boolean)
  if (!parts.length) return []
  let pool = [root, ...walk(root)]
  for (const p of parts) {
    const next = []
    for (const n of pool) {
      if (matches(n, p)) next.push(n)
      else next.push(...walk(n).filter((x) => matches(x, p)))
    }
    pool = [...new Set(next)]
  }
  return pool
}

function findOne(doc, root, sel) {
  // 快路径：#id 直接查索引（UI 里绝大多数查询是这个形状）
  if (/^#[A-Za-z0-9_-]+$/.test(String(sel || ''))) {
    const hit = doc.index.get(String(sel).slice(1))
    if (hit) return hit
  }
  return findAll(doc, root, sel)[0] || null
}

export function makeDom() {
  const doc = {
    index: new Map(),
    activeElement: null,
    createElement: (tag) => makeNode(doc, tag),
    querySelector: (sel) => findOne(doc, doc.body, sel),
    querySelectorAll: (sel) => findAll(doc, doc.body, sel),
  }
  doc.body = makeNode(doc, 'body')

  /** 壳里的 el(tag, cls, text) —— capability-ui 把它当构造函数用。 */
  doc.el = (tag, cls, text) => {
    const n = makeNode(doc, tag)
    if (cls) n.className = String(cls)
    if (text != null) n.textContent = String(text)
    return n
  }

  /** 造一个带 id 的容器并挂到 body 上（模拟 HTML 里那些节点）。 */
  doc.mount = (id, tag = 'div', extra = {}) => {
    const n = makeNode(doc, tag)
    n.id = id
    Object.assign(n, extra)
    doc.body.appendChild(n)
    return n
  }

  /** 把渲染出来的树压成文本，方便断言「画面上有没有这句话」。 */
  doc.text = (node = doc.body) => {
    const parts = []
    const visit = (n) => {
      if (n._text) parts.push(n._text)
      if (n.placeholder) parts.push(n.placeholder)
      if (n.title) parts.push(n.title)
      for (const c of n.children) visit(c)
    }
    visit(node)
    return parts.join(' | ')
  }

  /** 收集所有带某个 class 的节点（断言行数用）。 */
  doc.byClass = (cls, node = doc.body) => walk(node).filter((n) => String(n.className || '').split(/\s+/).includes(cls))

  return doc
}
