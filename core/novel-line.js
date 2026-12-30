/**
 * 小说模式的「文本模型线」。
 *
 * 为什么要有这一条：小说模式原来只有 Agent 一条路 —— 它能自己翻文件、自己决定
 * 下一步，代价是每一轮都要带工具表、带历史、带记忆，慢且贵，而且用户只能「跟它
 * 聊」。可书架上真正高频的活是四件很笨的事：把想法压成简报、照着章纲写一章、
 * 检查这一章有没有和前面打架、按意见把这一章重写一遍。这四件事不需要循环，
 * 一次调用就够 —— 所以单独一条线，点按钮就出结果，不经过 Agent。
 *
 * 两套东西共用同一份提示词模板（prompts/ 里那 21 份 + 设置页的覆盖层），
 * 所以用户在设置里改「写正文」的模板，两条线都跟着变。这是有意的：同一个
 * 概念不该有两份说明，否则改一处就有一处开始说谎。
 *
 * 本模块只做「拼提示词 → 调一次模型 → 落盘」，不碰界面、不碰 IPC 注册。
 */

import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

import * as store from './store.js'
import * as llm from './llm.js'
import * as routing from './routing.js'
import * as manuscript from './manuscript.js'
import * as blueprint from './blueprint.js'
import * as novelDoc from './novel-doc.js'
import * as threads from './threads.js'
import * as styleProfile from './style-profile.js'
import { overlay } from './prompt-loader.js'
import { extractJson } from './prompt.js'
import { novelRoot, LAYOUT } from './novel-fs.js'
import { generateChapterAtLeastTarget } from './chapter-length.js'

/** 这一条线认的五个动作。键就是 IPC 的 action 名。 */
export const ACTIONS = Object.freeze(['brief', 'draft', 'check', 'refine', 'refineFromReview'])

/** 每个动作跑在哪一类模型上（模型分工.json 的四个槽）。 */
const STAGE_OF = Object.freeze({
  brief: 'structure',
  draft: 'draft',
  check: 'check',
  refine: 'check',
  refineFromReview: 'check',
})

/** 文本线自己的「读者与风格」段。短，只写约束，不写流程 —— 流程是 Agent 的事。 */
const LINE_SHORT = `你在给一位作者写小说，不是给读者讲故事，也不是在策划。
- 写的是小说正文，不是剧本、不是大纲、不是分镜。
- 设定、大纲与线索以【项目现状】里给出的内容为准；没写明的细节不要与已定设定冲突。
- 本章蓝图与章纲是这一章要写的骨架，照着写满这一章；上一章结尾只作衔接边界，不要重复写上一章，也不提前写后面章节的剧情。`

/**
 * 文本线的去味写作标准（只给写作标准，不给「跑脚本」指令）。
 *
 * 2026-12-25 修正：旧版在提示词里写「成稿会再用 check-ai-patterns.js 复扫清零」，模型手上没有工具
 * 根本跑不了脚本；注释还谎称「落到正文后由脚本复扫」，而代码从来没有跑过。现在改为：
 * 提示词只要求模型按三层标准直接写好，落盘后由主进程真实执行 check-ai-patterns.js 机检，
 * 若命中 blocking / review_required 自动回炉改一版再写回，并把真实机检数字放进返回结果 deslop。
 */
export const DESLOP_RULE = `【去 AI 味写作要求（纯文本自检，按标准直接改到位）】
以下标准在写/改时直接落实到正文，输出前自己检查一遍并改好（你只需交正文，不需要也不能调用任何脚本）：
- 表达：不用成套套词（仿佛/一丝/深吸一口气/眼中闪过/嘴角勾起 等密度过高）、不写段尾总结句与空转哲理；情绪靠动作和细节落。
- 用笔：句长有呼吸、段落按镜头断；同一角色说话方式稳定（参照【项目现状】【人物状态】里的角色卡），不同角色有辨识度；不堆砌破折号与装饰符号。
- 故事：事件有因果和人物主动选择，不靠巧合与设定硬推；不新增作者没定的设定，不违背【项目现状】里的线索与伏笔。
- 标点与格式：中文全角标点，标准省略号……少用破折号——，对话用双引号；只输出正文。`

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

function trim(v, max = 200000) {
  return String(v ?? '').slice(0, max)
}

/**
 * 按「模型分工」挑模型。
 *
 * 两级，没有第三级：槽位配了按槽位，没配跟当前默认通道。槽位指到一条不存在的通道时
 * routing 会抛错（ROUTING_PROVIDER_UNKNOWN），这里不接住 —— 让人看见，比悄悄换成
 * 默认通道写完一整章强。
 */
function llmFor(projectId, stage) {
  return routing.resolveStageLlm(projectId, stage).llm
}

function wordNumber() {
  return manuscript.targetChapterChars()
}

function chapterLengthSpec(spec, target, feedback = '') {
  const requirement = `【篇幅硬性要求】本章完整正文去空白后至少 ${target} 字；低于目标的模型稿会被系统退回，且不会保存。`
  return {
    ...spec,
    user: [String(spec?.user || ''), requirement, feedback].filter(Boolean).join('\n\n'),
  }
}

async function onceChapterAtLeastTarget(projectId, stage, spec, target) {
  return generateChapterAtLeastTarget({
    target,
    countChars: manuscript.countChars,
    generate: ({ feedback }) => once(projectId, stage, chapterLengthSpec(spec, target, feedback)),
  })
}

/** 项目现状：书名、进度、章节清单、人物名单、文风、本书详情/大纲/设定摘要、未回收线索。 */
function projectCtx(projectId, chapterId = '') {
  const p = store.readProject(projectId)
  const doc = novelDoc.readDoc(projectId)
  const ms = manuscript.listManuscript(projectId)
  const chars = Array.isArray(p.characters) ? p.characters : []
  const lines = [
    `书名《${p.title || doc?.detail?.title || '未命名'}》` +
      (doc?.detail?.genre ? `｜题材 ${doc.detail.genre}` : '') +
      (doc?.detail?.style ? `｜风格 ${doc.detail.style}` : ''),
    `进度：${ms.count} 章，已写 ${ms.written} 章，共 ${ms.total} 字`,
    `章节：${
      ms.chapters
        .slice(0, 20)
        .map((c) => `${c.id}「${c.name || '未命名'}」${c.chars ? `${c.chars}字` : '未写'}`)
        .join('，') || '（还没有章节）'
    }`,
  ]
  if (chars.length) {
    lines.push(`人物：${chars.slice(0, 24).map((c) => c.name).filter(Boolean).join('、')}`)
  }
  const styleBlock = styleProfile.profileDigest(projectId)
  if (styleBlock) lines.push(styleBlock)
  // 修 bug（2026-12-25）：docDigest 返回的是 { empty, text, counts } 对象，
  // 原来直接 lines.push(digest) 拼出了字面量 [object Object]，设定/大纲正文全丢。
  const dObj = novelDoc.docDigest(projectId)
  const digest = typeof dObj === 'string' ? dObj : String(dObj?.text || '')
  if (digest && !dObj?.empty) lines.push(digest)
  // 接上一直没人调用的 threadDigest：把本章相关的未收线索与「怎么收」备注带进上下文
  const chs = Array.isArray(p.chapters) ? p.chapters : []
  let cur = 0
  if (chapterId) {
    const i = chs.findIndex((c) => String(c.id) === String(chapterId))
    if (i >= 0) cur = i + 1
  }
  if (!cur) {
    const nextIdx = (ms.chapters || []).findIndex((c) => !(Number(c.chars) > 0))
    cur = nextIdx >= 0 ? nextIdx + 1 : (ms.chapters?.length || 1)
  }
  const tDigest = threadDigest(projectId, cur)
  if (tDigest) lines.push(tDigest)
  return lines.join('\n')
}

/** 到目前为止：最近几章的概要，给模型接上下文用。 */
function historyText(projectId, uptoChapterId = '') {
  const ms = manuscript.listManuscript(projectId)
  const list = ms.chapters.filter((c) => c.id !== uptoChapterId)
  const tail = list.slice(-12)
  if (!tail.length) return ''
  return tail
    .map((c) => `- ${c.id}「${c.name || '未命名'}」${c.summary ? `：${c.summary}` : `（${c.chars} 字）`}`)
    .join('\n')
}

/** 人物状态表：写检查/精修时要知道每个人现在是什么样。 */
function characterStates(projectId) {
  const p = store.readProject(projectId)
  const chars = Array.isArray(p.characters) ? p.characters : []
  if (!chars.length) return ''
  return chars
    .slice(0, 24)
    .map((c) => {
      const bits = [
        c.identity && `身份：${c.identity}`,
        c.personality && `性格：${c.personality}`,
        c.goal && `想要：${c.goal}`,
        c.fear && `怕：${c.fear}`,
        c.arc && `弧光：${c.arc}`,
        Array.isArray(c.relations) && c.relations.length && `关系：${c.relations.join('；')}`,
        c.speakingStyle && `说话：${c.speakingStyle}`,
      ].filter(Boolean)
      return `- ${c.name || '（无名）'}${bits.length ? `｜${bits.join('｜')}` : ''}`
    })
    .join('\n')
}

/** 世界观与设定：只取作者真的填了的那些格。 */
function worldBuilding(projectId) {
  const doc = novelDoc.readDoc(projectId)
  const parts = []
  for (const g of novelDoc.SETTING_GROUPS) {
    const entries = doc?.settings?.[g.key] || []
    const filled = entries.filter((e) => String(e?.name || e?.title || '').trim())
    if (!filled.length) continue
    parts.push(
      `【${g.name}】\n` +
        filled
          .slice(0, 40)
          .map((e) => `- ${e.name || e.title}${e.desc ? `：${e.desc}` : ''}`)
          .join('\n'),
    )
  }
  return parts.join('\n\n')
}

/** 伏笔与线索：检查前后矛盾时，未回收的线是最常见的冲突源。 */
function threadDigest(projectId, cur = 0) {
  const v = threads.threadsView(projectId, cur)
  const live = (v.items || []).filter((t) => t.state !== 'closed').slice(0, 30)
  if (!live.length) return ''
  return (
    '【未回收的线】\n' +
    live
      .map((t) => `- ${t.name || t.title || '（无名）'}｜${t.stateLabel || t.state}${t.note ? `：${t.note}` : ''}`)
      .join('\n')
  )
}

/** 取一章的正文；没有就返回空串（调用方据此决定是「新写」还是「改」）。 */
function chapterText(projectId, chapterId) {
  return String(manuscript.readChapterText(projectId, chapterId) || '')
}

/** 上一章结尾的最后一段，作为「从哪儿接」的边界。 */
function previousEnding(projectId, chapterId) {
  const ms = manuscript.listManuscript(projectId)
  const i = ms.chapters.findIndex((c) => c.id === chapterId)
  if (i <= 0) return ''
  const prev = ms.chapters[i - 1]
  const text = chapterText(projectId, prev.id)
  if (!text.trim()) return ''
  const tail = text.trim().slice(-800)
  return `（上一章「${prev.name || '未命名'}」结尾）\n${tail}`
}

function chapterInfo(projectId, chapterId) {
  const ms = manuscript.listManuscript(projectId)
  const c = ms.chapters.find((x) => x.id === chapterId)
  const idx = ms.chapters.findIndex((x) => x.id === chapterId)
  const outline = manuscript.readChapterOutline(projectId, chapterId)
  const bp = blueprint.readBlueprints(projectId)
  const bpText = blueprint.blueprintDigest(bp?.byId?.[chapterId] || {})
  const bits = [
    `第 ${idx + 1} 章「${c?.name || '未命名'}」（id ${chapterId}）`,
    c?.summary ? `本章概要：${c.summary}` : '',
    outline ? `章纲：\n${outline}` : '',
    bpText ? bpText : '',
  ].filter(Boolean)
  return bits.join('\n\n')
}

/**
 * 拼一条提示词。
 *
 * 为什么不直接调 overlay：overlay 在「没有用户覆盖」时会把 builtin **原样**返回，
 * 而这里的 builtin 里带 {{占位符}}。那样模型收到的就是字面量 `{{projectCtxText}}` ——
 * 看起来像模板没渲染，实际上是内置兜底没被填。所以先把 builtin 自己填一遍，
 * 再交给 overlay：有覆盖时 overlay 用 vars 重拼（忽略这份已填的 builtin），
 * 没覆盖时返回的就是填好的那份。两条路都不会漏出占位符。
 */
function lineSpec(key, builtin, vars) {
  const filled = {
    system: fillVars(builtin.system, vars),
    user: fillVars(builtin.user, vars),
  }
  return overlay(key, filled, vars)
}

function fillVars(text, vars) {
  return String(text ?? '').replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (m, k) =>
    Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k] ?? '') : m,
  )
}

/** 一次调用。jsonMode 时调用方自己解析。 */
async function once(projectId, stage, spec, jsonMode = false) {
  const r = await llm.chat({
    messages: [
      { role: 'system', content: spec.system },
      { role: 'user', content: spec.user },
    ],
    llm: llmFor(projectId, stage),
    jsonMode,
    // 用量统计靠它把这次调用归到「小说模式 → 这本书」（用户 m36382）
    ctx: { projectId },
  })
  return { text: String(r?.text ?? ''), warning: spec.overlayWarning || '' }
}

const execFileAsync = promisify(execFile)
const DESLOP_SCRIPT = fileURLToPath(new URL('../skills-novel/story-deslop/scripts/check-ai-patterns.js', import.meta.url))

/**
 * 真实执行 story-deslop 机检脚本（只读扫描正文文件，不改动文件）。
 * 有 review_required 命中时脚本退出码为 1 —— execFile 会 reject，stdout 里仍有完整 JSON，照解析。
 */
async function runDeslopScan(chapterFile) {
  const cwd = path.dirname(path.dirname(DESLOP_SCRIPT))
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' } // Electron 下把 process.execPath 当纯 Node 跑
  let raw = ''
  try {
    const r = await execFileAsync(process.execPath, [DESLOP_SCRIPT, '--check', '--json', '--mode=auto', '--fail-on=review_required', chapterFile], {
      cwd, env, timeout: 30000, maxBuffer: 8 * 1024 * 1024,
    })
    raw = String(r.stdout || '')
  } catch (e) {
    raw = String(e?.stdout || '')
    if (!raw.trim()) return { ran: false, blocking: 0, review_required: 0, advisory: 0, findingsText: '', error: String(e?.message || e).slice(0, 200) }
  }
  try {
    const j = JSON.parse(raw)
    const list = Array.isArray(j.findings) ? j.findings : []
    const findingsText = list.slice(0, 12).map((f) => `- [${f.severity}] ${String(f.message || f.type || '').slice(0, 160)}`).join('\n')
    return {
      ran: true,
      blocking: Number(j.blocking) || 0,
      review_required: Number(j.review_required) || 0,
      advisory: Number(j.advisory) || 0,
      findingsText,
    }
  } catch (e) {
    return { ran: false, blocking: 0, review_required: 0, advisory: 0, findingsText: '', error: '机检输出解析失败：' + String(e?.message || e).slice(0, 80) }
  }
}

/**
 * 正文落盘 → 真实机检 → 若 blocking/review_required 有命中则自动回炉一次（最多 1 轮）→ 写回再扫。
 * 不谎称「已清零」：返回 deslop.before / deslop.after 的真实数字，字数不足的回炉稿不覆盖。
 */
async function writeWithDeslop(projectId, chapterId, firstText, target) {
  let text = String(firstText || '')
  let stats = manuscript.writeChapterText(projectId, chapterId, text)
  const file = manuscript.chapterFilePath(projectId, chapterId, store.readProject(projectId))
  const scan1 = await runDeslopScan(file)
  let retried = false
  let note = scan1.ran ? '' : (scan1.error || '机检脚本未跑成')
  if (scan1.ran && scan1.blocking + scan1.review_required > 0) {
    const retrySpec = {
      system: '你是去 AI 味修订者。只按机检指出的问题改写法，不改剧情事件、不改人物选择与硬设定。只输出修订后的完整正文。',
      user:
        `【待修正文】\n${text}\n\n【机检命中项（必须消除）】\n${scan1.findingsText}\n\n` +
        `要求：逐条改掉上面的命中写法（破折号过密改为逗号/句号/动作承接，套词换成具体动作细节），保留原有剧情与对白信息量，` +
        `全章去空白不少于 ${target} 字。只输出完整正文，不要解释。`,
    }
    try {
      const rr = await once(projectId, STAGE_OF.draft, retrySpec, false)
      const nextText = String(rr?.text || '').trim()
      if (nextText && manuscript.validateChapterLength(nextText, target).ok) {
        text = nextText
        stats = manuscript.writeChapterText(projectId, chapterId, text)
        retried = true
      } else {
        note = '回炉稿字数不足目标，保留原稿未覆盖'
      }
    } catch (e) {
      note = '回炉调用失败：' + String(e?.message || e).slice(0, 120)
    }
  }
  const scan2 = retried ? await runDeslopScan(file) : scan1
  const pickNums = (s) => (s.ran
    ? { blocking: s.blocking, review_required: s.review_required, advisory: s.advisory }
    : null)
  return {
    text,
    stats,
    deslop: {
      ran: Boolean(scan1.ran || scan2?.ran),
      before: pickNums(scan1),
      after: pickNums(scan2 || scan1),
      retried,
      ...(note ? { note } : {}),
    },
  }
}

/** 写文件：立项简报这类不属于「章节」的东西，直接落到书目录里给人看。 */
function writeBookFile(projectId, name, text) {
  const dir = path.join(novelRoot(projectId), LAYOUT.other)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${name}.md`)
  // 2026-12-06 审计：原来是固定 `${file}.tmp`。两个窗口（或一次批量生成里
  // 两段并发）同时写同一份简报时，后一个会把前一个还没 rename 的半截文件搬走，
  // 落盘的就是混在一起的残文。带上 pid + 时间戳，谁写谁的。
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`
  try {
    fs.writeFileSync(tmp, String(text ?? ''), 'utf8')
    fs.renameSync(tmp, file)
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch { /* 可能根本没建出来 */ }
    throw e
  }
  return file
}

/* ------------------------------------------------------------------ *
 * 五个动作
 * ------------------------------------------------------------------ */

/**
 * 立项简报：把一句话想法压成可执行的简报。
 *
 * 只出文档，不动任何已有设定 —— 简报是给人看的，作者认可了自己抄进「本书详情」。
 * 自动写进去会覆盖作者已经定下的东西，那是这一条线不该有的权力。
 */
export async function brief(projectId, opts = {}) {
  const p = store.readProject(projectId)
  const idea = trim(opts.idea || p.idea || '', 4000)
  if (!idea.trim()) throw new Error('先写一句这本书想讲什么')
  const builtin = {
    system: '你是小说立项策划编辑。只整理作者给的想法，不替他发明设定。只输出 Markdown。',
    user:
      '【项目现状】\n{{projectCtxText}}\n\n【作者想法】\n{{idea}}\n\n' +
      '整理成立项简报：定位、核心卖点、人物与关系、主线冲突、篇幅与节奏、交付边界、待确认。' +
      '推测项一律写成待确认，不得写成既定事实。',
  }
  const spec = lineSpec('promptAgentBrief', builtin, {
    projectCtxText: projectCtx(projectId),
    historyText: historyText(projectId),
    toolCatalog: '（这条线没有工具表：你不调用工具，只交一份文档）',
    systemShort: LINE_SHORT,
    idea,
    audience: trim(opts.audience || '', 500),
    scope: trim(opts.scope || '', 500),
    mustKeep: trim(opts.mustKeep || '', 2000),
  })
  const r = await once(projectId, STAGE_OF.brief, spec)
  const text = r.text.trim()
  if (!text) throw new Error('模型这次没返回内容，再点一次')
  const file = writeBookFile(projectId, '立项简报', text)
  return { text, file, warning: r.warning }
}

/**
 * 写一章正文。
 *
 * 已经写过的章节默认不覆盖：那是作者的字。要覆盖得显式传 overwrite。
 */
export async function draft(projectId, opts = {}) {
  const chapterId = String(opts.chapterId || '')
  if (!chapterId) throw new Error('先选一章')
  const existing = chapterText(projectId, chapterId)
  if (existing.trim() && !opts.overwrite) {
    throw new Error('这一章已经有正文了。要整章重写就明确点「覆盖」，或者先备份')
  }
  const ms = manuscript.listManuscript(projectId)
  const idx = ms.chapters.findIndex((c) => c.id === chapterId)
  const builtin = {
    system: '你是这本书的执笔。按章纲写正文，不写大纲、不写剧本。只输出正文。',
    user:
      '【项目现状】\n{{projectCtxText}}\n\n【历史】\n{{historyText}}\n\n' +
      '【工具表】\n{{toolCatalog}}\n\n【读者与风格】\n{{systemShort}}\n\n' +
      '【书名】\n{{title}}\n\n【本章】\n{{chapterInfo}}\n\n【人物状态】\n{{characterStates}}\n\n' +
      '【本章蓝图】\n{{blueprint}}\n\n【上一章结尾】\n{{previousEnding}}\n\n' +
      '【写作风格】\n{{writingStyle}}\n\n写第 {{chapterNo}} 章正文，约 {{wordNumber}} 字。' +
      '按本章章纲与本章蓝图把这一章完整写出来，不提前写后面章节的剧情；上一章结尾只作衔接边界，不得重演。\n\n' +
      DESLOP_RULE,
  }
  const target = wordNumber()
  const spec = lineSpec('novelFirstDraft', builtin, {
    projectCtxText: projectCtx(projectId, chapterId),
    historyText: historyText(projectId, chapterId),
    toolCatalog: '（这条线没有工具表：你不调用工具，只交一章正文）',
    systemShort: LINE_SHORT,
    title: store.readProject(projectId)?.title || '',
    chapterNo: String(idx + 1),
    chapterInfo: chapterInfo(projectId, chapterId),
    characterStates: characterStates(projectId) || '（还没建人物卡）',
    blueprint: blueprint.blueprintDigest(
      blueprint.readBlueprints(projectId)?.byId?.[chapterId] || {},
    ),
    previousEnding: previousEnding(projectId, chapterId) || '（这是第一章）',
    wordNumber: String(target),
    writingStyle: styleProfile.profileDigest(projectId) || '',
  })
  const r = await onceChapterAtLeastTarget(projectId, STAGE_OF.draft, spec, target)
  const w = await writeWithDeslop(projectId, chapterId, r.text, target)
  return {
    chapterId,
    text: w.text,
    stats: w.stats,
    before: existing.length,
    warning: r.warning,
    deslop: w.deslop,
  }
}

/**
 * 连贯性检查：只出问题清单，不动正文。
 *
 * 这是有意的分工 —— 检查改一个字都会让「哪些是我写的」变得说不清。
 */
export async function check(projectId, opts = {}) {
  const chapterId = String(opts.chapterId || '')
  if (!chapterId) throw new Error('先选一章')
  const text = chapterText(projectId, chapterId)
  if (!text.trim()) throw new Error('这一章还没有正文，没什么可查的')
  const builtin = {
    system: '你是这本小说的连贯性审稿人。只找与已定事实冲突的地方，只输出 JSON。',
    user:
      '【项目现状】\n{{projectCtxText}}\n\n【人物状态】\n{{characterStates}}\n\n' +
      '【正文】\n{{chapterContent}}\n\n找出这一章与已定设定、人物状态、前文之间的矛盾。' +
      '只输出 JSON：{"issues":[{"severity":"P0","dimension":"事实与设定","quote":"正文原句","reason":"冲突来源","suggestion":"最小修法"}]}',
  }
  const spec = lineSpec('novelConsistencyCheck', builtin, {
    projectCtxText: projectCtx(projectId, chapterId),
    historyText: historyText(projectId, chapterId),
    toolCatalog: '（这条线没有工具表：你不调用工具，只交一份问题清单）',
    systemShort: LINE_SHORT,
    chapterContent: text,
    characterStates: characterStates(projectId) || '（还没建人物卡）',
    globalSummary: historyText(projectId, chapterId) || '（前面还没有正文）',
    worldBuilding: worldBuilding(projectId) || '（世界观还是空的）',
    reviewFocus: trim(opts.focus || '', 1000),
  })
  const r = await once(projectId, STAGE_OF.check, spec, true)
  let parsed
  try {
    parsed = extractJson(r.text)
  } catch {
    throw new Error('模型这次没按 JSON 回，再点一次；还不行就在「模型分工」里给「查与改」换一个更稳的模型')
  }
  const issues = Array.isArray(parsed?.issues) ? parsed.issues : []
  return {
    chapterId,
    issues,
    counts: {
      P0: issues.filter((x) => String(x?.severity).toUpperCase() === 'P0').length,
      P1: issues.filter((x) => String(x?.severity).toUpperCase() === 'P1').length,
      P2: issues.filter((x) => String(x?.severity).toUpperCase() === 'P2').length,
    },
    warning: r.warning,
  }
}

/** 把问题清单压成一段给人/给模型看的文字。 */
function issuesText(issues) {
  const list = Array.isArray(issues) ? issues : []
  if (!list.length) return ''
  return list
    .map(
      (x, i) =>
        `${i + 1}. [${x?.severity || 'P1'}] ${x?.dimension || ''}｜${x?.reason || ''}` +
        (x?.quote ? `\n   原句：${x.quote}` : '') +
        (x?.suggestion ? `\n   改法：${x.suggestion}` : ''),
    )
    .join('\n')
}

/**
 * 按意见重写这一章。
 *
 * 两种入口：带 issues（刚跑完检查）走 novelRefineChapter，带 report（作者自己粘的
 * 一段意见）走 novelRefineFromReview。分成两份模板是因为前者是结构化清单、后者
 * 是自由文本，喂给模型时该给的提示不一样。
 */
export async function refine(projectId, opts = {}) {
  const chapterId = String(opts.chapterId || '')
  if (!chapterId) throw new Error('先选一章')
  const draftText = chapterText(projectId, chapterId)
  if (!draftText.trim()) throw new Error('这一章还没有正文，先写再改')

  const report = trim(opts.report || '', 20000)
  const issues = Array.isArray(opts.issues) ? opts.issues : []
  const notes = issues.length ? issuesText(issues) : report
  if (!notes.trim()) throw new Error('没有要改的地方：先跑一次检查，或者把意见粘进来')

  const isFreeform = !issues.length

  if (isFreeform) {
    const builtin = {
      system: '你是这本书的修订者。只按给出的意见改，不改别的。只输出修订后的完整正文。',
      user:
        '【项目现状】\n{{projectCtxText}}\n\n【历史】\n{{historyText}}\n\n' +
        '【工具表】\n{{toolCatalog}}\n\n【读者与风格】\n{{systemShort}}\n\n' +
        '【本章】\n{{chapterInfo}}\n\n' +
        '【正文】\n{{draftContent}}\n\n【要改的地方】\n{{reviewReport}}\n\n' +
        '{{userRefinePrompt}}\n\n改完只输出完整正文，约 {{wordNumber}} 字。\n\n' + DESLOP_RULE,
    }
    const target = wordNumber()
    const spec = lineSpec('novelRefineFromReview', builtin, {
      projectCtxText: projectCtx(projectId, chapterId),
      historyText: historyText(projectId, chapterId),
      toolCatalog: '（这条线没有工具表：你不调用工具，只交一版改好的正文）',
      systemShort: LINE_SHORT,
      chapterInfo: chapterInfo(projectId, chapterId),
      reviewReport: notes,
      draftContent: draftText,
      userRefinePrompt: trim(opts.extra || '', 2000),
      wordNumber: String(target),
    })
    const r = await onceChapterAtLeastTarget(projectId, STAGE_OF.refineFromReview, spec, target)
    const w = await writeWithDeslop(projectId, chapterId, r.text, target)
    return { chapterId, text: w.text, stats: w.stats, before: draftText.length, mode: 'report', warning: r.warning, deslop: w.deslop }
  }

  const builtin = {
    system: '你是这本书的修订者。只按清单里的每一条改，没点到的地方不要动。只输出修订后的完整正文。',
    user:
      '【项目现状】\n{{projectCtxText}}\n\n【历史】\n{{historyText}}\n\n' +
      '【工具表】\n{{toolCatalog}}\n\n【读者与风格】\n{{systemShort}}\n\n' +
      '【本章】\n{{chapterInfo}}\n\n' +
      '【全局写作要求】\n{{globalGuidance}}\n\n【写作风格】\n{{writingStyle}}\n\n' +
      '【正文】\n{{draftContent}}\n\n【要改的地方】\n{{reviewNotes}}\n\n' +
      '改完只输出完整正文，约 {{wordNumber}} 字。\n\n' + DESLOP_RULE,
  }
  const target = wordNumber()
  const spec = lineSpec('novelRefineChapter', builtin, {
    projectCtxText: projectCtx(projectId, chapterId),
    historyText: historyText(projectId, chapterId),
    toolCatalog: '（这条线没有工具表：你不调用工具，只交一版改好的正文）',
    systemShort: LINE_SHORT,
    draftContent: draftText,
    chapterInfo: chapterInfo(projectId, chapterId),
    reviewNotes: notes,
    globalGuidance: styleProfile.profileDigest(projectId) || '',
    wordNumber: String(target),
    writingStyle: styleProfile.profileDigest(projectId) || '',
  })
  const r = await onceChapterAtLeastTarget(projectId, STAGE_OF.refine, spec, target)
  const w = await writeWithDeslop(projectId, chapterId, r.text, target)
  return { chapterId, text: w.text, stats: w.stats, before: draftText.length, mode: 'issues', warning: r.warning, deslop: w.deslop }
}

/** 统一入口：IPC 只认一个函数，action 决定去哪。 */
export async function run(projectId, action, opts = {}) {
  const a = String(action || '')
  if (!ACTIONS.includes(a)) throw new Error(`未知的文本线动作：${a}`)
  const id = String(projectId || '')
  if (!id) throw new Error('先选一本书')
  store.readProject(id) // 书不存在就在这里抛，别让下游拿半个状态去拼提示词
  if (a === 'brief') return brief(id, opts)
  if (a === 'draft') return draft(id, opts)
  if (a === 'check') return check(id, opts)
  if (a === 'refine') return refine(id, opts)
  return refine(id, opts) // refineFromReview 走同一条实现，靠 opts 里有没有 issues 分岔
}

export { threadDigest }
