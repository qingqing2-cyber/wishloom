/**
 * 上下文用量估算（2026-12-24）：给对话框右下角那个环形按钮用。
 *
 * 不假装精确到 token —— 真正的 tokenizer 长这样、那样都不一样，这里按
 * context-window.js 的同一套字符/token 折算口径估算「用了多少 / 窗口多大」，
 * 让用户在长对话里能一眼看出«快撑满了，该压一压或开新会话»。
 *
 * 2026-12-24 晚：环改成可点开的明细浮层（用户截图），所以这里按「谁占的」
 * 拆成五类：系统提示词 / 工具表 / 对话消息 / 工具结果 / 压缩摘要。
 * 分类加起来一定等于总数（同一个 chars 求和，不另起一套口径）。
 *
 * 纯函数，不碰磁盘，方便单测。
 */
import { CHARS_PER_TOKEN, windowOf } from './context-window.js'

const PER_MSG_CAP = 8000 // 单条历史最多算这么多字（工具明细可能很长，避免一条把比例顶满）

/** 明细浮层里五类的固定顺序与名字（颜色在 renderer/style.css 的 .ctx-dot-* 里）。 */
export const CONTEXT_PARTS = Object.freeze([
  { key: 'system', label: '系统提示词' },
  { key: 'tools', label: '工具表' },
  { key: 'chat', label: '对话消息' },
  { key: 'toolResults', label: '工具结果' },
  { key: 'compact', label: '压缩摘要' },
])

/** 窗口大小档位：一眼知道这个模型给的上下文是宽还是紧。 */
export function contextWindowLevel(total) {
  const n = Number(total) || 0
  if (n >= 500000) return '超长'
  if (n >= 160000) return '长'
  if (n >= 64000) return '标准'
  return '紧凑'
}

/** 浮层底部那行：「65536 上下文 · 标准」。 */
export function contextWindowLabel(u) {
  const n = Number(u?.total) || 0
  return `${n} 上下文 · ${contextWindowLevel(n)}`
}

export function estimateContextUsage({ history = [], llm = null, catalogChars = 0, systemChars = 0 } = {}) {
  const rows = Array.isArray(history) ? history : []
  const charsOf = {
    system: Math.max(0, Number(systemChars) || 0),
    tools: Math.max(0, Number(catalogChars) || 0),
    chat: 0,
    toolResults: 0,
    compact: 0,
  }
  for (const m of rows) {
    if (!m || m.wireSkip) continue
    const parts = [m.text, m.feed, m.thought, m.reply, Array.isArray(m.images) ? `[图片 ${m.images.length}]` : '']
    const n = Math.min(PER_MSG_CAP, parts.reduce((sum, x) => sum + String(x ?? '').length, 0))
    if (m.role === 'tool') charsOf.toolResults += n
    else if (m.role === 'compact') charsOf.compact += n
    else charsOf.chat += n
  }
  const chars = charsOf.system + charsOf.tools + charsOf.chat + charsOf.toolResults + charsOf.compact
  const total = windowOf(llm)
  const used = Math.round(chars / CHARS_PER_TOKEN)
  const pct = Math.max(0, Math.min(100, Math.round((used / total) * 1000) / 10))
  const parts = CONTEXT_PARTS.map((def) => {
    const c = charsOf[def.key]
    const u = Math.round(c / CHARS_PER_TOKEN)
    return {
      key: def.key,
      label: def.label,
      chars: c,
      used: u,
      pct: Math.max(0, Math.round((u / total) * 1000) / 10),
    }
  })
  return { pct, used, total, chars, parts }
}

/** 给悬停提示用的简短文案（仿 WorkBuddy 那条）。 */
export function contextUsageLabel(u) {
  const fmt = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n))
  return `${u.pct}% · ${fmt(u.used)} / ${fmt(u.total)} 上下文已使用`
}
