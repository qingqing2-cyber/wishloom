/**
 * 本章依据接进 Agent（2026-12-24）。
 *
 * 用户问：「写正文的时候是不是不会自动按章纲里的出场角色、设定去读角色卡和设定？」
 * 现状确实是不会 —— 全靠模型自己想起来调 read_character / read_doc_entry，它一偷懒
 * 就照着名字瞎写。这里把「蓝图挂的卡」变成写正文前绕不过去的一步：
 *   ① read_blueprint 顺手把挂着的角色卡与设定条目带上；
 *   ② 新工具 chapter_brief 一次拿齐（章纲 + 蓝图 + 角色卡 + 设定 + 待收的线 + 上章结尾）；
 *   ③ write_manuscript 前置门：这一章挂了角色/设定而这轮还没读过依据 → 先拦一次让它去读。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-brief-agent-'))
process.env.MANJU_STUDIO_HOME = home
process.env.MANJU_AGENT_AUTO_CONTINUE = '0'

const store = await import('../core/store.js')
const caps = await import('../core/dsh-lite/index.js')
const blueprint = await import('../core/blueprint.js')
const novelDoc = await import('../core/novel-doc.js')
const manuscript = await import('../core/manuscript.js')
const tools = await import('../core/agent/tools.js')
const agent = await import('../core/agent/index.js')
caps.init(store.dataRoot())

function makeBook() {
  const p = store.createProject({ title: '依据接线', mode: 'novel' })
  const proj = store.readProject(p.id)
  proj.chapters = [
    { id: 'C1', name: '第一章 雨夜', volume: 1 },
    { id: 'C2', name: '第二章 当铺', volume: 1 },
  ]
  proj.characters = [
    { id: 'CH01', name: '沈月', role: '主角', identity: '当铺学徒，认得玉佩', speakingStyle: '短句，爱反问' },
    { id: 'CH02', name: '陈九', role: '配角', identity: '当铺掌柜' },
  ]
  store.writeProject(proj)
  novelDoc.addEntry(p.id, 'settings', 'place', { title: '后库', body: '堆旧账本，门常年锁着。' })
  novelDoc.addEntry(p.id, 'settings', 'item', { title: '半块玉佩', body: '缺口对得上后库账本。' })
  blueprint.patchBlueprint(p.id, 'C2', {
    role: '推进',
    purpose: '让她第一次起疑',
    keyEvents: '- 当铺对账\n- 她看见自己的名字',
    hook: '账本上写着她的名字',
    castRefs: 'CH01｜沈月\n陈九',
    settingRefs: '后库\n半块玉佩',
    threads: '玉佩缺口',
  })
  return p
}

const run = async (name, args, projectId) => {
  const t = tools.toolByName(name, 'novel', '')
  assert.ok(t, `工具 ${name} 应在小说模式的工具表里`)
  return t.run({ projectId, mode: 'novel', projectMode: 'novel', candidateMode: false }, args)
}

test('read_blueprint 顺手把挂着的角色卡与设定带上（并标记 briefFor）', async () => {
  const p = makeBook()
  const r = await run('read_blueprint', { chapter: 'C2' }, p.id)
  assert.equal(r.ok, true)
  assert.equal(r.briefFor, 'C2', '要标上「这是哪一章的依据」，前置门靠它认')
  assert.equal(r.briefCounts.characters, 2)
  assert.equal(r.briefCounts.settings, 2)
  assert.match(r.brief, /当铺学徒/)
  assert.match(r.brief, /门常年锁着/)
  assert.match(r.summary, /角色卡 2 本、设定 2 条/)
})

test('新工具 chapter_brief：一次拿齐章纲 + 蓝图 + 角色卡 + 设定 + 待收的线 + 上章结尾', async () => {
  const p = makeBook()
  const t = tools.toolByName('chapter_brief', 'novel', '')
  assert.ok(t, '要有 chapter_brief')
  assert.equal(t.kind, 'read', '它是只读的')
  assert.equal(tools.toolByName('chapter_brief', 'drama', ''), null, '短剧模式看不到这个工具（它是小说那批）')
  // 给第二章写一条章纲，第一章留一段正文当「上章结尾」
  const ch1 = novelDoc.addEntry(p.id, 'outline', 'chapter', { title: '第二章 当铺', body: '当铺对账，她看见自己的名字。', chapter: 'C2' })
  assert.ok(ch1.id)
  manuscript.writeChapterText(p.id, 'C1', '雨停了。' .repeat(40) + '她把玉佩塞回袖子里，转身出门。')
  const r = await t.run({ projectId: p.id, mode: 'novel', projectMode: 'novel' }, { chapter: 'C2' })
  assert.equal(r.ok, true)
  assert.equal(r.briefFor, 'C2')
  assert.match(r.outline, /当铺对账/)
  assert.match(r.blueprint, /结尾钩子/)
  assert.match(r.brief, /短句，爱反问/)
  assert.equal(typeof r.threads.length, 'number')
  assert.match(r.prevTail, /转身出门/)
  assert.match(r.summary, /依据齐了/)
})

test('save_blueprint 能写这两格（Agent 自己写也落得进去）', async () => {
  const p = makeBook()
  const r = await run('save_blueprint', {
    chapter: 'C1',
    hook: '门外站着昨天那个死人',
    castRefs: 'CH02｜陈九',
    settingRefs: '半块玉佩',
  }, p.id)
  assert.equal(r.ok, true)
  const bp = blueprint.readBlueprints(p.id).byId.C1
  assert.equal(bp.castRefs, 'CH02｜陈九')
  assert.equal(bp.settingRefs, '半块玉佩')
  const back = await run('read_blueprint', { chapter: 'C1' }, p.id)
  assert.match(back.brief, /缺口对得上后库账本/)
})

// ── 前置门：走一遍真循环（本地桩模型），确认「没读依据就别写正文」真的拦得住 ──

async function jsonServer(handler) {
  const requests = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      let parsed = null
      try { parsed = JSON.parse(body) } catch { /* raw */ }
      requests.push({ url: req.url, body: parsed })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(handler(requests.length, parsed)))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    requests,
    port: server.address().port,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve) }),
  }
}

const reply = (content) => ({
  id: 't', object: 'chat.completion',
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
})

test('写正文前置门：这一章挂了角色/设定却没读依据 → 先拦一次，读完再写就放行', async () => {
  const p = makeBook()
  store.patchConfig({
    writing: { wordsPerChapter: 60 },
    agent: { autoContinue: false },
  })
  const body = '她'.repeat(400)
  // 脚本：读一个 Skill（绕开 Skill 前置门，只测这一道）→ 直接写正文（应被拦）→ 读本章依据 → 再写（应放行）
  const script = [
    { thought: '先按规矩读个技能', tool: 'read_skill', args: { name: 'novel-chapter-sop' } },
    { thought: '直接写', tool: 'write_manuscript', args: { chapter: 'C2', text: body } },
    { thought: '那我先读依据', tool: 'chapter_brief', args: { chapter: 'C2' } },
    { thought: '照着卡写', tool: 'write_manuscript', args: { chapter: 'C2', text: body } },
    { thought: '完', done: true, reply: '写好了' },
  ]
  const srv = await jsonServer((n) => reply(JSON.stringify(script[Math.min(n, script.length) - 1])))
  store.patchConfig({ llm: { active: 'bg', providers: { bg: { baseUrl: `http://127.0.0.1:${srv.port}/v1`, apiKey: 'x', model: 'm', kind: 'openai' } } } })
  await agent.agentSetMode(p.id, 'full')
  const events = []
  const r = await agent.agentSend(p.id, '把第二章正文写出来', { providerId: 'bg', onEvent: (e) => events.push(e) })
  assert.equal(r.action, 'done')

  // 原始历史（agentState 会裁字段，门标记要从 project.json 读）
  const hist = store.readProject(p.id).agent.history || []
  const gate = hist.find((m) => m.briefGate === 'C2')
  assert.ok(gate, '第一次 write_manuscript 应被前置门拦下并留下记录')
  assert.match(gate.text, /本章依据/)
  assert.match(gate.text, /chapter_brief/)
  const tried = hist.filter((m) => m.tool === 'write_manuscript' && !m.skillGate)
  assert.equal(tried[0].ok, false, '第一次（被拦）不该算写成功')
  assert.equal(tried[tried.length - 1].ok, true, '读完依据后那次应该真写进去')
  assert.ok(hist.some((m) => m.briefFor === 'C2'), '读过依据要留下 briefFor')
  assert.ok(events.some((e) => e.type === 'progress' && /先读本章依据/.test(String(e.text || ''))))
  assert.match(manuscript.readChapterText(p.id, 'C2'), /她她/)
  await srv.close()
})

test('没挂角色/设定的章节不拦（别给老项目凭空加门槛）', async () => {
  const p = makeBook()
  store.patchConfig({
    writing: { wordsPerChapter: 60 },
    agent: { autoContinue: false },
  })
  const script = [
    { thought: '先读技能', tool: 'read_skill', args: { name: 'novel-chapter-sop' } },
    { thought: '写', tool: 'write_manuscript', args: { chapter: 'C1', text: '雨'.repeat(400) } },
    { thought: '完', done: true, reply: '写好了' },
  ]
  const srv = await jsonServer((n) => reply(JSON.stringify(script[Math.min(n, script.length) - 1])))
  store.patchConfig({ llm: { active: 'bg2', providers: { bg2: { baseUrl: `http://127.0.0.1:${srv.port}/v1`, apiKey: 'x', model: 'm', kind: 'openai' } } } })
  await agent.agentSetMode(p.id, 'full')
  const r = await agent.agentSend(p.id, '把第一章写出来', { providerId: 'bg2' })
  assert.equal(r.action, 'done')
  const hist = store.readProject(p.id).agent.history || []
  assert.ok(!hist.some((m) => m.briefGate), 'C1 没挂角色/设定，不该拦')
  const w = hist.filter((m) => m.tool === 'write_manuscript')
  assert.equal(w.length, 1, '应该只写一次')
  assert.equal(w[0].ok, true)
  await srv.close()
})
