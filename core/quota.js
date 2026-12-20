/**
 * 「免费额度」面板 —— 统一各家还剩多少钱。
 *
 * 为什么要有这个文件：用户真正关心的不是「接了多少家」，而是「哪儿还能白嫖」。
 * 但各家对额度这件事的开放程度差得很远，这里按**能做多少就做多少**分层：
 *
 *   tier A（真数据）   有官方接口，能拿到剩余额度 / 上限 / 已用
 *   tier B（试探法）   没接口，但可以用「调一次免费模型」反推还能不能用
 *   tier C（跳转）     完全没接口，给网页控制台直达链接，让人自己看
 *
 * 这样界面上不会出现「假装知道」的数字 —— 拿不到就明说拿不到，
 * 比显示一个瞎猜的余额强得多。
 *
 * 实测记录（2026-11-05）：
 *   OpenRouter  GET /api/v1/key  → 有 limit / usage / limit_remaining / is_free_tier
 *   SiliconFlow GET /v1/user/info → 410 code 20092 已废弃；/v1/user/balance、/v1/account/balance 全 404
 *   OpenCode    无额度接口；匿名 public key 调一次会回 FreeUsageLimitError（能反推「用完了」）
 *
 * 本地模型（Ollama / ComfyUI / FramePack / GPT-SoVITS 等）不列在这里：
 * 本地服务开没开、有几个模型，去「设置 → 本地服务」看；免费额度只回答「云端哪儿还能白嫖」。
 */

import { loadConfig } from './store.js'
import { firstKey } from './multi-key.js'

/** 每个供应商的额度查询配置。id 与 llm-providers / image.providers 里的 id 对齐。 */
const QUOTA_SOURCES = {
  openrouter: {
    label: 'OpenRouter',
    tier: 'A',
    // 需要 key；没 key 时只能看免费清单（那是 models.js 的活儿）
    needsKey: true,
    consoleUrl: 'https://openrouter.ai/credits',
    note: '免费模型每天有额度，付费模型按量扣。',
  },
  opencode: {
    label: 'OpenCode',
    tier: 'B',
    needsKey: false, // 匿名 public key 就能试
    consoleUrl: 'https://opencode.ai/go',
    note: '免费额度按账号封顶，用完要订阅 OpenCode Go。',
  },
}

// ------------------------------------------------------------------ tier A

/** OpenRouter：官方额度接口。真数据。 */
async function quotaOpenRouter(apiKey) {
  const r = await fetch('https://openrouter.ai/api/v1/key', {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(12000),
  })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  const j = await r.json()
  const d = j?.data ?? {}
  const limit = d.limit                     // null = 没设上限（按量付费账户常见）
  const used = Number(d.usage ?? 0)
  const remain = d.limit_remaining           // null 表示不限
  return {
    // 有上限就给数字，没上限就明说「无上限」
    remaining: remain === null ? null : Number(remain),
    limit: limit === null ? null : Number(limit),
    used,
    unlimited: remain === null,
    remainText: remain === null ? `已用 $${used.toFixed(2)}（无上限）` : `剩 $${Number(remain).toFixed(2)}`,
    freeTier: Boolean(d.is_free_tier),
  }
}

// ------------------------------------------------------------------ tier B

/**
 * OpenCode：没有额度接口，只能「拿一次免费模型试着调」来反推。
 * 代价：真的会发一次请求（消耗一点点它的额度），所以只在用户点「刷新」时做。
 */
async function quotaOpencode() {
  const r = await fetch('https://opencode.ai/inference/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer public', 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'big-pickle',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 1,
    }),
    signal: AbortSignal.timeout(20000),
  })
  const t = await r.text()
  if (/FreeUsageLimitError/i.test(t)) {
    return { remaining: 0, used: null, remainText: '免费额度已用完', exhausted: true }
  }
  if (r.ok || /choices/i.test(t)) {
    return { remaining: null, used: null, remainText: '免费额度可用', exhausted: false }
  }
  throw new Error(`HTTP ${r.status}：${t.slice(0, 120)}`)
}

// ------------------------------------------------------------------ 汇总

/**
 * 查一家。永不抛 —— 查不到就返回 { ok:false, reason }，
 * 界面上显示「查不到」比整个面板崩掉好。
 */
async function quotaFor(id, apiKey) {
  const src = QUOTA_SOURCES[id]
  if (!src) return { id, ok: false, reason: '没有这家的额度来源' }
  // 多行/逗号/数组形态的 apiKey 先归一成单把，不能把含换行的原文拼进 header
  apiKey = firstKey({ apiKey })
  const base = { id, label: src.label, tier: src.tier, consoleUrl: src.consoleUrl, note: src.note }

  try {
    if (id === 'openrouter') {
      if (!apiKey) return { ...base, ok: false, reason: '还没填 key（填了才能查额度；免费清单不用 key 也能看）' }
      const d = await quotaOpenRouter(apiKey)
      // 注意别把 d.label（那是「剩 $x」这种状态文案）盖住 base.label（供应商名）
      return { ...base, ...d, ok: true, remainText: d.remainText }
    }
    if (id === 'opencode') {
      const d = await quotaOpencode()
      return { ...base, ...d, ok: true, remainText: d.remainText }
    }
    return { ...base, ok: false, reason: '不知道去哪查' }
  } catch (e) {
    return { ...base, ok: false, reason: String(e?.message || e).slice(0, 140) }
  }
}

/**
 * 查所有配置过的供应商。
 * 只查用户在配置里填过 key 的（外加本地/免 key 的那几家），别把没配的全问一遍。
 */
export async function listQuotas() {
  const cfg = loadConfig()
  const out = []

  const keys = {
    openrouter: firstKey(cfg?.llm?.providers?.openrouter || {}),
    opencode: '',
  }

  for (const [id, src] of Object.entries(QUOTA_SOURCES)) {
    const key = keys[id] ?? ''
    // 云端那家没填 key 也要列出来 —— 否则用户不知道有这个能力。
    if (src.needsKey && !key && id !== 'openrouter') continue
    out.push(await quotaFor(id, key))
  }
  return out
}

/** 只查一家（界面点「刷新额度」时用）。 */
export async function quotaOf(id) {
  const cfg = loadConfig()
  const llm = cfg?.llm?.providers ?? {}
  const key = firstKey(llm[id] || {})
  return quotaFor(id, key)
}

/** 把某一家的免费模型也带回来（界面上「免费模型：16 个」这种提示用）。 */
export function quotaSources() {
  return Object.entries(QUOTA_SOURCES).map(([id, s]) => ({ id, ...s }))
}
