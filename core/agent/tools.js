/**
 * 许愿台 Agent —— 工具表（读取 + 文本写入 + 汇总）。
 *
 * 这张表就是 Agent 的"手脚"：表里没有的事它做不到；表里每一件事，
 * 都是软件界面上本来就能点的那个按钮。所以它按表走完一遍，得到的东西
 * 跟你自己手点一遍**完全一样**，不会多出另一套数据结构。
 *
 * kind 三种：
 *   read —— 只读，随时可跑，不问人
 *   text —— 改卡里的文字字段（描述 / 分镜 / 台词 / 章节 / 正文），可回滚
 *   gen  —— 跑模型出图出视频配音剪辑，慢且花钱，跑之前**必须问人**（tools-gen.js）
 *
 * run(ctx, args) 返回 { ok, summary, ... }：summary 是给 Agent 看的一句话结果。
 * 返回体必须短 —— 它整段进模型上下文。
 *
 * 2026-12-01 双模式：表按模式切（toolsForMode）。小说模式**看不到**分镜/出图/剪辑那批工具，
 * 短剧模式也看不到写正文那批 —— 光靠人设里写「不要用」是拦不住的，模型急起来照样会调。
 * 所以隔离做在工具解析这一层：toolByName(name, mode) 直接返回 null。
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { app } from 'electron'
import * as promptLoader from '../prompt-loader.js'
import { novelRoot, writeCharacters } from '../novel-fs.js'
import { readProject, writeProject, loadConfig, dataRoot } from '../store.js'
import {
  generateShots,
  patchShotScript,
  patchShotLines,
  deleteShots,
  regenerateShotScript,
  regenerateShotLines,
  patchCharacter,
  patchChapter,
  CHARACTER_EDITABLE_FIELDS,
  selectCardVersion,
  generateShotImage,
  generateShotVideo,
  generateShotAudio,
} from '../project-flow.js'
import * as manuscript from '../manuscript.js'
import { normalizeMode } from '../modes.js'
import { chapterPosition, CHAPTER_ORDER_NOTE } from '../chapter-identity.js'
import * as blueprint from '../blueprint.js'
import * as chapterBrief from '../chapter-brief.js'
import * as relationGraph from '../relation-graph.js'
import * as threads from '../threads.js'
import { TOMATO_BROWSER_TOOLS } from './tools-tomato-browser.js'
import * as library from '../library.js'
import * as embeddings from '../embeddings.js'
import { retrievalCfg } from '../retrieval-config.js'
import * as novelDoc from '../novel-doc.js'
import { removeDraftWithRecord } from '../jianying/index.js'
import { deleteFilm as deleteFilmRecord } from '../film.js'
import * as audio from '../audio.js'
import * as music from '../music.js'
import * as compact from '../compact.js'
import * as toolOutput from '../tool-output.js'
import * as memory from '../memory.js'
import * as nebula from '../nebula.js'
import { boardLoad, boardAct, boardReseed, boardGenPlan } from '../board/actions.js'
import { CLOUD_TOOLS } from './tools-cloud.js'
import { preflightGate } from '../flow/preflight.js'
import { auditShots } from '../shot-qa.js'
import { GEN_TOOLS } from './tools-gen.js'
import { PLUGIN_TOOLS } from './tools-plugin.js'
import { MAINTAIN_TOOLS } from './tools-maintain.js'
import { NET_TOOLS } from './tools-net.js'
import { OPS_TOOLS } from './tools-ops.js'
import { FS_TOOLS, SEARCH_TOOLS } from './tools-fs.js'
import { listSkills, readSkill } from './skills.js'
import { listMgStyles, getMgStyle } from '../mg-styles.js'
import { listEnabledServers, serverTools, serverCall, serverResources, serverRead } from '../mcp/servers.js'
import { flowCall as flowBridgeCall, FLOW_ACTIONS } from '../flow/bridge.js'
import { CAP_TOOLS } from '../dsh-lite/tools.js'
import { EXPERT_TOOLS } from './tools-expert.js'
import { activeExpertPackage } from '../experts/index.js'
import { currentMemberRole } from '../experts/runtime.js'
import { disabledToolNames, bundleOfTool } from '../dsh-lite/registry.js'
import { readState } from '../dsh-lite/state.js'
import { isWriteTool } from './policy.js'

const ok = (summary, extra = {}) => ({ ok: true, summary, ...extra })
const bad = (summary, extra = {}) => ({ ok: false, summary, ...extra })

/** 字段太长就砍掉尾巴 —— Agent 不需要看完整段英文描述，它需要看"有没有、开头像不像"。 */
const clip = (s, n = 300) => {
  const t = String(s ?? '').trim()
  return t.length > n ? `${t.slice(0, n)}…（共 ${t.length} 字）` : t
}

/* 提示词模板工具共用：语言/层只认设置页那几个值，写错就按缺省走。 */
const PROMPT_LANGS = ['zh-CN', 'en-US']
const promptLangOf = (a) => {
  const L = String(a?.lang || a?.language || 'zh-CN')
  return PROMPT_LANGS.includes(L) ? L : 'zh-CN'
}
const promptScopeOf = (a) => (String(a?.scope || 'user') === 'project' ? 'project' : 'user')
const withPromptRootsForAgent = (projectId) => {
  promptLoader.setPromptRoots({
    userDir: path.join(app.getPath('userData'), 'prompts'),
    projectDir: projectId ? path.join(novelRoot(String(projectId)), '提示词') : '',
  })
}

/** 这一镜的脚本数据（shoth 顶层字段 + script 最新版 data 的合并视图）。 */
function scriptData(shot) {
  const v = shot?.script?.versions?.[(shot.script.current ?? 1) - 1]
  return v?.data ?? {}
}

/** 分镜某个字段可能躺在顶层，也可能躺在 script 里，两处都找。 */
function field(shot, key) {
  const v = shot?.[key]
  if (v !== undefined && v !== null && v !== '') return v
  return scriptData(shot)?.[key]
}

/**
 * 按 key 找章节：先精确匹配 id，再精确匹配完整章名，最后才做包含匹配。
 * 包含匹配命中多章时不瞎选（返回多个，由调用方报错列出候选）。
 */
function chapterMatches(p, key) {
  const chs = p?.chapters ?? []
  if (!key) return chs.length ? [chs[0]] : []
  const k = String(key)
  const byId = chs.filter((c) => c.id === k)
  if (byId.length) return byId
  const exact = chs.filter((c) => String(c.name) === k)
  if (exact.length) return exact
  return chs.filter((c) => String(c.name || '').includes(k))
}

const pickChapter = (p, key) => {
  const list = chapterMatches(p, key)
  return list.length === 1 ? list[0] : null
}

/** 给工具用：返回 { ch } 或 { error }（找不到 / 模糊命中多章都写清原因）。 */
function pickChapterResult(p, key) {
  const list = chapterMatches(p, key)
  if (list.length === 1) return { ch: list[0] }
  if (!list.length) return { error: `找不到这一章：${key ?? '（没给章）'}` }
  return {
    error: `「${key}」匹配到 ${list.length} 章：${list.map((c) => `${c.id}「${c.name}」`).join('、')}。请传完整的章 id 或完整章名。`,
  }
}

const findChar = (p, key) =>
  (p?.characters ?? []).find((c) => c.id === key || c.name === key || (c.aliases ?? []).includes(key)) || null

const shotHas = (s, kind) => Boolean(s?.[kind]?.versions?.length)

/** 「这一镜现在长什么样」—— 给 Agent 看的一行摘要。 */
function shotLine(s) {
  const lines = (s.lines ?? [])
    .map((l) => `${l.who}：${clip(l.text, 26)}`)
    .join(' / ')
  const flags = [
    shotHas(s, 'image') ? `图v${s.image.versions.length}` : '无图',
    shotHas(s, 'video') ? `视频v${s.video.versions.length}` : '无视频',
    shotHas(s, 'audio') ? '有配音' : '无配音',
  ].join('·')
  return `${s.id}｜${s.duration ?? '?'}s｜${s.shotSize || '—'}｜${flags}｜${lines || '（无台词）'}`
}

/** 「镜号区间」过滤：'C01-S24' 到 'C01-S29'。 */
function inRange(id, from, to) {
  if (from && id < from) return false
  if (to && id > to) return false
  return true
}

// =================================================================== 读取类

/**
 * 手册分两层，和 prompt-loader 一致：
 *   · 用户层 `<userData>/prompts/agent-manual.md` —— 可写，remember 写这里；
 *   · 内置层 `prompts/agent-manual.md`（安装包内）—— 只读，用户层不存在时才读。
 *
 * 为什么不能只留一层：打包成 asar 之后内置层在只读虚拟文件系统里，
 * 原来「直接往 prompts/agent-manual.md 追加」在安装版上必然写失败
 * —— Agent 每记一条经验都会拿到「手册写不进去」。
 */
const MANUAL_BUILTIN = path.join(promptLoader.promptDir(), 'agent-manual.md')
function manualUserFile() {
  // prompt-loader 的 userDir 由 main.js 注入；没注入时退回 electron 的 userData。
  const injected = promptLoader.promptRoots()?.userDir
  const base = injected || path.join(app.getPath('userData'), 'prompts')
  return path.join(base, 'agent-manual.md')
}
/** 读手册：用户层优先，没有就读内置层。 */
async function readManual() {
  const user = manualUserFile()
  try {
    return { file: user, text: await fs.readFile(user, 'utf8'), layer: 'user' }
  } catch { /* 落到内置层 */ }
  try {
    return { file: MANUAL_BUILTIN, text: await fs.readFile(MANUAL_BUILTIN, 'utf8'), layer: 'builtin' }
  } catch {
    return { file: user, text: '', layer: 'none' }
  }
}
const MANUAL_TOPICS = ['分镜', '画风', '服装', '镜头', '参考图', '循环', '配乐']

const READ_TOOLS = [
  {
    name: 'read_manual',
    kind: 'read',
    label: '读制作手册',
    desc:
      '遇到不知道该怎么做的情况，先读这里。手册按主题分节，写的是这个项目真踩过的坑：' +
      '分镜怎么切才不像 PPT、画风为什么会分裂、洗澡的戏为什么还穿着外套、参考图为什么带错年龄、' +
      '工具反复失败怎么脱身、配乐什么时候该加。不传 topic 就返回目录。',
    params: { topic: '主题：分镜 / 画风 / 服装 / 镜头 / 参考图 / 循环 / 配乐。不传则返回目录' },
    run: async (ctx, a) => {
      const got = await readManual()
      const md = got.text
      if (!md) {
        return bad('没找到 prompts/agent-manual.md')
      }
      const topic = String(a?.topic ?? '').trim()
      if (!topic) {
        return ok('手册目录（带 topic 读具体一节）', {
          topics: MANUAL_TOPICS,
          hint: '例如 read_manual({topic:"画风"})',
        })
      }
      const sec = md
        .split(/^## /m)
        .slice(1)
        .find((s) => s.split('\n')[0].trim().includes(topic))
      if (!sec) return bad(`手册里没有「${topic}」这一节。可选：${MANUAL_TOPICS.join(' / ')}`)
      return ok(`手册 · ${sec.split('\n')[0].trim()}`, { text: sec.slice(0, 2600) })
    },
  },
  {
    name: 'remember',
    kind: 'read', // 只往手册里追加一条，不动项目数据，所以不用停下等人点头
    label: '记一条经验（只写手册）',
    desc:
      '干完一段活，把「下次遇到同类情况该怎么做」追加进项目手册（prompts/agent-manual.md）。' +
      '写的是**可复用的做法**，不是这一镜的流水账：症状 → 为什么 → 怎么做，两三句话。' +
      '同一件事别记两遍（拿不准先 read_manual 看一眼）。这就是你的长期记忆 —— 这次的结论留在手册里，下次不用再踩一遍。',
    params: {
      topic: '归到哪一节：分镜 / 画风 / 服装 / 镜头 / 参考图 / 循环（新主题也可以，会自动开一节）',
      lesson: '这条经验本身，两三句话',
    },
    run: async (ctx, a) => {
      const topic = String(a.topic || '').trim() || '杂项'
      const lesson = String(a.lesson || '').trim()
      if (!lesson) return bad('没给 lesson —— 要记的那句话呢？')
      if (lesson.length < 8) return bad('太短了，写清楚「下次该怎么做」，至少一句完整的话。')
      // 读的时候两层都看（用户层优先），写的时候只写用户层。
      const got = await readManual()
      let cur = got.text || '# 漫剧制作手册\n'
      const sec = `## ${topic}`
      const today = new Date().toISOString().slice(0, 10)
      const mark = `\n- （${today} / Agent 记）${lesson}\n`
      const i = cur.indexOf(sec)
      let next
      if (i < 0) {
        next = `${cur.replace(/\s*$/, '')}\n\n${sec}\n${mark}` // 新主题：自己开一节
      } else {
        const j = cur.indexOf('\n## ', i + sec.length) // 插到这一节末尾（下一节之前）
        next = j < 0 ? `${cur.replace(/\s*$/, '')}\n${mark}` : `${cur.slice(0, j)}${mark}${cur.slice(j)}`
      }
      const target = manualUserFile()
      try {
        await fs.mkdir(path.dirname(target), { recursive: true })
        await fs.writeFile(target, next, 'utf8')
      } catch (e) {
        return bad(`手册写不进去：${String(e?.message || e).slice(0, 160)}`)
      }
      return ok(`记进手册「${topic}」一节了（下次 read_manual({topic:"${topic}"}) 就能读到）。`, {
        file: target,
      })
    },
  },
  {
    name: 'set_progress',
    kind: 'read', // 只写项目自己的进度字段，不动画面不动产物也不花钱，所以不用停下问
    label: '记一下进度（断点续跑）',
    desc:
      '长活（修一批镜、出一批图、做一整章）开始时记一次，每做完几个镜更新一次，把「在做什么、做到哪、下一步是什么」写进项目里。' +
      '重启软件或者换人接手时，它会出现在系统提示的【进度】那一行，你就能接着往下干，不用重新翻历史。' +
      '整段活干完时把它清掉（done = total，note 写「已完成」）。别每改一镜都记一次，一批一记就够。',
    params: {
      task: '这次要做的整件事，一句话',
      done: '已经做完多少（数字）',
      total: '一共多少（数字，说不准就不填）',
      note: '具体做到哪了 + 下一步做什么',
    },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const n = (v) => {
        const x = Number(v)
        return Number.isFinite(x) ? x : null
      }
      const prev = p.agent?.progress ?? {}
      const prog = {
        task: String(a.task || prev.task || '').trim(),
        done: n(a.done) ?? prev.done ?? null,
        total: n(a.total) ?? prev.total ?? null,
        note: String(a.note || '').trim(),
        at: Date.now(),
      }
      if (a.clear) {
        p.agent = { ...(p.agent ?? {}), progress: null }
        await writeProject(p)
        return ok('进度已清空 —— 下次接手不会看到旧任务。')
      }
      if (!prog.task && !prog.note) return bad('task 和 note 至少给一个，不然记了等于没记。')
      p.agent = { ...(p.agent ?? {}), progress: prog }
      await writeProject(p)
      const cnt = prog.total ? `（${prog.done ?? 0}/${prog.total}）` : prog.done != null ? `（已做 ${prog.done}）` : ''
      return ok(`进度记下了${cnt}：${prog.task || prog.note}。重启后我会自己看到它。`)
    },
  },
  {
    name: 'list_skills',
    kind: 'read',
    label: '看有哪些 skill',
    desc:
      '列出这台机器上装好的 skill（一套套成套的做法，比如怎么拆分镜、怎么写视频提示词、怎么修图）。' +
      '当前请求已经附带本模式实时可用技能目录；任务匹配描述或用户点名时，无需提醒就主动 read_skill 读正文再做。' +
      '需要重新查目录时使用本工具。短剧与小说技能按 scope 隔离，标为 common 的技能可跨模式使用。',
    params: {},
    run: async (ctx) => {
      const mode = normalizeMode(ctx?.projectMode || ctx?.mode || 'drama')
      const all = await listSkills(mode)
      const where = mode === 'novel' ? '小说模式（skills-novel/）' : '短剧模式（skills/）'
      const on = all.filter((s) => s.enabled !== false)
      if (!on.length) {
        return bad(
          all.length
            ? `${where}装了 ${all.length} 个 skill，但全被停用了。要用哪一个：让用户在设置 → Skill 里打开。`
            : `${where}一个 skill 都没装（找不到项目的 ${mode === 'novel' ? 'skills-novel/' : 'skills/'}、数据根的 plugins/）`,
        )
      }
      return ok(`能用 ${on.length} 个 skill${all.length > on.length ? `（另有 ${all.length - on.length} 个被停用）` : ''}`, {
        mode,
        skills: on.map((s) => ({
          name: s.dir,
          dir: s.dir,
          displayName: s.name,
          about: String(s.description || '（这个 skill 没写 description）'),
          scope: s.scope,
          relevent: s.score > 0 ? (mode === 'novel' ? '跟写作有关' : '跟漫剧有关') : '(可能无关)',
        })),
        hint: '按 name/dir 字段调用 read_skill({name:"…"})；displayName 仅用于展示。',
      })
    },
  },
  {
    name: 'read_skill',
    kind: 'read',
    label: '读一套做法',
    desc:
      '把一个 skill 的正文读进来（里面有步骤、表格、硬规则、现成的模板），然后照它做。' +
      '需要读取该 skill 附带的参考文档时，可传 skill 目录内的相对路径 file（例如 references/pov-guide.md）。' +
      '**这是「按某套成熟做法干活」的入口**：任务匹配 Skill 适用描述或用户点名时，无需提醒就主动读取并按正文执行。' +
      'name 使用技能目录调用标识；正文不在当前上下文时重新读取，需要 Skill 内参考文档时传 file 相对路径。',
    params: {
      name: 'skill 名字，例如 manju-shot-video-prompt',
      file: '可选：skill 内相对文件路径，例如 references/pov-guide.md',
      maxChars: '可选：最多返回多少字，默认 20000（上限 30000）',
    },
    run: async (ctx, a) => {
      const name = String(a?.name ?? a?.skill ?? '').trim()
      if (!name) return bad('要给名字，例如 read_skill({name:"manju-shot-video-prompt"})')
      try {
        const file = String(a?.file ?? '').trim()
        const mode = normalizeMode(ctx?.projectMode || ctx?.mode || 'drama')
        // 默认 20000：sepia（1.7 万字）、novel-writing（1.25 万字）这类长 SKILL.md
        // 按老的 12000 截，末尾的守则整段看不到。最多 30000，单个结果仍在 spill 阈值内。
        const asked = Number(a?.maxChars)
        const maxChars = Number.isFinite(asked) && asked > 0 ? Math.max(1000, Math.min(30000, Math.floor(asked))) : 20000
        const s = await readSkill(name, { mode, file, maxChars })
        return ok(`skill · ${s.name}${file ? ` / ${file}` : ''}`, {
          about: clip(s.description, 160),
          file: s.file,
          root: s.root,
          chars: s.chars,
          truncated: s.truncated,
          text: s.text,
        })
      } catch (e) {
        return bad(String(e?.message || e))
      }
    },
  },
  {
    name: 'list_mgstyles',
    kind: 'read',
    label: '查动效风格（只在用代码做视频时）',
    desc:
      '查「代码动画施工说明」索引 —— 片头 / 转场 / 花字 / 数据动效这类**用代码（Canvas/SVG/CSS/WebGL）做视频**时才用，' +
      '里面有这套风格怎么动、用什么曲线、多少时长、适合什么情绪。' +
      '**只在导演明确要求「用代码做视频 / 做片头 / 做转场 / 做花字」时才调它**；平时出图、拆分镜、写正文都不需要，别为了保险先读一遍（很占上下文）。' +
      '这是独立轴：跟出图画风（project.style）完全无关，读到的内容不许写进 composePrompt、不许写进 project.style。',
    params: {
      q: '关键词，例如 粒子 / 字雨 / 转场。不传就返回全部（按系列分组）',
      series: '系列：AG / M / V / X / CUSTOM。不传=全部',
    },
    run: async (ctx, a) => {
      const q = String(a?.q ?? a?.query ?? '').trim()
      const series = String(a?.series ?? '').trim()
      const rows = listMgStyles({ q, series, limit: q ? 12 : 200 })
      if (!rows.length) {
        return bad('没有匹配的动效风格' + (q ? '（q=' + q + '）' : '') + '。换个词试试，或不传 q 看全部。')
      }
      return ok('动效风格 ' + rows.length + ' 条' + (q ? '（关键词 ' + q + '）' : ''), {
        note: '这些是代码动画的施工说明，不是出图 tag。要哪一条的正文：read_mgstyle({id:"…"})',
        styles: rows.map((e) => ({
          id: e.id,
          name: e.name,
          series: e.series,
          about: clip(e.summary || e.description || '', 60),
          fit: e.fit || '',
          custom: e.custom ? '用户自建' : undefined,
        })),
      })
    },
  },
  {
    name: 'read_mgstyle',
    kind: 'read',
    label: '读一套动效做法',
    desc:
      '把一条动效风格的施工说明原文读进来（中文：画面怎么动、关键帧怎么排、用什么缓动、多少秒、避什么坑），照着写代码。' +
      '**同样只在「用代码做视频」这条路上用**。名字不确定先 list_mgstyles。',
    params: { id: '动效风格 id，例如 A1 / M07' },
    run: async (ctx, a) => {
      const id = String(a?.id ?? a?.name ?? '').trim()
      if (!id) return bad('要给 id，例如 read_mgstyle({id:"A1"})')
      const e = getMgStyle(id)
      if (!e) return bad('没有「' + id + '」这条动效风格。先 list_mgstyles 看有哪些。')
      const text = String(e.docText || '').trim()
      if (!text) {
        return bad('「' + id + ' ' + e.name + '」只有索引，没有施工说明正文。换一条，或让用户在风格管理里补上。')
      }
      return ok('动效风格 · ' + e.id + ' ' + e.name, {
        series: e.series,
        fit: e.fit || '',
        tags: e.tags || [],
        text: clip(text, 4000),
        hint: '照它给的节奏和缓动写代码；这是代码动画，不是出图 prompt。',
      })
    },
  },
  {
    name: 'project_info',
    kind: 'read',
    label: '看项目总览',
    desc: '看一眼这个项目的整体情况：多少章、多少角色、多少镜头、每个阶段做到哪了。小说项目还返回本书详情（简介、题材等）。**每次开工第一条**，别猜。',
    params: {},
    run: async (ctx) => {
      const p = await readProject(ctx.projectId)
      const shots = p.shots ?? []
      const withImg = shots.filter((s) => shotHas(s, 'image')).length
      const withVid = shots.filter((s) => shotHas(s, 'video')).length
      const withAud = shots.filter((s) => shotHas(s, 'audio')).length
      return ok(
        `《${p.title}》｜${(p.chapters ?? []).length} 章｜${(p.characters ?? []).length} 个角色｜${shots.length} 个镜头` +
          `（有图 ${withImg}、有视频 ${withVid}、有配音 ${withAud}）｜风格 ${p.style}｜画幅 ${p.aspectRatio}｜阶段 ${p.stage}`,
        {
          project: {
            id: p.id, title: p.title, chapters: (p.chapters ?? []).length,
            characters: (p.characters ?? []).length, shots: shots.length,
            style: p.style, aspectRatio: p.aspectRatio, stage: p.stage,
            images: withImg, videos: withVid, audios: withAud,
            ...(ctx?.mode === 'novel' ? { detail: novelDoc.readDoc(ctx.projectId).detail } : {}),
          },
          ...(Array.isArray(p.agent?.formatErrors) && p.agent.formatErrors.length
            ? { formatErrors: p.agent.formatErrors.slice(-5) }
            : {}),
        },
      )
    },
  },
  {
    name: 'list_chapters',
    kind: 'read',
    label: '列章节',
    desc:
      '列出所有章节：实际位置、稳定 id、名字、前后章节、正文字数和镜数。' + CHAPTER_ORDER_NOTE +
      '（小说模式里正文存在 章节/*.md，进度用 list_manuscript 看更准。）',
    params: { limit: '最多列几章，默认 30（章节多的时候用 offset 翻页）', offset: '从第几章开始，默认 0' },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const all = p.chapters ?? []
      const off = Math.max(0, Math.floor(Number(a.offset) || 0))
      const lim = Math.max(1, Math.floor(Number(a.limit) || 30))
      const novel = ctx?.mode === 'novel'
      const disk = novel ? manuscript.refreshChapterChars(ctx.projectId, p).info : null
      const rows = []
      for (const c of all.slice(off, off + lim)) {
        // 小说模式的正文在 正文.md，不在卡上 —— 卡上的 source 可能为空，
        // 直接拿它判断会告诉模型「没正文」，然后它就会去写一遍覆盖掉作者的稿子。
        const info = disk?.get(String(c.id))
        const hasSource = Boolean(String(c.source || '').trim())
        const onDisk = novel ? Boolean(info?.exists || hasSource) : hasSource
        const chars = novel ? (Number(info?.chars) || 0) : (c.chars || String(c.source || '').length)
        rows.push(
          `第 ${chapterPosition(all, c.id).position} 位｜${c.id}｜${c.name}｜前章 ${chapterPosition(all, c.id).previousId || '无'}｜后章 ${chapterPosition(all, c.id).nextId || '无'}｜${chars} 字｜${(c.shotIds ?? []).length} 镜｜${onDisk ? '有正文' : '**没正文**'}`,
        )
      }
      return ok(`共 ${all.length} 章，这是第 ${off + 1}-${Math.min(off + lim, all.length)} 章`, {
        chapters: rows, chapterOrder: all.slice(off, off + lim).map((c) => chapterPosition(all, c.id)),
        orderNote: CHAPTER_ORDER_NOTE, total: all.length, nextOffset: off + lim < all.length ? off + lim : null,
      })
    },
  },
  {
    name: 'read_chapter',
    kind: 'read',
    label: '读一章正文',
    desc:
      '读一章的正文全文。拆角色、拆分镜、写台词都要先读它。正文很长时会截断并告诉你总字数。' +
      '（小说模式里读的是磁盘手稿，等价于 read_manuscript，可用 offset/limit 分页读全。）',
    params: {
      chapter: '章节 id（如 C01）或名字；不传 = 第一章',
      offset: '小说正文起始字符偏移，默认 0；继续读取时使用上次返回的 nextOffset',
      limit: '小说正文每次最多返回多少字符，默认 9000，上限 9000',
    },
    run: async (ctx, a) => {
      // 章可以不传（默认第一章），也可以叫 chapterId / ch / chapterName。
      const ref = a.chapter ?? a.chapterId ?? a.ch ?? a.chapterName ?? a.id
      // 小说统一走磁盘手稿与分页，避免另一个入口只读到长章的前半段。
      if (ctx?.mode === 'novel') {
        return NOVEL_TOOLS.find((tool) => tool.name === 'read_manuscript').run(ctx, { ...a, chapter: ref })
      }
      const p = await readProject(ctx.projectId)
      const { ch, error: chapterError } = pickChapterResult(p, ref)
      if (!ch) return bad(`${chapterError}。传章名或章 id，不传就写第一章。`)
      const src = String(ch.source || '').trim()
      if (!src) return bad(`「${ch.name}」还没有正文`)
      return ok(`读完了「${ch.name}」，正文 ${src.length} 字`, {
        chapter: { id: ch.id, name: ch.name, chars: src.length, shots: (ch.shotIds ?? []).length },
        text: src.length > 8000 ? `${src.slice(0, 8000)}\n\n（后面还有 ${src.length - 8000} 字，太长没全给。需要继续读请说要哪一段。）` : src,
      })
    },
  },
  {
    name: 'list_characters',
    kind: 'read',
    label: '列角色',
    desc: '列出角色卡：id、名字、形态、有没有外貌描述、有没有图、有没有音色。拆完角色、出图前先看这张表。',
    params: { withDetail: 'true = 连外貌描述的开头一起给（默认只给状态）' },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const rows = (p.characters ?? []).map((c) => {
        const hasFace = Boolean(String(c.faceEn || c.face || '').trim())
        const hasImg = Boolean(c.image?.versions?.length)
        const hasVoice = Boolean(String(c.voiceProfile?.voice || c.voiceProfile?.desc || c.voiceSample?.file || '').trim())
        const base = `${c.id}｜${c.name}${c.formLabel || c.form ? `（${c.formLabel || c.form}）` : ''}｜${c.role || '—'}｜外貌描述 ${hasFace ? '有' : '**无**'}｜图 ${hasImg ? '有' : '**无**'}｜音色 ${hasVoice ? '有' : '**无**'}`
        if (!a.withDetail) return base
        return `${base}\n    脸：${clip(c.faceEn || c.face, 120)}\n    体型：${clip(c.look || c.lookEn, 90)}`
      })
      return ok(`共 ${(p.characters ?? []).length} 个角色`, { characters: rows })
    },
  },
  {
    name: 'read_character',
    kind: 'read',
    label: '读一个角色',
    desc: '读一个角色的全部设定：外貌（中文/英文）、体型、服装、音色、展示图描述、形态，以及**关系网**里跟这个角色有关的关系（他对别人的 + 别人对他的：称呼、面对对方时的习惯、亲密与信任、渊源、信息差、雷区、定格章节）。改描述前先读；写两人互动前也读。',
    params: {
      character: '角色名或 id',
      includeWeak: 'true = 连同「一般 / 疏远 / 空」等弱关系一起读（默认只读核心关系：熟悉 / 亲近 / 亲密 / 生死之交 / 敌对）',
    },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const c = findChar(p, a.character ?? a.name) || relationGraph.matchRelationCharacter(p, a.character ?? a.name)
      if (!c) return bad(`没有这个角色：${a.character ?? a.name}`)
      // 2026-12-25：读角色自动带上他的关系网（双向，方向标清）——关系不会随文本变长而糊掉。
      // 2026-12-26 晚：默认只带核心关系（熟悉及以上/敌对），一般/疏远弱关系默认不读；includeWeak:true 才带。
      const includeWeak = a.includeWeak === true || String(a.includeWeak ?? '').toLowerCase() === 'true'
      const net = relationGraph.networkForCharacter(ctx.projectId, c, { includeWeak })
      return ok(`读到「${c.name}」${net.count ? `（${includeWeak ? '' : '核心'}关系网 ${net.count} 条${net.weakHidden ? `，另有 ${net.weakHidden} 条弱关系默认收起` : ''}）` : ''}`, {
        character: {
          id: c.id, name: c.name, form: c.formLabel || c.form || '', role: c.role || '',
          aliases: c.aliases ?? [], gender: c.gender || '', tags: c.tags ?? [],
          face: clip(c.face, 400), faceEn: clip(c.faceEn, 400),
          frame: clip(c.frame, 400), frameEn: clip(c.frameEn, 400),
          look: clip(c.look, 300), lookEn: clip(c.lookEn, 300),
          identity: clip(c.identity, 300), identityEn: clip(c.identityEn, 300),
          formDelta: clip(c.formDelta, 300), formDeltaEn: clip(c.formDeltaEn, 300),
          outfit: clip(c.outfit, 200), appearance: clip(c.appearance, 200),
          props: clip(c.props, 200),
          personality: clip(c.personality, 200), speakingStyle: clip(c.speakingStyle, 200),
          background: clip(c.background, 400), bio: clip(c.bio, 400), quotes: clip(c.quotes, 400),
          goal: clip(c.goal, 200), fear: clip(c.fear, 200), want: clip(c.want, 300), arc: clip(c.arc, 300),
          relations: c.relations ?? [], keyScenes: c.keyScenes ?? [],
          keepFace: c.keepFace !== false,
          voiceProfile: c.voiceProfile ?? null,
          showcaseZh: clip(c.showcaseZh, 300), showcaseEn: clip(c.showcaseEn, 300),
          forms: (p.characters ?? []).filter((x) => x.identityFrom === c.id || x.id === c.identityFrom).map((x) => x.id),
          hasImage: Boolean(c.image?.versions?.length),
        },
        relationCount: net.count,
        relationWeakHidden: net.weakHidden || 0,
        relationTotal: net.totalCount ?? net.count,
        relationNetwork: net.text,
      })
    },
  },
  {
    name: 'list_shots',
    kind: 'read',
    label: '列一章分镜',
    desc: '列出某一章的分镜表（镜号、时长、景别、有没有图/视频/配音、台词开头）。要看某几镜的细节用 read_shot。**镜头多的章（一百镜以上）一定要用 range 圈一小段**，不然一次全灌进来会看花。',
    params: {
      chapter: '章节 id 或名字；不传 = 第一章',
      range: '镜号区间，例如 "C01-S24" 到 "C01-S30"；给了就只看这一段',
      from: '区间起点镜号',
      to: '区间终点镜号',
      limit: '最多列几镜，默认 40',
      offset: '从第几镜开始',
    },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const { ch, error: chapterError } = pickChapterResult(p, a.chapter)
      if (!ch) return bad(chapterError)
      const ids = (ch.shotIds ?? []).length
        ? ch.shotIds
        : (p.shots ?? []).filter((s) => s.chapterId === ch.id).map((s) => s.id)
      const all = ids
        .map((id) => (p.shots ?? []).find((s) => s.id === id))
        .filter(Boolean)
        .filter((s) => inRange(s.id, a.from, a.to))
      const off = Number(a.offset) || 0
      const lim = Number(a.limit) || 40
      const page = all.slice(off, off + lim)
      return ok(`「${ch.name}」共 ${all.length} 镜，这里是第 ${off + 1}-${Math.min(off + lim, all.length)} 镜`, {
        shots: page.map(shotLine),
        total: all.length,
        nextOffset: off + lim < all.length ? off + lim : null,
      })
    },
  },
  {
    name: 'read_shot',
    kind: 'read',
    label: '读一个镜头的全部字段',
    desc: '一镜的完整信息：画面中文/英文描述、视频提示词、台词、有谁、场景、时长、有哪些版本。改这一镜之前先读它。',
    params: { shotId: '镜号，例如 C01-S24e' },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const s = (p.shots ?? []).find((x) => x.id === a.shotId)
      if (!s) return bad(`没有这一镜：${a.shotId}`)
      return ok(`读到 ${s.id}`, {
        shot: {
          id: s.id, name: s.name || '', duration: s.duration, shotSize: s.shotSize || '',
          cameraMove: s.cameraMove || '', sceneKey: field(s, 'sceneKey') || '',
          refCharacters: s.refCharacters ?? [],
          visualZh: clip(s.visualZh, 600), visualEn: clip(s.visualEn, 800),
          videoPromptZh: clip(s.videoPromptZh, 600), sfx: clip(s.sfx, 120), transition: clip(s.transition, 80),
          lines: s.lines ?? [],
          versions: {
            image: s.image?.versions?.length ?? 0, video: s.video?.versions?.length ?? 0, audio: s.audio?.versions?.length ?? 0,
          },
        },
      })
    },
  },
  {
    name: 'audit_chapter',
    kind: 'read',
    label: '体检一章分镜',
    desc: '把这一章的分镜过一遍体检：描述太薄、缺字段、台词撞车、连续性锚不齐这类硬伤，加上四条漫剧专有的规则（画风会不会分裂、衣服有没有穿错场景、物件特写比例、参考图年龄对不对）。**改完一批就要跑一次**。',
    params: { chapter: '章节 id 或名字；不传 = 第一章' },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const { ch, error: chapterError } = pickChapterResult(p, a.chapter)
      if (!ch) return bad(chapterError)
      const shots = (ch.shotIds ?? []).map((id) => (p.shots ?? []).find((s) => s.id === id)).filter(Boolean)
      const rep = auditShots(shots)
      const extra = flowRules(shots, p)
      const row = (r) => `${r.shot}｜${r.code}｜${r.detail}`
      // 硬伤一条不落地全给它（它就是拿这个干活）；偏软只给前 20 条，免得把上下文挤满。
      const rows = [...rep.hard, ...rep.soft.slice(0, 20)].map(row)
      return ok(
        `「${ch.name}」${shots.length} 镜体检完：${rep.hard.length} 条硬伤、${rep.soft.length} 条偏软、${extra.length} 条漫剧规则提醒`,
        {
          problems: rows,
          more: rep.soft.length > 20 ? `（偏软问题另有 ${rep.soft.length - 20} 条没列）` : '',
          rules: extra.slice(0, 14),
        },
      )
    },
  },
]

/**
 * 四条漫剧专有规则 —— 这几条是从这次第一章翻车里总结出来的，不是通用校验。
 * 它们检查的是"这一镜出图会不会出岔"，跟描述写得好不好是两回事。
 */
function flowRules(shots, p) {
  const out = []
  const chars = p.characters ?? []
  // 默认形态不是本人该有的年龄的角色：吃参考图会把错年龄带进画面
  const ageTrap = { 老张: '默认形态是 22 岁青年，这一镜演的是五十多岁的张叔' }
  const costume = /(zip-up hoodie|crew-neck t-shirt|jeans|canvas sneakers)/i
  const bathScene = /bathroom|浴室|卧|bedroom/i

  for (const s of shots) {
    const sd = scriptData(s)
    const scene = String(field(s, 'sceneKey') || '')
    const zh = `${s.visualZh || ''}`
    const en = String(s.visualEn || '')
    const refs = s.refCharacters ?? []

    // ① 有人物但没吃参考图的镜：画风跟项目风格跑，会和吃了参考图的镜分裂
    if (!refs.length && /boy|girl|man|woman|他|她|沈月|老张|刘爱萍/.test(en + zh) && !/no people|nobody/i.test(en)) {
      out.push(`${s.id}：像是有人物却没挂参考图 —— 这镜的画风会跟吃了参考图的镜不一样，要么挂上 refCharacters，要么明确写成纯物件镜。`)
    }
    // ② 浴室/卧室里还穿着外出那套衣服
    if (bathScene.test(scene) || /洗澡|淋浴|shower|浴室/.test(zh + en)) {
      if (costume.test(en)) out.push(`${s.id}：浴室戏里还穿着外套/T恤/牛仔裤（服装串没按场景换掉），出图会是"穿着外套洗澡"。`)
    }
    // ③ 物件特写没约束比例，容易画得比实际大得多
    if (!refs.length && /特写|close-up/i.test(`${s.shotSize || ''}${zh}`) && !/真实大小|actual size|比例/.test(zh + en)) {
      out.push(`${s.id}：物件特写没写比例约束，出图容易画得比实物大很多（上一章手表画得比车还大）。`)
    }
    // ④ 挂了年龄不对的参考图
    for (const r of refs) {
      if (ageTrap[r]) out.push(`${s.id}：挂了「${r}」的参考图，但${ageTrap[r]} —— 吃参考图会画成错年龄。这镜要么清掉 refCharacters、靠文字写年龄，要么先给这个角色建一个对年龄的形态卡。`)
    }
    void chars
  }
  return out
}

// =================================================================== 文本写入
const WRITE_TOOLS = [
  {
    name: 'plan_shots',
    kind: 'text',
    label: '拆分镜（这一章）',
    desc: '按这一章的正文拆镜头。这一步产出镜号、时长、景别、画面描述、台词 —— **拆多细直接决定成片像不像漫剧**：按场景粗切（一章四十来镜）剪出来像 PPT，按"一句台词 / 一个动作 / 一次信息转折"切（两千多字落在一百镜上下）才有戏。extra 可以写补充要求。',
    params: {
      chapter: '章节 id 或名字；不传 = 第一章',
      extra: '可选，补充要求，例如「对白一律正反打，不要合并成一镜」',
    },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const { ch, error: chapterError } = pickChapterResult(p, a.chapter)
      if (!ch) return bad(chapterError)
      const before = (ch.shotIds ?? []).length
      const r = await generateShots(ctx.projectId, {
        chapterId: ch.id,
        extra: a.extra || '',
        onProgress: (e) => ctx?.onProgress?.(e),
      })
      const p2 = await readProject(ctx.projectId)
      const after = ((p2.chapters ?? []).find((c) => c.id === ch.id)?.shotIds ?? []).length
      return ok(`「${ch.name}」分镜拆完：${before} → ${after} 镜`, { added: after - before, total: after, result: r })
    },
  },
  {
    name: 'write_shot',
    kind: 'text',
    label: '改一个镜头的字段',
    desc: '改单镜的字段。常用：visualZh（中文画面描述）、visualEn（英文出图提示词，**改画面就是改它**）、videoPromptZh（视频提示词）、duration、shotSize、name、lines。写完记得重出图才看得到效果。',
    params: {
      shotId: '镜号',
      patch: '要改的字段对象，例如 {"visualZh":"...","visualEn":"...","duration":4}',
    },
    run: async (ctx, a) => {
      const shotId = a.shotId
      const patch = a.patch && typeof a.patch === 'object' ? { ...a.patch } : null
      if (!shotId || !patch) return bad('要给 shotId 和 patch')
      const en = patch.visualEn
      delete patch.visualEn
      if (Object.keys(patch).length) await patchShotScript(ctx.projectId, shotId, patch)
      if (en !== undefined) await writeVisualEn(ctx.projectId, shotId, String(en))
      return ok(`已改 ${shotId}：${Object.keys(a.patch).join('、')}`)
    },
  },
  {
    name: 'write_shot_lines',
    kind: 'text',
    label: '改一个镜头的台词',
    desc: '整段替换这一镜的台词。条目形如 {"who":"沈月","text":"...","emotion":"平静"}。who 必须是角色卡里的名字 —— 配音按 who 分音色，写错名字会念成别人的声音。没有台词的镜头给空数组。',
    params: {
      shotId: '镜号',
      lines: '台词数组',
    },
    run: async (ctx, a) => {
      if (!a.shotId || !Array.isArray(a.lines)) return bad('要给 shotId 和 lines 数组')
      await patchShotLines(ctx.projectId, a.shotId, a.lines)
      return ok(`已改 ${a.shotId} 的台词，共 ${a.lines.length} 条`)
    },
  },
  {
    name: 'set_shot_ref',
    kind: 'text',
    label: '设定这一镜画面里有谁',
    desc: '**这条比提示词管用得多**：画面里有几个人、是谁，由这一格决定，提示词里写 solo 也压不住。两个参数是两件事，别混：characters = 这一镜画面里有谁；refs = 这一镜**吃谁的参考图**（不给就默认跟 characters 一样）。**年龄不对时，characters 照写人名、refs 给空数组**：比如五十多岁的张叔，画面里明明有人，但不吃他 22 岁那张脸（改在 visualEn 里用文字写年龄）。只有真的要一个纯空镜（画面里没有任何人）时，才两组都给空数组。',
    params: {
      shotId: '镜号',
      characters: '画面里有谁，角色名数组，例如 ["沈月","老张"]；空数组 = 画面里没有人',
      refs: '吃谁的参考图，角色名数组；省略 = 跟 characters 一样；给 [] = 画面里有人但不吃任何参考图',
    },
    run: async (ctx, a) => {
      const names = (a.characters ?? []).map(String).filter(Boolean)
      const refs = a.refs === undefined ? names : (a.refs ?? []).map(String).filter(Boolean)
      const p = await readProject(ctx.projectId)
      const s = (p.shots ?? []).find((x) => x.id === a.shotId)
      if (!s) return bad(`没有这一镜：${a.shotId}`)
      const known = new Set((p.characters ?? []).map((c) => c.name))
      const unknown = [...names, ...refs].filter((n) => !known.has(n))
      if (unknown.length) return bad(`这几个名字不在角色表里：${[...new Set(unknown)].join('、')}（先建卡或改名字）`)
      s.people = names // 画面里有谁 —— peopleLock 看这个
      s.refCharacters = refs // 吃谁的参考图 —— 出图看这个
      const v = s.script?.versions?.[(s.script.current ?? 1) - 1]
      if (v?.data) {
        v.data.people = names
        v.data.refCharacters = refs
      }
      await writeProject(p)
      return ok(
        `${a.shotId}：画面里 ${names.length ? names.join('、') : '没有人（空镜）'}；吃参考图 ${refs.length ? refs.join('、') : '（不吃，长相全靠 visualEn 的文字描述）'}`,
      )
    },
  },
  {
    name: 'regen_shot_script',
    kind: 'text',
    label: '重写一镜的描述',
    desc: '按原文重写这一镜的画面描述（不是手改，是让模型照原文重出一遍）。note 写"哪里不对、要往哪儿改"，例如「不要画成正面站姿，要背影」。',
    params: { shotId: '镜号', note: '可选，补充要求' },
    run: async (ctx, a) => {
      const r = await regenerateShotScript(ctx.projectId, a.shotId, a.note || '', {
        onProgress: (e) => ctx?.onProgress?.(e),
      })
      return ok(`已重写 ${a.shotId} 的描述`, { result: r })
    },
  },
  {
    name: 'regen_shot_lines',
    kind: 'text',
    label: '重写一镜的台词',
    desc: '按原文重写这一镜的台词（照抄原文，不许改写）。',
    params: { shotId: '镜号', note: '可选，补充要求' },
    run: async (ctx, a) => {
      const r = await regenerateShotLines(ctx.projectId, a.shotId, a.note || '', {
        onProgress: (e) => ctx?.onProgress?.(e),
      })
      return ok(`已重写 ${a.shotId} 的台词`, { result: r })
    },
  },
  {
    name: 'write_character',
    kind: 'text',
    label: '改角色卡字段',
    desc:
      '直接改角色卡的某个字段。常用：faceEn（脸）、lookEn（体型）、formDeltaEn（这张形态的服装/年纪增量）、voiceProfile、showcaseZh、personality、speakingStyle、appearance、outfit、props、background、bio、quotes、goal、fear、arc、want、aliases、tags、relations、keyScenes、keepFace。**出图真正吃的是英文那几个字段**，中文只给人看。不认识的键会明确列出来，不会假装已改。',
    params: {
      character: '角色名或 id',
      patch: '要改的字段对象',
    },
    run: async (ctx, a) => {
      const p0 = await readProject(ctx.projectId)
      const c = findChar(p0, a.character ?? a.name)
      if (!c) return bad(`没有这个角色：${a.character ?? a.name}`)
      if (!a.patch || typeof a.patch !== 'object' || Array.isArray(a.patch)) return bad('要给 patch 对象')
      const allowed = new Set(CHARACTER_EDITABLE_FIELDS)
      const allKeys = Object.keys(a.patch)
      const knownKeys = allKeys.filter((k) => allowed.has(k))
      const ignoredKeys = allKeys.filter((k) => !allowed.has(k))
      if (!knownKeys.length) {
        return bad(
          `一个能改的字段都没给。可用：${CHARACTER_EDITABLE_FIELDS.join('、')}` +
            (ignoredKeys.length ? `（不认识的键：${ignoredKeys.join('、')}）` : ''),
          { ignored: ignoredKeys },
        )
      }
      const patch = Object.fromEntries(knownKeys.map((k) => [k, a.patch[k]]))
      const ignoredHint = ignoredKeys.length ? `（这几个键不认识，已忽略：${ignoredKeys.join('、')}）` : ''
      // 候选模式：只把要改的东西交给界面，不写盘。等作者点「采用」再真改。
      if (ctx?.candidateMode) {
        const kv = Object.entries(patch).map(([k, v]) => `${k}：${typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v)}`).join('\n')
        return ok(`候选：改「${c.name}」的 ${knownKeys.join('、')}（还没落库）${ignoredHint}`, {
          candidate: {
            kind: 'character',
            characterId: c.id,
            characterName: c.name,
            patch,
            text: kv,
          },
          ...(ignoredKeys.length ? { ignored: ignoredKeys } : {}),
        })
      }
      await patchCharacter(ctx.projectId, c.id, patch)
      // 角色镜像 角色/<名>/角色卡.md 同步跟着写（改名会搬目录、清旧目录）
      if ((ctx?.mode || p0.mode) === 'novel') {
        try {
          const p1 = await readProject(ctx.projectId)
          writeCharacters(ctx.projectId, p1.characters ?? [])
        } catch (e) {
          console.error('[write_character] 同步角色镜像失败', e?.message || e)
        }
      }
      return ok(`已改「${c.name}」：${knownKeys.join('、')}${ignoredHint}`, ignoredKeys.length ? { ignored: ignoredKeys } : {})
    },
  },
  {
    name: 'patch_chapter',
    kind: 'text',
    label: '改章节字段',
    desc: '改章节卡上的字段（name 章名 / source 正文 / summary 概要 / duration 建议时长 / volume 卷号）。小说模式改章名或卷号会连章节文件夹一起搬，正文不会丢。改正文要小心：分镜是按正文拆的，正文变了分镜就对不上了。',
    params: { chapter: '章节 id 或完整章名', patch: '要改的字段对象（可用：name / source / summary / duration / volume）' },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const { ch, error: chapterError } = pickChapterResult(p, a.chapter)
      if (!ch) return bad(chapterError)
      if (!a.patch || typeof a.patch !== 'object' || Array.isArray(a.patch)) return bad('要给 patch 对象')
      const allowed = new Set(['name', 'source', 'summary', 'duration', 'volume'])
      const allKeys = Object.keys(a.patch)
      const knownKeys = allKeys.filter((k) => allowed.has(k))
      const ignoredKeys = allKeys.filter((k) => !allowed.has(k))
      if (!knownKeys.length) {
        return bad(`一个能改的字段都没给。可用：name、source、summary、duration、volume${ignoredKeys.length ? `（不认识的键：${ignoredKeys.join('、')}）` : ''}`, { ignored: ignoredKeys })
      }
      const patch = Object.fromEntries(knownKeys.map((k) => [k, a.patch[k]]))
      const ignoredHint = ignoredKeys.length ? `（这几个键不认识，已忽略：${ignoredKeys.join('、')}）` : ''
      if (ctx?.candidateMode) {
        const kv = Object.entries(patch).map(([k, v]) => `${k}：${String(v)}`).join('\n')
        return ok(`候选：改「${ch.name}」的 ${knownKeys.join('、')}（还没落库）${ignoredHint}`, {
          candidate: {
            kind: 'chapter',
            chapterId: ch.id,
            chapterName: ch.name,
            patch,
            text: kv,
          },
          ...(ignoredKeys.length ? { ignored: ignoredKeys } : {}),
        })
      }
      try {
        const updated = await patchChapter(ctx.projectId, ch.id, patch)
        return ok(`已改「${updated.name || ch.name}」：${knownKeys.join('、')}${ignoredHint}`, ignoredKeys.length ? { ignored: ignoredKeys } : {})
      } catch (e) {
        return bad(`改不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'delete_shots',
    kind: 'text',
    label: '删镜头',
    desc: '删掉一个或多个镜头（连带它们的图和视频）。**这条会掉东西**，删之前一定先跟用户确认镜号 —— 真要重拆，通常先用 plan_shots 重拆再看，不要手工删。',
    params: { shotIds: '镜号数组' },
    run: async (ctx, a) => {
      const ids = (a.shotIds ?? []).map(String).filter(Boolean)
      if (!ids.length) return bad('没给镜号')
      const r = await deleteShots(ctx.projectId, ids)
      return ok(`已删 ${ids.length} 个镜头：${ids.join('、')}`, { result: r })
    },
  },
  {
    name: 'use_version',
    kind: 'text',
    label: '回退到某一版',
    desc: '把某个镜头的图/视频/配音切回之前的某一版（改坏了要退回时用）。先 read_shot 看有几版。',
    params: { shotId: '镜号', type: 'image / video / audio', version: '第几版（从 1 数）' },
    run: async (ctx, a) => {
      const r = await selectCardVersion(ctx.projectId, a.shotId, a.type, Number(a.version))
      return ok(`${a.shotId} 的 ${a.type} 已切到第 ${a.version} 版`, { result: r })
    },
  },
  /* ------------------------------------------------------------------
   * 剪映草稿 / 成片 —— 「项目里的东西都要能改」缺的是这块（用户 m37418）。
   * 都是**掉了就回不来**的动作，所以：先给看清单的工具，删之前跟人确认。
   * 删章工具统一在 OPS_TOOLS 里（带 confirm + 清章节文件夹/孤儿引用），这里不再重复定义。
   * ------------------------------------------------------------------ */
  {
    name: 'list_drafts',
    kind: 'read',
    label: '看剪映草稿',
    desc: '列出这个项目导出过哪些剪映草稿（名字、章节、时长、镜数、文件夹）。要删哪份，先在这里拿 dir。',
    params: {},
    run: async (ctx) => {
      const p = await readProject(ctx.projectId)
      const list = p.jianyingDrafts || []
      if (!list.length) return ok('还没导出过剪映草稿')
      return ok(
        `剪映草稿 ${list.length} 份：\n` +
          list
            .map((d) => `${d.name || '（没名字）'} · ${d.chapterId || ''} · ${Number(d.seconds || 0).toFixed(1)}s · ${d.shots || 0} 镜\n  ${d.dir || ''}`)
            .join('\n'),
        { drafts: list },
      )
    },
  },
  {
    name: 'delete_draft',
    kind: 'text',
    label: '删剪映草稿',
    desc: '删掉一份剪映草稿（草稿文件夹整个删掉，磁盘上就没了）。**删之前先跟用户确认是哪一份**。原视频、分镜、配音都不动。',
    params: { dir: '草稿文件夹完整路径（list_drafts 给的 dir）' },
    run: async (ctx, a) => {
      const dir = String(a.dir || '').trim()
      if (!dir) return bad('要给 dir（先 list_drafts 拿）')
      try {
        const r = await removeDraftWithRecord(ctx.projectId, dir)
        return ok(`草稿删了（还剩 ${r?.left ?? '?'} 份）`, r)
      } catch (e) {
        return bad(`删不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'delete_film',
    kind: 'text',
    label: '删成片记录',
    desc: '删掉一条成片记录（连带磁盘上的 mp4）。可以按 file 精确删，也可以按 index（0 开始，见 project_info）。删之前跟人确认。',
    params: { file: '成片的 file 字段（优先用这个）', index: '或者给第几条（0 开始）' },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const list = p.films || []
      let idx = Number.isInteger(Number(a.index)) && a.index !== undefined ? Number(a.index) : -1
      const file = String(a.file || '').trim()
      if (file) idx = list.findIndex((f) => String(f.file || '') === file)
      if (idx < 0) return bad(file ? `没有这条成片：${file}` : '要给 file 或 index')
      try {
        const r = await deleteFilmRecord(ctx.projectId, idx)
        return ok(`成片删了（还剩 ${r.left} 条）`, r)
      } catch (e) {
        return bad(`删不了：${e?.message || e}`)
      }
    },
  },
]

// =================================================================== 小说模式（只有 novel 模式看得见）
/**
 * 这批是「写小说」的手脚，短剧模式一张都看不到（见 toolsForMode）。
 *
 * 正文存在 <project>/章节/C01.md，不进 project.json —— 理由在 core/manuscript.js 顶部。
 * 所以这里的工具是「读写文件 + 同步章节卡上的字数」，跟短剧那批「改卡里的字段」不是一回事。
 */
const NOVEL_TOOLS = [
  {
    name: 'list_prompt_templates',
    kind: 'read',
    label: '看提示词模板清单',
    desc:
      '列出小说模式那 21 份可编辑提示词模板：键名、名字、分类、现在生效哪一层（内置/我的全局/这本书）。' +
      '用户说「改一下摘要模板」「看看审稿模板」时，先用这个确认准确键名，别猜。',
    params: { lang: 'zh-CN 或 en-US，缺省 zh-CN' },
    run: async (ctx, a) => {
      withPromptRootsForAgent(ctx.projectId)
      const lang = promptLangOf(a)
      const list = promptLoader.listEditableTemplates(lang)
      return ok(`共 ${list.length} 份可编辑模板（${lang}）`, {
        lang,
        templates: list.map((t) => ({
          key: t.key,
          name: t.name,
          desc: t.desc,
          category: t.category,
          source: t.source,
          modifiedUser: t.modifiedUser,
          modifiedProject: t.modifiedProject,
          ...(t.error ? { error: t.error } : {}),
        })),
        hint: '用 read_prompt_template({key:"..."}) 看某一份的具体内容',
      })
    },
  },
  {
    name: 'read_prompt_template',
    kind: 'read',
    label: '读一份提示词模板',
    desc:
      '读一份提示词模板的三段可改内容：创作角色定位、正文模板、补充创作指导。' +
      '输出合同由软件锁死，这里看不到也改不了；读到的就是设置页那个模板当前生效的内容。',
    params: {
      key: '模板键名，例如 promptNovelSummary；先用 list_prompt_templates 查',
      lang: 'zh-CN 或 en-US，缺省 zh-CN',
    },
    run: async (ctx, a) => {
      withPromptRootsForAgent(ctx.projectId)
      const lang = promptLangOf(a)
      const key = String(a?.key || '').trim()
      const r = promptLoader.resolveTemplate(key, lang)
      if (!r?.template) return bad(`没有这份模板：${key || '(空)'}。先用 list_prompt_templates 查准确键名`)
      const t = r.template
      return ok(`模板「${t.name}」当前生效：${r.source}`, {
        key,
        lang,
        name: t.name,
        desc: t.desc,
        category: t.category,
        source: r.source,
        systemRole: t.systemRole,
        content: t.content,
        taskGuidance: t.taskGuidance,
        variables: t.variables,
        requiredContextVariables: t.requiredContextVariables,
        systemSuffixLocked: true,
        ...(r.error ? { error: r.error } : {}),
      })
    },
  },
  {
    name: 'write_prompt_template',
    kind: 'text',
    label: '改一份提示词模板',
    desc:
      '改小说模式提示词模板的三段内容：systemRole（创作角色定位）、content（正文模板）、taskGuidance（补充创作指导）。' +
      '只传要改的字段，没传的保留原样。scope=user 是「我的全局」，scope=project 是「这本书」。' +
      '输出合同 systemSuffix 软件锁死，传了也会被拒绝；这条改动跟设置页保存的是同一份文件。',
    params: {
      key: '模板键名，先用 list_prompt_templates 查',
      lang: 'zh-CN 或 en-US，缺省 zh-CN',
      scope: 'user（我的全局）或 project（这本书），缺省 user',
      systemRole: '要改的创作角色定位；不传就保留',
      content: '要改的正文模板（也接受 text 别名）；不传就保留',
      taskGuidance: '要改的补充创作指导；不传就保留',
    },
    run: async (ctx, a) => {
      withPromptRootsForAgent(ctx.projectId)
      const lang = promptLangOf(a)
      const scope = promptScopeOf(a)
      const key = String(a?.key || '').trim()
      // 输出合同是 Pagekin 口径的锁：Agent 也不能从这里绕过去。
      if (a?.systemSuffix !== undefined || a?.outputContract !== undefined) {
        return bad('输出合同（systemSuffix）由软件锁定，不能通过工具改；只能改角色定位、正文模板、补充创作指导。')
      }
      const cur = promptLoader.resolveTemplate(key, lang)
      if (!cur?.template) return bad(`没有这份模板：${key || '(空)'}。先用 list_prompt_templates 查准确键名`)
      const has = (f) => Object.prototype.hasOwnProperty.call(a || {}, f) && typeof a[f] === 'string'
      if (!has('systemRole') && !has('content') && !has('text') && !has('taskGuidance')) {
        return bad('至少给一项要改的内容：systemRole / content / taskGuidance')
      }
      const body = {
        systemRole: has('systemRole') ? a.systemRole : cur.template.systemRole,
        content: has('content') ? a.content : has('text') ? a.text : cur.template.content,
        taskGuidance: has('taskGuidance') ? a.taskGuidance : cur.template.taskGuidance,
      }
      const r = promptLoader.writeTemplateText(key, lang, scope, body)
      if (!r?.ok) return bad(`写模板失败：${r?.error || '未知原因'}`)
      return ok(`已把「${cur.template.name}」写进${scope === 'project' ? '这本书' : '我的全局'}（${lang}）`, {
        key,
        lang,
        scope,
        source: cur.source,
        path: r.path,
        hint: '设置 → 提示词模板 里能看到同一份改动；恢复可用 reset_prompt_template',
      })
    },
  },
  {
    name: 'reset_prompt_template',
    kind: 'text',
    label: '恢复一份模板默认',
    desc:
      '删掉某一层对模板的覆盖，让它回到下层内容。先删「这本书」，再删「我的全局」，才是彻底恢复内置。' +
      '跟设置页的「恢复默认」是同一个动作。',
    params: {
      key: '模板键名，先用 list_prompt_templates 查',
      lang: 'zh-CN 或 en-US，缺省 zh-CN',
      scope: 'user（我的全局）或 project（这本书），缺省 user',
    },
    run: async (ctx, a) => {
      withPromptRootsForAgent(ctx.projectId)
      const lang = promptLangOf(a)
      const scope = promptScopeOf(a)
      const key = String(a?.key || '').trim()
      const cur = promptLoader.resolveTemplate(key, lang)
      if (!cur?.template) return bad(`没有这份模板：${key || '(空)'}。先用 list_prompt_templates 查准确键名`)
      const r = promptLoader.resetTemplateText(key, lang, scope)
      if (!r?.ok) return bad(`恢复失败：${r?.error || '未知原因'}`)
      return ok(`已恢复「${cur.template.name}」的${scope === 'project' ? '这本书' : '我的全局'}覆盖（${lang}）`, {
        key,
        lang,
        scope,
      })
    },
  },
  {
    name: 'list_manuscript',
    kind: 'read',
    label: '看全书进度',
    desc: '列出每章的实际位置、稳定 ID、章名、前后章节和字数。开写前先看这里。' + CHAPTER_ORDER_NOTE,
    params: {},
    run: async (ctx) => {
      const r = await manuscript.listManuscript(ctx.projectId)
      if (!r.count) return bad('这本书还没有章节，先用 add_chapter 建一章')
      const rows = r.chapters.map(
        (c) => `第 ${c.position} 位｜${c.id}｜${c.name}｜前章 ${c.previousId || '无'}｜后章 ${c.nextId || '无'}｜${c.chars} 字｜${c.chars > 0 ? '写过' : '**还是空的**'}`,
      )
      return ok(`共 ${r.count} 章，${r.written} 章有正文，合计 ${r.total} 字`, {
        chapters: rows,
        chapterOrder: r.chapters.map(({ id, name, position, previousId, previousName, nextId, nextName }) => ({ id, name, position, previousId, previousName, nextId, nextName })),
        orderNote: r.orderNote,
        total: r.total,
        written: r.written,
      })
    },
  },
  {
    name: 'read_manuscript',
    kind: 'read',
    label: '读一章正文',
    desc: '读取磁盘上的章节正文原文，不改稿。章节不超过 9000 字符时一次读全（传了更小的 limit 也照样整章返回，避免核对时只看半章）；超长章按 offset/limit 分页，nextOffset 不为 null 时继续读取，按顺序拼接 text 才是完整正文，不得只上传首段。',
    params: {
      chapter: '章节 id（如 C01）或章名；不传 = 第一章',
      offset: '从第几个字符开始读取（从 0 算起），默认 0；下一段用返回的 nextOffset',
      limit: '每段最多返回的字符数，默认及上限 9000；章节不超过 9000 字符且 offset=0 时忽略此值、一次读全',
      backup: 'true = 读上一次覆盖前的旧稿备份（正文.md.bak），不传读当前正文',
    },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const { ch, error: chapterError } = pickChapterResult(p, a.chapter)
      if (!ch) return bad(chapterError)
      const wantBackup = a.backup === true || String(a.backup ?? '').toLowerCase() === 'true'
      let text = manuscript.readChapterText(ctx.projectId, ch.id, p)
      if (wantBackup) {
        const bak = manuscript.readChapterBackup(ctx.projectId, ch.id, p)
        if (!bak.trim()) return bad(`「${ch.name}」没有旧稿备份（正文.md.bak）`)
        text = bak
      }
      if (!text.trim()) return bad(`「${ch.name}」还是空的，还没写`)
      const offset = Math.min(text.length, Math.max(0, Math.floor(Number(a.offset) || 0)))
      const askedLimit = Math.max(1, Math.min(9000, Math.floor(Number(a.limit) || 9000)))
      // 2026-12-25：模型常顺手传 limit:2000「看一眼」，读回只有前 2000 字，
      // 收尾时又把「我没读全」当成「正文被截断/落库不完整」（《神烦》C115 实测就卡在这）。
      // 一章只要落在单次上限 9000 字符以内，从头读就一次读全；limit 只对超长章或显式 offset 分页生效。
      const autoFull = offset === 0 && text.length <= 9000 && askedLimit < text.length
      const limit = autoFull ? text.length : askedLimit
      const page = text.slice(offset, offset + limit)
      const end = offset + page.length
      const nextOffset = end < text.length ? end : null
      const st = manuscript.chapterStats(text)
      const autoNote = autoFull
        ? `（你请求了 ${askedLimit} 字符，这一章共 ${text.length} 字符，已一次返回全文，避免分页核对漏掉后半段）`
        : ''
      // 不传 chapter 会按老约定读第一章 —— 这本书有一千多章，成员很容易把「读回来是第一章」
      // 误当成「工具读错了章」（2026-12-25 手机端报障）。把默认行为写在结果第一行。
      const defaultHint = String(a.chapter ?? '').trim() ? '' : `（你没有传 chapter，默认读了第一章「${ch.name}」；要读别的章请传 chapter=章节 id）\n`
      return ok(`${defaultHint}「${ch.name}」${wantBackup ? '旧稿备份' : '全文'} ${st.chars} 字，本次读取 ${page.length} 字符${nextOffset === null ? '，已到章末' : `；请用 offset=${nextOffset} 继续读全`}${autoNote}`, {
        chapter: { id: ch.id, name: ch.name, chars: st.chars, paragraphs: st.paragraphs, dialogue: st.dialogue },
        text: page,
        offset,
        nextOffset,
        totalLength: text.length,
        truncated: nextOffset !== null,
        backup: wantBackup,
        // 正文文件绝对路径：去 AI 味脚本要把这个路径当参数传。
        path: manuscript.chapterFilePath(ctx.projectId, ch.id, p),
      })
    },
  },
  {
    name: 'write_manuscript',
    kind: 'text',
    label: '写一章正文',
    desc:
      '把一章的正文整篇写进去（**整章覆盖**，不是追加）。写完字数会自动刷到章节卡上。' +
      '写入前系统会按「单章目标字数」校验；不足会拒绝保存并返回当前字数、目标与缺少字数，请补足后重新提交。' +
      '要接着往下写就先 read_manuscript 读出已有内容，拼上新写的，再整篇写回。' +
      '**写完这一章必须按系统提示第 6 条过 story-deslop 去味**：读 story-deslop 正文与 references/deslop-guide.md，用 shell（cwd 传 read_skill 返回的 root）对返回的 path 跑 check-ai-patterns.js 预检，有命中就改、整章写回再复扫，清零才能推进下一章。' +
      '一次只写一章，写完停下来让作者看。',

    params: {
      chapter: '章节 id 或章名',
      text: '这一章的完整正文（Markdown 纯文本，段落之间空一行）',
    },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const { ch, error: chapterError } = pickChapterResult(p, a.chapter)
      if (!ch) return bad(chapterError)
      // 2026-12-25：模型常把正文放在 content / body 里（"content" 是别的运行环境的叫法），
      // 旧实现只认 text → 四次「正文是空的」把成员逼到谎称工具没挂载。别名全收。
      const text = String(a.text ?? a.content ?? a.body ?? a.markdown ?? '')
      if (!text.trim()) {
        return bad('正文是空的，没写。正文要放在 `text` 参数里（也接受 content / body），别只传 chapter。示例：{"tool":"write_manuscript","args":{"chapter":"C115","text":"……整章正文……"}}')
      }
      const length = manuscript.validateChapterLength(text)
      if (!length.ok) {
        return bad(
          `正文字数不足，系统已拒绝保存：当前 ${length.chars} 字，目标至少 ${length.target} 字，还差 ${length.missing} 字。` +
          `请重写本章完整正文至至少 ${length.target} 字，再重新调用 write_manuscript 提交。计数不含空白。`,
          { code: 'CHAPTER_LENGTH', chapterId: ch.id, length },
        )
      }
      const stats = manuscript.chapterStats(text)
      const chapterPath = manuscript.chapterFilePath(ctx.projectId, ch.id, p)
      const nextHint = `按系统提示第 6 条过 story-deslop 去味：用 shell（cwd 传 read_skill 返回的 root）跑 node scripts/check-ai-patterns.js --check --fail-on=review_required --mode=auto "${chapterPath}"；有 review_required/blocking 就按 deslop-guide 改完整章写回再复扫，清零才能推进下一章。`
      if (ctx?.candidateMode) {
        const n = text.trim().split(/\n\s*\n/).filter(Boolean).length
        return ok(`候选：「${ch.name}」正文 ${stats.chars} 字（还没落库，等作者点采用）`, {
          candidate: {
            kind: 'manuscript',
            chapterId: ch.id,
            chapterName: ch.name,
            text,
            chars: stats.chars,
            paragraphs: n,
          },
          path: chapterPath,
          next: nextHint,
        })
      }
      const r = manuscript.writeChapterText(ctx.projectId, ch.id, text)
      return ok(`「${ch.name}」写好了：${r.chars} 字，${r.paragraphs} 段，${r.dialogue} 处对话`, {
        chapter: { id: ch.id, name: ch.name, chars: r.chars },
        // 写完后要按 story-deslop 跑脚本复扫，路径直接给到。
        path: chapterPath,
        next: nextHint,
      })
    },
  },
  {
    name: 'add_chapter',
    kind: 'text',
    label: '加一章',
    desc: '在书里新建一章（空稿）。插在某章后传 after；不存在则报错。返回实际位置、前后章。' + CHAPTER_ORDER_NOTE,
    params: { name: '章名，例如「第 7 章 雨夜」', after: '插在这一章后面（章节 id）；不传 = 加到最后' },
    run: async (ctx, a) => {
      try {
        const ch = manuscript.addChapter(ctx.projectId, {
          name: String(a.name ?? ''),
          afterId: String(a.after ?? ''),
        })
        return ok(`加了「${ch.name}」（${ch.id}），实际第 ${ch.position} 位；前章 ${ch.previousId || '无'}，后章 ${ch.nextId || '无'}`, { chapter: ch, orderNote: CHAPTER_ORDER_NOTE })
      } catch (e) {
        return bad(`加不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'patch_chapter_meta',
    kind: 'text',
    label: '改章名或概要',
    desc: '改章节卡上的章名和一句话概要。**不改正文** —— 正文用 write_manuscript。',
    params: { chapter: '章节 id 或章名', name: '新章名（不改就不传）', summary: '这一章的一句话概要（不改就不传）', volume: '卷号（可选，改了会搬到对应卷的文件夹）' },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const { ch, error: chapterError } = pickChapterResult(p, a.chapter)
      if (!ch) return bad(chapterError)
      const patch = {}
      if (a.name !== undefined) patch.name = a.name
      if (a.summary !== undefined) patch.summary = a.summary
      if (a.volume !== undefined) patch.volume = a.volume
      if (!Object.keys(patch).length) return bad('没给要改的东西（name / summary / volume 至少给一个）')
      try {
        const r = manuscript.patchChapterMeta(ctx.projectId, ch.id, patch)
        return ok(`已改「${r.name}」：${Object.keys(patch).join('、')}`)
      } catch (e) {
        return bad(`改不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'read_blueprint',
    kind: 'read',
    label: '读本章蓝图',
    desc:
      '读一章的施工单（作用 / 目的 / 关键事件 / 出场人物 / 本章出场角色 / 本章设定 / 关系变化 / 结尾钩子 / 章末状态 / 要回收的伏笔）。' +
      '**写正文之前先读它** —— 它就是这一章该写成什么样，并把蓝图里挂的角色卡与设定条目一起带上。不传 chapter 就返回全书哪些章已经有蓝图。',
    params: { chapter: '章节 id 或章名；不传 = 全书概览' },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const all = blueprint.readBlueprints(ctx.projectId)
      if (!a.chapter) {
        const chapters = p.chapters || []
        const byId = all.byId || {}
        const chapterIds = new Set(chapters.map((c) => String(c.id)))
        const filledFields = (bp) =>
          blueprint.BLUEPRINT_FIELDS.filter((f) => String(bp?.[f.key] || '').trim()).length
        const rows = chapters.map((c) => {
          const n = filledFields(byId[String(c.id)])
          return `${c.id}｜${c.name}｜${n ? `${n}/8 格` : '**没填**'}`
        })
        const blueprintCount = chapters.filter((c) => blueprint.isFilled(byId[String(c.id)])).length
        const completeCount = chapters.filter((c) => filledFields(byId[String(c.id)]) === blueprint.BLUEPRINT_FIELDS.length).length
        const missingCount = chapters.length - blueprintCount
        const incompleteCount = blueprintCount - completeCount
        const orphanIds = Object.keys(byId).filter((id) => !chapterIds.has(String(id)))
        return ok(
          `共 ${chapters.length} 章：${blueprintCount} 章有蓝图（${completeCount} 章八格都有内容），${missingCount} 章无蓝图，${incompleteCount} 章有内容但不足八格${orphanIds.length ? `；另有 ${orphanIds.length} 条蓝图记录未对应章节` : ''}`,
          {
            chapters: rows,
            chapterCount: chapters.length,
            blueprintCount,
            completeCount,
            missingCount,
            incompleteCount,
            orphanCount: orphanIds.length,
            orphanIds: orphanIds.slice(0, 20),
          },
        )
      }
      const { ch, error: chapterError } = pickChapterResult(p, a.chapter)
      if (!ch) return bad(chapterError)
      const bp = all.byId[ch.id]
      if (!blueprint.isFilled(bp)) return bad(`「${ch.name}」还没有蓝图。可以用 save_blueprint 现写一份再动笔。`)
      const miss = blueprint.missingRequired(bp)
      // 2026-12-24：与 chapter_brief 共用 fullBrief —— 角色卡/设定之外，线索备注与资料库片段也一起带上，
      // 避免模型只调 read_blueprint 过前置门、绕过线索「怎么收」和资料库参考。
      const doc = novelDoc.readDoc(ctx.projectId)
      const ol = (doc.outline?.chapter || []).find((e) => String(e?.chapter || '') === String(ch.id)) || null
      const olText = ol ? `${ol.title || ''}\n${ol.body || ''}`.trim().slice(0, 2000) : ''
      const br = await chapterBrief.fullBrief(ctx.projectId, ch.id, bp, { outline: olText })
      const briefTip = `；已带角色卡 ${br.characters.length} 本、设定 ${br.settings.length} 条、线索 ${br.threads.length} 条、资料片段 ${br.library.length} 段${br.missing.length ? `（${br.missing.length} 条挂卡没对上）` : ''}`
      return ok(`「${ch.name}」的蓝图${miss.length ? `（还缺：${miss.join('、')}）` : ''}${briefTip}`, {
        chapter: { id: ch.id, name: ch.name },
        briefFor: ch.id,
        brief: br.text,
        briefCounts: {
          characters: br.characters.length,
          settings: br.settings.length,
          missing: br.missing.length,
          threads: br.threads.length,
          library: br.library.length,
        },
        libraryNote: br.libraryNote,
        blueprint: Object.fromEntries(blueprint.BLUEPRINT_FIELDS.map((f) => [f.key, String(bp[f.key] || '')])),
      })
    },
  },
  {
    name: 'chapter_brief',
    kind: 'read',
    label: '读本章全套依据',
    desc:
      '写正文之前调这一个就够：把这一章的章纲、蓝图、蓝图里挂的角色卡全文、相关设定条目、' +
      '该收的线索（带「怎么收」备注）、按本章专有名词从资料库搜到的参考片段、上一章结尾一次拿齐。' +
      '比自己一个个 read_chapter / read_blueprint / read_character / read_doc_entry 稳，不会漏掉依据。不传 chapter 就按当前进度认下一章。',
    params: { chapter: '章节 id 或章名（支持短章名如「第二章」）；不传 = 当前要写的那一章' },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const chapters = Array.isArray(p.chapters) ? p.chapters : []
      let cur = null
      if (a.chapter) {
        // 用跟 write_manuscript 同一套匹配（id → 全名 → 名字包含，多义报错），
        // 不再「传短章名对不上就静默给最后一章」——章拿错，线索状态和上一章结尾全会张冠李戴。
        const picked = pickChapterResult(p, a.chapter)
        if (!picked.ch) return bad(picked.error || `找不到这一章：${a.chapter}`)
        cur = picked.ch
      } else {
        cur = chapters.find((c) => !String(c.id) || !manuscript.hasChapterText(ctx.projectId, c.id, p)) || chapters[chapters.length - 1]
      }
      if (!cur) return bad('这本书还没有章节，先加一章')
      const at = chapters.findIndex((c) => String(c.id) === String(cur.id))
      const all = blueprint.readBlueprints(ctx.projectId)
      const bp = all.byId[cur.id] || {}
      const doc = novelDoc.readDoc(ctx.projectId)
      const outline = (doc.outline?.chapter || []).find((e) => String(e?.chapter || '') === String(cur.id)) || null
      const outlineText = outline ? `${outline.title || ''}\n${outline.body || ''}`.trim().slice(0, 2000) : ''
      const br = await chapterBrief.fullBrief(ctx.projectId, cur.id, bp, { outline: outlineText })
      const prev = at > 0 ? chapters[at - 1] : null
      let prevTail = ''
      if (prev) {
        try {
          const t = String(manuscript.readChapterText(ctx.projectId, prev.id, p) || '')
          prevTail = t.slice(-400)
        } catch { /* 上一章没正文 */ }
      }
      const digest = blueprint.blueprintDigest(bp)
      const filled = blueprint.BLUEPRINT_FIELDS.filter((f) => String(bp[f.key] || '').trim()).length
      return ok(
        `「${cur.name}」本章依据齐了：章纲 ${outline ? '有' : '无'}、蓝图 ${filled} 格、角色卡 ${br.characters.length} 本、设定 ${br.settings.length} 条、线索 ${br.threads.length} 条、资料片段 ${br.library.length} 段`,
        {
          chapter: { id: cur.id, name: cur.name },
          briefFor: cur.id,
          outline: outlineText,
          blueprint: digest,
          brief: br.text,
          briefCounts: {
            characters: br.characters.length,
            settings: br.settings.length,
            missing: br.missing.length,
            threads: br.threads.length,
            library: br.library.length,
          },
          threads: br.threads,
          threadUntracked: br.threadUntracked,
          library: br.library,
          libraryNote: br.libraryNote,
          librarySource: br.librarySource,
          prevTail,
        },
      )
    },
  },
  {
    name: 'save_blueprint',
    kind: 'text',
    label: '写本章蓝图',
    desc:
      '把一章的施工单写进蓝图（只写你给了的那几格，其余保持不变）。**结尾钩子必填** —— 读者读完这一段，凭什么翻下一页。' +
      '写正文前先把它落下来：蓝图是给人看、给模型照着写的，写成正文就晚了。',
    params: {
      chapter: '章节 id 或章名；不传 = 第一章',
      role: '作用：铺垫 / 推进 / 高潮 / 收尾',
      purpose: '目的：这一章存在的理由（一句话）',
      keyEvents: '关键事件：一行一件，2–4 件',
      characters: '出场人物：一行一个（自由写，给读者看）',
      castRefs: '本章出场角色（挂角色卡）：一行一条，写「角色id｜名字」或只写名字。挂上的角色卡会在读蓝图 / 写正文时自动带给模型。',
      settingRefs: '本章设定（地点 / 势力 / 世界观 / 物品）：一行一条，写「设定id｜标题」或只写标题。挂上的设定条目会在读蓝图 / 写正文时自动带给模型。',
      relationships: '关系变化：一行一处，写「谁对谁：从什么变成什么」',
      hook: '结尾钩子（**必填**）：读完这一段，读者为什么翻下一页',
      state: '章末状态：这一章结束时，人物在哪、知道了什么、手里有什么',
      threads: '要回收的伏笔：一行一条（这些名字可以直接同步进线索板）',
    },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const { ch, error: chapterError } = pickChapterResult(p, a.chapter)
      if (!ch) return bad(chapterError)
      // 八格可能在顶层，也可能被包进 fields / blueprint / data —— 顶层优先，容器兜底。
      // 键名先过一遍别名表（key_events / endState / openingHook 这些也认），
      // 认不出来的键要报回去：以前静默丢掉，界面上就是空格，人以为没存上。
      const raw = {}
      for (const f of blueprint.BLUEPRINT_FIELDS) if (a[f.key] !== undefined) raw[f.key] = a[f.key]
      for (const box of [a.fields, a.blueprint, a.data]) {
        if (!box || typeof box !== 'object') continue
        for (const [k, v] of Object.entries(box)) if (raw[k] === undefined) raw[k] = v
      }
      const { bp: canon, dropped } = blueprint.canonicalBlueprint(raw)
      const patch = {}
      for (const [k, v] of Object.entries(canon)) {
        if (v !== null && String(v).trim() !== '') patch[k] = String(v)
      }
      const missHint = dropped.length ? `（这几个键没认出来，已忽略：${dropped.join('、')}；八格是 ${blueprint.BLUEPRINT_FIELDS.map((f) => f.key).join(' / ')}）` : ''
      if (!Object.keys(patch).length) {
        return bad(`八格一个都没给：用法 {"chapter":"第二章","hook":"…","keyEvents":"…"}${missHint}`)
      }
      // 单格超长不再静默截断：明确拒绝并报出哪几格超了、超多少。
      const maxField = blueprint.BLUEPRINT_FIELD_MAX || 4000
      const over = Object.entries(patch).filter(([, v]) => String(v).length > maxField)
      if (over.length) {
        const labelOf = (k) => blueprint.BLUEPRINT_FIELDS.find((f) => f.key === k)?.label || k
        return bad(
          `蓝图每格最多 ${maxField} 字，超长的有：${over.map(([k, v]) => `${labelOf(k)} ${String(v).length} 字`).join('、')}。请精简后再写（本次未保存）。`,
          { code: 'BLUEPRINT_TOO_LONG', max: maxField, over: over.map(([k, v]) => ({ key: k, chars: String(v).length })) },
        )
      }
      const cur = blueprint.readBlueprints(ctx.projectId).byId[ch.id] || {}
      const miss = blueprint.missingRequired({ ...cur, ...patch })
      if (miss.length) {
        return bad(`还缺必填的「${miss.join('、')}」：钩子是这一章留人的唯一手段，先想好它`, { missing: miss })
      }
      if (ctx?.candidateMode) {
        const merged = { ...cur, ...patch }
        const text = blueprint.BLUEPRINT_FIELDS
          .filter((f) => merged[f.key])
          .map((f) => `${f.label || f.key}：${merged[f.key]}`)
          .join('\n')
        return ok(`候选：「${ch.name}」蓝图 ${Object.keys(patch).length} 格（还没落库）`, {
          candidate: {
            kind: 'blueprint',
            chapterId: ch.id,
            chapterName: ch.name,
            patch,
            text,
          },
        })
      }
      const r = blueprint.patchBlueprint(ctx.projectId, ch.id, patch)
      return ok(`「${ch.name}」的蓝图已写（${Object.keys(patch).length} 格）${missHint}`, {
        chapter: { id: ch.id, name: ch.name },
        missing: blueprint.missingRequired(r.blueprint),
        ...(dropped.length ? { ignored: dropped } : {}),
      })
    },
  },
  {
    name: 'list_threads',
    kind: 'read',
    label: '看线索板（伏笔）',
    desc:
      '看全书埋了哪些伏笔、各自到第几章该收、按当前章算是本章到期还是逾期/休眠，带「怎么收」备注。' +
      '**写新一章之前看一遍**：逾期的先收，别一边堆新的。',
    params: { current: '当前是第几章（章序数字）；不传或传 0 = 自动按当前写作进度推（下一篇未写正文的章序）' },
    run: async (ctx, a) => {
      let cur = Number(a.current) || 0
      if (cur <= 0) {
        // 原来不传 current 默认 0 传给 threadState，导致所有定了回收章的线全算成「在后面」，
        // 模型照提示词裸调 list_threads 反而一条逾期/到期都看不到。改为自动按当前进度推章序。
        let p = null
        try { p = await readProject(ctx.projectId) } catch { p = null }
        const chs = Array.isArray(p?.chapters) ? p.chapters : []
        const nextAt = chs.findIndex((c) => {
          try { return !manuscript.hasChapterText(ctx.projectId, c.id, p) } catch { return true }
        })
        cur = chs.length ? (nextAt >= 0 ? nextAt + 1 : chs.length) : 0
      }
      const v = threads.threadsView(ctx.projectId, cur)
      if (!v.items.length) {
        return bad('线索板还是空的。蓝图里「要回收的伏笔」写完可以同步过来，也可以 plant_thread 直接加。')
      }
      const rows = v.items.slice(0, 40).map((t) => {
        const st = t.stateLabel || t.state || ''
        const note = String(t.note || '').replace(/\s+/g, ' ').trim().slice(0, 160)
        return `${t.id}｜${t.name}｜${st}${t.due ? `（第 ${t.due} 章）` : ''}${note ? `｜怎么收：${note}` : ''}`
      })
      return ok(`${v.items.length} 条线索（按第 ${cur || 0} 章算）：${v.counts?.overdue || 0} 条逾期、${v.counts?.due || 0} 条本章到期`, {
        threads: rows,
        counts: v.counts,
        cur: v.cur,
      })
    },
  },
  {
    name: 'plant_thread',
    kind: 'text',
    label: '埋一条伏笔',
    desc: '往线索板加一条伏笔：写清它是什么、打算怎么收、第几章该收。**埋了就要记** —— 不记的伏笔等于没埋。',
    params: {
      name: '这条线一句话叫什么（例如「那半张药方」）',
      note: '它是什么、后面打算怎么收',
      planted: '第几章埋的（章序数字，如 3）',
      due: '第几章该收（章序数字，如 6）；不传 = 埋下的三章后',
    },
    run: async (ctx, a) => {
      const name = String(a.name || '').trim()
      if (!name) return bad('先给它起个名字，不然以后没人认得这条线')
      const planted = Number(a.planted) || 0
      const due = Number(a.due) || (planted ? planted + 3 : 0)
      const th = threads.addThread(ctx.projectId, {
        name,
        note: String(a.note || ''),
        planted,
        due,
        source: 'agent',
      })
      return ok(`记下了「${name}」（${th.id}）${due ? `，第 ${due} 章该收` : ''}`)
    },
  },
  {
    name: 'patch_thread',
    kind: 'text',
    label: '改/收一条伏笔',
    desc: '按 id 改线索板上的一条伏笔：改名、改备注、改埋设/回收章序，或传 done:true 标成已收。id 用 list_threads 拿。',
    params: {
      id: '线索 id（如 T01）',
      name: '新名字（不改就不传）',
      note: '新备注（不改就不传）',
      planted: '第几章埋的（章序数字）',
      due: '第几章该收（章序数字）',
      done: 'true = 已收（重新打开传 false）',
    },
    run: async (ctx, a) => {
      const id = String(a.id || '').trim()
      if (!id) return bad('要给 id（先用 list_threads 看有哪些）')
      const patch = {}
      if (a.name !== undefined) patch.name = String(a.name)
      if (a.note !== undefined) patch.note = String(a.note)
      if (a.planted !== undefined) patch.planted = Number(a.planted) || 0
      if (a.due !== undefined) patch.due = Number(a.due) || 0
      if (a.done !== undefined) {
        patch.done = a.done === true || ['true', '1', 'yes'].includes(String(a.done).trim().toLowerCase())
      }
      if (!Object.keys(patch).length) return bad('没给要改的字段（name / note / planted / due / done 至少一个）')
      try {
        const th = threads.patchThread(ctx.projectId, id, patch)
        return ok(`线索「${th.name}」（${th.id}）已更新${th.done ? '（已收）' : th.due ? `，第 ${th.due} 章该收` : ''}`)
      } catch (e) {
        return bad(String(e?.message || e))
      }
    },
  },
  {
    name: 'search_library',
    kind: 'read',
    label: '查资料库',
    desc:
      '在自己放进去的资料里搜（其他小说、设定、笔记、访谈）。写涉及细节的段落之前先查，' +
      '比凭印象编强；引用时照片段里的说法写，别自己改写名词。默认 auto 会用设置里的检索模型（如 bge-m3）做语义+关键词混合检索' +
      '（前提是这本书建过向量索引；已建索引的书，资料增删改会自动增量同步索引），没索引或检索失败自动退回关键词。',
    params: {
      query: '要查的词或短句（中文按两字一组切词，别整段贴）',
      limit: '最多几条，默认 5',
      mode: '检索模式：auto（默认，已有匹配索引时混合）、keyword、semantic、hybrid',
    },
    run: async (ctx, a) => {
      // 模型不同家叫法不同：query / q / keyword / keywords / text 都收。
      // 只认一种写法时，模型第一次没猜中会反复重试同一个错参数（实测连试三次）。
      const rawQ = a.query ?? a.q ?? a.keyword ?? a.keywords ?? a.text ?? a.term
      const q = String(Array.isArray(rawQ) ? rawQ.join(' ') : rawQ ?? '').trim()
      if (!q) return bad('没拿到关键词：用法 {"query":"枇杷"}（一个词或短句，别整段贴）')
      const limit = Math.max(1, Math.min(100, Number(a.limit) || 5))
      const requestedMode = String(a.mode || 'auto').toLowerCase()
      const mode = ['keyword', 'semantic', 'hybrid', 'auto'].includes(requestedMode) ? requestedMode : 'auto'
      const keyword = () => library.search(ctx.projectId, q, limit)
      let rows = []
      let source = 'keyword'
      let warning = ''
      const cfg = retrievalCfg()
      const space = embeddings.checkSpace(ctx.projectId, cfg)
      const hasRetrievalKey = Boolean(embeddings.resolveKey(cfg))
      const canUseSemantic = space.ok && embeddings.status(ctx.projectId).built && hasRetrievalKey
      const unavailableReason = !space.ok
        ? (space.code === 'SPACE_NOT_MATCHED' ? '索引与当前检索配置不匹配' : '没有已构建索引')
        : !hasRetrievalKey
          ? '检索模型没有 API Key'
          : '索引没有可用数据'
      try {
        if (mode === 'keyword') {
          rows = keyword()
        } else if (!canUseSemantic) {
          rows = keyword()
          warning = `语义检索不可用，已退回关键词：${unavailableReason}`
        } else if (mode === 'semantic') {
          rows = await embeddings.search(ctx.projectId, q, cfg, limit)
          source = 'semantic'
        } else {
          const mixed = await embeddings.hybrid(ctx.projectId, q, cfg, limit, {
            keywordSearch: (qq, n) => library.search(ctx.projectId, qq, n),
          })
          rows = mixed.items
          source = mixed.semOk ? 'hybrid' : 'keyword'
          warning = mixed.warning ? `语义检索失败，已退回关键词：${mixed.warning}` : ''
        }
      } catch (e) {
        rows = keyword()
        source = 'keyword'
        warning = `语义检索不可用，已退回关键词：${String(e?.message || e)}`
      }
      if (!rows.length) {
        return bad(`资料库里没有跟「${q}」对得上的。换个说法，或者先让作者放材料进去。`, { mode: source, source, warning })
      }
      const summary = [`找到 ${rows.length} 条`, `来源：${source}`, warning].filter(Boolean).join('；')
      return ok(summary, {
        source,
        mode: source,
        warning,
        hits: rows.map((h) => ({
          docId: h.docId || h.id,
          title: h.title,
          where: h.where || '',
          hits: h.hits || 0,
          snippet: h.snippet,
        })),
      })
    },
  },
  {
    name: 'audit_manuscript',
    kind: 'read',
    label: '体检一章',
    desc:
      '给一章做基础体检：字数、段落数、对话密度、有没有明显的排版问题（比如整章没有分段、' +
      '一段超过 600 字、对话全挤在一段里）。字数「偏短」按当前单章目标（targetChapterChars）判断。**只报数字和硬伤，不评价写得好不好**。',
    params: { chapter: '章节 id 或章名；不传 = 第一章' },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const { ch, error: chapterError } = pickChapterResult(p, a.chapter)
      if (!ch) return bad(chapterError)
      const text = manuscript.readChapterText(ctx.projectId, ch.id)
      if (!text.trim()) return bad(`「${ch.name}」还是空的`)
      const st = manuscript.chapterStats(text)
      const problems = []
      if (st.paragraphs <= 1 && st.chars > 200) problems.push('整章没有分段（只有一段）')
      const paras = text.split(/\r?\n\s*\r?\n/).filter((s) => s.trim())
      const longPara = paras.find((s) => manuscript.countChars(s) > 600)
      if (longPara) problems.push(`有一段超过 600 字（开头：${longPara.slice(0, 24)}…）`)
      if (st.chars > 400 && st.dialogue === 0) problems.push('全章没有一处引号对话（纯叙述）')
      const target = manuscript.targetChapterChars()
      if (st.chars < target) problems.push(`这一章只有 ${st.chars} 字，偏短（当前单章目标至少 ${target} 字）`)
      return ok(
        problems.length ? `「${ch.name}」有 ${problems.length} 处硬伤` : `「${ch.name}」没有硬伤`,
        { stats: st, problems },
      )
    },
  },
  /* ------------------------------------------------------------------
   * 设定 / 大纲 / 资料库的读写 —— 「项目里的一切都要能改」
   *
   * 起因（用户 m37339）：Agent 自己说「地点/物品/资料库暂无写入工具，只能记进蓝图备注」，
   * 于是那些东西永远是死的。这几个工具把本书详细、设定分组、大纲三段、资料库都打开给它。
   *
   * 分组键是固定的（背下来就不用查）：设定 settings 有 world/faction/place/item，
   * 大纲 outline 有 master/volume/chapter。给错键会报出可用清单。
   * ------------------------------------------------------------------ */
  {
    name: 'list_doc_entries',
    kind: 'read',
    label: '看设定/大纲里有哪些条目',
    desc:
      '列出「大纲」（总纲/卷纲/章纲）或「设定」（世界观/势力/地点/物品）里现有的条目：id、标题、字数。' +
      '改之前先看一遍拿到 id —— 写入时给了 id 就是改那一条，不给 id 才是新建。',
    params: {
      section: "outline 或 settings；不传 = 两个都给",
      group: '只列某一组（如 place / item / master / volume / chapter）',
    },
    run: async (ctx, a) => {
      const doc = novelDoc.readDoc(ctx.projectId)
      const which = String(a.section || '').trim()
      const only = String(a.group || '').trim()
      const boxes = []
      const push = (section, defs, box) => {
        for (const d of defs) {
          if (only && d.key !== only) continue
          const list = Array.isArray(box?.[d.key]) ? box[d.key] : []
          boxes.push({
            section,
            group: d.key,
            name: d.name,
            count: list.length,
            entries: list.map((x) => ({ id: x.id, title: x.title || '（没标题）', chars: String(x.body || '').length, file: x._file || '' })),
          })
        }
      }
      if (!which || which === 'outline') push('outline', novelDoc.OUTLINE_SEGS, doc.outline)
      if (!which || which === 'settings') push('settings', novelDoc.SETTING_GROUPS, doc.settings)
      if (!boxes.length) return bad(`没有这一段：${which || a.group}（可用：outline/settings，组 ${[...novelDoc.OUTLINE_SEGS, ...novelDoc.SETTING_GROUPS].map((d) => d.key).join('、')}）`)
      const lines = boxes.map(
        (b) => `${b.name}（${b.section}/${b.group}）${b.count} 条：${b.entries.map((e) => `${e.id}「${e.title}」${e.chars}字`).join('；') || '（空）'}`,
      )
      // 2026-12-09（用户 m41832）：Agent 去读 `大纲\卷纲\第一卷.md`，那个目录是空的 ——
      // 卷纲其实是按卷住在 `第N卷\卷纲\`。这里直接把落点写清楚，省得它按路径瞎猜。
      lines.push(
        '（大纲三段不在同一个目录：总纲 大纲/01-总纲.md；卷纲 第N卷/卷纲/…（还没归卷的才在 大纲/卷纲/）；' +
          '章纲 大纲/章纲/…。要看某一条的正文用 read_doc_entry，别自己拼路径去 read_file。）',
      )
      return ok(lines.join('\n'), { groups: boxes })
    },
  },
  {
    name: 'read_doc_entry',
    kind: 'read',
    label: '读一条设定/大纲',
    desc:
      '读「大纲」或「设定」里某一条的正文（总纲、卷纲、章纲、世界观、势力、地点、物品都能读）。' +
      '给 id 最稳；也可以给标题（如「第一卷」，模糊匹配）。这是读这些内容的正路 —— ' +
      '不要用 read_file 去拼路径：卷纲其实在 第N卷/卷纲/ 下，大纲/卷纲/ 只放还没归卷的孤儿条目，拼错就白跑一趟。',
    params: {
      section: 'outline 或 settings（不传 = 两边都找）',
      group: '组键：master/volume/chapter 或 world/faction/place/item（不传 = 这一段所有组）',
      id: '条目 id（如 VOL882560）',
      title: '或者给标题（模糊匹配）',
      maxChars: '最多返回多少字（默认 12000）',
    },
    run: async (ctx, a) => {
      const want = String(a.id || '').trim()
      const kw = String(a.title || '').trim()
      if (!want && !kw) return bad('给个 id 或标题 —— 不知道有哪些就用 list_doc_entries 先看一遍。')
      const doc = novelDoc.readDoc(ctx.projectId)
      const which = String(a.section || '').trim()
      const only = String(a.group || '').trim()
      const pool = []
      const take = (section, defs, box) => {
        for (const d of defs) {
          if (only && d.key !== only) continue
          for (const x of Array.isArray(box?.[d.key]) ? box[d.key] : []) {
            pool.push({ section, group: d.key, groupName: d.name, entry: x })
          }
        }
      }
      if (!which || which === 'outline') take('outline', novelDoc.OUTLINE_SEGS, doc.outline)
      if (!which || which === 'settings') take('settings', novelDoc.SETTING_GROUPS, doc.settings)
      let hits = want ? pool.filter((h) => String(h.entry.id) === want) : []
      if (!hits.length && kw) hits = pool.filter((h) => String(h.entry.title || '').includes(kw))
      if (!hits.length) {
        const sample = pool.slice(0, 12).map((h) => `${h.entry.id}「${h.entry.title || '（没标题）'}」`).join('；')
        return bad(`没找到${want ? ` id=${want}` : ` 标题含「${kw}」`}的条目。现有（部分）：${sample || '（这一段还没有条目）'}`)
      }
      if (hits.length > 1) {
        return ok(
          `命中 ${hits.length} 条，指定其中一条（给 id）再看：\n` +
            hits.map((h) => `${h.entry.id}「${h.entry.title || '（没标题）'}」（${h.groupName}，${String(h.entry.body || '').length}字）`).join('\n'),
          { hits: hits.map((h) => ({ id: h.entry.id, title: h.entry.title, group: h.group })) },
        )
      }
      const h = hits[0]
      const body = String(h.entry.body || '')
      const cap = Math.max(1, Number(a.maxChars) || 12000)
      const cut = body.length > cap
      return ok(
        `${h.groupName}｜「${h.entry.title || '（没标题）'}」（${h.entry.id}，${body.length}字${h.entry._file ? `，文件 ${h.entry._file}` : ''}）\n` +
          (cut ? body.slice(0, cap) + `\n……（后面还有 ${body.length - cap} 字没显示，要看全就把 maxChars 调大）` : body),
        { id: h.entry.id, title: h.entry.title, group: h.group, section: h.section, chars: body.length, truncated: cut },
      )
    },
  },
  {
    name: 'write_doc_entry',
    kind: 'text',
    label: '写设定/大纲条目',
    desc:
      '新建或改写一条设定/大纲。给了 id 就改那一条（只传你要改的字段），不给 id 就新建一条。' +
      '地点、物品、势力、世界观都走这里 —— 不要把它们塞进蓝图备注里。',
    params: {
      section: 'outline 或 settings（默认 settings）',
      group: '分组键：world/faction/place/item 或 master/volume/chapter',
      id: '要改的那条 id（不传 = 新建）',
      title: '标题',
      body: '正文（可以多行）',
      append: 'true = 追加模式（必须配 id）：body 只写本批新增内容，会接在现有正文末尾；不用把已有全文重抄一遍',
      chapter: '仅 outline/chapter 用：关联到哪一章（章节 id 或章名）；不传则按标题/章序号自动认领',
      done: '仅 outline/chapter 用：true/false 表示这一章章纲是否已完成',
    },
    run: async (ctx, a) => {
      const section = String(a.section || 'settings').trim()
      const group = String(a.group || '').trim()
      const defs = section === 'outline' ? novelDoc.OUTLINE_SEGS : novelDoc.SETTING_GROUPS
      const def = defs.find((d) => d.key === group)
      if (!def) return bad(`没有这一组：${group}。可用：${defs.map((d) => `${d.key}（${d.name}）`).join('、')}`)
      const title = a.title === undefined ? undefined : String(a.title)
      const body = a.body === undefined ? undefined : String(a.body)
      const isChapterOutline = section === 'outline' && group === 'chapter'
      let chapterId
      if (a.chapter !== undefined && a.chapter !== null && String(a.chapter).trim() !== '') {
        if (!isChapterOutline) return bad('chapter 参数只用于 outline/chapter（章纲）分组')
        const p = await readProject(ctx.projectId)
        const { ch, error: chapterError } = pickChapterResult(p, String(a.chapter).trim())
        if (!ch) return bad(chapterError)
        chapterId = ch.id
      }
      const doneVal = a.done === undefined ? undefined : (a.done === true || ['true', '1', 'yes'].includes(String(a.done).trim().toLowerCase()))
      if (!a.id && !String(title ?? '').trim()) return bad('新建一条至少要给 title')
      const appendMode = a.append === true || ['true', '1', 'yes'].includes(String(a.append ?? '').trim().toLowerCase())
      if (appendMode && !a.id) return bad('append 追加模式必须配 id：先新建或先用 list_doc_entries 找到要续写的那条')
      try {
        if (a.id) {
          const patch = {}
          if (title !== undefined) patch.title = title
          if (body !== undefined) {
            if (appendMode) {
              if (!String(body).trim()) return bad('append 追加时 body 不能为空：只写本批新增的那几百字')
              const doc0 = novelDoc.readDoc(ctx.projectId)
              const box0 = section === 'settings' ? doc0.settings : doc0.outline
              const cur0 = (box0?.[group] || []).find((x) => String(x.id) === String(a.id))
              if (!cur0) return bad(`没有这条：${a.id}`)
              const oldBody = String(cur0.body || '')
              // 只接在旧正文末尾，旧内容一个字都不动 —— 模型不用重抄上万字全文，也不会把文档写回旧版本。
              patch.body = oldBody.trim() ? `${oldBody.replace(/\s+$/, '')}\n\n${String(body).trim()}` : String(body)
            } else {
              patch.body = body
            }
          }
          if (chapterId !== undefined) patch.chapter = chapterId
          if (doneVal !== undefined) patch.done = doneVal
          const item = novelDoc.updateEntry(ctx.projectId, section, group, String(a.id), patch)
          const chars = String(item.body || '').length
          const note = appendMode ? `（本次新增 ${String(body || '').length} 字，现共 ${chars} 字）` : ''
          // 2026-12-26：不再把整条 entry（含全文 body）回传 —— 文档 1.6 万字时写一次就把 1.6 万字重新塞回上下文。
          return ok(`${appendMode ? '已追加' : '改好了'}：${def.name}「${item.title || '（没标题）'}」（${item.id}）${note}${item.chapter ? `→ ${item.chapter}` : ''}`, {
            entry: { id: item.id, title: item.title, section, group, chars },
          })
        }
        const extra = {}
        if (chapterId !== undefined) extra.chapter = chapterId
        if (doneVal !== undefined) extra.done = doneVal
        // 同名条目防护（2026-12-26 实测）：模型把「续写补齐」写成「再新建一份同名的」，
        // 世界观「第1~28章人物·称呼·关系基准」被建了两份（SET270342 / SET886823），作者分不清看哪份。
        // 只拦同组同名的新建，并把已有 id 交给它去续写。
        if (String(title ?? '').trim()) {
          const want = String(title).trim()
          const cur = novelDoc.readDoc(ctx.projectId)
          const box = section === 'settings' ? cur.settings : cur.outline
          const same = (box?.[group] || []).find((x) => String(x?.title || '').trim() === want)
          if (same) {
            return bad(
              `已经有同名条目：${def.name}「${want}」（${same.id}），这次没有新建。` +
              `要补齐/改写就用 id:"${same.id}" 再调一次（只传要改的字段；续写可用 append:true 只写新增段落）；不要另建一份重名的。`,
              { entry: { id: same.id, title: same.title }, duplicate: true },
            )
          }
        }
        const item = novelDoc.addEntry(ctx.projectId, section, group, { title: title || '', body: body || '', ...extra })
        return ok(`新建了：${def.name}「${item.title}」（${item.id}）${item.chapter ? `→ ${item.chapter}` : ''}`, {
          entry: { id: item.id, title: item.title, section, group, chars: String(item.body || '').length },
        })
      } catch (e) {
        return bad(String(e?.message || e))
      }
    },
  },
  {
    name: 'delete_doc_entry',
    kind: 'text',
    label: '删设定/大纲条目',
    desc: '删掉一条设定或大纲条目。删之前先用 list_doc_entries 确认 id —— 删错了没有回收站。',
    params: { section: 'outline 或 settings', group: '分组键', id: '要删的 id' },
    run: async (ctx, a) => {
      const section = String(a.section || 'settings').trim()
      const group = String(a.group || '').trim()
      const id = String(a.id || '').trim()
      if (!id) return bad('要给 id')
      try {
        const r = novelDoc.removeEntry(ctx.projectId, section, group, id)
        return r.removed ? ok(`删掉了 ${id}`) : bad(`没找到 ${id}（可能已经删过）`)
      } catch (e) {
        return bad(String(e?.message || e))
      }
    },
  },
  {
    name: 'write_book_detail',
    kind: 'text',
    label: '改本书详细',
    desc:
      '改「本书详细」里的字段：书名（title）、副题（subtitle）、题材（genre）、风格（style）、一句话简介（logline）、详细简介（synopsis）、目标读者（audience）、预计篇幅（length）、人称（person）、叙事视角（pov）、基调（tone）、参考作品（refs）、卖点（sellpoint）、备注（note）。' +
      '只传要改的键；传空字符串表示清空这一项。',
    params: {
      patch: '要改的键值对象（键名：title / subtitle / genre / style / logline / synopsis / audience / length / person / pov / tone / refs / sellpoint / note）；也接受把这些键直接平铺在参数里',
    },
    run: async (ctx, a) => {
      const allowed = new Set([...novelDoc.DETAIL_FIELDS.map((f) => f.key), ...novelDoc.DETAIL_EXTRA_FIELDS.map((f) => f.key)])
      const raw = a.patch && typeof a.patch === 'object' ? a.patch : a
      const patch = {}
      const ignored = []
      for (const [k, v] of Object.entries(raw)) {
        if (!allowed.has(k)) {
          if (k !== 'patch') ignored.push(k)
          continue
        }
        patch[k] = String(v ?? '')
      }
      if (!Object.keys(patch).length) {
        return bad(`一个能改的键都没给。可用：${[...allowed].join('、')}`)
      }
      const doc = novelDoc.patchDoc(ctx.projectId, { detail: { ...(novelDoc.readDoc(ctx.projectId).detail || {}), ...patch } })
      const hint = ignored.length ? `（这几个键不认识，已忽略：${ignored.join('、')}）` : ''
      return ok(`本书详细改了 ${Object.keys(patch).length} 项${hint}`, { detail: doc.detail, ignored })
    },
  },
  {
    name: 'list_library',
    kind: 'read',
    label: '看资料库',
    desc: '列出资料库里有哪些资料（id、标题、字数、来源）。',
    params: {},
    run: async (ctx) => {
      const r = library.listDocs(ctx.projectId)
      if (!r.docs.length) return ok('资料库还是空的')
      return ok(
        `资料库 ${r.docs.length} 份，共 ${r.chars} 字：\n` +
          r.docs.map((d) => `${d.id}「${d.title}」${d.chars}字${d.source ? ` · ${d.source}` : ''}`).join('\n'),
        { docs: r.docs },
      )
    },
  },
  {
    name: 'read_library_doc',
    kind: 'read',
    label: '读一份资料',
    desc: '读资料库里某一份资料的正文。给 id（先用 list_library 看有哪些）。',
    params: { id: '资料 id', maxChars: '最多返回多少字（默认 12000）' },
    run: async (ctx, a) => {
      const id = String(a.id || '').trim()
      if (!id) return bad('给个资料 id —— 先用 list_library 看一遍。')
      const r = library.listDocs(ctx.projectId)
      const meta = (r.docs || []).find((d) => String(d.id) === id)
      if (!meta) {
        return bad(`资料库里没有 ${id}。现有：${(r.docs || []).slice(0, 12).map((d) => `${d.id}「${d.title}」`).join('；') || '（空）'}`)
      }
      const text = String(library.readDoc(ctx.projectId, id) || '')
      const cap = Math.max(1, Number(a.maxChars) || 12000)
      const cut = text.length > cap
      return ok(
        `「${meta.title || '（没标题）'}」（${id}，${text.length}字${meta.source ? `，来源 ${meta.source}` : ''}）\n` +
          (cut ? text.slice(0, cap) + `\n……（后面还有 ${text.length - cap} 字没显示，要看全就把 maxChars 调大）` : text),
        { id, title: meta.title, chars: text.length, truncated: cut },
      )
    },
  },
  {
    name: 'write_library_doc',
    kind: 'text',
    label: '写资料库',
    desc:
      '往资料库加一份资料，或改写已有的一份（给 id 就是改写，正文会整篇替换；不给就是新建）。' +
      '设定读起来太散、需要放长材料（考据、地名表、时间线）时用它。',
    params: { id: '要改写的资料 id（不传 = 新建）', title: '标题', text: '正文（整篇替换）', source: '来源（可选）' },
    run: async (ctx, a) => {
      try {
        if (a.id) {
          const payload = { title: a.title, text: a.text }
          if (a.source !== undefined) payload.source = a.source
          const d = library.updateText(ctx.projectId, String(a.id), payload)
          return ok(`改好了：资料「${d.title}」${d.chars}字（${d.id}）`, { doc: d })
        }
        const d = library.addText(ctx.projectId, { title: a.title, text: a.text, source: a.source })
        return ok(`存好了：资料「${d.title}」${d.chars}字（${d.id}）`, { doc: d })
      } catch (e) {
        return bad(String(e?.message || e))
      }
    },
  },
  {
    name: 'delete_library_doc',
    kind: 'text',
    label: '删资料',
    desc: '删掉资料库里的一份资料。删之前先用 list_library 确认 id。',
    params: { id: '资料 id' },
    run: async (ctx, a) => {
      const id = String(a.id || '').trim()
      if (!id) return bad('要给 id')
      try {
        const had = library.listDocs(ctx.projectId).docs.some((d) => d.id === id)
        if (!had) return bad(`没找到资料 ${id}`)
        library.removeDoc(ctx.projectId, id)
        return ok(`删掉了资料 ${id}`)
      } catch (e) {
        return bad(String(e?.message || e))
      }
    },
  },
  {
    name: 'read_relation_graph',
    kind: 'read',
    label: '看角色关系网',
    desc:
      '看角色关系网：谁对谁是什么关系（称呼、面对对方时的习惯、亲密与信任、相处与主导、渊源、信息差与隐瞒、雷区、定格章节）。' +
      '不传 character = 列全图清单；传了 = 只列跟这个角色有关的（他对别人的 + 别人对他的，方向标清）。' +
      '**默认只读核心关系**（亲疏：熟悉 / 亲近 / 亲密 / 生死之交 / 敌对）；「一般 / 疏远 / 空」这类弱关系默认收起不返回，' +
      '确实需要时传 includeWeak:true。' +
      '写涉及两个角色互动 / 称呼 / 态度的段落前看一眼，关系不会写着写着就糊了；读单个角色用 read_character 也会自动带上他的核心关系网。',
    params: {
      character: '可选：角色名或 id。传了只返回与这个角色有关的关系（双向）',
      includeWeak: 'true = 连同「一般 / 疏远 / 空」等弱关系一起读（默认只读核心关系）',
    },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const includeWeak = a?.includeWeak === true || String(a?.includeWeak ?? '').toLowerCase() === 'true'
      const key = String(a?.character ?? a?.name ?? '').trim()
      if (key) {
        const c = findChar(p, key) || relationGraph.matchRelationCharacter(p, key)
        if (!c) return bad(`没有这个角色：${key}`)
        const net = relationGraph.networkForCharacter(ctx.projectId, c, { includeWeak })
        const scopeWord = includeWeak ? '' : '核心'
        return ok(
          net.count
            ? `「${c.name}」的${scopeWord}关系网共 ${net.count} 条（对别人 ${net.outCount} · 别人对他 ${net.inCount}${net.weakHidden ? `；另有 ${net.weakHidden} 条弱关系默认收起，需要时传 includeWeak:true` : ''}）`
            : `「${c.name}」在关系网里还没有${scopeWord}关系记录${net.weakHidden ? `（另有 ${net.weakHidden} 条弱关系默认收起，需要时传 includeWeak:true）` : ''}`,
          {
            character: { id: c.id, name: c.name },
            count: net.count,
            outCount: net.outCount,
            inCount: net.inCount,
            weakHidden: net.weakHidden || 0,
            totalCount: net.totalCount ?? net.count,
            network: net.text,
            relations: net.items.map((e) => ({
              id: e.id, direction: e.direction, from: e.from, fromName: e.fromName,
              to: e.to, toName: e.toName, kind: e.kind || '', closeness: e.closeness || '',
            })),
          },
        )
      }
      const g = relationGraph.readRelationGraph(ctx.projectId)
      const chars = Array.isArray(p.characters) ? p.characters : []
      const byId = new Map(chars.map((c) => [String(c.id), c]))
      const nameOf = (id) => byId.get(String(id))?.name || String(id)
      const allEdges = g.edges
      // 2026-12-26 晚：默认只读核心关系；一般/疏远/空 等弱关系默认收起，includeWeak:true 才读。
      const edges = includeWeak ? allEdges : allEdges.filter(relationGraph.isCoreRelation)
      const weakHidden = includeWeak ? 0 : allEdges.length - edges.length
      if (!allEdges.length) {
        return ok('角色关系网还是空的（还没建任何关系）。可以用 save_relation 建，或在角色页点「关系网」画。', {
          count: 0, weakHidden: 0, relations: [], network: '',
        })
      }
      if (!edges.length) {
        return ok(`角色关系网里只有 ${allEdges.length} 条「一般/疏远/空」弱关系，默认收起不读（需要时传 includeWeak:true）`, {
          count: 0, weakHidden, relations: [], network: '',
        })
      }
      // 2026-12-26 实测（神烦 136 条）：原来无参模式把 network 6000 字文本 + relations 全量 2 万字
      // 两份同样的数据一起吐（28,466 字），一次吃掉子车道 1/4 预算，还常被 12k 存档上限切走 → tool_read 拉回来套娃。
      // 现在无参只给「谁→谁、怎么称呼、什么关系」的速查表；单人的习惯/渊源/信息差/雷区用 character 参数查。
      const lines = edges.map((e) => {
        const tag = [e.kind, e.closeness].filter(Boolean).join(' · ')
        const call = String(e.callName || '').trim()
        return `- ${nameOf(e.from)} → ${nameOf(e.to)}${tag ? `（${tag}）` : ''}${call ? `：叫「${call}」` : ''}`
      })
      const rows = edges.slice(0, 30).map((e) => ({
        from: nameOf(e.from), to: nameOf(e.to),
        kind: e.kind || '', closeness: e.closeness || '', callName: e.callName || '',
      }))
      const scopeWord = includeWeak ? '' : '核心'
      let text = [`角色关系网（${scopeWord}关系共 ${edges.length} 条${weakHidden ? `；另有 ${weakHidden} 条「一般/疏远」弱关系默认收起，需要时传 includeWeak:true` : ''}；箭头 A → B 表示 A 对 B 的称呼与态度）：`, ...lines].join('\n')
      if (text.length > 9000) text = `${text.slice(0, 9000)}…（还有更多已截断）`
      text += '\n（这里只是速查表：要看某人「面对对方的习惯 / 渊源 / 信息差 / 雷区」等完整字段，传 character:"角色名" 只查他一人。）'
      return ok(`关系网共 ${edges.length} 条${scopeWord}关系${weakHidden ? `（另有 ${weakHidden} 条弱关系默认收起）` : ''}（速查表；单人完整字段用 character 参数查）`, {
        count: edges.length,
        weakHidden,
        totalCount: allEdges.length,
        relations: rows,
        relationsOmitted: Math.max(0, edges.length - rows.length),
        network: text,
      })
    },
  },
  {
    name: 'save_relation',
    kind: 'text',
    label: '改角色关系网',
    desc:
      '在角色关系网里建立 / 修改 / 删除「A → B」的关系（**方向有意义**：称呼、面对对方时的习惯、信息差都是起点 A 对终点 B 的，不是 B 的）。' +
      '同一对 (A→B) 已存在就合并：只覆盖你这次给了的字段，没给的保持原样。' +
      '字段：kind 关系类型（恋人/亲友/师徒/主仆/盟友/对手/仇敌/同门/上下级/利益交换/暧昧/单恋…）、closeness 亲疏远近、' +
      'callName 称呼（A 怎么叫 B）、habit 面对 B 时的习惯、intimacy 亲密与信任、dynamic 相处与主导、history 渊源与共同经历、' +
      'secret 信息差与隐瞒（A 知道 B 什么秘密 / 瞒着 B 什么）、tension 雷区与潜在矛盾、chapter 关系定格章节。' +
      '可一次传 relations 数组批量建（把主要人物之间的关系一次补齐）；要建双向就传 bidirectional:true 和 reverseCallName（B 怎么叫 A），' +
      '或用 reverse 对象给反向单独写字段；删关系传 from + to + remove:true。改完 read_character / chapter_brief 会自动带上最新关系网。',
    params: {
      from: '起点角色（角色名 / id / 别名）：称呼、习惯、信息差属于这一方',
      to: '终点角色（角色名 / id / 别名）',
      kind: '关系类型：恋人 / 亲友 / 师徒 / 主仆 / 盟友 / 对手 / 仇敌 / 同门 / 上下级 / 利益交换 / 暧昧 / 单恋 / 陌生…（可自定）',
      closeness: '亲疏远近：疏远 / 一般 / 熟悉 / 亲近 / 亲密 / 生死之交',
      callName: '称呼：A 平时怎么称呼 B（当面、背地都行）',
      habit: 'A 面对 B 时的习惯：语气、小动作、下意识反应',
      intimacy: '亲密与信任：两人之间的亲密关系程度、信任底线、能不能托付秘密',
      dynamic: '相处与主导：谁主导谁迁就、地位差、吵架谁先低头',
      history: '渊源与共同经历：怎么认识的、一起扛过什么事、关键旧账',
      secret: '信息差与隐瞒：A 知道 B 什么秘密、或瞒着 B 什么',
      tension: '雷区与潜在矛盾：什么话题不能碰、什么情况下会翻脸',
      chapter: '关系定格章节：如 C115（标明这份关系状态定格在哪一章）',
      bidirectional: 'true = 同时建反向关系 B→A（kind 共用，反向称呼用 reverseCallName）',
      reverseCallName: '反向称呼：B 怎么叫 A（给了它就会同时建反向关系）',
      reverse: '反向单独给字段的对象，如 {"callName":"师父","habit":"…"}',
      remove: 'true = 删除 from→to 这条关系',
      relations: '批量：[{from,to,kind,callName,…}]，一次建多条',
    },
    run: async (ctx, a) => {
      if (!a || typeof a !== 'object') return bad('要给 from / to（或 relations 数组）')
      const batch = Array.isArray(a.relations) && a.relations.length ? a.relations : null
      const hasFrom = String(a.from ?? a.source ?? a.src ?? a.a ?? a.fromName ?? a['起点'] ?? a['起点角色'] ?? '').trim()
      if (!batch && !hasFrom) {
        return bad('要建关系至少给 from（起点角色）和 to（终点角色）；批量用 relations 数组。示例：{"from":"李星辞","to":"苏晚","kind":"恋人","callName":"晚晚"}')
      }
      let r
      try {
        r = relationGraph.upsertRelations(ctx.projectId, a)
      } catch (e) {
        return bad(`关系网没保存成：${e?.message || e}`)
      }
      const parts = []
      if (r.created) parts.push(`新建 ${r.created} 条`)
      if (r.updated) parts.push(`更新 ${r.updated} 条`)
      if (r.removed) parts.push(`删除 ${r.removed} 条`)
      const done = parts.length ? parts.join('、') : '没有变化'
      const total = relationGraph.readRelationGraph(ctx.projectId).edges.length
      if (r.errors.length) {
        const errText = r.errors.map((x) => `${x.from || '?'}→${x.to || '?'}：${x.message}`).join('；')
        if (!r.created && !r.updated && !r.removed) {
          return bad(`关系网没改成：${errText}`, { errors: r.errors, created: 0, updated: 0, removed: 0, total })
        }
        return ok(`关系网已更新（${done}；现有共 ${total} 条）；这几条没成：${errText}`, {
          errors: r.errors, created: r.created, updated: r.updated, removed: r.removed, total,
        })
      }
      return ok(`关系网已更新：${done}（现有共 ${total} 条关系）`, {
        created: r.created, updated: r.updated, removed: r.removed, total,
      })
    },
  },
]

/**
 * 记忆类工具 —— **两个模式都有**，各自读自己那份库（`ctx.mode` 决定）。
 *
 * 为什么不是「一个 remember 就够」：
 *  `remember` 写的是**项目手册**（prompts/agent-manual.md），那是"这一套流程怎么干"，
 *  跟着代码走、会进 git、是给人看的；而记忆是"我跟这个人合作过什么"，
 *  跟着人走、不进 git、是给下一轮的自己看的。两者寿命与读者都不同，混在一起会互相污染。
 *
 * 为什么不用向量检索：本机不一定有 embedding 服务，而记忆的查询都很短
 * （「之前定的画风」「记住这个路径」），字面 2-gram + 关键词加权反而更准，且结果确定。
 * 判据与算法细节见 core/memory.js 文件头。
 */
const MEMORY_TOOLS = [
  {
    name: 'memory_search',
    kind: 'read',
    label: '回忆（跨会话记忆）',
    desc:
      '在跨会话记忆里找东西。**每次开新项目、或者用户提到「之前」「上次」「我说过的」时先查这里** —— ' +
      '它记的是你跟这个人合作过的偏好、纠正、踩过的坑，不是这个项目的代码。' +
      '字面匹配没命中**不等于没记过**，只说明词不一样：换几个说法再试，或用 memory_list 看全部。' +
      '星图开着时还会顺带给出「沿关联扩散到、但字面没命中」的条目（spread）—— 那几条是别的项目里' +
      '真正相关的东西，值得看一眼再决定要不要继续查。',
    params: {
      query: '关键词，多给几个角度比给一句长话好（同义词、缩写、中英文都行）',
    },
    run: async (ctx, a) => {
      const q = String(a?.query ?? '').trim()
      if (!q) return bad('没给 query —— 要查什么？')

      // record:true —— 只有 Agent 真的查了才算「被用到」。设置页的搜索框不传，
      // 否则人在列表里随便点两下就把「冷数据」全部刷热，体检报告就废了。
      const r = memory.search(ctx.mode, q, { limit: 12, record: true })

      // 星图那一层：本地字面命中之外，沿关联扩散出来的条目。
      //
      // 为什么值得多这一跳：用户问「上次定的画风」时，本地 md 里可能只写着
      // 「水墨，别上饱和度」，而星图能把「画风」这条和「分镜参考图」那条连起来 ——
      // 那种相关是字面匹配永远给不出的。星图没开就静默跳过（这不是错误，
      // 它本来就是个可选的重活），也绝不让它拖慢检索：4 秒硬超时。
      let spread = []
      try {
        // 去重对象是**本地字面已经命中的那几条**，不是「本地库里全部」。
        // 星图命中里 uid 是它按内容算的哈希，label 才是 md frontmatter 里的 id，
        // 所以按 label 比（只比 uid 会漏，只比本地全库又会把真正有用的扩散全滤掉）。
        const shown = new Set(r.items.map((x) => x.id))
        const nb = await nebula.nebulaGet(ctx.mode, '/recall', { q, limit: 8, hops: 2 }, 4000)
        spread = (nb?.hits || [])
          .filter((h) => {
            const label = String(h.label || '').trim()
            const uid = String(h.uid || '').trim()
            if (!label && !uid) return false
            if (label && shown.has(label)) return false
            if (label && [...shown].some((id) => id.startsWith(label))) return false
            return true
          })
          .slice(0, 5)
          .map((h) => ({
            id: String(h.label || h.uid || ''),
            ws: h.ws,
            preview: clip(h.preview, 240),
            why: h.why,
          }))
      } catch {
        /* 星图没起 / 超时 / 库是空的 —— 都只意味着「这次没有扩散结果」 */
      }

      if (!r.items.length && !spread.length) return bad(r.note || '没找到')

      const head = r.items.length
        ? `本地找到 ${r.items.length} 条（库共 ${r.total} 条）`
        : '本地没命中'
      const tail = spread.length ? `，星图扩散到 ${spread.length} 条` : ''
      return ok(head + tail, {
        items: r.items.map((x) => ({
          id: x.id.slice(0, 8),
          level: x.level,
          topic: x.topic,
          injected: x.injected,
          content: clip(x.content, 600),
        })),
        spread: spread.length ? spread : undefined,
        hint:
          '要看某条的全文与完整 id：memory_get（按 id 取完整正文）或 memory_list（看全部）。改/删用 memory_update / memory_forget。' +
          (spread.length ? ' spread 里那几条是沿关联找到的、不在本地库的字面结果里 —— 它们来自别的项目，当参考，别当结论。' : ''),
      })
    },
  },
  {
    name: 'memory_list',
    kind: 'read',
    label: '看全部记忆',
    desc:
      '列出这个模式的全部记忆（按最近更新）。用于核对「到底记了什么」——' +
      '记忆是明文 md 文件，用户随时可能自己去翻，别记你不想让它被看见的东西。',
    params: { limit: '最多几条，默认 20' },
    run: async (ctx, a) => {
      const limit = Math.max(1, Math.min(100, Number(a?.limit) || 20))
      const all = memory.list(ctx.mode)
      if (!all.length) return ok('这个模式还没有任何记忆', { items: [] })
      return ok(`共 ${all.length} 条，列出前 ${Math.min(limit, all.length)} 条`, {
        items: all.slice(0, limit).map((x) => ({
          id: x.id.slice(0, 8),
          level: x.level,
          topic: x.topic,
          injected: x.injected,
          keywords: x.keywords,
          summary: memory.deriveSummary(x.content, 60),
          updatedAt: x.updatedAt,
        })),
      })
    },
  },
  {
    name: 'memory_get',
    kind: 'read',
    label: '取一条记忆的全文',
    desc:
      '按 id 取一条记忆的**完整正文**（不截断）。注入进系统提示的只有每条的第一行摘要（80 字），' +
      '正文要靠这个工具才能完整拿到 —— 想照着原文的措辞改设定、或者要把某条规则原文抄进别处时用它。' +
      'id 可以给 8 位前缀。',
    params: { id: '记忆 id（memory_search / memory_list 给的那个 8 位前缀够用）' },
    run: async (ctx, a) => {
      const id = resolveMemoryId(ctx.mode, a?.id)
      if (!id) return bad(`找不到这条记忆：${a?.id ?? '(空)'}。先用 memory_list 看一眼。`)
      const rec = memory.get(ctx.mode, id)
      if (!rec) return bad(`这条记忆读不出来了：${a?.id}。可能刚被删了。`)
      return ok(`记忆 ${rec.id.slice(0, 8)}（${rec.level}${rec.topic ? ' / ' + rec.topic : ''}）`, {
        id: rec.id.slice(0, 8),
        level: rec.level,
        topic: rec.topic,
        keywords: rec.keywords,
        injected: rec.injected,
        updatedAt: rec.updatedAt,
        content: rec.content,
      })
    },
  },
  {
    name: 'memory_save',
    kind: 'read', // 只往记忆目录写一个 md，不动项目数据、不花钱，所以不用停下等人点头
    label: '记一条（跨会话）',
    desc:
      '把「下次还用得上」的结论记下来，**写进去立刻生效、下一轮就在系统提示里**（如果你给了 injected）。' +
      '该记：用户的长期偏好与约定、他纠正过你的地方、跨会话仍然成立的坑与路径、判据。' +
      '不该记：本次任务的临时状态、没验证过的推测、能从代码或文档直接读到的事实（那类记「去哪查」）。' +
      '一条一件事；**关键词一定要给多角度**（同义词、缩写、中英文），否则将来搜不到它。',
    params: {
      content: '记忆正文。第一行会被当成摘要贴进每一轮的提示，所以要写得能独立看懂。',
      keywords: '关键词数组，多角度（同义词、缩写、中英文）',
      level: "global（换个项目还成立：偏好/习惯/环境知识）或 project（只对这个项目成立）",
      topic: '见闻 / 约定 / 坑 / 偏好 / 事实 / 判据 / 规则，可留空',
      injected: '是否每轮常驻。只给规则、长期约定、判据 —— 这类「没人想起来搜也必须生效」的。事实与案例留检索。',
    },
    run: async (ctx, a) => {
      const content = String(a?.content ?? '').trim()
      if (!content) return bad('没给 content')
      const keywords = Array.isArray(a?.keywords)
        ? a.keywords
        : String(a?.keywords ?? '')
            .split(/[,，、\s]+/)
            .filter(Boolean)
      try {
        const rec = memory.save(ctx.mode, {
          content,
          keywords,
          level: a?.level,
          topic: a?.topic,
          injected: a?.injected,
        })
        return ok(`记下了（${rec.injected ? '常驻，下一轮就在提示里' : '留检索'}）`, {
          id: rec.id.slice(0, 8),
          level: rec.level,
          keywords: rec.keywords,
        })
      } catch (e) {
        return bad(String(e?.message || e).slice(0, 200))
      }
    },
  },
  {
    name: 'memory_update',
    kind: 'text',
    label: '改一条记忆',
    desc:
      '改已有记忆的内容 / 关键词 / 是否常驻。发现某条与实际不符时用它修正（保持生效），' +
      '不要删了重写 —— 重写会丢掉它的 createdAt 与命中计数，而那正是判断「它还准不准」的依据。',
    params: {
      id: '记忆 id（memory_search / memory_list 返回的那个 8 位前缀够用，也可以给全长）',
      content: '新正文，不传则不改',
      keywords: '新关键词数组，不传则不改',
      injected: 'true / false，不传则不改',
      topic: '新主题，不传则不改',
    },
    run: async (ctx, a) => {
      const id = resolveMemoryId(ctx.mode, a?.id)
      if (!id) return bad(`找不到这条记忆：${a?.id}。先用 memory_list 看一眼。`)
      const patch = {}
      if (a?.content !== undefined) patch.content = String(a.content)
      if (a?.keywords !== undefined) {
        patch.keywords = Array.isArray(a.keywords)
          ? a.keywords
          : String(a.keywords)
              .split(/[,，、\s]+/)
              .filter(Boolean)
      }
      if (a?.injected !== undefined) patch.injected = a.injected
      if (a?.topic !== undefined) patch.topic = String(a.topic)
      try {
        const rec = memory.update(ctx.mode, id, patch)
        return ok('改好了', { id: rec.id.slice(0, 8), injected: rec.injected, keywords: rec.keywords })
      } catch (e) {
        return bad(String(e?.message || e).slice(0, 200))
      }
    },
  },
  {
    name: 'memory_forget',
    kind: 'text',
    label: '删一条记忆',
    desc:
      '删掉一条确认没用的记忆。**只在这个模式里生效**（另一个模式的库看不见也删不到）。' +
      '删了就是删了，没有回收站 —— 明文文件，误删只能重写。',
    params: { id: '记忆 id' },
    run: async (ctx, a) => {
      const id = resolveMemoryId(ctx.mode, a?.id)
      if (!id) return bad(`找不到这条记忆：${a?.id}`)
      try {
        memory.forget(ctx.mode, id)
        return ok('删掉了')
      } catch (e) {
        return bad(String(e?.message || e).slice(0, 200))
      }
    },
  },
  {
    name: 'memory_sweep',
    kind: 'read',
    label: '记忆体检（只诊断）',
    desc:
      '查记忆库的毛病：重复、超重、没给关键词（将来搜不到）、既没常驻也没被命中过（没人读）、' +
      '常驻占了多少预算。重复分两档：`dup` 是整段正文完全相同（真重复），' +
      '`nearDup` 是开头 120 字相同、正文不同（疑似，可能是同一条的两次写法）。' +
      '**只诊断不改** —— 要不要合并、删掉、补关键词由你判断，' +
      '因为两条看起来像重复的记忆，常常差在「当时为什么这么定」。',
    params: {},
    run: async (ctx) => {
      const s = memory.sweep(ctx.mode)
      const bits = [`共 ${s.total} 条，常驻 ${s.injected} 条，占预算 ${s.budget.used}/${s.budget.limit} 字符`]
      if (s.dup?.length) bits.push(`${s.dup.length} 组完全重复`)
      if (s.nearDup?.length) bits.push(`${s.nearDup.length} 组疑似重复（开头相同、正文不同）`)
      if (s.oversize?.length) bits.push(`${s.oversize.length} 条太长`)
      if (s.thin?.length) bits.push(`${s.thin.length} 条没关键词`)
      if (s.orphan?.length) bits.push(`${s.orphan.length} 条没人用过`)
      return ok(bits.join('，'), s)
    },
  },
]

/** 8 位前缀 → 全长 id（记忆 id 是 16 位 hex，工具里只显示前 8 位）。 */
function resolveMemoryId(mode, raw) {
  const key = String(raw ?? '').trim().toLowerCase()
  if (!key) return ''
  const all = memory.list(mode)
  const exact = all.find((x) => x.id === key)
  if (exact) return exact.id
  const hits = all.filter((x) => x.id.startsWith(key))
  return hits.length === 1 ? hits[0].id : ''
}

/**
 * 写 visualEn。
 *
 * 为什么不用官方那个 patchShotScript：它**故意**把 visualEn 丢掉（防止手改的值
 * 被下一次自动重生成盖掉，见 project-flow.js:619 附近）。但"改画面"正是 Agent
 * 最常干的活，所以这里显式直写，并且同步写进 script 最新版本的 data，
 * 免得界面读 script 时看到两份不一样的描述。
 */
async function writeVisualEn(projectId, shotId, en) {
  const p = await readProject(projectId)
  const s = (p.shots ?? []).find((x) => x.id === shotId)
  if (!s) throw new Error(`没有这一镜：${shotId}`)
  s.visualEn = en
  const v = s.script?.versions?.[(s.script.current ?? 1) - 1]
  if (v?.data) v.data.visualEn = en
  await writeProject(p)
  return true
}

// =================================================================== 外部 MCP + 参考实现方法论资产
/**
 * 这块是「接进来的外部能力」，跟上面管项目数据的工具分开：
 *
 *  · 参考实现（或任意 MCP 服务）**不搬源码**，走 core/mcp/servers.js 的短连接。
 *    列/读都是只读（kind:read）；mcp_call 会在外部系统里动手甚至跑它自己的
 *    Agent（可能花钱），所以标 gen —— step/auto 下一定停下来等人点头。
 *  · 参考实现的提示词/工作流资产归档在 vendor/methods/skills/（34 个 md）。
 *    它们描述的是参考实现自己的画布操作，本软件没有同名工具，所以**不放进
 *    SKILL_DIRS 让模型照抄**（会诱导它去调 getCanvas 这种我们表里没有的工具）；
 *    改成由 list_references / read_reference 按需取，读哪一篇由模型自己挑。
 */
/**
 * 配乐与音效（AnyAudio 引擎）。
 *
 * **只有短剧模式能看见**：写小说要的是字，不是配乐。小说模式那边人设里写十遍
 * 「不要作曲」都不如工具表里根本没有这一项 —— 这也是把它放进 DRAMA_ONLY 的
 * 唯一理由。
 *
 * 四个工具的分工刻意做得窄：
 *   audio_fonts / audio_instruments 只读「有什么能用」；
 *   music_render 要音符级乐谱（不给就报错，不猜调子）；
 *   sfx_render 合成环境音与动效（雨、风、脚步、门…）。
 * 没有「一键配乐」：那需要模型真会写旋律，而它不会 —— 编出来的调子比没有更糟。
 */
/**
 * 上下文压缩（两个模式都有）。
 *
 * 为什么 Agent 需要能主动碰这一层：压缩是自动发生的，而自动的东西最怕
 * 「它以为删了就等于没有」。所以给三个只读/可查的工具 —— 能看见压了几次、
 * 能把原文调回来、能在压缩块里搜。人问「刚才那章你怎么改的」时，
 * Agent 不至于只能说「我忘了」。
 */
const CONTEXT_TOOLS = [
  {
    name: 'context_status',
    kind: 'read',
    label: '看上下文压过几次',
    desc: '报当前项目压过几次、省了多少字、最近的压缩块有哪些。人问「你还记得前面吗」时先看这个。只列最近几块；更早的块用 context_search 找、context_expand 取。',
    params: { limit: '列最近多少块，默认 8，最多 30' },
    run: async (ctx, a) => {
      const st = compact.status(ctx.projectId)
      if (!st.count) return ok('还没压过（历史还在预算内）', { count: 0 })
      // 2026-12-26 实测：360 块的项目整包吐回 89,101 字，单条工具结果就直接超预算 → 下一轮立刻压缩。
      // 这里只给摘要级信息：总数 + 最近 limit 块；要更早的块用 context_search / context_expand。
      const limit = Math.min(30, Math.max(1, Number(a?.limit) || 8))
      const recent = st.items.slice(-limit)
      const dropped = st.droppedOriginals ? `，其中 ${st.droppedOriginals} 块原文已超出保留上限（只剩摘要）` : ''
      return ok(
        `压过 ${st.count} 次，省了 ${st.savedChars} 字${dropped}。下面只列最近 ${recent.length} 块；更早的块用 context_search 按词搜，或 context_expand({id:"..."}) 取。`,
        {
          count: st.count,
          savedChars: st.savedChars,
          lastAt: st.lastAt,
          droppedOriginals: st.droppedOriginals,
          blocks: recent,
        },
      )
    },
  },
  {
    name: 'tool_read',
    kind: 'read',
    label: '取回完整工具明细',
    desc: '工具结果末尾带 id=xxx 时，用它取回被省略的完整明细。这是无损存档的原文，不是被截断的坏 JSON。',
    params: { id: '工具结果里给的 id（前缀也行）' },
    run: async (ctx, a) => {
      const item = toolOutput.get(ctx.projectId, a?.id)
      if (!item) return bad(`没有这个明细：${a?.id ?? '(空)'}。工具结果末尾的 id 是 t 开头的。`)
      return ok(`明细 ${item.id}（${item.tool}，${item.chars} 字符）`, { id: item.id, text: item.text })
    },
  },
  {
    name: 'context_expand',
    kind: 'read',
    label: '把压掉的原文调回来',
    desc: '给压缩块 id（前缀也行），先返回这块的摘要 + 被压掉的条目清单（每条一行预览，不含全文）。要哪一条的原文再带 index 取（一次一条，单条最多 2 万字）。一次只取你要的那条，别把整块原文都塞回来。',
    params: { id: '压缩块 id，context_status 里能看到；写前几位也行', index: '可选：要取第几条原文（从 0 开始，见清单里的 i）。不填只回清单' },
    run: async (ctx, a) => {
      const b = compact.expand(ctx.projectId, a?.id)
      if (!b) return bad(`没有这个压缩块：${a?.id ?? '(空)'}。先 context_status 看有哪些。`)
      if (b.originalDropped) {
        return ok(
          `压缩块 ${b.id}：原文已超出保留上限，只剩摘要（${b.items} 条当时的内容）。` +
          '这段摘要你看不到逐字原文了 —— 想知道当时具体做了什么，就问导演，或者查更近的压缩块。',
          { id: b.id, at: b.at, digest: b.summary, original: [], originalDropped: true },
        )
      }
      // 2026-12-26 18:42–18:50 实测（车道 qvf8ji）：整块 summary+original 一次吐回 81,423 字，
      // 单条工具结果就吃掉 12 万预算的 2/3 → 下一轮立刻被压缩 → 摘要又说「原文可用 context_expand 调回」
      // → 模型再展开同一块 → 10 分钟压 8 次、原地打转。改成两步：先清单（每条一行预览），带 index 才取单条原文。
      const orig = Array.isArray(b.original) ? b.original : []
      const textOf = (m) => String(m?.feed || m?.text || '')
      const rawIdx = a?.index
      if (rawIdx !== undefined && rawIdx !== null && rawIdx !== '') {
        const i = Number(rawIdx)
        if (!Number.isInteger(i) || i < 0 || i >= orig.length) {
          return bad(`index 越界：这块共 ${orig.length} 条原文（0~${Math.max(0, orig.length - 1)}）。不带 index 先看清单。`)
        }
        const m = orig[i]
        const full = textOf(m)
        const MAX = 20000
        const text = full.length > MAX ? `${full.slice(0, MAX)}…（共 ${full.length} 字，已截到 ${MAX} 字）` : full
        return ok(`压缩块 ${b.id} 第 ${i} 条（${m?.tool || m?.role || '消息'}，${full.length} 字）`, {
          id: b.id,
          index: i,
          role: m?.role || '',
          tool: m?.tool || '',
          chars: full.length,
          truncated: full.length > MAX,
          text,
        })
      }
      const oneLine = (s) => {
        const t = String(s || '').replace(/\s+/g, ' ').trim()
        return t.length > 90 ? `${t.slice(0, 90)}…` : t
      }
      const items = orig.map((m, i) => {
        const s = textOf(m)
        return { i, role: m?.role || '', tool: m?.tool || '', chars: s.length, preview: oneLine(s) }
      })
      const total = items.reduce((n, it) => n + it.chars, 0)
      return ok(
        `压缩块 ${b.id}：${orig.length} 条原文（共 ${total} 字）。这里只给清单；要哪条原文再带 index 取：context_expand({id:"${b.id}", index:i})`,
        { id: b.id, at: b.at, digest: b.summary, chars: total, items },
      )
    },
  },
  {
    name: 'context_search',
    kind: 'read',
    label: '在压掉的历史里搜',
    desc: '在已压缩的历史里按字面搜（原文也在里面）。想找「前面提过的某个决定」时用，比 context_expand 逐块翻快。',
    params: { query: '要搜的词，短一点更好' },
    run: async (ctx, a) => {
      const q = String(a?.query ?? '').trim()
      if (!q) return bad('给个词再搜。')
      const hits = compact.search(ctx.projectId, q, { limit: 8 })
      if (!hits.length) return bad(`压缩记录里没有「${q}」。这不等于没发生过 —— 也可能它还在最近没被压的那几条里。`)
      return ok(`在压缩记录里找到 ${hits.length} 处`, { hits })
    },
  },
]

const AUDIO_TOOLS = [
  {
    name: 'audio_fonts',
    kind: 'read',
    label: '看有哪些音源',
    desc: '本机装了哪些 SoundFont（音源）。模型写乐谱前要确认至少有一个，否则渲染会直接报错。',
    params: {},
    run: async () => {
      const r = await audio.fonts()
      if (!r.items.length) {
        return bad('本机没有 SoundFont，配乐渲染不了。', {
          dir: r.dir,
          hint: '放一个 .sf2 到这个目录（GeneralUser GS 就够用），或者让用户在设置里装一个。',
        })
      }
      return ok(`装了 ${r.items.length} 个音源`, {
        dir: r.dir,
        fonts: r.items.map((f) => ({ name: f.name, path: f.path, mb: Math.round((f.bytes || 0) / 1048576) })),
      })
    },
  },
  {
    name: 'audio_instruments',
    kind: 'read',
    label: '看音源里有哪些乐器',
    desc: '列出音源里的乐器/音色名与 program 号。写乐谱时 instrument 一栏必须从这里点，点错了引擎会退到默认音色。',
    params: {
      query: { type: 'string', desc: '按名字过滤，例如 piano / string / 钢琴' },
      limit: { type: 'number', desc: '最多返回几条，默认 120' },
    },
    run: async (ctx, a) => {
      const r = await audio.instruments({ query: a.query, limit: Math.min(400, Number(a.limit) || 120) })
      return ok(`${r.items.length} 个音色（${r.bank}）`, {
        bank: r.bank,
        items: r.items.map((x) => ({ name: x.name, program: x.program, drums: x.drums })),
        hint: '鼓组：tracks 里写 drums:true 并把 instrument 写成 kit 名。',
      })
    },
  },
  {
    name: 'music_render',
    kind: 'gen',
    label: '按乐谱渲染音乐',
    desc: '给一段音符级乐谱，渲染成 WAV 存进项目的 sounds/。乐谱必须自己写：每轨给 instrument 与 notes（[起始秒, 时长, 音高, 力度]）。不知道怎么写就先 read_manual({topic:"配乐"}) 或读 skill anyaudio-scoring。',
    params: {
      score: { type: 'object', desc: '乐谱：{ title, tracks:[{ name, instrument, gainDb?, drums?, notes:[[秒,时长,音高,力度],…] }], automation? }' },
      name: { type: 'string', desc: '文件名前缀（会存成 sounds/<name>-时间戳.wav）' },
      font: { type: 'string', desc: '音源路径；不给就用本机第一个' },
      peakDb: { type: 'number', desc: '归一化峰值 dB，默认 -3' },
      durationSec: { type: 'number', desc: '强制总长；不给就按最后一个音符加尾巴' },
    },
    run: async (ctx, a) => {
      const score = a.score && typeof a.score === 'object' ? a.score : null
      if (!score) return bad('没给乐谱。至少要有 tracks 数组，每轨给 instrument 与 notes。')
      const r = await audio.renderMusic({
        projectId: ctx.projectId,
        score,
        name: a.name || 'music',
        font: a.font || '',
        peakDb: Number.isFinite(Number(a.peakDb)) ? Number(a.peakDb) : -3,
        durationSec: Number.isFinite(Number(a.durationSec)) ? Number(a.durationSec) : undefined,
      })
      const tracks = r.tracks.map((x) => `${x.name}(${x.notes} 音)`).join('、')
      return ok(`配乐好了：${r.seconds.toFixed(1)} 秒，${tracks}`, {
        file: r.file,
        seconds: r.seconds,
        peakDb: r.peakDb,
        bank: r.bank,
        warnings: r.warnings,
      })
    },
  },
  {
    name: 'sfx_render',
    kind: 'gen',
    label: '合成一个音效',
    desc: '合成环境音或动效（雨、风、火、脚步、石子、门、钟、鼓、上升音、心跳、雷）。短剧里先看有没有真素材，没有再合成 —— 合成音有电子味。',
    params: {
      type: { type: 'string', desc: '音效类型：wind/rain/water/fire/birds/footsteps/stones/whoosh/impact/bell/gong/drum/riser/heartbeat/thunder' },
      seconds: { type: 'number', desc: '时长，默认 2 秒' },
      name: { type: 'string', desc: '文件名前缀' },
      seed: { type: 'number', desc: '换一个 seed 就是另一段同类音' },
      gainDb: { type: 'number', desc: '增益，默认 0' },
    },
    run: async (ctx, a) => {
      const r = await audio.renderSfx({
        projectId: ctx.projectId,
        type: a.type,
        seconds: a.seconds,
        name: a.name || a.type || 'sfx',
        seed: a.seed,
        gainDb: a.gainDb,
      })
      return ok(`音效好了：${r.type}，${r.seconds} 秒`, { file: r.file, type: r.type, seconds: r.seconds })
    },
  },
  {
    name: 'audio_list',
    kind: 'read',
    label: '看项目里已有的音频',
    desc: '列出项目 sounds/ 下已经出好的配乐与音效。剪辑前先看这个，别重复出同一段。',
    params: {},
    run: async (ctx) => {
      const r = audio.listSounds(ctx.projectId)
      if (!r.items.length) {
        return ok('项目里还没有音频（sounds/ 是空的）', { dir: r.dir })
      }
      return ok(`${r.items.length} 个音频`, {
        dir: r.dir,
        items: r.items.map((x) => ({ name: x.name, kb: Math.round((x.bytes || 0) / 1024) })),
      })
    },
  },
  // ---------------------------------------------------------------- 音乐通道（三家本机模型）
  {
    name: 'music_models',
    kind: 'read',
    label: '看本机音乐模型',
    desc: '列出本机三个音乐模型通道（ACE-Step 1.5 XL / YuE2-3B / MusicGen Large）：哪个在跑、有哪些模型、能不能唱人声、最长多少秒。出歌前先看这里。',
    params: {},
    run: async () => {
      const list = await music.listProviders()
      return ok(`${list.filter((x) => x.online).length}/${list.length} 个音乐服务在线`, {
        providers: list.map((x) => ({
          id: x.id, label: x.label, online: x.online, model: x.model, models: x.models.slice(0, 12),
          vocals: x.supportsVocals, maxDuration: x.maxDuration, detail: x.detail,
        })),
        hint: '没在跑的服务不用手动开：music_generate 会自动拉起当前选中的通道（一次只能起一个）。',
      })
    },
  },
  {
    name: 'music_generate',
    kind: 'gen',
    label: '生成一首音乐',
    desc: '用本机音乐模型生成一首歌/一段配乐，存进项目的 music/（左栏「音乐」页能直接播放、看歌词与乐谱）。ACE-Step 与 YuE2 能唱人声（给 lyrics，或留空让模型写）；MusicGen 只出纯器乐（最长 30 秒）。慢、占显存，跑之前会停下来问人。',
    params: {
      prompt: '音乐描述：风格 / 情绪 / 乐器 / 场景，例如「雨夜古风，琵琶与箫，忧伤舒缓，女声吟唱」',
      style: '可选，曲风标签（英文更稳）：Chinese indie pop, soft female vocal, 96 BPM, piano',
      lyrics: '可选，歌词（[Verse]/[Chorus] 分段）；留空让模型自己写；纯器乐勾 instrumental 或不传',
      duration: '时长（秒）；ACE/YuE 10–600，MusicGen 最长 30，默认 30',
      provider: '可选：ace-step / yue2 / musicgen；不传用设置里选中的通道',
      model: '可选：权重名；不传用通道当前模型',
      instrumental: 'true = 纯器乐不要人声（MusicGen 自动如此）',
      name: '可选，给这首歌起个名字（也用作文件名）',
      seed: '可选，固定随机种子（同 seed + 同描述可复现）',
    },
    run: async (ctx, a) => {
      const cfg = loadConfig()
      const providerId = String(a.provider || cfg?.music?.active || 'ace-step')
      const prompt = String(a.prompt || a.style || '').trim()
      if (!prompt) return bad('没给 prompt：至少写一句音乐描述')
      const r = await music.generate({
        projectId: ctx.projectId,
        providerId,
        prompt,
        style: a.style || '',
        lyrics: a.lyrics || '',
        duration: Number.isFinite(Number(a.duration)) ? Number(a.duration) : Number(cfg?.music?.duration) || 30,
        model: a.model || '',
        seed: Number.isFinite(Number(a.seed)) ? Number(a.seed) : -1,
        instrumental: Boolean(a.instrumental),
        name: a.name || '',
        onProgress: (e) => { try { ctx?.onProgress?.(e) } catch { /* 界面不在也别炸 */ } },
      })
      return ok(`音乐好了：${r.title}（${r.providerId} · ${r.duration} 秒）`, {
        id: r.id,
        file: r.file,
        title: r.title,
        providerId: r.providerId,
        model: r.model,
        duration: r.duration,
        ext: r.ext,
        bytes: r.bytes,
        hint: '去左栏「音乐」页能直接播放；下载/删除也在那里。',
      })
    },
  },
  {
    name: 'music_list',
    kind: 'read',
    label: '看项目里已有的音乐',
    desc: '列出项目 music/ 下已经生成好的音乐（标题、通道、模型、时长、时间）。要配乐前先看这个，别重复出同一首。',
    params: {},
    run: async (ctx) => {
      const items = music.listMusic(ctx.projectId)
      if (!items.length) return ok('项目里还没有音乐（music/ 是空的）', { items: [] })
      return ok(`${items.length} 首音乐`, {
        items: items.map((x) => ({
          id: x.id, title: x.title, providerId: x.providerId, model: x.model,
          duration: x.duration, ext: x.ext, kb: Math.round((x.bytes || 0) / 1024),
          createdAt: x.createdAt,
        })),
      })
    },
  },
]

const VENDOR_SKILLS = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'vendor', 'methods', 'skills',
)

/** 把相对路径锁在 vendor/methods/skills 里，挡掉 ../ 目录穿越。 */
function resolveRef(rel) {
  const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '')
  const abs = path.resolve(VENDOR_SKILLS, clean)
  if (abs !== VENDOR_SKILLS && !abs.startsWith(VENDOR_SKILLS + path.sep)) {
    throw new Error('这个路径不在资产目录里')
  }
  return abs
}

/** 递归列 vendor 下所有 .md，返回相对路径（正斜杠）。 */
async function walkMd(dir, base = '') {
  let entries = []
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const out = []
  for (const e of entries) {
    const rel = base ? `${base}/${e.name}` : e.name
    if (e.isDirectory()) out.push(...(await walkMd(path.join(dir, e.name), rel)))
    else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) out.push(rel)
  }
  return out
}

const MCP_TOOLS = [
  {
    name: 'mcp_servers',
    kind: 'read',
    label: '看接了哪些外部 MCP 服务',
    desc: '列出配置好的外部 MCP 服务（ 参考实现本地画布等），含 id / 名称 / 地址 / 有没有填凭证。想借外部工具干活前先看这里，拿到 id 再用 mcp_tools。凭证不会回显。',
    params: {},
    run: async (ctx) => {
      const list = listEnabledServers(ctx?.mode || "drama")
      if (!list.length) {
        return bad('这个模式下没有启用的 MCP 服务。要么用户在 设置 → MCP 里全关了，要么本来就没接。')
      }
      return ok(`接了 ${list.length} 个外部服务`, {
        servers: list.map((s) => ({ id: s.id, name: s.name, kind: s.kind, transport: s.transport, url: s.url || '', hasToken: s.hasToken, enabled: s.enabled })),
      })
    },
  },
  {
    name: 'mcp_tools',
    kind: 'read',
    label: '看某台 MCP 服务有哪些工具',
    desc: '连上某台外部 MCP 服务，列出它提供的工具名和说明。 参考实现常见：getAppState / listAppOperations / appOperation / runAgent / workspaceFiles / getDocument / writeDocument。拿到工具名和说明后，再用 mcp_call 调。',
    params: { id: '服务器 id，例如 toonflow' },
    run: async (ctx, a) => {
      const id = String(a?.id ?? '').trim()
      if (!id) return bad('要给服务器 id，先 mcp_servers')
      try {
        const tools = await serverTools(id, ctx?.mode || "drama")
        return ok(`${id} 提供 ${tools.length} 个工具`, { tools })
      } catch (e) {
        return bad(String(e?.message || e))
      }
    },
  },
  {
    name: 'mcp_call',
    kind: 'gen',
    label: '调外部 MCP 服务的一个工具',
    desc: '把 args 原样透传给外部 MCP 服务的一个工具。 参考实现的业务工具形状是 {target:{connectionId,directory,canvasId},args:{...}}，按 mcp_tools 里读到的说明自己拼。这会在外部系统里动手，可能改画布/写文档/跑它自己的 Agent，所以跑之前会问人。',
    params: { id: '服务器 id', tool: '工具名（跟 mcp_tools 里逐字一致）', args: '传给工具的参数对象，例如 {"target":{...},"args":{...}}' },
    run: async (ctx, a) => {
      const id = String(a?.id ?? '').trim()
      const tool = String(a?.tool ?? '').trim()
      if (!id || !tool) return bad('要给 id 和 tool 两个参数')
      try {
        const r = await serverCall(id, tool, a?.args ?? {}, ctx?.mode || "drama")
        return ok(`${id} · ${tool} 已返回`, { result: r })
      } catch (e) {
        return bad(String(e?.message || e))
      }
    },
  },
  {
    name: 'mcp_resources',
    kind: 'read',
    label: '看某台 MCP 服务有哪些资源',
    desc: '列外部 MCP 服务的资源（ 参考实现用 toonflow://skills/... 暴露 skill 文档）。拿到 uri 后用 mcp_read 读正文。',
    params: { id: '服务器 id' },
    run: async (ctx, a) => {
      const id = String(a?.id ?? '').trim()
      if (!id) return bad('要给服务器 id')
      try {
        const resources = await serverResources(id, ctx?.mode || "drama")
        return ok(`${id} 有 ${resources.length} 个资源`, { resources })
      } catch (e) {
        return bad(String(e?.message || e))
      }
    },
  },
  {
    name: 'mcp_read',
    kind: 'read',
    label: '读外部 MCP 服务的一个资源',
    desc: '按 uri 读一个外部 MCP 资源的正文，例如 toonflow://skills/... 。',
    params: { id: '服务器 id', uri: '资源 uri' },
    run: async (ctx, a) => {
      const id = String(a?.id ?? '').trim()
      const uri = String(a?.uri ?? '').trim()
      if (!id || !uri) return bad('要给 id 和 uri')
      try {
        const text = await serverRead(id, uri, ctx?.mode || "drama")
        return ok(`读到资源 ${uri}`, { text: clip(text, 12000) })
      } catch (e) {
        return bad(String(e?.message || e))
      }
    },
  },
  {
    name: 'list_references',
    kind: 'read',
    label: '看方法论文档清单',
    desc: '列出随软件分发的方法论文档（编剧/改编/画风/分镜/图像与视频提示词/画布执行等）。想按某套成熟方法干活，先用这个看有哪些文件，再 read_reference 读具体那篇。',
    params: {},
    run: async () => {
      const files = await walkMd(VENDOR_SKILLS)
      if (!files.length) return bad('没找到方法论文档（资产目录为空）')
      return ok(`有 ${files.length} 篇方法论文档`, { files })
    },
  },
  {
    name: 'read_reference',
    kind: 'read',
    label: '读一篇方法论文档',
    desc: '读 vendor/methods/skills/ 下某一篇 md 的正文（路径写相对路径，例如 workflow/references/methods/storyDevelopment.md 或 v118workflow/references/knowledge/visualStyles.md）。名字不确定就先 list_references。正文会截到 16000 字。',
    params: { path: '相对 vendor/methods/skills/ 的路径，例如 workflow/SKILL.md' },
    run: async (ctx, a) => {
      const rel = String(a?.path ?? a?.name ?? '').trim()
      if (!rel) return bad('要给相对路径，例如 read_reference({path:"workflow/references/methods/visualDesign.md"})')
      try {
        const abs = resolveRef(rel)
        const text = await fs.readFile(abs, 'utf8')
        const body = text.length > 16000 ? `${text.slice(0, 16000)}\n\n（正文共 ${text.length} 字，这里截到 16000 字）` : text
        return ok(`参考 · ${rel}（${text.length} 字）`, { path: rel, text: body })
      } catch (e) {
        return bad(String(e?.message || e))
      }
    },
  },
]

// =================================================================== 本轮融合能力（3 个元工具）
/**
 * 7 类能力（阶段 checkpoint/任务中心、跨集身份库、review-repair、Skill 包、
 * 图池择优、情绪配音、风格参数、轨迹/gen-log）全在 core/flow/bridge.js 的
 * flowCall(action, payload)。这里不铺开成 38 个工具（会把每轮工具表撑爆、烧 token），
 * 收成 3 个元工具：describe / read / stage。
 *
 * 硬分档（对着用户「不要动我的余额」）：
 *   · flow_read   只放行 FLOW_ACTIONS 里 kind==='read' 的动作 —— step/auto 下随时跑。
 *   · flow_stage  只放行 kind==='local-write' 的动作 —— 标 text，step 下停下问人。
 *     两个集合互斥，本地写动作绝不能从 read 口子溜过去跳过停等。
 *   · 所有动作零模型零网络；唯一写项目 JSON 的 applyStyle 也不出图出片。
 * 允许清单从 bridge.js 的 FLOW_ACTIONS 动态算，加能力不用回来改这里。
 */
const FLOW_READ_ACTIONS = new Set(FLOW_ACTIONS.filter((a) => a.kind === 'read').map((a) => a.action))
const FLOW_WRITE_ACTIONS = new Set(FLOW_ACTIONS.filter((a) => a.kind === 'local-write').map((a) => a.action))
const FLOW_READ_LIST = [...FLOW_READ_ACTIONS].join(' / ')
const FLOW_WRITE_LIST = [...FLOW_WRITE_ACTIONS].join(' / ')
// kind==='gen' 的动作：真跑本地模型。只能从 flow_gen 走，且 flow_gen 自己是 gen，
// 所以 step/auto 模式下一定会停下来问人 —— 与 gen_shot_image 那些同档。
const FLOW_GEN_ACTIONS = new Set(FLOW_ACTIONS.filter((a) => a.kind === 'gen').map((a) => a.action))
const FLOW_GEN_LIST = [...FLOW_GEN_ACTIONS].join(' / ')

const FLOW_TOOLS = [
  {
    name: 'flow_describe',
    kind: 'read',
    label: '看本软件有哪些本地能力',
    desc: '列出任务中心/身份库/审片自检/Skill 包/图池/风格/配音/轨迹等全部能力名、说明，以及 11 个制作阶段。不确定有哪些能力或动作名就先调它。',
    params: {},
    run: async () => {
      const r = await flowBridgeCall('describe', {})
      return ok(`${r.actions.length} 个能力 · ${r.stages.length} 个阶段`, r)
    },
  },
  {
    name: 'flow_read',
    kind: 'read',
    label: '用一项本地只读能力',
    desc: `调一个只读能力，结果当参考。action 可选：${FLOW_READ_LIST}。projectId 会自动带上，通常只要给 action 和 payload 里业务参数（如 shots / library / text / line / params / shots）。例如审分镜 flow_read({action:"reviewShots",payload:{shots:[...]}})，查身份冲突 flow_read({action:"identityLibrary",payload:{}})。零模型、零网络、零余额。`,
    params: { action: '能力名，见上面清单或 flow_describe', payload: '该能力的参数对象；projectId 会自动补' },
    run: async (ctx, a) => {
      const action = String(a?.action ?? '').trim()
      if (!FLOW_READ_ACTIONS.has(action)) return bad(`flow_read 只能调只读能力。${action ? `"${action}" 不是只读动作` : '没给 action'}；写动作用 flow_stage，清单用 flow_describe`)
      const payload = { ...(a?.payload && typeof a.payload === 'object' ? a.payload : {}), projectId: a?.payload?.projectId ?? ctx?.projectId ?? '' }
      try {
        const r = await flowBridgeCall(action, payload)
        return ok(`${action} 完成`, r)
      } catch (e) {
        return bad(String(e?.message || e))
      }
    },
  },
  {
    name: 'flow_stage',
    kind: 'text',
    label: '推进/修改本地制作状态',
    desc: `调一个本地写能力（改的是本地 .tasks 断点 / 项目 JSON / skills 目录，不出图不出片不花钱）。action 可选：${FLOW_WRITE_LIST}。projectId 自动带。例如记账 flow_stage({action:"completeStage",payload:{runId,stage}})，续跑 flow_stage({action:"resumeRun",payload:{runId}})，套风格 flow_stage({action:"applyStyle",payload:{params:{artStyle:"赛璐璐"}}})，装 Skill 包 flow_stage({action:"importSkillPack",payload:{text}})。step 模式下会停下来给人确认。`,
    params: { action: '能力名，见上面清单或 flow_describe', payload: '该能力的参数对象；projectId 会自动补' },
    run: async (ctx, a) => {
      const action = String(a?.action ?? '').trim()
      if (!FLOW_WRITE_ACTIONS.has(action)) return bad(`flow_stage 只调本地写能力。${action ? `"${action}" 不是写动作` : '没给 action'}；只读动作用 flow_read，清单用 flow_describe`)
      const payload = { ...(a?.payload && typeof a.payload === 'object' ? a.payload : {}), projectId: a?.payload?.projectId ?? ctx?.projectId ?? '' }
      try {
        const r = await flowBridgeCall(action, payload)
        return ok(`${action} 完成`, r)
      } catch (e) {
        return bad(String(e?.message || e))
      }
    },
  },
  {
    name: 'flow_gen',
    kind: 'gen',
    label: '用本地 ComyFlash 引擎出图/出片',
    desc: `调一个本地引擎生成能力（真跑模型，不出网、不花钱，但慢：一张图约 3 分钟、一段 5 秒视频约 3-6 分钟）。action 可选：${FLOW_GEN_LIST}。projectId 自动带。典型用法：先 flow_read({action:"comyflashTones"}) 看引擎有哪些 Tone 与模型是否就绪；再 flow_gen({action:"comyflashImage",payload:{prompt,width,height}})；再 flow_gen({action:"comyflashVideo",payload:{prompt,imageFile,duration,providerId:"comyflash-video-ltx"}}) —— providerId 传 "comyflash-video-ltx" 才会带音轨。返回落盘路径，不写项目；要写进分镜请接着用 gen_shot_image / gen_shot_video。跑之前会停下来问人。`,
    params: { action: '能力名，见上面清单', payload: '该能力的参数对象；projectId 会自动补' },
    run: async (ctx, a) => {
      const action = String(a?.action ?? '').trim()
      if (!FLOW_GEN_ACTIONS.has(action)) return bad(`flow_gen 只调本地生成能力。${action ? `"${action}" 不是 gen 动作` : '没给 action'}；只读用 flow_read，本地写用 flow_stage，清单用 flow_describe`)
      const payload = { ...(a?.payload && typeof a.payload === 'object' ? a.payload : {}), projectId: a?.payload?.projectId ?? ctx?.projectId ?? '' }
      try {
        const r = await flowBridgeCall(action, payload)
        return ok(`${action} 完成`, r)
      } catch (e) {
        return bad(String(e?.message || e))
      }
    },
  },
]

// =================================================================== 章板（中栏画布模式）

/**
 * 章板 = 中栏「画布模式」，一章一块板，写 <project>/board.json。
 * 它跟「项目画布」（独立窗口，写 canvas.json）是两套东西，这里只管章板。
 *
 * 用户在板上能做的每一件事，这里都有对应：
 *   看   —— board_view
 *   摆   —— board_act 的 move / tidy / group / duplicate / remove / clean
 *   连   —— board_act 的 connect / disconnect
 *   导入 —— board_act 的 addSource（角色/台词/分镜）/ addBound（已有图/视频/音频）/ reseed
 *   生成 —— board_gen（按卡片连线算出的 shotId + refs 真出图/出视频/配音）
 *
 * 生成分支与 main.js 的 board:gen 逐字一致（含出图前闸门、refs 透传），
 * 否则「板上连了角色卡」这件事在 Agent 手里就白连了。
 */

const GEN_KIND_LABEL = { image: '图片', video: '视频', audio: '音频' }
const SRC_KIND_LABEL = { character: '角色', line: '台词', shot: '分镜' }

/** 解析章节参数 → chapterId。没给就用第一章。 */
async function chapterIdOf(ctx, key) {
  const p = await readProject(ctx.projectId)
  const ch = pickChapter(p, key)
  return ch ? String(ch.id) : ''
}

/**
 * 把板压成一小段给模型看：卡太多时必须截断，否则上下文直接爆。
 *
 * 截断**不能按原顺序切前 N 张** —— 板上的卡是「角色 → 分镜 → 台词 → 图片 → 视频」排下来的，
 * 一章四百多张时前 60 张全是角色和分镜，生成卡一张都看不见，
 * 于是模型永远拿不到 image:/video: 的 id，board_gen 直接没法用。
 * 所以按种类分额度：生成卡每类必给，素材卡按剩余预算摊。
 */
function boardBrief(d, cap = 60) {
  const chapter = d?.chapter ?? { nodes: [], edges: [] }
  const nodes = Array.isArray(chapter.nodes) ? chapter.nodes : []
  const edges = Array.isArray(chapter.edges) ? chapter.edges : []
  const byKind = {}
  for (const n of nodes) byKind[n.kind] = (byKind[n.kind] || 0) + 1

  // 每类先保底 8 张（生成卡再多给一点：那才是要动手的对象），超出 cap 再按比例压。
  const GEN = new Set(['image', 'video', 'audio'])
  const quota = {}
  let floor = 0
  for (const k of Object.keys(byKind)) {
    quota[k] = Math.min(byKind[k], GEN.has(k) ? 12 : 8)
    floor += quota[k]
  }
  if (floor > cap) {
    const scale = cap / floor
    for (const k of Object.keys(quota)) quota[k] = Math.max(1, Math.floor(quota[k] * scale))
  }
  // 按种类轮流取，让每类的代表都能挤进来（而不是某一类吃满）。
  const taken = {}
  const picked = []
  let progress = true
  while (picked.length < cap && progress) {
    progress = false
    for (const n of nodes) {
      if (picked.length >= cap) break
      const k = n.kind
      taken[k] = taken[k] || 0
      if (taken[k] >= (quota[k] ?? 0)) continue
      taken[k] += 1
      picked.push(n)
      progress = true
    }
  }
  // 配额轮完还有空位（总数没到 cap）：把剩下的按原顺序补满，别白留预算。
  if (picked.length < cap) {
    const seen = new Set(picked.map((n) => n.id))
    for (const n of nodes) {
      if (picked.length >= cap) break
      if (seen.has(n.id)) continue
      picked.push(n)
    }
  }
  const cards = picked.map((n) => ({
    id: n.id,
    kind: n.kind,
    title: clip(n.title, 60),
    x: Math.round(Number(n.x) || 0),
    y: Math.round(Number(n.y) || 0),
    ...(n.shotId ? { shotId: n.shotId } : {}),
    ...(Array.isArray(n.refs) && n.refs.length ? { refs: n.refs.slice(0, 8) } : {}),
    ...(Number.isFinite(Number(n.lineIndex)) ? { lineIndex: Number(n.lineIndex) } : {}),
  }))
  const lines = edges.slice(0, cap * 2).map((e) => `${e.from} → ${e.to}`)
  const gens = nodes.filter((n) => GEN.has(n.kind))
  return {
    chapterId: d?.chapterId || chapter.id || '',
    counts: byKind,
    cards,
    cardsShown: cards.length,
    cardsTotal: nodes.length,
    edges: lines,
    edgesShown: lines.length,
    edgesTotal: edges.length,
    genCards: gens.length,
    viewport: chapter.viewport || null,
  }
}

const BOARD_ACTIONS = [
  'move', 'connect', 'disconnect', 'remove', 'clean',
  'addGen', 'addSource', 'addBound', 'saveViewport',
  'undo', 'redo', 'group', 'groupMerge', 'ungroup', 'moveGroup',
  'duplicate', 'copy', 'paste', 'tidy', 'search', 'history',
]

const BOARD_TOOLS = [
  {
    name: 'board_view',
    kind: 'read',
    label: '看这一章的画板',
    desc: '读中栏「画布模式」里这一章的板：有哪些卡（角色/台词/分镜/图片/视频/音频）、各自的 id 与坐标、卡片之间连了什么线、哪些生成卡已经能点了。**动板之前先看它** —— board_act 的 cardId / from / to 都要用这里返回的 id（形如 `shot:C01-S01`、`character:沈月`、`image:3`）。卡很多时只列前 60 张，看 counts 和 cardsTotal 判断总量。',
    params: { chapter: '章节，可给章名、章 id 或章名里的几个字；不传就是第一章' },
    run: async (ctx, a) => {
      const cid = await chapterIdOf(ctx, a.chapter)
      if (!cid) return bad(`找不到这一章：${a.chapter}`)
      const d = await boardLoad(ctx.projectId, cid)
      const brief = boardBrief(d)
      return ok(
        `${cid} 的板：${brief.cardsTotal} 张卡 / ${brief.edgesTotal} 条线（生成卡 ${brief.genCards} 张）`,
        brief,
      )
    },
  },
  {
    name: 'board_act',
    kind: 'text',
    label: '动手改画板（摆位/连线/导入/整理）',
    desc: `改这一章的板。action 可选：${BOARD_ACTIONS.join(' / ')}。
常用：
· move —— 挪卡，给 cardId + x + y（tidy 能一键排版，不用手算坐标）
· connect —— 连线，给 from + to。**连线就是绑定**：把角色卡连到图片卡上，那张图就会带这个角色的参考；把分镜卡连到图片卡上，这张卡才知道自己出哪一镜
· disconnect —— 删线，给 edgeId
· addGen —— 造一张空白生成卡，给 kind（image / video / audio），可选 x / y
· addSource —— 从资产库导入素材卡，给 kind（character / line / shot）+ ref（角色名 / 台词 ref / 镜号）
· addBound —— 把项目里已经出好的东西摆上板，给 kind（image / video / audio）+ ref（文件名或 ref）
· remove —— 删卡（cardId 或 cardIds）；clean —— 一键收走所有素材卡只留生成卡
· tidy —— 素材在左、产物在右重排；duplicate / copy / paste / group / groupMerge / ungroup / moveGroup
· undo / redo / history —— 撤销栈；search —— 按标题找卡（给 query，只回命中 id）
· saveViewport —— 记视角（不算编辑）
导入完想按项目重铺整块板用 board_reseed。`,
    params: {
      chapter: '章节，可给章名或章 id；不传就是第一章',
      action: `要做的动作，见上面清单`,
      cardId: '单张卡 id（move / remove 用）',
      cardIds: '多张卡 id 数组（remove / group / duplicate / copy 用）',
      from: '连线起点卡 id',
      to: '连线终点卡 id',
      edgeId: '要删的线 id（disconnect 用）',
      kind: '卡类型：image / video / audio（addGen、addBound）或 character / line / shot（addSource）',
      ref: '资产标识：角色名 / 台词 ref / 镜号 / 文件名（addSource、addBound 用）',
      title: '卡上显示的标题，不给就按资产自动取（addSource、addBound 可省）',
      shotId: '这张卡属于哪一镜（addBound 可省，默认用 ref）',
      lineIndex: '第几句台词（addBound 导入音频时用）',
      query: '搜索关键词（search 用）',
      x: '坐标 x（move / addGen / addSource 用，可省）',
      y: '坐标 y（同上）',
      dx: '横向偏移（moveGroup / duplicate / paste 用）',
      dy: '纵向偏移（同上）',
      group: '组 id（moveGroup 用）',
    },
    run: async (ctx, a) => {
      const action = String(a?.action ?? '').trim()
      if (!BOARD_ACTIONS.includes(action)) {
        return bad(`board_act 不认这个动作：${action || '(空)'}。可选：${BOARD_ACTIONS.join(' / ')}`)
      }
      const cid = await chapterIdOf(ctx, a.chapter)
      if (!cid) return bad(`找不到这一章：${a.chapter}`)
      const payload = {
        action,
        chapterId: cid,
        cardId: a.cardId,
        cardIds: a.cardIds,
        from: a.from,
        to: a.to,
        edgeId: a.edgeId,
        kind: a.kind,
        ref: a.ref,
        title: a.title,
        shotId: a.shotId,
        lineIndex: a.lineIndex,
        query: a.query,
        x: a.x,
        y: a.y,
        dx: a.dx,
        dy: a.dy,
        group: a.group,
        clip: a.clip,
      }
      for (const k of Object.keys(payload)) if (payload[k] === undefined) delete payload[k]
      const r = await boardAct(ctx.projectId, payload)
      if (r?.ok === false) return bad(`${action} 没成：${r.say || r.code || '被拒了'}`)
      const extra = {}
      if (r?.cardId) extra.cardId = r.cardId
      if (Array.isArray(r?.cardIds) && r.cardIds.length) extra.cardIds = r.cardIds
      if (r?.clip) extra.clip = r.clip
      if (Array.isArray(r?.hits)) extra.hits = r.hits.slice(0, 40)
      if (r?.group) extra.group = r.group
      // 撤销栈深度：undo/redo 回 undoDepth+redoDepth，history 回 undo+redo，两种都收。
      const undo = Number(r?.undoDepth ?? r?.undo)
      const redo = Number(r?.redoDepth ?? r?.redo)
      if (Number.isFinite(undo)) extra.undoDepth = undo
      if (Number.isFinite(redo)) extra.redoDepth = redo
      if (r?.chapter) {
        extra.cards = Array.isArray(r.chapter.nodes) ? r.chapter.nodes.length : 0
        extra.edges = Array.isArray(r.chapter.edges) ? r.chapter.edges.length : 0
      }
      const say = String(r?.say || '').trim()
      const tail = action === 'history' && !say
        ? `还能撤销 ${extra.undoDepth ?? 0} 步、重做 ${extra.redoDepth ?? 0} 步`
        : say || '做完了'
      return ok(`${action}：${tail}`, extra)
    },
  },
  {
    name: 'board_reseed',
    kind: 'text',
    label: '按项目重新铺这一章的板',
    desc: '按当前项目重算这一章的初始卡片（角色 / 台词 / 分镜），用户摆过的位置和所有生成卡都保留。板被改乱了、或者大纲改完想重铺，用这个。',
    params: { chapter: '章节，可给章名或章 id；不传就是第一章' },
    run: async (ctx, a) => {
      const cid = await chapterIdOf(ctx, a.chapter)
      if (!cid) return bad(`找不到这一章：${a.chapter}`)
      const r = await boardReseed(ctx.projectId, cid)
      return ok(r?.say || '重新导入完了', {
        cards: Array.isArray(r?.chapter?.nodes) ? r.chapter.nodes.length : 0,
        edges: Array.isArray(r?.chapter?.edges) ? r.chapter.edges.length : 0,
      })
    },
  },
  {
    name: 'board_gen',
    kind: 'gen',
    label: '在画板上点一张卡生成（图/视频/配音）',
    desc: '在章板上点某张生成卡右下角的「生成」。它按这张卡身上的连线算出出哪一镜、吃哪些角色参考，然后走真的出图 / 出视频 / 配音通道。**先 board_view 拿到生成卡 id，再用 board_act 把分镜卡（角色卡可选）连上去**，否则它会说「还缺：分镜」。跑之前会停下来问人。',
    params: {
      chapter: '章节，可给章名或章 id；不传就是第一章',
      cardId: '生成卡 id，例如 image:1 / video:2 / audio:3',
    },
    run: async (ctx, a) => {
      const cid = await chapterIdOf(ctx, a.chapter)
      if (!cid) return bad(`找不到这一章：${a.chapter}`)
      const cardId = String(a?.cardId ?? '').trim()
      if (!cardId) return bad('没给 cardId —— 先用 board_view 看板上有哪些生成卡')
      const plan = await boardGenPlan(ctx.projectId, cid, cardId)
      if (plan?.ok === false) {
        const miss = Array.isArray(plan?.readiness?.missing) ? `（还缺：${plan.readiness.missing.join('、')}）` : ''
        return bad(`${plan.say || '还不能生成'}${miss}`)
      }
      const tick = (e) => {
        try {
          // 带上 boardCardId：界面靠它把那张卡点亮成「生成中…」
          ctx?.onProgress?.({ ...(e || {}), boardCardId: cardId })
        } catch {
          /* 界面不在也别炸 */
        }
      }
      const refs = plan.refs?.length ? { refCharacters: plan.refs } : {}
      const label = GEN_KIND_LABEL[plan.kind] || plan.kind
      // 这三个函数返回的是路径字符串（多张时是字符串数组），不是 {file} 对象 ——
      // 照 gen_shot_image 的老写法 r?.file 会永远是空串，界面就看不到刚出的东西。
      const fileOf = (r) => (Array.isArray(r) ? String(r[r.length - 1] || '') : String(r || ''))

      if (plan.kind === 'image') {
        // 出图前闸门与主界面同一条：缺卡 / 空画面会被拦下来。
        await preflightGate(ctx.projectId, [plan.shotId], {})
        const r = await generateShotImage(ctx.projectId, plan.shotId, { ...refs, onProgress: tick })
        return ok(`已出 ${plan.shotId} 的${label}`, {
          file: fileOf(r),
          cardId,
          shotId: plan.shotId,
          refs: plan.refs || [],
        })
      }
      if (plan.kind === 'video') {
        const r = await generateShotVideo(ctx.projectId, plan.shotId, { ...refs, onProgress: tick })
        return ok(`已出 ${plan.shotId} 的${label}`, {
          file: fileOf(r),
          cardId,
          shotId: plan.shotId,
          refs: plan.refs || [],
        })
      }
      if (plan.kind === 'audio') {
        const r = await generateShotAudio(ctx.projectId, plan.shotId, { onProgress: tick })
        return ok(`已出 ${plan.shotId} 的${label}`, {
          file: fileOf(r),
          cardId,
          shotId: plan.shotId,
          lineIndex: plan.lineIndex,
        })
      }
      return bad(`章板不认这种卡：${plan.kind}`)
    },
  },
]

// =================================================================== 汇总
/**
 * DSH 习惯的 read / shell 两个名字。
 *
 * 2026-12-08：小说 Agent 按记忆里的 DSH 工具名调 read / shell，软件回「没有这个工具」，
 * 它接着猜 mcp_read / open_project，越猜越偏。这两个能力本来就有（read_file / run_command），
 * 只是被划进「维护者专用」，小说/短剧模式看不见。给两个别名，**不复制实现**。
 */
const readFileTool = FS_TOOLS.find((t) => t.name === 'read_file')
const runCommandTool = FS_TOOLS.find((t) => t.name === 'run_command')
const listDirTool = FS_TOOLS.find((t) => t.name === 'list_dir')
const ALIAS_TOOLS = [
  readFileTool && { ...readFileTool, name: 'read', label: '读文件', desc: '和 read_file 同一个工具：读一个文本文件，参数是 path / offset / limit。' },
  runCommandTool && { ...runCommandTool, name: 'shell', label: '执行命令', desc: '在指定目录跑一条 shell 命令，把 stdout / stderr 收回来（各留最后 6000 字）。参数是 command / cwd / timeoutMs。' },
  // 2026-12-09：报错文案里让它「用 list_dir」，可 list_dir 是维护者专用 —— 它照着做又撞一次墙。
  // 干脆给个别名，三个模式都能列目录。
  listDirTool && { ...listDirTool, name: 'ls', label: '列目录', desc: '和 list_dir 同一个工具：列一个目录下有什么，参数是 path / depth。' },
].filter(Boolean)
export const ALIASES = ALIAS_TOOLS.map((t) => t.name)

export const TOOLS = [
  ...READ_TOOLS,
  ...WRITE_TOOLS,
  ...NOVEL_TOOLS,
  ...NET_TOOLS,
  ...MEMORY_TOOLS,
  ...AUDIO_TOOLS,
  ...CONTEXT_TOOLS,
  ...GEN_TOOLS,
  ...BOARD_TOOLS,
  ...MCP_TOOLS,
  ...PLUGIN_TOOLS,
  ...FLOW_TOOLS,
  ...CLOUD_TOOLS,
  ...MAINTAIN_TOOLS,
  ...OPS_TOOLS,
  ...FS_TOOLS,
  ...ALIAS_TOOLS,
  ...TOMATO_BROWSER_TOOLS,
  // 只读的搜索（grep / glob）：三个模式都能用，所以不进 MAINTAIN_ONLY。
  ...SEARCH_TOOLS,
  // 能力包（core/dsh-lite）的工具。静态拼进来，因为 BY_NAME 在模块加载时就定型了。
  ...CAP_TOOLS,
  // 专家团派活工具（2026-12-19）：只在选中了「有成员的专家包」时出现在工具表里（见 toolsForMode/toolByName）。
  ...EXPERT_TOOLS,
]

/**
 * 只有小说模式能用的工具名。
 *
 * 判据是「这张表是不是只对写小说有意义」，不是「它有没有副作用」：
 * audit_manuscript / list_manuscript / write_manuscript 都是纯写作的活。
 */
const NOVEL_ONLY = new Set(NOVEL_TOOLS.map((t) => t.name))
const TOMATO_BROWSER_ONLY = new Set(TOMATO_BROWSER_TOOLS.map((t) => t.name))
/** The Tomato publisher may read only the currently selected local novel project. */
const TOMATO_PUBLISH_LOCAL_READ_ONLY = new Set([
  'project_info',
  'list_chapters',
  'read_chapter',
  'list_characters',
  'read_character',
  'list_manuscript',
  'read_manuscript',
  'read_blueprint',
  'list_threads',
  'list_doc_entries',
  'read_doc_entry',
  'list_library',
  'read_library_doc',
  'search_library',
  'tool_read',
])
const TOMATO_PUBLISH_LOCAL_READ_TOOLS = TOOLS.filter((tool) => TOMATO_PUBLISH_LOCAL_READ_ONLY.has(tool.name) && tool.kind === 'read')

/**
 * 只有短剧模式能用的工具名 —— 出图、出视频、配音、剪辑、拆分镜、章板、流程桥。
 *
 * 这份名单是**从 GEN_TOOLS 与几个按名字点出来的**推的，不是手写全表：
 * 只要它产出的是「镜头级资产」或「成片」，就归短剧。
 * 漏掉一个的后果是小说模式的 Agent 可能调到一个出图工具 —— 所以宁可宽一点。
 */
const DRAMA_ONLY = new Set([
  ...GEN_TOOLS.map((t) => t.name),
  // 配乐与音效也只归短剧：写小说不需要 BGM —— 这一类工具在小说模式下
  // 被「看着有就该用」的风险最高，所以直接不给。
  ...AUDIO_TOOLS.map((t) => t.name),
  // 云端那四个（cloud_status / cloud_start / cloud_stop / cloud_keepalive）也归短剧：
  // 它们存在的唯一理由是「把出图出视频的算力拉起来」，写小说用不上。
  // 曾经漏在这里，结果小说模式的工具表里混进了 cloud_status —— 自检抓到的。
  ...CLOUD_TOOLS.map((t) => t.name),
  'plan_shots',
  'write_shot',
  'write_shot_lines',
  'set_shot_ref',
  'regen_shot_script',
  'regen_shot_lines',
  'delete_shots',
  'use_version',
  'list_shots',
  'read_shot',
  'audit_chapter',
  'board_view',
  'board_act',
  'board_reseed',
  'board_gen',
  'flow_describe',
  'flow_read',
  'flow_stage',
  'flow_gen',
  'list_mgstyles',
  'read_mgstyle',
  'list_drafts',
  'delete_draft',
  'delete_film',
])

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]))

/**
 * 只有「维护者」预设能用的工具名 —— 上网搜、装、卸、启停。
 *
 * 跟 DRAMA_ONLY / NOVEL_ONLY 是**互斥**关系，不是叠加：维护者的表里只有这些，
 * 制作与写作的表里一个都不许出现。
 */
const MAINTAIN_ONLY = new Set([...MAINTAIN_TOOLS, ...FS_TOOLS].map((t) => t.name))

/**
 * 通用 Agent（现在叫「维护者」）那张表的全部工具。
 *
 * 用户 m37514 说「要什么都可以干……可以修改软件的一切，还可以读取和修改电脑上的文件」，
 * 用户 m37571 立刻收窄了边界：「不用短剧那套（拆镜、写分镜台词、出图出片、配音、画布、
 * 章板）和小说那套（写正文、蓝图、设定/大纲/资料库、角色、删章）、项目增删、
 * 子任务/目标/todo。这不是维护者该干的事」。
 *
 * 于是它的职责划成两类：
 *   ① 能改软件本身 —— 装/卸插件、MCP、skill、改预设、改设置、管服务、看云实例、读写任意文件、跑命令；
 *   ② 能排查 —— 读项目（只读）、读别的项目、联网搜、调已装的 MCP、看上下文占了多少。
 * 明确不给：创作类（分镜/正文/设定/出图出片/章板/流程桥）、项目增删、子任务与目标。
 * 那几样是制作/写作 Agent 的活，给了维护者它就真会去干。
 */
const KEEP_OPS = new Set(['read_settings', 'write_settings', 'list_services', 'service_control', 'list_projects', 'read_other_project'])
// 能力包工具（cap_list / session_search / skill_catalog / token_meter / approval / ralph …）
// 必须在这里补回来：2026-12-08 收窄维护者职责时把 `...TOOLS` 换成显式清单，漏掉了 CAP_TOOLS，
// 于是维护者表里连 `dsh_cap_list` 都没有 —— 设置页「能力诊断」点进去模型调不到任何能力工具。
// 只放行「管能力、查上下文、联网、审批」这一类；子任务 / 目标 / todo 按 m37571 明确不给维护者。
const CAP_BUNDLES_DENIED = new Set(['subagent', 'goal', 'tool-todo'])
const CAP_TOOLS_KEPT = CAP_TOOLS.filter((t) => !CAP_BUNDLES_DENIED.has(bundleOfTool(t.name)?.id || ''))
const MAINTAIN_ALL = [
  ...MAINTAIN_TOOLS,
  ...FS_TOOLS,
  ...SEARCH_TOOLS,
  ...NET_TOOLS,
  ...READ_TOOLS,
  ...PLUGIN_TOOLS,
  ...MCP_TOOLS,
  ...CLOUD_TOOLS,
  ...CONTEXT_TOOLS,
  ...MEMORY_TOOLS,
  ...CAP_TOOLS_KEPT,
  ...OPS_TOOLS.filter((t) => KEEP_OPS.has(t.name)),
]

/**
 * 某个模式下能用的工具表。
 *
 * 为什么要在这一层切、而不是只靠人设里写「不要用」：
 * 模型被用户催急了会照着自己的印象调工具，人设里的禁令压不住。
 * 表里没有 → toolByName 返回 null → 那一步直接失败并告诉它「这个模式下没这个工具」，
 * 它下一轮就会换路子。这比让它真跑一次出图（花钱）好得多。
 *
 * 'maintain' 是第三个「模式」，但它不是项目的 mode（项目只有 drama / novel），
 * 而是「当前选中的预设是维护者」时临时切的一张表：
 *   · 维护者要能上网搜、能装能卸 —— 制作/写作那两套表里一个都没有；
 *   · 制作/写作 Agent 不该看见 install_* —— 写小说写到一半去装个插件，是灾难。
 * 两边互相排斥，不是叠加。
 */
/**
 * 被用户关掉的能力包工具名。
 *
 * 为什么放在这一层算、而不是在 TOOLS 生成时过滤：
 *   TOOLS / BY_NAME 是模块加载时定型的静态表（BY_NAME 在下面就是 new Map(TOOLS)），
 *   而「开没开」是用户随时能改的状态。所以表保持全量，**每次解析**时按状态过滤。
 *   好处是关掉一个能力后，模型下一轮就调不到它，不用重启。
 *
 * 读失败（状态文件坏了 / 还没建）时返回空集合 —— 也就是「全都当开着」。
 * 反过来（读失败就全关）会让软件一启动就少了十几个工具，那种失败更难查。
 */
function offCapNames() {
  try {
    return disabledToolNames(dataRoot())
  } catch {
    return new Set()
  }
}

/**
 * 方案模式开着吗？
 *
 * 为什么工具表要读它（而不是只让 plan-mode 的 hook 去拦）：
 *   hook 是「调到了再挡」，挡漏一个就等于没挡 —— 新增工具忘了挂拦截，
 *   方案模式下它照样写盘。工具表读它，是「表里根本没有这个工具」，
 *   模型连调的机会都没有。这就是 DSH 的 exit_plan_mode 与「挂拦截」的区别。
 *
 * 读不到状态就当没开：宁可少挡一次，也不能因为状态文件坏了让软件整体不能用。
 */
function planModeOn() {
  try {
    return readState(dataRoot())?.bundles?.['plan-mode']?.config?.on === true
  } catch {
    return false
  }
}

/* ── 专家包兼容层（2026-12-19）──────────────────────────────────────────────
 * 当前模式选中了专家包（core/experts）时：
 *   · 额外开放少量「文件读写/跑命令」工具（平时只有维护者能用），让 WorkBuddy 专家原文里的
 *     Read / Write / Edit / Bash / Glob / Grep / Skill 有对应的手能干活；
 *   · 有成员的专家团才出现 expert_team_dispatch 派活工具。
 * 只是「选中的专家包在这个模式」时才生效；没选专家包时工具表与以前完全一致。 */
const EXPERT_EXTRA_TOOLS = new Set(['read_file', 'write_file', 'edit_file', 'run_command', 'list_dir'])
const EXPERT_TEAM_ONLY = new Set(EXPERT_TOOLS.map((t) => t.name))

/**
 * 专家团主理人（主对话）不能直接用的「成员干活类」工具（2026-12-19 晚）。
 *
 * 用户截图：选了「番茄小说全流程写作」团，主理人却自己读设定、写本章蓝图，一次都没派活。
 * 原因是这些工具还挂在主理人工具表里，模型一顺手就自己干了。主理人的职责是诊断 / 路由 /
 * 质量门 / 汇总 —— 写正文、写设定、写蓝图、写角色、改稿、拆分镜、出图出片都是成员的活。
 * 这里按 kind 拿掉（text / write / gen 三类，白名单里的协调类除外）：
 *   · 工具表里看不见 → 模型不会去调；
 *   · 真点名调 → toolByName 返回 null，上层回「没有这个工具 + 可用清单（含派活工具）」。
 * 成员车道（withMemberRole 里的当前角色非空）不受此限制，照常拿全量工具；单人专家也不受限。
 */
const TEAM_LEAD_ALLOWED_DOING = new Set([
  'expert_team_dispatch', 'export_manuscript', 'flow_stage', 'set_progress', 'remember',
  'dsh_goal_create', 'dsh_goal_update', 'dsh_todo_write', 'dsh_review_tool',
  // 2026-12-25：主理人可以自己维护角色关系网（建/改关系不是「动手写正文」，是整理设定）
  'save_relation',
])
function leadBlockedTool(t) {
  if (!t || t.name === 'expert_team_dispatch') return false
  const k = String(t.kind || '')
  if (k !== 'text' && k !== 'write' && k !== 'gen') return false
  return !TEAM_LEAD_ALLOWED_DOING.has(t.name)
}

/** 当前模式是否选中了专家包（以及是否是有成员的团 / 当前是不是团主理人）。 */
function expertStateFor(mode, flavor) {
  if (mode === 'maintain') return { on: false, team: false, lead: false }
  if (mode === 'novel' && flavor === 'tomato-publish') return { on: false, team: false, lead: false }
  try {
    const pkg = activeExpertPackage(mode === 'novel' ? 'novel' : 'drama')
    const team = Boolean(pkg && pkg.expertType === 'team' && pkg.members.length)
    let inMemberLane = false
    try { inMemberLane = Boolean(currentMemberRole()) } catch { inMemberLane = false }
    return { on: Boolean(pkg), team, lead: Boolean(pkg && team && !inMemberLane) }
  } catch {
    return { on: false, team: false, lead: false }
  }
}

/**
 * 这个工具名是不是「专家团主理人不能自己干、必须派给成员」的那类。
 * 上层拿到 true 时给一句人话提示（派活工具怎么用），而不是只说「没有这个工具」。
 */
export function teamLeadBlockedHint(toolName, mode = 'drama', flavor = '') {
  try {
    const ex = expertStateFor(mode, flavor)
    if (!ex.lead) return ''
    const raw = String(toolName ?? '').trim()
    const t = BY_NAME.get(raw) || BY_NAME.get(WB_TOOL_ALIASES[raw.toLowerCase()]?.tool || '') || null
    if (!t || !leadBlockedTool(t)) return ''
    return `「${t.name}」是专家团成员的专业活，主理人不能自己干：请用 expert_team_dispatch 派给名册里对应的成员。`
  } catch {
    return ''
  }
}

/**
 * WorkBuddy 专家原文里的工具名 → 许愿台工具名 + 参数键映射（2026-12-19）。
 * 只在按原名找不到工具时兜底（BY_NAME 里没有 'Read' 这种大写名）；模型直接写许愿台
 * 工具名时走原路。参数映射只做键名归一（file_path→path 等），不改语义。
 */
const WB_TOOL_ALIASES = {
  read: { tool: 'read', mapArgs: (a) => ({ ...a, path: a.path ?? a.file_path ?? a.filePath }) },
  read_file: { tool: 'read', mapArgs: (a) => ({ ...a, path: a.path ?? a.file_path ?? a.filePath }) },
  write: {
    tool: 'write_file',
    mapArgs: (a) => ({ ...a, path: a.path ?? a.file_path ?? a.filePath, text: a.text ?? a.content }),
  },
  edit: {
    tool: 'edit_file',
    mapArgs: (a) => ({
      ...a,
      path: a.path ?? a.file_path ?? a.filePath,
      old_string: a.old_string ?? a.oldString,
      new_string: a.new_string ?? a.newString,
      replace_all: a.replace_all ?? a.replaceAll,
    }),
  },
  bash: { tool: 'shell', mapArgs: (a) => ({ ...a, timeoutMs: a.timeoutMs ?? a.timeout }) },
  shell: { tool: 'shell', mapArgs: (a) => ({ ...a, timeoutMs: a.timeoutMs ?? a.timeout }) },
  glob: { tool: 'glob' },
  grep: { tool: 'grep', mapArgs: (a) => ({ ...a, include: a.include ?? a.glob ?? a.file_pattern }) },
  skill: { tool: 'read_skill', mapArgs: (a) => ({ ...a, name: a.name ?? a.skill ?? a.skill_name }) },
  ls: { tool: 'ls' },
  list_dir: { tool: 'ls', mapArgs: (a) => ({ ...a, path: a.path ?? a.dir ?? a.directory }) },
}

export function toolsForMode(mode = 'drama', flavor = '') {
  const off = offCapNames()
  const plan = planModeOn()
  const usable = (t) => !off.has(t.name) && !(plan && isWriteTool(t))
  if (mode === 'maintain') return MAINTAIN_ALL.filter(usable)
  if (mode === 'novel' && flavor === 'tomato-publish') {
    return [...TOMATO_BROWSER_TOOLS, ...TOMATO_PUBLISH_LOCAL_READ_TOOLS].filter(usable)
  }
  const novel = mode === 'novel'
  const ex = expertStateFor(mode, flavor)
  return TOOLS.filter((t) => {
    if (!usable(t)) return false
    if (EXPERT_TEAM_ONLY.has(t.name)) return ex.team
    if (TOMATO_BROWSER_ONLY.has(t.name)) return false
    if (novel ? DRAMA_ONLY.has(t.name) : NOVEL_ONLY.has(t.name)) return false
    if (MAINTAIN_ONLY.has(t.name)) {
      if (!(ex.on && EXPERT_EXTRA_TOOLS.has(t.name))) return false
      return !(ex.lead && leadBlockedTool(t))
    }
    if (ex.lead && leadBlockedTool(t)) return false
    return true
  })
}

export function toolByName(name, mode = 'drama', flavor = '') {
  const raw = String(name ?? '').trim()
  let t = BY_NAME.get(raw) || null
  let alias = null
  if (!t && raw) {
    // 专家原文的工具名（Read/Write/Edit/Bash/Glob/Grep/Skill…）：按小写查别名表
    const a = WB_TOOL_ALIASES[raw.toLowerCase()] || null
    if (a) {
      t = BY_NAME.get(a.tool) || null
      alias = a
    }
  }
  if (!t) return null
  if (offCapNames().has(t.name)) return null
  // 方案模式：写工具在这里就不存在。返回 null 会让上层回一句「没有这个工具」，
  // 并附上当前能用的清单 —— 模型下一轮就会改成「先写方案」。
  if (planModeOn() && isWriteTool(t)) return null
  if (mode === 'maintain') {
    if (!MAINTAIN_ALL.includes(t)) return null
  } else if (mode === 'novel' && flavor === 'tomato-publish') {
    if (!(TOMATO_BROWSER_ONLY.has(t.name) || TOMATO_PUBLISH_LOCAL_READ_TOOLS.includes(t))) return null
  } else {
    const novel = mode === 'novel'
    const ex = expertStateFor(mode, flavor)
    if (EXPERT_TEAM_ONLY.has(t.name)) {
      if (!ex.team) return null
    } else {
      if (TOMATO_BROWSER_ONLY.has(t.name)) return null
      if (novel && DRAMA_ONLY.has(t.name)) return null
      if (!novel && NOVEL_ONLY.has(t.name)) return null
      if (MAINTAIN_ONLY.has(t.name) && !(ex.on && EXPERT_EXTRA_TOOLS.has(t.name))) return null
    }
    // 专家团主理人：成员的「动手」工具一律不给（要派活，不要自己干）。
    if (ex.lead && leadBlockedTool(t)) return null
  }
  // 别名命中：返回同一个工具对象，但带上参数映射函数（execTool 在路径闸与执行前会先映射）。
  if (alias) {
    return { ...t, aliasedFrom: raw, __aliasArgs: alias.mapArgs || null }
  }
  return t
}

/**
 * 猜它想调哪个工具。
 *
 * 实测过：模型会照着自己的印象编名字 —— 让它「改一章正文」，它张口就是
 * write_chapter，而表里叫 write_manuscript。编错了不可怕（会被 toolByName 拦下），
 * 可怕的是它拿到一句「没有这个工具」之后，下一轮继续编另一个名字，连着浪费四五步。
 * 所以在报错里直接给候选：把名字切成词，展开同义词，按命中数排。
 *
 * 只做提示，不做别名映射 —— 别名会把「它其实想做别的事」藏起来，
 * 那才是真危险（比如它想删章，被映射成改章）。
 */
const SYNONYM_GROUPS = [
  ['chapter', 'chapters', 'manuscript', 'section'],
  ['text', 'prose', 'content', 'body'],
  ['character', 'person', 'role', 'figure'],
  ['write', 'save', 'update', 'edit', 'put', 'set', 'append'],
  ['read', 'get', 'show', 'view', 'open', 'fetch'],
  ['list', 'ls', 'all', 'index'],
  ['add', 'create', 'new', 'insert'],
  ['patch', 'modify', 'change', 'rename'],
]

function expandWords(words) {
  const out = new Set(words)
  for (const g of SYNONYM_GROUPS) {
    if (g.some((w) => out.has(w))) for (const w of g) out.add(w)
  }
  return out
}

export function suggestTools(name, mode = 'drama', limit = 3, flavor = '') {
  const raw = String(name || '').toLowerCase().trim()
  if (!raw) return []
  const parts = raw.split(/[^a-z0-9]+/).filter((p) => p.length >= 3)
  if (!parts.length) return []
  const want = expandWords(parts)
  const scored = []
  for (const t of toolsForMode(mode, flavor)) {
    // 不把「删除/销毁类」工具推荐给没打算删除的调用（例如模型找 render_film 时不许推 delete_film）
    if (t.name.startsWith('delete_') && !raw.startsWith('delete')) continue
    const nm = t.name.toLowerCase()
    if (nm === raw) continue
    const have = nm.split('_')
    let s = 0
    for (const w of have) {
      if (want.has(w)) s += 5
      else if ([...want].some((x) => x.length >= 4 && w.length >= 4 && (w.startsWith(x.slice(0, 4)) || x.startsWith(w.slice(0, 4))))) s += 1
    }
    if (s > 0) scored.push({ name: t.name, s })
  }
  scored.sort((a, b) => b.s - a.s || a.name.localeCompare(b.name))
  return scored.slice(0, limit).map((x) => x.name)
}

/** 分类给界面用（每一步的进度条上要按类型上色 / 决定要不要问人）。 */
export function toolKind(name) {
  return BY_NAME.get(String(name))?.kind ?? 'read'
}

/**
 * 把工具表写成给模型看的说明书。
 * 只写 name / kind / desc / params —— 不写 run，那是代码，模型不需要看。
 */
export function toolCatalog({ only = null, mode = 'drama', flavor = '' } = {}) {
  const pool = toolsForMode(mode, flavor)
  const list = only ? pool.filter((t) => only.includes(t.name)) : pool
  return list
    .map((t) => {
      const ps = Object.entries(t.params || {})
        .map(([k, v]) => `    - ${k}：${v}`)
        .join('\n')
      return `- ${t.name}（${t.kind}）${t.label}\n  ${t.desc}${ps ? `\n  参数：\n${ps}` : '\n  参数：无'}`
    })
    .join('\n\n')
}

export { clip as _clip, pickChapter as _pickChapter, findChar as _findChar, shotHas as _shotHas, field as _field, scriptData as _scriptData }
