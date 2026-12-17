import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'

const testDir = path.dirname(fileURLToPath(import.meta.url))
const promptDir = path.resolve(testDir, '..', 'prompts')
const previousHome = process.env.MANJU_STUDIO_HOME
const previousNativeTools = process.env.MANJU_NATIVE_TOOLS
const previousPromptDir = process.env.MANJU_PROMPT_DIR
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-tomato-preset-'))
process.env.MANJU_STUDIO_HOME = home
process.env.MANJU_NATIVE_TOOLS = '1'
process.env.MANJU_PROMPT_DIR = promptDir

const caps = await import('../core/dsh-lite/index.js')
const { createProject, dataRoot, patchConfig } = await import('../core/store.js')
const agent = await import('../core/agent/index.js')
const presets = await import('../core/agent-presets.js')
const { nativeTools } = await import('../core/agent/protocol.js')
const manuscript = await import('../core/manuscript.js')
caps.init(dataRoot())
fs.mkdirSync(dataRoot(), { recursive: true })
fs.writeFileSync(path.join(dataRoot(), 'skill-scope.json'), '{}', 'utf8')
fs.writeFileSync(path.join(dataRoot(), 'skill-switch.json'), JSON.stringify({ drama: [], novel: [] }), 'utf8')

function systemOf(request) {
  return request.messages.find((message) => message.role === 'system')?.content || ''
}

async function modelServer(actionFor = () => ({ done: true, reply: 'done' }), { nativeCalls = false } = {}) {
  const requests = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', async () => {
      try {
        const request = JSON.parse(body)
        requests.push(request)
        const action = await actionFor(requests.length, request)
        const useToolCall = nativeCalls && Boolean(action.tool)
        const message = useToolCall
          ? {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: `call_${requests.length}`,
                type: 'function',
                function: { name: action.tool, arguments: JSON.stringify(action.args || {}) },
              }],
            }
          : { role: 'assistant', content: JSON.stringify(action) }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'agent-tomato-publisher-preset-test',
          object: 'chat.completion',
          choices: [{
            index: 0,
            message,
            finish_reason: useToolCall ? 'tool_calls' : 'stop',
          }],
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
    agent: { autoContinue: false, nativeTools: nativeCalls },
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

async function sendDone(project) {
  const result = await agent.agentSend(project.id, '处理当前任务', { stepLimit: 4 })
  assert.notEqual(result?.action, 'error', result?.text || 'Agent returned an error')
}

after(() => {
  if (previousHome === undefined) delete process.env.MANJU_STUDIO_HOME
  else process.env.MANJU_STUDIO_HOME = previousHome
  if (previousNativeTools === undefined) delete process.env.MANJU_NATIVE_TOOLS
  else process.env.MANJU_NATIVE_TOOLS = previousNativeTools
  if (previousPromptDir === undefined) delete process.env.MANJU_PROMPT_DIR
  else process.env.MANJU_PROMPT_DIR = previousPromptDir
  fs.rmSync(home, { recursive: true, force: true })
})

test('番茄发布单独列在小说 Agent 分区并在真实请求中与小说家隔离', async (t) => {
  assert.equal(fs.existsSync(path.join(promptDir, 'tomato-publisher-agent.md')), true)
  const novelPresets = presets.presetsFor(dataRoot(), 'novel')
  assert.deepEqual(
    novelPresets.filter((preset) => ['novelist', 'tomato-publisher'].includes(preset.id)).map((preset) => preset.id),
    ['novelist', 'tomato-publisher'],
  )
  assert.equal(presets.presetsFor(dataRoot(), 'any').some((preset) => preset.id === 'tomato-publisher'), false)

  const server = await modelServer()
  t.after(() => server.close())

  await presets.setActivePreset(dataRoot(), 'tomato-publisher')
  assert.equal(presets.promptFileForRunner(dataRoot(), 'novel'), 'tomato-publisher-agent')
  const publishProject = createProject({ title: '番茄发布预设请求验证', mode: 'novel' })
  await sendDone(publishProject)
  assert.equal(server.requests.length, 1)

  const publishRequest = server.requests[0]
  const publishSystem = systemOf(publishRequest)
  const publishToolNames = (publishRequest.tools || []).map((tool) => tool.function.name).sort()
  assert.match(publishSystem, /你是许愿台里的「番茄发布」Agent/)
  assert.match(publishSystem, /【动作协议】/)
  assert.match(publishSystem, /tomato_browser_open/)
  assert.match(publishSystem, /每次填写、点击、提交或导航后，都用 tomato_browser_read/)
  assert.doesNotMatch(publishSystem, /你是许愿台里的写作 Agent/)
  assert.doesNotMatch(publishSystem, /你要一步一步把一本小说写出来/)
  assert.deepEqual(
    publishToolNames,
    nativeTools('novel', 'tomato-publish').map((tool) => tool.function.name).sort(),
  )
  const localReadNames = [
    'project_info', 'list_chapters', 'read_chapter', 'list_characters', 'read_character',
    'list_manuscript', 'read_manuscript', 'read_blueprint', 'list_threads',
    'list_doc_entries', 'read_doc_entry', 'list_library', 'read_library_doc', 'search_library', 'tool_read',
  ]
  assert.ok(publishToolNames.some((name) => name.startsWith('tomato_browser_')))
  assert.deepEqual(publishToolNames.filter((name) => !name.startsWith('tomato_browser_')), localReadNames.sort())
  assert.match(publishSystem, /先用 project_info 和 list_manuscript/)
  assert.match(publishSystem, /nextOffset 不为 null/)
  assert.match(publishSystem, /只允许读取，不得修改本地项目/)
  assert.doesNotMatch(publishSystem, /【单章目标字数】|【派活给子任务】|【找东西】/)

  await presets.setActivePreset(dataRoot(), 'novelist')
  assert.equal(presets.promptFileForRunner(dataRoot(), 'novel'), 'novel-agent')
  const novelProject = createProject({ title: '小说家预设请求验证', mode: 'novel' })
  await sendDone(novelProject)
  assert.equal(server.requests.length, 2)

  const novelRequest = server.requests[1]
  const novelSystem = systemOf(novelRequest)
  const novelToolNames = (novelRequest.tools || []).map((tool) => tool.function.name).sort()
  assert.match(novelSystem, /你是许愿台里的写作 Agent/)
  assert.match(novelSystem, /这是小说，不是剧本/)
  assert.doesNotMatch(novelSystem, /你是许愿台里的「番茄发布」Agent/)
  assert.deepEqual(novelToolNames, nativeTools('novel').map((tool) => tool.function.name).sort())
  assert.equal(novelToolNames.some((name) => name.startsWith('tomato_browser_')), false)
})

test('番茄发布通过文本和原生工具读取本地长章，且不能改稿或切换项目', async (t) => {
  for (const nativeCalls of [false, true]) {
    await t.test(nativeCalls ? '原生工具调用' : '文本动作协议', async () => {
      process.env.MANJU_NATIVE_TOOLS = nativeCalls ? '1' : '0'
      await presets.setActivePreset(dataRoot(), 'tomato-publisher')
      patchConfig({ writing: { wordsPerChapter: 800 } })
      const project = createProject({ title: '当前本地小说读取验证', mode: 'novel' })
      const chapter = manuscript.addChapter(project.id, { name: '必须完整读取的长章' })
      const original = `本地长章首页标记\n${'雨'.repeat(9100)}\n本地长章尾页标记`
      manuscript.writeChapterText(project.id, chapter.id, original)
      const other = createProject({ title: '不可越界读取的小说', mode: 'novel' })
      const otherChapter = manuscript.addChapter(other.id, { name: '其他项目章节' })
      const otherText = `其他项目专属正文标记${'风'.repeat(900)}`
      manuscript.writeChapterText(other.id, otherChapter.id, otherText)
      const actions = [
        { tool: 'project_info', args: { projectId: other.id } },
        { tool: 'list_manuscript', args: { projectId: other.id } },
        { tool: 'read_manuscript', args: { chapter: chapter.id, offset: 0, projectId: other.id } },
        { tool: 'read_chapter', args: { chapter: chapter.id, offset: 9000, projectId: other.id } },
        { tool: 'write_manuscript', args: { chapter: chapter.id, text: '未经要求覆盖的稿件'.repeat(200) } },
        { tool: 'read_other_project', args: { project: other.id, projectId: other.id } },
      ]
      const server = await modelServer((n) => actions[n - 1] || { done: true, reply: '读取验证完成' }, { nativeCalls })
      try {
        const result = await agent.agentSend(project.id, '读取当前本地小说书名、目录和这章的完整原文，不要修改稿件。', { stepLimit: 10 })
        assert.equal(result.action, 'done', JSON.stringify(result))
        assert.equal(server.requests.length, 7)
        const messageText = (index) => server.requests[index].messages.map((message) => message.content || '').join('\n')
        assert.match(messageText(1), /当前本地小说读取验证/)
        assert.match(messageText(2), /必须完整读取的长章/)
        assert.match(messageText(3), /本地长章首页标记/)
        assert.match(messageText(3), /"nextOffset"\s*:\s*9000/)
        assert.match(messageText(4), /本地长章尾页标记/)
        assert.match(messageText(4), /"nextOffset"\s*:\s*null/)
        assert.match(messageText(5), /没有这个工具：write_manuscript/)
        assert.match(messageText(6), /没有这个工具：read_other_project/)
        assert.ok(!messageText(6).includes('其他项目专属正文标记'))
        assert.equal(manuscript.readChapterText(project.id, chapter.id), original)
        assert.equal(manuscript.readChapterText(other.id, otherChapter.id), otherText)
        if (nativeCalls) {
          assert.ok(server.requests.every((request) => request.tools.some((tool) => tool.function.name === 'read_manuscript')))
        } else {
          assert.ok(server.requests.every((request) => !request.tools?.length))
          assert.match(systemOf(server.requests[0]), /read_manuscript/)
        }
      } finally {
        await server.close()
        process.env.MANJU_NATIVE_TOOLS = '1'
      }
    })
  }
})
