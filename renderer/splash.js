/* ============================================================ 启动动画
 *
 * 每个页面（主页 / 短剧 / 小说 / 登录）都挂这一份，页面上只需要一个空壳：
 *
 *     <div id="splash"></div>
 *     <script src="splash.js"></script>
 *
 * 里面那个环里的 logo 就是界面里那一枚（renderer/logo/mark-104.png）。
 *
 * 这里曾经是「把 logo 拆成带 class 的几块 SVG，按底座 → 门 → 光 → 星 → 光环
 * 的顺序分块入场」。换成用户给的原图之后这套拆不动了：那枚标是一张柔光
 * 插画（玻璃球 + 球面高光 + 星屑 + 圆弧拱门），拆成 path 就等于重画，
 * 重画出来的又是另一张图 —— 上次就是这么错的。
 * 所以现在整枚一起入场：先淡入放大，再慢呼吸，底下垫一层暖光晕跟着呼吸。
 * 只有一层在动，但它动的是真东西。
 *
 * 进度环为什么不显示百分比：Electron 里读配置、列项目都是毫秒级，
 * 没有能报进度的阶段。硬编一个数字只是把「假装」写得更具体。
 * 所以环只表示两件事 —— 在动、以及快好了。真的好了才补满并淡出。
 */
;(function () {
  'use strict'

  // 再快也至少让人看清这套动作。开屏里最慢的一段是金色光环（.34s 起、0.95s 画完，
  // 也就是 1.29s 才绕到顶），名字和副标题在 0.5s / 0.62s 才开始升。
  // 少于 1.7 秒就收，人只会看到「闪了一下」，那就不叫动画了。
  //
  // 现在还要容下藤蔓：它跟着环的进度长，环爬到 78% 用满 2600ms（见 crawl），
  // 藤蔓归一化到 0.78 就画满 —— 所以开屏至少得撑到 2600ms 之后，
  // 否则藤蔓还没铺满就被淡出了，那正是「藤蔓太少」的观感来源之一。
  // 2900 = 2600（长满）+ 300（停一拍让人看清「满了」）。
  var MIN_MS = 2900
  var MAX_MS = 9000 // 兜底：谁忘了调 done()，也不能永远盖着
  // 环补满那一下也要看得见：真加载完得太快时，先让爬升走够 0.62 秒再补满，
  // 否则 0.18 秒的 transition 会像「环瞬间跳到底」，看着像卡了一下。
  var RAMP_MS = 620
  // 真加载完后，从当前进度连续补满；不要一帧跳到 100% 把藤蔓也拽满。
  var FILL_MS = 420

  var RING_R = 78
  var RING_LEN = 2 * Math.PI * RING_R

  var startedAt = 0
  var progress = 0
  var doneAt = 0
  var filled = false
  var timer = 0
  var root = null
  var bar = null

  // 设置 → 界面 → 启动动画：关了就跳过最短停留，页面一就绪立刻收。
  // 读配置是异步的（主进程 config:get），没读到前按默认「开」处理；
  // done() 会等这一次读取落地再决定停留多久，所以不会因竞态漏掉关闭。
  var skipAnim = false
  var cfgDone = false
  var cfgReady = (function () {
    try {
      var api = window.manju
      if (!api || typeof api.getConfig !== 'function') return Promise.resolve()
      return Promise.resolve(api.getConfig())
        .then(function (res) {
          if (res && res.ok === false) return
          var cfg = res && res.data ? res.data : res
          skipAnim = !!(cfg && cfg.ui && cfg.ui.launchAnimation === false)
        })
        .catch(function () {})
        .then(function () {
          cfgDone = true
        })
    } catch (e) {
      return Promise.resolve().then(function () {
        cfgDone = true
      })
    }
  })()

  // 分几段爬：前 40% 快（第一眼要有反应），后面越来越慢，
  // 停在 0.78 —— 剩下的留给真的加载完。
  //
  // 注意这里看的是 filled 而不是 doneAt：加载完到「补满」之间还隔着
  // 一两秒（见 done 里的 untilFill），那段时间环必须继续爬。
  // 早先按 doneAt 停，结果环卡在 11% 一动不动地等一秒多，
  // 看着像死了 —— 转场动画里最糟的不是慢，是不动。
  function crawl () {
    if (!bar || filled) return
    var t = Math.min(1, (Date.now() - startedAt) / 2600)
    // easeOutQuad，然后压到 78%
    var e = 1 - (1 - t) * (1 - t)
    setProgress(e * 0.78)
    if (t < 1) timer = setTimeout(crawl, 60)
  }

  function setProgress (p) {
    progress = Math.max(0, Math.min(1, p))
    if (!bar) return
    bar.style.strokeDashoffset = String(RING_LEN * (1 - progress))
    // 藤蔓跟着环一起长 —— 用户要的是「速度同步」，不是各转各的。
    // 主藤吃满全程，枝条延后 28% 才开始（先主干后枝条，看着像在生长
    // 而不是一张图整体放大）。
    if (root) {
      root.style.setProperty('--grow', String(progress))
      root.style.setProperty('--grow2', String(Math.max(0, (progress - 0.16) / 0.84)))
    }
  }

  /**
   * 四角藤蔓。几何在 renderer/splash-vine.js 里生成（页面里那份静态首帧
   * 用的也是它），这里只取一份；没加载那个文件时退回一段极简的，宁可稀一点，
   * 也不能没有。
   */
  function vine () {
    if (window.WishVine && window.WishVine.markup) return window.WishVine.markup()
    return (
      '<svg class="splash-vine" viewBox="0 0 1200 800" preserveAspectRatio="none" aria-hidden="true">' +
      '<g class="vine-stem">' +
      '<path pathLength="1" d="M-30 -30 C 260 180, 380 240, 470 330"/>' +
      '<path pathLength="1" d="M1230 -30 C 940 180, 820 240, 730 330"/>' +
      '<path pathLength="1" d="M-30 830 C 260 620, 380 560, 470 470"/>' +
      '<path pathLength="1" d="M1230 830 C 940 620, 820 560, 730 470"/>' +
      '</g>' +
      '</svg>'
    )
  }

  function markup () {
    return (
      vine() +
      '<div class="splash-ring">' +
      '<svg class="ring" viewBox="0 0 172 172" aria-hidden="true">' +
      '<defs><linearGradient id="wishRingGrad" x1="0" y1="0" x2="1" y2="1">' +
      '<stop offset="0" stop-color="#E9A23B"/><stop offset=".55" stop-color="#F6C56B"/>' +
      '<stop offset="1" stop-color="#8FB6EA"/></linearGradient></defs>' +
      '<circle class="ring-track" cx="86" cy="86" r="' + RING_R + '"/>' +
      '<circle class="ring-bar" cx="86" cy="86" r="' + RING_R + '"/>' +
      '</svg>' +
      logo() +
      '</div>' +
      '<div class="splash-name">许愿台</div>' +
      '<div class="splash-sub">把一句话，写成一场戏</div>'
    )
  }

  /**
   * 环里的标。位图 + 一层暖光晕。
   *
   * 光晕为什么单独一层而不是给 img 加 drop-shadow：drop-shadow 在浅色底上
   * 会显脏（边缘发灰），而原图自己带柔光，再加影子等于把光包住。
   * 单独一个 radial-gradient 圆斑垫在下面，呼吸时只改它的 opacity 和 scale，
   * 像素不会被重采样，也就不会出噪点。
   *
   * 尺寸写死 104（= .splash-mark 的 CSS 宽度），与 renderer/logo/mark-104.png
   * 一致；logo.js 的尺寸表里也有 104 这一档。
   */
  function logo () {
    return (
      '<div class="splash-mark">' +
      '<span class="splash-glow" aria-hidden="true"></span>' +
      '<img src="logo/mark-104.png" width="104" height="104" alt="" aria-hidden="true" draggable="false">' +
      '</div>'
    )
  }

  function mount () {
    if (root) return root
    root = document.getElementById('splash')
    if (!root) {
      // 页面没给壳就自己补一个 —— 少写一行不该等于没有开屏
      root = document.createElement('div')
      root.id = 'splash'
      document.body.insertBefore(root, document.body.firstChild)
    }
    root.className = 'splash'
    // 页面把结构直接写在文档里了（四个页面都是），这里只接管，不重建 ——
    // 重建会把「首帧就已经画好的那屏」闪掉一下，正是要消灭的空白。
    if (!root.querySelector('.splash-ring')) {
      root.innerHTML = markup()
    } else if (!root.querySelector('.splash-vine')) {
      // 骨架为了体积只写死了环 + 标 + 名字，藤蔓在这里补上。
      // 它本来就从 0 开始长（--grow=0 时 stroke-dashoffset=1 整条不可见），
      // 所以「脚本注入」与「写死在文档里」在观感上没有差别。
      root.insertAdjacentHTML('afterbegin', vine())
    }
    bar = root.querySelector('.ring-bar')
    if (bar) bar.style.strokeDasharray = String(RING_LEN)
    startedAt = Date.now()
    setProgress(0.02)
    crawl()
    // 兜底：谁都没说「好了」，到点也得让开
    setTimeout(function () {
      if (!doneAt) done()
    }, MAX_MS)
    return root
  }

  /** 真的好了：补满环，再淡出。可以重复调，只生效一次。 */
  function done () {
    if (doneAt) return
    doneAt = Date.now()
    if (!root) {
      // 还没挂就被叫停：不用演了
      return
    }
    if (!cfgDone) {
      cfgReady.then(function () {
        if (root) finishDone()
      })
      return
    }
    finishDone()
  }

  function finishDone () {
    var waited = Date.now() - startedAt
    if (skipAnim) {
      // 关掉启动动画：不等爬升、不等补满，直接收屏。
      filled = true
      clearTimeout(timer)
      root.style.transition = 'none'
      root.classList.add('gone')
      setTimeout(function () {
        if (root && root.parentNode) root.parentNode.removeChild(root)
        root = null
        bar = null
      }, 20)
      return
    }
    // 两件事都要满足才补满：
    // ① 爬升走够 RAMP_MS —— 环得先动起来，补满才是「结束」而不是「跳到底」；
    // ② 总时长够 MIN_MS - 180 —— 补满之后只留 180ms 给人看，不让人对着
    //    一个已经 100% 却还盖着屏幕的环干等。
    var untilFill = Math.max(RAMP_MS, MIN_MS - 180)
    var delay = Math.max(0, untilFill - waited)
    setTimeout(function () {
      filled = true
      clearTimeout(timer)
      var from = progress
      var fillStarted = Date.now()
      function fillFrame () {
        var t = Math.min(1, (Date.now() - fillStarted) / FILL_MS)
        var eased = 1 - (1 - t) * (1 - t)
        setProgress(from + (1 - from) * eased)
        if (t < 1) {
          requestAnimationFrame(fillFrame)
          return
        }
        setTimeout(function () {
          root.classList.add('gone')
          // 收尾比 .splash 的 transition（0.85s）多留 60ms 再摘节点，
          // 早一步会硬切；晚太多会让一个透明层继续挡着鼠标。
          setTimeout(function () {
            if (root && root.parentNode) root.parentNode.removeChild(root)
            root = null
            bar = null
          }, 910)
        }, 180)
      }
      requestAnimationFrame(fillFrame)
    }, delay)
  }

  window.WishSplash = {
    mount: mount,
    done: done,
    setProgress: setProgress,
    get progress () {
      return progress
    },
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount)
  } else {
    mount()
  }
})()
