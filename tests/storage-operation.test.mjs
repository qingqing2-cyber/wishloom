import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createStorageOperationGate } from '../core/storage-operation.js'

function deferred() {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

test('存储屏障等待已经开始的保存，并拒绝新的写入和第二次备份', async () => {
  const gate = createStorageOperationGate()
  const saved = deferred()
  const write = gate.run('project:patch', () => saved.promise)
  let copied = false
  const backup = gate.run('storage:backup', () => gate.exclusive(async () => { copied = true; return { path: '/backup' } }))
  await tick()
  assert.equal(copied, false)
  await assert.rejects(gate.run('config:patch', () => assert.fail('must not execute')), { code: 'STORAGE_BUSY' })
  await assert.rejects(gate.run('storage:backup', () => assert.fail('must not execute')), { code: 'STORAGE_BUSY' })
  saved.resolve()
  await write
  assert.deepEqual(await backup, { path: '/backup' })
  assert.equal(copied, true)
  assert.equal(gate.blocked, false)
  assert.equal(await gate.run('config:patch', () => 'saved'), 'saved')
})

test('备份请求不等待自身，复制失败也解除冻结', async () => {
  const gate = createStorageOperationGate()
  await assert.rejects(gate.run('storage:backup', () => gate.exclusive(() => { throw new Error('disk full') })), /disk full/)
  assert.equal(gate.blocked, false)
  assert.equal(await gate.run('project:patch', () => true), true)
})

test('正在运行的 Agent 和后台子任务阻止备份，不执行复制', async () => {
  const gate = createStorageOperationGate()
  const finished = deferred()
  const agent = gate.run('flow:agentSend', () => finished.promise)
  await assert.rejects(gate.run('storage:backup', () => gate.exclusive(() => assert.fail())), { code: 'STORAGE_TASK_RUNNING' })
  finished.resolve()
  await agent
  gate.setBackgroundCheck(() => true)
  await assert.rejects(gate.run('storage:migrate', () => gate.exclusive(() => assert.fail())), { code: 'STORAGE_TASK_RUNNING' })
  assert.equal(gate.blocked, false)
})

test('等待保存结束后再次检查新派出的后台任务', async () => {
  let background = false
  const gate = createStorageOperationGate({ hasBackgroundTasks: () => background })
  const done = deferred()
  const write = gate.run('project:patch', async () => { await done.promise; background = true })
  const backup = gate.run('storage:backup', () => gate.exclusive(() => assert.fail('must not copy')))
  const rejection = assert.rejects(backup, { code: 'STORAGE_TASK_RUNNING' })
  await tick()
  done.resolve()
  await write
  await rejection
  assert.equal(gate.blocked, false)
})

test('迁移提交后一直冻结到重启，只放行路径查询与重启', async () => {
  const gate = createStorageOperationGate()
  await gate.run('storage:migrate', () => gate.exclusive(() => ({ changed: true }), { restartOnChange: true }))
  assert.equal(gate.pendingRestart, true)
  await assert.rejects(gate.run('project:patch', () => assert.fail()), { code: 'STORAGE_BUSY' })
  await assert.rejects(gate.run('storage:backup', () => assert.fail()), { code: 'STORAGE_BUSY' })
  assert.equal(await gate.run('config:paths', () => '/new'), '/new')
  assert.equal(await gate.run('storage:restart', () => true), true)
})

test('相同路径无需重启，MCP 工具也受同一屏障保护', async () => {
  const gate = createStorageOperationGate()
  await gate.run('storage:migrate', () => gate.exclusive(() => ({ changed: false }), { restartOnChange: true }))
  assert.equal(gate.pendingRestart, false)
  const done = deferred()
  const backup = gate.run('storage:backup', () => gate.exclusive(() => done.promise))
  await assert.rejects(gate.run('mcp:tool', () => assert.fail()), { code: 'STORAGE_BUSY' })
  done.resolve({ path: '/backup' })
  await backup
  assert.equal(await gate.run('mcp:tool', () => 'ready'), 'ready')
})

test('等待保存超时应放弃存储操作并恢复使用', async () => {
  const gate = createStorageOperationGate({ drainTimeoutMs: 15 })
  const done = deferred()
  const write = gate.run('project:patch', () => done.promise)
  await assert.rejects(gate.run('storage:backup', () => gate.exclusive(() => assert.fail())), { code: 'STORAGE_DRAIN_TIMEOUT' })
  assert.equal(gate.blocked, false)
  done.resolve()
  await write
})
