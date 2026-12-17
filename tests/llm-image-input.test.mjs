import assert from 'node:assert/strict'
import { test } from 'node:test'

import { imageSerializersForTest } from '../core/llm.js'

const url = 'data:image/png;base64,aGVsbG8='
const message = { role: 'user', content: '看图', images: [url] }

test('OpenAI 兼容协议将图片序列化为 image_url parts', () => {
  assert.deepEqual(imageSerializersForTest.openai([message]), [{
    role: 'user',
    content: [
      { type: 'text', text: '看图' },
      { type: 'image_url', image_url: { url } },
    ],
  }])
})

test('Anthropic Messages 将 data URL 拆成 base64 image block', () => {
  assert.deepEqual(imageSerializersForTest.anthropic([message]), [{
    role: 'user',
    content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
      { type: 'text', text: '看图' },
    ],
  }])
})

test('Responses API 和 Ollama 都保留图片内容，各自使用原生格式', () => {
  assert.deepEqual(imageSerializersForTest.responses([message]), [{
    role: 'user',
    content: [
      { type: 'input_text', text: '看图' },
      { type: 'input_image', image_url: url },
    ],
  }])
  assert.deepEqual(imageSerializersForTest.ollama([message]), [{
    role: 'user', content: '看图', images: ['aGVsbG8='],
  }])
})
