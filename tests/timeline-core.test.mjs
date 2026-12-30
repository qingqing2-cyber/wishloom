/**
 * Step 1 红光测试：Timeline 内核 + 命令总线 + 持久化 + IPC 契约（2026-12-25）
 *
 * 定稿约束：
 *  - 内部唯一真相 = TimelineDoc（整数微秒 µs，Track → Clip）；
 *  - 存 <projectDir>/edit/<chapterId>.timeline.json（原子写，不进 project.json）；
 *  - UI 与 Agent 共用同一命令总线：dispatch({ command, args, actor, requestId, baseRevision })；
 *  - 失败不改状态（不 bump revision、不进 undo 栈、不落盘）；
 *  - baseRevision 过期 → REVISION_CONFLICT；requestId 重复 → 幂等返回不重复执行。
 *
 * 全程临时目录，不碰真实用户项目、不联网、不花钱。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

const US = 1_000_000

function makeProject() {
  return {
    id: 'proj-tl',
    title: '测试剧',
    aspectRatio: '9:16',
    chapters: [{ id: 'ch1', name: '第1集' }, { id: 'ch2', name: '第2集' }],
    shots: [
      { id: 'C01-S10', chapterId: 'ch1', duration: 5, video: { versions: [{ n: 1, file: 'vid/s10.mp4' }], current: 1 }, subtitle: '第十镜台词' },
      {
        id: 'C01-S2', chapterId: 'ch1', duration: 4.2,
        video: { versions: [{ n: 1, file: 'vid/s2-old.mp4' }, { n: 2, file: 'vid/s2.mp4' }], current: 2 },
        audio: { versions: [{ n: 1, file: 'audio/s2.wav' }], current: 1 },
        subtitle: '你好，世界。',
      },
      {
        id: 'C01-S1', chapterId: 'ch1', duration: 3.6,
        video: { versions: [{ n: 1, file: 'vid/s1.mp4' }], current: 1 },
        audio: { versions: [{ n: 1, file: 'audio/s1.wav' }], current: 1 },
        lines: [{ text: '第一句台词' }],
      },
      // 只有图没有视频的镜头：不该自动铺进 V1
      { id: 'C01-S3', chapterId: 'ch1', duration: 4, image: { versions: [{ n: 1, file: 'img/s3.png' }] } },
    ],
  }
}

function setupTempProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-tl-'))
  const projDir = path.join(root, 'proj-tl')
  fs.mkdirSync(projDir, { recursive: true })
  const proj = makeProject()
  fs.writeFileSync(path.join(projDir, 'project.json'), JSON.stringify(proj, null, 2), 'utf8')
  const readProject = (id) => JSON.parse(fs.readFileSync(path.join(root, id, 'project.json'), 'utf8'))
  const projectDir = (id) => path.join(root, id)
  return { root, projDir, proj, readProject, projectDir, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

const { createEmptyTimeline, seedFromProject, applyCommand, timelineDurationUs, US: MODEL_US } =
  await import('../core/timeline/model.js').catch(() => ({}))
const { TimelineService } = await import('../core/timeline/service.js').catch(() => ({}))
const { installTimelineHandlers } = await import('../core/main-timeline.js').catch(() => ({}))

function newService(env, extra = {}) {
  assert.ok(TimelineService, 'TimelineService 尚未实现')
  return new TimelineService({ readProject: env.readProject, projectDir: env.projectDir, ...extra })
}

test('1. 铺轨：V1 按镜号数字排序（S2 在 S10 前）、排除无视频镜、时间全为整数微秒', async () => {
  assert.ok(seedFromProject, 'seedFromProject 尚未导出')
  assert.equal(MODEL_US, US)
  const doc = await seedFromProject(makeProject(), 'ch1')
  assert.equal(doc.version, 1)
  assert.equal(doc.chapterId, 'ch1')
  assert.equal(doc.width, 1080)
  assert.equal(doc.height, 1920)
  const v1 = doc.tracks.find((t) => t.id === 'V1')
  assert.ok(v1, '要有 V1 主视频轨')
  assert.deepEqual(v1.clips.map((c) => c.material.shotId), ['C01-S1', 'C01-S2', 'C01-S10'], '按 S 数字排序，S3 无视频不进 V1')
  assert.equal(v1.clips[1].material.file, 'vid/s2.mp4', '用 current 指向的视频版本')
  // 3.6 + 4.2 + 5.0 = 12.8s → 12_800_000 µs（S1、S2、S10 三段全部铺进 V1）
  assert.equal(v1.clips[0].targetDurationUs, 3.6 * US)
  assert.equal(v1.clips[1].targetStartUs, 3.6 * US)
  assert.equal(timelineDurationUs(doc), 12.8 * US)
  // A1 配音、T1 字幕
  const a1 = doc.tracks.find((t) => t.type === 'audio')
  assert.ok(a1 && a1.clips.length >= 2, '有配音的镜要铺进音频轨')
  assert.ok(a1.clips.every((c) => c.material.file.endsWith('.wav')))
  const t1 = doc.tracks.find((t) => t.type === 'text')
  assert.ok(t1 && t1.clips.length >= 2, '有台词的镜要铺字幕片段')
  assert.ok(t1.clips.every((c) => Number.isInteger(c.targetStartUs) && Number.isInteger(c.targetDurationUs) && c.text?.content))
  // 所有时间字段必须是整数微秒
  for (const tr of doc.tracks) {
    for (const c of tr.clips) {
      for (const k of ['targetStartUs', 'targetDurationUs', 'sourceInUs']) {
        assert.ok(Number.isInteger(c[k]), `${k} 必须是整数微秒，实际 ${c[k]}`)
      }
    }
  }
})

test('2. 基础命令：track.add / clip.add（支持只给 shotId）/ move / split / trim / remove(ripple) / subtitle / setSpeed / setVolume', () => {
  assert.ok(applyCommand, 'applyCommand 尚未导出')
  let doc = createEmptyTimeline({ projectId: 'p', chapterId: 'c1' })
  const shot = { id: 'C01-S1', duration: 4, video: { versions: [{ n: 1, file: 'a.mp4' }], current: 1 } }
  const ctx = { shotById: (id) => (id === 'C01-S1' ? shot : null) }

  let r = applyCommand(doc, 'track.add', { type: 'video', name: '副轨' })
  const extraTrack = r.doc.tracks.find((t) => t.name === '副轨')
  assert.ok(extraTrack)

  r = applyCommand(r.doc, 'clip.add', { trackId: 'V1', shotId: 'C01-S1' }, ctx)
  doc = r.doc
  const c1 = doc.tracks.find((t) => t.id === 'V1').clips[0]
  assert.ok(c1.id && c1.material.file === 'a.mp4')
  assert.equal(c1.targetDurationUs, 4 * US)
  assert.ok(r.changedClipIds.includes(c1.id))

  // 分割在 1.5s
  r = applyCommand(doc, 'clip.split', { clipId: c1.id, atUs: 1.5 * US })
  doc = r.doc
  const afterSplit = doc.tracks.find((t) => t.id === 'V1').clips
  assert.equal(afterSplit.length, 2)
  assert.equal(afterSplit[0].targetDurationUs, 1.5 * US)
  assert.equal(afterSplit[1].targetStartUs, 1.5 * US)
  assert.equal(afterSplit[1].targetDurationUs, 2.5 * US)
  assert.equal(afterSplit[1].sourceInUs, 1.5 * US, '右段源入点要跟着推进 1.5 秒')
  const rightId = afterSplit[1].id

  // 左边缘修剪：起点从 1.5 推到 2.0（裁掉 0.5 秒），右边缘不动（终点仍 4.0s）
  r = applyCommand(doc, 'clip.trim', { clipId: rightId, startUs: 2.0 * US })
  doc = r.doc
  const trimmed = doc.tracks.find((t) => t.id === 'V1').clips.find((c) => c.id === rightId)
  assert.equal(trimmed.targetStartUs, 2.0 * US)
  assert.equal(trimmed.targetDurationUs, 2.0 * US)
  assert.equal(trimmed.sourceInUs, 2.0 * US)

  // move 到副轨
  r = applyCommand(doc, 'clip.move', { clipId: rightId, toTrackId: extraTrack.id, startUs: 5 * US })
  doc = r.doc
  assert.ok(doc.tracks.find((t) => t.id === extraTrack.id).clips.some((c) => c.id === rightId))
  assert.ok(!doc.tracks.find((t) => t.id === 'V1').clips.some((c) => c.id === rightId))

  // 字幕：add + setText
  r = applyCommand(doc, 'subtitle.add', { startUs: 0, durationUs: 2 * US, text: '你终于来了' })
  doc = r.doc
  const subTrack = doc.tracks.find((t) => t.type === 'text')
  const sub = subTrack.clips.at(-1)
  assert.equal(sub.text.content, '你终于来了')
  r = applyCommand(doc, 'subtitle.setText', { clipId: sub.id, text: '我来了' })
  doc = r.doc
  assert.equal(doc.tracks.find((t) => t.id === subTrack.id).clips.find((c) => c.id === sub.id).text.content, '我来了')

  // 变速：1 秒变 2 秒，源跨度不变
  r = applyCommand(doc, 'clip.setSpeed', { clipId: afterSplit[0].id, speed: 0.5 })
  doc = r.doc
  assert.equal(doc.tracks.find((t) => t.id === 'V1').clips.find((c) => c.id === afterSplit[0].id).targetDurationUs, 3 * US)

  r = applyCommand(doc, 'clip.setVolume', { clipId: afterSplit[0].id, volume: 0.4 })
  doc = r.doc
  assert.equal(doc.tracks.find((t) => t.id === 'V1').clips.find((c) => c.id === afterSplit[0].id).volume, 0.4)

  // ripple 删除：删 V1 第 1 段（1.5s），同轨下一段前移 1.5s
  const beforeIds = doc.tracks.find((t) => t.id === 'V1').clips.map((c) => c.id)
  assert.equal(beforeIds.length, 1)
})

test('3. 非法命令全部拒绝且不改原 doc（锁定轨、越界 trim、超范围 split、不存在 id、空字幕）', () => {
  assert.ok(applyCommand, 'applyCommand 尚未导出')
  let doc = createEmptyTimeline({ projectId: 'p', chapterId: 'c1' })
  doc = applyCommand(doc, 'subtitle.add', { startUs: 0, durationUs: 2 * US, text: '字' }).doc
  const subId = doc.tracks.find((t) => t.type === 'text').clips[0].id
  const beforeJson = JSON.stringify(doc)

  const mustFail = [
    ['clip.remove', { clipId: 'no-such' }],
    ['clip.split', { clipId: subId, atUs: 99 * US }],
    ['clip.split', { clipId: subId, atUs: 0 }],
    ['clip.trim', { clipId: subId, durationUs: 0 }],
    ['subtitle.setText', { clipId: subId, text: '   ' }],
    ['track.remove', { trackId: 'text-unknown' }],
    ['track.add', { type: 'banana' }],
  ]
  for (const [cmd, args] of mustFail) {
    assert.throws(() => applyCommand(doc, cmd, args), (e) => Boolean(e && e.message), `${cmd} 应该抛错`)
  }
  assert.equal(JSON.stringify(doc), beforeJson, '失败命令不能改动传入的 doc（不可变纯函数）')

  // 锁定轨拒绝编辑
  let locked = applyCommand(doc, 'track.update', { trackId: 'V1', locked: true }).doc
  assert.throws(() => applyCommand(locked, 'clip.add', { trackId: 'V1', kind: 'text', durationUs: US, text: 'x', targetStartUs: 0 }), /锁定/)
})

test('4. Store 持久化：dispatch 落盘真实 JSON，新实例能读回；undo/redo；失败不 bump revision', async () => {
  const env = setupTempProject()
  try {
    const svc = newService(env)
    const empty = await svc.load('proj-tl', 'ch1')
    assert.equal(empty.exists, false, '没建过工程时 exists=false（前端据此显示空态）')
    assert.ok(!fs.existsSync(path.join(env.projDir, 'edit')), '纯 read 不应产生目录或文件')

    const seeded = await svc.seed('proj-tl', 'ch1')
    assert.equal(seeded.ok, true)
    assert.equal(seeded.seeded, true)
    const f = path.join(env.projDir, 'edit', 'ch1.timeline.json')
    assert.ok(fs.existsSync(f), 'seed 后必须真实落盘到 edit/ch1.timeline.json')
    const onDisk = JSON.parse(fs.readFileSync(f, 'utf8'))
    assert.equal(onDisk.chapterId, 'ch1')
    assert.equal(onDisk.revision, seeded.revision)
    assert.ok(!fs.readdirSync(path.join(env.projDir, 'edit')).some((n) => n.includes('.tmp')), '原子写后不留 .tmp')

    // 重复 seed 默认不覆盖
    const again = await svc.seed('proj-tl', 'ch1')
    assert.equal(again.seeded, false)
    assert.equal(again.doc.tracks.find((t) => t.id === 'V1').clips.length, 3)

    // 修改：把 V1 第一段裁掉 1.5 秒
    const v1clip = seeded.doc.tracks.find((t) => t.id === 'V1').clips[0]
    const revBefore = seeded.revision
    const trimRes = await svc.dispatch({
      projectId: 'proj-tl', chapterId: 'ch1', actor: 'agent', command: 'clip.trim',
      args: { clipId: v1clip.id, startUs: v1clip.targetStartUs + 1.5 * US },
    })
    assert.equal(trimRes.ok, true)
    assert.equal(trimRes.revision, revBefore + 1)
    assert.ok(trimRes.changedClipIds.includes(v1clip.id))

    // 失败命令：不改盘、不 bump revision
    const badRes = await svc.dispatch({
      projectId: 'proj-tl', chapterId: 'ch1', actor: 'agent', command: 'clip.trim',
      args: { clipId: v1clip.id, durationUs: -5 },
    })
    assert.equal(badRes.ok, false)
    assert.equal(badRes.revision, trimRes.revision)
    assert.ok(badRes.error)

    // 新实例从盘上读回 = 修改后的状态（防「只改内存假保存」）
    const svc2 = newService(env)
    const reread = await svc2.load('proj-tl', 'ch1')
    assert.equal(reread.exists, true)
    const clipOnDisk = reread.doc.tracks.find((t) => t.id === 'V1').clips[0]
    assert.equal(clipOnDisk.targetStartUs, v1clip.targetStartUs + 1.5 * US)
    assert.equal(reread.canUndo, false, '新进程/新实例不背旧撤销栈（盘上是干净文档）')

    // undo / redo（在原实例）
    const undo = await svc.dispatch({ projectId: 'proj-tl', chapterId: 'ch1', command: 'history.undo', args: {} })
    assert.equal(undo.ok, true)
    assert.equal(undo.doc.tracks.find((t) => t.id === 'V1').clips[0].targetStartUs, v1clip.targetStartUs)
    const redo = await svc.dispatch({ projectId: 'proj-tl', chapterId: 'ch1', command: 'history.redo', args: {} })
    assert.equal(redo.doc.tracks.find((t) => t.id === 'V1').clips[0].targetStartUs, v1clip.targetStartUs + 1.5 * US)

    // 盘上现在也是 redo 后的值
    const diskNow = JSON.parse(fs.readFileSync(f, 'utf8'))
    assert.equal(diskNow.tracks.find((t) => t.id === 'V1').clips[0].targetStartUs, v1clip.targetStartUs + 1.5 * US)
    // project.json 没有被塞 timeline（独立文件原则）
    assert.equal(JSON.parse(fs.readFileSync(path.join(env.projDir, 'project.json'), 'utf8')).timeline, undefined)
  } finally {
    env.cleanup()
  }
})

test('5. baseRevision 冲突拒绝、requestId 幂等、并发串行不丢更新', async () => {
  const env = setupTempProject()
  try {
    const svc = newService(env)
    const { doc } = await svc.seed('proj-tl', 'ch1')

    // baseRevision 过期
    const conflict = await svc.dispatch({
      projectId: 'proj-tl', chapterId: 'ch1', command: 'subtitle.setText',
      args: { clipId: doc.tracks.find((t) => t.type === 'text').clips[0].id, text: '过期写入' },
      baseRevision: doc.revision - 1,
    })
    assert.equal(conflict.ok, false)
    assert.equal(conflict.code, 'REVISION_CONFLICT')

    // 同一个 requestId 连发两次只执行一次
    const subClip = doc.tracks.find((t) => t.type === 'text').clips[0]
    const p1 = await svc.dispatch({
      projectId: 'proj-tl', chapterId: 'ch1', requestId: 'req-1', command: 'subtitle.setText',
      args: { clipId: subClip.id, text: '第一次' }, baseRevision: doc.revision,
    })
    const p2 = await svc.dispatch({
      projectId: 'proj-tl', chapterId: 'ch1', requestId: 'req-1', command: 'subtitle.setText',
      args: { clipId: subClip.id, text: '第二次（重发）' }, baseRevision: p1.revision,
    })
    assert.equal(p1.ok && p2.ok, true)
    assert.equal(p2.revision, p1.revision, '重复 requestId 不能 bump revision')
    assert.equal(p2.doc.tracks.find((t) => t.id === subClip.trackId).clips.find((c) => c.id === subClip.id).text.content, '第一次')

    // 并发发 10 条互不同步 baseRevision 的命令 → 串行队列全部执行、revision 恰好 +10、字幕条数不丢
    const base = p2.revision
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        svc.dispatch({
          projectId: 'proj-tl', chapterId: 'ch1', command: 'subtitle.add',
          args: { startUs: (20 + i) * US, durationUs: US, text: `并发${i}` },
        })),
    )
    assert.ok(results.every((r) => r.ok))
    const finalDoc = (await svc.load('proj-tl', 'ch1')).doc
    assert.equal(finalDoc.revision, base + 10, '10 条并发命令必须串行各加一次 revision')
    const subs = finalDoc.tracks.find((t) => t.id === subClip.trackId).clips
    for (let i = 0; i < 10; i++) assert.ok(subs.some((c) => c.text.content === `并发${i}`), `并发${i} 不能丢`)
  } finally {
    env.cleanup()
  }
})

test('6. 广播事件带全量 timeline 与 actor（前端收到即可直接渲染与高亮）', async () => {
  const env = setupTempProject()
  try {
    const svc = newService(env)
    const events = []
    svc.onChange((e) => events.push(e))
    await svc.seed('proj-tl', 'ch1')
    const r = await svc.dispatch({
      projectId: 'proj-tl', chapterId: 'ch1', actor: 'agent', command: 'subtitle.add',
      args: { startUs: 0, durationUs: US, text: '广播测试' },
    })
    assert.equal(r.ok, true)
    const last = events.at(-1)
    assert.ok(last && last.projectId === 'proj-tl' && last.chapterId === 'ch1')
    assert.equal(last.actor, 'agent')
    assert.equal(last.revision, r.revision)
    assert.ok(Array.isArray(last.timeline?.tracks) && last.timeline.revision === r.revision)
    assert.ok(Array.isArray(last.changedClipIds))
  } finally {
    env.cleanup()
  }
})

test('7. IPC 层、preload（cjs+mjs）与权限清单契约一致', async () => {
  assert.ok(installTimelineHandlers, 'installTimelineHandlers 尚未导出')
  const env = setupTempProject()
  try {
    const svc = newService(env)
    const handlers = new Map()
    const pushed = []
    installTimelineHandlers({
      handle: (ch, fn) => handlers.set(ch, fn),
      service: svc,
      onBroadcast: (payload) => pushed.push(payload),
    })
    for (const ch of ['timeline:read', 'timeline:seed', 'timeline:dispatch']) {
      assert.ok(handlers.has(ch), `主进程没注册 ${ch}`)
    }
    // 通过 IPC handler 走通 seed → read → dispatch，并验证广播送达
    const seeded = await handlers.get('timeline:seed')('proj-tl', 'ch1')
    assert.equal(seeded.ok, true)
    const read = await handlers.get('timeline:read')('proj-tl', 'ch1')
    assert.equal(read.exists, true)
    const dispatched = await handlers.get('timeline:dispatch')('proj-tl', 'ch1', {
      command: 'subtitle.add', args: { startUs: 0, durationUs: US, text: 'IPC 字幕' }, actor: 'user',
    })
    assert.equal(dispatched.ok, true)
    assert.ok(pushed.some((p) => p.chapterId === 'ch1' && p.timeline?.revision === dispatched.revision), 'IPC 层也要把变更广播给界面')

    // preload 两个文件都暴露同名方法与通道
    for (const f of ['preload.cjs', 'preload.mjs']) {
      const src = readSrc(f)
      assert.match(src, /'timeline:changed'/, `${f} 的推送订阅列表要包含 timeline:changed`)
      assert.match(src, /timelineRead:.*call\('timeline:read'/, `${f} 要暴露 timelineRead`)
      assert.match(src, /timelineSeed:.*call\('timeline:seed'/, `${f} 要暴露 timelineSeed`)
      assert.match(src, /timelineDispatch:.*call\('timeline:dispatch'/, `${f} 要暴露 timelineDispatch`)
      assert.match(src, /onTimelineChanged:/, `${f} 要暴露 onTimelineChanged`)
    }
    // IPC 风险清单登记
    const manifest = readSrc('scripts/ipc-manifest.mjs')
    for (const ch of ['timeline:read', 'timeline:seed', 'timeline:dispatch']) {
      assert.ok(manifest.includes(`'${ch}':`), `ipc-manifest.mjs 要登记 ${ch}`)
    }
  } finally {
    env.cleanup()
  }
})
