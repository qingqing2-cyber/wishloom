/**
 * 许愿台 —— 设置页「上下文压缩」分类（短剧 / 小说两个模式共用这一份）
 *
 * 为什么单独一个文件：跟 memory-ui.js 同一个理由。这段逻辑原来长在 renderer/app.js
 * 里（17619–17810），只有短剧模式能用；小说模式的设置是另一个模块（novel-settings.js），
 * import 不到 app.js 的模块级函数，于是小说模式那边一直挂着一块没人绑定的旧
 * 「上下文压缩」HTML —— 看起来有，点下去什么也不发生。
 *
 * 这一页**刻意不自己画面板**：DSH 里的 billion 设置页也不画界面，它 iframe 内嵌
 * bili 自己的 Web UI（`/__bili/?embed=1&lang=zh&theme=…#/<page>`）。嵌同一个地址，
 * 两边看到的就是同一份压缩状态、同一套页签，改一边两边一起变。
 *
 * 探测放在主进程（api.billionStatus）：渲染进程是 file:// 页面，fetch 会带
 * `Origin: null`，bili 对这个 Origin 直接回 403，所以浏览器侧探不通。
 */

/** bili 自己的 Web UI 认这几个页签；写错会回落总览。 */
const BILI_PAGES = ['overview', 'sessions', 'config', 'logs', 'updates', 'blog']

const countFmt = new Intl.NumberFormat('en-US')
function displayCount(value) {
  const n = Number(value)
  return value !== null && value !== undefined && Number.isFinite(n) ? countFmt.format(n) : '暂不可用'
}

/** 将 token-meter 与 Bili 两本账并列呈现；故障/缺数保留为「暂不可用」，绝不补 0。 */
export function formatBillionStats({ tokenUsage = null, status = null, refreshedAt = 0 } = {}) {
  const total = tokenUsage && Number.isFinite(Number(tokenUsage.total))
    ? Number(tokenUsage.total)
    : tokenUsage && Number.isFinite(Number(tokenUsage.prompt)) && Number.isFinite(Number(tokenUsage.completion))
      ? Number(tokenUsage.prompt) + Number(tokenUsage.completion)
      : null
  const overview = status?.overview || null
  const session = status?.session || null
  const time = Number(refreshedAt) > 0 ? new Date(Number(refreshedAt)).toLocaleString('zh-CN', { hour12: false }) : '—'
  const sessionName = status?.conversationId ? esc(status.conversationId) : '当前会话未登记'

  return `<section class="bili-stats-card" aria-label="上下文与用量统计">
    <div class="bili-stats-title"><div><b>统计概览</b><span>来源与口径分开显示</span></div><span class="bili-stats-time">刷新于 ${esc(time)}</span></div>
    <div class="bili-stats-grid">
      <article class="bili-stat"><span>累计模型用量</span><strong data-stat="usage-total">${displayCount(total)}</strong><small>输入 ${displayCount(tokenUsage?.prompt)} · 输出 ${displayCount(tokenUsage?.completion)} · ${displayCount(tokenUsage?.calls)} 次请求</small></article>
      <article class="bili-stat"><span>Bili 全局历史折叠</span><strong data-stat="global-folds">${displayCount(overview?.foldsTotal)}</strong><small>${displayCount(overview?.sessions)} 个会话 · ${displayCount(overview?.requests)} 次请求</small></article>
      <article class="bili-stat"><span>当前会话折叠</span><strong data-stat="session-folds">${displayCount(session?.folds)}</strong><small>${sessionName} · 上下文 ${displayCount(session?.contextTokens)} / ${displayCount(session?.contextLimit)}</small></article>
    </div>
    <p class="bili-stats-note">累计模型用量来自 token-meter；折叠次数来自 Bili 压缩账本。Bili 全局历史沿用已有记录，不区分早期测试与实际使用。</p>
  </section>`
}

/** 并行读取两个独立账本；某一来源失败时只让该卡片显示不可用。 */
export async function loadBillionStats(api) {
  const [usageResult, statsResult] = await Promise.all([
    Promise.resolve().then(() => api.capCall('token-meter', 'snapshot')).catch(() => null),
    Promise.resolve().then(() => api.billionStats()).catch(() => null),
  ])
  return {
    tokenUsage: usageResult?.ok === false ? null : (usageResult?.data || null),
    status: statsResult?.ok === false ? null : (statsResult?.data || null),
    refreshedAt: Date.now(),
  }
}

/** 把最新两本账渲染进页面节点；与打开页面、手动刷新共用同一路径。 */
export async function renderBillionStats(api, target) {
  if (!target) return null
  target.innerHTML = '<section class="bili-stats-card"><div class="bili-stats-title"><b>统计概览</b><span>正在读取账本…</span></div></section>'
  const data = await loadBillionStats(api)
  target.innerHTML = formatBillionStats(data)
  return data
}

/**
 * @param {object} ctx
 * @param {object} ctx.api      window.manju（preload 暴露的桥接对象）
 * @param {Function} ctx.toast  (text, kind) => void
 * @param {Function} [ctx.friendly] 把原始 Error 翻成人话；不给就用 message
 */
import { esc } from './esc.js'

export function bindBillionCat(ctx) {
  const { api, toast } = ctx
  const friendly = ctx.friendly || ((e) => String(e?.message || e || '出错了'))

  let origin = ''
  let page = 'overview'
  let bound = false

  const $ = (sel) => document.querySelector(sel)

  /** 主题跟着当前页面走 —— iframe 里也要是同一个深浅，否则一块亮一块暗。 */
  function theme() {
    return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
  }

  function url(o, p) {
    const pg = BILI_PAGES.includes(p) ? p : 'overview'
    return `${o}/__bili/?embed=1&lang=zh&theme=${theme()}#/${pg}`
  }

  /**
   * 压缩总开关的显示。
   *
   * 三个状态必须分开说，否则人会以为「开了」=「在省 token」：
   *   关闭        —— 用户自己关的，请求直连
   *   生效中      —— 开关开着且代理真的在跑，请求确实经过代理
   *   已开但未生效 —— 开关开着、代理没起来，此刻仍是直连（最常见，必须说清）
   */
  function paintSwitch(st) {
    const box = $('#bili-compress')
    const tip = $('#bili-compress-state')
    if (!box) return
    const enabled = st?.compressEnabled !== false
    const active = Boolean(st?.compressActive)
    if (box.checked !== enabled) box.checked = enabled
    if (!tip) return
    if (!enabled) {
      tip.textContent = '已关闭 · 请求直连上游'
      tip.className = 'bili-compress-state off'
    } else if (active) {
      tip.textContent = `生效中 · 经 ${st.compressOrigin || origin}`
      tip.className = 'bili-compress-state on'
    } else {
      tip.textContent = '已开启但代理没在跑 · 此刻仍是直连'
      tip.className = 'bili-compress-state warn'
    }
  }

  /** 让 bili 面板正好填满设置抽屉的可视高度。
   *
   * 原来 iframe 是死高度 `min(640px, 78vh)`：窗口一高，面板下面就是一大片空白
   * （用户 m31744 截图）。这里按「抽屉可视高度 − 本小节其它元素的实际高度」算，
   * 所以标题、开关、说明、工具条占了几行都能对上；窗口缩放时再算一次。
   */
  function fitHeight() {
    const frame = $('#bili-frame')
    const sec = frame?.closest('.settings-section')
    const body = $('#drawer .drawer-body')
    if (!frame || !sec || !body || frame.hidden) return
    let used = 0
    for (const c of sec.children) {
      if (c === frame || c.hidden) continue
      const r = c.getBoundingClientRect()
      if (!r.height) continue
      const cs = getComputedStyle(c)
      used += r.height + (parseFloat(cs.marginTop) || 0) + (parseFloat(cs.marginBottom) || 0)
    }
    const avail = body.clientHeight - used - 10
    frame.style.height = `${Math.max(420, Math.round(avail))}px`
  }

  /** 画一次状态：能连上就显示 iframe，连不上就把原因和「启动代理」摆出来。 */
  function paint(st) {
    const frame = $('#bili-frame')
    const state = $('#bili-state')
    const startBtn = $('#btn-bili-start')
    const openBtn = $('#btn-bili-open')
    const tabs = $('#bili-tabs')
    const badge = $('#bili-badge')
    if (!frame || !state) return

    origin = st?.origin || ''
    const running = Boolean(origin)

    paintSwitch(st)

    if (tabs) tabs.hidden = !running
    if (startBtn) startBtn.hidden = running
    if (openBtn) openBtn.disabled = !running

    if (badge) {
      if (!running) {
        badge.hidden = true
      } else {
        badge.hidden = false
        badge.textContent = st?.own ? `独立实例 · ${st.ownPort}` : `共用 DSH 的 · ${st.port}`
        badge.classList.toggle('own', Boolean(st?.own))
      }
    }

    if (running) {
      frame.hidden = false
      state.hidden = true
      const next = url(origin, page)
      // 同地址重复赋值会让 iframe 白屏重载，所以比对一下再写
      if (frame.getAttribute('src') !== next) frame.setAttribute('src', next)
      fitHeight()
      return
    }

    frame.hidden = true
    frame.removeAttribute('src')
    state.hidden = false
    const ownPort = st?.ownPort || 18789
    const noNode = st && st.node === ''
    state.innerHTML = `
      <p><b>还没连上 billion-context。</b></p>
      <p class="hint">点「启动代理」，许愿台会拉起<b>自己的一份</b>（端口 ${ownPort}，独立数据目录），不依赖 DSH，也不跟 DSH 抢同一个会话库。</p>
      <pre class="bili-cmd">node &lt;bili&gt;/dist/index.js start --host 127.0.0.1 --port ${ownPort}</pre>
      ${noNode ? '<p class="hint bili-warn">没找到系统 Node.js。bili 的存储层要用 <code>node:sqlite</code>，Electron 自带的 Node 没有它，所以必须用系统 Node 22+。</p>' : ''}
      <p class="hint">数据目录：${esc(st?.dataDir || '—')}${st?.configExists ? '' : '（首次启动后生成配置）'}</p>
    `
  }

  async function refreshStats() {
    const box = $('#bili-stats')
    if (!box) return null
    return renderBillionStats(api, box)
  }

  function bind() {
    if (bound) return
    bound = true

    // 窗口缩放后重新算面板高度（fitHeight 见上）
    window.addEventListener('resize', () => fitHeight())

    /** 把一段纯文本摊到输出区（panel 是 bili 自己排版的字符画，必须 pre 保对齐）。 */
    const showOut = (text, note) => {
      const out = $('#bili-acp-out')
      const n = $('#bili-acp-note')
      if (out) {
        out.hidden = false
        out.textContent = String(text || '（空）')
      }
      if (n) n.textContent = note || ''
    }

    // /acp：DSH 里那条命令就是「读 status.panel 原样打印」。拿不到 panel 时
    // 退回 manifest 的版本回执 —— 两条路都在主进程里算好，这里只负责显示。
    $('#btn-bili-acp')?.addEventListener('click', async () => {
      const btn = $('#btn-bili-acp')
      if (btn) btn.disabled = true
      try {
        const r = await api.billionAcp().catch((err) => ({ ok: false, error: friendly(err) }))
        const d = r?.data
        if (r?.ok === false || d?.ok === false) {
          showOut(d?.error || r?.error || '问不到状态', '')
          toast(d?.error || r?.error || '问不到状态', 'error')
          return
        }
        const src = d.source === 'panel' ? 'bili 面板原文' : '版本回执（还没有模型请求进过这个会话）'
        showOut(d.text, `${src} · ${d.origin} · 会话 ${d.conversationId}${d.version ? ` · ${d.version}` : ''}`)
      } finally {
        if (btn) btn.disabled = false
      }
    })

    // /acp-cache：tool:"acp_cache"，提示缓存对账。
    $('#btn-bili-cache')?.addEventListener('click', async () => {
      const btn = $('#btn-bili-cache')
      if (btn) btn.disabled = true
      try {
        const r = await api.billionCache('summary').catch((err) => ({ ok: false, error: friendly(err) }))
        const d = r?.data
        if (r?.ok === false || d?.ok === false) {
          showOut(d?.error || r?.error || '缓存对账失败', '')
          toast(d?.error || r?.error || '缓存对账失败', 'error')
          return
        }
        showOut(d.text, `acp_cache · 会话 ${d.conversationId}`)
      } finally {
        if (btn) btn.disabled = false
      }
    })

    // 压缩总开关：写配置 + 立刻生效，不重启。
    $('#bili-compress')?.addEventListener('change', async (e) => {
      const on = Boolean(e.target.checked)
      const r = await api.billionSetCompress(on).catch((err) => ({ ok: false, error: friendly(err) }))
      const d = r?.data
      if (r?.ok === false || d?.ok === false) {
        toast(d?.error || r?.error || '改不动压缩开关', 'error')
        e.target.checked = !on
        return
      }
      paintSwitch({ compressEnabled: d.enabled, compressActive: d.alive, compressOrigin: d.origin })
      toast(on ? '压缩已开启' : '压缩已关闭，请求直连')
    })

    // 页签：只改 hash，不重载 iframe —— 重设 src 会白屏一下，而 bili 自己的路由认 hash
    $('#bili-tabs')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.bili-tab')
      if (!btn) return
      const p = btn.dataset.page
      if (!BILI_PAGES.includes(p)) return
      page = p
      document.querySelectorAll('#bili-tabs .bili-tab').forEach((n) => n.classList.toggle('on', n === btn))
      const frame = $('#bili-frame')
      if (origin && frame) frame.setAttribute('src', url(origin, p))
    })

    $('#btn-bili-reload')?.addEventListener('click', async () => {
      const btn = $('#btn-bili-reload')
      const frame = $('#bili-frame')
      if (btn) btn.disabled = true
      try {
        const [r] = await Promise.all([
          api.billionStatus().catch((err) => ({ ok: false, error: friendly(err) })),
          refreshStats().catch(() => null),
        ])
        // 强制重载：先把 src 抹掉，paint 的「同地址不重设」才不会挡住刷新
        frame?.removeAttribute('src')
        paint(r?.ok === false ? null : r?.data)
        if (r?.ok === false) toast(r.error || '探测失败', 'error')
      } finally {
        if (btn) btn.disabled = false
      }
    })

    $('#btn-bili-start')?.addEventListener('click', async () => {
      const btn = $('#btn-bili-start')
      if (btn) { btn.disabled = true; btn.textContent = '启动中…' }
      try {
        const r = await api.billionStart().catch((err) => ({ ok: false, error: friendly(err) }))
        const d = r?.data
        if (d?.ok) {
          toast('billion-context 已就绪', 'ok')
          const st = await api.billionStatus().catch(() => null)
          paint(st?.data || d)
        } else {
          toast(d?.error || r?.error || '启动失败', 'error')
          paint(null)
        }
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = '启动代理' }
      }
    })

    $('#btn-bili-open')?.addEventListener('click', async () => {
      const r = await api.billionOpenWeb(origin).catch((err) => ({ ok: false, error: friendly(err) }))
      const d = r?.data
      if (r?.ok === false || d?.ok === false) toast(d?.error || r?.error || '打不开', 'error')
    })

    $('#btn-bili-config')?.addEventListener('click', async () => {
      const r = await api.billionOpenConfig().catch((err) => ({ ok: false, error: friendly(err) }))
      const d = r?.data
      if (r?.ok === false || d?.ok === false) toast(d?.error || r?.error || '打不开配置文件', 'error')
    })
  }

  return {
    /** 进「上下文压缩」分类时调。 */
    async open() {
      const frame = $('#bili-frame')
      const state = $('#bili-state')
      if (!frame || !state) return
      bind()
      refreshStats().catch(() => {})

      state.hidden = false
      state.textContent = '正在连 billion-context…'
      frame.hidden = true

      const r = await api.billionStatus().catch((err) => ({ ok: false, error: friendly(err) }))
      if (r?.ok === false) {
        origin = ''
        state.innerHTML = `<p><b>探测失败。</b></p><p class="hint">${esc(r.error || '')}</p>`
        $('#btn-bili-start')?.removeAttribute('hidden')
        return
      }
      paint(r?.data)
      // 分类刚切过来时，抽屉的高度可能还没稳定（小节刚显示出来），下一帧再量一次
      requestAnimationFrame(() => fitHeight())
    },
    paint,
    fitHeight,
    refreshStats,
  }
}
