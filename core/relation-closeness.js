/**
 * 关系亲疏分级（纯函数，core 与 renderer 共用；不引任何模块，浏览器可直接 import）。
 *
 * 2026-12-26 晚用户定口径：
 *   - 核心关系 = 亲疏「熟悉 / 亲近 / 亲密 / 生死之交」以及「敌对」这种强冲突关系；
 *   - 弱关系 = 「一般 / 疏远 / 空 / 无交集 / 生疏…」—— 画布默认收起，Agent 默认也不读（要看需显式传 includeWeak:true）。
 * 分级只认亲疏字段开头的档位词（真书里有「疏远（职业距离）」「熟悉→器重」这类带备注的写法，按开头档位归类）。
 */
const TIER3_RE = /^(生死之交|亲密)/
const TIER2_RE = /^(亲近|敌对)/
const TIER1_RE = /^熟悉/

/** 亲疏强度档：3 = 亲密/生死之交，2 = 亲近/敌对，1 = 熟悉（以上为核心关系），0 = 一般/疏远/空（弱关系）。 */
export function closenessTier(edgeOrCloseness) {
  const c = String(typeof edgeOrCloseness === 'string' ? edgeOrCloseness : (edgeOrCloseness?.closeness ?? '')).trim()
  if (TIER3_RE.test(c)) return 3
  if (TIER2_RE.test(c)) return 2
  if (TIER1_RE.test(c)) return 1
  return 0
}

/** 是不是核心关系（默认展示 / 默认给 Agent 读）。 */
export function isCoreRelation(edgeOrCloseness) {
  return closenessTier(edgeOrCloseness) > 0
}

/** 把一批关系拆成核心 / 弱关系两组（保留原顺序）。 */
export function splitCoreRelations(edges) {
  const core = []
  const weak = []
  for (const e of Array.isArray(edges) ? edges : []) (isCoreRelation(e) ? core : weak).push(e)
  return { core, weak }
}
