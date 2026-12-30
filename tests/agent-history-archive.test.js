import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const agent = await import('../core/agent/index.js')
const store = await import('../core/store.js')

function freshHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manju-hist-'))
  process.env.MANJU_STUDIO_HOME = dir
  return dir
}

test('上下文预算：bili 在场时发完整历史，不在场时本地预算留 15% 消息头余量', () => {
  const llm = { model: 'deepseek-chat' }
  assert.equal(agent.wireBudgetForTest(llm, true), 240000)
  const wire = agent.wireBudgetForTest(llm, false)
  const local = agent.localCompactBudgetForTest(llm, false)
  assert.ok(wire <= 120000, 'wire 预算不得超过 12 万字符（2026-12-26 从 6 万上调，容纳 28 章章纲级任务）')
  assert.equal(local, Math.floor(wire * 0.85))
})

test('历史存档：compact 摘要头从 .agent-compact.json 还原，老块只给界面看', () => {
  const home = freshHome()
  try {
    const proj = 'p-archive'
    const dir = path.join(home, 'projects', proj)
    fs.mkdirSync(dir, { recursive: true })
    const blocks = [
      { id: 'c-old', at: 1, items: 12, summary: '最早的一段', original: [{ role: 'user', text: '最早的话' }] },
      { id: 'c-new', at: 2, items: 8, summary: '最近的一段', original: [{ role: 'user', text: '最近压掉的话' }] },
    ]
    fs.writeFileSync(path.join(dir, '.agent-compact.json'), JSON.stringify({ version: 1, blocks }), 'utf8')

    const hist = [{ role: 'user', text: '当前对话', at: 3 }]
    const out = agent.withCompactHeadsForTest(proj, hist)
    assert.equal(out.length, 3)
    assert.deepEqual(out.slice(0, 2).map((m) => m.blockId), ['c-old', 'c-new'])
    assert.equal(out[0].wireSkip, true, '老摘要不能再进模型上下文')
    assert.equal(out[1].wireSkip, false, '最新摘要要进模型上下文')
    assert.equal(out[2].text, '当前对话')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('历史存档：保存 300 条时 compact 摘要头不能被 240 条尾巴截掉', async () => {
  const home = freshHome()
  try {
    const p = await store.createProject({ title: 'history test', mode: 'novel' })
    const head = { role: 'compact', blockId: 'c-keep', text: '摘要', at: 1 }
    const rest = Array.from({ length: 300 }, (_, i) => ({ role: 'user', text: `m${i}`, at: 2 + i }))
    await agent.saveAgentStateForTest(p.id, { history: [head, ...rest], mode: 'step', draftTarget: 'commit' })
    const st = await agent.agentState(p.id)
    assert.equal(st.history[0].role, 'compact')
    assert.equal(st.history[0].blockId, 'c-keep')
    assert.equal(st.history.length, 241, '1 个摘要头 + 最近 240 条')
    assert.equal(st.history.at(-1).text, 'm299')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
