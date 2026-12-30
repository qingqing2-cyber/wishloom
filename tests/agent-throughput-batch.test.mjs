/**
 * 2026-12-26 11:20 实测神烦 113~1056 任务三连阻塞：
 *  1) read_relation_graph 无参返回 28,466 字（network 6000 字 + relations 全量 2 万字重复），撑爆子车道还诱发 tool_read 取回套娃；
 *  2) write_doc_entry 续写必须传「已写全文+新增」，且返回把 entry 全文再塞回历史 → 文档越长越不愿写、写了又超上下文；
 *  3) expert_team_dispatch 同步串行只能一次跑 1 个成员，主对话被锁死，无法实现 3 条子车道并行。
 * 本文件全部用本地临时目录 + 本地假模型 HTTP 服务验证，不联网不花钱。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-throughput-'))
process.env.MANJU_STUDIO_HOME = home

const store = await import('../core/store.js')
const tools = await import('../core/agent/tools.js')
const rel = await import('../core/relation-graph.js')
const ex = await import('../core/experts/index.js')
const capIndex = await import('../core/dsh-lite/index.js')
capIndex.init(home)

test('① read_relation_graph 无参全量不再双份吐数据：150 条时返回 JSON 小于 1 万字且 count 正确', async () => {
  const p = await store.createProject({ title: '关系瘦身', mode: 'novel' })
  const chars = []
  for (let i = 1; i <= 30; i++) chars.push({ id: `C${i}`, name: `角色${i}` })
  p.characters = chars
  await store.writeProject(p.id, p)
  const edges = []
  let n = 0
  for (let i = 1; i <= 30 && n < 150; i++) {
    for (let j = 1; j <= 30 && n < 150; j++) {
      if (i === j) continue
      edges.push({ id: `e${n}`, from: `C${i}`, to: `C${j}`, kind: '同伴关系', closeness: '熟悉', callName: `称呼${i}号`, history: '共同经历过一些事。'.repeat(15), updatedAt: Date.now() })
      n++
    }
  }
  rel.saveRelationGraph(p.id, { version: 1, positions: {}, edges })
  const t = tools.toolByName('read_relation_graph', 'novel')
  const r = await t.run({ projectId: p.id, mode: 'novel' }, {})
  assert.ok(r.ok)
  assert.equal(r.count, 150)
  const size = JSON.stringify(r).length
  assert.ok(size < 10000, `全量关系网返回 ${size} 字，仍会把车道预算撑爆`)
  assert.match(String(r.summary || '') + String(r.network || ''), /character/, '需提示用 character 参数查单人完整字段')
})

test('② write_doc_entry 支持 append:true 增量追加，返回结果不再夹带整篇正文', async () => {
  const p = await store.createProject({ title: '追加测试', mode: 'novel' })
  const t = tools.toolByName('write_doc_entry', 'novel')
  const ctx = { projectId: p.id, mode: 'novel' }
  const r1 = await t.run(ctx, { section: 'settings', group: 'world', title: '第113~162章基准', body: '第一批（113~117章）\n- 人物甲' })
  assert.ok(r1.ok, r1.summary)
  const id = r1.entry?.id
  assert.ok(id)
  const r2 = await t.run(ctx, { section: 'settings', group: 'world', id, append: true, body: '第二批（118~122章）\n- 人物乙' })
  assert.ok(r2.ok, r2.summary)
  const nd = await import('../core/novel-doc.js')
  const doc = nd.readDoc(p.id)
  const entry = doc.settings.world.find((x) => x.id === id)
  assert.ok(entry.body.includes('人物甲'), '追加不能把旧正文弄丢')
  assert.ok(entry.body.includes('人物乙'), '追加的新正文要落进去')
  assert.ok(entry.body.indexOf('人物甲') < entry.body.indexOf('人物乙'), '追加应接在旧正文后面')
  assert.match(r2.summary, /已追加|续写/, 'summary 要说明这次是追加')
  const retSize = JSON.stringify(r2).length
  assert.ok(retSize < 1500, `write_doc_entry 返回了 ${retSize} 字（把整篇正文塞回上下文）`)
})

test('③ expert_team_dispatch 支持 tasks 批量并发：一次传 3 个任务应并行执行而不是排队串行', async () => {
  // 准备双成员专家包（复用命名规则）
  const dir = path.join(home, 'pkgs', 'team-throughput')
  fs.mkdirSync(path.join(dir, '.codebuddy-plugin'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'agents'), { recursive: true })
  const md = (id) => `---\nname: ${id}\ndescription: ${id}\nprofession:/n  zh: ${id}\ndisplayName:/n  zh: ${id}\n---\n# ${id}\n你是成员 ${id}\n`
  fs.writeFileSync(path.join(dir, 'agents', 'lead.md'), md('lead'), 'utf8')
  for (const m of ['writer', 'outliner']) fs.writeFileSync(path.join(dir, `agents/${m}.md`), md(m), 'utf8')
  fs.writeFileSync(path.join(dir, '.codebuddy-plugin', 'plugin.json'), JSON.stringify({
    name: 'team-throughput', version: '1.0.0', expertType: 'team', displayName: { zh: '并发团' },
    agents: ['./agents/lead.md', './agents/writer.md', './agents/outliner.md'],
    teamInfo: { leadAgent: 'lead', memberAgents: ['writer', 'outliner'] },
  }), 'utf8')
  ex.installFromDir(dir, { mode: 'novel' })
  ex.setActiveExpert('novel', 'team-throughput')

  let inflight = 0
  let maxInflight = 0
  const seenTasks = []
  const server = http.createServer((req, res) => {
    let b = ''
    req.on('data', (c) => (b += c))
    req.on('end', async () => {
      inflight++
      if (inflight > maxInflight) maxInflight = inflight
      let tag = 'unknown'
      for (const t of ['TAG_ALPHA_1', 'TAG_BETA_2', 'TAG_GAMMA_3']) if (b.includes(t)) tag = t
      if (!seenTasks.includes(tag)) seenTasks.push(tag)
      await new Promise((r) => setTimeout(r, 700))
      inflight--
      const content = JSON.stringify({ reply: `DONE_${tag}`, done: true })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'fake', object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    store.patchConfig({ llm: { active: 'fakeT', providers: { fakeT: { label: '假并发', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'x', model: 'm', kind: 'openai' } } } })
    const p = await store.createProject({ title: '并发派活项目', mode: 'novel' })
    const t = tools.toolByName('expert_team_dispatch', 'novel')
    assert.ok(t)
    const t0 = Date.now()
    const r = await t.run({ projectId: p.id, mode: 'novel', depth: 0, signal: null }, {
      tasks: [
        { member: 'writer', task: '任务 TAG_ALPHA_1：只做这一小段，直接回复结论', goal: '回复' },
        { member: 'outliner', task: '任务 TAG_BETA_2：只做这一小段，直接回复结论', goal: '回复' },
        { member: 'writer', task: '任务 TAG_GAMMA_3：只做这一小段，直接回复结论', goal: '回复' },
      ],
    })
    const elapsed = Date.now() - t0
    assert.ok(r.ok, JSON.stringify(r).slice(0, 300))
    for (const tag of ['TAG_ALPHA_1', 'TAG_BETA_2', 'TAG_GAMMA_3']) assert.ok(seenTasks.includes(tag), `没派出去：${tag}`)
    assert.ok(maxInflight >= 2, `3 个任务最大同时请求数=${maxInflight}（串行=1），没有并发执行！elapsed=${elapsed}ms`)
    assert.ok(elapsed < 1900, `总耗时 ${elapsed}ms 接近串行（3×700=2100ms+），应并行完成`)
    const s = String(r.summary || '')
    assert.ok(s.includes('DONE_TAG_ALPHA_1') && s.includes('DONE_TAG_BETA_2') && s.includes('DONE_TAG_GAMMA_3'), '汇总里要带回三份成员结论')
  } finally {
    await new Promise((r) => server.close(r))
  }
})

test('④ tasks 里单个任务超时不会把整批挂死：到点中止、其余照常返回', async () => {
  const dir2 = path.join(home, 'pkgs', 'team-timeout')
  fs.mkdirSync(path.join(dir2, '.codebuddy-plugin'), { recursive: true })
  fs.mkdirSync(path.join(dir2, 'agents'), { recursive: true })
  const md2 = (id) => `---\nname: ${id}\ndescription: ${id}\nprofession:/n  zh: ${id}\ndisplayName:/n  zh: ${id}\n---\n# ${id}\n你是成员 ${id}\n`
  fs.writeFileSync(path.join(dir2, 'agents', 'lead.md'), md2('lead'), 'utf8')
  fs.writeFileSync(path.join(dir2, 'agents/slowpoke.md'), md2('slowpoke'), 'utf8')
  fs.writeFileSync(path.join(dir2, '.codebuddy-plugin', 'plugin.json'), JSON.stringify({
    name: 'team-timeout', version: '1.0.0', expertType: 'team', displayName: { zh: '超时团' },
    agents: ['./agents/lead.md', './agents/slowpoke.md'],
    teamInfo: { leadAgent: 'lead', memberAgents: ['slowpoke'] },
  }), 'utf8')
  ex.installFromDir(dir2, { mode: 'novel' })
  ex.setActiveExpert('novel', 'team-timeout')
  // 假模型永远不回（挂住），验证超时把它掰断
  const hangServer = http.createServer((req, res) => {
    req.on('data', () => {})
    req.on('end', () => { /* 故意不回应，模拟挂死 */ })
  })
  await new Promise((r) => hangServer.listen(0, '127.0.0.1', r))
  try {
    store.patchConfig({ llm: { active: 'fakeHang', providers: { fakeHang: { label: '假挂起', baseUrl: `http://127.0.0.1:${hangServer.address().port}/v1`, apiKey: 'x', model: 'm', kind: 'openai' } } } })
    const p = await store.createProject({ title: '超时项目', mode: 'novel' })
    const t = tools.toolByName('expert_team_dispatch', 'novel')
    const t0 = Date.now()
    const r = await t.run({ projectId: p.id, mode: 'novel', depth: 0, signal: null }, {
      tasks: [{ member: 'slowpoke', task: '超时测试 TAG_HANG', goal: '回复', timeoutMs: 250 }],
    })
    const elapsed = Date.now() - t0
    assert.ok(elapsed < 2500, `单任务超时后整批 ${elapsed}ms 才返回，超时机制没生效`)
    assert.equal(r.ok, false, '超时的任务不能算完成')
    assert.match(String(r.summary || ''), /未完成|暂停|失败/, '汇总要说明该任务未完成')
    // 2026-12-26 14:46 实测：超时被写成「被你暂停了…先别自动重派，等用户说继续」，
    // 主对话于是整条流水线停摆 1 小时。超时文案必须与用户暂停分开，并允许重派该段。
    assert.match(String(r.summary || ''), /不是用户暂停/, '超时要说明不是用户暂停')
    assert.match(String(r.summary || ''), /重派/, '超时要告诉主对话可以重派这一段')
  } finally {
    hangServer.closeAllConnections?.()
    await new Promise((r) => hangServer.close(r))
  }
})
