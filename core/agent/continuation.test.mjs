/**
 * Agent 续跑 / 一句话进度（continuation）单测 —— 先红后绿。
 *
 * 用户 m04167 贴图原文：「上一轮 24 步到顶了。接着往下做，别重头再来；
 * 能一句话说清进度继续说。」；m04169 追问「我软件里这个 Agent 为什么一次只能做 24 步，
 * 可以解决吗」。这里钉死解决办法的纯函数契约：
 *
 *   ① 步数从配置/环境取，默认 200，不再是 24；自动续跑默认开、轮数有上限。
 *   ② 动作解析兼容 progress / set_progress，模型能随手记一句进度。
 *   ③ 到顶时基于同一份 history 生成一句话进度，明确「接着往下做，别重头再来」。
 *   ④ 只在「步数到顶」时按配置续跑；need-confirm / stuck / done 都不续。
 *
 * 纯函数、零模型、零网络、零余额；不读项目文件、不写磁盘。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

let C
test.before(async () => {
  C = await import('./continuation.js')
})

const state = () => ({
  mode: 'auto',
  history: [
    { role: 'user', text: '继续第 1 章：把 S17 起每镜 visualEn 补到 25+ tag，并把中文概念翻成英文。', at: 1 },
    { role: 'tool', tool: 'read_shot', text: '读到 C01-S17，visualEn 偏薄', ok: true, at: 2 },
    { role: 'tool', tool: 'write_shot', text: '已改 C01-S17：补了前中后景与光位，25+ tag', ok: true, at: 3 },
    { role: 'tool', tool: 'read_shot', text: '读到 C01-S18', ok: false, at: 4 },
  ],
})

test('[1] normalizeLimits：默认不限步数（0）、自动续跑开、轮数有上限；配置可覆盖', () => {
  const d = C.normalizeLimits({}, {})
  assert.equal(d.maxSteps, 0, '默认 0 = 不限步数（用户 m16609 关掉 200 步上限）')
  // 不限资源：默认不限工具调用数；正数完全按用户设置，不做产品级硬夹。
  assert.equal(d.maxToolCalls, 0, '默认 0 = 不限工具调用数')
  assert.equal(C.normalizeLimits({ agent: { maxToolCalls: 1 } }, {}).maxToolCalls, 1, '用户填多少就多少，不偷偷抬到下限')
  assert.equal(C.normalizeLimits({ agent: { maxToolCalls: 99999 } }, {}).maxToolCalls, 99999, '不设产品级上限')
  assert.equal(C.normalizeLimits({}, { MANJU_AGENT_MAX_TOOL_CALLS: '40' }).maxToolCalls, 40, '环境变量能应急覆盖')
  assert.equal(d.autoContinue, true, '长活接着往下做')
  assert.equal(d.autoContinueRounds, 2)

  const c = C.normalizeLimits({ agent: { maxSteps: 320, autoContinue: false, autoContinueRounds: 4 } }, {})
  assert.equal(c.maxSteps, 320)
  assert.equal(c.autoContinue, false, '设置页能关')
  assert.equal(c.autoContinueRounds, 4)

  const clamped = C.normalizeLimits({ agent: { maxSteps: 2, autoContinueRounds: 999, autoContinue: 'yes' } }, {})
  assert.equal(clamped.maxSteps, 8, '正数才有下限 8')
  assert.equal(clamped.autoContinueRounds, 10, '上限 10')
  assert.equal(clamped.autoContinue, true)

  // 0 / 负数 = 不限，不能被夹成 8（那等于「想关掉上限反而变成最少步数」）
  assert.equal(C.normalizeLimits({ agent: { maxSteps: 0 } }, {}).maxSteps, 0, '0 = 不限')
  assert.equal(C.normalizeLimits({ agent: { maxSteps: -5 } }, {}).maxSteps, 0, '负数 = 不限')
  assert.equal(C.normalizeLimits({}, { MANJU_AGENT_MAX_STEPS: '0' }).maxSteps, 0, '环境变量 0 = 不限')
})

test('[2] normalizeLimits：环境变量可作为应急覆盖，配置优先', () => {
  const env = { MANJU_AGENT_MAX_STEPS: '360', MANJU_AGENT_AUTO_CONTINUE: '0', MANJU_AGENT_AUTO_CONTINUE_ROUNDS: '3' }
  const e = C.normalizeLimits({}, env)
  assert.equal(e.maxSteps, 360)
  assert.equal(e.autoContinue, false)
  assert.equal(e.autoContinueRounds, 3)

  const cfg = C.normalizeLimits({ agent: { maxSteps: 250, autoContinue: true, autoContinueRounds: 1 } }, env)
  assert.equal(cfg.maxSteps, 250, '设置页优先于环境变量')
  assert.equal(cfg.autoContinue, true)
  assert.equal(cfg.autoContinueRounds, 1)
})

test('[3] parseAgentAction：普通工具动作照旧，附带 progress 也留下来', () => {
  const a = C.parseAgentAction('```json\n{"thought":"先读","tool":"read_shot","args":{"shotId":"C01-S17"},"progress":"已读到 S17"}\n```')
  assert.ok(a)
  assert.equal(a.tool, 'read_shot')
  assert.deepEqual(a.args, { shotId: 'C01-S17' })
  assert.equal(a.progress, '已读到 S17')

  const b = C.parseAgentAction('不是 JSON 的散文')
  assert.equal(b, null)
})

test('[4] parseAgentAction：只记进度 / set_progress 也认，且不是未知工具', () => {
  const a = C.parseAgentAction('{"progress":{"task":"补 visualEn","note":"已补到 C01-S24","count":24},"thought":"记一下"}')
  assert.ok(a)
  assert.equal(a.tool, '')
  assert.equal(a.reply, '')
  assert.equal(a.progress.note, '已补到 C01-S24')

  const b = C.parseAgentAction('{"tool":"set_progress","args":{"note":"S17 起每镜补到 25+ tag","count":8},"thought":"接着做"}')
  assert.ok(b)
  assert.equal(b.tool, '', 'set_progress 转成内部进度，不喂给 toolByName')
  assert.equal(b.progress.note, 'S17 起每镜补到 25+ tag')

  const c = C.parseAgentAction('{"thought":"啥也不干"}')
  assert.equal(c.thought, '啥也不干', '合法想法交给主循环的空转保护处理')
  assert.equal(c.tool, '')
})

test('[5] progressOfAction / summarizeProgress：同一份 history 产出一句人话进度', () => {
  const st = state()
  const act = C.parseAgentAction('{"tool":"set_progress","args":{"note":"已补到 C01-S24，下一步 C01-S25","count":24}}')
  const p = C.progressOfAction(act, st, { round: 2, roundsUsed: 1, reason: 'limit', limits: { maxSteps: 200 } })
  assert.match(p.note, /C01-S24/)
  assert.match(p.task, /S17|visualEn/)
  assert.match(p.text, /进度/)
  assert.match(p.text, /接着/)
  assert.match(p.text, /别重头再来/)
  assert.ok(p.text.length <= 140, '一句话要短')

  const s = C.summarizeProgress(st, { round: 2, roundsUsed: 1, reason: 'limit', limits: { maxSteps: 200 } })
  assert.match(s.note, /已改 C01-S17|25\+ tag/)
  assert.equal(s.count, 2, '数成功的工具步')
  assert.equal(s.round, 2)
  assert.match(s.text, /第 2 轮|2 轮|round/i)
})

test('[6] shouldAutoContinue：只在到顶且开着续跑、轮数没用完时接上', () => {
  const limits = C.normalizeLimits({}, {})
  assert.equal(C.shouldAutoContinue(limits, { reason: 'limit', roundsUsed: 0 }), true)
  assert.equal(C.shouldAutoContinue(limits, { reason: 'limit', roundsUsed: 1 }), true)
  assert.equal(C.shouldAutoContinue(limits, { reason: 'limit', roundsUsed: 2 }), false, '轮数用完就停')
  assert.equal(C.shouldAutoContinue(limits, { reason: 'need-confirm', roundsUsed: 0 }), false)
  assert.equal(C.shouldAutoContinue(limits, { reason: 'stuck', roundsUsed: 0 }), false)
  assert.equal(C.shouldAutoContinue({ ...limits, autoContinue: false }, { reason: 'limit', roundsUsed: 0 }), false)
})

test('[7] continuationPrompt：明确带上进度、接着往下做、别重头再来', () => {
  const p = C.summarizeProgress(state(), { round: 3, roundsUsed: 2, reason: 'limit', limits: { maxSteps: 200 } })
  const line = C.continuationPrompt(p)
  assert.match(line, /【进度】/)
  assert.match(line, /接着往下做/)
  assert.match(line, /别重头再来/)
  assert.match(line, /已改 C01-S17|25\+ tag/)
})

test('[8] progressTextForStatus：状态栏只显示一行，带步数轮数', () => {
  const line = C.progressTextForStatus({
    task: '补 visualEn', note: '已补到 C01-S24，下一步 C01-S25', count: 24,
    round: 2, roundsUsed: 1, limits: { maxSteps: 200, autoContinueRounds: 2 },
  })
  assert.match(line, /补 visualEn/)
  assert.match(line, /C01-S25/)
  assert.match(line, /200/)
  assert.ok(!line.includes('\n'), '状态栏一行')
  assert.ok(line.length <= 160)
})
