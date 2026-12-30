/**
 * 整体集成验收（2026-12-25）：用户（经 IPC handler）与剪辑师（经 timeline_* 工具）
 * 在同一份时间线单例上交替操作 —— 真 store + 真 TimelineService + 真 installTimelineHandlers + 真 tools-timeline。
 *
 * 这钉住的是本次方案的核心承诺：
 *   「UI 和 Agent 共用同一命令总线 / 同一份 edit/<章节>.timeline.json」——谁改的都进同一撤销栈、同一广播流。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-edit-int-'))
process.env.MANJU_STUDIO_HOME = home

const store = await import('../core/store.js')
const { installTimelineHandlers } = await import('../core/main-timeline.js')
const { editorTool } = await import('../core/editor-agent/tools.js')

test('用户拖时间线与剪辑师改时间线交替：同一撤销栈、广播 actor 正确、磁盘一致', async () => {
  const project = {
    id: 'p-int', title: '集成验收剧', aspectRatio: '9:16',
    chapters: [{ id: 'C01', name: '第1集' }],
    shots: [
      { id: 'EP01-S01', chapterId: 'C01', duration: 3, video: { versions: [{ n: 1, file: 'v/s1.mp4' }], current: 1 }, subtitle: '第一句台词' },
      { id: 'EP01-S02', chapterId: 'C01', duration: 2, video: { versions: [{ n: 1, file: 'v/s2.mp4' }], current: 1 }, audio: { versions: [{ n: 1, file: 'a/s2.wav' }], current: 1 }, subtitle: '第二句台词' },
    ],
  }
  store.writeProject(project)

  // 用户侧：走 IPC handler（不传 service → 默认单例；tools-timeline 的 svc() 拿到的是同一个单例）
  const handlers = new Map()
  const pushed = []
  installTimelineHandlers({ handle: (ch, fn) => handlers.set(ch, fn), onBroadcast: (p) => pushed.push(p) })
  const user = (req) => handlers.get('timeline:dispatch')('p-int', 'C01', req)
  const file = path.join(store.projectPath('p-int'), 'edit', 'C01.timeline.json')
  const disk = () => JSON.parse(fs.readFileSync(file, 'utf8'))
  const v1 = () => disk().tracks.find((t) => t.id === 'V1').clips

  // ① 剪辑师按分镜一键铺轨（timeline_seed，工具层 plan 档；在真循环里这一步会先问用户）
  const ctx = { projectId: 'p-int' }
  let r = await editorTool('timeline_seed').run(ctx, { chapter: 'C01' })
  assert.equal(r.ok, true, r.summary)
  assert.equal(v1().length, 2)
  assert.equal(pushed.at(-1).actor, 'agent')

  // ② 用户（界面）拖动第二段：从 3s 挪到 3.5s
  let u = await user({ command: 'clip.move', args: { clipId: 'v_EP01-S02', startUs: 3_500_000 }, actor: 'user' })
  assert.equal(u.ok, true)
  assert.equal(v1().find((c) => c.id === 'v_EP01-S02').targetStartUs, 3_500_000)
  assert.equal(pushed.at(-1).actor, 'user')

  // ③ 剪辑师读时间线 → 修剪第一段 1 秒（秒参数），与用户操作走同一个单例
  let read = await editorTool('timeline_read').run(ctx, { chapter: 'C01' })
  assert.equal(read.ok, true)
  assert.ok(read.summary.includes('v_EP01-S01') && read.summary.includes('3.50s'), 'read 要看到用户刚挪到 3.50s 的位置')
  r = await editorTool('timeline_clip_trim').run(ctx, { chapter: 'C01', clipId: 'v_EP01-S01', start: 1 })
  assert.equal(r.ok, true, r.summary)
  assert.equal(v1().find((c) => c.id === 'v_EP01-S01').targetDurationUs, 2_000_000)
  assert.equal(pushed.at(-1).actor, 'agent')
  const revAfterAgent = pushed.at(-1).revision

  // ④ 用户点撤销：撤掉的是 Agent 那一步（同一条 undo 栈）
  u = await user({ command: 'history.undo', args: {}, actor: 'user' })
  assert.equal(u.ok, true)
  assert.equal(u.revision, revAfterAgent + 1)
  assert.equal(v1().find((c) => c.id === 'v_EP01-S01').targetDurationUs, 3_000_000, '撤销后第一段回到 3s')
  assert.equal(v1().find((c) => c.id === 'v_EP01-S02').targetStartUs, 3_500_000, '用户之前的挪动不能被误撤')

  // ⑤ 用户又发一条新命令 → redo 栈被清空
  u = await user({ command: 'subtitle.add', args: { startUs: 500_000, durationUs: 1_000_000, text: '后加的字幕' }, actor: 'user' })
  assert.equal(u.ok, true)
  const redo = await user({ command: 'history.redo', args: {}, actor: 'user' })
  assert.equal(redo.ok, false)
  assert.equal(redo.code, 'NOTHING_TO_REDO')

  // ⑥ 广播序列的 actor 顺序正确、revision 一路递增
  const actors = pushed.map((p) => p.actor)
  assert.deepEqual(actors, ['agent', 'user', 'agent', 'user', 'user'], `广播 actor 序列：${JSON.stringify(actors)}`)
  for (let i = 1; i < pushed.length; i++) assert.ok(pushed[i].revision > pushed[i - 1].revision)

  // ⑦ 新服务实例从盘上读回 = 内存最后状态（不是只改内存）
  const { TimelineService } = await import('../core/timeline/service.js')
  const fresh = new TimelineService({ readProject: (id) => store.readProject(id), projectDir: (id) => store.projectPath(id) })
  const loaded = await fresh.load('p-int', 'C01')
  assert.equal(loaded.doc.revision, pushed.at(-1).revision)
  assert.equal(loaded.doc.tracks.find((t) => t.id === 'T1').clips.some((c) => c.text.content === '后加的字幕'), true)
  // project.json 不背 timeline 数据（独立文件原则）
  assert.equal(JSON.parse(fs.readFileSync(path.join(store.projectPath('p-int'), 'project.json'), 'utf8')).timeline, undefined)

  fs.rmSync(home, { recursive: true, force: true })
})
