import assert from 'node:assert/strict'
import { test } from 'node:test'

import { nativeWindowOf, windowOf, windowRangeOf } from '../core/context-window.js'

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

test('网关路由名按最后一段匹配，按模型记的容量优先', () => {
  assert.equal(nativeWindowOf({ model: 'sensenova-token-plan/gemini-2.5-flash' }), 1048576)
  assert.equal(windowOf({ model: 'openrouter/deepseek-v4.1-flash' }), 1048576)
  assert.equal(windowOf({ model: 'magpie/kimi-k2.7-code' }), 262144)
  // 网关路由名（渠道/模型）按最后一段命中：deepseek-flash 这类新版长上下文档
  assert.equal(windowOf({ model: 'sensenova-token-plan/deepseek-flash' }), 1048576)
  assert.equal(windowOf({ model: 'deepseek-ai/DeepSeek-V3' }), 65536)
  assert.equal(windowOf({ model: 'group/group-5', modelContext: 1048576 }), 1048576)
  assert.equal(windowOf({ model: 'group/group-5', modelContext: 1048576, contextWindow: 65536 }), 1048576,
    '滑杆按模型设的值优先于通道级 contextWindow')
})

test('滑杆档位至少给到 1M，并区分「猜的」与「已设过」', () => {
  const r = windowRangeOf({ model: 'group/group-5' })
  assert.ok(r.stops.includes(1048576), '名字对不上表也要能滑到 1M')
  assert.ok(r.stops.includes(128000), '兜底默认值本身在档位里，能滑回去')
  assert.equal(r.guessed, true)
  assert.equal(windowRangeOf({ model: 'group/group-5', modelContext: 1048576 }).guessed, false)
  assert.equal(windowRangeOf({ model: 'group/group-5', contextWindow: 200000 }).guessed, false)
  assert.ok(r.stops.every((n, i) => i === 0 || n > r.stops[i - 1]))
})
