import assert from 'node:assert/strict'
import { test } from 'node:test'

import { windowOf } from '../core/context-window.js'

test('GPT-6.1 Sol aliases use the verified 320k-token context window', () => {
  for (const model of [
    'gpt-6.1-sol',
    'open-minds/gpt-6.1-sol',
    'workbuddy/gpt-6.1-sol',
    'open-minds/gpt-6.1-sol[1m]',
  ]) {
    assert.equal(windowOf({ model }), 320000, model)
  }
})

test('an explicit provider context window takes precedence over model inference', () => {
  assert.equal(windowOf({ model: 'open-minds/gpt-6.1-sol', contextWindow: 262144 }), 262144)
})

test('unrecognized routing groups retain the conservative fallback window', () => {
  assert.equal(windowOf({ model: 'group/group-5' }), 128000)
})
