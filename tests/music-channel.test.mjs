/**
 * 音乐通道红绿测试（2026-12-21）。
 *
 * 先把「三个本地音乐服务怎么接、多段响应怎么拆、产物怎么落盘」钉死，
 * 再写实现。这些都是纯逻辑：不起 Electron、不占显存、不联网。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  MUSIC_PROVIDERS,
  parseMultipart,
  extOfContentType,
  safeMusicName,
  buildAceRequest,
  buildYueRequest,
  buildMusicGenRequest,
  healthOnline,
  clampMusicDuration,
} from '../core/music.js'
import { DEFAULT_CONFIG } from '../core/store.js'

const CRLF = '\r\n'
function mixed(boundary, parts) {
  const bufs = []
  for (const p of parts) {
    bufs.push(Buffer.from(`--${boundary}${CRLF}Content-Type: ${p.type}${CRLF}${CRLF}`, 'binary'))
    bufs.push(Buffer.isBuffer(p.body) ? p.body : Buffer.from(String(p.body), 'binary'))
    bufs.push(Buffer.from(CRLF))
  }
  bufs.push(Buffer.from(`--${boundary}--${CRLF}`, 'binary'))
  return Buffer.concat(bufs)
}

test('[1] 三个本地音乐服务的定义齐全，端口与类型不串', () => {
  assert.deepEqual(Object.keys(MUSIC_PROVIDERS), ['ace-step', 'yue2', 'musicgen'])
  assert.equal(MUSIC_PROVIDERS['ace-step'].port, 8085)
  assert.equal(MUSIC_PROVIDERS['yue2'].port, 8087)
  assert.equal(MUSIC_PROVIDERS['musicgen'].port, 8000)
  assert.equal(MUSIC_PROVIDERS['ace-step'].kind, 'ace-step')
  assert.equal(MUSIC_PROVIDERS['yue2'].kind, 'yue2')
  assert.equal(MUSIC_PROVIDERS['musicgen'].kind, 'musicgen')
  // 三个服务的安装路径都来自 local-paths 的槽位，不许在客户端写死绝对路径
  for (const [id, spec] of Object.entries(MUSIC_PROVIDERS)) {
    assert.equal(spec.serviceId, id)
    assert.ok(spec.homeSlot, `${id} 没有 home 槽位`)
  }
  assert.equal(MUSIC_PROVIDERS.musicgen.supportsVocals, false)
  assert.equal(MUSIC_PROVIDERS['ace-step'].supportsVocals, true)
})

test('[2] 默认配置里新增 music 通道，三家都在，且不写死本机路径', () => {
  const m = DEFAULT_CONFIG.music
  assert.ok(m, 'DEFAULT_CONFIG 里没有 music')
  assert.equal(m.active, 'ace-step')
  for (const id of Object.keys(MUSIC_PROVIDERS)) assert.ok(m.providers[id], `music.providers 少了 ${id}`)
  const text = JSON.stringify(m)
  assert.ok(!/[A-Za-z]:\\AI/.test(text), '默认配置里出现了本机绝对路径')
})

test('[3] multipart/mixed：ACE 的 audio/mpeg + latent 只取音频', () => {
  const buf = mixed('ace-batch-boundary', [
    { type: 'audio/mpeg', body: Buffer.from([0xff, 0xfb, 0x90, 0x64]) },
    { type: 'application/octet-stream', body: Buffer.from([0, 0, 0, 0, 1, 2, 3, 4]) },
  ])
  const parts = parseMultipart(buf, 'multipart/mixed; boundary=ace-batch-boundary')
  assert.equal(parts.length, 2)
  assert.equal(parts[0].type, 'audio/mpeg')
  assert.deepEqual([...parts[0].body], [0xff, 0xfb, 0x90, 0x64])
  assert.equal(parts[1].type, 'application/octet-stream')
  const audio = parts.find((p) => p.type.startsWith('audio/'))
  assert.equal(extOfContentType(audio.type), 'mp3')
})

test('[4] multipart/mixed：YuE 的 JSON 回放 + 音频 + latent 都能拆出来', () => {
  const replay = JSON.stringify({ abc: 'X:1\n', seed: 7, output_format: 'mp3' })
  const buf = mixed('yue2-batch-boundary', [
    { type: 'application/json', body: replay },
    { type: 'audio/mpeg', body: Buffer.from([0xff, 0xfb, 0x11, 0x22]) },
    { type: 'application/octet-stream', body: Buffer.from([9, 9, 9, 9]) },
  ])
  const parts = parseMultipart(buf, 'multipart/mixed; boundary=yue2-batch-boundary')
  assert.equal(parts.length, 3)
  assert.deepEqual(JSON.parse(parts[0].body.toString('utf8')), JSON.parse(replay))
  assert.equal(parts[1].type, 'audio/mpeg')
  assert.equal(extOfContentType(parts[1].type), 'mp3')
})

test('[5] 文件名安全：非法字符被替换，中文保留，后缀不重复', () => {
  assert.equal(safeMusicName('雨夜/主角:歌'), '雨夜-主角-歌')
  assert.equal(safeMusicName('  a  b  '), 'a-b')
  assert.equal(safeMusicName(''), 'music')
  assert.equal(safeMusicName('a.mp3', '.mp3'), 'a.mp3') // 传进来的名字若已带后缀，不再拼一次
})

test('[6] 三家请求体按各自真实协议构造，时长被夹到合法区间', () => {
  const ace = buildAceRequest({ prompt: 'soft piano', lyrics: '[Instrumental]', duration: 5, model: 'acestep-v15-xl-turbo-Q4_K_M.gguf', seed: 12 })
  assert.equal(ace.caption, 'soft piano')
  assert.equal(ace.lyrics, '[Instrumental]')
  assert.equal(ace.duration, 10) // ACE 最小 10 秒
  assert.equal(ace.output_format, 'mp3')
  assert.equal(ace.synth_model, 'acestep-v15-xl-turbo-Q4_K_M.gguf')
  assert.equal(ace.seed, 12)

  const yue = buildYueRequest({ prompt: 'Chinese indie pop', lyrics: '[Verse]\n晚风', duration: 999, style: 'female vocal', seed: 7 })
  assert.match(yue.style, /female vocal/)
  assert.equal(yue.duration, 600) // YuE 上限 600 秒
  assert.equal(yue.cot, 'off')
  assert.equal(yue.output_format, 'mp3')
  assert.equal(yue.seed, 7)

  const mg = buildMusicGenRequest({ prompt: 'lofi', duration: 20, model: 'large', seed: 1 })
  assert.equal(mg.description, 'lofi')
  assert.equal(mg.duration, 20)
  assert.equal(mg.model_name, 'large')
  assert.equal(mg.prompt_duration, 0)
  assert.ok(mg.audio_data, 'MusicGen 必须带一段 WAV 提示（静音）')
  assert.ok(Buffer.from(mg.audio_data, 'base64').slice(0, 4).toString('ascii') === 'RIFF')
})

test('[7] 健康探测同时认三家的真实形状', () => {
  assert.equal(healthOnline('ace-step', { status: 'ok' }), true)
  assert.equal(healthOnline('yue2', { status: 'ok' }), true)
  assert.equal(healthOnline('musicgen', { status: 'live', service: 'gary4juce-localhost' }), true)
  assert.equal(healthOnline('musicgen', { status: 'down' }), false)
  assert.equal(healthOnline('ace-step', null), false)
  assert.equal(clampMusicDuration(0, 'ace-step'), 30)
})
