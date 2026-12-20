/**
 * 漫剧工坊 —— 提示词外置加载器（覆盖层）
 *
 * 目的：让「喂给文本 AI 的提示词」可以在软件里改，改完立刻生效（不用重启主进程），
 *       文件删掉/损坏就自动回退到内置提示词。
 *
 * 这不是「AI 自己读硬盘」：core/llm.js 的 chat() 只发拼好的 system + user 两段纯文本。
 * 外置的真实含义 = 软件在调用模型之前，把 .md 读进来拼进这两段文本。
 *
 * 三层来源，先找到的赢：
 *
 *   1. 项目层 `<书>/提示词/`   —— 只对这本书生效（写甜宠和写悬疑本来就该是两套笔法）
 *   2. 用户层 `<userData>/prompts/` —— 这台机器所有书生效（设置里改的就是这一层）
 *   3. 内置层 `prompts/`（仓库里）  —— 只读；也是「回落到内置」的那一份
 *
 * MANJU_PROMPT_DIR 可以把第 3 层整体换掉（按项目挂不同提示词包 / A-B 对比）。
 *
 * 每个 .md 有三种状态：
 *
 *   0. 空 / 只有注释 —— no-op，等于完全用内置提示词（逐字不变）。
 *
 *   A. 调整模式（推荐）—— 不写任何 ===== 标记，正文作为「追加要求」拼到内置 user 末尾。
 *      适合补规则、改口径。删掉文件就完全恢复内置，绝不会丢动态数据（原文/角色表）。
 *
 *   B. 完全覆盖模式 —— 用标记分段，段内支持 {{变量}} 占位符：
 *      ===== SYSTEM =====   （可选；省略就沿用内置 system）
 *      ===== USER =====
 *      完整模板，可用 {{__user}}（内置完整 user）、{{__system}}，以及调用方给的 vars。
 *      未知占位符不会硬发一段残缺文本 —— 整段回退内置并挂 overlayWarning。
 *
 * 缓存按 mtimeMs + size + 目录，改完保存即可生效。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
// Pagekin 式可编辑模板的定义层（另一个模块提供，只消费约定好的固定接口）。
// 它和下面的 overlay() 是两套东西：overlay 服务老流程的 .md 覆盖，保持逐字不动。
import { EDITABLE_KEYS, builtinTemplate, immutableContract } from './prompt-templates.js'
import { PromptBuilder } from './prompt-builder.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_DIR = path.resolve(HERE, '..', 'prompts')

/**
 * 可写层。由 main.js 在启动时与切换项目时注入 —— 本模块不碰 electron 的 app，
 * 保持「纯 Node 能跑」（验收脚本直接 import 它）。
 */
const roots = { userDir: '', projectDir: '' }

export function setPromptRoots(next = {}) {
  if ('userDir' in next) roots.userDir = String(next.userDir || '')
  if ('projectDir' in next) roots.projectDir = String(next.projectDir || '')
  clearPromptCache()
}

export function promptRoots() {
  return { ...roots }
}

/** 内置层目录（环境变量可整体替换，便于按项目挂不同提示词包）。 */
export function promptDir() {
  const fromEnv = String(process.env.MANJU_PROMPT_DIR || '').trim()
  return fromEnv || DEFAULT_DIR
}

/**
 * 可写层目录 —— 新建预设的人设正文写这里，别写进内置层。
 *
 * 为什么需要它：`promptDir()` 指向仓库里的 `prompts/`，打包成 asar 之后那是
 * 只读虚拟文件系统，往里 `writeFileSync` 必抛 EACCES/ENOTDIR。安装版上
 * 「新建 Agent 预设」因此会直接失败。用户层由 main.js 在启动时注入。
 */
export function promptWriteDir() {
  if (roots.userDir) return roots.userDir
  const fromEnv = String(process.env.MANJU_PROMPT_DIR || '').trim()
  return fromEnv || DEFAULT_DIR
}

/** 生效顺序：项目 > 用户 > 内置。 */
function searchDirs() {
  const out = []
  if (roots.projectDir) out.push(roots.projectDir)
  if (roots.userDir) out.push(roots.userDir)
  out.push(promptDir())
  return [...new Set(out)]
}

/** 可写层目录；scope 只认 project / user。 */
function writableDir(scope) {
  if (scope === 'project') {
    if (!roots.projectDir) throw new Error('还没有打开一本书，项目层提示词没有落点')
    return roots.projectDir
  }
  if (!roots.userDir) throw new Error('用户层提示词目录还没准备好')
  return roots.userDir
}

const cache = new Map() // key(dir|name) -> { stamp, parsed }

/** 清缓存（切换目录 / 保存模板时用；正常运行时靠 mtime 自动失效）。 */
export function clearPromptCache() {
  cache.clear()
  tplCache.clear()
}

const SPLIT_RE = /^=====\s*(SYSTEM|USER)\s*=====\s*$/gim

/** 解析模板。返回 null 表示「空 / 只有注释 / 不合法」→ 调用方回退内置（no-op）。 */
function parseTemplate(text) {
  // HTML 注释一律剥掉：既让「注释版空文件」变 no-op，也让文档注释不进正文。
  let src = String(text || '').replace(/^\uFEFF/, '').replace(/<!--[\s\S]*?-->/g, '')
  if (!src.trim()) return null
  SPLIT_RE.lastIndex = 0
  const hasMarker = SPLIT_RE.test(src)
  SPLIT_RE.lastIndex = 0
  if (!hasMarker) {
    // 调整模式：整份内容当追加文本
    return { system: null, user: null, append: src.trim() }
  }
  // 完全覆盖模式：标记前的文字只是文档说明，忽略，绝不当追加。
  const parts = src.split(SPLIT_RE)
  const out = { system: null, user: null, append: '' }
  for (let i = 1; i < parts.length; i += 2) {
    const tag = String(parts[i] || '').toUpperCase()
    const body = String(parts[i + 1] || '').replace(/^\r?\n/, '').replace(/\s+$/, '')
    if (tag === 'SYSTEM') out.system = body
    else if (tag === 'USER') out.user = body
  }
  return out
}

/**
 * 内置层的权威模板。
 *
 * `novel-agent` 的内置正文以仓库里的 `prompts/novel-agent.md` 为准（老 legacy 路径默认读它，
 * 14 条干活规矩与第 6 条强制去味都在里面）。模板定义层 prompt-templates.js 里那份短版只作英文/
 * 兜底；这里把 md 的 SYSTEM / USER 同步进 base，这样设置页读到的「内置」、保存后的 JSON 覆盖、
 * 以及 md 覆盖的未填字段回退，都落在同一份正文上，保存一次不会再把它吞掉（B2）。
 */
function legacyNovelAgentBase(lang) {
  if (lang !== 'zh-CN') return null
  try {
    const file = path.join(promptDir(), 'novel-agent.md')
    const parsed = parseTemplate(fs.readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed.system !== 'string' || typeof parsed.user !== 'string') return null
    return {
      systemRole: `${parsed.system}\n\n${immutableContract('zh-CN')}`,
      content: parsed.user,
    }
  } catch {
    return null
  }
}

/** 取内置模板：普通 key 直接走定义层，novel-agent 同步 prompts/novel-agent.md。 */
export function builtinBase(key, lang = 'zh-CN') {
  const L = String(lang || 'zh-CN')
  const base = builtinTemplate(key, L) || buildTemplate(key, L, {})
  if (key === 'novel-agent') {
    const md = legacyNovelAgentBase(L)
    if (md) return { ...base, ...md }
  }
  return base
}

/** 找到某个模板实际生效的文件（找不到返回 null）。 */
function resolveFile(name) {
  for (const dir of searchDirs()) {
    const file = path.join(dir, `${name}.md`)
    try {
      fs.accessSync(file)
      return { dir, file }
    } catch {
      /* 下一层 */
    }
  }
  return null
}

function readParsed(name) {
  const hit = resolveFile(name)
  if (!hit) {
    for (const k of cache.keys()) if (k.endsWith(`|${name}`)) cache.delete(k)
    return null
  }
  const key = `${hit.dir}|${name}`
  let st
  try {
    st = fs.statSync(hit.file)
  } catch {
    cache.delete(key)
    return null
  }
  const stamp = `${st.mtimeMs}:${st.size}`
  const prev = cache.get(key)
  if (prev && prev.stamp === stamp) return prev.parsed
  let parsed = null
  try {
    parsed = parseTemplate(fs.readFileSync(hit.file, 'utf8'))
  } catch {
    parsed = null
  }
  cache.set(key, { stamp, parsed })
  return parsed
}

// 匹配任意 {{...}}（含中文变量名、拼错的分隔符），避免「未知占位符」被原样留在文本里。
// key 到 | 或 } 为止，default 是 | 后面到 } 为止。
const PLACEHOLDER = /\{\{\s*([^}|]*?)\s*(?:\|\s*([^}]*))?\}\}/g

/** 找 {{a.b}}：区分「变量没声明」（报错回退）与「声明了但值是 undefined」（输出空串）。 */
function lookup(vars, key) {
  let v = vars
  for (const k of String(key).split('.')) {
    if (v == null || !Object.prototype.hasOwnProperty.call(v, k)) return { found: false }
    v = v[k]
  }
  return { found: true, value: v }
}

/** 把 {{key}} 从 vars 里取值；找不到用 |默认值，再不行报 missing。
 *  注意：只检查「原始模板」里的占位符，不检查渲染后的文本 ——
 *  变量的值（如 __user 内置的 user）本身可能含有 {{xxx}} 字面量，那是数据不是占位符。 */
function render(tpl, vars) {
  let missing = null
  const text = String(tpl).replace(PLACEHOLDER, (whole, key, dflt) => {
    const k = String(key).trim()
    const r = lookup(vars, k)
    if (!r.found) {
      if (dflt !== undefined) return dflt
      if (!missing) missing = k || whole
      return whole
    }
    if (r.value === undefined || r.value === null) return dflt !== undefined ? dflt : ''
    return String(r.value)
  })
  return { text, missing }
}

/**
 * 覆盖层入口。
 * @param {string} name    prompts/ 下的文件名（不含 .md），与 prompt 函数一一对应
 * @param {{system:string,user:string}} builtin 内置提示词（逐字保留在 core/prompt.js）
 * @param {object} vars    完全覆盖模式里 {{变量}} 的取值表（自动含 __user/__system）
 * @returns {{system:string,user:string,overlayFrom?:string,overlayWarning?:string}}
 */
export function overlay(name, builtin, vars = {}) {
  // 应急总开关：外置改坏了想立刻回到内置时不用来回删文件（调试 / A-B 用）。
  if (String(process.env.MANJU_PROMPT_OFF || '').trim()) return builtin

  // Pagekin 式覆盖存在时，让设置页里改的那份模板真正参与这一条生成。
  // 没覆盖时走下面的老 .md 逻辑，老流程的逐字输出保持不变。
  if (EDITABLE_KEYS.includes(name)) {
    const lang = String(vars.writingLanguage || vars.lang || 'zh-CN')
    const resolved = resolveTemplate(name, lang)
    if (resolved.source !== 'builtin' && resolved.template) {
      const b = new PromptBuilder(resolved.template, lang)
      // 老 .md 覆盖支持的 {{__user}} / {{__system}}，可编辑模板里也认：
      // 调用方自己的同名变量后写，优先级更高。
      b.with('__user', builtin && builtin.user != null ? builtin.user : '')
      b.with('__system', builtin && builtin.system != null ? builtin.system : '')
      // 模板声明过的基础/业务变量，调用方没传时按空串处理，交给 PromptBuilder 的空块清理；
      // 否则未保存时走 legacy .md 没问题、设置页一保存就切到模板层并漏出 {{projectCtxText}} 字面量（B1）。
      for (const v of resolved.template.variables || []) {
        if (v && v.key) b.with(v.key, '')
      }
      for (const k of ['projectCtxText', 'historyText', 'toolCatalog', 'systemShort', 'memoryText', 'memoryBlock']) {
        b.with(k, '')
      }
      for (const [k, v] of Object.entries(vars || {})) b.with(k, v)
      const out = b.build()
      // 这里的名字要报**真正读到的那份文件**。原先写死成 `${name}.${lang}.json`，
      // 而 prompts/novel-agent.md 这种 .md 覆盖也会走到这一支（parseEditableOverride
      // 认 md），于是日志里永远是 .json，查「为什么改了 md 没生效」时会被它带偏。
      const warning =
        resolved.error ||
        (out.warnings && out.warnings.length ? `模板仍有未赋值变量：${out.warnings.join(', ')}` : '')
      return {
        system: out.system,
        user: out.user,
        overlayFrom: resolved.file ? path.basename(resolved.file) : `${name}.${lang}.json`,
        ...(warning ? { overlayWarning: warning } : {}),
      }
    }
  }

  const allVars = { __user: builtin.user, __system: builtin.system, ...(vars || {}) }
  const fail = (where, key) => {
    const msg = `prompts/${name}.md 的 ${where} 里有未知占位符 {{${key}}}，这一条已回退内置提示词`
    // 不静默降级：占位符写错要是无声无息用了残缺模板，用户只会看到「AI 突然变笨」。
    console.warn('[manju prompt] ' + msg)
    return { ...builtin, overlayWarning: msg }
  }
  let parsed
  try {
    parsed = readParsed(name)
  } catch {
    parsed = null
  }
  if (!parsed) return builtin

  const out = { system: builtin.system, user: builtin.user }
  if (parsed.system !== null && parsed.system !== undefined) {
    const r = render(parsed.system, allVars)
    if (r.missing) return fail('SYSTEM 段', r.missing)
    out.system = r.text
  }
  if (parsed.user !== null && parsed.user !== undefined) {
    const r = render(parsed.user, allVars)
    if (r.missing) return fail('USER 段', r.missing)
    out.user = r.text
  }
  if (parsed.append) {
    const r = render(parsed.append, allVars)
    if (r.missing) return fail('追加内容', r.missing)
    out.user += '\n\n【外置追加要求（prompts/' + name + '）】\n' + r.text
  }
  out.overlayFrom = `${name}.md`
  return out
}

/* ------------------------------------------------------------------ *
 * 设置页要用的几个（列出 / 读 / 写 / 回落）
 * ------------------------------------------------------------------ */

/** 只认合法的模板名，挡住 `../` 这类路径穿越。 */
function safeName(name) {
  const n = String(name || '').trim()
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(n)) throw new Error('模板名不合法')
  return n
}

function listDir(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.md'))
  } catch {
    return []
  }
}

/**
 * 列模板。名字来自内置层（那是模板的定义所在），再标出用户层/项目层有没有覆盖。
 * 返回 { name, scope: 'project'|'user'|'builtin', hasUser, hasProject, chars }
 * —— scope 是「现在实际生效的那一层」，界面据此决定「回落到内置」按钮显示在哪。
 *
 * @deprecated 旧 .md 模板编辑器的后端。设置页已全部走 promptList/promptRead/promptWrite/
 *   promptReset（JSON 三段式，见 listEditableTemplates/readTemplateText/writeTemplateText）。
 *   全仓无调用；保留只为不破坏外部脚本，不要在新代码里用。
 */
export function listTemplates() {
  const builtinNames = listDir(promptDir()).map((f) => f.replace(/\.md$/i, ''))
  const userNames = roots.userDir ? listDir(roots.userDir).map((f) => f.replace(/\.md$/i, '')) : []
  const projNames = roots.projectDir ? listDir(roots.projectDir).map((f) => f.replace(/\.md$/i, '')) : []
  // README / 说明 这类是给人读的索引，不是可套用的模板：留在下拉里只会让人
  // 误改它、或者以为「模板就这么几份」。过滤掉它们，名字仍能从文件系统找到。
  const all = [...new Set([...builtinNames, ...userNames, ...projNames])]
    .filter((n) => !/^(README|readme|index|说明|_index)$/.test(n))
    .sort()
  return all.map((name) => {
    const hasProject = projNames.includes(name)
    const hasUser = userNames.includes(name)
    const scope = hasProject ? 'project' : hasUser ? 'user' : 'builtin'
    const file = path.join(writableDirQuick(scope), `${name}.md`)
    let chars = 0
    try {
      chars = fs.statSync(file).size
    } catch {
      chars = 0
    }
      // 一句话说明从文件头取：`<!-- … -->` 或首个 `# 标题`。
      // 界面上没这句就只能靠模板名猜用途（promptAgentBrief 是干嘛的？）。
      let desc = ''
      try {
        const head = fs.readFileSync(file, 'utf8').slice(0, 400)
        const m = head.match(/^<!--([\s\S]{0,200}?)-->/) || head.match(/^#\s*(.+)$/m)
        if (m) desc = String(m[1] || '').replace(/\s+/g, ' ').trim()
      } catch {
        desc = ''
      }
      return { name, scope, hasUser, hasProject, chars, desc }
  })
}

function writableDirQuick(scope) {
  if (scope === 'project') return roots.projectDir || ''
  if (scope === 'user') return roots.userDir || ''
  return promptDir()
}

/**
 * 读某个模板的原文。scope 省略 = 读实际生效的那一层（内置则读内置）。
 * @deprecated 旧 .md 模板编辑器的后端，全仓无调用；新代码用 readTemplateText。
 */
export function readTemplate(name, scope = '') {
  const n = safeName(name)
  if (scope === 'builtin') {
    try {
      return fs.readFileSync(path.join(promptDir(), `${n}.md`), 'utf8')
    } catch {
      return ''
    }
  }
  if (scope === 'user' || scope === 'project') {
    try {
      return fs.readFileSync(path.join(writableDir(scope), `${n}.md`), 'utf8')
    } catch {
      return ''
    }
  }
  const hit = resolveFile(n)
  if (!hit) return ''
  try {
    return fs.readFileSync(hit.file, 'utf8')
  } catch {
    return ''
  }
}

/**
 * 写模板（scope 只认 user / project）。写 user 层就是「这台机器上所有书都改」。
 * @deprecated 旧 .md 模板编辑器的后端，全仓无调用；新代码用 writeTemplateText。
 */
export function writeTemplate(name, text, scope = 'user') {
  const n = safeName(name)
  const dir = writableDir(scope)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${n}.md`)
  const body = String(text ?? '')
  // 空内容 = 删掉覆盖，回到上一层（和「清零」同义，但不留一个 0 字节的怪文件）
  if (!body.trim()) {
    try {
      fs.unlinkSync(file)
    } catch {
      /* 本来就没有 */
    }
  } else {
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, body, 'utf8')
    fs.renameSync(tmp, file)
  }
  clearPromptCache()
  return { name: n, scope, file }
}

/**
 * 删掉某一层的覆盖，回落到下一层。
 * @deprecated 旧 .md 模板编辑器的后端，全仓无调用；新代码用 resetTemplateText。
 */
export function resetTemplate(name, scope = 'user') {
  const n = safeName(name)
  try {
    fs.unlinkSync(path.join(writableDir(scope), `${n}.md`))
  } catch {
    /* 本来就没有，等于已经回落 */
  }
  clearPromptCache()
  return { name: n, scope }
}

/* ------------------------------------------------------------------ *
 * Pagekin 式「可编辑提示词模板」—— 三段式（systemRole / content / taskGuidance）
 *
 * 和上面的 overlay() 是两套：overlay 服务短剧/老流程的 .md 覆盖（逐字不动）；
 * 这里服务小说设置页的模板编辑，定义层在 core/prompt-templates.js。
 *
 * 覆盖文件优先新格式 `<dir>/<key>.<lang>.json`，缺字段用内置补；
 * 老的 `<dir>/<key>.md` / `<dir>/<key>.json` 只读迁移。
 * 与 Pagekin 唯一不同：坏文件不抛错，静默回退内置并带 error + warn。
 * ------------------------------------------------------------------ */

/** 加强版文件名白名单：首字符必须字母/数字，全程不含斜杠，最长 128。 */
const TEMPLATE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** resolveTemplate 的缓存（独立于 overlay 的 cache，避免互相踩）。 */
const tplCache = new Map() // `${key}|${lang}` -> { stamp, result }

/** 定义层的 key 列表，兼容数组 / Set / 对象三种导出形态。 */
function editableKeyList() {
  if (Array.isArray(EDITABLE_KEYS)) return EDITABLE_KEYS
  if (EDITABLE_KEYS && typeof EDITABLE_KEYS[Symbol.iterator] === 'function') return [...EDITABLE_KEYS]
  return Object.keys(EDITABLE_KEYS || {})
}

/** 可写/可读层目录。user 层没注入时用内置层目录兜底（纯 Node 验收脚本直接跑的场景）。 */
function editableDir(scope) {
  if (scope === 'project') return roots.projectDir || ''
  if (scope === 'user') return roots.userDir || promptDir()
  return ''
}

/**
 * 内置层的不可变字段（用户永远改不到，写文件时一律抹掉）。
 *
 * 注意「不可变系统合同」不是字段名，而是一段正文：它由 prompt-templates.immutableContract(lang)
 * 生成，并在 PromptBuilder.build() 里无条件追加到 systemRole（见 core/prompt-builder.js）。
 * 这里只列覆盖文件里必须剔除的字段（systemSuffix 是输出合同，不进用户覆盖）。
 */
function immutableKeys() {
  return ['systemSuffix']
}

/** 统一出厂模板字段：无论哪一层，返回的 template 都长得一模一样。 */
function buildTemplate(key, lang, src) {
  const s = src || {}
  const str = (v) => (typeof v === 'string' ? v : '')
  return {
    key,
    lang,
    name: str(s.name) || key,
    desc: str(s.desc),
    category: str(s.category),
    variables: Array.isArray(s.variables) ? s.variables : [],
    requiredContextVariables: Array.isArray(s.requiredContextVariables) ? s.requiredContextVariables : [],
    systemRole: str(s.systemRole),
    content: str(s.content),
    taskGuidance: str(s.taskGuidance),
    systemSuffix: str(s.systemSuffix),
  }
}

/** 三个候选文件：新格式 lang 化 JSON 优先，其次老格式无 lang 的 JSON / md。 */
function editableCandidates(key, lang) {
  return [`${key}.${lang}.json`, `${key}.json`, `${key}.md`]
}

function pickEditableFile(dir, key, lang) {
  if (!dir) return null
  for (const name of editableCandidates(key, lang)) {
    const file = path.join(dir, name)
    try {
      fs.accessSync(file)
      return { file, name, kind: name.endsWith('.json') ? 'json' : 'md' }
    } catch {
      /* 下一候选 */
    }
  }
  return null
}

/** realpath 必须在目标目录内，挡住软链接/路径逃逸。 */
function assertInside(dir, file) {
  const realDir = fs.realpathSync(dir)
  const realFile = fs.realpathSync(file)
  const rel = path.relative(realDir, realFile)
  if (rel.startsWith('..') || path.isAbsolute(rel) || !rel) throw new Error('路径逃逸')
  return realFile
}

/** 把覆盖文件读成 patch（只含三段文本）。空 md 返回 null = 没有覆盖。 */
function parseEditableOverride(hit, base) {
  let raw
  try {
    raw = fs.readFileSync(hit.file, 'utf8')
  } catch (e) {
    throw new Error('文件读取失败：' + (e && e.message ? e.message : ''))
  }

  let patch
  if (hit.kind === 'json') {
    let obj
    try {
      obj = JSON.parse(raw.replace(/^\uFEFF/, ''))
    } catch (e) {
      throw new Error('JSON 解析失败：' + (e && e.message ? e.message : ''))
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('JSON 解析失败：顶层不是对象')
    patch = {}
    for (const f of ['systemRole', 'content', 'taskGuidance']) {
      if (typeof obj[f] === 'string') patch[f] = obj[f]
    }
  } else {
    // 老 md：沿用现有 SPLIT_RE 解析规则，system→systemRole，user→content。
    const parsed = parseTemplate(raw)
    if (!parsed) return null
    let content = typeof parsed.user === 'string' ? parsed.user : ''
    if (parsed.append) content = content ? content + '\n\n' + parsed.append : parsed.append
    patch = {}
    if (typeof parsed.system === 'string') patch.systemRole = parsed.system
    if (content) patch.content = content
  }
  // 不可变字段（systemSuffix）与空串覆盖都不落盘：空串/纯空白表示「这一项沿用内置」，
  // 避免旧 UI 把内置态的空文本框原样保存、把 systemRole/taskGuidance 写成空串（B2）。
  const out = { ...base }
  for (const f of ['systemRole', 'content', 'taskGuidance']) {
    const v = patch[f]
    if (typeof v === 'string' && v.trim()) out[f] = v
  }
  return out
}

/** 对外展示的简短原因。 */
function shortReason(err) {
  const m = String((err && err.message) || err || '')
  if (m.includes('JSON 解析失败')) return 'JSON 解析失败'
  if (m.includes('路径逃逸')) return '路径逃逸'
  if (m.includes('文件读取失败') || /EACCES|ENOENT|EISDIR/.test(m)) return '文件读取失败'
  return m.slice(0, 60) || '未知错误'
}

/** resolveTemplate 的缓存指纹：目录 + 候选文件的 mtime/size。外部直接改文件也能失效。 */
function tplStamp(key, lang) {
  const parts = []
  for (const scope of ['project', 'user']) {
    const dir = editableDir(scope)
    parts.push(`${scope}:${dir}`)
    if (!dir) continue
    for (const name of editableCandidates(key, lang)) {
      try {
        const st = fs.statSync(path.join(dir, name))
        parts.push(`${name}:${st.mtimeMs}:${st.size}`)
      } catch {
        /* 不存在 */
      }
    }
  }
  return parts.join('|')
}

function resolveTemplateUncached(key, lang) {
  const base = builtinBase(key, lang)
  for (const scope of ['project', 'user']) {
    const dir = editableDir(scope)
    const hit = pickEditableFile(dir, key, lang)
    if (!hit) continue
    assertInside(dir, hit.file) // 逃逸会抛，由外层统一回退内置
    const patch = parseEditableOverride(hit, base)
    if (patch === null) continue // 空 md：no-op，继续往下找
    return { source: scope, template: buildTemplate(key, lang, { ...base, ...patch }), file: hit.file }
  }
  return { source: 'builtin', template: buildTemplate(key, lang, base) }
}

/**
 * 取某个可编辑模板的最终生效版本。
 * @returns {{source:'builtin'|'user'|'project', template:object|null, file?:string, error?:string}}
 */
export function resolveTemplate(key, lang = 'zh-CN') {
  const k = String(key || '')
  const L = String(lang || 'zh-CN')
  if (!editableKeyList().includes(k)) {
    return { source: 'builtin', template: null, error: '模板不在可编辑白名单内' }
  }
  if (!TEMPLATE_NAME_RE.test(k) || !TEMPLATE_NAME_RE.test(L)) {
    console.warn('[manju prompt] 覆盖文件无效，已回退内置：' + k, '路径逃逸')
    return {
      source: 'builtin',
      template: buildTemplate(k, L, builtinBase(k, L)),
      error: '路径逃逸',
    }
  }
  const stamp = tplStamp(k, L)
  const cached = tplCache.get(`${k}|${L}`)
  if (cached && cached.stamp === stamp) return cached.result

  let result
  try {
    result = resolveTemplateUncached(k, L)
  } catch (err) {
    // 与 Pagekin 唯一不同：坏文件不抛错，回退内置并带 error + warn。
    console.warn('[manju prompt] 覆盖文件无效，已回退内置：' + k, err.message)
    result = {
      source: 'builtin',
      template: buildTemplate(k, L, builtinBase(k, L)),
      error: shortReason(err),
    }
  }
  tplCache.set(`${k}|${L}`, { stamp, result })
  return result
}

/** 设置页列表：固定 21 项（由 EDITABLE_KEYS 决定顺序），带覆盖标记与错误。 */
export function listEditableTemplates(lang = 'zh-CN') {
  const L = String(lang || 'zh-CN')
  return editableKeyList().map((key) => {
    const k = String(key)
    const base = builtinBase(k, L)
    const t = buildTemplate(k, L, base)
    const hasProject = !!pickEditableFile(editableDir('project'), k, L)
    const hasUser = !!pickEditableFile(editableDir('user'), k, L)
    let error = '' // 坏文件也算存在，并把原因带出来（不重复 warn）
    for (const scope of ['project', 'user']) {
      const dir = editableDir(scope)
      const hit = pickEditableFile(dir, k, L)
      if (!hit) continue
      try {
        assertInside(dir, hit.file)
        parseEditableOverride(hit, base)
      } catch (err) {
        if (!error) error = shortReason(err)
      }
    }
    const resolved = resolveTemplate(k, L)
    return {
      key: k,
      name: t.name,
      desc: t.desc,
      category: t.category,
      variables: t.variables,
      source: resolved.source,
      modifiedUser: hasUser,
      modifiedProject: hasProject,
      error,
    }
  })
}

/**
 * 只读某一层的三段文本，给 UI 填两个框用。
 * builtin → 内置；user/project → 该层覆盖（没有则 null；坏文件回退内置并带 error）。
 */
export function readTemplateText(key, lang = 'zh-CN', scope = 'builtin') {
  const k = String(key || '')
  const L = String(lang || 'zh-CN')
  const base = builtinBase(k, L)
  const onlyText = (src, extra = {}) => ({
    systemRole: src.systemRole,
    content: src.content,
    taskGuidance: src.taskGuidance,
    source: extra.source || 'builtin',
    ...(extra.error ? { error: extra.error } : {}),
  })
  if (!editableKeyList().includes(k) || !TEMPLATE_NAME_RE.test(k) || !TEMPLATE_NAME_RE.test(L)) {
    return onlyText(base, { error: '模板不在可编辑白名单内' })
  }
  if (scope !== 'user' && scope !== 'project') return onlyText(base)

  const dir = editableDir(scope)
  const hit = pickEditableFile(dir, k, L)
  if (!hit) return null
  try {
    assertInside(dir, hit.file)
    const patch = parseEditableOverride(hit, base)
    if (patch === null) return null
    return onlyText(buildTemplate(k, L, { ...base, ...patch }), { source: scope })
  } catch (err) {
    console.warn('[manju prompt] 覆盖文件无效，已回退内置：' + k, err.message)
    return onlyText(base, { error: shortReason(err) })
  }
}

/** 写某一层覆盖：新格式 JSON + 原子写（.tmp → rename），builtin 字段补全。 */
export function writeTemplateText(key, lang, scope, text) {
  const k = String(key || '')
  const L = String(lang || '')
  if (scope !== 'user' && scope !== 'project') return { ok: false, error: '路径不合法' }
  if (!editableKeyList().includes(k)) return { ok: false, error: '路径不合法' }
  if (!TEMPLATE_NAME_RE.test(k) || !TEMPLATE_NAME_RE.test(L)) return { ok: false, error: '路径不合法' }

  const dir = editableDir(scope)
  if (!dir) return { ok: false, error: '路径不合法' }
  let realDir
  try {
    fs.mkdirSync(dir, { recursive: true })
    realDir = fs.realpathSync(dir)
  } catch (err) {
    return { ok: false, error: '路径不合法' }
  }
  const file = path.join(realDir, `${k}.${L}.json`)
  if (path.dirname(file) !== realDir) return { ok: false, error: '路径不合法' }

  const base = builtinBase(k, L)
  const t = text && typeof text === 'object' ? text : {}
  // 空串/纯空白视为「沿用内置」，不把用户没填的字段覆写成空串（B2）。
  const pick = (f) => (typeof t[f] === 'string' && t[f].trim() ? t[f] : base[f])
  const body = {
    ...base,
    systemRole: pick('systemRole'),
    content: pick('content'),
    taskGuidance: pick('taskGuidance'),
    writingLanguage: L,
  }
  // 不可变字段（尤其 systemSuffix）用户永远改不到：删掉，别让它混进覆盖文件。
  for (const f of immutableKeys()) delete body[f]

  const tmp = `${file}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(body, null, 2) + '\n', 'utf8')
    const realTmp = fs.realpathSync(tmp)
    if (path.dirname(realTmp) !== realDir) {
      try { fs.unlinkSync(tmp) } catch { /* 忽略 */ }
      return { ok: false, error: '路径不合法' }
    }
    fs.renameSync(tmp, file)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch { /* 忽略 */ }
    return { ok: false, error: '路径不合法' }
  }
  clearPromptCache()
  return { ok: true, path: file }
}

/** 恢复默认：删掉该层覆盖。project 层删完顺手把 user 层也清掉，一次清干净。 */
export function resetTemplateText(key, lang, scope) {
  const k = String(key || '')
  const L = String(lang || '')
  if (scope !== 'user' && scope !== 'project') return { ok: false, error: '路径不合法' }
  if (!editableKeyList().includes(k)) return { ok: false, error: '路径不合法' }
  if (!TEMPLATE_NAME_RE.test(k) || !TEMPLATE_NAME_RE.test(L)) return { ok: false, error: '路径不合法' }

  const scopes = scope === 'project' ? ['project', 'user'] : ['user']
  for (const s of scopes) {
    const dir = editableDir(s)
    if (!dir) continue
    let realDir
    try {
      realDir = fs.realpathSync(dir)
    } catch {
      continue
    }
    for (const name of editableCandidates(k, L)) {
      const file = path.join(realDir, name)
      if (path.dirname(file) !== realDir) continue
      try { fs.unlinkSync(file) } catch { /* 本来就没有 */ }
    }
  }
  clearPromptCache()
  return { ok: true }
}

/** 兼容旧调用：清掉两套缓存（overlay 的 + 可编辑模板的）。 */
export function reloadPromptCache() {
  clearPromptCache()
  return true
}

/**
 * 兼容旧调用：列出生效层里有哪些 .md。
 * 仍有调用方：scripts/export-prompts.mjs、scripts/verify-prompt-overlay.mjs（老 .md 外置层）。
 * 对 21 个可编辑模板不适用（那是 JSON 三段式层）。
 */
export function listPromptFiles() {
  const names = new Set()
  for (const dir of searchDirs()) for (const f of listDir(dir)) names.add(f)
  return [...names].sort()
}