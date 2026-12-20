/**
 * 回归：magpie 等「长回答」通道被 180s 响应头超时掐断 → 无限重试出不来结果（2026-12-20 用户报障）。
 *
 * 根因（实测证据见 ~/.config/magpie/usage.jsonl）：
 *   - core/net-install.js 给全局 undici Agent 设的 headersTimeout 只有 180s；
 *   - LLM 通道走非流式（stream:false），响应头要等整段回答生成完才回来 ——
 *     免费推理模型一次吐 1~2 万 token 要 2~4 分钟，180s 一到 undici 抛 UND_ERR_HEADERS_TIMEOUT；
 *   - fetchRetry 把它当网络抖动无限重试，界面只剩「24 秒后重试」一遍遍滚。
 *
 * 修法：
 *   - headersTimeout 提到 600s；fetchRetry 单次超时提到 590s（略小，保证先触发自己的超时、文案说人话）；
 *   - 连续超时达到上限就抛错，不再对着「一直不回话」的上游无限空转；
 *   - UND_ERR_* 超时码翻成人话（保留原码排障）；重试提示带上第几次失败。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const ENV_KEYS = [
  'MANJU_STUDIO_HOME',
  'MAGPIE_HOME',
  'MANJU_NET_CONNECT_TIMEOUT_MS',
  'MANJU_NET_HEADERS_TIMEOUT_MS',
  'MANJU_NET_BODY_TIMEOUT_MS',
  'MANJU_LLM_TIMEOUT_MS',
  'MANJU_LLM_TIMEOUT_MAX_TRIES',
  'MANJU_LLM_RETRY_BASE_MS',
  'MANJU_LLM_RETRY_MAX_MS',
]
const previousEnv = {}
for (const k of ENV_KEYS) previousEnv[k] = process.env[k]

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-llm-headers-timeout-'))
process.env.MANJU_STUDIO_HOME = path.join(home, 'studio')
process.env.MAGPIE_HOME = path.join(home, 'magpie')
fs.mkdirSync(process.env.MAGPIE_HOME, { recursive: true })
process.env.MANJU_LLM_RETRY_BASE_MS = '5'
process.env.MANJU_LLM_RETRY_MAX_MS = '10'

const { patchConfig } = await import('../core/store.js')
const { fetchRetry, llmTimeoutMs } = await import('../core/http.js')
const { defaultTimeouts, installNetProxy, uninstallNetProxy } = await import('../core/net-install.js')
const { chat } = await import('../core/llm.js')

const messages = [{ role: 'user', content: 'hello' }]

after(async () => {
  await uninstallNetProxy().catch(() => {})
  for (const k of ENV_KEYS) {
    if (previousEnv[k] === undefined) delete process.env[k]
    else process.env[k] = previousEnv[k]
  }
  fs.rmSync(home, { recursive: true, force: true })
})

async function testServer(onRequest) {
  const requests = []
  const sockets = new Set()
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', async () => {
      try {
        const request = JSON.parse(body)
        requests.push(request)
        await onRequest(requests.length, request, res)
      } catch (error) {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' })
        if (!res.writableEnded) res.end(String(error?.stack || error))
      }
    })
  })
  server.on('connection', (s) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    requests,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.destroy()
        server.close(() => resolve())
      }),
  }
}

function ok(res, text = 'ok') {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({
    model: 'upstream-model',
    choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
  }))
}

function fail(res, status = 503, message = 'temporary upstream failure') {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: { message } }))
}

function setProvider(id, baseUrl, model = 'test-model') {
  patchConfig({
    llm: {
      active: id,
      providers: {
        [id]: {
          label: '测试网关',
          baseUrl: `${baseUrl}/v1`,
          kind: 'openai',
          model,
          needsKey: false,
          apiKey: '',
        },
      },
    },
  })
}

test('默认超时配套：headersTimeout ≥ 600s，且必须大于 fetchRetry 单次超时（180s 会掐死长回答）', () => {
  const t = defaultTimeouts()
  assert.ok(t.headers >= 600_000, `headersTimeout 应 ≥ 600s，实际 ${t.headers}ms`)
  assert.ok(
    t.headers > llmTimeoutMs(),
    `headersTimeout(${t.headers}) 必须比 fetchRetry 单次超时(${llmTimeoutMs()}) 长，否则先触发的是 undici 内部码`,
  )
  assert.ok(llmTimeoutMs() >= 500_000, `fetchRetry 单次等待要够长回答（实测 1~2 万 token 要 2~4 分钟），实际 ${llmTimeoutMs()}ms`)
})

test('环境变量可以覆盖默认超时（排障 / 测试用）', () => {
  const prevHeaders = process.env.MANJU_NET_HEADERS_TIMEOUT_MS
  const prevLlm = process.env.MANJU_LLM_TIMEOUT_MS
  try {
    process.env.MANJU_NET_HEADERS_TIMEOUT_MS = '1234'
    process.env.MANJU_LLM_TIMEOUT_MS = '999'
    assert.equal(defaultTimeouts().headers, 1234)
    assert.equal(llmTimeoutMs(), 999)
  } finally {
    if (prevHeaders === undefined) delete process.env.MANJU_NET_HEADERS_TIMEOUT_MS
    else process.env.MANJU_NET_HEADERS_TIMEOUT_MS = prevHeaders
    if (prevLlm === undefined) delete process.env.MANJU_LLM_TIMEOUT_MS
    else process.env.MANJU_LLM_TIMEOUT_MS = prevLlm
  }
})

test('撞上 undici headersTimeout：reason 翻成人话并保留 UND_ERR_HEADERS_TIMEOUT 便于排障', async () => {
  // 注意：undici 的 headersTimeout 走「快定时器」（约 500ms 一跳、误差 ≤1s），
  // 设 150ms 不会在 150ms 准时触发 —— 这里用 1200ms，服务端拖 2500ms 才回，保证必撞。
  process.env.MANJU_NET_HEADERS_TIMEOUT_MS = '1200'
  await installNetProxy({ mode: 'none' })
  const server = await testServer(async (_n, _request, res) => {
    await new Promise((resolve) => setTimeout(resolve, 2500))
    ok(res, 'late')
  })
  try {
    const waits = []
    await assert.rejects(
      fetchRetry(
        `${server.baseUrl}/v1/chat/completions`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
        {
          attempts: 2,
          label: '慢网关',
          baseDelayMs: 5,
          maxDelayMs: 5,
          timeoutMs: 5000,
          onWait: (info) => waits.push(info),
        },
      ),
      (e) => /慢网关 连不上：/.test(e.message) && /响应头超时/.test(e.message) && /UND_ERR_HEADERS_TIMEOUT/.test(e.message),
    )
    assert.equal(waits.length, 1)
    assert.match(String(waits[0].reason), /响应头超时/)
    assert.match(String(waits[0].reason), /UND_ERR_HEADERS_TIMEOUT/)
  } finally {
    delete process.env.MANJU_NET_HEADERS_TIMEOUT_MS
    await uninstallNetProxy()
    await server.close()
  }
})

test('单次超时比 headersTimeout 短时：先触发自己的超时，报「超时：N 秒没有回应」而不是 UND_ERR', async () => {
  process.env.MANJU_NET_HEADERS_TIMEOUT_MS = '5000'
  await installNetProxy({ mode: 'none' })
  const server = await testServer(async () => {
    /* 永不回话 */
  })
  try {
    await assert.rejects(
      fetchRetry(
        `${server.baseUrl}/v1/chat/completions`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
        { attempts: 1, label: '慢网关', timeoutMs: 1000 },
      ),
      (e) => /慢网关 超时：1 秒没有回应/.test(e.message) && !/UND_ERR/.test(e.message),
    )
  } finally {
    delete process.env.MANJU_NET_HEADERS_TIMEOUT_MS
    await uninstallNetProxy()
    await server.close()
  }
})

test('连续超时达到上限（3 次）就抛错：不再对「一直不回话」的上游无限空转', async () => {
  process.env.MANJU_NET_HEADERS_TIMEOUT_MS = '5000'
  await installNetProxy({ mode: 'none' })
  const server = await testServer(async () => {
    /* 永不回话 */
  })
  try {
    const waits = []
    await assert.rejects(
      fetchRetry(
        `${server.baseUrl}/v1/chat/completions`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
        {
          attempts: Infinity,
          label: '不回话的网关',
          timeoutMs: 80,
          baseDelayMs: 5,
          maxDelayMs: 5,
          onWait: (info) => waits.push(info),
        },
      ),
      (e) => /不回话的网关 连续 3 次/.test(e.message) && /都没有回应/.test(e.message),
    )
    assert.equal(waits.length, 2, '前两次超时后等待重试，第 3 次超时直接抛错')
  } finally {
    delete process.env.MANJU_NET_HEADERS_TIMEOUT_MS
    await uninstallNetProxy()
    await server.close()
  }
})

test('非超时错误不累计超时次数：503 之后超时计数重新开始（无限重试照常等）', async () => {
  const server = await testServer(async (n, _request, res) => {
    if (n <= 3) return fail(res, 503, 'busy')
    ok(res, 'recovered after 503')
  })
  try {
    setProvider('reset', server.baseUrl)
    const r = await chat({
      llm: { providerId: 'reset' },
      messages,
      signal: new AbortController().signal,
    })
    assert.equal(r.text, 'recovered after 503')
    assert.equal(server.requests.length, 4)
  } finally {
    await server.close()
  }
})

test('重试提示带上第几次失败（无限重试时用户能看出已经重试了几轮）', async () => {
  const server = await testServer(async (n, _request, res) => {
    if (n === 1) return fail(res, 503, 'busy')
    ok(res, 'done')
  })
  try {
    setProvider('notice', server.baseUrl)
    const events = []
    const r = await chat({
      llm: { providerId: 'notice' },
      messages,
      signal: new AbortController().signal,
      onEvent: (e) => events.push(e),
    })
    assert.equal(r.text, 'done')
    const retry = events.find((e) => e.routeRetry === true)
    assert.ok(retry, '应有重试事件')
    assert.match(String(retry.text), /第 1 次/)
    assert.match(String(retry.text), /HTTP 503/)
    assert.match(String(retry.text), /秒后重试/)
  } finally {
    await server.close()
  }
})
