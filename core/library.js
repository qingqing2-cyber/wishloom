/**
 * 漫剧工坊 —— 小说模式：资料库
 *
 * 这里放**书外**的东西：查到的旗袍样式、老地名、1930 年代的物价、拆解过的对标片段。
 * 和「其他」那一栏的区别要记住：
 *   - 「其他」里的人名地名、世界规则 → 写进书里，是这个世界的法律，改了就前后矛盾；
 *   - 资料库 → 放在书外，可以是三份互相矛盾的说法，写的时候按需取用、要带出处。
 *
 * 这一版的检索是纯关键词打分，不做向量 —— 一本小说的资料通常几十份，关键词够用，
 * 而且结果能解释（「命中了 4 次」比一个 0.83 的相似度更让人放心）。向量留到
 * 资料超过几百份、或者用户抱怨搜不到的时候再上。
 *
 * 存储：`<书>/资料库/<id>.md` 放原文，`index.json` 放元数据。原文独立成文件，
 * 用户可以直接用编辑器打开、也可以被外部工具（Obsidian）看到。
 */

import fs from 'node:fs'
import path from 'node:path'
import { libraryDir } from './novel-fs.js'

const DIR = '资料库'
const INDEX = 'index.json'
const MAX_READ = 2 * 1024 * 1024

function dir(projectId) {
  return libraryDir(projectId)
}

// 资料变更监听：供向量索引自动增量同步挂钩（不反向 import embeddings，避免环）。
let changeListener = null
export function onChange(fn) {
  changeListener = typeof fn === 'function' ? fn : null
}
function notifyChange(projectId) {
  if (!changeListener) return
  try { changeListener(String(projectId || '')) } catch { /* 索引同步失败不拖累存资料 */ }
}

function indexFile(projectId) {
  return path.join(dir(projectId), INDEX)
}

function readIndex(projectId) {
  let raw = null
  try {
    raw = JSON.parse(fs.readFileSync(indexFile(projectId), 'utf8'))
  } catch {
    raw = null
  }
  const src = raw && typeof raw === 'object' ? raw : {}
  const docs = Array.isArray(src.docs) ? src.docs : []
  return {
    schema: 1,
    docs: docs
      .filter((d) => d && d.id)
      .map((d) => ({
        id: String(d.id).slice(0, 40),
        title: String(d.title || '未命名资料').slice(0, 200),
        source: String(d.source || '').slice(0, 300),
        addedAt: Number(d.addedAt) || 0,
        chars: Number(d.chars) || 0,
      })),
    updatedAt: Number(src.updatedAt) || 0,
  }
}

function writeIndex(projectId, all) {
  const f = indexFile(projectId)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  const out = { schema: 1, docs: all.docs, updatedAt: Date.now() }
  const tmp = `${f}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2), 'utf8')
  fs.renameSync(tmp, f)
  return out
}

export function listDocs(projectId) {
  const all = readIndex(projectId)
  const docs = all.docs.slice().sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0))
  return { docs, chars: docs.reduce((n, d) => n + (d.chars || 0), 0) }
}

function newId() {
  return `D${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

/**
 * 存一份文本资料。title 默认取首行（有 `# 标题` 就用它），所以粘贴一段网页
 * 笔记不用先想名字。
 */
export function addText(projectId, { title = '', text = '', source = '' } = {}) {
  const body = String(text || '')
  if (!body.trim()) throw new Error('内容为空')
  const firstLine = body.split(/\r?\n/).find((l) => l.trim()) || ''
  const auto = firstLine.replace(/^#+\s*/, '').trim().slice(0, 60) || '未命名资料'
  const id = newId()
  const f = path.join(dir(projectId), `${id}.md`)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, body, 'utf8')
  const all = readIndex(projectId)
  const doc = {
    id,
    title: String(title || auto).slice(0, 200),
    source: String(source || '').slice(0, 300),
    addedAt: Date.now(),
    chars: body.length,
  }
  all.docs.push(doc)
  writeIndex(projectId, all)
  notifyChange(projectId)
  return doc
}

/**
 * 改写一份资料（保留 id，不换条目）。
 *
 * 为什么需要：Agent 要能改项目里的任何东西（用户 m37339）。原来资料库只有
 * 「加一份 / 删一份」，改一个字都得先删再加 —— id 变了，引用它的地方就全断。
 */
export function updateText(projectId, id, { title = '', text = '', source } = {}) {
  const key = String(id || '').trim()
  if (!key) throw new Error('要给资料 id')
  const all = readIndex(projectId)
  const at = all.docs.findIndex((d) => d.id === key)
  if (at < 0) throw new Error('这份资料已经不在了')
  const f = path.join(dir(projectId), `${key}.md`)
  let body = String(text ?? '')
  if (!body.trim()) body = String(fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '')
  if (text !== undefined && text !== null && String(text).length) {
    fs.writeFileSync(f, body, 'utf8')
  }
  if (title) all.docs[at].title = String(title).slice(0, 200)
  if (source !== undefined) all.docs[at].source = String(source || '').slice(0, 300)
  all.docs[at].chars = body.length
  chunkMem.delete(`${projectId}|${key}`)
  writeIndex(projectId, all)
  notifyChange(projectId)
  return all.docs[at]
}

/** 从磁盘导入。只收纯文本类，二进制（pdf/图片）给一句明确的话，不假装能读。 */
export function importPath(projectId, absPath) {
  const p = String(absPath || '')
  const ext = path.extname(p).toLowerCase()
  if (!['.md', '.txt', '.markdown', '.csv', '.json', '.log'].includes(ext)) {
    throw new Error(`暂时只收纯文本（.md / .txt / .csv），${ext || '这个格式'} 得先转成文本再放进来`)
  }
  // statSync 原来裸调：路径不存在/没权限时抛的是 ENOENT 这种英文系统错，
  // 直接冒到界面上（P1-13）。这里换成一句人话。
  let st
  try {
    st = fs.statSync(p)
  } catch (e) {
    if (e?.code === 'ENOENT') throw new Error(`找不到这个文件：${p}`)
    if (e?.code === 'EACCES' || e?.code === 'EPERM') throw new Error(`没有权限读这个文件：${p}`)
    throw new Error(`读不了这个文件：${e?.message || e}`)
  }
  if (st.size > MAX_READ) throw new Error(`文件 ${(st.size / 1024 / 1024).toFixed(1)} MB，超过 2 MB 的资料读不完，先摘出有用的部分`)
  const text = fs.readFileSync(p, 'utf8')
  return addText(projectId, { title: path.basename(p, ext), text, source: path.basename(p) })
}

/** id 是从前端传进来的，必须先剥掉路径成分，否则 ../../ 能读到项目目录外面（P1-13）。 */
function docFile(projectId, id) {
  const safe = path.basename(String(id ?? '')).replace(/[^\w.-]/g, '')
  if (!safe) throw new Error('资料编号不合法')
  return path.join(dir(projectId), `${safe}.md`)
}

export function readDoc(projectId, id) {
  const f = docFile(projectId, id)
  try {
    return fs.readFileSync(f, 'utf8')
  } catch {
    return ''
  }
}

export function removeDoc(projectId, id) {
  const all = readIndex(projectId)
  all.docs = all.docs.filter((d) => d.id !== id)
  chunkMem.delete(`${projectId}|${id}`)
  writeIndex(projectId, all)
  notifyChange(projectId)
  try {
    fs.unlinkSync(docFile(projectId, id))
  } catch {
    /* 文件先没了也算删掉 */
  }
  return all
}

/** 查询切成词：按空白切，中文再补 2-gram。没有词典也能把「旗袍 盘扣」这种分开。 */
function terms(q) {
  const s = String(q || '').trim()
  if (!s) return []
  const set = new Set()
  for (const w of s.split(/\s+/)) if (w) set.add(w)
  const cjk = s.replace(/[^\u4e00-\u9fa5]/g, '')
  for (let i = 0; i + 2 <= cjk.length; i++) set.add(cjk.slice(i, i + 2))
  if (s.length >= 2 && !cjk) set.add(s)
  return [...set].slice(0, 24)
}

function snippetOf(text, hit) {
  const at = Math.max(0, hit - 60)
  return text.slice(at, at + 160).replace(/\s+/g, ' ').trim()
}

/**
 * 检索。**块级 BM25**：先把每篇按段切成 700 字上下的块，再在块上算分，
 * 最后按篇聚合（一篇取自己最像的那一块当代表）。返回的每一条仍然是一篇，
 * 带 snippet（命中的那一段）和「在第几段」，让人一眼看出为什么搜到它。
 *
 * 为什么不直接篇级数词频：一篇三万字的设定集里出现两次「药方」，
 * 和一篇两百字的药方笔记里通篇讲药方，前者会赢 —— 这在写作时是反的。
 * 块级打分让「通篇讲这件事的那一小块」浮上来，这也是后面接向量时
 * 分块粒度不用再改一次的原因。
 */
export function search(projectId, q, limit = 20) {
  const ws = terms(q)
  if (!ws.length) return []
  const { docs } = listDocs(projectId)

  // 先把块都取出来：df / 平均块长要在全部块上算，不能一边搜一边算。
  const pool = []
  let totalLen = 0
  for (const d of docs) {
    const chunks = chunksFor(projectId, d)
    if (!chunks.length) continue
    const rec = { doc: d, chunks, tf: [] }
    for (const text of chunks) {
      const lower = text.toLowerCase()
      const tf = new Map()
      for (const w of ws) {
        const lw = w.toLowerCase()
        if (lw && lower.includes(lw)) tf.set(lw, countIn(lower, lw))
      }
      rec.tf.push(tf)
      totalLen += text.length
    }
    pool.push(rec)
  }
  if (!pool.length) return []

  // df 按块算：一个词在多少块里出现过。
  const df = new Map()
  for (const rec of pool) {
    const seen = new Set()
    for (const tf of rec.tf) for (const w of tf.keys()) seen.add(w)
    for (const w of seen) df.set(w, (df.get(w) || 0) + 1)
  }
  const N = pool.reduce((n, r) => n + r.chunks.length, 0)
  const avgdl = totalLen / Math.max(1, N)
  const idf = (w) => {
    const d = df.get(w) || 0
    return Math.log(1 + (N - d + 0.5) / (d + 0.5))
  }

  const out = []
  for (const rec of pool) {
    const d = rec.doc
    const titleLower = String(d.title || '').toLowerCase()
    let best = null
    let docHits = 0
    for (let i = 0; i < rec.chunks.length; i++) {
      const tf = rec.tf[i]
      if (!tf.size) continue
      const dl = rec.chunks[i].length
      let score = 0
      let hits = 0
      for (const [w, n] of tf) {
        hits += n
        score += idf(w) * ((n * (BM25_K1 + 1)) / (n + BM25_K1 * (1 - BM25_B + BM25_B * (dl / Math.max(1, avgdl)))))
      }
      docHits += hits
      // 标题命中说明「这篇就是讲这个的」，给一点前置优势，但加得很轻：
      // 它不该盖过正文里真正把这件事说清楚的那几块。
      if (ws.some((w) => titleLower.includes(w.toLowerCase()))) score *= 1.35
      if (!best || score > best.score) best = { score, hits, i }
    }
    if (!best) continue
    const chunk = rec.chunks[best.i]
    const first = firstHitIn(chunk, ws)
    out.push({
      ...d,
      score: Number(best.score.toFixed(3)),
      hits: docHits,
      where: `第 ${best.i + 1} 段`,
      snippet: first >= 0 ? snippetOf(chunk, first) : chunk.slice(0, 120).replace(/\s+/g, ' '),
    })
  }
  out.sort((a, b) => b.score - a.score)
  return out.slice(0, Math.max(1, Math.min(100, limit)))
}

/**
 * 块级候选：给「让模型判一次」用。
 *
 * search() 每篇只留最佳那一块 —— 对界面够用，对模型不够：同一篇里真正回答问题的
 * 常常是另一块。所以这里把每块单独列出来，带上它自己的 BM25 分与段号；
 * 也正因为是块，模型读到的都是「一段能自己站住的话」，不是某篇的开头。
 */
export function candidates(projectId, q, limit = 30) {
  const ws = terms(q)
  if (!ws.length) return []
  const { docs } = listDocs(projectId)

  const pool = []
  let totalLen = 0
  for (const d of docs) {
    const chunks = chunksFor(projectId, d)
    const rec = { doc: d, chunks, tf: [] }
    for (const text of chunks) {
      const lower = text.toLowerCase()
      const tf = new Map()
      for (const w of ws) {
        const lw = w.toLowerCase()
        if (lw && lower.includes(lw)) tf.set(lw, countIn(lower, lw))
      }
      rec.tf.push(tf)
      totalLen += text.length
    }
    pool.push(rec)
  }
  if (!pool.length) return []

  const df = new Map()
  for (const rec of pool) {
    const seen = new Set()
    for (const tf of rec.tf) for (const w of tf.keys()) seen.add(w)
    for (const w of seen) df.set(w, (df.get(w) || 0) + 1)
  }
  const N = pool.reduce((n, r) => n + r.chunks.length, 0)
  const avgdl = totalLen / Math.max(1, N)
  const idf = (w) => {
    const d = df.get(w) || 0
    return Math.log(1 + (N - d + 0.5) / (d + 0.5))
  }

  const out = []
  for (const rec of pool) {
    const d = rec.doc
    const titleLower = String(d.title || '').toLowerCase()
    const titleHit = ws.some((w) => titleLower.includes(w.toLowerCase()))
    for (let i = 0; i < rec.chunks.length; i++) {
      const tf = rec.tf[i]
      if (!tf.size) continue
      const text = rec.chunks[i]
      const dl = text.length
      let score = 0
      let hits = 0
      for (const [w, n] of tf) {
        hits += n
        score += idf(w) * ((n * (BM25_K1 + 1)) / (n + BM25_K1 * (1 - BM25_B + BM25_B * (dl / Math.max(1, avgdl)))))
      }
      // 标题命中在这里只给一点前置优势（1.2，比 search 的 1.35 轻）：
      // 这一步的输出是给模型读的，标题像不像不重要，段落里有没有才重要。
      if (titleHit) score *= 1.2
      out.push({
        docId: d.id,
        title: d.title || '',
        where: `第 ${i + 1} 段`,
        text,
        score: Number(score.toFixed(3)),
        hits,
      })
    }
  }
  out.sort((a, b) => b.score - a.score)
  const max = Math.max(1, Math.min(60, limit))
  if (out.length) return out.slice(0, max)

  // 一个字都没命中时不能空手交回去。
  //
  // 「让模型判一次」本来就是为了补字面检索的漏 —— 作者问「药方怎么配」，
  // 原文写的是「一包粉末」，BM25 一个词都对不上，候选池空了，模型就没得判。
  // 这时回落取每篇前 2 块（塞进资料库时通常要紧的先写/先贴），标 fallback，
  // 让模型自己决定哪段沾边；判完 score<=0 的那些照样会被丢掉。
  const fallback = []
  for (const rec of pool) {
    const d = rec.doc
    for (let i = 0; i < Math.min(2, rec.chunks.length); i++) {
      fallback.push({
        docId: d.id,
        title: d.title || '',
        where: `第 ${i + 1} 段`,
        text: rec.chunks[i],
        score: 0,
        hits: 0,
        fallback: true,
      })
      if (fallback.length >= max) break
    }
    if (fallback.length >= max) break
  }
  return fallback
}

/** 一块多大：700 字上下 —— 一段能自己站住的量。 */
const CHUNK_CHARS = 700
const BM25_K1 = 1.2
const BM25_B = 0.75

/** 按空行切段，再把段拼进块（不把一段劈开：段是作者自己划的意义单位）。 */
function buildChunks(text) {
  const all = String(text || '').trim()
  if (!all) return []
  const paras = all.split(/\r?\n\s*\r?\n/).map((s) => s.trim()).filter(Boolean)
  if (!paras.length) return []
  const out = []
  let cur = []
  let len = 0
  for (const p of paras) {
    if (len && len + p.length > CHUNK_CHARS) {
      out.push(cur.join('\n\n'))
      cur = []
      len = 0
    }
    cur.push(p)
    len += p.length
  }
  if (cur.length) out.push(cur.join('\n\n'))
  return out
}

/**
 * 块缓存。签名用磁盘文件的 size + mtimeMs：等长改写或外部编辑都会改 mtime，
 * 不会再拿旧块应付检索。读不到 stat 时退回 chars + addedAt。
 */
const chunkMem = new Map()
function chunksFor(projectId, d) {
  const key = `${projectId}|${d.id}`
  let sig = `${d.chars || 0}:${d.addedAt || ''}`
  try {
    const st = fs.statSync(docFile(projectId, d.id))
    sig = `${st.size}:${st.mtimeMs}`
  } catch { /* 文件不在时按元数据签名，读出来的就是空块 */ }
  const hit = chunkMem.get(key)
  if (hit && hit.sig === sig) return hit.chunks
  const chunks = buildChunks(readDoc(projectId, d.id))
  chunkMem.set(key, { sig, chunks })
  return chunks
}

/**
 * 给检索模型用的块清单。
 *
 * 关键词检索与向量索引共用同一套切块（CHUNK_CHARS=700、不劈段），
 * 这样两路结果能按「同一篇的同一段」对齐，混合检索才有意义。
 */
export function listChunks(projectId) {
  const out = []
  for (const d of listDocs(projectId).docs) {
    const cs = chunksFor(projectId, d)
    cs.forEach((text, i) => out.push({ docId: d.id, title: d.title, where: `第 ${i + 1} 段`, text }))
  }
  return out
}

function countIn(lower, w) {
  let n = 0
  let from = 0
  for (;;) {
    const at = lower.indexOf(w, from)
    if (at < 0) break
    n++
    from = at + w.length
    if (n > 200) break
  }
  return n
}

function firstHitIn(text, ws) {
  const lower = text.toLowerCase()
  let first = -1
  for (const w of ws) {
    const at = lower.indexOf(w.toLowerCase())
    if (at >= 0 && (first < 0 || at < first)) first = at
  }
  return first
}