/**
 * 蓝图「本章出场角色 / 本章设定」两格 + 本章依据装配（2026-12-24 用户需求）。
 *
 * 用户诉求：写正文时软件不会自动按章纲里的出场角色、设定去读角色卡和设定条目，
 * 所以要在蓝图里加两栏，Agent 能写、人也能点「选择」从角色卡/设定里挑，挑完落进那一格。
 * 数据层要做的：两格进 BLUEPRINT_FIELDS（界面与 Agent 都从这里取），
 * 以及把这两格解析成「真的角色卡 + 真的设定条目」（core/chapter-brief.js）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-brief-'))
process.env.MANJU_STUDIO_HOME = home

const store = await import('../core/store.js')
const caps = await import('../core/dsh-lite/index.js')
const blueprint = await import('../core/blueprint.js')
const novelDoc = await import('../core/novel-doc.js')
const brief = await import('../core/chapter-brief.js')
caps.init(store.dataRoot())

function makeBook() {
  const p = store.createProject({ title: '依据测试', mode: 'novel' })
  const proj = store.readProject(p.id)
  proj.chapters = [
    { id: 'C1', name: '第一章 雨夜', volume: 1 },
    { id: 'C2', name: '第二章 当铺', volume: 1 },
  ]
  proj.characters = [
    { id: 'CH01', name: '沈月', role: '主角', identity: '当铺学徒，认得玉佩', speakingStyle: '短句，爱反问', relations: ['陈九：师徒'] },
    { id: 'CH02', name: '陈九', role: '配角', identity: '当铺掌柜', speakingStyle: '慢，爱说半句' },
    { id: 'CH03', name: '路人甲', role: '次要', identity: '' },
  ]
  store.writeProject(proj)
  const w = novelDoc.addEntry(p.id, 'settings', 'world', { title: '灵气复苏第十七月', body: '城里开始有怪事，规矩：不许夜里点灯。' })
  novelDoc.addEntry(p.id, 'settings', 'faction', { title: '当铺陈记', body: '掌柜陈九，暗地里收来路不明的东西。' })
  const sp = novelDoc.addEntry(p.id, 'settings', 'place', { title: '后库', body: '堆旧账本，门常年锁着。' })
  const si = novelDoc.addEntry(p.id, 'settings', 'item', { title: '半块玉佩', body: '沈月手里那半块，缺口对得上后库账本。' })
  return { p, ids: { world: w.id, place: sp.id, item: si.id } }
}

test('蓝图多出两格：本章出场角色 / 本章设定，并带 picker 标记', () => {
  const keys = blueprint.BLUEPRINT_FIELDS.map((f) => f.key)
  assert.ok(keys.includes('castRefs'), '要有 castRefs（本章出场角色）')
  assert.ok(keys.includes('settingRefs'), '要有 settingRefs（本章设定）')
  const cast = blueprint.BLUEPRINT_FIELDS.find((f) => f.key === 'castRefs')
  const set = blueprint.BLUEPRINT_FIELDS.find((f) => f.key === 'settingRefs')
  assert.equal(cast.picker, 'characters')
  assert.equal(set.picker, 'settings')
  assert.ok(cast.label.includes('角色') && set.label.includes('设定'))
  // 别名也要认（模型会写 cast / 出场角色 / settings / 本章设定）
  for (const [k, v] of [['cast', '沈月'], ['出场角色', '沈月'], ['settings', '后库'], ['本章设定', '后库']]) {
    const { bp, dropped } = blueprint.canonicalBlueprint({ [k]: v, hook: 'h' })
    assert.deepEqual(dropped, [], `${k} 不该被当成认不出的键`)
    assert.equal(Object.values(bp).includes(v), true, `${k} 应归一到新格之一`)
  }
  // 空的蓝图不算填过（老项目升级后不会凭空多出「已填」）
  assert.equal(blueprint.isFilled(blueprint.emptyBlueprint()), false)
  assert.equal(blueprint.missingRequired({ hook: '' }).length, 1, '必填仍然只有钩子')
})

test('解析本章依据：按 id 或名字命中角色卡与设定条目，命不中的列进 missing', () => {
  const { p, ids } = makeBook()
  const bp = {
    hook: '她回头看见账本上自己的名字',
    castRefs: 'CH01｜沈月\n陈九\n那个没建卡的陌生人',
    settingRefs: `${ids.place}｜后库\n半块玉佩\n没写过的势力`,
  }
  const r = brief.chapterBrief(p.id, 'C2', bp)
  assert.deepEqual(r.characters.map((c) => c.id), ['CH01', 'CH02'])
  assert.deepEqual(r.settings.map((s) => s.id), [ids.place, ids.item])
  assert.deepEqual(r.missing, ['那个没建卡的陌生人', '没写过的势力'])
  // 文本里要真的带上卡片内容（模型看得见的东西），不是只列名字
  assert.match(r.text, /当铺学徒/)
  assert.match(r.text, /短句，爱反问/)
  assert.match(r.text, /门常年锁着/)
  assert.match(r.text, /缺口对得上后库账本/)
  assert.match(r.text, /没建卡的陌生人/, '没命中的要如实说出来')
})

test('没挂角色/设定时不产依据段，挂了但全没建卡也能说清楚', () => {
  const { p } = makeBook()
  assert.equal(brief.chapterBrief(p.id, 'C1', { hook: 'h' }).text, '')
  assert.equal(brief.chapterBrief(p.id, 'C1', { hook: 'h', castRefs: '', settingRefs: '   ' }).text, '')
  const r = brief.chapterBrief(p.id, 'C1', { hook: 'h', castRefs: '张三' })
  assert.equal(r.characters.length, 0)
  assert.deepEqual(r.missing, ['张三'])
  assert.match(r.text, /没有一本角色卡对得上/)
})

test('依据文本有长度上限，长卡截断不撑爆上下文', () => {
  const { p } = makeBook()
  const proj = store.readProject(p.id)
  proj.characters[0].identity = '很长'.repeat(4000)
  store.writeProject(proj)
  const r = brief.chapterBrief(p.id, 'C1', { hook: 'h', castRefs: '沈月', settingRefs: '后库' })
  assert.ok(r.text.length < 6000, `依据文本 ${r.text.length} 字，超了`)
  assert.match(r.text, /沈月/)
})
