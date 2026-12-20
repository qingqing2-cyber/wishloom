/**
 * item 31 回归：新用户指令到达后，旧进度不能再把 Agent 拽回旧任务；
 * 压缩不能把最新一条用户指令折进摘要弄丢；连不上网关的报错要带真实原因。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const previousHome = process.env.MANJU_STUDIO_HOME
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-agent-progress-stale-'))
process.env.MANJU_STUDIO_HOME = home
process.env.MANJU_AGENT_AUTO_CONTINUE = '0'

const store = await import('../core/store.js')
const compact = await import('../core/compact.js')
const { fetchRetry } = await import('../core/http.js')
const continuation = await import('../core/agent/continuation.js')
const caps = await import('../core/dsh-lite/index.js')
const agent = await import('../core/agent/index.js')
caps.init(store.dataRoot())

after(() => {
  if (previousHome === undefined) delete process.env.MANJU_STUDIO_HOME
  else process.env.MANJU_STUDIO_HOME = previousHome
  fs.rmSync(home, { recursive: true, force: true })
})

function oaiReply(content) {
  return {
    id: 't', object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }
}

async function modelServer(reply = { done: true, reply: '好' }) {
  const requests = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      try { requests.push(JSON.parse(body)) } catch { requests.push({ raw: body }) }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(oaiReply(typeof reply === 'function' ? reply(requests.length) : JSON.stringify(reply))))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  store.patchConfig({
    agent: { autoContinue: false },
    llm: {
      active: 'fake',
      providers: {
        fake: {
          baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
          apiKey: 'test-key',
          model: 'fake-1',
          kind: 'openai',
        },
      },
    },
  })
  return {
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

function seedProgress(projectId, progress) {
  const p = store.readProject(projectId)
  p.agent = { ...(p.agent || {}), progress }
  store.writeProject(p)
}

function promptText(request) {
  return (request?.messages || []).map((m) => String(m?.content || '')).join('\n')
}

const OLD_PROGRESS = {
  task: '继续核对 C115–C150 章纲',
  note: '下一步读 C129（第一百二十七章 城里的拍子）的蓝图，然后开写',
  count: 15,
  round: 1,
  reason: 'progress',
  updatedAt: Date.now(),
}

// ── A. 新指令作废旧进度 ──────────────────────────────────────────────

test('新用户指令到达后，askModel 的 prompt 不再注入旧进度；用户说「继续」则保留', async (t) => {
  const srv = await modelServer()
  t.after(() => srv.close())

  const p = await store.createProject({ title: '新指令清旧进度', mode: 'novel' })
  seedProgress(p.id, OLD_PROGRESS)

  const before = srv.requests.length
  const r1 = await agent.agentSend(p.id, '我发现从113章开始的章纲都和我原本的卷纲剧情不符合，你放弃现在的所有任务，从113章重新开始写章纲', { stepLimit: 2 })
  assert.notEqual(r1?.action, 'error', r1?.text || '')
  const firstPrompt = promptText(srv.requests[before])
  assert.doesNotMatch(firstPrompt, /下一步读 C129/, '旧进度的「下一步…」不该再进 prompt')
  assert.doesNotMatch(firstPrompt, /接着往下做，别重头再来/, '不该再注入「接着往下做」的旧进度行')
  const st1 = await agent.agentState(p.id)
  assert.equal(st1.progress, null, '新指令后旧进度应作废')
  assert.notEqual(st1.mode, undefined, '其它 UI 字段不受影响')

  // 第二次发「继续」：保留并注入旧进度，让用户想接着上次做的场景照常工作
  seedProgress(p.id, OLD_PROGRESS)
  const before2 = srv.requests.length
  const r2 = await agent.agentSend(p.id, '继续', { stepLimit: 2 })
  assert.notEqual(r2?.action, 'error', r2?.text || '')
  const secondPrompt = promptText(srv.requests[before2])
  assert.match(secondPrompt, /【进度】/, '「继续」要保留旧进度')
  assert.match(secondPrompt, /下一步读 C129/, '「继续」时旧进度应注入')
  const st2 = await agent.agentState(p.id)
  assert.ok(st2.progress && /C129/.test(st2.progress.note), '「继续」不清空 progress')
})

test('isContinueMessage：继续类短指令为真，新任务/带内容的指令为假', () => {
  for (const t of ['继续', '接着做', '继续写', '继续吧', '继续刚才', '接着往下做', '好', '嗯', '开始吧', 'ok 继续', 'continue', 'go on']) {
    assert.equal(continuation.isContinueMessage(t), true, `应判为继续：${t}`)
  }
  for (const t of [
    '我发现从113章开始的章纲都和我原本的卷纲剧情不符合，你放弃现在的所有任务，从113章重新开始写章纲',
    '你在干什么，这才是我的最新指令',
    '继续，但从113章重新写',
    '好，从113章重新开始写章纲',
    '继续写第 130 章',
    '',
  ]) {
    assert.equal(continuation.isContinueMessage(t), false, `应判为新指令：${t}`)
  }
})

test('continuationPrompt 明确：与用户最新消息不一致时旧进度作废', () => {
  const line = continuation.continuationPrompt(OLD_PROGRESS)
  assert.match(line, /【进度】/)
  assert.match(line, /用户最新消息为准/)
  assert.match(line, /旧进度作废/)
})

// ── B. 压缩保住最新用户指令 ──────────────────────────────────────────

test('compact 不把最新一条用户指令折进摘要（新指令必须原样留在最近区）', async () => {
  const p = await store.createProject({ title: '压缩保住新指令', mode: 'novel' })
  const NEW_INSTRUCTION = '放弃现在的所有任务，从113章重新开始写章纲'
  const LONG = '旧任务记录'.repeat(400)
  const history = [
    { role: 'user', text: NEW_INSTRUCTION, at: 1 },
    { role: 'assistant', text: '收到', at: 2 },
  ]
  for (let i = 0; i < 30; i += 1) {
    history.push({ role: 'tool', tool: 'read_chapter', ok: true, text: `旧任务 C1${i} ${LONG}`, at: 10 + i })
  }
  const r = await compact.maybeCompact(p.id, history, { budget: 100, growth: 0, chat: async () => ({ text: '模型摘要：继续核对旧任务 C115–C150。' }) })
  assert.ok(r.block, '应当触发压缩')
  const kept = r.history.find((m) => m.role === 'user' && String(m.text || '').includes(NEW_INSTRUCTION))
  assert.ok(kept, '最新用户指令必须在压缩后的历史里')
  assert.notEqual(kept.wireSkip, true, '最新用户指令不能被标成不发给模型')
  assert.equal(r.block.original.some((m) => m.role === 'user'), false, '最新用户指令不能被折进摘要块原文')
})

// ── C. 连不上网关带真实原因 ──────────────────────────────────────────

async function deadPort() {
  const srv = http.createServer()
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = srv.address().port
  await new Promise((resolve) => srv.close(resolve))
  return port
}

test('fetchRetry 连不上时错误文案带 cause（ECONNREFUSED），onWait.reason 同样带', async () => {
  const port = await deadPort()
  const waits = []
  await assert.rejects(
    fetchRetry(`http://127.0.0.1:${port}/v1/chat/completions`, {}, {
      attempts: 2, label: '测试网关', baseDelayMs: 5, maxDelayMs: 5, timeoutMs: 3000,
      onWait: (info) => waits.push(info),
    }),
    (e) => /测试网关 连不上：/.test(e.message) && /ECONNREFUSED/.test(e.message),
  )
  assert.equal(waits.length, 1)
  assert.match(String(waits[0].reason), /ECONNREFUSED/)
})
