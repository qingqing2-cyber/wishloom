/**
 * 剪辑师 Agent · 剪辑工作台时间线工具（2026-12-25）
 *
 * 这一组工具直接操作「剪辑工作台」的时间线（与界面共用同一个 TimelineService 单例、
 * 同一条命令总线 dispatch，actor 固定为 'agent' —— 界面会据此高亮和写操作日志）。
 *
 * 参数约定：对模型一律**秒**（start / duration / at / sourceIn），进命令前转整数微秒。
 * kind 分档：
 *   read  —— timeline_read（看一眼，不问）
 *   edit  —— 所有可逆编辑（直接执行、进撤销栈、界面可一键回退；不再停下来等确认）
 *   plan  —— timeline_seed（整章重铺会覆盖现有时间线，必须确认）
 */

import { readProject, projectPath } from '../store.js'
import { getSharedTimelineService } from '../timeline/service.js'

const US = 1_000_000
const ok = (summary, extra = {}) => ({ ok: true, summary, ...extra })
const bad = (summary, extra = {}) => ({ ok: false, summary, ...extra })

const secToUs = (v) => {
  if (v === undefined || v === null || v === '') return undefined
  const n = Number(v)
  return Number.isFinite(n) ? Math.round(n * US) : undefined
}

const fmtSec = (us) => {
  const s = Math.max(0, (Number(us) || 0) / US)
  const m = Math.floor(s / 60)
  const r = s - m * 60
  return m > 0 ? `${m}:${r.toFixed(2).padStart(5, '0')}` : `${r.toFixed(2)}s`
}

function svc() {
  // 与 main-timeline.js 里 installTimelineHandlers 默认拿到的是同一个单例
  return getSharedTimelineService({ readProject: (id) => readProject(id), projectDir: (id) => projectPath(id) })
}

function pickChapterId(project, key) {
  const chs = project?.chapters ?? []
  const k = String(key || '').trim()
  if (k) {
    const c = chs.find((x) => x.id === k || x.name === k || String(x.name || '').includes(k))
    if (c) return c.id
    return k
  }
  return project?.editor?.chapterId || chs[0]?.id || ''
}

function ctxOf(projectId, args) {
  let project
  try {
    project = readProject(projectId)
  } catch (e) {
    return { error: `读不到项目：${e?.message || e}` }
  }
  const chapterId = pickChapterId(project, args?.chapter)
  if (!chapterId) return { error: '这个项目还没有章节，先建一章再剪' }
  return { projectId, chapterId, project }
}

function okOrBad(result, fallback) {
  if (!result || result.ok === false) {
    return bad(`没改成：${result?.error || '未知原因'}`, { code: result?.code || '', revision: result?.revision })
  }
  return ok(`${result.summary || fallback || '好了'}（版本 ${result.revision}）`, {
    revision: result.revision,
    changedClipIds: result.changedClipIds || [],
    canUndo: result.canUndo,
  })
}

async function runCmd(ctx, a, command, args, fallback) {
  const c = ctxOf(ctx.projectId, a)
  if (c.error) return bad(c.error)
  const r = await svc().dispatch({ projectId: ctx.projectId, chapterId: c.chapterId, command, args, actor: 'agent' })
  return okOrBad(r, fallback)
}

function clipsOf(doc) {
  let n = 0
  for (const t of doc?.tracks || []) n += (t.clips || []).length
  return n
}

function timelineSummary(data) {
  if (!data?.exists || !data.doc) {
    return '这一章还没有时间线（还没铺轨）。可以让用户在剪辑工作台点「一键生成剪辑草稿」，或你调 timeline_seed 按分镜铺轨（会停下来等用户点头）。'
  }
  const doc = data.doc
  let total = 0
  for (const t of doc.tracks || []) for (const c of t.clips || []) total = Math.max(total, (Number(c.targetStartUs) || 0) + (Number(c.targetDurationUs) || 0))
  const lines = [
    `剪辑工作台时间线 · 版本 ${data.revision} · 画幅 ${doc.width}×${doc.height} · 总时长 ${fmtSec(total)} · ${clipsOf(doc)} 个片段 · 可撤销：${data.canUndo ? '是' : '否'}`,
  ]
  for (const tr of doc.tracks || []) {
    const n = (tr.clips || []).length
    lines.push(`${tr.id} ${tr.name || ''}（${tr.type}${tr.locked ? '·已锁定' : ''}）${n ? ` · ${n} 段` : ' · 空'}`)
    for (const c of tr.clips || []) {
      const st = fmtSec(c.targetStartUs)
      const dur = fmtSec(c.targetDurationUs)
      const label = c.kind === 'text'
        ? `字幕「${String(c.text?.content || '').slice(0, 24)}」`
        : `${c.name || c.material?.file || ''}${c.kind === 'audio' ? '（音频）' : ''}`
      const extra = Number(c.speed) && Number(c.speed) !== 1 ? ` · ${c.speed}×` : ''
      lines.push(`  - [${c.id}] ${st} 起 · 长 ${dur} · ${label}${extra}`)
    }
  }
  return lines.join('\n')
}

// ------------------------------------------------------------------ 工具表

export const TIMELINE_TOOLS = [
  {
    name: 'timeline_read',
    kind: 'read',
    label: '看剪辑工作台的时间线',
    desc:
      '读当前章剪辑工作台的时间线：每条轨 + 每个片段的 clipId、起点、时长、字幕文本/素材名、倍速。' +
      '凡是要改时间线，先调它拿真实的 clipId，不要凭空编 id。',
    params: { chapter: '章节 id 或名字（可省，默认当前剪辑章）' },
    run: async (ctx, a) => {
      const c = ctxOf(ctx.projectId, a)
      if (c.error) return bad(c.error)
      const data = await svc().load(c.projectId, c.chapterId)
      return ok(timelineSummary(data), {
        exists: Boolean(data?.exists),
        revision: data?.revision || 0,
        canUndo: Boolean(data?.canUndo),
        canRedo: Boolean(data?.canRedo),
      })
    },
  },
  {
    name: 'timeline_seed',
    kind: 'plan',
    label: '按分镜一键铺轨（覆盖现有时间线）',
    desc:
      '按当前章有视频的镜头（镜号数字序）铺 V1 主轨，配音进 A1，台词按句切进 T1 字幕轨。' +
      '会**覆盖**剪辑工作台现有的时间线（旧版本进撤销栈可撤回一次）。人已经手工剪过就别用；只在新章/要整章重来时用。',
    params: { chapter: '章节 id 或名字（可省）' },
    run: async (ctx, a) => {
      const c = ctxOf(ctx.projectId, a)
      if (c.error) return bad(c.error)
      try {
        const r = await svc().seed(c.projectId, c.chapterId, { overwrite: true, actor: 'agent' })
        if (!r || r.ok === false) return bad(`没铺成：${r?.error || '未知原因'}`)
        return ok(`${r.summary || '已铺轨'}（版本 ${r.revision}）`, { revision: r.revision, seeded: Boolean(r.seeded) })
      } catch (e) {
        return bad(`没铺成：${e?.message || e}`)
      }
    },
  },
  {
    name: 'timeline_clip_add',
    kind: 'edit',
    label: '加片段到时间线',
    desc:
      '把一个镜头 / 音频 / 字幕片段加到时间线指定轨道（不填轨道按类型自动挑）。' +
      '给 shotId 会自动找这一镜的视频/配音素材与时长；start 不填默认接在该轨末尾。时间参数单位都是秒。',
    params: {
      shotId: '镜号（如 EP01-S03），有它就自动带出素材和时长',
      track: '轨道 id（V1 / V2 / A1 / T1 …），可省',
      file: '素材相对路径（没有 shotId 时用）',
      kind: 'video / audio / text / image（可省）',
      start: '起点（秒，可省：接在轨道末尾）',
      duration: '时长（秒，可省）',
      sourceIn: '源入点（秒，可省，默认 0）',
      text: '字幕文本（kind=text 时必填）',
      chapter: '章节（可省）',
    },
    run: async (ctx, a) =>
      runCmd(ctx, a, 'clip.add', {
        trackId: a.track || undefined,
        shotId: a.shotId || undefined,
        file: a.file || undefined,
        kind: a.kind || undefined,
        startUs: secToUs(a.start),
        durationUs: secToUs(a.duration),
        sourceInUs: secToUs(a.sourceIn) ?? 0,
        text: a.text,
      }),
  },
  {
    name: 'timeline_clip_remove',
    kind: 'edit',
    label: '删除时间线片段',
    desc: '删掉一个片段（按 clipId，先在 timeline_read 里查）。ripple=true 时同轨后面的片段整体前移补齐空档。',
    params: { clipId: '片段 id（必填）', ripple: 'true/false（可省）', chapter: '章节（可省）' },
    run: async (ctx, a) => runCmd(ctx, a, 'clip.remove', { clipId: String(a.clipId || ''), ripple: Boolean(a.ripple) }),
  },
  {
    name: 'timeline_clip_move',
    kind: 'edit',
    label: '移动时间线片段',
    desc: '把片段挪到新的起点（秒）或另一条兼容的轨道（track）。',
    params: { clipId: '片段 id（必填）', start: '新起点（秒，必填）', track: '目标轨道 id（可省）', chapter: '章节（可省）' },
    run: async (ctx, a) =>
      runCmd(ctx, a, 'clip.move', { clipId: String(a.clipId || ''), startUs: secToUs(a.start), toTrackId: a.track || undefined }),
  },
  {
    name: 'timeline_clip_split',
    kind: 'edit',
    label: '在某个时间点分割片段',
    desc: '把 clipId 对应的片段在 at（成片时间，秒）切成两半；两端各至少留 0.1 秒。',
    params: { clipId: '片段 id（必填）', at: '成片时间点（秒，必填）', chapter: '章节（可省）' },
    run: async (ctx, a) => {
      const atUs = secToUs(a.at)
      if (atUs === undefined) return bad('要给 at（分割点，单位秒）')
      return runCmd(ctx, a, 'clip.split', { clipId: String(a.clipId || ''), atUs })
    },
  },
  {
    name: 'timeline_clip_trim',
    kind: 'edit',
    label: '修剪片段（改入点 / 时长）',
    desc:
      '改片段的起点、时长或源入点（都是秒）。只给 start：左边缘裁掉/延伸（右边缘不动）；只给 duration：改成片时长；只给 sourceIn：改素材内起点。' +
      '不能超出素材本身长度，片段至少 0.1 秒。',
    params: { clipId: '片段 id（必填）', start: '新的起点（秒，可省）', duration: '新的时长（秒，可省）', sourceIn: '素材内入点（秒，可省）', ripple: 'true/false（可省）', chapter: '章节（可省）' },
    run: async (ctx, a) =>
      runCmd(ctx, a, 'clip.trim', {
        clipId: String(a.clipId || ''),
        startUs: secToUs(a.start),
        durationUs: secToUs(a.duration),
        sourceInUs: secToUs(a.sourceIn),
        ripple: Boolean(a.ripple),
      }),
  },
  {
    name: 'timeline_clip_speed',
    kind: 'edit',
    label: '片段变速',
    desc: '把片段改成 speed 倍速（0.25–4.0）；时长会按源跨度自动重算。',
    params: { clipId: '片段 id（必填）', speed: '倍速（必填，如 1.5）', chapter: '章节（可省）' },
    run: async (ctx, a) => runCmd(ctx, a, 'clip.setSpeed', { clipId: String(a.clipId || ''), speed: Number(a.speed) }),
  },
  {
    name: 'timeline_clip_volume',
    kind: 'edit',
    label: '片段音量',
    desc: '把片段音量设为 volume（0 = 静音，1 = 原音量，最大 2）。',
    params: { clipId: '片段 id（必填）', volume: '音量（必填，0–2）', chapter: '章节（可省）' },
    run: async (ctx, a) => runCmd(ctx, a, 'clip.setVolume', { clipId: String(a.clipId || ''), volume: Number(a.volume) }),
  },
  {
    name: 'timeline_subtitle_add',
    kind: 'edit',
    label: '加一条字幕',
    desc: '在字幕轨（默认 T1）新增一条字幕：start（起点秒）、duration（时长秒，默认 3）、text 必填。',
    params: { start: '起点（秒，必填）', duration: '时长（秒，可省默认 3）', text: '字幕文本（必填）', track: '字幕轨 id（可省）', chapter: '章节（可省）' },
    run: async (ctx, a) => {
      const text = String(a.text ?? '').trim()
      if (!text) return bad('要给字幕文本 text')
      return runCmd(ctx, a, 'subtitle.add', {
        trackId: a.track || undefined,
        startUs: secToUs(a.start) ?? 0,
        durationUs: secToUs(a.duration) ?? 3 * US,
        text,
      })
    },
  },
  {
    name: 'timeline_subtitle_set',
    kind: 'edit',
    label: '改某条字幕的文本',
    desc: '把字幕片段 clipId 的文字改成 text（不能为空）。clipId 从 timeline_read 里查。',
    params: { clipId: '字幕片段 id（必填）', text: '新的字幕文本（必填）', chapter: '章节（可省）' },
    run: async (ctx, a) => runCmd(ctx, a, 'subtitle.setText', { clipId: String(a.clipId || ''), text: String(a.text ?? '').trim() }),
  },
  {
    name: 'timeline_track_add',
    kind: 'edit',
    label: '新增轨道',
    desc: '给时间线加一条轨道：type = video / audio / text，name 可省。',
    params: { type: 'video / audio / text（必填）', name: '轨道名（可省）', chapter: '章节（可省）' },
    run: async (ctx, a) => runCmd(ctx, a, 'track.add', { type: String(a.type || 'video'), name: a.name || undefined }),
  },
  {
    name: 'timeline_track_remove',
    kind: 'edit',
    label: '删除轨道',
    desc: '删掉一条轨道；轨里还有片段时必须带 force=true（界面会高亮这件事）。',
    params: { trackId: '轨道 id（必填）', force: 'true/false（可省；有片段时必须 true）', chapter: '章节（可省）' },
    run: async (ctx, a) => runCmd(ctx, a, 'track.remove', { trackId: String(a.trackId || ''), force: Boolean(a.force) }),
  },
  {
    name: 'timeline_track_clear',
    kind: 'edit',
    label: '清空一条轨道',
    desc: '把某条轨道上的片段全部清掉（一次撤销可整轨恢复）。要整轨重来用它，不要逐条 clip_remove。',
    params: { trackId: '轨道 id（必填）', chapter: '章节（可省）' },
    run: async (ctx, a) => runCmd(ctx, a, 'track.clear', { trackId: String(a.trackId || '') }),
  },
  {
    name: 'timeline_clip_style',
    kind: 'edit',
    label: '改片段样式（动效/滤镜/调色/画面）',
    desc:
      '给时间线片段加「动效/滤镜/调色/画面变换/静音/改名」。参数都是可选的，只传要改的：' +
      'animIn / animOut 入场出场动效（fade 淡入、fromLeft 左滑入、fromRight 右滑入、fromBottom 上滑入、zoomIn 放大入、zoomOut 缩小入、spin 旋入；出场 fadeOut/toLeft/toRight/zoomShrink/sinkOut），可带 durIn/durOut（秒，默认 0.5）；' +
      'motion 持续运镜（none/pushIn 推近/pullOut 拉远/panL 左移/panR 右移）；filter 滤镜（retro 复古胶片可导剪映；cool/warm/mono/vivid/fresh 仅工作台预览）；' +
      'brightness/contrast/saturation/warmth/tint 调色 -50~50；scale 缩放、rotation 旋转角、x/y 位置像素、opacity 不透明度 0~1；muted 片段静音；name 改名；' +
      '字幕片段（kind=text）还能改样式：textColor 文字色 #RRGGBB、textSize 字号 2~30（剪映单位，9≈54px）、textBold 粗体、textStroke 描边、textStrokeColor 描边色、textBg 底色开关、textBgColor 底色、textAlign left/center/right。' +
      '改完可以直接 timeline_export_draft 导出带效果的剪映草稿。',
    params: {
      clipId: '片段 id（必填，先 timeline_read 查）',
      animIn: '入场动效 key 或 none（可省）',
      animOut: '出场动效 key 或 none（可省）',
      durIn: '入场时长秒（可省，默认 0.5）',
      durOut: '出场时长秒（可省，默认 0.5）',
      motion: '运镜 none/pushIn/pullOut/panL/panR（可省）',
      filter: '滤镜 none/retro/cool/warm/mono/vivid/fresh（可省）',
      brightness: '亮度 -50~50（可省）',
      contrast: '对比度 -50~50（可省）',
      saturation: '饱和度 -50~50（可省）',
      warmth: '色温 -50~50（可省）',
      tint: '色调 -50~50（可省）',
      scale: '缩放倍数 0.2~5（可省）',
      rotation: '旋转角度 -180~180（可省）',
      x: '位置 X 像素（可省）',
      y: '位置 Y 像素（可省）',
      opacity: '不透明度 0~1（可省）',
      muted: 'true/false 片段静音（可省）',
      name: '片段改名（可省）',
      textColor: '字幕文字色 #RRGGBB（仅字幕片段，可省）',
      textSize: '字幕字号 2~30（剪映单位，9≈54px，可省）',
      textBold: 'true/false 字幕粗体（可省）',
      textStroke: 'true/false 字幕描边（可省）',
      textStrokeColor: '字幕描边色 #RRGGBB（可省）',
      textBg: 'true/false 字幕底色开关（可省）',
      textBgColor: '字幕底色 #RRGGBB（可省）',
      textAlign: 'left/center/right 字幕对齐（可省）',
      chapter: '章节（可省）',
    },
    run: async (ctx, a) => {
      const patch = {}
      const num = (v) => (v === undefined || v === null || v === '' ? undefined : Number(v))
      if (a.animIn !== undefined) patch.animIn = a.animIn === 'none' ? null : { type: String(a.animIn), durationUs: Math.round((num(a.durIn) ?? 0.5) * US) }
      if (a.animOut !== undefined) patch.animOut = a.animOut === 'none' ? null : { type: String(a.animOut), durationUs: Math.round((num(a.durOut) ?? 0.5) * US) }
      if (a.motion !== undefined) patch.motion = String(a.motion || 'none')
      if (a.filter !== undefined) patch.filter = String(a.filter || 'none')
      const adj = {}
      for (const k of ['brightness', 'contrast', 'saturation', 'warmth', 'tint']) {
        if (a[k] !== undefined) adj[k] = Number(a[k])
      }
      if (Object.keys(adj).length) patch.adjust = adj
      const tf = {}
      for (const k of ['scale', 'rotation', 'x', 'y']) if (a[k] !== undefined) tf[k] = Number(a[k])
      if (Object.keys(tf).length) patch.transform = tf
      if (a.opacity !== undefined) patch.opacity = Number(a.opacity)
      if (a.muted !== undefined) patch.muted = Boolean(a.muted)
      if (a.name !== undefined) patch.name = String(a.name)
      const tStyle = {}
      if (a.textColor !== undefined) tStyle.color = String(a.textColor)
      if (a.textSize !== undefined) tStyle.size = Number(a.textSize)
      if (a.textBold !== undefined) tStyle.bold = Boolean(a.textBold)
      if (a.textStroke !== undefined) tStyle.stroke = Boolean(a.textStroke)
      if (a.textStrokeColor !== undefined) tStyle.strokeColor = String(a.textStrokeColor)
      if (a.textBg !== undefined) tStyle.bg = Boolean(a.textBg)
      if (a.textBgColor !== undefined) tStyle.bgColor = String(a.textBgColor)
      if (a.textAlign !== undefined) tStyle.align = String(a.textAlign)
      if (Object.keys(tStyle).length) patch.text = { style: tStyle }
      if (!Object.keys(patch).length) return bad('没有要改的内容（至少给一个样式参数，如 animIn/filter/motion/scale/textColor）')
      return runCmd(ctx, a, 'clip.update', { clipId: String(a.clipId || ''), patch })
    },
  },
  {
    name: 'timeline_transition',
    kind: 'edit',
    label: '加/改转场',
    desc:
      '给片段与下一段之间加转场：type = fade 叠化 / black 闪黑 / push 推近 / slide 滑动 / page 翻页 / none 硬切（清除）。' +
      '只作用于主轨相邻片段；导出剪映草稿时映射成剪映真实转场卡。all=true 时统一刷到全部相邻交界（一次撤销）。',
    params: {
      clipId: '片段 id（给 type 且 all 不为 true 时用）',
      type: 'fade / black / push / slide / page / none',
      duration: '转场时长秒（可省，默认 0.4）',
      all: 'true = 应用到所有轨的所有相邻片段（可省）',
      chapter: '章节（可省）',
    },
    run: async (ctx, a) => {
      const type = String(a.type || 'none')
      const durationUs = Math.round((Number(a.duration) > 0 ? Number(a.duration) : 0.4) * US)
      if (a.all) return runCmd(ctx, a, 'transition.applyAll', { type, durationUs })
      if (!a.clipId) return bad('要给 clipId，或传 all=true 应用到全部相邻交界')
      return runCmd(ctx, a, 'clip.update', { clipId: String(a.clipId), patch: { transitionAfter: type === 'none' ? null : { type, durationUs } } })
    },
  },
  {
    name: 'timeline_export_draft',
    kind: 'gen',
    label: '导出剪映草稿（带转场/动效/字幕样式）',
    desc:
      '把剪辑台当前时间线导出成剪映草稿：字幕样式、音量变速、位置缩放旋转、入场出场动效与运镜（写成剪映原生关键帧）、' +
      '转场（真实剪映转场卡）、可导出滤镜都会写进去；调色与「仅预览」滤镜会在返回的 warnings 里如实说明没写。' +
      '这是要花时间写盘的大动作，调用前先跟用户确认。导出后让用户重开剪映查看。',
    params: { chapter: '章节（可省）', name: '草稿名（可省）' },
    run: async (ctx, a) => {
      const c = ctxOf(ctx.projectId, a)
      if (c.error) return bad(c.error)
      const { exportTimelineDraft } = await import('../timeline/to-draft.js')
      const r = await exportTimelineDraft(ctx.projectId, c.chapterId, a.name ? { name: String(a.name) } : {})
      if (!r.ok) return bad(r.error || '导出失败')
      return ok(r.summary || '已导出剪映草稿', { dir: r.dir, name: r.name, warnings: r.warnings || [], seconds: r.seconds })
    },
  },
  {
    name: 'timeline_track_update',
    kind: 'edit',
    label: '改轨道设置（锁定 / 静音 / 隐藏 / 改名）',
    desc: '改轨道属性：locked（锁住后这一轨不能编辑）、muted、hidden、name。',
    params: { trackId: '轨道 id（必填）', locked: 'true/false（可省）', muted: 'true/false（可省）', hidden: 'true/false（可省）', name: '新名字（可省）', chapter: '章节（可省）' },
    run: async (ctx, a) =>
      runCmd(ctx, a, 'track.update', {
        trackId: String(a.trackId || ''),
        ...(a.locked !== undefined ? { locked: Boolean(a.locked) } : {}),
        ...(a.muted !== undefined ? { muted: Boolean(a.muted) } : {}),
        ...(a.hidden !== undefined ? { hidden: Boolean(a.hidden) } : {}),
        ...(a.name !== undefined ? { name: String(a.name) } : {}),
      }),
  },
  {
    name: 'timeline_undo',
    kind: 'edit',
    label: '撤销上一步时间线修改',
    desc: '撤销最近一次时间线改动（含你刚才的操作）。',
    params: { chapter: '章节（可省）' },
    run: async (ctx, a) => runCmd(ctx, a, 'history.undo', {}),
  },
  {
    name: 'timeline_redo',
    kind: 'edit',
    label: '重做被撤销的时间线修改',
    desc: '重新做回上一次被撤销的修改。',
    params: { chapter: '章节（可省）' },
    run: async (ctx, a) => runCmd(ctx, a, 'history.redo', {}),
  },
]
