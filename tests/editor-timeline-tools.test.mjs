/**
 * Step 4 红光测试（后端）：剪辑师接入时间线命令总线（2026-12-25）
 *
 *  - 剪辑师工具表新增 timeline_* 工具：read 只读、edit 可逆直接改（不进确认）、seed（plan）要确认；
 *  - 端到端：用真 TimelineService 在临时项目上 seed → read → trim（秒参数）→ subtitle_add → split → undo → 错误/锁定拒绝；
 *  - editorMustAsk 审批档：step/auto 模式下 kind='edit' 直接放行；plan/gen 仍要问；
 *  - 提示词与口径：system 追加时间线规则、projectCtx 带时间线现状、prompts/agent.md 去掉旧 MP4 口径；
 *  - emitEditor 事件带 projectId（工作台据此过滤）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-edit-tools-'))
process.env.MANJU_STUDIO_HOME = home

const store = await import('../core/store.js')
const { editorTool, editorCatalog } = await import('../core/editor-agent/tools.js')
const editorIndex = await import('../core/editor-agent/index.js').catch(() => ({}))

test('1. 工具表：timeline_* 都在目录里，kind 分档正确（read / edit / seed=plan）', () => {
  const must = ['timeline_read', 'timeline_seed', 'timeline_clip_add', 'timeline_clip_remove', 'timeline_clip_move', 'timeline_clip_split', 'timeline_clip_trim', 'timeline_clip_speed', 'timeline_clip_volume', 'timeline_subtitle_add', 'timeline_subtitle_set', 'timeline_track_add', 'timeline_track_remove', 'timeline_track_update', 'timeline_undo', 'timeline_redo']
  for (const name of must) {
    const t = editorTool(name, 'jianying')
    assert.ok(t, `剪辑师工具表缺 ${name}`)
    assert.ok(editorTool(name, 'hyperframes'), `${name} 在 HyperFrames 路线也应可用`)
  }
  assert.equal(editorTool('timeline_read').kind, 'read')
  for (const name of ['timeline_clip_trim', 'timeline_clip_split', 'timeline_clip_remove', 'timeline_subtitle_add', 'timeline_undo']) {
    assert.equal(editorTool(name).kind, 'edit', `${name} 应是可逆直接执行的 edit 档`)
  }
  assert.equal(editorTool('timeline_seed').kind, 'plan', 'timeline_seed 覆盖时间线必须确认（plan 档）')
  const cat = editorCatalog('jianying')
  assert.ok(cat.includes('timeline_read') && cat.includes('timeline_clip_trim') && cat.includes('timeline_seed'))
  // 第三条路线：内嵌剪辑台（timeline）只给 timeline_*，不给剪映草稿 / HyperFrames 工具
  for (const name of must) assert.ok(editorTool(name, 'timeline'), `${name} 在内嵌剪辑台路线也应可用`)
  for (const banned of ['render_film', 'preview_film', 'read_draft', 'relink_draft', 'list_drafts', 'delete_draft', 'generate_hyperframes', 'render_hyperframes']) {
    assert.equal(editorTool(banned, 'timeline'), null, `${banned} 在内嵌剪辑台路线应禁用`)
  }
  assert.ok(editorTool('timeline_clip_style', 'timeline'), '时间线样式工具在 timeline 路线可用')
  assert.ok(editorCatalog('timeline').includes('timeline_transition'), 'timeline 目录要有转场工具')
  assert.ok(!editorCatalog('timeline').includes('render_film'), 'timeline 目录不能出现 render_film')
})

test('2. 审批档：editorMustAsk —— step/auto 下 edit 直接改（可撤销），plan/gen 仍要问', () => {
  assert.equal(typeof editorIndex.editorMustAsk, 'function', 'index.js 要导出 editorMustAsk 供测试与主循环共用')
  const ask = editorIndex.editorMustAsk
  assert.equal(ask('step', { kind: 'read' }), false)
  assert.equal(ask('step', { kind: 'edit' }), false, '可逆编辑（切/移/改时长/字幕）默认直接改，不打断')
  assert.equal(ask('step', { kind: 'plan' }), true)
  assert.equal(ask('step', { kind: 'gen' }), true)
  assert.equal(ask('auto', { kind: 'edit' }), false)
  assert.equal(ask('auto', { kind: 'plan' }), true)
  assert.equal(ask('auto', { kind: 'gen' }), true)
  assert.equal(ask('full', { kind: 'gen' }), false)
  const src = read('core/editor-agent/index.js')
  assert.match(src, /const mustAsk = editorMustAsk\(mode,\s*tool\)/, '主循环的 mustAsk 必须走同一个纯函数')
})

test('3. 端到端：真 TimelineService —— seed → read → 秒参数 trim → 加字幕 → 分割 → 撤销 → 错误与锁定被拒', async () => {
  const project = {
    id: 'p-tools', title: '工具验收剧', aspectRatio: '9:16',
    chapters: [{ id: 'C01', name: '第1集' }],
    shots: [
      { id: 'EP01-S01', chapterId: 'C01', duration: 3, video: { versions: [{ n: 1, file: 'v/s1.mp4' }], current: 1 }, subtitle: '第一句' },
      { id: 'EP01-S02', chapterId: 'C01', duration: 2, video: { versions: [{ n: 1, file: 'v/s2.mp4' }], current: 1 }, audio: { versions: [{ n: 1, file: 'a/s2.wav' }], current: 1 }, subtitle: '第二句，两半。' },
    ],
  }
  store.writeProject(project)
  const ctx = { projectId: 'p-tools' }
  const run = (name, args = {}) => editorTool(name, 'jianying').run(ctx, { chapter: 'C01', ...args })
  const file = path.join(store.projectPath('p-tools'), 'edit', 'C01.timeline.json')
  const disk = () => JSON.parse(fs.readFileSync(file, 'utf8'))
  const v1Clips = () => disk().tracks.find((t) => t.id === 'V1').clips

  let r = await run('timeline_read')
  assert.equal(r.ok, true)
  assert.match(r.summary, /还没有|还没铺轨|没有时间线/, '空态要明说还没铺轨')

  r = await run('timeline_seed')
  assert.equal(r.ok, true)
  assert.ok(fs.existsSync(file), 'timeline_seed 要真落盘')
  assert.equal(v1Clips().length, 2)

  r = await run('timeline_read')
  assert.equal(r.ok, true)
  assert.ok(r.summary.includes('v_EP01-S01') || r.summary.includes('EP01-S01'), 'read 要给出可用的 clipId/镜号')
  assert.ok(r.summary.includes('V1'))

  // 模型传秒（start: 1 秒 = 从 1s 起裁 → 左裁 1 秒，剩 2 秒）
  r = await run('timeline_clip_trim', { clipId: 'v_EP01-S01', start: 1 })
  assert.equal(r.ok, true, r.summary)
  const trimmed = v1Clips().find((c) => c.id === 'v_EP01-S01')
  assert.equal(trimmed.targetStartUs, 1_000_000, '工具层的秒参数要转成整数微秒')
  assert.equal(trimmed.targetDurationUs, 2_000_000)

  r = await run('timeline_subtitle_add', { start: 1, duration: 2, text: '你终于来了' })
  assert.equal(r.ok, true, r.summary)
  r = await run('timeline_read')
  assert.ok(r.summary.includes('你终于来了'), '加的字幕要出现在时间线摘要里')

  // 分割第二段（EP01-S02 在 3–5s，切在 4s）
  r = await run('timeline_clip_split', { clipId: 'v_EP01-S02', at: 4 })
  assert.equal(r.ok, true, r.summary)
  assert.equal(v1Clips().length, 3, '分割后 V1 变 3 段')

  r = await run('timeline_undo')
  assert.equal(r.ok, true, r.summary)
  assert.equal(v1Clips().length, 2, 'timeline_undo 撤销掉刚才的分割')

  // 错误路径：不存在的片段 → ok:false 且是给人话
  r = await run('timeline_clip_trim', { clipId: 'no-such-clip', start: 1 })
  assert.equal(r.ok, false)
  assert.match(r.summary, /找不到片段/)

  // 锁定轨：锁定 V1 后编辑被拒；解锁后恢复
  r = await run('timeline_track_update', { trackId: 'V1', locked: true })
  assert.equal(r.ok, true)
  r = await run('timeline_clip_remove', { clipId: 'v_EP01-S01' })
  assert.equal(r.ok, false)
  assert.match(r.summary, /锁定/)
  r = await run('timeline_track_update', { trackId: 'V1', locked: false })
  assert.equal(r.ok, true)
  r = await run('timeline_clip_remove', { clipId: 'v_EP01-S01' })
  assert.equal(r.ok, true)
  assert.equal(v1Clips().length, 1)

  // Agent 写的 doc 里 actor 记 agent（撤销栈/广播可区分）
  const svc = (await import('../core/timeline/service.js')).getSharedTimelineService({
    readProject: (id) => store.readProject(id), projectDir: (id) => store.projectPath(id),
  })
  const st = await svc.load('p-tools', 'C01')
  assert.equal(st.canUndo, true)
})

test('4. 提示词与口径：askModel 注入时间线规则、projectCtx 带时间线现状、agent.md 改掉旧 MP4 口径、emitEditor 带 projectId', () => {
  const idx = read('core/editor-agent/index.js')
  assert.match(idx, /timeline_read/, 'system 里要告诉剪辑师先 timeline_read 再改')
  assert.match(idx, /剪辑工作台/, '提示词要点名「剪辑工作台」')
  assert.match(idx, /时间线（剪辑工作台）|时间线状态|时间线：/, 'projectCtx 要带时间线现状')
  const mainSrc = read('main.js')
  assert.match(mainSrc, /const emitEditor = \(id, o\) => \{/, 'emitEditor 还在 main.js 里')
  const emitAt = mainSrc.indexOf('const emitEditor = (id, o) => {')
  assert.ok(emitAt > 0)
  const emitBlock = mainSrc.slice(emitAt, emitAt + 500)
  assert.match(emitBlock, /projectId:\s*o\.projectId\s*\|\|\s*id/, '剪辑师事件要带 projectId，工作台才能按项目过滤')

  const agentMd = read('prompts/agent.md')
  assert.ok(!agentMd.includes('不导草稿，直接给我压一个 MP4'), '旧的「直接压 MP4 找剪辑师」口径要改掉')
  assert.match(agentMd, /timeline_/, 'agent.md 要提到剪辑师有 timeline_* 工具（改剪辑工作台）')
  assert.match(agentMd, /HyperFrames|导剪映草稿/, '新口径要说清 MP4 只有 HyperFrames 路线才直接渲染')
})
