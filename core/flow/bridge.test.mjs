/**
 * 能力总闸 + 3 个元工具的契约测试。
 *
 * 验两件最要紧的事：
 *   ① 41 个本地动作都从 flowCall 这一个口子走得通，且 describe / 清单同源。
 *      （29 个 read + 10 个 local-write + 2 个 gen：gen 是本地 ComyFlash 引擎，
 *        不出网不花钱但真跑模型，所以单独一档，不能混进 read。）
 *   ② 用户 m02960 的硬要求：只读元工具 flow_read **绝不能**执行本地写动作，
 *      本地写元工具 flow_stage **绝不能**执行只读动作；两个 allow-list 从
 *      bridge.js 动态算出来、互斥，且 step 档下 flow_stage 是 text 会停等点头。
 *
 * 全部本地纯数据，零模型零网络零余额。
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'manju-bridge-'))
process.env.MANJU_STUDIO_HOME = sandbox
after(() => { try { fs.rmSync(sandbox, { recursive: true, force: true }) } catch {} })

const bridge = await import('./bridge.js')
const {
  FLOW_ACTIONS, FLOW_ABILITY_ACTIONS, FLOW_TASK_CENTER_ACTIONS,
  FLOW_ABILITY_CATEGORIES, flowCall,
} = bridge
const { TOOLS, toolByName, toolCatalog } = await import('../agent/tools.js')

const readActions = FLOW_ACTIONS.filter((a) => a.kind === 'read').map((a) => a.action)
const writeActions = FLOW_ACTIONS.filter((a) => a.kind === 'local-write').map((a) => a.action)
const genActions = FLOW_ACTIONS.filter((a) => a.kind === 'gen').map((a) => a.action)

test('清单：41 个能力，kind 只有 read / local-write / gen，动作名不重复', () => {
  assert.equal(FLOW_ACTIONS.length, 41)
  const names = FLOW_ACTIONS.map((a) => a.action)
  assert.equal(new Set(names).size, names.length, '动作名不能重')
  assert.ok(FLOW_ACTIONS.every((a) => a.action && a.label && a.desc && ['read', 'local-write', 'gen'].includes(a.kind)))
  assert.equal(new Set(readActions).size, readActions.length)
  assert.equal(new Set(writeActions).size, writeActions.length)
  assert.equal(new Set(genActions).size, genActions.length)
  assert.equal(readActions.length + writeActions.length + genActions.length, FLOW_ACTIONS.length)
  for (const a of writeActions) assert.ok(!readActions.includes(a), `动作 ${a} 同时挂在读和写`);
  for (const a of genActions) {
    assert.ok(!readActions.includes(a), `动作 ${a} 同时挂在读和生成`);
    assert.ok(!writeActions.includes(a), `动作 ${a} 同时挂在写和生成`);
  }
})

test('分组：任务中心记账归 task-center，能力清单只列真正要手点的', () => {
  // 用户 2026-11-15：「能力清单里还有任务中心这些东西，这些不应该在任务中心里面吗」
  assert.ok(FLOW_ACTIONS.every((a) => ['task-center', 'ability'].includes(a.group)), '每项都要有 group')

  const tcNames = FLOW_TASK_CENTER_ACTIONS.map((a) => a.action).sort()
  assert.deepEqual(tcNames, [
    'beginRun', 'cancelRun', 'clearFinished', 'completeStage',
    'failStage', 'resumeRun', 'skipStage', 'stagePlan', 'taskCenter',
  ])
  // 记账动作一个都不能漏进能力清单
  for (const a of tcNames) {
    assert.ok(!FLOW_ABILITY_ACTIONS.some((x) => x.action === a), `${a} 不该出现在能力清单`)
  }
  // 能力清单是真给人用的，不能空
  assert.ok(FLOW_ABILITY_ACTIONS.length >= 20, '能力清单要留够手动动作')
  assert.ok(FLOW_ABILITY_ACTIONS.some((a) => a.action === 'reviewShots'), '审分镜表这种要留着')
  // 两份加起来就是全部，不能有动作两边都不在
  assert.equal(FLOW_TASK_CENTER_ACTIONS.length + FLOW_ABILITY_ACTIONS.length, FLOW_ACTIONS.length)
})

test('分类：能力清单每项都有 category，界面才能按类摆成面板而不是一个长下拉', () => {
  // 用户 2026-11-15 第二轮：「能力清单还是很杂乱啊」——29 项挤在一个下拉里仍然乱。
  // 每项必须有 category，而且同一 category 的文案不能有三种写法飘着。
  for (const a of FLOW_ABILITY_ACTIONS) {
    assert.ok(a.category, `${a.action} 缺 category`)
    assert.equal(typeof a.category, 'string')
  }
  const cats = [...new Set(FLOW_ABILITY_ACTIONS.map((a) => a.category))]
  assert.ok(cats.length >= 5 && cats.length <= 9, `分类数不合理：${cats.length} 类`)

  // 分类要有顺序表，界面照它排，别按对象键序随机摆
  assert.ok(Array.isArray(FLOW_ABILITY_CATEGORIES), '缺分类顺序表')
  assert.deepEqual([...FLOW_ABILITY_CATEGORIES].sort(), [...cats].sort(), '顺序表要覆盖全部分类，不多不少')

  // 每个分类都得有两项以上，否则不如并进别的类
  for (const c of FLOW_ABILITY_CATEGORIES) {
    const n = FLOW_ABILITY_ACTIONS.filter((a) => a.category === c).length
    assert.ok(n >= 2, `分类「${c}」只有 ${n} 项，太碎`)
  }
})

test('describe：清单 / 11 阶段 / 协议同源，且未认动作抛错不吞', async () => {
  const d = await flowCall('describe', {})
  assert.equal(d.actions, FLOW_ACTIONS)
  assert.equal(d.stages.length, 11)
  assert.equal(d.stages[0].id, 'ingest')
  assert.equal(d.stages.at(-1).id, 'deliver')
  assert.equal(d.protocolVersion, '2025-11-25')
  await assert.rejects(() => flowCall('__not_a_real_action__', {}), /不认的能力：__not_a_real_action__/)
})

test('总闸路由：本地读写动作都能从 flowCall 走，不调模型不联网', async () => {
  // 只读：审一段空分镜（返回确定问题，不抛）
  const review = await flowCall('reviewShots', { shots: [] })
  assert.equal(review.ok, false)
  assert.ok(Array.isArray(review.remaining), 'reviewShots 回的是 remaining 错误清单')
  assert.ok(review.remaining.length >= 1)
  // 只读：阶段计划
  const plan = await flowCall('stagePlan', { fromStage: 'images' })
  assert.deepEqual(plan.plan, ['images', 'videos', 'voice', 'audios', 'edit', 'deliver'])
  // 只读：风格参数
  const style = await flowCall('styleParams', { params: { artStyle: '赛璐璐', strength: 9 } })
  assert.equal(style.params.strength, 1, 'strength 要被 clamp 到 1')
  assert.match(style.hint, /全片统一风格/)
  // 只读：情绪配音轨
  const track = await flowCall('emotionTrack', { shots: [{ duration: 2, line: '[开心]今天真好！' }] })
  assert.equal(track.track.cues.length, 1)
  // 只读：反向 MCP 用法只给说明，不含启动动作
  const info = await flowCall('mcpServerInfo', {})
  assert.equal(info.readOnly, true)
  assert.equal(info.transport, 'stdio')
  assert.match(info.note, /写\/生成工具一律不开放/)

  // 本地写：阶段 checkpoint 全链路（断点幂等，不重复消费额度）
  const pid = 'bridge-proj'
  const r0 = await flowCall('beginRun', { projectId: pid, opts: { runId: 'bridge-r1', stages: ['ingest', 'outline', 'script'], meta: { source: 'bridge.test' } } })
  assert.equal(r0.run.status, 'running')
  const r1 = await flowCall('completeStage', { projectId: pid, runId: 'bridge-r1', stage: 'ingest' })
  assert.equal(r1.run.completed.length, 1)
  const r2 = await flowCall('completeStage', { projectId: pid, runId: 'bridge-r1', stage: 'ingest' })
  assert.equal(r2.run.completed.length, 1, '重复 complete 不重跑')
  const r3 = await flowCall('resumeRun', { projectId: pid, runId: 'bridge-r1' })
  assert.deepEqual(r3.completed, ['ingest'])
  assert.equal(r3.nextStage, 'outline')
  const center = await flowCall('taskCenter', { projectId: pid })
  assert.equal(center.summary.total, 1)
  // 断点真落盘
  assert.ok(fs.existsSync(path.join(sandbox, 'projects', pid, '.tasks', 'flow-runs.json')))
})

test('applyStyle 是唯一写项目 JSON 的动作：写盘且入参只读式返回', async () => {
  const pid = 'bridge-style'
  const store = await import('../store.js')
  await store.writeProject(pid, { id: pid, title: '风格测试', chapters: [{ id: 'C01', name: '第一章' }] })
  const applied = await flowCall('applyStyle', {
    projectId: pid,
    params: { artStyle: '水墨东方', palette: ['#111111', '#eeeeee'], strength: 0.9 },
  })
  assert.equal(applied.written, true)
  assert.match(applied.hint, /全片统一风格/)
  const project = await store.readProject(pid)
  assert.match(String(project.styleHint || ''), /全片统一风格/)
  assert.match(String(project.chapters[0].styleHint || ''), /全片统一风格/)
})

test('4 个元工具：toolCatalog 只多 4 个，kind 分档正确', () => {
  const flows = TOOLS.filter((t) => t.name.startsWith('flow_'))
  assert.deepEqual(flows.map((t) => t.name), ['flow_describe', 'flow_read', 'flow_stage', 'flow_gen'])
  assert.deepEqual(flows.map((t) => t.kind), ['read', 'read', 'text', 'gen'])
  const cat = toolCatalog()
  assert.match(cat, /flow_describe（read）/)
  assert.match(cat, /flow_stage（text）/)
  assert.match(cat, /flow_gen（gen）/)
  assert.ok(FLOW_ACTIONS.every((action) => !TOOLS.some((tool) => tool.name === action.action)), '能力保持经 4 个元工具调用，不铺成独立工具')
  // 真正花钱的外部调用仍是 gen，没被本地能力改档
  assert.equal(toolByName('mcp_call')?.kind, 'gen')
  assert.equal(toolByName('flow_stage')?.kind, 'text')
  assert.equal(toolByName('flow_gen')?.kind, 'gen')
})

test('动态 allow-list：read 口子挡掉全部写动作，stage 口子挡掉全部读动作', async () => {
  const ctx = { projectId: 'allow-proj' }
  const read = toolByName('flow_read')
  const stage = toolByName('flow_stage')
  const describe = toolByName('flow_describe')

  for (const action of writeActions) {
    const r = await read.run(ctx, { action, payload: {} })
    assert.equal(r.ok, false, `flow_read 不该放行写动作 ${action}`)
    assert.match(r.summary, /只能调只读能力/)
  }
  for (const action of genActions) {
    const r = await read.run(ctx, { action, payload: {} })
    assert.equal(r.ok, false, `flow_read 不该放行生成动作 ${action}`)
    assert.match(r.summary, /只能调只读能力/)
  }
  for (const action of readActions) {
    const r = await stage.run(ctx, { action, payload: {} })
    assert.equal(r.ok, false, `flow_stage 不该放行只读动作 ${action}`)
    assert.match(r.summary, /只调本地写能力/)
  }

  // 空 action / 瞎写也挡住
  assert.equal((await read.run(ctx, {})).ok, false)
  assert.equal((await stage.run(ctx, { action: 'mcp_call' })).ok, false)

  // describe 永远可读
  const d = await describe.run(ctx, {})
  assert.equal(d.ok, true)
  assert.equal(d.actions.length, 41)

  // 正向：只读动作经 flow_read 真跑通，并自动补 projectId
  const r = await read.run(ctx, { action: 'stagePlan', payload: { fromStage: 'shots' } })
  assert.equal(r.ok, true)
  assert.deepEqual(r.plan, ['shots', 'characters', 'images', 'videos', 'voice', 'audios', 'edit', 'deliver'])

  // 正向：写动作经 flow_stage 真跑通；用 beginRun 的 meta 回显验 projectId 真带进去了
  const w = await stage.run(ctx, { action: 'beginRun', payload: { opts: { runId: 'allow-r1', stages: ['ingest'], meta: { via: 'flow_stage' } } } })
  assert.equal(w.ok, true)
  assert.equal(w.run.meta.via, 'flow_stage')
  const center = await flowCall('taskCenter', { projectId: 'allow-proj' })
  assert.equal(center.summary.total, 1, 'projectId 从 ctx 自动补进 bridge，断点落在 allow-proj')
})
