/**
 * 许愿台界面图标（2026-12-24）：自己画的极简线性 SVG，不引外部图标库、不贴参考图。
 *
 * 统一 24×24 视口 + currentColor，浅色/深色主题自动跟着走。
 * 只用于按钮装饰，全是静态字符串 —— 绝不接受用户输入拼进 SVG。
 */

const svg = (body, size = 16, extra = '') =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ${extra}>${body}</svg>`

export const ICONS = Object.freeze({
  // 对话框底部四个动作
  trash: svg('<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 11v5M14 11v5"/>'),
  stop: svg('<rect x="6" y="6" width="12" height="12" rx="2.6" fill="currentColor" stroke="none"/>'),
  send: svg('<path d="M12 19V5M5.5 11.5L12 5l6.5 6.5"/>'),
  sparkle: svg(
    '<path d="M11.5 3l1.6 5.1L18 9.7l-4.9 1.6L11.5 16.4l-1.6-5.1L5 9.7l4.9-1.6L11.5 3z"/>' +
    '<path d="M18.5 15.5l.7 2.3 2.3.7-2.3.7-.7 2.3-.7-2.3-2.3-.7 2.3-.7.7-2.3z"/>',
  ),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  close: svg('<path d="M6 6l12 12M18 6L6 18"/>'),

  // 「+」菜单里的分类
  file: svg('<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/>'),
  skill: svg('<path d="M12 3l2.2 4.5 5 .7-3.6 3.5.9 5-4.5-2.4-4.5 2.4.9-5L4.8 8.2l5-.7L12 3z"/>'),
  character: svg('<circle cx="12" cy="8" r="4"/><path d="M4.5 20a7.5 7.5 0 0 1 15 0"/>'),
  settings: svg('<path d="M4 7h16M4 12h16M4 17h16"/><circle cx="9" cy="7" r="2" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="2" fill="currentColor" stroke="none"/><circle cx="11" cy="17" r="2" fill="currentColor" stroke="none"/>'),
  outline: svg('<path d="M5 5h14M5 10h10M5 15h14M5 20h8"/>'),
  chapter: svg('<path d="M6 3h12v18H6z"/><path d="M9 8h6M9 12h6M9 16h4"/>'),
  manuscript: svg('<path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5M10 13h6M10 17h6"/>'),
  image: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="M4 17l5-5 4 4 3-3 4 4"/>'),
  video: svg('<rect x="3" y="6" width="14" height="12" rx="2"/><path d="M17 10l4-2v8l-4-2"/>'),
  music: svg('<path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/>'),
  lines: svg('<path d="M4 7h12M4 12h16M4 17h10"/>'),
  edit: svg('<path d="M4 19h16M6 15l9-9 3 3-9 9H6z"/>'),
  suggest: svg('<path d="M12 3a6 6 0 0 0-3 11v3h6v-3a6 6 0 0 0-3-11zM9 20h6"/>'),
  thread: svg('<path d="M3 17c3.5 0 4.5-10 8-10s4 10 7 10 3-5 3-7"/><circle cx="3" cy="17" r="1.7"/><circle cx="11" cy="7" r="1.7"/><circle cx="21" cy="10" r="1.7"/>'),
  library: svg('<path d="M4 4h4v16H4zM10 4h4v16h-4z"/><path d="M15.5 5l3.6-.9 3.4 14.6-3.6.9z"/><path d="M5 7h2M11 7h2"/>'),
  // 角色关系网：三个节点 + 连线
  relation: svg('<circle cx="12" cy="5.5" r="2.4"/><circle cx="5" cy="18" r="2.4"/><circle cx="19" cy="18" r="2.4"/><path d="M10.8 7.6L6.2 15.8M13.2 7.6l4.6 8.2M7.4 18h9.2"/>'),
  // 语音输入（2026-12-25）：mic = 转文字；wave = 直接发语音
  mic: svg('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0"/><path d="M12 18v3"/><path d="M9 21h6"/>'),
  wave: svg('<path d="M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4"/>'),
  check: svg('<path d="m4.5 12.5 5 5L20 7"/>'),

  // —— 剪辑工作台（2026-12-25 第二轮：图标工具条 / 右键菜单，统一线性风格）——
  undo: svg('<path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>'),
  redo: svg('<path d="m15 14 5-5-5-5"/><path d="M20 9H10a6 6 0 0 0 0 12h3"/>'),
  split: svg('<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.12 15.88"/><path d="M14.47 14.48 20 20"/><path d="M8.12 8.12 12 12"/>'),
  magnet: svg('<path d="M6 3v10a6 6 0 0 0 12 0V3h-4v10a2 2 0 0 1-4 0V3Z"/><path d="M6 7h4"/><path d="M14 7h4"/>'),
  wide: svg('<path d="M15 3h6v6"/><path d="M9 21H3v-6"/><path d="m21 3-7 7"/><path d="m3 21 7-7"/>'),
  refresh: svg('<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>'),
  boardNodes: svg('<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8.6 13.5 6.8 4M15.4 6.5l-6.8 4"/>'),
  back: svg('<path d="M19 12H5"/><path d="m12 19-7-7 7-7"/>'),
  framePrev: svg('<path d="M19 20 9 12l10-8v16Z"/><path d="M5 19V5"/>'),
  frameNext: svg('<path d="m5 4 10 8-10 8V4Z"/><path d="M19 5v14"/>'),
  play: svg('<path d="M6 3 20 12 6 21V3Z"/>'),
  pause: svg('<rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/>'),
  fitView: svg('<path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/>'),
  zoomIn: svg('<path d="M5 12h14"/><path d="M12 5v14"/>'),
  zoomOut: svg('<path d="M5 12h14"/>'),
  zoomFit: svg('<path d="M7 12h10"/><path d="m10 9-3 3 3 3"/><path d="m14 9 3 3-3 3"/>'),
  film: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16"/><path d="M17 4v16"/><path d="M3 9h4"/><path d="M3 15h4"/><path d="M17 9h4"/><path d="M17 15h4"/>'),
  locate: svg('<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="1.5"/><path d="M12 2v3"/><path d="M12 19v3"/><path d="M2 12h3"/><path d="M19 12h3"/>'),
  copy: svg('<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>'),
  mute: svg('<path d="M11 5 6 9H3v6h3l5 4V5Z"/><path d="m17 9 5 6"/><path d="m22 9-5 6"/>'),
  eye: svg('<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>'),
  eyeOff: svg('<path d="m3 3 18 18"/><path d="M10.6 5.2A9.8 9.8 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4.2"/><path d="M6.6 6.6A17 17 0 0 0 2 12s3.5 7 10 7a9.5 9.5 0 0 0 4.4-1.1"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>'),
  lock: svg('<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'),
  home: svg('<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/>'),
  type: svg('<path d="M5 6V4h14v2"/><path d="M12 4v16"/><path d="M8 20h8"/>'),
  bolt: svg('<path d="M13 2 4.5 13H11l-1 9 8.5-11H12z"/>'),
  shuffle: svg('<path d="M4 7h4l7 10h4"/><path d="m16 14 3 3-3 3"/><path d="M4 17h4"/><path d="m16 4 3 3-3 3"/>'),
  palette: svg('<path d="M12 3a9 9 0 1 0 0 18c1.7 0 2.3-1.2 1.7-2.5-.6-1.3.3-2.6 1.8-2.6H17a4 4 0 0 0 4-4c0-4.9-4-8.9-9-8.9z"/><circle cx="7.5" cy="10.5" r="1"/><circle cx="10.5" cy="7" r="1"/><circle cx="15" cy="7.5" r="1"/>'),
  sliders: svg('<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>'),
  export: svg('<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/>'),
  // —— 对齐画布（照剪映「位置大小」对齐排，2026-12-25 第四轮实勘）——
  alignL: svg('<path d="M3 4v16"/><rect x="6" y="7" width="12" height="10" rx="1.5"/>'),
  alignC: svg('<path d="M12 3v18"/><rect x="5" y="7" width="14" height="10" rx="1.5"/>'),
  alignR: svg('<path d="M21 4v16"/><rect x="6" y="7" width="12" height="10" rx="1.5"/>'),
  alignT: svg('<path d="M4 3h16"/><rect x="7" y="6" width="10" height="12" rx="1.5"/>'),
  alignM: svg('<path d="M3 12h18"/><rect x="7" y="5" width="10" height="14" rx="1.5"/>'),
  alignB: svg('<path d="M4 21h16"/><rect x="7" y="6" width="10" height="12" rx="1.5"/>'),
  cut: svg('<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.12 15.88"/><path d="M14.47 14.48 20 20"/><path d="M8.12 8.12 12 12"/>'),
  flipH: svg('<path d="M12 3v18"/><path d="M8 8 3 12l5 4z"/><path d="m16 8 5 4-5 4z"/>'),
  flipV: svg('<path d="M3 12h18"/><path d="M8 8 12 3l4 5z"/><path d="M8 16l4 5 4-5z"/>'),
})

/** 给按钮装图标（只吃白名单里的名字，不拼用户字符串）。 */
export function setIcon(button, name, size = 16) {
  if (!button || !Object.prototype.hasOwnProperty.call(ICONS, name)) return
  button.innerHTML = ICONS[name]
  button.setAttribute('aria-label', button.dataset.tip || name)
}

/** 上下文用量环：pct 0–100，画一圈进度；中间留空，跟 WorkBuddy 那个环一个意思。 */
export function contextRing(pct = 0, size = 22) {
  const r = 8.5
  const c = 2 * Math.PI * r
  const p = Math.max(0, Math.min(100, Number(pct) || 0))
  const dash = (c * p / 100).toFixed(2)
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" aria-hidden="true">` +
    `<circle cx="12" cy="12" r="${r}" stroke="currentColor" stroke-opacity=".22" stroke-width="2.6"/>` +
    `<circle cx="12" cy="12" r="${r}" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" ` +
    `stroke-dasharray="${dash} ${c.toFixed(2)}" transform="rotate(-90 12 12)"/>` +
    `<circle cx="12" cy="12" r="2.4" fill="currentColor" fill-opacity=".75"/>` +
    `</svg>`
}

/** 给某个按钮挂一条悬停提示（data-tip 用 CSS 显示；同时给 aria-label）。 */
export function setTip(button, text) {
  if (!button) return
  button.dataset.tip = String(text || '')
  button.setAttribute('aria-label', String(text || ''))
  button.removeAttribute('title') // 不跟原生 title 叠两条提示
}
