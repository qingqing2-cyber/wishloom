import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'manju-tc-'))
process.env.MANJU_STUDIO_HOME = sandbox
const tc = await import('./task-center.js')
after(() => { try { fs.rmSync(sandbox, { recursive: true, force: true }) } catch {} })

test('stagePlan：从某阶段起 / 不在表里给全部', () => {
  assert.deepEqual(tc.stagePlan(), tc.STAGES.map((s) => s.id))
  assert.deepEqual(tc.stagePlan('images'), ['images', 'videos', 'voice', 'audios', 'edit', 'deliver'])
  assert.deepEqual(tc.stagePlan('不存在'), tc.STAGES.map((s) => s.id))
})

test('beginRun + completeStage 幂等 + resume 不重跑已完成阶段', () => {
  const pid = 'tc-a'
  const r = tc.beginRun(pid, { runId: 'r1', fromStage: 'shots' })
  assert.equal(r.currentStage, 'shots')
  assert.equal(r.status, 'running')
  tc.completeStage(pid, 'r1', 'shots', { artifacts: ['a.png'] })
  const twice = tc.completeStage(pid, 'r1', 'shots')
  assert.equal(twice.completed.length, 1, '重复 complete 不该多记一条')
  const res = tc.resumeRun(pid, 'r1')
  assert.equal(res.nextStage, 'characters')
  assert.deepEqual(res.completed, ['shots'])
  assert.ok(!res.completed.includes('characters'))
})

test('failStage 之后 resume 保住全部已完成，下一阶段是没跑的那个', () => {
  const pid = 'tc-b'
  tc.beginRun(pid, { runId: 'r2' })
  tc.completeStage(pid, 'r2', 'ingest')
  tc.completeStage(pid, 'r2', 'outline')
  const failed = tc.failStage(pid, 'r2', 'script', { error: '没额度了' })
  assert.equal(failed.status, 'paused')
  assert.equal(failed.failedStage, 'script')
  const res = tc.resumeRun(pid, 'r2')
  assert.equal(res.nextStage, 'script')
  assert.deepEqual(res.completed, ['ingest', 'outline'])
  assert.equal(res.run.lastError, null)
})

test('skipStage 移出 pending 且不计入进度分母', () => {
  const pid = 'tc-c'
  tc.beginRun(pid, { runId: 'r3', stages: ['ingest', 'outline', 'script'] })
  const r = tc.skipStage(pid, 'r3', 'outline', '用户说大纲不要')
  assert.ok(r.skipped.some((x) => x.stageId === 'outline'))
  assert.ok(!r.pending.includes('outline'))
  const sum = tc.taskCenterSummary(pid).runs[0]
  assert.equal(sum.progress.total, 2, '跳过的不算进分母')
})

test('cancelRun / clearFinished 留痕但可清理', () => {
  const pid = 'tc-d'
  tc.beginRun(pid, { runId: 'r4', stages: ['ingest'] })
  tc.completeStage(pid, 'r4', 'ingest') // 自动 done
  tc.beginRun(pid, { runId: 'r5', stages: ['ingest'] })
  tc.cancelRun(pid, 'r5')
  assert.equal(tc.getRun(pid, 'r5').status, 'cancelled')
  const cl = tc.clearFinished(pid)
  assert.equal(cl.removed, 2)
  assert.equal(tc.listRuns(pid).length, 0)
})

test('断点真的落盘到 projects/<id>/.tasks/flow-runs.json', () => {
  const pid = 'tc-e'
  tc.beginRun(pid, { runId: 'r6', fromStage: 'edit' })
  tc.completeStage(pid, 'r6', 'edit')
  const f = path.join(sandbox, 'projects', pid, '.tasks', 'flow-runs.json')
  assert.ok(fs.existsSync(f), '聚合状态必须跟着项目走、不跟进程走')
  const disk = JSON.parse(fs.readFileSync(f, 'utf8'))
  assert.equal(disk.runs[0].runId, 'r6')
  assert.equal(disk.kind, 'flow-runs')
  // 模拟软件重启：新起一份读同一份盘
  assert.equal(tc.getRun(pid, 'r6').completed[0].stageId, 'edit')
})

test('taskCenterSummary 进度百分比', () => {
  const pid = 'tc-f'
  tc.beginRun(pid, { runId: 'r7', stages: ['ingest', 'outline', 'script', 'shots'] })
  tc.completeStage(pid, 'r7', 'ingest')
  const s = tc.taskCenterSummary(pid).runs[0]
  assert.equal(s.progress.done, 1)
  assert.equal(s.progress.pending, 3)
  assert.equal(s.progress.pct, 25)
})

test('deleteRun：单条硬删，能删任意已结束状态，不留痕，不碰项目文件', () => {
  const pid = 'tc-g'
  tc.beginRun(pid, { runId: 'keep', stages: ['ingest'] })
  tc.beginRun(pid, { runId: 'gone', stages: ['ingest'] })
  // 2026-12-06 审计后的契约：running 的不能直接删，必须先 cancelRun（否则收尾找不到记录）
  const blocked = tc.deleteRun(pid, 'gone')
  assert.equal(blocked.deleted, false, 'running 的 run 直接删应被拒')
  assert.match(blocked.reason, /先点「作废」/)
  tc.cancelRun(pid, 'gone')
  const r = tc.deleteRun(pid, 'gone')
  assert.equal(r.deleted, true)
  assert.equal(r.runId, 'gone')
  assert.deepEqual(tc.listRuns(pid).map((x) => x.runId), ['keep'], '只删指定的那条')
  const again = tc.deleteRun(pid, 'gone')
  assert.equal(again.deleted, false, '删不存在的返回 false，不抛错')
  // 项目文件一个都不能动
  assert.ok(!fs.existsSync(path.join(sandbox, 'projects', pid, 'project.json')))
})

test('autoAdvance：生成链自己记账，不用 Agent 想起来调 completeStage', () => {
  const pid = 'tc-auto'
  // 一条 run 都没有时，第一次生成应该自动开一条
  const a = tc.autoAdvance(pid, 'shots')
  assert.equal(a.created, true, '没有 run 就自动开一条')
  assert.equal(a.advanced, true)
  const run = tc.listRuns(pid)[0]
  assert.ok(run.completed.some((x) => x.stageId === 'shots'), '跑完的阶段要自动记上')

  // 再跑一次同一阶段：幂等，不重复记
  const b = tc.autoAdvance(pid, 'shots')
  assert.equal(b.advanced, false)
  assert.equal(tc.listRuns(pid)[0].completed.filter((x) => x.stageId === 'shots').length, 1)

  // 换阶段：在同一份 run 上继续往前推
  const c = tc.autoAdvance(pid, 'images')
  assert.equal(c.advanced, true)
  assert.equal(tc.listRuns(pid).length, 1, '不该每跑一个阶段就新开一条')

  // 阶段名不认识：什么都不做，也不抛
  const d = tc.autoAdvance(pid, '不存在')
  assert.equal(d.advanced, false)
})

test('autoAdvance 不会把挂起的 run 顶掉：有 paused 就续它', () => {
  const pid = 'tc-auto2'
  tc.beginRun(pid, { runId: 'p1', fromStage: 'images' })
  tc.failStage(pid, 'p1', 'images', { error: '没额度了' })
  assert.equal(tc.getRun(pid, 'p1').status, 'paused')
  const r = tc.autoAdvance(pid, 'images')
  assert.equal(r.runId, 'p1', '该续那条挂起的，不要新开')
  assert.equal(tc.getRun(pid, 'p1').status, 'running', '挂起的要重新跑起来')
})
