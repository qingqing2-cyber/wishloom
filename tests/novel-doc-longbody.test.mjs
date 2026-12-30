import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-longdoc-'))
process.env.MANJU_STUDIO_HOME = home

const store = await import('../core/store.js')
const novelDoc = await import('../core/novel-doc.js')

// 2026-12-26 13:48 实测：第413~437章基准文档追加到「本次新增 11341 字」时，
// 工具报「现共 20000 字」——后面两批（约 5 千字，含第四节「待作者确认的不一致」）被静默截掉。
// 根因：core/novel-doc.js normalizeEntry 里 body: str(it.body) 用了默认上限 20000 字。
test('① 设定条目正文超过 2 万字不能被静默截断（实测第413~437章基准一次丢 5 千字）', async () => {
  const p = await store.createProject({ title: '长正文', mode: 'novel' })
  const body = '甲'.repeat(26000)
  const item = novelDoc.addEntry(p.id, 'settings', 'world', { title: '长文测试', body })
  assert.equal(item.body.length, 26000, `新建就丢了内容：只存了 ${item.body.length} 字`)
  const back = novelDoc.readDoc(p.id).settings.world.find((x) => x.id === item.id)
  assert.equal(back.body.length, 26000, `读回只剩 ${back.body.length} 字`)
})

test('② 续写追加到 5 万字也要完整保留（append 语义不能撞上限）', async () => {
  const p = await store.createProject({ title: '长正文2', mode: 'novel' })
  const item = novelDoc.addEntry(p.id, 'settings', 'world', { title: '长文测试2', body: '起始'.repeat(1000) })
  let body = item.body
  for (let i = 0; i < 6; i++) {
    body += `\n第${i + 1}批：` + '乙'.repeat(7000)
    novelDoc.updateEntry(p.id, 'settings', 'world', item.id, { body })
  }
  const back = novelDoc.readDoc(p.id).settings.world.find((x) => x.id === item.id)
  assert.ok(back.body.length > 43000, `只存了 ${back.body.length} 字，追加被截断`)
  assert.ok(back.body.includes('第6批'), '最后一批不见了')
})
