/**
 * 多 Key 全通道回归（2026-12-18，item 30）：
 *   - 所有带 API Key 的通道都走 core/multi-key.js 的 keysOf + withKeyRotation：
 *     第一把回 429 / 额度文案时自动换第二把；单把 Key 带尾随换行也会先 trim，不会抛 invalid header value。
 *   - 覆盖：tts（openai-speech / dashscope-tts / minimax-tts / zhipu-tts / doubao-speech 带 appId / fetchVoiceList）、
 *     vision（openai 兼容分支 + anthropic 分支）、embeddings、image 测试通道（testImageProvider）。
 *   - 全部请求打到本机 127.0.0.1 桩，不碰真实配置 / userdata。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const previousHome = process.env.MANJU_STUDIO_HOME
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-qa-allkeys-'))
process.env.MANJU_STUDIO_HOME = home

const store = await import('../core/store.js')
const tts = await import('../core/tts.js')
const vision = await import('../core/vision.js')
const embeddings = await import('../core/embeddings.js')
const image = await import('../core/image.js')

after(() => {
  if (previousHome === undefined) delete process.env.MANJU_STUDIO_HOME
  else process.env.MANJU_STUDIO_HOME = previousHome
  fs.rmSync(home, { recursive: true, force: true })
})

async function stubServer(handler) {
  const requests = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      let parsed = null
      try { parsed = JSON.parse(body) } catch { /* raw */ }
      const rec = {
        method: req.method,
        url: req.url,
        auth: req.headers.authorization || '',
        apiKey: req.headers['x-api-key'] || '',
        appId: req.headers['x-api-app-id'] || '',
        body: parsed,
      }
      requests.push(rec)
      let reply
      try {
        reply = handler(req, rec, requests.length)
      } catch (e) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: String(e?.message || e) }))
        return
      }
      const status = reply.status || 200
      if (reply.raw !== undefined) {
        res.writeHead(status, reply.headers || { 'content-type': 'audio/mpeg' })
        res.end(reply.raw)
        return
      }
      res.writeHead(status, { 'content-type': 'application/json', ...(reply.headers || {}) })
      res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {}))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

function audioBytes(n = 640, fill = 1) {
  return Buffer.alloc(n, fill)
}

// ------------------------------------------------------------------ tts

test('tts openai-speech：第一把 429 自动换第二把；单把尾随换行不炸 header', async () => {
  const srv = await stubServer((req, rec) => {
    if (req.url === '/v1/audio/speech') {
      if (rec.auth === 'Bearer key-one') return { status: 429, body: { error: { message: 'quota exceeded 额度用尽' } } }
      return { status: 200, raw: audioBytes(640, 7), headers: { 'content-type': 'audio/mpeg' } }
    }
    return { status: 404, body: {} }
  })
  try {
    store.patchConfig({
      tts: {
        providers: {
          'mk-openai': {
            id: 'mk-openai', label: '多KeyOpenAI', kind: 'openai-speech',
            baseUrl: `${srv.url}/v1`, model: 'tts-1', apiKey: 'key-one\nkey-two', defaultVoice: 'alloy',
          },
        },
      },
    })
    const out = path.join(home, 'openai.mp3')
    await tts.synthesize({ text: '你好', voice: 'alloy', provider: 'mk-openai', outPath: out })
    assert.equal(fs.statSync(out).size, 640)
    assert.deepEqual(srv.requests.map((r) => r.auth), ['Bearer key-one', 'Bearer key-two'])
    assert.equal(tts.listTtsProviders().find((p) => p.id === 'mk-openai')?.ready, true)

    // 单把 key 带尾随换行：先 trim 再拼 header
    store.patchConfig({
      tts: {
        providers: {
          'mk-openai-solo': {
            id: 'mk-openai-solo', label: '单KeyOpenAI', kind: 'openai-speech',
            baseUrl: `${srv.url}/v1`, model: 'tts-1', apiKey: 'solo-key\n', defaultVoice: 'alloy',
          },
        },
      },
    })
    srv.requests.length = 0
    await tts.synthesize({ text: '你好', voice: 'alloy', provider: 'mk-openai-solo', outPath: path.join(home, 'openai-solo.mp3') })
    assert.equal(srv.requests.length, 1)
    assert.equal(srv.requests[0].auth, 'Bearer solo-key')
  } finally {
    await srv.close()
  }
})

test('tts dashscope-tts：第一把 429 换第二把并下载音频', async () => {
  const srv = await stubServer((req, rec) => {
    if (req.url.startsWith('/services/aigc/multimodal-generation/generation')) {
      if (rec.auth === 'Bearer ds-one') return { status: 429, body: { code: 'Throttling', message: '额度不足' } }
      return { status: 200, body: { output: { audio: { url: `${srv.url}/audio.wav` } } } }
    }
    if (req.url === '/audio.wav') return { status: 200, raw: audioBytes(700, 3), headers: { 'content-type': 'audio/wav' } }
    return { status: 404, body: {} }
  })
  try {
    store.patchConfig({
      tts: {
        providers: {
          'mk-dashscope': {
            id: 'mk-dashscope', label: '多Key百炼', kind: 'dashscope-tts',
            baseUrl: srv.url, model: 'qwen-tts', apiKey: 'ds-one\nds-two', defaultVoice: 'Cherry',
          },
        },
      },
    })
    const out = path.join(home, 'dashscope.wav')
    await tts.synthesize({ text: '你好', voice: 'Cherry', provider: 'mk-dashscope', outPath: out })
    assert.equal(fs.statSync(out).size, 700)
    assert.deepEqual(srv.requests.filter((r) => r.url.includes('multimodal')).map((r) => r.auth), ['Bearer ds-one', 'Bearer ds-two'])
  } finally {
    await srv.close()
  }
})

test('tts minimax-tts：第一把 200+1008 余额不足换第二把', async () => {
  const audio = audioBytes(720, 4)
  const srv = await stubServer((req, rec) => {
    if (req.url.startsWith('/t2a_v2')) {
      if (rec.auth === 'Bearer mm-one') return { status: 200, body: { base_resp: { status_code: 1008, status_msg: 'insufficient balance' } } }
      return { status: 200, body: { data: { audio: audio.toString('hex') } } }
    }
    return { status: 404, body: {} }
  })
  try {
    store.patchConfig({
      tts: {
        providers: {
          'mk-minimax': {
            id: 'mk-minimax', label: '多KeyMiniMax', kind: 'minimax-tts',
            baseUrl: srv.url, model: 'speech-02-hd', apiKey: 'mm-one\nmm-two', defaultVoice: 'female-shaonv',
          },
        },
      },
    })
    const out = path.join(home, 'minimax.mp3')
    await tts.synthesize({ text: '你好', voice: 'female-shaonv', provider: 'mk-minimax', outPath: out })
    assert.equal(fs.statSync(out).size, 720)
    assert.deepEqual(srv.requests.map((r) => r.auth), ['Bearer mm-one', 'Bearer mm-two'])
  } finally {
    await srv.close()
  }
})

test('tts zhipu-tts：第一把 429 换第二把', async () => {
  const srv = await stubServer((req, rec) => {
    if (req.url === '/audio/speech') {
      if (rec.auth === 'Bearer zp-one') return { status: 429, body: { error: { message: '余额不足或无可用资源包' } } }
      return { status: 200, raw: audioBytes(700, 5), headers: { 'content-type': 'audio/wav' } }
    }
    return { status: 404, body: {} }
  })
  try {
    store.patchConfig({
      tts: {
        providers: {
          'mk-zhipu': {
            id: 'mk-zhipu', label: '多Key智谱', kind: 'zhipu-tts',
            baseUrl: srv.url, model: 'cogtts', apiKey: 'zp-one,zp-two', defaultVoice: 'female',
          },
        },
      },
    })
    const out = path.join(home, 'zhipu.wav')
    await tts.synthesize({ text: '你好', voice: 'female', provider: 'mk-zhipu', outPath: out })
    assert.equal(fs.statSync(out).size, 700)
    assert.deepEqual(srv.requests.map((r) => r.auth), ['Bearer zp-one', 'Bearer zp-two'])
  } finally {
    await srv.close()
  }
})

test('tts doubao-speech：轮换只换 Access Key，App ID 保持同一份', async () => {
  const audio = audioBytes(760, 6).toString('base64')
  const srv = await stubServer((req, rec) => {
    if (req.url === '/tts/create') {
      if (rec.auth === 'Bearer db-one') return { status: 429, body: { error: { message: 'quota exhausted' } } }
      return { status: 200, body: { audio } }
    }
    return { status: 404, body: {} }
  })
  try {
    store.patchConfig({
      tts: {
        providers: {
          'mk-doubao': {
            id: 'mk-doubao', label: '多Key豆包', kind: 'doubao-speech',
            baseUrl: srv.url, model: 'seed-audio-1.0', apiKey: 'db-one\ndb-two', appId: 'app-123',
          },
        },
      },
    })
    const out = path.join(home, 'doubao.mp3')
    await tts.synthesize({ text: '你好', speed: 1, provider: 'mk-doubao', outPath: out })
    assert.equal(fs.statSync(out).size, 760)
    assert.equal(srv.requests.length, 2)
    assert.deepEqual(srv.requests.map((r) => r.auth), ['Bearer db-one', 'Bearer db-two'])
    assert.deepEqual(srv.requests.map((r) => r.appId), ['app-123', 'app-123'])
  } finally {
    await srv.close()
  }
})

test('tts fetchVoiceList：第一把 429 换第二把拉回音色清单', async () => {
  const srv = await stubServer((req, rec) => {
    if (req.url === '/api/paas/v4/voice/list') {
      if (rec.auth === 'Bearer zl-one') return { status: 429, body: { error: { message: '余额不足' } } }
      return { status: 200, body: { data: [{ id: 'voice-a', name: '女声A', gender: '女' }] } }
    }
    return { status: 404, body: {} }
  })
  try {
    store.patchConfig({
      tts: {
        providers: {
          'mk-zhipu-list': {
            id: 'mk-zhipu-list', label: '多Key智谱清单', kind: 'zhipu-tts',
            baseUrl: `${srv.url}/api/paas/v4`, model: 'cogtts', apiKey: 'zl-one\nzl-two', voices: [],
          },
        },
      },
    })
    const r = await tts.fetchVoiceList('mk-zhipu-list')
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.equal(r.total, 1)
    assert.deepEqual(srv.requests.map((x) => x.auth), ['Bearer zl-one', 'Bearer zl-two'])
  } finally {
    await srv.close()
  }
})

test('tts designVoice：第一把 1008 余额不足换第二把', async () => {
  const srv = await stubServer((req, rec) => {
    if (req.url === '/voice_design') {
      if (rec.auth === 'Bearer dv-one') return { status: 200, body: { base_resp: { status_code: 1008, status_msg: 'insufficient balance' } } }
      return { status: 200, body: { voice_id: 'voice-new-1', trial_audio: 'abc', base_resp: { status_code: 0 } } }
    }
    return { status: 404, body: {} }
  })
  try {
    store.patchConfig({
      tts: {
        providers: {
          'mk-minimax-design': {
            id: 'mk-minimax-design', label: '多Key音色设计', kind: 'minimax-tts',
            baseUrl: srv.url, model: 'speech-02-hd', apiKey: 'dv-one\ndv-two',
          },
        },
      },
    })
    const r = await tts.designVoice({ providerId: 'mk-minimax-design', prompt: '年轻女声', previewText: '你好' })
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.equal(r.voiceId, 'voice-new-1')
    assert.deepEqual(srv.requests.map((x) => x.auth), ['Bearer dv-one', 'Bearer dv-two'])
  } finally {
    await srv.close()
  }
})

// ------------------------------------------------------------------ vision
test('vision openai 兼容分支：第一把 429 换第二把；单把尾随换行不炸', async () => {
  const srv = await stubServer((req, rec) => {
    if (req.url === '/v1/chat/completions') {
      if (rec.auth === 'Bearer v-one') return { status: 429, body: { error: { message: 'rate limit quota 额度用尽' } } }
      return { status: 200, body: { choices: [{ message: { role: 'assistant', content: 'vision-ok' } }], model: 'gpt-4o' } }
    }
    return { status: 404, body: {} }
  })
  try {
    store.patchConfig({
      llm: {
        providers: {
          'mk-vision-openai': {
            label: '多Key看图', kind: 'openai',
            baseUrl: `${srv.url}/v1`, model: 'gpt-4o', models: ['gpt-4o'], apiKey: 'v-one\nv-two',
          },
          'mk-vision-solo': {
            label: '单Key看图', kind: 'openai',
            baseUrl: `${srv.url}/v1`, model: 'gpt-4o', apiKey: 'v-solo\n',
          },
        },
      },
    })
    const r = await vision.visionChat({
      providerId: 'mk-vision-openai', model: 'gpt-4o',
      messages: [{ role: 'user', content: '看图' }],
    })
    assert.equal(r.text, 'vision-ok')
    assert.deepEqual(srv.requests.map((x) => x.auth), ['Bearer v-one', 'Bearer v-two'])
    assert.equal(vision.listVisionProviders().find((x) => x.providerId === 'mk-vision-openai')?.ready, true)

    srv.requests.length = 0
    const r2 = await vision.visionChat({
      providerId: 'mk-vision-solo', model: 'gpt-4o',
      messages: [{ role: 'user', content: '看图' }],
    })
    assert.equal(r2.text, 'vision-ok')
    assert.equal(srv.requests.length, 1)
    assert.equal(srv.requests[0].auth, 'Bearer v-solo')
  } finally {
    await srv.close()
  }
})

test('vision anthropic 分支：x-api-key 第一把 429 换第二把', async () => {
  const srv = await stubServer((req, rec) => {
    if (req.url === '/v1/messages') {
      if (rec.apiKey === 'c-one') return { status: 429, body: { error: { message: 'quota exceeded 额度用尽' } } }
      return { status: 200, body: { content: [{ type: 'text', text: 'claude-ok' }], usage: { input_tokens: 1 } } }
    }
    return { status: 404, body: {} }
  })
  try {
    store.patchConfig({
      llm: {
        providers: {
          'mk-vision-claude': {
            label: '多KeyClaude', kind: 'anthropic',
            baseUrl: srv.url, model: 'claude-sonnet-4', apiKey: 'c-one\nc-two',
          },
        },
      },
    })
    const r = await vision.visionChat({
      providerId: 'mk-vision-claude', model: 'claude-sonnet-4',
      messages: [{ role: 'user', content: '看图' }],
    })
    assert.equal(r.text, 'claude-ok')
    assert.deepEqual(srv.requests.map((x) => x.apiKey), ['c-one', 'c-two'])
  } finally {
    await srv.close()
  }
})

// ------------------------------------------------------------------ embeddings

test('embeddings：两把 key 第一把 429 换第二把；单把尾随换行归一', async () => {
  const srv = await stubServer((req, rec) => {
    if (req.url === '/v1/embeddings') {
      if (rec.auth === 'Bearer em-one') return { status: 429, body: { error: { message: 'quota exceeded 余额不足' } } }
      return { status: 200, body: { data: [{ embedding: [0.1, 0.2] }, { embedding: [0.3, 0.4] }] } }
    }
    return { status: 404, body: {} }
  })
  try {
    const cfg = { baseUrl: `${srv.url}/v1`, model: 'm', dim: 2, apiKey: 'em-one\nem-two' }
    const out = await embeddings.embedTexts(['a', 'b'], cfg)
    assert.deepEqual(out, [[0.1, 0.2], [0.3, 0.4]])
    assert.deepEqual(srv.requests.map((x) => x.auth), ['Bearer em-one', 'Bearer em-two'])
    assert.equal(embeddings.resolveKey({ apiKey: '  em-x \n em-y ' }), 'em-x')

    srv.requests.length = 0
    const out2 = await embeddings.embedTexts(['a', 'b'], { ...cfg, apiKey: 'em-solo\n' })
    assert.deepEqual(out2, [[0.1, 0.2], [0.3, 0.4]])
    assert.equal(srv.requests.length, 1)
    assert.equal(srv.requests[0].auth, 'Bearer em-solo')
  } finally {
    await srv.close()
  }
})

// ------------------------------------------------------------------ image 测试通道

test('testImageProvider：两把 key 第一把 429 换第二把；单把尾随换行不炸', async () => {
  const srv = await stubServer((req, rec) => {
    if (req.url === '/images/generations') {
      if (rec.auth === 'Bearer im-one') return { status: 429, body: { error: { message: 'quota 额度不足' } } }
      return { status: 400, body: { error: { message: 'prompt required' } } }
    }
    return { status: 404, body: {} }
  })
  try {
    store.patchConfig({
      image: {
        providers: {
          'mk-img': {
            id: 'mk-img', label: '多Key图', kind: 'openai-images',
            baseUrl: srv.url, model: 'img-model', apiKey: 'im-one\nim-two',
          },
          'mk-img-solo': {
            id: 'mk-img-solo', label: '单Key图', kind: 'openai-images',
            baseUrl: srv.url, model: 'img-model', apiKey: 'im-solo\n',
          },
        },
      },
    })
    const r = await image.testImageProvider('mk-img')
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.match(r.detail, /端点可达（400）/)
    assert.deepEqual(srv.requests.map((x) => x.auth), ['Bearer im-one', 'Bearer im-two'])

    srv.requests.length = 0
    const r2 = await image.testImageProvider('mk-img-solo')
    assert.equal(r2.ok, true, JSON.stringify(r2))
    assert.equal(srv.requests.length, 1)
    assert.equal(srv.requests[0].auth, 'Bearer im-solo')
  } finally {
    await srv.close()
  }
})
