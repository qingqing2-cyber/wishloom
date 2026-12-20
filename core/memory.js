/**
 * 许愿台 —— 跨会话记忆（短剧 / 小说各一份，互不可见）
 *
 * ## 为什么自己写，而不是把 DSH 的 meow-memory 搬过来
 *
 * 实测过 `@max-null/dsh-memory@0.23.0`：`dist/index.js` 与 `dist/engine.js` 直接
 * `import '@deepseek-ai/dsh-tools'`、`'@deepseek-ai/cordis'`、
 * `'@deepseek-ai/dsh-storage-domain'`、`'@deepseek-ai/dsh-storage-json'`、
 * `'@deepseek-ai/dsh-system-prompt'`、`'@deepseek-ai/dsh-typert-protocol'`。
 * 那六个都是**宿主提供的 peer**，装版实体里没有（它自己的 schema.js 注释里
 * 就写着「装版里跑扫描器会报 Cannot find package '@deepseek-ai/cordis'」）。
 * 许愿台是 Electron + 原生 ESM，没有 cordis 生命周期，搬进来等于搬一堆跑不起来的 import。
 *
 * 所以这里重写实现，但**照抄它的判据**——那些判据是踩出来的，不是想出来的：
 *
 *  1. 一条记忆一个 markdown 文件（明文、可 grep、可 git、可用记事本改）。
 *     数据库里存记忆的问题不是性能，是「你打不开它」。
 *  2. 注入预算（默认 1500 字符，约 11 条）：装不下的整条丢弃、按**最近更新**排序，
 *     而不是按最近被检索。检索是「需要时才用」的行为，拿它决定「谁每轮在场」，
 *     会让查得多的挤掉钉得牢的。
 *  3. 常驻（injected）是**显式决定**，不自动升降。自动升常驻会让一个偶然被查两次的
 *     临时记录永久占住预算；自动撤下则让一条钉牢的规矩悄悄消失，而且没人会发现。
 *  4. 钉的判据是**失效可察觉性**：这条记忆若没被想起来，你会不会根本意识不到漏了它？
 *     会 → 钉常驻（规则/约定/判据）；不会 → 留检索（事实/参考/案例）。
 *  5. 被预算挡在外面的条目要报出来，且带短摘要而不是只有 id——
 *     「主动去查这个 id 是什么」正是最容易省略的那一步。
 *  6. 检索是字面匹配（中文 2-gram + 关键词加权），不是向量。向量要先有 embedding
 *     服务，本机不一定有；而字面匹配对「记住这条路径」这类记忆反而更准。
 *
 * ## 模式隔离
 *
 * 短剧与小说各有一个目录（`<数据根>/memory/drama` 与 `/novel`），互相读不到。
 * 这跟 skill 目录隔离是同一个道理：短剧的「分镜别糊」对写小说毫无意义，
 * 而小说的「别写 AI 味」会让短剧 Agent 开始改散文。
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { dataRoot } from './store.js'
import { normalizeMode } from './modes.js'

/** 注入预算（字符）。跟 meow 一致：1500 约装 11 条。 */
export const INJECTION_BUDGET = 1500
/** 单条注入行的摘要上限（字符）。 */
export const SUMMARY_CHARS = 80
/** 摘要行里「被挡在外面」那行最多列几条。 */
const OMITTED_NOTICE_LIMIT = 12
/** 那行里每条摘要多长。 */
const OMITTED_SUMMARY_CHARS = 24
/**
 * 单条注入行的固定开销。
 *
 * 2026-12-09 修正：injectionLine() 已经把 `- [memory:...]` 那一段算进返回的字符串里了，
 * 预算这里再 +27 就是**算两遍** —— 实测两行 104 字符被记成 158。
 * 结果是 1500 的预算实际只用掉八成多，能装 11 条只装了 9 条。
 * 常量留着给「将来想额外预留」用，但预算按真实字符算。
 */
const LINE_OVERHEAD = 0
/** 冷数据门槛：这么多天没被检索命中过，就收进「冷数据」。 */
export const COLD_DAYS = 30

export const LEVELS = ['global', 'project']
export const TOPICS = ['见闻', '约定', '坑', '偏好', '事实', '判据', '规则']

const ID_RE = /^[a-z0-9]{8,24}$/

/** 布尔参数容错：字符串 "false"/"0"/"no"/"off" 不能当 true。 */
function toBool(v) {
  if (typeof v === 'boolean') return v
  if (typeof v === 'number') return v !== 0
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase()
    if (['false', '0', 'no', 'off', ''].includes(s)) return false
    if (['true', '1', 'yes', 'on'].includes(s)) return true
  }
  return Boolean(v)
}

/** 记忆根：`<数据根>/memory`。 */
export function memoryRoot() {
  return path.join(dataRoot(), 'memory')
}

/** 某个模式的记忆目录。 */
export function modeDir(mode) {
  const m = normalizeMode(mode)
  return path.join(memoryRoot(), m)
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

function newId() {
  return crypto.randomBytes(8).toString('hex')
}

// ------------------------------------------------------------------ 文件读写

/**
 * 一条记忆 = 一个 md 文件。
 *
 * 格式（frontmatter 走极简 YAML 子集，只认我们写的那几个键）：
 *
 *   ---
 *   id: 1a2b3c4d5e6f7788
 *   level: global
 *   topic: 约定
 *   keywords: 注释中文,注释,comment
 *   injected: true
 *   status: approved
 *   hits: 3
 *   created: 1796000000000
 *   updated: 1796000000000
 *   ---
 *   正文……
 *
 * 为什么不用 JSON：记忆是给人看的审计窗口。用 md 之后「打开文件夹看一眼」
 * 就能核对它到底记住了什么，而 JSON 得先找个能格式化它的东西。
 */
function render(rec) {
  const fm = [
    '---',
    `id: ${rec.id}`,
    `level: ${rec.level}`,
    `topic: ${rec.topic || ''}`,
    `keywords: ${(rec.keywords || []).join(',')}`,
    `injected: ${rec.injected ? 'true' : 'false'}`,
    `status: ${rec.status}`,
    `hits: ${rec.hitCount || 0}`,
    `used: ${rec.lastUsedAt || 0}`,
    `created: ${rec.createdAt}`,
    `updated: ${rec.updatedAt}`,
    `---`,
    '',
  ]
  return fm.join('\n') + rec.content + '\n'
}

function parse(text, fallbackId = '') {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
  if (!m) {
    return {
      id: fallbackId,
      level: 'global',
      topic: '',
      keywords: [],
      injected: false,
      status: 'approved',
      hitCount: 0,
      lastUsedAt: 0,
      createdAt: 0,
      updatedAt: 0,
      content: text.trim(),
    }
  }
  const head = {}
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(':')
    if (i < 0) continue
    head[line.slice(0, i).trim()] = line.slice(i + 1).trim()
  }
  const num = (v) => {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? n : 0
  }
  return {
    id: head.id || fallbackId,
    level: LEVELS.includes(head.level) ? head.level : 'global',
    topic: head.topic || '',
    keywords: head.keywords ? head.keywords.split(',').map((s) => s.trim()).filter(Boolean) : [],
    injected: head.injected === 'true',
    // 老文件里可能写着 status: suggested（早期预留、实际从未写入）；
    // 现在只认 approved，读到时按 approved 处理，避免旧记录被悄悄排除在注入/冷数据之外。
    status: 'approved',
    hitCount: num(head.hits),
    lastUsedAt: num(head.used),
    createdAt: num(head.created),
    updatedAt: num(head.updated),
    content: text.slice(m[0].length).trim(),
  }
}

/**
 * 原子写：先写临时文件，再改名。
 *
 * 临时文件名**必须带 pid + 时间戳**，不能是固定的 `${file}.tmp`。
 *
 * 2026-12-09 修正：原来这里用的是固定名。两个写入者同时写同一个文件时，
 * A 刚写完 tmp 还没 rename，B 把同一个 tmp 覆盖成了自己的内容 ——
 * 然后 A 的 rename 搬上去的是 B 的内容，A 的改动凭空消失且不报错。
 * core/store.js 早就踩过这个坑并改成 pid+时间戳，这里（以及 compact.js）
 * 当时漏了。现在三处统一。
 */
function writeAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`
  try {
    fs.writeFileSync(tmp, text, 'utf8')
    fs.renameSync(tmp, file)
  } catch (e) {
    // 写坏了就把临时文件清掉，别在记忆目录里留一堆 .tmp 垃圾
    try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
    throw e
  }
}

// ------------------------------------------------------------------ 增删改查

/**
 * 保存一条记忆。写进去立刻生效（status 默认 approved）。
 *
 * 为什么不学 meow 先落 suggested 等人工放行：那套是给「模型可能写错」的多人场景设计的，
 * 而这里是一个人用软件写小说——他按了保存就是他要的。真写坏了，memory_list 一眼看得见、
 * memory_forget 一条命令删掉，比「攒一堆待审」现实得多。
 *
 * @param {string} mode 'drama' | 'novel'
 * @param {{content:string, keywords?:string[], level?:string, topic?:string, injected?:boolean, id?:string}} input
 */
export function save(mode, input) {
  const content = String(input?.content ?? '').trim()
  if (!content) throw new Error('记忆内容不能为空')
  if (content.length > 8000) throw new Error(`一条记忆最多 8000 字，这条 ${content.length} 字。太长就拆成几条，或写进项目手册。`)
  const dir = modeDir(mode)
  ensureDir(dir)
  const now = Date.now()
  const id = input?.id && ID_RE.test(String(input.id)) ? String(input.id) : newId()
  const file = path.join(dir, `${id}.md`)
  let prev = null
  try {
    prev = parse(fs.readFileSync(file, 'utf8'), id)
  } catch {
    /* 新的一条 */
  }
  const rec = {
    id,
    level: LEVELS.includes(input?.level) ? input.level : prev?.level || 'global',
    topic: String(input?.topic ?? prev?.topic ?? '').slice(0, 24),
    // frontmatter 的 keywords 是逗号分隔的，词里带逗号会被读回成两个词
    // （实测 '路径,D盘' → ['路径','D盘']）。写入时就把逗号换成空格。
    keywords: Array.isArray(input?.keywords)
      ? input.keywords.map((s) => String(s).replace(/[,，]/g, ' ').trim()).filter(Boolean).slice(0, 24)
      : prev?.keywords || [],
    injected: input?.injected === undefined ? Boolean(prev?.injected) : toBool(input.injected),
    status: 'approved',
    hitCount: prev?.hitCount || 0,
    lastUsedAt: prev?.lastUsedAt || 0,
    createdAt: prev?.createdAt || now,
    updatedAt: now,
    content,
  }
  writeAtomic(file, render(rec))
  return rec
}

/** 列出全部（按更新时间倒序）。 */
export function list(mode) {
  const dir = modeDir(mode)
  let names = []
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.md'))
  } catch {
    return []
  }
  const out = []
  for (const n of names) {
    try {
      const rec = parse(fs.readFileSync(path.join(dir, n), 'utf8'), n.replace(/\.md$/, ''))
      if (!rec.content) continue
      out.push(rec)
    } catch {
      /* 单个文件坏了不影响别的 —— 这是「一条一个文件」的好处 */
    }
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt)
  return out
}

/** 读一条。 */
export function get(mode, id) {
  if (!ID_RE.test(String(id ?? ''))) return null
  try {
    const rec = parse(fs.readFileSync(path.join(modeDir(mode), `${id}.md`), 'utf8'), String(id))
    return rec.content ? rec : null
  } catch {
    return null
  }
}

/**
 * 改一条（只改传进来的字段）。
 *
 * `injected` 给值就是**显式接管**：此后不再受任何自动规则影响。
 * 这是故意的——「这条必须每轮在场」是人的决定，不该被一个没有分布依据的阈值推翻。
 */
export function update(mode, id, patch = {}) {
  const cur = get(mode, id)
  if (!cur) throw new Error(`没有这条记忆：${id}。先用 memory_list 看有哪些。`)
  const next = { ...cur }
  if (patch.content !== undefined) {
    const t = String(patch.content).trim()
    if (!t) throw new Error('记忆内容不能改空')
    if (t.length > 8000) throw new Error(`一条记忆最多 8000 字，这条 ${t.length} 字。太长就拆成几条，或写进项目手册。`)
    next.content = t
  }
  if (patch.keywords !== undefined) {
    next.keywords = Array.isArray(patch.keywords)
      ? patch.keywords.map((s) => String(s).replace(/[,，]/g, ' ').trim()).filter(Boolean).slice(0, 24)
      : next.keywords
  }
  if (patch.level !== undefined && LEVELS.includes(patch.level)) next.level = patch.level
  if (patch.topic !== undefined) next.topic = String(patch.topic).slice(0, 24)
  if (patch.injected !== undefined) next.injected = toBool(patch.injected)
  next.updatedAt = Date.now()
  writeAtomic(path.join(modeDir(mode), `${id}.md`), render(next))
  return next
}

/** 删一条。删了就是删了，没有回收站——明文文件，误删就重写一条。 */
export function forget(mode, id) {
  if (!ID_RE.test(String(id ?? ''))) throw new Error(`记忆 id 不合法：${id}`)
  const file = path.join(modeDir(mode), `${id}.md`)
  if (!fs.existsSync(file)) throw new Error(`没有这条记忆：${id}`)
  fs.unlinkSync(file)
  return { id, removed: true }
}

/** 清空一个模式的全部记忆。 */
export function clear(mode) {
  const dir = modeDir(mode)
  let n = 0
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.md')) continue
      try {
        fs.unlinkSync(path.join(dir, name))
        n += 1
      } catch {
        /* ignore */
      }
    }
  } catch {
    return { removed: 0 }
  }
  return { removed: n }
}

// ------------------------------------------------------------------ 检索

/**
 * 中文 2-gram + 关键词加权。
 *
 * 为什么不切词：切词要词典，词典要么带一堆数据、要么装个包。而记忆检索的查询都很短
 * （「之前定的画风」「记住这个路径」），2-gram 已经够准，而且零依赖、结果确定。
 *
 * 打分：
 *   · 关键词命中：每条 +3（关键词是人手动给的检索锚点，最可靠）
 *   · 内容里出现完整查询串：+8
 *   · 2-gram 命中：每片 +1，封顶 12
 *
 * **常驻（injected）不计分**，只当同分时的排序优先。这条是被测试抓出来的：
 * 早先给常驻 +1，结果一条钉住的记忆对**任何**查询都得 1 分，于是
 * 「量子力学」也能搜出「CSS hidden 的坑」——把「命中」变成了「库里有东西」。
 * 一个只要存在就命中的检索，等于没有检索。
 */
function grams(s) {
  const t = String(s ?? '')
    .toLowerCase()
    .replace(/[\s\p{P}]+/gu, '')
  const out = new Set()
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2))
  if (t.length === 1) out.add(t)
  return out
}

export function scoreOf(rec, query) {
  const q = String(query ?? '').trim()
  if (!q) return 0
  const ql = q.toLowerCase()
  let score = 0
  for (const k of rec.keywords || []) {
    const kl = k.toLowerCase()
    if (kl && (ql.includes(kl) || kl.includes(ql))) score += 3
  }
  const hay = `${rec.content} ${rec.topic || ''} ${(rec.keywords || []).join(' ')}`.toLowerCase()
  if (hay.includes(ql)) score += 8
  const qg = grams(q)
  const hg = grams(hay)
  let hit = 0
  for (const g of qg) if (hg.has(g)) hit += 1
  score += Math.min(12, hit)
  return score
}

/**
 * 检索。
 *
 * 返回里带 `matched:false` 时**不要**说「没找到所以不存在」——
 * 字面匹配没命中只说明「词不一样」，不说明「没记过」。这句要原样教给模型。
 *
 * `record:true` 才会记「被用到了」：agent 的 memory_search 传 true，设置页的
 * 搜索框不传 —— 人在界面里翻一遍不该被算成「这条记忆救过场」。
 */
export function search(mode, query, { limit = 20, record = false } = {}) {
  const all = list(mode)
  const q = String(query ?? '').trim()
  if (!q) return { items: all.slice(0, limit), total: all.length, matched: true, note: '没给查询词，按最近更新给了前几条' }
  const scored = all
    .map((rec) => ({ rec, score: scoreOf(rec, q) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || Number(b.rec.injected) - Number(a.rec.injected) || b.rec.updatedAt - a.rec.updatedAt)
  const items = scored.slice(0, limit).map((x) => ({ ...x.rec, score: x.score }))
  if (record && items.length) touch(mode, items.map((x) => x.id))
  return {
    items,
    total: all.length,
    matched: items.length > 0,
    note: items.length
      ? ''
      : `字面没匹配到。库里一共 ${all.length} 条——这不等于「没记过」，只是词不一样。换几个关键词再试，或用 memory_list 看全部。`,
  }
}

/**
 * 记一次「被检索命中」：hits +1、used = 现在。
 *
 * 只改 frontmatter 里的两个字段，**不动 updatedAt** —— updatedAt 是「人改过它」的
 * 时间，注入排序和列表排序都按它。拿命中把 updatedAt 顶上去，会让一条老规矩
 * 因为被搜了一次就排到最前，看上去像刚写的。
 */
export function touch(mode, ids = []) {
  const now = Date.now()
  for (const id of ids) {
    try {
      const cur = get(mode, id)
      if (!cur) continue
      const next = { ...cur, hitCount: (cur.hitCount || 0) + 1, lastUsedAt: now }
      writeAtomic(path.join(modeDir(mode), `${id}.md`), render(next))
    } catch {
      /* 单条写失败不影响检索本身 */
    }
  }
}

// ------------------------------------------------------------------ 注入

/** 确定性摘要：取首行，超长截断。空首行回退成压平后的前 N 字。 */
export function deriveSummary(content, maxChars = SUMMARY_CHARS) {
  const first = String(content ?? '').split('\n')[0].trim()
  if (first) return first.length <= maxChars ? first : `${first.slice(0, maxChars)}…`
  const flat = String(content ?? '').replace(/\s+/g, ' ').trim()
  if (!flat) return ''
  return flat.length <= maxChars ? flat : `${flat.slice(0, maxChars)}…`
}

function dayOf(ms) {
  const d = new Date(ms || Date.now())
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function injectionLine(rec) {
  return `- [memory:${String(rec.id).slice(0, 8)}:${rec.level}@${dayOf(rec.updatedAt)}] ${deriveSummary(rec.content)}`
}

/**
 * 渲染注入块。
 *
 * 排序只用 updatedAt —— 见文件头第 2 条。预算为 null 或非正数时全量注入。
 */
export function renderInjection(records, budget = INJECTION_BUDGET) {
  const ordered = [...(records || [])].sort((a, b) => b.updatedAt - a.updatedAt)
  const lines = []
  const omitted = []
  let chars = 0
  for (const rec of ordered) {
    const text = injectionLine(rec)
    const cost = text.length + LINE_OVERHEAD
    if (budget !== null && budget > 0 && chars + cost > budget) {
      omitted.push({ id: rec.id, line: text, summary: deriveSummary(rec.content, OMITTED_SUMMARY_CHARS) })
      continue
    }
    lines.push(text)
    chars += cost
  }
  return { lines, budget: budget ?? null, omitted, omittedCount: omitted.length, chars }
}

/** 「另有 N 条常驻因预算未注入」——这行不占预算，清干净后自己消失。 */
export function omittedNotice(rendered) {
  if (!rendered?.omittedCount) return ''
  const shown = rendered.omitted.slice(0, OMITTED_NOTICE_LIMIT)
  const tail = rendered.omitted.length > shown.length ? '…' : ''
  return `（另有 ${rendered.omittedCount} 条常驻因预算未注入：${shown.map((o) => o.summary).join('、')}${tail}）`
}

/**
 * 记忆索引行：告诉模型「库里还有什么、按什么去搜」。
 *
 * 它补的是检索的**结构性盲区**——检索是有意图的动作，不知道某条存在就搜不出来。
 * 注入行每轮只装得下十来条，其余对模型完全不可见；这一行报出规模与入口，
 * 让「不在场」变成「知道存在、需要时去取」。
 *
 * 主题取自 keywords 词频：那是写入时被要求「给多角度」的字段，跟检索用的是同一套词。
 */
export function indexNotice(records) {
  const usable = (records || []).filter((r) => r.status === 'approved')
  if (!usable.length) return ''
  const counts = new Map()
  for (const rec of usable) {
    for (const k of rec.keywords || []) {
      const key = String(k).toLowerCase()
      if (!key || key.length < 2) continue
      counts.set(key, (counts.get(key) || 0) + 1)
    }
  }
  if (!counts.size) return `（库里共 ${usable.length} 条记忆，用 memory_search 检索）`
  const top = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([k]) => k)
  return `（库里共 ${usable.length} 条记忆，主题集中在：${top.join('、')}——用 memory_search 检索）`
}

/**
 * 组装这一轮要贴进系统提示的那段。
 *
 * 返回 { text, count, budget, omittedCount }，text 为空串表示这个模式还没有任何记忆
 * ——那就**什么都不加**，而不是加一句「你还没有记忆」（那句话每轮都占位置且没有信息）。
 */
export function injectionFor(mode, budget = INJECTION_BUDGET) {
  const all = list(mode)
  if (!all.length) return { text: '', count: 0, budget, omittedCount: 0 }
  const pinned = all.filter((r) => r.injected && r.status === 'approved')
  const rendered = renderInjection(pinned, budget)
  const parts = []
  if (rendered.lines.length) {
    parts.push('【你记得的事（跨会话）】')
    parts.push(...rendered.lines)
    const notice = omittedNotice(rendered)
    if (notice) parts.push(notice)
  }
  const idx = indexNotice(all)
  if (idx) parts.push(idx)
  return {
    text: parts.join('\n'),
    count: rendered.lines.length,
    budget,
    omittedCount: rendered.omittedCount,
  }
}

/**
 * 注入自述：面板「注入预览」里那段 `self`。
 *
 * 它不是给人看的说明文，是**给人核对用的合同**——面板要能回答「模型这一轮到底
 * 被告知了什么规则」。所以这里只写机制事实，不写鼓励性的话。
 *
 * 跟 DSH 那个面板同源同义：那边的 SELF_DESCRIPTION 说明的是插件自己的注入语义，
 * 这边说明许愿台的。**两边措辞不必一致，但必须各自说真话** —— 抄一段不对的
 * 自述比不写更糟，因为它会让人以为已经核对过了。
 */
export const SELF_TEXT =
  '每轮对话开始时，许愿台把本模式（短剧 / 小说各一本账）里「常驻」且已生效的记忆，' +
  '按单行摘要拼进 Agent 的系统提示。排序只看更新时间（最近改过的在前），' +
  `总预算 ${INJECTION_BUDGET} 字符；装不下的整条丢弃，并在末尾报一行「另有 N 条未注入」。` +
  '正文不进提示——每行开头带 8 位 id，模型可以用 memory_get 取全文（memory_search 也能找到，但只回前 600 字）。'

/**
 * 注入预览：跟真正注入**同源**（同一个 renderInjection），所以这里看到什么，
 * 模型那一轮就收到什么。分开算两份的下场是预览永远好看、实际永远不对。
 *
 * 返回结构与 DSH 面板对齐：`self` / `lines` / `budget` / `omitted`(条数) /
 * `omittedRecords`(带 id 与摘要) / `chars`。`omitted` 在那边是数字，
 * renderInjection 返回的是数组 —— 这里统一成数字，别让调用方猜。
 */
export function previewFor(mode, budget = INJECTION_BUDGET) {
  const all = list(mode)
  const pinned = all.filter((r) => r.injected && r.status === 'approved')
  const rendered = renderInjection(pinned, budget)
  return {
    self: SELF_TEXT,
    lines: rendered.lines,
    budget: rendered.budget,
    chars: rendered.chars,
    omitted: rendered.omittedCount,
    omittedRecords: rendered.omitted,
    total: all.length,
    pinned: pinned.length,
  }
}

// ------------------------------------------------------------------ 体检

/**
 * 只读体检：重复、该更新、超重、没人读、孤立。
 *
 * 只诊断不改 —— 要不要合并、删掉、补关键词由人或模型决定。
 * 自动合并记忆是危险的：两条看起来像重复的记忆，常常差在「当时为什么这么定」。
 *
 * 2026-12-09 修正重复判据。原来只用「前 120 字相同」判重，两个方向都会错：
 *   · 开头 120 字相同、正文不同（同一句模板起头）→ 误报重复；
 *   · 正文相同、开头不同（前面加了句废话）→ 漏报重复。
 * 现在分两档：
 *   · `dup`   —— 去掉空白后**整段正文完全相同**，这是真重复；
 *   · `nearDup` —— 前 120 字相同但正文不同，这是「疑似」，
 *     要报出来但必须标明是疑似，不能跟真重复混在一起让人去删。
 */
export function sweep(mode) {
  const all = list(mode)
  const out = {
    total: all.length,
    injected: 0,
    dup: [],
    nearDup: [],
    oversize: [],
    thin: [],
    orphan: [],
    stale: [],
  }
  const byFull = new Map()
  const byHead = new Map()
  for (const rec of all) {
    if (rec.injected) out.injected += 1
    if (rec.content.length > 3000) out.oversize.push({ id: rec.id, chars: rec.content.length, summary: deriveSummary(rec.content, 30) })
    if (!rec.keywords.length) out.thin.push({ id: rec.id, summary: deriveSummary(rec.content, 30), note: '没给关键词，将来搜不到' })
    if (!rec.injected && !rec.hitCount) out.orphan.push({ id: rec.id, summary: deriveSummary(rec.content, 30), note: '既没常驻也没被检索命中过' })
    if (rec.injected && rec.updatedAt && Date.now() - rec.updatedAt > COLD_DAYS * 864e5) {
      out.stale.push({ id: rec.id, summary: deriveSummary(rec.content, 30), note: `常驻超过 ${COLD_DAYS} 天没更新，确认还准不准` })
    }
    const full = rec.content.replace(/\s+/g, '')
    // 整段完全相同 —— 门槛低一点（8 字）：一模一样就已经很确定了，
    // 再要求「长到 20 字」会漏掉「字幕用简体」这类短规矩。
    if (full.length >= 8) {
      const g = byFull.get(full) || []
      g.push(rec)
      byFull.set(full, g)
    }
    const head = full.slice(0, 120)
    if (head.length >= 12) {
      const g = byHead.get(head) || []
      g.push(rec)
      byHead.set(head, g)
    }
  }
  for (const group of byFull.values()) {
    if (group.length > 1) out.dup.push({ ids: group.map((r) => r.id), summary: deriveSummary(group[0].content, 30) })
  }
  for (const group of byHead.values()) {
    if (group.length < 2) continue
    // 这一组里如果有**不止一种**正文，说明它们只是开头像，正文其实不一样 ——
    // 那就是「疑似」而不是「真重复」，必须分开报，不能混进 dup。
    const distinct = new Set(group.map((r) => r.content.replace(/\s+/g, '')))
    if (distinct.size < 2) continue // 全一样 → 那是 dup，上面已经报了
    out.nearDup.push({
      ids: group.map((r) => r.id),
      summary: deriveSummary(group[0].content, 30),
      note: '开头相同、正文不同 —— 可能是同一条的两次写法，也可能真的是两件事',
    })
  }
  const budgetUsed = renderInjection(all.filter((r) => r.injected), INJECTION_BUDGET).chars
  out.budget = { used: budgetUsed, limit: INJECTION_BUDGET }
  return out
}

/** 统计：给设置页的「记忆」分类显示。 */
export function stats(mode) {
  const all = list(mode)
  const pinned = all.filter((r) => r.injected)
  const rendered = renderInjection(pinned, INJECTION_BUDGET)
  return {
    mode: normalizeMode(mode),
    total: all.length,
    injected: pinned.length,
    injectedChars: rendered.chars,
    budget: INJECTION_BUDGET,
    omitted: rendered.omittedCount,
    cold: coldOf(all).length,
    coldDays: COLD_DAYS,
    dir: modeDir(mode),
    topics: TOPICS,
  }
}

/**
 * 冷数据：30 天没被检索命中过（也从没命中过）。
 *
 * 判据跟 DSH 那边一致，但那边用的是插件自己的 lastUsedAt；这边以前压根没有这个
 * 字段，所以老记录全是「从没命中过」—— 那是事实，不是缺陷。
 */
export function coldOf(records, now = Date.now()) {
  return (records || []).filter(
    (r) =>
      r.status === 'approved' &&
      !r.injected &&
      ((r.lastUsedAt || 0) === 0 || now - (r.lastUsedAt || 0) > COLD_DAYS * 864e5),
  )
}
