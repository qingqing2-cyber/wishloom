/**
 * 2026-12-26 实测监控抓到的「压缩死亡螺旋」回归测试：
 * 真实子任务车道（sub-sub-my363zzan30）16:20 起每 40–70 秒压一次、每次只折 3–5 条，
 * 刚读的 read_skill / list_chapters 立刻被折成摘要 → 模型重读 → 再被压 → 原地空转 40 分钟。
 *
 * 根因三处（本文件逐条钉住）：
 *  1. afterChars 用 `m.text || m.feed` 算，realChars 用 `m.feed || m.text` 算 —— 压后基准虚小 30 倍，
 *     下一轮 grew 假性暴涨几万，每轮都触发增长层压缩；
 *  2. 压力层 keep 只看条数（max(4, len/3)），不看体积 —— 压完剩下的真实 feed 仍超 budget，下轮又触发；
 *  3. carryFacts 把「【之前定下的】」前缀并进文本且从老摘要往新遍历 —— 前缀越叠越多、老行挤掉新事实。
 *  另加一条：单次大列表工具输出（如 list_chapters 2.1 万字）应进 tool-output 存档而非整段留在 feed 撑爆预算。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const compact = await import('../core/compact.js')
const toolOutput = await import('../core/tool-output.js')
const { TOOL_SPILL_CHARS } = await import('../core/context-window.js')

function freshHome(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wl-csp-${tag}-`))
  process.env.MANJU_STUDIO_HOME = dir
  return dir
}
const cleanup = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} }
const wireLen = (m) => String(m?.feed || m?.text || '').length
const realOf = (list) => list.filter((m) => m && m.role !== 'compact' && !m.wireSkip)
const realCharsOf = (list) => realOf(list).reduce((n, m) => n + wireLen(m), 0)
const toolMsg = (i, feedChars, label = 'skill') => ({
  role: 'tool', tool: 'read_skill', ok: true,
  text: `skill · ${label}${i}`,
  feed: `skill · ${label}${i}\n明细：` + '正'.repeat(Math.max(1, feedChars - 20)),
  at: 1000 + i,
})

test('① afterChars 与 realChars 同口径：压完不新增任何消息绝不能再压', async () => {
  const home = freshHome('a')
  try {
    const proj = 'p-a'
    fs.mkdirSync(path.join(home, 'projects', proj), { recursive: true })
    let cur = [{ role: 'user', text: '任务：复盘前 112 章并补齐关系网', at: 1 }]
    for (let i = 0; i < 20; i++) cur.push(toolMsg(i, 12000))
    let calls = 0
    const chat = async () => { calls += 1; return { text: '- 已读若干 skill' } }
    const r1 = await compact.maybeCompact(proj, cur, { budget: 51000, growth: 24000, lane: 'laneA', chat })
    assert.ok(r1.block, '首轮超过预算应正常压缩')
    cur = r1.history
    const callsAfter1 = calls
    assert.equal(r1.block.afterChars, realCharsOf(cur), 'block.afterChars 必须等于压完后模型实际可见真实消息的字符数（feed 优先）')
    const r2 = await compact.maybeCompact(proj, cur, { budget: 51000, growth: 24000, lane: 'laneA', chat })
    assert.equal(r2.block, null, '一条新消息都没加却立刻又压了一次 —— 压缩死亡螺旋')
    assert.equal(calls, callsAfter1, '不该白调模型写摘要')
  } finally { cleanup(home) }
})

test('② 压力层按体积留尾部：压完后真实可见体积必须降到 budget 之内，且最新内容不被折走', async () => {
  const home = freshHome('b')
  try {
    const proj = 'p-b'
    fs.mkdirSync(path.join(home, 'projects', proj), { recursive: true })
    const budget = 51000
    let cur = [{ role: 'user', text: '任务', at: 1 }]
    for (let i = 0; i < 16; i++) cur.push({ ...toolMsg(i, 11000, `batch${i}`), feed: `batch${i} ` + '章'.repeat(11000) })
    const r = await compact.maybeCompact(proj, cur, { budget, growth: 0, lane: 'laneB', chat: async () => ({ text: '' }) })
    assert.ok(r.block, '16 条大工具结果应触发压力压缩')
    const afterChars = realCharsOf(r.history)
    assert.ok(afterChars <= budget, `压完后 realChars=${afterChars} 仍大于 budget=${budget}，下一轮必然又压（死循环）`)
    const kept = realOf(r.history).filter((m) => m.role === 'tool')
    assert.ok(kept.some((m) => String(m.feed).includes('batch15')), '最新一条工具结果必须保留原文，不能被压掉')
  } finally { cleanup(home) }
})

test('③ 增长层不折刚读的 skill：新增条数太少时不做增量小压缩，攒够批量再压且保住最近 12 条', async () => {
  const home = freshHome('c')
  try {
    const proj = 'p-c'
    fs.mkdirSync(path.join(home, 'projects', proj), { recursive: true })
    let cur = [{ role: 'user', text: '任务', at: 1 }]
    for (let i = 0; i < 30; i++) cur.push(toolMsg(i, 9000, `old${i}`))
    const r1 = await compact.maybeCompact(proj, cur, { budget: 51000, growth: 20000, lane: 'laneC', chat: async () => ({ text: '- 旧批已完成核对' }) })
    assert.ok(r1.block)
    cur = r1.history
    // 刚读 2 个 skill（只新增 4 条真实消息，feed 涨 ~28k > growth 20k，但真实总尺寸仍在 budget 内）
    const baseAt = 5000
    const extra = []
    for (let i = 0; i < 2; i++) {
      extra.push({ role: 'assistant', text: '再读个技能', at: baseAt + i * 2 })
      extra.push(toolMsg(100 + i, 14000, 'freshSkill'))
    }
    cur = [...cur, ...extra]
    const r2 = await compact.maybeCompact(proj, cur, { budget: 51000, growth: 20000, lane: 'laneC', chat: async () => ({ text: '- 新摘要' }) })
    assert.equal(r2.block, null, '刚新增的 2 个 skill 还不满批量就被折走，正是重读死循环的来源')
    assert.ok(realOf(cur).some((m) => String(m.feed || '').includes('freshSkill100')), '刚读的 freshSkill100 仍在原文可见区')
  } finally { cleanup(home) }
})

test('④ carryFacts：多次压缩不叠「【之前定下的】」前缀，最新结论不被老摘要挤出 8 行名额', async () => {
  const home = freshHome('d')
  try {
    const proj = 'p-d'
    fs.mkdirSync(path.join(home, 'projects', proj), { recursive: true })
    let cur = [{ role: 'user', text: '任务开始', at: 1 }]
    let lastBlock = null
    for (let round = 1; round <= 4; round++) {
      for (let i = 0; i < 14; i++) {
        cur.push({ role: 'tool', tool: 'write_doc_entry', text: `第${round}批决定：方案代号${['ALPHA', 'BETA', 'GAMMA', 'DELTA'][round - 1]} 第${i}条记录`, feed: `第${round}批决定：方案代号${['ALPHA', 'BETA', 'GAMMA', 'DELTA'][round - 1]} 第${i}条记录` + '详'.repeat(3000), at: round * 1000 + i })
      }
      const r = await compact.maybeCompact(proj, cur, { budget: 20000, growth: 0, lane: 'laneD', chat: async () => ({ text: `- 第${round}批已定下方案代号${['ALPHA', 'BETA', 'GAMMA', 'DELTA'][round - 1]}，本批记录已核对完毕，后续继续按此推进落实。` }) })
      assert.ok(r.block, `第 ${round} 轮压力压缩应触发`)
      cur = r.history
      lastBlock = r.block
    }
    const s = lastBlock.summary
    const prefixCount = (s.match(/【之前定下的】/g) || []).length
    assert.ok(prefixCount <= 1, `摘要里叠了 ${prefixCount} 个「【之前定下的】」前缀`)
    assert.ok(s.includes('ALPHA') && s.includes('DELTA'), `最早的核心代号与最新代号都应可检索到（DELTA 必须在）：${s.slice(0, 260)}`)
  } finally { cleanup(home) }
})

test('⑤ 大列表明细更早进存档：2 万字明细不再整段塞进 feed，全文仍可用 id 读回', async () => {
  const home = freshHome('e')
  try {
    const proj = 'p-e'
    fs.mkdirSync(path.join(home, 'projects', proj), { recursive: true })
    const chapters = []
    for (let i = 1; i <= 180; i++) chapters.push('第 ' + i + ' 位｜C' + String(i + 2).padStart(3, '0') + '｜第' + i + '章标题示例文字｜前章 第' + (i - 1) + '章名｜后章 第' + (i + 1) + '章名｜' + (i % 2 ? '有正文 5600字' : '未写正文') + '｜卷次 第一卷土豆与少年｜备注 无特别说明的补充字段')
    const summary = '共 1056 章，这是第 1-120 章'
    const r = toolOutput.feedOf(proj, 'list_chapters', summary, { chapters })
    assert.ok(r.spill && r.spill.id, '约 2 万字的列表明细应当进存档、feed 只放预览和 id')
    assert.ok(r.feed.length < 6000, `spill 后 feed 不应再塞进两万字（实际 ${r.feed.length}）`)
    assert.ok(r.feed.includes(r.spill.id), 'feed 里要带存档 id 方便 tool_read')
    assert.ok(TOOL_SPILL_CHARS <= 12000, `TOOL_SPILL_CHARS 仍是 ${TOOL_SPILL_CHARS}（太大）`)
    // 存档里仍是完整 JSON，能通过 toolOutput.get 原样取回
    const back = toolOutput.get(proj, r.spill.id)
    assert.ok(String(back?.text || '').includes('C182'), '存档原文没保住末尾章节')
  } finally { cleanup(home) }
})

test('⑥ bili 在场也不能把本地压缩门槛抬到天上去（实测 bili 卡住时两边都不压）', () => {
  const idx = fs.readFileSync('core/agent/index.js', 'utf8')
  assert.doesNotMatch(idx, /localCompactBudgetFor\(llm, true\) \* 2/, '不能再按 bili 在场把本地预算 ×2')
  assert.doesNotMatch(idx, /growthChars\(llm\) \* 3/, '不能再按 bili 在场把增长门槛 ×3')
  assert.match(idx, /budget: localCompactBudgetFor\(llm, false\)/, '本地兜底预算固定走非代理口径（≈5.1 万字符）')
})

test('⑦ 压缩块存档按 mtime/size 缓存：外部改写文件后能失效重读', () => {
  const home = freshHome('g')
  try {
    const proj = 'p-g'
    const dir = path.join(home, 'projects', proj)
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, '.agent-compact.json')
    fs.writeFileSync(file, JSON.stringify({ version: 1, blocks: [{ id: 'a', at: 1, summary: '一', original: [] }] }), 'utf8')
    assert.equal(compact.blocks(proj).length, 1)
    assert.equal(compact.blocks(proj).length, 1, '第二次走缓存也应是同结果')
    // 模拟另一个进程/通道改写存档（size 变化 → 缓存必须失效）
    fs.writeFileSync(file, JSON.stringify({ version: 1, blocks: [{ id: 'a', at: 1, summary: '一', original: [] }, { id: 'b', at: 2, summary: '二', original: [] }] }), 'utf8')
    assert.equal(compact.blocks(proj).length, 2, '外部改写后缓存没失效 —— 会读到旧块')
  } finally { cleanup(home) }
})

test('⑧ 取回落库不能套娃：tool_read / context_expand 的全文不许再次存档截成预览', () => {
  const home = freshHome('h')
  try {
    const proj = 'p-h'
    fs.mkdirSync(path.join(home, 'projects', proj), { recursive: true })
    const big = '关系网全量：' + '条'.repeat(15000)
    const id = toolOutput.save(proj, 'read_relation_graph', big)
    // 直通模式：feed 必须包含完整原文，且不再产生新的存档 id
    const r = toolOutput.feedOf(proj, 'tool_read', '明细取回', { id, text: big }, { noSpill: true })
    assert.equal(r.spill, null, 'tool_read 的取回结果不该再被存档')
    assert.ok(r.feed.includes(big.slice(-200)), `feed 只带了预览，尾部内容丢了：${r.feed.length} 字`)
    assert.ok(!/已完整存档，id=/.test(r.feed), 'feed 里不该再出现新的存档 id（会诱发无限 tool_read）')
    // execTool 接线：这两个工具必须传 noSpill
    const idx = fs.readFileSync('core/agent/index.js', 'utf8')
    assert.match(idx, /noSpill:\s*name === 'tool_read' \|\| name === 'context_expand'/, 'execTool 未给 tool_read/context_expand 开直通')
  } finally { cleanup(home) }
})

test('⑨ 预算上调到 12 万字符：28 章章纲级任务不再被 5.1 万门槛反复打断', async () => {
  const cw = await import('../core/context-window.js')
  const idx = await import('../core/agent/index.js')
  const llm = { model: 'group/ds4.1f' }
  const budget = idx.localCompactBudgetForTest(llm, false)
  assert.ok(cw.CHARS_CAP >= 120000, `CHARS_CAP 仍是 ${cw.CHARS_CAP}，装不下 28 章章纲`)
  assert.ok(budget >= 100000, `本地压缩预算 ${budget} 太低，读 28 章章纲会被反复折走`)
})

test('⑩ 压缩摘要保留「已读章纲清单」：被折走的章纲不会导致从第一章重读', async () => {
  const home = freshHome('i')
  try {
    const proj = 'p-i'
    fs.mkdirSync(path.join(home, 'projects', proj), { recursive: true })
    let cur = [{ role: 'user', text: '任务：读第1~28章章纲后写关系基准', at: 1 }]
    for (let i = 1; i <= 28; i++) {
      cur.push({ role: 'tool', tool: 'read_doc_entry', text: `章纲｜「第${i}章」（CH${i}，1200字） 本章定位：第${i}章要点…`, feed: `章纲｜「第${i}章」（CH${i}，1200字） 本章定位：第${i}章要点…` + '详'.repeat(3000), at: 10 + i })
    }
    const r = await compact.maybeCompact(proj, cur, { budget: 60000, growth: 0, lane: 'laneI', chat: async () => ({ text: '' }) })
    assert.ok(r.block)
    assert.match(r.block.summary, /【已读章纲\/章节】/, '摘要缺「已读章纲」清单')
    assert.match(r.block.summary, /第1章/)
    assert.match(r.block.summary, /不要从第一章重读/)
  } finally { cleanup(home) }
})

test('⑪ 模型摘要泄漏工具调用标记（<call name="compress">）时不得当摘要用，退回规则摘要', async () => {
  // 2026-12-26 18:17 实测：车道 avl4iyxj 的压缩块 cmy3bbnz7 摘要正文里带着
  // `<call name="compress"> <param name="content">…` —— 模型把工具调用格式当摘要吐了回来。
  // looksDegenerate 只认 DSML/invoke name，没拦住这种，于是摘要里塞满标记、模型更看不懂。
  const home = freshHome('j')
  try {
    const proj = 'p-j'
    fs.mkdirSync(path.join(home, 'projects', proj), { recursive: true })
    const cur = [{ role: 'user', text: '任务：读章纲后写关系基准', at: 1 }]
    for (let i = 1; i <= 20; i++) cur.push(toolMsg(i, 6000, '章纲'))
    const leaked = '<call name="compress">\n<param name="content">- 已读章纲若干，未落库</param>\n</call>'
    const r = await compact.maybeCompact(proj, cur, { budget: 40000, growth: 0, lane: 'laneJ', chat: async () => ({ text: leaked }) })
    assert.ok(r.block, '应触发压缩')
    assert.equal(r.block.by, 'rule', '泄漏工具标记的模型摘要必须被拒，改用规则摘要')
    assert.ok(!/<call\b|<param\b|<\/call>/i.test(r.block.summary), '摘要里不能残留工具调用标记')
    assert.ok(!/<call\b|<param\b/i.test(r.history[0].text), '喂给模型的压缩头里不能残留工具调用标记')
  } finally { cleanup(home) }
})

const readMsg = (i, at) => ({
  role: 'tool', tool: 'read_doc_entry', ok: true,
  text: `章纲｜「第${i}章」（CH${i}，1200字） 本章定位：第${i}章要点…`,
  feed: `章纲｜「第${i}章」（CH${i}，1200字） 本章定位：第${i}章要点…` + '详'.repeat(3000),
  at,
})

test('⑫ 已读章纲是累计账本：第二次压缩不能把第一次读过的章弄丢（否则模型以为没读过又重读）', async () => {
  // 2026-12-26 18:31–18:37 实测：车道 avl4iyxj 每次压完摘要只记「本块折进来的」章，
  // 模型读到的摘要写着「未做：第1~23章章纲未读」，于是把 24–28 章读到第 5 遍、34 分钟零落库。
  const home = freshHome('k')
  try {
    const proj = 'p-k'
    fs.mkdirSync(path.join(home, 'projects', proj), { recursive: true })
    let cur = [{ role: 'user', text: '任务：读第1~28章章纲后写关系基准', at: 1 }]
    for (let i = 1; i <= 20; i++) cur.push(readMsg(i, 100 + i))
    const r1 = await compact.maybeCompact(proj, cur, { budget: 25000, growth: 0, lane: 'laneK', chat: async () => ({ text: '' }) })
    assert.ok(r1.block, '第一轮应压缩')
    assert.ok(Array.isArray(r1.block.readChapters) && r1.block.readChapters.length > 0, '压缩块应落一份累计已读章账本 readChapters')
    const firstN = r1.block.readChapters.length
    assert.match(r1.block.summary, /【已读章纲\/章节】/)
    cur = r1.history
    for (let i = 21; i <= 28; i++) cur.push(readMsg(i, 500 + i))
    const r2 = await compact.maybeCompact(proj, cur, { budget: 25000, growth: 0, lane: 'laneK', chat: async () => ({ text: '' }) })
    assert.ok(r2.block, '第二轮应压缩')
    assert.match(r2.block.summary, /【已读章纲\/章节】[^\n]*第1章/, '第二次摘要丢了第一次读过的第 1 章')
    assert.ok(r2.block.readChapters.length > firstN, `累计账本应增长：第一轮 ${firstN} → 第二轮 ${r2.block.readChapters.length}`)
    assert.match(r2.block.summary, new RegExp(`第${r2.block.readChapters.length}章`))
  } finally { cleanup(home) }
})

test('⑬ 写摘要的模型要被告知「此前已读过」：不能把读过的章写成未读', async () => {
  const home = freshHome('l')
  try {
    const proj = 'p-l'
    fs.mkdirSync(path.join(home, 'projects', proj), { recursive: true })
    let cur = [{ role: 'user', text: '任务：读第1~28章章纲后写关系基准', at: 1 }]
    for (let i = 1; i <= 20; i++) cur.push(readMsg(i, 100 + i))
    const r1 = await compact.maybeCompact(proj, cur, { budget: 25000, growth: 0, lane: 'laneL', chat: async () => ({ text: '' }) })
    assert.ok(r1.block)
    cur = r1.history
    for (let i = 21; i <= 28; i++) cur.push(readMsg(i, 500 + i))
    const seen = []
    const r2 = await compact.maybeCompact(proj, cur, {
      budget: 25000, growth: 0, lane: 'laneL',
      chat: async ({ messages }) => { seen.push(messages.map((m) => m.content).join('\n')); return { text: '- 已补读后续章节，仍未写库。' } },
    })
    assert.ok(r2.block)
    assert.ok(seen.length >= 1, '应调用模型写摘要')
    assert.match(seen[0], /此前已读/, '摘要提示里应列出此前已读过的章，避免模型写成「未读」')
    assert.match(seen[0], /第1章/)
  } finally { cleanup(home) }
})

test('⑭ context_expand 不能一次吐回几万字原文（实测 81k → 立刻超预算 → 压完再展开的死循环）', async () => {
  // 2026-12-26 18:42–18:50 实测：新车道 qvf8ji 10 分钟内 8 次压缩，每次压完就调 context_expand，
  // 一次返回 81,423 字（整块 summary+original）→ 单条就把 12 万预算吃掉 2/3 → 立刻又压 → 再展开，无限循环。
  // 改成：不带 index 只回「摘要 + 条目清单（每条一行预览）」；带 index 才取该条原文（单条上限 2 万字）。
  const tools = await import('../core/agent/tools.js')
  const home = freshHome('m')
  try {
    const proj = 'p-m'
    fs.mkdirSync(path.join(home, 'projects', proj), { recursive: true })
    let cur = [{ role: 'user', text: '任务：读章纲后写关系基准', at: 1 }]
    for (let i = 1; i <= 20; i++) cur.push(readMsg(i, 100 + i))
    const r1 = await compact.maybeCompact(proj, cur, { budget: 25000, growth: 0, lane: 'laneM', chat: async () => ({ text: '' }) })
    assert.ok(r1.block)
    const t = tools.toolByName('context_expand', 'novel')
    assert.ok(t, '应有 context_expand 工具')
    const ctx = { projectId: proj }
    const list = await t.run(ctx, { id: r1.block.id })
    assert.ok(list.ok)
    const listLen = JSON.stringify(list).length
    assert.ok(listLen < 8000, `不带 index 的清单不该把原文塞回来：${listLen} 字`)
    assert.ok(Array.isArray(list.items) && list.items.length > 0, '应返回条目清单 items')
    assert.ok(!Array.isArray(list.original), '清单模式不该再带 original 全文数组')
    assert.match(String(list.summary), /index/, '清单里应告诉模型怎么取单条全文（带 index）')
    const one = await t.run(ctx, { id: r1.block.id, index: 0 })
    assert.ok(one.ok)
    assert.ok(String(one.text || '').includes('第1章'), '带 index 应返回第 0 条的原文')
    assert.ok(JSON.stringify(one).length < 6000, `取单条原文不该超过单条体量：${JSON.stringify(one).length}`)
    const oob = await t.run(ctx, { id: r1.block.id, index: 999 })
    assert.equal(oob.ok, false, 'index 越界应明确报错')
  } finally { cleanup(home) }
})

test('⑮ context_status 不能把 360 个块的清单整包吐回来（实测 89,101 字，一条就撑爆预算）', async () => {
  const tools = await import('../core/agent/tools.js')
  const home = freshHome('n')
  try {
    const proj = 'p-n'
    const dir = path.join(home, 'projects', proj)
    fs.mkdirSync(dir, { recursive: true })
    const blocks = []
    for (let i = 0; i < 360; i++) {
      blocks.push({ id: `c${String(i).padStart(4, '0')}`, at: 1000 + i, items: 5, lane: '', by: 'rule', chars: 8000, summary: `第${i}块摘要：` + '做完了若干事。'.repeat(12), original: [] })
    }
    fs.writeFileSync(path.join(dir, '.agent-compact.json'), JSON.stringify({ blocks }), 'utf8')
    const t = tools.toolByName('context_status', 'novel')
    assert.ok(t, '应有 context_status 工具')
    const r = await t.run({ projectId: proj }, {})
    assert.ok(r.ok)
    assert.equal(r.count, 360, '总数照报')
    const size = JSON.stringify(r).length
    assert.ok(size < 8000, `context_status 返回 ${size} 字，又是个撑爆预算的怪物`)
    assert.ok(Array.isArray(r.blocks) && r.blocks.length <= 12, `只该列最近若干块，现在列了 ${r.blocks?.length}`)
    assert.equal(r.blocks[r.blocks.length - 1].id, 'c0359', '列出的应是最近的块')
    assert.match(String(r.summary), /context_expand|context_search/, '要告诉模型怎么取更早的块')
  } finally { cleanup(home) }
})

test('⑯ 连着几十步只读不写时，循环里要催一句「先落一小批」', async () => {
  // 2026-12-26 19:0x 实测：车道 w5ub8s 第 51 步还在 grep 正文找称呼原句，任务要求「文档 + save_relation」却一次没写。
  const idx = await import('../core/agent/index.js')
  const reads = Array.from({ length: 30 }, () => ({ role: 'tool', tool: 'read_doc_entry', ok: true, text: '章纲' }))
  assert.equal(idx.readOnlyStreakForTest(reads), 30)
  assert.match(idx.readOnlyNudgeForTest(30), /落一小批/)
  assert.equal(idx.readOnlyNudgeForTest(10), '', '不到 24 步不该唠叨')
  assert.equal(idx.readOnlyStreakForTest([...reads, { role: 'tool', tool: 'save_relation', ok: true, text: '存了 3 条' }]), 0)
  assert.equal(idx.readOnlyStreakForTest([...reads, { role: 'tool', tool: 'write_doc_entry', ok: true, text: '写入' }]), 0)
  assert.equal(idx.readOnlyStreakForTest([...reads, { role: 'tool', tool: 'save_relation', ok: false, text: 'bad' }]), 30, '写失败不能当成写过')
  const src = fs.readFileSync('core/agent/index.js', 'utf8')
  assert.match(src, /readOnlyNudge\(readStreak\)/, '循环里没接上提醒')
})
