/**
 * 漫剧工坊 —— 创作流程编排（卡牌流）
 *
 * 想法 → 大纲卡 →（停，等用户确认）→ 剧本卡 + 台词卡 → 图片卡 → 视频卡 → 音频卡
 *
 * 每一步都是可重入的：读项目 → 拼 prompt → 调模型 → 解析 → 写回项目。
 * 每张卡都能重新生成，旧版进 versions[]，不覆盖。
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { readProject, writeProject, subDir, subDirIn, projectPath, loadConfig, createProject, writeNovelText, readNovelText } from './store.js'
import { chat } from './llm.js'
import { isQuotaError, quotaError, QUOTA_CODE } from './errors.js'
import { readCache, writeCache, readTaskState, writeTaskState, clearTaskState, cacheKey } from './task-state.js'
import { generateImage, enhanceImageViaComfy } from './image.js'
import { refCapOf } from './model-refcap.js'
import { composePrompt, composeNegative, getStyle, styleEmphasis, stripStyleNoise, dropTagsAlreadyIn, stripSceneGlow, SHOWCASE_GLOW_NEGATIVE, SHOWCASE_CONTRAST, SHOWCASE_STYLE_LOCK, PORTRAIT_STYLE_EXTRA, PORTRAIT_STYLE_BASE, stripPhotoTexture, SHOT_ACTION_LOCK } from './styles.js'
import { cropBottomTo, cropHeadShot, buildFaceRef, unbleachPortrait, concatAudio, normalizeVideo, probe, runFfmpeg } from './assemble.js'
import { ensureStyleTranslated } from './style-i18n.js'
import { generateVideo } from './video.js'
import { enhanceVideo } from './enhance.js'
import * as tts from './tts.js'
import { generationStyleFor } from './flow/style-extract.js'
import { speechParamsFor } from './flow/emotion-voice.js'
import * as novel from './novel.js'
import * as manuscript from './manuscript.js'
import { normalizeMode } from './modes.js'
import { allocateChapterId, reserveChapterIds, assertChapterName } from './chapter-identity.js'
import {
  emptyCard, pushFileVersion, pushDataVersion, currentOf, currentFile, selectVersion,
  normalizeShot, normalizeProject, normalizeChapter, normalizeCharacter,
  characterAnchor, characterViewFile, findCharacter, characterDisplayName, pickRefView, pickRefViews, REF_VIEWS,
  defaultFormOf, formsOf, isMultiForm, pendingFormIdentityStats,
} from './cards.js'
import { formRefGroups, formRefLabel, resolveRefCharacter } from './form-ref.js'
import {
  promptShotPlan, promptShotScript, promptRewriteShot, promptChat,
  promptNovelSummary, promptMergeSummary, promptReviseSummary, promptChapterCards, promptVoiceProfile,
  promptCharacterProfile, promptExtractCharacters, promptClusterCharacterForms, promptSplitFormIdentity, promptCharacterShowcase, promptVisualEn,
  promptLineEmotions,
  promptChapterDigest, promptMergeChapterDigest,
  extractJson,
} from './prompt.js'
import { auditShots, buildQaNote, chooseBetter, withShots } from './shot-qa.js'
import { shotScenePrefix, dropPropsForNear, trimAnchorForNear } from './shot-scene.js'
import { continuityAnchorForShot, stableShotSeed, stripIdentityConflicts, shotIdentityPrefix, SHOT_HAND_GUARD } from './shot-continuity.js'

// ---------------------------------------------------------------------------
// 角色画像字数门槛（模块作用域！）
//
// 2026-11-09 修过一个回归：这几个常量/函数一度被塞进 extractCharactersFromNovel 的
// 函数体里，结果 regenerateCharacterProfile（另一条函数）调用 isThinAppearance 时
// 直接 ReferenceError —— 界面上表现为「重新生成角色描述」157 张卡全部失败。
// 它们被「读正文拆角色」和「生成角色描述」两条流程共用，必须放在模块顶层。
// ---------------------------------------------------------------------------

/** 补写轮压给模型的那句要求：只讲一件事，把每组画像写到 150 字以上。 */
const EXPAND_NOTE = '这一轮**只做一件事**：把每一组的 appearance 重新写到 150-220 字之间（中文，数一下字数，不够就继续写）。'
  + '分组结果保持原样，不要增删形态、不要改形态名。'
  + '新增篇幅要写具体的身体细节（身高体型的准确描述、脸型、眼型眼色、眉眼鼻唇的具体形态、肤色、发长发型、喉结/疤痕/痣/肌肉纤弱程度这类特征），'
  + '不要用「清秀」「漂亮」「普通」这类空词凑字数，也不要把服装和表情写进去。'
  + '不许为了凑字数编造原文里没有的长相，原文没写就写「原文未细写」。'

const MIN_APPEARANCE_CHARS = 120
const MIN_APPEARANCE_CHARS_STRICT = 150

/** 这条 appearance 够不够「能拿去出图」。 */
function isThinAppearance(text) {
  return String(text || '').replace(/\s+/g, '').length < MIN_APPEARANCE_CHARS
}

function cfgLlm() {
  return loadConfig().llm
}

function composeProjectPrompt(project, options, shot = {}) {
  const { hint } = generationStyleFor(project, shot)
  return composePrompt({ ...options, extra: [options.extra, hint].filter(Boolean).join(', ') })
}

function composeProjectNegative(project, styleId, extra = '', priority = '') {
  const { negative } = generationStyleFor(project)
  return composeNegative(styleId, extra, [negative, priority].filter(Boolean).join(', '))
}

/** 禁止模型先写思考过程的强指令 —— 思考型模型（如 DeepSeek-V4.1-Flash）会先输出推理，把 JSON 埋在后面。 */
const NO_THINKING = `

【输出格式（最高优先级）】
直接输出 JSON 本体。不要写任何思考过程、不要写「我需要…」「先规划…」这类推理，不要列清单，不要解释。
第一个字符必须是 { 或 [，最后一个字符必须是 } 或 ]。`


/**
 * 批量任务的「软取消」开关。
 *
 * 2026-11-11 修的坑：进度条上的取消按钮以前只改前端标记，主进程根本不知道，
 * 照样把剩下的角色/镜头全画完。这里补上主进程侧的开关。
 *
 * 刻意**不用** AbortController：老板选的是「等这一张画完再停」——正在跑的那一张
 * 额度和时间已经花出去，掐断只会白扔。所以标记只在每条循环的边界处检查，
 * 并且不再往单条出图/配音/视频里传 signal，正在跑的请求一定会自然跑完。
 *
 * 一次批量任务开跑前由前端调 resetSoftCancel() 清掉，避免上一次的取消串到下一次。
 */
// 按项目记：小说模式点「暂停」不该把短剧模式那边的批量出图也停掉（用户 m39805）。
// '*' 表示「全局取消」，退出、切项目这种清场才用得到。
const softCanceled = new Set()

/** 点取消：置位，等当前这一条做完后循环自行跳出。 */
export function requestSoftCancel(projectId = '') {
  softCanceled.add(String(projectId || '*'))
  return true
}

/** 新任务开跑前清标记。 */
export function resetSoftCancel(projectId = '') {
  // 给了项目只清它；不给就清全局标记（不动别人项目自己的）
  if (projectId) softCanceled.delete(String(projectId))
  else softCanceled.delete('*')
  return true
}

/** 当前是否已请求取消（只给本模块的批量循环用）。 */
export function isSoftCanceled(projectId = '') {
  if (softCanceled.has('*')) return true
  return projectId ? softCanceled.has(String(projectId)) : false
}

async function callJson(promptSpec, { signal, temperature, llm: llmOverride } = {}) {
  // 只传需要覆盖的字段。整个 cfg.llm 展开会把顶层脏字段带进来，覆盖 resolveLlm() 解析出的
  // apiKey / baseUrl / model（历史 bug：设置里填了 key，调用却报「还没填 API Key」）。
  // llmOverride 可选：{ providerId, model } —— 给「读正文抽角色」这类长任务指定一条
  // 与全局 active 不同的通道（例如账号没额度时临时路由到别家），不影响其它调用。
  const cfg = cfgLlm()
  // 账号型通道会抛「所有账号都在冷却中（约 X 分钟后恢复）。额度用完就等它重置。」
  // 这类也算瞬时错误——长任务按「慢没关系、精准优先」的策略耐心等，不要半途崩掉。
  const RATE_RE = /频率超限|请求频率|rate.?limit|限流|超限|429|413|too many|请求过于频繁|请稍后重试|请求太快|free usage|冷却|恢复|分钟|额度用完|重置|稍后/i
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms))
  const run = async (extraUser = '', budget = cfg.maxTokens) => {
    let lastErr
    // 最多等 ~4 分钟（3+6+12+24+40+40+40+40s），够覆盖账号层 1 分钟冷却 / 服务端限频恢复。
    // 欠费 / 模型不存在 / 参数错这类非限频错误立刻抛，别白等。
    const MAX_ATTEMPTS = 8
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      try {
        return await chat({
          messages: [
            { role: 'system', content: promptSpec.system + NO_THINKING },
            { role: 'user', content: promptSpec.user + extraUser },
          ],
          llm: { temperature: temperature ?? cfg.temperature, maxTokens: budget, ...(llmOverride || {}) },
          jsonMode: true,
          signal,
        })
      } catch (e) {
        lastErr = e
        // 额度/欠费类：重试一百次也不会好，只会白等 4 分钟再报错。
        // 立刻抛出去，让上层落断点、把任务切到暂停态等用户换模型。
        if (isQuotaError(e)) throw e
        if (!RATE_RE.test(String(e?.message || e)) || attempt === MAX_ATTEMPTS - 1) throw e
        const wait = Math.min(3000 * Math.pow(2, attempt), 40000)
        await sleep(wait)
      }
    }
    throw lastErr
  }

  // 0 = 不设上限（core/llm.js outLimit 会省掉这个字段）。这种情况下加码没有意义，
  // 重试只收紧提示词，不再硬塞一个数字上限（用户 m41697）。
  const noLimit = !(Number(cfg.maxTokens) > 0)
  const bigger = noLimit ? 0 : Math.min(32000, Math.round((cfg.maxTokens || 16000) * 1.5))
  let r
  try {
    r = await run()
  } catch (e) {
    // chat 层也可能直接抛「输出被截断」：思考型模型先吐 reasoning_content 把额度
    // 吃光、content 直接是空的（core/llm.js chatOpenai 的 finish_reason==='length' 分支）。
    // 这类错误进不到下面的 extractJson catch，得在这里接住，用更大额度 +
    // 更紧凑提示重问一次，别让整本抽取跑到第 48 段才整批失败。
    if (!/截断/.test(e.message) || (!noLimit && bigger <= (cfg.maxTokens || 0))) throw e
    r = await run('\n\n（上次输出被截断了。这次请更紧凑：每条描述一句话写完，但 JSON 必须完整闭合。）', bigger)
  }
  try {
    return extractJson(r.text)
  } catch (e) {
    // 两种情况都会到这里：
    //   ① 大 JSON 被截断（一次十几镜、每镜要求写满细节）→ 加码重问
    //   ② 思考型模型先输出推理，JSON 根本没写（或埋得太深）→ 明令禁止思考再问一次
    const truncated = /不是合法 JSON/.test(e.message)
    const noJson = /找不到 JSON/.test(e.message)
    if (!truncated && !noJson) throw e

    const canRetry = truncated && (noLimit || bigger > (cfg.maxTokens || 0))
    if (!canRetry && !noJson) throw e

    const r2 = await run(truncated
      ? '\n\n（上次输出被截断了。这次请更紧凑：画面描述一句话写完，但 JSON 必须完整闭合。）'
      : '\n\n（上次你没输出 JSON，只在写推理。这次直接从 { 开始，只输出 JSON。）',
    canRetry ? bigger : cfg.maxTokens)

    // 重试还失败就把两种错误都带上，别只报一个让人猜
    try {
      return extractJson(r2.text)
    } catch (e2) {
      throw new Error(`${e.message.slice(0, 120)}｜重试后：${e2.message.slice(0, 160)}`)
    }
  }
}

/** 项目根下的相对路径，统一正斜杠，方便存 json 与喂给 manju:// 协议。 */
function rel(p, abs) {
  return path.relative(p, abs).split(path.sep).join('/')
}

/** 当前要操作哪一章。没传就取第一章（老项目只有一个默认章）。 */
function pickChapter(p, chapterId) {
  if (!Array.isArray(p.chapters) || !p.chapters.length) return null
  return (chapterId && p.chapters.find((c) => c.id === chapterId)) || p.chapters[0]
}

/**
 * 这一镜属于哪一章 —— 用来决定它的产物落在哪个子文件夹。
 *
 * 为什么按章节分目录（2026-11-27 用户提）：一集上千个图/视频全平铺在 images/ 里，
 * 资源管理器里根本翻不到「第 2 章那些镜头」。
 *
 * 拿不到章节 id 时返回空串，调用方走 subDir()（老的一级目录），
 * 这样「没有章节的老项目」和「章节被删了的孤儿镜头」都不会写到一个叫 undefined 的目录里。
 */
function chapterGroupOf(p, shot) {
  const cid = String(shot?.chapterId || '').trim()
  if (cid) return cid
  // 镜头没标章节：老数据只有一个默认章，那就是它
  const list = Array.isArray(p?.chapters) ? p.chapters : []
  return list.length === 1 ? String(list[0].id || '').trim() : ''
}

/** 角色资产的目录名用角色 id（CH03），不用名字 —— 改名字不能让整包立绘失踪。 */
function characterGroupOf(ch) {
  return String(ch?.id || '').trim()
}

/**
 * 一个介质大类下所有"可能放了这个文件"的目录：一级目录本身 + 它下面的子目录。
 *
 * 为什么需要：镜头产物按章节分（images/C01/），角色产物按角色分（characters/CH03/）。
 * 删除 / 清理这类"按镜号扫一遍"的动作如果只读一级目录，就会以为已经清干净了，
 * 磁盘上却还留着整章的文件 —— 而界面上什么都看不出来，用户只会觉得"硬盘越来越满"。
 *
 * 只下潜一层：章节 / 角色目录都是扁平的，再往下是 versions/（那是按卡精确寻址的结构，
 * 不能靠"扫一遍"去动它）。
 *
 * @returns {Promise<string[]>} 绝对目录列表，一级目录排在前面
 */
async function mediaSubDirs(root, sub) {
  const top = path.join(root, sub)
  const out = [top]
  let entries = []
  try {
    entries = await fs.readdir(top, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    // 跳过隐藏的临时目录（audios/.tmp-S01-v2-xxx 是配音时的半成品，由 finally 自己清）
    if (!e.isDirectory() || e.name.startsWith('.')) continue
    out.push(path.join(top, e.name))
  }
  return out
}

// ------------------------------------------------------------------ 剧本卡 + 台词卡

/** 从大纲一次性拆出全部剧本卡与台词卡。只替换这一章的镜头，别的章不动。 */
export async function generateShots(projectId, { chapterId = '', extra = '', signal, onProgress, llm = null } = {}) {
  // llm 可选：{ providerId, model }，给测试或指定通道用；不传就走设置里当前那条。
  const llmOverride = llm?.providerId ? { providerId: llm.providerId, model: llm.model } : null
  const p = await readProject(projectId)
  const ch = pickChapter(p, chapterId)

  // 正文有两个存放处，判「有没有正文」必须两边都看。
  //   短剧模式导入 TXT：原文整本落在 novel.txt，章节卡上**只有字数、没有 source**
  //   识别小说 / 单章导入：原文同时写进章节卡的 source
  // 2026-12-06 审计（R127）：原来这里只看 `ch.source`，于是短剧模式（主模式）
  // 导入 TXT 之后每一章都被判成「还没有正文」，点拆分镜直接报错卡死 ——
  // 而左边章节卡明明写着「70 字」。新用户第一次用就会撞上。
  // 改走 chapterSourceText：卡片有就用卡片，没有就按章号回 novel.txt 里切回来。
  let rawText = ''
  try {
    rawText = await chapterSourceText(p, ch)
  } catch {
    rawText = ''
  }
  if (!String(rawText || '').trim()) {
    throw new Error('这一章还没有正文。先在章节卡里贴进正文，再拆分镜。')
  }
  onProgress?.({ phase: 'shots', message: `正在拆「${ch.name}」的分镜…` })

  // 台词和动作要照原文写，不能靠模型自己编。
  // 超长章先分段概括再合并（和章节卡同一套），不要截掉后半章。
  let chapterText = ''
  try {
    chapterText = String(rawText).length > SHOTS_SOURCE_MAX
      ? await digestForChapter(rawText, { name: ch?.name, signal, onProgress })
      : String(rawText)
  } catch {
    chapterText = ''
  }
  if (!String(chapterText || '').trim()) chapterText = String(rawText)

  // 这一步只回一个数字，本来很便宜；但免费聚合网关会把请求排到十几分钟，
  // 所以给它自己的超时：超了或报错就交给下面的确定性兜底，不把整章卡死。
  // 先让模型自己判断这一章该切多少镜：不看时长、不按字数，纯按内容。
  let plan = null
  {
    const planCtl = new AbortController()
    const planTimer = setTimeout(() => planCtl.abort(new Error('拆镜规划超时')), 480000)
    const relay = () => planCtl.abort(signal?.reason)
    if (signal) {
      if (signal.aborted) relay()
      else signal.addEventListener('abort', relay, { once: true })
    }
    try {
      plan = await callJson(
        promptShotPlan({ chapter: ch.name || '', chapterText, styleId: p.style }),
        { signal: planCtl.signal, temperature: 0.5, llm: llmOverride },
      )
    } catch {
      plan = null
    } finally {
      clearTimeout(planTimer)
      if (signal) signal.removeEventListener('abort', relay)
    }
  }
  // 确定性兜底：SYSTEM 里若有「废镜要少」一类口径，模型偶尔会少切（2500 字的章压到 30 多镜）。
  // 原文平均每镜超过 30 字就是 PPT 级（密度参考：20-30 字 = 一个可拍单元），这时按字数把镜数顶上去。
  // 只兜底、不封顶：模型给得比这个数大，就照模型的来。
  const srcChars = String(chapterText || '').replace(/\s+/g, '').length
  const floor = Math.ceil(srcChars / 30)
  const plannedRaw = Number(plan?.shotCount) || 0
  const planned = Math.min(200, Math.max(1, plannedRaw, floor))
  if (!planned) throw new Error('模型没给出这一章该拆多少镜')

  // 一次写太多镜会把输出撑爆：每镜要写画面 + 视频提示词，几千 token 根本不够
  // （模型写到一半被截断，报「不是合法 JSON」）。所以按镜数分批，写完再拼起来。
  const batches = splitIntoBatches(planned, SHOT_BATCH)
  // 每批只喂自己那段原文（见 sliceChapterText 的说明）：不切就会漏台词。
  const textSlices = sliceChapterText(chapterText, batches)
  onProgress?.({
    phase: 'shots',
    index: 0,
    total: batches.length,
    message: `按内容定 ${planned} 镜${plan?.reason ? `（${String(plan.reason).slice(0, 40)}）` : ''}`,
  })
  const list = []
  // 整章共用一份「主名 ↔ 别名」角色表：每批都喂同一张，跨批才不会一会儿叫
  // 「商店老板」、一会儿叫「老张」。只从 p.characters 现成的 aliases 拼，绝不改角色卡。
  // 它进了 spec → cacheKey 跟着变，旧缓存里乱叫名字的结果不会再被回放。
  const roster = buildCharacterRoster(p, chapterText)

  // 断点：拆一批要几十秒，撞上没额度不该从头再来。
  // 每批的模型输出按「提示词内容指纹」缓存，续跑时前面几批直接回放、不再花钱。
  const SHOTS_KIND = 'shots'
  const startedAt = Date.now()
  const savePaused = (why, doneBatches) => {
    try {
      writeTaskState(projectId, SHOTS_KIND, {
        title: ch?.name ? `拆分镜 · ${ch.name}` : '拆分镜',
        status: 'paused',
        startedAt,
        total: batches.length,
        done: Array.from({ length: doneBatches }, (_, i) => i + 1),
        pending: Array.from({ length: Math.max(0, batches.length - doneBatches) }, (_, i) => doneBatches + i + 1),
        failed: [],
        reason: String(why || '').slice(0, 200),
        chapterId: ch?.id || '',
      })
    } catch { /* 断点写不进去不影响主流程 */ }
  }

  for (const [bi, batchSize] of batches.entries()) {
    // 软取消：这一批写完就停，前面写好的批次保留。
    if (softCancel) break
    const from = list.length + 1
    if (batches.length > 1) {
      onProgress?.({ phase: 'shots', index: bi, total: batches.length, message: `正在写第 ${bi + 1} 批（第 ${from} 镜起 · ${batchSize} 镜）…` })
    }
    // 后面的批次要接着前面的写。这里刻意只说「写了几镜、从第几镜接」，
    // 不把前面每镜的画面再贴一遍 —— 贴了提示词变长，模型会开始写英文推理，JSON 就没了。
    // 这一批负责原文的哪一段：给了段就只拆这一段，覆盖才是确定的。
    const slice = textSlices[bi] ?? chapterText
    const sliceEnd = from + batchSize - 1
    let carry = batches.length > 1
      ? `这一章共 ${planned} 镜。已经写完前 ${list.length} 镜，这一批从第 ${from} 镜开始，写 ${batchSize} 镜（第 ${from}-${sliceEnd} 镜）。
【这一批只负责下面这段原文】原文已经按顺序切好，这一段就是第 ${from}-${sliceEnd} 镜要拍的内容。
只把这一段拆开写，不要写这一段之外的情节，也不要跳过这一段里的对白。
这一段里的每一句人物对话都必须落进 lines（谁说的、原话是什么），不许改写、不许省略、不许并成一句。`
      : ''
    // 上一批最后出场的人物（已归一成主名）：帮模型把「他/她/男孩」这类指代接上，
    // 但不贴前面每镜的画面 —— 贴了提示词变长，模型会开始写英文推理、JSON 就崩了。
    if (carry && list.length) {
      const { safeMap } = characterIndex(p.characters)
      const tail = list.slice(-2).flatMap((s) => [
        ...(Array.isArray(s?.refCharacters) ? s.refCharacters : []),
        ...(Array.isArray(s?.lines) ? s.lines.map((l) => l?.who) : []),
      ]).map((n) => safeMap.get(String(n || '').trim()) || String(n || '').trim()).filter(Boolean)
      const cast = [...new Set(tail)]
      if (cast.length) carry += '\n上一批结尾出场的角色（主名）：' + cast.slice(0, 6).join('、') + '。「他/她」这类指代按这些主名和角色表里的外形接着判断。'
    }
    const mkSpec = (extraNote) => promptShotScript({
      chapter: ch.name || '',
      chapterText: batches.length > 1 ? slice : chapterText,
      aspectRatio: p.aspectRatio,
      styleId: p.style,
      extra: extraNote ? `${extra ? `${extra}；` : ''}${extraNote}` : extra,
      count: batchSize,
      total: planned,
      from,
      carry,
      roster,
    })
    const spec = mkSpec('')
    const ck = cacheKey(JSON.stringify(spec))
    const cached = readCache(projectId, SHOTS_KIND, ck)
    let raw
    let fresh = false
    if (cached !== undefined) {
      raw = cached
      if (batches.length > 1) {
        onProgress?.({ phase: 'shots', index: bi, total: batches.length, message: `第 ${bi + 1}/${batches.length} 批用上次的结果（不重复花钱）` })
      }
    } else {
      try {
        raw = await callJson(spec, { signal, temperature: 0.8, llm: llmOverride })
      } catch (e) {
        if (signal?.aborted) throw e
        if (isQuotaError(e)) {
          savePaused(e?.message || e, bi)
          throw quotaError(e?.message || e)
        }
        throw e
      }
      fresh = true
    }
    let part = Array.isArray(raw) ? raw : raw?.shots
    // 结构不对的响应不进缓存，否则每次续跑都会回放同一份坏结果
    if (!Array.isArray(part) || !part.length) throw new Error(`第 ${bi + 1} 批分镜为空`)

    // 空镜校验：模型偶尔漏写画面，空着存进去这张卡就废了。
    // 发现空镜就把这一批整批重写（最多 2 次），仍写不出来就报错停住，不落空镜。
    let bad = badShots(part)
    for (let attempt = 0; bad.length && attempt < 2; attempt++) {
      onProgress?.({
        phase: 'shots',
        index: bi,
        total: batches.length,
        message: `第 ${bi + 1} 批有 ${bad.length} 镜没写画面（${bad.slice(0, 4).join('、')}），重写这一批…`,
      })
      const retrySpec = mkSpec(
        `上一批有 ${bad.length} 镜的 visualZh 或 visualEn 是空的（${bad.slice(0, 6).join('、')}）。`
        + '这一批每一镜都必须把 visualZh 和 visualEn 写满，一个字都不许留空。',
      )
      const raw2 = await callJson(retrySpec, { signal, temperature: 0.7, llm: llmOverride })
      const part2 = Array.isArray(raw2) ? raw2 : raw2?.shots
      if (Array.isArray(part2) && part2.length) {
        part = part2
        bad = badShots(part)
      }
    }
    if (bad.length) {
      throw new Error(`第 ${bi + 1} 批有 ${bad.length} 镜反复写不出画面（${bad.slice(0, 6).join('、')}），先停在这里，不把空镜存进项目`)
    }
    // 对白漏检：这一段原文有 N 句引号对白，模型却几乎没写 lines（实测整批全空很常见，
    // 尤其是回家、洗澡这类「看起来只是画面」的段落）。漏台词比画面写短严重得多，
    // 所以整批重写一次，只有新结果确实多写了台词、且没有空镜时才采用。
    const linesCount = (arr) => (arr || []).reduce((a, s) => {
      const ls = Array.isArray(s?.lines) ? s.lines.filter((l) => String(l?.text ?? '').trim()) : []
      return a + ls.length
    }, 0)
    const quotesHere = countQuotes(batches.length > 1 ? slice : chapterText)
    const missed = missingQuotes(quotesHere, part)
    // 最多补三轮：一轮常常还是漏，后面几轮拿着剩下的漏句再压一次。
    // 补写是尽力而为 —— 无论补没补上，落盘前还会用原文引号全集做一次确定性兜底。
    for (let round = 0; round < 3; round++) {
      const missed = missingQuotes(quotesHere, part)
      if (!missed.length) break
      const covered = (arr) => quotesHere.length - missingQuotes(quotesHere, arr).length
      onProgress?.({
        phase: 'shots',
        index: bi,
        total: batches.length,
        message: `第 ${bi + 1} 批漏了 ${missed.length} 句台词（${missed.slice(0, 3).join(' / ').slice(0, 30)}…），补写这一批…`,
      })
      const retrySpec = mkSpec(
        `你刚才漏掉了这几句引号里的话，一句都不许省，必须按说话顺序落进对应镜头的 lines（谁说的、原话照抄）：`
        + missed.slice(0, 10).map((q) => `「${q}」`).join('；')
        + '。引号内的文字一律算台词，不许自己判断「这句不是对白」就跳过；这一段里其余的引号原句也照样要写全，不许因为补这几句就把别的漏掉。'
        + '镜头数可以比计划的再多几镜 —— 宁可多切一镜，也别把对白丢掉。'
        + '字幕不用你写，软件会按 lines 自动生成；不要输出 subtitle 字段。',
      )
      try {
        const raw3 = await callJson(retrySpec, { signal, temperature: 0.7, llm: llmOverride })
        const part3 = Array.isArray(raw3) ? raw3 : raw3?.shots
        if (Array.isArray(part3) && part3.length && !badShots(part3).length && covered(part3) > covered(part)) {
          part = part3
        }
      } catch (e) {
        if (signal?.aborted) throw e
        if (isQuotaError(e)) { savePaused(e?.message || e, bi); throw quotaError(e?.message || e) }
        break
      }
    }
    // —— 一次有界自检重做（2026-11-10）——
    // 第一遍输出用代码确定性查硬伤（空 / 被截断的 videoPromptZh、空 sfx、visualEn 混中文…）。
    // 只在「这批是新生成的」且真有硬伤时，最多追加一次模型调用；不叠加到
    // badShots(2 次) / missingQuotes(3 轮) 之上，避免为一点小毛病反复烧额度。
    // 重做结果必须「硬伤更少 + 没空镜 + 台词没丢」才采用，否则保留第一版。
    if (fresh) {
      const beforeQa = auditShots(part)
      if (beforeQa.hard.length) {
        onProgress?.({
          phase: 'shots', index: bi, total: batches.length,
          message: `第 ${bi + 1} 批自检发现 ${beforeQa.hard.length} 处硬伤，重做这一批一次…`,
        })
        try {
          const qaSpec = mkSpec(buildQaNote(beforeQa))
          const raw4 = await callJson(qaSpec, { signal, temperature: 0.7, llm: llmOverride })
          const part4 = Array.isArray(raw4) ? raw4 : raw4?.shots
          if (Array.isArray(part4) && part4.length) {
            const afterQa = auditShots(part4)
            const pick = chooseBetter(part, part4, beforeQa, afterQa)
            if (pick.adopt) { part = part4; raw = withShots(raw, part4) }
            onProgress?.({ phase: 'shots', index: bi, total: batches.length, message: pick.reason })
          }
        } catch (e) {
          if (signal?.aborted) throw e
          if (isQuotaError(e)) { savePaused(e?.message || e, bi); throw quotaError(e?.message || e) }
          onProgress?.({
            phase: 'shots', index: bi, total: batches.length,
            message: `自检重做没成功（${String(e?.message || e).slice(0, 40)}），保留第一版继续`,
          })
        }
      }
    }
    if (fresh) { try { writeCache(projectId, SHOTS_KIND, ck, raw) } catch { /* 缓存写不进去不影响这一批 */ } }
    list.push(...part)
  }

  if (!list.length) throw new Error('分镜剧本为空')

  // 导入小说的项目按「章号-镜号」编 id，不然两章的 S01 会撞在一起、共用同一批文件。
  const prefix = p.novel ? `${ch.id}-` : ''
  const shots = list.map((s, i) =>
    normalizeShot({ ...s, id: `${prefix}S${String(i + 1).padStart(2, '0')}`, chapterId: ch.id }, i),
  )
  // 时长不再收敛到任何目标：每镜多长是模型按戏判断的，成片总长就是它们相加。
  // 章节卡上显示的时长跟着改成实际总和，免得还挂着旧的那个数。
  ch.duration = shots.reduce((a, s) => a + (Number(s.duration) || 0), 0)
  // 台词只留角色真说的话：没有台词就空着，不再拿字幕冒充旁白塞进去。
  for (const s of shots) stripNarration(s)
  // 确定性兜底：以喂给模型的原文里的引号全集为准，把没落到任何镜 lines 的台词
  // 并进原文位置相邻、且已经有台词的镜（不新增镜、不改镜序与 id），
  // 并把每镜 subtitle 重算成 lines 原文拼接。模型补写轮次压不住的漏句在这里兜住；
  // 引号里多识别出来的内容留给用户自己在台词卡里删。
  const dlg = finalizeShotDialogue(shots, chapterText)
  if (dlg.added) {
    onProgress?.({ phase: 'shots', message: `按原文引号补齐了 ${dlg.added} 句漏掉的台词（共 ${dlg.quotes} 句）` })
  }
  // 角色名归一：模型照抄原文别称（商店老板/张叔…）的，按角色卡 aliases 换成主名。
  // 只在拆分镜落盘时做，不侵入用户手改路径；同名多形态卡只读、绝不改动。
  normalizeCharacterNames(shots, p.characters)

  for (const shot of shots) {
    shot.script = emptyCard()
    pushDataVersion(shot.script, scriptDataOf(shot))
    shot.linesCard = emptyCard()
    pushDataVersion(shot.linesCard, { lines: shot.lines })
  }

  // 保留其他章的镜头，按章节顺序重排
  const order = new Map(p.chapters.map((c, i) => [c.id, i]))
  p.shots = [...p.shots.filter((s) => s.chapterId !== ch.id), ...shots]
    .sort((a, b) => (order.get(a.chapterId) ?? 0) - (order.get(b.chapterId) ?? 0))

  p.stage = 'shots'
  await writeProject(normalizeProject(p))
  // 写盘成功才算跑完 —— 写盘失败时断点要留着，下次还能接着来
  try { clearTaskState(projectId, SHOTS_KIND) } catch { /* 清不掉不影响 */ }
  return shots
}


/**
 * 写文件但**永不覆盖已有文件**：重名就自动加 -2 / -3 后缀。
 *
 * 为什么单拎出来：图/视频/音频都是「一版一个文件」，靠文件名区分。
 * 任何一次同名写入都意味着**把别人的成品盖掉**，文件没了没法恢复。
 * 所以所有产物写入都走这里，宁可文件名带后缀，也不丢一个文件。
 *
 * @returns {Promise<string>} 实际写到的路径（可能就是 candidate，也可能带后缀）
 */
async function writeNoClobber(candidate, data) {
  // 2026-11-29 事故：CH320 的展示图落成 0 字节文件
  // （CH320-showcase-v2.png Length=0），随后它的立绘又拿这张空图当参考图去画。
  // 出图通道偶发返回空 buffer，而 writeFile 对空数据完全成功、不报错，
  // 于是「坏文件」被当成成品记进 versions，后面每一环都跟着错。
  // 在唯一落盘口拦住：空数据直接抛，宁可这一步失败重试，也不写出空文件。
  if (data == null) throw new Error(`写文件失败：出图通道没有返回数据（${path.basename(candidate)}）`)
  const size = typeof data === 'string' ? data.length : (data.byteLength ?? data.length ?? 0)
  if (!size) throw new Error(`写文件失败：出图通道返回了空文件（0 字节，${path.basename(candidate)}）`)
  let target = candidate
  let n = 2
  const ext = path.extname(candidate)
  const stem = candidate.slice(0, candidate.length - ext.length)
  while (await fs.access(target).then(() => true).catch(() => false)) {
    target = `${stem}-${n}${ext}`
    n++
    if (n > 100) throw new Error(`写文件失败：${candidate} 附近重名太多`)
  }
  await fs.writeFile(target, data)
  return target
}

/**
 * 台词卡只收「角色真的开口说的话」。
 *
 * 之前这里反过来做：没台词就把 subtitle 当旁白补一条，理由是「不然后面配音整镜空掉」。
 * 结果每张卡都被塞了一句画外音，用户看到的台词表根本不是剧里说的话。
 * 现在明确「没台词就是空着」——配音那一步本来就会跳过空台词的镜头。
 */
function stripNarration(shot) {
  if (!Array.isArray(shot.lines)) { shot.lines = []; return }
  shot.lines = shot.lines.filter((l) => {
    const who = String(l?.who ?? '').trim()
    const text = String(l?.text ?? '').trim()
    if (!text) return false
    // 「旁白 / 画外音 / 旁白（某某）」都不是角色对白
    return !/^(旁白|画外音|narrator|voice[- ]?over)$/i.test(who)
  })
  // 字幕是台词的字幕：没人说话就别挂一行画面解说在画面上。
  if (!shot.lines.length) shot.subtitle = ''
}

/** 剧本卡版本里存哪些字段。 */
function scriptDataOf(shot) {
  return {
    name: shot.name,
    duration: shot.duration,
    shotSize: shot.shotSize,
    cameraMove: shot.cameraMove,
    visualZh: shot.visualZh,
    visualEn: shot.visualEn,
    videoPromptZh: shot.videoPromptZh,
    subtitle: shot.subtitle,
    scriptLinesText: shot.scriptLinesText,
    sfx: shot.sfx,
    transition: shot.transition,
    refCharacters: shot.refCharacters,
    // 出镜角色各挑了哪个形态卡（{ 沈月: '女装期' }）。不加进版本快照，
    // 切换剧本版本时形态选择会被一起回滚，出图就会换回默认长相。
    forms: shot.forms,
  }
}

/** 把某个版本的剧本数据写回扁平字段。 */
function applyScriptData(shot, data) {
  Object.assign(shot, {
    name: data.name ?? shot.name,
    duration: Number(data.duration) > 0 ? Number(data.duration) : shot.duration,
    shotSize: data.shotSize ?? shot.shotSize,
    cameraMove: data.cameraMove ?? shot.cameraMove,
    visualZh: data.visualZh ?? shot.visualZh,
    visualEn: data.visualEn ?? shot.visualEn,
    videoPromptZh: data.videoPromptZh ?? shot.videoPromptZh,
    subtitle: data.subtitle ?? shot.subtitle,
    scriptLinesText: data.scriptLinesText ?? shot.scriptLinesText,
    sfx: data.sfx ?? shot.sfx,
    transition: data.transition ?? shot.transition,
    refCharacters: Array.isArray(data.refCharacters) ? data.refCharacters : shot.refCharacters,
    forms: data.forms && typeof data.forms === 'object' ? data.forms : shot.forms,
  })
}

/** 单镜重写剧本卡：AI 出新版，旧版留着。 */
export async function regenerateShotScript(projectId, shotId, note = '', { signal } = {}) {
  const p = await readProject(projectId)
  const idx = p.shots.findIndex((s) => s.id === shotId)
  if (idx < 0) throw new Error(`没有这一镜：${shotId}`)
  const shot = p.shots[idx]

  const next = await callJson(
    promptRewriteShot({ shot, note: note || '换一版，保持同样的剧情功能，画面与运镜可以不同。', styleId: p.style }),
    { signal, temperature: 0.9 },
  )

  const data = {
    ...scriptDataOf(shot),
    ...Object.fromEntries(Object.entries(next).filter(([k]) => k !== 'id')),
  }
  applyScriptData(shot, data)
  if (Array.isArray(next.lines)) {
    shot.lines = next.lines
    pushDataVersion(shot.linesCard, { lines: shot.lines })
  }
  pushDataVersion(shot.script, scriptDataOf(shot))
  await writeProject(p)
  return shot
}

/** 单镜重写台词卡。 */
export async function regenerateShotLines(projectId, shotId, note = '', { signal } = {}) {
  const p = await readProject(projectId)
  const idx = p.shots.findIndex((s) => s.id === shotId)
  if (idx < 0) throw new Error(`没有这一镜：${shotId}`)

  const next = await callJson(
    promptRewriteShot({
      shot: { ...p.shots[idx], lines: p.shots[idx].lines },
      note: note || '重写这一镜的台词，保持剧情功能不变，台词更短更口语。',
      styleId: p.style,
    }),
    { signal, temperature: 0.9 },
  )

  if (Array.isArray(next.lines)) {
    p.shots[idx].lines = next.lines
  } else if (typeof next.line === 'string') {
    const who = String(next.who ?? '').trim()
    // 没有角色开口就空着，别把字幕伪装成旁白
    p.shots[idx].lines = next.line && !/^(旁白|画外音)$/.test(who)
      ? [{ who, text: next.line, voice: '', emotion: '' }]
      : []
  }
  if (typeof next.subtitle === 'string') p.shots[idx].subtitle = next.subtitle
  pushDataVersion(p.shots[idx].linesCard, { lines: p.shots[idx].lines })
  pushDataVersion(p.shots[idx].script, scriptDataOf(p.shots[idx]))
  await writeProject(p)
  return p.shots[idx]
}

/** 手动改剧本卡字段。英文 tag 只读：改了中文画面后由文本模型自动重生成。 */
export async function patchShotScript(projectId, shotId, patch, opts = {}) {
  const p = await readProject(projectId)
  const idx = p.shots.findIndex((s) => s.id === shotId)
  if (idx < 0) throw new Error(`没有这一镜：${shotId}`)
  const shot = p.shots[idx]
  const oldZh = String(shot.visualZh || '').trim()
  // 双保险：界面把英文框设成只读，后端再把一次手改的 visualEn 丢掉，
  // 免得旧值（或绕过界面的调用）把自动重生成的结果盖掉。
  const { visualEn: _ignoredEn, ...safePatch } = patch || {}
  void _ignoredEn
  applyScriptData(shot, safePatch)
  let visualEnWarning = ''
  const newZh = String(shot.visualZh || '').trim()
  if (opts.syncVisualEn && newZh && newZh !== oldZh) {
    try {
      const out = await callJson(promptVisualEn({
        visualZh: shot.visualZh,
        styleId: p.style,
        aspectRatio: p.aspectRatio || '',
      }), { temperature: 0.4 })
      const next = String(out?.visualEn || '').trim()
      if (next) shot.visualEn = next
      else visualEnWarning = '英文 tag 自动重生成没拿到结果，已保留原来的英文；中文已保存。可以再改一次中文重试。'
    } catch (e) {
      visualEnWarning = `英文 tag 自动重生成失败（${String(e?.message || e)}），已保留原来的英文；中文已保存。`
    }
  }
  pushDataVersion(shot.script, scriptDataOf(shot))
  await writeProject(p)
  return { ...shot, visualEnWarning }
}

/**
 * 清空一张「台词卡」的三段：台词 / 音频 / 字幕，但**保留镜头本身**。
 *
 * 为什么单独写一个：原工具栏的「删除台词」调的是 deleteShots，会把整镜
 * 连同图、视频一起删掉，按钮名却叫「删除台词」。台词页现在是三合一卡片，
 * 用户要的是「把这张卡的三段清干净，镜头还在，图/视频不动」。
 * 磁盘上只清这一镜的音频（audios/<镜号>-v<n>.mp3）和字幕（subtitles/<镜号>.srt）。
 */
export async function clearLinesCard(projectId, shotIds) {
  const p = await readProject(projectId)
  const ids = new Set(Array.isArray(shotIds) ? shotIds : [shotIds])
  const root = projectPath(projectId)
  let cleared = 0
  for (const s of p.shots ?? []) {
    if (!ids.has(s.id)) continue
    s.lines = []
    pushDataVersion(s.linesCard, { lines: [] })
    s.audio = emptyCard()
    s.subtitleCard = { cues: [], source: '', versions: [] }
    s.subtitleSrt = ''
    for (const [sub, hit] of [
      ['audios', (n) => n.startsWith(`${s.id}-v`) && n.endsWith('.mp3')],
      ['subtitles', (n) => n === `${s.id}.srt`],
    ]) {
      // 配音在 audios/<章节>/、字幕在 subtitles/<章节>/，得连子目录一起扫，
      // 否则这里"清干净了"，磁盘上还留着整章的文件。
      for (const d of await mediaSubDirs(root, sub)) {
        let names = []
        try { names = await fs.readdir(d) } catch { continue }
        await Promise.all(names.filter(hit).map((n) => fs.rm(path.join(d, n), { force: true })))
      }
    }
    cleared++
  }
  await writeProject(normalizeProject(p))
  return { cleared }
}

/** 保存或清除某一镜的 FL2VA 收尾帧；图片复制进项目，项目迁移后仍可用。 */
export async function setShotLastFrame(projectId, shotId, sourceFile = '') {
  const p = await readProject(projectId)
  const shot = p.shots.find((s) => s.id === shotId)
  if (!shot) throw new Error(`没有这一镜：${shotId}`)
  const source = String(sourceFile || '').trim()
  if (!source) {
    shot.lastFrame = ''
    await writeProject(normalizeProject(p))
    return { file: '', cleared: true }
  }
  const absolute = path.resolve(source)
  const ext = path.extname(absolute).slice(1).toLowerCase()
  if (!['png', 'jpg', 'jpeg', 'webp', 'bmp'].includes(ext)) {
    throw new Error('收尾帧只支持 PNG、JPG、WEBP 或 BMP 图片')
  }
  const info = await fs.stat(absolute).catch(() => null)
  if (!info?.isFile()) throw new Error(`收尾帧图片不存在：${absolute}`)
  const root = projectPath(p.id)
  const dir = subDirIn(p.id, 'references', chapterGroupOf(p, shot))
  await fs.mkdir(dir, { recursive: true })
  const safeId = String(shot.id).replace(/[^\w.-]/g, '_')
  const dest = path.join(dir, `${safeId}-last-frame-${Date.now()}-${randomUUID()}.${ext}`)
  await fs.copyFile(absolute, dest)
  shot.lastFrame = rel(root, dest)
  await writeProject(normalizeProject(p))
  return { file: shot.lastFrame, cleared: false }
}

/** 手动改台词卡。 */
export async function patchShotLines(projectId, shotId, lines) {
  const p = await readProject(projectId)
  const idx = p.shots.findIndex((s) => s.id === shotId)
  if (idx < 0) throw new Error(`没有这一镜：${shotId}`)
  p.shots[idx].lines = Array.isArray(lines) ? lines : []
  pushDataVersion(p.shots[idx].linesCard, { lines: p.shots[idx].lines })
  await writeProject(p)
  return p.shots[idx]
}

/**
 * 纯函数：把分镜卡上手填的心里话拆成台词行。一行一句，who 一律留空 ——
 * 谁说的由用户之后到台词卡里自己补（不猜、也不让模型猜）。
 */
export function parseScriptLines(raw) {
  return String(raw ?? '')
    .split(/\r?\n/)
    .map((t) => t.trim())
    .filter(Boolean)
    .map((text) => ({ who: '', text, voice: '', emotion: '' }))
}

/**
 * 纯函数：算「哪些镜能生成台词卡、生成后是什么样」，不碰 fs，方便确定性验收。
 * 保护：已有台词的镜一律跳过（绝不覆盖），没填手填台词的镜也跳过（不建空卡）。
 */
export function planLinesCardsFromScript(shots, ids) {
  const want = new Set(Array.isArray(ids) ? ids : [ids])
  const created = []
  const skipped = []
  for (const s of shots ?? []) {
    if (!want.has(s.id)) continue
    const hasLines = (s.lines ?? []).some((l) => String(l.text ?? '').trim())
    if (hasLines) { skipped.push({ id: s.id, why: 'hasLines' }); continue }
    const lines = parseScriptLines(s.scriptLinesText)
    if (!lines.length) { skipped.push({ id: s.id, why: 'empty' }); continue }
    created.push({ id: s.id, lines })
  }
  return { created, skipped }
}

/**
 * 剧本标签「生成台词卡」：把选中的、原本没台词的分镜卡里手填的心里话，
 * 落成一张**新的台词卡版本**（旧版留在 versions[] 里可回滚，绝不覆盖）。
 * 纯手动：不调模型、不花额度、不改写用户填的字；who 留空由用户自己补。
 */
export async function createLinesCardFromScript(projectId, shotIds) {
  const p = await readProject(projectId)
  const plan = planLinesCardsFromScript(p.shots, shotIds)
  for (const c of plan.created) {
    const s = p.shots.find((x) => x.id === c.id)
    if (!s) continue
    s.lines = c.lines
    // 字幕从台词派生，和 finalizeShotDialogue / buildCues 同口径，别留旧的画面概括
    s.subtitle = c.lines.map((l) => l.text).join('｜')
    pushDataVersion(s.linesCard, { lines: c.lines })
  }
  await writeProject(normalizeProject(p))
  return { created: plan.created.length, skipped: plan.skipped }
}

/** 切换某张卡的版本（script / lines / image / video / audio）。 */
export async function selectCardVersion(projectId, shotId, type, n) {
  const p = await readProject(projectId)
  const idx = p.shots.findIndex((s) => s.id === shotId)
  if (idx < 0) throw new Error(`没有这一镜：${shotId}`)
  const key = type === 'lines' ? 'linesCard' : type
  const card = p.shots[idx][key]
  if (!card) throw new Error(`这一镜没有 ${type} 卡`)
  const hit = selectVersion(card, n)
  if (!hit) throw new Error(`没有第 ${n} 版`)

  // 内容型卡切版本要写回扁平字段
  if (type === 'script' && hit.data) applyScriptData(p.shots[idx], hit.data)
  if (type === 'lines' && hit.data) p.shots[idx].lines = hit.data.lines ?? []

  await writeProject(p)
  return p.shots[idx]
}

// ------------------------------------------------------------------ 图片卡

/** 单镜出图。写进图片卡的 versions，旧图不删。 */
/**
 * 这一镜要不要喂角色参考图。
 *
 * 2026-11-11：配置项 image.shotNoRef = 不吃参考图。
 * 2026-11-13：默认改成吃（用户报「每个分镜的人都不一样」——只靠文字 tag 跨镜头必漂）。
 *   现在喂的是**裁脸图**，不是整张立绘，所以不会把机位锁死。
 * noRef 是单次覆盖：给了就按给的来（true=不要参考图），undefined 才读配置。
 */
export function resolveShotRefs(noRef, cfg) {
  const cfgNoRef = cfg?.image?.shotNoRef !== false
  // 注意方向：noRef 是「不要参考图」。传 true 表示不吃 → useShotRefs 应为 false。
  return noRef === undefined ? !cfgNoRef : !noRef
}

/**
 * 把「这个角色这次喂哪几张参考图」统一成数组（2026-11-22）。
 *
 * 历史数据是单个字符串（'full' / 'showcase'），现在一个角色可以勾多张（豆包能吃 3 张），
 * 所以新数据是数组。两种都认，顺手去重、截断到 max。
 */
export function normalizeRefViews(v, max = 3) {
  const raw = Array.isArray(v) ? v : (v == null ? [] : String(v).split(','))
  const out = []
  for (const x of raw) {
    const k = String(x || '').trim()
    if (k && !out.includes(k)) out.push(k)
  }
  return out.slice(0, Math.max(1, Number(max) || 3))
}

/**
 * 把 visualEn 里那些「把人钉在场地上摆拍」的词剔掉（2026-11-29，用户 m22466）。
 *
 * 实测：中景的 prompt 里同时出现「medium shot, cropped around the waist」和
 * visualEn 自带的「full body medium shot / standing」——两条互相打架，模型选"整个人站定"，
 * 于是每张都像角色卡。非远景镜头里这些词必须删掉，动作交给 SHOT_ACTION_LOCK。
 */
function stripStaticPose(text) {
  const DROP = [
    /\bfull body[^,]*,?/gi,
    /\bwhole body[^,]*,?/gi,
    /\bfull-length[^,]*,?/gi,
    /\bhead to toe[^,]*,?/gi,
    /\bstanding still[^,]*,?/gi,
    /\bstanding\b,?/gi,
    /\bstanding up\b,?/gi,
    /\bposing[^,]*,?/gi,
    /\blooking at (the )?camera[^,]*,?/gi,
  ]
  let out = String(text || '')
  for (const re of DROP) out = out.replace(re, ' ')
  return out.replace(/\s*,\s*(?=,)/g, ',').replace(/^[\s,]+|[\s,]+$/g, '').replace(/\s{2,}/g, ' ')
}

/**
 * 这次生图最多能喂几张角色参考图（2026-12-01，用户 m01148）。
 *
 * 原来这里是写死的 3。写死有两个方向都错：
 *  · 喂不饱 —— Seedream 4.5 能融 10 张、H3 能吃 16 张，第四个人起就白白没有参考图，
 *    多角色镜头里后面的人脸全靠文字描述，跨镜头必漂；
 *  · 喂多余 —— SD 系一张都不吃，硬塞只是让通道悄悄丢掉，界面还以为喂进去了。
 *
 * 所以改成问当前**模型**（core/model-refcap.js）：官方核对过的型号走精确表，
 * 没登记过的新型号靠名字家族推断，用户还能在配置 refCaps 里覆盖。
 * 认不出来时给 3 —— 那是以前的行为，不会比现在更差。
 */
function refImageBudgetOf(cfg, providerId) {
  const pid = providerId || cfg.image?.active
  const prov = cfg.image?.providers?.[pid] || {}
  try {
    const cap = refCapOf({
      kind: 'image',
      providerId: pid,
      model: prov.model || '',
      overrides: cfg.refCaps || {},
    })
    // max 是「最多几张」，负数/非数字都当没登记
    const n = Number(cap?.max)
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 3
  } catch {
    return 3
  }
}

/**
 * 这次喂参考图的结论（2026-12-01，用户 m01148）
 *
 * 老实现 `refImageWarnings()` 按**通道 kind** 查登记表，同一个通道换个模型就错：
 * 硅基的 Qwen-Image-Edit 吃 3 张、同通道的 Z-Image 一张不吃，按 kind 判会误报。
 * 现在按当前模型判（core/model-refcap.js），只回答一个问题：
 * 「这条通路吃不下这次装的 N 张，少掉的人会怎样」。
 *
 * 认不出模型时 cap 会兜一个数（image 3 / 其它 1），此时**不报警** ——
 * 宁可沉默，也别拿一个猜出来的上限去吓用户。
 */
function refCapWarnOf(cfg, providerId, given, roles) {
  if (!given) return []
  const pid = providerId || cfg.image?.active
  const prov = cfg.image?.providers?.[pid] || {}
  let cap
  try {
    cap = refCapOf({ kind: 'image', providerId: pid, model: prov.model || '', overrides: cfg.refCaps || {} })
  } catch {
    return []
  }
  const max = Number(cap?.max)
  // 没登记过（source 是兜底）就不报：上限是猜的，报警只会误导
  if (!Number.isFinite(max) || max < 0 || cap?.source === 'default') return []
  if (max === 0) {
    return [`当前模型「${prov.model || pid}」不吃参考图 —— 这次喂的 ${given} 张会全部被丢掉，长相靠文字描述`]
  }
  if (given > max) {
    const lost = given - max
    const who = roles > 1 ? `（这镜有 ${roles} 个角色）` : ''
    return [`当前模型最多吃 ${max} 张参考图，这次装了 ${given} 张${who}，多出来的 ${lost} 张会被丢掉`]
  }
  return []
}

export async function generateShotImage(
  projectId,
  shotId,
  {
    providerId,
    signal,
    onProgress,
    seed,
    batch = 1,
    append = false,
    // ---- 控制动作（2026-11-08 新增，界面在分镜图片卡展开页里）
    //
    // poseImage  用户给的骨架/姿势参考图（本地路径）。给了就用 ControlNet 锁姿势，
    //            这条**必须 SDXL**（只有它有 Union 权重），会自动切过去。
    // poseType   openpose / canny / depth / lineart / tile（Union 模型的模式）
    // useInitImage  是否拿本镜已有的图当底图做 img2img（换衣服/换背景时用）
    // denoise    img2img 降噪 0~1
    control,
    // refViews  这一镜每个出场角色喂哪张图当参考：{ 角色名: 'full' | 'showcase' }
    //           没给就用项目里记住的 p.shotRefView，再没有就用全身图。
    refViews,
    // 2026-11-11：不吃角色参考图（纯文字出图）。
    // undefined = 读全局配置 image.shotNoRef；true/false = 本次调用强制指定。
    // 2026-11-27 (board): who to use as character references for THIS call.
    // undefined / empty = keep using shot.people / shot.refCharacters.
    refCharacters,
    dryRun = false,
    // Dry run: compute the prompt, the negative and the reference list, then stop.
    // Lets us check what a shot would actually ask for without spending a generation.
    noRef,
  } = {},
) {
  const p = await readProject(projectId)
  const shot = p.shots.find((s) => s.id === shotId)
  if (!shot) throw new Error(`没有这一镜：${shotId}`)
  // 2026-11-27 (board): characters picked by connecting cards win over the
  // shot's own list. people is overridden too -- refNames prefers people, so
  // touching only refCharacters would leave peopleLock at "no people".
  const refOverride = (Array.isArray(refCharacters) ? refCharacters : [])
    .map((name) => String(name || '').trim())
    .filter(Boolean)
  const shotRef = refOverride.length
    ? { ...shot, refCharacters: refOverride, people: refOverride }
    : shot
  if (!shot.visualEn) throw new Error(`${shotId} 还没有英文画面描述`)

  const cfg = loadConfig()
  // 按通道能力取尺寸：本地 SDXL 卡 768，云端/豆包可以出 2 倍大图。
  const imgProvider = cfg.image.providers?.[providerId || cfg.image.active]
  const { width, height } = imageSizeFor(p.aspectRatio || cfg.defaults.aspectRatio, imgProvider)

  // 角色一致性：引用角色锚点（CH01 小满, black shoulder-length hair…）。
  // 同一串逐字复用，不在每镜重新描述长相 —— 这是跨镜头不漂移的关键。
  //
  // 同名多形态（男装/女装）时，按**分镜上记录的形态**找那个正确的卡。
  // shot.forms 形如 { 沈月: '女装' }；没记形态就取默认形态那张。
  // 2026-11-13（用户报「每个分镜的人都不一样」）：
  // 原来这里只有 characterAnchor —— 脸/体型/服装，**没有任何年龄和性别 tag**。
  // 模型拿不到年龄就按五官猜，于是同一个 22 岁的老张在 S03 画成青年、在 S06 画成中年。
  // 立绘/展示图那条链路一直是 [性别, 年龄, 外貌锚] 三段，分镜漏了前两段。
  // 2026-11-14: peopleLock uses shot.people (who is in the frame). refCharacters only says
  // whose face to borrow, so clearing it (wrong-age reference) must not empty the frame.
  const refNames =
    (Array.isArray(shotRef.people) && shotRef.people.length ? shotRef.people : shotRef.refCharacters) || []
  const charTags = refNames
    .map((name) => {
      const ch = findCharacter(p.characters, name, shot.forms?.[name])
      if (!ch) return ''
      const forcedAge = Number(shot.ageOverrides?.[name])
      const age = forcedAge > 0 ? { tag: `${forcedAge} years old, ${forcedAge}-year-old` } : ageTagOf(ch)
      // 近景/特写要裁掉锚里的下半身与手持道具（裤子/鞋/算盘会把镜头拉成全身）。
      return [genderTagOf(ch), age.tag, trimAnchorForNear(characterAnchor(ch), shot.shotSize)].filter(Boolean).join(', ')
    })
    .filter(Boolean)
    .join(', ')

  // 2026-11-13（8 张新增分镜拼图核对）：S12d 本该只有沈月一个人，MOSS 却多画了
  // 一个长发女性站旁边；S24b 把镜中倒影当成了第二个人贴在一起。
  // 原因：charTags 只给「每个人长什么样」，没给「这一镜一共几个人」。
  // 人数/性别组合词必须放在角色锚最前面，且负向明确禁多出来的人与镜中像。
  const refGenders = refNames.map((name) => {
    const ch = findCharacter(p.characters, name, shot.forms?.[name])
    return ch ? genderTagOf(ch) : ''
  })
  const nBoys = refGenders.filter((g) => g === '1boy').length
  const nGirls = refGenders.filter((g) => g === '1girl').length
  const nPeople = nBoys + nGirls
  let peopleLock = ''
  if (nPeople === 0) peopleLock = 'no people, nobody in the frame, empty scene'
  else if (nPeople === 1) peopleLock = 'solo, only one person in frame'
  else if (nPeople === 2) {
    if (nBoys === 2) peopleLock = '2boys, exactly two people in frame'
    else if (nGirls === 2) peopleLock = '2girls, exactly two people in frame'
    else peopleLock = '1boy and 1girl, exactly two people in frame'
  } else peopleLock = `exactly ${nPeople} people in frame`

  // 2026-11-11：分镜画风不稳的两个修法——
  //   1) visualEn 里模型会自己补一段画风总结（realistic anime rendering / cinematic
  //      lighting / clean linework…），拼装前按 tag 删掉，别让它跟风格锚打架；
  //   2) 末尾再放一份风格强调词，跟句首的正向风格首尾呼应，压住一长串场景词的权重。
  // 2026-11-13：分镜画风可以单独定（p.shotStyle）。
  // 人物卡走的是「立绘/展示图」那套取舍（纯底、剔景深），分镜是带场景的画面，
  // 硬跟项目画风走会出现「同一部剧两种画风」；跟人物卡走更糟（立绘的白底柔光进不了场景）。
  // 没设就还是跟项目画风，行为不变。
  const shotStyleId = p.shotStyle || p.style
  // 2026-11-28：景别词要在首尾各出现一次。
  //
  // 实测（C01-S32，镜头表写「特写」）：景别词排在第 21 位（共 100 个 tag），
  // 前面 20 个画风词、后面 80 多个场景词，一个 `close-up` 根本压不住 ——
  // 出成胸像，脸只占画面 1/5。场景描述里「货架 / 柜台 / 冷柜」这些词
  // 天然把人往小里画，而 Seedream 吃自然语言，单 tag 权重不够。
  //
  // 做法：同一串景别描述既走 shotSize（跟 continuity 一起压在头部），
  // 又并进 extra 尾部。extra 整段被 dedupeTags 的 keepTail 保护，
  // 不会因为「重复」被删掉 —— 这正是 styleEmphasis 用来压画风的同一套机制。
  const sizeTag = shotSizeEn(shot.shotSize)
  const isNearShot = ['大特写', '特写', '近景转特写', '近景', '中近景'].some((k) => String(shot.shotSize || '').includes(k))
  // 中文画风要先翻成英文 tag 再拼 prompt（2026-12-03，用户 m07771）。
  // 全英文的风格这里是一次同步查表、零开销；中文的才真发一次请求（结果有缓存）。
  await ensureStyleTranslated(shotStyleId, getStyle(shotStyleId))
  const prompt = composeProjectPrompt(p, {
    styleId: shotStyleId,
    continuity: continuityAnchorForShot(shot, p),
    // 清洗后若被删空（整串都是画风词），退回原文，宁可画风飘也别空着
    // 分镜是「有场景、要明暗」的画面。
    // 2026-11-13 实测：空镜只剔泛白源不够，必须同时在正向点名明暗 ：
    // 只说「有光」不说「有影」，MOSS 会把光铺满整幅。
    // 展示图那边 SHOWCASE_CONTRAST 已经证明有效，分镜用同一串。
    // 2026-11-13（用户报「图二像现代超市、图三是旧时代小卖部，场景对不上」）：
    // 场景一直是文本 AI 逐镜重写的，没有共同基线 —— S02 写 convenience store、
    // S03 写 wooden counter，同一间店画成了两个时代。项目级「场景锚」统一压在前面，
    // 每镜只补自己的机位/动作，地点不再各写各的。
    // 2026-11-29（用户 m22466）：非远景镜头再把 visualEn 自带的 full body / standing /
    // posing 剔掉 —— 它和 shotSize 的「medium shot, cropped around the waist」互相打架，
    // 模型最后选了"整个人站定看镜头"。
    // 2026-11-29（用户 m22466 第二轮）：把动作锁从 extra 末尾**提到 subject 最前面**。
    // 放末尾时实测压不住 —— 豆包画布仍按"人物正面站定"的先验出图（S51/S52/S57/S59/S63 全中）。
    // 提到最前，紧跟场景锚之后，等于先定"这一镜是抓拍到他正在做事"，再描述长相。
    subject: [shotScenePrefix(shot, p), nPeople > 0 ? SHOT_ACTION_LOCK : '', stripStaticPose(dropPropsForNear(stripIdentityConflicts(stripStyleNoise(shot.visualEn) || String(shot.visualEn || ''), shot, p), shot.shotSize))]
      .filter(Boolean)
      .join(', '),
    characters: [peopleLock, charTags].filter(Boolean).join(', '),
    shotSize: sizeTag,
    extra: [styleEmphasis(shotStyleId), sizeTag, nPeople > 0 ? SHOT_ACTION_LOCK : ''].filter(Boolean).join(', '),
    scene: true,
  }, shot)
  // 反重影必须比反发光更靠前：CLIPTextEncode 77 token 硬截断，排后面的进不了模型。
  const crowdGuard = nPeople <= 1
    ? 'second person, extra person, duplicate person, person in mirror, reflection of a person, twin, clone'
    : 'third person, extra person, bystanders, crowd'
  // 2026-11-29（用户 m22466「不要像这种对着镜头像是在拍照一样的，角色都是有自己的事情干的」）：
  // 正向那条 SHOT_ACTION_LOCK 已经在 extra 末尾压住了摆拍，这里再给吃 negative 的通道补反向。
  // 豆包画布不吃 negative，所以真正干活的是正向那条；这条对 MOSS/硅基/方舟有效。
  const poseGuard = nPeople > 0
    ? 'looking at the camera, facing the camera, eye contact with viewer, posing for camera, model pose, photo pose, character sheet, reference sheet, front view standing straight, arms hanging at sides, symmetrical centered figure, plain studio backdrop, empty background behind the person'
    : ''
  // 近景/特写再加一条反向约束（2026-11-28 实测有效，见 C01-S32 的 A/B 实验）：
  // 只删道具不够，模型仍会把人画到胸口以上；显式禁掉全身/中景/腿脚，才真的收到特写。
  // 注意这条必须排在 crowdGuard 之后、SHOWCASE_GLOW_NEGATIVE 之前，
  // 因为 SHOWCASE_GLOW_NEGATIVE 是「防泛白」，优先级更高。
  const nearGuard = isNearShot
    ? 'full body, whole body in frame, wide shot, medium shot, waist, legs, feet, shoes, distant figure, small figure in frame'
    : ''
  // 2026-12-04 修正：poseGuard / nearGuard 从 priority 段挪到 extra 段。
  // 实测原来那串 priority（手锁 53 tok + 人数锁 20 tok + 姿态锁 64 tok + 景别锁 28 tok
  // + 发光锁 43 tok）合计 956 字 / 205 token，**单这一串就把 75 token 窗口吃穿**，
  // 分镜负向最后活下来的只剩反多余手那批，连 BASE_NEGATIVE 的 lowres / watermark、
  // 以及整套风格负向（塑料皮肤 / 硬阴影 / 涂鸦线条）一条都进不去。
  // 现在 priority 只留「反多余手 + 反重影 + 反泛白」（约 90 token），
  // 姿态锁与景别锁排到风格负向之后：被截也只丢它们自己，不牵连主干。
  // 姿态锁本来对豆包通道就无效（它不吃 negative），真正干活的是正向的 SHOT_ACTION_LOCK，
  // 所以降级到 extra 不影响「不摆拍」这条已有能力。
  const negative = composeProjectNegative(p, shotStyleId, [poseGuard, nearGuard].filter(Boolean).join(', '), [SHOT_HAND_GUARD, crowdGuard, SHOWCASE_GLOW_NEGATIVE].filter(Boolean).join(', '))

  // A2（2026-11-08 用户定的方案）：分镜图**每张都走参考编辑**，拿角色视图当参考图。
  //
  // 为什么改成这样：以前只有 SDXL，参考图会被直接丢掉（comfyui 那边只打一句
  // 「不吃参考图」），角色一致性完全靠那串外貌描述文本 —— 同一角色跨镜头会漂。
  // 现在有 Qwen-Image-Edit / FLUX.2 能看图，把角色卡喂进去才真的锁得住脸。
  //
  // 喂哪几张（2026-11-09）：每个角色只给一张「全身图（full）」，最多 3 张。
  // 三视图 / 面部特写已整套删除 —— 那张横排三格的 sheet 会让 edit 类通道
  // 照抄构图，在分镜里画出三个人；单图云端通道也塞不下多张。
  // 全身图信息最全（脸 + 发型 + 整套服装 + 比例），当唯一身份参考最稳。
  // 喂全身图还是展示图：用户出图前在弹窗里逐个角色选过，记在 p.shotRefView 里。
  // 这次传了 refViews 就以它为准（同时记下来，下次自动带上）。
  // 选的那张不存在（比如展示图还没画）→ pickRefView 自动退回全身图，并在这里攒一句提示。
  const refViewMap = { ...(p.shotRefView || {}), ...(refViews || {}) }
  const refFallbacks = []
  const refImages = []
  const charList = (shotRef.refCharacters || [])
    .map((name) => findCharacter(p.characters, name, shot.forms?.[name]))
    .filter(Boolean)
  // 2026-11-11：新增「镜头图不吃参考图」开关（config.image.shotNoRef，默认 true）。
  // 吃参考图会让有 edit 能力的通道（MOSS / Qwen-Edit）走编辑模式 —— MOSS 那边还会
  // 换成 30 步 / cfg 4 / euler + edit LoRA，画风跟着参考图跑。参考图本身不是同一条
  // 流水线出的（上传的、Loomy 出的），分镜画风就会明显对不上。
  const useShotRefs = resolveShotRefs(noRef, cfg)

  // ---- 这次到底能喂几张参考图（2026-12-01，用户 m01148）
  //
  // 原来是写死的 `refImages.length >= 3`：三个角色以上，第四个起直接没有参考图，
  // 而 Seedream 能吃 10 张、H3 能吃 16 张 —— 白白浪费；反过来 SD 系一张都不吃，
  // 喂了也只是让它悄悄丢掉。现在按**当前选的模型**问一遍（core/model-refcap.js），
  // 上限多少就装多少；模型没登记过也能靠名字家族推断，不用改代码。
  const refMax = refImageBudgetOf(cfg, providerId)
  if (useShotRefs) {
    for (const ch of charList) {
      // 2026-12-01（用户 m01148）：一个角色可以喂多张（全身图 + 展示图），
      // 具体给几张由**这次选的模型**能收几张决定，剩下的额度再给下一个角色。
      const left = refMax - refImages.length
      if (left <= 0) break
      const picked = pickRefViews(ch, refViewMap[ch.name], left)
      if (picked.fellBack) refFallbacks.push(`「${ch.name}」还没有展示图，这次参考图用的全身图`)
      for (let i = 0; i < picked.files.length; i++) {
        const srcAbs = path.join(projectPath(p.id), picked.files[i])
        // 2026-11-13（用户报「每个分镜的人都不一样」）：
        // 分镜只喂**裁脸图**，不喂整张立绘。整张立绘进 MOSS 编辑模式会把机位/景别一起锁死
        // （画出来每个人都像在摆拍同一个姿势），裁脸图只留身份（脸+发际线），构图交给 prompt。
        // 同一角色多张时文件名要带序号，否则后一张会把前一张覆盖掉。
        let faceRef = ''
        try {
          faceRef = await buildFaceRef(
            srcAbs,
            path.join(projectPath(p.id), 'characters', `.faceref-shot-${ch.id}${picked.files.length > 1 ? `-${i + 1}` : ''}.png`),
            { width, height },
          )
        } catch {
          faceRef = ''
        }
        refImages.push(faceRef || srcAbs)
      }
    }
  } else if (charList.length) {
    refFallbacks.push('本次没喂角色参考图（纯文字出图）：画风更稳，但脸可能不如参考图像')
  }

  // ---- 参考图够不够用（2026-11-09，2026-12-01 改成按模型算）
  //
  // 原来按「通道 kind」查一张登记表，但同一个通道下换个模型能力就完全不同
  // （硅基的 Qwen-Image-Edit 吃 3 张、同通道的 Z-Image 一张不吃），按 kind 判会误报。
  // 现在按**当前选的模型**判（core/model-refcap.js），没登记过的模型靠名字家族推断。
  const refCapWarnings = refCapWarnOf(cfg, providerId, refImages.length, charList.length)
  if (refCapWarnings.length) {
    onProgress?.({ phase: 'image', shotId, pct: 4, stage: refCapWarnings[0], message: refCapWarnings[0] })
  }

  // 镜头图按章节分目录：images/C01/<镜号>-v1.png
  const dir = subDirIn(p.id, 'images', chapterGroupOf(p, shot))
  const count = Math.max(1, Math.min(4, Number(batch) || 1))
  const made = []
  let lastFile = ''
  // 同场景段共用 seed 基数：避免每镜一个随机噪声底子导致人物/材质跨镜漂移。
  // 用户显式传 seed 时完全按用户走（可复现实验），否则用稳定基数。
  const baseSeed = seed != null ? seed : stableShotSeed(shot, p)
  for (let k = 0; k < count; k++) {
    // 出图是 20-40 秒的黑盒。原来全程只推一句「正在画」，进度条一直停在起始位置，
    // 看着像卡死。这里按「这一张的第几步」推 pct，进度条就能真的走起来。
    const base = (k / count) * 100
    const span = 100 / count
    onProgress?.({
      phase: 'image',
      shotId,
      pct: Math.round(base + span * 0.05),
      stage: count > 1 ? `准备 ${shotId}（${k + 1}/${count}）` : `准备画 ${shotId}`,
      message: count > 1 ? `正在画 ${shotId}（${k + 1}/${count}）` : `正在画 ${shotId}…`,
    })
  // ---- 控制动作 / 图生图（2026-11-08）
  //
  // 两种「拿图」的用途完全不同，别混：
  //   poseImage   锁姿势 → ControlNet（只有 SDXL 有权重，会自动切模型）
  //   useInitImage 当画布 → img2img（换衣服/换背景，低降噪重画）
  //
  // 具体用哪个模型：
  //   · 要 ControlNet → 必须是 SDXL，所以临时切到用户指定的 SDXL 模型
  //     （control.model 为空时用配置里第一个 SDXL，保不住就报错让人选）
  //   · 要 img2img   → 用当前选的模型即可（FLUX.2/Qwen-Edit 更快更好，SDXL 也行）
  let activeProvider = providerId || cfg.image.active
  let cnSpec = null
  let initPath

  if (control?.poseImage) {
    // ControlNet：找 SDXL
    const wantModel = control.model || null
    const comfy = cfg.image.providers?.comfyui
    if (!comfy) throw new Error('ControlNet 只能用本地 ComfyUI 通道，当前没配置。')
    const { archOfFile: aof } = await import('./image-arch.js')
    const pick = wantModel || comfy.model
    if (!pick || aof(pick) !== 'sdxl') {
      throw new Error(
        `ControlNet 只有 SDXL 模型有权重，但当前选的是「${pick || '（空）'}」。` +
          '\n请在弹层里选一个 SDXL 模型（名字里没有「参考改图」的那几个）。',
      )
    }
    // 临时切模型：直接改内存里的配置对象，不要写盘（用户没要求改设置）
    cfg.image.providers.comfyui.model = pick
    activeProvider = 'comfyui'
    cnSpec = {
      image: control.poseImage,
      type: control.poseType || 'openpose',
      strength: control.strength ?? 0.85,
    }
    onProgress?.({ phase: 'image', shotId, pct: 8, stage: `锁定动作（${cnSpec.type}）` })
  }

  if (control?.useInitImage && curFile(shot.image)) {
    // 拿本镜已有的图当底图。**用当前最新版**，不是即将被覆盖的旧版。
    initPath = path.join(projectPath(p.id), curFile(shot.image))
    onProgress?.({ phase: 'image', shotId, pct: 12, stage: `照现有画面改（降噪 ${control.denoise ?? 0.5}）` })
  }

  if (dryRun) {
    // Prompt, negative and references are final at this point; everything after this
    // line is what costs money. Hand the caller exactly what would have been sent.
    return {
      dryRun: true,
      shotId,
      providerId: activeProvider,
      prompt,
      negative,
      identityPrompt: shotIdentityPrefix(shot, p),
      identityPromptWithRefs: shotIdentityPrefix(shotRef, p),
      width,
      height,
      seed: baseSeed + k,
      refs: (charList || []).map((c) => c.name),
      refImages: refImages.map((f) => path.basename(f)),
      refFallbacks,
      refCapWarnings,
      peopleLock,
      charTags,
      crowdGuard,
    }
  }

  const genRes = await generateImage({
    providerId: activeProvider,
    prompt,
    negative,
    // 短身份签名单独占一条 conditioning，绕过长 prompt 的 CLIP 位置稀释
    identityPrompt: shotIdentityPrefix(shot, p),
    width,
    height,
    // 多张时逐张换 seed，免得出四张一模一样的
    seed: baseSeed + k,
    signal,
    refImages,
    initImage: initPath,
    denoise: control?.denoise,
    controlnet: cnSpec,
    // 出图内部的阶段（提交/排队/解码）透传上来，合成一个 5%→90% 的区间
    onProgress: (o) => {
      const inner = Number(o?.pct)
      onProgress?.({
        phase: 'image',
        shotId,
        // 把内部 0-100 映射进这一张的 5%-90% 区间
        pct: Math.round(base + span * (0.05 + 0.85 * (Number.isFinite(inner) ? inner / 100 : 0))),
        stage: o?.stage || '',
        message: o?.stage
          ? (count > 1 ? `正在画 ${shotId}（${k + 1}/${count}）· ${o.stage}` : `正在画 ${shotId} · ${o.stage}`)
          : (count > 1 ? `正在画 ${shotId}（${k + 1}/${count}）` : `正在画 ${shotId}…`),
      })
    },
  })
  const { buffer, ext } = genRes
  // 把「通道吃不下这么多参考图」这类提示并进 meta —— 界面读的就是它。
  // 去重：provider 自己也可能报同样的内容（比如 comfyui 那边会说「只用了前 3 张」）。
  const meta = { ...(genRes.meta || {}) }
  // 选了展示图但这角色还没画过 → 已经退回全身图了，说一声，别让用户以为喂的是展示图。
  if (refFallbacks.length) {
    const merged = [...(meta.warnings || [])]
    for (const w of refFallbacks) if (!merged.includes(w)) merged.push(w)
    meta.warnings = merged
  }
  if (refCapWarnings.length) {
    const merged = [...(meta.warnings || [])]
    for (const w of refCapWarnings) if (!merged.includes(w)) merged.push(w)
    meta.warnings = merged
  }
  onProgress?.({ phase: 'image', shotId, pct: Math.round(base + span * 0.92), stage: '保存', message: `正在保存 ${shotId}…` })

  // 版本号：**已有最大值 + 本次第几张**，不能用「版本数量 + k + 1」——
  // 删过中间版本时会撞号覆盖（和角色图同一个 bug）。
  const maxN = (shot.image?.versions ?? []).reduce((m, v) => Math.max(m, Number(v.n) || 0), 0)
  const n = maxN + k + 1
  let file = path.join(dir, `${shotId}-v${n}.${ext}`)
  // 不覆盖写：万一还是撞了名，宁可带后缀也不盖掉别人
  file = await writeNoClobber(file, buffer)

  // 硅基这类国内服务会在右下角烙「AI 生成」水印，API 关不掉，只能裁。
  const activeId = providerId || cfg.image.active
  const cropPx = cfg.image.providers[activeId]?.cropBottom ?? 0
  if (cropPx > 0) {
    const cropped = path.join(dir, `${shotId}-v${n}.png`)
    await cropBottomTo(file, cropped, cropPx)
    if (cropped !== file) await fs.rm(file, { force: true })
    file = cropped
  }

    made.push({ file, prompt, meta })
    lastFile = file
  }

  // 吃了角色参考图 = 走了 MOSS 编辑模式，整张会提亮一档（暗部 ~70 抬到 ~150）。
  // 按「同章纯文字分镜的正常暗部」回压，否则同一章里吃图和不吃图的镜头一白一实。
  if (refImages.length) {
    for (const m of made) {
      const tone = await unbleachPortrait(m.file, { targetLow: 72 }).catch(() => null)
      if (tone?.applied) {
        m.meta = { ...(m.meta || {}), toneFixed: true, toneFrom: tone.ylow, toneTo: tone.targetLow }
      }
    }
  }

  // 历史版本：把旧版文件挪进 versions/<镜号>/（归档，不删 —— 续跑/重画都保住旧图）
  await archiveOldVersions(p, shotId, 'image', shot.image)

  // 逐张入 versions；append 模式下只入库、不切 current（让用户自己挑）
  const newNs = []
  for (const m of made) {
    const v = pushFileVersion(shot.image, {
      file: rel(projectPath(p.id), m.file),
      prompt: m.prompt,
      meta: m.meta,
    })
    newNs.push(v.n)
  }
  // 重画＝替换（2026-11-13 用户要求）。
  //
  // 旧版文件上面已经由 archiveOldVersions 挪进 versions/<镜号>/image/ 归档，
  // 磁盘上不丢；但卡上不再堆历史版本 —— 以前每重画一次就多一张缩略图，
  // 界面上出现「3 张」「4 张」，用户以为旧图没被换掉。
  //
  // append（一次出多张、等人挑）保留全部：那是「挑一张」，不是「换掉」。
  if (!append && shot.image?.versions?.length > newNs.length) {
    shot.image.versions = shot.image.versions.filter((v) => newNs.includes(Number(v.n)))
    shot.image.current = newNs[newNs.length - 1]
  }
  if (append && made.length > 1) {
    // 多张草稿：current 指向这批的第一张，界面上标出「有 N 张待挑」
    const first = shot.image.versions.find((v) => v.file === rel(projectPath(p.id), made[0].file))
    if (first) shot.image.current = first.n
  }

  p.stage = 'images'
  // 记住这次每个角色喂的是哪几张图 —— 下次出图自动带上，用户仍可在弹窗里改。
  // 2026-12-01（用户 m01148）：一个角色可以喂多张，所以存数组；老数据是字符串，
  // 这里统一成数组写回，读的时候两种都认（normalizeRefViews）。
  if (refViews && typeof refViews === 'object') {
    const keep = { ...(p.shotRefView || {}) }
    for (const [name, view] of Object.entries(refViews)) {
      const k = String(name || '').trim()
      if (!k) continue
      const views = normalizeRefViews(view, refMax)
      if (views.length) keep[k] = views
    }
    p.shotRefView = keep
  }
  await writeProject(normalizeProject(p))
  return made.length > 1 ? made.map((m) => m.file) : lastFile
}

/**
 * 这批分镜里有哪些出场角色、各自能喂哪几张图 —— 给界面出图前的弹窗用。
 *
 * 只读，不改项目。返回按出场次数排序的角色组，每组带「上次选的」和两个可选项
 * （没有那张图的选项标 disabled + 说明），界面直接照着渲染就行。
 */
export async function shotRefGroupsOf(projectId, shotIds) {
  const p = await readProject(projectId)
  const ids = Array.isArray(shotIds) ? shotIds.map((x) => String(x || '')).filter(Boolean) : []
  const shots = ids.length ? p.shots.filter((s) => ids.includes(s.id)) : p.shots
  // 同一角色可能在多镜出场：按名字聚合，同时记下出场次数（多的排前面，常用的先给）。
  const seen = new Map()
  for (const s of shots) {
    for (const name of s.refCharacters || []) {
      const key = String(name || '').trim()
      if (!key) continue
      seen.set(key, (seen.get(key) || 0) + 1)
    }
  }
  const saved = p.shotRefView || {}
  // 2026-12-01（用户 m01148）：这次能喂几张由当前选的模型决定，弹窗要照着它算，
  // 不能再写死 3（Seedream 能吃 10 张、H3 能吃 16 张，SD 系一张都不吃）。
  const cfg = loadConfig()
  const cap = refImageBudgetOf(cfg, '')
  const groups = []
  for (const [name, count] of seen) {
    const ch = findCharacter(p.characters, name)
    if (!ch) continue
    const options = REF_VIEWS.map((v) => {
      const has = Boolean(characterViewFile(ch, v.key))
      return {
        view: v.key,
        label: v.label,
        tip: v.tip,
        has,
        disabled: !has,
        note: has ? '' : (v.key === 'full' ? '还没画全身图' : '还没画展示图'),
      }
    })
    // 上次选的可能是一张（老数据字符串）或多张（数组），统一成数组；
    // 上次选了展示图但后来没这张了 → 界面照样显示全身图选中，别让用户以为还会用展示图
    const want = normalizeRefViews(saved[name], cap)
    const picked = pickRefViews(ch, want.length ? want : ['full'], cap)
    groups.push({
      name,
      display: characterDisplayName(ch),
      count,
      saved: want,
      selected: picked.views.filter((v) => v !== 'locked'),
      options,
    })
  }
  groups.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh'))
  return { cap, groups }
}

/**
 * 这批分镜里「谁在说话」、各自有没有声音源 —— 给配音前的弹窗用。
 *
 * 2026-12-01（用户 m01148）：参考音频也要能手动选。以前只有一条路：
 * 台词是谁说的，就去那张角色卡上取 voiceSample。问题是同一个人不同形态、
 * 或者想让 A 的声音去念 B 的台词（旁白、假身份），那条路走不通。
 * 这里把「这批镜里出现过的说话人」列出来，带各自声音源有没有做、多少秒，
 * 界面照着渲染成勾选，勾中的才当参考音频喂进去。
 *
 * 只读，不改项目。
 */
export async function voiceRefGroupsOf(projectId, shotIds) {
  const p = await readProject(projectId)
  const ids = Array.isArray(shotIds) ? shotIds.map((x) => String(x || '')).filter(Boolean) : []
  const shots = ids.length ? p.shots.filter((s) => ids.includes(s.id)) : p.shots
  const cfg = loadConfig()
  // 当前配音通道能吃几段参考音频：克隆类 1 段、枚举音色 0 段。
  let cap = 1
  try {
    const pid = cfg.tts?.active
    const prov = cfg.tts?.providers?.[pid] || {}
    const c = refCapOf({
      kind: 'tts',
      providerId: pid,
      model: prov.model || prov.ttsModel || '',
      overrides: cfg.refCaps || {},
    })
    const n = Number(c?.max)
    cap = Number.isFinite(n) && n >= 0 ? Math.floor(n) : 1
  } catch { cap = 1 }
  const seen = new Map()
  for (const s of shots) {
    for (const l of s.lines || []) {
      const who = String(l.who || '').trim()
      if (!who || !String(l.text || '').trim()) continue
      const form = String(s.forms?.[who] || '').trim()
      const key = form ? `${who}\u001f${form}` : who
      const cur = seen.get(key)
      if (cur) cur.count += 1
      else seen.set(key, { name: who, form, count: 1 })
    }
  }
  const groups = []
  for (const g of seen.values()) {
    const ch = findCharacter(p.characters || [], g.name, g.form) || findCharacter(p.characters || [], g.name, '')
    if (!ch) continue
    const sample = ch.voiceSample
    groups.push({
      name: g.name,
      form: g.form || '',
      display: characterDisplayName(ch),
      count: g.count,
      // 声音源：有文件才能当参考音频；没有就是「还没做」
      has: Boolean(sample?.file),
      file: sample?.file || '',
      seconds: Number(sample?.seconds) || 0,
      // 默认全勾上 —— 不勾等于「这次不吃参考音频」，那是会明显变差的选择，不该是默认。
      selected: Boolean(sample?.file),
    })
  }
  groups.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh'))
  return { cap, groups }
}

/** 批量出图：逐镜串行，避免把生图 API 打爆。 */
export async function generateImages(projectId, shotIds, { providerId, signal, onProgress } = {}) {
  const p = await readProject(projectId)
  if (!p.shots?.length) throw new Error('还没有分镜剧本')

  const targets = Array.isArray(shotIds) && shotIds.length
    ? p.shots.filter((s) => shotIds.includes(s.id))
    : p.shots.filter((s) => !currentFile(s.image))

  const results = []
  for (let i = 0; i < targets.length; i++) {
    // 软取消：正在画的这张让它画完（额度已经花出去），画完直接跳出。
    if (softCancel) break
    const s = targets[i]
    onProgress?.({
      phase: 'image-batch',
      index: i,
      total: targets.length,
      shotId: s.id,
      message: `正在画 ${s.id}（${i + 1}/${targets.length}）`,
    })
    try {
      // 带 signal：用户点取消时立刻掐断正在画的这一张（额度已经花出去，但不用再干等）。
      const file = await generateShotImage(projectId, s.id, { providerId, signal })
      results.push({ shotId: s.id, ok: true, file })
    } catch (e) {
      results.push({ shotId: s.id, ok: false, error: e.message })
    }
  }
  return results
}

/**
 * 生成单镜视频（图生视频）。
 *
 * 首帧取图片卡的当前版；没有图就直接报错，不去猜。
 * 成片保留模型自带的环境音（新通道有声），字幕走外挂 .srt（整段一句），不烧画面。
 */
/**
 * 视频模型能吃几张参考图（2026-12-01，用户 m01148）。
 *
 * 和 refImageBudgetOf 同一套判断，只是 kind 换成 video —— 视频模型的上限
 * 跟生图完全不是一回事（Wan 吃首帧 1 张、Seedance 参考生视频 4 张、H3 9 张）。
 * 认不出来给 1：视频链路一直只有首帧这一张，兜底不比以前差。
 */
function refVideoBudgetOf(cfg, providerId) {
  const pid = providerId || cfg.video?.active
  const prov = cfg.video?.providers?.[pid] || {}
  try {
    const cap = refCapOf({
      kind: 'video',
      providerId: pid,
      model: prov.model || prov.unet || '',
      overrides: cfg.refCaps || {},
    })
    const n = Number(cap?.max)
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 1
  } catch {
    return 1
  }
}

export async function generateShotVideo(
  projectId,
  shotId,
  { providerId, signal, onProgress, refCharacters, lastFrameFile: lastFrameOverride = '', dryRun = false } = {},
) {
  const p = await readProject(projectId)
  const shot = p.shots.find((s) => s.id === shotId)
  if (!shot) throw new Error(`没有这一镜：${shotId}`)

  const imgRel = currentFile(shot.image)
  if (!imgRel) throw new Error(`${shotId} 还没有图，先在图片标签里出一张`)

  const cfg = loadConfig()
  const activeProviderId = providerId || cfg.video.active
  const videoProvider = cfg.video?.providers?.[activeProviderId] || {}
  const { width, height } = sizeFor(p.aspectRatio || cfg.defaults.aspectRatio)

  const root = projectPath(p.id)
  const imageFile = path.join(root, imgRel)
  const storedLastFrame = String(shot.lastFrame || '').trim()
  const requestedLastFrame = String(lastFrameOverride || '').trim()
  const lastFrameFile = requestedLastFrame
    ? (path.isAbsolute(requestedLastFrame) ? requestedLastFrame : path.resolve(root, requestedLastFrame))
    : (storedLastFrame ? path.resolve(root, storedLastFrame) : '')
  if (videoProvider.kind === 'tela-h3-fl2va') {
    if (!lastFrameFile) throw new Error(`${shotId} 还没有收尾帧，请在视频卡中选择收尾帧图片`)
    const endFrameStat = await fs.stat(lastFrameFile).catch(() => null)
    if (!endFrameStat?.isFile()) throw new Error(`${shotId} 的收尾帧文件不存在：${lastFrameFile}`)
  }
  // 把这一镜的环境音也写进提示词：有声模型会照着这个生成音轨，
  // 不写它只会给一段泛泛的白噪音。
  const sfx = String(shot.sfx || '').trim()
  // 2026-11-27: video prompt used to be scene-only, so LTX erased the person from
  // frame 2 onward while the first frame still had them. Build the same people lock
  // the image path uses and put it in front of the scene text.
  const refOverride = (Array.isArray(refCharacters) ? refCharacters : [])
    .map((name) => String(name || '').trim())
    .filter(Boolean)
  const shotRef = refOverride.length
    ? { ...shot, refCharacters: refOverride, people: refOverride }
    : shot
  // 2026-12-01（用户 m01148）：视频也能吃多张参考图（H3 ref2va 9 张 / Seedance 4 张）。
  // 以前这里只把首帧传下去，画布上连了 3 张角色卡也只喂 1 张。
  // 现在按「视频模型上限」把连进来的角色卡逐张喂进去；首帧仍单独走 imageFile，
  // 通道不吃多图时会忽略 refImages，不会报错。
  const vRefMax = refVideoBudgetOf(cfg, providerId)
  const vRefImages = []
  if (vRefMax > 1 && refOverride.length) {
    for (const name of refOverride) {
      if (vRefImages.length >= vRefMax) break
      const ch = findCharacter(p.characters || [], name, shot.forms?.[name])
      if (!ch) continue
      const picked = pickRefViews(ch, p.shotRefView?.[name], vRefMax - vRefImages.length)
      for (const f of picked.files) {
        if (vRefImages.length >= vRefMax) break
        vRefImages.push(path.join(root, f))
      }
    }
  }
  const vRefNames =
    (Array.isArray(shotRef.people) && shotRef.people.length ? shotRef.people : shotRef.refCharacters) || []
  const vCharTags = vRefNames
    .map((name) => {
      const ch = findCharacter(p.characters, name, shot.forms?.[name])
      if (!ch) return ''
      const forcedAge = Number(shot.ageOverrides?.[name])
      const age = forcedAge > 0 ? { tag: `${forcedAge} years old, ${forcedAge}-year-old` } : ageTagOf(ch)
      return [genderTagOf(ch), age.tag, characterAnchor(ch)].filter(Boolean).join(', ')
    })
    .filter(Boolean)
    .join(', ')
  const vGenders = vRefNames.map((name) => {
    const ch = findCharacter(p.characters, name, shot.forms?.[name])
    return ch ? genderTagOf(ch) : ''
  })
  const vBoys = vGenders.filter((g) => g === '1boy').length
  const vGirls = vGenders.filter((g) => g === '1girl').length
  const vPeople = vBoys + vGirls
  let vLock = ''
  if (vPeople === 0) vLock = ''
  else if (vPeople === 1) vLock = 'solo, only one person in frame'
  else if (vPeople === 2) {
    if (vBoys === 2) vLock = '2boys, exactly two people in frame'
    else if (vGirls === 2) vLock = '2girls, exactly two people in frame'
    else vLock = '1boy and 1girl, exactly two people in frame'
  } else vLock = `exactly ${vPeople} people in frame`
  const vCastLock = [vLock, vCharTags].filter(Boolean).join(', ')
  const base = String(shot.videoPromptZh || shot.visualZh || shot.visualEn || '').trim()
  const sceneText = sfx ? `${base}　环境音：${sfx}` : base
  const prompt = vCastLock ? `${vCastLock}. ${sceneText}` : sceneText
  if (!prompt) throw new Error(`${shotId} 没有可用的视频提示词`)

  // 视频与它的字幕都按章节分目录：videos/C01/S01-v1.mp4 + subtitles/C01/S01-v1.srt
  const grp = chapterGroupOf(p, shot)
  const dir = subDirIn(p.id, 'videos', grp)
  const srtDir = subDirIn(p.id, 'subtitles', grp)
  // 同角色图：用「已有最大值 + 1」，删过中间版本才不会撞号
  const n = (shot.video?.versions ?? []).reduce((m, v) => Math.max(m, Number(v.n) || 0), 0) + 1
  const outPath = path.join(dir, `${shotId}-v${n}.mp4`)
  const srtPath = path.join(srtDir, `${shotId}-v${n}.srt`)
  // 整段视频一句字幕：一律用台词原文拼接。subtitle 只是 lines 的派生显示值，
  // 不再读它（曾把「老板招呼小月」这类画面概括当字幕烧进画面）。
  const srtText = (shot.lines || []).map((l) => String(l.text || '').trim()).filter(Boolean).join('｜')

  onProgress?.({ phase: 'video', shotId, message: `正在生成 ${shotId}…` })
  if (dryRun) {
    return {
      dryRun: true,
      prompt,
      base,
      castLock: vCastLock,
      refNames: vRefNames,
      peopleLock: vLock,
      charTags: vCharTags,
      refImageCount: vRefImages.length,
      refImageMax: vRefMax,
      duration: shot.duration,
      width,
      height,
      imageFile,
      lastFrameFile,
    }
  }

  const r = await generateVideo(activeProviderId, {
    prompt,
    imageFile,
    lastFrameFile,
    ...(vRefImages.length ? { refImages: vRefImages } : {}),
    duration: shot.duration,
    outPath,
    srtText,
    srtPath,
    width,
    height,
    signal,
    onProgress: (o) => onProgress?.({ phase: 'video', shotId, ...o }),
  })

  // A2/A3：把服务端回的原片规整成「目标画幅 + 24fps + 镜头时长」。
  // 各家回的东西不一样（硅基 736×1248/16fps、智谱跟原图走），不规整后面拼不起来。
  const warnings = []
  // 通道自己报的提示（例如「参考图给了 5 张，当前视频模型只吃 4 张」）也要落到卡上，
  // 否则界面照样显示成功，用户以为参考图全用上了。
  for (const w of (r.warnings ?? [])) if (!warnings.includes(w)) warnings.push(w)
  let finalPath = r.path
  if (shot.duration > 0) {
    onProgress?.({ phase: 'video', shotId, stage: '规整画面与时长', pct: 92 })
    const normPath = path.join(dir, `${shotId}-v${n}.mp4`)
    // 豆包通道的 outPath 本身就是这个最终路径：ffmpeg 拒绝「输出=input」，
    // 所以先规整到临时文件，成功后再换上去。
    const normTmp = normPath + '.norm.mp4'
    try {
      const cropPx = cfg.video.providers[providerId || cfg.video.active]?.cropBottom ?? 0
      await normalizeVideo({ src: r.path, dest: normTmp, width, height, fps: 24, seconds: shot.duration, cropBottom: cropPx })
      await fs.rename(normTmp, normPath)
      if (path.resolve(normPath) !== path.resolve(r.path)) {
        await fs.rm(r.path, { force: true }).catch(() => {})
      }
      finalPath = normPath
    } catch (e) {
      // 规整失败别把原片弄丢，退回去用原片，并在卡上记一笔
      await fs.rm(normTmp, { force: true }).catch(() => {})
      warnings.push(`视频规整失败：${e.message}`)
      onProgress?.({ phase: 'video', shotId, stage: '规整失败，保留原片', pct: 95 })
    }
  }

  await archiveOldVersions(p, shotId, 'video', shot.video)
  pushFileVersion(shot.video, {
    file: rel(root, finalPath),
    srt: r.srt ? rel(root, r.srt) : '',
    seconds: shot.duration,
    rawSeconds: r.seconds,
    prompt,
    provider: providerId || cfg.video.active,
    warnings,
  })
  p.stage = 'videos'
  await writeProject(normalizeProject(p))
  return finalPath
}

/**
 * 一镜提升画质（本地 RIFE 补帧 + Real-ESRGAN 超分）。
 *
 * 原片不动，结果另存成 shot.videoHq 的新版本 —— 两份都留着，
 * 想回退原片随时能切，成片也优先用增强过的这份。
 */
export async function enhanceShotVideo(projectId, shotId, { target = '', model = '', onProgress, signal } = {}) {
  const p = readProject(projectId)
  const shot = (p.shots ?? []).find((s) => s.id === shotId)
  if (!shot) throw new Error(`没有这一镜：${shotId}`)
  const srcRel = currentFile(shot.video)
  if (!srcRel) throw new Error(`${shotId} 还没有视频，先出视频再来提升画质`)
  const root = projectPath(p.id)
  const src = path.join(root, srcRel)
  const has = await fs.access(src).then(() => true).catch(() => false)
  if (!has) throw new Error(`${shotId} 的视频文件不在了：${srcRel}`)

  // 提升画质的产物跟着原片走同一个章节目录
  const dir = subDirIn(p.id, 'videos', chapterGroupOf(p, shot))
  // 同角色图的规矩：用「已有最大值 + 1」，删过中间版本才不会撞号
  const n = (shot.videoHq?.versions ?? []).reduce((m, v) => Math.max(m, Number(v.n) || 0), 0) + 1
  const outPath = path.join(dir, `${shotId}-hq-v${n}.mp4`)

  onProgress?.({ phase: 'enhance', shotId, message: `给 ${shotId} 提升画质（补帧 + 超分）…` })
  await enhanceVideo({
    src,
    dest: outPath,
    target,
    model,
    signal,
    onProgress: (o) => onProgress?.({ phase: 'enhance', shotId, ...o }),
  })

  // 老项目还没有这张卡：先建好再推版本（写盘后 normalizeShot 也会兜底）
  if (!shot.videoHq || !Array.isArray(shot.videoHq.versions)) shot.videoHq = emptyCard()
  await archiveOldVersions(p, shotId, 'videoHq', shot.videoHq)
  pushFileVersion(shot.videoHq, {
    file: rel(root, outPath),
    from: srcRel,
    target: target || '',
    model: model || '',
  })
  p.stage = 'videos'
  await writeProject(normalizeProject(p))
  return { file: rel(root, outPath), abs: outPath }
}

/**
 * 批量提升画质：逐镜串行。
 * 一镜一条 GPU 任务，并发只会互相抢显存，5 秒的镜头还要 3 分钟 —— 串行反而更稳。
 */
export async function enhanceShots(projectId, shotIds, { target = '', model = '', onProgress, signal } = {}) {
  const ids = [...new Set((shotIds ?? []).filter(Boolean))]
  if (!ids.length) throw new Error('没有选中任何镜头')
  const out = []
  for (const [i, id] of ids.entries()) {
    // 软取消：正在提的那一镜让它提完，提完跳出。
    if (softCancel) break
    onProgress?.({ phase: 'enhance', index: i, total: ids.length, message: `提升画质 ${i + 1}/${ids.length}：${id}` })
    try {
      const r = await enhanceShotVideo(projectId, id, { target, model, onProgress, signal })
      out.push({ id, ok: true, ...r })
    } catch (e) {
      // 用户点了取消：这一镜不算失败，记下来就停，别把 AbortError 写成红字报错
      if (e?.name === 'AbortError' || softCancel) {
        out.push({ id, ok: false, canceled: true, error: '已取消' })
        break
      }
      out.push({ id, ok: false, error: String(e.message).slice(0, 200) })
    }
  }
  const bad = out.filter((x) => !x.ok).length
  onProgress?.({
    phase: 'enhance',
    index: ids.length,
    total: ids.length,
    message: bad ? `完成，${bad} 镜失败` : `完成：${out.length} 镜`,
  })
  return out
}

/** 批量出视频：一镜约 3 分钟，逐镜串行，别并发。 */
export async function generateVideos(projectId, shotIds, { providerId, signal, onProgress } = {}) {
  const p = await readProject(projectId)
  if (!p.shots?.length) throw new Error('还没有分镜剧本')

  const targets = Array.isArray(shotIds) && shotIds.length
    ? p.shots.filter((s) => shotIds.includes(s.id))
    : p.shots.filter((s) => currentFile(s.image) && !currentFile(s.video))

  const results = []
  for (let i = 0; i < targets.length; i++) {
    // 软取消：正在生成的那一镜让它跑完，跑完跳出，不再开下一镜。
    if (softCancel) break
    const s = targets[i]
    onProgress?.({
      phase: 'video-batch',
      index: i,
      total: targets.length,
      shotId: s.id,
      message: `正在生成 ${s.id}（${i + 1}/${targets.length}），一镜约 3 分钟`,
    })
    try {
      const file = await generateShotVideo(projectId, s.id, { providerId, signal })
      results.push({ shotId: s.id, ok: true, file })
    } catch (e) {
      results.push({ shotId: s.id, ok: false, error: e.message })
    }
  }
  return results
}

/**
 * 生成单镜配音。
 *
 * 一镜一张音频卡，但一镜里可能有好几句台词 —— 每句按说话人分配音色，
 * 分别合成后**首尾相接**成一条，不是叠在一起。
 */
/**
 * 停顿时长：配置没给就用默认值。
 * 换人 0.35 秒（一个换气的长度），同一人 0.1 秒（连着说一句）。
 */
function pickGap(v) {
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : 0
}

/** 生成一段指定长度的静音 mp3（concat 要求格式一致，所以统一 mp3）。 */
async function makeSilence(seconds, dir, tag) {
  const out = path.join(dir, `${tag}.mp3`)
  const r = await runFfmpeg(
    ['-y', '-hide_banner', '-loglevel', 'error',
     '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
     '-t', String(seconds), '-c:a', 'libmp3lame', '-q:a', '4', out],
    60000,
  )
  if (r.code !== 0) throw new Error(`生成停顿静音失败：${(r.stderr || '').slice(-200)}`)
  return out
}

/** 文件名里不能有的字符，换成下划线（中文角色名本身要留着）。 */
function safeFilePart(s) {
  return String(s || '').replace(/[\\/:*?"<>|]/g, '_').trim() || '角色'
}

/**
 * 角色卡「声音源」：用会念字的通道生成一条 3-8 秒参考录音，存进项目目录。
 * 之后 gpt-sovits / cosyvoice2 / indextts2 配音时，按「这一镜选了哪个形态」取这条音频克隆。
 *
 * 产物统一转成 16k 单声道 wav —— GPT-SoVITS 的 stageRef 按扩展名挑解码器，
 * 各家通道原生产出格式不一样（mp3 / wav），后缀对不上会读不出来。
 */
export async function generateCharacterVoiceSample(projectId, name, { providerId, form = '', text, voice, signal, onProgress } = {}) {
  const p = await readProject(projectId)
  const ch = findCharacter(p.characters || [], name, form)
  if (!ch) throw new Error(`没有这个角色卡：${name}${form ? `·${form}` : ''}`)

  const cfg = loadConfig()
  const pid = providerId || cfg.tts.active
  const prov = cfg.tts.providers?.[pid]
  if (!prov) throw new Error(`没有这个配音通道：${pid}`)
  const kind = String(prov.kind || '')
  // 克隆类通道自己就得先有参考音频，拿它生成声音源是死循环。
  if (kind === 'gpt-sovits' || kind === 'local-tts') {
    throw new Error('声音源要用会「念字」的通道生成（edge / 豆包 / 硅基流动 / 智谱 等）；GPT-SoVITS、CosyVoice2、IndexTTS2 本身得先有参考音频，不能用它生成声音源。')
  }

  // 声音源按角色各一个文件夹：audios/voices/CH03/沈月-少年期.wav
  // 角色资产不按章节分（同一角色跨章共用一条声音源）。
  const dir = subDirIn(p.id, path.join('audios', 'voices'), characterGroupOf(ch))
  await fs.mkdir(dir, { recursive: true })
  const outPath = path.join(dir, `${safeFilePart(ch.name)}-${safeFilePart(ch.form || '默认')}.wav`)
  const tmp = path.join(dir, `.tmp-${Date.now()}-${process.pid}`)

  onProgress?.({ phase: 'voiceSample', message: `正在用 ${pid} 念参考台词…` })
  const r = await tts.generateVoiceSample({
    text,
    voice: voice || ch.voiceProfile?.matchedVoice || '',
    provider: pid,
    outPath: tmp,
    signal,
  })
  try {
    onProgress?.({ phase: 'voiceSample', message: '生成好了，正在转成 16k 单声道 wav…' })
    const conv = await runFfmpeg(
      ['-y', '-hide_banner', '-loglevel', 'error', '-i', tmp, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', outPath],
      60000,
    )
    if (conv.code !== 0) throw new Error(`把声音源转成 wav 失败：${(conv.stderr || '').slice(-200)}`)
  } finally {
    await fs.unlink(tmp).catch(() => {})
  }

  let seconds = 0
  try {
    const info = await probe(outPath)
    seconds = Number(info.duration) || 0
  } catch { /* 量不出来不影响保存 */ }

  ch.voiceSample = {
    file: rel(projectPath(p.id), outPath),
    text: r.text,
    providerId: pid,
    voice: voice || ch.voiceProfile?.matchedVoice || '',
    seconds: Math.round(seconds * 100) / 100,
    createdAt: new Date().toISOString(),
  }
  // MOSS 的「音色」就是这句描述本身：记在这张卡上，以后逐句配音、重造声音源都复用它。
  if (kind === 'moss-voicegen') {
    ch.mossInstruct = String(voice || prov.instruct || '').trim()
  }
  await writeProject(p)
  return { ...ch.voiceSample, absPath: outPath }
}

/**
 * 按描述给一个角色生成音色（MiniMax Voice Design）。
 *
 * 生成的 voice_id 直接写进这张卡的 voiceProfile.matchedVoice —— 同一角色的
 * 不同形态各是一张卡，各自一套音色，不会串。同时也登记进通道的音色清单，
 * 免得只在这张卡里能用、设置页里看不到。
 * 试听音频若能拿到就存成声音源（16k wav），拿不到也不影响音色本身。
 */
export async function designCharacterVoice(projectId, name, { providerId, form = '', prompt, previewText, signal, onProgress } = {}) {
  const p = await readProject(projectId)
  const ch = findCharacter(p.characters || [], name, form)
  if (!ch) throw new Error(`没有这个角色卡：${name}${form ? `·${form}` : ''}`)
  const cfg = loadConfig()
  const pid = providerId || cfg.tts.active
  const prov = cfg.tts.providers?.[pid]
  if (!prov) throw new Error(`没有这个配音通道：${pid}`)
  if (String(prov.kind || '') !== 'minimax-tts') {
    throw new Error('「按描述生成音色」目前只有 MiniMax 通道支持。')
  }

  onProgress?.({ phase: 'voiceDesign', message: '正在让 MiniMax 按描述生成音色…' })
  const r = await tts.designVoice({ providerId: pid, prompt, previewText, signal })
  if (!r.ok) {
    if (r.code === QUOTA_CODE) throw quotaError(r.detail)
    throw new Error(r.detail || '生成音色失败')
  }

  onProgress?.({ phase: 'voiceDesign', message: `生成好了（${r.voiceId}），正在写进角色卡…` })
  // 先登记进通道清单（写 config），以后配音选音色时能看到它
  try {
    tts.registerDesignedVoice(pid, { id: r.voiceId, label: `${ch.name}${ch.form ? '·' + ch.form : ''}（AI 生成）` })
  } catch { /* 登记失败不影响这张卡用 */ }

  // 试听音频存成声音源：能当参考录音，也能直接在卡上试听
  let trialFile = ''
  const audio = String(r.trialAudio || '').trim()
  if (audio) {
    try {
      const dir = subDirIn(p.id, path.join('audios', 'voices'), characterGroupOf(ch))
      await fs.mkdir(dir, { recursive: true })
      let buf = null
      if (/^https?:\/\//i.test(audio)) {
        const res = await fetch(audio, { signal: AbortSignal.timeout(60000) })
        if (res.ok) buf = Buffer.from(await res.arrayBuffer())
      } else if (/^data:audio\//i.test(audio)) {
        buf = Buffer.from(audio.split(',')[1] || '', 'base64')
      } else if (/^[0-9a-f]+$/i.test(audio) && audio.length % 2 === 0) {
        buf = Buffer.from(audio, 'hex')
      } else if (audio.length > 64) {
        buf = Buffer.from(audio, 'base64')
      }
      if (buf?.length) {
        const tmp = path.join(dir, `.tmp-design-${Date.now()}-${process.pid}`)
        const outPath = path.join(dir, `${safeFilePart(ch.name)}-${safeFilePart(ch.form || '默认')}.wav`)
        await fs.writeFile(tmp, buf)
        try {
          // 统一转 16k 单声道 wav —— 克隆类通道按扩展名挑解码器，格式对不上会读不出来
          const conv = await runFfmpeg(
            ['-y', '-hide_banner', '-loglevel', 'error', '-i', tmp, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', outPath],
            60000,
          )
          if (conv.code === 0) {
            let sec = 0
            try { const info = await probe(outPath); sec = Number(info.duration) || 0 } catch { /* 量不出来不影响 */ }
            trialFile = rel(projectPath(p.id), outPath)
            ch.voiceSample = {
              file: trialFile,
              text: r.previewText || '',
              providerId: pid,
              voice: r.voiceId,
              seconds: Math.round(sec * 100) / 100,
              createdAt: new Date().toISOString(),
            }
          }
        } finally {
          await fs.unlink(tmp).catch(() => {})
        }
      }
    } catch { /* 试听音频存不下来不影响音色本身 */ }
  }

  ch.voiceProfile = {
    ...(ch.voiceProfile || {}),
    voiceBrief: String(prompt || '').trim(),
    matchedVoice: r.voiceId,
    reason: '按描述生成（MiniMax Voice Design）',
    params: ch.voiceProfile?.params || {},
    generatedAt: new Date().toISOString(),
    providerId: pid,
    voicePool: pid,
  }
  p.stage = 'voice'
  await writeProject(normalizeProject(p))
  return { ok: true, voiceId: r.voiceId, providerId: pid, trialFile, name: ch.name, form: ch.form || '' }
}

/** 删掉角色卡上的声音源（连音频文件一起删），回到 refs/<角色名>.wav 的老行为。 */
export async function deleteCharacterVoiceSample(projectId, name, form = '') {
  const p = await readProject(projectId)
  const ch = findCharacter(p.characters || [], name, form)
  if (!ch) throw new Error(`没有这个角色卡：${name}${form ? `·${form}` : ''}`)
  if (ch.voiceSample?.file) {
    // voiceSample.file 来自 project.json，可能是手改过的 "../../x.wav" —— 只删项目目录里的
    const root = path.resolve(projectPath(p.id))
    const f = path.resolve(root, ch.voiceSample.file)
    if (f.startsWith(root + path.sep)) await fs.unlink(f).catch(() => {})
  }
  delete ch.voiceSample
  await writeProject(p)
  return true
}

/**
 * 台词页「生成语气」：让文本 AI 读这一章正文 + 台词 + 角色设定，
 * 逐句推断该怎么说，填进台词卡的 emotion。
 *
 * 只填 emotion，不动台词原文、不动音色。语气是「怎么说」，台词是「说什么」。
 */
export async function generateLineEmotions(projectId, chapterId = '', { signal, onProgress, llm = null } = {}) {
  const p = await readProject(projectId)
  const ch = pickChapter(p, chapterId)
  if (!ch) throw new Error('这一章不存在')
  const shots = (p.shots ?? []).filter((s) => (s.chapterId || ch.id) === ch.id)
  const targets = shots.filter((s) => (s.lines ?? []).some((l) => String(l.text || '').trim()))
  if (!targets.length) throw new Error('这一章还没有台词，先在剧本标签里生成分镜和台词')

  onProgress?.({ phase: 'lineEmotion', message: '读这一章的正文与台词…' })
  const chapterText = await downstreamChapterText(p, ch, SHOTS_SOURCE_MAX, { signal }).catch(() => '')
  const spec = promptLineEmotions({
    chapter: ch.name || ch.title || '',
    // downstreamChapterText 内部已走 chapterSourceText（卡片 source 或 novel.txt 回切）；
    // 它整个失败时也别退回 ch.source —— 短剧模式的卡上本来就没有 source。
    chapterText: chapterText || (await chapterSourceText(p, ch).catch(() => '')),
    shots: targets.map((s) => ({
      id: s.id,
      name: s.name || '',
      lines: (s.lines ?? []).map((l) => ({ who: l.who, text: l.text })),
    })),
    characters: (p.characters ?? []).map((c) => ({
      name: c.name,
      form: c.form || '',
      role: c.role || '',
      personality: c.personality || c.appearance || '',
    })),
  })
  onProgress?.({ phase: 'lineEmotion', message: '逐句推断语气…' })
  const json = await callJson(spec, { signal, temperature: 0.6, llm })
  const list = Array.isArray(json?.emotions) ? json.emotions : []

  // 按「镜号 → 序号」归位；模型多给的、对不上的直接丢掉，别污染台词卡。
  const byShot = new Map()
  for (const e of list) {
    const sid = String(e?.shotId || '').trim()
    const idx = Number(e?.index)
    const emo = String(e?.emotion || '').trim()
    if (!sid || !Number.isInteger(idx) || idx < 0 || !emo) continue
    if (!byShot.has(sid)) byShot.set(sid, new Map())
    byShot.get(sid).set(idx, emo)
  }

  let filled = 0
  let touched = 0
  for (const s of targets) {
    const m = byShot.get(s.id)
    if (!m || !m.size) continue
    let changed = false
    s.lines = (s.lines ?? []).map((l, i) => {
      const emo = m.get(i)
      if (!emo) return l
      filled++
      changed = true
      return { ...l, emotion: emo }
    })
    if (changed) touched++
  }
  if (!filled) throw new Error('模型没有给出可用的语气，再试一次')
  await writeProject(p)
  onProgress?.({ phase: 'lineEmotion', message: `填好 ${filled} 句` })
  return { shots: touched, filled }
}

export async function generateShotAudio(projectId, shotId, { providerId, signal, onProgress, refCharacters } = {}) {
  const p = await readProject(projectId)
  const shot = p.shots.find((s) => s.id === shotId)
  if (!shot) throw new Error(`没有这一镜：${shotId}`)

  const lines = (shot.lines || []).filter((l) => String(l.text || '').trim())
  // 没台词不是错误 —— 按「没人说话就空着」的规则，这种镜头本来就该跳过。
  // 以前这里 throw，批量配音时会被记成「失败」，用户看到一片红其实什么都没坏。
  if (!lines.length) return null

  const cfg = loadConfig()
  const pid = providerId || cfg.tts.active
  // 性别的来源只有角色卡。
  const genderMap = tts.buildGenderMap(p.characters ?? [])
  // 音色跟着「这一镜选了哪个形态」走：沈月少年期是男身、成年期是女性，不能共用一个声音。
  // voiceProfilesOf 按「名字|形态」建表，这里塌成「名字 → profile」交给下游按 who 取。
  const profiles = profilesForShot(p, shot, lines)

  // 配音按章节分目录：audios/C01/S01-v1.mp3，临时目录也在章节目录里
  const grp = chapterGroupOf(p, shot)
  const dir = subDirIn(p.id, 'audios', grp)
  // 同角色图/视频：用「已有最大值 + 1」，删过中间版本才不会撞号
  const n = (shot.audio?.versions ?? []).reduce((m, v) => Math.max(m, Number(v.n) || 0), 0) + 1
  const tmpDir = subDirIn(p.id, path.join('audios', `.tmp-${shotId}-v${n}`), grp)
  await fs.mkdir(tmpDir, { recursive: true })

  const parts = []
  const usedVoices = []
  // 2026-12-01（用户 m01148）：画布上连进来的角色卡决定「这次用谁的声音源」。
  // 连了就按连线走；没连就退回原来的行为（按台词 who 去角色卡里找）。
  // 只影响**参考音频的来源**，不改念哪句台词 —— 台词永远是 shot.lines。
  const refNames = (Array.isArray(refCharacters) ? refCharacters : [])
    .map((n) => String(n || '').trim())
    .filter(Boolean)
  const pickRefCard = (who, form) => {
    if (refNames.length) {
      // 连线里点名了这个角色就用他；没点名但只连了一个人，就用那一个
      // （音频卡通常只连一张角色卡，硬要 who 完全等于连线名会白白丢掉）。
      const hit = refNames.find((n) => n === who)
      if (hit) return findCharacter(p.characters || [], hit, form) || findCharacter(p.characters || [], hit, '')
      if (refNames.length === 1) {
        const only = refNames[0]
        return findCharacter(p.characters || [], only, form) || findCharacter(p.characters || [], only, '')
      }
      return null
    }
    return who ? (findCharacter(p.characters || [], who, form) || findCharacter(p.characters || [], who, '')) : null
  }
  try {
    for (let i = 0; i < lines.length; i++) {
      if (signal?.aborted) throw new Error('已取消')
      const l = lines[i]
      const voice = tts.resolveVoice({
        providerId: pid,
        who: l.who,
        explicit: l.voice || l.voiceParams?.voiceId,
        genderMap,
        voiceProfiles: profiles,
      })
      usedVoices.push(voice)
      // 声音源：这一句是谁说的、这一镜给他选了哪个形态，就用那张卡里的参考录音去克隆。
      // 没设声音源就传 undefined —— tts.synthesize 会回落到 refs/<角色名>.wav 的老行为，
      // 老项目一行都不用改。
      const who = String(l.who || '').trim()
      const form = String(shot.forms?.[who] || '').trim()
      const card = pickRefCard(who, form)
      const sample = card?.voiceSample
      const refAudio = sample?.file ? path.join(projectPath(p.id), sample.file) : undefined
      const refText = sample?.text || undefined
      // MOSS 没有音色 id，只有一句文字描述：优先用这个角色自己的，没设就用通道默认。
      // 同一角色的不同形态是不同的卡，描述也各记各的，不会串。
      const mossInstruct = String(cfg.tts.providers?.[pid]?.kind || '') === 'moss-voicegen'
        ? mossInstructOf(card, cfg.tts.providers?.[pid])
        : ''
      const out = path.join(tmpDir, `${String(i + 1).padStart(2, '0')}.mp3`)
      onProgress?.({
        phase: 'audio',
        shotId,
        message: lines.length > 1
          ? `正在配音 ${shotId}（${i + 1}/${lines.length}）`
          : `正在配音 ${shotId}…`,
      })
      // 豆包支持用文字描述音色：把整镜多句拼成一段，能让不同角色出不同声音。
      // 其它通道只能选固定音色，逐句合成。
      const dou = String(cfg.tts.providers?.[pid]?.kind || '') === 'doubao-speech'
      const speech = speechParamsFor(l, { baseRate: cfg.tts.rate })
      const text = dou ? tts.buildDoubaoShotPrompt(shot, [{ ...l, text: speech.text }], profiles) : speech.text
      // emotion 是「这一句怎么说」：能控情绪的通道（IndexTTS2）会用它，
      // 不支持的通道忽略这个字段，不会假装生效。
      await tts.synthesize({ ...speech, text, voice: mossInstruct || voice, provider: pid, outPath: out, signal, refAudio, refText })
      parts.push(out)

      // 换人说话要留呼吸空间，同一人接着说就紧凑一点。
      // 不插停顿的话，张叔刚说完沈月立刻接上 —— 听起来像两个人抢话。
      const next = lines[i + 1]
      if (next) {
        const gap = Number.isFinite(l.voiceParams?.pauseAfter) ? Math.max(0, l.voiceParams.pauseAfter) : String(l.who || '').trim() !== String(next.who || '').trim()
          ? pickGap(cfg.tts.lineGapChange)      // 换人
          : pickGap(cfg.tts.lineGapSame)       // 同一人
        if (gap > 0) {
          parts.push(await makeSilence(gap, tmpDir, `gap-${i}`))
        }
      }
    }

    const outPath = path.join(dir, `${shotId}-v${n}.mp3`)
    await concatAudio(parts, outPath)

    // A4：配音比镜头长就会在成片里被截断（或者后面几镜对不上）。
    // 先量出来，超了就给个明确的警告，让人知道该改台词还是改镜头时长。
    let seconds = 0
    let overflow = 0
    try {
      const info = await probe(outPath)
      seconds = Number(info.duration) || 0
      if (shot.duration > 0 && seconds > shot.duration + 0.15) {
        overflow = Math.round((seconds - shot.duration) * 100) / 100
      }
    } catch { /* 量不出来就算了，不影响出音频 */ }

    await archiveOldVersions(p, shotId, 'audio', shot.audio)
    pushFileVersion(shot.audio, {
      file: rel(projectPath(p.id), outPath),
      provider: pid,
      seconds: Math.round(seconds * 100) / 100,
      shotSeconds: shot.duration,
      overflow,
      lines: lines.map((l) => ({ who: l.who, text: l.text })),
      voices: parts.length,
      // 记下每句实际用了哪个音色：换了形态卡之后出问题，能一眼看出是选错了卡
      // 还是通道里没有那个音色（resolveVoice 会退回默认）。
      voiceOf: lines.map((l, i) => ({
        who: l.who,
        form: String(shot.forms?.[String(l.who || '').trim()] || ''),
        voice: usedVoices[i] || '',
      })),
    })
    p.stage = 'audios'
    await writeProject(p)
    return outPath
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

/** 批量配音：逐镜串行，一镜几句就调几次 TTS。 */
export async function generateAudios(projectId, shotIds, { providerId, signal, onProgress, refCharacters } = {}) {
  const p = await readProject(projectId)
  if (!p.shots?.length) throw new Error('还没有分镜剧本')

  const targets = Array.isArray(shotIds) && shotIds.length
    ? p.shots.filter((s) => shotIds.includes(s.id))
    : p.shots.filter((s) => !currentFile(s.audio))

  const results = []
  for (let i = 0; i < targets.length; i++) {
    // 软取消：正在配的这一镜让它配完，配完跳出。
    if (softCancel) break
    const s = targets[i]
    onProgress?.({
      phase: 'audio-batch',
      index: i,
      total: targets.length,
      shotId: s.id,
      message: `正在配音 ${s.id}（${i + 1}/${targets.length}）`,
    })
    try {
      const file = await generateShotAudio(projectId, s.id, { providerId, refCharacters, signal })
      // null = 这一镜里勾中的角色一句台词都没有，跳过不算失败
      if (file === null) results.push({ shotId: s.id, ok: true, skipped: true })
      else results.push({ shotId: s.id, ok: true, file })
    } catch (e) {
      results.push({ shotId: s.id, ok: false, error: e.message })
    }
  }
  return results
}

/**
 * 整章批量配音（MOSS 专用）。
 *
 * 普通 generateAudios 是「一镜一句合成一次」—— 对云端通道没问题，
 * 但 MOSS 是一次性命令行，每喊一次都要重载约 4 GB 模型（十几秒），
 * 一集三十镜就是十几分钟白等。所以这里按「谁说的 + 哪个形态」分组：
 * 一个角色本章所有句子拼成一个 txt，一次加载全部念完，再按镜拼回去。
 */
export async function generateChapterAudiosMoss(projectId, chapterId = '', { providerId, signal, onProgress } = {}) {
  const p = await readProject(projectId)
  const cfg = loadConfig()
  const pid = providerId || cfg.tts.active
  const prov = cfg.tts.providers?.[pid]
  if (!prov || prov.kind !== 'moss-voicegen') throw new Error('这个通道不是 MOSS（本地 · 按描述造音色）')

  const chapter = (p.chapters || []).find((c) => c.id === chapterId) || p.chapters?.[0]
  if (!chapter) throw new Error('还没有章节')
  const shots = (p.shots || []).filter((s) => (s.chapterId || chapter.id) === chapter.id)
  const targets = shots.map((s) => {
    const all = Array.isArray(s.lines) ? s.lines : []
    return { shot: s, lines: all.map((l, i) => ({ line: l, i })).filter((x) => String(x.line.text || '').trim()) }
  }).filter((t) => t.lines.length)
  if (!targets.length) throw new Error('这一章没有带台词的镜头')

  // 1) 按「谁说的 + 哪个形态」分组：同一角色同一形态共用一句音色描述。
  const groups = new Map()
  for (const t of targets) {
    for (const x of t.lines) {
      const who = String(x.line.who || '').trim()
      const form = String(t.shot.forms?.[who] || '').trim()
      const key = `${who}|${form}`
      if (!groups.has(key)) {
        const card = who
          ? (findCharacter(p.characters || [], who, form) || findCharacter(p.characters || [], who, ''))
          : null
        groups.set(key, { who, form, instruct: mossInstructOf(card, cfg.tts.providers?.[pid]), items: [] })
      }
      groups.get(key).items.push({ shotId: t.shot.id, i: x.i, text: String(x.line.text) })
    }
  }

  // 整章批量配音，产物按章节分目录：audios/C01/S01-v1.mp3
  // 这里的分组直接用本章 id（不是逐镜推的），临时目录也跟着落在章节目录里。
  const dir = subDirIn(p.id, 'audios', String(chapter.id || '').trim())
  const voiced = new Map()   // `${shotId}|${行号}` → wav
  const tmpDirs = []
  const list = [...groups.values()]
  try {
    // 2) 一组一次加载：把这组所有句子交给命令行，拿回 line_N.wav
    for (let gi = 0; gi < list.length; gi++) {
      // 软取消：这一组念完就停，已经念好的句子都还在 voiced 里。
      if (softCancel) break
      const g = list[gi]
      onProgress?.({
        phase: 'audio-moss',
        index: gi,
        total: list.length,
        message: `正在给「${g.who || '旁白'}${g.form ? '·' + g.form : ''}」念 ${g.items.length} 句（${gi + 1}/${list.length} 组）`,
      })
      const outDir = path.join(dir, `.moss-g-${Date.now()}-${gi}`)
      tmpDirs.push(outDir)
      let files = []
      try {
        files = await tts.mossBatchLines({
          providerId: pid,
          lines: g.items.map((it) => it.text),
          instruct: g.instruct,
          outDir,
          signal,
        })
      } catch (e) {
        onProgress?.({ phase: 'audio-moss', message: `「${g.who || '旁白'}」这组没念成：${e.message}` })
      }
      g.items.forEach((it, k) => {
        if (files[k]) voiced.set(`${it.shotId}|${it.i}`, files[k])
      })
    }

    // 3) 按镜拼回去
    const results = []
    for (let si = 0; si < targets.length; si++) {
      if (softCancel) break
      const t = targets[si]
      onProgress?.({
        phase: 'audio-moss',
        index: si,
        total: targets.length,
        message: `正在拼 ${t.shot.id} 的配音（${si + 1}/${targets.length}）`,
      })
      const workDir = path.join(dir, `.moss-a-${Date.now()}-${si}`)
      tmpDirs.push(workDir)
      await fs.mkdir(workDir, { recursive: true })
      try {
        const parts = []
        for (let k = 0; k < t.lines.length; k++) {
          const x = t.lines[k]
          const f = voiced.get(`${t.shot.id}|${x.i}`)
          if (!f) continue
          parts.push(f)
          const next = t.lines[k + 1]
          if (next) {
            const gap = String(x.line.who || '').trim() !== String(next.line.who || '').trim()
              ? pickGap(cfg.tts.lineGapChange)
              : pickGap(cfg.tts.lineGapSame)
            if (gap > 0) parts.push(await makeSilence(gap, workDir, `gap-${x.i}`))
          }
        }
        if (!parts.length) {
          results.push({ shotId: t.shot.id, ok: false, error: '这一镜没念出音频' })
          continue
        }
        const n = (t.shot.audio?.versions ?? []).reduce((m, v) => Math.max(m, Number(v.n) || 0), 0) + 1
        const outPath = path.join(dir, `${t.shot.id}-v${n}.mp3`)
        await concatAudio(parts, outPath)

        let seconds = 0
        let overflow = 0
        try {
          const info = await probe(outPath)
          seconds = Number(info.duration) || 0
          if (t.shot.duration > 0 && seconds > t.shot.duration + 0.15) {
            overflow = Math.round((seconds - t.shot.duration) * 100) / 100
          }
        } catch { /* 量不出来就算了，不影响出音频 */ }

        await archiveOldVersions(p, t.shot.id, 'audio', t.shot.audio)
        pushFileVersion(t.shot.audio, {
          file: rel(projectPath(p.id), outPath),
          provider: pid,
          seconds: Math.round(seconds * 100) / 100,
          shotSeconds: t.shot.duration,
          overflow,
          lines: t.lines.map((x) => ({ who: x.line.who, text: x.line.text })),
          voices: parts.length,
          voiceOf: t.lines.map((x) => ({
            who: x.line.who,
            form: String(t.shot.forms?.[String(x.line.who || '').trim()] || ''),
            voice: 'moss',
          })),
        })
        results.push({ shotId: t.shot.id, ok: true, file: outPath })
      } catch (e) {
        results.push({ shotId: t.shot.id, ok: false, error: e.message })
      }
    }

    p.stage = 'audios'
    await writeProject(p)
    return results
  } finally {
    for (const d of tmpDirs) await fs.rm(d, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * 把某张产物卡的旧版文件挪进 versions/<镜号>/<类型>/，
 * 只留最新一版在主目录，避免目录里堆一堆 v1/v2/v3。
 */
/**
 * 把旧版文件从主目录挪进 versions/。
 *
 * **绝不覆盖**：目标文件已存在就换一个不冲突的名字。
 * 曾经按 `v${v.n}` 硬写，两个版本号相同（撞号 bug）时会把别人的文件盖掉 —— 那可是**直接丢图**，
 * 文件没了连补救都没法补。宁可有重名后缀，也不能让任何一个文件消失。
 */
/**
 * 把产物卡的旧版文件从主目录挪进 versions/。
 *
 * 导出给验收脚本调（scripts/verify-media-path-integrity.mjs）：
 * 「连归档 3 次文件名不变、不产生 -2」这条判据只测源码字符串是测不出来的，
 * 必须真跑一遍。
 */
export async function archiveOldVersions(project, shotId, type, card) {
  if (!card?.versions?.length) return
  const root = projectPath(project.id)
  const dir = subDir(project.id, path.join('versions', shotId, type))
  const verPrefix = rel(root, dir) + '/'
  for (const v of card.versions) {
    if (!v.file) continue
    // 已经在 versions/ 里了：**跳过**。
    //
    // 原来这里不看位置，每次重画都把全部历史版本再搬一遍：目标名固定
    // `v<n>.<ext>`，撞名就加 -2。于是每出一张图，所有旧版本集体改一次名，
    // 记录跟着改 —— 中间断一次就是永久错位（实测 versions/CH01-full/ 里
    // 一半叫 v10-2.png、一半叫 v11.png，就是这么来的）。
    // 归档是"把主目录的旧版挪走"这一个动作，挪过一次就结束了。
    if (String(v.file).startsWith(verPrefix)) continue
    const abs = path.join(root, v.file)
    try {
      await fs.access(abs)
    } catch {
      continue
    }
    // 目标名**保留原文件名**（CH78-full-v3.png → versions/CH78-full/character/CH78-full-v3.png）。
    //
    // 为什么不继续用 v<n>.<ext>：那样记录和磁盘之间少了一层可反推的对应关系，
    // 一旦错位就只能靠猜。保留原名之后，"记录指向的文件"和"磁盘上的文件"
    // 永远是同一个名字，读的时候可以按名字接回来（store.js 的 healMediaPaths）。
    const base = path.basename(abs)
    let dest = path.join(dir, base)
    // 真撞名（不同来源恰好同名）才加后缀，且后缀是确定性的，不是随机计数。
    let n = 2
    while (await fs.access(dest).then(() => true).catch(() => false)) {
      const ext = path.extname(base)
      dest = path.join(dir, `${base.slice(0, base.length - ext.length)}~${n}${ext}`)
      n++
      if (n > 50) break // 兜底，别无限循环
    }
    try {
      await fs.rename(abs, dest)
    } catch {
      // 搬不动就**保持原样**：文件留在主目录里，记录也别改。
      // 宁可目录里多一张旧图，也不能让记录指向一个不存在的位置（那就是裂图）。
      continue
    }
    v.file = rel(root, dest)
  }
}

/**
 * 一版制（保留但已不再用于分镜/视频/音频）：把旧版文件从磁盘删掉、清空 versions。
 *
 * 2026-11-12 起分镜图 / 视频 / 音频重新生成都改用 archiveOldVersions ——
 * 旧版只挪进 versions/ 归档、不删，界面上能挑回任意一版，也修掉了
 * 「额度中断后续跑把已生成好的图全删了」那个坑。
 * 这个函数留着给别的调用方，别再往镜头卡上用。
 */
async function dropOldVersions(project, shotId, type, card) {
  if (!card) return
  const root = projectPath(project.id)
  for (const v of card.versions ?? []) {
    if (v.file) await fs.rm(path.join(root, v.file), { force: true }).catch(() => {})
    if (v.srt) await fs.rm(path.join(root, v.srt), { force: true }).catch(() => {})
  }
  // 以前挪进 versions/ 的旧文件也一并清掉，磁盘上不留
  await fs.rm(subDir(project.id, path.join('versions', shotId, type)), { recursive: true, force: true }).catch(() => {})
  card.versions = []
  card.current = 0
}

// ------------------------------------------------------------------ 对话

export async function sendChat(projectId, userText, { signal } = {}) {
  const p = projectId ? await readProject(projectId) : null
  const history = (p?.chat ?? []).slice(-12).map((m) => ({ role: m.role, content: m.text ?? m.content ?? '' }))

  const spec = promptChat({ project: p, history, userText })
  const r = await chat({
    messages: [
      { role: 'system', content: spec.system },
      { role: 'user', content: spec.user },
    ],
    llm: cfgLlm(),
    signal,
  })

  if (p) {
    p.chat = [...(p.chat ?? []), { role: 'user', content: userText, at: Date.now() }, { role: 'assistant', content: r.text, at: Date.now() }]
    await writeProject(p)
  }
  return r.text
}

/**
 * 永久清空这个项目的对话记录（写盘，重开软件也不会回来）。
 *
 * 只删 p.chat —— 分镜/角色/媒体产物一概不动，对话只是聊天，不是数据源。
 */
export async function clearChat(projectId) {
  const p = await readProject(projectId)
  const n = (p.chat ?? []).length
  p.chat = []
  await writeProject(p)
  return { removed: n }
}

// ------------------------------------------------------------------ 删除

const MEDIA_DIRS = ['images', 'videos', 'audios', 'subtitles']

/** 删掉一个镜头在磁盘上的所有产物（含历史版本）。 */
async function removeShotFiles(projectId, shotId) {
  const root = projectPath(projectId)
  for (const dir of MEDIA_DIRS) {
    // 图/视频/配音/字幕现在落在 images/<章节>/ 这种子目录里，
    // 只扫一级目录会漏掉整章的文件，删完硬盘还在涨。
    for (const d of await mediaSubDirs(root, dir)) {
      let names = []
      try {
        names = await fs.readdir(d)
      } catch {
        continue
      }
      await Promise.all(
        names.filter((n) => n.startsWith(`${shotId}-`)).map((n) => fs.rm(path.join(d, n), { force: true })),
      )
    }
  }
  await fs.rm(path.join(root, 'versions', shotId), { recursive: true, force: true })
}

/** 批量删镜：项目记录和磁盘产物一起删。
 *
 * 2026-12-06：顺序改成「先写记录，再删文件」。
 * 原来是先删文件、后写 project.json —— 写盘一旦失败（磁盘满、杀毒锁文件、
 * 两个窗口同时写），记录里镜头还在、文件却已经没了：界面上一排裂图，
 * 而且没法恢复。反过来先落记录、再删文件，最坏情况只是硬盘上多留几个
 * 没人引用的文件（下次清理能扫掉），不会再出现「记录指着不存在的文件」。
 */
export async function deleteShots(projectId, shotIds) {
  const p = await readProject(projectId)
  const ids = new Set(Array.isArray(shotIds) ? shotIds : [shotIds])
  const gone = (p.shots ?? []).filter((s) => ids.has(s.id)).map((s) => s.id)
  if (!gone.length) return { removed: 0, ids: [] }
  p.shots = (p.shots ?? []).filter((s) => !ids.has(s.id))
  for (const ch of p.chapters ?? []) ch.shotIds = (ch.shotIds ?? []).filter((i) => !ids.has(i))
  await writeProject(normalizeProject(p))
  // 记录已经落盘，这一步失败也不影响正确性：最多留下孤儿文件。
  for (const id of gone) {
    try {
      await removeShotFiles(projectId, id)
    } catch (e) {
      console.warn('[deleteShots] 记录已删，文件没删干净', id, e?.message || e)
    }
  }
  return { removed: gone.length, ids: gone }
}

/**
 * 批量删角色：只从项目里摘掉角色卡，**磁盘上的立绘/视频/配音一律不动**。
 *
 * 为什么留文件：卡片删错了还能从 cards/ 里翻回来重指（工坊的图片是按
 * `<角色id>-<视图>-v<n>.png` 命名的，路径是可推的）。反过来「连文件一起删」
 * 是不可逆的，而角色卡恰恰是最容易误勾的一类（一页几十张，还都是小缩略图）。
 *
 * 顺带要收拾的地方：
 *   - 分镜里的 refCharacters / forms 引用了被删角色的名字 → 摘掉
 *   - 台词里 who 是被删角色 → 这条台词没主了，一并删（不然配音会找不到音色）
 *   - 大纲 characters 里的同名条目 → 摘掉
 */
export async function deleteCharacters(projectId, characterIds) {
  const p = await readProject(projectId)
  const ids = new Set((Array.isArray(characterIds) ? characterIds : [characterIds]).map(String))
  const gone = (p.characters ?? []).filter((c) => ids.has(String(c.id)))
  if (!gone.length) return { removed: 0, names: [] }
  // 同一个基础名可能有多张卡（男装/女装）：只有当**这个名字的卡一张不剩**时，
  // 才去清分镜和台词里的引用，否则会误删另一形态的台词。
  const goneNames = gone.map((c) => String(c.name || '').trim()).filter(Boolean)
  const stayNames = new Set(
    (p.characters ?? [])
      .filter((c) => !ids.has(String(c.id)))
      .map((c) => String(c.name || '').trim())
      .filter(Boolean),
  )
  const deadNames = [...new Set(goneNames)].filter((n) => !stayNames.has(n))

  p.characters = (p.characters ?? []).filter((c) => !ids.has(String(c.id)))

  if (deadNames.length) {
    const dead = new Set(deadNames)
    for (const shot of p.shots ?? []) {
      if (Array.isArray(shot.refCharacters)) {
        shot.refCharacters = shot.refCharacters.filter((n) => !dead.has(String(n).trim()))
      }
      if (shot.forms && typeof shot.forms === 'object') {
        for (const n of dead) delete shot.forms[n]
      }
      if (Array.isArray(shot.lines)) {
        shot.lines = shot.lines.filter((l) => !dead.has(String(l?.who || '').trim()))
      }
    }
  }

  await writeProject(normalizeProject(p))
  return { removed: gone.length, names: deadNames }
}

/** 批量删章：这一章的镜头和产物一起删。
 *
 * 2026-12-06：和 deleteShots 一样改成「先写记录，再删文件」。
 * 另外 `removedChapters` 原来返回的是 `ids.size`（用户勾了几个），
 * 不是真正删掉几个 —— 勾了 3 个、其中 1 个早就不存在，界面会说删了 3 章。
 * 现在按实际命中的算。
 */
export async function deleteChapters(projectId, chapterIds, { expectedNames } = {}) {
  // readProject/writeProject 均同步，核名到写记录之间不 await，避免插入重命名动作。
  const p = readProject(projectId)
  const ids = new Set(Array.isArray(chapterIds) ? chapterIds : [chapterIds])
  if (!expectedNames || typeof expectedNames !== 'object' || Array.isArray(expectedNames)) {
    throw new Error('删章缺少 expectedNames：先读取并核对所选章节的完整章名')
  }
  for (const id of ids) {
    const ch = (p.chapters || []).find((c) => c.id === id)
    if (!ch) throw new Error(`没有这一章：${id}`)
    assertChapterName(ch, expectedNames[id])
  }
  reserveChapterIds(p)
  const goneChapters = (p.chapters ?? []).filter((c) => ids.has(c.id)).map((c) => c.id)
  const shotIds = (p.shots ?? []).filter((s) => ids.has(s.chapterId)).map((s) => s.id)
  if (!goneChapters.length && !shotIds.length) {
    return { removedChapters: 0, removedShots: 0 }
  }
  // 删卡之前先把章节文件夹路径记下来（记录删掉后就按新章名找不到了）
  const folders = goneChapters.map((id) => ({
    id,
    folder: normalizeMode(p.mode) === 'novel' ? manuscript.chapterFolderPath(projectId, id, p) : '',
  }))
  p.shots = (p.shots ?? []).filter((s) => !ids.has(s.chapterId))
  p.chapters = (p.chapters ?? []).filter((c) => !ids.has(c.id))
  // 一章不剩就留一个空壳，免得界面没地方落脚
  if (!p.chapters.length) {
    p.chapters = [normalizeChapter({ id: allocateChapterId(p), name: p.title || '第 1 集' }, 0)]
    p.shots = []
  }
  writeProject(normalizeProject(p))
  for (const id of shotIds) {
    try {
      await removeShotFiles(projectId, id)
    } catch (e) {
      console.warn('[deleteChapters] 记录已删，文件没删干净', id, e?.message || e)
    }
  }
  // 小说模式：章节文件夹（正文.md + 章纲.md）连同里面的东西一起删，并清掉蓝图/章纲里的孤儿引用
  if (goneChapters.length && normalizeMode(p.mode) === 'novel') {
    for (const { id, folder } of folders) {
      if (!folder) continue
      try {
        await fs.rm(folder, { recursive: true, force: true })
      } catch (e) {
        console.warn('[deleteChapters] 记录已删，章节文件夹没删干净', id, e?.message || e)
      }
    }
    manuscript.cleanupChapterReferences(projectId, goneChapters)
  }
  return { removedChapters: goneChapters.length, removedShots: shotIds.length }
}

// ------------------------------------------------------------------ 角色卡

/**
 * 给所有角色定音色：出角色卡时顺手跑一遍，结果存进 character.voiceProfile，全片复用。
 * 台词级的 tone 只影响那一句，不动这里。
 */
/**
 * 通读整本小说，抽出**原著里真实写到的全部角色**，建卡。
 *
 * 为什么这么做（而不是从大纲里拿角色）：
 *   大纲是模型看摘要后概括的，会漏掉只在少数章节出现的配角，
 *   也会把同一人的不同阶段并成一个。直接从正文抽才贴原著。
 *
 * 为什么分批：整本几十万字塞不进一次上下文，而且一次要求它列几十个角色
 * 必然被截断（实测 8 千 token 写 11 镜都吃力）。所以：
 *   按章节切批 → 每批只抽**这一段出场的人** → 和已知的合并（同名/别名去重）。
 *
 * 去重靠名字 + aliases：同一人换了称呼（「沈月」「小月」「老沈家那个丫头」）
 * 靠 aliases 合并，不会拆成三张卡。
 *
 * @param {object} o
 * @param {number} o.chunkChars 每批读多少字（默认 3500）
 *
 * 为什么是 3500 而不是 8000（2026-11-09 改）：
 * 一批里塞的角色越多，模型给每个人的输出预算就越少 —— 实测 8000 字一批时
 * 项目里 164 张卡有 124 张 appearance 不到 100 字（中位 79），
 * 而用户单独重生成的标准样本是 173 字。这不是模型不行，是它被摊薄了。
 * 3500 字一批通常只出场 2-3 人，每人有足够篇幅写足。
 * 代价：批次数约翻倍，抽角色更慢更贵 —— 用户明确接受这个代价换描述质量。
 * @param {boolean} o.replace   是否替换现有角色卡（默认 false = 只补新的）
 */
export async function extractCharactersFromNovel(projectId, {
  chunkChars = 3500, replace = false, roles = null, signal, onProgress, llm = null,
} = {}) {
  // llm 可选 { providerId, model }：整本重跑临时路由到指定通道（不动全局 active）。
  // llm 可选 { providerId, model, thinkingOff }：整本重跑临时路由到指定通道（不动全局 active）。
  // thinkingOff 显式传 false 时，会盖过配置里该通道的默认「关思考」——「思考开启」对照实验要用。
  const llmOverride = llm?.providerId
    ? { providerId: llm.providerId, model: llm.model,
        ...(typeof llm.thinkingOff === 'boolean' ? { thinkingOff: llm.thinkingOff } : {}) }
    : null
  const p = await readProject(projectId)
  const text = readNovelText(projectId)
  if (!text.trim()) throw new Error('这个项目里没有原文，先导入一本小说。')

  // 按章节切（没章节就按字数切），每批凑够 chunkChars 左右
  // 2026-12-06 审计（R128）：原来只认章节卡上的 source。短剧模式导入的章卡没有
  // source（正文在 novel.txt 里），于是整本书退化成「按字数切」，拆出来的角色
  // 丢了章节归属、角色名也常常被切在句子中间。改成：卡上有 source 就用；没有就
  // 按章号从 novel.txt 切回来（和拆分镜同一套 chapterSourceText 的思路）。
  const parsedChapters = (() => {
    try {
      return novel.buildChapters(text).chapters
    } catch {
      return []
    }
  })()
  const bodyById = new Map(parsedChapters.map((c) => [String(c.id), String(c.text || '')]))
  const units = []
  for (const c of p.chapters ?? []) {
    const own = String(c.source || '').trim()
    const body = own || String(bodyById.get(String(c.id)) || '').trim()
    if (body) units.push({ name: c.name || c.id, text: body })
  }
  if (!units.length) {
    splitByChars(text, chunkChars).forEach((t, i) => units.push({ name: `第 ${i + 1} 段`, text: t }))
  }

  const batches = []
  let cur = { names: [], text: '' }
  for (const u of units) {
    if (cur.text && cur.text.length + u.text.length > chunkChars) {
      batches.push(cur)
      cur = { names: [], text: '' }
    }
    cur.names.push(u.name)
    cur.text += `${cur.text ? '\n\n' : ''}【${u.name}】\n${u.text}`
  }
  if (cur.text) batches.push(cur)

  // 已知角色（跨批累积）：只留身份信息与「最完整的一版外形」作 fallback。
  // 逐段外貌「观察」单独存进 observations（按角色分组），第二遍聚类全靠它，
  // 所以这里不再把几十段外形拼成一条 —— 拼出来的超长串没法判断到底几副长相。
  const known = []
  const observations = new Map() // name -> [{ batch, appearance, lookEn, outfit, props }]
  const seedKnown = (c) => {
    known.push({ name: c.name, role: c.role || '', look: c.look || '', lookEn: c.lookEn || '', appearance: c.appearance || '', outfit: c.outfit || '', props: c.props || '', aliases: c.aliases || [] })
  }
  if (!replace) {
    for (const c of p.characters ?? []) {
      seedKnown(c)
      // 老卡只见过一副长相，算一条观察（batch 0 表示「旧卡」）
      if (!observations.has(c.name)) observations.set(c.name, [])
      observations.get(c.name).push({ batch: 0, appearance: c.appearance || c.look || '', lookEn: c.lookEn || '', outfit: c.outfit || '', props: c.props || '' })
    }
  }

  // 逐段外貌观察：同一个角色在 N 段里出现就攒 N 条，一条都不丢。
  // 名字可能带别名（模型偶尔换称呼），先按本次的 name 存，聚类前再统一归并到主名。
  const addObservation = (name, o) => {
    if (!observations.has(name)) observations.set(name, [])
    observations.get(name).push(o)
  }

  // ---- 逐段抽取：失败的先记账，等 54 段全部读完再回头补读 ----
  // 单批失败（内容审核 451 / 限频耗尽 / 模型写坏 JSON / 网络 fetch failed）不该毁掉
  // 整本书的抽取，但「跳过就算了」会让这一段里的角色直接缺失。所以先记下失败的段落，
  // 全部读完后再补读，补读成功才进聚类。
  const failedBatches = [] // [{ i, err }]

  // 断点任务名 + 开始时间：额度耗尽时写进 .tasks/extract.json，用户换模型后接着跑。
  const TASK_KIND = 'extract'
  const startedAt = new Date().toISOString()
  const cacheOf = (i) => readCache(projectId, TASK_KIND, cacheKey(batches[i].text))
  /** 把「哪几段已经读好了」落盘。已完成 = 缓存里有结果的段。 */
  const savePaused = (why) => {
    const done = []
    for (let k = 0; k < batches.length; k++) if (cacheOf(k) !== undefined) done.push(k + 1)
    const doneSet = new Set(done)
    writeTaskState(projectId, TASK_KIND, {
      title: '读正文抽角色',
      status: 'paused',
      startedAt,
      total: batches.length,
      done,
      pending: batches.map((_, k) => k + 1).filter((n) => !doneSet.has(n)),
      failed: failedBatches.map((x) => x.i + 1),
      reason: why,
    })
  }

  // 上次没跑完：进度已经在缓存里，这一轮会自动跳过读好的段。
  const prevState = readTaskState(projectId, TASK_KIND)
  if (prevState?.status === 'paused' && (prevState.done ?? []).length) {
    onProgress?.({
      phase: 'extract',
      index: 0,
      total: batches.length,
      message: `接着上次的进度跑：${prevState.done.length}/${prevState.total} 段已经读好了，这轮只补剩下的`,
    })
  }

  const runBatch = async (i, round) => {
    const b = batches[i]
    const key = cacheKey(b.text)
    const cached = readCache(projectId, TASK_KIND, key)
    const fromCache = cached !== undefined
    onProgress?.({
      phase: 'extract',
      index: i,
      total: batches.length,
      message: fromCache
        ? `第 ${i + 1}/${batches.length} 段用上次的结果（${b.names.join('、')}）`
        : round > 1
          ? `补读第 ${i + 1}/${batches.length} 段（第 ${round - 1} 轮重试：${b.names.join('、')}）…`
          : `正在读第 ${i + 1}/${batches.length} 段正文（${b.names.join('、')}）…`,
    })
    let raw
    let fresh = false
    if (fromCache) {
      raw = cached
    } else {
      try {
        raw = await callJson(
          promptExtractCharacters({ text: b.text, index: i + 1, total: batches.length, known, styleId: p.style }),
          { signal, temperature: 0.5, llm: llmOverride },
        )
      } catch (e) {
        // 取消信号不吞，照常中断；其余错误返回给调用方记账
        if (signal?.aborted) throw e
        // 额度没了不是「这段读坏了」—— 再重试、再往下跑都是白烧时间。
        // 立刻把进度落盘、抛专门的错误，让界面切成「已暂停」等用户换模型。
        if (isQuotaError(e)) {
          savePaused(String(e?.message || e).slice(0, 120))
          throw quotaError(e?.message || e)
        }
        return String(e?.message || e).slice(0, 80)
      }
      fresh = true
    }
    const list = Array.isArray(raw) ? raw : raw?.characters
    // 结构不对就别进缓存 —— 否则以后每轮都从缓存回放同一份坏结果，
    // 补读轮和续跑全都白转（实测踩过：一次返回错形状，三次补读全在回放它）。
    if (!Array.isArray(list)) return '模型没返回角色数组'
    // 校验通过才落盘：哪怕后面崩了，这一段也不用再花钱重读
    if (fresh) { try { writeCache(projectId, TASK_KIND, key, raw) } catch {} }
    for (const c of list) {
      const name = String(c?.name || '').trim()
      if (!name) continue
      const aliases = Array.isArray(c?.aliases) ? c.aliases.map((a) => String(a).trim()).filter(Boolean) : []
      // 去重：名字撞上已知的、或别名和已知的名字/别名有交集 → 认为是同一个人
      const hit = known.find((k) => samePerson(k, name, aliases))
      if (hit) {
        // 已存在：身份信息（role/aliases）照旧合并，外形不再拼进 known —— 交给观察池
        mergeCharacterIdentity(hit, c, aliases)
        // 观察挂到主名（hit.name）下，别名写法的观察也归到同一个人
        addObservation(hit.name, {
          batch: i + 1,
          appearance: cleanField(c.appearance) || cleanField(c.look) || '',
          lookEn: cleanField(c.lookEn),
          outfit: cleanField(c.outfit),
          props: cleanField(c.props),
        })
        continue
      }
      known.push(newCharacterRecord(c, aliases, i + 1))
      addObservation(name, {
        batch: i + 1,
        appearance: cleanField(c.appearance) || cleanField(c.look) || '',
        lookEn: cleanField(c.lookEn),
        outfit: cleanField(c.outfit),
        props: cleanField(c.props),
      })
    }
    return ''
  }

  for (let i = 0; i < batches.length; i++) {
    // 软取消：这一段读完就停，前面读完的段落已经落进结果里。
    if (softCancel) break
    const err = await runBatch(i, 1)
    if (!err) continue
    failedBatches.push({ i, err })
    onProgress?.({
      phase: 'extract',
      index: i,
      total: batches.length,
      message: `第 ${i + 1}/${batches.length} 段没读成（${err}），先记下，等全部读完再补读`,
    })
  }

  // ---- 补读轮：全部段落读完后，回头重读失败的段落，最多 3 轮 ----
  const MAX_RETRY_ROUNDS = 3
  for (let round = 2; round <= MAX_RETRY_ROUNDS + 1 && failedBatches.length; round++) {
    const pending = failedBatches.splice(0, failedBatches.length)
    onProgress?.({
      phase: 'extract',
      index: pending[0].i,
      total: batches.length,
      message: `有 ${pending.length} 段没读成（第 ${pending.map((x) => x.i + 1).join('、')} 段），开始第 ${round - 1}/${MAX_RETRY_ROUNDS} 轮补读…`,
    })
    for (const item of pending) {
      if (softCancel) break
      const err2 = await runBatch(item.i, round)
      if (err2) {
        failedBatches.push({ i: item.i, err: err2 })
        continue
      }
      onProgress?.({
        phase: 'extract',
        index: item.i,
        total: batches.length,
        message: `补读成功：第 ${item.i + 1}/${batches.length} 段（${batches[item.i].names.join('、')}）`,
      })
    }
    // 这一轮还有没成的，歇一会儿再进下一轮，避开限频窗口
    if (failedBatches.length) await new Promise((r) => setTimeout(r, 4000))
  }

  if (failedBatches.length) {
    onProgress?.({
      phase: 'extract',
      index: failedBatches[0].i,
      total: batches.length,
      message: `补读 ${MAX_RETRY_ROUNDS} 轮后仍有 ${failedBatches.length} 段没读成（第 ${failedBatches.map((x) => x.i + 1).join('、')} 段），这几段里的角色会缺失`,
    })
  }

  // 别名交叉污染清洗：整本读完，有些批次会把别人（如孙辉）误当成某角色（如张杨）
  // 的别名写进去。这里的兜底规则——若某个角色的别名恰好是「另一个角色的主名」，
  // 那这个别名属于别人才对，从这张卡的别名里摘掉。主名匹配不受影响。
  stripCrossAliases(known)

  if (!known.length) throw new Error('没从原文里抽出任何角色')

  // ---- 第二遍：全书读完，按「容貌差异」把每个人的逐段观察聚类成若干形态 ----
  // 逐段读时模型看不到全书，没法判断沈月到底是同一张脸换了衣服，还是变性/跨年龄后
  // 换了一副长相。这里把同一个人的所有观察摆在一起让模型只按长相分组：
  // 容貌相近 → 融成一张更详细的卡；容貌有大差别 → 拆成多张形态卡。服装不参与判断。
  // 按角色分批送，避免一次塞 100 个角色的观察把 prompt 撑爆 / 输出截断。
  // 把别名键上的观察并回主名：观察池的 key 可能用了别名（模型某段换称呼），
  // 而 keepNames 里是主名。靠 known 的 aliases 反查，统一到主名下再聚类。
  const aliasToMain = new Map()
  for (const k of known) {
    for (const a of k.aliases ?? []) if (a && a !== k.name) aliasToMain.set(a, k.name)
    aliasToMain.set(k.name, k.name)
  }
  const obsByMain = new Map()
  for (const [name, arr] of observations) {
    const main = aliasToMain.get(name) || name
    if (!obsByMain.has(main)) obsByMain.set(main, [])
    obsByMain.get(main).push(...arr)
  }
  // 群体名 / 泛称名 / 同名性别互斥的角色根本不建卡，也就没必要花钱让模型聚类。
  const keepNames = new Set(
    known
      .filter((k) => keepRole(k.role, roles) && !nonPersonReason(k.name, k.role, obsByMain.get(k.name) ?? []))
      .map((k) => k.name),
  )
  const clusterNames = [...obsByMain.keys()].filter((n) => keepNames.has(n))
  // 一次塞太多角色，输出 JSON 太长容易被截断/写坏 → 整组退回单卡，主角就没了形态。
  // 实测「2 个角色」的输出最稳；用小组 + 失败按单角色重试，既不慢又不丢形态。
  const CLUSTER_BATCH = 2
  const clusterResult = new Map() // name -> forms[]
  const totalGroups = Math.ceil(clusterNames.length / CLUSTER_BATCH)

  // 聚类也要能续跑：结果按「角色 + 观察内容」的指纹缓存，
  // 整本重跑时前面已经比过的角色直接复用，不用再花钱。
  const CLUSTER_KIND = 'extract-cluster'
  // extra 是给 prompt 的追加要求，不参与 payload ——
  // 它不进 cacheKey，否则「补写轮」会因为 key 不同而永远命中不了缓存，白白多花钱。
  const payloadFor = (names) => names.map((n) => ({
    name: n,
    // 聚类判断要同时看中文长相和英文标签（性别/年龄/发/体型信号往往只在英文 tag 里）
    observations: (obsByMain.get(n) ?? []).map((o, i) => ({ batch: o.batch, appearance: o.appearance, lookEn: o.lookEn, _i: i + 1 })),
  }))
  const runCluster = async (payload, extra = '') => {
    const key = cacheKey(JSON.stringify(payload))
    // 带 extra 的请求（补写轮）必须绕过缓存：缓存里存的正是那份写太薄的结果，
    // 直接回放等于补写永远补不成。
    const cached = extra ? undefined : readCache(projectId, CLUSTER_KIND, key)
    if (cached !== undefined) return cached
    let raw
    try {
      raw = await callJson(
        promptClusterCharacterForms({ characters: payload, extra, styleId: p.style }),
        { signal, temperature: 0.3, llm: llmOverride },
      )
    } catch (e) {
      if (signal?.aborted) throw e
      // 额度没了：落盘 + 抛专门错误，交给界面切成「已暂停」
      if (isQuotaError(e)) {
        savePaused(String(e?.message || e).slice(0, 120))
        throw quotaError(e?.message || e)
      }
      throw e
    }
    // 只有真拿到 results 数组才进缓存 —— 空壳/错形状一旦落盘，
    // 补比轮和续跑都会一直回放它，永远补不上。
    if (!Array.isArray(raw?.results)) throw new Error('模型没返回分组结果')
    // 补写轮的结果不回写缓存：它会覆盖掉原始结果，下次整本重跑时
    // 拿到的就不是「模型原本给的」那一版，排查质量问题时看不出真相。
    if (!extra) { try { writeCache(projectId, CLUSTER_KIND, key, raw) } catch {} }
    return raw
  }

  // 把聚类结果写进 clusterResult；返回这一组里没成功拆出形态的名字
  const absorb = (group, raw) => {
    const results = Array.isArray(raw?.results) ? raw.results : []
    const got = new Set()
    for (const r of results) {
      const name = String(r?.name || '').trim()
      if (!name || !group.includes(name) || got.has(name)) continue
      const forms = normalizeClusterForms(r.forms, (obsByMain.get(name) ?? []).length)
      if (forms) { clusterResult.set(name, forms); got.add(name) }
    }
    return group.filter((n) => !got.has(n))
  }
  const clusterOne = (n, extra = '') => runCluster(payloadFor([n], extra))

  // 聚类没成功的角色：等所有组都比完再回头补比，别当场就退化成单卡（形态全丢）
  const clusterFailed = []
  const markClusterFailed = (n, why) => {
    if (!clusterFailed.includes(n)) clusterFailed.push(n)
    onProgress?.({ phase: 'extract', message: `${n} 的形态比对没成功（${why}），先记下，等全部比完再补` })
  }

  for (let s = 0; s < clusterNames.length; s += CLUSTER_BATCH) {
    // 软取消：这一组比完就停。
    if (softCancel) break
    const group = clusterNames.slice(s, s + CLUSTER_BATCH)
    const gi = Math.floor(s / CLUSTER_BATCH) + 1
    onProgress?.({ phase: 'extract', message: `正在比对 ${group.length} 个角色的全书外貌、归并形态（第 ${gi}/${totalGroups} 组）…` })
    let missing = group
    try {
      const raw = await runCluster(payloadFor(group))
      missing = absorb(group, raw)
    } catch (e) {
      // 额度错误已经在 runCluster 里落过盘了，这里必须往上抛，不能被当成「这组没比成」
      if (e?.code === QUOTA_CODE) throw e
      onProgress?.({ phase: 'extract', message: `形态比对第 ${gi} 组没成功（${String(e.message).slice(0, 50)}），改按单角色重试` })
    }
    // 模型漏答 / 整组失败的角色，逐个单独重问一次（输出短，几乎不会再坏）
    for (const n of missing) {
      try {
        const raw = await clusterOne(n)
        const still = absorb([n], raw)
        if (still.length) markClusterFailed(n, '模型没给出可用的分组')
      } catch (e2) {
        if (e2?.code === QUOTA_CODE) throw e2
        markClusterFailed(n, String(e2.message).slice(0, 40))
      }
    }
  }

  // ---- 补写轮：形态分对了但画像写太薄的角色，单独重问一次 ----
  //
  // 为什么单独一轮：模型经常「分组正确、但每组只写 50-80 字」。
  // 这种情况不缺形态，缺的是篇幅 —— 重问时把「写满 150 字」当成唯一要求压上去，
  // 比让它重新分组更省事、也不容易把已经分对的形态改坏。
  // 只补一次：连续两次都写不够是通道能力问题，继续重试只是烧钱。
  const thin = [...clusterResult.entries()]
    .filter(([, forms]) => forms.some((f) => isThinAppearance(f.appearance)))
    .map(([n]) => n)
  if (thin.length) {
    onProgress?.({
      phase: 'extract',
      message: `有 ${thin.length} 个角色的画像写得太薄（不到 ${MIN_APPEARANCE_CHARS} 字），开始补写…`,
    })
    for (const n of thin) {
      if (softCancel) break
      try {
        const raw = await clusterOne(n, EXPAND_NOTE)
        // 只有真的更长了才替换 —— 重试结果更薄的话保留原来的，别越补越差
        const before = clusterResult.get(n) || []
        const after = normalizeClusterForms(
          (Array.isArray(raw?.results) ? raw.results : []).find((r) => String(r?.name || '').trim() === n)?.forms,
          (obsByMain.get(n) ?? []).length,
        )
        if (after && after.length === before.length) {
          const better = after.map((f, i) => {
            const prev = before[i] || {}
            return isThinAppearance(f.appearance) && !isThinAppearance(prev.appearance) ? prev : f
          })
          clusterResult.set(n, better)
        }
      } catch (e) {
        if (e?.code === QUOTA_CODE) throw e
        // 补写失败不影响主流程：原来的薄画像还在，卡照样能建
        onProgress?.({ phase: 'extract', message: `${n} 的画像补写没成功（${String(e.message).slice(0, 40)}），保留原样` })
      }
    }
  }

  // ---- 补比轮：全部组比完后，对没比成的角色再单独重比，最多 3 轮 ----
  // 前面「整组失败 → 单角色重试」只给了一次机会，网络抖动 / 限频会让本来能比成的角色
  // 直接退化成单卡。这里等所有组都跑完再回头补，正好避开当时的限频窗口。
  const CLUSTER_RETRY_ROUNDS = 3
  let pendingCluster = clusterFailed.splice(0, clusterFailed.length)
  for (let round = 1; round <= CLUSTER_RETRY_ROUNDS && pendingCluster.length; round++) {
    onProgress?.({
      phase: 'extract',
      message: `有 ${pendingCluster.length} 个角色的形态没比成（${pendingCluster.join('、')}），开始第 ${round}/${CLUSTER_RETRY_ROUNDS} 轮补比…`,
    })
    const still = []
    for (const n of pendingCluster) {
      if (softCancel) break
      try {
        const raw = await clusterOne(n)
        const left = absorb([n], raw)
        if (left.length) still.push(n)
        else onProgress?.({ phase: 'extract', message: `补比成功：${n}` })
      } catch (e) {
        if (e?.code === QUOTA_CODE) throw e
        still.push(n)
      }
      // 单个之间歇一下，别连着撞限频
      await new Promise((r) => setTimeout(r, 1500))
    }
    pendingCluster = still
    if (pendingCluster.length) await new Promise((r) => setTimeout(r, 4000))
  }
  for (const n of pendingCluster) {
    clusterResult.set(n, null)
    onProgress?.({ phase: 'extract', message: `${n} 的形态比对补比 ${CLUSTER_RETRY_ROUNDS} 轮仍未成功，按单卡处理` })
  }

  // 落成角色卡：保留已有卡的视图/音色（只按名字对上），新角色建空卡
  //
  // 先按 role 筛：整本读完会抽出 100 多个（司机、老警察、番外一次性人物），
  // 真用得上的是主角/配角/反派。路人不建卡，否则角色页全是废卡。
  //
  // 再筛「不是一个人」的：群体名（村民 / 宾客 / 记者们）出图会画成一群人；
  // 泛称名（警察同志 / 店员）会被按性别拆成两个不同的人。这两类都不是
  // 「拆得细」，是根本没法定成一个人，一并筛掉。
  const nonPerson = []
  const keep = known.filter((k) => {
    if (!keepRole(k.role, roles)) return false
    const why = nonPersonReason(k.name, k.role, obsByMain.get(k.name) ?? [])
    if (why) {
      nonPerson.push(`${k.name}（${why}）`)
      return false
    }
    return true
  })
  const dropped = known.length - keep.length
  if (nonPerson.length) {
    onProgress?.({
      phase: 'extract',
      message: `筛掉 ${nonPerson.length} 个不是「一个人」的角色：${nonPerson.slice(0, 8).join('、')}${nonPerson.length > 8 ? ' 等' : ''}`,
    })
  }

  const old = new Map((p.characters ?? []).map((c) => [c.name, c]))
  // 旧卡按「名字 + 形态」留档，重建同名形态卡时接着用原 id / 视图 / 音色，
  // 别因为重跑就把用户已经出好的立绘丢掉。
  const oldByForm = new Map((p.characters ?? []).map((c) => [`${c.name}::${c.form || c.formLabel || ''}`, c]))
  // 新角色 id 不能再拿 keep 的下标当编号：keep 是筛掉路人后的子集，下标跟已有卡
  // 的实际 id 对不上，会撞号（张杨落在 idx=4 → 生成 CH05，撞上老卡邹怀玉的 CH05）。
  // 这里用「全局最大编号 +1」逐个分配，保证唯一。
  const usedIds = new Set((p.characters ?? []).map((c) => String(c.id)))
  let nextNum = (p.characters ?? []).reduce((m, c) => {
    const n = Number(String(c.id || '').replace(/^CH/, ''))
    return Number.isFinite(n) ? Math.max(m, n) : m
  }, 0)
  const allocCharId = () => {
    nextNum += 1
    while (usedIds.has(`CH${String(nextNum).padStart(2, '0')}`)) nextNum += 1
    const id = `CH${String(nextNum).padStart(2, '0')}`
    usedIds.add(id)
    return id
  }
  // 每个角色：聚类结果里的「默认」组当主卡，其余组各落一张同名形态卡。
  // 名字不变（台词/分镜继续用基础名），形态卡只多 form/formLabel 标记 + 各自外形。
  // 聚类失败/单形态的角色退回「所有观察融成一张更详细的卡」。
  const observationsFor = (name) => obsByMain.get(name) ?? []
  const richestOf = (name, field, obsIdx) => {
    // 从聚类指定的那几条观察里，挑信息量最大的一版（outfit/props 只用观察原文，不拼）
    const arr = observationsFor(name)
    let best = ''
    for (const idx of obsIdx ?? []) {
      const v = String(arr[idx - 1]?.[field] || '').trim()
      if (v && richness(v) > richness(best)) best = v
    }
    // obs 序号对不上时，兜底用该角色全部观察里最详细的一版
    if (!best) for (const o of arr) {
      const v = String(o[field] || '').trim()
      if (v && richness(v) > richness(best)) best = v
    }
    return best
  }
  const made = []
  const emittedIds = new Set()
  for (const k of keep) {
    // 主卡 seed 优先用「无 form 的默认旧卡」，退化才用同名任意旧卡。
    // old 是 name->卡 的 Map，同名多形态旧卡只留最后一张；直接拿它当主卡会
    // 让主卡继承女装/少年期那张的立绘和音色，乱套。
    const prev = oldByForm.get(`${k.name}::`) || old.get(k.name)
    const forms = clusterResult.get(k.name) // null = 退回单卡；数组 = 聚类出的形态
    const list = (forms && forms.length)
      ? forms
      : [{ form: '', appearance: richestOf(k.name, 'appearance'), lookEn: richestOf(k.name, 'lookEn'), obs: [] }]
    // 把「默认」组（form 为空）排到最前当主卡 —— 模型偶尔把女装放第一个，
    // 不挪的话 fi===0 会把女装长相当成主卡。没标默认组时第 0 组当主卡。
    const ordered = [...list]
    const defIdx = ordered.findIndex((f) => !String(f.form || '').trim())
    if (defIdx > 0) ordered.unshift(ordered.splice(defIdx, 1)[0])
    for (const [fi, f] of ordered.entries()) {
      const isMain = fi === 0
      // 非主卡必须有非空形态名，否则 key 会和主卡撞、显示也没名字
      const formName = isMain ? '' : (String(f.form || '').trim() || `形态${fi}`)
      const key = `${k.name}::${formName}`
      const prevForm = oldByForm.get(key)
      // 精简后角色卡只保留外形字段。显式清空剧情字段和 form 标记：
      // 旧卡（prev/prevForm）上残留的 personality/speakingStyle/... 和 form，
      // replace 全量重建时 {...prev} 会把它们原样带回来，必须在这里盖掉。
      const base = {
        name: k.name,
        role: k.role,
        look: '',                       // 外形统一走 appearance / lookEn
        lookEn: f.lookEn || richestOf(k.name, 'lookEn', f.obs),
        appearance: f.appearance || richestOf(k.name, 'appearance', f.obs),
        outfit: richestOf(k.name, 'outfit', f.obs),
        props: richestOf(k.name, 'props', f.obs),
        aliases: k.aliases,
        form: formName,
        formLabel: formName,
        personality: '', speakingStyle: '', goal: '', fear: '', arc: '', want: '',
        relations: [], keyScenes: [], tags: [],
      }
      const seed = isMain ? prev : prevForm
      let rec = seed
        ? normalizeCharacter({ ...seed, ...base }, 0)
        : normalizeCharacter({ ...base, id: allocCharId() }, 0)
      // 身份锚必须跟着重抽一起清掉（2026-11-09）。
      //
      // 为什么：{...seed} 会把旧卡的 identityEn/formDeltaEn 原样带回来，
      // 而 appearance/lookEn 已经被这次重抽换成新的 —— 两套描述对不上。
      // 更糟的是 characterAnchor 一旦看到 identityEn 就只拼「锚 + 增量」、
      // 完全不看 lookEn，于是**新抽出来的描述出图时根本不会生效**，
      // 用户会以为重抽没用。清掉之后由下面收尾的自动拆分按新描述重新拆一份。
      // keepFace 要留着：那是用户对这个形态「要不要同一张脸」的决定，跟描述无关。
      rec.identity = ''
      rec.identityEn = ''
      rec.formDelta = ''
      rec.formDeltaEn = ''
      rec.identityFrom = ''
      // 两张卡复用了同一张旧卡（同名旧卡被多个形态命中）→ seed.id 会撞，
      // 这里重新分配一个全新 id。allocCharId 跳过 usedIds 里所有旧 id，新号不会
      // 跟任何旧卡/已分配号重复。
      if (emittedIds.has(rec.id)) rec.id = allocCharId()
      emittedIds.add(rec.id)
      made.push(rec)
    }
  }
  p.characters = made
  p.stage = 'characters'
  await writeProject(normalizeProject(p))

  // 跑完了：断点和批级缓存一起清掉，下次不会误提示「上次没跑完」。
  // 注意这一步必须在 writeProject 之后 —— 写盘失败时断点要留着，用户还能重来。
  try { clearTaskState(projectId, TASK_KIND) } catch {}
  try { clearTaskState(projectId, CLUSTER_KIND) } catch {}

  const tail = dropped ? `，筛掉 ${dropped} 个路人/群体` : ''
  onProgress?.({ phase: 'extract', message: `读完了：从 ${batches.length} 段正文里抽出 ${made.length} 个角色${tail}` })

  // ---- 顺手把多形态角色的「同一张脸」拆出来（2026-11-09）
  //
  // 为什么自动做而不是让用户再点一次：建卡时每个形态各写一整串混在一起的 lookEn，
  // 脸和造型没分开 —— 不拆的话这次抽出来的卡出图时脸照样各长各的。
  // 但用户点完「读正文拆角色」就以为完事了，不会知道还有这一步，也找不到那个按钮。
  //
  // 为什么放在**全部建卡落盘之后**：拆出来的身份锚要按「组内默认形态」定，
  // 那时候整组的卡才都在。写在建卡前拆等于拿不到默认形态那张。
  //
  // 额度：这里只拆**本次真正新建/更新过的多形态角色**（pending 名单），
  // 不是整个项目 —— 用户刚为抽角色花过钱，不该再为无关角色的迁移默默买单。
  let identitySplit = null
  try {
    const pending = pendingFormIdentityStats(made)
    if (pending.roles) {
      onProgress?.({
        phase: 'extract',
        message: `有 ${pending.roles} 个角色是多形态（${pending.cards} 张卡），正在拆「同一张脸」…`,
      })
      const r = await migrateFormIdentities(projectId, {
        onlyIds: pending.groups.flatMap((g) => g.ids),
        signal,
        onProgress,
      })
      identitySplit = { roles: pending.roles, cards: pending.cards, done: r.done, failed: r.failed, skipped: r.skipped }
      onProgress?.({
        phase: 'extract',
        message: `「同一张脸」拆好了：${r.done} 张成功${r.failed ? `，${r.failed} 张失败` : ''}`,
      })
    }
  } catch (e) {
    // 拆分失败不能把「抽角色」这个主任务一起判失败 ——
    // 卡已经建好并落盘了，用户能照常出图（只是脸还没锁）。
    // 额度错误要往上抛：那是需要用户切通道处理的，吞掉会让人以为跑完了。
    if (e?.code === QUOTA_CODE) throw e
    identitySplit = { error: String(e.message).slice(0, 120) }
    onProgress?.({ phase: 'extract', message: `「同一张脸」没拆成：${String(e.message).slice(0, 60)}（角色卡已建好，可稍后手动拆）` })
  }

  // ---- 顺手给新卡补「展示图提示词」（2026-11-10 用户要「拆角色时自动生成」）
  //
  // 只补这次建出来、还没有 showcaseEn 的卡，绝不覆盖用户已有的手改内容。
  // 放在建卡 + 拆身份锚之后：展示图提示词要读 faceEn / frameEn / formDeltaEn，
  // 那时候这几段才齐。失败（含没额度）不把「抽角色」主任务判失败 —— 卡已落盘，
  // 用户随时可以在角色页手动补。
  try {
    const needIds = made.filter((c) => !String(c.showcaseEn || '').trim()).map((c) => c.id)
    if (needIds.length) {
      onProgress?.({
        phase: 'extract',
        message: `顺手给 ${needIds.length} 张新卡写展示图提示词…`,
      })
      const sr = await generateShowcasePrompts(projectId, needIds, {
        signal, onProgress, llm: llmOverride,
      })
      onProgress?.({
        phase: 'extract',
        message: `展示图提示词写好 ${sr.ok.length} 张${sr.failed.length ? `，${sr.failed.length} 张没成（角色卡已建好，可在角色页手动补）` : ''}`,
      })
    }
  } catch (e) {
    if (e?.code === QUOTA_CODE) throw e
    onProgress?.({
      phase: 'extract',
      message: `展示图提示词没写成：${String(e.message).slice(0, 60)}（角色卡已建好，可稍后在角色页手动生成）`,
    })
  }

  // 外形现在存 lookEn / appearance（look 已不再用），进度提示里的「有外形描写」按新字段判
  return made.map((c) => ({ id: c.id, name: c.name, role: c.role, hasLook: Boolean(c.lookEn || c.appearance), identitySplit }))
}

/**
 * 这个 role 要不要建卡。
 *
 * 默认只留 主角/配角/反派 —— 路人（司机、老警察、只出现一次的路人甲）
 * 建了卡也用不上，反而让角色页没法看。
 * 判「路人」靠关键词而不是精确匹配：模型给的 role 经常是
 * 「配角（街口小卖部老板）」这种带说明的，精确比对会漏。
 */
export function keepRole(role, allow) {
  const r = String(role || '').trim()
  // 模型没给 role 时不删 —— 不知道它是什么，删掉可能误伤重要配角
  if (!r) return true
  if (Array.isArray(allow) && allow.length) {
    return allow.some((k) => r.includes(k))
  }
  // 没指定时：明确写了「路人」的才丢，其余都留（宁可多留，别把配角误删）
  return !r.includes('路人')
}

/**
 * 群体名 / 泛称名：这些「名字」指的不是一个具体的人，而是一类人或一群人。
 *
 * 实测（006 版数据）两类坏卡：
 *  - 「村民」被建成一张卡，lookEn 写成 `mixed-age male and female villagers`
 *    —— 出图会画成一群人，没法当角色用；
 *  - 「警察同志」被按男女拆成两张卡，其实是两个不同的人共用一个称呼。
 * 这两类都不是「拆得细」，是「根本不是一个人」，建卡前就该筛掉。
 *
 * 只做精确匹配，不做「包含」匹配：「凌总」「沈爷爷」「张警官」这类带姓氏的
 * 是具体的人，绝不能误伤。
 */
const CROWD_NAME_WORDS = new Set([
  '村民', '众人', '所有人', '大家', '宾客', '来宾', '围观群众', '群众', '围观的人',
  '记者', '路人', '路人甲', '路人乙', '行人', '看客', '观众', '乘客',
  '保安', '门卫', '店员', '伙计', '服务员', '侍者', '小二', '掌柜',
  '医生', '大夫', '护士', '司机', '工友', '士兵', '家丁', '丫鬟', '仆人',
  '警察', '警察同志', '警官', '同志', '黑衣人', '黑衣男子', '人群', '队伍',
])

/** 名字是不是「一群人 / 一类人」而不是一个具体的人。 */
export function isCrowdName(name) {
  const n = String(name || '').trim().replace(/[（(].*?[)）]/g, '').trim()
  if (!n) return false
  if (CROWD_NAME_WORDS.has(n)) return true
  // 「记者们」「宾客们」「村民们」——复数后缀
  if (n.endsWith('们') && CROWD_NAME_WORDS.has(n.slice(0, -1))) return true
  // 「一群村民」「几个路人」
  const m = n.match(/^(?:一群|几个|一众|若干|众)(.+)$/)
  if (m && CROWD_NAME_WORDS.has(m[1])) return true
  return false
}

/** 英文 tag 里的性别信号（Danbooru 风格，性别通常在最前面）。 */
const MALE_TAG_RE = /\b(?:1boy|1male|male|man|men|boy|gentleman|husband|father|son|brother|guy)\b/i
const FEMALE_TAG_RE = /\b(?:1girl|1female|female|woman|women|girl|lady|wife|mother|daughter|sister)\b/i
/** 真有性别变化时，这些语境词必须出现（术前术后 / 男装女装 / 变性 / 束胸…）。 */
const GENDER_SHIFT_RE = /术前|术后|男装|女装|变性|易性|跨性别|束胸|喉结|男身|女身|换身|变身|魂穿|投胎|重生为/

/** 中文外貌描写里的性别信号。 */
const MALE_CN_RE = /男子|男性|男人|少年|男孩|小伙|青年男|中年男|老年男|老头|大爷|大叔|哥哥|弟弟|父亲|丈夫|儿子|兄弟|男身/
const FEMALE_CN_RE = /女子|女性|女人|少女|女孩|姑娘|妇女|阿姨|大妈|奶奶|老太太|姐姐|妹妹|母亲|妻子|女儿|姐妹|女身/

/**
 * 单张卡表达出来的性别（'M' / 'F' / ''=说不清）。
 *
 * 关键：英文 tag 和中文描写必须一致才算数。实测 006 的「庄允」默认卡，
 * lookEn 写 `young adult man`、appearance 却写「二十岁出头的年轻女性」——
 * 这是模型自己写矛盾，不是两个不同的人。这种卡不参与性别判断，
 * 否则真人角色会被整组误杀。
 */
function cardGender(lookEn, appearance) {
  const en = String(lookEn || '')
  const cn = String(appearance || '')
  const mTag = MALE_TAG_RE.test(en)
  const fTag = FEMALE_TAG_RE.test(en)
  const mCn = MALE_CN_RE.test(cn)
  const fCn = FEMALE_CN_RE.test(cn)
  // 英文说男、中文说女（或反过来）→ 这张卡自己就矛盾，不拿来当证据
  if ((mTag && !fTag && fCn && !mCn) || (fTag && !mTag && mCn && !fCn)) return ''
  // 一张卡里男女都写（`male and female villagers`）→ 群体描写，不参与判断
  if (mTag && fTag) return ''
  if (mTag || mCn) return 'M'
  if (fTag || fCn) return 'F'
  return ''
}

/**
 * 同一个名字下出现互斥性别 —— 说明这不是一个人，是两个不同的人共用一个泛称。
 *
 * 判据要保守，别把真角色误杀：
 *  - 只看英中一致的卡（见 cardGender），模型自相矛盾的卡不算证据；
 *  - 任何一条带性别变化语境（术前 / 术后 / 男装 / 变性…）就一律不算矛盾 ——
 *    那是真·形态差异（沈月这类角色靠这条保住）。
 */
export function hasGenderConflict(observations) {
  const arr = Array.isArray(observations) ? observations : []
  if (arr.length < 2) return false
  for (const o of arr) {
    if (GENDER_SHIFT_RE.test(`${o?.lookEn || ''} ${o?.appearance || ''}`)) return false
  }
  const gs = arr.map((o) => cardGender(o?.lookEn, o?.appearance)).filter(Boolean)
  return gs.includes('M') && gs.includes('F')
}

/** 这个角色要不要在建卡前丢掉，返回原因（空串 = 保留）。 */
export function nonPersonReason(name, role, observations) {
  // 主角 / 反派一定留 —— 名字再像泛称也可能是作者的写法
  if (keepRole(role, ['主角', '反派'])) return ''
  if (isCrowdName(name)) return '群体名/泛称名，不是一个人'
  if (hasGenderConflict(observations)) return '同名下性别互斥，是两个不同的人共用称呼'
  return ''
}

/** 把一段正文里抽到的角色转成累积记录（新角色）。
 *  这里只存身份信息；外形逐段存进观察池，第二遍聚类后再回填，不再拼成一条。 */
function newCharacterRecord(c, aliases, batchIndex) {
  return {
    name: String(c.name || '').trim(),
    role: String(c.role || '').trim(),
    look: cleanField(c.look),
    lookEn: cleanField(c.lookEn),
    appearance: cleanField(c.appearance),
    outfit: cleanField(c.outfit),
    props: cleanField(c.props),
    aliases,
    firstSeenIn: Number(c.firstSeenIn) || batchIndex,
  }
}

/** 一版外形描写的「信息量」打分：英文 tag 按逗号/空格切词数，中文按字符数。 */
function richness(s) {
  const t = String(s || '').trim()
  if (!t) return 0
  return t.includes(',') ? t.split(/[,\s]+/).filter(Boolean).length : t.length
}

/** 逐段读时只合并身份信息（role / aliases）。外形不再拼进 known —— 全部交给观察池，
 *  第二遍按容貌聚类时再决定融还是拆（拼接只会把几十段重复外形堆成没法用的超长串）。 */
function mergeCharacterIdentity(hit, c, aliases) {
  const role = cleanField(c.role)
  if (role && (!hit.role || role.length > String(hit.role).length)) hit.role = role
  for (const a of aliases) if (!hit.aliases.includes(a)) hit.aliases.push(a)
}

/** 清掉「原文未细写」这种占位，返回真正可用的字符串（没有就空串）。 */
function cleanField(v) {
  const s = String(v ?? '').trim()
  if (!s) return ''
  if (/原文未细写|原文未提及|原文没有写/.test(s)) return ''
  return s
}

/** 把聚类模型输出的 forms 标准化成 { form, appearance, lookEn, obs } 记录。
 *  - 「默认」组统一成 form:''（当主卡）；其余保留形态名。
 *  - obs 序号做范围校正，越界/重复的丢掉（防模型乱写序号）。 */
/**
 * 描述字数的合格下限（2026-11-09）。
 *
 * 为什么要有硬校验：提示词里已经写了「150-220 字、少于 150 算不合格」，
 * 但模型经常无视 —— 实测 164 张卡里 124 张不到 100 字（中位 79），
 * 用户单独重生成的标准样本是 173 字。光写提示词压不住，必须落盘前验一遍。
 *
 * 为什么要重试而不是直接接受：一张卡的长相描述是它以后所有出图的唯一依据，
 * 写薄了这张卡就废了（出图只能靠瞎猜）。多花一次调用换一张能用的卡，值。
 * 但只重试一次 —— 连续两次都写不够，说明是通道/模型能力问题，继续重试只是烧钱。
 */
function normalizeClusterForms(v, obsCount) {
  if (!Array.isArray(v)) return null
  const out = []
  for (const f of v) {
    const form = String(f?.form || '').trim() === '默认' ? '' : String(f?.form || '').trim()
    const appearance = cleanField(f?.appearance)
    const lookEn = cleanField(f?.lookEn)
    const obs = []
    // 去重只在「本组」内做：新 prompt 每组只标 1-3 条代表性观察，允许跨组复用同一序号
    const seen = new Set()
    if (Array.isArray(f?.obs)) {
      for (const raw of f.obs) {
        const n = Number(raw)
        if (!Number.isInteger(n) || n < 1 || n > obsCount || seen.has(n)) continue
        seen.add(n)
        obs.push(n)
      }
    }
    if (!appearance && !lookEn) continue
    // obs 一条没给也要能用：拿全书里信息量最大的那条观察当底稿，别让模型漏写序号就毁掉整组
    if (!obs.length && obsCount > 0) {
      obs.push(Math.min(1, obsCount))
    }
    out.push({ form, appearance, lookEn, obs })
  }
  return out.length ? out : null
}

function normalizeRelations(v) {
  if (!Array.isArray(v)) return []
  return v
    .map((r) => ({
      target: String(r?.target || '').trim(),
      relation: String(r?.relation || '').trim(),
      evidence: String(r?.evidence || '').trim(),
    }))
    .filter((r) => r.target && r.relation)
}

function normalizeStringArray(v) {
  if (!Array.isArray(v)) return []
  return v.map((s) => String(s ?? '').trim()).filter(Boolean)
}

function dedupeStrings(arr) {
  const seen = new Set()
  const out = []
  for (const s of arr) {
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
  }
  return out
}

/**
 * 别名交叉污染清洗：若某角色的别名列表里出现了「另一个角色的主名」，
 * 说明该别名其实是别人的（某批模型误写），把它从别名里摘掉，别让
 * mergeCharacterDetail 继续往错卡里并信息。
 */
function stripCrossAliases(known) {
  const allNames = new Set(known.map((k) => String(k.name || '').trim()).filter(Boolean))
  for (const k of known) {
    const keep = []
    for (const a of k.aliases ?? []) {
      const s = String(a || '').trim()
      // 别人主名 == 这个别名 → 归属对方，不归自己
      if (s && allNames.has(s) && s !== String(k.name || '').trim()) continue
      if (s) keep.push(s)
    }
    k.aliases = dedupeStrings(keep)
  }
}

/** 判断两条角色记录是不是同一个人（主名精确匹配，或别名有交集）。 */
function samePerson(known, name, aliases) {
  const norm = (s) => String(s || '').trim()
  const n = norm(name)
  // 主名精确匹配：最强判据
  if (norm(known.name) === n) return true
  const a1 = [norm(known.name), ...(known.aliases ?? []).map(norm)]
  // 别名交集只拿「新角色的别名」，不把新角色主名 n 放进来：
  // 否则某批模型把「孙辉」误写进张杨的别名后，孙辉主名一来就会撞进张杨，
  // mergeCharacterDetail 把孙辉整个并进张杨，人被并没。
  const a2 = (aliases ?? []).map(norm)
  return a2.some((x) => x && a1.includes(x))
}

/** 按字数硬切（没有章节时的兜底，尽量切在换行处）。 */
function splitByChars(text, size) {
  const out = []
  let i = 0
  while (i < text.length) {
    let end = Math.min(text.length, i + size)
    const nl = text.lastIndexOf('\n', end)
    if (nl > i + size * 0.6) end = nl
    out.push(text.slice(i, end))
    i = end
  }
  return out
}

/** 音色方案一批最多几个角色。
 *  一次把上百个角色塞进去，让它写上百条 voiceBrief+reason，输出 JSON 会在十几万
 *  字符处被截断（实测 position 13929 就断），整批直接报废 —— 所以按批跑。 */
/** 六项 traits 的固定顺序 —— 拼成一段话时按这个顺序读起来最顺。 */
const TRAIT_KEYS = [
  ['age', '性别年龄'],
  ['timbre', '音色质地'],
  ['pitch', '音高'],
  ['pace', '语速'],
  ['breath', '气息口音'],
  ['habit', '说话习惯'],
]

/** MOSS 那句「音色描述」从哪来。
 *
 *  顺序是刻意的：卡上「音色描述」(voiceProfile.voiceBrief) 排第一 —— 那是用户在
 *  角色卡上能看见、能手改的字段。它要是不生效，就会出现「改了描述、音色没变」，
 *  因为 mossInstruct 是上次生成时记下的原文，一直压在上面。
 *  mossInstruct 只在 voiceBrief 为空时兜底（老卡/只填过 MOSS 描述的卡）。
 */
export function mossInstructOf(card, prov) {
  return String(
    card?.voiceProfile?.voiceBrief ||
    card?.mossInstruct ||
    prov?.instruct ||
    '',
  ).trim()
}

/** 把模型给的六项 traits 拼成一段自然中文。
 *  为什么不直接在 prompt 里要「一段话」：实测让模型写 45-75 字的自由描述，
 *  它压字数就漏项、保维度就超字（36 条里两全只有 17%）。拆成六个必填字段，
 *  「一项都不许漏」才是结构保证，而不是靠祈祷它听话。 */
export function composeVoiceBrief(hit) {
  const t = hit?.traits
  if (t && typeof t === "object") {
    const parts = TRAIT_KEYS.map(([k]) => String(t[k] ?? '').trim()).filter(Boolean)
    if (parts.length >= 4) return parts.join('，')
  }
  // 兼容：模型没按新结构给、但写了整段 voiceBrief（老格式/别的通道），照收。
  return String(hit?.voiceBrief || '').trim()
}

/** 六项里哪几项是空的 —— 只用来判断这条要不要重试，不拦落盘。 */
export function missingTraits(hit) {
  const t = hit?.traits
  if (!t || typeof t !== "object") return TRAIT_KEYS.map(([k]) => k)
  return TRAIT_KEYS.filter(([k]) => !String(t[k] ?? '').trim()).map(([k]) => k)
}

const VOICE_BATCH = 6
/** 音色任务的批级缓存目录名。 */
const VOICE_KIND = 'voice-profiles'

/**
 * 给角色定音色（按批拆 + 逐批兜底）。
 *
 * 做法：
 *   1. 每批 6 个角色，逐批问模型，只校验这一批的形状；
 *   2. 一批没成（被截断 / 写坏）就拆成单个角色重问，单角色输出很短、几乎不会再断；
 *   3. 每批做完立刻写盘，中途出错，前面已经定好的不跟着丢；
 *   4. 按「内容指纹」缓存，重复点不会重复花钱；坏结果不进缓存；
 *   5. 额度用完照旧往上抛（前端会暂停并提示换模型），不静默吞掉。
 */
export async function generateVoiceProfiles(projectId, { providerId, characterIds = [], signal, onProgress } = {}) {
  const p = await readProject(projectId)
  const chars = p.characters ?? []
  if (!chars.length) throw new Error('还没有角色，先生成大纲')

  // 传了 characterIds 就只给这几个角色重定音色（卡片上勾选的那几个），
  // 空数组 = 全部角色。没选中的保持原样，别把没碰的角色也重写一遍。
  const wanted = Array.isArray(characterIds) && characterIds.length ? characterIds : chars.map((c) => c.id)
  const targets = chars.filter((c) => wanted.includes(c.id))
  if (!targets.length) throw new Error('选中的角色都不在这个项目里')

  const cfg = loadConfig()
  const pid = providerId || cfg.tts.active

  // 音色清单只在「固定音色表」的通道里才有意义。
  // 克隆类通道（indextts2 / cosyvoice2 / gpt-sovits）音色 id 就是角色名（refs/<名字>.wav），
  // 描述驱动通道（豆包）靠 voiceBrief 那段文字定音色 —— 这两类把清单塞给模型，
  // 只会让描述被清单里的名字带偏（实测：局限太大，写出来全是「温柔女声」这种）。
  // 所以它们不传清单，voiceBrief 自由写。
  const provKind = String(cfg.tts.providers?.[pid]?.kind || '')
  const freeForm = provKind === 'local-tts' || provKind === 'gpt-sovits' || provKind === 'doubao-speech'
  const voices = freeForm ? [] : tts.listVoices(pid)

  const batches = []
  for (let i = 0; i < targets.length; i += VOICE_BATCH) batches.push(targets.slice(i, i + VOICE_BATCH))

  const done = []
  const failed = []

  // 按「名字+形态」对上 —— 沈月有 6 张形态卡，只按名字对会让 6 张卡拿到同一条音色，
  // 「少年期是男声、成年期是女声」就全废了。模型没给 form 时退回按名字对（老行为）。
  const vkey = (n, f) => `${String(n || '').trim()}|${String(f || '').trim()}`

  const applyOne = (ch, hit) => {
    ch.voiceProfile = {
      voiceBrief: composeVoiceBrief(hit),
      matchedVoice: cleanVoiceId(hit.matchedVoice, voices),
      reason: String(hit.reason || '').trim(),
      params: {
        rate: typeof hit.params?.rate === 'string' ? hit.params.rate : (hit.params?.rate != null ? `${hit.params.rate}%` : ''),
      },
      generatedAt: new Date().toISOString(),
      providerId: pid,
      // matchedVoice 取自哪个音色池 —— 换通道后要核对这个 id 在不在新通道里
      // 空字符串 = 这个通道不靠音色 id（克隆/描述驱动），换通道不用核对
      voicePool: voices.length ? pid : '',
    }
    done.push(ch)
  }

  /** 把一批模型的返回吸收进角色卡；返回这组里没拿到音色的角色。形状不对直接抛。 */
  const absorb = (group, raw) => {
    const list = Array.isArray(raw) ? raw : raw?.voices
    if (!Array.isArray(list) || !list.length) throw new Error('模型没有返回音色方案')
    const byKey = new Map()
    const byName = new Map()
    for (const v of list) {
      const n = String(v?.name || '').trim()
      if (!n) continue
      const k = vkey(n, v?.form)
      if (!byKey.has(k)) byKey.set(k, v)
      if (!byName.has(n)) byName.set(n, v)
    }
    const missing = []
    group.forEach((ch, i) => {
      const hit = byKey.get(vkey(ch.name, ch.form)) || byName.get(ch.name) || list[i]
      // traits 缺项太多 = 这条没写全，当没成处理、走单角色重试；
      // 但如果模型压根没给 traits（旧格式/别的通道），只要有 voiceBrief 就照收，别死循环重试。
      const hasTraits = hit?.traits && typeof hit.traits === "object"
      const ok = hit && (hasTraits ? missingTraits(hit).length < 3 : Boolean(String(hit.voiceBrief || '').trim()))
      if (ok) applyOne(ch, hit)
      else missing.push(ch)
    })
    return missing
  }

  /** 跑一批（按内容指纹缓存）：返回这组里没拿到的角色。额度用完照旧往上抛。 */
  const runBatch = async (group) => {
    const spec = promptVoiceProfile({ characters: group, styleId: p.style, availableVoices: voices })
    const ck = cacheKey(JSON.stringify({
      kind: VOICE_KIND,
      // 版本号：traits 结构上线后，旧的「一段话」缓存必须作废，
      // 否则读回旧格式会一直拿不到 traits（m04855 那条「改默认值必须配 migrate」的同款坑）。
      briefV: 2,
      pid: pid || '',
      styleId: p.style || '',
      voices,
      group: group.map((c) => ({ id: c.id, name: c.name, form: c.form || '' })),
    }))
    const cached = readCache(projectId, VOICE_KIND, ck)
    if (cached !== undefined) {
      try { return absorb(group, cached) } catch (e) { /* 缓存坏了就当没命中，重新问 */ }
    }
    const raw = await callJson(spec, { signal, temperature: 0.7 })
    // 只有形状对才进缓存 —— 截断的 JSON 不该变成「下次也不花钱再来一遍」。
    const list = Array.isArray(raw) ? raw : raw?.voices
    if (!Array.isArray(list) || !list.length) throw new Error('模型没有返回音色方案')
    writeCache(projectId, VOICE_KIND, ck, raw)
    return absorb(group, raw)
  }

  let bi = 0
  for (const group of batches) {
    // 软取消：这一批定完就停。
    if (softCancel) break
    onProgress?.({
      phase: 'voice',
      index: bi,
      total: batches.length,
      message: `正在定第 ${bi + 1}/${batches.length} 批音色（${group.length} 个角色）…`,
    })

    let missing = []
    try {
      missing = await runBatch(group)
    } catch (e) {
      if (isQuotaError(e)) throw quotaError(e?.message || e)
      // 整批被截断 / 写坏：不整批报废，改按单个角色重来
      missing = group.slice()
    }

    if (missing.length) {
      onProgress?.({
        phase: 'voice',
        index: bi,
        total: batches.length,
        message: `第 ${bi + 1}/${batches.length} 批没成，改按单个角色重试（${missing.length} 个）…`,
      })
      for (const ch of missing) {
        if (softCancel) break
        const nm = `${ch.name}${ch.form ? `·${ch.form}` : ''}`
        try {
          onProgress?.({
            phase: 'voice',
            index: bi,
            total: batches.length,
            message: `单独重试「${nm}」…`,
          })
          const still = await runBatch([ch])
          if (still.length) failed.push({ name: ch.name, form: ch.form || '', error: '模型没给出这个角色的音色' })
        } catch (e) {
          if (isQuotaError(e)) throw quotaError(e?.message || e)
          failed.push({ name: ch.name, form: ch.form || '', error: String(e?.message || e).slice(0, 120) })
        }
        await new Promise((r) => setTimeout(r, 600))
      }
    }

    // 逐批写盘：中途断了，「前面已经定好的」不会跟着丢。
    p.stage = 'voice'
    await writeProject(normalizeProject(p))
    onProgress?.({
      phase: 'voice',
      index: bi,
      total: batches.length,
      message: `第 ${bi + 1}/${batches.length} 批写好了（已定 ${done.length}/${targets.length}）`,
    })
    bi += 1
  }

  if (failed.length) {
    onProgress?.({
      phase: 'voice',
      index: Math.max(0, batches.length - 1),
      total: batches.length,
      message: `有 ${failed.length} 个角色没定成：${failed.slice(0, 4).map((f) => f.name).join('、')}${failed.length > 4 ? ' 等' : ''}`,
    })
  }

  return {
    done: done.map((c) => ({ name: c.name, form: c.form || '', profile: c.voiceProfile })),
    failed,
    total: targets.length,
  }
}

/**
 * 模型经常把「id（说明）」整行抄回来，这里只留 id 本体。
 * 认不出来就退回当前通道第一个可用音色。
 */
function cleanVoiceId(raw, voices) {
  const txt = String(raw || '').trim()
  if (!txt) return ''
  const ids = (voices || []).map((v) => v.id)
  // 1) 完整 id 出现在字符串里
  const exact = ids.find((id) => txt === id)
  if (exact) return exact
  const contains = ids.find((id) => txt.includes(id))
  if (contains) return contains
  // 2) 按「｜」「（」「:」切掉尾巴再对一次
  const head = txt.split(/[｜|（(：:,，]/)[0].trim()
  const byHead = ids.find((id) => id === head)
  if (byHead) return byHead
  // 3) 清单只是提示，不是白名单 —— 服务商的音色比我们配置里写得多，
  //    模型给了一个不认识的 id 也原样留着（真错了让服务商报错，比悄悄换声音好排查）。
  //    注意 id 本身可能带冒号（硅基流动是 FunAudioLLM/CosyVoice2-0.5B:anna），
  //    所以这里不能用上面切出来的 head，改成「取第一个空白前的整段」再清掉尾标点。
  const token = txt.split(/\s+/)[0].replace(/[，,。；;：:、]+$/, '')
  if (!token || token.length > 64) return ''
  // 只放行长成 id 的样子（字母数字和 . - _ : / @ +）；中文句子一律丢掉，
  // 豆包那种中文音色名本来就在清单里，走上面的精确匹配。
  if (!/^[\w.\-:/@+]+$/.test(token)) return ''
  return token
}

/** 手工改某个角色的音色设定（保留 AI 那份，只是覆盖）。form 传了就是改那个形态的卡。 */
export async function patchVoiceProfile(projectId, name, patch = {}, form = '') {
  const p = await readProject(projectId)
  const ch = findCharacter(p.characters || [], name, form)
  if (!ch) throw new Error(`没有这个角色：${name}`)
  ch.voiceProfile = {
    voiceBrief: String(patch.voiceBrief ?? ch.voiceProfile?.voiceBrief ?? '').trim(),
    matchedVoice: String(patch.matchedVoice ?? ch.voiceProfile?.matchedVoice ?? '').trim(),
    reason: String(patch.reason ?? ch.voiceProfile?.reason ?? '').trim(),
    params: { rate: String(patch.rate ?? ch.voiceProfile?.params?.rate ?? '') },
    manual: true,
    generatedAt: ch.voiceProfile?.generatedAt || new Date().toISOString(),
    providerId: ch.voiceProfile?.providerId || '',
  }
  await writeProject(normalizeProject(p))
  return ch.voiceProfile
}

/** 「角色名|形态」→ voiceProfile。形态为空就是默认卡。 */
function voiceProfilesOf(p) {
  const out = {}
  for (const c of p.characters ?? []) {
    if (!c.voiceProfile) continue
    const k = voiceKey(c.name, c.form)
    if (!out[k]) out[k] = c.voiceProfile
  }
  return out
}

function voiceKey(name, form) {
  return `${String(name || '').trim()}|${String(form || '').trim()}`
}

/**
 * 这一镜要用哪些音色：按 shot.forms 里选的形态取对应那张卡的 voiceProfile。
 * 选中的形态卡被删了就退回同名的默认卡 —— 别让人一句话都出不来。
 */
function profilesForShot(p, shot, lines) {
  const all = voiceProfilesOf(p)
  const out = {}
  for (const l of lines) {
    const who = String(l.who || '').trim()
    if (!who || out[who]) continue
    const form = String(shot.forms?.[who] || '').trim()
    const prof = all[voiceKey(who, form)] || all[voiceKey(who, '')]
    if (prof) out[who] = prof
  }
  return out
}

/** 全身图（初始图）的构图要求：一人、正面、纯底、零文字。 */
/** 全身图（初始图）的生成规格：纯文字生成，是角色的「诞生」基准。 */
/**
 * 从角色卡里认出性别 tag。
 *
 * 为什么要它：立绘的构图串以前写死 `1girl or 1boy` —— 模型把 `or` 当成一个 tag，
 * 经常画出双人、或者性别跟设定对不上。性别是「一辈子不变」的东西，应该从身份锚里读。
 *
 * 判定顺序很重要：female 里含 male，先判女再判男。
 * 判不出来就返回空串 —— 宁可不写，也不要写一个错的性别。
 */
function genderTagOf(ch) {
  const hay = [ch?.identityEn, ch?.lookEn, ch?.identity, ch?.appearance, ch?.look]
    .map((v) => String(v || ''))
    .join(' ')
    .toLowerCase()
  if (/1girl|female|\bwoman\b|\bgirl\b|\b女\b/.test(hay)) return '1girl'
  if (/1boy|\bmale\b|\bman\b|\bboy\b|\b男\b/.test(hay)) return '1boy'
  return ''
}

/**
 * 从角色卡里读出年龄，换成出图模型看得懂的 tag。
 *
 * 为什么需要：年龄只写在 look / lookEn / appearance 里，而出图拼的是
 * characterAnchor（identityEn + formDeltaEn），**年龄根本没进 prompt**。
 * 模型看不到年龄，就只能靠五官和体型猜 —— 大圆眼 + 娇小 + 腮红一套下来
 * 全画成小孩（2026-11-10 用户反馈：沈月 18 岁画成了低龄）。
 *
 * 读不出就返回空串，绝不瞎猜一个年龄往上写。
 */
function cnNum(s) {
  const D = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
  const t = String(s || '').replace(/廿/g, '二十')
  if (!t) return 0
  if (D[t]) return D[t]
  const m = t.match(/^([一二两三四五六七八九])?十([一二三四五六七八九])?$/)
  if (m) return (m[1] ? D[m[1]] : 1) * 10 + (m[2] ? D[m[2]] : 0)
  return 0
}

/**
 * 从角色卡的文字里读出年龄，转成一个能喂给出图模型的 tag。
 *
 * 为什么必须读文字而不是只读数字：卡上大量是「年近五十的中年男子」这种写法，
 * 只认 `48岁` / `48-year-old` 就会一条都读不出来 —— 读不出来就整段年龄不进 prompt，
 * 模型只能靠五官猜，四十多岁的沈国安就被画成十七八岁（2026-11-10 用户报的）。
 * 所以这里同时认：阿拉伯数字、中文数字（含着年份前缀 年近/四十多/二十出头）、
 * 以及 middle-aged / teenager / 老年 这类描述词。
 */
/**
 * 从这个角色的描述里推出年龄 tag。
 *
 * @param {object} ch
 * @param {object} [opts]
 * @param {number} [opts.baseAge] 基准年龄（多形态卡传默认形态的年龄）。
 *   为什么需要（2026-11-12 实拍）：老张·中年期 的卡里没有数字年龄，只有
 *   "middle-aged" 这个词，兜底逻辑会把 22 岁的默认形态猜成 45 岁 ——
 *   于是照默认形态生成出来的是一张又老又胖的陌生脸。
 *   形态卡本来就写着"其余外形特征保留"，年龄也该以基准为准，只吃形态自己的增量。
 * @param {number} [opts.delta] 形态相对基准的年龄偏移（老张中年期约 +18）
 */
function ageTagOf(ch, opts = {}) {
  const hay = [ch?.lookEn, ch?.look, ch?.appearance, ch?.identity, ch?.identityEn, ch?.formDelta, ch?.formDeltaEn, ch?.formLabel]
    .map((v) => String(v || ''))
    .join(' ')
  let n = 0
  // ① 48 years old / 48-year-old / 48y
  let m = hay.match(/(\d{1,2})\s*[-_ ]?\s*(?:years?|yrs?)\s*[-_ ]?\s*old/i)
  if (m) n = Number(m[1])
  // ② 48岁 / 48 岁 / 48周岁
  if (!n) { m = hay.match(/(\d{1,2})\s*(?:周岁|足岁|岁)/); if (m) n = Number(m[1]) }
  // ③ age: 48
  if (!n) { m = hay.match(/\bage[:：\s]*(\d{1,2})\b/i); if (m) n = Number(m[1]) }
  // ④ 中文约数：二十七八岁 / 三十五六 / 四十五六（取前一段做年龄）
  if (!n) {
    m = hay.match(/([一二两三四五六七八九]?十[一二三四五六七八九]?)([一二三四五六七八九])\s*(?:来|多)?\s*(?:岁|周岁)/)
    if (m) n = cnNum(m[1])
  }
  // ⑤ 婴幼儿：新生儿 / 襁褓 / 出生三天
  if (!n && /新生儿女婴|新生儿|襁褓|婴儿|出生[一二三四五六七八九十两]{1,3}天|几个月大/.test(hay)) {
    return { tag: 'newborn infant, baby', age: 0 }
  }
  // ⑥ 中文数字：年近五十 / 四十多岁 / 二十出头 / 五十来岁 / 三十上下 / 十几岁
  if (!n) {
    m = hay.match(/年近\s*([一二两三四五六七八九十]{1,3})/)
    if (m) n = cnNum(m[1]) - 2
  }
  if (!n) { m = hay.match(/([一二两三四五六七八九十]{1,3})\s*(?:来|多)?\s*(?:岁|周岁)/); if (m) n = cnNum(m[1]) + (/(来|多)/.test(m[0]) ? 4 : 0) }
  if (!n) { m = hay.match(/([一二两三四五六七八九十]{1,3})\s*(?:出头|上下|左右)/); if (m) n = cnNum(m[1]) + (m[0].includes('出头') ? 2 : 0) }
  if (!n && /年近半百|半百|知天命|知命之年/.test(hay)) n = 48
  // ⑤ 描述词兜底：数字和中文数字都没有时，按词给一个中间年龄
  //
  // 多形态卡传了 baseAge 时，不直接用"45/70/16"这种绝对值 —— 那会把 22 岁的
  // 默认形态强行拉到 45 岁。改成在基准上做偏移：同样是"中年"，
  // 基准 22 岁 → 40 岁（+18）；基准 45 岁 → 52 岁（+7）。
  const base = Number(opts.baseAge) || 0
  if (!n && base > 0) {
    if (/middle[-_ ]?aged|中年/.test(hay)) n = Math.min(60, base + 18)
    else if (/elderly|老年|老人|花甲|古稀/.test(hay)) n = Math.min(85, base + 35)
    else if (/teenager|teen[-_ ]?age|\bteen\b|少年|少女|十几岁/.test(hay)) n = Math.max(13, base - 8)
    else if (/young adult|青年|小伙子|姑娘/.test(hay)) n = base + 4
    else if (/\bchild\b|\bkid\b|孩童|幼童|小孩/.test(hay)) n = Math.max(6, base - 14)
    else n = base + (Number(opts.delta) || 0)
  }
  if (!n) {
    if (/middle[-_ ]?aged|中年/.test(hay)) n = 45
    else if (/elderly|老年|老人|花甲|古稀/.test(hay)) n = 70
    else if (/teenager|teen[-_ ]?age|\bteen\b|少年|少女|十几岁/.test(hay)) n = 16
    else if (/young adult|青年|小伙子|姑娘/.test(hay)) n = 24
    else if (/\bchild\b|\bkid\b|孩童|幼童|小孩/.test(hay)) n = 8
  }
  if (!n || n < 1 || n > 99) return { tag: '', age: 0 }
  // 40 岁以上必须写明白，否则模型会按「二次元默认年轻脸」画
  if (n < 13) return { tag: `${n} years old, child`, age: n }
  if (n < 18) return { tag: `${n} years old, teenager`, age: n }
  if (n < 30) return { tag: `${n} years old, young adult`, age: n }
  if (n < 40) return { tag: `${n} years old, adult`, age: n }
  if (n < 55) return { tag: `${n} years old, middle aged, mature features`, age: n }
  return { tag: `${n} years old, elderly, aged features`, age: n }
}

const VIEW_SPECS = {
  full: {
    label: '全身（初始图）',
    subject: 'solo, full body, standing, front view, looking at viewer, arms at sides, neutral expression',
    shotSize: 'full body',
    base: true,
  },
}

/** 给角色出其中一张视图。写进 ch.views[key]，旧图进 versions。 */
/**
 * 跨形态基准图：非默认形态 + 开着 keepFace 时，拿默认形态的初始图当参考。
 *
 * 为什么需要：每个形态是独立的卡，各自从零文生图 → 必然画成两个人。
 * 有了它，非默认形态的初始图也有一个「这张脸长什么样」的实测依据。
 *
 * 返回绝对路径；不适用时返回 undefined（不参战、不加噪声）。
 * 不适用的情况：① 这本来就是默认形态；② 这张卡关掉了 keepFace（故意换脸）；
 * ③ 同名下没有别的默认形态；④ 默认形态还没出初始图。
 */
async function crossFormBaseImage(p, ch) {
  if (!ch || ch.keepFace === false) return undefined
  const form = String(ch.form || ch.formLabel || '').trim()
  if (!form) return undefined // 默认形态自己就是基准，不用再参考别人
  const base = defaultFormOf(p.characters, ch.name)
  if (!base || base.id === ch.id) return undefined
  const f = characterViewFile(base, 'full')
  if (!f) return undefined
  return path.join(projectPath(p.id), f)
}

/** 参考图候选里「展示图」那一项的特殊 id（不是任何角色卡的 id）。 */
export const SHOWCASE_REF_ID = '#showcase'

export async function generateCharacterImage(
  projectId,
  characterId,
  {
    providerId,
    signal,
    onProgress,
    seed,
    view = 'full',
    useRef = true,
    note = '',
    refCharacterId = '',
    // 2026-11-11：为真时**完全不喂跨形态参考图**，纯靠这张卡自己的描述出图
    // （展开页的「重画」走这条）。批量「生成多形态角色全身图」不传它。
    noFormRef = false,
    // 2026-11-13 用户要求：全身图反过来参考**这张卡自己的展示图**。
    // 理由是他的原话 ——「全身图不好看也没事，展示图不好看就是不好看」，
    // 所以展示图才是身份基准，全身图跟着它的脸走。
    refShowcase = false,
    // 只给对照实验用：覆盖立绘尾部的画法强调（不传就用默认那串）。
    styleExtra = '',
  } = {},
) {
  const p = await readProject(projectId)
  const ch = (p.characters || []).find((c) => c.id === characterId)
  if (!ch) throw new Error(`没有这个角色：${characterId}`)

  const spec = VIEW_SPECS[view] || VIEW_SPECS.full
  const card = ch.views?.[view]
  if (!card) throw new Error(`没有这张视图：${view}`)

  // 用户这次临时加的额外要求（「换件白裙子」「加把雨伞」）。
  // 只影响这一次出图，不写回角色设定 —— 那是改设定的事（「重写角色描述」那条路）。
  const extraNote = String(note || '').trim()

  const cfg = loadConfig()
  // 和分镜图用同一套尺寸策略：本地 SDXL 卡 768（再大会出鬼图），云端按 2 倍档。
  // 原来这里写死 sizeFor()，导致角色立绘永远 768 宽 —— 明明用的是豆包这类
  // 能出 1536×2688 的通道，图却只有一半分辨率（2026-11-05 用户反馈）。
  const imgProv = cfg.image.providers?.[providerId || cfg.image.active]
  const { width, height } = imageSizeFor(p.aspectRatio || cfg.defaults.aspectRatio, imgProv)

  // 立绘要「一人、正面、纯底、零文字」，跟分镜图的构图要求不一样，单独拼 prompt。
  // 角色 ID 与固定外形串逐字复用，保证跨镜头对得上。
  // 多形态卡：年龄以**默认形态**为基准（2026-11-12）。
  // 卡里只写 "middle-aged" 这类相对词时，绝对值兜底会把 22 岁拉到 45 岁，
  // 生成出来就是另一张又老又胖的脸。传基准后改成做偏移，脸才连得上。
  const defForm = isMultiForm(p.characters, ch) ? defaultFormOf(p.characters, ch.name) : null
  const ageInfo = ageTagOf(ch, defForm && defForm.id !== ch.id ? { baseAge: ageTagOf(defForm).age } : {})
  const subject = [
    genderTagOf(ch),
    // 年龄紧跟性别：模型看不到年龄就会按五官猜，一猜就低龄
    ageInfo.tag,
    spec.subject,
    characterAnchor(ch),
    // 用户这次的临时要求（换衣服、加道具…）放在外形串之后，
    // 位置靠后不会被前面的一大串外形描述压过去
    extraNote ? `${extraNote}` : '',
    // 立绘底：只要柔光渐变，不要「背后打光」。加 backlight 会让人物发光（村支书·老年期踩过）
    // 2026-11-29 第四次修：这里原来又写了一遍 styleEmphasis(p.style)，而 composePrompt 的
    // styleTags（portrait 分支 = stripPortraitAtmosphere(positive)）开头已经含同一串。
    // 用户认可的 CH278-full-v27 只有一遍；重复那遍等于给画法词加倍权重，
    // 会把「细线 + 水彩过渡」推向「厚涂」。删掉。
    // 背景词也一起撤到 extra 尾部（v27 的写法），见下面 extra。
  ].filter(Boolean).join(', ')
  // 2026-11-28：立绘也吃同一把画风锁。
  //
  // 起因（用户 m19759）：CH01 的立绘是一张半写实美型立绘、展示图是动漫赛璐璐，
  // 两张摆在一起「还是不像」。之前判断「立绘是纯底角色板、没有场景词，不需要锁」
  // 是错的 —— 立绘同样会被"18岁清瘦少年 + 白衬衫"这类主体描述带到半写实去。
  //
  // 展示图与立绘必须落在同一档画法上，否则无论怎么统一身份锚，摆在一起都是
  // 两个人。锁放 extra（keepTail 保护），和展示图两条分支完全同一串。
  await ensureStyleTranslated(p.style, getStyle(p.style))
  const prompt = composeProjectPrompt(p, {
    styleId: p.style,
    subject,
    characters: '',
    shotSize: spec.shotSize,
    portrait: true,
    // 2026-11-29 第四次修（决定性取证）：
    // 把用户认可的 `CH278-full-v27` 的 prompt 从 project.json 里掏出来逐 tag 对比，
    // 发现它**根本没有 SHOWCASE_STYLE_LOCK**，结尾只有：
    //   `simple background, clean background, soft gradient background, no text`
    // 而当时立绘的 extra 是 `[styleEmphasis(p.style), SHOWCASE_STYLE_LOCK]` —— 于是同一串里
    // 同时写着 `soft painterly shading / watercolor-like soft gradient shading / high detail rendering`
    // 和 `flat cel shading / two-tone shading / flat color fills / simplified forms / minimal texture`
    // **两个方向相反的要求**。模型只能折中成"水彩厚涂改扁"，这就是 CH279-full-v19 比
    // CH278-full-v27 又暗又脏、两张摆一起不像同一档的原因（用户 m21522「画风都不一样」）。
    // 立绘不再挂画风锁，尾串逐字对齐 v27。
    // styleExtra：只给对照实验覆盖用。
    // 实测（m21522 第一轮）：光对齐尾串还不够 —— 只要喂了参考图（refs=1），
    // 豆包就会自己补一个环境（CH279 出来是走廊、CH277 出来是室内墙角）。
    // v27 那张能保持干净底，靠的是"纯文字 + simple background"。
    // 所以既保留 v27 的画法串，又必须把背景话说死。
    // 2026-11-29 第五次修（用户 m22321 把 CH277 和 CH278 v27 两张并排让我看）：
    // 差别不在"扁平还是厚涂"，而在**笔触/纸纹/线宽**三件事：
    //   · CH278 v27（目标）= 极淡的平滑渐变上色、线细到几乎没有、无纸纹；
    //   · CH277（要改的）= 水彩纸纹 + 明显墨线 + 布料手绘笔触。
    // 这几个"手工感"来自 styleTags 里的 watercolor-like / painterly /
    // high detail rendering，以及 outfit 里"水洗牛仔/帆布/做旧"这类材质词。
    // 所以尾部把"平滑数字上色、无可见笔触、极细线"写明，负向再压一遍纸纹与墨线。
    extra: styleExtra || 'flat smooth gradient shading, clean digital finish, no visible brush strokes, ultra thin pale outlines, plain white background, simple clean backdrop, no scenery, no environment, no text',
  })
  // 成年人：明确把「小孩」压掉。未成年角色不加，否则会把小孩画成大人。
  const adultGuard = ageInfo.age >= 18 ? 'child, loli, kid, toddler, chibi, childlike proportions, underage' : ''
  const negative = composeProjectNegative(
    p, p.style,
    [
      'multiple views, character sheet, grid, collage, inset',
      // 再压一遍写实平涂：主体是成年男性时模型会自己滑到写实脸。
      // 2026-11-29：原来这里还写了 `hard cel shading, flat color blocks` —— 与正向的
      // SHOWCASE_STYLE_LOCK（flat cel shading / flat color fills）**直接对冲**。
      // 结果正向要扁平、负向不许扁平，模型只能折中成「水彩厚涂」，正是用户 m20607
      // 说的「画风还是这么厚重」（CH277-full-v19 就是这张）。扁平上色要留，删掉这两条。
      'realistic facial features, photorealistic skin, semi-realistic rendering, thick black outlines',
      // 2026-11-29（m22321）：把"手绘感"整类压掉 —— 纸纹、笔触、墨线、排线、布料肌理。
      // 目标画风是 CH278-full-v27 那种平滑淡彩，任何 texture 词都会把画面拉回水彩厚涂。
      'paper texture, canvas texture, watercolor paper grain, visible brush strokes, brush stroke shading, cross-hatching, sketch lines, ink outline, thick line art, rough lineart, denim texture, fabric texture, fabric wrinkle shading, high detail clothing',
      // 2026-11-29：喂展示图当参考时场景会跟着进来（日式木廊 / 石阶巷子）。
      // 立绘是纯底角色板，背景一律压掉。
      'background scenery, architecture, street, alley, plants, tree, door, window, room, interior, outdoor, floor, shadow on ground',
      adultGuard,
    ].filter(Boolean).join(', '),
    // 反发光 / 逆光 / 过曝必须排在负向**最前面**（2026-11-12）：
    // 全身图负向拼起来有近千字符（~250 token），而 ComfyUI 的 CLIPTextEncode
    // 是 77 token 硬截断 —— 排在 extra 里等于没写，图还是白成一片。
    // 这和展示图那轮是同一个坑（CH257 的 fix 就是靠 priority 才见效）。
    SHOWCASE_GLOW_NEGATIVE,
  )

  // 纯文生图那条路（模型没有 edit 能力时）：拿初始图当参考图，尽量别漂。
  // 初始图（full）自己不参考任何东西 —— 它是角色的「诞生」基准。
  //
  // 例外（2026-11-09 跨形态保脸）：**非默认形态**的初始图不是诞生基准，
  // 它是「同一个人换了个样子」。如果这张形态卡开着 keepFace 而默认形态
  // 已经出了初始图，就把默认形态那张当基准喂进去 —— 否则脸只能靠它
  // 自己那串描述从零画，跟默认形态对不上。
  //
  // 2026-11-10：参考图不再写死成「同名默认形态」，可以由用户指定（多形态
  // 全身图弹窗里逐角色选）。优先级：这次传的 refCharacterId → 卡上记住的
  // refFormId → 同名默认形态（老行为，兜底）。keepFace === false 的卡仍然
  // 不喂参考图 —— 它本来就设定成故意换脸。
  const refImages = []
  let crossBase
  let refCapWarnCross = ''
  // 2026-11-11 用户要求：**展开页的「重画」不参考默认形态**，纯靠这张卡自己的描述画，
  // 和默认形态的卡完全一样的出图方式。批量「生成多形态角色全身图」不受影响 ——
  // 那条路会显式传 refCharacterId / 用卡上记的 refFormId，跨形态保脸照旧。
  if (!noFormRef && !refShowcase) {
    if (ch.keepFace !== false) {
      const wantId = String(refCharacterId || ch.refFormId || '').trim()
      if (wantId) {
        const rc = resolveRefCharacter(p.characters, ch, wantId)
        const f = rc ? characterViewFile(rc, 'full') : ''
        if (f) crossBase = path.join(projectPath(p.id), f)
      }
    }
    if (!crossBase) crossBase = await crossFormBaseImage(p, ch)
  }
  if (crossBase) {
    // 多形态全身图参考默认形态时，同一套处理：紧裁到脸 + 去白底 + 对齐尺寸。
    //
    // 为什么这里也要（2026-11-12 用户要求"多形态照着默认形态生成总是会发光"）：
    // 根因和展示图一样 —— MOSS 编辑模式会把参考图的**白底**一起编码进去，
    // 于是整张图泛白。默认形态那张是白底立绘，直接喂必亮。
    // 裁脸还能顺带解决"换了形态脸就跑"的问题：脸占满画布，身份权重才够。
    const faceRef = await buildFaceRef(
      crossBase,
      path.join(projectPath(p.id), 'characters', `.faceref-${characterId}.png`),
      { width, height },
    ).catch(() => '')
    refImages.push(faceRef || crossBase)
    if (!faceRef) refCapWarnCross = '参考图预处理失败（裁脸/去白底），这次用的整张默认形态图 —— 可能偏亮'
  }
  // 展示图当参考（2026-11-13）：同样是「裁脸 + 去白底 + 对齐尺寸」那一套。
  // 展示图是 768×1344 带场景的成品图，直接喂进去 MOSS 会把整片环境光和背景
  // 一起编码，出来既泛白又锁死构图；裁到脸就只剩「这个人长什么样」。
  let showRefUsed = false
  if (refShowcase) {
    const showFile = characterViewFile(ch, 'showcase')
    const showAbs = showFile ? path.join(projectPath(p.id), showFile) : ''
    const hasShow = showAbs ? await fs.access(showAbs).then(() => true).catch(() => false) : false
    if (hasShow) {
      // 2026-11-29 回滚（用户 m21361 拿 v25 的截图问「这画风对吗」）：
      // 上一版把**整张展示图**当参考送进去，想用它传画风，结果模型把展示图的
      // 暖金光当成服装配色 —— 米白夹克被涂成荧光黄、牛仔裤成了色块拼接。
      // 展示图只能当**身份参考**（裁脸+去白底+对齐尺寸），画风还是靠 prompt 管。
      const faceRef = await buildFaceRef(
        showAbs,
        path.join(projectPath(p.id), 'characters', `.faceref-show-${characterId}.png`),
        { width, height },
      ).catch(() => '')
      refImages.push(faceRef || showAbs)
      showRefUsed = true
      if (!faceRef) refCapWarnCross = '参考图预处理失败（裁脸/去白底），这次用的整张展示图 —— 可能偏亮'
    } else {
      refCapWarnCross = '这张卡还没有展示图，这次只按文字描述画'
    }
  }
  if (useRef && !spec.base && !refShowcase) {
    const base = characterViewFile(ch, 'full')
    if (base) refImages.push(path.join(projectPath(p.id), base))
  }

  // 调试钩子（只给对照实验用）：把这条链路真正要送进模型的 prompt 落盘
  if (process.env.MANJU_DUMP_PROMPT) {
    try {
      await fs.writeFile(process.env.MANJU_DUMP_PROMPT, JSON.stringify({
        characterId, view, subject, prompt, negative, refImages, width, height, styleId: p.style,
      }, null, 2), 'utf8')
    } catch (e) {
      console.warn(`[project-flow] 调试 prompt 落盘失败（MANJU_DUMP_PROMPT=${process.env.MANJU_DUMP_PROMPT}）：${e?.message || e}`)
    }
  }
  // 2026-11-09：三视图 / 转视角整套删除，这里只画全身图（full）。
  // 2026-11-29：喂了展示图不追加「跟参考图同一画法」—— 实测会把展示图的暖金
  // 光当配色用（v25 荧光黄夹克）。身份靠裁脸图，画风靠 prompt。
  const finalPrompt = prompt
  const finalNegative = negative
  const finalRefs = refImages

  // ---- 这条通道到底吃不吃参考图（2026-11-09，2026-12-01 改成按模型判）
  //
  // 跨形态保脸靠参考图传递：非默认形态的 full 会参考默认形态的 full。
  // 通道吃不下图时会退化成「各画各的」——而界面上看不出任何区别。
  // 所以这里把结论算出来，并进出图 meta，角色卡会显示。
  const refCapWarnings = refCapWarnOf(cfg, providerId, finalRefs.length, 1)

  onProgress?.({
    phase: 'character',
    characterId,
    view,
    message: `正在画「${ch.name}」的${spec.label}…`,
  })
  const genRes = await generateImage({
    providerId: providerId || cfg.image.active,
    prompt: finalPrompt,
    negative: finalNegative,
    width,
    height,
    seed: seed ?? undefined,
    signal,
    refImages: finalRefs,
    onProgress: (o) => onProgress?.({ ...o, phase: 'character', characterId, view, message: o?.message || o?.stage || '' }),
  })
  const { buffer, ext } = genRes
  const meta = { ...(genRes.meta || {}) }
  if (refCapWarnings.length) {
    const merged = [...(meta.warnings || [])]
    for (const w of refCapWarnings) if (!merged.includes(w)) merged.push(w)
    meta.warnings = merged
  }
  if (refCapWarnCross) meta.warnings = [...(meta.warnings || []), refCapWarnCross]
  onProgress?.({ phase: 'character', characterId, view, message: '图回来了，正在存盘…' })

  // 角色立绘按角色各一个文件夹：characters/CH03/CH03-full-v1.png
  // 角色资产不按章节分（一个角色跨章，按章分会把它切成好几份）。
  const dir = subDirIn(p.id, 'characters', characterGroupOf(ch))
  // 版本号用「已有最大值 + 1」，不能用「版本数量 + 1」。
  // 后者在删过中间版本时会撞号：比如有 1,2,4（删了 3），数量是 3，新号还是 4，
  // 就会覆盖 v4 的文件、或者让记录和磁盘对不上（实测 8 张图变成坏图就是这么来的）。
  const maxN = (card.versions ?? []).reduce((m, v) => Math.max(m, Number(v.n) || 0), 0)
  const n = maxN + 1
  let file = path.join(dir, `${characterId}-${view}-v${n}.${ext}`)
  // 不覆盖写：万一还是撞了名，宁可叫 v1-2.jpg 也不盖掉别人
  file = await writeNoClobber(file, buffer)

  // 和分镜图一样要裁水印（硅基会在右下角烙「AI 生成」）
  const activeId = providerId || cfg.image.active
  const cropPx = cfg.image.providers[activeId]?.cropBottom ?? 0
  if (cropPx > 0) {
    const cropped = path.join(dir, `${characterId}-${view}-v${n}.png`)
    await cropBottomTo(file, cropped, cropPx)
    if (cropped !== file) await fs.rm(file, { force: true })
    file = cropped
  }

  // 吃了参考图的整身立绘会被 MOSS 编辑模式整体提亮（暗部抬到 150 上下，像皮肤在发光）。
  // 按默认形态那张的暗部水位回拉一次；默认形态自己不吃参考图，不会被改。
  if ((crossBase || showRefUsed) && view === 'full') {
    const tone = await unbleachPortrait(file, { targetPath: crossBase }).catch(() => null)
    if (tone?.applied) {
      meta.toneFixed = true
      meta.toneFrom = tone.ylow
      meta.toneTo = tone.targetLow
    }
  }

  await archiveOldVersions(p, `${characterId}-${view}`, 'character', card)
  pushFileVersion(card, { file: rel(projectPath(p.id), file), prompt, meta, view })
  ch.prompts = ch.prompts || {}
  ch.prompts[view] = prompt
  // 初始图（全身）的文字提示词记到角色上，方便以后复现/微调
  if (view === 'full') ch.imagePrompt = prompt

  // 出第一张立绘时顺手把全片音色定了（只在还没定过的时候跑一次）
  if (!p.characters.some((c) => c.voiceProfile)) {
    try {
      await generateVoiceProfiles(projectId, { signal, onProgress })
      // ★ 只能把 voiceProfile 搬回来，不能整份 Object.assign。
      // generateVoiceProfiles 内部会自己 writeProject，而此刻本函数刚推上去的那张图
      // 还只在内存里（writeProject 在最后），整份覆盖会把新图连带抹掉。
      const fresh = await readProject(projectId)
      for (const c of p.characters) {
        const f = (fresh.characters || []).find((x) => x.id === c.id)
        if (f?.voiceProfile && !c.voiceProfile) c.voiceProfile = f.voiceProfile
      }
    } catch (e) {
      // 定音色失败不挡出图
      onProgress?.({ phase: 'voice', message: `音色方案没定成：${e.message}` })
    }
  }

  // 记住这次用哪张图当参考，下次打开弹窗直接带上。
  if (refCharacterId) ch.refFormId = String(refCharacterId)

  p.stage = 'characters'
  await writeProject(normalizeProject(p))
  return file
}

/**
 * 只写「角色展示图提示词」，不出图（2026-11-10 用户批准）。
 *
 * 批量只做**并发度**：每个角色仍然单独调一次 promptCharacterShowcase，
 * 提示词一个字不改 —— 质量跟一个一个写完全一样。一次把 N 个角色塞进同一个
 * 请求会串味（把 A 的服装写到 B 上），长输出还容易被截断，反而更差。
 * 一批 6 个只是同时发 6 个请求，快 6 倍，不改变每个角色的输出质量。
 *
 * 写盘：一批 6 个收齐后 readProject → 改这 6 张 → writeProject 一次。
 * writeProject 是整包覆盖，绝不能边并发边写（会互相盖掉）。
 *
 * force=false（拆角色自动补）：已有 showcaseEn 的跳过，不覆盖用户手改过的。
 * force=true（手动按键）：全部重写。
 */
export const SHOWCASE_PROMPT_BATCH = 6

export async function generateShowcasePrompts(projectId, characterIds = [], {
  force = false, signal, onProgress, llm = null,
} = {}) {
  const ids = (Array.isArray(characterIds) ? characterIds : []).map(String).filter(Boolean)
  const llmOverride = llm?.providerId ? { providerId: llm.providerId, model: llm.model } : null
  if (!ids.length) return { ok: [], failed: [], skipped: [], quotaExhausted: false }

  const results = []
  let quotaHit = false
  for (let i = 0; i < ids.length; i += SHOWCASE_PROMPT_BATCH) {
    // 软取消：这一批写完就停。
    if (softCancel) break
    if (quotaHit) break
    const batch = ids.slice(i, i + SHOWCASE_PROMPT_BATCH)
    const base = await readProject(projectId)

    // 并发只发生在「问文本 AI」这一段；每个请求仍然只带一个角色。
    const jobs = batch.map(async (cid) => {
      const ch = (base.characters || []).find((c) => String(c.id) === cid)
      if (!ch) return { id: cid, state: 'failed', error: '找不到角色' }
      if (!force && String(ch.showcaseEn || '').trim()) return { id: cid, state: 'skipped', name: ch.name }
      try {
        const spec = promptCharacterShowcase({ character: ch, styleId: base.style, note: '' })
        const j = await callJson(spec, { signal, temperature: 0.85, llm: llmOverride })
        const en = String(j?.showcaseEn || '').trim()
        if (!en) return { id: cid, state: 'failed', name: ch.name, error: '文本 AI 没给出展示画面（showcaseEn 为空）' }
        return { id: cid, state: 'ok', name: ch.name, showcaseEn: en, showcaseZh: String(j?.showcaseZh || '').trim() }
      } catch (e) {
        if (signal?.aborted) throw e
        if (isQuotaError(e)) return { id: cid, state: 'quota', name: ch.name, error: String(e?.message || e).slice(0, 120) }
        return { id: cid, state: 'failed', name: ch.name, error: String(e?.message || e).slice(0, 120) }
      }
    })
    const settled = await Promise.allSettled(jobs)
    const flat = settled.map((g) => g.status === 'fulfilled'
      ? g.value
      : { state: 'failed', error: String(g.reason?.message || g.reason).slice(0, 120) })

    // 一批收齐，一次写盘：writeProject 整包覆盖，不能并发写。
    if (flat.some((r) => r.state === 'ok')) {
      const fresh = await readProject(projectId)
      for (const r of flat) {
        if (r.state !== 'ok') continue
        const c = (fresh.characters || []).find((x) => String(x.id) === r.id)
        if (!c) continue
        c.showcaseEn = r.showcaseEn
        if (r.showcaseZh) c.showcaseZh = r.showcaseZh
      }
      await writeProject(normalizeProject(fresh))
    }

    for (const r of flat) results.push(r)
    if (flat.some((r) => r.state === 'quota')) quotaHit = true
    const doneN = Math.min(i + batch.length, ids.length)
    onProgress?.({
      phase: 'characters',
      index: doneN,
      total: ids.length,
      message: `展示图提示词 ${doneN}/${ids.length}：写好 ${flat.filter((r) => r.state === 'ok').length} 个`
        + (quotaHit ? '（文本额度用完了，停在这里，已写好的都存着）' : ''),
    })
  }
  return {
    ok: results.filter((r) => r.state === 'ok'),
    failed: results.filter((r) => r.state === 'failed' || r.state === 'quota'),
    skipped: results.filter((r) => r.state === 'skipped'),
    quotaExhausted: quotaHit,
  }
}

/**
 * 角色展示图：同一张角色卡，出一张「带场景光影的写真」。2026-11-10 用户批准（方案 A）。
 *
 * 和立绘（full）的分工：
 *   - full     = 证件照：正面站姿 + 柔光渐变底，用来看设定、当分镜参考图；
 *   - showcase = 场景插画：动态姿势 + 环境 + 逆光 + 景深，用来看效果、当封面 / 片头。
 * 立绘那套字段一个都不动，展示图另存 ch.showcaseEn + ch.views.showcase。
 */
/**
 * 两个 tag 串里**逐字相同**的 tag 有多少个。
 *
 * 用来判断「展示画面描述」是不是被写成了外形复述 —— 只有精确比对，
 * 不做模糊匹配：模糊匹配会把 `short hair` 和 `short textured hair` 也算重，
 * 那是正常描述，不该判脏。
 */
function countSameTags(a, b) {
  const norm = (t) => String(t || '')
    .toLowerCase()
    .replace(/[^a-z0-9' ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const setB = new Set(String(b || '').split(',').map(norm).filter(Boolean))
  if (!setB.size) return 0
  const seen = new Set()
  let n = 0
  for (const raw of String(a || '').split(',')) {
    const t = norm(raw)
    if (!t || seen.has(t)) continue
    seen.add(t)
    if (setB.has(t)) n++
  }
  return n
}

/**
 * 展示画面描述是不是「旧版脏数据」——需要重写。
 *
 * 为什么需要这个判据（2026-11-12 实拍 CH257）：
 * `generateCharacterShowcase` 只在 `force || !showcaseEn` 时让文本 AI 重写，
 * 用户点「重新生成」时 showcaseEn 一直复用。早期版本的提示词让 AI 把整段
 * 五官+服装抄进 showcaseEn，于是旧的 showcaseEn 里写着
 * `patchy black buzz cut with receding hairline`，而身份锚里写着
 * `short textured hair, side part` —— **一条 prompt 里两个发型打架**，
 * 模型挑了锚那个，结果展示图的头发和全身图不是一个人。
 *
 * 精确 tag 重叠就是脏数据的指纹（同一份数据实测）：
 *   · CH257 旧 showcaseEn 与锚重叠 **22** 条 → 脏
 *   · 新提示词产出的 showcaseEn 与锚重叠 **0** 条 → 干净
 * 区分度极大，所以阈值取 4 就很稳，不会把正常描述误判成脏。
 */
const SHOWCASE_DIRTY_OVERLAP = 4

function isShowcaseDirty(sceneEn, anchor) {
  return countSameTags(sceneEn, anchor) >= SHOWCASE_DIRTY_OVERLAP
}

export async function generateCharacterShowcase(projectId, characterId, { providerId, signal, onProgress, seed, note = '', force = false, useRef = false, refCharacterId = '' } = {}) {
  const p = await readProject(projectId)
  // 按 id 找，不是按名字 —— findCharacter 是按名字/形态匹配的，传 id 会找不到
  const ch = (p.characters || []).find((c) => c.id === characterId)
  if (!ch) throw new Error(`找不到角色：${characterId}`)

  // 锚（脸 + 骨架 + 发型服装）只出现一次：showcaseEn 里常常已经抄了一份，
  // 直接拼会整段重复两遍，模型就把注意力全压在脸和衣服上（头越画越大）。
  // 提前算出来：判断 showcaseEn 是否需要重写要用它比对。
  const anchor = characterAnchor(ch)
  const showcaseNow = String(ch.showcaseEn || '').trim()
  const dirty = showcaseNow ? isShowcaseDirty(showcaseNow, anchor) : false

  // ① 展示画面描述：卡上没有 / 用户要求重写 / 是旧版脏数据 → 现场让文本 AI 写一份，写回卡里
  if (force || !showcaseNow || dirty) {
    onProgress?.({ phase: 'character', characterId, view: 'showcase', message: `正在给「${ch.name}」写展示画面…` })
    const spec = promptCharacterShowcase({ character: ch, styleId: p.style, note })
    let j = null
    try {
      j = await callJson(spec, { signal, temperature: 0.85 })
    } catch (e) {
      // 文本模型挂了不该把出图也拖死 —— 脏数据留着用（下面统一剔雾），
      // 但完全没有描述时必须停：空描述出图等于随机画一个人。
      if (!showcaseNow) throw e
    }
    const en = String(j?.showcaseEn || '').trim()
    const zh = String(j?.showcaseZh || '').trim()
    if (!en) {
      if (!showcaseNow) throw new Error('文本 AI 没给出展示画面（showcaseEn 为空），先停在这里，不拿空描述去出图')
      // 重写失败：保留旧文案继续走（旧文案仍会被 stripSceneGlow 剔雾），不卡死流程
    } else {
      ch.showcaseEn = en
      if (zh) ch.showcaseZh = zh
      await writeProject(normalizeProject(p))
    }
  }

  // ② 出图：走非 portrait 路径 —— 展示图要的就是场景光，不能把逆光泛光剔掉
  const cfg = loadConfig()
  const imgProv = cfg.image.providers?.[providerId || cfg.image.active]
  const { width, height } = imageSizeFor(p.aspectRatio || cfg.defaults.aspectRatio, imgProv)
  const ageInfo = ageTagOf(ch)
  // 场景描述里**绝对不许带「光」的词**。
  //
  // 2026-11-12 实拍定的根因：`stripShowcaseAtmosphere` 只看得到项目风格串
  // （st.positive），完全管不到文本 AI 写进 showcaseEn 的内容。而文本 AI
  // 每张都爱写 `soft light haze around subject` / `warm golden backlight` /
  // `bokeh light spots` —— 这些一路原样送进 MOSS，整张图糊一层暖白雾，
  // 就是用户反复说的「还是会发光」。
  // 对照实测：加这一道 stripSceneGlow 之后发光彻底消失、曝光正常、内容与布光位置全保留。
  // 2026-11-29：再叠一道「剔摄影质感」（景深 / 颗粒 / 光斑）——
  // 这几个词会把展示图推成精细厚涂，跟立绘的扁平赛璐璐对不上（用户 m20908）。
  // 只剔质感，布光（warm golden sunlight / dappled sunlight / long shadows）一个不动。
  const sceneClean = stripSceneGlow(String(ch.showcaseEn).trim())
  const sceneOnly = dropTagsAlreadyIn(sceneClean, anchor)
  const subject = [
    genderTagOf(ch),
    ageInfo.tag,
    sceneOnly,
    anchor,
    // 明暗结构（2026-11-12）：光恢复之后，必须同时点名「有暗部」，
    // 否则 MOSS 会把逆光铺满整张画面，又回到「亮但糊」。
    // 这是「沈月那张」与「老爷子那张」真正的差别所在。
    SHOWCASE_CONTRAST,
    String(note || '').trim(),
    'no text, no watermark',
  ].filter(Boolean).join(', ')
  // 2026-11-28 修「展示图与立绘画风不一致」（用户 m19314：「线条和颜色特别重，
  // 画风明显就不对」）。
  //
  // 根因：立绘（:3930）把 styleEmphasis(p.style) 拼进 subject，展示图这里**没有**。
  // 于是同一张卡的两张图，一张带着
  //   delicate fine lineart, pale soft outlines, soft painterly shading,
  //   watercolor-like soft gradient shading
  // 另一张一个画法词都没有 —— 模型退回自己的先验，画成厚涂写实，
  // 线条粗、颜色重。这不是"风格漂移"，是"根本没给风格"。
  //
  // 为什么用 extra 而不是拼进 subject：composePrompt 末尾的 dedupeTags 会把
  // subject 里与风格串重复的 tag 删掉（实测 A/B：塞进 subject 后 prompt 长度
  // 一字不差 1548→1548，画法词全被吃掉）。extra 段被 keepTail 保护，
  // 实测 712→841 字符、画法词落到最末尾 —— 权重才真的压上去。
  await ensureStyleTranslated(p.style, getStyle(p.style))
  const prompt = composeProjectPrompt(p, {
    styleId: p.style,
    subject,
    characters: '',
    showcase: true,
    // 2026-11-29 第三次修：回到 CH278-showcase-v5 的实测配方 ——
    // painterly 风格串全留 + 中档 SHOWCASE_CONTRAST + 末尾补画风锁。
    // 那一版用户点名「就是好看的画风」；我上一版把它做扁，反了。
    extra: [styleEmphasis(p.style), SHOWCASE_STYLE_LOCK].join(', '),
  })
  const adultGuard = ageInfo.age >= 18 ? 'child, loli, kid, toddler, chibi, childlike proportions, underage' : ''
  const negative = composeProjectNegative(
    p, p.style,
    [
      'multiple views, character sheet, grid, collage, inset',
      // 展示图反过来要压掉「证件照」的底：纯底、影棚底都是立绘的事。
      // 注意别把 standing / front view 写进来 —— 展示图的姿势本来就可能是坐着、侧身，
      // 写进去会和正向的 sitting on a swing 打架（实测模型会退回站立）。
      'plain background, white background, simple background, solid background, studio backdrop',
      'text, watermark, signature, logo, caption, subtitle',
      // 第二张脸 / 镜面重影（2026-11-12 实拍遇到）。
      // 展示图多是窗边、镜前、玻璃幕墙这类场景，模型很容易在反光里再画一个头，
      // 看起来像"画面里有两个他"。压掉。
      'reflection, mirror image, second face, duplicate person, face in window, silhouette of another person, ghost image',
      adultGuard,
    ].filter(Boolean).join(', '),
    // 第三个参数 = priority，拼在负向最前面。
    // 2026-11-12 生产路径真跑才抓到：composeNegative('sunlit_soft', extra) 产出
    // 1249 字符 / ~267 tokens，反发光词排在第 974 字符 —— ComfyUI 的
    // CLIPTextEncode 是 77 token 硬截断，末尾这段根本进不了模型。
    // 这就是「PoC 变体 G 干净、生产图仍偏亮」的真正差别（PoC 负向短一截）。
    // 正向已经剔了发光词，这里再按一道，免得模型从画风先验里自己补雾。
    SHOWCASE_GLOW_NEGATIVE,
  )

  // ③ 参考图：默认**不喂**。
  //
  // 踩过的坑（2026-11-10）：喂了全身图，MOSS 就会进编辑模式，而编辑模式是
  // 「照着参考图改」——构图、机位、姿势全被参考图锁死。展示图的正向里写着
  // 「sitting on a swing」，出来还是那张立绘的站姿，白写。
  // 展示图要的是「同一张卡、不同画面」，所以默认纯文生图；确实想要脸更贴
  // 立绘时再显式传 useRef: true。
  const refImages = []
  let refCropWarn = ''
  if (useRef || refCharacterId) {
    // refCharacterId（2026-11-29，用户 m20781「CH279 的展示图按照 CH278 的全身图来」）：
    // 指定用**别的角色**的全身图当参考，而不是自己那张。同一个人物有多个形态时（沈月的
    // CH01/CH277/CH278/CH279），只有一张是"标准长相"，其余形态的展示图都该照它画。
    const srcCh = (refCharacterId && resolveRefCharacter(p.characters, ch, refCharacterId)) || ch
    const fullFile = characterViewFile(srcCh, 'full')
    if (fullFile) {
      const fullAbs = path.join(projectPath(p.id), fullFile)
      // 先裁成头肩像再喂（2026-11-12）。
      //
      // MOSS/编辑类通道会连**构图**一起照搬参考图：喂整张白底全身立绘，
      // 正向里写的 standing by club window / three-quarter body 全被压掉，
      // 出来还是证件照机位。裁到只露头肩之后，它拿到的是"这张脸"，
      // 没有"这个构图"可抄，姿势和景别就能听描述。
      // 裁失败就退回原图 —— 宁可有构图风险，也不能没有参考。
      // 参考图 = 紧裁到脸 + 去白底 + 对齐出图尺寸（2026-11-12 实拍 A/B 得出的组合）。
      //
      // 三条都是实测出来的，缺一条就出问题：
      //   · 紧裁到脸 —— 脸占比小，模型抓不住五官，画出来是另一个人
      //   · 去白底   —— 白底会被 MOSS 一起编码进去，整张图泛白发光（根因）
      //   · 对齐尺寸 —— 参考图按送入尺寸参与编码，横图生了竖图就重构图
      const faceRef = refCharacterId
        ? ''
        : await buildFaceRef(
          fullAbs,
          path.join(projectPath(p.id), 'characters', `.faceref-${characterId}${srcCh.id && srcCh.id !== characterId ? `-from-${srcCh.id}` : ''}.png`),
          { width, height },
        ).catch(() => '')
      // 2026-11-29（用户 m21522 明确指定流程）：「把 CH279 的展示图用 CH278 的全身图做为参考图」。
      // 指定了 refCharacterId 时**直接喂整张全身图**，不再裁脸：
      //   · 裁脸只留五官，豆包画布会把它当"风格参考"，脸仍按文字另画（实测 v14/v15/v16 都是另一个人）；
      //   · 整张全身图带发长、体态、服装关系，模型才有"这个人"的完整印象。
      // 自己那张（useRef）仍走裁脸 —— 立绘是纯白底，整图喂进去会把白底一起编码成过曝。
      refImages.push(refCharacterId ? fullAbs : faceRef || fullAbs)
      if (refCharacterId) refCropWarn = '参考图 = 指定角色的整张全身图（按用户要求，未裁脸）'
      else if (!faceRef) refCropWarn = '参考图预处理失败（裁脸/去白底），这次用的整张全身图 —— 可能偏亮、脸也可能不像'
    }
  }
  // 真的喂了参考图时，正向要明确说一句「只借脸和画风」。
  //
  // 为什么（2026-11-12 用户反馈"讯飞生成的头总是这么大"+画风不一致）：
  // 参考图在多数通道里会走编辑模式 —— 模型看到一张纯底全身立绘，
  // 很容易把它当成"照这张改"，于是构图退回证件照、人物被拉近（头显大）、
  // showcaseEn 里写的 sitting on a swing / standing at doorway 全部失效。
  // 加这句不能完全消除（编辑模式是通道行为），但能明显把模型往"换场景"推。
  // 2026-11-28 这条分支原来和主路径不是一套 prompt：
  //   ① 没有 SHOWCASE_CONTRAST —— 有参考图的一批没有明暗约束，另一批有；
  //   ② 没有 styleEmphasis —— 和主路径同一个病（见上面 4354 那段注释）。
  // 同一个「展示图」被两条分支生成出两种画风，正是用户 m19314
  // 「好多都是这样的，线条和颜色特别重」的来源之一。补齐后两分支只差
  // 「same person as reference」那一句。
  await ensureStyleTranslated(p.style, getStyle(p.style))
  const promptWithRefHint = refImages.length
    ? composeProjectPrompt(p, {
      styleId: p.style,
      subject: [
        // 2026-11-29（用户 m21452「你自己看看现在的图和 CH278 一点都不像」）：
        // 身份句必须放在**最前面**。之前只放在末尾（"same person as reference"），
        // 前面压着 22 岁 / 1米72 / 脸型五官一大串自己的锚，模型按文字画了个新脸，
        // 参考图等于没用。现在开头先钉身份，末尾再说发型服装听描述。
        refCharacterId
          ? 'the same young woman as the reference image, identical face shape, identical eyes, identical nose and mouth, identical ear shape'
          : '',
        genderTagOf(ch),
        ageInfo.tag,
        dropTagsAlreadyIn(stripSceneGlow(String(ch.showcaseEn).trim()), anchor),
        anchor,
        SHOWCASE_CONTRAST,
        String(note || '').trim(),
        // 只保留"人"的一致性，不改场景/姿势/机位
        //
        // 2026-11-29 补「发型按描述」：多形态角色各个形态的**发型长度本来就不同**
        // （沈月 成年期是锁骨长度微卷黑发、默认形态是长直发）。只写 same person 时，
        // 豆包画布会把参考图的发型一起抄过来 —— 用户 m20607「CH279 的展示图和其他形态不像，
        // 和全身图也不像」正是这么来的：展示图长直发、立绘照文字是短波波，两张又是两个人。
        // 明确一句"发型/服装听描述"，参考图就只提供脸。
        //
        // 2026-11-29（用户 m21361「我让你用 CH278 的全身图做参考图，怎么还是这样的」）：
        // 指定了 refCharacterId 的场景本来就是要「照那张图的画法来」（同一部落的人物），
        // 所以这种时候把画法也写进提示词，否则参考图只当人脸对照、画风照旧跑自己的先验。
        refCharacterId
          ? 'same person as reference, keep the same face and facial features, match the same illustration style as the reference image, same lineart weight and same shading treatment, but hairstyle, hair length and outfit follow the description above, new scene, new pose, new camera angle, cinematic composition'
          : 'same person as reference, keep the same face and facial features, but hairstyle, hair length and outfit follow the description above, new scene, new pose, new camera angle, cinematic composition',
        'no text, no watermark',
      ].filter(Boolean).join(', '),
      characters: '',
      showcase: true,
      // 与主路径同一套画风档（见上面 4417 那段）。
      extra: [styleEmphasis(p.style), SHOWCASE_STYLE_LOCK].join(', '),
    })
    : prompt

  onProgress?.({ phase: 'character', characterId, view: 'showcase', message: `正在画「${ch.name}」的展示图…` })
  const genRes = await generateImage({
    providerId: providerId || cfg.image.active,
    prompt: promptWithRefHint,
    negative,
    width,
    height,
    seed: seed ?? undefined,
    signal,
    refImages,
    onProgress: (o) => onProgress?.({ ...o, phase: 'character', characterId, view: 'showcase', message: o?.message || o?.stage || '' }),
  })
  const { buffer, ext } = genRes
  const meta = { ...(genRes.meta || {}) }
  if (refCropWarn) meta.warnings = [...(meta.warnings || []), refCropWarn]
  // 记下这次到底有没有喂参考图。
  //
  // 2026-11-12 修的 bug：原来写的是 Boolean(genRes.meta?.refUsed) && refImages.length > 0，
  // 但 ComfyUI/MOSS 分支**根本不返回 refUsed** —— 于是真的喂了图也算成 false，
  // 界面上看着像"参考没生效"，其实是记账错了。
  // 判据改成：通道明确说吃了（refUsed===true）→ 吃；
  //           通道没说（undefined）但确实递了图 → 也算吃了，因为图已经发出去了。
  meta.refRequested = refImages.length > 0
  meta.refUsed = refImages.length > 0 && genRes.meta?.refUsed !== false
  onProgress?.({ phase: 'character', characterId, view: 'showcase', message: '图回来了，正在存盘…' })

  const view = 'showcase'
  ch.views = ch.views || {}
  if (!ch.views[view] || typeof ch.views[view] !== 'object') ch.views[view] = emptyCard()
  const card = ch.views[view]
  if (!Array.isArray(card.versions)) card.versions = []

  const dir = subDirIn(p.id, 'characters', characterGroupOf(ch))
  // 版本号用「已有最大值 + 1」，不能用「版本数量 + 1」（删过中间版会撞号）
  const maxN = (card.versions ?? []).reduce((m, v) => Math.max(m, Number(v.n) || 0), 0)
  const n = maxN + 1
  let file = path.join(dir, `${characterId}-${view}-v${n}.${ext}`)
  file = await writeNoClobber(file, buffer)

  const activeId = providerId || cfg.image.active
  const cropPx = cfg.image.providers[activeId]?.cropBottom ?? 0
  if (cropPx > 0) {
    const cropped = path.join(dir, `${characterId}-${view}-v${n}.png`)
    await cropBottomTo(file, cropped, cropPx)
    if (cropped !== file) await fs.rm(file, { force: true })
    file = cropped
  }

  await archiveOldVersions(p, `${characterId}-${view}`, 'character', card)
  pushFileVersion(card, { file: rel(projectPath(p.id), file), prompt, meta, view })
  ch.prompts = ch.prompts || {}
  ch.prompts.showcase = prompt

  await writeProject(normalizeProject(p))
  return file
}

/**
 * 批量出展示图：按传入顺序一个一个来（本地 MOSS 一张 2-3 分钟，并发会抢显存）。
 *
 * 和「生成全身图」那批不一样：这里单张失败不中断，最后把成功/失败一起交回去 ——
 * 一百多张里有一张没成，不该让前面画好的白等。
 */
export async function generateCharacterShowcases(projectId, characterIds, { providerId, signal, onProgress, useRef = false } = {}) {
  const p = await readProject(projectId)
  const ids = (Array.isArray(characterIds) ? characterIds : []).map((x) => String(x || '')).filter(Boolean)
  const results = []
  for (let i = 0; i < ids.length; i++) {
    // 软取消：这一张做完就停，已生成的都在 results 里正常返回。
    if (softCancel) break
    const id = ids[i]
    const ch = (p.characters || []).find((c) => c.id === id)
    if (!ch) {
      results.push({ characterId: id, ok: false, error: '找不到角色' })
      continue
    }
    onProgress?.({
      phase: 'character',
      characterId: id,
      index: i + 1,
      total: ids.length,
      message: `第 ${i + 1}/${ids.length} 张 · ${ch.form ? `${ch.name}·${ch.form}` : ch.name}`,
    })
    try {
      const file = await generateCharacterShowcase(projectId, id, { providerId, onProgress, useRef, signal })
      results.push({ characterId: id, ok: true, file })
    } catch (e) {
      if (signal?.aborted) throw e
      // 额度用完要整批停下（继续跑只会一路失败），其它错误只记这一张
      if (isQuotaError(e)) throw e
      results.push({ characterId: id, ok: false, error: e?.message || String(e) })
    }
  }
  return results
}

/**
 * 「上传图片」：把用户自己画的 / 在别处生成的图导进来，当成这张角色卡
 * 全身图（full）的一版。2026-11-09 用户要求。
 *
 * 和「重画」同一套版本规矩：旧图进 versions 留着能切回，新图顶上 current，
 * 分镜出图立刻拿它当参考。
 * 不调模型、不花额度、不裁水印（不是模型出图）、不写出图 prompt 字段
 * （用户手绘没有提示词，硬塞假的会污染「出图锚点」框；旧值也不动）。
 * meta 里标 source:'user-upload' 便于区分来源。
 */
export async function importCharacterImage(projectId, characterId, filePath) {
  const p = await readProject(projectId)
  const ch = (p.characters || []).find((c) => c.id === characterId)
  if (!ch) throw new Error(`没有这个角色：${characterId}`)

  const src = String(filePath || '').trim()
  if (!src) throw new Error('没选图片')
  const ext = path.extname(src).slice(1).toLowerCase()
  const ALLOWED = ['png', 'jpg', 'jpeg', 'webp', 'bmp']
  if (!ALLOWED.includes(ext)) {
    throw new Error(`只支持图片文件（${ALLOWED.join(' / ')}），这个不是：${ext || '无扩展名'}`)
  }
  let data
  try {
    data = await fs.readFile(src)
  } catch (e) {
    throw new Error(`读不到这张图：${e.message}`)
  }
  const MAX_BYTES = 30 * 1024 * 1024
  if (!data.length) throw new Error('这张图是空的')
  if (data.length > MAX_BYTES) throw new Error(`图太大了（${Math.round(data.length / 1024 / 1024)}MB），最多 30MB`)

  const view = 'full'
  ch.views = ch.views || {}
  if (!ch.views[view] || typeof ch.views[view] !== 'object') ch.views[view] = emptyCard()
  const card = ch.views[view]

  const dir = subDirIn(p.id, 'characters', characterGroupOf(ch))
  // 版本号用「已有最大值 + 1」，不能用「版本数量 + 1」（删过中间版会撞号）。
  const maxN = (card.versions ?? []).reduce((m, v) => Math.max(m, Number(v.n) || 0), 0)
  const n = maxN + 1
  let file = path.join(dir, `${characterId}-${view}-v${n}.${ext}`)
  file = await writeNoClobber(file, data)

  await archiveOldVersions(p, `${characterId}-${view}`, 'character', card)
  pushFileVersion(card, {
    file: rel(projectPath(p.id), file),
    meta: { source: 'user-upload', originalName: path.basename(src), bytes: data.length },
    view,
  })

  p.stage = 'characters'
  await writeProject(normalizeProject(p))
  return file
}

/**
 * 「生成全身图」：给选中的角色画**默认形态的初始图（full）**。
 *
 * 用户 2026-11-09 的要求：同名角色有多个形态时，只画默认形态那张，
 * 其它形态一律跳过 —— 它们由下面的「生成多形态角色全身图」参考这张
 * 初始图去画，脸才对得上。
 *
 * 为什么单独开一个函数：用户这里明确只想要初始图这一张，
 * 批量函数会一次画很多张，语义和花钱范围都不一样。
 *
 * 没传 ids（空数组）时沿用项目惯例：对全项目所有默认形态卡生效。
 */
export async function generateDefaultFullImages(projectId, characterIds, { providerId, signal, onProgress, refShowcase = false } = {}) {
  const p = await readProject(projectId)
  const all = p.characters || []
  const picked = Array.isArray(characterIds) && characterIds.length
    ? all.filter((c) => characterIds.includes(c.id))
    : all

  const targets = picked.filter((c) => {
    const def = defaultFormOf(all, c.name)
    return def && def.id === c.id
  })

  const results = []
  for (let i = 0; i < targets.length; i++) {
    // 软取消：正在画的那张让它画完（额度和时间已经花出去），画完直接跳出，
    // 不再发起下一张；已经画好的都在 results 里，正常返回给前端。
    if (softCancel) break
    const c = targets[i]
    onProgress?.({
      phase: 'character-batch',
      index: i,
      total: targets.length,
      characterId: c.id,
      message: `正在画「${c.name}」的默认形态全身图（${i + 1}/${targets.length}）`,
    })
    try {
      // 带 signal：用户点取消时立刻掐断正在画的这一张。
      await generateCharacterImage(projectId, c.id, { providerId, onProgress, view: 'full', refShowcase, signal })
      results.push({ characterId: c.id, ok: true, view: 'full' })
    } catch (e) {
      results.push({ characterId: c.id, ok: false, error: e.message, view: 'full' })
    }
  }
  return results
}

/**
 * 「生成多形态角色全身图」：给选中的**非默认形态**画全身图。
 *
 * 选中的默认形态卡自动跳过（它该由上一个按钮画）。
 * 每张都先确认同名默认形态已经有 full —— 那是跨形态保脸的基准图，
 * generateCharacterImage 里的 crossFormBaseImage(p, ch) 会自动把它喂成
 * 参考图；没有就明确报错，绝不悄悄降级成纯文生图（那正是「连脸都不一样」
 * 的老毛病）。keepFace === false 的形态仍会生成，只是不喂参考图
 * （那种形态本来就设定成故意换脸）。
 */
/** 弹窗用：这些角色各自能拿哪些形态的全身图当参考（含默认形态）。 */
export async function formRefGroupsOf(projectId, characterIds) {
  const p = await readProject(projectId)
  return formRefGroups(p.characters || [], characterIds)
}

export async function generateFormFullImages(projectId, characterIds, { providerId, refByChar, signal, onProgress } = {}) {
  const p = await readProject(projectId)
  const all = p.characters || []
  const picked = Array.isArray(characterIds) && characterIds.length
    ? all.filter((c) => characterIds.includes(c.id))
    : all

  const targets = picked.filter((c) => {
    const def = defaultFormOf(all, c.name)
    return def && def.id !== c.id
  })

  const results = []
  for (let i = 0; i < targets.length; i++) {
    // 软取消：正在画的那张让它画完，画完跳出。
    if (softCancel) break
    const c = targets[i]
    const def = defaultFormOf(all, c.name)
    // 这次用哪张图当参考：用户在弹窗里选的（没选 / 选到的图没了 → 回落同名默认形态）
    const wanted = refByChar && typeof refByChar === 'object' ? refByChar[c.id] : ''
    // 弹窗里选了「参考展示图」→ 用这张卡自己的展示图当身份基准（2026-11-13）
    const showRef = String(wanted ?? '').trim() === SHOWCASE_REF_ID
    // 弹窗里选了「不参考图」→ 纯文生图（不喂参考图，MOSS 就不进编辑模式，不会把画面提亮）
    const textOnly = !showRef && String(wanted ?? '').trim() === ''
      && Boolean(refByChar && typeof refByChar === 'object' && Object.prototype.hasOwnProperty.call(refByChar, c.id))
    const refCh = textOnly || showRef ? null : resolveRefCharacter(all, c, wanted)
    const refFile = textOnly || showRef ? '' : (refCh ? characterViewFile(refCh, 'full') : '')
    onProgress?.({
      phase: 'character-batch',
      index: i,
      total: targets.length,
      characterId: c.id,
      message: showRef
        ? `正在画「${c.name} · ${c.form || c.formLabel || '形态'}」的全身图（${i + 1}/${targets.length}，参考「展示图」）`
        : textOnly
          ? `正在画「${c.name} · ${c.form || c.formLabel || '形态'}」的全身图（${i + 1}/${targets.length}，只按文字描述，不喂参考图）`
          : `正在画「${c.name} · ${c.form || c.formLabel || '形态'}」的全身图（${i + 1}/${targets.length}，参考「${refCh ? formRefLabel(refCh) : '默认形态'}」）`,
    })
    // 基准图还没出：这条明确失败、不花额度，也不假装能靠描述保住脸。
    // （「不参考图」这条路本来就不需要基准图，直接往下画。）
    if (!textOnly && !showRef && !refFile) {
      const isDef = Boolean(refCh && def && refCh.id === def.id)
      results.push({
        characterId: c.id,
        ok: false,
        view: 'full',
        error: isDef
          ? `「${c.name}」的默认形态还没有全身图，先点「生成全身图」`
          : `「${c.name} · ${refCh ? formRefLabel(refCh) : '参考图'}」还没有全身图，换一张参考图再试`,
      })
      continue
    }
    try {
      await generateCharacterImage(projectId, c.id, {
        providerId, onProgress, view: 'full', signal,
        ...(showRef ? { refShowcase: true } : textOnly ? { noFormRef: true } : { refCharacterId: refCh.id }),
      })
      results.push({ characterId: c.id, ok: true, view: 'full' })
    } catch (e) {
      results.push({ characterId: c.id, ok: false, error: e.message, view: 'full' })
    }
  }
  return results
}

/** 手改角色卡（名字 / 外形描述 / 英文 tag）。 */
/** 角色卡上可编辑、且大纲里也有同名同义字段的那几个（要双向同步） */
/**
 * 角色卡上可编辑、且大纲里也有同名同义字段的那几个（要双向同步）。
 * 注意 `form`（形态）**不在**这里：形态是角色卡自己的概念，大纲里没有、
 * 也不该有 —— 大纲描述的是「这个人」，不是「这个人此刻的样子」。
 */
const CHAR_SYNC_FIELDS = [
  'name', 'role', 'look', 'lookEn', 'appearance', 'outfit', 'props',
  'personality', 'speakingStyle', 'gender', 'background', 'bio', 'quotes',
  'goal', 'fear', 'arc', 'want',
]
/** 角色卡上可编辑、但**不同步到大纲**的字段。
 *
 * identity/identityEn/formDelta/formDeltaEn（2026-11-09 跨形态保脸）也归这里，
 * 但它们比 form 多一层要求：**写一张卡要连带同步同名的其它卡**。
 * 所以 patchCharacter 里对它们有单独的同步逻辑，不能只当普通本地字段直写。
 */
const CHAR_LOCAL_FIELDS = ['form', 'formLabel', 'face', 'faceEn', 'frame', 'frameEn', 'identity', 'identityEn', 'formDelta', 'formDeltaEn', 'showcaseZh', 'showcaseEn']
/** 数组字段：aliases/tags/relations/keyScenes（normalizeCharacter 里都是数组）。 */
const CHAR_ARRAY_FIELDS = ['aliases', 'tags', 'relations', 'keyScenes']
/** Agent / 界面能改的全部角色字段（write_character 校验用）。 */
export const CHARACTER_EDITABLE_FIELDS = Object.freeze([
  ...CHAR_SYNC_FIELDS,
  ...CHAR_LOCAL_FIELDS,
  ...CHAR_ARRAY_FIELDS,
  'voiceProfile',
  'keepFace',
])
/** 身份锚字段：改它们时要同步给同名下所有「要同一张脸」的形态 */
const IDENTITY_FIELDS = ['face', 'faceEn', 'frame', 'frameEn', 'identity', 'identityEn']

/**
 * 把一个角色卡复制成一个**新形态**（如「男装」→「女装」）。
 *
 * 为什么这么做而不是让用户手动新建：新卡要继承名字、身份、性格、弧光、欲望、音色 ——
 * 那些「还是同一个人」的部分一个字都不该重打，只有外形要重写。
 * 台词绑定也靠名字不变，所以名字这里**原样复制**，只给 form 打标记。
 *
 * 复制出来的是**空视图**：不搬旧图，否则女装卡一上来就是男装的脸。
 *
 * @param {string} form 新形态名（如「女装」）。必填，否则和原卡分不清。
 */
export async function duplicateCharacterAsForm(projectId, characterId, form) {
  const p = await readProject(projectId)
  const src = (p.characters || []).find((c) => c.id === characterId)
  if (!src) throw new Error(`没有这个角色：${characterId}`)
  const want = String(form || '').trim()
  if (!want) throw new Error('形态名不能为空（比如「女装」「变身」「十年后」）')

  // 同名的同形态不能重复建，否则「按名字+形态」找卡时会有歧义
  const clash = (p.characters || []).find(
    (c) => String(c.name) === String(src.name) && String(c.form || c.formLabel || '').trim() === want,
  )
  if (clash) throw new Error(`「${src.name}·${want}」已经存在了`)

  // 新 id：取现有最大值 +1
  const maxId = (p.characters || []).reduce((m, c) => {
    const n = Number(String(c.id || '').replace(/^CH/, ''))
    return Number.isFinite(n) ? Math.max(m, n) : m
  }, 0)
  const id = `CH${String(maxId + 1).padStart(2, '0')}`

  // 身份锚从**默认形态**取，而不是从被复制的那张取：
  // 用户可能在女装卡上点「复制为新形态」，但脸该跟默认形态一致 ——
  // 这才是「同一个人换装」，而不是「另一个人的又一套衣服」。
  const def = defaultFormOf(p.characters, src.name)
  const sharedIdentity = String(def?.identityEn || src.identityEn || '').trim()

  const copy = normalizeCharacter({
    id,
    name: src.name,          // 名字不变：台词 who / 分镜 refCharacters 继续指向「这个人」
    form: want,
    formLabel: want,
    role: src.role || '',
    look: src.look || '',
    lookEn: src.lookEn || '',
    // 身份锚照抄（同名共用一份）；形态增量留空，等重写或手填
    face: String(def?.face || src.face || ''),
    faceEn: String(def?.faceEn || src.faceEn || ''),
    // 骨架（frame）是形态级的：男变女要重写，所以照抄默认形态的骨架等于把
    // 上一形态的体型带过去，宁可留空让重写去填
    frame: '',
    frameEn: '',
    identity: String(def?.identity || src.identity || ''),
    identityEn: sharedIdentity,
    identityFrom: def?.id || '',
    formDelta: '',
    formDeltaEn: '',
    // 新形态默认要求同一张脸；要换脸（易容/换魂）在卡上关掉这个开关
    keepFace: true,
    personality: src.personality || '',
    arc: src.arc || '',
    want: src.want || '',
    voiceProfile: src.voiceProfile ? structuredClone(src.voiceProfile) : undefined,
    // 视图留空：新形态得自己出图，不能沿用旧形态的脸
    views: {},
  }, p.characters.length)

  p.characters = [...(p.characters || []), copy]
  await writeProject(normalizeProject(p))
  return copy
}

export async function patchCharacter(projectId, characterId, patch = {}) {
  const p = await readProject(projectId)
  const ch = (p.characters || []).find((c) => c.id === characterId)
  if (!ch) throw new Error(`没有这个角色：${characterId}`)

  // 本地字段（形态 / 身份锚 / 形态增量）直接写，不同步大纲
  for (const k of CHAR_LOCAL_FIELDS) {
    if (patch[k] !== undefined) ch[k] = String(patch[k])
  }
  if (patch.form !== undefined) {
    // 形态同时也是这张卡的显示后缀；给了 form 就一起更新
    ch.formLabel = String(patch.form)
  }

  // 「保持同一张脸」开关（2026-11-09）。默认开，只有明确传 false 才关。
  // 关掉的含义：这张形态故意换脸（易容/换魂/换人设）——
  // 之后出图不再注入共享身份锚、也不拿默认形态的图当参考。
  if (patch.keepFace !== undefined) ch.keepFace = patch.keepFace !== false

  const changed = CHAR_SYNC_FIELDS.filter((k) => patch[k] !== undefined)
  for (const k of changed) ch[k] = String(patch[k])
  // 数组字段：接受数组原样写入；字符串按换行/逗号/顿号拆开
  for (const k of CHAR_ARRAY_FIELDS) {
    if (patch[k] === undefined) continue
    ch[k] = Array.isArray(patch[k])
      ? patch[k]
      : String(patch[k] ?? '')
          .split(/\r?\n|[,，、]/)
          .map((s) => s.trim())
          .filter(Boolean)
  }
  if (patch.voiceProfile !== undefined) {
    if (patch.voiceProfile === null || patch.voiceProfile === '') ch.voiceProfile = null
    else if (typeof patch.voiceProfile === 'object') ch.voiceProfile = patch.voiceProfile
    else ch.voiceProfile = patch.voiceProfile
  }

  // ---- 身份锚要同步给同名其它形态（跨形态保脸的根）
  //
  // 手改了「身份锚」= 用户在重新定义「这张脸长什么样」，
  // 那同名下所有要求同一张脸的形态都得跟着变，否则改完还是各长各的。
  // 故意换脸的形态（keepFace=false）跳过 —— 它们本来就不共享。
  const touchedIdentity = IDENTITY_FIELDS.filter((k) => patch[k] !== undefined)
  if (touchedIdentity.length) {
    const same = formsOf(p.characters, ch.name)
    for (const c of same) {
      if (c.id === ch.id) continue
      if (c.keepFace === false) continue
      for (const k of touchedIdentity) c[k] = String(patch[k])
      c.identityFrom = ch.id
    }
  }

  await writeProject(normalizeProject(p))
  return ch
}

/**
 * 让 AI 重写一个角色的描述（外形 / 英文 tag / 性格 / 弧光 / 欲望）。
 *
 * 为什么单独一个函数：这些字段是生成大纲时一次性写好的，之后只能手改。
 * 「这个角色我不满意，换个写法」是很自然的需求，但原来没有入口。
 *
 * 不动的：这个角色已有的视图图片和音色设定 —— 换描述不等于要把图也重画，
 * 那该由用户在卡上自己决定（卡上本来就有「重画」）。
 */
export async function regenerateCharacterProfile(projectId, characterId, note = '', { signal, onProgress } = {}) {
  const p = await readProject(projectId)
  const ch = (p.characters || []).find((c) => c.id === characterId)
  if (!ch) throw new Error(`没有这个角色：${characterId}`)

  // 同名所有形态一起看：重写一个形态时，身份锚必须从「组内最权威的那份」来，
  // 不能只读它自己 —— 否则每张卡各写各的，脸就散了（这是保脸的根）。
  const same = formsOf(p.characters, ch.name)
  const sharedIdentity = pickSharedIdentity(same, ch)

  onProgress?.({ phase: 'character', message: `正在重写「${characterDisplayName(ch)}」的设定…` })
  const askOnce = async (extraNote) => {
    const raw = await callJson(
      promptCharacterProfile({
        character: ch,
        styleId: p.style,
        note: [String(note || '').trim(), extraNote].filter(Boolean).join('\n'),
        sharedIdentity,
        keepFace: ch.keepFace !== false,
      }),
      { signal, temperature: 0.8 },
    )
    const o = Array.isArray(raw) ? raw[0] : raw
    if (!o || typeof o !== 'object') throw new Error('模型没返回角色设定')
    return o
  }
  let out = await askOnce('')

  // ---- 外观太薄就重写一次（2026-11-09）
  //
  // 提示词里已经要求「150-220 字、少于 150 算不合格」，但模型经常只写 60-80 字就交差 ——
  // 实测项目里 164 张卡有 124 张不到 100 字（中位 79），而用户认可的标准样本是 173 字。
  // 光写提示词压不住，必须验一遍再重试一次。
  // 只重试一次：连续两次都写不够是通道能力问题，继续重试只是烧钱、还拖慢整批。
  if (isThinAppearance(out.appearance)) {
    onProgress?.({ phase: 'character', message: `「${characterDisplayName(ch)}」的画像太短（${String(out.appearance || '').replace(/\s+/g, '').length} 字），重写一次…` })
    try {
      const retry = await askOnce(EXPAND_NOTE)
      // 只有真的更长了才采用 —— 重试结果更薄的话保留第一次的，别越修越差
      if (!isThinAppearance(retry.appearance)) out = retry
      else if (String(retry.appearance || '').length > String(out.appearance || '').length) out = retry
    } catch (e) {
      if (e?.code === QUOTA_CODE) throw e
      // 重试失败用第一次的结果继续：卡能建、只是薄一点，不该整张作废
      onProgress?.({ phase: 'character', message: `「${characterDisplayName(ch)}」补写没成功（${String(e.message).slice(0, 40)}），用第一版` })
    }
  }

  // 只覆盖外形类字段。name/role 除非模型明确给了新值否则保持原样 ——
  // 改名字会把台词里的 who 对不上，那不是用户点这个按钮的本意。
  // 性格/弧光/欲望这些剧情字段已精简掉，不再生成。
  const fields = ['look', 'lookEn', 'appearance', 'outfit', 'props', 'face', 'faceEn', 'frame', 'frameEn', 'identity', 'identityEn', 'formDelta', 'formDeltaEn']
  const before = {}
  for (const k of fields) {
    before[k] = ch[k] || ''
    if (typeof out[k] === 'string' && out[k].trim()) ch[k] = out[k].trim()
  }
  if (typeof out.role === 'string' && out.role.trim()) ch.role = out.role.trim()

  // 模型可能还没按三段式写（只给了 identityEn）：那就按关键词拆一次，
  // 否则 identityEn 有值、faceEn/frameEn 空，characterAnchor 会一直用老路，
  // 这次重写等于白跑。
  if (!String(ch.faceEn || '').trim() && !String(ch.frameEn || '').trim()) {
    const src = String(ch.identityEn || out.identityEn || '').trim()
    if (src) {
      const parts = splitAnchorParts(src)
      ch.faceEn = parts.faceEn
      ch.frameEn = parts.frameEn
    }
  }
  // identityEn / identity 一律由两段派生：只留一个真相源
  const derivedEn = joinAnchor(ch.faceEn, ch.frameEn)
  if (derivedEn) ch.identityEn = derivedEn
  const derivedZh = [String(ch.face || '').trim(), String(ch.frame || '').trim()].filter(Boolean).join('；')
  if (derivedZh) ch.identity = derivedZh

  const segProblems = checkSegments(ch)
  if (segProblems.length) {
    onProgress?.({ phase: 'character', message: `「${characterDisplayName(ch)}」的外形分段有问题：${segProblems.join('；')}` })
  }

  // ---- 身份锚的归属（跨形态保脸的根）
  //
  // 规则：**锁脸形态不许自己发明身份锚**。
  //   · 组内已经有锚（默认形态那份，或任何一张已迁移的）→ 用组内那份覆盖回来，
  //     模型这次写的 identityEn 只在它是「提供锚的那张」时才被采纳。
  //   · 组内还没有任何锚 → 这张卡就是锚的来源，采纳它写的，并同步给整组。
  // keepFace=false 的形态（易容/换魂）例外：它的锚只属于它自己。
  const canOwnIdentity = ch.keepFace === false || !sharedIdentity
  if (canOwnIdentity && (ch.faceEn || ch.identityEn)) {
    for (const c of same) {
      if (c.id === ch.id) continue
      // 只同步给「要同一张脸」的形态；故意换脸的不动
      if (c.keepFace === false) continue
      c.face = ch.face
      c.faceEn = ch.faceEn
      c.frame = ch.frame
      c.frameEn = ch.frameEn
      c.identity = ch.identity
      c.identityEn = ch.identityEn
      c.identityFrom = ch.id
    }
  } else if (sharedIdentity) {
    // 锁脸：把组内的锚写回这张卡，抵消模型可能改动。
    // 骨架（frame）是形态级的（男变女会变），所以只回滚脸，不碰 frame。
    const anchorCard = same.find((c) => String(c.identityEn || '').trim() === sharedIdentity)
    if (anchorCard) {
      ch.face = anchorCard.face || ch.face
      ch.faceEn = anchorCard.faceEn || ch.faceEn
      ch.identity = anchorCard.identity || ch.identity
      ch.identityEn = sharedIdentity
    } else {
      // 组里只有一串 identityEn（没拆过）：拆出来，至少脸不会丢
      const parts = splitAnchorParts(sharedIdentity)
      ch.faceEn = parts.faceEn
      ch.identityEn = sharedIdentity
    }
  }

  // 留一版历史：万一改坏了能看出来改了什么
  ch.profileVersions = Array.isArray(ch.profileVersions) ? ch.profileVersions : []
  ch.profileVersions.push({ at: new Date().toISOString(), before, note: String(note || '').slice(0, 200) })
  ch.profileVersions = ch.profileVersions.slice(-5)
  ch.profileUpdatedAt = new Date().toISOString()

  // 关于「同步回大纲」：这里**没有**这一步，因为大纲已经被撤掉了。
  // 当初那句注释写的是「AI 重写的描述也要同步回大纲」，但 renderer/app.js 里
  // 明确记着「大纲标签已撤掉，分镜直接吃正文」—— p.outline 根本不存在，
  // 写一段往 p.outline 同步的代码只会永远空转，还让人以为已经做了。
  // 现在角色卡的描述就是唯一权威源：分镜直接从 p.characters 取锚点。

  await writeProject(normalizeProject(p))
  return ch
}

/**
 * 三段式的派生与校验（2026-11-10）。
 *
 * 为什么要派生 identityEn 而不是让模型直接写：
 * 模型分别写 faceEn 和 identityEn 时，同一个脸会被写成两份不一样的描述，
 * 而 characterAnchor 取的是 identityEn —— 于是 faceEn 改了、出图却没变。
 * 派生只留一个真相源：faceEn + frameEn，identityEn 永远是它们的拼接。
 */
function joinAnchor(face, frame) {
  return [String(face || '').trim(), String(frame || '').trim()].filter(Boolean).join(', ')
}

/** 把一串 tag 按关键词分成「脸」和「骨架体型」两堆。给老卡（只有 identityEn）用。 */
function splitAnchorParts(anchor) {
  const FACE = /face|jaw|cheek|cheekbone|eye|eyebrow|brow|nose|lip|mouth|teeth|tooth|skin|freckle|mole|scar|glasses|ear|complexion|lash/i
  const FRAME = /shoulder|build|frame|body|chest|waist|hip|leg|limb|arm\b|neck|height|tall|short|petite|slim|lean|stocky|muscular|broad|narrow|thin|plump|chubby|curvy|Adam|collarbone|posture/i
  const face = []
  const frame = []
  for (const t of String(anchor || '').split(',').map((x) => x.trim()).filter(Boolean)) {
    if (FRAME.test(t)) frame.push(t)
    else if (FACE.test(t)) face.push(t)
    else face.push(t) // 认不出的一律算脸：脸是主锚，宁可多给脸也别丢
  }
  return { faceEn: face.join(', '), frameEn: frame.join(', ') }
}

/**
 * 落盘前的三段校验。**不抛错**（一张卡不完美不该让整批作废），
 * 只把问题收集出来，由调用方决定提示还是重写。
 * 没有校验的拆分等于白拆：段空了模型就当没写，重复了等于白占 tag 预算。
 */
function checkSegments(ch) {
  const problems = []
  const tags = (s) => String(s || '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean)
  const face = tags(ch.faceEn)
  const frame = tags(ch.frameEn)
  if (!face.length) problems.push('faceEn 是空的')
  else if (face.length < 8) problems.push(`faceEn 只有 ${face.length} 个 tag（要 10-14）`)
  if (!frame.length) problems.push('frameEn 是空的')
  else if (frame.length < 4) problems.push(`frameEn 只有 ${frame.length} 个 tag（要 5-8）`)
  const dup = face.filter((t) => frame.includes(t))
  if (dup.length) problems.push(`faceEn 和 frameEn 重复：${[...new Set(dup)].join(', ')}`)
  return problems
}

/**
 * 组内挑一份「权威身份锚」。
 *
 * 优先级：默认形态的锚 > 传入卡的锚 > 组内第一份非空锚。
 * 为什么默认形态优先：它是全组的脸部基准，非默认形态的锚都该从它派生。
 */
function pickSharedIdentity(same, ch) {
  const pick = (c) => String(c?.identityEn || '').trim()
  const def = same.find((c) => !String(c.form || c.formLabel || '').trim() && c.keepFace !== false)
  return pick(def) || pick(ch) || pick(same.find((c) => c.keepFace !== false)) || ''
}


/**
 * 批量重写一批角色的描述。
 *
 * 为什么串行而不是并发：每个角色都要调一次模型，而且**每个角色都要写一次项目文件**。
 * 并发写同一个 project.json 会互相覆盖（最后写的那次赢，其余角色的改动全丢）。
 * 串行虽然慢一点，但每次都是「读最新 → 改 → 写回」，不会丢改动。
 *
 * 单个角色失败不中断整批 —— 一个角色写坏了不该让其余角色也做不成。
 *
 * @param {string[]} characterIds 要重写的角色 id；空数组 = 全部角色
 * @returns {{results: Array<{id,name,ok,error}>, count, failed}}
 */
export async function regenerateCharacterProfiles(projectId, characterIds = [], note = '', { signal, onProgress } = {}) {
  const p0 = await readProject(projectId)
  const all = p0.characters || []
  if (!all.length) throw new Error('还没有角色，先生成大纲')

  const wanted = Array.isArray(characterIds) && characterIds.length ? characterIds : all.map((c) => c.id)
  const targets = all.filter((c) => wanted.includes(c.id))
  if (!targets.length) throw new Error('选中的角色都不在这个项目里')

  // 同名多形态要**成组**处理，不能各跑各的（2026-11-09 跨形态保脸）：
  //   ① 组内先跑「提供身份锚」的那张（默认形态优先），让它把锚定下来；
  //   ② 其余锁脸形态再跑，读到的就是刚定好的锚 → 脸不会互相越改越远。
  // 以前按勾选顺序逐张独立跑，同名字的几张各写各的，点一次就散一次。
  const groups = new Map()
  for (const c of targets) {
    const k = String(c.name || '').trim()
    if (!groups.has(k)) groups.set(k, [])
    groups.get(k).push(c)
  }
  // 组内排序：默认形态（form 为空）最前当锚来源；keepFace=false 的排最后（不参共享）
  const ordered = []
  for (const [, arr] of groups) {
    ordered.push(...[...arr].sort((a, b) => {
      const af = String(a.form || a.formLabel || '').trim() ? 1 : 0
      const bf = String(b.form || b.formLabel || '').trim() ? 1 : 0
      if (af !== bf) return af - bf
      return (a.keepFace === false ? 1 : 0) - (b.keepFace === false ? 1 : 0)
    }))
  }

  const results = []
  let canceledAt = -1
  for (const [i, c] of ordered.entries()) {
    // 取消不再抛异常：抛出去会把「已经改好的那几个」一起丢掉，
    // 用户看到的是「点了取消，然后什么结果都没有」，不知道到底改了几个。
    // 现在改成「停下并把已完成的说清楚」。
    if (signal?.aborted || softCancel) { canceledAt = i; break }
    onProgress?.({
      phase: 'character',
      message: `正在重写「${characterDisplayName(c)}」（${i + 1}/${ordered.length}）`,
      index: i,
      total: ordered.length,
    })
    try {
      const ch = await regenerateCharacterProfile(projectId, c.id, note, { signal })
      results.push({ id: c.id, name: ch.name, ok: true })
    } catch (e) {
      // 单个角色被取消（模型调用中途 abort）也算取消，不算「失败」
      const canceled = signal?.aborted || /已取消|aborted?|cancel/i.test(e?.name || e?.message || '')
      results.push({ id: c.id, name: c.name, ok: false, canceled, error: String(e.message).slice(0, 200) })
      if (canceled) { canceledAt = i; break }
    }
  }

  const failed = results.filter((r) => !r.ok && !r.canceled).length
  const done = results.filter((r) => r.ok).length
  const skipped = ordered.length - results.length
  const msg = canceledAt >= 0
    ? `已取消：做完 ${done} 个，剩下 ${skipped} 个没动`
    : `重写完：${done}/${ordered.length} 个角色`
  onProgress?.({ phase: 'character', message: msg })
  return { results, count: ordered.length, done, failed, skipped, canceled: canceledAt >= 0 }
}

// ------------------------------------------------------------------ 小说导入

const SUMMARY_CHUNK = 6000 // 分段摘要每段多少字
const MAX_SEGMENTS = 40 // 最多分多少段（再多就截断，避免一次导入烧掉几百万 token）

/** 纯文本回复（摘要用，不要 JSON）。 */
async function callText(promptSpec, { signal, temperature } = {}) {
  const cfg = cfgLlm()
  const r = await chat({
    messages: [
      { role: 'system', content: promptSpec.system },
      { role: 'user', content: promptSpec.user },
    ],
    llm: { temperature: temperature ?? cfg.temperature, maxTokens: cfg.maxTokens },
    signal,
  })
  return String(r.text || '').trim()
}

/** 按段落边界切块，最多 max 段。 */
function chunkText(text, size, max) {
  const out = []
  let i = 0
  while (i < text.length && out.length < max) {
    let end = Math.min(text.length, i + size)
    if (end < text.length) {
      const cut = text.lastIndexOf('\n\n', end)
      if (cut > i + size / 2) end = cut
    }
    out.push(text.slice(i, end))
    i = end
  }
  return out
}

function clampDuration(v, fallback) {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(600, Math.max(60, Math.round(n / 5) * 5))
}

// ------------------------------------------------------------------ 单章原文

/**
 * 一章多长才值得「先分段概括」。
 *
 * 正常一章 2000–6000 字；到 8000 字以上，直接塞给模型要么超上下文，
 * 要么它只顾开头、中间的转折全丢。这里是个经验阈值，不是硬上限。
 */
export const CHAPTER_INLINE_MAX = 8000
const CHAPTER_CHUNK = 3000 // 分段概括时每段多少字

/**
 * 把一章原文整理成「喂给章节卡的 digest」。
 *
 * 关键：**不截前 N 字**。旧代码只喂 `text.slice(0, 1200)`，
 * 一章 5000 字时后面 3800 字模型从来没看见过 —— 这是「概要跟原文对不上」的根因。
 *
 * 超长章按段落切块，每块先出一段小摘要，再合并成全章脉络。
 *
 * @returns {Promise<string>} 可直接塞进 promptChapterCards 的 digest
 */
async function digestForChapter(text, { name = '', signal, onProgress, phase = 'chapters' } = {}) {
  const full = String(text || '').trim()
  if (!full) return ''
  if (full.length <= CHAPTER_INLINE_MAX) return full

  const parts = chunkText(full, CHAPTER_CHUNK, 20)
  const digests = []
  for (let i = 0; i < parts.length; i++) {
    if (signal?.aborted) throw new Error('已取消')
    onProgress?.({
      phase,
      index: i + 1,
      total: parts.length,
      message: `这一章太长（${full.length} 字），正在分段读第 ${i + 1}/${parts.length} 段…`,
    })
    digests.push(
      await callText(
        promptChapterDigest({ name: name || '这一章', index: i + 1, total: parts.length, text: parts[i] }),
        { signal, temperature: 0.4 },
      ),
    )
  }
  onProgress?.({
    phase,
    index: parts.length,
    total: parts.length,
    message: `正在把这 ${parts.length} 段合成全章脉络…`,
  })
  const merged = await callText(
    promptMergeChapterDigest({ name: name || '这一章', parts: digests }),
    { signal, temperature: 0.5 },
  )
  return merged || digests.join('\n\n')
}

/**
 * 拿这一章的原文：优先用章节自己存的 `source`（单章导入时落的），
 * 老项目没有就回落到项目里的 novel.txt 按章号找。
 */
async function chapterSourceText(p, ch) {
  const own = String(ch?.source || '').trim()
  if (own) return own
  try {
    const text = readNovelText(p.id)
    if (!text.trim()) return ''
    const { chapters } = novel.buildChapters(text)
    const hit = chapters.find((c) => c.id === ch?.id)
    return String(hit?.text || '').trim()
  } catch {
    // 原文读不出来不算错，只是没有原文可用。
    return ''
  }
}

/**
 * 给界面用的「读这一章正文」。
 *
 * 章节卡打开时要把正文灌进编辑框，但短剧模式导入 TXT 时卡上没有 source
 * （正文在 novel.txt）。以前界面直接读 ch.source，结果是空框：用户改个章名
 * 都会被「正文是空的，没法保存」拦下，粘一小段又会把整章覆盖掉（R130）。
 * 这里把 chapterSourceText 的能力透出去，界面就能拿到真正文。
 *
 * 返回 { text, chars, from }：from 说明正文是哪来的（card / novel / none），
 * 界面可以据此提示「这段来自导入的原稿」。
 */
export async function readChapterText(projectId, chapterId) {
  const p = await readProject(projectId)
  const ch = (p.chapters ?? []).find((c) => c.id === chapterId)
  if (!ch) throw new Error(`没有这一章：${chapterId}`)
  const own = String(ch.source || '').trim()
  const text = await chapterSourceText(p, ch)
  return {
    text,
    chars: String(text || '').replace(/\s/g, '').length,
    from: own ? 'card' : (text ? 'novel' : 'none'),
    name: ch.name,
  }
}

/** 下游（大纲/分镜）吃的原文，别把 prompt 撑爆。 */
const OUTLINE_SOURCE_MAX = 5000
/**
 * 这一批里哪些镜没写画面。
 *
 * 模型偶尔会漏 visualZh / visualEn（尤其一批写到后面几镜），空着存进去这张卡
 * 在界面上就是「（空）」，出图也出不了。宁可整批重写，也不许静默存残缺结果。
 */
function badShots(part) {
  return (part || [])
    .map((s, i) => (String(s?.visualZh || '').trim() && String(s?.visualEn || '').trim() ? '' : (s?.id || `第 ${i + 1} 镜`)))
    .filter(Boolean)
}

const SHOTS_SOURCE_MAX = 4000

/**
 * 一批最多写多少镜。
 *
 * 为什么是 8：实测（2026-11-05，DeepSeek-V4.1-Flash 走 Loomy 账号通道）
 *   11 镜 → 输出被截断，报「不是合法 JSON」
 *   8 镜  → 成功
 *   6 镜  → 成功
 * 所以卡在 8。每镜要写 320-460 字（visualZh 120-160 + videoPromptZh 200-360），
 * 8 镜约 3600 字 ≈ 6000 token，8000 token 上限还有余量。
 * 少于 8 镜的章节仍一次写完（分批反而会丢连贯性）。
 */
const SHOT_BATCH = 6

/**
 * 把总镜数切成几批。
 * 尽量平均分：37 镜 → [19, 18] 而不是 [15, 15, 7] ——
 * 最后一批太小会让剧情收尾很仓促。
 */
function splitIntoBatches(total, maxPerBatch) {
  const n = Math.max(1, Math.ceil(total / maxPerBatch))
  const each = Math.floor(total / n)
  const extra = total - each * n
  return Array.from({ length: n }, (_, i) => each + (i < extra ? 1 : 0))
}

/**
 * 把这一章原文按批次切成段：第 i 批只负责自己那一段。
 *
 * 为什么必须切：早前只告诉模型「写 6 镜、从第 7 镜开始」，但模型不知道这 6 镜对应原文哪里，
 * 于是自己往后猜着跳 —— 跳到的段落里明明有对白（「小月回来啦！」「先去洗澡吧」），
 * 它却全写成画面描述、lines 留空，整章 15 句台词只剩 2 句。
 * 按段落给原文，覆盖就是确定的：每一段都会被拆，谁也不会漏。
 *
 * 切点尽量落在句末标点上，别把一句话劈成两半。
 */
function sliceChapterText(text, batches) {
  const src = String(text || '')
  if (batches.length <= 1 || !src) return [src]
  const totalShots = batches.reduce((a, b) => a + b, 0) || 1
  const cuts = []
  let acc = 0
  for (let i = 0; i < batches.length - 1; i++) {
    acc += batches[i]
    let pos = Math.round((src.length * acc) / totalShots)
    // 往后找最近的句子边界；找不到就保持原位置（宁可在句中断，也别丢内容）
    const m = src.slice(pos, pos + 120).search(/[\s。！？…]/)
    if (m >= 0) pos = pos + m + 1
    if (pos <= 0 || pos >= src.length) pos = Math.max(1, Math.min(src.length - 1, pos))
    cuts.push(pos)
  }
  const out = []
  let prev = 0
  for (const c of cuts) { out.push(src.slice(prev, c)); prev = c }
  out.push(src.slice(prev))
  return out
}

/**
 * 引号内的文字一律算台词：中文弯引号 “ ”、直角引号 「 」、英文双引号 " "。
 * 带原文位置，供「漏句并进相邻镜」定位。宁可多识别让用户自己删，也不许漏一句；
 * 单句放宽到 200 字，长台词也不会被截断漏掉。
 */
function quoteList(text) {
  const s = String(text || '')
  const re = /[「“"][^」”"]{1,200}[」”"]/g
  const out = []
  let m
  while ((m = re.exec(s))) {
    const t = m[0].slice(1, -1).trim()
    if (t) out.push({ text: t, pos: m.index })
  }
  return out
}

/** 数这一段原文里有几句引号对白。用来兜底：模型有时整批不写 lines，得跟原文对一下。 */
function countQuotes(text) {
  return quoteList(text).map((q) => q.text)
}

/** 双向包含判据：台词可能被拆成两镜、补了几个字，只要有一边包含另一边就算覆盖。 */
function quoteCovered(nq, said) {
  return said.some((t) => t.includes(nq)
    || (t.length >= 4 && nq.includes(t))
    || (nq.length >= 6 && t.includes(nq.slice(0, 6))))
}

/**
 * 拆分镜收尾（确定性兜底）：以原文引号全集为准补齐漏掉的台词，并重算 subtitle。
 *
 * 为什么不全信模型：模型会把「看起来只是画面」的段落的对白整段压掉
 * （实测 _eval_006 第一章 15 句引号台词只写进 9 镜、漏了商店砍价那 3 句），
 * 补写轮次也压不住。这里不猜、不调模型，直接把没落进任何 lines 的引号原句
 * 按原文位置并进相邻已有镜。
 *
 * 约束（用户确认）：不新增镜、不改镜头顺序与 id；多识别的内容留给用户自己删；
 * who 沿用目标镜最后一个说话人（猜错角色比空着更糟）。
 */
export function finalizeShotDialogue(shots, chapterText) {
  const list = Array.isArray(shots) ? shots : []
  const quotes = quoteList(chapterText)
  const text = String(chapterText || '')

  // 每镜在原文里的锚点：用它第一句台词对应的引号位置；无台词的镜用镜序比例估一个。
  const anchors = list.map((s, i) => {
    const first = (Array.isArray(s.lines) ? s.lines : [])
      .map((l) => normLine(l.text)).find(Boolean)
    if (first) {
      const hit = quotes.find((q) => {
        const nq = normLine(q.text)
        return nq.startsWith(first.slice(0, 6)) || first.startsWith(nq.slice(0, 6))
      })
      if (hit) return hit.pos
    }
    return (text.length * i) / Math.max(1, list.length)
  })

  const saidOf = () => list.flatMap((s) => (Array.isArray(s.lines) ? s.lines : [])
    .map((l) => normLine(l.text)).filter(Boolean))

  let added = 0
  for (const q of quotes) {
    const nq = normLine(q.text)
    if (!nq || quoteCovered(nq, saidOf())) continue

    // 落点：锚点不超过这句位置、且已有台词的最后一镜；没有就第一个有台词的镜；再没有就第一镜。
    let idx = -1
    for (let i = 0; i < list.length; i++) {
      if (anchors[i] <= q.pos && (Array.isArray(list[i].lines) ? list[i].lines.length : 0)) idx = i
    }
    if (idx < 0) idx = list.findIndex((s) => Array.isArray(s.lines) && s.lines.length)
    if (idx < 0) idx = 0
    const target = list[idx]
    if (!Array.isArray(target.lines)) target.lines = []
    // 补进来的台词不预填说话人：目标镜最后一个说话人未必就是这句的说话人
    // （实测砍价段 3 句里 2 句其实是小月说的，继承「商店老板」会让配音挂错音色）。
    // 空 who 在台词卡里是显眼的空白，用户自己补一下，比静默猜错好。
    const line = { who: '', text: q.text, voice: '', emotion: '' }

    // 按原文顺序插：目标镜已有台词里，找第一条位置在本句之后的，插它前面。
    let at = target.lines.length
    for (let j = 0; j < target.lines.length; j++) {
      const lq = quotes.find((qq) => normLine(qq.text) === normLine(target.lines[j].text))
      if (lq && lq.pos > q.pos) { at = j; break }
    }
    target.lines.splice(at, 0, line)
    added++
  }

  // subtitle 恒等于 lines 台词原文拼接（字幕的唯一来源；模型不再写它）。
  for (const s of list) {
    s.subtitle = (Array.isArray(s.lines) ? s.lines : [])
      .map((l) => String(l.text || '').trim()).filter(Boolean).join('｜')
  }
  return { quotes: quotes.length, added }
}

/**
 * 角色名索引：把 p.characters（含同名多形态卡）按主名合并。
 *   mainSet  所有主名
 *   safeMap  「唯一、无歧义」的别名 → 主名；别名被多个主名认领、
 *            或别名本身就是某个主名时跳过，避免张冠李戴（「妈」「爸」这类）。
 * 只读，不改角色卡。
 */
function characterIndex(characters) {
  const mainSet = new Set()
  const aliasOwner = new Map()
  for (const c of (Array.isArray(characters) ? characters : [])) {
    const n = String(c?.name || '').trim()
    if (!n) continue
    mainSet.add(n)
    for (const a of (Array.isArray(c?.aliases) ? c.aliases : [])) {
      const s = String(a || '').trim()
      if (!s || s === n) continue
      if (!aliasOwner.has(s)) aliasOwner.set(s, new Set())
      aliasOwner.get(s).add(n)
    }
  }
  const safeMap = new Map()
  for (const [a, owners] of aliasOwner) {
    if (owners.size === 1 && !mainSet.has(a)) safeMap.set(a, [...owners][0])
  }
  return { mainSet, safeMap }
}

/**
 * 给每批拆分镜的提示词用的一张紧凑角色表：只列「主名或某别名在本章正文出现过」
 * 的角色，附外形，好让模型把「男孩」这类临时称呼对上人。
 * 它进 spec → cacheKey 跟着变，旧缓存里乱叫名字的结果不会再被回放。
 */
export function buildCharacterRoster(p, chapterText) {
  const text = String(chapterText || '')
  const { mainSet, safeMap } = characterIndex(p?.characters)
  const appear = (s) => Boolean(s) && text.includes(s)
  const lines = []
  for (const n of mainSet) {
    if (lines.length >= 24) break
    const aliases = [...safeMap].filter(([, main]) => main === n).map(([a]) => a)
    const shown = aliases.filter(appear)
    if (!appear(n) && !shown.length) continue
    const c = (Array.isArray(p?.characters) ? p.characters : [])
      .find((x) => String(x?.name || '').trim() === n) || {}
    const desc = String(c.appearance || c.look || '').replace(/\s+/g, ' ').trim().slice(0, 60)
    const aliasText = shown.length ? `别名：${shown.join('、')}` : '（无别名）'
    const lookText = desc ? `；外形：${desc}` : ''
    lines.push(`${n}（主名）：${aliasText}${lookText}`)
  }
  return lines.join('\n')
}

/**
 * 拆分镜落盘前的确定性归一：把每镜 lines[].who、refCharacters[]、forms 的 key
 * 里写成别名的换成主名（只认唯一、无歧义的映射）。
 * 只读 p.characters 建表、不写回角色卡、不动同名多形态卡；
 * 查不到的临时称呼（男孩/顾客）原样留给用户自己改。
 */
export function normalizeCharacterNames(shots, characters) {
  const { mainSet, safeMap } = characterIndex(characters)
  const list = Array.isArray(shots) ? shots : []
  let changed = 0
  const fix = (name) => {
    const s = String(name || '').trim()
    if (!s || mainSet.has(s)) return s
    return safeMap.get(s) || s
  }
  for (const s of list) {
    if (Array.isArray(s.lines)) {
      for (const l of s.lines) {
        if (!l || typeof l !== 'object') continue
        const before = l.who
        l.who = fix(l.who)
        if (l.who !== before) changed++
      }
    }
    if (Array.isArray(s.refCharacters)) {
      s.refCharacters = s.refCharacters.map((n) => {
        const v = fix(n)
        if (v !== n) changed++
        return v
      })
    }
    if (s.forms && typeof s.forms === 'object' && !Array.isArray(s.forms)) {
      const nf = {}
      for (const [k, v] of Object.entries(s.forms)) {
        const nk = fix(k)
        if (nk !== k) changed++
        if (!(nk in nf)) nf[nk] = v
      }
      s.forms = nf
    }
  }
  return changed
}

/** 比对用：去掉标点空白，只看字。 */
function normLine(t) {
  return String(t || '').replace(/[\s，。！？、；：…—\-“”"'「」『』（）()]/g, '')
}

/**
 * 找出这一段原文里「一句都没落进 lines」的对白。
 * 判据是双向包含：台词可能被拆成两镜、也可能被补了几个字，只要有一边包含另一边就算覆盖了。
 */
function missingQuotes(quotes, shots) {
  const said = []
  for (const s of shots || []) {
    for (const l of Array.isArray(s?.lines) ? s.lines : []) {
      const t = normLine(l?.text)
      if (t) said.push(t)
    }
  }
  return (quotes || []).filter((q) => {
    const nq = normLine(q)
    if (!nq) return false
    // 判「说过了」的三种情况：台词原样包含这句；这句包含台词（被拆短了）；
    // 长句取前 6 字对上。反向包含要 ≥4 字，否则「好」「嗯」会把整句误判成已覆盖。
    return !said.some((t) => t.includes(nq)
      || (t.length >= 4 && nq.includes(t))
      || (nq.length >= 6 && t.includes(nq.slice(0, 6))))
  })
}

async function downstreamChapterText(p, ch, max, opts) {
  const full = await chapterSourceText(p, ch)
  if (!full) return ''
  if (full.length <= max) return full
  // 超长章：先分段概括再合并（和章节卡用的同一套），别再截掉后半章 ——
  // 截断是「内容和原文对不上」的老毛病，别在下游又犯一次。
  return digestForChapter(full, { name: ch?.name, signal: opts?.signal, onProgress: opts?.onProgress })
}

/**
 * 导入/重贴一章原文。
 *
 * 只做「换文字」这一件事：把这一章的原文、字数、概要、时长换掉。
 * **不删已有的分镜 / 图 / 视频 / 音频** —— 用户可能只想修文字，
 * 删产物是不可逆的，要删让他自己去删。
 */
export async function importSingleChapter({
  projectId,
  chapterId,
  text,
  name = '',
  signal,
  onProgress,
} = {}) {
  const p = await readProject(projectId)
  const raw = String(text || '').trim()
  if (!raw) throw new Error('这一章是空的，先把原文贴进来。')
  if (raw.replace(/\s/g, '').length < 80) throw new Error('这段文字太短了（不到 80 字），不像一章正文。')

  const ch = p.chapters.find((c) => c.id === chapterId)
  if (!ch) throw new Error(`这个项目里没有这一章：${chapterId}`)

  // 章节卡现在只装正文，所以这里就是「换掉这一章的原文」—— 不调模型，秒好。
  onProgress?.({ phase: 'chapter', index: 0, total: 1, message: `正在把原文写进「${name || ch.name}」…` })
  ch.source = raw
  ch.chars = raw.replace(/\s/g, '').length
  ch.sourceAt = new Date().toISOString()
  // 同样打标记：这一章是用户亲手贴的，重切章不许覆盖。
  ch.sourceEdited = true
  ch.summary = ''
  if (name.trim()) ch.name = name.trim()
  if (!(Number(ch.duration) > 0)) ch.duration = novel.estimateDuration(ch.chars)

  if (signal?.aborted) throw new Error('已取消')
  await writeProject(normalizeProject(p))
  return {
    chapter: ch,
    chars: ch.chars,
    keptShots: p.shots.filter((s) => s.chapterId === ch.id).length,
  }
}

/**
 * 「识别小说」：把一个**已有作品**的正文接进当前项目，切章建卡。
 *
 * 跟 importNovelFile 的区别：
 *   · importNovelFile 是「新开一个项目」（选 TXT → 建项目）；
 *   · 这里是「往现有项目里灌正文」，而且正文可能来自小说模式的手稿（不是 TXT）。
 *
 * 为什么单独一条路，而不是让用户先导出 TXT 再导入：
 *   手稿在磁盘上就是一章一个 md，本来就是最干净的输入。绕一圈导出再导入，
 *   中间会多出一份副本、多一次人工对齐章名的机会 —— 而这一步的价值恰恰是「不用对齐」。
 *
 * 落法跟模式无关：正文进 章节/<id>.md（手稿）+ 卡上的 source（短剧拆分镜要读它）。
 * 两边都写，是因为这个项目接下来可能在任一模式里继续 —— 写两份比留一个坑便宜。
 */
export async function recognizeNovelInto({ projectId, chapters, title = '', replace = false, onProgress } = {}) {
  const p = readProject(projectId)
  const list = Array.isArray(chapters) ? chapters.filter((c) => c && String(c.text || '').trim()) : []
  if (!list.length) throw new Error('没有可识别的正文（一本书都没有章节内容）')

  onProgress?.({ phase: 'recognize', message: `正在识别 ${list.length} 章…` })

  /**
   * 2026-12-06 审计修：replace 时老的章节卡被丢掉，但**指向它们的镜头卡还留在 p.shots 里**。
   * 那些镜头从此没有任何界面能走到（按章节分组渲染），可它们的 id、提示词、出图记录
   * 一直躺在 project.json 里，越攒越大；用户也不知道「我的镜头去哪了」。
   * 弹窗里承诺的就是「老章节卡连同卡上的镜头一起删掉」，这里把承诺兑现。
   */
  const removedChapters = replace ? (p.chapters ?? []) : []
  const goneChapterIds = new Set(removedChapters.map((c) => String(c.id)))

  /**
   * 2026-12-06 审计修（#41）：清掉重建时新章节从 C01 重新编号，正文按新编号写回，
   * 编号撞上的老章节就被新内容盖掉 —— 而弹窗上写的是「不碰磁盘上的正文文件」。
   * 先把老正文整体挪进 旧稿/，再往下写；这样最差也只是多出一份旧稿。
   */
  const archived = []
  if (replace) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    for (const c of removedChapters) {
      try {
        const saved = manuscript.archiveChapterText(projectId, c.id, stamp)
        if (saved) archived.push({ id: c.id, name: c.name, file: saved })
      } catch (e) {
        console.error('[recognizeNovelInto] 旧稿备份失败', c.id, e?.message || e)
      }
    }
  }

  let droppedShots = 0
  if (goneChapterIds.size) {
    const before = Array.isArray(p.shots) ? p.shots : []
    const kept = before.filter((s) => !goneChapterIds.has(String(s.chapterId)))
    droppedShots = before.length - kept.length
    p.shots = kept
  }

  const keep = replace ? [] : (p.chapters ?? [])
  reserveChapterIds(p)
  const added = []
  list.forEach((c, i) => {
    const id = allocateChapterId(p)
    const text = String(c.text || '')
    const chars = text.replace(/\s/g, '').length
    const card = normalizeChapter(
      {
        id,
        name: String(c.name || `第 ${keep.length + i + 1} 章`).trim(),
        summary: '',
        chars,
        duration: novel.estimateDuration(chars),
        // 卡上的 source 是短剧拆分镜要读的正文。手稿那份单独写盘。
        source: text,
        sourceAt: new Date().toISOString(),
        sourceEdited: true,
      },
      keep.length + i,
    )
    added.push(card)
  })

  p.chapters = [...keep, ...added]
  if (!String(p.title || '').trim() && title) p.title = title
  // 记一笔来源：以后问「这书是从哪来的」，能答上来。
  p.novel = {
    ...(p.novel || {}),
    source: 'recognized',
    recognizedAt: new Date().toISOString(),
    chapterCount: p.chapters.length,
    chars: p.chapters.reduce((n, c) => n + (Number(c.chars) || 0), 0),
  }

  // 先登记新 ID/章名与高水位，再由 manuscript 按这份记录定位正文目录。
  // 整段读→分配→登记保持同步，两个识别任务也不会分配到同一 ID。
  writeProject(normalizeProject(p))
  onProgress?.({ phase: 'recognize-write', message: '正在把正文写进手稿…' })
  for (const c of added) {
    try {
      manuscript.writeChapterText(projectId, c.id, String(c.source || ''))
    } catch (e) {
      console.error('[recognizeNovelInto] 写手稿失败', c.id, e?.message || e)
    }
  }

  return {
    projectId,
    chapters: added.map((c) => ({ id: c.id, name: c.name, chars: c.chars })),
    total: p.chapters.length,
    chars: added.reduce((n, c) => n + c.chars, 0),
    // 2026-12-06：replace 时清掉的章节卡与镜头卡，报给界面说一声。
    removedChapters: removedChapters.length,
    removedShots: droppedShots,
    // 被盖掉之前已经另存进 旧稿/ 的那几章，界面要告诉用户去哪找。
    archived: archived.length,
    archivedDir: archived.length ? path.dirname(archived[0].file) : '',
  }
}

/**
 * 导入一本 TXT：读文件 → 切章 → 建项目 → 原文落盘。
 * 只做确定性的事，摘要和章节卡要用户点按钮再跑。
 *
 * 2026-12-07 用户 m06500：「短剧模式的导入TXT也没有这个功能，甚至什么都选不了」。
 * 以前选完文件就直接建项目，片名取文件名、画幅写死 9:16、风格写死 cel、
 * 位置只能是默认的书库 —— 人没有一步能选。现在这几个都由导入弹窗带进来，
 * 位置（root）跟「新建项目」是同一套：留空 = userdata/projects/<id>。
 * 三个可选项都没给时，落出来的东西和以前一模一样。
 */
export async function importNovelFile({ filePath, aspectRatio = '9:16', style = 'cel', mode = 'drama', title = '', root = '', onProgress } = {}) {
  onProgress?.({ phase: 'novel-read', message: '正在读文件…' })
  const nv = await novel.readNovelFile(filePath)
  // 片名：用户填了就用用户的（去首尾空白），没填才取文件名
  const bookTitle = String(title || '').trim() || nv.title

  onProgress?.({ phase: 'novel-split', message: '正在切章…' })
  const { chapters, truncated, byMarker } = novel.buildChapters(nv.text)

  // 双模式（2026-12-01）：同一个导入动作，两种落法。
  //   短剧模式：整本原文进 novel.txt，章卡只留字数（卡上**没有** source）。
  //   小说模式：每章正文直接写进 章节/C01.md（手稿的权威来源），卡上同样只留字数。
  // 为什么两种模式都不在卡上塞 source：一本 30 万字的小说会把 project.json 撑到几 MB，
  // 而 writeProject 是「改一个字整份重写」—— 手稿模块的整个设计就是为了绕开这件事。
  // ⚠️ 下游（拆分镜/拆角色/写台词情绪）取正文一律走 chapterSourceText()：
  //    卡片 source 有就用，没有就按章号回 novel.txt 里切。别再直接读 ch.source。
  //    （2026-12-06 审计 R127：generateShots 只读 ch.source，导致短剧模式导入的
  //      每一章都被判成「没有正文」，拆分镜全线卡死。）
  const novelMode = mode === 'novel'

  const project = createProject({
    title: bookTitle,
    duration: chapters[0] ? novel.estimateDuration(chapters[0].chars) : 120,
    aspectRatio,
    style,
    idea: '',
    mode: novelMode ? 'novel' : 'drama',
    // 用户自选的文件夹；留空走默认书库。校验（书库根 / 盘符根 / 已有 project.json）在 createProject 里
    root: String(root || ''),
    chapters: chapters.map((c, i) =>
      normalizeChapter({ id: c.id, name: c.name, chars: c.chars, summary: '', duration: novel.estimateDuration(c.chars) }, i),
    ),
    novel: { file: 'novel.txt', chars: nv.chars, encoding: nv.encoding, byMarker, truncated, chapterCount: chapters.length },
  })
  writeNovelText(project.id, nv.text)

  if (novelMode) {
    // 一章一个文件。切章是确定性的，所以这里不需要模型、不花钱。
    onProgress?.({ phase: 'novel-write', message: '正在把每一章写成手稿文件…' })
    for (const c of chapters) {
      try {
        manuscript.writeChapterText(project.id, c.id, c.text)
      } catch (e) {
        // 单章失败不该让整本书导入失败：已经写好的那些照样能开。
        console.error('[importNovelFile] 写章节失败', c.id, e?.message || e)
      }
    }
  }

  onProgress?.({
    phase: 'novel-done',
    message: `导入完成：${nv.chars} 字，切成 ${chapters.length} 章`,
  })
  return {
    projectId: project.id,
    title: project.title,
    chapters: project.chapters,
    chars: nv.chars,
    encoding: nv.encoding,
    byMarker,
    truncated,
    mode: novelMode ? 'novel' : 'drama',
    // 实际落盘的位置：导入弹窗的提示要报出它，人才能当场确认书建在了哪
    root: projectPath(project.id),
  }
}

/** 分段摘要 → 合并成总梗概，作为一条消息发到对话框。 */
export async function generateNovelSummary(projectId, { extra, signal, onProgress } = {}) {
  const p = await readProject(projectId)
  const text = readNovelText(projectId)
  if (!text.trim()) throw new Error('这个项目里没有原文，先导入一本小说。')

  // 已经有一版梗概、用户又提了意见：只按意见改，不把全文重读一遍（省一半时间，也保住上下文）。
  if (extra && p.novelSummary) {
    onProgress?.({ phase: 'novel-summary', message: '正在按你的意见改梗概…' })
    const revised = await callText(
      promptReviseSummary({ title: p.title, prev: p.novelSummary, extra }),
      { signal, temperature: 0.5 },
    )
    if (!revised) throw new Error('模型没有返回梗概，再试一次')
    return finishNovelSummary(p, revised, extra)
  }

  const segs = chunkText(text, SUMMARY_CHUNK, MAX_SEGMENTS)
  const parts = []
  for (let i = 0; i < segs.length; i++) {
    onProgress?.({
      phase: 'novel-summary',
      index: i + 1,
      total: segs.length,
      message: segs.length > 1 ? `正在读第 ${i + 1}/${segs.length} 段…` : '正在读全文…',
    })
    const part = await callText(
      promptNovelSummary({ title: p.title, text: segs[i], index: i + 1, total: segs.length }),
      { signal, temperature: 0.5 },
    )
    parts.push(part)
  }

  let summary = parts[0] || ''
  if (parts.length > 1) {
    onProgress?.({ phase: 'novel-summary', message: '正在合并成总梗概…' })
    summary = await callText(promptMergeSummary({ title: p.title, parts }), { signal, temperature: 0.5 })
  }
  if (!summary) throw new Error('模型没有返回梗概，再试一次')

  return finishNovelSummary(p, summary, extra)
}

/** 把总梗概写进项目 + 推一条消息到对话框（新建和「按意见改」共用）。 */
async function finishNovelSummary(p, summary, extra) {
  p.novelSummary = summary
  if (!Array.isArray(p.chat)) p.chat = []
  if (extra) p.chat.push({ role: 'user', content: extra, at: Date.now() })
  p.chat.push({
    role: 'assistant',
    at: new Date().toISOString(),
    kind: 'summary',
    text: ['【总梗概】', summary, '', '不满意可以让我重写，或者说清楚哪里要改。确认没问题就去「章节」标签出章节卡。'].join('\n'),
  })
  p.stage = 'novel'
  await writeProject(normalizeProject(p))
  return summary
}

/**
 * 切出章节卡。
 *
 * 这里**不调模型**。章节卡只装「章名 + 这一章的原文 + 字数 + 建议时长」，
 * 没有概要 —— 概要和后面的大纲功能重叠，大纲直接吃原文。所以这一步是纯切章，
 * 108 章也是秒出，不用再等几十分钟。
 */
export async function generateChapters(projectId, { signal, onProgress } = {}) {
  const p = await readProject(projectId)
  const text = readNovelText(projectId)
  if (!text.trim()) throw new Error('这个项目里没有原文，先导入一本小说。')

  const { chapters } = novel.buildChapters(text)
  if (!chapters.length) throw new Error('切不出章节，这份文本可能太短了。')

  onProgress?.({ phase: 'chapters', index: 0, total: chapters.length, message: `正在切章（共 ${chapters.length} 章）…` })

  // 保留已有的时长 / 大纲 / 音色等，只换文字部分 —— 用户可能已经在大纲上花过工夫。
  const old = new Map((p.chapters ?? []).map((c) => [c.id, c]))
  const out = chapters.map((c, i) => {
    const prev = old.get(c.id) ?? {}
    // 手改过的正文不许被重新切章冲掉：sourceEdited 是 patchChapter / saveChapterText
    // 打的标记，有它就沿用用户那一版，字数也跟着重算。
    const keepSource = prev.sourceEdited === true && String(prev.source || '').trim()
    const src = keepSource ? String(prev.source) : c.text
    const chars = keepSource ? src.replace(/\s/g, '').length : c.chars
    return normalizeChapter(
      {
        ...prev,
        id: c.id,
        // 章名沿用原来的（用户可能改过），没改过就用新切出来的
        name: prev.name || c.name,
        source: src,
        chars,
        duration: Number(prev.duration) > 0 ? prev.duration : novel.estimateDuration(chars),
        summary: '',
      },
      i,
    )
  })

  p.chapters = out
  p.stage = 'chapters'
  if (signal?.aborted) throw new Error('已取消')
  await writeProject(normalizeProject(p))
  return p.chapters
}

/** 手改章节卡（章名 / 概要 / 建议时长）。 */
export async function patchChapter(projectId, chapterId, patch = {}) {
  let p = await readProject(projectId)
  let ch = p.chapters.find((c) => c.id === chapterId)
  if (!ch) throw new Error(`没有这一章：${chapterId}`)
  const isNovel = normalizeMode(p.mode) === 'novel'
  // 小说模式：章名/概要/卷号走 manuscript.patchChapterMeta —— 它会先把
  // 「第N卷/<id> <章名>/」整个文件夹搬过去再写记录，正文/章纲不会凭空消失。
  if (isNovel && (patch.name !== undefined || patch.summary !== undefined || patch.volume !== undefined)) {
    const metaPatch = {}
    if (patch.name !== undefined) metaPatch.name = String(patch.name)
    if (patch.summary !== undefined) metaPatch.summary = String(patch.summary)
    if (patch.volume !== undefined) metaPatch.volume = patch.volume
    manuscript.patchChapterMeta(projectId, chapterId, metaPatch)
    p = await readProject(projectId)
    ch = p.chapters.find((c) => c.id === chapterId)
    if (!ch) throw new Error(`没有这一章：${chapterId}`)
  }
  if (!isNovel) {
    if (patch.name !== undefined) ch.name = String(patch.name)
    if (patch.summary !== undefined) ch.summary = String(patch.summary)
  }
  // 直接改正文是章节卡的主要用途：字数跟着重算，别让界面显示旧字数。
  if (patch.source !== undefined) {
    const src = String(patch.source)
    ch.source = src
    ch.chars = src.replace(/\s/g, '').length
    // 打上「手改过」的标记：以后重新切章时这一章的正文会被保住，不会被 novel.txt 覆盖回去。
    ch.sourceEdited = true
    ch.sourceAt = new Date().toISOString()
  }
  if (patch.duration !== undefined) ch.duration = clampDuration(patch.duration, ch.duration || 120)
  await writeProject(normalizeProject(p))
  // 小说模式（2026-12-01）：手稿的正文在 章节/<id>.md，不在卡上的 source。
  // 编辑框改完如果只写 source，手稿那边看到的还是旧稿 —— 所以两边一起写。
  // 判据是项目自己的 mode：短剧项目改 source 就到此为止，行为跟以前完全一致。
  if (patch.source !== undefined && isNovel) {
    try {
      manuscript.writeChapterText(projectId, chapterId, String(patch.source))
    } catch (e) {
      // 手稿写失败不该把已经存好的卡回滚：卡上有正文，至少内容没丢。
      console.error('[patchChapter] 写手稿失败', chapterId, e?.message || e)
    }
  }
  return ch
}

// ------------------------------------------------------------------ helpers

export function sizeFor(aspectRatio) {
  switch (aspectRatio) {
    case '9:16': return { width: 768, height: 1344 }
    case '1:1': return { width: 1024, height: 1024 }
    case '4:3': return { width: 1152, height: 864 }
    case '3:4': return { width: 864, height: 1152 }
    case '2.35:1': return { width: 1344, height: 572 }
    case '16:9':
    default: return { width: 1344, height: 768 }
  }
}

/**
 * 出图尺寸 —— 按通道能力给，不是一刀切。
 *
 * sizeFor() 返回的是 **SDXL 的原生档位**：本地 ComfyUI 超过 768 宽会开始重复出人、
 * 冒出漫画分格，所以它必须卡在这个尺寸。
 *
 * 但云端和桌面客户端（豆包 1600×2848）本来就能出大图，硬把它们缩到 768 等于
 * 白扔画质 —— 上一版就是这么干的，豆包出的精细人脸被压成一坨。
 *
 * 所以：本机通道用小档，能出大图的通道用大档，最后成片阶段统一规整到同一画幅。
 *
 * @param {string} aspectRatio
 * @param {object} provider 生图通道配置（含 kind）
 */
// 2026-11-27: every cloud channel has its own size rules, and one scale factor
// cannot satisfy all of them. CogView (bigmodel.cn) rejects anything above 2^21
// pixels, while Seedream happily takes 1536x2688. So the raw size is computed
// exactly as before, then clamped to what the provider actually accepts.
function providerPixelCap(provider) {
  const own = Number(provider?.maxPixels)
  if (own > 0) return own
  const url = String(provider?.baseUrl || '')
  // CogView: 512-2880 per side, multiple of 16, total pixels <= 2^21.
  if (/bigmodel\.cn/.test(url)) return 2 ** 21
  return 0
}

function clampSizeToCap(size, cap) {
  const w0 = Number(size?.width) || 0
  const h0 = Number(size?.height) || 0
  if (!(w0 > 0 && h0 > 0) || !(cap > 0)) return size
  const px = w0 * h0
  if (px <= cap) return size
  const k = Math.sqrt(cap / px)
  const fit = (n) => Math.max(512, Math.min(2880, Math.round((n * k) / 16) * 16))
  let width = fit(w0)
  let height = fit(h0)
  // Rounding up to a multiple of 16 can push the product back over the cap.
  let guard = 0
  while (width * height > cap && guard < 64) {
    if (width >= height) width -= 16
    else height -= 16
    guard++
  }
  return { width, height }
}

export function imageSizeFor(aspectRatio, provider) {
  return clampSizeToCap(imageSizeForRaw(aspectRatio, provider), providerPixelCap(provider))
}

function imageSizeForRaw(aspectRatio, provider) {
  const kind = String(provider?.kind || '')
  // 本地 SDXL：只能用小档，再大就出鬼图
  if (kind === 'comfyui') return sizeFor(aspectRatio)
  // 明确的尺寸字段优先（用户可以在设置里自己改）
  if (Number(provider?.width) > 0 && Number(provider?.height) > 0) {
    return { width: Number(provider.width), height: Number(provider.height) }
  }
  // 其余通道按 2 倍档出图：竖屏 1536×2688 —— 豆包、通义这些都能稳住这个尺寸
  const base = sizeFor(aspectRatio)
  const scale = Number(provider?.scale) > 0 ? Number(provider.scale) : 2
  return { width: Math.round(base.width * scale / 8) * 8, height: Math.round(base.height * scale / 8) * 8 }
}

function shotSizeEn(zh) {
  // 2026-11-28：原来只有 7 档，漏了「中近景」（本项目 206 镜里 15 个）、
  // 「中景偏全景」「双人中景」「近景转特写」—— 漏掉的一律返回空串，
  // 景别约束根本没进 prompt。
  //
  // 而且光给一个 `close-up` tag 压不住：实测 C01-S32（镜头表写「特写」）
  // 出成胸像，脸只占画面 1/5。原因是场景描述里「货架 / 柜台 / 冷柜」这些词
  // 会把人往小里画，而 Seedream 是吃自然语言的模型，单 tag 权重不够。
  //
  // 所以每档都写成「tag + 裁切位置 + 占画面多少」：
  //   tag 给模型认档位，裁切位置告诉它镜头停在哪，占比告诉它人该多大。
  const key = String(zh || '').trim()
  const map = {
    '大远景': 'extreme wide shot, establishing shot, the figure is tiny in the frame, environment fills almost the whole picture',
    '远景': 'wide shot, the figure is small in the frame, environment dominates the picture',
    '全景': 'full shot, the whole body from head to shoes is inside the frame with a little margin above and below',
    '中景偏全景': 'medium full shot, cropped around the knees, the environment is still clearly readable',
    '中景': 'medium shot, cropped around the waist, the upper body fills the middle of the frame',
    '双人中景': 'medium shot, cropped around the waist, two people share the frame',
    '中近景': 'medium close-up, cropped at the chest, the face and shoulders fill most of the frame, the camera is close to the subject',
    '近景': 'close-up, cropped at the shoulders, the head fills most of the frame',
    '近景转特写': 'close-up, cropped at the shoulders, the head fills most of the frame',
    '特写': 'close-up, cropped just below the chin at the collarbone, the head fills the whole height of the frame, the face takes up most of the picture',
    '大特写': 'extreme close-up, only one facial detail fills the entire frame, the face is cropped by the frame edges',
  }
  if (map[key]) return map[key]
  // 没登记的说法（「中景带过肩」「俯拍近景」之类）别丢掉景别本身：
  // 抓出里面认得的档位，按那一档处理，总比空着强。
  for (const k of ['大特写', '特写', '中近景', '近景', '全景', '中景', '远景']) {
    if (key.includes(k)) return map[k]
  }
  return ''
}

export { getStyle, currentOf }

// ------------------------------------------------------------------ 跨形态保脸迁移

/**
 * 把老数据里「混在一起的 lookEn」拆成「身份锚 + 形态增量」（2026-11-09）。
 *
 * 为什么必须迁移，而不是让用户自己一张张手填：
 * 存量项目里同名的形态卡各有各的 lookEn，脸已经散了。新逻辑只在
 * 「有 identityEn」时才启用拆分拼法；没迁移的老卡片会继续走旧字段，
 * 也就是**继续散**。所以迁移不是锦上添花，是让这个改动对已有项目真的生效。
 *
 * 成组处理是关键：同名的几张卡先由默认形态定下身份锚，其余形态照抄，
 * 只让 AI 写自己的形态增量。分头独立拆的话，每张卡会拆出各不相同的"脸"，
 * 等于把散掉的描述原样保留下来。
 *
 * 幂等：已经有 identityEn 的卡默认跳过（force=true 才重拆）。
 *
 * @param {object} o
 * @param {boolean} [o.force]     已有锚也重拆
 * @param {string[]} [o.onlyIds]  只处理这几张卡（界面勾选时用）
 * @returns {{results: Array, done, failed, skipped, groups}}
 */
export async function migrateFormIdentities(projectId, { force = false, onlyIds = [], signal, onProgress } = {}) {
  const p = await readProject(projectId)
  const all = p.characters || []
  if (!all.length) throw new Error('还没有角色')

  // 只处理多形态的名字 —— 单形态角色没有「跨形态」这回事，拆了也没意义，
  // 反而多花一次模型调用。
  const groups = new Map()
  for (const c of all) {
    const k = String(c.name || '').trim()
    if (!k) continue
    if (!groups.has(k)) groups.set(k, [])
    groups.get(k).push(c)
  }
  const targets = [...groups.entries()].filter(([, arr]) => arr.length > 1)

  const only = Array.isArray(onlyIds) && onlyIds.length ? new Set(onlyIds.map(String)) : null
  const results = []
  let done = 0
  let failed = 0
  let skipped = 0

  for (const [gi, [name, arr]] of targets.entries()) {
    // 软取消：这一组做完就停。
    if (softCancel) break
    // 组内按「默认形态优先」排序：锚要从默认形态来
    const ordered = [...arr].sort((a, b) => {
      const af = String(a.form || a.formLabel || '').trim() ? 1 : 0
      const bf = String(b.form || b.formLabel || '').trim() ? 1 : 0
      return af - bf
    })
    const def = ordered[0]
    let sharedIdentityEn = String(def.identityEn || '').trim()
    let sharedIdentity = String(def.identity || '').trim()
    // 三段式的共享脸锚：拆过的卡直接用，没拆过就从 identityEn 拆出来
    const defParts = splitAnchorParts(sharedIdentityEn)
    let sharedFaceEn = String(def.faceEn || defParts.faceEn || '').trim()
    let sharedFace = String(def.face || '').trim()

    onProgress?.({
      phase: 'migrate',
      message: `正在拆分「${name}」的 ${ordered.length} 个形态（${gi + 1}/${targets.length}）`,
      index: gi,
      total: targets.length,
    })

    for (const ch of ordered) {
      if (only && !only.has(String(ch.id))) { skipped += 1; continue }
      const hasAnchor = Boolean(String(ch.identityEn || '').trim())
      // 故意换脸的形态不参与共享，也不该被塞一个共享锚进去
      if (hasAnchor && !force) { skipped += 1; continue }
      const hasAnyLook = Boolean(String(ch.lookEn || ch.appearance || ch.look || '').trim())
      if (!hasAnyLook) { skipped += 1; continue }

      try {
        const raw = await callJson(
          promptSplitFormIdentity({
            character: ch,
            styleId: p.style,
            // 组内已经有锚（默认形态已经拆好了）→ 锁死，只让它写形态增量
            sharedIdentityEn: ch.id === def.id ? '' : sharedIdentityEn,
            sharedIdentity: ch.id === def.id ? '' : sharedIdentity,
          }),
          { signal, temperature: 0.4 },
        )
        const out = Array.isArray(raw) ? raw[0] : raw
        if (!out || typeof out !== 'object') throw new Error('模型没返回拆分结果')

        // 模型可能只给了 identityEn（没按三段式写）：拆一次兜底
        const outParts = splitAnchorParts(out.identityEn)
        const outFaceEn = String(out.faceEn || outParts.faceEn || '').trim()
        const outFace = String(out.face || '').trim()
        const outFrameEn = String(out.frameEn || '').trim()
        const outFrame = String(out.frame || '').trim()

        // 默认形态产出的脸锚，成为整组的锚
        if (ch.id === def.id) {
          sharedFaceEn = outFaceEn || sharedFaceEn
          sharedFace = outFace || sharedFace
          sharedIdentity = String(out.identity || '').trim() || sharedIdentity
        }
        const faceEn = ch.id === def.id ? (outFaceEn || sharedFaceEn) : (sharedFaceEn || outFaceEn)
        const face = ch.id === def.id ? (outFace || sharedFace) : (sharedFace || outFace)
        // 骨架是形态级的：锁脸只锁脸，frame 各写各的
        const frameEn = outFrameEn
        const frame = outFrame

        ch.faceEn = faceEn
        ch.face = face
        ch.frameEn = frameEn
        ch.frame = frame
        ch.identityEn = joinAnchor(faceEn, frameEn)
        ch.identity = [face, frame].filter(Boolean).join('；')
        ch.formDeltaEn = String(out.formDeltaEn || '').trim()
        ch.formDelta = String(out.formDelta || '').trim()
        ch.identityFrom = ch.id === def.id ? '' : def.id

        const segProblems = checkSegments(ch)
        if (segProblems.length) {
          onProgress?.({ phase: 'migrate', message: `「${ch.name}${ch.form ? '·' + ch.form : ''}」分段有问题：${segProblems.join('；')}` })
        }

        // 整组的锚统一成一份（逐字相同才有意义）
        if (!ch.identityFrom) for (const c of ordered) {
          if (c.id === ch.id || c.keepFace === false) continue
          c.face = face
          c.faceEn = faceEn
          c.identity = ch.identity
          c.identityEn = ch.identityEn
          c.identityFrom = ch.id
        }

        done += 1
        results.push({ id: ch.id, name: ch.name, form: ch.form || '', ok: true })
      } catch (e) {
        failed += 1
        results.push({ id: ch.id, name: ch.name, form: ch.form || '', ok: false, error: String(e.message).slice(0, 200) })
      }
    }
    // 每组拆完就落一次盘：拆到一半取消/断网时，已拆好的不会白费
    p.stage = p.stage === 'idea' ? 'characters' : p.stage
    await writeProject(normalizeProject(p))
  }

  onProgress?.({ phase: 'migrate', message: `拆分完成：${done} 张成功，${skipped} 张跳过，${failed} 张失败` })
  return { results, done, failed, skipped, groups: targets.length }
}

// ---------------------------------------------------------------- 一键优化（后处理，非重生图）
/**
 * 「一键优化」单张：把一张已落盘的图（角色 full / showcase 或分镜 image）送本地
 * ComfyUI 过 2 倍放大 + 轻度锐化，结果作为该卡的新版本写回。
 *
 * 不重新生图、不调文本/视频模型、不花额度；旧版本挪进 versions/ 留着可回退。
 * 串行由渲染层控制（一次一张），这里单张失败就抛，上层记清单继续下一张。
 */
export async function optimizeOneImage(projectId, target, { signal } = {}) {
  const p = await readProject(projectId)
  const t = target || {}
  let card, srcRel, dir, stem, keepAs

  if (t.kind === 'character') {
    const ch = (p.characters || []).find((c) => c.id === t.characterId)
    if (!ch) throw new Error(`没有这个角色：${t.characterId}`)
    const view = String(t.view || '')
    if (view !== 'full' && view !== 'showcase') throw new Error(`不认识的角色视图：${view || '空'}`)
    ch.views = ch.views || {}
    if (!ch.views[view] || typeof ch.views[view] !== 'object') ch.views[view] = emptyCard()
    card = ch.views[view]
    srcRel = currentFile(card)
    dir = subDirIn(p.id, 'characters', characterGroupOf(ch))
    stem = `${t.characterId}-${view}`
    keepAs = `${t.characterId}-${view}`
  } else if (t.kind === 'shot') {
    const shot = (p.shots || []).find((s) => s.id === t.shotId)
    if (!shot) throw new Error(`没有这一镜：${t.shotId}`)
    if (!shot.image || typeof shot.image !== 'object') shot.image = emptyCard()
    card = shot.image
    srcRel = currentFile(card)
    dir = subDirIn(p.id, 'images', chapterGroupOf(p, shot))
    stem = String(t.shotId)
    keepAs = String(t.shotId)
  } else {
    throw new Error(`不认识的一键优化目标：${t.kind || '空'}`)
  }

  if (!srcRel) throw new Error('这张卡还没有图，先出一张再优化')
  const srcAbs = path.join(projectPath(p.id), srcRel)

  // 后处理固定走本机 ComfyUI：跟「当前选了哪个生图模型」无关，也不花额度。
  const cfg = loadConfig()
  const activeId = String(cfg.image?.active || '')
  const active = cfg.image?.providers?.[activeId]
  const comfy = (active && active.kind === 'comfyui') ? active : cfg.image?.providers?.comfyui
  if (!comfy || comfy.kind !== 'comfyui') throw new Error('没配置本地 ComfyUI 生图通道，一键优化用不了')
  let base = String(comfy.baseUrl || '')
  while (base.endsWith('/')) base = base.slice(0, -1)
  if (!base) throw new Error('本地 ComfyUI 没填 baseUrl')

  const res = await enhanceImageViaComfy(base, srcAbs, signal)
  const ext = res.ext || 'png'

  // 落盘顺序照抄 generateCharacterShowcase / importCharacterImage：
  // 先写新文件 → archiveOldVersions 把旧版挪进 versions/ → pushFileVersion 推成 current → 写 project。
  const maxN = (card.versions ?? []).reduce((m, v) => Math.max(m, Number(v.n) || 0), 0)
  const n = maxN + 1
  let file = path.join(dir, `${stem}-v${n}.${ext}`)
  file = await writeNoClobber(file, res.buffer)

  const type = t.kind === 'character' ? 'character' : 'image'
  await archiveOldVersions(p, keepAs, type, card)
  const entry = {
    file: rel(projectPath(p.id), file),
    meta: { source: 'one-click-enhance', from: srcRel, pipeline: 'ImageScaleBy2x+ImageSharpen' },
  }
  if (t.kind === 'character') entry.view = String(t.view)
  pushFileVersion(card, entry)

  await writeProject(normalizeProject(p))
  return { file: rel(projectPath(p.id), file), n, kind: t.kind, label: t.characterId || t.shotId }
}
