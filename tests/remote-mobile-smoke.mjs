/**
 * 手机端 PWA 真浏览器冒烟（2026-12-20，M2 验收用；文件名不带 .test. 不进 npm test）。
 *
 * 做法：用 core/remote 的模块起一个「假电脑」网关（callChannel 用假数据，记录每次调用），
 * 无头 Chrome + CDP 以手机视口（390×844）打开 http://127.0.0.1:<port>/#pair=<配对码>：
 *   扫码自动配对 → 选项目 → 对话（发消息 / 实时过程 / 待确认卡片点同意）→
 *   小说（书架 / 章节读改写 / 大纲设定）→ 短剧（列表 / 章节 / 镜头 / 图片签名加载）→ 我的。
 * 同时把每一步截图存到临时目录，方便人工看一眼排版。
 *
 * 用法：node tests/remote-mobile-smoke.mjs
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

import { createRemoteStore } from '../core/remote/store.js'
import { createEventHub } from '../core/remote/hub.js'
import { createMediaService } from '../core/remote/media.js'
import { createRemoteServer } from '../core/remote/server.js'
import { createRelayClient } from '../core/remote/relay-client.js'
import { createRelayServer } from '../server/relay.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find((f) => fs.existsSync(f))
if (!CHROME) {
  console.log('SKIP: 没找到 Chrome / Edge')
  process.exit(0)
}

const PNG_1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-mobile-smoke-'))
const dataDir = path.join(tmp, 'data')
const shots = path.join(tmp, 'shots')
fs.mkdirSync(path.join(dataDir, 'projects', 'p-drama', 'images'), { recursive: true })
fs.mkdirSync(path.join(dataDir, 'projects', 'p-drama', 'characters', 'CH01'), { recursive: true })
fs.mkdirSync(shots, { recursive: true })
fs.writeFileSync(path.join(dataDir, 'projects', 'p-drama', 'images', 'C01-S01-v1.png'), PNG_1x1)
fs.writeFileSync(path.join(dataDir, 'projects', 'p-drama', 'characters', 'CH01', 'cover.png'), PNG_1x1)

// ────────────────────────────────────────────── 假电脑数据

const calls = []
const agent = {
  mode: 'auto',
  draftTarget: 'commit',
  pending: null,
  history: [
    { role: 'user', text: '先帮我定一下这本书的基调', at: Date.now() - 60000 },
    { role: 'assistant', text: '好。建议走**冷硬悬疑**：潮湿的海雾、慢节奏、每章结尾留一个钩子。\n\n你确认的话我就开始拉大纲。', at: Date.now() - 58000 },
  ],
}

// 多会话（2026-12-21）：两条会话，各自一份历史
const sessions = [
  { id: 'main', title: '雾港来信的对话', createdAt: Date.now() - 120000, updatedAt: Date.now() - 58000, messageCount: 2, preview: '先帮我定一下这本书的基调', hasPending: false },
  { id: 's2', title: '拆第三章分镜', createdAt: Date.now() - 90000, updatedAt: Date.now() - 30000, messageCount: 2, preview: '拆一下第三章的分镜', hasPending: false },
]
let activeSession = 'main'
const histOf = {
  main: agent.history,
  s2: [
    { role: 'user', text: '拆一下第三章的分镜', at: Date.now() - 40000 },
    { role: 'assistant', text: '分镜拆好了：一共 6 个镜头。', at: Date.now() - 30000 },
  ],
}
let sessionSeq = 2
function sessionState() {
  const cur = sessions.find((x) => x.id === activeSession)
  return {
    mode: agent.mode,
    draftTarget: agent.draftTarget,
    agentMode: 'novel',
    modelLabel: 'gpt-5.2',
    turns: 3,
    pending: agent.pending,
    progress: null,
    progressText: '',
    history: histOf[activeSession] || [],
    limits: {},
    sessionId: activeSession,
    activeSessionId: activeSession,
    sessionTitle: cur?.title || '新会话',
    sessions: sessions.map((x) => ({ ...x, active: x.id === activeSession })),
    running: [],
  }
}

const projects = [
  { id: 'p-novel', title: '雾港来信', mode: 'novel', author: '青山', words: 52000, chapterCount: 20, shotCount: 0, updatedAt: new Date().toISOString() },
  { id: 'p-drama', title: '雾港来信·短剧', mode: 'drama', chapterCount: 2, shotCount: 2, aspectRatio: '9:16', updatedAt: new Date().toISOString() },
]

const dramaProject = {
  id: 'p-drama',
  title: '雾港来信·短剧',
  mode: 'drama',
  stage: 'shots',
  chapters: [
    { id: 'C01', name: '第 1 集 夜航', summary: '阿青在雾里收到一封没寄件人的信', shotIds: ['C01-S01', 'C01-S02'] },
    { id: 'C02', name: '第 2 集 提灯', summary: '', shotIds: [] },
  ],
  shots: [
    {
      id: 'C01-S01',
      name: '雾港全景',
      shotSize: '大远景',
      cameraMove: '高空缓推',
      duration: 5,
      visualZh: '夜色里的雾港码头，远处灯塔的光被雾切成一道一道；一艘小渡船靠岸，甲板上只有一个人影。',
      image: { versions: [{ n: 1, at: new Date().toISOString(), file: 'images/C01-S01-v1.png' }], current: 1 },
      video: { versions: [], current: 0 },
      audio: { versions: [], current: 0 },
      lines: [{ who: '阿青', text: '信是谁寄的？', voice: '', emotion: '' }],
      chapterId: 'C01',
    },
    {
      id: 'C01-S02',
      name: '提灯上岸',
      shotSize: '中景',
      cameraMove: '固定',
      duration: 4,
      visualZh: '阿青提着马灯走下栈桥，灯的暖光在湿木板上拉出长长的影子。',
      image: { versions: [], current: 0 },
      video: { versions: [], current: 0 },
      audio: { versions: [], current: 0 },
      lines: [],
      chapterId: 'C01',
    },
  ],
  characters: [
    {
      id: 'CH01',
      name: '阿青',
      role: '主角',
      identity: '码头邮差',
      personality: '倔强、话少',
      goal: '查清信是谁寄的',
      appearance: '二十岁出头，短头发，旧雨衣',
      image: { versions: [{ n: 1, file: 'characters/CH01/cover.png' }], current: 1 },
    },
  ],
}

const chapters = [
  { id: 'C01', name: '第一章 雾里的信', position: 1, chars: 3200, status: 'written', summary: '阿青在码头收到怪信', volume: 1 },
  { id: 'C02', name: '第二章 灯塔', position: 2, chars: 0, status: 'empty', summary: '', volume: 1 },
]
const chapterTexts = { C01: '海雾压着码头，灯塔的光像一把钝刀。\n\n阿青把信翻过来，背面没有落款。', C02: '' }
const doc = {
  detail: { title: '雾港来信', subtitle: '一封没有落款的信', genre: '悬疑', style: '冷硬克制', logline: '一个码头邮差追查一封没有寄件人的信。', synopsis: '', person: '第三人称', pov: '限知', tone: '压抑到底' },
  outline: { master: [{ id: 'MAS01', title: '一句话总纲', body: '关于寻找与失约的故事。' }], volume: [], chapter: [{ id: 'CH01', title: '第一章 雾里的信', body: '阿青收到怪信，决定查下去。' }] },
  settings: { world: [{ id: 'SET01', title: '雾港', body: '常年大雾的港口小城，夜里十点后灯塔熄灭。' }], faction: [], place: [] },
}
const schema = {
  outline: [
    { key: 'master', name: '总纲', hint: '整本书一句话能不能说清？' },
    { key: 'volume', name: '卷纲', hint: '分成几卷、每卷推进什么。' },
    { key: 'chapter', name: '章纲', hint: '一章一行，写清这一章发生什么。' },
  ],
  settings: [
    { key: 'world', name: '世界观', hint: '时间、规矩、不能破的硬设定。', fields: [] },
    { key: 'faction', name: '势力设定', hint: '都有谁在争。', fields: [] },
    { key: 'place', name: '地点', hint: '故事发生的地方。', fields: [] },
  ],
  detail: [],
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

const hub = createEventHub()
function emit(ev) {
  hub.publish({ ...ev, projectId: 'p-novel', at: Date.now() })
}

async function callChannel(channel, args) {
  calls.push({ channel, args })
  const pid = String(args[0] ?? '')
  switch (channel) {
    case 'project:list':
      return { ok: true, data: projects }
    case 'project:read':
      return { ok: true, data: args[0] === 'p-drama' ? dramaProject : { id: 'p-novel', mode: 'novel', title: '雾港来信', characters: [{ id: 'CH01', name: '阿青', role: '主角', identity: '码头邮差', personality: '倔强' }] } }
    case 'project:cover':
      return { ok: true, data: { ok: true, file: 'characters/CH01/cover.png' } }
    case 'novel:listBooks':
      return { ok: true, data: [projects[0]] }
    case 'flow:agentState':
      return { ok: true, data: sessionState() }
    case 'flow:agentBusy':
      return { ok: true, data: { busy: false, running: [] } }
    case 'flow:agentSessions':
      return { ok: true, data: { activeId: activeSession, sessions: sessions.map((x) => ({ ...x, active: x.id === activeSession })), running: [] } }
    case 'flow:agentSessionNew': {
      sessionSeq += 1
      const id = `s${sessionSeq}`
      sessions.unshift({ id, title: '新会话', createdAt: Date.now(), updatedAt: Date.now(), messageCount: 0, preview: '', hasPending: false })
      histOf[id] = []
      activeSession = id
      return { ok: true, data: sessionState() }
    }
    case 'flow:agentSessionSwitch': {
      const sid = String(args[1] ?? '')
      if (sessions.some((x) => x.id === sid)) activeSession = sid
      return { ok: true, data: sessionState() }
    }
    case 'flow:agentSessionRename': {
      const sid = String(args[1] ?? '')
      const title = String(args[2] ?? '').trim()
      const rec = sessions.find((x) => x.id === sid)
      if (rec) rec.title = title || rec.title
      return { ok: true, data: { ok: true, id: sid, title: rec?.title || title } }
    }
    case 'flow:agentSessionDelete': {
      const sid = String(args[1] ?? '')
      const at = sessions.findIndex((x) => x.id === sid)
      if (at >= 0) sessions.splice(at, 1)
      delete histOf[sid]
      if (activeSession === sid) activeSession = sessions[0]?.id || 'main'
      return { ok: true, data: sessionState() }
    }
    case 'flow:agentSend': {
      const text = String(args[1] ?? '')
      if (!histOf[activeSession]) histOf[activeSession] = []
      histOf[activeSession].push({ role: 'user', text, at: Date.now() })
      ;(async () => {
        await sleep(60)
        emit({ type: 'thinking', step: 1, maxSteps: 30 })
        await sleep(80)
        emit({ type: 'tool-pick', tool: 'read_skill', label: '加载 skill', kind: 'skill' })
        await sleep(120)
        emit({ type: 'tool-done', tool: 'read_skill', ok: true, summary: 'novel-craft' })
        await sleep(80)
        agent.pending = { pendingId: 'pd1', tool: 'write_manuscript', label: '写第三章', kind: 'write', thought: '按大纲写第三章', args: { chapterId: 'C03' }, reason: '这个动作会改动章节' }
        emit({ type: 'need-confirm', pending: agent.pending })
      })()
      return { ok: true, data: { action: 'need-confirm' } }
    }
    case 'flow:agentApprove':
      agent.pending = null
      emit({ type: 'tool-done', tool: 'write_manuscript', ok: true, summary: '第 3 章写好了（约 3100 字）' })
      if (!histOf[activeSession]) histOf[activeSession] = []
      histOf[activeSession].push({ role: 'tool', tool: 'write_manuscript', ok: true, text: '第 3 章写好了（约 3100 字）', at: Date.now() })
      histOf[activeSession].push({ role: 'assistant', text: '第三章写好了，存在「第三章 灯下」里。接下来要我继续写第四章吗？', at: Date.now() })
      emit({ type: 'reply', text: '第三章写好了' })
      emit({ type: 'idle' })
      return { ok: true, data: { action: 'reply' } }
    case 'cap:call': {
      const method = String(args[1] ?? '')
      if (method === 'read') return { ok: true, data: [{ id: 't1', text: '读完原文', state: 'done' }, { id: 't2', text: '写第三章', state: 'todo' }] }
      if (method === 'toggle') return { ok: true, data: { todo: [] } }
      if (method === 'add') return { ok: true, data: { todo: [] } }
      return { ok: true, data: null }
    }
    case 'remote:models': {
      const llm = [
        { id: 'magpie', label: '路由组', model: 'group/main', models: ['group/main', 'deepseek-v4-flash'] },
        { id: 'openrouter', label: 'OpenRouter', model: 'gpt-4o-mini', models: ['gpt-4o-mini', 'claude-sonnet'] },
      ]
      return {
        ok: true,
        data: {
          active: 'magpie',
          providers: llm,
          channels: {
            llm: { kind: 'llm', label: '文本', active: 'magpie', providers: llm },
            image: { kind: 'image', label: '生图', active: 'img-a', providers: [{ id: 'img-a', label: '生图通道 A', model: 'm1', models: ['m1', 'm2'] }] },
            video: { kind: 'video', label: '生视频', active: 'vid-a', providers: [{ id: 'vid-a', label: '视频通道 A', model: 'v1', models: ['v1'] }] },
            tts: { kind: 'tts', label: '音频', active: 'tts-a', providers: [{ id: 'tts-a', label: '配音通道 A', model: 't1', models: ['t1'] }] },
            edit: { kind: 'edit', label: '剪辑', active: 'openrouter', providers: [{ id: 'openrouter', label: 'OpenRouter', model: 'claude-sonnet', models: ['claude-sonnet', 'gpt-4o'] }] },
            music: { kind: 'music', label: '音乐', active: 'ace-step', providers: [{ id: 'ace-step', label: '本机 ACE-Step 1.5 XL', model: 'acestep-v15-xl-turbo-Q4_K_M.gguf', models: ['acestep-v15-xl-turbo-Q4_K_M.gguf'] }] },
          },
        },
      }
    }
    case 'remote:setModel':
      return { ok: true, data: { ok: true, providerId: args[0], model: args[1] } }
    case 'remote:setChannelModel':
      return { ok: true, data: { ok: true, kind: args[0], providerId: args[1], model: args[2] } }
    case 'expert:team':
      return {
        ok: true,
        data: {
          active: { id: 'team-1', name: '番茄小说全流程写作' },
          members: [
            { id: 'm1', name: '市场榜单分析师', profession: '市场榜单分析师', status: 'idle' },
            { id: 'm2', name: '大纲细纲架构师', profession: '大纲细纲架构师', status: 'running' },
            { id: 'm3', name: '正文主笔', profession: '正文主笔', status: 'done' },
          ],
        },
      }
    case 'manuscript:list':
      return { ok: true, data: { chapters, total: 3200, written: 1, count: 2, volumes: [1] } }
    case 'manuscript:read':
      return { ok: true, data: { chapterId: args[1], text: chapterTexts[args[1]] ?? '' } }
    case 'manuscript:write':
      chapterTexts[args[1]] = String(args[2] ?? '')
      return { ok: true, data: { path: 'x' } }
    case 'manuscript:addChapter':
      return { ok: true, data: { id: 'C03', name: '新章' } }
    case 'manuscript:removeChapter':
      return { ok: true, data: { ok: true } }
    case 'novelDoc:schema':
      return { ok: true, data: schema }
    case 'novelDoc:read':
      return { ok: true, data: doc }
    case 'flow:agentReset':
      histOf[activeSession] = []
      return { ok: true, data: { ok: true } }
    case 'flow:agentAbort':
      return { ok: true, data: { stopped: true } }
    case 'flow:patchScript':
      return { ok: true, data: { ...dramaProject.shots[0], ...(args[2] || {}) } }
    case 'flow:patchLines':
      return { ok: true, data: { ok: true } }
    case 'flow:patchCharacter':
      return { ok: true, data: { ok: true } }
    case 'flow:patchChapter':
      return { ok: true, data: { ok: true } }
    case 'threads:list':
      return {
        ok: true,
        data: {
          items: [
            { id: 'T01', name: '怀表里的照片', note: '第一章埋的信物，第五章要收', planted: 1, due: 5, done: false, state: 'open', stateLabel: '待回收', tone: 'open' },
            { id: 'T02', name: '灯塔熄灯', note: '每月十五熄灯', planted: 2, due: 2, done: false, state: 'due', stateLabel: '到期了', tone: 'due' },
          ],
          counts: { open: 1, due: 1, overdue: 0, sleeping: 0, later: 0, closed: 0 },
          cur: 1,
        },
      }
    case 'threads:add':
      return { ok: true, data: { id: 'T03', ...(args[1] || {}) } }
    case 'threads:patch':
      return { ok: true, data: { id: args[1], ...(args[2] || {}) } }
    case 'threads:remove':
      return { ok: true, data: { removed: true } }
    case 'library:list':
      return { ok: true, data: { docs: [{ id: 'D1', title: '雾港地理笔记', source: '网页摘录', addedAt: 1797700000000, chars: 34 }], chars: 34 } }
    case 'library:read':
      return { ok: true, data: { id: 'D1', title: '雾港地理笔记', source: '网页摘录', addedAt: 1797700000000, chars: 34, text: '# 雾港\n\n常年大雾的港口小城。\n灯塔在城北的礁石上。' } }
    case 'library:add':
      return { ok: true, data: { id: 'D2', title: args[1]?.title || '未命名', chars: 10 } }
    case 'library:remove':
      return { ok: true, data: { removed: true } }
    default:
      return { ok: true, data: {} }
  }
}

// ────────────────────────────────────────────── 起网关

const store = createRemoteStore({ file: path.join(tmp, 'remote.json') })
const media = createMediaService({
  dataRoot: dataDir,
  projectDir: (id) => path.join(dataDir, 'projects', id),
  secret: () => store.secret(),
})
const gw = createRemoteServer({ store, hub, callChannel, media, mobileDir: path.join(ROOT, 'mobile'), appName: '许愿台', version: '1.0.8', log: { warn() {} } })
const started = await gw.start({ host: '127.0.0.1', port: 0 })
const base = `http://127.0.0.1:${started.port}`
const { code } = store.createPairing()

// 同时起云中继 + 电脑出站客户端：后面用它验证「在外网经中继」的整套流程
const relay = createRelayServer({ host: '127.0.0.1', port: 0, mobileDir: path.join(ROOT, 'mobile'), log: { log() {} } })
const relayStarted = await relay.start()
const relayUrl = `http://127.0.0.1:${relayStarted.port}`
store.updateSettings({ enabled: true, relayUrl, relayEnabled: true })
const relayPc = createRelayClient({ store, hub, callChannel, media, appName: '许愿台', version: '1.0.8', log: { log() {}, warn() {} } })
relayPc.start(relayUrl)
for (let i = 0; i < 80 && !relayPc.status().online; i++) await sleep(50)
if (!relayPc.status().online) throw new Error('冒烟准备失败：电脑端中继客户端没连上')

// ────────────────────────────────────────────── 起无头 Chrome + CDP

const cdpPort = 9300 + Math.floor(Math.random() * 400)
const profile = path.join(tmp, 'chrome-profile')
const chrome = spawn(CHROME, [
  '--headless=new',
  `--remote-debugging-port=${cdpPort}`,
  `--user-data-dir=${profile}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-gpu',
  '--hide-scrollbars',
  '--mute-audio',
  // 扫码面板要开摄像头：给无头 Chrome 一个假摄像头 + 自动授权，才能测到取景画面
  '--use-fake-ui-for-media-stream',
  '--use-fake-device-for-media-stream',
  'about:blank',
], { stdio: 'ignore' })

async function httpJson(url, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch (e) {
          reject(new Error(`bad json from ${url}`))
        }
      })
    })
    req.on('error', reject)
    req.end()
  })
}

let wsUrl = ''
for (let i = 0; i < 60; i++) {
  try {
    const list = await httpJson(`http://127.0.0.1:${cdpPort}/json/list`)
    const page = list.find((t) => t.type === 'page')
    if (page?.webSocketDebuggerUrl) {
      wsUrl = page.webSocketDebuggerUrl
      break
    }
  } catch {
    /* 还没起来 */
  }
  await sleep(200)
}
if (!wsUrl) {
  chrome.kill()
  throw new Error('Chrome CDP 没起来')
}

const ws = new WebSocket(wsUrl)
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', () => rej(new Error('CDP ws 连接失败')), { once: true })
})
let seq = 0
const waiters = new Map()
const exceptions = []
ws.addEventListener('message', (ev) => {
  let m
  try {
    m = JSON.parse(String(ev.data))
  } catch {
    return
  }
  if (m.id && waiters.has(m.id)) {
    const { resolve, reject } = waiters.get(m.id)
    waiters.delete(m.id)
    if (m.error) reject(new Error(JSON.stringify(m.error)))
    else resolve(m.result)
    return
  }
  if (m.method === 'Runtime.exceptionThrown') {
    exceptions.push(String(m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text || 'exception'))
  }
  if (m.method === 'Runtime.consoleAPICalled' && /error|warning/.test(String(m.params?.type || ''))) {
    consoleEvents.push(`[console.${m.params.type}] ${(m.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ')}`)
  }
})
const consoleEvents = []
function cdp(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++seq
    waiters.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
    setTimeout(() => {
      if (waiters.has(id)) {
        waiters.delete(id)
        reject(new Error(`CDP 超时：${method}`))
      }
    }, 15000)
  })
}
async function evaluate(expression) {
  const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (r.exceptionDetails) throw new Error(`页面脚本异常：${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`)
  return r.result?.value
}
async function waitFor(expression, label, timeoutMs = 6000) {
  const t0 = Date.now()
  for (;;) {
    const ok = await evaluate(`(() => { try { return Boolean(${expression}) } catch { return false } })()`)
    if (ok) return true
    if (Date.now() - t0 > timeoutMs) throw new Error(`等待超时：${label}`)
    await sleep(120)
  }
}
let shotNo = 0
async function shot(name) {
  shotNo += 1
  const r = await cdp('Page.captureScreenshot', { format: 'png' })
  const f = path.join(shots, `${String(shotNo).padStart(2, '0')}-${name}.png`)
  fs.writeFileSync(f, Buffer.from(r.data, 'base64'))
  return f
}
async function click(selector) {
  const ok = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true })()`)
  if (!ok) throw new Error(`点不到：${selector}`)
  await sleep(120)
}
function assert(cond, msg) {
  if (!cond) throw new Error(`断言失败：${msg}`)
}

const results = []
const check = (name, cond) => {
  results.push({ name, ok: Boolean(cond) })
  if (!cond) throw new Error(`断言失败：${name}`)
}

try {
  await cdp('Page.enable')
  await cdp('Runtime.enable')
  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
  await cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
  await cdp('Network.enable')
  await cdp('Network.setUserAgentOverride', {
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36',
    platform: 'Linux armv8l',
  })

  // 1) 扫码进入：带 #pair= 自动配对 → 进对话页（还没选项目 → 项目列表）
  await cdp('Page.navigate', { url: `${base}/#pair=${encodeURIComponent(code)}` })
  await waitFor(`document.querySelector('#app:not([hidden])') && document.querySelectorAll('.proj-card').length >= 2`, '配对后进入对话页并列出项目')
  check('扫码自动配对并进入主界面', await evaluate(`Boolean(localStorage.getItem('xyt.remote.token'))`))
  check('配对归属设备名是安卓手机', (await evaluate(`localStorage.getItem('xyt.remote.deviceName')`)) === '我的安卓手机')
  await shot('chat-picker')

  // 2) 选项目 → 对话页加载历史 + 清单
  await click('.proj-card')
  await waitFor(`document.querySelectorAll('.chat-scroll .msg').length >= 2 && document.querySelector('.todo-list')`, '对话历史与清单出现')
  check('顶栏显示当前项目', (await evaluate(`document.querySelector('#projBtn').textContent`)).includes('雾港来信'))
  check('历史消息渲染出来了', (await evaluate(`document.querySelector('.chat-scroll').innerText`)).includes('冷硬悬疑'))
  await waitFor(`document.querySelector('#projBtn').textContent.includes('雾港来信')`, '顶栏显示项目')
  check('底部四个 Tab 带图标', (await evaluate(`document.querySelectorAll('#tabbar button svg').length`)) === 4)
  await waitFor(`(() => { const img = document.querySelector('.brand .brand-mark'); return img && img.complete && img.naturalWidth > 0 })()`, '顶栏 logo 加载')
  check('顶栏 logo 用电脑端同一枚图（/logo/mark-24.png）并真实加载', await evaluate(`(() => { const img = document.querySelector('.brand .brand-mark'); return Boolean(img) && /mark-24\\.png/.test(img.getAttribute('src') || '') && img.naturalWidth > 0 && getComputedStyle(document.querySelector('.brand'), '::before').content === 'none' })()`))
  await shot('chat-loaded')
  // 专家团队卡：默认收起 → 点标题栏展开 → 再点收起（状态记到 localStorage）
  check('专家团队卡默认收起（成员行不渲染）', await evaluate(`(() => { const head = document.querySelector('.team-head'); return Boolean(head) && head.getAttribute('aria-expanded') === 'false' && document.querySelectorAll('.team-row').length === 0 })()`))
  await click('.team-head')
  await waitFor(`document.querySelectorAll('.team-row').length >= 3`, '展开专家团队卡')
  check('点标题栏展开专家团队卡（3 位成员 + 箭头旋转）', await evaluate(`(() => { const head = document.querySelector('.team-head'); return head.getAttribute('aria-expanded') === 'true' && document.querySelectorAll('.team-row').length === 3 && Boolean(document.querySelector('.team-chevron.open')) })()`))
  await shot('team-expanded')
  await click('.team-head')
  await waitFor(`document.querySelectorAll('.team-row').length === 0`, '收起专家团队卡')
  check('再点一次收起专家团队卡并记住选择', await evaluate(`(() => { const head = document.querySelector('.team-head'); return head.getAttribute('aria-expanded') === 'false' && document.querySelectorAll('.team-row').length === 0 && localStorage.getItem('xyt.mobile.teamOpen') === '0' })()`))
  // 模型选择：顶部模型标签点开 → 通道 tab + 搜索框 + 分组弹层；切换时写回电脑配置
  check('顶部模型按钮显示当前模型', await evaluate(`(() => { const b = document.querySelector('.chat-model.as-btn.pick'); return Boolean(b) && b.textContent.includes('main') && b.textContent.includes('▾') })()`))
  await click('.chat-model.as-btn.pick')
  await waitFor(`document.querySelector('.mp-search') && document.querySelectorAll('.mp-group-head').length >= 2`, '模型弹层打开')
  check('模型弹层：六类通道 tab（文本/生图/生视频/音频/音乐/剪辑）', await evaluate(`[...document.querySelectorAll('.mp-tab')].map((b) => b.textContent.replace(/\\s*\\d+$/, '')).join(',') === '文本,生图,生视频,音频,音乐,剪辑'`))
  check('模型弹层：按通道分组、当前通道默认展开', await evaluate(`(() => { const cur = document.querySelector('.mp-group-head.cur'); return Boolean(cur) && cur.getAttribute('aria-expanded') === 'true' && document.querySelectorAll('.mp-item').length >= 2 })()`))
  await shot('model-picker')
  // 切到「生图」tab：列出 image 通道的模型，点一个写回电脑配置
  await evaluate(`(() => { const b = [...document.querySelectorAll('.mp-tab')].find((x) => x.textContent.startsWith('生图')); b.click(); return true })()`)
  await waitFor(`document.querySelector('.mp-item') && document.querySelector('.mp-item').textContent.includes('m1')`, '生图通道模型列表')
  await shot('model-picker-image')
  await evaluate(`(() => { const it = [...document.querySelectorAll('.mp-item')].find((x) => x.textContent.includes('m2')); it.click(); return true })()`)
  await sleep(350)
  check('切生图模型调用了 remote:setChannelModel（image）', calls.some((c) => c.channel === 'remote:setChannelModel' && c.args[0] === 'image' && c.args[1] === 'img-a' && c.args[2] === 'm2'))
  check('选完模型自动关掉弹层', await evaluate(`!document.querySelector('.mp-search')`))
  // 文本模型：搜索框过滤 + 切换
  await click('.chat-model.as-btn.pick')
  await waitFor(`document.querySelector('.mp-search')`, '再次打开模型弹层')
  await evaluate(`(() => { const s = document.querySelector('.mp-search'); s.value = 'claude'; s.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  await waitFor(`document.querySelectorAll('.mp-item').length === 1`, '搜索框过滤到 1 条')
  check('搜索框能按名字过滤模型', await evaluate(`document.querySelector('.mp-item').textContent.includes('claude-sonnet')`))
  await click('.mp-item')
  await sleep(350)
  check('切文本模型调用了 remote:setChannelModel（llm）', calls.some((c) => c.channel === 'remote:setChannelModel' && c.args[0] === 'llm' && c.args[1] === 'openrouter' && c.args[2] === 'claude-sonnet'))

  // 2.5) 多会话：头部会话条 → 弹层列表 → 切换 / 新建 / 改名 / 删除
  check('对话页头部有会话条（当前会话标题 + 新建）', await evaluate(`(() => { const b = document.querySelector('.sess-btn'); const n = document.querySelector('.sess-new'); return Boolean(b) && b.textContent.includes('雾港来信的对话') && Boolean(n) && n.textContent.includes('新建') })()`))
  await click('.sess-btn')
  await waitFor(`document.querySelectorAll('.sess-item').length === 2`, '会话列表弹层')
  check('会话弹层列出两条会话，当前会话高亮', await evaluate(`(() => { const items = [...document.querySelectorAll('.sess-item')]; return items.length === 2 && items[0].classList.contains('active') && items[0].textContent.includes('雾港来信的对话') && items[1].textContent.includes('拆第三章分镜') })()`))
  await shot('session-sheet')
  await evaluate(`(() => { const it = [...document.querySelectorAll('.sess-item')].find((x) => x.textContent.includes('拆第三章分镜')); it.querySelector('.sess-main').click(); return true })()`)
  await waitFor(`document.querySelector('.chat-scroll').innerText.includes('分镜拆好了')`, '切到第二条会话')
  check('切会话调用了 flow:agentSessionSwitch（s2）', calls.some((c) => c.channel === 'flow:agentSessionSwitch' && c.args[0] === 'p-novel' && c.args[1] === 's2'))
  check('切换后头部会话条标题跟着换', await evaluate(`document.querySelector('.sess-btn').textContent.includes('拆第三章分镜')`))
  await click('.sess-new')
  await waitFor(`document.querySelector('.sess-btn').textContent.includes('新会话') && document.querySelector('.chat-empty')`, '新建空会话')
  check('新建会话调用了 flow:agentSessionNew', calls.some((c) => c.channel === 'flow:agentSessionNew' && c.args[0] === 'p-novel'))
  await click('.sess-btn')
  await waitFor(`document.querySelectorAll('.sess-item').length === 3`, '三条会话')
  await evaluate(`(() => { const it = [...document.querySelectorAll('.sess-item')].find((x) => x.textContent.includes('拆第三章分镜')); it.querySelector('.sess-act').click(); return true })()`)
  await waitFor(`document.querySelector('.sheet-panel .inp')`, '改名输入框')
  await evaluate(`(() => { const i = document.querySelector('.sheet-panel .inp'); i.value = '第三章分镜草案'; i.dispatchEvent(new Event('input', { bubbles: true })); [...document.querySelectorAll('.sheet-panel .btn.primary')].pop().click(); return true })()`)
  await waitFor(`[...document.querySelectorAll('.sess-item')].some((x) => x.textContent.includes('第三章分镜草案'))`, '改名后列表刷新')
  check('改名调用了 flow:agentSessionRename', calls.some((c) => c.channel === 'flow:agentSessionRename' && c.args[1] === 's2' && c.args[2] === '第三章分镜草案'))
  await evaluate(`(() => { const it = [...document.querySelectorAll('.sess-item')].find((x) => x.textContent.includes('第三章分镜草案')); it.querySelector('.sess-act.danger').click(); return true })()`)
  await waitFor(`document.querySelector('.sheet-panel .btn.danger')`, '删除确认')
  await evaluate(`document.querySelector('.sheet-panel .btn.danger').click(); true`)
  await waitFor(`document.querySelectorAll('.sess-item').length === 2`, '删除后剩两条')
  check('删除调用了 flow:agentSessionDelete', calls.some((c) => c.channel === 'flow:agentSessionDelete' && c.args[1] === 's2'))
  // 切回 main：后面的发消息 / 中继测试都基于这条会话的历史
  await evaluate(`(() => { const it = [...document.querySelectorAll('.sess-item')].find((x) => x.textContent.includes('雾港来信的对话')); it.querySelector('.sess-main').click(); return true })()`)
  await waitFor(`document.querySelector('.chat-scroll').innerText.includes('冷硬悬疑') && document.querySelector('.sess-btn').textContent.includes('雾港来信的对话')`, '切回主会话')
  await shot('session-after')

  // 3) 发消息 → 实时过程 → 待确认卡片 → 点同意 → 回复
  await evaluate(`(() => { const ta = document.querySelector('.composer-input'); ta.value = '接着写第三章'; ta.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  await click('.send-btn')
  await waitFor(`document.querySelector('.pending-card')`, '待确认卡片出现')
  const pendingText = await evaluate(`document.querySelector('.pending-card').innerText`)
  check('待确认卡片带动作名与按钮', pendingText.includes('写第三章') && pendingText.includes('同意执行'))
  check('flow:agentSend 带上了项目 id、文本与当前会话 id', calls.some((c) => c.channel === 'flow:agentSend' && c.args[0] === 'p-novel' && c.args[1] === '接着写第三章' && c.args[3] === activeSession))
  await shot('chat-pending')
  await click('.pending-card .btn.primary')
  await waitFor(`document.querySelector('.chat-scroll').innerText.includes('第三章写好了')`, '同意后出现回复')
  check('flow:agentApprove 带上 pendingId 与会话 id', calls.some((c) => c.channel === 'flow:agentApprove' && c.args[0] === 'p-novel' && c.args[1] === 'pd1' && c.args[2] === activeSession))
  await shot('chat-replied')

  // 4) 小说页：书架 → 书 → 章节 → 读正文 → 改字保存 → 大纲
  await click('#tabbar button[data-tab="novel"]')
  await waitFor(`document.querySelectorAll('.book-card').length === 1`, '书架出现')
  await shot('novel-shelf')
  await click('.book-card')
  await waitFor(`document.querySelectorAll('.list-row').length === 2`, '章节列表出现')
  await shot('novel-chapters')
  await click('.list-row')
  await waitFor(`document.querySelector('.chapter-text') && document.querySelector('.chapter-text').value.includes('海雾')`, '章节正文读出来了')
  await evaluate(`(() => { const ta = document.querySelector('.chapter-text'); ta.value = ta.value + '\\n\\n手机上加了一句。'; ta.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  await click('.chapter-savebar .btn.primary')
  await waitFor(`document.querySelector('.chapter-savebar .hint').textContent.includes('已保存')`, '保存完成提示')
  const saved = calls.find((c) => c.channel === 'manuscript:write')
  check('manuscript:write 带上了改后的正文', Boolean(saved) && saved.args[0] === 'p-novel' && saved.args[1] === 'C01' && String(saved.args[2]).includes('手机上加了一句'))
  await shot('novel-editor')
  // 自动保存：再敲一句，不点保存，等 1.2 秒应自动写回电脑并显示「已自动保存」
  await evaluate(`(() => { const ta = document.querySelector('.chapter-text'); ta.value = ta.value + '\\n\\n自动保存这一句。'; ta.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  await waitFor(`document.querySelector('.chapter-savebar .hint') && document.querySelector('.chapter-savebar .hint').textContent.includes('已自动保存')`, '停手后自动保存', 5000)
  check('自动保存把新内容写回电脑', calls.some((c) => c.channel === 'manuscript:write' && String(c.args[2]).includes('自动保存这一句')))
  await click('.subbar .btn.ghost')
  await waitFor(`document.querySelectorAll('.seg-tab').length >= 6`, '回到书内')
  await evaluate(`(() => { const b = [...document.querySelectorAll('.seg-tab')].find((x) => x.textContent === '大纲'); b.click(); return true })()`)
  await waitFor(`document.querySelectorAll('.doc-sec').length >= 3`, '大纲分组渲染')
  check('大纲读出总纲条目', (await evaluate(`document.body.innerText`)).includes('一句话总纲'))
  await shot('novel-outline')
  await evaluate(`(() => { const r = [...document.querySelectorAll('.doc-sec .list-row')][0]; r.click(); return true })()`)
  await waitFor(`document.querySelector('.sheet-panel .inp')`, '条目编辑弹层')
  check('条目编辑弹层带出正文', (await evaluate(`document.querySelector('.sheet-panel textarea').value`)).includes('寻找与失约'))
  await click('.sheet-panel .icon-btn')

  // 4b) 小说：线索（列表 / 新增）+ 资料库（列表 / 打开读全文）
  await evaluate(`(() => { const b = [...document.querySelectorAll('.seg-tab')].find((x) => x.textContent === '线索'); b.click(); return true })()`)
  await waitFor(`document.querySelectorAll('.list-row').length >= 2 && document.body.innerText.includes('怀表里的照片')`, '线索列表')
  check('线索状态标签与到期提示', (await evaluate(`document.body.innerText`)).includes('到期了'))
  await shot('novel-threads')
  await evaluate(`(() => { const b = [...document.querySelectorAll('.btn')].find((x) => x.textContent === '＋ 新增线索'); b.click(); return true })()`)
  await waitFor(`document.querySelector('.sheet-panel .inp')`, '新增线索弹层')
  await evaluate(`(() => { const i = document.querySelector('.sheet-panel .inp'); i.value = '码头的老钟'; i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  await evaluate(`(() => { const b = [...document.querySelectorAll('.sheet-panel .btn')].find((x) => x.textContent === '保存'); b.click(); return true })()`)
  await waitFor(`!document.querySelector('.sheet-panel')`, '新增线索保存后关闭弹层')
  check('threads:add 带上新线索名', calls.some((c) => c.channel === 'threads:add' && c.args[1]?.name === '码头的老钟'))
  await evaluate(`(() => { const b = [...document.querySelectorAll('.seg-tab')].find((x) => x.textContent === '资料库'); b.click(); return true })()`)
  await waitFor(`document.querySelectorAll('.list-row').length >= 1 && document.body.innerText.includes('雾港地理笔记')`, '资料库列表')
  await shot('novel-library')
  await click('.list-row')
  await waitFor(`document.querySelector('.lib-text') && document.querySelector('.lib-text').innerText.includes('灯塔在城北')`, '资料全文弹层')
  await shot('novel-library-read')
  await click('.sheet-panel .icon-btn')

  // 5) 短剧页：列表 → 项目 → 章节 → 镜头卡片（签名图片加载成功）
  await click('#tabbar button[data-tab="drama"]')
  await waitFor(`document.querySelectorAll('.drama-card').length === 1`, '短剧项目列表')
  await sleep(350)
  await shot('drama-list')
  await click('.drama-card')
  await waitFor(`document.querySelectorAll('.seg-tab').length >= 7`, '短剧项目页（概览）')
  await sleep(250)
  await shot('drama-overview')
  check('短剧概览：统计数字 + 完成度进度条', await evaluate(`document.querySelectorAll('.ov-stat').length === 6 && document.querySelectorAll('.pg-row').length >= 4`))
  // 图片 tab：有图镜头进网格
  await evaluate(`(() => { const b = [...document.querySelectorAll('.seg-tab')].find((x) => x.textContent === '图片'); b.click(); return true })()`)
  await waitFor(`document.querySelectorAll('.img-cell').length === 1`, '短剧图片网格')
  check('短剧图片 tab：有图镜头进网格', await evaluate(`document.querySelectorAll('.img-cell').length === 1`))
  await shot('drama-images')
  // 切回分镜
  await evaluate(`(() => { const b = [...document.querySelectorAll('.seg-tab')].find((x) => x.textContent === '分镜'); b.click(); return true })()`)
  await waitFor(`document.querySelectorAll('.chap-row').length === 2`, '短剧章节列表')
  await sleep(300)
  await shot('drama-chapters')
  await click('.chap-row')
  await waitFor(`document.querySelectorAll('.shot-card').length === 2`, '镜头卡片')
  await waitFor(`(() => { const im = document.querySelector('.shot-img'); return im && im.getAttribute('src') && im.src.includes('/api/media') })()`, '镜头图片签名 URL 写入')
  await sleep(500)
  const imgOk = await evaluate(`(() => { const im = document.querySelector('.shot-img'); return im.complete && im.naturalWidth > 0 })()`)
  check('镜头图片通过签名链接真实加载出来', imgOk)
  check('镜头画面文字与台词渲染', (await evaluate(`document.body.innerText`)).includes('信是谁寄的'))
  await shot('drama-shots')
  // 镜头编辑：改画面文字保存
  await evaluate(`(() => { const b = [...document.querySelectorAll('.shot-card .btn')].find((x) => x.textContent === '编辑这一镜'); b.click(); return true })()`)
  await waitFor(`document.querySelector('.sheet-panel textarea')`, '镜头编辑弹层')
  await shot('drama-shot-edit')
  await click('.sheet-panel .icon-btn')

  // 6) 我的页
  await click('#tabbar button[data-tab="me"]')
  await waitFor(`document.body.innerText.includes('实时在线')`, '我的页显示在线')
  check('我的页显示设备名与电脑版本', (await evaluate(`document.body.innerText`)).includes('我的安卓手机') && (await evaluate(`document.body.innerText`)).includes('v1.0.8'))
  await shot('me')

  // 7) 经云中继（外网模式）：从中继地址扫码 → 中继配对 → 加密 RPC / 事件 / 媒体分块
  const { code: relayCode } = store.createPairing()
  await cdp('Page.navigate', { url: `${relayUrl}/#pair=${encodeURIComponent(relayCode)}&host=${encodeURIComponent(store.hostId())}` })
  await waitFor(`document.querySelector('#app:not([hidden])') && document.querySelectorAll('.proj-card').length >= 2`, '中继扫码配对后进入主界面', 9000)
  check('中继模式：当前传输确实走中继', (await evaluate(`window.__xytDebug().mode`)) === 'relay')
  check('中继模式：手机存下了中继密钥（64 位 hex）', await evaluate(`(() => { try { return JSON.parse(localStorage.getItem('xyt.remote.relay')).e2eKey.length === 64 } catch { return false } })()`))
  await shot('relay-picker')
  await click('.proj-card')
  await waitFor(`document.querySelectorAll('.chat-scroll .msg').length >= 2 && document.querySelector('.todo-list')`, '中继模式下对话历史与清单')
  check('中继模式：历史消息来自电脑', (await evaluate(`document.querySelector('.chat-scroll').innerText`)).includes('冷硬悬疑'))
  await evaluate(`(() => { const ta = document.querySelector('.composer-input'); ta.value = '经中继发一条'; ta.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  await click('.send-btn')
  await waitFor(`document.querySelector('.pending-card')`, '中继模式待确认卡片（事件经中继推送）', 8000)
  check('中继模式：flow:agentSend 经中继到达电脑', calls.some((c) => c.channel === 'flow:agentSend' && c.args[1] === '经中继发一条'))
  await shot('relay-pending')
  await click('.pending-card .btn.primary')
  await waitFor(`document.querySelector('.chat-scroll').innerText.includes('第三章写好了')`, '中继模式同意后收到回复', 8000)
  check('中继模式：flow:agentApprove 经中继到达电脑', calls.some((c) => c.channel === 'flow:agentApprove' && c.args[1] === 'pd1'))
  // 短剧镜头图片：经中继分块取回，拼成 blob: 并在页面里真的加载出来
  await click('#tabbar button[data-tab="drama"]')
  await waitFor(`document.querySelectorAll('.drama-card').length === 1`, '中继模式短剧列表')
  await sleep(400)
  await click('.drama-card')
  await waitFor(`document.querySelectorAll('.seg-tab').length >= 7`, '中继模式短剧项目页')
  await evaluate(`(() => { const b = [...document.querySelectorAll('.seg-tab')].find((x) => x.textContent === '分镜'); b.click(); return true })()`)
  await waitFor(`document.querySelectorAll('.chap-row').length === 2`, '中继模式短剧章节')
  await sleep(300)
  await click('.chap-row')
  await waitFor(`document.querySelectorAll('.shot-card').length === 2`, '中继模式镜头卡片')
  await waitFor(`(() => { const im = document.querySelector('.shot-img'); return im && im.src && im.src.startsWith('blob:') })()`, '中继模式镜头图片走 blob URL', 9000)
  await sleep(500)
  const relayImgOk = await evaluate(`(() => { const im = document.querySelector('.shot-img'); return im.complete && im.naturalWidth > 0 })()`)
  check('中继模式：图片经密文分块取回并真实加载', relayImgOk)
  await shot('relay-drama-shots')

  // 中继模式下「我的」页：设备/版本/连接方式都来自电脑（me 走中继）
  await click('#tabbar button[data-tab="me"]')
  await waitFor(`document.body.innerText.includes('云中继（端到端加密）') && document.body.innerText.includes('我的安卓手机') && document.body.innerText.includes('v1.0.8')`, '中继模式我的页信息', 8000)
  check('中继模式：我的页显示连接方式/设备/版本', true)
  await shot('relay-me')

  // 断开这台手机 → 回配对页，本地登录态与项目缓存清空
  await evaluate(`(() => { const b = [...document.querySelectorAll('.btn')].find((x) => x.textContent === '断开这台手机'); b.click(); return true })()`)
  await waitFor(`document.querySelector('.sheet-panel .dlg-msg')`, '断开确认弹层')
  await evaluate(`(() => { const b = [...document.querySelectorAll('.sheet-panel .btn')].find((x) => x.textContent === '断开'); b.click(); return true })()`)
  await waitFor(`document.body.classList.contains('pairing') && !document.querySelector('#pairView').hidden`, '断开后回到配对页', 5000)
  check('断开后本地登录态已清除', !(await evaluate(`Boolean(localStorage.getItem('xyt.remote.token'))`)))
  check('断开后本地项目缓存已清除', !(await evaluate(`Boolean(localStorage.getItem('xyt.remote.project'))`)))
  check('断开后配对页不残留旧电脑地址', (await evaluate(`document.querySelector('.pair-view .inp:not(.code-inp)')?.value || ''`)) === '')
  check('断开后中继配置已清除', !(await evaluate(`Boolean(localStorage.getItem('xyt.remote.relay'))`)))
  await sleep(350)
  await shot('pair-after-logout')

  // 扫码配对：按钮在、二维码解析正确、点开能出取景面板（无头 Chrome 用假摄像头）、关得掉
  check('配对页有「扫二维码配对」按钮', await evaluate(`(() => { const b = document.querySelector('.scan-btn'); return Boolean(b) && b.textContent.includes('扫二维码') })()`))
  const parsed = JSON.parse(await evaluate(`import('/app.js').then((m) => JSON.stringify([
    m.parsePairPayload('https://relay.example.com/#pair=AB12-CD34&host=h_abc'),
    m.parsePairPayload('http://192.168.1.5:10590/#pair=ZZ99-YY88'),
    m.parsePairPayload('wishloom:pair:AA11-BB22'),
    m.parsePairPayload('随便一段别的文字'),
    m.parsePairPayload('AB12-CD34'),
  ]))`))
  check('二维码解析：中继码带地址与 host', parsed[0].code === 'AB12-CD34' && parsed[0].hostId === 'h_abc' && parsed[0].base === 'https://relay.example.com')
  check('二维码解析：局域网码只有地址和码', parsed[1].code === 'ZZ99-YY88' && parsed[1].hostId === '' && parsed[1].base === 'http://192.168.1.5:10590')
  check('二维码解析：wishloom: 兜底与纯配对码', parsed[2].code === 'AA11-BB22' && parsed[4].code === 'AB12-CD34')
  check('二维码解析：不是配对码的内容不放行', parsed[3].code === '')
  await evaluate(`(() => { document.querySelector('.scan-btn').click(); return true })()`)
  await waitFor(`Boolean(document.querySelector('.scan-mask'))`, '扫码面板出现', 8000)
  await waitFor(`(() => { const v = document.querySelector('.scan-video'); return Boolean(v) && v.videoWidth > 0 })()`, '摄像头出画面', 10000)
  check('扫码面板：取景框和关闭按钮都在', await evaluate(`Boolean(document.querySelector('.scan-frame') && document.querySelector('.scan-close'))`))
  await shot('pair-scan')
  await evaluate(`(() => { document.querySelector('.scan-close').click(); return true })()`)
  await waitFor(`!document.querySelector('.scan-mask')`, '关闭扫码面板', 5000)
  check('关掉扫码后回到配对页', await evaluate(`document.body.classList.contains('pairing') && Boolean(document.querySelector('.scan-btn'))`))

  // iOS Safari：未装到主屏时出现「添加到主屏幕」提示（直接调导出的 iosTips 传 iPhone UA），能关掉并记住
  await evaluate(`import('/app.js').then((m) => { m.iosTips('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X 10_15) ApleWebKit/605.1.15.15.29 Safari/604.1'); return true })`)
  await waitFor(`Boolean(document.querySelector('.ios-tip'))`, 'iOS 提示条出现', 6000)
  check('iOS Safari：未装主屏就给提示（http 地址下教走中继 https）', await evaluate(`(() => { const t = document.querySelector('.ios-tip'); return Boolean(t) && t.classList.contains('warn') && t.textContent.includes('中继') })()`))
  await shot('ios-tip')
  await evaluate(`(() => { document.querySelector('.ios-tip-close').click(); return true })()`)
  await waitFor(`!document.querySelector('.ios-tip')`, '关掉 iOS 提示', 4000)
  check('iOS 提示可关闭并记住', await evaluate(`localStorage.getItem('xyt.ios.tip.off') === '1'`))

  // 8) 没有未捕获异常
  check('整个过程没有未捕获的页面异常', exceptions.length === 0)

  console.log('✅ 手机端冒烟全部通过：')
  for (const r of results) console.log(`  ✓ ${r.name}`)
  console.log(`截图目录：${shots}`)
  console.log('远程调用通道：', [...new Set(calls.map((c) => c.channel))].join(', '))
} catch (e) {
  console.error('❌ 冒烟失败：', e?.message || e)
  console.error('已发生的 RPC 调用：', JSON.stringify(calls.slice(0, 12)))
  try {
    console.error('WS 调试：', await evaluate(`JSON.stringify(window.__xytDebug ? window.__xytDebug() : null)`))
    console.error('网关状态：', JSON.stringify(gw.status()))
    console.error('页面内直连 WS 测试：', await evaluate(`new Promise((res) => { const w = new WebSocket('ws://127.0.0.1:${started.port}/ws'); const t = setTimeout(() => res('timeout'), 2500); w.addEventListener('open', () => { clearTimeout(t); w.send(JSON.stringify({ type: 'auth', token: localStorage.getItem('xyt.remote.token') })) }); w.addEventListener('message', (e) => { clearTimeout(t); res(String(e.data).slice(0, 80)); w.close() }); w.addEventListener('error', () => { clearTimeout(t); res('error') }); w.addEventListener('close', (e) => { clearTimeout(t); res('close ' + e.code) }) })`))
  } catch (e2) {
    console.error('调试异常：', e2?.message || e2)
  }
  if (exceptions.length) console.error('页面异常：', exceptions.slice(0, 5))
  if (consoleEvents.length) console.error('页面 console：', consoleEvents.slice(0, 8))
  try {
    console.error('页面文字：', String(await evaluate('document.body.innerText')).slice(0, 400))
    console.error('布局：', await evaluate(`JSON.stringify([...document.querySelectorAll('#topbar, #topbar > *, #tabbar, #view')].map((e) => { const b = e.getBoundingClientRect(); const cs = getComputedStyle(e); return { tag: e.tagName, id: e.id, cls: e.className, x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height), fs: cs.fontSize, ta: cs.textAlign, d: cs.display } }))`))
    console.error('样式表：', await evaluate(`(() => { const out = []; for (const s of document.styleSheets) { const item = { href: s.href, rules: [] }; try { for (const r of s.cssRules) { if (r.selectorText && r.selectorText.includes('proj')) item.rules.push(r.cssText) } } catch (e) { item.err = String(e) } out.push(item) } return JSON.stringify(out) })()`))
    console.error('按钮样式：', await evaluate(`(() => { const el = document.querySelector('#projBtn'); const cs = getComputedStyle(el); return JSON.stringify({ html: el.outerHTML, height: cs.height, minHeight: cs.minHeight, padding: cs.padding, flex: cs.flex, alignSelf: cs.alignSelf, boxSizing: cs.boxSizing, lineHeight: cs.lineHeight }) })()`))
  } catch {
    /* 忽略 */
  }
  try {
    await shot('failure')
    console.error('失败截图目录：', shots)
  } catch {
    /* 忽略 */
  }
  process.exitCode = 1
} finally {
  try {
    ws.close()
  } catch {
    /* 忽略 */
  }
  try {
    chrome.kill()
  } catch {
    /* 忽略 */
  }
  try {
    relayPc.stop()
    await relay.stop().catch(() => {})
  } catch {
    /* 忽略 */
  }
  await gw.stop().catch(() => {})
  if (!process.exitCode) console.log(`临时目录：${tmp}`)
}
