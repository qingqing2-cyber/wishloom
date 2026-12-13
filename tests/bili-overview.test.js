import assert from 'node:assert/strict'
import http from 'node:http'
import { test } from 'node:test'

import * as bili from '../core/bili.js'

function listen(handler) {
  const server = http.createServer(handler)
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

function close(server) {
  return new Promise((resolve) => server.close(resolve))
}

test('bili.overview reads the global overview payload from the live endpoint', async (t) => {
  const expected = {
    sessions: 40,
    requests: 1073,
    foldsTotal: 15,
    inputTokens: 11761962,
    cachedTokens: 7934144,
    outputTokens: 899091,
  }
  let requestSeen = ''
  const server = await listen((req, res) => {
    requestSeen = `${req.method} ${req.url}`
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, overview: expected, origin: '127.0.0.1:18789' }))
  })
  t.after(() => close(server))

  assert.equal(typeof bili.overview, 'function', 'core/bili.js must expose the proxy overview reader')
  if (typeof bili.overview !== 'function') return

  const result = await bili.overview(`http://127.0.0.1:${server.address().port}`)
  assert.equal(requestSeen, 'GET /__bili/overview')
  assert.deepEqual(result, expected)
})

test('bili.overview reports an unavailable snapshot instead of fabricating zero counts', async (t) => {
  const server = await listen((_req, res) => {
    res.writeHead(503, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'storage unavailable' }))
  })
  t.after(() => close(server))

  assert.equal(typeof bili.overview, 'function', 'core/bili.js must expose the proxy overview reader')
  if (typeof bili.overview !== 'function') return

  const result = await bili.overview(`http://127.0.0.1:${server.address().port}`)
  assert.equal(result, null)
})
