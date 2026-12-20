/**
 * 许愿台 —— 小说模式的结构化设定文档
 *
 * 这里管的不是正文（正文在 manuscript.js 的 章节/C01.md），而是正文之外
 * 那三类东西：
 *
 *   1. 本书详情   —— 书名、副题、题材、风格、一句话简介、详细简介、目标读者、
 *                    预计篇幅、视角、基调、参考作品、卖点……
 *   2. 大纲       —— 总纲 / 卷纲 / 章纲，三段各自的条目列表
 *   3. 设定       —— 世界观 / 势力 / 地点 / 物品，四类各自的条目列表
 *
 * 角色不在这里：小说模式和短剧模式**共用 project.characters**（cards.js 里那套
 * 有 appearance/personality/speakingStyle/relations/arc 的卡）。共用的理由很实在
 * —— 小说写完要交给短剧模式去拍，人物要是两份，交接时得对一遍名字，对不上就
 * 是一场「谁是沈月」的扯皮。一份数据，两个界面，各按各的口径显示。
 *
 * 为什么不塞进 project.json：
 *   - project.json 是热写文件（改一个字整份重写），大纲越写越长不能往里塞；
 *   - 设定是可以单独备份/单独发给别人的东西（「把我的世界观发你」）；
 *   - 坏了只坏这一份，正文一个字不受影响。
 *
 * 存哪儿：**一堆 .md 文件，不是 JSON**（2026-12-02 用户要求改成跟短剧模式一样的
 * 「一个项目一个文件夹」）。布局与读写都在 core/novel-fs.js：
 *
 *   本书详情.md            大纲/总纲.md
 *   卷纲/01-第一卷 风起.md  章节/C01.md + 章节/章纲/01-第 1 章.md
 *   人物/主要角色/…         其他/世界观/… 其他/势力设定/… 其他/地点设定/… 其他/物品设定/…
 *
 * 这个文件现在只剩三件事：**结构定义**（大纲分几段、设定分几类、详情有哪些字段）、
 * **规整**（把任意输入洗成统一形状）、**对外 API**（readDoc / writeDoc / addEntry …）。
 * 真正的读写全部委托给 novel-fs。这样界面与 Agent 那边一行都不用改。
 */

import * as novelFs from './novel-fs.js'

/** 旧的单文件存储名。只在迁移时用得到。 */
const LEGACY_FILE = 'novel.json'

/* ------------------------------------------------------------------ *
 * 结构
 * ------------------------------------------------------------------ */

/**
 * 大纲三段。key 用作 data-seg，name 是界面上的名字，hint 是空状态里那句提示。
 * 顺序就是界面上的顺序 —— 先总后细，跟人想事情的方向一致。
 */
export const OUTLINE_SEGS = Object.freeze([
  {
    key: 'master',
    name: '总纲',
    hint: '整本书一句话能不能说清？先说清它：这是一个关于____的故事，最后主角从____变成了____。',
  },
  {
    key: 'volume',
    name: '卷纲',
    hint: '分成几卷、每卷推进什么。一卷一行，写清这一卷结束时局面变成什么样。',
  },
  {
    key: 'chapter',
    name: '章纲',
    hint: '一章一行，写清这一章发生什么、结尾留什么钩子。写到哪算哪，不必一次写完。',
  },
])

/**
 * 「其他」四类设定。key 用作 data-group。
 * 每类给几条示例字段（fields），界面上是「一条设定 = 标题 + 正文」，字段只作为
 * 填正文时的提示，不强制 —— 硬性模板会让人为了填满而编，编出来的设定比空着更坏。
 */
export const SETTING_GROUPS = Object.freeze([
  {
    key: 'world',
    name: '世界观',
    hint: '时间、规矩、力量体系、不能破的硬设定。写清「什么是不可能的」，比写「什么是可能的」更有用。',
    fields: ['时间与地点', '社会结构', '力量 / 技术体系', '禁忌与代价'],
  },
  {
    key: 'faction',
    name: '势力设定',
    hint: '都有谁在争、争什么、各自的底牌和软肋。一个势力一条。',
    fields: ['名称', '立场与目的', '掌握的资源', '与其他势力的关系'],
  },
  {
    key: 'place',
    name: '地点设定',
    hint: '故事会在哪些地方发生。写清气味、声音、光线 —— 读者靠这些认出「又回到这里了」。',
    fields: ['名称', '地理与样貌', '谁在这里', '发生过什么'],
  },
  {
    key: 'item',
    name: '物品设定',
    hint: '关键道具、信物、武器、药。一件一条，写清它为什么重要、谁想要它。',
    fields: ['名称', '外观', '来历', '作用与代价'],
  },
])

export const DETAIL_FIELDS = Object.freeze([
  { key: 'subtitle', label: '副题', ph: '一句话副题，可以空着' },
  { key: 'genre', label: '题材', ph: '都市悬疑 / 古代言情 / 科幻末世…', opts: ['都市', '都市异能', '悬疑', '推理', '玄幻', '仙侠', '武侠', '科幻', '末世', '古代言情', '现代言情', '豪门', '历史', '军事', '游戏', '无限流', '同人'] },
  { key: 'style', label: '风格', ph: '冷硬克制 / 细腻抒情 / 轻松诙谐…', opts: ['冷硬克制', '细腻抒情', '轻松诙谐', '热血爽快', '阴郁压抑', '幽默毒舌', '文艺抒情', '快节奏爽文', '温馨日常'] },
  { key: 'audience', label: '目标读者', ph: '男频 / 女频 / 全年龄；喜欢什么的人', opts: ['男频', '女频', '全年龄', '青年向', '成年向', '学生党'] },
  { key: 'length', label: '预计篇幅', ph: '比如 30 万字 / 80 章' },
  // 人称是本项目的事，不是整台机器的事：同一台电脑上两本书可以一本第一人称
  // 一本第三人称。所以它从「设置 → 写作」搬到了这里（2026-12-01）。
  // seg 标记让详情页把它画成分段按钮而不是输入框 —— 人称只有两种，让人自己
  // 打字是给他添一个可以打错的地方。
  { key: 'person', label: '人称', combo: true, opts: ['第三人称', '第一人称'] },
  // 这里只剩「视角」本身（限知 / 全知 / 多视角交替），人称由上一格决定，
  // 两者拼起来才是完整的一句「第三人称限知」。
  { key: 'pov', label: '叙事视角', ph: '限知 / 全知 / 多视角交替（配合上面的人称）', opts: ['限知', '全知', '多视角交替', '第三人称限知', '第三人称全知', '第一人称限知'] },
  { key: 'tone', label: '基调', ph: '压抑到底 / 苦尽甘来 / 荒诞', opts: ['压抑到底', '苦尽甘来', '荒诞', '温暖治愈', '冷峻悲凉', '热血燃', '轻松明快'] },
  { key: 'refs', label: '参考作品', ph: '想写出谁的哪种味道（只学写法，不抄情节）' },
])

/**
 * 「本书详细」里另外几个长文本/书名键：界面表单没有单独列在 DETAIL_FIELDS 里，
 * 但 normalizeDoc / novel-fs 的 DETAIL_SHORT/DETAIL_LONG 一直存着它们，
 * 给工具 write_book_detail 一套可改的白名单。
 */
export const DETAIL_EXTRA_FIELDS = Object.freeze([
  { key: 'title', label: '书名' },
  { key: 'logline', label: '一句话简介' },
  { key: 'synopsis', label: '详细简介' },
  { key: 'sellpoint', label: '卖点' },
  { key: 'note', label: '备注' },
])

/* ------------------------------------------------------------------ *
 * 默认值与规整
 * ------------------------------------------------------------------ */

function str(v, max = 20000) {
  return String(v ?? '').slice(0, max)
}

/** 一条大纲/设定条目。id 由调用方给或这里补。 */
function normalizeEntry(raw, index, prefix) {
  const it = raw && typeof raw === 'object' ? raw : { title: String(raw ?? '') }
  const out = {
    id: str(it.id, 40) || `${prefix}${String(index + 1).padStart(2, '0')}`,
    title: str(it.title, 200),
    body: str(it.body),
    done: it.done === true,
    updatedAt: Number(it.updatedAt) || 0,
  }
  // 条目上的自定义字段（比如卷纲的「第几章到第几章」）原样保留，
  // 不然用户在界面上加的东西会被下一次 normalize 吃掉。
  for (const [k, v] of Object.entries(it)) {
    if (k in out) continue
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = v
  }
  return out
}

export function emptyDoc() {
  const outline = {}
  for (const s of OUTLINE_SEGS) outline[s.key] = []
  const settings = {}
  for (const g of SETTING_GROUPS) settings[g.key] = []
  return { schema: 1, detail: {}, outline, settings, updatedAt: 0 }
}

export function normalizeDoc(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const doc = emptyDoc()
  doc.schema = 1

  const d = src.detail && typeof src.detail === 'object' ? src.detail : {}
  doc.detail = {
    title: str(d.title, 200),
    subtitle: str(d.subtitle, 200),
    genre: str(d.genre, 80),
    style: str(d.style, 80),
    logline: str(d.logline, 400),
    synopsis: str(d.synopsis, 20000),
    audience: str(d.audience, 120),
    length: str(d.length, 80),
    person: str(d.person, 20),
    pov: str(d.pov, 120),
    tone: str(d.tone, 120),
    refs: str(d.refs, 1000),
    sellpoint: str(d.sellpoint, 2000),
    note: str(d.note, 4000),
  }
  // 未在表里的自定义详情字段照样留着
  for (const [k, v] of Object.entries(d)) {
    if (k in doc.detail) continue
    if (typeof v === 'string') doc.detail[k] = str(v, 4000)
  }

  for (const s of OUTLINE_SEGS) {
    const arr = Array.isArray(src.outline?.[s.key]) ? src.outline[s.key] : []
    doc.outline[s.key] = arr.map((x, i) => normalizeEntry(x, i, `${s.key === 'chapter' ? 'CH' : s.key === 'volume' ? 'VOL' : 'MAS'}`))
  }
  for (const g of SETTING_GROUPS) {
    const arr = Array.isArray(src.settings?.[g.key]) ? src.settings[g.key] : []
    doc.settings[g.key] = arr.map((x, i) => normalizeEntry(x, i, 'SET'))
  }
  doc.updatedAt = Number(src.updatedAt) || 0
  return doc
}

/* ------------------------------------------------------------------ *
 * 读写
 * ------------------------------------------------------------------ */

/**
 * 「这份文档存在哪个文件」这个问题现在没有单一答案了 —— 它散在几十个 .md 里。
 * 留着这个函数是因为外部（迁移提示、诊断）还会问「这本书的设定目录在哪」。
 */
export function docDir(projectId) {
  return novelFs.novelRoot(projectId)
}

/**
 * 读。
 *
 * 读盘失败时**不抛也不写**：返回空文档，让上层自己决定提示什么。
 * 早先的版本在这里 catch 之后还会继续走写路径，等于把用户写的大纲覆盖成空的 ——
 * 大纲是纯文本、用户可能写了半年，宁可这一次界面空着，也不能动盘上的文件。
 */
export function readDoc(projectId) {
  try {
    const doc = normalizeDoc(novelFs.readDocFiles(projectId))
    // 章纲按「第几章」的数字排，不按文件名排（用户 m41917 的现场：
    // 磁盘上叫 19-第八十六章 / 20-第八十七章 / 21-第九十章 / 22-第八十八章，
    // 字符串排序把第九十章夹在 87 和 88 中间，人翻不到、还以为是没写）。
    if (Array.isArray(doc.outline?.chapter)) doc.outline.chapter = sortByChapterNo(doc.outline.chapter)
    return doc
  } catch (e) {
    console.error('[novel-doc] 读不出来，按空文档处理', projectId, e?.message || e)
    return emptyDoc()
  }
}

/** 中文数字（一、二十三、一百零九）→ 整数；认不出返回 NaN。 */
const CN_DIGIT = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
function cnNum(text) {
  const s0 = String(text || '').trim()
  // 也认阿拉伯数字（第300章）—— 有些书是手写数字，不认就会全排到最后。
  const mAr = /第\s*(\d{1,6})\s*[章回话节]/.exec(s0)
  if (mAr) return Number(mAr[1])
  const m = /第\s*([零〇一二两三四五六七八九十百千]+)\s*[章回话节]/.exec(s0)
  const s = m ? m[1] : /^[零〇一二两三四五六七八九十百千]+$/.test(s0) ? s0 : ''
  if (!s) return Number.NaN
  let total = 0
  let number = 0
  for (const ch of s) {
    if (ch === '百') {
      // 关键：前面的数字要乘进去。「一百章」是 100，不是 100+1=101；
      // 旧写法把 1 留在 number 里，结果「第一百章」和「第一百零一章」都算成 101。
      total += (number || 1) * 100
      number = 0
    } else if (ch === '千') {
      total += (number || 1) * 1000
      number = 0
    } else if (ch === '十') {
      total += (number || 1) * 10
      number = 0
    } else number = CN_DIGIT[ch] ?? 0
  }
  const v = total + number
  return v > 0 ? v : Number.NaN
}

/** 章纲排序：能认出章号就按号排，认不出的排最后（JS 的 sort 是稳定的，彼此顺序不变）。 */
function sortByChapterNo(list) {
  return list
    .map((it, i) => ({ it, i, no: cnNum(it.title) }))
    .sort((a, b) => {
      const an = Number.isFinite(a.no)
      const bn = Number.isFinite(b.no)
      if (an && bn && a.no !== b.no) return a.no - b.no
      if (an !== bn) return an ? -1 : 1
      return a.i - b.i
    })
    .map((x) => x.it)
}

export function writeDoc(projectId, raw) {
  const doc = normalizeDoc(raw)
  doc.updatedAt = Date.now()
  novelFs.writeDocFiles(projectId, doc)
  return doc
}

/** 局部改：只传想改的那一块，其余原样。 */
export function patchDoc(projectId, patch = {}) {
  const cur = readDoc(projectId)
  const next = {
    ...cur,
    detail: patch.detail ? { ...cur.detail, ...patch.detail } : cur.detail,
    outline: patch.outline ? { ...cur.outline, ...patch.outline } : cur.outline,
    settings: patch.settings ? { ...cur.settings, ...patch.settings } : cur.settings,
  }
  return writeDoc(projectId, next)
}

/**
 * 新条目 id：前缀 + 6 位数字时间尾号，但必须和现有全部条目都不撞。
 * 原来只用 Date.now().slice(-6)：每 1000 秒重一次、同毫秒连续新建也会撞，
 * 撞了写盘时同 id 的两条互相覆盖，前一条直接消失。
 */
function uniqueEntryId(doc, prefix) {
  const used = new Set()
  for (const box of [doc.outline, doc.settings]) {
    for (const arr of Object.values(box || {})) {
      for (const it of Array.isArray(arr) ? arr : []) if (it?.id) used.add(String(it.id))
    }
  }
  const base = Number(String(Date.now()).slice(-6))
  for (let n = 0; n < 100000; n++) {
    const id = `${prefix}${String((base + n) % 1000000).padStart(6, '0')}`
    if (!used.has(id)) return id
  }
  return `${prefix}${String(Date.now()).slice(-6)}${Math.random().toString(36).slice(2, 6)}`
}

/**
 * 加一条大纲/设定条目。where 是 'outline' 或 'settings'，key 是段/类的 key。
 * 返回新条目，界面拿到 id 才能立刻聚焦到它。
 */
export function addEntry(projectId, where, key, entry = {}) {
  const doc = readDoc(projectId)
  const box = where === 'settings' ? doc.settings : doc.outline
  if (!box || !Array.isArray(box[key])) throw new Error(`没有这一段：${where}/${key}`)
  const list = box[key]
  const prefix = where === 'settings' ? 'SET' : key === 'chapter' ? 'CH' : key === 'volume' ? 'VOL' : 'MAS'
  const id = uniqueEntryId(doc, prefix)
  const item = normalizeEntry({ title: '', body: '', ...entry, id, updatedAt: Date.now() }, list.length, prefix)
  list.push(item)
  const written = writeDoc(projectId, doc)
  const saved = (where === 'settings' ? written.settings : written.outline)?.[key]?.find((x) => x.id === id)
  return saved || item
}

export function updateEntry(projectId, where, key, entryId, patch = {}) {
  const doc = readDoc(projectId)
  const box = where === 'settings' ? doc.settings : doc.outline
  const list = box?.[key]
  if (!Array.isArray(list)) throw new Error(`没有这一段：${where}/${key}`)
  const at = list.findIndex((x) => x.id === entryId)
  if (at < 0) throw new Error('这条已经不在了（可能在别处删掉了）')
  const cur = list[at]
  list[at] = normalizeEntry({ ...cur, ...patch, id: cur.id, updatedAt: Date.now() }, at, 'X')
  const written = writeDoc(projectId, doc)
  const saved = (where === 'settings' ? written.settings : written.outline)?.[key]?.find((x) => x.id === cur.id)
  return saved || list[at]
}

export function removeEntry(projectId, where, key, entryId) {
  const doc = readDoc(projectId)
  const box = where === 'settings' ? doc.settings : doc.outline
  const list = box?.[key]
  if (!Array.isArray(list)) throw new Error(`没有这一段：${where}/${key}`)
  const at = list.findIndex((x) => x.id === entryId)
  if (at < 0) return { removed: false }
  list.splice(at, 1)
  writeDoc(projectId, doc)
  return { removed: true }
}

/**
 * 给 Agent 看的一份摘要。工具 read_book_doc 用它 —— 模型不需要知道界面的
 * 分组结构，它需要知道「作者定了什么」。
 */
export function docDigest(projectId) {
  const doc = readDoc(projectId)
  const d = doc.detail
  const head = [
    d.title && `书名：${d.title}`,
    d.subtitle && `副题：${d.subtitle}`,
    d.genre && `题材：${d.genre}`,
    d.style && `风格：${d.style}`,
    // 人称和视角拼成一句「第三人称 · 限知」，Agent 读到的就是一个完整设定，
    // 不用它自己把两个字段再合起来（以前只有一个 pov 自由文本，作者爱写什么
    // 写什么，模型常常读不出到底用第几人称）。
    (d.person || d.pov) && `视角：${[d.person, d.pov].filter(Boolean).join(' · ')}`,
    d.tone && `基调：${d.tone}`,
    d.audience && `读者：${d.audience}`,
    d.length && `篇幅：${d.length}`,
    d.logline && `一句话：${d.logline}`,
    d.refs && `参考：${d.refs}`,
  ].filter(Boolean).join('\n')
  const sec = []
  if (d.synopsis) sec.push(`【简介】\n${d.synopsis}`)
  for (const s of OUTLINE_SEGS) {
    const list = doc.outline[s.key] || []
    if (!list.length) continue
    sec.push(
      `【${s.name}】\n` +
        list.map((x, i) => {
          const t = x.title ? `${i + 1}. ${x.title}` : `${i + 1}.（未命名）`
          const done = x.done ? ' ✓' : ''
          return x.body ? `${t}${done}\n   ${x.body}` : `${t}${done}`
        }).join('\n'),
    )
  }
  for (const g of SETTING_GROUPS) {
    const list = doc.settings[g.key] || []
    if (!list.length) continue
    sec.push(
      `【${g.name}】\n` +
        list.map((x, i) => {
          const t = x.title ? `${i + 1}. ${x.title}` : `${i + 1}.（未命名）`
          return x.body ? `${t}\n   ${x.body}` : t
        }).join('\n'),
    )
  }
  if (d.sellpoint) sec.push(`【卖点】\n${d.sellpoint}`)
  if (d.note) sec.push(`【备注】\n${d.note}`)
  const empty = !head && !sec.length
  return {
    empty,
    text: empty ? '（这本书还没填任何设定与大纲）' : [head, ...sec].filter(Boolean).join('\n\n'),
    counts: {
      outline: OUTLINE_SEGS.reduce((s, x) => s + (doc.outline[x.key]?.length || 0), 0),
      settings: SETTING_GROUPS.reduce((s, x) => s + (doc.settings[x.key]?.length || 0), 0),
    },
  }
}

// 只给测试用：章号解析/排序是纯函数，单独钉住「第一百章 = 100」这类边界。
export { cnNum as cnNumForTest, sortByChapterNo as sortByChapterNoForTest }
