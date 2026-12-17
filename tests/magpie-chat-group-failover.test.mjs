import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const previousHome = process.env.MANJU_STUDIO_HOME
const previousMagpieHome = process.env.MAGPIE_HOME
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-magpie-chat-failover-'))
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

test('Magpie route group switches members after an account/provider failure', async () => {
  const server = await testServer(async (n, request, res) => {
    if (n === 1) {
      assert.equal(request.model, 'alysis/gpt-6-luna')
      fail(res, 429, 'account quota exhausted')
      return
    }
    assert.equal(request.model, 'open_minds/gpt-6.1-sol')
    ok(res, 'fallback member succeeded')
  })
  try {
    setMagpieGroups([
      group('group-success', ['alysis/gpt-6-luna', 'open_minds/gpt-6.1-sol']),
    ], server.baseUrl)
    const routeEvents = []
    const result = await chat({
      llm: { providerId: 'magpie' },
      messages,
      signal: new AbortController().signal,
      onEvent: (event) => routeEvents.push(event),
    })
    assert.equal(result.text, 'fallback member succeeded')
    assert.equal(result.model, 'open_minds/gpt-6.1-sol')
    assert.deepEqual(server.requests.map((request) => request.model), [
      'alysis/gpt-6-luna',
      'open_minds/gpt-6.1-sol',
    ])
    assert.ok(routeEvents.some((event) => event.routeRetry && /alysis\/gpt-6-luna/.test(event.text)))
    const nextRequest = await chat({ llm: { providerId: 'magpie' }, messages })
    assert.equal(nextRequest.text, 'fallback member succeeded')
    assert.equal(server.requests[2].model, 'open_minds/gpt-6.1-sol')
  } finally {
    await server.close()
  }
})

test('Magpie route group starts another cycle and succeeds on a later round', async () => {
  const server = await testServer(async (n, request, res) => {
    if (n < 4) {
      fail(res, 503, `upstream ${request.model} unavailable`)
      return
    }
    ok(res, 'second cycle succeeded')
  })
  try {
    setMagpieGroups([
      group('group-repeat', ['vendor_a/model-a', 'vendor_b/model-b']),
    ], server.baseUrl)
    const routeEvents = []
    const result = await chat({
      llm: { providerId: 'magpie' },
      messages,
      signal: new AbortController().signal,
      onEvent: (event) => routeEvents.push(event),
    })
    assert.equal(result.text, 'second cycle succeeded')
    assert.deepEqual(server.requests.map((request) => request.model), [
      'vendor_a/model-a',
      'vendor_b/model-b',
      'vendor_b/model-b',
      'vendor_a/model-a',
    ])
    assert.ok(routeEvents.some((event) => event.routeRetry && /第 2 轮/.test(event.text)))
  } finally {
    await server.close()
  }
})

test('Magpie route group retry loop stops immediately when the Agent is paused', async () => {
  const server = await testServer(async (_n, _request, res) => fail(res, 503, 'upstream unavailable'))
  try {
    setMagpieGroups([
      group('group-cancel', ['vendor_a/model-a', 'vendor_b/model-b']),
    ], server.baseUrl)
    const controller = new AbortController()
    const routeEvents = []
    const pending = chat({
      llm: { providerId: 'magpie' },
      messages,
      signal: controller.signal,
      onEvent: (event) => {
        routeEvents.push(event)
        if (event.routeRetry && /本轮 2 个成员都失败/.test(event.text)) controller.abort()
      },
    })
    await assert.rejects(pending, /已取消/)
    assert.equal(server.requests.length, 2)
    assert.ok(routeEvents.some((event) => event.routeRetry && /本轮 2 个成员都失败/.test(event.text)))
  } finally {
    await server.close()
  }
})
