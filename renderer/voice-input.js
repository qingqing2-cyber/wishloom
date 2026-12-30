/**
 * 输入框语音输入（2026-12-25）—— 两个键，走哪条路由你自己判断模型能力。
 *
 *   「转文字」（mic）：录完送 core/asr.js 转写（本地 whisper 优先、云端兜底），文字插进
 *                     输入框光标处；设置里可开「转写完自动发送」。
 *   「发送语音」（wave）：录完先进试听预览栏（可播放 / 重录 / 取消），点「确定发送」才把
 *                     WAV 以 input_audio 内容块发给模型 —— 只有模型原生支持音频输入时才该用。
 *
 * 录音为什么自己编 WAV：OpenAI 的 input_audio 只认 wav/mp3，本地 faster-whisper 也直接吃
 * wav；用 MediaRecorder 录 webm/opus 还得靠 ffmpeg 再转一道，多一个失败点。
 *
 * 两个模式（短剧 / 小说）共用本模块；按钮由 HTML 里放两个空 <button>，图标在这里注入。
 */
import { ICONS, setIcon, setTip } from './icons.js'

const TARGET_RATE = 16000
const MAX_SECONDS = 120
const MIN_SECONDS = 0.35

const fmtDur = (sec) => {
  const s = Math.max(0, Math.round(Number(sec) || 0))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

const clipText = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/**
 * 多段 Float32 PCM → 16k 单声道 16bit WAV（Uint8Array）。
 * 采样率不是 16k 时按窗口均值重采样（录音设备常见 48k）。
 */
export function encodeWav(chunks, sampleRate = 48000, { targetRate = TARGET_RATE } = {}) {
  const list = (Array.isArray(chunks) ? chunks : []).filter((x) => x && x.length)
  let total = 0
  for (const c of list) total += c.length
  const merged = new Float32Array(total)
  let at = 0
  for (const c of list) {
    merged.set(c, at)
    at += c.length
  }
  const ratio = Number(sampleRate) > 0 ? Number(sampleRate) / targetRate : 1
  const outLen = Math.max(0, Math.round(merged.length / ratio))
  const pcm = new Int16Array(outLen)
  for (let i = 0; i < outLen; i += 1) {
    const s = Math.floor(i * ratio)
    const e = Math.max(s + 1, Math.floor((i + 1) * ratio))
    let sum = 0
    let n = 0
    for (let k = s; k < e && k < merged.length; k += 1) {
      sum += merged[k]
      n += 1
    }
    const v = n ? sum / n : 0
    pcm[i] = Math.max(-1, Math.min(1, v)) * 32767
  }
  const bytes = new Uint8Array(44 + pcm.length * 2)
  const view = new DataView(bytes.buffer)
  const str = (off, s) => { for (let i = 0; i < s.length; i += 1) view.setUint8(off + i, s.charCodeAt(i)) }
  str(0, 'RIFF')
  view.setUint32(4, 36 + pcm.length * 2, true)
  str(8, 'WAVE')
  str(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // 单声道
  view.setUint32(24, targetRate, true)
  view.setUint32(28, targetRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  str(36, 'data')
  view.setUint32(40, pcm.length * 2, true)
  for (let i = 0; i < pcm.length; i += 1) view.setInt16(44 + i * 2, pcm[i], true)
  return bytes
}

/** Uint8Array → base64（分块，避免大数组拼字符串爆栈）。 */
export function base64Of(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let out = ''
  const step = 0x8000
  for (let i = 0; i < arr.length; i += step) {
    out += String.fromCharCode.apply(null, arr.subarray(i, i + step))
  }
  return btoa(out)
}

/** 历史语音没有原始 PCM 时，按时长生成一排稳定的柱高（纯装饰，刷新不会变）。 */
function pseudoBars(seed = 3, count = 18) {
  const out = []
  let x = Math.max(1, Math.round(Number(seed) * 97))
  for (let i = 0; i < count; i += 1) {
    x = (x * 9301 + 49297) % 233280
    out.push(0.25 + (x / 233280) * 0.6)
  }
  return out
}

/** 从 WAV 的 PCM 数据算一排波形柱高（0–1，纯装饰）。 */
function waveBars(bytes, count = 22) {
  const bars = new Array(count).fill(0.3)
  try {
    const pcm = new Int16Array(bytes.buffer, bytes.byteOffset + 44, Math.floor((bytes.length - 44) / 2))
    if (!pcm.length) return bars
    const per = Math.max(1, Math.floor(pcm.length / count))
    for (let i = 0; i < count; i += 1) {
      let sum = 0
      const s = i * per
      for (let k = s; k < s + per && k < pcm.length; k += 1) sum += Math.abs(pcm[k])
      bars[i] = Math.min(1, (sum / per / 32768) * 3.2)
    }
    // 按本段最大音量归一化：小声说话也能看出起伏，不然整排都是 3px 的小点
    const max = Math.max(...bars)
    if (max > 0.02) for (let i = 0; i < bars.length; i += 1) bars[i] = Math.max(0.12, Math.min(1, bars[i] / max))
  } catch { /* 波形只是装饰，算不出就默认高度 */ }
  return bars
}

/**
 * 历史气泡里的语音小卡：播放 / 暂停 + 时长 + 波形。
 * audio 可以是历史项（path 走 manju://）或刚录的（dataBase64 / previewUrl）。
 */
export function renderAgentAudio(audio, mediaUrl = () => '', doc = globalThis.document) {
  const item = Array.isArray(audio) ? audio[0] : audio
  if (!item || !doc) return null
  const src = item.previewUrl
    || (item.path ? mediaUrl(item.path) : (item.dataBase64 ? `data:${item.mimeType || 'audio/wav'};base64,${item.dataBase64}` : ''))
  if (!src) return null
  const wrap = doc.createElement('div')
  wrap.className = 'bubble-audio'
  const btn = doc.createElement('button')
  btn.type = 'button'
  btn.className = 'bubble-audio-play'
  setIcon(btn, 'play')
  btn.setAttribute('aria-label', '播放语音')
  wrap.appendChild(btn)
  const dur = doc.createElement('span')
  dur.className = 'bubble-audio-dur'
  dur.textContent = fmtDur(item.durationSec)
  wrap.appendChild(dur)
  const bars = doc.createElement('span')
  bars.className = 'bubble-audio-bars'
  const heights = Array.isArray(item.bars) && item.bars.length ? item.bars : pseudoBars(item.durationSec || 3, 18)
  for (const h of heights) {
    const b = doc.createElement('i')
    b.style.height = `${Math.max(3, Math.round(h * 14))}px`
    bars.appendChild(b)
  }
  wrap.appendChild(bars)

  const AudioCtor = doc.defaultView?.Audio || globalThis.Audio
  if (!AudioCtor) return wrap
  const el = new AudioCtor()
  el.src = src
  el.preload = 'metadata'
  let playing = false
  const sync = () => {
    setIcon(btn, playing ? 'pause' : 'play')
    wrap.classList.toggle('playing', playing)
    btn.setAttribute('aria-label', playing ? '暂停语音' : '播放语音')
  }
  btn.onclick = () => {
    if (playing) {
      el.pause()
      playing = false
      sync()
      return
    }
    // 页面上同时只响一条
    try {
      for (const other of doc.querySelectorAll('audio[data-voice-playing="1"]')) {
        other.pause()
        other.dataset.voicePlaying = ''
      }
    } catch { /* 无妨 */ }
    el.dataset.voicePlaying = '1'
    try {
      const p = el.play()
      if (p && typeof p.catch === 'function') p.catch(() => {})
    } catch { /* 播放失败就停在图标上 */ }
    playing = true
    sync()
  }
  el.onended = () => { playing = false; sync() }
  el.onpause = () => { playing = false; sync() }
  el.onloadedmetadata = () => {
    if (!Number(item.durationSec) && Number.isFinite(el.duration)) dur.textContent = fmtDur(el.duration)
  }
  wrap.dataset.audio = String(src)
  return wrap
}

const micErrorText = (e) => {
  const name = String(e?.name || '')
  const msg = String(e?.message || e || '')
  if (name === 'NotAllowedError' || /permission|denied|拒绝/i.test(msg)) {
    return '麦克风没被允许：Windows 设置 → 隐私 → 麦克风 里允许「许愿台」，再点一次'
  }
  if (name === 'NotFoundError' || /device not found|没有.*设备/i.test(msg)) return '没找到麦克风，检查一下默认输入设备'
  if (name === 'NotReadableError' || /could not start|占用/i.test(msg)) return '麦克风被别的程序占用了，关掉占用的程序再试'
  return `打不开麦克风：${clipText(msg, 120)}`
}

/**
 * 装两个语音键。
 * @param {object} opts
 * @param {object} opts.api  window.manju
 * @param {Function} opts.toast  (msg, kind) => void
 * @param {Function} opts.canSendAudio () => boolean  这个入口能不能直接发语音（剪辑师不支持）
 * @param {Function} opts.sendAudio async ({ dataBase64, mimeType, name, durationSec }) => boolean
 */
export function initVoiceInput({
  api = globalThis.manju,
  doc = globalThis.document,
  win = globalThis,
  toast = () => {},
  canSendAudio = () => true,
  sendAudio = null,
} = {}) {
  if (!doc) return null
  const btnText = doc.querySelector('#btn-voice-text')
  const btnAudio = doc.querySelector('#btn-voice-audio')
  if (!btnText || !btnAudio) return null
  setIcon(btnText, 'mic')
  setTip(btnText, '语音转文字（点一下开始说话，再点一下结束；文字会填进输入框）')
  setIcon(btnAudio, 'wave')
  setTip(btnAudio, '发送语音（录完先试听，确认后再发给支持音频输入的模型）')

  const composer = btnText.closest('.composer') || doc.querySelector('.composer')
  if (!composer) return null
  const mkBar = (cls) => {
    const bar = doc.createElement('div')
    bar.className = `voice-bar ${cls}`
    bar.hidden = true
    const anchor = composer.querySelector('.composer-input-box')
    if (anchor) composer.insertBefore(bar, anchor)
    else composer.appendChild(bar)
    return bar
  }

  // ── 录音条：红点 + 计时 + 一句怎么结束
  const recBar = mkBar('voice-rec')
  const recDot = doc.createElement('span')
  recDot.className = 'voice-dot'
  const recText = doc.createElement('span')
  recText.className = 'voice-rec-text'
  recBar.append(recDot, recText)

  // ── 试听预览条：播放 + 时长 + 波形 + 重录 / 取消 / 确定发送
  const prevBar = mkBar('voice-preview')
  const prevPlay = doc.createElement('button')
  prevPlay.type = 'button'
  prevPlay.className = 'voice-mini-btn'
  setIcon(prevPlay, 'play')
  setTip(prevPlay, '试听这段录音')
  const prevDur = doc.createElement('span')
  prevDur.className = 'voice-dur'
  const prevWave = doc.createElement('span')
  prevWave.className = 'voice-wave'
  const prevHint = doc.createElement('span')
  prevHint.className = 'voice-hint'
  prevHint.textContent = ''
  // 这段话的文字（异步识别）：识别中 → 文字；识别不出也如实说，仍可直接发语音
  const prevText = doc.createElement('span')
  prevText.className = 'voice-text'
  const prevRetry = doc.createElement('button')
  prevRetry.type = 'button'
  prevRetry.className = 'voice-mini-btn'
  setIcon(prevRetry, 'refresh')
  setTip(prevRetry, '重录（这段不要了）')
  const prevCancel = doc.createElement('button')
  prevCancel.type = 'button'
  prevCancel.className = 'voice-mini-btn'
  setIcon(prevCancel, 'close')
  setTip(prevCancel, '取消，丢掉这段录音')
  const prevSend = doc.createElement('button')
  prevSend.type = 'button'
  prevSend.className = 'voice-mini-btn send'
  setIcon(prevSend, 'send')
  setTip(prevSend, '确定发送语音给模型（模型要支持音频输入）')
  prevBar.append(prevPlay, prevDur, prevWave, prevHint, prevRetry, prevCancel, prevSend, prevText)

  let state = 'idle' // idle | starting | recording | preview | transcribing | sending
  let kind = '' // text | audio
  let chunks = []
  let sampleRate = 48000
  let startedAt = 0
  let tickTimer = 0
  let autoTimer = 0
  let audioCtx = null
  let stream = null
  let source = null
  let proc = null
  let pending = null // { bytes, durationSec, url, audioEl, playing, bars }
  let previewToken = 0 // 试听里那次识别只认最新的；重录/发送后旧结果直接丢掉

  const unwrap = (res) => {
    if (res && typeof res === 'object' && res.ok === false) throw new Error(res.error || '操作失败')
    if (res && typeof res === 'object' && 'ok' in res && 'data' in res) return res.data
    return res
  }

  const paintButtons = () => {
    const rec = state === 'recording' || state === 'starting'
    btnText.classList.toggle('recording', rec && kind === 'text')
    btnAudio.classList.toggle('recording', rec && kind === 'audio')
    const locked = state === 'transcribing' || state === 'sending' || state === 'sendingSilent' || state === 'preview' || state === 'starting' || state === 'stopping'
    btnText.disabled = locked || (rec && kind !== 'text')
    btnAudio.disabled = locked || (rec && kind !== 'audio')
    btnText.classList.toggle('busy', state === 'transcribing')
  }

  const paintTimer = () => {
    const sec = Math.max(0, (Date.now() - startedAt) / 1000)
    const left = Math.max(0, MAX_SECONDS - sec)
    recText.textContent = `录音中 ${fmtDur(sec)} · 再点一下结束${left <= 10 ? `（还剩 ${Math.ceil(left)} 秒）` : ''}`
  }

  const paintBar = () => {
    recBar.hidden = state !== 'recording' && state !== 'transcribing'
    recDot.classList.toggle('spin', state === 'transcribing')
    if (state === 'transcribing') recText.textContent = '正在转成文字…（本地 whisper 优先，没装才走云端）'
    prevBar.hidden = state !== 'preview' && state !== 'sending'
    if (state === 'preview') {
      prevHint.textContent = ''
      prevPlay.disabled = false
      prevRetry.disabled = false
      prevCancel.disabled = false
      prevSend.disabled = false
    } else if (state === 'sending') {
      prevHint.textContent = '正在把语音发给 Agent…'
      prevPlay.disabled = true
      prevRetry.disabled = true
      prevCancel.disabled = true
      prevSend.disabled = true
    }
  }

  const setState = (next) => {
    state = next
    paintButtons()
    paintBar()
  }

  const cleanupCapture = () => {
    if (tickTimer) { win.clearInterval(tickTimer); tickTimer = 0 }
    if (autoTimer) { win.clearTimeout(autoTimer); autoTimer = 0 }
    try { proc?.disconnect() } catch { /* 已断 */ }
    try { source?.disconnect() } catch { /* 已断 */ }
    try { stream?.getTracks?.().forEach((t) => t.stop()) } catch { /* 已停 */ }
    try { audioCtx?.close?.() } catch { /* 已关 */ }
    proc = null
    source = null
    stream = null
    audioCtx = null
  }

  const discardPending = () => {
    if (!pending) return
    try { pending.audioEl?.pause?.() } catch { /* 已停 */ }
    try { if (pending.url) win.URL.revokeObjectURL(pending.url) } catch { /* 已释放 */ }
    pending = null
    prevWave.innerHTML = ''
    prevText.textContent = ''
  }

  const beginRecording = async (nextKind) => {
    if (state !== 'idle') return
    if (nextKind === 'audio' && !canSendAudio()) {
      toast('这个入口不支持直接发语音，请用「语音转文字」那个键', 'warn')
      return
    }
    kind = nextKind
    setState('starting')
    try {
      stream = await win.navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      })
    } catch (e) {
      setState('idle')
      toast(micErrorText(e), 'error')
      return
    }
    try {
      const AC = win.AudioContext || win.webkitAudioContext
      if (!AC) throw new Error('这个内核不支持录音')
      try {
        audioCtx = new AC({ sampleRate: TARGET_RATE })
      } catch {
        audioCtx = new AC()
      }
    } catch (e) {
      cleanupCapture()
      setState('idle')
      toast(`打不开录音：${clipText(e?.message || e, 100)}`, 'error')
      return
    }
    sampleRate = Number(audioCtx.sampleRate) || 48000
    chunks = []
    source = audioCtx.createMediaStreamSource(stream)
    proc = audioCtx.createScriptProcessor ? audioCtx.createScriptProcessor(4096, 1, 1) : null
    if (!proc) {
      cleanupCapture()
      setState('idle')
      toast('这个版本的内核不支持录音，更新软件再试', 'error')
      return
    }
    proc.onaudioprocess = (ev) => {
      if (state !== 'recording') return
      chunks.push(new Float32Array(ev.inputBuffer.getChannelData(0)))
    }
    source.connect(proc)
    proc.connect(audioCtx.destination)
    try {
      stream.getAudioTracks?.()[0]?.addEventListener?.('ended', () => {
        if (state === 'recording') void stopAndHandle()
      })
    } catch { /* 拿不到轨道就不挂这个兜底 */ }
    startedAt = Date.now()
    setState('recording')
    paintTimer()
    tickTimer = win.setInterval(paintTimer, 200)
    autoTimer = win.setTimeout(() => { if (state === 'recording') void stopAndHandle(true) }, MAX_SECONDS * 1000)
  }

  const stopAndHandle = async (auto = false) => {
    if (state !== 'recording') return
    const sec = Math.max(0, (Date.now() - startedAt) / 1000)
    const bytes = chunks.length ? encodeWav(chunks, sampleRate) : new Uint8Array(0)
    const bars = bytes.length > 44 ? waveBars(bytes, 22) : []
    chunks = []
    cleanupCapture()
    if (sec < MIN_SECONDS || bytes.length <= 44) {
      setState('idle')
      toast('太短了，没录到声音', 'warn')
      return
    }
    if (auto && sec >= MAX_SECONDS - 1) toast(`录满 ${MAX_SECONDS} 秒，自动结束了`, 'info')
    // 先落一个「正在收尾」态：下面读设置 / 转码都是异步的，不锁住的话
    // 用户在这几毫秒里再点一下会被当成「再停一次」，同一段录音处理两遍。
    setState('stopping')
    if (kind === 'text') {
      await handleTranscribe(bytes)
      return
    }
    // 「发送语音」：默认先试听；设置里勾了「录完直接发送」就跳过试听条直接发。
    const skip = await skipPreviewWanted()
    enterPreview(bytes, sec, bars, { transcribe: !skip, show: !skip })
    if (skip) void confirmSend({ silent: true })
  }

  /** 设置里「录完直接发送（跳过试听）」开没开。读失败就按没开（宁可多一步试听）。 */
  const skipPreviewWanted = async () => {
    try {
      const r = await api?.getConfig?.()
      const cfg = r && typeof r === 'object' && 'ok' in r ? (r.ok === false ? null : r.data) : r
      return cfg?.asr?.skipPreview === true
    } catch {
      return false
    }
  }

  const handleTranscribe = async (bytes) => {
    setState('transcribing')
    try {
      if (!api?.voiceTranscribe) throw new Error('这个版本没有语音转写接口，重启软件再试')
      const data = unwrap(await api.voiceTranscribe({
        dataBase64: base64Of(bytes), mimeType: 'audio/wav', name: 'voice.wav',
      })) || {}
      const text = String(data.text || '').trim()
      if (!text) {
        toast('没听出字来，再说一遍试试', 'warn')
        return
      }
      insertIntoInput(text)
      const secs = Number(data.ms || 0) / 1000
      const via = data.via === 'cloud' ? '云端' : '本地'
      toast(`已转成文字（${via}${secs > 0 ? ` ${secs.toFixed(1)} 秒` : ''}）${data.autoSend ? '，正在发送…' : ''}`, 'ok')
      if (data.autoSend) {
        const sendBtn = doc.querySelector('#btn-send')
        if (sendBtn) sendBtn.click()
      }
    } catch (e) {
      toast(String(e?.message || e || '转写失败'), 'error')
    } finally {
      setState('idle')
    }
  }

  const insertIntoInput = (text) => {
    const box = doc.querySelector('#input')
    if (!box) return
    try { box.focus() } catch { /* 无焦点也能插 */ }
    const len = String(box.value || '').length
    const start = Number.isInteger(box.selectionStart) ? box.selectionStart : len
    const end = Number.isInteger(box.selectionEnd) ? box.selectionEnd : start
    try { box.selectionStart = start; box.selectionEnd = end } catch { /* 设不了就按默认光标 */ }
    let pasted = false
    try { pasted = doc.execCommand('insertText', false, text) } catch { pasted = false }
    if (!pasted) {
      const v = String(box.value || '')
      box.value = v.slice(0, start) + text + v.slice(end)
      try { box.selectionStart = box.selectionEnd = start + text.length } catch { /* 无妨 */ }
    }
    try { box.dispatchEvent(new win.Event('input', { bubbles: true })) } catch { /* 无妨 */ }
  }

  const enterPreview = (bytes, sec, bars, { transcribe = true, show = true } = {}) => {
    discardPending()
    const blob = new win.Blob([bytes], { type: 'audio/wav' })
    const url = win.URL.createObjectURL(blob)
    const AudioCtor = win.Audio || globalThis.Audio
    const audioEl = AudioCtor ? new AudioCtor() : null
    if (audioEl) {
      audioEl.src = url
      audioEl.preload = 'metadata'
    }
    pending = { bytes, durationSec: sec, url, audioEl, playing: false, bars }
    if (audioEl) {
      const stop = () => {
        if (!pending) return
        pending.playing = false
        setIcon(prevPlay, 'play')
      }
      audioEl.onended = stop
      audioEl.onpause = stop
    }
    prevDur.textContent = fmtDur(sec)
    prevWave.innerHTML = ''
    for (const h of bars) {
      const b = doc.createElement('i')
      b.style.height = `${Math.max(3, Math.round(h * 16))}px`
      prevWave.appendChild(b)
    }
    // 这段话的文字：识别中 → 识别结果；识别失败也如实说，绝不挡住发送
    previewToken += 1
    const my = previewToken
    prevText.classList.add('muted')
    prevText.textContent = transcribe ? '正在识别这句话…' : ''
    if (transcribe) void transcribeForPreview(bytes, my)
    setIcon(prevPlay, 'play')
    // show=false：设置里勾了「跳过试听」，条不露脸，直接进入静默发送
    if (show) setState('preview')
  }

  /** 试听条的识别：只用于显示，不改变录音本身；失败/超时都不影响发语音。 */
  const transcribeForPreview = async (bytes, token) => {
    try {
      if (!api?.voiceTranscribe) throw new Error('这个版本没有语音转写接口')
      const data = unwrap(await api.voiceTranscribe({
        dataBase64: base64Of(bytes), mimeType: 'audio/wav', name: 'voice.wav',
      })) || {}
      if (token !== previewToken || state !== 'preview' || !pending) return
      const text = String(data.text || '').trim()
      prevText.textContent = text || '没识别出文字（仍可直接发送语音）'
      prevText.classList.toggle('muted', !text)
    } catch (e) {
      if (token !== previewToken || state !== 'preview' || !pending) return
      // 具体原因放悬停，条上只留一句人话 —— 转写没配/本地没装都不该吓到人
      prevText.textContent = '没识别出这句话（仍可直接发送语音）'
      prevText.title = String(e?.message || e || '').slice(0, 240)
      prevText.classList.add('muted')
    }
  }

  prevPlay.onclick = () => {
    if (!pending?.audioEl) return
    if (pending.playing) {
      try { pending.audioEl.pause() } catch { /* 已停 */ }
      pending.playing = false
      setIcon(prevPlay, 'play')
      return
    }
    try {
      const p = pending.audioEl.play()
      if (p && typeof p.catch === 'function') p.catch(() => {})
    } catch { /* 播放失败就保持图标 */ }
    pending.playing = true
    setIcon(prevPlay, 'pause')
  }
  prevRetry.onclick = async () => {
    discardPending()
    setState('idle')
    await beginRecording('audio')
  }
  prevCancel.onclick = () => {
    discardPending()
    setState('idle')
  }
  const confirmSend = async ({ silent = false } = {}) => {
    if (!pending || state === 'sending' || state === 'sendingSilent') return
    if (!silent && state !== 'preview') return
    if (typeof sendAudio !== 'function') {
      toast('这个入口不支持发送语音，请用「语音转文字」那个键', 'warn')
      if (silent) setState('preview')
      return
    }
    if (!canSendAudio()) {
      toast('这个入口不支持直接发语音，请用「语音转文字」那个键', 'warn')
      if (silent) setState('preview')
      return
    }
    setState(silent ? 'sendingSilent' : 'sending')
    try {
      const ok = await sendAudio({
        dataBase64: base64Of(pending.bytes),
        mimeType: 'audio/wav',
        name: 'voice.wav',
        durationSec: Math.round(pending.durationSec * 10) / 10,
      })
      if (ok === false) {
        // 没发出去就退回试听条：这段录音还在，能重试或取消
        setState('preview')
        return
      }
      previewToken += 1 // 识别结果别再往已经关掉的条里写
      discardPending()
      setState('idle')
    } catch (e) {
      toast(String(e?.message || e || '发送语音失败'), 'error')
      setState('preview')
    }
  }
  prevSend.onclick = () => void confirmSend()

  btnText.onclick = () => {
    if (state === 'recording' && kind === 'text') void stopAndHandle()
    else if (state === 'idle') void beginRecording('text')
  }
  btnAudio.onclick = () => {
    if (state === 'recording' && kind === 'audio') void stopAndHandle()
    else if (state === 'idle') void beginRecording('audio')
  }

  setState('idle')
  return {
    start: (k) => beginRecording(k === 'audio' ? 'audio' : 'text'),
    cancel: () => { if (state === 'recording') cleanupCapture(); discardPending(); setState('idle') },
    status: () => state,
  }
}
