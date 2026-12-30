/**
 * 设置页要用的一批 IPC（2026-12-08 从 main.js 拆出来，外部审查报告「拆领域模块」，第三步）。
 *
 * 范围：开发者选项（DevTools / 更新说明 / 系统提示词 / 项目手册 / 插件安装）、
 * Skill 页（列 / 导出 / 导入 / 开关 / 作用域）、MCP 服务地址与端点、网络代理测试、
 * 本地记忆与星图、插件市场、Node 运行时安装、搜索自检。
 *
 * 共同约定（搬过来时原样保留）：
 *   - 一律只碰本机文件，不发模型请求、不花余额；
 *   - 唯一会出网的是 net:test / node:installUrl / market 拉索引，都由用户明确点按钮触发；
 *   - 路径一律先过 assertSafeOpenPath / safeExternalUrl 再打开，别把渲染层传的字符串直接交给 shell。
 *
 * 拆出来的规矩：
 *   - 不认识模块级 win 变量 —— 弹框与 session 都走 getWin()（窗口可能已经被关掉重建）；
 *   - 不认 __dirname 是「应用根」这件事 —— 由调用方传 appRoot（打包成 asar 后它不一样）；
 *   - assertSafeOpenPath / safeExternalUrl / safeName 仍留在 main.js，通过参数传进来。
 */
import path from 'node:path'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import { existsSync as fsSyncExists } from 'node:fs'
import { app, dialog, shell, nativeTheme, BrowserWindow, net } from 'electron'

import * as store from './store.js'
import * as memory from './memory.js'
import * as compact from './compact.js'
import * as nebula from './nebula.js'
import * as docWeb from './doc-web.js'
import * as netProxy from './net-install.js'
import * as plugins from './plugins.js'
import * as pluginMarket from './plugin-market.js'
import * as presets from './agent-presets.js'
import * as skillsPack from './skills-pack.js'
import { skillDirs } from './agent/skills.js'
import { startMcpHttp } from './mcp/local-server.js'

/**
 * @param {object} o
 * @param {(channel: string, fn: Function) => void} o.handle
 * @param {() => import('electron').BrowserWindow | null} o.getWin
 * @param {string} o.appRoot 安装根目录（main.js 的 __dirname）
 * @param {(p: string) => string} o.assertSafeOpenPath
 * @param {(u: string) => string} o.safeExternalUrl
 * @param {(s: string, fallback?: string) => string} o.safeName
 */
// 下面两个函数原来在 installSettingsHandlers 内部，但 main.js 也要用：
//   - applyNetProxy：启动时把「设置里的代理」装到 session 上；
//   - mcpSync：定时把 MCP 服务地址同步给 local-server。
// 所以提到模块顶层并导出（2026-12-08 打包冒烟发现：拆完这两个还留在 main.js 里被调用，
// 结果启动 30 秒后 ReferenceError: mcpSync is not defined，进程直接退出）。

export async function mcpSync() {
  const cfg = store.loadConfig()?.mcp ?? {}
  const want = cfg.enabled !== false
  const port = mcpPort()
  const project = String(activeProjectId || '')

  if (!want) {
    if (mcpHttp) {
      const old = mcpHttp
      mcpHttp = null; mcpHttpPort = 0; mcpHttpProject = ''
      await old.stop().catch(() => {})
    }
    return { up: false, port, url: `http://127.0.0.1:${port}/mcp`, reason: 'disabled' }
  }

  // 已经在跑、端口没变、项目没变 → 什么都不用做
  if (mcpHttp && mcpHttpPort === port && mcpHttpProject === project) {
    return { up: true, port: mcpHttpPort, url: mcpHttp.url, reused: true }
  }

  if (mcpHttp) {
    const old = mcpHttp
    mcpHttp = null; mcpHttpPort = 0; mcpHttpProject = ''
    await old.stop().catch(() => {})
  }

  try {
    const started = await startMcpHttp({
      port,
      buildServer: async () => {
        const { buildDefaultServer } = await import('./mcp/server.js')
        return await buildDefaultServer(project)
      },
      log: (msg) => console.log(msg),
    })
    mcpHttp = started
    mcpHttpPort = started.port
    mcpHttpProject = project
    return { up: true, port: started.port, url: started.url }
  } catch (e) {
    console.warn('[mcp-http] 起不来：', e?.message || e)
    return { up: false, port, url: `http://127.0.0.1:${port}/mcp`, error: e?.message || '启动失败' }
  }
}

export async function applyNetProxy({ mode, proxy, noProxy }) {
  const session = applySessionProxy({ mode, proxy })
  const node = await netProxy.installNetProxy({ mode, proxy, noProxy })
  if (node.diagnostics?.length) {
    for (const d of node.diagnostics) console.warn('[manju net]', d.message)
  }
  if (!node.ok) console.warn('[manju net] Node 出站代理未启用：', node.error)
  else console.log(`[manju net] ${netProxy.describeEffective()}`)
  return { session, node: { ok: node.ok, error: node.error || '', policy: node.policy, diagnostics: node.diagnostics || [] } }
}

// ---- MCP 状态（模块级：main.js 启动时要同步、退出时要关） ----
/** 当前 MCP HTTP 端口（配置里有就用配置的，否则出厂 10588）。 */
export function mcpPort() {
  const p = Number(store.loadConfig()?.mcp?.port)
  return Number.isFinite(p) && p > 1024 && p < 65536 ? p : 10588
}

/** 给界面/外部查询当前 MCP HTTP 服务的实际可用端口与地址（端口被占顺延时 port 是真实在听的端口）。 */
export function mcpPortStatus() {
  return {
    up: Boolean(mcpHttp),
    port: mcpHttp ? mcpHttpPort : mcpPort(),
    url: mcpHttp?.url || `http://127.0.0.1:${mcpPort()}/mcp`,
    configuredPort: mcpPort(),
  }
}

let mcpHttp = null            // { port, url, stop } 或 null
let mcpHttpPort = 0           // 实际在听的端口（可能因占用顺延，未必等于配置值）
let mcpHttpProject = ''       // 服务是按哪个项目建的（换项目要重建，工具上下文跟着变）
let activeProjectId = ''      // 界面上当前打开的项目

/** 退出时把监听关掉（不关就占着端口，下次启动要顺延）。main.js 的 before-quit 调它。 */
export function mcpStop() {
  const old = mcpHttp
  mcpHttp = null; mcpHttpPort = 0; mcpHttpProject = ''
  try { return old?.stop() } catch { return null }
}

let sessionWinRef = null
/** main.js 启动时把窗口引用绑进来（窗口可能被关掉重建，所以存函数不存对象）。 */
export function bindSessionWindow(getWin) { sessionWinRef = getWin }
/** 渲染进程的 session（只管页面里的图片/视频/页面 fetch）。 */
export function applySessionProxy({ mode, proxy }) {
  try {
    const w = sessionWinRef ? sessionWinRef() : null
    const ses = w && !w.isDestroyed() ? w.webContents.session : null
    if (!ses) return { ok: false, error: '窗口还没建好' }
    if (mode === 'custom' && proxy) ses.setProxy({ proxyRules: proxy })
    else if (mode === 'system') ses.setProxy({ mode: 'system' })
    else ses.setProxy({ mode: 'direct' })
    return { ok: true }
  } catch (e) {
    console.warn('[manju net] 应用 session 代理失败：', e?.message || e)
    return { ok: false, error: e?.message || String(e) }
  }
}

export function installSettingsHandlers({ handle, getWin, appRoot, assertSafeOpenPath, safeExternalUrl, safeName }) {
// ------------------------------------------------------------ 设置页（照参考实现补的那十页）
/**
 * 这一组全是「设置界面自己要用」的能力，跟生成链路无关：
 * 开发者选项（DevTools / 更新说明 / 系统提示词 / 插件安装）、
 * Skill 页（列 / 导出 / 导入）、MCP 服务地址、网络代理测试、本地记忆。
 *
 * 共同约定：一律只碰本机文件，不发模型请求、不花余额；
 * 唯一会出网的是 net:test 与 node:installUrl，都由用户明确点按钮触发。
 */

/** 打开 DevTools（开发者选项第一行）。detach 模式不挤占主窗口。 */
handle('app:devtools', async () => {
  const w = getWin()
    if (!w || w.isDestroyed()) return false
  w.webContents.openDevTools({ mode: 'detach' })
  return true
})

/** 更新说明：优先读仓库根的 CHANGELOG.md，没有就给一段内置说明。 */
handle('app:changelog', async () => {
  const f = path.join(appRoot, 'CHANGELOG.md')
  try {
    const text = await fs.readFile(f, 'utf8')
    return { file: f, text: text.slice(0, 20000) }
  } catch {
    return {
      file: '',
      text: [
        '# 更新说明',
        '',
        '这个版本主要在做三件事：',
        '',
        '1. 中栏资产库 ↔ 画布双模式（一章一块板，连线即绑定）。',
        '2. 出图 / 出视频的角色锁：连了角色卡就按角色参考图锁人。',
        '3. 设置页照参考实现补齐十类（语言 / 外观 / 通用 / 快捷键 / Skill / 开发者 / MCP / 个性化 / 网络 / 关于）。',
        '',
        '（仓库根放一份 CHANGELOG.md 就会改成读它。）',
      ].join('\n'),
    }
  }
})

/**
 * Agent 系统提示词：prompts/agent.md
 *
 * 分两层（和 prompt-loader 的 searchDirs 一致）：
 *   · 内置层 `appRoot/prompts/agent.md` —— 跟着安装包走，只读；
 *   · 用户层 `<userData>/prompts/agent.md` —— 设置页改的就是这一层，覆盖内置。
 *
 * 为什么必须这么分：打包成 asar 之后 `appRoot` 在只读虚拟文件系统里，
 * 原来那个「直接写回 appRoot/prompts/agent.md」在安装版上必抛 EACCES/ENOTDIR
 * —— 用户改一次系统提示词就报错，而且内置层本来也不该被用户改动覆盖掉。
 */
const AGENT_PROMPT_BUILTIN = path.join(appRoot, 'prompts', 'agent.md')
const AGENT_PROMPT_USER = path.join(app.getPath('userData'), 'prompts', 'agent.md')
handle('app:agentPrompt:get', async () => {
  // 先读用户层（存在就是它在生效），没有才读内置层。
  try {
    return { path: AGENT_PROMPT_USER, text: await fs.readFile(AGENT_PROMPT_USER, 'utf8'), layer: 'user' }
  } catch { /* 落到内置层 */ }
  try {
    return { path: AGENT_PROMPT_BUILTIN, text: await fs.readFile(AGENT_PROMPT_BUILTIN, 'utf8'), layer: 'builtin' }
  } catch {
    return { path: AGENT_PROMPT_USER, text: '', layer: 'none' }
  }
})
handle('app:agentPrompt:save', async (text) => {
  const t = String(text ?? '')
  await fs.mkdir(path.dirname(AGENT_PROMPT_USER), { recursive: true })
  await fs.writeFile(AGENT_PROMPT_USER, t, 'utf8')
  // prompt-loader 按 mtime 自动失效，不用清缓存
  return { path: AGENT_PROMPT_USER, bytes: Buffer.byteLength(t, 'utf8'), layer: 'user' }
})

/**
 * 项目手册 = prompts/agent-manual.md（Agent 的 remember 工具写这里）。
 *
 * 同样分两层：用户层可写、内置层只读。`remember` 工具（core/agent/tools.js）
 * 用同一套解析，见那边的 manualFile()。
 */
const MANUAL_BUILTIN = path.join(appRoot, 'prompts', 'agent-manual.md')
const MANUAL_USER = path.join(app.getPath('userData'), 'prompts', 'agent-manual.md')
async function readManualText() {
  try {
    return { path: MANUAL_USER, text: await fs.readFile(MANUAL_USER, 'utf8'), layer: 'user' }
  } catch { /* 落到内置层 */ }
  try {
    return { path: MANUAL_BUILTIN, text: await fs.readFile(MANUAL_BUILTIN, 'utf8'), layer: 'builtin' }
  } catch {
    return { path: MANUAL_USER, text: '', layer: 'none' }
  }
}
handle('memory:view', async () => {
  const r = await readManualText()
  return { path: r.path, text: r.text, bytes: Buffer.byteLength(r.text, 'utf8'), layer: r.layer }
})
handle('memory:clear', async () => {
  // 清空 = 在用户层写一份只有标题的空白手册（覆盖内置那份），而不是去改安装包里的文件。
  try {
    await fs.mkdir(path.dirname(MANUAL_USER), { recursive: true })
    await fs.writeFile(MANUAL_USER, '# 漫剧制作手册\n', 'utf8')
  } catch (e) {
    throw new Error(`手册清不掉：${e?.message || e}`)
  }
  return { ok: true, path: MANUAL_USER, layer: 'user' }
})

/**
 * 跨会话记忆（core/memory.js）—— 短剧 / 小说各一份，各读各的。
 *
 * 跟上面那个 memory:view/clear 不是一回事，名字故意留着不改：
 * 那两个动的是**项目手册**（prompts/agent-manual.md，跟着代码走、进 git），
 * 下面这批动的是**个人记忆**（<数据根>/memory/<mode>/*.md，跟着人走、不进 git）。
 * 界面上手册挪到「记忆」分类的「项目手册」一栏，个人记忆单独一栏。
 */
handle('mem:stats', async (mode) => memory.stats(mode || 'drama'))
handle('mem:list', async (mode) => memory.list(mode || 'drama'))
handle('mem:search', async (mode, query, opts) => memory.search(mode || 'drama', query, opts || {}))
handle('mem:save', async (mode, input) => memory.save(mode || 'drama', input || {}))
handle('mem:update', async (mode, id, patch) => memory.update(mode || 'drama', id, patch || {}))
handle('mem:forget', async (mode, id) => memory.forget(mode || 'drama', id))
handle('mem:clear', async (mode) => memory.clear(mode || 'drama'))
handle('mem:sweep', async (mode) => memory.sweep(mode || 'drama'))
/** 注入预览：面板要能看见「这一轮模型到底被告知了什么」。与真实注入同源。 */
handle('mem:preview', async (mode) => memory.previewFor(mode || 'drama'))
/** 记忆目录路径：设置页要能「在资源管理器里打开」——记忆是明文 md，让人自己去翻是最可信的核对方式。 */
handle('mem:dir', async (mode) => memory.modeDir(mode || 'drama'))

// 上下文压缩（两个模式都有，按项目存）。设置页要能看见「压过几次、省了多少」，
// 也要能清掉 —— 清掉只删压缩记录，project.json 里的 history 一个字不动。
handle('ctx:status', async (projectId) => compact.status(String(projectId || '')))
handle('ctx:search', async (projectId, query) => compact.search(String(projectId || ''), String(query || '')))
handle('ctx:clear', async (projectId) => ({ cleared: compact.clear(String(projectId || '')) }))
handle('ctx:expand', async (projectId, id) => compact.expand(String(projectId || ''), String(id || '')))

// ---- 记忆星图（nebula）----
/**
 * 星图是一个独立子进程（vendor/nebula/lib/standalone.mjs），一个模式一个实例、
 * 一个端口，各读各的记忆目录。这几个通道只管起停与转发，不碰图本身 ——
 * 图永远由星图自己从 md 文件里建，我们不写第二份真相。
 */
handle('nebula:status', async (mode) => nebula.nebulaStatus(mode || 'drama'))
handle('nebula:start', async (mode) => nebula.nebulaStart(mode || 'drama'))
handle('nebula:stop', async (mode) => nebula.nebulaStop(mode || 'drama'))
/**
 * 记忆星图开在自己的窗口里（用户 m16785：「能不能在自己的软件上另开一个窗口运行，
 * 不做在浏览器里」）。
 *
 * 为什么不嵌在记忆页里：星图那个 Web UI 是 bili 自带的单页应用，自己管路由和刷新，
 * 塞进 iframe 会被记忆页的滚动、快捷键、深浅色一起干扰；单独一窗最省事，也最像
 * 「软件的一部分」—— 有自己的标题栏、任务栏图标，关掉就是关掉。
 *
 * 只开一个：再点就聚焦已有窗口，地址变了（换模式/换端口）才重载。
 */
let nebulaWindow = null
const nebulaIcon = path.join(appRoot, 'build', 'icon.png')

function openNebulaWindow(url) {
  if (nebulaWindow && !nebulaWindow.isDestroyed()) {
    if (nebulaWindow.isMinimized()) nebulaWindow.restore()
    nebulaWindow.focus()
    if (nebulaWindow.webContents.getURL() !== url) nebulaWindow.loadURL(url)
    return nebulaWindow
  }
  nebulaWindow = new BrowserWindow({
    width: 1180,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1A1614' : '#FBF6EF',
    title: '记忆星图',
    ...(fsSyncExists(nebulaIcon) ? { icon: nebulaIcon } : {}),
    autoHideMenuBar: true,
    webPreferences: {
      // 星图页面不认我们的 IPC，别给它挂 preload —— 挂了只是多一层没人用的桥。
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  })
  nebulaWindow.on('closed', () => {
    nebulaWindow = null
  })
  nebulaWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  nebulaWindow.loadURL(url)
  return nebulaWindow
}

handle('nebula:open', async (mode) => {
  const m = mode || 'drama'
  const st = await nebula.nebulaStatus(m)
  if (!st.running) await nebula.nebulaStart(m)
  const url = nebula.nebulaAppUrl(m)
  openNebulaWindow(url)
  return { url, window: true }
})

// 老行为留一个出口：偶尔要拿到系统浏览器里看（比如截图、或者想和别的标签并排）。
handle('nebula:openExternal', async (mode) => {
  const m = mode || 'drama'
  const st = await nebula.nebulaStatus(m)
  if (!st.running) await nebula.nebulaStart(m)
  const url = nebula.nebulaAppUrl(m)
  // 和别的 openExternal 一样过白名单：nebulaAppUrl 现在拼的是 127.0.0.1，
  // 但这条口子不该依赖「上游以后不会改」。真出现 file:/// 就直接拒。
  await shell.openExternal(safeExternalUrl(url))
  return { url, window: false }
})
// 这四条走星图自己的 HTTP 路由（GET /recall、GET /overview、GET /hygiene、
// POST /refresh）。别在这里重算图 —— 图永远由星图从 md 建，我们不写第二份真相。
// 星图没起时这里抛错，界面自己会显示「没在跑」，不用特殊处理。
handle('nebula:recall', async (mode, query, opts = {}) => {
  const m = mode || 'drama'
  const o = opts || {}
  return nebula.nebulaGet(m, '/recall', {
    q: String(query ?? ''),
    limit: o.limit,
    hops: o.hops,
    ids: Array.isArray(o.ids) ? o.ids.join(',') : o.ids,
    seed: o.seed,
  })
})
handle('nebula:overview', async (mode) => nebula.nebulaGet(mode || 'drama', '/overview'))
handle('nebula:hygiene', async (mode) => nebula.nebulaGet(mode || 'drama', '/hygiene'))
handle('nebula:refresh', async (mode) => nebula.nebulaPost(mode || 'drama', '/refresh', {}))

// ---- 开发者文档：现渲一张网页，交给系统浏览器打开 ----
/**
 * 设置页不再就地渲染文档（用户 m16806：只留一个超链接，点了去浏览器看）。
 *
 * 渲染放主进程：渲染进程没有 fs（contextIsolation），把 docs/ 挂成 manju://
 * 又等于开一个任意读的洞。产物落在 <userData>/docs-web/index.html，
 * 每次点击重写一遍 —— 改了 docs/ 里的 md，再点一次链接看到的就是新的。
 *
 * 扫的是 docs/ 顶层：跳过 _ 开头的草稿和 plans/ 这种子目录，免得内部 plan
 * 混进给人看的文档站（原白名单就是为这件事，换成扫描后规则不变、不用手加行）。
 */
const DOCS_DIR = path.join(appRoot, 'docs')
handle('doc:openWeb', async () => {
  const r = await docWeb.renderDocsSite({ docsDir: DOCS_DIR, siteDir: path.join(app.getPath('userData'), 'docs-web') })
  if (!r.files.length) throw new Error('docs/ 里没有可看的 markdown 文档')
  const err = await shell.openPath(assertSafeOpenPath(r.file))
  if (err) throw new Error(`打不开浏览器：${err}`)
  return r
})

/** 默认打开方式：直接把 Windows 的默认应用设置页叫出来。 */
handle('app:openDefaultApps', async () => {
  const url = process.platform === 'win32' ? 'ms-settings:defaultapps' : ''
  if (url) { try { await shell.openExternal(url); return { opened: true } } catch { /* 落到下面 */ } }
  return { opened: false, hint: '这个系统没有可以直接跳转的默认应用设置页' }
})

// ---- Skill 页：列 / 导出 / 导入 / 读单个 ----
handle('skill:list', async (mode) => {
  const list = await skillsPack.listInstalledSkills(mode || 'drama')
  const { zhOf } = await import('./agent/skill-zh.js')
  const { categoryLabel } = await import('./agent/skill-cats.js')
  return list.map((s) => {
    const dir = s.dir ?? s.name
    // 中文名/中文简介只在界面上用；Agent 那边读到的仍是原文（read_skill 不受影响），
    // 所以这里多带两个字段，不覆盖 name / description。
    const zh = zhOf(dir, s.description || '')
    return {
      name: s.name,
      dir,
      description: s.description || '',
      zhName: zh ? zh.name : '',
      zhDescription: zh ? zh.description : '',
      chars: s.chars ?? 0,
      // 归属：common 两栏都看得见；drama / novel 只在自己的模式里
      scope: s.scope || 'common',
      // 分区（按种类归类）与优先级：界面分区渲染 + 「设为优先」都靠这两个字段
      category: s.category || 'other',
      categoryLabel: categoryLabel(mode || 'drama', s.category || 'other'),
      priority: s.priority ?? 0,
      // 开关状态：默认开（skill-switch.json 里只记被关掉的）
      enabled: s.enabled !== false,
    }
  })
})
/**
 * Skill 开关。dir 是目录名（不是 SKILL.md 里的 name）—— 目录名在文件系统里唯一。
 *
 * 关掉一个 skill 之后：list_skills 里还能看见它（标成停用），read_skill 读不到，
 * 所以 Agent 不会照着它干活。这是「停用」而不是「卸载」：文件还在，
 * 想用随时开回来，也不用重新下载。
 */
handle('skill:setEnabled', async (dir, enabled, mode) => {
  const r = skillsPack.setSkillEnabled(String(dir ?? ''), Boolean(enabled), mode || 'drama')
  return r
})
handle('skill:setManyEnabled', async (dirs, enabled, mode) => {
  const r = skillsPack.setManySkillsEnabled(Array.isArray(dirs) ? dirs : [], Boolean(enabled), mode || 'drama')
  return r
})
/**
 * Skill 归属：'common' 两个模式都看得见，'drama' / 'novel' 只在自己的模式里。
 * 传 null 表示「恢复出厂判断」（skill-scope.js 里那两张表）。
 *
 * 为什么单独存一个文件而不是塞进 config：它和 skill-switch.json 是一对
 * （开关 / 归属都是「这个 skill 在界面上的样子」），坏了都不该连累主配置。
 */
handle('skill:setScope', async (dir, scope) => {
  const mod = await import('./agent/skill-scope.js')
  return mod.setScope(String(dir ?? ''), scope || null)
})
/**
 * Skill 分区（按种类归类：去AI味 / 正文写作 / 选题大纲 / …）。
 * cat 传空或 'reset' = 撤销手动归类，回到出厂判断。mode 决定改哪一侧的表。
 */
handle('skill:setCategory', async (dir, cat, mode) => {
  const mod = await import('./agent/skill-cats.js')
  try {
    if (!cat || cat === 'reset') return mod.resetCategory(mode || 'drama', String(dir ?? ''))
    return mod.setCategory(mode || 'drama', String(dir ?? ''), String(cat))
  } catch (e) {
    throw new Error(String(e?.message || e))
  }
})
/**
 * 分区表（有序）。界面渲染分区头要用 label / hint，口径只能有一份 ——
 * 表写在 core/agent/skill-cats.js，前端不再自己抄一份。
 */
handle('skill:categories', async (mode) => {
  const mod = await import('./agent/skill-cats.js')
  return mod.categoriesFor(mode || 'drama')
})
/** Skill 优先级（同类里谁排前面、Agent 默认先用谁）。0 = 默认，100 = 优先。 */
handle('skill:setPriority', async (dir, priority, mode) => {
  const mod = await import('./agent/skill-cats.js')
  try {
    if (priority === null || priority === 'reset') return mod.resetPriority(mode || 'drama', String(dir ?? ''))
    return mod.setPriority(mode || 'drama', String(dir ?? ''), Number(priority) || 0)
  } catch (e) {
    throw new Error(String(e?.message || e))
  }
})
/** 导出：names 传目录名数组；不传 = 全部。返回 JSON 字符串，前端自己存文件。 */
handle('skill:export', async (names, mode) => skillsPack.exportSkillPack(Array.isArray(names) && names.length ? names : null, { mode: mode || 'drama' }))
handle('skill:import', async (text, opts) => skillsPack.importSkillPack(String(text ?? ''), opts || {}))
handle('skill:inspect', async (text) => skillsPack.inspectSkillPack(String(text ?? '')))
/**
 * 读一个 skill 的全部文件给「查看」用。
 * 不能只查本模式的 installDir —— 通用 skill（如 ffmpeg-skill / character-refs / session-handoff）
 * 可能躺在另一侧的 skills-novel/ 或 skills/ 里，按模式只扫一边会返回 0 个文件（B9）。
 * 按 skillDirs 的顺序把本模式 + 另一模式的目录都查一遍，第一个非空结果为准。
 */
handle('skill:read', async (name, mode) => {
  const m = String(mode ?? 'drama')
  const other = m === 'novel' ? 'drama' : 'novel'
  const dirs = []
  const seen = new Set()
  for (const d of [...skillDirs(m), ...skillDirs(other)]) {
    const key = path.resolve(d)
    if (seen.has(key)) continue
    seen.add(key)
    dirs.push(d)
  }
  for (const d of dirs) {
    const files = skillsPack.readSkillFiles(String(name ?? ''), d)
    if (files.length) return files
  }
  return []
})
/**
 * 删 skill（设置页的删除模式）。逐个删，一个失败不影响其它 ——
 * 批量里只要有一个目录已经被人手删了，整批报错会让人以为全没删。
 */
handle('skill:deleteMany', async (dirs, mode) => {
  const names = (Array.isArray(dirs) ? dirs : []).map((x) => String(x ?? '')).filter(Boolean)
  if (!names.length) throw new Error('没选要删的 Skill')
  const done = []
  const failed = []
  for (const d of names) {
    try {
      done.push(await skillsPack.uninstallSkill(d, String(mode ?? 'drama')))
    } catch (e) {
      failed.push({ dir: d, error: String(e?.message || e) })
    }
  }
  return { done, failed }
})

// ---- 手动安装插件（画布节点 / 供应商通道 / Skill 三种目标）----
/** 插件落地目录：userdata/nodes/。按 target 分子目录，避免同名互相盖。 */
const nodesRoot = () => path.join(store.dataRoot(), 'nodes')

/**
 * 落地前先看内容，别把「一个 404 网页」当成节点文件存进去。
 *
 * 以前这两条入口只做「复制/下载 + 写盘」：地址填错拿到的是 HTML 错误页，
 * 也会被当成 node.js 存进 userdata/nodes，下次加载画布时才炸，而那时
 * 用户已经不知道是哪一步引入的。这里按扩展名分三档：
 *   .js/.mjs/.cjs → 必须是合法节点产物（元数据注释 + name 对齐 + manjuNodes 导出）
 *   .json        → 必须能 JSON.parse
 *   .md          → 必须是文本，且不能是 HTML 错误页
 */
function assertNodeFileLooksRight(fileName, source) {
  const ext = path.extname(fileName).toLowerCase()
  if (ext === '.json') {
    try {
      JSON.parse(source)
    } catch (e) {
      throw new Error(`这不是一个合法的 JSON 文件：${String(e?.message || e).slice(0, 120)}`)
    }
    return
  }
  if (ext === '.md') {
    if (/^\s*(<!doctype\s+html|<html[\s>])/i.test(source)) {
      throw new Error('下载到的是一张网页，不是节点说明文件。多半是地址填错了，或者那个链接需要登录。')
    }
    return
  }
  // .js / .mjs / .cjs：走插件市场同一套校验
  plugins.validatePlugin('node', fileName, source)
}

handle('node:installFile', async (target) => {
  const r = await dialog.showOpenDialog(getWin(), {
    title: '选一个节点文件',
    properties: ['openFile'],
    filters: [{ name: '节点文件', extensions: ['js', 'mjs', 'cjs', 'json', 'md'] }],
  })
  if (r.canceled || !r.filePaths.length) return { canceled: true }
  const src = r.filePaths[0]
  const name = path.basename(src)
  // 只读一次、判一次：大于 20MB 的直接拒，免得把整个大文件读进内存
  const st = await fs.stat(src)
  if (st.size > 20 * 1024 * 1024) throw new Error('文件超过 20MB，不像是节点文件')
  const source = await fs.readFile(src, 'utf8')
  assertNodeFileLooksRight(name, source)
  const dir = path.join(nodesRoot(), safeName(target || 'canvas'))
  await fs.mkdir(dir, { recursive: true })
  const dest = path.join(dir, name)
  await fs.copyFile(src, dest)
  return { canceled: false, path: dest, name }
})
handle('node:installUrl', async (url, target, opts = {}) => {
  const u = String(url || '').trim()
  if (!/^https?:\/\//i.test(u)) throw new Error('要给一个 http(s) 地址')
  // 复用插件市场那个下载器：手动跟重定向、每跳重校验协议、30 秒超时、
  // 按 Content-Length 预检、流式累加超限立刻中断。
  const { buf } = await downloadPlugin(u, 20 * 1024 * 1024)
  const base = safeName(path.basename(new URL(u).pathname) || 'node.js')
  const source = buf.toString('utf8')
  assertNodeFileLooksRight(base, source)
  const dir = path.join(nodesRoot(), safeName(target || 'canvas'))
  await fs.mkdir(dir, { recursive: true })
  let dest = path.join(dir, base)
  // 不给「强制安装」就不覆盖同版本：已存在时加序号另存
  if (!opts.force && fsSyncExists(dest)) {
    const ext = path.extname(base)
    dest = path.join(dir, `${path.basename(base, ext)}-${Date.now()}${ext}`)
  }
  await fs.writeFile(dest, buf)
  return { path: dest, name: path.basename(dest), bytes: buf.length, forced: Boolean(opts.force) }
})

// ---- 插件市场 ----
/**
 * 从 URL 下载插件产物。
 *
 * 只放行 http/https，手动跟重定向（最多 5 跳，每一跳都重新校验协议 —— 否则
 * 一个 302 就能把 https 降成 file:// 或者内网地址），30 秒超时，超过限额立刻中断
 * 下载而不是先收完再判。这几条对应报告 §9.3 的下载器约束。
 */
/** 把 raw.githubusercontent.com 的地址换到 jsDelivr 镜像（同一个仓库、同一个文件）。 */
function cdnMirrorOf(url) {
  try {
    const u = new URL(url)
    if (u.hostname !== 'raw.githubusercontent.com') return ''
    const seg = u.pathname.replace(/^\/+/, '').split('/')
    if (seg.length < 4) return ''
    const [owner, repo, branch, ...rest] = seg
    return `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${branch}/${rest.join('/')}`
  } catch {
    return ''
  }
}

async function downloadPlugin(url, maxBytes) {
  const start = String(url || '').trim()
  try {
    return await downloadPluginOnce(start, maxBytes)
  } catch (e) {
    // 国内直连 raw.githubusercontent 经常被 reset。同一个文件 jsDelivr 能拿到，镜像一次不算换源。
    const mirror = cdnMirrorOf(start)
    if (!mirror) throw e
    try {
      return await downloadPluginOnce(mirror, maxBytes)
    } catch (e2) {
      throw new Error(`${e?.message || e}（换 jsDelivr 镜像也没成：${e2?.message || e2}）`)
    }
  }
}

async function downloadPluginOnce(url, maxBytes) {
  const start = String(url || '').trim()
  if (!/^https?:\/\//i.test(start)) throw new Error('插件地址必须是 http(s)')
  let current = start
  for (let hop = 0; hop <= 5; hop++) {
    if (!/^https?:\/\//i.test(current)) throw new Error(`重定向到了不允许的协议：${current.slice(0, 60)}`)
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 30000)
    try {
      const res = await net.fetch(current, { method: 'GET', redirect: 'manual', signal: ctrl.signal })
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location')
        if (!loc) throw new Error(`HTTP ${res.status} 但没给 Location`)
        current = new URL(loc, current).toString()
        continue
      }
      if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}`)
      // 有 Content-Length 就先挡一次，省得白下 200MB
      const declared = Number(res.headers.get('content-length') || 0)
      if (declared > maxBytes) throw new Error(`插件文件太大（${(declared / 1048576).toFixed(1)}MB，上限 ${(maxBytes / 1048576).toFixed(0)}MB）`)
      const chunks = []
      let total = 0
      for await (const chunk of res.body) {
        total += chunk.length
        if (total > maxBytes) throw new Error(`插件文件超过 ${(maxBytes / 1048576).toFixed(0)}MB 上限，已中断`)
        chunks.push(Buffer.from(chunk))
      }
      return { buf: Buffer.concat(chunks), finalUrl: current }
    } finally {
      clearTimeout(timer)
    }
  }
  throw new Error('重定向次数太多（超过 5 跳）')
}

/** 已安装清单。type 不传 = 全部五类。 */
handle('plugin:list', async (type) => plugins.listPlugins(store.dataRoot(), String(type || '')))
/** 只看不装：把产物内容过一遍校验，返回它会是什么样子。 */
handle('plugin:inspect', async (type, fileName, source) =>
  plugins.inspectSource(String(type || ''), String(fileName || ''), String(source ?? '')))
/**
 * 装本地文件。走系统文件对话框选文件，或者前端直接把内容传进来（source）。
 * 前端传内容这条路是给「用户从剪贴板/下载目录里已经拿到文本」用的，少一次对话框。
 *
 * type 传空 = 按文件名自动判（plugins.guessType）。界面上已经不再让人先选类型了，
 * 判不出来才报错 —— 报错里带上文件名，用户一看就知道是命名不合规。
 */
handle('plugin:installFile', async (type, opts = {}) => {
  let kind = String(type || '')
  let fileName = String(opts.fileName || '').trim()
  let source = typeof opts.source === 'string' ? opts.source : ''
  if (!source) {
    const r = await dialog.showOpenDialog(getWin(), {
      title: '选一个插件文件',
      properties: ['openFile'],
      filters: [{ name: '插件', extensions: ['js', 'mjs', 'cjs', 'md', 'zip'] }],
    })
    if (r.canceled || !r.filePaths.length) return { canceled: true }
    const src = r.filePaths[0]
    fileName = path.basename(src)
    if (!kind) kind = plugins.guessType(fileName)
    if (!kind) throw new Error(`这个文件名看不出是哪种插件：${fileName}（要 .umd.js / .tool.js / .ext.js / .agent.zip / .md / .zip）`)
    if (/\.zip$/i.test(fileName)) {
      const buf = await fs.readFile(src)
      const out = plugins.installZip(store.dataRoot(), kind, buf, { force: Boolean(opts.force), fallbackName: path.basename(fileName, '.zip') })
      return { canceled: false, ...out }
    }
    source = await fs.readFile(src, 'utf8')
  }
  if (!kind) kind = plugins.guessType(fileName)
  if (!kind) throw new Error(`这个文件名看不出是哪种插件：${fileName}`)
  const out = plugins.installFile(store.dataRoot(), kind, fileName, source, { force: Boolean(opts.force) })
  return { canceled: false, ...out }
})
/** 装 ZIP（skill / agent 这种目录型）。前端把 base64 传进来，或者走对话框。 */
handle('plugin:installZip', async (type, opts = {}) => {
  const kind = String(type || '')
  let buf = null
  let fallbackName = String(opts.name || '').trim()
  if (opts.base64) {
    buf = Buffer.from(String(opts.base64), 'base64')
    if (!fallbackName) fallbackName = 'plugin'
  } else {
    const r = await dialog.showOpenDialog(getWin(), {
      title: '选一个插件包',
      properties: ['openFile'],
      filters: [{ name: '插件包', extensions: ['zip'] }],
    })
    if (r.canceled || !r.filePaths.length) return { canceled: true }
    buf = await fs.readFile(r.filePaths[0])
    fallbackName = path.basename(r.filePaths[0], '.zip')
  }
  const out = plugins.installZip(store.dataRoot(), kind, buf, { force: Boolean(opts.force), fallbackName })
  return { canceled: false, ...out }
})
/**
 * 从网址装插件 —— 先「看清楚是什么」，再决定装不装。
 *
 * 2026-12-06 审计：原来点一下「从网址安装」，下载完就直接落盘生效，中间不给用户
 * 看任何东西。插件是能读项目、能联网的代码，用户至少要看见「它叫什么、谁写的、
 * 它自己说自己是干什么的」才有资格判断要不要装。
 *
 * 所以拆成两步：
 *   1. plugin:inspectUrl —— 下载 + 校验 + 只读预览（不写盘），把文件留在内存里，
 *      给一个 5 分钟有效的 token；
 *   2. plugin:installUrl —— 带 token 来装，直接用内存里那份，不重复下载。
 * 不带 token 直接调 installUrl 也仍然能用（老路径/脚本调用），但界面上必须走预览。
 */
const pendingPluginDl = new Map()
const PLUGIN_DL_TTL = 5 * 60 * 1000
function sweepPendingPluginDl() {
  const now = Date.now()
  for (const [k, v] of pendingPluginDl) {
    if (now - v.at > PLUGIN_DL_TTL) pendingPluginDl.delete(k)
  }
  // 再兜一层：内存里最多留 8 份，多的按最旧丢
  while (pendingPluginDl.size > 8) {
    const oldest = [...pendingPluginDl.entries()].sort((a, b) => a[1].at - b[1].at)[0]
    if (!oldest) break
    pendingPluginDl.delete(oldest[0])
  }
}
handle('plugin:inspectUrl', async (type, url) => {
  sweepPendingPluginDl()
  const { buf, finalUrl } = await downloadPlugin(url, plugins.MAX_PROVIDER)
  const base = decodeURIComponent(path.basename(new URL(finalUrl).pathname || ''))
  if (!base) throw new Error('地址里看不出文件名，换成直链再试')
  let kind = String(type || '')
  if (!kind) kind = plugins.guessType(base)
  if (!kind) throw new Error(`这个文件名看不出是哪种插件：${base}（要 .umd.js / .tool.js / .ext.js / .agent.zip / .md / .zip）`)
  const token = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  pendingPluginDl.set(token, { buf, finalUrl, base, kind, at: Date.now() })
  // 文件型能读出元数据；zip 型（技能/Agent 团队）只能报包名，装完才有清单
  let meta = {}
  if (!/\.zip$/i.test(base)) {
    const r = plugins.inspectSource(kind, base, buf.toString('utf8'))
    meta = r?.ok
      ? { name: r.name, version: r.version, meta: r.meta || {}, notices: r.notices || [] }
      : { error: r?.error || '读不出元数据' }
  }
  return {
    token, url: finalUrl, fileName: base, type: kind, bytes: buf.length,
    name: meta.name || base.replace(/\.(zip|md|js|mjs|cjs)$/i, ''),
    version: meta.version || '',
    displayName: meta.meta?.displayName || meta.meta?.name || '',
    description: meta.meta?.description || '',
    author: meta.meta?.author || '',
    metaError: meta.error || '',
    // 2026-12-06 审计（R31）：把「它会联网 / 会读文件 / 会写文件」这类提醒带回界面，
    // 让用户在下决心之前看见。空数组 = 没扫出什么。
    notices: meta.notices || [],
    zipped: /\.zip$/i.test(base),
  }
})
/** 从网址装：下载 → 按扩展名分流到 installZip / installFile。type 空 = 按文件名判。 */
handle('plugin:installUrl', async (type, url, opts = {}) => {
  sweepPendingPluginDl()
  let buf
  let finalUrl
  let base
  let kind = String(type || '')
  const cached = opts && opts.token ? pendingPluginDl.get(String(opts.token)) : null
  if (cached) {
    // 走预览那条路：用刚下载好的那份，不重复下载；token 一次性
    pendingPluginDl.delete(String(opts.token))
    buf = cached.buf
    finalUrl = cached.finalUrl
    base = cached.base
    if (!kind) kind = cached.kind
  } else {
    const r = await downloadPlugin(url, plugins.MAX_PROVIDER)
    buf = r.buf
    finalUrl = r.finalUrl
    base = decodeURIComponent(path.basename(new URL(finalUrl).pathname || ''))
  }
  if (!base) throw new Error('地址里看不出文件名，换成直链再试')
  if (!kind) kind = plugins.guessType(base)
  if (!kind) throw new Error(`这个文件名看不出是哪种插件：${base}（要 .umd.js / .tool.js / .ext.js / .agent.zip / .md / .zip）`)
  if (/\.zip$/i.test(base)) {
    const out = plugins.installZip(store.dataRoot(), kind, buf, { force: Boolean(opts.force), fallbackName: base.replace(/\.zip$/i, '') })
    return { ...out, bytes: buf.length, url: finalUrl }
  }
  const out = plugins.installFile(store.dataRoot(), kind, base, buf.toString('utf8'), { force: Boolean(opts.force) })
  return { ...out, bytes: buf.length, url: finalUrl }
})
/** 启用 / 禁用。用 <name>.disabled 空标记，删标记就是启用。 */
handle('plugin:setEnabled', async (type, name, enabled) =>
  plugins.setEnabled(store.dataRoot(), String(type || ''), String(name || ''), Boolean(enabled)))
/** 卸载：删产物 + 标记。 */
handle('plugin:uninstall', async (type, name) =>
  plugins.uninstall(store.dataRoot(), String(type || ''), String(name || '')))
/** 单个插件的设置：读它的 configRules + 已存的值（没声明设置项时 hasForm=false）。 */
handle('plugin:source', async (type, name) =>
  plugins.readPluginSource(store.dataRoot(), String(type || ''), String(name || '')))
handle('plugin:config:get', async (type, name) =>
  plugins.readPluginConfig(store.dataRoot(), String(type || ''), String(name || '')))
/** 存单个插件的设置（按 rules 收敛后再落盘）。 */
handle('plugin:config:save', async (type, name, values) =>
  plugins.savePluginConfig(store.dataRoot(), String(type || ''), String(name || ''), values))

// ---- 插件市场：索引 + 一键安装 ----
/**
 * 市场清单：索引条目 + 已装状态合并后给前端。
 *
 * 这里不联网。索引是本地文件（或内置那份），「已装/可升级」是跟
 * plugins.listPlugins 现算的 —— 所以打开市场页永远是准的，也不会有
 * 「网络不好就一片空白」这种状态。
 */
/**
 * 多源订阅：索引可以来自好几个地址（官方 / 自建 / 别人的），并列显示、按 id 去重。
 * 订阅清单存在配置 dev.marketSources 里；每份索引缓存 1 小时，失败不阻塞其它源。
 */
const MARKET_CACHE_TTL_MS = 60 * 60 * 1000
const marketCacheDir = () => path.join(store.dataRoot(), 'plugins', 'cache')

function marketSourceList() {
  const cfg = store.loadConfig() || {}
  const raw = cfg?.dev?.marketSources
  return Array.isArray(raw) ? raw.map((s) => String(s || '').trim()).filter(Boolean) : []
}

async function fetchMarketIndex(url) {
  const key = crypto.createHash('sha1').update(String(url)).digest('hex')
  const file = path.join(marketCacheDir(), `${key}.json`)
  // 有的静态托管/Windows 编辑器会给文件加 UTF-8 BOM，JSON.parse 不认它
  const parseJson = (text) => JSON.parse(String(text).replace(/^\uFEFF/, ''))
  try {
    const st = await fs.stat(file)
    if (Date.now() - st.mtimeMs < MARKET_CACHE_TTL_MS) {
      return { raw: parseJson(await fs.readFile(file, 'utf8')), url, cached: true }
    }
  } catch { /* 没缓存或缓存坏了：重新拉 */ }
  const { buf, finalUrl } = await downloadPlugin(String(url), 16 * 1024 * 1024)
  const parsed = parseJson(buf.toString('utf8'))
  await fs.mkdir(marketCacheDir(), { recursive: true })
  await fs.writeFile(file, JSON.stringify(parsed), 'utf8')
  return { raw: parsed, url: finalUrl || String(url), cached: false }
}

handle('market:list', async () => {
  const root = store.dataRoot()
  const { index, source, file, error } = pluginMarket.readIndex(root)
  const parts = [{ items: index.items, sourceUrl: source === 'local' ? String(file || '') : 'builtin', name: index.name }]
  const errors = []
  const sources = marketSourceList()
  for (const url of sources) {
    try {
      const got = await fetchMarketIndex(url)
      const norm = pluginMarket.normalizeIndex(got.raw)
      parts.push({ items: norm.items, sourceUrl: url, name: norm.name, updated: norm.updated })
    } catch (e) {
      errors.push(`${url}：${String(e?.message || e).slice(0, 120)}`)
    }
  }
  const merged = pluginMarket.mergeIndexes(parts)
  const installed = plugins.listPlugins(root, '')
  const appVer = app.getVersion()
  const items = pluginMarket.mergeInstalled(merged, installed).map((it) => {
    // 外部宿主的产物已经能装了（tool 走兼容层；node/ext 装得进、配得了）。
    // 所以不再有「仅目录」—— 只剩「装了以后能跑多远」的差别：node/ext 的界面本体
    // 要对方的运行时（Vue + 节点图 / 编辑器扩展点），用 needsRuntime 标出来。
    const foreign = false
    const needsRuntime = Boolean(it.engine && it.engine !== 'manju' && (it.type === 'node' || it.type === 'ext'))
    // minApp：版本不够就别给装 —— 装上一个依赖新接口的插件，下一次打开那一页就白屏
    let incompatible = ''
    if (!foreign && it.minApp) {
      try {
        if (plugins.semverOrder(appVer, it.minApp) < 0) incompatible = `要 ${it.minApp} 或更新的版本（现在是 ${appVer}）`
      } catch { /* 版本号比较不了就当兼容 */ }
    }
    return { ...it, foreign, needsRuntime, incompatible }
  })
  return {
    source,
    file,
    error: [error, ...errors].filter(Boolean).join('；'),
    appVersion: appVer,
    name: index.name,
    updated: index.updated,
    sources,
    items,
    types: pluginMarket.typesIn(items),
  }
})

/** 订阅清单的增删（数据源列表，不是索引内容本身）。 */
handle('market:sources', async () => ({ list: marketSourceList() }))
handle('market:sourcesAdd', async (url) => {
  const u = String(url || '').trim()
  if (!/^https?:\/\//i.test(u)) throw new Error('索引地址要是 http(s) 开头的直链')
  const list = marketSourceList()
  if (list.includes(u)) return { list }
  list.push(u)
  store.patchConfig({ dev: { marketSources: list } })
  return { list }
})
handle('market:sourcesRemove', async (url) => {
  const u = String(url || '').trim()
  const list = marketSourceList().filter((x) => x !== u)
  store.patchConfig({ dev: { marketSources: list } })
  // 顺手把它的缓存删掉：下次再加回来时拿的是最新那份
  try {
    const key = crypto.createHash('sha1').update(u).digest('hex')
    await fs.unlink(path.join(marketCacheDir(), `${key}.json`))
  } catch { /* 没有缓存 */ }
  return { list }
})
/** 换一份索引：传 raw（JSON 对象/字符串）或 url（http(s) 直链去拉）。 */
handle('market:setIndex', async (opts = {}) => {
  const root = store.dataRoot()
  let raw = opts.raw
  if (!raw && opts.url) {
    // GitHub Pages 的 CDN 会在切换边缘节点时把旧索引再喂回来（实测：刚发布完
    // 拉到的是 58 条的旧版，隔几分钟才 59 条）。加个一次性参数绕过缓存，
    // 否则用户点「拉取索引」会以为没更新成功。
    const bust = `cb=${Date.now()}`
    const fetchUrl = `${opts.url}${String(opts.url).includes('?') ? '&' : '?'}${bust}`
    const { buf, finalUrl } = await downloadPlugin(fetchUrl, plugins.MAX_PROVIDER)
    // 必须先 parse 再 save：saveIndex 收的是对象，直接把字符串丢进去会被
    // normalizeIndex 当成「不是对象」→ 存下一份空索引（踩过：界面显示 0 条）
    let parsed
    try { parsed = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, '')) } catch (e) { throw new Error(`索引不是合法 JSON：${e?.message || e}`) }
    const saved = pluginMarket.saveIndex(root, parsed)
    return { ...saved, from: finalUrl }
  }
  if (typeof raw === 'string') {
    let parsed
    try { parsed = JSON.parse(String(raw).replace(/^\uFEFF/, '')) } catch (e) { throw new Error(`索引不是合法 JSON：${e?.message || e}`) }
    raw = parsed
  }
  if (!raw) throw new Error('没给索引内容')
  const saved = pluginMarket.saveIndex(root, raw)
  return { ...saved, from: 'local' }
})
/** 回到内置索引（删掉自定义那份）。 */
handle('market:reset', async () => pluginMarket.resetIndex(store.dataRoot()))
/**
 * 一键安装市场里的某一条。
 *
 * 两种来源都在这里收口：
 *   file —— 仓库内相对路径（只允许 market/ 下，索引层已校验过一次，
 *           这里再 path.resolve 一次防止有人手改 market.json 绕过）
 *   url  —— http(s) 直链，走同一个 downloadPlugin（5 跳 / 30 秒 / 限额）
 * 装完统一返回 plugins.installFile / installZip 的结果。
 */
handle('market:install', async (id, opts = {}) => {
  const root = store.dataRoot()
  const want = String(id || '')
  // 先看本地那份索引，再翻订阅源 —— 装的时候不能只认主索引，
  // 否则「从订阅源看到的插件」点安装会报「索引里没有这一条」。
  let it = pluginMarket.findItem(pluginMarket.readIndex(root).index.items, want)
  const tried = []
  if (!it) {
    for (const url of marketSourceList()) {
      try {
        const got = await fetchMarketIndex(url)
        const norm = pluginMarket.normalizeIndex(got.raw)
        it = pluginMarket.findItem(norm.items, want)
        if (it) break
      } catch (e) {
        tried.push(`${url}：${String(e?.message || e).slice(0, 80)}`)
      }
    }
  }
  if (!it) throw new Error(`索引里没有这一条：${id}${tried.length ? `（订阅源读不动：${tried.join('；')}）` : ''}`)
  // 工具插件有兼容层（换 import 协议 + createTools 适配），可以真装；节点/扩展仍然是外部格式。
  const compatInstallable = true // 2026-12-06：三类外部格式都能装（节点/扩展装进来后由宿主侧适配）
  if (it.engine && it.engine !== 'manju' && !compatInstallable) {
    throw new Error(`「${it.displayName || it.name}」是外部宿主格式的原生插件，当前宿主装不了 —— 留在市场里是当参考目录`)
  }
  const force = Boolean(opts.force)
  let buf = null
  let fileName = ''
  if (it.file) {
    const abs = path.resolve(appRoot, it.file)
    const base = path.resolve(appRoot, pluginMarket.MARKET_ASSET_DIR)
    if (!abs.startsWith(base + path.sep)) throw new Error(`条目指向了市场目录之外：${it.file}`)
    buf = await fs.readFile(abs)
    fileName = path.basename(abs)
  } else {
    const got = await downloadPlugin(it.url, plugins.maxBytesFor(it.type))
    buf = got.buf
    fileName = decodeURIComponent(path.basename(new URL(got.finalUrl).pathname || ''))
    if (!fileName) throw new Error('地址里看不出文件名，换成直链再试')
  }
  // 外部格式的工具插件，文件名主干未必等于元数据 name —— 按 name 落盘，否则装好调不动。
  if (it.type === 'tool') fileName = plugins.fileNameForTool(fileName, Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || ''))
  // 索引里给了 sha256 就必须对上：下载到半截、CDN 回错源、索引被改，都在这里拦住。
  // 放在分支之前 —— zip（skill / agent 包）同样要校验，别只保护单文件。
  let verified = false
  if (it.sha256) {
    const got = crypto.createHash('sha256').update(buf).digest('hex')
    if (got !== it.sha256) {
      throw new Error(`文件校验失败：索引里的 sha256 是 ${it.sha256.slice(0, 12)}…，下回来的是 ${got.slice(0, 12)}…。多半是地址指向了别的版本，先点「刷新」再试。`)
    }
    verified = true
  }
  if (/\.zip$/i.test(fileName)) {
    const out = plugins.installZip(root, it.type, buf, { force, fallbackName: fileName.replace(/\.zip$/i, '') })
    return { ...out, from: it.file || it.url, bytes: buf.length, verified }
  }
  const out = plugins.installFile(root, it.type, fileName, buf.toString('utf8'), { force })
  return { ...out, from: it.file || it.url, bytes: buf.length, verified }
})

// ---- Agent 预设：谁坐在导演旁边干活（设置页 · Agent 预设 + 右上角下拉共用） ----
/**
 * 列出全部预设 + 当前选中的是谁 + 每个人的正文（正文不大，一次给全，省一轮往返）。
 *
 * 每条带 `scope`：'maker' / 'editor' / 'novel' 是模式专属，'any' 是通用
 * （两个创作模式共用同一份记录 —— 改一边另一边跟着变）。
 * 传 runner 时只回这个模式用得上的那批（专属 + 通用）；传 'any' 只回通用的。
 */
handle('preset:list', async (runner) => {
  const root = store.dataRoot()
  const only = runner ? String(runner) : ''
  // 三个 runner 各记各的 active（见 core/agent-presets.js 的 activeMap）：
  // 换小说模式那位，不该把短剧模式的「制作 Agent」顶掉。
  const byRunner = presets.activeByRunner(root)
  const picked = only ? byRunner[only] || '' : byRunner[presets.RUNNERS[0]] || ''
  const items = presets
    .presetsFor(root, only || '')
    .map((p) => ({
      ...p,
      prompt: (() => {
        try { return presets.readPresetPrompt(root, p.id) } catch { return '' }
      })(),
    }))
  return {
    active: picked,
    byRunner,
    runners: presets.RUNNERS,
    items,
  }
})
handle('preset:setActive', async (id) => presets.setActivePreset(store.dataRoot(), String(id || '')))
handle('preset:add', async (payload) => presets.addPreset(store.dataRoot(), payload || {}))
handle('preset:update', async (id, patch) => presets.updatePreset(store.dataRoot(), String(id || ''), patch || {}))
handle('preset:remove', async (id) => presets.removePreset(store.dataRoot(), String(id || '')))

// ---- MCP 服务地址：端口可改、可探活 ----
handle('mcp:port', async () => mcpPort())

/**
 * 本机 MCP HTTP 服务：真正跑起来的那个（2026-12-06 补）。
 *
 * 之前只有 stdio 通道（mcp-server.mjs），设置页却显示端口、承诺「占用时自动顺延」、
 * 还给了「复制 HTTP 配置」按钮 —— 客户端照着填永远连不上。
 * 现在由 core/mcp/local-server.js 起一个只监听 127.0.0.1 的端点，
 * 复用同一套 createMcpServer，所以暴露面仍然是「只读工具」，出图出片碰不到。
 *
 * 三个开关点：软件启动后起一次、改配置时对齐、退出时关掉。
 * 任何失败都只写日志，绝不让主进程因为「一个可选服务没起来」而崩。
 */


/** 界面切项目时告诉主进程 —— MCP 工具里带着 projectId，换项目必须重建。 */
handle('mcp:setActiveProject', async (id) => {
  const next = String(id || '')
  if (next === activeProjectId) return { ok: true, changed: false }
  activeProjectId = next
  const r = await mcpSync()
  return { ok: true, changed: true, ...r }
})

handle('mcp:savePort', async (port) => {
  const p = Number(port)
  if (!Number.isFinite(p) || p < 1024 || p > 65535) throw new Error('端口要在 1024–65535 之间')
  await store.patchConfig({ mcp: { port: Math.round(p) } })
  // 端口改了就立刻换监听，不用等下次启动（顺延逻辑在 local-server 里）
  const r = await mcpSync()
  return { port: Math.round(p), up: r.up, actualPort: r.port, url: r.url }
})
/** 探活：真去敲一下自己的 /mcp。连不上就是「已关闭」，不当错误抛。 */
handle('mcp:liveStatus', async () => {
  const port = mcpPort()
  // 优先报「真正在听的那个端口」——被占用顺延后配置值和实际值会不一样。
  const actual = mcpHttpPort || port
  const url = `http://127.0.0.1:${actual}/mcp`
  const t0 = Date.now()
  try {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 1200)
    const res = await net.fetch(url, { method: 'GET', signal: ctrl.signal })
    clearTimeout(timer)
    return {
      up: true, port: actual, url, status: res.status, ms: Date.now() - t0,
      project: mcpHttpProject, configuredPort: port,
    }
  } catch (e) {
    return {
      up: false, port: actual, url, configuredPort: port,
      error: e?.name === 'AbortError' ? '超时' : (e?.message || '连不上'), ms: Date.now() - t0,
    }
  }
})

// ---- 网络：代理三态 + 测试 ----
handle('net:get', async () => {
  const net = store.loadConfig()?.net ?? { mode: 'none', proxy: '', noProxy: '', lastTest: null }
  // 把「真正生效的那一层」一起回给界面：config 里写的和实际装上的可能不一致
  // （比如填了个 SOCKS 地址，被拒绝了就只能直连）。
  return {
    ...net,
    effective: netProxy.describeEffective(),
    effectivePolicy: netProxy.effectivePolicy(),
    diagnostics: netProxy.currentDiagnostics(),
  }
})
handle('net:save', async (patch) => {
  const src = patch && typeof patch === 'object' ? patch : {}
  const mode = ['none', 'system', 'custom'].includes(src.mode) ? src.mode : 'none'
  const proxy = String(src.proxy ?? '').trim()
  const noProxy = String(src.noProxy ?? '').trim()
  await store.patchConfig({ net: { mode, proxy, noProxy } })
  const applied = await applyNetProxy({ mode, proxy, noProxy })
  return {
    mode, proxy, noProxy, ...applied,
    effective: netProxy.describeEffective(),
    effectivePolicy: netProxy.effectivePolicy(),
  }
})
/**
 * 把代理设置装到两处：
 *   1. Electron session —— 渲染进程里的 <img>/<video>/fetch 走它
 *   2. Node 全局 dispatcher —— core/* 的所有 AI / 媒体请求走它
 * 只做第 1 步的话，设置页看着生效了，实际发请求的全是直连（这就是以前的 bug）。
 */
/** 测试：发一个真实请求，并回报这个地址实际是被代理了还是直连。 */
handle('net:test', async (patch) => {
  const src = patch && typeof patch === 'object' ? patch : {}
  const mode = ['none', 'system', 'custom'].includes(src.mode) ? src.mode : 'none'
  const proxy = String(src.proxy ?? '').trim()
  const noProxy = String(src.noProxy ?? '').trim()
  const url = String(src.url || 'https://www.baidu.com/robots.txt')
  const applied = await applyNetProxy({ mode, proxy, noProxy })
  // 用 Node 的 fetch 而不是 Electron 的 net.fetch：真正要验的是 core/* 那条路，
  // 拿 Electron 的 net 测出来的「成功」对 AI 请求毫无意义。
  const route = netProxy.routeFor(url)
  const t0 = Date.now()
  try {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 10000)
    const res = await fetch(url, { method: 'GET', signal: ctrl.signal })
    clearTimeout(timer)
    const out = {
      ok: res.ok, status: res.status, ms: Date.now() - t0, url, route,
      policy: netProxy.describeEffective(), diagnostics: applied.node.diagnostics,
    }
    await store.patchConfig({ net: { lastTest: out } })
    return out
  } catch (e) {
    const out = {
      ok: false, status: 0, ms: Date.now() - t0, url, route,
      policy: netProxy.describeEffective(), diagnostics: applied.node.diagnostics,
      error: e?.name === 'AbortError' ? '超时（10 秒）' : (e?.message || '失败'),
    }
    await store.patchConfig({ net: { lastTest: out } })
    return out
  }
})

}
