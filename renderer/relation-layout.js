/**
 * 角色关系网 —— 规整排布（纯函数，无 DOM 依赖，方便单测）
 *
 * 用户反馈（2026-12-26 20:38）：力导向排出来太乱、看不出规律。
 * 改成**同心圆分层**：
 *   - 关系最多的核心角色（通常主角）钉在圆心 (0,0)；
 *   - 其余有关系的角色按「关系条数」从多到少，一圈一圈往外摆（每圈容量按周长定，保证不挤）；
 *   - 同一圈上从正上方开始、顺时针均匀排开，奇偶圈错开半格，辐条不正好穿过内圈的人；
 *   - 完全没关系的人不进圈，整齐排在右侧的网格里（行列对齐）。
 * 同一份数据每次排出来完全一样（确定性），点「自动排列」不会越排越乱。
 */

/** 每圈最多放多少人（由内到外）。人数更多时最后一档一直沿用。 */
export const RING_CAPS = [6, 14, 26, 40, 56, 74, 94, 116, 140]
/** 相邻两圈的最小半径差（像素） */
export const RING_GAP = 320
/** 同一圈上每个人至少分到的弧长（像素）——保证节点盒子不叠 */
export const RING_ARC = 232
/** 圈外孤立角色的网格：列数上限、列宽、行高 */
export const GRID_COLS = 12
export const GRID_W = 236
export const GRID_H = 104
/** 网格与主图之间的水平间隔 */
export const GRID_GAP = 460

const zh = (a, b) => String(a).localeCompare(String(b), 'zh-Hans-CN')

export function orderlyLayout(chars, edges, opts = {}) {
  const list = Array.isArray(chars) ? chars : []
  const ids = new Set(list.map((c) => String(c.id)))
  const deg = new Map()
  for (const e of edges || []) {
    const a = String(e?.from ?? '')
    const b = String(e?.to ?? '')
    if (!ids.has(a) || !ids.has(b)) continue
    deg.set(a, (deg.get(a) || 0) + 1)
    deg.set(b, (deg.get(b) || 0) + 1)
  }
  const degOf = (c) => deg.get(String(c.id)) || 0
  const nameOf = (c) => String(c.name || c.id)
  const byDegree = (a, b) => degOf(b) - degOf(a) || zh(nameOf(a), nameOf(b)) || String(a.id).localeCompare(String(b.id))
  const byName = (a, b) => zh(nameOf(a), nameOf(b)) || String(a.id).localeCompare(String(b.id))

  const linked = list.filter((c) => degOf(c) > 0).sort(byDegree)
  const isolated = list.filter((c) => degOf(c) === 0).sort(byName)

  const positions = {}
  const rings = []
  let hubId = ''
  let maxX = 0
  let minY = 0
  let maxY = 0

  if (linked.length) {
    hubId = String(linked[0].id)
    positions[hubId] = { x: 0, y: 0 }
    let rest = linked.slice(1)
    // 同一主关系类别的人相邻排，整圈看是「情感扇区 / 盟友扇区…」，线分色成束不花
    const groupOf = typeof opts.groupOf === 'function' ? opts.groupOf : null
    if (groupOf) {
      const rank = new Map(rest.map((c) => [String(c.id), Number(groupOf(String(c.id), hubId)) || 0]))
      rest = rest.slice().sort((a, b) => (rank.get(String(a.id)) - rank.get(String(b.id))) || byDegree(a, b))
    }
    let prevR = 0
    let idx = 0
    while (rest.length) {
      const cap = RING_CAPS[Math.min(idx, RING_CAPS.length - 1)]
      const batch = rest.slice(0, cap)
      rest = rest.slice(cap)
      const count = batch.length
      const need = Math.ceil((count * RING_ARC) / (2 * Math.PI))
      const r = Math.max(prevR + RING_GAP, need)
      const phase = (idx % 2) * (Math.PI / Math.max(1, count))
      batch.forEach((c, i) => {
        const ang = -Math.PI / 2 + phase + (i / count) * Math.PI * 2
        const x = Math.round(Math.cos(ang) * r)
        const y = Math.round(Math.sin(ang) * r)
        positions[String(c.id)] = { x, y }
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      })
      rings.push({ radius: r, count, ids: batch.map((c) => String(c.id)) })
      prevR = r
      idx++
    }
  }

  if (isolated.length) {
    const cols = Math.min(GRID_COLS, Math.max(1, Math.ceil(Math.sqrt(isolated.length * 1.6))))
    const rows = Math.ceil(isolated.length / cols)
    const gx0 = linked.length ? maxX + GRID_GAP : 0
    const spanH = (rows - 1) * GRID_H
    const gy0 = linked.length ? Math.round(minY + (maxY - minY - spanH) / 2) : 0
    isolated.forEach((c, i) => {
      const col = i % cols
      const row = Math.floor(i / cols)
      positions[String(c.id)] = { x: Math.round(gx0 + col * GRID_W), y: Math.round(gy0 + row * GRID_H) }
    })
    rings.push({ radius: 0, grid: true, count: isolated.length, cols, rows, ids: isolated.map((c) => String(c.id)) })
  }

  return { positions, hubId, rings, linked: linked.length, isolated: isolated.length }
}

/**
 * 局部图（聚焦）排布（2026-12-26 晚）：点某个角色 → 只画他和直接关系人。
 * 焦点人物钉在圆心；直接关系人按亲疏强度从强到弱、从正上方顺时针摆到同心圈上（奇偶圈错半格）。
 * 仅用于聚焦时的临时布局（不写回 project.json 里用户摆好的全图坐标）。
 */
export const EGO_RING_CAPS = [10, 20, 36, 56, 80, 110, 140]
export const EGO_RING_GAP = 300
export const EGO_RING_ARC = 230

export function egoLayout(chars, edges, focusId, opts = {}) {
  const list = Array.isArray(chars) ? chars : []
  const fid = String(focusId ?? '')
  const center = list.find((c) => String(c.id) === fid)
  const positions = {}
  if (!center) return { positions, hubId: '', count: 0, rings: [] }
  positions[fid] = { x: 0, y: 0 }
  const tierOf = typeof opts.tierOf === 'function' ? opts.tierOf : () => 1
  const best = new Map() // 邻居 id → 跟他之间最强那条关系的档位
  for (const e of Array.isArray(edges) ? edges : []) {
    const a = String(e?.from ?? '')
    const b = String(e?.to ?? '')
    let nb = ''
    if (a === fid && b !== fid) nb = b
    else if (b === fid && a !== fid) nb = a
    if (!nb) continue
    const t = Number(tierOf(e)) || 0
    if (!best.has(nb) || t > best.get(nb)) best.set(nb, t)
  }
  const byId = new Map(list.map((c) => [String(c.id), c]))
  const nameOf = (c) => String(c.name || c.id)
  const nbrs = [...best.keys()]
    .map((id) => byId.get(id))
    .filter(Boolean)
    .sort((a, b) => (best.get(String(b.id)) - best.get(String(a.id))) || zh(nameOf(a), nameOf(b)) || String(a.id).localeCompare(String(b.id)))
  const ringCaps = Array.isArray(opts.ringCaps) ? opts.ringCaps : EGO_RING_CAPS
  const ringGap = Number(opts.ringGap) > 0 ? Number(opts.ringGap) : EGO_RING_GAP
  const ringArc = Number(opts.ringArc) > 0 ? Number(opts.ringArc) : EGO_RING_ARC
  const rings = []
  let rest = nbrs
  let prevR = 0
  let idx = 0
  while (rest.length) {
    const cap = ringCaps[Math.min(idx, ringCaps.length - 1)]
    const batch = rest.slice(0, cap)
    rest = rest.slice(cap)
    const count = batch.length
    const need = Math.ceil((count * ringArc) / (2 * Math.PI))
    const r = Math.max(prevR + ringGap, need)
    const phase = (idx % 2) * (Math.PI / Math.max(1, count))
    batch.forEach((c, i) => {
      const ang = -Math.PI / 2 + phase + (i / count) * Math.PI * 2
      positions[String(c.id)] = { x: Math.round(Math.cos(ang) * r), y: Math.round(Math.sin(ang) * r) }
    })
    rings.push({ radius: r, count, ids: batch.map((c) => String(c.id)) })
    prevR = r
    idx++
  }
  return { positions, hubId: fid, count: nbrs.length, rings }
}

/**
 * 三次贝塞尔曲线上 t 处的标签位置与文字朝向角（度）。
 * 文字永远正过来（不倒置）：角度超到左侧（90°~270°）时翻 180°。
 */
export function curveLabelAt(geom, t = 0.62) {
  const u = 1 - t
  const { p0, c1, c2, p3 } = geom
  const x = u * u * u * p0.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * p3.x
  const y = u * u * u * p0.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * p3.y
  const dx = 3 * u * u * (c1.x - p0.x) + 6 * u * t * (c2.x - c1.x) + 3 * t * t * (p3.x - c2.x)
  const dy = 3 * u * u * (c1.y - p0.y) + 6 * u * t * (c2.y - c1.y) + 3 * t * t * (p3.y - c2.y)
  let deg = (Math.atan2(dy, dx) * 180) / Math.PI
  if (deg > 90) deg -= 180
  else if (deg <= -90) deg += 180
  return { x, y, deg }
}
