/**
 * 剪辑工作台 · 时间线 IPC 真实 Electron 契约测试（2026-12-25）
 *
 * 跟 core/concat/ipc.test.mjs 同一个思路，但这里挂的是**真的** TimelineService 和 installTimelineHandlers：
 *   静态：main.js 接线、main-timeline.js 注册三条通道、preload.cjs / preload.mjs 都指向同一批通道名
 *   动态：起一个隐藏 BrowserWindow（真 preload.cjs + contextIsolation + sandbox，与真软件同配置），
 *         页面里用 window.manju.timelineRead / timelineSeed / timelineDispatch / onTimelineChanged 真打一遍：
 *         读 → 铺轨 → 改 → 过期 baseRevision 被拒 → 撤销 → 广播到达 → 磁盘与 revision 一致。
 *
 * 跑法（正常桌面会话）：      node_modules/.bin/electron core/timeline/ipc.e2e.mjs
 * 跑法（无桌面的 CI/会话）：  ELECTRON_RUN_AS_NODE= node_modules/.bin/electron --disable-gpu --no-sandbox core/timeline/ipc.e2e.mjs
 *
 * 不进 npm test（需要真 Electron 进程）。
 */
import { createRequire } from 'node:module'
const { app, BrowserWindow, ipcMain } = createRequire(import.meta.url)('electron')
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '../..')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-tl-e2e-'))
process.env.MANJU_STUDIO_HOME = home

let bad = 0
let total = 0
const pass = (m) => { total += 1; console.log(`  ✓ ${m}`) }
const fail = (m) => { total += 1; bad += 1; console.log(`  ✗ ${m}`) }
const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href)

app.whenReady().then(async () => {
  console.log('\n[1] 静态：通道注册 / main.js 接线 / 两个 preload 指向一致')
  const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8')
  const mtSrc = fs.readFileSync(path.join(ROOT, 'core/main-timeline.js'), 'utf8')
  const preCjs = fs.readFileSync(path.join(ROOT, 'preload.cjs'), 'utf8')
  const preMjs = fs.readFileSync(path.join(ROOT, 'preload.mjs'), 'utf8')
  const checks = [
    ['main.js 引入并调用 installTimelineHandlers', mainSrc.includes("from './core/main-timeline.js'") && mainSrc.includes('installTimelineHandlers({')],
    ['main-timeline.js 注册 timeline:read', mtSrc.includes("handle('timeline:read'")],
    ['main-timeline.js 注册 timeline:seed', mtSrc.includes("handle('timeline:seed'")],
    ['main-timeline.js 注册 timeline:dispatch', mtSrc.includes("handle('timeline:dispatch'")],
    ['preload.cjs 三通道 + timeline:changed 订阅', preCjs.includes("'timeline:read'") && preCjs.includes("'timeline:seed'") && preCjs.includes("'timeline:dispatch'") && preCjs.includes("'timeline:changed'")],
    ['preload.mjs 三通道 + timeline:changed 订阅', preMjs.includes("'timeline:read'") && preMjs.includes("'timeline:seed'") && preMjs.includes("'timeline:dispatch'") && preMjs.includes("'timeline:changed'")],
  ]
  for (const [name, ok] of checks) ok ? pass(name) : fail(name)

  console.log('\n[2] 动态：真 Electron + 真 preload(sandbox) + 真 TimelineService')
  const store = await imp('core/store.js')
  const { TimelineService } = await imp('core/timeline/service.js')
  const { installTimelineHandlers } = await imp('core/main-timeline.js')

  const project = {
    id: 'p-e2e', title: 'E2E 剧', aspectRatio: '9:16',
    chapters: [{ id: 'C01', name: '第1集' }],
    shots: [
      { id: 'EP01-S01', chapterId: 'C01', duration: 3, video: { versions: [{ n: 1, file: 'v/s1.mp4' }], current: 1 }, subtitle: '第一句' },
      { id: 'EP01-S02', chapterId: 'C01', duration: 2, video: { versions: [{ n: 1, file: 'v/s2.mp4' }], current: 1 }, audio: { versions: [{ n: 1, file: 'a/s2.wav' }], current: 1 }, subtitle: '第二句' },
    ],
  }
  store.writeProject(project)

  const svc = new TimelineService({
    readProject: (id) => store.readProject(id),
    projectDir: (id) => store.projectPath(id),
  })
  const wins = []
  installTimelineHandlers({
    handle: (ch, fn) =>
      ipcMain.handle(ch, async (_e, ...a) => {
        try {
          return { ok: true, data: await fn(...a) }
        } catch (e) {
          return { ok: false, error: String(e?.message || e) }
        }
      }),
    service: svc,
    onBroadcast: (payload) => {
      for (const w of wins) {
        try { w.webContents.send('timeline:changed', payload) } catch { /* 窗口没了 */ }
      }
    },
  })

  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: path.join(ROOT, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  })
  wins.push(win)
  await win.loadURL('data:text/html,<html><body>timeline ipc probe</body></html>')
  const js = (code) => win.webContents.executeJavaScript(`(async () => { ${code} })()`)

  const hook = await js(`
    window.__tlEvents = []
    window.manju.onTimelineChanged((e) => window.__tlEvents.push({ rev: e.revision, actor: e.actor, cmd: e.command }))
    return [window.manju.timelineRead, window.manju.timelineSeed, window.manju.timelineDispatch, window.manju.onTimelineChanged, window.manju.timelineExportDraft, window.manju.jianyingOpen].map((x) => typeof x).join(',')
  `)
  hook === 'function,function,function,function,function,function'
    ? pass('preload 暴露 timelineRead / timelineSeed / timelineDispatch / onTimelineChanged / timelineExportDraft / jianyingOpen')
    : fail(`preload 暴露不完整：${hook}`)

  const r0 = await js(`return await window.manju.timelineRead('p-e2e', 'C01')`)
  r0?.ok && r0.data?.exists === false
    ? pass('timelineRead 初始 exists=false（真 ipcRenderer.invoke 走通）')
    : fail(`timelineRead 初始异常：${JSON.stringify(r0)}`)

  const r1 = await js(`return await window.manju.timelineSeed('p-e2e', 'C01', {})`)
  r1?.ok && r1.data?.ok && r1.data?.seeded && r1.data?.revision === 1
    ? pass('timelineSeed 真铺轨（revision=1）')
    : fail(`timelineSeed 异常：${JSON.stringify(r1)}`)

  const file = path.join(store.projectPath('p-e2e'), 'edit', 'C01.timeline.json')
  const onDisk = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null
  onDisk?.tracks?.find((t) => t.id === 'V1')?.clips?.length === 2
    ? pass('磁盘 edit/C01.timeline.json 真落盘（V1 两段）')
    : fail('磁盘文件缺失或内容不对')

  const r2 = await js(`return await window.manju.timelineDispatch('p-e2e', 'C01', { command: 'clip.trim', args: { clipId: 'v_EP01-S01', startUs: 1000000 }, baseRevision: 1 })`)
  r2?.ok && r2.data?.ok && r2.data?.revision === 2
    ? pass('timelineDispatch clip.trim → revision=2')
    : fail(`timelineDispatch 异常：${JSON.stringify(r2)}`)

  const r3 = await js(`return await window.manju.timelineDispatch('p-e2e', 'C01', { command: 'clip.remove', args: { clipId: 'v_EP01-S01' }, baseRevision: 1 })`)
  r3?.ok && r3.data?.ok === false && r3.data?.code === 'REVISION_CONFLICT'
    ? pass('过期 baseRevision 被拒（REVISION_CONFLICT，不覆盖新改动）')
    : fail(`冲突校验异常：${JSON.stringify(r3)}`)

  const r4 = await js(`return await window.manju.timelineDispatch('p-e2e', 'C01', { command: 'history.undo', args: {} })`)
  const first = r4?.data?.doc?.tracks?.find((t) => t.id === 'V1')?.clips?.find((c) => c.id === 'v_EP01-S01')
  r4?.ok && r4.data?.ok && first?.targetStartUs === 0
    ? pass('history.undo 经 IPC 撤销，第一段起点回到 0s')
    : fail(`undo 异常：${JSON.stringify(r4?.data?.ok)}`)

  await new Promise((r) => setTimeout(r, 250))
  const evsRaw = await js(`return JSON.stringify(window.__tlEvents || [])`)
  const evs = JSON.parse(evsRaw || '[]')
  const actors = evs.map((e) => e.actor)
  evs.length >= 2 && actors.includes('user')
    ? pass(`timeline:changed 广播到达渲染层（${evs.length} 条，actor=${JSON.stringify(actors)}）`)
    : fail(`没收到广播：${JSON.stringify(evs)}`)

  const finalDisk = JSON.parse(fs.readFileSync(file, 'utf8'))
  finalDisk.revision === r4.data.revision
    ? pass(`磁盘与最后 revision 一致（${finalDisk.revision}）`)
    : fail('磁盘 revision 与内存不一致')

  win.destroy()
  fs.rmSync(home, { recursive: true, force: true })
  console.log(`\n${bad ? '❌' : '✅'}  timeline IPC e2e：${total - bad} / ${total} 项通过\n`)
  app.exit(bad ? 1 : 0)
}).catch((e) => {
  console.error('E2E FATAL', e)
  app.exit(1)
})
