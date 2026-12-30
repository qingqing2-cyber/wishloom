/**
 * 插件注册表 —— 本地插件目录 + 版本比较 + 启停 + 原子安装。
 *
 * 五类插件（照参考实现，见报告 §6.2）：
 *   node  —— 画布节点      <name>.umd.js       首行 /*! manjuNode:{...} *\/
 *   tool  —— 工具          <name>.tool.js      首行 /*! manjuTool:{...} *\/
 *   ext   —— 界面扩展      <name>.ext.js       首行 /*! manjuExt:{...} *\/
 *   skill —— 技能          <name>/SKILL.md     frontmatter name/description
 *   agent —— Agent 团队    <name>/team.json
 *
 * 文件布局：userdata/plugins/<type>/<name>…（目录型）/ <name>.<ext>（文件型）
 * 元数据：产物首行 JSON 注释（只读第一行，不解析整个 bundle）
 * 启停：同目录放空文件 `<name>.disabled`（存在即禁用），跟参考实现一致 ——
 *       状态与插件同目录，卸载时一起删，不会留下孤儿状态。
 * 版本：严格 SemVer，装新版本必须比已装的大（force 例外，只在开发者选项里给）。
 * 原子性：先写 staging 目录 → 旧的改名 .bak → 新的 rename 到位 → 删 .bak；
 *         中途失败把 .bak 改回去，不留半装状态。
 */
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { readZip } from './plugin-zip.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = path.resolve(HERE, '..')

export const PLUGIN_TYPES = ['node', 'tool', 'ext', 'skill', 'agent']

/** 各类型的文件名规则（报告 §6.2，前缀换成 manju 自己的名字）。 */
export const TYPE_PATTERNS = {
  node: /^[^\\/:*?"<>|]+\.umd\.js$/,
  tool: /^[^\\/:*?"<>|]+\.tool\.js$/,
  ext: /^(?:[^\\/:*?"<>|]+\.ext\.js|ext-[^\\/:*?"<>|]+\.umd\.js)$/,
  skill: /\.(md|zip|tar|tar\.gz|tgz)$/i,
  agent: /^[a-z][a-zA-Z0-9]*\.agent\.zip$/,
}

/** 元数据首行注释的标签名（每个类型一个）。 */
export const META_TAG = {
  node: 'manjuNode',
  tool: 'manjuTool',
  ext: 'manjuExt',
}

/**
 * 按文件名猜类型（安装时用，省掉让用户先选一遍类型）。
 *
 * 顺序有讲究：`.agent.zip` 必须先于 `.zip` 判，否则所有 agent 包都会被当成
 * 泛 skill 包。判不出来返回空串 —— 调用方据此提示「这个文件名看不出类型」，
 * 而不是默默按 node 装进去然后校验失败。
 */
export function guessType(fileName) {
  const n = String(fileName ?? '').replace(/\\/g, '/').split('/').pop() || ''
  if (!n) return ''
  if (/\.agent\.zip$/i.test(n)) return 'agent'
  // ext 必须在通用 .umd.js（node）之前判：TYPE_PATTERNS.ext 里有 ext-*.umd.js 这种命名，
  // 排在 node 后面会永远被 node 吞掉（测试抓出 ext-bar.umd.js 错判为 node）。
  if (TYPE_PATTERNS.ext.test(n)) return 'ext'
  if (TYPE_PATTERNS.node.test(n)) return 'node'
  if (TYPE_PATTERNS.tool.test(n)) return 'tool'
  // .md / .zip / .tar.gz 这些泛后缀：只有 skill 用
  if (/\.(md|markdown)$/i.test(n)) return 'skill'
  if (/\.(zip|tar|tar\.gz|tgz)$/i.test(n)) return 'skill'
  return ''
}

const MAX_FILE = 20 * 1024 * 1024
const MAX_PROVIDER = 2 * 1024 * 1024

/**
 * Windows may briefly deny a directory rename while Defender/search indexing opens
 * newly extracted files. Retry only transient sharing/permission errors; keep the
 * final error intact so a real permission failure still reaches the UI.
 */
function renameWithRetrySync(from, to) {
  const waitCell = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(from, to)
      return
    } catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error?.code) || attempt >= 4) throw error
      Atomics.wait(waitCell, 0, 0, 25 * (attempt + 1))
    }
  }
}

/** 插件根目录：<数据根>/plugins。 */
export function pluginsRoot(dataRoot) {
  return path.join(dataRoot, 'plugins')
}

/** 插件名：目录名或文件名主干，不许跳出去。 */
export function safeName(raw) {
  const n = path.basename(String(raw ?? '').replace(/\\/g, '/')).trim()
  if (!n || n === '.' || n === '..' || /[^\w\u4e00-\u9fa5.-]/.test(n)) throw new Error(`非法插件名：${n}`)
  return n
}

/**
 * 严格 SemVer 比较：返回 -1 / 0 / 1。
 * 带 `v` 前缀、缺段、超大数字一律判为不可比较（抛错），跟参考实现一样
 * —— 悄悄当成「更大」会让版本回退穿过去。
 */
export function semverOrder(a, b) {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  for (let i = 0; i < 3; i++) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] < pb.core[i] ? -1 : 1
  }
  // 有 prerelease 的比没有的小（1.0.0-beta < 1.0.0）
  if (pa.pre && !pb.pre) return -1
  if (!pa.pre && pb.pre) return 1
  if (pa.pre && pb.pre) {
    const la = pa.pre.split('.')
    const lb = pb.pre.split('.')
    for (let i = 0; i < Math.max(la.length, lb.length); i++) {
      const x = la[i]
      const y = lb[i]
      if (x === undefined) return -1
      if (y === undefined) return 1
      const nx = /^\d+$/.test(x)
      const ny = /^\d+$/.test(y)
      if (nx && ny) {
        const d = Number(x) - Number(y)
        if (d) return d < 0 ? -1 : 1
      } else if (nx !== ny) {
        return nx ? -1 : 1 // 数字标识符小于字母标识符
      } else if (x !== y) {
        return x < y ? -1 : 1
      }
    }
  }
  return 0
}

function parseSemver(v) {
  const s = String(v ?? '').trim()
  if (!s) throw new Error('版本号是空的')
  if (/^v/i.test(s)) throw new Error(`版本号不许带 v 前缀：${s}`)
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(s)
  if (!m) throw new Error(`不是严格 SemVer（要 x.y.z）：${s}`)
  const core = [Number(m[1]), Number(m[2]), Number(m[3])]
  if (core.some((n) => !Number.isSafeInteger(n) || n > 2147483647)) throw new Error(`版本号数字太大：${s}`)
  return { core, pre: m[4] || '' }
}

/**
 * 从产物第一行读元数据注释。
 * 形如：`/*! manjuTool:{"name":"canvasTool","version":"1.0.0"} *\/`
 * 只读第一行 —— 插件是几十上百 KB 的 bundle，不能为了拿元数据全量扫。
 */
export function readMeta(source, tag) {
  const firstLine = String(source ?? '').split(/\r?\n/, 1)[0] || ''
  const re = new RegExp(`^\\s*/\\*!\\s*${tag}\\s*:\\s*(\\{[\\s\\S]*\\})\\s*\\*/\\s*$`)
  const m = re.exec(firstLine)
  if (!m) throw new Error(`第一行缺元数据注释（要 /*! ${tag}:{...} */）`)
  let meta
  try { meta = JSON.parse(m[1]) } catch (e) { throw new Error(`元数据不是合法 JSON：${e?.message || e}`) }
  if (!meta || typeof meta !== 'object') throw new Error('元数据不是对象')
  if (!meta.name) throw new Error('元数据缺 name')
  if (!meta.version) throw new Error('元数据缺 version')
  parseSemver(meta.version) // 提前校验，别等到比较版本时才炸
  return meta
}

export const EXTERNAL_TAG = { node: 'toonflowNode', tool: 'toonflowTool', ext: 'toonflowExt' }

/**
 * 读元数据：本宿主标签优先，读不到再试外部宿主的同名标签（2026-12-06）。
 * 返回 { meta, external } —— external=true 说明是外部格式，装载时还要换 import 协议。
 *
 * 外部格式的元数据没有本宿主严：可能不写 name、version 也可能不是 semver。
 * 用文件名主干补 name、缺 version 按 1.0.0 —— 都是展示字段，不该挡安装。
 */
export function readMetaAny(source, type, stem = '') {
  try {
    return { meta: readMeta(source, META_TAG[type]), external: false }
  } catch (e) {
    const tag = EXTERNAL_TAG[type]
    if (!tag) throw e
    const firstLine = String(source ?? '').split(/\r?\n/, 1)[0] || ''
    const at = firstLine.indexOf(tag + ':')
    if (at < 0) throw e
    const raw = firstLine.slice(at + tag.length + 1).replace(/\*\/\s*$/, '').trim()
    let meta
    try {
      meta = JSON.parse(raw)
    } catch (err) {
      throw new Error('元数据不是合法 JSON：' + (err?.message || err))
    }
    if (!meta || typeof meta !== 'object') throw new Error('元数据不是对象')
    if (!meta.name) meta.name = stem || String(meta.id || '').trim() || 'plugin'
    if (!meta.version || !/^\d+\.\d+\.\d+/.test(String(meta.version))) meta.version = '1.0.0'
    return { meta, external: true }
  }
}

/**
 * tool 插件的落盘文件名（2026-12-06）。
 *
 * 外部格式的产物文件名主干未必等于元数据 name（市场里 composeCinematicPrompt 的
 * meta.name 是 directorLens）。装载器按 name 找文件，所以装的时候就按 name 落盘，
 * 否则会出现「装好了但调不动」。
 */
export function fileNameForTool(fileName, source) {
  const name = String(fileName || '')
  try {
    const { meta } = readMetaAny(source, 'tool')
    const stem = String(meta?.name || '').trim()
    if (stem && stem !== name.replace(/\..*$/, '')) return stem + '.tool.js'
  } catch {
    /* 元数据坏了，保持原名交给 validatePlugin 报错 */
  }
  return name
}

/** 各类型的静态校验。返回 { name, meta }。 */
export function validatePlugin(type, fileName, source) {
  if (!PLUGIN_TYPES.includes(type)) throw new Error(`不认识的插件类型：${type}`)
  const pattern = TYPE_PATTERNS[type]
  if (!pattern.test(fileName)) throw new Error(`${type} 文件名不合规：${fileName}`)

  if (type === 'node' || type === 'tool' || type === 'ext') {
    const { meta, external } = readMetaAny(source, type, fileName.replace(/\..*$/, ''))
    const stem = fileName.replace(/\..*$/, '')
    if (!external && meta.name !== stem) throw new Error(`元数据 name（${meta.name}）要跟文件名主干（${stem}）一致`)
    // 导出检查：只确认产物里真的出现了赋值，不管它是 `manjuNodes = {...}`、
    // `manjuNodes.xxx = ...` 还是 `manjuNodes['xxx'] = ...` 这几种写法之一。
    if (type === 'node' && !/manjuNodes\s*[=.[]/.test(source) && !(external && /toonflowNodes/.test(source))) {
      throw new Error('node 插件里找不到 manjuNodes 导出')
    }
    if (type === 'ext' && !external && !new RegExp(`manjuExts\\s*[=.[]\\s*["']?${meta.name}`).test(source)) {
      throw new Error('ext 插件里找不到 manjuExts 赋值')
    }
    // 外部宿主的产物是打包后的 `export{ x as default }`，本宿主的是 `export default` —— 两种都收。
    if (type === 'tool' && !/export\s+default|export\s*\{[^}]*\bas\s+default\b/.test(source)) {
      throw new Error('tool 插件要写 export default')
    }
    // 2026-12-06 审计（R31）：内容也要过一眼，不能只看文件名和格式。
    const scan = scanPluginSource(source, { allowDynamic: external && type === 'node' })
    if (scan.blocked.length) {
      throw new Error(
        `这个插件里有不该出现在插件里的能力：\n` +
          scan.blocked.map((b) => `· ${b.why}`).join('\n') +
          `\n如果确实需要，请自己把文件放进插件目录，不要从网址装。`,
      )
    }
    return { name: meta.name, meta, notices: scan.notices, external }
  }
  return { name: fileName, meta: {} }
}

/**
 * 装之前先看一眼这段代码到底会干什么（2026-12-06 审计，R31）。
 *
 * 为什么要有：原来只校验「文件名对不对」「里面有没有一句固定导出」，等于只看
 * 封面不看内容。插件跑在主进程里，能拿到整个软件的能力（读写任何文件、起进程、
 * 发网络请求）。从网址装一个别人给的插件，等于把电脑交出去。
 *
 * 这里不做沙箱（Electron 主进程没有可用的沙箱），只做「能不能装」的门槛：
 *   - 危险能力（起进程 / 动态执行代码 / 写注册表 / 提权）→ 直接拒，不让装。
 *   - 可疑能力（任意路径读写、发网络请求）→ 不拒，但把清单交回给界面，
 *     让用户自己看见「这个插件会联网 / 会读文件」再决定。
 *
 * 为什么是正则而不是语法树：插件是纯文本 JS，AST 解析要额外依赖；正则会有误报，
 * 但这里的方向是「宁可多提醒」，误报只是多一句提示，不会把好插件挡在门外
 * （危险项除外——那几项误报率极低，且真出现了本来也不该装）。
 */
const DANGEROUS_PATTERNS = [
  { re: /\bnew\s+Function\s*\(/, why: '能动态拼一段代码当场执行' },
  { re: /\beval\s*\(/, why: '能动态执行代码' },
  { re: /\bvm\.\w+\s*\(|require\(\s*['"]node:vm['"]\s*\)|require\(\s*['"]vm['"]\s*\)/, why: '能在隔离环境里执行任意代码' },
  { re: /\bprocess\.binding\b|\bprocess\.dlopen\b/, why: '能直接调用系统底层接口' },
  { re: /\breg(?:add|\.exe)\b|HKEY_LOCAL_MACHINE|HKEY_CURRENT_USER/, why: '能改系统注册表' },
  { re: /\bnet\.Socket\b|\bdgram\.createSocket\b/, why: '能开原始网络连接' },
]

const NOTICE_PATTERNS = [
  // 2026-12-06：启动外部程序从「拒装」降为「提示」——市场里一批工具的正常功能就是调 ffmpeg。
  { re: /\bchild_process\b|\bexecSync\s*\(|\bexec\s*\(|\bspawnSync\s*\(|\bspawn\s*\(/, why: '会启动本机外部程序（ffmpeg 之类）' },
  { re: /\bhttps?:\/\//, why: '会访问网络' },
  { re: /\bfetch\s*\(|\baxios\b|\bhttps?\.request\b/, why: '会向外部发请求' },
  { re: /\bwriteFileSync\s*\(|\bwriteFile\s*\(|\bappendFileSync\s*\(/, why: '会往硬盘写文件' },
  { re: /\breadFileSync\s*\(|\breadFile\s*\(|\breaddirSync\s*\(/, why: '会读硬盘上的文件' },
  { re: /\brmSync\s*\(|\bunlinkSync\s*\(|\brmdirSync\s*\(/, why: '会删文件' },
  { re: /\bprocess\.env\b/, why: '会读环境变量（里面常有密钥）' },
  { re: /\brequire\s*\(\s*[^'"\s]/, why: '会按变量名动态加载模块（看不出加载的是什么）' },
]

/**
 * 扫一段插件源码，返回 { blocked: [{why}], notices: [{why}] }。
 * blocked 非空 → 不许装；notices 非空 → 界面要列给用户看。
 */
export function scanPluginSource(source, { allowDynamic = false } = {}) {
  const text = String(source ?? '')
  const blocked = []
  const notices = []
  const seenB = new Set()
  const seenN = new Set()
  // 外部节点包是别人的 UMD 产物，里面自带 `new Function` / `vm` 这类运行时垫片（不是恶意行为），
  // 而节点只在渲染层被加载、不在主进程执行 —— 这类包只提示、不拒装。
  const dynamicWhy = new Set(['能动态拼一段代码当场执行', '能动态执行代码', '能在隔离环境里执行任意代码'])
  for (const it of DANGEROUS_PATTERNS) {
    if (!it.re.test(text)) continue
    if (allowDynamic && dynamicWhy.has(it.why)) {
      if (!seenN.has(it.why)) { seenN.add(it.why); notices.push({ why: it.why }) }
      continue
    }
    if (!seenB.has(it.why)) { seenB.add(it.why); blocked.push({ why: it.why }) }
  }
  for (const it of NOTICE_PATTERNS) {
    if (it.re.test(text) && !seenN.has(it.why)) { seenN.add(it.why); notices.push({ why: it.why }) }
  }
  return { blocked, notices }
}

/** 一个插件在磁盘上的位置与状态。 */
function pluginEntry(root, type, name) {
  const dir = path.join(root, type)
  return {
    dir,
    filePath: path.join(dir, name),
    disabledPath: path.join(dir, `${name}.disabled`),
  }
}

/**
 * 把「名字」解析成磁盘上真实的条目名。
 *
 * 目录型插件（skill / agent / 带目录的 tool）名字就是目录名；
 * 文件型插件（node / tool / ext）存的是 `名字.js`、`名字.mjs`、`名字.cjs`。
 * 界面和模型都只说名字，所以这一步必须有 —— 否则卸载会报「没装」。
 */
function resolveEntryName(root, type, name) {
  const dir = path.join(root, type)
  const exact = path.join(dir, name)
  try {
    if (fs.existsSync(exact)) return name
  } catch { }
  // 2026-12-07：外部格式的后缀（.umd.js / .tool.js / .ext.js）也要试 ——
  // 以前只试 .js/.mjs/.cjs，导致 pluginSource 与卸载都报「没装」。
  for (const ext of ['.js', '.mjs', '.cjs', '.umd.js', '.tool.js', '.ext.js']) {
    try {
      if (fs.existsSync(exact + ext)) return name + ext
    } catch { }
  }
  return name
}

/** 列出某类型（或全部）已装插件。 */
export function listPlugins(dataRoot, type = '') {
  const root = pluginsRoot(dataRoot)
  const types = type ? [type] : PLUGIN_TYPES
  const out = []
  for (const t of types) {
    const dir = path.join(root, t)
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    const names = new Set()
    for (const e of entries) {
      if (e.name.endsWith('.disabled')) { names.add(e.name.slice(0, -'.disabled'.length)); continue }
      if (e.name.startsWith('.')) continue
      // 插件自己的设置文件就躺在插件旁边（`<name>.config.json`，见 pluginConfigPath）。
      // 不排掉它，它会被当成一个插件列出来 —— 界面上就多出一条叫
      // 「hello.tool.js.config.json」的假插件，点进去还没有任何设置项。
      if (e.name.endsWith('.config.json')) continue
      names.add(e.name)
    }
    for (const n of [...names].sort()) {
      const disabled = fs.existsSync(path.join(dir, `${n}.disabled`))
      const abs = path.join(dir, n)
      let isDir = false
      try { isDir = fs.statSync(abs).isDirectory() } catch { continue }
      const row = { type: t, name: n, dir: abs, isDir, enabled: !disabled }
      if (!isDir) {
        try { row.bytes = fs.statSync(abs).size } catch { }
        // 元数据读失败不该让整张清单挂掉，卡片保持可见、标出错误
        try {
          const src = fs.readFileSync(abs, 'utf8')
          const { meta, external } = readMetaAny(src, t, n.replace(/\..*$/, ''))
          if (external) row.external = true
          row.displayName = meta.displayName || meta.name
          row.version = meta.version
          row.description = meta.description || ''
          row.author = meta.author || ''
          // 设置项由插件自己在元数据里声明，宿主据此生成表单（见文件末尾 readPluginConfig）
          if (meta.configRules) row.configRules = meta.configRules
        } catch (e) {
          row.loadError = String(e?.message || e)
        }
      } else {
        // 目录型（skill / agent）：读 SKILL.md 的 frontmatter 或 team.json
        try {
          const skillMd = path.join(abs, 'SKILL.md')
          if (fs.existsSync(skillMd)) {
            const text = fs.readFileSync(skillMd, 'utf8')
            const m = /^---\s*\r?\n([\s\S]*?)\r?\n---/.exec(text)
            const meta = {}
            if (m) {
              for (const line of m[1].split(/\r?\n/)) {
                const c = line.indexOf(':')
                if (c > 0) meta[line.slice(0, c).trim()] = line.slice(c + 1).trim().replace(/^["']|["']$/g, '')
              }
            }
            row.displayName = meta.name || n
            row.version = meta.version || ''
            row.description = meta.description || ''
            row.author = meta.author || ''
          } else {
            const teamJson = path.join(abs, 'team.json')
            if (fs.existsSync(teamJson)) {
              const team = JSON.parse(fs.readFileSync(teamJson, 'utf8'))
              row.displayName = team.name || n
              row.version = team.version || ''
              row.description = team.description || ''
              row.author = team.author || ''
            } else {
              row.loadError = '目录里既没有 SKILL.md 也没有 team.json'
            }
          }
        } catch (e) {
          row.loadError = String(e?.message || e)
        }
      }
      out.push(row)
    }
  }
  return out
}

/** 启停：写/删 `<name>.disabled`。 */
export function setEnabled(dataRoot, type, name, enabled) {
  if (!PLUGIN_TYPES.includes(type)) throw new Error(`不认识的插件类型：${type}`)
  const n = safeName(name)
  const e = pluginEntry(pluginsRoot(dataRoot), type, n)
  if (!fs.existsSync(e.filePath) && !fs.existsSync(e.disabledPath)) throw new Error(`没装这个插件：${type}/${n}`)
  if (enabled) {
    try { fs.unlinkSync(e.disabledPath) } catch { }
  } else {
    fs.writeFileSync(e.disabledPath, '')
  }
  return { name: n, enabled: Boolean(enabled) }
}

/** 卸载：删产物 + 删 .disabled（skill/agent 连目录一起删）。 */
export function uninstall(dataRoot, type, name) {
  if (!PLUGIN_TYPES.includes(type)) throw new Error(`不认识的插件类型：${type}`)
  const n = safeName(name)
  const root = pluginsRoot(dataRoot)
  // 文件型插件存的是 `名字.js`，而界面上、模型嘴里都只说「名字」。
  // 这里把「名字」解析回真实文件名，否则 uninstall('tool','sandbox-tool')
  // 会找不到 sandbox-tool.js，报「没装这个插件」—— 用户明明看得见它。
  const resolved = resolveEntryName(root, type, n)
  const e = pluginEntry(root, type, resolved)
  let removed = false
  // 配置文件跟插件同目录（目录型在里面、文件型在旁边），这里显式清一次，
  // 免得用户重装同名插件时继承上一次的设置。
  try { fs.unlinkSync(path.join(e.dir, `${resolved}.config.json`)) } catch { }
  try { fs.unlinkSync(path.join(e.dir, `${n}.config.json`)) } catch { }
  // 先改名再删：直接 rmSync 到一半失败（文件被占用）会留个半截目录，
  // 重装同名插件时又把上次的设置带回来。改名是一次原子操作，删成了删，删不掉也只是留个 .del-<ts>。
  if (fs.existsSync(e.filePath)) {
    const trash = `${e.filePath}.del-${Date.now()}`
    try {
      fs.renameSync(e.filePath, trash)
      removed = true
      try { fs.rmSync(trash, { recursive: true, force: true }) } catch { /* 留着，下次启动再清 */ }
    } catch { /* 改不动（被占用）就保持原样，下面报没装 */ }
  }
  try { fs.unlinkSync(e.disabledPath) } catch { }
  if (!removed) throw new Error(`没装这个插件：${type}/${n}`)
  // 顺手把以前删失败留下的 `<n>.del-<ts>` 残骸再扫一遍 —— 用户点的是「卸载」，
  // 界面上不该还躺着一堆看不见的 .del 目录占地方。
  let leftovers = 0
  try {
    for (const f of fs.readdirSync(e.dir)) {
      if (!f.startsWith(`${n}.del-`)) continue
      try {
        fs.rmSync(path.join(e.dir, f), { recursive: true, force: true })
        leftovers += 1
      } catch { /* 还是被占用，留着 */ }
    }
  } catch { }
  return { name: n, removed: true, leftovers }
}

/**
 * 装一个「文件型」插件（node/tool/ext）的源码。
 * `opts.force` 才允许同版本或降级覆盖；否则严格比版本。
 */
export function installFile(dataRoot, type, fileName, source, opts = {}) {
  if (!['node', 'tool', 'ext'].includes(type)) throw new Error(`${type} 不是文件型插件`)
  const v = validatePlugin(type, fileName, source)
  const root = pluginsRoot(dataRoot)
  const dir = path.join(root, type)
  fs.mkdirSync(dir, { recursive: true })

  // 已装同 name 的另一个文件名（比如 ext 的两种命名）算同一个插件
  const installed = listPlugins(dataRoot, type).find((p) => p.name === v.name || p.name === fileName)
  if (installed?.version) {
    const d = semverOrder(v.meta.version, installed.version)
    if (d <= 0 && !opts.force) {
      throw new Error(`已装 ${installed.version}，装的是 ${v.meta.version}。要覆盖请在开发者选项里勾「强制安装」`)
    }
  }

  // 原子写：先写 .tmp，再 rename 到位（同目录 rename 是原子的）
  const dest = path.join(dir, fileName)
  const tmp = path.join(dir, `.${fileName}.tmp-${process.pid}-${Date.now()}`)
  fs.writeFileSync(tmp, source, 'utf8')
  try {
    if (fs.existsSync(dest)) {
      const bak = `${dest}.bak`
      try { fs.unlinkSync(bak) } catch { }
      renameWithRetrySync(dest, bak)
      try {
        renameWithRetrySync(tmp, dest)
        fs.unlinkSync(bak)
      } catch (e) {
        renameWithRetrySync(bak, dest) // 回滚
        throw e
      }
    } else {
      renameWithRetrySync(tmp, dest)
    }
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch { }
    throw e
  }
  // 装上了就解除禁用（跟参考实现一致：安装 = 可用）
  try { fs.unlinkSync(path.join(dir, `${fileName}.disabled`)) } catch { }

  return { type, name: v.name, fileName, version: v.meta.version, path: dest, forced: Boolean(opts.force) }
}

/**
 * 装一个「目录型」插件（skill / agent）的 ZIP。
 * 先全部解到 staging 目录并校验，再整体 rename 到位。
 */
export function installZip(dataRoot, type, zipBuf, opts = {}) {
  if (!['skill', 'agent'].includes(type)) throw new Error(`${type} 不是目录型插件`)
  const files = readZip(zipBuf)
  const root = pluginsRoot(dataRoot)
  const dir = path.join(root, type)
  fs.mkdirSync(dir, { recursive: true })

  // 包内可能有一层同名根目录（zip 常见），剥掉它
  let tops = new Set(files.map((f) => f.path.split('/')[0]))
  let strip = ''
  if (tops.size === 1) {
    const only = [...tops][0]
    const hasMarker = files.some((f) => f.path === only || f.path.startsWith(`${only}/SKILL.md`) || f.path.startsWith(`${only}/team.json`))
    if (hasMarker && files.every((f) => f.path === only || f.path.startsWith(`${only}/`))) strip = `${only}/`
  }
  const rel = files.map((f) => ({ path: strip && f.path.startsWith(strip) ? f.path.slice(strip.length) : f.path, data: f.data }))

  const marker = type === 'skill' ? 'SKILL.md' : 'team.json'
  const hits = rel.filter((f) => f.path === marker || f.path.endsWith(`/${marker}`))
  if (hits.length !== 1) throw new Error(`ZIP 里必须且只能有一个 ${marker}（找到 ${hits.length} 个）`)
  const markerDir = path.posix.dirname(hits[0].path)
  // marker 在子目录里时，所有资源都必须落在那个子目录内 —— 否则解出来会在插件目录里撒文件。
  // marker 就在包根（markerDir === '.'）时不用再限：路径已被 safeEntryPath 规范化成安全相对路径。
  if (markerDir !== '.') {
    for (const f of rel) {
      if (!f.path.startsWith(`${markerDir}/`)) throw new Error(`有文件在 ${marker} 目录外：${f.path}`)
    }
  }

  let name = safeName(markerDir === '.' ? (opts.fallbackName || '') : markerDir)
  let meta = {}
  if (type === 'skill') {
    const text = hits[0].data.toString('utf8')
    const m = /^---\s*\r?\n([\s\S]*?)\r?\n---/.exec(text)
    if (!m) throw new Error('SKILL.md 缺 frontmatter（--- name/description ---）')
    for (const line of m[1].split(/\r?\n/)) {
      const c = line.indexOf(':')
      if (c > 0) meta[line.slice(0, c).trim()] = line.slice(c + 1).trim().replace(/^["']|["']$/g, '')
    }
    if (!meta.name) throw new Error('SKILL.md 的 frontmatter 缺 name')
    if (!meta.description) throw new Error('SKILL.md 的 frontmatter 缺 description')
  } else {
    try { meta = JSON.parse(hits[0].data.toString('utf8')) } catch (e) { throw new Error(`team.json 不是合法 JSON：${e?.message || e}`) }
    if (!meta.name) throw new Error('team.json 缺 name')
    if (!meta.version) throw new Error('team.json 缺 version')
    parseSemver(meta.version)
  }

  // 版本比较：目录型的版本在元数据里，不在文件名上
  const dest = path.join(dir, name)
  if (fs.existsSync(dest) && !opts.force) {
    let oldVer = ''
    try {
      const old = listPlugins(dataRoot, type).find((p) => p.name === name)
      oldVer = old?.version || ''
    } catch (e) {
      // 读不出来就当没装过，但要留下原因：否则用户只会看到「已经装过同名插件」
      console.warn(`[plugins] 读取已装版本失败（${name}）：${e?.message || e}`)
    }
    if (oldVer && meta.version) {
      if (semverOrder(meta.version, oldVer) <= 0) {
        throw new Error(`已装 ${oldVer}，装的是 ${meta.version}。要覆盖请在开发者选项里勾「强制安装」`)
      }
    } else {
      throw new Error(`已经装过同名插件：${name}。要覆盖请在开发者选项里勾「强制安装」`)
    }
  }

  // staging → rename 到位，旧的先改 .bak
  const staging = path.join(dir, `.staging-${name}-${process.pid}-${Date.now()}`)
  fs.mkdirSync(staging, { recursive: true })
  try {
    for (const f of rel) {
      const abs = path.join(staging, f.path)
      const relCheck = path.relative(staging, abs)
      if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) throw new Error(`路径逃出 staging：${f.path}`)
      fs.mkdirSync(path.dirname(abs), { recursive: true })
      fs.writeFileSync(abs, f.data)
    }
    // 剥了根目录时，真正的插件内容在 staging/<markerDir>，要把那一层提到顶
    const inner = markerDir === '.' ? staging : path.join(staging, markerDir)
    const bak = `${dest}.bak`
    if (fs.existsSync(dest)) {
      try { fs.rmSync(bak, { recursive: true, force: true }) } catch { }
      renameWithRetrySync(dest, bak)
      try {
        renameWithRetrySync(inner, dest)
        fs.rmSync(bak, { recursive: true, force: true })
      } catch (e) {
        renameWithRetrySync(bak, dest)
        throw e
      }
    } else {
      renameWithRetrySync(inner, dest)
    }
  } finally {
    try { fs.rmSync(staging, { recursive: true, force: true }) } catch { }
  }
  try { fs.unlinkSync(path.join(dir, `${name}.disabled`)) } catch { }

  return { type, name, version: meta.version || '', displayName: meta.name, path: dest, forced: Boolean(opts.force) }
}

/** 安装前的静态预览：只说会不会装、装什么，不写盘。 */
export function inspectSource(type, fileName, source) {
  try {
    const v = validatePlugin(type, fileName, source)
    return { ok: true, type, name: v.name, version: v.meta.version, meta: v.meta, notices: v.notices || [] }
  } catch (e) {
    return { ok: false, type, fileName, error: String(e?.message || e) }
  }
}

/** 各类型的体积上限（provider 类另算，这里都按 20MB）。 */
export function maxBytesFor(type) {
  return type === 'provider' ? MAX_PROVIDER : MAX_FILE
}

/* ------------------------------------------------------------------ 插件设置
 *
 * 需求（用户 m10574 第③条）：设置里点进一个已装插件，能调它自己的设置；
 * 没有设置项的插件点进去就是空白。
 *
 * 规则从哪来：插件自己在首行元数据里写 configRules，宿主据此**生成表单**，
 * 插件作者不用写一行界面代码（照报告 §9.2 的约定）：
 *
 *   /*! manjuTool:{"name":"x","version":"1.0.0","configRules":[
 *         {"key":"apiKey","label":"密钥","type":"password"},
 *         {"key":"model","label":"模型","type":"select","options":[{"value":"a","label":"A"}],"default":"a"},
 *         {"key":"retries","label":"重试","type":"number","min":0,"max":10,"default":3}
 *      ]} *\/
 *
 * 支持的 type：text / password / number / boolean / select。
 * 存哪：`<数据根>/plugins/<type>/<name>.config.json` —— 跟插件同目录，
 * 卸载时一起删（uninstall 里已按前缀清理），不会留下孤儿配置。
 * 校验：按 rules 逐条收敛（未知键丢弃、数字夹到 min/max、select 不在选项里回默认），
 * 所以插件拿到的一定是「它自己声明过的键」，不是用户随手塞的任意 JSON。
 */

/** 支持的控件类型。认不出的按 text 处理（宁可给个输入框，也不要让设置项消失）。 */
const CONFIG_TYPES = ['text', 'password', 'number', 'boolean', 'select']

/** 一个插件配置文件的路径。目录型放目录里面（跟着一起删），文件型放旁边 `<name>.config.json`。 */
function pluginConfigPath(dataRoot, type, name) {
  const e = pluginEntry(pluginsRoot(dataRoot), type, name)
  let isDir = false
  try { isDir = fs.statSync(e.filePath).isDirectory() } catch { isDir = false }
  return isDir ? path.join(e.filePath, 'plugin.config.json') : path.join(e.dir, `${name}.config.json`)
}

/** 把插件声明的 configRules 收敛成「能安全渲染」的形状。 */
export function normalizeConfigRules(rules) {
  if (!Array.isArray(rules)) return []
  const out = []
  const seen = new Set()
  // 外部宿主的字段写法是 {field,title,type:'inputNumber',value,help,props:{min,max,options}}，
  // 不是本宿主的 {key,label,type,default}。先在循环头把它翻译过来；hidden:true 的是运行时状态，跳过。
  const EXT_TYPE = { inputNumber: 'number', slider: 'number', switch: 'boolean', select: 'select', password: 'password', textarea: 'text', input: 'text' }
  const translated = []
  for (const r of rules) {
    if (!r || typeof r !== 'object') continue
    if (r.field && !r.key && !r.hidden) {
      const props = r.props && typeof r.props === 'object' ? r.props : {}
      translated.push({
        key: String(r.field),
        label: String(r.title || r.field),
        type: EXT_TYPE[r.type] || 'text',
        description: String(r.help || ''),
        default: r.value,
        min: props.min,
        max: props.max,
        options: Array.isArray(props.options) ? props.options : undefined,
      })
      continue
    }
    translated.push(r)
  }
  rules = translated
  for (const r of rules) {
    if (!r || typeof r !== 'object') continue
    const key = String(r.key ?? '').trim()
    if (!key || seen.has(key)) continue
    // 键名要能当对象属性用，别让 __proto__ 之类混进来
    if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,60}$/.test(key) || key === '__proto__') continue
    seen.add(key)
    const type = CONFIG_TYPES.includes(r.type) ? r.type : 'text'
    const rule = {
      key,
      label: String(r.label || key),
      type,
      description: String(r.description || ''),
      placeholder: String(r.placeholder || ''),
      required: Boolean(r.required),
    }
    if (type === 'number') {
      if (Number.isFinite(Number(r.min))) rule.min = Number(r.min)
      if (Number.isFinite(Number(r.max))) rule.max = Number(r.max)
    }
    if (type === 'select') {
      // options 允许两种写法：["fast","slow"] 和 [{value:"fast",label:"快"}]。
      // 前者是插件作者最省事的写法，别逼他写对象。
      rule.options = (Array.isArray(r.options) ? r.options : [])
        .map((o) => {
          if (typeof o === 'string' || typeof o === 'number') return { value: String(o), label: String(o) }
          if (o && typeof o === 'object' && o.value !== undefined) {
            return { value: String(o.value), label: String(o.label ?? o.value) }
          }
          return null
        })
        .filter(Boolean)
      if (!rule.options.length) rule.type = 'text' // 没选项的 select 等于坏控件
    }
    if (r.default !== undefined) rule.default = r.default
    out.push(rule)
  }
  return out
}

/** 按规则把用户提交的值收敛成合法值。 */
function coerceConfig(rules, values) {
  const src = values && typeof values === 'object' ? values : {}
  const out = {}
  for (const r of rules) {
    const raw = src[r.key]
    if (raw === undefined || raw === null || raw === '') {
      if (r.default !== undefined) out[r.key] = r.default
      continue
    }
    if (r.type === 'number') {
      let n = Number(raw)
      if (!Number.isFinite(n)) n = Number(r.default ?? 0) || 0
      if (r.min !== undefined && n < r.min) n = r.min
      if (r.max !== undefined && n > r.max) n = r.max
      out[r.key] = n
    } else if (r.type === 'boolean') {
      out[r.key] = raw === true || raw === 'true' || raw === 1 || raw === '1'
    } else if (r.type === 'select') {
      const hit = r.options.find((o) => o.value === String(raw))
      out[r.key] = hit ? hit.value : String(r.default ?? r.options[0]?.value ?? '')
    } else {
      out[r.key] = String(raw).slice(0, 4000)
    }
  }
  return out
}

/**
 * 读一个插件的设置：声明了哪些项、当前存了什么。
 *
 * `hasForm:false` 就是用户说的「点进去是空白」—— 插件没声明 configRules，
 * 界面上给一句话说明，不硬造控件。
 */
export function readPluginConfig(dataRoot, type, name) {
  if (!PLUGIN_TYPES.includes(type)) throw new Error(`不认识的插件类型：${type}`)
  const n = safeName(name)
  const list = listPlugins(dataRoot, type)
  // 名字有三种叫法：文件名（批量连线.umd.js）、元数据名（批量连线）、显示名。
  // 界面上点的是文件名，模型/人会直接说元数据名 —— 三种都认，否则点「设置」会报没装。
  const row = list.find((p) => p.name === n || p.displayName === n || p.name.replace(/\..*$/, '') === n)
  if (!row) throw new Error(`没装这个插件：${type}/${n}`)

  const rules = normalizeConfigRules(row.configRules)
  let stored = {}
  try {
    stored = JSON.parse(fs.readFileSync(pluginConfigPath(dataRoot, type, row.name), 'utf8'))
  } catch {
    stored = {}
  }
  return {
    type,
    name: row.name,
    displayName: row.displayName || n,
    version: row.version || '',
    description: row.description || '',
    enabled: row.enabled,
    rules,
    values: coerceConfig(rules, stored),
    hasForm: rules.length > 0,
    external: Boolean(row.external),
    loadError: row.loadError || '',
  }
}

/**
 * 读一个插件的源码文本（给节点宿主页加载用，2026-12-07）。
 *
 * 只给文件型插件（node/tool/ext）；目录型（skill/agent）没有单文件入口，直接拒。
 * 上限 8MB —— 节点包现在最大 300KB 级，超过这个数基本不是插件而是别的什么东西。
 */
export function readPluginSource(dataRoot, type, name) {
  if (!PLUGIN_TYPES.includes(type)) throw new Error(`不认识的插件类型：${type}`)
  const n = resolveEntryName(pluginsRoot(dataRoot), type, String(name || ''))
  const abs = path.join(pluginsRoot(dataRoot), type, n)
  let st
  try { st = fs.statSync(abs) } catch { throw new Error(`没装这个插件：${type}/${name}`) }
  if (st.isDirectory()) throw new Error('目录型插件没有单文件源码（Skill / Agent）')
  if (st.size > 8 * 1024 * 1024) throw new Error('插件文件太大（超过 8MB），不在页面里直接加载')
  return { name: n, size: st.size, source: fs.readFileSync(abs, 'utf8') }
}

/** 存一个插件的设置：先按规则收敛，再原子写。 */
export function savePluginConfig(dataRoot, type, name, values) {
  const cur = readPluginConfig(dataRoot, type, name)
  if (!cur.rules.length) throw new Error('这个插件没有声明任何设置项，没东西可存')
  const clean = coerceConfig(cur.rules, values)
  const f = pluginConfigPath(dataRoot, type, cur.name)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  const tmp = `${f}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2), 'utf8')
  fs.renameSync(tmp, f)
  return { type, name: cur.name, values: clean }
}
