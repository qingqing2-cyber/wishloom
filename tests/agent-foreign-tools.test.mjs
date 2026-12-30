/**
 * 专家成员「没有写入工具」空转事故（2026-12-23 用户截图）。
 *
 * 现象：成员（大纲细纲架构师）反复说「当前会话没有注册 write_doc_entry / set_progress」，
 *   一直停在「等写回工具恢复后…」，主理人只能把终稿贴在回复里。
 * 实情：write_doc_entry / set_progress 就在成员的工具表里；是模型一直按别的运行环境的
 *   工具名（ToolSearch / DeferExecuteTool / Task / AgentStop）去调，被回「没有这个工具」后
 *   误读成「写回工具没注册」；而未知工具 / 坏 JSON 都不计入卡住刹车，于是空转 185 步不停。
 *
 * 修法：① 专家模式系统提示补上 JSON 动作协议形状 + 点名没有那些外来工具；
 *       ② 调到外来工具名时给点名纠正（不再只甩一长串清单）；
 *       ③ 连续 8 步没发出有效动作（未知工具 / 只有想法 / 只记进度）→ 判定空转停手，
 *          把原因作为结论交回；坏 JSON 沿用既有契约（一直纠正到恢复）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const previousHome = process.env.MANJU_STUDIO_HOME
const previousAuto = process.env.MANJU_AGENT_AUTO_CONTINUE
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-foreign-tool-'))
process.env.MANJU_STUDIO_HOME = home
process.env.MANJU_AGENT_AUTO_CONTINUE = '0'

const store = await import('../core/store.js')
const caps = await import('../core/dsh-lite/index.js')
const agent = await import('../core/agent/index.js')
const runtime = await import('../core/experts/runtime.js')
const tools = await import('../core/agent/tools.js')
caps.init(store.dataRoot())

after(() => {
  if (previousHome === undefined) delete process.env.MANJU_STUDIO_HOME
  else process.env.MANJU_STUDIO_HOME = previousHome
  if (previousAuto === undefined) delete process.env.MANJU_AGENT_AUTO_CONTINUE
  else process.env.MANJU_AGENT_AUTO_CONTINUE = previousAuto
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
      const reply = handler(requests.length, parsed)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(reply))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: server.address().port,
    requests,
    // 失败时断言会先抛出，keep-alive 连接还在 → 必须强关，不然测试进程挂着不退出
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve) }),
  }
}

const oaiReply = (content) => ({
  id: 't', object: 'chat.completion',
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
})

function useProvider(port) {
  store.patchConfig({
    agent: { autoContinue: false },
    llm: { active: 'fg', providers: { fg: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'x', model: 'm', kind: 'openai' } } },
  })
}

test('专家模式系统提示（主理人 + 成员）带 JSON 动作协议，并点名没有 ToolSearch/DeferExecuteTool/Task/AgentStop', () => {
  const pkg = { id: 't', name: 't', displayName: '测试团', lead: { displayName: '统筹', body: '主理人正文' } }
  const member = { id: 'writer', profession: '正文主笔', body: '成员正文' }
  for (const sys of [
    runtime.buildLeadPrompt({ pkg, mode: 'novel', catalog: '- write_doc_entry（text）写设定/大纲条目' }),
    runtime.buildMemberPrompt({ pkg, member, mode: 'novel', catalog: '- write_doc_entry（text）写设定/大纲条目' }),
  ]) {
    assert.match(sys, /"tool":"工具名","args":\{\.\.\.\}/)
    assert.match(sys, /"done":true,"reply"/)
    assert.match(sys, /没有\*\* ToolSearch \/ DeferExecuteTool \/ Task \/ AgentStop/)
    assert.match(sys, /不要输出原生函数调用块|不要输出它们/)
    assert.match(sys, /不要先去「搜索工具」/)
  }
  // 成员车道里 write_doc_entry 确实是可用的（不是没注册）
  runtime.withMemberRole({ pkg, member, mode: 'novel' }, () => {
    assert.ok(tools.toolByName('write_doc_entry', 'novel', ''), '成员车道里 write_doc_entry 应可用')
    assert.ok(tools.toolByName('set_progress', 'novel', ''), '成员车道里 set_progress 应可用')
  })
})

test('调到外来工具名 Task：回点名纠正，不再只甩一长串工具清单', async () => {
  const srv = await jsonServer((n) => {
    if (n === 1) return oaiReply(JSON.stringify({ thought: '先看看工具', tool: 'Task', args: { prompt: '写第 934 章' } }))
    return oaiReply(JSON.stringify({ thought: '好', reply: '收到，直接写。', done: true }))
  })
  useProvider(srv.port)
  const p = await store.createProject({ title: '外来工具名', mode: 'novel' })
  const events = []
  const r = await agent.agentSend(p.id, '写第 934 章', { providerId: 'fg', onEvent: (e) => events.push(e) })
  assert.equal(r.action, 'done')
  const st = await agent.agentState(p.id)
  const bad = st.history.find((m) => m.role === 'tool' && m.ok === false && m.tool === 'Task')
  assert.ok(bad, '应留下一条 Task 的工具失败记录')
  assert.match(bad.text, /许愿台没有「Task」这个工具/)
  assert.match(bad.text, /"tool":"工具名","args":\{\.\.\.\}/)
  assert.match(bad.text, /write_doc_entry \/ write_manuscript \/ set_progress/)
  assert.ok(!/这个模式下能用的只有这些/.test(bad.text), '点名纠正不再附整份工具清单，免得界面被刷成一大段红字')
  // 第二次请求里模型能看到这条纠正
  assert.match(JSON.stringify(srv.requests[1].body.messages), /许愿台没有「Task」这个工具/)
  await srv.close()
})

test('一直调不存在的工具（ToolSearch）→ 连续 8 步无效就停手，不无限空转', async () => {
  const srv = await jsonServer(() => oaiReply(JSON.stringify({ thought: '搜工具', tool: 'ToolSearch', args: { query: 'write_doc_entry' } })))
  useProvider(srv.port)
  const p = await store.createProject({ title: '空转刹车', mode: 'novel' })
  const events = []
  const r = await agent.agentSend(p.id, '写第 934 章', { providerId: 'fg', onEvent: (e) => events.push(e) })
  assert.equal(r.action, 'stuck', '应判定空转并停手')
  assert.equal(r.reason, 'no-valid-action')
  assert.ok(srv.requests.length <= 10, `最多打 8 次就应该停，实际请求 ${srv.requests.length} 次`)
  assert.ok(events.some((e) => e.type === 'reply' && /没发出有效的工具动作/.test(String(e.text || ''))))
  const st = await agent.agentState(p.id)
  const last = [...st.history].reverse().find((m) => m.role === 'assistant')
  assert.match(last.text, /不要用 ToolSearch \/ DeferExecuteTool \/ Task \/ AgentStop/)
  await srv.close()
})

test('只有坏 JSON 时不触发空转刹车（沿用既有契约：一直纠正直到恢复）', async () => {
  const bad = '{"thought":"写","tool":"write_doc_entry","args":{"body":"半截'
  const srv = await jsonServer((n) => (n <= 9 ? oaiReply(bad) : oaiReply(JSON.stringify({ thought: '好了', done: true, reply: '收工' }))))
  useProvider(srv.port)
  const p = await store.createProject({ title: '坏 JSON 不刹车', mode: 'novel' })
  const r = await agent.agentSend(p.id, '写第 934 章', { providerId: 'fg' })
  assert.equal(r.action, 'done', '9 次坏 JSON 后恢复，不应被空转刹车提前掐掉')
  assert.equal(srv.requests.length, 10)
  await srv.close()
})
