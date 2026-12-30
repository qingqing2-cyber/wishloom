/**
 * 漫剧工坊 —— 小说模式：检索模型（语义向量）
 *
 * 为什么要有这个文件：BM25 只认字面。作者问「治咳嗽的药方」，资料里写的是
 * 「方子」「那三味」，字面一个都对不上，候选池就是空的 —— 这时候 rerank 也
 * 没得判。向量把「意思」变成坐标，这类同义不同词才搜得到。
 *
 * 契约（跟 Pagekin 的检索空间一致）：
 *   - **空间是冻结的**：模型名与维度写进 space.json，换模型后旧向量一律不用，
 *     因为不同模型的空间不可比（余弦值会变成噪声，还看不出来）。
 *   - **索引与原文分离**：原文改动只在 words 变时重算该篇的块向量；
 *     算不出来就整体退关键词，不静默给半份结果。
 *
 * 存储：`<书>/资料库/vectors.json` — { model, dim, builtAt, items:[{docId, where, text, vec}] }
 *      `<书>/资料库/space.json`   — { model, dim, updatedAt }（判「能不能比」）
 *
 * 只用 OpenAI 兼容的 /embeddings（SiliconFlow、OpenAI、Ollama 都是这个形状），
 * 不引入 SDK：一次 POST 就够，多一层依赖只会多一个坏掉的地方。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { libraryDir } from './novel-fs.js'
import { listChunks } from './library.js'
import { keysOf, withKeyRotation } from './multi-key.js'

const DIR = '资料库'
const VEC_FILE = 'vectors.json'
const SPACE_FILE = 'space.json'

/** bge-m3：多语言、1024 维、单条能吃 8k 字，是这类中文长文本检索的稳妥选择。 */
export const DEFAULTS = {
  baseUrl: 'https://api.siliconflow.cn/v1',
  model: 'BAAI/bge-m3',
  dim: 1024,
  batch: 16,
  // 比较方式。文档进索引时统一 L2 归一化，所以 cosine 与 dot 算出来一样；
  // 保留这个字段是为了「换了一家非要 dot 的服务」时能明确记下来，而不是靠猜。
  metric: 'cosine',
}

export const METRICS = ['cosine', 'dot']

export function defaultCfg() {
  return { ...DEFAULTS, apiKey: '' }
}

function libDir(projectId) {
  return libraryDir(projectId)
}
function vecPath(projectId) {
  return path.join(libDir(projectId), VEC_FILE)
}
function spacePath(projectId) {
  return path.join(libDir(projectId), SPACE_FILE)
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(obj))
  fs.renameSync(tmp, file)
}

// ------------------------------------------------------------------ 配置

/** 规范化一份检索配置。key 只认显式填写或环境变量，不从别处猜。 */
export function normalizeCfg(raw = {}) {
  const baseUrl = String(raw.baseUrl || DEFAULTS.baseUrl).trim().replace(/\/+$/, '')
  const model = String(raw.model || DEFAULTS.model).trim()
  // 保留数组形态；字符串里的换行/逗号由 keysOf 统一拆
  const apiKey = Array.isArray(raw.apiKey) ? raw.apiKey : String(raw.apiKey || '').trim()
  const dim = Number(raw.dim) || DEFAULTS.dim
  const batch = Math.max(1, Math.min(64, Number(raw.batch) || DEFAULTS.batch))
  const metric = METRICS.includes(raw.metric) ? raw.metric : DEFAULTS.metric
  return { baseUrl, model, dim, batch, metric, apiKey }
}

/**
 * 当前生效的全部 key：显式配置优先（支持多行 / 逗号 / 数组），其次环境变量。
 * 显式配置填了多把时不再混入环境变量 —— 用户写了什么就按什么轮换。
 */
export function resolveKeys(cfg) {
  const own = keysOf({ apiKey: cfg?.apiKey })
  if (own.length) return own
  const sf = String(process.env.SILICONFLOW_API_KEY || '').trim()
  const emb = String(process.env.EMBEDDING_API_KEY || '').trim()
  return keysOf({ apiKey: sf || emb })
}

/** 兼容旧调用：返回第一把可用 key（多 key 的完整轮换在 embedTexts 里做）。 */
export function resolveKey(cfg) {
  return resolveKeys(cfg)[0] || ''
}

export function masked(cfg) {
  const k = resolveKey(cfg)
  if (!k) return ''
  return k.length <= 8 ? '****' : k.slice(0, 4) + '…' + k.slice(-4)
}

// ------------------------------------------------------------------ 一次请求

/**
 * 把一批文本变成向量。
 *
 * 失败必须抛出可读原因：这个功能最怕「悄悄地返回空数组」，那样索引会建成
 * 空壳、搜索永远 0 命中，人还以为自己资料里没这段。
 */
export async function embedTexts(texts, cfg, { timeoutMs = 60000 } = {}) {
  const list = (Array.isArray(texts) ? texts : [texts]).map((t) => String(t || '').trim())
  if (!list.length) return []
  const c = normalizeCfg(cfg)
  const keys = resolveKeys(c)
  if (!keys.length) {
    throw new Error('检索模型没配 API Key：设置 → 检索模型里填一次，或设 SILICONFLOW_API_KEY 环境变量')
  }
  const url = `${c.baseUrl}/embeddings`
  const body = { model: c.model, input: list, encoding_format: 'float' }
  const payload = JSON.stringify(body)
  const providerId = 'embeddings'

  return withKeyRotation(keys, async (key) => {
    let res
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: payload,
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (e) {
      const msg = String(e?.message || e)
      throw new Error(
        /timeout|abort/i.test(msg)
          ? `检索模型超时（${Math.round(timeoutMs / 1000)} 秒没回）：${c.baseUrl}`
          : `连不上检索模型：${c.baseUrl}（${msg}）`,
      )
    }
    const text = await res.text()
    if (!res.ok) {
      throw new Error(`检索模型返回 ${res.status}：${text.slice(0, 200)}`)
    }
    let data = null
    try {
      data = JSON.parse(text)
    } catch {
      throw new Error(`检索模型回了不是 JSON 的东西：${text.slice(0, 120)}`)
    }
    const arr = Array.isArray(data?.data) ? data.data : []
    if (arr.length !== list.length) {
      throw new Error(`检索模型只回了 ${arr.length} 条向量（要 ${list.length} 条）`)
    }
    const out = []
    for (const item of arr) {
      const v = item?.embedding
      if (!Array.isArray(v) || !v.length) throw new Error('检索模型回了一个空向量')
      out.push(v.map(Number))
    }
    const d = out[0].length
    if (c.dim && d !== c.dim) {
      throw new Error(`向量维度对不上：模型给 ${d} 维，配置写 ${c.dim} 维（改配置或换模型）`)
    }
    return out
  }, { providerId })
}

/** 试一下：返回向量维度与一条样例，界面用来说「通了，1024 维」。 */
export async function probe(cfg) {
  const v = await embedTexts(['雨从傍晚开始就没有停过。'], cfg, { timeoutMs: 30000 })
  return { dim: v[0].length, sample: v[0].slice(0, 4).map((n) => Number(n.toFixed(4))) }
}

// ------------------------------------------------------------------ 索引

const f32 = (arr) => Buffer.from(new Float32Array(arr).buffer).toString('base64')
/**
 * base64 → Float32Array 数值。
 *
 * 必须先复制到一块干净的 ArrayBuffer：`Buffer.from(b64,'base64').buffer` 拿到的是
 * Node 内部 8KB 池的整个 ArrayBuffer（byteOffset 不为 0、byteLength 小于总长），
 * 直接套 Float32Array 会读出池里的垃圾，维度变成 16400 这种数 —— 看起来像
 * 「模型给了大向量」，实际是读串了内存。
 */
const unf32 = (b64) => {
  const src = Buffer.from(b64, 'base64')
  const ab = new ArrayBuffer(src.byteLength)
  new Uint8Array(ab).set(src)
  return Array.from(new Float32Array(ab))
}

/** 现在索引的状态：存在什么模型、多少段、覆盖到哪些篇。 */
export function status(projectId) {
  const space = readJson(spacePath(projectId), null)
  const vec = readJson(vecPath(projectId), null)
  const items = Array.isArray(vec?.items) ? vec.items : []
  const docs = new Set(items.map((i) => i.docId))
  return {
    built: !!items.length,
    model: space?.model || vec?.model || '',
    dim: space?.dim || vec?.dim || 0,
    chunks: items.length,
    docs: docs.size,
    builtAt: vec?.builtAt || '',
  }
}

/**
 * 建索引（或补齐）。
 *
 * 只重算「块文本变了」的部分：用 docId|where|text 前 64 字做签名，已有的直接留。
 * 全量重建要花调用次数，作者每次点都全烧一遍是不可能用的。
 */
// 同一本书的建索引互斥：后台自动同步与手动点「建索引」同时跑时，
// 固定的 vectors.json.tmp 会互相踩踏（ENOENT），排队执行杜绝这一点。
const indexLocks = new Map()
function withIndexLock(projectId, fn) {
  const key = String(projectId || '')
  const prev = indexLocks.get(key) || Promise.resolve()
  const p = prev.catch(() => {}).then(fn)
  indexLocks.set(key, p)
  p.finally(() => { if (indexLocks.get(key) === p) indexLocks.delete(key) }).catch(() => {})
  return p
}

export function buildIndex(projectId, cfg, opts = {}) {
  return withIndexLock(projectId, () => buildIndexInner(projectId, cfg, opts))
}

async function buildIndexInner(projectId, cfg, { onProgress, force = false } = {}) {
  const c = normalizeCfg(cfg)
  const space = readJson(spacePath(projectId), null)
  // 空间冻结：换模型/维度/比较方式就不再沿用旧向量（不同的空间不可比）
  const sameSpace =
    !!space &&
    space.model === c.model &&
    Number(space.dim) === Number(c.dim) &&
    (space.metric || 'cosine') === c.metric
  const old = !force && sameSpace ? readJson(vecPath(projectId), null) : null
  const oldItems = Array.isArray(old?.items) ? old.items : []
  const oldMap = new Map(oldItems.map((i) => [`${i.docId}|${i.where}|${String(i.text).slice(0, 64)}`, i]))

  const chunks = listChunks(projectId)
  if (!chunks.length) {
    throw new Error('资料库还是空的：先放几篇材料进来，再建索引')
  }
  const need = []
  const kept = []
  for (const ch of chunks) {
    const sig = `${ch.docId}|${ch.where}|${ch.text.slice(0, 64)}`
    const hit = oldMap.get(sig)
    // 命中就沿用：vec 在文件里是 base64 字符串（不是数组），别再按数组判一次
    if (hit) kept.push(hit)
    else need.push(ch)
  }

  const items = [...kept]
  let done = 0
  for (let i = 0; i < need.length; i += c.batch) {
    const slice = need.slice(i, i + c.batch)
    const vecs = await embedTexts(
      slice.map((s) => s.text),
      c,
    )
    slice.forEach((s, k) => {
      // 落盘前 L2 归一化：这样 cosine 与 dot 变成同一个数，检索那一侧只做点积，
      // 也不用担心换了服务端返回未归一化向量后排序整体漂移。
      items.push({ docId: s.docId, where: s.where, text: s.text, vec: f32(unit(vecs[k])) })
    })
    done += slice.length
    if (typeof onProgress === 'function') {
      onProgress({ done, total: need.length, kept: kept.length })
    }
  }

  const dim = items.length ? unf32(items[0].vec).length : c.dim
  const fingerprint = fingerprintOf(c, chunks)
  writeJson(vecPath(projectId), {
    model: c.model,
    dim,
    metric: c.metric,
    fingerprint,
    builtAt: new Date().toISOString(),
    items,
  })
  writeJson(spacePath(projectId), {
    model: c.model,
    dim,
    metric: c.metric,
    fingerprint,
    updatedAt: new Date().toISOString(),
  })
  return {
    chunks: items.length,
    docs: new Set(items.map((i) => i.docId)).size,
    added: need.length,
    kept: kept.length,
    model: c.model,
    dim,
    metric: c.metric,
    fingerprint,
  }
}

/**
 * 空间指纹：把「哪一套坐标」压成 12 位。
 *
 * 光比模型名不够 —— 同一模型换维度、换比较方式、甚至换了服务端的分词实现，
 * 坐标都会变。把首发块的取样也拌进去，至少能在「模型名没变但内容口径变了」
 * 这种最难查的情况下留下痕迹。
 */
function fingerprintOf(c, chunks) {
  const sample = chunks.length ? String(chunks[0].text).slice(0, 64) : ''
  return crypto
    .createHash('sha1')
    .update(`${c.model}|${c.dim}|${c.metric}|${sample}`)
    .digest('hex')
    .slice(0, 12)
}

/** L2 归一化。零向量原样返回（免得除出 NaN）。 */
function unit(v) {
  let n = 0
  for (let i = 0; i < v.length; i++) n += v[i] * v[i]
  n = Math.sqrt(n)
  if (!n) return v
  const out = new Float32Array(v.length)
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n
  return out
}

/**
 * 这份索引与当前配置是不是同一个空间。
 *
 * 三种结果：
 *   SPACE_UNPROVEN   还没建过索引（或者建完又被删了）—— 不是错，是「没验证过」
 *   SPACE_NOT_MATCHED 建索引时的模型/维度/比较方式与现在不一致 —— 旧向量不能拿来比
 *   OK               能比
 *
 * 分开报的原因是给人的话不一样：前者要「建一次索引」，后者要「重建」。
 */
export function checkSpace(projectId, cfg) {
  const c = normalizeCfg(cfg)
  const space = readJson(spacePath(projectId), null)
  if (!space) return { ok: false, code: 'SPACE_UNPROVEN', cfg: c, space: null }
  const why = []
  if (space.model !== c.model) why.push(`模型 ${space.model} → ${c.model}`)
  if (Number(space.dim) !== Number(c.dim)) why.push(`维度 ${space.dim} → ${c.dim}`)
  if ((space.metric || 'cosine') !== c.metric) why.push(`比较方式 ${space.metric || 'cosine'} → ${c.metric}`)
  if (why.length) return { ok: false, code: 'SPACE_NOT_MATCHED', cfg: c, space, why }
  return { ok: true, code: 'OK', cfg: c, space, why: [] }
}

/** 索引与空间的现状（给界面看，不抛错）。 */
export function spaceInfo(projectId) {
  const space = readJson(spacePath(projectId), null)
  const vec = readJson(vecPath(projectId), null)
  return {
    built: !!space,
    model: space?.model || '',
    dim: Number(space?.dim) || 0,
    metric: space?.metric || 'cosine',
    fingerprint: space?.fingerprint || '',
    chunks: Array.isArray(vec?.items) ? vec.items.length : 0,
    docs: Array.isArray(vec?.items) ? new Set(vec.items.map((i) => i.docId)).size : 0,
    builtAt: space?.updatedAt || vec?.builtAt || '',
  }
}

/** 删掉索引（换模型或资料大改时用）。 */
export function dropIndex(projectId) {
  for (const f of [vecPath(projectId), spacePath(projectId)]) {
    try {
      fs.unlinkSync(f)
    } catch {
      /* 没有就算了 */
    }
  }
  return { dropped: true }
}

// ------------------------------------------------------------------ 检索

function cosine(a, b) {
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  if (!na || !nb) return 0
  return dot / Math.sqrt(na * nb)
}

/**
 * 语义检索：query 向量 vs 索引里每段。
 *
 * 返回形状与 library.search 对齐（docId/title/where/snippet/score），
 * 这样界面与 rerank 不用为「两种检索」写两套代码。
 */
export async function search(projectId, q, cfg, limit = 12) {
  const text = String(q || '').trim()
  if (!text) return []
  const c = normalizeCfg(cfg)
  const vec = readJson(vecPath(projectId), null)
  const items = Array.isArray(vec?.items) ? vec.items : []
  if (!items.length) return []
  const space = readJson(spacePath(projectId), null)
  if (space?.model && space.model !== c.model) {
    throw new Error(`索引是「${space.model}」建的，现在是「${c.model}」：换模型后旧索引不能用，请重建`)
  }
  if (space?.metric && (space.metric || 'cosine') !== c.metric) {
    throw new Error(`索引按「${space.metric}」建的，现在是「${c.metric}」：比较方式变了，索引要重建`)
  }
  const [qv] = await embedTexts([text], c)
  const scored = items.map((it) => {
    const v = unf32(it.vec)
    return { docId: it.docId, where: it.where, text: it.text, score: cosine(qv, v) }
  })
  scored.sort((a, b) => b.score - a.score)
  // 同一篇只留最高的那段：列表按「篇」展示，同篇多条会把别的篇挤下去
  const seen = new Set()
  const out = []
  for (const s of scored) {
    if (seen.has(s.docId)) continue
    if (s.score <= 0) break
    seen.add(s.docId)
    const title = titleOf(projectId, s.docId)
    out.push({
      docId: s.docId,
      title,
      where: s.where,
      snippet: s.text.slice(0, 160),
      score: Number(s.score.toFixed(4)),
      hits: 1,
      semantic: true,
    })
    if (out.length >= limit) break
  }
  return out
}

/**
 * 批量语义检索（2026-12-24 晚）：多个检索词一次 /embeddings 请求算完向量，
 * 再各自在本地向量库里取 topK —— 比循环调 N 次 search 省 N-1 次网络往返。
 * 返回扁平数组：[{ query, docId, title, where, snippet, score, rank }]，失败直接抛给调用方处理。
 */
export async function searchBatch(projectId, queries, cfg, limitPer = 3, { timeoutMs = 5000 } = {}) {
  const qs = [...new Set((Array.isArray(queries) ? queries : [queries]).map((q) => String(q || '').trim()).filter(Boolean))].slice(0, 8)
  if (!qs.length) return []
  const c = normalizeCfg(cfg)
  const vec = readJson(vecPath(projectId), null)
  const items = Array.isArray(vec?.items) ? vec.items : []
  if (!items.length) return []
  const space = readJson(spacePath(projectId), null)
  if (space?.model && space.model !== c.model) {
    throw new Error(`索引是「${space.model}」建的，现在是「${c.model}」：换模型后旧索引不能用，请重建`)
  }
  if (space?.metric && (space.metric || 'cosine') !== c.metric) {
    throw new Error(`索引按「${space.metric}」建的，现在是「${c.metric}」：比较方式变了，索引要重建`)
  }
  const qvecs = await embedTexts(qs, c, { timeoutMs })
  const topN = Math.max(1, Math.min(20, Number(limitPer) || 3))
  const out = []
  for (let qi = 0; qi < qs.length; qi++) {
    const qv = qvecs[qi]
    const scored = items
      .map((it) => ({ it, score: cosine(qv, unf32(it.vec)) }))
      .sort((a, b) => b.score - a.score)
    const seenDoc = new Set()
    let rank = 0
    for (const s of scored) {
      if (s.score <= 0) break
      if (seenDoc.has(s.it.docId)) continue
      seenDoc.add(s.it.docId)
      const text = String(s.it.text || '')
      const hitAt = text.indexOf(qs[qi])
      const start = hitAt >= 0 ? Math.max(0, hitAt - 100) : 0
      const snippet = text.slice(start, start + 240).replace(/\s+/g, ' ').trim()
      out.push({
        query: qs[qi],
        docId: s.it.docId,
        title: titleOf(projectId, s.it.docId),
        where: s.it.where || '',
        snippet,
        score: Number(s.score.toFixed(4)),
        rank: rank++,
      })
      if (rank >= topN) break
    }
  }
  return out
}

// ---------------------------------------------------------------- 自动增量同步索引

const syncJobs = new Map()

/**
 * 资料库改动后调度增量补齐向量索引（只给「已经建过索引、空间匹配、有 Key」的书跑）。
 * 从未建过索引的书一律跳过 —— 绝不因为加了一篇资料就偷偷烧 Key 给整本书建全量向量。
 */
export function scheduleIndexSync(projectId, cfg, { debounceMs = 1500 } = {}) {
  const pid = String(projectId || '')
  if (!pid) return Promise.resolve({ skipped: 'empty-project' })
  let job = syncJobs.get(pid)
  if (!job) {
    job = { timer: null, running: false, again: false, waiters: [] }
    syncJobs.set(pid, job)
  }
  const done = new Promise((resolve) => job.waiters.push(resolve))
  job.again = true
  const kick = () => {
    if (job.timer) clearTimeout(job.timer)
    job.timer = setTimeout(() => { void runSync(pid, cfg, job) }, debounceMs)
    job.timer?.unref?.()
  }
  if (!job.running) kick()
  return done
}

async function runSync(pid, cfg, job) {
  job.timer = null
  if (job.running) return
  job.running = true
  let last = null
  try {
    do {
      job.again = false
      if (!checkSpace(pid, cfg).ok || !resolveKey(cfg)) {
        last = { skipped: 'space-or-key' }
        break
      }
      last = await buildIndex(pid, cfg)
    } while (job.again)
  } catch (e) {
    last = { error: String(e?.message || e) }
  } finally {
    job.running = false
    const ws = job.waiters.splice(0)
    for (const r of ws) r(last)
  }
}

export function waitForIndexIdle(projectId, timeoutMs = 15000) {
  const pid = String(projectId || '')
  const t0 = Date.now()
  return new Promise((resolve) => {
    const tick = () => {
      const job = syncJobs.get(pid)
      const idle = !job || (!job.running && !job.timer && !job.again)
      if (idle || Date.now() - t0 > timeoutMs) {
        resolve(idle)
        return
      }
      const t = setTimeout(tick, 50)
      t?.unref?.()
    }
    tick()
  })
}

/** 混合检索：RRF（倒数排名融合）。两路排名都靠前的最可信。 */
export async function hybrid(projectId, q, cfg, limit = 12, { keywordSearch } = {}) {
  const idOf = (r) => String(r?.docId || r?.id || '')
  // 关键词 row 只有 id 没有 docId —— 这里统一补出 docId，否则分桶 key 全成 undefined|第N段
  // 互相合并、去重 seen.has(undefined) 只放行 1 篇（2026-12-24 实测：6 篇被吞到只剩 1 篇）。
  const rawKw = typeof keywordSearch === 'function' ? await keywordSearch(q, limit * 2) : []
  const kw = (Array.isArray(rawKw) ? rawKw : [])
    .map((r) => ({ ...r, docId: idOf(r) }))
    .filter((r) => r.docId)

  // 索引为空时 search() 是静默返回 [] 不抛错的 —— 不能拿「没抛错」当成「语义跑成功了」。
  const st = status(projectId)
  let sem = []
  let semErr = ''
  if (!st.built) {
    semErr = '向量索引为空或未建（本次只走了关键词）'
  } else {
    try {
      sem = await search(projectId, q, cfg, limit * 2)
    } catch (e) {
      semErr = String(e?.message || e)
    }
  }

  // 语义没跑成：直接给**真正全量的关键词结果** —— 绝不用被合并残缺过的混合候选冒充「已退回关键词」。
  if (semErr) {
    const out = []
    const seenDoc = new Set()
    for (const r of kw) {
      if (!r.docId || seenDoc.has(r.docId)) continue
      seenDoc.add(r.docId)
      out.push({ ...r, why: 'kw' })
      if (out.length >= limit) break
    }
    return { items: out, semOk: false, warning: semErr }
  }

  const K = 60
  const rank = new Map()
  const put = (key, score, row, from) => {
    const cur = rank.get(key) || { score: 0, row, from: new Set() }
    cur.score += score
    cur.from.add(from)
    rank.set(key, cur)
  }
  kw.forEach((r, i) => put(`${r.docId}|${r.where || ''}`, 1 / (K + i + 1), r, 'kw'))
  for (let i = 0; i < sem.length; i++) {
    const docId = idOf(sem[i])
    if (!docId) continue
    put(`${docId}|${sem[i].where || ''}`, 1 / (K + i + 1), { ...sem[i], docId }, 'sem')
  }
  const rows = [...rank.values()].sort((a, b) => b.score - a.score)
  const seen = new Set()
  const out = []
  for (const r of rows) {
    const docId = String(r.row.docId || '')
    if (!docId || seen.has(docId)) continue
    seen.add(docId)
    out.push({ ...r.row, docId, score: Number(r.score.toFixed(5)), why: [...r.from].join('+') })
    if (out.length >= limit) break
  }
  return { items: out, semOk: true, warning: '' }
}

function titleOf(projectId, docId) {
  const idx = readJson(path.join(libDir(projectId), 'index.json'), null)
  const d = Array.isArray(idx?.docs) ? idx.docs.find((x) => x.id === docId) : null
  return d?.title || docId
}