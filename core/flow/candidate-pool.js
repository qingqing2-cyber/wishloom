/**
 * 图池择优（借 DramaClaw「分镜首帧图池择优」+ Kmeng「方案并发生成多张快速筛选」）。
 *
 * 硬约束「不要动我的余额」：这里**只做评分和选择**，绝不触发生成。
 * makeCandidatePlan 产出「最多生成几张 / 每镜允许几候选」的计划给接线层；
 * 生成回来的候选喂给 scoreCandidate / pickBest，选不中（全低分）就 winner=null，
 * 让上层去补生成或问人，绝不自动再花一次钱。
 *
 * 评分是确定性启发式（不是模型打分）：身份一致、prompt 覆盖、尺寸合规、
 * 无占位/报错、去重、多角色同镜稳定性。纯本地、零模型、零网络。
 */
const s = (v) => (v == null ? '' : String(v))
const num = (v, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d)
const arr = (v) => (Array.isArray(v) ? v : [])
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})

export const DEFAULT_POOL_POLICY = {
  maxCandidates: 4,       // 每镜最多几张候选（用户不动余额 → 默认保守）
  minScore: 60,           // 低于这个分视为不合格
  preferRefCount: true,   // 多角色同镜时优先吃参考图多的那张
  dedupe: true,
}

/**
 * makeCandidatePlan(shots, policy) —— 出图**之前**的计划。
 * 返回 [{shotId, maxCandidates, minScore, reasons[]}]；不生成任何东西。
 * 多角色镜（>=2）自动多给 2 张候选位，因为 moss 一致性差需要备选。
 */
export function makeCandidatePlan(shots, policy = {}) {
  const P = { ...DEFAULT_POOL_POLICY, ...obj(policy) }
  return arr(shots).map((raw, i) => {
    const o = obj(raw)
    const chars = arr(o.characters ?? o.refCharacters ?? o.people ?? o.角色)
    const id = s(o.id ?? o.shotId ?? `S${String(i + 1).padStart(2, '0')}`)
    const reasons = []
    let max = P.maxCandidates
    if (chars.length >= 2) { max = Math.min(6, max + 2); reasons.push(`${chars.length} 个角色同镜，多给候选位防一致性漂移`) }
    if (!s(o.visual ?? o.visualEn ?? o.visualZh ?? o.frameEn).trim()) { max = 0; reasons.push('没画面描述，先过 review-repair 再出图') }
    return { shotId: id, maxCandidates: max, minScore: P.minScore, reasons }
  })
}

/** scoreCandidate(candidate, shot) —— 0..100 + 分项明细。 */
export function scoreCandidate(candidate, shot = {}) {
  const c = obj(candidate), sh = obj(shot)
  const parts = {}
  const file = s(c.file ?? c.path ?? c.image ?? '')
  const w = num(c.width), h = num(c.height)
  const bytes = num(c.bytes ?? c.size)
  const err = s(c.error ?? c.warning ?? '')

  // 占位/报错直接归零
  if (c.placeholder || /placeholder|mock|TODO|失败|error/i.test(err)) {
    return { score: 0, parts: { rejected: '占位图或生成失败' }, winner: false }
  }
  parts.file = file ? 20 : 0
  parts.size = (w >= 512 && h >= 512) ? 15 : (w > 0 && h > 0 ? 6 : 0)
  parts.bytes = bytes > 10000 ? 10 : (bytes > 0 ? 4 : 0)

  // prompt 覆盖：候选自带的 prompt 与镜头描述的重合度（粗粒度字符 3-gram）
  const a = s(c.prompt ?? c.meta?.prompt ?? '').toLowerCase().replace(/\s+/g, '')
  const b = s(sh.visual ?? sh.visualEn ?? sh.visualZh ?? sh.frameEn ?? sh.prompt ?? '').toLowerCase().replace(/\s+/g, '')
  if (!a || !b) parts.coverage = 5
  else {
    const grams = (t) => new Set(Array.from({ length: Math.max(0, t.length - 2) }, (_, i) => t.slice(i, i + 3)))
    const A = grams(a), B = grams(b)
    let hit = 0
    for (const g of B) if (A.has(g)) hit++
    parts.coverage = B.size ? Math.round(20 * (hit / B.size)) : 5
  }

  // 身份/参考一致性
  const refs = arr(c.refs ?? c.referenceImages ?? c.meta?.refs)
  const need = arr(sh.characters ?? sh.refCharacters ?? sh.people ?? sh.角色).length
  parts.identity = need >= 2
    ? (refs.length >= need ? 20 : refs.length ? 8 : 0)
    : 15
  if (typeof c.identityMatch === 'number') parts.identity = Math.round(Math.max(0, Math.min(1, c.identityMatch)) * 20)

  // seed 可复现 + 非重复
  parts.seed = c.seed != null ? 5 : 0
  parts.fresh = c.duplicate ? 0 : 5

  const score = Math.max(0, Math.min(100, Object.values(parts).reduce((a, b) => a + (typeof b === 'number' ? b : 0), 0)))
  return { score, parts }
}

/**
 * pickBest(candidates, shot, policy) —— 选一张。
 * 全低于 minScore → winner=null（rejected 全列出来），上层决定补生成/问人，
 * 这里绝不自动再花一次钱。
 */
export function pickBest(candidates, shot = {}, policy = {}) {
  const P = { ...DEFAULT_POOL_POLICY, ...obj(policy) }
  const scored = arr(candidates).map((c, i) => ({ index: i, candidate: c, ...scoreCandidate(c, shot) }))
  const seen = new Set()
  for (const r of scored) {
    if (P.dedupe) {
      const k = s(obj(r.candidate).file ?? obj(r.candidate).hash ?? '')
      if (k && seen.has(k)) { r.score = Math.min(r.score, 20); r.parts = { ...r.parts, duplicate: '与前面候选同文件' } }
      if (k) seen.add(k)
    }
  }
  scored.sort((a, b) => b.score - a.score || a.index - b.index)
  const winner = scored.length && scored[0].score >= P.minScore ? scored[0] : null
  return {
    winner: winner ? { index: winner.index, score: winner.score, file: s(obj(winner.candidate).file ?? obj(winner.candidate).path ?? ''), parts: winner.parts } : null,
    ranked: scored.map((r) => ({ index: r.index, score: r.score, file: s(obj(r.candidate).file ?? ''), parts: r.parts })),
    rejected: scored.filter((r) => r.score < P.minScore).map((r) => ({ index: r.index, score: r.score, file: s(obj(r.candidate).file ?? '') })),
    minScore: P.minScore,
  }
}

/** 摘要：给界面看的池子状态。 */
export function poolSummary(plans, picks = {}) {
  const P = arr(plans)
  const chosen = Object.keys(obj(picks)).length
  return {
    shots: P.length,
    allowedCandidates: P.reduce((a, x) => a + num(x.maxCandidates), 0),
    blockedShots: P.filter((x) => x.maxCandidates === 0).length,
    multiCharacterShots: P.filter((x) => x.reasons.some((r) => r.includes('角色同镜'))).length,
    chosen,
    pending: Math.max(0, P.length - chosen),
  }
}
