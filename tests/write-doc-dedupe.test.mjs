/**
 * 2026-12-26 19:44 实测：世界观「第1~28章人物·称呼·关系基准」被建了两份 ——
 * 老车道写的是 SET270342，新车道没查到又新建了一份 SET886823。
 * 设定区出现同名文档，作者根本分不清该看哪一份。
 *
 * 这里钉住：同组同名的新建要被拦下，并把已有 id 交回给模型去续写。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const previousHome = process.env.MANJU_STUDIO_HOME
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-doc-dedupe-'))
process.env.MANJU_STUDIO_HOME = home

const store = await import('../core/store.js')
const tools = await import('../core/agent/tools.js')
const novelDoc = await import('../core/novel-doc.js')

after(() => {
  if (previousHome === undefined) delete process.env.MANJU_STUDIO_HOME
  else process.env.MANJU_STUDIO_HOME = previousHome
  fs.rmSync(home, { recursive: true, force: true })
})

test('write_doc_entry 新建同名条目要被拦下，并告知已有 id', async () => {
  const p = await store.createProject({ title: '同名文档', mode: 'novel' })
  const t = tools.toolByName('write_doc_entry', 'novel')
  assert.ok(t, '应有 write_doc_entry')
  const ctx = { projectId: p.id }
  const args = { section: 'settings', group: 'world', title: '第1~28章人物·称呼·关系基准', body: '第一版' }

  const r1 = await t.run(ctx, args)
  assert.ok(r1.ok, r1.summary || '')
  const id1 = r1.entry?.id
  assert.ok(id1, '应返回条目 id')

  const r2 = await t.run(ctx, { ...args, body: '第二版（另一条车道又建了一份）' })
  assert.equal(r2.ok, false, '同名新建必须被拦')
  assert.match(String(r2.summary), new RegExp(id1), '拦下时要告诉模型已有的 id')
  assert.match(String(r2.summary), /不要另建|续写|用 id/)

  const doc = novelDoc.readDoc(p.id)
  const same = (doc.settings.world || []).filter((x) => x.title === args.title)
  assert.equal(same.length, 1, `同名文档应只有一份，实际 ${same.length} 份`)

  // 带 id 续写要放行
  const r3 = await t.run(ctx, { ...args, id: id1, body: '补上秦决、萧岚、苏越、孙毅' })
  assert.ok(r3.ok, r3.summary || '')
  assert.equal(novelDoc.readDoc(p.id).settings.world.find((x) => x.id === id1).body, '补上秦决、萧岚、苏越、孙毅')
})
