/**
 * 回归：专家团成员车道的 reply 冒充主对话 reply → 界面误判「这一轮结束了」→ 排队失效
 * （2026-12-20 用户报障：主对话明明在跑，发消息却弹「这个项目的 Agent 正在做上一步，等它做完再说话」）。
 *
 * 根因链：
 *   ① core/agent/tools-expert.js 的 onEvent 把成员原始事件 `...(e)` 原样铺进 ctx.onProgress；
 *   ② core/agent/index.js 的 ctx.onProgress 又是 `{ type: 'progress', tool, ...(e||{}) }` —— e.type 把
 *      'progress' 盖掉，成员自己的 reply / aborted / need-confirm 被当成主对话事件发给渲染层；
 *   ③ 渲染层收到 reply 就把 agentBusy 清成 false（那一轮其实还在跑），下一条消息 submit 不走排队、
 *      直接发主进程 → 被 agentRuns 挡回 → 弹「正在做上一步」。
 *   ④ 顺带：被挡回的调用 runOnce 的 finally 还会推一条 idle，进一步让界面以为忙完了。
 *
 * 全部本地临时目录 + 假模型 HTTP 服务，不联网、不花余额。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

const ROOT = path.resolve(import.meta.dirname, '..')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-member-events-'))
process.env.MANJU_STUDIO_HOME = home

const ex = await import('../core/experts/index.js')
const store = await import('../core/store.js')
const agent = await import('../core/agent/index.js')
const capIndex = await import('../core/dsh-lite/index.js')
capIndex.init(home)

function writePkg(dir, { name, expertType, lead, members = [] }) {
  fs.mkdirSync(path.join(dir, '.codebuddy-plugin'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'agents'), { recursive: true })
  const md = (id, body) => `---\nname: ${id}\ndescription: ${id}\nprofession:\n  zh: ${id}\ndisplayName:\n  zh: ${id}\n---\n# ${id}\n${body}\n`
  fs.writeFileSync(path.join(dir, 'agents', `${lead.id}.md`), md(lead.id, lead.body), 'utf8')
  for (const m of members) fs.writeFileSync(path.join(dir, 'agents', `${m.id}.md`), md(m.id, m.body), 'utf8')
  fs.writeFileSync(path.join(dir, '.codebuddy-plugin', 'plugin.json'), JSON.stringify({
    name,
    version: '1.0.0',
    expertType,
    displayName: { zh: name },
    agents: [`./agents/${lead.id}.md`, ...members.map((m) => `./agents/${m.id}.md`)],
    ...(expertType === 'team' ? { teamInfo: { leadAgent: lead.id, memberAgents: members.map((m) => m.id) } } : {}),
  }, null, 2), 'utf8')
}

writePkg(path.join(home, 'pkgs', 'team-novel'), {
  name: 'team-novel',
  expertType: 'team',
  lead: { id: 'lead', body: '你是主理人，不亲自干活，派活给成员。' },
  members: [{ id: 'writer', body: '你负责写正文。' }],
})

test('专家团成员车道的 reply 只能以 progress 上浮，不能冒充主对话的 reply（否则界面误判忙碌结束 → 排队失效）', async () => {
  ex.installFromDir(path.join(home, 'pkgs', 'team-novel'), { mode: 'novel' })
  ex.setActiveExpert('novel', 'team-novel')
  const reqs = []
  const server = http.createServer((req, res) => {
    let b = ''
    req.on('data', (c) => (b += c))
    req.on('end', () => {
      reqs.push(b)
      // 顺序是固定的：第 1 次主理人派活 → 第 2 次成员车道回话 → 第 3 次主理人收尾。
      // （别按 prompt 里有没有 task 文本判身份：主理人第二次请求的历史里也带着那段 task。）
      const n = reqs.length
      let content
      if (n === 2) {
        content = JSON.stringify({ reply: 'MEMBER_DONE_9', done: true })
      } else if (n === 1) {
        content = JSON.stringify({ tool: 'expert_team_dispatch', args: { member: 'writer', task: 'MEMBER_TASK_SENTINEL 请回一句话' }, thought: '派活' })
      } else {
        content = JSON.stringify({ reply: 'LEAD_FINAL_9', done: true })
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'fake', object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    store.patchConfig({
      llm: {
        active: 'fake',
        providers: { fake: { label: '假', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'x', model: 'm', kind: 'openai' } },
      },
    })
    const p = store.createProject({ title: '成员事件不冒充主对话', mode: 'novel' })
    await agent.agentReset(p.id)
    await agent.agentSetMode(p.id, 'full')
    const events = []
    const r = await agent.agentSend(p.id, '继续', { providerId: 'fake', onEvent: (e) => events.push(e) })

    // 成员车道确实跑到了「说完了」那一步（否则本用例没有测到东西）
    assert.ok(events.some((e) => e.stage === 'member' && String(e.text || '').includes('MEMBER_DONE_9')), '成员的回复应作为进度上浮给界面')

    // 关键断言：成员自己的 reply 绝不能以主对话的 reply 事件上浮
    const leaks = events.filter((e) => e.type === 'reply' && String(e.text || '').includes('MEMBER_DONE_9'))
    assert.equal(
      leaks.length,
      0,
      `成员的 reply 不能冒充主对话 reply（会让界面把 agentBusy 清成 false，排队机制失效）；泄漏事件：${JSON.stringify(leaks.map((e) => ({ tool: e.tool, text: String(e.text || '').slice(0, 100) })))}`,
    )

    // 成员上浮的所有事件，type 都必须是 progress（渲染层只把它当进度看）
    const memberEvents = events.filter((e) => e.stage === 'member')
    assert.ok(memberEvents.length > 0, '成员的进度仍应上浮给界面')
    assert.ok(memberEvents.every((e) => e.type === 'progress'), `成员事件上浮时 type 必须保持 progress，实际：${[...new Set(memberEvents.map((e) => e.type))].join(',')}`)
    assert.ok(memberEvents.every((e) => !('pending' in e)), '成员事件不能夹带 need-confirm 的 pending')

    // 主对话自己的 reply 照常上浮
    assert.ok(events.some((e) => e.type === 'reply' && String(e.text || '').includes('LEAD_FINAL_9')), '主对话自己的 reply 正常上浮')
    assert.equal(r.action, 'done')
  } finally {
    await new Promise((r) => server.close(r))
    ex.setActiveExpert('novel', '')
  }
})

test('主进程：被「正在做上一步」拒掉的调用不推 idle（否则界面会误以为正在跑的那一轮结束了）', () => {
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8')
  // 制作 Agent：busy 拒绝带 AGENT_BUSY 码；只有真正开跑过的（started）才推 idle
  assert.match(main, /AGENT_BUSY'/)
  assert.match(main, /if \(started\) \{[\s\S]{0,160}agentEmit\(id, \{ type: 'idle', sessionId: sid, at: Date\.now\(\) \}\)/)
  assert.match(main, /if \(started\) \{[\s\S]{0,120}emitEditor\(id, \{ type: 'idle', at: Date\.now\(\) \}\)/)
})

test('渲染层：expert_team_dispatch 转上来的成员事件只当进度，绝不拿来清 agentBusy', () => {
  const novel = fs.readFileSync(path.join(ROOT, 'renderer/novel-mode.js'), 'utf8')
  const app = fs.readFileSync(path.join(ROOT, 'renderer/app.js'), 'utf8')
  for (const [name, src] of [['renderer/novel-mode.js', novel], ['renderer/app.js', app]]) {
    assert.match(
      src,
      /if \(e\.stage === 'member'\)[\s\S]{0,260}return/,
      `${name} 的事件入口应先把 stage==='member' 的成员进度截住，不能落到 reply/aborted/idle 分支`,
    )
  }
})
