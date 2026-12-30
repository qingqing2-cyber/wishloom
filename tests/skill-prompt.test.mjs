import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const previousHome = process.env.MANJU_STUDIO_HOME
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-skill-prompt-'))
process.env.MANJU_STUDIO_HOME = home

const { buildSkillPrompt } = await import('../core/agent/skill-prompt.js')
const { dataRoot } = await import('../core/store.js')
const skills = await import('../core/agent/skills.js')

function writeSkill(mode, dir, { displayName, description, body = '' }) {
  const parent = path.join(home, 'plugins', mode === 'novel' ? 'skill-novel' : 'skill')
  const file = path.join(parent, dir, 'SKILL.md')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(
    file,
    `---\nname: ${displayName}\ndescription: |\n  ${description}\n---\n${body}`,
    'utf8',
  )
}

function writeJson(name, value) {
  fs.writeFileSync(path.join(dataRoot(), name), JSON.stringify(value, null, 2), 'utf8')
}

function metadataOf(text) {
  for (let start = text.indexOf('['); start >= 0; start = text.indexOf('[', start + 1)) {
    for (let end = text.indexOf(']', start); end >= 0; end = text.indexOf(']', end + 1)) {
      try {
        const value = JSON.parse(text.slice(start, end + 1))
        if (Array.isArray(value) && value.every((row) => row && typeof row === 'object' && 'displayName' in row)) {
          return value
        }
      } catch { /* Keep looking: rules may contain brackets that are not metadata. */ }
    }
  }
  assert.fail('ready prompt must contain metadata as a valid JSON array')
}

function includesMetadata(text, expected) {
  const row = metadataOf(text).find((skill) => skill.name === expected.name)
  assert.deepEqual(row, expected)
}

fs.mkdirSync(dataRoot(), { recursive: true })
writeSkill('drama', 'drama-dir-slug', {
  displayName: '分镜展示名',
  description: 'SHORT_DRAMA_DESCRIPTION_BEGIN 长描述中段保留。SHORT_DRAMA_DESCRIPTION_TAIL',
  body: 'PRIVATE_DRAMA_BODY_SENTINEL',
})
writeSkill('drama', 'shared-dir-slug', {
  displayName: '通用工具展示名',
  description: 'COMMON_DESCRIPTION_TAIL',
  body: 'PRIVATE_COMMON_BODY_SENTINEL',
})
writeSkill('drama', 'disabled-dir-slug', {
  displayName: '停用技能展示名',
  description: 'DISABLED_DESCRIPTION_TAIL',
})
writeSkill('novel', 'novel-dir-slug', {
  displayName: '小说技能展示名',
  description: 'NOVEL_DESCRIPTION_TAIL',
  body: 'PRIVATE_NOVEL_BODY_SENTINEL',
})
writeJson('skill-scope.json', {
  'drama-dir-slug': 'drama',
  'shared-dir-slug': 'common',
  'disabled-dir-slug': 'drama',
  'novel-dir-slug': 'novel',
})
writeJson('skill-switch.json', { drama: ['disabled-dir-slug'], novel: [] })

after(() => {
  if (previousHome === undefined) delete process.env.MANJU_STUDIO_HOME
  else process.env.MANJU_STUDIO_HOME = previousHome
  fs.rmSync(home, { recursive: true, force: true })
})

test('auto-discovery metadata keeps directory IDs, full descriptions, scopes and mode isolation', async () => {
  const drama = await buildSkillPrompt('drama')
  const novel = await buildSkillPrompt('novel')
  const dramaSkills = await skills.listSkills('drama')
  const novelSkills = await skills.listSkills('novel')

  assert.equal(drama.status, 'ready')
  assert.equal(drama.count, dramaSkills.filter((skill) => skill.enabled !== false).length)
  assert.equal(novel.status, 'ready')
  assert.equal(novel.count, novelSkills.filter((skill) => skill.enabled !== false).length)

  assert.match(drama.text, /【Skill 自动发现与使用】/)
  // 2026-12-24 起目录里多带 category / priority 两个字段（界面分区 + 同类默认先用谁）。
  includesMetadata(drama.text, {
    name: 'drama-dir-slug',
    displayName: '分镜展示名',
    description: 'SHORT_DRAMA_DESCRIPTION_BEGIN 长描述中段保留。SHORT_DRAMA_DESCRIPTION_TAIL',
    scope: 'drama',
    category: 'other',
    priority: 0,
  })
  includesMetadata(drama.text, {
    name: 'shared-dir-slug',
    displayName: '通用工具展示名',
    description: 'COMMON_DESCRIPTION_TAIL',
    scope: 'common',
    category: 'other',
    priority: 0,
  })
  assert.doesNotMatch(drama.text, /disabled-dir-slug|停用技能展示名|DISABLED_DESCRIPTION_TAIL/)
  assert.doesNotMatch(drama.text, /novel-dir-slug|小说技能展示名|NOVEL_DESCRIPTION_TAIL/)
  assert.doesNotMatch(drama.text, /PRIVATE_DRAMA_BODY_SENTINEL|PRIVATE_COMMON_BODY_SENTINEL/)

  includesMetadata(novel.text, {
    name: 'novel-dir-slug',
    displayName: '小说技能展示名',
    description: 'NOVEL_DESCRIPTION_TAIL',
    scope: 'novel',
    category: 'other',
    priority: 0,
  })
  includesMetadata(novel.text, {
    name: 'shared-dir-slug',
    displayName: '通用工具展示名',
    description: 'COMMON_DESCRIPTION_TAIL',
    scope: 'common',
    category: 'other',
    priority: 0,
  })
  // 分区规则要写进提示词：默认先用同区排最前的，但适用的有几个读几个，不能限制成只读一个
  assert.match(novel.text, /同类里已按优先级排好/)
  assert.match(novel.text, /不要只读一个|不能只读一个/)
  assert.doesNotMatch(novel.text, /只取排在最前的那一个/)
  assert.doesNotMatch(novel.text, /drama-dir-slug|分镜展示名|SHORT_DRAMA_DESCRIPTION_TAIL/)
  assert.doesNotMatch(novel.text, /PRIVATE_NOVEL_BODY_SENTINEL/)
})

test('prompt rules require proactive read_skill without treating directories as body', async () => {
  const { text } = await buildSkillPrompt('drama', {
    loadSkills: async () => [{
      dir: 'rule-check-dir',
      name: 'Rule check',
      description: 'RULE_CHECK_DESCRIPTION',
      scope: 'drama',
      enabled: true,
    }],
  })

  assert.match(text, /不.*等用户提醒|不要等用户提醒/)
  assert.match(text, /read_skill/)
  assert.match(text, /元数据/)
  assert.match(text, /list_skills/)
  assert.match(text, /正文/)
  assert.match(text, /附件|file/)
  assert.match(text, /压缩|上下文/)
  assert.match(text, /不要.*无关|不要.*硬套/)
})

test('empty and unavailable discovery states are explicit and have zero skills', async () => {
  const empty = await buildSkillPrompt('drama', { loadSkills: async () => [] })
  assert.deepEqual({ status: empty.status, count: empty.count }, { status: 'empty', count: 0 })
  assert.match(empty.text, /【Skill 自动发现与使用】/)
  assert.match(empty.text, /没有已启用的 Skill/)

  const unavailable = await buildSkillPrompt('novel', {
    loadSkills: async () => { throw new Error('fixture scan failure') },
  })
  assert.deepEqual({ status: unavailable.status, count: unavailable.count }, { status: 'unavailable', count: 0 })
  assert.match(unavailable.text, /【Skill 自动发现与使用】/)
  assert.match(unavailable.text, /Skill.*不可用|读取失败/)
})
