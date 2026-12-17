import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { unavailableWriteClaimDisposition } from '../core/agent/continuation.js'

const previousHome = process.env.MANJU_STUDIO_HOME
const previousNativeTools = process.env.MANJU_NATIVE_TOOLS
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-agent-tool-claim-'))
process.env.MANJU_STUDIO_HOME = home
process.env.MANJU_NATIVE_TOOLS = '0'

const caps = await import('../core/dsh-lite/index.js')
const { createProject, patchConfig, dataRoot } = await import('../core/store.js')
const { setBundleConfig } = await import('../core/dsh-lite/state.js')
const { toolsForMode } = await import('../core/agent/tools.js')
const { protocolBlock } = await import('../core/agent/protocol.js')
const agent = await import('../core/agent/index.js')
caps.init(dataRoot())

const CLAIM = '本轮没有实际可调用的工具接口，无法执行写入、机检或进度登记。'
const SCREENSHOT_CLAIM = '当前没有实际工具通道，本轮未取回报告、未改稿、未保存进度。'

function modelServer(responseFor) {
  const requests = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', async () => {
      try {
        const request = JSON.parse(body)
        requests.push(request)
        const response = await responseFor(requests.length, request)
        const content = typeof response === 'string' ? response : JSON.stringify(response)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'agent-tool-claim-test',
          object: 'chat.completion',
          choices: [{
            index: 0,
            message: { role: 'assistant', content },
            finish_reason: 'stop',
          }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }))
      } catch (error) {
        res.writeHead(500, { 'content-type': 'text/plain' })
        res.end(String(error?.stack || error))
      }
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      patchConfig({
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
      resolve({
        requests,
        close: () => new Promise((done) => server.close(done)),
      })
    })
  })
}

after(() => {
  if (previousHome === undefined) delete process.env.MANJU_STUDIO_HOME
  else process.env.MANJU_STUDIO_HOME = previousHome
  if (previousNativeTools === undefined) delete process.env.MANJU_NATIVE_TOOLS
  else process.env.MANJU_NATIVE_TOOLS = previousNativeTools
  fs.rmSync(home, { recursive: true, force: true })
})

test('false no-tool claim retries once when write_manuscript is available', async (t) => {
  setBundleConfig(dataRoot(), 'plan-mode', { on: false })
  assert.ok(toolsForMode('novel').some((tool) => tool.name === 'write_manuscript'))
  const project = createProject({ title: '工具纠偏可用模式', mode: 'novel' })
  const server = await modelServer((n) => {
    if (n === 1) return CLAIM
    if (n === 2) return { tool: 'project_info', args: {} }
    return { done: true, reply: '检查完成' }
  })
  t.after(() => server.close())

  const result = await agent.agentSend(project.id, '检查当前项目', { stepLimit: 4 })
  const state = await agent.agentState(project.id)

  assert.equal(result.action, 'done')
  assert.equal(server.requests.length, 3)
  assert.ok(JSON.stringify(server.requests[1].messages).includes('write_manuscript 可用'))
  assert.ok(state.history.some((entry) => entry.tool === 'project_info' && entry.ok === true))
  assert.equal(state.history.some((entry) => entry.tool === 'write_manuscript'), false)
  assert.equal(state.history.some((entry) => entry.role === 'assistant' && entry.text?.includes(CLAIM)), false)
})

test('截图里的“没有实际工具通道”说法会触发纠偏并继续调用小说工具', async (t) => {
  setBundleConfig(dataRoot(), 'plan-mode', { on: false })
  const project = createProject({ title: '工具通道错误话术纠偏', mode: 'novel' })
  const server = await modelServer((n) => {
    if (n === 1) return { reply: SCREENSHOT_CLAIM }
    if (n === 2) return { tool: 'project_info', args: {} }
    return { done: true, reply: '检查完成' }
  })
  t.after(() => server.close())

  const result = await agent.agentSend(project.id, '检查当前项目', { stepLimit: 4 })
  const state = await agent.agentState(project.id)
  const firstRequest = JSON.stringify(server.requests[0].messages)

  assert.ok(firstRequest.includes('【工具表】'))
  assert.ok(firstRequest.includes('read_manuscript'))
  assert.ok(firstRequest.includes('write_manuscript'))
  assert.ok(firstRequest.includes('原生 function-calling/tools 字段'))
  assert.equal(result.action, 'done')
  assert.equal(server.requests.length, 3)
  assert.ok(JSON.stringify(server.requests[1].messages).includes('运行时工具表已确认 write_manuscript 可用'))
  assert.ok(state.history.some((entry) => entry.tool === 'project_info' && entry.ok === true))
  assert.equal(state.history.some((entry) => entry.role === 'assistant' && entry.text?.includes(SCREENSHOT_CLAIM)), false)
})

test('repeated false claim stops after one retry without a write', async (t) => {
  setBundleConfig(dataRoot(), 'plan-mode', { on: false })
  const project = createProject({ title: '工具纠偏有界停止', mode: 'novel' })
  const server = await modelServer(() => CLAIM)
  t.after(() => server.close())

  const result = await agent.agentSend(project.id, '保存当前章节', { stepLimit: 4 })
  const state = await agent.agentState(project.id)

  assert.equal(result.action, 'stuck')
  assert.match(result.text, /未执行写入/)
  assert.equal(server.requests.length, 2)
  assert.ok(state.history.some((entry) => entry.role === 'assistant' && entry.text === result.text))
  assert.equal(state.history.some((entry) => entry.tool === 'write_manuscript'), false)
})

test('genuine write-tool unavailability does not trigger the retry', async (t) => {
  setBundleConfig(dataRoot(), 'plan-mode', { on: true })
  assert.equal(toolsForMode('novel').some((tool) => tool.name === 'write_manuscript'), false)
  const project = createProject({ title: '工具真实不可用', mode: 'novel' })
  const server = await modelServer(() => CLAIM)
  t.after(() => server.close())

  const result = await agent.agentSend(project.id, '保存当前章节', { stepLimit: 4 })

  assert.equal(result.action, 'reply')
  assert.equal(server.requests.length, 1)
  assert.equal(JSON.stringify(server.requests[0].messages).includes('运行时工具表已确认 write_manuscript 可用'), false)
})

test('claim classifier handles native-tool-channel wording and only retries false unavailability', () => {
  assert.equal(unavailableWriteClaimDisposition(CLAIM, true, 0), 'retry')
  assert.equal(unavailableWriteClaimDisposition(JSON.stringify({ reply: CLAIM }), true, 0), 'retry')
  assert.equal(unavailableWriteClaimDisposition(SCREENSHOT_CLAIM, true, 0), 'retry')
  assert.equal(unavailableWriteClaimDisposition(JSON.stringify({ reply: SCREENSHOT_CLAIM }), true, 0), 'retry')
  assert.equal(unavailableWriteClaimDisposition(SCREENSHOT_CLAIM, true, 1), 'stop')
  assert.equal(unavailableWriteClaimDisposition(SCREENSHOT_CLAIM, false, 0), 'none')
  assert.equal(unavailableWriteClaimDisposition('正文还没提供，暂时无法保存。', true, 0), 'none')
  assert.equal(unavailableWriteClaimDisposition('我会调用 write_manuscript 保存正文。', true, 0), 'none')
  assert.match(protocolBlock('agent'), /JSON 动作协议仍是实际可用的工具通道/)
})
