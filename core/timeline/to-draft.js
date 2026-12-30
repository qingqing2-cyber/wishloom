/**
 * 剪辑台 · TimelineDoc → 剪映草稿 编译器（2026-12-25）
 *
 * 目标：工作台里加的字幕样式、变速、音量、位置/缩放/旋转/翻转、动效（入场/出场/运镜，写成剪映原生关键帧）、
 * 转场（resources.js 里真实免费转场卡）、滤镜（可导出的预设）都写进剪映草稿，剪映打开就是真效果。
 *
 * 明确的导出边界（不静默丢）：
 *   - 调色（adjust）、混合模式（blend）、蒙版（mask）与「仅预览」滤镜：只写 warnings 告知，不瞎写；
 *   - 其它轨（V2 等）的转场：草稿里要求两段相接才显示 → 只有主视频轨相邻片段会写转场并参与时间重叠修正；
 *   - 素材文件不存在 / 找不到转场卡 / 资源本机未缓存：全部进 warnings。
 *
 * 时间线修正（关键）：剪映的「转场」要求相邻两段**在时间线上重叠** transition.durationUs（planner 也是这么排的）。
 * 所以主轨上设了转场的片段之后，后续整段内容要前移同样时长；本模块用 shift 映射把 V1/A1/A2/T1 全部一起前移，
 * 保证加了转场之后配音和字幕不会错位。
 */
import fs from 'node:fs'
import path from 'node:path'

import { Draft } from '../jianying/draft.js'
import { writeDraft } from '../jianying/writer.js'
import { find, templateOf } from '../jianying/resources.js'
import { effectCached } from '../jianying/planner.js'
import { inspect } from '../jianying/media.js'
import { draftRoot as resolveDraftRoot, appDir as resolveAppDir, fontDir as resolveFontDir, userDataDir as resolveUserDataDir } from '../jianying/root.js'
import { readProject, writeProject, projectPath } from '../store.js'
import { getSharedTimelineService } from './service.js'
import { FILTER_PRESETS, TRANSITION_PRESETS, BLEND_MODES, MASK_PRESETS, presetLabel, keyframePointsFor } from './effects.js'

const US = 1_000_000

let localTransCache = null
/**
 * 从本机剪映当前版本的转场元数据（all_2.0.0_transitions）重建真实卡模板：
 *   - 短 effect_id（如 322577）与 resource_id（19 位）按本机目录填；
 *   - path 用本机最新 uri 展开成**绝对路径**（避免旧目录表的 hash 过期或 @userdata 宏不识别）。
 * 找不到条目或目录不存在时返回 null，由调用方回退 resources.js 或如实进 warnings。
 */
function localTransitionTemplate(name) {
  if (localTransCache === null) {
    localTransCache = new Map()
    try {
      const ud = String(resolveUserDataDir() || '').replace(/\\/g, '/').replace(/\/$/, '')
      const f = `${ud}/Cache/effect/all_2.0.0_transitions`
      if (ud && fs.existsSync(f)) {
        const j = JSON.parse(fs.readFileSync(f, 'utf8'))
        const arr = j?.data?.effects || j?.effects || []
        for (const it of arr) {
          if (!it?.name) continue
          const effId = String(it.effect_id || '')
          const uri = String(it.file_url?.uri || '')
          const rid = String(it.resource_id || '')
          const pathAbs = uri && effId ? `${ud}/Cache/effect/${effId}/${uri}` : ''
          if (!localTransCache.has(it.name)) {
            localTransCache.set(it.name, {
              type: 'transition',
              name: String(it.name),
              effect_id: effId || rid,
              resource_id: rid || effId,
              third_resource_id: rid || effId,
              source_platform: 1,
              platform: 'windows',
              path: pathAbs,
              is_overlap: true,
              category_id: String(it.category_id || ''),
              category_name: String(it.category_name || ''),
            })
          }
        }
      }
    } catch { localTransCache = new Map() }
  }
  return localTransCache.get(String(name || '')) || null
}

function appearanceOf(doc) {
  const w = Number(doc?.width) || 1080
  const h = Number(doc?.height) || 1920
  return { w, h }
}

function visibleTracks(doc) {
  return (doc?.tracks || []).filter((t) => !t.hidden)
}

function clipsSorted(track) {
  return (track.clips || []).slice().sort((a, b) => a.targetStartUs - b.targetStartUs)
}

/**
 * 主轨转场 → 时间轴前移事件表。
 * 事件按「原时间坐标」记录：{ atUs: 前段原结束时刻, durUs: 重叠时长 }。
 */
function mainTrackShifts(doc) {
  const tracks = visibleTracks(doc).filter((t) => t.type === 'video')
  const main = tracks.find((t) => t.id === 'V1') || tracks[0]
  if (!main) return { main, shifts: [] }
  const list = clipsSorted(main).filter((c) => c.kind !== 'text')
  const shifts = []
  for (let i = 0; i < list.length - 1; i++) {
    const cur = list[i]
    const next = list[i + 1]
    if (cur.disabled || next.disabled) continue
    const tr = cur.transitionAfter
    if (!tr || !tr.type || tr.type === 'none') continue
    const endUs = cur.targetStartUs + cur.targetDurationUs
    // 只对「首尾相接」的相邻片段做重叠（中间留空隙时转场在剪映里也不会显示）
    if (next.targetStartUs > endUs + 2000) continue
    const capUs = Math.floor(Math.min(cur.targetDurationUs, next.targetDurationUs) / 2)
    const durUs = Math.max(100_000, Math.min(Number(tr.durationUs) || 400_000, capUs))
    if (durUs < 100_000) continue
    shifts.push({ atUs: endUs, durUs })
  }
  return { main, shifts }
}

function shiftAtUs(shifts, origStartUs) {
  let acc = 0
  for (const e of shifts) if (origStartUs >= e.atUs - 500) acc += e.durUs
  return acc
}

function transitionCardOf(type) {
  const preset = TRANSITION_PRESETS.find((p) => p.key === type)
  if (!preset || !preset.cardName) return null
  return { preset, card: find('transition', preset.cardName) }
}

/**
 * 编译并写出剪映草稿。
 * @param {object} doc TimelineDoc
 * @param {{ name?:string, root?:string, appDir?:string, fontDir?:string, projectDir:string, probe?:Function }} opts
 */
export async function compileTimelineToDraft(doc, opts = {}) {
  const { w, h } = appearanceOf(doc)
  const warnings = []
  const unexportedFilter = new Set()
  const maskUsed = new Set()
  const blendUsed = new Set()
  let adjustUsed = false
  const probe = typeof opts.probe === 'function' ? opts.probe : inspect
  const appDir = opts.appDir || resolveAppDir() || ''
  const fontDir = opts.fontDir || resolveFontDir() || ''
  const projectDir = opts.projectDir || ''

  const draft = new Draft({ name: String(opts.name || '剪辑工作台'), width: w, height: h, fps: Number(doc?.fps) || 30 })
  const { shifts } = mainTrackShifts(doc)
  const placedFilterRanges = [] // 同一条 filter 轨上不许区间重叠
  let filterTrack = null
  let videoSegs = 0
  const segOfClip = new Map()

  const resolveTpl = (kind, name) => {
    const card = find(kind, name)
    if (!card) return { card: null, tpl: null }
    const tpl = templateOf(card, { appDir, fontDir })
    return { card, tpl }
  }

  for (const track of visibleTracks(doc)) {
    const list = clipsSorted(track)
    if (!list.length) continue

    if (track.type === 'video') {
      const vTrack = draft.track('video', { name: track.name || track.id })
      for (const c of list) {
        if (c.kind === 'text') continue
        if (c.disabled) { segOfClip.set(c.id, null); continue }
        const rel = String(c.material?.file || '')
        const abs = rel ? path.join(projectDir, rel) : ''
        if (!abs || !fs.existsSync(abs)) {
          warnings.push(`素材文件不存在，已跳过：${rel || c.id}`)
          segOfClip.set(c.id, null)
          continue
        }
        let info = {}
        try { info = await probe(abs) } catch { info = {} }
        const isPhoto = /\.(png|jpe?g|webp|gif|bmp)$/i.test(rel) || info?.kind === 'photo'
        const startSec = (c.targetStartUs - shiftAtUs(shifts, c.targetStartUs)) / US
        const durSec = Math.max(0.05, c.targetDurationUs / US)
        const seg = draft.addVisual(vTrack, {
          kind: isPhoto ? 'photo' : 'video',
          path: abs,
          name: c.name || path.basename(abs),
          start: startSec,
          duration: durSec,
          sourceIn: (Number(c.sourceInUs) || 0) / US,
          speed: Number(c.speed) || 1,
          info,
        })
        segOfClip.set(c.id, seg)
        videoSegs += 1
        // 画面变换（剪映：scale 倍数、transform 画幅比例且 y 上正）
        const tf = c.transform || {}
        const baseScale = Number(tf.scale) > 0 ? Number(tf.scale) : 1
        seg.clip.scale = { x: baseScale, y: baseScale }
        seg.clip.rotation = Number(tf.rotation) || 0
        seg.clip.transform = { x: (Number(tf.x) || 0) / w, y: -(Number(tf.y) || 0) / h }
        seg.clip.flip = { horizontal: Boolean(tf.flipH), vertical: Boolean(tf.flipV) }
        seg.clip.alpha = c.opacity !== undefined && c.opacity !== null ? Number(c.opacity) : 1
        seg.volume = c.muted ? 0 : (c.volume !== undefined && c.volume !== null ? Number(c.volume) : 1)
        seg.last_nonzero_volume = seg.volume || 1
        // 动效/运镜 → 原生关键帧（零资源依赖，剪映必有）
        const kfs = keyframePointsFor(c, seg.target_timerange.duration, w, h)
        for (const prop of ['scale', 'x', 'y', 'rotation', 'opacity']) {
          const pts = kfs[prop]
          if (pts && pts.length >= 2) {
            try { draft.addKeyframes(seg, prop, pts) } catch (e) { warnings.push(`关键帧写入失败（${c.name || c.id} · ${prop}）：${e?.message || e}`) }
          }
        }
        // 滤镜：只有 exportable 且有真实卡名的才写（放在 filter 轨，防区间重叠）
        const fp = FILTER_PRESETS.find((f) => f.key === c.filter)
        if (fp && fp.key !== 'none') {
          if (!fp.exportable || !fp.jyName) {
            unexportedFilter.add(fp.label)
          } else {
            const { card, tpl } = resolveTpl('filter', fp.jyName)
            if (!tpl) warnings.push(`滤镜「${fp.label}」没找到剪映资源卡，已跳过（工作台预览仍生效）`)
            else {
              if (!filterTrack) filterTrack = draft.track('filter', { name: '滤镜' })
              let fStart = startSec
              const fEnd = startSec + durSec
              for (const r of placedFilterRanges) {
                if (fStart < r.end && fEnd > r.start) fStart = r.end
              }
              if (fStart < fEnd - 0.05) {
                draft.addTrackEffect(filterTrack, tpl, fStart, fEnd - fStart)
                placedFilterRanges.push({ start: fStart, end: fEnd })
              } else {
                warnings.push(`滤镜「${fp.label}」区间与前一个滤镜重叠被裁剪/跳过（${c.name || c.id}）`)
              }
              if (card?.resource_id && !effectCached(card.resource_id)) {
                warnings.push(`滤镜「${card.name}」本机剪映未缓存，打开时会自动下载（需联网）`)
              }
            }
          }
        }
        if (c.adjust && Object.values(c.adjust).some((v) => Number(v))) adjustUsed = true
        const mkType = typeof c.mask === 'string' ? c.mask : c.mask?.type
        if (mkType && mkType !== 'none') maskUsed.add(presetLabel(MASK_PRESETS, mkType, mkType))
        if (c.blend && c.blend !== 'normal') blendUsed.add(presetLabel(BLEND_MODES, c.blend, c.blend))
      }
    } else if (track.type === 'audio') {
      const aTrack = draft.track('audio', { name: track.name || track.id })
      for (const c of list) {
        if (c.disabled) { segOfClip.set(c.id, null); continue }
        const rel = String(c.material?.file || '')
        const abs = rel ? path.join(projectDir, rel) : ''
        if (!abs || !fs.existsSync(abs)) {
          warnings.push(`音频文件不存在，已跳过：${rel || c.id}`)
          continue
        }
        let info = {}
        try { info = await probe(abs) } catch { info = {} }
        const startSec = (c.targetStartUs - shiftAtUs(shifts, c.targetStartUs)) / US
        const durSec = Math.max(0.05, c.targetDurationUs / US)
        const seg = draft.addAudio(aTrack, {
          path: abs,
          name: c.name || path.basename(abs),
          start: startSec,
          duration: durSec,
          sourceIn: (Number(c.sourceInUs) || 0) / US,
          speed: Number(c.speed) || 1,
          volume: c.muted ? 0 : (c.volume !== undefined && c.volume !== null ? Number(c.volume) : 1),
          info,
        })
        const fadeIn = c.animIn && c.animIn.type === 'fade' ? Math.min(durSec, Math.max(0.05, (Number(c.animIn.durationUs) || 0) / US)) : 0
        const fadeOut = c.animOut && c.animOut.type === 'fadeOut' ? Math.min(durSec, Math.max(0.05, (Number(c.animOut.durationUs) || 0) / US)) : 0
        if (fadeIn || fadeOut) draft.addFade(seg, { fadeIn, fadeOut })
        segOfClip.set(c.id, seg)
      }
    } else if (track.type === 'text') {
      const tTrack = draft.track('text', { name: track.name || track.id })
      for (const c of list) {
        if (c.disabled) { segOfClip.set(c.id, null); continue }
        const content = String(c.text?.content || c.name || '').trim()
        if (!content) continue
        const st = c.text?.style || {}
        const startSec = (c.targetStartUs - shiftAtUs(shifts, c.targetStartUs)) / US
        const durSec = Math.max(0.05, c.targetDurationUs / US)
        const seg = draft.addText(tTrack, {
          text: content,
          subtitle: true,
          start: startSec,
          duration: durSec,
          size: Number(st.size) > 0 ? Number(st.size) : 8,
          color: st.color || '#FFFFFF',
          bold: Boolean(st.bold),
          align: st.align === 'left' ? 0 : st.align === 'right' ? 2 : 1,
          strokeColor: st.stroke ? (st.strokeColor || '#000000') : '',
          strokeWidth: st.stroke ? 0.08 : 0,
          background: st.bg ? (st.bgColor || '#000000') : '',
        })
        const tf = c.transform || {}
        const baseScale = Number(tf.scale) > 0 ? Number(tf.scale) : 1
        seg.clip.scale = { x: baseScale, y: baseScale }
        seg.clip.rotation = Number(tf.rotation) || 0
        seg.clip.transform = { x: (Number(tf.x) || 0) / w, y: -(Number(tf.y) || 0) / h }
        seg.clip.flip = { horizontal: Boolean(tf.flipH), vertical: Boolean(tf.flipV) }
        seg.clip.alpha = c.opacity !== undefined && c.opacity !== null ? Number(c.opacity) : 1
        const kfs = keyframePointsFor(c, seg.target_timerange.duration, w, h)
        for (const prop of ['scale', 'x', 'y', 'rotation', 'opacity']) {
          const pts = kfs[prop]
          if (pts && pts.length >= 2) {
            try { draft.addKeyframes(seg, prop, pts) } catch (e) { warnings.push(`关键帧写入失败（字幕 ${content.slice(0, 8)} · ${prop}）：${e?.message || e}`) }
          }
        }
        segOfClip.set(c.id, seg)
      }
    }
  }

  // 转场：只写主视频轨（要求的相邻两段在草稿里已按 shift 重叠，剪映按前段上的 transition 显示）
  const { main } = mainTrackShifts(doc)
  if (main) {
    const list = clipsSorted(main).filter((c) => c.kind !== 'text')
    for (let i = 0; i < list.length - 1; i++) {
      const cur = list[i]
      const next = list[i + 1]
      if (cur.disabled || next.disabled) continue
      const tr = cur.transitionAfter
      if (!tr || !tr.type || tr.type === 'none') continue
      const prevSeg = segOfClip.get(cur.id)
      const nextSeg = segOfClip.get(next.id)
      if (!prevSeg || !nextSeg) continue
      const found = transitionCardOf(tr.type)
      const label = found?.preset?.label || presetLabel(TRANSITION_PRESETS, tr.type, tr.type)
      const localTpl = localTransitionTemplate(found?.preset?.cardName || label)
      const tpl = localTpl || (found?.card ? templateOf(found.card, { appDir, fontDir }) : null)
      if (!tpl) {
        warnings.push(`转场「${label}」找不到可用免费资源卡，按硬切写入`)
        continue
      }
      const durSec = Math.max(0.1, (Number(tr.durationUs) || 400_000) / US)
      draft.addTransition(prevSeg, nextSeg, tpl, durSec)
      if (!localTpl && found?.card?.resource_id && !effectCached(found.card.resource_id)) {
        warnings.push(`转场「${label}」本机剪映未缓存，打开时会自动下载（需联网）`)
      }
    }
  }

  // 如实汇总「只在工作台生效」的部分
  if (unexportedFilter.size) {
    warnings.push(`滤镜 ${[...unexportedFilter].map((x) => `「${x}」`).join('、')} 仅在工作台预览生效（剪映资源目录暂无对应免费滤镜卡，未写入草稿）`)
  }
  if (adjustUsed) {
    warnings.push('调色（亮度/对比度/饱和度/色温/色调）目前仅在工作台预览生效，未写入剪映草稿（避免写错字段被剪映忽略）')
  }
  if (maskUsed.size) {
    warnings.push(`蒙版 ${[...maskUsed].map((x) => `「${x}」`).join('、')} 仅在工作台预览生效，未写入剪映草稿（剪映蒙版需云端下载资源，这里不伪造资源 id）`)
  }
  if (blendUsed.size) {
    warnings.push(`混合模式 ${[...blendUsed].map((x) => `「${x}」`).join('、')} 仅在工作台预览生效，未写入剪映草稿（草稿字段未在本机验证，不瞎写）`)
  }

  return { draft, warnings, videoSegs, tracks: visibleTracks(doc).length, shiftedUs: shifts.reduce((a, e) => a + e.durUs, 0) }
}

/**
 * 给「当前章」导出剪映草稿（IPC / Agent 工具入口）。
 * @param {string} projectId
 * @param {string} chapterId
 * @param {{ draftRoot?:string, name?:string, overwriteCheck?:boolean }} opts 测试可传 draftRoot 到临时目录
 */
export async function exportTimelineDraft(projectId, chapterId, opts = {}) {
  const docDir = projectPath(projectId)
  const svc = getSharedTimelineService({ readProject: (id) => readProject(id), projectDir: (id) => projectPath(id) })
  const data = await svc.load(projectId, chapterId)
  if (!data?.exists || !data.doc) {
    return { ok: false, code: 'NO_TIMELINE', error: '这一章还没有剪辑时间线：先在剪辑台铺轨（或一键生成剪辑草稿），再导出剪映草稿' }
  }
  const doc = data.doc
  const root = String(opts.draftRoot || resolveDraftRoot('') || '')
  if (!root) {
    return { ok: false, code: 'NO_DRAFT_ROOT', error: '找不到剪映草稿目录：请确认安装了剪映专业版，或在设置里指定草稿目录' }
  }
  const project = readProject(projectId)
  const chapter = (project?.chapters || []).find((c) => c.id === chapterId)
  const baseName = String(opts.name || `${project?.title || projectId}-${chapter?.name || chapterId}-工作台`)
  let compiled
  try {
    compiled = await compileTimelineToDraft(doc, {
      name: baseName,
      projectDir: docDir,
      appDir: resolveAppDir() || '',
      fontDir: resolveFontDir() || '',
    })
  } catch (e) {
    return { ok: false, code: 'COMPILE_FAILED', error: `编译时间线失败：${e?.message || e}` }
  }
  if (!compiled.videoSegs) {
    return { ok: false, code: 'EMPTY_TIMELINE', error: '时间线上没有可导出的画面片段（先铺轨或把素材补上）' }
  }
  let written
  try {
    written = await writeDraft(compiled.draft, { root, name: baseName })
  } catch (e) {
    return { ok: false, code: 'WRITE_FAILED', error: `写剪映草稿失败：${e?.message || e}` }
  }
  // 记一笔到项目上（与 core/jianying/index.js 的 exportDraft 同一字段，界面「剪辑」列表能直接看到）
  try {
    const p2 = readProject(projectId)
    p2.jianyingDrafts = Array.isArray(p2.jianyingDrafts) ? p2.jianyingDrafts : []
    p2.jianyingDrafts.push({
      chapterId,
      dir: written.dir,
      name: written.name,
      at: new Date().toISOString(),
      seconds: written.durationSeconds,
      shots: compiled.videoSegs,
      tracks: compiled.tracks,
      warned: compiled.warnings,
      source: 'timeline',
    })
    writeProject(p2)
  } catch { /* 记录失败不影响草稿本身 */ }

  return {
    ok: true,
    name: written.name,
    dir: written.dir,
    seconds: written.durationSeconds,
    tracks: compiled.tracks,
    clips: compiled.videoSegs,
    warnings: compiled.warnings,
    summary: `已导出剪映草稿「${written.name}」（${written.durationSeconds.toFixed(1)}s，${compiled.tracks} 条轨）${compiled.warnings.length ? `；${compiled.warnings.length} 条提示：${compiled.warnings.slice(0, 3).join('；')}${compiled.warnings.length > 3 ? '…' : ''}` : ''}。剪映开着的话需要重开剪映才看得到。`,
  }
}
