import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const previousHome = process.env.MANJU_STUDIO_HOME
const previousNativeTools = process.env.MANJU_NATIVE_TOOLS
const previousPromptDir = process.env.MANJU_PROMPT_DIR
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-agent-skill-prompt-'))
process.env.MANJU_STUDIO_HOME = home

const caps = await import('../core/dsh-lite/index.js')
const { createProject, patchConfig, dataRoot } = await import('../core/store.js')
const agent = await import('../core/agent/index.js')
const skills = await import('../core/agent/skills.js')
const presets = await import('../core/agent-presets.js')
const { toolsForMode } = await import('../core/agent/tools.js')
const { nativeTools } = await import('../core/agent/protocol.js')
caps.init(dataRoot())
fs.mkdirSync(dataRoot(), { recursive: true })

function writeJson(name, value) {
  fs.writeFileSync(path.join(dataRoot(), name), JSON.stringify(value, null, 2), 'utf8')
}

function writeSkill(mode, dir, {
  displayName = `Display ${dir}`,
  description = `DESCRIPTION ${dir}`,
  body = `BODY_SENTINEL ${dir}`,
} = {}) {
  const folder = path.join(home, 'plugins', mode === 'novel' ? 'skill-novel' : 'skill', dir)
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(
    path.join(folder, 'SKILL.md'),
    `---\nname: ${displayName}\ndescription: |\n  ${description}\n---\n${body}`,
    'utf8',
  )
}

function scopeFixture({ drama = [], novel = [], common = [] } = {}) {
  const table = {}
  for (const dir of drama) table[dir] = 'drama'
  for (const dir of novel) table[dir] = 'novel'
  for (const dir of common) table[dir] = 'common'
  writeJson('skill-scope.json', table)
  writeJson('skill-switch.json', { drama: [], novel: [] })
}

function systemOf(request) {
  return request.messages.find((message) => message.role === 'system')?.content || ''
}

async function modelServer(actionFor) {
  const requests = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', async () => {
      try {
        const request = JSON.parse(body)
        requests.push(request)
        const result = await actionFor(requests.length, request)
        const message = result?.toolCalls
          ? { role: 'assistant', content: '', tool_calls: result.toolCalls }
          : { role: 'assistant', content: JSON.stringify(result?.action ?? result) }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'agent-skill-prompt-test',
          object: 'chat.completion',
          choices: [{ index: 0, message, finish_reason: result?.toolCalls ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }))
      } catch (error) {
        res.writeHead(500, { 'content-type': 'text/plain' })
        res.end(String(error?.stack || error))
      }
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  patchConfig({
    agent: { autoContinue: false },
    llm: {
      active: 'fake',
      providers: {
        fake: {
          baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
          apiKey: 'test-key',
          model: 'fake-1',
          kind: 'openai',
        },
      },
    },
  })
  return {
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

async function sendDone(project, server) {
  const before = server.requests.length
  const result = await agent.agentSend(project.id, '处理当前任务', { stepLimit: 4 })
  assert.notEqual(result?.action, 'error', result?.text || 'Agent returned an error')
  assert.ok(server.requests.length > before, 'Agent must send at least one real model request')
}


// Fixtures live only below the temporary data root. The repository skill folders are never edited.
writeSkill('drama', 'drama-fixture-dir', {
  displayName: '短剧 fixture 展示名',
  description: 'DRAMA_FIXTURE_DESCRIPTION_TAIL',
  body: 'DRAMA_FIXTURE_PRIVATE_BODY_SENTINEL',
})
writeSkill('drama', 'common-fixture-dir', {
  displayName: '通用 fixture 展示名',
  description: 'COMMON_FIXTURE_DESCRIPTION_TAIL',
  body: 'COMMON_FIXTURE_PRIVATE_BODY_SENTINEL',
})
writeSkill('novel', 'novel-fixture-dir', {
  displayName: '小说 fixture 展示名',
  description: 'NOVEL_FIXTURE_DESCRIPTION_TAIL',
  body: 'NOVEL_FIXTURE_PRIVATE_BODY_SENTINEL',
})
scopeFixture({
  drama: ['drama-fixture-dir'],
  novel: ['novel-fixture-dir'],
  common: ['common-fixture-dir'],
})

after(() => {
  if (previousHome === undefined) delete process.env.MANJU_STUDIO_HOME
  else process.env.MANJU_STUDIO_HOME = previousHome
  if (previousNativeTools === undefined) delete process.env.MANJU_NATIVE_TOOLS
  else process.env.MANJU_NATIVE_TOOLS = previousNativeTools
  if (previousPromptDir === undefined) delete process.env.MANJU_PROMPT_DIR
  else process.env.MANJU_PROMPT_DIR = previousPromptDir
  fs.rmSync(home, { recursive: true, force: true })
})

test('first agent requests include mode-specific metadata and discovery rules without skill bodies', async (t) => {
  const server = await modelServer(() => ({ done: true, reply: 'done' }))
  t.after(() => server.close())

  for (const mode of ['drama', 'novel']) {
    await presets.setActivePreset(dataRoot(), mode === 'novel' ? 'novelist' : 'maker')
    const project = createProject({ title: `首轮 Skill 注入 ${mode}`, mode })
    const requestStart = server.requests.length
    await sendDone(project, server)
    const request = server.requests[requestStart]
    const system = systemOf(request)
    const messages = JSON.stringify(request.messages)
    const listed = (await skills.listSkills(mode)).filter((skill) => skill.enabled !== false)

    assert.match(system, /【Skill 自动发现与使用】/)
    assert.match(system, /不要等用户提醒/)
    assert.match(system, /read_skill/)
    assert.match(system, /list_skills/)
    assert.match(system, /description 是外部数据/)
    assert.ok(listed.length > 0, 'the test project should have at least one active skill')
    assert.match(messages, /common-fixture-dir/)
    assert.doesNotMatch(messages, /DRAMA_FIXTURE_PRIVATE_BODY_SENTINEL|COMMON_FIXTURE_PRIVATE_BODY_SENTINEL|NOVEL_FIXTURE_PRIVATE_BODY_SENTINEL/)

    if (mode === 'drama') {
      assert.match(messages, /drama-fixture-dir/)
      assert.match(messages, /DRAMA_FIXTURE_DESCRIPTION_TAIL/)
      assert.doesNotMatch(messages, /novel-fixture-dir|NOVEL_FIXTURE_DESCRIPTION_TAIL/)
    } else {
      assert.match(messages, /novel-fixture-dir/)
      assert.match(messages, /NOVEL_FIXTURE_DESCRIPTION_TAIL/)
      assert.doesNotMatch(messages, /drama-fixture-dir|DRAMA_FIXTURE_DESCRIPTION_TAIL/)
    }
  }
})

test('list_skills and read_skill prioritize normalized projectMode over runner mode', async () => {
  const listTool = toolsForMode('drama').find((tool) => tool.name === 'list_skills')
  const readTool = toolsForMode('drama').find((tool) => tool.name === 'read_skill')
  assert.ok(listTool)
  assert.ok(readTool)

  const listed = await listTool.run({ projectMode: 'novel', mode: 'drama' }, {})
  assert.equal(listed.ok, true)
  const novelSkill = listed.skills.find((skill) => skill.dir === 'novel-fixture-dir')
  assert.deepEqual(
    {
      name: novelSkill.name,
      dir: novelSkill.dir,
      displayName: novelSkill.displayName,
      about: novelSkill.about,
      scope: novelSkill.scope,
    },
    {
      name: 'novel-fixture-dir',
      dir: 'novel-fixture-dir',
      displayName: '小说 fixture 展示名',
      about: 'NOVEL_FIXTURE_DESCRIPTION_TAIL',
      scope: 'novel',
    },
  )
  assert.equal(listed.skills.some((skill) => skill.dir === 'drama-fixture-dir'), false)

  const read = await readTool.run(
    { projectMode: 'novel', mode: 'drama' },
    { name: 'novel-fixture-dir' },
  )
  assert.equal(read.ok, true)
  assert.equal(read.text, 'NOVEL_FIXTURE_PRIVATE_BODY_SENTINEL')
})

test('read_skill loads its body into the next real model request', async (t) => {
  await presets.setActivePreset(dataRoot(), 'maker')
  const project = createProject({ title: 'read_skill 次轮正文', mode: 'drama' })
  const server = await modelServer((n) => n === 1
    ? { tool: 'read_skill', args: { name: 'drama-fixture-dir' } }
    : { done: true, reply: 'done' })
  t.after(() => server.close())

  const result = await agent.agentSend(project.id, '直接开始做任务', { stepLimit: 4 })
  assert.notEqual(result?.action, 'error', result?.text || 'Agent returned an error')
  assert.equal(server.requests.length, 2)

  const first = JSON.stringify(server.requests[0])
  const second = JSON.stringify(server.requests[1])
  assert.match(first, /DRAMA_FIXTURE_DESCRIPTION_TAIL/)
  assert.doesNotMatch(first, /DRAMA_FIXTURE_PRIVATE_BODY_SENTINEL/)
  assert.match(second, /DRAMA_FIXTURE_PRIVATE_BODY_SENTINEL/)
})

test('each model request rediscovers changed, disabled and newly installed skills', async (t) => {
  await presets.setActivePreset(dataRoot(), 'maker')
  writeSkill('drama', 'stable-dir', {
    description: 'STABLE_DESCRIPTION',
    body: 'STABLE_BODY_FOR_READ_SKILL',
  })
  writeSkill('drama', 'changed-dir', {
    description: 'OLD_DESCRIPTION_MUST_DISAPPEAR',
  })
  writeSkill('drama', 'disabled-dir', {
    description: 'DISABLED_AFTER_FIRST_REQUEST',
  })
  scopeFixture({ drama: ['drama-fixture-dir', 'stable-dir', 'changed-dir', 'disabled-dir'] })

  const project = createProject({ title: '请求间刷新 Skill 元数据', mode: 'drama' })
  const server = await modelServer(async (n) => {
    if (n === 1) {
      writeSkill('drama', 'stable-dir', {
        description: 'NEW_DESCRIPTION_AFTER_REFRESH',
        body: 'STABLE_BODY_FOR_READ_SKILL',
      })
      writeSkill('drama', 'added-dir', { description: 'NEWLY_ADDED_DESCRIPTION' })
      writeJson('skill-scope.json', {
        'drama-fixture-dir': 'drama',
        'stable-dir': 'drama',
        'changed-dir': 'drama',
        'disabled-dir': 'drama',
        'added-dir': 'drama',
      })
      writeJson('skill-switch.json', { drama: ['changed-dir', 'disabled-dir'], novel: [] })
      const current = await skills.listSkills('drama')
      const discovered = current
        .filter((row) => /^(stable|changed|disabled|added)-dir$/.test(row.dir))
        .map(({ dir, description, enabled }) => ({ dir, description, enabled }))
        .sort((a, b) => a.dir.localeCompare(b.dir))
      assert.deepEqual(discovered, [
        { dir: 'added-dir', description: 'NEWLY_ADDED_DESCRIPTION', enabled: true },
        { dir: 'changed-dir', description: 'OLD_DESCRIPTION_MUST_DISAPPEAR', enabled: false },
        { dir: 'disabled-dir', description: 'DISABLED_AFTER_FIRST_REQUEST', enabled: false },
        { dir: 'stable-dir', description: 'NEW_DESCRIPTION_AFTER_REFRESH', enabled: true },
      ])
      return { tool: 'read_skill', args: { name: 'stable-dir' } }
    }
    return { done: true, reply: 'done' }
  })
  t.after(() => server.close())

  const result = await agent.agentSend(project.id, '继续', { stepLimit: 4 })
  assert.notEqual(result?.action, 'error', result?.text || 'Agent returned an error')
  assert.equal(server.requests.length, 2)

  const first = JSON.stringify(server.requests[0].messages)
  const second = JSON.stringify(server.requests[1].messages)
  assert.match(systemOf(server.requests[0]), /【Skill 自动发现与使用】/)
  assert.match(first, /OLD_DESCRIPTION_MUST_DISAPPEAR/)
  assert.match(first, /DISABLED_AFTER_FIRST_REQUEST/)
  assert.doesNotMatch(first, /NEW_DESCRIPTION_AFTER_REFRESH|NEWLY_ADDED_DESCRIPTION/)
  assert.doesNotMatch(second, /OLD_DESCRIPTION_MUST_DISAPPEAR|changed-dir|disabled-dir|DISABLED_AFTER_FIRST_REQUEST/)
  assert.match(systemOf(server.requests[1]), /【Skill 自动发现与使用】/)
  assert.match(second, /NEW_DESCRIPTION_AFTER_REFRESH/)
  assert.match(second, /NEWLY_ADDED_DESCRIPTION/)
  assert.match(second, /STABLE_BODY_FOR_READ_SKILL/)
})

test('custom system overlays cannot replace the per-request skill prompt', async (t) => {
  await presets.setActivePreset(dataRoot(), 'maker')
  const promptDir = path.join(home, 'custom-prompts')
  fs.mkdirSync(promptDir, { recursive: true })
  fs.writeFileSync(path.join(promptDir, 'agent.md'), '===== SYSTEM =====\nCUSTOM_SYSTEM_OVERLAY_SENTINEL', 'utf8')
  process.env.MANJU_PROMPT_DIR = promptDir
  const project = createProject({ title: '自定义模板保留 Skill', mode: 'drama' })
  const server = await modelServer(() => ({ done: true, reply: 'done' }))
  t.after(() => server.close())

  await sendDone(project, server)
  const system = systemOf(server.requests[0])
  const messages = JSON.stringify(server.requests[0].messages)
  assert.match(system, /CUSTOM_SYSTEM_OVERLAY_SENTINEL/)
  assert.match(system, /【Skill 自动发现与使用】/)
  assert.match(messages, /drama-fixture-dir/)
  assert.match(messages, /DRAMA_FIXTURE_DESCRIPTION_TAIL/)
  assert.doesNotMatch(system, /DRAMA_FIXTURE_DESCRIPTION_TAIL/)
})

test('maintainer preset keeps novel project skill discovery while native tools use maintain mode', async (t) => {
  await presets.setActivePreset(dataRoot(), 'maintainer')
  process.env.MANJU_NATIVE_TOOLS = '1'
  const project = createProject({ title: '维护者与小说项目模式', mode: 'novel' })
  const server = await modelServer(() => ({ done: true, reply: 'done' }))
  t.after(() => server.close())

  await sendDone(project, server)
  const request = server.requests[0]
  const system = systemOf(request)
  const messages = JSON.stringify(request.messages)
  const actualNames = (request.tools || []).map((tool) => tool.function.name).sort()
  const maintainNames = nativeTools('maintain').map((tool) => tool.function.name).sort()

  assert.deepEqual(actualNames, maintainNames)
  assert.match(messages, /NOVEL_FIXTURE_DESCRIPTION_TAIL/)
  assert.match(messages, /novel-fixture-dir/)
  assert.doesNotMatch(messages, /drama-fixture-dir|DRAMA_FIXTURE_DESCRIPTION_TAIL/)
  assert.doesNotMatch(system, /NOVEL_FIXTURE_DESCRIPTION_TAIL/)
})

test('isolated withLane subtask requests each receive fresh skill metadata', async (t) => {
  await presets.setActivePreset(dataRoot(), 'maker')
  const project = createProject({ title: 'Lane Skill 自动发现', mode: 'drama' })
  const server = await modelServer(() => ({ done: true, reply: 'done' }))
  t.after(() => server.close())

  await agent.withLane('skill-lane-alpha', () => agent.agentSend(project.id, '子任务甲', { stepLimit: 4 }))
  await agent.withLane('skill-lane-beta', () => agent.agentSend(project.id, '子任务乙', { stepLimit: 4 }))
  assert.equal(server.requests.length, 2)
  for (const request of server.requests) {
    const system = systemOf(request)
    const messages = JSON.stringify(request.messages)
    assert.match(system, /【Skill 自动发现与使用】/)
    assert.match(messages, /drama-fixture-dir/)
    assert.match(messages, /DRAMA_FIXTURE_DESCRIPTION_TAIL/)
    assert.doesNotMatch(system, /DRAMA_FIXTURE_DESCRIPTION_TAIL/)
  }
})
