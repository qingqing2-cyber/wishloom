/**
 * 小说模式的手稿 —— 一章一个文件夹，里面一张章纲、一份正文。
 *
 * 为什么不把正文塞进 project.json：
 *   一本 30 万字的小说，全塞进去 project.json 就是 1MB 级的 JSON，
 *   而 writeProject 是「改一个字就整份重写」。改成每章一个文件夹之后：
 *     · 写一章只动那一章的 正文.md，其余章节一个字节都不碰；
 *     · 用户在资源管理器里能直接看到、直接改、直接备份；
 *     · project.json 只留元信息（章名、字数、状态、在第几卷），小、快、不容易写坏。
 *
 * 目录布局（2026-12-02 第二次改，按用户给的清单）：
 *
 *   <项目>/第1卷/C01 第 1 章/正文.md
 *   <项目>/第1卷/C01 第 1 章/章纲.md
 *
 * 章纲和正文同一个文件夹：章纲是「第 3 章的纲」，它天生属于第 3 章。分开放的话，
 * 改章名要改两个地方，删一章要记得删两处；放在一起，点开这一章就看到了它的纲。
 *
 * 卷号存在 project.json 的章节卡上（chapters[].volume，默认 1）。文件夹跟着卷号走，
 * manuscript 只负责「按章节卡找到那个文件夹」，不自己决定卷。
 *
 * 旧的 chapters/、章节/ 目录由 core/novel-fs.js 的 migrateLayout 搬过来，这里只认新布局。
 *
 * 章节正文的权威来源永远是磁盘上的 .md 文件，不是内存里的字符串。
 * 所以这里每个读函数都真的去读盘 —— 用户可能在外部编辑器里改过。
 */
import fs from 'node:fs'
import path from 'node:path'
import { projectPath, readProject, writeProject, loadConfig } from './store.js'
import * as novelFs from './novel-fs.js'
import * as blueprint from './blueprint.js'
import * as novelDoc from './novel-doc.js'
import { allocateChapterId, reserveChapterIds, chapterPosition, assertChapterName, CHAPTER_ORDER_NOTE } from './chapter-identity.js'

/** 章节 id 只允许 C01 / C02 这种形状，防止拼路径时跑出项目目录。 */
function safeChapterId(raw) {
  const s = String(raw ?? '').trim()
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(s)) throw new Error(`非法的章节 id：${s || '(空)'}`)
  return s
}

/**
 * 按章节卡找它那一章的文件夹；卡片不见了就按「第 1 卷、名字就是 id」兜底。
 *
 * 第三个参数 project 是「已经读好的项目档案」，给批量的调用方用。
 * 2026-12-06 审计：listManuscript 列 108 章时，每一章都自己 readProject 一次，
 * 也就是把 7.6MB 的 project.json 从头解析 108 遍 —— 实测 25 秒、界面假死。
 * 已经把档案读在手上的调用方把它传进来，就只读一遍。
 */
function folderOf(projectId, chapterId, project) {
  const id = safeChapterId(chapterId)
  const p = project || readProject(projectId)
  const card = (p.chapters || []).find((c) => c.id === id)
  return {
    vol: Number(card?.volume) || 1,
    name: String(card?.name || id),
    folder: novelFs.chapterFolder(projectId, Number(card?.volume) || 1, id, card?.name || id),
  }
}

function chapterFile(projectId, chapterId, project) {
  const f = folderOf(projectId, chapterId, project)
  return path.join(f.folder, novelFs.LAYOUT.chapterText)
}

/**
 * 一章正文文件的绝对路径（带项目对象时不用重新读 project.json）。
 * 给 Agent 跑去 AI 味 / 字数脚本时当参数用（2026-12-18）。
 */
export function chapterFilePath(projectId, chapterId, project) {
  return chapterFile(projectId, chapterId, project)
}

function outlineFile(projectId, chapterId, project) {
  const f = folderOf(projectId, chapterId, project)
  return path.join(f.folder, novelFs.LAYOUT.chapterOutline)
}

/** 中文字数：去掉空白后按字符数算（英文单词也按字符算，够用了）。 */
export function countChars(text) {
  const s = String(text ?? '')
  let n = 0
  for (const ch of s) {
    if (!/\s/.test(ch)) n++
  }
  return n
}

/** 段落数：空行分隔的非空块。 */
export function countParagraphs(text) {
  return String(text ?? '')
    .split(/\r?\n\s*\r?\n/)
    .filter((s) => s.trim()).length
}

/** 对话行数：以引号开头的段，或者含「…」引号对的段。粗略但够用。 */
export function countDialogue(text) {
  const s = String(text ?? '')
  const m = s.match(/[“"「][^”"」\r\n]{1,400}[”"」]/g)
  return m ? m.length : 0
}

/** 一章的体检数字，界面上直接显示，也进 project.json 的 chars 字段。 */
export function chapterStats(text) {
  const s = String(text ?? '')
  return {
    chars: countChars(s),
    paragraphs: countParagraphs(s),
    dialogue: countDialogue(s),
  }
}

/** 当前全局小说设置中的单章目标，和提示词使用同一份配置与夹取范围。 */
export function targetChapterChars(config = loadConfig()) {
  const raw = Number(config?.writing?.wordsPerChapter)
  const target = Number.isFinite(raw) && raw !== 0 ? raw : 2200
  return Math.max(300, Math.min(20000, Math.floor(target)))
}

/** 模型正文的硬性下限检查；手工编辑/导入仍可保存短章。 */
export function validateChapterLength(text, target = targetChapterChars()) {
  const floor = Math.max(0, Math.floor(Number(target) || 0))
  const chars = countChars(text)
  return { chars, target: floor, missing: Math.max(0, floor - chars), ok: chars >= floor }
}

export function assertChapterLength(text, target = targetChapterChars()) {
  const result = validateChapterLength(text, target)
  if (!result.ok) {
    throw new Error(`章节正文字数不足：当前 ${result.chars} 字，目标至少 ${result.target} 字，还差 ${result.missing} 字。系统已拒绝保存，请重写后再提交。`)
  }
  return result
}

/**
 * 读一章正文。
 *
 * 2026-12-06 审计：原来任何异常都返回 ''，于是「文件读不出来」（权限、磁盘、
 * 被别的程序锁住）和「这一章本来就是空的」变成同一件事 —— 用户看到空白，
 * 以为没内容，往里写点东西保存，原来那一章就被空白盖掉了。
 * 现在区分开：文件不存在 = 真的还没写（返回 ''）；文件在但读失败 = 抛出去，
 * 让界面明确说「这一章的文件读不出来」，不要给人一个可写的空壳。
 */
export function readChapterText(projectId, chapterId, project) {
  const f = chapterFile(projectId, chapterId, project)
  try {
    return fs.readFileSync(f, 'utf8')
  } catch (e) {
    if (e?.code !== 'ENOENT') throw e
    // 2026-12-06 审计（R124）：原来这里 ENOENT 就直接返回空串。
    // 但「正文」有两个存放处 —— 章节文件夹里的 正文.md，和 project.json 里
    // 章节卡的 source 字段（导入拆章、从短剧项目识别回来都是写卡片）。
    // 只有卡片、还没落成文件时，编辑器打开是**空白页**、导出整本是**空书**，
    // 而侧栏明明显示着「2700 字」—— 用户会以为正文丢了。
    // 文件不在就拿卡片里那份顶上；两边都没有才是真的空。
    try {
      const p = project || readProject(projectId)
      const card = (p.chapters || []).find((c) => c.id === safeChapterId(chapterId))
      if (card && typeof card.source === 'string') return card.source
    } catch { /* 连项目都读不出来时，就当它是空章 */ }
    return ''
  }
}

export function hasChapterText(projectId, chapterId, project) {
  try {
    if (fs.statSync(chapterFile(projectId, chapterId, project)).isFile()) return true
  } catch {
    /* 文件不在，看卡片里有没有兜底正文 */
  }
  try {
    const p = project || readProject(projectId)
    const card = (p.chapters || []).find((c) => c.id === safeChapterId(chapterId))
    return Boolean(card && typeof card.source === 'string' && card.source.trim())
  } catch {
    return false
  }
}

/**
 * 一章正文的实际磁盘信息：文件存在性 + 现算字数；文件不在时退回卡片里的 source。
 * 列表类接口用它校准字数，避免外部改了 正文.md 之后列表还显示旧字数。
 */
export function chapterTextInfo(projectId, chapterId, project) {
  const f = chapterFile(projectId, chapterId, project)
  try {
    const text = fs.readFileSync(f, 'utf8')
    return { exists: true, chars: countChars(text), source: 'file', file: f }
  } catch (e) {
    if (e?.code !== 'ENOENT') throw e
  }
  try {
    const p = project || readProject(projectId)
    const card = (p.chapters || []).find((c) => c.id === safeChapterId(chapterId))
    if (card && typeof card.source === 'string' && card.source.trim()) {
      return { exists: false, chars: countChars(card.source), source: 'card', file: f }
    }
  } catch { /* 读不到卡片就按空章 */ }
  return { exists: false, chars: 0, source: '', file: f }
}

/**
 * 把 project.json 里的章节字数按磁盘正文校准一遍（有变化才写回一次）。
 * 返回 info: Map<chapterId, {exists, chars, source}>，同时就地更新 p.chapters[].chars。
 */
export function refreshChapterChars(projectId, project) {
  const p = project || readProject(projectId)
  const info = new Map()
  let dirty = false
  for (const c of p.chapters || []) {
    let r
    try {
      r = chapterTextInfo(projectId, c.id, p)
    } catch {
      r = { exists: false, chars: Number(c.chars) || 0, source: '' }
    }
    info.set(String(c.id), r)
    const actual = r.chars
    if ((Number(c.chars) || 0) !== actual) {
      c.chars = actual
      dirty = true
    }
  }
  if (dirty) {
    try {
      writeProject(projectId, p)
    } catch { /* 校准失败不挡住列表展示 */ }
  }
  return { project: p, info }
}

/** 这一章的文件夹绝对路径（删章/移动前定位用）。 */
export function chapterFolderPath(projectId, chapterId, project) {
  try {
    return folderOf(projectId, chapterId, project).folder
  } catch {
    return ''
  }
}

/** 上一次覆盖前留下的旧稿（正文.md.bak）；没有就返回空串。 */
export function readChapterBackup(projectId, chapterId, project) {
  const f = chapterFile(projectId, chapterId, project)
  try {
    return fs.readFileSync(`${f}.bak`, 'utf8')
  } catch {
    return ''
  }
}

/**
 * 清掉指向已删章节的孤儿引用：蓝图.json 里那一章、大纲章纲里绑定那一章的条目。
 * 删章（界面 manuscript.removeChapter / Agent project-flow.deleteChapters）共用。
 */
export function cleanupChapterReferences(projectId, chapterIds) {
  const ids = new Set((Array.isArray(chapterIds) ? chapterIds : [chapterIds]).map(String).filter(Boolean))
  if (!ids.size) return
  for (const id of ids) {
    try {
      blueprint.removeBlueprint(projectId, id)
    } catch { /* 蓝图删除失败不影响删章 */ }
  }
  try {
    const doc = novelDoc.readDoc(projectId)
    const list = Array.isArray(doc?.outline?.chapter) ? doc.outline.chapter : []
    const kept = list.filter((it) => !ids.has(String(it.chapter || '')))
    if (kept.length !== list.length) {
      doc.outline.chapter = kept
      novelDoc.writeDoc(projectId, doc)
    }
  } catch { /* 章纲清理失败不影响删章 */ }
}

/**
 * 写一章正文。同时把字数刷回 project.json 的章节卡 ——
 * 字数不进 JSON 的话，侧栏「共 N 字」得把每章文件都读一遍，几百章会卡。
 *
 * 返回 {chars, paragraphs, dialogue, chapter}，chapter 是更新后的章节卡。
 */
export function writeChapterText(projectId, chapterId, text) {
  const id = safeChapterId(chapterId)
  const body = String(text ?? '')
  // 原子写：先 .tmp 再 rename。写到一半断电不会留下半章。
  const f = chapterFile(projectId, id)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  // 2026-12-06 审计：原来这里直接覆盖，AI 的「写正文 / 按意见改」一按下去，
  // 作者原来那一章就没了，连一次后悔的机会都没有。现在覆盖前把旧稿另存一份
  // 正文.md.bak（只留最近一版，够撤回一步；不会越攒越大）。
  // 旧稿为空（这一章还没写过）就不留，免得留一堆空文件。
  try {
    const prev = fs.readFileSync(f, 'utf8')
    if (prev && prev !== body) fs.writeFileSync(`${f}.bak`, prev, 'utf8')
  } catch { /* 还没有旧稿，或者读不出来 —— 都不能挡住这次保存 */ }
  // 2026-12-06 审计：临时文件名带上 pid + 时间戳。原来是固定的「正文.md.tmp」，
  // 两个窗口同时保存同一章时，后一个的 rename 可能搬走前一个还没写完的半截文件。
  const tmp = `${f}.tmp-${process.pid}-${Date.now().toString(36)}`
  fs.writeFileSync(tmp, body, 'utf8')
  fs.renameSync(tmp, f)

  const st = chapterStats(body)
  const p = readProject(projectId)
  const ch = (p.chapters || []).find((c) => c.id === id)
  if (ch) {
    ch.chars = st.chars
    ch.updatedAt = new Date().toISOString()
    // 不存 status：它等于「chars > 0」，存下来就有第二个真相，
    // 一旦哪次忘了刷就永远对不上。要读就现算（见 listManuscript）。
    delete ch.status
    writeProject(projectId, p)
  }
  return { ...st, chapter: ch || null }
}

/**
 * 把这一章现在的正文另存一份到「旧稿」文件夹，返回存到哪了（没正文就返回空串）。
 *
 * 2026-12-06 审计（#41）：识别小说选「清掉重建」时，新章节会按新编号写回正文，
 * 名字撞上的那一章就被盖掉了 —— 而弹窗上写的是「不碰磁盘上的正文文件」。
 * writeChapterText 自带的那份 .bak 只留最近一版、下一次保存就被顶掉，
 * 顶不住「重建」这种一次盖掉一整本的情况，所以重建前先把老正文挪进 旧稿/。
 *
 * 旧稿/ 不参与任何界面渲染，只是给用户留一份能自己找回来的原文。
 */
export function archiveChapterText(projectId, chapterId, tag = '') {
  const id = safeChapterId(chapterId)
  const src = chapterFile(projectId, id)
  let body = ''
  try {
    body = fs.readFileSync(src, 'utf8')
  } catch {
    return ''
  }
  if (!body.trim()) return ''
  const stamp = String(tag || new Date().toISOString().replace(/[:.]/g, '-')).replace(/[^\w\-]/g, '')
  const dir = path.join(novelFs.novelRoot(projectId), '旧稿')
  fs.mkdirSync(dir, { recursive: true })
  let file = path.join(dir, `${id} ${stamp}.md`)
  let n = 2
  while (fs.existsSync(file)) file = path.join(dir, `${id} ${stamp}-${n++}.md`)
  fs.writeFileSync(file, body, 'utf8')
  return file
}

/**
 * 读这一章的章纲（写进 章纲.md 的那一份）。
 *
 * 只读不写：章纲的**唯一写者**是 novel-doc 的 writeDoc（条目上带 chapter 字段）。
 * 这里再开一条写路径，两边就会各写各的，最后谁后写谁赢、另一边的内容无声消失。
 */
export function readChapterOutline(projectId, chapterId, project) {
  try {
    const text = fs.readFileSync(outlineFile(projectId, chapterId, project), 'utf8')
    return novelFs.splitFront(text).body
  } catch { /* 章纲文件还没进章节文件夹，退回大纲里按 chapter/标题找 */ }
  try {
    const p = project || readProject(projectId)
    const card = (p.chapters || []).find((c) => c.id === safeChapterId(chapterId))
    const raw = novelFs.readDocFiles(projectId)
    const list = Array.isArray(raw?.outline?.chapter) ? raw.outline.chapter : []
    const direct = list.find((it) => String(it.chapter || '') === String(chapterId))
    if (direct) return String(direct.body || '').replace(/^\r?\n/, '')
    if (card) {
      const hit = list.find((it) => !it.chapter && novelFs.matchChapterByTitle([card], it.title) === card)
      if (hit) return String(hit.body || '').replace(/^\r?\n/, '')
    }
  } catch { /* 读不到就当没有章纲 */ }
  return ''
}

/**
 * 手稿总览：每章的字数、有没有正文、最后改过的时间、在第几卷。
 * 侧栏和 tab 用它渲染，一次 stat 就够，不读文件内容。
 */
export function listManuscript(projectId) {
  const p = readProject(projectId)
  // 2026-12-06 审计：原来这里每章都调 chapterFile(projectId, c.id)，
  // 而 chapterFile 内部又会 readProject 一次 —— 108 章 = 解析 108 遍 7.6MB 的档案，
  // 实测 25 秒、界面全程假死。把已经读好的 p 传下去，只解析一次。
  // 2026-12-18：字数按磁盘正文现算并回写（外部编辑过 正文.md 也能立刻看到）。
  const { info } = refreshChapterChars(projectId, p)
  const chapters = (p.chapters || []).map((c) => {
    const file = chapterFile(projectId, c.id, p)
    const r = info.get(String(c.id)) || { exists: false, chars: Number(c.chars) || 0 }
    let exists = Boolean(r.exists)
    let mtime = ''
    try {
      const st = fs.statSync(file)
      exists = st.isFile()
      mtime = st.mtime.toISOString()
    } catch {
      /* 没写过就是没有 */
    }
    return {
      ...chapterPosition(p.chapters, c.id),
      summary: c.summary || '',
      chars: Number(r.chars) || 0,
      // 派生，不读字段：字数就是唯一的真相，文件在不在只是补充信息。
      status: (Number(r.chars) || 0) > 0 ? 'written' : 'empty',
      volume: Number(c.volume) || 1,
      exists,
      mtime,
    }
  })
  const total = chapters.reduce((n, c) => n + c.chars, 0)
  const written = chapters.filter((c) => c.chars > 0).length
  const volumes = [...new Set(chapters.map((c) => c.volume))].sort((a, b) => a - b)
  return { chapters, total, written, count: chapters.length, volumes, orderNote: CHAPTER_ORDER_NOTE }
}

/**
 * 新建一章。插在 afterId 后面；不给就追加到末尾。
 * volume 不给就跟着 afterId 那一章同一卷，再不给就第 1 卷。
 */
export function addChapter(projectId, { name = '', afterId = '', volume = 0 } = {}) {
  const p = readProject(projectId)
  const list = Array.isArray(p.chapters) ? p.chapters : []
  const at = afterId ? list.findIndex((c) => c.id === afterId) : -1
  if (afterId && at < 0) throw new Error(`插入位置不存在：${afterId}，请重新列章节确认 after`)
  const id = allocateChapterId(p)
  const after = at >= 0 ? list[at] : null
  const ch = {
    id,
    name: String(name || '').trim() || `第 ${list.length + 1} 章`,
    summary: '',
    chars: 0,
    duration: 0,
    volume: Number(volume) || Number(after?.volume) || 1,
    shotIds: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  if (at >= 0) list.splice(at + 1, 0, ch)
  else list.push(ch)
  p.chapters = list
  writeProject(projectId, p)
  // 新建章节时，把大纲里还没绑章节的同名/同序号章纲认领过来（否则章纲永远留在孤儿目录）。
  try {
    const doc = novelDoc.readDoc(projectId)
    const entries = Array.isArray(doc?.outline?.chapter) ? doc.outline.chapter : []
    let changed = false
    for (const it of entries) {
      if (String(it.chapter || '').trim()) continue
      if (novelFs.matchChapterByTitle(list, it.title)?.id === id) {
        it.chapter = id
        changed = true
      }
    }
    if (changed) novelDoc.writeDoc(projectId, doc)
  } catch { /* 章纲关联失败不影响加章 */ }
  return { ...ch, ...chapterPosition(list, id) }
}

/** 删一章：连它那个文件夹（正文 + 章纲）一起删。删完至少留一章。 */
export function removeChapter(projectId, chapterId, { expectedName } = {}) {
  const id = safeChapterId(chapterId)
  const p = readProject(projectId)
  const list = Array.isArray(p.chapters) ? p.chapters : []
  if (list.length <= 1) throw new Error('至少得留一章')
  const i = list.findIndex((c) => c.id === id)
  if (i < 0) throw new Error(`没有这一章：${id}`)
  // 界面与 Agent 都必须传确认时读到的完整章名，避免确认期间改名后误删。
  assertChapterName(list[i], expectedName)
  reserveChapterIds(p)
  const { folder } = folderOf(projectId, id, p)
  list.splice(i, 1)
  p.chapters = list
  writeProject(projectId, p)
  try {
    fs.rmSync(folder, { recursive: true, force: true })
  } catch {
    /* 没写过就把文件夹删了，不算失败 */
  }
  cleanupChapterReferences(projectId, [id])
  return { removed: id, chapters: list }
}

/**
 * 改章名 / 概要 / 卷号。改卷号或章名会把它搬到新文件夹。
 *
 * 2026-12-06 审计修：原来顺序是「先 writeProject 写新名字 → 再 renameSync 搬文件夹」。
 * 搬文件夹失败（Windows 上正文文件正被别的程序打开、杀毒在扫、目标目录只读）时，
 * 记录已经指向新文件夹，而正文还在旧文件夹 —— 用户看到的是「这一章变空白了」，
 * 而且软件里再也找不到它（旧文件夹名不再对应任何卡片）。
 *
 * 现在改成「先搬，搬成功再写记录」：搬失败就把内存里的名字/卷号退回去并抛错，
 * 记录与磁盘始终对得上；写记录失败（极少）再把文件夹搬回来。
 */
export function patchChapterMeta(projectId, chapterId, patch = {}) {
  const id = safeChapterId(chapterId)
  const p = readProject(projectId)
  const ch = (p.chapters || []).find((c) => c.id === id)
  if (!ch) throw new Error(`没有这一章：${id}`)
  const oldName = ch.name
  const oldVolume = Number(ch.volume) || 1
  const before = novelFs.chapterFolder(projectId, oldVolume, id, oldName)
  if (patch.name !== undefined) ch.name = String(patch.name || '').trim() || ch.name
  if (patch.summary !== undefined) ch.summary = String(patch.summary || '')
  if (patch.volume !== undefined) ch.volume = Math.max(1, Number(patch.volume) || 1)
  ch.updatedAt = new Date().toISOString()

  // 文件夹名带章名、所在卷带卷号，两者变了就整夹搬过去
  const after = novelFs.chapterFolder(projectId, Number(ch.volume) || 1, id, ch.name)
  const moved = before !== after && fs.existsSync(before)
  if (moved) {
    try {
      fs.mkdirSync(path.dirname(after), { recursive: true })
      fs.renameSync(before, after)
    } catch (e) {
      // 搬不动就别改记录 —— 否则正文会「凭空消失」。
      ch.name = oldName
      ch.volume = oldVolume
      ch.updatedAt = undefined
      const why = e?.code === 'EPERM' || e?.code === 'EBUSY'
        ? '这一章的正文文件正被别的程序占着（比如打开着这个 .md、或在被网盘/杀毒同步）'
        : e?.message || String(e)
      throw new Error(`改名没成功，已经撤回（正文还在原处，没动）：${why}`)
    }
  }
  try {
    writeProject(projectId, p)
  } catch (e) {
    // 记录没写进去 → 把文件夹搬回原位，保持两边一致。
    if (moved) {
      try {
        fs.renameSync(after, before)
      } catch (e2) {
        console.error('[manuscript] 记录写失败且文件夹搬不回去', after, '→', before, e2?.message || e2)
      }
    }
    throw e
  }
  return ch
}

/**
 * 把整本正文拼出来（按章节顺序，章名当分隔）。
 *
 * 用途只有一个：交给短剧模式去拍。那个动作要的是「按章切好的原文」，
 * 所以这里不做任何改写 —— 一个字都不动，短剧那边自己决定怎么拆。
 */
export function exportManuscript(projectId) {
  const p = readProject(projectId)
  const parts = []
  for (const c of p.chapters || []) {
    // 2026-12-06 审计（R124）：把项目一起传进去 —— 否则每章都要重新
    // readProject 一次（108 章 = 108 次解析 8MB 的 project.json），
    // 而且读不到文件时也拿不到卡片里那份正文。
    const text = readChapterText(projectId, c.id, p)
    if (!text.trim()) continue
    parts.push({ id: c.id, name: c.name, volume: Number(c.volume) || 1, text })
  }
  return {
    title: p.title,
    chapters: parts,
    chars: parts.reduce((n, c) => n + countChars(c.text), 0),
  }
}

/** 建「小说模式」项目时用的默认章节：第一章空着，等作者写。 */
export function starterChapters() {
  return [
    {
      id: 'C01',
      name: '第 1 章',
      summary: '',
      chars: 0,
      duration: 0,
      volume: 1,
      shotIds: [],
    },
  ]
}