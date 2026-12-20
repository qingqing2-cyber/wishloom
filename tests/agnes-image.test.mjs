/**
 * Agnes Image 2.5 Flash 通道测试（2026-12-19）：
 *   - 请求体：size 档位 / ratio 映射、extra_body.response_format、不放顶层 response_format / tags / n
 *   - 参考图：extra_body.image 是 data URI 数组
 *   - 响应：url 下载 与 b64_json 解码
 *   - 多 Key 轮换：第一把 401 自动换第二把
 *   - testImageProvider：真出图成功 / 401 失败
 *   - custom-providers：agnes-image 协议 + proxy 高级字段
 * 全部请求打到本机 127.0.0.1 桩，不碰真实配置 / userdata。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const previousHome = process.env.MANJU_STUDIO_HOME
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-agnes-'))
process.env.MANJU_STUDIO_HOME = home

const store = await import('../core/store.js')
const image = await import('../core/image.js')
const customProviders = await import('../core/custom-providers.js')

after(() => {
  if (previousHome === undefined) delete process.env.MANJU_STUDIO_HOME
  else process.env.MANJU_STUDIO_HOME = previousHome
  fs.rmSync(home, { recursive: true, force: true })
})

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('agnes-test-png-body'),
])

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
        res.writeHead(status, reply.headers || { 'content-type': 'image/png' })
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

function setProvider(id, patch) {
  store.patchConfig({
    image: {
      providers: {
        [id]: {
          id,
          label: '测试 Agnes',
          kind: 'agnes-image',
          baseUrl: 'https://api.agnes-ai.cn/v1',
          model: 'agnes-image-2.5-flash',
          apiKey: 'ag-key',
          ...patch,
        },
      },
    },
  })
}

test('请求体映射：尺寸档位 / 比例 / 字段约束', async () => {
  const srv = await stubServer(() => ({
    status: 200,
    body: { data: [{ b64_json: PNG_BYTES.toString('base64') }] },
  }))
  try {
    setProvider('ag-size', { baseUrl: `${srv.url}/v1` })
    const cases = [
      { width: 1024, height: 1024, size: '1K', ratio: '1:1' },
      { width: 1920, height: 1080, size: '2K', ratio: '16:9' },
      { width: 768, height: 1344, size: '1K', ratio: '9:16' },
    ]
    for (const c of cases) {
      const r = await image.generateImage({ providerId: 'ag-size', prompt: '一只橘猫', width: c.width, height: c.height })
      assert.equal(r.ext, 'png')
      assert.deepEqual(r.buffer, PNG_BYTES)
    }
    assert.equal(srv.requests.length, 3)
    srv.requests.forEach((req, i) => {
      const c = cases[i]
      assert.equal(req.method, 'POST')
      assert.equal(req.url, '/v1/images/generations')
      assert.equal(req.auth, 'Bearer ag-key')
      assert.equal(req.body.model, 'agnes-image-2.5-flash')
      assert.equal(req.body.prompt, '一只橘猫')
      assert.equal(req.body.size, c.size, `case ${i} size`)
      assert.equal(req.body.ratio, c.ratio, `case ${i} ratio`)
      assert.equal(req.body.extra_body.response_format, 'url')
      assert.equal('response_format' in req.body, false)
      assert.equal('tags' in req.body, false)
      assert.equal('n' in req.body, false)
    })
  } finally {
    await srv.close()
  }
})

test('参考图：extra_body.image 是 data URI 数组', async () => {
  const srv = await stubServer(() => ({
    status: 200,
    body: { data: [{ b64_json: PNG_BYTES.toString('base64') }] },
  }))
  try {
    const refPath = path.join(home, 'ref.png')
    fs.writeFileSync(refPath, PNG_BYTES)
    setProvider('ag-ref', { baseUrl: `${srv.url}/v1` })
    const r = await image.generateImage({ providerId: 'ag-ref', prompt: '改成水彩风', width: 1024, height: 1024, refImages: [refPath] })
    assert.deepEqual(r.buffer, PNG_BYTES)
    assert.equal(srv.requests.length, 1)
    const imgs = srv.requests[0].body.extra_body.image
    assert.ok(Array.isArray(imgs))
    assert.equal(imgs.length, 1)
    assert.ok(imgs[0].startsWith('data:image/png;base64,'))
    assert.equal(imgs[0], `data:image/png;base64,${PNG_BYTES.toString('base64')}`)
  } finally {
    await srv.close()
  }
})

test('url 响应：下载返回的 url 并识别扩展名', async () => {
  const srv = await stubServer((req, rec) => {
    if (req.url === '/v1/images/generations') {
      return { status: 200, body: { data: [{ url: `${srv.url}/out.png` }] } }
    }
    if (req.url === '/out.png') {
      return { status: 200, raw: PNG_BYTES, headers: { 'content-type': 'image/png' } }
    }
    return { status: 404, body: {} }
  })
  try {
    setProvider('ag-url', { baseUrl: `${srv.url}/v1` })
    const r = await image.generateImage({ providerId: 'ag-url', prompt: '一只橘猫', width: 1024, height: 1024 })
    assert.deepEqual(r.buffer, PNG_BYTES)
    assert.equal(r.ext, 'png')
    assert.equal(r.meta.provider, '测试 Agnes')
    assert.equal(r.meta.url, `${srv.url}/out.png`)
    assert.deepEqual(srv.requests.map((x) => `${x.method} ${x.url}`), ['POST /v1/images/generations', 'GET /out.png'])
  } finally {
    await srv.close()
  }
})

test('b64_json 响应：解码正确', async () => {
  const srv = await stubServer(() => ({
    status: 200,
    body: { data: [{ b64_json: PNG_BYTES.toString('base64') }] },
  }))
  try {
    setProvider('ag-b64', { baseUrl: `${srv.url}/v1` })
    const r = await image.generateImage({ providerId: 'ag-b64', prompt: '一只橘猫', width: 1024, height: 1024 })
    assert.equal(r.ext, 'png')
    assert.deepEqual(r.buffer, PNG_BYTES)
    assert.equal(r.buffer[0], 0x89)
    assert.equal(r.buffer[1], 0x50)
    assert.equal(srv.requests.length, 1)
  } finally {
    await srv.close()
  }
})

test('多 Key 轮换：第一把 401 自动换第二把', async () => {
  const srv = await stubServer((req, rec) => {
    if (rec.auth === 'Bearer ag-one') return { status: 401, body: { error: { message: 'invalid api key' } } }
    return { status: 200, body: { data: [{ b64_json: PNG_BYTES.toString('base64') }] } }
  })
  try {
    setProvider('ag-multi', { baseUrl: `${srv.url}/v1`, apiKey: 'ag-one\nag-two' })
    const r = await image.generateImage({ providerId: 'ag-multi', prompt: '一只橘猫', width: 1024, height: 1024 })
    assert.deepEqual(r.buffer, PNG_BYTES)
    assert.deepEqual(srv.requests.map((x) => x.auth), ['Bearer ag-one', 'Bearer ag-two'])
  } finally {
    await srv.close()
  }
})

test('testImageProvider：成功返回 ok:true，401 返回 ok:false', async () => {
  const srv = await stubServer((req, rec) => {
    if (rec.auth === 'Bearer good-key') {
      return { status: 200, body: { data: [{ url: 'https://example.invalid/out.png' }] } }
    }
    return { status: 401, body: { error: { message: 'invalid api key' } } }
  })
  try {
    setProvider('ag-test-good', { baseUrl: `${srv.url}/v1`, apiKey: 'good-key' })
    setProvider('ag-test-bad', { baseUrl: `${srv.url}/v1`, apiKey: 'bad-key' })

    const good = await image.testImageProvider('ag-test-good')
    assert.deepEqual(good, { ok: true, detail: 'Agnes 出图正常（agnes-image-2.5-flash）' })
    const probe = srv.requests[0]
    assert.equal(probe.url, '/v1/images/generations')
    assert.equal(probe.body.model, 'agnes-image-2.5-flash')
    assert.equal(probe.body.prompt, 'a small red dot on white background')
    assert.equal(probe.body.size, '1K')
    assert.equal(probe.body.ratio, '1:1')
    assert.equal(probe.body.extra_body.response_format, 'url')
    assert.equal('response_format' in probe.body, false)

    const bad = await image.testImageProvider('ag-test-bad')
    assert.equal(bad.ok, false)
    assert.equal(bad.detail, 'API Key 无效或没权限')
  } finally {
    await srv.close()
  }
})

test('custom-providers.addProvider：agnes-image 协议 + proxy 落盘', async () => {
  const specs = customProviders.specs()
  const imgSpec = specs.find((s) => s.channel === 'image')
  const proto = imgSpec.protocols.find((x) => x.id === 'agnes-image')
  assert.ok(proto, '协议表里应有 agnes-image')
  assert.equal(proto.kind, 'agnes-image')
  assert.deepEqual(proto.advanced, ['proxy'])

  const r = customProviders.addProvider({
    channel: 'image',
    label: '我的 Agnes',
    baseUrl: 'https://apihub.agnes-ai.com/v1',
    apiKey: 'custom-key',
    protocol: 'agnes-image',
    models: 'agnes-image-2.5-flash',
    advanced: { proxy: 'http://127.0.0.1:7897' },
  })
  assert.equal(r.ok, true)
  assert.equal(r.entry.kind, 'agnes-image')
  assert.equal(r.entry.proxy, 'http://127.0.0.1:7897')
  assert.equal(r.entry.model, 'agnes-image-2.5-flash')
  const saved = store.loadConfig().image.providers[r.id]
  assert.equal(saved.kind, 'agnes-image')
  assert.equal(saved.proxy, 'http://127.0.0.1:7897')
})
