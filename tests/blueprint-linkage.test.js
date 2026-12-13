import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { chapterIdForOutline } from '../renderer/chapter-identity.js'
import { init as initCapabilities } from '../core/dsh-lite/index.js'
import { createProject, readProject } from '../core/store.js'
import * as blueprint from '../core/blueprint.js'
import * as manuscript from '../core/manuscript.js'
import { toolByName } from '../core/agent/tools.js'

const screenshotChapter = {
  id: 'CH562042',
  title: '第一千零二十五章 签了就是（卷四·剧情5·清算·灵气复苏第十七月）',
}
const screenshotChapterCard = { id: 'C1258', name: '第一千零二十五章 签了就是' }

test('章纲标题带卷纲/剧情后缀时仍映射到对应章节 ID', () => {
  assert.equal(chapterIdForOutline(screenshotChapter, [screenshotChapterCard]), 'C1258')
})

test('优先使用章纲 front matter 中明确的章节关联', () => {
  assert.equal(
    chapterIdForOutline({ ...screenshotChapter, chapter: 'C1258' }, [screenshotChapterCard]),
    'C1258',
  )
})

test('章节序号对应多个候选时不猜 ID', () => {
  const chapters = [
    { id: 'C02A', name: '第二章 甲' },
    { id: 'C02B', name: '第二章 乙' },
  ]
  assert.equal(chapterIdForOutline({ title: '第二章（卷一·剧情）' }, chapters), '')
})

test('全书蓝图统计只计入真实章节 ID，并单独报告孤立记录', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'manju-blueprint-'))
  const previousHome = process.env.MANJU_STUDIO_HOME
  process.env.MANJU_STUDIO_HOME = root
  try {
    initCapabilities(root)
    const project = await createProject({ title: '蓝图统计回归', mode: 'novel' })
    const chapter = manuscript.addChapter(project.id, { name: '第二章 材料' })
    const chapters = (await readProject(project.id)).chapters || []

    blueprint.patchBlueprint(project.id, chapter.id, {
      role: '推进',
      hook: '门外传来敲门声。',
    })
    blueprint.patchBlueprint(project.id, 'ORPHAN-CHAPTER-KEY', {
      hook: '这条记录没有对应章节。',
    })

    const readBlueprint = toolByName('read_blueprint', 'novel')
    const result = await readBlueprint.run({ projectId: project.id, mode: 'novel' }, {})

    assert.equal(result.ok, true, result.summary)
    assert.equal(result.chapterCount, chapters.length)
    assert.equal(result.blueprintCount, 1)
    assert.equal(result.completeCount, 0)
    assert.equal(result.missingCount, chapters.length - 1)
    assert.equal(result.incompleteCount, 1)
    assert.equal(result.orphanCount, 1)
    assert.deepEqual(result.orphanIds, ['ORPHAN-CHAPTER-KEY'])
    assert.match(result.summary, /1 章有蓝图/)
    assert.match(result.summary, /1 条蓝图记录未对应章节/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    if (previousHome === undefined) delete process.env.MANJU_STUDIO_HOME
    else process.env.MANJU_STUDIO_HOME = previousHome
  }
})
