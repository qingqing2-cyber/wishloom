import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { test } from 'node:test'

import { createProject, patchConfig, readProject } from '../core/store.js'
import * as manuscript from '../core/manuscript.js'
import { toolByName } from '../core/agent/tools.js'
import { generateChapterAtLeastTarget } from '../core/chapter-length.js'

async function withFixture(run) {
  const previous = process.env.MANJU_STUDIO_HOME
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-chapter-length-'))
  process.env.MANJU_STUDIO_HOME = home
  try {
    const project = createProject({ title: '章节字数兜底', mode: 'novel' })
    patchConfig({ writing: { wordsPerChapter: 800 } })
    const chapter = manuscript.addChapter(project.id, { name: '目标字数验证' })
    await run({ project, chapter, ctx: { projectId: project.id, mode: 'novel' } })
  } finally {
    if (previous === undefined) delete process.env.MANJU_STUDIO_HOME
    else process.env.MANJU_STUDIO_HOME = previous
    fs.rmSync(home, { recursive: true, force: true })
  }
}

test('章节目标取当前写作设置并用去空白字符计数', () => withFixture(() => {
  assert.equal(manuscript.targetChapterChars(), 800)
  assert.deepEqual(manuscript.validateChapterLength('甲 乙\n丙', 3), { chars: 3, target: 3, missing: 0, ok: true })
  assert.deepEqual(manuscript.validateChapterLength('甲 乙\n丙', 4), { chars: 3, target: 4, missing: 1, ok: false })
}))

test('普通小说文本线会把不达标初稿退回，达标后才交给调用方保存', async () => {
  const seen = []
  let persisted = ''
  const result = await generateChapterAtLeastTarget({
    target: 5,
    countChars: (text) => manuscript.countChars(text),
    generate: async ({ attempt, feedback }) => {
      seen.push({ attempt, feedback })
      return { text: attempt === 1 ? '甲乙' : '甲乙丙丁戊' }
    },
  })
  assert.equal(result.text, '甲乙丙丁戊')
  assert.equal(result.rewritesUsed, 1)
  assert.match(seen[1].feedback, /上一稿不合格，未保存/)
  assert.match(seen[1].feedback, /上一稿去空白后 2 字/)
  assert.doesNotMatch(seen[1].feedback, /undefined/)
  assert.match(seen[1].feedback, /还差 3 字/)
  // 生成器自己并不落盘；只有合格结果由调用方继续处理。
  persisted = result.text
  assert.equal(manuscript.countChars(persisted), 5)
})

test('普通小说文本线在重写次数耗尽时抛错，不返回可保存的正文', async () => {
  const seen = []
  await assert.rejects(generateChapterAtLeastTarget({
    target: 4,
    countChars: (text) => manuscript.countChars(text),
    maxRewrites: 2,
    generate: async ({ attempt, feedback }) => {
      seen.push({ attempt, feedback })
      return { text: '短稿' }
    },
  }), /已请求模型 3 次.*目标至少 4 字.*拒绝保存/)
  assert.equal(seen.length, 3)
  assert.match(seen[2].feedback, /第 2 次退回/)
})

test('Agent write_manuscript 拒绝不足目标的正文，且正式与候选模式都不落库', () => withFixture(async ({ project, chapter, ctx }) => {
  const tool = toolByName('write_manuscript', 'novel')
  assert.ok(tool)
  const original = '旧稿必须保持不变。'
  manuscript.writeChapterText(project.id, chapter.id, original)
  for (const candidateMode of [false, true]) {
    const result = await tool.run({ ...ctx, candidateMode }, { chapter: chapter.id, text: '短稿'.repeat(100) })
    assert.equal(result.ok, false)
    assert.match(result.summary, /当前 200 字.*目标至少 800 字.*还差 600 字/)
    assert.equal(result.candidate, undefined)
    assert.equal(manuscript.readChapterText(project.id, chapter.id), original)
  }
  assert.equal(readProject(project.id).chapters.find((row) => row.id === chapter.id).chars, manuscript.countChars(original))
}))

test('Agent write_manuscript 在正好达到目标和超过目标时都允许落库', () => withFixture(async ({ project, chapter, ctx }) => {
  const tool = toolByName('write_manuscript', 'novel')
  const exact = '甲'.repeat(800)
  const result = await tool.run(ctx, { chapter: chapter.id, text: exact })
  assert.equal(result.ok, true, result.summary)
  assert.equal(manuscript.countChars(manuscript.readChapterText(project.id, chapter.id)), 800)

  const longer = '乙'.repeat(900)
  const next = await tool.run(ctx, { chapter: chapter.id, text: longer })
  assert.equal(next.ok, true, next.summary)
  assert.equal(manuscript.countChars(manuscript.readChapterText(project.id, chapter.id)), 900)
}))

test('模型章节文本线的初稿和两种返修都接入同一字数兜底', () => {
  const source = fs.readFileSync(new URL('../core/novel-line.js', import.meta.url), 'utf8')
  assert.equal((source.match(/const r = await onceChapterAtLeastTarget\(projectId,/g) || []).length, 3)
  // 三处落盘统一进 writeWithDeslop（内部落盘 + 机检 + 字数校验后才写回），字数保护不放松
  assert.equal((source.match(/await writeWithDeslop\(projectId, chapterId,/g) || []).length, 3)
  assert.ok(source.includes('validateChapterLength(nextText, target).ok'), '回炉落盘前必须校验字数达标')
})

test('章节候选采用走受控 IPC；手工编辑保存不触发模型下限', () => withFixture(async ({ chapter }) => {
  const source = fs.readFileSync(new URL('../main.js', import.meta.url), 'utf8')
  const start = source.indexOf("handle('manuscript:write'")
  const end = source.indexOf("\nhandle('manuscript:addChapter'", start)
  assert.ok(start >= 0 && end > start)

  const handlers = {}
  const writes = []
  vm.runInNewContext(source.slice(start, end), {
    handle: (name, fn) => { handlers[name] = fn },
    manuscript: {
      assertChapterLength: (text) => manuscript.assertChapterLength(text),
      writeChapterText: (...args) => { writes.push(args); return { chars: manuscript.countChars(args[2]) } },
    },
  })
  await assert.rejects(handlers['manuscript:write']('book', chapter.id, '短稿', { enforceTarget: true }), /目标至少 800 字/)
  assert.equal(writes.length, 0, '模型候选不足时，writeChapterText 还没运行')

  await handlers['manuscript:write']('book', chapter.id, '人工短稿')
  assert.equal(writes.length, 1, '常规手工保存不受目标字数限制')
  const renderer = fs.readFileSync(new URL('../renderer/novel-mode.js', import.meta.url), 'utf8')
  assert.match(renderer, /api\.manuscriptWrite\(state\.projectId,\s*cand\.chapterId,\s*cand\.text,\s*\{\s*enforceTarget:\s*cand\.kind === 'manuscript'\s*\}\)/)

  const calls = []
  let api
  const preload = fs.readFileSync(new URL('../preload.cjs', import.meta.url), 'utf8')
  vm.runInNewContext(preload, {
    require: () => ({
      contextBridge: { exposeInMainWorld: (_name, value) => { api = value } },
      ipcRenderer: { on() {}, invoke: (...args) => { calls.push(args); return Promise.resolve({ ok: true }) } },
    }),
  })
  await api.manuscriptWrite('book', chapter.id, '候选稿', { enforceTarget: true })
  assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), [
    'manuscript:write', 'book', chapter.id, '候选稿', { enforceTarget: true },
  ])
}))
