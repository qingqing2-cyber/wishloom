/**
 * 2026-12-19 审计修复的回归测试（只测纯逻辑，不启动 Electron、不联网、不花余额）。
 * 对应报告：许愿台开发版-全面审计报告-2026-12-19.md
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-audit-fixes-'))
process.env.MANJU_STUDIO_HOME = home

after(() => { try { fs.rmSync(home, { recursive: true, force: true }) } catch { /* 忽略 */ } })

// ---------------------------------------------------------------- 1. isLocalHost
test('main.js isLocalHost：只认 loopback 与私网段，公网/域名/链路本地一律 false', () => {
  const src = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8')
  const m = src.match(/function isLocalHost\(host\) \{[\s\S]*?\n\}/)
  assert.ok(m, 'main.js 里找不到 isLocalHost')
  const fn = new Function(`return (${m[0]})`)()
  for (const h of ['127.0.0.1', '127.1.2.3', 'localhost', '::1', '[::1]', '10.0.0.5', '192.168.1.20', '172.16.0.1', '172.31.255.1', '']) {
    assert.equal(fn(h), true, `${h} 应被认成本机/私网`)
  }
  for (const h of ['8.8.8.8', 'evil.example.com', '0.0.0.0', '169.254.169.254', '172.15.0.1', '172.32.0.1', '11.0.0.1', '192.169.0.1', '[::ffff:8.8.8.8]', '127.0.0.1.evil.com', '999.1.1.1']) {
    assert.equal(fn(h), false, `${h} 不该被认成本机`)
  }
})

// ---------------------------------------------------------------- 2. 多 Key 轮换读状态
test('multi-key：withKeyRotation 真的按 orderKeys 排序（冷却的排最后、上次成功的排最前）', async () => {
  const mk = await import('../core/multi-key.js')
  const pid = 'audit-mk'
  mk.markKeyExhausted(pid, 'k1', 'quota', 10)
  const order = mk.orderKeys(pid, ['k1', 'k2', 'k3'])
  assert.deepEqual(order, ['k2', 'k3', 'k1'], '冷却中的 k1 应排到最后')

  const tried = []
  const r = await mk.withKeyRotation(['k1', 'k2'], async (k) => { tried.push(k); return `ok:${k}` }, { providerId: pid })
  assert.equal(r, 'ok:k2')
  assert.deepEqual(tried, ['k2'], '应先用没冷却的 k2，而不是从 k1 重撞')

  // 成功后 k2 标为上次成功 → 下一轮即使传 ['k1','k3','k2'] 也先试 k2
  mk.markKeyExhausted(pid, 'k3', 'quota', 10)
  assert.deepEqual(mk.orderKeys(pid, ['k1', 'k3', 'k2']), ['k2', 'k1', 'k3'])
})

// ---------------------------------------------------------------- 3. 任务中心不再卡在未接线阶段
test('task-center：只走界面能做的动作也能把 run 走到 done（audios 自动跳过、script 隐含 ingest、deliver 隐含 edit）', async () => {
  const tc = await import('../core/flow/task-center.js')
  const pid = 'audit-tc-1'
  // 模拟「第一次点生成的是出图」：自动开一条从 images 起的 run
  tc.autoAdvance(pid, 'images')
  let run = tc.listRuns(pid)[0]
  assert.equal(run.meta.autoPlan, true)
  assert.ok(run.pending.includes('audios'), '计划里仍有 audios（先不偷偷删）')
  // 把界面能做的都走一遍：images → videos → voice → edit（剪映导出）→ deliver（导出这一章）
  for (const s of ['videos', 'voice', 'edit', 'deliver']) tc.autoAdvance(pid, s)
  run = tc.listRuns(pid)[0]
  assert.equal(run.status, 'done', '界面动作全做完后 run 应该 done，不该被 audios 卡住')
  assert.ok(run.skipped.some((s) => s.stageId === 'audios'), 'audios 应被记进 skipped')
  const sum = tc.taskCenterSummary(pid).runs[0]
  assert.equal(sum.progress.pct, 100)

  // 从 script 起的 run 不含 ingest（在计划之前）；用完整计划的 run 验证隐含完成
  const pid2 = 'audit-tc-2'
  const full = tc.beginRun(pid2, { runId: 'full-run' })
  assert.equal(full.meta.autoPlan, true)
  tc.completeStage(pid2, 'full-run', 'script')
  tc.completeStage(pid2, 'full-run', 'deliver')
  const r2 = tc.getRun(pid2, 'full-run')
  const doneIds = r2.completed.map((c) => c.stageId)
  assert.ok(doneIds.includes('ingest'), 'script 完成应隐含 ingest 完成')
  assert.ok(doneIds.includes('edit'), 'deliver 完成应隐含 edit 完成')
  assert.ok(!['outline', 'audios'].includes(r2.currentStage), '剩 outline/audios 时不该把人指到没有按钮的格子上')
})

// ---------------------------------------------------------------- 4. MCP 本机 HTTP 入口校验 Host / Origin
test('mcp local-server：伪造 Host 或带 Origin 的请求一律 403，本机合法 Host 才 200', async () => {
  const { startMcpHttp } = await import('../core/mcp/local-server.js')
  const port = 19600 + Math.floor(Math.random() * 300)
  const srv = await startMcpHttp({
    port,
    buildServer: async () => ({ onLine: async () => ({ jsonrpc: '2.0', id: 1, result: { tools: [] } }), close() {} }),
    log: () => {},
  })
  try {
    const base = `http://127.0.0.1:${srv.port}`
    // fetch 会丢掉自定义 Host，这里用 node:http 发原始请求模拟 DNS rebinding 带来的 Host
    const { request } = await import('node:http')
    const rawStatus = (headers) => new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: srv.port, path: '/mcp', method: 'GET', headers }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)) })
      req.on('error', reject)
      req.end()
    })
    assert.equal(await rawStatus({ Host: `evil.example:${srv.port}` }), 403, '伪造 Host（DNS rebinding）应 403')
    assert.equal(await rawStatus({ Host: '127.0.0.1:1' }), 403, '端口对不上的 Host 应 403')
    assert.equal(await rawStatus({ Host: `127.0.0.1:${srv.port}` }), 200, '本机合法 Host 应 200')
    const badOrigin = await fetch(`${base}/mcp`, { method: 'POST', headers: { Origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' })
    assert.equal(badOrigin.status, 403, '带 Origin 的浏览器请求应 403')
    const okPost = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' })
    assert.equal(okPost.status, 200)
  } finally {
    await srv.stop()
  }
})

// ---------------------------------------------------------------- 5. MCP 只读工具不许读项目外文件
test('agent tools-fs：ctx.mcp 下 read_file 只认项目内相对路径，绝对路径/越界一律拒', async () => {
  const store = await import('../core/store.js')
  const { TOOLS } = await import('../core/agent/tools.js')
  const readFile = TOOLS.find((t) => t.name === 'read_file')
  assert.ok(readFile, '找不到 read_file 工具')
  const p = store.createProject({ title: '审计测试项目', mode: 'drama' })
  const root = store.projectPath(p.id)
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(path.join(root, 'note.txt'), 'inside-project', 'utf8')
  const outside = path.join(home, 'outside-secret.txt')
  fs.writeFileSync(outside, 'top-secret', 'utf8')

  const viaRel = await readFile.run({ projectId: p.id, mcp: true }, { path: 'note.txt' })
  assert.equal(viaRel.ok, true, '项目内相对路径应可读')
  assert.match(viaRel.summary + JSON.stringify(viaRel), /inside-project/)

  const viaAbs = await readFile.run({ projectId: p.id, mcp: true }, { path: outside })
  assert.equal(viaAbs.ok, false, 'MCP 口子不许用绝对路径读项目外文件')
  const viaTrav = await readFile.run({ projectId: p.id, mcp: true }, { path: '../outside-secret.txt' })
  assert.equal(viaTrav.ok, false, 'MCP 口子不许 ../ 越界')
  assert.ok(!JSON.stringify(viaAbs).includes('top-secret'))
  assert.ok(!JSON.stringify(viaTrav).includes('top-secret'))

  // 普通 Agent 上下文（非 mcp）行为不变：绝对路径照旧可读
  const normal = await readFile.run({ projectId: p.id }, { path: outside })
  assert.equal(normal.ok, true, '非 MCP 上下文不受影响')
})

// ---------------------------------------------------------------- 6. 借来的 Key 不落盘
test('store：saveConfig 不把 Our Free Model 借来的 apiKey 写进 config.json', async () => {
  const store = await import('../core/store.js')
  const borrowedFile = path.join(os.homedir(), '.dsh', 'our-free-model', 'settings.json')
  if (!fs.existsSync(borrowedFile)) return // 本机没装 Our Free Model 就跳过（环境相关）
  let borrowed = ''
  try { borrowed = String(JSON.parse(fs.readFileSync(borrowedFile, 'utf8'))?.aggregate?.providers?.opencode_go?.apiKey || '') } catch { /* 坏文件跳过 */ }
  if (!borrowed) return

  store.saveConfig({ llm: { providers: { 'opencode-go': { apiKey: borrowed, keyFrom: 'Our Free Model' } } } })
  const disk = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'))
  const p = disk?.llm?.providers?.['opencode-go'] || {}
  assert.equal(p.apiKey, undefined, '借来的 Key 不该落盘')
  assert.equal(p.keyFrom, undefined)
  // 但内存里读配置仍能拿到借来的 Key（运行时照常可用）
  const mem = store.loadConfig()
  assert.equal(mem?.llm?.providers?.['opencode-go']?.apiKey, borrowed)

  // 用户自己换过的 Key：保留 Key，只摘来源标记
  store.saveConfig({ llm: { providers: { 'opencode-go': { apiKey: 'sk-user-own-key-123456', keyFrom: 'Our Free Model' } } } })
  const disk2 = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'))
  const p2 = disk2?.llm?.providers?.['opencode-go'] || {}
  assert.equal(p2.apiKey, 'sk-user-own-key-123456')
  assert.equal(p2.keyFrom, undefined)
})
