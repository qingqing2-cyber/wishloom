/**
 * 剪辑师 · 第三条路线「内嵌剪辑台」真机实测（2026-12-25）
 *
 * 这不是 UI 桩：用真 store / 真 TimelineService / 真 LLM（复制当前 config.json，magpie 本地网关）/
 * 真 timeline_* 工具，让剪辑师自己读时间线、改片段时长、加字幕，最后核对磁盘上的 TimelineDoc
 * 和 agent 历史里的工具调用。跑完删除临时 home。
 *
 * 跑法：node core/timeline/agent-route.e2e.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '../..')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-agent-route-'))
process.env.MANJU_STUDIO_HOME = home
process.env.JIANYING_DRAFT_ROOT = path.join(home, 'drafts')
process.env.MANJU_PATH_JIANYING_DRAFTROOT = process.env.JIANYING_DRAFT_ROOT
fs.mkdirSync(process.env.JIANYING_DRAFT_ROOT, { recursive: true })
// 用真实配置（含 magpie 本地网关）；只复制配置，不碰用户项目
fs.copyFileSync(path.join(ROOT, 'userdata/config.json'), path.join(home, 'config.json'))

const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const US = 1_000_000
let bad = 0
const pass = (m) => console.log(`  ✓ ${m}`)
const fail = (m) => { bad += 1; console.log(`  ✗ ${m}`) }

const project = {
  id: 'p-agent-route', title: '剪辑师走剪辑台', aspectRatio: '9:16',
  chapters: [{ id: 'C01', name: '第1集', editRoute: 'timeline' }],
  shots: [
    { id: 'EP01-S01', chapterId: 'C01', duration: 3, subtitle: '第一句台词', video: { versions: [{ n: 1, file: 'v/1.mp4' }], current: 1 }, audio: { versions: [{ n: 1, file: 'a/1.wav' }], current: 1 } },
    { id: 'EP01-S02', chapterId: 'C01', duration: 3.4, subtitle: '第二句台词', video: { versions: [{ n: 1, file: 'v/2.mp4' }], current: 1 } },
  ],
}

const store = await imp('core/store.js')
const { TimelineService } = await imp('core/timeline/service.js')
const { editorSend, editorSetMode, editorSetChapter, editorState } = await imp('core/editor-agent/index.js')

store.writeProject(project)
const projectDir = store.projectPath(project.id)
fs.mkdirSync(path.join(projectDir, 'v'), { recursive: true })
fs.mkdirSync(path.join(projectDir, 'a'), { recursive: true })
fs.copyFileSync(path.join(ROOT, 'userdata/doubao-videos/cv-1795715695950.mp4'), path.join(projectDir, 'v', '1.mp4'))
fs.copyFileSync(path.join(ROOT, 'userdata/doubao-videos/e2e-1795718836273.mp4'), path.join(projectDir, 'v', '2.mp4'))
fs.copyFileSync(path.join(ROOT, '_bak_archive/root-junk/_verify_out/cosy_test.wav'), path.join(projectDir, 'a', '1.wav'))

const svc = new TimelineService({ readProject: (id) => store.readProject(id), projectDir: (id) => store.projectPath(id) })
const seeded = await svc.seed(project.id, 'C01')
const before = seeded.doc.tracks.find((t) => t.id === 'V1').clips.map((c) => ({ id: c.id, dur: c.targetDurationUs, start: c.targetStartUs }))
console.log('\n[1] 准备：本章路线已切到 timeline，真时间线已铺')
const state0 = await editorState(project.id)
state0.editRoute === 'timeline' ? pass(`editorState.editRoute=timeline，工具 ${state0.tools.length} 个`) : fail(`路线不对：${state0.editRoute}`)
const toolNames = state0.tools.map((t) => t.name)
toolNames.includes('timeline_read') ? pass('剪辑师工具表含 timeline_read') : fail('缺少 timeline_read')
toolNames.includes('render_film') ? fail('timeline 路线仍暴露 render_film') : pass('timeline 路线没有 render_film（不会误走剪映）')
toolNames.includes('generate_hyperframes') ? fail('timeline 路线仍暴露 HyperFrames') : pass('timeline 路线没有 HyperFrames')

await editorSetMode(project.id, 'auto')
await editorSetChapter(project.id, 'C01')
const events = []
const prompt = [
  '现在这条剧集走「内嵌剪辑台」路线。只使用 timeline_* 工具，不要用 render_film / read_draft / write_edl / HyperFrames。',
  '请完成三件事，然后回一句话总结改了哪两处：',
  '1) 先调用 timeline_read 看当前时间线，找到主轨第二段（镜号 EP01-S02）的真实 clipId；',
  '2) 把这一段从头上保留、时长改成 2.0 秒（用 timeline_clip_trim 的 duration 参数）；',
  '3) 在播放头 0 秒加一条字幕「剪辑师测试字幕」，时长 2 秒（用 timeline_subtitle_add）。',
  '不要 timeline_seed，不要导出草稿，不要改台词原文。',
].join('\n')

console.log('\n[2] 真剪辑师（真 LLM + 真工具链）开跑…')
const t0 = Date.now()
let result
try {
  result = await editorSend(project.id, prompt, {
    onEvent: (e) => {
      events.push(e)
      if (e?.type === 'tool-pick') console.log(`    → ${e.tool} ${JSON.stringify(e.args || {})}`)
      else if (e?.type === 'tool-done') console.log(`    ${e.ok === false ? '✗' : '✓'} ${e.tool}：${String(e.summary || '').slice(0, 120)}`)
      else if (e?.type === 'reply') console.log(`    💬 ${String(e.text || '').slice(0, 160)}`)
    },
  })
} catch (e) {
  fail(`editorSend 抛错：${String(e?.message || e)}`)
}
const seconds = ((Date.now() - t0) / 1000).toFixed(1)
console.log(`    （${seconds}s，事件 ${events.length} 条）`)

const afterState = await editorState(project.id)
const history = afterState.history || []
const calls = history.filter((h) => h.role === 'tool').map((h) => h.tool)
const picks = events.filter((e) => e.type === 'tool-pick').map((e) => e.tool)
const allCalls = [...new Set([...calls, ...picks])]
console.log('\n[3] 核对：Agent 真调了哪些工具')
for (const need of ['timeline_read', 'timeline_clip_trim', 'timeline_subtitle_add']) {
  allCalls.includes(need) ? pass(`调用了 ${need}`) : fail(`没有调用 ${need}（实际：${allCalls.join(', ') || '无'}）`)
}
const banned = allCalls.filter((n) => /render_film|read_draft|write_edl|hyperframes/.test(n))
banned.length === 0 ? pass('没有误调剪映/HyperFrames 工具') : fail(`误调：${banned.join(', ')}`)

// 注意：agent 工具用的是 getSharedTimelineService 单例，自己 new 的 svc 有独立缓存；
// 这里直接读磁盘，才是「真的写进去了」的证据。
const timelineFile = path.join(projectDir, 'edit', 'C01.timeline.json')
const doc = JSON.parse(fs.readFileSync(timelineFile, 'utf8'))
const v1 = doc.tracks.find((t) => t.id === 'V1').clips
const v2 = v1.find((c) => String(c.material?.shotId) === 'EP01-S02') || v1[1]
const sub = (doc.tracks.find((t) => t.type === 'text')?.clips || []).find((c) => String(c.text?.content || '').includes('剪辑师测试字幕'))
console.log('\n[4] 核对：磁盘上的时间线真被改了')
v2 && Math.abs(Number(v2.targetDurationUs) - 2 * US) < 2000
  ? pass(`S02 时长真改成 ${(Number(v2.targetDurationUs) / US).toFixed(2)}s（原 ${(before.find((x) => x.id === v2.id)?.dur / US || 0).toFixed(2)}s）`)
  : fail(`S02 时长没改：${JSON.stringify(v2?.targetDurationUs)}；原 V1=${JSON.stringify(before)}`)
sub ? pass(`字幕真加上了：「${sub.text.content}」${(Number(sub.targetDurationUs) / US).toFixed(1)}s`) : fail('没找到「剪辑师测试字幕」')
result?.action ? pass(`agent 收尾动作：${result.action}`) : pass('agent 已返回')
bad === 0 ? pass(`全流程 ${seconds}s 通过`) : fail(`有 ${bad} 项失败`)

try { fs.rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }
console.log(`\n${bad ? '❌' : '✅'}  剪辑师走内嵌剪辑台：${bad ? '有失败' : '全过'}\n`)
process.exit(bad ? 1 : 0)
