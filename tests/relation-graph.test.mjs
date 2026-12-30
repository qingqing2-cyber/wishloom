/**
 * 角色关系网（2026-12-25）
 *
 * 数据层：project.json 的 relationGraph（nodes 位置 + edges 关系），
 * Agent 工具：read_relation_graph / save_relation，read_character 与 chapter_brief 自动带关系网，
 * 界面：角色页顶部通栏的「关系网」键 + 画布（renderer/relation-graph-ui.js）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const previousHome = process.env.MANJU_STUDIO_HOME
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-relgraph-'))
process.env.MANJU_STUDIO_HOME = home

const store = await import('../core/store.js')
const caps = await import('../core/dsh-lite/index.js')
caps.init(store.dataRoot())
const rg = await import('../core/relation-graph.js')
const cl = await import('../core/relation-closeness.js')
const { toolByName, toolsForMode } = await import('../core/agent/tools.js')
const chapterBrief = await import('../core/chapter-brief.js')
const blueprint = await import('../core/blueprint.js')

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

test.after(() => {
  if (previousHome === undefined) delete process.env.MANJU_STUDIO_HOME
  else process.env.MANJU_STUDIO_HOME = previousHome
  try { fs.rmSync(home, { recursive: true, force: true }) } catch { /* 已清 */ }
})

function makeBook(title = '关系网测试') {
  const p = store.createProject({ title, mode: 'novel' })
  store.patchProject(p.id, {
    chapters: [{ id: 'C1', name: '第一章' }, { id: 'C2', name: '第二章' }],
    characters: [
      { id: 'CH01', name: '李星辞', role: '主角', aliases: ['星辞'] },
      { id: 'CH02', name: '苏晚', role: '主角' },
      { id: 'CH03', name: '钟武', role: '配角' },
    ],
  })
  return store.readProject(p.id)
}

test('关系网存取：存进 project.json，读回一致；幽灵端点/自连被清掉，超长字段截断', () => {
  const p = makeBook('存取')
  const saved = rg.saveRelationGraph(p.id, {
    positions: { CH01: { x: 120, y: 80 }, CH02: { x: 400, y: 220 }, GHOST: { x: 1, y: 1 } },
    edges: [
      { from: 'CH01', to: 'CH02', kind: '恋人', callName: '晚晚', intimacy: '能把命交给她' },
      { from: 'CH01', to: 'CH01', kind: '自己' },
      { from: 'CH01', to: 'CH99', kind: '幽灵' },
      { from: 'CH03', to: 'CH01', kind: '同门', callName: '长'.repeat(400) },
    ],
  })
  assert.equal(saved.edges.length, 2, '幽灵端点与自连必须被清掉')
  assert.deepEqual(Object.keys(saved.positions).sort(), ['CH01', 'CH02'], '不存在角色的坐标不留')
  const long = saved.edges.find((e) => e.from === 'CH03')
  assert.ok(long.callName.length <= 120, '超长字段要截断')
  assert.ok(long.id, '每条关系要有稳定 id')
  // 真落盘了，且原有角色没被动过
  const onDisk = JSON.parse(fs.readFileSync(store.projectFile(p.id), 'utf8'))
  assert.equal(onDisk.relationGraph.edges.length, 2)
  assert.equal(onDisk.characters.length, 3)
  const back = rg.readRelationGraph(p.id)
  assert.equal(back.edges.length, 2)
  assert.equal(back.positions.CH02.x, 400)
  // 空项目读出来是干净空图
  const empty = store.createProject({ title: '空关系网', mode: 'novel' })
  assert.deepEqual(rg.readRelationGraph(empty.id), { version: 1, positions: {}, edges: [], updatedAt: 0 })
})

test('save_relation 口径：名字/别名都能认；同对再存只改给了的字段；批量；双向；删除', () => {
  const p = makeBook('upsert')
  const r1 = rg.upsertRelations(p.id, {
    from: '李星辞', to: '苏晚', kind: '恋人', closeness: '亲近', callName: '晚晚',
    habit: '说话会放慢半拍', intimacy: '彼此托底', history: '雨夜同撑一把伞',
    secret: '她还不知道他体内的藤', tension: '不许提那晚', chapter: 'C115',
  })
  assert.equal(r1.created, 1)
  assert.equal(r1.errors.length, 0)

  // 部分更新：只给了 closeness，其余字段不能被抹掉
  const r2 = rg.upsertRelations(p.id, { from: 'CH01', to: '苏晚', closeness: '生死之交' })
  assert.equal(r2.updated, 1)
  assert.equal(r2.created, 0)
  const e = rg.readRelationGraph(p.id).edges.find((x) => x.from === 'CH01' && x.to === 'CH02')
  assert.equal(e.kind, '恋人')
  assert.equal(e.callName, '晚晚')
  assert.equal(e.closeness, '生死之交')

  // 别名建 + 双向（反向称呼属于对方）
  const r3 = rg.upsertRelations(p.id, {
    from: '星辞', to: '钟武', kind: '同门', callName: '老钟', bidirectional: true, reverseCallName: '小李',
  })
  assert.equal(r3.created, 2)
  const back = rg.readRelationGraph(p.id).edges.find((x) => x.from === 'CH03' && x.to === 'CH01')
  assert.equal(back.callName, '小李')
  assert.equal(back.kind, '同门')
  assert.equal(back.habit || '', '', '反向不能照抄 A 的习惯')

  // 批量里混坏数据：坏的进 errors，好的照建
  const r4 = rg.upsertRelations(p.id, {
    relations: [
      { from: '李星辞', to: '李星辞', kind: '自己' },
      { from: '李星辞', to: '查无此人', kind: '路人' },
      { from: '钟武', to: '苏晚', kind: '单恋', callName: '苏晚' },
    ],
  })
  assert.equal(r4.errors.length, 2)
  assert.equal(r4.created, 1)

  // 删除（按方向）
  const r5 = rg.upsertRelations(p.id, { from: '李星辞', to: '钟武', remove: true })
  assert.equal(r5.removed, 1)
  const left = rg.readRelationGraph(p.id).edges
  assert.equal(left.length, 3, '李→苏、钟→李、钟→苏 三条应保留')
  assert.equal(left.some((x) => x.from === 'CH01' && x.to === 'CH03'), false)
  // 反向那条还在
  assert.equal(left.some((x) => x.from === 'CH03' && x.to === 'CH01'), true)
})

test('读一个角色：关系网双向都带出来，方向标清楚（称呼/习惯属于起点那一方）', () => {
  const p = makeBook('读角色')
  rg.upsertRelations(p.id, {
    from: '李星辞', to: '苏晚', kind: '恋人', closeness: '亲近', callName: '晚晚', habit: '说话放慢', intimacy: '彼此托底',
  })
  const chars = store.readProject(p.id).characters
  const su = chars.find((c) => c.name === '苏晚')
  const li = chars.find((c) => c.name === '李星辞')

  const netSu = rg.networkForCharacter(p.id, su)
  assert.equal(netSu.count, 1)
  assert.equal(netSu.inCount, 1)
  assert.equal(netSu.outCount, 0)
  assert.match(netSu.text, /李星辞/)
  assert.match(netSu.text, /恋人/)
  assert.match(netSu.text, /晚晚/)
  assert.match(netSu.text, /李星辞」对「苏晚」|李星辞」对/, '必须标成「对方对本人」而不是本人的习惯')

  const netLi = rg.networkForCharacter(p.id, li)
  assert.equal(netLi.outCount, 1)
  assert.match(netLi.text, /对「苏晚」/)
  assert.match(netLi.text, /说话放慢/)
  // 没有关系的角色也要给一句话，而不是空
  const zhong = chars.find((c) => c.name === '钟武')
  const netZ = rg.networkForCharacter(p.id, zhong)
  assert.equal(netZ.count, 0)
  assert.match(netZ.text, /还没有/)
})

test('本章依据：蓝图挂的角色卡会自动带上关系网（只带与出场角色有关的）', () => {
  const p = makeBook('依据')
  rg.upsertRelations(p.id, { from: '李星辞', to: '苏晚', kind: '恋人', closeness: '亲近', callName: '晚晚', intimacy: '彼此托底' })
  rg.upsertRelations(p.id, { from: '李星辞', to: '钟武', kind: '同门', closeness: '熟悉', callName: '老钟' })
  blueprint.patchBlueprint(p.id, 'C1', { castRefs: 'CH01｜李星辞\nCH02｜苏晚' })
  const bp = blueprint.readBlueprints(p.id).byId['C1']
  const br = chapterBrief.chapterBrief(p.id, 'C1', bp)
  assert.equal(br.characters.length, 2)
  assert.match(br.text, /关系网/)
  assert.match(br.text, /晚晚/)
  assert.match(br.text, /恋人/)
  assert.ok(Array.isArray(br.relations) && br.relations.length === 2, '跟两位出场角色有关的两条线都要带上')
  // 两位都在场的关系排前面
  assert.equal(br.relations[0].from, 'CH01')
  assert.equal(br.relations[0].to, 'CH02')
})

test('Agent 工具：save_relation / read_relation_graph 在小说工具表；read_character 自动带关系网', async () => {
  const p = makeBook('工具')
  const names = toolsForMode('novel').map((t) => t.name)
  assert.ok(names.includes('save_relation'), '小说模式要有 save_relation')
  assert.ok(names.includes('read_relation_graph'), '小说模式要有 read_relation_graph')
  assert.equal(toolsForMode('drama').map((t) => t.name).includes('save_relation'), false, '短剧模式不塞小说专用工具')

  const save = toolByName('save_relation', 'novel', '')
  assert.equal(save.kind, 'text')
  const r = await save.run({ projectId: p.id, mode: 'novel' }, {
    from: '李星辞', to: '苏晚', kind: '恋人', closeness: '亲近', callName: '晚晚', intimacy: '彼此托底',
  })
  assert.equal(r.ok, true)
  assert.match(r.summary, /新建 1 条/)

  const rc = await toolByName('read_character', 'novel', '').run({ projectId: p.id, mode: 'novel' }, { character: '苏晚' })
  assert.equal(rc.ok, true)
  assert.match(String(rc.relationNetwork), /晚晚/)
  assert.match(String(rc.relationNetwork), /恋人/)

  const rd = await toolByName('read_relation_graph', 'novel', '').run({ projectId: p.id, mode: 'novel' }, { character: '苏晚' })
  assert.equal(rd.ok, true)
  assert.match(String(rd.network), /李星辞/)
  assert.equal(rd.count, 1)

  // 空关系网：read_relation_graph 也要 ok，并说明是空的
  const empty = store.createProject({ title: '空图', mode: 'novel' })
  const rd0 = await toolByName('read_relation_graph', 'novel', '').run({ projectId: empty.id, mode: 'novel' }, {})
  assert.equal(rd0.ok, true)
  assert.equal(rd0.count, 0)

  // 工具把错误说清楚（查无此人）
  const bad = await save.run({ projectId: p.id, mode: 'novel' }, { from: '李星辞', to: '查无此人', kind: '路人' })
  assert.equal(bad.ok, false)
  assert.match(bad.summary, /查无此人/)
})

test('界面接线：角色页顶部通栏（左 角色+批量，右 关系网 键）+ 画布模块 + IPC 通道 + 提示词', () => {
  const html = read('renderer/novel-mode.html')
  const top = html.indexOf('class="char-topbar"')
  assert.ok(top > 0, '角色页要有 .char-topbar 通栏')
  const split = html.indexOf('<div class="split">', top)
  assert.ok(split > top, '通栏要在 .split 之前（下面的两栏整体往下一格）')
  const bar = html.slice(top, split)
  assert.match(bar, /id="char-bulk"/)
  assert.match(bar, /id="btn-char-graph"/)
  assert.match(bar, /关系网/)
  assert.ok(bar.indexOf('id="char-bulk"') < bar.indexOf('id="btn-char-graph"'), '角色标题/批量在左，关系网键在右')
  // 旧的角色页内 .sub-head 已挪走（否则「角色」会出现两次）
  const viewStart = html.indexOf('<section class="view" data-view="characters">')
  assert.ok(viewStart > 0, '找不到角色视图 section')
  const charsView = html.slice(viewStart, html.indexOf('data-view="other"', viewStart))
  assert.equal(/<div class="sub-head">/.test(charsView), false, '角色左栏里不该再留旧 .sub-head')
  assert.match(charsView, /id="char-graph"/)

  const js = read('renderer/novel-mode.js')
  assert.match(js, /relation-graph-ui\.js/)
  assert.match(js, /btn-char-graph/)
  assert.match(js, /initCharGraph/)

  const ui = read('renderer/relation-graph-ui.js')
  assert.match(ui, /relationGraphGet/)
  assert.match(ui, /relationGraphSave/)
  for (const f of rg.RELATION_FIELDS) assert.ok(ui.includes(f.key), `画布表单缺字段 ${f.key}`)

  const css = read('renderer/novel-mode.css')
  assert.match(css, /\.char-topbar\b/)
  assert.match(css, /\.char-graph\b/)
  assert.match(css, /\.cg-node\b/)
  assert.match(css, /\.cg-edge\b/)

  const icons = read('renderer/icons.js')
  assert.match(icons, /\brelation:\s*svg\(/)

  const main = read('main.js')
  assert.match(main, /handle\('relationGraph:get'/)
  assert.match(main, /handle\('relationGraph:save'/)
  const pre = read('preload.cjs')
  assert.match(pre, /relationGraphGet/)
  assert.match(pre, /relationGraphSave/)
  const preMjs = read('preload.mjs')
  assert.match(preMjs, /relationGraphGet/)
  assert.match(preMjs, /relationGraphSave/)
  const manifest = read('scripts/ipc-manifest.mjs')
  assert.match(manifest, /'relationGraph:get': 'read'/)
  assert.match(manifest, /'relationGraph:save': 'write'/)

  const promptMd = read('prompts/novel-agent.md')
  assert.match(promptMd, /save_relation/)
  assert.match(promptMd, /关系网/)
  const idx = read('core/agent/index.js')
  assert.match(idx, /save_relation/, 'NOVEL_SYSTEM_SHORT 里也要提一句关系网工具')
})

test('关系设置靠点线打开（不靠点角色）：线/标签都接得住点击，选中那条高亮、其它调暗', () => {
  const ui = read('renderer/relation-graph-ui.js')
  const css = read('renderer/novel-mode.css')
  // 点连线或标签 → 打开这条边的编辑器
  assert.match(ui, /if \(edgeEl\) \{ openEdgeEditor\(edgeEl\.dataset\.id\); return \}/, '点连线/标签必须打开这条关系的编辑器')
  // 点节点 → 只出这个人的关系列表（selectedNode），不直接弹某一段关系的编辑表单
  assert.match(ui, /selectedNode = id[\s\S]{0,80}render\(\)/, '点角色只更新选中角色并重绘侧栏')
  // 线的点击热区够宽（22px），标签不能被根 SVG 的 pointer-events:none 连坐
  assert.match(css, /\.cg-edge-hit \{[^}]*stroke-width: 22;[^}]*pointer-events: stroke;/)
  assert.match(css, /\.cg-edge-label \{[^}]*pointer-events: all;/)
  assert.match(css, /\.cg-edge-label rect \{[^}]*pointer-events: all;/)
  // 双向关系两条弧分开（bend 永远朝行进方向左手侧，不再用 from<to 抵消）
  assert.doesNotMatch(ui, /30 \* side/, '旧的 from<to 决定弯向会导致双向弧重叠')
  assert.match(ui, /正在编辑这条关系：/, '编辑表单要写明正在改的是哪条方向的关系')
  assert.match(ui, /dimOthers/, '选中一条线时其它线调暗')
})

test('默认不挤在一起：首次打开按连通群排布（不塞小圆）、矩形防重叠、镜头对准核心角色且不低于 70%', () => {
  const ui = read('renderer/relation-graph-ui.js')
  assert.match(ui, /if \(!placed\.length\) \{\s*\/\/[\s\S]{0,120}layoutForList\(chars\)/, '首次打开要调整套排布 layoutForList(chars)')
  assert.match(ui, /function separateNodes\(/, '要有矩形防重叠')
  assert.match(ui, /function componentsOf\(/, '按连通块分堆')
  assert.match(ui, /Math\.max\(0\.7, Math\.min\(1,/, '默认镜头缩放不得低于 0.7')
  assert.doesNotMatch(ui, /const R = placed\.length \? 270 : 190/, '不能再把 170 人塞进半径 190 的小圆')
})

test('角色与关系标签颜色分层：人物牌用玫瑰系色块、关系标签用深咖胶囊+分类色点、选中整段变类别色', () => {
  const ui = read('renderer/relation-graph-ui.js')
  const css = read('renderer/novel-mode.css')
  assert.match(ui, /function toneOfKind\(kind\)/, '要有关系类别色阶判定')
  assert.match(ui, /cg-tone-\$\{toneOfKind\(e\.kind\)\}/, '每条边要挂类别色 class')
  assert.match(ui, /cg-edge-dot/, '标签里要有分类色点')
  assert.match(ui, /LEGEND_HTML/, '画布右下角要有类别色点图例')
  assert.match(css, /\.cg-edge-label rect \{ fill: #4A392C;/, '标签底必须是深咖色，跟浅色节点拉开')
  assert.match(css, /\.cg-node\[data-role="main"\] \{[\s\S]*?background: #B34A63;/, '主角节点实心玫瑰色')
  for (const k of ['love', 'kin', 'mentor', 'ally', 'hier', 'foe']) assert.match(css, new RegExp(`\\.cg-tone-${k} \\{`), `缺色阶 ${k}`)
})

test('核心关系口径（2026-12-26 晚）：一般/疏远/空 默认收起且不喂给 Agent，分级看亲疏开头档位', async () => {
  assert.equal(cl.closenessTier({ closeness: '生死之交' }), 3)
  assert.equal(cl.closenessTier({ closeness: '亲密' }), 3)
  assert.equal(cl.closenessTier({ closeness: '亲近' }), 2)
  assert.equal(cl.closenessTier({ closeness: '敌对（危险）' }), 2)
  assert.equal(cl.closenessTier({ closeness: '熟悉→器重（亦含担忧）' }), 1)
  assert.equal(cl.closenessTier({ closeness: '一般（敬畏）' }), 0)
  assert.equal(cl.closenessTier({ closeness: '疏远（职业距离）' }), 0)
  assert.equal(cl.closenessTier({ closeness: '' }), 0)
  assert.equal(cl.closenessTier({}), 0)
  assert.equal(cl.isCoreRelation({ closeness: '熟悉' }), true)
  assert.equal(cl.isCoreRelation({ closeness: '一般' }), false)
  assert.equal(cl.splitCoreRelations([{ closeness: '亲近' }, { closeness: '疏远' }, { closeness: '空' }]).core.length, 1)

  // Agent 侧：默认只读核心关系，includeWeak:true 才读全量，并在文本里写明收起了多少条
  const p = makeBook('核心筛选')
  rg.upsertRelations(p.id, {
    relations: [
      { from: '李星辞', to: '苏晚', kind: '恋人', closeness: '亲近', callName: '晚晚' },
      { from: '李星辞', to: '钟武', kind: '同僚', closeness: '一般', callName: '老钟' },
      { from: '苏晚', to: '钟武', kind: '陌生', closeness: '疏远' },
      { from: '钟武', to: '李星辞', kind: '上下级' }, // 空亲疏 = 弱
    ],
  })
  const net = rg.networkForCharacter(p.id, '李星辞')
  assert.equal(net.count, 1, '默认只给 1 条核心关系（亲近）')
  assert.equal(net.weakHidden, 2, '对李星辞的 2 条弱关系应记为收起')
  assert.match(net.text, /默认收起/)
  const netAll = rg.networkForCharacter(p.id, '李星辞', { includeWeak: true })
  assert.equal(netAll.count, 3, 'includeWeak:true 才给全量')
  assert.equal(netAll.weakHidden, 0)
  const cast = rg.networkForCast(p.id, store.readProject(p.id).characters.slice(0, 2))
  assert.equal(cast.count, 1)
  assert.equal(cast.weakHidden, 3)
  assert.equal(rg.networkForCast(p.id, store.readProject(p.id).characters.slice(0, 2), { includeWeak: true }).count, 4)

  const ctx = { projectId: p.id, mode: 'novel' }
  const rd = await toolByName('read_relation_graph', 'novel', '').run(ctx, {})
  assert.equal(rd.count, 1, 'read_relation_graph 无参默认只给核心关系')
  assert.equal(rd.weakHidden, 3)
  assert.equal(rd.totalCount, 4)
  const rdAll = await toolByName('read_relation_graph', 'novel', '').run(ctx, { includeWeak: true })
  assert.equal(rdAll.count, 4)
  const rc = await toolByName('read_character', 'novel', '').run(ctx, { character: '李星辞' })
  assert.equal(rc.relationCount, 1)
  assert.equal(rc.relationWeakHidden, 2)
  assert.match(String(rc.relationNetwork), /晚晚/)
  assert.doesNotMatch(String(rc.relationNetwork), /老钟/, '默认不把弱关系喂给 Agent')
  const rcAll = await toolByName('read_character', 'novel', '').run(ctx, { character: '李星辞', includeWeak: true })
  assert.equal(rcAll.relationCount, 3)
  assert.match(String(rcAll.relationNetwork), /老钟/)
})

test('画布降噪（2026-12-26 晚）：核心关系默认视图 + 点角色进入局部图 + 按强度分档 + 箭头默认关', () => {
  const ui = read('renderer/relation-graph-ui.js')
  const css = read('renderer/novel-mode.css')
  assert.match(ui, /let scope = 'core'/, '默认只画核心关系')
  assert.match(ui, /cg-scope/, '顶栏要有「核心关系 / 全部关系」切换')
  assert.match(ui, /scope === 'all' \|\| isCoreRelation\(e\)/, '核心模式下弱关系不画')
  assert.match(ui, /function enterFocus\(id\)/, '点角色进入局部图')
  assert.match(ui, /function exitFocus\(\)/, '要能返回全图')
  assert.match(ui, /function computeFocusLayout\(\)/, '局部图用临时排布，不污染全图坐标')
  assert.match(ui, /egoLayout\(list, edges, focusId, \{ tierOf: closenessTier \}\)/, '局部图按亲疏排布')
  assert.match(ui, /if \(focusId\) return e\.from === focusId \|\| e\.to === focusId/, '局部图只画焦点直接相连的线，不画关系人之间的弦线')
  assert.match(ui, /class="cg-focusbar"/, '聚焦时顶部要有返回条')
  assert.match(ui, /tier-\$\{tier\}/, '连线按强度挂档位 class')
  assert.match(ui, /closenessTier, isCoreRelation/, '与 core 共用同一套亲疏分级')
  assert.match(css, /\.cg-edge\.tier-3 \.cg-edge-line \{ stroke-width: 2\.2; opacity: \.8; \}/, '亲密线最粗最深')
  assert.match(css, /\.cg-edge\.tier-1 \.cg-edge-line \{ stroke-width: 1\.3; opacity: \.44; \}/, '熟悉线次之')
  assert.match(css, /\.cg-edge\.weak \.cg-edge-line \{ stroke-width: 1; opacity: \.16; \}/, '弱关系细而淡')
  assert.match(css, /\.cg-edge\.weak \.cg-edge-label \{ display: none; \}/, '弱关系不显示标签')
  const arrow = /^\.cg-edge-arrow\s*\{([^}]*)\}/m.exec(css)
  assert.ok(arrow && /opacity:\s*0;/.test(arrow[1]), '箭头默认不画')
  assert.match(css, /\.cg-edge:hover \.cg-edge-arrow/, '悬浮或选中时再显示箭头')
})
