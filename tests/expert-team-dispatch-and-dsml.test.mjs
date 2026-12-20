/**
 * 2026-12-19 晚：专家团「主理人不派活、自己干」+ 模型漏 DSML 工具调用标记 的回归测试。
 * 全部本地临时目录 + 假模型 HTTP 服务，不联网、不花余额、不碰真实项目。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-team-dispatch-'))
process.env.MANJU_STUDIO_HOME = home

const ex = await import('../core/experts/index.js')
const runtime = await import('../core/experts/runtime.js')
const tools = await import('../core/agent/tools.js')
const cont = await import('../core/agent/continuation.js')
const store = await import('../core/store.js')
const agent = await import('../core/agent/index.js')
const capIndex = await import('../core/dsh-lite/index.js')
capIndex.init(home)

function writePkg(dir, { name, expertType, lead, members = [] }) {
  fs.mkdirSync(path.join(dir, '.codebuddy-plugin'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'agents'), { recursive: true })
  const md = (id, body) => `---\nname: ${id}\ndescription: ${id}\nprofession:\n  zh: ${id}\ndisplayName:\n  zh: ${id}\n---\n# ${id}\n${body}\n`
  fs.writeFileSync(path.join(dir, 'agents', `${lead.id}.md`), md(lead.id, lead.body), 'utf8')
  for (const m of members) fs.writeFileSync(path.join(dir, 'agents', `${m.id}.md`), md(m.id, m.body), 'utf8')
  fs.writeFileSync(path.join(dir, '.codebuddy-plugin', 'plugin.json'), JSON.stringify({
    name,
    version: '1.0.0',
    expertType,
    displayName: { zh: name },
    agents: [`./agents/${lead.id}.md`, ...members.map((m) => `./agents/${m.id}.md`)],
    ...(expertType === 'team' ? { teamInfo: { leadAgent: lead.id, memberAgents: members.map((m) => m.id) } } : {}),
  }, null, 2), 'utf8')
}

const pkgBase = path.join(home, 'pkgs')
writePkg(path.join(pkgBase, 'team-novel'), {
  name: 'team-novel',
  expertType: 'team',
  lead: { id: 'lead', body: 'LEAD_TEAM_SENTINEL 你是主理人，不亲自干活。' },
  members: [
    { id: 'writer', body: 'MEMBER_WRITER_SENTINEL 你负责写正文。' },
    { id: 'outliner', body: 'MEMBER_OUTLINER_SENTINEL 你负责写蓝图。' },
  ],
})
writePkg(path.join(pkgBase, 'single-drama'), {
  name: 'single-drama',
  expertType: 'agent',
  lead: { id: 'director', body: 'SINGLE_SENTINEL 你是单人导演。' },
})

test('DSML 兜底解析：invoke + args JSON / 平铺参数 都能还原成 {tool,args}', () => {
  const raw = [
    '<｜DSML｜ calls>',
    '<｜DSML｜ invoke name="run_command">',
    '<｜DSML｜ parameter name="args" string="false">{"command": "echo hi", "timeoutMs": 3000}</｜DSML｜ parameter>',
    '<｜DSML｜ parameter name="tool" string="true">run_command</｜DSML｜ parameter>',
    '</｜DSML｜ invoke>',
    '</｜DSML｜ calls>',
  ].join('\n')
  assert.equal(cont.hasDsmlMarkup(raw), true)
  const got = cont.parseDsmlToolCalls(raw)
  assert.equal(got.length, 1)
  assert.equal(got[0].tool, 'run_command')
  assert.deepEqual(got[0].args, { command: 'echo hi', timeoutMs: 3000 })

  const flat = '<｜DSML｜ calls><｜DSML｜ invoke name="read_blueprint"><｜DSML｜ parameter name="chapter" string="true">C157</｜DSML｜ parameter><｜DSML｜ parameter name="tool" string="true">read_blueprint</｜DSML｜ parameter></｜DSML｜ invoke></｜DSML｜ calls>'
  const got2 = cont.parseDsmlToolCalls(flat)
  assert.equal(got2.length, 1)
  assert.equal(got2[0].tool, 'read_blueprint')
  assert.deepEqual(got2[0].args, { chapter: 'C157' })
  assert.deepEqual(cont.parseDsmlToolCalls('{"tool":"project_info","args":{}}'), [])
})

test('专家团主理人：动手类工具从工具表拿掉（只能派活/查阅/汇总）；成员车道与单人专家不受限', () => {
  ex.installFromDir(path.join(pkgBase, 'team-novel'), { mode: 'novel' })
  ex.installFromDir(path.join(pkgBase, 'single-drama'), { mode: 'drama' })
  ex.setActiveExpert('novel', 'team-novel')

  const leadNames = tools.toolsForMode('novel').map((t) => t.name)
  // 该有的：派活 + 只读查阅 + 协调/导出
  for (const n of ['expert_team_dispatch', 'project_info', 'read_blueprint', 'read_manuscript', 'list_doc_entries', 'set_progress', 'export_manuscript', 'read_skill']) {
    assert.ok(leadNames.includes(n), `主理人工具表应有 ${n}`)
  }
  // 不该有的：成员动手的活
  for (const n of ['write_manuscript', 'save_blueprint', 'write_doc_entry', 'write_character', 'patch_chapter', 'add_chapter', 'write_library_doc', 'write_book_detail', 'write_file', 'edit_file', 'run_command', 'shell', 'plant_thread']) {
    assert.equal(leadNames.includes(n), false, `主理人工具表不该有 ${n}`)
    assert.equal(tools.toolByName(n, 'novel'), null, `主理人 toolByName(${n}) 应为 null`)
  }
  assert.ok(tools.toolByName('expert_team_dispatch', 'novel'), '派活工具可用')
  assert.match(tools.teamLeadBlockedHint('save_blueprint', 'novel'), /expert_team_dispatch/, '主理人点到被拿掉的工具时应提示去派活')
  assert.equal(tools.teamLeadBlockedHint('read_blueprint', 'novel'), '', '只读工具不该被拦')

  // 成员车道（withMemberRole）里：全量工具照常给（成员要写正文/蓝图/跑命令）
  const memberNames = runtime.withMemberRole({ pkg: ex.activeExpertPackage('novel'), member: { id: 'writer' }, mode: 'novel' }, () =>
    tools.toolsForMode('novel').map((t) => t.name))
  for (const n of ['write_manuscript', 'save_blueprint', 'write_doc_entry', 'write_file', 'edit_file', 'run_command']) {
    assert.ok(memberNames.includes(n), `成员车道应有 ${n}`)
  }
  assert.equal(tools.toolByName('expert_team_dispatch', 'novel') !== null, true)

  // 单人专家（不是团）：不限制，write_file / edit_file 照常
  ex.setActiveExpert('drama', 'single-drama')
  assert.ok(tools.toolByName('write_file', 'drama'), '单人专家应保留 write_file')
  assert.ok(tools.toolsForMode('drama').some((t) => t.name === 'edit_file'), '单人专家应保留 edit_file')
  assert.equal(tools.toolByName('expert_team_dispatch', 'drama'), null, '单人专家没有派活工具')
})

test('主理人提示里写明「必须派活、不许自己动手」的硬规矩', () => {
  const pkg = ex.activeExpertPackage('novel')
  const lead = runtime.buildLeadPrompt({ pkg, mode: 'novel', catalog: '' })
  assert.ok(lead.includes('专家团成员名册'))
  assert.ok(lead.includes('expert_team_dispatch'))
  assert.ok(lead.includes('成员的专业活一律派活'), '缺「一律派活」硬规矩')
  assert.ok(lead.includes('第一步先调用 expert_team_dispatch'), '缺「第一步先派活」硬规矩')
  assert.ok(!lead.includes('简单到不值得派活的事可以自己做'), '旧的「可以自己做」口子必须删掉')
})

test('假模型漏出 DSML 工具调用：认成动作执行，不再当成回复存进历史', async () => {
  ex.setActiveExpert('novel', 'team-novel')
  const reqs = []
  const server = http.createServer((req, res) => {
    let b = ''
    req.on('data', (c) => (b += c))
    req.on('end', () => {
      reqs.push(b)
      const n = reqs.length
      const content = n === 1
        ? '<｜DSML｜ calls>\n<｜DSML｜ invoke name="project_info">\n<｜DSML｜ parameter name="args" string="false">{"x": 1}</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>'
        : JSON.stringify({ reply: 'FALLBACK_OK_9', done: true })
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
    store.patchConfig({ llm: { active: 'fake', providers: { fake: { label: '假', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'x', model: 'm', kind: 'openai' } } } })
    const p = store.createProject({ title: 'DSML兜底', mode: 'novel' })
    await agent.agentReset(p.id)
    await agent.agentSetMode(p.id, 'step')
    const r = await agent.agentSend(p.id, '继续', { providerId: 'fake' })
    assert.equal(r.action, 'done')
    assert.match(String(r.text || ''), /FALLBACK_OK_9/)
    const st = await agent.readAgentState(p.id)
    const h = st.history || []
    assert.ok(h.some((m) => m.role === 'tool' && m.tool === 'project_info'), 'DSML 里的 project_info 应被真正执行')
    assert.equal(h.some((m) => m.role === 'assistant' && String(m.text || '').includes('｜DSML｜')), false, 'DSML 原文不该被当成回复存进历史')
    // 第一次请求是主理人：工具表里没有 write_manuscript（被拿掉），有 expert_team_dispatch
    // （提示词正文/名册里会提到 write_manuscript 这个名字当反例，所以只看【工具表】那一段）
    const firstBody = JSON.parse(reqs[0] || '{}')
    const sys = String((firstBody.messages || []).find((m) => m.role === 'system')?.content || '')
    const catalog = sys.slice(sys.indexOf('【工具表】'))
    assert.ok(catalog.includes('- expert_team_dispatch（'), '主理人工具表里应有派活工具')
    assert.equal(catalog.includes('- write_manuscript（'), false, '主理人工具表里不该有 write_manuscript')
    assert.equal(catalog.includes('- save_blueprint（'), false, '主理人工具表里不该有 save_blueprint')
    assert.equal(catalog.includes('- write_file（'), false, '主理人工具表里不该有 write_file')
  } finally {
    await new Promise((r) => server.close(r))
  }
})

test('历史里残留的 DSML 助手消息：发给模型前换成中性占位，不再毒化下一轮', () => {
  // 通过 buildWireMessages 的间接入口验证：用 readAgentState 写一条 DSML 助手消息，再跑一轮假模型，看请求里没有 DSML 原文
  // （上面 e2e 已覆盖写入路径；这里直接验证 wire 渲染函数的净化行为由请求体体现）
  const p = store.createProject({ title: 'DSML历史净化', mode: 'novel' })
  return (async () => {
    await agent.agentReset(p.id)
    await agent.agentSetMode(p.id, 'step')
    const st = await agent.readAgentState(p.id)
    st.history.push({ role: 'assistant', text: '<｜DSML｜ calls>\n<｜DSML｜ invoke name="run_command">…</｜DSML｜ invoke>', at: Date.now() })
    await agent.saveAgentStateForTest(p.id, st)
    const reqs = []
    const server = http.createServer((req, res) => {
      let b = ''
      req.on('data', (c) => (b += c))
      req.on('end', () => {
        reqs.push(b)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'fake', object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify({ reply: 'CLEAN_OK', done: true }) }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }))
      })
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    try {
      store.patchConfig({ llm: { active: 'fake', providers: { fake: { label: '假', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'x', model: 'm', kind: 'openai' } } } })
      const r = await agent.agentSend(p.id, '继续', { providerId: 'fake' })
      assert.match(String(r.text || ''), /CLEAN_OK/)
      const body = reqs[0] || ''
      assert.equal(/<｜DSML｜/.test(body), false, '发给模型的请求里不能再带 DSML 原文')
      assert.ok(body.includes('回复格式坏了'), '应替换成中性占位说明')
    } finally {
      await new Promise((r) => server.close(r))
    }
  })()
})
