import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { orderlyLayout, RING_CAPS, RING_GAP, RING_ARC, GRID_W, GRID_H } from './relation-layout.js'

/** 造一份跟《神烦》真实结构相近的图：1 个超级核心（187 条边）+ 120 个有关系的 + 78 个孤立 */
function sample() {
  const chars = []
  for (let i = 1; i <= 199; i++) chars.push({ id: 'C' + i, name: '角色' + String(i).padStart(3, '0') })
  const edges = []
  const H = 'C1'
  // 核心连前 120 人（部分双向）
  for (let i = 2; i <= 121; i++) edges.push({ id: 'e' + i, from: H, to: 'C' + i })
  for (let i = 2; i <= 61; i++) edges.push({ id: 'r' + i, from: 'C' + i, to: H })
  // 其余角色之间再来一些关系，凑到 419 条
  let k = 0
  for (let i = 2; i <= 60 && edges.length < 419; i++) {
    for (let j = i + 1; j <= 60 && edges.length < 419; j += 3) {
      edges.push({ id: 'x' + (k++), from: 'C' + i, to: 'C' + j })
    }
  }
  return { chars, edges }
}

test('① 同心圆排布：核心在圆心、其余按关系条数一圈圈往外，同一份数据每次排得一模一样', () => {
  const { chars, edges } = sample()
  const a = orderlyLayout(chars, edges)
  const b = orderlyLayout(chars, edges)
  assert.equal(a.hubId, 'C1', '关系最多的核心应钉在圆心')
  assert.deepEqual(a.positions.C1, { x: 0, y: 0 })
  assert.deepEqual(a.positions, b.positions, '排布必须是确定性的（点两次自动排列结果不变）')
  assert.equal(Object.keys(a.positions).length, chars.length, '每个角色都要有位置')
  assert.equal(a.linked, 121)
  assert.equal(a.isolated, 78)
})

test('② 同一圈上的人半径相同、角度等分；外圈半径更大且至少隔 RING_GAP', () => {
  const { chars, edges } = sample()
  const res = orderlyLayout(chars, edges)
  const rings = res.rings.filter((r) => !r.grid)
  assert.ok(rings.length >= 4, `121 个有关系的角色应分好几圈，实际 ${rings.length} 圈`)
  let prev = 0
  for (const ring of rings) {
    assert.ok(ring.count <= RING_CAPS[Math.min(rings.indexOf(ring), RING_CAPS.length - 1)], '每圈人数不能超过容量')
    assert.ok(ring.radius >= prev + RING_GAP, `圈半径要递增且留够 ${RING_GAP}：${prev} → ${ring.radius}`)
    // 同圈半径一致
    for (const id of ring.ids) {
      const p = res.positions[id]
      const r = Math.hypot(p.x, p.y)
      assert.ok(Math.abs(r - ring.radius) <= 1.5, `${id} 半径 ${r} 与圈半径 ${ring.radius} 不一致`)
    }
    // 角度等分
    const angs = ring.ids.map((id) => {
      const p = res.positions[id]
      return Math.atan2(p.y, p.x)
    }).sort((x, y) => x - y)
    const gaps = []
    for (let i = 1; i < angs.length; i++) gaps.push(angs[i] - angs[i - 1])
    const want = (Math.PI * 2) / ring.count
    for (const g of gaps) assert.ok(Math.abs(g - want) < 0.02, `同圈角度应等分（期望 ${want.toFixed(3)}，实际 ${g.toFixed(3)}）`)
    prev = ring.radius
  }
})

test('③ 节点之间不重叠：任意两人距离都大于节点盒子的安全间距', () => {
  const { chars, edges } = sample()
  const res = orderlyLayout(chars, edges)
  const pts = chars.map((c) => res.positions[c.id])
  let min = Infinity
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 1; j < pts.length; j++) {
      const d = Math.hypot(pts[i].x - pts[j].x, pts[i].y - pts[j].y)
      if (d < min) min = d
    }
  }
  // 节点最宽 190、高 36；圈上相邻至少 ~232 弧长，网格横向 236 纵向 104
  assert.ok(min >= 90, `最近的两个节点只隔 ${min.toFixed(1)}px，还是会叠`)
  const ringMin = Math.min(...res.rings.filter((r) => !r.grid).flatMap((r) => [2 * r.radius * Math.sin(Math.PI / Math.max(1, r.count))]))
  assert.ok(ringMin >= RING_ARC * 0.98, `同圈相邻弧长不足：${ringMin.toFixed(1)} < ${RING_ARC}`)
})

test('④ 没关系的人不进圈：整齐排在右侧网格里（行列对齐，x 只有 cols 种、y 只有 rows 种）', () => {
  const { chars, edges } = sample()
  const res = orderlyLayout(chars, edges)
  const grid = res.rings.find((r) => r.grid)
  assert.ok(grid && grid.count === 78)
  const xs = new Set(), ys = new Set()
  for (const id of grid.ids) { xs.add(res.positions[id].x); ys.add(res.positions[id].y) }
  assert.equal(xs.size, grid.cols, '网格每列 x 对齐')
  assert.equal(ys.size, grid.rows, '网格每行 y 对齐')
  const ringMaxX = Math.max(...res.rings.filter((r) => !r.grid).flatMap((r) => r.ids.map((id) => res.positions[id].x)))
  for (const x of xs) assert.ok(x > ringMaxX, '网格应整体在主图右边，不压到圆环')
  // 网格行列间距固定
  const sx = [...xs].sort((a, b) => a - b)
  for (let i = 1; i < sx.length; i++) assert.equal(sx[i] - sx[i - 1], GRID_W)
  const sy = [...ys].sort((a, b) => a - b)
  for (let i = 1; i < sy.length; i++) assert.equal(sy[i] - sy[i - 1], GRID_H)
})

test('⑤ 没有任何连线时：所有人按名字排成整齐网格，不报错', () => {
  const chars = Array.from({ length: 10 }, (_, i) => ({ id: 'N' + i, name: '人物' + String.fromCharCode(0x4e00 + i) }))
  const res = orderlyLayout(chars, [])
  assert.equal(res.linked, 0)
  assert.equal(res.isolated, 10)
  assert.equal(Object.keys(res.positions).length, 10)
  assert.equal(res.hubId, '')
})

test('⑥ 画布：右栏默认收起，只有点中线条/标签（draft）才出编辑详情；那段说明面板已删', () => {
  const ui = fs.readFileSync(new URL('./relation-graph-ui.js', import.meta.url), 'utf8')
  assert.match(ui, /const show = Boolean\(draft\)/, '右栏只在 draft（点线/标签/新建）时显示')
  assert.match(ui, /els\.side\.hidden = !show/, '默认要把右栏 hidden 掉')
  assert.ok(!/function renderOverview/.test(ui), '旧的右栏说明面板应删除')
  assert.ok(!/function renderNodePanel/.test(ui), '点角色不再弹右栏（只有点线/标签才出详情）')
  assert.match(ui, /layoutForList\(chars\)/, '首次打开仍要调用 layoutForList(chars)')
  assert.match(ui, /orderlyLayout\(list, graph\.edges/, '自动排列要换成同心圆规整排布')
})

test('⑦ 画布：去掉会拖垮合成器的重效果（标签滤镜、整层 will-change）', () => {
  const css = fs.readFileSync(new URL('./novel-mode.css', import.meta.url), 'utf8')
  const label = /\.cg-edge-label\s*\{([^}]*)\}/.exec(css)
  assert.ok(label)
  assert.ok(!/filter\s*:\s*drop-shadow/.test(label[1]), '标签不能再带 drop-shadow（400 个滤镜会闪屏）')
  const stage = /\.cg-stage\s*\{([^}]*)\}/.exec(css)
  assert.ok(stage)
  assert.ok(!/will-change/.test(stage[1]), '舞台不能再挂 will-change: transform（巨层闪白）')
  assert.match(css, /\.cg-body\.no-side\s+\.cg-side\s*,\s*\.cg-side\[hidden\]\s*\{\s*display:\s*none/, '右栏收起要有样式')
})

test('⑧ 沿线标签定位：标签落在线段上、文字朝向正着不倒置（朝左的线自动翻 180°）', async () => {
  const { curveLabelAt } = await import('./relation-layout.js')
  const mk = (p0, p3) => ({ p0, p3, c1: { x: p0.x + (p3.x - p0.x) / 3, y: p0.y + (p3.y - p0.y) / 3 }, c2: { x: p0.x + (2 * (p3.x - p0.x)) / 3, y: p0.y + (2 * (p3.y - p0.y)) / 3 } })
  // 向右的直线（0,0）→（300,0）：中点应在 (150,0)，角 0
  const r1 = curveLabelAt(mk({ x: 0, y: 0 }, { x: 300, y: 0 }), 0.5)
  assert.ok(Math.abs(r1.x - 150) < 0.5 && Math.abs(r1.y) < 0.5, JSON.stringify(r1))
  assert.ok(Math.abs(r1.deg) < 1)
  // 向左的线（300,0）→（0,0）：文字要正着读 → 角度应在 -90~90 之间
  const r2 = curveLabelAt(mk({ x: 300, y: 0 }, { x: 0, y: 0 }), 0.5)
  assert.ok(r2.deg > -90 && r2.deg <= 90, '朝左的线文字不能倒过来：deg=' + r2.deg)
  assert.ok(Math.abs(Math.abs(r2.deg) - 0) < 1 || Math.abs(r2.deg) < 1 || Math.abs(r2.deg - 180) > 170, '水平线应接近水平：' + r2.deg)
  // 任意角度的线：结果角度始终在可读区间
  for (let a = 0; a < 360; a += 7) {
    const rad = (a * Math.PI) / 180
    const p = curveLabelAt(mk({ x: 0, y: 0 }, { x: Math.cos(rad) * 400, y: Math.sin(rad) * 400 }), 0.6)
    assert.ok(p.deg > -90 && p.deg <= 90, `a=${a} deg=${p.deg} 超出可读区间`)
  }
})

test('⑨ 标签沿线旋转排布（不再跑碰撞堆叠），连线细而淡；默认只显示核心放射线的标签，其余悬浮/选中才浮现', () => {
  const ui = fs.readFileSync(new URL('./relation-graph-ui.js', import.meta.url), 'utf8')
  const css = fs.readFileSync(new URL('./novel-mode.css', import.meta.url), 'utf8')
  assert.ok(!/function layoutLabels/.test(ui), '旧的标签碰撞堆叠算法应删除')
  assert.match(ui, /rotate\(\$\{at\.deg\.toFixed\(1\)\}\)/, '标签要按曲线切线旋转')
  assert.ok(!/cg-edge-leader/.test(ui), '不再画标签引线')
  assert.match(ui, /cg-labels/, '顶栏应有标签开关')
  assert.match(ui, /labelMode = labelMode === 'major' \? 'all' : labelMode === 'all' \? 'off' : 'major'/, '标签开关按 重点→全部→关 循环')
  assert.match(css, /\.cg-edge-label\.minor \{ opacity: 0; pointer-events: none;/, '非核心弦线标签默认隐身，保持干净')
  assert.match(css, /\.cg-edge:hover \.cg-edge-label\.minor, \.cg-edge\.on \.cg-edge-label\.minor, \.cg-edge\.near \.cg-edge-label\.minor \{ opacity: 1; pointer-events: all; \}/, '悬浮/选中/点角色时弦线标签浮现')
  const line = /\.cg-edge-line\s*\{([^}]*)\}/.exec(css)
  assert.ok(/opacity:\s*\.3/.test(line[1]), '连线默认淡一点（opacity .3 左右），不再一片粗线')
  assert.match(css, /\.cg-canvas\.low-zoom\s+\.cg-edge-label/, '缩得太小要隐去标签')
})

test('⑩ 画布平移与缩放：中键随时拖动画布（中间线再密也能移），最大放大到 600%', () => {
  const ui = fs.readFileSync(new URL('./relation-graph-ui.js', import.meta.url), 'utf8')
  const css = fs.readFileSync(new URL('./novel-mode.css', import.meta.url), 'utf8')
  // 中键在 pointerdown 最前面拦截：不管命中的是连线、标签、角色还是空白，都进平移
  const mid = ui.indexOf('if (e.button === 1) {')
  assert.ok(mid > 0, 'pointerdown 要先处理中键')
  assert.match(ui, /if \(e\.button === 1\) \{\s*e\.preventDefault\(\)\s*pan = \{/, '中键按下直接进入平移')
  assert.ok(mid < ui.indexOf("e.target.closest?.('.cg-node')"), '中键判断必须排在线/角色命中判断之前')
  assert.match(ui, /auxclick/, '要拦掉中键默认的浏览器自动滚动')
  // 左键按在线上：没拖动打开编辑，拖过阈值当平移
  assert.match(ui, /pan = \{[^}]*edgeId: edgeEl\.dataset\.id/, '左键按线也要能拖走画布')
  assert.match(ui, /else if \(edgeId\) \{[\s\S]{0,160}openEdgeEditor\(edgeId\)/, '左键点线没拖动仍打开关系编辑')
  // 缩放上限 600%（原来 240%）
  assert.match(ui, /const ZOOM_MAX = 6\b/, '最大缩放提到 600%')
  assert.match(ui, /const ZOOM_MIN = 0\.3\b/, '最小缩放 30%')
  assert.match(ui, /Math\.max\(ZOOM_MIN, Math\.min\(ZOOM_MAX, view\.k \* factor\)\)/, '滚轮缩放要用新范围')
  assert.match(ui, /Math\.max\(ZOOM_MIN, Math\.min\(ZOOM_MAX, view\.k \* \(z === 'in'/, '缩放按钮要用新范围')
  assert.ok(!/Math\.min\(2\.4,/.test(ui), '旧的 240% 上限必须去掉')
  assert.match(css, /\.cg-canvas\.panning \* \{ cursor: grabbing !important; \}/, '平移时停在线上也显示抓紧光标')
})

test('⑪ 局部图（聚焦）排布：焦点钉圆心，关系人按亲疏从强到弱分圈，确定性且不写回全图坐标', async () => {
  const { egoLayout } = await import('./relation-layout.js')
  const { closenessTier } = await import('../core/relation-closeness.js')
  const chars = [{ id: 'F', name: '李星辞' }, { id: 'A', name: '苏晚' }, { id: 'B', name: '钟武' }, { id: 'C', name: '路人' }, { id: 'D', name: '隐身人' }]
  const edges = [
    { id: 'e1', from: 'F', to: 'A', closeness: '生死之交' },
    { id: 'e2', from: 'F', to: 'B', closeness: '熟悉' },
    { id: 'e3', from: 'F', to: 'C', closeness: '一般' },
    { id: 'e4', from: 'B', to: 'C', closeness: '亲近' }, // 关系人之间的弦线，不进局部图
  ]
  const res = egoLayout(chars, edges, 'F', { tierOf: closenessTier })
  assert.deepEqual(res.positions.F, { x: 0, y: 0 }, '焦点钉圆心')
  assert.equal(res.count, 3, '只算直接关系人')
  assert.equal(res.positions.D, undefined, '没连上焦点的角色不出现')
  // 最强的 A 应在第一圈第一段（正上方附近）
  assert.equal(res.rings[0].ids[0], 'A', '亲密关系排在最前面')
  // 同一份输入结果完全一致
  assert.deepEqual(res, egoLayout(chars, edges, 'F', { tierOf: closenessTier }))
  // 焦点不存在时给空布局，不报错
  assert.equal(egoLayout(chars, edges, '没人').count, 0)
})
