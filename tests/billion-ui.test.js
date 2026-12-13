import assert from 'node:assert/strict'
import { test } from 'node:test'

import * as billionUi from '../renderer/billion-ui.js'

const tokenUsage = {
  total: 1450869324,
  prompt: 1427044394,
  completion: 23824930,
  cached: 640286240,
  calls: 25044,
  estimated: 2,
}

const status = {
  conversationId: 'manju-magpie',
  overview: {
    sessions: 40,
    requests: 1073,
    foldsTotal: 15,
    grossSavedTotal: 532209,
    netSavedTotal: 391904,
  },
  session: {
    contextTokens: 6369,
    contextLimit: 128000,
    requests: 529,
    folds: 0,
    blocks: [],
  },
}

test('opening and refreshing the compression page reads both current ledgers', async () => {
  const calls = []
  const api = {
    capCall: async (id, method) => {
      calls.push(['capCall', id, method])
      return { ok: true, data: tokenUsage }
    },
    billionStats: async () => {
      calls.push(['billionStats'])
      return { ok: true, data: status }
    },
  }

  assert.equal(typeof billionUi.renderBillionStats, 'function', 'the visible stats panel must render fresh data from both ledgers')
  if (typeof billionUi.renderBillionStats !== 'function') return

  const target = { innerHTML: '' }
  const result = await billionUi.renderBillionStats(api, target)
  assert.deepEqual(result.tokenUsage, tokenUsage)
  assert.deepEqual(result.status, status)
  assert.match(target.innerHTML, /data-stat="usage-total">1,450,869,324</)
  assert.match(target.innerHTML, /data-stat="global-folds">15</)
  assert.match(target.innerHTML, /data-stat="session-folds">0</)
  assert.ok(calls.some((call) => call[0] === 'capCall' && call[1] === 'token-meter' && call[2] === 'snapshot'))
  assert.ok(calls.some((call) => call[0] === 'billionStats'))
})

test('the visible summary separates model usage, global folds, and this session', () => {
  assert.equal(typeof billionUi.formatBillionStats, 'function', 'billion-ui.js must render the layered statistics')
  if (typeof billionUi.formatBillionStats !== 'function') return

  const html = billionUi.formatBillionStats({ tokenUsage, status, refreshedAt: 1797131380609 })
  assert.match(html, /累计模型用量/)
  assert.match(html, /1,450,869,324/)
  assert.match(html, /1,427,044,394/)
  assert.match(html, /23,824,930/)
  assert.match(html, /25,044/)
  assert.match(html, /Bili 全局历史/)
  assert.match(html, /40/)
  assert.match(html, /1,073/)
  assert.match(html, /data-stat="global-folds">15</)
  assert.match(html, /当前会话/)
  assert.match(html, /manju-magpie/)
  assert.match(html, /6,369 \/ 128,000/)
  assert.match(html, /data-stat="session-folds">0</)
})

test('missing ledgers render unavailable labels rather than misleading zeros', () => {
  assert.equal(typeof billionUi.formatBillionStats, 'function', 'billion-ui.js must render unavailable statistics')
  if (typeof billionUi.formatBillionStats !== 'function') return

  const html = billionUi.formatBillionStats({ tokenUsage: null, status: null, refreshedAt: 1797131380609 })
  assert.match(html, /data-stat="usage-total">暂不可用</)
  assert.match(html, /data-stat="global-folds">暂不可用</)
  assert.match(html, /data-stat="session-folds">暂不可用</)
  assert.match(html, /Bili 全局历史/)
  assert.match(html, /当前会话/)
})
