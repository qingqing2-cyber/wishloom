/**
 * 角色关系网（2026-12-25）
 *
 * 为什么要有：书越写越长，角色之间「谁怎么叫谁、谁怕谁、谁欠谁、谁不知道谁的底」
 * 全靠模型从几万字正文里回忆，写着写着就糊了（称呼乱、态度前后不一、角色开上帝视角）。
 * 把关系从正文里拎出来存成一张有向图：A → B 的称呼 / 面对 B 时的习惯 / 亲密与信任 /
 * 相处与主导 / 渊源与共同经历 / 信息差与隐瞒 / 雷区与潜在矛盾 / 定格章节 ——
 * 读一个角色（read_character / chapter_brief）就把跟他有关的关系一并带上。
 *
 * 存在 project.json 的 `relationGraph` 字段：
 *   { version: 1, positions: { [角色id]: { x, y } }, edges: [{ id, from, to, ...字段 }], updatedAt }
 * 方向（from → to）有意义：称呼、习惯、信息差都属于起点角色 A，不是终点 B 的。
 * 坐标只是画布上的摆放，不参与语义。
 */
import { readProject, writeProject } from './store.js'
import { isCoreRelation, closenessTier, splitCoreRelations } from './relation-closeness.js'

export { isCoreRelation, closenessTier, splitCoreRelations }

export const RELATION_KINDS = Object.freeze([
  '恋人', '亲友', '师徒', '主仆', '盟友', '对手', '仇敌', '同门', '上下级', '利益交换', '暧昧', '单恋', '陌生',
])
export const CLOSENESS_LEVELS = Object.freeze(['疏远', '一般', '熟悉', '亲近', '亲密', '生死之交'])

/** 一条关系的全部字段（顺序就是界面表单 / 文本里的顺序）。max = 存进去的最大字数。 */
export const RELATION_FIELDS = Object.freeze([
  { key: 'kind', label: '关系类型', max: 40, hint: '如：恋人、师徒、主仆、仇敌、盟友、单恋…' },
  { key: 'closeness', label: '亲疏远近', max: 40, hint: '如：疏远、一般、熟悉、亲近、亲密、生死之交' },
  { key: 'callName', label: '称呼', max: 120, hint: 'A 平时怎么称呼 B（当面、背地都行），如「晚晚」「沈大人」「喂」' },
  { key: 'habit', label: '面对对方时的习惯', max: 400, hint: 'A 面对 B 时的语气、小动作、下意识反应' },
  { key: 'intimacy', label: '亲密与信任', max: 400, hint: '两人之间的亲密关系程度、信任底线、能不能托付秘密' },
  { key: 'dynamic', label: '相处与主导', max: 300, hint: '谁主导谁迁就、权力地位差、吵架谁先低头' },
  { key: 'history', label: '渊源与共同经历', max: 500, hint: '怎么认识的、一起扛过什么事、关键旧账/恩情' },
  { key: 'secret', label: '信息差与隐瞒', max: 400, hint: 'A 知道 B 什么秘密、或 A 瞒着 B 什么（防角色全知视角）' },
  { key: 'tension', label: '雷区与潜在矛盾', max: 400, hint: '什么话题不能提、什么情况下会翻脸' },
  { key: 'chapter', label: '关系定格章节', max: 40, hint: '如 C115：这份关系状态定格在哪一章' },
])

export const FIELD_KEYS = Object.freeze(RELATION_FIELDS.map((f) => f.key))
const FIELD_MAX = Object.fromEntries(RELATION_FIELDS.map((f) => [f.key, f.max]))

/** 文本里字段的短标签（kind / closeness 放括号里，其余放「：」后面）。 */
export const FIELD_LABEL = Object.freeze({
  kind: '类型', closeness: '亲疏', callName: '称呼', habit: '面对对方时的习惯',
  intimacy: '亲密与信任', dynamic: '相处与主导', history: '渊源与共同经历',
  secret: '信息差与隐瞒', tension: '雷区与潜在矛盾', chapter: '定格章节',
})

const isObj = (x) => Boolean(x) && typeof x === 'object' && !Array.isArray(x)
const clean = (v) => String(v ?? '').replace(/\r\n/g, '\n').trim()
const clipText = (v, n) => {
  const t = clean(v).replace(/\s+/g, ' ')
  return t.length > n ? `${t.slice(0, n)}…` : t
}
const clipField = (key, v) => {
  const t = clean(v)
  const max = FIELD_MAX[key] || 200
  return t.length > max ? t.slice(0, max) : t
}

let idSeq = 0
function newEdgeId() {
  idSeq += 1
  return `rel-${Date.now().toString(36)}-${idSeq.toString(36)}${Math.random().toString(36).slice(2, 5)}`
}

export function emptyRelationGraph() {
  return { version: 1, positions: {}, edges: [], updatedAt: 0 }
}

/** 把任意来源的关系图归一成可存可读的形状：丢掉幽灵端点 / 自连 / 坏坐标，字段按上限截断。 */
export function normalizeRelationGraph(raw) {
  const src = isObj(raw) ? raw : {}
  const positions = {}
  if (isObj(src.positions)) {
    for (const [id, pos] of Object.entries(src.positions)) {
      if (!id || !isObj(pos)) continue
      const x = Number(pos.x)
      const y = Number(pos.y)
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue
      positions[String(id)] = { x: Math.round(x), y: Math.round(y) }
    }
  }
  const edges = []
  const seenId = new Set()
  const seenPair = new Map() // pair → edge id
  const list = Array.isArray(src.edges) ? src.edges : []
  for (const rawEdge of list) {
    if (!isObj(rawEdge)) continue
    const from = String(rawEdge.from ?? '').trim()
    const to = String(rawEdge.to ?? '').trim()
    if (!from || !to || from === to) continue
    let id = String(rawEdge.id ?? '').trim()
    if (!id || seenId.has(id)) id = newEdgeId()
    seenId.add(id)
    const edge = { id, from, to }
    for (const k of FIELD_KEYS) edge[k] = clipField(k, rawEdge[k])
    edge.updatedAt = Number(rawEdge.updatedAt) || Date.now()
    const pair = `${from}→${to}`
    if (seenPair.has(pair)) {
      const at = edges.findIndex((e) => e.id === seenPair.get(pair))
      if (at >= 0) edges.splice(at, 1)
    }
    seenPair.set(pair, id)
    edges.push(edge)
  }
  return { version: 1, positions, edges, updatedAt: Number(src.updatedAt) || 0 }
}

/** 读整张关系网（读不到 / 没存过 → 干净空图）。 */
export function readRelationGraph(projectId) {
  try {
    const p = readProject(projectId)
    return normalizeRelationGraph(p?.relationGraph)
  } catch {
    return emptyRelationGraph()
  }
}

/**
 * 存整张关系网（界面画布保存走这里）。只留还存在的角色：
 * 删掉的角色不再占坐标，挂在他身上的关系一并清掉。
 */
export function saveRelationGraph(projectId, graph) {
  const p = readProject(projectId)
  const chars = Array.isArray(p.characters) ? p.characters : []
  const ids = new Set(chars.map((c) => String(c.id)))
  const g = normalizeRelationGraph(graph)
  for (const id of Object.keys(g.positions)) if (!ids.has(id)) delete g.positions[id]
  g.edges = g.edges.filter((e) => ids.has(e.from) && ids.has(e.to))
  g.updatedAt = Date.now()
  p.relationGraph = g
  writeProject(projectId, p)
  return g
}

/** 角色名 / id / 别名 → 角色对象（精确优先；名字包含只在唯一命中时才认）。 */
export function matchRelationCharacter(project, key) {
  const chars = Array.isArray(project?.characters) ? project.characters : []
  const want = String(key ?? '').trim()
  if (!want) return null
  const low = want.toLowerCase()
  const eq = (s) => String(s ?? '').trim().toLowerCase() === low
  const exact =
    chars.find((c) => eq(c.id)) ||
    chars.find((c) => eq(c.name)) ||
    chars.find((c) => Array.isArray(c.aliases) && c.aliases.some((a) => eq(a)))
  if (exact) return exact
  const hits = chars.filter((c) => String(c.name || '').includes(want) || String(c.id || '').toLowerCase() === low)
  return hits.length === 1 ? hits[0] : null
}

/* ────────────────────────────── save_relation 入参归一 ────────────────────────────── */

const FIELD_ALIASES = {
  from: ['from', 'source', 'src', 'a', 'fromId', 'fromName', 'fromChar', 'fromCharacter', 'sourceId', '角色a', '起点', '起点角色'],
  to: ['to', 'target', 'dst', 'b', 'toId', 'toName', 'toChar', 'toCharacter', 'targetId', '角色b', '终点', '终点角色'],
  kind: ['kind', 'type', 'relation', 'relationType', 'label', '类型', '关系', '关系类型'],
  closeness: ['closeness', 'distance', '亲疏', '亲疏远近', '亲近度'],
  callName: ['callname', 'address', 'call', 'howcall', '称呼', '叫法', '怎么称呼'],
  habit: ['habit', 'habits', 'behavior', '习惯', '面对对方时的习惯', '面对某某某时的习惯'],
  intimacy: ['intimacy', 'trust', '亲密', '亲密关系', '亲密与信任', '两人之间的亲密关系'],
  dynamic: ['dynamic', 'power', '相处', '相处模式', '相处与主导', '主导'],
  history: ['history', 'past', 'origin', 'background', '渊源', '渊源与共同经历', '共同经历'],
  secret: ['secret', 'secrets', 'hidden', '信息差', '隐瞒', '信息差与隐瞒', '秘密'],
  tension: ['tension', 'conflict', 'risk', '雷区', '矛盾', '雷区与潜在矛盾'],
  chapter: ['chapter', 'asof', 'asofchapter', 'sincechapter', '定格章节', '定格'],
  remove: ['remove', 'delete', 'del', '删除'],
  bidirectional: ['bidirectional', 'both', 'mutual', 'mirror', '双向', '同时建立反向关系'],
  reverse: ['reverse', 'reversepatch', 'back', '反向'],
  reverseCallName: ['reversecallname', 'backcallname', '反向称呼'],
}
const ALIAS_LOOKUP = new Map()
for (const [key, list] of Object.entries(FIELD_ALIASES)) for (const a of list) ALIAS_LOOKUP.set(a.toLowerCase(), key)

function pick(spec, key) {
  if (!isObj(spec)) return undefined
  if (Object.prototype.hasOwnProperty.call(spec, key)) {
    const v = spec[key]
    if (v !== undefined && v !== null && v !== '') return v
  }
  for (const [rawKey, val] of Object.entries(spec)) {
    if (ALIAS_LOOKUP.get(String(rawKey).toLowerCase()) !== key) continue
    if (val !== undefined && val !== null && val !== '') return val
  }
  return undefined
}
function boolOf(v) {
  if (v === true || v === 1) return true
  const s = String(v ?? '').trim().toLowerCase()
  return s === 'true' || s === '1' || s === 'yes' || s === '是'
}
function collectFields(spec) {
  const out = {}
  for (const k of FIELD_KEYS) {
    const v = pick(spec, k)
    if (v === undefined) continue
    if (typeof v !== 'string' && typeof v !== 'number') continue
    const t = clipField(k, v)
    if (t) out[k] = t
  }
  return out
}

/**
 * 批量建 / 改 / 删关系（Agent 的 save_relation 走这里）。
 *   - 同一对 (from→to) 已存在就合并：只覆盖这次给了的字段，没给的保持原样；
 *   - 方向有意义：from 对 to 的称呼 / 习惯 / 信息差；
 *   - bidirectional / reverseCallName / reverse 对象 → 同时维护反向 (to→from)；
 *   - remove:true → 删掉 from→to（bidirectional 时连反向一起删）。
 * 返回 { created, updated, removed, errors, touched }，不抛错（坏条目进 errors）。
 */
export function upsertRelations(projectId, input) {
  const p = readProject(projectId)
  const graph = normalizeRelationGraph(p.relationGraph)
  const specs = Array.isArray(input?.relations) ? input.relations : [input]
  const res = { created: 0, updated: 0, removed: 0, errors: [], touched: [] }

  const upsertOne = (fromChar, toChar, fields) => {
    const at = graph.edges.findIndex((e) => e.from === fromChar.id && e.to === toChar.id)
    if (at >= 0) {
      const cur = graph.edges[at]
      const next = { ...cur }
      for (const k of FIELD_KEYS) if (fields[k] !== undefined) next[k] = fields[k]
      next.updatedAt = Date.now()
      graph.edges[at] = next
      res.updated += 1
      res.touched.push(next.id)
      return next
    }
    const edge = { id: newEdgeId(), from: fromChar.id, to: toChar.id }
    for (const k of FIELD_KEYS) edge[k] = fields[k] !== undefined ? fields[k] : ''
    edge.updatedAt = Date.now()
    graph.edges.push(edge)
    res.created += 1
    res.touched.push(edge.id)
    return edge
  }

  for (const spec of specs) {
    if (!isObj(spec)) continue
    const fromKey = pick(spec, 'from')
    const toKey = pick(spec, 'to')
    const fromChar = matchRelationCharacter(p, fromKey)
    const toChar = matchRelationCharacter(p, toKey)
    if (!fromChar || !toChar) {
      res.errors.push({
        from: String(fromKey ?? ''),
        to: String(toKey ?? ''),
        message: `没找到角色：${!fromChar ? String(fromKey ?? '（没给 from）') : String(toKey ?? '（没给 to）')}`,
      })
      continue
    }
    if (fromChar.id === toChar.id) {
      res.errors.push({ from: fromChar.name, to: toChar.name, message: '不能把角色和自己连成关系' })
      continue
    }
    if (boolOf(pick(spec, 'remove'))) {
      const before = graph.edges.length
      const both = boolOf(pick(spec, 'bidirectional'))
      graph.edges = graph.edges.filter((e) => !(
        (e.from === fromChar.id && e.to === toChar.id) ||
        (both && e.from === toChar.id && e.to === fromChar.id)
      ))
      const n = before - graph.edges.length
      res.removed += n
      if (!n) res.errors.push({ from: fromChar.name, to: toChar.name, message: '这条关系本来就不存在' })
      continue
    }
    const fields = collectFields(spec)
    upsertOne(fromChar, toChar, fields)
    const reverseRaw = pick(spec, 'reverse')
    const reverseCallName = pick(spec, 'reverseCallName')
    const wantReverse =
      boolOf(pick(spec, 'bidirectional')) ||
      isObj(reverseRaw) ||
      (reverseCallName !== undefined && String(reverseCallName).trim() !== '')
    if (wantReverse) {
      const revFields = isObj(reverseRaw) ? collectFields(reverseRaw) : {}
      if (!revFields.kind && fields.kind) revFields.kind = fields.kind
      if (reverseCallName !== undefined) {
        const t = clipField('callName', reverseCallName)
        if (t) revFields.callName = t
      }
      upsertOne(toChar, fromChar, revFields)
    }
  }

  if (res.created || res.updated || res.removed) {
    graph.updatedAt = Date.now()
    p.relationGraph = normalizeRelationGraph(graph)
    writeProject(projectId, p)
  }
  return res
}

/* ────────────────────────────── 文本格式化 ────────────────────────────── */

/** 一条关系的明细部分（不含 kind / closeness —— 那两个放括号里）。 */
export function formatEdgeDetail(edge, max = 180) {
  const bits = []
  for (const k of FIELD_KEYS) {
    if (k === 'kind' || k === 'closeness') continue
    const v = clipText(edge?.[k], max)
    if (v) bits.push(`${FIELD_LABEL[k]}：${v}`)
  }
  return bits.join('；')
}

function edgeTag(edge) {
  return [clean(edge?.kind), clean(edge?.closeness)].filter(Boolean).join(' · ')
}

/**
 * 一个角色的关系网（read_character / read_relation_graph(character) 用）。
 * 双向都带：他对别人的（out）与别人对他的（in）；in 的条目明确标出「以上称呼/习惯属于对方」。
 *
 * 2026-12-26 晚：默认只返回「核心关系」（熟悉/亲近/亲密/生死之交/敌对）；
 * 「一般 / 疏远 / 空」这类弱关系默认收起、不喂给 Agent，要看需显式传 { includeWeak: true }。
 */
export function networkForCharacter(projectId, charOrKey, opts = {}) {
  const includeWeak = opts?.includeWeak === true
  const empty = { count: 0, outCount: 0, inCount: 0, weakHidden: 0, weakTotal: 0, totalCount: 0, items: [], text: '' }
  let p = null
  try { p = readProject(projectId) } catch { p = null }
  if (!p) return empty
  const chars = Array.isArray(p.characters) ? p.characters : []
  const c = isObj(charOrKey) ? (chars.find((x) => x.id === charOrKey.id) || charOrKey) : matchRelationCharacter(p, charOrKey)
  if (!c || !c.id) return empty
  const name = c.name || c.id
  const g = normalizeRelationGraph(p.relationGraph)
  const byId = new Map(chars.map((x) => [String(x.id), x]))
  const nameOf = (id) => byId.get(String(id))?.name || String(id)
  const allOut = g.edges.filter((e) => e.from === c.id)
  const allInc = g.edges.filter((e) => e.to === c.id)
  const weakTotal = allOut.filter((e) => !isCoreRelation(e)).length + allInc.filter((e) => !isCoreRelation(e)).length
  const out = includeWeak ? allOut : allOut.filter(isCoreRelation)
  const inc = includeWeak ? allInc : allInc.filter(isCoreRelation)
  const weakHidden = includeWeak ? 0 : weakTotal
  const totalCount = allOut.length + allInc.length
  const scopeWord = includeWeak ? '' : '核心'
  const items = []
  const lines = []
  for (const e of out) {
    const toName = nameOf(e.to)
    const tag = edgeTag(e)
    const detail = formatEdgeDetail(e)
    lines.push(`- 对「${toName}」${tag ? `（${tag}）` : ''}${detail ? `：${detail}` : ''}`)
    items.push({ ...e, direction: 'out', fromName: name, toName })
  }
  for (const e of inc) {
    const fromName = nameOf(e.from)
    const tag = edgeTag(e)
    const detail = formatEdgeDetail(e)
    lines.push(
      `- 「${fromName}」对「${name}」${tag ? `（${tag}）` : ''}${detail ? `：${detail}` : ''}（以上称呼/习惯属于「${fromName}」）`,
    )
    items.push({ ...e, direction: 'in', fromName, toName: name })
  }
  if (!lines.length) {
    const tail = weakHidden
      ? `另有 ${weakHidden} 条「一般/疏远」弱关系默认收起，需要时传 includeWeak:true。`
      : '可在角色关系网里连，或让 Agent 用 save_relation 建。'
    return {
      count: 0, outCount: 0, inCount: 0, weakHidden, weakTotal, totalCount, items: [],
      text: `关系网：还没有跟「${name}」有关的${scopeWord}关系记录（${tail}）`,
    }
  }
  const head = `关系网（与「${name}」有关的 ${lines.length} 条${scopeWord}关系${weakHidden ? `；另有 ${weakHidden} 条「一般/疏远」弱关系默认收起，需要时传 includeWeak:true` : ''}：${out.length} 条是「${name}」对别人，${inc.length} 条是别人对「${name}」；箭头 A → B 表示 A 对 B 的称呼、习惯与态度）：`
  const text = [head, ...lines].join('\n')
  return { count: lines.length, outCount: out.length, inCount: inc.length, weakHidden, weakTotal, totalCount, items, text }
}

/**
 * 本章出场角色相关的关系网（chapter_brief / read_blueprint 用）。
 * 两位都在出场名单里的排前面，只沾到一位的排后面；限条数与字数，避免撑爆上下文。
 * 2026-12-26 晚：默认只带核心关系（熟悉及以上/敌对），弱关系（一般/疏远/空）默认收起，includeWeak:true 才带上。
 */
export function networkForCast(projectId, cast, { maxEdges = 14, maxChars = 2400, includeWeak = false } = {}) {
  const list = Array.isArray(cast) ? cast : []
  if (!list.length) return { count: 0, weakHidden: 0, items: [], text: '' }
  let p = null
  try { p = readProject(projectId) } catch { p = null }
  if (!p) return { count: 0, weakHidden: 0, items: [], text: '' }
  const chars = Array.isArray(p.characters) ? p.characters : []
  const g = normalizeRelationGraph(p.relationGraph)
  const castIds = new Set(list.map((c) => String(c.id)))
  const byId = new Map(chars.map((x) => [String(x.id), x]))
  const nameOf = (id) => byId.get(String(id))?.name || String(id)
  const allTouching = g.edges.filter((e) => castIds.has(e.from) || castIds.has(e.to))
  const weakTotal = allTouching.filter((e) => !isCoreRelation(e)).length
  const touching = includeWeak ? allTouching : allTouching.filter(isCoreRelation)
  const weakHidden = includeWeak ? 0 : weakTotal
  if (!touching.length) {
    if (!weakTotal || includeWeak) return { count: 0, weakHidden: 0, items: [], text: '' }
    return {
      count: 0, weakHidden, items: [],
      text: `关系网：与本章出场角色有关的核心关系暂无（另有 ${weakTotal} 条「一般/疏远」弱关系默认收起，需要时传 includeWeak:true）。`,
    }
  }
  const rank = (e) => (castIds.has(e.from) && castIds.has(e.to) ? 0 : 1)
  touching.sort((a, b) => rank(a) - rank(b) || (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
  const picked = touching.slice(0, maxEdges)
  const lines = []
  for (const e of picked) {
    const tag = edgeTag(e)
    const detail = formatEdgeDetail(e, 160)
    lines.push(`- ${nameOf(e.from)} → ${nameOf(e.to)}${tag ? `（${tag}）` : ''}${detail ? `：${detail}` : ''}`)
  }
  let text = [
    `关系网（与本章出场角色有关的${includeWeak ? '' : '核心'}关系 ${touching.length} 条，这里列 ${picked.length} 条${weakHidden ? `；另有 ${weakHidden} 条「一般/疏远」弱关系默认收起，需要时传 includeWeak:true` : ''}；箭头 A → B 表示 A 对 B 的称呼、习惯与态度，照这个写互动与称呼）：`,
    ...lines,
  ].join('\n')
  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars)}…（关系网较长已截断，全部用 read_relation_graph 查）`
  } else if (touching.length > picked.length) {
    text += `\n（另有 ${touching.length - picked.length} 条没列出，全部用 read_relation_graph 查）`
  }
  return { count: touching.length, weakHidden, items: picked, text }
}
