/**
 * 能力层共用的小工具。
 *
 * 为什么单独一份而不是从 agent/tools.js 里 import ok/bad：
 *   tools.js 要 import 本目录（拼 CAP_TOOLS），本目录再 import 回去就是循环依赖，
 *   ESM 下会拿到 undefined。所以这几个十行的小函数复制一份，宁可重复不要环。
 */

/** 成功结果。summary 是给模型看的一句话，其余字段进明细。 */
export function ok(summary, extra = {}) {
  return { ok: true, summary: String(summary || ''), ...extra }
}

/** 失败结果。同样一句话说清「哪里不行、该怎么办」。 */
export function bad(summary, extra = {}) {
  return { ok: false, summary: String(summary || ''), ...extra }
}

/** 把任意值裁成一句话（日志、错误信息里用）。 */
export function clip(v, n = 200) {
  const s = typeof v === 'string' ? v : (() => {
    try {
      return JSON.stringify(v)
    } catch {
      return String(v)
    }
  })()
  return s.length > n ? `${s.slice(0, n)}…` : s
}

/** 安全 JSON 解析，坏了返回 fallback（读历史、读配置到处要用）。 */
export function safeJson(raw, fallback = null) {
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

/** 本地日期串 YYYY-MM-DD。 */
export function dayKey(ts = Date.now()) {
  const d = new Date(ts)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** 相对时间，界面与摘要里读着顺。接受毫秒数、数字字符串或 ISO 时间串。 */
export function ago(ts) {
  let n
  if (typeof ts === 'number') n = ts
  else if (typeof ts === 'string' && /^\d+$/.test(ts.trim())) n = Number(ts)
  else n = Date.parse(String(ts ?? ''))
  if (!Number.isFinite(n)) return '时间未知'
  const s = Math.max(0, Math.round((Date.now() - n) / 1000))
  if (s < 60) return `${s} 秒前`
  if (s < 3600) return `${Math.round(s / 60)} 分钟前`
  if (s < 86400) return `${Math.round(s / 3600)} 小时前`
  return `${Math.round(s / 86400)} 天前`
}
