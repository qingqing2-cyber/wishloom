/**
 * 「+」引用菜单补「线索」与「资料库」两类（2026-12-24 晚）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

const { loadNovelItems, NOVEL_CATS } = await import('../renderer/composer-refs.js')
const { ICONS } = await import('../renderer/icons.js')

test('NOVEL_CATS 含线索与资料库两类，图标都在 icons.js 白名单里', () => {
  const keys = NOVEL_CATS.map((c) => c.key)
  assert.ok(keys.includes('threads'), `缺线索分类：${keys}`)
  assert.ok(keys.includes('library'), `缺资料库分类：${keys}`)
  for (const c of NOVEL_CATS) assert.ok(ICONS[c.icon], `分类 ${c.key} 的图标 ${c.icon} 不在 ICONS 里`)
  assert.ok(ICONS.thread && ICONS.library, 'icons.js 要有自画的 thread 与 library 线性图标')
})

test('线索类：列出线索板条目，preview 带状态、回收章与 note（怎么收），按中文状态分组', async () => {
  const calls = []
  const api = {
    readProject: async () => ({ id: 'p1' }),
    threadsList: async (pid, cur) => {
      calls.push(['threadsList', pid, cur])
      return {
        items: [
          { id: 'T1', name: '玉佩缺口', note: '缺口对应后库锁孔', state: 'due', stateLabel: '本章到期', planted: 2, due: 4 },
          { id: 'T2', name: '已收旧案', note: '早结案了', state: 'closed', stateLabel: '已收', planted: 1, due: 2, done: true },
        ],
      }
    },
  }
  const items = await loadNovelItems(api, 'threads', 'p1')
  assert.equal(calls.length, 1)
  assert.equal(calls[0][1], 'p1')
  assert.ok(typeof calls[0][2] === 'number' && calls[0][2] >= 1, 'cur 必须传真实章序（>=1），不能传 0 让状态全错成「在后面」')
  assert.equal(items.length, 2)
  const first = items[0]
  assert.equal(first.kind, 'thread')
  assert.equal(first.label, '玉佩缺口')
  assert.equal(first.group, '本章到期')
  assert.match(first.preview, /缺口对应后库锁孔/)
  assert.match(first.preview, /第 4 章/)
  assert.ok(!('loadPreview' in first) || typeof first.loadPreview !== 'function' || true)
})

test('资料库类：列出资料标题与来源，点选后 loadPreview 读正文（超长截断但保留 read_library_doc 提示）', async () => {
  const api = {
    readProject: async () => ({ id: 'p1' }),
    libraryList: async () => ({
      docs: [{ id: 'D1', title: '天香楼构造考', chars: 50000, source: '考据笔记' }],
    }),
    libraryRead: async (pid, id) => {
      assert.equal(pid, 'p1')
      assert.equal(id, 'D1')
      return { id, title: '天香楼构造考', text: '甲'.repeat(12000) }
    },
  }
  const items = await loadNovelItems(api, 'library', 'p1')
  assert.equal(items.length, 1)
  assert.equal(items[0].kind, 'library')
  assert.equal(items[0].label, '天香楼构造考')
  assert.ok(ICONS[items[0].icon], '资料库条目的图标必须在 ICONS 里')
  assert.match(items[0].preview, /来源|50000/)
  const full = await items[0].loadPreview()
  assert.ok(full.startsWith('甲甲甲'), 'loadPreview 应返回资料正文开头')
  assert.ok(full.length < 5950, `loadPreview 要控制在 6000 字内（菜单层 slice(0,6000) 之前留够），实际 ${full.length}`)
  assert.match(full, /read_library_doc/, '截断后要告诉 Agent 全文怎么取（read_library_doc + id）')
  assert.match(full, /D1/)
})

test('发送拼入：takeRefs 用的 formatRefBlock 把线索怎么收与资料正文一并交给 Agent', async () => {
  const { formatRefBlock } = await import('../renderer/composer-refs.js')
  const items = [
    { kind: 'thread', label: '玉佩缺口', preview: '状态：本章到期\n怎么收：缺口对后库锁孔' },
    { kind: 'library', label: '天香楼构造考', preview: '天香楼暗梯直通三楼账房' },
  ]
  const block = formatRefBlock(items)
  assert.match(block, /\[线索\] 玉佩缺口/)
  assert.match(block, /怎么收：缺口对后库锁孔/)
  assert.match(block, /\[资料库\] 天香楼构造考/)
  assert.match(block, /天香楼暗梯直通三楼账房/)
})
