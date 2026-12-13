import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createProject, readProject, writeProject, projectFile } from '../core/store.js'
import * as manuscript from '../core/manuscript.js'
import { deleteChapters, recognizeNovelInto } from '../core/project-flow.js'
import { toolByName, toolsForMode } from '../core/agent/tools.js'
import { normalizeProject } from '../core/cards.js'

async function fixture(run) {
  const prev = process.env.MANJU_STUDIO_HOME
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-chapter-id-'))
  process.env.MANJU_STUDIO_HOME = home
  try {
    const p = createProject({ title: '章节身份回归', mode: 'novel' })
    await run(readProject(p.id), { projectId: p.id, mode: 'novel' })
  } finally {
    if (prev === undefined) delete process.env.MANJU_STUDIO_HOME
    else process.env.MANJU_STUDIO_HOME = prev
    fs.rmSync(home, { recursive: true, force: true })
  }
}
const num = (id) => Number(id.slice(1))

test('单章删除最大 ID 后，重读项目再加章仍分配新 ID', () => fixture((p) => {
  const a = manuscript.addChapter(p.id, { name: '接防' })
  manuscript.removeChapter(p.id, a.id, { expectedName: a.name })
  const b = manuscript.addChapter(p.id, { name: '未尽' })
  assert.ok(num(b.id) > num(a.id), `${a.id} 被复用为 ${b.id}`)
  assert.equal(readProject(p.id).chapterIdHighWater, num(b.id))
}))

test('批删全部章节的空壳及后续加章都使用新 ID', () => fixture(async (p) => {
  const a = manuscript.addChapter(p.id, { name: '旧末章' })
  const all = readProject(p.id).chapters
  await deleteChapters(p.id, all.map((c) => c.id), { expectedNames: Object.fromEntries(all.map((c) => [c.id, c.name])) })
  const shell = readProject(p.id).chapters[0]
  assert.ok(num(shell.id) > num(a.id))
  assert.ok(num(manuscript.addChapter(p.id).id) > num(shell.id))
}))

test('旧项目无高水位字段时按存量最大 ID 迁移，删除后保留', () => fixture((p) => {
  const raw = readProject(p.id)
  raw.chapters.push({ id: 'C343', name: '接防' })
  delete raw.chapterIdHighWater
  fs.writeFileSync(projectFile(p.id), JSON.stringify(raw))
  manuscript.removeChapter(p.id, 'C343', { expectedName: '接防' })
  assert.equal(manuscript.addChapter(p.id, { name: '未尽' }).id, 'C344')
}))

test('旧快照写回和空列表规范化都保留已分配高水位', () => fixture((p) => {
  const stale = readProject(p.id)
  const a = manuscript.addChapter(p.id)
  writeProject(stale)
  const b = manuscript.addChapter(p.id)
  assert.ok(num(b.id) > num(a.id))
  const empty = normalizeProject({ chapters: [], chapterIdHighWater: 343 })
  assert.equal(empty.chapters[0].id, 'C344')
}))

test('重识别替换旧章节后 ID 不回到 C01', () => fixture(async (p) => {
  const a = manuscript.addChapter(p.id, { name: '旧稿' })
  await recognizeNovelInto({ projectId: p.id, replace: true, chapters: [{ name: '新稿', text: '这里是新的正文。' }] })
  const current = readProject(p.id).chapters[0]
  assert.ok(num(current.id) > num(a.id))
  assert.equal(manuscript.hasChapterText(p.id, current.id), true, '新编号的正文必须落到当前章名对应的目录')
  assert.equal(manuscript.readChapterText(p.id, current.id), '这里是新的正文。')
}))

test('并发识别追加分配不同 ID 且保留两份章节和正文', () => fixture(async (p) => {
  const results = await Promise.all(['甲', '乙'].map((name) => recognizeNovelInto({
    projectId: p.id, chapters: [{ name, text: `${name}的正文。` }],
  })))
  const ids = results.map((r) => r.chapters[0].id)
  assert.equal(new Set(ids).size, 2)
  for (const r of results) {
    const ch = r.chapters[0]
    assert.ok(readProject(p.id).chapters.some((c) => c.id === ch.id && c.name === ch.name))
    assert.equal(manuscript.hasChapterText(p.id, ch.id), true)
  }
}))

test('不存在的 after 明确报错且不写项目', () => fixture((p) => {
  const before = fs.readFileSync(projectFile(p.id), 'utf8')
  assert.throws(() => manuscript.addChapter(p.id, { name: '接防', afterId: 'C999' }), /插入|after|不存在/)
  assert.equal(fs.readFileSync(projectFile(p.id), 'utf8'), before)
}))

test('真实 delete_chapter 路由缺章名或旧章名时保留正文、分镜和卡片', () => fixture(async (p, ctx) => {
  const ch = manuscript.addChapter(p.id, { name: '未尽' })
  manuscript.writeChapterText(p.id, ch.id, '这段正文必须保留。')
  const state = readProject(p.id)
  state.shots.push({ id: 'S01', chapterId: ch.id })
  writeProject(state)
  const tool = toolByName('delete_chapter', 'novel')
  assert.ok(tool.params.expectedName, '实际覆盖路由必须暴露 expectedName')
  for (const args of [{ chapter: ch.id, confirm: true }, { chapter: ch.id, confirm: true, expectedName: '接防' }]) {
    const before = fs.readFileSync(projectFile(p.id), 'utf8')
    const result = await tool.run(ctx, args)
    assert.equal(result.ok, false)
    assert.match(result.summary, /expectedName|章名/)
    assert.equal(fs.readFileSync(projectFile(p.id), 'utf8'), before)
    assert.equal(manuscript.readChapterText(p.id, ch.id), '这段正文必须保留。')
    assert.ok(readProject(p.id).shots.some((s) => s.id === 'S01'))
  }
  const result = await tool.run(ctx, { chapter: ch.id, confirm: true, expectedName: '未尽' })
  assert.equal(result.ok, true, result.summary)
  assert.ok(!readProject(p.id).chapters.some((c) => c.id === ch.id))
  assert.ok(!readProject(p.id).shots.some((s) => s.id === 'S01'))
}))

test('界面删除入口漏传章名时底层也停止，卡片和正文保持原样', () => fixture(async (p) => {
  const ch = manuscript.addChapter(p.id, { name: '待核对' })
  manuscript.writeChapterText(p.id, ch.id, '原正文')
  const before = fs.readFileSync(projectFile(p.id), 'utf8')
  assert.throws(() => manuscript.removeChapter(p.id, ch.id), /expectedName|章名/)
  await assert.rejects(deleteChapters(p.id, [ch.id]), /expectedNames|章名/)
  assert.equal(fs.readFileSync(projectFile(p.id), 'utf8'), before)
  assert.equal(manuscript.readChapterText(p.id, ch.id), '原正文')
}))

test('工具读取后章节被改名，真正删除时再次核名避免竞态', () => fixture(async (p, ctx) => {
  const ch = manuscript.addChapter(p.id, { name: '接防' })
  const pending = toolByName('delete_chapter', 'novel').run(ctx, { chapter: ch.id, expectedName: '接防', confirm: true })
  manuscript.patchChapterMeta(p.id, ch.id, { name: '未尽' })
  const result = await pending
  assert.equal(result.ok, false)
  assert.match(result.summary, /章名不匹配/)
  assert.equal(readProject(p.id).chapters.find((c) => c.id === ch.id).name, '未尽')
}))

test('工具清单内每个同名删除定义都核对章名，覆盖前后的实现一致', () => fixture(async (p, ctx) => {
  const defs = toolsForMode('novel').filter((t) => t.name === 'delete_chapter')
  assert.ok(defs.length > 0)
  for (const tool of defs) {
    assert.ok(tool.params.expectedName)
    const ch = manuscript.addChapter(p.id, { name: '未尽' })
    const result = await tool.run(ctx, { chapter: ch.id, expectedName: '接防', confirm: true })
    assert.equal(result.ok, false)
    assert.ok(readProject(p.id).chapters.some((c) => c.id === ch.id))
  }
}))

test('底层单删和批删在真正修改前核对期望章名', () => fixture(async (p) => {
  const ch = manuscript.addChapter(p.id, { name: '改后章名' })
  const before = fs.readFileSync(projectFile(p.id), 'utf8')
  assert.throws(() => manuscript.removeChapter(p.id, ch.id, { expectedName: '旧章名' }), /章名/)
  await assert.rejects(deleteChapters(p.id, [ch.id], { expectedNames: { [ch.id]: '旧章名' } }), /章名/)
  assert.equal(fs.readFileSync(projectFile(p.id), 'utf8'), before)
}))

test('列表和插入结果以数组位置及前后章明确顺序，ID 不充当章序', () => fixture(async (p, ctx) => {
  manuscript.patchChapterMeta(p.id, p.chapters[0].id, { name: '第三百一十八章' })
  const tail = manuscript.addChapter(p.id, { name: '第三百二十章' })
  for (const name of ['add_chapter', 'new_chapter']) {
    const result = await toolByName(name, 'novel').run(ctx, { name: '第三百一十九章', after: p.chapters[0].id })
    assert.equal(result.ok, true, result.summary)
    assert.equal(result.chapter.position, 2)
    assert.equal(result.chapter.previousId, p.chapters[0].id)
    assert.equal(result.chapter.nextId, name === 'add_chapter' ? tail.id : readProject(p.id).chapters[2].id)
    assert.match(result.summary, /第 2 位/)
  }
  for (const name of ['list_chapters', 'list_manuscript']) {
    const result = await toolByName(name, 'novel').run(ctx, { offset: 1, limit: 2 })
    assert.match(result.orderNote, /ID.*不是.*顺序/)
    assert.equal(result.chapterOrder[name === 'list_chapters' ? 0 : 1].position, 2)
    assert.match(result.chapters[name === 'list_chapters' ? 0 : 1], /第 2 位/)
  }
  assert.equal(manuscript.listManuscript(p.id).chapters[1].position, 2)
}))
