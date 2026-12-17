import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { test } from 'node:test'

const renderer = fs.readFileSync(new URL('../renderer/novel-mode.js', import.meta.url), 'utf8')
const html = fs.readFileSync(new URL('../renderer/novel-mode.html', import.meta.url), 'utf8')

function rendererFunction(name) {
  const start = renderer.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `找不到 renderer 函数 ${name}`)
  const end = renderer.indexOf('\n}', start)
  assert.ok(end > start, `找不到 renderer 函数 ${name} 的结尾`)
  const sourceStart = renderer.slice(Math.max(0, start - 6), start) === 'async ' ? start - 6 : start
  return renderer.slice(sourceStart, end + 2)
}

const copySource = rendererFunction('copyChapterText')

function makeCopyChapterText({ textarea, stateText = '', clipboard, execCommand = () => true } = {}) {
  const toasts = []
  const temporaryNodes = []
  const fallbackTextareas = []
  const document = {
    activeElement: textarea || null,
    body: {
      appendChild(node) {
        temporaryNodes.push(node)
      },
    },
    createElement(tag) {
      assert.equal(tag, 'textarea')
      const node = {
        value: '',
        style: {},
        removed: false,
        setAttribute() {},
        select() {},
        remove() { this.removed = true },
      }
      fallbackTextareas.push(node)
      return node
    },
    execCommand(command) {
      assert.equal(command, 'copy')
      return execCommand(fallbackTextareas.at(-1))
    },
  }
  const context = {
    $: (selector) => selector === '#ch-text' ? textarea : null,
    state: { text: stateText, dirty: true },
    toast: (...args) => toasts.push(args),
    document,
    navigator: clipboard === undefined ? {} : { clipboard },
  }
  const copy = vm.runInNewContext(`(${copySource})`, context)
  return { copy, context, toasts, temporaryNodes, fallbackTextareas }
}

test('标题栏包含独立的整章复制按钮，位于统计与保存之间', () => {
  const headerStart = html.indexOf('<header class="editor-head">')
  const headerEnd = html.indexOf('</header>', headerStart)
  assert.ok(headerStart >= 0 && headerEnd > headerStart)
  const header = html.slice(headerStart, headerEnd)
  assert.match(header, /<button[^>]*id="btn-ch-copy"[^>]*title="复制整章正文"[^>]*>复制<\/button>/)
  assert.ok(header.indexOf('id="ch-stat"') < header.indexOf('id="btn-ch-copy"'))
  assert.ok(header.indexOf('id="btn-ch-copy"') < header.indexOf('id="btn-ch-save"'))
})

test('复制完整 textarea 正文，保留换行与空格并忽略选区和旧 state', async () => {
  const fullText = '  第一段 Markdown **内容**  \n\n第二段正文。\n'
  const textarea = {
    value: fullText,
    selectionStart: 4,
    selectionEnd: 10,
    setSelectionRange() {},
  }
  const writes = []
  const { copy, context, toasts, fallbackTextareas } = makeCopyChapterText({
    textarea,
    stateText: '旧正文',
    clipboard: { writeText: async (text) => writes.push(text) },
  })

  assert.equal(await copy(), true)
  assert.deepEqual(writes, [fullText])
  assert.deepEqual(toasts, [['已复制整章正文', '']])
  assert.equal(fallbackTextareas.length, 0)
  assert.equal(context.state.text, '旧正文')
  assert.equal(context.state.dirty, true)
})

test('textarea 不存在时回退 state.text，空正文不访问剪贴板', async () => {
  const writes = []
  const fallback = makeCopyChapterText({
    textarea: null,
    stateText: 'state 中的整章正文',
    clipboard: { writeText: async (text) => writes.push(text) },
  })
  assert.equal(await fallback.copy(), true)
  assert.deepEqual(writes, ['state 中的整章正文'])

  let emptyClipboardCalls = 0
  const empty = makeCopyChapterText({
    textarea: { value: ' \n\t ' },
    stateText: '不应被使用',
    clipboard: { writeText: async () => { emptyClipboardCalls += 1 } },
  })
  assert.equal(await empty.copy(), false)
  assert.equal(emptyClipboardCalls, 0)
  assert.deepEqual(empty.toasts, [['本章还没有正文']])
})

test('Clipboard API 拒绝时降级复制并清理临时 textarea、恢复焦点和选区', async () => {
  const restored = []
  const textarea = {
    value: '当前未保存正文',
    selectionStart: 2,
    selectionEnd: 7,
    focus() { restored.push('focus') },
    setSelectionRange(start, end) { restored.push([start, end]) },
  }
  let clipboardText = ''
  const result = makeCopyChapterText({
    textarea,
    clipboard: { writeText: async () => { throw new Error('clipboard unavailable') } },
    execCommand: (temporary) => {
      clipboardText = temporary.value
      return true
    },
  })

  assert.equal(await result.copy(), true)
  assert.equal(clipboardText, '当前未保存正文')
  assert.equal(result.fallbackTextareas.length, 1)
  assert.equal(result.fallbackTextareas[0].removed, true)
  assert.deepEqual(restored, ['focus', [2, 7]])
  assert.deepEqual(result.toasts, [['已复制整章正文', '']])
})

test('剪贴板 API 缺失且降级复制失败时显示错误', async () => {
  const result = makeCopyChapterText({
    textarea: { value: '正文' },
    clipboard: null,
    execCommand: () => false,
  })

  assert.equal(await result.copy(), false)
  assert.equal(result.fallbackTextareas.length, 1)
  assert.equal(result.fallbackTextareas[0].removed, true)
  assert.deepEqual(result.toasts, [['复制失败', 'error']])
})
