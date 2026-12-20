/**
 * 渲染层的崩溃兜底 —— 必须在任何其它脚本之前加载。
 *
 * 为什么需要：打包成 exe 之后用户看不到控制台。页面里一个没接住的异常
 * （某个 onclick 里写错了变量、某个 await 后面没 catch）会表现为
 * 「点这个按钮没反应」，而用户能提供的线索只有「点了没反应」。
 *
 * 这里做三件事：
 *   1. 把错误送到主进程写进 crash.log（带上页面名、行号、栈）；
 *   2. 控制台照旧打印，开发时不受影响；
 *   3. **整页起不来时给一条自救的路**（2026-12-06 审计）：
 *      页面主脚本没加载上 / 解析失败 / 启动时就抛错，屏幕会一直是一片白，
 *      用户只能强杀重开。现在会等一小会儿，确认页面确实没起来，就在中间
 *      放一张说明卡：重新加载 / 复制错误信息。正常出错的页面不受影响
 *      （各页面自己的 toast 照旧），这里只在「整页没起来」时出现。
 *
 * 页面启动完成时必须调一次 window.__markBooted()（各页面 boot 结束时调），
 * 否则会被误判成「没起来」。
 */
;(function () {
  if (window.__errorGuardInstalled) return
  window.__errorGuardInstalled = true

  // 同一个错误在一个页面里只上报一次
  var reported = Object.create(null)
  var MAX_REPORT = 40
  var reportCount = 0
  // 最近几条错误，给兜底卡片的「复制错误信息」用
  var recent = []
  var booted = false
  var panelShown = false
  var bootTimer = null

  function pageName() {
    try {
      var p = location.pathname.split(/[\\/]/).pop()
      return p || 'unknown'
    } catch {
      return 'unknown'
    }
  }

  function pushRecent(kind, message, detail) {
    try {
      recent.push({
        kind: kind,
        page: pageName(),
        message: String(message == null ? '' : message).slice(0, 500),
        detail: String(detail == null ? '' : detail).slice(0, 2000),
        at: new Date().toISOString(),
      })
      if (recent.length > 6) recent.shift()
    } catch {
      /* ignore */
    }
  }

  function report(kind, message, detail) {
    try {
      pushRecent(kind, message, detail)
      var key = kind + '|' + String(message).slice(0, 200)
      if (reported[key]) return
      reported[key] = 1
      if (++reportCount > MAX_REPORT) return
      // 暴露在 window 上的名字是 manju（见 preload.mjs 的 exposeInMainWorld），
      // 不是 api —— 页面里那句 `const api = window.manju` 只是局部别名。
      var bridge = window.manju
      if (!bridge || typeof bridge.reportError !== 'function') return
      // 不 await：报错本身不能阻塞页面
      bridge.reportError({
        kind: kind,
        page: pageName(),
        message: String(message == null ? '' : message).slice(0, 2000),
        detail: String(detail == null ? '' : detail).slice(0, 8000),
        at: new Date().toISOString(),
      })
    } catch {
      /* 上报失败就算了，不能在兜底里再抛 */
    }
  }

  /** 页面启动完成。各页面 boot 结束时调用；可重复调用。 */
  window.__markBooted = function () {
    booted = true
    if (bootTimer) {
      clearTimeout(bootTimer)
      bootTimer = null
    }
    hidePanel()
  }

  function summaryText() {
    if (!recent.length) return '（没有抓到具体错误）'
    return recent
      .map(function (r) {
        return '[' + r.at + '] ' + r.kind + ' @ ' + r.page + '\n' + r.message + (r.detail ? '\n' + r.detail : '')
      })
      .join('\n\n')
  }

  function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).catch(function () {})
        return true
      }
    } catch {
      /* ignore */
    }
    try {
      var ta = document.createElement('textarea')
      ta.value = text
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      document.execCommand('copy')
      document.body.removeChild(ta)
      return true
    } catch {
      return false
    }
  }

  /** 屏幕上是不是基本什么都没有（白屏）。有字就别盖一层说明卡挡着人家用。 */
  function looksBlank() {
    try {
      var t = document.body && document.body.innerText ? document.body.innerText.trim() : ''
      return t.length <= 40
    } catch {
      return false
    }
  }

  function el(tag, style, text) {
    var n = document.createElement(tag)
    if (style) n.setAttribute('style', style)
    if (text != null) n.textContent = text
    return n
  }

  function hidePanel() {
    var old = document.getElementById('__crash_panel')
    if (old && old.parentNode) old.parentNode.removeChild(old)
    panelShown = false
  }

  function showPanel(reason) {
    if (booted || panelShown) return
    try {
      if (!document.body) return
      panelShown = true
      var wrap = el(
        'div',
        'position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;' +
          'background:rgba(20,20,24,.55);padding:24px;font-family:system-ui,"Segoe UI","Microsoft YaHei",sans-serif;',
      )
      wrap.id = '__crash_panel'

      var card = el(
        'div',
        'max-width:560px;width:100%;background:var(--bg,#fff);color:var(--fg,#222);border-radius:14px;' +
          'box-shadow:0 18px 48px rgba(0,0,0,.28);padding:22px 22px 18px;line-height:1.65;',
      )
      card.appendChild(el('div', 'font-size:17px;font-weight:700;margin-bottom:6px;', '这一页没能启动'))
      card.appendChild(
        el(
          'div',
          'font-size:13px;opacity:.78;margin-bottom:12px;',
          '通常是某个文件没加载上，或者刚更新完、缓存还是旧的。你写的东西都在磁盘上，没有丢。',
        ),
      )
      card.appendChild(el('div', 'font-size:12px;opacity:.6;margin-bottom:14px;', '原因：' + (reason || '页面启动超时')))

      var detail = el(
        'pre',
        'font-size:11px;line-height:1.5;max-height:26vh;overflow:auto;white-space:pre-wrap;word-break:break-all;' +
          'background:rgba(127,127,127,.10);border-radius:8px;padding:10px;margin:0 0 14px;',
        summaryText(),
      )
      card.appendChild(detail)

      var row = el('div', 'display:flex;gap:10px;flex-wrap:wrap;')
      var reload = el(
        'button',
        'flex:0 0 auto;padding:8px 16px;border-radius:9px;border:0;cursor:pointer;font-size:13px;' +
          'background:var(--accent,#3b6ef5);color:#fff;font-weight:600;',
        '重新加载',
      )
      reload.onclick = function () {
        try {
          location.reload()
        } catch {
          /* ignore */
        }
      }
      var copy = el(
        'button',
        'flex:0 0 auto;padding:8px 16px;border-radius:9px;cursor:pointer;font-size:13px;' +
          'background:transparent;color:inherit;border:1px solid rgba(127,127,127,.45);',
        '复制错误信息',
      )
      copy.onclick = function () {
        copyText(summaryText())
        copy.textContent = '已复制'
      }
      var open = el(
        'button',
        'flex:0 0 auto;padding:8px 16px;border-radius:9px;cursor:pointer;font-size:13px;' +
          'background:transparent;color:inherit;border:1px solid rgba(127,127,127,.45);',
        '打开日志文件夹',
      )
      open.onclick = function () {
        // crash.log 就在数据根目录下（main.js:641 path.join(store.homeRoot(),'crash.log')），
        // 所以打开数据根即可。getPaths 返回的是 {ok,data} 外壳，要拆一层。
        try {
          var b = window.manju
          if (!b || typeof b.getPaths !== 'function') return
          Promise.resolve(b.getPaths())
            .then(function (r) {
              var d = r && r.ok ? r.data : null
              var dir = d && d.dataRoot
              if (dir && typeof b.openPath === 'function') return b.openPath(dir)
            })
            .catch(function () {})
        } catch {
          /* ignore */
        }
      }
      row.appendChild(reload)
      row.appendChild(copy)
      row.appendChild(open)
      card.appendChild(row)

      card.appendChild(
        el(
          'div',
          'font-size:11px;opacity:.55;margin-top:12px;',
          '还不行的话，把「复制错误信息」的内容发给作者，再附上这一步之前你点了什么。',
        ),
      )

      wrap.appendChild(card)
      document.body.appendChild(wrap)
    } catch {
      /* 兜底里再出错就什么都别做了 */
    }
  }

  /** 主进程/页面可以主动叫出来（比如「帮助 → 报个问题」里附一段说明）。 */
  window.__showCrashPanel = showPanel

  window.addEventListener(
    'error',
    function (e) {
      // 资源加载失败（img/script 404）也会走这里，但 e.error 是 null；
      // 那种不是代码 bug，单独标一下就够了，不当崩溃处理。
      if (e && e.error) {
        report('renderer-error', e.message, e.error && e.error.stack)
        // 页面还没起来、屏幕上又是空的，才把说明卡放出来；已经有内容就别挡着。
        if (!booted && looksBlank()) showPanel('启动时出错了：' + String(e.message || '').slice(0, 160))
        return
      }
      var t = e && e.target
      if (t && t !== window) {
        var what = t.tagName ? t.tagName.toLowerCase() : 'resource'
        var src = t.src || t.href || ''
        if (src) {
          report('resource-error', what + ' 加载失败', src)
          // 主脚本没加载上 = 整页不会有任何反应，直接给自救入口
          if (what === 'script' && !booted) {
            setTimeout(function () {
              if (!booted) showPanel('有个脚本没加载上：' + String(src).split(/[\\/]/).pop())
            }, 400)
          }
        }
        return
      }
      // 剩下的这种：没有 error 对象、target 又是 window —— 典型是本地文件
      // （file://）下被浏览器抹成 "Script error." 的脚本异常：拿不到栈，
      // 但「这一页起不来」这件事是真的，该给的自救入口一样要给。
      if (e && e.message) {
        // "Script error." 是浏览器对本地文件里脚本异常的统一遮盖，给用户看没意义
        var friendly = /^script error\.?$/i.test(String(e.message).trim())
          ? '有个脚本一开始就出错了'
          : String(e.message)
        report('renderer-error', friendly, '(浏览器没给细节)')
        if (!booted && looksBlank()) showPanel('启动时出错了：' + friendly.slice(0, 160))
      }
    },
    true,
  )

  window.addEventListener('unhandledrejection', function (e) {
    var r = e && e.reason
    var msg = r && r.message ? r.message : String(r)
    report('unhandledrejection', msg, r && r.stack ? r.stack : '')
  })

  // 页面启动看门狗：正常页面 1～3 秒就起来了。20 秒还没报到，且屏幕上确实
  // 什么都没有（白屏），才当成「没起来」——只看时间会冤枉慢磁盘/大项目的机器，
  // 所以必须再加一条「屏幕上没有字」的判断。
  function armWatchdog() {
    if (bootTimer) clearTimeout(bootTimer)
    bootTimer = setTimeout(function () {
      if (booted) return
      if (!looksBlank()) return
      showPanel('等了 20 秒，页面还没启动完')
    }, 20000)
  }
  if (document.readyState === 'complete') armWatchdog()
  else window.addEventListener('load', armWatchdog, { once: true })

  // 拖放防导航（2026-12-19 审计）：把网址或 .html 文件拖进窗口，Chromium 默认会让
  // 整页导航过去 —— 页面被换掉、preload 还挂在窗口上。非输入框区域的 dragover/drop
  // 在捕获阶段直接 preventDefault，浏览器就不会执行「拖放导航」这个默认动作；
  // 输入框自己的图片拖入/文本拖入处理不受影响。主进程侧另有 will-navigate 兜底。
  function isEditable(t) {
    try {
      return !!(t && t.closest && t.closest('input, textarea, [contenteditable="true"], [contenteditable=""]'))
    } catch {
      return false
    }
  }
  window.addEventListener('dragover', function (e) { if (!isEditable(e.target)) e.preventDefault() }, true)
  window.addEventListener('drop', function (e) { if (!isEditable(e.target)) e.preventDefault() }, true)
})()
