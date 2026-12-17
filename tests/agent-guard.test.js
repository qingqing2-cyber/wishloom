/**
 * Agent 主循环的两道「护栏」回归测试（2026-12-08 审计后补）。
 *
 * 只测不依赖模型、不依赖真实项目的部分：
 *   · 上下文预算：单条超长消息要截断，而不是把更早的历史整段丢掉；
 *   · 子任务：能取消，且能力包里确实挂出了 cancel。
 *
 * 跑法：npm test（= node --import ./tests/loader.mjs --test tests/）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

const agent = await import('../core/agent/index.js')

test('上下文预算：单条放不进剩余空间时截断它，不能把更早的内容整段吞掉', () => {
  const history = [
    { role: 'user', text: `【老约束】${'甲'.repeat(400)}` },
    { role: 'assistant', text: '好，记住了' },
  ]
  // 预算小到只装得下一部分：从最新往回扫，第二条装进去，第一条超了就截。
  const { messages } = agent.buildWireMessagesForTest(history, { budget: 300 })
  const all = messages.map((m) => m.content).join('\n')
  assert.ok(all.includes('老约束'), '更早的约束不能整段消失')
  assert.ok(/已截断/.test(all), '放不下的那一条要说清自己被截断了，而不是静默丢')
  assert.ok(all.includes('好，记住了'), '最近的消息必须完整在场')
})

test('上下文预算：整条都放得下时一个字都不截', () => {
  const history = [
    { role: 'user', text: '短' },
    { role: 'assistant', text: '也短' },
  ]
  const { messages } = agent.buildWireMessagesForTest(history, { budget: 5000 })
  const all = messages.map((m) => m.content).join('\n')
  assert.ok(all.includes('短'))
  assert.ok(all.includes('也短'))
  assert.equal(/已截断/.test(all), false, '没超预算就不该出现截断标记')
})

test('用户图片随对话消息透传，并限制为最近 6 张 / 18 MB', () => {
  const history = [
    { role: 'user', text: '旧图', images: [{ name: 'old.png', path: 'C:/project/.agent/images/old.png', sizeBytes: 10 }] },
    { role: 'assistant', text: '收到' },
    { role: 'user', text: '看这些图', images: Array.from({ length: 7 }, (_, i) => ({ name: `image-${i}.png`, path: `C:/project/.agent/images/${i}.png`, sizeBytes: 10 })) },
  ]
  const { messages } = agent.buildWireMessagesForTest(history, { budget: 5000 })
  const images = messages.flatMap((message) => message.images || [])
  assert.equal(images.length, 6)
  assert.deepEqual(images.map((image) => image.name), Array.from({ length: 6 }, (_, i) => `image-${i}.png`))
  assert.ok(messages.some((message) => message.content.includes('附带图片 7 张')))
})

test('子任务取结论：停在你确认 / 已停止 都不能被当成「做完了」', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'manju-subres-'))
  process.env.MANJU_STUDIO_HOME = root
  try {
    const capIndex = await import('../core/dsh-lite/index.js')
    capIndex.init(root)
    const { CAP_TOOLS } = await import('../core/dsh-lite/tools.js')
    const result = CAP_TOOLS.find((t) => t.name === 'dsh_subagent_result')
    const dir = path.join(root, 'subagents')
    fs.mkdirSync(dir, { recursive: true })
    const write = (rec) => fs.writeFileSync(path.join(dir, `${rec.id}.json`), JSON.stringify(rec), 'utf8')

    write({ id: 'b1', state: 'blocked', summary: '写到一半', detail: { blocked: { label: '出图' } } })
    const blocked = await result.run({}, { id: 'b1' })
    assert.equal(blocked.ok, false, '停下来等人不是结论')
    assert.match(blocked.summary, /等你确认/)

    write({ id: 'c1', state: 'cancelled', summary: '半截' })
    const cancelled = await result.run({}, { id: 'c1' })
    assert.equal(cancelled.ok, false, '被停止的也不能当结论')
    assert.match(cancelled.summary, /已被停止/)

    write({ id: 'd1', state: 'done', summary: '真的做完了' })
    const done = await result.run({}, { id: 'd1' })
    assert.equal(done.ok, true)
    assert.match(done.summary, /真的做完了/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
