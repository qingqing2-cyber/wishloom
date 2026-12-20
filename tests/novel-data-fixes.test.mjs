/**
 * 方向 C 修复回归：章节/角色/蓝图/线索/资料库/大纲/记忆/工具表。
 * 每个用例独立 MANJU_STUDIO_HOME（mkdtemp），不碰真实 userdata。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createProject, readProject, writeProject, patchConfig, projectPath, readProject as rp } from '../core/store.js'
import * as manuscript from '../core/manuscript.js'
import * as novelDoc from '../core/novel-doc.js'
import * as library from '../core/library.js'
import * as blueprint from '../core/blueprint.js'
import * as threads from '../core/threads.js'
import * as memory from '../core/memory.js'
import * as state from '../core/dsh-lite/state.js'
import { dataRoot } from '../core/store.js'
import { toolByName, toolsForMode, toolCatalog } from '../core/agent/tools.js'

async function fixture(run, { wordsPerChapter = 300 } = {}) {
  const prev = process.env.MANJU_STUDIO_HOME
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-c-fix-'))
  process.env.MANJU_STUDIO_HOME = home
  try {
    patchConfig({ writing: { wordsPerChapter } })
    const p = createProject({ title: '方向C回归', mode: 'novel', chapters: manuscript.starterChapters() })
    const ctx = { projectId: p.id, mode: 'novel', projectMode: 'novel' }
    const call = async (name, args = {}) => {
      const t = toolByName(name, 'novel')
      assert.ok(t, `工具不存在：${name}`)
      return t.run(ctx, args)
    }
    await run({ pid: p.id, ctx, call, root: projectPath(p.id) })
  } finally {
    if (prev === undefined) delete process.env.MANJU_STUDIO_HOME
    else process.env.MANJU_STUDIO_HOME = prev
    fs.rmSync(home, { recursive: true, force: true })
  }
}

test('C1 patch_chapter 改章名会搬章节文件夹，正文不丢；未知字段报错', () => fixture(async ({ pid, call }) => {
  const a = await call('add_chapter', { name: '第 2 章 原文' })
  const id = a.chapter.id
  await call('write_manuscript', { chapter: id, text: '乙'.repeat(340) })
  const before = manuscript.chapterFilePath(pid, id)
  const r = await call('patch_chapter', { chapter: id, patch: { name: '第 2 章 改后' } })
  assert.equal(r.ok, true, r.summary)
  const after = manuscript.chapterFilePath(pid, id)
  assert.equal(fs.existsSync(before), false)
  assert.equal(fs.existsSync(after), true)
  const read = await call('read_manuscript', { chapter: id })
  assert.equal(read.ok, true, read.summary)
  assert.equal(read.chapter.chars, 340)
  const bad = await call('patch_chapter', { chapter: id, patch: { voiceProfile: 'x', foo: 1 } })
  assert.equal(bad.ok, false)
  assert.match(bad.summary, /不认识/)
}))

test('C2/C3 write_character 真写字段并同步角色镜像；未知字段告知', () => fixture(async ({ pid, call, root }) => {
  await call('new_character', { name: '沈月', patch: { role: '主角', personality: '冷静' } })
  const rolesDir = path.join(root, '角色')
  assert.ok(fs.readdirSync(rolesDir).includes('沈月'), 'new_character 应建镜像')

  const r = await call('write_character', {
    character: '沈月',
    patch: {
      faceEn: 'new face', voiceProfile: { voice: 'v1' }, personality: '热血',
      speakingStyle: '快', appearance: '高挑', aliases: ['小月'], goal: '报仇', bogus: 1,
    },
  })
  assert.equal(r.ok, true, r.summary)
  assert.deepEqual(r.ignored, ['bogus'])
  const rc = await call('read_character', { character: '沈月' })
  assert.equal(rc.character.personality, '热血')
  assert.equal(rc.character.speakingStyle, '快')
  assert.deepEqual(rc.character.voiceProfile, { voice: 'v1' })
  assert.deepEqual(rc.character.aliases, ['小月'])
  assert.equal(rc.character.goal, '报仇')
  for (const k of ['bio', 'relations', 'keepFace', 'background', 'quotes', 'fear', 'arc', 'want', 'keyScenes', 'props', 'gender', 'tags']) {
    assert.ok(k in rc.character, `read_character 缺字段 ${k}`)
  }
  assert.equal((await call('write_character', { character: '沈月', patch: { nope: 1 } })).ok, false)

  const ren = await call('write_character', { character: '沈月', patch: { name: '沈月月' } })
  assert.equal(ren.ok, true)
  assert.ok(fs.readdirSync(rolesDir).includes('沈月月'))
  assert.ok(!fs.readdirSync(rolesDir).includes('沈月'))
  const card = fs.readFileSync(path.join(rolesDir, '沈月月', '角色卡.md'), 'utf8')
  assert.match(card, /沈月月/)
  assert.match(card, /热血/)

  const del = await call('delete_character', { characters: '沈月月', confirm: true })
  assert.equal(del.ok, true)
  assert.ok(!fs.readdirSync(rolesDir).includes('沈月月'))
}))

test('C4/C5/C6/C18 delete_chapter 唯一且清目录/蓝图/章纲；pickChapter 精确优先；add_chapter 参数错误不抛', () => fixture(async ({ pid, call }) => {
  const defs = toolsForMode('novel').filter((t) => t.name === 'delete_chapter')
  assert.equal(defs.length, 1)
  assert.equal((toolCatalog({ mode: 'novel' }).match(/^- delete_chapter（/gm) || []).length, 1)

  const bad = await call('add_chapter', { name: 'x', after: 'C99' })
  assert.equal(bad.ok, false)
  assert.match(bad.summary, /加不了/)

  await call('add_chapter', { name: '第 3 章 上' })
  await call('add_chapter', { name: '第 3 章' })
  const p = readProject(pid)
  const exact = p.chapters.find((c) => c.name === '第 3 章')
  const upper = p.chapters.find((c) => c.name === '第 3 章 上')
  const w = await call('write_manuscript', { chapter: '第 3 章', text: '丙'.repeat(350) })
  assert.equal(w.ok, true, w.summary)
  assert.equal(manuscript.readChapterText(pid, exact.id).length, 350)
  assert.equal(manuscript.readChapterText(pid, upper.id).length, 0)
  const amb = await call('read_manuscript', { chapter: '第 3' })
  assert.equal(amb.ok, false)
  assert.match(amb.summary, /匹配到/)

  await call('write_manuscript', { chapter: upper.id, text: '删前正文'.repeat(100) })
  await call('save_blueprint', { chapter: upper.id, hook: '钩子' })
  await call('patch_chapter_meta', { chapter: upper.id, name: '待删章' })
  const wd = await call('write_doc_entry', { section: 'outline', group: 'chapter', title: '待删章', body: '待删章纲', chapter: upper.id })
  assert.equal(wd.ok, true, wd.summary)
  const folder = path.dirname(manuscript.chapterFilePath(pid, upper.id))
  const del = await call('delete_chapter', { chapter: upper.id, expectedName: '待删章', confirm: true })
  assert.equal(del.ok, true, del.summary)
  assert.equal(fs.existsSync(folder), false, '章节文件夹应删除')
  assert.equal(blueprint.readBlueprints(pid).byId[upper.id], undefined, '蓝图孤儿应清理')
  assert.ok(!novelDoc.readDoc(pid).outline.chapter.some((x) => x.chapter === upper.id), '章纲孤儿应清理')
}))

test('C10 章纲条目关联章节：写章纲/新建章节自动认领，readChapterOutline 能读到', () => fixture(async ({ pid, call }) => {
  const p = readProject(pid)
  const c1 = p.chapters[0]
  const wd = await call('write_doc_entry', { section: 'outline', group: 'chapter', title: '第 1 章', body: '第一章章纲内容' })
  assert.equal(wd.ok, true, wd.summary)
  const ent = novelDoc.readDoc(pid).outline.chapter.find((x) => x.id === wd.entry.id)
  assert.equal(ent.chapter, c1.id)
  assert.equal(manuscript.readChapterOutline(pid, c1.id), '第一章章纲内容')

  const orphan = await call('write_doc_entry', { section: 'outline', group: 'chapter', title: '新章纲孤儿', body: '孤儿内容' })
  const added = await call('add_chapter', { name: '新章纲孤儿' })
  const ent2 = novelDoc.readDoc(pid).outline.chapter.find((x) => x.id === orphan.entry.id)
  assert.equal(ent2.chapter, added.chapter.id)
  assert.equal(manuscript.readChapterOutline(pid, added.chapter.id), '孤儿内容')
}))

test('C9 threads.syncFromBlueprint 能按章纲 id 解析到蓝图（键错位兜底）', () => fixture(async ({ pid, call }) => {
  const c1 = readProject(pid).chapters[0]
  await call('write_doc_entry', { section: 'outline', group: 'chapter', title: '第 1 章', body: '章纲' })
  const doc = novelDoc.readDoc(pid)
  const entry = doc.outline.chapter.find((x) => x.chapter === c1.id)
  await call('save_blueprint', { chapter: c1.id, hook: '钩子', threads: '那半张药方\n玉佩是假的' })
  const r = threads.syncFromBlueprint(pid, [{ id: entry.id, title: entry.title }])
  assert.equal(r.added, 2)
}))

test('C7/C20 资料库缓存与参数', () => fixture(async ({ pid, call }) => {
  const lib = library.addText(pid, { title: '药材', text: '枇杷叶可以止咳化痰', source: '原来源' })
  assert.equal(library.search(pid, '枇杷', 5).length, 1)
  const upd = library.updateText(pid, lib.id, { title: '药材', text: '甘草片可以润喉止咳', source: '新来源' })
  assert.equal(upd.source, '新来源')
  assert.equal(library.search(pid, '甘草', 5).length, 1)
  assert.equal(library.search(pid, '枇杷', 5).length, 0)

  const wl = await call('write_library_doc', { id: lib.id, text: '新正文', source: '第三来源' })
  assert.equal(wl.doc.source, '第三来源')
  const long = await call('write_library_doc', { title: '长文', text: '字'.repeat(800) })
  const rl = await call('read_library_doc', { id: long.doc.id, maxChars: 100 })
  assert.equal(rl.truncated, true)
  assert.ok(rl.summary.length < 220)
  const wd = await call('write_doc_entry', { section: 'settings', group: 'world', title: '长设定', body: '字'.repeat(800) })
  const rd = await call('read_doc_entry', { id: wd.entry.id, maxChars: 100 })
  assert.equal(rd.truncated, true)
  assert.ok(rd.summary.length < 300)
}))

test('C8 addEntry id 不撞车（1000 秒后/同毫秒）', () => fixture(async ({ pid }) => {
  const realNow = Date.now
  let t = realNow()
  try {
    Date.now = () => t
    const e1 = novelDoc.addEntry(pid, 'settings', 'item', { title: '物品甲', body: '甲' })
    Date.now = () => t + 1000000
    const e2 = novelDoc.addEntry(pid, 'settings', 'item', { title: '物品乙', body: '乙' })
    assert.notEqual(e1.id, e2.id)
    const items = novelDoc.readDoc(pid).settings.item
    assert.ok(items.some((x) => x.title === '物品甲'))
    assert.ok(items.some((x) => x.title === '物品乙'))
  } finally {
    Date.now = realNow
  }
}))

test('C11 记忆 injected 字符串 false 不算 true；update 也受 8000 字限制', () => fixture(async ({ call }) => {
  const m = memory.save('novel', { content: '短', keywords: ['测试'] })
  assert.throws(() => memory.update('novel', m.id, { content: '长'.repeat(9000) }), /8000/)
  await call('memory_save', { content: '字符串false测试', injected: 'false' })
  assert.equal(memory.list('novel').find((x) => x.content === '字符串false测试').injected, false)
  const mu = await call('memory_update', { id: m.id, injected: 'false', content: '短2' })
  assert.equal(mu.injected, false)
}))

test('C12 write_book_detail 支持 synopsis/logline/title/sellpoint/note', () => fixture(async ({ call }) => {
  const r = await call('write_book_detail', { patch: { synopsis: '简介', logline: '一句', title: '书名', sellpoint: '卖点', note: '备注' } })
  assert.equal(r.ok, true, r.summary)
  assert.equal(r.detail.synopsis, '简介')
  assert.equal(r.detail.logline, '一句')
  assert.equal(r.detail.title, '书名')
  assert.equal(r.detail.sellpoint, '卖点')
  assert.equal(r.detail.note, '备注')
}))

test('C13 audit 偏短阈值跟单章目标一致', () => fixture(async ({ call }) => {
  await call('write_manuscript', { chapter: 'C01', text: '甲'.repeat(320) })
  const r = await call('audit_manuscript', { chapter: 'C01' })
  assert.equal(r.ok, true)
  assert.ok(!r.problems.some((x) => x.includes('偏短')), r.problems.join('；'))
}))

test('C14 外部改正文后列表字数刷新；card.source 章节显示有正文', () => fixture(async ({ pid, call }) => {
  const c1 = readProject(pid).chapters[0]
  await call('write_manuscript', { chapter: c1.id, text: '甲'.repeat(330) })
  fs.writeFileSync(manuscript.chapterFilePath(pid, c1.id), '乙'.repeat(520), 'utf8')
  const lm = await call('list_manuscript')
  const lc = await call('list_chapters')
  assert.match(lm.chapters.find((x) => x.includes(c1.id)), /520 字/)
  assert.match(lc.chapters.find((x) => x.includes(c1.id)), /520 字/)
  const p = readProject(pid)
  p.chapters.push({ id: 'C90', name: '仅卡片正文', chars: 5, volume: 1, shotIds: [], source: '卡片正文内容' })
  writeProject(pid, p)
  const lc2 = await call('list_chapters')
  assert.match(lc2.chapters.find((x) => x.includes('｜C90｜')), /有正文/)
}))

test('C15 save_blueprint 超长明确拒绝不静默截断', () => fixture(async ({ call }) => {
  const r = await call('save_blueprint', { chapter: 'C01', hook: '钩'.repeat(4500) })
  assert.equal(r.ok, false)
  assert.match(r.summary, /最多 4000/)
}))

test('C16 goal 状态时间正常、无 0/0、edit 清 note', () => fixture(async ({ ctx, call }) => {
  state.patchBundle(dataRoot(), 'goal', { enabled: true })
  await call('dsh_goal_create', { objective: '测试目标', maxRounds: 999 })
  const gs = await call('dsh_goal_status')
  assert.ok(!/NaN/.test(gs.summary), gs.summary)
  assert.ok(!/0\/0/.test(gs.summary), gs.summary)
  await call('dsh_goal_update', { action: 'blocked', note: '卡点说明' })
  const ge = await call('dsh_goal_update', { action: 'edit', note: '新目标' })
  assert.equal(ge.note, '')
}))

test('C17 短剧工具不进小说模式工具表', () => fixture(async () => {
  const names = toolsForMode('novel').map((t) => t.name)
  for (const n of ['list_drafts', 'delete_draft', 'delete_film']) assert.ok(!names.includes(n), n)
}))

test('C19 patch_thread 可标已收', () => fixture(async ({ call }) => {
  await call('plant_thread', { name: '那半张药方', planted: 1 })
  const list = await call('list_threads')
  const id = list.threads[0].split('｜')[0]
  const r = await call('patch_thread', { id, done: true })
  assert.equal(r.ok, true, r.summary)
  assert.match(r.summary, /已收/)
}))

test('C20 todo read / project_info 读 formatErrors / 正文.md.bak 可读 / A5 候选写返回 path+next', () => fixture(async ({ pid, ctx, call }) => {
  const td = await call('dsh_todo_write', { action: 'read' })
  assert.equal(td.ok, true)
  const p = readProject(pid)
  p.agent = { formatErrors: [{ at: '2026-01-01', message: 'bad json' }] }
  writeProject(pid, p)
  const pi = await call('project_info')
  assert.equal(pi.formatErrors?.length, 1)

  await call('write_manuscript', { chapter: 'C01', text: '甲'.repeat(330) })
  await call('write_manuscript', { chapter: 'C01', text: '乙'.repeat(330) })
  const bak = await call('read_manuscript', { chapter: 'C01', backup: true })
  assert.equal(bak.ok, true)
  assert.equal(bak.backup, true)
  assert.match(bak.text, /甲/)

  const cand = await toolByName('write_manuscript', 'novel').run({ ...ctx, candidateMode: true }, { chapter: 'C01', text: '丙'.repeat(320) })
  assert.equal(cand.ok, true, cand.summary)
  assert.ok(cand.path && cand.path.endsWith('正文.md'))
  assert.match(cand.next, /story-deslop/)
}))
