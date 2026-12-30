/**
 * Agent 续跑 / 一句话进度 —— 把「24 步到顶」改成「接着往下做，别重头再来」。
 *
 * 用户 m04167 贴图原文：「上一轮 24 步到顶了。接着往下做，别重头再来；
 * 能一句话说清进度继续说。」m04169 追问「我软件里这个 Agent 为什么一次只能做 24 步，
 * 可以解决吗」。旧代码 core/agent/index.js 把 MAX_STEPS 写死成常量，到顶就丢一句
 * 「先歇一下等人来说接着来」—— 人说了，它又从原项目上下文重新推一遍，像重头再来。
 *
 * 这里全是纯函数，不读项目、不写盘、不调模型，专门给 index.js 组装：
 *   - normalizeLimits()     步数/自动续跑参数，设置页优先、环境变量兜底、默认 200 步 + 续跑开。
 *   - parseAgentAction()    兼容模型随手回的 progress / set_progress，不再把它当未知工具。
 *   - summarizeProgress()   到顶时基于**同一份 history** 写一句人话进度。
 *   - shouldAutoContinue()  只在「步数到顶」时接上；need-confirm / stuck / done 都不续。
 *   - continuationPrompt()  下一轮提示词明确带进度，禁止重头再来。
 *   - progressTextForStatus() 状态栏只占一行。
 *
 * 零模型、零网络、零余额。写进 project.agent.progress 的动作由 index.js 做，
 * 本模块只产数据。
 */

const s = (v) => (v == null ? '' : String(v))
const clip = (v, n = 80) => {
  const t = s(v).replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}
const int = (v, fallback) => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.trunc(n) : fallback
}
const clamp = (v, min, max) => Math.max(min, Math.min(max, v))
const bool = (v, fallback) => {
  if (v == null || v === '') return fallback
  if (typeof v === 'string') {
    const t = v.trim().toLowerCase()
    if (['0', 'false', 'off', 'no', 'n', '关', '否'].includes(t)) return false
    if (['1', 'true', 'on', 'yes', 'y', '开', '是'].includes(t)) return true
    return fallback
  }
  return Boolean(v)
}

/**
 * 步数上限的语义：**0 = 不限**（用户 m16609 明确要求「把 200 步上限关了，改成无限的」）。
 *
 * 为什么用 0 而不是 Infinity：这个值会落进 userdata/config.json，JSON 存不下 Infinity
 * （会变成 null）。所以配置里一律存数字，0 当哨兵，运行时再换成 Infinity —— 见
 * core/agent/index.js 的 runOneLoop。
 *
 * 真正的刹车不是步数，是 runOneLoop 里那两个计数器（noOk 连续失败、sameKey 原地打转）
 * 和每步的模型预算。步数上限本来就只是保险丝，现在把保险丝摘了。
 */
export const DEFAULT_LIMITS = Object.freeze({
  maxSteps: 0,
  // 0 = 不限（默认）。想给自己设一个单轮工具调用预算，在「续跑设置」里填正数。
  maxToolCalls: 0,
  autoContinue: true,
  autoContinueRounds: 2,
})

/**
 * 配置优先于环境变量；环境变量只当应急覆盖。
 * cfg 形如 loadConfig() 的返回：{ agent: { maxSteps, autoContinue, autoContinueRounds } }。
 */
export function normalizeLimits(cfg, env = process.env) {
  const a = cfg && typeof cfg === 'object' && cfg.agent && typeof cfg.agent === 'object' ? cfg.agent : {}
  const e = env && typeof env === 'object' ? env : {}
  const pick = (key, envKey, fallback) => {
    if (a[key] !== undefined && a[key] !== null && a[key] !== '') return a[key]
    if (e[envKey] !== undefined && e[envKey] !== null && e[envKey] !== '') return e[envKey]
    return fallback
  }
  // maxSteps：0 或负数 = 不限（原样保留，不夹到下限 8）；正数才夹 8..2000。
  // 旧行为把 0 也夹成 8，等于「想关掉上限反而变成最少步数」，这里必须分开处理。
  const rawSteps = int(pick('maxSteps', 'MANJU_AGENT_MAX_STEPS', DEFAULT_LIMITS.maxSteps), DEFAULT_LIMITS.maxSteps)
  const rawToolCalls = int(pick('maxToolCalls', 'MANJU_AGENT_MAX_TOOL_CALLS', DEFAULT_LIMITS.maxToolCalls), DEFAULT_LIMITS.maxToolCalls)
  return {
    maxSteps: rawSteps <= 0 ? 0 : clamp(rawSteps, 8, 2000),
    // 0 = unlimited (as requested); positive values are configurable, without a low product-imposed ceiling.
    maxToolCalls: rawToolCalls <= 0 ? 0 : Math.min(rawToolCalls, Number.MAX_SAFE_INTEGER),
    autoContinue: bool(pick('autoContinue', 'MANJU_AGENT_AUTO_CONTINUE', DEFAULT_LIMITS.autoContinue), DEFAULT_LIMITS.autoContinue),
    autoContinueRounds: clamp(int(pick('autoContinueRounds', 'MANJU_AGENT_AUTO_CONTINUE_ROUNDS', DEFAULT_LIMITS.autoContinueRounds), DEFAULT_LIMITS.autoContinueRounds), 0, 10),
  }
}

/** 容忍 ```json 围栏、前后废话；抠不出来返回 null。 */
function looseJson(text) {
  let raw = s(text).trim()
  if (!raw) return null
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) raw = fence[1].trim()
  try { return JSON.parse(raw) } catch { /* 接着剥壳 */ }
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try { return JSON.parse(raw.slice(start, end + 1)) } catch { /* 不是 JSON */ }
  }
  return null
}

/**
 * 截断但**不压空白**。
 *
 * clip() 会把连续空白压成一个空格，那是给「一行摘要」用的。选项文字不一样：
 * 它是要当成用户下一句话发出去的，压掉换行就等于替人改了话。
 */
const cut = (v, n) => {
  const t = s(v)
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/** 选项上限。超过六个人根本不会读完，反而更难选。 */
const MAX_OPTIONS = 6

/**
 * 把模型给的 options 规整成界面能直接画的样子。
 *
 * 为什么要在协议里加这个字段：模型本来就爱在回复里写「A. 这样做 / B. 那样做，
 * 你说 A 还是 B」。用户只能自己敲「A」回过去 —— 看着像能选，其实不能。
 * 真做成按钮，得让它**说出选项和对应的话**，而不是让前端去正则猜哪几行是选项
 * （猜错一次就把正文当成了按钮）。
 *
 * 三种写法都收：
 *   "改A"                                  → 纯字符串，label 和 text 都是它
 *   {label:"A. 挪到前面", text:"按 A 改"}   → 标准形状
 *   {name:"A", detail:"只调语序"}           → 名字/说明的别名
 */
function normalizeOptions(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const it of raw.slice(0, MAX_OPTIONS)) {
    if (it == null) continue
    if (typeof it === 'string') {
      const t = cut(it, 80).trim()
      if (t) out.push({ label: t, text: t, detail: '' })
      continue
    }
    if (typeof it !== 'object' || Array.isArray(it)) continue
    const label = cut(it.label ?? it.name ?? it.title ?? it.text, 80).trim()
    // text 是点下去要发出去的那句话。没给就用 label —— 大多数时候它们本来就一样。
    const text = cut(it.text ?? it.value ?? it.say ?? it.label ?? it.name ?? it.title, 600).trim()
    if (!label || !text) continue
    out.push({ label, text, detail: cut(it.detail ?? it.note ?? it.why ?? '', 240).trim() })
  }
  return out
}

// 2026-12-25：成员模型的新说法（「运行环境未提供这些工具 / 被工具环境阻塞 /
// 没有可调用的许愿台 JSON 动作接口 / 工具检索只返回了 AgentStop」）也要认出来，
// 否则纠偏不触发，成员就把「我不会调」当成最终结论交回去了。
const NO_TOOL_INTERFACE_CLAIM = new RegExp([
  '(?:没有|未提供|未开放|未接入|缺少|无)\\s*(?:(?:提供|实际|真正|任何)\\s*)*(?:(?:可调用|可以调用|能调用|可用)(?:的)?\\s*工具(?:接口|通道)?|工具(?:接口|通道))',
  '(?:当前|本)?\\s*(?:运行环境|会话|接口|工具环境)\\s*(?:未提供|没有提供|没有|缺少|阻塞|受限|检索不到|找不到).{0,150}(?:工具|接口|动作通道)',
  '(?:没有|未提供|缺少|找不到).{0,12}(?:可调用|可以调用|可用)的.{0,80}(?:工具|接口|动作通道)',
  '工具检索.{0,16}(?:只|仅).{0,8}(?:返回|有|找到)',
  '(?:未|没有)(?:找到|检索到).{0,12}任务必需',
].join('|'), 'i')
const CANNOT_WRITE_CLAIM = /(?:无法|不能够|不能|没法)\s*(?:(?:直接|实际|执行|完成|进行|开展)\s*)*(?:写入|保存|覆盖|机检|体检|进度登记)|(?:未|尚未|没有)\s*(?:(?:实际|真正)\s*)?(?:执行|调用|写入|保存|改稿|修改|取回|读取|核验|核对|进度登记)/i

/** 这段话是不是在同时声明「没有工具接口」和「没法写入/没执行」——纠偏只认这种组合。 */
export function claimsWriteBlocked(text) {
  const raw = String(text || '')
  return NO_TOOL_INTERFACE_CLAIM.test(raw) && CANNOT_WRITE_CLAIM.test(raw)
}

/**
 * 只纠正与实时工具表矛盾的「没有工具接口/通道、实际没执行」声明，最多重试一次。
 *
 * 2026-12-25 实测事故（《神烦》C115）：成员已经 write_manuscript 成功、audit 也过了，
 * 收尾时又复述了一句「本轮没有实际执行写入」——纠偏第二次命中，旧规则直接以
 * 「本轮未执行写入」收工，主理人据此判「没落库、未验收」，而磁盘上早就是新稿了。
 * 所以这里加一条硬前提：**本轮已经真写过正文就一律放行**，不再拿一句声明当结论。
 */
export function unavailableWriteClaimDisposition(
  text,
  writeToolAvailable,
  retryCount = 0,
  { wroteThisRun = false } = {},
) {
  if (writeToolAvailable !== true) return 'none'
  if (wroteThisRun === true) return 'none'
  if (!claimsWriteBlocked(text)) return 'none'
  return Number(retryCount) > 0 ? 'stop' : 'retry'
}

/**
 * 解析模型动作。比旧 parseAction 多三件事：
 *   ① 保留 progress 字段（字符串或对象都行）
 *   ② set_progress / progress 这类内部动作转成「只记进度」，不喂给 toolByName
 *   ③ 保留 options —— 要人做选择时，把选项一起给出来，界面上就能真点
 */
/**
 * 动作里「工具名」可能用的字段。
 *
 * 2026-12-25 用户手机端报障：group 路由组里不同上游各有各的方言 ——
 *   {"action":"read_manuscript","chapter":"C115"}
 *   {"tool":"read_manuscript","parameters":{"chapter":"C115"}}
 *   {"tool":"read_manuscript","params":{...}} / {"arguments":{...}}
 * 旧解析只认 tool + args，结果工具名/参数被静默丢掉：read_manuscript 走「不传章节 =
 * 第一章」的默认，成员读回来是 C03，以为工具没挂载就收工了。这里把方言收成一件事。
 */
const TOOL_FIELDS = ['tool', 'action', 'tool_name', 'toolName']
const ARG_FIELDS = ['args', 'parameters', 'params', 'arguments', 'input']
const ACTION_RESERVED = new Set([...TOOL_FIELDS, 'function', ...ARG_FIELDS, 'reply', 'thought', 'done', 'progress', 'options'])

/** 从动作对象里取工具名（含 OpenAI 风格的 function.name）。 */
function actionToolOf(obj) {
  for (const k of TOOL_FIELDS) {
    const v = obj?.[k]
    if (v != null && s(v).trim()) return s(v).trim()
  }
  if (typeof obj?.function === 'string' && obj.function.trim()) return obj.function.trim()
  const fn = obj?.function && typeof obj.function === 'object' && !Array.isArray(obj.function) ? obj.function : null
  if (fn && s(fn.name).trim()) return s(fn.name).trim()
  return ''
}

/** 取参数对象：args / parameters / params / arguments / input，以及顶层散参数。 */
function actionArgsOf(obj) {
  let raw = null
  for (const k of ARG_FIELDS) {
    if (obj?.[k] != null) { raw = obj[k]; break }
  }
  if (raw == null) {
    const fn = obj?.function && typeof obj.function === 'object' && !Array.isArray(obj.function) ? obj.function : null
    if (fn?.arguments != null) raw = fn.arguments
  }
  let args = {}
  if (typeof raw === 'string') {
    const parsed = looseJson(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = { ...parsed }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    args = { ...raw }
  }
  // 顶层散落的参数（模型常把 chapter/text 直接放在 action 旁边）：并进来，绝不静默丢
  for (const [k, v] of Object.entries(obj || {})) {
    if (ACTION_RESERVED.has(k)) continue
    if (args[k] === undefined) args[k] = v
  }
  return args
}

export function parseAgentAction(text) {
  const obj = looseJson(text)
  if (agentActionIssue(text)) return null
  let tool = actionToolOf(obj)
  const args = actionArgsOf(obj)
  const reply = typeof obj.reply === 'string' ? obj.reply : ''
  const thought = typeof obj.thought === 'string' ? obj.thought : ''
  const done = Boolean(obj.done)
  let progress = obj.progress != null ? obj.progress : null
  const options = normalizeOptions(obj.options)

  if (['set_progress', 'progress', 'record_progress'].includes(tool)) {
    progress = { ...args }
    tool = ''
  }
  // 只有选项、没有话，也算一次有效回复：界面会照着画按钮。
  if (!tool && !reply && !thought && !done && progress == null && !options.length) return null
  return {
    tool,
    args,
    reply,
    thought,
    done,
    progress,
    options,
  }
}

export function agentActionIssue(text) {
  const obj = looseJson(text)
  if (obj == null) return { code: 'invalid_json', message: 'JSON 语法不完整或引号、逗号写错', hint: '下一条只输出一个完整 JSON 对象；长内容拆成多次工具调用。' }
  if (typeof obj !== 'object' || Array.isArray(obj)) return { code: 'invalid_object', message: '动作必须是 JSON 对象', hint: '不要输出数组或字符串作为整个动作。' }
  for (const field of [...TOOL_FIELDS, 'reply', 'thought']) {
    if (obj[field] != null && typeof obj[field] !== 'string') return { code: 'invalid_field', message: `${field} 必须是字符串`, hint: `把 ${field} 改成字符串，并仅保留本次动作需要的字段。` }
  }
  for (const field of ARG_FIELDS) {
    if (obj[field] == null) continue
    // arguments 允许是 JSON 字符串（OpenAI 风格），其余必须是对象
    if (field === 'arguments' && typeof obj[field] === 'string') continue
    if (typeof obj[field] !== 'object' || Array.isArray(obj[field])) {
      return { code: 'invalid_args', message: `${field} 必须是 JSON 对象`, hint: '把参数直接放在 args 对象里，不要再编码成字符串或数组。' }
    }
  }
  if (obj.done != null && typeof obj.done !== 'boolean') return { code: 'invalid_done', message: 'done 必须是 true 或 false', hint: '不要把布尔值放在引号里。' }
  if (!actionToolOf(obj) && !s(obj.reply).trim() && !s(obj.thought).trim() && !obj.done && obj.progress == null && !normalizeOptions(obj.options).length) {
    return { code: 'missing_action', message: 'JSON 合法，但没有工具动作、回复或进度', hint: '要执行工具就填写 tool 和 args；要回复就填写 reply。' }
  }
  return null
}

/* ------------------------------------------------------------------ DSML 工具调用兜底（2026-12-19）
 *
 * 有些模型（DeepSeek 系）不走 JSON 动作协议，而是把原生工具调用标记漏进正文：
 *   <｜DSML｜ calls>
 *   <｜DSML｜ invoke name="run_command">
 *   <｜DSML｜ parameter name="args" string="false">{"command":"…"}</｜DSML｜ parameter>
 *   <｜DSML｜ parameter name="tool" string="true">run_command</｜DSML｜ parameter>
 *   </｜DSML｜ invoke>
 *   </｜DSML｜ calls>
 * 参数也可能是平铺的：<｜DSML｜ parameter name="chapter" string="true">C157</｜DSML｜ parameter>。
 *
 * 以前这种输出 parseAgentAction 解析不了 → 被当成「一句回复」原样存进历史 → 模型下一轮
 * 看到自己上次这么写，照着学，越滚越歪（2026-12-19 用户项目：141 条助手历史全是 DSML，
 * 专家团主理人一步工具都没调）。这里把它解析成和 JSON 动作协议一样的 {tool, args}。
 */
const DSML_INVOKE_RE = /<｜DSML｜\s*invoke\s+name\s*=\s*"([^"]+)"\s*>([\s\S]*?)<\/｜DSML｜\s*invoke>/gi
const DSML_PARAM_RE = /<｜DSML｜\s*parameter\s+name\s*=\s*"([^"]+)"(?:\s+string\s*=\s*"(true|false)")?\s*>([\s\S]*?)<\/｜DSML｜\s*parameter>/gi

/** 文本里有没有 DSML 工具调用标记（用来把「坏格式」和「正常回复」分开）。 */
export function hasDsmlMarkup(text) {
  return /｜DSML｜/.test(String(text ?? ''))
}

/**
 * 把模型漏出来的 DSML 工具调用解析成标准动作数组；不是 DSML 就返回 []。
 * @returns {Array<{tool: string, args: object}>}
 */
export function parseDsmlToolCalls(text) {
  const raw = String(text ?? '')
  if (!raw || !hasDsmlMarkup(raw)) return []
  const out = []
  DSML_INVOKE_RE.lastIndex = 0
  let m
  while ((m = DSML_INVOKE_RE.exec(raw))) {
    const tool = String(m[1] || '').trim()
    if (!tool) continue
    const args = {}
    const body = m[2] || ''
    DSML_PARAM_RE.lastIndex = 0
    let p
    while ((p = DSML_PARAM_RE.exec(body))) {
      const key = String(p[1] || '').trim()
      const isString = String(p[2] || '').toLowerCase() !== 'false'
      const val = String(p[3] ?? '').trim()
      if (!key || key === 'tool') continue
      if (key === 'args') {
        try {
          const parsed = JSON.parse(val)
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) Object.assign(args, parsed)
        } catch { /* args 不是合法 JSON：按缺参交给工具自己报错 */ }
        continue
      }
      if (isString) { args[key] = val; continue }
      try { args[key] = JSON.parse(val) } catch { args[key] = val }
    }
    out.push({ tool, args })
  }
  return out
}

/** 这条用户消息是不是「接着刚才的进度」类的短指令（继续 / 接着做 / continue …）。 */
export function isContinueMessage(text) {
  let t = s(text).replace(/\s+/g, ' ').trim()
  if (!t) return false
  t = t.replace(/^[，,。.!！~～、\s]+|[，,。.!！~～?？、\s]+$/g, '')
  if (!t) return false
  if (/^(?:好|好的|好嘞|好滴|嗯|嗯嗯|恩|恩恩|行|行吧|行嘞|可以|对|对的|是|是的|ok|okay|yes|来吧|开始吧|开始|继续|接着|continue|go on|resume|keep going)$/i.test(t)) return true
  const lead = '(?:好的?|嗯+|恩+|行|可以|对|ok|okay|yes)?'
  const cue = '(?:请?继续|接着|接着写|接着做|接着干|接着来|接着往下(?:写|做|干)?|继续写|继续做|继续干|继续往下(?:写|做|干)?|继续刚才|接着刚才|往下写|往下做|go ?on|continue|resume|keep going)'
  const tail = '(?:吧|啊|呀|哈|呗|呢|了|嘛|下去|往下|刚才(?:的|那个)?|上一步|之前(?:的)?|这个|一下|写|做|干|来)*'
  return new RegExp(`^${lead}\\s*${cue}${tail}$`, 'i').test(t)
}

function firstUserTask(st) {
  const h = Array.isArray(st?.history) ? st.history : []
  // 取最近一条「不是纯继续指令」的用户消息：新指令来了，进度说的就该是新任务，
  // 不能还挂着会话开头那个旧任务的名字。只有「继续」时退回上一条真实任务。
  for (let i = h.length - 1; i >= 0; i -= 1) {
    const x = h[i]
    if (!x || x.role !== 'user' || !s(x.text).trim()) continue
    if (isContinueMessage(x.text)) continue
    return clip(x.text, 80)
  }
  const u = h.find((x) => x && x.role === 'user' && s(x.text).trim())
  return clip(u ? u.text : '继续这一章', 80)
}

function lastSuccessNote(st) {
  const h = Array.isArray(st?.history) ? st.history : []
  for (let i = h.length - 1; i >= 0; i--) {
    const x = h[i]
    if (x && x.role === 'tool' && x.ok !== false && s(x.text).trim()) return clip(x.text, 90)
  }
  return '还没记下具体做到哪一镜'
}

function successCount(st) {
  const h = Array.isArray(st?.history) ? st.history : []
  return h.filter((x) => x && x.role === 'tool' && x.ok !== false).length
}

/** 模型/界面主动给的一条进度 → 标准进度对象。 */
export function progressOfAction(act, st, info = {}) {
  const raw = act?.progress
  const fromRaw = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? { note: s(raw.note || raw.text || ''), count: Number(raw.count) || 0 }
    : { note: s(raw || ''), count: 0 }
  const fallback = summarizeProgress(st, info)
  const task = firstUserTask(st)
  const note = clip(fromRaw.note || fallback.note, 70)
  const count = fromRaw.count || fallback.count
  const round = Number(info.round) || 1
  const roundsUsed = Number(info.roundsUsed) || 0
  const text = `【进度】${clip(task, 48)}：${note}。接着往下做，别重头再来。`
  return {
    task,
    note,
    count,
    round,
    roundsUsed,
    reason: s(info.reason || 'limit'),
    limits: info.limits || DEFAULT_LIMITS,
    text: clip(text, 140),
    updatedAt: Date.now(),
  }
}

/** 到顶时从同一份 history 自动写一句话，不靠模型再总结一次。 */
export function summarizeProgress(st, info = {}) {
  const task = firstUserTask(st)
  const note = lastSuccessNote(st)
  const count = successCount(st)
  const round = Number(info.round) || 1
  const roundsUsed = Number(info.roundsUsed) || 0
  const text = `【进度】第 ${round} 轮｜${clip(task, 48)}：${note}（成功 ${count} 步）。接着往下做，别重头再来。`
  return {
    task,
    note,
    count,
    round,
    roundsUsed,
    reason: s(info.reason || 'limit'),
    limits: info.limits || DEFAULT_LIMITS,
    text: clip(text, 180),
    updatedAt: Date.now(),
  }
}

/** 只在「步数到顶」且设置页开着续跑、轮数没用完时接上。 */
export function shouldAutoContinue(limits, info = {}) {
  const l = limits && typeof limits === 'object' ? limits : DEFAULT_LIMITS
  if (s(info.reason || 'limit') !== 'limit') return false
  if (!l.autoContinue) return false
  const used = Math.max(0, Number(info.roundsUsed) || 0)
  const cap = Math.max(0, Number(l.autoContinueRounds) || 0)
  return used < cap
}

/**
 * 这一轮要不要接着跑，以及凭什么接着跑。
 *
 * 两个来源必须分开，混在一起会互相顶掉：
 *   limit —— 「步数到顶」。判据是设置页的 autoContinue / autoContinueRounds。
 *   goal  —— 「这件大事还没做完」。判据是目标自己的 rounds/maxRounds。
 *
 * 为什么 goal 只认 done 和 limit：
 *   need-confirm 是在等人点头，续跑等于替他点头；stuck 是卡住了，再跑一遍还是卡。
 *   只有「模型自己说做完了」和「步数用光」这两种情况，才该问一句「目标真做完了吗」。
 *   少了这道判断，模型每说完一句都会被拽回去再跑一轮，用户看到的就是死循环。
 *
 * 返回 roundsUsed：limit 续跑要占自动续跑的额度（防止无限接），goal 续跑不占 ——
 *   它有自己的轮数上限，两套预算混着扣会让「目标 40 轮」实际只跑到 2 轮就停。
 */
export function decideContinue(limits, info = {}) {
  const used = Math.max(0, Number(info.roundsUsed) || 0)
  const reason = s(info.reason)
  const action = s(info.action)
  if (reason === 'limit' && shouldAutoContinue(limits, { reason: 'limit', roundsUsed: used })) {
    return { go: true, by: 'limit', roundsUsed: used + 1, why: '' }
  }
  const g = info.goal && typeof info.goal === 'object' ? info.goal : null
  // 2026-12-09（用户 m41470「它还是会没完成任务就停」）：
  // 原来只有 done / 步数到顶才续跑，模型说完一句「先写章纲」就被当成收工 —— 目标还在 active，
  // 界面却停住不动。DSH 的行为是「目标没做完就一直往下走」，所以这里也把「普通回复」算进来。
  // 唯一例外：它在问人（带了一组选项要人选）。那种情况下替它往下跑等于替用户做决定。
  const asking = Boolean(info.asking)
  const canLook = action === 'done' || reason === 'limit' || (action === 'reply' && !asking)
  if (g && g.go === true && canLook) {
    return { go: true, by: 'goal', roundsUsed: used, why: s(g.why) }
  }
  if (g && g.go === true) {
    return { go: false, by: '', roundsUsed: used, why: `这一步在等人（${action || reason || '未知'}），不续跑` }
  }
  if (g && g.why) return { go: false, by: '', roundsUsed: used, why: s(g.why) }
  return { go: false, by: '', roundsUsed: used, why: '' }
}

/** 下一轮 askModel 注入的进度行。 */
export function continuationPrompt(p) {
  const prog = p && typeof p === 'object' ? p : {}
  return `【进度】${clip(prog.task || '继续这一章', 48)}｜${clip(prog.note || '还没记下具体做到哪一镜', 90)}｜第 ${Number(prog.round) || 1} 轮 —— 这只是你上次自己记的进度：与用户最新消息一致就接着往下做，别重头再来；若不一致，以用户最新消息为准，旧进度作废。`
}

/** 状态栏单行；不换行、不刷屏。 */
export function progressTextForStatus(p) {
  const prog = p && typeof p === 'object' ? p : {}
  const steps = prog.limits?.maxSteps ?? DEFAULT_LIMITS.maxSteps
  const stepWord = Number(steps) > 0 ? `${steps} 步` : '不限步数'
  const rounds = prog.limits?.autoContinueRounds ?? DEFAULT_LIMITS.autoContinueRounds
  const round = Number(prog.round) || 1
  return clip(`${clip(prog.task || '继续这一章', 36)}：${clip(prog.note || '还没记下具体做到哪一镜', 70)}｜第 ${round}/${rounds} 轮｜单轮 ${stepWord}｜接着往下做`, 160).replace(/\n/g, ' ')
}
