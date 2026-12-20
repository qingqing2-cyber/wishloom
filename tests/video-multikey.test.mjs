/**
 * 多 Key 回归（2026-12-18，item 28）：
 *   A. 两行 apiKey 时 testVideo / fetchModels 不会把带换行的字符串拼进 Authorization
 *      （Node fetch 会直接抛 "invalid header value"），而是按 keysOf 拆成单把 Key；
 *      testVideo 还会在某把 Key 401/403 时换下一把再试。
 *   B. 设置页 5 处 API Key 已换成 key-list「一键一框」控件（静态接线守卫）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const previousHome = process.env.MANJU_STUDIO_HOME
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-qa-videokey-'))
process.env.MANJU_STUDIO_HOME = home

const store = await import('../core/store.js')
const video = await import('../core/video.js')
const models = await import('../core/models.js')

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
      requests.push({ method: req.method, url: req.url, auth: req.headers.authorization || '', body: parsed })
      const reply = handler(requests.length, req, parsed)
      res.writeHead(reply.status || 200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(reply.body ?? {}))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: server.address().port,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

test('A1 testVideo：两行 apiKey 按顺序用单把 Key 请求，不会抛 invalid header value', async () => {
  const srv = await stubServer((n) => {
    // 第一把 Key 无效（401），第二把能通（400 = 参数不全但端点和模型认）
    if (n === 1) return { status: 401, body: { error: { message: 'invalid key' } } }
    return { status: 400, body: { error: { message: 'prompt required' } } }
  })
  try {
    store.patchConfig({
      video: {
        active: 'mk',
        providers: {
          mk: {
            id: 'mk',
            label: '多Key视频',
            kind: 'async-video',
            baseUrl: `http://127.0.0.1:${srv.port}`,
            submitPath: '/videos/generations',
            model: 'm1',
            apiKey: 'key-one\nkey-two',
          },
        },
      },
    })
    const r = await video.testVideo('mk')
    assert.equal(r.ok, true, `应能正常测试通过：${JSON.stringify(r)}`)
    assert.match(r.detail, /接口可达（400）/)
    assert.equal(srv.requests.length, 2, '第一把 401 后应换第二把再试')
    assert.equal(srv.requests[0].auth, 'Bearer key-one')
    assert.equal(srv.requests[1].auth, 'Bearer key-two')
  } finally {
    await srv.close()
  }
})

test('A2 testVideo：单把 Key 带尾随换行也先 trim 再拼 header', async () => {
  const srv = await stubServer(() => ({ status: 400, body: { error: { message: 'prompt required' } } }))
  try {
    store.patchConfig({
      video: {
        active: 'one',
        providers: {
          one: {
            id: 'one',
            label: '单Key视频',
            kind: 'async-video',
            baseUrl: `http://127.0.0.1:${srv.port}`,
            submitPath: '/videos/generations',
            model: 'm1',
            apiKey: 'solo-key\n',
          },
        },
      },
    })
    const r = await video.testVideo('one')
    assert.equal(r.ok, true)
    assert.equal(srv.requests.length, 1)
    assert.equal(srv.requests[0].auth, 'Bearer solo-key')
  } finally {
    await srv.close()
  }
})

test('A3 fetchModels：两行 apiKey 只把第一把拼进 Authorization', async () => {
  const srv = await stubServer(() => ({ status: 200, body: { data: [{ id: 'model-a' }, { id: 'model-b' }] } }))
  try {
    const r = await models.fetchModels('llm', 'custom-draft', 'key-one\nkey-two', `http://127.0.0.1:${srv.port}/v1`)
    assert.equal(r.ok, true, `刷新模型应成功：${JSON.stringify(r)}`)
    assert.deepEqual(r.models, ['model-a', 'model-b'])
    assert.equal(srv.requests.length, 1)
    assert.equal(srv.requests[0].url, '/v1/models')
    assert.equal(srv.requests[0].auth, 'Bearer key-one')
  } finally {
    await srv.close()
  }
})

test('A4 fetchModels：逗号分隔 / 数组形态的 apiKey 同样归一成单把', async () => {
  const srv = await stubServer(() => ({ status: 200, body: { data: [{ id: 'model-a' }] } }))
  try {
    const r1 = await models.fetchModels('llm', 'custom-draft', 'k1, k2，k3', `http://127.0.0.1:${srv.port}/v1`)
    assert.equal(r1.ok, true)
    assert.equal(srv.requests.at(-1).auth, 'Bearer k1')
    const r2 = await models.fetchModels('llm', 'custom-draft', ['', 'k2', 'k3'], `http://127.0.0.1:${srv.port}/v1`)
    assert.equal(r2.ok, true)
    assert.equal(srv.requests.at(-1).auth, 'Bearer k2')
  } finally {
    await srv.close()
  }
})

test('B1 设置页 5 处 API Key 都换成了 key-list 容器（不再有 textarea）', () => {
  const root = path.resolve(import.meta.dirname, '..')
  const html = fs.readFileSync(path.join(root, 'renderer/index.html'), 'utf8')
  const app = fs.readFileSync(path.join(root, 'renderer/app.js'), 'utf8')
  const css = fs.readFileSync(path.join(root, 'renderer/style.css'), 'utf8')
  for (const id of ['cfg-llm-key', 'cfg-image-key', 'cfg-video-key', 'cfg-tts-key', 'cfg-edit-key']) {
    assert.match(html, new RegExp(`id="${id}"[^>]*class="key-list"[^>]*data-key-list`), `${id} 应是 key-list 容器`)
    assert.ok(!new RegExp(`<textarea[^>]*id="${id}"`).test(html), `${id} 不该还是 textarea`)
    assert.match(app, new RegExp(`setKeyList\\('${id}'`), `${id} 应走 setKeyList`)
  }
  // 控件核心能力都在
  assert.match(app, /function splitApiKeyInput\(raw\)/)
  assert.match(app, /function keyListValue\(/)
  assert.match(app, /keyListValue\(node\)/) // collectSettingsPatch 的 val 认得 key-list
  assert.match(app, /key-list-add/)
  assert.match(app, /key-list-del/)
  assert.match(css, /\.key-list-row\s*>\s*input\.key-mask/)
  // 不再有直接对 key-list 根节点读 .value 的旧写法
  assert.ok(!/\$\('#cfg-(?:llm|image|video|tts|edit)-key'\)\.value/.test(app), '不能再把 key-list 根当 textarea 用')
})
