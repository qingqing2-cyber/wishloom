/**
 * §7-15「候选/落盘回归」：能力层上线之后，候选模式必须一个字节都没变。
 *
 * 为什么这条要单独一个文件：它验的不是能力层自己的功能，而是**能力层没碰过的东西**。
 * 十三项能力里有 approval（会拦工具）、plan-mode（会挡写盘）、auto-review（会插话）、
 * tool-todo（会改状态），它们全都长在 `preTool`/`postTool`/`preRound`/`postRound`
 * 这些钩子上 —— 而候选模式（`ctx.candidateMode`）是 `core/agent/tools.js` 里
 * 四个工具自己的短路分支。两条路一旦互相污染，症状是「开着审批写正文，
 * 点采用之后什么都没写进去」或者「候选稿被当成已落库」，都不会报错。
 *
 * 三条用例验的东西：
 *   1. 候选模式下 write_manuscript / patch_chapter / save_blueprint / write_character
 *      四个工具都**只回 candidate、不写盘**；
 *   2. 采用之后（直接调写接口）正文真进去了，字节和候选稿完全一致；
 *   3. 十三个能力全开 + 审批把 write_manuscript 设成「每次问」，候选模式照样出候选、照样不写盘。
 *
 * 两个实现细节写在这里，免得下次又踩：
 *   · 正文不落 project.json，落 `<项目>/第N卷/Cxx 章名/正文.md`（`manuscript.readChapterText` 读它）。
 *     project.json 里的 `chapters[]` 只存卡（id/name/chars/…）。
 *   · `createProject({mode:'novel'})` 会预置一章，章名默认取项目名 —— 所以按 id 找章，别按下标。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function freshHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manju-cand-'))
  process.env.MANJU_STUDIO_HOME = dir
  patchConfig({ writing: { wordsPerChapter: 300 } })
  return dir
}

const capIndex = await import('../core/dsh-lite/index.js')
const registry = await import('../core/dsh-lite/registry.js')
const hooks = await import('../core/dsh-lite/hooks.js')
const { createProject, readProject, writeProject, patchConfig } = await import('../core/store.js')
const { toolByName } = await import('../core/agent/tools.js')
const manuscript = await import('../core/manuscript.js')

/** 正文用带空行的中文，方便验「字节完全一致」。 */
const SAMPLE = [
  '雨停在凌晨三点。',
  '',
  '林晚把伞收起来，靠在门边，看那盏还亮着的灯。',
  '「你还没走？」她说。',
  '',
  '「等你说完。」',
  '',
  ...Array.from({ length: 12 }, (_, i) => `第${i + 1}段用于验证候选正文完整写入、字符统计和原样回读，不能被系统当作短稿。`),
].join('\n\n')

async function makeNovel() {
  const p = await createProject({ title: '候选回归', mode: 'novel' })
  const ch = manuscript.addChapter(p.id, { name: '第 1 章 雨停' })
  return { pid: p.id, chapterId: ch.id }
}

/** 章节卡（不是正文）。按 id 找 —— 新项目自带一章，下标不可靠。 */
async function cardOf(pid, chapterId) {
  const p = await readProject(pid)
  const c = (p.chapters || []).find((x) => x.id === chapterId)
  assert.ok(c, `project.json 里没有 ${chapterId}`)
  return c
}

test('§7-15 候选模式下四个写工具都只回 candidate，盘上一个字都不动', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    const { pid, chapterId } = await makeNovel()

    const ctx = { projectId: pid, candidateMode: true, mode: 'novel' }
    const cardBefore = JSON.stringify(await cardOf(pid, chapterId))

    // 1) 写正文
    const wm = toolByName('write_manuscript', 'novel')
    const r1 = await wm.run(ctx, { chapter: chapterId, text: SAMPLE })
    assert.equal(r1.ok, true, r1.summary)
    assert.ok(r1.candidate, '候选模式没回 candidate，界面上就没有「采用」按钮')
    assert.equal(r1.candidate.kind, 'manuscript')
    assert.equal(r1.candidate.chapterId, chapterId)
    assert.equal(r1.candidate.text, SAMPLE, '候选稿和传进去的正文不一致')
    assert.equal(r1.candidate.chars, manuscript.countChars(SAMPLE)) // 与章节目标和章节卡字数使用同一统计口径
    assert.match(String(r1.summary), /还没落库/)

    // 2) 改章节字段
    const pc = toolByName('patch_chapter', 'novel')
    const r2 = await pc.run(ctx, { chapter: chapterId, patch: { name: '第 1 章 雨停（改）' } })
    assert.equal(r2.ok, true, r2.summary)
    assert.equal(r2.candidate.kind, 'chapter')
    assert.deepEqual(r2.candidate.patch, { name: '第 1 章 雨停（改）' })

    // 3) 写蓝图（八格必填要给全，否则先在必填校验上失败，验不到候选分支）
    const bp = toolByName('save_blueprint', 'novel')
    assert.ok(bp, '没有 save_blueprint')
    const r3 = await bp.run(ctx, {
      chapter: chapterId,
      hook: '灯还亮着，人却没走',
      keyEvents: '林晚回来发现灯亮着；两人摊牌',
      goal: '把话说开',
      conflict: '谁先开口',
      turn: '对方先承认',
      payoff: '读者松一口气',
      plant: '那把没收的伞',
      endHook: '门外又响了一声',
    })
    assert.equal(r3.ok, true, r3.summary)
    assert.equal(r3.candidate.kind, 'blueprint', `蓝图没走候选分支：${r3.summary}`)

    // 4) 改角色（角色存在 project.json 的 characters[] 里，直接塞一个进去）
    const p0 = await readProject(pid)
    p0.characters = [{ id: 'CH01', name: '林晚', desc: '', faceEn: '', lookEn: '' }]
    await writeProject(p0)
    const wc = toolByName('write_character', 'novel')
    const r4 = await wc.run(ctx, { character: '林晚', patch: { faceEn: 'pale, tired eyes' } })
    assert.equal(r4.ok, true, r4.summary)
    assert.equal(r4.candidate.kind, 'character', `角色没走候选分支：${r4.summary}`)
    assert.equal(r4.candidate.characterId, 'CH01')

    // 盘上必须和跑之前一模一样：候选模式的全部意义就在这一句
    assert.equal(
      JSON.stringify(await cardOf(pid, chapterId)),
      cardBefore,
      '候选模式把章节卡改了（name/chars 有变化）',
    )
    assert.equal(manuscript.readChapterText(pid, chapterId), '', '候选模式把正文写进盘了')
    assert.equal(manuscript.hasChapterText(pid, chapterId), false, '候选模式创建了正文文件')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('§7-15 点「采用」之后正文真落库，字节和候选稿一致', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    const { pid, chapterId } = await makeNovel()

    const ctx = { projectId: pid, candidateMode: true, mode: 'novel' }
    const wm = toolByName('write_manuscript', 'novel')
    const cand = await wm.run(ctx, { chapter: chapterId, text: SAMPLE })
    assert.equal(cand.ok, true, cand.summary)

    // 采用 = 界面直接调写接口（renderer/novel-mode.js:2769 那条旁路），
    // 不回去再跑一遍模型 —— 这里也照那条路走。
    const w = manuscript.writeChapterText(pid, chapterId, cand.candidate.text)
    // chars 是「去掉空白后的字数」（countChars），不是字符串长度 —— 别拿 .length 比
    assert.equal(w.chars, manuscript.countChars(SAMPLE))

    const body = manuscript.readChapterText(pid, chapterId)
    assert.equal(body, SAMPLE, '落库的正文和候选稿不一样（换行被吃了？）')
    assert.equal(Buffer.byteLength(body, 'utf8'), Buffer.byteLength(SAMPLE, 'utf8'), '字节数不一致')
    assert.equal((await cardOf(pid, chapterId)).chars, manuscript.countChars(SAMPLE), '字数没刷回章节卡')

    // 再走一次「非候选」模式，结果必须和候选模式采用后完全一致 —— 这就是「回归」的意思
    const direct = await wm.run({ projectId: pid, mode: 'novel' }, { chapter: chapterId, text: SAMPLE })
    assert.equal(direct.ok, true, direct.summary)
    assert.equal(direct.candidate, undefined, '非候选模式不该回 candidate')
    assert.equal(manuscript.readChapterText(pid, chapterId), SAMPLE)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('§7-15 十三项能力全开 + 审批设成每次问，候选模式照常出候选、照常不写盘', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    for (const b of registry.allBundles()) {
      if (b.removable !== false) capIndex.setEnabled(root, b.id, true)
    }
    // 最严：write_manuscript 每次都问（approval 的 extra 就是干这个的；
    // 危险片段那条规则匹配的是参数文本，写正文的参数里不会有 rm -rf）
    capIndex.setConfig(root, 'approval', { enabled: true, risky: true, extra: ['write_manuscript'], deny: [] })
    capIndex.setEnabled(root, 'plan-mode', false) // 方案模式该挡是另一条用例的事

    const { pid, chapterId } = await makeNovel()
    const cardBefore = JSON.stringify(await cardOf(pid, chapterId))

    // 钩子先跑（会要求确认），候选短路在工具内部 —— 顺序是「先钩子后工具」
    const gate = await hooks.preTool(root, {
      tool: { name: 'write_manuscript', kind: 'text' },
      args: { chapter: chapterId, text: SAMPLE },
      mustAsk: false,
      mode: 'novel',
      projectId: pid,
    })
    assert.equal(gate?.ask, true, '审批设成每次问之后没有要求确认')
    assert.match(String(gate?.reason), /确认/)

    // 人批了之后再跑工具：必须只回 candidate
    const wm = toolByName('write_manuscript', 'novel')
    const r = await wm.run({ projectId: pid, candidateMode: true, mode: 'novel' }, { chapter: chapterId, text: SAMPLE })
    assert.equal(r.ok, true, r.summary)
    assert.ok(r.candidate, '全能力开着时候选分支没走到')

    assert.equal(JSON.stringify(await cardOf(pid, chapterId)), cardBefore, '全能力开着时把候选写进盘了')
    assert.equal(manuscript.hasChapterText(pid, chapterId), false, '全能力开着时创建了正文文件')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
