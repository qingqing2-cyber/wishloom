/**
 * 专家包（WorkBuddy 格式的专家 / 专家团）—— 安装、选择、运行时适配（2026-12-19）。
 *
 * 目标：把 WorkBuddy 市场里的专家包（`.codebuddy-plugin/plugin.json` + `agents/*.md`
 * + 可选 `skills/` `avatars/`）原样装进许愿台，选哪个就用哪个、不选就不用；
 * 两个模式互不相通（装到短剧的只在短剧出现，装到小说的只在小说出现）。
 *
 * 包的落盘位置：<数据根>/experts/<包名>/（原样保留包结构，不改造包内文件）。
 * 安装登记与「当前在用哪个」：<数据根>/experts-index.json
 *   { version: 1, installed: { <id>: { id, dir, mode: 'drama'|'novel', name, installedAt, source } },
 *     active: { drama: '', novel: '' } }
 *
 * 运行时（谁是专家、怎么变成系统提示、成员怎么派活）见 core/experts/runtime.js —
 * 这里只做包的管理与解析。纯本地、零网络、零模型调用。
 */
import fs from 'node:fs'
import path from 'node:path'
import yaml from 'js-yaml'
import { dataRoot } from '../store.js'
import { readZip, safeEntryPath } from '../plugin-zip.js'

export const MODES = ['drama', 'novel']
export const MAX_PKG_FILES = 2000
export const MAX_PKG_BYTES = 20 * 1024 * 1024

const clip = (s, n) => {
  const t = String(s ?? '').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/* ------------------------------------------------------------------ 路径 / 状态 */

export function expertsRoot() {
  return path.join(dataRoot(), 'experts')
}
export function indexFile() {
  return path.join(dataRoot(), 'experts-index.json')
}

const emptyState = () => ({ version: 1, installed: {}, active: { drama: '', novel: '' } })

let _stateCache = { root: '', mtimeMs: -1, state: null }

export function readState() {
  const f = indexFile()
  try {
    const st = fs.statSync(f)
    if (_stateCache.root === dataRoot() && _stateCache.mtimeMs === st.mtimeMs && _stateCache.state) {
      return JSON.parse(JSON.stringify(_stateCache.state))
    }
    const raw = JSON.parse(fs.readFileSync(f, 'utf8')) || {}
    const state = {
      version: 1,
      installed: raw.installed && typeof raw.installed === 'object' ? raw.installed : {},
      active: {
        drama: String(raw.active?.drama || ''),
        novel: String(raw.active?.novel || ''),
      },
    }
    _stateCache = { root: dataRoot(), mtimeMs: st.mtimeMs, state }
    return JSON.parse(JSON.stringify(state))
  } catch {
    return emptyState()
  }
}

function writeState(state) {
  const f = indexFile()
  fs.mkdirSync(path.dirname(f), { recursive: true })
  const tmp = `${f}.tmp-${process.pid}-${Date.now().toString(36)}`
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
  fs.renameSync(tmp, f)
  _stateCache = { root: dataRoot(), mtimeMs: -1, state: null }
}

function normMode(mode) {
  const m = String(mode || '').trim().toLowerCase()
  if (!MODES.includes(m)) throw new Error(`模式只能是 drama（短剧）或 novel（小说），收到：${mode}`)
  return m
}

/* ------------------------------------------------------------------ 包解析 */

/** 本地化字段（{en, zh} 或字符串）→ 展示用字符串，中文优先。 */
export function locText(v) {
  if (v == null) return ''
  if (typeof v === 'string') return v.trim()
  if (typeof v === 'object') {
    for (const k of ['zh', 'zh-CN', 'zh_CN', 'en']) {
      if (typeof v[k] === 'string' && v[k].trim()) return v[k].trim()
    }
    const first = Object.values(v).find((x) => typeof x === 'string' && x.trim())
    if (first) return first.trim()
  }
  return ''
}

/** 解析 WorkBuddy 的 agent .md：YAML frontmatter + 正文。 */
export function parseAgentMd(raw) {
  const s = String(raw ?? '')
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(s)
  if (!m) return { meta: {}, body: s.trim() }
  let meta = {}
  try {
    const parsed = yaml.load(m[1])
    if (parsed && typeof parsed === 'object') meta = parsed
  } catch { /* frontmatter 写坏了就当没有，正文照读 */ }
  return { meta, body: s.slice(m[0].length).trim() }
}

/** 递归列一个目录里的文件（相对路径，POSIX 分隔），拒绝符号链接。 */
function listFilesRel(root) {
  const out = []
  let total = 0
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name)
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isSymbolicLink()) throw new Error(`专家包里不许有符号链接：${r}`)
      if (e.isDirectory()) {
        if (e.name === '.git' || e.name === 'node_modules') continue
        walk(abs, r)
      } else if (e.isFile()) {
        out.push(r)
        total += fs.statSync(abs).size
        if (out.length > MAX_PKG_FILES) throw new Error(`专家包文件太多（超过 ${MAX_PKG_FILES} 个）`)
        if (total > MAX_PKG_BYTES) throw new Error(`专家包太大（超过 ${Math.round(MAX_PKG_BYTES / 1048576)}MB）`)
      }
    }
  }
  walk(root, '')
  return out
}

/** 包前缀：plugin.json 在 .codebuddy-plugin/ 下时，取它上一级目录作为要剥掉的前缀（没有就空串）。 */
function prefixOf(manRel) {
  const dir = path.posix.dirname(manRel)
  if (dir === '.' || dir === '.codebuddy-plugin') return ''
  if (dir.endsWith('/.codebuddy-plugin')) return dir.slice(0, -'/.codebuddy-plugin'.length) + '/'
  return dir.replace(/\/?$/, '/')
}

function findBySuffix(files, re) {
  return files
    .filter((f) => re.test(f))
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))[0] || ''
}

/** 从一个目录读包内容（不落盘）。返回 { manifest, files } 供校验/安装共用。 */
function readPackageDir(srcDir) {
  if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) throw new Error('专家包目录不存在')
  const files = listFilesRel(srcDir)
  const manRel = findBySuffix(files, /(^|\/)\.codebuddy-plugin\/plugin\.json$/i) || findBySuffix(files, /(^|\/)plugin\.json$/i)
  if (!manRel) throw new Error('这个文件夹里找不到 .codebuddy-plugin/plugin.json —— 不是 WorkBuddy 专家包')
  let manifest
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(srcDir, manRel), 'utf8'))
  } catch (e) {
    throw new Error(`plugin.json 不是合法 JSON：${e?.message || e}`)
  }
  const prefix = prefixOf(manRel)
  const relFiles = files
    .map((f) => ({ rel: prefix && f.startsWith(prefix) ? f.slice(prefix.length) : f, abs: path.join(srcDir, f) }))
    .filter((f) => f.rel && !f.rel.startsWith('..'))
  const absByRel = new Map(relFiles.map((f) => [f.rel, f.abs]))
  return { manifest, relFiles, read: (rel) => fs.readFileSync(absByRel.get(rel) || path.join(srcDir, rel), 'utf8'), source: 'dir' }
}

/** 从内存 ZIP 读包内容（safeEntryPath 已经挡住了 zip slip / 软链 / 加密 / 炸弹）。 */
function readPackageZip(zipBuf) {
  const entries = readZip(zipBuf) // [{path, data}]
  const wealth = entries.map((e) => ({ rel: safeEntryPath(e.path), data: e.data }))
  const manRel = findBySuffix(wealth.map((w) => w.rel), /(^|\/)\.codebuddy-plugin\/plugin\.json$/i) || findBySuffix(wealth.map((w) => w.rel), /(^|\/)plugin\.json$/i)
  if (!manRel) throw new Error('ZIP 里找不到 .codebuddy-plugin/plugin.json —— 不是 WorkBuddy 专家包')
  let manifest
  try {
    manifest = JSON.parse(wealth.find((w) => w.rel === manRel).data.toString('utf8'))
  } catch (e) {
    throw new Error(`plugin.json 不是合法 JSON：${e?.message || e}`)
  }
  const prefix = prefixOf(manRel)
  const relFiles = wealth
    .map((w) => ({ rel: prefix && w.rel.startsWith(prefix) ? w.rel.slice(prefix.length) : w.rel, data: w.data }))
    .filter((f) => f.rel && !f.rel.startsWith('..'))
  return { manifest, relFiles, read: (rel) => (relFiles.find((f) => f.rel === rel)?.data || Buffer.alloc(0)).toString('utf8'), source: 'zip' }
}

/* ------------------------------------------------------------------ 校验与规范化 */

function slugId(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  if (!s || s === '.' || s === '..' || s === '_index') return ''
  return s.slice(0, 80)
}

/**
 * 校验一个包并抽出运行需要的信息。不合法直接抛人话错误。
 * @returns {{id, name, version, expertType, description, profession, displayName, lead, members, quickPrompts, defaultInitPrompt, avatarRel, skillRels}}
 */
function inspectPackage(pkg, { mode } = {}) {
  const m = pkg.manifest || {}
  const id = slugId(m.name)
  if (!id) throw new Error('plugin.json 缺 name（或 name 里有非法字符）')
  const typeRaw = String(m.expertType || '').toLowerCase()
  const expertType = typeRaw === 'team' ? 'team' : 'agent'

  // agents 清单：优先 plugin.json 的 agents[]，没写就扫 agents/*.md
  let agentRels = Array.isArray(m.agents) ? m.agents.map((x) => String(x || '').replace(/^\.\//, '')).filter(Boolean) : []
  if (!agentRels.length) {
    agentRels = (pkg.relFiles || []).map((f) => f.rel).filter((r) => /^agents\/[^/]+\.md$/i.test(r))
  }
  if (!agentRels.length) throw new Error('专家包里没有任何 agent（agents/*.md）')
  const agents = []
  for (const rel of agentRels) {
    let text = ''
    try { text = pkg.read(rel) } catch { text = '' }
    if (!text.trim()) throw new Error(`plugin.json 的 agents 里列了 ${rel}，但包里没有这个文件`)
    const { meta, body } = parseAgentMd(text)
    const aid = String(meta.name || path.posix.basename(rel, '.md')).trim()
    agents.push({
      id: aid,
      rel,
      displayName: locText(meta.displayName) || String(meta.profession ? locText(meta.profession) : '') || aid,
      name: String(meta.name || aid),
      profession: locText(meta.profession),
      description: String(meta.description || '').trim(),
      maxTurns: Number(meta.maxTurns) || 0,
      body: body || text.trim(),
    })
  }
  const byId = new Map(agents.map((a) => [a.id, a]))
  const teamInfo = m.teamInfo && typeof m.teamInfo === 'object' ? m.teamInfo : {}
  const leadId = String(teamInfo.leadAgent || (expertType === 'team' ? agents[0].id : agents[0].id))
  const lead = byId.get(leadId) || agents[0]
  let members = []
  if (expertType === 'team') {
    const ids = Array.isArray(teamInfo.memberAgents) && teamInfo.memberAgents.length
      ? teamInfo.memberAgents.map(String)
      : agents.filter((a) => a.id !== lead.id).map((a) => a.id)
    members = ids.map((mid) => byId.get(mid)).filter(Boolean).filter((a) => a.id !== lead.id)
    if (!members.length) throw new Error('专家团（team）里找不到任何成员 agent（teamInfo.memberAgents）')
  }

  const quickPrompts = (Array.isArray(m.quickPrompts) ? m.quickPrompts : [])
    .map((q) => locText(q))
    .filter(Boolean)
    .slice(0, 6)
  const defaultInitPrompt = locText(m.defaultInitPrompt)
  const avatarRel = String(m.avatar || '').replace(/^\.\//, '')
  const hasAvatar = avatarRel && (pkg.relFiles || []).some((f) => f.rel === avatarRel)
  const skillRels = (pkg.relFiles || []).map((f) => f.rel).filter((r) => /^skills\/[^/]+\/SKILL\.md$/i.test(r))
  const displayName = locText(m.displayName) || String(m.name)
  const profession = locText(m.profession)
  const description = locText(m.displayDescription) || locText(m.description) || ''

  return {
    id,
    name: String(m.name),
    version: String(m.version || ''),
    expertType,
    mode: mode ? normMode(mode) : 'drama',
    displayName,
    profession,
    description,
    avatarRel: hasAvatar ? avatarRel : '',
    lead,
    members,
    agents,
    quickPrompts,
    defaultInitPrompt,
    skillRels,
  }
}

/* ------------------------------------------------------------------ 安装 / 卸载 / 选择 */

function clearDir(dir) {
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
}

function commitPackage(srcOrZip, { mode, source }) {
  const m = normMode(mode)
  const pkg = source === 'zip' ? readPackageZip(srcOrZip) : readPackageDir(srcOrZip)
  const info = inspectPackage(pkg, { mode: m })
  const root = expertsRoot()
  fs.mkdirSync(root, { recursive: true })
  const dest = path.join(root, info.id)
  const staging = path.join(root, `.staging-${info.id}-${process.pid}-${Date.now().toString(36)}`)
  clearDir(staging)
  fs.mkdirSync(staging, { recursive: true })
  try {
    if (source === 'zip') {
      for (const f of pkg.relFiles) {
        const abs = path.join(staging, f.rel)
        const rel = path.relative(staging, abs)
        if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`路径逃出 staging：${f.rel}`)
        fs.mkdirSync(path.dirname(abs), { recursive: true })
        fs.writeFileSync(abs, f.data)
      }
    } else {
      for (const f of pkg.relFiles) {
        const abs = path.join(staging, f.rel)
        const rel = path.relative(staging, abs)
        if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`路径逃出 staging：${f.rel}`)
        fs.mkdirSync(path.dirname(abs), { recursive: true })
        fs.copyFileSync(f.abs, abs)
      }
    }
    clearDir(dest)
    fs.renameSync(staging, dest)
  } catch (e) {
    clearDir(staging)
    throw e
  }
  const state = readState()
  state.installed[info.id] = {
    id: info.id,
    dir: info.id,
    mode: m,
    name: info.displayName,
    version: info.version,
    expertType: info.expertType,
    installedAt: new Date().toISOString(),
    source,
  }
  writeState(state)
  return summaryOf(info.id, state)
}

/** 从文件夹安装（拷进 <数据根>/experts/<id>/，原包目录不动）。 */
export function installFromDir(srcDir, { mode } = {}) {
  return commitPackage(srcDir, { mode, source: 'dir' })
}

/** 从 ZIP 安装（工作台/市场下载的 WorkBuddy 专家包 zip）。 */
export function installFromZip(zipBuf, { mode } = {}) {
  if (!Buffer.isBuffer(zipBuf) || !zipBuf.length) throw new Error('ZIP 是空的')
  return commitPackage(zipBuf, { mode, source: 'zip' })
}

/** 读一个已安装包（带解析缓存；包文件被改了按 plugin.json 的 mtime 失效）。 */
const _pkgCache = new Map()
export function loadInstalledPackage(id) {
  const sid = slugId(id)
  if (!sid) return null
  const state = readState()
  const rec = state.installed[sid]
  if (!rec) return null
  const dir = path.join(expertsRoot(), String(rec.dir || sid))
  const manPath = path.join(dir, '.codebuddy-plugin', 'plugin.json')
  let stamp = ''
  try {
    const st = fs.statSync(manPath)
    stamp = `${st.mtimeMs}:${st.size}:${rec.mode}`
  } catch {
    return null
  }
  const cacheKey = `${dataRoot()}|${sid}`
  const hit = _pkgCache.get(cacheKey)
  if (hit && hit.stamp === stamp) return hit.pkg
  let info = null
  try {
    const pkg = readPackageDir(dir)
    info = inspectPackage(pkg, { mode: rec.mode })
  } catch (e) {
    console.warn(`[experts] 读取专家包失败（${sid}）：`, e?.message || e)
    return null
  }
  info.installedAt = rec.installedAt || ''
  _pkgCache.set(cacheKey, { stamp, pkg: info })
  return info
}

function summaryOf(id, state) {
  const pkg = loadInstalledPackage(id)
  if (!pkg) return null
  const st = state || readState()
  const avatarAbs = pkg.avatarRel ? path.join(expertsRoot(), pkg.id, pkg.avatarRel) : ''
  return {
    id: pkg.id,
    name: pkg.displayName || pkg.name,
    rawName: pkg.name,
    version: pkg.version,
    expertType: pkg.expertType,
    mode: pkg.mode,
    profession: pkg.profession,
    description: pkg.description,
    memberCount: pkg.members.length,
    members: pkg.members.map((m) => ({ id: m.id, name: m.profession || m.displayName, profession: m.profession })),
    leadName: pkg.lead.displayName,
    quickPrompts: pkg.quickPrompts,
    defaultInitPrompt: pkg.defaultInitPrompt,
    avatarAbs: avatarAbs && fs.existsSync(avatarAbs) ? avatarAbs : '',
    skillCount: pkg.skillRels.length,
    installedAt: pkg.installedAt || st.installed[pkg.id]?.installedAt || '',
    active: state?.active?.[pkg.mode] === pkg.id,
  }
}

/** 列已安装的专家包（可按模式过滤；两个模式互不相通）。 */
export function listExperts(mode = '') {
  const st = readState()
  const want = mode ? normMode(mode) : ''
  const out = []
  for (const id of Object.keys(st.installed)) {
    if (want && st.installed[id]?.mode !== want) continue
    const s = summaryOf(id, st)
    if (s) out.push(s)
  }
  return out.sort((a, b) => String(b.installedAt || '').localeCompare(String(a.installedAt || '')) || a.id.localeCompare(b.id))
}

/** 当前模式在用哪个专家包（id，没有就是空串）。 */
export function activeExpertId(mode) {
  try {
    const m = normMode(mode)
    const st = readState()
    const id = st.active[m] || ''
    if (!id) return ''
    const rec = st.installed[id]
    if (!rec || rec.mode !== m) return ''
    return id
  } catch {
    return ''
  }
}

export function removeExpert(id) {
  const sid = slugId(id)
  if (!sid) throw new Error('没有给专家包 id')
  const st = readState()
  if (!st.installed[sid]) throw new Error(`没有装过这个专家包：${sid}`)
  const dir = path.join(expertsRoot(), String(st.installed[sid].dir || sid))
  clearDir(dir)
  delete st.installed[sid]
  for (const m of MODES) if (st.active[m] === sid) st.active[m] = ''
  writeState(st)
  _pkgCache.delete(`${dataRoot()}|${sid}`)
  return { ok: true, id: sid }
}

/** 修改专家包归属模式（换了模式就自动从原来那个模式取消选用）。 */
export function setExpertMode(id, mode) {
  const sid = slugId(id)
  const m = normMode(mode)
  const st = readState()
  if (!st.installed[sid]) throw new Error(`没有装过这个专家包：${sid}`)
  st.installed[sid].mode = m
  for (const x of MODES) if (st.active[x] === sid) st.active[x] = ''
  writeState(st)
  _pkgCache.delete(`${dataRoot()}|${sid}`)
  return summaryOf(sid, st)
}

/** 选一个专家包（或传空串 = 不用专家包）。只能选当前模式下的包。 */
export function setActiveExpert(mode, id) {
  const m = normMode(mode)
  const st = readState()
  const sid = String(id || '').trim()
  if (!sid) {
    st.active[m] = ''
    writeState(st)
    return { mode: m, active: '' }
  }
  const rec = st.installed[sid]
  if (!rec) throw new Error(`没有装过这个专家包：${sid}`)
  if (rec.mode !== m) throw new Error(`这个专家包装在${rec.mode === 'novel' ? '小说' : '短剧'}模式里，不能在${m === 'novel' ? '小说' : '短剧'}模式里选用`)
  st.active[m] = sid
  writeState(st)
  return { mode: m, active: sid, summary: summaryOf(sid, st) }
}

/** 当前模式在用的专家包（完整包对象，带 lead/members 正文），没有返回 null。 */
export function activeExpertPackage(mode) {
  const id = activeExpertId(mode)
  return id ? loadInstalledPackage(id) : null
}

/** 某个模式的「专家用技能目录」：当前专家的 skills/，没有就是空串。 */
export function activeExpertSkillDir(mode) {
  try {
    const pkg = activeExpertPackage(mode === 'novel' ? 'novel' : 'drama')
    if (!pkg || !pkg.skillRels.length) return ''
    const dir = path.join(expertsRoot(), pkg.id, 'skills')
    return fs.existsSync(dir) ? dir : ''
  } catch {
    return ''
  }
}

/** 给界面用：某模式下的专家清单 + 当前选中。 */
export function expertsView(mode) {
  const m = normMode(mode)
  return { mode: m, active: activeExpertId(m), items: listExperts(m) }
}

export { clip as _clip }
