import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const previousHome = process.env.MANJU_STUDIO_HOME
const previousMagpieHome = process.env.MAGPIE_HOME
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-magpie-chat-group-'))
const magpieHome = path.join(home, 'magpie')
process.env.MANJU_STUDIO_HOME = path.join(home, 'studio')
process.env.MAGPIE_HOME = magpieHome
fs.mkdirSync(magpieHome, { recursive: true })

const { patchConfig } = await import('../core/store.js')
const { chat } = await import('../core/llm.js')

function setMagpieGroups(groups, baseUrl) {
  fs.writeFileSync(path.join(magpieHome, 'providers.json'), JSON.stringify({ providers: [], groups }), 'utf8')
  patchConfig({
    llm: {
      active: 'magpie',
      providers: {
        magpie: {
          label: 'magpie test gateway',
          baseUrl: `${baseUrl}/v1`,
          kind: 'openai',
          model: `group/${groups[0]?.id || 'group-success'}`,
          needsKey: false,
          apiKey: '',
        },
      },
    },
  })
}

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

function fail(res, status = 503, message = 'temporary upstream failure') {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: { message } }))
}

const group = (id, members) => ({ id, name: id, routing: 'order', members })
const messages = [{ role: 'user', content: 'hello' }]

after(() => {
  if (previousHome === undefined) delete process.env.MANJU_STUDIO_HOME
  else process.env.MANJU_STUDIO_HOME = previousHome
  if (previousMagpieHome === undefined) delete process.env.MAGPIE_HOME
  else process.env.MAGPIE_HOME = previousMagpieHome
  fs.rmSync(home, { recursive: true, force: true })
})

test('magpie group/* is sent to the gateway as-is without expanding members', async () => {
  const server = await testServer(async (_n, _request, res) => ok(res, 'gateway routed group'))
  try {
    setMagpieGroups([
      group('group-success', [
        'alysis/gpt-6-luna',
        'workbuddy-ai/deepseek-v4.1-flash-sg#9f3a2c1d',
        'open_minds/gpt-6.1-sol#deadbeef',
      ]),
    ], server.baseUrl)
    const events = []
    const result = await chat({
      llm: { providerId: 'magpie' },
      messages,
      signal: new AbortController().signal,
      onEvent: (event) => events.push(event),
    })
    assert.equal(result.text, 'gateway routed group')
    assert.equal(server.requests.length, 1)
    assert.equal(server.requests[0].model, 'group/group-success')
    assert.ok(server.requests.every((request) => request.model === 'group/group-success'))
    assert.ok(!server.requests.some((request) => /#/.test(String(request.model))))
    assert.equal(events.filter((event) => event.routeRetry === true).length, 0)
  } finally {
    await server.close()
  }
})

test('magpie group/* fails over to the next enabled member after 503 and succeeds', async () => {
  const server = await testServer(async (n, request, res) => {
    if (n === 1) {
      assert.equal(request.model, 'group/group-retry')
      fail(res, 503, 'temporary upstream failure')
      return
    }
    // 第二发应当直接落到启用成员：跳过账本第一个成员（group 刚才最可能撞的就是它），
    // 先试下一个启用成员（2026-12-19 晚：不重复撞刚失败的第一个成员）
    assert.equal(request.model, 'vendor_b/model-b#bbb222')
    ok(res, 'member failover succeeded')
  })
  try {
    setMagpieGroups([
      group('group-retry', [
        'vendor_a/model-a#aaa111',
        'vendor_b/model-b#bbb222',
      ]),
    ], server.baseUrl)
    const events = []
    const result = await chat({
      llm: { providerId: 'magpie' },
      messages,
      signal: new AbortController().signal,
      onEvent: (event) => events.push(event),
    })
    assert.equal(result.text, 'member failover succeeded')
    assert.deepEqual(server.requests.map((request) => request.model), [
      'group/group-retry',
      'vendor_b/model-b#bbb222',
    ])
    assert.ok(events.some((event) => event.routeRetry === true), '换成员时应给出进度事件')
  } finally {
    await server.close()
  }
})

test('magpie group/* rejects immediately on a non-retryable 400 and sends one request', async () => {
  const server = await testServer(async (_n, _request, res) => fail(res, 400, 'bad'))
  try {
    setMagpieGroups([
      group('group-bad400', [
        'vendor_a/model-a#aaa111',
        'vendor_b/model-b#bbb222',
      ]),
    ], server.baseUrl)
    await assert.rejects(
      chat({ llm: { providerId: 'magpie' }, messages, signal: new AbortController().signal }),
      /400|bad/,
    )
    assert.equal(server.requests.length, 1)
    assert.equal(server.requests[0].model, 'group/group-bad400')
  } finally {
    await server.close()
  }
})

test('magpie group/* aborts during cycle backoff and does not send another attempt', async () => {
  const controller = new AbortController()
  const server = await testServer(async (_n, _request, res) => {
    fail(res, 503, 'upstream unavailable')
    setTimeout(() => controller.abort(), 50)
  })
  try {
    setMagpieGroups([
      group('group-cancel', ['vendor_a/model-a#aaa111', 'vendor_b/model-b#bbb222']),
    ], server.baseUrl)
    const startedAt = Date.now()
    await assert.rejects(
      chat({
        llm: { providerId: 'magpie' },
        messages,
        signal: controller.signal,
      }),
      (error) => /已取消/.test(String(error?.message || error)) || error?.name === 'AbortError',
    )
    assert.ok(Date.now() - startedAt < 1200, '暂停必须立刻生效')
    // 第一轮会依次试 group + 启用成员（跳过第一个成员，它放最后），然后进入轮间退避；暂停后不能再发请求
    assert.deepEqual(server.requests.map((request) => request.model), [
      'group/group-cancel',
      'vendor_b/model-b#bbb222',
      'vendor_a/model-a#aaa111',
    ])
    const countAfterAbort = server.requests.length
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(server.requests.length, countAfterAbort)
  } finally {
    await server.close()
  }
})

test('magpie group/* does not emit routeRetry events', async () => {
  const server = await testServer(async (_n, _request, res) => ok(res, 'no route events'))
  try {
    setMagpieGroups([
      group('group-events', ['vendor_a/model-a#aaa111', 'vendor_b/model-b#bbb222']),
    ], server.baseUrl)
    const events = []
    const result = await chat({
      llm: { providerId: 'magpie' },
      messages,
      signal: new AbortController().signal,
      onEvent: (event) => events.push(event),
    })
    assert.equal(result.text, 'no route events')
    assert.ok(events.every((event) => event.routeRetry !== true))
    assert.equal(events.filter((event) => event.routeRetry === true).length, 0)
    assert.equal(server.requests.length, 1)
    assert.equal(server.requests[0].model, 'group/group-events')
  } finally {
    await server.close()
  }
})
