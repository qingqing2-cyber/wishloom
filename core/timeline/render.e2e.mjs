/**
 * 剪辑工作台 · 真 Chromium 渲染探针（2026-12-25）
 *
 * 在真 Electron 隐藏窗口里加载 tests/e2e/timeline-probe.html（真 style.css + 真 cut-studio.js ES module +
 * 真 #cut-studio DOM），用真 DOM 事件（click / KeyboardEvent）与真 CSS 布局走一遍：
 *   渲染 5 轨 / V1 片段真实像素宽度 / 标尺 / 总时长 → 点片段选中 → 键盘 S 分割 →
 *   Agent 胶囊事件 → need-confirm 按钮 → 预览切段与字幕 → 全宽 class。
 *
 * 目的：假 DOM 单测防逻辑错；这一支防「真浏览器里样式没生效 / 事件没挂上 / module 语法或 import 跑挂」。
 *
 * 跑法：node_modules/.bin/electron core/timeline/render.e2e.mjs
 * 无桌面会话：ELECTRON_RUN_AS_NODE= node_modules/.bin/electron --disable-gpu --no-sandbox core/timeline/render.e2e.mjs
 */
import { createRequire } from 'node:module'
const { app, BrowserWindow } = createRequire(import.meta.url)('electron')
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '../..')

// 独立 Chromium profile：e2e 会清 localStorage 里的布局键，绝不能清到用户真实软件里
const e2eProfile = path.join(ROOT, 'tests/e2e/out/electron-profile-render')
fs.mkdirSync(e2eProfile, { recursive: true })
app.setPath('userData', e2eProfile)

let bad = 0
let total = 0
const pass = (m) => { total += 1; console.log(`  ✓ ${m}`) }
const fail = (m) => { total += 1; bad += 1; console.log(`  ✗ ${m}`) }

const SETUP = `
  // 每次探针从默认布局开始（拖动测试会把布局存进 localStorage）
  try { window.localStorage.removeItem('manju.cut.layout.v1') } catch { /* ignore */ }
  const { mountCutStudio } = await window.__modReady
  const doc = {
    version: 1, projectId: 'p1', chapterId: 'ch1', width: 1080, height: 1920, fps: 30, revision: 3,
    tracks: [
      { id: 'V1', type: 'video', name: '主视频', locked: false, muted: false, hidden: false, clips: [
        { id: 'v_EP01-S01', trackId: 'V1', kind: 'video', name: 'EP01-S01', material: { shotId: 'EP01-S01', file: 'v/s1.mp4', sourceDurationUs: 3000000 }, sourceInUs: 0, targetStartUs: 0, targetDurationUs: 3000000, speed: 1, volume: 1, text: null },
        { id: 'v_EP01-S02', trackId: 'V1', kind: 'video', name: 'EP01-S02', material: { shotId: 'EP01-S02', file: 'v/s2.mp4', sourceDurationUs: 2000000 }, sourceInUs: 0, targetStartUs: 3000000, targetDurationUs: 2000000, speed: 1, volume: 1, text: null },
      ] },
      { id: 'V2', type: 'video', name: '叠加', locked: false, muted: false, hidden: false, clips: [] },
      { id: 'T1', type: 'text', name: '字幕', locked: false, muted: false, hidden: false, clips: [
        { id: 't_s1', trackId: 'T1', kind: 'text', name: '第一句', material: { shotId: 'EP01-S01', file: '', sourceDurationUs: 0 }, sourceInUs: 0, targetStartUs: 0, targetDurationUs: 2500000, speed: 1, volume: 1, text: { content: '第一句台词' } },
        { id: 't_s2', trackId: 'T1', kind: 'text', name: '第二句', material: { shotId: 'EP01-S02', file: '', sourceDurationUs: 0 }, sourceInUs: 0, targetStartUs: 3000000, targetDurationUs: 2000000, speed: 1, volume: 1, text: { content: '第二句台词' } },
      ] },
      { id: 'A1', type: 'audio', name: '配音', locked: false, muted: false, hidden: false, clips: [] },
      { id: 'A2', type: 'audio', name: '音乐', locked: false, muted: false, hidden: false, clips: [] },
    ],
  }
  const calls = []
  const state = {
    project: { id: 'p1', title: '探针剧', aspectRatio: '9:16', chapters: [{ id: 'ch1', name: '第1集' }], shots: [] },
    chapterId: 'ch1', viewMode: 'editor', lastPanesView: 'assets',
  }
  const api = {
    timelineRead: async () => ({ ok: true, data: { exists: true, doc, revision: 3, canUndo: false, canRedo: false, undoEntries: [] } }),
    timelineSeed: async () => ({ ok: true, data: { ok: true, seeded: true, revision: 1, doc, canUndo: false, canRedo: false } }),
    timelineDispatch: async (pid, cid, req) => {
      calls.push({ command: req.command, args: req.args, baseRevision: req.baseRevision })
      return { ok: true, data: { ok: true, command: req.command, revision: 4, changedClipIds: [], summary: 'ok', doc, canUndo: true, canRedo: false } }
    },
    mediaUrl: () => '',
    onTimelineChanged: () => () => {},
    onAgentEvent: (fn) => { window.__agentFn = fn; return () => {} },
    editorApprove: async () => ({ ok: true, data: {} }),
    editorSkip: async () => ({ ok: true, data: {} }),
  }
  const $ = (sel) => document.querySelector(sel)
  const s = mountCutStudio({
    api, state, $, toast: () => {}, absOf: (r) => '/abs/' + r,
    setViewMode: (m) => { state.viewMode = m; return Promise.resolve({ ok: true }) },
    confirm: async () => true,
  })
  s.bind()
  s.applyMode()
  await s.open()
  window.__probe = { s, state, calls, agent: (ev) => window.__agentFn && window.__agentFn(ev) }
  return true
`

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1100,
    height: 800,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  })
  const errors = []
  win.webContents.on('console-message', (_e, level, message) => {
    if (level >= 3) errors.push(message)
  })
  await win.loadFile(path.join(ROOT, 'tests/e2e/timeline-probe.html'))
  await win.webContents.executeJavaScript(`window.__modReady.then(() => true)`)
  const run = (code) => win.webContents.executeJavaScript(`(async () => { ${code} })()`)
  await run(SETUP)

  console.log('\n[1] 真 DOM + 真 CSS 渲染')
  const r1 = await run(`return {
    lanes: document.querySelectorAll('#cs-lanes .cs-lane').length,
    heads: document.querySelectorAll('#cs-heads .cs-head').length,
    v1clips: document.querySelectorAll('#cs-lanes .cs-lane:first-child .cs-clip').length,
    w: Math.round(document.querySelector('#cs-lanes .cs-lane:first-child .cs-clip').getBoundingClientRect().width),
    dur: document.querySelector('#cs-dur').textContent,
    ticks: document.querySelectorAll('#cs-ruler .cs-ruler-tick').length,
    playhead: document.querySelector('#cs-playhead').style.left,
    emptyHidden: document.querySelector('#cs-empty').hidden,
  }`)
  r1.lanes === 5 && r1.heads === 5 ? pass('真 DOM 渲染出 5 条轨（头 + 轨道）') : fail(`轨道数不对：${JSON.stringify(r1)}`)
  r1.v1clips === 2 ? pass('V1 渲染出 2 个片段') : fail(`V1 片段数不对：${r1.v1clips}`)
  Math.abs(r1.w - 120) <= 2 ? pass(`CSS 生效：3s 片段真实像素宽 ${r1.w}px ≈ 120px（40px/s）`) : fail(`片段宽度不对：${r1.w}px`)
  r1.dur === '00:05.00' ? pass('总时长显示 00:05.00') : fail(`总时长不对：${r1.dur}`)
  r1.ticks >= 3 ? pass(`标尺刻度 ${r1.ticks} 个`) : fail(`标尺刻度太少：${r1.ticks}`)
  r1.playhead === '0px' && r1.emptyHidden === true ? pass('播放头在 0px、空态隐藏（有 doc）') : fail(`初始状态不对：${JSON.stringify(r1)}`)

  console.log('\n[2] 真点击 + 真键盘事件')
  const r2 = await run(`
    document.querySelector('#cs-lanes .cs-lane:first-child .cs-clip').click()
    window.__probe.s.seek(1500000)
    return {
      sel: window.__probe.s.getState().selectedClipId,
      insp: document.querySelectorAll('#cs-insp .cs-insp-title').length,
      selClass: document.querySelector('#cs-lanes .cs-lane:first-child .cs-clip').className.includes('sel'),
    }
  `)
  r2.sel === 'v_EP01-S01' && r2.insp >= 1 && r2.selClass ? pass('点片段 → 选中（sel 类）+ 属性面板出现标题') : fail(`选中失败：${JSON.stringify(r2)}`)

  await run(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true })); return true`)
  await new Promise((r) => setTimeout(r, 60))
  const r3 = await run(`return JSON.parse(JSON.stringify(window.__probe.calls))`)
  const split = r3.find((c) => c.command === 'clip.split')
  split && split.args?.clipId === 'v_EP01-S01' && split.args?.atUs === 1500000
    ? pass('键盘 S（真 KeyboardEvent）→ 发 clip.split（atUs=1500000）')
    : fail(`键盘分割未触发或参数不对：${JSON.stringify(r3)}`)

  console.log('\n[3] Agent 事件与预览')
  const r4 = await run(`
    window.__probe.agent({ projectId: 'p1', who: 'editor', type: 'tool-pick', tool: 'timeline_clip_split', args: {} })
    const a = {
      hidden: document.querySelector('#cs-agent').hidden,
      text: document.querySelector('#cs-agent-now').textContent,
      busy: document.querySelector('#cs-agent').classList.contains('busy'),
      agentClassWidth: Math.round(document.querySelector('#cs-agent').getBoundingClientRect().width),
    }
    window.__probe.s.seek(3500000)
    return {
      ...a,
      clip: document.querySelector('#cs-video').dataset.clip || '',
      sub: document.querySelector('#cs-sub').textContent,
      subHidden: document.querySelector('#cs-sub').hidden,
      subDisplay: getComputedStyle(document.querySelector('#cs-sub')).display,
      cur: document.querySelector('#cs-cur').textContent,
    }
  `)
  r4.hidden === false && /分割/.test(r4.text) && r4.busy === true
    ? pass(`Agent tool-pick → 胶囊出现（"${r4.text}"）并标 busy`)
    : fail(`Agent 胶囊异常：${JSON.stringify(r4)}`)
  r4.clip === 'v_EP01-S02' && r4.sub === '第二句台词' && r4.subHidden === false && r4.subDisplay !== 'none'
    ? pass('seek 到 3.5s → 预览切到第二段、字幕叠层真显示「第二句台词」')
    : fail(`预览/字幕异常：${JSON.stringify(r4)}`)

  const r5 = await run(`
    window.__probe.agent({ projectId: 'p1', who: 'editor', type: 'need-confirm', pending: { label: '导出剪映草稿（真剪）', tool: 'render_film' } })
    const conf = {
      warn: document.querySelector('#cs-agent').classList.contains('warn'),
      approveShown: document.querySelector('#cs-agent-approve').hidden === false,
      skipShown: document.querySelector('#cs-agent-skip').hidden === false,
    }
    document.querySelector('#cs-wide').click()
    const wide = document.querySelector('#app').classList.contains('cs-wide')
    document.querySelector('#cs-wide').click()
    return { ...conf, wide, wideOff: !document.querySelector('#app').classList.contains('cs-wide') }
  `)
  r5.warn && r5.approveShown && r5.skipShown ? pass('need-confirm → 胶囊琥珀色 + 批准/跳过按钮显示') : fail(`待确认 UI 异常：${JSON.stringify(r5)}`)
  r5.wide && r5.wideOff ? pass('「⤢ 全宽」真切换 #app.cs-wide（开→关）') : fail('全宽切换失败')

  console.log('\n[4] 剪映式左栏分类 / 右栏页签 / 预览效果（真 DOM）')
  const r6 = await run(`
    const libTabs = document.querySelectorAll('#cs-lib-tabs .cs-lib-tab').length
    document.querySelector('#cs-lanes .cs-lane:first-child .cs-clip').click()
    const tabNames = [...document.querySelectorAll('#cs-insp .cs-insp-tab')].map((b) => b.textContent.trim())
    const animTab = [...document.querySelectorAll('#cs-insp .cs-insp-tab')].find((b) => b.textContent.trim() === '动效')
    animTab.click()
    const animCards = document.querySelectorAll('#cs-insp .cs-mini-card').length
    const fade = [...document.querySelectorAll('#cs-insp .cs-mini-card')].find((c) => c.textContent.includes('淡入'))
    fade.click()
    return {
      libTabs,
      tabNames,
      animCards,
      last: JSON.parse(JSON.stringify(window.__probe.calls.at(-1) || null)),
      expDisabled: document.querySelector('#cs-export').disabled,
      expIcon: /<svg/.test(document.querySelector('#cs-export').innerHTML),
      fixedTop: !!document.querySelector('#cs-insp .cs-insp-top .cs-insp-tabs'),
      scrollWrap: !!document.querySelector('#cs-insp .cs-insp-scroll'),
    }
  `)
  r6.libTabs === 7 ? pass('左栏 7 个剪映式分类图标真渲染') : fail(`分类图标数不对：${r6.libTabs}`)
  r6.tabNames.join('/') === '基础/画面/动效/转场/调节' ? pass(`视频片段右栏 5 页签：${r6.tabNames.join('/')}`) : fail(`页签不对：${JSON.stringify(r6.tabNames)}`)
  r6.animCards >= 6 ? pass(`动效页真画出 ${r6.animCards} 张预设卡`) : fail(`动效卡太少：${r6.animCards}`)
  r6.last?.command === 'clip.update' && r6.last?.args?.patch?.animIn?.type === 'fade'
    ? pass('点「淡入」卡 → 真发 clip.update（animIn=fade）')
    : fail(`动效卡未接命令：${JSON.stringify(r6.last)}`)
  r6.expDisabled === false && r6.expIcon ? pass('顶栏导出剪映草稿按钮可用且有图标') : fail(`导出按钮异常：${JSON.stringify(r6)}`)
  r6.fixedTop && r6.scrollWrap ? pass('右栏头/页签固定、内容独立滚动（剪映式）') : fail(`右栏结构不对：${JSON.stringify(r6)}`)

  const r7 = await run(`
    const s = window.__probe.s
    const doc = s.getState().doc
    const v1 = doc.tracks.find((t) => t.id === 'V1')
    v1.clips[0].transitionAfter = { type: 'black', durationUs: 400000 }
    v1.clips[0].mask = { type: 'circle' }
    v1.clips[0].blend = 'screen'
    s.paint()
    s.syncPreview(true)
    const v = document.querySelector('#cs-video')
    s.seek(2999000)
    const junction = document.querySelector('#cs-lanes .cs-trans-junction')
    junction?.click()
    return {
      clipPath: v.style.clipPath,
      blend: v.style.mixBlendMode,
      transform: v.style.transform,
      shadeHidden: document.querySelector('#cs-fx-shade').hidden,
      shadeOpacity: document.querySelector('#cs-fx-shade').style.opacity,
      shadeWidth: document.querySelector('#cs-fx-shade').style.width,
      junctions: document.querySelectorAll('#cs-lanes .cs-trans-junction').length,
      junctionSel: !!document.querySelector('#cs-lanes .cs-trans-junction.sel'),
      junctionTab: document.querySelector('#cs-insp .cs-insp-body')?.dataset.tab || '',
      frames: document.querySelectorAll('#cs-lanes .cs-clip-frame').length,
    }
  `)
  ;/circle/.test(r7.clipPath) ? pass(`蒙版圆形 → 预览 clip-path=${r7.clipPath}`) : fail(`蒙版预览没生效：${JSON.stringify(r7)}`)
  r7.blend === 'screen' ? pass('混合模式 → 预览 mix-blend-mode=screen') : fail(`混合预览没生效：${r7.blend}`)
  ;/translate\(/.test(r7.transform) ? pass('预览 video 收到动效采样 transform') : fail(`预览 transform 空：${r7.transform}`)
  r7.shadeHidden === false && Number(r7.shadeOpacity) > 0.3
    ? pass(`转场窗口里近似遮罩真显示（opacity=${r7.shadeOpacity}）`)
    : fail(`转场遮罩没显示：${JSON.stringify(r7)}`)
  r7.junctions >= 1 ? pass(`相邻片段交界画剪映式转场块（${r7.junctions} 个）`) : fail(`转场块没画：${JSON.stringify(r7)}`)
  r7.junctionSel && r7.junctionTab === 'trans'
    ? pass('点转场块 → 高亮 + 右栏切到「转场」页')
    : fail(`转场块选中异常：${JSON.stringify(r7)}`)
  r7.frames >= 4 ? pass(`时间线视频片段画逐帧胶片条（${r7.frames} 格）`) : fail(`胶片条格数太少：${r7.frames}`)

  console.log('\n[5] 四板块拖动（真 PointerEvent）')
  const r8 = await run(`
    const ag = document.querySelector('#cs-agent')
    if (ag) ag.hidden = true
    const pane = document.querySelector('#cut-studio')
    const lib = document.querySelector('#cs-assets')
    const mid = document.querySelector('.cs-mid')
    const splitLib = document.querySelector('#cs-split-lib')
    const r = splitLib.getBoundingClientRect()
    const beforeLib = lib.getBoundingClientRect().width
    splitLib.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: r.left + 3, clientY: r.top + 20 }))
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: r.left + 63, clientY: r.top + 20 }))
    window.dispatchEvent(new PointerEvent('pointerup', { clientX: r.left + 63, clientY: r.top + 20 }))
    const afterLib = lib.getBoundingClientRect().width
    const splitMid = document.querySelector('#cs-split-mid')
    const rm = splitMid.getBoundingClientRect()
    const beforeMid = mid.getBoundingClientRect().height
    splitMid.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: rm.left + 30, clientY: rm.top + 3 }))
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: rm.left + 30, clientY: rm.top + 43 }))
    window.dispatchEvent(new PointerEvent('pointerup', { clientX: rm.left + 30, clientY: rm.top + 43 }))
    const afterMid = mid.getBoundingClientRect().height
    return {
      splits: document.querySelectorAll('.cs-split').length,
      beforeLib, afterLib, beforeMid, afterMid,
      libVar: pane.style.getPropertyValue('--cs-lib-w'),
      midVar: pane.style.getPropertyValue('--cs-mid-h'),
    }
  `)
  r8.splits === 3 ? pass('四个板块之间有 3 条拖动分隔条（左/右/下）') : fail(`分隔条数量不对：${r8.splits}`)
  Math.abs(r8.afterLib - r8.beforeLib - 60) <= 8
    ? pass(`拖左分隔条 +60px → 素材栏 ${Math.round(r8.beforeLib)}→${Math.round(r8.afterLib)}px（真拖动）`)
    : fail(`素材栏拖动无效：${JSON.stringify(r8)}`)
  Math.abs(r8.afterMid - r8.beforeMid - 40) <= 10
    ? pass(`拖横向分隔条 +40px → 预览区 ${Math.round(r8.beforeMid)}→${Math.round(r8.afterMid)}px（时间线跟着让位）`)
    : fail(`横向拖动无效：${JSON.stringify(r8)}`)
  r8.libVar === Math.round(r8.afterLib) + 'px' && /%$/.test(r8.midVar)
    ? pass(`布局写进 CSS 变量（--cs-lib-w=${r8.libVar} / --cs-mid-h=${r8.midVar}）`)
    : fail(`CSS 变量没写：${JSON.stringify(r8)}`)

  console.log('\n[6] 页面运行时报错（console error）')
  const realErrors = errors.filter((m) => !/Unable to load resource|Failed to load resource|media/i.test(String(m)))
  realErrors.length === 0 ? pass('全程无 console error') : fail(`console error：${realErrors.slice(0, 3).join(' | ')}`)

  win.destroy()
  console.log(`\n${bad ? '❌' : '✅'}  timeline render e2e：${total - bad} / ${total} 项通过\n`)
  app.exit(bad ? 1 : 0)
}).catch((e) => {
  console.error('RENDER E2E FATAL', e)
  app.exit(1)
})
