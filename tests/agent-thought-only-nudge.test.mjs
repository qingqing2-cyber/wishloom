/**
 * 2026-12-26 19:30 实测：车道 w5ub8s 连发 3 条「只有 thought、没有动作」的消息，
 * 被「连三轮只写想法」停下 —— 89 步的活停在半路（基准文档和 76 条关系已落库，
 * 但人物清单漏了秦决/萧岚/苏越，关系也缺苏晴↔苏越等几条）。
 *
 * 静默重试对这种模型没用：它下一步还是只写想法。这里钉住「每出现一次只写想法，
 * 下一步的提示词里必须点名『单写 thought 不算动作』」。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const previousHome = process.env.MANJU_STUDIO_HOME
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-thought-only-'))
process.env.MANJU_STUDIO_HOME = home
process.env.MANJU_AGENT_AUTO_CONTINUE = '0'

const store = await import('../core/store.js')
const caps = await import('../core/dsh-lite/index.js')
const agent = await import('../core/agent/index.js')
caps.init(store.dataRoot())

after(() => {
  if (previousHome === undefined) delete process.env.MANJU_STUDIO_HOME
  else process.env.MANJU_STUDIO_HOME = previousHome
  fs.rmSync(home, { recursive: true, force: true })
})

const oaiReply = (content) => ({
  id: 't', object: 'chat.completion',
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
})

async function modelServer(content) {
  const requests = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      try { requests.push(JSON.parse(body)) } catch { requests.push({ raw: body }) }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(oaiReply(typeof content === 'function' ? content(requests.length) : content)))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  store.patchConfig({
    agent: { autoContinue: false },
    llm: {
      active: 'fake',
      providers: {
        fake: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'test-key', model: 'fake-1', kind: 'openai' },
      },
    },
  })
  return { requests, close: () => new Promise((resolve) => server.close(resolve)) }
}

const promptText = (req) => (req?.messages || []).map((m) => String(m?.content || '')).join('\n')

test('只写 thought 不给动作：下一次提示里必须点名纠正，不能静默重试', async (t) => {
  const srv = await modelServer('{"thought":"先想一下第24章各人怎么称呼"}')
  t.after(() => srv.close())

  const p = await store.createProject({ title: '只写想法', mode: 'novel' })
  const r = await agent.agentSend(p.id, '继续', { stepLimit: 3 })
  assert.notEqual(r?.action, 'error', r?.text || '')
  assert.match(String(r?.text || ''), /只写了想法/, '连三轮只写想法应停下并说明原因')

  assert.ok(srv.requests.length >= 2, `应至少请求两次模型，实际 ${srv.requests.length}`)
  assert.doesNotMatch(promptText(srv.requests[0]), /单写 thought 不算动作/, '第一步还没犯错，不该预先唠叨')
  assert.match(promptText(srv.requests[1]), /单写 thought 不算动作/, '第二步必须带上「单写想法不算动作」的纠正')
})
