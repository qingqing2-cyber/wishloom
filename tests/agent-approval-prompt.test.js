import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

// 所有配置与作品只写临时目录；外部依赖只替换模型 HTTP 端点。
const originalHome = process.env.MANJU_STUDIO_HOME
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'manju-mode-prompt-'))
process.env.MANJU_STUDIO_HOME = home
const caps = await import('../core/dsh-lite/index.js')
const { createProject, patchConfig, dataRoot } = await import('../core/store.js')
const agent = await import('../core/agent/index.js')
const manuscript = await import('../core/manuscript.js')
caps.init(dataRoot())

async function modelServer(actionFor) {
  const requests = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', async () => {
      try {
        requests.push(JSON.parse(body))
        const action = await actionFor(requests.length)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'mode-test', object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(action) }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }))
      } catch (e) { res.writeHead(500); res.end(e.message) }
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  patchConfig({
    agent: { autoContinue: false },
    llm: { active: 'fake', providers: { fake: {
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'x', model: 'fake-1', kind: 'openai',
    } } },
  })
  return { requests, close: () => new Promise(resolve => server.close(resolve)) }
}

const systemOf = request => request.messages.find(m => m.role === 'system')?.content || ''

test('审批档位到达实际模型请求，遵循能力层覆盖且不被小说模板吞掉', async t => {
  t.after(() => {
    if (originalHome === undefined) delete process.env.MANJU_STUDIO_HOME
    else process.env.MANJU_STUDIO_HOME = originalHome
    fs.rmSync(home, { recursive: true, force: true })
  })
  for (const [mode, override, title] of [
    ['full', 'inherit', '全自动'], ['auto', 'inherit', '半自动'], ['step', 'inherit', '每步问我'],
    ['full', 'step', '每步问我'], ['step', 'never', '全自动'],
  ]) {
    await t.test(`${mode} / ${override} → ${title}`, async () => {
      const p = await createProject({ title: '审批提示用例', mode: 'novel' })
      await agent.agentSetMode(p.id, mode)
      caps.setEnabled(dataRoot(), 'approval', true)
      caps.setConfig(dataRoot(), 'approval', { enabled: true, level: override, risky: true, extra: [], deny: [] })
      const srv = await modelServer(() => ({ reply: '已核对项目。', done: true }))
      try {
        await agent.agentSend(p.id, '核对项目', { providerId: 'fake' })
        assert.ok(srv.requests.length > 0)
        const system = systemOf(srv.requests[0])
        assert.ok(system.includes(`【当前执行模式：${title}】`), '最终 SYSTEM 缺少实际有效审批档位')
        if (title === '全自动') {
          assert.match(system, /已明确.*范围/)
          assert.match(system, /不要.*要继续吗/)
          assert.match(system, /章.*批.*继续/)
          assert.match(system, /共写档位.*候选/)
        }
      } finally { await srv.close() }
    })
  }

  await t.test('full 遇到历史重复调用先给模型纠偏，不弹确认且不执行第三次', async () => {
    const p = await createProject({ title: '全自动重复纠偏', mode: 'novel' })
    await agent.agentSetMode(p.id, 'full')
    caps.setConfig(dataRoot(), 'approval', { enabled: true, level: 'inherit', risky: true, extra: [], deny: [] })
    const args = { name: '第三百一十九章 接防', after: manuscript.listManuscript(p.id).chapters[0].id }
    const st = await agent.readAgentState(p.id)
    st.history = [1, 2].map(n => ({ role: 'tool', tool: 'add_chapter', kind: 'text', key: `add_chapter|${JSON.stringify(args)}`, args, ok: true, text: `加章成功记录 ${n}`, at: n }))
    await agent.saveAgentStateForTest(p.id, st)
    const srv = await modelServer(n => n === 1 ? { tool: 'add_chapter', args } : n === 2 ? { tool: 'list_chapters', args: {} } : { reply: '已核实当前章节，换路完成。', done: true })
    const events = []
    try {
      const res = await agent.agentSend(p.id, '核对并补齐缺章，全自动执行', { providerId: 'fake', onEvent: e => events.push(e) })
      assert.equal(res.action, 'done', '全自动重复守卫应先纠偏而非等待用户批准')
      assert.equal(events.some(e => e.type === 'need-confirm'), false)
      assert.equal((await agent.agentState(p.id)).pending, null)
      assert.equal(manuscript.listManuscript(p.id).count, 1, '被拦的重复添加不得再次执行')
      assert.ok(srv.requests[1].messages.some(m => String(m.content).includes('自动纠偏') && String(m.content).includes('add_chapter')), '下一次模型请求必须收到具体重复反馈')
    } finally { await srv.close() }
  })

  await t.test('full 持续重复同一写动作会明确卡住，不转为确认或自动执行', async () => {
    const p = await createProject({ title: '全自动空转终止', mode: 'novel' })
    await agent.agentSetMode(p.id, 'full')
    const args = { name: '同一章' }
    const st = await agent.readAgentState(p.id)
    st.history = [1, 2].map(n => ({ role: 'tool', tool: 'add_chapter', kind: 'text', key: `add_chapter|${JSON.stringify(args)}`, args, ok: true, text: '此前添加成功', at: n }))
    await agent.saveAgentStateForTest(p.id, st)
    const srv = await modelServer(() => ({ tool: 'add_chapter', args }))
    const events = []
    try {
      const res = await agent.agentSend(p.id, '继续核查', { providerId: 'fake', onEvent: e => events.push(e) })
      assert.equal(res.reason, 'stuck')
      assert.equal(events.some(e => e.type === 'need-confirm'), false)
      assert.equal((await agent.agentState(p.id)).pending, null)
      assert.ok(srv.requests.length >= 2 && srv.requests.length <= 4, '纠偏应有机会但必须有界')
      assert.equal(manuscript.listManuscript(p.id).count, 1)
    } finally { await srv.close() }
  })

  await t.test('full 连续两次改名落盘，逐步仍停在待确认', async () => {
    caps.setConfig(dataRoot(), 'approval', { enabled: true, level: 'inherit', risky: true, extra: [], deny: [] })
    for (const mode of ['full', 'step']) {
      const p = await createProject({ title: `改名-${mode}`, mode: 'novel' })
      const first = manuscript.addChapter(p.id, { name: '旧标题一' })
      const second = manuscript.addChapter(p.id, { name: '旧标题二' })
      await agent.agentSetMode(p.id, mode)
      const actions = [
        { tool: 'patch_chapter_meta', args: { chapter: first.id, name: '新标题一' } },
        { tool: 'patch_chapter_meta', args: { chapter: second.id, name: '新标题二' } },
        { reply: '两章已改名。', done: true },
      ]
      const srv = await modelServer(n => actions[n - 1] || actions.at(-1))
      const events = []
      try {
        const result = await agent.agentSend(p.id, '把两章改名', { providerId: 'fake', onEvent: e => events.push(e) })
        if (mode === 'step') {
          assert.equal(result.action, 'need-confirm')
          assert.equal(result.pending.tool, 'patch_chapter_meta')
        } else {
          assert.equal(result.action, 'done')
          assert.equal(events.some(e => e.type === 'need-confirm'), false)
          const st = await agent.agentState(p.id)
          assert.equal(st.history.filter(h => h.tool === 'patch_chapter_meta' && h.ok).length, 2)
          const list = manuscript.listManuscript(p.id).chapters
          assert.equal(list.find(c => c.id === first.id)?.name, '新标题一')
          assert.equal(list.find(c => c.id === second.id)?.name, '新标题二')
        }
      } finally { await srv.close() }
    }
  })
})
