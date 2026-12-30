/**
 * 本章依据（2026-12-24）：把蓝图里「本章出场角色 / 本章设定」两格，解析成真的
 * 角色卡与设定条目，拼成一段喂给模型的文本。
 *
 * 为什么要有：
 *   以前写正文时软件不会自动按章纲去读角色卡和设定 —— 全靠模型自己想起来调
 *   read_character / read_doc_entry。它一偷懒，写出来的人说话就不像那个人、
 *   地名规矩也前后对不上。蓝图这两格就是给「这一章要谁、要哪几条设定」一个落点：
 *   人点「选择」从卡里挑，Agent 也能自己写；写正文 / 读蓝图时按这两格把卡真的带上。
 *
 * 两格是纯文本（一行一条），行的形状：
 *   CH01｜沈月      —— id｜名字（界面点「选择」时写的就是这个）
 *   沈月            —— 只写名字也能认（按名字精确匹配）
 *   沈月（CH01）    —— 名字（id）也认
 * 认不出来的行不丢：进 missing，文本里明说「书里还没有这本卡」，模型就知道
 * 别按不存在的设定硬编，或者先把它建出来。
 *
 * 纯函数 + 只读盘：不改任何文件。
 */
import { readProject } from './store.js'
import * as blueprint from './blueprint.js'
import * as novelDoc from './novel-doc.js'
import * as threads from './threads.js'
import * as manuscript from './manuscript.js'
import * as library from './library.js'
import * as embeddings from './embeddings.js'
import * as relationGraph from './relation-graph.js'
import { retrievalCfg } from './retrieval-config.js'

/** 一张角色卡最多写进依据多少字；一条设定多少字。总计再拦一道（见 TOTAL_MAX）。 */
const CHAR_MAX = 700
const SETTING_MAX = 400
const TOTAL_MAX = 5000

const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/** 角色卡里写作要用的那几栏（顺序就是依据文本里的顺序）。 */
const CHAR_FIELDS = [
  ['identity', '身份'],
  ['personality', '性格'],
  ['speakingStyle', '说话方式'],
  ['relations', '关系'],
  ['quotes', '台词'],
]

/** 设定分组 → 中文名（跟 core/novel-doc.js 的 SETTING_GROUPS 对齐；读不到就退回 key）。 */
function groupName(key) {
  try {
    const g = novelDoc.SETTING_GROUPS.find((x) => x.key === key)
    if (g?.name) return g.name
  } catch { /* 拿不到就用 key */ }
  return String(key || '设定')
}

/**
 * 把一格文本拆成引用条目。返回 `[{ raw, id, name }]`。
 * 一行一条；行首的 `- * · • 1. 、` 会被清掉；空行忽略。
 */
export function parseRefLines(text) {
  const out = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const raw = line.replace(/^[\s\-*·•\d.、]+/, '').trim()
    if (!raw) continue
    // id｜名字（全角或半角竖线都认）
    let m = raw.match(/^([A-Za-z0-9_-]{2,40})\s*[｜|]\s*(.+)$/)
    if (m) { out.push({ raw, id: m[1], name: m[2].trim() }); continue }
    // 名字（id） / 名字(id)
    m = raw.match(/^(.+?)\s*[（(]\s*([A-Za-z0-9_-]{2,40})\s*[)）]$/)
    if (m) { out.push({ raw, id: m[2], name: m[1].trim() }); continue }
    out.push({ raw, id: '', name: raw })
  }
  return out
}

/** 把一格的引用 → 文本行（界面点「选择」后写回输入框用）。 */
export function formatRefLines(items) {
  return (Array.isArray(items) ? items : [])
    .map((x) => {
      const id = String(x?.id ?? '').trim()
      const name = String(x?.name ?? x?.title ?? '').trim()
      if (!name && !id) return ''
      return id ? `${id}｜${name || id}` : name
    })
    .filter(Boolean)
    .join('\n')
}

const norm = (s) => String(s ?? '').replace(/\s+/g, '').toLowerCase()

function matchCharacter(chars, ref) {
  const list = Array.isArray(chars) ? chars : []
  const wantId = norm(ref.id)
  const wantName = norm(ref.name)
  if (wantId) {
    const byId = list.find((c) => norm(c?.id) === wantId)
    if (byId) return byId
  }
  if (!wantName) return null
  return (
    list.find((c) => norm(c?.name) === wantName) ||
    list.find((c) => Array.isArray(c?.aliases) && c.aliases.some((a) => norm(a) === wantName)) ||
    null
  )
}

function matchSetting(entries, ref) {
  const list = Array.isArray(entries) ? entries : []
  const wantId = norm(ref.id)
  const wantName = norm(ref.name)
  if (wantId) {
    const byId = list.find((e) => norm(e?.id) === wantId)
    if (byId) return byId
  }
  if (!wantName) return null
  return list.find((e) => norm(e?.title) === wantName) || null
}

function characterLine(c) {
  const head = [c?.name || c?.id || '（无名）']
  const tag = [c?.role, c?.formLabel].map((x) => String(x || '').trim()).filter(Boolean)
  if (tag.length) head.push(`（${tag.join(' · ')}）`)
  const bits = []
  for (const [key, label] of CHAR_FIELDS) {
    const v = Array.isArray(c?.[key])
      ? c[key].map((r) => (typeof r === 'string' ? r : r?.name || r?.text || '')).filter(Boolean).join('；')
      : c?.[key]
    const t = clip(v, 220)
    if (t) bits.push(`${label}：${t}`)
  }
  const body = bits.length ? ` — ${bits.join('；')}` : ' — （卡上还没写内容）'
  return `- ${head.join('')}${body}`
}

function settingLine(e) {
  const title = String(e?.title || e?.id || '（无题）').trim()
  const body = clip(e?.body, SETTING_MAX)
  return `- [${groupName(e?.group)}] ${title}${body ? `：${body}` : ''}`
}

/**
 * 构造本章依据。
 *
 * @param {string} projectId
 * @param {string} chapterId  章节 id（只作标注用；不传也行）
 * @param {object} bp         这一章的蓝图（normalize 过的或原始都行）
 * @returns {{ characters: object[], settings: object[], missing: string[], text: string }}
 *   characters / settings 是命中的整张卡 / 整条设定（带 group 字段）；
 *   missing 是没认出来的原始行；text 是喂模型的文本（没挂任何东西 = 空串）。
 */
export function chapterBrief(projectId, chapterId = '', bp = null) {
  const b = bp && typeof bp === 'object' ? bp : {}
  const castRefs = parseRefLines(b.castRefs)
  const setRefs = parseRefLines(b.settingRefs)
  const out = { characters: [], settings: [], missing: [], relations: [], text: '' }
  if (!castRefs.length && !setRefs.length) return out

  let proj = null
  try { proj = readProject(projectId) } catch { proj = null }
  const chars = Array.isArray(proj?.characters) ? proj.characters : []
  const seenC = new Set()
  for (const ref of castRefs) {
    const c = matchCharacter(chars, ref)
    if (!c) { out.missing.push(ref.raw); continue }
    const k = String(c.id || c.name)
    if (seenC.has(k)) continue
    seenC.add(k)
    out.characters.push(c)
  }

  let entries = []
  if (setRefs.length) {
    let doc = null
    try { doc = novelDoc.readDoc(projectId) } catch { doc = null }
    const groups = doc?.settings && typeof doc.settings === 'object' ? doc.settings : {}
    for (const [g, list] of Object.entries(groups)) {
      for (const e of Array.isArray(list) ? list : []) entries.push({ ...e, group: g })
    }
    const seenS = new Set()
    for (const ref of setRefs) {
      const e = matchSetting(entries, ref)
      if (!e) { out.missing.push(ref.raw); continue }
      const k = String(e.id || e.title)
      if (seenS.has(k)) continue
      seenS.add(k)
      out.settings.push(e)
    }
  }

  const lines = []
  if (out.characters.length) {
    lines.push('角色卡（本章出场；说话、性格、关系照这个来）：')
    for (const c of out.characters) lines.push(clip(characterLine(c), CHAR_MAX))
    // 2026-12-25：把「角色关系网」里与本章出场角色有关的关系一并带上（称呼/面对对方的习惯/亲密与信任/
    // 信息差/雷区…）—— 书越写越长，光靠角色卡上的「关系」一行字，模型记不住谁怎么叫谁、谁瞒着谁。
    const rel = relationGraph.networkForCast(projectId, out.characters)
    if (rel.text) {
      lines.push(rel.text)
      out.relations = rel.items
    }
  }
  if (out.settings.length) {
    lines.push('设定（本章要用到的；规矩与来历照这个来）：')
    for (const e of out.settings) lines.push(clip(settingLine(e), SETTING_MAX))
  }
  if (out.missing.length) {
    if (!out.characters.length && castRefs.length) lines.push('角色卡：这一章挂的角色，书里没有一本角色卡对得上。')
    if (!out.settings.length && setRefs.length) lines.push('设定：这一章挂的设定，书里没有一条设定对得上。')
    lines.push(`对不上、书里还没建的（别按不存在的设定硬编，要么先建卡，要么按已写的来）：${out.missing.join('、')}`)
  }
  if (!lines.length) return out
  const head = `【本章依据${chapterId ? `（${chapterId}）` : ''}】蓝图里挂的角色卡与设定，写这一章按这个来：`
  let text = [head, ...lines].join('\n')
  if (text.length > TOTAL_MAX) text = `${text.slice(0, TOTAL_MAX)}…（依据过长，已截断；完整内容用 read_character / read_doc_entry 看）`
  out.text = text
  return out
}

/** 按章节 id 从蓝图里取出两格，再装配依据（工具里最常用的那一条）。 */
export function briefForChapter(projectId, chapterId) {
  let bp = null
  try {
    const all = blueprint.readBlueprints(projectId)
    bp = all.byId[String(chapterId)] || null
  } catch { bp = null }
  return chapterBrief(projectId, chapterId, bp || {})
}

// ─────────────────────────────────────────────────────────────────────────
// 完整本章依据（2026-12-24 晚，用户拍板 1+2+3 全做）
//
// chapterBrief() 只管「挂的角色卡 + 设定条目」（原行为保留，给界面与老调用用）；
// fullBrief() 在其上再并两块：线索板相关未收线（带「怎么收」备注）+ 资料库自动检索片段。
// read_blueprint、chapter_brief、前置门提示共用这一份 —— 模型就算只调 read_blueprint
// 也拿到全量依据，不会绕过线索备注与资料库片段。
// ─────────────────────────────────────────────────────────────────────────

const THREAD_NOTE_MAX = 220
const THREAD_MAX = 12
const THREAD_OPEN_MAX = 4
const THREAD_BLOCK_MAX = 1800
const LIB_ANCHOR_MAX = 5
const LIB_HIT_MAX = 4
const LIB_SNIPPET_MAX = 360
const LIB_BLOCK_MAX = 1700
const FULL_TEXT_MAX = 12000

/** 本章的章序（第几章，1 起）：按章节列表里的位置算，与线索板的「序数」口径一致。 */
export function chapterOrdinalOf(projectId, chapterId, p) {
  const chs = Array.isArray(p?.chapters) ? p.chapters : []
  const at = chs.findIndex((c) => String(c.id) === String(chapterId || ''))
  if (at >= 0) return at + 1
  try {
    const n = chs.findIndex((c) => !manuscript.hasChapterText(projectId, c.id, p))
    if (n >= 0) return n + 1
  } catch { /* 读不到正文状态就按章节数 */ }
  return chs.length || 1
}

const normText = (s) => String(s ?? '').replace(/\s+/g, '')

function nameMatch(a, b) {
  const x = normText(a)
  const y = normText(b)
  if (x.length < 2 || y.length < 2) return false
  return x === y || x.includes(y) || y.includes(x)
}

/**
 * 线索块：只给「跟这一章收线有关的」线，且把「怎么收（note）」带上。
 *   必给：逾期、本章到期、休眠（标出休眠，不能逾期三章就当它没了）；
 *   加给：蓝图「要回收的伏笔」里点名的线（哪怕回收章在后面，这章要提前收/推进）；
 *   限给：没填回收章的「未定」线最多 4 条，排最后；
 *   不给：没被蓝图点名、到期章还在后面的线；已收的线。
 */
function buildThreadBlock(projectId, chapterId, bp, p) {
  const cur = chapterOrdinalOf(projectId, chapterId, p) || 1
  let all = []
  try { all = threads.threadsView(projectId, cur).items || [] } catch { all = [] }
  const bpNames = blueprint.blueprintThreadNames(bp)
  const openPool = []
  const pickedPool = []
  const stateRank = { overdue: 0, due: 1, sleeping: 2, later: 3, open: 4 }

  for (const t of all) {
    if (!t || t.state === 'closed') continue
    const st = t.state
    if (st === 'open') { openPool.push(t); continue }
    if (st === 'later') {
      if (bpNames.some((n) => nameMatch(n, t.name))) pickedPool.push({ ...t, byBp: true })
      continue
    }
    if (st === 'overdue' || st === 'due' || st === 'sleeping') pickedPool.push(t)
  }
  pickedPool.sort((a, b) => (stateRank[a.state] ?? 9) - (stateRank[b.state] ?? 9) || (a.due || 99999) - (b.due || 99999))
  openPool.sort((a, b) => (a.planted || 99999) - (b.planted || 99999))

  const formatRow = (t) =>
    `${t.name || t.id}｜${t.stateLabel || t.state}${t.due ? `（第 ${t.due} 章该收）` : '（未定回收章）'}${t.note ? `｜怎么收：${clip(t.note, THREAD_NOTE_MAX)}` : ''}`

  const chosen = pickedPool.slice(0, THREAD_MAX)
  for (const t of openPool.slice(0, THREAD_OPEN_MAX)) {
    if (chosen.length >= THREAD_MAX) break
    chosen.push(t)
  }
  const rows = chosen.map(formatRow)
  const openCount = all.filter((t) => t.state !== 'closed').length
  const omitted = Math.max(0, openCount - chosen.length)
  const bodyLines = []
  if (rows.length) {
    bodyLines.push(`线索（线索板上跟这一章有关的未收线，共 ${openCount} 条未收，这里列 ${rows.length} 条；「怎么收」照备注来）：`)
    for (const r of rows) bodyLines.push(`- ${r}`)
  }
  const untracked = bpNames.filter((n) => !all.some((t) => nameMatch(n, t.name)))
  if (untracked.length) {
    bodyLines.push(`蓝图里点名要收、但线索板里还没建线索卡的伏笔（写的时候留意收，建卡可用 plant_thread）：${untracked.join('、')}`)
  }
  if (omitted > 0) bodyLines.push(`（另有 ${omitted} 条未收线未展开，全书清单用 list_threads 查）`)
  let text = bodyLines.join('\n')
  if (text.length > THREAD_BLOCK_MAX) text = `${text.slice(0, THREAD_BLOCK_MAX)}…（线索过多已截断，全书用 list_threads 查）`
  return { rows, text, untracked, cur }
}

/**
 * 抽检索锚点：只用「这本书的专有名词」——挂的角色名、设定条目名、蓝图伏笔名、
 * 以及章纲/蓝图正文里出现的角色名与设定标题。绝不拿整句白话去切两字词乱搜。
 */
function pickAnchors(projectId, bp, outlineText, p) {
  const textForScan = [
    String(outlineText || ''),
    bp.purpose, bp.keyEvents, bp.role, bp.characters, bp.relationships, bp.hook, bp.state, bp.threads,
  ].map((x) => String(x || '')).join('\n')

  const poolA = parseRefLines(bp.castRefs).map((r) => r.name)
  const poolSet = parseRefLines(bp.settingRefs).map((r) => r.name)
  const poolB = blueprint.blueprintThreadNames(bp)
  const entityPool = []
  for (const c of Array.isArray(p?.characters) ? p.characters : []) {
    for (const n of [c?.name, ...(Array.isArray(c?.aliases) ? c.aliases : [])]) {
      if (n) entityPool.push(String(n).trim())
    }
  }
  try {
    const doc = novelDoc.readDoc(projectId)
    for (const list of Object.values(doc?.settings || {})) {
      for (const e of Array.isArray(list) ? list : []) if (e?.title) entityPool.push(String(e.title).trim())
    }
  } catch { /* 读不到设定就只靠前三个池 */ }

  const okTerm = (w) => {
    const t = String(w || '').trim()
    return t.length >= 2 && t.length <= 12 && !/^\d+$/.test(t)
  }
  const inText = entityPool
    .filter((w) => okTerm(w) && textForScan.includes(w))
    .map((w) => ({ w, n: textForScan.split(w).length - 1 }))
  inText.sort((a, b) => b.n - a.n)
  const poolD = inText.map((x) => x.w)

  const out = []
  const seen = new Set()
  for (const w of [...poolA, ...poolSet, ...poolD, ...poolB]) {
    const t = String(w || '').trim()
    if (!okTerm(t)) continue
    const k = normText(t).toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    out.push(t)
    if (out.length >= LIB_ANCHOR_MAX) break
  }
  return out
}

/** 从资料库自动挑本章用得上的片段（关键词逐锚点 + 检索模型批量一次请求，两路 RRF 融合）。 */
async function buildLibraryBlock(projectId, bp, outlineText, p) {
  let docs = []
  try { docs = library.listDocs(projectId).docs || [] } catch { docs = [] }
  if (!docs.length) return { items: [], text: '', note: '资料库还是空的', source: 'keyword', anchors: [] }

  const anchors = pickAnchors(projectId, bp, outlineText, p)
  if (!anchors.length) {
    return {
      items: [],
      text: `资料库参考（库里共 ${docs.length} 篇材料）：本章蓝图/章纲里没抽出人名、地名、伏笔这类专属词，没自动塞片段；要写细节可用 search_library 指定词查。`,
      note: '未抽出本章专属检索词，未自动检索',
      source: 'keyword',
      anchors,
    }
  }

  // 第一路：关键词按每个锚点单独搜（本地 BM25、毫秒级、永远读最新原文），累加 RRF 名次分
  const merged = new Map()
  const put = (key, row, rank, fromSem) => {
    let cur = merged.get(key)
    if (!cur) {
      cur = { docId: row.docId, title: row.title || row.docId, where: row.where || '', snippet: String(row.snippet || '').trim(), score: 0 }
      merged.set(key, cur)
    }
    cur.score += 1 / (30 + rank + 1)
    if (!cur.snippet && row.snippet) cur.snippet = String(row.snippet || '').trim()
    if (fromSem) cur.sem = true
    else cur.kw = true
  }
  for (const w of anchors) {
    let hits = []
    try { hits = library.search(projectId, w, 4) || [] } catch { hits = [] }
    hits.forEach((h, i) => {
      const docId = String(h.docId || h.id || '')
      if (!docId) return
      put(`${docId}|${h.where || ''}`, { docId, title: h.title, where: h.where, snippet: h.snippet }, i, false)
    })
  }

  // 第二路：配了检索模型（如 bge-m3）且本书向量索引就绪 → 把锚点批量一次算向量做语义检索
  let semOk = false
  let semErr = ''
  let source = 'keyword'
  let note = ''
  try {
    const cfg = retrievalCfg()
    const space = embeddings.checkSpace(projectId, cfg)
    const st = embeddings.status(projectId)
    const canSem = Boolean(space.ok && st.built && embeddings.resolveKey(cfg))
    if (canSem) {
      // 索引若落后于资料篇数（比如刚加了一两篇还没轮到防抖同步），踢一脚后台补齐，本次不阻塞等它
      if (st.docs !== docs.length) {
        try { void embeddings.scheduleIndexSync(projectId, cfg, { debounceMs: 500 }).catch(() => {}) } catch { /* 忽略 */ }
      }
      let timer = null
      try {
        const batch = await Promise.race([
          embeddings.searchBatch(projectId, anchors, cfg, 3, { timeoutMs: 4500 }),
          new Promise((_, rej) => {
            timer = setTimeout(() => rej(new Error('检索模型 5 秒没回（超时）')), 5000)
            timer?.unref?.()
          }),
        ])
        for (const h of Array.isArray(batch) ? batch : []) {
          const docId = String(h.docId || h.id || '')
          if (!docId) continue
          put(`${docId}|${h.where || ''}`, { docId, title: h.title, where: h.where, snippet: h.snippet }, Number(h.rank) || 0, true)
        }
        semOk = true
        source = 'hybrid'
      } catch (e) {
        semErr = String(e?.message || e).slice(0, 80)
      } finally {
        if (timer) clearTimeout(timer)
      }
    } else {
      semErr = !space.ok
        ? (space.code === 'SPACE_UNPROVEN' ? '本书还没建向量索引' : '索引与当前检索模型配置不一致')
        : !st.built ? '向量索引为空' : '检索模型没配 Key'
    }
  } catch (e) {
    semErr = String(e?.message || e).slice(0, 80)
  }

  const label = semOk ? '检索模型 + 关键词混合检索' : '关键词检索'
  if (semOk) note = `用了检索模型 + 关键词混合检索（锚点：${anchors.join('、')}）`
  else note = `只用了关键词检索（${semErr || '检索模型未启用'}）；锚点：${anchors.join('、')}`

  const sorted = [...merged.values()].sort((a, b) => b.score - a.score)
  const picked = []
  const seenDoc = new Set()
  for (const c of sorted) {
    if (seenDoc.has(c.docId) || !c.snippet) continue
    seenDoc.add(c.docId)
    picked.push({ docId: c.docId, title: c.title, where: c.where, snippet: clip(c.snippet, LIB_SNIPPET_MAX) })
    if (picked.length >= LIB_HIT_MAX) break
  }

  let text = ''
  if (picked.length) {
    const lines = [
      `资料库参考（按本章「${anchors.join(' / ')}」${semOk ? '用检索模型+关键词' : '用关键词'}搜到的 ${picked.length} 段外部材料，只作细节参考）：`,
      ...picked.map((h) => `- 《${h.title}》（id：${h.docId}${h.where ? `，${h.where}` : ''}）：${h.snippet}`),
    ]
    text = lines.join('\n')
  } else {
    text = `资料库参考（库里共 ${docs.length} 篇材料）：按本章「${anchors.join(' / ')}」用${semOk ? '检索模型+关键词' : '关键词'}没搜到直接对得上的段落；要写细节可用 search_library 换关键词再查。`
  }
  if (text.length > LIB_BLOCK_MAX) text = `${text.slice(0, LIB_BLOCK_MAX)}…（资料片段已截断）`
  return { items: picked, text, note, source, anchors }
}

/**
 * 完整本章依据（异步：含资料库检索）。
 * @returns {{ characters: object[], settings: object[], missing: string[], text: string,
 *   threads: string[], threadUntracked: string[], library: object[], libraryNote: string, librarySource: string }}
 */
export async function fullBrief(projectId, chapterId = '', bp = null, { outline = '' } = {}) {
  const b = bp && typeof bp === 'object' ? bp : {}
  const base = chapterBrief(projectId, chapterId, b)
  let p = null
  try { p = readProject(projectId) } catch { p = null }

  const tb = buildThreadBlock(projectId, chapterId, b, p)
  const lb = await buildLibraryBlock(projectId, b, outline, p)

  const parts = []
  if (base.text) {
    // 去掉 chapterBrief 自带的首行「【本章依据…】」小标题，统一用下面的总头，避免两层头叠着
    parts.push(base.text.split('\n').slice(1).join('\n'))
  }
  if (tb.text) parts.push(tb.text)
  if (lb.text) parts.push(lb.text)

  const head = `【本章依据${chapterId ? `（${chapterId}）` : ''}】角色卡、设定与线索是这一章要照办的硬事实；资料库参考只作细节参照：`
  let text = parts.length
    ? [
      head,
      ...parts,
      '说明：人物说话、性格、世界规矩照角色卡与设定条目；要收的伏笔照上面线索的「怎么收」写，收完的线用 patch_thread 标 done。资料库参考是外部材料不是设定，引用时照原文说法、别编出处，跟设定冲突时以设定为准；片段不够看全文用 read_library_doc 按 id 读。',
    ].join('\n\n')
    : `${head}\n这一章没挂角色卡与设定，线索板没有相关未收线，资料库也没放材料。`
  if (text.length > FULL_TEXT_MAX) text = `${text.slice(0, FULL_TEXT_MAX)}…（依据总长截断）`

  return {
    characters: base.characters,
    settings: base.settings,
    missing: base.missing,
    relations: base.relations,
    text,
    threads: tb.rows,
    threadUntracked: tb.untracked,
    library: lb.items,
    libraryNote: lb.note,
    librarySource: lb.source,
  }
}
