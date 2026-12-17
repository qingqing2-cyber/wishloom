import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

test('read_skill loads contained reference files and keeps novel skills isolated', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-reference-read-'))
  const priorHome = process.env.MANJU_STUDIO_HOME
  process.env.MANJU_STUDIO_HOME = home

  try {
    const skills = await import('../core/agent/skills.js')
    const source = fs.readFileSync(
      path.resolve('skills-novel/expand/references/pov-guide.md'),
      'utf8',
    )

    const reference = await skills.readSkill('expand', {
      mode: 'novel',
      file: 'references/pov-guide.md',
    })
    assert.equal(reference.file, 'references/pov-guide.md')
    assert.equal(reference.text, source)
    assert.equal(reference.truncated, false)

    const { toolsForMode } = await import('../core/agent/tools.js')
    const readTool = toolsForMode('novel').find((tool) => tool.name === 'read_skill')
    assert.ok(readTool, 'novel Agent must expose read_skill')
    const toolResult = await readTool.run(
      { projectMode: 'novel', mode: 'novel' },
      { name: 'expand', file: 'references/pov-guide.md' },
    )
    assert.equal(toolResult.ok, true)
    assert.equal(toolResult.file, 'references/pov-guide.md')
    assert.equal(toolResult.text, source)

    const main = await skills.readSkill('expand', { mode: 'novel' })
    assert.equal(main.file, 'SKILL.md')
    assert.match(main.text, /许愿台小说模式适配/)
    assert.doesNotMatch(main.text, /^---\s*\nname: expand/m)

    await assert.rejects(
      skills.readSkill('expand', { mode: 'novel', file: '../core/agent/skills.js' }),
      /不能包含空目录、\.|skill 附件路径必须是非空的相对路径/,
    )
    await assert.rejects(
      skills.readSkill('expand', { mode: 'drama', file: 'references/pov-guide.md' }),
      /没有这个 skill/,
    )
  } finally {
    if (priorHome === undefined) delete process.env.MANJU_STUDIO_HOME
    else process.env.MANJU_STUDIO_HOME = priorHome
    fs.rmSync(home, { recursive: true, force: true })
  }
})
