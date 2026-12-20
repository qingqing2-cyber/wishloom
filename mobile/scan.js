/**
 * 扫码配对：打开摄像头扫电脑上那张二维码，解出来直接配对（不用手打 8 位码）。
 *
 * 三档解码：
 *  1. 系统自带 BarcodeDetector（Android Chrome / Edge，快且省电）
 *  2. 退回 jsQR（iOS Safari 没有 BarcodeDetector，只能纯 JS 解）
 * 摄像头本身要 secure context：https、localhost，或 Capacitor 的 https://localhost。
 * 局域网 http://192.168.x.x 下浏览器直接不给摄像头 —— 调用方要提前判 cameraAvailable()。
 */
import * as U from './ui.js'

const { h } = U

let active = null // 当前打开的扫码面板 { close, mask }

/** 这个环境能不能开摄像头（不是能不能解二维码）。 */
export function cameraAvailable() {
  return Boolean(
    typeof navigator !== 'undefined' &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.getUserMedia === 'function' &&
      (typeof window === 'undefined' || window.isSecureContext !== false),
  )
}

/** 按需加载 jsQR（256KB，别放首屏）。UMD 会把自己挂到 window.jsQR 上。 */
function loadJsQr(timeoutMs = 12000) {
  if (typeof globalThis.jsQR === 'function') return Promise.resolve(globalThis.jsQR)
  return new Promise((resolve, reject) => {
    const s = document.createElement('script')
    s.src = '/vendor/jsQR.js?v=1'
    s.async = true
    const timer = setTimeout(() => {
      s.remove()
      reject(new Error('扫码组件加载超时（检查网络后重试）'))
    }, timeoutMs)
    s.onload = () => {
      clearTimeout(timer)
      if (typeof globalThis.jsQR === 'function') resolve(globalThis.jsQR)
      else reject(new Error('扫码组件没加载成功'))
    }
    s.onerror = () => {
      clearTimeout(timer)
      s.remove()
      reject(new Error('扫码组件加载失败（检查网络后重试）'))
    }
    document.head.appendChild(s)
  })
}

function nativeDetector() {
  try {
    if (typeof globalThis.BarcodeDetector !== 'function') return null
    const fmts = globalThis.BarcodeDetector.getSupportedFormats
      ? globalThis.BarcodeDetector.getSupportedFormats()
      : Promise.resolve([])
    void fmts
    return new globalThis.BarcodeDetector({ formats: ['qr_code'] })
  } catch {
    return null
  }
}

export function closeScanner() {
  if (!active) return
  const a = active
  active = null
  try {
    a.close()
  } catch {
    /* 忽略 */
  }
}

/**
 * 打开扫码面板。解到内容就 onText(text) 并自动关掉。
 * @returns {Promise<void>} 摄像头起来才 resolve；起不来抛错（调用方给提示）
 */
export async function openScanner({ onText, onCancel } = {}) {
  if (!cameraAvailable()) {
    const e = new Error('NO_CAMERA')
    e.code = 'NO_CAMERA'
    throw e
  }
  closeScanner()

  const video = h('video', { class: 'scan-video', playsinline: 'true', autoplay: 'true', muted: 'true' })
  const tip = h('div', { class: 'scan-tip', text: '把电脑上的二维码放进方框，自动识别' })
  const stop = () => {
    try {
      video.pause()
    } catch {
      /* 忽略 */
    }
    const s = video.srcObject
    video.srcObject = null
    if (s && typeof s.getTracks === 'function') for (const t of s.getTracks()) t.stop()
  }
  const close = (notify = true) => {
    stop()
    try {
      mask.remove()
    } catch {
      /* 忽略 */
    }
    document.body.classList.remove('scanning')
    if (notify) onCancel?.()
  }
  const closeBtn = h('button', { class: 'scan-close', type: 'button', 'aria-label': '关闭扫码', onclick: () => close(true) }, '✕')
  const manualBtn = h('button', { class: 'btn ghost scan-manual', type: 'button', onclick: () => close(true) }, '识别不了？手动填配对码')
  const frame = h('div', { class: 'scan-frame' })
  const mask = h('div', { class: 'scan-mask' }, video, frame,
    h('div', { class: 'scan-top' }, h('span', { class: 'scan-title' }), closeBtn),
    tip,
    manualBtn,
  )
  mask.querySelector('.scan-title').textContent = '扫电脑上的配对二维码'
  document.body.classList.add('scanning')
  document.body.appendChild(mask)

  let stream
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    })
  } catch (err) {
    mask.remove()
    document.body.classList.remove('scanning')
    const e = new Error(
      /NotAllowed|Permission/i.test(String(err?.name || ''))
        ? '摄像头权限被拒了。到手机系统设置里允许「相机」后重试，或手动填配对码。'
        : String(err?.message || '打不开摄像头'),
    )
    e.code = 'CAMERA_DENIED'
    throw e
  }

  video.srcObject = stream
  try {
    await video.play()
  } catch {
    /* iOS 偶发：静音+playsinline 后一般能自动播，真不行也不影响取帧 */
  }

  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  const detector = nativeDetector()
  let raf = 0
  let stopped = false
  let last = 0
  let busy = false
  let got = false

  const finish = (text) => {
    if (got) return
    got = true
    close(false)
    onText?.(text)
  }

  const tick = async (ts) => {
    if (stopped) return
    raf = requestAnimationFrame(tick)
    if (busy || ts - last < 110) return // 约 9 帧/秒，够快也不烫手
    last = ts
    const vw = video.videoWidth
    const vh = video.videoHeight
    if (!vw || !vh) return
    busy = true
    try {
      const scale = Math.min(1, 720 / Math.max(vw, vh))
      const w = Math.max(1, Math.round(vw * scale))
      const hgt = Math.max(1, Math.round(vh * scale))
      if (canvas.width !== w || canvas.height !== hgt) {
        canvas.width = w
        canvas.height = hgt
      }
      ctx.drawImage(video, 0, 0, w, hgt)
      let text = ''
      if (detector) {
        try {
          const list = await detector.detect(canvas)
          if (list && list.length) text = String(list[0].rawValue || '')
        } catch {
          /* 这一帧识别失败不算错 */
        }
      }
      if (!text) {
        const jsQR = await loadJsQr()
        const img = ctx.getImageData(0, 0, w, hgt)
        const r = jsQR(img.data, w, hgt, { inversionAttempts: 'dontInvert' })
        if (r && r.data) text = String(r.data)
      }
      if (text) finish(text)
    } catch (e) {
      // jsQR 加载失败之类：停掉循环，把原因说出来，别让人对着黑框等
      stopped = true
      if (raf) cancelAnimationFrame(raf)
      tip.className = 'scan-tip err'
      tip.textContent = e?.message || '识别出错了'
    } finally {
      busy = false
    }
  }
  raf = requestAnimationFrame(tick)

  active = {
    close: () => {
      stopped = true
      if (raf) cancelAnimationFrame(raf)
      close(false)
    },
    mask,
  }
}
