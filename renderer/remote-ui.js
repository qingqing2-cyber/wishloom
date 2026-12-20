/**
 * 设置 → 手机连接（2026-12-20，手机端 · M1）。
 * 短剧 / 小说两个设置抽屉共用这一份实现（和 experts-ui.js 一样）。
 *
 * 页面行为：
 *   · 开关「允许手机连接」→ 电脑上起/停远程网关（core/remote/server.js，端口默认 10590）；
 *   · 打开后显示本机局域网地址；点「生成配对码」→ 出二维码（手机扫码即打开移动端页面并自动配对）
 *     和 8 位配对码（不能扫码时在手机上手输）；
 *   · 配对期间每 2 秒刷新一次状态，手机一配对成功就提示并列出设备；
 *   · 设备列表可改名 / 吊销（吊销会立刻踢掉那台手机的实时连接）。
 *
 * 后端：core/main-remote.js 注册的 remote:* IPC；持久化：<数据根>/remote.json。
 */
const fmtTime = (ms) => {
  const n = Number(ms) || 0
  if (!n) return '—'
  try {
    const d = new Date(n)
    const p = (x) => String(x).padStart(2, '0')
    return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
  } catch {
    return '—'
  }
}

const PLATFORM_LABEL = { android: 'Android', ios: 'iPhone', web: '浏览器', windows: 'Windows', mac: 'Mac' }

export function bindRemoteCat(ctx) {
  const { api, el, toast, friendly } = ctx
  const mount = typeof ctx.mount === 'function' ? ctx.mount : () => null
  const done = (e) => (typeof friendly === 'function' ? friendly(e) : String(e?.message || e))

  let bound = false
  let busy = false
  let timer = null
  let info = null
  /** 刚生成的配对码（后端只存哈希，明文只在这里和二维码里出现一次）。 */
  let pair = null // { code, expiresAt, qrSvg, payload }
  let knownDeviceIds = new Set()
  let lastError = ''

  const box = () => mount()

  function stopPoll() {
    if (timer) clearInterval(timer)
    timer = null
  }
  function startPoll() {
    if (timer) return
    timer = setInterval(async () => {
      const b = box()
      if (!b || !document.body.contains(b) || b.offsetParent === null) {
        stopPoll()
        return
      }
      await refresh(true)
    }, 2000)
    timer.unref?.()
  }

  async function call(fn, ...args) {
    if (busy) return null
    busy = true
    try {
      const r = await fn(...args)
      if (!r?.ok) throw new Error(r?.error || '操作失败')
      lastError = ''
      return r.data
    } catch (e) {
      lastError = done(e)
      toast(lastError, 'error')
      return null
    } finally {
      busy = false
    }
  }

  function actionBtn(text, cls, onClick) {
    const b = el('button', `btn mini${cls ? ` ${cls}` : ''}`, text)
    b.type = 'button'
    b.onclick = async () => {
      if (b.disabled) return
      b.disabled = true
      try {
        await onClick(b)
      } finally {
        b.disabled = false
      }
    }
    return b
  }

  function kv(label, value) {
    const row = el('div', 'row')
    row.style.cssText = 'gap:8px;align-items:center;margin:6px 0'
    const k = el('span', 'hint', label)
    k.style.cssText = 'min-width:84px;flex:none'
    const v = el('span', '', value)
    v.style.cssText = 'font-size:12.5px;word-break:break-all'
    row.append(k, v)
    return row
  }

  function paint() {
    const root = box()
    if (!root) return
    if (!bound) {
      bound = true
      root.innerHTML = ''
    }
    root.innerHTML = ''
    if (!info) {
      root.appendChild(el('div', 'hint', '正在读手机连接状态…'))
      return
    }

    // ── 开关 + 运行状态
    const head = el('div', 'row')
    head.style.cssText = 'gap:8px;flex-wrap:wrap;align-items:center;margin:0 0 8px'
    const stateText = info.enabled
      ? info.running
        ? `已开启 · 正在监听${info.port ? ` :${info.port}` : ''}`
        : '已开启，但没有启动成功'
      : '未开启'
    const badge = el('span', `pc-badge${info.running ? ' on' : ''}`, stateText)
    head.appendChild(badge)
    head.appendChild(
      actionBtn(info.enabled ? '关闭手机连接' : '开启手机连接', info.enabled ? 'ghost' : 'primary', async () => {
        const data = await call(api.remoteUpdate, { enabled: !info.enabled })
        if (data) {
          info = data
          if (!data.enabled) pair = null
          toast(data.enabled ? '手机连接已开启' : '手机连接已关闭')
        }
        paint()
      }),
    )
    head.appendChild(actionBtn('刷新', 'ghost', async () => refresh(false)))
    // 右上角：云中继使用说明（外链，浏览器打开官网说明书；安装包里不放任何中继地址）
    const helpLink = el('a', 'hint', '云中继使用说明 ↗')
    helpLink.href = 'https://qingqing2-cyber.github.io/wishloom/relay.html'
    helpLink.target = '_blank'
    helpLink.rel = 'noopener'
    helpLink.style.cssText = 'margin-left:auto;color:var(--accent);text-decoration:none;cursor:pointer;font-size:12.5px;white-space:nowrap'
    helpLink.onclick = (e) => {
      e.preventDefault()
      try {
        api.openExternal?.(helpLink.href)
      } catch {
        /* 打不开浏览器不影响设置页 */
      }
    }
    head.appendChild(helpLink)
    root.appendChild(head)

    if (info.lastError || lastError) {
      const e = el('div', 'hint', `出错了：${lastError || info.lastError}`)
      e.style.cssText = 'color:var(--err);margin:0 0 8px'
      root.appendChild(e)
    }
    if (!info.enabled) {
      const tip = el('div', 'hint', '开启后，同一 Wi-Fi 下的手机可以用浏览器扫码连上来（需要电脑一直开着软件）。')
      tip.style.cssText = 'opacity:.85;margin:0 0 8px'
      root.appendChild(tip)
      return
    }

    // ── 连接设置：端口 / 局域网 / 执行类
    const cfg = el('div', 'preset-card')
    cfg.style.cssText = 'margin:0 0 12px'
    cfg.appendChild(el('div', 'pc-name', '连接设置'))

    const portRow = el('div', 'row')
    portRow.style.cssText = 'gap:8px;align-items:center;margin:8px 0'
    portRow.appendChild(el('span', 'hint', '端口'))
    const portIn = document.createElement('input')
    portIn.type = 'number'
    portIn.min = '1024'
    portIn.max = '65535'
    portIn.step = '1'
    portIn.value = String(info.configuredPort || info.port || 10590)
    portIn.style.cssText = 'width:96px;height:28px;border-radius:8px;border:1px solid var(--line-2);background:var(--bg);color:var(--fg);padding:0 8px;font-size:12.5px'
    portRow.appendChild(portIn)
    portRow.appendChild(
      actionBtn('改端口', 'ghost', async () => {
        const p = Number(portIn.value)
        if (!Number.isInteger(p) || p < 1024 || p > 65535) {
          toast('端口要在 1024–65535 之间', 'warn')
          return
        }
        const data = await call(api.remoteUpdate, { port: p })
        if (data) {
          info = data
          toast(`端口已改成 ${data.port}，手机要重新扫码`)
        }
        paint()
      }),
    )
    cfg.appendChild(portRow)

    const lanRow = el('label', 'row')
    lanRow.style.cssText = 'gap:8px;align-items:center;margin:6px 0;cursor:pointer'
    const lanCb = document.createElement('input')
    lanCb.type = 'checkbox'
    lanCb.checked = Boolean(info.lan)
    lanCb.onchange = async () => {
      const data = await call(api.remoteUpdate, { lan: lanCb.checked })
      if (data) info = data
      else lanCb.checked = !lanCb.checked
      paint()
    }
    lanRow.append(lanCb, el('span', '', '允许同一 Wi-Fi 下的手机连接（关掉后只能电脑本机访问，手机连不上）'))
    cfg.appendChild(lanRow)

    const execRow = el('label', 'row')
    execRow.style.cssText = 'gap:8px;align-items:center;margin:6px 0;cursor:pointer'
    const execCb = document.createElement('input')
    execCb.type = 'checkbox'
    execCb.checked = Boolean(info.allowExec)
    execCb.onchange = async () => {
      const data = await call(api.remoteUpdate, { allowExec: execCb.checked })
      if (data) info = data
      else execCb.checked = !execCb.checked
      paint()
    }
    execRow.append(execCb, el('span', '', '允许手机触发「执行类」操作（起本地模型 / 装插件等；默认关闭，日常用不到）'))
    cfg.appendChild(execRow)
    root.appendChild(cfg)

    // ── 云中继（外网访问）：把电脑主动连到中继上，手机在外面也能连回来
    const relay = info.relay || {}
    const rl = el('div', 'preset-card')
    rl.style.cssText = 'margin:0 0 12px'
    const rlHead = el('div', 'row')
    rlHead.style.cssText = 'gap:8px;align-items:center'
    rlHead.appendChild(el('div', 'pc-name', '外网访问（云中继）'))
    rlHead.appendChild(el('span', `pc-badge${relay.online ? ' on' : ''}`, relay.relayEnabled ? (relay.online ? '已连上中继' : relay.relayUrl ? '正在连中继…' : '还没填地址') : '未开启'))
    rl.appendChild(rlHead)
    const rlTip = el('div', 'hint', '不在同一个 Wi-Fi 时用：把 server/relay.js 部署到一台公网服务器（HTTPS），把地址填在这里并打开开关。电脑会主动出站连中继，不用公网 IP / 端口映射；内容端到端加密，中继只转发密文。')
    rlTip.style.cssText = 'margin:6px 0 8px;opacity:.85'
    rl.appendChild(rlTip)
    const rlRow = el('div', 'row')
    rlRow.style.cssText = 'gap:8px;align-items:center;flex-wrap:wrap;margin:6px 0'
    const rlIn = document.createElement('input')
    rlIn.type = 'text'
    rlIn.placeholder = '中继地址，如 https://relay.example.com'
    rlIn.value = String(relay.relayUrl || '')
    rlIn.style.cssText = 'flex:1;min-width:180px;height:28px;border-radius:8px;border:1px solid var(--line-2);background:var(--bg);color:var(--fg);padding:0 8px;font-size:12.5px'
    rlRow.appendChild(rlIn)
    rlRow.appendChild(
      actionBtn('保存并连接', 'ghost', async () => {
        const data = await call(api.remoteUpdate, { relayUrl: rlIn.value.trim(), relayEnabled: true })
        if (data) {
          info = data
          toast(data.relay?.online ? '已连上云中继' : '已保存，正在连接中继…')
        }
        paint()
      }),
    )
    if (relay.relayEnabled || relay.relayUrl) {
      rlRow.appendChild(
        actionBtn('关闭中继', 'ghost danger', async () => {
          const data = await call(api.remoteUpdate, { relayEnabled: false })
          if (data) info = data
          toast('已关闭云中继')
          paint()
        }),
      )
    }
    rl.appendChild(rlRow)
    if (relay.hostId) {
      const hid = kv('本机标识', relay.hostId)
      rl.appendChild(hid)
    }
    root.appendChild(rl)

    // ── 连接地址
    if (info.running) {
      const boxUrl = el('div', 'preset-card')
      boxUrl.style.cssText = 'margin:0 0 12px'
      boxUrl.appendChild(el('div', 'pc-name', '手机怎么连'))
      const urls = Array.isArray(info.urls) ? info.urls : []
      const lanUrls = urls.filter((u) => !/127\.0\.0\.1|localhost/.test(u))
      if (lanUrls.length) {
        for (const u of lanUrls) boxUrl.appendChild(kv('局域网地址', u))
      } else {
        boxUrl.appendChild(kv('本机地址', urls[0] || `http://127.0.0.1:${info.port}`))
        const warn = el('div', 'hint', '现在只监听本机（或没找到局域网网卡），手机连不上；请确认「允许同一 Wi-Fi 下的手机连接」已开，且电脑连了路由器。')
        warn.style.cssText = 'margin:6px 0 0;color:var(--warn)'
        boxUrl.appendChild(warn)
      }
      const how = el('div', 'hint', '手机和电脑连同一个 Wi-Fi → 用手机相机 / 浏览器扫下面的二维码 → 打开后会自动配对。也可以把地址记下来，以后用手机浏览器直接打开。')
      how.style.cssText = 'margin:8px 0 0;opacity:.85'
      boxUrl.appendChild(how)
      root.appendChild(boxUrl)
    }

    // ── 配对码 / 二维码
    const pairCard = el('div', 'preset-card')
    pairCard.style.cssText = 'margin:0 0 12px'
    pairCard.appendChild(el('div', 'pc-name', '配对手机'))
    const now = Date.now()
    if (pair && (!info.pairing?.active || now > Number(pair.expiresAt || 0))) {
      pair = null
    }
    if (pair) {
      const wrap = el('div', 'row')
      wrap.style.cssText = 'gap:16px;align-items:flex-start;margin-top:10px;flex-wrap:wrap'
      const qrBox = el('div', '')
      qrBox.style.cssText = 'flex:none;width:212px;height:212px;background:#fff;border-radius:10px;display:flex;align-items:center;justify-content:center;overflow:hidden'
      if (pair.qrSvg) {
        qrBox.innerHTML = pair.qrSvg
      } else {
        qrBox.appendChild(el('span', 'hint', '（二维码生成失败，用右边配对码手输）'))
      }
      wrap.appendChild(qrBox)
      const side = el('div', '')
      side.style.cssText = 'flex:1;min-width:200px'
      side.appendChild(el('div', 'hint', pair.relayPayload && pair.payload === pair.relayPayload
        ? '这是「云中继」二维码（在外网、在家都能用）。手机扫码打开中继上的移动端页面 → 自动经中继配对。也可以手动输入配对码：'
        : '在手机上打开移动端页面（或装好的手机 App），点「扫码配对」扫左边二维码；也可以手动输入配对码：'))
      const codeEl = el('div', '', pair.code)
      codeEl.style.cssText = 'font-family:var(--font-mono,monospace);font-size:24px;letter-spacing:3px;font-weight:600;margin:10px 0 6px;user-select:all'
      side.appendChild(codeEl)
      const left = Math.max(0, Math.round((Number(pair.expiresAt) - Date.now()) / 1000))
      const exp = el('div', 'hint', `有效期还剩约 ${Math.floor(left / 60)} 分 ${left % 60} 秒 · 只能用一次`)
      side.appendChild(exp)
      const bar = el('div', 'row')
      bar.style.cssText = 'gap:8px;margin-top:10px'
      bar.appendChild(
        actionBtn('取消配对', 'ghost', async () => {
          const data = await call(api.remotePairCancel)
          pair = null
          if (data) info = data
          paint()
        }),
      )
      side.appendChild(bar)
      wrap.appendChild(side)
      pairCard.appendChild(wrap)
    } else {
      const bar = el('div', 'row')
      bar.style.cssText = 'gap:8px;align-items:center;margin-top:8px'
      bar.appendChild(
        actionBtn('生成配对码', 'primary', async () => {
          const data = await call(api.remotePairStart)
          if (!data) return paint()
          pair = data
          lastError = ''
          paint()
        }),
      )
      bar.appendChild(el('span', 'hint', '点一下会出一个二维码 + 8 位配对码，5 分钟内有效、只用一次'))
      pairCard.appendChild(bar)
    }
    root.appendChild(pairCard)

    // ── 已配对设备
    const devCard = el('div', 'preset-card')
    devCard.style.cssText = 'margin:0 0 12px'
    const devHead = el('div', 'row')
    devHead.style.cssText = 'gap:8px;align-items:center;justify-content:space-between'
    devHead.appendChild(el('div', 'pc-name', `已配对的设备（${(info.devices || []).length}）`))
    devCard.appendChild(devHead)
    const devices = Array.isArray(info.devices) ? info.devices : []
    if (!devices.length) {
      const empty = el('div', 'hint', '还没有手机配对过。')
      empty.style.cssText = 'margin-top:6px'
      devCard.appendChild(empty)
    }
    for (const d of devices) {
      const row = el('div', 'row')
      row.style.cssText = 'gap:8px;align-items:center;flex-wrap:wrap;margin-top:8px;padding-top:8px;border-top:1px solid var(--line)'
      const meta = el('div', '')
      meta.style.cssText = 'flex:1;min-width:180px'
      const n = el('div', '', `${d.name || '手机'}`)
      n.style.cssText = 'font-size:13px;font-weight:500'
      meta.appendChild(n)
      const sub = el('div', 'hint', `${PLATFORM_LABEL[d.platform] || d.platform || '未知设备'} · 配对于 ${fmtTime(d.createdAt)} · 最近在线 ${fmtTime(d.lastSeenAt)}${d.lastIp ? ` · ${d.lastIp}` : ''}`)
      meta.appendChild(sub)
      const acts = el('div', 'row')
      acts.style.cssText = 'gap:6px'
      acts.appendChild(
        actionBtn('改名', 'ghost', async () => {
          const name = window.prompt('给这台设备起个名字（显示在电脑上，方便认出是谁的手机）', d.name || '')
          if (name == null) return
          const data = await call(api.remoteRenameDevice, d.id, String(name).trim())
          if (data) {
            toast('已改名')
            await refresh(false)
          }
        }),
      )
      acts.appendChild(
        actionBtn('吊销', 'ghost danger', async () => {
          const yes = window.confirm(`吊销「${d.name || '手机'}」？这台手机会立刻断开，想再连要重新扫码配对。`)
          if (!yes) return
          const data = await call(api.remoteRevokeDevice, d.id)
          if (data) {
            toast('已吊销，那台手机需要重新扫码')
            await refresh(false)
          }
        }),
      )
      row.append(meta, acts)
      devCard.appendChild(row)
    }
    root.appendChild(devCard)
  }

  async function refresh(silent = false) {
    if (!box()) return
    try {
      const r = await api.remoteStatus()
      if (!r?.ok) throw new Error(r?.error || '读取失败')
      const next = r.data || null
      // 配对成功探测：之前见过 k 台，现在多了 → 提示并清掉配对码
      if (next && info) {
        const before = knownDeviceIds
        const nowIds = new Set((next.devices || []).map((d) => d.id))
        const added = [...nowIds].filter((id) => !before.has(id))
        if (added.length) {
          const d = (next.devices || []).find((x) => x.id === added[0])
          toast(`手机配对成功：${d?.name || '新设备'}`)
          pair = null
        }
      }
      info = next
      knownDeviceIds = new Set(((info && info.devices) || []).map((d) => d.id))
      if (pair && info?.pairing && !info.pairing.active) pair = null
    } catch (e) {
      if (!silent) {
        lastError = done(e)
      }
    }
    paint()
    if (info && info.enabled) startPoll()
    else stopPoll()
  }

  return {
    async open() {
      if (!bound) {
        bound = true
        const root = box()
        if (root) root.innerHTML = ''
      }
      await refresh(false)
    },
    async refresh() {
      await refresh(false)
    },
  }
}
