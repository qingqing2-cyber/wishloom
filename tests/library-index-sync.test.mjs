/**
 * 检索模型（bge-m3）参与本章依据自动检索 + 资料库改动自动增量同步索引（2026-12-24 晚）。
 *
 * 用户配了专门的检索模型（SiliconFlow bge-m3），截图指出「是不是可以让 agent 调用这个模型去检索」。
 * 这里钉住三件事：
 *   ① 本章依据自动查资料库时，确实会调检索模型（批量一次请求把多个锚点词算成向量），
 *      字面完全不同、只有意思对得上的资料能被搜出来；检索模型挂了退回关键词并如实标注；
 *   ② 已经建过索引的书，加 / 改 / 删资料后自动增量同步向量索引（不靠人再点「建索引」）；
 *   ③ 从未建过索引的书绝不自动烧 Key 建全量索引（只有手动点「建索引」才建）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-idx-sync-'))
process.env.MANJU_STUDIO_HOME = home

const store = await import('../core/store.js')
const caps = await import('../core/dsh-lite/index.js')
const blueprint = await import('../core/blueprint.js')
const novelDoc = await import('../core/novel-doc.js')
const library = await import('../core/library.js')
const embeddings = await import('../core/embeddings.js')
const tools = await import('../core/agent/tools.js')
caps.init(store.dataRoot())

// 本地假 /embeddings：把「意思相近」的词映射到同一组维度，模拟同义不同词的语义相似
// 维度分组：0=济世堂/回春散/草药，1=紫檀算盘/木料，2=咖啡/烘焙，9=其它
function fakeVec(text) {
  const s = String(text || '')
  const dim = 1024
  const v = new Array(dim).fill(0)
  if (/济世堂|回春散|草药/.test(s)) v[0] = 1
  if (/紫檀|算盘|木料/.test(s)) v[1] = 1
  if (/咖啡|烘焙/.test(s)) v[2] = 1
  v[9] = 0.05
  return v
}

const posts = []
const srv = http.createServer((req, res) => {
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    if (req.url.endsWith('/embeddings')) {
      let parsed = null
      try { parsed = JSON.parse(body) } catch { /* raw */ }
      const input = Array.isArray(parsed?.input) ? parsed.input : [String(parsed?.input || '')]
      posts.push({ url: req.url, input })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: input.map((text, i) => ({ object: 'embedding', index: i, embedding: fakeVec(text) })) }))
      return
    }
    res.writeHead(404); res.end('{}')
  })
})
await new Promise((r) => srv.listen(0, '127.0.0.1', r))
test.after(() => {
  srv.closeAllConnections?.()
  try { srv.close() } catch { /* 已关 */ }
})
// 测试中途失败退出时也别留句柄
process.on('exit', () => { try { srv.closeAllConnections?.(); srv.close() } catch {} })
const baseUrl = `http://127.0.0.1:${srv.address().port}/v1`
store.patchConfig({
  retrieval: { providerId: '', baseUrl, model: 'BAAI/bge-m3', dim: 1024, metric: 'cosine', batch: 16, apiKey: 'test-embed-key' },
})

const libIdxSync = await import('../core/library-index-sync.js')
libIdxSync.initLibraryIndexSync()

const cfgNow = () => store.loadConfig().retrieval && {
  baseUrl, model: 'BAAI/bge-m3', dim: 1024, metric: 'cosine', batch: 16, apiKey: 'test-embed-key',
}
const rcfg = () => {
  const { retrievalCfg } = toolsRetrieval()
  return retrievalCfg()
}
let _retrievalMod = null
function toolsRetrieval() { return _retrievalMod || { retrievalCfg: null } }
_retrievalMod = await import('../core/retrieval-config.js')

test('searchBatch：多个锚点词合并成一次 /embeddings 请求，按余弦各回 topK', async () => {
  const p = store.createProject({ title: '批量检索', mode: 'novel' })
  library.addText(p.id, { title: '药方笔记', text: '回春散配上三味草药的煎法，先煎后下皆有讲究。'.repeat(10) })
  library.addText(p.id, { title: '算盘考', text: '紫檀算盘木料要选老料，珠子打磨要圆。'.repeat(10) })
  await embeddings.buildIndex(p.id, rcfg())
  const before = posts.length
  const rows = await embeddings.searchBatch(p.id, ['济世堂', '紫檀'], rcfg(), 2)
  const after = posts.length
  assert.equal(after - before, 1, `3 个查询词应合并成一次请求，实际多了 ${after - before} 次`)
  assert.deepEqual(posts[before].input, ['济世堂', '紫檀'])
  assert.ok(rows.some((r) => r.query === '济世堂' && r.title === '药方笔记'), '字面不含「济世堂」的回春散资料应被语义命中')
  assert.ok(rows.some((r) => r.query === '紫檀' && r.title === '算盘考'))
})

test('已建索引的书：addText / updateText / removeDoc 后自动增量同步向量索引；未建索引的书不自动建', async () => {
  const p = store.createProject({ title: '自动同步', mode: 'novel' })
  const d1 = library.addText(p.id, { title: '算盘考', text: '紫檀算盘木料要选老料。'.repeat(20) })
  await embeddings.buildIndex(p.id, cfgNow ? rcfg() : null)
  assert.equal(embeddings.status(p.id).docs, 1)

  library.addText(p.id, { title: '药方笔记', text: '回春散配上三味草药的煎法。'.repeat(20) })
  await libIdxSync.waitForIdle(p.id, 20000)
  assert.equal(embeddings.status(p.id).docs, 2, '新加的资料应自动进向量索引，不用手动再点建索引')

  library.updateText(p.id, d1.id, { text: '换成了全新的木料讲究。'.repeat(20) })
  await libIdxSync.waitForIdle(p.id, 20000)
  const vec = JSON.parse(fs.readFileSync(path.join(store.projectPath(p.id), '资料库', 'vectors.json'), 'utf8'))
  assert.ok(!vec.items.some((it) => it.text.includes('紫檀算盘')), '改写旧资料后，旧向量内容要被淘汰')
  assert.ok(vec.items.some((it) => it.text.includes('全新的木料讲究')), '改写后的新块要进索引')

  library.removeDoc(p.id, d1.id)
  await libIdxSync.waitForIdle(p.id, 20000)
  assert.equal(embeddings.status(p.id).docs, 1, '删掉资料后，它的向量要清掉')

  const p2 = store.createProject({ title: '从没建过索引', mode: 'novel' })
  library.addText(p2.id, { title: '不该自动建', text: '这篇书从来没建过索引，不该自动烧 Key。'.repeat(10) })
  await new Promise((r) => setTimeout(r, 2600))
  await libIdxSync.waitForIdle(p2.id, 1000)
  assert.equal(embeddings.status(p2.id).built, false, '从未手动建过索引的书，不得自动建全量索引')
})

test('chapter_brief 自动资料检索用上检索模型：字面不含锚点词但意思对得上的资料被搜出；检索模型挂了如实标退回关键词', async () => {
  const p = store.createProject({ title: '语义进依据', mode: 'novel' })
  const proj = store.readProject(p.id)
  proj.chapters = [{ id: 'C1', name: '第一章 药铺', volume: 1 }]
  store.writeProject(proj)
  novelDoc.addEntry(p.id, 'settings', 'item', { title: '济世堂', body: '城里老药铺的堂号。' })
  blueprint.patchBlueprint(p.id, 'C1', { hook: '药材单缺一味', settingRefs: '济世堂' })
  // 资料正文只写「回春散」和「草药」，完全不出现「济世堂」三个字 → 纯关键词必漏，只有 bge-m3 语义能中
  library.addText(p.id, { title: '回春散煎法', text: '回春散配上三味草药的煎法，文火慢煎半个时辰。'.repeat(12) })
  await embeddings.buildIndex(p.id, rcfg())

  const t = tools.toolByName('chapter_brief', 'novel', '')
  const postsBefore = posts.filter((x) => x.input.includes('济世堂')).length
  const r = await t.run({ projectId: p.id, mode: 'novel', projectMode: 'novel' }, { chapter: 'C1' })
  assert.equal(r.ok, true)
  assert.ok(r.library.some((h) => h.title === '回春散煎法'), `字面不含「济世堂」的语义命中资料必须出现在本章依据里，实际：${JSON.stringify(r.library.map((h) => h.title))}`)
  assert.ok(posts.filter((x) => x.input.includes('济世堂')).length > postsBefore, '必须真的把「济世堂」发给检索模型算向量')
  assert.match(String(r.librarySource), /semantic|hybrid/, `librarySource 应标明用了语义，实际 ${r.librarySource}`)
  assert.match(r.brief, /回春散配上三味草药/, '命中的片段正文要进 brief')

  // 检索模型服务关掉 → 不阻塞、不报错、退回关键词并如实标 source 为 keyword
  srv.closeAllConnections?.()
  await new Promise((resolve) => srv.close(() => resolve()))
  const r2 = await t.run({ projectId: p.id, mode: 'novel', projectMode: 'novel' }, { chapter: 'C1' })
  assert.equal(r2.ok, true)
  assert.equal(r2.librarySource, 'keyword')
  assert.match(String(r2.libraryNote), /关键词|超时|失败|不可用/)
}, { timeout: 30000 })
