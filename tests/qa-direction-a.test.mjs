/**
 * 方向 A QA 修复回归（2026-12-18）：A2/A3/A4/A6/A7/A9/A10/A11/A12。
 *
 * 全部隔离在临时 MANJU_STUDIO_HOME；模型用本地桩 HTTP server，不碰 userdata。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const previousHome = process.env.MANJU_STUDIO_HOME
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-qa-a-'))
process.env.MANJU_STUDIO_HOME = home
process.env.MANJU_AGENT_AUTO_CONTINUE = '0'

const store = await import('../core/store.js')
const llm = await import('../core/llm.js')
const multiKey = await import('../core/multi-key.js')
const compact = await import('../core/compact.js')
const toolOutput = await import('../core/tool-output.js')
const policy = await import('../core/agent/policy.js')
const chapterLength = await import('../core/chapter-length.js')
const caps = await import('../core/dsh-lite/index.js')
const agent = await import('../core/agent/index.js')
caps.init(store.dataRoot())

after(() => {
  if (previousHome === undefined) delete process.env.MANJU_STUDIO_HOME
  else process.env.MANJU_STUDIO_HOME = previousHome
  fs.rmSync(home, { recursive: true, force: true })
})

async function jsonServer(handler) {
  const requests = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      let parsed = null
      try { parsed = JSON.parse(body) } catch { /* raw */ }
      requests.push({ url: req.url, body: parsed })
      try {
        const reply = handler(requests.length, parsed, req)
        if (reply?.__sse) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end(reply.__sse)
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(reply))
      } catch (e) {
        res.writeHead(500)
        res.end(String(e?.stack || e))
      }
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return { port, requests, close: () => new Promise((resolve) => server.close(resolve)) }
}

function oaiReply(content, finish = 'stop') {
  return {
    id: 't', object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: finish }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }
}

function llmOf(port, extra = {}) {
  return { providerId: 'x', label: 'fake', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'x', model: 'm', kind: 'openai', ...extra }
}

// ── A2 截断跨通道统一 code='TRUNCATED' ───────────────────────────────

test('A2 所有文本通道的截断都抛 code=TRUNCATED（Anthropic / Responses / Ollama / Stream / OpenAI 空+length）', async () => {
  const cut = '{"thought":"写","tool":"write_manuscript","args":{"text":"半截'
  // Anthropic stop_reason max_tokens
  {
    const srv = await jsonServer(() => ({ id: 'm', type: 'message', role: 'assistant', content: [{ type: 'text', text: cut }], stop_reason: 'max_tokens' }))
    await assert.rejects(
      llm.chat({ messages: [{ role: 'user', content: 'hi' }], llm: llmOf(srv.port, { kind: 'anthropic' }) }),
      (e) => e.code === 'TRUNCATED' && /输出被截断/.test(e.message) && /拆成两三次写/.test(e.message),
    )
    await srv.close()
  }
  // Responses incomplete + 半截 text
  {
    const srv = await jsonServer(() => ({ id: 'r1', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [{ type: 'message', content: [{ type: 'output_text', text: cut }] }] }))
    await assert.rejects(
      llm.chat({ messages: [{ role: 'user', content: 'hi' }], llm: llmOf(srv.port, { apiStyle: 'responses' }) }),
      (e) => e.code === 'TRUNCATED',
    )
    await srv.close()
  }
  // Ollama done_reason length
  {
    const srv = await jsonServer(() => ({ model: 'm', message: { role: 'assistant', content: cut }, done: true, done_reason: 'length' }))
    await assert.rejects(
      llm.chat({ messages: [{ role: 'user', content: 'hi' }], llm: llmOf(srv.port, { kind: 'ollama', needsKey: false }) }),
      (e) => e.code === 'TRUNCATED',
    )
    await srv.close()
  }
  // Stream SSE finish_reason length
  {
    const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: cut }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] })}\n\ndata: [DONE]\n\n`
    const srv = await jsonServer(() => ({ __sse: sse }))
    await assert.rejects(
      llm.chatStream({ messages: [{ role: 'user', content: 'hi' }], llm: llmOf(srv.port) }),
      (e) => e.code === 'TRUNCATED',
    )
    await srv.close()
  }
  // OpenAI chat 空内容 + length 也要带 code（以前是普通 Error）
  {
    const srv = await jsonServer(() => oaiReply('', 'length'))
    await assert.rejects(
      llm.chat({ messages: [{ role: 'user', content: 'hi' }], llm: llmOf(srv.port) }),
      (e) => e.code === 'TRUNCATED',
    )
    await srv.close()
  }
})

// ── A3 多 Key 轮换不把 TRUNCATED 当额度用尽 ──────────────────────────

test('A3 多 Key 遇到 TRUNCATED 不轮换、不冷却 key，原样保留 code', async () => {
  const srv = await jsonServer(() => oaiReply('{"tool":"write_', 'length'))
  store.patchConfig({
    llm: { active: 'mk', providers: { mk: { baseUrl: `http://127.0.0.1:${srv.port}/v1`, apiKey: 'key-one\nkey-two', model: 'm', kind: 'openai' } } },
  })
  let err
  try {
    await llm.chat({ messages: [{ role: 'user', content: 'hi' }], llm: { providerId: 'mk' } })
  } catch (e) { err = e }
  assert.equal(err?.code, 'TRUNCATED')
  assert.equal(srv.requests.length, 1, '不该拿第二个 key 再撞一次')
  let state = null
  try { state = JSON.parse(fs.readFileSync(path.join(home, 'multi-key-state.json'), 'utf8')) } catch { /* 没写就是好事 */ }
  assert.deepEqual(Object.keys(state?.exhausted?.mk || {}), [], '两个 key 都不该被冷却')
  assert.equal(multiKey.KEY_EXHAUST_PATTERN.test(err.message), false, '截断文案不该命中额度正则')
  await srv.close()
})

// ── A4 车道压缩：摘要在，车道隔离 ────────────────────────────────────

test('A4 车道保存保留 compact 摘要头，且主对话读不到子任务摘要/原文', async () => {
  const p = await store.createProject({ title: 'LaneFix', mode: 'novel' })
  const head = { role: 'compact', blockId: 'c-lane', text: '子任务摘要内容', at: 1, wireSkip: false }
  const kept = Array.from({ length: 88 }, (_, i) => ({ role: 'tool', tool: 'read_skill', ok: true, text: `old${i}`, wireSkip: true, at: 2 + i }))
  const recent = Array.from({ length: 12 }, (_, i) => ({ role: 'user', text: `new${i}`, at: 200 + i }))
  let laneState = null
  await agent.withLane('sub-1', async () => {
    await agent.saveAgentStateForTest(p.id, { history: [head, ...kept, ...recent], mode: 'step' })
    laneState = await agent.readAgentState(p.id)
  })
  assert.equal(laneState.history[0].role, 'compact', '摘要头不能被 slice(-80) 切掉')
  assert.equal(laneState.history[0].blockId, 'c-lane')
  assert.ok(laneState.history.length <= 81)

  // 子任务车道压出来的块带 lane 标识；主对话 history 不该出现它
  const laneHist = Array.from({ length: 10 }, (_, i) => ({ role: 'tool', tool: 'read_skill', ok: true, text: `子任务资料第${i}段`, feed: `子任务资料第${i}段 ` + '子任务内容'.repeat(200), at: i + 1 }))
  const cr = await compact.maybeCompact(p.id, laneHist, { budget: 100, growth: 0, lane: 'sub-2', chat: async () => ({ text: '' }) })
  assert.ok(cr.block, '应当产出一个压缩块')
  const stored = compact.blocks(p.id).find((b) => b.id === cr.block.id)
  assert.equal(stored.lane, 'sub-2', '压缩块必须带 lane 标识')
  assert.equal(agent.withCompactHeadsForTest(p.id, []).length, 0, '主对话不该还原子任务摘要')
  const laneHeads = agent.withCompactHeadsForTest(p.id, [], 'sub-2')
  assert.equal(laneHeads.length, 1)
  assert.equal(laneHeads[0].blockId, cr.block.id)
})

// ── A6 坏动作形态识别 ────────────────────────────────────────────────

test('A6 lookLikeActionText 认缺字段对象和 JSON 数组动作，不误伤正常文字/合法回复', () => {
  assert.equal(agent.looksLikeActionText('{"foo":"bar","chapter":"C01"}'), true)
  assert.equal(agent.looksLikeActionText('[{"thought":"读","tool":"read_chapter","args":{"chapter":"C01"}}]'), true)
  assert.equal(agent.looksLikeActionText('```json\n[{"tool":"read_chapter","args":{}}]\n```'), true)
  assert.equal(agent.looksLikeActionText('{"reply":"已经读完了"}'), false)
  assert.equal(agent.looksLikeActionText('{"done":true}'), false)
  assert.equal(agent.looksLikeActionText('卷二详版已读到 13 个剧情弧。'), false)
  assert.equal(agent.looksLikeActionText('{笑} 我这就去写。'), false)
})

// ── A7/A10/A6 live：formatErrors 暴露 + 坏 JSON 事件 + agentSend 清 queue ──

test('A7/A10 坏 JSON 纠正发 progress 事件；agentState 暴露 formatErrors 与 queue；agentSend 清残留 queue', async () => {
  const srv = await jsonServer((n) => (n === 1 ? oaiReply('{"foo":"bar","chapter":"C01"}') : oaiReply(JSON.stringify({ reply: '收到', done: true }))))
  store.patchConfig({
    writing: { wordsPerChapter: 800 },
    agent: { autoContinue: false },
    llm: { active: 'ag', providers: { ag: { baseUrl: `http://127.0.0.1:${srv.port}/v1`, apiKey: 'x', model: 'm', kind: 'openai' } } },
  })
  const p = await store.createProject({ title: 'EventFix', mode: 'novel' })
  const proj = store.readProject(p.id)
  proj.agent = { ...(proj.agent || {}), queue: [{ tool: 'project_info', args: {}, thought: '上一轮残留' }] }
  store.writeProject(proj)
  const before = await agent.agentState(p.id)
  assert.deepEqual(before.queue.map((q) => q.tool), ['project_info'], 'agentState 应能看到残留 queue')

  const events = []
  const r = await agent.agentSend(p.id, '随便聊一句', { providerId: 'ag', onEvent: (e) => events.push(e) })
  assert.equal(r.action, 'done')
  assert.equal(srv.requests.length, 2, '残留 queue 不该先执行；第一次请求应是处理用户新话')
  const st = await agent.agentState(p.id)
  assert.deepEqual(st.queue, [], 'agentSend 应清掉残留 queue')
  assert.equal(st.formatErrors.length, 1)
  assert.equal(st.formatErrors[0].code, 'missing_action')
  assert.ok(events.some((e) => e.type === 'progress' && /格式纠正/.test(String(e.text || ''))), '坏 JSON 纠正必须有可见事件')
  assert.ok(!st.history.some((m) => m.tool === 'project_info'), '残留 queue 动作不该执行')
  await srv.close()
})

// ── A9 compact 统计 & tool-output 并发写 ─────────────────────────────

test('A9 compact block.chars 不含 wireSkip 旧原文；tool-output 并发 save 不丢明细、不留临时文件', async () => {
  const p = await store.createProject({ title: 'StatsFix', mode: 'novel' })
  const oldSkipped = Array.from({ length: 4 }, (_, i) => ({ role: 'tool', tool: 'read_chapter', ok: true, text: '跳过旧原文'.repeat(500), wireSkip: true, at: i }))
  const fresh = Array.from({ length: 10 }, (_, i) => ({ role: 'tool', tool: 'read_chapter', ok: true, text: `新内容${i}`, feed: `新内容${i} ` + '甲'.repeat(200), at: 10 + i }))
  const expectedChars = fresh.reduce((n, m) => n + String(m.feed || m.text || '').length, 0)
  const cr = await compact.maybeCompact(p.id, [...oldSkipped, ...fresh], { budget: 100, growth: 0, chat: async () => ({ text: '' }) })
  assert.ok(cr.block)
  assert.equal(cr.block.chars, expectedChars, 'chars 只统计真实待压内容，不含 wireSkip 旧原文')
  const status = compact.status(p.id)
  assert.ok(status.savedChars <= expectedChars, 'savedChars 不该高于真实压掉的内容')

  const ids = await Promise.all(Array.from({ length: 20 }, (_, i) => Promise.resolve().then(() => toolOutput.save(p.id, 'grep', `明细-${i}`))))
  const listed = toolOutput.list(p.id)
  assert.equal(listed.length, 20, '并发写入不能丢明细')
  for (const id of ids) assert.ok(listed.some((x) => x.id === id))
  const dir = store.projectPath(p.id)
  const leftovers = fs.readdirSync(dir).filter((f) => /\.agent-tool-outputs\.json\.(tmp|lock)/.test(f))
  assert.deepEqual(leftovers, [], `留下了临时文件：${leftovers.join(', ')}`)
})

// ── A11 shell 别名纳入写工具 ─────────────────────────────────────────

test('A11 shell/run_command 算写工具：沙箱/方案模式/审批档位一致', () => {
  assert.equal(policy.isWriteTool({ name: 'shell', kind: 'write' }), true)
  assert.equal(policy.isWriteTool({ name: 'run_command', kind: 'write' }), true)
  assert.equal(policy.isWriteTool({ name: 'write_file', kind: 'write' }), true)
  assert.equal(policy.isWriteTool({ name: 'read', kind: 'read' }), false)
  assert.equal(policy.shouldAsk('auto', { name: 'shell', kind: 'write' }), true, '半自动档跑命令也要问')
  assert.equal(policy.shouldAsk('auto', { name: 'write_file', kind: 'write' }), false, '半自动档普通写字仍自动')
  assert.equal(policy.shouldAsk('step', { name: 'shell', kind: 'write' }), true)
})

// ── A12 Agent 字数退回文案走 JSON 协议 ───────────────────────────────

test('A12 Agent 字数退回反馈不说「只输出完整正文」，要求 write_manuscript JSON 动作', () => {
  const text = chapterLength.chapterLengthAgentRetryFeedback({ actual: 200, target: 800, missing: 600, rewrite: 1 })
  assert.match(text, /上一稿去空白后 200 字/)
  assert.match(text, /还差 600 字/)
  assert.match(text, /第 1 次退回/)
  assert.match(text, /write_manuscript/)
  assert.match(text, /JSON/)
  assert.doesNotMatch(text, /只输出完整正文/)
  // 纯文本线保持原样
  const plain = chapterLength.chapterLengthRetryFeedback({ actual: 200, target: 800, missing: 600, rewrite: 1 })
  assert.match(plain, /只输出完整正文，不要解释/)
})
