/**
 * 动作方言与「假工具缺失」修正（2026-12-25 下午，用户手机端报障）：
 *   成员模型实际输出的是 {"action":"read_manuscript","chapter":"C115"} /
 *   {"tool":"read_manuscript","parameters":{"chapter":"C115"}} 这类方言，
 *   旧解析只认 tool + args → 参数被静默丢掉，read_manuscript 走了「不传章节=第一章」的默认，
 *   成员看到读回来是 C03《第一章》，就误判成「工具没挂载」并收工。
 *
 * 本文件锁住四件事：
 *   ① 动作方言归一（action / parameters / params / arguments / 顶层散参数）
 *   ② read_manuscript 不传章节时必须在结果里说清「默认读了第一章」
 *   ③ write_manuscript 接受 content/body 别名，空正文的报错要指出该用 text
 *   ④ 新的「没有动作接口 / 环境阻塞 / 检索不到工具」措辞要被识别为假工具缺失
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-action-dialect-'))
process.env.MANJU_STUDIO_HOME = HOME
after(() => { try { fs.rmSync(HOME, { recursive: true, force: true }) } catch { /* 句柄未释放也无妨 */ } })
process.env.MANJU_AGENT_AUTO_CONTINUE = '0'

const store = await import('../core/store.js')
const caps = await import('../core/dsh-lite/index.js')
const tools = await import('../core/agent/tools.js')
const continuation = await import('../core/agent/continuation.js')
const agent = await import('../core/agent/index.js')
const manuscript = await import('../core/manuscript.js')
caps.init(store.dataRoot())

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function stubServer(t, handler) {
  const calls = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let body = null
      try { body = JSON.parse(raw) } catch { /* 兼容 */ }
      calls.push({ url: req.url, body })
      const out = handler(body, calls.length)
      res.writeHead(out.status || 200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(out.json ?? out))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => { server.closeAllConnections?.(); try { server.close() } catch { /* 已关 */ } })
  return { port: server.address().port, calls }
}

function makeBook() {
  const p = store.createProject({ title: '方言书', mode: 'novel' })
  const ori = store.readProject(p.id)
  ori.chapters = [
    { id: 'C03', name: '第一章' },
    { id: 'C115', name: '第一百一十三章' },
  ]
  store.writeProject(ori)
  manuscript.writeChapterText(p.id, 'C03', '第一章的旧内容。'.repeat(40))
  manuscript.writeChapterText(p.id, 'C115', '第一百一十三章的旧内容。'.repeat(40))
  return p
}

const runTool = async (name, args, projectId) => {
  const t = tools.toolByName(name, 'novel', '')
  return t.run({ projectId, mode: 'novel' }, args)
}

// ① 动作方言

test('① 动作方言：action / parameters / params / arguments / 顶层散参数都归一成 tool + args', () => {
  const cases = [
    ['{"action":"read_manuscript","chapter":"C115"}', 'read_manuscript', 'C115'],
    ['{"tool":"read_manuscript","parameters":{"chapter":"C115"}}', 'read_manuscript', 'C115'],
    ['{"tool":"read_manuscript","params":{"chapter":"C115"}}', 'read_manuscript', 'C115'],
    ['{"tool":"write_manuscript","arguments":{"chapter":"C115","text":"正文"}}', 'write_manuscript', 'C115'],
    ['{"action":"read_manuscript","parameters":{"chapter":"C115"}}', 'read_manuscript', 'C115'],
  ]
  for (const [raw, wantTool, wantChapter] of cases) {
    const act = continuation.parseAgentAction(raw)
    assert.ok(act, `应能解析：${raw}`)
    assert.equal(act.tool, wantTool, `工具名解析错：${raw}`)
    assert.equal(String(act.args.chapter || ''), wantChapter, `参数被丢掉：${raw}`)
  }
  // 这些方言不能被当成「没有动作」
  assert.equal(continuation.agentActionIssue('{"action":"read_manuscript","chapter":"C115"}'), null)
  // 标准写法不受影响
  assert.deepEqual(continuation.parseAgentAction('{"tool":"x","args":{"a":1}}').args, { a: 1 })
})

// ② read_manuscript

test('② read_manuscript：传 C115 必须读到第一百一十三章；不传章节要明说「默认读了第一章」', async () => {
  const p = makeBook()
  const r = await runTool('read_manuscript', { chapter: 'C115' }, p.id)
  assert.equal(r.ok, true, r.summary)
  assert.equal(r.chapter?.id, 'C115', `读错章了：${r.summary}`)
  assert.match(r.summary, /第一百一十三章/)
  assert.doesNotMatch(r.summary, /第一章」全文/)

  const d = await runTool('read_manuscript', {}, p.id)
  assert.equal(d.ok, true)
  assert.equal(d.chapter?.id, 'C03', '不传章节按老约定仍读第一章')
  assert.match(d.summary, /默认读了第一章|没传 chapter/, `不传章节要给出警告，实际：${d.summary}`)
})

// ③ write_manuscript 参数别名

test('③ write_manuscript 接受 content/body 别名；空正文报错要指出用 text', async () => {
  const p = makeBook()
  const body = '藤尖扎进腐壳，李星辞牙根先凉了。'.repeat(160) // 2700+ 字，过单章字数门
  const r = await runTool('write_manuscript', { chapter: 'C115', content: body }, p.id)
  assert.equal(r.ok, true, r.summary)
  const saved = manuscript.readChapterText(p.id, 'C115', store.readProject(p.id))
  assert.match(saved, /藤尖扎进腐壳/, 'content 别名必须真的写进去')

  const empty = await runTool('write_manuscript', { chapter: 'C115' }, p.id)
  assert.equal(empty.ok, false)
  assert.match(empty.summary, /text/, `空正文要告诉模型正文放 text：${empty.summary}`)
})

// ④ 新措辞识别

test('④ 「没有可调用的动作接口 / 被工具环境阻塞 / 检索不到这些接口」要识别为假工具缺失', async () => {
  const should = [
    '当前运行环境未提供 `read_manuscript`、`chapter_brief`、`read_file`、`write_manuscript` 等工具。',
    '当前被工具环境阻塞，尚未执行任何写库或文件操作。我已检索当前会话可用工具，但没有找到任务必需的这些接口。',
    '当前接口未提供可执行的许愿台 JSON 动作通道，我无法真实调用 read_skill、write_manuscript。',
    '本会话没有可调用的许愿台 JSON 动作接口，我不能伪造落库、读回或检测结果。',
    '工具检索只返回了 AgentStop；你提供的是元数据不是入口。',
    '当前会话未提供 read_manuscript、write_manuscript、set_progress 等项目动作工具，请将上述工具挂载到当前会话后重试。',
  ]
  for (const txt of should) {
    assert.equal(agent.isShellExcuseForTest(txt, 'novel', ''), true, `漏判：${txt}`)
  }
  // 同时带「没有接口」+「尚未执行」的句子，writer 声明纠偏也要接住
  for (const txt of [
    '当前被工具环境阻塞，尚未执行任何写库或文件操作。我已检索当前会话可用工具，但没有找到任务必需的这些接口。',
    '当前运行环境未提供 write_manuscript 等工具，尚未执行任何写入。',
  ]) {
    assert.equal(continuation.unavailableWriteClaimDisposition(txt, true, 0), 'retry', `漏判（claim）：${txt}`)
  }
  const normal = [
    '我已读取 C115，共 5779 字；接下来按章纲改写。',
    '这条线索还没收：玉佩缺口（第 12 章该收）。',
    '本章依据齐了：角色卡 6 本、设定 6 条。',
  ]
  for (const txt of normal) {
    assert.equal(agent.isShellExcuseForTest(txt, 'novel', ''), false, `误判：${txt}`)
  }
})

// ⑤ 端到端：成员用方言动作也能真正读写、不会误读第一章

test('⑤ 端到端：成员发 {"action":"read_manuscript"} / {"tool":"write_manuscript","parameters":{...}} 能真实落库', async (t) => {
  const p = makeBook()
  const body = '藤尖扎进腐壳，李星辞牙根先凉了。黑水顺着藤心倒灌，土腥味顶上来。'.repeat(100)
  const script = [
    // 写正文前系统要求先读过 Skill（现有的质量门）；成员真实跑时也会先读
    JSON.stringify({ tool: 'read_skill', parameters: { name: 'story-deslop' } }),
    JSON.stringify({ action: 'read_manuscript', chapter: 'C115' }),
    JSON.stringify({ tool: 'write_manuscript', parameters: { chapter: 'C115', content: body } }),
    JSON.stringify({ thought: '落库完成', done: true, reply: 'C115 已落库' }),
  ]
  let n = 0
  const srv = await stubServer(t, () => {
    const text = script[Math.min(n, script.length - 1)]
    n += 1
    return {
      json: {
        id: 't', object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      },
    }
  })
  store.patchConfig({
    llm: { active: 'dialect', providers: { dialect: { baseUrl: `http://127.0.0.1:${srv.port}/v1`, apiKey: 'x', model: 'm', kind: 'openai' } } },
    agent: { autoContinue: false },
  })
  await agent.agentSetMode(p.id, 'full')
  await agent.agentSend(p.id, '把 C115 落库', { depth: 1, providerId: 'dialect' })
  await sleep(50)

  const hist = store.readProject(p.id).agent.history || []
  const readRow = hist.find((m) => m.role === 'tool' && m.tool === 'read_manuscript')
  assert.ok(readRow, '应该有 read_manuscript 的工具结果')
  assert.equal(readRow.ok, true, readRow.text)
  assert.equal(readRow.args?.chapter, 'C115', `读的章不对：${JSON.stringify(readRow.args)}`)
  assert.match(String(readRow.text), /第一百一十三章/, `读回来的章不对：${readRow.text}`)
  assert.doesNotMatch(String(readRow.text), /「第一章」/, '不能误读第一章')

  const saved = manuscript.readChapterText(p.id, 'C115', store.readProject(p.id))
  assert.match(saved, /藤尖扎进腐壳/, 'write_manuscript 的 parameters/content 必须真的落库')
  assert.ok(saved.length > 500, `落库字数太少：${saved.length}`)
})
