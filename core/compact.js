/**
 * 上下文压缩（许愿台自己的那一层，对应 DSH 里 billion-context 干的事）。
 *
 * 两条路，按「代理活着没有」自动选，不是二选一的设计题：
 *
 *   A. **bili 活着** → 交给 bili。它的压缩发生在**线上**：我们把 history 拆成一条条
 *      messages 发给上游（不是拍平成一段文本），bili 按 messages 切 ref
 *      （m00001..m00008 这种），到 75% 窗口自己折叠，后续请求自动换成摘要。
 *      这条路的好处是 bili 有账本、有 ref、能 expand，比我们自己写摘要更细。
 *      代价是**必须发多消息** —— 拍平成一整段 user 文本时 bili 切不出区间，
 *      实测 14 轮仍是 `compressibleRanges: 0`，永远 `Total compressible content too small`。
 *
 *   B. **bili 没起来 / 关掉开关** → 走本地压缩（下面这套）。把较早的一半交给项目
 *      自己的模型写成摘要，摘要与原始区间一起存进 `<project>/.agent-compact.json`。
 *
 * 两层同时跑没有意义：本地压完，发出去的东西已经小了，bili 永远到不了 75% 窗口，
 * 它的账本只会显示 `blocks: 0`。所以 bili 在场时本地这一层**让位**（见 delegated 分支），
 * bili 不在场时本地这一层**接管**。谁是当前那一层，日志里会说清楚。
 *
 * 本地这一层的三条设计判断：
 *   1. **压缩必须有损可查**。摘要替代原文，但原文一个字都不能丢 —— 存进
 *      compact 文件，Agent 用 context_expand 能调回来。丢掉就等于「它忘了」。
 *   2. **模型挂了也要能压**。写摘要要调模型，调不通就退回确定性摘要
 *      （谁、调了什么工具、结果开头）。宁可粗糙也不能让这一轮卡死在压缩上。
 *   3. **按项目存，不按模式存**。一个项目只属于一个模式，项目级存储天然隔离，
 *      不需要再分一份目录。
 */
import fs from 'node:fs'
import path from 'node:path'
import { projectPath } from './store.js'

/** 超过这个字符数就该压了。40000 字符约 1.6 万汉字，够模型跑十几步不出事。 */
export const DEFAULT_BUDGET = 40000

/** 压缩后至少留这么多条原文（正在做的事要看全）。 */
const KEEP_RECENT = 12

/**
 * 一次最多存多少个压缩块（**带原文**的那些）。超出上限的旧块降级成「只留摘要」。
 *
 * 2026-12-10 用户 m42895：对话里看不到最开始的历史。查出来旧上限 40 块，
 * 83 块里前 40 块的原文已经被降级清掉，只剩摘要 —— 那不是「压缩」，是丢。
 * 放宽到 160：按当前平均每块 ~200KB 算，最坏约 32MB，换「最早那段还能展开」。
 */
const MAX_BLOCKS = 160

/**
 * 降级后最多留多少条「只留摘要」的旧块。
 *
 * 为什么要有这一档：原来超限是整块丢 —— 连原文一起没了，那些早被折叠的内容
 * 就再也展不回来（context_expand / context_search 都查不到）。那等于「它忘了」。
 * 现在超限的旧块**降级而不是丢弃**：摘要留着（模型至少知道那时候干过什么），
 * 原文丢掉（省空间）。降级块的上限也是有限的，否则摘要会无限堆积。
 */
const MAX_ARCHIVED = 200

const FILE = '.agent-compact.json'

function fileOf(projectId) {
  return path.join(projectPath(projectId), FILE)
}

/** 读压缩块。文件坏了当空 —— 压缩记录丢了不该让 Agent 起不来。 */
/**
 * 压缩块缓存。
 *
 * 2026-12-26 实测：老书的 `.agent-compact.json` 已经 38.5MB / 360 块，而每次模型调用都会
 * 走到 `blocks()` 两三次（repairDigests、prev、状态）—— 同步读盘 + JSON.parse 38MB，
 * 主进程每一轮都被拖住几百毫秒。这里按 mtime+size 失效做内存缓存，写盘后主动更新。
 */
const blocksCache = new Map() // projectId -> { mtimeMs, size, list }

export function blocks(projectId) {
  const f = fileOf(projectId)
  try {
    const st = fs.statSync(f)
    const hit = blocksCache.get(projectId)
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.list
    const raw = fs.readFileSync(f, 'utf8')
    const j = JSON.parse(raw)
    const list = Array.isArray(j?.blocks) ? j.blocks : []
    blocksCache.set(projectId, { mtimeMs: st.mtimeMs, size: st.size, list })
    return list
  } catch {
    return []
  }
}

/**
 * 写盘。
 *
 * 两件事在这里一起做：
 *
 * 1. **超限的旧块降级而不是丢弃**（2026-12-09 修正）。原来 `slice(-MAX_BLOCKS)`
 *    是整块丢 —— 连 `original`（原文）一起没了，那些早被折叠的内容就再也展不回来，
 *    context_expand / context_search 都查不到。现在只保留最近 MAX_BLOCKS 个**带原文**的块，
 *    更早的块降级成「只留摘要」（`originalDropped: true`），最多再留 MAX_ARCHIVED 个。
 *    代价是 compact 文件变大一点，收益是「展不回原文」变成「原文已超出保留上限」
 *    这种**明说的**状态，而不是悄无声息地消失。
 *
 * 2. **临时文件名带 pid + 时间戳**（2026-12-09 修正）。原来用的是固定的 `${dest}.tmp`：
 *    两个写入者同时写同一个项目时，A 写完 tmp 还没 rename，B 把同一个 tmp 覆盖成
 *    自己的内容，A 的 rename 搬上去的就是 B 的内容 —— A 的改动凭空消失且不报错。
 *    core/store.js 早就踩过这个坑并改成 pid+时间戳，这里（和 memory.js）当时漏了。
 */
function writeBlocks(projectId, list) {
  const all = Array.isArray(list) ? list : []
  // 带原文的块按原序在前，取最近 MAX_BLOCKS 个；其余的降级。
  const fullIdx = []
  for (let i = 0; i < all.length; i++) {
    if (Array.isArray(all[i]?.original) && all[i].original.length) fullIdx.push(i)
  }
  const keepFull = new Set(fullIdx.slice(-MAX_BLOCKS))
  const keep = []
  let archived = 0
  for (let i = 0; i < all.length; i++) {
    const b = all[i]
    if (keepFull.has(i)) {
      keep.push(b)
      continue
    }
    // 降级：留摘要，原文清掉（并标出来，展开时能说清为什么展不出）
    archived += 1
    if (archived > MAX_ARCHIVED) continue // 降级块也有上限，再早就真的不要了
    keep.push({ ...b, original: [], originalDropped: true })
  }
  const dest = fileOf(projectId)
  // 项目目录可能还没建（新项目第一次压缩就是这种情况）。不建目录的话
  // 写盘会 ENOENT，而调用方只打一行日志 —— 结果是「压了但展不开」，
  // 事后想调回原文才发现根本没有。所以这里自己建。
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  const tmp = `${dest}.tmp-${process.pid}-${Date.now().toString(36)}`
  try {
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, blocks: keep }, null, 1), 'utf8')
    fs.renameSync(tmp, dest)
    // 写完立刻把缓存换成新的（stat 取新文件），下一轮不用再重读几十 MB。
    try {
      const st = fs.statSync(dest)
      blocksCache.set(projectId, { mtimeMs: st.mtimeMs, size: st.size, list: keep })
    } catch {
      blocksCache.delete(projectId)
    }
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
    blocksCache.delete(projectId)
    throw e
  }
  return keep
}

const plain = (s) =>
  String(s ?? '')
    // 上游退化响应会把工具标记写进正文（billion-context #8438）：摘要里不能带着它。
    .replace(/<｜[^>]*>/g, ' ')
    .replace(/<\/?｜[^>]*>/g, ' ')
    .replace(/<\|[^>]*\|>/g, ' ')
    .replace(/placeholder_ignore/gi, ' ')
    // 工具调用 XML 标记（<call name="compress"> / <param name="content"> / </call>）不许进摘要和界面。
    .replace(/<\/?\s*(?:call|param|invoke|function_calls?|tool_call|tool_use)\b[^>]*>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
const cut = (s, n) => {
  const t = plain(s)
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/** 一条 history 的一行确定性描述。模型写摘要失败时用它。 */
function lineOf(m) {
  if (m.role === 'user') return `- 人要求：${cut(m.text, 160)}`
  if (m.role === 'assistant') {
    if (m.tool) return `- 我决定：${cut(m.text, 80)} → 调 ${m.tool}`
    return `- 我回话：${cut(m.text, 160)}`
  }
  return `- ${m.ok === false ? '失败' : '做完了'}：${m.tool || '系统'} —— ${cut(m.feed || m.text, 160)}`
}

/**
 * 从历史里挑出「决定了什么」。
 *
 * 为什么单独拎出来：摘要最容易丢的就是这一类 —— 它是「一句话」，
 * 夹在几十条工具结果里毫不起眼，但它恰恰是后面几十步都在遵守的那个约定
 * （选了哪条路、定了什么名字、放弃了什么方案）。丢了它，模型会重新决定一遍，
 * 而且往往决定成另一个。
 */
export function decisionsOf(items) {
  const out = []
  for (const m of Array.isArray(items) ? items : []) {
    if (m?.role === 'assistant' && m.tool && m.text) {
      out.push(`- ${cut(m.text, 100)}（→ ${m.tool}）`)
    }
  }
  // 同一条决定重复出现只留最后一次：模型常把同一个理由说三遍。
  const seen = new Set()
  const uniq = []
  for (const line of out.reverse()) {
    const key = line.slice(0, 40)
    if (seen.has(key)) continue
    seen.add(key)
    uniq.push(line)
  }
  return uniq.reverse().slice(-6)
}

/**
 * 「还没做完的」。
 *
 * 2026-12-09 修正判据。原来只看**最后 20 条**里的失败工具调用（还只取最后 3 个），
 * 后果是：早期失败的事（比如第 10 步失败、之后 20 步都没再碰它）会落在摘要之外，
 * 模型压完就「忘了还有件事没做」。而【已经定下的】那边 `decisionsOf()` 一直保留 6 条
 * —— 决定留下了、待办没留下，这个不对称是错的。
 *
 * 现在的判据：**一次失败，只有在「后来没有一次同 key 的成功」时才算未完成**。
 *   · key 用工具名 + 参数算（与循环守卫同一套 argsKey）。**只有带 key 的条目才能互相覆盖** ——
 *     老历史里没有 key，只按工具名覆盖的话，「一次 write_chapter 失败」会被后面
 *     另一次 write_chapter 成功盖掉，而那两次根本不是同一件事（参数不同）。
 *     没有 key 的失败一律保留：宁可多提醒一句，别让它凭空消失。
 *   · 覆盖只看**之后**的成功：隔 50 步之后又把它做成了，就不算未完成。
 *   · 超过上限时**两头留**（最老的 2 条 + 最新的若干条）：最老的那两条正是
 *     「被时间冲走、最容易被忘」的那些，只留最新的等于没改。
 */
const MAX_UNFINISHED = 5
const MAX_OLDEST_KEPT = 2

export function unfinishedOf(items) {
  const list = Array.isArray(items) ? items : []
  // 从后往前扫，维护「已经在我之后成功过的 key」
  const succeededAfter = new Set()
  const fails = []
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i]
    if (!m || m.role !== 'tool') continue
    const k = m.key ? String(m.key) : ''
    if (m.ok === false) {
      // 没有 key 的老条目不做覆盖判断 —— 宁可留着提醒，别当成已完成
      if (k && succeededAfter.has(k)) continue
      fails.push(m)
    } else if (k) {
      succeededAfter.add(k)
    }
  }
  fails.reverse() // 回到时间顺序
  let picked = fails
  if (fails.length > MAX_UNFINISHED) {
    const oldest = fails.slice(0, MAX_OLDEST_KEPT)
    const newest = fails.slice(-(MAX_UNFINISHED - MAX_OLDEST_KEPT))
    picked = [...oldest, ...newest]
  }
  return picked.map((m) => `- 失败：${m.tool || '工具'} —— ${cut(m.feed || m.text, 120)}`)
}

/** 确定性摘要：不调模型，永远可用。 */
function digestOf(items) {
  const head = items.slice(0, 6).map(lineOf)
  const tools = new Map()
  for (const m of items) {
    if (m.role === 'tool' && m.tool) tools.set(m.tool, (tools.get(m.tool) || 0) + 1)
  }
  const tail = items.slice(-6).map(lineOf)
  const toolLine = tools.size ? `- 期间用过的工具：${[...tools].map(([k, v]) => `${k}×${v}`).join('、')}` : ''
  const mid = items.length > 12 ? `- （中间 ${items.length - 12} 条略）` : ''
  const decisions = decisionsOf(items)
  const unfinished = unfinishedOf(items)
  return [
    head.join('\n'),
    mid,
    toolLines(toolLine),
    decisions.length ? `【已经定下的】\n${decisions.join('\n')}` : '',
    unfinished.length ? `【还没成的】\n${unfinished.join('\n')}` : '',
    tail.join('\n'),
  ]
    .filter(Boolean)
    .join('\n')
}

/**
 * 从旧摘要里挑出「还有效的事实」。
 *
 * 剥掉的元信息：
 *   · 「已压缩成摘要」「原文可用 context_expand(...)」这类指针 —— 它们描述的是
 *     「这是一份摘要」，带进新摘要就成了摘要的摘要。
 *   · 空的「（前面 N 条略）」这类占位。
 *
 * 留下的：具体说了什么、定了什么、失败了什么。
 */
const CARRY_MAX_LINES = 8
const CARRY_MAX_CHARS = 120
function carryFacts(list) {
  // 2026-12-26 修复摘要「前缀叠罗汉、老行挤掉新事实」：
  // 新格式把 carry 段写成独立标题行「【之前定下的】」+ 短横列表 + 空行分隔（与 fresh 段彻底分开）：
  //   1. 先收 carry 段里的既有事实（保住最早约定代代相传）；
  //   2. 名额没满 8 行再用最新摘要的 fresh 短横行补齐（新结论进得来）。
  // 旧格式（标题和内容挤同一行）也兼容：剥掉「【之前定下的】」前缀当普通候选行。
  const heads = (Array.isArray(list) ? list : [])
    .filter((m) => m && m.role === 'compact')
    .sort((a, b) => Number(b.at || 0) - Number(a.at || 0))
  const carryPool = []
  const freshPool = []
  const cleanLine = (raw) => {
    const line = String(raw || '').replace(/^\s*[-*·]\s*/, '').trim()
    if (!line || /^【[^】]+】$/.test(line)) return ''
    if (/已压缩成摘要|context_expand|前面\s*\d+\s*条略|已经做过的读取/.test(line)) return ''
    // 这些行是每次压缩都会产出的系统噪声（格式错误提示、压缩统计），不该占「之前定下的」8 行名额。
    if (/^失败：系统\b|^做完了：context_status\b/.test(line)) return ''
    return line
  }
  for (const h of heads) {
    const lines = String(h.text ?? '').split(/\r?\n/)
    let inCarry = false
    for (const raw of lines) {
      const trimmed = String(raw || '').trim()
      if (/^【之前定下的】$/.test(trimmed)) { inCarry = true; continue }
      if (inCarry && (!trimmed || !/^[-*·]/.test(trimmed))) inCarry = false
      if (/^【[^】]+】\s*\S/.test(trimmed) && !/^【之前定下的】/.test(trimmed)) inCarry = false
      const c = cleanLine(raw.replace(/^【之前定下的】\s*/, ''))
      if (!c) continue
      if (inCarry || /^【之前定下的】/.test(trimmed)) carryPool.push(c)
      else freshPool.push(c)
    }
  }
  const out = []
  const seen = new Set()
  for (const c of [...carryPool, ...freshPool]) {
    const cut = c.length > CARRY_MAX_CHARS ? c.slice(0, CARRY_MAX_CHARS) : c
    const key = cut.slice(0, 40)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(cut)
    if (out.length >= CARRY_MAX_LINES) break
  }
  return out.length ? out.join('\n') : ''
}

/** 这一条消息的「模型实际可见字符数」：跟 index.js 的 realChars / buildWireMessages 同口径（feed 优先，text 兜底）。 */
const wireLen = (m) => String(m?.feed || m?.text || '').length

/**
 * 折叠段里已经做过的读操作清单 —— 写进摘要随压缩头喂给模型。
 * 治「刚读过的 skill / 列表被折掉后模型以为没读过、又重查一遍」：摘要里直接告诉它已经读过、要去哪取原文。
 */
/**
 * 折叠段里读过的章纲/章节清单 —— 写进摘要。
 * 治「读完 28 章章纲被压缩折走 → 以为没读过 → 从第 1 章重读」：摘要里直接列已读过的章名，
 * 模型可以只补没读的，而不是整段重读。
 */
const CHAPTER_READ_TOOLS = ['read_doc_entry', 'chapter_brief', 'read_manuscript', 'read_blueprint']

/** 从一批消息里挑出读过的章纲/章节名。 */
function chaptersOfItems(items) {
  const names = new Set()
  for (const m of Array.isArray(items) ? items : []) {
    if (!m || m.role !== 'tool') continue
    if (!CHAPTER_READ_TOOLS.includes(String(m.tool))) continue
    const s = String(m.text || '')
    const mt = /章纲｜「([^」]{1,20})」/.exec(s) || /「(第[^」]{1,12}章)」/.exec(s)
    if (mt) names.add(mt[1])
  }
  return names
}

/**
 * 本车道此前所有压缩块里读过的章 —— 累计账本。
 *
 * 2026-12-26 18:31–18:37 实测：车道 avl4iyxj 每次压完，摘要只列「这一次折进来的」章，
 * 模型看到「未做：第1~23章章纲未读」就把 24–28 章重读到第 5 遍、34 分钟零落库。
 * 所以账本必须跨块累计：优先读块上落的 readChapters（原文被降级也还在），没有就扫 original。
 */
function priorReadChapters(prevBlocks) {
  const names = new Set()
  for (const b of Array.isArray(prevBlocks) ? prevBlocks : []) {
    if (Array.isArray(b?.readChapters)) {
      for (const n of b.readChapters) if (n) names.add(String(n))
      continue
    }
    for (const n of chaptersOfItems(b?.original)) names.add(n)
  }
  return names
}

/**
 * 累计已读章纲/章节清单 —— 写进摘要随压缩头喂给模型。
 * 治「读完 28 章章纲被压缩折走 → 以为没读过 → 从第一章重读」：摘要里直接列已读过的章名，
 * 模型可以只补没读的，而不是整段重读。
 */
function chaptersReadLine(names) {
  const set = names instanceof Set ? names : new Set(Array.isArray(names) ? names : [])
  if (!set.size) return ''
  const all = [...set]
  const list = all.slice(0, 36)
  return `【已读章纲/章节】${list.join('、')}${all.length > list.length ? ` 等 ${all.length} 个` : ''}。这些原文已折叠，需要细节用 context_expand 调回；只要补没读过的，不要从第一章重读。`
}

function recallLineOf(oldItems, blockId) {
  const toolItems = (Array.isArray(oldItems) ? oldItems : []).filter((m) => m && m.role === 'tool' && m.tool)
  if (!toolItems.length) return ''
  const counts = new Map()
  const skills = new Set()
  const chapters = new Set()
  for (const m of toolItems) {
    const k = String(m.tool)
    counts.set(k, (counts.get(k) || 0) + 1)
    const a = m.args && typeof m.args === 'object' ? m.args : {}
    if (k === 'read_skill' && (a.name || a.skill)) skills.add(String(a.name || a.skill))
    if (['read_manuscript', 'chapter_brief', 'read_blueprint'].includes(k) && a.chapter) chapters.add(String(a.chapter))
  }
  const top = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([k, n]) => (n > 1 ? `${k}×${n}` : k))
    .join('、')
  const extra = []
  if (skills.size) extra.push(`已读技能：${[...skills].slice(0, 10).join('、')}`)
  if (chapters.size) extra.push(`已读章节：${[...chapters].slice(0, 10).join('、')}`)
  let line = `【已经做过的读取】这一段里已经调过：${top}${extra.length ? `；${extra.join('；')}` : ''}。要看具体原文调 context_expand({id:"${blockId}"})，别再把同样的技能/清单原样查一遍。`
  if (line.length > 420) line = `${line.slice(0, 420)}…`
  return line
}

function toolLines(s) {
  return s || ''
}

/**
 * 让模型写一段摘要。写不出来就返回空串，交给 digestOf 兜底。
 *
 * 这里刻意**不**把整段原文原样塞回去让它「总结自己」—— 那是把上下文再撑大一遍。
 * 只给每条的确定性一行，让它把这些行组织成叙事：它要做的是「理出一条线索」，
 * 不是「重新读一遍」。
 */
export async function modelDigest(items, { llm, signal, chat, known = [] } = {}) {
  if (typeof chat !== 'function') return ''
  // 本车道此前已读过的章必须摆在摘要员眼前 —— 否则它只看得见这一块折进来的几条，
  // 会把早读过 10 分钟的章写成「未读」，模型照着摘要又回去重读（实测 24–28 章被读 5 遍）。
  const knownLine = Array.isArray(known) && known.length ? `【此前已读过（已折叠，不要再写成「未读」）】${known.slice(0, 36).join('、')}\n` : ''
  const outline = knownLine + items.map(lineOf).join('\n')
  if (outline.length < 200) return ''
  try {
    const res = await chat({
      messages: [
        {
          role: 'system',
          content:
            '你在压缩一段制作过程的历史记录。要求：' +
            '① 只写发生过什么、决定了什么、还没做什么；' +
            '② 不评价、不总结方法论、不写「通过这次实践我认识到」；' +
            '③ 保留具体的东西（章号、镜号、人物名、失败原因），删掉客套与重复；' +
            '④ 300 字以内，用短句分行，每条一行，行首用「- 」；' +
            '⑤ 标了「此前已读过」的章节算已读，绝不能再写成「未读」或列进未做。',
        },
        { role: 'user', content: outline.slice(0, 20000) },
      ],
      llm,
      signal,
    })
    const text = plain(res?.text || res?.content || '')
    return text.length >= 40 ? text.slice(0, 2000) : ''
  } catch (e) {
    console.error('[compact] 模型摘要失败，退回确定性摘要：', e?.message || e)
    return ''
  }
}

/**
 * 判断要不要压，要压就压掉较早的那一半。
 *
 * 返回 `{ history, block }`：
 *   - `history` 是替换后的数组（压过的话第一项是 `role:'compact'` 的摘要）；
 *   - `block` 是这次的压缩记录（没压就是 null）。
 */
/**
 * 摘要是不是「上游退化响应」的垃圾。
 *
 * 2026-12-08 用户 m39773：重启后 Agent 说「什么都忘了」。查出来最后一条摘要正文是
 * `<｜DSML｜ calls> <｜DSML｜ invoke name="acp_status">` —— 模型把工具调用标记泄漏进了
 * 摘要正文（billion-context #8438 同族）。这种摘要比没有更糟：它把真实历史挤掉，
 * 又什么都没说。
 */
function looksDegenerate(text) {
  const s = String(text || '')
  if (!s.trim()) return true
  if (/<｜|DSML|placeholder_ignore|invoke name=/i.test(s)) return true
  // 2026-12-26 实测（块 cmy3bbnz7）：模型把 `&lt;call name="compress"&gt;&lt;param name="content"&gt;…` 这种
  // 工具调用 XML 当摘要吐了回来。它比没摘要更糟：标记占满正文，模型读不懂还把标记一代代抄下去。
  if (/<\s*\/?\s*(call|param|invoke|function_calls?|tool_call|tool_use)\b/i.test(s)) return true
  // 正常摘要一定有中文；整段没有汉字（全符号/全英文标记）也当坏的。
  if (!/[\u4e00-\u9fa5]/.test(s)) return true
  return false
}

/**
 * 把历史里已经坏掉的摘要就地换成规则摘要（原文还在 block.original 里）。
 *
 * 只修 role==='compact' 且正文退化的那些；block 找不到就跳过（宁可留着也不编）。
 */
function repairDigests(projectId, list, lane = '') {
  let changed = 0
  const all = blocks(projectId)
  const byId = new Map(all.map((b) => [b.id, b]))
  // 兜底找「最近一块」时只看同车道的块，别把主对话的摘要塞进子任务（A4）。
  const sameLane = all.filter((b) => String(b?.lane || '') === String(lane || ''))
  for (const m of list) {
    if (!m || m.role !== 'compact') continue
    if (!looksDegenerate(m.text)) continue
    const b = byId.get(m.blockId) || sameLane[sameLane.length - 1]
    if (!b || !Array.isArray(b.original) || !b.original.length) continue
    const fixed = digestOf(b.original)
    m.text = `（前面 ${b.items || b.original.length} 条历史已压缩成摘要，原文可用 context_expand({id:"${b.id}"}) 调回来）\n${fixed}`
    if (b.summary !== fixed) {
      b.summary = fixed
      b.by = 'rule'
    }
    changed += 1
  }
  if (changed) {
    try {
      writeBlocks(projectId, all)
    } catch (e) {
      console.error('[compact] 回写修好的摘要失败：', e?.message || e)
    }
  }
  return changed
}

export async function maybeCompact(projectId, history, { budget = DEFAULT_BUDGET, growth = 0, llm, signal, chat, lane = '' } = {}) {
  const list = Array.isArray(history) ? history : []
  const laneKey = String(lane || '')
  // 先修历史里已经坏掉的摘要 —— 不依赖这次要不要新压。
  try {
    repairDigests(projectId, list, laneKey)
  } catch (e) {
    console.error('[compact] 修摘要失败（继续）：', e?.message || e)
  }
  // 只把「真实对话」当压缩素材：上一次的摘要（role==='compact'）和被标了 wireSkip 的原文
  // 都不能再喂进去，否则摘要会变成「摘要的摘要」。2026-12-08 用户那本小说就是这么坏的：
  // 40 个块压下来，正文只剩一句「做完了：系统 ——（前面 125 条历史已压缩成摘要…）」，
  // 重启后说「继续」，模型当然像全忘了（m39954）。
  const real = list.filter((m) => m && m.role !== 'compact' && !m.wireSkip)
  const realChars = real.reduce((n, m) => n + wireLen(m), 0)
  if (real.length < 8) return { history: list, block: null }

  // 两层触发（对齐 billion-context）：
  //   压力层 realChars > budget —— 快到窗口了，立刻压；
  //   增长层 距上次压缩涨了 growth 字符 —— 没到窗口也压一次，摊薄成本。
  // growth 为 0 时退回老行为（只看 budget），测试和不传 llm 的路径都走这条。
  const prev = blocks(projectId).filter((b) => String(b?.lane || '') === laneKey)
  const last = prev[prev.length - 1]
  const pressure = realChars > budget
  const grew = growth > 0 && last ? realChars - (last.afterChars || 0) : 0
  if (!pressure && (growth <= 0 || grew < growth)) return { history: list, block: null }

  // 最新一条用户消息（尤其是新指令）绝不折进摘要：折进去只剩二手转述，
  // 压缩后模型容易沿着摘要里的旧任务继续跑（item 31）。它留在原文里且保持原顺序。
  let pinnedIdx = -1
  for (let i = real.length - 1; i >= 0; i -= 1) {
    const m = real[i]
    if (m && m.role === 'user' && (String(m.text || '').trim() || (Array.isArray(m.images) && m.images.length))) {
      pinnedIdx = i
      break
    }
  }

  // 2026-12-26 修复「压完体积仍超预算 → 下一轮又压」与「一次只压 3–5 条的微压缩螺旋」：
  //   压力层：从新往旧按**字节体积**挑保留尾部，目标留在 budget*0.5 以内（保底留最新 2 条 + 钉住的用户指令），
  //           保证压完后真实可见体积降到预算之下，不再下一轮立刻超预算。
  //   增长层：至少留最近 KEEP_RECENT(12) 条原文，且至少折 6 条、距上次压缩新增真实消息 ≥8 条才压 ——
  //           模型刚读的一两个大 skill/清单绝不 2 条就折掉。
  const keepSet = new Set()
  const maxKeep = Math.min(KEEP_RECENT, real.length)
  if (pressure) {
    const targetKeep = Math.max(500, Math.floor(budget * 0.5))
    let acc = 0
    let count = 0
    for (let i = real.length - 1; i >= 0 && count < maxKeep; i -= 1) {
      if (i === pinnedIdx) continue
      const size = wireLen(real[i])
      if (count >= 2 && acc + size > targetKeep) break
      keepSet.add(i)
      acc += size
      count += 1
    }
    if (pinnedIdx >= 0) keepSet.add(pinnedIdx)
  } else {
    for (let i = Math.max(0, real.length - maxKeep); i < real.length; i += 1) keepSet.add(i)
    if (pinnedIdx >= 0) keepSet.add(pinnedIdx)
  }

  const oldItems = real.filter((_, i) => !keepSet.has(i))
  const recent = real.filter((_, i) => keepSet.has(i))
  if (oldItems.length < 2) return { history: list, block: null }
  if (!pressure) {
    const lastKept = Number.isFinite(last?.keptCount) ? last.keptCount : KEEP_RECENT + 1
    const newCount = real.length - lastKept
    if (oldItems.length < 6 || newCount < 8) return { history: list, block: null }
  }
  const pinned = pinnedIdx >= 0 ? real[pinnedIdx] : null

  // 上一份摘要必须**带过去**。
  //
  // 2026-12-09 实测复现：第二次压缩时 oldItems 只包含压缩之后新写的几条，
  // 而老的 role:'compact' 摘要在下面拼历史时被整条丢掉了 —— 结果是
  // 「第一次摘要里的画风约定」永远不会进第二次摘要，模型第二次压完就真的忘了。
  // 用户报的「重启后说继续，它像全忘了」有一半来自这里。
  //
  // 正确做法：老摘要不当作可压素材（避免「摘要的摘要」），但要把它作为
  // 一段已知上下文带进新摘要里，并且上限截断，防止越滚越长。
  // 上一份摘要不能原样塞进来 —— 那会变成「摘要的摘要」（P2-6 钉的就是这条）。
  // 但它里面那些**有实质内容**的行必须带走：
  // 2026-12-09 实测复现 —— 第二次压缩时老摘要被整条丢掉，
  // 「第一次摘要里的画风约定」从此再也不会进任何一次摘要，模型压完就真的忘了。
  //
  // 做法：只取老摘要里的实质行（剥掉「已压缩成摘要」「可用 context_expand」这类元信息），
  // 最多 8 行、每行 120 字，装进【之前定下的】一节。
  const carry = carryFacts(list)

  // 钉住的最新用户指令虽然不折进原文块，但摘要里必须站得住（它是当前任务），
  // 否则压完只剩旧任务的二手转述 —— 模型又会被拽回旧任务。
  const digestItems = pinned ? [pinned, ...oldItems] : oldItems
  // 累计已读账本：本车道历史块 ∪ 本次折走的 —— 摘要、提示、落块都用这一份（不再每次归零）。
  const priorRead = priorReadChapters(prev)
  const foldedRead = chaptersOfItems(oldItems)
  const allRead = new Set([...priorRead, ...foldedRead])
  const byModelRaw = await modelDigest(digestItems, { llm, signal, chat, known: [...allRead] })
  // 退化响应（工具标记泄漏、空正文）不能当摘要用：退回确定性摘要。
  const byModel = byModelRaw && !looksDegenerate(byModelRaw) ? byModelRaw : ''
  if (byModelRaw && !byModel) console.error('[compact] 模型摘要像退化响应，改用规则摘要')
  const fresh = byModel || digestOf(digestItems)
  const id = `c${Date.now().toString(36)}`
  const recall = recallLineOf(oldItems, id)
  const chaptersLine = chaptersReadLine(allRead)
  const carryBlock = carry ? `【之前定下的】\n${carry.split('\n').map((l) => `- ${l}`).join('\n')}` : ''
  const summary = [carryBlock, fresh, chaptersLine, recall].filter(Boolean).join('\n\n')
  const block = {
    id,
    at: Date.now(),
    items: oldItems.length,
    // 压前真实可见内容总字符（不含 wireSkip 旧原文，A9 契约保持不动）。
    chars: realChars,
    // 车道标识：主对话为空串，子任务车道是它的 lane 名（A4）。老数据没有这个字段 = 主对话。
    lane: laneKey,
    by: byModel ? 'model' : 'rule',
    summary,
    // 累计已读章账本（跨块累计，原文降级后也还在）：下一次压缩接着往下记，不归零。
    readChapters: [...allRead],
    original: oldItems,
    keptCount: recent.length,
  }

  // 折叠区间（对齐 DSH 的 m00150–m00220）：模型能看见「哪一段被折了」，界面也能显示。
  const foldFrom = oldItems.find((m) => m && m.ref)?.ref || ''
  const foldTo = [...oldItems].reverse().find((m) => m && m.ref)?.ref || ''
  const head = {
    role: 'compact',
    blockId: block.id,
    lane: laneKey,
    foldFrom,
    foldTo,
    folded: `${oldItems.length} 条`,
    text: `（前面 ${oldItems.length} 条历史已压缩成摘要，原文可用 context_expand({id:"${block.id}"}) 调回来）\n${summary}`,
    at: Date.now(),
  }
  block.foldFrom = foldFrom
  block.foldTo = foldTo
  // 压完之后的真实可见字符数（跟 realChars 同口径、只算非 compact 非 wireSkip 的 recent）：
  // 增长层下次用 realChars - afterChars 算净增量 —— 不一致会导致每轮都假性暴涨（2026-12-26 实测死循环根因）。
  block.afterChars = recent.reduce((n, m) => n + wireLen(m), 0)

  let all = []
  try {
    all = blocks(projectId)
  } catch {
    all = []
  }
  try {
    writeBlocks(projectId, [...all, block])
  } catch (e) {
    console.error('[compact] 存压缩块失败（继续，只是不能展开）：', e?.message || e)
  }

  // 原文不再从 history 里摘掉：留在原地但标 wireSkip（发给模型时跳过），
  // 对话框据此能在摘要下面展开「被压掉的 N 条」——用户 m39552 明确要看得到。
  // block.original 仍然保留一份：context_expand / context_search 走的是那块。
  const kept = oldItems.map((m) => (m && typeof m === 'object' ? { ...m, wireSkip: true } : m))
  // 老摘要整条丢掉：它记的就是更早的摘要，留着只会再被喂进下一轮（越压越空）。
  const oldSkipped = list.filter((m) => m && m.wireSkip && m.role !== 'compact')
  return { history: [head, ...oldSkipped, ...kept, ...recent], block }
}

/**
 * 展开一个压缩块（给工具用）。
 *
 * 2026-12-09：块被降级（原文已超出保留上限）时，返回里带 `originalDropped: true`，
 * 让调用方能**明说**「原文已经不在了」而不是回一个空数组让人以为「这段本来就没内容」。
 */
export function expand(projectId, id) {
  const want = String(id ?? '').trim()
  // 空 id 不能去做前缀匹配：''.startsWith 恒真，会把「最近的那块」当成你说的那块。
  if (!want) return null
  const list = blocks(projectId)
  const b = list.find((x) => x.id === want) || list.find((x) => x.id.startsWith(want)) || null
  if (!b) return null
  if (b.originalDropped || !Array.isArray(b.original) || !b.original.length) {
    return { ...b, original: b.original || [], originalDropped: true }
  }
  return b
}

/** 状态：压了几次、省了多少、最近一次是什么时候。 */
export function status(projectId) {
  const list = blocks(projectId)
  const saved = list.reduce((n, b) => n + Math.max(0, (b.chars || 0) - (b.summary || '').length), 0)
  // 降级块（原文已超出保留上限）的数量 —— 要让人知道「有东西展不回来了」
  const dropped = list.filter((b) => b.originalDropped).length
  return {
    count: list.length,
    savedChars: saved,
    lastAt: list.length ? list[list.length - 1].at : 0,
    droppedOriginals: dropped,
    items: list.map((b) => ({
      id: b.id,
      at: b.at,
      items: b.items,
      lane: b.lane || '',
      by: b.by,
      chars: b.chars,
      summary: cut(b.summary, 120),
      originalDropped: Boolean(b.originalDropped),
    })),
  }
}

/** 在压缩块里搜（原文也在里面，所以能搜到被压掉的内容）。 */
export function search(projectId, query, { limit = 10 } = {}) {
  const q = plain(query).toLowerCase()
  if (!q) return []
  const terms = q.split(/\s+/).filter(Boolean)
  const out = []
  for (const b of blocks(projectId)) {
    const hay = `${b.summary}\n${(b.original || []).map((m) => `${m.text || ''} ${m.feed || ''}`).join('\n')}`.toLowerCase()
    let score = 0
    for (const t of terms) {
      if (hay.includes(t)) score += t.length >= 2 ? 3 : 1
    }
    if (score > 0) out.push({ id: b.id, at: b.at, items: b.items, score, summary: cut(b.summary, 200) })
  }
  return out.sort((a, b) => b.score - a.score).slice(0, limit)
}

/** 清空（设置页「清掉压缩记录」用；不影响 project.json 里的 history）。 */
export function clear(projectId) {
  try {
    fs.rmSync(fileOf(projectId), { force: true })
    return true
  } catch {
    return false
  }
}
