/**
 * 语音附件（2026-12-25）——与 agent-images.js 同构：
 * 校验 + 落盘到 <项目>/.agent/audio/<uuid>.wav，返回历史/模型要用的相对路径与时长。
 *
 * 为什么只收 WAV：渲染层直接录 16k 单声道 PCM 编成 WAV —— OpenAI `input_audio` 只认
 * wav/mp3，本地 faster-whisper 也直接吃 wav，省掉一次 ffmpeg 转码依赖。
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'

import { projectPath } from './store.js'

const MAX_AUDIO_BYTES = 16 * 1024 * 1024
const MAX_AUDIO_SEC = 180

/**
 * 解析 WAV 头：合法 RIFF/WAVE 返回 { format, channels, sampleRate, bits, dataBytes, durationSec }；不是 WAV 返回 null。
 * 不假设固定 44 字节头 —— 真实文件常在 fmt/data 之间夹 LIST 之类的块，按块遍历才稳。
 */
export function probeWav(bytes) {
  const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || [])
  if (b.length < 44) return null
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') return null
  let off = 12
  let fmt = null
  let dataBytes = 0
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4)
    const size = b.readUInt32LE(off + 4)
    const body = off + 8
    if (id === 'fmt ' && body + 16 <= b.length) {
      fmt = {
        format: b.readUInt16LE(body),
        channels: b.readUInt16LE(body + 2),
        sampleRate: b.readUInt32LE(body + 4),
        bits: b.readUInt16LE(body + 14),
      }
    } else if (id === 'data') {
      dataBytes = Math.max(0, Math.min(size, b.length - body))
    }
    off = body + size + (size % 2)
  }
  if (!fmt || !fmt.sampleRate || !fmt.channels || !fmt.bits) return null
  const bytesPerSec = fmt.sampleRate * fmt.channels * (fmt.bits / 8)
  const durationSec = bytesPerSec > 0 ? Number((dataBytes / bytesPerSec).toFixed(2)) : 0
  return { ...fmt, dataBytes, durationSec }
}

/** 校验并落盘一条语音附件；没有 audio 入参返回 null（老调用方不受影响）。 */
export async function storeAgentAudio(projectId, audio, owner = 'agent') {
  if (!audio) return null
  const encoded = String(audio?.dataBase64 || '')
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('语音数据无效，请重新录一次')
  if (encoded.length > Math.ceil((MAX_AUDIO_BYTES * 4) / 3) + 8) throw new Error('语音太长（超过 16 MB），录短一点')
  const bytes = Buffer.from(encoded, 'base64')
  const probe = probeWav(bytes)
  if (!probe) throw new Error('语音格式不对：只接受 WAV 录音，请重新录一次')
  if (probe.channels !== 1) throw new Error('语音需为单声道 WAV，请重新录一次')
  if (probe.durationSec > MAX_AUDIO_SEC) throw new Error(`语音最长 ${MAX_AUDIO_SEC} 秒，当前 ${Math.round(probe.durationSec)} 秒`)

  const root = projectPath(projectId)
  const directory = path.join(root, owner === 'editor' ? '.editor' : '.agent', 'audio')
  await fs.mkdir(directory, { recursive: true })
  const filename = `${crypto.randomUUID()}.wav`
  const abs = path.join(directory, filename)
  await fs.writeFile(abs, bytes, { flag: 'wx' })
  return {
    name: String(audio?.name || '语音').slice(0, 160),
    mimeType: 'audio/wav',
    path: path.relative(root, abs).replace(/\\/g, '/'),
    sizeBytes: bytes.length,
    durationSec: probe.durationSec,
  }
}
