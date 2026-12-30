import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { claimsWriteBlocked, unavailableWriteClaimDisposition } from '../core/agent/continuation.js'

const previousHome = process.env.MANJU_STUDIO_HOME
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-write-guard-read-'))
process.env.MANJU_STUDIO_HOME = home

const caps = await import('../core/dsh-lite/index.js')
const { createProject, patchConfig, dataRoot } = await import('../core/store.js')
const agent = await import('../core/agent/index.js')
const manuscript = await import('../core/manuscript.js')
const { toolByName } = await import('../core/agent/tools.js')
caps.init(dataRoot())

after(() => {
  if (previousHome === undefined) delete process.env.MANJU_STUDIO_HOME
  else process.env.MANJU_STUDIO_HOME = previousHome
  fs.rmSync(home, { recursive: true, force: true })
})

// 2026-12-25《神烦》C115 事故里的原话：成员明明已经写过，收尾又说了这句。
const CLAIM = '当前没有实际可调用的工具接口，本轮未执行写入，也没有保存进度。'

async function modelServer(actionFor) {
  const requests = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', async () => {
      try {
        const request = JSON.parse(body)
        requests.push(request)
        const action = await actionFor(requests.length, request)
        const content = typeof action === 'string' ? action : JSON.stringify(action)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'write-guard-read-test',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }))
      } catch (error) {
        res.writeHead(500)
        res.end(String(error?.message || error))
      }
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  patchConfig({
    writing: { wordsPerChapter: 300 },
    agent: { autoContinue: false },
    llm: {
      active: 'fake',
      providers: {
        fake: {
          baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
          apiKey: 'x',
          model: 'fake-1',
          kind: 'openai',
        },
      },
    },
  })
  return { requests, close: () => new Promise((resolve) => server.close(resolve)) }
}

test('单位：本轮已写过正文 → 假「没写入」声明不再改判', () => {
  assert.equal(claimsWriteBlocked(CLAIM), true)
  assert.equal(claimsWriteBlocked('本章已写入 5401 字，读回核对通过。'), false)
  assert.equal(unavailableWriteClaimDisposition(CLAIM, true, 0), 'retry')
  assert.equal(unavailableWriteClaimDisposition(CLAIM, true, 1), 'stop')
  assert.equal(unavailableWriteClaimDisposition(CLAIM, true, 0, { wroteThisRun: true }), 'none')
  assert.equal(unavailableWriteClaimDisposition(CLAIM, true, 1, { wroteThisRun: true }), 'none')
  // 新纠偏文案本身不能再被判成假声明：模型复述一句就自我触发的坑必须堵掉
  const retryMsg =
    '（运行时工具表已确认 write_manuscript 可用 —— 它就在你的【工具表】里，直接输出 ' +
    '{"tool":"write_manuscript","args":{"chapter":"本章 id","text":"整章正文"}} 就能写入。' +
    '要写就现在写；如果这一章已经落过库，就如实说「已写入」。）'
  assert.equal(claimsWriteBlocked(retryMsg), false)
})

test('单位：wroteManuscriptThisRun 只看本轮（最后一条用户消息之后）', () => {
  const f = agent.wroteManuscriptThisRunForTest
  assert.equal(typeof f, 'function')
  assert.equal(f([]), false)
  assert.equal(f([{ role: 'user' }, { role: 'tool', tool: 'read_manuscript', ok: true }]), false)
  assert.equal(f([{ role: 'user' }, { role: 'tool', tool: 'write_manuscript', ok: true }]), true)
  assert.equal(f([{ role: 'user' }, { role: 'tool', tool: 'write_manuscript', ok: false }]), false)
  // 上一轮写过，这一轮还没写：不能放行本轮的新声明
  assert.equal(f([
    { role: 'user' },
    { role: 'tool', tool: 'write_manuscript', ok: true },
    { role: 'user' },
    { role: 'tool', tool: 'read_manuscript', ok: true },
  ]), false)
})

test('成员写完正文后的「没写入」收尾：不判死，只补一句核对事实', async () => {
  const project = createProject({ title: '写完再说没写', mode: 'novel' })
  const chapter = manuscript.addChapter(project.id, { name: '第一章 落库' })
  await agent.agentSetMode(project.id, 'full')
  const body = '藤尖扎进腐壳，黑水顺着藤心倒灌，土腥味顶上来。'.repeat(40)
  const server = await modelServer((n) => {
    if (n === 1) return { tool: 'read_skill', args: { name: 'novel-chapter-sop' } }
    if (n === 2) return { tool: 'read_manuscript', args: { chapter: chapter.id } }
    if (n === 3) return { tool: 'write_manuscript', args: { chapter: chapter.id, text: body } }
    if (n === 4) return CLAIM
    return { done: true, reply: '结束' }
  })
  try {
    const result = await agent.agentSend(project.id, '写完这一章并汇报', { providerId: 'fake', depth: 1 })
    const st = await agent.agentState(project.id)
    assert.equal(result.action, 'reply')
    assert.match(result.text, /write_manuscript 已成功执行过/)
    assert.ok(!result.text.includes('本轮未执行写入：工具表中虽有'))
    assert.equal(server.requests.length, 4)
    assert.ok(st.history.some((m) => m.role === 'tool' && m.tool === 'write_manuscript' && m.ok !== false))
    assert.ok(st.history.some((m) => m.role === 'assistant' && /已成功执行过/.test(m.text || '')))
    assert.equal(st.history.some((m) => m.role === 'tool' && /刚才没有实际执行任何写入/.test(m.text || '')), false)
  } finally {
    await server.close()
  }
})

test('没写过的假声明照旧纠偏，且提示里不再有会被复述的「没有实际执行任何写入」', async () => {
  const project = createProject({ title: '纠偏文案', mode: 'novel' })
  const server = await modelServer((n) => {
    if (n === 1) return CLAIM
    if (n === 2) return { tool: 'project_info', args: {} }
    return { done: true, reply: '检查完成' }
  })
  try {
    const result = await agent.agentSend(project.id, '检查项目现状', { providerId: 'fake', depth: 1 })
    assert.equal(result.action, 'done')
    const second = JSON.stringify(server.requests[1].messages)
    assert.ok(second.includes('运行时工具表已确认 write_manuscript 可用'))
    assert.ok(!second.includes('刚才没有实际执行任何写入'))
  } finally {
    await server.close()
  }
})

test('read_manuscript：9000 字符内的章节，小 limit 也一次读全；显式 offset 仍按 limit 分页', async () => {
  const project = createProject({ title: '整章读全', mode: 'novel' })
  const chapter = manuscript.addChapter(project.id, { name: '第一章' })
  const text = '雨'.repeat(3000)
  manuscript.writeChapterText(project.id, chapter.id, text)
  const tool = toolByName('read_manuscript', 'novel', '')
  assert.ok(tool)
  const full = await tool.run({ projectId: project.id, mode: 'novel' }, { chapter: chapter.id, limit: 2000 })
  assert.equal(full.ok, true)
  assert.equal(full.text.length, 3000)
  assert.equal(full.nextOffset, null)
  assert.match(full.summary, /一次返回全文/)
  const part = await tool.run({ projectId: project.id, mode: 'novel' }, { chapter: chapter.id, offset: 1000, limit: 500 })
  assert.equal(part.text.length, 500)
  assert.equal(part.nextOffset, 1500)
})
