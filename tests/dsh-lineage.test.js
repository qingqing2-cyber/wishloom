/**
 * P2 / P4 的验收：血缘、摘要里的决策与未完成、子任务 fork、目标的乐观锁与卡点门槛。
 *
 * 这几条的共同点：错了不会报错，只会「事后查不清」「长任务越跑越偏」。
 * 所以每条都要有断言，不能靠肉眼。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const lineage = await import('../core/agent/lineage.js')

function freshHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshlin-'))
  process.env.MANJU_STUDIO_HOME = dir
  return dir
}

// ── 血缘（纯函数） ────────────────────────────────────────────────────

test('P2-1 stamp：三个字段各自独立，重复 stamp 不会把已有值抹掉', () => {
  const a = lineage.stamp({ id: 'a' }, { parentId: 'p' })
  assert.equal(a.lineage.parentId, 'p')
  const b = lineage.stamp(a, { forkOf: 'f' })
  assert.equal(b.lineage.parentId, 'p', '已有 parentId 不该被空值覆盖')
  assert.equal(b.lineage.forkOf, 'f')
})

test('P2-2 chain：一路往上走到根，遇到环也不死循环', () => {
  const recs = [
    { id: 'c', lineage: { forkOf: 'b' } },
    { id: 'b', lineage: { forkOf: 'a' } },
    { id: 'a', lineage: { parentId: 'p' } },
    { id: 'p', lineage: {} },
    { id: 'x', lineage: { forkOf: 'y' } },
    { id: 'y', lineage: { forkOf: 'x' } },
  ]
  assert.deepEqual(lineage.chain(recs, 'c').map((r) => r.id), ['c', 'b', 'a', 'p'])
  const loop = lineage.chain(recs, 'x')
  assert.ok(loop.length <= 2, '环里必须停住')
  assert.equal(lineage.describe(recs, 'c'), 'c ← b ← a ← p')
})

test('P2-3 children：forkOf 和 parentId 都算子代', () => {
  const recs = [
    { id: 'p' },
    { id: 'a', lineage: { forkOf: 'p' } },
    { id: 'b', lineage: { parentId: 'p' } },
    { id: 'c', lineage: { forkOf: 'a' } },
  ]
  assert.deepEqual(lineage.children(recs, 'p').map((x) => x.id).sort(), ['a', 'b'])
})

// ── 摘要：决策与未完成不能被压掉 ──────────────────────────────────────

test('P2-4 decisionsOf / unfinishedOf：只挑决策与失败，去重', async () => {
  const compact = await import('../core/compact.js')
  const items = [
    { role: 'assistant', text: '决定用 C3 做第 3 章', tool: 'write_chapter' },
    { role: 'tool', text: '写好了', tool: 'write_chapter', ok: true },
    { role: 'assistant', text: '决定用 C3 做第 3 章', tool: 'write_chapter' },
    { role: 'tool', text: '找不到第 9 章', tool: 'read_chapter', ok: false },
    { role: 'assistant', text: '随手说一句', tool: '' },
  ]
  const d = compact.decisionsOf(items)
  assert.equal(d.length, 1, '重复的决定只留一条')
  assert.match(d[0], /C3/)
  const u = compact.unfinishedOf(items)
  assert.equal(u.length, 1)
  assert.match(u[0], /找不到第 9 章/)
})

test('P2-5 规则摘要里带【已经定下的】和【还没成的】', async () => {
  const compact = await import('../core/compact.js')
  const root = freshHome()
  const history = []
  for (let i = 0; i < 12; i++) {
    history.push({ role: 'assistant', text: `第 ${i} 步：决定用方案 A`, tool: 'write_chapter' })
    // 失败要放在**前半段**：压缩只压较早的那一批，最近的留着原文。
    history.push({ role: 'tool', text: i === 2 ? '失败：文件被占用' : '好了', tool: 'write_chapter', ok: i !== 2 })
  }
  // 不传 chat → 走确定性摘要（永远可用那条路）
  const r = await compact.maybeCompact('p1', history, { budget: 10, growth: 0 })
  assert.ok(r.block, '这么小的预算必须触发压缩')
  assert.match(r.block.summary, /【已经定下的】/)
  assert.match(r.block.summary, /【还没成的】/)
  assert.match(r.block.summary, /文件被占用/)
  fs.rmSync(root, { recursive: true, force: true })
})

// ── 摘要不能喂给下一轮（m39954：重启后像失忆） ────────────────────────

test('P2-6 压缩只用真实对话：老摘要丢掉、摘要里不出现「已压缩成摘要」', async () => {
  const compact = await import('../core/compact.js')
  const root = freshHome()
  const history = []
  for (let i = 0; i < 30; i += 1) {
    history.push({ role: 'assistant', text: `第 ${i} 步：决定写第 ${i} 章`, tool: 'write_chapter' })
    history.push({ role: 'tool', text: `第 ${i} 章写好了（1200 字）`, tool: 'write_chapter', ok: true })
  }
  // 塞三条上一轮的摘要（旧实现会把它们当素材再压一遍）
  history.splice(40, 0, { role: 'compact', blockId: 'old1', text: '（前面 100 条历史已压缩成摘要）\n- 做完了：系统 —— （前面 98 条历史已压缩成摘要…）' })
  history.splice(20, 0, { role: 'compact', blockId: 'old2', text: '（前面 80 条历史已压缩成摘要）\n- 做完了：系统' })

  const r = await compact.maybeCompact('p2', history, { budget: 10, growth: 0 })
  assert.ok(r.block, '预算这么小必须压')
  const heads = r.history.filter((m) => m.role === 'compact')
  assert.equal(heads.length, 1, '历史里只能留一条摘要，老摘要要丢掉')
  assert.doesNotMatch(r.block.summary, /已压缩成摘要/, '摘要不能是摘要的摘要')
  assert.match(r.block.summary, /第 \d+ 章写好了|决定写第/, '摘要要来自真实对话')
  fs.rmSync(root, { recursive: true, force: true })
})

// ── 折叠区间（m40046：对齐 DSH 的 m00150–m00220） ──────────────────────

test('P2-7 压缩写 foldFrom/foldTo：摘要头能说出折了哪一段', async () => {
  const compact = await import('../core/compact.js')
  const root = freshHome()
  const history = []
  for (let i = 0; i < 30; i += 1) {
    history.push({ role: 'assistant', text: `第 ${i} 步`, tool: 'write_chapter', ref: `m${String(i + 1).padStart(5, '0')}` })
    history.push({ role: 'tool', text: `第 ${i} 章写好了`, tool: 'write_chapter', ok: true, ref: `m${String(i + 1).padStart(5, '0')}b` })
  }
  const r = await compact.maybeCompact('p3', history, { budget: 10, growth: 0 })
  assert.ok(r.block, '必须触发压缩')
  assert.match(r.block.foldFrom, /^m\d{5}/, 'foldFrom 要是 ref 形状')
  assert.match(r.block.foldTo, /^m\d{5}/, 'foldTo 要是 ref 形状')
  const head = r.history.find((m) => m.role === 'compact')
  assert.equal(head.foldFrom, r.block.foldFrom)
  assert.equal(head.foldTo, r.block.foldTo)
  assert.match(head.folded, /\d+ 条/)
  const folded = r.history.filter((m) => m.wireSkip)
  assert.ok(folded.length > 0, '被折的原文还留在 history 里（界面要能展开）')
  fs.rmSync(root, { recursive: true, force: true })
})

// ── 子任务 fork ───────────────────────────────────────────────────────

test('P4-1 fork：新任务带父任务的过程，并记下 forkOf', async () => {
  const root = freshHome()
  try {
    const capIndex = await import('../core/dsh-lite/index.js')
    capIndex.init(root)
    const { CAP_TOOLS } = await import('../core/dsh-lite/tools.js')
    const { getBundle } = await import('../core/dsh-lite/registry.js')
    // 接一个假执行器：只证明「接上了」，不真跑模型
    getBundle('subagent').api.attachRunner(async () => ({ ok: true, summary: '假结论' }))

    const dir = path.join(root, 'subagents')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'parent.json'),
      JSON.stringify({
        id: 'parent',
        task: '把第 3 章拆成分镜',
        depth: 1,
        steps: 20,
        state: 'done',
        parentProject: 'proj1',
        summary: '拆完了 8 个镜头',
        history: [
          { role: 'assistant', text: '先读第 3 章', tool: 'read_chapter' },
          { role: 'tool', text: '读到了，共 2400 字', tool: 'read_chapter', ok: true },
        ],
        lineage: { parentId: 'proj1', forkOf: '', replaces: '' },
      }),
      'utf8',
    )

    const fork = CAP_TOOLS.find((t) => t.name === 'dsh_subagent_fork')
    assert.ok(fork, 'fork 工具必须存在')
    const r = await fork.run({ projectId: 'proj1' }, { id: 'parent', task: '改成按场景拆' })
    assert.equal(r.ok, true, r.summary)
    assert.equal(r.forkOf, 'parent')

    const files = fs.readdirSync(dir).filter((f) => f !== 'parent.json')
    assert.equal(files.length, 1, '应当多出一条记录')
    const child = JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8'))
    assert.equal(child.lineage.forkOf, 'parent')
    assert.match(child.task, /从 parent 带过来的过程/)
    assert.match(child.task, /读到了，共 2400 字/, '父任务的过程要真的带过来')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('P4-2 fork：父任务不存在时直接拒，不造半条记录', async () => {
  const root = freshHome()
  try {
    const capIndex = await import('../core/dsh-lite/index.js')
    capIndex.init(root)
    const { CAP_TOOLS } = await import('../core/dsh-lite/tools.js')
    const fork = CAP_TOOLS.find((t) => t.name === 'dsh_subagent_fork')
    const r = await fork.run({ projectId: 'proj1' }, { id: 'nope', task: 'x' })
    assert.equal(r.ok, false)
    assert.match(r.summary, /没有子任务/)
    assert.equal(fs.existsSync(path.join(root, 'subagents')), false, '不该留下目录或文件')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('P4-4 子任务 autoApprove：默认跟随「子任务默认自动放行」设置（默认开）；显式 false 才停；fork 沿用父任务', async () => {
  const root = freshHome()
  try {
    const capIndex = await import('../core/dsh-lite/index.js')
    capIndex.init(root)
    const { CAP_TOOLS } = await import('../core/dsh-lite/tools.js')
    const { getBundle } = await import('../core/dsh-lite/registry.js')
    // 假执行器：只证明「接上了」，不真跑模型。
    getBundle('subagent').api.attachRunner(async () => ({ ok: true, summary: '假结论' }))

    const spawn = CAP_TOOLS.find((t) => t.name === 'dsh_subagent_spawn')
    assert.ok(spawn, 'spawn 工具必须存在')

    const dir = path.join(root, 'subagents')
    const readAll = () =>
      fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))

    // ① 不写 autoApprove：2026-12-19 起跟随设置 agent.subagentAutoApprove（默认开）→ 默认 true
    await spawn.run({ projectId: 'proj1' }, { task: '随便查点东西' })
    const a = readAll()
    assert.equal(a.length, 1)
    assert.equal(a[0].autoApprove, true, '默认设置下子任务应默认自动放行（用户 2026-12-19 要求）')

    // ② 显式 false 才落库为 false（停下交回主对话）
    await spawn.run({ projectId: 'proj1' }, { task: '别自动放行的那条', autoApprove: false })
    const f = readAll().find((t) => t.task === '别自动放行的那条')
    assert.equal(f.autoApprove, false)

    // ③ fork 不传就沿用父任务（父任务 true → 子任务 true）
    const fork = CAP_TOOLS.find((t) => t.name === 'dsh_subagent_fork')
    await fork.run({ projectId: 'proj1' }, { id: a[0].id, task: '换个写法再来一遍' })
    const c = readAll().find((t) => t.task.includes('换个写法再来一遍'))
    assert.equal(c.autoApprove, true, '不传时要沿用父任务')

    // ④ 设置里关掉「子任务默认自动放行」→ 默认回到 false（老规矩：停下交回主对话）
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ agent: { subagentAutoApprove: false } }), 'utf8')
    await spawn.run({ projectId: 'proj1' }, { task: '关了设置之后派的那条' })
    const d = readAll().find((t) => t.task === '关了设置之后派的那条')
    assert.equal(d.autoApprove, false, '设置关掉后默认应为 false')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// ── 目标：乐观锁 + 连续 3 次才算卡住 ──────────────────────────────────

test('P4-3 目标：同一个卡点连续 3 次才判 blocked，中间换说法就重新计数', async () => {
  const root = freshHome()
  try {
    const capIndex = await import('../core/dsh-lite/index.js')
    capIndex.init(root)
    const { CAP_TOOLS } = await import('../core/dsh-lite/tools.js')
    const create = CAP_TOOLS.find((t) => t.name === 'dsh_goal_create')
    const update = CAP_TOOLS.find((t) => t.name === 'dsh_goal_update')

    await create.run({}, { objective: '把前 20 章拆完' })
    const r1 = await update.run({}, { action: 'blocked', note: '接口 401' })
    assert.equal(r1.state, 'active', '第 1 次不该判死')
    assert.equal(r1.blockedHits, 1)
    const r2 = await update.run({}, { action: 'blocked', note: '接口 401' })
    assert.equal(r2.state, 'active')
    assert.equal(r2.blockedHits, 2)
    const r3 = await update.run({}, { action: 'blocked', note: '接口 401' })
    assert.equal(r3.state, 'blocked', '第 3 次才判死')
    assert.equal(r3.blockedHits, 3)

    // 换一个说法 → 重新计数
    await update.run({}, { action: 'edit', note: '把前 20 章拆完（改）' })
    const r4 = await update.run({}, { action: 'blocked', note: '磁盘满了' })
    assert.equal(r4.blockedHits, 1)
    assert.equal(r4.state, 'active')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('P4-5 换人重跑：同一个任务两次取到同一本工作区，且它不会被删', async () => {
  const root = freshHome()
  try {
    const { ensureRalphProject } = await import('../core/agent/isolate.js')
    const { listProjects, readProject } = await import('../core/store.js')
    const a = ensureRalphProject('ralph-test1')
    const b = ensureRalphProject('ralph-test1')
    assert.equal(a, b, '同一个任务必须复用同一本')
    assert.ok(listProjects().some((p) => p.id === a), '工作区要留在书库里')
    assert.equal(readProject(a).title, '换人重跑 ralph-test1')

    const c = ensureRalphProject('ralph-test2')
    assert.notEqual(c, a, '不同任务不该共用一本')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('P3-12 自查有牙齿：查出问题就带【不算完】前缀，关掉质量门就不带', async () => {
  const root = freshHome()
  try {
    const capIndex = await import('../core/dsh-lite/index.js')
    capIndex.init(root)
    const { getBundle } = await import('../core/dsh-lite/registry.js')
    const { patchBundle } = await import('../core/dsh-lite/state.js')
    const rev = getBundle('auto-review')

    const history = [
      { role: 'tool', tool: 'write_chapter', ok: false, text: '已生成第 3 章' },
    ]
    const on = rev.hooks.postRound({ steps: 8, history })
    assert.ok(on.startsWith('【不算完】'), `质量门开着时必须带前缀，实际：${on.slice(0, 20)}`)
    assert.match(on, /【自查】/)

    patchBundle(root, 'auto-review', { config: { gate: false } })
    const off = rev.hooks.postRound({ steps: 8, history })
    assert.ok(!off.startsWith('【不算完】'), '关掉质量门就只提醒不拦')
    assert.match(off, /【自查】/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('P4-4 目标：拿旧 revision 改会被拒，且不落盘', async () => {
  const root = freshHome()
  try {
    const capIndex = await import('../core/dsh-lite/index.js')
    capIndex.init(root)
    const { CAP_TOOLS } = await import('../core/dsh-lite/tools.js')
    const create = CAP_TOOLS.find((t) => t.name === 'dsh_goal_create')
    const update = CAP_TOOLS.find((t) => t.name === 'dsh_goal_update')

    const made = await create.run({}, { objective: '拆完 20 章' })
    const rev = made.revision
    assert.ok(rev > 0, '创建后 revision 应当是正数')

    const okRes = await update.run({}, { action: 'round', revision: rev })
    assert.equal(okRes.ok, true)
    const after = okRes.revision
    assert.equal(after, rev + 1)

    const stale = await update.run({}, { action: 'round', revision: rev })
    assert.equal(stale.ok, false, '旧 revision 必须被拒')
    assert.match(stale.summary, /已经被改过/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
