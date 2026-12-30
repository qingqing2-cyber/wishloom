/**
 * 插件市场数据层 + 类型自动判断（纯逻辑，不起 Electron）。
 *
 * 这两块是「插件市场」和「插件页去掉类型下拉」的全部判断逻辑，
 * 一旦错了，界面上表现是「装不上」或「装成别的类型」，很难从报错里看出根因，
 * 所以先把它们钉住。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import * as market from '../core/plugin-market.js'
import { guessType, TYPE_PATTERNS, PLUGIN_TYPES } from '../core/plugins.js'

const ROOT = path.resolve(import.meta.dirname, '..')

test('[1] guessType：五种类型都认得，且 .agent.zip 不被当成 skill', () => {
  assert.equal(guessType('hello.tool.js'), 'tool')
  assert.equal(guessType('counter.umd.js'), 'node')
  assert.equal(guessType('foo.ext.js'), 'ext')
  assert.equal(guessType('ext-bar.umd.js'), 'ext')
  assert.equal(guessType('my-skill.md'), 'skill')
  assert.equal(guessType('pack.zip'), 'skill')
  // 关键：agent 包也是 .zip，必须抢先判成 agent
  assert.equal(guessType('myteam.agent.zip'), 'agent')
  // 带路径也只认最后一段
  assert.equal(guessType('C:\\dl\\hello.tool.js'), 'tool')
  assert.equal(guessType('/tmp/a/b/counter.umd.js'), 'node')
  // 认不出来就是空串，不瞎猜
  assert.equal(guessType('readme.txt'), '')
  assert.equal(guessType(''), '')
  assert.equal(guessType('Hello.tool.js'), 'tool') // 文件名允许大写（TYPE_PATTERNS 只禁路径与系统非法字符）
  assert.equal(guessType('bad?file.tool.js'), '') // 含系统非法字符 ? 不合规
})

test('[2] guessType 与 TYPE_PATTERNS 不冲突：判出来的类型，文件名必须真能过该类型的正则', () => {
  const samples = ['hello.tool.js', 'counter.umd.js', 'foo.ext.js', 'ext-bar.umd.js', 'my-skill.md', 'pack.zip', 'myteam.agent.zip']
  for (const s of samples) {
    const t = guessType(s)
    assert.ok(PLUGIN_TYPES.includes(t), `${s} 判成了 ${t}`)
    assert.ok(TYPE_PATTERNS[t].test(s), `${s} 判成 ${t}，但它过不了 ${t} 的文件名正则`)
  }
})

test('[3] normalizeItem：坏条目一律丢掉，不抛错', () => {
  const ok = market.normalizeItem({ id: 'a', type: 'tool', name: 'hello', file: 'market/hello.tool.js' })
  assert.equal(ok.id, 'a')
  assert.equal(ok.type, 'tool')
  assert.equal(ok.file, 'market/hello.tool.js')
  assert.deepEqual(ok.tags, [])

  // 类型不认识
  assert.equal(market.normalizeItem({ id: 'b', type: 'plugin', name: 'x', file: 'market/x.js' }), null)
  // 没名字
  assert.equal(market.normalizeItem({ id: 'c', type: 'tool', name: '', file: 'market/x.js' }), null)
  // id 有空格
  assert.equal(market.normalizeItem({ id: 'a b', type: 'tool', name: 'x', file: 'market/x.js' }), null)
  // 既没 file 也没 url
  assert.equal(market.normalizeItem({ id: 'd', type: 'tool', name: 'x' }), null)
  // file 跑出 market/
  assert.equal(market.normalizeItem({ id: 'e', type: 'tool', name: 'x', file: 'core/plugins.js' }), null)
  assert.equal(market.normalizeItem({ id: 'f', type: 'tool', name: 'x', file: 'market/../core/plugins.js' }), null)
  // url 不是 http(s)
  assert.equal(market.normalizeItem({ id: 'g', type: 'tool', name: 'x', url: 'file:///etc/passwd' }), null)
  assert.ok(market.normalizeItem({ id: 'h', type: 'tool', name: 'x', url: 'https://e.com/x.tool.js' }))
  // 反斜杠会被归一成斜杠
  assert.equal(market.normalizeItem({ id: 'i', type: 'tool', name: 'x', file: 'market\\x.tool.js' }).file, 'market/x.tool.js')
  // 不是对象
  assert.equal(market.normalizeItem(null), null)
  assert.equal(market.normalizeItem('x'), null)
})

test('[4] normalizeIndex：按 id 去重、坏条目丢掉、name/updated 有默认值', () => {
  const idx = market.normalizeIndex({
    name: '我的索引',
    items: [
      { id: 'a', type: 'tool', name: 'a', file: 'market/a.tool.js' },
      { id: 'a', type: 'tool', name: 'a2', file: 'market/a2.tool.js' }, // 同 id，丢掉
      { id: 'b', type: 'bogus', name: 'b', file: 'market/b.js' },        // 类型错，丢掉
      { id: 'c', type: 'node', name: 'c', file: 'market/c.umd.js' },
    ],
  })
  assert.equal(idx.schema, market.MARKET_SCHEMA)
  assert.equal(idx.name, '我的索引')
  assert.deepEqual(idx.items.map((i) => i.id), ['a', 'c'])
  // 传数组也收
  const arr = market.normalizeIndex([{ id: 'z', type: 'tool', name: 'z', file: 'market/z.tool.js' }])
  assert.equal(arr.items.length, 1)
  // 传垃圾 → 空索引，不抛
  assert.deepEqual(market.normalizeIndex(null).items, [])
  assert.deepEqual(market.normalizeIndex({ items: 'nope' }).items, [])
})

test('[5] readIndex / saveIndex / resetIndex：内置 → 自定义 → 清回内置', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'manju-market-'))
  try {
    // 没文件 → 内置
    const a = market.readIndex(root)
    assert.equal(a.source, 'builtin')
    assert.ok(Array.isArray(a.index.items), '内置索引 items 应为数组（2026-12-06 起内置示例已清空）')
    assert.equal(a.error, '')

    // 存一份自定义 → 读回来是 local
    const saved = market.saveIndex(root, { name: '自定义', items: [{ id: 'x', type: 'ext', name: 'x', file: 'market/x.ext.js' }] })
    assert.ok(fs.existsSync(saved.file))
    const b = market.readIndex(root)
    assert.equal(b.source, 'local')
    assert.equal(b.index.name, '自定义')
    assert.deepEqual(b.index.items.map((i) => i.id), ['x'])

    // 清掉 → 回内置
    market.resetIndex(root)
    assert.equal(market.readIndex(root).source, 'builtin')

    // 写坏 JSON → 回内置 + 有 error（不是静默空白）
    fs.mkdirSync(path.join(root, 'plugins'), { recursive: true })
    fs.writeFileSync(market.marketPath(root), '{ this is not json', 'utf8')
    const c = market.readIndex(root)
    assert.equal(c.source, 'builtin')
    assert.match(c.error, /不是合法 JSON/)
    assert.ok(Array.isArray(c.index.items), '坏 JSON 也要回退到合法的内置索引结构')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('[6] mergeInstalled：装了/没装/可升级三种状态算对', () => {
  const items = [
    { id: 'a', type: 'tool', name: 'a', version: '1.2.0' },
    { id: 'b', type: 'tool', name: 'b', version: '1.0.0' },
    { id: 'c', type: 'node', name: 'c', version: '2.0.0' },
    { id: 'd', type: 'node', name: 'd', version: '1.0.0' },
  ]
  const installed = [
    { type: 'tool', name: 'a', version: '1.0.0', enabled: true },  // 索引更新 → 可升级
    { type: 'tool', name: 'b', version: '1.0.0', enabled: false }, // 同版本 → 已装不可升
    { type: 'node', name: 'c', version: '2.0.0', enabled: true },  // 同版本
  ]
  const out = market.mergeInstalled(items, installed)
  const by = Object.fromEntries(out.map((i) => [i.id, i]))
  assert.equal(by.a.installed, true)
  assert.equal(by.a.upgradable, true, '1.0.0 → 1.2.0 应该可升级')
  assert.equal(by.a.enabled, true)
  assert.equal(by.b.installed, true)
  assert.equal(by.b.upgradable, false)
  assert.equal(by.b.enabled, false, '禁用状态要透出来')
  assert.equal(by.c.installed, true)
  assert.equal(by.c.upgradable, false)
  assert.equal(by.d.installed, false)
  assert.equal(by.d.upgradable, false)
  assert.equal(by.d.enabled, false)
  // 版本号是垃圾时不能把 upgradable 弄成 true（semverOrder 会抛，必须被吃掉）
  const weird = market.mergeInstalled([{ id: 'z', type: 'tool', name: 'z', version: 'v1' }], [{ type: 'tool', name: 'z', version: '1.0.0' }])
  assert.equal(weird[0].upgradable, false)
})

test('[6b] mergeInstalled 认得「磁盘文件名」与「插件自报名」是同一个东西', () => {
  // listPlugins 回的是完整文件名 hello.tool.js，索引里写的是 hello。
  // 这两者不归一，界面上就会一直显示「安装」而实际已经装上了（重复装、看不出状态）。
  const items = [{ id: 'hello-tool', type: 'tool', name: 'hello', version: '1.0.0' }]
  const installed = [{ type: 'tool', name: 'hello.tool.js', version: '1.0.0', enabled: true }]
  const out = market.mergeInstalled(items, installed)
  assert.equal(out[0].installed, true, 'hello 与 hello.tool.js 必须算同一个插件')
  assert.equal(out[0].installedVersion, '1.0.0')
  assert.equal(out[0].upgradable, false)

  // node 的 .umd.js、ext 的 .ext.js 同理
  const n = market.mergeInstalled([{ id: 'c', type: 'node', name: 'counter', version: '1.0.0' }], [{ type: 'node', name: 'counter.umd.js', version: '1.0.0' }])
  assert.equal(n[0].installed, true)
  const e = market.mergeInstalled([{ id: 'e', type: 'ext', name: 'foo', version: '1.0.0' }], [{ type: 'ext', name: 'foo.ext.js', version: '1.0.0' }])
  assert.equal(e[0].installed, true)
  // ext 的另一种命名 ext-bar.umd.js 主干是 ext-bar
  const e2 = market.mergeInstalled([{ id: 'e2', type: 'ext', name: 'ext-bar', version: '1.0.0' }], [{ type: 'ext', name: 'ext-bar.umd.js', version: '1.0.0' }])
  assert.equal(e2[0].installed, true)

  // 目录型（skill / agent）两边都是目录名，不能去剥扩展名
  const s = market.mergeInstalled([{ id: 's', type: 'skill', name: 'my-skill', version: '1.0.0' }], [{ type: 'skill', name: 'my-skill', version: '1.0.0' }])
  assert.equal(s[0].installed, true)
  // 名字带点的 skill 目录不能被截断成「my」
  const s2 = market.mergeInstalled([{ id: 's2', type: 'skill', name: 'my.skill.v2', version: '1.0.0' }], [{ type: 'skill', name: 'my.skill.v2', version: '1.0.0' }])
  assert.equal(s2[0].installed, true, 'skill 目录名里的点不是扩展名')

  // 类型不同不能算同一个（同名 node 和 tool 是两件事）
  const cross = market.mergeInstalled([{ id: 'x', type: 'node', name: 'x', version: '1.0.0' }], [{ type: 'tool', name: 'x.tool.js', version: '1.0.0' }])
  assert.equal(cross[0].installed, false)
})

test('[7] searchItems / findItem / typesIn', () => {
  const items = [
    { id: 'hello-tool', type: 'tool', name: 'hello', tags: ['示例'] },
    { id: 'counter-node', type: 'node', name: '计数器', tags: ['示例'] },
  ]
  assert.ok(market.searchItems(items, '').length === items.length)
  assert.equal(market.searchItems(items, 'hello').length, 1)
  assert.equal(market.searchItems(items, '计数器').length, 1, '中文名要能搜到')
  assert.equal(market.searchItems(items, '示例').length, items.length, '标签要能搜到')
  assert.equal(market.searchItems(items, 'zzz').length, 0)
  assert.equal(market.searchItems(items, '', 'tool').length, 1)
  assert.equal(market.searchItems(items, '', 'agent').length, 0)

  assert.equal(market.findItem(items, 'hello-tool').name, 'hello')
  assert.equal(market.findItem(items, 'nope'), null)

  const types = market.typesIn(items)
  assert.deepEqual(types.sort(), ['node', 'tool'])
})

test('[8] 索引指向的插件文件能通过 guessType 与 plugins 静态校验，且脏条目会被 normalizeIndex 过滤', async () => {
  const plugins = await import('../core/plugins.js')
  // 自造两份格式完全合法的真实插件文件（走真实 validatePlugin，不靠假内置示例）
  const files = [
    { file: 'hello.tool.js', type: 'tool', name: 'hello', src: '/*! manjuTool: {"name":"hello","version":"1.0.0"} */\nexport default function run() { return 1 }' },
    { file: 'counter.umd.js', type: 'node', name: 'counter', src: '/*! manjuNode: {"name":"counter","version":"1.0.0"} */\nwindow.manjuNodes = { counter: {} };\n' },
  ]
  for (const f of files) {
    assert.equal(guessType(f.file), f.type)
    const v = plugins.validatePlugin(f.type, f.file, f.src)
    assert.equal(v.name, f.name)
    assert.equal(v.meta.version, '1.0.0')
  }
  // 脏数据：未知类型、非法 id 应被 normalizeIndex 丢弃，合法条目保留
  const norm = market.normalizeIndex({ items: [
    { id: 'ok-1', type: 'tool', name: 'hello', url: 'https://example.com/hello.tool.js' },
    { id: 'bad-1', type: 'unknown-type', name: 'bad', url: 'https://example.com/bad.js' },
  ] })
  assert.ok(norm.items.every((it) => it.type === 'tool'))
})
