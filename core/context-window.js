/**
 * 上下文窗口预算 —— 对齐 DSH 里 billion-context 的两层触发。
 *
 * 为什么单独一个文件：窗口是「模型属性」，预算是「字符属性」，两边都别散在
 * Agent 主循环里。compact 只管压缩动作，这里只管「什么时候该压、多大算够」。
 *
 * 三层来源（和 billion-context 的 `compress.modelContextLimit` 同口径）：
 *   1. 用户在通道配置里显式填的 `context` / `contextWindow` / `numCtx`；
 *   2. 内置模型表（按 model 名前缀匹配）；
 *   3. 兜底 128000 token。
 *
 * 字符换算：中文约 1.5 字符/token，英文/JSON 约 3.5 字符/token。
 * 工具 feed 是 JSON，取 2.5 折中，宁可少算一点也别把窗口撑爆。
 */

/** 每 token 折算多少字符（混合中文 + JSON 的保守值）。 */
export const CHARS_PER_TOKEN = 2.5

/** 模型名 → 原生窗口（token）。新模型加这里就行，不用动别处。 */
const MODEL_WINDOWS = [
  [/^deepseek[-_/ ]?(r1|reasoner)/i, 65536],
  [/^deepseek/i, 65536],
  [/^(kimi|moonshot)/i, 200000],
  [/^qwen[-_/ ]?(max|plus|turbo|long)/i, 131072],
  [/^qwen3[-_/ ]?8b/i, 32768],
  [/^glm[-_/ ]?4/i, 131072],
  [/^glm[-_/ ]?5/i, 200000],
  [/^(claude|anthropic)/i, 200000],
  // OpenMinds GPT-6.1 Sol 报错回传的服务端硬上限是 320k token。
  // 接受 `open-minds/gpt-6.1-sol`、WorkBuddy 的裸别名及 `[1m]` 展示后缀；
  // 该后缀不是这个路由的真实上下文容量。
  [/^(?:.*\/)?gpt[-_]?6\.1[-_]sol(?:\[[^\]]+\])?$/i, 320000],
  [/^gpt[-_]?4/i, 128000],
  [/^gpt[-_]?5/i, 256000],
  [/^gemini/i, 1000000],
  [/^step[-_]?3/i, 256000],
  [/^o[134]/i, 200000],
]

/** 读模型的原生窗口（token）。 */
export function windowOf(llm) {
  for (const k of ['context', 'contextWindow', 'numCtx']) {
    const n = Number(llm?.[k])
    if (Number.isFinite(n) && n >= 4096) return Math.floor(n)
  }
  const model = String(llm?.model || '')
  for (const [re, n] of MODEL_WINDOWS) if (re.test(model)) return n
  return 128000
}

/**
 * 历史预算（字符）：窗口的 45%，留余量给系统提示、工具表、本轮输出。
 *
 * 上限 CHARS_CAP：窗口 128000 时这里算出来是 14.4 万字符 —— 但 Agent 真正发出去的
 * 只有 buildWireMessages 的 budget（默认 6 万字符），历史永远到不了 14 万。
 * 结果就是「压缩层配好了、逻辑也对，却一次都没触发」（实测 2026-12-08：主对话 60 条
 * 7.9 万字符、子任务车道 60 条 19.9 万字符，.agent-compact.json 都不存在）。
 * 所以两者取小：既尊重小窗口，也不让预算超过真正会被发出的体积。
 */
export const CHARS_CAP = 60000

export function budgetChars(llm) {
  const byWindow = Math.floor(windowOf(llm) * CHARS_PER_TOKEN * 0.45)
  return Math.min(CHARS_CAP, byWindow)
}

/**
 * 增长层步长（字符）：距上次压缩涨了这么多就再压一次。
 *
 * 同理封顶 2.4 万：DEFAULT_BUDGET 是 4 万，步长要是 11 万，压力层先到 4 万、
 * 增长层永远追不上 —— 只剩「到 4 万才压」一条腿在走。
 */
export const GROWTH_CAP = 24000

export function growthChars(llm) {
  const byWindow = Math.floor(windowOf(llm) * CHARS_PER_TOKEN * 0.35)
  return Math.min(GROWTH_CAP, byWindow)
}

/**
 * 工具明细超过这个字符数才折进存档（对应 CCR 的「大工具输出」）。
 * 30000 字符 ≈ 12000 token，实测设置页 config 明细 14000 字符能完整过。
 */
export const TOOL_SPILL_CHARS = 30000

/** 折叠后留在 feed 里的开头预览长度。 */
export const TOOL_PREVIEW_CHARS = 2400
