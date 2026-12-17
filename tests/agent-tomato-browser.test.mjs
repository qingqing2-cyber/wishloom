import assert from 'node:assert/strict'
import { test } from 'node:test'

import { TOMATO_BROWSER_TOOLS } from '../core/agent/tools-tomato-browser.js'
import { toolByName as resolveToolByName, toolCatalog, toolsForMode } from '../core/agent/tools.js'
import { nativeTools } from '../core/agent/protocol.js'
import {
  attachTomatoWriterBrowser,
  callTomatoWriterBrowser,
} from '../core/tomato-writer-bridge.js'

const toolByName = new Map(TOMATO_BROWSER_TOOLS.map((tool) => [tool.name, tool]))

function attachRecorder(overrides = {}) {
  const calls = []
  const controller = Object.fromEntries(
    ['open', 'snapshot', 'navigate', 'action', 'screenshot'].map((method) => [
      method,
      async (args) => {
        calls.push({ method, args })
        if (overrides[method]) return overrides[method](args)
        return { method, args }
      },
    ]),
  )
  attachTomatoWriterBrowser(controller)
  return { calls, controller }
}

test('番茄浏览器桥接未绑定时返回明确失败', async () => {
  await assert.rejects(
    Promise.resolve().then(() => callTomatoWriterBrowser('snapshot')),
    /番茄|browser|浏览器|controller/i,
  )
})

test('注册完整的番茄浏览器工具集且名称唯一', () => {
  assert.deepEqual([...toolByName.keys()].sort(), [
    'tomato_browser_click',
    'tomato_browser_fill',
    'tomato_browser_navigate',
    'tomato_browser_open',
    'tomato_browser_press',
    'tomato_browser_read',
    'tomato_browser_screenshot',
    'tomato_browser_scroll',
    'tomato_browser_select',
  ])
  assert.equal(toolByName.size, TOMATO_BROWSER_TOOLS.length)
  assert.match(toolByName.get('tomato_browser_screenshot').desc, /保存为 PNG/)
  assert.match(toolByName.get('tomato_browser_screenshot').desc, /不会作为图像载荷返回/)
  assert.match(toolByName.get('tomato_browser_press').desc, /原生按键事件/)
})

test('番茄发布 flavor 只增加当前小说项目的只读工具', () => {
  const expected = [
    ...TOMATO_BROWSER_TOOLS.map((tool) => tool.name),
    'project_info',
    'list_chapters',
    'read_chapter',
    'list_characters',
    'read_character',
    'list_manuscript',
    'read_manuscript',
    'read_blueprint',
    'list_threads',
    'list_doc_entries',
    'read_doc_entry',
    'list_library',
    'read_library_doc',
    'search_library',
    'tool_read',
  ].sort()
  assert.deepEqual(toolsForMode('novel').filter((tool) => TOMATO_BROWSER_TOOLS.some((browser) => browser.name === tool.name)), [])
  assert.deepEqual(toolsForMode('novel', 'tomato-publish').map((tool) => tool.name).sort(), expected)
  assert.deepEqual(nativeTools('novel', 'tomato-publish').map((tool) => tool.function.name).sort(), expected)
  const catalog = toolCatalog({ mode: 'novel', flavor: 'tomato-publish' })
  assert.match(catalog, /tomato_browser_open/)
  assert.match(catalog, /read_manuscript/)
  assert.doesNotMatch(catalog, /write_manuscript|write_doc_entry/)
  assert.equal(resolveToolByName('tomato_browser_open', 'novel', 'tomato-publish')?.name, 'tomato_browser_open')
  assert.equal(resolveToolByName('read_manuscript', 'novel', 'tomato-publish')?.name, 'read_manuscript')
  assert.equal(resolveToolByName('write_manuscript', 'novel', 'tomato-publish'), null)
  assert.equal(resolveToolByName('write_doc_entry', 'novel', 'tomato-publish'), null)
  assert.equal(resolveToolByName('tomato_browser_open', 'novel'), null)
  assert.ok(toolsForMode('novel', 'tomato-publish')
    .filter((tool) => !tool.name.startsWith('tomato_browser_'))
    .every((tool) => tool.kind === 'read'))
  for (const name of ['read', 'write', 'list_projects', 'delegate', 'write_chapter', 'write_blueprint', 'memory_save']) {
    assert.equal(resolveToolByName(name, 'novel', 'tomato-publish'), null, name)
  }
})

test('浏览器工具把参数转发给对应控制器方法', async () => {
  const { calls } = attachRecorder()
  const examples = [
    ['tomato_browser_open', 'open', { url: 'https://fanqienovel.com/writer/zone/' }],
    ['tomato_browser_read', 'snapshot', { includeHtml: false }],
    ['tomato_browser_navigate', 'navigate', { url: 'https://fanqienovel.com/writer/books' }],
    ['tomato_browser_screenshot', 'screenshot', { fullPage: true }],
  ]

  for (const [toolName, method, args] of examples) {
    const result = await toolByName.get(toolName).run({}, args)
    assert.equal(result.ok, true, `${toolName} should succeed`)
    assert.equal(typeof result.summary, 'string')
    assert.ok(result.summary.length > 0)
    assert.deepEqual(calls.at(-1), { method, args })
  }
})

test('交互工具统一走 action 并传递具体动作名与参数', async () => {
  const { calls } = attachRecorder()
  const interactions = [
    ['tomato_browser_click', 'click', { selector: 'button.publish' }],
    ['tomato_browser_fill', 'fill', { selector: 'input.title', value: '新书' }],
    ['tomato_browser_press', 'press', { selector: 'input.title', key: 'Enter' }],
    ['tomato_browser_scroll', 'scroll', { direction: 'down', amount: 500 }],
    ['tomato_browser_select', 'select', { selector: 'select.category', value: '玄幻' }],
  ]

  for (const [toolName, type, args] of interactions) {
    const result = await toolByName.get(toolName).run({}, args)
    assert.equal(result.ok, true, `${toolName} should succeed`)
    assert.equal(typeof result.summary, 'string')
    assert.deepEqual(calls.at(-1), { method: 'action', args: { type, ...args } })
  }
})

test('工具异常时返回可读失败结果而不是泄漏未处理异常', async () => {
  attachRecorder({
    snapshot: () => { throw new Error('页面读取失败') },
  })

  const result = await toolByName.get('tomato_browser_read').run({}, {})
  assert.equal(result.ok, false)
  assert.equal(typeof result.summary, 'string')
  assert.match(result.summary, /页面读取失败/)
})

test('可能提交或修改站点内容的交互工具不能标为只读', () => {
  for (const toolName of [
    'tomato_browser_click',
    'tomato_browser_fill',
    'tomato_browser_press',
    'tomato_browser_select',
  ]) {
    assert.notEqual(toolByName.get(toolName)?.kind, 'read', `${toolName} must not be read-only`)
  }
})
