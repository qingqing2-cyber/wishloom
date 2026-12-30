/**
 * 剪辑台 · 动效 / 转场 / 滤镜 / 调色 预设与采样（2026-12-25）
 *
 * 这个文件是「纯数据 + 纯函数」：浏览器（cut-studio.js 预览）与主进程（to-draft.js 导出剪映草稿）
 * 共用同一份公式 —— 保证「工作台预览看到的」和「写进剪映草稿的」用的是同一套曲线。
 *
 * 坐标约定（2026-12-25 修订：模型与界面用**像素 + CSS 方向**）：
 *   transform.x / y：像素，x 右正、y **下正**（和 CSS translate 同向，属性面板显示「+120px」直观）
 *   scale：倍数（1 = 原始）；rotation：角度（顺时针正）；opacity：0..1
 *   导出剪映关键帧时再换算成剪映的「画幅比例，y 上正」：x_jy = x/width，y_jy = -y/height
 */

export const ANIM_IN_PRESETS = [
  { key: 'none', label: '无' },
  { key: 'fade', label: '淡入' },
  { key: 'fromLeft', label: '左滑入' },
  { key: 'fromRight', label: '右滑入' },
  { key: 'fromBottom', label: '上滑入' },
  { key: 'zoomIn', label: '放大入' },
  { key: 'zoomOut', label: '缩小入' },
  { key: 'spin', label: '旋入' },
]

export const ANIM_OUT_PRESETS = [
  { key: 'none', label: '无' },
  { key: 'fadeOut', label: '淡出' },
  { key: 'toLeft', label: '左滑出' },
  { key: 'toRight', label: '右滑出' },
  { key: 'zoomShrink', label: '缩小出' },
  { key: 'sinkOut', label: '下沉出' },
]

export const MOTION_PRESETS = [
  { key: 'none', label: '静止' },
  { key: 'pushIn', label: '缓慢推近' },
  { key: 'pullOut', label: '缓慢拉远' },
  { key: 'panL', label: '向左平移' },
  { key: 'panR', label: '向右平移' },
]

/** 转场：cardName 是剪映本机 all_2.0.0_transitions 目录里真实存在的基础免费转场名（VIP 一律不用）。 */
export const TRANSITION_PRESETS = [
  { key: 'none', label: '硬切', cardName: '' },
  { key: 'fade', label: '叠化', cardName: '叠化' },
  { key: 'black', label: '闪黑', cardName: '闪黑' },
  { key: 'flash', label: '闪白', cardName: '闪白' },
  { key: 'push', label: '推近', cardName: '推近' },
  { key: 'slide', label: '滑动', cardName: '滑动' },
  { key: 'page', label: '翻页', cardName: '翻页' },
]

/**
 * 滤镜预设：目前全部按「工作台预览色效」交付（剪映免费滤镜资源在本机旧目录表与当前缓存不匹配，
 * 为避免「选了滤镜导出剪映没有」，导出时在 warnings 里如实提示，绝不冒充已写入）。
 */
export const FILTER_PRESETS = [
  { key: 'none', label: '原片', css: '', jyName: '', exportable: false },
  { key: 'retro', label: '复古胶片', css: 'sepia(0.3) contrast(1.12) saturate(0.86) brightness(0.98)', jyName: '', exportable: false },
  { key: 'cool', label: '冷白皮', css: 'saturate(0.9) contrast(1.06) brightness(1.08) hue-rotate(-8deg)', jyName: '', exportable: false },
  { key: 'warm', label: '暖阳', css: 'sepia(0.24) saturate(1.18) brightness(1.03)', jyName: '', exportable: false },
  { key: 'mono', label: '黑白电影', css: 'grayscale(1) contrast(1.15)', jyName: '', exportable: false },
  { key: 'vivid', label: '高饱和', css: 'saturate(1.45) contrast(1.08)', jyName: '', exportable: false },
  { key: 'fresh', label: '清透', css: 'brightness(1.08) saturate(1.12) contrast(0.96)', jyName: '', exportable: false },
]

/** 混合模式（照剪映「画面 > 混合 > 混合模式」；工作台预览生效，导出未写入会如实 warning）。 */
export const BLEND_MODES = [
  { key: 'normal', label: '正常' },
  { key: 'multiply', label: '正片叠底' },
  { key: 'screen', label: '滤色' },
  { key: 'overlay', label: '叠加' },
  { key: 'darken', label: '变暗' },
  { key: 'lighten', label: '变亮' },
  { key: 'difference', label: '差值' },
  { key: 'soft-light', label: '柔光' },
]

/** 蒙版（照剪映「画面 > 蒙版」：无/线性/镜面/圆形/矩形/爱心/星形；工作台预览形状，导出 warning）。 */
export const MASK_PRESETS = [
  { key: 'none', label: '无' },
  { key: 'linear', label: '线性' },
  { key: 'mirror', label: '镜面' },
  { key: 'circle', label: '圆形' },
  { key: 'rect', label: '矩形' },
  { key: 'heart', label: '爱心' },
  { key: 'star', label: '星形' },
]

export const ADJUST_FIELDS = [
  { key: 'brightness', label: '亮度' },
  { key: 'contrast', label: '对比度' },
  { key: 'saturation', label: '饱和度' },
  { key: 'warmth', label: '色温' },
  { key: 'tint', label: '色调' },
]

const hasKey = (list, k) => list.some((x) => x.key === String(k || ''))
export const isValidAnimIn = (k) => hasKey(ANIM_IN_PRESETS, k) && k !== 'none'
export const isValidAnimOut = (k) => hasKey(ANIM_OUT_PRESETS, k) && k !== 'none'
export const isValidMotion = (k) => hasKey(MOTION_PRESETS, k)
export const isValidTransition = (k) => hasKey(TRANSITION_PRESETS, k)
export const isValidFilter = (k) => hasKey(FILTER_PRESETS, k)
export const isValidBlend = (k) => hasKey(BLEND_MODES, k)
export const isValidMask = (k) => hasKey(MASK_PRESETS, k)
export const presetLabel = (list, k, fallback = '') => list.find((x) => x.key === k)?.label || fallback

/** 蒙版 → CSS 裁剪/遮罩（前端预览用；爱心/星形用多边形近似，不是剪映的贝塞尔资源）。 */
export function cssMaskFor(clip) {
  const m = clip?.mask
  const type = typeof m === 'string' ? m : m?.type
  switch (type) {
    case 'linear':
      return { clipPath: '', maskImage: 'linear-gradient(180deg, #000 0%, #000 44%, transparent 56%, transparent 100%)' }
    case 'mirror':
      return { clipPath: '', maskImage: 'linear-gradient(180deg, #000 0%, #000 44%, transparent 44%, transparent 56%, #000 56%, #000 100%)' }
    case 'circle':
      return { clipPath: 'circle(36% at 50% 50%)', maskImage: '' }
    case 'rect':
      return { clipPath: 'inset(16% 14% 16% 14% round 3%)', maskImage: '' }
    case 'heart':
      return { clipPath: 'polygon(50% 88%, 14% 58%, 8% 36%, 16% 21%, 31% 19%, 50% 34%, 69% 19%, 84% 21%, 92% 36%, 86% 58%)', maskImage: '' }
    case 'star':
      return { clipPath: 'polygon(50% 8%, 61% 38%, 93% 38%, 67% 57%, 77% 88%, 50% 69%, 23% 88%, 33% 57%, 7% 38%, 39% 38%)', maskImage: '' }
    default:
      return { clipPath: '', maskImage: '' }
  }
}

const clamp01 = (v) => Math.max(0, Math.min(1, v))

/**
 * 合成某一时刻的属性（模型坐标：x/y 像素，y 下正；CSS 直接用）。
 * clip: { targetDurationUs, transform?, opacity?, motion?, animIn?:{type,durationUs}|null, animOut?:... }
 * width/height：画幅像素（动效位移按画幅比例算，竖屏默认 1080×1920）。
 */
export function samplePropsAt(clip, tSec, durUsOverride, width = 1080, height = 1920) {
  const durUs = Number(durUsOverride) > 0 ? Number(durUsOverride) : Number(clip?.targetDurationUs) || 0
  const dur = durUs / 1e6
  const t = Math.max(0, Math.min(Number(tSec) || 0, dur))
  const w = Number(width) > 0 ? Number(width) : 1080
  const h = Number(height) > 0 ? Number(height) : 1920
  const tf = clip?.transform || {}
  let scale = Number(tf.scale) > 0 ? Number(tf.scale) : 1
  let x = Number(tf.x) || 0
  let y = Number(tf.y) || 0
  let rotation = Number(tf.rotation) || 0
  let opacity = clip?.opacity !== undefined && clip?.opacity !== null ? clamp01(Number(clip.opacity)) : 1

  // ① 持续运镜（整段线性）
  const u = dur > 0 ? clamp01(t / dur) : 0
  switch (clip?.motion) {
    case 'pushIn': scale *= 1 + 0.14 * u; break
    case 'pullOut': scale *= 1.14 - 0.14 * u; break
    case 'panL': x += (0.05 - 0.10 * u) * w; break
    case 'panR': x += (-0.05 + 0.10 * u) * w; break
    default: break
  }

  // ② 入场动画（前 dIn 秒）
  const ai = clip?.animIn
  const dIn = Number(ai?.durationUs || 0) / 1e6
  if (ai && ai.type && ai.type !== 'none' && dIn > 0 && t < dIn) {
    const p = clamp01(t / dIn)
    const e = 1 - (1 - p) * (1 - p) // easeOut
    const inv = 1 - e
    switch (ai.type) {
      case 'fade': opacity *= e; break
      case 'fromLeft': x -= 0.30 * w * inv; opacity *= 0.25 + 0.75 * e; break
      case 'fromRight': x += 0.30 * w * inv; opacity *= 0.25 + 0.75 * e; break
      case 'fromBottom': y += 0.24 * h * inv; opacity *= e; break
      case 'zoomIn': scale *= 0.55 + 0.45 * e; opacity *= e; break
      case 'zoomOut': scale *= 1.45 - 0.45 * e; opacity *= e; break
      case 'spin': rotation -= 40 * inv; opacity *= e; break
      default: break
    }
  }

  // ③ 出场动画（后 dOut 秒）
  const ao = clip?.animOut
  const dOut = Number(ao?.durationUs || 0) / 1e6
  if (ao && ao.type && ao.type !== 'none' && dOut > 0 && t > dur - dOut) {
    const p = clamp01((t - (dur - dOut)) / dOut)
    const e = p * p // easeIn
    switch (ao.type) {
      case 'fadeOut': opacity *= 1 - e; break
      case 'toLeft': x -= 0.30 * w * e; opacity *= 1 - 0.65 * e; break
      case 'toRight': x += 0.30 * w * e; opacity *= 1 - 0.65 * e; break
      case 'zoomShrink': scale *= 1 - 0.45 * e; opacity *= 1 - e; break
      case 'sinkOut': y += 0.24 * h * e; opacity *= 1 - e; break
      default: break
    }
  }

  return { scale, x, y, rotation, opacity, flipH: Boolean(tf.flipH), flipV: Boolean(tf.flipV) }
}

/**
 * 把 samplePropsAt 采样成剪映 `addKeyframes` 的点组（剪映单位：x/y 画幅比例、y 上正）。
 * durUsOverride 传真实片段长度（草稿 snap 后），保证最后一个点绝不超出片段长度。
 */
export function keyframePointsFor(clip, durUsOverride, width = 1080, height = 1920) {
  const durUs = Number(durUsOverride) > 0 ? Number(durUsOverride) : Number(clip?.targetDurationUs) || 0
  // 向下取整到毫秒：保证最后一帧 t*1e6 ≤ durUs（draft.addKeyframes 卡这个上限，四舍五入会超 1–2µs 被拒）
  const durSec = Math.floor((durUs / 1e6) * 1000) / 1000
  if (!(durSec > 0.05)) return {}
  const w = Number(width) > 0 ? Number(width) : 1080
  const h = Number(height) > 0 ? Number(height) : 1920
  const times = new Set([0, durSec])
  const pushT = (t) => { if (t > 0.004 && t < durSec - 0.004) times.add(Number(t.toFixed(4))) }
  for (const k of [0.2, 0.4, 0.6, 0.8]) pushT(durSec * k)
  const ai = clip?.animIn
  if (ai?.durationUs) pushT(Number(ai.durationUs) / 1e6)
  const ao = clip?.animOut
  if (ao?.durationUs) pushT(durSec - Number(ao.durationUs) / 1e6)
  const ts = [...times].sort((a, b) => a - b)
  const props = { scale: [], x: [], y: [], rotation: [], opacity: [] }
  for (const t of ts) {
    const s = samplePropsAt(clip, t, durUs, w, h)
    props.scale.push({ t, v: Number(s.scale.toFixed(5)) })
    props.x.push({ t, v: Number((s.x / w).toFixed(5)) })
    props.y.push({ t, v: Number((-s.y / h).toFixed(5)) })
    props.rotation.push({ t, v: Number(s.rotation.toFixed(3)) })
    props.opacity.push({ t, v: Number(clamp01(s.opacity).toFixed(4)) })
  }
  // 只输出真有变化的属性（恒定不动作纯静态 transform 时由 seg.clip 承担）
  const out = {}
  for (const [prop, pts] of Object.entries(props)) {
    const first = pts[0].v
    if (pts.some((p) => Math.abs(p.v - first) > 1e-4)) out[prop] = pts
  }
  return out
}

/** 前端预览 CSS transform（像素 + CSS 方向，直接用 samplePropsAt 的输出）。翻转用负缩放合成到 scale 里。 */
export function cssTransformFromSample(s) {
  const sc = Number(s.scale) || 1
  const sx = s.flipH ? -sc : sc
  const sy = s.flipV ? -sc : sc
  return {
    transform: `translate(${Number(s.x).toFixed(1)}px, ${Number(s.y).toFixed(1)}px) scale(${sx.toFixed(4)}, ${sy.toFixed(4)}) rotate(${Number(s.rotation).toFixed(2)}deg)`,
    opacity: clamp01(s.opacity),
  }
}

/** 滤镜 + 调色 → 浏览器 CSS filter 字符串（预览用；后端判断是否可写草稿另走 preset.exportable）。 */
export function cssFilterFor(clip) {
  const parts = []
  const fp = FILTER_PRESETS.find((f) => f.key === clip?.filter)
  if (fp?.css) parts.push(fp.css)
  const a = clip?.adjust
  if (a && typeof a === 'object') {
    const b = Number(a.brightness) || 0
    const c = Number(a.contrast) || 0
    const s = Number(a.saturation) || 0
    const w = Number(a.warmth) || 0
    const ti = Number(a.tint) || 0
    if (b) parts.push(`brightness(${Math.max(0.2, 1 + b / 100).toFixed(3)})`)
    if (c) parts.push(`contrast(${Math.max(0.2, 1 + c / 100).toFixed(3)})`)
    if (s) parts.push(`saturate(${Math.max(0, 1 + s / 100).toFixed(3)})`)
    if (w > 0) parts.push(`sepia(${Math.min(0.6, w / 100 * 0.7).toFixed(3)})`)
    const hue = (w < 0 ? w * 0.4 : 0) + ti * 0.9
    if (Math.abs(hue) > 0.1) parts.push(`hue-rotate(${hue.toFixed(1)}deg)`)
  }
  return parts.length ? parts.join(' ') : 'none'
}

/** 片段是否有动效/转场/滤镜等效果（给时间线画徽标用）。 */
export function clipBadges(clip) {
  const out = []
  if (clip?.animIn && clip.animIn.type && clip.animIn.type !== 'none') out.push({ kind: 'in', text: '入' })
  if (clip?.animOut && clip.animOut.type && clip.animOut.type !== 'none') out.push({ kind: 'out', text: '出' })
  if (clip?.motion && clip.motion !== 'none') out.push({ kind: 'motion', text: '运镜' })
  if (clip?.filter && clip.filter !== 'none') out.push({ kind: 'filter', text: '滤' })
  if (clip?.mask && (clip.mask.type || clip.mask) !== 'none') out.push({ kind: 'mask', text: '蒙' })
  if (clip?.blend && clip.blend !== 'normal') out.push({ kind: 'blend', text: '混' })
  if (clip?.adjust && Object.values(clip.adjust).some((v) => Number(v))) out.push({ kind: 'adjust', text: '调' })
  return out
}

/**
 * 当前播放头是否落在某个相邻片段的转场窗口里（前端预览用近似过渡；精确效果以剪映草稿为准）。
 * 返回 { type, p(0..1), name, cutUs, durUs } 或 null。
 */
export function transitionPreviewAt(doc, us) {
  const tracks = (doc?.tracks || []).filter((t) => t.type === 'video' && !t.hidden)
  const main = tracks.find((t) => t.id === 'V1') || tracks[0]
  if (!main) return null
  const list = (main.clips || []).filter((c) => c.kind !== 'text').slice().sort((a, b) => a.targetStartUs - b.targetStartUs)
  const t = Number(us) || 0
  for (let i = 0; i < list.length - 1; i++) {
    const cur = list[i]
    const next = list[i + 1]
    const tr = cur.transitionAfter
    if (!tr || !tr.type || tr.type === 'none') continue
    const cut = cur.targetStartUs + cur.targetDurationUs
    if (next.targetStartUs > cut + 2000) continue
    const dur = Math.max(100_000, Number(tr.durationUs) || 400_000)
    const from = cut - dur / 2
    const to = cut + dur / 2
    if (t < from || t > to) continue
    return {
      type: tr.type,
      name: presetLabel(TRANSITION_PRESETS, tr.type, tr.type),
      p: Math.max(0, Math.min(1, (t - from) / dur)),
      cutUs: cut,
      durUs: dur,
    }
  }
  return null
}
