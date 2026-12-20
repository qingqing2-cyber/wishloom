import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'manju-functional-repair-'))
process.env.MANJU_STUDIO_HOME = sandbox
const store = await import('../core/store.js')
const { flowCall, FLOW_ACTIONS } = await import('../core/flow/bridge.js')
const { parseAgentAction, agentActionIssue } = await import('../core/agent/continuation.js')
const { speechParamsFor } = await import('../core/flow/emotion-voice.js')
const { verifiedCandidate } = await import('../core/flow/project-data.js')
const { normalizeProject } = await import('../core/cards.js')
const { renderBillionStats } = await import('../renderer/billion-ui.js')

after(() => {
  if (path.dirname(sandbox) !== path.resolve(os.tmpdir())) throw new Error('Unexpected sandbox path')
  fs.rmSync(sandbox, { recursive: true, force: true })
})

function fixture(id) {
  const project = {
    id, title: id, style: 'cel', aspectRatio: '16:9', characters: [],
    chapters: [{ id: 'C01', name: '第一章', text: '正文内容。'.repeat(60) }],
    shots: [{ id: 'S01', chapterId: 'C01', duration: 4, visualEn: 'red umbrella in a rainy city', shotSize: 'medium', refCharacters: [], lines: [{ who: '林', text: '[悲伤] 我等了很久' }], image: { versions: [], current: 0 } }],
  }
  store.writeProject(project)
  return project
}

test('project-only review, script lint, and candidate planning read stored business data', async () => {
  const project = fixture('functional-context')
  assert.equal((await flowCall('reviewShots', { projectId: project.id })).stats.shots, 1)
  assert.equal((await flowCall('lintShots', { projectId: project.id })).stats.shots, 1)
  assert.equal((await flowCall('lintScript', { projectId: project.id })).chapters, 1)
  assert.equal((await flowCall('candidatePlan', { projectId: project.id })).plans.length, 1)
  assert.equal((await flowCall('lintShots', { projectId: project.id, shots: [] })).stats.shots, 0)
  await assert.rejects(flowCall('lintShots', { projectId: 'no-such-functional-project' }))
})

test('shot lint reads lines arrays and real shot size; script lint reads generated shot content', async () => {
  const project = fixture('functional-lines')
  delete project.chapters[0].text
  project.shots[0].duration = 1
  project.shots[0].lines[0].text = '这是一句很长的台词'.repeat(20)
  store.writeProject(project)
  const result = await flowCall('lintShots', { projectId: project.id })
  assert.ok(result.issues.some((issue) => issue.message.includes('台词约需')))
  assert.ok(!result.issues.some((issue) => issue.message === '没写景别'))
  assert.equal((await flowCall('lintScript', { projectId: project.id })).ok, true)
})

test('identity import persists usable character cards, supports preview, and rejects malformed buckets', async () => {
  const project = fixture('functional-identity')
  const text = JSON.stringify({ format: 'manju-identity-library', assets: { character: [{ key: 'CH-import', name: '林', identityEn: 'short black hair, brown eyes', seed: 31, voiceId: 'voice-lin' }] } })
  const preview = await flowCall('importLibrary', { projectId: project.id, text, apply: false })
  assert.equal(preview.written, false)
  assert.equal(store.readProject(project.id).characters.length, 0)
  assert.equal((await flowCall('importLibrary', { projectId: project.id, text })).written, true)
  assert.equal((await flowCall('importLibrary', { projectId: project.id, text })).imported, 1)
  const saved = store.readProject(project.id)
  assert.equal(saved.characters.length, 1)
  assert.equal(saved.characters[0].identityEn, 'short black hair, brown eyes')
  assert.equal(saved.characters[0].voiceProfile.voice, 'voice-lin')
  const exported = JSON.parse((await flowCall('exportLibrary', { projectId: project.id })).text)
  assert.equal(exported.assets.character.length, 1)
  assert.equal((await flowCall('findVariants', { projectId: project.id, query: '林' })).matches.length, 1)
  await assert.rejects(flowCall('importLibrary', { projectId: project.id, text: '{"assets":[]}' }), /assets/)
})

test('generation log import survives reread and deduplicates repeated imports', async () => {
  const project = fixture('functional-gen-log')
  const text = JSON.stringify({ format: 'manju-gen-log', entries: [{ id: 'imported-log', file: 'imported.png', prompt: 'red umbrella', seed: 12, providerId: 'fixture' }] })
  assert.equal((await flowCall('importGenLog', { projectId: project.id, text })).imported, 1)
  assert.equal((await flowCall('importGenLog', { projectId: project.id, text })).imported, 0)
  const log = await flowCall('genLog', { projectId: project.id })
  assert.ok(log.log.entries.some((entry) => entry.id === 'imported-log' && entry.seed === 12))
  const exported = JSON.parse((await flowCall('exportGenLog', { projectId: project.id })).text)
  assert.ok(exported.entries.some((entry) => entry.id === 'imported-log'))
})

test('candidate selection checks real files and switches the actual card version', async () => {
  const project = fixture('functional-candidates')
  const root = store.projectPath(project.id)
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aO7sAAAAASUVORK5CYII=', 'base64')
  fs.writeFileSync(path.join(root, 'real.png'), png)
  fs.writeFileSync(path.join(root, 'broken.png'), 'this is not an image')
  project.shots[0].image = { current: 2, versions: [
    { n: 1, file: 'real.png', prompt: project.shots[0].visualEn, meta: { seed: 1 } },
    { n: 2, file: 'missing.png', width: 8192, height: 8192, bytes: 9000000, prompt: project.shots[0].visualEn, seed: 2 },
    { n: 3, file: 'broken.png', width: 8192, height: 8192, bytes: 9000000 },
  ] }
  store.writeProject(project)
  const real = verifiedCandidate({ file: 'real.png', width: 8192, bytes: 9000000 }, root)
  assert.equal(real.width, 1)
  assert.equal(real.bytes, png.length)
  const preview = await flowCall('pickBest', { projectId: project.id, apply: false })
  assert.equal(preview.written, false)
  assert.equal(store.readProject(project.id).shots[0].image.current, 2)
  const picked = await flowCall('pickBest', { projectId: project.id })
  assert.equal(picked.picks[0].winner.file, 'real.png')
  assert.equal(picked.changed, 1)
  assert.equal(store.readProject(project.id).shots[0].image.current, 1)
  assert.equal(picked.picks[0].ranked.filter((entry) => entry.score === 0).length, 2)
})

test('emotion track keeps all line indices and persists parameters consumed by synthesis', async () => {
  const project = fixture('functional-emotion')
  project.shots[0].lines.unshift({ who: '林', text: '' })
  project.shots[0].lines.push({ who: '月', text: '[开心] 太好了！' })
  store.writeProject(project)
  const lineIndex = store.readProject(project.id).shots[0].lines.findIndex((line) => line.text.includes('[悲伤]'))
  const preview = await flowCall('emotionTrack', { projectId: project.id, apply: false })
  assert.equal(preview.summary.cues, 2)
  assert.ok(!store.readProject(project.id).shots[0].lines[lineIndex].voiceParams)
  const applied = await flowCall('emotionTrack', { projectId: project.id })
  assert.equal(applied.appliedLines, 2)
  assert.equal(applied.track.cues[0].lineIndex, lineIndex)
  assert.ok(applied.track.cues[1].at > applied.track.cues[0].at)
  const restored = normalizeProject(JSON.parse(fs.readFileSync(path.join(store.projectPath(project.id), 'project.json'), 'utf8')))
  const line = restored.shots[0].lines[lineIndex]
  assert.equal(line.voiceParams.rate, '-12%')
  const speech = speechParamsFor(line, { baseRate: '+0%' })
  assert.equal(speech.emotion, '悲伤')
  assert.equal(speech.rate, '-12%')
  assert.equal(speech.pitch, '-10Hz')
  assert.equal(speech.text, '我等了很久')
  line.text = '新改过的台词'
  assert.equal(speechParamsFor(line).text, '新改过的台词')
})

test('style application reaches the final image request prompt and negative', async (context) => {
  const project = fixture('functional-style')
  context.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network access') })
  await flowCall('applyStyle', { projectId: project.id, params: { artStyle: 'oil painting', lighting: 'dramatic red backlight', negative: 'blue umbrella' } })
  await flowCall('applyStyle', { projectId: project.id, params: { lighting: 'dramatic red backlight' } })
  const saved = store.readProject(project.id)
  assert.equal(saved.styleHint.split('全片统一风格').length - 1, 1)
  const { generateShotImage } = await import('../core/project-flow.js')
  const result = await generateShotImage(project.id, 'S01', { dryRun: true, noRef: true })
  assert.match(result.prompt, /oil painting/)
  assert.match(result.prompt, /dramatic red backlight/)
  assert.match(result.negative, /blue umbrella/)
})

test('synthesis sends emotion rate to the configured speech provider', async (context) => {
  const cfg = store.loadConfig()
  cfg.tts.providers['functional-tts'] = { kind: 'openai-speech', baseUrl: 'http://fixture.invalid/v1', apiKey: 'fixture', defaultVoice: 'alloy', label: 'Fixture' }
  store.saveConfig(cfg)
  let sent
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(String(url), 'http://fixture.invalid/v1/audio/speech')
    sent = JSON.parse(options.body)
    return new Response(Buffer.alloc(600), { status: 200, headers: { 'Content-Type': 'audio/mpeg' } })
  })
  const { synthesize } = await import('../core/tts.js')
  const speech = speechParamsFor({ text: '[悲伤] 等你', emotion: '悲伤' }, { baseRate: '+0%' })
  await synthesize({ ...speech, provider: 'functional-tts', outPath: path.join(sandbox, 'speech.mp3') })
  assert.equal(sent.speed, 0.88)
  assert.equal(sent.input, '等你')
})

test('valid thought-only and done-only actions are not mislabeled as broken JSON', () => {
  assert.equal(parseAgentAction('{"thought":"继续读下一章"}').thought, '继续读下一章')
  assert.equal(parseAgentAction('{"done":true}').done, true)
  assert.equal(agentActionIssue('{"thought":"继续"}'), null)
  assert.equal(agentActionIssue('{"tool":"read_project","args":"bad"}').code, 'invalid_args')
  assert.equal(agentActionIssue('{"other":1}').code, 'missing_action')
  assert.equal(agentActionIssue('{"tool":').code, 'invalid_json')
  assert.equal(parseAgentAction('{"tool":"read_project","args":"bad"}'), null)
})

async function runAgentFixture(context, responses) {
  const capabilities = await import('../core/dsh-lite/index.js')
  capabilities.init(store.dataRoot())
  store.patchConfig({ agent: { autoContinue: false, nativeTools: false }, llm: {
    active: 'functional-agent', providers: { 'functional-agent': { baseUrl: 'http://fixture.invalid/v1', apiKey: 'fixture', model: 'fixture', kind: 'openai' } },
  } })
  const previousNativeTools = process.env.MANJU_NATIVE_TOOLS
  process.env.MANJU_NATIVE_TOOLS = '0'
  context.after(() => {
    if (previousNativeTools === undefined) delete process.env.MANJU_NATIVE_TOOLS
    else process.env.MANJU_NATIVE_TOOLS = previousNativeTools
  })
  const requests = []
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(String(url), 'http://fixture.invalid/v1/chat/completions')
    requests.push(JSON.parse(options.body))
    if (requests.length > responses.length) throw new Error('Unexpected extra model request')
    const response = responses[requests.length - 1]
    const content = typeof response === 'string' ? response : JSON.stringify(response)
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10 } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })
  const agent = await import('../core/agent/index.js')
  const project = store.createProject({ title: context.name, mode: 'novel' })
  const result = await agent.agentSend(project.id, '检查当前项目', { stepLimit: 24 })
  return { result, requests, state: await agent.readAgentState(project.id), projectId: project.id }
}

test('runtime corrects malformed args, executes the corrected tool, and stores diagnostics separately', async (context) => {
  const bad = '{"tool":"project_info","args":"wrong-type"}'
  const { result, requests, state, projectId } = await runAgentFixture(context, [bad, { tool: 'project_info', args: {} }, { done: true }])
  assert.equal(result.action, 'done')
  assert.equal(requests.length, 3)
  assert.ok(state.history.some((entry) => entry.tool === 'project_info' && entry.ok === true))
  assert.ok(state.history.some((entry) => entry.text?.includes('args 必须是 JSON 对象')))
  assert.equal(state.formatErrors.length, 1)
  assert.equal(state.formatErrors[0].code, 'invalid_args')
  assert.equal(store.readProject(projectId).agent.formatErrors[0].raw, bad)
  assert.ok(!state.history.some((entry) => entry.text?.includes('wrong-type')))
})

test('runtime continues past three format corrections and executes the recovered tool', async (context) => {
  const bad = '{"done":"true"}'
  const responses = [...Array(4).fill(bad), { tool: 'project_info', args: {} }, { done: true }]
  const { result, requests, state } = await runAgentFixture(context, responses)
  assert.equal(result.action, 'done')
  assert.equal(requests.length, 6)
  assert.equal(state.formatErrors.length, 4)
  assert.ok(state.formatErrors.every((entry) => entry.code === 'invalid_done'))
  assert.equal(state.history.filter((entry) => entry.text?.includes('正在第')).length, 4)
  assert.equal(state.history.filter((entry) => entry.tool).length, 1)
  assert.ok(state.history.some((entry) => entry.tool === 'project_info' && entry.ok === true))
})

test('runtime keeps correcting repeated format errors while retaining only ten diagnostics', async (context) => {
  const failures = Array.from({ length: 12 }, (_, index) => JSON.stringify({ done: 'invalid-done-' + index }))
  const { result, requests, state, projectId } = await runAgentFixture(context, [...failures, { done: true }])
  assert.equal(result.action, 'done')
  assert.equal(requests.length, 13)
  assert.equal(state.history.filter((entry) => entry.text?.includes('正在第')).length, 12)
  assert.deepEqual(state.formatErrors.map((entry) => entry.raw), failures.slice(-10))
  assert.deepEqual(store.readProject(projectId).agent.formatErrors, state.formatErrors)
  assert.ok(!state.history.some((entry) => entry.tool))
})

test('a valid thought resets consecutive format failures without executing a tool', async (context) => {
  const bad = '{"tool":"project_info","args":'
  const responses = [bad, bad, bad, { thought: '继续检查项目' }, bad, bad, bad, { done: true }]
  const { result, requests, state } = await runAgentFixture(context, responses)
  assert.equal(result.action, 'done')
  assert.equal(requests.length, 8)
  assert.equal(state.formatErrors.length, 6)
  const corrections = state.history.filter((entry) => entry.text?.includes('正在第'))
  assert.deepEqual(corrections.map((entry) => Number(entry.text.match(/正在第 (\d+) 次/)[1])), [1, 2, 3, 1, 2, 3])
  assert.ok(!state.history.some((entry) => entry.tool))
})

test('packaged CJS preload exposes the real compression statistics route to its UI', async () => {
  const calls = []
  let exposed
  const ipcRenderer = { on() {}, send() {}, removeListener() {}, invoke: async (channel, ...args) => {
    calls.push([channel, ...args])
    return { ok: true, data: channel === 'billion:stats' ? { overview: { foldsTotal: 17 }, session: {} } : {} }
  } }
  vm.runInNewContext(fs.readFileSync(new URL('../preload.cjs', import.meta.url), 'utf8'), {
    require: () => ({ ipcRenderer, contextBridge: { exposeInMainWorld: (name, api) => { exposed = api } } }),
    console, setTimeout, clearTimeout,
  })
  assert.equal(typeof exposed.billionStats, 'function')
  const target = { innerHTML: '' }
  await renderBillionStats(exposed, target)
  assert.ok(calls.some(([channel]) => channel === 'billion:stats'))
  assert.match(target.innerHTML, /data-stat="global-folds">17</)
})

test('capability summaries report actual lint errors, real nested ledgers, and empty tracks', () => {
  const source = fs.readFileSync(new URL('../renderer/app.js', import.meta.url), 'utf8')
  const begin = source.indexOf('function plainFlowResult(')
  const end = source.indexOf('async function runFlowAction(', begin)
  const format = vm.runInNewContext(source.slice(begin, end) + '\nplainFlowResult')
  assert.match(format('lintShots', { ok: false, issues: [{ message: '镜头表是空的' }] }), /镜头表是空的/)
  assert.match(format('lintScript', { ok: false, issues: [{ message: '没有章节' }] }), /没有章节/)
  assert.match(format('candidatePlan', { plans: [], summary: {} }), /没有镜头/)
  assert.match(format('emotionTrack', { track: { cues: [] }, summary: { cues: 0 } }), /没有可配音/)
  assert.match(format('genLog', { log: { entries: [{}] } }), /1 条/)
  assert.match(format('identityLibrary', { library: { assets: { character: [{}] } }, conflicts: { conflicts: [] } }), /1 个/)
  for (const action of ['importLibrary', 'importGenLog', 'pickBest', 'emotionTrack']) assert.equal(FLOW_ACTIONS.find((entry) => entry.action === action).kind, 'local-write')
})
