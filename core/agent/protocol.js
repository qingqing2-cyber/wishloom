/**
 * 动作协议：注入系统提示的那段「怎么回话」，以及工具表的原生 schema 翻译。
 *
 * 两件事放一个文件，是因为它们是同一件事的两面：
 *   · 文本协议（protocolBlock / hasProtocol）—— 老通道一直用的回话格式；
 *   · 原生协议（nativeTools / nativeToAction）—— provider 认的 function calling。
 * 解析器只有一个（continuation.parseAgentAction），所以两种协议必须产出同一个形状，
 * 否则「模型按一种说、代码按另一种读」，症状是「它明明说了却什么都没发生」。
 *
 * ⚠ 2026-12-05 事故：这个文件被整体覆盖过一次，protocolBlock 的原文丢失，
 *   现版本是按 parseAgentAction 的实际字段重写的（字段一一对齐，措辞不是原文）。
 *   改它之前先读 core/agent/continuation.js 的 parseAgentAction —— 协议必须跟解析器一致。
 */

import { toolsForMode } from './tools.js'

/** 提示词里认这段标记：有它就不再重复注入（人设里自己写了协议的情况）。 */
export const MARK = '【动作协议】'

export function hasProtocol(text) {
  const s = String(text || '')
  return s.includes(MARK)
}

const AGENT_BLOCK = `${MARK}
你每次只回**一个 JSON 对象**，不要包代码块、不要在前后写解释。字段只有这几个：

{"thought":"一句话说你在想什么（可选）","tool":"工具名","args":{…}}
{"reply":"要对人说的话"}
{"reply":"话","options":["选项1","选项2"]}
{"tool":"set_progress","args":{"task":"整件事","done":1,"total":8,"note":"做到哪了"}}
{"done":true,"reply":"这件事做完了"}

规则：
1. 一次只调**一个**工具。要连着做两件事，就先做第一件，看到结果再决定下一步。
2. tool 必须是工具表里**确切**的名字，不要自己编、不要简写。表里没有就是做不到。
3. 没有工具可调、只是要说话时，用 reply；说完就停，等人回。
4. 整件事做完用 done:true，别用 reply 说「完成了」—— 那只会让循环继续。
5. 拿不准就先调只读工具看一眼，别猜。
6. 本软件会执行工具表中的 JSON 动作：{"tool":"工具名","args":{}}。即使本次 API 没有原生 function-calling/tools 字段，这个 JSON 动作协议仍是实际可用的工具通道；不要因此声称没有工具。
7. thought 只是备注，**必须**和 tool / args、reply、done、set_progress 之一同时出现。只输出 {"thought":"…"} 不算动作，会被系统打回并浪费一步。
`

const EDITOR_BLOCK = `${MARK}
你每次只回**一个 JSON 对象**，不要包代码块、不要在前后写解释。只认三个形状：

{"tool":"工具名","args":{…}}
{"reply":"要对人说的话"}
{"done":true,"reply":"剪完了"}

规则：
1. 一次只调一个工具，tool 必须是工具表里确切的名字。
2. 只说话时用 reply；整件事做完用 done:true。`

const TOMATO_PUBLISH_BLOCK = `${MARK}
你每次只回**一个 JSON 对象**，不要包代码块、不要在前后写解释。只用这三种形状：

{"thought":"这一步要做什么","tool":"tomato_browser_read","args":{}}
{"reply":"要对人说的话"}
{"done":true,"reply":"这件事做完了"}

规则：
1. 一次只调一个工具；tool 必须是本轮完整工具表里的确切名字。本地项目工具只用于读取当前小说项目，网页操作只用 tomato_browser_*。
2. 只说话用 reply；用户交代的操作都完成并核对后用 done:true。
3. 先读取本地项目或当前页面，再据实操作；每次页面操作后再读取页面确认实际结果。`

/** 给系统提示用的协议段。kind: 'agent'（完整）/ 'editor'（三形状）。 */
export function protocolBlock(kind = 'agent') {
  if (kind === 'tomato-publish') return TOMATO_PUBLISH_BLOCK
  return kind === 'editor' ? EDITOR_BLOCK : AGENT_BLOCK
}

// ── 原生工具协议 ──────────────────────────────────────────────────────

/** 单个参数 → JSON Schema 片段。简写当 string，详写认 type / enum / default。 */
export function paramSchema(spec) {
  if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
    const type = ['string', 'number', 'integer', 'boolean', 'array', 'object'].includes(spec.type)
      ? spec.type
      : 'string'
    const out = { type }
    const desc = String(spec.desc ?? spec.description ?? '').trim()
    if (desc) out.description = desc
    if (Array.isArray(spec.enum) && spec.enum.length) out.enum = spec.enum.map((x) => String(x))
    if (spec.default !== undefined) out.default = spec.default
    if (type === 'array') out.items = spec.items && typeof spec.items === 'object' ? spec.items : { type: 'string' }
    if (type === 'object') out.additionalProperties = true
    return out
  }
  const desc = String(spec ?? '').trim()
  return desc ? { type: 'string', description: desc } : { type: 'string' }
}

/**
 * 一个工具 → provider 的 function 定义。
 *
 * 不写 required：表里参数全是「可选，模型自己判断」——
 * 大量工具「不传就返回目录 / 返回全部」，标成必填反而会让模型乱填。
 */
export function toolSchema(tool) {
  const params = tool?.params && typeof tool.params === 'object' ? tool.params : {}
  const properties = {}
  for (const [k, v] of Object.entries(params)) properties[k] = paramSchema(v)
  return {
    type: 'function',
    function: {
      name: String(tool?.name ?? ''),
      description: String(tool?.desc ?? tool?.label ?? '').trim(),
      parameters: { type: 'object', properties, additionalProperties: true },
    },
  }
}

/** 某个模式下的全部原生工具定义。 */
export function nativeTools(mode = 'drama', flavor = '') {
  return toolsForMode(mode, flavor).map(toolSchema).filter((t) => t.function.name)
}

/**
 * 解析 provider 回来的 tool_calls。
 * 三种脏数据都要接住：arguments 是 JSON 串 / 已是对象 / 坏 JSON（当空参数）。
 */
export function parseNativeToolCalls(calls) {
  const out = []
  for (const c of Array.isArray(calls) ? calls : []) {
    const fn = c?.function ?? c
    const name = String(fn?.name ?? '').trim()
    if (!name) continue
    let args = {}
    const raw = fn?.arguments
    if (raw && typeof raw === 'object') {
      args = raw
    } else if (typeof raw === 'string' && raw.trim()) {
      try {
        const parsed = JSON.parse(raw)
        args = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
      } catch {
        args = {}
      }
    }
    out.push({ id: String(c?.id ?? ''), name, args })
  }
  return out
}

/**
 * 原生调用 → 现有动作对象（和 parseAgentAction 同形状）。
 * 返回 { action, rest }：第一个现在执行，其余按顺序排队。
 */
export function nativeToAction(calls) {
  const list = parseNativeToolCalls(calls)
  if (!list.length) return { action: null, rest: [] }
  const [first, ...rest] = list
  return {
    action: { tool: first.name, args: first.args, thought: '', via: 'native' },
    rest: rest.map((x) => ({ tool: x.name, args: x.args, thought: '', via: 'native' })),
  }
}

/**
 * 这条通道要不要走原生 tools。默认关：
 * 账号型通道（TRAE / 豆包 / MiniMax）对 tools 的支持是逐家试出来的，
 * 没验证就默认开，往往「一开就整条通道 400」。
 */
export function nativeToolsEnabled(cfg) {
  if (process.env.MANJU_NATIVE_TOOLS === '1') return true
  return cfg?.agent?.nativeTools === true
}
