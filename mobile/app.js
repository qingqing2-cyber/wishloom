/**
 * 西柚手机端 · 入口（2026-12-20，M2）
 *
 * 页面由电脑上的远程网关托管（http://<电脑局域网IP>:10590/），也可以用同一份代码
 * 以后包成 Capacitor App。四个 Tab：对话 / 小说 / 短剧 / 我的。
 * 首次打开（或从二维码 #pair=CODE 进入）先配对换 token，之后所有请求带 Bearer token。
 */
import {
  session,
  claimPairing,
  rpc,
  me,
  onEvent,
  onWsState,
  onUnauthorized,
  wsConnect,
  wsSubscribe,
  wsState,
  logout,
  deviceLabel,
  ApiError,
} from './api.js'
import * as U from './ui.js'
import { openScanner, cameraAvailable } from './scan.js'
import { createChat } from './chat.js'
import { createNovel } from './novel.js'
import { createDrama } from './drama.js'
import { createMe } from './me.js'

const $ = (sel) => document.querySelector(sel)
const TABS = [
  ['chat', '对话'],
  ['novel', '小说'],
  ['drama', '短剧'],
  ['me', '我的'],
]

const S = {
  tab: 'chat',
  projectId: '',
  projects: [],
  projectsAt: 0,
  projectsErr: '',
  ready: false,
}
let loadProjectsPromise = null

let chat = null
let novel = null
let drama = null
let meView = null
let currentView = null
let viewRoot = null
let pairBusy = false

function loadStoredProject() {
  try {
    S.projectId = localStorage.getItem('xyt.remote.project') || ''
  } catch {
    S.projectId = ''
  }
}

function saveProject() {
  try {
    if (S.projectId) localStorage.setItem('xyt.remote.project', S.projectId)
    else localStorage.removeItem('xyt.remote.project')
  } catch {
    /* 忽略 */
  }
}

function projectOf(id) {
  return (S.projects || []).find((p) => p.id === id) || null
}

// ────────────────────────────────────────────── 配对页

/**
 * 解析二维码里的配对信息。电脑端可能生成三种内容：
 *   https://relay.example.com/#pair=CODE&host=HOSTID   云中继（外网也能配）
 *   http://192.168.1.10:10590/#pair=CODE               局域网
 *   wishloom:pair:CODE                                 没有可用地址时的兜底
 * 也接受纯配对码（手输、或者别的 App 复制来的）。
 * @returns {{ code: string, hostId: string, base: string }}
 */
export function parsePairPayload(text) {
  const s = String(text || '').trim()
  const out = { code: '', hostId: '', base: '' }
  if (!s) return out
  const at = s.indexOf('#pair=')
  if (at >= 0) {
    const raw = s.slice(at + '#pair='.length)
    const q = new URLSearchParams(raw)
    out.code = String(q.get('pair') || raw.split('&')[0] || '').trim()
    out.hostId = String(q.get('host') || '').trim()
    out.base = s.slice(0, at).replace(/\/+$/, '')
  } else if (/^wishloom:pair:/i.test(s)) {
    out.code = s.replace(/^wishloom:pair:/i, '').trim()
  } else if (/^[A-Za-z0-9]{4,12}(-[A-Za-z0-9]{4,12})?$/.test(s)) {
    out.code = s
  }
  return out
}

/** 是不是装在手机里的 App（Capacitor 壳）：壳里不能靠跳转换源，得就地配对。 */
export function isNativeApp() {
  try {
    if (globalThis.Capacitor?.isNativePlatform?.()) return true
  } catch {
    /* 忽略 */
  }
  if (location.protocol === 'capacitor:') return true
  return /(^|[\s;])wv([\s;)]|$)/.test(navigator.userAgent || '')
}

/**
 * iOS（Safari / 添加到主屏幕）的两条轻提示（2026-12-20 晚，PWA 开工）：
 *   · 从 Safar 直接打开的（不是主屏 App）：教一下「分享 → 添加到主屏幕」；
 *   · 用的是局域网 http 地址：iOS 上装不了主屏（Service Worker / 站点存储都要 HTTPS），提示改走中继。
 * 别的平台一律不出现；关过一次就记住，不再烦。
 */
export function iosTips(uaOverride = '') {
  const ua = String(uaOverride || navigator.userAgent || '')
  if (!/iPhone|iPad|iod/i.test(ua)) return
  // 已经是主屏 App（standalone 模式）就不提示
  const stand = Boolean(navigator.standalone || navigator.standalone) || /standalone|stand-alone/i.test(String(window.matchMedia?.('(display-mode: stand-alone)') || ''))
  if (stand) return
  try {
    if (localStorage.getItem('xyt.ios.tip.off') === '1') return
  } catch {
    /* 忽略 */
  }
  const secure = location.protocol === 'https:'
  const tip = U.h('div', { class: `ios-tip${secure ? '' : ' warn'}`, role: 'note' },
    U.h('span', { class: 'ios-tip-ico', text: secure ? '⬜' : '!' }),
    U.h('span', {
      class: 'ios-tip-text',
      text: secure
        ? '点底部的「分享」→「添加到主屏幕」，就能全屏当 App 用'
        : 'iOS 请用中继的 https 地址打开：电脑 设置 → 手机连接 → 生成配对码，用手机扫它',
    }),
    U.h('button', {
      class: 'ios-tip-close',
      type: 'button',
      'aria-label': '关闭提示',
      onclick: () => {
        try {
          localStorage.setItem('xyt.ios.tip.off', '1')
        } catch {
          /* 忽略 */
        }
        tip.remove()
      },
    }, '✕'),
  )
  document.body.appendChild(tip)
}

function showPair(reason = '') {
  const wasReady = S.ready
  S.ready = false
  currentView?.unmount?.()
  currentView = null
  if (wasReady) {
    // 断开 / 被吊销后重新配对：把上一台电脑的项目、浏览位置、媒体缓存全部清掉，
    // 不然连着新电脑还会去找旧项目 id、显示旧电脑的签名图片。
    chat?.resetAll?.()
    novel?.reset?.()
    drama?.reset?.()
    S.projectId = ''
    S.projects = []
    S.projectsAt = 0
    S.projectsErr = ''
    saveProject()
    try {
      U.resetMediaCache?.()
    } catch {
      /* 忽略 */
    }
  }
  document.body.classList.add('pairing')
  const app = $('#app')
  if (app) app.hidden = true
  const pv = $('#pairView')
  if (!pv) return
  pv.hidden = false
  U.clear(pv)
  const ta = new URLSearchParams(location.search).get('pair') || ''
  // 从二维码链接打开（#pair=…）时先解析：扫码进来一般会带着中继地址 / host
  const fromHash = /^#pair=/.test(location.hash || '') ? parsePairPayload(location.href) : { code: '', hostId: '', base: '' }
  const codeFromHash = fromHash.code
  // 扫码/链接带来的中继信息：配对时优先用它（App 里必须用，因为 origin 是壳自己的）
  let scanHost = fromHash.hostId
  let scanBase = fromHash.base || (fromHash.hostId ? location.origin : '')
  const codeInput = U.h('input', { class: 'inp code-inp', type: 'text', placeholder: '配对码，比如 AB3D-9K7M', autocapitalize: 'characters', autocomplete: 'off', spellcheck: 'false' })
  codeInput.value = codeFromHash || ta
  // 装在手机里的 App（Capacitor）不是从电脑/中继页面打开的：要填电脑地址（网页扫码打开可留空）
  const baseInput = U.h('input', { class: 'inp', type: 'text', placeholder: '电脑地址（网页扫码打开可留空）', autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false' })
  baseInput.value = session.base || ''
  const msg = U.h('div', { class: 'hint err', text: reason || '' })
  const doPair = async () => {
    if (pairBusy) return
    const code = codeInput.value.trim()
    if (!code) {
      msg.textContent = '先填电脑上显示的 8 位配对码'
      return
    }
    pairBusy = true
    btn.disabled = true
    msg.className = 'hint'
    msg.textContent = scanHost ? '正在经云中继配对…' : '正在配对…'
    try {
      await claimPairing({
        code,
        name: deviceLabel(),
        hostId: scanHost,
        base: scanHost ? scanBase || location.origin : baseInput.value.trim(),
      })
      msg.textContent = '配对成功'
      try {
        history.replaceState(null, '', location.pathname + location.search.replace(/([?&])pair=[^&]*&?/, '$1').replace(/[?&]$/, ''))
      } catch {
        /* 忽略 */
      }
      await enterApp()
    } catch (e) {
      msg.className = 'hint err'
      msg.textContent = e?.message || '配对失败'
      codeInput.select()
    } finally {
      pairBusy = false
      btn.disabled = false
    }
  }
  const btn = U.h('button', { class: 'btn primary wide', type: 'button', onclick: doPair }, '配对连接电脑')

  /** 扫到内容后：能就地配就地配；网页跨源扫到别的地址就跳过去（跨站 fetch 会被 CORS 拦）。 */
  const handleScanText = async (raw) => {
    const p = parsePairPayload(raw)
    if (!p.code) {
      msg.className = 'hint err'
      msg.textContent = '这个二维码不是许愿台的配对码，回电脑上重新生成一个'
      return
    }
    const sameOrigin = !p.base || p.base === location.origin
    if (p.base && !sameOrigin && !p.hostId && !isNativeApp()) {
      location.href = `${p.base}/#pair=${encodeURIComponent(p.code)}`
      return
    }
    codeInput.value = p.code
    if (p.base && !p.hostId) baseInput.value = p.base
    scanHost = p.hostId
    scanBase = p.base || scanBase
    msg.className = 'hint'
    msg.textContent = '扫到了，正在配对…'
    await doPair()
  }

  const scanBtn = U.h('button', {
    class: 'btn scan-btn wide',
    type: 'button',
    onclick: async () => {
      msg.textContent = ''
      msg.className = 'hint'
      if (!cameraAvailable()) {
        msg.className = 'hint err'
        msg.textContent = '这个地址不是 HTTPS，浏览器不让网页开摄像头。用手机「相机」直接扫电脑上的二维码，或手动填配对码。'
        return
      }
      try {
        await openScanner({ onText: (t) => void handleScanText(t).catch(() => {}) })
      } catch (e) {
        msg.className = 'hint err'
        msg.textContent = e?.message || '打不开摄像头'
      }
    },
  }, '扫二维码配对')

  codeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doPair()
  })
  pv.append(
    U.h('div', { class: 'pair-card' },
      U.h('div', { class: 'pair-logo' }, U.h('img', { src: '/logo/mark-52.png', srcset: '/logo/mark-104.png 2x', width: '56', height: '56', alt: '', 'aria-hidden': 'true', draggable: 'false' })),
      U.h('div', { class: 'pair-title' }, '许愿台 · 手机端'),
      U.h('div', { class: 'hint' }, '在电脑上打开「设置 → 手机连接」，点「生成配对码」，然后扫那张二维码 —— 不用手打码。'),
      scanBtn,
      U.h('div', { class: 'pair-or' }, U.h('span', {}, '或手动填配对码')),
      codeInput,
      baseInput,
      btn,
      msg,
      U.h('div', { class: 'hint dim' }, '在家扫局域网二维码即可；在外网请扫电脑上新生成的中继二维码。所有项目数据都留在电脑上。'),
    ),
  )
  setTimeout(() => codeInput.focus(), 80)
  if ((codeFromHash || ta) && !reason) {
    // 扫码进来带码：直接自动配（中继码连 host 一起带）
    doPair()
  }
}

async function enterApp() {
  document.body.classList.remove('pairing')
  const pv = $('#pairView')
  if (pv) pv.hidden = true
  const app = $('#app')
  if (app) app.hidden = false
  S.ready = true
  // 当次配对完成（或首次进入）：Tab 以地址栏为准（扫码配对后没有 hash → 回到「对话」）。
  // 项目列表清空重拉，避免切电脑后残留旧列表。
  S.tab = parseTabFromHash()
  S.projects = []
  S.projectsAt = 0
  S.projectsErr = ''
  if (!S.projectId) loadStoredProject()
  wsConnect()
  wsSubscribe(S.projectId)
  loadProjects(true).catch(() => {})
  me().catch((e) => {
    if (e?.code === 'UNAUTHORIZED') showPair('这台手机的登录已失效，请重新配对')
  })
  renderTab()
}

// ────────────────────────────────────────────── 项目列表 / 选择

async function loadProjects(force = false) {
  if (!force && S.projects.length && Date.now() - S.projectsAt < 15000) return S.projects
  if (loadProjectsPromise && !force) return loadProjectsPromise
  loadProjectsPromise = (async () => {
    try {
      const all = await rpc('project:list')
      S.projects = Array.isArray(all) ? all : []
      S.projectsAt = Date.now()
      S.projectsErr = ''
    } catch (e) {
      S.projectsErr = e?.message || '读取失败'
      throw e
    } finally {
      loadProjectsPromise = null
      paintTopbar()
      // 对话页还没选项目时，它画的是「选一个项目开始对话」列表 —— 列表到了要重画一次，
      // 否则用户会一直看到「电脑上还没有项目」。
      try {
        chat?.refreshPicker?.()
      } catch {
        /* 忽略 */
      }
    }
    return S.projects
  })()
  return loadProjectsPromise
}

function setProject(id) {
  const next = String(id || '')
  if (S.projectId === next) return
  S.projectId = next
  saveProject()
  chat.resetAll()
  wsSubscribe(next)
  paintTopbar()
  // 正在对话页（比如从「选项目」列表或顶栏切换）：立刻换成新项目的对话
  if (S.ready && S.tab === 'chat') renderTab()
}

function openProjectPicker() {
  const list = U.h('div', { class: 'list' })
  const groups = [
    ['小说', S.projects.filter((p) => p.mode === 'novel')],
    ['短剧', S.projects.filter((p) => (p.mode || 'drama') !== 'novel')],
  ]
  for (const [label, arr] of groups) {
    if (!arr.length) continue
    list.appendChild(U.h('div', { class: 'sec-label', text: label }))
    for (const p of arr) {
      list.appendChild(U.h('button', {
        class: `list-row${p.id === S.projectId ? ' on' : ''}`,
        type: 'button',
        onclick: () => {
          sh.close()
          setProject(p.id)
        },
      }, U.h('span', { class: 'list-main' }, U.h('span', { class: 'list-title', text: p.title || p.id })),
      p.id === S.projectId ? U.h('span', { class: 'tag' , text: '当前' }) : null))
    }
  }
  if (!S.projects.length) {
    list.appendChild(U.h('div', { class: 'hint', text: S.projectsErr ? `读不到项目：${S.projectsErr}` : '还没读到项目 —— 检查电脑上的软件是否开着。' }))
  }
  const sh = U.openSheet({
    title: '选一个项目',
    content: U.h('div', {},
      U.h('div', { class: 'row-between' },
        U.h('span', { class: 'hint', text: '对话是针对某个项目的；换项目会切到那个项目的 Agent 对话。' }),
        U.h('button', { class: 'btn mini ghost', type: 'button', onclick: () => loadProjects(true).then(() => sh.close()) }, '刷新'),
      ),
      list,
    ),
  })
}

// ────────────────────────────────────────────── 顶栏 / 标签栏

function paintTopbar() {
  const projBtn = $('#projBtn')
  if (!projBtn) return
  const p = projectOf(S.projectId)
  projBtn.hidden = S.tab !== 'chat'
  projBtn.textContent = p ? `${p.mode === 'novel' ? '小说' : '短剧'} · ${p.title || p.id}` : S.projectId ? S.projectId : '选项目'
  projBtn.classList.toggle('none', !p)
  const dot = $('#connDot')
  if (dot) dot.className = `conn-dot ${wsState() === 'online' ? 'on' : ''}`
}

function paintTabbar() {
  for (const b of document.querySelectorAll('#tabbar button')) {
    b.classList.toggle('on', b.dataset.tab === S.tab)
  }
}

function go(tab) {
  const next = TABS.some(([k]) => k === tab) ? tab : 'chat'
  const hash = `#/${next}`
  if (location.hash !== hash) {
    try {
      history.replaceState(null, '', hash)
    } catch {
      location.hash = hash
    }
  }
  switchTab(next, false)
}

function switchTab(tab, fromHash = true) {
  if (!S.ready) return
  if (tab === S.tab && currentView) {
    paintTabbar()
    paintTopbar()
    return
  }
  S.tab = tab
  currentView?.unmount?.()
  currentView = null
  paintTabbar()
  paintTopbar()
  const root = viewRoot || (viewRoot = $('#view'))
  U.clear(root)
  root.className = `view view-${tab}`
  if (tab === 'chat') {
    chat.mount(root)
    currentView = chat
  } else if (tab === 'novel') {
    novel.mount(root)
    currentView = novel
  } else if (tab === 'drama') {
    drama.mount(root)
    currentView = drama
  } else {
    meView.mount(root)
    currentView = meView
  }
  root.scrollTop = 0
}

function renderTab() {
  if (!S.ready) return
  const tab = S.tab
  currentView?.unmount?.()
  currentView = null
  const root = viewRoot || (viewRoot = $('#view'))
  U.clear(root)
  root.className = `view view-${tab}`
  if (tab === 'chat') {
    chat.mount(root)
    currentView = chat
  } else if (tab === 'novel') {
    novel.mount(root)
    currentView = novel
  } else if (tab === 'drama') {
    drama.mount(root)
    currentView = drama
  } else {
    meView.mount(root)
    currentView = meView
  }
  paintTabbar()
  paintTopbar()
}

// ────────────────────────────────────────────── 启动

function parseTabFromHash() {
  const m = /^#\/(\w+)/.exec(location.hash || '')
  if (m && TABS.some(([k]) => k === m[1])) return m[1]
  return 'chat'
}

function bootShell() {
  viewRoot = $('#view')
  const ctx = {
    S,
    setProject,
    loadProjects,
    gotoChat: (projectId, text) => {
      setProject(projectId)
      go('chat')
      if (text) chat.submit(text)
    },
    onLoggedOut: () => showPair(''),
  }
  chat = createChat(ctx)
  novel = createNovel(ctx)
  drama = createDrama(ctx)
  meView = createMe(ctx)

  $('#projBtn')?.addEventListener('click', () => {
    loadProjects().catch(() => {}).finally(() => openProjectPicker())
  })
  $('#connDot')?.addEventListener('click', () => go('me'))
  for (const b of document.querySelectorAll('#tabbar button')) {
    b.addEventListener('click', () => go(b.dataset.tab))
  }
  window.addEventListener('hashchange', () => {
    const m = /^#pair=(.+)$/.exec(location.hash || '')
    if (m) {
      showPair('')
      return
    }
    if (!S.ready) return
    const tab = parseTabFromHash()
    if (tab !== S.tab) switchTab(tab, true)
  })

  onWsState((st) => {
    paintTopbar()
    if (st === 'online' && S.projectId) wsSubscribe(S.projectId)
  })
  onEvent((ev) => {
    if (ev.projectId && String(ev.projectId) === String(S.projectId)) chat.onEvent(ev)
    // 项目列表的时间戳会变，不急着刷；列表页自己按需刷新
  })
  onUnauthorized(() => {
    showPair('这台手机的登录已失效（可能被电脑上吊销了），请重新配对')
  })
}

async function main() {
  // 可安装 PWA / 断网壳子：只在 http(s) 且浏览器支持时注册（局域网 http 非安全上下文会被浏览器拒绝，忽略即可）
  try {
    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
      navigator.serviceWorker.register('/sw.js').then((reg) => {
        // iOS 上 SW 更新常常拖到下次冷启动；打开页面就主动查一次，避免旧 CSS/JS 造成「两个 logo / 按钮没反应」
        try {
          reg.update?.()
        } catch {
          /* 忽略 */
        }
      }).catch(() => {})
    }
  } catch {
    /* 忽略 */
  }
  loadStoredProject()
  S.tab = parseTabFromHash()
  bootShell()
  iosTips()
  const hasPairHash = /^#pair=/.test(location.hash || '')
  if (hasPairHash) {
    showPair('')
    return
  }
  if (!session.token) {
    // Capacitor 壳里 localStorage 可能跨重启保留；这里只处理「没 token」
    showPair('')
    return
  }
  // 有 token：先确认还能用（顺带拿到电脑名/设备信息），再进主界面
  try {
    await me()
    await enterApp()
  } catch (e) {
    if (e?.code === 'UNAUTHORIZED') showPair('登录已失效，请重新配对')
    else if (e?.code === 'NETWORK') {
      // 电脑暂时连不上：也让用户看到界面（顶栏会显示离线），我的页可改地址重连
      await enterApp()
      U.toast('暂时连不上电脑，检查 Wi-Fi 或电脑上软件是否开着')
    } else showPair(e?.message || '')
  }
}

main().catch((e) => {
  console.error(e)
  const pv = $('#pairView')
  if (pv) {
    pv.hidden = false
    U.clear(pv)
    pv.appendChild(U.h('div', { class: 'pair-card' }, U.h('div', { class: 'pair-title' }, '许愿台 · 手机端'), U.h('div', { class: 'hint err', text: `启动出错：${e?.message || e}` })))
  }
})
