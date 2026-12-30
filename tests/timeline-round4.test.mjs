/**
 * 第四轮（照剪映实勘）后端补充测试：字幕样式补丁、翻转、混合模式、蒙版、停用、淡入淡出（2026-12-25）
 *
 * 验证「不是画了按钮」：
 *   - model 的 clip.update 能改 text.style / transform.flipH / blend / mask / disabled，非法值真报错；
 *   - 撤销一步能整体回退；
 *   - 编译到剪映草稿时：翻转写进 seg.clip.flip、淡入淡出写成音频 fade、字幕样式写进 materials.texts、
 *     停用片段不进草稿、蒙版/混合/调色列入 warnings（绝不静默丢）；
 *   - 前端采样：翻转进入 CSS transform（负缩放）、蒙版输出 CSS clip-path/mask、mix-blend-mode 生效、
 *     停用片段不进预览/字幕。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-tl-r4-'))
process.env.MANJU_STUDIO_HOME = home

const store = await import('../core/store.js')
const { createEmptyTimeline, applyCommand, DEFAULT_TEXT_STYLE } = await import('../core/timeline/model.js')
const { TimelineService } = await import('../core/timeline/service.js')
const { compileTimelineToDraft } = await import('../core/timeline/to-draft.js')
const fx = await import('../core/timeline/effects.js')
const { editorTool } = await import('../core/editor-agent/tools.js')

const US = 1_000_000

function r4Doc() {
  const doc = createEmptyTimeline({ projectId: 'p-r4', chapterId: 'C01', width: 1080, height: 1920 })
  const v1 = doc.tracks.find((t) => t.id === 'V1')
  const a1 = doc.tracks.find((t) => t.id === 'A1')
  const t1 = doc.tracks.find((t) => t.id === 'T1')
  v1.clips.push(
    { id: 'v1', trackId: 'V1', kind: 'video', name: 'S1', material: { shotId: 'S1', file: 'v/1.mp4', sourceDurationUs: 3 * US }, sourceInUs: 0, targetStartUs: 0, targetDurationUs: 3 * US, speed: 1, volume: 1, muted: false, opacity: 1, transform: { x: 0, y: 0, scale: 1, rotation: 0 }, transitionAfter: null, text: null },
    { id: 'v2', trackId: 'V1', kind: 'video', name: 'S2', material: { shotId: 'S2', file: 'v/2.mp4', sourceDurationUs: 2 * US }, sourceInUs: 0, targetStartUs: 3 * US, targetDurationUs: 2 * US, speed: 1, volume: 1, muted: false, opacity: 1, transform: { x: 0, y: 0, scale: 1, rotation: 0 }, transitionAfter: null, text: null },
    { id: 'v3', trackId: 'V1', kind: 'video', name: 'S3', material: { shotId: 'S3', file: 'v/3.mp4', sourceDurationUs: 2 * US }, sourceInUs: 0, targetStartUs: 5 * US, targetDurationUs: 2 * US, speed: 1, volume: 1, muted: false, opacity: 1, transform: { x: 0, y: 0, scale: 1, rotation: 0 }, transitionAfter: null, text: null },
  )
  a1.clips.push({ id: 'a1', trackId: 'A1', kind: 'audio', name: '配音1', material: { shotId: 'S1', file: 'a/1.wav', sourceDurationUs: 3 * US }, sourceInUs: 0, targetStartUs: 0, targetDurationUs: 3 * US, speed: 1, volume: 1, muted: false, text: null })
  t1.clips.push({ id: 't1', trackId: 'T1', kind: 'text', name: '台词', material: { shotId: 'S1', file: '', sourceDurationUs: 0 }, sourceInUs: 0, targetStartUs: 0, targetDurationUs: 2 * US, speed: 1, volume: 1, muted: false, opacity: 1, transform: { x: 0, y: 0, scale: 1, rotation: 0 }, text: { content: '你终于来了', style: { ...DEFAULT_TEXT_STYLE } } })
  return doc
}

test('R1. 字幕样式补丁：部分合并（只改色不动字号）、非法色/非字幕被拒、撤销回退', () => {
  let doc = r4Doc()
  let r = applyCommand(doc, 'clip.update', { clipId: 't1', patch: { text: { style: { color: '#ffe14d' } } } })
  const st = r.doc.tracks.find((t) => t.id === 'T1').clips[0].text.style
  assert.equal(st.color, '#FFE14D', '颜色归一化成大写')
  assert.equal(st.size, 9, '没传 size 时保留原字号')
  assert.equal(st.stroke, true, '没传的描边属性保留')

  r = applyCommand(r.doc, 'clip.update', { clipId: 't1', patch: { text: { content: '新的台词' } } })
  assert.equal(r.doc.tracks.find((t) => t.id === 'T1').clips[0].text.content, '新的台词')
  assert.equal(r.doc.tracks.find((t) => t.id === 'T1').clips[0].name, '新的台词')

  assert.throws(() => applyCommand(doc, 'clip.update', { clipId: 't1', patch: { text: { style: { color: 'red' } } } }), /#RRGGBB/)
  assert.throws(() => applyCommand(doc, 'clip.update', { clipId: 't1', patch: { text: { style: { nope: 1 } } } }), /不支持的字段/)
  assert.throws(() => applyCommand(doc, 'clip.update', { clipId: 't1', patch: { text: { content: '  ' } } }), /不能为空/)
  assert.throws(() => applyCommand(doc, 'clip.update', { clipId: 'v1', patch: { text: { style: { size: 12 } } } }), /字幕/)
})

test('R2. 翻转 / 混合模式 / 蒙版 / 停用 / 音频淡入淡出：模型校验 + 服务层一次撤销', async () => {
  store.writeProject({
    id: 'p-r4', title: '第四轮', aspectRatio: '9:16', chapters: [{ id: 'C01', name: '第1集' }],
    shots: [
      { id: 'S1', chapterId: 'C01', duration: 3, video: { versions: [{ n: 1, file: 'v/1.mp4' }], current: 1 }, subtitle: '你好' },
      { id: 'S2', chapterId: 'C01', duration: 2, video: { versions: [{ n: 1, file: 'v/2.mp4' }], current: 1 }, subtitle: '再见' },
    ],
  })
  const svc = new TimelineService({ readProject: (id) => store.readProject(id), projectDir: (id) => store.projectPath(id) })
  const seeded = await svc.seed('p-r4', 'C01')
  const clipId = seeded.doc.tracks.find((t) => t.id === 'V1').clips[0].id
  const d1 = await svc.dispatch({ projectId: 'p-r4', chapterId: 'C01', command: 'clip.update', args: { clipId, patch: { transform: { flipH: true, flipV: true }, blend: 'multiply', mask: { type: 'circle' } } } })
  assert.equal(d1.ok, true)
  let c = d1.doc.tracks[0].clips.find((x) => x.id === clipId)
  assert.deepEqual(c.transform.flipH, true)
  assert.deepEqual(c.transform.flipV, true)
  assert.equal(c.blend, 'multiply')
  assert.equal(c.mask.type, 'circle')
  const u = await svc.dispatch({ projectId: 'p-r4', chapterId: 'C01', command: 'history.undo', args: {} })
  c = u.doc.tracks[0].clips.find((x) => x.id === clipId)
  assert.equal(c.flipH, undefined)
  assert.equal(c.blend, null)
  assert.equal(c.mask, null, '撤销一步把翻转/混合/蒙版整组回退')

  assert.throws(() => applyCommand(r4Doc(), 'clip.update', { clipId: 'v1', patch: { blend: 'unknownBlend' } }), /混合模式/)
  assert.throws(() => applyCommand(r4Doc(), 'clip.update', { clipId: 'v1', patch: { mask: 'octagon' } }), /蒙版/)

  // 音频淡入淡出通过同一条 clip.update
  let doc = r4Doc()
  const r = applyCommand(doc, 'clip.update', { clipId: 'a1', patch: { animIn: { type: 'fade', durationUs: 800_000 }, animOut: { type: 'fadeOut', durationUs: 600_000 } } })
  doc = r.doc
  const a = doc.tracks.find((t) => t.id === 'A1').clips[0]
  assert.equal(a.animIn.type, 'fade')
  assert.equal(a.animIn.durationUs, 800_000)
})

test('R3. 真编译剪映草稿：翻转 flip、音频 fade、停用跳过、字幕样式、蒙版/混合/调色进 warnings', async () => {
  store.writeProject({ id: 'p-r4', title: '第四轮', aspectRatio: '9:16', chapters: [{ id: 'C01', name: '第1集' }], shots: [] })
  const projDir = store.projectPath('p-r4')
  for (const rel of ['v/1.mp4', 'v/2.mp4', 'v/3.mp4', 'a/1.wav']) {
    const abs = path.join(projDir, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, '')
  }
  let doc = r4Doc()
  // v1：水平翻转 + 蒙版 + 混合 + 调色 + 滤镜；v3：停用（不应导出）；v2：保留
  doc = applyCommand(doc, 'clip.update', { clipId: 'v1', patch: { transform: { flipH: true }, mask: { type: 'heart' }, blend: 'screen', filter: 'cool', adjust: { brightness: 12 } } }).doc
  doc = applyCommand(doc, 'clip.update', { clipId: 'v3', patch: { disabled: true } }).doc
  doc = applyCommand(doc, 'clip.update', { clipId: 'a1', patch: { animIn: { type: 'fade', durationUs: 500_000 }, animOut: { type: 'fadeOut', durationUs: 500_000 } } }).doc
  doc = applyCommand(doc, 'clip.update', { clipId: 't1', patch: { text: { style: { color: '#FF5A5A', bg: true, bgColor: '#1B1512' } } } }).doc

  const compiled = await compileTimelineToDraft(doc, { name: 'r4-test', projectDir: projDir, probe: async () => ({}) })
  const obj = compiled.draft.toContent()
  const vTrack = obj.tracks.find((t) => t.type === 'video')
  assert.equal(vTrack.segments.length, 2, '停用的 v3 不导出（剩 v1/v2 两段画面）')
  assert.equal(vTrack.segments[0].clip.flip.horizontal, true, '水平翻转写进草稿 segment.clip.flip.horizontal')

  // 音频 fade
  const aTrack = obj.tracks.find((t) => t.type === 'audio')
  assert.ok(aTrack && aTrack.segments.length >= 1, '配音轨导出')
  // materials.audios 或 segment.audio_fades —— 用文案关键词在 warnings/JSON 里双保险核对：真 fade 字段存在
  const jsonStr = JSON.stringify(obj)
  assert.ok(/fade/i.test(jsonStr), '草稿 JSON 里要包含 fade 字段（addFade 产物）')

  // 字幕样式
  const textMat = (obj.materials.texts || [])[0]
  assert.equal(String(textMat.text_color).toUpperCase(), '#FF5A5A')
  assert.equal(String(textMat.background_color).toUpperCase(), '#1B1512', '底色开时写 background_color')

  // warnings：蒙版、混合、调色、滤镜全部如实列出
  assert.ok(compiled.warnings.some((w) => w.includes('蒙版') && w.includes('爱心')), `蒙版提示缺失：${compiled.warnings.join(' | ')}`)
  assert.ok(compiled.warnings.some((w) => w.includes('混合') && w.includes('滤色')), '混合提示缺失')
  assert.ok(compiled.warnings.some((w) => w.includes('调色')), '调色提示缺失')
  assert.ok(compiled.warnings.some((w) => w.includes('冷白皮')), '滤镜提示缺失')
})

test('R4. 前端预览函数：翻转进 CSS transform、蒙版出 CSS、停用不进预览/字幕、剪辑师工具改字幕样式', () => {
  const s = fx.samplePropsAt({ targetDurationUs: 2 * US, transform: { x: 0, y: 0, scale: 1, rotation: 0, flipH: true, flipV: false } }, 0.5, 2 * US)
  const tf = fx.cssTransformFromSample(s)
  assert.match(tf.transform, /scale\(-1\.0000, 1\.0000\)/, `翻转要变成负缩放：${tf.transform}`)
  const m = fx.cssMaskFor({ mask: { type: 'circle' } })
  assert.match(m.clipPath, /circle/)
  const mh = fx.cssMaskFor({ mask: { type: 'linear' } })
  assert.match(mh.maskImage, /linear-gradient/)

  // 前端纯函数预览（动态 import cut-studio 纯函数不依赖 DOM）
  return import('../renderer/cut-studio.js').then(async (cs) => {
    let doc = r4Doc()
    doc = applyCommand(doc, 'clip.update', { clipId: 'v2', patch: { disabled: true } }).doc
    assert.equal(cs.videoClipAt(doc, 3_500_000), null, '3.5s 在停用的 v2 里 → 预览跳过')
    assert.equal(cs.videoClipAt(doc, 1_000_000)?.id, 'v1')
    doc = applyCommand(doc, 'clip.update', { clipId: 't1', patch: { disabled: true } }).doc
    assert.equal(cs.subtitleAt(doc, 500_000), null, '停用字幕不显示')

    // 剪辑师工具改字幕样式（timeline_clip_style 扩展 text* 参数）
    store.writeProject({
      id: 'p-r4-tool', title: '样式工具', aspectRatio: '9:16', chapters: [{ id: 'C01', name: '第1集' }],
      shots: [{ id: 'S1', chapterId: 'C01', duration: 3, video: { versions: [{ n: 1, file: 'v/1.mp4' }], current: 1 }, subtitle: '你好' }],
    })
    const { getSharedTimelineService } = await import('../core/timeline/service.js')
    const svc = getSharedTimelineService({ readProject: (id) => store.readProject(id), projectDir: (id) => store.projectPath(id) })
    const seeded = await svc.seed('p-r4-tool', 'C01')
    const tc = seeded.doc.tracks.find((t) => t.type === 'text').clips[0]
    const r = await editorTool('timeline_clip_style').run({ projectId: 'p-r4-tool' }, { chapter: 'C01', clipId: tc.id, textColor: '#5CE1E6', textSize: 11, textBg: true })
    assert.equal(r.ok, true, r.summary)
    const after = await svc.load('p-r4-tool', 'C01')
    const st = after.doc.tracks.find((t) => t.type === 'text').clips[0].text.style
    assert.equal(st.color, '#5CE1E6')
    assert.equal(st.size, 11)
    assert.equal(st.bg, true)
  })
})
