/**
 * 小说模式的项目目录 —— 一本小说就是一个能直接用资源管理器打开、编辑、备份的文件夹。
 *
 * 为什么从 novel.json 改成文件夹（2026-12-02 用户要求）：
 *   之前大纲、设定、本书详情全塞在一个 novel.json 里。文件是能看见的，但内容看不见 ——
 *   用户在资源管理器里打开它，看到的是几百行 JSON，改一个字要小心逗号，备份只能整份拷。
 *   短剧模式那边是「一个项目一个文件夹，图片视频各归各的目录」，用户的心智早就建立了：
 *   东西在文件夹里，我看得见、改得动。小说这边没理由不一样。
 *
 * 落成什么样（2026-12-02 第二次改，用户给了明确的目录清单）：
 *   <项目>/
 *     本书详情/本书详情.md          书名/题材/风格/简介/视角/基调…（front matter + 四段正文）
 *     大纲/总纲.md                  整本书一句话与总方向
 *     大纲/卷纲/…                   还没归到某一卷的卷纲（孤儿条目）
 *     大纲/章纲/…                   还没归到某一章的章纲（孤儿条目）
 *     角色/<角色名>/角色卡.md       一个角色一个文件夹
 *     线索/线索.json                伏笔板
 *     其他/世界观/… 其他/势力/… 其他/地点/… 其他/物品/…
 *     资料库/<id>.md + index.json    外部材料
 *     第1卷/卷纲/…                  这一卷的卷纲
 *     第1卷/C01 第 1 章/章纲.md      这一章的纲
 *     第1卷/C01 第 1 章/正文.md      这一章的正文
 *
 * 三个决定，各有理由：
 *
 *   1. **文件是权威来源**。大纲、设定、详情都以磁盘上的 .md 为准，读盘就是读数据。
 *      用户在 VS Code / Typora / 记事本里改完保存，切回软件就能看见 —— 这是这套目录
 *      唯一的卖点，做成「JSON 才是真的、文件只是导出」就白做了。
 *
 *   2. **文件名前面的数字就是顺序**，标题在 front matter 里。为什么不把标题只放文件名：
 *      Windows 文件名不能带 \ / : * ? " < > |，而卷纲标题很可能是「第一卷：风起」。
 *      为什么不把顺序也放 front matter：那样排序就得靠解析每一行，而文件名排序是免费的、
 *      而且用户拖一下就改了。所以：**数字管顺序，front matter 管身份和标题，文件名顺带
 *      显示标题给人看**。标题改了文件名跟着改（下次保存时），不会对不上。
 *
 *   3. **角色是 project.characters 的镜像，不是第二份真相**。角色数据跟短剧模式共用
 *      （小说写完要交给短剧去拍，人物两份必然对不上名字）。所以这里写出去的 角色/*.md
 *      是「给人看、给人改」的投影：保存角色时同步写盘，打开书时如果某个 .md 比
 *      project.json 更新，就把它读回来。为了让「更新」这个判断准，镜像文件的 mtime
 *      被故意设成 project.json 的 mtime —— 只有用户真的动过它，它才会显得更新。
 *
 * front matter 用 YAML 那套 --- 包起来，因为 Typora / Obsidian / VS Code 都认，
 * 而且坏了一行也只坏一行，不会像 JSON 那样整份读不出来。
 */

import fs from 'node:fs'
import path from 'node:path'
import { projectPath } from './store.js'

/* ------------------------------------------------------------------ *
 * 目录名
 * ------------------------------------------------------------------ */

/** 目录与固定文件名。改这里就等于改整个布局，其余代码全部引用它。 */
export const LAYOUT = Object.freeze({
  /** 本书详情是个目录，里面放 detailFile —— 用户要的是「子文件夹」 */
  detail: '本书详情',
  detailFile: '本书详情.md',
  outline: '大纲',
  /** 大纲/ 下两个「还没归属」的段落目录 */
  volume: '卷纲',
  chapterOutlineOrphan: '章纲',
  characters: '角色',
  characterCard: '角色卡.md',
  threads: '线索',
  library: '资料库',
  other: '其他',
  /** 其他/ 下面四类设定的目录名，key 与 novel-doc.SETTING_GROUPS 对齐 */
  settings: Object.freeze({
    world: '世界观',
    faction: '势力',
    place: '地点',
    item: '物品',
  }),
  /** 每卷一个目录：第1卷 / 第2卷… */
  volumePrefix: '第',
  volumeSuffix: '卷',
  /** 每卷里的卷纲目录 */
  volumeOutline: '卷纲',
  /** 每章一个目录，目录名 = `<章 id> <章名>` */
  chapterOutline: '章纲.md',
  chapterText: '正文.md',
})

/** 旧布局留下的目录名，迁移时认。 */
const LEGACY_CHAPTER_DIRS = ['chapters', '章节']
const LEGACY_CHAR_DIRS = ['人物']
const LEGACY_DOC_FILE = 'novel.json'
/** 旧设定目录名 → 新目录名（用户要求「势力」不是「势力设定」） */
const LEGACY_SETTING_NAMES = { 势力设定: '势力', 地点设定: '地点', 物品设定: '物品' }
/**
 * 短剧模式的资产目录。小说项目不该有它们，老书上留着的话迁移时清掉（只清空的）。
 * 与 core/store.js 的 PROJECT_SUBDIRS 同源，但这里不能 import 那个常量 ——
 * store.js 反过来 import 本模块，取值会撞上未初始化的绑定。
 */
const LEGACY_ASSET_DIRS = ['images', 'videos', 'audios', 'subtitles', 'versions', 'refs']

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

/**
 * 把标题变成能当文件名的样子。
 *
 * 不是「过滤掉非法字符」而是「换成空格再压空白」：`第一卷：风起` 直接删掉冒号会变成
 * `第一卷风起`，读起来像掉了个字；换成空格是 `第一卷 风起`，还是原话。
 *
 * 全角标点（：？！，、；）也一起换成空格 —— 它们在 Windows 上其实合法，但一本书的
 * 文件名里一半是半角空格、一半是全角冒号，看起来像两批文件拼起来的。统一成空格，
 * 顺序靠前缀数字，标题靠 front matter，文件名只负责「人能认出来是哪个」。
 */
export function safeName(raw, fallback = '未命名') {
  let t = String(raw ?? '')
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, ' ')
    .replace(/[：？！，、；【】《》「」『』（）]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  // Windows 不允许文件名以点或空格结尾（会静默去掉，然后路径对不上）
  t = t.replace(/[. ]+$/g, '')
  if (!t) t = fallback
  if (t.length > 60) t = t.slice(0, 60).trim()
  return t
}

/** 稳定的短 id：同一个文件名每次都得到同一个 id，手写的新文件也能被认领。 */
function hash6(s) {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(36).toUpperCase().padStart(6, '0').slice(-6)
}

function readText(f) {
  try {
    return fs.readFileSync(f, 'utf8')
  } catch {
    return null
  }
}

function writeAtomic(f, text) {
  fs.mkdirSync(path.dirname(f), { recursive: true })
  // 2026-12-06 审计：临时文件名带上 pid + 时间戳，避免两个窗口同时写同一份设定文件时
  // 互相搬走对方还没写完的半截内容（原来是固定的 `.tmp`）。
  const tmp = `${f}.tmp-${process.pid}-${Date.now().toString(36)}`
  fs.writeFileSync(tmp, text, 'utf8')
  fs.renameSync(tmp, f)
}

function mtimeMs(f) {
  try {
    return fs.statSync(f).mtimeMs
  } catch {
    return 0
  }
}

function listMd(dir) {
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => /\.md$/i.test(n))
      .sort((a, b) => a.localeCompare(b, 'zh'))
  } catch {
    return []
  }
}

function listDirs(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b, 'zh', { numeric: true }))
  } catch {
    return []
  }
}

function readJsonFile(f, fallback) {
  const t = readText(f)
  if (t === null) return fallback
  try {
    return JSON.parse(t)
  } catch {
    return fallback
  }
}

/**
 * 项目里有哪些卷 —— 只看磁盘上「第 N 卷」目录，再看 project.json 的 chapters.volume，
 * 取并集。这样新建一章 volume=2 时，即使目录还没建，写盘时也知道该建哪一卷。
 */
function volumeNumbers(projectId) {
  const root = novelRoot(projectId)
  const set = new Set([1])
  for (const name of listDirs(root)) {
    const m = /^第\s*(\d+)\s*卷$/.exec(name)
    if (m) set.add(Number(m[1]))
  }
  const p = readJsonFile(path.join(root, 'project.json'), {})
  for (const c of Array.isArray(p.chapters) ? p.chapters : []) {
    const v = Number(c.volume)
    if (v > 0) set.add(v)
  }
  return [...set].sort((a, b) => a - b)
}

/** project.json 里的章节卡（只读一份，写盘时用来定章名与卷号）。 */
function chaptersOf(projectId) {
  const p = readJsonFile(path.join(novelRoot(projectId), 'project.json'), {})
  return Array.isArray(p.chapters) ? p.chapters : []
}

const CN_DIGIT = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }

/** 「第 12 章」「第十二章」「一百零九」→ 数字；认不出返回 NaN。 */
export function chapterNoFromText(text) {
  const s0 = String(text || '').trim()
  const mAr = /第\s*(\d{1,6})\s*[章回话节]/.exec(s0)
  if (mAr) return Number(mAr[1])
  const m = /第\s*([零〇一二两三四五六七八九十百千]+)\s*[章回话节]/.exec(s0)
  const s = m ? m[1] : /^[零〇一二两三四五六七八九十百千]+$/.test(s0) ? s0 : ''
  if (!s) return Number.NaN
  let total = 0
  let number = 0
  for (const ch of s) {
    if (ch === '百') { total += (number || 1) * 100; number = 0 }
    else if (ch === '千') { total += (number || 1) * 1000; number = 0 }
    else if (ch === '十') { total += (number || 1) * 10; number = 0 }
    else number = CN_DIGIT[ch] ?? 0
  }
  const v = total + number
  return v > 0 ? v : Number.NaN
}

/**
 * 按标题找章纲该归到哪一章：先精确同名，再按「第 N 章」的序号对章名/位置，
 * 只有唯一命中才认（重名/撞号宁可不绑，留给用户手改）。
 */
export function matchChapterByTitle(chapters, title) {
  const list = Array.isArray(chapters) ? chapters : []
  const t = String(title || '').trim()
  if (!t) return null
  const exact = list.filter((c) => String(c.name || '').trim() === t)
  if (exact.length === 1) return exact[0]
  const no = chapterNoFromText(t)
  if (!Number.isFinite(no)) return null
  const hits = list.filter((c, i) => chapterNoFromText(c?.name) === no || i + 1 === no)
  return hits.length === 1 ? hits[0] : null
}

/* ------------------------------------------------------------------ *
 * front matter
 * ------------------------------------------------------------------ */

/** 拆出 `---` 包起来的那一段和正文。没有 front matter 就整份当正文。 */
export function splitFront(text) {
  const s = String(text ?? '')
  const strip = (b) =>
    // 两头对称：joinFront 会给非空正文补一个结尾换行（编辑器打开时不会顶到末尾），
    // 这里就去掉它，读回来的正文跟写进去的一模一样。
    // 用户手写的文件若在 front matter 后多留空行，也一并吃掉 —— 那段空白不是正文。
    b.replace(/^\r?\n+/, '').replace(/\r?\n$/, '')
  if (!s.startsWith('---')) return { meta: {}, body: strip(s) }
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?/.exec(s)
  if (!m) return { meta: {}, body: strip(s) }
  const meta = {}
  for (const line of m[1].split(/\r?\n/)) {
    const at = line.indexOf(':')
    if (at <= 0) continue
    const k = line.slice(0, at).trim()
    let v = line.slice(at + 1).trim()
    if (!k) continue
    if (v === 'true') v = true
    else if (v === 'false') v = false
    else if (/^-?\d+$/.test(v)) v = Number(v)
    else if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
      v = v.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, '\n')
    }
    meta[k] = v
  }
  return { meta, body: strip(s.slice(m[0].length)) }
}

/** 拼回 front matter + 正文。空值不写，免得文件里一堆 `subtitle: ""`。 */
export function joinFront(meta, body) {
  const lines = ['---']
  for (const [k, v] of Object.entries(meta || {})) {
    if (v === undefined || v === null || v === '') continue
    if (typeof v === 'boolean' || typeof v === 'number') lines.push(`${k}: ${v}`)
    else {
      const one = String(v).replace(/\r?\n/g, ' ').replace(/"/g, '\\"')
      lines.push(`${k}: "${one}"`)
    }
  }
  const tail = String(body ?? '').replace(/^\r?\n+/, '')
  // 一个字段都没有时不写那对 --- —— 空壳 front matter 在 Typora 里看着像坏文件，
  // 而且读回来时 meta 也是空的，写了等于白写。
  if (lines.length === 1) return tail + (tail && !tail.endsWith('\n') ? '\n' : '')
  lines.push('---', '')
  // 结尾留一个换行（编辑器打开时不会顶到文件末尾），开头**不留** ——
  // 读回来时正文第一个字就是正文，不用每处都 trim 一遍
  return lines.join('\n') + tail + (tail && !tail.endsWith('\n') ? '\n' : '')
}

/* ------------------------------------------------------------------ *
 * 目录
 * ------------------------------------------------------------------ */

export function novelRoot(projectId) {
  return projectPath(projectId)
}

export function detailDir(projectId) {
  return path.join(novelRoot(projectId), LAYOUT.detail)
}

export function detailFile(projectId) {
  return path.join(detailDir(projectId), LAYOUT.detailFile)
}

export function outlineDir(projectId) {
  return path.join(novelRoot(projectId), LAYOUT.outline)
}

/** 还没归到某一卷的卷纲（孤儿）。 */
export function volumeDir(projectId) {
  return path.join(outlineDir(projectId), LAYOUT.volume)
}

/** 还没归到某一章的章纲（孤儿）。 */
export function chapterOutlineDir(projectId) {
  return path.join(outlineDir(projectId), LAYOUT.chapterOutlineOrphan)
}

export function charactersDir(projectId) {
  return path.join(novelRoot(projectId), LAYOUT.characters)
}

/** 一个角色一个文件夹：角色/<角色名>/角色卡.md */
export function characterDir(projectId, name) {
  return path.join(charactersDir(projectId), safeName(name || '未命名角色', '未命名角色'))
}

export function characterFile(projectId, name) {
  return path.join(characterDir(projectId, name), LAYOUT.characterCard)
}

export function threadsDir(projectId) {
  return path.join(novelRoot(projectId), LAYOUT.threads)
}

export function libraryDir(projectId) {
  return path.join(novelRoot(projectId), LAYOUT.library)
}

export function settingDir(projectId, key) {
  const name = LAYOUT.settings[key] || key
  return path.join(novelRoot(projectId), LAYOUT.other, name)
}

/** 第 N 卷目录。 */
export function volumeDirOf(projectId, vol) {
  const n = Math.max(1, Number(vol) || 1)
  return path.join(novelRoot(projectId), `${LAYOUT.volumePrefix}${n}${LAYOUT.volumeSuffix}`)
}

/** 第 N 卷里的卷纲目录。 */
export function volumeOutlineDir(projectId, vol) {
  return path.join(volumeDirOf(projectId, vol), LAYOUT.volumeOutline)
}

/** 每章一个目录：第 N 卷/<章 id> <章名>。 */
/**
 * 从标题里认卷号：「第二卷 风起」「第3卷」「卷三」都认。
 *
 * 为什么需要：老书（和手写的卷纲）front matter 里没有 volume 字段，
 * 但人在标题里明明白白写了第几卷。不认它，那条卷纲就只能永远躺在
 * 大纲/卷纲/ 这个「没归属」的筐里 —— 归不了卷，也就进不了 第N卷/卷纲/。
 */
function volumeFromTitle(title) {
  const s = String(title || '')
  const cn = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 十二: 12 }
  let m = /第\s*(\d{1,3})\s*卷/.exec(s)
  if (m) return Number(m[1])
  m = /第\s*([一二三四五六七八九十]{1,3})\s*卷/.exec(s)
  if (m) return cn[m[1]] || 0
  m = /^卷\s*([一二三四五六七八九十]{1,3})/.exec(s)
  if (m) return cn[m[1]] || 0
  return 0
}

export function chapterFolder(projectId, vol, chapterId, name) {
  const id = String(chapterId || 'C01')
  return path.join(volumeDirOf(projectId, vol), `${id} ${safeName(name || id)}`)
}

/** 章纲文件 —— 和正文同一个章节文件夹。 */
export function chapterOutlineFile(projectId, vol, chapterId, name) {
  return path.join(chapterFolder(projectId, vol, chapterId, name), LAYOUT.chapterOutline)
}

/** 正文文件 —— 和章纲同一个章节文件夹。 */
export function chapterTextFile(projectId, vol, chapterId, name) {
  return path.join(chapterFolder(projectId, vol, chapterId, name), LAYOUT.chapterText)
}

/**
 * 某一段大纲（总纲/卷纲/章纲）的「孤儿」目录。总纲是单文件组，返回 null 让调用方走单文件分支。
 * 卷纲/章纲有归属的条目落在各自的卷/章文件夹里，这个目录只放还没归属的。
 */
export function outlineSegDir(projectId, key) {
  if (key === 'volume') return volumeDir(projectId)
  if (key === 'chapter') return chapterOutlineDir(projectId)
  return null
}

/* ------------------------------------------------------------------ *
 * 建目录 / 迁移
 * ------------------------------------------------------------------ */

/**
 * 把新布局的目录都建出来。
 *
 * 空目录也建 —— 用户在资源管理器里打开项目，应该一眼看到「这本书有哪几块」，
 * 而不是对着一个空文件夹猜大纲该建在哪。
 */
export function ensureLayout(projectId) {
  const root = novelRoot(projectId)
  const dirs = [
    detailDir(projectId),
    outlineDir(projectId),
    volumeDir(projectId),
    chapterOutlineDir(projectId),
    charactersDir(projectId),
    threadsDir(projectId),
    libraryDir(projectId),
    ...Object.keys(LAYOUT.settings).map((k) => settingDir(projectId, k)),
  ]
  for (const d of [root, ...dirs]) {
    try {
      fs.mkdirSync(d, { recursive: true })
    } catch (e) {
      console.error('[novel-fs] 建目录失败', d, e?.message || e)
    }
  }
  // 每卷、每章也先建出来：新建一本书打开资源管理器就能看到「第1卷/卷纲」「第1卷/C01 第 1 章」，
  // 而不是等第一次写字才长出来。已经存在的章节卡片一个不漏（含用户改过卷号的）。
  try {
    for (const vol of volumeNumbers(projectId)) {
      fs.mkdirSync(volumeOutlineDir(projectId, vol), { recursive: true })
    }
    for (const c of chaptersOf(projectId)) {
      fs.mkdirSync(chapterFolder(projectId, c.volume, c.id, c.name), { recursive: true })
    }
  } catch (e) {
    console.error('[novel-fs] 建卷/章目录失败', e?.message || e)
  }
}

/**
 * 从旧布局搬过来。幂等：找不到旧东西就什么都不做。
 *
 * 旧布局有三代：
 *   A. novel.json 装全部设定 + chapters/C01.md
 *   B. 本书详情.md + 大纲/ + 卷纲/ + 章节/C01.md + 章节/章纲/… + 人物/主要角色|次要角色/…
 *   C. 现在这套：本书详情/ + 角色/<名>/ + 第N卷/<章>/…
 *
 * 迁移只搬文件，不改内容；搬完把旧目录整空后删掉。出错就留在原地，不阻止任何功能。
 * 返回做过什么，调用方可以据此提示用户。
 */
export function migrateLayout(projectId) {
  const root = novelRoot(projectId)
  const done = { chapters: 0, doc: false, moved: 0 }
  if (!root || !fs.existsSync(root)) return done

  const moveFile = (from, to) => {
    try {
      if (!fs.existsSync(from)) return false
      const cur = readText(to)
      if (cur !== null) {
        // 目标已存在：内容一样就当搬过了，不一样就留两份（to 前面加 .dup）
        if (cur === readText(from)) {
          fs.unlinkSync(from)
          return true
        }
        fs.renameSync(to, `${to}.dup`)
      }
      fs.mkdirSync(path.dirname(to), { recursive: true })
      fs.renameSync(from, to)
      done.moved++
      return true
    } catch (e) {
      console.error('[novel-fs] 搬迁失败', from, e?.message || e)
      return false
    }
  }

  // ② 本书详情.md → 本书详情/本书详情.md
  moveFile(path.join(root, '本书详情.md'), detailFile(projectId))

  // ① novel.json → 一堆 .md（只有完全没有新文件时才做，避免覆盖用户已经写的东西）
  // 判据只看大纲/设定有没有东西：详情文件刚被 ② 搬好，它存在不代表纲也搬过
  // （老用户可能手改过 本书详情.md，纲却还只存在于 novel.json 里）。
  const docFile = path.join(root, LEGACY_DOC_FILE)
  const seeded = readDocFiles(projectId)
  const already =
    listMd(outlineDir(projectId)).length > 0 ||
    Object.values(seeded.settings || {}).some((list) => (list || []).length > 0)
  if (fs.existsSync(docFile) && !already) {
    const raw = readText(docFile)
    if (raw) {
      try {
        const doc = JSON.parse(raw)
        // 详情以「刚搬过来的那份 .md」为准：novel.json 是更早的版本，
        // 它的 detail 往往是空的或过时的，不能反过来盖掉用户手改过的详情。
        const keepDetail = fs.existsSync(detailFile(projectId)) ? readDetail(projectId) : null
        // 详情合并：JSON 里的字段打底，刚搬来的 .md 盖在上面（非空才算）
        const mergedDetail = { ...(doc.detail || {}) }
        for (const [k, v] of Object.entries(keepDetail || {})) if (String(v || '').trim()) mergedDetail[k] = v
        writeDocFiles(projectId, { ...doc, detail: mergedDetail })
        done.doc = true
        try {
          fs.renameSync(docFile, `${docFile}.migrated`)
        } catch {
          /* 改不了名不影响数据已经搬过去 */
        }
      } catch (e) {
        console.error('[novel-fs] novel.json 迁移失败，保持原样', e?.message || e)
      }
    }
  }

  // ③ 章节/C01.md + 章节/章纲/… → 第1卷/<id> <名>/正文.md + 章纲.md
  const chapters = chaptersOf(projectId)
  const byId = new Map(chapters.map((c) => [String(c.id), c]))
  const nameOf = (id, fallback) => String(byId.get(id)?.name || fallback || id)
  const volOf = (id) => Number(byId.get(id)?.volume) || 1

  for (const legacy of LEGACY_CHAPTER_DIRS) {
    const old = path.join(root, legacy)
    if (!fs.existsSync(old)) continue
    // 正文：C01.md
    for (const name of listMd(old)) {
      const id = name.replace(/\.md$/i, '')
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) continue
      if (moveFile(path.join(old, name), chapterTextFile(projectId, volOf(id), id, nameOf(id)))) done.chapters++
    }
    // 章纲：章节/章纲/*.md，靠 front matter 的 chapter 认领；认不出就按顺序对到章节上
    const oldOutline = path.join(old, '章纲')
    if (fs.existsSync(oldOutline)) {
      let seq = 0
      for (const name of listMd(oldOutline)) {
        const text = readText(path.join(oldOutline, name))
        const { meta } = splitFront(text || '')
        let id = String(meta.chapter || '').trim()
        if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) {
          id = String(chapters[seq]?.id || '')
          seq++
        }
        if (!id) continue
        moveFile(path.join(oldOutline, name), chapterOutlineFile(projectId, volOf(id), id, nameOf(id)))
      }
      try {
        if (!fs.readdirSync(oldOutline).length) fs.rmdirSync(oldOutline)
      } catch {
        /* 留就留着 */
      }
    }
    try {
      if (!fs.readdirSync(old).length) fs.rmdirSync(old)
    } catch {
      /* 留就留着 */
    }
  }

  // ④ 卷纲/*.md → 第N卷/卷纲/（有 volume 字段就归卷，没有就留在 大纲/卷纲/）
  const oldVolume = path.join(root, '卷纲')
  if (fs.existsSync(oldVolume)) {
    for (const name of listMd(oldVolume)) {
      const text = readText(path.join(oldVolume, name))
      const { meta } = splitFront(text || '')
      const vol = Number(meta.volume) || 0
      const to = vol > 0 ? path.join(volumeOutlineDir(projectId, vol), name) : path.join(volumeDir(projectId), name)
      moveFile(path.join(oldVolume, name), to)
    }
    try {
      if (!fs.readdirSync(oldVolume).length) fs.rmdirSync(oldVolume)
    } catch {
      /* 留就留着 */
    }
  }

  // ⑤ 人物/主要角色|次要角色/*.md → 角色/<角色名>/角色卡.md
  for (const legacy of LEGACY_CHAR_DIRS) {
    const old = path.join(root, legacy)
    if (!fs.existsSync(old)) continue
    for (const sub of listDirs(old)) {
      const dir = path.join(old, sub)
      for (const name of listMd(dir)) {
        const text = readText(path.join(dir, name))
        const { meta } = splitFront(text || '')
        const person = String(meta.title || name.replace(/\.md$/i, '').replace(/^\d+[-_.、 ]*/, '')).trim()
        // 角色文件以 project.characters 为准；名字取自 front matter 的 title
        moveFile(path.join(dir, name), characterFile(projectId, person))
      }
      try {
        if (!fs.readdirSync(dir).length) fs.rmdirSync(dir)
      } catch {
        /* 留就留着 */
      }
    }
    try {
      if (!fs.readdirSync(old).length) fs.rmdirSync(old)
    } catch {
      /* 留就留着 */
    }
  }

  // ⑥ 其他/势力设定|地点设定|物品设定 → 其他/势力|地点|物品
  for (const [from, to] of Object.entries(LEGACY_SETTING_NAMES)) {
    const a = path.join(root, LAYOUT.other, from)
    const b = path.join(root, LAYOUT.other, to)
    if (!fs.existsSync(a)) continue
    for (const name of fs.readdirSync(a)) moveFile(path.join(a, name), path.join(b, name))
    try {
      if (!fs.readdirSync(a).length) fs.rmdirSync(a)
    } catch {
      /* 留就留着 */
    }
  }

  // ⑦ 清掉短剧那六个空壳目录
  // 老书都是走 createProject 建的，那时候两种模式共用 PROJECT_SUBDIRS，所以
  // images/videos/audios/subtitles/versions/refs 都建过。现在小说项目不再建它们，
  // 但老书身上还留着 —— 用户打开文件夹会看到六个空的「图片」「视频」，然后怀疑
  // 自己点错了模式。只删空目录：真放了文件的（早期试验留下过截图）一律不碰。
  for (const legacy of LEGACY_ASSET_DIRS) {
    const d = path.join(root, legacy)
    try {
      if (!fs.existsSync(d)) continue
      if (fs.readdirSync(d).length === 0) fs.rmdirSync(d)
    } catch {
      /* 删不掉就留着，不影响任何功能 */
    }
  }
  return done
}

/* ------------------------------------------------------------------ *
 * 读一组条目
 * ------------------------------------------------------------------ */

/**
 * 读一个目录下的全部 .md，每条一个条目。
 *
 * `_file` 是当前文件名，写回时用来判断「要不要改名」；对外的条目对象上不该有它，
 * 所以返回前会由调用方决定去留（这里留着，因为 writeGroup 要用）。
 */
function readGroup(dir, prefix, extraKeys = []) {
  const out = []
  for (const name of listMd(dir)) {
    const text = readText(path.join(dir, name))
    if (text === null) continue
    const { meta, body } = splitFront(text)
    const stem = name.replace(/\.md$/i, '').replace(/^\d+[-_.、 ]*/, '').trim() || '（未命名）'
    const item = {
      id: String(meta.id || `${prefix}${hash6(name)}`),
      title: String(meta.title ?? stem).trim() || stem,
      body: body.replace(/^\r?\n/, ''),
      done: meta.done === true,
      updatedAt: meta.updated ? Date.parse(meta.updated) || 0 : Math.round(mtimeMs(path.join(dir, name))),
      _file: name,
    }
    for (const k of extraKeys) {
      if (meta[k] !== undefined && meta[k] !== '') item[k] = meta[k]
    }
    out.push(item)
  }
  return out
}

/* ------------------------------------------------------------------ *
 * 写一组条目
 * ------------------------------------------------------------------ */

/**
 * 把一组条目写回目录。
 *
 * 三个阶段，为了不互相踩：
 *   A. 文件名变了（顺序变了、标题改了）的先改名成 .pending-<id>.md 让位；
 *   B. 按目标文件名写（内容没变就不写，避免每次保存都把全部文件 mtime 刷一遍）；
 *   C. 清掉 .pending-* 和已经不在列表里的孤儿文件。
 *
 * 为什么要 A 这一步：两章交换顺序时，直接改名会撞上对方还在用的文件名。
 * 先把要动的都挪开，就不会撞。
 */
function writeGroup(dir, entries, prefix, extraOf) {
  fs.mkdirSync(dir, { recursive: true })
  const existing = new Map() // id -> 当前文件名
  for (const name of listMd(dir)) {
    const text = readText(path.join(dir, name))
    if (text === null) continue
    const { meta } = splitFront(text)
    const id = String(meta.id || `${prefix}${hash6(name)}`)
    existing.set(id, name)
  }

  const target = new Map() // id -> 目标文件名
  const used = new Set()
  entries.forEach((it, i) => {
    let name = `${String(i + 1).padStart(2, '0')}-${safeName(it.title)}.md`
    // 极端情况：两条同名同序（理论上不会，但 safeName 会截断，可能撞）
    let n = 2
    while (used.has(name.toLowerCase())) {
      name = `${String(i + 1).padStart(2, '0')}-${safeName(it.title)} (${n++}).md`
    }
    used.add(name.toLowerCase())
    target.set(it.id, name)
  })

  // A. 让位
  const pending = new Map() // id -> .pending 文件名
  for (const [id, cur] of existing) {
    const want = target.get(id)
    if (want === cur) continue // 位置没变，不用挪
    const tmp = `.pending-${id}.md`
    try {
      fs.renameSync(path.join(dir, cur), path.join(dir, tmp))
      pending.set(id, tmp)
    } catch (e) {
      console.error('[novel-fs] 让位改名失败', cur, e?.message || e)
    }
  }

  // B. 写
  entries.forEach((it, i) => {
    const name = target.get(it.id)
    const file = path.join(dir, name)
    const meta = { id: it.id, title: it.title, done: it.done === true }
    if (it.updatedAt) meta.updated = new Date(it.updatedAt).toISOString()
    if (extraOf) Object.assign(meta, extraOf(it, i) || {})
    const text = joinFront(meta, it.body || '')
    const cur = readText(file)
    if (cur === text) return // 一个字都没变，别碰 mtime
    writeAtomic(file, text)
  })

  // C. 清
  for (const [, tmp] of pending) {
    try {
      fs.unlinkSync(path.join(dir, tmp))
    } catch {
      /* 已经没了 */
    }
  }
  for (const [id, cur] of existing) {
    if (target.has(id)) continue
    try {
      fs.unlinkSync(path.join(dir, cur))
    } catch {
      /* 已经没了 */
    }
  }
}

/* ------------------------------------------------------------------ *
 * 本书详情
 * ------------------------------------------------------------------ */

const DETAIL_LONG = [
  ['logline', '一句话简介'],
  ['synopsis', '详细简介'],
  ['sellpoint', '卖点'],
  ['note', '备注'],
]

const DETAIL_SHORT = ['title', 'subtitle', 'genre', 'style', 'audience', 'length', 'person', 'pov', 'tone', 'refs']

export function readDetail(projectId) {
  const text = readText(detailFile(projectId))
  if (text === null) return {}
  const { meta, body } = splitFront(text)
  const out = {}
  for (const k of DETAIL_SHORT) if (meta[k] !== undefined) out[k] = meta[k]
  // 正文按 `## 小标题` 分段。不认识的段也留着（用户自己加的小节不该被吃掉）
  let cur = ''
  const buf = {}
  for (const line of String(body).split(/\r?\n/)) {
    const m = /^##\s+(.+?)\s*$/.exec(line)
    if (m) {
      cur = m[1].trim()
      if (!buf[cur]) buf[cur] = []
      continue
    }
    if (!cur) continue
    buf[cur].push(line)
  }
  for (const [key, label] of DETAIL_LONG) {
    const lines = buf[label]
    if (lines) out[key] = lines.join('\n').trim()
  }
  return out
}

export function writeDetail(projectId, detail) {
  const d = detail && typeof detail === 'object' ? detail : {}
  const meta = {}
  for (const k of DETAIL_SHORT) if (d[k]) meta[k] = d[k]
  const parts = []
  for (const [key, label] of DETAIL_LONG) {
    const v = String(d[key] ?? '').trim()
    if (!v) continue
    parts.push(`## ${label}\n\n${v}`)
  }
  const text = joinFront(meta, parts.join('\n\n') + (parts.length ? '\n' : ''))
  const file = detailFile(projectId)
  if (readText(file) === text) return
  writeAtomic(file, text)
}

/* ------------------------------------------------------------------ *
 * 读整份文档
 * ------------------------------------------------------------------ */

/**
 * 读出整份「大纲 + 设定 + 详情」。
 *
 *   · 总纲：大纲/*.md 一组条目（它本来就是「很多条一句话」，不是单文件）
 *   · 卷纲：各卷 第N卷/卷纲/*.md + 还没归属的 大纲/卷纲/*.md
 *   · 章纲：各章 第N卷/<章>/章纲.md（一节正文，一条条目）+ 还没归属的 大纲/章纲/*.md
 *
 * 归属靠条目上的 volume / chapter 字段表达，界面上看不见这两个字段 ——
 * 用户只管在「大纲 → 章纲」里写，写到哪一章由章节的归属决定。
 */
export function readDocFiles(projectId) {
  const master = readGroup(outlineDir(projectId), 'MAS')

  const chapters = chaptersOf(projectId)
  const byId = new Map(chapters.map((c) => [String(c.id), c]))

  const volume = readGroup(volumeDir(projectId), 'VOL').map((it) => {
    const v = Number(it.volume) || volumeFromTitle(it.title)
    return { ...it, volume: v > 0 ? v : 0 }
  })
  const chapter = []
  for (const vol of volumeNumbers(projectId)) {
    for (const name of listMd(volumeOutlineDir(projectId, vol))) {
      const text = readText(path.join(volumeOutlineDir(projectId, vol), name))
      if (text === null) continue
      const { meta, body } = splitFront(text)
      const stem = name.replace(/\.md$/i, '').replace(/^\d+[-_.、 ]*/, '').trim()
      volume.push({
        id: String(meta.id || `VOL${hash6(name)}`),
        title: String(meta.title ?? stem).trim() || stem,
        body: body.replace(/^\r?\n/, ''),
        done: meta.done === true,
        updatedAt: meta.updated ? Date.parse(meta.updated) || 0 : Math.round(mtimeMs(path.join(volumeOutlineDir(projectId, vol), name))),
        volume: vol,
        _file: name,
      })
    }
  }
  for (const vol of volumeNumbers(projectId)) {
    for (const dirName of listDirs(volumeDirOf(projectId, vol))) {
      const m = /^([A-Za-z0-9_-]{1,32})\s/.exec(dirName)
      const id = m ? m[1] : ''
      if (!id || !byId.has(id)) continue
      const f = path.join(volumeDirOf(projectId, vol), dirName, LAYOUT.chapterOutline)
      const text = readText(f)
      if (text === null) continue
      const { meta, body } = splitFront(text)
      const c = byId.get(id)
      chapter.push({
        id: String(meta.id || `CH${id}`),
        title: String(meta.title || c.name || id),
        body: body.replace(/^\r?\n/, ''),
        done: meta.done === true,
        updatedAt: meta.updated ? Date.parse(meta.updated) || 0 : Math.round(mtimeMs(f)),
        chapter: id,
        volume: vol,
      })
    }
  }
  for (const it of readGroup(chapterOutlineDir(projectId), 'CH', ['chapter'])) {
    chapter.push({ ...it, volume: Number(it.volume) || 0 })
  }

  const settings = {}
  for (const key of Object.keys(LAYOUT.settings)) {
    settings[key] = readGroup(settingDir(projectId, key), 'SET')
  }
  return {
    detail: readDetail(projectId),
    outline: { master, volume, chapter },
    settings,
  }
}

/** 写回整份文档。逐组走 writeGroup，未变的文件不碰。 */
export function writeDocFiles(projectId, doc) {
  const d = doc && typeof doc === 'object' ? doc : {}
  writeDetail(projectId, d.detail || {})
  const outline = d.outline || {}
  writeGroup(outlineDir(projectId), Array.isArray(outline.master) ? outline.master : [], 'MAS')

  // 卷纲：按 volume 归卷；volume<=0 的留在 大纲/卷纲/
  const volAll = Array.isArray(outline.volume) ? outline.volume : []
  const volBy = new Map()
  for (const it of volAll) {
    const v = Number(it.volume) || 0
    if (!volBy.has(v)) volBy.set(v, [])
    volBy.get(v).push(it)
  }
  writeGroup(volumeDir(projectId), volBy.get(0) || [], 'VOL')
  for (const [v, list] of volBy) {
    if (v <= 0) continue
    writeGroup(volumeOutlineDir(projectId, v), list, 'VOL', () => ({ volume: v }))
  }

  // 章纲：有 chapter 的写进那一章的文件夹；没有的留在 大纲/章纲/
  // 没有 chapter 字段的条目先按标题/章序号自动认领到章节（保存章纲时绑对 chapter）。
  const chAll = Array.isArray(outline.chapter) ? outline.chapter : []
  const orphan = []
  const chapters = chaptersOf(projectId)
  const byId = new Map(chapters.map((c) => [String(c.id), c]))
  for (const it of chAll) {
    if (String(it.chapter || '').trim()) continue
    const matched = matchChapterByTitle(chapters, it.title)
    if (matched) it.chapter = String(matched.id)
  }
  for (const it of chAll) {
    const id = String(it.chapter || '').trim()
    const c = byId.get(id)
    if (!id || !c) {
      orphan.push(it)
      continue
    }
    const vol = Number(c.volume) || Number(it.volume) || 1
    const f = chapterOutlineFile(projectId, vol, id, c.name)
    const meta = { id: String(it.id || `CH${id}`), title: String(it.title || c.name || id), done: it.done === true }
    if (it.updatedAt) meta.updated = new Date(it.updatedAt).toISOString()
    meta.chapter = id
    const text = joinFront(meta, it.body || '')
    if (readText(f) !== text) writeAtomic(f, text)
  }
  writeGroup(chapterOutlineDir(projectId), orphan, 'CH', (it) => (it.chapter ? { chapter: it.chapter } : {}))

  // 清掉「条目被删了、章纲.md 还挂在章节文件夹里」的残留 —— 不清的话下次读盘
  // 又把它读回来，用户会以为删了又自己长出来了。
  const keep = new Set(chAll.map((it) => String(it.chapter || '').trim()).filter(Boolean))
  for (const c of chapters) {
    if (keep.has(String(c.id))) continue
    const f = chapterOutlineFile(projectId, Number(c.volume) || 1, c.id, c.name)
    try {
      if (fs.existsSync(f)) fs.unlinkSync(f)
    } catch {
      /* 删不掉就算了，不影响别的 */
    }
  }

  const settings = d.settings || {}
  for (const key of Object.keys(LAYOUT.settings)) {
    writeGroup(settingDir(projectId, key), Array.isArray(settings[key]) ? settings[key] : [], 'SET')
  }
}

/* ------------------------------------------------------------------ *
 * 人物镜像
 * ------------------------------------------------------------------ */

/** 角色文件里按 `## 小标题` 分的字段。顺序就是文件里的顺序。 */
const CHAR_FIELDS = [
  // 角色卡表单（用户 m36617 给的版式）新增的几块，顺序就是文件里的顺序。
  ['aliases', '别名'],
  ['gender', '性别'],
  ['tags', '标签'],
  ['background', '背景'],
  ['bio', '人物小传'],
  ['quotes', '台词'],
  ['identity', '身份'],
  ['personality', '性格'],
  ['speakingStyle', '说话方式'],
  ['goal', '想要什么'],
  ['fear', '怕什么'],
  ['arc', '弧光'],
  ['relations', '关系'],
  ['look', '外貌'],
  ['outfit', '服装'],
  ['props', '随身物'],
]

/** 这几项在 project.json 里是数组，落到 md 里一行一个。 */
const ARRAY_CHAR_FIELDS = new Set(['relations', 'aliases', 'tags'])

/** project.json 的 mtime —— 人物镜像文件的 mtime 会被设成它。 */
function projectJsonMtime(projectId) {
  return mtimeMs(path.join(novelRoot(projectId), 'project.json'))
}

/**
 * 把角色写成人能读的文件：一个角色一个文件夹，里面一张 角色卡.md。
 *
 * 文件夹名就是角色名（safeName 洗过）。角色改名时，旧文件夹要跟着删 ——
 * 不删的话 角色/ 下会同时出现「沈月」和「沈月月」两个文件夹，用户以为多了个人。
 *
 * 写完之后把文件 mtime 设成 project.json 的 mtime：这样「文件比 project.json 新」
 * 这个判据只在用户真的动过文件时才成立。
 */
export function writeCharacters(projectId, characters) {
  const list = Array.isArray(characters) ? characters : []
  const stamp = projectJsonMtime(projectId) || Date.now()
  const root = charactersDir(projectId)
  fs.mkdirSync(root, { recursive: true })

  const wantDirs = new Set(list.map((c) => safeName(c.name || c.id)))
  // 清掉已经不属于任何一个角色的文件夹（只删里面只有 角色卡.md 的那些，用户自己塞了东西就不动）
  for (const dirName of listDirs(root)) {
    if (wantDirs.has(dirName)) continue
    const dir = path.join(root, dirName)
    const files = (() => {
      try {
        return fs.readdirSync(dir)
      } catch {
        return []
      }
    })()
    const onlyCard = files.length === 0 || (files.length === 1 && files[0] === LAYOUT.characterCard)
    if (!onlyCard) continue
    try {
      for (const f of files) fs.unlinkSync(path.join(dir, f))
      fs.rmdirSync(dir)
    } catch {
      /* 删不掉就留着，不影响功能 */
    }
  }

  for (const c of list) {
    const meta = { id: c.id, title: c.name || c.id, role: c.role || '' }
    if (c.form) meta.form = c.form
    if (c.formLabel) meta.formLabel = c.formLabel
    const parts = []
    for (const [key, label] of CHAR_FIELDS) {
      let v = c[key]
      if (ARRAY_CHAR_FIELDS.has(key)) {
        v = Array.isArray(v) ? v.map((r) => (typeof r === 'string' ? r : r?.name || '')).filter(Boolean).join('\n') : v
      }
      const s = String(v ?? '').trim()
      if (s) parts.push(`## ${label}\n\n${s}`)
    }
    const text = joinFront(meta, parts.join('\n\n') + (parts.length ? '\n' : ''))
    const file = characterFile(projectId, c.name || c.id)
    if (readText(file) !== text) writeAtomic(file, text)
    try {
      const t = new Date(stamp)
      fs.utimesSync(file, t, t)
    } catch {
      /* 文件系统不支持就算了 */
    }
  }
}

/**
 * 从角色目录读回角色，只收「比 project.json 更新」的那些。
 *
 * 判据是 mtime，因为 writeCharacters 把镜像文件的 mtime 对齐到了 project.json ——
 * 只有用户真的在外部编辑器里保存过，文件才会显得更新。
 *
 * 返回 { chars, changed }，changed 是真正被外部改过的 id 列表。
 */
export function readCharacterOverrides(projectId, characters) {
  const list = Array.isArray(characters) ? characters : []
  const base = projectJsonMtime(projectId)
  const changed = []
  const out = list.map((c) => ({ ...c }))
  const byId = new Map(out.map((c) => [c.id, c]))

  const root = charactersDir(projectId)
  for (const dirName of listDirs(root)) {
    const file = path.join(root, dirName, LAYOUT.characterCard)
    const mt = mtimeMs(file)
    // 比 project.json 新 2 秒以上才算外部改过（文件系统时间精度 + 写盘顺序留点余量）
    if (base && mt <= base + 2000) continue
    const text = readText(file)
    if (text === null) continue
    const { meta, body } = splitFront(text)
    const id = String(meta.id || '')
    const cur = id ? byId.get(id) : null
    if (!cur) continue // 认不出是谁的，不瞎猜
    const patch = {}
    const buf = {}
    let key = ''
    for (const line of String(body).split(/\r?\n/)) {
      const m = /^##\s+(.+?)\s*$/.exec(line)
      if (m) {
        key = m[1].trim()
        buf[key] = []
        continue
      }
      if (key) buf[key].push(line)
    }
    for (const [k, label] of CHAR_FIELDS) {
      if (!buf[label]) continue
      const v = buf[label].join('\n').trim()
      patch[k] = ARRAY_CHAR_FIELDS.has(k) ? v.split('\n').map((s) => s.trim()).filter(Boolean) : v
    }
    if (meta.title && meta.title !== cur.name) patch.name = meta.title
    Object.assign(cur, patch)
    changed.push(cur.id)
  }
  return { chars: out, changed }
}