import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
const source = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
const plain = (v) => JSON.parse(JSON.stringify(v))

function namedFunction(file, name) {
  const text = source(file)
  const start = text.indexOf(`async function ${name}(`)
  assert.ok(start >= 0)
  const end = text.indexOf('\n}', start)
  return text.slice(start, end + 2)
}

test('preload 与 main 两个删除 IPC 完整传递核名参数', async () => {
  let api
  const calls = []
  vm.runInNewContext(source('preload.cjs'), {
    require: () => ({
      contextBridge: { exposeInMainWorld: (_key, value) => { api = value } },
      ipcRenderer: { on() {}, invoke: (...args) => { calls.push(args); return Promise.resolve({ ok: true }) } },
    }),
  })
  await api.deleteChapters('book', ['C02'], { expectedNames: { C02: '未尽' } })
  await api.manuscriptRemoveChapter('book', 'C02', { expectedName: '未尽' })
  assert.deepEqual(plain(calls), [
    ['flow:deleteChapters', 'book', ['C02'], { expectedNames: { C02: '未尽' } }],
    ['manuscript:removeChapter', 'book', 'C02', { expectedName: '未尽' }],
  ])
  // 执行实际注册的 handler，避免仅证明 preload 传参而主进程把第三参丢掉。
  const mainCalls = []
  const handlers = {}
  const text = source('main.js')
  for (const channel of ['manuscript:removeChapter', 'flow:deleteChapters']) {
    const line = text.split('\n').find((s) => s.startsWith(`handle('${channel}'`))
    assert.ok(line)
    vm.runInNewContext(line, {
      handle: (name, fn) => { handlers[name] = fn },
      manuscript: { removeChapter: (...args) => mainCalls.push(args) },
      flow: { deleteChapters: (...args) => mainCalls.push(args) },
    })
  }
  await handlers['manuscript:removeChapter']('book', 'C02', { expectedName: '未尽' })
  await handlers['flow:deleteChapters']('book', ['C02'], { expectedNames: { C02: '未尽' } })
  assert.deepEqual(plain(mainCalls), [
    ['book', 'C02', { expectedName: '未尽' }],
    ['book', ['C02'], { expectedNames: { C02: '未尽' } }],
  ])
})

test('短剧批删显示完整章名，确认后仍传确认时的项目和章名', async () => {
  let confirmation, call
  const state = { project: { id: 'book', chapters: [{ id: 'C02', name: '接防' }] }, sel: new Set(['C02']) }
  const run = vm.runInNewContext(`(${namedFunction('renderer/app.js', 'deleteChaptersSelected')})`, {
    state, toast() {}, refreshProject() {},
    askConfirm: async (opts) => {
      confirmation = opts
      state.project = { id: 'other-book', chapters: [{ id: 'C02', name: '未尽' }] }
      return true
    },
    withProgress: (_key, _label, _desc, fn) => fn(),
    api: { deleteChapters: (...args) => { call = args; return { ok: false, error: '模拟后端校验停止' } } },
  })
  await run()
  assert.match(confirmation.desc, /C02｜接防/)
  assert.deepEqual(plain(call), ['book', ['C02'], { expectedNames: { C02: '接防' } }])
})

test('小说批删显示完整章名并传入确认时的章名', async () => {
  let confirmation, call
  const state = { projectId: 'book', chapters: [{ id: 'C01', name: '首章' }, { id: 'C02', name: '接防' }], chapterId: 'C01' }
  const run = vm.runInNewContext(`(${namedFunction('renderer/novel-mode.js', 'deleteChaptersPicked')})`, {
    state, bulkSel: { chMode: true, chIds: new Set(['C02']) }, toast() {}, renderChapters() {},
    askConfirm: async (opts) => { confirmation = opts; state.chapters[1].name = '未尽'; return true },
    unwrap: (r) => r,
    api: {
      manuscriptRemoveChapter: (...args) => { call = args; return {} },
      manuscriptList: () => ({ chapters: state.chapters }),
    },
  })
  await run()
  assert.match(confirmation.body, /C02｜接防/)
  assert.deepEqual(plain(call), ['book', 'C02', { expectedName: '接防' }])
})

test('小说单删确认后切换章节也只提交原 ID 和章名', async () => {
  const text = source('renderer/novel-mode.js')
  const start = text.indexOf("$('#btn-ch-del').onclick =")
  const end = text.indexOf("  $('#ch-vol').onchange", start)
  let call, confirmation
  const button = {}
  const state = { projectId: 'book', chapterId: 'C02', chapters: [{ id: 'C02', name: '接防' }] }
  vm.runInNewContext(text.slice(start, end), {
    $: () => button, state, toast() {},
    askConfirm: async (opts) => { confirmation = opts; state.chapterId = 'C03'; return true },
    api: { manuscriptRemoveChapter: (...args) => { call = args; return {} } },
    unwrap: () => { throw new Error('模拟后端停止后续刷新') },
  })
  await button.onclick()
  assert.match(confirmation.title, /接防.*C02/)
  assert.deepEqual(plain(call), ['book', 'C02', { expectedName: '接防' }])
})
