/**
 * item 32 回归：LLM 请求失败无限重试 + magpie group/* 成员级 failover。
 *
 * 全部隔离在临时 MANJU_STUDIO_HOME / MAGPIE_HOME；HTTP 用本地 127.0.0.1 桩；
 * 退避基数/上限/缓存 TTL 用环境变量压到几十毫秒，不碰真配置和 userdata。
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
  'MANJU_LLM_RETRY_BASE_MS',
  'MANJU_LLM_RETRY_MAX_MS',
  'MANJU_MAGPIE_RETRY_BASE_MS',
  'MANJU_MAGPIE_RETRY_MAX_MS',
  'MANJU_MAGPIE_GOOD_TTL_MS',
  'MANJU_MAGPIE_GROUP_DOWN_MS',
]
const previousEnv = {}
for (const k of ENV_KEYS) previousEnv[k] = process.env[k]

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-llm-retry-'))
const magpieHome = path.join(home, 'magpie')
process.env.MANJU_STUDIO_HOME = path.join(home, 'studio')
process.env.MAGPIE_HOME = magpieHome
process.env.MANJU_LLM_RETRY_BASE_MS = '20'
process.env.MANJU_LLM_RETRY_MAX_MS = '40'
process.env.MANJU_MAGPIE_RETRY_BASE_MS = '20'
process.env.MANJU_MAGPIE_RETRY_MAX_MS = '40'
process.env.MANJU_MAGPIE_GOOD_TTL_MS = '60000'
process.env.MANJU_MAGPIE_GROUP_DOWN_MS = '60000'
fs.mkdirSync(magpieHome, { recursive: true })

const { patchConfig } = await import('../core/store.js')
const { chat } = await import('../core/llm.js')

const messages = [{ role: 'user', content: 'hello' }]

after(() => {
  for (const k of ENV_KEYS) {
    if (previousEnv[k] === undefined) delete process.env[k]
    else process.env[k] = previousEnv[k]
  }
  fs.rmSync(home, { recursive: true, force: true })
})

async function testServer(onRequest) {
  const requests = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', async () => {
      try {
        const request = JSON.parse(body)
        requests.push(request)
        await onRequest(requests.length, request, res)
      } catch (error) {
        res.writeHead(500, { 'content-type': 'text/plain' })
        res.end(String(error?.stack || error))
      }
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    requests,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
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

function badJson(res) {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end('<html>gateway hiccup</html>')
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
          label: id,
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

function setMagpieGroups(groups, baseUrl, model) {
  fs.writeFileSync(path.join(magpieHome, 'providers.json'), JSON.stringify({ providers: [], groups }), 'utf8')
  setProvider('magpie', baseUrl, model || `group/${groups[0]?.id || 'g'}`)
}

const group = (id, members, off = []) => ({ id, name: id, routing: 'order', members, off })

test('桩连续失败 8 次（超过旧的 6 次上限）后 200：无限重试最终成功', async () => {
  const server = await testServer(async (n, _request, res) => {
    if (n <= 8) return fail(res, 503, 'still down')
    ok(res, 'finally ok')
  })
  try {
    setProvider('inf', server.baseUrl)
    const events = []
    const result = await chat({
      llm: { providerId: 'inf' },
      messages,
      signal: new AbortController().signal,
      onEvent: (event) => events.push(event),
    })
    assert.equal(result.text, 'finally ok')
    assert.equal(server.requests.length, 9, '失败 8 次后第 9 次成功，不能在第 6 次就放弃')
    assert.ok(events.some((e) => e.routeRetry === true), '重试应有进度事件')
  } finally {
    await server.close()
  }
})

test('坏 JSON 响应（200 但正文不是 JSON）→ 重试后成功', async () => {
  const server = await testServer(async (n, _request, res) => {
    if (n <= 2) return badJson(res)
    ok(res, 'json recovered')
  })
  try {
    setProvider('badjson', server.baseUrl)
    const result = await chat({
      llm: { providerId: 'badjson' },
      messages,
      signal: new AbortController().signal,
    })
    assert.equal(result.text, 'json recovered')
    assert.equal(server.requests.length, 3)
  } finally {
    await server.close()
  }
})

test('400 不可重试：立刻抛错，只发 1 次请求', async () => {
  const server = await testServer(async (_n, _request, res) => fail(res, 400, 'bad request'))
  try {
    setProvider('bad400', server.baseUrl)
    const startedAt = Date.now()
    await assert.rejects(
      chat({ llm: { providerId: 'bad400' }, messages, signal: new AbortController().signal }),
      (e) => /400|bad request/.test(String(e?.message || e)),
    )
    assert.equal(server.requests.length, 1)
    assert.ok(Date.now() - startedAt < 500, '400 不能等退避')
  } finally {
    await server.close()
  }
})

test('失败 10 次后 abort：立刻抛「已取消」，不再发请求', async () => {
  const controller = new AbortController()
  let abortedAt = 0
  const server = await testServer(async (n, _request, res) => {
    fail(res, 503, `down ${n}`)
    if (n === 10) {
      setTimeout(() => {
        abortedAt = Date.now()
        controller.abort()
      }, 5)
    }
  })
  try {
    setProvider('abort', server.baseUrl)
    await assert.rejects(
      chat({ llm: { providerId: 'abort' }, messages, signal: controller.signal }),
      (e) => /已取消/.test(String(e?.message || e)) || e?.name === 'AbortError',
    )
    assert.ok(abortedAt > 0, '应当至少失败 10 次后才 abort')
    assert.ok(Date.now() - abortedAt < 500, 'abort 必须立刻生效，不能等完退避')
    const countAtAbort = server.requests.length
    assert.equal(countAtAbort, 10, '第 10 次失败后暂停，不该再发第 11 次')
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.equal(server.requests.length, countAtAbort)
  } finally {
    await server.close()
  }
})

test('magpie group/*：每次先走 group（路由组优先）→ group 失败才兜底并跳过刚撞过的第一个成员；冷却期内直接兜底；冷却过后回到 group', async () => {
  let phase = 1
  const server = await testServer(async (_n, request, res) => {
    const model = request.model
    if (phase === 1) {
      if (model === 'vendor/model-b') return ok(res, 'from-b')
      return fail(res, 503, 'down')
    }
    if (phase === 2) {
      if (model === 'vendor/model-b') return ok(res, 'still-b')
      return fail(res, 503, 'down')
    }
    if (phase === 3) {
      // 冷却已过：group 先试（失败）→ B（上次兜底成功，排第一）失败 → hash 失败 → A 成功
      if (model === 'vendor/model-a') return ok(res, 'back-to-a')
      return fail(res, 503, 'down')
    }
    // phase 4：第一供应商恢复，group 直接成功
    if (model === 'group/g-failover') return ok(res, 'group-ok')
    return fail(res, 503, 'down')
  })
  const prevDown = process.env.MANJU_MAGPIE_GROUP_DOWN_MS
  try {
    process.env.MANJU_MAGPIE_GROUP_DOWN_MS = '25'
    setMagpieGroups([
      group(
        'g-failover',
        ['off/model-off', 'vendor/model-a', 'vendor/model-b', 'vendor/model-hash#1234abcd'],
        ['off/model-off'],
      ),
    ], server.baseUrl)

    // 第 1 次：group 失败 → 跳过账本第一个成员 A（group 刚撞的就是它）→ B 成功
    const r1 = await chat({
      llm: { providerId: 'magpie' },
      messages,
      signal: new AbortController().signal,
    })
    assert.equal(r1.text, 'from-b')
    assert.deepEqual(server.requests.map((r) => r.model), [
      'group/g-failover',
      'vendor/model-b',
    ])
    assert.ok(!server.requests.some((r) => r.model === 'off/model-off'), 'off 成员不能被选中')

    // 第 2 次（冷却期内）：不再先撞 group，直接用上次兜底成功的 B
    phase = 2
    const before2 = server.requests.length
    const r2 = await chat({
      llm: { providerId: 'magpie' },
      messages,
      signal: new AbortController().signal,
    })
    assert.equal(r2.text, 'still-b')
    assert.deepEqual(server.requests.slice(before2).map((r) => r.model), ['vendor/model-b'])

    // 第 3 次（冷却已过）：回到 group 先试；group 失败 → B → hash → A
    phase = 3
    await new Promise((resolve) => setTimeout(resolve, 40))
    const before3 = server.requests.length
    const r3 = await chat({
      llm: { providerId: 'magpie' },
      messages,
      signal: new AbortController().signal,
    })
    assert.equal(r3.text, 'back-to-a')
    assert.deepEqual(server.requests.slice(before3).map((r) => r.model), [
      'group/g-failover',
      'vendor/model-b',
      'vendor/model-hash#1234abcd',
      'vendor/model-a',
    ])

    // 第 4 次（第一供应商恢复）：冷却过后仍然先走 group，group 成功就直接用它，不再直连成员
    phase = 4
    await new Promise((resolve) => setTimeout(resolve, 40))
    const before4 = server.requests.length
    const r4 = await chat({
      llm: { providerId: 'magpie' },
      messages,
      signal: new AbortController().signal,
    })
    assert.equal(r4.text, 'group-ok')
    assert.deepEqual(server.requests.slice(before4).map((r) => r.model), ['group/g-failover'])
  } finally {
    if (prevDown === undefined) delete process.env.MANJU_MAGPIE_GROUP_DOWN_MS
    else process.env.MANJU_MAGPIE_GROUP_DOWN_MS = prevDown
    await server.close()
  }
})

test('magpie group/*：带 #hash 的成员照账本原文当 model 传；一圈都失败后等一会儿再来一圈', async () => {
  const hashId = 'workbuddy-ai/deepseek-v4.1-flash-sg#548f86cdb42f57fa'
  const server = await testServer(async (n, request, res) => {
    const model = request.model
    if (model === 'group/g-cycle') return fail(res, 503, 'group down')
    if (model === hashId) {
      // 第 1 轮这个成员也失败；第 2 轮成功，证明轮间会等待再重试
      const hashHits = server.requests.filter((r) => r.model === hashId).length
      if (hashHits >= 2) return ok(res, 'hash member ok')
    }
    return fail(res, 503, 'member down')
  })
  try {
    setMagpieGroups([
      group('g-cycle', [hashId], []),
    ], server.baseUrl)
    const startedAt = Date.now()
    const r = await chat({
      llm: { providerId: 'magpie' },
      messages,
      signal: new AbortController().signal,
    })
    assert.equal(r.text, 'hash member ok')
    // 第 1 轮：group 失败（进入冷却）→ 唯一成员 hashId 失败；第 2 轮：冷却中直接试 hashId 成功
    // （不再重复撞刚失败的 group），证明轮间会等待再重试
    assert.deepEqual(server.requests.map((request) => request.model), [
      'group/g-cycle',
      hashId,
      hashId,
    ])
    assert.ok(Date.now() - startedAt >= 15, '轮间应该等待退避时间')
  } finally {
    await server.close()
  }
})

test('magpie group/*：非 magpie provider 不做成员 failover，只有无限重试', async () => {
  const server = await testServer(async (n, _request, res) => {
    if (n <= 7) return fail(res, 502, 'bad gateway')
    ok(res, 'plain provider ok')
  })
  try {
    // baseUrl 指定为普通 provider 端口（非 magpie 3425/18789）
    setProvider('plain', server.baseUrl, 'group/looks-like-group')
    const r = await chat({
      llm: { providerId: 'plain' },
      messages,
      signal: new AbortController().signal,
    })
    assert.equal(r.text, 'plain provider ok')
    assert.equal(server.requests.length, 8)
    assert.ok(server.requests.every((req) => req.model === 'group/looks-like-group'))
  } finally {
    await server.close()
  }
})
