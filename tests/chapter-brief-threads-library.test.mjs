/**
 * 线索板与资料库自动进「本章依据」回归测试（2026-12-24 晚，用户选 1+2+3 全做）。
 *
 * 钉住：
 *   ① chapter_brief / read_blueprint 的 brief 里：线索带「怎么收（note）」，覆盖逾期/到期/休眠与蓝图点名的线，
 *      未被点名的后面章线不乱塞；蓝图点了名但线索板没建的如实提示；
 *   ② chapter_brief / read_blueprint 自动按本章实体（挂卡/设定/伏笔/章纲出现的角色与设定名）检索资料库，
 *      带出相关片段与出处，不带无关资料；空资料库/没命中不报错；
 *   ③ list_threads 不传 current 自动按当前进度算状态（不再全是「在后面」），并带 note；
 *   ④ chapter_brief 传「第二章」这种短章名不再错拿最后一章；
 *   ⑤ write_manuscript 前置门：本章有蓝图（哪怕没挂卡）没读依据也拦一次；传短章名也拦得住；读完放行。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-btl-'))
process.env.MANJU_STUDIO_HOME = home
process.env.MANJU_AGENT_AUTO_CONTINUE = '0'

const store = await import('../core/store.js')
const caps = await import('../core/dsh-lite/index.js')
const blueprint = await import('../core/blueprint.js')
const novelDoc = await import('../core/novel-doc.js')
const manuscript = await import('../core/manuscript.js')
const threads = await import('../core/threads.js')
const library = await import('../core/library.js')
const tools = await import('../core/agent/tools.js')
const agent = await import('../core/agent/index.js')
caps.init(store.dataRoot())

const run = (name, args, projectId) => {
  const t = tools.toolByName(name, 'novel', '')
  assert.ok(t, `工具 ${name} 应在小说模式的工具表里`)
  return t.run({ projectId, mode: 'novel', projectMode: 'novel', candidateMode: false }, args)
}

function makeBook() {
  const p = store.createProject({ title: '线索与资料依据', mode: 'novel' })
  const proj = store.readProject(p.id)
  proj.chapters = [
    { id: 'C1', name: '第一章 雨夜', volume: 1 },
    { id: 'C2', name: '第二章 当铺', volume: 1 },
    { id: 'C3', name: '第三章 夜查', volume: 1 },
    { id: 'C4', name: '第四章 借刀', volume: 1 },
    { id: 'C5', name: '第五章 暗账', volume: 1 },
    { id: 'C6', name: '第六章 天香楼', volume: 1 },
  ]
  proj.characters = [
    { id: 'CH01', name: '沈月', role: '主角', identity: '当铺学徒，认得玉佩', speakingStyle: '短句，爱反问' },
    { id: 'CH02', name: '陈九', role: '配角', identity: '当铺掌柜', speakingStyle: '慢，爱说半句' },
    { id: 'CH03', name: '顾长风', role: '配角', identity: '镖局出身的刀客' },
  ]
  store.writeProject(proj)
  novelDoc.addEntry(p.id, 'settings', 'place', { title: '天香楼', body: '三层酒楼，账房在三楼暗间。' })
  // C1–C3 已写正文，当前进度停在第 4 章
  for (const id of ['C1', 'C2', 'C3']) {
    manuscript.writeChapterText(p.id, id, `${id}的正文。`.repeat(60) + `【${id}结尾标志】`)
  }

  // 线索板：覆盖到期、逾期、休眠、后面、蓝图点名、未定、已收
  threads.addThread(p.id, { name: '药方下落', note: '药方藏在陈九的烟袋锅夹层里，天香楼时翻出来', planted: 1, due: 6 })
  threads.addThread(p.id, { name: '玉佩缺口', note: '缺口形状对应后库那把铜锁的锁孔', planted: 1, due: 4 })
  threads.addThread(p.id, { name: '掌柜身份', note: '陈九其实是前朝押司，欠老掌柜一条命', planted: 1, due: 1 })
  threads.addThread(p.id, { name: '北地援军', note: '北地二十章才发兵这句独有暗号，这一章绝不该出现', planted: 2, due: 20 })
  threads.addThread(p.id, { name: '神秘信物', note: '信物其实是后库暗门的铜钥匙，本章提前亮出', planted: 2, due: 30 })
  threads.addThread(p.id, { name: '未定的局', note: '还没想好哪章收的暗线', planted: 1, due: 0 })
  const closedTh = threads.addThread(p.id, { name: '已收的包', note: '早就收掉了不该再出现', planted: 1, due: 2 })
  threads.patchThread(p.id, closedTh.id, { done: true })
  threads.addThread(p.id, { name: '借刀引线', note: '借刀那章该收的独有备注，借刀必须收', planted: 1, due: 4 })

  blueprint.patchBlueprint(p.id, 'C6', {
    role: '推进',
    purpose: '进天香楼拿到账底',
    keyEvents: '- 沈月进天香楼查账\n- 账页落手',
    castRefs: 'CH01｜沈月',
    settingRefs: '天香楼',
    hook: '账页背面有陈九的私印',
    threads: '神秘信物\n祖传铜匣',
  })
  novelDoc.addEntry(p.id, 'outline', 'chapter', {
    title: '第六章 天香楼',
    body: '沈月带着账页进天香楼，顾长风在楼下接应。',
    chapter: 'C6',
  })

  // 资料库：两篇与本章相关（一篇靠挂卡「天香楼」，一篇靠章纲里的角色「顾长风」），一篇完全无关
  library.addText(p.id, {
    title: '天香楼构造考',
    source: '考据笔记',
    text: '天香楼的后厨连着一条暗梯，天香楼暗梯密道在石磨底下，暗梯尽头直通三楼账房。'.repeat(4) +
      '\n\n' + '这一段专门讲别的酒楼，二楼大厅能坐四十桌客人。'.repeat(10),
  })
  library.addText(p.id, {
    title: '顾长风兵器谱',
    source: '设定草稿',
    text: '顾长风使一杆熟铜齐眉棍，棍尾刻着「长风」二字，顾长风不肯用利刃是因为师父之死。'.repeat(5),
  })
  library.addText(p.id, {
    title: '现代咖啡烘焙笔记',
    source: '无关资料',
    text: '咖啡豆烘焙曲线与水温水粉比，浅烘保留果酸，深烘偏苦。'.repeat(40),
  })
  return p
}

test('chapter_brief：线索带 note，覆盖到期/逾期/休眠与蓝图点名线，不塞无关 later，提示未建卡伏笔', async () => {
  const p = makeBook()
  const r = await run('chapter_brief', { chapter: 'C6' }, p.id)
  assert.equal(r.ok, true)
  assert.equal(r.briefFor, 'C6')
  assert.match(r.brief, /药方藏在陈九的烟袋锅夹层里/, '本章到期线的 note 必须带进依据')
  assert.match(r.brief, /缺口形状对应后库那把铜锁的锁孔/, '逾期线的 note 必须带进依据')
  assert.match(r.brief, /陈九其实是前朝押司/, '休眠线的 note 不该被藏掉')
  assert.match(r.brief, /休眠/, '休眠线要标出休眠状态')
  assert.match(r.brief, /信物其实是后库暗门的铜钥匙/, '蓝图 threads 里点名的线即使到期在后面也要带上')
  assert.ok(!r.brief.includes('北地二十章才发兵这句独有暗号'), '蓝图没点名的后面章线索不该乱塞进本章依据')
  assert.ok(!r.brief.includes('早就收掉了不该再出现'), '已收的线不该出现在未收线列表里')
  assert.match(r.brief, /祖传铜匣/, '蓝图点了名但线索板没建的伏笔要提示出来')
  assert.match(r.brief, /还没建|还没建线索卡|线索板里还没建/, '未建卡的提示要说清楚是没建卡')
  assert.ok(Array.isArray(r.threads) && r.threads.length >= 4)
  assert.ok(r.brief.length < 9000, `完整 brief 不应失控膨胀（当前 ${r.brief.length} 字）`)
})

test('chapter_brief：自动按本章实体检索资料库，带出相关片段与出处、不带无关资料；read_blueprint 同样带全', async () => {
  const p = makeBook()
  const r = await run('chapter_brief', { chapter: 'C6' }, p.id)
  assert.ok(Array.isArray(r.library), 'chapter_brief 要返回 library 命中数组')
  const titles = r.library.map((h) => h.title)
  assert.ok(titles.includes('天香楼构造考'), `应命中天香楼资料，实际 ${JSON.stringify(titles)}`)
  assert.ok(titles.includes('顾长风兵器谱'), `章纲里出现的角色名「顾长风」也该当检索锚点，实际 ${JSON.stringify(titles)}`)
  assert.ok(!titles.includes('现代咖啡烘焙笔记'), '无关的咖啡资料不该混进本章依据')
  assert.ok(r.library.length <= 4, '自动塞进来的资料片段最多 4 段，别挤爆上下文')
  assert.ok(r.brief.includes('石磨底下'), '资料片段原文要进 brief')
  assert.match(r.brief, /read_library_doc/, '要告诉模型看全文用哪个工具')

  const rb = await run('read_blueprint', { chapter: 'C6' }, p.id)
  assert.equal(rb.ok, true)
  assert.match(rb.brief, /药方藏在陈九的烟袋锅夹层里/, 'read_blueprint 也要带线索 note（走同一份依据，避免绕过前置门）')
  assert.ok(rb.brief.includes('石磨底下'), 'read_blueprint 也要带资料库片段')
})

test('空资料库/全命中不到：如实说明、不报错', async () => {
  const p = store.createProject({ title: '空资料书', mode: 'novel' })
  const proj = store.readProject(p.id)
  proj.chapters = [{ id: 'C1', name: '第一章 空', volume: 1 }]
  store.writeProject(proj)
  blueprint.patchBlueprint(p.id, 'C1', { hook: '空钩子' })
  const r = await run('chapter_brief', { chapter: 'C1' }, p.id)
  assert.equal(r.ok, true)
  assert.deepEqual(r.library, [])
  assert.ok(typeof r.libraryNote === 'string')
})

test('list_threads：不传 current 自动按当前进度推章序，并带 note', async () => {
  const p = makeBook()
  threads.addThread(p.id, { name: '逾期旧账', note: '差一章就该收的线', planted: 1, due: 3 }) // 当前第 4 章，差 1 章 → 逾期（不是休眠）
  const r = await run('list_threads', {}, p.id)
  assert.equal(r.ok, true)
  const text = r.threads.join('\n')
  assert.equal(r.cur, 4, 'C1–C3 已写正文，默认当前章应是第 4 章')
  const rowDue = r.threads.find((x) => x.includes('借刀引线'))
  assert.ok(rowDue && rowDue.includes('本章到期'), `due=4 的线在第 4 章该显示「本章到期」，实际：${rowDue}`)
  assert.match(rowDue, /借刀必须收/, 'list_threads 每行也要带 note（怎么收）')
  const rowLater = r.threads.find((x) => x.includes('北地援军'))
  assert.ok(rowLater && rowLater.includes('在后面'), `due=20 的线在第 4 章应显示在后面，实际：${rowLater}`)
  assert.match(text, /逾期/)
})

test('chapter_brief 传短章名「第二章」：按模糊章名命中 C2，并正确带上一章（C1）结尾，不再静默退回最后一章', async () => {
  const p = makeBook()
  const r = await run('chapter_brief', { chapter: '第二章' }, p.id)
  assert.equal(r.ok, true)
  assert.equal(r.briefFor, 'C2', `传「第二章」应命中 C2，实际 ${r.briefFor}`)
  assert.match(r.prevTail, /【C1结尾标志】/, 'prevTail 应是 C1 的结尾（原代码按精确 id 找 at 导致模糊名时丢了上一章）')
})

async function jsonServer(handler) {
  const requests = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      let parsed = null
      try { parsed = JSON.parse(body) } catch { /* raw */ }
      requests.push({ url: req.url, body: parsed })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(handler(requests.length, parsed)))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    requests,
    port: server.address().port,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve) }),
  }
}
const reply = (content) => ({
  id: 't', object: 'chat.completion',
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
})

test('前置门：有蓝图（没挂角色/设定格）+ 传短章名也拦一次；读依据后放行；完全空章不拦', async () => {
  const p = makeBook()
  // 给 C2 写蓝图但不写 castRefs / settingRefs；C2 不加章纲
  blueprint.patchBlueprint(p.id, 'C2', { purpose: '让她在当铺第一次起疑', hook: '账本上写着她的名字' })
  // C1 什么蓝图都不写、也没有章纲（C1 已有正文不影响判「有没有蓝图/章纲」）
  store.patchConfig({
    writing: { wordsPerChapter: 60 },
    agent: { autoContinue: false },
  })
  const body = '她'.repeat(400)
  const script = [
    { thought: '先读技能', tool: 'read_skill', args: { name: 'novel-chapter-sop' } },
    { thought: '短章名直接写 C2', tool: 'write_manuscript', args: { chapter: '第二章', text: body } },
    { thought: '那先读依据', tool: 'chapter_brief', args: { chapter: 'C2' } },
    { thought: '照依据写', tool: 'write_manuscript', args: { chapter: 'C2', text: body } },
    { thought: '再直接写完全没蓝图无章纲的 C4', tool: 'write_manuscript', args: { chapter: 'C4', text: body } },
    { thought: '完', done: true, reply: '写好了' },
  ]
  const srv = await jsonServer((n) => reply(JSON.stringify(script[Math.min(n, script.length) - 1])))
  store.patchConfig({ llm: { active: 'btl-bg', providers: { 'btl-bg': { baseUrl: `http://127.0.0.1:${srv.port}/v1`, apiKey: 'x', model: 'm', kind: 'openai' } } } })
  await agent.agentSetMode(p.id, 'full')
  const r = await agent.agentSend(p.id, '把第二章正文写出来，再顺手写第四章', { providerId: 'btl-bg' })
  await srv.close()
  assert.equal(r.action, 'done')
  const hist = store.readProject(p.id).agent.history || []
  const gate = hist.find((m) => m.briefGate === 'C2')
  assert.ok(gate, `没挂卡但有蓝图的 C2（传短章名「第二章」）也该被前置门拦一次；history: ${JSON.stringify(hist.filter((h) => h.tool === 'write_manuscript').map((h) => ({ ok: h.ok, t: h.text?.slice(0, 40) })))}`)
  assert.match(gate.text, /chapter_brief/)
  assert.ok(!hist.some((m) => m.briefGate === 'C4'), '既没有蓝图也没有章纲、没挂卡的空章 C4 不凭空加门槛')
  const wC2 = hist.filter((m) => m.tool === 'write_manuscript' && !m.skillGate && !m.briefGate)
  assert.ok(wC2.some((m) => m.ok === true), '读过依据后 C2 应写成功')
})
