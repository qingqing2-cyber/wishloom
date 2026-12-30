/**
 * 许愿台（Wishloom）—— Electron 主进程
 *
 * 职责：
 *   - 开窗口（主页 → 短剧模式 / 小说模式）
 *   - 把 core/* 的能力挂成 IPC（渲染进程只通过 preload 暴露的 API 调用）
 *   - 用自定义协议 manju:// 安全地读项目里的图片/视频
 *   - 处理文件选择对话框（导入视频）
 *
 * 名字变迁：这个软件原叫「漫剧工坊」，只做短剧。2026-12-01 起并入写小说，
 * 改名「许愿台」。内部标识（appId 前缀、manju:// 协议、manju-studio 包名、
 * 数据根目录名）一律**保持不变** —— 改了就等于让老用户的全部项目找不到，
 * 那是数据事故，不是改名。
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { app, BrowserWindow, ipcMain, dialog, protocol, shell, net, nativeTheme, screen, Menu, Notification, Tray } from 'electron'
import path from 'node:path'
import crypto from 'node:crypto'
import os from 'node:os'
import fs from 'node:fs/promises'
import { existsSync as fsSyncExists, readdirSync as fsReaddirSync,
  appendFileSync as fsSyncAppendFileSync, mkdirSync as fsSyncMkdirSync,
  renameSync as fsSyncRenameSync, statSync as fsSyncStatSync,
  unlinkSync as fsSyncUnlinkSync } from 'node:fs'
import { get as httpGet } from 'node:http'
import { connect as netConnect } from 'node:net'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { format as formatLog } from 'node:util'

import * as store from './core/store.js'
import {
  getStoragePathInfo,
  migrateStoragePath,
  setBackupDirectory,
  createManualBackup,
} from './core/storage-manager.js'
import { storageOperations } from './core/storage-operation.js'
import { createAgentNotificationGate, dispatchAgentNotification } from './core/agent-notifications.js'
import { createTrayController, hideToTrayOnClose, resolveTrayIconPath } from './core/tray-controller.js'
import { createTomatoWriterWindowController } from './core/main-tomato-writer.js'
import { attachTomatoWriterBrowser } from './core/tomato-writer-bridge.js'
import * as updater from './core/main-updater.js'
import { withLocalService as runLocalService, LOCAL_SERVICE_CHANNELS } from './core/main-local-service.js'
import { installFileHandlers, safeName } from './core/main-files.js'
import { installSettingsHandlers, mcpSync, mcpPort, mcpStop, applyNetProxy, bindSessionWindow } from './core/main-settings.js'
import { installTimelineHandlers } from './core/main-timeline.js'
// 手机连接（2026-12-20）：远程网关的 IPC 接线、启动恢复与退出收尾。
// 手机上网关调的接口走下面 callChannelForRemote()，与界面共用同一批 handle 注册的函数。
import { installRemoteHandlers, remoteSync, remoteStop } from './core/main-remote.js'
import { agentHub } from './core/remote/hub.js'
import { redactAll } from './core/redact.js'
import * as cards from './core/cards.js'
import * as modes from './core/modes.js'
import * as localAccount from './core/local-account.js'
import * as memory from './core/memory.js'
import * as compact from './core/compact.js'
import * as nebula from './core/nebula.js'
import * as auth from './core/auth.js'
import * as manuscript from './core/manuscript.js'
import * as markup from './core/markup.js'
import * as cowrite from './core/cowrite.js'
import * as rescue from './core/rescue.js'
import * as eventcard from './core/eventcard.js'
import * as writingStats from './core/writing-stats.js'
import * as revisionDoc from './core/revision-doc.js'
import * as novelDoc from './core/novel-doc.js'
import * as novelFs from './core/novel-fs.js'
import * as relationGraph from './core/relation-graph.js'
// 小说模式这一轮新加的四块：章节蓝图、线索板、资料库、分工模型，
// 外加提示词模板的可写层（project > user > 内置）
import * as blueprint from './core/blueprint.js'
import * as threads from './core/threads.js'
import * as library from './core/library.js'
import * as libraryRerank from './core/library-rerank.js'
import * as routing from './core/routing.js'
import * as styleProfile from './core/style-profile.js'
import * as importBook from './core/import-book.js'
import * as importEnrich from './core/import-enrich.js'
import * as promptLoader from './core/prompt-loader.js'
// 文本模型线：不经 Agent，一次调用直接出结果（立项简报 / 写正文 / 查 / 改）
import * as novelLine from './core/novel-line.js'
// 检索模型（向量）：可选的一层，没配 key 就整条链路退回关键词，不阻塞任何事
import * as embeddings from './core/embeddings.js'
import { retrievalCfg as resolveRetrievalCfg } from './core/retrieval-config.js'
import * as llm from './core/llm.js'
// bili 的协议层（manifest / status.panel / tool 调用）。跟 DSH 用同一组端点，
// 所以设置页那两行字（状态、缓存对账）能跟 DSH 的 /acp、/acp-cache 说同样的话。
import * as bili from './core/bili.js'
import * as reasoning from './core/reasoning.js'
import * as effortProbe from './core/effort-probe.js'
import { extractJson } from './core/prompt.js'
import * as image from './core/image.js'
import * as video from './core/video.js'
import * as models from './core/models.js'
import * as modelLive from './core/model-live.js'
import { refCapMap } from './core/model-refcap.js'
import * as styles from './core/styles.js'
import * as styleI18n from './core/style-i18n.js'
import * as mgStyles from './core/mg-styles.js'
import * as flow from './core/project-flow.js'
import * as probe from './core/model-probe.js'
import * as novel from './core/novel.js'
import * as tts from './core/tts.js'
import * as assemble from './core/assemble.js'
import * as film from './core/film.js'
import * as editPlanner from './core/edit-planner.js'
import * as editChannels from './core/edit-channels.js'
import * as transcribe from './core/transcribe.js'
import * as asrCore from './core/asr.js'
import * as voiceAudioStore from './core/agent-audio.js'
import * as localServices from './core/local-services.js'
import * as localPaths from './core/local-paths.js'
// 音乐通道（2026-12-21）：三家本机音乐模型 + 项目 music/ 资产。
import * as music from './core/music.js'
import * as subtitles from './core/subtitles.js'
import * as vision from './core/vision.js'
import * as mediaCheck from './core/media-check.js'
import * as modelNames from './core/model-names.js'
import * as customProviders from './core/custom-providers.js'
import * as comfy from './core/comfyui.js'
import * as magpieBridge from './core/magpie-bridge.js'
import * as ollama from './core/ollama.js'
import * as quota from './core/quota.js'
import * as caps from './core/capabilities.js'
import * as framepack from './core/framepack.js'
// Agent 走动态 import：它是唯一一处把 project-flow / film / subtitles 等
// 一大串模块在启动时就全拉起来的地方，静态 import 会让主进程在加载阶段就崩。
let agentMod = null
const getAgent = async () => (agentMod ??= await import('./core/agent/index.js'))
// 章纲条目 id 是 CH…，蓝图按章节卡 id（C01…）存；两边对账用同一份映射。
import { chapterIdForOutline } from './renderer/chapter-identity.js'
import * as gsv from './core/gpt-sovits.js'
// localTts 与 local-service-plan 的用法已经跟着自动启停搬进 core/main-local-service.js；
// 这里不再 import —— 留着未使用的 import 会让「这个模块到底谁在用」查不清。
import * as accountChannels from './core/account-channels.js'
import * as doubaoAcct from './core/doubao-accounts.js'
import * as doubaoHost from './core/doubao-host.js'
import * as klingAcct from './core/kling-accounts.js'
import * as dreaminaAcct from './core/dreamina-accounts.js'
import * as wb from './core/workbuddy.js'
import * as cline from './core/cline.js'
import * as traeLogin from './core/trae-login.js'
import * as raccoonLogin from './core/raccoon-login.js'
import * as minimaxLogin from './core/minimax-login.js'
import * as loomyLogin from './core/loomy-login.js'
import * as taskState from './core/task-state.js'
import * as plugins from './core/plugins.js'
import * as presets from './core/agent-presets.js'
import * as experts from './core/experts/index.js'
import * as jianying from './core/jianying/index.js'
// 出站代理：Electron 的 net 只管渲染进程，core/* 全是 Node 全局 fetch，
// 所以必须自己装一个按 origin 分流的 undici dispatcher（照 DSH 的 dsh-http-proxy）。
// 注意命名：上面已经从 electron 解构了 net，这里叫 netProxy 避免撞名。
import * as netProxy from './core/net-install.js'
import { friendly } from './core/errors.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const isDev = !app.isPackaged

/**
 * 打包版没有控制台，但 Node 的 console 仍然默认往 stdout/stderr 的管道里写。
 * 用快捷方式/安装器拉起 exe 时那条管道可能是坏的：一次 console.error 就触发
 * EPIPE: broken pipe, write；uncaughtException 里又 console.error，递归 3048 次，
 * 最后进程自己退出。日志实证：%APPDATA%/许愿台/crash.log 在 2026-12-08 15:10:26
 * 一秒内写了 3048 条同一条 EPIPE。
 * 打包版统一写 manju.log；开发版保留控制台，但吞掉管道 EPIPE，不让它冒成未捕获异常。
 */
function installSafeConsole() {
  const onPipeError = (e) => {
    if (String(e?.code || '') !== 'EPIPE') writeCrash('stdio-error', e)
  }
  try { process.stdout?.on('error', onPipeError) } catch { /* 没有 stdout */ }
  try { process.stderr?.on('error', onPipeError) } catch { /* 没有 stderr */ }
  if (isDev) return
  try {
    const file = path.join(store.homeRoot(), 'manju.log')
    try {
      if (fsSyncExists(file) && fsSyncStatSync(file).size > 5 * 1024 * 1024) {
        try { fsSyncUnlinkSync(`${file}.1`) } catch { /* 还没有 */ }
        fsSyncRenameSync(file, `${file}.1`)
      }
    } catch { /* 轮转失败不影响写当前日志 */ }
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
      console[level] = (...args) => {
        // 日志也是源文件；复制校验期间不能让轮询/拒绝提示继续追加日志。
        if (storageOperations.blocked) return
        try {
          const line = redactAll(args.map((a) => typeof a === 'string' ? a : formatLog(a)).join(' '))
          fsSyncAppendFileSync(file, `${new Date().toISOString()} [${level}] ${line}\n`, 'utf8')
        } catch { /* 日志磁盘满也不能把软件带崩 */ }
      }
    }
  } catch { /* 装不上就继续用原 console */ }
}
installSafeConsole()

// 验收/排查用：只在本机开发时通过环境变量打开远程调试端口，打包后不生效。
if (isDev && process.env.MANJU_CDP_PORT) {
  app.commandLine.appendSwitch('remote-debugging-port', process.env.MANJU_CDP_PORT)
}

// 白屏根治（2026-12-05，实测复现：窗口最小化→恢复后整窗空白）：
// DOM 完整、rAF 跑满 63fps、setTimeout 正常，只有画面停在底色 —— 是合成器
// 拿空纹理在画。Chromium 在窗口被遮挡/最小化时会「降级」renderer 并回收
// GPU 纹理，恢复时不重新上传。下面两个开关关掉这套省资源行为。
// 注意：这是进程级开关，改了必须重启应用才生效。
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.commandLine.appendSwitch('disable-renderer-backgrounding')

// 自定义协议：manju://<相对数据根路径>
protocol.registerSchemesAsPrivileged([
  // corsEnabled 是给 fetch() 用的：只有 supportFetchAPI 还不够，Electron 会把
  // 跨 scheme 的请求当不透明来源直接拒掉（"Failed to fetch"）。
  // 波形条要 decodeAudioData，必须能读到字节 —— 2026-12-06 实测需要这一项。
  { scheme: 'manju', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
])

/**
 * 请求的文件不存在时，按文件名在**同一个项目内**把它找回来。
 *
 * 只认同一个项目目录：跨项目按 v2.png 这种名字找，必然张冠李戴
 * （实测数据里每个角色都有 v2.png）。
 *
 * 归属判定用文件名里的卡名（CH78-full-v3.png → CH78-full）或所在版本目录名，
 * 都不成立就放弃 —— 宁可 404，也不能给用户看别人的图。
 *
 * @returns {Promise<string>} 找到的绝对路径；找不到返回空串
 */
async function findMediaNearby(root, abs) {
  try {
    const rel = path.relative(root, abs)
    const segs = rel.split(path.sep)
    // 至少要有 <project>/... 两层，否则不知道是哪个项目
    if (segs.length < 3) return ''
    const projDir = path.join(root, segs[0])
    const base = path.basename(abs)
    const ext = path.extname(base)
    const stem = ext ? base.slice(0, -ext.length) : base
    // 卡名：砍掉尾部版本号（-v3 / -v3-2）
    const owner = stem.replace(/-v\d+(-\d+)?$/, '')
    if (!owner || owner === stem) return '' // 名字里没有版本号，不猜

    // 介质目录要连子目录一起扫：镜头产物在 images/<章节>/、角色产物在 characters/<角色>/，
    // 只读一级目录的话，界面里所有图/视频都会 404（文件其实都在）。
    // versions/ 仍然精确寻址，不下潜 —— 那里每个目录都有 v2.png，乱扫会给用户看别人的图。
    const dirs = []
    for (const sub of ['characters', 'images', 'videos', 'audios', 'subtitles', 'refs']) {
      const top = path.join(projDir, sub)
      dirs.push(top)
      let inner = []
      try { inner = await fs.readdir(top, { withFileTypes: true }) } catch { inner = [] }
      for (const e of inner) if (e.isDirectory() && !e.name.startsWith('.')) dirs.push(path.join(top, e.name))
    }
    for (const sub of ['character', 'image', 'video', 'audio']) {
      dirs.push(path.join(projDir, 'versions', owner, sub))
    }
    let best = ''
    let bestNo = -1
    for (const d of dirs) {
      let names = []
      try { names = await fs.readdir(d) } catch { continue }
      for (const n of names) {
        if (ext && !n.endsWith(ext)) continue
        if (!n.startsWith(`${owner}-v`)) continue
        const tail = n.slice(owner.length + 2, ext ? n.length - ext.length : n.length)
        if (!/^\d+(-\d+)?$/.test(tail)) continue
        const no = Number(tail.split('-')[0])
        if (Number.isFinite(no) && no > bestNo) { bestNo = no; best = path.join(d, n) }
      }
    }
    return best
  } catch {
    return ''
  }
}

let win = null
let trayController = null
let appIsQuitting = false
let mainWindowHiddenToTray = false

/** 软件内工作区窗口：按 kind 复用，避免用户连点堆出好几个同一个工作区。 */
const workspaceWindows = new Map()
/** 每个工作区窗口当前载的是哪个项目/章节（`projectId|chapterId`），用来判断要不要重载。 */
const workspaceWindowAt = new Map()

/**
 * 把一条进度同时推给已开的工作区窗口（小说 / 短剧工作台里点「AI 拆这一集」时，
 * 人要看见正在拆第几批）。主窗口那条 send 保持原样，这里只做增量广播。
 */
function workspaceBroadcast(channel, payload) {
  for (const w of workspaceWindows.values()) {
    if (!w || w.isDestroyed()) continue
    try { w.webContents.send(channel, payload) } catch { /* 窗口正在关 */ }
  }
}


// 开发模式靠它撑起窗口/任务栏图标；打包后 build/ 不进 asar，图标由 exe 自己带，所以先探一下。
const APP_ICON = path.join(__dirname, 'build', 'icon.png')

const tomatoWriterBrowser = createTomatoWriterWindowController({
  BrowserWindow,
  getParent: () => win,
  iconPath: APP_ICON,
  hasIcon: fsSyncExists,
})
attachTomatoWriterBrowser(tomatoWriterBrowser)

/** 打包版由 extraResources 带入托盘图标；开发版直接读 build/icon.png。 */
function trayIconPath() {
  return resolveTrayIconPath({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, developmentPath: APP_ICON })
}

function showMainWindow() {
  if (!win || win.isDestroyed()) {
    createWindow()
    return
  }
  mainWindowHiddenToTray = false
  try { if (win.isMinimized()) win.restore() } catch { /* 窗口已恢复 */ }
  try { win.show(); win.focus() } catch { /* 窗口关闭过程中由下一次激活恢复 */ }
}

function ensureSystemTray() {
  if (!trayController) {
    trayController = createTrayController({
      Tray,
      Menu,
      iconPath: trayIconPath(),
      hasIcon: fsSyncExists,
      showWindow: showMainWindow,
      requestQuit: () => { appIsQuitting = true; app.quit() },
      onError: (error) => console.warn('[tray] 托盘创建失败：', error?.message || error),
    })
  }
  return trayController.ensure()
}

function showAgentSystemNotification(event) {
  let enabled = true
  let focused = false
  let supported = false
  try { enabled = store.loadConfig()?.ui?.agentNotify !== false } catch { /* 配置读取失败沿用默认开启 */ }
  try {
    focused = BrowserWindow.getAllWindows().some((w) => !w.isDestroyed() && w.isFocused())
  } catch { /* 窗口状态读取失败时按未聚焦处理 */ }
  try { supported = Notification.isSupported() } catch { /* 系统通知不可用 */ }

  dispatchAgentNotification(event, {
    Notification,
    enabled,
    focused,
    supported,
    onClick: showMainWindow,
    onError: (error) => console.warn('[agent-notify] 系统通知发送失败：', error?.message || error),
  })
}

const agentNotificationGate = createAgentNotificationGate(showAgentSystemNotification, { quietMs: 2000 })

const WINDOW_MIN = { width: 1100, height: 700 }

/**
 * 往系统浏览器/默认程序里丢链接之前先过一道协议白名单。
 *
 * shell.openExternal 走 Windows ShellExecute：file:///C:/x.exe、\\host\share\a.exe
 * 这类会被当成「用默认程序打开」直接执行。页面里只要有一个能注入 URL 的地方
 * （搜索结果、模型返回的 markdown 链接）就等于开了个口子。
 */
const OPEN_SCHEMES = new Set(['http:', 'https:', 'mailto:'])
function safeExternalUrl(raw) {
  const u = new URL(String(raw ?? ''))
  if (!OPEN_SCHEMES.has(u.protocol)) throw new Error(`不打开这种链接：${u.protocol}`)
  return u.toString()
}

/**
 * 用系统默认程序打开一个**文件/文件夹**之前的最后一道闸。
 *
 * 为什么要单独管：shell.openPath 走的是 ShellExecute，给 .exe/.bat/.ps1/.lnk
 * 就是**直接执行**，和 shell.openExternal 的坑一模一样。渲染层目前只有 4 处
 * 调用、路径都是自己拼的，但这层防护不该建立在「渲染层不会被人改坏」上 ——
 * 一旦有 XSS 或插件往渲染层塞代码，这里就是「点一下 = 执行任意程序」。
 *
 * 只挡执行类扩展名 + UNC，不挡目录和普通文件：真要开的东西（项目目录、
 * 生成的 mp4/png、日志 txt）全都不受影响，不会把现有功能弄坏。
 */
const OPEN_BLOCKED_EXT = new Set([
  '.exe', '.com', '.scr', '.pif', '.cpl', '.msi', '.msp', '.msix', '.appx',
  '.bat', '.cmd', '.ps1', '.psm1', '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh',
  '.hta', '.lnk', '.url', '.reg', '.inf', '.jar', '.py', '.pyw', '.sh', '.bash',
  '.dll', '.sys', '.drv', '.ocx', '.cpl', '.msc',
])
function assertSafeOpenPath(raw) {
  const p = String(raw ?? '').trim()
  if (!p) throw new Error('没给要打开的路径')
  if (!path.isAbsolute(p)) throw new Error(`只打开绝对路径：${p}`)
  // \\host\share 会去连网络共享，等同远程代码来源，一律不开
  if (/^\\\\/.test(p)) throw new Error('不打开网络共享路径')
  const ext = path.extname(p).toLowerCase()
  if (OPEN_BLOCKED_EXT.has(ext)) throw new Error(`不打开可执行文件：${ext}`)
  return p
}

/** 渲染进程给的相对路径只许落在项目目录里（挡 ../ 与绝对路径）。 */
function projectAbs(root, relPath) {
  const rootAbs = path.resolve(root)
  const abs = path.resolve(rootAbs, String(relPath ?? ''))
  if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) {
    throw new Error('这个文件不在项目目录里')
  }
  return abs
}
const WINDOW_DEFAULT = { width: 1480, height: 940 }

/**
 * 算出这次开窗该用的矩形。
 *
 * 存的矩形可能是上一次接的显示器，现在拔了 —— 直接用会开到看不见的地方。
 * 所以只要和任何一块屏都不相交，就当没存过，回主屏居中。
 */
function savedWindowBounds() {
  const w = store.loadConfig()?.ui?.window || {}
  const width = Number(w.width)
  const height = Number(w.height)
  const x = Number(w.x)
  const y = Number(w.y)
  const size = {
    width: Number.isFinite(width) && width >= WINDOW_MIN.width ? Math.round(width) : WINDOW_DEFAULT.width,
    height: Number.isFinite(height) && height >= WINDOW_MIN.height ? Math.round(height) : WINDOW_DEFAULT.height,
  }
  // 位置没存过，或者窗口整个落在所有屏幕之外：不传位置，交给 Electron 居中
  if (!Number.isFinite(x) || !Number.isFinite(y)) return { ...size, maximized: Boolean(w.maximized) }
  const visible = screen.getAllDisplays().some((d) => {
    const a = d.workArea
    return x < a.x + a.width && x + size.width > a.x && y < a.y + a.height && y + size.height > a.y
  })
  if (!visible) return { ...size, maximized: Boolean(w.maximized) }
  return { x: Math.round(x), y: Math.round(y), ...size, maximized: Boolean(w.maximized) }
}

/**
 * 窗口右上角那三颗系统按钮（最小化/最大化/关闭）的底色与图标颜色。
 *
 * 用 titleBarStyle:'hidden' 之后，Electron 只留窗口按钮，标题栏整条交给我们自己画。
 * 颜色必须跟着主题走：米色界面配深灰按钮条会像贴了块胶布，深色界面配米色同理。
 * 取值和 renderer/style.css 的 --bg-2 对齐（浅色 #F4ECE1 / 深色 #221D19）。
 */
function titleBarOverlayFor(dark) {
  return {
    color: dark ? '#221D19' : '#F4ECE1',
    symbolColor: dark ? '#BDB0A2' : '#6B5747',
    height: 38,
  }
}

/** 主题变了就同步窗口按钮条；窗口已经关了/没建就直接跳过。 */
function syncTitleBar(dark) {
  if (!win || win.isDestroyed()) return
  try {
    win.setTitleBarOverlay(titleBarOverlayFor(dark))
  } catch {
    // 老系统 / 非 Windows 上这个 API 可能不可用，不影响主流程
  }
}

/* ── 窗口导航与权限闸（2026-12-19 审计）──────────────────────────────────────
 * 原来三个窗口只设了 setWindowOpenHandler（点 target=_blank 才拦），没有 will-navigate：
 * 把网址或 .html 拖进窗口、或页面里任何一次 location 跳转，就能把窗口导航到站外/任意
 * file:// 页面；preload 仍挂在窗口上。这里统一：只允许本应用 renderer/ 目录下的 html，
 * 其余导航一律取消。拖放本身在 renderer/error-guard.js 里也做了捕获拦截（双保险）。
 * 权限请求默认全拒（只留剪贴板写入），本应用不需要摄像头/麦克风/定位等。
 */
function isRendererFileUrl(url) {
  try {
    const u = new URL(String(url || ''))
    if (u.protocol !== 'file:') return false
    const abs = decodeURIComponent(u.pathname).replace(/\\/g, '/').replace(/^\//, '')
    return abs.startsWith(`${RENDERER_DIR_POSIX}/`) && /\.html?$/i.test(abs)
  } catch {
    return false
  }
}

function guardWindowNavigation(win) {
  try {
    win.webContents.on('will-navigate', (e, url) => {
      if (!isRendererFileUrl(url)) {
        e.preventDefault()
        console.warn('[nav] 拦下一次越界跳转：', String(url).slice(0, 200))
      }
    })
  } catch { /* 窗口已销毁 */ }
}

const guardedSessions = new WeakSet()
function guardWindowPermissions(sess) {
  try {
    if (!sess || guardedSessions.has(sess)) return
    guardedSessions.add(sess)
    // media：输入框的语音输入要调 getUserMedia（麦克风）；不给这一项会被 Electron 直接拒掉。
    const allow = new Set(['clipboard-read', 'clipboard-sanitized-write', 'media'])
    sess.setPermissionRequestHandler((_wc, permission, callback) => callback(allow.has(permission)))
    sess.setPermissionCheckHandler((_wc, permission) => allow.has(permission))
  } catch { /* 拿不到 session 就算了 */ }
}

function createWindow() {
  mainWindowHiddenToTray = false
  ensureSystemTray()
  const bounds = savedWindowBounds()
  win = new BrowserWindow({
    ...(Number.isFinite(bounds.x) ? { x: bounds.x, y: bounds.y } : {}),
    width: bounds.width,
    height: bounds.height,
    minWidth: WINDOW_MIN.width,
    minHeight: WINDOW_MIN.height,
    // 首帧底色要和界面一致，否则开窗会闪一下。
    // 深色模式下用深底 —— 写死奶油米的话，系统深色时会白闪一下。
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1A1614' : '#FBF6EF',
    // 先不显示，等渲染进程把第一帧画出来（也就是开屏动画那一屏）再显示。
    // 不加这两行的话，Windows 会先把一块纯白/纯底的窗口推上来，
    // 用户对着白屏等两三秒 —— 正是「启动太满、只能干等」的来源。
    show: false,
    title: '许愿台',
    ...(fsSyncExists(APP_ICON) ? { icon: APP_ICON } : {}),
    autoHideMenuBar: true,
    // 自己画标题栏：Windows 原生那条是系统深灰/深蓝，和米色界面拼在一起很突兀。
    // hidden 之后窗口按钮（最小化/最大化/关闭）仍由系统画在右上角，颜色由
    // titleBarOverlay 给；下面这条 38px 的拖拽条在 renderer/index.html 的 #titlebar。
    titleBarStyle: 'hidden',
    titleBarOverlay: titleBarOverlayFor(nativeTheme.shouldUseDarkColors),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // 2026-12-05 审计：这里原来是 sandbox:false —— 为了让 ESM 的 preload.mjs 能加载，
      // 把渲染进程沙箱整层拆了。preload 已转成 CJS（preload.cjs），沙箱可以打开。
      // sandbox:true 之后 preload 只能用 require('electron') 和极少数 polyfill，
      // 不能用 node 内置模块 —— preload.cjs 里本来一个都没用。
      sandbox: true,
      webSecurity: true,
    },
  })

  // 首屏是主页（选模式 + 登录状态），不是短剧主界面。
  // 主页点「短剧模式」才 location.replace 到 index.html —— 用 replace 不用 href，
  // 免得历史里留着两个模式页实例。
  win.loadFile(path.join(__dirname, 'renderer', 'home.html'))

  // 等第一帧真的能画了再显示窗口。ready-to-show 在渲染进程首次绘制前触发，
  // 那时页面已经是开屏那一屏，用户看到的第一眼就是它，不是白板。
  win.once('ready-to-show', () => {
    if (!win || win.isDestroyed()) return
    if (bounds.maximized) win.maximize()
    win.show()
  })
  // 兜底：某些机器上 ready-to-show 可能不触发（GPU 进程异常等），
  // 1.8 秒后无条件显示，宁可闪一下也不能一直不出窗口。
  const showTimer = setTimeout(() => {
    if (win && !win.isDestroyed() && !win.isVisible() && !mainWindowHiddenToTray) {
      if (bounds.maximized) win.maximize()
      win.show()
    }
  }, 1800)
  win.once('closed', () => clearTimeout(showTimer))

  // 关窗前修一次矩形：只有「存的那份已经不成立」时才补，不把随手拖的尺寸记死
  // （那正是「保存界面」按钮存在的理由）。修的是 P1-7：曾经存进去 {x:0,y:0,width:0,height:0}，
  // 之后每次开窗都被钉在屏幕左上角。
  win.on('close', (event) => {
    try {
      const saved = store.loadConfig()?.ui?.window
      if (saved && typeof saved === 'object') {
        const sw = Number(saved.width)
        const sh = Number(saved.height)
        const okSize = Number.isFinite(sw) && sw >= WINDOW_MIN.width && Number.isFinite(sh) && sh >= WINDOW_MIN.height
        const okPos = Number.isFinite(Number(saved.x)) && Number.isFinite(Number(saved.y))
        if ((!okSize || !okPos) && win && !win.isDestroyed() && !storageOperations.blocked) {
          const b = win.getNormalBounds ? win.getNormalBounds() : win.getBounds()
          store.patchConfig({ ui: { window: { x: b.x, y: b.y, width: b.width, height: b.height, maximized: win.isMaximized() } } })
        }
      }
    } catch { /* 关窗路上失败不值得拦用户 */ }

    const trayReady = ensureSystemTray()
    if (hideToTrayOnClose({ event, window: win, quitting: appIsQuitting, trayAvailable: Boolean(trayReady) })) {
      mainWindowHiddenToTray = true
    }
  })

  if (bounds.maximized) win.maximize()
  if (isDev && process.env.MANJU_DEVTOOLS === '1') win.webContents.openDevTools({ mode: 'detach' })
  guardWindowNavigation(win)
  guardWindowPermissions(win.webContents.session)

  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      safeExternalUrl(url)
      shell.openExternal(url)
    } catch {
      /* 非 http/https/mailto 一律不打开（详情见 safeExternalUrl 上方注释） */
    }
    return { action: 'deny' }
  })

  /**
   * 2026-12-06 审计修：页面挂了没人管。
   *
   * 原来渲染进程崩了（显卡驱动重置、内存爆掉、某个扩展把 JS 引擎搞死）只往
   * crash.log 写一行，窗口就那样白着 —— 用户看到的是「软件卡死了」，只能
   * 任务管理器强杀。而且他刚才写的东西如果还没存，就跟着一起没了。
   *
   * 现在三件事：
   *   1. 崩了就自动重载（最多 3 次；一直崩说明不是偶发，反复重载只会把
   *      用户刚恢复的现场再冲掉一次）。
   *   2. 页面加载失败（本地文件被删、磁盘读不出来）自动重试一次，
   *      并把失败原因弹出来，而不是留一个空白窗口。
   *   3. 窗口「无响应」（主进程被同步 IO 卡住）超过 8 秒，问一句要不要重载。
   */
  let crashReloads = 0
  win.webContents.on('render-process-gone', (_e, details) => {
    writeCrash('render-process-gone', JSON.stringify(details))
    if (!win || win.isDestroyed()) return
    // clean-exit = 正常退出（关窗时也会走到），不该重载。
    if (details?.reason === 'clean-exit') return
    if (crashReloads >= 3) {
      writeCrash('render-process-gone', '连续崩溃 3 次，停止自动重载（避免反复冲掉用户现场）')
      return
    }
    crashReloads += 1
    setTimeout(() => {
      if (win && !win.isDestroyed()) {
        try {
          win.webContents.reload()
        } catch (e) {
          writeCrash('reload-failed', e)
        }
      }
    }, 700)
  })

  let loadRetried = false
  win.webContents.on('did-fail-load', (_e, errorCode, errorDescription, validatedURL, isMainFrame) => {
    // -3 = ERR_ABORTED，是我们自己 reload 打断上一次加载，不是错误。
    if (!isMainFrame || errorCode === -3) return
    writeCrash('did-fail-load', `${errorCode} ${errorDescription} ${validatedURL}`)
    if (!win || win.isDestroyed()) return
    if (!loadRetried) {
      loadRetried = true
      setTimeout(() => {
        if (win && !win.isDestroyed()) {
          try {
            win.webContents.reload()
          } catch { /* 下一轮 did-fail-load 会兜 */ }
        }
      }, 1200)
      return
    }
    // 重试也失败：给一屏能读的说明，别留白窗。
    const html = `<!doctype html><meta charset="utf-8"><body style="font:15px/1.9 system-ui;padding:48px;color:#3a332c;background:#FBF6EF">
<h2 style="margin:0 0 12px">界面没能加载出来</h2>
<p>出错信息：<code>${String(errorDescription || '').replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))}</code></p>
<p>可以先把软件关掉再打开一次；如果一直这样，把 <code>crash.log</code> 发给作者。</p>
<p style="color:#8a7f74">文件位置在软件的 userdata 目录下。</p>
</body>`
    win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(() => {})
  })

  win.on('unresponsive', () => {
    writeCrash('unresponsive', '窗口超过 8 秒没响应')
    if (!win || win.isDestroyed()) return
    try {
      const choice = dialog.showMessageBoxSync(win, {
        type: 'warning',
        title: '许愿台没有响应',
        message: '界面卡住了，可能是正在处理很大的文件。',
        detail: '可以再等一会儿；如果一直不动，点「重新加载」会重开界面（没保存的输入会丢）。',
        buttons: ['再等等', '重新加载'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      })
      if (choice === 1) win.webContents.reload()
    } catch { /* 弹窗本身失败就算了，别在卡住的时候再抛 */ }
  })
}

/**
 * 在软件内部开一个本地工作区窗口。
 *
 * 参考实现/ Concat 都不再要求用户去外面装东西：窗口本身就是工作区，
 * 里面只调已有的本地 IPC。这里不 spawn 外部程序、不联网、不调模型。
 */
async function openWorkspaceWindow(kind, projectId, opts = {}) {
  const { normalizeWorkspaceRequest, workspaceDescriptor, workspaceQuery, workspacePage } = await import('./core/workspaces/model.js')
  const req = normalizeWorkspaceRequest(kind, projectId, opts)
  if (!req.ok) throw new Error(req.error)

  const opened = workspaceWindows.get(req.kind)
  if (opened && !opened.isDestroyed()) {
    // 2026-12-06 审计：原来同一种窗口只按 kind 复用，换个项目再点「画布」，
    // 只是把**上一个项目**的旧窗口提到前面，页面上还是旧项目的数据 ——
    // 用户以为在看新项目，实际在改旧的。项目或章节变了就重新载入一次。
    const prev = workspaceWindowAt.get(req.kind)
    const want = `${req.projectId}|${req.chapterId}`
    if (prev !== want) {
      try {
        await opened.loadFile(path.join(__dirname, 'renderer', workspacePage(req.kind)), {
          query: workspaceQuery(req.kind, req.projectId, req.chapterId),
        })
        workspaceWindowAt.set(req.kind, want)
      } catch (e) {
        if (!opened.isDestroyed()) opened.destroy()
        workspaceWindows.delete(req.kind)
        workspaceWindowAt.delete(req.kind)
        throw e
      }
    }
    if (opened.isMinimized()) opened.restore()
    opened.focus()
    return { ...workspaceDescriptor(req.kind, req), reused: true, windowId: opened.id }
  }

  const child = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 900,
    minHeight: 620,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1A1614' : '#FBF6EF',
    title: req.title,
    ...(fsSyncExists(APP_ICON) ? { icon: APP_ICON } : {}),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // 2026-12-05 审计：这里原来是 sandbox:false —— 为了让 ESM 的 preload.mjs 能加载，
      // 把渲染进程沙箱整层拆了。preload 已转成 CJS（preload.cjs），沙箱可以打开。
      // sandbox:true 之后 preload 只能用 require('electron') 和极少数 polyfill，
      // 不能用 node 内置模块 —— preload.cjs 里本来一个都没用。
      sandbox: true,
      webSecurity: true,
    },
  })
  workspaceWindows.set(req.kind, child)
  workspaceWindowAt.set(req.kind, `${req.projectId}|${req.chapterId}`)
  child.on('closed', () => {
    if (workspaceWindows.get(req.kind) === child) {
      workspaceWindows.delete(req.kind)
      workspaceWindowAt.delete(req.kind)
    }
  })
  child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  guardWindowNavigation(child)
  guardWindowPermissions(child.webContents.session)

  try {
    // 每种工作区加载自己的页面：workspace.html / canvas.html / stage.html。
    // 不能都写死 workspace.html——加 kind 不改这里，新窗口就会打开错的页面。
    await child.loadFile(path.join(__dirname, 'renderer', workspacePage(req.kind)), {
      query: workspaceQuery(req.kind, req.projectId, req.chapterId),
    })
  } catch (e) {
    if (!child.isDestroyed()) child.destroy()
    workspaceWindows.delete(req.kind)
    workspaceWindowAt.delete(req.kind)
    throw e
  }

  return { ...workspaceDescriptor(req.kind, req), reused: false, windowId: child.id }
}

/* ── 开发版与打包版各用各的档案目录（2026-12-05）──────────────────────────────
 * 打包版「双击没反应」的真因不是打包坏了，而是**开发版在后台跑着**：两边的
 * `app.getPath('userData')` 都落在 `%APPDATA%\许愿台`，共用同一个 `lockfile`，
 * 打包版一启动就被下面那行 `requestSingleInstanceLock()` 判成「第二个实例」，
 * 直接 `app.quit()`（exit 0）—— 用户看到的就是闪一下、什么都没发生。
 *
 * 开发版改用 `%APPDATA%\许愿台-dev`：
 *   · 单实例锁不再互相挤，改代码时不用先关掉打包版，两边可以同时开着；
 *   · `<userData>/prompts`、`docs-web` 这些用户层也各归各的，
 *     在打包版里做的任何操作不会串进开发版。
 *
 * 必须放在 `requestSingleInstanceLock()` **之前** —— 锁文件就在 userData 里，
 * 改晚了锁已经按旧路径拿到了。
 *
 * 两个不动的口子：
 *   · 打包版（`app.isPackaged`）不改名。老用户的 `%APPDATA%\许愿台` 里是他们的
 *     全部项目，改名等于让作品找不到，那是数据事故。
 *   · 命令行显式给了 `--user-data-dir` 就不覆盖 —— 冒烟测试靠它把数据落进临时目录，
 *     覆盖掉就没法验证「装完打不开」这类只在用户机器上出现的问题了。
 */
if (!app.isPackaged && !process.argv.some((a) => a === '--user-data-dir' || a.startsWith('--user-data-dir='))) {
  try {
    app.setPath('userData', path.join(app.getPath('appData'), '许愿台-dev'))
  } catch (e) {
    // 设不了就退回老行为（与打包版共用），顶多回到「两个不能同时开」，不会崩
    console.warn('[boot] 开发版独立档案目录设置失败，仍与打包版共用：', e?.message || e)
  }
}

// 同一个数据根只开一个实例：两个实例会各拉一份本地服务（抢端口）、各写一遍 config.json。
if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => { if (app.isReady()) showMainWindow() })
}

/* ── 崩溃兜底 ──────────────────────────────────────────────────────────────
 * 打包成 exe 之后没有控制台，主进程里一个没接住的异常 = 用户那边「点了没反应」
 * 或整个窗口消失，而且**什么线索都不剩**。用户只能来问「打不开了」。
 *
 * 所以这里做两件事：
 *   1. 把异常写进 <数据根>/crash.log（滚动保留最近 3 份，5 MB 一轮）；
 *   2. 不让它直接退出 —— uncaughtException 之后进程状态未必干净，但
 *      「界面还能动、能导出、能备份」远好于「窗口没了」。
 *
 * 为什么用 appendFileSync 而不是异步：进程可能马上就要死了，异步写可能写不完。
 */
function crashLogFile() {
  return path.join(store.homeRoot(), 'crash.log')
}

function writeCrash(kind, err) {
  if (storageOperations.blocked) return
  try {
    const file = crashLogFile()
    fsSyncMkdirSync(path.dirname(file), { recursive: true })
    // 超过 5 MB 就转一份：crash.log → .1 → .2，最老的丢掉。
    //
    // 2026-12-06 审计：这里原来只 rename 成 .1 一份，和上面注释写的「最近 3 份」
    // 对不上。只留一份的话，用户连着崩两次、第二次的日志又满了，第一次的现场
    // 就被覆盖掉了 —— 而「连着崩」恰恰是最需要看第一次的时候。
    try {
      if (fsSyncStatSync(file).size > 5 * 1024 * 1024) {
        try { fsSyncUnlinkSync(`${file}.2`) } catch { /* 还没有 .2 */ }
        try { fsSyncRenameSync(`${file}.1`, `${file}.2`) } catch { /* 还没有 .1 */ }
        fsSyncRenameSync(file, `${file}.1`)
      }
    } catch { /* 文件还不存在，跳过轮转 */ }
    // 2026-12-19 审计：crash.log 是 README 让用户直接发给作者的，写入前过一遍脱敏
    //（API Key / Bearer / 本机用户名），别把凭据和用户名随日志带出去。
    const rawBody = err && err.stack ? err.stack : String(err)
    const body = (() => { try { return redactAll(rawBody) } catch { return rawBody } })()
    fsSyncAppendFileSync(
      file,
      `\n===== ${new Date().toISOString()} [${kind}] =====\n${body}\n`,
      'utf8',
    )
  } catch {
    // 连崩溃日志都写不进去（磁盘满/权限），那就只能靠控制台了，不能在这里再抛
  }
}

function writeLifecycle(kind, detail = '') {
  if (storageOperations.blocked) return
  try {
    const file = path.join(store.homeRoot(), 'lifecycle.log')
    fsSyncMkdirSync(path.dirname(file), { recursive: true })
    try {
      if (fsSyncExists(file) && fsSyncStatSync(file).size > 2 * 1024 * 1024) {
        try { fsSyncUnlinkSync(`${file}.1`) } catch { /* 还没有 */ }
        fsSyncRenameSync(file, `${file}.1`)
      }
    } catch { /* 轮转失败不影响当前记录 */ }
    const wins = (() => {
      try { return BrowserWindow.getAllWindows().map((w) => ({ id: w.id, title: w.getTitle(), destroyed: w.isDestroyed() })) } catch { return [] }
    })()
    const line = {
      at: new Date().toISOString(), pid: process.pid, ppid: process.ppid,
      kind, detail, windows: wins,
      rss: process.memoryUsage?.().rss,
    }
    fsSyncAppendFileSync(file, `${JSON.stringify(line)}\n`, 'utf8')
  } catch { /* 日志失败不能影响软件 */ }
}

process.on('uncaughtException', (err) => {
  writeLifecycle('uncaughtException', err?.stack || String(err))
  console.error('[main] uncaughtException', err)
  writeCrash('uncaughtException', err)
})

process.on('unhandledRejection', (reason) => {
  writeLifecycle('unhandledRejection', reason?.stack || String(reason))
  console.error('[main] unhandledRejection', reason)
  writeCrash('unhandledRejection', reason)
})

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  try { process.on(sig, () => writeLifecycle('signal', sig)) } catch { /* 某些信号在 Windows 上不可用 */ }
}
process.on('exit', (code) => writeLifecycle('process-exit', `code=${code}`))
app.on('ready', () => writeLifecycle('app-ready'))
app.on('before-quit', () => writeLifecycle('before-quit'))
app.on('will-quit', () => writeLifecycle('will-quit'))
app.on('quit', (_e, exitCode) => writeLifecycle('quit', `exitCode=${exitCode}`))
app.on('window-all-closed', () => writeLifecycle('window-all-closed'))
app.on('second-instance', () => writeLifecycle('second-instance'))
app.on('browser-window-created', (_e, w) => {
  writeLifecycle('window-created', `id=${w.id} title=${w.getTitle()}`)
  w.on('close', () => writeLifecycle('window-close', `id=${w.id} title=${w.getTitle()}`))
  w.on('closed', () => writeLifecycle('window-closed', `id=${w.id}`))
  w.on('render-process-gone', (_ev, details) => writeLifecycle('window-render-gone', `id=${w.id} ${JSON.stringify(details)}`))
})

// 心跳：进程被外部杀掉时，最后一条心跳就是死亡时间；正常 app.quit 则前面会有 quit 日志。
const lifecycleHeartbeat = setInterval(() => writeLifecycle('heartbeat'), 30000)
lifecycleHeartbeat.unref?.()

// 渲染进程崩了（白屏）时，主进程这边能收到；把原因也记下来。
app.on('render-process-gone', (_e, _wc, details) => {
  writeCrash('render-process-gone', JSON.stringify(details))
})
app.on('child-process-gone', (_e, details) => {
  writeCrash('child-process-gone', JSON.stringify(details))
})

app.whenReady().then(async () => {
  // manju://<path> → 数据根下的文件
  //
  // 两种写法：
  //   manju://local/<数据根下的相对路径>   —— 默认位置的项目（老写法，绝大多数请求走这条）
  //   manju://abs/<绝对路径>              —— 项目放在用户自选文件夹里时，资产根本不在
  //                                          数据根下，只能按绝对路径取。允许的范围
  //                                          限于数据根 + 已登记的项目根（见下面 allowed）。
  // 给渲染层的 fetch() 补 CORS 头。
  //
  // 为什么需要：<img src="manju://…"> 和 <audio src="manju://…"> 不受同源限制，
  // 但 fetch() 受。波形条要 decodeAudioData，必须把字节读进来 ——
  // 没有这个头，fetch 直接抛 "Failed to fetch"（2026-12-06 实测）。
  //
  // 2026-12-06 补：原来一律写 `*`，等于**任何**页面（包括本机某个网页、
  // 星图窗口里跑的本地服务页面）都能 fetch 到本地文件。现在只回「本应用自己的页面」：
  //   · file:// 页面发来的 Origin 是字符串 "null"
  //   · 自定义协议页面发来的是 manju://…
  // 别的来源不加这个头 —— 浏览器自己会拒绝跨源读取。
  const withCors = (res, req) => {
    try {
      const origin = String(req?.headers?.get?.('origin') || '')
      if (!origin || origin === 'null' || origin.startsWith('manju://')) {
        const h = new Headers(res.headers)
        h.set('Access-Control-Allow-Origin', origin || 'null')
        h.set('Vary', 'Origin')
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h })
      }
      return res
    } catch {
      return res
    }
  }

  protocol.handle('manju', async (req) => {
    try {
      const u = new URL(req.url)
      const isAbs = u.host === 'abs'
      const rel = decodeURIComponent(u.pathname).replace(/^\/+/, '')
      const root = store.dataRoot()
      let abs
      if (isAbs) {
        // Windows 上 URL 路径是 /C:/xxx，去掉前导斜杠再 normalize 才是真路径
        abs = path.normalize(rel)
      } else {
        abs = path.resolve(root, rel)
      }
      // 允许的根：数据根，加上用户给项目自选的文件夹。
      // 不校验的话，页面里任何一段 JS 都能 manju://abs/C:/Windows/... 把本机文件读出来。
      const allowed = [path.resolve(root)]
      for (const r of store.listProjectRoots()) {
        if (r) allowed.push(path.resolve(r))
      }
      const okDir = allowed.some((d) => abs === d || abs.startsWith(d + path.sep))
      if (!okDir) {
        return new Response('forbidden', { status: 403 })
      }
      // 2026-12-08 审计：词法边界挡不住符号链接 —— 数据根里放一个指向 C:\Windows 的软链，
      // 上面的 startsWith 照样通过。这里对**真实目标**再验一次祖先关系，并且只放行普通文件。
      // 目标不存在（或链断）时不在这里拦：那是「文件不在 → 按名字找回来」的正常路径。
      try {
        const realAbs = await fs.realpath(abs)
        const realRoots = []
        for (const d of allowed) {
          try { realRoots.push(await fs.realpath(d)) } catch { /* 根不在，跳过 */ }
        }
        const okReal = realRoots.some((d) => realAbs === d || realAbs.startsWith(d + path.sep))
        if (!okReal) return new Response('forbidden', { status: 403 })
        const st = await fs.stat(realAbs)
        if (!st.isFile()) return new Response('forbidden', { status: 403 })
      } catch {
        /* 不存在 / 链断：走下面的找回与 404 分支 */
      }
      if (!fsSyncExists(abs)) {
        // 文件不在 → 按文件名在同一个项目里找回来（2026-11-12）。
        //
        // 为什么这里还要兜一层：store.readProject 已经把悬空引用接回了，
        // 但渲染层可能还拿着**上一次渲染时算好的 src**（切版本后 DOM 没重绘），
        // 那个 <img> 指向的还是老路径。协议层兜住之后，这类迟到的请求照样能出图，
        // 而不是 404 + 浏览器裂图标。
        const back = await findMediaNearby(root, abs)
        if (back) return withCors(await net.fetch(pathToFileURL(back).toString()), req)
      }
      return withCors(await net.fetch(pathToFileURL(abs).toString()), req)
    } catch (e) {
      // 不要把异常原文回给页面：这里的异常十有八九是 fs/net 抛的，
      // message 里带着**本机绝对路径**（<项目根>\data\...\xxx.png）。
      // 渲染层拿到的字符串最终会进 DOM / 控制台 / 用户能复制的地方，
      // 等于把「这台机器的目录结构」白送出去。路径只留在主进程日志里。
      console.warn('[manju://] 取文件失败：', req.url, e?.message || e)
      return new Response('internal error', { status: 500 })
    }
  })

  // 把用户自定义风格灌进 styles，出图 prompt / LLM 菜单读到的就是合并后的真实表。
  styles.setCustomStyles(store.loadConfig()?.styles ?? null)
  mgStyles.setCustomStyles(store.loadConfig()?.mgStyles ?? null)
  // 中文画风 → 英文 tag 的译文缓存（用户 m07771）。文件不存在也不报错。
  styleI18n.initStyleI18n(app.getPath('userData'))

  // 可写提示词层要在**任何**预设/人设写操作之前就位：
  // 安装版里内置层 `prompts/` 在 asar 内只读，新建预设 / 改人设 / Agent 记手册
  // 全都靠这一层落到 <userData>/prompts。少这一次注入，那些入口在安装版上必失败。
  promptLoader.setPromptRoots({ userDir: path.join(app.getPath('userData'), 'prompts') })

  // 资料库改动自动增量同步向量索引（只对已建索引且空间匹配的书，未建索引的不偷偷烧 Key）
  import('./core/library-index-sync.js').then((m) => m.initLibraryIndexSync()).catch(() => {})

  // 能力层（core/dsh-lite）：注册 13 个能力包。
  // 用动态 import 而不是顶部静态 import —— dsh-lite 的 bundle 会 import store.js，
  // 静态链一旦成环（store → dsh-lite → store）主进程直接起不来，
  // 和 getAgent() 同一个理由。注册失败不拦启动：能力层坏了软件还得能写小说。
  try {
    const capIndex = await import('./core/dsh-lite/index.js')
    // 五类老插件（userdata/plugins/<类型>/）要出现在同一张能力清单里（方案 §3.3）：
    // 老目录不动，只把清单注入进去。注入了才有「老插件」那一档。
    capIndex.setLegacyLister?.((root) => plugins.listPlugins(root, ''))
    const migrated = capIndex.init(store.dataRoot())
    const diag = capIndex.diagnose(store.dataRoot())
    console.log(
      `[cap] 能力层就绪：${diag.total ?? 0} 个包，` +
        `启用 ${diag.on ?? 0} 个${migrated?.migrated ? '（首次迁移已存快照）' : ''}`,
    )
  } catch (e) {
    console.warn('[cap] 能力层注册失败（软件继续启动）：', e?.message || e)
  }

  // 能力层里有两个能力（子任务 / 换人重跑）需要「真的跑一个 Agent」才动得起来，
  // 执行器在 agent 模块里。放这里接而不是放进 dsh-lite：
  //   · dsh-lite 不许知道 agent 的存在（它要被单独测、单独搬）；
  //   · agent/index.js 静态 import dsh-lite，这里动态 import 它，依赖方向是单向的。
  // 接不上只影响那两个能力，其余 11 个照常，软件照常启动。
  try {
    const agentMod = await import('./core/agent/index.js')
    const wired = agentMod.attachCapRunners?.() ?? {}
    console.log(`[cap] 执行器：子任务 ${wired.subagent ? '已接' : '未接'}，换人重跑 ${wired.ralph ? '已接' : '未接'}`)
  } catch (e) {
    console.warn('[cap] 执行器接线失败（软件继续启动）：', e?.message || e)
  }

  // session 代理要拿窗口引用：把 getWin 绑进 settings 模块（窗口可能被关掉重建，所以绑函数）。
  bindSessionWindow(() => (win && !win.isDestroyed() ? win : null))

  // 代理必须在建窗口之前装：窗口一出来 modelLive.probeModels 就开始打网络了，
  // 那时候再装已经有一批请求直连出去了。
  try {
    const net = store.loadConfig()?.net ?? { mode: 'none', proxy: '', noProxy: '' }
    const applied = await applyNetProxy(net)
    if (!applied.node.ok) console.warn('[manju net] 启动时安装代理失败：', applied.node.error)
  } catch (e) {
    console.warn('[manju net] 启动时安装代理异常（按直连继续）：', e?.message || e)
  }

  createWindow()

  // 顺手把自己那份 billion-context 拉起来（18789）。设置页那个「上下文压缩」标签页要用它；
  // 以前只有点了按钮才 spawn，而 spawn 出来的进程跟着上一次会话一起消失，
  // 于是每次重启都回到「还没连上」——这里启动即自愈。
  // 放到 2 秒后：先让窗口画出来，别跟首屏抢 IO。
  setTimeout(() => {
    storageOperations.run('startup:billion', () => biliEnsureOwn()
      .then((r) => {
        if (r?.ok) console.log(`[billion] ${r.started ? '已拉起' : '已在运行'} ${r.origin}`)
        else console.warn('[billion] 自动拉起失败：', r?.error || '未知')
        // 不管成没成都要推一次：失败时 llm 那边要退回直连，而不是硬往一个死端口发。
        biliSyncCompress(r?.ok ? r.origin : '')
      }))
      .catch((e) => {
        console.warn('[billion] 自动拉起异常：', e?.message || e)
        if (!storageOperations.blocked) biliSyncCompress('')
      })
  }, 2000)

  // 打开软件后先把本地服务全关掉 —— 8G 显存经不起四个服务一起常驻。
  // 放在窗口出来之后再跑，不挡界面；停不掉也不该拦住软件启动。
  setTimeout(() => {
    storageOperations.run('startup:localServices', () => localServices.shutdownOnLaunch())
      .then((r) => {
        if (r.changed?.length) console.log(`[local-services] 启动时已关闭：${r.changed.join('、')}`)
      })
      .catch((e) => console.warn('[local-services] 启动时关闭本地服务失败：', e?.message || e))
  }, 1500)

  // 顺手探一次「服务商现在还认哪些模型」——只打 /models，不花 token。
  // 排在关本地服务之后：探测要打网络，本地通道本来就该是关着的。
  setTimeout(() => {
    // 启动时只探当前在用的文本通道：以前四类 × 所有 provider 串行探，
    // 缓存一过期就要排几十个 HTTP 超时，窗口早出来了可后台还在堵。
    // 其余通道等进设置页 / 手动刷新时再探。
    const cfg = store.loadConfig()
    const active = cfg?.llm?.active
    storageOperations.run('startup:modelProbe', () =>
      modelLive.probeModels(active ? { kind: 'llm', providerId: active } : { kind: 'llm' }))
      .then((r) => {
        const dead = r.switched ?? []
        if (dead.length) {
          console.log(`[model-live] 已下线的模型自动换掉 ${dead.length} 个：${dead.map((s) => `${s.providerId} ${s.from}→${s.to}`).join('、')}`)
        }
        const ok = (r.probed ?? []).filter((x) => x.ok).length
        console.log(`[model-live] 探活完成，${ok} 个通道拿到实时清单`)
      })
      .catch((e) => console.warn('[model-live] 探活失败（不影响使用，继续用内置清单）：', e?.message || e))
  }, 6000)

  // 2026-12-05 自动更新：启动后 8 秒悄悄查一次（不打扰：只有真发现新版才推到「关于」页，
  // 查不到 / 失败一律只写日志）。放在窗口出来之后，别跟首屏抢 IO。
  // 用户仍然要自己点「下载」和「重启安装」—— autoDownload 关着。
  setTimeout(() => {
    storageOperations.run('startup:updater', () => updater.checkOnStartup())
      .catch((e) => {
        // 启动自检失败（没网 / 仓库没发过 release）不该弹任何东西给用户
        console.warn('[updater] 启动时检查更新失败（不影响使用）：', e?.message || e)
      })
  }, 8000)

  app.on('activate', () => showMainWindow())

  // 本机 MCP HTTP 服务：窗口出来之后起，别跟首屏抢 IO。
  // 开关关着时这里什么也不做（mcpSync 自己判 enabled）。
  setTimeout(() => {
    storageOperations.run('startup:mcp', () => mcpSync())
      .then((r) => {
        if (r?.up) console.log(`[mcp-http] ${r.url}${r.port !== mcpPort() ? `（配置端口 ${mcpPort()} 被占，已顺延）` : ''}`)
        else if (r?.reason !== 'disabled') console.warn('[mcp-http] 未启动：', r?.error || r?.reason || '未知')
      })
      .catch((e) => console.warn('[mcp-http] 启动失败（不影响使用）：', e?.message || e))
  }, 1200)

  // 手机连接（2026-12-20）：设置里开着「允许手机连接」就恢复远程网关监听；关着直接跳过。
  setTimeout(() => {
    remoteSync()
      .then((r) => {
        if (r?.running) console.log(`[remote] 手机连接已启动：${r.urls?.[0] || `端口 ${r.port}`}`)
        else if (r?.enabled && r?.lastError) console.warn('[remote] 手机连接没起来：', r.lastError)
      })
      .catch((e) => console.warn('[remote] 启动失败（不影响使用）：', e?.message || e))
  }, 1500)
})

/** 退出时收掉不归 localServices 管的常驻子进程（2026-12-19 审计）。
 *  · ComyFlash 的 python serve 进程：core/comyflash.js 的 shutdownComyflash() 注释写着
 *    「退出工坊时调」，但一直没人调 —— Windows 上父进程退出不会带走它。
 *  · 豆包桌面版多开实例：core/doubao-accounts.js 的 stopAllAccounts() 同理。
 *  都是尽力而为、不等结果；真正的退出由下面的 4 秒定时器兜底。 */
let helpersStopped = false
function stopBackgroundHelpers() {
  if (helpersStopped) return
  helpersStopped = true
  try {
    import('./core/comyflash.js')
      .then((m) => m.shutdownComyflash?.())
      .catch(() => {})
  } catch { /* 模块加载失败不影响退出 */ }
  try { Promise.resolve(doubaoAcct.stopAllAccounts?.()).catch(() => {}) } catch { /* 没有账号/已关 */ }
}

let quitCollected = false
// 星图是我们 spawn 的子进程：主进程直接退出会把它们留成孤儿（下次启动端口被占）。
app.on('before-quit', (e) => {
  appIsQuitting = true
  try { nebula.nebulaStopAll() } catch { /* 已经没了 */ }
  // 本机 MCP 服务是我们自己开的端口：不关就会占着，下次启动要顺延。
  // 状态与停止逻辑都在 core/main-settings.js（拆模块时搬走，2026-12-08）。
  mcpStop()
  // 手机连接网关同样是自己开的端口（2026-12-20），退出时收掉监听。
  remoteStop()
  stopBackgroundHelpers()

  // 2026-12-05 自动更新：quitAndInstall() 靠 app 的 quit 事件去拉起安装器。
  // 下面的 before-quit 一旦 preventDefault + app.exit()，quit 事件根本不会触发，
  // 安装器也就起不来 —— 所以这一条必须原样放行，什么都别拦。
  //
  // 2026-12-06 审计：原来这里直接 return，本地模型服务（ComfyUI / FramePack，
  // 占着几 GB 显存）就跟着软件一起「没人管」了 —— 用户装完更新回来，显存还
  // 被上一轮的进程占着，新版本第一次出图就 OOM。这里补一次「尽力而为」的关停：
  // 不等结果、不拦退出，只是把信号发出去。
  if (updater.isInstalling()) {
    trayController?.destroy()
    try { localServices.stopAll().catch(() => {}) } catch { /* 已经没了 */ }
    return
  }

  // 下载中途用户点关闭：第一次提示，第二次放行（绝不把人困在软件里）。
  if (updater.isBusy() && updater.snapshot().phase === 'downloading' && updater.warnQuitOnce()) {
    appIsQuitting = false
    e.preventDefault()
    updater.setMessage('正在下载更新，请稍候再关闭（再点一次关闭将放弃本次下载）')
    return
  }

  trayController?.destroy()
  // 本地模型服务同理，而且更贵：ComfyUI / FramePack 占着几 GB 显存，退出不关就一直挂着。
  // stopAll 是异步的，所以这里只拦一次：收完再真退，4 秒还没收完就强退。
  if (quitCollected) return
  e.preventDefault()
  quitCollected = true
  const finish = () => { try { app.exit(0) } catch { /* 已经没了 */ } }
  const timer = setTimeout(finish, 4000)
  localServices
    .stopAll()
    .catch((err) => console.warn('[local-services] 退出时关本地服务失败：', err?.message || err))
    .finally(() => { clearTimeout(timer); finish() })
})


app.on('window-all-closed', () => {
  // 有托盘时关闭主窗口只是隐藏，不应因系统的全窗事件把后台 Agent 一起退出。
  if (process.platform !== 'darwin' && !trayController?.available) app.quit()
})

// ==================================================================== 自动更新
//
// 2026-12-08：整块搬到 core/main-updater.js（外部审查报告「拆领域模块」）。
// 这里只保留三件事：把 IPC 交给它注册、启动时查一次、退出拦截问它两个状态。
// 为什么搬：这段原来跨着 app 生命周期与 IPC 注册，读代码要在三处来回跳；
// 它依赖面又最小（只有 before-quit 读一眼），是最适合先拆的一块。


// ==================================================================== IPC

/**
 * 出图 / 出视频 / 配音前自动启停本地模型（2026-12-08 搬到 core/main-local-service.js）。
 *
 * 这里只留一个薄接线：把「进度怎么送到界面」交给它 —— 它不认识 BrowserWindow，
 * 也就不会在窗口销毁后往一个死对象上发事件（以前 win?.webContents.send 正是这个坑）。
 */
const withLocalService = (domain, fn) =>
  runLocalService(domain, fn, (p) => {
    try { win?.webContents.send('progress', p) } catch { /* 窗口没了 */ }
  })

/**
 * channel → 处理函数。手机远程网关（callChannelForRemote）照着这张表调，不走 IPC。
 *
 * 必须声明在第一个顶层 handle(...) 之前：handle 在模块求值阶段就会 channelFns.set(...)，
 * 声明放到下面（原来在 invokeChannel 上方）会触发 TDZ ——
 * ReferenceError: Cannot access 'channelFns' before initialization，
 * 主进程加载中断、所有 IPC 没注册，界面只剩启动页（2026-12-20 用户报障）。
 */
const channelFns = new Map()


/**
 * 哪个 IPC 通道跑完等于「哪个阶段做完了」。
 *
 * 用户 2026-11-15 问「阶段记录失败这种东西不应该是默认的吗」——
 * 是的，就该是默认的：这里一挂，生成链自己记账，不用 Agent 想起来调
 * completeStage，也不用用户在能力清单里手点。任务中心由此才反映真实进度。
 *
 * 只映射「产出物落地」的那几个通道；查询类、配置类一律不记。
 */
const STAGE_OF_CHANNEL = {
  'flow:chapters': 'script',
  'flow:importChapter': 'script',
  'flow:shots': 'shots',
  'flow:extractCharacters': 'characters',
  'flow:charImage': 'characters',
  'flow:charShowcase': 'characters',
  'flow:shotImage': 'images',
  'flow:images': 'images',
  'flow:shotVideo': 'videos',
  'flow:videos': 'videos',
  'flow:shotAudio': 'voice',
  'flow:audios': 'voice',
  'flow:mossChapterAudio': 'voice',
  // 字幕是从**台词**派生的（buildCues 读 shot.line），不是音效/BGM。
  // 原来写 'audios'（label「音效 / BGM」）—— 跑完字幕，任务中心会去勾一个
  // 跟字幕毫无关系的阶段，而且 'voice' 那格永远不动，进度看着像卡住。
  'subtitle:regenChapter': 'voice',
  // 白模预演台出的图/片是「分镜参考」，记在分镜图这一段。
  // 不能新造阶段：task-center 的 STAGES 是 11 个固定 id，auto-record.test.mjs 会验。
  'stage:shot': 'images',
  'stage:encode': 'images',
  // 2026-12-05 用户明确：ffmpeg 直出 mp4 那条路他自己不要了，统一走剪映。
  // 'film:render' / 'edit:renderFilm' 两个通道已连同 handler 一起删掉，这里别再加回来。
  // 2026-12-19 审计：剪映草稿导出就是「剪辑成片」这一步的产物，映射到 edit，
  // 否则任务中心的 edit 阶段没有任何通道会去完成它。
  'jianying:export': 'edit',
  'export:chapter': 'deliver',
}

/**
 * 成功跑完之后，悄悄给任务中心记一笔。
 *
 * 三条硬约束：
 *   1. **绝不抛错** —— 记账失败不能连累生成，生成成功就是成功。
 *   2. 不改返回结构 —— 记账结果不塞进 IPC 返回值，界面行为一个字节都不变。
 *   3. 没有 projectId 就跳过（有些通道第一个参数不是项目 id）。
 */
/**
 * 任务中心里「实际做到哪」的实时进度。
 *
 * 原来任务中心的百分比只看 run 记录：一条 run 都没开过就显示 0%，哪怕项目里
 * 图、视频、配音全齐了 —— 用户看到的进度和手里有的东西对不上，会以为没生效。
 * 这里按项目里真实存在的产物补一列 actual，界面可以并排显示「流水记到哪」
 * 和「东西做到哪」。
 */
handle('flow:taskCenter', async (projectId) => {
  const id = String(projectId || '').trim()
  if (!id) throw new Error('没给项目 id')
  const { taskCenterSummary, sniffStages } = await import('./core/flow/task-center.js')
  const summary = taskCenterSummary(id)
  let actual = []
  try {
    actual = sniffStages(store.readProject(id))
  } catch {
    actual = []
  }
  return { summary, actual }
})

async function noteStageDone(channel, args, data) {
  const stage = STAGE_OF_CHANNEL[channel]
  if (!stage) return
  const projectId = typeof args?.[0] === 'string' ? args[0] : ''
  if (!projectId) return
  // 生成类通道失败时有的返回 {ok:false} 而不是抛错，这里也放过
  if (data && typeof data === 'object' && data.ok === false) return
  try {
    const { autoAdvance } = await import('./core/flow/task-center.js')
    autoAdvance(projectId, stage)
  } catch (e) {
    console.error('[task-center auto record]', e)
  }
}

/** 最近一次发起 Agent 请求的那个窗口。null = 还没人发过，退回主窗口。
 *
 * 小说模式和短剧模式是两个 BrowserWindow，共用同一条 agent:event 通道。
 * 事件只发主窗口的话，小说模式那一屏整轮收不到 —— 界面上就像什么都没发生。
 */
let lastAgentWindow = null

/**
 * 这条 IPC 是不是从「我们自己的页面」发出来的。
 *
 * 2026-12-08 审计（外部审查报告「IPC handler 没有验证调用方」）：
 *   contextIsolation / sandbox / 不暴露 ipcRenderer 只是**门槛**，不是防线 ——
 *   页面里一旦有 XSS（模型返回的 markdown、插件塞进来的 HTML、被改坏的内联脚本），
 *   注入的脚本拿到的就是 preload 暴露那整套 API（读文件、跑命令、改设置）。
 *   所以每个 handler 都先问一句「你是哪个 frame、哪个 URL」。
 *
 * 允许的只有两种：
 *   ① file:// 下我们自己的 renderer/ 页面（开发与打包都走 loadFile）；
 *   ② 主进程自己的窗口（没有 sender 的极少路径，比如启动时的自检）。
 * 其它一律拒掉 —— 包括 data:、http://localhost 托管的第三方页、被 navigate 走的页面。
 *
 * 为什么不用 origin 比较：file:// 的 origin 是 "null"（所有本地页都一样），
 * 比了等于没比。这里比的是**路径前缀**。
 */
/** 渲染层真实目录（POSIX 形式），ipcTrusted 与 will-navigate 共用。 */
const RENDERER_DIR_POSIX = path.join(__dirname, 'renderer').replace(/\\/g, '/')

function ipcTrusted(event) {
  try {
    const url = String(event?.senderFrame?.url || event?.sender?.getURL?.() || '')
    if (!url) return true // 没有 sender：主进程内部调用，放行
    if (!url.startsWith('file://')) return false
    const p = decodeURIComponent(new URL(url).pathname).replace(/\\/g, '/')
    // 打包后是 .../resources/app.asar/renderer/xxx.html，开发时是 E:/.../renderer/xxx.html。
    // 2026-12-19 审计：原来用 includes('/renderer/') 子串匹配 —— 任意路径里带 /renderer/ 的
    // file:// 页面都能过。改成与本进程真实 renderer 目录做前缀比对，且只认 .html。
    const abs = p.replace(/^\//, '')
    return abs.startsWith(`${RENDERER_DIR_POSIX}/`) && /\.html?$/i.test(abs)
  } catch {
    return false
  }
}

// IPC、MCP 共用一个存储屏障；生成中的请求、脱离主对话运行的子任务都必须算在内。
storageOperations.setBackgroundCheck(async () => {
  if (activeAborts.size) return true
  const { getBundle } = await import('./core/dsh-lite/registry.js')
  const stats = getBundle('subagent')?.api?.stats?.()
  return Boolean(stats?.running || stats?.queued)
})

let storageRestartTimer = null
function scheduleStorageRestart(delay = 1000) {
  if (storageRestartTimer) return
  storageRestartTimer = setTimeout(async () => {
    try {
      app.relaunch()
      // 沿用正常退出流程：停止本机 MCP、收集子进程，避免强退把端口/服务遗留。
      app.quit()
    } catch (error) {
      storageRestartTimer = null
      console.error('[storage:restart]', error)
    }
  }, delay)
}

/**
 * 调一个已注册通道，返回和 IPC 一样的信封 { ok, data } / { ok:false, error, code }。
 * 存在理由：手机远程网关要复用界面同一批处理函数，并且同样经过存储屏障、
 * 本地服务自动唤醒、生成链记账与友好报错 —— 这些逻辑只能有一份（原先写在 handle 里）。
 */
async function invokeChannel(channel, fn, args) {
  try {
    const data = await storageOperations.run(channel, async () => {
      const domain = LOCAL_SERVICE_CHANNELS[channel]
      const result = domain
        ? await withLocalService(domain, () => fn(...args))
        : await fn(...args)
      // 连同生成链自动记账一起等待，不能在文件复制期间还有尾部写入。
      // 存储操作本身不属于生成步骤；记账反而会在迁移提交后写回旧路径。
      if (!channel.startsWith('storage:')) await noteStageDone(channel, args, result)
      return result
    })
    return { ok: true, data }
  } catch (err) {
    // 所有 IPC 的错误都从这里出去 —— 统一过一遍，别把服务商的原始 JSON 泼到界面上。
    // 技术细节留在主进程控制台，界面只拿人话。
    console.error(`[${channel}]`, err)
    // code 必须一起带出去：界面要靠它区分「账号没额度了（该暂停等换模型）」
    // 和「这一条就是失败了（记进失败清单）」—— 只看人话文案会认错。
    return { ok: false, error: friendly(err), code: err?.code || '' }
  }
}

/**
 * 手机远程网关用的调用入口：按 channel 查注册表，再走 invokeChannel。
 * 不经过 ipcMain / ipcTrusted（手机不是渲染进程）；鉴权与白名单在 core/remote/server.js 已把过。
 * ipcCtx 仍按第一个参数（项目 id）设上下文 —— 批量任务的取消/归属逻辑靠它。
 */
async function callChannelForRemote(channel, args = []) {
  const ch = String(channel || '')
  const fn = channelFns.get(ch)
  if (!fn) return { ok: false, error: '这个接口不存在' }
  return ipcCtx.run(String(args?.[0] ?? ''), () => invokeChannel(ch, fn, args))
}

/** 统一包装：把异常转成 {ok:false,error}，避免渲染进程拿到 Electron 的模糊错误。 */
function handle(channel, fn) {
  channelFns.set(channel, fn)
  ipcMain.handle(channel, async (_e, ...args) => ipcCtx.run(String(args[0] ?? ''), async () => {
    // 来源校验放在最前面：不可信来源连参数都不该被看到（早退，不做任何副作用）。
    if (!ipcTrusted(_e)) {
      console.warn(`[ipc] 拒掉不可信来源的调用：${channel} ← ${_e?.senderFrame?.url || '?'}`)
      return { ok: false, error: '这个调用不是从软件界面发起的，已拒绝' }
    }
    // 记住这次调用来自哪个窗口：Agent 的过程事件要发回「发起它的那一屏」。
    if (channel.startsWith('flow:agent')) {
      try {
        lastAgentWindow = BrowserWindow.fromWebContents(_e.sender)
      } catch {
        /* 拿不到就退回主窗口 */
      }
    }
    return invokeChannel(channel, fn, args)
  }))
}

// 自动更新的四个 IPC（status/check/download/install）在 core/main-updater.js 里定义，
// 由它把 handle 传进去注册 —— 这样来源校验与异常包装仍然只走这一条路。
updater.install({ handle })

// ------------------------------------------------------------ 配置
/**
 * 生图通道存着一个已经不该出现在清单里的模型（典型：视频模型混进来了）——
 * 回退到该通道清单里的第一个。
 *
 * 只在**确实拿得到清单**时动手：拿不到清单（目录被删/盘没挂）就原样返回，
 * 绝不把配置改空。合法值一律不碰。
 */
function sanitizeImageModels(cfg, persist = true) {
  try {
    const provs = cfg?.image?.providers
    if (!provs || typeof provs !== 'object') return cfg
    let changed = false
    for (const [pid, p] of Object.entries(provs)) {
      if (!p || p.kind !== 'comfyui') continue
      const r = models.resolveImageModel(p, cfg?.modelLive?.[`image:${pid}`]?.ids)
      if (!r.changed) continue
      p.model = r.model
      changed = true
    }
    if (changed) {
      // 读通道（config:get）只纠正返回值，不落盘 —— 打开设置页不该顺手改配置。
      if (!persist) return cfg
      store.patchConfig({ image: { providers: provs } })
      return store.loadConfig()
    }
    return cfg
  } catch {
    return cfg
  }
}
/**
 * 配置里哪些键**允许**从界面整块 patch 进来。
 *
 * 2026-12-08 审计（外部审查报告「配置 patch 可写范围过宽」）：
 *   以前是「什么对象都 deepMerge 进去」。页面一旦被注入脚本，改 `ffmpeg.path`
 *   或 `localServices.*.exe` 就等于让下次「测试/调用」去执行任意程序；
 *   改 `localServices.*.port` 能把请求导到本机别的服务。
 *   这里按顶层键白名单放行 —— 界面真正会写的就这些。
 * 新增配置区块时**必须**在这张表里补一行，否则那个开关会「点了没反应」。
 */
const CONFIG_PATCH_BLOCKS = new Set([
  'llm', 'writing', 'refCaps', 'image', 'video', 'tts', 'enhance', 'edit',
  // asr：语音输入的云端转写通道 + 转写后自动发送（2026-12-25 加；不加这一项设置页保存会被拒）
  'asr', 'transcribe', 'ffmpeg', 'concat', 'mcp', 'agent', 'modelTraits', 'modelLive',
  'modelLiveNotes', 'ui', 'dev', 'net', 'personal', 'styles', 'comfyflash',
  'customServices', 'extraModels', 'retrieval', 'mgStyles', 'compress', 'magpie',
])

/** patch 里有没有「不该让界面改」的键。返回第一个越界的键名，全合法返回空串。 */
function firstForbiddenPatchKey(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return '(整体)'
  for (const k of Object.keys(patch)) {
    if (!CONFIG_PATCH_BLOCKS.has(k)) return k
  }
  return ''
}

/**
 * 高危块的字段级限制（2026-12-08 审计后补的第二道：顶层白名单不够）。
 *
 * `ffmpeg` 与 `localServices` 是「界面改了就决定下一次执行谁/连去哪」的块，
 * 光在顶层放行，里面的字段照样可以被任意写 —— 注入脚本给 `localServices.*.exe`
 * 塞一个绝对路径，下一次「测试」就会执行它。这里对**这两个块**再做字段白名单 +
 * 值校验：
 *   · 字段只认列出的；多出来的字段直接拒（不静默丢，避免「开关点了没反应」）
 *   · 路径必须是绝对路径且**真实存在**（界面用文件选择器选的就是存在的）
 *   · 端口必须是 1-65535 的整数
 *   · host 只许本机（127.0.0.1 / localhost / 本机局域网 IP）—— 本服务是本地用
 *
 * @returns {string} 报错信息；合法返回空串
 */
function checkHighRiskPatchFields(patch) {
  if (!patch || typeof patch !== 'object') return ''
  const isAbs = (p) => /^([A-Za-z]:[\\/]|\\\\|\/)/.test(String(p))
  if (patch.ffmpeg) {
    const f = patch.ffmpeg
    if (f && typeof f === 'object' && !Array.isArray(f)) {
      const allowed = new Set(['path', 'enabled', 'args'])
      for (const k of Object.keys(f)) if (!allowed.has(k)) return `ffmpeg 里没有这个字段，改不了：${k}`
      if (f.path !== undefined && (!isAbs(f.path) || !fsSyncExists(f.path))) return `ffmpeg 路径不存在或不是绝对路径：${f.path}`
      if (f.args !== undefined && !(Array.isArray(f.args) && f.args.every((x) => typeof x === 'string'))) return 'ffmpeg.args 必须是字符串数组'
      if (f.enabled !== undefined && typeof f.enabled !== 'boolean') return 'ffmpeg.enabled 必须是布尔值'
    }
  }
  const svcs = patch.localServices
  if (svcs && typeof svcs === 'object' && !Array.isArray(svcs)) {
    const allowed = new Set(['port', 'host', 'enabled', 'exe', 'args', 'cwd'])
    for (const name of Object.keys(svcs)) {
      const s = svcs[name]
      if (!s || typeof s !== 'object') return `localServices.${name} 必须是对象`
      for (const k of Object.keys(s)) if (!allowed.has(k)) return `localServices.${name} 里没有这个字段，改不了：${k}`
      if (s.exe !== undefined && (!isAbs(s.exe) || !fsSyncExists(s.exe))) return `localServices.${name}.exe 不存在或不是绝对路径：${s.exe}`
      if (s.port !== undefined && !(Number.isInteger(s.port) && s.port >= 1 && s.port <= 65535)) return `localServices.${name}.port 必须是 1-65535：${s.port}`
      if (s.host !== undefined && !isLocalHost(s.host)) return `localServices.${name}.host 只允许本机地址：${s.host}`
      if (s.enabled !== undefined && typeof s.enabled !== 'boolean') return `localServices.${name}.enabled 必须是布尔值`
    }
  }
  // 2026-12-19 审计：customServices[].cmd 会被 spawn(cmd,{shell:true}) 直接执行（core/local-services.js:217），
  // 和 ffmpeg/localServices 是同一类「决定下次执行谁」的高危字段，不能从 config:patch 整块塞进来。
  // 加/改自定义服务走 localServices:addCustom / localServices:setCmd 这两个显式入口。
  if (patch.customServices !== undefined) {
    return 'customServices 不能通过 config:patch 整块写入：请用「添加本地服务」或 localServices:setCmd 入口'
  }
  return ''
}

/** 是不是本机地址：localhost / 127.0.0.0/8 / ::1 / 私网段（10/8、172.16/12、192.168/16）。
 *  2026-12-19 审计：原实现除了 169.254.* 以外一律 return true —— 8.8.8.8、evil.com、
 *  0.0.0.0 全被当成「本机地址」，校验形同虚设。 */
function isLocalHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!h) return true
  if (h === 'localhost' || h === '::1') return true
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (!m) return false
  if (m.slice(1).some((x) => Number(x) > 255)) return false
  const a = Number(m[1])
  const b = Number(m[2])
  if (a === 127 || a === 10) return true
  if (a === 192 && b === 168) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  return false
}

handle('config:get', async () => sanitizeImageModels(store.loadConfig(), false))
handle('config:patch', async (patch) => {
  // 越界键直接拒，不做「悄悄丢掉再存其余」—— 那样用户会以为开关生效了。
  const bad = firstForbiddenPatchKey(patch)
  if (bad) throw new Error(`配置里没有这一块，改不了：${bad}`)
  // 第二道：ffmpeg / localServices 这两块里面的字段也要过闸（见 checkHighRiskPatchFields）。
  const risk = checkHighRiskPatchFields(patch)
  if (risk) throw new Error(risk)
  store.patchConfig(patch)
  const cfg = sanitizeImageModels(store.loadConfig())
  // 外观模式变了就顺手把窗口按钮条的颜色换掉（不改的话标题栏会跟界面脱节）。
  const mode = cfg?.ui?.themeMode
  if (mode) syncTitleBar(mode === 'dark' || (mode === 'system' && nativeTheme.shouldUseDarkColors))
  // MCP 开关 / 端口变了就真的启停服务 —— 以前这里只写配置，界面那个开关是装饰品。
  if (patch && typeof patch === 'object' && 'mcp' in patch) {
    mcpSync().catch((e) => console.warn('[mcp-http] 同步失败：', e?.message || e))
  }
  // 2026-12-06 审计：ffmpeg 路径换了要清缓存，否则点「测试」测的还是上一条，
  // 用户会以为「填了没用」。
  if (patch && typeof patch === 'object' && 'ffmpeg' in patch) assemble.resetFfmpegCache()
  return cfg
})

/**
 * 渲染层已经算出「现在到底是深还是浅」，让主进程把窗口按钮条跟上。
 *
 * 为什么不让主进程自己推：themeMode=system 时真正的深浅只有渲染层知道
 * （它跑 applyAppearanceFromConfig 才算完），主进程靠 nativeTheme 推会和界面不一致。
 */
// ------------------------------------------------------------ 专家包（WorkBuddy 格式，2026-12-19）
// 装在 <数据根>/experts/<包名>/；两个模式互不相通（mode 决定归属）。选哪个用哪个，不选不用。
const expertMode = (mode) => (String(mode || '').toLowerCase() === 'novel' ? 'novel' : 'drama')
handle('expert:list', async (mode) => experts.expertsView(expertMode(mode)))
handle('expert:setActive', async (mode, id) => experts.setActiveExpert(expertMode(mode), String(id || '')))
handle('expert:remove', async (id) => experts.removeExpert(id))
handle('expert:setMode', async (id, mode) => experts.setExpertMode(id, expertMode(mode)))
handle('expert:installZip', async (mode) => {
  const m = expertMode(mode)
  const r = await dialog.showOpenDialog(win, {
    title: '选一个专家包 zip（WorkBuddy 专家包）',
    properties: ['openFile'],
    filters: [{ name: '专家包 ZIP', extensions: ['zip'] }],
  })
  if (r.canceled || !r.filePaths.length) return { canceled: true }
  const file = r.filePaths[0]
  const st = await fs.stat(file)
  if (st.size > 30 * 1024 * 1024) throw new Error('zip 太大了（超过 30MB）')
  const installed = experts.installFromZip(await fs.readFile(file), { mode: m })
  return { canceled: false, installed }
})
handle('expert:installDir', async (mode) => {
  const m = expertMode(mode)
  const r = await dialog.showOpenDialog(win, {
    title: '选一个专家包文件夹（里面应有 .codebuddy-plugin/plugin.json）',
    properties: ['openDirectory'],
  })
  if (r.canceled || !r.filePaths.length) return { canceled: true }
  const installed = experts.installFromDir(r.filePaths[0], { mode: m })
  return { canceled: false, installed }
})

handle('expert:team', async (projectId) => {
  const runs = await import('./core/experts/runs.js')
  return runs.teamStatus(String(projectId || ''))
})
handle('expert:member', async (projectId, memberId) => {
  const runs = await import('./core/experts/runs.js')
  return runs.memberDetail(String(projectId || ''), String(memberId || ''))
})
// 暂停专家团成员的任务（2026-12-23）：传 member id 就停这位成员，
// 传 run id 就停这一条，不传就停这个项目所有在跑的派活。
// 同时 abortRunning 掐掉成员正在调的出图/出片/联网等长任务，不然工具收尾要等很久。
handle('expert:abort', async (projectId, target = '') => {
  const pid = String(projectId || '')
  const runs = await import('./core/experts/runs.js')
  const r = runs.abortRun(pid, target ? { member: String(target) } : {})
  if (r.stopped) {
    try { abortRunning(pid) } catch { /* 没有在跑的生成任务 */ }
  }
  return { ok: true, ...r }
})

handle('ui:titlebar', async (dark) => {
  syncTitleBar(Boolean(dark))
  return { ok: true, dark: Boolean(dark) }
})

/**
 * 自定义供应商（设置里每个通道标题右边那个「+ 添加供应商」）。
 *   provider:specs       界面对照表：五个通道各能选哪些协议
 *   provider:add         写进对应通道的 providers，立刻出现在下拉里
 *   provider:remove      只允许删 custom- 前缀的（内置通道删了就是自断手脚）
 *   provider:draftModels 弹窗里「自动获取模型」：只是试拉一次，不落盘
 */
handle('provider:specs', async () => customProviders.specs())
handle('provider:add', async (payload) => customProviders.addProvider(payload))
handle('provider:remove', async (channel, id) => customProviders.removeProvider(channel, id))
handle('provider:draftModels', async (kind, opts = {}) => {
  // 用假 id 试拉：fetchModels 只在这一步用到 providerId 做分支判断，
  // 走不通就按「这家没有清单」回，弹窗里还能手填。
  try {
    const res = await models.fetchModels(kind, 'custom-draft', opts.apiKey || '', opts.baseUrl || '')
    return res
  } catch (e) {
    return { ok: false, reason: e.message }
  }
})

/**
 * 主界面布局：三栏宽度 + 窗口位置大小。
 *
 * 只存不还原 —— 「保存」按钮按下去时才写一次，
 * 免得用户随手拖一下就把不想要的比例记死了。
 */
handle('ui:get', async () => store.loadConfig()?.ui ?? null)
handle('ui:save', async (patch) => {
  const src = patch && typeof patch === 'object' ? patch : {}
  // null / '' / undefined 一律算「没传」，不能落成 0：Number(null)===0 且 isFinite(0) 为 true，
  // 之前保存界面时 wb 拿不到就把 window 写成 null，结果 x/y 被存成 0，窗口下次开在屏幕左上角。
  const num = (v, fallback = null) => (v === null || v === undefined || v === '' ? fallback : Number.isFinite(Number(v)) ? Math.round(Number(v)) : fallback)
  // 只写本次真的传过来的键：两个模式共用一个 config.json，
  // 小说模式保存时如果也把 railWidth 写成 null，短剧那边的栏宽就一起没了。
  const next = {}
  if ('railWidth' in src) next.railWidth = num(src.railWidth)
  if ('chatWidth' in src) next.chatWidth = num(src.chatWidth)
  if ('cardsWidth' in src) next.cardsWidth = num(src.cardsWidth)
  if ('novelNavWidth' in src) next.novelNavWidth = num(src.novelNavWidth)
  if ('novelAgentWidth' in src) next.novelAgentWidth = num(src.novelAgentWidth)
  // 小说模式右栏收着还是展开着（与短剧的 agentCollapsed 是两个模式各记各的）
  if ('novelAgentCollapsed' in src) next.novelAgentCollapsed = Boolean(src.novelAgentCollapsed)
  // Agent 区收着还是展开着：存下来，下次打开原样还原
  if ('agentCollapsed' in src) next.agentCollapsed = Boolean(src.agentCollapsed)
  if ('window' in src) {
    const w = src.window && typeof src.window === 'object' ? src.window : {}
    const winNext = {
      x: num(w.x),
      y: num(w.y),
      width: num(w.width),
      height: num(w.height),
      maximized: Boolean(w.maximized),
    }
    // 尺寸不可信就整块丢掉，别留一个半残的矩形把窗口钉在 (0,0)。
    // x/y 只有在宽高都成立时才有意义 —— 单存坐标等于下次开窗没尺寸还硬定位。
    if (winNext.width === null || winNext.height === null) {
      // 不写 window：保留上一次真正有效的矩形
    } else {
      if (winNext.x === null || winNext.y === null) { delete winNext.x; delete winNext.y }
      next.window = winNext
    }
  }
  await store.patchConfig({ ui: next })
  return next
})
/** 让渲染层拿到「当前真实窗口矩形」—— 界面自己拿不到 x/y，只能问主进程。 */
handle('ui:windowBounds', async () => {
  if (!win || win.isDestroyed()) return null
  const b = win.getNormalBounds ? win.getNormalBounds() : win.getBounds()
  return { ...b, maximized: win.isMaximized() }
})
/** 恢复默认配置：把 config.json 整个重置成出厂值。API key 会一起清掉，所以前端要先确认。 */
handle('config:reset', async () => {
  const fresh = store.loadConfig()
  // 保留用户的数据根路径，其余全部回默认
  const defaults = store.resetConfig()
  return { ok: true, config: defaults, dataRoot: store.dataRoot() }
})
handle('config:paths', async () => ({
  ...getStoragePathInfo(),
  // 版本号给设置页的「关于」用。app.getVersion() 在开发态读 package.json，
  // 打包后读 app 的版本，两种都对。
  version: app.getVersion(),
  // 2026-12-05：config.json 读坏时 core/store.js 会记下现场（原文件不动），
  // 这里带给「关于」页，用户才知道 API key 为什么突然全没了、原始文件在哪。
  // 没读坏过就是 null，渲染层不显示任何提示。
  configLoadError: store.lastConfigLoadError(),
}))

handle('storage:pickDirectory', async (payload = {}) => {
  const result = await dialog.showOpenDialog(win, {
    title: payload.title || '选择文件夹',
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: payload.defaultPath || undefined,
  })
  return { canceled: result.canceled, dir: result.filePaths?.[0] || '' }
})

handle('storage:pickConfigFile', async (payload = {}) => {
  const result = await dialog.showSaveDialog(win, {
    title: payload.title || '选择配置文件位置',
    defaultPath: payload.defaultPath || undefined,
    filters: [{ name: 'JSON 配置文件', extensions: ['json'] }],
  })
  return { canceled: result.canceled, path: result.filePath || '' }
})

handle('storage:migrate', async (kind, target) => {
  const result = await storageOperations.exclusive(
    () => migrateStoragePath(kind, target),
    { restartOnChange: true },
  )
  // 主进程负责重启，不依赖渲染窗口仍然存活；新业务在重启前保持冻结。
  if (result.changed) scheduleStorageRestart()
  return result
})
handle('storage:setBackupDir', async (target) => setBackupDirectory(target))
handle('storage:backup', async (backupDir = '') =>
  storageOperations.exclusive(() => createManualBackup(backupDir)))
handle('storage:restart', async () => {
  if (!storageOperations.pendingRestart) throw new Error('尚未完成路径迁移，无需重启')
  scheduleStorageRestart(80)
  return { scheduled: true }
})

// ------------------------------------------------------------ 双模式与本地账号
/**
 * 模式表给渲染层。
 *
 * 为什么要走 IPC 而不是在渲染层写死一份：模式的 tab 列表、skill 目录、runner
 * 这些**主进程也要用**（Agent 选人设、skill 列表、建项目时写 mode）。两边各写
 * 一份必然漂移 —— 上次就是「TABS 常量在两处不一致」。所以真源在
 * core/modes.js，渲染层问一次缓存住。
 */
handle('modes:list', async () => ({ modes: modes.listModes(), defaultMode: modes.DEFAULT_MODE }))

/** 当前模式（记在配置里，重启还是上次那个）。 */
handle('modes:current', async () => modes.normalizeMode(store.loadConfig()?.ui?.lastMode))
handle('modes:setCurrent', async (id) => {
  const m = modes.normalizeMode(id)
  await store.patchConfig({ ui: { lastMode: m } })
  return m
})

/**
 * 本地账号（笔名）。
 *
 * 这一整套都是**本机文件**，不发任何网络请求 —— 见 core/local-account.js
 * 文件头那段：为什么不做真登录。
 */
handle('account:summary', async () => localAccount.accountSummary(store.dataRoot()))
handle('account:list', async () => localAccount.listAccounts(store.dataRoot()))
handle('account:create', async (penName) => {
  const a = localAccount.createAccount(store.dataRoot(), penName)
  return { account: a, summary: localAccount.accountSummary(store.dataRoot()) }
})
handle('account:switch', async (id) => {
  const a = localAccount.switchAccount(store.dataRoot(), id)
  return { account: a, summary: localAccount.accountSummary(store.dataRoot()) }
})
handle('account:rename', async (id, penName) => {
  const a = localAccount.renameAccount(store.dataRoot(), id, penName)
  return { account: a, summary: localAccount.accountSummary(store.dataRoot()) }
})
handle('account:remove', async (id) => localAccount.removeAccount(store.dataRoot(), id))

// ------------------------------------------------------------ 账号（真注册/登录）
// 跟上面那组「本机笔名」不是一回事：那组只是本地身份标签，这组要连账号服务。
// 两套并存是有意的 —— 不注册也能用软件，注册了才有多机同步、找回密码这些。
handle('auth:ping', async () => auth.ping())
handle('auth:stored', async () => auth.storedSession())
handle('auth:baseUrl', async () => auth.getBaseUrl())
handle('auth:setBaseUrl', async (url) => auth.setBaseUrl(url))
handle('auth:code', async (opts) => auth.sendCode(opts || {}))
handle('auth:signup', async (opts) => auth.signup(opts || {}))
handle('auth:login', async (opts) => auth.login(opts || {}))
handle('auth:verify', async () => auth.verify())
handle('auth:refresh', async () => auth.refresh())
handle('auth:logout', async () => auth.logout())
handle('auth:reset', async (opts) => auth.resetPassword(opts || {}))
handle('auth:renamePen', async (pen) => auth.renamePen(pen))

// ------------------------------------------------------------ 连通性测试
handle('llm:list', async () => {
  const list = llm.listLlmStatus()
  // 把**实测过**的思考判定并进去。界面优先显示实测结果，
  // 没测过的模型才退回按名字猜 —— 按名字猜已经被证伪两次，只能当兜底。
  const traits = store.loadConfig().modelTraits || {}
  for (const p of list) {
    const t = {}
    for (const m of p.models || []) {
      const hit = traits[`${p.id}|${m}`]
      if (hit?.verdict) t[m] = { verdict: hit.verdict, evidence: hit.evidence || '', at: hit.at || '' }
    }
    p.traits = t
    const measuredThinking = Object.entries(t).filter(([, v]) => v.verdict === 'thinking').map(([m]) => m)
    p.thinkingModels = [...new Set([...(p.thinkingModels || []), ...measuredThinking])]
    if (t[p.model]) p.thinking = t[p.model].verdict === 'thinking'
  }
  return list
})
handle('llm:resolve', async () => store.resolveLlm())
handle('test:llm', async () => llm.testLlm())
handle('test:image', async (providerId) => image.testImageProvider(providerId))
/** 本地 ComfyUI 一键启停：状态 / 启动 / 轮询 / 停止。 */
handle('comfy:status', async () => comfy.getComfyStatus())
handle('comfy:cached', async () => comfy.comfyStatusCached())
handle('comfy:start', async (launchPath) => comfy.startComfyUI(launchPath))
handle('comfy:wait', async (timeoutMs) => comfy.waitOnline(timeoutMs))
handle('comfy:stop', async () => comfy.stopComfyUI())
/** 本地 Ollama 一键启停：状态 / 启动 / 轮询 / 停止。 */
handle('ollama:status', async () => ollama.getOllamaStatus())
handle('ollama:cached', async () => ollama.ollamaStatusCached())
handle('ollama:start', async () => ollama.startOllama())
handle('ollama:wait', async (timeoutMs) => ollama.waitOllamaOnline(timeoutMs))
handle('ollama:stop', async () => ollama.stopOllama())
/** 本地 FramePack 长镜头通道：状态 / 启动 / 等待 / 停止 */
handle('framepack:status', async () => framepack.getFramepackStatus())
handle('framepack:start', async () => framepack.startFramepack())
handle('framepack:wait', async (timeoutMs) => framepack.waitFramepackOnline(timeoutMs))
handle('framepack:stop', async () => framepack.stopFramepack())
/** 本地 GPT-SoVITS 音色克隆通道：状态 / 启动 / 等待 / 停止 / 音色列表 */
handle('gsv:status', async () => gsv.getGsvStatus())
handle('gsv:start', async () => gsv.startGsv())
handle('gsv:wait', async (timeoutMs) => gsv.waitGsvOnline(timeoutMs))
handle('gsv:stop', async () => gsv.stopGsv())
handle('gsv:voices', async () => gsv.listGsvVoices())
handle('gsv:allVoices', async () => {
  // 连 refDir 一起回：界面要提示「把音频放进哪」，而那个目录是用户可改的
  return { voices: gsv.listAllVoices(), refDir: gsv.getRefDir() }
})
handle('gsv:saveVoiceMeta', async (id, patch) => gsv.saveVoiceMeta(id, patch ?? {}))
/** 免费额度：所有供应商的剩余额度 / 可否白嫖。 */
handle('quota:list', async () => {
  // 先真探一次本地服务，否则面板上永远显示上一次的缓存状态
  await Promise.allSettled([
    comfy.getComfyStatus(),
    ollama.getOllamaStatus(),
    framepack.probeFramepack(),
    gsv.probeGsv(),
  ])
  return quota.listQuotas()
})
handle('quota:one', async (id) => quota.quotaOf(id))
/** 模型定位分类：文本 / 生图 / 视频 / 语音，各自的供应商清单。 */
handle('accounts:list', async () => accountChannels.listAccountChannels())
handle('accounts:quota', async (id) => accountChannels.accountQuota(id))
handle('accounts:models', async (id) => accountChannels.accountModels(id))
handle('accounts:chat', async (opts) => accountChannels.accountChat(opts ?? {}))
handle('accounts:accountsOf', async (id) => accountChannels.accountsOf(id))
handle('accounts:clearCooldown', async (ref) => accountChannels.clearCooldown(ref))
handle('accounts:clearChannel', async (id) => accountChannels.clearChannelCooldowns(id))
handle('accounts:meta', async () => accountChannels.channelMeta())
// 出图账号：列出每个号的余额/冷却，并支持手选「就用这个号」（2026-11-12）
handle('accounts:imageList', async (id) => accountChannels.imageAccountsOf(id || 'loomy'))
handle('accounts:pin', async (id, ref) => accountChannels.pinAccount(id || 'loomy', ref || ''))
handle('accounts:pinned', async (id) => accountChannels.pinnedAccount(id || 'loomy'))
// 后台刷余额缓存：界面打开设置页 / 跑任务前调一下，排序才有数据可用
handle('accounts:refreshBalances', async (id) => accountChannels.refreshBalances(id || ''))
handle('accounts:balances', async (id) => accountChannels.balanceSnapshot(id || ''))
handle('accounts:deleteCredential', async (ref) => accountChannels.deleteCredential(ref))
/** WorkBuddy 两版：账号列表 / 登录 / 增删。协议在 core/workbuddy.js。 */
handle('wb:accounts', async () => wb.listAccounts())
handle('wb:beginLogin', async (region) => wb.beginLogin(region))
handle('wb:pollLogin', async (region, state) => wb.pollLogin(region, state))
handle('wb:forgetLogin', async (state) => wb.forgetLogin(state))
handle('wb:saveAccount', async (rec) => wb.saveAccount(rec ?? {}))
handle('wb:deleteAccount', async (ref) => wb.deleteAccount(ref))
handle('wb:importAccount', async (region, uid) => wb.importAccount(region, uid))
handle('wb:models', async () => wb.WB_MODELS)
// 2026-12-06 审计：wb:visionModels 从来没被 preload 暴露过（渲染层拿不到），
// 删掉；真要「只看能看图的模型」，前端从 wb:models 的 img 字段自己筛就行。

// ---- 豆包桌面版多账号（每账号独立 user-data-dir + CDP 端口，额度用完自动换号）
handle('doubao:accounts', async () => doubaoAcct.accountsView())
handle('doubao:add', async (rec) => doubaoAcct.addAccount(rec ?? {}))
handle('doubao:remove', async (id, opts) => doubaoAcct.removeAccount(id, opts ?? {}))
handle('doubao:login', async (id) => doubaoAcct.startAccount(id))
handle('doubao:start', async (id) => doubaoAcct.startAccount(id))
handle('doubao:stop', async (id) => doubaoAcct.stopAccount(id))
handle('doubao:quota', async (id) => doubaoAcct.refreshStatus(id))
handle('doubao:models', async () => ({ seeddream: doubaoAcct.SEEDREAM_MODELS, seedance: doubaoAcct.SEEDANCE_MODELS }))

// ---- 豆包「主窗口」：一个客户端窗口装全部账号，换号 = 换 sid，不关窗
handle('doubao:host', async () => doubaoHost.hostOverview())
handle('doubao:hostSwitch', async (uid) => doubaoHost.switchByUid(uid))
handle('doubao:hostNext', async (tried) => doubaoHost.switchNext(tried ?? []))
handle('doubao:hostRemember', async () => doubaoHost.rememberCurrent(doubaoHost.lastPort()))

// ---- 可灵 Kling 多账号（每账号独立 KLING_HOME；每号每天 1 次免费，用掉就换下一个号）
handle('kling:accounts', async (opts) => klingAcct.accountsView(opts ?? {}))
handle('kling:add', async (rec) => klingAcct.addAccount(rec ?? {}))
handle('kling:import', async (rec) => klingAcct.importDefaultLogin(rec ?? {}))
handle('kling:remove', async (id) => klingAcct.removeAccount(id))
handle('kling:login', async (id) => klingAcct.loginAccount(id))
handle('kling:loginUrl', async (id) => ({ url: klingAcct.loginUrl(id) }))
handle('kling:cancelLogin', async (id) => klingAcct.cancelLogin(id))
handle('kling:logout', async (id) => klingAcct.logoutAccount(id))
handle('kling:refresh', async (id) => klingAcct.refreshStatus(id))
handle('kling:update', async (id, patch) => klingAcct.updateAccount(id, patch ?? {}))
handle('kling:status', async () => klingAcct.channelStatus())
handle('kling:models', async () => ({ image: klingAcct.KLING_IMAGE_MODELS, video: klingAcct.KLING_VIDEO_MODELS }))

// ---- 即梦 Dreamina 多账号（账号库 userdata/dreamina-accounts.json；每号每天 1 次免费，用掉就换下一个号）
handle('dreamina:accounts', async () => dreaminaAcct.accountsView())
handle('dreamina:add', async (rec) => dreaminaAcct.addAccount(rec ?? {}))
handle('dreamina:register', async (rec) => dreaminaAcct.registerOne(rec ?? {}))
handle('dreamina:remove', async (id) => dreaminaAcct.removeAccount(id))
handle('dreamina:refresh', async (id) => dreaminaAcct.refreshStatus(id))
handle('dreamina:update', async (id, patch) => dreaminaAcct.updateAccount(id, patch ?? {}))
handle('dreamina:status', async () => dreaminaAcct.channelStatus())

// ---- Cline（cline.bot，WorkOS 设备码登录）
handle('cline:accounts', async () => cline.listAccounts())
handle('cline:beginLogin', async () => cline.beginLogin())
handle('cline:pollLogin', async (state) => cline.pollLogin(state))
handle('cline:forgetLogin', async (state) => cline.forgetLogin(state))
handle('cline:saveAccount', async (rec) => cline.saveAccount(rec ?? {}))
handle('cline:deleteAccount', async (ref) => cline.deleteAccount(ref))
handle('cline:models', async () => cline.modelsForUi({}))

// ---- TRAE（字节，浏览器 + 本地回调登录）
handle('trae:beginLogin', async () => traeLogin.beginLogin())
handle('trae:pollLogin', async (state) => traeLogin.pollLogin(state))
handle('trae:forgetLogin', async (state) => traeLogin.forgetLogin(state))
handle('trae:deleteAccount', async (ref) => traeLogin.deleteAccount(ref))

// ---- Raccoon（商汤小浣熊，扫码登录）
handle('raccoon:beginLogin', async () => raccoonLogin.beginLogin())
handle('raccoon:pollLogin', async (state) => raccoonLogin.pollLogin(state))
handle('raccoon:forgetLogin', async (state) => raccoonLogin.forgetLogin(state))
handle('raccoon:deleteAccount', async (ref) => raccoonLogin.deleteAccount(ref))
handle('minimax:beginLogin', async () => minimaxLogin.beginLogin())
handle('minimax:pollLogin', async (state) => minimaxLogin.pollLogin(state))
handle('minimax:forgetLogin', async (state) => minimaxLogin.forgetLogin(state))
handle('minimax:deleteAccount', async (ref) => minimaxLogin.deleteAccount(ref))
handle('loomy:beginLogin', async () => loomyLogin.beginLogin())
handle('loomy:pollLogin', async (state) => loomyLogin.pollLogin(state))
handle('loomy:forgetLogin', async (state) => loomyLogin.forgetLogin(state))
handle('loomy:deleteAccount', async (ref) => loomyLogin.deleteAccount(ref))
handle('caps:group', async () => {
  // 先真探一次本地服务：listImageProviders 读的是 comfyui.js 的缓存，
  // 不探的话总览里 ComfyUI 会显示上一次的旧状态（真实在线、卡片上却是「就绪」的旧缓存）。
  await Promise.allSettled([comfy.getComfyStatus(), ollama.getOllamaStatus()])
  const c = store.loadConfig()
  return caps.groupByCapability({
    llm: c.llm,
    image: { ...c.image, providers: Object.fromEntries(image.listImageProviders().map((p) => [p.id, p])) },
    video: { ...c.video, providers: Object.fromEntries(video.listVideoProviders().map((p) => [p.id, p])) },
    tts: { ...c.tts, providers: Object.fromEntries(tts.listTtsProviders().map((p) => [p.id, p])) },
    edit: {
      // 剪辑通道的「选中」是 providerId（不是旧版的 active），这里翻译一下，
      // 让 capabilities.js 里的高亮逻辑能共用同一套
      ...c.edit,
      active: c.edit?.providerId || '',
      providers: Object.fromEntries(editChannels.listEditProviders().map((p) => [p.id, p]),
      ),
    },
  })
})

// ------------------------------------------------------------ 项目
handle('project:list', async () => store.listProjects())
handle('project:create', async (opts) => store.createProject(opts))
handle('project:read', async (id) => store.readProject(id))
handle('project:patch', async (id, patch) => store.patchProject(id, patch))
// 删除 = 挪进回收站（2026-12-06，用户 m32307）。真删只走 trash:purge。
handle('project:delete', async (id) => store.trashProject(id))
handle('trash:list', async () => ({ items: store.listTrash(), size: store.trashSize() }))
handle('trash:restore', async (entry) => store.restoreTrash(entry))
handle('trash:purge', async (entry) => store.purgeTrash(entry))

/**
 * 切某一镜的版本（Backlot 的「渲染版本名」那个下拉）。
 *
 * 只改 `current`，不删任何文件、不动旧版本 —— 这是「挑哪一版进成片」，
 * 不是「删掉不好看的」。旧版本留在 versions 里，随时切回去。
 *
 * 为什么单独开一个入口而不是让界面走 project:patch 整份回写：
 * 整份回写会把界面手上那份**可能已经过期的 shots** 盖回去，
 * 而切版本只该动一个数字。校验也在这里做（版本号必须真存在）。
 */
handle('shot:setVersion', async (id, shotId, kind, n) => {
  const KINDS = ['image', 'video', 'videoHq', 'audio']
  const k = String(kind || '')
  if (!KINDS.includes(k)) throw new Error(`不认识的版本类目：${kind}`)
  const num = Number(n)
  if (!Number.isInteger(num) || num < 1) throw new Error(`版本号不对：${n}`)
  const p = store.readProject(id)
  const shot = (p.shots ?? []).find((s) => s.id === shotId)
  if (!shot) throw new Error(`没有这一镜：${shotId}`)
  const card = shot[k]
  if (!card?.versions?.length) throw new Error(`${shotId} 还没有 ${k} 的任何版本`)
  if (!card.versions.some((v) => Number(v.n) === num)) {
    throw new Error(`${shotId} 的 ${k} 没有 v${num} 这一版（现有：${card.versions.map((v) => 'v' + v.n).join('、')}）`)
  }
  shot[k] = { ...card, current: num }
  store.writeProject(p)
  return { shotId, kind: k, current: num, versions: shot[k].versions.map((v) => Number(v.n)) }
})

// ------------------------------------------------------------ 小说手稿
// 一章一个 <project>/chapters/C01.md，正文不进 project.json。
// 详见 core/manuscript.js 顶部注释。
handle('manuscript:list', async (id) => manuscript.listManuscript(id))
handle('manuscript:read', async (id, chapterId) => ({
  chapterId,
  text: manuscript.readChapterText(id, chapterId),
}))
/** 上一版备份（正文.md.bak）：正文被覆盖前留下的旧稿；没有时 text 为空串。 */
handle('manuscript:readBackup', async (id, chapterId) => ({
  chapterId,
  text: manuscript.readChapterBackup(id, chapterId),
}))
handle('manuscript:write', async (id, chapterId, text, opts) => {
  if (opts?.enforceTarget) manuscript.assertChapterLength(text)
  return manuscript.writeChapterText(id, chapterId, text)
})
handle('manuscript:addChapter', async (id, opts) => manuscript.addChapter(id, opts ?? {}))
handle('manuscript:removeChapter', async (id, chapterId, opts) => manuscript.removeChapter(id, chapterId, opts ?? {}))
handle('manuscript:patchChapter', async (id, chapterId, patch) =>
  manuscript.patchChapterMeta(id, chapterId, patch ?? {}),
)
handle('manuscript:export', async (id) => manuscript.exportManuscript(id))

/* ---- 小说模式的写作辅助：共写档 / 返修标记 / 卡文急救 / 事件卡 / 数据 ---- */
// 说明文字一律在这里生成（core 里的纯函数），界面只负责发 kind + 上下文 ——
// 同一段指令不在两处各写一份，否则改一处就有一处开始说谎。
handle('novel:writingPatch', async (id, patch) => {
  const p = store.patchProject(id, { writing: patch ?? {} })
  return { writing: p.writing ?? {} }
})
handle('novel:marks', async (text) => markup.parseMarks(String(text ?? '')))
handle('novel:stats', async (id) => {
  const p = store.readProject(id)
  // project 一起传下去：不传的话 computeStats 每读一章都要重新解析一遍 project.json
  return writingStats.computeStats(id, { cards: p.chapters ?? [], project: p })
})
handle('revision:export', async (id) => revisionDoc.exportRevision(id))
handle('novel:prompt', async (kind, ctx) => {
  const c = ctx ?? {}
  if (kind === 'mark') {
    const parsed = markup.parseMarks(c.text ?? '')
    return { prompt: markup.buildMarkPrompt({ book: c.book, chapter: c.chapter, marks: parsed.marks }), marks: parsed.marks }
  }
  if (kind === 'rescue') return { prompt: rescue.buildRescuePrompt(c.rescue, c) }
  if (kind === 'eventStart') return { prompt: eventcard.buildStartPrompt({ book: c.book, idea: c.idea }) }
  if (kind === 'eventNext') return { prompt: eventcard.buildNextPrompt({ layer: c.layer, card: c.card }) }
  throw new Error(`未知的指令类型：${kind}`)
})
handle('novel:leadLine', async (mode) => ({ mode: cowrite.normalizeMode(mode), line: cowrite.leadLine(cowrite.normalizeMode(mode)) }))

/* ---- 小说模式的结构化设定：本书详情 / 大纲 / 世界观·势力·地点·物品 ---- */
handle('novelDoc:read', async (id) => novelDoc.readDoc(id))
handle('novelDoc:write', async (id, doc) => novelDoc.writeDoc(id, doc))
handle('novelDoc:patch', async (id, patch) => novelDoc.patchDoc(id, patch ?? {}))
handle('novelDoc:addEntry', async (id, where, key, entry) =>
  novelDoc.addEntry(id, String(where), String(key), entry ?? {}),
)
handle('novelDoc:updateEntry', async (id, where, key, entryId, patch) =>
  novelDoc.updateEntry(id, String(where), String(key), String(entryId), patch ?? {}),
)
handle('novelDoc:removeEntry', async (id, where, key, entryId) =>
  novelDoc.removeEntry(id, String(where), String(key), String(entryId)),
)
/** 界面要的分段/分组元信息（顺序、名字、空状态提示、示例字段）。 */
handle('novelDoc:schema', async () => ({
  outline: novelDoc.OUTLINE_SEGS,
  settings: novelDoc.SETTING_GROUPS,
  detail: novelDoc.DETAIL_FIELDS,
}))

/* ---- 文本模型线：不经 Agent 的那条路 ----
 *
 * 为什么要有：Agent 那条线能自己翻文件、自己决定下一步，但每轮都要带工具表、
 * 带历史、带记忆，慢且贵。书架上的高频活是四件很笨的事 —— 压简报、照章纲写、
 * 查矛盾、按意见改 —— 一次调用就够，不需要循环。
 *
 * 两套共用 prompts/ 里同一份模板，所以在设置页改「写正文」的模板，这条线也跟着变。
 * 这里必须先 withPromptRoots(id)：不然「这本书」那一层覆盖读不到，用户改完发现
 * 只有 Agent 变了、按钮没变，会以为模板没存上。
 */
handle('novelLine:actions', async () => ({ actions: novelLine.ACTIONS }))
handle('novelLine:run', async (id, action, opts) => {
  withPromptRoots(id)
  return novelLine.run(String(id), String(action), opts ?? {})
})

/* ------------------------------------------------------------------ *
 * 小说模式：章节蓝图 / 线索板 / 资料库 / 分工模型 / 提示词模板
 *
 * 这五块的数据都放在书目录里（`<书>/蓝图.json`、`线索.json`、`资料库/`、
 * `模型分工.json`、`提示词/`），和正文、章纲平级 —— 用户打开文件夹就能看到，
 * 不用进软件才能改。
 * ------------------------------------------------------------------ */

/** 这本书的提示词层目录。没有项目时返回空串（覆盖层自动跳过项目层）。 */
const promptProjectDirOf = (id) => (id ? path.join(novelFs.novelRoot(String(id)), '提示词') : '')

/**
 * 每次走提示词 IPC 都重设一次根目录：主进程没有「当前项目」这个全局状态，
 * 用传进来的 id 现算是唯一不会串书的办法。
 */
function withPromptRoots(id) {
  promptLoader.setPromptRoots({
    userDir: path.join(app.getPath('userData'), 'prompts'),
    projectDir: promptProjectDirOf(id),
  })
}

/* ---- 章节蓝图 ---- */
handle('blueprint:list', async (id) => blueprint.readBlueprints(id))
handle('blueprint:save', async (id, chapterId, patch) =>
  blueprint.patchBlueprint(id, String(chapterId), patch ?? {}),
)
handle('blueprint:remove', async (id, chapterId) => blueprint.removeBlueprint(id, String(chapterId)))
/** 喂给模型的那一段（没填返回空串，调用方据此决定要不要提醒去填）。 */
handle('blueprint:digest', async (id, chapterId) => {
  const all = blueprint.readBlueprints(id)
  return blueprint.blueprintDigest(all.byId[String(chapterId)])
})
/** 八格的标签与占位提示。界面照它铺，不另抄一份（两份迟早会不一致）。 */
handle('blueprint:fields', async () => blueprint.BLUEPRINT_FIELDS)

/* ---- 线索板 ---- */
handle('threads:list', async (id, cur) => threads.threadsView(id, Number(cur) || 0))
handle('threads:add', async (id, patch) => threads.addThread(id, patch ?? {}))
handle('threads:patch', async (id, tid, patch) => threads.patchThread(id, String(tid), patch ?? {}))
handle('threads:remove', async (id, tid) => threads.removeThread(id, String(tid)))
/** 把蓝图里「要回收的伏笔」同步进板子（只新增同名不重复，不动已有条目）。 */
handle('threads:sync', async (id) => {
  const doc = novelDoc.readDoc(id)
  const bps = blueprint.readBlueprints(id)
  const p = store.readProject(id)
  const cardChapters = p?.chapters || []
  const chapters = (doc.outline?.chapter || []).map((c) => {
    // 章纲条目 id 是 CH…，蓝图按章节卡 id（C01…）存；先映射再查，查不到再退回原 id。
    const cid = chapterIdForOutline(c, cardChapters) || String(c.chapter || '')
    return {
      id: c.id,
      title: c.title,
      bp: (cid && bps.byId[cid]) || bps.byId[c.id],
    }
  })
  return threads.syncFromBlueprint(id, chapters)
})

/* ---- 资料库 ---- */
handle('library:list', async (id) => library.listDocs(id))
handle('library:add', async (id, payload) => library.addText(id, payload ?? {}))
/** 正文 + 元数据一起给：界面要「来自哪个文件」和「全文」，一次 IPC 拿全。 */
handle('library:read', async (id, docId) => {
  const key = String(docId)
  const doc = (library.listDocs(id).docs || []).find((d) => d.id === key) || { id: key }
  return { ...doc, text: library.readDoc(id, key) }
}),
handle('library:remove', async (id, docId) => library.removeDoc(id, String(docId)))
handle('library:search', async (id, q, limit, mode) => {
  const text = String(q || '')
  const lim = Number(limit) || 20
  const m = String(mode || 'keyword')
  if (m === 'keyword') return library.search(id, text, lim)
  const cfg = retrievalCfg()
  if (m === 'semantic') return embeddings.search(id, text, cfg, lim)
  // 混合：关键词与语义各出一份排名，RRF 融合。语义那路失败只降级，不整体失败
  return embeddings.hybrid(id, text, cfg, lim, { keywordSearch: (qq, n) => library.search(id, qq, n) })
})
/** 选文件导入。只收纯文本，二进制给一句明确的话（不假装能读 pdf）。 */
handle('library:import', async (id) => {
  const r = await dialog.showOpenDialog(win, {
    title: '导入资料（纯文本）',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: '纯文本', extensions: ['md', 'markdown', 'txt', 'csv', 'json', 'log'] }],
  })
  if (r.canceled || !r.filePaths?.length) return { added: [], skipped: [] }
  const added = []
  const skipped = []
  for (const p of r.filePaths) {
    try {
      added.push(library.importPath(id, p))
    } catch (e) {
      skipped.push({ file: path.basename(p), reason: String(e?.message || e) })
    }
  }
  return { added, skipped }
})

/* ---- 检索模型（向量） ---- */
/**
 * 现在的检索配置。key 允许放两处：设置里填的，或环境变量 ——
 * 后者是为了不把 key 写进项目目录（项目目录会随书一起被复制、备份）。
 *
 * 2026-12-03 起，检索通道也走「服务商」那套：`retrieval.providers[id]` 里存
 * {baseUrl, model, dim, metric, apiKey}，`retrieval.providerId` 指当前用哪家。
 * 老配置（顶层直接写 baseUrl/model）照旧能读，被显式选了服务商时才让位。
 */
function retrievalCfg() {
  return resolveRetrievalCfg()
}
/** 检索通道的服务商清单：内置 SiliconFlow + 配置里所有 retrieval.providers。 */
function retrievalProviders() {
  const c = store.loadConfig()
  const raw = c?.retrieval || {}
  const provs = raw.providers && typeof raw.providers === 'object' ? raw.providers : {}
  // 内置那家不存条目，它的 Key 就是顶层 apiKey / 环境变量 / 从文本模型借来的那份 ——
  // 所以判断「配没配好」要问 retrievalCfg()，不能只看 retrieval.apiKey。
  const pid = String(raw.providerId || '')
  const eff = retrievalCfg()
  const builtinActive = !pid || pid === 'siliconflow'
  const out = [
    {
      id: 'siliconflow',
      label: '硅基流动 SiliconFlow',
      baseUrl: builtinActive ? eff.baseUrl : String(raw.baseUrl || embeddings.DEFAULTS.baseUrl),
      model: builtinActive ? eff.model : String(raw.model || embeddings.DEFAULTS.model),
      builtin: true,
      needsKey: true,
      hasKey: builtinActive ? Boolean(embeddings.resolveKey(eff)) : Boolean(String(raw.apiKey || '').trim()),
    },
  ]
  for (const [id, p] of Object.entries(provs)) {
    out.push({
      id,
      label: String(p?.label || id),
      baseUrl: String(p?.baseUrl || ''),
      model: String(p?.model || ''),
      models: Array.isArray(p?.models) ? p.models : [],
      dim: p?.dim,
      custom: Boolean(p?.custom) || id.startsWith('custom-'),
      needsKey: p?.needsKey !== false,
      hasKey: Boolean(String(p?.apiKey || '').trim()),
    })
  }
  return out
}

handle('retrieval:get', async () => {
  const c = retrievalCfg()
  const raw = store.loadConfig()?.retrieval || {}
  return {
    baseUrl: c.baseUrl,
    model: c.model,
    dim: c.dim,
    batch: c.batch,
    metric: c.metric,
    metrics: embeddings.METRICS,
    hasKey: !!embeddings.resolveKey(c),
    keyHint: embeddings.masked(c),
    defaults: embeddings.DEFAULTS,
    // 服务商那套（2026-12-03）：没选过服务商时 providerId 为空，界面显示「自定义」那一项
    providerId: String(raw.providerId || ''),
    providers: retrievalProviders(),
  }
})
/**
 * 只写差异；key 传空串表示清掉，不传表示保持原样（界面上眼睛看不见已存的 key）。
 *
 * 选了服务商时，这几个字段写进 `retrieval.providers[pid]`（那家自己的账），
 * 顶层老字段保持不动 —— 这样「换回自定义」时原来的手填值还在。
 */
handle('retrieval:set', async (patch) => {
  const p = patch || {}
  const raw = store.loadConfig()?.retrieval || {}
  const pid = p.providerId === undefined ? String(raw.providerId || '') : String(p.providerId || '')
  const provs = raw.providers && typeof raw.providers === 'object' ? raw.providers : {}
  const own = pid && provs[pid] ? provs[pid] : null
  const cur = retrievalCfg()

  const field = (key, norm) => {
    if (p[key] === undefined) return own ? own[key] : raw[key]
    return norm(p[key])
  }
  const baseUrl = String(field('baseUrl', (v) => String(v).trim().replace(/\/+$/, '')) || cur.baseUrl)
  const model = String(field('model', (v) => String(v).trim()) || cur.model)
  const dim = Number(field('dim', (v) => Number(v) || 0)) || cur.dim
  const batch = Number(field('batch', (v) => Number(v) || 0)) || cur.batch
  const metric = field('metric', (v) => v) || cur.metric
  const apiKey = p.apiKey === undefined ? String(own ? own.apiKey || '' : raw.apiKey || '') : String(p.apiKey).trim()

  const body = { baseUrl, model, dim, batch, metric, apiKey }
  if (own) {
    // 条目里不放 providerId：那是指针，放进来会跟着书一起被复制出去
    store.patchConfig({ retrieval: { providerId: pid, providers: { [pid]: body } } })
  } else {
    store.patchConfig({ retrieval: body })
  }
  const eff = embeddings.normalizeCfg(body)
  return {
    providerId: pid,
    baseUrl: eff.baseUrl,
    model: eff.model,
    dim: eff.dim,
    batch: eff.batch,
    metric: eff.metric,
    hasKey: !!embeddings.resolveKey(eff),
    keyHint: embeddings.masked(eff),
  }
})
/** 切到某家服务商：只动 providerId，字段从它自己的条目里取（界面随后重读一次即可）。 */
handle('retrieval:use', async (id) => {
  const pid = String(id || '')
  if (pid && pid !== 'siliconflow') {
    const provs = store.loadConfig()?.retrieval?.providers || {}
    if (!provs[pid]) throw new Error('这家服务商已经不在了')
  }
  store.patchConfig({ retrieval: { providerId: pid } })
  return { ok: true, providerId: pid }
})
/** 试一次：真发一条短文本过去，回维度。失败抛原文（界面直接显示原因）。 */
handle('retrieval:test', async () => {
  const r = await embeddings.probe(retrievalCfg())
  return r
})
handle('retrieval:status', async (id) => embeddings.status(id))
/** 空间现状 + 与当前配置是否一致（界面据此显示「未验证 / 要重建 / 就绪」）。 */
handle('retrieval:space', async (id) => ({
  info: embeddings.spaceInfo(id),
  check: embeddings.checkSpace(id, retrievalCfg()),
}))
/**
 * 建索引：增量，只算变过的块。全量重建会白烧一遍调用。
 *
 * 空间与当前配置不一致（换过模型/维度/比较方式）时不静默沿用旧向量 ——
 * 直接全量重建，并把原因回给界面，让作者知道「刚才那一下为什么慢」。
 */
handle('retrieval:index', async (id, force) => {
  const cfg = retrievalCfg()
  const sp = embeddings.checkSpace(id, cfg)
  const must = !!force || sp.code === 'SPACE_NOT_MATCHED'
  const r = await embeddings.buildIndex(id, cfg, { force: must })
  return { ...r, rebuilt: must, spaceCode: sp.code, why: sp.why || [] }
})
handle('retrieval:drop', async (id) => embeddings.dropIndex(id))

/* ---- 提示词模板（Pagekin 式可编辑，三段式） ---- */
handle('prompt:list', async (id, lang = 'zh-CN') => {
  withPromptRoots(id)
  return promptLoader.listEditableTemplates(String(lang || 'zh-CN'))
})
handle('prompt:read', async (id, key, lang, scope) => {
  withPromptRoots(id)
  return promptLoader.readTemplateText(String(key), String(lang || 'zh-CN'), String(scope || 'builtin'))
})
handle('prompt:write', async (id, key, lang, scope, text) => {
  withPromptRoots(id)
  // 注意 handle 透传顺序：id 之后依次 key / lang / scope / text，别把 id 吃成 text。
  return promptLoader.writeTemplateText(String(key), String(lang), String(scope), text)
})
handle('prompt:reset', async (id, key, lang, scope) => {
  withPromptRoots(id)
  return promptLoader.resetTemplateText(String(key), String(lang), String(scope))
})
/** 外面改完文件后让缓存立刻失效（设置页「重新读取」用）。 */
handle('prompt:reload', async (id) => {
  withPromptRoots(id)
  return promptLoader.reloadPromptCache()
})

/**
 * 增强提示词（2026-12-24，仿 WorkBuddy 输入框右下角那个 ✦）。
 *
 * 语义只有一条：把用户输入框里那句话改写清楚，填回输入框，**不替他发出去**。
 * 所以这里不写库、不跑工具链、不进 Agent 的对话历史 —— 它就是一次单纯的改写。
 * 带上项目现状是为了把「把第三章改一下」这种话落到具体对象上（哪一章、哪一镜、哪张卡），
 * 但不替用户决定风格、也不替他决定要不要花钱生成：拿不准的地方改写成「先问我一次」。
 */
handle('prompt:enhance', async (id, text, opts = {}) => {
  const raw = String(text ?? '').trim()
  if (!raw) throw new Error('先写一句你要它做什么，再点增强')
  withPromptRoots(id)
  const { buildMessages, cleanEnhanced, capEnhanced } = await import('./core/prompt-enhance.js')
  const want = String(opts?.mode || '')
  let mode = want === 'drama' || want === 'novel' ? want : ''
  let context = String(opts?.context || '').trim()
  const p = id ? store.readProject(id) : null
  if (p && !mode) mode = modes.normalizeMode(p.mode) === 'novel' ? 'novel' : 'drama'
  if (p && !context) {
    const chapters = Array.isArray(p.chapters) ? p.chapters : []
    const shots = Array.isArray(p.shots) ? p.shots : []
    const chars = Array.isArray(p.characters) ? p.characters : []
    const bits = [`《${p.title || '未命名'}》`]
    bits.push(mode === 'novel' ? `${chapters.length} 章` : `${shots.length} 镜`)
    if (chars.length) bits.push(`角色 ${chars.length} 个：${chars.slice(0, 8).map((c) => c.name).join('、')}${chars.length > 8 ? ' 等' : ''}`)
    if (mode === 'novel') {
      const withText = chapters.filter((c) => c.hasText || c.text || (Number(c.chars) || 0) > 0).slice(-3).map((c) => c.name)
      if (withText.length) bits.push(`已有正文的最近章节：${withText.join(' → ')}`)
      const prog = p.agent?.progress || {}
      const note = String(prog.note || prog.task || '').trim()
      if (note) bits.push(`当前进度：${note.slice(0, 120)}`)
    } else if (p.stage) {
      bits.push(`阶段 ${p.stage}`)
    }
    context = bits.join('｜')
  }
  const builtin = buildMessages({ raw, context, mode: mode || 'novel' })
  const spec = promptLoader.overlay('promptEnhance', builtin, { text: raw, context, mode: mode || 'novel' })
  const r = await llm.chat({
    messages: [
      { role: 'system', content: spec.system },
      { role: 'user', content: spec.user },
    ],
    llm: store.resolveLlm(),
  })
  const out = capEnhanced(cleanEnhanced(r?.text))
  if (!out) throw new Error('模型没回内容，再点一次；还不行就在设置里换一个更稳的模型通道')
  return { text: out, chars: out.length, mode: mode || 'novel', warning: spec.overlayWarning || '' }
})

/* ---- 分工模型 ---- */
handle('routing:read', async (id) => (id ? routing.readRouting(id) : routing.emptyRouting()))
handle('routing:write', async (id, patch) => routing.writeRouting(id, patch ?? {}))
handle('routing:stages', async () => routing.STAGES)

/* ---- 文风档案（八格 + 从正文抽一份） ---- */
handle('style:read', async (id) => (id ? styleProfile.readProfile(id) : styleProfile.emptyProfile()))
handle('style:fields', async () => styleProfile.STYLE_FIELDS)
handle('style:write', async (id, patch) => styleProfile.writeProfile(id, patch ?? {}))
handle('style:sample', async (id) => {
  const s = styleProfile.sampleText(id)
  return { chapters: s.chapters, chars: s.chars, names: s.parts.map((p) => p.name) }
})
// 抽取要真跑一次模型（样本 = 最近 5 章各前 2000 字），所以单独一个 action：
// 「花一次钱」和「改一个字段」在界面上是两件事。
handle('style:extract', async (id) => {
  withPromptRoots(id)
  const s = styleProfile.sampleText(id)
  if (!s.text.trim()) throw new Error('这本书还没有正文，先写一点再看文风')
  const builtin = {
    system: '你是读书的人，不是评论家。只说出这本书怎么写，不要评论内容；只输出 JSON，不要代码块围栏。',
    user: '【样本】\n{{sample}}\n\n按八格输出 JSON：pacing, sentence, dialogue, description, sceneMove, emotionCurve, structure, avoid。每格不超过 120 字，样本里看不出来的格子留空字符串。',
  }
  const spec = promptLoader.overlay('promptStyleProfile', builtin, { sample: s.text })
  const r = await llm.chat({
    messages: [
      { role: 'system', content: spec.system },
      { role: 'user', content: spec.user },
    ],
    llm: store.resolveLlm(),
    jsonMode: true,
  })
  let parsed
  try {
    parsed = extractJson(r?.text)
  } catch {
    throw new Error('模型这次没按 JSON 回，再点一次；还不行就在设置里换一个更稳的模型')
  }
  const fields = styleProfile.writeProfile(id, parsed || {})
  return { fields, sampled: { chapters: s.chapters, chars: s.chars }, warning: spec.overlayWarning || '' }
})
/**
 * 资料库「让模型逐段判一次」：先用 BM25 初筛，再让已选的文本模型读原文判相关。
 *
 * 为什么要有这一步：关键词只认字面。「药方」搜不到只写「那几张纸」的那段，
 * 但模型读完知道它讲的就是药方。代价是几秒 + 一次短文钱，所以它是按钮，不是每次搜索都跑。
 */
handle('library:rerank', async (id, q, opts) => {
  withPromptRoots(id)
  const question = String(q || '').trim()
  if (!question) throw new Error('先输入要搜的东西')
  const cands = library.candidates(id, question, Number(opts?.limit) || 30)
  if (!cands.length) {
    return { items: [], judged: 0, total: 0, warning: '一段都没初筛出来：换个词再搜，模型才有东西可判' }
  }
  const pack = libraryRerank.renderCandidates(cands)
  const builtin = {
    system: '你是资料检索员。判断每段候选是否在讲用户问的事，按 0–3 给分，只输出 JSON。',
    user:
      '用户问的是：{{question}}\n\n候选段落：\n{{candidates}}\n\n' +
      '只输出 JSON：{"picks":[{"i":1,"score":3,"why":"20 字以内"}]}。i 从 1 开始，score 0–3，无关的不必列出。',
  }
  const spec = promptLoader.overlay('promptLibraryRerank', builtin, {
    question,
    candidates: pack.text,
  })
  const r = await llm.chat({
    messages: [
      { role: 'system', content: spec.system },
      { role: 'user', content: spec.user },
    ],
    llm: store.resolveLlm(),
    jsonMode: true,
  })
  let picks
  try {
    picks = libraryRerank.parsePicks(r?.text, pack.shown)
  } catch (e) {
    // 解析失败不当异常抛：初筛结果仍在界面上，用户只是没拿到判定，不该连搜都白搜。
    return {
      items: [],
      judged: pack.shown,
      total: cands.length,
      warning: `模型这次没按格式回（${e.message}），再点一次；还不行就在设置里换一个更稳的模型`,
    }
  }
  return {
    items: libraryRerank.mergePicks(cands.slice(0, pack.shown), picks),
    judged: pack.shown,
    total: cands.length,
    warning: spec.overlayWarning || '',
  }
})
/**
 * 导入已有小说，三步分开走：选文件 → 预览切章 → 建书。
 *
 * 预览单独一步是必须的：切章一旦切错，整本书的章卡都是废的，
 * 所以要先让人看见「切出来是什么样」再按下建书。
 */
handle('import:pickFile', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '选一份小说的纯文本',
    properties: ['openFile'],
    filters: [{ name: '纯文本', extensions: ['txt', 'md', 'markdown', 'text'] }],
  })
  if (r.canceled || !r.filePaths.length) return null
  return importBook.readFileForImport(r.filePaths[0])
})
handle('import:preview', async (text) => {
  const s = importBook.splitChapters(text)
  return {
    count: s.chapters.length,
    totalChars: s.totalChars,
    rule: s.rule,
    warnings: s.warnings,
    chapters: s.chapters.slice(0, 200).map((c) => ({ title: c.title, chars: c.chars })),
  }
})
handle('import:create', async (payload) => {
  // 导入进度（用户 m34871）：建书 + 补章纲/角色都要有可见进度，不然看着像卡死。
  const emit = (o) => {
    try { win?.webContents.send('progress', { ...o, phase: 'import' }) } catch { /* 窗口没了 */ }
    workspaceBroadcast('progress', { ...o, phase: 'import' })
  }
  const r = await importBook.createBookFromText({ ...(payload || {}), onProgress: emit })
  // 目录与人设照新书一样铺好，不然点开文件夹只有 project.json。
  novelFs.ensureLayout(r.projectId)
  novelFs.writeDetail(r.projectId, { title: r.title })
  novelFs.writeCharacters(r.projectId, (store.readProject(r.projectId) || {}).characters || [])
  return r
})
/**
 * 建完书之后补料：章纲（纯本地）+ 角色（调一次模型）。
 *
 * 两件事分开报结果：章纲几乎不会失败，角色可能因为没配模型/模型抽风而失败，
 * 一个坏不该把另一个也说成坏的 —— 界面上人要看的是「哪一半成了」。
 */
handle('import:enrich', async (id, opts) => {
  // 双保险：core/import-enrich.js 自己会临时设 projectDir 再还原；入口这里也按统一约定设一次。
  withPromptRoots(id)
  const emit = (o) => {
    try { win?.webContents.send('progress', { ...o, phase: 'import' }) } catch { /* 窗口没了 */ }
    workspaceBroadcast('progress', { ...o, phase: 'import' })
  }
  return runAbortable(async (signal) => {
    const out = { outlines: { added: 0, skipped: 0 }, characters: { added: 0, error: '' } }
    try {
      out.outlines = importEnrich.makeChapterOutlines(id, { onProgress: emit })
    } catch (e) {
      out.outlines.error = String(e?.message || e)
    }
    if (opts?.characters !== false) {
      try {
        out.characters = await importEnrich.extractCharacters(id, { onProgress: emit, signal })
      } catch (e) {
        out.characters.error = String(e?.message || e)
      }
    }
    return out
  })
})
/** 建一本新书：小说模式项目 + 第一章空稿。 */
handle('manuscript:newBook', async (opts) => {
  const title = String(opts?.title || '').trim() || '未命名作品'
  const p = store.createProject({
    title,
    author: String(opts?.author || ''),
    mode: 'novel',
    chapters: manuscript.starterChapters(),
    root: String(opts?.root || ''),
  })
  // 建完就把目录和人设文件铺好：用户点开文件夹应该一眼看到「这本书有哪几块」，
  // 而不是一个只有 project.json 的空目录。
  novelFs.ensureLayout(p.id)
  novelFs.writeDetail(p.id, { title: p.title })
  novelFs.writeCharacters(p.id, p.characters || [])
  return { projectId: p.id, title: p.title, chapters: p.chapters, root: store.projectPath(p.id) }
})

/**
 * 把角色写成人能读的文件（人物/主要角色/NN-名字.md）。
 *
 * 单独一个入口而不是塞进 project:patch：project:patch 是通用热写，每敲一个字都可能
 * 触发，跟着它去写几十个 .md 太吵。界面在防抖保存之后显式调一次。
 */
handle('novel:syncCharacters', async (id, characters) => {
  const pid = String(id || '')
  if (!pid) throw new Error('没给项目 id')
  novelFs.ensureLayout(pid)
  novelFs.writeCharacters(pid, Array.isArray(characters) ? characters : [])
  return { ok: true, count: Array.isArray(characters) ? characters.length : 0 }
})

/**
 * 角色关系网（2026-12-25）：读 / 存整张图（project.json 的 relationGraph）。
 * 存的是画布整份（节点坐标 + 关系边）；主进程只做归一与落盘，不掺 UI 逻辑。
 */
handle('relationGraph:get', async (id) => {
  const pid = String(id || '')
  if (!pid) throw new Error('没给项目 id')
  return relationGraph.readRelationGraph(pid)
})
handle('relationGraph:save', async (id, graph) => {
  const pid = String(id || '')
  if (!pid) throw new Error('没给项目 id')
  return relationGraph.saveRelationGraph(pid, graph || {})
})

/**
 * 打开一本书之前先对齐磁盘。
 *
 * 三件事，都是「一次就够」但必须在读数据之前做完：
 *   1. 旧布局迁移（chapters/ → 章节/，novel.json → 一堆 .md）；
 *   2. 补建缺的目录（用户可能手动删过 其他/地点设定/）；
 *   3. 把 project.characters 镜像成 人物/*.md，并把用户在外部编辑器里改过的读回来。
 *
 * 为什么不塞进 readDoc：readDoc 会被频繁调用（每次切屏都可能），迁移是重活。
 * 为什么不放进 createProject：老项目不经过 createProject。
 * 所以单开一个「开书时调一次」的入口，界面在 loadBook 里调它。
 */
handle('novel:prepare', async (id) => {
  const pid = String(id || '')
  if (!pid) throw new Error('没给项目 id')
  const moved = novelFs.migrateLayout(pid)
  novelFs.ensureLayout(pid)
  const p = store.readProject(pid)
  const chars = Array.isArray(p.characters) ? p.characters : []
  // 先读外部改动，再写镜像 —— 反过来的话刚写下去的文件会盖掉用户的修改
  const { chars: merged, changed } = novelFs.readCharacterOverrides(pid, chars)
  if (changed.length) {
    store.patchProject(pid, { characters: merged })
  }
  novelFs.writeCharacters(pid, merged)
  // 书名兜底：老书的 novel.json 里 detail.title 常常是空的（当年详情页没填过），
  // 迁移后 本书详情.md 就是一份没有书名的空文件。project.json 里的 title 一定是对的，
  // 用它补上 —— 用户点进文件夹至少能看到这本书叫什么。
  try {
    const detail = novelFs.readDetail(pid)
    if (!String(detail.title || '').trim() && p.title) {
      novelFs.writeDetail(pid, { ...detail, title: p.title })
    }
  } catch (e) {
    console.error('[novel] 补书名失败', e?.message || e)
  }
  return {
    migrated: moved,
    characters: changed.length,
    root: store.projectPath(pid),
  }
})

/**
 * 选一个文件夹当这个项目的根（用户 2026-11-27：「每个项目做成可以自选文件夹的」）。
 *
 * 只返回路径，不落任何东西 —— 建项目时传进 project:create，
 * 或者给已有项目用 project:moveRoot。分开的理由：用户可能在弹窗里选了又取消，
 * 那时候不该有任何副作用。
 */
handle('project:pickRoot', async (payload) => {
  // 自动化验收用的替身：原生文件夹对话框是系统模态框，CDP 点不到、也没法从
  // 外部喂返回值。验收脚本用 MANJU_TEST_PICK_DIR 指定「用户会选哪个文件夹」，
  // 只替身这一步，建项目/搬文件/刷界面全走真代码。
  // 平时不设这个环境变量，行为与生产完全一致。
  const fakeDir = process.env.MANJU_TEST_PICK_DIR
  if (fakeDir) return { canceled: false, dir: String(fakeDir) }
  const r = await dialog.showOpenDialog(win, {
    title: payload?.title || '选一个文件夹放这个项目的资产',
    // createDirectory：macOS 才有；Windows 上选不到文件夹时用户自己新建
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: payload?.defaultPath || undefined,
  })
  if (r.canceled || !r.filePaths.length) return { canceled: true }
  return { canceled: false, dir: r.filePaths[0] }
})

/**
 * 把一个已有项目的资产整体搬到新文件夹。
 *
 * 为什么是「搬」不是「改个指针」：项目里几十个角色的立绘、上百镜的图/视频/音频
 * 都在旧目录里。只改索引的话，旧文件留在原地成了孤儿，新目录里空空如也，
 * 界面立刻全裂。所以这里真搬文件，搬完再改索引。
 *
 * 失败要能回滚：先搬到目标，全部成功后才改索引；中途失败把已搬的搬回去。
 */
handle('project:moveRoot', async (id, targetDir) => {
  // fs 是 node:fs/promises（main.js:14），同步判存在用 fsSyncExists（main.js:15）
  const src = store.projectPath(id)
  const dst = String(targetDir || '')
  if (!dst) throw new Error('没给目标文件夹')
  if (path.resolve(src) === path.resolve(dst)) {
    return { ok: true, root: store.getProjectRoot(id), moved: 0, unchanged: true }
  }
  if (!fsSyncExists(src)) throw new Error(`项目目录不存在：${src}`)
  if (fsSyncExists(path.join(dst, 'project.json'))) {
    throw new Error(`目标文件夹里已经有一个项目了（project.json 已存在）：${dst}`)
  }
  await fs.mkdir(dst, { recursive: true })

  // 逐项搬（项目根下都是目录 + project.json + novel.txt，平铺一层，不用递归走树）
  const entries = await fs.readdir(src, { withFileTypes: true })
  const done = []
  try {
    for (const e of entries) {
      const from = path.join(src, e.name)
      const to = path.join(dst, e.name)
      if (fsSyncExists(to)) throw new Error(`目标里已经有同名项：${e.name}`)
      await fs.rename(from, to)
      done.push([from, to])
    }
  } catch (err) {
    // 回滚：把已经搬过去的搬回来，别让项目一半在新地方一半在旧地方
    for (const [from, to] of done.reverse()) {
      try { await fs.rename(to, from) } catch { /* 尽力而为 */ }
    }
    throw err
  }

  store.setProjectRoot(id, dst)
  // project.json 里也记一份（自证用）
  try {
    const p = store.readProject(id)
    p.root = dst
    store.writeProject(p)
  } catch (e) {
    console.error('[project:moveRoot] 写 project.json 的 root 失败（不影响资产已搬）', e)
  }
  // 旧目录如果空了就删掉，别在 userdata/projects 下留一堆空壳
  try {
    const left = await fs.readdir(src)
    if (!left.length) await fs.rmdir(src)
  } catch { /* 不空 / 不存在都无所谓 */ }

  return { ok: true, root: dst, moved: done.length, from: src }
})

// ------------------------------------------------------------ 小说导入
handle('novel:pick', async () => {
  // 自动化验收用的替身，约定与 project:pickRoot 的 MANJU_TEST_PICK_DIR 相同：
  // 原生文件框是系统模态框，CDP 点不到、也没法从外部喂返回值（window.manju 被
  // contextBridge 冻结，渲染层也替不了）。验收脚本用 MANJU_TEST_PICK_FILE 指定
  // 「用户会选哪个文件」，只替身这一步，切章/建项目/落盘全走真代码。
  // 平时不设这个环境变量，行为与生产完全一致。
  // 值为 __CANCEL__ 时替身「用户点了取消」，验收脚本用它走取消分支。
  const fake = process.env.MANJU_TEST_PICK_FILE
  if (fake === '__CANCEL__') return { canceled: true }
  if (fake) return { canceled: false, filePath: String(fake) }
  const r = await dialog.showOpenDialog(win, {
    title: '选一本 TXT 小说',
    properties: ['openFile'],
    filters: [{ name: '文本文件', extensions: ['txt'] }],
  })
  if (r.canceled || !r.filePaths.length) return { canceled: true }
  return { canceled: false, filePath: r.filePaths[0] }
})
/**
 * 通用「选一张本地图片」接口（2026-11-08，给 ControlNet 传骨架图用）。
 * 返回绝对路径；取消返回 { canceled: true }。
 */
handle('file:pickImage', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '选一张图片',
    properties: ['openFile'],
    filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }],
  })
  if (r.canceled || !r.filePaths.length) return { canceled: true }
  return { canceled: false, filePath: r.filePaths[0] }
})
handle('flow:importNovel', async (opts) =>
  runAbortable((signal) => flow.importNovelFile({ ...(opts ?? {}), signal })))
/**
 * 「识别小说」：把一本已有作品的正文接进当前项目并切章建卡（2026-12-01）。
 *
 * 两个来源：
 *   · 小说模式的作品（projectId）—— 直接读它的手稿，不经过 TXT 导出，不用手工对齐章名；
 *   · 一个 TXT 文件 —— 读文件、按标记切章。
 * 落盘是「手稿 + 卡上 source」双写，理由见 core/project-flow.js 的 recognizeNovelInto。
 */
handle('flow:recognizeNovel', async (opts = {}) => {
  const target = String(opts.projectId || '')
  if (!target) throw new Error('没给目标项目')
  const replace = Boolean(opts.replace)
  const sourceProject = String(opts.fromProjectId || '')

  let chapters = []
  let title = ''
  if (sourceProject) {
    if (sourceProject === target) throw new Error('不能把一本书识别到它自己身上')
    const ex = manuscript.exportManuscript(sourceProject)
    chapters = ex.chapters
    title = ex.title
    if (!chapters.length) throw new Error(`《${ex.title}》里还没有写过的章节，没东西可识别`)
  } else if (opts.filePath) {
    const nv = await novel.readNovelFile(opts.filePath)
    const r = novel.buildChapters(nv.text)
    chapters = r.chapters.map((c) => ({ id: c.id, name: c.name, text: c.text }))
    title = nv.title
  } else {
    throw new Error('要么给 fromProjectId（从小说模式的作品来），要么给 filePath（从一个 TXT 来）')
  }

  return flow.recognizeNovelInto({ projectId: target, chapters, title, replace })
})
/**
 * 小说模式：列出可以「识别」进来的作品（就是小说模式自己的那些项目）。
 * 界面拿它填下拉框 —— 只列小说模式，短剧项目里没有手稿，列出来也是空的。
 */
handle('novel:listBooks', async () => {
  const all = store.listProjects()
  return all
    .filter((p) => (p.mode || 'drama') === 'novel')
    .map((p) => ({
      id: p.id,
      title: p.title,
      /** 书架卡片要显示作者与字数（2026-12-02 用户要求）。 */
      author: p.author || '',
      words: p.words || 0,
      chapters: p.chapterCount || 0,
      shots: p.shotCount || 0,
      updatedAt: p.updatedAt || 0,
    }))
})
// 2026-12-07：长任务一律走 runAbortable —— 以前这个入口没挂 AbortController，
// 点取消只置软取消标记，正在发的请求照跑（用户看到「正在取消…」六分钟不动）。
handle('flow:novelSummary', async (id, extra) =>
  runAbortable((signal) => flow.generateNovelSummary(id, { extra, signal })))
handle('flow:deleteShots', async (id, shotIds) => flow.deleteShots(id, shotIds))
handle('flow:deleteChapters', async (id, chapterIds, opts) => flow.deleteChapters(id, chapterIds, opts ?? {}))
/** 批量删角色卡：只摘卡片，磁盘上的立绘/视频/配音不动（可逆）。 */
handle('flow:deleteCharacters', async (id, characterIds) => flow.deleteCharacters(id, characterIds))
handle('flow:chapters', async (id) => {
  const emit = (o) => { try { win?.webContents.send('progress', { ...o, phase: 'chapters' }) } catch { /* 窗口没了 */ } workspaceBroadcast('progress', { ...o, phase: 'chapters' }) }
  return runAbortable((signal) => flow.generateChapters(id, { signal, onProgress: emit }))
})
handle('flow:patchChapter', async (id, chapterId, patch) => flow.patchChapter(id, chapterId, patch))
/** 读一章正文（卡片没有就回 novel.txt 切回来）——章节卡编辑框用。 */
handle('flow:chapterText', async (id, chapterId) => flow.readChapterText(id, chapterId))
/** 单章导入：把这一章的原文换掉，重出概要。不删已有的分镜/图/视频。 */
handle('flow:importChapter', async (id, opts) => flow.importSingleChapter({ ...(opts ?? {}), projectId: id }))
/** 选一个 TXT 只读正文返回（给「导入单章」贴进输入框，用户还能再改）。 */
handle('novel:readText', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '选一章的 TXT',
    properties: ['openFile'],
    filters: [{ name: '文本文件', extensions: ['txt'] }],
  })
  if (r.canceled || !r.filePaths.length) return { canceled: true }
  const file = r.filePaths[0]
  const text = await fs.readFile(file, 'utf8')
  // 界面要拿这三样显示：文件名（填「章名」）、字数（提示太长/太短）。
  // 以前只回 { canceled, text }，界面上就出现「读进来 undefined 字」、
  // 章名输入框被写成 undefined（R132）。
  return {
    canceled: false,
    text,
    name: path.basename(file).replace(/\.txt$/i, ''),
    chars: String(text || '').replace(/\s/g, '').length,
  }
})
handle('flow:shots', async (id, opts) => {
  const emit = (o) => {
    try { win?.webContents.send('progress', { ...o, phase: 'shots' }) } catch { /* 窗口没了 */ }
    workspaceBroadcast('progress', { ...o, phase: 'shots' })
  }
  return runAbortable((signal) => flow.generateShots(id, { ...(opts ?? {}), signal, onProgress: emit }))
})
handle('flow:charImage', async (id, characterId, opts) => {
  const emit = (o) => { try { win?.webContents.send('progress', { ...o, phase: 'charImage' }) } catch { /* 窗口没了 */ } }
  return runAbortable((signal) => flow.generateCharacterImage(id, characterId, { ...(opts ?? {}), signal, onProgress: emit }))
})
/** 角色展示图（带场景光影的一张写真）。2026-11-10 用户批准。 */
handle('flow:charShowcase', async (id, characterId, opts) => {
  const emit = (o) => { try { win?.webContents.send('progress', { ...o, phase: 'charImage' }) } catch { /* 窗口没了 */ } }
  return runAbortable((signal) => flow.generateCharacterShowcase(id, characterId, { ...(opts ?? {}), signal, onProgress: emit }))
})
/** 批量出展示图：按选中顺序一个一个来。 */
handle('flow:charShowcases', async (id, ids, opts) => {
  const emit = (o) => { try { win?.webContents.send('progress', { ...o, phase: 'charImage' }) } catch { /* 窗口没了 */ } }
  return runAbortable((signal) => flow.generateCharacterShowcases(id, ids, { ...(opts ?? {}), signal, onProgress: emit }))
})
/** 只写角色展示图提示词（不出图）—— 文本 AI 的活，不进图片通道的自动启停。 */
handle('flow:showcasePrompts', async (id, ids, opts) => {
  const emit = (o) => { try { win?.webContents.send('progress', { ...o, phase: 'characters' }) } catch { /* 窗口没了 */ } }
  return runAbortable((signal) => flow.generateShowcasePrompts(id, ids, { ...(opts ?? {}), signal, onProgress: emit }))
})
/** 「上传图片」：把本地一张图导成角色卡全身图的新版本。不调模型，不进自动启停。 */
handle('flow:importCharacterImage', async (id, characterId, filePath) => flow.importCharacterImage(id, characterId, filePath))
/** 「一键优化」：把一张已落盘的图送本地 ComfyUI 放大+锐化，覆盖成该卡新版本（旧版留着）。 */
handle('flow:optimizeOne', async (id, target) =>
  runAbortable((signal) => flow.optimizeOneImage(id, target, { signal })))
/**
 * 图生图 / ControlNet 的独立出图口（2026-11-08）。
 *
 * 为什么不塞进 charImage：角色卡那条路是「按角色设定拼 prompt」，
 * 而这里是「拿现成一张图去改」—— 用户要的是「换件衣服」「换成这个姿势」，
 * 不该被迫先有角色卡。参数全部透传，落盘由调用方决定。
 */
handle('image:img2img', async (opts) => {
  const o = opts ?? {}
  const r = await image.generateImage({
    providerId: o.providerId,
    prompt: o.prompt,
    negative: o.negative,
    width: o.width,
    height: o.height,
    seed: o.seed,
    initImage: o.initImage,
    denoise: o.denoise,
    controlnet: o.controlnet,
    refImages: o.refImages || [],
  })
  // 直接给 data URL，别让渲染进程再去碰文件系统
  const mime = r.ext === 'jpg' || r.ext === 'jpeg' ? 'image/jpeg' : 'image/png'
  return {
    ok: true,
    dataUrl: `data:${mime};base64,${r.buffer.toString('base64')}`,
    ext: r.ext,
    meta: r.meta,
  }
})
/**
 * 批量任务的取消开关（2026-11-11 修）。
 *
 * 以前进度条上的「取消」只在前端置了个标记，主进程完全不知道，照样把剩下的
 * 角色/镜头全跑完。现在前端点取消会调 flow:abortTask，主进程把「软取消」置位；
 * 各批量循环在每一条的边界处检查 —— 不掐断正在跑的那一条（额度和时间已经花出去），
 * 等它自然做完再跳出，已完成的结果照常返回。
 */
/**
 * 正在跑的那一条的「硬取消」开关。
 *
 * 2026-12-06 补：原来只有软取消（循环边界跳出），正在发的那一个请求
 * 动辄几十秒到几分钟，用户点完取消还得干等 —— 图片/视频/配音各层
 * 早就把 signal 一路传到了 fetch，只是**没人创建过 AbortController**，
 * 所以传下去的一直是 undefined。这里补上：每个单条任务进来时挂一个，
 * 点取消就 abort，正在跑的请求当场断开。
 */
// 同时可能有好几件活在跑（批量出图 + 批量配音），所以用集合，不用单个槽位：
// 单个槽位时后跑起来的那件会把前一件的控制器挤掉，取消只掐到最后一个。
// 这次 IPC 调用属于哪个项目（第一个参数）。批量任务据此把取消只作用到本项目。
const ipcCtx = new AsyncLocalStorage()

// ctrl → 项目 id（'' = 不知道归属，只能全局取消）
const activeAborts = new Map()

/** 把一段「单条任务」包成可被硬取消的：进出各管一次 activeAborts。 */
async function runAbortable(fn) {
  const ctrl = new AbortController()
  // 归属取这次 IPC 调用的第一个参数（项目 id）。拿不到就记 ''，那类只能被「全部取消」掐。
  activeAborts.set(ctrl, String(ipcCtx.getStore() || ''))
  try {
    return await fn(ctrl.signal)
  } finally {
    activeAborts.delete(ctrl)
  }
}

/** 取消/暂停时把所有在跑的请求一起断开（不只最后一件）。 */
function abortRunning(owner = '') {
  const who = String(owner || '')
  for (const [c, o] of [...activeAborts]) {
    // 指定了项目：只断属于它的 + 归属不明的（那些多半就是这次刚起的）。
    if (who && o && o !== who) continue
    try { c.abort() } catch { /* 已经结束了 */ }
    activeAborts.delete(c)
  }
  // 光断请求还不够：批量循环里每一圈会看这个标记（现在按项目记），不置位它会每圈
  // 都「起一次又被断」。新任务开跑时由 withProgress / guarded 复位。
  try { flow.requestSoftCancel(who) } catch { /* flow 还没加载 */ }
}

/** 全部断掉（退出、切项目等确实要清场的场合）。 */
function abortAllRunning() {
  abortRunning('')
}

handle('flow:abortTask', async (id) => {
  // 先掐正在跑的那一条（立刻断开网络请求），再置软取消标记（让循环别再开下一条）。
  // 按项目隔离：小说那边点取消不该把短剧那边的出图也断掉（用户 m39805）。
  abortRunning(id)
  return { canceled: flow.requestSoftCancel(id) }
})
/** 新任务开跑前清掉上一次的取消标记，免得刚启动就自己停了。 */
handle('flow:resetCancel', async (id) => ({ reset: flow.resetSoftCancel(id) }))

/** 只画默认形态的全身图（初始图）；选中的其它形态自动跳过。 */
handle('flow:charDefaultFull', async (id, ids, opts) => {
  const emit = (o) => { try { win?.webContents.send('progress', { ...o, phase: 'charImage' }) } catch { /* 窗口没了 */ } }
  return runAbortable((signal) => flow.generateDefaultFullImages(id, ids, { ...(opts ?? {}), signal, onProgress: emit }))
})
/** 只画非默认形态的全身图，参考默认形态的 full 保脸；选中的默认形态自动跳过。 */
handle('flow:formRefGroups', async (id, ids) => flow.formRefGroupsOf(id, ids))
handle('flow:charFormFull', async (id, ids, opts) => {
  const emit = (o) => { try { win?.webContents.send('progress', { ...o, phase: 'charImage' }) } catch { /* 窗口没了 */ } }
  return runAbortable((signal) => flow.generateFormFullImages(id, ids, { ...(opts ?? {}), signal, onProgress: emit }))
})
handle('flow:patchCharacter', async (id, characterId, patch) => flow.patchCharacter(id, characterId, patch ?? {}))
/** 让 AI 重写一个角色的描述（外形/性格/弧光/欲望），不动已出的图和音色。 */
handle('flow:regenCharacterProfile', async (id, characterId, note) => {
  const emit = (o) => { try { win?.webContents.send('progress', { ...o, phase: 'character' }) } catch { /* 窗口没了 */ } }
  return runAbortable((signal) => flow.regenerateCharacterProfile(id, characterId, note ?? '', { signal, onProgress: emit }))
})
/** 批量重写角色描述（勾选的那些；空数组 = 全部）。 */
handle('flow:regenCharacterProfiles', async (id, characterIds, note) => {
  const emit = (o) => { try { win?.webContents.send('progress', { ...o, phase: 'character' }) } catch { /* 窗口没了 */ } }
  return runAbortable((signal) => flow.regenerateCharacterProfiles(id, characterIds ?? [], note ?? '', { signal, onProgress: emit }))
})
/**
 * 把一个角色卡复制成新形态（如「男装」→「女装」）。
 * 名字不变（台词/分镜的绑定靠名字），只给 form 打标记，视图留空等出图。
 */
handle('flow:duplicateCharacterForm', async (id, characterId, form) => flow.duplicateCharacterAsForm(id, characterId, form))
/**
 * 跨形态保脸迁移：把同名多形态卡混在一起的 lookEn 拆成「身份锚 + 形态增量」。
 * 存量项目必须跑一次，否则老卡片继续走旧字段 → 脸还是散的。
 */
/**
 * 「有多形态但还没拆身份锚」的角色统计（只读，不花额度、不改文件）。
 * 角色标签页靠它打角标、打开项目时靠它决定要不要提示一次。
 */
handle('flow:pendingFormIdentities', async (id) => {
  const p = await store.readProject(id)
  return cards.pendingFormIdentityStats(p.characters ?? [])
})
handle('flow:migrateFormIdentities', async (id, opts) => {
  const emit = (o) => { try { win?.webContents.send('progress', { ...o, phase: 'migrate' }) } catch { /* 窗口没了 */ } }
  return flow.migrateFormIdentities(id, { ...(opts ?? {}), onProgress: emit })
})

/**
 * 通读整本小说，抽出原著里真实写到的角色，建卡。
 *
 * 为什么要有这个入口：从大纲拿角色是「模型看摘要后的概括」，
 * 会漏掉只在少数章节出现的配角。直接读正文才贴原著。
 * 分批跑，进度走 progress 通道（phase='extract'）。
 */
handle('flow:extractCharacters', async (id, opts) => {
  const emit = (o) => {
    try { win?.webContents.send('progress', { ...o, phase: 'extract', phase2: 'characters' }) } catch { /* 窗口没了 */ }
  }
  return runAbortable((signal) => flow.extractCharactersFromNovel(id, { ...(opts ?? {}), signal, onProgress: emit }))
})

/**
 * 断点：长任务撞上「没额度」会暂停并落盘进度，这里给界面读。
 * 返回所有 status='paused' 的任务（软件重开后靠它提示「上次有个任务没跑完」）。
 */
handle('flow:taskState', async (id) => taskState.listPausedTasks(id))
/** 用户主动放弃这个断点：连批级缓存一起删掉。 */
handle('flow:clearTask', async (id, kind) => {
  taskState.clearTaskState(id, kind)
  return true
})
/** 渲染层批量任务撞额度暂停：把断点写进盘（重启软件后暂停条还在）。 */
handle('flow:taskStateWrite', async (id, kind, state) => taskState.writeTaskState(id, kind, state))

/**
 * 思考强度的选项表 + 每家认哪几档。
 *
 * 放在主进程而不是各写一份在渲染层：短剧页和小说页都要画同一个下拉，
 * 两份表早晚会漂 —— 到时候「小说里能选最高、短剧里选不了」这种 bug
 * 找起来最费劲。真相只在 core/reasoning.js 一处。
 */
handle('llm:reasoningEfforts', async () => ({
  efforts: reasoning.EFFORTS,
  support: reasoning.SUPPORT,
  // 实测结果：`<通道>|<模型>` → 认哪几档。界面优先读它，没测过的才退回 support。
  measured: reasoning.measuredMap(),
  // 随包发出的模型目录（抄自 DSH 的 pi-ai catalog）+ 目录外模型的保守猜测。
  // 这一层是「装了就有」的 —— 不用联网、不用花额度。
  catalog: reasoning.catalogMapForUI(),
}))

/**
 * 实测一个模型认哪几档思考强度。
 *
 * 为什么必须能单档触发：一档一次请求，六档就是六次。用户往往只想确认
 * 「最高到底认不认」，不该逼他把六次都花掉。传 only 就只测那几档。
 *
 * 结果写进 config.modelTraits，跟「会不会思考」的实测住在同一条记录里。
 */
handle('llm:probeEfforts', async (providerId, model, only) => {
  const emit = (o) => {
    try { win?.webContents.send('progress', { ...o, phase: 'probe', phase2: 'efforts' }) } catch { /* 窗口没了 */ }
  }
  return effortProbe.probeModelEfforts(providerId, model, {
    only: Array.isArray(only) && only.length ? only : undefined,
    onProgress: emit,
  })
})

/**
 * 测「这个模型会不会先思考再回答」。
 *
 * 判定方法（前两版都被证伪，这版才立住）：
 *   不猜名字、不看正文长相，直接读 API 自己回的推理字段 ——
 *   OpenAI 兼容端点是 choices[0].message.reasoning_content，
 *   Responses 端点是 output[] 里 type=reasoning 的那条。
 *   有且非空就是铁板钉钉的思考型。
 * 详见 core/model-probe.js 顶部的注释。
 */
handle('llm:probeThinking', async (providerId, model) => probe.probeModelThinking(providerId, model))

/** 一次体检：每个就绪通道只测它当前选中的那个模型（图快）。 */
handle('llm:probeAllThinking', async () => probe.probeAllModels())

/** 一个通道的全部模型都测一遍（慢，但用户要的就是「哪些是思考模型」的完整名单）。 */
handle('llm:probeProvider', async (id) => {
  const emit = (o) => {
    try { win?.webContents.send('progress', { ...o, phase: 'probe', phase2: 'models' }) } catch { /* 窗口没了 */ }
  }
  return probe.probeProviderModels(id, { onProgress: emit })
})
handle('flow:voiceProfiles', async (id, opts) => {
  const emit = (o) => {
    try { win?.webContents.send('progress', { ...o, phase: 'voice' }) } catch { /* 窗口没了 */ }
  }
  return runAbortable((signal) => flow.generateVoiceProfiles(id, { ...(opts ?? {}), signal, onProgress: emit }))
})
handle('flow:patchVoiceProfile', async (id, name, patch, form) => flow.patchVoiceProfile(id, name, patch ?? {}, form ?? ''))
handle('flow:genVoiceSample', async (id, name, opts) => {
  const emit = (o) => {
    try { win?.webContents.send('progress', { ...o, phase: 'voiceSample' }) } catch { /* 窗口没了 */ }
  }
  return runAbortable((signal) => flow.generateCharacterVoiceSample(id, name, { ...(opts ?? {}), signal, onProgress: emit }))
})
handle('flow:designVoice', async (providerId, opts) => {
  const r = await runAbortable((signal) => tts.designVoice({ providerId, ...(opts ?? {}), signal }))
  if (r?.ok && r.voiceId) {
    try {
      const label = 'AI 生成 · ' + String(opts?.prompt || '').slice(0, 14)
      tts.registerDesignedVoice(providerId, { id: r.voiceId, label })
      r.registered = true
    } catch { r.registered = false }
  }
  return r
})
handle('flow:mossChapterAudio', async (id, chapterId, opts) => {
  const emit = (o) => {
    try { win?.webContents.send('progress', { ...o, phase: 'audio-moss' }) } catch { /* 窗口没了 */ }
  }
  return runAbortable((signal) => flow.generateChapterAudiosMoss(id, chapterId, { ...(opts ?? {}), signal, onProgress: emit }))
})
handle('flow:designCharacterVoice', async (id, name, opts) => {
  const emit = (o) => {
    try { win?.webContents.send('progress', { ...o, phase: 'voiceDesign' }) } catch { /* 窗口没了 */ }
  }
  return runAbortable((signal) => flow.designCharacterVoice(id, name, { ...(opts ?? {}), signal, onProgress: emit }))
})
handle('flow:delVoiceSample', async (id, name, form) => flow.deleteCharacterVoiceSample(id, name, form ?? ''))
handle('flow:regenScript', async (id, shotId, note) =>
  runAbortable((signal) => flow.regenerateShotScript(id, shotId, note, { signal })))
handle('flow:regenLines', async (id, shotId, note) =>
  runAbortable((signal) => flow.regenerateShotLines(id, shotId, note, { signal })))
/** 台词页「生成语气」：读本章正文 + 台词 + 角色设定，逐句推断语气填进台词卡。 */
handle('flow:genLineEmotions', async (id, chapterId, opts) => {
  const emit = (o) => { try { win?.webContents.send('progress', { ...o, phase: 'lineEmotion' }) } catch { /* 窗口没了 */ } }
  return runAbortable((signal) => flow.generateLineEmotions(id, chapterId ?? '', { ...(opts ?? {}), signal, onProgress: emit }))
})
handle('flow:patchScript', async (id, shotId, patch, opts) => flow.patchShotScript(id, shotId, patch, opts))
handle('flow:patchLines', async (id, shotId, lines) => flow.patchShotLines(id, shotId, lines))
/** 剧本标签「生成台词卡」：把分镜卡上手填的心里话落成一张新台词卡（纯手动，不调 AI）。 */
handle('flow:createLinesCardFromScript', async (id, shotIds) => flow.createLinesCardFromScript(id, shotIds))
/** 台词页「删除台词」：只清台词/音频/字幕三段，镜头与图/视频保留。 */
handle('flow:clearLinesCard', async (id, shotIds) => flow.clearLinesCard(id, shotIds))
handle('flow:cardVersion', async (id, shotId, type, n) => flow.selectCardVersion(id, shotId, type, n))
/** 出图前问界面「这一镜/这批有哪些出场角色、各自能喂哪张图」。只读。 */
handle('flow:shotRefGroups', async (id, shotIds) => flow.shotRefGroupsOf(id, shotIds))
handle('flow:voiceRefGroups', async (id, shotIds) => flow.voiceRefGroupsOf(id, shotIds))
/** 出图前体检报告：只算不发，界面「角色一致性」面板用。 */
handle('flow:preflight', async (id, opts) => {
  const { runPreflight } = await import('./core/flow/preflight.js')
  return runPreflight(id, opts ?? {})
})

/**
 * 内置参考实现三能力：读项目画布 / 跑本地节点工作流 / 读方法论资源。
 * 刻意走独立 IPC，不连外部参考实现、不要 Token、不碰模型与余额。
 */
handle('flow:toonflow', async (id, opts) => {
  const { toonflowLocal } = await import('./core/flow/toonflow-local.js')
  return toonflowLocal(id, opts ?? {})
})

/** Agent 步数/自动续跑设置：设置页读它显示，也给状态栏一句话进度兜底。 */
handle('flow:agentLimits', async () => {
  const { normalizeLimits } = await import('./core/agent/continuation.js')
  return normalizeLimits(store.loadConfig(), process.env)
})

/**
 * 软件内工作区： 参考实现/ Concat 各开一个本地窗口。
 * 只加载本地页面，不连外部 MCP、不填 Token、不下载、不启外部进程。
 */
handle('workspace:open', async (kind, projectId, opts) => openWorkspaceWindow(kind, projectId, opts ?? {}))

/**
 * 项目画布：读结构 / 存覆盖层 / 执行一次画布动作。
 * 全部只碰本地文件，不联网、不调模型、不动余额。
 */
handle('canvas:load', async (projectId) => {
  const { loadCanvas } = await import('./core/canvas/model.js')
  return loadCanvas(projectId)
})

handle('canvas:save', async (projectId, overlay) => {
  const { writeOverlay, normalizeOverlay } = await import('./core/canvas/overlay.js')
  const ov = normalizeOverlay(overlay)
  writeOverlay(projectId, ov)
  return { ok: true, schema: ov.schema, notes: ov.notes.length, groups: ov.groups.length }
})

handle('canvas:act', async (projectId, payload) => {
  const { canvasAct } = await import('./core/canvas/actions.js')
  return canvasAct(projectId, payload ?? {})
})

/**
 * 中栏章板（画布模式）：一章一块板，卡片可摆可连，写 <project>/board.json。
 *
 * 与 canvas:* 的区别：canvas 是独立窗口的项目全景图，board 是中栏内嵌的
 * 单章工作台。两者各写各的文件，互不影响。
 */
handle('board:load', async (projectId, chapterId) => {
  const { boardLoad } = await import('./core/board/actions.js')
  return boardLoad(projectId, chapterId)
})

handle('board:act', async (projectId, payload) => {
  const { boardAct } = await import('./core/board/actions.js')
  return boardAct(projectId, payload ?? {})
})

handle('board:reseed', async (projectId, chapterId) => {
  const { boardReseed } = await import('./core/board/actions.js')
  return boardReseed(projectId, chapterId)
})

/**
 * 章板上点卡片右下角「生成」。
 *
 * 走的还是 flow 那几条真通道（出图 / 出视频 / 配音），不另造一套：
 * 生成能力只存在于这里，桥接层是只读契约。
 * 卡片上的连线已经在 boardGenPlan 里翻译成 shotId + refs + lineIndex。
 */
handle('board:gen', async (projectId, chapterId, cardId, opts) => {
  const { boardGenPlan } = await import('./core/board/actions.js')
  const plan = await boardGenPlan(projectId, chapterId, cardId)
  if (!plan.ok) return plan
  const o = opts ?? {}
  const emit = (extra) => (ev) => {
    try { win?.webContents.send('progress', { ...ev, ...extra }) } catch { /* 窗口没了 */ }
  }

  if (plan.kind === 'image') {
    // 出图有前置闸门（缺卡/空画面会拦），和主界面走同一条路。
    await preflightGate(projectId, [plan.shotId], o)
    // 板上连的角色卡就是这一镜的角色参考：plan.refs 由连线算出来，
    // 不传下去的话出图还是按分镜自带的 refCharacters 走 —— 而分镜里
    // 常常是空数组，peopleLock 会变成「no people」，连了角色也画出空镜。
    const r = await flow.generateShotImage(projectId, plan.shotId, {
      ...o,
      ...(plan.refs?.length ? { refCharacters: plan.refs } : {}),
      onProgress: emit({ phase: 'shotImage', boardCardId: cardId }),
    })
    return { ok: true, kind: 'image', shotId: plan.shotId, refs: plan.refs, cardId, result: r }
  }

  if (plan.kind === 'video') {
    // 同图片分支：板上连的角色卡要传下去，否则视频提示词只有场景、没有人物，
    // 首帧里有人但从第 2 帧起就被模型擦掉了。
    const r = await flow.generateShotVideo(projectId, plan.shotId, {
      ...o,
      ...(plan.refs?.length ? { refCharacters: plan.refs } : {}),
      onProgress: emit({ phase: 'shotVideo', boardCardId: cardId }),
    })
    return { ok: true, kind: 'video', shotId: plan.shotId, refs: plan.refs, cardId, result: r }
  }

  if (plan.kind === 'audio') {
    // 2026-12-01（用户 m01148）：音频卡连的角色卡决定这次用谁的声音源当参考音频。
    // 不传的话配音只能按台词里的 who 去找角色 —— 而画布上连的人可能和台词写的人不一致
    // （换个音色试听同一句），那条连线就等于白连。
    const r = await flow.generateShotAudio(projectId, plan.shotId, {
      ...o,
      ...(plan.refs?.length ? { refCharacters: plan.refs } : {}),
      onProgress: emit({ phase: 'shotAudio', boardCardId: cardId }),
    })
    return { ok: true, kind: 'audio', shotId: plan.shotId, refs: plan.refs, cardId, result: r }
  }

  return { ok: false, say: `章板不认这种卡：${plan.kind}`, code: 'reject' }
})

/**
 * 画布双击 → 回主界面定位到某一项。
 *
 * 画布是独立窗口，它自己没有「编辑」能力（只有摆位置）。要改内容必须回主窗口，
 * 而人此时看到的是画布 —— 不给一条跳回去的路，就得自己关窗、找项目、翻标签。
 *
 * 主窗口可能被最小化、被别的窗口盖住、或者压根没开（理论上不会，但不赌）：
 * 先 restore + show + focus，再把目标推给它的渲染进程。
 * 推送用独立通道 main:focusTarget，不挤 progress 那条（那条被进度条独占）。
 */
handle('main:focus', async (projectId, target) => {
  if (!win || win.isDestroyed()) throw new Error('主界面没开着，先把许愿台主窗口打开')
  if (win.isMinimized()) win.restore()
  if (!win.isVisible()) win.show()
  win.focus()
  const payload = { projectId: String(projectId || ''), ...(target && typeof target === 'object' ? target : {}) }
  try {
    win.webContents.send('main:focusTarget', payload)
  } catch {
    throw new Error('主界面还没准备好，稍等一下再双击')
  }
  return { ok: true, say: '已切到主界面', target: payload }
})

/**
 * 白模预演台：读台子 / 存台子 / 拍一张 / 收下编码好的预演片。
 *
 * 出片的重活全在渲染进程（three 渲染 + WebCodecs 逐帧编码），主进程只负责
 * 把字节落到项目的 images/ 或 videos/ 里。这样主进程不会被 3D 拖住，
 * 也避免在 Node 侧再装一套 GL。
 */
handle('stage:load', async (projectId) => {
  const [{ readStage }, store] = await Promise.all([
    import('./core/stage/store.js'),
    import('./core/store.js'),
  ])
  const r = readStage(projectId)
  let title = ''
  try {
    title = store.readProject(projectId).title || ''
  } catch {
    // 项目读不到就只回台子，界面照常能开
  }
  return { ok: true, ...r, title }
})

/**
 * 按这一章的分镜摆一台白模。
 *
 * 只算不写：把场景和方案算好交回渲染进程，由它决定是「直接铺上去」还是
 * 「问一句要不要覆盖现有的台子」。写盘还是走 stage:save，路径只有一条。
 */
handle('stage:fromChapter', async (projectId, chapterId, opts) => {
  const [{ stageFromChapter }, store] = await Promise.all([
    import('./core/stage/from-chapter.js'),
    import('./core/store.js'),
  ])
  const p = store.readProject(projectId)
  const r = stageFromChapter(p, chapterId, opts ?? {})
  // 算不出来就抛：handle() 会包成 {ok:false, error}，渲染层只需看一层
  if (!r.ok) throw new Error(r.error)
  return { scene: r.scene, plan: r.plan, stats: r.stats }
})

handle('stage:save', async (projectId, payload) => {
  const { writeStage, normalizeStage } = await import('./core/stage/store.js')
  const stage = normalizeStage(payload)
  writeStage(projectId, stage)
  return {
    ok: true,
    schema: stage.schema,
    objects: stage.scene.objectList.length,
    frames: stage.plan.cameraFrames.length,
    duration: stage.plan.duration,
  }
})

/** 拍一张：把 dataURL 落成 characters/ 下的 png，并在项目里留个记录。 */
handle('stage:shot', async (projectId, payload) => {
  const { subDir, readProject, writeProject } = await import('./core/store.js')
  const raw = String(payload?.dataUrl || '')
  const m = /^data:image\/(png|jpeg);base64,(.+)$/.exec(raw)
  if (!m) throw new Error('截图数据不对，没能存下来')
  const ext = m[1] === 'jpeg' ? 'jpg' : 'png'
  const dir = subDir(projectId, 'images')
  const stamp = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14)
  // name 来自渲染进程，必须当不可信输入处理：`../../x` 这种会把图写到 images/ 外面。
  // 和 stage:encode 用同一套收敛（只留字母数字下划线点横线，且不许出现 `..` 段）。
  const rawName = String(payload?.name || 'stage').replace(/[^\w.\-]/g, '_').replace(/\.{2,}/g, '_')
  const name = `${rawName || 'stage'}-${stamp}.${ext}`
  const file = path.join(dir, name)
  await fs.writeFile(file, Buffer.from(m[2], 'base64'))

  // 记进项目：预演台的取景图是「参考用的」，不占镜头的版本号
  try {
    const p = readProject(projectId)
    if (!Array.isArray(p.stageShots)) p.stageShots = []
    p.stageShots.push({ file, at: new Date().toISOString() })
    if (p.stageShots.length > 60) p.stageShots = p.stageShots.slice(-60)
    p.updatedAt = new Date().toISOString()
    writeProject(p)
  } catch {
    // 记录失败不影响图片已经落盘
  }
  return { ok: true, file, name }
})

/** 收下渲染进程编码好的 mp4：base64 → videos/ 下的文件。 */
handle('stage:encode', async (projectId, payload) => {
  const { subDir, readProject, writeProject } = await import('./core/store.js')
  const b64 = String(payload?.base64 || '')
  if (!b64) throw new Error('没收到视频数据')
  const dir = subDir(projectId, 'videos')
  const stamp = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14)
  const name = String(payload?.name || `stage-${stamp}.mp4`).replace(/[^\w.\-]/g, '_').replace(/\.{2,}/g, '_')
  const file = path.join(dir, name)
  await fs.writeFile(file, Buffer.from(b64, 'base64'))

  const info = {
    file,
    at: new Date().toISOString(),
    width: Number(payload?.width) || 0,
    height: Number(payload?.height) || 0,
    frames: Number(payload?.frames) || 0,
    fps: Number(payload?.fps) || 0,
    ms: Number(payload?.ms) || 0,
  }
  try {
    const p = readProject(projectId)
    if (!Array.isArray(p.stageVideos)) p.stageVideos = []
    p.stageVideos.push(info)
    if (p.stageVideos.length > 30) p.stageVideos = p.stageVideos.slice(-30)
    p.updatedAt = new Date().toISOString()
    writeProject(p)
  } catch {
    // 记录失败不影响视频已经落盘
  }
  return { ok: true, ...info }
})

/**
 * 任务中心单条删除：只删 .tasks/flow-runs.json 里那一条，项目文件一个字节不动。
 * 刻意走独立 IPC，不塞进 38 项 FLOW_ACTIONS（那是反向 MCP 的只读契约）。
 */
handle('flow:deleteRun', async (projectId, runId) => {
  const { deleteRun } = await import('./core/flow/task-center.js')
  return deleteRun(projectId, runId)
})

const preflightGate = async (id, shotIds, opts) => {
  const { preflightGate: gate } = await import('./core/flow/preflight.js')
  return gate(id, shotIds, { ...(opts ?? {}), gateMode: 'gate' })
}

handle('flow:shotImage', async (id, shotId, opts) => {
  const emit = (o) => { try { win?.webContents.send('progress', { ...o, phase: 'shotImage' }) } catch { /* 窗口没了 */ } }
  // 真出图前只拦「这一镜」的缺卡/空画面；别的章历史问题只提醒不误杀。
  await preflightGate(id, [shotId], opts)
  return runAbortable((signal) => flow.generateShotImage(id, shotId, { ...(opts ?? {}), signal, onProgress: emit }))
})
handle('flow:images', async (id, shotIds, opts) => {
  const emit = (o) => { try { win?.webContents.send('progress', { ...o, phase: 'shotImage' }) } catch { /* 窗口没了 */ } }
  // 批量：先把这一批全查完再决定放不放行，避免前几镜已花钱、后几镜才发现缺卡。
  await preflightGate(id, shotIds, opts)
  // 2026-12-06：原来这里没传 onProgress，批量出图的进度条永远是 0%，
  // 用户看不出跑到第几张、也看不出卡住没有。单镜版本一直是传的，批量漏了。
  return runAbortable((signal) => flow.generateImages(id, shotIds, { ...(opts ?? {}), signal, onProgress: emit }))
})
handle('flow:shotVideo', async (id, shotId, opts) => {
  const emit = (o) => { try { win?.webContents.send('progress', { ...o, phase: 'shotVideo' }) } catch { /* 窗口没了 */ } }
  return runAbortable((signal) => flow.generateShotVideo(id, shotId, { ...(opts ?? {}), signal, onProgress: emit }))
})
handle('flow:setShotLastFrame', async (id, shotId, file) => flow.setShotLastFrame(id, shotId, file))
handle('flow:videos', async (id, shotIds, opts) => {
  const emit = (o) => { try { win?.webContents.send('progress', { ...o, phase: 'shotVideo' }) } catch { /* 窗口没了 */ } }
  // 同上：批量出视频原来没有进度回传，几十镜的队列界面一直停在 0%。
  return runAbortable((signal) => flow.generateVideos(id, shotIds, { ...(opts ?? {}), signal, onProgress: emit }))
})
handle('flow:enhanceShot', async (id, shotId, opts) => {
  const emit = (o) => { try { win?.webContents.send('progress', { ...o, phase: 'enhance' }) } catch { /* 窗口没了 */ } }
  return runAbortable((signal) => flow.enhanceShotVideo(id, shotId, { ...(opts ?? {}), signal, onProgress: emit }))
})
handle('flow:enhanceShots', async (id, shotIds, opts) => {
  const emit = (o) => { try { win?.webContents.send('progress', { ...o, phase: 'enhance' }) } catch { /* 窗口没了 */ } }
  return runAbortable((signal) => flow.enhanceShots(id, shotIds, { ...(opts ?? {}), signal, onProgress: emit }))
})
handle('flow:enhanceConfig', async () => {
  const { enhanceConf, enhanceProblems, ENHANCE_TARGETS, ENHANCE_MODELS } = await import('./core/enhance.js')
  return { conf: enhanceConf(), problems: enhanceProblems(), targets: ENHANCE_TARGETS, models: ENHANCE_MODELS }
})
handle('flow:shotAudio', async (id, shotId, opts) => {
  const emit = (o) => { try { win?.webContents.send('progress', { ...o, phase: 'shotAudio' }) } catch { /* 窗口没了 */ } }
  return runAbortable((signal) => flow.generateShotAudio(id, shotId, { ...(opts ?? {}), signal, onProgress: emit }))
})
handle('flow:audios', async (id, shotIds, opts) => {
  const emit = (o) => { try { win?.webContents.send('progress', { ...o, phase: 'shotAudio' }) } catch { /* 窗口没了 */ } }
  // 同上：批量配音原来没有进度回传。
  return runAbortable((signal) => flow.generateAudios(id, shotIds, { ...(opts ?? {}), signal, onProgress: emit }))
})
// ------------------------------------------------------------ 音乐通道
// 三家本机音乐服务走 LOCAL_SERVICE_CHANNELS['music:generate'] 自动启停；
// 列表 / 模型清单是只读的，不碰本地服务。
handle('music:providers', async () => music.listProviders())
handle('music:models', async (id) => music.listModels(String(id || '')))
handle('music:generate', async (projectId, opts = {}) => {
  const emit = (o) => { try { win?.webContents.send('progress', o) } catch { /* 窗口没了 */ } }
  return runAbortable((signal) => music.generate({ ...(opts || {}), projectId, onProgress: emit, signal }))
})
handle('music:list', async (projectId) => music.listMusic(projectId))
handle('music:remove', async (projectId, id) => music.removeMusic(projectId, id))

handle('flow:chat', async (id, text) => flow.sendChat(id, text))
handle('flow:clearChat', async (id) => flow.clearChat(id))

// ------------------------------------------------------------ 漫剧 Agent
// 取代中间那个聊天框：它不只是聊，它自己动手做完整条链（拆镜 → 出图 → 出视频 → 配音 → 成片）。
// 每一步都往前端推一条 agent:event，界面照着画「做到哪一步了」；要花钱的动作停下等人点头。
{
  /** 把一条事件写成一行中文，落到 项目目录/.agent/run.log —— 这就是「执行日志」，人能直接翻。 */
  const agentLogLine = (o) => {
    const t = new Date(o.at || Date.now())
    const hh = [t.getHours(), t.getMinutes(), t.getSeconds()]
      .map((n) => String(n).padStart(2, '0'))
      .join(':')
    const one = (s) => String(s ?? '').replace(/\s+/g, ' ').slice(0, 600)
    if (o.type === 'thinking') return `${hh}  想下一步`
    if (o.type === 'tool-pick') {
      const a = o.args && Object.keys(o.args).length ? `  ${one(JSON.stringify(o.args))}` : ''
      return `${hh}  动手  ${o.label || o.tool}${a}${o.thought ? `  · 他想：${one(o.thought)}` : ''}`
    }
    if (o.type === 'tool-done') return `${hh}  ${o.ok === false ? '没成' : '做成'}  ${o.tool}  ${one(o.summary)}`
    if (o.type === 'need-confirm') return `${hh}  等你点头  ${o.pending?.label || o.pending?.tool || ''}`
    if (o.type === 'reply') return `${hh}  它说：${one(o.text)}`
    if (o.type === 'error') return `${hh}  出错：${one(o.message)}`
    if (o.type === 'progress') return `${hh}  进行中  ${one(o.text || o.message)}`
    return `${hh}  ${o.type}`
  }
  const agentEmit = (id, o) => {
    // 带上项目 id：小说模式和短剧模式共用一条 agent:event 通道，前端靠它只认自己的项目
    // （不然小说 Agent 在跑时，短剧页会把它没有 who 字段的事件当成自己的步骤画出来）。
    const ev = { ...o, projectId: String(id || ''), at: Date.now() }
    agentNotificationGate.handle(ev, id)
    // 发给两处：发起这一轮的那一屏（小说模式窗口，或者短剧主窗口），
    // 以及主窗口。主窗口收到后会按 who 过滤，不是自己那位就只更状态不画。
    //
    // 之前只发主窗口：小说模式是子窗口，整轮 thinking / tool-pick / tool-done
    // 全部收不到，作者看到的是一块不动的白板 —— 这就是「像什么都没发生」。
    const targets = new Set()
    try {
      if (lastAgentWindow && !lastAgentWindow.isDestroyed()) targets.add(lastAgentWindow.webContents)
    } catch {
      /* 窗口没了 */
    }
    try {
      if (win && !win.isDestroyed()) targets.add(win.webContents)
    } catch {
      /* 窗口没了 */
    }
    for (const wc of targets) {
      try {
        wc.send('agent:event', ev)
      } catch {
        /* 那一个窗口没了，其余照发 */
      }
    }
    // 手机远程网关（2026-12-20）：同一条事件进 hub，手机订阅后按 projectId 实时收到。
    // 包一层 try：手机端任何问题都不能把电脑上的 Agent 循环带崩。
    try {
      agentHub.publish(ev)
    } catch {
      /* 忽略 */
    }
    // Agent 在章板上点生成时，进度要同时走画布那条通道 ——
    // board.js 只听 'progress' 且只认带 boardCardId 的那几条，不转一手那张卡就不会亮。
    if (o?.type === 'progress' && o.boardCardId) {
      try {
        win?.webContents.send('progress', { ...o })
      } catch {
        /* 窗口没了 */
      }
    }
    // 顺手落一行日志：界面滚过去就找不回来了，文件留着能翻。
    //
    // 2026-12-06 审计：这里原来还往 %TEMP%\manju-agent-emit.log 追加一行「探针」，
    // 注释自己写着「临时用…稳了就删」，但从来没删 —— 每发一条事件写一行，
    // 而且那个文件谁也不读、不轮转，用久了就是一块白占的垃圾。
    // 真正的执行日志是下面那份 .agent/run.log（带中文、按项目分），探针已摘掉。
    try {
      const dir = path.join(store.projectPath(id), '.agent')
      const line = agentLogLine(ev)
      storageOperations.run('agent:runLog', () => fs.mkdir(dir, { recursive: true })
        .then(() => fs.appendFile(path.join(dir, 'run.log'), `${line}\n`, 'utf8')))
        .catch((e) => console.error('[agentLog] 写日志失败：', e?.message || e))
    } catch (e) {
      console.error('[agentLog] 组装日志失败：', e?.message || e)
    }
  }
  // 同一时刻只允许一个 Agent 在跑：两个循环同时改 project.json 会互相盖掉。
  //
  // 2026-12-01 加了「暂停」。做法是给每一轮配一个 AbortController，信号一路传到
  // core/llm.js 的 fetch —— 点暂停时正在等的那次模型请求立刻断掉，不用干等它答完。
  //
  // 说清它停在哪：只中断**这一轮**。已经执行过的工具、已经写进 project.json 的章节和
  // 镜头一概不回滚（回滚等于把用户已经看到的成果也收走），历史也留着 —— 下次接着说话
  // 它能看见自己停在哪。
  // 每个项目一条独立的「正在跑」记录。
  //
  // 原来是一个全局 agentBusy：小说模式在写、转到短剧模式想同时拆镜，会被
  // 「Agent 正在做上一步」挡住 —— 两个项目本来就是两份 project.json，互不覆盖。
  // 用户 m39729 明确要「两个模式的 agent 分别同时工作」，所以按项目隔离。
  // 多会话（2026-12-21）：同一项目可以同时开多条会话，各自独立跑。
  // 运行记录按「项目 + 会话」隔离：A 会话在跑时，切到 B 会话发消息不会被「正在做上一步」挡住；
  // 同一个会话里连发两条才会被挡。事件带 sessionId，界面只把当前会话的事件画到屏幕上。
  const agentRuns = new Map() // `${projectId}::${sessionId}` -> { projectId, sessionId, ac }
  const runKey = (pid, sid) => `${String(pid || '')}::${String(sid || '')}`
  const runsOf = (pid) => [...agentRuns.values()].filter((r) => r.projectId === String(pid || ''))
  const resolveSid = async (id, sessionId) => {
    const sid = String(sessionId || '')
    if (sid) return sid
    try { return await (await getAgent()).agentActiveSession(id) } catch { return 'main' }
  }
  const emitFor = (id, sid) => (o) => agentEmit(id, { ...(o || {}), sessionId: (o && o.sessionId) || sid })
  const guarded = async (id, sid, fn, onStart) => {
    const pid = String(id || '')
    const key = runKey(pid, sid)
    agentNotificationGate.clear(pid)
    if (agentRuns.has(key)) {
      const e = new Error('这个会话的 Agent 正在做上一步，等它做完再说话（也可以切到别的会话继续）')
      // 拒掉的调用没真正开跑：runOnce 据此不推 idle（推了界面会以为正在跑的那轮结束了）。
      e.code = 'AGENT_BUSY'
      throw e
    }
    // 新的一轮从干净的取消标记开始（上一轮点过暂停会把它置位）。只清本项目。
    try { flow.resetSoftCancel(pid) } catch { /* flow 还没加载 */ }
    const ac = new AbortController()
    agentRuns.set(key, { projectId: pid, sessionId: String(sid || ''), ac })
    try { onStart?.() } catch { /* 标记失败不影响开跑 */ }
    const sig = ac.signal
    try {
      return await fn(sig)
    } catch (e) {
      // 被暂停打断的异常不该显示成「出错了」：它本来就是人让它停的。
      if (sig.aborted) return { action: 'aborted', text: '已暂停' }
      throw e
    } finally {
      const cur = agentRuns.get(key)
      if (cur && cur.ac === ac) agentRuns.delete(key)
    }
  }
  handle('flow:agentState', async (id, sessionId = '') => {
    const st = await (await getAgent()).agentState(id, String(sessionId || ''))
    // 顺手带上正在跑的会话 id，界面一进来就能把暂停按钮 / 会话条状态摆对
    return { ...st, running: runsOf(id).map((r) => r.sessionId) }
  })
  // 会话清单（按最近更新排）+ 正在跑的会话 id；切换/新建/重命名/删除见下。
  handle('flow:agentSessions', async (id) => {
    const list = await (await getAgent()).agentSessions(id)
    return { ...list, running: runsOf(id).map((r) => r.sessionId) }
  })
  handle('flow:agentSessionNew', async (id, opts = {}) => {
    await (await getAgent()).agentSessionNew(id, { title: String(opts?.title || '') })
    return (await getAgent()).agentState(id)
  })
  handle('flow:agentSessionSwitch', async (id, sessionId) => {
    await (await getAgent()).agentSessionSwitch(id, String(sessionId || ''))
    return (await getAgent()).agentState(id)
  })
  handle('flow:agentSessionRename', async (id, sessionId, title) =>
    (await getAgent()).agentSessionRename(id, String(sessionId || ''), title))
  handle('flow:agentSessionDelete', async (id, sessionId) => {
    const sid = String(sessionId || '')
    if (agentRuns.has(runKey(id, sid))) throw new Error('这个会话还在跑，先暂停再删')
    await (await getAgent()).agentSessionDelete(id, sid)
    return (await getAgent()).agentState(id)
  })
  // 2026-12-09（用户 m41136「展开还是看不到原对话」）：早先压缩是**删掉**原文、只留摘要，
  // 那些对话在 history 里已经没有了，但 `.agent-compact.json` 的每块里还存着 original。
  // 界面展开时要能把它读出来，所以开一个只读口子。
  handle('agent:compactBlock', async (id, blockId) => {
    // 直接回这一块：外层的 handle 已经包成 { ok, data }，这里再包一层会变成 data.data。
    const b = compact.expand(String(id || ''), String(blockId || ''))
    if (!b) throw new Error('没有这一块压缩记录')
    return b
  })
  // 上下文用量环（2026-12-24）：对话框右下角那个环，悬停显示「X% · A / B 上下文已使用」，
  // 点开弹出五类占比 + 可拖动的上下文容量滑杆。按当前会话的历史 + 当前文本通道的窗口估算，
  // 不假装精确到 token。
  const contextUsageOf = async (id, sessionId = '') => {
    const { estimateContextUsage, contextUsageLabel, contextWindowLabel } = await import('./core/context-usage.js')
    const { windowRangeOf } = await import('./core/context-window.js')
    const agent = await getAgent()
    const sid = String(sessionId || '')
    const st = sid ? await agent.withSession(sid, () => agent.readAgentState(id)) : await agent.readAgentState(id)
    const cfg = store.loadConfig()
    // 用这一轮真正会用的那条通道：会话选过的 providerId 优先，没选过才用全局默认。
    // 不然界面上切了模型、环还按另一个通道的窗口算（用户 2026-12-24：「我选的有 1M」）。
    const llm = store.resolveLlm(cfg, String(st?.providerId || ''))
    const catalogChars = (await import('./core/agent/tools.js')).toolCatalog({
      mode: st?.mode === 'novel' ? 'novel' : 'drama',
    }).length
    const u = estimateContextUsage({
      history: st?.history || [],
      llm,
      catalogChars,
      systemChars: 5000,
    })
    const cs = compact.status(String(id || ''))
    // parts 是给「点环弹出的明细浮层」用的五类占比；label / windowLabel 是悬停与底栏文案；
    // range 给滑杆定 min / max / step。
    return {
      ...u,
      label: contextUsageLabel(u),
      windowLabel: contextWindowLabel(u),
      range: windowRangeOf(llm),
      compactCount: Number(cs?.count) || 0,
      model: llm?.model || '',
      providerId: llm?.providerId || '',
      providerLabel: llm?.label || '',
    }
  }
  handle('agent:contextUsage', async (id, sessionId = '') => contextUsageOf(id, sessionId))
  // 浮层底部滑杆（2026-12-24）：调当前文本通道的 contextWindow，和设置页「上下文窗口」同一个字段。
  // 落盘后立刻回一份新的用量估算，界面不用再猜。
  handle('agent:setContextWindow', async (id, value, sessionId = '') => {
    const n = Math.round(Number(value))
    if (!Number.isFinite(n) || n < 4096 || n > 20000000) throw new Error('上下文容量要在 4096 到 20000000 之间')
    const cur = store.loadConfig()
    const sid = String(sessionId || '')
    const agent = await getAgent()
    const st = sid ? await agent.withSession(sid, () => agent.readAgentState(id)) : await agent.readAgentState(id)
    const llm = store.resolveLlm(cur, String(st?.providerId || ''))
    const pid = String(llm.providerId || '')
    if (!pid || !cur?.llm?.providers?.[pid]) throw new Error('没有找到当前文本模型通道')
    const p = cur.llm.providers[pid]
    const model = String(llm.model || '')
    if (model) {
      // 按模型记住（换模型不串档）。通道级 contextWindow / context / numCtx 保留给「整个通道都是这个窗口」的用法。
      p.modelContext = { ...(p.modelContext || {}), [model]: n }
    } else {
      const { context: _c, numCtx: _n, ...rest } = p
      cur.llm.providers[pid] = { ...rest, contextWindow: n }
    }
    store.saveConfig(cur)
    return contextUsageOf(id, sessionId)
  })
  handle('flow:agentLog', async (id) => {
    const dir = path.join(store.projectPath(id), '.agent')
    const f = path.join(dir, 'run.log')
    try {
      await fs.mkdir(dir, { recursive: true })
      await fs.appendFile(f, '', 'utf8') // 还没跑过就把空文件建出来，免得点开说不存在
    } catch {
      /* 建不出来也照样把路径给它 */
    }
    return f
  })
  /**
   * 跑一轮 + 收尾通知。
   *
   * 为什么要多推一条 idle：前端「暂停」按钮的恢复原本只靠 IPC 的返回值，
   * 可返回值要等 fn(sig) 真的退出才有。有些工具（出图轮询、子进程、退避重试）
   * 不理会 abort 信号，那一步能拖几分钟 —— 期间按钮一直 disabled + 「正在停…」，
   * 看着就是卡死了。所以主进程一退出这一轮就主动推 idle，前端立刻归位，
   * 不必等 IPC 那条长连接自己走完。
   */
  const runOnce = async (id, sid, fn) => {
    let started = false
    try {
      return await guarded(id, sid, fn, () => { started = true })
    } finally {
      // 被「正在做上一步」挡回去的调用根本没开跑 —— 不能推 idle：
      // 那会让界面以为正在跑的那一轮结束了（agentBusy 被清成 false、排队失效、下一条又被挡）。
      // 2026-12-20 用户报障：主对话还在跑，发消息却弹「正在做上一步」+ 队列不收。
      if (started) {
        try {
          agentEmit(id, { type: 'idle', sessionId: sid, at: Date.now() })
        } catch {
          /* 窗口没了 */
        }
      }
    }
  }
  handle('flow:agentSend', async (id, text, images = [], sessionId = '', audio = null) => {
    // 让这一轮生成吃「这本书」的提示词覆盖层：项目层 > 我的全局 > 内置。
    // 放在这里是因为主进程没有「当前项目」这个状态，而这次调用的 id 就是它。
    withPromptRoots(id)
    const sid = await resolveSid(id, sessionId)
    return runOnce(id, sid, async (signal) =>
      (await getAgent()).agentSend(id, text, { signal, images, audio, sessionId: sid, onEvent: emitFor(id, sid) }))
  })
  // pendingId 是「你点的是哪一张卡」：同一个项目可能同时开在两个窗口里，
  // 不校验的话会把另一个窗口没看过的动作放行。见 core/agent/index.js 的 agentApprove。
  // 放行后这一轮还要继续跑工具/拼提示词：和 agentSend 一样先切到这本书的提示词层。
  handle('flow:agentApprove', async (id, pendingId, sessionId = '') => {
    withPromptRoots(id)
    const sid = await resolveSid(id, sessionId)
    return runOnce(id, sid, async (signal) =>
      (await getAgent()).agentApprove(id, { signal, pendingId: String(pendingId || ''), sessionId: sid, onEvent: emitFor(id, sid) }))
  })
  handle('flow:agentSkip', async (id, pendingId, sessionId = '') => {
    withPromptRoots(id)
    const sid = await resolveSid(id, sessionId)
    return runOnce(id, sid, async (signal) =>
      (await getAgent()).agentSkip(id, { signal, pendingId: String(pendingId || ''), sessionId: sid, onEvent: emitFor(id, sid) }))
  })
  // 暂停：断掉指定（默认活动）会话这一轮。没在跑就什么都不做（不是错误 —— 按钮点慢了很正常）。
  handle('flow:agentAbort', async (id, opts) => {
    const pid = String(id || '')
    const wantSid = String(opts?.sessionId || '')
    const sid = wantSid || await resolveSid(pid, '')
    const run = agentRuns.get(runKey(pid, sid)) || (!wantSid && runsOf(pid).length === 1 ? runsOf(pid)[0] : null)
    if (!run) return { stopped: false, note: '这个会话现在没有在跑的活' }
    run.ac.abort()
    // 这一轮里如果有出图/出片/配音的调用，也一起断（用户 2026-12-07：点暂停就要当场停）。
    abortRunning(pid)
    // 队列里的「立即发送」也会走这里，但它不是用户按暂停：
    // silent=true 时不推 aborted 事件，免得对话里多出一张「人按了暂停」的卡。
    if (!opts?.silent) {
      try {
        agentEmit(id, { type: 'aborted', text: '已暂停', at: Date.now(), sessionId: run.sessionId })
      } catch {
        /* 窗口没了 */
      }
    }
    return { stopped: true }
  })
  // 界面重开时要能问一句「现在是不是在跑」，否则按钮的显隐只能靠猜。
  // 传 sessionId = 只看这一条会话；传 id 不传 sessionId = 这个项目在跑的所有会话；
  // 什么都不传 = 所有项目在跑的会话（老调用方兼容）。
  handle('flow:agentBusy', async (id, sessionId = '') => {
    const pid = String(id || '')
    const sid = String(sessionId || '')
    if (pid && sid) {
      const busy = agentRuns.has(runKey(pid, sid))
      return { busy, running: busy ? [sid] : [] }
    }
    const running = pid ? runsOf(pid).map((r) => r.sessionId) : [...agentRuns.values()].map((r) => r.sessionId)
    return { busy: running.length > 0, running }
  })
  handle('flow:agentSetMode', async (id, mode) => (await getAgent()).agentSetMode(id, mode))
  handle('flow:agentSetDraftTarget', async (id, v) => (await getAgent()).agentSetDraftTarget(id, v))
  handle('flow:agentReset', async (id, sessionId = '') => {
    const sid = await resolveSid(id, sessionId)
    if (agentRuns.has(runKey(id, sid))) throw new Error('这个会话还在跑，先暂停再删记录')
    return (await getAgent()).agentReset(id, sid)
  })
  handle('flow:agentTruncate', async (id, beforeRef, sessionId = '') => {
    const sid = await resolveSid(id, sessionId)
    return (await getAgent()).agentTruncate(id, beforeRef, sid)
  })

  // ---------------- 子智能体（subagent）只读界面 ----------------
  // 主对话用 dsh_subagent_spawn 派出的子任务会落盘到 <dataRoot>/subagents/<id>.json。
  // 界面要看它们：列表 + 详情两个只读 IPC（用户 m36840：客户端里看不到子进程）。
  const subtaskDir = () => path.join(store.dataRoot(), 'subagents')
  const readSubtaskFile = async (id) => {
    const safe = String(id || '').replace(/[^\w-]/g, '')
    if (!safe) return null
    try {
      return JSON.parse(await fs.readFile(path.join(subtaskDir(), safe + '.json'), 'utf8'))
    } catch {
      return null
    }
  }
  const subtaskBrief = (t) => ({
    id: t.id, state: t.state, task: t.task, goal: t.goal, depth: t.depth,
    steps: t.steps, createdAt: t.createdAt, startedAt: t.startedAt, doneAt: t.doneAt,
    summary: t.summary || '', error: t.error || '',
    heartbeatAt: t.heartbeatAt || '',
    autoApprove: t.autoApprove === true,
  })

  /**
   * 「最后一次有动静」是什么时候。
   *
   * 为什么需要它：子任务记录只会在**跑完**时写 doneAt。进程被杀（用户重启软件、
   * 系统休眠、崩溃）时 await 永远不返回，记录就停在 state='running'，界面一直显示
   * 「跑着」—— 用户 m38528 截图问「这是真的在跑吗」，实际最后一次消息是九小时前。
   *
   * 取以下几个时间戳的最大值：
   *   ① heartbeatAt（runTask 每 30 秒写一次，进程死了就停）
   *   ② doneAt / startedAt（老记录没有心跳）
   *   ③ 车道里最后一条消息的 at（最准 —— 那是它真在思考的证据）
   */
  const STALE_MS = 10 * 60 * 1000
  const lastActivityOf = async (t) => {
    const cand = [t.heartbeatAt, t.doneAt, t.startedAt]
      .map((x) => (x ? Date.parse(x) : 0))
      .filter((n) => Number.isFinite(n) && n > 0)
    if (t.state === 'running' || t.state === 'queued') {
      try {
        const laneKey = `sub-${String(t.id)}`
        const parent = String(t.parentProject || '').trim()
        const pj = parent ? await store.readProject(parent) : null
        const h = pj?.agent?.lanes?.[laneKey]?.history
        const at = Number(h?.[h.length - 1]?.at || 0)
        if (at) cand.push(at)
      } catch { /* 读不到就只靠记录里的时间 */ }
    }
    return cand.length ? Math.max(...cand) : 0
  }

  /** 把「其实是幽灵的 running」翻成 stale —— 只改返回值，不动记录文件。 */
  const withStale = async (t) => {
    if (t.state !== 'running' && t.state !== 'queued') return t
    const last = await lastActivityOf(t)
    if (!last) return t
    const idle = Date.now() - last
    if (idle <= STALE_MS) return t
    return {
      ...t,
      state: 'stale',
      // 保留原始状态，详情页要说清「它停在 running 是因为进程没了」
      wasState: t.state,
      idleMs: idle,
      staleReason: `已经 ${Math.round(idle / 60000)} 分钟没有动静，进程应该已经不在了`,
    }
  }
  /**
   * 停掉一个还在跑的子任务。
   *
   * 子任务以前派出去就没法叫停：跑偏了只能等它自己结束，或者退出整个软件。
   * 这里接能力包的 cancel（每个任务一个 AbortController，正在等的那次模型请求会被中断，
   * 排队中的直接从队列摘掉）。已经发生的写入不撤回 —— 和主对话的「暂停」同一语义。
   */
  handle('agent:subtaskCancel', async (id) => {
    const { getBundle } = await import('./core/dsh-lite/registry.js')
    const b = getBundle('subagent')
    if (!b?.api?.cancel) throw new Error('子任务能力没注册上，停不了')
    const r = b.api.cancel(String(id || ''))
    if (r && r.ok === false) throw new Error(r.summary || '停不了这个子任务')
    return r
  })

  /**
   * 从「等你确认」处接着跑一个子任务。
   *
   * 它的待确认动作存在**自己的车道**里，主对话的确认按钮读的是主车道 ——
   * 两个槽位不同，点了也批不到它。这里让执行器回到它那条车道里批准并继续。
   */
  handle('agent:subtaskResume', async (id) => {
    const { getBundle } = await import('./core/dsh-lite/registry.js')
    const b = getBundle('subagent')
    if (!b?.api?.resume) throw new Error('子任务能力没注册上，接不下去')
    const r = b.api.resume(String(id || ''))
    if (r && r.ok === false) throw new Error(r.summary || '接不下去这个子任务')
    return r
  })

  /**
   * 清除已经结束的子任务（2026-12-24 用户要求：子智能体多了列表很碍事）。
   * 只删「已做完 / 失败 / 已停止 / 已中断」的记录；正在跑、排队、等你确认的不动。
   */
  handle('agent:subtasksClear', async (projectId) => {
    const { getBundle } = await import('./core/dsh-lite/registry.js')
    const b = getBundle('subagent')
    if (!b?.api?.clearFinished) throw new Error('子任务能力没注册上，清不了')
    const r = b.api.clearFinished(String(projectId || ''))
    if (r && r.ok === false) throw new Error(r.summary || '清除失败')
    return r
  })

  handle('agent:subtasks', async (projectId) => {
    const dir = subtaskDir()
    let names = []
    try { names = await fs.readdir(dir) } catch { return [] }
    const out = []
    for (const n of names) {
      if (!n.endsWith('.json')) continue
      const t = await readSubtaskFile(n.slice(0, -5))
      if (t) out.push(t)
    }
    const pid = String(projectId || '')
    const rows = out
      .filter((t) => !pid || String(t.parentProject || '') === pid || String(t.lineage?.parentId || '') === pid)
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    return Promise.all(rows.map(async (t) => subtaskBrief(await withStale(t))))
  })
  handle('agent:subtaskDetail', async (projectId, id) => {
    const t = await readSubtaskFile(id)
    if (!t) return { ok: false, error: '没有这条子智能体的记录：' + String(id) }
    let history = Array.isArray(t.history) ? t.history : []
    // 还活着（running / queued）：子任务现在跑在**父项目的一条车道**里
    // （project.agent.lanes['sub-<id>']，core/agent/isolate.js），不再另开临时项目。
    // 以前按标题找「子任务 xxx」那个临时项目 —— 车道化之后找不到，面板就一直 0 条，
    // 用户看到的是「跑了几个小时没动静」（用户 m37623）。
    if (t.state === 'running' || t.state === 'queued') {
      try {
        const laneKey = `sub-${String(id)}`
        const all = store.listProjects() || []
        const parent = String(t.parentProject || '').trim()
        const ordered = parent ? [all.find((pp) => pp.id === parent), ...all].filter(Boolean) : all
        for (const pp of ordered) {
          const pj = await store.readProject(pp.id)
          const lane = pj?.agent?.lanes?.[laneKey]
          if (lane?.history?.length) {
            history = lane.history.slice(-60)
            break
          }
        }
      } catch { /* 读不到就用存量 */ }
    }
    // 详情页也走同一套「幽灵 running」判定：列表说「已中断」，点进去却写「还在跑」，
    // 那种自相矛盾比不显示更糟（用户会以为换个页面它又活了）。
    const shown = await withStale(t)
    return { ok: true, task: { ...shown, history } }
  })

}

// ------------------------------------------------------------ 剪辑师 Agent
// 跟上面的漫剧 Agent 是**两个人**：状态、工具表、人设各管各的，同一时刻只跑一个。
// 它只会剪 —— 拆镜/出图/配音这些它一个都碰不到（工具表里就没有）。
{
  let editorMod = null
  const getEditor = async () => (editorMod ??= await import('./core/editor-agent/index.js'))

  // 两个 Agent 共用一把锁：同时改 project.json 会互相盖掉。
  // 暂停同制作 Agent：信号传到 fetch，点下去正在等的那次请求立刻断。
  let busy = false
  let busyAbort = null
  const guarded = async (id, fn, onStart) => {
    agentNotificationGate.clear(id, 'editor')
    if (busy) {
      const e = new Error('Agent 正在做上一步，等它做完再说话')
      e.code = 'AGENT_BUSY' // 同制作 Agent：被拒的调用不算开跑，不推 idle
      throw e
    }
    busy = true
    try { flow.resetSoftCancel(id) } catch { /* flow 还没加载 */ }
    busyAbort = new AbortController()
    const sig = busyAbort.signal
    try { onStart?.() } catch { /* 标记失败不影响开跑 */ }
    try {
      return await fn(sig)
    } catch (e) {
      if (sig.aborted) return { action: 'aborted', text: '已暂停' }
      throw e
    } finally {
      busy = false
      busyAbort = null
    }
  }

  // 事件走同一条 IPC 通道，但带 who:'editor'，前端按人分栏显示。
  const emitEditor = (id, o) => {
    const ev = { ...o, who: 'editor', projectId: o.projectId || id, at: Date.now() }
    agentNotificationGate.handle(ev, id)
    try {
      win?.webContents.send('agent:event', ev)
    } catch {
      /* 窗口没了 */
    }
    try {
      const dir = path.join(store.projectPath(id), '.editor')
      const t = new Date(ev.at)
      const hh = [t.getHours(), t.getMinutes(), t.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':')
      const one = (s) => String(s ?? '').replace(/\s+/g, ' ').slice(0, 600)
      let line = `${hh}  ${ev.type}`
      if (ev.type === 'tool-pick') line = `${hh}  动手  ${ev.label || ev.tool}${ev.thought ? `  · 他想：${one(ev.thought)}` : ''}`
      else if (ev.type === 'tool-done') line = `${hh}  ${ev.ok === false ? '没成' : '做成'}  ${ev.tool}  ${one(ev.summary)}`
      else if (ev.type === 'need-confirm') line = `${hh}  等你点头  ${ev.pending?.label || ev.pending?.tool || ''}`
      else if (ev.type === 'reply') line = `${hh}  它说：${one(ev.text)}`
      else if (ev.type === 'error') line = `${hh}  出错：${one(ev.message)}`
      else if (ev.type === 'progress') line = `${hh}  进行中  ${one(ev.message || ev.text)}`
      fs.mkdir(dir, { recursive: true })
        .then(() => fs.appendFile(path.join(dir, 'run.log'), `${line}\n`, 'utf8'))
        .catch(() => {})
    } catch {
      /* 日志写不上不挡正事 */
    }
  }

  handle('edit:editorState', async (id) => {
    withPromptRoots(id)
    return (await getEditor()).editorState(id)
  })
  // 同制作 Agent：退出这一轮就推一条 idle，别让前端按钮等 IPC 那条长连接。
  // 被「正在做上一步」拒掉的调用没开跑，不能推 idle（否则前端会以为正在跑的那轮结束了）。
  const runEditorOnce = async (id, fn) => {
    let started = false
    try {
      return await guarded(id, fn, () => { started = true })
    } finally {
      if (started) {
        try {
          emitEditor(id, { type: 'idle', at: Date.now() })
        } catch {
          /* 窗口没了 */
        }
      }
    }
  }
  // 剪辑师这一路也吃「这本书」的提示词覆盖：进/发/放行/跳过都先切到它的项目层。
  handle('edit:editorSend', async (id, text, images = []) => {
    withPromptRoots(id)
    return runEditorOnce(id, async (signal) => (await getEditor()).editorSend(id, text, { signal, images, onEvent: (o) => emitEditor(id, o) }))
  })
  handle('edit:editorApprove', async (id) => {
    withPromptRoots(id)
    return runEditorOnce(id, async (signal) => (await getEditor()).editorApprove(id, { signal, onEvent: (o) => emitEditor(id, o) }))
  })
  handle('edit:editorSkip', async (id) => {
    withPromptRoots(id)
    return runEditorOnce(id, async (signal) => (await getEditor()).editorSkip(id, { signal, onEvent: (o) => emitEditor(id, o) }))
  })
  handle('edit:editorAbort', async (id, opts) => {
    if (!busyAbort || !busy) return { stopped: false, note: '现在没有在跑的活' }
    busyAbort.abort()
    // 只断这个项目的生成任务（另一个模式可能正跑着出图，用户 m39805）
    abortRunning(id)
    if (!opts?.silent) {
      try {
        emitEditor(id, { type: 'aborted', text: '已暂停', at: Date.now() })
      } catch {
        /* 窗口没了 */
      }
    }
    return { stopped: true }
  })
  handle('edit:editorBusy', async () => ({ busy }))
  handle('edit:editorSetMode', async (id, mode) => (await getEditor()).editorSetMode(id, mode))
  handle('edit:editorSetChapter', async (id, chapterId) => (await getEditor()).editorSetChapter(id, chapterId))
  handle('edit:editorReset', async (id) => (await getEditor()).editorReset(id))
  handle('edit:editorLog', async (id) => {
    const dir = path.join(store.projectPath(id), '.editor')
    const f = path.join(dir, 'run.log')
    try {
      await fs.mkdir(dir, { recursive: true })
      await fs.appendFile(f, '', 'utf8')
    } catch {
      /* ignore */
    }
    return f
  })

  // —— 决定书（不经 Agent，界面上直接点也行）——
  // 2026-12-05 用户明确：ffmpeg 直出 mp4 那条路他自己不要了，统一走剪映。
  // 原 'edit:engineStatus'（Concat 引擎状态）与 'edit:testEngine'（Concat 自检）已删，
  // 对应 core/concat/engine.js 也整文件删掉。别再加回来。
  handle('edit:readEdl', async (id, chapterId) => {
    const p = await store.readProject(id)
    return p.edl?.[chapterId] ?? null
  })
  /**
   * 工作区「这一章有哪些镜能剪」：只读清单，给剪辑工作区看，不催成片。
   *
   * 刻意不新写一套：直接调剪辑师那支 edit_timeline，保证「工作区看到的」
   * 和「剪辑师看到的」永远是同一份事实，不会两边口径打架。
   * 只读项目文件 + probe 本地视频，不调模型、不联网、不启动外部程序。
   */
  handle('edit:timeline', async (id, chapterId) => {
    const { editorTool } = await import('./core/editor-agent/tools.js')
    const tool = editorTool('edit_timeline')
    if (!tool) throw new Error('找不到 edit_timeline 工具')
    const r = await tool.run({ projectId: id }, { chapter: chapterId })
    if (r?.ok === false || r?.error) throw new Error(r.error || r.message || '读不到这一章的镜头')
    return { ...(r?.data ?? r), text: r?.text ?? '' }
  })
  handle('edit:writeEdl', async (id, chapterId, edl) => {
    const p = await store.readProject(id)
    p.edl = p.edl && typeof p.edl === 'object' ? p.edl : {}
    p.edl[chapterId] = edl
    await store.writeProject(p)
    return p.edl[chapterId]
  })
  handle('edit:previewEdl', async (id, chapterId, edl) => {
    const { chapterShots, defaultEdl } = await import('./core/concat/render.js')
    const { validateEdl, layoutTimeline } = await import('./core/concat/edl.js')
    const p = await store.readProject(id)
    const shots = chapterShots(p, chapterId)
    const useEdl = edl ?? p.edl?.[chapterId] ?? defaultEdl(shots, chapterId)
    const check = validateEdl(useEdl, shots)
    const timeline = check.ok ? layoutTimeline(check.kept, 0.4) : []
    return { check, timeline: timeline.map((t) => ({ id: t.id, start: t.start, end: t.end, seconds: t.seconds, transition: t.transition })) }
  })
  // 'edit:renderFilm' 已删（2026-12-05）：出片只走剪映草稿，不再由 ffmpeg 拼 mp4。
  handle('edit:reviewFilm', async (id, chapterId, file) => {
    const { reviewFilm, saveReview } = await import('./core/concat/review.js')
    const { chapterShots, defaultEdl } = await import('./core/concat/render.js')
    const { validateEdl, layoutTimeline } = await import('./core/concat/edl.js')
    const p = await store.readProject(id)
    const root = store.projectPath(id)
    const rel = file || (p.films ?? []).filter((f) => f.chapterId === chapterId).at(-1)?.file || ''
    if (!rel) throw new Error('这一章还没出过成片（在剪映里导出 mp4 后，重新进这一章再审）')
    // file 是渲染层传来的，`../../x.mp4` 会指到项目目录外面去 —— 和 manju:// 用同一套边界。
    const filmAbs = projectAbs(root, rel)
    const shots = chapterShots(p, chapterId)
    const edl = p.edl?.[chapterId] ?? defaultEdl(shots, chapterId)
    const check = validateEdl(edl, shots)
    const tl = check.ok ? layoutTimeline(check.kept, 0.4) : []
    const rev = await reviewFilm(id, chapterId, filmAbs, { timeline: tl })
    await saveReview(id, chapterId, filmAbs, rev)
    return rev
  })
}

// ------------------------------------------------------------ 外部 MCP（ 参考实现本地画布等）
// 只做转发：配置里的 token 只留在主进程，界面拿到的是脱敏视图。
// 全部走动态 import —— 没用到 MCP 时不把 client.js 拉进启动链。
{
  const getMcp = async () => await import('./core/mcp/servers.js')
  handle('mcp:list', async (mode) => (await getMcp()).listServers(mode || ''))
  // 注意：'mcp:port' 的 handler 在 core/main-settings.js（返回端口数字，界面按 Number(p.data) 用）。
  // 这里不要再注册一遍 —— 重复 handle 会让主进程启动时抛 uncaughtException，
  // 后面 installSettingsHandlers 的其余通道（含 cap:list）全部注册不上。
  // 设置界面用：多带一份 resolved（这台服务的命令现在会翻成哪个真实路径、缺什么）
  handle('mcp:listDetailed', async (mode) => (await getMcp()).listServersDetailed(mode || ''))
  handle('mcp:addToonflow', async () => (await getMcp()).addToonflow())
  handle('mcp:upsert', async (input) => (await getMcp()).upsertServer(input))
  handle('mcp:remove', async (id) => (await getMcp()).removeServer(id))
  // 「添加 MCP 服务」表单交上来的草稿：整理 → 存 → 顺手把解析结果带回去，
  // 这样点完保存立刻能在卡片上看到「起不来，缺 xxx」，不用再点一次测试。
  handle('mcp:create', async (draft, mode) => {
    const m = await getMcp()
    const clean = m.normalizeDraft(draft)
    if (mode === 'drama' || mode === 'novel') {
      // 从哪个模式里加的，就归哪个模式；表单里明确选了 modes 则听表单的
      if (clean.modes === undefined) clean.modes = [mode]
    }
    m.upsertServer(clean)
    const list = m.listServersDetailed(mode || '')
    return { ok: true, servers: list, created: clean.name }
  })
  handle('mcp:resolve', async (id) => (await getMcp()).resolveInfo(id))
  handle('mcp:runtime', async () => (await getMcp()).runtimeInfo())
  handle('mcp:test', async (id) => (await getMcp()).testServer(id))
  handle('mcp:tools', async (id) => (await getMcp()).serverTools(id))
  handle('mcp:call', async (id, tool, args) => (await getMcp()).serverCall(id, tool, args))
  handle('mcp:resources', async (id) => (await getMcp()).serverResources(id))
  handle('mcp:read', async (id, uri) => (await getMcp()).serverRead(id, uri))
}

// ------------------------------------------------------------ 能力总闸（融合能力统一入口）
// 阶段 checkpoint / 任务中心、跨集身份库、review-and-repair、Skill 包、
// 图池择优、情绪配音、风格参数、轨迹/gen-log 全走 core/flow/bridge.js 的
// flowCall(action, payload)。加能力只改 bridge.js，不再动主进程与 preload。
// 动态 import：不用这些能力时不把 9 个模块拉进启动链。
{
  const getBridge = async () => await import('./core/flow/bridge.js')
  handle('flow:call', async (action, payload) => (await getBridge()).flowCall(action, payload))
  /**
   * 能力清单下拉：只给「真正需要人手动点一次」的动作。
   *
   * 任务中心那 9 个记账动作（开记录 / 记完成 / 记失败 / 续跑 …）生成链已经自动在跑了，
   * 不该再摆给人手点 —— 用户 2026-11-15 的原话就是「这些不应该在任务中心里面吗」。
   * 反向 MCP server 和 Agent 的 flow_stage 仍读整份 FLOW_ACTIONS，能力一个没少。
   */
  handle('flow:actions', async () => (await getBridge()).FLOW_ABILITY_ACTIONS)
}

// ------------------------------------------------------------ 风格
handle('styles:list', async () => styles.listStyles())
handle('styles:get', async (id) => styles.getStyle(id))
/** 风格管理页的当前配置（removed/overrides/added 三段）+ 内置原始字段，供前端编辑回显。 */
handle('styles:config', async () => ({ ...styles.getCustomStyles(), builtins: styles.builtinStyles() }))
/** 保存风格管理页改动：写盘 + 刷新内存，出图/菜单立刻用新表。 */
handle('styles:save', async (map) => {
  const patch = map && typeof map === 'object' ? map : {}
  // styles 段整体替换（不用 deepMerge）：删自定义风格要真删，深合并会残留旧 key。
  const cur = store.loadConfig()
  await store.saveConfig({ ...cur, styles: patch })
  styles.setCustomStyles(store.loadConfig()?.styles ?? null)
  return styles.getCustomStyles()
})

// 动效风格（代码动画施工说明）：只读参考索引，与出图用的「画风锁」分轴，不进 composePrompt。
handle('mgstyles:list', async (opts) => mgStyles.listMgStyles(opts ?? {}))
handle('mgstyles:get', async (id) => mgStyles.getMgStyle(id))
/** 动效风格管理页的当前用户层（removed/purged/overrides/added）+ 内置原始条目。 */
handle('mgstyles:config', async () => ({
  ...mgStyles.getCustomStyles(),
  builtins: mgStyles.builtinMgStyles(),
  series: mgStyles.mgStyleSeries(),
}))
/**
 * 保存动效风格的用户层：写 config.json 的 mgStyles 段 + 刷内存。
 * 施工说明正文由 core/mg-styles.js 写进 userdata/mg-style-docs/，不进 config.json（太大）。
 */
handle('mgstyles:save', async (map) => {
  const r = mgStyles.saveCustomStyles(map && typeof map === 'object' ? map : {})
  if (!r.ok) throw new Error(r.error || '保存动效风格失败')
  const cur = store.loadConfig()
  await store.saveConfig({ ...cur, mgStyles: r.map })
  mgStyles.setCustomStyles(store.loadConfig()?.mgStyles ?? null)
  return mgStyles.getCustomStyles()
})

// 中文画风 → 英文 tag 的译文（出图前自动翻，见 core/style-i18n.js）
handle('styles:i18n', async () => ({
  ids: styleI18n.translatedIds(),
  map: Object.fromEntries(styleI18n.translatedIds().map((id) => [id, styleI18n.translationOf(id)])),
}))
/** 前端「重新翻译」按钮：强制重翻这一套，回包 {positive, negative, at}。 */
handle('styles:retranslate', async (id) => {
  const st = styles.getStyle(id)
  if (!st) throw new Error('没有这个风格：' + id)
  return styleI18n.retranslateStyle(id, st)
})

// ------------------------------------------------------------ 配音
handle('tts:providers', async () => tts.listTtsProviders())
handle('tts:voices', async (providerId) => tts.listVoices(providerId))
handle('tts:test', async (providerId) => tts.testTts(providerId))
handle('tts:preview', async (providerId, voiceId) => tts.previewVoice(providerId, voiceId))
handle('tts:fetchVoices', async (providerId) => tts.fetchVoiceList(providerId))

// ------------------------------------------------------------ 视频 / 模型清单
handle('video:providers', async () => video.listVideoProviders())
handle('models:builtin', async (kind, providerId) => models.builtinModels(kind, providerId))
/**
 * 一批模型各自能吃几张参考图 / 几段参考音频。
 *
 * 为什么做成「一批」而不是「一个模型一次」：设置页刷模型列表时一次几十个模型，
 * 逐个问会打几十次 IPC。
 *
 * 用户在设置里手填过的覆盖值（`cfg.refCaps`）在这里合并进去 —— 上限是本机的
 * 判断，不该写死在代码里等人来改。
 */
handle('models:refCaps', async (kind, providerId, list) => {
  const cfg = store.loadConfig()
  return refCapMap({
    kind,
    providerId,
    models: Array.isArray(list) ? list : [],
    overrides: cfg.refCaps || {},
  })
})
/*
 * 2026-12-06 审计：原来这里还有一个 models:refCap（单个模型版），
 * 但渲染层从头到尾只调 models:refCaps（批量版，画布与设置页都走它），
 * 那个通道从来没被调用过。删掉，少一个没人守的门。
 */
/** 模型文件的显示名（本地 ComfyUI 用风格名而不是文件名）。 */
handle('models:nicknames', async () => modelNames.MODEL_NICKNAMES)
/**
 * 本地 ComfyUI 每个模型的「架构 + 能力」。
 *
 * 界面靠它给模型打标签、决定能不能做图生图 / 参考编辑 / ControlNet。
 * 传 files 就用这份清单（设置页刷新后手里就有），不传就读当前配置里选中的那个。
 */
handle('models:localTraits', async (files) => {
  const cfg = store.loadConfig()
  const list = Array.isArray(files) && files.length ? files : [cfg.image.providers?.comfyui?.model].filter(Boolean)
  return image.describeLocalModels(list)
})
/** 2026-11-11 生图生态：给设置页的多选栏列「当前所选模型已装的生态」。 */
handle('image:ecosystems', async (modelFile) => {
  return image.ecosystemsForModel(modelFile)
})

handle('models:fetch', async (kind, providerId) => {
  const cfg = store.loadConfig()
  const block = kind === 'llm' ? cfg.llm : kind === 'image' ? cfg.image : kind === 'video' ? cfg.video : cfg.tts
  const p = block?.providers?.[providerId]
  if (!p) return { ok: false, reason: '没有这个通道' }
  const r = await models.fetchModels(kind, providerId, p.apiKey, p.baseUrl, p.launchPath, { proxy: p.proxy })
  // 刷新按钮拿到的就是「服务商现在有什么」，顺手落缓存 ——
  // 免得下次进设置又退回已经下线的内置清单。
  if (r?.ok && Array.isArray(r.models) && r.models.length) {
    store.patchConfig({ modelLive: { [`${kind}:${providerId}`]: { ids: r.models, meta: r.meta || {}, at: Date.now(), ok: true } } })
  }
  return r
})
/**
 * 探活：问服务商现在还认哪些模型（只打 /models，不花 token）。
 * 进设置页会调一次（10 分钟内走缓存），「刷新模型清单」按钮走 force。
 */
/** 哪些模型免费（账号型渠道）。界面用它给模型下拉标「（免费）」后缀。 */
handle('models:free', async () => accountChannels.allFreeModels())
/** 把最新的实时清单快照推给窗口：设置页 / 模型下拉靠它自动刷新（不用重启）。 */
function broadcastLiveModels() {
  try {
    win?.webContents.send('models:live', modelLive.liveSnapshot())
  } catch { /* 窗口没开就算了，下次打开会重新读快照 */ }
}
/**
 * 本机网关（magpie）账本一变：把 magpie 这一家所有通道强制重探一遍，再广播快照。
 * 用户改路由 / 加减供应商后不用重启，设置页和模型下拉当场变。
 * 串行排队，避免连续保存触发多轮并发探测。
 */
let magpieProbeChain = Promise.resolve()
function probeMagpieNow() {
  magpieProbeChain = magpieProbeChain
    .then(async () => {
      const cfg = store.loadConfig()
      for (const k of ['llm', 'image', 'video']) {
        const ids = Object.keys(cfg?.[k]?.providers || {}).filter((id) => /^magpie($|-)/i.test(id))
        for (const pid of ids) {
          await modelLive.probeModels({ force: true, kind: k, providerId: pid }).catch(() => null)
        }
      }
      broadcastLiveModels()
    })
    .catch(() => {})
  return magpieProbeChain
}
handle('models:probeLive', async (opts) => {
  const r = await modelLive.probeModels(opts || {})
  broadcastLiveModels()
  return r
})
/** 实时清单的快照，界面取模型列表时优先用它。 */
handle('models:liveSnapshot', async () => modelLive.liveSnapshot())

// ── magpie 路由账本（2026-11-21）─────────────────────────────────────────
// 网关的 /v1/models 只给“当前会话看得见”的 4 条 group，用户新建的组（免费图片）不在里面。
// 所以改读 magpie 自己的 providers.json，并盯着它变 —— 用户在 magpie 里保存即生效。
handle('magpie:bridgeStatus', async () => magpieBridge.bridgeStatus())
/** 立刻读一次（正常不需要：文件变了会自己推过来）。 */
handle('magpie:routes', async (kind) => magpieBridge.groupsFor(kind === 'image' ? 'image' : 'chat'))

magpieBridge.watchGroups(() => {
  try {
    win?.webContents.send('magpie:routes', {
      status: magpieBridge.bridgeStatus(),
      chat: magpieBridge.groupsFor('chat').groups?.map((g) => ({ id: g.key, name: g.name })) || [],
      image: magpieBridge.groupsFor('image').groups?.map((g) => ({ id: g.key, name: g.name })) || [],
    })
  } catch { /* 窗口没开也照旧盯着，下次打开再读一次 */ }
  // 账本一变就重探 magpie 的所有通道并把新清单推给界面（2026-12-24）：
  // 改路由 / 加删供应商不用重启。隔 1.5 秒再补探一次 —— 网关自己重读账本可能慢半拍。
  setTimeout(() => { void probeMagpieNow() }, 350)
  setTimeout(() => { void probeMagpieNow() }, 1600)
})
handle('video:test', async (providerId) => video.testVideo(providerId))

handle('test:ffmpeg', async () => {
  const p = await assemble.findFfmpeg()
  return { ok: Boolean(p), path: p }
})
handle('test:tts', async () => {
  const p = await tts.findPython()
  return { ok: true, path: p }
})
/** 最近一次审片结果（只读，给界面显示历史）。跑审片已并进 edit:run。 */
handle('vision:reviewList', async (id, chapterId) => {
  const p = store.readProject(id)
  return (p.visualReviews ?? []).filter((x) => x.chapterId === chapterId)
})

// ------------------------------------------------------------ 字幕卡
/** 一镜的 SRT 文件位置 + 内容（磁盘上的那份）。 */
handle('subtitle:read', async (id, shotId) => {
  const p = store.readProject(id)
  const shot = (p.shots ?? []).find((s) => s.id === shotId)
  if (!shot) throw new Error(`没有这一镜：${shotId}`)
  // 字幕跟着章节走：subtitles/C01/S01.srt（镜头没标章节的老数据仍是一级目录）
  const shotChap = String(shot.chapterId || (p.chapters?.length === 1 ? p.chapters[0].id : '') || '').trim()
  const rel = shot.subtitleSrt || subtitles.srtRelPath(shotId, shotChap)
  const abs = path.join(store.projectPath(p.id), rel)
  let text = ''
  try { text = await fs.readFile(abs, 'utf8') } catch { text = '' }
  return {
    shotId,
    rel,
    exists: Boolean(text),
    srt: text,
    cues: shot.subtitleCard?.cues ?? [],
    source: shot.subtitleCard?.source ?? '',
    at: shot.subtitleCard?.at ?? '',
  }
})
/** 生成一镜 / 一章的字幕卡，并落盘 subtitles/<镜号>.srt */
handle('subtitle:regen', async (id, shotId) => subtitles.regenSubtitleCard(id, shotId, { force: true }))
handle('subtitle:regenChapter', async (id, chapterId, opts) => {
  const emit = (o) => { try { win?.webContents.send('progress', { ...o, phase: 'subtitle' }) } catch { /* 窗口没了 */ } }
  return subtitles.regenChapterSubtitles(id, chapterId, { ...(opts ?? {}), force: true, onProgress: emit })
})
/** 改 / 加 / 删一条字幕 */
handle('subtitle:patchCue', async (id, shotId, index, patch) => subtitles.patchCue(id, shotId, index, patch ?? {}))
handle('subtitle:addCue', async (id, shotId, cue) => subtitles.addCue(id, shotId, cue ?? {}))
handle('subtitle:deleteCue', async (id, shotId, index) => subtitles.deleteCue(id, shotId, index))
/** 四个本地服务的真实状态（一律按端口真探）。 */
handle('localServices:list', async () => localServices.listServices())
/** 起一个（传 waitMs=0 就只拉起不等）。 */
handle('localServices:start', async (id, opts) => localServices.startService(id, opts ?? {}))
/** 停一个（按端口反查 PID）。 */
handle('localServices:stop', async (id) => localServices.stopService(id))
/** 全部启动 / 全部关闭。 */
handle('localServices:startAll', async (opts) => localServices.startAll(opts ?? {}))
handle('localServices:stopAll', async () => localServices.stopAll())
/**
 * 用户自己加的本地服务 / 模型。
 *
 * 加和删都直接落 config（customServices / extraModels），没有「先存草稿再保存」这一步 ——
 * 这些是设置项，不是文档，点保存就该立刻生效，否则用户关掉抽屉就白填了。
 */
handle('localServices:addCustom', async (payload) => localPaths.addCustomService(payload ?? {}))
handle('localServices:removeCustom', async (id) => localPaths.removeCustomService(id))
handle('localServices:addModel', async (payload) => localPaths.addModel(payload?.serviceId, payload ?? {}))
handle('localServices:removeModel', async (payload) => localPaths.removeModel(payload?.serviceId, payload?.key))
handle('localServices:setCmd', async (payload) => localPaths.setCmd(payload?.serviceId, payload?.cmd))

// ------------------------------------------------------ 本地路径（开源可配）
/**
 * 每个服务有哪些路径槽位。
 *
 * 返回 [{ id, label, slots: [{service, key, label, hint, value, from, exists}] }]。
 * 槽位数量由 core/local-paths.js 的 SPECS 决定（1 个安装目录 + N 个模型目录），
 * 界面照着画按钮，不在这里判断「哪个服务该有几个路径」—— 那种判断一旦写进
 * 渲染层，以后加一个模型就要改两处，早晚对不上。
 */
handle('localPaths:list', async () => {
  const out = []
  // listServices() 是 async（每个服务都要真探端口），以前这里少了 await，
  // 于是 `for (const s of Promise)` 直接抛「is not a function or its return value
  // is not iterable」—— 设置页「本地路径」整块打不开。
  for (const s of await localServices.listServices()) {
    const slots = localPaths.slotsFor(s.id)
    if (!slots.length) continue
    out.push({ id: s.id, label: s.label, cloud: Boolean(s.cloud), slots })
  }
  // Tela 是按需启动的 CLI 引擎，不是常驻端口服务；仍把它的路径槽显示在本地路径设置页。
  if (!out.some((s) => s.id === 'tela')) {
    const slots = localPaths.slotsFor('tela')
    if (slots.length) out.push({ id: 'tela', label: 'Tela（MiniMax H3）', cloud: false, slots })
  }
  return out
})

/** 写一个槽位。value 传空串就是「清掉，回到自动推导」。 */
handle('localPaths:set', async (id, key, value) => localPaths.setPath(id, key, value))

/**
 * 选一个文件夹填进某个槽位。
 *
 * 复用 project:pickRoot 的替身约定（MANJU_TEST_PICK_DIR）：原生对话框是系统
 * 模态框，自动化点不到也喂不进返回值。平时不设这个环境变量，行为与生产一致。
 * 只返回路径，不落配置 —— 落盘交给 localPaths:set，这样用户点了取消不会
 * 留下半个改动。
 */
handle('localPaths:pick', async (payload) => {
  const fakeDir = process.env.MANJU_TEST_PICK_DIR
  if (fakeDir) return { canceled: false, dir: String(fakeDir) }
  const r = await dialog.showOpenDialog(win, {
    title: payload?.title || '选一个文件夹',
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: payload?.defaultPath || undefined,
  })
  if (r.canceled || !r.filePaths.length) return { canceled: true }
  return { canceled: false, dir: r.filePaths[0] }
})

/**
 * 选一个「文件」（不是文件夹）—— 给「添加 MCP 服务」里那个「从已装的文件里选」用。
 *
 * 为什么不能复用 localPaths:pick：那边写死 openDirectory，选不了 .exe / .js / .py。
 * 也正因为要选的是可执行文件，返回里除了路径还带一份 `kind`，界面可以据此
 * 自动补好 command/args（选到 .exe 就是命令本身，选到 .js 就是 node + 这个路径）。
 *
 * 自动化同样认 MANJU_TEST_PICK_FILE，理由跟上面那个替身一样。
 */
handle('localPaths:pickFile', async (payload) => {
  const fake = process.env.MANJU_TEST_PICK_FILE
  if (fake) return { canceled: false, file: String(fake), name: path.basename(String(fake)) }
  const filters = Array.isArray(payload?.filters) && payload.filters.length
    ? payload.filters
    : [
        { name: '可执行文件 / 脚本', extensions: process.platform === 'win32' ? ['exe', 'cmd', 'bat', 'js', 'mjs', 'cjs', 'py'] : ['js', 'mjs', 'cjs', 'py', 'sh'] },
        { name: '全部文件', extensions: ['*'] },
      ]
  const r = await dialog.showOpenDialog(win, {
    title: payload?.title || '选一个文件',
    properties: ['openFile'],
    filters,
    defaultPath: payload?.defaultPath || undefined,
  })
  if (r.canceled || !r.filePaths.length) return { canceled: true }
  const f = r.filePaths[0]
  return { canceled: false, file: f, name: path.basename(f) }
})

/**
 * 全盘扫一遍，把各服务的安装目录/模型目录找出来。
 *
 * 扫描本身可能要几十秒，进度一路 send 给界面（不然用户以为卡死了）。
 * 只扫不写 —— 写不写由用户决定（applyScan 默认不覆盖已填的值）。
 */
handle('localPaths:scan', async (opts) => {
  const o = opts ?? {}
  const r = await localPaths.scanAll({
    maxDepth: o.maxDepth,
    budgetMs: o.budgetMs,
    ids: o.ids,
    onProgress: (p) => {
      try {
        win?.webContents.send('localPaths:scanProgress', p)
      } catch {
        /* 窗口没了就算了 */
      }
    },
  })
  // 把结果翻成「哪个服务的哪个槽位填什么」，界面不用再懂 results 的形状
  const rows = []
  for (const [id, slots] of Object.entries(r.results || {})) {
    const spec = localPaths.specOf(id)
    const label = spec?.label || id
    for (const [key, value] of Object.entries(slots || {})) {
      const slot = (localPaths.slotsFor(id) || []).find((s) => s.key === key)
      rows.push({ id, label, key, slotLabel: slot?.label || key, value })
    }
  }
  return { scanned: r.scanned, timedOut: r.timedOut, ms: r.ms, rows, results: r.results }
})

/** 把扫描结果写进配置。overwrite=false（默认）时不覆盖已经填好的值。 */
handle('localPaths:applyScan', async (results, overwrite) =>
  localPaths.applyScan(results ?? {}, { overwrite: Boolean(overwrite) }),
)

/**
 * 不是常驻服务、但也有路径要配的那几项（超分 / 转录 / 配音参考音频 / 豆包 / Python）。
 *
 * 为什么单独列：它们不在「本地服务」那张表里（不占端口、没有启停），
 * 可它们的路径一样是写死过的。用户要改它们就得有地方点，不能只藏在
 * config.json 里等人去翻。
 */
handle('localPaths:extras', async () => {
  const inService = new Set(localServices.serviceIds())
  const out = []
  for (const id of localPaths.allSpecIds()) {
    if (inService.has(id)) continue
    const spec = localPaths.specOf(id)
    const slots = localPaths.slotsFor(id)
    if (!spec || !slots.length) continue
    out.push({ id, label: spec.label || id, hint: spec.home?.hint || '', slots })
  }
  return out
})

/** 还没配安装目录的服务 —— 设置页据此提示「先设路径」。 */
handle('localPaths:missing', async () => localPaths.missingHomes())

// ------------------------------------------------------------ 分析 / 质检
/** 转录：一镜的配音读成带时间戳的文字。只读，不改台词卡。 */
handle('transcribe:status', async () => {
  const st = await transcribe.transcribeStatus()
  // 顺便报一下模型实际大小 —— 「tiny」这个名字早就不准了（里面放的是 medium 权重），
  // 说大小比说名字诚实。
  try {
    const p = path.join(st.modelDir, 'model.bin')
    const sz = (await fs.stat(p)).size
    st.modelSizeMb = Math.round(sz / 1024 / 1024)
  } catch { st.modelSizeMb = 0 }
  return st
})
/**
 * 把某一镜的配音转成文字。
 * 传 persist=true 才把时间戳写回台词卡（默认只看一眼，不动东西）。
 */
handle('transcribe:shot', async (id, shotId, opts) => {
  const p = store.readProject(id)
  const root = store.projectPath(p.id)
  const shot = (p.shots ?? []).find((s) => s.id === shotId)
  if (!shot) throw new Error(`没有这一镜：${shotId}`)
  const v = shot.audio?.versions?.length
    ? (shot.audio.versions.find((x) => x.n === shot.audio.current) || shot.audio.versions.at(-1))
    : null
  const rel = v?.file
  if (!rel) throw new Error('这一镜还没有配音，先配出音再来转录')
  const abs = path.join(root, rel)
  const c = store.loadConfig()
  const r = await transcribe.transcribe(abs, {
    language: opts?.language || c.transcribe?.language || 'zh',
    signal: opts?.signal,
  })
  const aligned = transcribe.alignToLines(shot.lines ?? [], r.segments)
  // 默认不落盘：先让人看「念出来到底是什么」，确认再写。
  if (opts?.persist) {
    p.shots = (p.shots ?? []).map((s) => (s.id === shotId
      ? {
        ...s,
        lines: aligned.lines,
        transcript: { at: new Date().toISOString(), segments: r.segments, srt: r.srt },
      }
      : s))
    store.writeProject(p)
  }
  return {
    shotId,
    language: r.language,
    duration: r.duration,
    segments: r.segments,
    srt: r.srt,
    lines: aligned.lines,
    unmatched: aligned.unmatched,
    persisted: Boolean(opts?.persist),
  }
})

// ------------------------------------------------------------ 语音输入（2026-12-25）
/** 「转文字」键的状态：本地 whisper 通不通、云端转写配没配、转写完是否自动发送。 */
handle('voice:status', async () => asrCore.asrStatus())
/**
 * 把输入框录的 WAV 转成文字（本地优先、云端兜底，见 core/asr.js）。
 * payload: { dataBase64, mimeType?, name?, language? } → { text, via, ms, localError?, durationSec, autoSend }
 */
handle('voice:transcribe', async (payload = {}) => {
  const encoded = String(payload?.dataBase64 || '')
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('语音数据无效，请重新录一次')
  if (encoded.length > Math.ceil((16 * 1024 * 1024 * 4) / 3) + 8) throw new Error('语音太长（超过 16 MB），录短一点')
  const bytes = Buffer.from(encoded, 'base64')
  const probe = voiceAudioStore.probeWav(bytes)
  if (!probe) throw new Error('语音格式不对：只接受 WAV 录音，请重新录一次')
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'manju-voice-'))
  try {
    const wav = path.join(tmpDir, 'voice.wav')
    await fs.writeFile(wav, bytes)
    const r = await asrCore.transcribeAudio(wav, { language: payload?.language || undefined })
    return { ...r, durationSec: probe.durationSec, autoSend: asrCore.asrConfig().autoSend }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
})

/** 节拍分析：读音轨算 BPM 与拍点。 */
handle('media:beats', async (id, relPath, opts) => {
  const p = store.readProject(id)
  const root = store.projectPath(p.id)
  const abs = projectAbs(root, relPath)
  return mediaCheck.analyzeBeats(abs, opts ?? {})
})
/** 成片体检：黑场 / 冻结 / 静音 / 爆音 / 时长。 */
handle('media:check', async (id, relPath, opts) => {
  const p = store.readProject(id)
  const root = store.projectPath(p.id)
  const abs = projectAbs(root, relPath)
  return mediaCheck.qualityCheck(abs, opts ?? {})
})

// ------------------------------------------------------------ 成片
/** 跑一遍剪辑通道：先看画面，再排剪（同一次调用里的两段）。只出建议，不动文件。 */
handle('edit:run', async (id, chapterId, opts) => {
  const emit = (o) => { try { win?.webContents.send('progress', { ...o, phase: 'edit-channel' }) } catch { /* 窗口没了 */ } }
  return editChannels.runChannel(id, chapterId, { ...(opts ?? {}), onProgress: emit })
})
/** 剪辑通道的供应商 + 视觉型号清单（设置页先选供应商再选模型）。 */
handle('edit:providers', async () => editChannels.listEditProviders())
/** 当前剪辑通道的状态（能不能跑）。 */
handle('edit:status', async () => editChannels.channelStatus())
/**
 * 按配音自动收镜：逐镜测配音实际说了多久，把镜头尾巴收掉。
 *
 * 只算、不写盘、不动任何文件 —— 返回一份 EDL 给界面看。
 * 界面确认之后把它塞进「导剪映草稿」的 edl 参数，写出来的草稿就是收过的。
 *
 * 为什么只收尾巴不收开头：配音在剪映草稿里是从每一镜的第 0 秒落轨的
 * （core/jianying/planner.js:274 `start: t.start`），剪开头会让画面往前跳、
 * 声音留在原处 —— 那不是节奏，是声画不同步。详见 core/concat/auto-edit.js。
 */
handle('edit:autoEdl', async (id, chapterId, opts) => {
  const { trimToVoiceEdl } = await import('./core/concat/auto-edit.js')
  const emit = (o) => { try { win?.webContents.send('progress', { ...o, phase: 'silence' }) } catch { /* 窗口没了 */ } }
  return trimToVoiceEdl(id, chapterId, { ...(opts ?? {}), onProgress: emit })
})
/**
 * 把一份剪辑建议翻成决定书（界面上「按这份剪」走这里）。
 *
 * 2026-12-06：这段计算原来在渲染层自己写了一份（renderer/app.js 的 edlFromPlan），
 * 和 core/concat/plan-edl.js 是两套代码 —— 改一处忘另一处，界面按出来的决定书
 * 和 Agent 按出来的就会不一样。现在统一走 core，渲染层只负责显示。
 */
handle('edit:edlFromPlan', async (id, planId) => {
  const { edlFromPlan } = await import('./core/concat/plan-edl.js')
  const { chapterShots } = await import('./core/concat/render.js')
  const p = store.readProject(id)
  const plan = (p.editPlans ?? []).find((x) => String(x.id) === String(planId))
  if (!plan) throw new Error(`找不到剪辑建议 ${planId}`)
  const shots = chapterShots(p, plan.chapterId)
  if (!shots.length) throw new Error('这一章还没有出好的视频，没法按建议剪')
  const built = edlFromPlan(plan, shots)
  return {
    edl: built.edl,
    keep: built.kept,
    cut: built.rows.length - built.kept,
    seconds: built.seconds,
  }
})
/**
 * 喊停「按配音自动收镜」。
 *
 * 三十镜逐镜跑 ffmpeg 要十几秒，这十几秒里原来点取消没用 —— 只能等。
 * 现在循环每镜开头看一眼这个开关，最迟一镜之后停。
 */
handle('edit:cancelAutoEdl', async () => {
  const { cancelAutoTrim } = await import('./core/concat/auto-edit.js')
  cancelAutoTrim()
  return { canceled: true }
})
/**
 * 剪辑决定书的存放方式：候选 / 落库。
 *
 * 跟小说模式的「候选 / 落库」是一套意思：
 *   候选 —— 只放在这次打开的界面里，关窗就没了。测一测、不满意不想要痕迹时用。
 *   落库 —— 写进 project.json 的 `chapters[].draftEdl`，下次打开还在。
 *
 * 落库的是**草稿**，不是正式决定书：它不会自动生效，导草稿时才真的拿去剪；
 * 也不会覆盖别人做的决定，只是让「测好的结果」熬过一次关窗。
 */
handle('edit:draftEdl', async (id, chapterId) => {
  const p = store.readProject(id)
  const ch = (p.chapters ?? []).find((c) => String(c.id) === String(chapterId))
  return { draft: ch?.draftEdl ?? null }
})
handle('edit:saveDraftEdl', async (id, chapterId, draft) => {
  const p = store.readProject(id)
  const ch = (p.chapters ?? []).find((c) => String(c.id) === String(chapterId))
  if (!ch) throw new Error('找不到这一章')
  if (draft) {
    // 只认 EDL 结构，别把界面上随手塞的东西写进项目文件
    if (!draft.edl || !Array.isArray(draft.edl.shots)) throw new Error('这份决定书不是有效格式，没有保存')
    ch.draftEdl = {
      edl: draft.edl,
      summary: String(draft.summary || ''),
      at: new Date().toISOString(),
    }
  } else {
    delete ch.draftEdl
  }
  store.writeProject(p)
  return { saved: Boolean(draft) }
})
/** 试跑：真看图一次，确认这条通道能出声（花一次视觉调用） */
handle('edit:test', async () => {
  const st = editChannels.channelStatus()
  if (!st.ok) return { ok: false, detail: st.reason }
  const c = editChannels.currentChannel()
  try {
    // 真发一张图出去，确认「这家到底认不认图」——只发文字测不出视觉能力
    let img = ''
    for (const proj of store.listProjects().slice(0, 3)) {
      const full = store.readProject(proj.id)
      for (const s of (full.shots ?? [])) {
        const v = s.image?.versions?.length
          ? (s.image.versions.find((x) => x.n === s.image.current) || s.image.versions.at(-1))
          : null
        if (v?.file) {
          const abs = path.join(store.projectPath(full.id), v.file)
          if (fsSyncExists(abs)) { img = abs; break }
        }
      }
      if (img) break
    }
    if (!img) {
      img = path.join(os.tmpdir(), 'manju-vision-test.jpg')
      const ff = await assemble.findFfmpeg()
      await new Promise((resolve, reject) => {
        import('node:child_process').then(({ execFile }) => {
          execFile(ff, ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
            '-i', 'testsrc=size=480x270:rate=1', '-frames:v', '1', img],
          { timeout: 30000, windowsHide: true }, (e) => (e ? reject(e) : resolve()))
        })
      })
    }
    const r = await vision.visionChat({
      providerId: c.providerId,
      model: c.model,
      messages: [{ role: 'user', content: '这张图里有什么？一句话，20 字内。', images: [img] }],
      maxTokens: 200,
    })
    return { ok: true, detail: `能看图：${String(r.text).replace(/\s+/g, ' ').slice(0, 80)}` }
  } catch (e) {
    return { ok: false, detail: e.message.slice(0, 200) }
  }
})
/** 读这一章已有的剪辑建议 + 换算成时间线（给「照这个剪」用）。 */
handle('edit:list', async (id, chapterId) => {
  const p = store.readProject(id)
  const plans = (p.editPlans ?? []).filter((x) => x.chapterId === chapterId)
  return plans
})
/** 删掉几张剪辑建议卡。只删建议本身，分镜/图片/视频一个都不动。 */
handle('edit:deletePlans', async (id, planIds) => editPlanner.deleteEditPlans(id, planIds))

/**
 * 现在能不能成片：有几个镜已出视频、缺几个。
 *
 * 2026-12-05 用户明确：ffmpeg 直出 mp4 那条路他自己不要了，统一走剪映。
 * 原来这里还有一个 'film:render'（拼接 → 混音 → 字幕，真出 mp4），连同
 * core/film.js 的 renderChapter 一起删掉了。别再加回来。
 * film:status 留着 —— 导剪映草稿（exportJianyingDraft）和剪辑建议（runEditPlan）
 * 都要用它判断「这一章有几个镜能剪」。
 */
handle('film:status', async (id, chapterId) => {
  const p = store.readProject(id)
  const ch = (p.chapters || []).find((c) => c.id === chapterId) || p.chapters[0]
  const all = (p.shots ?? []).filter((s) => (s.chapterId || ch?.id) === ch?.id)
  const shots = film.filmShots(p, ch?.id)
  return {
    chapterId: ch?.id,
    total: all.length,
    ready: shots.length,
    missing: all.filter((s) => !shots.some((x) => x.id === s.id)).map((s) => s.id),
    films: (p.films ?? []).filter((f) => f.chapterId === ch?.id),
  }
})

// =================================================================== 剪映草稿
/** 剪映这条路能不能用（安装目录 + 草稿目录都得找得到）。 */
handle('jianying:status', async () => jianying.availability())
/** 把这一章写成一个剪映草稿。几秒就完，不渲染不烧字幕。 */
handle('jianying:export', async (id, chapterId, opts) => {
  const emit = (o) => { try { win?.webContents.send('progress', { ...o, phase: o?.phase || 'jianying' }) } catch { /* 窗口没了 */ } }
  return jianying.exportDraft(id, chapterId, { ...(opts ?? {}), onProgress: emit })
})
/** 界面上能选哪些转场/动画/特效/滤镜/贴纸（只给免费卡）。 */
handle('jianying:catalog', async () => jianying.catalog())
/** 草稿目录里现在有哪些项目（给界面列清单）。 */
handle('jianying:list', async (override) => jianying.listDrafts(override || ''))
/** 在文件管理器里打开这个草稿。 */
handle('jianying:open', async (dir) => {
  const d = String(dir || '')
  if (!d) return { ok: false, reason: 'no-dir' }
  // 同样过闸：草稿目录正常放行，但传个 .exe 进来就不开。
  await shell.openPath(assertSafeOpenPath(d))
  return { ok: true, dir: d }
})
/**
 * 删掉一个我们自己写的草稿（只删目录，磁盘上的原视频不动）。
 *
 * 第二个参数 projectId 是后加的（2026-12-05）：只删目录会留下 project.json 里的
 * jianyingDrafts 记录，界面刷新后卡片又回来 —— 用户看到的就是「删除点了没效果」。
 */
handle('jianying:remove', async (dir, projectId) =>
  jianying.removeDraftWithRecord(String(projectId || ''), String(dir || '')))

/** 写之前的预览：会发生什么，一个字节都不落盘。 */
handle('jianying:preview', async (id, chapterId, opts) => jianying.previewDraft(id, chapterId, opts || {}))

/** 把一份草稿读回来转成 EDL（剪映里改过的时长/转场/删镜都在里面）。 */
handle('jianying:read', async (id, chapterId, dir, opts) => jianying.readDraft(id, chapterId, dir, opts || {}))

/** 已经写好的草稿，给人看的概览（含素材文件在不在）。 */
handle('jianying:describe', async (dir) => jianying.describeDraft(String(dir || '')))

/** 素材路径失效时接回去（dryRun=true 只回报要改什么）。 */
handle('jianying:relink', async (id, dir, opts) => jianying.relinkDraft(id, dir, opts || {}))

// 成片列表的删除 / 清理：渲染完一堆版本之后，磁盘会堆满十几条几十兆的 mp4
handle('film:delete', async (id, index, opts) => film.deleteFilm(id, index, opts || {}))
handle('film:cleanup', async (id) => film.cleanupFilms(id))

/**
 * 项目封面：项目列表那一栏的小缩略图。
 *
 * 不查项目数据结构（角色的 views / 分镜的 versions 各有各的形状），
 * 直接在 characters / shots 目录里找第一个图片文件 —— 名字里带版本号也没关系，
 * 反正只要一张能认出来的画面。
 */
handle('project:cover', async (id) => {
  const root = store.projectPath(id)
  for (const dir of ['characters', 'shots', 'images']) {
    const abs = path.join(root, dir)
    // 角色立绘现在在 characters/CH01/ 里、镜头图在 images/C01/ 里，
    // 所以先看一级目录，再看每个子目录 —— 否则新建的项目列表永远没有封面。
    const tops = [abs]
    try {
      const entries = await fs.readdir(abs, { withFileTypes: true })
      for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.')) tops.push(path.join(abs, e.name))
    } catch { /* 目录不存在就试下一个 */ }
    for (const top of tops) {
      try {
        const names = await fs.readdir(top)
        const img = names.find((n) => /\.(png|jpe?g|webp)$/i.test(n) && !n.startsWith('.'))
        if (img) return { ok: true, file: path.relative(root, path.join(top, img)).split(path.sep).join('/') }
      } catch { /* 试下一个 */ }
    }
  }
  return { ok: true, file: '' }
})

// ------------------------------------------------------------ 导出 / 下载
// 2026-12-08：整块搬到 core/main-files.js（外部审查报告「拆领域模块」，第二步）。
// 这一组的安全前提只有一条：只碰项目目录里的文件 —— 三个通道各自守了一遍，
// 搬走时逐字保留，没有顺手「优化」，因为那几句边界判断是审计过的。
installFileHandlers({ handle, getWin: () => win })

// ------------------------------------------------------------ 试听
/**
 * 把一段本地音频读成 dataUrl 给 <audio> 试听。
 *
 * 这个通道原本是 `fs.readFile(file)` —— 渲染进程传什么就读什么，等于给页面开了
 * 一个「任意文件读取」口子（页面里任何一段 JS 都能把 config.json 读进 DOM）。
 * 现在两道闸：
 *   ① 只认音频扩展名（试听只需要这些）；
 *   ② 路径必须落在数据根或已登记的项目根之内（和 manju:// 用同一套边界）。
 */
const AUDIO_EXT = new Set(['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac', '.opus', '.webm'])
handle('audio:dataUrl', async (file) => {
  const p = String(file || '').trim()
  if (!p) throw new Error('没给音频路径')
  const abs = path.resolve(p)
  const ext = path.extname(abs).toLowerCase()
  if (!AUDIO_EXT.has(ext)) throw new Error(`不是音频文件：${ext || '(无扩展名)'}`)
  const allowed = [path.resolve(store.dataRoot())]
  for (const r of store.listProjectRoots()) if (r) allowed.push(path.resolve(r))
  // 试听用的临时文件写在 os.tmpdir()（core/tts.js previewVoice），
  // 只放行我们自己起的名字（manju- 前缀），别把整个临时目录变成可读区。
  const tmpRoot = path.resolve(os.tmpdir())
  const isOursTmp = abs.startsWith(tmpRoot + path.sep) && path.basename(abs).startsWith('manju-')
  const inRoot = isOursTmp || allowed.some((d) => abs === d || abs.startsWith(d + path.sep))
  if (!inRoot) throw new Error('这个文件不在项目目录里，不能试听')
  const buf = await fs.readFile(abs)
  const mime = ext === '.wav' ? 'audio/wav' : ext === '.m4a' ? 'audio/mp4' : ext === '.ogg' || ext === '.opus' ? 'audio/ogg' : ext === '.flac' ? 'audio/flac' : ext === '.webm' ? 'audio/webm' : 'audio/mpeg'
  return `data:${mime};base64,${buf.toString('base64')}`
})


// ------------------------------------------------------------ 设置页
// 2026-12-08：整块搬到 core/main-settings.js（外部审查报告「拆领域模块」，第三步）。
// 1079 行、四十多个通道，是 main.js 里最大的一块 —— 搬走之后这里只剩接线。
// 注意：它需要 assertSafeOpenPath / safeExternalUrl / safeName 与安装根目录，
// 这几个仍在本文件里（前两个是安全边界，越少人碰越好），通过参数传进去。
// 剪辑工作台 · 时间线（2026-12-25）：内核在 core/timeline，UI 与剪辑师 Agent 共用同一 TimelineService。
installTimelineHandlers({
  handle,
  onBroadcast: (payload) => {
    for (const w of BrowserWindow.getAllWindows()) {
      try { w.webContents.send('timeline:changed', payload) } catch { /* 窗口没了 */ }
    }
  },
})

installSettingsHandlers({
  handle,
  getWin: () => win,
  appRoot: __dirname,
  assertSafeOpenPath,
  safeExternalUrl,
  safeName,
})

// ------------------------------------------------------------ 手机连接（远程网关）
// 2026-12-20：设置页「手机连接」的 6 个 IPC + 远程网关生命周期（core/main-remote.js）。
// 手机走网关调业务接口时用 callChannelForRemote —— 查的是上面 handle() 攒下的注册表，
// 鉴权/白名单在 core/remote/server.js（白名单见 core/remote/allowlist.js）。
installRemoteHandlers({
  handle,
  callChannel: (channel, args) => callChannelForRemote(channel, args),
  getVersion: () => {
    try {
      return app.getVersion()
    } catch {
      return ''
    }
  },
})

// ------------------------------------------------------------ 系统
handle('shell:openPath', async (p) => {
  // 过一遍执行类扩展名/UNC 闸（见 assertSafeOpenPath 上方注释）。
  // 抛错会被 handle() 的包装转成 { ok:false, error }，渲染层照常 toast。
  await shell.openPath(assertSafeOpenPath(p))
  return true
})
handle('shell:showItem', async (p) => {
  // 2026-12-08 审计：这里原来直接把参数丢给 shell.showItemInFolder，没过 openPath 那道闸。
  // 资源管理器里「在文件夹中显示」对一个 .exe/.lnk 也会走 ShellExecute 的关联处理，
  // 和 openPath 是同一类口子 —— 必须共用同一道检查。
  shell.showItemInFolder(assertSafeOpenPath(p))
  return true
})
handle('shell:openExternal', async (url) => {
  await shell.openExternal(safeExternalUrl(url))
  return true
})

/**
 * 渲染层错误上报（配合 renderer/error-guard.js）。
 *
 * 为什么要专门开一条通道：打包成 exe 之后没有控制台，页面里一个没接住的异常
 * 只表现为「点这个按钮没反应」。guard 把错误送到这里，写进同一个 crash.log，
 * 用户来反馈时能直接看到是哪个页面哪一行。
 *
 * 参数全部按不可信处理：长度截断、类型强转，绝不拿它去碰文件系统路径。
 */
handle('app:reportError', async (payload) => {
  const p = payload && typeof payload === 'object' ? payload : {}
  const clip = (v, n) => String(v == null ? '' : v).slice(0, n)
  const kind = clip(p.kind, 40) || 'renderer-error'
  const line = [
    `[${kind}] page=${clip(p.page, 120)} at=${clip(p.at, 40)}`,
    `message: ${clip(p.message, 2000)}`,
    p.detail ? `detail:\n${clip(p.detail, 8000)}` : '',
  ].filter(Boolean).join('\n')
  writeCrash(kind, line)
  return true
})

/**
 * 「打开 DSH」。
 *
 * 2026-12-05：渲染层原来两处写死 http://127.0.0.1:52234（开发机某一次的端口）。
 * DSH 每次启动端口都可能不同，发布出去的用户更没有这个端口 —— 按钮点了没反应
 * 还以为是软件坏了。现在地址从配置读，留空时退到 DSH 自己的默认端口；
 * 真正跑着的端口由用户在「设置 → 开发者」里填一次。
 */
const DSH_WEB_FALLBACK = 'http://127.0.0.1:52234'
function dshWebUrl() {
  let configured = ''
  try {
    configured = String(store.loadConfig()?.dev?.dshWebUrl || '').trim()
  } catch {
    /* 配置读不出来就用兜底，别让按钮彻底失效 */
  }
  const raw = configured || DSH_WEB_FALLBACK
  // 复用 safeExternalUrl 的白名单：只放 http/https，别的一律拒绝
  return safeExternalUrl(raw)
}
handle('tomatoWriter:open', () => tomatoWriterBrowser.open())

handle('dsh:openWeb', async () => {
  const url = dshWebUrl()
  if (!url) throw new Error('没拿到 DSH 的地址：到「设置 → 开发者」里填一次，或者先把 DSH 打开')
  // shell.openExternal 在没有默认浏览器 / 被系统策略拦住时会 reject，
  // 原样抛出去用户只会看到一句英文 ERR_FAILED。这里换成能照着做的说法。
  try {
    await shell.openExternal(url)
  } catch (e) {
    throw new Error(`系统没打开浏览器（${e?.message || e}）。地址是 ${url}，可以手动粘到浏览器里。`)
  }
  return { url }
})

// ------------------------------------------------------------ billion-context 压缩代理
/**
 * 设置页「billion」标签页要的东西，全在这一段里备齐。
 *
 * 为什么不重画界面：DSH 里的 billion 面板本身也不画界面 —— 它 iframe 内嵌 bili
 * 自己的 Web UI（`/__bili/?embed=1&lang=zh&theme=…`）。要「做成和在 DSH 里一样」，
 * 唯一正确的做法就是嵌同一个地址：两边看到的是同一份页面、同一份压缩状态。
 *
 * 为什么探测放在主进程：渲染进程是 file:// 页面，fetch 会带 `Origin: null`，
 * bili 对这个 Origin 直接回 403；主进程走 Node，不带 Origin 头，200。
 */
const BILI_INSTANCES_DIR = path.join(os.homedir(), '.local', 'state', 'billion-context', 'instances')
const BILI_CONFIG_FILE = path.join(os.homedir(), '.config', 'billion-context', 'billion-context.json')
/**
 * bili 的入口文件位置 —— **不写死任何绝对路径**，也不假定「一定装在 DSH 的 desktop profile 下」。
 *
 * 为什么不能写死：以前这里是 `~/.dsh/profiles/desktop/node_modules/billion-context/dist/index.js`，
 * 一句写死的路径等于把「DSH 装了、profile 叫 desktop、bili 还在那儿」三个前提焊死。换台机器、
 * 换个 profile 名、或者用户压根没装 DSH，都变成「找不到 billion-context」——而报错里那条路径
 * 恰恰是最没用的信息。
 *
 * 找的顺序（先精确后宽松，都是运行时算出来的）：
 *   1. 环境变量 BILI_CLI（用户自己指，最优先）
 *   2. 本仓库 node_modules/billion-context（bili 作为本软件依赖时）
 *   3. DSH_HOME 或 ~/.dsh 下**任意** profiles/<name>/node_modules/billion-context（扫目录，不猜名字）
 *   4. PATH 上的 bili / bili.cmd / bili.exe（全局安装的情况）
 */
function biliFindCli() {
  const rel = ['node_modules', 'billion-context', 'dist', 'index.js']
  const cands = []
  if (process.env.BILI_CLI) cands.push(process.env.BILI_CLI)
  // 2. 本仓库自带的。打包后 __dirname 落在 app.asar 里，读不到真实文件，
  //    所以同时给 app.asar.unpacked 的镜像路径（asarUnpack 会把它们解到那儿）。
  cands.push(path.join(__dirname, ...rel))
  if (__dirname.includes('app.asar')) {
    cands.push(path.join(__dirname.replace('app.asar', 'app.asar.unpacked'), ...rel))
  }
  // 2b. 万一被当成 extraResources 摆到 resources/bili 下
  if (process.resourcesPath) {
    cands.push(path.join(process.resourcesPath, 'bili', 'dist', 'index.js'))
    cands.push(path.join(process.resourcesPath, ...rel))
  }
  // 2c. 用户自己丢进 userdata 的一份（便携包 / 免安装场景）。
  //     用 store.homeRoot() 而不是 __dirname/userdata：打包后 __dirname 在 asar 里，
  //     真正的数据目录在 asar 外面（或 %APPDATA%\许愿台），照旧写法永远找不到。
  cands.push(path.join(store.homeRoot(), 'bili', 'node_modules', 'billion-context', 'dist', 'index.js'))
  cands.push(path.join(__dirname, 'userdata', 'bili', 'node_modules', 'billion-context', 'dist', 'index.js'))
  // 3. 扫 DSH 的 profiles —— 目录名不猜，扫到什么算什么
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  let profiles = []
  try {
    profiles = fsReaddirSync(path.join(dshHome, 'profiles'))
  } catch {
    profiles = []
  }
  for (const name of profiles) cands.push(path.join(dshHome, 'profiles', name, ...rel))
  // 4. PATH 上的 bili 可执行入口（npm i -g billion-context 的形态）
  const binNames = process.platform === 'win32' ? ['bili.cmd', 'bili.exe', 'bili'] : ['bili']
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue
    for (const b of binNames) cands.push(path.join(dir, b))
  }
  for (const c of cands) {
    if (c && fsSyncExists(c)) return c
  }
  return ''
}
/** 每次用到时现算：用户可能在软件运行期间才装好 bili，缓存住就永远看不见了。 */
const biliCli = () => biliFindCli()
const BILI_PORT = 18788
/** 许愿台自己那份 bili 用独立端口 + 独立数据目录，不跟 DSH 那份抢同一个 sessions 库。 */
const BILI_OWN_PORT = 18789
/**
 * 数据目录跟 core/store.js 的 homeRoot 同源，不能直接写 __dirname/userdata：
 * 打包成 asar 后 __dirname 落在 app.asar 内部（只读的虚拟文件系统），
 * mkdir 必然 ENOTDIR/EACCES —— 表现为「bili 起不来，日志都写不出」。
 * homeRoot() 会探测软件目录可写性，安装版装进 Program Files 时自动退到 %APPDATA%。
 */
const BILI_DATA_DIR = path.join(store.homeRoot(), 'billion-context')

/**
 * 找系统 node（>=20）。bili 的存储层硬依赖 `node:sqlite`，那是 Node 22.5+ 才有的模块，
 * Electron 内置的 Node 没有它 —— 用 `ELECTRON_RUN_AS_NODE` 起 bili 必然报
 * `[storage:node:sqlite] no SQLite engine available` 然后拒绝启动。所以必须用真 node。
 */
function biliFindNode() {
  const cands = []
  const exeName = process.platform === 'win32' ? 'node.exe' : 'node'
  // 与 core/local-paths.js 的 envOf 同一套命名：MANJU_PATH_NODE_HOME
  if (process.env.MANJU_PATH_NODE_HOME) cands.push(path.join(process.env.MANJU_PATH_NODE_HOME, exeName))
  if (process.env.BILI_NODE) cands.push(process.env.BILI_NODE)
  cands.push(path.join(process.env.LOCALAPPDATA || '', 'Tools', 'node', 'node.exe'))
  cands.push(path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'))
  cands.push(path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'nodejs', 'node.exe'))
  // 随包带的一份（extraResources 把 bin 拷到 resources/bin）：便携机没装 node 也能跑
  if (process.resourcesPath) cands.push(path.join(process.resourcesPath, 'bin', process.platform === 'win32' ? 'node.exe' : 'node'))
  // 用户自己丢进 userdata 的一份（一键下载便携 node 的落点）。同上，优先真实数据目录。
  cands.push(path.join(store.homeRoot(), 'node', process.platform === 'win32' ? 'node.exe' : 'node'))
  cands.push(path.join(__dirname, 'userdata', 'node', process.platform === 'win32' ? 'node.exe' : 'node'))
  cands.push('/usr/local/bin/node', '/opt/homebrew/bin/node', '/usr/bin/node')
  for (const c of cands) {
    if (c && fsSyncExists(c)) return c
  }
  // 最后扫 PATH（不 shell 出去，ESM 里没有 require，而且 where/which 也慢）
  const exe = process.platform === 'win32' ? 'node.exe' : 'node'
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue
    const cand = path.join(dir, exe)
    if (fsSyncExists(cand)) return cand
  }
  return ''
}

/** 进程还活着吗。pid 可能被系统回收，所以只当第一道筛子。 */
function biliPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** 扫实例注册表。bili 每起一个代理就在这写一个 json，比猜端口可靠。 */
async function biliReadInstances() {
  let names = []
  try {
    names = await fs.readdir(BILI_INSTANCES_DIR)
  } catch {
    return []
  }
  const out = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const raw = await fs.readFile(path.join(BILI_INSTANCES_DIR, name), 'utf8')
      const j = JSON.parse(raw)
      if (!j?.origin) continue
      const pid = Number(j.pid) || 0
      out.push({
        origin: String(j.origin).replace(/\/+$/, ''),
        pid,
        port: Number(j.port) || 0,
        lane: j.lane || '',
        startedAt: Number(j.startedAt) || 0,
        alive: biliPidAlive(pid),
      })
    } catch {
      // 半写坏的 json 跳过，不影响别的实例
    }
  }
  return out.sort((a, b) => b.startedAt - a.startedAt)
}

/**
 * 探一次 /__bili/upstreams：能通就说明这个 origin 是活的 bili 服务。
 *
 * **只用 Node 的 http.get，绝不用 fetch。** Electron 主进程的全局 fetch 走 Chromium
 * 的 net 栈，读系统代理/PAC 设置；用户机器上挂着代理时，连 `127.0.0.1` 都会被送进
 * 代理再失败 —— 这就是「18788 明明 200，界面却说没连上」的成因。Node 的 http 不读
 * 任何代理配置，直连就是直连。
 *
 * 超时 3000ms：bili 冷启动/库忙时 1.5s 不够。
 */
function biliProbeHttp(origin, timeoutMs) {
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      resolve(v)
    }
    try {
      const u = new URL(`${origin}/__bili/upstreams`)
      const req = httpGet(
        {
          host: u.hostname,
          port: u.port || 80,
          path: u.pathname + u.search,
          timeout: timeoutMs,
          headers: { host: u.host },
        },
        (res) => {
          res.resume()
          finish(res.statusCode >= 200 && res.statusCode < 400)
        },
      )
      req.on('timeout', () => { req.destroy(); finish(false) })
      req.on('error', () => finish(false))
    } catch {
      finish(false)
    }
  })
}

/** 纯 TCP 探端口：比 HTTP 更早、更快，用来区分「端口没开」和「开了但回错码」。 */
function biliProbePort(origin, timeoutMs) {
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      resolve(v)
    }
    try {
      const u = new URL(origin)
      const sock = netConnect({ host: u.hostname, port: Number(u.port) || 80 })
      sock.setTimeout(timeoutMs)
      sock.once('connect', () => { sock.destroy(); finish(true) })
      sock.once('timeout', () => { sock.destroy(); finish(false) })
      sock.once('error', () => finish(false))
    } catch {
      finish(false)
    }
  })
}

function biliProbeNode(origin, timeoutMs) {
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      resolve(v)
    }
    try {
      const u = new URL(`${origin}/__bili/upstreams`)
      const req = httpGet(
        {
          host: u.hostname,
          port: u.port || 80,
          path: u.pathname + u.search,
          timeout: timeoutMs,
          headers: { host: u.host },
        },
        (res) => {
          res.resume()
          finish(res.statusCode >= 200 && res.statusCode < 400)
        },
      )
      req.on('timeout', () => { req.destroy(); finish(false) })
      req.on('error', () => finish(false))
    } catch {
      finish(false)
    }
  })
}

async function biliProbe(origin) {
  if (!origin) return false
  // 先 TCP：端口都没开就别浪费 3 秒等 HTTP 超时
  if (!(await biliProbePort(origin, 800))) return false
  return biliProbeHttp(origin, 3000)
}

/** 找一个能用的 bili：许愿台自己那份优先，其次注册表里活着的，最后兜底探 DSH 的默认端口。 */
async function biliResolve() {
  const instances = await biliReadInstances()
  const ownOrigin = `http://127.0.0.1:${BILI_OWN_PORT}`
  if (await biliProbe(ownOrigin)) {
    const hit = instances.find((i) => i.port === BILI_OWN_PORT)
    return { origin: ownOrigin, pid: hit?.pid || 0, port: BILI_OWN_PORT, lane: hit?.lane || '', instances }
  }
  for (const inst of instances) {
    if (!inst.alive) continue
    if (await biliProbe(inst.origin)) {
      return { origin: inst.origin, pid: inst.pid, port: inst.port, lane: inst.lane, instances }
    }
  }
  const fallback = `http://127.0.0.1:${BILI_PORT}`
  if (await biliProbe(fallback)) {
    const hit = instances.find((i) => i.origin === fallback)
    return { origin: fallback, pid: hit?.pid || 0, port: BILI_PORT, lane: hit?.lane || '', instances }
  }
  return { origin: '', pid: 0, port: 0, lane: '', instances }
}

/** 许愿台自己那份的配置文件 / 数据目录（独立，不与 DSH 共用 sessions 库）。 */
const BILI_OWN_CONFIG = path.join(BILI_DATA_DIR, 'billion-context.json')
const BILI_OWN_SESSIONS = path.join(BILI_DATA_DIR, 'sessions')

handle('billion:stats', async () => {
  const hit = await biliResolve()
  if (!hit.origin) return { conversationId: biliConvId(), overview: null, session: null }

  const conversationId = biliConvId()
  const [overview, session] = await Promise.all([
    bili.overview(hit.origin),
    bili.status(hit.origin, conversationId),
  ])
  const rawBlocks = session?.blocks
  const folds = Array.isArray(rawBlocks)
    ? rawBlocks.length
    : Number(session?.foldCount ?? session?.folds ?? (Number.isFinite(Number(rawBlocks)) ? rawBlocks : 0)) || 0

  return {
    conversationId,
    overview,
    session: session ? {
      contextTokens: Number(session.contextTokens ?? session.contextView?.contextTokens) || 0,
      contextLimit: Number(session.contextLimit ?? session.contextWindow) || 0,
      requests: Number(session.requests) || 0,
      folds,
      lastSeen: session.lastSeen || '',
    } : null,
  }
})

handle('billion:status', async () => {
  const hit = await biliResolve()
  // 顺手同步一次：状态页是唯一「人一定会看到」的地方，在这里对齐 llm 层的认知，
  // 免得出现「代理明明在跑，但 llm 还以为是关的、请求在直连」这种两边不一致。
  biliSyncCompress(hit.origin)
  const own = hit.instances.find((i) => i.alive && i.port === BILI_OWN_PORT) || null
  const node = biliFindNode()
  return {
    running: Boolean(hit.origin),
    origin: hit.origin,
    pid: hit.pid,
    port: hit.port,
    lane: hit.lane,
    // own = 这个 origin 是不是许愿台自己拉起来的那份
    own: Boolean(hit.origin && hit.port === BILI_OWN_PORT),
    ownPort: BILI_OWN_PORT,
    ownAlive: Boolean(own),
    configFile: fsSyncExists(BILI_OWN_CONFIG) ? BILI_OWN_CONFIG : BILI_CONFIG_FILE,
    configExists: fsSyncExists(BILI_OWN_CONFIG) || fsSyncExists(BILI_CONFIG_FILE),
    dataDir: BILI_DATA_DIR,
    node,
    // 压缩总开关与此刻是否真的在生效：设置页那个 checkbox 读这两个字段。
    // 分开给是因为「用户开着」和「真的在用」是两件事 —— 代理没起来时开关是开的，
    // 但请求其实在直连，界面必须说清楚，否则人会以为压缩在省钱其实一分没省。
    compressEnabled: (() => {
      try {
        return store.loadConfig()?.compress?.enabled !== false
      } catch {
        return false
      }
    })(),
    compressActive: Boolean(hit.origin) && llm.getCompressProxy().alive,
    compressOrigin: llm.getCompressProxy().origin,
    instances: hit.instances.map((i) => ({
      origin: i.origin, pid: i.pid, alive: i.alive, lane: i.lane, port: i.port, own: i.port === BILI_OWN_PORT,
    })),
  }
})

/**
 * 真正 spawn 自己那份 bili 并等它就绪。
 * - 用系统 node（不是 Electron 的 Node）：bili 的存储层要 `node:sqlite`，Electron 内置 Node 没有。
 * - 独立端口 18789 + 独立 sessions 目录：不跟 DSH 那份抢同一个库，两边互不影响。
 * - detached + unref：许愿台退出/重启后它继续跑，下次启动直接探到活的，不用每次等 6 秒。
 */
async function biliSpawnOwn() {
  const cli = biliCli()
  if (!cli) {
    return {
      ok: false,
      error: '没找到 billion-context。装一份（npm i -g billion-context），或用环境变量 BILI_CLI 指到它的 dist/index.js，再点一次。',
    }
  }
  const node = biliFindNode()
  if (!node) {
    return {
      ok: false,
      error: '没找到系统 Node.js（bili 的存储层需要 node:sqlite，Electron 自带的 Node 没有）。装个 Node 22+ 再点一次。',
    }
  }
  const fsMod = await import('node:fs/promises')
  await fsMod.mkdir(BILI_DATA_DIR, { recursive: true })
  const { spawn } = await import('node:child_process')
  const logFile = path.join(BILI_DATA_DIR, 'bili.log')
  // bili 是别人家的程序，它自己只往里追加、不翻页。这边在拉起它之前顺手看一眼：
  // 涨过 5 MB 就把旧的挪成 bili.1.log，让它从空的开始写。不这么做，装了一两年之后
  // 这个文件会变成几十 MB，用户想「打开日志看看为什么连不上」时记事本会直接卡死。
  try {
    if (fsSyncStatSync(logFile).size > 5 * 1024 * 1024) {
      try { fsSyncUnlinkSync(`${logFile}.1`) } catch { /* 还没有 .1 */ }
      fsSyncRenameSync(logFile, `${logFile}.1`)
    }
  } catch { /* 文件还不存在，跳过 */ }
  const child = spawn(
    node,
    [cli, 'start', '--host', '127.0.0.1', '--port', String(BILI_OWN_PORT), '--no-auto-update'],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        BILI_SESSIONS_DIR: BILI_OWN_SESSIONS,
        BILI_CONFIG_FILE: fsSyncExists(BILI_OWN_CONFIG) ? BILI_OWN_CONFIG : BILI_CONFIG_FILE,
        BILI_LOG_FILE: logFile,
      },
    },
  )
  child.unref()
  const origin = `http://127.0.0.1:${BILI_OWN_PORT}`
  // 起来要几秒（第一次还要建库），轮询到能用为止（最多 20 秒）
  for (let i = 0; i < 40; i += 1) {
    await new Promise((r) => setTimeout(r, 500))
    if (await biliProbe(origin)) {
      return { ok: true, origin, pid: child.pid, port: BILI_OWN_PORT, started: true, own: true, node, logFile }
    }
  }
  return {
    ok: false,
    error: `bili 20 秒内没有就绪（端口 ${BILI_OWN_PORT}）。日志：${logFile}`,
    logFile,
  }
}

/**
 * 确保自己那份 bili 活着；已经在跑就什么都不做。
 *
 * 这是「重启了还是显示没连上」的根治点：以前只有点了按钮才 spawn，而 spawn 出来的进程
 * 跟着上一次会话一起没了，于是每次启动都是降级态。现在启动即自愈，且并发调用共用同一个
 * 进行中的 Promise（设置页刷新 + 启动钩子同时打进来也只 spawn 一次）。
 */
let biliEnsureInflight = null
function biliEnsureOwn() {
  if (biliEnsureInflight) return biliEnsureInflight
  biliEnsureInflight = (async () => {
    const ownOrigin = `http://127.0.0.1:${BILI_OWN_PORT}`
    if (await biliProbe(ownOrigin)) {
      return { ok: true, origin: ownOrigin, port: BILI_OWN_PORT, started: false, own: true }
    }
    return biliSpawnOwn()
  })().finally(() => {
    biliEnsureInflight = null
  })
  return biliEnsureInflight
}

/**
 * 把「要不要压缩 + 代理现在在哪」推给 core/llm.js。
 *
 * 为什么是推送而不是让 llm.js 自己判断：只有主进程知道 18789 到底起没起
 * （探针、进程表、注册表都在这儿）。渲染进程和 llm 层拿到的永远是这一刻的快照。
 * origin 传空 = 代理不可用，llm 那边就退回直连 —— 这是安全的一侧：
 * 压缩没生效只是费点 token，请求发不出去才是软件不能用。
 */
function biliSyncCompress(origin) {
  let enabled = false
  try {
    enabled = store.loadConfig()?.compress?.enabled !== false
  } catch {
    enabled = false
  }
  const base = String(origin || '').replace(/\/+$/, '')
  llm.setCompressProxy({ enabled, origin: base, alive: Boolean(base) })
  return { enabled, origin: base, alive: Boolean(base) }
}

/** 设置页那个开关：写配置 + 立刻生效，不用重启。 */
handle('billion:setCompress', async (enabled) => {
  store.patchConfig({ compress: { enabled: Boolean(enabled) } })
  const hit = await biliResolve()
  const st = biliSyncCompress(hit.origin)
  return { ok: true, ...st }
})

/** 设置页点「启动代理」：已经在跑就直接回，没跑就拉起。 */
handle('billion:start', async () => {
  const hit = await biliResolve()
  const own = hit.instances.find((i) => i.alive && i.port === BILI_OWN_PORT)
  if (own && (await biliProbe(own.origin))) {
    biliSyncCompress(own.origin)
    return { ok: true, origin: own.origin, pid: own.pid, port: own.port, started: false, own: true }
  }
  const r = await biliEnsureOwn()
  biliSyncCompress(r?.ok ? r.origin : '')
  return r
})

handle('billion:openWeb', async (origin) => {
  // origin 是渲染层传进来的，不能直接拼进 openExternal：
  // `${base}/__bili/` 里 base 若是 file:/// 或 UNC，就绕过了 safeExternalUrl。
  const raw = String(origin || '').replace(/\/+$/, '') || (await biliResolve()).origin
  if (!raw) return { ok: false, error: '还没连上 bili 代理' }
  let url
  try {
    url = safeExternalUrl(`${raw}/__bili/`)
  } catch (e) {
    return { ok: false, error: `这个地址打不开：${e?.message || e}` }
  }
  await shell.openExternal(url)
  return { ok: true }
})

handle('billion:openConfig', async () => {
  const target = [BILI_OWN_CONFIG, BILI_CONFIG_FILE].find((p) => fsSyncExists(p))
  if (!target) return { ok: false, error: `配置文件还不存在：${BILI_OWN_CONFIG}` }
  // 和其它 openPath 一样过闸：目标是 json，正常放行；万一哪天常量指到
  // 一个 .exe/.bat 上，这里也不会变成「点一下执行一个程序」。
  await shell.openPath(assertSafeOpenPath(target))
  return { ok: true }
})

/* ── bili 的「使用方式」：跟 DSH 一模一样的三件事 ─────────────────────────
 *
 * DSH 里用 bili 不是「打开一个网页」，是三条确定的入口（见 bili 的
 * `dist/agent/dsh-acp.js`）：
 *   /acp        → GET /__bili/plugin/status?conversationId=…&fallback=latest
 *                 然后原样打印 status.panel
 *   /acp-cache  → POST /__bili/plugin/tool  {tool:"acp_cache"}
 *   模型工具    → compress / decompress / search_context / acp_status / acp_cache
 *
 * 以前许愿台只有「内嵌 Web UI」这一条，等于能看不能问。下面两个 handle 把
 * /acp 和 /acp-cache 补上，设置页就有了与 DSH 同一套入口。
 */

/** 当前这份软件自己的会话 id —— 必须与请求头里那个一致，否则 bili 找不到账本。 */
function biliConvId() {
  try {
    return llm.biliConversationId(store.resolveLlm())
  } catch {
    return 'manju-default'
  }
}

handle('billion:acp', async () => {
  const hit = await biliResolve()
  if (!hit.origin) return { ok: false, error: 'bili 代理没在跑（先在设置页点「启动代理」）。' }
  const conversationId = biliConvId()
  const p = await bili.panelText(hit.origin, { conversationId })
  return {
    ok: p.ok,
    text: p.text,
    source: p.source || '',
    origin: hit.origin,
    conversationId,
    version: p.manifest ? `${p.manifest.version}${p.manifest.commit ? ` (${p.manifest.commit})` : ''}` : '',
    error: p.ok ? '' : p.text,
  }
})

handle('billion:cache', async (detail) => {
  const hit = await biliResolve()
  if (!hit.origin) return { ok: false, error: 'bili 代理没在跑（先在设置页点「启动代理」）。' }
  const conversationId = biliConvId()
  const r = await bili.acpCache(hit.origin, conversationId, { detail: detail === 'full' ? 'full' : 'summary' })
  return { ok: r.ok, text: r.text, conversationId, error: r.ok ? '' : r.text }
})

/** 模型侧那几个工具的同一入口：给 Agent 用，参数透传给 bili。 */
handle('billion:tool', async (tool, args) => {
  const hit = await biliResolve()
  if (!hit.origin) return { ok: false, error: 'bili 代理没在跑。' }
  const conversationId = biliConvId()
  const r = await bili.callTool(hit.origin, conversationId, String(tool || ''), args || {})
  return { ok: r.ok, text: r.text, outcome: r.outcome || '', blocksCreated: r.blocksCreated || 0, error: r.ok ? '' : r.text }
})

/* ───────────────────────── 能力层（core/dsh-lite）IPC ─────────────────────────
 *
 * 一组通用入口，前端不关心 13 个 bundle 各自长什么样：
 *   cap:list        → { groups, bundles, summary }
 *   cap:detail      → 单个 bundle 的行、工具、hooks、api
 *   cap:setEnabled  → 开/关（关掉后它的工具下一轮就从工具表消失）
 *   cap:setRemoved  → 卸载/恢复（只标记 + 关掉，不删源码）
 *   cap:config      → 读/写某个 bundle 自己的配置
 *   cap:call        → 调 bundle 的 api（ralph 的 start/cancel 之类）
 *   cap:diagnose    → 一次给全：状态路径、流水尾、每个包的工具数
 *   cap:clearLog    → 清空流水
 *   cap:reset       → 全部回到默认开关状态（先存快照）
 *
 * 每个入口都现 import：能力层在主进程里是动态加载的（见 whenReady 里的 init），
 * 顶部静态 import 会和 store.js 成环。
 */
async function capModule() {
  return import('./core/dsh-lite/index.js')
}

/**
 * 能力状态变了 → 推给所有开着设置页的窗口（方案 §9.2-8）。
 *
 * 为什么必须推而不是让页面轮询：
 *   短剧设置页和小说设置页是两个 BrowserWindow，两边都能改开关。A 窗口关掉
 *   「会话检索」之后，B 窗口如果还画着「开着」，用户下一步就会在 B 上找那个
 *   已经不存在的工具 —— 他只会觉得软件坏了。轮询要不停发 IPC，且总有延迟；
 *   一次事件、两边重画，代价最小。
 *
 * payload 里带 id 而不是整份清单：收到的一方自己再去 cap:list 拉最新的，
 * 这样不依赖推送时的快照，也不会因为漏发一次就长期显示旧数据。
 */
function pushCapChanged(action, id = '') {
  const payload = { action: String(action || 'change'), id: String(id || ''), at: Date.now() }
  const targets = []
  try {
    if (win && !win.isDestroyed()) targets.push(win)
  } catch {
    /* 主窗口没了 */
  }
  for (const w of workspaceWindows.values()) {
    if (w && !w.isDestroyed()) targets.push(w)
  }
  for (const w of targets) {
    try {
      w.webContents.send('cap:changed', payload)
    } catch {
      /* 窗口正在关 */
    }
  }
}

handle('cap:list', async () => {
  const cap = await capModule()
  return cap.list(store.dataRoot())
})

/**
 * Token 用量统计（2026-12-05）。
 *
 * 数据来自 core/token-usage.js 的 JSONL 记录 —— 每次 llm.chat / chatStream
 * 返回时追加一行。这里只做读与聚合，不写。
 * opts: {days: 1|7|30|0, model: ''|模型名}
 */
handle('usage:summary', async (opts) => {
  const m = await import('./core/token-usage.js')
  // 定价表存在 config 里（不是统计文件里）：它属于「配置」，改一次就影响所有历史
  // 记录的费用换算；而 token 数是既成事实，不该被定价改动。
  const pricing = store.loadConfig()?.usage?.pricing || {}
  return m.summary(store.dataRoot(), { ...(opts || {}), pricing })
})

/** 定价表：{ '<模型名>': {in, out} }，单位「元 / 百万 token」。 */
handle('usage:pricing:get', async () => store.loadConfig()?.usage?.pricing || {})

handle('usage:pricing:save', async (pricing) => {
  const clean = {}
  for (const [k, v] of Object.entries(pricing || {})) {
    const key = String(k || '').trim()
    if (!key) continue
    const inP = Number(v?.in)
    const outP = Number(v?.out)
    if (!Number.isFinite(inP) && !Number.isFinite(outP)) continue
    clean[key] = {
      in: Number.isFinite(inP) ? inP : 0,
      out: Number.isFinite(outP) ? outP : 0,
    }
  }
  store.patchConfig({ usage: { pricing: clean } })
  return clean
})

/** 用量页顶部要显示的「数据目录」，让用户知道数字是从哪个文件来的。 */
handle('usage:path', async () => path.join(store.dataRoot(), 'token-usage.jsonl'))

handle('cap:detail', async (id) => {
  const cap = await capModule()
  return cap.detail(store.dataRoot(), String(id || ''))
})

handle('cap:setEnabled', async (id, enabled) => {
  const cap = await capModule()
  const out = cap.setEnabled(store.dataRoot(), String(id || ''), Boolean(enabled))
  pushCapChanged(enabled ? 'enabled' : 'disabled', id)
  return out
})

handle('cap:setRemoved', async (id, removed) => {
  const cap = await capModule()
  const out = cap.setRemoved(store.dataRoot(), String(id || ''), Boolean(removed))
  pushCapChanged(removed ? 'removed' : 'restored', id)
  return out
})

handle('cap:config', async (id, patch) => {
  const cap = await capModule()
  const root = store.dataRoot()
  if (patch && typeof patch === 'object') {
    const out = cap.setConfig(root, String(id || ''), patch)
    pushCapChanged('config', id)
    return out
  }
  return cap.getConfig(root, String(id || ''))
})

handle('cap:call', async (id, method, ...args) => {
  const cap = await capModule()
  return cap.call(store.dataRoot(), String(id || ''), String(method || ''), ...args)
})

handle('cap:diagnose', async () => {
  const cap = await capModule()
  return cap.diagnose(store.dataRoot())
})

handle('cap:clearLog', async () => {
  const cap = await capModule()
  cap.clearLog(store.dataRoot())
  return true
})

handle('cap:reset', async () => {
  const cap = await capModule()
  const out = cap.resetAll(store.dataRoot())
  pushCapChanged('reset', '')
  return out
})

/**
 * 导出诊断包：一个 JSON，里面是「我这边能力层到底怎么了」。
 * 用户报「工具不见了」时不用来回猜 —— 让他点一下导出，把文件发过来就行。
 * 落盘到数据根下的 diagnostics/，返回绝对路径，前端拿 shell 打开文件夹。
 *
 * 脱敏：这份文件是要发给别人的，所以出盘前过一遍 redactAll ——
 *   - 凭据（sk-/Bearer/token/apiKey/password/secret）→ [REDACTED]
 *   - 家目录里的用户名（C:\Users\Administrator → C:\Users\<用户>）
 * 项目名、章节标题、模型名**保留**：排查问题要靠它们，糊掉就没法定位了。
 */
handle('cap:exportDiagnostic', async () => {
  const cap = await capModule()
  const root = store.dataRoot()
  const diag = cap.diagnose(root)
  const outDir = path.join(root, 'diagnostics')
  await fs.mkdir(outDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const file = path.join(outDir, `capability-${stamp}.json`)
  const payload = redactAll({
    at: new Date().toISOString(),
    appVersion: app.getVersion(),
    electron: process.versions.electron,
    node: process.versions.node,
    platform: `${process.platform} ${process.arch}`,
    dataRoot: root,
    ...diag,
  })
  await fs.writeFile(file, JSON.stringify(payload, null, 2), 'utf8')
  return { file, dir: outDir }
})

/**
 * 观察窗（web-app）的开/关。
 *
 * 为什么单独一个 IPC 而不是让前端调 cap:call：
 *   web-app 默认是**关着**的，cap:call 会先过 capEnabled 把它拦下 ——
 *   结果就是「点了开关，什么也没发生，也不报错」。这里绕开开关判断，
 *   直接拿 bundle 的 api（它自己内部会检查配置）。
 *
 * 返回值带 url：前端要把它显示出来给人扫二维码/复制，不能让人自己去拼。
 */
handle('cap:web-toggle', async (want) => {
  const { getBundle } = await import('./core/dsh-lite/registry.js')
  const b = getBundle('web-app')
  if (!b?.api) throw new Error('观察窗能力没注册上（core/dsh-lite 里少了 web-app）')
  const info = b.api.info?.() ?? {}
  const running = Boolean(info?.port)
  const shouldRun = want === undefined ? !running : Boolean(want)
  if (shouldRun) {
    const r = b.api.start?.()
    // listen 是异步的，给一小会儿让它落定，再回读真实端口
    await new Promise((res) => setTimeout(res, 150))
    const now = b.api.info?.() ?? {}
    const url = b.api.url?.() ?? ''
    return { running: true, url, port: now.port || r?.port || 0, lan: Boolean(now.lan) }
  }
  b.api.stop?.()
  return { running: false, url: '', port: 0, lan: false }
})

/**
 * 重建会话索引。
 *
 * 跟上面那个同一个道理：session-search 的 row 声明了 action.ipc =
 * `cap:rebuild-index`，但它自己的 api 挂在「开关」后面 —— 索引旧了正是用户
 * 最想点这个按钮的时候，此时去判 capEnabled 只会得到「点了没反应」。
 *
 * 返回统计而不是 true：用户要知道「建了多少文档、多少个词」，否则他没法判断
 * 这次重建到底有没有成功。
 */
handle('cap:rebuild-index', async () => {
  const { getBundle } = await import('./core/dsh-lite/registry.js')
  const b = getBundle('session-search')
  if (!b?.api?.rebuild) throw new Error('会话检索能力没注册上（core/dsh-lite 里少了 session-search）')
  const stat = b.api.rebuild()
  return { ...stat, count: Number(stat?.docs) || 0 }
})

