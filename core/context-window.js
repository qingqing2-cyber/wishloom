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

/**
 * 模型名 → 原生窗口（token）。新模型加这里就行，不用动别处。
 * 2026-12-24 扩充：聚合网关的模型名常带 `渠道/模型` 前缀（如
 * `sensenova-token-plan/deepseek-flash`），所以下面匹配时会连「最后一段」一起试。
 */
const MODEL_WINDOWS = [
  [/^deepseek[-_/ ]?(r1|reasoner)/i, 65536],
  [/^deepseek[-_. ]?(v3\.2|v4|flash)/i, 1048576],
  [/^deepseek/i, 65536],
  [/^(kimi|moonshot)/i, 262144],
  [/^qwen[-_/ ]?long/i, 1048576],
  [/^qwen[-_/ ]?(max|plus|turbo)/i, 131072],
  [/^qwen3[-_/ ]?8b/i, 32768],
  [/^qwen/i, 131072],
  [/^glm[-_/ ]?4[-_. ]?long/i, 1048576],
  [/^glm[-_/ ]?4/i, 131072],
  [/^glm[-_/ ]?5/i, 200000],
  [/^(claude|anthropic)/i, 200000],
  // OpenMinds GPT-6.1 Sol 报错回传的服务端硬上限是 320k token。
  // 接受 `open-minds/gpt-6.1-sol`、WorkBuddy 的裸别名及 `[1m]` 展示后缀；
  // 该后缀不是这个路由的真实容量。
  [/^(?:.*\/)?gpt[-_]?6\.1[-_]sol(?:\[[^\]]+\])?$/i, 320000],
  [/^gpt[-_]?4/i, 128000],
  [/^gpt[-_]?5/i, 256000],
  [/^gemini[-_/ ]?2/i, 1048576],
  [/^gemini/i, 1000000],
  [/^step[-_]?3/i, 256000],
  [/^o[134]/i, 200000],
  [/^doubao[-_/ ]?seed/i, 256000],
  [/^doubao/i, 128000],
  [/^minimax[-_/ ]?(m1|m2|m3)/i, 1048576],
  [/^abab/i, 128000],
  [/^ernie[-_/ ]?(4|5)/i, 131072],
  [/^hy[-_]?4/i, 256000],
  [/^grok[-_]?4/i, 256000],
  [/^llama[-_]?3[-_.]?3/i, 131072],
  [/^nemotron[-_. ]?3/i, 1048576],
  [/^gemma[-_]?[34]/i, 131072],
  [/^sensenova[-_. ]?u1/i, 131072],
]

/** 取模型名最后一段：`sensenova-token-plan/deepseek-flash` → `deepseek-flash`。 */
function modelBases(model) {
  const raw = String(model || '').trim()
  const out = [raw]
  for (const sep of ['/', ':']) {
    const i = raw.lastIndexOf(sep)
    if (i >= 0 && i < raw.length - 1) out.push(raw.slice(i + 1))
  }
  return out
}

/** 读模型的原生窗口（token）。不读用户覆盖值，给滑杆定上限用。 */
export function nativeWindowOf(llm) {
  for (const name of modelBases(llm?.model)) {
    for (const [re, n] of MODEL_WINDOWS) if (re.test(name)) return n
  }
  return 128000
}

/** 这个通道的窗口数字是从哪儿来的：滑杆记的 / 通道填的 / 服务商报的 / 按名字猜的。 */
export function windowSourceOf(llm) {
  const perModel = Number(llm?.modelContext)
  if (Number.isFinite(perModel) && perModel >= 4096) return 'model'
  for (const k of ['context', 'contextWindow', 'numCtx']) {
    const n = Number(llm?.[k])
    if (Number.isFinite(n) && n >= 4096) return 'channel'
  }
  const reported = Number(llm?.reportedContext)
  if (Number.isFinite(reported) && reported >= 4096) return 'reported'
  return 'guess'
}

export function windowOf(llm) {
  // 1) 滑杆按模型存下的容量（最贴合「我选的这个模型到底多大」）
  const perModel = Number(llm?.modelContext)
  if (Number.isFinite(perModel) && perModel >= 4096) return Math.floor(perModel)
  // 2) 通道上手填的窗口
  for (const k of ['context', 'contextWindow', 'numCtx']) {
    const n = Number(llm?.[k])
    if (Number.isFinite(n) && n >= 4096) return Math.floor(n)
  }
  // 3) 服务商 / 网关在 /models 里报的窗口（探活带回来的，比猜准）
  const reported = Number(llm?.reportedContext)
  if (Number.isFinite(reported) && reported >= 4096) return Math.floor(reported)
  // 4) 按模型名猜
  return nativeWindowOf(llm)
}

/**
 * 上下文容量滑杆的档位（2026-12-24）：一组常用容量 + 这个模型的原生值 + 用户已设值。
 * 用离散档位而不是连续刻度，滑到哪儿都是一个「说得出口的容量」（128000 而不是 126976）。
 * 名字对不上表的模型（聚合网关一堆这种）默认值只能猜，所以档位一律给到 1M：
 * 用户知道自己模型有多大，滑一下就能纠正，纠正按模型记住。
 */
export const WINDOW_STOPS = [
  8192, 16384, 32768, 65536, 98304, 131072, 163840, 196608,
  262144, 327680, 393216, 524288, 786432, 1048576, 2097152,
]

export function windowRangeOf(llm) {
  const native = nativeWindowOf(llm)
  const current = windowOf(llm)
  const source = windowSourceOf(llm)
  const ceiling = Math.max(native, current, 1048576)
  const set = new Set(WINDOW_STOPS.filter((n) => n <= ceiling))
  set.add(native)
  set.add(current)
  const stops = [...set].sort((a, b) => a - b)
  return {
    stops,
    min: stops[0],
    max: stops[stops.length - 1],
    current,
    native,
    source,
    // 只有「按名字猜」才提示去滑一下纠正；滑杆记的、通道填的、服务商报的都是确定值
    guessed: source === 'guess',
  }
}

/**
 * 历史预算（字符）：窗口的 45%，留余量给系统提示、工具表、本轮输出。
 *
 * 上限 CHARS_CAP 与 buildWireMessages 的 WIRE_HARD_CHARS 对齐。
 * 2026-12-26 从 6 万提到 **12 万**：实测车道任务「读 28 章章纲（≈7 万字）+ 关系网全量（1.5 万字）」
 * 本身超过 5.1 万压缩预算 → 每读几章就被折走 → 模型以为没读过又重读，永远到不了写库；
 * 而当前模型窗口 1,048,576 token（≈260 万字符），12 万字符仅约 4.8 万 token，
 * 对 128k 小窗口（≈32 万字符）也留足系统提示与输出余量。
 * 注意：这里只决定「何时压缩 / 一次能带多少历史」，不代表每轮都发满——历史小的时候照旧很小。
 */
export const CHARS_CAP = 120000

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
 * 2026-12-26 由 30000 降到 12000：本地压力预算约 5.1 万字，单条明细 2–3 万字（list_chapters /
 * list_characters）两三次就能吃光预算、刚读就被压缩折走 → 模型重读 → 再压（实测压缩死亡螺旋）。
 * 1.2 万以上存盘给 2400 字预览 + tool_read 存档 id，全文仍能取回，不是丢内容。
 */
export const TOOL_SPILL_CHARS = 12000

/** 折叠后留在 feed 里的开头预览长度。 */
export const TOOL_PREVIEW_CHARS = 2400
