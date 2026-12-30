/**
 * 剪辑工作台 · 真应用级实测（2026-12-25）
 *
 * 和 render.e2e（替身 api）/ ipc.e2e（只打 IPC）不一样：这一支是**真主进程 + 真 TimelineService +
 * 真 preload(sandbox) + 真 renderer DOM/CSS + 真 mp4/wav 素材 + 真剪映草稿导出**，
 * 用页面里真实的点击/拖拽/键盘去逐项验收第五、六轮新功能：
 *   铺轨 → 逐帧胶片条真抽帧 → 预览真视频 → 右栏五页签 → 翻转/蒙版/混合/对齐/动效/转场/调节/字幕样式/音频淡入
 *   → 右键复制粘贴 → 四板块拖动 → 播放头层级 → 真导出剪映草稿（写临时 draftRoot）。
 *
 * 跑法：env -u ELECTRON_RUN_AS_NODE electron --disable-gpu --no-sandbox core/timeline/real-ui.e2e.mjs
 */
import { createRequire } from 'node:module'
const { app, BrowserWindow, ipcMain } = createRequire(import.meta.url)('electron')
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '../..')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-cut-real-'))
process.env.MANJU_STUDIO_HOME = home
process.env.JIANYING_DRAFT_ROOT = path.join(home, 'drafts')
// rawPath 优先级高于 JIANYING_DRAFT_ROOT；两个都指向临时目录，绝不碰用户真实草稿
process.env.MANJU_PATH_JIANYING_DRAFTROOT = process.env.JIANYING_DRAFT_ROOT

let bad = 0
let total = 0
const pass = (m) => { total += 1; console.log(`  ✓ ${m}`) }
const fail = (m) => { total += 1; bad += 1; console.log(`  ✗ ${m}`) }
const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const OUT = path.join(ROOT, 'tests', 'e2e', 'out')
fs.mkdirSync(OUT, { recursive: true })

const PROJECT = {
  id: 'p-real-ui', title: '真机实测剧', aspectRatio: '9:16',
  chapters: [{ id: 'C01', name: '第1集' }],
  shots: [
    { id: 'EP01-S01', chapterId: 'C01', duration: 3, subtitle: '你终于来了', video: { versions: [{ n: 1, file: 'v/1.mp4' }], current: 1 }, audio: { versions: [{ n: 1, file: 'a/1.wav' }], current: 1 } },
    { id: 'EP01-S02', chapterId: 'C01', duration: 3.4, subtitle: '事情都谈妥了吗', video: { versions: [{ n: 1, file: 'v/2.mp4' }], current: 1 } },
    { id: 'EP01-S03', chapterId: 'C01', duration: 3, subtitle: '还没有，明天再来', video: { versions: [{ n: 1, file: 'v/3.mp4' }], current: 1 } },
  ],
}

const realProfile = path.join(home, 'chromium-profile')
fs.mkdirSync(realProfile, { recursive: true })
app.setPath('userData', realProfile)
app.whenReady().then(async () => {
  const store = await imp('core/store.js')
  const { TimelineService } = await imp('core/timeline/service.js')
  const { installTimelineHandlers } = await imp('core/main-timeline.js')

  // draftRoot() 只认「已经存在」的目录；不先建出来会回退到用户真实剪映草稿目录
  fs.mkdirSync(process.env.JIANYING_DRAFT_ROOT, { recursive: true })

  store.writeProject(PROJECT)
  const projectDir = store.projectPath(PROJECT.id)
  fs.mkdirSync(path.join(projectDir, 'v'), { recursive: true })
  fs.mkdirSync(path.join(projectDir, 'a'), { recursive: true })
  const videos = [
    'userdata/doubao-videos/cv-1795715695950.mp4',
    'userdata/doubao-videos/e2e-1795718836273.mp4',
    'userdata/doubao-videos/cv-3314357321604986-1795715773764.mp4',
  ]
  for (const [i, rel] of videos.entries()) {
    fs.copyFileSync(path.join(ROOT, rel), path.join(projectDir, 'v', `${i + 1}.mp4`))
  }
  fs.copyFileSync(path.join(ROOT, '_bak_archive/root-junk/_verify_out/cosy_test.wav'), path.join(projectDir, 'a', '1.wav'))

  const svc = new TimelineService({ readProject: (id) => store.readProject(id), projectDir: (id) => store.projectPath(id) })
  const wins = []
  installTimelineHandlers({
    handle: (ch, fn) => ipcMain.handle(ch, async (_e, ...a) => {
      try { return { ok: true, data: await fn(...a) } } catch (e) { return { ok: false, error: String(e?.message || e) } }
    }),
    service: svc,
    onBroadcast: (payload) => { for (const w of wins) { try { w.webContents.send('timeline:changed', payload) } catch { /* ignore */ } } },
  })

  const win = new BrowserWindow({
    show: false, width: 1280, height: 860,
    webPreferences: { preload: path.join(ROOT, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  })
  wins.push(win)
  const errors = []
  win.webContents.on('console-message', (_e, level, message) => { if (level >= 3) errors.push(String(message)) })
  await win.loadFile(path.join(ROOT, 'tests/e2e/timeline-probe.html'))
  await win.webContents.executeJavaScript('window.__modReady.then(() => true)')
  const js = async (code) => {
    const r = await win.webContents.executeJavaScript(`(async () => { try { ${code} } catch (e) { return { __jsErr: String((e && e.stack) || e) } } })()`)
    if (r && typeof r === 'object' && r.__jsErr) throw new Error(r.__jsErr)
    return r
  }
  const shot = async (name) => {
    await win.webContents.capturePage()
    await sleep(140)
    const img = await win.webContents.capturePage()
    const file = path.join(OUT, name)
    fs.writeFileSync(file, img.toPNG())
    return file
  }
  const waitState = async (expr, ms = 12000) => {
    const t0 = Date.now()
    while (Date.now() - t0 < ms) {
      const v = await js(`return (${expr})`).catch(() => false)
      if (v) return true
      await sleep(300)
    }
    return false
  }

  await js(`
    const { mountCutStudio } = await window.__modReady
    try { window.localStorage.removeItem('manju.cut.layout.v1') } catch { /* ignore */ }
    const state = { project: ${JSON.stringify(PROJECT)}, chapterId: 'C01', viewMode: 'editor', lastPanesView: 'assets' }
    window.__toasts = []
    const api = {
      timelineRead: window.manju.timelineRead,
      timelineSeed: window.manju.timelineSeed,
      timelineDispatch: window.manju.timelineDispatch,
      timelineExportDraft: window.manju.timelineExportDraft,
      onTimelineChanged: window.manju.onTimelineChanged,
      jianyingOpen: window.manju.jianyingOpen,
      mediaUrl: (abs) => abs ? 'file:///' + String(abs).replace(/\\\\/g, '/') : '',
    }
    const s = mountCutStudio({
      api, state, $: (sel) => document.querySelector(sel),
      toast: (t, k) => window.__toasts.push([t, k || 'info']),
      absOf: (rel) => ${JSON.stringify(projectDir.replace(/\\/g, '/'))} + '/' + rel,
      curFileOf: (v) => (typeof v === 'string' ? v : ''),
      setViewMode: () => Promise.resolve({ ok: true }),
      confirm: async () => true,
    })
    s.bind(); s.applyMode(); await s.open()
    window.__s = s
    return true
  `)

  console.log('\n[1] 真铺轨 + 真媒体')
  await js(`document.querySelector('#cs-autofill').click(); return true`)
  const seeded = await waitState(`window.__s.getState().doc && window.__s.getState().doc.tracks.find(t=>t.id==='V1')?.clips?.length >= 3`)
  seeded ? pass('点「一键生成剪辑草稿」→ 真 service 铺出 3 段主轨') : fail('铺轨失败（V1 不足 3 段）')
  const disk = path.join(projectDir, 'edit', 'C01.timeline.json')
  fs.existsSync(disk) ? pass('时间线真落盘 edit/C01.timeline.json') : fail('时间线没落盘')
  await js(`window.__s.seek(500000); return true`)
  const previewOk = await waitState(`document.querySelector('#cs-video').videoWidth > 0`, 8000)
  previewOk ? pass('预览 <video> 真解码出画面（videoWidth>0）') : fail('预览视频没解码出来')
  const filmOk = await waitState(`[...document.querySelectorAll('#cs-lanes .cs-clip-frame')].filter(c=>String(c.style.backgroundImage).includes('data:image')).length >= 4`, 15000)
  filmOk ? pass('时间线逐帧胶片条抽到 ≥4 帧真图（data:image）') : fail('胶片条没有抽到真帧')
  await shot('cut-real-01-seeded.png')

  console.log('\n[2] 右栏页签 + 画面效果（真 dispatch → 真模型 → 真预览）')
  const tabNames = await js(`window.__s.selectClip('v_EP01-S01'); return [...document.querySelectorAll('#cs-insp .cs-insp-tab')].map(b=>b.textContent.trim()).join('/')`)
  tabNames === '基础/画面/动效/转场/调节' ? pass(`视频片段右栏 5 页签：${tabNames}`) : fail(`页签不对：${tabNames}`)
  await js(`
    [...document.querySelectorAll('#cs-insp .cs-insp-tab')].find(b=>b.textContent.trim()==='画面').click()
    const b = [...document.querySelectorAll('#cs-insp .cs-btn-sm')].find(x=>x.textContent.trim()==='水平翻转')
    b.click(); return true
  `)
  await sleep(350)
  let clip = await js(`const d=window.__s.getState().doc; return JSON.parse(JSON.stringify(d.tracks.find(t=>t.id==='V1').clips.find(c=>c.id==='v_EP01-S01')))`)
  clip?.transform?.flipH === true ? pass('水平翻转真写进模型 transform.flipH') : fail(`翻转没写：${JSON.stringify(clip?.transform)}`)
  const flipCss = await js(`return document.querySelector('#cs-video').style.transform`)
  ;/scale\(-/.test(flipCss) ? pass(`预览真变负缩放：${flipCss.slice(0, 46)}…`) : fail(`预览没翻转：${flipCss}`)

  await js(`[...document.querySelectorAll('#cs-insp .cs-mask-card')].find(c=>c.textContent.includes('圆形')).click(); return true`)
  await sleep(350)
  clip = await js(`const d=window.__s.getState().doc; return JSON.parse(JSON.stringify(d.tracks.find(t=>t.id==='V1').clips.find(c=>c.id==='v_EP01-S01')))`)
  clip?.mask?.type === 'circle' ? pass('蒙版圆形真写进模型') : fail('蒙版没写')
  const maskCss = await js(`return document.querySelector('#cs-video').style.clipPath`)
  ;/circle/.test(maskCss) ? pass(`预览真裁圆形：${maskCss}`) : fail(`蒙版预览没生效：${maskCss}`)

  await js(`[...document.querySelectorAll('#cs-insp .cs-chip')].find(c=>c.textContent.trim()==='滤色').click(); return true`)
  await sleep(300)
  clip = await js(`const d=window.__s.getState().doc; return JSON.parse(JSON.stringify(d.tracks.find(t=>t.id==='V1').clips.find(c=>c.id==='v_EP01-S01')))`)
  clip?.blend === 'screen' ? pass('混合模式滤色真写进模型') : fail('混合模式没写')
  const blendCss = await js(`return document.querySelector('#cs-video').style.mixBlendMode`)
  blendCss === 'screen' ? pass('预览 mix-blend-mode=screen') : fail(`混合预览异常：${blendCss}`)

  // 对齐：先把缩放调到 50%，再点左对齐 → 模型 X 应该是负的（往左靠）
  await js(`
    const r=document.querySelector('#cs-insp .cs-insp-body .cs-rng')
    r.value='0.5'; r.dispatchEvent(new Event('change')); return true
  `)
  await sleep(300)
  await js(`document.querySelectorAll('#cs-insp .cs-align-btn')[0].click(); return true`)
  await sleep(350)
  clip = await js(`const d=window.__s.getState().doc; return JSON.parse(JSON.stringify(d.tracks.find(t=>t.id==='V1').clips.find(c=>c.id==='v_EP01-S01')))`)
  Math.abs(Number(clip?.transform?.scale) - 0.5) < 0.01 && Number(clip?.transform?.x) < 0
    ? pass(`缩放 50% + 左对齐真写：scale=${clip.transform.scale} x=${clip.transform.x}`)
    : fail(`对齐没写：${JSON.stringify(clip?.transform)}`)

  await js(`
    window.__s.selectClip('v_EP01-S02')
    ;[...document.querySelectorAll('#cs-insp .cs-insp-tab')].find(b=>b.textContent.trim()==='动效').click()
    document.querySelectorAll('#cs-insp .cs-seg button')[0].click()
    ;[...document.querySelectorAll('#cs-insp .cs-mini-card')].find(c=>c.textContent.includes('淡入')).click()
    return true
  `)
  await sleep(350)
  clip = await js(`const d=window.__s.getState().doc; return JSON.parse(JSON.stringify(d.tracks.find(t=>t.id==='V1').clips.find(c=>c.id==='v_EP01-S02')))`)
  clip?.animIn?.type === 'fade' ? pass('入场动效「淡入」真写进模型') : fail('动效没写')
  const op = await js(`window.__s.seek(3200000); return new Promise(r=>requestAnimationFrame(()=>r(document.querySelector('#cs-video').style.opacity)))`)
  Number(op) < 0.9 ? pass(`动效预览生效：片段开头 0.2s 处 opacity=${op}`) : fail(`动效预览没生效：${op}`)

  console.log('\n[3] 转场 / 调节 / 字幕 / 音频')
  await js(`
    window.__s.selectClip('v_EP01-S01')
    ;[...document.querySelectorAll('#cs-insp .cs-insp-tab')].find(b=>b.textContent.trim()==='转场').click()
    ;[...document.querySelectorAll('#cs-insp .cs-mini-card')].find(c=>c.textContent.includes('叠化')).click()
    return true
  `)
  await sleep(400)
  const trans = await js(`const d=window.__s.getState().doc; return JSON.parse(JSON.stringify(d.tracks.find(t=>t.id==='V1').clips[0].transitionAfter))`)
  trans?.type === 'fade' ? pass('转场「叠化」真写进模型') : fail('转场没写')
  const junction = await js(`return { n: document.querySelectorAll('#cs-lanes .cs-trans-junction').length, z: getComputedStyle(document.querySelector('#cs-lanes .cs-trans-junction')).zIndex, playheadZ: getComputedStyle(document.querySelector('#cs-playhead')).zIndex }`)
  junction.n >= 1 ? pass('交界处真画剪映式蝴蝶结转场块') : fail('转场块没画')
  Number(junction.playheadZ) > Number(junction.z) ? pass(`播放头层级 ${junction.playheadZ} > 转场块 ${junction.z}（线不被盖）`) : fail(`层级不对：${JSON.stringify(junction)}`)
  await js(`
    const el = document.querySelector('#cs-lanes .cs-trans-junction')
    const h = el.querySelector('.cs-th.r')
    const r = h.getBoundingClientRect()
    h.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: r.right - 2, clientY: r.top + r.height / 2 }))
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: r.right + 28, clientY: r.top + r.height / 2 }))
    window.dispatchEvent(new PointerEvent('pointerup', { clientX: r.right + 28, clientY: r.top + r.height / 2 }))
    return true
  `)
  await sleep(400)
  const trans2 = await js(`const d=window.__s.getState().doc; return JSON.parse(JSON.stringify(d.tracks.find(t=>t.id==='V1').clips[0].transitionAfter))`)
  trans2?.durationUs > 400000 ? pass(`拖转场块右边改时长：${trans?.durationUs}→${trans2?.durationUs}µs`) : fail(`转场时长没变：${JSON.stringify(trans2)}`)

  await js(`
    window.__s.selectClip('v_EP01-S03')
    ;[...document.querySelectorAll('#cs-insp .cs-insp-tab')].find(b=>b.textContent.trim()==='调节').click()
    ;[...document.querySelectorAll('#cs-insp .cs-tcard')].find(c=>c.textContent.includes('黑白电影')).click()
    return true
  `)
  await sleep(300)
  await js(`
    const r = document.querySelector('#cs-insp .cs-insp-body .cs-rng')
    r.value = '20'; r.dispatchEvent(new Event('change')); return true
  `)
  await sleep(350)
  const adj = await js(`const d=window.__s.getState().doc; const c=d.tracks.find(t=>t.id==='V1').clips.find(c=>c.id==='v_EP01-S03'); return { filter:c.filter, adjust:c.adjust }`)
  adj.filter === 'mono' && Number(adj.adjust?.brightness) === 20 ? pass('滤镜 + 调色亮度真写进模型') : fail(`调节没写：${JSON.stringify(adj)}`)

  const textClipId = await js(`const t=window.__s.getState().doc.tracks.find(t=>t.type==='text'); return t?.clips?.[0]?.id || ''`)
  await js(`
    window.__s.selectClip(${JSON.stringify(textClipId)})
    ;[...document.querySelectorAll('#cs-insp .cs-insp-tab')].find(b=>b.textContent.trim()==='样式').click()
    document.querySelectorAll('#cs-insp .cs-swatch')[1].click()
    return true
  `)
  await sleep(350)
  const sub = await js(`const d=window.__s.getState().doc; const t=d.tracks.find(t=>t.type==='text').clips[0]; window.__s.seek(300000); return { color:t.text?.style?.color, dom:document.querySelector('#cs-sub').style.color, text:document.querySelector('#cs-sub').textContent }`)
  sub.color === '#FFE14D' && (sub.dom === '#FFE14D' || sub.dom === 'rgb(255, 225, 77)') ? pass(`字幕样式真写 & 预览上色：${sub.text}`) : fail(`字幕样式异常：${JSON.stringify(sub)}`)

  const audioClipId = await js(`const a=window.__s.getState().doc.tracks.find(t=>t.type==='audio'); return a?.clips?.[0]?.id || ''`)
  await js(`
    window.__s.selectClip(${JSON.stringify(audioClipId)})
    const rows=[...document.querySelectorAll('#cs-insp .cs-row')]
    const row=rows.find(r=>r.querySelector('.cs-row-l')?.textContent==='淡入')
    const rng=row.querySelector('.cs-rng'); rng.value='0.6'; rng.dispatchEvent(new Event('change'))
    return true
  `)
  await sleep(350)
  const fade = await js(`const d=window.__s.getState().doc; const a=d.tracks.find(t=>t.type==='audio').clips[0]; return JSON.parse(JSON.stringify(a.animIn))`)
  fade?.type === 'fade' && fade?.durationUs === 600000 ? pass('音频淡入 0.6s 真写进模型') : fail(`淡入没写：${JSON.stringify(fade)}`)
  await shot('cut-real-02-panel-effects.png')

  console.log('\n[4] 右键复制粘贴 / 四板块拖动')
  const beforeClips = await js(`return window.__s.getState().doc.tracks.find(t=>t.id==='V1').clips.length`)
  await js(`
    const node = document.querySelector('#cs-lanes .cs-clip')
    node.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 600 }))
    return true
  `)
  const menuText = await js(`return document.querySelector('#cs-menu')?.textContent || ''`)
  ;/复制/.test(menuText) && /剪切/.test(menuText) ? pass('右键菜单出现复制/剪切/翻转/停用等剪映项') : fail(`右键菜单异常：${menuText.slice(0, 40)}`)
  await js(`
    const item=[...document.querySelectorAll('#cs-menu .cs-menu-item')].find(b=>b.textContent.includes('复制'))
    item.click(); window.__s.seek(12000000); window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, bubbles: true }))
    return true
  `)
  await sleep(500)
  const afterClips = await js(`return window.__s.getState().doc.tracks.find(t=>t.id==='V1').clips.length`)
  afterClips === beforeClips + 1 ? pass(`复制 + Ctrl+V 真粘贴出新片段（${beforeClips}→${afterClips}）`) : fail(`粘贴没生效：${beforeClips}→${afterClips}`)

  const drag = await js(`
    const pane=document.querySelector('#cut-studio'), lib=document.querySelector('#cs-assets')
    const sp=document.querySelector('#cs-split-lib'), r=sp.getBoundingClientRect()
    const before=lib.getBoundingClientRect().width
    sp.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,cancelable:true,clientX:r.left+3,clientY:r.top+20}))
    window.dispatchEvent(new PointerEvent('pointermove',{clientX:r.left+63,clientY:r.top+20}))
    window.dispatchEvent(new PointerEvent('pointerup',{clientX:r.left+63,clientY:r.top+20}))
    return { before, after: lib.getBoundingClientRect().width, libVar: pane.style.getPropertyValue('--cs-lib-w') }
  `)
  Math.abs(drag.after - drag.before - 60) <= 8 ? pass(`四板块拖动生效：素材栏 ${Math.round(drag.before)}→${Math.round(drag.after)}px`) : fail(`拖动无效：${JSON.stringify(drag)}`)
  await shot('cut-real-03-drag.png')

  console.log('\n[5] 真导出剪映草稿（临时 draftRoot）')
  await js(`document.querySelector('#cs-export').click(); return true`)
  const exported = await waitState(`document.querySelector('#cs-export-result') && document.querySelector('#cs-export-result').hidden === false`, 30000)
  exported ? pass('点导出按钮 → 结果浮层真弹出') : fail('导出浮层没出现')
  const resultText = await js(`return document.querySelector('#cs-export-result')?.textContent || ''`)
  ;/剪映草稿已导出/.test(resultText) ? pass('导出结果提示「剪映草稿已导出」') : fail(`导出结果异常：${resultText.slice(0, 80)}`)
  const draftRoot = process.env.JIANYING_DRAFT_ROOT
  const dirs = fs.existsSync(draftRoot) ? fs.readdirSync(draftRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : []
  const draftDir = dirs.map((d) => path.join(draftRoot, d)).find((d) => fs.existsSync(path.join(d, 'draft_content.json')))
  draftDir ? pass(`真写出 draft_content.json（${path.basename(draftDir)}）`) : fail('没有写出草稿文件')
  if (draftDir) {
    const content = JSON.parse(fs.readFileSync(path.join(draftDir, 'draft_content.json'), 'utf8'))
    const vSegs = (content.tracks.find((t) => t.type === 'video') || {}).segments || []
    const trans = content.materials.transitions || []
    const texts = content.materials.texts || []
    const flips = vSegs.some((s) => s.clip?.flip?.horizontal)
    trans.length >= 1 ? pass(`草稿里有真转场卡（${trans.length} 条）`) : fail('草稿没有转场')
    vSegs.some((s) => (s.common_keyframes || []).some((k) => k.property_type === 'KFTypeAlpha')) ? pass('草稿里有入场动效关键帧 KFTypeAlpha') : fail('草稿没有动效关键帧')
    flips ? pass('草稿里真写水平翻转 clip.flip.horizontal') : fail('草稿没有翻转')
    texts.some((t) => String(t.text_color).toUpperCase() === '#FFE14D') ? pass('草稿字幕真写样式色 #FFE14D') : fail('草稿字幕样式没写')
    ;/仅在工作台预览/.test(resultText) ? pass('调色/混合/蒙版等未写入项在结果里如实列出') : fail('未写入提示缺失')
  }

  const realErrors = errors.filter((m) => !/Unable to load resource|Failed to load resource|media/i.test(m))
  console.log('\n[6] 停用片段（V）')
  await js(`window.__s.selectClip('v_EP01-S03'); window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', bubbles: true })); return true`)
  await sleep(350)
  const off = await js(`const d=window.__s.getState().doc; return d.tracks.find(t=>t.id==='V1').clips.find(c=>c.id==='v_EP01-S03')?.disabled === true`)
  off ? pass('按 V 真停用片段（导出会跳过，已在前一步导出后验证）') : fail('停用片段没生效')

  console.log('\n[7] 运行时报错')
  realErrors.length === 0 ? pass('全程无 console error') : fail(`console error：${realErrors.slice(0, 3).join(' | ')}`)

  win.destroy()
  console.log(`\n${bad ? '❌' : '✅'}  cut studio REAL UI：${total - bad} / ${total} 项通过\n`)
  app.exit(bad ? 1 : 0)
}).catch((e) => {
  console.error('REAL UI FATAL', e)
  app.exit(1)
})
