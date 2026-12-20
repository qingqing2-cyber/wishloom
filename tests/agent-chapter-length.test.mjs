import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const previousHome = process.env.MANJU_STUDIO_HOME
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-agent-chapter-length-'))
process.env.MANJU_STUDIO_HOME = home

const caps = await import('../core/dsh-lite/index.js')
const { createProject, patchConfig, dataRoot } = await import('../core/store.js')
const agent = await import('../core/agent/index.js')
const manuscript = await import('../core/manuscript.js')
caps.init(dataRoot())

after(() => {
  if (previousHome === undefined) delete process.env.MANJU_STUDIO_HOME
  else process.env.MANJU_STUDIO_HOME = previousHome
  fs.rmSync(home, { recursive: true, force: true })
})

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
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'chapter-length-test',
          object: 'chat.completion',
          choices: [{
            index: 0,
            message: { role: 'assistant', content: JSON.stringify(action) },
            finish_reason: 'stop',
          }],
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
    writing: { wordsPerChapter: 800 },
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
  caps.setEnabled(dataRoot(), 'approval', true)
  caps.setConfig(dataRoot(), 'approval', {
    enabled: true,
    level: 'inherit',
    risky: true,
    extra: [],
    deny: [],
  })
  return {
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

function requestText(request) {
  return JSON.stringify(request.messages || [])
}

function writeAction(chapterId, text) {
  return { tool: 'write_manuscript', args: { chapter: chapterId, text } }
}

// 2026-12-19：写正文前必须先从 Skill 目录读一个（「Skill 前置门」）。这些用例只测字数重试，
// 让假模型第一步先 read_skill 一个真实存在的写作 Skill，后面的动作顺延一位。
const withSkillPrelude = (actionFor) => (n, ...rest) =>
  n === 1 ? { tool: 'read_skill', args: { name: 'novel-chapter-sop' } } : actionFor(n - 1, ...rest)

test('Agent automatically retries short manuscript drafts before saving', async (t) => {
  await t.test('full mode retries and saves only the passing draft', async () => {
    const project = createProject({ title: 'Agent 字数重试', mode: 'novel' })
    const chapter = manuscript.addChapter(project.id, { name: '自动重写' })
    await agent.agentSetMode(project.id, 'full')
    const server = await modelServer(withSkillPrelude((n) => {
      if (n === 1) return writeAction(chapter.id, '短'.repeat(200))
      if (n === 2) return writeAction(chapter.id, '长'.repeat(800))
      return { reply: '已完成。', done: true }
    }))
    try {
      const result = await agent.agentSend(project.id, '写完这一章正文', { providerId: 'fake' })
      assert.equal(result.action, 'done')
      assert.equal(server.requests.length, 4)
      assert.match(server.requests[0].messages.find((message) => message.role === 'system').content, /去空白后至少 800 字/)
      assert.match(requestText(server.requests[2]), /上一稿去空白后 200 字/)
      assert.match(requestText(server.requests[2]), /目标 800 字，还差 600 字/)
      assert.match(requestText(server.requests[2]), /第 1 次退回/)
      assert.equal(manuscript.countChars(manuscript.readChapterText(project.id, chapter.id)), 800)
    } finally {
      await server.close()
    }
  })

  await t.test('candidate mode returns only the passing draft without saving it', async () => {
    const project = createProject({ title: 'Agent 候选字数重试', mode: 'novel' })
    const chapter = manuscript.addChapter(project.id, { name: '候选重写' })
    await agent.agentSetMode(project.id, 'full')
    await agent.agentSetDraftTarget(project.id, 'candidate')
    const accepted = '候'.repeat(800)
    const server = await modelServer(withSkillPrelude((n) => {
      if (n === 1) return writeAction(chapter.id, '短'.repeat(200))
      if (n === 2) return writeAction(chapter.id, accepted)
      return { reply: '候选已准备好。', done: true }
    }))
    try {
      const result = await agent.agentSend(project.id, '生成本章候选正文', { providerId: 'fake' })
      assert.equal(result.action, 'done')
      const state = await agent.readAgentState(project.id)
      const savedCandidate = state.history.findLast((row) => row.tool === 'write_manuscript' && row.candidate)
      assert.equal(savedCandidate.candidate.text, accepted)
      assert.equal(manuscript.readChapterText(project.id, chapter.id), '')
    } finally {
      await server.close()
    }
  })

  await t.test('retry exhaustion leaves the existing manuscript untouched', async () => {
    const project = createProject({ title: 'Agent 字数耗尽', mode: 'novel' })
    const chapter = manuscript.addChapter(project.id, { name: '不达标' })
    const original = '旧稿内容保持不动。'
    manuscript.writeChapterText(project.id, chapter.id, original)
    await agent.agentSetMode(project.id, 'full')
    const server = await modelServer(withSkillPrelude(() => writeAction(chapter.id, '短'.repeat(200))))
    try {
      const result = await agent.agentSend(project.id, '重写这一章正文', { providerId: 'fake' })
      assert.equal(result.action, 'reply', JSON.stringify(result))
      assert.match(result.text, /连续 4 次未达到单章目标/)
      assert.equal(server.requests.length, 5)
      assert.equal(manuscript.readChapterText(project.id, chapter.id), original)
    } finally {
      await server.close()
    }
  })

  await t.test('an approved short write resumes with the same automatic retry', async () => {
    const project = createProject({ title: 'Agent 审批后字数重试', mode: 'novel' })
    const chapter = manuscript.addChapter(project.id, { name: '审批后重写' })
    await agent.agentSetMode(project.id, 'step')
    const server = await modelServer(withSkillPrelude((n) => {
      if (n === 1) return writeAction(chapter.id, '短'.repeat(200))
      if (n === 2) return writeAction(chapter.id, '长'.repeat(800))
      return { reply: '已完成。', done: true }
    }))
    try {
      const first = await agent.agentSend(project.id, '写完这一章正文', { providerId: 'fake' })
      assert.equal(first.action, 'need-confirm')
      const afterFirstApproval = await agent.agentApprove(project.id, {
        providerId: 'fake',
        pendingId: first.pending.pendingId,
      })
      assert.equal(afterFirstApproval.action, 'need-confirm')
      assert.equal(server.requests.length, 3)
      assert.match(requestText(server.requests[2]), /上一稿去空白后 200 字/)
      const afterSecondApproval = await agent.agentApprove(project.id, {
        providerId: 'fake',
        pendingId: afterFirstApproval.pending.pendingId,
      })
      assert.equal(afterSecondApproval.action, 'done')
      assert.equal(server.requests.length, 4)
      assert.equal(manuscript.countChars(manuscript.readChapterText(project.id, chapter.id)), 800)
    } finally {
      await server.close()
    }
  })
})
