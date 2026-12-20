export const MAX_CHAPTER_REWRITES = 3

/** 给模型的拒稿反馈。字数按去空白后的字符数计，与手稿统计同口径。 */
export function chapterLengthRetryFeedback({ actual, target, missing, rewrite }) {
  return [
    '【系统字数兜底：上一稿不合格，未保存】',
    `上一稿去空白后 ${actual} 字，少于目标 ${target} 字，还差 ${missing} 字。`,
    `请重写整章正文，去空白后至少 ${target} 字；保留章纲、已定设定与人物逻辑，避免重复句和无意义填充，不要补造未给出的设定。`,
    `这是第 ${rewrite} 次退回。只输出完整正文，不要解释。`,
  ].join('\n')
}

/**
 * Agent 线的字数退回反馈（2026-12-18，A12）。
 *
 * 纯文本线的「只输出完整正文，不要解释。」不能给 Agent 用：那一轮期望的是
 * `{"tool":"write_manuscript","args":{...}}` 这样的 JSON 动作，模型照纯文本提示
 * 直接吐正文会被当成普通回复收工，字数重试闭环当场断掉、正文也没落库。
 */
export function chapterLengthAgentRetryFeedback({ actual, target, missing, rewrite }) {
  return [
    '【系统字数兜底：上一稿不合格，未保存】',
    `上一稿去空白后 ${actual} 字，少于目标 ${target} 字，还差 ${missing} 字。`,
    `请重写整章正文，去空白后至少 ${target} 字；保留章纲、已定设定与人物逻辑，避免重复句和无意义填充，不要补造未给出的设定。`,
    `这是第 ${rewrite} 次退回。下一轮仍要按 JSON 动作协议提交：用 write_manuscript 工具整章重写，只输出一个合法 JSON 对象（例如 {"thought":"重写并补足字数","tool":"write_manuscript","args":{"chapter":"章节ID","text":"完整正文"}}），不要把正文直接输出在 JSON 之外。`,
  ].join('\n')
}

/**
 * 反复请求模型，直到正文达到硬性下限；耗尽预算时抛错，调用方尚未落库。
 * maxRewrites 是初次生成之后的重写次数，硬上限为 3，避免无界模型调用。
 */
export async function generateChapterAtLeastTarget({ target, generate, countChars, maxRewrites = MAX_CHAPTER_REWRITES } = {}) {
  const floor = Math.max(0, Math.floor(Number(target) || 0))
  if (!floor) throw new Error('章节目标字数无效，无法校验模型正文')
  if (typeof generate !== 'function' || typeof countChars !== 'function') {
    throw new TypeError('章节字数兜底缺少 generate 或 countChars')
  }

  const rewrites = Math.max(0, Math.min(MAX_CHAPTER_REWRITES, Math.floor(Number(maxRewrites) || 0)))
  let feedback = ''
  let last = { text: '', chars: 0, missing: floor }

  for (let attempt = 0; attempt <= rewrites; attempt++) {
    const raw = await generate({ attempt: attempt + 1, rewrite: attempt, feedback })
    const result = typeof raw === 'string' ? { text: raw } : (raw || {})
    const text = String(result.text ?? '').trim()
    const chars = countChars(text)
    const missing = Math.max(0, floor - chars)
    if (chars >= floor) return { ...result, text, chars, target: floor, rewritesUsed: attempt }

    last = { text, chars, missing }
    if (attempt === rewrites) break
    feedback = chapterLengthRetryFeedback({ actual: last.chars, target: floor, missing: last.missing, rewrite: attempt + 1 })
  }

  throw new Error(
    `章节字数校验未通过：已请求模型 ${rewrites + 1} 次，最后一稿去空白后 ${last.chars} 字，` +
    `目标至少 ${floor} 字，还差 ${last.missing} 字。系统已拒绝保存，请重试或调整目标字数。`,
  )
}
