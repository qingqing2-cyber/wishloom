/**
 * 大工具结果存档 —— 对应 DSH 里 billion-context 的 CCR（`.content-store.json`）。
 *
 * 为什么需要：工具结果直接拼进 feed，一个 `settings_get` 就能吐出 1.4 万字符，
 * 几轮下来上下文就被工具输出占满。硬截是不行的：截在 JSON 中间模型根本读不懂，
 * 还会以为列表就那么长（实测「阶跃之后被截断」就是这个原因）。
 *
 * 做法跟 CCR 一样：超过阈值的明细原文存盘（永不设上限、永不逐出），
 * feed 里只留摘要 + id，模型要看全文就调 `tool_read({id})`。
 * 小结果不存档，直接全文进 feed —— 别为了机制增加无谓的一跳。
 */
import fs from 'node:fs'
import path from 'node:path'
import { projectPath } from './store.js'
import { TOOL_SPILL_CHARS, TOOL_PREVIEW_CHARS } from './context-window.js'

const FILE = '.agent-tool-outputs.json'

function fileOf(projectId) {
  return path.join(projectPath(projectId), FILE)
}

let tmpSeq = 0
const sleepBuf = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null
function sleepMs(ms) {
  try {
    if (sleepBuf && typeof Atomics?.wait === 'function') Atomics.wait(sleepBuf, 0, 0, ms)
    else {
      const end = Date.now() + ms
      while (Date.now() < end) { /* 极短自旋 */ }
    }
  } catch { /* 等不了就立刻重试 */ }
}

/**
 * 项目级文件锁 + 原子写（2026-12-18，A9）。
 *
 * 原来 `writeAll` 是「读 → 改 → 写固定 `${dest}.tmp` → rename」且无锁：
 * 主对话和同项目的子任务车道并发执行工具时，两个写入者会抢同一个 .tmp，
 * 或者各自读到旧快照再写回，丢掉另一方的明细（和 compact.js / store.js 修过的坑同族）。
 * 现在：① 临时文件名带 pid + 递增序号；② 覆盖读-改-写整段用 `openSync(lock,'wx')` 互斥，
 * 拿不到锁就短等重试；超过 stale 时限的锁当作残留清掉。
 */
function withFileLock(projectId, fn) {
  const lock = `${fileOf(projectId)}.lock`
  let fd = -1
  const deadline = Date.now() + 3000
  for (;;) {
    try {
      fs.mkdirSync(path.dirname(lock), { recursive: true })
      fd = fs.openSync(lock, 'wx')
      fs.closeSync(fd)
      fd = 1
      break
    } catch (e) {
      if (e?.code !== 'EEXIST') {
        // 锁目录建不了/权限问题：退化为无锁执行，别让存档彻底失败
        break
      }
      try {
        const st = fs.statSync(lock)
        if (Date.now() - st.mtimeMs > 10000) {
          fs.rmSync(lock, { force: true })
          continue
        }
      } catch { /* 锁刚被释放 */ }
      if (Date.now() > deadline) break // 等太久：无锁执行，但原子写仍保证文件不半截
      sleepMs(2)
    }
  }
  try {
    return fn()
  } finally {
    if (fd === 1) {
      try { fs.rmSync(lock, { force: true }) } catch { /* 尽力 */ }
    }
  }
}

function readAll(projectId) {
  try {
    const j = JSON.parse(fs.readFileSync(fileOf(projectId), 'utf8'))
    return Array.isArray(j?.items) ? j.items : []
  } catch {
    return []
  }
}

function writeAll(projectId, items) {
  const dest = fileOf(projectId)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  // 唯一临时文件名：并发写入者不会互相覆盖对方的半成品。
  tmpSeq += 1
  const tmp = `${dest}.tmp-${process.pid}-${Date.now().toString(36)}-${tmpSeq}`
  try {
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, items }, null, 1), 'utf8')
    fs.renameSync(tmp, dest)
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }) } catch { /* 尽力 */ }
    throw e
  }
}

/** 存一个大明细，返回 id。id 带工具名前缀，模型看一眼就知道是什么。 */
export function save(projectId, toolName, text) {
  const id = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
  const item = { id, tool: String(toolName || 'tool'), at: Date.now(), chars: String(text).length, text: String(text) }
  // 读-改-写整段在项目锁里做，并发 save 不会互相吞明细。
  withFileLock(projectId, () => {
    writeAll(projectId, [...readAll(projectId), item])
  })
  return id
}

/** 按 id（前缀也行）取回全文。 */
export function get(projectId, id) {
  const list = readAll(projectId)
  const s = String(id || '')
  return list.find((x) => x.id === s) || list.find((x) => x.id.startsWith(s)) || null
}

export function list(projectId) {
  return readAll(projectId).map(({ text, ...meta }) => meta)
}

export function clear(projectId) {
  try {
    fs.rmSync(fileOf(projectId), { force: true })
    return true
  } catch {
    return false
  }
}

/**
 * 把 detail 拼成 feed：小的全文给，大的存盘 + 留预览 + 告诉模型怎么取回。
 *
 * 返回 `{ feed, spill }`；spill 为 null 表示没折。
 */
export function feedOf(projectId, toolName, summary, detail, { limit = TOOL_SPILL_CHARS, noSpill = false } = {}) {
  const head = summary || '（没给结果）'
  const json = detail && Object.keys(detail).length ? JSON.stringify(detail) : ''
  if (!json) return { feed: head, spill: null }
  if (json.length <= limit) return { feed: `${head}\n明细：${json}`, spill: null }
  // 取回类工具（tool_read / context_expand）本来就替模型取存档原文：**绝不能再存一次**，
  // 否则 feed 又只剩 2400 字预览 + 新 id，模型只好再 tool_read 新 id …… 无限套娃（2026-12-26 实测）。
  // 直通时一次给全（上限 8 万字，防单条爆炸），超了只截一次并明说。
  if (noSpill) {
    const FULL_CAP = 80000
    const body = json.length > FULL_CAP ? `${json.slice(0, FULL_CAP)}…（明细共 ${json.length} 字符，本条只带前 ${FULL_CAP} 字）` : json
    return { feed: `${head}\n明细：${body}`, spill: null }
  }

  const id = save(projectId, toolName, json)
  const preview = json.slice(0, TOOL_PREVIEW_CHARS)
  const feed =
    `${head}\n明细：${preview}…\n` +
    `【明细共 ${json.length} 字符，已完整存档，id=${id}。要看后面被省略的部分用 tool_read({id:"${id}"})；` +
    `这是完整原文，不是被截断的坏 JSON。】`
  return { feed, spill: { id, tool: toolName, chars: json.length } }
}
