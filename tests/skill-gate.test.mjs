/**
 * 「写之前先读 Skill」前置门（2026-12-19）回归测试。
 * 本地临时目录 + 假模型 HTTP 服务，不联网、不花余额、不碰真实项目。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

function freshHome(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wishloom-skillgate-${tag}-`))
  process.env.MANJU_STUDIO_HOME = dir
  return dir
}

const store = await import('../core/store.js')
const agent = await import('../core/agent/index.js')
const capIndex = await import('../core/dsh-lite/index.js')
const skillPrompt = await import('../core/agent/skill-prompt.js')

function replyPayload(reply) {
  return JSON.stringify({
    id: 'fake', object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(reply) }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  })
}

/** 起一个假模型服务；decide(n, body) 返回这一轮助手要说的 JSON 动作对象。 */
async function startFakeModel(decide) {
  const reqs = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      reqs.push(body)
      const reply = decide(reqs.length, body)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(replyPayload(reply))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return {
    reqs,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => new Promise((r) => server.close(r)),
  }
}

test('suggestSkillsFor：prose 给出写正文相关候选，不混入短剧/分镜类', async () => {
  freshHome('suggest')
  const picks = await skillPrompt.suggestSkillsFor('novel', 'prose', 3)
  assert.ok(picks.length >= 1, '应至少给出 1 个候选')
  assert.ok(picks.every((p) => p.dir && typeof p.about === 'string'))
  const all = picks.map((p) => `${p.dir} ${p.about}`).join(' ')
  assert.doesNotMatch(all, /分镜|短剧|漫剧|镜头/)
  const outline = await skillPrompt.suggestSkillsFor('novel', 'outline', 3)
  assert.ok(outline.length >= 1, 'outline 类也应给出候选')
})

test('端到端：小说模式没读 Skill 就调 write_manuscript 会被拦，读完之后才放行到审批', async () => {
  const home = freshHome('e2e-allow')
  capIndex.init(home)
  const p = store.createProject({ title: 'Skill 前置门用例', mode: 'novel' })
  await agent.agentReset(p.id)
  await agent.agentSetMode(p.id, 'step')

  const server = await startFakeModel((n) => {
    if (n === 1) {
      // 第一轮模型偷懒：不读 skill 直接写
      return { thought: '直接写第一章', tool: 'write_manuscript', args: { chapter: 1, text: '正文'.repeat(60) } }
    }
    if (n === 2) {
      // 被门拦下后（请求里带着「先别调」提示）改去读一个写作 Skill
      return { thought: '先读一个写作 Skill', tool: 'read_skill', args: { name: 'novel-chapter-sop' } }
    }
    return { thought: '读过 Skill 了，开始写', tool: 'write_manuscript', args: { chapter: 1, text: '正文'.repeat(60) } }
  })
  try {
    store.patchConfig({
      llm: { active: 'fake', providers: { fake: { label: '假模型', baseUrl: server.baseUrl, apiKey: 'x', model: 'fake-1', kind: 'openai' } } },
    })
    const r = await agent.agentSend(p.id, '写第一章正文', { providerId: 'fake' })
    assert.equal(server.reqs.length, 3, `应经过 拦下 → 读 skill → 再写 三次模型请求，实际 ${server.reqs.length}`)
    assert.ok(server.reqs[1].includes('先别调'), '被拦后的下一次请求里应带着「先别调」的提示')
    assert.ok(server.reqs[1].includes('read_skill'), '被拦后的提示里应告诉它用 read_skill 读一个')
    assert.equal(r.action, 'need-confirm', `读完 skill 后再写应放行到审批，实际 ${r.action}`)
    assert.equal(r.pending.tool, 'write_manuscript')

    const st = await agent.readAgentState(p.id)
    const h = st.history || []
    assert.equal(h.filter((m) => m.skillGate === true).length, 1, '应恰好被门拦过一次')
    const read = h.find((m) => m.role === 'tool' && m.tool === 'read_skill')
    assert.ok(read && read.ok !== false, 'read_skill 应成功执行')
    assert.equal(h.some((m) => m.role === 'tool' && m.tool === 'write_manuscript' && m.skillGate !== true), false, '被拦下的那次 write_manuscript 不应执行')
  } finally {
    await server.close()
  }
})

test('端到端：本轮已经读过 Skill 再写就不拦', async () => {
  const home = freshHome('e2e-read-first')
  capIndex.init(home)
  const p = store.createProject({ title: 'Skill 前置门已读用例', mode: 'novel' })
  await agent.agentReset(p.id)
  await agent.agentSetMode(p.id, 'step')

  const server = await startFakeModel((n) => {
    if (n === 1) return { thought: '先读一个', tool: 'read_skill', args: { name: 'novel-chapter-sop' } }
    return { thought: '再写', tool: 'write_manuscript', args: { chapter: 1, text: '正文'.repeat(60) } }
  })
  try {
    store.patchConfig({
      llm: { active: 'fake', providers: { fake: { label: '假模型', baseUrl: server.baseUrl, apiKey: 'x', model: 'fake-1', kind: 'openai' } } },
    })
    const r = await agent.agentSend(p.id, '写第一章正文', { providerId: 'fake' })
    assert.equal(server.reqs.length, 2, '读过 Skill 后写应直接到审批，不该多一次拦截请求')
    assert.equal(r.action, 'need-confirm')
    assert.equal(r.pending.tool, 'write_manuscript')
    const st = await agent.readAgentState(p.id)
    assert.equal((st.history || []).filter((m) => m.skillGate === true).length, 0, '本轮读过 Skill 就不该被拦')
  } finally {
    await server.close()
  }
})

test('端到端：模型死活不读 Skill，门最多拦 2 次后放行（不卡死）', async () => {
  const home = freshHome('e2e-cap')
  capIndex.init(home)
  const p = store.createProject({ title: 'Skill 前置门上限用例', mode: 'novel' })
  await agent.agentReset(p.id)
  await agent.agentSetMode(p.id, 'step')

  const server = await startFakeModel(() => ({
    thought: '我就是不读，直接写', tool: 'write_manuscript', args: { chapter: 1, text: '正文'.repeat(60) },
  }))
  try {
    store.patchConfig({
      llm: { active: 'fake', providers: { fake: { label: '假模型', baseUrl: server.baseUrl, apiKey: 'x', model: 'fake-1', kind: 'openai' } } },
    })
    const r = await agent.agentSend(p.id, '写第一章正文', { providerId: 'fake' })
    assert.equal(server.reqs.length, 3, `拦 2 次后第 3 次放行，实际请求 ${server.reqs.length} 次`)
    assert.equal(r.action, 'need-confirm')
    assert.equal(r.pending.tool, 'write_manuscript')
    const st = await agent.readAgentState(p.id)
    assert.equal((st.history || []).filter((m) => m.skillGate === true).length, 2, '门应恰好拦 2 次后放行')
  } finally {
    await server.close()
  }
})
