/**
 * 剪辑工作台 · Timeline 数据模型与纯函数命令（2026-12-25）
 *
 * 设计定稿（用户拍板）：
 *   - 唯一真相 = TimelineDoc（Track → Clip），时间一律**整数微秒（µs）**；
 *   - 本文件只做纯数据变换：`applyCommand(doc, command, args, ctx)` 绝不改传入的 doc，
 *     成功返回新 doc + changedClipIds + summary，失败抛 TimelineError（由 service 捕获并保留原状态）；
 *   - 现有 EDL（core/concat/edl.js）保留为「排剪计划层」，不直接充当多轨时间线；
 *   - 剪映草稿（core/jianying）在 P1 作为导出/导入适配层。
 *
 * 单位约定（记住别混）：
 *   targetStartUs / targetDurationUs / sourceInUs  = 微秒（整数）
 *   speed = 倍速（成片时长 = 源跨度 / speed）
 *   volume = 0–2（1 = 原音量）
 */

export const TIMELINE_VERSION = 1
export const US = 1_000_000
/** 片段最短 0.1 秒（比 EDL 的 0.8s 宽松：精确到帧的切口不能被模型层硬挡） */
export const MIN_CLIP_US = 100_000
export const MAX_UNDO = 60

/**
 * 字幕默认样式（2026-12-25 第三轮）：剪映单位（size=9 ≈ 54px 竖屏），
 * 模型 / 工作台预览 / 剪映草稿编译器（to-draft.js）三处共用同一份默认值。
 */
export const DEFAULT_TEXT_STYLE = Object.freeze({
  size: 9,
  color: '#FFFFFF',
  bold: true,
  stroke: true,
  strokeColor: '#000000',
  bg: false,
  bgColor: '#000000',
  align: 'center',
})
export const TEXT_STYLE_KEYS = ['size', 'color', 'bold', 'stroke', 'strokeColor', 'bg', 'bgColor', 'align']
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/

/**
 * 合并 / 校正字幕样式。strict=true 时非法值抛 TimelineError（clip.update 用），
 * 否则静默把非法字段修正回默认（旧数据 / 铺轨 / clip.add 容错用）。
 */
export function normalizeTextStyle(base, incoming, strict = false) {
  const raw = { ...DEFAULT_TEXT_STYLE, ...(base && typeof base === 'object' ? base : {}) }
  if (incoming !== undefined && incoming !== null) {
    if (typeof incoming !== 'object' || Array.isArray(incoming)) {
      if (strict) throw new TimelineError('字幕样式 style 要是对象（可含 size/color/bold/stroke/strokeColor/bg/bgColor/align）')
    } else {
      for (const k of Object.keys(incoming)) {
        if (!TEXT_STYLE_KEYS.includes(k)) {
          if (strict) throw new TimelineError(`字幕样式不支持的字段：${k}（允许：${TEXT_STYLE_KEYS.join(', ')}）`)
          continue
        }
        if (incoming[k] !== undefined) raw[k] = incoming[k]
      }
    }
  }
  const size = Number(raw.size)
  if (!Number.isFinite(size) || size < 2 || size > 30) {
    if (strict) throw new TimelineError('字幕字号要在 2–30 之间（剪映单位，9 ≈ 54px）')
    raw.size = DEFAULT_TEXT_STYLE.size
  } else raw.size = Math.round(size * 10) / 10
  for (const k of ['color', 'strokeColor', 'bgColor']) {
    const v = String(raw[k] ?? '').toUpperCase()
    if (!HEX_COLOR.test(v)) {
      if (strict) throw new TimelineError(`字幕颜色 ${k} 要是 #RRGGBB（例如 #FFFFFF）`)
      raw[k] = DEFAULT_TEXT_STYLE[k]
    } else raw[k] = v
  }
  raw.bold = Boolean(raw.bold)
  raw.stroke = Boolean(raw.stroke)
  raw.bg = Boolean(raw.bg)
  raw.align = raw.align === 'left' || raw.align === 'right' ? raw.align : 'center'
  return {
    size: raw.size,
    color: raw.color,
    bold: raw.bold,
    stroke: raw.stroke,
    strokeColor: raw.strokeColor,
    bg: raw.bg,
    bgColor: raw.bgColor,
    align: raw.align,
  }
}

import {
  ANIM_IN_PRESETS, ANIM_OUT_PRESETS, MOTION_PRESETS, TRANSITION_PRESETS, FILTER_PRESETS, ADJUST_FIELDS,
  BLEND_MODES, MASK_PRESETS,
  isValidAnimIn, isValidAnimOut, isValidMotion, isValidTransition, isValidFilter, isValidBlend, isValidMask, presetLabel,
} from './effects.js'

export class TimelineError extends Error {
  constructor(message, code = 'BAD_COMMAND') {
    super(message)
    this.name = 'TimelineError'
    this.code = code
  }
}

const TRACK_TYPES = ['video', 'audio', 'text']

const roundUs = (n) => Math.round(Number(n) || 0)

/** 不依赖 planner.js 的三个纯小函数（规则与 planner.js:68-90 保持一致）。 */
function shotSecondsLocal(shot) {
  const d = Number(shot?.duration)
  if (Number.isFinite(d) && d > 0) return d
  const alt = Number(shot?.durations?.length ? shot.durations[0] : 0)
  return Number.isFinite(alt) && alt > 0 ? alt : 0
}

function currentVideoRelLocal(shot, preferHq = true) {
  const pick = (card) => {
    if (!card?.versions?.length) return ''
    const v = card.versions.find((x) => x.n === card.current) || card.versions.at(-1)
    return v?.file || ''
  }
  return (preferHq ? pick(shot?.videoHq) : '') || pick(shot?.video)
}

function currentAudioLocal(shot) {
  const card = shot?.audio
  if (!card?.versions?.length) return ''
  const v = card.versions.find((x) => x.n === card.current) || card.versions.at(-1)
  return v?.file || ''
}

function subtitleTextLocal(shot) {
  const t = String(shot?.subtitle || '').trim()
  if (t) return t
  return (shot?.lines ?? []).map((l) => l?.text).filter(Boolean).join(' ')
}

function canvasForLocal(project) {
  const w = Number(project?.width) || 0
  const h = Number(project?.height) || 0
  if (w > 0 && h > 0) return { width: w, height: h }
  switch (String(project?.aspectRatio || '9:16')) {
    case '16:9': return { width: 1920, height: 1080 }
    case '1:1': return { width: 1080, height: 1080 }
    case '4:3': return { width: 1440, height: 1080 }
    case '3:4': return { width: 1080, height: 1440 }
    default: return { width: 1080, height: 1920 }
  }
}

export function defaultTracks() {
  return [
    { id: 'V1', type: 'video', name: '主视频', locked: false, muted: false, hidden: false, clips: [] },
    { id: 'V2', type: 'video', name: '叠加', locked: false, muted: false, hidden: false, clips: [] },
    { id: 'T1', type: 'text', name: '字幕', locked: false, muted: false, hidden: false, clips: [] },
    { id: 'A1', type: 'audio', name: '配音', locked: false, muted: false, hidden: false, clips: [] },
    { id: 'A2', type: 'audio', name: '音乐', locked: false, muted: false, hidden: false, clips: [] },
  ]
}

export function createEmptyTimeline({ projectId, chapterId, width = 1080, height = 1920, fps = 30 } = {}) {
  return {
    version: TIMELINE_VERSION,
    projectId: String(projectId || ''),
    chapterId: String(chapterId || ''),
    width: Number(width) || 1080,
    height: Number(height) || 1920,
    fps: Number(fps) || 30,
    revision: 0,
    updatedAt: new Date().toISOString(),
    notes: '',
    tracks: defaultTracks(),
  }
}

/** 整份工程的总时长（所有轨可见/不可见都算占位长度，取最大结束点）。 */
export function timelineDurationUs(doc) {
  let max = 0
  for (const t of doc?.tracks || []) {
    for (const c of t.clips || []) {
      const end = roundUs(c.targetStartUs) + roundUs(c.targetDurationUs)
      if (end > max) max = end
    }
  }
  return max
}

export function clipDurationUs(clip) {
  return roundUs(clip?.targetDurationUs)
}

export function formatTimecode(us) {
  const ms = Math.max(0, Math.round(roundUs(us) / 1000))
  const m = Math.floor(ms / 60000)
  const s = Math.floor((ms % 60000) / 1000)
  const cs = Math.floor((ms % 1000) / 10)
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`
}

/**
 * 从项目真实资产铺一份初始时间线（「一键生成剪辑草稿」的数据来源）：
 *   V1：chapterShots 同规则（有视频的镜，按镜号 S 数字排序）顺序拼接；
 *   A1（配音轨）：有 currentAudio 的镜在对应 V1 起点铺配音；
 *   T1（字幕轨）：用 core/subtitles.js 的 splitCues 按句切（绝对秒），没有 cue 时按整镜字幕兜底。
 * 纯数据，不写盘（落盘由 service.seed 负责）。
 */
export async function seedFromProject(project, chapterId, opts = {}) {
  const ch = String(chapterId || '')
  const size = canvasForLocal(project)
  const doc = createEmptyTimeline({ projectId: project?.id || '', chapterId: ch, ...size })
  doc.notes = '从当前剧集/章节一键生成剪辑草稿'

  const { splitCues } = await import('../subtitles.js')
  const allShots = Array.isArray(project?.shots) ? project.shots : []
  const withVideo = allShots
    .filter((s) => (s.chapterId || ch) === ch && currentVideoRelLocal(s))
    .sort((a, b) => {
      const na = Number(String(a.id).match(/S(\d+)/)?.[1] ?? 0)
      const nb = Number(String(b.id).match(/S(\d+)/)?.[1] ?? 0)
      return na - nb || String(a.id).localeCompare(String(b.id))
    })

  const v1 = doc.tracks.find((t) => t.id === 'V1')
  const t1 = doc.tracks.find((t) => t.type === 'text')
  const aVoice = doc.tracks.find((t) => t.type === 'audio')

  let cursorUs = 0
  for (const s of withVideo) {
    const sec = shotSecondsLocal(s) || 3
    const durUs = Math.max(MIN_CLIP_US, roundUs(sec * US))
    const file = currentVideoRelLocal(s)
    v1.clips.push({
      id: `v_${s.id}`,
      trackId: v1.id,
      kind: 'video',
      name: String(s.id),
      material: { shotId: String(s.id), file, sourceDurationUs: durUs },
      sourceInUs: 0,
      targetStartUs: cursorUs,
      targetDurationUs: durUs,
      speed: 1,
      volume: 1,
      muted: false,
      opacity: 1,
      transform: { x: 0, y: 0, scale: 1, rotation: 0, flipH: false, flipV: false },
      transitionAfter: null,
      motion: 'none',
      filter: null,
      adjust: null,
      blend: null,
      mask: null,
      disabled: false,
      animIn: null,
      animOut: null,
      text: null,
    })

    const audioFile = currentAudioLocal(s)
    if (audioFile && aVoice) {
      aVoice.clips.push({
        id: `a_${s.id}`,
        trackId: aVoice.id,
        kind: 'audio',
        name: `${s.id} 配音`,
        material: { shotId: String(s.id), file: audioFile, sourceDurationUs: durUs },
        sourceInUs: 0,
        targetStartUs: cursorUs,
        targetDurationUs: durUs,
        speed: 1,
        volume: 1,
        transitionAfter: null,
        text: null,
      })
    }

    if (t1) {
      let cues = []
      try {
        cues = splitCues(s, { mode: 'sentence', offset: cursorUs / US }) || []
      } catch { /* 切句失败走整镜兜底 */ }
      cues = cues.filter((c) => String(c?.text || '').trim() && Number(c.end) > Number(c.start))
      if (!cues.length) {
        const fallback = subtitleTextLocal(s)
        if (fallback) cues = [{ start: cursorUs / US, end: (cursorUs + durUs) / US, text: fallback }]
      }
      for (const [k, c] of cues.entries()) {
        const stUs = Math.max(cursorUs, roundUs(Number(c.start) * US))
        let enUs = Math.min(cursorUs + durUs, roundUs(Number(c.end) * US))
        if (enUs <= stUs) enUs = stUs + Math.min(durUs, US)
        t1.clips.push({
          id: `t_${s.id}_${k}`,
          trackId: t1.id,
          kind: 'text',
          name: String(c.text).slice(0, 18),
          material: { shotId: String(s.id), file: '', sourceDurationUs: 0 },
          sourceInUs: 0,
          targetStartUs: stUs,
          targetDurationUs: Math.max(MIN_CLIP_US, enUs - stUs),
          speed: 1,
          volume: 1,
          transitionAfter: null,
          text: { content: String(c.text).trim(), style: { ...DEFAULT_TEXT_STYLE } },
        })
      }
    }
    cursorUs += durUs
  }

  // 可选 BGM（外部明确指定文件才铺，不乱猜）
  if (opts.bgmFile) {
    const a2 = doc.tracks.find((t) => t.id === 'A2') || doc.tracks.find((t) => t.type === 'audio')
    const total = Math.max(timelineDurationUs(doc), US)
    a2.clips.push({
      id: `bgm_${Date.now().toString(36)}`,
      trackId: a2.id,
      kind: 'audio',
      name: String(opts.bgmName || '背景音乐'),
      material: { shotId: null, file: String(opts.bgmFile), sourceDurationUs: total },
      sourceInUs: 0,
      targetStartUs: 0,
      targetDurationUs: total,
      speed: 1,
      volume: 0.3,
      muted: false,
      opacity: 1,
      transform: { x: 0, y: 0, scale: 1, rotation: 0, flipH: false, flipV: false },
      transitionAfter: null,
      motion: 'none',
      filter: null,
      adjust: null,
      blend: null,
      mask: null,
      disabled: false,
      animIn: null,
      animOut: null,
      text: null,
    })
  }

  doc.updatedAt = new Date().toISOString()
  return doc
}

// ------------------------------------------------------------------ 内部工具

function trackByIdOrThrow(doc, trackId) {
  const id = String(trackId || '').trim()
  const t = (doc.tracks || []).find((x) => x.id === id)
  if (!t) throw new TimelineError(`找不到轨道：${trackId || '（空）'}（可用轨道：${doc.tracks.map((x) => x.id).join('、')}）`, 'TRACK_NOT_FOUND')
  return t
}

function clipLocOrThrow(doc, clipId) {
  const id = String(clipId || '').trim()
  for (const t of doc.tracks || []) {
    const idx = (t.clips || []).findIndex((c) => c.id === id)
    if (idx >= 0) return { track: t, index: idx, clip: t.clips[idx] }
  }
  throw new TimelineError(`找不到片段：${clipId || '（空）'}（先调 timeline_read 看真实的 clipId）`, 'CLIP_NOT_FOUND')
}

function assertTrackEditable(track) {
  if (track.locked) throw new TimelineError(`轨道「${track.name || track.id}」已锁定，先解锁再改`, 'TRACK_LOCKED')
}

function assertKindOnTrack(track, kind) {
  if (track.type === 'audio' && kind !== 'audio') {
    throw new TimelineError(`音频轨「${track.id}」只能放音频片段，不能放 ${kind}`, 'TRACK_TYPE_MISMATCH')
  }
  if (track.type === 'text' && kind !== 'text') {
    throw new TimelineError(`字幕轨「${track.id}」只能放字幕片段，不能放 ${kind}`, 'TRACK_TYPE_MISMATCH')
  }
}

function nextTrackId(doc, type) {
  const prefix = type === 'video' ? 'V' : type === 'audio' ? 'A' : 'T'
  const used = new Set(doc.tracks.map((t) => t.id))
  for (let n = 2; n < 999; n++) {
    const id = `${prefix}${n}`
    if (!used.has(id)) return id
  }
  return `${prefix}_${Date.now().toString(36)}`
}

function nextClipId(doc) {
  const used = new Set()
  for (const t of doc.tracks) for (const c of t.clips) used.add(c.id)
  for (let i = 0; i < 10000; i++) {
    const id = `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
    if (!used.has(id)) return id
  }
  return `c_${Math.random().toString(36).slice(2, 12)}`
}

function pickTargetTrack(doc, args, kind) {
  if (args.trackId) return trackByIdOrThrow(doc, args.trackId)
  const preferId = kind === 'text' ? 'T1' : kind === 'audio' ? 'A1' : 'V1'
  const byId = doc.tracks.find((t) => t.id === preferId && t.type !== 'text' ? (kind === 'text' ? t.type === 'text' : true) : t.id === preferId)
  if (byId) {
    try { assertKindOnTrack(byId, kind); return byId } catch { /* 继续按类型找 */ }
  }
  const byType = doc.tracks.find((t) => (kind === 'audio' ? t.type === 'audio' : kind === 'text' ? t.type === 'text' : t.type === 'video'))
  if (byType) return byType
  // 连对应类型的轨道都没有：自动建一条
  const type = kind === 'audio' ? 'audio' : kind === 'text' ? 'text' : 'video'
  const t = { id: nextTrackId(doc, type), type, name: type === 'audio' ? '音频' : type === 'text' ? '字幕' : '视频', locked: false, muted: false, hidden: false, clips: [] }
  doc.tracks.push(t)
  return t
}

function trackEndUs(track) {
  let end = 0
  for (const c of track.clips || []) end = Math.max(end, roundUs(c.targetStartUs) + roundUs(c.targetDurationUs))
  return end
}

// ------------------------------------------------------------------ 命令入口

/**
 * 执行一条命令（纯函数）。返回 { doc, changedClipIds, summary }。
 * ctx: { shotById?: (shotId) => shot|null } —— 给 clip.add 只传 shotId 时解析真实素材路径用。
 */
export function applyCommand(doc, command, args = {}, ctx = {}) {
  if (!doc || !Array.isArray(doc.tracks)) throw new TimelineError('时间线文档格式不对（缺少 tracks）')
  const a = args && typeof args === 'object' ? args : {}
  const next = structuredClone(doc)
  const changed = []
  let summary = ''

  switch (command) {
    case 'track.add': {
      const type = String(a.type || 'video')
      if (!TRACK_TYPES.includes(type)) throw new TimelineError(`轨道类型只能是 video / audio / text，不能是 ${a.type}`)
      const id = a.trackId ? String(a.trackId).trim() : nextTrackId(next, type)
      if (!id || next.tracks.some((t) => t.id === id)) throw new TimelineError(`轨道 id 已存在或为空：${id}`)
      const track = { id, type, name: String(a.name || (type === 'video' ? '视频轨' : type === 'audio' ? '音频轨' : '字幕轨')), locked: false, muted: false, hidden: false, clips: [] }
      const idx = Number.isInteger(Number(a.index)) ? Math.max(0, Math.min(next.tracks.length, Number(a.index))) : next.tracks.length
      next.tracks.splice(idx, 0, track)
      summary = `新增轨道「${track.name}」（${id}）`
      break
    }

    case 'track.remove': {
      const t = trackByIdOrThrow(next, a.trackId)
      assertTrackEditable(t)
      if (t.clips.length && !a.force) {
        throw new TimelineError(`轨道「${t.name}」里还有 ${t.clips.length} 个片段，确认整条删掉请带 force:true`, 'TRACK_NOT_EMPTY')
      }
      next.tracks = next.tracks.filter((x) => x.id !== t.id)
      summary = `删除轨道「${t.name}」`
      break
    }

    case 'track.clear': {
      const t = trackByIdOrThrow(next, a.trackId)
      assertTrackEditable(t)
      const n = (t.clips || []).length
      if (!n) throw new TimelineError(`轨道「${t.name || t.id}」本来就是空的`)
      t.clips = []
      summary = `清空轨道「${t.name || t.id}」（删掉 ${n} 个片段）`
      break
    }

    case 'track.update': {
      const t = trackByIdOrThrow(next, a.trackId)
      if (a.name !== undefined) t.name = String(a.name)
      if (a.locked !== undefined) t.locked = Boolean(a.locked)
      if (a.muted !== undefined) t.muted = Boolean(a.muted)
      if (a.hidden !== undefined) t.hidden = Boolean(a.hidden)
      summary = `更新轨道「${t.name}」设置`
      break
    }

    case 'clip.add': {
      const kind0 = a.kind ? String(a.kind) : null
      let track = pickTargetTrack(next, a, kind0 || (a.type === 'audio' ? 'audio' : null) || 'video')
      let kind = kind0 || (track.type === 'text' ? 'text' : track.type === 'audio' ? 'audio' : 'video')
      // 若没指定 trackId 也没指定 kind，track 默认挑了 V1，保持 video
      assertTrackEditable(track)
      assertKindOnTrack(track, kind)

      let file = String(a.file || '').trim()
      let name = String(a.name || '').trim()
      let srcDurUs = Number(a.sourceDurationUs) > 0 ? roundUs(a.sourceDurationUs) : 0
      let durUs = a.durationUs !== undefined ? roundUs(a.durationUs) : 0

      if (a.shotId && ctx.shotById) {
        const shot = ctx.shotById(String(a.shotId))
        if (!shot) throw new TimelineError(`项目里没有镜头 ${a.shotId}`, 'SHOT_NOT_FOUND')
        if (!file) file = kind === 'audio' ? currentAudioLocal(shot) : currentVideoRelLocal(shot)
        if (!name) name = String(shot.id)
        if (!srcDurUs) srcDurUs = Math.max(MIN_CLIP_US, roundUs(shotSecondsLocal(shot) * US))
      }
      if (kind !== 'text' && !file) throw new TimelineError('clip.add 缺少素材文件 file 或有效的 shotId', 'MISSING_FILE')

      const startUs = a.startUs !== undefined ? roundUs(a.startUs) : (a.targetStartUs !== undefined ? roundUs(a.targetStartUs) : trackEndUs(track))
      if (!durUs) durUs = kind === 'text' ? 3 * US : srcDurUs > roundUs(a.sourceInUs) ? srcDurUs - roundUs(a.sourceInUs) : 3 * US
      const sourceInUs = roundUs(a.sourceInUs)
      const textObj = kind === 'text'
        ? {
            content: String(typeof a.text === 'object' ? a.text?.content ?? '' : a.text ?? '').trim(),
            style: normalizeTextStyle(null, a.textStyle || (typeof a.text === 'object' ? a.text?.style : null), false),
          }
        : null
      if (kind === 'text' && !textObj.content) throw new TimelineError('字幕内容不能为空（text 必填）')
      if (startUs < 0) throw new TimelineError('片段起点不能小于 0')
      if (durUs < MIN_CLIP_US) throw new TimelineError('片段时长太短（至少 0.1 秒）')
      if (srcDurUs > 0 && sourceInUs + Math.round(durUs * (Number(a.speed) || 1)) > srcDurUs + 2000) {
        throw new TimelineError('片段超出素材本身长度（源入点 + 源跨度 > 素材总时长）')
      }
      const clip = {
        id: a.clipId ? String(a.clipId) : nextClipId(next),
        trackId: track.id,
        kind,
        name: name || (kind === 'text' ? textObj.content.slice(0, 16) : file.split(/[\\/]/).pop()),
        material: { shotId: a.shotId ? String(a.shotId) : null, file, sourceDurationUs: srcDurUs },
        sourceInUs,
        targetStartUs: startUs,
        targetDurationUs: durUs,
        speed: Number(a.speed) > 0 ? Number(a.speed) : 1,
        volume: a.volume !== undefined ? Math.max(0, Math.min(2, Number(a.volume))) : 1,
        muted: false,
        opacity: 1,
        transform: { x: 0, y: 0, scale: 1, rotation: 0, flipH: false, flipV: false },
        transitionAfter: null,
        motion: 'none',
        filter: null,
        adjust: null,
        blend: null,
        mask: null,
        disabled: false,
        animIn: null,
        animOut: null,
        text: textObj,
      }
      track.clips.push(clip)
      track.clips.sort((x, y) => x.targetStartUs - y.targetStartUs)
      changed.push(clip.id)
      summary = kind === 'text' ? `在 ${track.id} 加字幕「${textObj.content.slice(0, 20)}」` : `在 ${track.id} 加片段「${clip.name}」`
      break
    }

    case 'subtitle.add': {
      const text = String(a.text ?? '').trim()
      if (!text) throw new TimelineError('字幕内容不能为空（text 必填）')
      const sub = applyCommand(next, 'clip.add', {
        trackId: a.trackId,
        kind: 'text',
        text,
        textStyle: a.style && typeof a.style === 'object' ? a.style : undefined,
        startUs: a.startUs !== undefined ? roundUs(a.startUs) : 0,
        durationUs: a.durationUs !== undefined ? roundUs(a.durationUs) : 3 * US,
      }, ctx)
      return { doc: sub.doc, changedClipIds: sub.changedClipIds, summary: `加字幕「${text.slice(0, 20)}」（${formatTimecode(roundUs(a.startUs))}）` }
    }

    case 'subtitle.setText': {
      const { track, clip } = clipLocOrThrow(next, a.clipId)
      assertTrackEditable(track)
      const text = String(a.text ?? '').trim()
      if (!text) throw new TimelineError('字幕内容不能为空')
      if (clip.kind !== 'text') throw new TimelineError(`片段 ${a.clipId} 不是字幕片段`)
      clip.text = { ...(clip.text || {}), content: text }
      clip.name = text.slice(0, 18)
      changed.push(clip.id)
      summary = `改字幕为「${text.slice(0, 20)}」`
      break
    }

    case 'clip.remove': {
      const { track, index, clip } = clipLocOrThrow(next, a.clipId)
      assertTrackEditable(track)
      const removedEnd = clip.targetStartUs + clip.targetDurationUs
      track.clips.splice(index, 1)
      changed.push(clip.id)
      if (a.ripple) {
        for (const c of track.clips) {
          if (c.targetStartUs >= removedEnd - 1) c.targetStartUs = Math.max(0, c.targetStartUs - clip.targetDurationUs)
        }
      }
      summary = `删除片段「${clip.name || clip.id}」${a.ripple ? '（后面片段前移补齐）' : ''}`
      break
    }

    case 'clip.move': {
      const { track, index, clip } = clipLocOrThrow(next, a.clipId)
      assertTrackEditable(track)
      const dest = a.toTrackId ? trackByIdOrThrow(next, a.toTrackId) : track
      assertTrackEditable(dest)
      assertKindOnTrack(dest, clip.kind)
      const startUs = a.startUs !== undefined ? roundUs(a.startUs) : clip.targetStartUs
      if (startUs < 0) throw new TimelineError('移动后的起点不能小于 0')
      track.clips.splice(index, 1)
      clip.trackId = dest.id
      clip.targetStartUs = startUs
      dest.clips.push(clip)
      dest.clips.sort((x, y) => x.targetStartUs - y.targetStartUs)
      changed.push(clip.id)
      summary = `移动片段「${clip.name || clip.id}」到 ${dest.id} · ${formatTimecode(startUs)}`
      break
    }

    case 'clip.split': {
      const { track, index, clip } = clipLocOrThrow(next, a.clipId)
      assertTrackEditable(track)
      const atUs = roundUs(a.atUs)
      const start = roundUs(clip.targetStartUs)
      const end = start + roundUs(clip.targetDurationUs)
      const leftDur = atUs - start
      const rightDur = end - atUs
      if (!(leftDur >= MIN_CLIP_US && rightDur >= MIN_CLIP_US)) {
        throw new TimelineError(`分割点 ${formatTimecode(atUs)} 不在片段范围内（片段 ${formatTimecode(start)}–${formatTimecode(end)}，两端至少各留 0.1 秒）`, 'SPLIT_OUT_OF_RANGE')
      }
      const speed = Number(clip.speed) || 1
      const right = structuredClone(clip)
      right.id = nextClipId(next)
      right.targetStartUs = atUs
      right.targetDurationUs = rightDur
      right.sourceInUs = roundUs(clip.sourceInUs + leftDur * speed)
      right.name = `${clip.name || ''}（后）`.slice(0, 24)
      clip.targetDurationUs = leftDur
      track.clips.splice(index + 1, 0, right)
      changed.push(clip.id, right.id)
      summary = `在 ${formatTimecode(atUs)} 分割片段「${clip.name || clip.id}」`
      break
    }

    case 'clip.trim': {
      const { track, clip } = clipLocOrThrow(next, a.clipId)
      assertTrackEditable(track)
      const oldStart = roundUs(clip.targetStartUs)
      const oldDur = roundUs(clip.targetDurationUs)
      const oldEnd = oldStart + oldDur
      const speed = Number(clip.speed) || 1
      let newStart = oldStart
      let newEnd = oldEnd
      let newSourceIn = roundUs(clip.sourceInUs)

      if (a.startUs !== undefined) {
        newStart = roundUs(a.startUs)
        newEnd = a.durationUs !== undefined ? newStart + roundUs(a.durationUs) : oldEnd
      } else if (a.durationUs !== undefined) {
        newEnd = oldStart + roundUs(a.durationUs)
      }
      newSourceIn = roundUs(clip.sourceInUs + (newStart - oldStart) * speed)
      if (a.sourceInUs !== undefined && a.startUs === undefined) newSourceIn = roundUs(a.sourceInUs)

      const newDur = newEnd - newStart
      if (newDur < MIN_CLIP_US) throw new TimelineError(`裁剪后片段只剩 ${(newDur / US).toFixed(2)} 秒，太短（至少 0.1 秒）`)
      if (newSourceIn < 0) throw new TimelineError('源入点不能小于 0（不能把片段往素材开头前面裁）')
      const srcDurUs = roundUs(clip.material?.sourceDurationUs)
      if (srcDurUs > 0 && newSourceIn + Math.round(newDur * speed) > srcDurUs + 2000) {
        throw new TimelineError(`裁剪超出了素材本身长度（素材总长 ${(srcDurUs / US).toFixed(2)} 秒）`)
      }
      clip.targetStartUs = newStart
      clip.targetDurationUs = newDur
      clip.sourceInUs = newSourceIn
      if (a.ripple && newEnd !== oldEnd) {
        for (const c of track.clips) {
          if (c.id !== clip.id && c.targetStartUs >= oldEnd - 1) c.targetStartUs = Math.max(0, c.targetStartUs + (newEnd - oldEnd))
        }
      }
      changed.push(clip.id)
      summary = `修剪片段「${clip.name || clip.id}」→ ${formatTimecode(newStart)} 起，长 ${(newDur / US).toFixed(2)}s`
      break
    }

    case 'clip.setSpeed': {
      const { track, clip } = clipLocOrThrow(next, a.clipId)
      assertTrackEditable(track)
      const speed = Number(a.speed)
      if (!Number.isFinite(speed) || speed < 0.25 || speed > 4) throw new TimelineError('倍速必须在 0.25–4.0 之间')
      const oldSpeed = Number(clip.speed) || 1
      clip.targetDurationUs = Math.max(MIN_CLIP_US, roundUs(clip.targetDurationUs * oldSpeed / speed))
      clip.speed = speed
      changed.push(clip.id)
      summary = `片段「${clip.name || clip.id}」变速为 ${speed}×`
      break
    }

    case 'clip.setVolume': {
      const { track, clip } = clipLocOrThrow(next, a.clipId)
      assertTrackEditable(track)
      const v = Number(a.volume)
      if (!Number.isFinite(v) || v < 0 || v > 2) throw new TimelineError('音量必须在 0–2.0 之间（1 = 原音量）')
      clip.volume = v
      changed.push(clip.id)
      summary = `片段「${clip.name || clip.id}」音量调为 ${Math.round(v * 100)}%`
      break
    }

    case 'clip.update': {
      // 通用样式/效果补丁（白名单字段）：界面属性面板与剪辑师工具共用这一条命令，一次撤销
      const patch = a.patch && typeof a.patch === 'object' ? a.patch : {}
      const keys = Object.keys(patch)
      if (!keys.length) throw new TimelineError('clip.update 缺少 patch 内容')
      const allow = new Set(['name', 'volume', 'muted', 'speed', 'filter', 'adjust', 'transform', 'opacity', 'animIn', 'animOut', 'motion', 'transitionAfter', 'text', 'blend', 'mask', 'disabled'])
      const badKey = keys.find((k) => !allow.has(k))
      if (badKey) throw new TimelineError(`clip.update 不支持的字段：${badKey}（允许：${[...allow].join(', ')}）`)
      const { track, clip } = clipLocOrThrow(next, a.clipId)
      assertTrackEditable(track)
      const notes = []

      if ('name' in patch) {
        const nm = String(patch.name ?? '').trim()
        if (!nm) throw new TimelineError('片段名字不能为空')
        clip.name = nm.slice(0, 60)
        notes.push('改名')
      }
      if ('muted' in patch) {
        clip.muted = Boolean(patch.muted)
        notes.push(clip.muted ? '片段静音' : '取消片段静音')
      }
      if ('volume' in patch) {
        const v = Number(patch.volume)
        if (!Number.isFinite(v) || v < 0 || v > 2) throw new TimelineError('音量必须在 0–2.0 之间')
        clip.volume = v
        notes.push(`音量 ${Math.round(v * 100)}%`)
      }
      if ('speed' in patch) {
        const sp = Number(patch.speed)
        if (!Number.isFinite(sp) || sp < 0.25 || sp > 4) throw new TimelineError('倍速必须在 0.25–4.0 之间')
        const oldSp = Number(clip.speed) || 1
        const oldDur = Number(clip.targetDurationUs) || 0
        const newDur = Math.max(MIN_CLIP_US, Math.round((oldDur * oldSp) / sp))
        const srcDur = Number(clip.material?.sourceDurationUs) || 0
        if (srcDur > 0 && Number(clip.sourceInUs || 0) + newDur * sp > srcDur + 2000) {
          throw new TimelineError('这个倍速下片段会超出素材本身长度（请调小倍速或先裁长一点源）')
        }
        clip.speed = sp
        clip.targetDurationUs = newDur
        notes.push(`倍速 ${sp}×`)
      }
      if ('filter' in patch) {
        const fk = patch.filter === null || patch.filter === '' ? 'none' : String(patch.filter)
        if (!isValidFilter(fk)) throw new TimelineError(`不认识的滤镜预设：${patch.filter}`)
        clip.filter = fk === 'none' ? null : fk
        notes.push(fk === 'none' ? '移除滤镜' : `滤镜「${presetLabel(FILTER_PRESETS, fk)}」`)
      }
      if ('adjust' in patch) {
        if (patch.adjust === null || patch.adjust === undefined) {
          clip.adjust = null
          notes.push('复位调色')
        } else {
          const obj = {}
          for (const f of ADJUST_FIELDS) {
            const raw = patch.adjust[f.key]
            const n = raw === undefined || raw === null ? 0 : Number(raw)
            if (!Number.isFinite(n) || n < -50 || n > 50) throw new TimelineError(`调色「${f.label}」要在 -50–50 之间`)
            obj[f.key] = Math.round(n)
          }
          clip.adjust = ADJUST_FIELDS.some((f) => obj[f.key] !== 0) ? obj : null
          notes.push('调色')
        }
      }
      if ('opacity' in patch) {
        const v = Number(patch.opacity)
        if (!Number.isFinite(v) || v < 0 || v > 1) throw new TimelineError('不透明度要在 0–1（0%–100%）之间')
        clip.opacity = Number(v.toFixed(3))
        notes.push(`不透明度 ${Math.round(v * 100)}%`)
      }
      if ('transform' in patch) {
        if (patch.transform === null || patch.transform === undefined) {
          clip.transform = { x: 0, y: 0, scale: 1, rotation: 0, flipH: false, flipV: false }
          notes.push('复位画面变换')
        } else {
          const t = { x: 0, y: 0, scale: 1, rotation: 0, flipH: false, flipV: false, ...(clip.transform || {}), ...patch.transform }
          const x = Number(t.x) || 0
          const y = Number(t.y) || 0
          const scale = Number(t.scale)
          const rotation = Number(t.rotation) || 0
          if (!Number.isFinite(scale) || scale < 0.2 || scale > 5) throw new TimelineError('缩放要在 0.2–5.0（20%–500%）之间')
          if (Math.abs(x) > 4000 || Math.abs(y) > 4000) throw new TimelineError('位置偏移超出范围（像素值需在 ±4000 以内）')
          clip.transform = { x: Math.round(x), y: Math.round(y), scale: Number(scale.toFixed(4)), rotation: Number(rotation.toFixed(2)), flipH: Boolean(t.flipH), flipV: Boolean(t.flipV) }
          notes.push('画面位置/缩放/旋转/翻转')
        }
      }
      if ('blend' in patch) {
        const bk = patch.blend === null || patch.blend === '' ? 'normal' : String(patch.blend)
        if (!isValidBlend(bk)) throw new TimelineError(`不认识的混合模式：${patch.blend}（可用：${BLEND_MODES.map((x) => x.key).join('/')}）`)
        clip.blend = bk === 'normal' ? null : bk
        notes.push(bk === 'normal' ? '正常混合' : `混合「${presetLabel(BLEND_MODES, bk)}」`)
      }
      if ('mask' in patch) {
        const raw = patch.mask
        const mk = raw === null || raw === '' ? 'none' : typeof raw === 'string' ? raw : String(raw?.type || 'none')
        if (!isValidMask(mk)) throw new TimelineError(`不认识的蒙版：${typeof raw === 'string' ? raw : raw?.type}（可用：${MASK_PRESETS.map((x) => x.key).join('/')}）`)
        clip.mask = mk === 'none' ? null : { type: mk }
        notes.push(mk === 'none' ? '去掉蒙版' : `蒙版「${presetLabel(MASK_PRESETS, mk)}」`)
      }
      if ('disabled' in patch) {
        clip.disabled = Boolean(patch.disabled)
        notes.push(clip.disabled ? '停用片段' : '启用片段')
      }
      const animDur = (v, defSec = 0.5) => {
        const sec = v !== undefined && v !== null ? Number(v) : defSec
        if (!Number.isFinite(sec) || sec < 0.05 || sec > 3) throw new TimelineError('动效时长要在 0.05–3 秒之间')
        const maxDur = Math.max(0.05, ((Number(clip.targetDurationUs) || 0) / 1e6) * 0.8)
        return Math.round(Math.min(sec, maxDur) * US)
      }
      if ('animIn' in patch) {
        const p = patch.animIn
        const tp = typeof p === 'string' ? p : p?.type
        if (!tp || tp === 'none') clip.animIn = null
        else if (!isValidAnimIn(tp)) throw new TimelineError(`不认识的入场动效：${tp}（可用：${ANIM_IN_PRESETS.map((x) => x.key).join('/')}）`)
        else {
          clip.animIn = { type: tp, durationUs: animDur(typeof p === 'object' ? p.durationUs !== undefined ? Number(p.durationUs) / US : undefined : undefined, 0.5) }
          notes.push(`入场「${presetLabel(ANIM_IN_PRESETS, tp)}」`)
        }
      }
      if ('animOut' in patch) {
        const p = patch.animOut
        const tp = typeof p === 'string' ? p : p?.type
        if (!tp || tp === 'none') clip.animOut = null
        else if (!isValidAnimOut(tp)) throw new TimelineError(`不认识的出场动效：${tp}（可用：${ANIM_OUT_PRESETS.map((x) => x.key).join('/')}）`)
        else {
          clip.animOut = { type: tp, durationUs: animDur(typeof p === 'object' && p.durationUs !== undefined ? Number(p.durationUs) / US : undefined, 0.5) }
          notes.push(`出场「${presetLabel(ANIM_OUT_PRESETS, tp)}」`)
        }
      }
      if ('motion' in patch) {
        const mk = String(patch.motion || 'none')
        if (!isValidMotion(mk)) throw new TimelineError(`不认识的运镜预设：${mk}`)
        clip.motion = mk === 'none' ? 'none' : mk
        notes.push(mk === 'none' ? '关闭运镜' : `运镜「${presetLabel(MOTION_PRESETS, mk)}」`)
      }
      if ('transitionAfter' in patch) {
        const p = patch.transitionAfter
        const tp = typeof p === 'string' ? p : p?.type
        if (!tp || tp === 'none') clip.transitionAfter = null
        else if (!isValidTransition(tp)) throw new TimelineError(`不认识的转场：${tp}（可用：${TRANSITION_PRESETS.map((x) => x.key).join('/')}）`)
        else {
          const rawDur = typeof p === 'object' && p.durationUs !== undefined ? Number(p.durationUs) / US : 0.4
          const sec = Number.isFinite(rawDur) ? rawDur : 0.4
          if (sec < 0.1 || sec > 2) throw new TimelineError('转场时长要在 0.1–2 秒之间')
          const maxDur = Math.max(0.1, ((Number(clip.targetDurationUs) || 0) / 1e6) * 0.45)
          clip.transitionAfter = { type: tp, durationUs: Math.round(Math.min(sec, maxDur) * US) }
          notes.push(`转场「${presetLabel(TRANSITION_PRESETS, tp)}」`)
        }
      }
      if ('text' in patch) {
        // 字幕文本 / 样式补丁（只作用于 kind=text 片段；text=null 复位默认样式）
        if (clip.kind !== 'text') throw new TimelineError('只有字幕片段（kind=text）能改 text 内容/样式')
        const t = patch.text
        const curText = clip.text && typeof clip.text === 'object' ? clip.text : {}
        if (t === null) {
          const content = String(curText.content || clip.name || '').trim()
          if (!content) throw new TimelineError('字幕内容不能为空')
          clip.text = { ...curText, content, style: { ...DEFAULT_TEXT_STYLE } }
          notes.push('复位字幕样式')
        } else if (t && typeof t === 'object' && !Array.isArray(t)) {
          const extraKey = Object.keys(t).find((k) => k !== 'content' && k !== 'style')
          if (extraKey) throw new TimelineError(`text 补丁不支持的字段：${extraKey}（允许：content, style）`)
          let content = String(curText.content || '').trim()
          if ('content' in t) {
            content = String(t.content ?? '').trim()
            if (!content) throw new TimelineError('字幕内容不能为空')
            clip.name = content.slice(0, 18)
            notes.push('字幕文本')
          }
          if (!content) throw new TimelineError('字幕内容不能为空')
          let style = normalizeTextStyle(curText.style, null, false)
          if ('style' in t) {
            style = t.style === null ? { ...DEFAULT_TEXT_STYLE } : normalizeTextStyle(style, t.style, true)
            notes.push('字幕样式')
          }
          clip.text = { ...curText, content, style }
        } else {
          throw new TimelineError('text 补丁要是对象（可含 content / style）或 null（复位样式）')
        }
      }
      changed.push(clip.id)
      summary = `片段「${clip.name || clip.id}」：${notes.join('、') || '更新样式'}`
      break
    }

    case 'transition.applyAll': {
      // 给所有未锁定的视频轨相邻片段统一设转场（type='none' 清空）；一次命令一次撤销
      const tp = String(a.type || 'none')
      if (!isValidTransition(tp)) throw new TimelineError(`不认识的转场：${tp}`)
      const dur = Number.isFinite(Number(a.durationUs)) ? Number(a.durationUs) : 0.4 * US
      let applied = 0
      for (const tr of next.tracks || []) {
        if (tr.type !== 'video' || tr.locked) continue
        const list = (tr.clips || []).filter((c) => c.kind !== 'text').sort((x, y) => x.targetStartUs - y.targetStartUs)
        for (let i = 0; i < list.length; i++) {
          if (i === list.length - 1 || tp === 'none') { list[i].transitionAfter = null; continue }
          const sec = Math.max(0.1, Math.min(2, dur / US))
          list[i].transitionAfter = { type: tp, durationUs: Math.round(sec * US) }
          applied += 1
        }
      }
      changed.push(...(next.tracks || []).flatMap((t) => (t.clips || []).map((c) => c.id)))
      summary = tp === 'none' ? '清除了全部片段间的转场' : `给 ${applied} 处相邻片段加了转场「${presetLabel(TRANSITION_PRESETS, tp)}」`
      break
    }

    default:
      throw new TimelineError(`不认识的时间线命令：${command}（可用：track.add/remove/update、clip.add/remove/move/split/trim/setSpeed/setVolume、subtitle.add/setText、history.undo/redo）`, 'UNKNOWN_COMMAND')
  }

  return { doc: next, changedClipIds: changed, summary }
}
