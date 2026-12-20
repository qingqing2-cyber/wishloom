/**
 * Agent 预设 —— 「谁坐在导演旁边干活」这件事的可配置版本。
 *
 * 原来只有两个写死的：制作 Agent（core/agent/index.js）和剪辑师（core/editor-agent/index.js）。
 * 人设文本在 prompts/agent.md 与 prompts/editor-agent.md，靠 prompt-loader 的 overlay()
 * 整段盖掉内置兜底。所以「加一个预设」本质上就是「多一份 .md + 记住现在选的是哪份」，
 * 不需要再写一套 Agent 循环 —— 循环（工具表、步数上限、断点续跑）和人格是两件事。
 *
 * 因此每个预设只描述三件事：
 *   runner   跑哪套循环：'maker'（全链路制作）/ 'editor'（只剪）/ 'novel'（只写）
 *   prompt   用 prompts/<promptFile>.md 这份人设
 *   name     下拉里显示什么
 *
 * 2026-12-01 加了第三套 runner 'novel'（写小说）。它**不新建循环**：工具表、
 * 步数、断点续跑全都沿用 maker 那套，只是人设不同、并且被明确告知「别碰分镜和出图」。
 * 见 core/agent/index.js 的 NOVEL_SYSTEM_SHORT 与 runnerOfProject()。
 *
 * 存储：<数据根>/agent-presets.json —— 不放 config.json，因为预设里带人设正文，
 * 塞进配置会让每次 patchConfig 都拖着一坨文本走。
 * 用户预设的人设正文单独写成 prompts/preset-<id>.md，好处是：
 *   ① 走现成的 overlay() 通道，零改动；
 *   ② 用户想手改就直接编辑那个 .md，改完即时生效（overlay 按 mtime 缓存）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promptDir, promptWriteDir } from './prompt-loader.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = path.resolve(HERE, '..')

/**
 * 内置预设。
 *
 * 每条都有 `scope`，决定它出现在哪一栏：
 *   'maker' —— 只在短剧模式出现（制作 Agent）
 *   'editor'—— 只在短剧模式出现（剪辑师）
 *   'novel' —— 只在小说模式出现（小说家）
 *   'any'   —— **通用**：两个模式都看得见、都能选，定义只有一份
 *
 * 为什么「维护者」是 scope:'any' 而不是复制成两条：
 *   复制成两条（一条挂 maker、一条挂 novel）看着能用，实际上是两个独立的预设 ——
 *   用户在短剧那边把人设改了，小说那边还是旧的。这跟「通用」三个字直接矛盾。
 *   一份记录 + 一个 prompt 文件，改哪儿都是改同一处。
 *
 * 那它跑哪套循环？跑**当前项目自己那套**（短剧项目用 maker，小说项目用 novel），
 * 再靠 flavor:'maintain' 把工具表换成维护那一套。所以它不需要写死 runner。
 */
export const BUILTIN_PRESETS = Object.freeze([
  {
    id: 'maker',
    name: '制作 Agent',
    scope: 'maker',
    runner: 'maker',
    promptFile: 'agent',
    description: '从剧本到出片的全链路：拆角色、拆分镜、出图、出视频、配音、剪辑都归它管。',
    builtin: true,
  },
  {
    id: 'editor',
    name: '剪辑师',
    scope: 'editor',
    runner: 'editor',
    promptFile: 'editor-agent',
    description: '跟随本剧集的剪辑路线：剪映草稿或 HyperFrames 本机出片。只剪已有素材，不碰剧本和分镜。',
    builtin: true,
  },
  {
    id: 'novelist',
    name: '小说家',
    scope: 'novel',
    runner: 'novel',
    promptFile: 'novel-agent',
    description: '只管把小说写出来：定设定、拉大纲、写正文、管人物与伏笔。不碰分镜、不出图。',
    builtin: true,
  },
  {
    id: 'tomato-publisher',
    name: '番茄发布',
    scope: 'novel',
    runner: 'novel',
    flavor: 'tomato-publish',
    promptFile: 'tomato-publisher-agent',
    description: '专管番茄作家专区里的建书、章节填写与发布；可只读当前本地小说项目作为上传来源，不修改本地稿件。',
    builtin: true,
  },
  {
    id: 'maintainer',
    name: '维护者',
    scope: 'any',
    flavor: 'maintain',
    promptFile: 'maintainer-agent',
    description: '只管给这个软件添零件：上网找 MCP 服务 / skill / 插件，装进来、停用、卸掉。不碰剧本、不出图。',
    builtin: true,
  },
])

/**
 * 允许的 runner —— 三套循环真实存在，别的名字一律拒绝。
 *
 * 「维护者」不是第四个 runner：它借用项目自己那套循环（同一个 agentSend、
 * 同一个项目面板），只是把工具表换成维护那一套。所以它用 flavor 标记，不进 RUNNERS ——
 * 否则 runnerOfProject 会把每个项目都当成维护项目。
 */
export const RUNNERS = ['maker', 'editor', 'novel']

/** 预设的归属范围。老数据没有 scope 的，按 runner 算。 */
export function scopeOf(p) {
  const s = String(p?.scope || '').trim()
  if (s === 'any' || RUNNERS.includes(s)) return s
  return RUNNERS.includes(p?.runner) ? p.runner : 'maker'
}

/**
 * 这个预设在这个 runner 下能不能用。
 *
 * 'any'（通用）只覆盖**创作的两个模式**（maker / novel）。剪辑页（editor）
 * 是另一条独立循环、另一套工具表，把维护者挂进去会让「剪辑师」这个坑被占掉，
 * 用户在剪辑页点开就找不到剪片的人了。
 */
export function appliesTo(p, runner) {
  const sc = scopeOf(p)
  if (sc === 'any') return runner === 'maker' || runner === 'novel'
  return sc === runner
}

const FILE_NAME = 'agent-presets.json'

function presetsFile(dataRoot) {
  return path.join(dataRoot, FILE_NAME)
}

function readStore(dataRoot) {
  try {
    const raw = fs.readFileSync(presetsFile(dataRoot), 'utf8')
    const obj = JSON.parse(raw)
    return obj && typeof obj === 'object' ? obj : {}
  } catch {
    return {}
  }
}

function writeStore(dataRoot, obj) {
  const f = presetsFile(dataRoot)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  // 原子写：先 .tmp 再 rename，断电不会留下半个 JSON
  const tmp = `${f}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8')
  fs.renameSync(tmp, f)
}

/** 预设 id 只允许小写字母数字与连字符，避免拿它拼路径时出意外。 */
function safeId(raw) {
  const s = String(raw ?? '').trim()
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(s)) throw new Error(`非法的预设 id：${s || '(空)'}`)
  return s
}

function userPresets(dataRoot) {
  const s = readStore(dataRoot)
  const list = Array.isArray(s.items) ? s.items : []
  return list
    .filter((p) => p && typeof p === 'object' && p.id)
    .map((p) => {
      const scope = scopeOf(p)
      return {
        id: String(p.id),
        name: String(p.name || p.id),
        scope,
        // 通用预设不绑死 runner：跑到哪个项目里就用那个项目自己的循环
        runner: scope === 'any' ? '' : scope,
        flavor: String(p.flavor || ''),
        promptFile: String(p.promptFile || `preset-${p.id}`),
        description: String(p.description || ''),
        builtin: false,
      }
    })
}

/**
 * 全部预设 = 内置几个 + 用户自己加的（同名不覆盖，内置永远在前）。
 */
export function listPresets(dataRoot) {
  return [...BUILTIN_PRESETS.map((p) => ({ ...p })), ...userPresets(dataRoot)]
}

/**
 * 某个模式看得见的预设。
 *
 * 分两栏用：`scope === runner` 的是这一模式专属，`scope === 'any'` 的是通用。
 * 传 'any' 只取通用的那一批。
 */
/**
 * 某个模式看得见的预设（界面分栏就用它）。
 *
 * 注意「短剧模式」其实是**两个循环**：制作 Agent（maker）与剪辑师（editor）。
 * 所以问 'maker' 时要把 editor 那批一起给 —— 界面上短剧那一块本来就并排画两张卡。
 * 剪辑页是独立的设置页，问 'editor' 时只回它自己那一条（通用不进来）。
 */
export function presetsFor(dataRoot, runner) {
  const all = listPresets(dataRoot)
  const want = String(runner || '')
  if (!want) return all
  if (want === 'any') return all.filter((p) => scopeOf(p) === 'any')
  if (want === 'maker') {
    return all.filter((p) => {
      const sc = scopeOf(p)
      return sc === 'maker' || sc === 'editor' || sc === 'any'
    })
  }
  return all.filter((p) => appliesTo(p, want))
}

/**
 * 每个 runner 各自记着「现在选的是谁」。
 *
 * 以前只有**一个** active —— 三个 runner 抢一个坑。后果很具体：
 * 在小说模式把「小说家」设成 active，短剧模式的「制作 Agent」也跟着变成
 * 「小说家」（虽然 promptFileForRunner 会兜底回制作人设，但界面上显示的名字
 * 就串了：短剧那边写着「小说家」，跑的是制作 Agent 的循环）。用户看到的就是
 * 「两个模式的 agent 混在一起」。
 *
 * 现在按 runner 分开存。旧数据里的字符串 active 会在读取时自动归到它自己的
 * runner 下 —— 老用户升级上来，各自模式里选的那个人不会丢。
 */
function activeMap(dataRoot) {
  const s = readStore(dataRoot)
  const map = s.activeByRunner && typeof s.activeByRunner === 'object' ? { ...s.activeByRunner } : {}
  // 老格式：{ active: 'editor' } —— 把它挂到那个预设自己的 runner 上
  if (typeof s.active === 'string' && s.active) {
    const all = listPresets(dataRoot)
    const hit = all.find((p) => p.id === s.active)
    if (hit && !map[hit.runner]) map[hit.runner] = hit.id
  }
  return map
}

/**
 * 某个 runner 现在选中的预设。
 *
 * 不传 runner 时退回「任意一个能用的」，只为兼容老调用；新代码都应该传。
 */
export function getActivePreset(dataRoot, runner = '') {
  const all = listPresets(dataRoot)
  if (!runner) {
    const map = activeMap(dataRoot)
    const anyId = Object.values(map).find((id) => all.some((p) => p.id === id))
    return all.find((p) => p.id === anyId) || all[0]
  }
  const map = activeMap(dataRoot)
  const want = map[runner]
  const hit = all.find((p) => p.id === want && appliesTo(p, runner))
  if (hit) return hit
  // 没选 / 选中的那条在这个模式里用不了：退回这个模式自己的内置预设。
  // 通用预设（scope:'any'）排在后面 —— 默认不该是维护者，那太意外了。
  return (
    BUILTIN_PRESETS.find((p) => scopeOf(p) === runner) ||
    BUILTIN_PRESETS.find((p) => scopeOf(p) === 'any') ||
    all[0]
  )
}

/** 每个 runner 现在是谁 —— 界面要一次画好几栏时用这个。 */
export function activeByRunner(dataRoot) {
  const out = {}
  for (const r of RUNNERS) out[r] = getActivePreset(dataRoot, r)?.id || ''
  return out
}

/**
 * 当前预设的「变体」—— 同一个循环下换一套工具表的开关。
 *
 * 现在只有一种：flavor === 'maintain'（维护者）。它借用项目自己那套循环，
 * 但工具表换成上网搜 / 装 / 卸那一套，并且看不到出图写文那些。
 *
 * 为什么不做成第四个 runner：
 *   runner 是由**项目自己的 mode** 决定的（runnerOfProject），项目只有
 *   drama / novel 两种。加第四个 runner 意味着没有任何项目会选中它，
 *   等于写了个永远跑不到的分支。用 flavor 挂上去，用户在预设卡片上一点就换过来。
 */
export function activeFlavor(dataRoot, runner) {
  const p = getActivePreset(dataRoot, runner)
  return p && appliesTo(p, runner) ? String(p.flavor || '') : ''
}

export function setActivePreset(dataRoot, id) {
  const all = listPresets(dataRoot)
  const hit = all.find((p) => p.id === String(id ?? ''))
  if (!hit) throw new Error(`没有这个预设：${id}`)
  const sc = scopeOf(hit)
  const s = readStore(dataRoot)
  const next = { ...(s.activeByRunner || {}) }
  if (sc === 'any') {
    // 通用预设：两个创作模式一起换 —— 用户要的就是「一个模式改了另一个也跟着改」。
    // editor（剪辑页）不动：它是另一条独立的循环，跟这两个不是一回事。
    next.maker = hit.id
    next.novel = hit.id
  } else {
    // 专属预设：只换自己那个坑，不会把另一个模式的选择顶掉
    next[sc] = hit.id
  }
  s.activeByRunner = next
  delete s.active
  writeStore(dataRoot, s)
  return hit
}

/** 某个 runner 现在该用哪份人设（返回 promptFile，交给 overlay()）。 */
export function promptFileForRunner(dataRoot, runner) {
  const active = getActivePreset(dataRoot, runner)
  if (active && appliesTo(active, runner)) return active.promptFile
  // 那个 runner 一个预设都没有（理论上不会，内置永远在）：退回硬编码名字
  const fallback = BUILTIN_PRESETS.find((p) => scopeOf(p) === runner)
  return fallback ? fallback.promptFile : (runner === 'editor' ? 'editor-agent' : runner === 'novel' ? 'novel-agent' : 'agent')
}

/**
 * 用户预设的人设正文存在**可写层** `prompts/preset-<id>.md`。
 *
 * 为什么不是 `promptDir()`：那是内置层（仓库里的 prompts/），打包成 asar 后只读，
 * 安装版上一「新建预设」就写失败。可写层 = `<userData>/prompts/`，由 main.js 注入。
 */
function promptFilePath(promptFile) {
  return path.join(promptWriteDir(), `${promptFile}.md`)
}

export function readPresetPrompt(dataRoot, id) {
  const all = listPresets(dataRoot)
  const hit = all.find((p) => p.id === String(id ?? ''))
  if (!hit) throw new Error(`没有这个预设：${id}`)
  // 先读用户可写层；没有就回落仓库内置 prompts/（全新环境里内置预设不能是空串，B14）。
  const dirs = [...new Set([promptWriteDir(), promptDir()].filter(Boolean))]
  for (const dir of dirs) {
    const file = path.join(dir, `${hit.promptFile}.md`)
    try {
      const raw = fs.readFileSync(file, 'utf8')
      // 用户自己存的是 wrapPrompt 格式，原样返回；内置的整段覆盖 md 带 SYSTEM + USER，
      // 预设卡只编辑人设（SYSTEM 段），这里抠出 SYSTEM 正文再包回同一格式，UI stripPromptWrap 才对得上。
      const builtinFile = path.resolve(promptDir(), `${hit.promptFile}.md`)
      if (path.resolve(file) !== builtinFile) return raw
      const m = /^=====\s*SYSTEM\s*=====\s*$/im.exec(raw)
      if (!m) return raw
      const rest = raw.slice(m.index + m[0].length)
      const end = /^=====\s*(SYSTEM|USER)\s*=====\s*$/im.exec(rest)
      return wrapPrompt(end ? rest.slice(0, end.index) : rest)
    } catch {
      /* 这一层没有，继续回落 */
    }
  }
  return ''
}

/**
 * 把纯人设正文包成 prompt-loader 认的「整段覆盖」格式。
 *
 * 用 SYSTEM 段而不是「追加模式」：预设是完整人格，不是给内置人格打的补丁。
 * 追加模式会把两套规矩叠在一起，越加越乱。
 */
function wrapPrompt(text) {
  const body = String(text ?? '').trim()
  return `<!-- 预设人设。整段覆盖 SYSTEM；可用 {{toolCatalog}} / {{projectCtxText}} / {{historyText}} / {{systemShort}}。 -->\n===== SYSTEM =====\n${body}\n`
}

/**
 * 新建一个预设。scope 决定它出现在哪一栏（maker / editor / novel / any），
 * prompt 是初始人设正文。
 *
 * 老调用传 runner 也认：runner 有值、scope 没值，就按 runner 算归属。
 */
export function addPreset(dataRoot, { name, runner = '', scope = '', description = '', prompt = '' } = {}) {
  const nm = String(name ?? '').trim()
  if (!nm) throw new Error('预设要有个名字')
  const sc = scopeOf({ scope: scope || runner || 'maker' })
  if (sc !== 'any' && !RUNNERS.includes(sc)) throw new Error(`不认识的归属：${sc}`)
  const all = listPresets(dataRoot)
  if (all.some((p) => p.name === nm)) throw new Error(`已经有一个叫「${nm}」的预设了`)

  const id = `p-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const promptFile = `preset-${id}`
  fs.mkdirSync(promptWriteDir(), { recursive: true })
  const starter = prompt || defaultPromptFor(sc)
  fs.writeFileSync(promptFilePath(promptFile), wrapPrompt(starter), 'utf8')

  const s = readStore(dataRoot)
  s.items = Array.isArray(s.items) ? s.items : []
  s.items.push({ id, name: nm, scope: sc, promptFile, description: String(description || '') })
  writeStore(dataRoot, s)
  return { id, name: nm, scope: sc, runner: sc === 'any' ? '' : sc, promptFile, description: String(description || ''), builtin: false }
}

/** 改名字 / 改说明 / 改人设正文 / 改归属。内置预设只允许改正文（名字是界面上认人的锚）。 */
export function updatePreset(dataRoot, id, patch = {}) {
  const all = listPresets(dataRoot)
  const hit = all.find((p) => p.id === String(id ?? ''))
  if (!hit) throw new Error(`没有这个预设：${id}`)

  if (typeof patch.prompt === 'string') {
    fs.mkdirSync(promptWriteDir(), { recursive: true })
    fs.writeFileSync(promptFilePath(hit.promptFile), wrapPrompt(patch.prompt), 'utf8')
  }

  if (hit.builtin) {
    if (patch.name && String(patch.name).trim() && String(patch.name).trim() !== hit.name) {
      throw new Error('内置预设不能改名（它是界面上的锚），要自定义请新建一个')
    }
    return { ...hit, prompt: readPresetPrompt(dataRoot, id) }
  }

  const s = readStore(dataRoot)
  const items = Array.isArray(s.items) ? s.items : []
  const i = items.findIndex((p) => p && p.id === hit.id)
  if (i >= 0) {
    if (patch.name) {
      const nm = String(patch.name).trim()
      if (!nm) throw new Error('预设要有个名字')
      if (all.some((p) => p.id !== hit.id && p.name === nm)) throw new Error(`已经有一个叫「${nm}」的预设了`)
      items[i].name = nm
    }
    if (patch.description !== undefined) items[i].description = String(patch.description || '')
    const wantScope = patch.scope !== undefined ? patch.scope : patch.runner
    if (wantScope !== undefined) {
      const sc = scopeOf({ scope: wantScope })
      if (sc !== 'any' && !RUNNERS.includes(sc)) throw new Error(`不认识的归属：${wantScope}`)
      items[i].scope = sc
      delete items[i].runner
    }
    s.items = items
    writeStore(dataRoot, s)
  }
  return { ...listPresets(dataRoot).find((p) => p.id === hit.id), prompt: readPresetPrompt(dataRoot, id) }
}

/** 删预设：内置的不许删；删的是当前选中的就顺手把 active 清掉。 */
export function removePreset(dataRoot, id) {
  const all = listPresets(dataRoot)
  const hit = all.find((p) => p.id === String(id ?? ''))
  if (!hit) throw new Error(`没有这个预设：${id}`)
  if (hit.builtin) throw new Error('内置预设不能删')
  const s = readStore(dataRoot)
  s.items = (Array.isArray(s.items) ? s.items : []).filter((p) => p && p.id !== hit.id)
  if (s.active === hit.id) delete s.active
  writeStore(dataRoot, s)
  try {
    fs.unlinkSync(promptFilePath(hit.promptFile))
  } catch {
    /* 文件本来就不在，不算失败 */
  }
  return { id: hit.id, removed: true }
}

/** 新建预设时的起步人设：把内置那份原样抄过来，用户在它上面改比面对空白页强。 */
function defaultPromptFor(scope) {
  const base =
    BUILTIN_PRESETS.find((p) => scopeOf(p) === scope) ||
    BUILTIN_PRESETS.find((p) => scopeOf(p) === 'any') ||
    BUILTIN_PRESETS[0]
  try {
    const raw = fs.readFileSync(path.join(promptDir(), `${base.promptFile}.md`), 'utf8')
    // 内置文件是「整段覆盖」格式，抠出 SYSTEM 段正文再复用
    const m = /^=====\s*SYSTEM\s*=====\s*$/im.exec(raw)
    if (!m) return raw.trim()
    const rest = raw.slice(m.index + m[0].length)
    const end = /^=====\s*(SYSTEM|USER)\s*=====\s*$/im.exec(rest)
    return (end ? rest.slice(0, end.index) : rest).trim()
  } catch {
    return `你是许愿台里的一个 Agent。${PROJECT_ROOT ? '' : ''}`
  }
}
