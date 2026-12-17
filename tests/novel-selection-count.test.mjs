import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { test } from 'node:test'

const renderer = fs.readFileSync(new URL('../renderer/novel-mode.js', import.meta.url), 'utf8')

function rendererFunction(name) {
  const start = renderer.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `找不到 renderer 函数 ${name}`)
  const end = renderer.indexOf('\n}', start)
  assert.ok(end > start, `找不到 renderer 函数 ${name} 的结尾`)
  return renderer.slice(start, end + 2)
}

const countChars = vm.runInNewContext(`(${rendererFunction('countChars')})`)
const makeSelectedStatPainter = ({ $, document }) => vm.runInNewContext(
  `(${rendererFunction('paintSelectedStat')})`,
  { $, countChars, document },
)

test('正文选区按现有去空白口径显示已选字数', () => {
  const selectedStat = { hidden: true, textContent: '' }
  const textarea = { value: '甲 乙\n丙', selectionStart: 0, selectionEnd: 5 }
  const context = {
    $: (selector) => selector === '#ch-selected-stat' ? selectedStat : textarea,
    countChars,
    document: { activeElement: textarea },
  }
  const paintSelectedStat = makeSelectedStatPainter(context)
  const paint = () => paintSelectedStat()

  paint()
  assert.equal(selectedStat.hidden, false)
  assert.equal(selectedStat.textContent, '已选中 3 字')

  textarea.value = '天青色等烟雨'
  textarea.selectionStart = 0
  textarea.selectionEnd = 3
  paint()
  assert.equal(selectedStat.textContent, '已选中 3 字')
})

test('选区收起或编辑器失焦时清空选中字数', () => {
  const selectedStat = { hidden: false, textContent: '已选中 2 字' }
  const textarea = { value: '甲乙', selectionStart: 1, selectionEnd: 1 }
  const context = {
    $: (selector) => selector === '#ch-selected-stat' ? selectedStat : textarea,
    countChars,
    document: { activeElement: textarea },
  }
  const paintSelectedStat = makeSelectedStatPainter(context)
  const paint = () => paintSelectedStat()

  paint()
  assert.equal(selectedStat.hidden, true)
  assert.equal(selectedStat.textContent, '')

  textarea.selectionStart = 0
  textarea.selectionEnd = 2
  context.document.activeElement = {}
  paint()
  assert.equal(selectedStat.hidden, true)
  assert.equal(selectedStat.textContent, '')
})

test('章标题栏继续保留整章统计，选区监听覆盖鼠标与键盘', () => {
  const stat = { textContent: '' }
  vm.runInNewContext(`(${rendererFunction('paintStat')})()`, {
    $: () => stat,
    countChars: (text) => String(text || '').replace(/\s/g, '').length,
    countParagraphs: (text) => String(text || '').split(/\n+/).filter(Boolean).length,
    paintSelectedStat() {},
    state: { text: '甲乙\n丙' },
  })
  assert.equal(stat.textContent, '3 字 · 2 段')
  assert.match(renderer, /ta\.addEventListener\('select', paintSelectedStat\)/)
  assert.match(renderer, /ta\.addEventListener\('keyup', paintSelectedStat\)/)
  assert.match(renderer, /ta\.addEventListener\('pointerup', paintSelectedStat\)/)
})
