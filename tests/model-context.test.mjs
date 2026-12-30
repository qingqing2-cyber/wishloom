/**
 * 服务商在 /models 里报的上下文窗口要留下来（2026-12-24 用户问「为什么是猜的」）。
 *
 * 之前 fetchModels 只把 id 抠出来（`map(m => m.id)`），OpenRouter / 网关这类
 * 明确回了 `context_length` 的字段被整份丢掉，于是软件只能按模型名猜 ——
 * 而网关路由名（`group/ds4.1f`、`sensenova-token-plan/deepseek-flash`）根本猜不着。
 * 这里钉住：清单里带窗口就存进 meta，探活缓存到 config.modelLive，
 * resolveLlm 交给 windowOf 用，来源优先于猜测。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-ctx-src-'))
process.env.MANJU_STUDIO_HOME = home

const { fetchModels } = await import('../core/models.js')
const store = await import('../core/store.js')
const { windowOf, windowRangeOf } = await import('../core/context-window.js')

function serve(data) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data }))
    })
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })
}

test('/models 里的 context_length 会被收进 meta，不再丢掉', async () => {
  const rows = [
    { id: 'group/ds4.1f', display_name: 'DS4.1F', context_length: 1048576, max_output_tokens: 524288, pricing: { prompt: '0', completion: '0' } },
    { id: 'deepseek-chat', max_input_tokens: 65536 },
    { id: 'gemini-2.5-pro', input_token_limit: 1048576 },
    { id: 'bge-m3-embedding' },
  ]
  const { server, port } = await serve(rows)
  try {
    const r = await fetchModels('llm', 'custom', 'k', `http://127.0.0.1:${port}/v1`)
    assert.equal(r.ok, true, r.reason)
    assert.equal(r.meta['group/ds4.1f'].context, 1048576)
    assert.equal(r.meta['group/ds4.1f'].free, true, '免费标记仍在')
    assert.equal(r.meta['deepseek-chat'].context, 65536)
    assert.equal(r.meta['gemini-2.5-pro'].context, 1048576)
    assert.ok(!r.meta['bge-m3-embedding'], '没报窗口的模型不该凭空多出 meta')
  } finally {
    await new Promise((res) => server.close(res))
  }
})

test('探活缓存里的窗口会被 resolveLlm 带出来，并优先于按名字猜', () => {
  store.patchConfig({
    llm: { active: 'gw', providers: { gw: { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'x', model: 'group/ds4.1f', kind: 'openai' } } },
    modelLive: { 'llm:gw': { ids: ['group/ds4.1f'], meta: { 'group/ds4.1f': { context: 1048576 } }, at: Date.now(), ok: true } },
  })
  const llm = store.resolveLlm(store.loadConfig())
  assert.equal(llm.reportedContext, 1048576)
  // 网关路由名按名字猜只有兜底 128000，报了 1M 就用 1M
  assert.equal(windowOf({ model: 'group/ds4.1f' }), 128000)
  assert.equal(windowOf(llm), 1048576)
  const r = windowRangeOf(llm)
  assert.equal(r.source, 'reported')
  assert.equal(r.guessed, false)
  // 用户滑杆设过的 > 通道填的 > 服务商报的 > 猜的
  assert.equal(windowRangeOf({ ...llm, contextWindow: 262144 }).source, 'channel')
  assert.equal(windowRangeOf({ ...llm, modelContext: 524288 }).source, 'model')
  assert.equal(windowOf({ ...llm, modelContext: 524288 }), 524288)
})

test('magpie 清单带出每条路由的窗口', async () => {
  const rows = [
    { id: 'group/ds4.1f', display_name: 'DS4.1F', context_length: 1048576 },
    { id: 'nvidia/deepseek-chat', owned_by: 'nvidia' },
  ]
  const { server, port } = await serve(rows)
  try {
    store.patchConfig({ magpie: { baseUrl: `http://127.0.0.1:${port}` } })
    const magpie = await import('../core/magpie.js')
    const list = await magpie.magpieChatModels()
    assert.equal(list.find((r) => r.id === 'group/ds4.1f').context, 1048576)
    assert.equal(list.find((r) => r.id === 'nvidia/deepseek-chat').context, 0, '没报窗口的就是 0，不瞎填')
    assert.equal(list.find((r) => r.id === 'group/ds4.1f').label, 'DS4.1F')
  } finally {
    await new Promise((res) => server.close(res))
    store.patchConfig({ magpie: { baseUrl: 'http://127.0.0.1:3425' } })
  }
})
