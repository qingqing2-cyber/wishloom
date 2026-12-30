/**
 * 剪辑台视觉预览截图工具（2026-12-25，验收用）
 *
 * 用真 Electron 加载 tests/e2e/timeline-probe.html（真 style.css + 真 cut-studio.js），
 * 挂一份贴近真实短剧工程的时间线（带缩略图/字幕/配音波形/BGM），
 * 分别输出浅色（米色）与暗色主题两张 PNG 供目视验收。
 *
 * 用法：node_modules/.bin/electron core/timeline/beauty-preview.e2e.mjs <输出目录>
 */
import { createRequire } from 'node:module'
const { app, BrowserWindow } = createRequire(import.meta.url)('electron')
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '../..')
const outDir = (() => {
  const i = process.argv.findIndex((a) => a.endsWith('beauty-preview.e2e.mjs'))
  const given = i >= 0 ? process.argv[i + 1] : ''
  return path.resolve(given && !given.startsWith('--') ? given : path.join(ROOT, '../../workbuddy软件开发/deliverables/gstack'))
})()

const SETUP = `
  // 截图从默认四板块布局开始（不受上一次拖动测试写入的 localStorage 影响）
  try { window.localStorage.removeItem('manju.cut.layout.v1') } catch { /* ignore */ }
  // 截图场景不发网络请求：关掉解码器，预填波形峰值
  window.AudioContext = undefined
  window.webkitAudioContext = undefined

  // 用 canvas 画 6 张抽象「分镜缩略图」（天空/远山/太阳/人物剪影），不同色调
  const palettes = [
    ['#f5c6a5', '#d77a61', '#4c3b4d'], ['#9ec5d8', '#5c86a6', '#2f4358'],
    ['#f2d39b', '#b97b4b', '#5c4033'], ['#c8d6b9', '#7c9a76', '#3d5242'],
    ['#c9b8e8', '#8b6fb8', '#46365e'], ['#f0b6bd', '#d16b7b', '#4a2d3a'],
  ]
  const thumbs = {}
  for (let i = 1; i <= 6; i++) {
    const [sky, mid, dark] = palettes[i - 1]
    const cv = document.createElement('canvas')
    cv.width = 160; cv.height = 90
    const c = cv.getContext('2d')
    c.fillStyle = sky; c.fillRect(0, 0, 160, 90)
    c.fillStyle = mid
    c.beginPath(); c.moveTo(0, 62); c.lineTo(34, 30 + i * 3); c.lineTo(70, 56); c.lineTo(112, 26); c.lineTo(160, 58); c.lineTo(160, 90); c.lineTo(0, 90); c.fill()
    c.fillStyle = dark
    c.beginPath(); c.moveTo(0, 72); c.lineTo(50, 52); c.lineTo(95, 68); c.lineTo(140, 48); c.lineTo(160, 64); c.lineTo(160, 90); c.lineTo(0, 90); c.fill()
    c.fillStyle = '#fff6e5'; c.beginPath(); c.arc(118, 24, 9, 0, Math.PI * 2); c.fill()
    c.fillStyle = '#2b2020'; c.fillRect(34 + i * 7, 60, 6, 20); c.beginPath(); c.arc(37 + i * 7, 57, 3.5, 0, Math.PI * 2); c.fill()
    thumbs['EP01-S0' + i] = cv.toDataURL('image/png')

    // 竖屏 9:16 预览大图
    const big = document.createElement('canvas')
    big.width = 360; big.height = 640
    const g = big.getContext('2d')
    const grd = g.createLinearGradient(0, 0, 0, 640)
    grd.addColorStop(0, sky); grd.addColorStop(0.62, mid); grd.addColorStop(1, dark)
    g.fillStyle = grd; g.fillRect(0, 0, 360, 640)
    g.fillStyle = mid
    g.beginPath(); g.moveTo(0, 430); g.lineTo(90, 270); g.lineTo(180, 390); g.lineTo(290, 240); g.lineTo(360, 350); g.lineTo(360, 640); g.lineTo(0, 640); g.fill()
    g.fillStyle = dark
    g.beginPath(); g.moveTo(0, 500); g.lineTo(120, 390); g.lineTo(240, 480); g.lineTo(360, 400); g.lineTo(360, 640); g.lineTo(0, 640); g.fill()
    g.fillStyle = '#fff6e5'; g.beginPath(); g.arc(255, 150, 34, 0, Math.PI * 2); g.fill()
    g.fillStyle = '#2b2020'; g.fillRect(142, 440, 26, 130); g.beginPath(); g.arc(155, 420, 16, 0, Math.PI * 2); g.fill()
    g.fillRect(196, 452, 24, 118); g.beginPath(); g.arc(208, 434, 15, 0, Math.PI * 2); g.fill()
    thumbs['BIG_EP01-S0' + i] = big.toDataURL('image/png')
  }

  const shots = []
  for (let i = 1; i <= 6; i++) {
    const id = 'EP01-S0' + i
    shots.push({
      id, chapterId: 'ch1', duration: 3.2, image: id, subtitle: '台词',
      video: { versions: [{ n: 1, file: 'v/' + i + '.mp4' }], current: 1 },
      audio: { versions: [{ n: 1, file: 'a/' + i + '.wav' }], current: 1 },
    })
  }

  const { mountCutStudio } = await window.__modReady
  const clip = (id, trackId, kind, name, startUs, durUs, file, text, shotId) => ({
    id, trackId, kind, name,
    material: { shotId: shotId || null, file: file || '', sourceDurationUs: durUs },
    sourceInUs: 0, targetStartUs: startUs, targetDurationUs: durUs, speed: 1, volume: 1,
    text: text ? { content: text } : null,
  })
  const v1 = [], a1 = [], t1 = []
  const lines = ['你来了。', '事情都谈妥了吗？', '还没有，明天再来。', '我等不了那么久！', '那就别等了。', '我们会再见的。']
  let cur = 0
  for (let i = 1; i <= 6; i++) {
    const dur = (i % 2 === 0 ? 3.4 : 3.0) * 1e6
    v1.push(clip('v' + i, 'V1', 'video', 'EP01-S0' + i, cur, dur, 'v/' + i + '.mp4', null, 'EP01-S0' + i))
    a1.push(clip('a' + i, 'A1', 'audio', 'S0' + i, cur, dur, 'a/' + i + '.wav', null, 'EP01-S0' + i))
    t1.push(clip('t' + i, 'T1', 'text', lines[i - 1], cur + 200000, dur - 300000, '', lines[i - 1], 'EP01-S0' + i))
    cur += dur
  }
  const doc = {
    version: 1, projectId: 'p1', chapterId: 'ch1', width: 1080, height: 1920, fps: 30, revision: 8,
    tracks: [
      { id: 'V1', type: 'video', name: '主视频', locked: false, muted: false, hidden: false, clips: v1 },
      { id: 'V2', type: 'video', name: '叠加', locked: false, muted: false, hidden: false, clips: [
        clip('ov1', 'V2', 'video', '片头贴纸动画', 0, 2.6e6, 'v/sticker.mp4', null, null),
        clip('ov2', 'V2', 'image', '回忆片段插图', 11.2e6, 4.0e6, 'v/photo.png', null, null),
      ] },
      { id: 'T1', type: 'text', name: '字幕', locked: false, muted: false, hidden: false, clips: t1 },
      { id: 'A1', type: 'audio', name: '配音', locked: false, muted: false, hidden: false, clips: a1 },
      { id: 'A2', type: 'audio', name: '音乐', locked: false, muted: false, hidden: false, clips: [
        clip('bgm', 'A2', 'audio', '雨夜氛围 BGM', 0, cur, 'bgm/night.mp3', null, null),
      ] },
    ],
  }
  // 给截图准备真实效果：转场 / 入场 / 运镜 / 蒙版 / 滤镜+调色 / 缩小+水平翻转 / 字幕样式 / 音频淡入
  v1[0].transitionAfter = { type: 'fade', durationUs: 400_000 }
  v1[1].animIn = { type: 'fade', durationUs: 500_000 }
  v1[2].motion = 'pushIn'
  v1[3].mask = { type: 'circle' }
  v1[4].filter = 'warm'
  v1[4].adjust = { brightness: 8, contrast: 6, saturation: 10, warmth: 12, tint: 0 }
  v1[5].transform = { x: 0, y: 0, scale: 0.82, rotation: 0, flipH: true, flipV: false }
  for (const t of t1) {
    t.text = { content: t.text.content, style: { size: 9, color: '#FFFFFF', bold: true, stroke: true, strokeColor: '#000000', bg: false, bgColor: '#000000', align: 'center' } }
  }
  t1[2].text.style = { size: 10, color: '#FFE14D', bold: true, stroke: true, strokeColor: '#000000', bg: true, bgColor: '#1B1512', align: 'center' }
  a1[1].animIn = { type: 'fade', durationUs: 600_000 }
  a1[1].animOut = { type: 'fadeOut', durationUs: 500_000 }

  const state = {
    project: { id: 'p1', title: '雨夜重逢', aspectRatio: '9:16', chapters: [{ id: 'ch1', name: '第 1 集' }], shots },
    chapterId: 'ch1', viewMode: 'editor', lastPanesView: 'assets',
  }
  const api = {
    timelineRead: async () => ({ ok: true, data: { exists: true, doc, revision: 8, canUndo: true, canRedo: false, undoEntries: [] } }),
    timelineSeed: async () => ({ ok: true, data: { ok: true, seeded: true, revision: 9, doc, canUndo: true, canRedo: false } }),
    timelineDispatch: async () => ({ ok: true, data: { ok: true, command: 'noop', revision: 9, changedClipIds: [], summary: 'ok', doc, canUndo: true, canRedo: false } }),
    timelineExportDraft: async () => ({ ok: true, data: { ok: true, name: '雨夜重逢-第 1 集-工作台', dir: 'E:/JianyingPro/drafts/雨夜重逢-第1集-工作台', seconds: 19.2, clips: 6, warnings: ['调色（亮度/对比度/饱和度/色温/色调）目前仅在工作台预览生效，未写入剪映草稿（避免写错字段被剪映忽略）', '混合模式「滤色」仅在工作台预览生效，未写入剪映草稿（草稿字段未在本机验证，不瞎写）', '蒙版「圆形」仅在工作台预览生效，未写入剪映草稿（剪映蒙版需云端下载资源，这里不伪造资源 id）'] } }),
    jianyingOpen: async () => ({ ok: true }),
    mediaUrl: (abs) => {
      // 缩略图按文件名 'EP01-S0x' 查表；优先用 9:16 大图（海报墙不再被横向小图裁成色块）
      const base = String(abs).replace(/\\\\/g, '/').split('/').pop() || ''
      return thumbs['BIG_' + base] || thumbs[base] || ''
    },
    onTimelineChanged: () => () => {},
    onAgentEvent: (fn) => { window.__agentFn = fn; return () => {} },
  }
  const $ = (sel) => document.querySelector(sel)
  const s = mountCutStudio({
    api, state, $, toast: () => {}, absOf: (r) => 'E:/p/' + r,
    curFileOf: (v) => (typeof v === 'string' ? v : ''),
    setViewMode: () => Promise.resolve({ ok: true }), confirm: async () => true,
  })
  s.bind()
  s.applyMode()
  await s.open()

  // 预填波形峰值（合成波形包络，视觉像真声纹）
  const mk = (ph) => Array.from({ length: 180 }, (_, i) => Math.min(1, 0.22 + Math.abs(Math.sin(i * 0.35 + ph)) * 0.55 + ((i * 17) % 5) * 0.03))
  for (let i = 1; i <= 6; i++) s.setWaveformPeaks('a/' + i + '.wav', mk(i * 1.7))
  s.setWaveformPeaks('bgm/night.mp3', Array.from({ length: 180 }, (_, i) => 0.2 + Math.abs(Math.sin(i * 0.08)) * 0.5))

  // 逐帧胶片条：给每个视频文件预填一组随时间变化的画面（截图用；真机是抽真帧）
  const makeFilmFrame = (i, t) => {
    const [sky, mid, dark] = palettes[i - 1]
    const cv = document.createElement('canvas')
    cv.width = 96
    cv.height = 170
    const c = cv.getContext('2d')
    const grd = c.createLinearGradient(0, 0, 0, 170)
    grd.addColorStop(0, sky); grd.addColorStop(0.62, mid); grd.addColorStop(1, dark)
    c.fillStyle = grd; c.fillRect(0, 0, 96, 170)
    const dx = Math.sin(t * 1.9 + i) * 14
    c.fillStyle = mid
    c.beginPath(); c.moveTo(0, 122); c.lineTo(28 + dx, 76); c.lineTo(55, 108); c.lineTo(80 + dx, 70); c.lineTo(96, 100); c.lineTo(96, 170); c.lineTo(0, 170); c.fill()
    c.fillStyle = dark
    c.beginPath(); c.moveTo(0, 140); c.lineTo(32 - dx, 112); c.lineTo(62, 132); c.lineTo(96, 108); c.lineTo(96, 170); c.lineTo(0, 170); c.fill()
    c.fillStyle = '#fff6e5'; c.beginPath(); c.arc(72 + Math.sin(t * 1.2) * 8, 38 + Math.cos(t) * 4, 8, 0, Math.PI * 2); c.fill()
    c.fillStyle = '#2b2020'; c.fillRect(30 - dx * 0.4, 128, 5, 22); c.beginPath(); c.arc(32.5 - dx * 0.4, 124, 3, 0, Math.PI * 2); c.fill()
    return cv.toDataURL('image/jpeg', 0.62)
  }
  for (let i = 1; i <= 6; i++) {
    for (let k = 0; k <= 24; k++) {
      const t = Math.round(k * 0.2 * 10) / 10
      s.setFilmFrame('v/' + i + '.mp4', t, makeFilmFrame(i, t))
    }
  }
  s.paint()

  // 预览舞台铺一张 9:16 画面：把首帧塞进 <video> 的 poster（这样蒙版 / 滤镜 / 翻转 / 动效采样都能真实作用在预览元素上）
  const setStageFrame = (id) => {
    const st = document.querySelector('#cs-stage')
    st.style.backgroundImage = 'none'
    const v = document.querySelector('#cs-video')
    v.poster = thumbs['BIG_' + id] || ''
    v.style.visibility = 'visible'
    v.style.height = '100%'
    v.style.width = 'auto'
    v.style.aspectRatio = '9 / 16'
    v.style.objectFit = 'cover'
    v.style.background = 'transparent'
  }
  window.__stage = { s, setStageFrame }

  document.body.style.background = 'var(--bg-2)'
  document.body.style.padding = '12px'
  document.querySelector('#app').style.width = '960px'
  document.querySelector('#app').style.height = '740px'

  s.selectClip('v2')
  s.seek(3200000)
  setStageFrame('EP01-S02')
  return true
`

const shotProfile = path.join(ROOT, 'tests/e2e/out/electron-profile-shot')
fs.mkdirSync(shotProfile, { recursive: true })
app.setPath('userData', shotProfile)
app.whenReady().then(async () => {
  fs.mkdirSync(outDir, { recursive: true })
  const win = new BrowserWindow({ show: false, width: 1010, height: 780, webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false } })
  await win.loadFile(path.join(ROOT, 'tests/e2e/timeline-probe.html'))
  await win.webContents.executeJavaScript(`window.__modReady.then(() => true)`)
  const run = (code) => win.webContents.executeJavaScript(`(async () => { ${code} })()`)
  const settle = async (ms = 260) => {
    try { await run('await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 30)))); return true') } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, ms))
  }
  const shot = async (file) => {
    await win.webContents.capturePage()
    await new Promise((r) => setTimeout(r, 160))
    const img = await win.webContents.capturePage()
    fs.writeFileSync(path.join(outDir, file), img.toPNG())
  }
  await run(SETUP)
  await new Promise((r) => setTimeout(r, 150))

  // 1) 浅色（米色主题）常规编辑态
  await run(`document.documentElement.dataset.theme = ''; window.__stage.s.paint(); window.__stage.setStageFrame('EP01-S02'); window.__stage.s.seek(3200000); return true`)
  await settle()
  await shot('edit-studio-beauty-light.png')

  // 2) 暗色主题 + 剪辑师正在改时间线的联动态（胶囊 + 高亮 + 日志展开）
  await run(`
    document.documentElement.dataset.theme = 'dark'
    window.__agentFn({ projectId: 'p1', who: 'editor', type: 'tool-pick', tool: 'timeline_clip_trim', label: '修剪片段', args: { clipId: 'v3' } })
    window.__stage.s.selectClip('v3')
    const docNext = structuredClone(window.__stage.s.getState().doc)
    docNext.revision = 9
    const v3 = docNext.tracks[0].clips.find((c) => c.id === 'v3')
    v3.targetDurationUs = Math.round(v3.targetDurationUs * 0.8)
    window.__stage.s.onRemoteChange({ projectId: 'p1', chapterId: 'ch1', actor: 'agent', revision: 9, command: 'clip.trim', summary: '修剪 v3', changedClipIds: ['v3'], timeline: docNext })
    window.__agentFn({ projectId: 'p1', who: 'editor', type: 'tool-done', tool: 'timeline_clip_trim', ok: true, summary: '已把第 3 段修剪为 2.40s' })
    const pill = document.querySelector('#cs-agent-pill')
    if (pill) pill.click()
    window.__stage.s.paint()
    const hitClip = window.__stage.s.getState().doc.tracks[0].clips.find((c) => c.id === 'v3')
    if (hitClip) window.__stage.setStageFrame('EP01-S03')
    return true
  `)
  await settle()
  await shot('edit-studio-beauty-dark.png')

  // 3) 浅色主题 + 片段右键菜单展开
  const menuState = await run(`
    document.documentElement.removeAttribute('data-theme')
    window.__stage.s.closeMenu()
    window.__stage.s.selectClip('v2')
    window.__stage.s.seek(3200000)
    window.__stage.s.paint()
    window.__stage.setStageFrame('EP01-S02')
    const c = document.querySelector('#cs-lanes .cs-lane:first-child .cs-clip')
    c.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 310, clientY: 600 }))
    await new Promise((r) => setTimeout(r, 60))
    const m = document.querySelector('#cs-menu')
    const r = m.getBoundingClientRect()
    return JSON.stringify({ hidden: m.hidden, kids: m.children.length, rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)], theme: document.documentElement.getAttribute('data-theme') || '(none)', bg: getComputedStyle(m).backgroundColor, opacity: getComputedStyle(m).opacity })
  `)
  console.log('MENU_STATE', menuState)
  await settle()
  await shot('edit-studio-beauty-menu.png')

  // 4) tooltip 气泡（强制悬停态展示分割键的提示）
  await run(`
    window.__stage.s.closeMenu()
    const st = document.createElement('style')
    st.id = 'cs-probe-tip'
    st.textContent = '#cs-split.cs-tip::after{opacity:1 !important;transform:translate(-50%,0) !important} #cs-split{background:var(--accent-soft) !important;color:var(--accent) !important}'
    document.head.appendChild(st)
    return true
  `)
  await settle()
  await shot('edit-studio-beauty-tip.png')

  // 5) 第四轮（照剪映实勘）：画面 > 蒙版 + 混合模式，左栏动效分类，预览真裁圆形
  await run(`
    document.documentElement.removeAttribute('data-theme')
    window.__stage.s.closeMenu()
    document.querySelector('#cs-probe-tip')?.remove()
    const ag = document.querySelector('#cs-agent')
    if (ag) ag.hidden = true
    window.__stage.s.getState().previewZoom = 1
    window.__stage.s.panels.setLibCat('anim')
    window.__stage.s.selectClip('v4')
    window.__stage.s.panels.setInspTab('video', 'visual')
    window.__stage.s.seek(10200000)
    window.__stage.setStageFrame('EP01-S04')
    const insp = document.querySelector('#cs-insp .cs-insp-scroll')
    if (insp) insp.scrollTop = insp.scrollHeight
    return true
  `)
  await settle()
  await shot('edit-studio-r4-mask.png')

  // 6) 调节页签：滤镜色卡 + 调色滑块（仅预览，导出会 warning）
  await run(`
    document.documentElement.dataset.theme = 'dark'
    const ag = document.querySelector('#cs-agent')
    if (ag) ag.hidden = true
    window.__stage.s.panels.setLibCat('filter')
    window.__stage.s.selectClip('v5')
    window.__stage.s.panels.setInspTab('video', 'adjust')
    window.__stage.s.seek(13500000)
    window.__stage.setStageFrame('EP01-S05')
    const insp = document.querySelector('#cs-insp .cs-insp-scroll')
    if (insp) insp.scrollTop = insp.scrollHeight
    return true
  `)
  await settle()
  await shot('edit-studio-r4-adjust.png')

  // 7) 转场页签 + 播放头落在交界：预览出现近似转场遮罩 + 时间线转场角标
  await run(`
    document.documentElement.removeAttribute('data-theme')
    const ag = document.querySelector('#cs-agent')
    if (ag) ag.hidden = true
    window.__stage.s.panels.setLibCat('trans')
    window.__stage.s.selectTransition('v1')
    window.__stage.s.seek(2999000)
    window.__stage.setStageFrame('EP01-S02')
    const insp = document.querySelector('#cs-insp .cs-insp-scroll')
    if (insp) insp.scrollTop = 0
    return true
  `)
  await settle()
  await shot('edit-studio-r4-transition.png')

  // 8) 导出剪映草稿结果浮层（含未写入项清单）
  await run(`
    const ag = document.querySelector('#cs-agent')
    if (ag) ag.hidden = true
    window.__stage.s.panels.setLibCat('media')
    window.__stage.s.selectClip('v5')
    window.__stage.s.panels.setInspTab('video', 'adjust')
    window.__stage.s.seek(13500000)
    window.__stage.setStageFrame('EP01-S05')
    const insp2 = document.querySelector('#cs-insp .cs-insp-scroll')
    if (insp2) insp2.scrollTop = 0
    await window.__stage.s.panels.exportDraft()
    return true
  `)
  await settle()
  await shot('edit-studio-r4-export.png')

  // 9) 音频片段：左栏音频分类 + 音量 / 淡入淡出（写入剪映草稿）
  await run(`
    const er2 = document.querySelector('#cs-export-result')
    if (er2) er2.hidden = true
    document.documentElement.dataset.theme = 'dark'
    const ag = document.querySelector('#cs-agent')
    if (ag) ag.hidden = true
    window.__stage.s.panels.setLibCat('audio')
    window.__stage.s.selectClip('a2')
    window.__stage.s.panels.setInspTab('audio', 'basic')
    window.__stage.s.seek(3800000)
    window.__stage.setStageFrame('EP01-S02')
    const insp = document.querySelector('#cs-insp .cs-insp-scroll')
    if (insp) insp.scrollTop = insp.scrollHeight
    return true
  `)
  await settle()
  await shot('edit-studio-r4-audio.png')

  // 10) 四板块拖动后的布局：素材栏 260 / 属性栏 300 / 预览区 60%
  await run(`
    document.documentElement.removeAttribute('data-theme')
    const ag = document.querySelector('#cs-agent')
    if (ag) ag.hidden = true
    window.__stage.s.panels.setLibCat('media')
    window.__stage.s.selectClip('v2')
    window.__stage.s.panels.setInspTab('video', 'visual')
    window.__stage.s.setLayout({ lib: 260, insp: 300, mid: 0.60 })
    window.__stage.s.seek(3500000)
    window.__stage.setStageFrame('EP01-S02')
    return true
  `)
  await settle()
  await shot('edit-studio-r6-layout.png')

  win.destroy()
  console.log('SCREENSHOTS_OK', outDir)
  app.exit(0)
}).catch((e) => {
  console.error('SHOT FATAL', e)
  app.exit(1)
})
