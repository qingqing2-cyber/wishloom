/**
 * 语音输入 · 转文字（2026-12-25）。
 *
 * 口径（用户拍板）：
 *   1. 本地 faster-whisper 优先（core/transcribe.js，免费离线、模型目录与 Python 都沿用
 *      「设置 → 开发者 → 语音转录」里已有的那套）；
 *   2. 本地不可用（没装 python / 模型目录不全 / 跑失败）才退回云端 OpenAI 兼容
 *      `POST /audio/transcriptions`（默认硅基流动 FunAudioLLM/SenseVoiceSmall）；
 *   3. 两边都走不通时把两边的原因都如实说出来，不静默失败。
 */
import fs from 'node:fs/promises'
import { loadConfig } from './store.js'
import * as transcribe from './transcribe.js'

const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/** 读 config.asr（缺字段用默认值补齐）。 */
export function asrConfig(cfg = loadConfig()) {
  const a = cfg?.asr || {}
  const c = a.cloud || {}
  return {
    autoSend: a.autoSend === true,
    skipPreview: a.skipPreview === true,
    language: String(a.language || 'zh'),
    cloud: {
      baseUrl: String(c.baseUrl || 'https://api.siliconflow.cn/v1').trim().replace(/\/+$/, ''),
      apiKey: String(c.apiKey || '').trim(),
      model: String(c.model || 'FunAudioLLM/SenseVoiceSmall').trim(),
    },
  }
}

/** 云端转写是否具备基本配置（地址 + Key + 模型名）。 */
export function cloudReady(cfg = loadConfig()) {
  const a = asrConfig(cfg)
  return Boolean(a.cloud.baseUrl && a.cloud.apiKey && a.cloud.model)
}

/** 给设置页看的语音输入状态：本地 / 云端各通不通 + 自动发送开关。 */
export async function asrStatus() {
  const cfg = loadConfig()
  const a = asrConfig(cfg)
  let local = { ok: false, python: '', pythonError: '', modelDir: '', modelMissing: [] }
  try {
    const st = await transcribe.transcribeStatus()
    local = { ok: Boolean(st.ok), python: st.python || '', pythonError: st.pythonError || '', modelDir: st.modelDir || '', modelMissing: st.modelMissing || [] }
  } catch (e) {
    local.pythonError = String(e?.message || e)
  }
  return {
    local,
    cloud: { ok: cloudReady(cfg), baseUrl: a.cloud.baseUrl, model: a.cloud.model, hasKey: Boolean(a.cloud.apiKey) },
    autoSend: a.autoSend,
    skipPreview: a.skipPreview,
    language: a.language,
  }
}

/** 云端 OpenAI 兼容转写：multipart 里带 file + model（+ language）。 */
async function cloudTranscribe(wavPath, { cfg, language, signal }) {
  const a = asrConfig(cfg)
  const buf = await fs.readFile(wavPath)
  const form = new FormData()
  form.append('file', new Blob([buf], { type: 'audio/wav' }), 'voice.wav')
  form.append('model', a.cloud.model)
  if (language) form.append('language', String(language))
  let res
  try {
    res = await fetch(`${a.cloud.baseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${a.cloud.apiKey}` },
      body: form,
      signal,
    })
  } catch (e) {
    if (signal?.aborted) throw new Error('已取消')
    throw new Error(`连不上转写服务：${clip(e?.message || e, 120)}`)
  }
  const raw = await res.text()
  if (!res.ok) {
    let msg = raw
    try { msg = JSON.parse(raw)?.error?.message || JSON.parse(raw)?.message || raw } catch { /* 原文就是文本 */ }
    throw new Error(`转写服务返回 ${res.status}：${clip(msg, 160)}`)
  }
  let data = {}
  try { data = JSON.parse(raw) } catch { throw new Error(`转写服务返回的不是 JSON：${clip(raw, 100)}`) }
  return String(data?.text ?? '').trim()
}

/**
 * 把一段 WAV 转成文字。本地优先，失败自动退云端。
 * 依赖可注入（测试用）：local / cloud 不传则走真实实现。
 *
 * @returns {Promise<{text: string, via: 'local'|'cloud', ms: number, localError?: string}>}
 */
export async function transcribeAudio(wavPath, { cfg = loadConfig(), language, signal, local = null, cloud = null } = {}) {
  const a = asrConfig(cfg)
  const lang = String(language || a.language || 'zh')
  const t0 = Date.now()
  let localErr = ''
  try {
    const runLocal = local || ((p) => transcribe.transcribe(p, { language: lang, signal }))
    const r = await runLocal(wavPath)
    const text = Array.isArray(r?.segments)
      ? r.segments.map((s) => String(s?.text || '')).join('').trim()
      : String(r?.text || '').trim()
    return { text, via: 'local', ms: Date.now() - t0 }
  } catch (e) {
    if (signal?.aborted) throw new Error('已取消')
    localErr = String(e?.message || e)
  }

  const runCloud = cloud || ((p) => cloudTranscribe(p, { cfg, language: lang, signal }))
  const canCloud = typeof cloud === 'function' || cloudReady(cfg)
  if (!canCloud) {
    throw new Error(`本地转写不可用（${clip(localErr, 100)}）；云端转写也没配 Key。请到「设置 → 文本模型 → 语音输入」填云端转写，或把本地语音转录装好。`)
  }
  try {
    const text = String((await runCloud(wavPath)) || '').trim()
    return { text, via: 'cloud', ms: Date.now() - t0, localError: clip(localErr, 160) }
  } catch (e) {
    if (signal?.aborted) throw new Error('已取消')
    throw new Error(`语音转写失败：本地不可用（${clip(localErr, 80)}），云端也失败（${clip(e?.message || e, 140)}）`)
  }
}
