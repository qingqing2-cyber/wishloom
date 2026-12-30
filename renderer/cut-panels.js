/**
 * 剪辑台 · 左栏分类面板 + 右栏剪映式属性页签（2026-12-25 第三轮）
 *
 * 与 cut-studio.js 的关系：同一个挂载实例把 deps（state / C / $ / dispatchCmd / 预览重画）传进来，
 * 这里只负责「画左栏分类和右栏属性、把用户动作翻译成命令」，不另建状态源。
 *
 * 关键交互原则：
 *   - 滑块拖动（input）只改预览不写盘；松手（change）才 dispatch 一次 → 一次撤销；
 *   - renderInspector 有签名（_inspSig），结构未变时不重建 DOM，只 sync 未聚焦输入框的值，
 *     避免松手/回车把正在打字或拖滑块的焦点打断。
 */

import {
  ANIM_IN_PRESETS, ANIM_OUT_PRESETS, MOTION_PRESETS, TRANSITION_PRESETS, FILTER_PRESETS, ADJUST_FIELDS,
  BLEND_MODES, MASK_PRESETS,
  presetLabel, cssFilterFor,
} from '../core/timeline/effects.js'
import { ICONS } from './icons.js'

const US = 1_000_000
const docOf = () => (typeof document !== 'undefined' ? document : null)

const fmtClock = (us) => {
  const ms = Math.max(0, Math.round((Number(us) || 0) / 1000))
  const m = Math.floor(ms / 60000)
  const s = Math.floor((ms % 60000) / 1000)
  const cs = Math.floor((ms % 1000) / 10)
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`
}

function gcd(a, b) { return b === 0 ? a : gcd(b, a % b) }
function ratioText(w, h) {
  w = Number(w) || 1080
  h = Number(h) || 1920
  const g = gcd(Math.round(w), Math.round(h)) || 1
  const rw = Math.round(w / g)
  const rh = Math.round(h / g)
  if (rw <= 20 && rh <= 20) return `${rw}:${rh}`
  return `${(w / h).toFixed(2)}:1`
}

const TEXT_STYLE_PRESETS = [
  { label: '白字黑描边', style: { size: 9, color: '#FFFFFF', bold: true, stroke: true, strokeColor: '#000000', bg: false } },
  { label: '黄字醒目', style: { size: 9, color: '#FFE14D', bold: true, stroke: true, strokeColor: '#000000', bg: false } },
  { label: '重点红字', style: { size: 9, color: '#FF5A5A', bold: true, stroke: true, strokeColor: '#000000', bg: false } },
  { label: '黑底白字', style: { size: 8.5, color: '#FFFFFF', bold: true, stroke: false, bg: true, bgColor: '#1B1512' } },
]
const COLOR_SWATCHES = ['#FFFFFF', '#FFE14D', '#FF5A5A', '#5CE1E6', '#FF8FC6', '#222222']
const FILTER_DOT_COLORS = {
  retro: '#c9a36a', cool: '#7fb3d5', warm: '#f0a848', mono: '#9a9a9a', vivid: '#e14f8b', fresh: '#5ad1c8',
}

export function createCutPanels(deps) {
  const { api, state, $, toast, C } = deps

  // ---------------------------------------------------------------- 小工具

  const mk = (tag, cls, text) => {
    const d = docOf()
    const n = d.createElement(tag)
    if (cls) n.className = cls
    if (text !== undefined) n.textContent = text
    return n
  }

  const chapterOf = () => {
    const p = state.project
    if (!p) return null
    const cid = state.chapterId || p.chapters?.[0]?.id || ''
    return (p.chapters || []).find((c) => c.id === cid) || null
  }
  const chapterIdOf = () => String(C.doc?.chapterId || chapterOf()?.id || '')

  function currentFound() {
    if (!C.doc || !C.selectedClipId) return null
    for (const tr of C.doc.tracks || []) {
      const clip = (tr.clips || []).find((c) => c.id === C.selectedClipId)
      if (clip) return { track: tr, clip }
    }
    return null
  }

  function baseFilterCss() {
    const cur = currentFound()
    return cur ? cssFilterFor(cur.clip) : 'none'
  }

  function previewFilterLive(css) {
    const v = $('#cs-video')
    if (v) v.style.filter = css
  }

  function commitPatch(patch) {
    const cur = currentFound()
    if (!cur) { toast('先在时间线上点选一个片段', 'warn'); return null }
    const p = deps.dispatchCmd('clip.update', { clipId: cur.clip.id, patch })
    return Promise.resolve(p).finally(() => {
      C._inspForce = true
      try { deps.renderInspectorForce?.() } catch { /* ignore */ }
    })
  }

  function group(host, key, title, { onReset } = {}) {
    const g = mk('div', 'cs-grp')
    g.dataset.grp = key
    const open = C.inspOpen[key] !== false
    if (!open) g.classList.add('closed')
    const h = mk('div', 'cs-grp-h')
    const t = mk('span', 'cs-grp-t', title)
    h.appendChild(t)
    if (onReset) {
      const r = mk('button', 'cs-mini-link', '复位')
      r.onclick = (ev) => { ev?.stopPropagation?.(); onReset() }
      h.appendChild(r)
    }
    const chev = mk('span', 'cs-chev', '⌄')
    h.appendChild(chev)
    const body = mk('div', 'cs-grp-b')
    body.hidden = !open
    h.onclick = () => {
      const next = body.hidden
      body.hidden = !next
      C.inspOpen[key] = next
      g.classList.toggle('closed', !next)
    }
    g.appendChild(h)
    g.appendChild(body)
    host.appendChild(g)
    return body
  }

  /** 滑块行：range + 数字框。input 只实时预览，change 才提交（一次撤销）。 */
  function sliderRow(host, { label, min, max, step, value, unit = '', scale = 1, onPreview, onCommit }) {
    const row = mk('div', 'cs-row')
    const lab = mk('span', 'cs-row-l', label)
    const rng = mk('input', 'cs-rng')
    rng.type = 'range'
    rng.min = String(min)
    rng.max = String(max)
    rng.step = String(step)
    rng.value = String(value)
    const num = mk('input', 'cs-num')
    num.type = 'number'
    num.min = String(min)
    num.max = String(max)
    num.step = String(step)
    num.value = String(Number((value * scale).toFixed(2)))
    const fmtV = (v) => Number((v * scale).toFixed(step < 1 ? 2 : 0))

    rng.oninput = () => {
      const v = Number(rng.value)
      num.value = String(fmtV(v))
      onPreview?.(v)
    }
    rng.onchange = () => {
      const v = Number(rng.value)
      onPreview?.(v)
      onCommit(v)
    }
    num.onchange = () => {
      const v = Number(num.value)
      if (!Number.isFinite(v)) return
      const real = v / scale
      rng.value = String(real)
      onPreview?.(real)
      onCommit(real)
    }
    row.appendChild(lab)
    row.appendChild(rng)
    row.appendChild(num)
    if (unit) { const u = mk('span', 'cs-row-unit', unit); row.appendChild(u) }
    host.appendChild(row)
    return { refresh: (nextVal) => { rng.value = String(nextVal); num.value = String(fmtV(nextVal)) } }
  }

  function textRow(host, label, value, onCommit, opts = {}) {
    const row = mk('div', 'cs-row')
    row.appendChild(mk('span', 'cs-row-l', label))
    const inp = mk('input', 'cs-num-wide')
    inp.type = opts.type || 'text'
    if (opts.step) inp.step = String(opts.step)
    if (opts.min !== undefined) inp.min = String(opts.min)
    inp.value = String(value ?? '')
    inp.onchange = () => onCommit(inp.value)
    row.appendChild(inp)
    host.appendChild(row)
    return { el: inp, refresh: (v) => { inp.value = String(v ?? '') } }
  }

  function chips(host, items, current, onPick) {
    const box = mk('div', 'cs-chips')
    for (const it of items) {
      const b = mk('button', `cs-chip${current !== undefined && String(current) === String(it.value) ? ' on' : ''}`, it.label)
      b.onclick = () => onPick(it.value)
      box.appendChild(b)
    }
    host.appendChild(box)
    return box
  }

  function segButtons(host, items, current, onPick) {
    const box = mk('div', 'cs-seg')
    for (const it of items) {
      const b = mk('button', `${String(current) === String(it.value) ? 'on' : ''}`, it.label)
      b.onclick = () => onPick(it.value)
      box.appendChild(b)
    }
    host.appendChild(box)
    return box
  }

  function cardGrid(host) {
    const g = mk('div', 'cs-card-grid')
    host.appendChild(g)
    return g
  }

  function miniCard(grid, { label, sub = '', on = false, icon = '', onClick, tip = '' }) {
    const c = mk('button', `cs-mini-card${on ? ' on' : ''}`)
    if (tip) { c.dataset.tip = tip; c.classList.add('cs-tip') }
    if (icon) { const i = mk('span', 'cs-mc-ico'); i.innerHTML = icon; c.appendChild(i) }
    c.appendChild(mk('span', 'cs-mc-l', label))
    if (sub) c.appendChild(mk('span', 'cs-mc-s', sub))
    c.onclick = () => onClick?.()
    grid.appendChild(c)
    return c
  }

  // ---------------------------------------------------------------- 动效面板（左栏/右栏共用）

  function animPreviewPatch(kind, type, durSec) {
    const cur = currentFound()
    if (!cur) return null
    const patch = {}
    if (kind === 'in') patch.animIn = type === 'none' ? null : { type, durationUs: Math.round(durSec * US) }
    else if (kind === 'out') patch.animOut = type === 'none' ? null : { type, durationUs: Math.round(durSec * US) }
    else patch.motion = type || 'none'
    return commitPatch(patch)
  }

  function renderAnimPanel(host) {
    const cur = currentFound()
    const box = mk('div', 'cs-anim-box')
    const hint = mk('div', `cs-lib-hint${cur ? '' : ' warn'}`, cur ? `作用于：${cur.clip.name || cur.clip.id}` : '先选中时间线上的一个片段，再点下面的动效卡')
    box.appendChild(hint)
    const seg = C.animSeg || 'in'
    segButtons(box, [
      { value: 'in', label: '入场' },
      { value: 'out', label: '出场' },
      { value: 'motion', label: '运镜' },
    ], seg, (v) => { C.animSeg = v; deps.renderInspectorForce() })

    const list = seg === 'in' ? ANIM_IN_PRESETS : seg === 'out' ? ANIM_OUT_PRESETS : MOTION_PRESETS
    const curType = seg === 'in' ? (cur?.clip.animIn?.type || 'none') : seg === 'out' ? (cur?.clip.animOut?.type || 'none') : (cur?.clip.motion || 'none')

    if (seg !== 'motion') {
      const obj = seg === 'in' ? cur?.clip.animIn : cur?.clip.animOut
      const durSec = obj?.durationUs ? Number(obj.durationUs) / US : C.animDurSec || 0.5
      let curSec = durSec
      sliderRow(box, {
        label: '时长', min: 0.1, max: 2, step: 0.05, value: curSec, scale: 1,
        onPreview: (v) => { curSec = v },
        onCommit: (v) => {
          if (!cur || !obj) return
          commitPatch(seg === 'in' ? { animIn: { type: obj.type, durationUs: Math.round(v * US) } } : { animOut: { type: obj.type, durationUs: Math.round(v * US) } })
        },
      })
    }

    const grid = cardGrid(box)
    for (const p of list) {
      miniCard(grid, {
        label: p.label,
        on: curType === p.key,
        icon: ICONS[p.key === 'none' ? 'close' : seg === 'motion' ? 'video' : seg === 'in' ? 'sparkle' : 'suggest'] || ICONS.plus,
        tip: `${seg === 'in' ? '入场' : seg === 'out' ? '出场' : '运镜'}：${p.label}${p.key !== 'none' ? '（点击加到选中片段）' : ''}`,
        onClick: () => {
          const dObj = seg === 'in' ? cur?.clip?.animIn : seg === 'out' ? cur?.clip?.animOut : null
          const durSec = dObj?.durationUs ? Number(dObj.durationUs) / US : C.animDurSec || 0.5
          animPreviewPatch(seg, p.key, durSec)
        },
      })
    }

    const status = mk('div', 'cs-anim-status')
    const desc = seg === 'in'
      ? `当前入场：${presetLabel(ANIM_IN_PRESETS, curType)}`
      : seg === 'out'
        ? `当前出场：${presetLabel(ANIM_OUT_PRESETS, curType)}`
        : `当前运镜：${presetLabel(MOTION_PRESETS, curType)}`
    status.appendChild(mk('span', '', desc))
    const clearBtn = mk('button', 'cs-mini-link', '清除')
    clearBtn.onclick = () => animPreviewPatch(seg, 'none', 0.5)
    status.appendChild(clearBtn)
    box.appendChild(status)
    host.appendChild(box)
  }

  // ---------------------------------------------------------------- 转场面板（共用）

  function renderTransPanel(host) {
    const cur = currentFound()
    const isMainVideo = cur && cur.track.type === 'video' && cur.track.id === 'V1'
    const hint = mk('div', `cs-lib-hint${isMainVideo ? '' : ' warn'}`,
      cur ? (isMainVideo ? `作用于：${cur.clip.name || cur.clip.id} → 下一片段` : '转场只对主轨（V1）相邻片段生效') : '先选中主轨 V1 上的一个片段，再点转场')
    host.appendChild(hint)

    let durSec = Number(C.transDurSec) || (cur?.clip.transitionAfter?.durationUs ? Number(cur.clip.transitionAfter.durationUs) / US : 0.4)
    if (durSec < 0.1 || durSec > 2) durSec = 0.4
    sliderRow(host, {
      label: '时长', min: 0.1, max: 2, step: 0.05, value: durSec,
      onPreview: (v) => { C.transDurSec = v },
      onCommit: (v) => {
        C.transDurSec = v
        if (cur && cur.clip.transitionAfter?.type) {
          commitPatch({ transitionAfter: { type: cur.clip.transitionAfter.type, durationUs: Math.round(v * US) } })
        }
      },
    })

    const curType = cur?.clip.transitionAfter?.type || 'none'
    const grid = cardGrid(host)
    for (const p of TRANSITION_PRESETS) {
      miniCard(grid, {
        label: p.label,
        on: curType === p.key || (!cur && p.key === 'none'),
        icon: ICONS[p.key === 'none' ? 'close' : p.key === 'fade' ? 'refresh' : p.key === 'black' ? 'stop' : p.key === 'flash' ? 'sparkle' : p.key === 'push' ? 'video' : p.key === 'slide' ? 'boardNodes' : 'file'],
        tip: `${p.label}${p.key !== 'none' ? `（${durSec.toFixed(2)}s）` : ''}`,
        onClick: () => {
          if (!cur) { toast('先在时间线上点选一个片段', 'warn'); return }
          if (!isMainVideo) { toast('转场只对主轨 V1 的相邻片段生效', 'warn'); return }
          if (cur.track.clips && cur.track.clips.length && cur.track.clips[cur.track.clips.length - 1]?.id === cur.clip.id) {
            toast('这是最后一段，后面没有下一片段，转场不会生效', 'warn')
            return
          }
          C.transClipId = p.key === 'none' ? '' : cur.clip.id
          commitPatch({ transitionAfter: p.key === 'none' ? null : { type: p.key, durationUs: Math.round((Number(C.transDurSec) || 0.4) * US) } })
        },
      })
    }

    const acts = mk('div', 'cs-inline-acts')
    const applyAll = mk('button', 'cs-btn-sm primary', '应用到全部相邻')
    applyAll.title = '一次撤销可全部回退'
    applyAll.onclick = () => {
      deps.dispatchCmd('transition.applyAll', { type: curType === 'none' ? 'fade' : curType, durationUs: Math.round((Number(C.transDurSec) || 0.4) * US) })
        .then(() => toast('已应用到主轨相邻交界（按一次 Ctrl+Z 可整体回退）', 'ok'))
    }
    acts.appendChild(applyAll)
    host.appendChild(acts)
    host.appendChild(mk('div', 'cs-lib-note', '转场作用于主轨 V1 相邻两片之间；叠化/闪黑/闪白在工作台为近似过渡预览，导出剪映草稿为真实转场卡。'))
  }

  // ---------------------------------------------------------------- 滤镜 / 调色（共用）

  function renderFilterPanel(host) {
    const cur = currentFound()
    const box = mk('div', 'cs-filter-box')
    const hint = mk('div', 'cs-lib-hint', cur ? `作用于：${cur.clip.name || cur.clip.id}（仅工作台预览色效）` : '点选片段后给画面加色效（仅工作台预览）')
    box.appendChild(hint)
    const grid = cardGrid(box)
    const curKey = cur?.clip.filter || 'none'
    const thumb = cur?.clip.material?.shotId ? deps.thumbUrlOfShot(cur.clip.material.shotId) : ''
    for (const f of FILTER_PRESETS) {
      const card = mk('button', `cs-tcard${curKey === f.key ? ' on' : ''}`)
      const sw = mk('span', 'cs-tcard-sw')
      if (thumb) sw.style.backgroundImage = `url("${thumb}")`
      sw.style.filter = f.css || 'none'
      card.appendChild(sw)
      card.appendChild(mk('span', 'cs-tcard-name', f.label))
      card.appendChild(mk('span', 'cs-tcard-flag', '预览'))
      card.onclick = () => commitPatch({ filter: f.key === 'none' ? null : f.key })
      grid.appendChild(card)
    }
    box.appendChild(mk('div', 'cs-lib-note', '滤镜为工作台实时色效预览；剪映免费滤镜卡在本机不可用，为避免「剪映里没效果」，导出时会列入未写入提示。'))
    host.appendChild(box)
    return box
  }

  function renderAdjustPanel(host) {
    const cur = currentFound()
    const body = group(host, 'adjust.color', '色彩调节', {
      onReset: () => { commitPatch({ adjust: null, filter: null }) },
    })
    const a = cur?.clip.adjust || {}
    for (const f of ADJUST_FIELDS) {
      const key = f.key
      sliderRow(body, {
        label: f.label, min: -50, max: 50, step: 1, value: Number(a[key] || 0),
        onPreview: (v) => {
          // 实时改 CSS（不动 doc），松手 change 再提交
          const curDoc = currentFound()?.clip || {}
          const nextA = { ...(curDoc.adjust || {}), [key]: v }
          previewFilterLive(cssFilterFor({ ...curDoc, adjust: nextA }))
        },
        onCommit: (v) => {
          const curDoc = currentFound()?.clip || {}
          const nextA = { ...(curDoc.adjust || {}), [key]: Math.round(v) }
          commitPatch({ adjust: ADJUST_FIELDS.some((x) => nextA[x.key]) ? nextA : null })
        },
      })
    }
    host.appendChild(mk('div', 'cs-lib-note', '调色为工作台实时预览；导出剪映草稿时会提示「未写入」。剪映的 HSL / 曲线 / 色轮 / LUT / 智能调色没有抄：草稿格式未验证且多为付费资源，避免放假按钮。'))
  }

  // ---------------------------------------------------------------- 左栏分类库

  const LIB_CATS = [
    { key: 'media', label: '剪辑（素材）', icon: 'video' },
    { key: 'audio', label: '音频', icon: 'music' },
    { key: 'text', label: '文本 / 字幕', icon: 'type' },
    { key: 'anim', label: '动效', icon: 'bolt' },
    { key: 'trans', label: '转场', icon: 'shuffle' },
    { key: 'filter', label: '滤镜', icon: 'palette' },
    { key: 'adjust', label: '调节', icon: 'sliders' },
  ]

  function paintLibTabs() {
    const tabs = $('#cs-lib-tabs')
    if (!tabs) return
    if (!tabs.children?.length || tabs.dataset?.mounted !== '1') {
      tabs.innerHTML = ''
      for (const c of LIB_CATS) {
        const b = mk('button', `cs-lib-tab cs-tip${(C.libCat || 'media') === c.key ? ' on' : ''}`)
        b.dataset.cat = c.key
        b.dataset.tip = c.label
        b.title = ''
        b.setAttribute?.('aria-label', c.label)
        b.innerHTML = ICONS[c.icon] || ''
        b.onclick = () => setLibCat(c.key)
        tabs.appendChild(b)
      }
      tabs.dataset.mounted = '1'
    }
    for (const b of tabs.children) {
      const on = (b.dataset?.cat || '') === (C.libCat || 'media')
      b.classList.toggle('on', on)
    }
  }

  function setLibCat(cat) {
    C.libCat = LIB_CATS.some((c) => c.key === cat) ? cat : 'media'
    paintLibTabs()
    renderLibrary()
    renderInspectorForce()
  }

  function renderLibrary() {
    const d = docOf()
    const box = $('#cs-assets-list')
    if (!d || !box) return
    paintLibTabs()
    box.innerHTML = ''
    const cat = C.libCat || 'media'
    box.classList?.toggle('is-grid', cat === 'media')

    const p = state.project
    const cid = String(state.chapterId || p?.chapters?.[0]?.id || '')

    if (cat === 'media') {
      const shots = (p?.shots || []).filter((s) => (s.chapterId || cid) === cid && deps.currentVideoOfShot(s))
      if (!shots.length) {
        const e = mk('div', 'cs-asset-empty', p ? '这一章还没有出过视频的镜头' : '先打开项目并选一章')
        box.appendChild(e)
        return
      }
      for (const s of shots) {
        const thumb = deps.thumbUrlOfShot(s.id)
        const card = mk('button', 'cs-asset-card')
        card.dataset.shot = String(s.id)
        card.title = `${s.id} · ${deps.shotSecondsOfShot(s).toFixed(1)}s`
        const poster = mk('span', 'cs-poster')
        if (thumb) {
          const im = mk('img', 'cs-poster-img')
          im.src = thumb
          im.onerror = () => { try { im.remove() } catch { /* ignore */ } }
          poster.appendChild(im)
        } else {
          const ph = mk('span', 'cs-poster-ph')
          ph.innerHTML = ICONS.film
          poster.appendChild(ph)
        }
        poster.appendChild(mk('i', 'cs-poster-no', deps.shortShotNo(s.id)))
        poster.appendChild(mk('em', 'cs-poster-dur', `${deps.shotSecondsOfShot(s).toFixed(1)}s`))
        poster.appendChild(mk('b', 'cs-poster-add', '+'))
        card.appendChild(poster)
        card.onclick = () => deps.dispatchCmd('clip.add', { trackId: 'V1', shotId: s.id }).catch(() => {})
        card.oncontextmenu = (ev) => { ev?.preventDefault?.(); ev?.stopPropagation?.(); deps.openAssetMenu(ev, s) }
        box.appendChild(card)
      }
      return
    }

    if (cat === 'audio') {
      // 配音
      const vBody = group(box, 'lib.audio.voice', '配音（按镜）')
      const voices = (p?.shots || []).filter((s) => (s.chapterId || cid) === cid && deps.currentAudioOfShot(s))
      if (!voices.length) vBody.appendChild(mk('div', 'cs-asset-empty', '这一章还没有配音'))
      for (const s of voices) {
        const item = mk('button', 'cs-asset-item')
        item.title = `${s.id} 配音 · 点一下加到配音轨`
        item.appendChild(mk('span', '', s.id))
        item.appendChild(mk('small', '', `${deps.shotSecondsOfShot(s).toFixed(1)}s`))
        item.onclick = () => deps.dispatchCmd('clip.add', { trackId: 'A1', kind: 'audio', shotId: s.id }).catch(() => {})
        vBody.appendChild(item)
      }
      // 音乐
      const mBody = group(box, 'lib.audio.music', '音乐 / BGM（加到 A2）')
      const musics = (Array.isArray(p?.music) ? p.music : []).filter((m) => m && (m.file || m.path || m.url))
      if (!musics.length) mBody.appendChild(mk('div', 'cs-asset-empty', '本项目还没有音乐资产（可在左侧「音乐」标签生成音乐，或把配音放到 A2）'))
      for (const m of musics.slice(0, 40)) {
        const file = m.file || m.path
        const durUs = Math.round(Number(m.duration || m.seconds || 10) * US) || 10 * US
        const name = m.name || m.title || String(file).split(/[\\/]/).pop()
        const item = mk('button', 'cs-asset-item')
        item.title = `${name} · 点一下加到音乐轨 A2 的播放头`
        item.appendChild(mk('span', '', String(name).slice(0, 12)))
        item.appendChild(mk('small', '', 'A2'))
        item.onclick = () => deps.dispatchCmd('clip.add', { trackId: 'A2', kind: 'audio', file, name: String(name), startUs: C.playheadUs, durationUs: durUs }).catch(() => {})
        mBody.appendChild(item)
      }
      return
    }

    if (cat === 'text') {
      const addBody = group(box, 'lib.text.add', '新建字幕')
      const row = mk('div', 'cs-inline-input')
      const inp = mk('input', 'cs-lib-inp')
      inp.type = 'text'
      inp.placeholder = '输入字幕文字…'
      inp.value = C.newSubText || ''
      inp.oninput = () => { C.newSubText = inp.value }
      row.appendChild(inp)
      const btn = mk('button', 'cs-btn-sm primary', '加到播放头')
      btn.onclick = () => {
        const text = String(inp.value || '').trim() || '新字幕'
        deps.dispatchCmd('subtitle.add', { startUs: C.playheadUs, durationUs: 2 * US, text }).catch(() => {})
      }
      row.appendChild(btn)
      addBody.appendChild(row)
      addBody.appendChild(mk('div', 'cs-lib-note', '样式预设会作用到选中字幕；没选字幕时新建一条带样式的字幕。'))

      const stBody = group(box, 'lib.text.styles', '常用样式')
      const sgrid = cardGrid(stBody)
      for (const preset of TEXT_STYLE_PRESETS) {
        const card = mk('button', 'cs-style-card')
        const demo = mk('span', 'cs-style-demo', 'Aa')
        demo.style.color = preset.style.color
        demo.style.fontWeight = preset.style.bold ? 'bold' : 'normal'
        if (preset.style.stroke) demo.style.webkitTextStroke = '1.5px #000'
        if (preset.style.bg) demo.style.background = preset.style.bgColor
        card.appendChild(demo)
        card.appendChild(mk('span', 'cs-style-label', preset.label))
        card.onclick = () => {
          const cur = currentFound()
          if (cur && cur.clip.kind === 'text') {
            const merged = { ...(cur.clip.text?.style || {}), ...preset.style }
            commitPatch({ text: { style: merged } })
          } else {
            const text = String(C.newSubText || '').trim() || preset.label.replace(/字.*$/, '')
            deps.dispatchCmd('subtitle.add', { startUs: C.playheadUs, durationUs: 2 * US, text }).then((res) => {
              const newId = res?.changedClipIds?.[0] || C.lastAddedClipId || ''
              const cid2 = newId || findNewestTextClipId()
              if (cid2) deps.dispatchCmd('clip.update', { clipId: cid2, patch: { text: { style: preset.style } } }).catch(() => {})
            }).catch(() => {})
          }
        }
        sgrid.appendChild(card)
      }

      const lBody = group(box, 'lib.text.lines', '本章台词')
      const linesShots = (p?.shots || []).filter((s) => (s.chapterId || cid) === cid && deps.subtitleTextOfShot(s))
      if (!linesShots.length) lBody.appendChild(mk('div', 'cs-asset-empty', '这一章还没有台词'))
      for (const s of linesShots) {
        const txt = deps.subtitleTextOfShot(s)
        const item = mk('button', 'cs-asset-item')
        item.title = `${s.id}：${txt}（点一下加到播放头）`
        item.appendChild(mk('span', '', txt.slice(0, 10)))
        item.appendChild(mk('small', '', deps.shortShotNo(s.id)))
        item.onclick = () => deps.dispatchCmd('subtitle.add', { startUs: C.playheadUs, durationUs: 2 * US, text: txt }).catch(() => {})
        lBody.appendChild(item)
      }
      return
    }

    if (cat === 'anim') renderAnimPanel(box)
    else if (cat === 'trans') renderTransPanel(box)
    else if (cat === 'filter') renderFilterPanel(box)
    else if (cat === 'adjust') renderAdjustPanel(box)
  }

  function findNewestTextClipId() {
    if (!C.doc) return ''
    const t = (C.doc.tracks || []).find((tr) => tr.type === 'text')
    if (!t?.clips?.length) return ''
    return t.clips[t.clips.length - 1].id
  }

  // ---------------------------------------------------------------- 右栏剪映式属性面板

  function inspTabOf(kind) {
    const defaults = kind === 'text' ? 'text' : 'basic'
    const map = { ...(C.inspTabByKind || {}) }
    C.inspTabByKind = map
    return map[kind] || defaults
  }

  function setInspTab(kind, tab) {
    if (!C.inspTabByKind) C.inspTabByKind = {}
    C.inspTabByKind[kind] = tab
    renderInspector(true)
    // 切页签回到顶部（剪映也是每个页签从第一屏开始看）
    const sc = $('#cs-insp')?.querySelector?.('.cs-insp-scroll')
    if (sc) sc.scrollTop = 0
  }

  function renderInspector(force = false) {
    const d = docOf()
    const box = $('#cs-insp')
    if (!d || !box) return
    const cur = currentFound()
    const doc = C.doc
    const tab = cur ? inspTabOf(cur.clip.kind) : ''
    const sig = cur
      ? `clip|${cur.clip.id}|${cur.clip.kind}|${cur.track.id}|${cur.track.locked ? 1 : 0}|${tab}|${C.animSeg || 'in'}`
      : `draft|${C.doc ? doc.chapterId + '|' + (doc.revision || 0) : 'none'}`
    if (!force && !C._inspForce && sig === C._inspSig && box.children.length) return

    C._inspSig = sig
    C._inspForce = false
    box.innerHTML = ''
    box.className = 'cs-insp'

    // 顶部（片段名 + 页签）固定，内容单独滚动：剪映右栏就是这个结构，避免 sticky 缝隙透出
    const top = mk('div', 'cs-insp-top')
    const scroll = mk('div', 'cs-insp-scroll')
    box.appendChild(top)
    box.appendChild(scroll)

    if (!doc || !cur) {
      renderDraftParams(scroll)
      C._inspClipId = ''
      return
    }
    const clipChanged = String(cur.clip.id) !== String(C._inspClipId || '')
    C._inspClipId = String(cur.clip.id)

    // 头部信息小条（cs-insp-title 是旧样式/测试/e2e 共用的选择器，保留）
    const head = mk('div', 'cs-insp-head cs-insp-title')
    head.appendChild(mk('span', 'cs-insp-hname', cur.clip.kind === 'text' ? String(cur.clip.text?.content || cur.clip.name).slice(0, 10) : String(cur.clip.name || cur.clip.id)))
    head.appendChild(mk('span', 'cs-insp-htag', cur.track.id))
    if (cur.track.locked) head.appendChild(mk('span', 'cs-insp-lock', '已锁定'))
    top.appendChild(head)

    let tabs = []
    if (cur.clip.kind === 'video' || cur.clip.kind === 'image') {
      tabs = [['basic', '基础'], ['visual', '画面'], ['anim', '动效'], ['trans', '转场'], ['adjust', '调节']]
    } else if (cur.clip.kind === 'text') {
      tabs = [['text', '文本'], ['style', '样式'], ['anim', '动效']]
    } else {
      tabs = [['basic', '基础']]
    }
    // 若当前 tab 不在本类型的 tabs 中，回到第一个（切片段时保持同类记忆）
    let activeTab = tab
    if (!tabs.some(([k]) => k === activeTab)) {
      activeTab = tabs[0][0]
      if (C.inspTabByKind) C.inspTabByKind[cur.clip.kind] = activeTab
      else C.inspTabByKind = { [cur.clip.kind]: activeTab }
    }

    if (tabs.length > 1) {
      const bar = mk('div', 'cs-insp-tabs')
      bar.setAttribute?.('role', 'tablist')
      for (const [k, label] of tabs) {
        const b = mk('button', `cs-insp-tab${k === activeTab ? ' on' : ''}`, label)
        b.dataset.tab = k
        b.setAttribute?.('role', 'tab')
        b.setAttribute?.('aria-selected', k === activeTab ? 'true' : 'false')
        b.onclick = () => setInspTab(cur.clip.kind, k)
        bar.appendChild(b)
      }
      top.appendChild(bar)
    }

    const body = mk('div', 'cs-insp-body')
    body.dataset.tab = activeTab
    scroll.appendChild(body)

    const clip = cur.clip
    const track = cur.track
    if (activeTab === 'basic') renderInspBasic(body, clip, track)
    else if (activeTab === 'visual') renderInspVisual(body, clip, track)
    else if (activeTab === 'anim') renderAnimPanel(body)
    else if (activeTab === 'trans') renderTransPanel(body)
    else if (activeTab === 'adjust') { renderFilterPanel(body); renderAdjustPanel(body) }
    else if (activeTab === 'text') renderInspText(body, clip, track)
    else if (activeTab === 'style') renderInspStyle(body, clip, track)
    if (clipChanged) {
      try { scroll.scrollTop = 0 } catch { /* ignore */ }
    }
  }

  function renderInspectorForce() { renderInspector(true) }

  function renderDraftParams(box) {
    const wrap = mk('div', 'cs-draft')
    const h = mk('div', 'cs-draft-h')
    h.appendChild(mk('span', '', '草稿参数'))
    wrap.appendChild(h)
    const p = state.project
    const ch = chapterOf()
    const doc = C.doc
    const total = C.doc ? deps.totalUs() : 0
    let vCount = 0, tCount = 0, aCount = 0
    for (const t of doc?.tracks || []) {
      if (t.type === 'video') vCount += 1
      else if (t.type === 'text') tCount += 1
      else if (t.type === 'audio') aCount += 1
    }
    const w = doc?.width || 1080
    const hh = doc?.height || 1920
    const rows = [
      ['草稿名称', `${p?.title || '未命名'} · ${ch ? ch.name : '—'}`],
      ['保存位置', doc ? `edit/${doc.chapterId}.timeline.json（项目文件夹内）` : '项目文件夹/edit/（尚未建立）'],
      ['画幅比例', `${ratioText(w, hh)}`],
      ['分辨率', `${w}×${hh}`],
      ['帧率', `${doc?.fps || 30} fps`],
      ['总时长', fmtClock(total)],
      ['片段数', `${deps.clipCountOf ? deps.clipCountOf(doc) : (doc?.tracks || []).reduce((n, t) => n + (t.clips || []).length, 0)} 个`],
      ['轨道', `视频 ${vCount} · 字幕 ${tCount} · 音频 ${aCount}`],
      ['数据版本', doc ? `revision ${doc.revision || 0}（自动保存）` : '—'],
      ['导入方式', '本地项目镜头生成（时间线剪辑）'],
    ]
    for (const [k, v] of rows) {
      const row = mk('div', 'cs-kv-row')
      row.appendChild(mk('label', '', k))
      const val = mk('span', '', v)
      val.title = v
      row.appendChild(val)
      wrap.appendChild(row)
    }
    wrap.appendChild(mk('div', 'cs-draft-tip', '点选时间线上的片段可编辑速度、画面、动效、转场和调色；双击预览区或按空格播放。所有改动自动保存在项目 edit/ 目录。'))
    box.appendChild(wrap)
  }

  function renderInspBasic(host, clip, track) {
    const pos = group(host, 'basic.pos', '位置与时间')
    textRow(pos, '起点s', (clip.targetStartUs / US).toFixed(2), (val) => {
      const v = Number(val)
      if (Number.isFinite(v) && v >= 0) deps.dispatchCmd('clip.move', { clipId: clip.id, startUs: Math.round(v * US) }).catch(() => {})
    }, { type: 'number', step: '0.01', min: '0' })
    textRow(pos, '时长s', (clip.targetDurationUs / US).toFixed(2), (val) => {
      const v = Number(val)
      if (Number.isFinite(v) && v > 0) deps.dispatchCmd('clip.trim', { clipId: clip.id, durationUs: Math.round(v * US) }).catch(() => {})
    }, { type: 'number', step: '0.01', min: '0.1' })
    pos.appendChild(mk('div', 'cs-lib-note', `源入点 ${(clip.sourceInUs / US).toFixed(2)}s · 片段轨 ${track.id}`))

    const sp = group(host, 'basic.speed', '变速', { onReset: () => deps.dispatchCmd('clip.setSpeed', { clipId: clip.id, speed: 1 }) })
    sliderRow(sp, {
      label: '速度', min: 0.25, max: 4, step: 0.05, value: Number(clip.speed) || 1, unit: '×',
      onPreview: (v) => { /* 速度值本身不写 CSS */ },
      onCommit: (v) => deps.dispatchCmd('clip.setSpeed', { clipId: clip.id, speed: Number(v.toFixed(2)) }),
    })
    chips(sp, [
      { label: '0.5×', value: 0.5 }, { label: '0.75×', value: 0.75 }, { label: '1×', value: 1 },
      { label: '1.25×', value: 1.25 }, { label: '1.5×', value: 1.5 }, { label: '2×', value: 2 },
    ], Number(clip.speed || 1), (v) => deps.dispatchCmd('clip.setSpeed', { clipId: clip.id, speed: v }))
    sp.appendChild(mk('div', 'cs-lib-note', '变速后片段时长按比例变化（源内容跨度不变）。'))

    const vol = group(host, 'basic.vol', '声音', {
      onReset: () => deps.dispatchCmd('clip.update', { clipId: clip.id, patch: { volume: 1, muted: false } }),
    })
    sliderRow(vol, {
      label: '音量', min: 0, max: 2, step: 0.05, value: Number(clip.volume ?? 1), scale: 100, unit: '%',
      onPreview: () => {},
      onCommit: (v) => deps.dispatchCmd('clip.setVolume', { clipId: clip.id, volume: Number(v.toFixed(2)) }),
    })
    chips(vol, [
      { label: clip.muted ? '取消静音' : '片段静音', value: 'toggleMute' },
      { label: '0%', value: 0 }, { label: '100%', value: 1 }, { label: '150%', value: 1.5 },
    ], undefined, (v) => {
      if (v === 'toggleMute') deps.dispatchCmd('clip.update', { clipId: clip.id, patch: { muted: !clip.muted } })
      else deps.dispatchCmd('clip.setVolume', { clipId: clip.id, volume: v })
    })
    if (clip.kind === 'audio') {
      const fin = clip.animIn?.type === 'fade' ? Number(clip.animIn.durationUs) / US : 0
      sliderRow(vol, {
        label: '淡入', min: 0, max: 3, step: 0.05, value: fin, unit: 's',
        onPreview: () => {},
        onCommit: (v) => commitPatch({ animIn: v > 0.01 ? { type: 'fade', durationUs: Math.round(v * US) } : null }),
      })
      const fout = clip.animOut?.type === 'fadeOut' ? Number(clip.animOut.durationUs) / US : 0
      sliderRow(vol, {
        label: '淡出', min: 0, max: 3, step: 0.05, value: fout, unit: 's',
        onPreview: () => {},
        onCommit: (v) => commitPatch({ animOut: v > 0.01 ? { type: 'fadeOut', durationUs: Math.round(v * US) } : null }),
      })
    }
    vol.appendChild(mk('div', 'cs-lib-note', clip.kind === 'audio'
      ? '音量 / 淡入 / 淡出都写进剪映草稿（草稿音频段带 fade）；工作台预览暂不混播配音轨。'
      : '音量写入工程与剪映草稿；工作台预览播放的是主轨画面自带声音。'))
  }

  function renderInspVisual(host, clip, track) {
    const t = clip.transform || { x: 0, y: 0, scale: 1, rotation: 0 }
    const zoom = group(host, 'visual.scale', '缩放', {
      onReset: () => commitPatch({ transform: { ...(clip.transform || {}), scale: 1 } }),
    })
    sliderRow(zoom, {
      label: '缩放', min: 0.2, max: 4, step: 0.05, value: Number(t.scale) || 1, scale: 100, unit: '%',
      onPreview: (v) => previewClipVisual({ ...(clip.transform || {}), scale: v }, clip.opacity ?? 1),
      onCommit: (v) => commitPatch({ transform: { ...(clip.transform || {}), scale: v } }),
    })

    const pos = group(host, 'visual.pos', '位置与旋转', {
      onReset: () => commitPatch({ transform: { ...(clip.transform || {}), x: 0, y: 0, rotation: 0 } }),
    })
    sliderRow(pos, {
      label: 'X', min: -1080, max: 1080, step: 5, value: Number(t.x) || 0, unit: 'px',
      onPreview: (v) => previewClipVisual({ ...(clip.transform || {}), x: v }, clip.opacity ?? 1),
      onCommit: (v) => commitPatch({ transform: { ...(clip.transform || {}), x: v } }),
    })
    sliderRow(pos, {
      label: 'Y', min: -1920, max: 1920, step: 5, value: Number(t.y) || 0, unit: 'px',
      onPreview: (v) => previewClipVisual({ ...(clip.transform || {}), y: v }, clip.opacity ?? 1),
      onCommit: (v) => commitPatch({ transform: { ...(clip.transform || {}), y: v } }),
    })
    const rotRow = mk('div', 'cs-inline-acts')
    const rotReset = mk('button', 'cs-btn-sm ghost', '↺ 左旋 15°')
    rotReset.onclick = () => commitPatch({ transform: { ...(clip.transform || {}), rotation: (Number(t.rotation) || 0) - 15 } })
    const rotReset2 = mk('button', 'cs-btn-sm ghost', '旋转归零')
    rotReset2.onclick = () => commitPatch({ transform: { ...(clip.transform || {}), rotation: 0 } })
    rotRow.appendChild(rotReset)
    rotRow.appendChild(rotReset2)
    pos.appendChild(rotRow)
    sliderRow(pos, {
      label: '旋转', min: -180, max: 180, step: 1, value: Number(t.rotation) || 0, unit: '°',
      onPreview: (v) => previewClipVisual({ ...(clip.transform || {}), rotation: v }, clip.opacity ?? 1),
      onCommit: (v) => commitPatch({ transform: { ...(clip.transform || {}), rotation: v } }),
    })

    const op = group(host, 'visual.opacity', '不透明度')
    sliderRow(op, {
      label: '透明', min: 0, max: 1, step: 0.02, value: clip.opacity ?? 1, scale: 100, unit: '%',
      onPreview: (v) => previewClipVisual(clip.transform || {}, v),
      onCommit: (v) => commitPatch({ opacity: Number(v.toFixed(3)) }),
    })

    const flip = group(host, 'visual.flip', '旋转与翻转（写入剪映）')
    const fActs = mk('div', 'cs-inline-acts')
    const normDeg = (deg) => { let d = (((Number(deg) || 0) + 180) % 360 + 360) % 360 - 180; if (d === -180) d = 180; return Math.round(d) }
    const mkAct = (label, patchTf) => {
      const b = mk('button', 'cs-btn-sm', label)
      b.onclick = () => commitPatch({ transform: { ...(clip.transform || {}), ...patchTf } })
      fActs.appendChild(b)
    }
    mkAct(t.flipH ? '取消水平翻转' : '水平翻转', { flipH: !t.flipH })
    mkAct(t.flipV ? '取消垂直翻转' : '垂直翻转', { flipV: !t.flipV })
    mkAct('左转 90°', { rotation: normDeg((Number(t.rotation) || 0) - 90) })
    mkAct('右转 90°', { rotation: normDeg((Number(t.rotation) || 0) + 90) })
    flip.appendChild(fActs)
    flip.appendChild(mk('div', 'cs-lib-note', '翻转与旋转写进剪映草稿的片段画面（clip.flip / clip.rotation）。'))

    const align = group(host, 'visual.align', '对齐画布')
    const w = Number(C.doc?.width) || 1080
    const h = Number(C.doc?.height) || 1920
    const sc0 = Number(t.scale) > 0 ? Number(t.scale) : 1
    const agrid = mk('div', 'cs-align-grid')
    const alignDefs = [
      ['alignL', '左对齐', () => ({ x: Math.round((w * (sc0 - 1)) / 2) })],
      ['alignC', '水平居中', () => ({ x: 0 })],
      ['alignR', '右对齐', () => ({ x: Math.round((w * (1 - sc0)) / 2) })],
      ['alignT', '顶对齐', () => ({ y: Math.round((h * (sc0 - 1)) / 2) })],
      ['alignM', '垂直居中', () => ({ y: 0 })],
      ['alignB', '底对齐', () => ({ y: Math.round((h * (1 - sc0)) / 2) })],
    ]
    for (const [ico, label, fn] of alignDefs) {
      const b = mk('button', 'cs-btn-sm cs-align-btn')
      b.innerHTML = ICONS[ico] || label
      b.dataset.tip = label
      b.setAttribute?.('aria-label', label)
      b.title = ''
      b.onclick = () => {
        if (Math.abs(sc0 - 1) < 0.005) {
          toast('缩放 100% 时片段正好铺满画布；先把缩放调小（画中画）再对齐才有位移', 'info')
          return
        }
        commitPatch({ transform: { ...(clip.transform || {}), ...fn() } })
      }
      agrid.appendChild(b)
    }
    align.appendChild(agrid)
    align.appendChild(mk('div', 'cs-lib-note', '对齐以画布边缘 / 中线为基准（剪映「位置大小」里那排对齐键）；缩放 100% 时没有可见位移。'))

    const blend = group(host, 'visual.blend', '混合模式（仅预览）')
    chips(blend, BLEND_MODES.map((b) => ({ label: b.label, value: b.key })), clip.blend || 'normal', (v) => commitPatch({ blend: v === 'normal' ? null : v }))
    blend.appendChild(mk('div', 'cs-lib-note', '混合模式在工作台实时预览；导出时列入「未写入」提示（剪映草稿字段未在本机验证）。'))

    const mask = group(host, 'visual.mask', '蒙版（仅预览）')
    const curMask = typeof clip.mask === 'string' ? clip.mask : clip.mask?.type || 'none'
    const maskIcon = {
      none: '<circle cx="12" cy="12" r="8"/><path d="M6 18 18 6"/>',
      linear: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 12h16"/>',
      mirror: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 8.5h16M4 15.5h16"/>',
      circle: '<circle cx="12" cy="12" r="7"/>',
      rect: '<rect x="6" y="5" width="12" height="14" rx="1.5"/>',
      heart: '<path d="M12 20s-7-4.35-7-9a4 4 0 0 1 7-2.65A4 4 0 0 1 19 11c0 4.65-7 9-7 9z"/>',
      star: '<path d="m12 4 2.4 5 5.6.8-4 3.9.9 5.5-4.9-2.6L7.1 19.2 8 13.7 4 9.8 9.6 9z"/>',
    }
    const mgrid = mk('div', 'cs-card-grid cs-mask-grid')
    for (const m of MASK_PRESETS) {
      const card = mk('button', `cs-mini-card cs-mask-card${curMask === m.key ? ' on' : ''}`)
      const ic = mk('span', 'cs-mask-ico')
      ic.innerHTML = `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${maskIcon[m.key] || ''}</svg>`
      card.appendChild(ic)
      card.appendChild(mk('span', 'cs-mc-l', m.label))
      card.onclick = () => commitPatch({ mask: m.key === 'none' ? null : { type: m.key } })
      mgrid.appendChild(card)
    }
    mask.appendChild(mgrid)
    mask.appendChild(mk('div', 'cs-lib-note', '蒙版是工作台实时形状预览（爱心 / 星形用多边形近似）；导出时列入「未写入」提示。'))

    const all = group(host, 'visual.reset', '整体复位')
    const btn = mk('button', 'cs-btn-sm', '复位全部画面参数')
    btn.onclick = () => commitPatch({ transform: null, opacity: 1, blend: null, mask: null })
    all.appendChild(btn)
  }

  function previewClipVisual(transform, opacity) {
    const v = $('#cs-video')
    if (!v) return
    const w = Number(C.doc?.width) || 1080
    const h = Number(C.doc?.height) || 1920
    const kx = (Number(v.clientWidth) || w) / w
    const ky = (Number(v.clientHeight) || h) / h
    const x = (Number(transform.x) || 0) * kx
    const y = (Number(transform.y) || 0) * ky
    const sc = Number(transform.scale) > 0 ? Number(transform.scale) : 1
    const sx = transform.flipH ? -sc : sc
    const sy = transform.flipV ? -sc : sc
    const rot = Number(transform.rotation) || 0
    v.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) scale(${sx.toFixed(4)}, ${sy.toFixed(4)}) rotate(${rot.toFixed(2)}deg)`
    v.style.opacity = String(Math.max(0, Math.min(1, Number(opacity) || 0)))
  }

  function renderInspText(host, clip, track) {
    const t = group(host, 'text.content', '文本内容')
    const ta = mk('textarea', 'cs-ta')
    ta.value = String(clip.text?.content || '')
    ta.onchange = () => {
      const txt = String(ta.value || '').trim()
      if (!txt) { toast('字幕内容不能为空', 'warn'); ta.value = String(clip.text?.content || ''); return }
      deps.dispatchCmd('subtitle.setText', { clipId: clip.id, text: txt }).catch(() => {})
    }
    t.appendChild(ta)
    const pos = group(host, 'text.time', '时间')
    textRow(pos, '起点s', (clip.targetStartUs / US).toFixed(2), (val) => {
      const v = Number(val)
      if (Number.isFinite(v) && v >= 0) deps.dispatchCmd('clip.move', { clipId: clip.id, startUs: Math.round(v * US) })
    }, { type: 'number', step: '0.01' })
    textRow(pos, '时长s', (clip.targetDurationUs / US).toFixed(2), (val) => {
      const v = Number(val)
      if (Number.isFinite(v) && v > 0) deps.dispatchCmd('clip.trim', { clipId: clip.id, durationUs: Math.round(v * US) })
    }, { type: 'number', step: '0.01' })
  }

  function renderInspStyle(host, clip, track) {
    const st = clip.text?.style || {}
    const font = group(host, 'style.font', '字体与大小')
    sliderRow(font, {
      label: '字号', min: 24, max: 110, step: 2, value: Math.round(Number(st.size || 9) * 6), unit: 'px',
      onPreview: () => {},
      onCommit: (v) => commitPatch({ text: { style: { ...st, size: Math.round((v / 6) * 10) / 10 } } }),
    })
    chips(font, [
      { label: st.bold ? '粗体：开' : '粗体：关', value: 'b' },
      { label: '左对齐', value: 'left' }, { label: '居中', value: 'center' }, { label: '右对齐', value: 'right' },
    ], undefined, (v) => {
      if (v === 'b') commitPatch({ text: { style: { ...st, bold: !st.bold } } })
      else commitPatch({ text: { style: { ...st, align: v } } })
    })

    const col = group(host, 'style.color', '颜色与描边')
    const swWrap = mk('div', 'cs-swatches')
    for (const c of COLOR_SWATCHES) {
      const b = mk('button', `cs-swatch${(st.color || '#FFFFFF').toUpperCase() === c.toUpperCase() ? ' on' : ''}`)
      b.style.background = c
      b.title = c
      b.onclick = () => commitPatch({ text: { style: { ...st, color: c } } })
      swWrap.appendChild(b)
    }
    col.appendChild(swWrap)
    chips(col, [
      { label: st.stroke ? '描边：开' : '描边：关', value: 'stroke' },
      { label: st.bg ? '底色：开' : '底色：关', value: 'bg' },
    ], undefined, (v) => {
      if (v === 'stroke') commitPatch({ text: { style: { ...st, stroke: !st.stroke, strokeColor: st.strokeColor || '#000000' } } })
      else commitPatch({ text: { style: { ...st, bg: !st.bg, bgColor: st.bgColor || '#000000' } } })
    })
    textRow(col, '描边色', st.strokeColor || '#000000', (v) => commitPatch({ text: { style: { ...st, stroke: true, strokeColor: v } } }))
    textRow(col, '底色', st.bgColor || '#1B1512', (v) => commitPatch({ text: { style: { ...st, bg: true, bgColor: v } } }))

    // 字幕也可以加动效（复用时间线 transform / opacity 采样）
    const pos = group(host, 'style.pos', '位置微调')
    sliderRow(pos, {
      label: 'Y', min: -300, max: 300, step: 4, value: Number(clip.transform?.y) || 0, unit: 'px',
      onPreview: () => {},
      onCommit: (v) => commitPatch({ transform: { ...(clip.transform || {}), y: v } }),
    })
  }

  // ---------------------------------------------------------------- 导出剪映草稿

  async function exportDraft() {
    if (!C.doc) { toast('还没有时间线：先铺轨再导出剪映草稿', 'warn'); return { ok: false } }
    const yes = typeof deps.confirmBox === 'function'
      ? await deps.confirmBox({
        title: '导出剪映草稿？',
        desc: '会把当前时间线写进剪映草稿目录：转场用真实免费转场卡、动效用剪映原生关键帧、翻转/位置/缩放、字幕样式、音量/变速/淡入淡出都写入；调色、滤镜、混合模式、蒙版只在工作台预览，结果里会逐条列出未写入项。',
        okText: '导出剪映草稿',
        cancelText: '取消',
      })
      : true
    if (!yes) return { ok: false, canceled: true }
    C._exporting = true
    try {
      const r = await api.timelineExportDraft(state.project.id, chapterIdOf(), {})
      const data = r && r.ok !== undefined && 'data' in r ? (r.ok ? r.data : { ok: false, error: r.error }) : r
      showExportResult(data)
      return data
    } catch (e) {
      const err = { ok: false, error: String(e?.message || e) }
      showExportResult(err)
      return err
    } finally {
      C._exporting = false
    }
  }

  function showExportResult(data) {
    const box = $('#cs-export-result')
    if (!box || !docOf()) return
    box.hidden = false
    box.innerHTML = ''
    const ok = data && data.ok !== false
    const head = mk('div', 'cs-export-head')
    head.appendChild(mk('b', '', ok ? '剪映草稿已导出' : '导出失败'))
    const close = mk('button', 'cs-ic', '✕')
    close.onclick = () => { box.hidden = true }
    head.appendChild(close)
    box.appendChild(head)
    const body = mk('div', 'cs-export-body')
    if (!ok) {
      body.appendChild(mk('div', 'cs-export-err', data?.error || '未知错误'))
    } else {
      body.appendChild(mk('div', 'cs-export-ok', `${data.name} · ${Number(data.seconds || 0).toFixed(1)}s · ${data.clips} 段画面`))
      body.appendChild(mk('div', 'cs-lib-note', data.dir || ''))
      const ws = Array.isArray(data.warnings) ? data.warnings : []
      if (ws.length) {
        body.appendChild(mk('div', 'cs-export-warn-h', `注意：${ws.length} 条未写入 / 提醒事项`))
        for (const w of ws.slice(0, 30)) body.appendChild(mk('div', 'cs-export-warn', '· ' + w))
      } else {
        body.appendChild(mk('div', 'cs-export-ok', '全部内容（转场 / 动效关键帧 / 字幕样式 / 音量变速）已写入。'))
      }
      body.appendChild(mk('div', 'cs-lib-note', '剪映开着的话要重开剪映才看得到新草稿。'))
    }
    box.appendChild(body)
    const acts = mk('div', 'cs-export-actions')
    if (ok) {
      const open = mk('button', 'cs-btn cs-primary', '打开草稿文件夹')
      open.onclick = () => { try { api.jianyingOpen?.(data.dir) } catch { /* ignore */ } }
      acts.appendChild(open)
    }
    const close2 = mk('button', 'cs-btn', '知道了')
    close2.onclick = () => { box.hidden = true }
    acts.appendChild(close2)
    box.appendChild(acts)
  }

  return {
    renderLibrary,
    renderInspector,
    renderInspectorForce,
    setLibCat,
    setInspTab,
    exportDraft,
    showExportResult,
    LIB_CATS,
  }
}
