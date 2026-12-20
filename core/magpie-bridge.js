/**
 * magpie 路由桥 —— 直接把 magpie 自己的路由账本接进软件，并且盯着它变。
 *
 * ── 为什么不能只问 /v1/models（2026-11-21 实测）────────────────────────────
 * 网关的 /v1/models 只列「当前这个会话看得见」的模型：实测 108 条里只有 4 条
 * `group/*`（group/ds4.1f、group/group、group/hy、group/kimi3.1p），而用户在
 * magpie 里建的 **`免费图片`（group/group-2）根本不在里面**。
 * 换各种姿势问都一样 —— `?agent=dsh`、`?type=image`、`?capability=image`、
 * 头 `x-magpie-agent: dsh` / `x-magpie-consumer: dsh` / `X-Magpie-Session: s1`
 * 全部返回同一份 108 条。所以那不是缓存，是网关的可见性过滤（`magpie visible`）。
 *
 * ── 那读什么 ──────────────────────────────────────────────────────────
 * magpie 的配置目录（`magpie data` 报的 files，默认 ~/.config/magpie）里的
 * providers.json：
 *   { providers: [...], groups: [ { id, name, members: ["provider/model", …],
 *                                   routing, routedAt } ], noAutoGroups }
 * 这份是**权威账本**，`magpie groups` 就从它渲染 —— 5 条组全在，含 `免费图片`。
 * 路由组调用时的模型名 = `group/` + `id`（例如 group-2 → `group/group-2`）。
 *
 * ── 怎么“自动更新” ────────────────────────────────────────────────────
 * 不轮询：fs.watch 盯 providers.json。magpie 每次改路由（新建组、拖顺序、
 * 加减成员）都会重写这个文件，落盘即回调 → 主进程广播给界面 → 下拉立刻重排。
 * 这跟 magpie 对 DSH 做的那件事是同一个机制，只是方向反了：DSH 由 magpie 写
 * cordis.patch.yml，我们是反过来读 magpie 自己的账本。
 *
 * 只读，不改 magpie 的任何文件。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

/** 成员名像不像“会出图”的（用来把一条路由组判成生图组还是对话组）。 */
const IMAGE_MEMBER =
  /(flux|qwen[-_]?image|seedream|seededit|kling[-_]?image|hy[-_]?image|hunyuan[-_]?image|vidu[-_]?image|minimax[-_]?image|h3[-_]?image|wand[-_]?vega|hidream|cogview|imagen|recraft|dall-?e|\/image-)/i

/** magpie 的配置目录。允许用 MAGPIE_HOME 覆盖（换机器/换 profile 时用）。 */
export function magpieHome() {
  if (process.env.MAGPIE_HOME) return process.env.MAGPIE_HOME
  const home = os.homedir()
  return path.join(home, '.config', 'magpie')
}

export function providersFile() {
  return path.join(magpieHome(), 'providers.json')
}

function readJson(file) {
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  return JSON.parse(text)
}

/**
 * 读全部路由组。
 * @returns {{ok:boolean, file:string, groups:Array<{id,key,name,kind,members,routing,routedAt}>, at:number, reason?:string}}
 */
export function readGroups() {
  const file = providersFile()
  let raw
  try {
    raw = readJson(file)
  } catch (e) {
    return { ok: false, file, groups: [], at: 0, reason: `读不到 magpie 的账本：${String(e.message || e)}` }
  }
  const list = Array.isArray(raw?.groups) ? raw.groups : []
  const groups = list
    .filter((g) => g && g.id)
    .map((g) => {
      const members = Array.isArray(g.members) ? g.members.map(String) : []
      // magpie 界面上关掉的成员记在 off[] 里：members 里仍然留着，但路由/选用时要跳过。
      const off = Array.isArray(g.off) ? g.off.map(String) : []
      const imageHits = members.filter((m) => IMAGE_MEMBER.test(m)).length
      // 半数以上会出图 → 生图组；空组按对话组算（新建还没填成员的组，界面里也让它出现在聊天里）
      const kind = members.length && imageHits * 2 >= members.length ? 'image' : 'chat'
      return {
        id: String(g.id),
        key: `group/${g.id}`,
        name: String(g.name || g.id),
        kind,
        members,
        off,
        routing: g.routing || '',
        routedAt: g.routedAt || '',
      }
    })
  return { ok: true, file, groups, at: Date.now() }
}

/**
 * 某个路由组的启用成员：members 按账本原顺序，扣掉 off 名单里的（关掉的不能选）。
 * 同时接受 `group/ds4.1f` 和 `ds4.1f` 两种写法；带 `#hash` 的成员原样保留。
 * @param {string} groupKey
 * @returns {{ok:boolean, file:string, id:string, name:string, members:string[], off:string[], all:string[], reason?:string}}
 */
export function enabledGroupMembers(groupKey) {
  const raw = String(groupKey || '')
  const id = raw.startsWith('group/') ? raw.slice('group/'.length) : raw
  const r = readGroups()
  if (!r.ok) return { ok: false, file: r.file, id, name: '', members: [], off: [], all: [], reason: r.reason }
  const g = r.groups.find((x) => x.id === id || x.key === raw)
  if (!g) {
    return { ok: true, file: r.file, id, name: '', members: [], off: [], all: [], reason: `路由组「${raw}」不在账本里` }
  }
  const offSet = new Set(g.off)
  const seen = new Set()
  const members = []
  for (const m of g.members) {
    const name = String(m || '').trim()
    if (!name || offSet.has(name) || seen.has(name)) continue
    seen.add(name)
    members.push(name)
  }
  return { ok: true, file: r.file, id: g.id, name: g.name, members, off: g.off, all: g.members }
}

/** 按用途取路由组：kind='image' 只回生图组，'chat' 回除生图组以外的。 */
export function groupsFor(kind) {
  const r = readGroups()
  if (!r.ok) return r
  const groups = kind === 'image' ? r.groups.filter((g) => g.kind === 'image') : r.groups.filter((g) => g.kind !== 'image')
  return { ...r, groups }
}

/** 一份短指纹，用来判“内容真的变了吗”（顺序也算变）。 */
export function groupsSig(kind) {
  const r = groupsFor(kind)
  if (!r.ok) return 'err'
  return r.groups.map((g) => `${g.key}:${g.name}:${g.members.join(',')}`).join('|')
}

/**
 * 盯住账本。magpie 重写这个文件（含“写临时文件再 rename”的情况）都会触发。
 * 返回取消订阅的函数；重复订阅同一个回调不会叠加。
 * @param {(e:{kind:'change'|'rename'|'error', at:number})=>void} cb
 */
const watchers = new Map()

export function watchGroups(cb, { debounceMs = 250 } = {}) {
  if (typeof cb !== 'function') return () => {}
  if (watchers.has(cb)) return watchers.get(cb)

  const file = providersFile()
  const dir = path.dirname(file)
  let timer = null
  let closed = false

  const fire = (kind) => {
    if (closed) return
    clearTimeout(timer)
    timer = setTimeout(() => {
      if (closed) return
      try { cb({ kind, at: Date.now() }) } catch { /* 回调自己炸了不该拖垮主进程 */ }
    }, debounceMs)
    timer.unref?.()
  }

  let onFile = null
  let onDir = null
  try {
    // 文件在 → 盯文件；顺便盯目录，抓“删掉再写回来”（rename 会换 inode，文件 watch 会失效）
    onFile = (_ev, name) => fire(String(name || '') === 'providers.json' || !name ? 'change' : 'change')
    fs.watch(file, { persistent: false }, onFile)
  } catch { /* 文件不在就先只盯目录 */ }
  try {
    onDir = (_ev, name) => {
      if (name && String(name) !== 'providers.json') return
      fire('rename')
      // 文件被换掉了：重新挂一次，否则后面全瞎
      if (onFile) { try { fs.unwatchFile?.(file) } catch { /* 无妨 */ } }
      try { fs.watch(file, { persistent: false }, onFile || (() => fire('change'))) } catch { /* 还没写回来 */ }
    }
    fs.watch(dir, { persistent: false }, onDir)
  } catch { /* 目录都没有就退化成“只能手动刷新” */ }

  const unwatch = () => {
    closed = true
    clearTimeout(timer)
    try { fs.unwatchFile?.(file) } catch { /* 无妨 */ }
    watchers.delete(cb)
  }
  watchers.set(cb, unwatch)
  return unwatch
}

/** 状态：账本在不在、有几条组、路径。界面里显示一行来源说明用。 */
export function bridgeStatus() {
  const r = readGroups()
  return {
    ok: r.ok,
    file: r.file,
    total: r.ok ? r.groups.length : 0,
    image: r.ok ? r.groups.filter((g) => g.kind === 'image').length : 0,
    reason: r.reason || '',
  }
}