/**
 * 剪辑台第三轮：动效 / 转场 / 滤镜 / 调色 + 导出剪映草稿（2026-12-25）
 *
 * 这组测试要证明三件事（不是「代码里有」而是「真的能用」）：
 *   ① effects.js 的采样公式方向/缓动正确（工作台预览用）；
 *   ② 同一套公式生成的剪映关键帧单位正确（x/y 画幅比例、y 上正），且点不超片段长度；
 *   ③ TimelineDoc 真能编译成剪映草稿：转场写进 materials.transitions、动效变成 KFType* 关键帧、
 *      转场导致的片段重叠让「配音/字幕」同步前移（音画不错位）、字幕样式写入、未支持项进 warnings。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-tl-fx-'))
process.env.MANJU_STUDIO_HOME = home

const store = await import('../core/store.js')
const { createEmptyTimeline, applyCommand } = await import('../core/timeline/model.js')
const fx = await import('../core/timeline/effects.js')
const { TimelineService, getSharedTimelineService } = await import('../core/timeline/service.js')
const { exportTimelineDraft } = await import('../core/timeline/to-draft.js')
const { editorTool } = await import('../core/editor-agent/tools.js')

const US = 1_000_000

function fxDoc() {
  const doc = createEmptyTimeline({ projectId: 'p-fx', chapterId: 'C01', width: 1080, height: 1920 })
  doc.revision = 1
  const v1 = doc.tracks.find((t) => t.id === 'V1')
  const a1 = doc.tracks.find((t) => t.id === 'A1')
  const t1 = doc.tracks.find((t) => t.id === 'T1')
  v1.clips.push(
    { id: 'v1', trackId: 'V1', kind: 'video', name: 'S01', material: { shotId: 'S01', file: 'v/s1.mp4', sourceDurationUs: 3 * US }, sourceInUs: 0, targetStartUs: 0, targetDurationUs: 3 * US, speed: 1, volume: 1, muted: false, opacity: 1, transform: { x: 0, y: 0, scale: 1, rotation: 0 }, transitionAfter: { type: 'fade', durationUs: 400_000 }, motion: 'pushIn', filter: 'retro', adjust: { brightness: 10, contrast: 0, saturation: 0, warmth: 0, tint: 0 }, animIn: { type: 'fade', durationUs: 500_000 }, animOut: null, text: null },
    { id: 'v2', trackId: 'V1', kind: 'video', name: 'S02', material: { shotId: 'S02', file: 'v/s2.mp4', sourceDurationUs: 2 * US }, sourceInUs: 0, targetStartUs: 3 * US, targetDurationUs: 2 * US, speed: 1, volume: 1, muted: false, opacity: 1, transform: { x: 0, y: 0, scale: 1, rotation: 0 }, transitionAfter: null, motion: 'none', filter: 'cool', adjust: null, animIn: null, animOut: null, text: null },
  )
  a1.clips.push(
    { id: 'a1', trackId: 'A1', kind: 'audio', name: '配音1', material: { shotId: 'S01', file: 'a/a1.wav', sourceDurationUs: 3 * US }, sourceInUs: 0, targetStartUs: 0, targetDurationUs: 3 * US, speed: 1, volume: 0.8, muted: false, text: null },
    { id: 'a2', trackId: 'A1', kind: 'audio', name: '配音2', material: { shotId: 'S02', file: 'a/a2.wav', sourceDurationUs: 2 * US }, sourceInUs: 0, targetStartUs: 3 * US, targetDurationUs: 2 * US, speed: 1, volume: 1, muted: false, text: null },
  )
  t1.clips.push(
    { id: 't1', trackId: 'T1', kind: 'text', name: '字幕1', material: { shotId: 'S01', file: '', sourceDurationUs: 0 }, sourceInUs: 0, targetStartUs: 200_000, targetDurationUs: 2_000_000, speed: 1, volume: 1, muted: false, opacity: 1, transform: { x: 0, y: 0, scale: 1, rotation: 0 }, text: { content: '你终于来了', style: { size: 9, color: '#FFE14D', stroke: true, bold: true } } },
  )
  return doc
}

test('F1. 采样公式方向与缓动：右滑入起点在右、上滑入起点在下、推近到片尾放大、淡出末尾透明', () => {
  const clip = { targetDurationUs: 2 * US, animIn: { type: 'fromRight', durationUs: US }, motion: 'none', opacity: 1, transform: { x: 0, y: 0, scale: 1, rotation: 0 } }
  const s0 = fx.samplePropsAt(clip, 0, 2 * US, 1080, 1920)
  assert.ok(s0.x > 250, `右滑入起点应在右侧（约 0.3×1080），实际 ${s0.x}`)
  assert.ok(s0.opacity < 0.4, '滑入同时淡入')
  const s1 = fx.samplePropsAt(clip, 1, 2 * US, 1080, 1920)
  assert.ok(Math.abs(s1.x) < 1e-6 && s1.opacity > 0.99, '入场结束回到基线且不透明')

  const up = { targetDurationUs: 2 * US, animIn: { type: 'fromBottom', durationUs: US }, transform: { x: 0, y: 0, scale: 1, rotation: 0 } }
  const u0 = fx.samplePropsAt(up, 0, 2 * US, 1080, 1920)
  assert.ok(u0.y > 400, `上滑入起点应在下方（CSS y 下正，约 0.24×1920），实际 ${u0.y}`)

  const zoom = { targetDurationUs: 2 * US, motion: 'pushIn', transform: { x: 0, y: 0, scale: 1, rotation: 0 } }
  assert.ok(Math.abs(fx.samplePropsAt(zoom, 2, 2 * US).scale - 1.14) < 1e-6, '推镜片尾放大到 1.14')

  const out = { targetDurationUs: 2 * US, animOut: { type: 'fadeOut', durationUs: US } }
  assert.ok(fx.samplePropsAt(out, 2, 2 * US).opacity < 0.02, '淡出到片尾接近全透明')
})

test('F2. 剪映关键帧单位：x 换算画幅比例、y 取反（上正），点不超片段长度', () => {
  const clip = { targetDurationUs: 2_000_001, animIn: { type: 'fromRight', durationUs: 900_000 }, animOut: { type: 'sinkOut', durationUs: 500_000 }, motion: 'none', transform: { x: 108, y: 0, scale: 1, rotation: 0 }, opacity: 1 }
  const kfs = fx.keyframePointsFor(clip, 2_000_001, 1080, 1920)
  assert.ok(kfs.x && kfs.x.length >= 2, '有横向关键帧')
  assert.ok(kfs.x[0].v > 0.2, `起点 x 是画幅比例且在右侧（约 0.3+0.1），实际 ${kfs.x[0].v}`)
  assert.ok(kfs.y && kfs.y.length >= 2, '有纵向关键帧（下沉出）')
  assert.ok(kfs.y[kfs.y.length - 1].v < -0.05, `下沉出末点 y 在剪映坐标里是负（下方），实际 ${kfs.y[kfs.y.length - 1].v}`)
  const maxT = Math.max(...Object.values(kfs).flat().map((p) => p.t))
  assert.ok(maxT <= 2.000, `关键帧时间不能超片段（实际 ${maxT}）`)
  for (const pts of Object.values(kfs)) {
    for (let i = 1; i < pts.length; i++) assert.ok(pts[i].t > pts[i - 1].t, '关键帧时间必须严格递增')
  }
})

test('F3. CSS 滤镜：滤镜预设 + 调色叠加成浏览器 filter 字符串', () => {
  const css = fx.cssFilterFor({ filter: 'cool', adjust: { brightness: 10, contrast: 8, saturation: -15, warmth: -25, tint: 0 } })
  assert.match(css, /saturate\(/)
  assert.match(css, /brightness\(/)
  assert.match(css, /hue-rotate\(/)
})

test('F4. clip.update：白名单、像素坐标、动效/转场校验、一次撤销回退', async () => {
  let doc = fxDoc()
  let r = applyCommand(doc, 'clip.update', { clipId: 'v1', patch: { transform: { x: 120, y: -80, scale: 1.2, rotation: 15 }, opacity: 0.7, animIn: { type: 'spin', durationUs: 400_000 } } })
  const c1 = r.doc.tracks.find((t) => t.id === 'V1').clips[0]
  assert.deepEqual(c1.transform, { x: 120, y: -80, scale: 1.2, rotation: 15, flipH: false, flipV: false })
  assert.equal(c1.opacity, 0.7)
  assert.equal(c1.animIn.type, 'spin')

  assert.throws(() => applyCommand(doc, 'clip.update', { clipId: 'v1', patch: { nope: 1 } }), /不支持的字段/)
  assert.throws(() => applyCommand(doc, 'clip.update', { clipId: 'v1', patch: { animIn: { type: 'badType' } } }), /不认识的入场动效/)
  assert.throws(() => applyCommand(doc, 'clip.update', { clipId: 'v1', patch: { transform: { scale: 9 } } }), /缩放/)
  assert.throws(() => applyCommand(doc, 'clip.update', { clipId: 'v1', patch: { adjust: { brightness: 99 } } }), /调色/)

  // service 层：一条命令 = 一次撤销
  store.writeProject({ id: 'p-fx', title: 'FX剧', aspectRatio: '9:16', chapters: [{ id: 'C01', name: '第1集' }], shots: [
    { id: 'S1', chapterId: 'C01', duration: 3, video: { versions: [{ n: 1, file: 'v/s1.mp4' }], current: 1 } },
    { id: 'S2', chapterId: 'C01', duration: 2, video: { versions: [{ n: 1, file: 'v/s2.mp4' }], current: 1 } },
  ] })
  const svc = new TimelineService({ readProject: (id) => store.readProject(id), projectDir: (id) => store.projectPath(id) })
  const seeded = await svc.seed('p-fx', 'C01')
  const clipId = seeded.doc.tracks.find((t) => t.id === 'V1').clips[0]?.id
  assert.ok(clipId, '铺轨后要有片段')
  const d1 = await svc.dispatch({ projectId: 'p-fx', chapterId: 'C01', command: 'clip.update', args: { clipId, patch: { animOut: { type: 'fadeOut', durationUs: 400_000 }, transitionAfter: { type: 'black', durationUs: 500_000 } } } })
  assert.equal(d1.ok, true)
  assert.equal(d1.revision, seeded.revision + 1)
  const u1 = await svc.dispatch({ projectId: 'p-fx', chapterId: 'C01', command: 'history.undo', args: {} })
  const back = u1.doc.tracks.find((t) => t.id === 'V1').clips.find((c) => c.id === clipId)
  assert.equal(back.animOut, null, '撤销一步回退动效')
  assert.equal(back.transitionAfter, null, '撤销一步回退转场')
})

test('F5. transition.applyAll：一次命令给主轨所有相邻交界加转场，再一条命令清空', async () => {
  store.writeProject({ id: 'p-all', title: 'ALL剧', aspectRatio: '9:16', chapters: [{ id: 'C01', name: '第1集' }], shots: [
    { id: 'S1', chapterId: 'C01', duration: 3, video: { versions: [{ n: 1, file: 'v/s1.mp4' }], current: 1 } },
    { id: 'S2', chapterId: 'C01', duration: 2, video: { versions: [{ n: 1, file: 'v/s2.mp4' }], current: 1 } },
  ] })
  const svc = new TimelineService({ readProject: (id) => store.readProject(id), projectDir: (id) => store.projectPath(id) })
  const seeded = await svc.seed('p-all', 'C01')
  const v1 = seeded.doc.tracks.find((t) => t.id === 'V1').clips
  assert.ok(v1.length >= 2, '铺轨后主轨至少两段')
  const r = await svc.dispatch({ projectId: 'p-all', chapterId: 'C01', command: 'transition.applyAll', args: { type: 'push', durationUs: 400_000 } })
  assert.equal(r.ok, true)
  const after = r.doc.tracks.find((t) => t.id === 'V1').clips
  for (let i = 0; i < after.length - 1; i++) assert.equal(after[i].transitionAfter.type, 'push', `第 ${i + 1} 段应有转场`)
  assert.equal(after[after.length - 1].transitionAfter, null, '末段没有「下一段」，不设转场')
  const clear = await svc.dispatch({ projectId: 'p-all', chapterId: 'C01', command: 'transition.applyAll', args: { type: 'none' } })
  assert.ok(clear.doc.tracks.find((t) => t.id === 'V1').clips.every((c) => c.transitionAfter === null))
})

test('F6. 真编译剪映草稿：转场卡、原生关键帧、音画同步前移、字幕样式、未支持项进 warnings', async () => {
  store.writeProject({ id: 'p-fx', title: 'FX剧', aspectRatio: '9:16', chapters: [{ id: 'C01', name: '第1集' }], shots: [] })
  const projDir = store.projectPath('p-fx')
  // 假媒体文件：只要存在（probe 注入了假探针）
  for (const rel of ['v/s1.mp4', 'v/s2.mp4', 'a/a1.wav', 'a/a2.wav']) {
    const abs = path.join(projDir, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, '')
  }
  const doc = fxDoc()
  const editDir = path.join(projDir, 'edit')
  fs.mkdirSync(editDir, { recursive: true })
  fs.writeFileSync(path.join(editDir, 'C01.timeline.json'), JSON.stringify(doc, null, 2), 'utf8')

  const draftRoot = path.join(home, 'drafts')
  // 给导出编译器注入假探针（不依赖真解码器）
  const result = await exportTimelineDraft('p-fx', 'C01', { draftRoot })
  assert.equal(result.ok, true, result.error)
  const contentFile = path.join(result.dir, 'draft_content.json')
  assert.ok(fs.existsSync(contentFile), '要真的写出 draft_content.json')
  const content = JSON.parse(fs.readFileSync(contentFile, 'utf8'))

  // ① 转场：进了 materials.transitions，且是真的转场卡（有 resource_id / 名字）
  const trans = content.materials.transitions || []
  assert.ok(trans.length >= 1, '转场要写进 materials.transitions')
  assert.ok(trans[0].duration > 0)
  assert.ok(String(trans[0].name || trans[0].resource_id || '').length > 0, '转场卡应有名称或资源 id')

  // ② 动效：写成剪映原生关键帧（KFType 系列），不是自造字段
  const vSegs = ((content.tracks.find((t) => t.id === 'video' || (t.segments || []).length && t.type === 'video')) || content.tracks[0]).segments
  const first = vSegs[0]
  const kfTypes = (first.common_keyframes || []).map((k) => k.property_type)
  assert.ok(kfTypes.includes('KFTypeAlpha'), `入场淡入要写成 KFTypeAlpha，实际 ${JSON.stringify(kfTypes)}`)
  assert.ok(kfTypes.includes('KFTypeScaleX') && kfTypes.includes('KFTypeScaleY'), '推近运镜要写缩放关键帧（X/Y 双写）')

  // ③ 转场重叠 + 音画同步：第二段视频与第一段在草稿里重叠 0.4s，第二段配音也前移同样时长
  const segStart = (t) => t.target_timerange.start
  const seg0 = vSegs[0]
  const seg1 = vSegs[1]
  const overlapUs = (segStart(seg0) + seg0.target_timerange.duration) - segStart(seg1)
  assert.ok(Math.abs(overlapUs - 400_000) <= 34000, `转场重叠应约 0.4s（帧吸附内），实际 ${overlapUs}µs`)
  const aTrack = content.tracks.find((t) => t.type === 'audio')
  assert.ok(aTrack && aTrack.segments.length >= 2, '配音轨要写出来')
  const a2 = aTrack.segments.find((s) => s.target_timerange.start > 0 && s.target_timerange.start < 3 * US)
  assert.ok(a2, '第二段配音要跟着前移（3s → 约 2.6s）')
  assert.ok(Math.abs(a2.target_timerange.start - segStart(seg1)) <= 34000, '配音起点要和视频片段起点对齐（不错位）')

  // ④ 字幕样式
  const textMat = (content.materials.texts || [])[0]
  assert.ok(textMat, '字幕要进 materials.texts')
  assert.equal(textMat.content, '你终于来了')
  assert.equal(textMat.font_size, 9)
  assert.equal(String(textMat.text_color).toUpperCase(), '#FFE14D')
  assert.ok(Number(textMat.bold_width) > 0, '粗体要写 bold_width')

  // ⑤ 未支持项如实进 warnings，不静默丢
  assert.ok(result.warnings.some((w) => w.includes('调色')), `要提示调色仅预览，实际：${result.warnings.join(' | ')}`)
  assert.ok(result.warnings.some((w) => w.includes('冷白皮')), '要提示「冷白皮」滤镜仅预览')

  // ⑥ 项目记录里能查到这份草稿（界面「剪辑」列表用同一字段）
  const p = store.readProject('p-fx')
  assert.ok((p.jianyingDrafts || []).some((d) => d.dir === result.dir && d.source === 'timeline'))
})

test('F7. 剪辑师工具：timeline_clip_style 能动效/滤镜，timeline_transition 能批量转场，timeline_export_draft 是 gen 档', async () => {
  store.writeProject({ id: 'p-tool', title: '工具剧', aspectRatio: '9:16', chapters: [{ id: 'C01', name: '第1集' }], shots: [
    { id: 'S1', chapterId: 'C01', duration: 3, video: { versions: [{ n: 1, file: 'v/s1.mp4' }], current: 1 } },
    { id: 'S2', chapterId: 'C01', duration: 2, video: { versions: [{ n: 1, file: 'v/s2.mp4' }], current: 1 } },
  ] })
  const svc = getSharedTimelineService({ readProject: (id) => store.readProject(id), projectDir: (id) => store.projectPath(id) })
  const seeded = await svc.seed('p-tool', 'C01')
  const clipId = seeded.doc.tracks.find((t) => t.id === 'V1').clips[0].id
  const ctx = { projectId: 'p-tool' }
  let r = await editorTool('timeline_clip_style').run(ctx, { chapter: 'C01', clipId, animIn: 'fade', filter: 'retro', brightness: 8, scale: 1.1 })
  assert.equal(r.ok, true, r.summary)
  const docNow = await svc.load('p-tool', 'C01')
  const c = docNow.doc.tracks.find((t) => t.id === 'V1').clips.find((x) => x.id === clipId)
  assert.equal(c.animIn.type, 'fade')
  assert.equal(c.filter, 'retro')
  assert.equal(c.adjust.brightness, 8)
  assert.equal(c.transform.scale, 1.1)

  r = await editorTool('timeline_transition').run(ctx, { chapter: 'C01', all: true, type: 'push', duration: 0.4 })
  assert.equal(r.ok, true, r.summary)
  const doc2 = await svc.load('p-tool', 'C01')
  const v1 = doc2.doc.tracks.find((t) => t.id === 'V1').clips
  assert.equal(v1[0].transitionAfter.type, 'push')

  assert.equal(editorTool('timeline_export_draft').kind, 'gen', '导出草稿是花钱/写盘动作，要停下来确认')
})
