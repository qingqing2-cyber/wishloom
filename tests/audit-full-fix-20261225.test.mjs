/**
 * 「全修」红灯测试（2026-12-25 凌晨）：
 *  ① 混合检索吞关键词 / 重复项 / 假降级 / 假 semOk
 *  ④ 写作工具条 [object Object]、缺角色卡与线索上下文、假机检承诺（改真机检+自动回炉一次）
 *  ③ 短剧主提示词教调不存在的 render_film/film_engine_status 与危险的 delete_film 建议
 *  ② 模型分工 judge 死槽、write_doc_entry 错归 draft、用户润色意图被忽略
 *  ⑤ 游离测试不在 npm test、lineage.js 只被测试引用生产不用
 *  新事故：子任务「工具未挂载」——串壳坏回复在分组候选层被自动跳过 + 车道内兜底纠偏不直接收工
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-auditfix-home-'))
process.env.MANJU_STUDIO_HOME = HOME
const MAG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-auditfix-mag-'))
process.env.MAGPIE_HOME = MAG_DIR
process.env.MANJU_AGENT_AUTO_CONTINUE = '0'

const ROOT = path.resolve(import.meta.dirname, '..')
const store = await import('../core/store.js')
const caps = await import('../core/dsh-lite/index.js')
const blueprint = await import('../core/blueprint.js')
const novelDoc = await import('../core/novel-doc.js')
const manuscript = await import('../core/manuscript.js')
const threads = await import('../core/threads.js')
const library = await import('../core/library.js')
const embeddings = await import('../core/embeddings.js')
const novelLine = await import('../core/novel-line.js')
const routing = await import('../core/routing.js')
const tools = await import('../core/agent/tools.js')
const llmMod = await import('../core/llm.js')
const agent = await import('../core/agent/index.js')
caps.init(store.dataRoot())

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 起本地桩服务，handler(url, body) 返回 { status, json }；确保测试结束关掉。 */
async function stubServer(t, handler) {
  const calls = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      let parsed = null
      try { parsed = JSON.parse(body) } catch { /* raw */ }
      calls.push({ url: req.url, body: parsed })
      const out = handler(req.url, parsed, calls.length)
      res.writeHead(out.status || 200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(out.json ?? out))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => {
    server.closeAllConnections?.()
    try { server.close() } catch { /* 已关 */ }
  })
  return { port: server.address().port, calls, close: () => { server.closeAllConnections?.(); server.close() } }
}
const chatReply = (content) => ({
  id: 't', object: 'chat.completion',
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
})

// ═══ ① 混合检索 ═══

test('① hybrid：关键词路不被吞、每篇 docId 唯一且不重复、降级返回真关键词结果', async () => {
  const p = store.createProject({ title: '混合检索修复', mode: 'novel' })
  for (let i = 1; i <= 6; i++) {
    library.addText(p.id, { title: `药方${i}`, text: `第${i}份药方配伍讲究，药方君臣佐使。药方要加减。\n\n` + '无关后文。'.repeat(40) })
  }
  const kw = library.search(p.id, '药方', 10)
  assert.equal(kw.length, 6)
  const cfg = { baseUrl: 'http://127.0.0.1:1/v1', apiKey: '', model: 'BAAI/bge-m3', dim: 1024 }
  const h = await embeddings.hybrid(p.id, '药方', cfg, 10, { keywordSearch: (q, n) => library.search(p.id, q, n) })
  assert.equal(h.semOk, false, '语义没跑成功时 semOk 必须是 false')
  assert.ok(h.warning, '要有降级原因 warning')
  assert.equal(h.items.length, 6, `降级时 items 必须等于纯关键词的 6 篇，实际 ${h.items.length}`)
  const ids = h.items.map((x) => String(x.docId || ''))
  assert.ok(ids.every((id) => id && id !== 'undefined'), '每条 item 必须带真实 docId（不能是 undefined）')
  assert.equal(new Set(ids).size, ids.length, 'docId 不得重复')
})

test('① hybrid：索引为空时 semOk 不得为 true；有索引时 docId 不重复', async (t) => {
  const emb = await stubServer(t, (_url, body) => ({
    json: { object: 'list', data: (body?.input || []).map((_x, i) => ({ index: i, embedding: new Array(1024).fill(0).map((_, k) => (k === 0 ? 1 : 0)) })) },
  }))
  const cfg = { baseUrl: `http://127.0.0.1:${emb.port}/v1`, apiKey: 'k', model: 'BAAI/bge-m3', dim: 1024 }
  const p = store.createProject({ title: '空索引 semOk', mode: 'novel' })
  library.addText(p.id, { title: '资料甲', text: '药方两个字出现了，药方又是药方。' })
  const hEmpty = await embeddings.hybrid(p.id, '药方', cfg, 5, { keywordSearch: (q, n) => library.search(p.id, q, n) })
  assert.equal(hEmpty.semOk, false, '索引为空时 hybrid.semOk 不能假装 true')
  assert.ok(hEmpty.warning)

  await embeddings.buildIndex(p.id, cfg)
  const hBuilt = await embeddings.hybrid(p.id, '药方', cfg, 5, { keywordSearch: (q, n) => library.search(p.id, q, n) })
  assert.equal(hBuilt.semOk, true)
  const ids = hBuilt.items.map((x) => String(x.docId || ''))
  assert.ok(ids.every((id) => id && id !== 'undefined'))
  assert.equal(new Set(ids).size, ids.length)
})

test('① search_library：语义可用但请求故障时，退回关键词且 hits 真的是全量关键词结果', async (t) => {
  const emb = await stubServer(t, (_url) => ({ status: 500, json: { error: { message: 'emb down' } } }))
  const p = store.createProject({ title: '工具降级', mode: 'novel' })
  for (let i = 1; i <= 6; i++) library.addText(p.id, { title: `药方${i}`, text: `药方 ${i} 的药方内容，药方。`.repeat(10) })
  // 先起一个正常 embedding 服务建索引（借用另一个端口）
  const goodEmb = await stubServer(t, (_url, body) => ({
    json: { object: 'list', data: (body?.input || []).map((_x, i) => ({ index: i, embedding: Array.from({ length: 1024 }, (__, k) => (k === i % 10 ? 1 : 0)) })) },
  }))
  store.patchConfig({ retrieval: { providerId: '', baseUrl: `http://127.0.0.1:${goodEmb.port}/v1`, apiKey: 'k', model: 'BAAI/bge-m3', dim: 1024, metric: 'cosine' } })
  const rcfg = (await import('../core/retrieval-config.js')).retrievalCfg()
  await embeddings.buildIndex(p.id, rcfg)
  // 切成 500 坏服务（空间模型参数一致，canUseSemantic 仍为 true，但请求必 500）
  store.patchConfig({ retrieval: { providerId: '', baseUrl: `http://127.0.0.1:${emb.port}/v1`, apiKey: 'k', model: 'BAAI/bge-m3', dim: 1024, metric: 'cosine' } })
  const st = tools.toolByName('search_library', 'novel', '')
  const r = await st.run({ projectId: p.id, mode: 'novel' }, { query: '药方', mode: 'auto', limit: 20 })
  assert.equal(r.ok, true)
  assert.match(r.summary, /退回关键词/)
  assert.equal(r.hits.length, 6, `工具声称退回关键词就必须返回 6 条关键词命中，实际 ${r.hits.length}`)
})

// ═══ 新事故：子任务「工具未挂载」串壳 ═══

test('事故①：llm.chat 传 validateResponse 时，分组路由里的串壳坏回复被当作候选失败自动跳过', async (t) => {
  fs.writeFileSync(path.join(MAG_DIR, 'providers.json'), JSON.stringify({
    providers: [],
    groups: [{ id: 'auditmix1', name: '测试组', members: ['provA/badmodel', 'provB/goodmodel'], off: [] }],
  }))
  const srv = await stubServer(t, (_url, body) => {
    const m = String(body?.model || '')
    if (m === 'provB/goodmodel') {
      return { json: chatReply('{"thought":"好","tool":"read_manuscript","args":{"chapter":"C1"}}') }
    }
    // 组本身与坏成员返回 200 的串壳自然语言
    return { json: chatReply('目前无法执行：本会话实际可用的只有 Agent、ToolSearch 等工具，read_manuscript 工具未挂载。') }
  })
  const modelsSeen = []
  const r = await llmMod.chat({
    messages: [{ role: 'user', content: '读 C1' }],
    llm: { providerId: 'magpie', baseUrl: `http://127.0.0.1:${srv.port}/v1`, apiKey: 'x', model: 'group/auditmix1', kind: 'openai' },
    jsonMode: true,
    validateResponse: (txt) => !/工具未挂载|只有 Agent/.test(String(txt || '')),
  })
  for (const c of srv.calls) modelsSeen.push(c.body?.model)
  assert.match(String(r.text), /\"tool\"\s*:\s*\"read_manuscript\"/, `应自动换到好候选拿到工具 JSON，实际返回：${r.text}`)
  assert.ok(modelsSeen.includes('provB/goodmodel'), `必须尝试过下一个好成员候选，实际请求序列：${JSON.stringify(modelsSeen)}`)
})

test('事故②：子任务车道模型第一轮声称工具未挂载时不直接收工，给核验纠偏后继续执行真工具', async (t) => {
  const p = store.createProject({ title: '串壳纠偏', mode: 'novel' })
  const proj = store.readProject(p.id)
  proj.chapters = [{ id: 'C1', name: '第一章', volume: 1 }]
  store.writeProject(proj)
  manuscript.writeChapterText(p.id, 'C1', '原来的正文内容。'.repeat(20))

  const script = [
    '目前无法执行：本会话只有 Agent、ToolSearch 可用，chapter_brief 和 write_manuscript 工具未挂载。',
    JSON.stringify({ thought: '那我直接调工具试试', tool: 'read_manuscript', args: { chapter: 'C1' } }),
    JSON.stringify({ thought: '工具确实是通的', done: true, reply: '已确认可以调用 read_manuscript' }),
  ]
  let n = 0
  const srv = await stubServer(t, () => {
    n += 1
    return { json: chatReply(script[Math.min(n, script.length) - 1]) }
  })
  const pid = p.id
  await store.patchConfig({ llm: { active: 'fix-shell', providers: { 'fix-shell': { baseUrl: `http://127.0.0.1:${srv.port}/v1`, apiKey: 'x', model: 'm', kind: 'openai' } } } })
  await agent.agentSetMode(pid, 'full')
  await agent.agentSend(pid, '读取并确认', { depth: 1, providerId: 'fix-shell' })
  const hist = store.readProject(pid).agent.history || []
  const readDone = hist.some((m) => m.role === 'tool' && m.tool === 'read_manuscript' && m.ok !== false)
  assert.ok(readDone, `第一次说「工具未挂载」后应被纠偏并真的执行 read_manuscript，实际 history：${JSON.stringify(hist.map((m) => [m.role, m.tool, String(m.text || '').slice(0, 40)]))}`)
  assert.ok(hist.some((m) => String(m.text || m.feed || '').includes('已挂载') && m.role === 'tool'), '历史里要有一条系统核验「工具已挂载」的纠偏消息')
  assert.ok(n >= 3, `应至少发起 3 次模型请求（报错→纠偏重试→工具→完成），实际 ${n} 次`)
})

// ═══ ④ 写作工具条 ═══

function makeRichBook() {
  const p = store.createProject({ title: '工具条上下文修复', mode: 'novel' })
  const proj = store.readProject(p.id)
  proj.chapters = [{ id: 'C1', name: '第一章 雨夜', volume: 1 }, { id: 'C2', name: '第二章 西厢', volume: 1 }, { id: 'C3', name: '第三章 夜雨', volume: 1 }]
  proj.characters = [{ id: 'CH01', name: '沈砚秋', role: '主角', identity: '身份暗号：前朝女官卧底当铺', personality: '性格暗号：外冷内热', speakingStyle: '说话短促' }]
  store.writeProject(proj)
  novelDoc.addEntry(p.id, 'outline', 'chapter', { title: '第二章 西厢', body: '章纲暗号句：她半夜翻墙进西厢房偷看蓝皮账册', chapter: 'C2' })
  novelDoc.addEntry(p.id, 'settings', 'place', { title: '西厢房', body: '设定暗号句：西厢房地板下埋着前朝金印，地板永远干燥' })
  threads.addThread(p.id, { name: '蓝皮账册', note: '线索暗号句：账册最后一页记着知府私生子的名字', planted: 1, due: 3 })
  manuscript.writeChapterText(p.id, 'C1', '雨夜里她推开门，烛火晃了一下。'.repeat(20))
  blueprint.patchBlueprint(p.id, 'C2', { hook: '账册最后一页有名字' })
  return p
}

test('④ 写作工具条 draft / check：不再出现 [object Object]，设定正文、线索备注与角色身份都进上下文', async (t) => {
  const p = makeRichBook()
  const cleanBody = '她轻轻推开门，看见桌上的蓝皮册子，伸手把灯芯拨亮了一些。'.repeat(20)
  const prompts = []
  const srv = await stubServer(t, (_url, body) => {
    prompts.push((body?.messages || []).map((m) => String(m.content || '')).join('\n'))
    return { json: chatReply(cleanBody) }
  })
  store.patchConfig({ llm: { active: 'nl1', providers: { nl1: { baseUrl: `http://127.0.0.1:${srv.port}/v1`, apiKey: 'x', model: 'm', kind: 'openai' } } }, writing: { wordsPerChapter: 40 } })

  const d = await novelLine.run(p.id, 'draft', { chapterId: 'C2', overwrite: true })
  assert.ok(d.text)
  assert.ok(d.deslop && typeof d.deslop === 'object' && d.deslop.ran === true, 'draft 落盘后必须真实执行机检并返回 deslop 结果')

  const checkBody = JSON.stringify({ issues: [] })
  prompts.length = 0
  const srv2 = await stubServer(t, (_url, body) => {
    prompts.push((body?.messages || []).map((m) => String(m.content || '')).join('\n'))
    return { json: chatReply(checkBody) }
  })
  // 给 check 槽指定到 srv2
  store.patchConfig({ llm: { active: 'nl2', providers: { nl2: { baseUrl: `http://127.0.0.1:${srv2.port}/v1`, apiKey: 'x', model: 'm', kind: 'openai' } } } })
  await novelLine.run(p.id, 'check', { chapterId: 'C1' })
  const checkPrompt = prompts[0] || ''
  const draftPrompt = (await evalDraftPrompt(p.id))

  assert.ok(!draftPrompt.includes('[object Object]'), 'draft 项目现状不得出现 [object Object]')
  assert.ok(!checkPrompt.includes('[object Object]'), 'check 项目现状不得出现 [object Object]')
  for (const [label, pr] of [['draft', draftPrompt], ['check', checkPrompt]]) {
    assert.ok(pr.includes('西厢房地板下埋着前朝金印'), `${label} 必须包含设定条目正文`)
    assert.ok(pr.includes('知府私生子'), `${label} 必须包含线索怎么收备注`)
  }
  assert.ok(draftPrompt.includes('前朝女官卧底'), 'draft 必须把角色卡身份带给写正文的模型')
  assert.ok(draftPrompt.includes('【本章蓝图】'), 'draft 蓝图标签应为【本章蓝图】而不是【后续章节蓝图】')
  assert.ok(!draftPrompt.includes('【后续章节蓝图】'), '不得再把本章蓝图误标为【后续章节蓝图】')
  assert.ok(!draftPrompt.includes('check-ai-patterns.js'), '无工具的写作工具条 prompt 不应再命令模型去跑脚本')
})

async function evalDraftPrompt(pid) {
  const srv = await stubServer({ after() {} }, () => ({ json: chatReply('她推开门走进西厢，烛火照亮了桌上的册子。'.repeat(20)) }))
  try {
    store.patchConfig({ llm: { active: 'nl-cap', providers: { 'nl-cap': { baseUrl: `http://127.0.0.1:${srv.port}/v1`, apiKey: 'x', model: 'm', kind: 'openai' } } }, writing: { wordsPerChapter: 40 } })
    await novelLine.run(pid, 'draft', { chapterId: 'C2', overwrite: true })
    return srv.calls.map((c) => (c.body?.messages || []).map((m) => String(m.content || '')).join('\n')).join('\n')
  } finally {
    srv.close()
  }
}

test('④ 机检复扫是真执行：第一稿机检命中 review_required 时自动回炉一次并如实报告前后数字', async (t) => {
  const p = makeRichBook()
  // 破折号密集句（已实测触发 em-dash review_required），重复足够长超过 40 字下限
  const badBody = '他没有说话——空气像凝固了——门外的风刮进来——烛火跳了一下——他转身——脚步停住。'.repeat(8)
  const cleanBody = '他停住脚步，看着桌上的蓝皮册子，伸手把窗关好，又回头看了一眼门外的雨。'.repeat(25)
  const script = [badBody, cleanBody]
  let n = 0
  const srv = await stubServer(t, () => {
    const text = script[Math.min(n, script.length - 1)]
    n += 1
    return { json: chatReply(text) }
  })
  store.patchConfig({ llm: { active: 'nlfix', providers: { nlfix: { baseUrl: `http://127.0.0.1:${srv.port}/v1`, apiKey: 'x', model: 'm', kind: 'openai' } } }, writing: { wordsPerChapter: 40 } })
  const r = await novelLine.run(p.id, 'draft', { chapterId: 'C3', overwrite: true })
  assert.equal(n, 2, `第一稿机检命中 review_required 应触发 1 次回炉（共 2 次模型调用），实际 ${n} 次`)
  assert.ok(!manuscript.readChapterText(p.id, 'C3').includes('——'), '落库的应该是回炉后的干净稿')
  assert.ok(r.deslop && r.deslop.before && r.deslop.after, '返回值要带机检前后数字 deslop.before / deslop.after')
  assert.ok(r.deslop.before.review_required > 0, '初稿机检应测出 review_required')
  assert.equal(r.deslop.after.review_required, 0, '回炉后机检 review_required 应清零')
})

// ═══ ③ 短剧主提示词剪片段 ═══

test('③ prompts/agent.md 第 15 条改用主 Agent 真实拥有的 render_chapter，不再教调剪辑师工具；suggestTools 不推荐删除类工具', () => {
  const md = fs.readFileSync(path.join(ROOT, 'prompts/agent.md'), 'utf8')
  assert.ok(md.includes('`render_chapter`'), '主提示词剪片段应指向主 Agent 的 render_chapter 工具')
  assert.ok(!md.includes('先 `film_engine_status`'), '不得再让主 Agent 先调 film_engine_status')
  assert.ok(!md.includes('再 `render_film`'), '不得再让主 Agent 直接调 render_film')
  assert.ok(md.includes('剪辑师'), '应说明 render_film / 剪映精修工具归剪辑师（或剪映草稿已默认走 render_chapter）')

  const near = tools.suggestTools('render_film', 'drama')
  assert.ok(!near.some((n) => n.startsWith('delete_')), `render_film 的相近工具建议绝不能推荐删除工具，实际 ${near}`)
  const near2 = tools.suggestTools('film_engine_status', 'drama')
  assert.ok(!near2.some((n) => n.startsWith('delete_')), `film_engine_status 也不能推荐删除工具`)
})

test('③ 主 Agent 调 film_engine_status / render_film 时返回的纠错提示明确指向 render_chapter、不含 delete_film', async (t) => {
  const p = store.createProject({ title: '短剧剪片纠错', mode: 'drama' })
  const script = [
    JSON.stringify({ thought: '试旧指令', tool: 'film_engine_status', args: {} }),
    JSON.stringify({ thought: '完', done: true, reply: '知道了' }),
  ]
  let n = 0
  const srv = await stubServer(t, () => { const t = script[Math.min(n, script.length - 1)]; n += 1; return { json: chatReply(t) } })
  store.patchConfig({ llm: { active: 'dr1', providers: { dr1: { baseUrl: `http://127.0.0.1:${srv.port}/v1`, apiKey: 'x', model: 'm', kind: 'openai' } } }, agent: { autoContinue: false } })
  await agent.agentSetMode(p.id, 'full')
  await agent.agentSend(p.id, '剪一下', { providerId: 'dr1' })
  const hist = store.readProject(p.id).agent.history || []
  const m = hist.find((x) => x.role === 'tool' && x.tool === 'film_engine_status')
  assert.ok(m, '要有调用 film_engine_status 的工具结果记录，实际 n=' + n + ' 请求数=' + srv.calls.length + ' 各请求url=' + JSON.stringify(srv.calls.map(c=>c.url)) + ' hist=' + JSON.stringify(hist.map(x=>[x.role,x.tool,x.text&&x.text.slice(0,50)])))
  assert.ok(!String(m.text).includes('delete_film'), `报错文本不能出现 delete_film 联想，实际：${m.text}`)
  assert.ok(String(m.text).includes('render_chapter') || String(m.text).includes('剪辑师'), '应指引到 render_chapter 或剪辑师')
})

// ═══ ② 模型分工 ═══

test('② stageForTool 与 pickStage：write_doc_entry 归 structure，体检归 judge，用户本轮意图驱动四槽', () => {
  assert.equal(routing.stageForTool('write_doc_entry'), 'structure', '写章纲/设定条目工具应归定结构')
  assert.equal(routing.stageForTool('audit_manuscript'), 'judge', 'audit_manuscript 应归判结构/校验')
  assert.equal(routing.stageForTool('audit_chapter'), 'judge', 'audit_chapter 应归判结构/校验')

  const baseTool = (tool) => ({ role: 'tool', tool, text: 'ok' })
  const s1 = { history: [{ role: 'tool', tool: 'write_manuscript' }, { role: 'user', text: '帮我把这一章润色去 AI 味' }, baseTool('read_manuscript')] }
  assert.equal(routing.pickStage(s1), 'check', '用户要润色时，读完正文这一步应仍用 check（查与改）槽')

  const s2 = { history: [{ role: 'user', text: '给下一章写章纲和大纲细纲' }, baseTool('read_chapter')] }
  assert.equal(routing.pickStage(s2), 'structure', '用户要写章纲大纲时应使用 structure 槽')

  const s3 = { history: [{ role: 'tool', tool: 'write_manuscript' }, { role: 'user', text: '给这一章做体检审计' }, baseTool('read_manuscript')] }
  assert.equal(routing.pickStage(s3), 'judge', '用户要求体检审计时应使用 judge 槽（judge 不再死槽）')

  const s4 = { history: [{ role: 'user', text: '继续' }, baseTool('write_manuscript')] }
  assert.equal(routing.pickStage(s4), 'draft', '无特定意图「继续」时保持按工具推导（draft）')
})

test('② toolsForMode 上四槽都有真实工具命中（judge 不再 0 命中）', () => {
  const names = tools.toolsForMode('novel').map((t) => t.name)
  const count = (stage) => names.filter((n) => routing.stageForTool(n) === stage).length
  assert.ok(count('judge') >= 1, `judge 命中工具数 ${count('judge')}`)
  assert.ok(count('structure') >= 1, 'structure 应有工具命中')
  assert.ok(count('draft') >= 1, 'draft 应有工具命中')
})

// ═══ ⑤ 游离测试收拢 + lineage.js 接进生产 ═══

test('⑤ package.json 的 npm test 覆盖 renderer/ 与 core/ 下的游离测试；subagent.js 生产接入 lineage.js', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  assert.ok(/renderer\/.*test\.mjs/.test(pkg.scripts.test), `npm test 未收 renderer/*.test.mjs：${pkg.scripts.test}`)
  assert.ok(/core\/.*test\.mjs/.test(pkg.scripts.test), `npm test 未收 core/ 下测试：${pkg.scripts.test}`)

  const subSrc = fs.readFileSync(path.join(ROOT, 'core/dsh-lite/bundles/subagent.js'), 'utf8')
  assert.ok(subSrc.includes('agent/lineage.js'), 'subagent.js 必须 import core/agent/lineage.js（不再只被测试引用）')
  assert.ok(subSrc.includes('lineage.stamp(') || /stamp\(/.test(subSrc.replace(/\/\*[\s\S]*?\*\//g, '')), 'spawn/fork 血缘要用 lineage.stamp 生成')
})

