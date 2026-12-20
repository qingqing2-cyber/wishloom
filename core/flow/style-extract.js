/**
 * 从参考图提风格参数，全项目套用（借 DramaClaw「参考图提取风格参数」）。
 *
 * 关键诚实边界：**这里不读像素、不调视觉模型**（不动余额、不装依赖）。
 * 输入是「已经从别处拿到的风格参数对象」（人填的、上游 reverse-prompt 给的、
 * 或配置里存好的），本模块负责归一化 → 校验 → 合并 → 生成 prompt 提示词，
 * 以及给一个纯数据式的 applyStyleToProject（不写入参）。
 * 真要从图片像素提参数，由接线层显式调云端视觉模型，是另一条被停等点头挡住的路。
 *
 * 纯本地、零模型、零网络。
 */
const s = (v) => (v == null ? '' : String(v))
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})
const arr = (v) => (Array.isArray(v) ? v : [])
const clamp = (v, lo, hi, d) => {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : Number(v)
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d
}

/** 风格参数白名单。不认的字段原样丢进 extra 但不写进 prompt。 */
export const STYLE_FIELDS = {
  artStyle: { label: '画风', example: '日式赛璐璐 / 国风仙侠 / 皮克斯感 3D' },
  palette: { label: '主色板', example: '#F7F3EA / 青灰 / 暖橙' },
  colorGrade: { label: '调色', example: '低饱和冷调 / 高对比霓虹' },
  lighting: { label: '光线', example: '侧逆光 / 柔和阴天' },
  lineWeight: { label: '描边', example: '粗描边 / 无描边' },
  texture: { label: '质地', example: '纸张颗粒 / 胶片噪点' },
  lens: { label: '镜头感', example: '35mm 浅景深' },
  composition: { label: '构图', example: '中心对称 / 三分法' },
  aspectRatio: { label: '画幅', example: '9:16 / 16:9' },
  mood: { label: '情绪', example: '克制、微甜' },
  negative: { label: '避免', example: '水印、多余手指、文字' },
  strength: { label: '套用强度', example: '0..1' },
}

/** 归一化：别名收拢、字符串裁剪、数值夹紧、未知键进 extra。 */
export function normalizeStyleParams(raw) {
  const r = obj(raw)
  const map = {
    style: 'artStyle', art: 'artStyle', visualStyle: 'artStyle', 画风: 'artStyle',
    colors: 'palette', color: 'palette', 色板: 'palette', 配色: 'palette',
    grade: 'colorGrade', 调色: 'colorGrade',
    light: 'lighting', 光线: 'lighting', 光照: 'lighting',
    line: 'lineWeight', 描边: 'lineWeight',
    grain: 'texture', 质地: 'texture', 纹理: 'texture',
    camera: 'lens', 镜头: 'lens',
    layout: 'composition', 构图: 'composition',
    ratio: 'aspectRatio', 画幅: 'aspectRatio',
    emotion: 'mood', 情绪: 'mood',
    avoid: 'negative', 负面: 'negative',
  }
  const out = {}, extra = {}
  for (const [k, v] of Object.entries(r)) {
    const key = map[k] || k
    if (STYLE_FIELDS[key]) out[key] = typeof v === 'string' ? v.trim() : v
    else if (key !== 'strength') extra[k] = v
  }
  out.strength = clamp(out.strength ?? r.strength, 0, 1, 0.7)
  if (Object.keys(extra).length) out.extra = extra
  return out
}

/** 合并：high 覆盖 low，但「避免」和参考来源做并集。默认 high=项目级、low=本次提取。 */
export function mergeStyleParams(base, incoming) {
  const a = normalizeStyleParams(base), b = normalizeStyleParams(incoming)
  const out = { ...a, ...b }
  const neg = [...new Set([s(a.negative), s(b.negative)].filter(Boolean))]
  if (neg.length) out.negative = neg.join('，')
  const ex = { ...obj(a.extra), ...obj(b.extra) }
  if (Object.keys(ex).length) out.extra = ex
  return out
}

/** 生成可拼进任何出图 prompt 的风格片段。strength<0.3 只给轻提示。 */
export function stylePromptHint(params) {
  const p = normalizeStyleParams(params)
  const bits = []
  const push = (k, label) => { if (s(p[k]).trim()) bits.push(`${label}：${s(p[k]).trim()}`) }
  push('artStyle', '画风'); push('palette', '色板'); push('colorGrade', '调色')
  push('lighting', '光线'); push('lineWeight', '描边'); push('texture', '质地')
  push('lens', '镜头'); push('composition', '构图'); push('aspectRatio', '画幅'); push('mood', '情绪')
  if (!bits.length) return ''
  const head = p.strength < 0.3 ? '轻微参考以下风格' : '全片统一风格'
  const neg = s(p.negative).trim() ? `\n避免：${s(p.negative).trim()}` : ''
  return `【${head}】${bits.join('；')}${neg}`
}

/**
 * applyStyleToProject(project, params) —— 纯数据套用，**不写入参**。
 * 写 p.styleParams + 把 hint 追加到 p.styleHint / 各章 styleHint（不覆盖原有），
 * 返回 {project, hint}；真正落盘由接线层调 writeProject。
 */
export function applyStyleToProject(project, params) {
  const p = obj(project)
  const merged = mergeStyleParams(p.styleParams, params)
  const hint = stylePromptHint(merged)
  const previous = stylePromptHint(p.styleParams)
  const replaceHint = (value) => [previous ? s(value).split(previous).join('').trim() : s(value).trim(), hint].filter(Boolean).join('\n')
  const out = {
    ...p,
    styleParams: merged,
    styleHint: replaceHint(p.styleHint),
  }
  if (/^(9:16|16:9|1:1|3:4|4:3|21:9)$/.test(s(merged.aspectRatio))) out.aspectRatio = merged.aspectRatio
  if (Array.isArray(p.chapters)) {
    out.chapters = p.chapters.map((c) => {
      const o = obj(c)
      return { ...o, styleHint: replaceHint(o.styleHint) }
    })
  }
  return { project: out, hint, styleParams: merged }
}

export function generationStyleFor(project, shot = {}) {
  const p = obj(project)
  const chapter = arr(p.chapters).find((item) => item.id === shot?.chapterId)
  const hint = [...new Set([s(p.styleHint).trim() || stylePromptHint(p.styleParams), s(chapter?.styleHint).trim()].filter(Boolean))].join('\n')
  return { hint, negative: s(p.styleParams?.negative).trim() }
}

/** 给界面看的字段清单（带中英标签）。 */
export function styleFieldList() {
  return Object.entries(STYLE_FIELDS).map(([key, v]) => ({ key, label: v.label, example: v.example }))
}

/** 从一段 reverse-prompt 文本里粗抽风格参数（不调模型，只做关键词归并）。 */
export function fromReferenceText(text) {
  const t = s(text)
  const low = t.toLowerCase()
  const pick = (re) => { const m = t.match(re); return m ? m[0].trim() : '' }
  const out = {
    artStyle: /(赛璐璐|水墨|仙侠|皮克斯|3d|2d|写实|二次元|油画|赛博|像素|吉卜力|半调|国风|日漫)/i.test(t)
      ? pick(/(赛璐璐|水墨|仙侠|皮克斯|3d|2d|写实|二次元|油画|赛博|像素|吉卜力|半调|国风|日漫)[^\s，,；;。]*/i) : '',
    lighting: /(侧逆光|逆光|柔光|硬光|阴天|霓虹|夜景|黄昏|顶光|伦勃朗)/.test(t) ? pick(/(侧逆光|逆光|柔光|硬光|阴天|霓虹|夜景|黄昏|顶光|伦勃朗)/) : '',
    palette: /(#[0-9a-f]{6}|低饱和|高饱和|冷调|暖调|青灰|莫兰迪)/i.test(t) ? pick(/(#[0-9a-f]{6}|低饱和|高饱和|冷调|暖调|青灰|莫兰迪)/i) : '',
    aspectRatio: /\b(9:16|16:9|1:1|3:4|4:3|21:9)\b/.test(t) ? (t.match(/\b(9:16|16:9|1:1|3:4|4:3|21:9)\b/) || [''])[0] : '',
    negative: /(水印|多余手指|文字|低清|畸变)/.test(t) ? pick(/(水印|多余手指|文字|低清|畸变)([、，,][^\s，,；;。]*)*/) : '',
  }
  if (/9:16|竖屏/.test(t)) out.aspectRatio = '9:16'
  if (/16:9|横屏/.test(t)) out.aspectRatio = '16:9'
  if (low.includes('paper') || /纸张|颗粒/.test(t)) out.texture = '纸张颗粒'
  return normalizeStyleParams(out)
}
