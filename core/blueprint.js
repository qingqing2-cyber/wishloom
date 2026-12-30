/**
 * 漫剧工坊 —— 小说模式：章节蓝图
 *
 * 蓝图不是正文大纲的复述。大纲说「第 12 章：沈月去当铺」，蓝图说「这一章只负责
 * 让读者怀疑玉佩是假的，不许顺手把钱的问题解决掉」。八格写完，它就是写正文时
 * 喂给模型的那张约束卡：模型知道该干什么、什么时候收手、结尾把读者往哪儿推。
 *
 * 为什么存在 <书>/蓝图.json 而不是塞进章纲的 front matter：
 * - 章纲是纯文本，用户会手改、会用别的编辑器打开，嵌套对象写进 YAML 会被那些
 *   工具压成一行 `[object Object]`，用户看不出坏在哪；
 * - 写正文那条链路要整体读出八格当一段结构化文本用，JSON 比 YAML 可靠。
 * 代价只是章纲和蓝图分成两个文件；界面上它们在同一屏，人感觉不到。
 */

import fs from 'node:fs'
import path from 'node:path'
import { novelRoot } from './novel-fs.js'

const FILE = '蓝图.json'

/**
 * 格子清单。`单行` 的那一格用输入框，其余用多行框；带 `picker` 的那两格
 * 界面上小标题右边多一个「选择」按钮（弹角色卡 / 设定条目的挑选窗）。
 * 顺序就是界面上从上到下的顺序 —— 先「这章干什么」，最后「要收哪条线」。
 */
export const BLUEPRINT_FIELDS = Object.freeze([
  { key: 'role', label: '作用', single: true, ph: '铺垫 / 推进 / 高潮 / 收尾' },
  { key: 'purpose', label: '目的', ph: '这一章为整本书服务的那一件事。写不出一句就说明这章还不该写。' },
  { key: 'keyEvents', label: '关键事件', ph: '必须发生的事，一行一件，2–4 件。' },
  { key: 'characters', label: '出场人物', ph: '谁在这一章里。' },
  // 2026-12-24：这两格是「挂卡」的，不是随手写的名字。界面上标题右边有「选择」，
  // 点进去从角色卡 / 设定条目里挑；Agent 也能直接写（一行一条，写 id｜名字 或只写名字）。
  // 写正文时这两格会被解析成真的卡与真的条目，随蓝图一起喂给模型（core/chapter-brief.js）。
  {
    key: 'castRefs',
    label: '本章出场角色',
    picker: 'characters',
    ph: '点「选择」从角色卡里挑（一行一条）。也可以直接写名字或「角色id｜名字」。挂上的角色卡会在写正文时自动带给模型。',
  },
  {
    key: 'settingRefs',
    label: '本章设定（地点·势力·世界观·物品）',
    picker: 'settings',
    ph: '点「选择」从设定条目里挑（一行一条）。挂上的设定条目会在写正文时自动带给模型。',
  },
  { key: 'relationships', label: '关系变化', ph: '谁和谁变了，怎么变。' },
  { key: 'hook', label: '结尾钩子', ph: '最后一句把读者往哪儿推。这一格永远必填 —— 读者就是靠它决定翻不翻下一页。' },
  { key: 'state', label: '章末状态', ph: '钱、伤、身份、天气 —— 下一章从这里接着写。' },
  { key: 'threads', label: '要回收的伏笔', ph: '这一章该处理的线，一行一条。' },
])

const KEYS = BLUEPRINT_FIELDS.map((f) => f.key)

/**
 * 八格的别名表。
 *
 * 2026-12-06 修：以前只认 key 的原样拼写，模型/脚本写 `key_events`、`endState`、
 * `openingHook` 这类近义键时，`normalizeBlueprint` 会把它们**静默丢掉** ——
 * 界面上那一格就是空的，既没报错也没提示，人以为没存上。现在先按别名归一，
 * 归一不了的键由调用方明确报出来（见 `canonicalBlueprint().dropped`）。
 */
const ALIASES = Object.freeze({
  role: ['type', 'function', 'kind', 'position', '作用', '类型'],
  purpose: ['goal', 'why', 'aim', 'intent', 'purpose_text', '目的', '目标'],
  keyEvents: ['key_events', 'keyevents', 'events', 'plot', 'beats', 'majorEvents', '关键事件', '事件'],
  characters: ['cast', 'people', 'who', 'appearances', '出场人物', '人物'],
  castRefs: ['cast_refs', 'castCards', 'cast_cards', 'appearingCharacters', '本章出场角色', '本章角色', '出场角色'],
  settingRefs: ['setting_refs', 'settings', 'settingCards', 'loreRefs', 'worldRefs', '本章设定', '设定', '相关设定'],
  relationships: ['relationship', 'relations', 'rel', 'relationshipChanges', 'relationship_changes', '关系变化', '关系'],
  hook: ['ending', 'endHook', 'end_hook', 'openingHook', 'opening_hook', 'cliffhanger', 'cliffHanger', '结尾钩子', '钩子'],
  state: ['endState', 'end_state', 'endingState', 'ending_state', 'finalState', 'final_state', 'status', '章末状态', '结尾状态'],
  threads: ['thread', 'foreshadow', 'foreshadowing', 'payoff', 'payoffs', 'hooks', 'lines', 'setups', '要回收的伏笔', '伏笔'],
})

const LOOKUP = (() => {
  const m = new Map()
  for (const [key, list] of Object.entries(ALIASES)) {
    m.set(key.toLowerCase(), key)
    for (const a of list) m.set(String(a).toLowerCase(), key)
  }
  return m
})()

/**
 * 把任意对象归一成八格。返回 `{ bp, dropped }`：
 * - `bp` 只含标准 key；
 * - `dropped` 是「有内容但认不出来」的键名 —— 调用方要把它们报给用户/模型，
 *   别再演一遍「存了但界面空格」。
 */
export function canonicalBlueprint(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const bp = {}
  const dropped = []
  for (const [k, v] of Object.entries(src)) {
    const canon = LOOKUP.get(String(k).toLowerCase())
    if (!canon) {
      if (String(v ?? '').trim()) dropped.push(k)
      continue
    }
    // 同一个 key 的多种写法（keyEvents + key_events）以前面的为准，别互相覆盖
    if (bp[canon] === undefined) bp[canon] = v
  }
  return { bp, dropped }
}

/** 单格上限（字）。超出时由写入方明确拒绝，不再静默截断。 */
export const BLUEPRINT_FIELD_MAX = 4000

function limit(v, max = BLUEPRINT_FIELD_MAX) {
  return String(v ?? '').slice(0, max)
}

export function emptyBlueprint() {
  const o = {}
  for (const k of KEYS) o[k] = ''
  return o
}

/** 洗一遍：先按别名归一，只认八格，字符串截断，其余字段丢掉（蓝图不该长别的东西）。 */
export function normalizeBlueprint(raw) {
  const { bp } = canonicalBlueprint(raw)
  const o = emptyBlueprint()
  for (const k of KEYS) o[k] = limit(bp[k])
  return o
}

/** 有内容就算填过 —— 八格全空等于没填，界面上不显示「已填」。 */
export function isFilled(bp) {
  if (!bp) return false
  return KEYS.some((k) => String(bp[k] || '').trim())
}

/** 必经的那一格：钩子。缺了它这一章等于没写完。 */
export function missingRequired(bp) {
  return String(bp?.hook || '').trim() ? [] : ['结尾钩子']
}

function file(projectId) {
  return path.join(novelRoot(projectId), FILE)
}

/**
 * 读。读不出来按空处理，**不写盘** —— 蓝图是用户一格一格填出来的，
 * 为了一次读失败把它覆盖成空的，比这一次界面空着糟得多。
 */
export function readBlueprints(projectId) {
  let raw = null
  try {
    raw = JSON.parse(fs.readFileSync(file(projectId), 'utf8'))
  } catch {
    raw = null
  }
  const src = raw && typeof raw === 'object' ? raw : {}
  const byId = {}
  const from = src.byId && typeof src.byId === 'object' ? src.byId : {}
  for (const [id, bp] of Object.entries(from)) {
    if (!id) continue
    // 全空的条目不留：删了章纲之后这里会剩下空壳，留着只会让「已填 N 章」算错
    if (!isFilled(bp)) continue
    byId[id] = normalizeBlueprint(bp)
  }
  return { schema: 1, byId, updatedAt: Number(src.updatedAt) || 0 }
}

export function writeBlueprints(projectId, all) {
  const src = all && typeof all === 'object' ? all : {}
  const out = { schema: 1, byId: {} }
  for (const [id, bp] of Object.entries(src.byId || {})) {
    if (!id || !isFilled(bp)) continue
    out.byId[id] = normalizeBlueprint(bp)
  }
  out.updatedAt = Date.now()
  const f = file(projectId)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  // 先写临时文件再改名：中途崩掉不会留下半份 JSON（那份会让下次读整本失败）
  const tmp = `${f}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2), 'utf8')
  fs.renameSync(tmp, f)
  return out
}

/** 改一章（八格整体替换，界面每次保存就整份这章的八格）。 */
export function patchBlueprint(projectId, chapterId, patch = {}) {
  const all = readBlueprints(projectId)
  const cur = all.byId[chapterId] || emptyBlueprint()
  // 先归一，再合并 —— 否则别名键会被 spread 带进去、随后被 normalize 丢掉（静默空白）
  const { bp: canon, dropped } = canonicalBlueprint(patch)
  const next = normalizeBlueprint({ ...cur, ...canon })
  if (isFilled(next)) all.byId[chapterId] = next
  else delete all.byId[chapterId]
  // dropped 交回给调用方：写走的是别名以外的键，得让人知道哪几格其实没落上
  return { all: writeBlueprints(projectId, all), blueprint: next, dropped }
}

export function removeBlueprint(projectId, chapterId) {
  const all = readBlueprints(projectId)
  delete all.byId[chapterId]
  return writeBlueprints(projectId, all)
}

/**
 * 这一章的蓝图 = 喂给模型的那一段。
 * 返回空串表示没填 —— 调用方据此决定是「不注入」还是「提醒用户去填」。
 * `threads` 单独拎出来是因为它要跟线索板对账（见 core/threads.js 的 syncFromBlueprint）。
 */
export function blueprintDigest(bp) {
  const b = normalizeBlueprint(bp)
  if (!isFilled(b)) return ''
  const lines = ['【本章蓝图】']
  for (const f of BLUEPRINT_FIELDS) {
    const v = String(b[f.key] || '').trim()
    if (!v) continue
    lines.push(`- ${f.label}：${v.replace(/\n+/g, '；')}`)
  }
  return lines.join('\n')
}

/** 蓝图里「要回收的伏笔」一行一条 → 数组。给线索板对账用。 */
export function blueprintThreadNames(bp) {
  const text = String(bp?.threads || '')
  return text
    .split(/\r?\n/)
    .map((s) => s.replace(/^[-*·•\d.、\s]+/, '').trim())
    .filter((s) => s && s.length <= 120)
}