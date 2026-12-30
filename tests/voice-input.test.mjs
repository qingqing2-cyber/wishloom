/**
 * 语音输入（2026-12-25）红灯测试：
 *   两个按键：转文字（本地 whisper 优先、云端 /audio/transcriptions 兜底、可开自动发送）
 *            发送语音（WAV 落盘 → 以 input_audio 随消息发给原生支持音频的模型，先试听再确认）
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-voice-home-'))
process.env.MANJU_STUDIO_HOME = HOME
after(() => { try { fs.rmSync(HOME, { recursive: true, force: true }) } catch { /* 句柄没放也无妨 */ } })
process.env.MANJU_AGENT_AUTO_CONTINUE = '0'

const ROOT = path.resolve(import.meta.dirname, '..')
const store = await import('../core/store.js')
const caps = await import('../core/dsh-lite/index.js')
const agent = await import('../core/agent/index.js')
const asr = await import('../core/asr.js')
const agentAudio = await import('../core/agent-audio.js')
const llmMod = await import('../core/llm.js')
const voiceUi = await import('../renderer/voice-input.js')
caps.init(store.dataRoot())

/** 生成一段 16k 单声道 16bit WAV 字节 + base64（内容是一个 440Hz 短音）。 */
function makeWav(seconds = 0.5, sampleRate = 16000) {
  const n = Math.round(seconds * sampleRate)
  const data = Buffer.alloc(n * 2)
  for (let i = 0; i < n; i++) {
    const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 8000)
    data.writeInt16LE(v, i * 2)
  }
  const head = Buffer.alloc(44)
  head.write('RIFF', 0, 'ascii'); head.writeUInt32LE(36 + data.length, 4); head.write('WAVE', 8, 'ascii')
  head.write('fmt ', 12, 'ascii'); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22)
  head.writeUInt32LE(sampleRate, 24); head.writeUInt32LE(sampleRate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34)
  head.write('data', 36, 'ascii'); head.writeUInt32LE(data.length, 40)
  return Buffer.concat([head, data])
}

const waitClose = (srv) => new Promise((resolve) => { srv.closeAllConnections?.(); srv.close(() => resolve()) })

async function stubServer(t, handler) {
  const calls = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks)
      let parsed = null
      try { parsed = JSON.parse(raw.toString('utf8')) } catch { /* 非 JSON（比如 multipart） */ }
      calls.push({ url: req.url, headers: req.headers, body: parsed, raw })
      const out = handler(req.url, parsed, calls.length, raw, req.headers)
      res.writeHead(out.status || 200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(out.json ?? out))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => waitClose(server))
  return { port: server.address().port, calls, close: () => waitClose(server) }
}

const chatReply = (content) => ({
  id: 't', object: 'chat.completion',
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
})

// ═══ 1. WAV 编码（纯函数，渲染层与测试共用） ═══

test('encodeWav：16k 采样出来是合法 RIFF/WAVE、44 字节头 + 16bit PCM，时长与输入一致', () => {
  const samples = new Float32Array(16000) // 1 秒
  for (let i = 0; i < samples.length; i++) samples[i] = Math.sin((2 * Math.PI * 220 * i) / 16000) * 0.5
  const out = voiceUi.encodeWav([samples.subarray(0, 8000), samples.subarray(8000)], 16000)
  const buf = Buffer.from(out)
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF')
  assert.equal(buf.toString('ascii', 8, 12), 'WAVE')
  assert.equal(buf.readUInt16LE(20), 1, 'PCM 格式')
  assert.equal(buf.readUInt16LE(22), 1, '单声道')
  assert.equal(buf.readUInt32LE(24), 16000, '采样率 16000')
  assert.equal(buf.readUInt16LE(34), 16, '16 bit')
  assert.equal(buf.readUInt32LE(40), 16000 * 2, '数据字节数 = 采样数 × 2')
  assert.equal(buf.length, 44 + 16000 * 2)
})

test('encodeWav：48k 输入自动重采样到 16k（时长不变、采样数变 1/3）', () => {
  const samples = new Float32Array(48000)
  for (let i = 0; i < samples.length; i++) samples[i] = 0.25
  const out = voiceUi.encodeWav([samples], 48000)
  const buf = Buffer.from(out)
  assert.equal(buf.readUInt32LE(24), 16000, '输出固定 16k')
  assert.equal(buf.readUInt32LE(40), 16000 * 2, '1 秒 48k → 1 秒 16k')
  // 重采样后仍接近原幅度
  const v = buf.readInt16LE(44 + 1000) / 32768
  assert.ok(Math.abs(v - 0.25) < 0.02, `重采样幅度应保持，实际 ${v}`)
})

// ═══ 2. 音频附件落盘（仿 agent-images） ═══

test('storeAgentAudio：合法 WAV 落到 <项目>/.agent/audio/，返回时长与字节数；坏数据被拒', async () => {
  const p = store.createProject({ title: '语音落盘', mode: 'novel' })
  const wav = makeWav(1.5)
  const saved = await agentAudio.storeAgentAudio(p.id, {
    dataBase64: wav.toString('base64'), mimeType: 'audio/wav', name: '语音.wav',
  })
  assert.ok(saved && saved.path.startsWith('.agent/audio/'), `应落在项目语音目录，实际 ${saved?.path}`)
  assert.ok(saved.path.endsWith('.wav'))
  assert.equal(saved.mimeType, 'audio/wav')
  assert.equal(saved.sizeBytes, wav.length)
  assert.ok(Math.abs(saved.durationSec - 1.5) < 0.05, `durationSec 应为 1.5 左右，实际 ${saved.durationSec}`)
  const abs = path.join(store.projectPath(p.id), saved.path)
  assert.equal(fs.statSync(abs).size, wav.length, '磁盘上的文件要完好')

  await assert.rejects(
    () => agentAudio.storeAgentAudio(p.id, { dataBase64: Buffer.from('not a wav at all').toString('base64'), mimeType: 'audio/wav', name: 'x.wav' }),
    /WAV|语音|音频/,
  )
  await assert.rejects(
    () => agentAudio.storeAgentAudio(p.id, { dataBase64: '!!!notbase64!!!', mimeType: 'audio/wav', name: 'x.wav' }),
    /无效|格式|语音/,
  )
  // 没有 audio 入参 → null（不报错，老调用方不受影响）
  assert.equal(await agentAudio.storeAgentAudio(p.id, null), null)
})

// ═══ 3. 转写：本地优先、云端兜底、报错说清 ═══

test('asrConfig 默认值：autoSend 关、云端默认硅基流动 SenseVoiceSmall', () => {
  const c = asr.asrConfig({})
  assert.equal(c.autoSend, false)
  assert.equal(c.skipPreview, false, '默认要试听，不跳过')
  assert.equal(c.cloud.baseUrl, 'https://api.siliconflow.cn/v1')
  assert.equal(c.cloud.model, 'FunAudioLLM/SenseVoiceSmall')
  assert.equal(c.language, 'zh')
})

test('transcribeAudio：本地转发返回文字，不碰云端', async () => {
  const tmp = path.join(HOME, 'clip-local.wav')
  fs.writeFileSync(tmp, makeWav(0.4))
  let cloudTouched = 0
  const r = await asr.transcribeAudio(tmp, {
    cfg: { asr: { language: 'zh' } },
    local: async () => ({ segments: [{ text: ' 今天天气不错' }, { text: '，很适合出门。' }] }),
    cloud: async () => { cloudTouched += 1; return '不该走这里' },
  })
  assert.equal(r.via, 'local')
  assert.equal(r.text, '今天天气不错，很适合出门。')
  assert.equal(cloudTouched, 0)
  assert.ok(r.ms >= 0)
})

test('transcribeAudio：本地不可用（没装 python/模型）→ 自动退回云端 /audio/transcriptions（multipart 带 file 与 model）', async (t) => {
  const tmp = path.join(HOME, 'clip-cloud.wav')
  fs.writeFileSync(tmp, makeWav(0.4))
  const srv = await stubServer(t, (_url) => ({ json: { text: '云端转出来的字' } }))
  const r = await asr.transcribeAudio(tmp, {
    cfg: { asr: { language: 'zh', cloud: { baseUrl: `http://127.0.0.1:${srv.port}/v1`, apiKey: 'sk-cloud', model: 'FunAudioLLM/SenseVoiceSmall' } } },
    local: async () => { throw new Error('模型目录缺文件：model.bin') },
  })
  assert.equal(r.via, 'cloud')
  assert.equal(r.text, '云端转出来的字')
  assert.match(r.localError || '', /model\.bin/, '要如实告诉人为什么没走本地')
  assert.equal(srv.calls.length, 1)
  assert.equal(srv.calls[0].url, '/v1/audio/transcriptions')
  assert.match(String(srv.calls[0].headers.authorization || ''), /Bearer sk-cloud/)
  assert.match(String(srv.calls[0].headers['content-type'] || ''), /multipart\/form-data/)
  const raw = srv.calls[0].raw.toString('latin1')
  assert.match(raw, /name="file"/)
  assert.match(raw, /name="model"/)
  assert.match(raw, /FunAudioLLM\/SenseVoiceSmall/)
  assert.match(raw, /RIFF/)
})

test('transcribeAudio：本地失败且云端没配 Key / 云端也失败 → 报错把两边原因都写清楚', async (t) => {
  const tmp = path.join(HOME, 'clip-fail.wav')
  fs.writeFileSync(tmp, makeWav(0.3))
  await assert.rejects(
    () => asr.transcribeAudio(tmp, {
      cfg: { asr: { cloud: { baseUrl: 'https://api.siliconflow.cn/v1', apiKey: '', model: 'FunAudioLLM/SenseVoiceSmall' } } },
      local: async () => { throw new Error('python 不存在') },
    }),
    /python 不存在[\s\S]*云端/,
  )
  const srv = await stubServer(t, () => ({ status: 401, json: { message: 'invalid api key' } }))
  await assert.rejects(
    () => asr.transcribeAudio(tmp, {
      cfg: { asr: { cloud: { baseUrl: `http://127.0.0.1:${srv.port}/v1`, apiKey: 'bad', model: 'FunAudioLLM/SenseVoiceSmall' } } },
      local: async () => { throw new Error('本地没装') },
    }),
    /本地没装[\s\S]*云端[\s\S]*(401|api key|失败)/i,
  )
})

// ═══ 4. llm.js：input_audio 内容块 ═══

test('OpenAI 兼容 / Responses：语音以 input_audio 块序列化（wav + base64）；Anthropic / Ollama 明确说不支持', () => {
  const message = { role: 'user', content: '听一下', audio: ['data:audio/wav;base64,UklGRg=='] }
  const openai = llmMod.imageSerializersForTest.openai([message])
  assert.deepEqual(openai[0].content, [
    { type: 'text', text: '听一下' },
    { type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } },
  ])
  const responses = llmMod.imageSerializersForTest.responses([message])
  assert.deepEqual(responses[0].content, [
    { type: 'input_text', text: '听一下' },
    { type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } },
  ])
  assert.throws(() => llmMod.imageSerializersForTest.anthropic([message]), /不支持.*语音|语音.*不支持/)
  assert.throws(() => llmMod.imageSerializersForTest.ollama([message]), /不支持.*语音|语音.*不支持/)
  // 没有音频时老形状不变
  assert.deepEqual(llmMod.imageSerializersForTest.openai([{ role: 'user', content: '纯文本' }]), [{ role: 'user', content: '纯文本' }])
})

// ═══ 5. agentSend：语音消息进历史 + 发请求；只内联最新一条语音 ═══

test('agentSend 带 audio：落盘进历史、请求里有 input_audio 且不带 response_format；第二条语音只内联最新那条', async (t) => {
  const p = store.createProject({ title: '语音发送链路', mode: 'novel' })
  const srv = await stubServer(t, () => ({ json: chatReply(JSON.stringify({ thought: '听到', done: true, reply: '听到语音了' })) }))
  store.patchConfig({
    llm: { active: 'voice-llm', providers: { 'voice-llm': { baseUrl: `http://127.0.0.1:${srv.port}/v1`, apiKey: 'x', model: 'm-audio', kind: 'openai' } } },
  })
  await agent.agentSetMode(p.id, 'full')

  const wav1 = makeWav(0.8)
  await agent.agentSend(p.id, '第一段语音', { providerId: 'voice-llm', audio: { dataBase64: wav1.toString('base64'), mimeType: 'audio/wav', name: 'v1.wav' } })
  assert.equal(srv.calls.length >= 1, true, '应当发出至少一次模型请求')
  const body1 = srv.calls[0].body
  assert.equal(body1.response_format, undefined, '带音频的请求不能同时带 response_format: json_object（音频模型大多不支持）')
  const audioParts1 = (body1.messages || []).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((x) => x.type === 'input_audio')
  assert.equal(audioParts1.length, 1, '第一条语音应作为 input_audio 进入请求')
  assert.equal(audioParts1[0].input_audio.format, 'wav')
  assert.equal(Buffer.from(audioParts1[0].input_audio.data, 'base64').length, wav1.length, 'audio 数据应是完整 WAV')

  const hist1 = store.readProject(p.id).agent.history || []
  const userRow1 = hist1.find((m) => m.role === 'user')
  assert.ok(userRow1?.audio?.path?.startsWith('.agent/audio/'), '历史里要记 audio 落盘路径')
  assert.ok(fs.existsSync(path.join(store.projectPath(p.id), userRow1.audio.path)))
  const st1 = await agent.agentState(p.id)
  const uiRow1 = st1.history.find((m) => m.role === 'user')
  assert.ok(path.isAbsolute(uiRow1.audio?.path || ''), '给界面的历史里 audio.path 应是绝对路径，气泡才能播放')

  // 第二条语音：只内联最新那条，老的换成不重发占位
  const wav2 = makeWav(0.6)
  await agent.agentSend(p.id, '第二段语音', { providerId: 'voice-llm', audio: { dataBase64: wav2.toString('base64'), mimeType: 'audio/wav', name: 'v2.wav' } })
  const body2 = srv.calls[srv.calls.length - 1].body
  const audioParts2 = (body2.messages || []).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((x) => x.type === 'input_audio')
  assert.equal(audioParts2.length, 1, '老语音不重发，只带最新一条，省 token')
  const textOf = (m) => (Array.isArray(m.content) ? m.content.filter((x) => x.type === 'text').map((x) => x.text).join('') : String(m.content || ''))
  const allText = (body2.messages || []).map(textOf).join('\n')
  assert.match(allText, /附带语音[\s\S]*不再重发|较早的语音.*不重发|先前语音/, '老语音消息要留一个文字占位告诉模型这里发过语音')
})

// ═══ 6. 接线守卫：IPC / preload / 权限 / 两个模式界面 / 设置项 ═══

test('接线：voice:status / voice:transcribe 在 main、preload（cjs+mjs）、manifest、麦克风权限与界面按钮都在', () => {
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8')
  const preCjs = fs.readFileSync(path.join(ROOT, 'preload.cjs'), 'utf8')
  const preMjs = fs.readFileSync(path.join(ROOT, 'preload.mjs'), 'utf8')
  const manifest = fs.readFileSync(path.join(ROOT, 'scripts/ipc-manifest.mjs'), 'utf8')
  const idx = fs.readFileSync(path.join(ROOT, 'renderer/index.html'), 'utf8')
  const nm = fs.readFileSync(path.join(ROOT, 'renderer/novel-mode.html'), 'utf8')
  const app = fs.readFileSync(path.join(ROOT, 'renderer/app.js'), 'utf8')
  const nmJs = fs.readFileSync(path.join(ROOT, 'renderer/novel-mode.js'), 'utf8')
  const ns = fs.readFileSync(path.join(ROOT, 'renderer/novel-settings.js'), 'utf8')
  const agentSrc = fs.readFileSync(path.join(ROOT, 'core/agent/index.js'), 'utf8')

  assert.match(main, /handle\('voice:status'/)
  assert.match(main, /handle\('voice:transcribe'/)
  // 设置页要能保存 config.asr —— 不在可写块白名单里会被 config:patch 直接拒
  assert.match(main, /CONFIG_PATCH_BLOCKS[\s\S]{0,400}'asr'/, 'CONFIG_PATCH_BLOCKS 必须放行 asr')
  assert.match(main, /handle\('flow:agentSend', async \(id, text, images = \[\], sessionId = '', audio = null\)/)
  assert.match(main, /media/, 'guardWindowPermissions 必须放行 media（麦克风）')
  for (const [name, src] of [['preload.cjs', preCjs], ['preload.mjs', preMjs]]) {
    assert.match(src, /voiceStatus:\s*\(\)\s*=>\s*call\('voice:status'\)/, `${name} 缺 voiceStatus`)
    assert.match(src, /voiceTranscribe:\s*\(payload\)\s*=>\s*call\('voice:transcribe', payload\)/, `${name} 缺 voiceTranscribe`)
    assert.match(src, /agentSend: \(id, text, images = \[\], sessionId = '', audio = null\) => call\('flow:agentSend', id, text, images, sessionId, audio\)/, `${name} 的 agentSend 需带 audio 参数`)
  }
  assert.match(manifest, /'voice:status':\s*'read'/)
  assert.match(manifest, /'voice:transcribe':\s*'net'/)

  for (const [label, html] of [['短剧', idx], ['小说', nm]]) {
    const t = html.indexOf('id="btn-voice-text"')
    const a = html.indexOf('id="btn-voice-audio"')
    const e = html.indexOf('id="btn-enhance-prompt"')
    assert.ok(t > 0 && a > 0 && e > 0, `${label}模式缺语音按键`)
    assert.ok(t < a && a < e, `${label}模式：两个语音键要在 ✦ 增强键之前（转文字在左、发送语音在右）`)
    assert.match(html, /id="(?:cfg|set)-asr-autosend"|data-asr-autosend/, `${label}设置页缺「转写完自动发送」开关`)
    assert.match(html, /id="(?:cfg|set)-asr-skippreview"/, `${label}设置页缺「录完直接发送（跳过试听）」开关`)
    assert.match(html, /data-asr-cloud|id="cfg-asr-cloud-base"|id="set-asr-cloud-base"/, `${label}设置页缺云端转写配置`)
  }
  assert.match(app, /initVoiceInput\(/)
  assert.match(nmJs, /initVoiceInput\(/)
  assert.match(app, /voice-input\.js/)
  assert.match(nmJs, /voice-input\.js/)
  assert.match(ns, /asr/, '小说设置页要绑定语音输入设置')
  assert.match(agentSrc, /storeAgentAudio/)
  assert.match(agentSrc, /较早的语音|不再重发音频/, 'buildWireMessages 要处理老语音占位')
  assert.equal(typeof voiceUi.initVoiceInput, 'function')
  assert.equal(typeof voiceUi.renderAgentAudio, 'function')
  const voiceSrc = fs.readFileSync(path.join(ROOT, 'renderer/voice-input.js'), 'utf8')
  assert.match(voiceSrc, /skipPreview/, '录音结束要读 skipPreview 决定是否跳过试听')
  assert.match(voiceSrc, /voice-text/, '试听条要有识别文字那一行')
  assert.match(voiceSrc, /正在识别这句话/, '试听条识别中要有提示')

  // 两个入口都接上了音频气泡渲染与发送
  assert.match(app, /renderAgentAudio/)
  assert.match(nmJs, /renderAgentAudio/)
})
